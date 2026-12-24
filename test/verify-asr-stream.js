'use strict';
/**
 * 回归（HTTP 端到端）：本地流式语音识别的会话桥接（POST /api/ai/asr/stream）
 *
 * 需先在 8099 起隔离实例（run-all.js 会自动做）：
 *   PORT=8099 HOST=127.0.0.1 DATA_DIR=<repo>/data-verify ADMIN_USER=admin ADMIN_PASSWORD=*** node server.js
 *
 * 覆盖：
 *   · 未登录被重定向
 *   · 没启用 → 400 且说清去哪配
 *   · 正常链路：start → chunk（分片原样转给流式服务）→ finish（拿到最终文本），finish 后迟到的分片拿到最终文本
 *   · cancel 幂等；取消后的会话再送分片报「会话已结束」
 *   · 分片校验：空 / 超大 → 400
 *   · 服务连不上 → 400 且不占会话名额
 *   · 设置页能保存开关与地址；地址不是 ws:// 时不写库
 */
const http = require('node:http');
const crypto = require('node:crypto');
const {
  requireAdminPassword, check, summary, makeClient, openDb, one,
} = require('./lib/harness');

const TITLE = '本地流式识别（/api/ai/asr/stream）';
const ADMIN_USER = process.env.HL_TEST_ADMIN_USER || 'admin';
const ADMIN_PW = requireAdminPassword();

/** 冒充 sherpa-onnx 的 streaming_server：收 16kHz float32 二进制分片或文本 "Done"，回 {"text","segment"} */
function startStubStream() {
  const seen = [];
  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let buf = Buffer.alloc(0);
    let audioBytes = 0;
    const sendText = (obj) => {
      const data = Buffer.from(JSON.stringify(obj), 'utf8');
      let head;
      if (data.length < 126) head = Buffer.from([0x81, data.length]);
      else if (data.length < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(data.length, 2); }
      else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(data.length), 2); }
      socket.write(Buffer.concat([head, data]));
    };
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) return;
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        const need = off + (masked ? 4 : 0) + len;
        if (buf.length < need) return;
        let payload = buf.subarray(off + (masked ? 4 : 0), need);
        if (masked) {
          const mask = buf.subarray(off, off + 4);
          payload = Buffer.from(payload);
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        }
        buf = buf.subarray(need);
        if (opcode === 0x8) { socket.end(); return; }
        if (opcode === 0x1) { // 文本帧：说完了
          seen.push({ type: 'done' });
          sendText({ text: '我早上买了一个包子两元', segment: 0 });
          socket.end();
          return;
        }
        if (opcode === 0x2) { // 二进制帧：16kHz float32 小端
          audioBytes += payload.length;
          seen.push({ type: 'chunk', bytes: payload.length, first: payload.length >= 4 ? payload.readFloatLE(0) : null });
          sendText({ text: audioBytes > 8000 ? '我早上买了一个' : '我早上', segment: 0 });
        }
      }
    });
    socket.on('error', () => { /* 客户端断了就算了 */ });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port,
    seen,
    close: () => new Promise((r) => server.close(r)),
  })));
}

/** 一段 16kHz float32 采样（0.1 秒正弦波），返回 base64 */
function pcmBase64(samples = 1600) {
  const arr = new Float32Array(samples);
  for (let i = 0; i < samples; i++) arr[i] = Math.sin(i / 20) * 0.3;
  return Buffer.from(arr.buffer).toString('base64');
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
  const stub = await startStubStream();
  const STREAM_URL = `ws://127.0.0.1:${stub.port}`;
  const save = (enabled, url, finalSource) => {
    const form = {
      'ai.base_url': '', 'ai.model': '', 'ai.api_key': '', clear_api_key: '1',
      'ai.asr_enabled': '1', 'ai.asr_model': 'asr-1.0',
      'ai.asr_stream_enabled': enabled ? '1' : '', 'ai.asr_stream_url': url,
    };
    // 不传就不带这个字段：用来验「没设置过时的默认值」
    if (finalSource) form['ai.asr_final_source'] = finalSource;
    return admin.post('/settings/ai', form);
  };

  /* ------------------------------ 权限 ------------------------------ */
  // 先取登录页的 CSRF（不带 CSRF 会被守卫先拦成 403，测不到鉴权本身）
  const anon = makeClient();
  await anon.get('/login');
  const anonRes = await anon.post('/api/ai/asr/stream', { op: 'start' }, { noFollow: true });
  check('未登录调用被重定向到登录', anonRes.status === 302 && String(anonRes.location).includes('/login'), `HTTP ${anonRes.status}`);

  /* ------------------------------ 没启用 ------------------------------ */
  await save(false, '');
  const off = await admin.postJson('/api/ai/asr/stream', { op: 'start' });
  check('没启用时拒绝并说清去哪配', off.status === 400 && /设置 → AI 记账/.test(off.json.error || ''), JSON.stringify(off.json));

  /* ------------------------------ 正常链路 ------------------------------ */
  const saved = await save(true, STREAM_URL);
  check('保存流式识别开关与地址',
    saved.status === 200 && setting('ai.asr_stream_enabled') === 'true' && setting('ai.asr_stream_url') === STREAM_URL,
    `${setting('ai.asr_stream_enabled')} / ${setting('ai.asr_stream_url')}`);

  const started = await admin.postJson('/api/ai/asr/stream', { op: 'start' });
  check('start 拿到会话 id', started.status === 200 && started.json.ok === true && typeof started.json.session === 'string', JSON.stringify(started.json));
  check('没设置过时最终文本默认用本地', started.json.finalSource === 'local', String(started.json.finalSource));
  const session = started.json.session;

  const chunk1 = await admin.postJson('/api/ai/asr/stream', { op: 'chunk', session, pcm: pcmBase64(1600) });
  check('chunk 返回流式服务当前识别出的文本', chunk1.status === 200 && chunk1.json.text === '我早上', JSON.stringify(chunk1.json));
  const chunk2 = await admin.postJson('/api/ai/asr/stream', { op: 'chunk', session, pcm: pcmBase64(8000) });
  check('文本随音频累积而变长', chunk2.status === 200 && chunk2.json.text === '我早上买了一个', JSON.stringify(chunk2.json));

  const stubChunk = stub.seen.find((s) => s.type === 'chunk');
  check('分片原样转给流式服务（16kHz float32 小端）',
    !!stubChunk && stubChunk.bytes === 1600 * 4 && Math.abs(stubChunk.first - 0) < 1e-6,
    stubChunk ? `${stubChunk.bytes} 字节 / 首值 ${stubChunk.first}` : '没收到分片');

  const fin = await admin.postJson('/api/ai/asr/stream', { op: 'finish', session });
  check('finish 拿到最终文本', fin.status === 200 && fin.json.text === '我早上买了一个包子两元', JSON.stringify(fin.json));
  check('服务收到了 Done', stub.seen.some((s) => s.type === 'done'));

  // 松手时还有在途分片：服务端已经收过 finish，这些迟到的分片要拿到最终文本而不是报错 ——
  // 报错会让前端把会话作废、退回累积上传并起一个没人清的定时器
  const after = await admin.postJson('/api/ai/asr/stream', { op: 'chunk', session, pcm: pcmBase64(100) });
  check('finish 后迟到的分片返回最终文本', after.status === 200 && after.json.text === '我早上买了一个包子两元', JSON.stringify(after.json));

  /* ------------------------------ 取消 ------------------------------ */
  const s2 = (await admin.postJson('/api/ai/asr/stream', { op: 'start' })).json.session;
  const cancel1 = await admin.postJson('/api/ai/asr/stream', { op: 'cancel', session: s2 });
  const cancel2 = await admin.postJson('/api/ai/asr/stream', { op: 'cancel', session: s2 });
  check('cancel 成功且幂等', cancel1.status === 200 && cancel2.status === 200, `${cancel1.status} / ${cancel2.status}`);
  // 取消的会话没有「最终文本」可回：迟到的分片仍然报会话已结束（前端该退回累积上传的照旧退回）
  const afterCancel = await admin.postJson('/api/ai/asr/stream', { op: 'chunk', session: s2, pcm: pcmBase64(100) });
  check('取消后再送分片报「会话已结束」', afterCancel.status === 400 && /会话已结束/.test(afterCancel.json.error || ''), JSON.stringify(afterCancel.json));

  /* ------------------------------ 分片校验 ------------------------------ */
  const s3 = (await admin.postJson('/api/ai/asr/stream', { op: 'start' })).json.session;
  const empty = await admin.postJson('/api/ai/asr/stream', { op: 'chunk', session: s3, pcm: '' });
  check('空分片 → 400', empty.status === 400 && /没有音频数据/.test(empty.json.error || ''), JSON.stringify(empty.json));
  // 单片上限 1MB（路由自己拦，给出「音频分片太大」）；包体上限 4MB（鉴权后的解析器拦，413）
  const huge = await admin.postJson('/api/ai/asr/stream', { op: 'chunk', session: s3, pcm: Buffer.alloc(1.5 * 1024 * 1024).toString('base64') });
  check('超大分片 → 400', huge.status === 400 && /太大/.test(huge.json.error || ''), JSON.stringify(huge.json).slice(0, 80));
  const overBody = await admin.postJson('/api/ai/asr/stream', { op: 'chunk', session: s3, pcm: Buffer.alloc(4 * 1024 * 1024).toString('base64') });
  check('包体超过 4MB → 413（解析器在鉴权之后才读）', overBody.status === 413 && /请求体过大/.test(overBody.json.error || ''), `${overBody.status} ${JSON.stringify(overBody.json).slice(0, 60)}`);
  await admin.postJson('/api/ai/asr/stream', { op: 'cancel', session: s3 });

  /* ------------------------------ 服务连不上 ------------------------------ */
  await save(true, 'ws://127.0.0.1:1');
  const down = await admin.postJson('/api/ai/asr/stream', { op: 'start' });
  check('服务连不上 → 400 且说清原因', down.status === 400 && /连不上|超时/.test(down.json.error || ''), JSON.stringify(down.json));

  /* ------------------------------ 设置校验 ------------------------------ */
  await save(true, STREAM_URL);
  await admin.post('/settings/ai', {
    'ai.base_url': '', 'ai.model': '', 'ai.api_key': '', clear_api_key: '1',
    'ai.asr_enabled': '1', 'ai.asr_model': 'asr-1.0',
    'ai.asr_stream_enabled': '1', 'ai.asr_stream_url': 'http://127.0.0.1:6006',
  });
  check('地址不是 ws:// 时不写库、保留原值', setting('ai.asr_stream_url') === STREAM_URL, String(setting('ai.asr_stream_url')));

  const page = await admin.get('/settings');
  check('设置页有流式识别的开关与地址', page.text.includes('name="ai.asr_stream_enabled"') && page.text.includes('name="ai.asr_stream_url"'));
  check('设置页有「最终文本用哪个识别」下拉', page.text.includes('name="ai.asr_final_source"'));

  /* ------------------------------ 最终文本用哪个 ------------------------------ */
  await save(true, STREAM_URL, 'model');
  const modelStart = await admin.postJson('/api/ai/asr/stream', { op: 'start' });
  check('选了模型服务后 start 返回 model', modelStart.json.finalSource === 'model', String(modelStart.json.finalSource));
  await admin.postJson('/api/ai/asr/stream', { op: 'cancel', session: modelStart.json.session });

  await admin.post('/settings/ai', {
    'ai.base_url': '', 'ai.model': '', 'ai.api_key': '', clear_api_key: '1',
    'ai.asr_enabled': '1', 'ai.asr_model': 'asr-1.0',
    'ai.asr_stream_enabled': '1', 'ai.asr_stream_url': STREAM_URL,
    'ai.asr_final_source': 'whatever',
  });
  check('下拉值非法时保留原值', setting('ai.asr_final_source') === 'model', String(setting('ai.asr_final_source')));

  // 收尾：关掉开关、恢复默认，别影响同一实例上的别的套件
  await save(false, '', 'local');
  await stub.close();
  process.exit(summary(TITLE));
})().catch((e) => {
  console.error('脚本异常：', e);
  process.exit(1);
});
