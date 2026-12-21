#!/usr/bin/env bash
# 版本一致性校验（**只读**，不改任何东西）：部署目录里的 `.deploy-state` 必须等于本次构建的 TAG。
#
# 库在「版本一致性校验」stage 与 `post.always` 里跑它；`SERVICE` / `TAG` 由流水线注入。
# 部署目录在 Jenkins 容器里看不到（容器只挂了 jenkins_home 与 docker.sock）→
# 用**只读**帮手容器读（与 scripts/deploy.sh 同一套办法）。
#
# 退出码：0 = 一致（或没给 TAG 时只打印）；1 = 与本次构建不一致；2 = 读不到（无法判定 ≠ 通过）。
set -uo pipefail

SERVICE="${SERVICE:?必须注入 SERVICE}"
TAG="${TAG:-}"
DEPLOY_ROOT="${DEPLOY_ROOT:-/volume1/docker}"
DIR="${DEPLOY_ROOT}/${SERVICE}"
HELPER_IMAGE="${HELPER_IMAGE:-jenkins-jenkins:latest}"

log() { printf '[verify-deploy-state] %s\n' "$*"; }

read_state() {
  if [ -r "${DIR}/.deploy-state" ]; then
    cat "${DIR}/.deploy-state" 2>/dev/null || true
    return 0
  fi
  command -v docker >/dev/null 2>&1 || return 2
  docker run --rm --entrypoint sh -v "${DIR}:/d:ro" "${HELPER_IMAGE}" -c "cat /d/.deploy-state 2>/dev/null || true"
}

CUR="$(read_state 2>/dev/null | tr -d '[:space:]')"
if [ -z "$CUR" ]; then
  log "❌ 读不到 ${DIR}/.deploy-state（目录不存在 / 还没部署过 / 帮手容器起不来）"
  exit 2
fi

log "${SERVICE} 当前版本 = ${CUR}"
if [ -n "$TAG" ] && [ "$CUR" != "$TAG" ]; then
  log "❌ 与本次构建不一致：期望 ${TAG}，实际 ${CUR}"
  exit 1
fi
log "✓ 与本次构建一致"
