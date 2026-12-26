'use strict';
/**
 * 领域错误：带机器可读的 code。
 *
 * 以前是拿「给用户看的中文文案」当错误码用（`e.message === '账户不存在'`）——
 * 任何人给文案加个句号、换个说法（比如「预算不存在或已删除」），开放 API 的 404 就静默退化成
 * 400 invalid_request + retryable:false，智能体会判定「参数错了，重试没意义」而放弃；
 * 而这类文案天生会被改（它是给人看的）。
 *
 * 用法：领域层 `throw notFound('账户不存在')`，路由层按 `e.code` 映射 HTTP 状态。
 * 路由层目前仍保留文案比对作兜底 —— 万一有新增路径忘了带 code，不会退化。
 */

const CODES = Object.freeze({
  NOT_FOUND: 'NOT_FOUND',
  INVALID: 'INVALID',
  CONFLICT: 'CONFLICT',
});

/** @param {string} code @param {string} message 给用户看的文案，可以随便改 */
function withCode(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

const notFound = (message) => withCode(CODES.NOT_FOUND, message);
const invalid = (message) => withCode(CODES.INVALID, message);
const conflict = (message) => withCode(CODES.CONFLICT, message);

/** 是不是「不存在」类错误（优先看 code，没有 code 时调用方自己决定要不要再比文案） */
const isNotFound = (e) => !!e && e.code === CODES.NOT_FOUND;

module.exports = { CODES, withCode, notFound, invalid, conflict, isNotFound };
