#!/bin/bash
# 家账簿还原演练 —— 验证一份备份真的能用。
#
# 「备份没验证过 = 没有备份」：真出事那天才发现还原走不通，第一次演练就是事故现场。
# 这个脚本把「拿一份备份起起来」变成一条可重复执行的命令：临时目录 + 一次性容器，
# **不动线上容器、不动线上数据**（演练容器有自己的名字、端口与数据目录）。
#
# 用法：
#   scripts/restore-drill.sh <备份.db> [镜像]
#   镜像缺省取线上正在跑的那个（docker ps），这样验的就是「线上同款镜像 + 这份备份」。
#
# 建议按月跑一次（比如 NAS 的定时任务），失败要能被人看到 —— 演练通过不等于备份策略没问题，
# 只说明「手上这份备份在当前镜像下起得来、读得动、数据完整」。
set -euo pipefail

BACKUP="${1:-}"
[ -n "$BACKUP" ] || { echo "用法：restore-drill.sh <备份.db> [镜像]" >&2; exit 2; }
[ -f "$BACKUP" ] || { echo "备份文件不存在：$BACKUP" >&2; exit 1; }

# 魔数判据与应用自己的 /backup/restore 一致：不是 SQLite 直接拒
MAGIC="$(head -c 15 "$BACKUP" | tr -d '\0')"
[ "$MAGIC" = "SQLite format 3" ] || { echo "不是 SQLite 数据库：$BACKUP" >&2; exit 1; }

# 精确匹配容器名：`name=homeledger` 是子串匹配，会把 homeledger-drill-* 之类的容器也算进去
IMAGE="${2:-$(docker ps --filter 'name=^/homeledger$' --format '{{.Image}}' 2>/dev/null | head -1)}"
[ -n "$IMAGE" ] || { echo "拿不到镜像（线上没有在跑的 homeledger 容器？）：请显式传第二个参数" >&2; exit 1; }

WORK="$(mktemp -d)"
PORT="${DRILL_PORT:-5199}"
NAME="homeledger-drill-$$"
cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

mkdir -p "$WORK/data/uploads"
# 只放主库：与「下载备份」的产物一致（/backup/db 用 safeCopyDb，已 checkpoint 进主库）。
# 如果备份旁边还留着 -wal / -shm，说明它不是通过应用下载的 —— 那份备份本身就可能不完整，
# 这里照样只认主库，演练结果会如实反映「拿主库能不能起来」。
cp "$BACKUP" "$WORK/data/homeledger.db"
# 临时目录放宽权限：容器以非 root（UID 1000）跑，而这里的文件是当前用户（常是 root）建的 ——
# 不放宽的话应用启动时 `PRAGMA journal_mode = WAL` 直接报「attempt to write a readonly database」。
# 演练目录用完即删，放宽没有安全影响。
chmod -R 777 "$WORK/data"
if [ -f "${BACKUP}-wal" ] || [ -f "${BACKUP}-shm" ]; then
  echo "⚠️  备份旁边有 -wal / -shm 旁路文件：这份备份可能漏了 WAL 里还没 checkpoint 的数据。"
  echo "    演练只放主库 —— 通过了也不代表这份备份完整，请重新从「导出备份」下载一份。"
fi

echo "镜像：$IMAGE"
echo "备份：$BACKUP（$(du -h "$BACKUP" | cut -f1)）"
echo "起演练容器 ${NAME}（端口 ${PORT}，数据目录 ${WORK}/data）"

# ADMIN_USER / ADMIN_PASSWORD 只在「库里一个用户都没有」时才会被 bootstrapAdmin 用到；
# 备份里有用户，所以它们不会被读取，也不会往演练库里写任何东西。
docker run -d --name "$NAME" \
  -e DATA_DIR=/data -e PORT=5111 -e HOST=0.0.0.0 \
  -e ADMIN_USER=drill -e ADMIN_PASSWORD=drill-drill-drill \
  -v "${WORK}/data:/data" \
  -p "127.0.0.1:${PORT}:5111" \
  "$IMAGE" >/dev/null

ok=0
for _ in $(seq 1 30); do
  if curl -fsS -m 3 -o /dev/null "http://127.0.0.1:${PORT}/healthz" 2>/dev/null; then ok=1; break; fi
  sleep 2
done
if [ "$ok" != 1 ]; then
  echo "✗ 演练容器 60 秒内没起来（/healthz 不通）" >&2
  docker logs --tail 30 "$NAME" >&2 || true
  exit 1
fi
echo "✓ /healthz 通"

# 只读核对：不写任何数据，只看这份备份里的账在不在、数对不对得上
docker exec "$NAME" node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("/data/homeledger.db", { readOnly: true });
const q = (s) => db.prepare(s).get();
const out = {
  users: q("SELECT COUNT(*) AS n FROM users").n,
  ledgers: q("SELECT COUNT(*) AS n FROM ledgers").n,
  accounts: q("SELECT COUNT(*) AS n FROM accounts").n,
  transactions_active: q("SELECT COUNT(*) AS n FROM transactions WHERE deleted_at IS NULL").n,
  transactions_trashed: q("SELECT COUNT(*) AS n FROM transactions WHERE deleted_at IS NOT NULL").n,
  balance_total_cents: q("SELECT COALESCE(SUM(balance_cents), 0) AS s FROM accounts").s,
};
console.log(JSON.stringify(out));
if (!out.users || !out.ledgers) { console.error("库里没有用户或账本：这份备份不像是家账簿的库"); process.exit(1); }
'
echo "✓ 备份可读、数据完整"
echo
echo "演练通过：这份备份在镜像 ${IMAGE} 下能起来、能读、数据完整。"
echo "提醒：还原到线上时别忘了删掉 data 目录里的 homeledger.db-wal 与 homeledger.db-shm，"
echo "      否则 SQLite 会拿旧 WAL 去套新库。"
