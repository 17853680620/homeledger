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
});

/** @param {string} code @param {string} message 给用户看的文案，可以随便改 */
function withCode(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/**
 * 给错误补一个「出错的表单字段名」（多个用逗号分隔）。
 * 只加元数据、不改 code：开放 API 的错误分类与 HTTP 映射完全不变，网页表单据此把出错的输入框标给读屏。
 */
function withField(e, field) {
  if (e && typeof e === 'object' && field) e.field = String(field);
  return e;
}
/** 普通的字段级错误：与 throw new Error 同构（没有 code），只多一个 field */
const fieldError = (message, field) => withField(new Error(message), field);
/** 取出错误上的字段名（没有就空串） */
const fieldOf = (e) => (e && typeof e.field === 'string' ? e.field : '');

const notFound = (message, field) => withField(withCode(CODES.NOT_FOUND, message), field);
const invalid = (message, field) => withField(withCode(CODES.INVALID, message), field);

/** 是不是「不存在」类错误（优先看 code，没有 code 时调用方自己决定要不要再比文案） */
const isNotFound = (e) => !!e && e.code === CODES.NOT_FOUND;

module.exports = { CODES, withCode, withField, fieldError, fieldOf, notFound, invalid, isNotFound };
