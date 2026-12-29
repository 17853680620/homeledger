#!/bin/bash
# 家账簿「真正换库」：把一份备份 .db 换进某个容器的数据目录（停容器 → 覆盖 → 删 -wal/-shm → 起容器）。
#
# 为什么要有这个脚本：还原入口（网页的「还原备份」）只能吃 48MB 以内的库、而且要求服务起得来；
# 库更大、或服务已经起不来时，只能在宿主机上手工换。手工三步少一步就会把库搞坏
# （漏删 -wal/-shm 时 SQLite 会拿旧 WAL 去套新库）。
#
# 安全约定（不要绕过）：
#   · 默认只做预检与 dry-run，加 --yes 才真的换。
#   · 换之前把原来的库另存成 <数据目录>/homeledger.db.bak-<时间戳>（不是备份策略，只是这一步的回退位）。
#   · 新库先验魔数、库头 18/19 字节（WAL 模式会被还原入口拒收）、PRAGMA quick_check 与三张核心表。
#   · 只认 <数据目录>/homeledger.db 这一个目标，不接受通配符 / 目录。
#   · 新库与 .bak 都是 0600（库里有全部口令哈希、会话签名密钥、AI Key 与通知渠道密钥）。
#   · 换完写 7 天孤儿截图宽限标记：不写的话，备份之后上传的截图会在启动 3 秒后被清理掉
#     （同源备份的 db.file_id / db.instance_id 与磁盘上记录的一致，ensureDbIdentity 不会给宽限）。
#   · 容器起来后清会话 + 吊销全部开放 API 令牌（与网页还原入口同一口径）：备份之后吊销的令牌会随整库覆盖复活。
#
# 用法：
#   scripts/swap-db.sh <新库.db> [容器名=homeledger] [数据目录=/volume1/docker/homeledger/data]
#   scripts/swap-db.sh <新库.db> homeledger /volume1/docker/homeledger/data --yes
set -euo pipefail

NEW_DB="${1:-}"
CONTAINER="${2:-homeledger}"
DATA_DIR="${3:-/volume1/docker/homeledger/data}"
APPLY="${4:-}"

[ -n "$NEW_DB" ] || { echo "用法：swap-db.sh <新库.db> [容器名] [数据目录] [--yes]" >&2; exit 2; }
[ -f "$NEW_DB" ] || { echo "新库文件不存在：$NEW_DB" >&2; exit 1; }
[ -d "$DATA_DIR" ] || { echo "数据目录不存在：$DATA_DIR" >&2; exit 1; }
[ "$(basename "$DATA_DIR")" = "data" ] || { echo "数据目录必须叫 data（现在是 $(basename "$DATA_DIR")）：避免误指到别处" >&2; exit 1; }
TARGET="$DATA_DIR/homeledger.db"

MAGIC="$(head -c 15 "$NEW_DB" | tr -d '\0')"
[ "$MAGIC" = "SQLite format 3" ] || { echo "✗ 新库不是 SQLite 数据库" >&2; exit 1; }
B18="$(head -c 19 "$NEW_DB" | tail -c 1 | od -An -tu1 | tr -d ' \n')"
B19="$(head -c 20 "$NEW_DB" | tail -c 1 | od -An -tu1 | tr -d ' \n')"
if [ "$B18" = "2" ] || [ "$B19" = "2" ]; then
  echo "✗ 新库是 WAL 模式（库头 18/19 字节 = 2）：运行中直接拷出来的库会漏掉已提交但没落盘的流水。" >&2
  echo "  先转成回滚日志模式：sqlite3 <文件> \"PRAGMA journal_mode=DELETE\"（确认 -wal 已落盘后再转）" >&2
  exit 1
fi
for ext in -wal -shm; do
  [ -f "${NEW_DB}${ext}" ] && { echo "✗ 新库旁边有 ${ext} 文件：这份不是完整的单文件库" >&2; exit 1; }
done

# 用镜像里的 node:sqlite 验完整性 / 核心表（宿主机不一定装了 sqlite3）
IMAGE="$(docker ps -a --filter "name=^/${CONTAINER}\$" --format '{{.Image}}' 2>/dev/null | head -1 || true)"
[ -n "$IMAGE" ] || { echo "✗ 找不到容器 ${CONTAINER}（连镜像都拿不到）" >&2; exit 1; }
VERIFY_DIR="$(mktemp -d)"
# 停容器之后任何一步失败（磁盘满 / 权限 / SSH 断开 / Ctrl-C）都会把线上留在 stopped：兜底把容器起回来。
# STOPPED 只在「已经停了、还没起回来」这段时间为 1；成功起容器后立刻清掉，成功路径不受影响。
STOPPED=0
cleanup() {
  rm -rf "$VERIFY_DIR" 2>/dev/null || true
  if [ "$STOPPED" = 1 ]; then
    echo "⚠️ 换库中途失败或被中断：正在把容器 ${CONTAINER} 起回来（数据目录里是新库，原库在 ${TARGET}.bak-*）" >&2
    docker start "$CONTAINER" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT
cp "$NEW_DB" "$VERIFY_DIR/homeledger.db"
chmod -R 777 "$VERIFY_DIR"
docker run --rm --entrypoint node -v "$VERIFY_DIR:/data:ro" "$IMAGE" -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("/data/homeledger.db", { readOnly: true });
const ic = db.prepare("PRAGMA integrity_check").all();
if (!(ic.length === 1 && String(Object.values(ic[0])[0] ?? "").toLowerCase() === "ok")) { console.error("✗ 完整性检查未通过"); process.exit(1); }
const core = db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = ? AND name IN (?,?,?)").get("table", "users", "ledgers", "transactions");
if (Number(core.c) !== 3) { console.error("✗ 缺核心表：这不是家账簿的库"); process.exit(1); }
const n = db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE deleted_at IS NULL").get().n;
// 结构版本要比：新库比这个镜像新时，应用会带着「比自己新」的库结构跑起来（src/db.js 只 warn 不拦），
// 换库路径原来完全没有这道闸门（只有回滚路径的 check-rollback-schema.sh 有）。
const ver = Number(db.prepare("PRAGMA user_version").get()?.user_version || 0);
let imgVer = 0;
try {
  const m = require("node:fs").readFileSync("/app/src/db.js", "utf8").match(/const SCHEMA_VERSION = (\d+)/);
  imgVer = m ? Number(m[1]) : 0;
} catch (e) { /* 读不到镜像里的 db.js：只打印版本，不拦 */ }
if (imgVer && ver > imgVer) {
  console.error("✗ 新库的结构版本（" + ver + "）比这个镜像新（" + imgVer + "）：请换更新的镜像再换库");
  process.exit(1);
}
console.log("✓ 新库预检通过（未删流水 " + n + " 笔，结构版本 user_version=" + ver + "，镜像 " + imgVer + "）");
'

echo "容器：${CONTAINER}（镜像 ${IMAGE}）"
echo "数据目录：${DATA_DIR}"
echo "目标：${TARGET}"
if [ -f "$TARGET" ]; then
  echo "当前库：$(du -h "$TARGET" | cut -f1)，未删流水 $(docker run --rm --entrypoint node -v "${DATA_DIR}:/data:ro" "$IMAGE" -e 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync("/data/homeledger.db", { readOnly: true }); console.log(db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE deleted_at IS NULL").get().n);' 2>/dev/null || echo '读不到') 笔"
else
  echo "当前库：不存在（首次放入）"
fi

# 换库要写两份整库（新的 + 原库备份）：空间不够时 cp 会中途失败，而那时容器已经停了 —— 先看一眼空间。
NEW_KB=$(( $(stat -c %s "$NEW_DB" 2>/dev/null || echo 0) / 1024 ))
FREE_KB="$(df -Pk "$DATA_DIR" 2>/dev/null | awk 'NR==2 {print $4}')"
NEED_KB=$(( NEW_KB * 2 + 10240 ))
if [ -n "$FREE_KB" ] && [ "$FREE_KB" -lt "$NEED_KB" ]; then
  echo "✗ 数据目录剩余空间不足：换库要写一份新库 + 一份原库备份（约 $((NEED_KB / 1024))MB），只剩 $((FREE_KB / 1024))MB" >&2
  exit 1
fi

if [ "$APPLY" != "--yes" ]; then
  echo
  echo "（dry-run：以上是预检结果，没有改动任何东西。确认无误后加 --yes 重跑。）"
  exit 0
fi

TS="$(date +%Y%m%d-%H%M%S)"
# 原库属主必须在覆盖之前取：现网容器以 UID 1000 跑（RUN_AS_USER），新库若跟着执行脚本的人（root）走，
# 应用启动时 new DatabaseSync 会 EACCES → 崩溃循环，脚本自己的健康循环要 60 秒才发现，已经晚了。
#（原来用 `chown --reference` 指到刚用 cp 建的 .bak —— 那份的属主已经是 root，等于把新库也设成 root。）
ORIG_OWNER=""
if [ -f "$TARGET" ]; then ORIG_OWNER="$(stat -c %u:%g "$TARGET" 2>/dev/null || true)"; fi
echo
echo "停容器 ${CONTAINER} …"
docker stop "$CONTAINER" >/dev/null
STOPPED=1
if [ -f "$TARGET" ]; then
  cp "$TARGET" "${TARGET}.bak-${TS}"
  chmod 600 "${TARGET}.bak-${TS}"
  if [ -n "$ORIG_OWNER" ]; then chown "$ORIG_OWNER" "${TARGET}.bak-${TS}" 2>/dev/null || true; fi
  echo "原库已另存为 ${TARGET}.bak-${TS}"
fi
cp "$NEW_DB" "$TARGET.tmp"
mv "$TARGET.tmp" "$TARGET"
rm -f "${TARGET}-wal" "${TARGET}-shm"
# 库里有全部口令哈希、会话签名密钥、AI Key 与通知渠道密钥：只给属主可读。
#（应用启动后每 5 分钟会自己收紧到 0600，但容器起不来时没人收 —— 脚本存在的理由正是那种场景。）
chmod 600 "$TARGET"
# 属主跟着**原库**走（线上是 UID 1000；模板默认 0:0 的部署也不至于写不进去）；没有原库可参照时退回 1000:1000
if [ -n "$ORIG_OWNER" ]; then
  chown "$ORIG_OWNER" "$TARGET" 2>/dev/null || chown 1000:1000 "$TARGET" 2>/dev/null || true
else
  chown 1000:1000 "$TARGET" 2>/dev/null || true
fi
# 换库后库里没有「备份之后上传的截图」的 attachments 行，孤儿清理会在启动 3 秒后把它们删光；
# 同源备份的 db.file_id / db.instance_id 与磁盘上记录的一致，ensureDbIdentity 不会给宽限 —— 这里显式给 7 天。
GRACE_UNTIL="$(date -d '+7 days' -Iseconds 2>/dev/null || date -u -d '+7 days' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)"
if [ -n "$GRACE_UNTIL" ]; then
  printf '%s' "$GRACE_UNTIL" > "$DATA_DIR/orphan-grace-until"
  chmod 644 "$DATA_DIR/orphan-grace-until"
  echo "已写孤儿截图宽限标记（到 ${GRACE_UNTIL}）"
else
  echo "⚠️ 写不出孤儿截图宽限标记：换库后请到「账单截图」页确认备份之后上传的截图还在" >&2
fi
echo "已覆盖并删掉 -wal / -shm，起容器 …"
docker start "$CONTAINER" >/dev/null
STOPPED=0

for _ in $(seq 1 30); do
  if docker exec "$CONTAINER" node -e 'fetch("http://127.0.0.1:5111/healthz").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))' 2>/dev/null; then
    echo "✓ 容器已起且 /healthz 通"
    # 换进来的库带着备份时间点的会话与开放 API 令牌：备份之后吊销的令牌、禁用的账号会随整库覆盖复活。
    # 与网页还原入口同一口径（清会话 + 吊销全部令牌）；失败只提示，不影响换库结果。
    if docker exec -i "$CONTAINER" node - <<'NODE' 2>/dev/null
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/data/homeledger.db');
const has = (n) => !!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(n);
if (has('sessions')) db.exec('DELETE FROM sessions');
if (has('api_tokens')) db.exec("UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, datetime('now', 'localtime'))");
console.log('已清会话并吊销全部开放 API 令牌（需要重新登录）');
NODE
    then
      :
    else
      echo "⚠️ 没能清掉换入库里旧的会话与令牌：请到「设置 → 开放 API / MCP」手动吊销，并重新登录" >&2
    fi
    # 只留最近 3 份原库备份：每次换库都留一份整库副本，库到几百 MB 时几次就把数据卷吃掉
    #（应用自己的清扫任务只认 pre-restore-* 与临时文件，不会碰 .bak-*）。名字里的时间戳按字典序即时间序。
    ls -1 "${TARGET}".bak-* 2>/dev/null | sort -r | tail -n +4 | while IFS= read -r old; do
      rm -f "$old" && echo "已清理旧的原库备份：$(basename "$old")"
    done
    exit 0
  fi
  sleep 2
done
echo "✗ 容器 60 秒内没起来；原库备份在 ${TARGET}.bak-${TS}，排查后可用它回退" >&2
docker logs --tail 30 "$CONTAINER" >&2 || true
exit 1
