#!/usr/bin/env bash
# 部署前**只读**预检：线上库里「NOT NULL 外键列」的悬空引用 —— 有就中止发布（exit 1，不部署）。
#
# 为什么：新版本启动时会补真外键（src/db.js 的 FOREIGN_KEYS），NOT NULL 列上的悬空行会让那批迁移当场中止
# （或按 HL_FK_DROP_ORPHANS 静默删行）。先在部署前把这类行找出来，发布停在闸门这一步，而不是线上起不来才救火。
#
# 怎么读线上库（全程不写）：库在运行中的 `homeledger` 容器里（/data）。Jenkins 容器只挂了 jenkins_home 与
# docker.sock、看不到 /volume1，迁移阶段也不注入 SSH（老端 SSH_* 都是空）→ 照 scripts/deploy.sh 的办法起一个
# docker.sock 帮手容器，在里面 `docker exec -i homeledger node -`，检查脚本从 **stdin** 喂进去。
# 不新开容器挂数据目录：线上是 WAL 库，另开只读连接容易踩权限 / 恢复问题。
#
# 检查逻辑从**库里自己的 schema** 推导（不 require ./src/db —— 那会跑 init() 写库）：
#   sqlite_master 的表 → PRAGMA foreign_key_list(t) 拿外键 → PRAGMA table_info(t) 判该列是否 NOT NULL
#   → 只对 NOT NULL 的外键列数悬空行：col IS NOT NULL AND NOT EXISTS (SELECT 1 FROM parent p WHERE p.<to> = t.col)
#
# 判定：容器不存在（首次部署）/ 存在但没在跑 → 跳过，exit 0；有悬空 → 打印 表.列、行数、rowid 样本（前 5）→ exit 1；
#       预检本身做不下去（连不上 daemon / 库打不开）→ exit 2（无法判定 ≠ 通过，同样中止发布）。
# 本地验证：PRECHECK_LOCAL_DB=<库文件> bash scripts/precheck-orphans.sh（检查脚本落地成临时 .js 后本地 node 跑，不走 docker）
set -uo pipefail

log() { printf '[precheck] %s\n' "$*"; }
err() { printf '[precheck][ERROR] %s\n' "$*" >&2; }

# ---- 检查脚本（Node）：既从 stdin 喂给 `docker exec -i … node -`，也能落地成文件本地 `node <文件>` 跑 ----
CHECK_JS="$(cat <<'JS'
'use strict';
/**
 * 悬空引用预检（只读）：从库自身的 schema 推导外键，统计 NOT NULL 外键列上的悬空行。
 * 退出码：0 = 无悬空；1 = 有悬空；2 = 没法完成检查（库打不开 / 结构异常）。
 */
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DB_FILE = process.env.PRECHECK_DB || path.join(process.env.DATA_DIR || '/data', 'homeledger.db');
const SAMPLE_LIMIT = 5;
/** 本次要部署的代码会补上的外键 [[表, 列, 父表], …]：由 shell 从 src/db.js 的 FOREIGN_KEYS 解析后传进来 */
const PENDING = (() => {
  try {
    const v = JSON.parse(process.env.PRECHECK_PENDING_FKS || '[]');
    return Array.isArray(v) ? v.filter((x) => Array.isArray(x) && x.length >= 3) : [];
  } catch { return []; }
})();
const log = (msg) => console.log(`[precheck] ${msg}`);
/** 标识符加引号（名字来自库自身，仍然转义，防止带引号的表名把 SQL 弄坏） */
const q = (id) => `"${String(id).replace(/"/g, '""')}"`;

function scan(db) {
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all().map((r) => r.name);
  const findings = [];
  const unchecked = [];
  const covered = new Set();
  let checked = 0;

  for (const table of tables) {
    const fks = db.prepare(`PRAGMA foreign_key_list(${q(table)})`).all();
    if (!fks.length) continue;
    const cols = new Map(db.prepare(`PRAGMA table_info(${q(table)})`).all().map((c) => [c.name, c]));

    // 复合外键在 foreign_key_list 里是同一个 id 的多行（seq 递增）：按 id 分组，只查单列外键
    const groups = new Map();
    for (const fk of fks) {
      if (!groups.has(fk.id)) groups.set(fk.id, []);
      groups.get(fk.id).push(fk);
    }

    for (const group of groups.values()) {
      const label = `${table}.${group.map((fk) => fk.from).join('+')}`;
      if (group.length > 1) { unchecked.push(`${label}（复合外键）`); continue; }

      const fk = group[0];
      const col = cols.get(fk.from);
      if (!col || Number(col.notnull) !== 1) { unchecked.push(`${label}（列可空，按口径不查）`); continue; }
      if (!tables.includes(fk.table)) { unchecked.push(`${label}（父表 ${fk.table} 不在库里）`); continue; }

      // to 为空 = 引用父表主键；主键不是单列就无从判定
      let parentCol = fk.to;
      if (!parentCol) {
        const pks = db.prepare(`PRAGMA table_info(${q(fk.table)})`).all().filter((c) => Number(c.pk) > 0);
        if (pks.length !== 1) { unchecked.push(`${label}（父表主键不是单列）`); continue; }
        parentCol = pks[0].name;
      }

      const where = `${q(table)}.${q(fk.from)} IS NOT NULL`
        + ` AND NOT EXISTS (SELECT 1 FROM ${q(fk.table)} p WHERE p.${q(parentCol)} = ${q(table)}.${q(fk.from)})`;
      const n = Number(db.prepare(`SELECT COUNT(*) AS c FROM ${q(table)} WHERE ${where}`).get().c);
      checked++;
      covered.add(label);
      if (!n) continue;

      const sample = db.prepare(
        `SELECT rowid AS rid FROM ${q(table)} WHERE ${where} ORDER BY rowid LIMIT ${SAMPLE_LIMIT}`
      ).all().map((r) => Number(r.rid));
      findings.push({ label, parent: fk.table, parentCol, n, sample });
    }
  }

  // 本次要部署的代码会补上的外键：库里还没有，PRAGMA foreign_key_list 查不到 —— 而这正是本预检要防的
  // （原来只看库里现有的外键，等于永远空跑）。父列按迁移的口径取父表主键（单列）。
  for (const [table, from, parent] of PENDING) {
    const label = `${table}.${from}`;
    if (covered.has(label)) continue;
    if (!tables.includes(table)) { unchecked.push(`${label}（表不在库里）`); continue; }
    if (!tables.includes(parent)) { unchecked.push(`${label}（父表 ${parent} 不在库里）`); continue; }
    const col = db.prepare(`PRAGMA table_info(${q(table)})`).all().find((c) => c.name === from);
    if (!col) { unchecked.push(`${label}（列不在库里）`); continue; }
    if (Number(col.notnull) !== 1) { unchecked.push(`${label}（列可空，按口径不查）`); continue; }
    const pks = db.prepare(`PRAGMA table_info(${q(parent)})`).all().filter((c) => Number(c.pk) > 0);
    if (pks.length !== 1) { unchecked.push(`${label}（父表主键不是单列）`); continue; }
    const parentCol = pks[0].name;
    const where = `${q(table)}.${q(from)} IS NOT NULL`
      + ` AND NOT EXISTS (SELECT 1 FROM ${q(parent)} p WHERE p.${q(parentCol)} = ${q(table)}.${q(from)})`;
    const n = Number(db.prepare(`SELECT COUNT(*) AS c FROM ${q(table)} WHERE ${where}`).get().c);
    checked++;
    covered.add(label);
    if (!n) continue;
    const sample = db.prepare(
      `SELECT rowid AS rid FROM ${q(table)} WHERE ${where} ORDER BY rowid LIMIT ${SAMPLE_LIMIT}`
    ).all().map((r) => Number(r.rid));
    findings.push({ label: `${label}（本次要新增）`, parent, parentCol, n, sample });
  }
  // 库里的外键与「本次要新增」的外键可能撞在同一条上（列可空的两边都会记一条未检查）：去重，日志只念一遍
  return { tables, checked, findings, unchecked: [...new Set(unchecked)] };
}

function main() {
  let db;
  try {
    // 只读打开 + query_only：无论 Node 版本认不认 readOnly，都写不进这个连接
    db = new DatabaseSync(DB_FILE, { readOnly: true });
    db.exec('PRAGMA query_only = ON;');
    // WAL 库读 shm 时可能撞上应用正在 checkpoint：等 5 秒，别把「忙」当成「有悬空」
    db.exec('PRAGMA busy_timeout = 5000;');
  } catch (e) {
    log(`✗ 只读打开 ${DB_FILE} 失败：${e.message}`);
    return 2;
  }

  let result;
  try {
    result = scan(db);
  } catch (e) {
    log(`✗ 预检中断（库结构异常）：${e.message}`);
    return 2;
  } finally {
    try { db.close(); } catch { /* 关闭失败不影响结论 */ }
  }

  const { tables, checked, findings, unchecked } = result;
  log(`库 ${DB_FILE}：${tables.length} 张表，检查 ${checked} 条 NOT NULL 外键`
    + (unchecked.length ? `；另有 ${unchecked.length} 条未检查：${unchecked.join('、')}` : ''));
  if (checked === 0) {
    // 不是错误：全新库本来就没有外键。但要说清「这次什么都没查」
    log('⚠️ 库里没有 NOT NULL 外键、代码里也没有要补的外键 → 本次没有可检查项');
  }
  if (!findings.length) {
    log('✓ 没有悬空引用');
    return 0;
  }
  for (const f of findings) {
    log(`✗ ${f.label} → ${f.parent}.${f.parentCol} 悬空 ${f.n} 行`
      + `（rowid 样本：${f.sample.join('、')}${f.n > f.sample.length ? ' …' : ''}）`);
  }
  log(`✗ 共 ${findings.length} 处悬空引用`);
  return 1;
}

process.exitCode = main();
JS
)"

JS_FILE="$(mktemp)" || { err "建临时文件失败"; exit 2; }
trap 'rm -f "$JS_FILE" ${OUT_FILE:+"$OUT_FILE"}' EXIT
printf '%s\n' "$CHECK_JS" > "$JS_FILE" || { err "写临时文件失败"; exit 2; }

# ---- 本次要部署的代码会补哪些外键：从 src/db.js 的 FOREIGN_KEYS 解析 ----
# 库里的现状（PRAGMA foreign_key_list）查不到「还没迁移的新外键」，而那正是这个预检唯一要防的场景：
# 原来只看库里现有的外键，等于每次都空跑。
#
# ⚠️ 解析**不能用 node**：Jenkins 代理上没有 node —— 构建 309 的日志里那句「本次要补的外键：1 条」就是解析失败后
# 数到外层数组的那个假数字（真值是 43 条）。改用 sed / grep / paste 解析；解析不出条目就中止发布，不再静默空跑。
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DB_JS="${REPO_ROOT}/src/db.js"
[ -f "$DB_JS" ] || { err "找不到 ${DB_JS}（预检要靠它解析本次要补的外键）→ 中止发布"; exit 2; }
PENDING_TRIPLES="$(sed -n '/^const FOREIGN_KEYS = \[/,/^\];/p' "$DB_JS" \
  | grep -oE "\['[a-z_]+', '[a-z_]+', '[a-z_]+'" || true)"
PENDING_FK_COUNT="$(printf '%s' "$PENDING_TRIPLES" | grep -c . || true)"
# 交叉校验：同一区间里以 [ 开头的条目行数必须等于解析条数 —— 条目写法变了（带数字 / 大写 / 换行）时
# 会少解析几条而不报错，本次要补的外键就漏检了，闸门等于半开
ENTRY_LINES="$(sed -n '/^const FOREIGN_KEYS = \[/,/^\];/p' "$DB_JS" | grep -cE '^[[:space:]]*\[' || true)"
if [ "${ENTRY_LINES:-0}" != "${PENDING_FK_COUNT:-0}" ]; then
  err "FOREIGN_KEYS 有 ${ENTRY_LINES} 行条目、只解析出 ${PENDING_FK_COUNT} 条：判据没生效（写法变了？）→ 中止发布（确认无误可设 PRECHECK_ALLOW_NO_PENDING=1 放行）"
  [ "${PRECHECK_ALLOW_NO_PENDING:-0}" = "1" ] || exit 2
fi
if [ "${PENDING_FK_COUNT:-0}" = "0" ]; then
  if [ "${PRECHECK_ALLOW_NO_PENDING:-0}" = "1" ]; then
    log "⚠ 从 ${DB_JS} 解析出 0 条待补外键（PRECHECK_ALLOW_NO_PENDING=1）→ 本次只查库里现有的外键"
  else
    err "从 ${DB_JS} 解析出 0 条待补外键：判据没生效（FOREIGN_KEYS 的写法变了？）→ 中止发布（确认无误可设 PRECHECK_ALLOW_NO_PENDING=1 放行）"
    exit 2
  fi
fi
if [ -n "$PENDING_TRIPLES" ]; then
  PENDING_FKS="[$(printf '%s\n' "$PENDING_TRIPLES" \
    | sed -E "s/\['([a-z_]+)', '([a-z_]+)', '([a-z_]+)'/[\"\1\",\"\2\",\"\3\"]/" \
    | paste -sd, -)]"
else
  PENDING_FKS='[]'
fi
log "本次要补的外键（来自 src/db.js）：${PENDING_FK_COUNT:-0} 条"

# ---- 本地验证入口（生产不注入这个变量，永远走下面的 docker 分支） ----
if [ -n "${PRECHECK_LOCAL_DB:-}" ]; then
  log "本地模式：检查 ${PRECHECK_LOCAL_DB}"
  PRECHECK_DB="$PRECHECK_LOCAL_DB" PRECHECK_PENDING_FKS="$PENDING_FKS" node "$JS_FILE"
  exit $?
fi

# ---- 线上：docker.sock 帮手容器里 docker exec 读运行中容器的库（照 scripts/deploy.sh 的写法） ----
command -v docker >/dev/null 2>&1 || { err "没有 docker 命令，没法预检 → 中止发布"; exit 2; }
# docker.sock 的属组（帮手容器靠它连宿主 daemon）；本地验证可用 DOCKER_GID 覆盖
DOCKER_GID="${DOCKER_GID:-$(stat -c %g /var/run/docker.sock 2>/dev/null || true)}"
[ -n "$DOCKER_GID" ] || { err "拿不到 /var/run/docker.sock 的属组（Jenkins 容器必须挂 docker.sock）→ 中止发布"; exit 2; }

HELPER_IMAGE="${HELPER_IMAGE:-jenkins-jenkins:latest}"
# 同 smoke.sh：帮手镜像没有 RepoDigest，NAS 应用商店更新 :latest 会换掉 docker CLI 与 entrypoint。
# 只警告不中止；预期 ID 的唯一来源是 scripts/helper-image.env（五个脚本共用那份），也可用环境变量覆盖。
HELPER_ENV="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/helper-image.env"
if [ ! -f "$HELPER_ENV" ]; then
  err "缺少 ${HELPER_ENV}（帮手镜像预期 ID 的唯一来源）→ 预检没法完成"
  exit 2
fi
. "$HELPER_ENV"
HELPER_ID_ACTUAL="$(docker image inspect "$HELPER_IMAGE" --format '{{.Id}}' 2>/dev/null || true)"
if [ -n "$HELPER_ID_ACTUAL" ] && [ "$HELPER_ID_ACTUAL" != "$HELPER_ID_EXPECTED" ]; then
  echo "[warn] 帮手镜像 ID 变了：${HELPER_ID_ACTUAL}（预期 ${HELPER_ID_EXPECTED}）—— NAS 应用商店可能更新过它，docker CLI / entrypoint 行为可能已变" >&2
fi

SERVICE="${SERVICE:-homeledger}"

RC=0
OUT_FILE="$(mktemp)" || { err "建临时文件失败"; exit 2; }
# 检查脚本走 stdin（`< "$JS_FILE"`）；帮手容器不挂部署目录 —— 读的是运行中容器里的库。
# 退出码：0 = 无悬空；1 = 有悬空；2 = 预检做不下去；3 = 容器不存在 / 没在跑（跳过）。
# 输出另存一份：下面要靠它判断「检查到底跑没跑起来」（见 case 0 那条）。
docker run --rm -i --network host --group-add "$DOCKER_GID" --user 0:0 \
  -e SERVICE="$SERVICE" \
  -e PRECHECK_PENDING_FKS="$PENDING_FKS" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  "${HELPER_IMAGE}" sh -c '
    set -eu
    PS="$(docker ps -a --format "{{.Names}} {{.State}}")" \
      || { echo "[precheck][ERROR] docker ps 失败（连不上宿主 daemon？）"; exit 2; }
    LINE="$(printf "%s\n" "$PS" | grep -E "^${SERVICE} " || true)"
    if [ -z "$LINE" ]; then
      echo "[precheck] 线上容器 ${SERVICE} 不存在（首次部署）→ 跳过预检"
      exit 3
    fi
    STATE="${LINE#${SERVICE} }"
    if [ "$STATE" != "running" ]; then
      echo "[precheck] 线上容器 ${SERVICE} 存在但没在运行（状态 ${STATE}）→ 跳过预检（部署阶段会处理）"
      exit 3
    fi
    echo "[precheck] 容器 ${SERVICE} 在运行：docker exec 只读检查库外键悬空行…"
    exec docker exec -i -e PRECHECK_PENDING_FKS="$PRECHECK_PENDING_FKS" "${SERVICE}" node -
  ' < "$JS_FILE" > "$OUT_FILE" 2>&1 || RC=$?
cat "$OUT_FILE"

case "$RC" in
  0)
    # 退出码 0 不等于「检查真的跑了」：脚本经 stdin 喂给 `node -`，中间任何一层把 stdin 吃掉
    #（帮手镜像换版后 entrypoint 读 stdin、docker run -i 链路被提前消耗），node 拿到空程序会 exit 0 且一行都不输出 ——
    # 那就是假绿，而这是唯一挡「外键迁移中止」的部署前闸门（迁移中止时应用照常启动、容器 healthy）。
    # 必须看到检查自己的结论行；没有就按「无法判定 ≠ 通过」中止。
    if ! grep -q '没有悬空引用' "$OUT_FILE"; then
      err "✗ 预检脚本没有输出结论（检查没跑起来）→ 中止发布（无法判定 ≠ 通过）"
      exit 2
    fi
    log "✓ 预检通过：线上库没有悬空引用" ;;
  3) log "预检已跳过（原因见上方），不拦发布"; RC=0 ;;
  1) err "✗ 线上库有悬空引用 → 中止发布（不部署）" ;;
  *) err "✗ 预检没法完成（退出码 ${RC}）→ 中止发布" ;;
esac
exit "$RC"
