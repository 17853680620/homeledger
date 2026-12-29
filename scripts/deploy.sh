#!/bin/bash
# 家账簿部署编排（Jenkins 侧执行，在工作区里跑）—— 只部署 NAS
#
# Jenkins 容器只挂了 jenkins_home 与 docker.sock（看不到 /volume1）→ 不能直接在本容器里跑 NAS 的 compose。
# 改用「帮手容器」：把宿主目录按同一路径挂进去 + 挂 docker.sock + host 网络，容器内执行 compose
# （相对路径解析结果与宿主一致）。
#
# 用法（Jenkinsfile 里注入）：
#   IMAGE=127.0.0.1:5000/homeledger/app TAG=12-abc1234 SERVICE=homeledger \
#   DEPLOY_ROOT=/volume1/docker HEALTH_URL=http://127.0.0.1:5111/healthz \
#   HARBOR_USER=... HARBOR_PASS=... bash scripts/deploy.sh
#
# Harbor 凭据：必须显式注入 HARBOR_USER / HARBOR_PASS（Jenkins 凭据库 harbor-homeledger）。
# 帮手容器不再挂 Jenkins 共用的 ~/.docker/config.json —— 那份文件是所有流水线共用的，
# 别的流水线一登录就会把这里的条目冲掉（2026-12-15 家账簿推送因此失败过一次）。
set -euo pipefail

log() { printf '[deploy] %s\n' "$*"; }
err() { printf '[deploy][ERROR] %s\n' "$*" >&2; }

: "${IMAGE:?必须注入 IMAGE}"
: "${TAG:?必须注入 TAG}"
: "${SERVICE:?必须注入 SERVICE}"
: "${HARBOR_USER:?必须注入 HARBOR_USER（Jenkins 凭据库 harbor-homeledger）}"
: "${HARBOR_PASS:?必须注入 HARBOR_PASS（Jenkins 凭据库 harbor-homeledger）}"
# 镜像仓库地址默认取 IMAGE 的第一段（127.0.0.1:5000/homeledger/app → 127.0.0.1:5000）；必须导出，下面的 docker run -e 才拿得到
REGISTRY="${REGISTRY:-${IMAGE%%/*}}"
export REGISTRY

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="${SERVICE_DIR_OVERRIDE:-${SCRIPT_DIR}/../deploy}"
DEPLOY_ROOT="${DEPLOY_ROOT:-/volume1/docker}"
SERVICE_DIR="${DEPLOY_ROOT}/${SERVICE}"
COMPOSE_SRC="${SRC_DIR}/docker-compose.yaml"
# Jenkins 容器内的路径 ↔ 宿主路径（挂 docker.sock 的容器要按宿主路径挂）
NAS_HOST_JENKINS_HOME="${NAS_HOST_JENKINS_HOME:-/volume1/docker/jenkins/jenkins_home}"
JOB_NAME="${JOB_NAME:-${SERVICE}}"
# 暂存目录：**容器内路径**写（容器看不到 /volume1），**宿主路径**给帮手容器挂载
# ⚠️ 宿主路径必须按**实际工作区**的名字拼，不能按 job 名：主工作区被占用时（上一个构建被超时强杀、锁没释放）
#    Jenkins 会给这次构建开 `homeledger@2` 这种第二个工作区，按 job 名拼出来的宿主路径指向一个不存在的目录，
#    帮手容器挂到空目录 → `cp /staging/remote-deploy.sh` 直接失败（2026-12-29 构建 337 就是这么红的：
#    预检通过、Harbor 登录成功、然后 0.5 秒后报「NAS 部署失败」）。
WORKSPACE_DIR="${WORKSPACE:-/var/jenkins_home/workspace/${JOB_NAME}}"
STAGE_IN_CONTAINER="${WORKSPACE_DIR}/.stage"
STAGE_ON_HOST="${NAS_HOST_JENKINS_HOME}/workspace/$(basename "${WORKSPACE_DIR}")/.stage"

[ -f "$COMPOSE_SRC" ] || { err "缺少 ${COMPOSE_SRC}"; exit 1; }
log "目标目录=${SERVICE_DIR}  镜像=${IMAGE}:${TAG}"

# ---------- 暂存：compose + remote-deploy.sh + README ----------
mkdir -p "$STAGE_IN_CONTAINER"
log "暂存目录：容器内 ${STAGE_IN_CONTAINER} ↔ 宿主 ${STAGE_ON_HOST}"
cp "$COMPOSE_SRC" "${STAGE_IN_CONTAINER}/docker-compose.yaml"
cp "${SCRIPT_DIR}/remote-deploy.sh" "${STAGE_IN_CONTAINER}/remote-deploy.sh"
# 回滚前的库结构判据：自动回滚（remote-deploy.sh 的 rollback）要与手动回滚（rollback.sh）用同一套
cp "${SCRIPT_DIR}/check-rollback-schema.sh" "${STAGE_IN_CONTAINER}/check-rollback-schema.sh"
[ -f "${SRC_DIR}/README.md" ] && cp "${SRC_DIR}/README.md" "${STAGE_IN_CONTAINER}/README.md" || true
# 构建被中止时也要清暂存目录（下面那行 rm -rf 只在正常 / 失败路径跑得到）
trap 'rm -rf "$STAGE_IN_CONTAINER" 2>/dev/null || true' EXIT

# ---------- 帮手容器：同路径挂宿主目录 + docker.sock + host 网络 + compose 插件 ----------
# 镜像用 jenkins-jenkins:latest（NAS 应用商店自建镜像，自带 docker CLI；官方 jenkins/jenkins 没有 docker 命令）
# --group-add：docker.sock 的属组，否则容器内连不上宿主 daemon
HELPER_IMAGE="${HELPER_IMAGE:-jenkins-jenkins:latest}"
# 帮手镜像没有 RepoDigest（本地构建），钉不了 digest：NAS 应用商店更新 :latest 会换掉 docker CLI 与
# entrypoint，5 条部署关键路径同时受影响。这里只警告不中止 —— 拦的话 NAS 一次更新就会让所有部署失败。
# 预期 ID 的唯一来源是 scripts/helper-image.env（五个脚本共用这份，核对后改那一处；也可用环境变量覆盖）。
[ -f "${SCRIPT_DIR}/helper-image.env" ] || { err "缺少 ${SCRIPT_DIR}/helper-image.env（帮手镜像预期 ID 的唯一来源）"; exit 2; }
. "${SCRIPT_DIR}/helper-image.env"
HELPER_ID_ACTUAL="$(docker image inspect "$HELPER_IMAGE" --format '{{.Id}}' 2>/dev/null || true)"
if [ -n "$HELPER_ID_ACTUAL" ] && [ "$HELPER_ID_ACTUAL" != "$HELPER_ID_EXPECTED" ]; then
  echo "[warn] 帮手镜像 ID 变了：${HELPER_ID_ACTUAL}（预期 ${HELPER_ID_EXPECTED}）—— NAS 应用商店可能更新过它，docker CLI / entrypoint 行为可能已变" >&2
fi
DOCKER_GID="$(stat -c %g /var/run/docker.sock 2>/dev/null || true)"
[ -n "$DOCKER_GID" ] || { err "读不到 /var/run/docker.sock 的属组（帮手容器会连不上宿主 daemon）→ 中止部署"; exit 1; }
log "启动帮手容器执行 NAS 侧部署（目录 ${SERVICE_DIR}）"
# 用 `|| RC=$?` 而不是裸命令：裸的 docker run 失败时 set -e 会立刻退出，
# 下面的清理与失败提示全被跳过。
RC=0
# --user 0:0：帮手容器必须以 root 跑。部署目录与里面的 .env / 状态文件属主是 root（.env 是 600 root），
# 镜像默认用户 jenkins(1000) 读不到 .env，目录一旦被收紧成 700 就连目录都进不去 —— 实测 entrypoint 的 find 直接报
# 「Failed to restore initial working directory: Permission denied」，部署在起容器那一瞬间就失败。
# （数据目录另说：现网容器本身以 UID 1000 运行、data/ 属主是 1000:1000，见 deploy/README.md 的「容器运行身份」；
#   帮手容器仍然要 root，因为它要读写部署目录里的 root 属主文件。）
# （2026-12-25 实测线上部署目录是 drwxr-xr-x root:root、.deploy-state 是 -rw-rw-r--，但别指望这个：
#   verify_deploy_state.sh 也统一带 --user 0:0，否则目录一收紧，版本一致性就永久红并每次把健康部署回滚掉。）
#
# 部署参数一律用 `-e NAME` 传（值取自本进程环境），**不要**用单引号把值插进下面 `sh -c "…"` 的字符串：
# 值里只要带一个单引号就是语法破坏 / 命令注入（今天的值来自 Jenkinsfile 常量与构建号/sha，但别留这个口子）。
# 锁必须指到挂进来的部署目录（帮手容器没挂 /tmp，见 remote-deploy.sh 里的说明）。
DEPLOY_LOCK="${SERVICE_DIR}/.deploy.lock"
DEPLOY_LOCK_REQUIRE_SHARED=1
HEALTH_URL="${HEALTH_URL:-}"
export IMAGE TAG SERVICE DEPLOY_ROOT HEALTH_URL DEPLOY_LOCK DEPLOY_LOCK_REQUIRE_SHARED
# STAGE_COMPOSE：告诉 remote-deploy.sh 暂存的新版 compose 在哪 —— 由它**拿到部署锁之后**自己备份旧版再换。
# 原来这里在锁外就备份 + 覆盖：一次部署与一次回滚交错时，回滚刚把 .bak 还原成旧 compose，
# 部署又覆盖成新版、并把 .bak 写成刚还原的那份 → 回滚基准错一版。
docker run --rm --network host --group-add "$DOCKER_GID" --user 0:0 \
  -e IMAGE -e TAG -e SERVICE -e DEPLOY_ROOT -e HEALTH_URL \
  -e DEPLOY_LOCK -e DEPLOY_LOCK_REQUIRE_SHARED \
  -e STAGE_COMPOSE=/staging/docker-compose.yaml \
  -e HARBOR_USER -e HARBOR_PASS -e REGISTRY \
  -v "${SERVICE_DIR}:${SERVICE_DIR}" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "${STAGE_ON_HOST}:/staging:ro" \
  -v /usr/libexec/docker/cli-plugins:/usr/local/libexec/docker/cli-plugins:ro \
  -w "${SERVICE_DIR}" \
  "${HELPER_IMAGE}" sh -c "
    set -eu
    # 显式登录 Harbor 到临时凭据目录（口令走 stdin，不进命令行）；后面的 pull / compose 都用它
    DOCKER_CONFIG=\"\$(mktemp -d)\"
    export DOCKER_CONFIG
    printf '%s' \"\$HARBOR_PASS\" | docker login \"\$REGISTRY\" -u \"\$HARBOR_USER\" --password-stdin
    # README 不参与回滚，照旧在这里同步；compose 的备份与覆盖交给 remote-deploy.sh 在锁内做
    [ -f /staging/README.md ] && cp /staging/README.md ./README.md || true
    cp /staging/remote-deploy.sh /tmp/remote-deploy.sh
    chmod +x /tmp/remote-deploy.sh
    # 部署参数（IMAGE / TAG / SERVICE / DEPLOY_ROOT / HEALTH_URL / DEPLOY_LOCK* / STAGE_COMPOSE）已由 -e 注入
    exec bash /tmp/remote-deploy.sh
  " || RC=$?

rm -rf "$STAGE_IN_CONTAINER"
if [ "$RC" -eq 0 ]; then
  log "✓ NAS 部署成功"
else
  err "✗ NAS 部署失败或已自动回滚（退出码 ${RC}）"
fi
exit $RC
