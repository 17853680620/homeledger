'use strict';
/**
 * 回归（纯 node 单测，不起服务、不联网、不占端口）：按住说话的三个「取消 / 跨会话」漏洞
 *
 * 跑法：node test/verify-speech-cancel.js   （`npm test` 会先跑它再跑 run-all.js；它不需要服务实例，
 *      所以不在 run-all.js 的 SUITES 里 —— 那个跑批给每个套件起一个 8099 的服务实例）
 *
 * 做法：用 node:vm 把 public/js/app.js 原样加载进一个最小 stub 上下文。app.js 是 IIFE，
 * 顶层只有 `document.querySelector('meta[name="csrf"]')` 与末尾挂 DOMContentLoaded，
 * 所以不需要真实 DOM 就能拿到 window.hlSpeech；浏览器里的 Web Speech / Capacitor 都不给，
 * 引擎链只剩最后一条「录音上传识别」，正好是出问题的那条。
 *
 * 覆盖：
 *   a. 转写中点取消：松手后 op:'finish' 还在途，用户点浮层取消 → 文本不得再落地（onResult / onEnd）
 *   b. 跨会话隔离：会话 1 卡在 op:'finish'，会话 2 已经按下 → 会话 1 恢复后不得把文本塞进会话 2
 *   c. 授权期间松手：getUserMedia 挂起时松手 → resolve 后不得开录（不建 AudioContext、不进 recording）
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP = path.join(__dirname, '..', 'public', 'js', 'app.js');
const TITLE = '语音取消 / 跨会话（纯 node）';

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}${detail ? '  — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}  — ${detail}`); }
  return !!ok;
}
function summary(title) {
  console.log(`\n=== ${title}：${pass} 通过 / ${fail} 失败 ===`);
  return fail ? 1 : 0;
}

/** 让出几轮事件循环：被测代码全是 Promise 链，靠 setImmediate 把微任务排空 */
async function settle(rounds = 10) {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}

const fakeStream = (env) => ({
  getTracks: () => [{ stop() { env.tracksStopped += 1; } }],
});

/** 一个可控的最小浏览器环境：只有 app.js 里「录音上传识别」这条链路用得到的那些 API */
function createEnv() {
  const timers = new Set();
  const env = {
    ctxCreated: 0,
    tracksStopped: 0,
    procs: [],          // 创建过的 ScriptProcessor（用来手动喂一段有声采样）
    requests: [],       // 发出去的 fetch（url + 解析后的 body）
    finishCalls: [],    // op:'finish' 的可控响应：{ session, resolve }
    streamStarts: 0,
    gumMode: 'immediate',
    resolveGum: null,
    track(t) {
      timers.add(t);
      if (t && typeof t.unref === 'function') t.unref(); // 别让 60 秒 autoStop / 90 秒超时把进程挂住
      return t;
    },
    clearTimers() {
      for (const t of timers) { clearTimeout(t); clearInterval(t); }
      timers.clear();
    },
    getUserMedia() {
      if (env.gumMode === 'immediate') return Promise.resolve(fakeStream(env));
      return new Promise((resolve) => { env.resolveGum = () => resolve(fakeStream(env)); });
    },
    fetch(url, opts) {
      let body = {};
      try { body = JSON.parse((opts && opts.body) || '{}'); } catch (e) { body = {}; }
      env.requests.push({ url, body });
      const reply = (data, status = 200) => Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        json: () => Promise.resolve(data),
      });
      if (url === '/api/ai/asr/stream') {
        if (body.op === 'start') {
          env.streamStarts += 1;
          return reply({ ok: true, session: 'S' + env.streamStarts, finalSource: 'local' });
        }
        // finish 故意挂起：模拟「转写要等几秒」，好在中途插取消 / 新一轮按下
        if (body.op === 'finish') {
          return new Promise((resolve) => {
            env.finishCalls.push({
              session: body.session,
              resolve: (data) => resolve({ ok: true, status: 200, json: () => Promise.resolve(data) }),
            });
          });
        }
        if (body.op === 'chunk') return reply({ ok: true, text: '' });
        if (body.op === 'cancel') return reply({ ok: true });
      }
      if (url === '/api/ai/asr') return reply({ ok: true, text: '模型转写文本' });
      return reply({ ok: false, error: '未知接口' }, 404);
    },
  };

  class FakeAudioContext {
    constructor() {
      env.ctxCreated += 1;
      this.sampleRate = 48000;
      this.state = 'running'; // 不走 resume()，少一个 await
      this.destination = {};
    }
    resume() { return Promise.resolve(); }
    createMediaStreamSource() { return { connect() {} }; }
    createScriptProcessor() {
      const node = { connect() {}, disconnect() {}, onaudioprocess: null };
      env.procs.push(node);
      return node;
    }
    close() { return Promise.resolve(); }
  }

  const sandbox = {
    console,
    setTimeout: (fn, ms, ...args) => env.track(setTimeout(fn, ms, ...args)),
    clearTimeout: (t) => clearTimeout(t),
    setInterval: (fn, ms, ...args) => env.track(setInterval(fn, ms, ...args)),
    clearInterval: (t) => clearInterval(t),
    AbortController,
    Blob: class { constructor(parts, opts) { this.parts = parts; this.type = (opts && opts.type) || ''; } },
    FileReader: class {
      readAsDataURL() {
        this.result = 'data:audio/wav;base64,UklGRg==';
        Promise.resolve().then(() => { if (this.onload) this.onload(); });
      }
    },
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    localStorage: { getItem: () => null, setItem: () => {} },
    navigator: { userAgent: 'node-vm', mediaDevices: { getUserMedia: () => env.getUserMedia() } },
    document: { querySelector: () => null, addEventListener: () => {} },
    fetch: (url, opts) => env.fetch(url, opts),
    location: { href: '' },
    AudioContext: FakeAudioContext,
  };
  sandbox.window = sandbox; // app.js 用 window.hlSpeech / window.AudioContext
  env.sandbox = sandbox;
  return env;
}

/** 每个场景一份新的语音实例 + 回调记录 */
function makeSpeech(env) {
  const calls = { result: [], end: [], error: [], state: [], engine: [] };
  const speech = env.sandbox.window.hlSpeech({
    onResult: (text) => calls.result.push(text),
    onEnd: (info) => calls.end.push(info),
    onError: (code) => calls.error.push(code),
    onStateChange: (on) => calls.state.push(on),
    onEngine: (name, index) => calls.engine.push(`${name}#${index}`),
  });
  return { speech, calls };
}

/** 喂一段有声采样：没有它 finish() 会走「没说话」分支，测不到「取消后文本还落地」 */
function pushAudio(env) {
  const proc = env.procs[env.procs.length - 1];
  if (!proc || !proc.onaudioprocess) return false;
  proc.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(4096).fill(0.2) } });
  return true;
}

const leakedText = (calls, fromResult = 0, fromEnd = 0) => calls.result.slice(fromResult)
  .concat(calls.end.slice(fromEnd).filter((e) => e && e.text).map((e) => e.text));

async function scenarioCancelWhileTranscribing(env) {
  const { speech, calls } = makeSpeech(env);
  speech.start();
  await settle();
  const fed = pushAudio(env);
  speech.stop(); // 松手 → 界面进入「正在转写…」，op:'finish' 还在途
  await settle();
  const pending = env.finishCalls[env.finishCalls.length - 1];
  speech.cancel(); // 用户点浮层取消
  if (pending) pending.resolve({ ok: true, text: '本地流式文本' });
  await settle();
  const leaked = leakedText(calls);
  check('a. 转写中取消后文本不再落地', !!pending && fed && leaked.length === 0,
    `op:'finish' 已发出=${!!pending} 喂了采样=${fed} onResult=${JSON.stringify(calls.result)} onEnd=${JSON.stringify(calls.end)}`);
  env.clearTimers();
}

async function scenarioCrossSession(env) {
  const { speech, calls } = makeSpeech(env);
  speech.start(); // 会话 1
  await settle();
  pushAudio(env);
  speech.stop();
  await settle();
  const first = env.finishCalls[env.finishCalls.length - 1];
  const base = { result: calls.result.length, end: calls.end.length };
  speech.start(); // 会话 2：上一轮的 finish 还卡着
  await settle();
  pushAudio(env);
  const secondRecording = speech.listening;
  if (first) first.resolve({ ok: true, text: '第一轮的文本' });
  await settle();
  const leaked = leakedText(calls, base.result, base.end);
  check('b. 上一轮的结果不会落进新一轮', !!first && secondRecording && leaked.length === 0 && speech.listening,
    `会话2在录=${secondRecording} 结束时仍在录=${speech.listening} 泄漏=${JSON.stringify(leaked)} onEnd=${JSON.stringify(calls.end.slice(base.end))}`);
  env.clearTimers();
}

async function scenarioReleaseDuringPermission(env) {
  env.gumMode = 'deferred';
  const { speech, calls } = makeSpeech(env);
  speech.start();
  await settle();
  const ctxBefore = env.ctxCreated;
  const tracksBefore = env.tracksStopped;
  speech.stop(); // 授权弹框期间就松手了
  if (env.resolveGum) env.resolveGum();
  await settle();
  check('c. 授权期间松手不开录', env.ctxCreated === ctxBefore && !speech.listening
    && !calls.state.includes(true) && env.tracksStopped > tracksBefore && calls.error.length === 0,
    `AudioContext=${env.ctxCreated - ctxBefore} recording=${speech.listening} 停轨=${env.tracksStopped - tracksBefore} onError=${JSON.stringify(calls.error)}`);
  env.clearTimers();
}

(async () => {
  const env = createEnv();
  const ctx = vm.createContext(env.sandbox);
  vm.runInContext(fs.readFileSync(APP, 'utf8'), ctx, { filename: APP });
  if (typeof env.sandbox.window.hlSpeech !== 'function') {
    console.error('app.js 没挂上 window.hlSpeech');
    process.exit(1);
  }
  console.log(`— ${TITLE} —`);
  await scenarioCancelWhileTranscribing(env);
  await scenarioCrossSession(env);
  await scenarioReleaseDuringPermission(env);
  env.clearTimers();
  process.exit(summary(TITLE));
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
