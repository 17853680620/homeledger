'use strict';
/**
 * 回归（HTTP 端到端）：语音转文字（POST /api/ai/asr → 模型服务的 /speech_to_text）
 *
 * 需先在 8099 起隔离实例（run-all.js 会自动做）：
 *   PORT=8099 HOST=127.0.0.1 DATA_DIR=<repo>/data-verify ADMIN_USER=admin ADMIN_PASSWORD=*** node server.js
 *
 * 覆盖：
 *   · 未登录被重定向
 *   · 配置缺失（没接口地址 / 没 Key / 开关关掉）→ 400 且说清去哪配
 *   · 请求校验：不是音频 dataURL、格式不支持、空音频 → 400
 *   · 正常链路：multipart 里的 model / response_format / file（字节与上传一致）、
 *     Authorization 与 language 请求头都对；返回的文本原样给调用方
 *   · 服务端错误映射：401 / 402 → 400（配置或账户问题，不可重试）；429 限流 → 429、上游 5xx → 502（都可重试）；
 *     响应带 code 与 retryable；文案是中文，且不带 Key
 *   · 静音检测：整段几乎无声 → 返回空文本且不请求上游
 *   · 设置页能保存语音转文字的开关与模型名
 */
const http = require('node:http');
const {
  requireAdminPassword, check, summary, makeClient, openDb, one,
} = require('./lib/harness');

const TITLE = '语音转文字（/api/ai/asr）';
const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = requireAdminPassword();

/**
 * 一个最小但合法的 WAV（16kHz 单声道 16bit，0.1 秒），返回 dataURL 与原始字节。
 * 默认带一段幅度 0.3 的正弦（RMS≈0.21）：服务端会先做静音检测，整段几乎无声的音频会被直接判
 * 「没听清」不上传 —— 用纯静音当夹具的话，正常链路那条断言就测不到了。silent=true 才生成静音。
 */
function tinyWav({ silent = false } = {}) {
  const sr = 16000;
  const samples = sr / 10;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    const v = silent ? 0 : Math.sin(i / 20) * 0.3;
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return { bytes: buf, dataUrl: `data:audio/wav;base64,${buf.toString('base64')}` };
}

/** 桩：冒充模型服务的 /speech_to_text，把收到的请求记下来，按 mode 回响应 */
function startStubAsr() {
  const seen = [];
  let mode = 'ok';
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const ct = req.headers['content-type'] || '';
      const boundary = (ct.match(/boundary=(.+)$/) || [])[1] || '';
      const field = (name) => {
        const m = body.toString('latin1').match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r\\n]*)`));
        return m ? m[1] : null;
      };
      // 文件部分的字节：头部之后、下一个 boundary 之前
      let fileBytes = null;
      const head = body.indexOf('name="file"');
      if (head >= 0) {
        const start = body.indexOf('\r\n\r\n', head) + 4;
        const end = body.indexOf(Buffer.from(`\r\n--${boundary}`), start);
        fileBytes = body.slice(start, end > 0 ? end : body.length);
      }
      seen.push({
        url: req.url,
        auth: req.headers.authorization || '',
        language: req.headers.language || '',
        model: field('model'),
        responseFormat: field('response_format'),
        fileBytes,
      });
      const send = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (mode === 'ok') return send(200, { text: '午饭 35 元', duration: 1, trace_id: 'stub' });
      const err = (type, message, code) => send(code, { type: 'error', error: { type, message, http_code: String(code) }, request_id: 'stub' });
      if (mode === '401') return err('authorized_error', 'invalid api key', 401);
      if (mode === '402') return err('insufficient_balance_error', 'balance not enough', 402);
      if (mode === '429') return err('rate_limit_error', 'too many requests', 429);
      return err('server_error', 'internal error', 500);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port,
    seen,
    setMode: (m) => { mode = m; },
    close: () => new Promise((r) => server.close(r)),
  })));
}

(async () => {
  console.log(`\n=== ${TITLE}（HTTP 端到端）===\n`);
  const admin = makeClient();
  await admin.get('/login');
  const login = await admin.login(ADMIN_USER, ADMIN_PW);
  if (!check('管理员登录', login.status === 200 && login.text.includes('总览'), `HTTP ${login.status}`)) {
    process.exit(summary(TITLE));
  }
  const db = openDb();
  const setting = (k) => one(db, 'SELECT value AS v FROM settings WHERE key = ?', k)?.v;
  const stub = await startStubAsr();
  const wav = tinyWav();

  /* ------------------------------ 权限 ------------------------------ */
  // 先取登录页的 CSRF（不带 CSRF 会被守卫先拦成 403，测不到鉴权本身）
  const anon = makeClient();
  await anon.get('/login');
  const anonRes = await anon.post('/api/ai/asr', { audio: wav.dataUrl }, { noFollow: true });
  check('未登录调用被重定向到登录', anonRes.status === 302 && String(anonRes.location).includes('/login'), `HTTP ${anonRes.status}`);

  /* ------------------------------ 配置缺失 ------------------------------ */
  await admin.post('/settings/ai', {
    'ai.base_url': '', 'ai.model': '', 'ai.api_key': '', clear_api_key: '1',
    'ai.asr_enabled': '1', 'ai.asr_model': 'asr-1.0',
  });
  const noCfg = await admin.postJson('/api/ai/asr', { audio: wav.dataUrl });
  check('没配接口与 Key 时说清去哪配', noCfg.status === 400 && /设置 → AI 记账/.test(noCfg.json.error || ''), JSON.stringify(noCfg.json));

  /* ------------------------------ 正常链路 ------------------------------ */
  const saved = await admin.post('/settings/ai', {
    'ai.base_url': `http://127.0.0.1:${stub.port}/v1`, 'ai.model': 'stub-chat', 'ai.api_key': 'stub-key-123',
    'ai.enabled': '1', 'ai.asr_enabled': '1', 'ai.asr_model': 'asr-1.0',
  });
  check('保存 AI 与语音转文字配置', saved.status === 200 && setting('ai.asr_model') === 'asr-1.0' && setting('ai.asr_enabled') === 'true',
    `${setting('ai.asr_model')} / ${setting('ai.asr_enabled')}`);

  stub.seen.length = 0;
  const ok = await admin.postJson('/api/ai/asr', { audio: wav.dataUrl, language: 'zh' });
  const seen = stub.seen[0] || {};
  check('识别成功并原样返回文本', ok.status === 200 && ok.json.ok === true && ok.json.text === '午饭 35 元', JSON.stringify(ok.json));
  check('请求打到 /v1/speech_to_text', seen.url === '/v1/speech_to_text', seen.url);
  check('multipart 带对 model / response_format', seen.model === 'asr-1.0' && seen.responseFormat === 'json', `${seen.model} / ${seen.responseFormat}`);
  check('上传的音频字节与收到的一致', !!seen.fileBytes && Buffer.compare(seen.fileBytes, wav.bytes) === 0,
    seen.fileBytes ? `${seen.fileBytes.length} 字节` : '没收到文件');
  check('带 Bearer 鉴权与 language 请求头', seen.auth === 'Bearer stub-key-123' && seen.language === 'zh', `${seen.auth.slice(0, 12)}… / ${seen.language}`);

  /* ------------------------------ 静音检测 ------------------------------ */
  // 整段几乎无声：服务端直接判「没听清」返回空串，**不请求上游**（省一次调用，也不会让模型对着静音幻听出字）
  stub.seen.length = 0;
  const quiet = await admin.postJson('/api/ai/asr', { audio: tinyWav({ silent: true }).dataUrl, language: 'zh' });
  check('静音音频返回空文本且不请求上游',
    quiet.status === 200 && quiet.json.ok === true && quiet.json.text === '' && stub.seen.length === 0,
    `${JSON.stringify(quiet.json)} 上游请求数=${stub.seen.length}`);
  stub.seen.length = 0;

  /* ------------------------------ 请求校验 ------------------------------ */
  const notAudio = await admin.postJson('/api/ai/asr', { audio: 'data:text/plain;base64,aGk=' });
  check('不是音频 dataURL → 400', notAudio.status === 400 && /音频/.test(notAudio.json.error || ''), JSON.stringify(notAudio.json));
  const badMime = await admin.postJson('/api/ai/asr', { audio: 'data:audio/webm;base64,aGk=' });
  check('不支持的音频格式 → 400', badMime.status === 400 && /不支持的音频格式/.test(badMime.json.error || ''), JSON.stringify(badMime.json));
  // 「====」不是合法 base64，但解码出来是 0 字节：用来测「空音频」这条分支
  const empty = await admin.postJson('/api/ai/asr', { audio: 'data:audio/wav;base64,====' });
  check('空音频 → 400', empty.status === 400 && /空的/.test(empty.json.error || ''), JSON.stringify(empty.json));

  /* ------------------------------ 错误映射 ------------------------------ */
  // 401 / 402 是「配置或账户问题」：400 + 不可重试；限流与上游 5xx 是瞬态的：各自的状态码 + 可重试
  for (const [mode, status, code, retryable, expect] of [
    ['401', 400, 'asr_rejected', false, /API Key 无效/],
    ['402', 400, 'asr_rejected', false, /余额不足/],
    ['429', 429, 'asr_rate_limited', true, /限流/],
    ['500', 502, 'asr_upstream_error', true, /返回 500/],
  ]) {
    stub.setMode(mode);
    const r = await admin.postJson('/api/ai/asr', { audio: wav.dataUrl });
    check(`服务端 ${mode} → 中文提示 + ${status} ${code}（retryable=${retryable}）`,
      r.status === status && r.json.code === code && r.json.retryable === retryable && expect.test(r.json.error || ''),
      JSON.stringify(r.json).slice(0, 160));
  }
  stub.setMode('ok');
  check('错误响应里不带 Key', !JSON.stringify(await admin.postJson('/api/ai/asr', { audio: 'data:audio/wav;base64,' })).includes('stub-key-123'));

  /* ------------------------------ 开关 ------------------------------ */
  await admin.post('/settings/ai', {
    'ai.base_url': `http://127.0.0.1:${stub.port}/v1`, 'ai.model': 'stub-chat', 'ai.api_key': '',
    'ai.asr_enabled': '', 'ai.asr_model': 'asr-1.0',
  });
  const off = await admin.postJson('/api/ai/asr', { audio: wav.dataUrl });
  check('关掉开关后拒绝并说清去哪开', off.status === 400 && /语音识别没启用/.test(off.json.error || ''), JSON.stringify(off.json));

  const page = await admin.get('/settings');
  check('设置页有语音转文字的开关与模型名', page.text.includes('name="ai.asr_enabled"') && page.text.includes('name="ai.asr_model"'));

  await stub.close();
  process.exit(summary(TITLE));
})().catch((e) => {
  console.error('脚本异常：', e);
  process.exit(1);
});
