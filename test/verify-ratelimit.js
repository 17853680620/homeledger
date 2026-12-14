'use strict';
/**
 * 限流器自检（纯模块级，不需要服务实例；run-all.js 仍会起一个实例，跑完即停）
 *
 * 覆盖：窗口内放行 / 超限拒绝 / 不同 key 互不影响 / 窗口过期重新放行 / 中间件 429
 */
const { hit, middleware } = require('../src/lib/ratelimit');

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}${detail ? '  — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}  — ${detail}`); }
  return !!ok;
}

(async () => {
  console.log('\n=== 限流器自检 ===\n');

  const key = `t-${Date.now()}`;
  check('窗口内前 3 次放行', hit(key, 3, 60000) && hit(key, 3, 60000) && hit(key, 3, 60000));
  check('第 4 次被拒', hit(key, 3, 60000) === false);
  check('其他 key 互不影响', hit(`${key}-b`, 3, 60000) === true);

  const shortKey = `t2-${Date.now()}`;
  check('短窗口内先放行', hit(shortKey, 1, 1) === true);
  await new Promise((r) => setTimeout(r, 5));
  check('窗口过期后重新放行', hit(shortKey, 1, 1) === true);

  /* 中间件：超限返回 429 且不 next */
  // 计数键必须固定：写成 `mw-${Date.now()}` 的话，两次调用只要落在不同毫秒就是两个桶，
  // 第二次会被放行——本地同一毫秒能过、CI 上跨毫秒就挂（流水线实测踩到过）
  const mw = middleware({ key: () => 'mw-test', max: 1, windowMs: 60000, message: '太频繁' });
  let status = 0;
  let payload = null;
  let nexted = false;
  const res = {
    status(code) { status = code; return this; },
    json(body) { payload = body; return this; },
  };
  const next = () => { nexted = true; };

  mw({}, res, next);
  check('未超限时放行', nexted === true && status === 0, `status=${status}`);
  nexted = false;
  mw({}, res, next);
  check('超限时返回 429 且不 next',
    nexted === false && status === 429 && !!payload && payload.ok === false && payload.error === '太频繁',
    `status=${status} payload=${JSON.stringify(payload)}`);

  console.log(`\n=== 限流器自检：${pass} 通过 / ${fail} 失败 ===`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('脚本异常：', e); process.exit(1); });
