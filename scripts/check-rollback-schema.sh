#!/bin/sh
# 回滚前的 schema 校验（**只读**；在 rollback.sh 起的帮手容器里跑，有 docker.sock）。
#
# 为什么：自动回滚只换镜像、不回库结构。库里已经跑过更新的迁移时，回到不带那批迁移的旧镜像**不是「照旧能跑」**——
# 旧代码的删除路径会被外键拦住（硬删用户直接 DELETE FROM users、删账本的删表顺序与 RESTRICT 冲突），
# 见 src/db.js 的 schema 版本段与 deploy/README.md 的「手动回滚」。所以回滚前先比一下版本。
#
# 判据（**只在能明确判定「库比目标镜像新」时才拦**）：
#   库 user_version > 目标镜像的 SCHEMA_VERSION → exit 3，不要自动回滚（保留失败版本，让人处理）
#   其余情况（版本兼容 / 读不到库 / 读不到镜像里的常量）→ exit 0，放行
# ⚠️ 故意 fail-open：回滚是「冒烟已经失败」之后的救火动作，这里误拦会让人工也接不上手；
#    读不到就只警告，把判断权留给 deploy/README.md 的手动回滚流程。
#
# 环境变量（调用方注入）：SERVICE（容器名）、IMAGE、PREV_TAG（回滚目标 tag）、SERVICE_DIR（部署目录）
set -eu

log() { printf '[rollback][schema] %s\n' "$*"; }
warn() { printf '[rollback][schema][WARN] %s\n' "$*" >&2; }

: "${SERVICE:?必须注入 SERVICE}"
: "${IMAGE:?必须注入 IMAGE}"
: "${PREV_TAG:?必须注入 PREV_TAG}"
: "${SERVICE_DIR:?必须注入 SERVICE_DIR}"

# ① 线上库的 user_version：走运行中的容器读（与 scripts/precheck-orphans.sh 同一套）——
#    不另开容器挂数据目录：线上是 WAL 库，第二个连接容易踩权限 / 恢复问题。
DB_VER=''
if DB_VER="$(docker exec "$SERVICE" node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("/data/homeledger.db", { readOnly: true });
db.exec("PRAGMA query_only = ON;");
console.log(Number(db.prepare("PRAGMA user_version").get().user_version));
db.close();
' 2>/dev/null)"; then
  log "线上库 user_version = ${DB_VER}"
else
  warn "读不到 ${SERVICE} 容器里的库版本（容器可能没在跑）→ 无法判定，放行"
  exit 0
fi
case "$DB_VER" in
  ''|*[!0-9]*) warn "库版本不是数字（${DB_VER}）→ 无法判定，放行"; exit 0 ;;
esac

# ② 目标镜像支持的 SCHEMA_VERSION：只 grep 源码常量，**不 require**（require 会真的执行建表 / 迁移）
IMG_VER=''
if docker image inspect "${IMAGE}:${PREV_TAG}" >/dev/null 2>&1 \
   || docker pull -q "${IMAGE}:${PREV_TAG}" >/dev/null 2>&1; then
  IMG_VER="$(docker run --rm --entrypoint sh "${IMAGE}:${PREV_TAG}" \
    -c "grep -oE 'const SCHEMA_VERSION = [0-9]+' /app/src/db.js | grep -oE '[0-9]+'" 2>/dev/null || true)"
else
  warn "拉不到 ${IMAGE}:${PREV_TAG}（Harbor 登录是否成功？）→ 无法判定，放行"
  exit 0
fi
case "$IMG_VER" in
  ''|*[!0-9]*) warn "读不到 ${IMAGE}:${PREV_TAG} 里的 SCHEMA_VERSION → 无法判定，放行"; exit 0 ;;
esac
log "回滚目标 ${IMAGE}:${PREV_TAG} 支持 SCHEMA_VERSION = ${IMG_VER}"

# ③ 只有「库比目标镜像新」才拦
if [ "$DB_VER" -gt "$IMG_VER" ]; then
  printf '[rollback][schema][ERROR] 线上库已是 schema %s，回滚目标只支持 %s：回滚后旧代码的删除路径会被外键拦住。\n' \
    "$DB_VER" "$IMG_VER" >&2
  printf '[rollback][schema][ERROR] 不自动回滚 —— 线上仍是失败的那一版，按 deploy/README.md 的「手动回滚」处理。\n' >&2
  exit 3
fi

log "✓ 库版本 ${DB_VER} ≤ 目标镜像支持的 ${IMG_VER}，可以回滚"
exit 0
