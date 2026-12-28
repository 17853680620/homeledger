'use strict';
/**
 * 全站唯一的日志出口：给每一行补上时间戳、级别与请求链路 ID。
 *
 * 为什么只包一层、不换日志库：单进程小服务，日志只有「人读」这一种消费方式（docker logs），
 * 全仓 60 多处 console.* 已经带着统一的事件前缀（[http] / [error] / [ai] / [notify] / [limit] …），
 * 这里只把缺的元信息补齐，不改任何调用点。容器日志驱动是 json-file 且默认不带时间戳，
 * 出了事只能靠 `docker logs -t` 反推「昨天上午 10 点」是哪一行 —— 时间戳必须由应用自己打。
 *
 * 链路 ID：入口中间件用 AsyncLocalStorage 存一次，请求内所有日志（含异步回调里的）自动带上 rid，
 * 用户报障时把响应头 X-Request-Id 给他，就能把这几行串起来。
 */
const { AsyncLocalStorage } = require('node:async_hooks');

const als = new AsyncLocalStorage();
let installed = false;

/** 当前请求的上下文（没有请求时是空对象） */
const context = () => als.getStore() || {};

/** 在请求上下文里跑一段逻辑（入口中间件用） */
function withRequest(ctx, fn) {
  return als.run(ctx, fn);
}

function fmt(a) {
  if (typeof a === 'string') return a;
  if (a instanceof Error) return a.stack || `${a.name}: ${a.message}`;
  try { return JSON.stringify(a); } catch { return String(a); }
}

/**
 * 拼一行日志（纯函数，导出供测试）：`<ISO 时间> <级别> [rid=…] <参数…>`
 * @param {string} level info / warn / error / debug
 * @param {Array} args 原来传给 console.* 的参数
 * @param {{rid?:string}} [ctx] 请求上下文，缺省取当前 AsyncLocalStorage 里的
 */
function formatLine(level, args, ctx = context()) {
  const head = [new Date().toISOString(), level];
  if (ctx && ctx.rid) head.push(`rid=${ctx.rid}`);
  return `${head.join(' ')} ${args.map(fmt).join(' ')}\n`;
}

function emit(level, stream, args) {
  stream.write(formatLine(level, args));
}

/**
 * 把 console.* 换成带时间戳 / 级别 / rid 的版本。必须在第一条日志之前调用（server.js 最顶部）。
 * 级别与流的对应与 Node 默认一致：log / info / debug → stdout，warn / error → stderr。
 */
function install() {
  if (installed) return;
  installed = true;
  const out = process.stdout;
  const err = process.stderr;
  // 写日志失败（管道被关掉，如 `docker logs | head`）绝不能把进程带走：吞掉流上的 error 事件
  out.on('error', () => { /* 日志写不出去不是致命错误 */ });
  err.on('error', () => { /* 同上 */ });
  console.log = (...a) => emit('info', out, a);
  console.info = (...a) => emit('info', out, a);
  console.debug = (...a) => emit('debug', out, a);
  console.warn = (...a) => emit('warn', err, a);
  console.error = (...a) => emit('error', err, a);
}

module.exports = { install, withRequest, context, formatLine };
