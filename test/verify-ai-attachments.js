'use strict';
/**
 * 回归（HTTP 端到端）：账单截图随记账一并保存并关联
 *
 * 需要先在 8099 起一个隔离实例（独立数据目录）：
 *   PORT=8099 HOST=127.0.0.1 DATA_DIR=<repo>/data-verify node server.js
 * 然后：node test/verify-ai-attachments.js
 *
 * 覆盖：
 *   · 网页端「获取可用模型」接口（POST /api/ai/models）
 *   · 开放 API 发图入库（confirm:true）→ 图片落盘 + 关联到记录（images[].txn_id）
 *   · 令牌取图 GET /api/open/attachments/:id（无令牌 401）
 *   · 最近记录 GET /api/open/transactions/recent 带 images
 *   · 草稿模式默认不留档，save_images:true 才留档
 *   · 交易编辑页显示关联截图
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const BASE = 'http://127.0.0.1:8099';
// 管理员口令、桩网关的 API Key 都随机生成，源码里不写凭据字面量
const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = process.env.HL_TEST_ADMIN_PASSWORD;
if (!ADMIN_PW) {
  console.error('缺少 HL_TEST_ADMIN_PASSWORD：请用 `node test/run-all.js` 运行，或先设置该环境变量');
  process.exit(1);
}
const STUB_KEY = crypto.randomBytes(16).toString('hex');
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, '..', 'data-verify');
const png = fs.readFileSync(path.join(__dirname, 'fixtures', 'receipt.png'));
const DATA_URL = 'data:image/png;base64,' + png.toString('base64');

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}${detail ? '  — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}  — ${detail}`); }
}
/** 与 lib/harness.js 的 summary 同约定：打汇总并返回退出码。登录失败提前退出时也必须打，否则 run-all 汇总里只有「- 通过 / - 失败」 */
function summary(title) {
  console.log(`\n=== ${title}：${pass} 通过 / ${fail} 失败 ===`);
  return fail ? 1 : 0;
}

/* 桩网关：/v1/models 列表 + /v1/chat/completions 固定识别结果 */
const stub = http.createServer((req, res) => {
  const json = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if ((req.url || '').startsWith('/v1/models')) {
    return json(200, { data: [{ id: 'stub-vl-1' }, { id: 'stub-4.6V-flash' }, { id: 'stub-text-only' }] });
  }
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    // 请求里带标记时返回 51 笔：用来验证「笔数超限」的早退分支（上限 50）
    const many = raw.includes('触发笔数超限');
    const one = { type: 'expense', amount_cents: 3580, merchant: '兰州拉面馆', category_name: '餐饮', txn_date: '2026-09-16' };
    const items = many ? Array.from({ length: 51 }, (_, i) => ({ ...one, merchant: `超限${i}` })) : [one];
    return json(200, { choices: [{ message: { content: JSON.stringify({ items }) } }] });
  });
});

let cookie = '';
async function req(method, p, { form, json, headers = {} } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  if (form) h['content-type'] = 'application/x-www-form-urlencoded';
  if (json) h['content-type'] = 'application/json';
  const res = await fetch(BASE + p, {
    method,
    headers: h,
    body: form ? new URLSearchParams(form).toString() : json ? JSON.stringify(json) : undefined,
    redirect: 'manual',
  });
  const sc = res.headers.getSetCookie?.() || [];
  if (sc.length) cookie = sc.map((c) => c.split(';')[0]).join('; ');
  // 一次性读成 Buffer，文本与二进制断言都用它（Response body 只能读一次）
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, buf, text: buf.toString('utf8') };
}
const csrfOf = (html) => (html.match(/name="_csrf"\s+value="([^"]+)"/) || [])[1];

/** 递归列出 DATA_DIR/uploads 下的全部文件（跳过 .trash：那是用户删掉、留待清理的截图） */
function uploadFiles(dir = path.join(DATA_DIR, 'uploads')) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && e.name === '.trash') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...uploadFiles(p));
    else out.push(p);
  }
  return out;
}

(async () => {
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const stubPort = stub.address().port;
  const stubBase = `http://127.0.0.1:${stubPort}/v1`;

  console.log('\n=== 账单截图保存与关联（HTTP 端到端）===\n');

  /* 登录 + 建令牌 */
  let r = await req('GET', '/login');
  const loginRes = await req('POST', '/login', { form: { _csrf: csrfOf(r.text), username: ADMIN_USER, password: ADMIN_PW } });
  // 登录失败必须立刻终止：否则后面几十条断言会连着假红，看不出真问题
  check('管理员登录', loginRes.status === 302, `HTTP ${loginRes.status}`);
  if (loginRes.status !== 302) process.exit(summary('结果（登录失败，后续断言未跑）'));
  r = await req('GET', '/settings');
  await req('POST', '/settings/api-tokens', { form: { _csrf: csrfOf(r.text), name: 'attach-check' } });
  r = await req('GET', '/settings');
  const token = (r.text.match(/data-token="(hl_[A-Za-z0-9_-]+)"/) || [])[1];
  check('创建开放 API 令牌', !!token, token ? token.slice(0, 10) + '…' : '未取到');
  const H = { authorization: `Bearer ${token}` };

  /* 配置 AI 指向桩网关 */
  r = await req('GET', '/settings');
  const saveAi = await req('POST', '/settings/ai', { form: {
    _csrf: csrfOf(r.text), 'ai.enabled': '1', 'ai.vision': '1',
    'ai.base_url': stubBase, 'ai.model': 'stub-vl-1', 'ai.api_key': STUB_KEY, 'ai.timeout_ms': '30000',
  } });
  check('保存 AI 配置（指向桩网关）', saveAi.status === 302, `HTTP ${saveAi.status}`);

  /* ① 网页端「获取可用模型」 */
  r = await req('GET', '/settings');
  const modelsRes = await req('POST', '/api/ai/models', { json: { _csrf: csrfOf(r.text), base_url: stubBase, api_key: STUB_KEY } });
  let mj = {};
  try { mj = JSON.parse(modelsRes.text); } catch { /* ignore */ }
  check('POST /api/ai/models 返回模型列表', mj.ok === true && mj.count === 3, `count=${mj.count}`);
  const stubVision = Object.fromEntries((mj.models || []).map((m) => [m.id, m.vision]));
  check('列表中可读图模型被标注', stubVision['stub-4.6V-flash'] === true, String(stubVision['stub-4.6V-flash']));

  /* ② 开放 API 发图：先出草稿并留档图片，再按 draft_id 确认入库 —— 图片应随记录保存并关联 */
  const before = uploadFiles().length;
  let res = await req('POST', '/api/open/ai/bill', { headers: H, json: { images: [DATA_URL], save_images: true } });
  let j = JSON.parse(res.text);
  check('草稿阶段返回 draft_id 并留档图片',
    j.ok === true && j.confirmed === false && !!j.draft_id && (j.images || []).length === 1,
    JSON.stringify({ id: j.draft_id, imgs: (j.images || []).length }));
  // 桩模型返回的草稿没有账户名 → 必须显式给 default_account，否则这笔进 account_unresolved、created=0
  res = await req('POST', '/api/open/ai/bill', { headers: H, json: { draft_id: j.draft_id, confirm: true, default_account: '现金' } });
  j = JSON.parse(res.text);
  check('按 draft_id 确认后入库', j.ok === true && j.created === 1, `engine=${j.engine} created=${j.created}`);
  const txnId = (j.ids || [])[0];
  check('响应返回已保存的图片', Array.isArray(j.images) && j.images.length === 1, JSON.stringify(j.images));
  const img = (j.images || [])[0] || {};
  check('图片已关联到该笔记录', Number(img.txn_id) === Number(txnId), `image.txn_id=${img.txn_id} txn=${txnId}`);
  check('图片已落盘', uploadFiles().length === before + 1, `上传目录 ${before} → ${uploadFiles().length} 个文件`);
  // 开放 API 下发的 path 带签名（?s=…&e=…），比对磁盘文件时只看路径部分
  const imgPath = String(img.path || '').split('?')[0];
  const baseName = (p) => String(p).replace(/\\/g, '/').split('/').pop();
  const disk = uploadFiles().filter((f) => f.includes(baseName(imgPath)));
  // 原来只数「文件名包含 basename 的磁盘文件个数」：path 缺失时 baseName('') 是 ''，includes('') 恒真，
  // 目录里恰好只有一个文件时这条就空过了。补上「path 存在 + 文件名真的相同」。
  check('落盘文件与返回的 path 一致',
    !!imgPath && disk.length === 1 && baseName(disk[0]) === baseName(imgPath), img.path || '(无 path)');

  /* ③ 带令牌取图 */
  res = await req('GET', `/api/open/attachments/${img.id}`, { headers: H });
  const got = res.buf;
  check('令牌取图返回 200', res.status === 200, `HTTP ${res.status}`);
  check('取图内容与上传一致（PNG）', got.length === png.length && got.slice(0, 8).toString('hex') === png.slice(0, 8).toString('hex'),
    `${got.length} vs ${png.length} 字节`);
  check('取图 Content-Type 正确', /image\/png/.test(res.headers.get('content-type') || ''), res.headers.get('content-type') || '');

  /* ④ 无令牌取图必须被拒 */
  const savedCookie = cookie; cookie = '';
  res = await req('GET', `/api/open/attachments/${img.id}`);
  check('无令牌取图返回 401', res.status === 401, `HTTP ${res.status}`);
  cookie = savedCookie;

  /* ④-b 签名链接：不带会话也能取；签名被伪造则拒绝；不带签名的直链必须登录 */
  const savedCookie2 = cookie; cookie = '';
  res = await req('GET', img.path);
  check('签名链接免登录可取图', res.status === 200 && res.buf.length === png.length, `HTTP ${res.status}`);
  res = await req('GET', imgPath);
  check('不带签名的直链未登录返回 401', res.status === 401, `HTTP ${res.status}`);
  res = await req('GET', `${imgPath}?s=forged-signature&e=${Math.floor(Date.now() / 1000) + 3600}`);
  check('伪造签名返回 401', res.status === 401, `HTTP ${res.status}`);
  cookie = savedCookie2;
  res = await req('GET', imgPath);
  check('带会话的账本成员可取图', res.status === 200, `HTTP ${res.status}`);

  /* ⑤ 最近记录带图片 */
  res = await req('GET', '/api/open/transactions/recent?limit=5', { headers: H });
  j = JSON.parse(res.text);
  const rec = (j.transactions || []).find((t) => Number(t.id) === Number(txnId));
  check('recent 能取到该笔记录', !!rec, `共 ${j.count} 笔`);
  check('recent 记录带 images', !!(rec && rec.images && rec.images.length === 1), JSON.stringify(rec && rec.images));

  /* ⑥ 草稿模式默认不留档 */
  const beforeDraft = uploadFiles().length;
  res = await req('POST', '/api/open/ai/bill', { headers: H, json: { images: [DATA_URL], confirm: false } });
  j = JSON.parse(res.text);
  check('草稿模式返回 drafts', j.confirmed === false && (j.drafts || []).length === 1, `drafts=${(j.drafts || []).length}`);
  check('草稿模式默认不留档', (j.images || []).length === 0 && uploadFiles().length === beforeDraft,
    `images=${(j.images || []).length} 文件数=${uploadFiles().length}`);

  /* ⑦ 草稿模式显式 save_images 才留档 */
  res = await req('POST', '/api/open/ai/bill', { headers: H, json: { images: [DATA_URL], confirm: false, save_images: true } });
  j = JSON.parse(res.text);
  check('save_images:true 时草稿也留档', (j.images || []).length === 1 && j.images[0].txn_id === null,
    JSON.stringify(j.images));

  /* ⑧ 网页端能看到关联截图 */
  res = await req('GET', `/transactions/${txnId}/edit`);
  check('交易编辑页显示关联截图', res.status === 200 && /关联账单截图/.test(res.text), `HTTP ${res.status}`);
  check('交易编辑页内嵌图片地址', res.text.includes(imgPath), imgPath);
  res = await req('GET', '/transactions');
  // 只断言整页任意位置有附件角标等于没断言（前面的步骤已经造了多笔带图流水）：
  // 必须确认这个角标就在目标记录那一行里。角标是线性 SVG 纸夹（title="已关联账单截图"），不是 emoji
  const rowHtml = res.text.split('<div class="txn ').find((seg) => seg.includes(`data-del-txn="${txnId}"`)) || '';
  const hasClip = /title="已关联账单截图"/.test(rowHtml);
  check('交易列表在该笔记录行内显示附件角标', hasClip, `txn=${txnId} 行内命中=${hasClip}`);

  /* ⑨ 网页端截图记账链路（/api/ai/chat → /api/ai/confirm）同样要保存并关联 */
  r = await req('GET', '/settings');
  const csrf = csrfOf(r.text);
  const post = async (p, body) => {
    const x = await fetch(BASE + p, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, cookie },
      body: JSON.stringify(body),
    });
    return { status: x.status, json: JSON.parse(await x.text()) };
  };
  const scan = await post('/api/ai/chat', { images: [{ dataUrl: DATA_URL, name: 'receipt.png' }], text: '' });
  check('网页端识别成功并落盘图片', scan.json.ok === true && (scan.json.images || []).length === 1,
    `HTTP ${scan.status} images=${(scan.json.images || []).length}`);
  const scanImg = (scan.json.images || [])[0] || {};
  // 网页端确认流程要求条目带账户，这里补一个账本里真实存在的账户（等价于用户在页面上选择）
  const accPage = await req('GET', '/accounts');
  const accId = Number((accPage.text.match(/data-id="(\d+)"/) || [])[1]) || null;
  check('取到可用于入账的账户', !!accId, String(accId));
  const conf = await post('/api/ai/confirm', {
    items: (scan.json.items || []).map((it) => ({ ...it, account_id: it.account_id || accId })),
    image_ids: [scanImg.id], source: 'ai_screenshot',
  });
  check('网页端确认入库', conf.json.ok === true && conf.json.created >= 1,
    `created=${conf.json.created} errors=${JSON.stringify(conf.json.errors || [])}`);
  check('网页端确认后图片已关联到记录', (conf.json.linked || []).length === 1, JSON.stringify(conf.json.linked || []));
  const webTxnId = (conf.json.ids || [])[0];
  res = await req('GET', `/transactions/${webTxnId}/edit`);
  check('网页端记录详情含关联截图', /关联账单截图/.test(res.text) && res.text.includes(String(scanImg.url || '')),
    scanImg.url || '');
  res = await req('GET', '/attachments');
  check('附件库能看到已关联截图', res.status === 200 && res.text.includes(String(scanImg.url || '')), `HTTP ${res.status}`);

  /* ⑩ 伪装成图片的脚本必须被拒（按魔数识别，不信 dataURL 里声明的类型） */
  const fake = 'data:image/png;base64,' + Buffer.from('<html><script>alert(1)</script></html>').toString('base64');
  const filesBeforeFake = uploadFiles().length;
  const bad = await post('/api/ai/chat', { images: [{ dataUrl: fake, name: 'evil.png' }], text: '' });
  check('伪装成 png 的 HTML 被拒且不落盘',
    bad.status === 400 && /图片内容无法识别/.test(bad.json.error || '') && uploadFiles().length === filesBeforeFake,
    `HTTP ${bad.status} ${JSON.stringify(bad.json).slice(0, 120)}`);

  /* ⑩b 视频不是图片：未知 ISO-BMFF 品牌原来一律按 heif 放行，MP4 会落盘成 .heif、占配额、页面裂图 */
  {
    const mp4Head = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftyp'), Buffer.from('isom'), Buffer.from([0, 0, 2, 0])]);
    const mp4 = 'data:image/heic;base64,' + mp4Head.toString('base64');
    const filesBeforeMp4 = uploadFiles().length;
    const badMp4 = await post('/api/ai/chat', { images: [{ dataUrl: mp4, name: 'clip.mp4' }], text: '' });
    check('MP4（ftypisom）被拒且不落盘',
      badMp4.status === 400 && /图片内容无法识别/.test(badMp4.json.error || '') && uploadFiles().length === filesBeforeMp4,
      `HTTP ${badMp4.status} ${JSON.stringify(badMp4.json).slice(0, 120)}`);
  }

  /* ⑪ 一张好图 + 一张坏图：坏图只进警告，不再整单 400（原来第 1 张已落盘却返回 400，文件与 attachments 行要等定期清理） */
  const filesBeforeMixed = uploadFiles().length;
  const mixed = await post('/api/ai/chat', { images: [{ dataUrl: DATA_URL, name: 'ok.png' }, { dataUrl: fake, name: 'evil.png' }], text: '' });
  check('好图 + 坏图：不再整单 400，好图正常留档',
    mixed.status === 200 && (mixed.json.images || []).length === 1,
    `HTTP ${mixed.status} images=${(mixed.json.images || []).length}`);
  check('坏图只进警告', (mixed.json.warnings || []).some((w) => /图片保存失败/.test(w)), JSON.stringify(mixed.json.warnings || []));
  check('只有好图落盘', uploadFiles().length === filesBeforeMixed + 1, `${filesBeforeMixed} → ${uploadFiles().length}`);

  // 图片 id 不属于本账本 / 不存在时不能谎报「已关联」：原来不看 UPDATE 的 changes、无条件回填 pairs，
  // 用户以为截图存好了，实际 txn_id 还是 NULL，30 天后被「未关联截图」清理掉。
  {
    const ghost = await post('/api/ai/confirm', {
      items: [{ type: 'expense', amount_cents: 100, account_id: accId, txn_date: '2026-01-01', note: '不存在的图片 id' }],
      image_ids: [999999], source: 'ai_screenshot',
    });
    check('（前置）这笔确实入库了（否则「没关联」是空话）', ghost.json.created === 1,
      `created=${ghost.json.created} errors=${JSON.stringify(ghost.json.errors || [])}`);
    check('图片 id 不存在时不谎报已关联', (ghost.json.linked || []).length === 0,
      JSON.stringify(ghost.json.linked || []));
  }

  // 写库失败（锁超时 / 磁盘满）时刚落盘的截图必须摘掉：没有 attachments 行的文件，
  // 清理任务按表扫不到、账本配额也按表算不到，只会一直占着磁盘直到把数据卷写满。
  {
    const filesBefore = uploadFiles().length;
    const wdb = new DatabaseSync(path.join(DATA_DIR, 'homeledger.db'));
    // 服务端此刻可能正持写锁：没有 busy_timeout 的话 BEGIN IMMEDIATE 立刻抛 SQLITE_BUSY，冒到顶层 → 整套红
    wdb.exec('PRAGMA busy_timeout = 5000');
    let lockRes;
    try {
      wdb.exec('BEGIN IMMEDIATE');
      lockRes = await post('/api/ai/chat', { images: [{ dataUrl: DATA_URL, name: 'lock.png' }], text: '' });
    } finally {
      try { wdb.exec('ROLLBACK'); } catch { /* 事务已被 SQLite 自动回滚 */ }
      wdb.close();
    }
    check('写库失败时刚落盘的截图被摘掉（不留没有 attachments 行的孤儿文件）',
      uploadFiles().length === filesBefore,
      `文件 ${filesBefore} → ${uploadFiles().length}（HTTP ${lockRes ? lockRes.status : '-'}）`);
  }

  // 笔数超限的早退分支同样要回滚这次存下的截图：它们没挂到任何流水上，留在库里就是等 30 天后清理的孤儿。
  // 这个函数原来只在 catch 里回滚，正常 return 的分支都漏了。
  {
    const filesBefore = uploadFiles().length;
    const many = await post('/api/ai/chat', { images: [{ dataUrl: DATA_URL, name: 'many.png' }], text: '触发笔数超限' });
    check('（前置）识别出超过 50 笔并被拒', many.status === 400 && many.json && many.json.code === 'too_many',
      `HTTP ${many.status} ${JSON.stringify(many.json || {}).slice(0, 120)}`);
    check('笔数超限早退时把这次存下的截图回滚掉（不留孤儿文件）',
      uploadFiles().length === filesBefore, `文件 ${filesBefore} → ${uploadFiles().length}`);
  }

  /* ⑬ 磁盘孤儿文件回收：没有 attachments 行且超过 7 天的文件会被清理任务删掉；真实附件与刚写的文件不动 */
  {
    const before = uploadFiles().length;
    const orphanDir = path.join(DATA_DIR, 'uploads', '202601');
    fs.mkdirSync(orphanDir, { recursive: true });
    const old = new Date(Date.now() - 30 * 864e5);
    const orphan = path.join(orphanDir, 'orphan-sweep.png');
    fs.writeFileSync(orphan, 'x');
    fs.utimesSync(orphan, old, old);
    const fresh = path.join(orphanDir, 'fresh-sweep.png');
    fs.writeFileSync(fresh, 'x');
    await req('POST', '/admin/run-scheduler', { form: { _csrf: csrf } });
    // 清理在下一个宏任务里跑、响应先返回：等它跑完
    for (let i = 0; i < 50 && fs.existsSync(orphan); i++) await new Promise((r2) => setTimeout(r2, 100));
    check('孤儿文件（无 attachments 行且超过 7 天）被清理任务删掉', !fs.existsSync(orphan));
    check('刚写入的无行文件保留', fs.existsSync(fresh));
    check('真实附件不受影响（只多了刚写的那个新文件）',
      uploadFiles().length === before + 1, `${before} → ${uploadFiles().length}`);
    try { fs.unlinkSync(fresh); } catch { /* ignore */ }
  }

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
  stub.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('脚本异常：', e);
  process.exit(1);
});
