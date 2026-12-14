#!/bin/bash
# 家账簿部署编排（Jenkins 侧执行，在工作区里跑）—— 只部署 NAS
#
# Jenkins 容器只挂了 jenkins_home 与 docker.sock（看不到 /volume1）→ 不能直接在本容器里跑 NAS 的 compose。
# 改用「帮手容器」：把宿主目录按同一路径挂进去 + 挂 docker.sock + host 网络，容器内执行 compose
# （相对路径解析结果与宿主一致）。
#
# 用法（Jenkinsfile 里注入）：
#   IMAGE=localhost:5000/homeledger/app TAG=12-abc1234 SERVICE=homeledger \
#   DEPLOY_ROOT=/volume1/docker HEALTH_URL=http://127.0.0.1:5111/healthz bash scripts/deploy.sh
set -euo pipefail

log() { printf '[deploy] %s\n' "$*"; }
err() { printf '[deploy][ERROR] %s\n' "$*" >&2; }

: "${IMAGE:?必须注入 IMAGE}"
: "${TAG:?必须注入 TAG}"
: "${SERVICE:?必须注入 SERVICE}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="${SERVICE_DIR_OVERRIDE:-${SCRIPT_DIR}/../deploy}"
DEPLOY_ROOT="${DEPLOY_ROOT:-/volume1/docker}"
SERVICE_DIR="${DEPLOY_ROOT}/${SERVICE}"
COMPOSE_SRC="${SRC_DIR}/docker-compose.yaml"
# Jenkins 容器内的路径 ↔ 宿主路径（挂 docker.sock 的容器要按宿主路径挂）
NAS_HOST_JENKINS_HOME="${NAS_HOST_JENKINS_HOME:-/volume1/docker/jenkins/jenkins_home}"
JOB_NAME="${JOB_NAME:-${SERVICE}}"
# 暂存目录：**容器内路径**写（容器看不到 /volume1），**宿主路径**给帮手容器挂载
STAGE_IN_CONTAINER="${WORKSPACE:-/var/jenkins_home/workspace/${JOB_NAME}}/.stage"
STAGE_ON_HOST="${NAS_HOST_JENKINS_HOME}/workspace/${JOB_NAME}/.stage"

[ -f "$COMPOSE_SRC" ] || { err "缺少 ${COMPOSE_SRC}"; exit 1; }
log "目标目录=${SERVICE_DIR}  镜像=${IMAGE}:${TAG}"

# ---------- 暂存：compose + remote-deploy.sh + README ----------
mkdir -p "$STAGE_IN_CONTAINER"
cp "$COMPOSE_SRC" "${STAGE_IN_CONTAINER}/docker-compose.yaml"
cp "${SCRIPT_DIR}/remote-deploy.sh" "${STAGE_IN_CONTAINER}/remote-deploy.sh"
[ -f "${SRC_DIR}/README.md" ] && cp "${SRC_DIR}/README.md" "${STAGE_IN_CONTAINER}/README.md" || true

# ---------- 帮手容器：同路径挂宿主目录 + docker.sock + host 网络 + compose 插件 ----------
# 镜像用 jenkins-jenkins:latest（NAS 应用商店自建镜像，自带 docker CLI；官方 jenkins/jenkins 没有 docker 命令）
# --group-add：docker.sock 的属组，否则容器内连不上宿主 daemon
DOCKER_GID="$(stat -c %g /var/run/docker.sock)"
log "启动帮手容器执行 NAS 侧部署（目录 ${SERVICE_DIR}）"
# 用 `|| RC=$?` 而不是裸命令：裸的 docker run 失败时 set -e 会立刻退出，
# 下面的清理与失败提示全被跳过。
RC=0
# --user 0:0：帮手容器必须以 root 跑。部署目录属主是 root（数据目录 root:root，见 deploy/docker-compose.yaml 的 user: "0:0"），
# 挂进容器后是 drwx------ root，镜像默认用户 jenkins(1000) 连读都读不了——实测 entrypoint 的 find 直接报
# 「Failed to restore initial working directory: Permission denied」，部署在起容器那一瞬间就失败。
# Harbor 登录信息也挂在 /root/.docker，同样只有 root 读得到。
docker run --rm --network host --group-add "$DOCKER_GID" --user 0:0 \
  -v "${SERVICE_DIR}:${SERVICE_DIR}" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "${NAS_HOST_JENKINS_HOME}/.docker:/root/.docker:ro" \
  -v "${STAGE_ON_HOST}:/staging:ro" \
  -v /usr/libexec/docker/cli-plugins:/usr/local/libexec/docker/cli-plugins:ro \
  -w "${SERVICE_DIR}" \
  jenkins-jenkins:latest sh -c "
    set -eu
    # 备份旧 compose（回滚基准）
    [ -f ./docker-compose.yaml ] && cp ./docker-compose.yaml ./.docker-compose.yaml.bak || true
    cp /staging/docker-compose.yaml ./docker-compose.yaml
    [ -f /staging/README.md ] && cp /staging/README.md ./README.md || true
    cp /staging/remote-deploy.sh /tmp/remote-deploy.sh
    chmod +x /tmp/remote-deploy.sh
    # 锁必须指到挂进来的部署目录（帮手容器没挂 /tmp，见 remote-deploy.sh 里的说明）
    IMAGE='${IMAGE}' TAG='${TAG}' SERVICE='${SERVICE}' DEPLOY_ROOT='${DEPLOY_ROOT}' \
    DEPLOY_LOCK='${SERVICE_DIR}/.deploy.lock' DEPLOY_LOCK_REQUIRE_SHARED='1' \
    HEALTH_URL='${HEALTH_URL:-}' bash /tmp/remote-deploy.sh
  " || RC=$?

rm -rf "$STAGE_IN_CONTAINER"
if [ "$RC" -eq 0 ]; then
  log "✓ NAS 部署成功"
else
  err "✗ NAS 部署失败或已自动回滚（退出码 ${RC}）"
fi
exit $RC
