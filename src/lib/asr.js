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

function errorText(status, raw) {
  let msg = '';
  try { msg = (JSON.parse(raw) || {}).error?.message || ''; } catch { /* 不是 JSON 就只给状态码 */ }
  const known = {
    401: 'API Key 无效或已过期（设置 → AI 记账）',
    402: '模型账户余额不足',
    413: '录音太大（上限 50MB）',
    422: '这段音频无法识别（可能包含敏感内容）',
    429: '触发模型限流，请稍后再试',
  }[status];
  return known ? `${known}${msg ? '：' + msg : ''}` : `语音识别服务返回 ${status}${msg ? '：' + msg : ''}`;
}

/**
 * @param {{dataUrl:string, language?:string}} o language 走请求头（zh / en …），留空为混合语言识别
 * @returns {Promise<string>} 识别出的文本（没人说话时是空串）
 */
async function transcribe({ dataUrl, language = 'zh' }) {
  const cfg = getAsrConfig();
  if (!cfg.enabled) throw new Error('语音识别没启用：到「设置 → AI 记账」里打开「语音转文字」');
  if (!cfg.url || !cfg.apiKey) throw new Error('还没配置模型接口或 API Key：到「设置 → AI 记账」填好再做语音识别');
  if (!ai.isHeaderSafe(cfg.apiKey)) throw new Error('API Key 含有非法字符（复制时可能带入了全角符号），请重新粘贴');
  const { mime, ext, buf } = parseAudio(dataUrl);

  const form = new FormData();
  form.append('model', cfg.model);
  form.append('response_format', 'json');
  form.append('file', new Blob([buf], { type: mime }), `speech.${ext}`);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  try {
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        ...(language ? { language } : {}),
      },
      body: form,
      signal: ctrl.signal,
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(errorText(res.status, raw));
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error('语音识别服务返回的内容无法解析'); }
    return String((data && data.text) || '').trim();
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error(`语音识别超时（${Math.round(cfg.timeoutMs / 1000)} 秒）`, { cause: e });
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { getAsrConfig, isReady, transcribe, parseAudio, MIME_EXT, MAX_AUDIO_BYTES };
