'use strict';
/**
 * 出站地址闸门（SSRF 防护）的 HTTP 集成回归。
 *
 * 为什么需要它：verify-outbound.js 只测纯函数（直接 require src/lib/util 调 assertSafeOutboundUrl），
 * 不经过任何 HTTP 入口。某个入口里的 `await u.assertSafeOutboundUrl(...)` 被删掉或改坏，纯函数测试照样全绿，
 * 而那个入口就成了「管理员可用任意地址探测内网、并把响应回显出来」。
 *
 * 每个用例都断言「错误提示真的出现了」或「成功提示没出现」，不只是「值没被写进去」——
 * 否则字段名写错时请求根本没带上危险地址，断言会假绿。
 *
 * 跑法：由 run-all.js 起实例后执行（PORT / DATA_DIR 由它注入），与其它 HTTP 套件一致。
 */
const crypto = require('node:crypto');
const {
  requireAdminPassword, check, summary, makeClient, openDb, one,
} = require('./lib/harness');

const TITLE = '出站地址闸门（HTTP 集成）';
const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = requireAdminPassword();
const INVITE_CODE = process.env.REGISTER_INVITE_CODE || '';
// 云元数据 / 链路本地：闸门必须拦下的两类（不挡私网 —— Ollama / one-api / 自建 SMTP 都在局域网里）
const META = 'http://169.254.169.254/latest/meta-data/';
const META_WS = 'ws://169.254.169.254/';
const META_HOST = '169.254.169.254';

(async () => {
  console.log(`\n=== ${TITLE} ===\n`);
  const admin = makeClient();
  await admin.get('/login');
  const login = await admin.login(ADMIN_USER, ADMIN_PW);
  if (!check('管理员登录', login.status === 200 && login.text.includes('总览'), `HTTP ${login.status}`)) {
    process.exit(summary(TITLE));
  }
  const db = openDb();
  const setting = (k) => {
    const r = one(db, 'SELECT value AS v FROM settings WHERE key = ?', k);
    return r ? String(r.v) : null;
  };

  /* ------------------------------ /api/ai/test 与 /api/ai/models ------------------------------ */
  {
    const t = await admin.postJson('/api/ai/test', { base_url: META });
    check('/api/ai/test 拒绝云元数据地址（400 + invalid_request）',
      t.status === 400 && t.json && t.json.ok === false && t.json.code === 'invalid_request'
      && /接口地址不能用/.test(String(t.json.error || '')),
      `HTTP ${t.status} ${JSON.stringify(t.json).slice(0, 140)}`);
    const m = await admin.postJson('/api/ai/models', { base_url: META });
    check('/api/ai/models 拒绝云元数据地址（400 + invalid_request）',
      m.status === 400 && m.json && m.json.ok === false && m.json.code === 'invalid_request'
      && /不能用/.test(String(m.json.error || '')),
      `HTTP ${m.status} ${JSON.stringify(m.json).slice(0, 140)}`);
  }

  /* ------------------------------ /api/ai/test 不写库 ------------------------------ */
  {
    // 「测试」按钮的核心契约：只用页面上填的值试一次，不写库。存了一半的话，用户在保存前就丢了配置。
    const snap = () => ['ai.base_url', 'ai.model', 'ai.api_key', 'ai.enabled', 'ai.asr_stream_url'].map(setting).join('|');
    const before = snap();
    // 私网放行：连一个不存在的本地端口，请求会真的发出去并立刻失败（比等超时快）
    // Key 必须是纯 ASCII：含中文的话会在发请求前就被拦（400），那就测不到「试连后不写库」了
    const r = await admin.postJson('/api/ai/test', { base_url: 'http://127.0.0.1:1/', model: 'not-saved', api_key: 'sk-not-saved' });
    check('/api/ai/test 试连后不写库（设置项逐字节不变；连不上回 502 + upstream_unavailable）',
      r.status === 502 && snap() === before && r.json && r.json.ok === false && r.json.code === 'upstream_unavailable',
      `HTTP ${r.status} ${r.json ? JSON.stringify(r.json).slice(0, 100) : ''} / ${snap() === before ? '未变' : '变了'}`);
  }

  /* ------------------------------ /settings/ai ------------------------------ */
  {
    const before = { base: setting('ai.base_url'), model: setting('ai.model'), stream: setting('ai.asr_stream_url') };
    const r1 = await admin.post('/settings/ai', { 'ai.base_url': META, 'ai.model': '不该被存' });
    check('/settings/ai 拒绝云元数据接口地址（给出原因且一个字段都没落库）',
      r1.status === 200 && /接口地址不能用/.test(r1.text) && !/AI 配置已保存/.test(r1.text)
      && setting('ai.base_url') === before.base && setting('ai.model') === before.model,
      `HTTP ${r1.status} base=${setting('ai.base_url')} model=${setting('ai.model')}`);

    // 流式地址的校验原本排在接口地址 / Key / 模型那批写入之后：非法流式地址会把前面几项一起带进库
    const r2 = await admin.post('/settings/ai', {
      'ai.base_url': 'http://127.0.0.1:1/', 'ai.model': '不该被存', 'ai.asr_stream_url': META_WS,
    });
    check('/settings/ai 拒绝 ws:// 云元数据流式地址（给出原因且前面的字段一个都没落库）',
      r2.status === 200 && /流式识别地址不能用/.test(r2.text) && !/AI 配置已保存/.test(r2.text)
      && setting('ai.base_url') === before.base && setting('ai.model') === before.model
      && setting('ai.asr_stream_url') === before.stream,
      `HTTP ${r2.status} base=${setting('ai.base_url')} model=${setting('ai.model')} stream=${setting('ai.asr_stream_url')}`);
  }

  /* ------------------------------ /settings/notify ------------------------------ */
  {
    const before = { hook: setting('notify.webhook.url'), host: setting('notify.email.host') };
    const r1 = await admin.post('/settings/notify', { 'notify.webhook.url': META });
    check('/settings/notify 拒绝云元数据 webhook（设置未变）',
      r1.status === 200 && setting('notify.webhook.url') === before.hook && !/通知设置已保存/.test(r1.text),
      `HTTP ${r1.status} hook=${setting('notify.webhook.url')}`);
    const r2 = await admin.post('/settings/notify', { 'notify.email.host': META_HOST });
    check('/settings/notify 拒绝云元数据 SMTP 主机（设置未变）',
      r2.status === 200 && setting('notify.email.host') === before.host && !/通知设置已保存/.test(r2.text),
      `HTTP ${r2.status} host=${setting('notify.email.host')}`);
  }

  /* ------------------------------ 非管理员 ------------------------------ */
  {
    const bobName = 'bob_' + crypto.randomBytes(4).toString('hex');
    const bobPw = crypto.randomBytes(12).toString('base64url');
    const bob = makeClient();
    await bob.get('/register');
    const reg = await bob.post('/register', {
      username: bobName, display_name: '小李', password: bobPw, password2: bobPw, invite_code: INVITE_CODE,
    });
    if (!check('（前置）自助注册第二个用户', reg.status === 200 && reg.text.includes('总览'), `HTTP ${reg.status}`)) {
      db.close();
      process.exit(summary(TITLE));
    }
    const t = await bob.postJson('/api/ai/test', { base_url: META });
    check('非管理员不能调用 /api/ai/test', t.status === 403, `HTTP ${t.status}`);
  }

  db.close();
  process.exit(summary(TITLE));
})().catch((e) => { console.error('脚本异常：', e); process.exit(1); });
