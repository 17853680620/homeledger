#!/bin/bash
# 家账簿回滚编排（Jenkins 侧执行，在工作区里跑）—— 冒烟 / 版本一致性失败后回到上一版
#
# 由共享库 release-pipeline 的 `rollbackOnFailure` 在「部署阶段已经成功过」之后失败时调用
# （库在 post.failure 里跑它，并按目标机逐台注入 DEPLOY_ROOT / HEALTH_URL 与 Harbor 凭据）。
#
# 与 scripts/deploy.sh 的差别：
#   · 不暂存新的 compose —— 要回退，用目标机上部署时备份的 .docker-compose.yaml.bak；
#   · TAG 不从流水线来，而是读目标机的 .deploy-state.prev（部署前那一版）；
#   · 关掉 remote-deploy.sh 自己的二次回滚（ROLLBACK_ON_FAIL=false），避免连环回滚把现场弄乱。
#
# 用法（库注入）：
#   IMAGE=127.0.0.1:5000/homeledger/app SERVICE=homeledger DEPLOY_ROOT=/volume1/docker \
#   HEALTH_URL=http://127.0.0.1:5111/healthz HARBOR_USER=... HARBOR_PASS=... bash scripts/rollback.sh
set -euo pipefail

log() { printf '[rollback] %s\n' "$*"; }
err() { printf '[rollback][ERROR] %s\n' "$*" >&2; }

: "${IMAGE:?必须注入 IMAGE}"
: "${SERVICE:?必须注入 SERVICE}"
: "${HARBOR_USER:?必须注入 HARBOR_USER（Jenkins 凭据库 harbor-homeledger）}"
: "${HARBOR_PASS:?必须注入 HARBOR_PASS（Jenkins 凭据库 harbor-homeledger）}"
REGISTRY="${REGISTRY:-${IMAGE%%/*}}"
export REGISTRY

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_ROOT="${DEPLOY_ROOT:-/volume1/docker}"
SERVICE_DIR="${DEPLOY_ROOT}/${SERVICE}"
NAS_HOST_JENKINS_HOME="${NAS_HOST_JENKINS_HOME:-/volume1/docker/jenkins/jenkins_home}"
JOB_NAME="${JOB_NAME:-${SERVICE}}"
# 暂存目录：**容器内路径**写（容器看不到 /volume1），**宿主路径**给帮手容器挂载
# ⚠️ 宿主路径必须按**实际工作区**的名字拼，不能按 job 名（主工作区被占用时 Jenkins 会开 `homeledger@2`，
#    详见 deploy.sh 同一处的说明）
WORKSPACE_DIR="${WORKSPACE:-/var/jenkins_home/workspace/${JOB_NAME}}"
STAGE_IN_CONTAINER="${WORKSPACE_DIR}/.stage-rollback"
STAGE_ON_HOST="${NAS_HOST_JENKINS_HOME}/workspace/$(basename "${WORKSPACE_DIR}")/.stage-rollback"

mkdir -p "$STAGE_IN_CONTAINER"
log "暂存目录：容器内 ${STAGE_IN_CONTAINER} ↔ 宿主 ${STAGE_ON_HOST}"
cp "${SCRIPT_DIR}/remote-deploy.sh" "${STAGE_IN_CONTAINER}/remote-deploy.sh"
cp "${SCRIPT_DIR}/check-rollback-schema.sh" "${STAGE_IN_CONTAINER}/check-rollback-schema.sh"
# 构建被中止时也要清暂存目录（下面那行 rm -rf 只在正常 / 失败路径跑得到）
trap 'rm -rf "$STAGE_IN_CONTAINER" 2>/dev/null || true' EXIT

# 帮手容器与 deploy.sh 同一套：同路径挂宿主目录 + docker.sock + host 网络 + compose 插件
DOCKER_GID="$(stat -c %g /var/run/docker.sock 2>/dev/null || true)"
[ -n "$DOCKER_GID" ] || { err "读不到 /var/run/docker.sock 的属组（帮手容器会连不上宿主 daemon）→ 中止回滚"; exit 1; }
log "启动帮手容器执行 NAS 侧回滚（目录 ${SERVICE_DIR}）"
RC=0
DEPLOY_LOCK="${SERVICE_DIR}/.deploy.lock"
DEPLOY_LOCK_REQUIRE_SHARED=1
HEALTH_URL="${HEALTH_URL:-}"
export IMAGE SERVICE DEPLOY_ROOT SERVICE_DIR HEALTH_URL DEPLOY_LOCK DEPLOY_LOCK_REQUIRE_SHARED
HELPER_IMAGE="${HELPER_IMAGE:-jenkins-jenkins:latest}"
# 同 smoke.sh：帮手镜像没有 RepoDigest，NAS 应用商店更新 :latest 会换掉 docker CLI 与 entrypoint。
# 只警告不中止；预期 ID 的唯一来源是 scripts/helper-image.env（五个脚本共用那份），也可用环境变量覆盖。
[ -f "${SCRIPT_DIR}/helper-image.env" ] || { err "缺少 ${SCRIPT_DIR}/helper-image.env（帮手镜像预期 ID 的唯一来源）"; exit 1; }
. "${SCRIPT_DIR}/helper-image.env"
HELPER_ID_ACTUAL="$(docker image inspect "$HELPER_IMAGE" --format '{{.Id}}' 2>/dev/null || true)"
if [ -n "$HELPER_ID_ACTUAL" ] && [ "$HELPER_ID_ACTUAL" != "$HELPER_ID_EXPECTED" ]; then
  echo "[warn] 帮手镜像 ID 变了：${HELPER_ID_ACTUAL}（预期 ${HELPER_ID_EXPECTED}）—— NAS 应用商店可能更新过它，docker CLI / entrypoint 行为可能已变" >&2
fi

docker run --rm --network host --group-add "$DOCKER_GID" --user 0:0 \
  -e IMAGE -e SERVICE -e DEPLOY_ROOT -e SERVICE_DIR -e HEALTH_URL \
  -e DEPLOY_LOCK -e DEPLOY_LOCK_REQUIRE_SHARED \
  -e HARBOR_USER -e HARBOR_PASS -e REGISTRY \
  -v "${SERVICE_DIR}:${SERVICE_DIR}" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "${STAGE_ON_HOST}:/staging:ro" \
  -v /usr/libexec/docker/cli-plugins:/usr/local/libexec/docker/cli-plugins:ro \
  -w "${SERVICE_DIR}" \
  "${HELPER_IMAGE}" sh -c "
    set -eu
    # 显式登录 Harbor 到临时凭据目录（口令走 stdin）：回滚要拉回上一版镜像
    DOCKER_CONFIG=\"\$(mktemp -d)\"
    export DOCKER_CONFIG
    printf '%s' \"\$HARBOR_PASS\" | docker login \"\$REGISTRY\" -u \"\$HARBOR_USER\" --password-stdin
    # 先拿部署锁再动状态：读 .prev、还原 compose 原来都在锁外（remote-deploy.sh 里的 flock 在这之后才拿），
    # 与并发部署交错时会读到过期的「上一版」，或把 .bak 覆盖成新部署刚写好的 compose —— 下次自动回滚的基准就错一版。
    # 锁的 fd 由本 shell 持有并传给子进程，remote-deploy.sh 看到 DEPLOY_LOCK_ALREADY_HELD 就不再重复 flock
    if command -v flock >/dev/null 2>&1; then
      exec 9>\"\$DEPLOY_LOCK\"
      flock -w 120 9 || { echo '[rollback][ERROR] 等部署锁超时（已有别的部署在进行），本次放弃回滚' >&2; exit 1; }
      echo '[rollback] 已拿到部署锁 ✓'
      export DEPLOY_LOCK_ALREADY_HELD=1
    else
      echo '[rollback][warn] flock 不可用：回滚与并发部署的互斥无法保证（继续）' >&2
    fi
    # 路径走 -e SERVICE_DIR（与 deploy.sh 同一套约定：值不插进 sh -c 的字符串里）
    STATE=\"\$SERVICE_DIR/.deploy-state\"
    PREV_FILE=\"\${STATE}.prev\"
    if [ ! -f \"\$PREV_FILE\" ]; then
      echo '[rollback] ❌ 目标机上没有 .deploy-state.prev：这次部署之前没有成功过任何版本，无从回滚' >&2
      exit 1
    fi
    PREV_TAG=\"\$(cat \"\$PREV_FILE\")\"
    CUR_TAG=\"\$(cat \"\$STATE\" 2>/dev/null || true)\"
    if [ -z \"\$PREV_TAG\" ]; then
      echo '[rollback] ❌ .deploy-state.prev 是空的，无从回滚' >&2
      exit 1
    fi
    echo \"[rollback] 当前=\${CUR_TAG:-<空>}  回滚到=\${PREV_TAG}\"
    # 上一版与当前版本是同一个提交、只差构建号：重建的是同内容镜像，代码本身的问题不会被回滚解决
    if [ -n \"\${CUR_TAG}\" ] && [ \"\${PREV_TAG##*-}\" = \"\${CUR_TAG##*-}\" ]; then
      echo '[rollback] ⚠ 上一版与当前版本是同一个提交（只差构建号）：这次回滚只是重建同内容镜像，代码本身的问题不会被解决' >&2
    fi
    # 上一轮回滚成功后 .deploy-state 被写成 PREV_TAG、而 .prev 没动 → 两者相同。
    # 这时再「回滚」只是把现役版本重建一遍，却会打「已回滚到上一版」并 exit 0：
    # 流水线以为救回来了，线上仍是失败的那一版。宁可明说无从回滚。
    if [ -n \"\${CUR_TAG}\" ] && [ \"\${PREV_TAG}\" = \"\${CUR_TAG}\" ]; then
      echo '[rollback] ❌ .deploy-state.prev 与当前版本相同（上一轮回滚已把「上一版」写成现役版本）：无从回滚，线上仍是失败的那一版，必须人工处理' >&2
      exit 1
    fi
    # 回滚只换镜像、不回库结构：库里已跑过更新的迁移时，回旧镜像会坏（见 check-rollback-schema.sh 头部）。
    # ⚠️ 只有 exit 3（明确判定「库比目标镜像新」）才拦；其余非 0 一律当作「判据本身跑不起来」→ 警告并放行。
    # 判据站在救火路上，它自己出故障绝不能变成「不回滚」—— 与 remote-deploy.sh 的自动回滚同一口径
    # （那里早就改成只拦 exit 3，这里一直是「任何非 0 都拦」，判据一抖就把手动回滚堵死）。
    # `|| rc=\$?`：这段在 set -eu 里，裸调用返回非 0 会直接让脚本退出。
    export PREV_TAG
    rc=0
    sh /staging/check-rollback-schema.sh || rc=\$?
    if [ \"\$rc\" = 3 ]; then
      echo '[rollback][ERROR] schema 校验不通过（库比目标镜像新）：不自动回滚，线上仍是失败的那一版，必须人工处理（见 deploy/README.md 的手动回滚）' >&2
      exit 1
    elif [ \"\$rc\" != 0 ]; then
      echo \"[rollback] ⚠ 库结构判据没能跑完（退出码 \$rc），按「无法判定」放行 —— 回滚继续\" >&2
    fi
    # 上一版的 compose：部署时备份过；没有备份就沿用现在的（compose 里的镜像是 \${IMAGE}:\${TAG} 变量，指向旧 tag 也能跑）
    if [ -f ./.docker-compose.yaml.bak ]; then
      cp ./.docker-compose.yaml.bak ./docker-compose.yaml
      echo '[rollback] 已还原部署前的 compose（.docker-compose.yaml.bak）'
    else
      echo '[rollback] 没有 .docker-compose.yaml.bak → 沿用当前 compose，只换镜像 tag'
    fi
    cp /staging/remote-deploy.sh /tmp/remote-deploy.sh
    chmod +x /tmp/remote-deploy.sh
    export TAG=\"\$PREV_TAG\"
    export ROLLBACK_ON_FAIL=false
    exec bash /tmp/remote-deploy.sh
  " || RC=$?

rm -rf "$STAGE_IN_CONTAINER"
if [ "$RC" -eq 0 ]; then
  log "✓ 已回滚到上一版"
else
  err "✗ 回滚失败（退出码 ${RC}）—— 线上仍是失败的那一版，必须人工处理（见 deploy/README.md 的手动回滚）"
fi
exit $RC
