'use strict';
/**
 * 回归：AI 记账助手（POST /api/ai/chat + 前端挂载）
 *
 * 需先在 8099 起隔离实例：
 *   PORT=8099 HOST=127.0.0.1 DATA_DIR=<repo>/data-verify node server.js
 * 覆盖：未登录拒绝、空载荷、纯文字自动记账（规则引擎）、文字+图片附件关联、
 *       仅图片零结果的友好返回、页面挂载（FAB/面板/脚本/CSS）、明细页 AI 筛选可见、
 *       批量入库时非法日期只跳过该笔
 *
 * 运行：node test/verify-ai-chat.js（余额核对要读服务端数据库，DATA_DIR 需与实例一致；run-all.js 会自动传）
 */
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const BASE = 'http://127.0.0.1:8099';
// 余额核对要读服务端数据库（只读），数据目录由 run-all.js / 手工起实例时传入
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : null;

/** 只读打开服务端数据库，读某个账户当前余额（分） */
function readBalanceCents(accountId) {
  if (!DATA_DIR) throw new Error('缺少 DATA_DIR：余额核对需要服务端数据目录');
  const db = new DatabaseSync(path.join(DATA_DIR, 'homeledger.db'), { readOnly: true });
  try {
    const row = db.prepare('SELECT balance_cents FROM accounts WHERE id = ?').get(accountId);
    return row ? Number(row.balance_cents) : null;
  } finally {
    db.close();
  }
}

// 管理员口令由 run-all.js 随机生成后通过环境变量传入，源码里不写口令字面量
const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = process.env.HL_TEST_ADMIN_PASSWORD;
if (!ADMIN_PW) {
  console.error('缺少 HL_TEST_ADMIN_PASSWORD：请用 `node test/run-all.js` 运行，或先设置该环境变量');
  process.exit(1);
}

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

let jar = ''; // 简易 cookie jar：自动携带会话
let csrf = ''; // 从页面 meta 提取，JSON POST 需带 x-csrf-token
async function req(method, p, { form, json, headers = {}, cookie } = {}) {
  const h = { ...headers };
  h.cookie = cookie || jar;
  if (form) h['content-type'] = 'application/x-www-form-urlencoded';
  if (json) {
    h['content-type'] = 'application/json';
    if (csrf) h['x-csrf-token'] = csrf;
  }
  const res = await fetch(BASE + p, {
    method, headers: h,
    body: form ? new URLSearchParams(form).toString() : json ? JSON.stringify(json) : undefined,
    redirect: 'manual',
  });
  const sc = res.headers.getSetCookie?.() || [];
  if (sc.length && !cookie) jar = sc.map((c) => c.split(';')[0]).join('; ');
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, text: buf.toString('utf8'), json: (() => { try { return JSON.parse(buf.toString('utf8')); } catch { return null; } })(), setCookie: sc };
}

const csrfOf = (html) => (html.match(/name="_csrf"\s+value="([^"]+)"/) || [])[1];
// 1x1 透明 PNG
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

(async () => {
  console.log('\n=== AI 记账助手（HTTP 端到端）===\n');

  /* --- 未登录拒绝 --- */
  let r = await req('POST', '/api/ai/chat', { json: { text: '午饭 10 元' } });
  // 未登录的 JSON POST 在 CSRF 那一层就被拒（403），不会进到识别逻辑
  check('未登录 POST 被拒', [401, 302, 403].includes(r.status), `HTTP ${r.status}`);

  /* --- 登录 --- */
  r = await req('GET', '/login');
  const loginRes = await req('POST', '/login', { form: { _csrf: csrfOf(r.text), username: ADMIN_USER, password: ADMIN_PW } });
  // 登录失败必须立刻终止：否则后面几十条断言会连着假红，看不出真问题
  check('管理员登录', loginRes.status === 302, `HTTP ${loginRes.status}`);
  if (loginRes.status !== 302) process.exit(summary('结果（登录失败，后续断言未跑）'));
  const cookie = loginRes.setCookie.map((c) => c.split(';')[0]).join('; ');

  /* --- 页面挂载 --- */
  r = await req('GET', '/');
  csrf = (r.text.match(/name="csrf" content="([^"]+)"/) || [])[1] || '';
  check('已取得页面 CSRF 令牌', !!csrf);
  check('总览页渲染助手 FAB', r.text.includes('id="aiFab"'));
  check('总览页渲染助手面板', r.text.includes('id="aiPanel"') && r.text.includes('id="aiMsgs"'));
  // 徽标是三元：可用 →「已配置模型」；配置齐全但总开关关着 →「模型已关闭 · 规则解析」；没配 →「未配置模型 · 规则解析」。
  // 原来断言「含『规则解析』或含『已配置模型』」—— 三个分支必然命中其一，恒真（server.js 把 aiUsable / aiConfigured 接反也照样绿）。
  {
    const aiLib = require('../src/lib/ai');
    const expectBadge = aiLib.isAiUsable() ? '已配置模型' : (aiLib.isAiReady() ? '模型已关闭 · 规则解析' : '未配置模型 · 规则解析');
    const badge = (r.text.match(/id="aiStatus"[^>]*>([^<]*)</) || [])[1] || '';
    check('面板状态徽标与实际 AI 配置一致', badge === expectBadge, `页面「${badge}」期望「${expectBadge}」`);
  }
  check('layout 引入 assistant.js', r.text.includes('/static/js/assistant.js'));
  r = await req('GET', '/static/js/assistant.js');
  check('assistant.js 可访问', r.status === 200 && r.text.includes('/api/ai/chat'), `HTTP ${r.status}`);
  r = await req('GET', '/static/css/app.css');
  check('助手样式已发布', r.status === 200 && r.text.includes('.ai-fab') && r.text.includes('.ai-bubble'));

  /* --- 参数校验 --- */
  r = await req('POST', '/api/ai/chat', { json: { text: '   ' }, cookie });
  check('空载荷返回 400 + code=empty', r.status === 400 && r.json && r.json.code === 'empty', `HTTP ${r.status}`);
  // 笔数上限：text 上限 4000 字符能解析出 2000 行，而逐笔 normalizeItem 要跑 1–5 次全表查询
  // （拉整张分类表 / 账户表）—— 不设上限就是一个请求几千次查询，把单线程进程压满。
  r = await req('POST', '/api/ai/chat', { json: { text: Array.from({ length: 60 }, () => '1').join('\n') }, cookie });
  check('超过 50 笔被拒（400 + code=too_many）',
    r.status === 400 && r.json && r.json.code === 'too_many' && /最多/.test(String(r.json.error || '')),
    `HTTP ${r.status} ${String(r.text).slice(0, 160)}`);
  // 确认入口的 items 由客户端传，同样要有上限
  r = await req('POST', '/api/ai/confirm', {
    json: { items: Array.from({ length: 51 }, () => ({ type: 'expense', amount_cents: 100 })) }, cookie,
  });
  check('确认入库超过 50 笔被拒（400 + code=too_many）',
    r.status === 400 && r.json && r.json.code === 'too_many', `HTTP ${r.status} ${String(r.text).slice(0, 160)}`);

  /* --- 纯文字识别：默认「识别后自动入库」关闭，先出草稿 --- */
  const chat = await req('POST', '/api/ai/chat', { json: { text: '昨天午饭 35 元，打车 26.5 元' }, cookie });
  check('纯文字识别 ok', chat.status === 200 && chat.json.ok === true, `HTTP ${chat.status}`);
  check('识别出 2 笔且默认不直接入库', chat.json.items && chat.json.items.length === 2 && chat.json.created === 0,
    `items=${(chat.json.items || []).length} created=${chat.json.created}`);
  check('默认返回待确认标记', chat.json.needs_confirm === true && chat.json.auto_saved === false,
    `needs_confirm=${chat.json.needs_confirm} auto_saved=${chat.json.auto_saved}`);
  check('规则引擎标记 engine=rule', chat.json.engine === 'rule');
  // 规则引擎认不出付款账户：账户是暂填的，条目必须带 account_guessed，响应里给出账户清单让草稿卡片能改。
  // 注意暂填的条目**也**有 account_id（就是暂填的那个），所以不能拿 account_id 判断有没有认出来
  check('认不出账户的草稿带 account_guessed 且给出账户清单',
    (chat.json.items || []).length > 0
    && (chat.json.items || []).every((it) => !!it.account_id)
    && (chat.json.items || []).some((it) => it.account_guessed === true)
    && Array.isArray(chat.json.accounts) && chat.json.accounts.length > 0,
    `guessed=${(chat.json.items || []).filter((it) => it.account_guessed).length} accounts=${(chat.json.accounts || []).length}`);
  check('暂填账户时有明确提示', (chat.json.warnings || []).some((w) => /没认出付款账户/.test(w)),
    (chat.json.warnings || []).join(' | '));
  check('未配置模型时有降级提示', (chat.json.warnings || []).some((w) => /规则解析|尚未配置/.test(w)),
    (chat.json.warnings || []).join(' | '));
  const lunch = (chat.json.items || []).find((it) => /午/.test(it.category_path || '') || /午饭/.test(it.merchant || it.note || ''));
  check('金额解析正确（3500 分）', lunch && Number(lunch.amount_cents) === 3500, lunch && String(lunch.amount_cents));
  // 本地今天（不能用 toISOString：那是 UTC 日期，凌晨 0-8 点会比本地慢一天，断言必挂）
  const localToday = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  check('相对日期解析为昨天', lunch && lunch.txn_date && lunch.txn_date < localToday(), lunch && lunch.txn_date);
  // 带筛选条件时列表的空态文案是「没有符合筛选条件的记录」（原来一律显示「还没有记录」，看不出是筛选没命中）
  check('草稿阶段没有生成流水', (await req('GET', '/transactions?source=ai_chat', { cookie })).text.includes('没有符合筛选条件的记录'));

  /* --- 用户确认后才入账 --- */
  const confirmed = await req('POST', '/api/ai/confirm', { cookie, json: { items: chat.json.items, source: 'ai_chat' } });
  check('确认后 2 笔全部入账', confirmed.status === 200 && confirmed.json.created === 2, `HTTP ${confirmed.status} created=${confirmed.json && confirmed.json.created}`);

  /* --- 重复提交同一批草稿（响应丢了用户再点一次 / 网络重放）：回放上次结果，不重复入库 --- */
  const dup = await req('POST', '/api/ai/confirm', { cookie, json: { items: chat.json.items, source: 'ai_chat' } });
  check('重复提交同一批草稿不重复入库',
    dup.status === 200 && dup.json.duplicate === true && dup.json.created === 2
      && JSON.stringify(dup.json.ids) === JSON.stringify(confirmed.json.ids),
    `duplicate=${dup.json && dup.json.duplicate} ids=${JSON.stringify(dup.json && dup.json.ids)}`);

  /* --- 数据落库：source=ai_chat --- */
  const list = await req('GET', '/transactions?source=ai_chat', { cookie });
  check('明细页「ai_chat」筛选可访问', list.status === 200, `HTTP ${list.status}`);
  check('明细列表出现 35.00', list.text.includes('35.00'));

  /* --- 文字 + 图片：附件随确认关联 --- */
  const chat2 = await req('POST', '/api/ai/chat', { json: { text: '奶茶 18 元', images: [{ dataUrl: TINY_PNG, name: 'bill.png' }] }, cookie });
  check('图文混合识别 ok', chat2.status === 200 && chat2.json.ok === true, `HTTP ${chat2.status}`);
  check('图片已存档', (chat2.json.images || []).length === 1, `images=${(chat2.json.images || []).length}`);
  check('未确认时图片不关联任何流水', (chat2.json.linked || []).length === 0 && chat2.json.created === 0);
  const conf2 = await req('POST', '/api/ai/confirm', {
    cookie,
    json: { items: chat2.json.items, image_ids: (chat2.json.images || []).map((i) => i.id), source: 'ai_chat' },
  });
  check('确认后图片关联到生成的流水', conf2.json.created === 1 && (conf2.json.linked || []).length >= 1, JSON.stringify(conf2.json.linked || []));
  const createdId = (conf2.json.ids || [])[0];
  if (createdId) {
    r = await req('GET', `/transactions/${createdId}/edit`, { cookie });
    check('详情页可见关联原图', r.status === 200 && r.text.includes('/uploads/'));
  }

  /* --- 仅图片（无文字）：零结果友好返回 --- */
  const chat3 = await req('POST', '/api/ai/chat', { json: { images: [{ dataUrl: TINY_PNG }] }, cookie });
  check('仅图片不报 500/400', chat3.status === 200, `HTTP ${chat3.status}`);
  check('零结果 ok=true 不算失败', chat3.json.ok === true && (chat3.json.items || []).length === 0 && chat3.json.created === 0);
  check('零结果带降级提示', (chat3.json.warnings || []).length >= 1, (chat3.json.warnings || []).join(' | '));

  /* --- 超限裁剪 --- */
  const many = Array.from({ length: 9 }, () => ({ dataUrl: TINY_PNG }));
  const chat4 = await req('POST', '/api/ai/chat', { json: { text: '测试', images: many }, cookie });
  check('图片最多收 6 张（9 张入参被裁剪）', (chat4.json.images || []).length === 6, `images=${(chat4.json.images || []).length}`);
  check('超出 6 张时点名多出来的 3 张（原来静默丢掉）',
    (chat4.json.warnings || []).some((w) => /多出来的 3 张没有处理/.test(w)), (chat4.json.warnings || []).join(' | '));

  /* --- 打开「识别后自动入库」后，助手才直接入账 --- */
  const setAutoSave = async (on) => {
    const page = await req('GET', '/settings', { cookie });
    const val = (name) => (page.text.match(new RegExp(`name="${name}" value="([^"]*)"`)) || [])[1] || '';
    return req('POST', '/settings/ai', { cookie, form: {
      _csrf: csrfOf(page.text),
      'ai.base_url': val('ai.base_url'), 'ai.model': val('ai.model'), 'ai.api_key': '',
      ...(on ? { 'ai.auto_save': '1' } : {}),
    } });
  };
  check('打开自动入库开关', (await setAutoSave(true)).status === 302);
  const chat5 = await req('POST', '/api/ai/chat', { json: { text: '早餐 12 元' }, cookie });
  // 规则引擎认不出付款账户 → 账户是暂填的，自动入库必须跳过：不能把钱静默记到第一个账户上
  check('开启后认不出账户的条目不入库并说明原因',
    chat5.json.created === 0 && chat5.json.auto_saved === true
    && (chat5.json.warnings || []).some((w) => /没认出付款账户/.test(w)),
    `created=${chat5.json.created} warnings=${(chat5.json.warnings || []).join(' | ')}`);
  check('关闭自动入库开关', (await setAutoSave(false)).status === 302);
  const chat6 = await req('POST', '/api/ai/chat', { json: { text: '晚餐 66 元' }, cookie });
  check('关闭后回到先确认', chat6.json.created === 0 && chat6.json.needs_confirm === true, `created=${chat6.json.created}`);

  /* --- 批量入库：3 笔里 1 笔日期非法 → 只跳过该笔，余额按成功的 2 笔重算 --- */
  const accId = Number((chat.json.items || []).find((it) => it.account_id)?.account_id) || null;
  check('取到可用于入账的账户', !!accId, String(accId));
  const balanceBefore = readBalanceCents(accId);
  const batch = await req('POST', '/api/ai/confirm', { cookie, json: {
    source: 'ai_chat',
    items: [
      { type: 'expense', amount_cents: 1000, account_id: accId, txn_date: localToday(), merchant: '批量A', note: '批量A' },
      { type: 'expense', amount_cents: 2000, account_id: accId, txn_date: '2026-13-45', merchant: '批量B', note: '批量B' },
      { type: 'expense', amount_cents: 3000, account_id: accId, txn_date: localToday(), merchant: '批量C', note: '批量C' },
    ],
  } });
  check('3 笔里 2 笔入库', batch.status === 200 && batch.json.created === 2 && (batch.json.ids || []).length === 2,
    `HTTP ${batch.status} created=${batch.json && batch.json.created}`);
  check('非法日期的那笔失败且提示含「日期」',
    (batch.json.errors || []).length === 1 && /日期/.test(batch.json.errors[0]), JSON.stringify(batch.json.errors));
  // 页面据此把已入库的草稿摘掉、只留失败的让用户改了重试；部分失败时不能给跳转地址
  check('失败项下标与请求顺序对应且不跳转',
    JSON.stringify(batch.json.failed_indexes) === '[1]' && batch.json.redirect === null,
    JSON.stringify({ idx: batch.json.failed_indexes, redirect: batch.json.redirect }));
  const balanceAfter = readBalanceCents(accId);
  check('账户余额只扣成功入库的 2 笔（10.00 + 30.00 = 40.00）', balanceAfter === balanceBefore - 4000,
    `${balanceBefore} → ${balanceAfter}（期望 ${balanceBefore - 4000}）`);

  /* --- 转账草稿在自动入库分支也要带转入账户：缺了内核 assertAccounts 直接拒整笔，用户只看到「失败 N 笔」 --- */
  check('再次打开自动入库开关', (await setAutoSave(true)).status === 302);
  const transferChat = await req('POST', '/api/ai/chat', { json: { text: '支付宝转账到微信钱包 500 元' }, cookie });
  check('转账自动入库带上了转入账户',
    transferChat.json.created === 1 && (transferChat.json.errors || []).length === 0,
    `created=${transferChat.json.created} errors=${JSON.stringify(transferChat.json.errors || [])}`);
  // 前端超时（2×服务端超时 + 15 秒）后用户重发同一句：第一次其实已经入库了，重发必须原样回放而不是再记一遍
  const transferChat2 = await req('POST', '/api/ai/chat', { json: { text: '支付宝转账到微信钱包 500 元' }, cookie });
  check('自动入库的防重：30 秒内同样内容重发不重复记账（原样回放上次结果）',
    transferChat2.json.duplicate === true
    && JSON.stringify(transferChat2.json.ids) === JSON.stringify(transferChat.json.ids)
    && (transferChat2.json.warnings || []).some((w) => /没有重复记账/.test(w)),
    `duplicate=${transferChat2.json.duplicate} ids=${JSON.stringify(transferChat2.json.ids)}`);
  check('再次关闭自动入库开关', (await setAutoSave(false)).status === 302);

  /* --- 规则引擎：收支方向、金额与日期口语（不配模型时走的就是它，方向错了余额和报表一起错）--- */
  const parseText = async (text) => (await req('POST', '/api/ai/chat', { json: { text }, cookie })).json || {};
  const firstOf = async (text) => ((await parseText(text)).items || [])[0] || {};
  const today0 = localToday();
  const daysAgo = (n) => {
    const d = new Date(`${today0}T00:00:00`);
    d.setDate(d.getDate() - n);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  // [语句, 期望类型, 期望金额（分）, 期望币种]
  for (const [text, type, cents, currency] of [
    ['买基金 1000 元', 'expense', 100000],            // 花钱语境里的「基金」不再判成基金收益
    ['还房贷利息 800 元', 'expense', 80000],         // 利息支出
    ['Netflix 订阅 20 USD', 'expense', 2000, 'USD'], // ETF 不再误命中 Netflix；外币带上币种
    ['退货邮费 12 元', 'expense', 1200],
    ['工资卡年费 10 元', 'expense', 1000],
    ['收房租 3500 元', 'income', 350000],
    ['收红包 100 元', 'income', 10000],
    ['12月工资 2000', 'income', 200000],             // 像年份的金额不再被丢掉，日期里的数字不当金额
    ['买纸巾 12块5', 'expense', 1250],
    ['停车费 5毛', 'expense', 50],
  ]) {
    const it = await firstOf(text);
    check(`规则引擎「${text}」→ ${type} ${cents / 100}`, it.type === type && Number(it.amount_cents) === cents && it.currency === (currency || 'CNY'),
      `${it.type} ${it.amount_cents} ${it.currency}`);
  }
  // 2026-12 扩充的分类与规则：原来这些词要么落错类（地铁→公交、尿不湿→奶粉、车险→交通/车险），
  // 要么根本没有规则（养老金、稿费、产检）
  for (const [text, cat] of [
    ['地铁 4 元', '地铁'],
    ['买尿不湿 89 元', '尿不湿'],
    ['车险 3200 元', '保险/车险'],
    ['养老金到账 3200 元', '养老金'],
    ['稿费 800 元', '稿费稿酬'],
    ['产检 260 元', '产检'],
    ['交社保 1200 元', '社保'],
  ]) {
    const it = await firstOf(text);
    check(`规则引擎「${text}」→ ${cat}`, it.category_name === cat, String(it.category_name));
  }
  const salaryText = await parseText('工资 12,000 元');
  check('千分位逗号不把一笔切成两笔', salaryText.items?.length === 1 && Number(salaryText.items[0].amount_cents) === 1200000,
    `${salaryText.items?.length} 笔`);
  const fxText = await parseText('Netflix 订阅 20 USD');
  check('识别到外币时有提醒', (fxText.warnings || []).some((w) => w.includes('外币')), JSON.stringify(fxText.warnings));
  const cashText = await parseText('微信提现到银行卡 500 元');
  check('提现 / 还款 / 借贷类语句有提醒', (cashText.warnings || []).some((w) => w.includes('账户之间')), JSON.stringify(cashText.warnings));
  const lastFri = await firstOf('上周五晚饭 66 元');
  const sinceMonday = (new Date(`${today0}T00:00:00`).getDay() + 6) % 7;
  check('「上周五」解析为上周五的日期', lastFri.txn_date === daysAgo(sinceMonday + 3) && new Date(`${lastFri.txn_date}T00:00:00`).getDay() === 5, lastFri.txn_date);
  const ago3 = await firstOf('3天前打车 30 元');
  check('「3 天前」解析为三天前', ago3.txn_date === daysAgo(3), ago3.txn_date);
  // 单笔快速记账会跳到「记一笔」并带上币种：那一页必须认这个参数（否则 20 USD 被静默记成 20 元本位币）
  const newForm = await req('GET', '/transactions/new?type=expense&amount=20.00&currency=USD', { cookie });
  check('记一笔页按 currency 参数预选币种', newForm.status === 200 && /<option value="USD" selected/.test(newForm.text), `HTTP ${newForm.status}`);

  /* --- 草稿的收支类型与分类 kind 必须一致（模型给支出、文字是退款 / 报销时按收入归类）--- */
  const { normalizeItem } = require('../src/lib/ai');
  const ro = new DatabaseSync(path.join(DATA_DIR, 'homeledger.db'), { readOnly: true });
  try {
    const ledgerId = Number(ro.prepare('SELECT ledger_id FROM ledger_members ORDER BY id LIMIT 1').get().ledger_id);
    const kindOf = (id) => (id ? ro.prepare('SELECT kind FROM categories WHERE id = ?').get(id)?.kind : null);
    // 种子只在空库跑一次：存量库靠启动时的 syncSystemCategories 把新增的内置分类补进去
    const missingNew = ['养老照护', '孕产', '社会保障', '副业收入']
      .filter((n) => !ro.prepare('SELECT id FROM categories WHERE is_system = 1 AND name = ?').get(n));
    check('新增内置分类已补进存量库', missingNew.length === 0, missingNew.join('、') || '齐全');
    const refund = normalizeItem({ type: 'expense', amount: 20, merchant: '滴滴出行', note: '退款', category_name: '退款' }, ledgerId);
    check('模型给支出、文字是「退款」→ 草稿按收入归类，分类也是收入类',
      refund.type === 'income' && refund.type_adjusted === true && kindOf(refund.category_id) === 'income',
      JSON.stringify({ type: refund.type, cat: refund.category_id, kind: kindOf(refund.category_id) }));
    const expense = normalizeItem({ type: 'expense', amount: 35, merchant: '星巴克', note: '咖啡', category_name: '餐饮' }, ledgerId);
    check('普通支出不受影响', expense.type === 'expense' && expense.type_adjusted === false && kindOf(expense.category_id) === 'expense',
      JSON.stringify({ type: expense.type, cat: expense.category_id, kind: kindOf(expense.category_id) }));
    const transfer = normalizeItem({ type: 'transfer', amount: 100, merchant: '转账', note: '还款' }, ledgerId);
    check('转账不受影响（不套关键词分类）', transfer.type === 'transfer' && transfer.category_id === null && transfer.type_adjusted === false);
    // 多图都要标识别状态：原来只更新第一张，其余的永远停在 pending
    const imgStatus = (chat4.json.images || []).map((i) => ro.prepare('SELECT ai_status FROM attachments WHERE id = ?').get(Number(i.id))?.ai_status);
    check('多图每张都标了识别状态', imgStatus.length === 6 && imgStatus.every((s) => s === 'rule'), JSON.stringify(imgStatus));
  } finally {
    ro.close();
  }

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
