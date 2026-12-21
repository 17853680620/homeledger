'use strict';
/**
 * 带超时的 JSON POST。失败抛错，错误消息里**不带地址**——webhook 地址可能带令牌，不能进日志或提示。
 */
async function postJson(url, body, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 不是 JSON 就只看状态码 */ }
    return { ok: res.ok, status: res.status, json };
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`, { cause: e });
    // fetch 的 message 不含 URL；带上 cause 的错误码方便排查（如 ECONNREFUSED / ENOTFOUND）
    throw new Error(`网络错误（${(e && e.cause && e.cause.code) || (e && e.name) || 'unknown'}）`, { cause: e });
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { postJson };
