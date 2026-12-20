'use strict';
/**
 * 本地流式语音识别（自建 sherpa-onnx 服务）的会话桥接。
 *
 * 浏览器每 250ms POST 一段 16kHz float32 采样过来，这里转成二进制帧喂给流式服务，
 * 再把服务回的最新文本返回给浏览器——边说边出字，音频不出 NAS。
 *
 * 服务端协议（sherpa-onnx 的 streaming_server.py）：
 *   客户端 → 服务：float32 二进制分片，或文本 "Done"（说完了）
 *   服务 → 客户端：{"text":"…","segment":N}，段内文本持续刷新，segment 在端点处分段
 *
 * 服务只监听内网（容器名互访），不对公网暴露；这里只做转发与会话管理。
 */
const { randomUUID } = require('node:crypto');
const { getSetting } = require('../db');

const MAX_SESSIONS = 20;           // 全局同时在线的会话上限
const MAX_PER_USER = 2;           // 单用户上限：一个人同时说两句没意义，多半是上次没关干净
const SESSION_TTL_MS = 90 * 1000; // 超过这么久没新分片就回收（浏览器崩了、页面关了都不会泄漏）
const CONNECT_TIMEOUT_MS = 5000;
const PUSH_WAIT_MS = 80;          // 送完一段后等服务把这一段解码出来的上限（前端每 250ms 送一段，不等返回）
const FINISH_WAIT_MS = 1500;      // 说完后等服务把最后一段吐完的上限

function getConfig() {
  return {
    enabled: String(getSetting('ai.asr_stream_enabled', 'false')) === 'true',
    url: String(getSetting('ai.asr_stream_url', '') || '').trim(),
    // 最终文本用哪个识别：local（默认，本地流式结果，音频不出 NAS、零调用费）| model（整段上传给模型服务）
    finalSource: String(getSetting('ai.asr_final_source', 'local')) === 'model' ? 'model' : 'local',
  };
}

/** 能不能用：开关开着 + 地址是 ws:// 或 wss:// */
function isReady(cfg = getConfig()) {
  return !!(cfg.enabled && /^wss?:\/\/\S+$/i.test(cfg.url));
}

/** 会话表：id → { userId, ws, segments[], text, createdAt, lastAt, ready, closed } */
const sessions = new Map();

function closeSession(id, why) {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  s.closed = true;
  s.why = why;
  try { s.ws.close(); } catch (e) { /* 已经关了 */ }
}

/** 定期回收没动静的会话；不 unref 的话会一直挂着这个定时器 */
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (now - s.lastAt > SESSION_TTL_MS) closeSession(id, 'timeout');
  }
}, 30 * 1000).unref?.();

function owned(id, userId) {
  const s = sessions.get(id);
  if (!s || s.closed) throw new Error('流式会话已结束');
  if (s.userId !== userId) throw new Error('流式会话不属于当前用户');
  return s;
}

/**
 * 开一个会话：连上服务再返回，连接失败直接抛错（调用方据此退回「累积上传」）。
 * @param {{userId:number}} o
 * @returns {Promise<string>} 会话 id
 */
async function start({ userId }) {
  const cfg = getConfig();
  if (!isReady(cfg)) throw new Error('本地流式识别没启用：到「设置 → AI 记账」里打开并填好服务地址');
  if (sessions.size >= MAX_SESSIONS) throw new Error('流式识别服务忙，请稍后再试');

  // 同一个用户已有会话：先回收最老的那个（上次录音没正常结束）
  const mine = [...sessions.values()].filter((s) => s.userId === userId);
  if (mine.length >= MAX_PER_USER) closeSession(mine[0].id, 'replaced');

  const ws = new WebSocket(cfg.url);
  const s = {
    id: randomUUID(), userId, ws,
    segments: [], text: '', msgs: 0,
    createdAt: Date.now(), lastAt: Date.now(),
    ready: false, closed: false, why: '',
  };
  sessions.set(s.id, s);

  ws.addEventListener('message', (ev) => {
    try {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      s.segments[Number(msg.segment) || 0] = String(msg.text || '');
      s.text = s.segments.join('');
      s.msgs += 1;
      s.lastAt = Date.now();
    } catch (e) { /* 不是 JSON 的帧不管 */ }
  });
  ws.addEventListener('close', () => { s.closed = true; sessions.delete(s.id); });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('连接流式识别服务超时')), CONNECT_TIMEOUT_MS);
    ws.addEventListener('open', () => { clearTimeout(timer); s.ready = true; resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('连不上流式识别服务')); }, { once: true });
  }).catch((e) => {
    closeSession(s.id, 'connect-failed'); // 连不上就别占着会话名额
    throw e;
  });
  return s.id;
}

/**
 * 转发一段音频分片，返回服务目前识别出的文本。
 * 送完会等一小会儿，让返回的文本包含这一段（否则响应里是上一段的文本，白白落后 250ms）。
 * @param {string} id 会话 id
 * @param {number} userId 调用者，必须是会话所有者
 * @param {Buffer} buf 16kHz float32 小端字节
 * @returns {Promise<string>} 当前文本（服务还没吐出内容时是空串）
 */
async function push(id, userId, buf) {
  const s = owned(id, userId);
  if (!s.ready) throw new Error('流式会话还没连上服务');
  s.lastAt = Date.now();
  const before = s.msgs;
  s.ws.send(buf);
  const deadline = Date.now() + PUSH_WAIT_MS;
  while (s.msgs === before && !s.closed && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  return s.text;
}

/**
 * 说完了：告诉服务结束，等它把最后一段吐完再返回。
 * @returns {Promise<string>} 最终文本（服务没回内容时是空串）
 */
async function finish(id, userId) {
  const s = owned(id, userId);
  s.lastAt = Date.now();
  try { s.ws.send('Done'); } catch (e) { /* 服务已经断了 */ }
  // 服务收到 Done 会把最后一段解码完再关连接；等它关，或者到点就走，不拖住请求
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, FINISH_WAIT_MS);
    s.ws.addEventListener('close', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
  const text = s.text;
  closeSession(id, 'finish');
  return text;
}

/** 上滑取消：直接断开，不等服务回内容。会话已经没了算成功（取消要幂等，前端可能重发） */
function cancel(id, userId) {
  const s = sessions.get(id);
  if (!s) return;
  if (s.userId !== userId) throw new Error('流式会话不属于当前用户');
  closeSession(id, 'cancel');
}

module.exports = { getConfig, isReady, start, push, finish, cancel, MAX_SESSIONS, MAX_PER_USER };
