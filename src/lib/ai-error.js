'use strict';
/**
 * AI 路由的兜底错误分类（/api/ai/chat、/api/ai/asr、/api/ai/asr/stream 共用）。
 *
 * 这三条路由原来一律 400 + e.message，问题是「服务端 / 上游出的问题」也被报成「参数错了」：
 *   · 领域错误（errors.js 的 INVALID / NOT_FOUND）与 AI 库自己抛的 `new Error(中文文案)`：
 *     是「参数或状态不对」→ 400 + 原文案（文案是给用户看的）
 *   · SQLite 故障：503 + 通用文案 —— 原文带表名 / 列名 / 约束名，不能给客户端
 *   · 其余（TypeError / ReferenceError 这类编程错误，fetch failed / ECONNREFUSED / ENOENT 这类系统与网络故障，
 *     AbortError）：按 400 回会让调用方当成「参数错了、别重试」，英文原文用户也看不懂
 *     → 502 + 通用文案，原文只进日志
 *   · 语音识别的上游错误带机器可读的 `asr_*` code：限流 429、超时 504、上游 5xx 502（都可重试）——
 *     原来它们全是 400 且响应体里没有 retryable，前端与脚本按状态码判断「参数错了、不重试」
 *
 * 判定只用错误的 name / code，不看文案 —— 文案是给人看的、会改，拿它当判据等于没有判据。
 */
const { CODES } = require('./errors');

/**
 * @param {unknown} e 捕获到的错误
 * @returns {{status:number, code:string, retryable:boolean, error:string, log:string|null}}
 *   status 是 HTTP 状态码，error 是给客户端的文案，log 非 null 时要把原始错误记进服务端日志
 */
function classifyAiError(e) {
  const message = (e && e.message) || '';
  if (e && e.code === 'ERR_SQLITE_ERROR') {
    return { status: 503, code: 'db_unavailable', retryable: true, error: '数据库暂时不可用，请稍后重试', log: '数据库故障' };
  }
  // 领域错误带 code（INVALID / NOT_FOUND），不能因为「有 code」就当成服务端故障
  const isDomain = !!e && (e.code === CODES.INVALID || e.code === CODES.NOT_FOUND);
  const asrCode = e && typeof e.code === 'string' && e.code.startsWith('asr_') ? e.code : null;
  if (asrCode) {
    if (asrCode === 'asr_rate_limited') {
      return { status: 429, code: asrCode, retryable: true, error: message || '触发模型限流，请稍后再试', log: null };
    }
    if (asrCode === 'asr_timeout') {
      return { status: 504, code: asrCode, retryable: true, error: message || '语音识别超时，请再说一次', log: null };
    }
    if (asrCode === 'asr_upstream_error') {
      return { status: 502, code: asrCode, retryable: true, error: message || '语音识别服务暂时不可用，请稍后重试', log: `上游返回 ${e.status || '5xx'}` };
    }
    // asr_rejected（4xx：Key 无效 / 余额不足 / 这段音频无法识别）与 asr_client_gone：重试没意义
    return { status: 400, code: asrCode, retryable: false, error: message || '语音识别失败', log: null };
  }
  if (e && !isDomain && ((e.name && e.name !== 'Error') || e.code)) {
    return {
      status: 502,
      code: 'ai_unavailable',
      retryable: true,
      error: 'AI 服务暂时不可用，请稍后重试',
      log: `未预期的错误（${e.name || '未知类型'}${e.code ? ` ${e.code}` : ''}）`,
    };
  }
  return {
    status: 400,
    code: isDomain && e.code === CODES.NOT_FOUND ? 'not_found' : 'invalid_request',
    retryable: false,
    error: message || '处理失败',
    log: null,
  };
}

/**
 * 按分类回响应。需要记日志的连同原始错误一起写进服务端日志（原始错误不进响应体）。
 * 响应体带 code 与 retryable：前端与脚本据此决定要不要重试（原来只有状态码与文案）。
 * @param {import('express').Response} res
 * @param {unknown} e 捕获到的错误
 * @param {string} tag 日志前缀，如 'ai/chat'
 */
function aiErrorResponse(res, e, tag) {
  const r = classifyAiError(e);
  if (r.log) console.error(`[${tag}] ${r.log}：`, e);
  return res.status(r.status).json({ ok: false, error: r.error, code: r.code, retryable: r.retryable });
}

module.exports = { classifyAiError, aiErrorResponse };
