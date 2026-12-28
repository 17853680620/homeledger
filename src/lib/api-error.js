'use strict';
/**
 * 开放 API（REST）与 MCP 共用的错误归类。
 * 同一个故障在两条入口必须给出同一套 code / status / retryable —— 原来两边各写一份，MCP 那份少了
 * 「内部错误」这一档：编程错误 / 第三方库抛错 / 系统错误（ENOSPC、EACCES…）在 REST 侧是
 * 500 + retryable + 通用文案，在 MCP 侧却成了 400 + retryable:false + 带服务器路径的原文。
 *
 * @param {unknown} e
 * @returns {{status:number, code:string, retryable:boolean, message:string, internal:boolean}}
 */
function classifyApiError(e) {
  // 数据库故障是瞬态的（外部进程持锁、磁盘 IO 抖动），不是参数错误：映射成 400 + retryable:false
  // 会让调用方判定「重试没意义」而放弃，而带幂等键重试本来是安全的。
  // 内核的校验错误同样没有 status，所以只能按错误来源区分（node:sqlite 的 code 固定是 ERR_SQLITE_ERROR）。
  // 不少 catch 会把数据库故障重新包成 400 invalid_request（apiErr 的 dbCause 挂着原始异常）：
  // 只看 e.code 的话这里认不出来，智能体照样当成「参数错了、别重试」而放弃
  const dbDown = !!e && (e.code === 'ERR_SQLITE_ERROR' || (e.dbCause && e.dbCause.code === 'ERR_SQLITE_ERROR'));
  // 系统错误码（ENOSPC / EACCES / EROFS / EMFILE / ERR_*）同样会被外层 catch 包成 400 invalid_request，
  // 而原文带着服务器绝对路径。只看外层 e.code 认不出来，所以 dbCause 也要看。
  const sysCode = (x) => !!x && typeof x.code === 'string' && /^(ERR_|E[A-Z]+$)/.test(x.code) && x.code !== 'ERR_SQLITE_ERROR';
  // 未知异常（编程错误 / 第三方库抛错 / 系统错误）不是「参数错了」：映射成 400 + retryable:false
  // 会让智能体判定「重试没意义」而放弃，瞬态故障被伪装成客户端错误，监控也看不到真实的 5xx。
  // 领域错误（errors.js 的 NOT_FOUND / INVALID）与带 e.status 的显式错误仍按原口径。
  const internal = !!e && !dbDown
    && (!e.status || sysCode(e.dbCause))
    && (e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError || e instanceof SyntaxError
      || sysCode(e) || sysCode(e.dbCause));
  const status = dbDown ? 503 : (internal ? 500 : ((e && e.status) || 400));
  return {
    status,
    code: dbDown ? 'db_unavailable' : (internal ? 'internal_error' : ((e && e.code) || (status === 404 ? 'not_found' : 'invalid_request'))),
    retryable: status === 429 || status >= 500,
    // 内部错误的原文只进日志：可能带路径与内部结构
    message: dbDown ? '数据库暂时不可用，请稍后重试' : (internal ? '服务器内部错误，请稍后重试' : ((e && e.message) || '请求失败')),
    internal,
  };
}

module.exports = { classifyApiError };
