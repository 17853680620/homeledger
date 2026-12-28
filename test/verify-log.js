'use strict';
/**
 * 回归（纯单测，不需要服务）：日志出口
 *
 * 背景：全仓没有任何一行日志带时间戳（容器的 json-file 日志驱动默认也不加），也没有请求链路 ID，
 * 出了事只能靠 `docker logs -t` 反推「昨天上午 10 点」是哪一行；并发请求的日志行之间没有任何共同标识
 * 能串起来。src/lib/log.js 只做一件事：在最外层把缺的元信息补齐，不改任何调用点。
 */
const { check, summary } = require('./lib/harness');
const log = require('../src/lib/log');

const TITLE = '日志出口';

(async () => {
  /* ---------- ① 拼行：时间戳 + 级别 + 链路 ID ---------- */
  {
    const line = log.formatLine('info', ['[http] GET / 200 3ms uid=1']);
    check('每行都以 ISO 时间戳与级别开头',
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z info \[http\] GET \/ 200 3ms uid=1\n$/.test(line), JSON.stringify(line));
  }
  {
    const line = log.formatLine('warn', ['[limit] 429'], { rid: 'abc123' });
    check('有请求上下文时带上 rid', /^\S+ warn rid=abc123 \[limit\] 429\n$/.test(line), JSON.stringify(line));
  }
  {
    const line = log.formatLine('error', ['[error] 炸了'], {});
    check('没有请求上下文时不带 rid（也不留空的 rid=）', !/rid=/.test(line) && /\[error\] 炸了/.test(line), JSON.stringify(line));
  }
  {
    const line = log.formatLine('error', [new Error('炸了')]);
    check('Error 打成堆栈而不是 [object Object]', /Error: 炸了/.test(line) && /at /.test(line), JSON.stringify(line.slice(0, 80)));
  }
  {
    const line = log.formatLine('info', [{ a: 1, b: 'x' }]);
    check('对象参数打成 JSON', /"a":1/.test(line) && /"b":"x"/.test(line), JSON.stringify(line));
  }
  {
    // 循环引用不能把日志本身搞崩
    const o = { name: 'loop' };
    o.self = o;
    let line;
    try { line = log.formatLine('info', [o]); } catch (e) { line = 'THREW ' + e.message; }
    check('参数里有循环引用时退化成 String 而不是抛错', !/THREW/.test(line), JSON.stringify(line.slice(0, 60)));
  }

  /* ---------- ② 请求上下文：AsyncLocalStorage ---------- */
  {
    const inside = log.withRequest({ rid: 'r1' }, () => log.context().rid);
    const outside = log.context();
    check('withRequest 里拿得到 rid，之外是空对象', inside === 'r1' && Object.keys(outside).length === 0, JSON.stringify({ inside, outside }));
  }
  {
    // 异步回调里也要拿得到（访问日志是在 res 的 finish 事件里打的）
    const v = await log.withRequest({ rid: 'r2' }, () => Promise.resolve().then(() => log.context().rid));
    check('异步回调里拿到的还是同一个 rid', v === 'r2', String(v));
  }

  /* ---------- ③ install()：console.* 真的被换掉，且不重复装 ---------- */
  {
    const orig = {
      log: console.log, info: console.info, debug: console.debug, warn: console.warn, error: console.error,
    };
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    const captured = [];
    process.stdout.write = (s) => { captured.push(['out', String(s)]); return true; };
    process.stderr.write = (s) => { captured.push(['err', String(s)]); return true; };
    try {
      log.install();
      log.install(); // 第二次不该再包一层
      console.log('[http] GET / 200');
      console.warn('[limit] 429');
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
      Object.assign(console, orig);
    }
    const out = captured.filter((c) => c[0] === 'out').map((c) => c[1]).join('');
    const err = captured.filter((c) => c[0] === 'err').map((c) => c[1]).join('');
    check('console.log 走 stdout、console.warn 走 stderr，且都带时间戳与级别',
      /^\d{4}-\d{2}-\d{2}T[\d:.]+Z info \[http\] GET \/ 200\n$/.test(out)
      && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z warn \[limit\] 429\n$/.test(err),
      JSON.stringify({ out, err }));
    check('重复 install 不会把同一行打两遍', captured.filter((c) => /\[http\] GET \/ 200/.test(c[1])).length === 1, String(captured.length));
  }

  process.exitCode = summary(TITLE);
})();
