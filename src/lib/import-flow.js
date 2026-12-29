'use strict';
/**
 * 账单导入的「预览 → 确认」流程：网页端（routes/admin.js）与开放 API / MCP（routes/openapi.js）共用。
 * 预览缓存按上传者隔离——同账本的其他成员拿到令牌也不该替别人提交；30 分钟过期。
 * 失败一律抛错，消息就是给调用方看的说明。
 */
const u = require('./util');
const fd = require('./formdata');
const importer = require('./importers');
const { buildImportPreview } = require('./import-preview');

const previewCache = new Map(); // token -> { records, neutralRecords, source, fileName, encoding, createdAt, ledgerId, userId }
/** 预览缓存条数上限：超过就淘汰最旧的一条，避免占着内存不释放 */
const PREVIEW_CACHE_MAX = 50;
/**
 * 预览缓存的记录总数上限。条数上限挡不住内存：一份预览最坏 2 万条（≈10MB），
 * 50 条全满就是 500MB，而容器 mem_limit 只有 1g —— OOM kill 后预览令牌丢失、用户要重传。
 */
const PREVIEW_MAX_RECORDS = 200000;
/**
 * 单用户同时保留的预览条数。一份预览来自最大 20MB 的 CSV 解析结果，
 * 只靠全局 50 条上限的话，单个用户连续上传就能把常驻内存顶到 GB 级。
 */
const PREVIEW_PER_USER = 3;
const PREVIEW_TTL_MS = 30 * 60 * 1000;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
/**
 * 单次导入的行数上限。20MB 的 CSV 能装二十多万行，全塞进一个事务里会把 SQLite 锁住很久，
 * 预览缓存也要跟着占几十 MB 内存。实测两份全年账单合计 7106 行，20000 行留了近 3 倍余量；
 * 真超了就是文件跨了太多年份，按时间拆开再导即可。
 */
const MAX_IMPORT_ROWS = 20000;

function cachePreview(token, value) {
  const mine = [...previewCache.entries()].filter(([, v]) => v.userId === value.userId);
  if (mine.length >= PREVIEW_PER_USER) {
    const oldest = mine.sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
    previewCache.delete(oldest[0]);
  }
  if (previewCache.size >= PREVIEW_CACHE_MAX) {
    const oldest = previewCache.keys().next().value;
    previewCache.delete(oldest);
  }
  // 再按记录总数封顶：满了就从最旧的开始淘汰，直到总条数降下来
  const sizeOf = (v) => (v && v.records ? v.records.length : 0) + (v && v.neutralRecords ? v.neutralRecords.length : 0);
  let total = sizeOf(value);
  for (const v of previewCache.values()) total += sizeOf(v);
  while (total > PREVIEW_MAX_RECORDS && previewCache.size) {
    const oldestKey = previewCache.keys().next().value;
    total -= sizeOf(previewCache.get(oldestKey));
    previewCache.delete(oldestKey);
  }
  previewCache.set(token, value);
}

const sweep = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of previewCache) if (now - v.createdAt > PREVIEW_TTL_MS) previewCache.delete(k);
}, 5 * 60 * 1000);
sweep.unref?.();

/**
 * 解析上传的账单文件并缓存预览。
 * @param {{ledgerId:number, userId:number, dataUrl:string, fileName?:string}} o dataUrl 是 base64 dataURL
 * @returns {object} 预览数据（含 token、笔数、汇总、示例行、没写付款账户的行）
 */
function previewImport({ ledgerId, userId, dataUrl, fileName }) {
  const m = String(dataUrl || '').match(/^data:.*?;base64,(.+)$/s);
  if (!m) throw new Error('请选择 CSV 账单文件');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > MAX_FILE_BYTES) throw new Error('文件请小于 20MB');
  // 行数闸门的前置粗筛：整份解析很贵（13MB 实测 2.4 秒，期间事件循环被占住，内存峰值也很高），
  // 一眼就超限的文件不该先把时间与内存花掉才被拒。按换行符数粗算；解析会丢行（表头、空行、已关闭的交易），
  // 所以留 3 倍 + 2000 行余量：只拦「明显超限」的，不会误伤正常文件（真被误伤时用户本来也要拆文件）。
  // xlsx 是 ZIP 压缩流（魔数 PK）：按换行符粗算行数没有意义 —— 16MB 的 xlsx 会被数出 6 万+ 个换行而误拒，
  // 它的闸门在 xlsx.js（条目数 / 解压后大小 / 累计单元格数）
  const isZip = buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b;
  let approxRows = 0;
  if (!isZip) for (let at = buf.indexOf(10); at !== -1; at = buf.indexOf(10, at + 1)) approxRows += 1;
  if (approxRows > MAX_IMPORT_ROWS * 3 + 2000) {
    throw new Error(`一次最多导入 ${MAX_IMPORT_ROWS} 行（这个文件约 ${approxRows} 行），请按时间范围拆成多个文件再导入`);
  }
  const parsed = importer.parseBill(buf);
  if (parsed.error) throw new Error(parsed.error);
  // 行数闸门放在缓存之前：超限的预览既不该占内存，也不该让用户走到「确认导入」才被拒
  const rowCount = parsed.records.length + (parsed.neutralRecords || []).length;
  // 一行都没有**而且没有任何可报告的东西**（invalid / skipped / dropped 都是 0）：页面给一个「确认导入 0 条」的
  // 按钮没意义，而且去重预载会退化成不带日期区间的整表扫描。
  // 有 invalid / skipped / dropped 时照常出预览 —— 用户要看到「5 条金额或日期无法识别」这种具体原因，
  // 一句笼统的「没有可导入的记录」会把问题盖掉。
  if (rowCount === 0 && !parsed.invalid && !parsed.skipped && !parsed.dropped) {
    throw new Error('这份文件里没有可导入的记录（表头认出来了，但没有任何一行能解析）');
  }
  if (rowCount > MAX_IMPORT_ROWS) {
    throw new Error(`一次最多导入 ${MAX_IMPORT_ROWS} 行（这个文件解析出 ${rowCount} 行），请按时间范围拆成多个文件再导入`);
  }

  const token = u.uid(24);
  // 解析层的行数一并缓存：提交时要写进导入记录与返回体，否则解析阶段丢掉的行不在任何账上
  const parse = {
    fileRows: Number(parsed.fileRows) || 0,
    dropped: Number(parsed.dropped) || 0,
    skipped: Number(parsed.skipped) || 0,
    invalid: Number(parsed.invalid) || 0,
    refundUnpaired: Number(parsed.refundUnpaired) || 0,
  };
  cachePreview(token, {
    records: parsed.records, neutralRecords: parsed.neutralRecords || [],
    source: parsed.source, fileName: fileName || 'bill.csv', encoding: parsed.encoding,
    createdAt: Date.now(), ledgerId, userId, parse,
  });

  // 页面要让用户为「识别不出支付账户的记录」选一个默认账户：只给 id 与名称
  const accounts = fd.accounts(ledgerId).map((a) => ({ id: Number(a.id), name: a.name }));
  // 去重标记只算一次：「实际新增」合计与 estimatedDup 用同一份判据
  const dupFlags = importer.duplicateFlags(ledgerId, parsed.records);
  const { sample, neutralSample, noAccount, noAccountCount, guessedAccountCount, stat, statNew, willReactivate } = buildImportPreview(ledgerId, parsed, dupFlags);

  return {
    token,
    source: parsed.source,
    sourceLabel: { alipay: '支付宝账单', wechat: '微信支付账单', generic: '通用 CSV' }[parsed.source] || parsed.source,
    encoding: parsed.encoding,
    header: parsed.header,
    // 每个字段取自哪一列 + 解析阶段发现的问题（缺收/支列、绑错列、日期口径）：预览页要显示出来
    binding: parsed.binding || null,
    warnings: [
      ...(parsed.warnings || []),
      ...(willReactivate && willReactivate.length
        ? [`有 ${willReactivate.length} 个账户已停用，导入会自动恢复：${willReactivate.slice(0, 5).join('、')}${willReactivate.length > 5 ? ' 等' : ''}（恢复后它们会重新计入账户总览与净资产）`]
        : []),
    ],
    count: parsed.records.length,
    // 已在库里的条数（粗估）：重复导入同一份文件时，预览原来显示「N 笔」而提交却全部跳过
    estimatedDup: dupFlags.filter(Boolean).length,
    skipped: parsed.skipped || 0,
    invalid: parsed.invalid || 0,
    // 表头之后的文件行数与解析阶段丢掉的行（列数不足 / 只剩分隔符）：不展示的话用户不知道文件里还有行没进库
    fileRows: parse.fileRows,
    dropped: parse.dropped,
    accounts,
    neutralCount: (parsed.neutralRecords || []).length,
    neutralSample,
    noAccount, noAccountCount, guessedAccountCount,
    sample, stat, statNew,
  };
}

/**
 * 按预览令牌提交导入。令牌不存在 / 属于别人 / 已过期都抛错。
 * @param {{ledgerId:number, userId:number, token:string, autoCreateAccount?:boolean, includeNeutral?:boolean, defaultAccountId?:number|null}} o
 *   includeNeutral 缺省为 true：账单每一行都要入库，只有显式传 false 才不导「不计收支」行
 * @returns {object} importer.importRecords 的结果，外加 fileName / source
 */
function commitImport({ ledgerId, userId, token, autoCreateAccount = true, includeNeutral = true, defaultAccountId = null }) {
  const key = String(token || '');
  const cached = previewCache.get(key);
  // 预览是「谁上传谁提交」：同账本的其他成员拿到 token 也不该替别人提交
  if (!cached) {
    throw new Error('预览已过期，请重新上传文件');
  }
  // 账本 / 提交人对不上与「过期」不是一回事：多标签页切了账本时令牌其实还在，说成过期会让人白等 30 分钟
  // 或重传重解析（前端按「预览已过期」把按钮永久置灰，切回原账本也点不动）
  if (cached.ledgerId !== ledgerId) {
    throw new Error('当前账本已经切换（这份预览属于另一个账本）：请切回原账本后再确认导入');
  }
  if (cached.userId !== userId) {
    throw new Error('这份预览不是你上传的（同一账本的其他成员上传的）：请重新上传文件');
  }
  // 过期时间在这里也守一道：清扫是每 5 分钟一次，光靠它会多出几分钟的宽限
  if (Date.now() - cached.createdAt > PREVIEW_TTL_MS) {
    previewCache.delete(key);
    throw new Error('预览已过期，请重新上传文件');
  }
  const r = importer.importRecords({
    ledgerId, userId,
    records: cached.records,
    neutralRecords: cached.neutralRecords || [],
    includeNeutral,
    source: cached.source, fileName: cached.fileName,
    autoCreateAccount,
    defaultAccountId,
    parseStats: cached.parse || null,
  });
  // 一条都没写进库时**保留**预览令牌：最常见的原因是「账单没写付款账户、又没选默认账户」，整批行都失败。
  // 这时用户选个默认账户再点一次就能导入，不用重传最大 20MB 的文件重新解析 ——
  // 原来无条件作废，前端把按钮置成「已导入」，用户只能重传。
  // （有入库才作废：重放同一份令牌会把已入库的行靠去重跳过，但没必要留这个口子。）
  if (Number(r.imported) > 0) previewCache.delete(key);
  return { ...r, fileName: cached.fileName, source: cached.source };
}

/**
 * 重活串行：预览（整份解析）与提交（整批写库）都是同步的，一次几秒，期间整个进程无响应。
 * 实测两份 2 万行账单同时提交：连着跑时，排在中间的请求要等两次的时长（/healthz 最慢 4.3 秒）；
 * 排成队列并在两次之间让出两轮事件循环后，降到一次提交的时长（3.1 秒）—— 镜像健康检查的超时是 5 秒。
 * 只让一轮（setImmediate）不够：两次提交会排在同一个 check 阶段里连着跑，中间的请求插不进来。
 * 排队的请求不拒绝（导入照常完成），只是晚一点开始。
 * （试过在途闸门：同步任务下它一次都不会触发 —— 第一个响应结束时名额已释放，第二个请求才走到闸门。）
 * 网页与开放 API / MCP 共用这一把队列：智能体和家人同时导入时一样会叠在一起。
 * @param {() => any} work 同步执行的重活
 * @returns {Promise<{ok:true, value:any}|{ok:false, error:Error}>} 永不 reject —— 出错也走 ok:false，由调用方决定怎么回
 */
let heavyChain = Promise.resolve();
function runExclusive(work) {
  heavyChain = heavyChain.then(() => new Promise((resolve) => {
    setImmediate(() => setImmediate(() => {
      try { resolve({ ok: true, value: work() }); } catch (e) { resolve({ ok: false, error: e }); }
    }));
  }));
  return heavyChain;
}

module.exports = { previewImport, commitImport, runExclusive };
