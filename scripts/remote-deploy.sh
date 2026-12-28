#!/bin/bash
# 家账簿目标机侧部署脚本 —— 跑在部署目标机（NAS）上，由 scripts/deploy.sh 通过帮手容器调用
#
# 用法（环境变量注入）：
#   IMAGE=127.0.0.1:5000/homeledger/app TAG=12-abc1234 SERVICE=homeledger \
#   DEPLOY_ROOT=/volume1/docker HEALTH_URL=http://127.0.0.1:5111/healthz bash remote-deploy.sh
#
# 职责：拉镜像 → 换容器 → 健康检查 → 失败自动回滚（状态文件留在本机）
# 幂等：同样参数重复执行结果一致
set -euo pipefail

# 忽略 SIGPIPE 并容忍写失败：构建被中止 / 超时时 Jenkins 杀掉的是 `docker run` 客户端，容器还在跑但它的 stdout
# 已经没人读 —— 下一次 log() 写出去就收到 SIGPIPE，脚本在 `set -e` 下当场死掉，部署停在半截
# （容器可能已换、状态文件没写、也不会回滚）。宁可把日志丢掉也要把这一趟跑完。
trap '' PIPE
log() { printf '[remote-deploy] %s\n' "$*" || true; }
err() { printf '[remote-deploy][ERROR] %s\n' "$*" >&2 || true; }

# 原子写状态文件：先写临时文件再 mv（同目录 rename 是原子的）。写到一半被 SIGKILL 时，
# .deploy-state 会是个半截值 —— 下一次部署把它当「上一版」、自动回滚也会退到错的一版。
write_state() {
  local target="$1" value="$2" tmp="${1}.tmp.$$"
  if printf '%s' "$value" > "$tmp" 2>/dev/null && mv -f "$tmp" "$target" 2>/dev/null; then
    return 0
  fi
  rm -f "$tmp" 2>/dev/null || true
  return 1
}

# 被 Jenkins 中止 / 超时（SIGTERM）时把现场说清楚：容器可能已经换成新镜像但没走完健康检查，
# 状态文件还停在旧版。不自动回滚（回滚自己也可能被中断），只打印线上停在哪一版、容器什么状态。
on_signal() {
  err "收到信号 ${1}，部署被中止"
  err "⚠ 这次中止**不会**自动回滚：线上可能已经是新容器、状态文件还停在旧版，需要人工确认后再决定是否回滚"
  err "线上状态：状态文件=$(cat "$STATE_FILE" 2>/dev/null || echo '<读不到>')  .prev=$(cat "${STATE_FILE}.prev" 2>/dev/null || echo '<读不到>')"
  docker inspect -f '容器 {{.Name}} 镜像={{.Config.Image}} 状态={{.State.Status}} 健康={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' \
    "$SERVICE" 2>/dev/null || err "docker inspect ${SERVICE} 拿不到"
  exit 143
}

: "${IMAGE:?必须注入 IMAGE}"
: "${TAG:?必须注入 TAG}"
: "${SERVICE:?必须注入 SERVICE}"

DEPLOY_ROOT="${DEPLOY_ROOT:-/volume1/docker}"
SERVICE_DIR="${DEPLOY_ROOT}/${SERVICE}"
STATE_FILE="${SERVICE_DIR}/.deploy-state"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-120}"
HEALTH_INTERVAL="${HEALTH_INTERVAL:-3}"
ROLLBACK_ON_FAIL="${ROLLBACK_ON_FAIL:-true}"
# 回滚后复查健康的次数：默认 20 次，每次最多约 8s（查容器状态 + HTTP 探针 -m 5 + 间隔 3s）
ROLLBACK_HEALTH_TRIES="${ROLLBACK_HEALTH_TRIES:-20}"

# 部署互斥锁必须落在部署目录里：NAS 的部署跑在 `docker run --rm` 的帮手容器里，
# 那个容器没挂 /tmp → 锁落进容器私有 /tmp = 每次全新容器 = 并发部署各拿各的锁 = 互斥失效
# （mm-studio 2026-11-17 因此出过一次服务下线事故）。
# 第一道保险是**共享库 release-pipeline** 的 `options { disableConcurrentBuilds() }`
# （在库里，不在本仓库的 Jenkinsfile 里）；这里是第二道 —— flock 不可用时默认中止部署
# （只有显式 DEPLOY_LOCK_ALLOW_NO_FLOCK=1 才放行），宁可不上线也不并发重建。
DEPLOY_LOCK="${DEPLOY_LOCK:-${SERVICE_DIR}/.deploy.lock}"
DEPLOY_LOCK_WAIT="${DEPLOY_LOCK_WAIT:-900}"
DEPLOY_LOCK_REQUIRE_SHARED="${DEPLOY_LOCK_REQUIRE_SHARED:-1}"

log "服务=${SERVICE}  镜像=${IMAGE}:${TAG}"
log "目录=${SERVICE_DIR}"
# 帮手容器没有固定名字：把容器 id 打出来，构建被中止后运维能在 NAS 上找到它（docker logs / docker stop）
log "帮手容器 id=$(hostname 2>/dev/null || echo '<取不到>')"

command -v docker >/dev/null || { err "docker 不可用"; exit 1; }
docker compose version >/dev/null 2>&1 || { err "docker compose 插件不可用"; exit 1; }
# compose 的存在性等拿到锁、换成暂存的新版之后再保证（首次部署时这里还没有文件）：
# 原来 deploy.sh 在锁外就把新版拷进来了，所以这里能直接查；现在拷贝挪进了锁内
if [ -z "${STAGE_COMPOSE:-}" ] && [ ! -f "${SERVICE_DIR}/docker-compose.yaml" ]; then
  err "缺少 ${SERVICE_DIR}/docker-compose.yaml（也没有暂存的新版可换）"
  exit 1
fi

cd "$SERVICE_DIR"

# ---------- 锁位置自检 ----------
if [ "$DEPLOY_LOCK_REQUIRE_SHARED" = "1" ]; then
  case "$DEPLOY_LOCK" in
    "${SERVICE_DIR}"/*) log "部署锁落在共享的部署目录 ✓（${DEPLOY_LOCK}）" ;;
    *)
      err "部署锁 ${DEPLOY_LOCK} 不在部署目录 ${SERVICE_DIR} 里 → 中止部署（并发重建会打下线服务）"
      exit 1
      ;;
  esac
fi

# ---------- 部署互斥锁 ----------
# 回滚路径（rollback.sh）已经先拿了锁才读 .prev / 还原 compose：它把锁的 fd 传下来，
# 这里不能再 flock 一次（同一文件的不同 fd 会互相等 → 死锁）
if [ "${DEPLOY_LOCK_ALREADY_HELD:-0}" = "1" ]; then
  log "部署锁已由调用方持有（回滚路径）✓"
elif command -v flock >/dev/null 2>&1; then
  exec 9>"$DEPLOY_LOCK"
  if ! flock -w "$DEPLOY_LOCK_WAIT" 9; then
    err "等部署锁超时（${DEPLOY_LOCK_WAIT}s）—— 已有别的部署在进行，本次放弃（不并发重建）"
    exit 1
  fi
  log "已拿到部署锁 ✓"
elif [ "${DEPLOY_LOCK_ALLOW_NO_FLOCK:-0}" = "1" ]; then
  log "flock 不可用，但 DEPLOY_LOCK_ALLOW_NO_FLOCK=1 → 放行（只剩 disableConcurrentBuilds 一道保险）"
else
  err "flock 不可用 → 无法保证部署互斥，中止部署（并发重建会打下线服务）"
  exit 1
fi

# ---------- 信号处理（拿到锁之后再装：被中止时至少把现场说清楚） ----------
# Jenkins 侧 Abort / 30 分钟超时会发 SIGTERM：这时容器可能已经换成新镜像但没走完健康检查，
# 状态文件还停在旧版 —— 原来脚本没有 trap，进程直接死掉，构建只发一条「中止」通知，
# 运维不知道线上停在哪一版、容器是什么状态。
trap 'on_signal TERM' TERM
trap 'on_signal INT' INT

# 上次写到一半被 SIGKILL 留下的临时状态文件（write_state 的 .tmp.$$）：放在锁内清，避免误删并发部署正在写的那个
rm -f "${STATE_FILE}".tmp.* 2>/dev/null || true

# ---------- 记录当前版本（回滚基准） ----------
PREV_TAG=""
[ -f "$STATE_FILE" ] && PREV_TAG="$(cat "$STATE_FILE" 2>/dev/null || true)"
log "当前版本=${PREV_TAG:-<首次部署>}"

COMPOSE_BAK="${COMPOSE_BAK:-${SERVICE_DIR}/.docker-compose.yaml.bak}"
# ---------- compose：备份旧版 + 换成新版（必须在锁内） ----------
# 原来由 deploy.sh 在**锁外**做：一次部署与一次回滚交错时，回滚刚把 .bak 还原成旧 compose，
# 部署又把它覆盖成新版、并把 .bak 写成刚还原的那份 → 回滚基准错一版（旧镜像配新 compose）。
# 挪进锁内之后，回滚与部署不会同时动 compose；回滚路径不传 STAGE_COMPOSE，也就不会碰 .bak。
STAGE_COMPOSE="${STAGE_COMPOSE:-}"
COMPOSE_SWAPPED=0
if [ -n "$STAGE_COMPOSE" ]; then
  # 传了路径却找不到文件 = 暂存挂载坏了：不能当成「回滚路径」悄悄沿用旧 compose（那会拿旧 compose 跑新镜像）
  [ -f "$STAGE_COMPOSE" ] || { err "STAGE_COMPOSE=${STAGE_COMPOSE} 不存在（暂存挂载坏了）→ 中止部署"; exit 1; }
  if [ -f "${SERVICE_DIR}/docker-compose.yaml" ]; then
    cp "${SERVICE_DIR}/docker-compose.yaml" "$COMPOSE_BAK" || { err "备份 compose 回滚基准失败（${COMPOSE_BAK}）"; exit 1; }
    log "compose 回滚基准已备份到 ${COMPOSE_BAK}"
  else
    log "没有现成的 compose（首次部署）→ 不写回滚基准"
  fi
  cp "$STAGE_COMPOSE" "${SERVICE_DIR}/docker-compose.yaml" || { err "写新版 compose 失败"; exit 1; }
  COMPOSE_SWAPPED=1
  log "compose 已换成暂存的新版"
else
  log "没有暂存的 compose（回滚路径）→ 沿用当前 compose，不动回滚基准"
fi

# ---------- 健康检查 ----------
# 定义排在最前面：同版本跳过、回滚后的复查都要用（compose up 失败时会立刻回滚，那时函数必须已定义）
check_health() {
  # 容器状态优先看 healthcheck（镜像自带）；没有 healthcheck 的容器退化为看 running
  local cids cid st
  cids="$(docker compose ps -q 2>/dev/null || true)"
  [ -n "$cids" ] || { echo "no-container"; return 1; }
  for cid in $cids; do
    st="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || echo unknown)"
    case "$st" in
      healthy|running) ;;
      *) echo "$st"; return 1 ;;
    esac
  done
  echo "healthy"
  return 0
}

http_probe() {
  case "$1" in
    # -m 15 与镜像 HEALTHCHECK 的 --timeout=15s 对齐：账单导入是同步的（2 万行实测 3–5 秒，NAS 上更慢），
    # 期间整个进程无响应，5 秒会把正常的大额导入判成不健康 → 把一次健康部署自动回滚掉
    http://*|https://*) curl -fsS -m 15 -o /dev/null "$1" ;;
    *) log "HEALTH_URL 非 http(s)，忽略"; return 1 ;;
  esac
}

# 容器健康且 HTTP 探针通过（没配 HEALTH_URL 就只看容器）
service_ok() {
  local st
  st="$(check_health || true)"
  { [ "$st" = "healthy" ] || [ "$st" = "running" ]; } || return 1
  [ -z "${HEALTH_URL:-}" ] || http_probe "$HEALTH_URL"
}

# 失败时把容器日志带进构建日志：否则启动报错、迁移失败、端口占用这些根因只能登机器看
dump_logs() { docker compose logs --tail=60 --no-color 2>&1 | sed 's/^/    /' || true; }

# 外部 docker 命令给上限：Harbor 或 daemon 卡住时裸命令会一直挂到 Jenkins 的 30 分钟超时，
# 那时构建被中止、线上停在哪一版没人说得清。镜像里没有 timeout 就退回裸调用（宁可慢，也不因为缺命令而部署失败）。
DOCKER_CMD_TIMEOUT="${DOCKER_CMD_TIMEOUT:-300}"
docker_to() {
  if command -v timeout >/dev/null 2>&1; then
    timeout "$DOCKER_CMD_TIMEOUT" "$@"
  else
    "$@"
  fi
}

# ---------- 同一个 sha 已部署过 → 跳过（别白重启一次服务）----------
# 一次 push 会触发两个构建（webhook + SCM 轮询），镜像内容完全一样 → 第二次不再重启容器。
# TAG 形如 `<构建号>-<sha7>` → 只比 sha 部分。
# 跳过之前先确认服务真的还在：线上挂着时重跑同一提交是最常见的救火操作，不能「成功」了却什么都没做
NEW_SHA="${TAG##*-}"
PREV_SHA="${PREV_TAG##*-}"
# ⚠️ 回滚路径（ROLLBACK_ON_FAIL=false）**不能**走这个跳过分支：rollback.sh 传的 TAG 是 .deploy-state.prev，
# 而这里读到的 PREV_TAG 是 .deploy-state（当前那版）。两者同提交、只差构建号时（同一提交在服务不健康时被重新部署过
# 就会留下这种状态对），跳过分支会「服务健康就 exit 0」—— 回滚脚本报成功，线上却还是那个已知坏版本。
if [ "$ROLLBACK_ON_FAIL" = "true" ] && [ -n "$PREV_TAG" ] && [ "$NEW_SHA" = "$PREV_SHA" ] && [ "$PREV_TAG" != "$TAG" ]; then
  if service_ok; then
    log "同一版本已部署且服务健康（sha=${NEW_SHA}，现 tag=${PREV_TAG}）→ 跳过重启（本次 tag=${TAG} 仅构建号不同）"
    # ⚠️ 跳过时 compose 文件已经被本脚本换成新版（锁内），但容器没换 —— 文件与线上容器不一致；
    #   更要命的是下次部署失败时 .bak 会被记成这个「从未生效过的新版」，回滚就成了「旧镜像 + 新 compose」。
    #   所以跳过时把 compose 还原成部署前那份（.bak 正是它）。还原失败只告警：跳过本身是成功路径。
    cp "$COMPOSE_BAK" "${SERVICE_DIR}/docker-compose.yaml" \
      || log "⚠️ 还原部署前的 compose 失败：文件仍是新版，与线上容器不一致，下次回滚基准会错一版"
    # ⚠️ 跳过时**不要**把本次 TAG 写进 .deploy-state：它同时是下次部署失败时的自动回滚基准（PREV_TAG）。
    #   跳过意味着容器没换，线上跑的仍是 ${PREV_TAG}；把没部署过的 ${TAG} 写进去，
    #   下次部署失败就会「回滚」到一个从未跑过的镜像（Harbor 里拉得到，但线上从没验证过它）。
    #   版本一致性与冒烟都按 sha 比对（scripts/verify_deploy_state.sh / scripts/smoke.sh），
    #   同一个提交只差构建号算通过，所以不写状态文件也不会假红。
    # set -euo pipefail 下这行失败会把「成功跳过」报成部署失败
    docker compose ps | sed 's/^/    /' || true
    exit 0
  fi
  log "同一版本已部署（sha=${NEW_SHA}，现 tag=${PREV_TAG}）但服务不健康 → 照常重新部署"
fi

# ---------- 拉镜像 ----------
log "拉取 ${IMAGE}:${TAG}"
if ! docker_to docker pull "${IMAGE}:${TAG}"; then
  err "镜像拉取失败: ${IMAGE}:${TAG}"
  # compose 已经在锁内换成了新版：拉不到镜像就退出的话，磁盘上会留着一份从未生效过的新 compose，
  # 下次部署把它备份成 .bak → 回滚基准错一版（旧镜像配新 compose）。这里先还原。
  if [ "$COMPOSE_SWAPPED" = "1" ] && [ -f "$COMPOSE_BAK" ]; then
    if cp "$COMPOSE_BAK" "${SERVICE_DIR}/docker-compose.yaml"; then
      log "已把 compose 还原成部署前那份（${COMPOSE_BAK}）"
    else
      err "还原 compose 失败：磁盘上的 compose 仍是没生效过的新版，下次回滚基准会错一版，请人工核对"
    fi
  fi
  exit 1
fi

# ---------- 回滚 ----------
# 两条失败路径（compose up 失败 / 健康检查不过）共用；失败时旧容器已被 compose 停掉，
# 不回滚就是服务下线。
rollback() {
  if [ "$ROLLBACK_ON_FAIL" != "true" ]; then
    log "已禁用回滚（ROLLBACK_ON_FAIL=${ROLLBACK_ON_FAIL}）"
    return
  fi
  if [ -n "$PREV_TAG" ]; then
    log "回滚到 ${PREV_TAG}"
    export TAG="$PREV_TAG"
    [ -f "$COMPOSE_BAK" ] && cp "$COMPOSE_BAK" "${SERVICE_DIR}/docker-compose.yaml"
    # 回滚只换镜像、不回库结构：库里已跑过更新的迁移时，回旧镜像会坏（见 check-rollback-schema.sh 头部）。
    # 与手动回滚（rollback.sh）用同一判据。
    # ⚠️ 只有 exit 3（明确判定「库比目标镜像新」）才拦；其余非 0 一律当作「判据本身跑不起来」→ 警告并放行。
    # 判据站在救火路上，它自己出故障绝不能变成「不回滚」—— 那会让一次失败的部署直接变成服务下线
    # （旧容器已被 compose up 停掉）。
    # 变量用 `VAR=值 sh 脚本` 显式传：PREV_TAG / SERVICE_DIR / SERVICE 在本脚本里只是 shell 变量、从未 export，
    # 子进程看不到会让判据死在 `: "${PREV_TAG:?}"` 上（上一版就是这么把自动回滚堵死的）。
    if [ -f /staging/check-rollback-schema.sh ]; then
      # ⚠️ 必须 `|| rc=$?`：这段在 `set -euo pipefail` 里，裸调用返回非 0 会让脚本**当场退出**，
      # 后面的 `rc=$?` / `if [ "$rc" = 3 ]` / elif 放行 全是死代码 —— 判据自身故障（exit 1/2/127）时
      # 根本不会回滚，而旧容器已被 compose up 停掉 → 服务下线。rollback.sh 上一轮已经这么改了，
      # 这里原来漏了（当时只改了注释和判断，没处理 set -e）。
      rc=0
      SERVICE="$SERVICE" IMAGE="$IMAGE" PREV_TAG="$PREV_TAG" SERVICE_DIR="$SERVICE_DIR" \
        sh /staging/check-rollback-schema.sh || rc=$?
      if [ "$rc" = 3 ]; then
        err "schema 校验不通过（库比目标镜像新）：不自动回滚，线上仍是失败的那一版，必须人工处理（见 deploy/README.md 的手动回滚）"
        return
      elif [ "$rc" != 0 ]; then
        log "⚠ 库结构判据没能跑完（退出码 ${rc}），按「无法判定」放行 —— 回滚继续"
      fi
    else
      log "⚠ 没有 /staging/check-rollback-schema.sh（暂存挂载坏了？）→ 跳过库结构判据，回滚继续"
    fi
    if docker_to docker compose up -d --no-deps --force-recreate; then
      log "回滚完成 ✓ 版本=${PREV_TAG}"
    else
      err "回滚失败！人工介入，目标版本=${PREV_TAG}"
    fi
  elif [ -f "$COMPOSE_BAK" ]; then
    # 首次部署（没有 .deploy-state）：回到流水线覆盖之前的 compose。
    # 现网首次切换就是这种情况 —— 旧 compose 指向原来的镜像，还原它即恢复原服务。
    log "首次部署，无历史版本记录 → 还原部署前的 compose（${COMPOSE_BAK}）"
    cp "$COMPOSE_BAK" "${SERVICE_DIR}/docker-compose.yaml"
    # 备份里如果还是流水线同步的那份（镜像写的是 ${IMAGE}:${TAG} 变量），「还原」只会把刚失败的新镜像再跑一遍，
    # 却会打「已恢复部署前的服务 ✓」。这种情况不能猜：明说无从回滚，交给人工。
    if grep -q '\${TAG}' "${SERVICE_DIR}/docker-compose.yaml" 2>/dev/null; then
      err "还原的 compose 仍用 \${IMAGE}:\${TAG} 变量（是流水线同步的那份，不是手写的旧 compose）：无从回滚，人工介入"
      return
    fi
    if docker_to docker compose up -d --no-deps --force-recreate; then
      log "已恢复部署前的服务 ✓"
    else
      err "恢复失败！人工介入"
    fi
  else
    log "首次部署且没有 compose 备份 → 无从回滚，人工介入"
  fi
  docker compose ps 2>&1 | sed 's/^/    /' || true
  # 回滚后确认服务真的回来了：只报告，不改退出码（部署本身已经失败）
  local i
  LAST="unknown"
  for i in $(seq 1 "$ROLLBACK_HEALTH_TRIES"); do
    if service_ok; then
      log "回滚后健康检查通过 ✓"
      return 0
    fi
    LAST="$(check_health || true)"
    sleep "$HEALTH_INTERVAL"
  done
  err "回滚后服务仍未恢复（最后状态=${LAST}）→ 人工介入"
  dump_logs
}

# ---------- 回滚基准镜像预检 ----------
# 回滚靠的是旧镜像还拿得到：本地已被清理时先从仓库拉回来；仓库里也没了只能告警（这次部署一旦失败将无法自动回滚）
if [ -n "$PREV_TAG" ] && ! docker image inspect "${IMAGE}:${PREV_TAG}" >/dev/null 2>&1; then
  if docker_to docker pull -q "${IMAGE}:${PREV_TAG}" >/dev/null 2>&1; then
    log "回滚基准镜像 ${PREV_TAG} 本地已被清理，已从仓库拉回"
  else
    log "⚠️ 回滚基准镜像 ${IMAGE}:${PREV_TAG} 本地与仓库都拿不到：本次部署若失败无法自动回滚，请盯紧结果"
  fi
fi

# ---------- 重建容器 ----------
export IMAGE TAG
log "重建容器"
if ! docker_to docker compose up -d --remove-orphans; then
  err "docker compose up 失败 → 走回滚（否则旧容器已停、新容器没起来 → 服务下线）"
  dump_logs
  rollback
  exit 1
fi

# ---------- 健康检查 ----------
log "健康检查（最长 ${HEALTH_TIMEOUT}s）"
DEADLINE=$(( $(date +%s) + HEALTH_TIMEOUT ))
LAST="unknown"
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
  LAST="$(check_health || true)"
  if [ "$LAST" = "healthy" ] || [ "$LAST" = "running" ]; then
    if [ -n "${HEALTH_URL:-}" ] && ! http_probe "$HEALTH_URL"; then
      log "容器=${LAST} 但 HTTP 探针未过，继续等"
    else
      # 记下上一版：冒烟 / 版本一致性是在**部署成功之后**才失败的，那时 .deploy-state 已经是这一版，
      # scripts/rollback.sh 要靠 .deploy-state.prev 才知道该退回哪一版（不记的话只能人工去 Harbor 翻）。
      # 回滚自己跑的那一趟（ROLLBACK_ON_FAIL=false）**不能写**：此时 .deploy-state 是刚失败的那一版，
      # 写进去等于把「上一版」改成已知坏版本 —— 连续两次失败就会把坏版本再拉回来。
      # 同 tag 重复部署时不要把 .prev 写成与 .deploy-state 相同的值：否则下一次自动回滚会变成「原地重建还报成功」
      if [ "$ROLLBACK_ON_FAIL" = "true" ] && [ -n "$PREV_TAG" ] && [ "$PREV_TAG" != "$TAG" ]; then
        write_state "${STATE_FILE}.prev" "$PREV_TAG" || err "写 ${STATE_FILE}.prev 失败（回滚基准可能停在旧值）"
      fi
      # 状态文件写失败不判部署失败：容器已经健康跑着本次镜像，版本一致性会以容器实际镜像为准
      # （见 verify_deploy_state.sh）；为它 exit 1 反而会触发一次不必要的回滚
      write_state "$STATE_FILE" "$TAG" || err "写 ${STATE_FILE} 失败（部署本身已成功，版本一致性会以容器实际镜像为准）"
      log "部署成功 ✓ 版本=${TAG}"
      # 容器已健康、状态文件已写新 tag 之后失败，流水线会判部署失败并回滚掉这个健康的新版
      docker compose ps | sed 's/^/    /' || true
      exit 0
    fi
  fi
  sleep "$HEALTH_INTERVAL"
done

err "健康检查未通过（最后状态=${LAST}）"
dump_logs
rollback
exit 1
