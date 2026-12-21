#!/usr/bin/env bash
# 部署后冒烟（**在 Jenkins 代理上跑**；由共享库 release-pipeline 的「冒烟（staging）/（生产）」stage 调起）。
#
# 为什么不让库直接 curl 目标机的 health：Jenkins 跑在容器里，`http://127.0.0.1:5111/healthz`
# 在容器里指向的是 Jenkins 自己（假绿）。所以这里自己来，**全程只读**（不改配置、不重启容器）：
#   1) 容器 running + healthy（镜像自带 HEALTHCHECK，探容器内的 /healthz）；
#   2) 再从**宿主侧**打一次 /healthz —— 用 **host 网络的帮手容器**（与 scripts/deploy.sh 同一套）。
#      ⚠️ 不要靠"容器默认网关 = 宿主地址"去推算：容器里的 awk 不认十六进制网关
#      （`printf "%d", "0xAC"` → 0）→ 算出 `0.0.0.0`（mm-studio Build 818 就是这么假红的）。
#
# 环境变量：SMOKE_TARGET=nas|nas-staging（库注入；没给就两个都验）。
# 失败即红（回滚是 remote-deploy.sh 的职责，这里不重复做）。
set -uo pipefail

log() { printf '[smoke] %s\n' "$*"; }
fail() { printf '[smoke][FAIL] %s\n' "$*" >&2; exit 1; }

# host 网络的帮手容器（带 curl）：整个脚本共用一个，退出时删掉
HELPER_IMAGE="${HELPER_IMAGE:-jenkins-jenkins:latest}"
SMOKE_C="mmci-smoke-$$"
docker rm -f "$SMOKE_C" >/dev/null 2>&1 || true
docker run -d --name "$SMOKE_C" --network host --entrypoint sleep "$HELPER_IMAGE" 600 >/dev/null \
  || fail "起不了 host 网络的帮手容器（${HELPER_IMAGE}）"
trap 'docker rm -f "$SMOKE_C" >/dev/null 2>&1 || true' EXIT

# check <容器名> <宿主端口> <标签>
check() {
  local name="$1" port="$2" label="$3" i status health out ok=0

  for i in $(seq 1 20); do
    out=$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' \
      "$name" 2>/dev/null || echo 'missing missing')
    status=${out%% *}
    health=${out##* }
    if [ "$status" = running ] && { [ "$health" = healthy ] || [ "$health" = none ]; }; then
      log "✓ ${label}：${name} running/${health}（第 ${i} 次）"
      ok=1
      break
    fi
    log "… ${label}：${status}/${health}（第 ${i} 次，6s 后重试）"
    sleep 6
  done
  [ "$ok" = 1 ] || fail "${label}：${name} 重试 20 次后仍不是 running/healthy（最后 ${status}/${health}）"

  ok=0
  for i in $(seq 1 10); do
    if docker exec "$SMOKE_C" curl -fsS -m 10 -o /dev/null "http://127.0.0.1:${port}/healthz"; then
      log "✓ ${label}：/healthz（宿主侧 127.0.0.1:${port}，第 ${i} 次）"
      ok=1
      break
    fi
    log "… ${label}：/healthz 不通（第 ${i} 次，3s 后重试）"
    sleep 3
  done
  [ "$ok" = 1 ] || fail "${label}：/healthz 从宿主侧 10 次都不通（127.0.0.1:${port}）"
}

case "${SMOKE_TARGET:-all}" in
  nas)         check homeledger 5111 "生产" ;;
  nas-staging) check homeledger-staging 5211 "staging" ;;
  all|both)    check homeledger 5111 "生产"; check homeledger-staging 5211 "staging" ;;
  *) fail "未知 SMOKE_TARGET=${SMOKE_TARGET}（应为 nas / nas-staging）" ;;
esac

log "冒烟通过 ✓"
