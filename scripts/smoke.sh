#!/usr/bin/env bash
# 部署后冒烟（**在 Jenkins 代理上跑**；由共享库 release-pipeline 的「冒烟（生产）」stage 调起 —— 本项目不发 staging）。
#
# 为什么不让库直接 curl 目标机的 health：Jenkins 跑在容器里，`http://127.0.0.1:5111/healthz`
# 在容器里指向的是 Jenkins 自己（假绿）。所以这里自己来，**全程只读**（不改配置、不重启容器）：
#   1) 跑的就是本次构建的镜像：仓库必须是 `${IMAGE}`，tag 的 **sha 部分**必须等于本次 TAG 的 sha 部分
#      （同一个提交重复构建时 remote-deploy.sh 会跳过重启，容器仍跑上一个构建号，镜像内容一致 → 不该红；
#        不同提交 = 部署没生效 / 已回滚 → 红）；
#   2) 容器 running + healthy（镜像自带 HEALTHCHECK，探容器内的 /healthz）；
#   3) 再从**宿主侧**打一次 /healthz —— 用 **host 网络的帮手容器**（与 scripts/deploy.sh 同一套）。
#      ⚠️ 不要靠"容器默认网关 = 宿主地址"去推算：容器里的 awk 不认十六进制网关
#      （`printf "%d", "0xAC"` → 0）→ 算出 `0.0.0.0`（mm-studio Build 818 就是这么假红的）。
#
# 环境变量（库注入，**全部必填**；缺一个就红 —— 无法判定 ≠ 通过）：
#   IMAGE / TAG   本次构建的镜像与版本（库在「构建产物」stage 里设 env.IMAGE / env.TAG）
#   SMOKE_TARGET  nas（库：生产段用 params.TARGET；本项目不发布 staging）
# 失败即红（回滚是 remote-deploy.sh 的职责，这里不重复做）。
set -uo pipefail

log() { printf '[smoke] %s\n' "$*"; }
fail() { printf '[smoke][FAIL] %s\n' "$*" >&2; exit 1; }

# ---------- 必填校验（fail-closed）----------
# ⚠️ 不再有 all/both 缺省：默认把生产与 staging 串在一起验，staging 冒烟会被生产状态拖累
#    （反之亦然），而且验错了对象也看不出来 → 缺省与未知值一律红。
[ -n "${IMAGE:-}" ] || fail "没有注入 IMAGE → 无法判定容器跑的是不是本次构建的镜像"
[ -n "${TAG:-}" ] || fail "没有注入 TAG → 无法判定容器跑的是不是本次构建的镜像"
case "${SMOKE_TARGET:-}" in
  nas) ;;
  *) fail "SMOKE_TARGET 必填且只能是 nas（收到 '${SMOKE_TARGET:-<空>}'）" ;;
esac

# host 网络的帮手容器（带 curl）：整个脚本共用一个，退出时删掉
HELPER_IMAGE="${HELPER_IMAGE:-jenkins-jenkins:latest}"
# 帮手镜像没有 RepoDigest（本地构建），钉不了 digest：NAS 应用商店更新 :latest 会换掉 docker CLI 与
# entrypoint，5 条部署关键路径同时受影响。这里只警告不中止 —— 拦的话 NAS 一次更新就会让所有部署失败。
# 预期 ID 的唯一来源是 scripts/helper-image.env（五个脚本共用那份，核对后改那一处；也可用环境变量覆盖）。
HELPER_ENV="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/helper-image.env"
[ -f "$HELPER_ENV" ] || fail "缺少 ${HELPER_ENV}（帮手镜像预期 ID 的唯一来源）"
. "$HELPER_ENV"
HELPER_ID_ACTUAL="$(docker image inspect "$HELPER_IMAGE" --format '{{.Id}}' 2>/dev/null || true)"
if [ -n "$HELPER_ID_ACTUAL" ] && [ "$HELPER_ID_ACTUAL" != "$HELPER_ID_EXPECTED" ]; then
  echo "[warn] 帮手镜像 ID 变了：${HELPER_ID_ACTUAL}（预期 ${HELPER_ID_EXPECTED}）—— NAS 应用商店可能更新过它，docker CLI / entrypoint 行为可能已变" >&2
fi
SMOKE_C="mmci-smoke-$$"
docker rm -f -v "$SMOKE_C" >/dev/null 2>&1 || true
docker run -d --name "$SMOKE_C" --network host --entrypoint sleep "$HELPER_IMAGE" 600 >/dev/null \
  || fail "起不了 host 网络的帮手容器（${HELPER_IMAGE}）"
trap 'docker rm -f -v "$SMOKE_C" >/dev/null 2>&1 || true' EXIT

# check <容器名> <宿主端口> <标签>
check() {
  local name="$1" port="$2" label="$3" i status health img img_repo img_tag out ok=0
  local login_body root_code js_code css_code

  # ① 跑的就是本次构建的镜像 —— 部署失败已回滚、或被别的构建覆盖时，这里红（而不是照样绿）
  img="$(docker inspect -f '{{.Config.Image}}' "$name" 2>/dev/null || true)"
  [ -n "$img" ] || fail "${label}：${name} 容器不存在（docker inspect 拿不到）"
  img_repo="${img%:*}"; img_tag="${img##*:}"
  [ "$img_repo" = "$IMAGE" ] || fail "${label}：${name} 跑的是 ${img}，不是本项目的镜像 ${IMAGE}"
  # 比 sha 而不是完整 tag：同一个提交重复构建（webhook + SCM 轮询）时 remote-deploy.sh 会跳过重启，
  # 容器仍跑上一个构建号，但镜像内容与本次完全一致 —— 这时判失败会把「线上挂着时重跑同一提交」这条救火路径堵死。
  [ "${img_tag##*-}" = "${TAG##*-}" ] \
    || fail "${label}：${name} 跑的是 ${img}，不是本次构建的 ${IMAGE}:${TAG}（部署没生效 / 已回滚）"
  log "✓ ${label}：${name} 运行镜像 = ${img}"

  # ② 容器 running + healthy
  for i in $(seq 1 20); do
    out=$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' \
      "$name" 2>/dev/null || echo 'missing none')
    status=${out%% *}
    health=${out##* }
    [ "$status" != missing ] || fail "${label}：${name} 容器不见了（docker inspect 拿不到）"
    # 没有健康状态 = 镜像/编排没配 HEALTHCHECK → 重试也没用，直接红：
    # 否则 deploy 的健康检查与这里都只剩「running」一个判据，HEALTHCHECK 被去掉就再也发现不了。
    [ "$health" != none ] || fail "${label}：${name} 没有健康状态（没配 HEALTHCHECK）→ 要求 running/healthy，判失败"
    if [ "$status" = running ] && [ "$health" = healthy ]; then
      log "✓ ${label}：${name} running/healthy（第 ${i} 次）"
      ok=1
      break
    fi
    log "… ${label}：${status}/${health}（第 ${i} 次，6s 后重试）"
    sleep 6
  done
  [ "$ok" = 1 ] || fail "${label}：${name} 重试 20 次后仍不是 running/healthy（最后 ${status}/${health}）"

  # ③ 宿主侧再打一次 /healthz（兜底：容器内探针只看得到容器自己）
  #    -m 15 与镜像 HEALTHCHECK 的 --timeout=15s 对齐：账单导入期间整个进程无响应（2 万行 3–5 秒，NAS 上更慢），
  #    10 秒会把正常的大额导入判成不健康 → 冒烟红 → 把一次健康部署回滚掉
  ok=0
  for i in $(seq 1 10); do
    if docker exec "$SMOKE_C" curl -fsS -m 15 -o /dev/null "http://127.0.0.1:${port}/healthz"; then
      log "✓ ${label}：/healthz（宿主侧 127.0.0.1:${port}，第 ${i} 次）"
      ok=1
      break
    fi
    log "… ${label}：/healthz 不通（第 ${i} 次，3s 后重试）"
    sleep 3
  done
  [ "$ok" = 1 ] || fail "${label}：/healthz 从宿主侧 10 次都不通（127.0.0.1:${port}）"

  # ④ 启动日志里不能有「外键迁移失败」：迁移失败只打日志、应用照常启动（src/db.js 的设计取舍），
  #    所以容器会 healthy、/healthz 会通，但库其实停在未迁移的结构上 —— 只有日志能看出来。
  #    ⚠️ 读不到日志**不算红**（docker logs 偶发失败不该把一次正常部署判死），只警告；
  #    真的看到失败标记才红。
  #    ⚠️ 取**开头** 200 行而不是 --tail 200：同 sha 跳过时容器根本没重建（remote-deploy.sh 的跳过路径），
  #    可能已经跑了几个星期，启动日志早就被挤出 --tail 的窗口 —— 那时这条判据恒为「无迁移失败」，是假绿。
  #    `|| true`：head 提前关管道会让 docker logs 收到 SIGPIPE，不能因此判成「读不到日志」。
  logs="$(docker logs "$name" 2>&1 | head -200 || true)"
  if [ -n "$logs" ]; then
    if printf '%s' "$logs" | grep -q '外键迁移失败'; then
      fail "${label}：${name} 启动日志里有「外键迁移失败」—— 库停在了未迁移的结构上（见 src/db.js 的迁移段与 deploy/README.md）"
    fi
    log "✓ ${label}：${name} 启动日志无迁移失败"
  else
    log "⚠ ${label}：读不到 ${name} 的日志（docker logs 失败或为空），跳过这条判据"
  fi

  # ⑤ 只读功能探针（不含任何凭据、不写任何数据）：能起来 ≠ 能用。
  #    模板渲染错、某个查询在生产数据上炸掉这类问题，/healthz 那一条 SQL 是发现不了的 ——
  #    容器会 healthy、/healthz 会通，但用户打开全是 500。
  #    四条都不需要登录：登录页能打开且带 CSRF 令牌、未登录访问首页应 302、两个静态资源要能取到。
  login_body="$(docker exec "$SMOKE_C" curl -fsS -m 15 "http://127.0.0.1:${port}/login" 2>/dev/null || true)"
  [ -n "$login_body" ] || fail "${label}：/login 读不到正文（页面渲染可能坏了）"
  case "$login_body" in
    *'name="_csrf"'*) : ;;
    *) fail "${label}：/login 没有 CSRF 令牌（模板渲染可能坏了）" ;;
  esac
  root_code="$(docker exec "$SMOKE_C" curl -sS -m 15 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${port}/" 2>/dev/null || echo 000)"
  [ "$root_code" = 302 ] || fail "${label}：未登录访问 / 返回 ${root_code}（应为 302 到登录页）"
  js_code="$(docker exec "$SMOKE_C" curl -sS -m 15 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${port}/static/js/app.js" 2>/dev/null || echo 000)"
  [ "$js_code" = 200 ] || fail "${label}：/static/js/app.js 返回 ${js_code}（应为 200）"
  css_code="$(docker exec "$SMOKE_C" curl -sS -m 15 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${port}/static/css/app.css" 2>/dev/null || echo 000)"
  [ "$css_code" = 200 ] || fail "${label}：/static/css/app.css 返回 ${css_code}（应为 200）"
  log "✓ ${label}：只读功能探针通过（/login 带令牌、/ 302、app.js 与 app.css 200）"

  # ⑥ 数据卷必须挂在 /data：compose 的 `./data:/data` 写错（少一层目录 / 指向新目录 / 大小写）时，
  #    应用会在**空库**上 bootstrapAdmin 正常起来 —— 容器 healthy、/healthz 通、上面几条全绿，
  #    但用户打开发现账本空了。部署判成功、线上数据「消失」，只有这一条能拦住。
  local has_data probe_state
  has_data="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}yes{{end}}{{end}}' "$name" 2>/dev/null || true)"
  [ "$has_data" = "yes" ] || fail "${label}：${name} 没有把数据卷挂到 /data（当前挂载：$(docker inspect -f '{{range .Mounts}}{{.Source}} -> {{.Destination}} {{end}}' "$name" 2>/dev/null || echo 读不到)）—— 应用可能在空库上运行"
  log "✓ ${label}：数据卷已挂到 /data"

  # ⑦ 告警探针必须在跑：它是线上唯一的告警源（应用容器挂了它还在跑）。被手工 stop 之后
  #    `docker compose ps -q` 就不再列它 → 部署健康检查遍历不到 → 一次正常发布照样绿，线上从此没人喊。
  #    探针刚重建时可能短暂处于 restarting，给 3 次机会（共 6 秒）。
  probe_state=""
  for _ in 1 2 3; do
    probe_state="$(docker inspect -f '{{.State.Status}}' hl-healthz-probe 2>/dev/null || true)"
    [ "$probe_state" = "running" ] && break
    sleep 2
  done
  [ "$probe_state" = "running" ] || fail "${label}：告警探针容器 hl-healthz-probe 不在运行（状态 ${probe_state:-不存在}）—— 线上失去唯一告警源；先 docker start hl-healthz-probe 再发版"
  log "✓ ${label}：告警探针容器在运行"
}

case "$SMOKE_TARGET" in
  nas) check homeledger 5111 "生产" ;;
  # 上面已校验过；留这一条只为防「上面改了、这里忘了改」时静默通过
  *) fail "未知 SMOKE_TARGET=${SMOKE_TARGET}（应为 nas）" ;;
esac

log "冒烟通过 ✓"
