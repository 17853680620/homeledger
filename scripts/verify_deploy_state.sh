#!/usr/bin/env bash
# 版本一致性校验（**只读**，不改任何东西）：部署目录里的 `.deploy-state` 必须与本次构建是**同一个提交**。
#
# 库在「版本一致性校验」stage 与 `post.always` 里跑它；`SERVICE` / `TAG` 由流水线注入。
# 部署目录在 Jenkins 容器里看不到（容器只挂了 jenkins_home 与 docker.sock）→
# 用**只读**帮手容器读（与 scripts/deploy.sh 同一套办法）。
#
# 比的是 TAG 里的 sha 部分（`<构建号>-<sha7>`），不是完整 TAG：同一个提交重复构建
# （webhook + SCM 轮询会触发两个构建）时，`remote-deploy.sh` 会跳过重启，容器与 `.deploy-state`
# 仍停在**上一个构建号**上 —— 镜像内容完全一样，这种情况必须算通过，否则「线上挂着时重跑同一提交」
# 这条救火路径每次都红。不同提交（部署没生效 / 已回滚 / 被别的构建覆盖）照样红。
#
# 退出码：0 = 同一个提交；1 = 与本次构建不是同一个提交；2 = 无法判定（读不到状态文件 / 没注入 TAG）—— 无法判定 ≠ 通过。
set -uo pipefail

# 缺 SERVICE 也算「无法判定」：`${SERVICE:?}` 会让 bash 以 1 退出，与「与本次构建不是同一个提交」混在一起，下游分不清
if [ -z "${SERVICE:-}" ]; then
  printf '[verify-deploy-state] ❌ 没有注入 SERVICE → 无法判定（无法判定 ≠ 通过）\n' >&2
  exit 2
fi
SERVICE="$SERVICE"
TAG="${TAG:-}"
DEPLOY_ROOT="${DEPLOY_ROOT:-/volume1/docker}"
DIR="${DEPLOY_ROOT}/${SERVICE}"
HELPER_IMAGE="${HELPER_IMAGE:-jenkins-jenkins:latest}"
# 同 smoke.sh：帮手镜像没有 RepoDigest，NAS 应用商店更新 :latest 会换掉 docker CLI 与 entrypoint。
# 只警告不中止；预期 ID 的唯一来源是 scripts/helper-image.env（五个脚本共用那份），也可用环境变量覆盖。
HELPER_ENV="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/helper-image.env"
if [ ! -f "$HELPER_ENV" ]; then
  printf '[verify-deploy-state] ❌ 缺少 %s（帮手镜像预期 ID 的唯一来源）→ 无法判定\n' "$HELPER_ENV" >&2
  exit 2
fi
. "$HELPER_ENV"
HELPER_ID_ACTUAL="$(docker image inspect "$HELPER_IMAGE" --format '{{.Id}}' 2>/dev/null || true)"
if [ -n "$HELPER_ID_ACTUAL" ] && [ "$HELPER_ID_ACTUAL" != "$HELPER_ID_EXPECTED" ]; then
  echo "[warn] 帮手镜像 ID 变了：${HELPER_ID_ACTUAL}（预期 ${HELPER_ID_EXPECTED}）—— NAS 应用商店可能更新过它，docker CLI / entrypoint 行为可能已变" >&2
fi

log() { printf '[verify-deploy-state] %s\n' "$*"; }

read_state() {
  if [ -r "${DIR}/.deploy-state" ]; then
    cat "${DIR}/.deploy-state" 2>/dev/null || true
    return 0
  fi
  command -v docker >/dev/null 2>&1 || return 2
  # --user 0:0：与 deploy.sh / rollback.sh / precheck-orphans.sh 对齐。部署目录与状态文件属主是 root，
  # 镜像默认用户 jenkins(1000) 在目录被收紧成 700 时读不到 → 永远 exit 2 → 库把它当部署后失败 → 自动回滚掉一次健康部署
  docker run --rm --user 0:0 --entrypoint sh -v "${DIR}:/d:ro" "${HELPER_IMAGE}" -c "cat /d/.deploy-state 2>/dev/null || true"
}

CUR="$(read_state 2>/dev/null | tr -d '[:space:]')"
log "${SERVICE} 状态文件 = ${CUR:-<读不到>}"

# TAG 必填：没注入就无法判定「线上是不是本次构建的版本」→ 判失败（无法判定 ≠ 通过）。
# 判据放在读状态之后：库的 post.always 里这个脚本只是「把目标机当前版本打出来」的只读帮手，
# 先把线上版本打出来再因为没 TAG 而红，运维仍然看得到线上停在哪一版。
if [ -z "$TAG" ]; then
  log "❌ 没有注入 TAG → 无法判定线上版本是否等于本次构建（无法判定 ≠ 通过）"
  exit 2
fi

# 真相是「容器实际跑的是哪个镜像」，.deploy-state 只是它的记录。两者对不上（或读不到状态文件）时以容器为准：
# 读不到状态文件（目录权限变了 / 帮手容器起不来）原来直接判「无法判定」→ 库把它当部署后失败 → 自动回滚掉
# 一次健康部署，而回滚读的是 .deploy-state.prev（比当前更旧），线上会被退到上上版。
# 比 sha 与 smoke.sh 同一口径：同一个提交重复构建时容器仍跑上一个构建号，镜像内容一致。
IMG="$(docker inspect -f '{{.Config.Image}}' "$SERVICE" 2>/dev/null || true)"
if [ -n "$IMG" ] && [ "${IMG##*:}" != "$IMG" ] && [ "${IMG##*-}" = "${TAG##*-}" ]; then
  log "✓ 容器实际跑的就是本次构建的镜像（${IMG}）；状态文件为「${CUR:-读不到}」，以容器为准"
  exit 0
fi

if [ -z "$CUR" ]; then
  log "❌ 读不到 ${DIR}/.deploy-state（目录不存在 / 还没部署过 / 帮手容器起不来），且容器跑的也不是本次构建的镜像（${IMG:-拿不到}）"
  exit 2
fi
if [ "${CUR##*-}" != "${TAG##*-}" ]; then
  log "❌ 与本次构建不是同一个提交：期望 ${TAG}，实际 ${CUR}（容器跑的是 ${IMG:-拿不到}）"
  exit 1
fi
if [ "$CUR" != "$TAG" ]; then
  log "✓ 与本次构建同一个提交（sha=${TAG##*-}）：线上 ${CUR}，本次 ${TAG}（仅构建号不同，镜像内容一致）"
else
  log "✓ 与本次构建一致"
fi
