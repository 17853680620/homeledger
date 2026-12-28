'use strict';
/**
 * 回归：AI 模型调用的重试 / 熔断 / 并发上限（src/lib/ai.js 的 callModel）
 *
 * 需先在 8099 起隔离实例（run-all.js 会起）：
 *   PORT=8099 HOST=127.0.0.1 DATA_DIR=<repo>/data-verify-breaker ALLOW_REGISTER=true node server.js
 *
 * 覆盖：
 *   ① 确定性错误（400）不重试、不计入熔断 —— 一个用户的坏输入不该让全员停 60 秒（1.4.1 修的就是这条）
 *   ② 瞬态错误（5xx）退避后重试 1 次；连续 5 次失败进入冷却，冷却期内不再打上游
 *   ③ 同时在途超过 8 个请求时快速失败（不排队硬等）
 *
 * 桩网关自己起（随机端口），用 mode 决定 /v1/chat/completions 回什么，并数被打了多少次。
 * 顺序有讲究：并发 → 确定性错误 → 熔断（熔断一开就是 60 秒，会把后面的场景全挡住）。
 */
const http = require('node:http');
const { requireAdminPassword, check, summary, makeClient } = require('./lib/harness');

const TITLE = 'AI 重试 / 熔断 / 并发上限';
const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = requireAdminPassword();
const STUB_KEY = 'stub-key-breaker';

let mode = 'ok';
let hits = 0;
const stub = http.createServer((req, res) => {
  const json = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (!(req.url || '').includes('/chat/completions')) return json(404, { error: { message: 'not found' } });
  hits += 1;
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    if (mode === '400') return json(400, { error: { message: '请求体不合法' } });
    if (mode === '500') return json(500, { error: { message: '上游炸了' } });
    const ok = () => json(200, {
      choices: [{
        message: {
          content: JSON.stringify({
            items: [{ type: 'expense', amount_cents: 3580, merchant: '面馆', category_name: '餐饮', txn_date: '2026-09-16' }],
          }),
        },
      }],
    });
    // 慢响应：让并发请求真的同时在途（in-flight 计数才有意义）
    if (mode === 'slow') return setTimeout(ok, 900);
    ok();
  });
});

(async () => {
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const stubBase = `http://127.0.0.1:${stub.address().port}/v1`;
  console.log(`\n=== ${TITLE}（HTTP 端到端）===\n`);

  const c = makeClient();
  await c.get('/login');
  const loginRes = await c.req('POST', '/login', {
    form: { _csrf: c.csrf, username: ADMIN_USER, password: ADMIN_PW }, noFollow: true,
  });
  check('管理员登录', loginRes.status === 302, `HTTP ${loginRes.status}`);
  if (loginRes.status !== 302) process.exit(summary(TITLE));

  await c.get('/settings');
  const saveAi = await c.post('/settings/ai', {
    'ai.enabled': '1', 'ai.vision': '0',
    'ai.base_url': stubBase, 'ai.model': 'stub-breaker', 'ai.api_key': STUB_KEY, 'ai.timeout_ms': '5000',
  }, { noFollow: true });
  check('保存 AI 配置（指向桩网关）', saveAi.status === 302, `HTTP ${saveAi.status}`);

  const chat = (text) => c.postJson('/api/ai/chat', { text });
  const warnOf = (r) => (r.json && Array.isArray(r.json.warnings) ? r.json.warnings.join('；') : '');

  /* ---------- ① 并发上限：12 个同时在途，桩慢 900ms → 多出来的该被「繁忙」挡掉 ---------- */
  mode = 'slow';
  hits = 0;
  const burst = await Promise.all(Array.from({ length: 12 }, (_, i) => chat(`并发测试 ${i} 35 元`)));
  const busy = burst.filter((r) => warnOf(r).includes('繁忙')).length;
  const okCount = burst.filter((r) => r.json && r.json.engine === 'llm').length;
  // 路由上的在途闸门是 aiInflight（2 个名额，比 lib/ai.js 的 MAX_CONCURRENT=8 更严：请求体那时已经读进内存，
  // 8 个 60MB 并发会把 1GB 的容器 OOM 掉）。所以 HTTP 侧永远到不了 lib/ai.js 那条 8 的守卫 ——
  // 断言要钉住真实生效的那道闸门（12 个并发 → 2 个进模型、10 个被挡），而不是「busy >= 1 && okCount <= 8」那种恒真条件。
  check('路由在途闸门（2 个名额）：12 个并发里 10 个被「繁忙」挡掉、只有 2 个进模型', busy === 10 && okCount === 2,
    `繁忙 ${busy} / 成功 ${okCount} / 桩被打 ${hits} 次`);
  check('被挡下的请求一次都没打上游，成功的那几个各打一次', hits === okCount && okCount >= 1,
    `成功 ${okCount}、桩 ${hits}`);

  /* ---------- ①-b 进程内：lib/ai.js 自己的 MAX_CONCURRENT（8）----------
     路由闸门（2）挡在它前面，HTTP 侧永远触发不到 —— 在套件进程里直接并发调 callModel 把它测掉。 */
  {
    const ai = require('../src/lib/ai');
    const cfg = ai.getAiConfig();
    const before = hits;
    const settled = await Promise.allSettled(
      Array.from({ length: 9 }, (_, i) => ai.callModel([{ role: 'user', content: `进程内并发 ${i}` }], cfg))
    );
    const okN = settled.filter((r) => r.status === 'fulfilled').length;
    const busyN = settled.filter((r) => r.status === 'rejected' && /繁忙/.test(String((r.reason && r.reason.message) || ''))).length;
    check('进程内：同时在途达到 MAX_CONCURRENT（8）时第 9 个直接快速失败（不打上游）',
      okN === 8 && busyN === 1 && hits - before === 8, `成功 ${okN} / 繁忙 ${busyN} / 桩被打 ${hits - before} 次`);
  }

  /* ---------- ② 确定性错误（400）不重试、不计入熔断 ---------- */
  mode = '400';
  hits = 0;
  for (let i = 0; i < 6; i++) await chat(`坏输入 ${i} 35 元`);
  check('400 不重试（6 次请求只打 6 次上游）', hits === 6, `桩 ${hits} 次`);
  mode = 'ok';
  const afterBad = await chat('午饭 35 元');
  check('连续 6 次 400 之后熔断仍没开（下一个正常请求照样打到上游）',
    !!afterBad.json && afterBad.json.engine === 'llm',
    `engine=${afterBad.json && afterBad.json.engine} ${warnOf(afterBad)}`);

  /* ---------- ③ 瞬态错误重试 1 次；连续 5 次失败进入冷却 ---------- */
  mode = '500';
  hits = 0;
  const firstFail = await chat('晚饭 35 元');
  check('500 退避后重试 1 次（打 2 次上游）并如实标注「已降级」',
    hits === 2 && warnOf(firstFail).includes('已自动重试 1 次') && warnOf(firstFail).includes('已降级'),
    `桩 ${hits} 次；${warnOf(firstFail)}`);
  for (let i = 0; i < 4; i++) await chat(`再失败 ${i} 35 元`);
  check('连续 5 次失败累计打了 10 次上游', hits === 10, `桩 ${hits} 次`);
  const cooled = await chat('冷却期内的请求 35 元');
  check('冷却期内直接短路（不再打上游）并说明是熔断',
    hits === 10 && warnOf(cooled).includes('模型服务连续失败'),
    `桩 ${hits} 次；${warnOf(cooled)}`);

  stub.close();
  process.exit(summary(TITLE));
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
