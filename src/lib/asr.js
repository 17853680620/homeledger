'use strict';
/**
 * 语音转文字（ASR）：把录音交给已配置的模型服务。
 *
 * MiniMax 的 /speech_to_text 是 multipart 接口（model=asr-1.0 + file），鉴权与聊天用同一个 Bearer Key，
 * 所以这里直接复用 ai.base_url / ai.api_key，不新增凭据。
 * 2026-12-19 在线上用真实 Key 验证过：1 秒静音 WAV → HTTP 200 {"text":"","duration":1}。
 *
 * 音频只在请求里传给模型服务，不落盘、不进日志；失败一律抛错（消息给调用方看）。
 */
const { getSetting } = require('../db');
const ai = require('./ai');

const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const DEFAULT_MODEL = 'asr-1.0';
/** 与前端 public/js/app.js 的 ASR_SILENCE_RMS 同值：整段平均音量低于它就当没说话（模型对着静音会「幻听」出字） */
const SILENCE_RMS = 0.008;
/** 平台字节序：类型化数组直接读采样只在 little-endian 上与 WAV 的小端一致 */
const IS_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
/** MiniMax 支持的容器：wav / aiff / flac / alac(m4a) / mp3 / aac / opus / ogg */
const MIME_EXT = {
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/aiff': 'aiff',
  'audio/flac': 'flac',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/aac': 'aac',
  'audio/opus': 'opus',
  'audio/ogg': 'ogg',
};

function getAsrConfig() {
  const cfg = ai.getAiConfig();
  const model = String(getSetting('ai.asr_model', DEFAULT_MODEL) || '').trim();
  return {
    enabled: String(getSetting('ai.asr_enabled', 'true')) === 'true',
    // 没配接口地址时不能拼出半截 URL（否则 fetch 会报「Failed to parse URL」，用户看不懂）
    url: cfg.baseUrl ? `${cfg.baseUrl}/speech_to_text` : '',
    apiKey: cfg.apiKey,
    model: model || DEFAULT_MODEL,
    // ai.asr_timeout_ms 没有界面入口、也不在默认值里：只是留一个手工改库的逃生口，缺省 60 秒
    timeoutMs: Math.min(120000, Math.max(5000, Number(getSetting('ai.asr_timeout_ms', '60000')) || 60000)),
  };
}

/** 能不能做语音转文字：开关开着 + 接口地址与 Key 都有 */
function isReady(cfg = getAsrConfig()) {
  return !!(cfg.enabled && cfg.url && cfg.apiKey);
}

/** 解析 dataURL → { mime, ext, buf }；格式不在支持列表里直接报错（服务端不猜） */
function parseAudio(dataUrl) {
  const m = String(dataUrl || '').match(/^data:(audio\/[^;,]+)[^,]*,(.+)$/s);
  if (!m) throw new Error('请上传音频（dataURL 形式）');
  const mime = m[1].toLowerCase();
  const ext = MIME_EXT[mime];
  if (!ext) throw new Error(`不支持的音频格式：${mime}（支持 wav / mp3 / m4a / aac / opus / ogg / flac）`);
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) throw new Error('录音是空的');
  if (buf.length > MAX_AUDIO_BYTES) throw new Error('录音太长（超过 10MB），请分句说');
  return { mime, ext, buf };
}

/**
 * 整段音频的 RMS（0~1）。只认未压缩的 PCM / IEEE float（网页端上传的就是这种 WAV）；
 * 解析不出来（不是 WAV、压缩格式、位深不支持）时返回 null = 判不了 —— 服务端没有解码器，
 * 不能拿压缩字节乱算一个数出来当音量。
 */
function wavRms(buf) {
  if (!buf || buf.length < 44) return null;
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') return null;
  let fmt = null;
  let dataStart = -1;
  let dataEnd = 0;
  for (let off = 12; off + 8 <= buf.length;) {
    const id = buf.toString('latin1', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ' && size >= 16 && body + 16 <= buf.length) {
      fmt = { format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), bits: buf.readUInt16LE(body + 14) };
    } else if (id === 'data' && dataStart < 0) {
      dataStart = body;
      dataEnd = Math.min(buf.length, body + size);
    }
    off = body + size + (size % 2); // 块按偶数字节对齐
  }
  if (!fmt || !fmt.channels || dataStart < 0) return null;
  const { format, bits } = fmt;
  const bps = bits / 8;
  if (!Number.isInteger(bps) || bps < 1) return null;
  const count = Math.floor((dataEnd - dataStart) / bps);
  if (count <= 0) return null;
  // 数据区对齐且平台是小端时直接当类型化数组读：10MB 的录音用 Buffer 逐个读要一秒多
  const aligned = IS_LE && (buf.byteOffset + dataStart) % bps === 0;
  let sum = 0;
  if (format === 1 && bits === 16 && aligned) {
    const a = new Int16Array(buf.buffer, buf.byteOffset + dataStart, count);
    for (let i = 0; i < count; i++) { const v = a[i] / 32768; sum += v * v; }
  } else if (format === 3 && bits === 32 && aligned) {
    const a = new Float32Array(buf.buffer, buf.byteOffset + dataStart, count);
    for (let i = 0; i < count; i++) { const v = a[i]; sum += v * v; }
  } else if (format === 1 && bits === 8) {
    for (let p = dataStart; p < dataStart + count; p++) { const v = (buf[p] - 128) / 128; sum += v * v; }
  } else if (format === 1 && bits === 16) {
    for (let p = dataStart; p + 2 <= dataEnd; p += 2) { const v = buf.readInt16LE(p) / 32768; sum += v * v; }
  } else if (format === 1 && bits === 24) {
    for (let p = dataStart; p + 3 <= dataEnd; p += 3) { const v = buf.readIntLE(p, 3) / 8388608; sum += v * v; }
  } else if (format === 1 && bits === 32) {
    for (let p = dataStart; p + 4 <= dataEnd; p += 4) { const v = buf.readInt32LE(p) / 2147483648; sum += v * v; }
  } else {
    return null;
  }
  return Math.sqrt(sum / count);
}

function errorText(status, raw) {
  // 上游原文只进日志：它可能带上游自己的内部信息 / URL / 提示，直接拼给用户看不懂也欠妥
  // （与 ai.js 的 modelError 同一口径）
  let upstream = '';
  try { upstream = String((JSON.parse(raw) || {}).error?.message || ''); } catch { /* 不是 JSON 就只有状态码 */ }
  if (upstream) console.error(`[asr] 上游 ${status}：${upstream.slice(0, 200)}`);
  const known = {
    401: 'API Key 无效或已过期（设置 → AI 记账）',
    402: '模型账户余额不足',
    413: '录音太大（上限 50MB）',
    422: '这段音频无法识别（可能包含敏感内容）',
    429: '触发模型限流，请稍后再试',
  }[status];
  return known || `语音识别服务返回 ${status}，请稍后重试`;
}

/**
 * @param {{dataUrl:string, language?:string}} o language 走请求头（zh / en …），留空为混合语言识别
 * @returns {Promise<string>} 识别出的文本（没人说话时是空串：服务端先按 RMS 判静音，命中的直接返回空串、不请求上游）
 */
async function transcribe({ dataUrl, language = 'zh', signal = null }) {
  const cfg = getAsrConfig();
  if (!cfg.enabled) throw new Error('语音识别没启用：到「设置 → AI 记账」里打开「语音转文字」');
  if (!cfg.url || !cfg.apiKey) throw new Error('还没配置模型接口或 API Key：到「设置 → AI 记账」填好再做语音识别');
  if (!ai.isHeaderSafe(cfg.apiKey)) throw new Error('API Key 含有非法字符（复制时可能带入了全角符号），请重新粘贴');
  const { mime, ext, buf } = parseAudio(dataUrl);
  // 静音不上传：前端有 isSilent，但 App / 脚本 / 被改过的前端绕得过它。模型对着近乎无声的音频会「幻听」出字，
  // 那些字会被当成用户真实输入填进输入框，开了自动入库就直接写进账本。判不了的格式（压缩音频）照常上传。
  const rms = wavRms(buf);
  if (rms !== null && rms < SILENCE_RMS) return '';

  const form = new FormData();
  form.append('model', cfg.model);
  form.append('response_format', 'json');
  form.append('file', new Blob([buf], { type: mime }), `speech.${ext}`);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  // 客户端断开（前端超时 abort / 用户切走）也要取消上游：没人要的请求不该继续占着 10MB 的 FormData
  // 与 aiInflight 的名额等满超时（/api/ai/chat 早就有 clientAbort，这里对齐）
  const merged = signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal;
  try {
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        ...(language ? { language } : {}),
      },
      body: form,
      signal: merged,
    });
    const raw = await res.text();
    if (!res.ok) {
      // 带机器可读的 code：限流 / 上游 5xx / 超时是可重试的，原来它们与「参数错了」一样回 400
      const err = new Error(errorText(res.status, raw));
      err.code = res.status === 429 ? 'asr_rate_limited' : (res.status >= 500 ? 'asr_upstream_error' : 'asr_rejected');
      err.status = res.status;
      throw err;
    }
    let data;
    try { data = JSON.parse(raw); } catch {
      const err = new Error('语音识别服务返回的内容无法解析');
      err.code = 'asr_upstream_error';
      throw err;
    }
    return String((data && data.text) || '').trim();
  } catch (e) {
    if (e && e.name === 'AbortError') {
      const clientGone = !!signal && signal.aborted;
      const err = new Error(clientGone ? '客户端已断开' : `语音识别超时（${Math.round(cfg.timeoutMs / 1000)} 秒）`, { cause: e });
      err.code = clientGone ? 'asr_client_gone' : 'asr_timeout';
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { getAsrConfig, isReady, transcribe, parseAudio, wavRms, MIME_EXT, MAX_AUDIO_BYTES, SILENCE_RMS };
