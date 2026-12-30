/* ============================================================
   家账簿 HomeLedger — 前端增强脚本
   仅做「渐进增强」：页面在无 JS 时依然完整可用
   ============================================================ */
(function () {
  'use strict';

  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.prototype.slice.call((r || document).querySelectorAll(s));
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  // 货币符号跟着站点本位币走（layout 注入了 meta[name=base-currency]）：写死 ¥ 的话，
  // 本位币改成 USD / EUR / HKD / SGD 之后，导入预览等处的合计还标着 ¥，与页面别处对不上
  // 表要与服务端 src/lib/util.js 的 CURRENCY_SYMBOL 一致（11 种）：少 5 种的话，本位币是 KRW / SGD / AUD / CAD / TWD
  // 时服务端页面写 ₩、导入预览却写「KRW 」，同一笔钱两个符号
  const CURRENCY_SYMBOL = {
    CNY: '¥', USD: '$', EUR: '€', GBP: '£', HKD: 'HK$', JPY: '¥',
    KRW: '₩', SGD: 'S$', AUD: 'A$', CAD: 'C$', TWD: 'NT$',
  };
  const baseCur = () => {
    const m = document.querySelector('meta[name="base-currency"]');
    return (m && m.content) || 'CNY';
  };
  // 不能取绝对值：导入预览里的负金额行（退款 / 负值流水）与合计都要带符号，原来一律显示成正数，
  // 用户核对时看不出方向。格式与服务端 util.money() 一致（符号在币种符号后面）
  const money = (cents) => (CURRENCY_SYMBOL[baseCur()] || baseCur() + ' ') + ((Number(cents) || 0) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // inert 是 2022 年才进标准的新属性：老内核上给它赋值只是挂了个普通属性、不生效，
  // 键盘照样能 Tab 进被遮住的内容。检测不到时退回 aria-hidden（读屏至少跳过）。
  // typeof 守卫：app.js 会被测试套件在 Node vm 里加载（那里没有 HTMLElement），顶层不能裸访问浏览器全局
  const HAS_INERT = typeof HTMLElement !== 'undefined' && 'inert' in HTMLElement.prototype;
  function setInert(el, on) {
    if (!el) return;
    if (HAS_INERT) el.inert = on;
    else el.setAttribute('aria-hidden', on ? 'true' : 'false');
  }
  // 给 assistant.js 的 AI 面板复用同一份判据，避免两处各写一遍
  window.hlSetInert = setInert;
  window.hlInitLightbox = initLightbox;
  // 转义 / HTTP 错误文案 / 复制同样只留一份实现：assistant.js 与视图里的内联脚本都从这里取。
  // 三处各写一遍的话，改文案或补转义字符时容易只改一处（esc 少转一个引号就是 XSS）
  window.hlEsc = esc;
  window.hlHttpErrorText = httpErrorText;
  window.hlCopyText = copyText;
  window.hlReadAsDataUrl = readAsDataUrl;

  /* ------------------------------ 浮层栈 ------------------------------ */
  // 灯箱 / AI 面板 / 侧栏抽屉这类盖在页面上的东西：安卓返回键应该先关它们，而不是直接后退离开页面。
  // pushOverlay(close) 返回一个注销函数，浮层自己关闭时调用它把栈里的条目摘掉。
  const overlayStack = [];
  function pushOverlay(close) {
    overlayStack.push(close);
    return () => {
      const i = overlayStack.indexOf(close);
      if (i >= 0) overlayStack.splice(i, 1);
    };
  }
  function closeTopOverlay() {
    const top = overlayStack.pop();
    if (!top) return false;
    try { top(); } catch (e) { /* 关闭失败不该拦住返回键 */ }
    return true;
  }
  window.hlPushOverlay = pushOverlay;

  /* ------------------------------ Toast ------------------------------ */
  // live region 必须先于内容存在：读屏只在「已注册的 live region 内容变化」时播报。
  // 原来把 role/aria-live 加在新插入的 toast 元素上，等于先插元素再声明自己是 live region，
  // 多数读屏不播报。所以容器在 DOMContentLoaded 就建好并常驻（早于任何用户操作），toast 只是往里追加；
  // 不在顶层建：app.js 会被测试套件在 Node vm 里加载，顶层不能碰 DOM。
  /**
   * 延后执行的动作：用户一旦开始新的交互（点链接 / 按键）就作废。
   * 原来的裸 setTimeout 会在用户刚点下链接时把它覆盖成自己那次跳转 / 重载。
   */
  function laterUnlessBusy(fn, ms, onCancel) {
    const off = () => {
      document.removeEventListener('pointerdown', cancel, true);
      document.removeEventListener('keydown', cancel, true);
    };
    const cancel = () => { clearTimeout(t); off(); if (onCancel) onCancel(); };
    const t = setTimeout(() => { off(); fn(); }, ms);
    document.addEventListener('pointerdown', cancel, true);
    document.addEventListener('keydown', cancel, true);
    return t;
  }

  function toastBox() {
    let box = $('#toast-box');
    if (box) return box;
    box = document.createElement('div');
    box.id = 'toast-box';
    box.setAttribute('role', 'status');
    box.setAttribute('aria-live', 'polite');
    // 顶部要让开状态栏/刘海：APK 全屏、iPhone「添加到主屏幕」下 18px 会被状态栏盖住。
    // 两条 top 是渐进增强：不认识 env() 的老内核会丢掉后一条、退回前一条
    // top 交给 app.css：内联 style 会盖掉窄屏媒体查询（窄屏要把 toast 挪到顶栏下面，否则 8 秒内点顶栏按钮会变成「关掉 toast」）
    box.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);z-index:200;display:flex;flex-direction:column;gap:8px;pointer-events:none';
    document.body.appendChild(box);
    return box;
  }

  function toast(message, type) {
    const box = toastBox();
    const el = document.createElement('div');
    el.className = 'flash ' + (type || 'info');
    // 容器是 pointer-events:none（不挡页面），单条要能悬停暂停与点击关闭，所以这里覆盖回 auto
    el.style.cssText = 'box-shadow:var(--shadow);margin:0;min-width:220px;max-width:90vw;pointer-events:auto;cursor:pointer';
    el.innerHTML = '<span>' + esc(message) + '</span>';
    el.title = '点击关闭';
    // 键盘与读屏用户也要能关：可聚焦 + 回车 / 空格 / Esc 关闭（原来只有 click）
    el.tabIndex = 0;
    // 最多留 4 条：循环里连调 toast() 会叠一屏
    while (box.children.length >= 4) box.firstElementChild.remove();
    box.appendChild(el);
    // 错误提示往往是唯一反馈（「导入失败：…」「删除失败：…」），3.2 秒来不及读：
    // 错误类给 8 秒，并且悬停暂停、点击关闭
    const life = type === 'error' ? 8000 : 3200;
    let timer = null;
    const dismiss = () => {
      el.style.transition = 'opacity .3s';
      el.style.opacity = '0';
      setTimeout(() => el.remove(), 320);
    };
    const arm = () => { timer = setTimeout(dismiss, life); };
    const disarm = () => { if (timer) { clearTimeout(timer); timer = null; } };
    el.addEventListener('mouseenter', disarm);
    el.addEventListener('mouseleave', arm);
    el.addEventListener('click', () => { disarm(); dismiss(); });
    el.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ' || ev.key === 'Escape') { ev.preventDefault(); disarm(); dismiss(); }
    });
    arm();
  }

  /* ---------------------------- 文件 / Blob 读取 ---------------------------- */
  /** 读成 data URL，失败时 reject。app.js 内部与 assistant.js（AI 面板的截图）共用这一份 */
  function readAsDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => reject(new Error('读取文件失败'));
      fr.readAsDataURL(blob);
    });
  }
  const fileToDataUrl = readAsDataUrl;

  /* ---------------------------- 语音输入 ---------------------------- */
  // 浏览器原生 Web Speech：iOS Safari 14.5+、桌面 Chrome / Edge / Safari 支持。
  // 壳里（Capacitor）优先用原生语音识别插件：WebView 的 Web Speech 在 Android 11+ 常因「包可见性」
  // 拿不到系统识别服务（麦克风权限给了也报 not-allowed），原生插件走系统 SpeechRecognizer，不受这条限制。
  // /ai 页与 AI 助手面板共用这一份，避免两处各写一遍、出错时状态不一致。
  const SPEECH_ERRORS = {
    'no-speech': '没听清，请再说一次',
    network: '语音识别需要联网',
    'audio-capture': '没找到可用的麦克风',
    // 用 http:// 内网地址打开时 navigator.mediaDevices 整个不存在（MediaDevices 是 [SecureContext]）：
    // 原来报「没找到可用的麦克风」，用户会去查麦克风硬件、系统权限、换浏览器 —— 方向全错
    'insecure-context': '语音输入需要 HTTPS 或 localhost：现在是用 http:// 内网地址打开的，浏览器不提供麦克风。请改用 https 访问，或用 App。',
    // 下面两个是原生插件看门狗报的：系统语音服务没启动 / 启动了但一直不返回内容
    'no-start': '系统语音识别没有启动：这台手机的系统语音服务可能不可用',
    'no-result': '12 秒内没有收到任何识别结果：再点一次 🎤 会自动换一种识别方式（说完再出结果）',
    // 浏览器里麦克风权限已经给了、仍然 not-allowed：内核没带语音识别服务
    'no-speech-service': '这个浏览器已经允许麦克风，但它的内核不带语音识别服务（国产浏览器常见）：请换 Chrome / Edge / Safari，或用 App',
    // 引擎还没启动起来用户就松手了：这一段没录到声音
    'released-early': '松得太早，这段没录到声音：按住说完再松开',
  };
  // 硬失败过的引擎先冷却一阵：每次按下都把 Web Speech / 原生插件挨个试一遍，用户实测「不是实时的」
  const BROKEN_KEY = 'hlSpeechBroken';
  const BROKEN_MS = 30 * 60 * 1000;
  const SOFT_ERRORS = new Set(['no-speech', 'network', 'no-result']); // 这些不算「引擎坏了」
  function loadBroken() {
    try { return JSON.parse(localStorage.getItem(BROKEN_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function saveBroken(map) {
    try { localStorage.setItem(BROKEN_KEY, JSON.stringify(map)); } catch (e) { /* 隐私模式下写不了就算了 */ }
  }
  // 壳里没有地址栏，权限要去系统设置里给；老版壳的清单里没声明麦克风权限，权限列表里根本没有这一项
  const SHELL_MIC_HINT = '需要麦克风权限：请到「系统设置 → 应用 → 家账簿 → 权限」里打开麦克风。'
    + '如果权限列表里没有「麦克风」，说明装的是旧版应用：先卸载旧版再装新版——应用里没有本地数据，卸载不会丢账本。';
  const WEB_MIC_HINT = '需要麦克风权限：点地址栏左侧的站点信息 / 盾牌图标 → 权限 → 麦克风 → 允许；'
    + '找不到就在浏览器设置里找「网站权限 / 麦克风」。'
    + '如果系统弹「请关闭来自其他应用的所有气泡或叠加层」，先关掉屏幕上的悬浮窗（悬浮球、距离提醒、弹窗）再点重试。'
    + '部分手机浏览器不给网页语音权限，那种情况请用 App。';
  const inShell = () => !!(window.Capacitor && window.Capacitor.Plugins);
  function speechErrorText(code) {
    const c = String(code || '');
    // 服务端语音转文字的错误原样给用户看（它已经是能照着做的话）
    if (c.startsWith('asr:')) return c.slice(4) || '语音识别失败';
    if (c === 'not-allowed') return inShell() ? SHELL_MIC_HINT : WEB_MIC_HINT;
    if (c === 'service-not-allowed') {
      return inShell()
        ? '这台手机的系统语音服务不可用：请确认没有停用系统语音服务，或换用浏览器打开'
        : '浏览器不允许语音识别，请换用 Chrome / Edge / Safari';
    }
    // 未收录的码（浏览器的 aborted / language-not-supported、原生插件抛的英文 message）原来原样露出：
    // 给一句能照着做的话，不把内部错误码摆给用户
    return SPEECH_ERRORS[c] || '语音识别没成功，请再说一次；一直失败请到「设置 → 运行信息 → 语音自检」看看';
  }

  /**
   * 浏览器 Web Speech 实现。
   * @param {{onStateChange?:(listening:boolean)=>void, onResult?:(text:string)=>void,
   *          onError?:(code:string)=>void, onEnd?:(info:{failed:boolean})=>void}} cb
   * @returns {{listening:boolean, start:()=>void, stop:()=>void}|null} 不支持时返回 null
   */
  function createWebSpeechInput(cb) {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return null;
    let rec = null;
    let listening = false;
    let failed = false;
    let lastText = ''; // 最近一次识别到的文本，结束时连同 onEnd 一起交给调用方
    let primed = false; // 壳里用 getUserMedia 预热过 WebView 的麦克风权限没有
    let stopWatchdog = 0; // stop() 之后 onend 迟迟不来的兜底定时器
    const inShell = !!(window.Capacitor && window.Capacitor.Plugins);
    const setState = (on) => { listening = on; if (cb.onStateChange) cb.onStateChange(on); };
    const report = (code) => {
      // not-allowed 不一定是没给权限：站点权限里「录音」已经是允许、还报这个错的，
      // 多半是这个浏览器内核没带语音识别服务（国产浏览器常见）。先查一下权限再决定提示哪句
      if (code === 'not-allowed' && navigator.permissions && navigator.permissions.query) {
        navigator.permissions.query({ name: 'microphone' }).then((st) => {
          if (cb.onError) cb.onError(st && st.state === 'granted' ? 'no-speech-service' : code);
        }).catch(() => { if (cb.onError) cb.onError(code); });
        return;
      }
      if (cb.onError) cb.onError(code);
    };
    const start = () => {
      if (listening) return;
      clearTimeout(stopWatchdog);
      // 上一轮实例的回调全部作废：它的 onend 可能在这一轮开始之后才派发（onerror 之后浏览器还会补一个 onend），
      // 留着就会拿这一轮的 failed / lastText 去收这一轮的工，甚至把这一轮的「在听」状态关掉
      if (rec) {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        try { rec.abort(); } catch (e) { /* 已经停了 */ }
      }
      rec = new SR();
      rec.lang = 'zh-CN';
      rec.interimResults = true;
      rec.maxAlternatives = 1;
      failed = false;
      lastText = '';
      rec.onresult = (ev) => {
        let text = '';
        for (let i = 0; i < ev.results.length; i++) text += ev.results[i][0].transcript;
        lastText = text;
        if (cb.onResult) cb.onResult(text);
      };
      rec.onerror = (ev) => {
        clearTimeout(stopWatchdog);
        // 出错立刻收工：不能等 onend（有的环境不触发，按钮会一直卡在「正在听…」）
        failed = true;
        setState(false);
        const code = (ev && ev.error) || 'unknown';
        // 壳里 WebView 的麦克风权限要靠 getUserMedia 触发一次才会给（语音识别自己不发权限请求）：
        // 拿到流立刻关掉，再原地重试一次；浏览器里不这么做（会重复弹权限框）
        if (code === 'not-allowed' && inShell && !primed && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
          primed = true;
          navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
            stream.getTracks().forEach((t) => t.stop());
            start();
          }).catch(() => report(code));
          return;
        }
        report(code);
      };
      rec.onend = () => { clearTimeout(stopWatchdog); setState(false); if (cb.onEnd) cb.onEnd({ failed, text: failed ? '' : lastText }); };
      setState(true);
      try { rec.start(); } catch (e) { setState(false); if (cb.onError) cb.onError('start-failed'); }
    };
    return {
      get listening() { return listening; },
      start,
      stop() {
        if (!rec) return;
        // 手动停止：onend 里照常回调，调用方决定要不要继续处理已说出的内容
        try { rec.stop(); } catch (e) { setState(false); if (cb.onEnd) cb.onEnd({ failed, text: failed ? '' : lastText }); return; }
        // 有的内核 / WebView 在 stop() 之后不派发 onend：按钮会永远卡在「正在听…」，而且 listening 一直是 true，
        // 之后每一次按下都在 start() 第一行静默 return —— 只能刷新页面。挂个看门狗兜底（壳里的原生引擎也是这么加的）。
        clearTimeout(stopWatchdog);
        stopWatchdog = setTimeout(() => {
          if (!listening) return; // onend 已经来过了
          if (rec) { rec.onresult = null; rec.onerror = null; rec.onend = null; try { rec.abort(); } catch (e) { /* 已停 */ } }
          setState(false);
          // 已经识别到文字就照常交出去（用户的话没白说），一个字都没有才算失败
          if (cb.onEnd) cb.onEnd({ failed: !lastText, text: lastText });
        }, 3000);
      },
      // 上滑取消：已经识别到的内容直接丢弃，不往调用方送
      cancel() {
        if (!rec) return;
        failed = true;
        lastText = '';
        try { rec.abort(); } catch (e) { setState(false); if (cb.onEnd) cb.onEnd({ failed: true, text: '', cancelled: true }); }
      },
    };
  }

  // 壳里原生识别「实时出字」失败过（用户实测：识别已启动，但 12 秒没有任何结果）就换成「说完再出结果」。
  // 不少国产 ROM 的识别器不发 onPartialResults，插件在 partialResults 模式下就什么都不给。
  let preferFinalResults = false;

  /**
   * 壳里的原生实现（@capacitor-community/speech-recognition）：回调接口与 Web Speech 版一致。
   * 原生不可用时退回 Web Speech（fallback）。
   */
  function createNativeSpeechInput(plugin, cb, fallback) {
    let listening = false;
    let starting = false;
    let session = 0; // 每次 start() 自增：卡在 await 里的旧一轮恢复后据此作废
    let failed = false;
    let done = false;
    let sawStart = false;
    let sawResult = false;
    let lastText = ''; // 最近一次拿到的识别文本，结束时连同 onEnd 一起交给调用方
    let watchdog = null;
    let startTimer = null; // 启动阶段看门狗
    let handles = [];
    const setState = (on) => { listening = on; if (cb.onStateChange) cb.onStateChange(on); };
    // 启动阶段看门狗单独撤掉：插件不可用 / 权限被拒时是提前 return，走不到 finish() → cleanup()，
    // 不撤的话 2.5 秒后它会再报一次 no-start、把已经接力出去的引擎链搅乱（双报错、引擎标签来回跳）
    const clearStartTimer = () => { if (startTimer) { clearTimeout(startTimer); startTimer = null; } };
    const cleanup = () => {
      if (watchdog) { clearTimeout(watchdog); watchdog = null; }
      clearStartTimer();
      handles.forEach((h) => { try { h.remove(); } catch (e) { /* 已移除 */ } });
      handles = [];
    };
    // 收工只走这里：stop()、看门狗、事件都调它，done 保证只收一次
    const finish = (wasFailed, cancelled) => {
      if (done) return;
      done = true;
      // 收工就得允许下一次按下：plugin.start() 卡住时 start() 的 finally 永远等不到，
      // starting 一直是 true 的话之后每次按下都在第一行静默 return（界面显示在录、其实没有引擎）
      starting = false;
      cleanup();
      setState(false);
      if (cb.onEnd) cb.onEnd({ failed: wasFailed, text: wasFailed ? '' : lastText, cancelled: !!cancelled });
    };
    // 通知插件停止，但不等它的 Promise：用户实测过这个 Promise 一直不 settle，等它界面就永远停在「正在听…」
    const stopPlugin = () => { Promise.resolve(plugin.stop()).catch(() => {}); };
    return {
      get listening() { return listening; },
      async start() {
        if (listening || starting) return;
        const my = ++session;
        const stale = () => session !== my;
        starting = true;
        failed = false;
        done = false;
        sawStart = false;
        sawResult = false;
        lastText = '';
        const finalMode = preferFinalResults;
        // 启动阶段看门狗：available / 权限 / addListener / start 任何一步卡住都不能让界面一直等
        // （这台手机上插件的 Promise 有过一直不 settle 的情况，用户实测卡在「正在转写…」）
        startTimer = setTimeout(() => {
          startTimer = null;
          // 只认「识别器真的启动起来了」：listening 在调 plugin.start() 之前就置位了，
          // 而这台手机卡住的正是 plugin.start() 本身
          if (sawStart || sawResult) return;
          failed = true;
          if (cb.onError) cb.onError('no-start');
          finish(true);
          stopPlugin();
        }, 2500);
        // 监听器先各拿各的：旧一轮恢复时不能把监听器塞进新一轮的 handles（cleanup() 只摘那一组）
        const listen = async (event, fn) => {
          const h = await plugin.addListener(event, (data) => { if (!stale()) fn(data); });
          if (stale()) { try { h.remove(); } catch (e) { /* 已移除 */ } return false; }
          handles.push(h);
          return true;
        };
        try {
          const av = await plugin.available();
          if (stale()) return;
          if (!av || !av.available) {
            clearStartTimer();
            if (fallback) return fallback.start();
            if (cb.onError) cb.onError('service-not-allowed');
            return;
          }
          const perm = await plugin.checkPermissions();
          if (stale()) return;
          if (!perm || perm.speechRecognition !== 'granted') {
            const asked = await plugin.requestPermissions();
            if (stale()) return;
            if (!asked || asked.speechRecognition !== 'granted') {
              clearStartTimer();
              if (cb.onError) cb.onError('not-allowed');
              return;
            }
          }
          if (!(await listen('partialResults', (data) => {
            const text = (data && data.matches && data.matches[0]) || '';
            if (text) {
              sawResult = true;
              lastText = text;
              if (cb.onResult) cb.onResult(text);
            }
          }))) return;
          if (!(await listen('listeningState', (data) => {
            if (!data) return;
            if (data.status === 'started') { sawStart = true; return; }
            if (data.status === 'stopped') finish(failed);
          }))) return;
          setState(true);
          // 看门狗：系统语音服务一声不吭时不能一直卡在「正在听…」
          watchdog = setTimeout(() => {
            if (sawResult) return; // 有结果就等它自己说完
            failed = true;
            if (!finalMode) preferFinalResults = true; // 下次换成「说完再出结果」
            if (cb.onError) cb.onError(sawStart ? 'no-result' : 'no-start');
            finish(true);
            stopPlugin();
          }, finalMode ? 20000 : 12000);
          const res = await plugin.start({ language: 'zh-CN', partialResults: !finalMode, popup: false, maxResults: 1 });
          if (stale()) return;
          const text = (res && res.matches && res.matches[0]) || '';
          if (text) {
            sawResult = true;
            lastText = text;
            if (cb.onResult) cb.onResult(text);
          }
          if (finalMode) {
            // 「说完再出结果」：识别自然结束才走到这里
            if (!text) { failed = true; if (cb.onError) cb.onError('no-speech'); }
            finish(failed);
          }
        } catch (e) {
          if (stale() || done) return; // 已经收工（比如用户先点了停止）/ 换了一轮，不再重复报错
          failed = true;
          if (cb.onError) cb.onError((e && e.message) || 'start-failed');
          finish(true);
        } finally {
          if (!stale()) starting = false;
        }
      },
      stop() {
        if (listening) { finish(failed); stopPlugin(); return; }
        // 还没真正开始听就松手了：不能什么都不做（界面会永远停在「正在转写…」），直接报没启动
        if (starting) {
          failed = true;
          if (cb.onError) cb.onError('no-start');
          finish(true);
          stopPlugin();
        }
      },
      // 上滑取消：已经识别到的内容直接丢弃
      cancel() {
        if (!listening && !starting) return;
        finish(true, true);
        stopPlugin();
      },
    };
  }

  /* --------------------------- 录音上传识别 --------------------------- */
  // 前面的引擎都不可用时的兜底：浏览器录音 → 自己封 WAV → POST /api/ai/asr → 文本。
  // 用 WAV（而不是 MediaRecorder 的 webm/opus）是因为模型服务支持的容器里它最通用，
  // 也不依赖各家 WebView 的编码器支持。
  const ASR_MAX_MS = 60000;        // 最长按住 60 秒，到点自动结束并转写
  const ASR_LIVE_FIRST_MS = 1200;  // 第一次实时上传早点做，别让用户按下去干等两秒
  const ASR_LIVE_MS = 2000;        // 之后每隔多久把「已录的整段」上传转写一次（边说边出字）
  const ASR_LIVE_MAX_MS = 15000;   // 只在开头这段时长内做实时上传：再往后每多一次都是整段重算，不划算
  const ASR_SILENCE_RMS = 0.008;   // 整段平均音量低于这个值就当没说话：模型对着静音会「幻听」出字
  const ASR_STREAM_MS = 250;      // 走本地流式服务时，每隔多久送一段音频（16kHz float32）

  function concatFloat32(chunks) {
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Float32Array(total);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  }

  function downsample(samples, from, to) {
    if (!from || from === to) return samples;
    const ratio = from / to;
    const out = new Float32Array(Math.floor(samples.length / ratio));
    for (let i = 0; i < out.length; i++) out[i] = samples[Math.floor(i * ratio)];
    return out;
  }

  /** Float32 单声道 → 16bit PCM 的 WAV Blob */
  function encodeWav(samples, rate) {
    const buf = new ArrayBuffer(44 + samples.length * 2);
    const v = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF');
    v.setUint32(4, 36 + samples.length * 2, true);
    str(8, 'WAVE');
    str(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, rate, true);
    v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    str(36, 'data');
    v.setUint32(40, samples.length * 2, true);
    let o = 44;
    for (let i = 0; i < samples.length; i++, o += 2) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return new Blob([buf], { type: 'audio/wav' });
  }

  /** 录音那条链路沿用原来的文案（调用方会把它显示给用户） */
  const blobToDataUrl = (blob) => readAsDataUrl(blob).catch(() => { throw new Error('读取录音失败'); });

  /** Float32Array → base64（分段转字符串，避免一次 apply 太多参数爆栈） */
  function f32ToBase64(arr) {
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }

  /**
   * 录音上传识别引擎：start() 开始录音，stop()（或到 60 秒上限，ASR_MAX_MS）收工并上传转写。
   * 回调接口与另外两个引擎一致。
   */
  function createAsrInput(cb, userReleased) {
    let ctx = null;
    let stream = null;
    let proc = null;
    let chunks = [];
    let recording = false;
    let session = 0; // 每次 start() 自增：卡在 await 里的旧一轮恢复后据此作废，别去动新一轮的状态
    let autoStop = null;
    let liveTimer = null;
    let liveBusy = false;   // 同一时刻只允许一个实时上传在途
    let liveOff = false;    // 实时上传失败过一次就整段不再试（省钱，也别刷限流）
    let cancelled = false;  // 用户上滑取消：丢弃录音，不再上传
    let lastLevelAt = 0;
    let streamSession = null; // 本地流式识别的会话 id；拿不到就退回「累积上传」
    let streamTimer = 0;
    let streamBuf = [];       // 待发给流式服务的 16kHz 采样
    let streamInFlight = 0;   // 在途的分片请求数（不阻塞发送，但最多攒 2 个，免得越积越多）
    let streamSawSpeech = false; // 本次录音是否已经听到过人声（决定静音分片要不要送，见 flushStream）
    let finalSource = 'model'; // 最终文本用哪个：local（本地流式）/ model（整段上传给模型服务）
    const setState = (on) => { recording = on; if (cb.onStateChange) cb.onStateChange(on); };
    const cleanup = () => {
      if (autoStop) { clearTimeout(autoStop); autoStop = null; }
      if (liveTimer) { clearInterval(liveTimer); clearTimeout(liveTimer); liveTimer = null; }
      if (streamTimer) { clearInterval(streamTimer); streamTimer = 0; }
      try { if (proc) proc.disconnect(); } catch (e) { /* 已断开 */ }
      try { if (stream) stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* 已停止 */ }
      try { if (ctx) ctx.close(); } catch (e) { /* 已关闭 */ }
      proc = null;
      stream = null;
      ctx = null;
    };
    /** 整段平均音量：几乎无声就别上传（模型对着静音会「幻听」出字） */
    const isSilent = (samples) => {
      if (!samples.length) return true;
      let sum = 0;
      for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
      return Math.sqrt(sum / samples.length) < ASR_SILENCE_RMS;
    };

    /** 把目前录到的整段音频转写一次，只用于「边说边出字」；失败不影响本次录音 */
    const liveUpload = async () => {
      if (liveBusy || liveOff || cancelled || !recording || !chunks.length) return;
      const my = session;
      liveBusy = true;
      try {
        const rate = ctx ? ctx.sampleRate : 16000;
        const all = concatFloat32(chunks);
        if (isSilent(all)) return;
        const dataUrl = await blobToDataUrl(encodeWav(downsample(all, rate, 16000), 16000));
        // ?live=1：累积上传单独一桶限流，别把识别 / 确认的额度烧光
        const res = await postJson('/api/ai/asr?live=1', { audio: dataUrl, language: 'zh' });
        if (cancelled || !recording || session !== my) return;
        if (!res || !res.ok) { liveOff = true; return; }
        const text = String(res.text || '').trim();
        if (text && cb.onResult) cb.onResult(text);
      } catch (e) {
        if (session === my) liveOff = true;
      } finally {
        if (session === my) liveBusy = false;
      }
    };

    /** 没有流式服务时的「边说边出字」：每隔几秒把已录的整段上传转写一次 */
    const startCumulativeLive = () => {
      if (liveTimer || cancelled) return;
      const startedAt = Date.now();
      liveTimer = setTimeout(() => {
        liveUpload();
        liveTimer = setInterval(() => { if (Date.now() - startedAt <= ASR_LIVE_MAX_MS) liveUpload(); }, ASR_LIVE_MS);
      }, ASR_LIVE_FIRST_MS);
    };

    /** 把攒下的 16kHz 采样发给本地流式服务，换回最新的识别文本 */
    const flushStream = async () => {
      // 不等上一段返回：浏览器到服务器一个来回几百毫秒，等的话节奏就被拖成一秒一次
      if (!streamSession || !streamBuf.length || cancelled || !recording || streamInFlight >= 2) return;
      const my = session;
      const samples = concatFloat32(streamBuf);
      streamBuf = [];
      // 静音分片分两种处理：还没听到任何人声时直接不送 —— 本地流式服务对着纯静音同样会「幻听」出字
      // （整段路径靠 isSilent 拦，这里得自己拦）。一旦听到过人声，之后的停顿照送：把说话中间的停顿丢掉，
      // 本地服务就看不到真实的语音节奏，端点分段会出错，轻声也容易被整段阈值误判成静音。
      // 缓冲照样清空，不让它越攒越多；流式缓冲从录音一开始就攒的行为不变
      const silent = isSilent(samples);
      if (silent && !streamSawSpeech) return;
      if (!silent) streamSawSpeech = true;
      streamInFlight += 1;
      try {
        const res = await postJson('/api/ai/asr/stream', { op: 'chunk', session: streamSession, pcm: f32ToBase64(samples) });
        if (cancelled || !recording || session !== my) return;
        // 服务端拒绝（并发名额占满 503 / 会话过期）：缓冲已经清空，这段音频就丢了 ——
        // 不处理的话识别文本缺字缺句，而最终文本默认就用本地结果。与网络异常同一处理：
        // 这条流式会话作废，退回累积上传继续出字（松手时还有最终转写兜底）
        if (!res || !res.ok) {
          streamSession = null;
          if (streamTimer) { clearInterval(streamTimer); streamTimer = 0; }
          startCumulativeLive();
          return;
        }
        const text = String(res.text || '').trim();
        if (text && cb.onResult) cb.onResult(text);
      } catch (e) {
        // 流式中途断了：这条会话作废，退回累积上传继续出字（松手时还有最终转写兜底）
        // 已经收工 / 换了一轮就别再起定时器：cleanup() 跑过了，之后没有任何地方会清它
        if (session !== my || !recording) return;
        streamSession = null;
        if (streamTimer) { clearInterval(streamTimer); streamTimer = 0; }
        startCumulativeLive();
      } finally {
        if (session === my) streamInFlight -= 1;
      }
    };

    /** final=false 表示用户上滑取消：录音直接丢弃，不上传也不报错 */
    const finish = async (final) => {
      const my = session;
      const stale = () => session !== my; // 等转写期间又按了一轮：这一轮的结果作废，一个回调都不发
      const rate = ctx ? ctx.sampleRate : 16000;
      const all = concatFloat32(chunks);
      chunks = [];
      streamBuf = []; // 收工就用不上了：不清的话最多 ~1.3MB 一直驻留到下次 start()
      cleanup();
      setState(false);
      const fail = (code) => { if (cb.onError) cb.onError(code); if (cb.onEnd) cb.onEnd({ failed: true, text: '' }); };
      const drop = () => { if (cb.onEnd) cb.onEnd({ failed: true, text: '', cancelled: true }); };
      const done = (text) => { if (cb.onResult) cb.onResult(text); if (cb.onEnd) cb.onEnd({ failed: false, text }); };

      // 流式会话收尾：说完就等它把最后一段吐完（当最终转写失败时的兜底），取消就直接断开
      let localText = '';
      if (streamSession) {
        const sid = streamSession;
        streamSession = null;
        if (final) {
          try {
            const r = await postJson('/api/ai/asr/stream', { op: 'finish', session: sid });
            if (stale()) return;
            if (r && r.ok) localText = String(r.text || '').trim();
          } catch (e) {
            if (stale()) return;
            /* 服务断了就当没有本地结果 */
          }
        } else {
          postJson('/api/ai/asr/stream', { op: 'cancel', session: sid }).catch(() => {});
        }
      }

      if (!final) return drop();
      // 取消 = 丢弃：转写期间用户点了取消，后面不管本地还是模型出没出文本都不能再落地
      if (cancelled) return drop();
      if (!all.length || isSilent(all)) return fail('no-speech');
      // 设置里选了本地、而且本地已经识别出文本：直接用，不再上传（音频不出 NAS、零调用费）
      if (finalSource === 'local' && localText) return done(localText);
      try {
        const dataUrl = await blobToDataUrl(encodeWav(downsample(all, rate, 16000), 16000));
        if (stale()) return;
        const res = await postJson('/api/ai/asr', { audio: dataUrl, language: 'zh' });
        if (stale()) return;
        if (cancelled) return drop(); // 转写期间用户又点了取消
        if (!res || !res.ok) {
          // 模型服务没转成，但本地流式已经识别出来了：用本地结果，别让用户白说一遍
          if (localText) return done(localText);
          return fail('asr:' + ((res && res.error) || '语音识别失败'));
        }
        const text = String(res.text || '').trim();
        if (!text) return localText ? done(localText) : fail('no-speech');
        return done(text);
      } catch (e) {
        if (stale()) return;
        if (cancelled) return drop();
        if (localText) return done(localText);
        return fail('asr:' + ((e && e.message) || '语音识别失败'));
      }
    };
    return {
      get listening() { return recording; },
      async start() {
        if (recording) return;
        const my = ++session;
        const stale = () => session !== my;
        cancelled = false;
        liveOff = false;
        liveBusy = false;
        lastLevelAt = 0;
        streamSession = null;
        streamBuf = [];
        streamInFlight = 0;
        streamSawSpeech = false;
        finalSource = 'model'; // 没拿到流式会话时只有模型服务这一条路
        // 只认显式的 false：老内核没有这个属性时不该被拦（它照样会在下面的 mediaDevices 检查里落到 audio-capture）
        if (window.isSecureContext === false) {
          if (cb.onError) cb.onError('insecure-context');
          return;
        }
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          if (cb.onError) cb.onError('audio-capture');
          return;
        }
        // 麦克风与音频图先握在局部变量里：等授权 / 等会话期间可能已经松手、取消或又按了一轮，
        // 那一轮的东西要自己收掉，不能写进共享的 stream / ctx / proc（那已经是新一轮的了）
        let mic = null;
        let ac = null;
        let node = null;
        const dropOwn = () => {
          if (node) { node.onaudioprocess = null; try { node.disconnect(); } catch (e) { /* 已断开 */ } }
          try { if (mic) mic.getTracks().forEach((t) => t.stop()); } catch (e) { /* 已停止 */ }
          try { if (ac) ac.close(); } catch (e) { /* 已关闭 */ }
        };
        try {
          mic = await navigator.mediaDevices.getUserMedia({ audio: true });
          // 等待授权期间用户可能已经松手 / 取消了：这时候别再开录音（否则麦克风会一直录到 60 秒上限）
          if (stale() || cancelled) { mic.getTracks().forEach((t) => t.stop()); return; }
          if (userReleased()) {
            mic.getTracks().forEach((t) => t.stop());
            // 授权期间就松手了：这一轮一个采样都没录到，主动收场（面板会提示「没听清，请再说一次」），
            // 不主动收的话浮层会一直停在「正在转写…（点一下取消）」等用户去点
            if (cb.onEnd) cb.onEnd({ failed: false, text: '' });
            return;
          }
          const AC = window.AudioContext || window.webkitAudioContext;
          ac = new AC();
          // 没有用户手势直接建的 AudioContext 可能是 suspended，suspended 时 onaudioprocess 不触发
          if (ac.state === 'suspended') { try { await ac.resume(); } catch (e) { /* 有的 WebView 不给 resume，照常录 */ } }
          if (stale() || cancelled) { dropOwn(); return; }
          // resume() 期间用户可能已经松手：此刻 recording 还是 false，stop() 会直接 no-op ——
          // 不在这里拦下的话麦克风会在松手后继续录到 60 秒上限，还把一段环境噪音整段送去识别
          if (userReleased()) {
            dropOwn();
            if (cb.onEnd) cb.onEnd({ failed: false, text: '' });
            return;
          }
          stream = mic;
          ctx = ac;
          const source = ac.createMediaStreamSource(mic);
          node = ac.createScriptProcessor(4096, 1, 1);
          proc = node;
          chunks = [];
          node.onaudioprocess = (ev) => {
            const data = ev.inputBuffer.getChannelData(0);
            chunks.push(new Float32Array(data));
            // 流式缓冲从录音一开始就要攒：会话要等一次网络往返才建好，
            // 等有会话才攒的话，开头几个字就永远送不到流式服务（实时文字会从半句开始）
            streamBuf.push(downsample(new Float32Array(data), ac.sampleRate, 16000));
            // 按字节封顶（约 250KB）而不是段数：48kHz 下每段约 5460 字节，300 段就是 1.6MB，
            // 超过路由单片 1MB 上限会被 400 打断、这一轮边说边出字就断了
            let bufBytes = 0;
            for (const seg of streamBuf) bufBytes += seg.length;
            while (bufBytes > 250 * 1024 && streamBuf.length > 1) bufBytes -= streamBuf.shift().length;
            // 音量给浮层画波形用：每秒算十几次就够，别每个缓冲都算
            const now = Date.now();
            if (cb.onLevel && now - lastLevelAt > 90) {
              lastLevelAt = now;
              let sum = 0;
              for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
              cb.onLevel(Math.min(1, Math.sqrt(sum / Math.max(1, data.length)) * 4));
            }
          };
          source.connect(node);
          node.connect(ac.destination);
          setState(true);
          // 优先用自建的流式服务（边说边出字、音频不出 NAS）；拿不到会话就退回「累积上传」
          try {
            const r = await postJson('/api/ai/asr/stream', { op: 'start' });
            // 收工 / 取消 / 换了一轮：finish() 不自增 session，所以 stale() 仍是 false ——
            // 不看 recording 的话这里会把 streamTimer / autoStop 建在 cleanup() 之后：
            // 泄漏的 autoStop 60 秒后会把用户正在进行的新一轮录音掐断并上传，泄漏的 interval 与新一轮并存
            if (stale() || cancelled || !recording) {
              if (r && r.ok && r.session) postJson('/api/ai/asr/stream', { op: 'cancel', session: r.session }).catch(() => {});
              dropOwn();
              return;
            }
            if (r && r.ok && r.session) {
              streamSession = r.session;
              finalSource = r.finalSource === 'model' ? 'model' : 'local';
              streamTimer = setInterval(flushStream, ASR_STREAM_MS);
            }
          } catch (e) { /* 没有流式服务 */ }
          if (stale() || cancelled || !recording) { dropOwn(); return; }
          if (!streamSession) startCumulativeLive();
          autoStop = setTimeout(() => { if (recording) finish(true); }, ASR_MAX_MS);
        } catch (e) {
          if (stale()) return; // 新一轮已经接手：别把新一轮的录音清掉
          cleanup();
          setState(false);
          // 只有真被拒才是「需要麦克风权限」：没麦克风 / 被占用照实说，别把用户引到权限设置里白折腾
          const name = (e && e.name) || '';
          if (name === 'NotFoundError' || name === 'DevicesNotFoundError') { if (cb.onError) cb.onError('audio-capture'); }
          else if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') { if (cb.onError) cb.onError('not-allowed'); }
          else if (cb.onError) cb.onError('asr:' + ((e && e.message) || name || '录音启动失败'));
        }
      },
      stop() { if (recording) finish(true); },
      // 上滑取消：录音直接丢弃，不上传
      cancel() { cancelled = true; if (recording) finish(false); },
    };
  }

  /**
   * 统一的语音输入：按顺序试「浏览器 Web Speech → 壳里的原生插件 → 录音上传识别」，
   * 前一个失败就自动换下一个——用户只按一次；全部失败才把最后一个的错误报出去。
   * 用户实测：这台手机的系统语音服务对原生插件直接报错，WebView 的 Web Speech 也被拒，
   * 所以最后一定要留「录音上传」这条不依赖系统语音服务的路。
   * @param {object} [cb] onStateChange(on) / onResult(text，识别过程中会多次刷新) /
   *   onLevel(0..1，录音引擎才有) / onError(code) / onEnd({failed,text,cancelled}) / onEngine(name,index)
   * @returns {{listening:boolean, start:()=>void, stop:()=>void, cancel:()=>void}}
   */
  function createSpeechInput(cb = {}) {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const plugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SpeechRecognition;
    const factories = [];
    if (SR) factories.push({ name: 'web', make: (w) => createWebSpeechInput(w) });
    if (plugin) factories.push({ name: 'native', make: (w) => createNativeSpeechInput(plugin, w, null) });
    factories.push({ name: 'asr', make: (w) => createAsrInput(w, () => w.stopRequested) });
    const last = factories.length - 1;

    const impls = [];
    // 引擎 i 被淘汰（已接力给下一个）后，它后续的 onEnd / onStateChange 不再上抛。
    // 按引擎记而不是一个全局开关：接力成功的那个引擎（多半是夹在中间的 native）结束时必须能上抛，
    // 否则文字永远不进输入框、浮层不关、按钮停在「松开 结束」
    const superseded = [];
    let active = null;
    let cancelled = false;
    let stopRequested = false; // 用户已经松手：之后引擎再报错就别接力开录音了
    const broken = loadBroken(); // 引擎名 → 冷却到期时间
    const markBroken = (name) => { broken[name] = Date.now() + BROKEN_MS; saveBroken(broken); };
    const markOk = (name) => { if (broken[name]) { delete broken[name]; saveBroken(broken); } };
    const wrap = (i) => ({
      onStateChange: (on) => { if (!superseded[i] && cb.onStateChange) cb.onStateChange(on); },
      onResult: (t) => { if (!cancelled) { markOk(factories[i].name); if (cb.onResult) cb.onResult(t); } },
      onLevel: (lv) => { if (!cancelled && cb.onLevel) cb.onLevel(lv); },
      // 取消后一个回调都不该再上抛：界面已经自己收摊，迟到的结果只会把文字填进输入框、关掉浮层
      onEnd: (info) => { if (!cancelled && !superseded[i] && cb.onEnd) cb.onEnd(info); },
      // 引擎自己问「用户是不是已经松手了」：录音上传引擎在等麦克风授权时只能靠这个信号
      get stopRequested() { return stopRequested; },
      onError: (code) => {
        if (cancelled) return;
        if (i < last) {
          // 硬失败（含插件原样抛出来的英文报错）就冷却：下次按下直接跳过它，不再白等
          if (!SOFT_ERRORS.has(String(code))) markBroken(factories[i].name);
          if (stopRequested) {
            // 用户已经松手了：这条引擎链没录到东西，别再开录音，直接报错收场
            if (cb.onError) cb.onError('released-early');
            return;
          }
          // 换下一个引擎接着试；被淘汰的这个引擎后续的 onend 不再往上传
          superseded[i] = true;
          active = impls[i + 1] || (impls[i + 1] = factories[i + 1].make(wrap(i + 1)));
          if (cb.onEngine) cb.onEngine(factories[i + 1].name, i + 1);
          Promise.resolve(active.start()).catch(() => {});
          return;
        }
        if (cb.onError) cb.onError(code);
      },
    });
    return {
      get listening() { return !!(active && active.listening); },
      start() {
        cancelled = false;
        stopRequested = false;
        superseded.length = 0; // 新一轮按下：impl 是复用的，上一轮被淘汰的引擎这次要重新算
        // 冷却中的引擎直接跳过；最后一个（录音上传）永远保留
        const now = Date.now();
        const first = factories.findIndex((f, i) => i === last || !(broken[f.name] > now));
        active = impls[first] || (impls[first] = factories[first].make(wrap(first)));
        if (cb.onEngine) cb.onEngine(factories[first].name, first);
        active.start();
      },
      stop() { stopRequested = true; if (active) active.stop(); },
      /** 上滑取消：丢弃当前录音，也不再接力到下一个引擎 */
      cancel() {
        cancelled = true;
        if (active && active.cancel) active.cancel();
      },
    };
  }
  window.hlSpeech = createSpeechInput;
  window.hlSpeechError = speechErrorText;

  /**
   * 语音自检：把「这台设备上语音到底卡在哪一步」原样打出来（设置 → 运行信息里点按钮触发）。
   * 会真的占用麦克风约 3 秒。输出是纯文本，方便用户截图发回。
   * @returns {Promise<string>}
   */
  async function speechDiag() {
    const lines = [];
    const cap = window.Capacitor && window.Capacitor.Plugins;
    lines.push('壳：' + (cap ? '是' : '否（浏览器）'));
    if (cap && cap.App && typeof cap.App.getInfo === 'function') {
      try { const info = await cap.App.getInfo(); lines.push(`App 版本：${info.version}（build ${info.build}）`); } catch (e) { lines.push('App 版本：取不到（' + e.message + '）'); }
    }
    const plugin = cap && cap.SpeechRecognition;
    lines.push('原生语音插件：' + (plugin ? '有' : '没有'));
    if (plugin) {
      for (const [name, fn] of [['available', () => plugin.available()], ['checkPermissions', () => plugin.checkPermissions()]]) {
        try { lines.push(`${name}：${JSON.stringify(await fn())}`); } catch (e) { lines.push(`${name} 抛错：${e.message}`); }
      }
      // 真跑一次：3 秒内看 start() 返回什么、收到哪些事件
      const events = [];
      const handles = [];
      try {
        handles.push(await plugin.addListener('partialResults', (d) => events.push('partial:' + JSON.stringify(d).slice(0, 80))));
        handles.push(await plugin.addListener('listeningState', (d) => events.push('state:' + JSON.stringify(d))));
        const started = await Promise.race([
          plugin.start({ language: 'zh-CN', partialResults: false, popup: false, maxResults: 1 })
            .then((r) => 'start 返回 ' + JSON.stringify(r))
            .catch((e) => 'start 抛错 ' + (e && e.message)),
          new Promise((r) => setTimeout(() => r('start 3 秒内没返回'), 3000)),
        ]);
        lines.push(started);
      } catch (e) {
        lines.push('识别抛错：' + (e && e.message));
      }
      lines.push('收到的事件：' + (events.join(' | ') || '（一个都没有）'));
      try { Promise.resolve(plugin.stop()).catch(() => {}); } catch (e) { /* 不管 */ }
      handles.forEach((h) => { try { h.remove(); } catch (e) { /* 不管 */ } });
    }
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    lines.push('Web Speech：' + (SR ? '有' : '没有'));
    if (SR) {
      // 也真跑一次：WebView 的 Web Speech 与原生插件走的未必是同一条路，得实测
      const probe = await new Promise((resolve) => {
        let timer = null;
        let got = '';
        const done = (msg) => { if (timer) clearTimeout(timer); resolve(msg); };
        try {
          const r = new SR();
          r.lang = 'zh-CN';
          r.interimResults = true;
          r.maxAlternatives = 1;
          r.onresult = (ev) => { got = (ev.results[0] && ev.results[0][0] && ev.results[0][0].transcript) || ''; };
          r.onerror = (ev) => done('报错 ' + ((ev && ev.error) || '未知'));
          r.onend = () => done(got ? '有结果：' + got : '结束但没有结果');
          r.start();
          timer = setTimeout(() => {
            try { r.stop(); } catch (e) { /* 已经停了 */ }
            done('3 秒内没有结果也没有报错' + (got ? '（中间结果：' + got + '）' : ''));
          }, 3000);
        } catch (e) { done('start 抛错 ' + (e && e.message)); }
      });
      lines.push('Web Speech 试识别：' + probe);
    }
    try {
      const st = await navigator.permissions.query({ name: 'microphone' });
      lines.push('浏览器麦克风权限：' + st.state);
    } catch (e) { lines.push('浏览器麦克风权限：查不到（' + e.message + '）'); }
    // 「录音上传」这条路的前提：浏览器能不能真的拿到麦克风（真开一次再立刻关掉）。
    // 权限是 prompt 时这里会弹授权框；系统有悬浮窗时会弹「请关闭气泡或叠加层」并失败
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      try {
        const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
        mic.getTracks().forEach((t) => t.stop());
        lines.push('浏览器录音（getUserMedia）：可用');
      } catch (e) {
        lines.push('浏览器录音（getUserMedia）：失败 ' + ((e && e.name) || '') + ' ' + ((e && e.message) || ''));
      }
    } else if (!window.isSecureContext) {
      lines.push('页面不是安全上下文（http://）：浏览器不提供麦克风，语音输入整体不可用；请改用 https 或 localhost');
    } else {
      lines.push('浏览器录音（getUserMedia）：这个浏览器不支持');
    }
    lines.push('UA：' + navigator.userAgent);
    // 服务端语音转文字：发 1 秒静音试一次（能看出接口通不通、模型名对不对）
    try {
      const silent = encodeWav(new Float32Array(16000), 16000);
      const r = await postJson('/api/ai/asr', { audio: await blobToDataUrl(silent), language: 'zh' });
      lines.push('服务端语音转文字：' + (r && r.ok ? `可用（返回「${r.text || '空'}」）` : `不可用：${(r && r.error) || '未知错误'}`));
    } catch (e) { lines.push('服务端语音转文字：请求失败 ' + (e && e.message)); }
    return lines.join('\n');
  }
  window.hlSpeechDiag = speechDiag;

  /** 非 JSON 响应（多半是登录过期 / 权限页）时说清状态码与大概原因，别只丢一句「服务器返回异常」 */
  function httpErrorText(status) {
    const why = status === 401 ? '未登录或会话已过期'
      : status === 403 ? '没有权限（你在该账本中可能只有只读权限）'
      : status === 404 ? '接口不存在'
      : status === 413 ? '内容太大'
      : status === 429 ? '操作太频繁，请稍后再试'
      : status >= 500 ? '服务器内部错误'
      : '';
    return why ? '服务器返回异常（' + status + '）：' + why : '服务器返回异常（' + status + '）';
  }

  async function postJson(url, body, timeoutMs = 90000) {
    // 断网 / 超时 / 被拦截时 fetch 会 reject：调用方统一按 r.ok 分支，
    // 没有这层兜底的话按钮会永远停在「导入中…」「保存中…」，用户只能刷新页面
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf, Accept: 'application/json' },
        body: JSON.stringify(body || {}),
        signal: ctl.signal,
      });
    } catch (e) {
      return { ok: false, error: e && e.name === 'AbortError' ? '请求超时，请稍后重试' : '网络异常，请检查网络后重试' };
    } finally {
      clearTimeout(timer);
    }
    let data;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!data || typeof data !== 'object') data = { ok: false, error: httpErrorText(res.status) };
    if (!res.ok && !data.error) data.error = httpErrorText(res.status);
    // 带上状态码：调用方要能区分「服务端 5xx（结果不确定）」与「参数错误（确定失败）」
    data.httpStatus = res.status;
    // 会话过期：401 一律跳登录页。原来的判据是「401 的 JSON 里带 redirect」，
    // 但 requireLogin 对非 XHR / Accept 不含 application/json 的请求回的是 302 → 登录页 HTML，
    // body 解析不出 redirect，用户就被困在失效页面上（只看到一句「未登录或会话已过期」），
    // 只能自己改地址栏。postJson 的调用点全是登录后的接口（AI / 导入 / 备份 / 头像 / 流水），
    // 401 就是会话过期，不存在「登录接口自己 401」的情况。
    if (res.status === 401) {
      window.location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search);
      return data;
    }
    // 其余失败响应里带 redirect 的照旧跳（成功响应里的 redirect 是给页面自己用的，不动）
    if (!res.ok && data.redirect) window.location.href = data.redirect;
    return data;
  }

  /* ============================ 记账表单 ============================ */
  function initTxnForm() {
    const form = $('#txn-form');
    if (!form) return;

    // 类型切换由模板内联脚本统一处理（主类型 + 更多类型都写 #f-type）。
    // 这里原先还有一份只绑主类型的副本：两套实现互相覆盖，且「更多类型」漏写隐藏域会记错类型。

    // 分类选择：约 200 个按钮，原来每个都挂一个监听、点一下再全量重写一遍 class 与 aria-pressed。
    // 改成在表单上委托一个监听 + 只改「上一个选中项」和「当前项」两个元素。
    let lastCat = null;
    form.addEventListener('click', (e) => {
      const item = e.target.closest('.cat-item');
      if (!item) return;
      e.preventDefault();
      $('#f-category').value = item.dataset.id;
      // 选中状态原来只有 class：读屏看不出选了哪个分类。
      // 上一个选中项可能来自服务端预渲染或模板内联脚本（切收支类型时会清空），所以以 DOM 为准
      const prev = lastCat && lastCat.classList.contains('selected') ? lastCat : form.querySelector('.cat-item.selected');
      if (prev && prev !== item) {
        prev.classList.remove('selected');
        prev.setAttribute('aria-pressed', 'false');
      }
      item.classList.add('selected');
      item.setAttribute('aria-pressed', 'true');
      lastCat = item;
      const hint = $('#cat-hint');
      if (hint) hint.textContent = item.dataset.path || item.dataset.name || '';
    });

    // 窄屏下保存卡排在分类栅格**之前**（initTxnSaveOrder）：填完金额就看到保存按钮，很容易没选分类直接存成
    // 「未分类」。保存卡上显示当前分类 + 「去选择」按钮，并在没选分类时拦一下让人自己决定。
    const saveCatRow = $('#save-cat-row');
    const saveCatName = $('#save-cat-name');
    const syncSaveCat = () => {
      if (!saveCatName) return;
      const wrap = $('#f-cat-wrap');
      const needCat = !(wrap && wrap.classList.contains('hidden'));   // 转账 / 余额调整不需要分类
      if (saveCatRow) saveCatRow.classList.toggle('hidden', !needCat);
      const sel = form.querySelector('.cat-item.selected');
      const hidden = $('#f-category');
      saveCatName.textContent = sel ? (sel.dataset.path || sel.dataset.name || '已选择') : (hidden && hidden.value ? '已选择' : '未选择');
    };
    syncSaveCat();
    // 类型切换由模板内联脚本处理（它会清空分类），延后一拍再同步
    form.addEventListener('click', (e) => {
      if (e.target.closest('.cat-item') || e.target.closest('[data-type]')) setTimeout(syncSaveCat, 0);
    });
    const saveCatGo = $('#save-cat-go');
    if (saveCatGo) {
      saveCatGo.addEventListener('click', () => {
        const wrap = $('#f-cat-wrap');
        if (wrap) wrap.scrollIntoView({ block: 'start' });
      });
    }

    // 分类搜索：两三百个分类一次铺开（实测手机上从 2100px 铺到 4500px），找「停车」「猫粮」要滚很久。
    // 只隐藏不匹配的项（清空输入即恢复），不改动 DOM 顺序，键盘与读屏的顺序也不变
    const catSearch = $('#cat-search');
    const catEmpty = $('#cat-search-empty');
    if (catSearch) {
      const applyCatFilter = () => {
        const q = String(catSearch.value || '').trim().toLowerCase();
        let shown = 0;
        form.querySelectorAll('.cat-section').forEach((sec) => {
          const secHidden = sec.classList.contains('hidden');
          sec.querySelectorAll('.cat-group').forEach((g) => {
            let hits = 0;
            g.querySelectorAll('.cat-item').forEach((it) => {
              const text = `${it.dataset.path || ''} ${it.dataset.name || ''} ${it.textContent || ''}`.toLowerCase();
              const hit = !q || text.includes(q);
              it.classList.toggle('hidden', !hit);
              if (hit) hits++;
            });
            g.classList.toggle('hidden', hits === 0);
            if (!secHidden) shown += hits;
          });
        });
        if (catEmpty) catEmpty.classList.toggle('hidden', shown > 0 || !q);
      };
      catSearch.addEventListener('input', applyCatFilter);
      // 切换收支类型会显示另一个 cat-section：延后一拍重新过滤一遍
      form.addEventListener('click', (e) => {
        if (e.target.closest('[data-type]')) setTimeout(applyCatFilter, 0);
      });
    }
    form.addEventListener('submit', (e) => {
      const wrap = $('#f-cat-wrap');
      if (!wrap || wrap.classList.contains('hidden')) return;
      const hidden = $('#f-category');
      if (hidden && String(hidden.value).trim()) return;
      if (!window.confirm('还没选分类，这笔会记成「未分类」。确定保存吗？')) {
        e.preventDefault();
        // 未保存守卫在 capture 阶段已经把 submitting 置真：这里撤回提交要把它重新武装起来，
        // 否则之后点链接不再提示，填了一半的内容会静默丢掉
        if (typeof window.hlUnsavedRearm === 'function') window.hlUnsavedRearm();
      }
    });

    // 分账行
    const splitWrap = $('#split-rows');
    const addSplit = $('#add-split');
    // 实时显示「已分摊 X / 金额 Y」：超额 / 缺额以前只有提交后服务端才报，用户不知道差多少
    const splitHint = $('#split-hint');
    const num = (v) => { const n = Number(String(v || '').replace(/[,，\s¥￥元]/g, '')); return Number.isFinite(n) ? n : NaN; };
    function updateSplitHint() {
      if (!splitHint || !splitWrap) return;
      let sum = 0;
      let rows = 0;
      $$('.split-row', splitWrap).forEach((r) => {
        const inp = $('input[name="split_amount"]', r);
        const v = num(inp && inp.value);
        if (v > 0) { sum += v; rows++; }
      });
      if (!rows) { splitHint.textContent = ''; return; }
      const total = num(($('#f-amount') || {}).value);
      const sumText = sum.toFixed(2);
      if (!(total > 0)) { splitHint.textContent = `已分摊 ${sumText}（还没填总金额）`; return; }
      const left = Math.round((total - sum) * 100) / 100;
      splitHint.textContent = left === 0
        ? `已分摊 ${sumText}，与金额一致`
        : left > 0 ? `已分摊 ${sumText}，还差 ${left.toFixed(2)}` : `已分摊 ${sumText}，超出 ${(-left).toFixed(2)}`;
      splitHint.style.color = left < 0 ? 'var(--expense)' : '';
    }
    if (splitWrap) {
      splitWrap.addEventListener('input', updateSplitHint);
      splitWrap.addEventListener('click', (e) => { if (e.target.closest('.del-split')) setTimeout(updateSplitHint, 0); });
      const amtEl = $('#f-amount');
      if (amtEl) amtEl.addEventListener('input', updateSplitHint);
      // 提示文本每次按键都变，挂在 live region 上会打断读屏的输入回显：改成离开输入框时播报一次
      const form = splitWrap.closest('form');
      if (form) {
        form.addEventListener('focusout', (e) => {
          if (!e.target || !e.target.closest || !e.target.closest('#split-rows, #f-amount')) return;
          const say = $('#split-say');
          if (say) say.textContent = (splitHint ? splitHint.textContent : '').trim();
        });
      }
    }
    function bindSplitRow(row) {
      const del = $('.del-split', row);
      if (del) del.addEventListener('click', () => row.remove());
    }
    $$('.split-row', splitWrap).forEach(bindSplitRow);
    if (addSplit && splitWrap) {
      addSplit.addEventListener('click', (e) => {
        e.preventDefault();
        const row = document.createElement('div');
        row.className = 'row split-row mb8';
        // 不用 placeholder（界面不举示例、不占位提示）：这两格在紧凑行里没有可见 label，用 aria-label 顶上
        row.innerHTML = '<input type="text" name="split_name" aria-label="分摊人" style="flex:1">' +
          '<input type="text" name="split_amount" aria-label="分摊金额" inputmode="decimal" style="flex:1">' +
          '<button type="button" class="btn btn-sm btn-ghost del-split" aria-label="删掉这一行">✕</button>';
        splitWrap.appendChild(row);
        bindSplitRow(row);
      });
    }

    // 一键均摊
    const avgBtn = $('#split-average');
    if (avgBtn) {
      avgBtn.addEventListener('click', (e) => {
        e.preventDefault();
        const total = Math.round(parseFloat(($('#f-amount') || {}).value || 0) * 100);
        const rows = $$('.split-row', splitWrap);
        if (!rows.length || !total) return toast('请先填写金额并添加成员', 'warn');
        const per = Math.floor(total / rows.length);
        let rest = total - per * rows.length;
        rows.forEach((r) => {
          const inp = $('input[name="split_amount"]', r);
          if (inp) { const v = per + (rest > 0 ? 1 : 0); if (rest > 0) rest--; inp.value = (v / 100).toFixed(2); }
        });
        updateSplitHint();
      });
    }

    // 金额输入：只允许数字与负号（余额调整要能填负数；服务端对非 adjust 类型会取绝对值）
    const amt = $('#f-amount');
    if (amt) {
      amt.addEventListener('input', () => {
        // 保留逗号：原来把逗号也剥掉，「12,50」会被静默变成 1250（欧洲式小数点写法正是这么写的）。
        // 服务端的 cleanAmount 本来就只认「三位一组」的千分位，非法写法让它报错比在这里改写数字安全。
        const v = amt.value.replace(/[^\d.,-]/g, '');
        // 只在真需要剥离时赋值：每次按键都重写 value 会把光标移到末尾，
        // 中间编辑（把 1500.00 改成 15000.00 要点到 15 后面）被打断
        if (v === amt.value) return;
        const pos = amt.selectionStart;
        amt.value = v;
        if (pos != null) { const q = Math.min(pos, v.length); amt.setSelectionRange(q, q); }
      });
      // 不自动 focus：手机上会弹键盘把面板顶掉一半（用户 2026-12-20 明确要求）
    }

    // 提交防重复。这里是 target 阶段、跑在全局守卫（document 冒泡阶段）之前：禁掉之后守卫看到 disabled 就 return，
    // 不会给按钮打 data-hl-guarded 标记，后退时页面从 bfcache 还原就会永远停在「保存中…」。所以自己打标记。
    form.addEventListener('submit', (e) => {
      // 被前面的确认拦下（「还没选分类，确定保存吗？」点了取消）：不能把按钮留在「保存中…」，
      // 否则用户只能整页刷新，填了一半的内容全丢
      if (e.defaultPrevented) return;
      const btn = $('#submit-btn');
      if (btn) { btn.dataset.hlGuarded = '1'; btn.disabled = true; btn.textContent = '保存中…'; }
    });
    // 编辑页 / 校验失败重渲染回来时提示区是空的：初始化跑一次，一打开就看得到「已分摊 X，还差 Y」
    updateSplitHint();
  }

  /* ============================ 记账日历 ============================ */
  function initCalendar() {
    // 窄屏下当天明细排在日历和热力图下面：点完日期页面重载后要滚过去，否则看着像没反应
    if (!new URLSearchParams(location.search).has('date')) return;
    const detail = $('#cal-day-detail');
    if (detail && window.matchMedia('(max-width: 820px)').matches) detail.scrollIntoView({ block: 'start' });
  }

  /* ============================ 账单导入 ============================ */
  function initImportPage() {
    const zone = $('#import-dropzone');
    if (!zone) return;
    const input = $('#import-file');
    const preview = $('#import-preview');
    const state = { token: null };

    /** 没入库 / 没写付款账户的明细表：带订单号，用户才能照着去账单详情里查 */
    function failedRowsCard(rows, title, total, notice) {
      let h = '<div class="card"><div class="card-head"><h2>' + esc(title) + '</h2><span class="chip">' + (total || rows.length) + ' 条</span></div>';
      // notice 走 esc()：这张卡片是拼进 innerHTML 的，将来传服务端数据时这里就是现成的 XSS 口子
      h += '<div class="notice mb12">' + esc(notice) + '</div>';
      h += '<div class="scroll-x"><table class="table"><thead><tr><th>日期</th><th class="num">金额</th><th>商家/说明</th><th>订单号</th><th>原因</th></tr></thead><tbody>';
      rows.forEach((r) => {
        h += '<tr><td class="nowrap">' + esc(r.txn_date) + '</td>' +
          '<td class="num amount">' + money(r.amount_cents) + '</td>' +
          '<td>' + esc(r.merchant || '—') + '</td>' +
          '<td class="small muted">' + esc(r.order_no || '—') + '</td>' +
          '<td class="small muted">' + esc(r.reason || '') + '</td></tr>';
      });
      h += '</tbody></table></div>';
      if ((total || rows.length) > rows.length) h += '<p class="small muted mt8">仅列出前 ' + rows.length + ' 条。</p>';
      h += '</div>';
      return h;
    }

    // 解析大文件要几秒：期间再选一个文件，两个响应谁后到谁覆盖 state.token 与预览。
    // 序号保证只有最后一次选择的结果生效，否则用户核对的是 B 的明细、提交入账的却是 A。
    let seq = 0;
    async function handle(file) {
      if (!file) return;
      // 提交在途时不换文件：commit 的闭包还持有旧预览里的按钮与容器，响应回来会把结果插进
      // 新文件的预览里，或者直接跳转把刚选的第二个文件打断
      const commitBtn = document.querySelector('#imp-commit');
      // 已结算（结果不确定 / 预览已过期 / 已导入）的按钮仍然 disabled，但不能再拦「重新选文件」——
      // 否则文案让人重新上传、界面却做不到，只能整页刷新（刷新后预览与令牌全丢）
      if (commitBtn && commitBtn.disabled && !commitBtn.dataset.settled) {
        // 原来静默 return：上传区照旧写着「把账单文件拖到这里」，用户选完文件页面毫无变化，只能反复试
        toast('正在导入上一个文件，请等它完成后再换文件', 'warn');
        return;
      }
      if (file.size > 20 * 1024 * 1024) return toast('文件请小于 20MB', 'warn');
      const my = ++seq;
      preview.innerHTML = '<div class="card"><span class="muted">正在解析账单文件…</span></div>';
      // 状态行写进 live region（#import-status）：整张预览挂 aria-live 会念几百行
      const statusEl = $('#import-status');
      if (statusEl) statusEl.textContent = '正在解析账单文件…';
      try {
        const dataUrl = await fileToDataUrl(file);
        const res = await postJson('/api/import/preview', { dataUrl, fileName: file.name });
        if (my !== seq) return; // 期间又选了别的文件：这次的结果作废，别覆盖新选择
        if (!res.ok) throw new Error(res.error);
        state.token = res.token;
        const statusEl3 = $('#import-status');
        if (statusEl3) statusEl3.textContent = '解析完成，共 ' + res.count + ' 条';
        renderPreview(res);
      } catch (e) {
        if (my !== seq) return;
        preview.innerHTML = '<div class="flash error">解析失败：' + esc(e.message) + '</div>';
        const statusEl2 = $('#import-status');
        if (statusEl2) statusEl2.textContent = '解析失败：' + (e && e.message ? e.message : '未知错误');
      }
    }

    function renderPreview(res) {
      let html = '<div class="card">';
      html += '<div class="card-head"><h2>解析结果</h2><span class="chip primary">' + esc(res.sourceLabel) + '</span>' +
        '<span class="chip">编码 ' + esc(res.encoding) + '</span><span class="chip">共 ' + res.count + ' 条</span></div>';
      html += '<div class="grid grid-4 mb16">' +
        '<div class="stat"><div class="label">支出合计</div><div class="value amount expense">' + money(res.stat.expense) + '</div>' +
        (res.estimatedDup && res.statNew ? '<div class="delta">扣掉重复后新增 ' + money(res.statNew.expense) + '</div>' : '') + '</div>' +
        '<div class="stat"><div class="label">收入合计</div><div class="value amount income">' + money(res.stat.income) + '</div>' +
        (res.estimatedDup && res.statNew ? '<div class="delta">扣掉重复后新增 ' + money(res.statNew.income) + '</div>' : '') + '</div>' +
        '<div class="stat"><div class="label">转账合计</div><div class="value amount neutral">' + money(res.stat.transfer) + '</div></div>' +
        '<div class="stat"><div class="label">时间范围</div><div class="value tiny" style="font-size:13px">' + esc(res.stat.minDate || '—') + '<br>' + esc(res.stat.maxDate || '—') + '</div></div>' +
      '</div>';
      // 解析阶段发现的问题（缺收/支列、绑错列、日期口径）：确认导入前必须让用户看见
      if (res.warnings && res.warnings.length) {
        html += '<div class="flash warn mb12">' + res.warnings.map((w) => '<div>' + esc(w) + '</div>').join('') + '</div>';
      }
      // 每个字段取自哪一列：绑错列时这里一眼能看出来（原来只显示解析后的结果，绑错了也无从察觉）
      if (res.binding) {
        const col = (key, name) => (res.binding[key] ? name + ' ← ' + esc(res.binding[key]) : name + ' ← 未找到');
        const dir = res.binding.splitAmounts ? '收/支 ← 由两列金额决定' : col('direction', '收/支');
        html += '<div class="notice mb12">列对应：' + [
          col('date', '日期'), dir, col('amount', '金额'), col('merchant', '商家'), col('account', '账户'),
        ].join(' · ') + '</div>';
      }
      if (res.skipped) html += '<div class="notice mb12">已自动跳过 ' + res.skipped + ' 条（状态为已关闭 / 交易关闭 / 已退款 / 全额退款 / 退款成功 / 失败 / 已撤销 / 已取消 / 待付款 / 待收货 / 银行处理中 / 已退回的记录）不参与导入。</div>';
      if (res.invalid) html += '<div class="notice mb12">另有 ' + res.invalid + ' 条金额或日期无法识别，未参与导入。</div>';
      // 格式丢弃的行（列数不够 / 只剩分隔符）原来完全不可见：用户以为文件里每一行都进了预览
      if (res.dropped) html += '<div class="notice mb12">另有 ' + res.dropped + ' 条格式不完整（列数不够或只有分隔符），未参与导入；文件共 ' + (res.fileRows || 0) + ' 行。</div>';
      html += '<div class="row mb12"><label class="check"><input type="checkbox" id="imp-auto-acc" checked> 自动创建缺失的支付账户</label>' +
        '<label class="small muted">未识别出支付账户的记录记入：<select id="imp-default-acc">' +
        '<option value="">不导入（记为失败）</option>' +
        (res.accounts || []).map((a) => '<option value="' + Number(a.id) + '">' + esc(a.name) + '</option>').join('') +
        '</select></label>' +
        '<span class="spacer"></span>' +
        // 按钮上的条数不能把「已经在账本里」的重复行算进去：全重复的文件原来显示「确认导入 120 条」然后入 0 笔
        '<button class="btn btn-primary" id="imp-commit"></button></div>';
      html += '</div>';

      if (res.neutralCount) {
        html += '<div class="card">';
        html += '<div class="card-head"><h2>「不计收支」记录</h2><span class="chip">' + res.neutralCount + ' 条</span></div>';
        html += '<div class="notice mb12">提现、充值、零钱通转出等记录属于<b>账户之间搬钱</b>，导入后会记成转账、不计入收支统计。' +
          '默认一并导入（账单每一行都要入库），取消勾选才会跳过这 ' + res.neutralCount + ' 条。</div>';
        html += '<div class="row mb12"><label class="check"><input type="checkbox" id="imp-include-neutral" checked> 一并导入这 ' + res.neutralCount + ' 条「不计收支」记录（记作账户间转账）</label></div>';
        // 两端账户按账单语义推：推不出可靠两端的宁可不入库，也不把方向记反
        const risky = res.neutralSample.filter((r) => r.guess_to_status && r.guess_to_status !== 'matched');
        if (risky.length) {
          const willCreate = risky.filter((r) => r.guess_to_status === 'new').length;
          // 只缺转出一侧的行：提交时选了「默认账户」就会兜底入库（importers.js 的 fallbackAccountId），
          // 预览不能写成「跳过」—— 那就是所见非所得
          const needDefault = risky.filter((r) => r.guess_to_status === 'no-from').length;
          const willSkip = risky.length - willCreate - needDefault;
          html += '<div class="notice mb12">' +
            (willCreate ? '其中 ' + willCreate + ' 条会先自动新建一个同名理财账户再入库；' : '') +
            (needDefault ? '另外 ' + needDefault + ' 条<b>转出账户不明</b>：在上面选了「默认账户」就会记到它上面（标「猜的」），不选则不入库；' : '') +
            (willSkip ? '剩下 ' + willSkip + ' 条<b>不会入库</b>：两端对不上账户、两端是同一账户，或不是本人账户付的钱——' +
              '方向记反比不记更糟，所以跳过。' : '') +
            '</div>';
        }
        html += '<div class="scroll-x"><table class="table"><thead><tr><th>日期</th><th class="num">金额</th><th>说明</th><th>转出</th><th>转入</th></tr></thead><tbody>';
        res.neutralSample.forEach((r) => {
          const st = r.guess_to_status;
          const mark = st === 'new' ? ' <span class="chip warn">需新建</span>'
            : st === 'same' ? ' <span class="chip expense">两边相同·跳过</span>'
            : st === 'unresolved' ? ' <span class="chip expense">对不上账户·跳过</span>'
            : st === 'no-from' ? ' <span class="chip warn">转出账户不明·选默认账户可入库</span>'
            : st === 'skip' ? ' <span class="chip">不记入本账本</span>' : '';
          html += '<tr><td class="nowrap">' + esc(r.txn_date) + '</td>' +
            '<td class="num amount neutral">' + money(r.amount_cents) + '</td>' +
            '<td>' + esc(r.merchant || r.note || '—') + '</td>' +
            '<td class="small muted">' + esc(r.guess_from_account || '—') + '</td>' +
            '<td class="small muted">' + esc(r.guess_to_account || '—') + mark + '</td></tr>';
        });
        html += '</tbody></table></div>';
        if (res.neutralCount > res.neutralSample.length) {
          html += '<p class="small muted mt8">仅预览前 ' + res.neutralSample.length + ' 条，导入时会包含全部 ' + res.neutralCount + ' 条。</p>';
        }
        html += '</div>';
      }

      // 账单里没写付款账户的行：先列出来，用户可以照着订单号去 App 的账单详情里查真实付款方式
      if (res.noAccount && res.noAccount.length) {
        html += failedRowsCard(res.noAccount.map((r) => ({ ...r, reason: '账单没写付款账户' })),
          '没写付款账户的记录', res.noAccountCount,
          '这些行账单里没写付款账户：选了默认账户就落到默认账户，没选就不入库。' +
          '支付宝 / 微信 App 的账单详情页能看到真实付款方式（导出文件里常没有这一列），照着订单号查到后可以补记。');
      }

      html += '<div class="card">';
      html += '<div class="card-head"><h2>将导入的明细</h2></div>';
      // 重复导入同一份文件时，原来的预览显示「N 笔」而提交全部跳过（去重只在提交阶段做）
      // 条数与提交阶段同一份去重口径（见 importers.js 的 buildDupSet）：预览说几笔，提交就跳几笔
      if (res.estimatedDup) {
        // 用 .notice 而不是 .flash：.flash 是 sticky 的，同一张卡片里两条会停在同一个位置完全重叠，
        // 后一条把「已重复」那条整块盖住；而 initFlash 只处理页面加载时的提示，这两条永远不会被降级
        html += '<div class="notice warn mb12">其中 <b>' + res.estimatedDup + '</b> 笔已经在账本里了（日期、金额、商家、订单号、收支方向都对得上），' +
          '导入时会自动跳过，实际新增约 ' + Math.max(0, res.count - res.estimatedDup) + ' 笔。</div>';
      }
      if (res.guessedAccountCount) {
        html += '<div class="notice warn mb12">其中 <b>' + res.guessedAccountCount + '</b> 笔账单没写收/付款方式，' +
          '账户是从说明文字里猜的（标了「猜的」）：导入后请到明细里核对，猜错的改一下账户即可。</div>';
      }
      html += '<div class="scroll-x"><table class="table"><thead><tr><th>日期</th><th>类型</th><th class="num">金额</th><th>商家/说明</th><th>建议分类</th><th>账户</th></tr></thead><tbody>';
      res.sample.slice(0, 60).forEach((r) => {
        html += '<tr><td class="nowrap">' + esc(r.txn_date) + '</td>' +
          '<td><span class="chip ' + (r.type === 'income' ? 'income' : r.type === 'transfer' ? '' : 'expense') + '">' + esc(r.type_label) + '</span></td>' +
          '<td class="num amount ' + (r.type === 'income' ? 'income' : 'expense') + '">' + money(r.amount_cents) + '</td>' +
          '<td>' + esc(r.merchant || r.note || '—') + '</td>' +
          '<td class="small muted">' + esc(r.guess_category || '—') + '</td>' +
          '<td class="small muted">' + esc(r.guess_account || '—') +
            (r.guess_account_guessed ? ' <span class="chip warn" title="账单没写收/付款方式，这个账户是从说明文字里猜的">猜的</span>' : '') +
            (r.account_missing ? ' <span class="chip warn" title="账单写的这个账户在账本里没有：勾选「自动创建缺失的支付账户」会新建，否则这笔会落到默认账户或整行失败">账本里没有</span>' : '') +
            '</td></tr>';
      });
      html += '</tbody></table></div>';
      if (res.count > 60) html += '<p class="small muted mt8">仅预览前 60 条，导入时会包含全部 ' + res.count + ' 条。</p>';
      html += '</div>';
      preview.innerHTML = html;

      // 按钮条数只有一处口径（初始渲染与两个开关的 change 回调共用）：
      //   · 扣掉已经在账本里的重复行（estimatedDup）—— 全重复的文件原来显示「确认导入 120 条」然后入 0 笔
      //   · 没选默认账户时再扣掉「账单没写付款账户」的行（noAccountCount）—— 只有日期/金额/备注三列的通用 CSV
      //     原来显示「确认导入 N 条」点下去 0 条入库，而唯一的提示卡片渲染在按钮下方
      //   · 「不计收支」行按勾选状态算
      const commitCount = () => {
        const defAcc = $('#imp-default-acc');
        const neutralBox = $('#imp-include-neutral');
        const noDefault = !(defAcc && defAcc.value);
        const base = Math.max(0, res.count - (res.estimatedDup || 0) - (noDefault ? (res.noAccountCount || 0) : 0));
        const neutral = neutralBox && !neutralBox.checked ? 0 : (res.neutralCount || 0);
        return base + neutral;
      };
      const paintCommit = () => {
        const btn = $('#imp-commit');
        if (btn && !btn.dataset.settled && !btn.disabled) btn.textContent = '确认导入 ' + commitCount() + ' 条';
      };
      paintCommit();
      const neutralBox = $('#imp-include-neutral');
      if (neutralBox) neutralBox.addEventListener('change', paintCommit);
      const defAccBox = $('#imp-default-acc');
      if (defAccBox) defAccBox.addEventListener('change', paintCommit);

      $('#imp-commit').addEventListener('click', async () => {
        const btn = $('#imp-commit');
        btn.disabled = true; btn.textContent = '导入中…';
        const defAcc = $('#imp-default-acc');
        const r = await postJson('/api/import/commit', {
          token: state.token,
          auto_create_account: $('#imp-auto-acc').checked,
          include_neutral: !!($('#imp-include-neutral') && $('#imp-include-neutral').checked),
          // 没选默认账户就传 null：识别不出支付账户的记录按失败处理，不入库
          default_account_id: defAcc && defAcc.value ? Number(defAcc.value) : null,
        });
        if (r.ok) {
          // 一条都没入库、却有失败行：最常见的是「账单没写付款账户、又没选默认账户」。
          // 服务端这时保留预览令牌（import-flow.js），所以选个默认账户可以直接再点一次，不用重传重解析。
          // 原来按钮被置成「已导入」并标记已结算，用户只能重传最大 20MB 的文件。
          if (Number(r.imported) === 0 && Number(r.failed) > 0) {
            toast('一条都没入库：' + r.failed + ' 行失败（多数是账单没写付款账户）。在上面选一个「默认账户」再点一次即可，预览还在不用重传', 'warn');
            btn.disabled = false;
            paintCommit();
            if (r.failedRows && r.failedRows.length) {
              preview.insertAdjacentHTML('beforeend', failedRowsCard(r.failedRows, '没有入库的记录', r.failed,
                '这些行没有入库。选了「默认账户」再点一次就会落到那个账户上（标「猜的」）；' +
                '支付宝 / 微信 App 的账单详情页能看到真实付款方式（导出文件里常没有这一列），照着订单号查到后可以补记。'));
            }
            return;
          }
          toast('成功导入 ' + r.imported + ' 条，跳过重复 ' + r.skipped + ' 条，失败 ' + r.failed + ' 条', r.failed ? 'warn' : 'success');
          // 导入带来的后果必须当场说清（退款被按收入记、停用账户被自动恢复、自动建了账户、账户是猜的……）：
          // 原来只在导入历史的「说明」列里，跳转之后用户看不到 —— 有 warnings 就留在本页。
          const warns = Array.isArray(r.warnings) ? r.warnings.filter(Boolean) : [];
          btn.textContent = '已导入';
          // 令牌已用掉：按钮留着也只会让人重试（必然失败），标记已结算让「重新选文件」可用
          btn.dataset.settled = '1';
          if (warns.length) {
            preview.insertAdjacentHTML('beforeend',
              '<div class="card mt12"><div class="card-head"><h2>导入完成，请核对这几项</h2></div>'
              + '<ul class="small" style="margin:0 0 8px 18px">'
              + warns.map((w) => '<li>' + esc(w) + '</li>').join('')
              + '</ul><a class="btn btn-sm btn-primary" href="/transactions">去账单明细核对 →</a></div>');
          }
          // 有行没入库时把明细留在页面上：只报条数的话，用户没法照着去账单详情里查真实付款方式
          if (r.failedRows && r.failedRows.length) {
            preview.insertAdjacentHTML('beforeend', failedRowsCard(r.failedRows, '没有入库的记录', r.failed,
              '这些行没有入库。支付宝 / 微信 App 的账单详情页能看到真实付款方式（导出文件里常没有这一列），' +
              '照着订单号查到后可以补记一笔转账，或告诉别人帮你补。'));
            return;
          }
          if (warns.length) return;
          // 跳转被用户打断（laterUnlessBusy 在任何点击 / 按键时作废）时页面会留在原地：
          // 按钮必须已经结算，否则它永远停在「导入中…」，重新选文件还会被在途守卫拦成「正在导入上一个文件」
          laterUnlessBusy(() => { window.location.href = '/transactions'; }, 900);
        } else {
          // 网络异常 / 超时属于「结果未知」：服务端可能已经导完（预览令牌是一次性的，重试必然失败）。
          // 这时不能再说「导入失败」并把按钮恢复成「重试导入」—— 点了只会拿到「预览已过期」。
          // 与 AI 确认同一口径：让用户先去明细核对。
          // 服务端明确说「数据库忙、整批已回滚」（503 + db_unavailable）：结果已知没导入、预览令牌还能用，
          // 可以直接重试 —— 原来按 5xx 一律当「结果不确定」，用户白跑一趟明细页还得重传最大 20MB 的文件
          const rolledBack = r.code === 'db_unavailable';
          const unknown = !rolledBack && (/网络异常|请求超时/.test(String(r.error || '')) || Number(r.httpStatus) >= 500);
          // 预览令牌过期 / 被淘汰：重试必然失败，只能重新选文件
          const expired = /预览已过期/.test(String(r.error || ''));
          if (unknown || expired) {
            toast(unknown
              ? '这次导入是否完成不确定，请先到「账单明细」核对；确认没导入再重新上传文件'
              : '预览已过期（超过 30 分钟，或同时开了太多预览）：请重新选择文件', 'warn');
            // 按钮保持禁用并打「已结算」标记：留着可点的按钮只会让人重试（必然失败），
            // 而 handle() 的在途守卫认的是 disabled —— 不标记的话连「重新选文件」都被它拦死。
            btn.textContent = unknown ? '结果不确定' : '预览已过期';
            btn.dataset.settled = '1';
            const st = $('#import-status');
            if (st) st.textContent = unknown ? '结果不确定：请先到账单明细核对' : '预览已过期：请重新选择文件';
          } else {
            toast('导入失败：' + r.error, 'error');
            btn.disabled = false; btn.textContent = '重试导入';
          }
        }
      });
    }

    // input.click() 派发的合成 click 会冒泡回 dropzone（input 就在 dropzone 里面）：
    // 不拦住就是无限递归 —— 每次点击上千条未捕获异常 + 主线程卡顿，文件框还会弹好几遍。
    // 冒烟测试用 setInputFiles 绕过点击，所以这条一直没被暴露出来。
    zone.addEventListener('click', (e) => {
      if (e.target === input) return;
      if (input) input.click();
    });
    // 上传区原来只有鼠标能点：键盘用户（外接键盘的平板）没有任何办法选文件
    zone.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      if (input) input.click();
    });
    if (input) input.addEventListener('change', () => { handle(input.files[0]); input.value = ''; });
    ['dragenter', 'dragover'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add('dragover'); }));
    ['dragleave', 'drop'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.remove('dragover'); }));
    zone.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files[0]) handle(e.dataTransfer.files[0]); });
    // 把文件拖到页面空白处松手，浏览器会直接打开那个文件、整页导航走 ——
    // 已解析的预览与令牌全丢，用户以为「导入失败」。全局拦掉默认行为，只有拖进上传区才由上面的监听处理。
    const isFileDrag = (e) => !!e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
    document.addEventListener('dragover', (e) => { if (isFileDrag(e)) e.preventDefault(); });
    document.addEventListener('drop', (e) => { if (isFileDrag(e)) e.preventDefault(); });
  }

  /* ============================ AI 设置测试 ============================ */
  function initSettings() {
    const testBtn = $('#ai-test-btn');
    if (testBtn) {
      testBtn.addEventListener('click', async () => {
        const out = $('#ai-test-result');
        testBtn.disabled = true;
        out.textContent = '正在测试连接…';
        out.className = 'notice info mt8';
        const res = await postJson('/api/ai/test', {
          base_url: ($('#ai-base-url') || {}).value,
          model: ($('#ai-model') || {}).value,
          api_key: ($('#ai-api-key') || {}).value,
        });
        testBtn.disabled = false;
        if (res.ok) { out.className = 'notice mt8'; out.textContent = '✅ 连接成功：' + (res.raw || ''); }
        else { out.className = 'notice warn mt8'; out.textContent = '❌ 连接失败：' + res.error; }
      });
    }

    /* 获取可用模型：读 /models → 下拉选择 → 联动「模型支持图片（视觉）」勾选 */
    const modelsBtn = $('#ai-models-btn');
    if (modelsBtn) {
      const sel = $('#ai-model-select');
      const modelInput = $('#ai-model');
      const out = $('#ai-models-result');
      const visionBox = $('input[name="ai.vision"]');

      modelsBtn.addEventListener('click', async () => {
        modelsBtn.disabled = true;
        out.className = 'notice info mt8';
        out.textContent = '正在读取该接口的模型列表…';
        const res = await postJson('/api/ai/models', {
          base_url: ($('#ai-base-url') || {}).value,
          api_key: ($('#ai-api-key') || {}).value,
        });
        modelsBtn.disabled = false;
        if (!res.ok) { out.className = 'notice warn mt8'; out.textContent = '❌ ' + res.error; return; }
        if (!res.models || !res.models.length) {
          out.className = 'notice warn mt8';
          out.textContent = '该接口没有返回任何模型，请手动填写模型名';
          return;
        }
        sel.textContent = '';
        const ph = document.createElement('option');
        ph.value = '';
        ph.textContent = '— 选择模型（共 ' + res.models.length + ' 个）—';
        sel.appendChild(ph);
        res.models.forEach((m) => {
          const o = document.createElement('option');
          o.value = m.id;
          o.textContent = m.id + (m.vision === true ? '  ✅ 可读图' : (m.vision === false ? '  （非对话模型）' : ''));
          if (m.vision === true) o.dataset.vision = '1';
          else if (m.vision === false) o.dataset.vision = '0';
          sel.appendChild(o);
        });
        sel.classList.remove('hidden');
        if (modelInput.value && res.models.some((m) => m.id === modelInput.value)) sel.value = modelInput.value;
        out.className = 'notice mt8';
        out.textContent = '✅ 读到 ' + res.models.length + ' 个模型，请在下拉框中选择要用的那个';
      });

      sel.addEventListener('change', () => {
        const opt = sel.options[sel.selectedIndex];
        if (!opt || !opt.value) return;
        modelInput.value = opt.value;
        const v = opt.dataset.vision;
        let note = '（无法自动判断是否支持图片，请按模型说明勾选）';
        if (visionBox) {
          if (v === '1') { visionBox.checked = true; note = '（疑似支持图片，已自动勾选视觉）'; }
          else if (v === '0') { visionBox.checked = false; note = '（非对话/视觉模型，已取消视觉勾选）'; }
        }
        out.className = 'notice mt8';
        out.textContent = '已填入模型：' + opt.value + note + '。别忘了点「保存配置」生效。';
      });
    }
    // 恢复备份
    const restoreInput = $('#restore-file');
    if (restoreInput) {
      restoreInput.addEventListener('change', async () => {
        const f = restoreInput.files[0];
        if (!f) return;
        if (!confirm('确定要用该备份覆盖当前数据吗？\n当前数据会自动先备份一份，但仍建议你手动下载一份当前数据。')) {
          restoreInput.value = ''; return;
        }
        // 读文件与请求期间禁用：并发两次恢复会各自生成安全备份，后者覆盖 restore-pending.db
        restoreInput.disabled = true;
        // 整个过程原来只有「文件选择框变灰」这一个信号：慢链路或大库时用户以为没反应而刷新 / 重选文件
        // （重选会覆盖掉服务端刚落好的 restore-pending.db）。成功 / 失败分支已经用 #restore-result，这里复用同一个盒子。
        const setNotice = (text) => {
          let box = $('#restore-result');
          if (!box) {
            box = document.createElement('div');
            box.id = 'restore-result';
            const row = restoreInput.closest('.row') || restoreInput;
            row.insertAdjacentElement('afterend', box);
          }
          box.className = 'notice mt8';
          box.setAttribute('role', 'status');
          box.setAttribute('aria-live', 'polite');
          box.textContent = text;
        };
        const clearNotice = () => { const box = $('#restore-result'); if (box) box.remove(); };
        setNotice(`正在上传并校验备份（约 ${(f.size / 1048576).toFixed(1)} MB），请不要关闭或刷新页面…`);
        let dataUrl;
        try { dataUrl = await fileToDataUrl(f); } catch (e) {
          // 读不出来的文件（被移走 / 网盘占位符 / SAF 授权过期）：原来直接抛未捕获的 rejection，
          // 界面零反馈，而且输入框没清空，再选同一个文件不触发 change，只能整页刷新。
          restoreInput.value = '';
          restoreInput.disabled = false;
          clearNotice();
          toast('读取备份文件失败：' + ((e && e.message) || '文件读不出来'), 'error');
          return;
        }
        // 还原要读整份文件 + 上传 + 校验 + 落盘，大库或慢链路会超过 postJson 默认的 90 秒：
        // 超时后服务端照样把待恢复文件落好了，用户只看到「请求超时」再去点一次（覆盖掉刚才那份）。
        const res = await postJson('/backup/restore', { dataUrl }, 600000);
        restoreInput.value = '';
        restoreInput.disabled = false;
        // 服务端成功时返回 { ok: true, message }，里面带着安全备份文件名与 RESTORE-PENDING.txt 的位置：
        // 页面静态提示里没有这些，写死一句「已接收」等于把可执行步骤丢了。
        // 恢复要人工替换文件 + 重启容器，是要照着做几步的操作；3.2 秒的 toast 加 1.5 秒后刷新根本读不完，
        // 所以成功时把这句留在页面上（不刷新），失败才用 toast（错误短，够看）。
        if (res && res.ok) {
          let box = $('#restore-result');
          if (!box) {
            box = document.createElement('div');
            box.id = 'restore-result';
            const row = restoreInput.closest('.row') || restoreInput;
            row.insertAdjacentElement('afterend', box);
          }
          box.className = 'notice mt8';
          // 结果只写进普通 div 时读屏不会播报：按完「恢复」没有任何反馈
          box.setAttribute('role', 'status');
          box.setAttribute('aria-live', 'polite');
          box.textContent = res.message || '已接收，请按页面提示完成恢复';
          return;
        }
        clearNotice();
        toast('失败：' + ((res && res.error) || '请求失败'), 'error');
      });
    }
  }

  /* ============================ 批量选择 ============================ */
  function initBulk() {
    const master = $('#bulk-all');
    const boxes = $$('.bulk-item');
    if (!master || !boxes.length) return;
    const bar = $('#bulk-bar');
    master.addEventListener('change', () => {
      boxes.forEach((b) => { b.checked = master.checked; });
      update();
    });
    boxes.forEach((b) => b.addEventListener('change', update));
    // 每天一个小计行上的「全选本日」：勾上只选当天那几笔
    $$('.bulk-all-day').forEach((dayBox) => {
      dayBox.addEventListener('change', () => {
        const day = dayBox.closest('.txn-day');
        if (!day) return;
        $$('.bulk-item', day).forEach((b) => { b.checked = dayBox.checked; });
        update();
      });
    });
    let sayTimer = 0;
    function update() {
      const n = boxes.filter((b) => b.checked).length;
      if (bar) {
        bar.classList.toggle('hidden', n === 0);
        const cnt = $('#bulk-count');
        if (cnt) cnt.textContent = n;
      }
      // 读屏播报防抖：逐个勾选时原来会连播「已选 1 笔 / 2 笔 / 3 笔…」，停手 400ms 后播一次就够
      const say = $('#bulk-say');
      if (say) {
        clearTimeout(sayTimer);
        sayTimer = setTimeout(() => { say.textContent = n ? `已选 ${n} 笔` : ''; }, 400);
      }
      master.indeterminate = n > 0 && n < boxes.length;
      master.checked = n === boxes.length && n > 0;
      // 每个日期小计行同步半选/全选状态
      $$('.bulk-all-day').forEach((dayBox) => {
        const day = dayBox.closest('.txn-day');
        const own = day ? $$('.bulk-item', day) : [];
        const checked = own.filter((b) => b.checked).length;
        dayBox.indeterminate = checked > 0 && checked < own.length;
        dayBox.checked = own.length > 0 && checked === own.length;
      });
    }
  }

  /* ============================ 确认危险操作 ============================ */
  function initConfirm() {
    $$('form[data-confirm]').forEach((f) => {
      f.addEventListener('submit', (e) => {
        if (!confirm(f.dataset.confirm)) { e.preventDefault(); if (window.hlUnsavedRearm) window.hlUnsavedRearm(); }
      });
    });
    // 批量表单混着无损操作（改分类/加标签），不能整表挂 data-confirm，只拦「删除」
    const bulkForm = $('#bulk-form');
    if (bulkForm) {
      bulkForm.addEventListener('submit', (e) => {
        // e.submitter 在 Safari <15.4 / Chrome <81 是 undefined：没有兜底的话这里直接 return，
        // 不可恢复的批量删除就静默跳过了确认框
        const submitter = e.submitter || document.activeElement;
        const action = submitter && submitter.value;
        const n = Number(($('#bulk-count') || {}).textContent) || 0;
        if (action === 'delete') {
          if (!confirm(`确认删除选中的 ${n} 笔记录？`)) { e.preventDefault(); if (window.hlUnsavedRearm) window.hlUnsavedRearm(); }
        } else if (action === 'reimburse') {
          // 报销入账会新建一笔收入流水并改账户余额（撤销要自己找到那笔新流水删掉），与删除同等地要确认。
          // 原来只拦 delete：金额在事后 flash 里才出现，用户没有反悔的机会
          const sel = bulkForm.querySelector('select[name="account_id"]');
          if (!sel || !sel.value) {
            // 没选账户就别提交：原来文案写「记一笔收入到「所选账户」」（占位词），点确定之后服务端
            // 才报「请选择账户」，用户不知道是哪个字段
            e.preventDefault();
            toast('请先在批量条里选择报销入账的账户', 'warn');
            if (sel) sel.focus();
            return;
          }
          const acc = sel.options[sel.selectedIndex].textContent;
          // 不能承诺「选中的 N 笔」：服务端只处理其中「尚未报销过的支出」，收入 / 已报销的会被跳过，
          // 写死笔数会让人以为全部处理了。实际笔数与合计在提交后的提示里
          if (!confirm(`确认把选中的 ${n} 笔里「尚未报销的支出」标记为已报销，并把它们的合计金额记一笔收入到「${acc}」？\n（其中的收入、已报销的记录会被跳过）\n这会改动账户余额；要撤销得自己找到那笔新流水删掉。`)) { e.preventDefault(); if (window.hlUnsavedRearm) window.hlUnsavedRearm(); }
        } else if (action === 'category') {
          // 服务端会打回并重定向回列表：勾选全丢、改分类还会被扔回第 1 页。前端先拦下
          const sel = bulkForm.querySelector('select[name="category_id"]');
          if (!sel || !sel.value) {
            e.preventDefault();
            toast('请先在批量条里选择要改成的分类', 'warn');
            if (sel) sel.focus();
            return;
          }
        } else if (action === 'tag') {
          const inp = $('input[name="tag"]', bulkForm);
          if (!inp || !inp.value.trim()) {
            e.preventDefault();
            toast('请先填写标签名', 'warn');
            if (inp) inp.focus();
            return;
          }
        }
      });
      // 在输入框里按回车会触发表单的「第一个提交按钮」：删除按钮已挪到末尾，
      // 这里再把标签框的回车显式接到「加标签」上，免得用户想加标签却触发别的动作
      const tagInput = $('input[name="tag"]', bulkForm);
      const tagBtn = $('button[value="tag"]', bulkForm);
      if (tagInput && tagBtn) {
        tagInput.addEventListener('keydown', (e) => {
          if (e.key !== 'Enter' || e.isComposing) return;
          e.preventDefault();
          tagBtn.click();
        });
      }
    }
  }

  /* ============================ 图片灯箱 ============================ */
  function initLightbox() {
    const imgs = $$('[data-zoom]');
    if (!imgs.length) return;
    imgs.forEach((img) => {
      // 重画之后只绑新图：编辑页补挂截图是原地重画画廊的，重复绑会让老图挂两套监听
      if (img.hasAttribute('data-zoom-bound')) return;
      img.setAttribute('data-zoom-bound', '1');
      // 键盘可达：缩略图原来只能点，Tab 聚焦不到、也没法回车打开
      if (!img.hasAttribute('tabindex')) {
        img.tabIndex = 0;
        img.setAttribute('role', 'button');
        img.setAttribute('aria-label', (img.getAttribute('alt') || '账单截图') + '：查看大图');
      }
      const open = () => {
      // 已经开着就不再叠一层：按住回车（keydown 自动重复）或连点缩略图会叠出 2–3 层遮罩，
      // 每层各挂一个 keydown 与一个浮层栈条目，点一下 / Esc 只关最上面那层，用户观感是「关不掉」。
      if (document.querySelector('[data-lightbox]')) return;
      const mask = document.createElement('div');
      mask.setAttribute('data-lightbox', '1');
      mask.setAttribute('role', 'dialog');
      mask.setAttribute('aria-modal', 'true');
      mask.setAttribute('aria-label', '图片预览');
      mask.tabIndex = -1;
      mask.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.82);z-index:300;display:grid;place-items:center;cursor:zoom-out;padding:20px;outline:none';
      const big = document.createElement('img');
      big.src = img.dataset.zoom || img.src;
      big.alt = img.alt || '';
      big.style.cssText = 'max-width:96vw;max-height:92vh;border-radius:10px;box-shadow:0 20px 60px rgba(0,0,0,.5)';
      mask.appendChild(big);
      // 原来只有「点任意处 / 按 Esc」两种关法：读屏与键盘用户听到「图片预览 对话框」后不知道如何退出，触屏用户靠猜
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.setAttribute('aria-label', '关闭');
      closeBtn.textContent = '✕';
      // 安全区：APK 全屏（viewport-fit=cover）与 iPhone 横屏下，固定 14px 会让 ✕ 落在状态栏或圆角下面点不到
      closeBtn.style.cssText = 'position:absolute;top:calc(14px + env(safe-area-inset-top,0px));right:calc(14px + env(safe-area-inset-right,0px));width:44px;height:44px;border-radius:50%;border:0;background:rgba(255,255,255,.18);color:#fff;font-size:18px;line-height:1;cursor:pointer';
      mask.appendChild(closeBtn);
      const hint = document.createElement('div');
      hint.style.cssText = 'position:absolute;bottom:12px;left:0;right:0;text-align:center;color:rgba(255,255,255,.72);font-size:12px';
      hint.textContent = '点击任意处或按 Esc 关闭';
      mask.appendChild(hint);
      // 打开期间锁住背景滚动、按 Esc 关闭；原来只能点一下关，键盘用户与手机返回键都关不掉
      const prevOverflow = document.body.style.overflow;
      const prevHtmlOverflow = document.documentElement.style.overflow;
      // iOS Safari 上只锁 body 拦不住文档滚动
      document.documentElement.style.overflow = 'hidden';
      document.body.style.overflow = 'hidden';
      const opener = document.activeElement; // 关闭后把焦点还给点开它的缩略图
      const onKey = (e) => {
        if (e.key === 'Escape') { close(); return; }
        // 遮罩里只有图片和关闭按钮：Tab 会跑到遮罩后面的元素去，焦点留在关闭按钮上
        if (e.key === 'Tab') { e.preventDefault(); closeBtn.focus(); }
      };
      let unregister = null;
      const close = () => {
        mask.remove();
        document.documentElement.style.overflow = prevHtmlOverflow;
        document.body.style.overflow = prevOverflow;
        document.removeEventListener('keydown', onKey);
        if (unregister) unregister();
        if (opener && typeof opener.focus === 'function') opener.focus();
      };
      unregister = pushOverlay(close);
      mask.addEventListener('click', close);
      document.addEventListener('keydown', onKey);
      document.body.appendChild(mask);
      closeBtn.focus();
      };
      img.addEventListener('click', open);
      img.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
      });
    });
  }

  /* ============================ 列表页快捷操作 ============================ */
  function initListActions() {
    $$('[data-del-txn]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.preventDefault();
        // 提示里要说清删的是哪一笔 + 去哪儿找回：一屏几笔长得像，只说「删除这笔记录」容易删错；
        // 按钮的 aria-label 已经带了「日期 的 商家 金额」（见 partials/txn-list.ejs），直接拿来用
        const label = String(btn.getAttribute('aria-label') || '').replace(/^删除\s*/, '').trim();
        const msg = '删除' + (label ? '「' + label + '」' : '这笔记录') + '？删错可以在「账单明细 → 回收站」里恢复。';
        if (!confirm(msg)) return;
        // 请求期间置灰：双击 / 网络重放会让第二次请求撞上「已经删过」，提示变成看不懂的失败
        // 本页一共几笔：删的是最后一笔时才需要去掉 page 参数
        const pageTotal = document.querySelectorAll('[data-del-txn]').length;
        btn.disabled = true;
        const res = await postJson('/transactions/' + btn.dataset.delTxn + '/delete', { _json: '1' });
        if (res.ok) {
          // 只删 DOM 的话，页头的「共 N 笔 / 支出 / 收入 / 结余」、日期小计和批量条的勾选状态全是旧值，
          // 用户会照着错的合计做判断——整页重载最省事也最一致（滚动位置浏览器会还原）
          toast('已删除，可在「账单明细 → 回收站」恢复', 'success');
          // 删的是本页最后一笔时，页码会停在空页、还提示「没有符合筛选条件的记录」：
          // 按批量删除的同一口径去掉 page 参数（transactions.js 的批量分支就是这么做的）
          laterUnlessBusy(() => {
            const u = new URL(location.href);
            // 只有本页删空才去 page：第 2 页删一笔（还剩 39 笔）原来也会被扔回第 1 页 ——
            // 筛选条件还在、页码丢了，用户得重新翻回去
            if (u.searchParams.has('page') && pageTotal <= 1) { u.searchParams.delete('page'); location.replace(u.toString()); }
            else location.reload();
          }, 500, () => toast('已删除；列表没有自动刷新，请刷新页面查看最新数据', 'warn'));
        } else {
          // 网络异常 / 超时 / 5xx 属于「结果不确定」：服务端可能已经删掉了。这时说「删除失败」并恢复按钮，
          // 用户再点一次只会拿到「记录不存在或已经被删除」，越点越困惑 —— 与导入 / AI 确认同一口径。
          const unknown = /网络异常|请求超时/.test(String(res.error || '')) || Number(res.httpStatus) >= 500;
          if (unknown) {
            toast('这次删除是否完成不确定，请刷新页面核对（别急着再点一次）', 'warn');
            return;
          }
          // 只有失败才恢复按钮：成功分支 500ms 后整页重载，这期间再点一次必然撞上「已经删过」
          btn.disabled = false;
          toast('删除失败：' + (res.error || '未知错误'), 'error');
        }
      });
    });
  }

  /* ============================ 数字输入美化 ============================ */
  function initNumberInputs() {
    // 事件委托（blur 不冒泡，用捕获）：逐个绑定的话，initTxnForm 动态新增的分摊行拿不到这个格式化
    document.addEventListener('blur', (e) => {
      const inp = e.target;
      if (!(inp instanceof HTMLInputElement) || inp.getAttribute('inputmode') !== 'decimal') return;
      // 只格式化记账表单里的金额与分摊：搜索页的「金额 ≥ / ≤」是筛选条件，
      // 原来对所有 decimal 输入框生效，填 1500 会被改成 1500.00、填 1e3 会被改成 1000.00
      if (!inp.closest('#txn-form')) return;
      // 预填值可能带千分位（「1,500.00」）：直接 parseFloat 会得到 1，离开输入框就把筛选条件改坏
      const raw = String(inp.value || '').trim();
      // 只在整串是**合法金额**时才补两位小数：原来无脑 parseFloat，「1.2.3」会被改成 1.20 ——
      // 少打一个点就得到另一个数字并直接入账，服务端专门为「1.2.3」准备的报错永远触发不了。
      const legal = /^[+-]?\d{1,3}(,\d{3})*(\.\d*)?$|^[+-]?\d+(\.\d*)?$|^[+-]?\.\d+$/.test(raw);
      const v = legal ? parseFloat(raw.replace(/,/g, '')) : NaN;
      if (!isNaN(v) && inp.dataset.fixed !== '0') inp.value = v.toFixed(2);
    }, true);
  }

  /* ============================ 一键复制 ============================ */
  /**
   * 复制文本到剪贴板：优先 Clipboard API（非安全上下文里没有），退回隐藏 textarea + execCommand。
   * 失败（抛错）时 reject，由调用方决定怎么提示；execCommand 的返回值照旧不看。
   * 本文件的 [data-copy] 绑定与 settings.ejs / partials/new-token.ejs 的内联脚本都走这一份
   * （通过 window.hlCopyText）：内联脚本带 nonce、拿不到这里的私有函数，但能读 window 上的挂点。
   * @param {string} text
   * @returns {Promise<void>}
   */
  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch (e) {
        // 权限被拒 / 文档失焦（站点被嵌进 iframe 时常见）：往下走 execCommand 兜底，
        // 与设置页 / 新令牌页那两份实现行为一致（原来这里直接抛，调用方弹 prompt 让人手抄）
      }
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta);
    try {
      ta.select();
      // 返回 false 表示没复制进去（浏览器拒绝、焦点不在等）：必须当失败处理，
      // 否则调用方会提示「已复制 ✓」而剪贴板里什么都没有
      if (!document.execCommand('copy')) throw new Error('execCommand 复制失败');
    } finally {
      ta.remove(); // execCommand 抛错时也得摘掉，不然隐藏框留在 body 里
    }
  }

  function initCopy() {
    $$('[data-copy]').forEach((btn) => {
      // 原文案只记一次：连点两下时第二次会把「已复制 ✓」当原文案记下来，按钮就永远停在「已复制 ✓」
      const label = btn.textContent;
      let timer = null;
      btn.addEventListener('click', async () => {
        // 相对路径按当前站点补全：邀请链接这类要发给别人，不能只复制 /join/xxx
        const text = new URL(btn.dataset.copy, location.origin).href;
        const done = () => {
          btn.textContent = '已复制 ✓';
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => { btn.textContent = label; timer = null; }, 1600);
        };
        try {
          await copyText(text);
          done();
        } catch (e) {
          window.prompt('复制失败，请手动复制：', text);
        }
      });
    });
  }

  /* ============================ 「更多筛选」按视口收起 ============================ */
  // 明细页的筛选区在窄屏默认收起（19 个胶囊 + 一排表单会把第一笔流水挤到屏外）；宽屏保持展开。
  // 服务端渲染的 <details open> 是默认值：无 JS 时宽屏照样展开，窄屏用户点一下标题也能展开。
  function initFilterDetails() {
    const boxes = document.querySelectorAll('details[data-narrow-collapse]');
    if (!boxes.length) return;
    const mq = window.matchMedia('(max-width: 820px)');
    const sync = () => { boxes.forEach((box) => { box.open = !mq.matches; }); };
    sync();
    if (mq.addEventListener) mq.addEventListener('change', sync);
    else if (mq.addListener) mq.addListener(sync);
  }

  /* ============================ 侧栏滚动记忆 ============================ */
  function initSidebar() {
    // 滚的是导航区而不是整条侧栏（见 app.css 的 .sidebar nav）：品牌 / 账本切换 / 页脚（主题切换）要一直看得见
    const sb = document.querySelector('.sidebar nav') || document.querySelector('.sidebar');
    if (!sb) return;
    const KEY = 'hl-sidebar-scroll';
    // 跳转后恢复上次的内部滚动位置，菜单不会"跳回开头"
    const saved = sessionStorage.getItem(KEY);
    if (saved) sb.scrollTop = Number(saved) || 0;
    // 滚动事件一帧能来好几条：最多每 200ms 写一次；第一次立刻写（点链接跳转时不丢位置），停下后补写最后一次
    let saveTimer = 0;
    const save = () => { try { sessionStorage.setItem(KEY, String(sb.scrollTop)); } catch (e) { /* 隐私模式下忽略 */ } };
    sb.addEventListener('scroll', () => {
      if (saveTimer) return;
      save();
      saveTimer = setTimeout(() => { saveTimer = 0; save(); }, 200);
    }, { passive: true });
    // 保证当前高亮项在可视范围内
    const active = sb.querySelector('.nav-item.active');
    if (active) {
      const r = active.getBoundingClientRect();
      const sr = sb.getBoundingClientRect();
      if (r.top < sr.top + 8) sb.scrollTop += r.top - sr.top - 8;
      else if (r.bottom > sr.bottom - 8) sb.scrollTop += r.bottom - sr.bottom + 8;
    }
  }

  /* ============================ 顶栏用户菜单 ============================ */
  function initUserMenu() {
    const btn = $('#userMenuBtn');
    const drop = $('#userMenuDrop');
    if (!btn || !drop) return;
    const sync = () => btn.setAttribute('aria-expanded', String(!drop.classList.contains('hidden')));
    // 进浮层栈：壳里按返回键先关菜单，而不是直接离开页面（窄屏下这个下拉是全站唯一的「设置 / 退出登录」入口，
    // 展开后误触返回键就整页跳走，正在填的内容静默丢失 —— 未保存守卫只拦链接点击与账本切换，拦不住返回键）
    let unreg = null;
    const closeDrop = (refocus) => {
      drop.classList.add('hidden');
      sync();
      if (unreg) { unreg(); unreg = null; }
      if (refocus) btn.focus();
    };
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = drop.classList.contains('hidden');
      if (willOpen) {
        drop.classList.remove('hidden');
        sync();
        unreg = pushOverlay(() => closeDrop(false));
      } else {
        closeDrop(false);
      }
    });
    document.addEventListener('click', (e) => {
      if (!drop.classList.contains('hidden') && !drop.contains(e.target)) closeDrop(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !drop.classList.contains('hidden')) closeDrop(true);
    });
  }

  /* ============================ 头像上传 ============================ */
  /** 通用头像选择绑定：pickEl 点击弹文件框，fileEl 选中后上传。任何页面都可调用 */
  function bindAvatarPicker(pickEl, fileEl) {
    if (!pickEl || !fileEl) return;
    pickEl.addEventListener('click', (e) => {
      // 窄屏下用户菜单按钮里只剩头像可见（名字与箭头 display:none）：点头像必须展开菜单，
      // 否则手机上打不开设置与退出登录（全站唯一的退出入口）。换头像改走菜单里的「个人资料与头像」。
      // 宽屏两者并存，保持「点头像直接换头像」。
      if (pickEl.closest('#userMenuBtn') && window.matchMedia('(max-width: 820px)').matches) return;
      e.stopPropagation(); // 头像在用户菜单按钮内：只开文件框，不展开下拉
      fileEl.click();
    });
    fileEl.addEventListener('change', async () => {
      const f = fileEl.files[0];
      fileEl.value = '';
      if (!f) return;
      if (!/^image\//.test(f.type)) return toast('请选择图片文件', 'warn');
      if (f.size > 2 * 1024 * 1024) return toast('头像请小于 2MB', 'warn');
      try {
        const dataUrl = await fileToDataUrl(f);
        const res = await postJson('/settings/avatar', { dataUrl });
        if (!res.ok) return toast(res.error || '上传失败', 'error');
        toast('头像已更新', 'success');
        laterUnlessBusy(() => window.location.reload(), 600);
      } catch (e) {
        toast('上传失败：' + e.message, 'error');
      }
    });
  }

  function initAvatarUpload() {
    // 设置页的「换头像」按钮
    bindAvatarPicker($('#avatarPick'), $('#avatarFile'));
    // 顶栏：点击头像或下拉里的「更换头像」，全站任何页面都可直接换
    bindAvatarPicker($('#userMenuAvatar'), $('#userAvatarFile'));
    const clearBtn = $('#avatarClear');
    if (clearBtn) {
      clearBtn.addEventListener('click', async () => {
        if (!confirm('恢复为默认头像（首字母色块）？')) return;
        const res = await postJson('/settings/avatar/clear', {});
        if (!res.ok) return toast(res.error || '操作失败', 'error');
        toast('已恢复默认头像', 'success');
        laterUnlessBusy(() => window.location.reload(), 600);
      });
    }
  }

  /* ============================ 窄屏侧栏抽屉 ============================ */
  function initNavDrawer() {
    const btn = $('#navToggle');
    if (!btn) return;
    const sidebar = $('#sidebar');
    const backdrop = $('#navBackdrop');
    const main = document.querySelector('main.main');
    // 与 CSS 的断点保持一致（app.css 的 @media (max-width: 820px)）
    const narrow = window.matchMedia('(max-width: 820px)');
    let unregister = null;
    let drawerLocked = false;
    // 收起时整块 inert：侧栏只是被移出屏幕，不处理的话键盘 Tab 会先落进一串看不见的链接
    const sync = () => {
      const open = document.body.classList.contains('nav-open');
      setInert(sidebar, narrow.matches && !open);
      // 打开时反过来把主区（开关按钮除外）设为不可聚焦：否则 Tab 会从侧栏末尾跳进被遮住的正文
      const lock = narrow.matches && open;
      if (main) {
        $$('.topbar > *', main).forEach((el) => { if (el !== btn) setInert(el, lock); });
        setInert($('.content', main), lock);
      }
      // 底部导航与 AI 浮钮 / 面板在 main 之外：不锁的话抽屉打开时 Tab 会跳到它们上面，焦点逃出抽屉
      // .skip-link 是 body 的直接子元素（在 .shell 之外）：不锁的话抽屉打开时 Tab 会落到它上面、焦点逃出抽屉
      [$('.mobile-nav'), $('#aiFab'), $('#aiPanel'), $('.skip-link')].forEach((el) => setInert(el, lock));
      // 只有窄屏才锁滚动：抽屉开着时把窗口拉宽，锁不解除的话整页就不能滚了
      // iOS Safari 上只锁 body 拦不住文档滚动（html 也要锁），否则抽屉开着时背景页会跟着滚
      // 灯箱等其他浮层也可能持锁：只有抽屉自己锁过才解锁，否则 resize 触发 sync 时会把灯箱的锁清掉
      if (lock) {
        document.documentElement.style.overflow = 'hidden';
        document.body.style.overflow = 'hidden';
        drawerLocked = true;
      } else if (drawerLocked) {
        document.documentElement.style.overflow = '';
        document.body.style.overflow = '';
        drawerLocked = false;
      }
      btn.setAttribute('aria-expanded', String(open));
      btn.setAttribute('aria-label', open ? '关闭菜单' : '打开菜单');
    };
    const set = (open) => {
      document.body.classList.toggle('nav-open', open);
      sync();
      if (open) {
        // 进浮层栈：安卓返回键先关抽屉，而不是后退离开页面
        unregister = pushOverlay(() => set(false));
        const first = sidebar && $('.nav-item', sidebar);
        if (first) first.focus();
      } else {
        if (unregister) { unregister(); unregister = null; }
        // 宽屏下 .nav-toggle 是 display:none，对它 focus() 是空操作（焦点落到 body）；只在可见时才还焦点
        if (btn.offsetParent !== null) btn.focus();
      }
    };
    btn.addEventListener('click', () => set(!document.body.classList.contains('nav-open')));
    if (backdrop) backdrop.addEventListener('click', () => set(false));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.body.classList.contains('nav-open')) set(false); });
    const onNarrowChange = () => {
      // 拉宽后侧栏常驻显示：抽屉状态要收掉，否则锁滚动不解除，下次拉窄还会自己弹出来
      if (!narrow.matches && document.body.classList.contains('nav-open')) { set(false); return; }
      sync();
    };
    if (narrow.addEventListener) narrow.addEventListener('change', onNarrowChange);
    // 有些 WebView 不派发 matchMedia 的 change：再兜一层 resize（防抖），保证拉宽后状态一定同步
    let resizeTimer = null;
    window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(onNarrowChange, 120); });
    sync();
  }

  /* ============================ Android 壳：系统返回键 ============================ */
  // homeledger-android 装了 @capacitor/app：没有 JS 监听时它只在 WebView 里后退，退无可退时什么都不做。
  // 注册监听后由这里决定：能后退就后退，到头了退到后台（保留登录态，再点图标回到原页面）。
  // 普通浏览器里 window.Capacitor 不存在，整段不执行。
  function initNativeBack() {
    const cap = window.Capacitor;
    const app = cap && cap.Plugins && cap.Plugins.App;
    if (!app || typeof app.addListener !== 'function') return;
    app.addListener('backButton', (ev) => {
      // 先关浮层：抽屉 / 灯箱 / AI 面板开着时，返回键不该直接后退离开页面
      if (closeTopOverlay()) return;
      if (ev && ev.canGoBack) { window.history.back(); return; }
      if (typeof app.minimizeApp === 'function') app.minimizeApp();
      else if (typeof app.exitApp === 'function') app.exitApp();
    });
  }

  /* ============================ 无内联事件处理器 ============================ */
  // CSP 不放行 script-src-attr（内联 onclick / onchange 会被浏览器拦掉）：
  // 这两处行为改由这里按 data 属性绑定，模板里不再写内联处理器
  function initDataActions() {
    // 错误页的「返回上一页」：元素是 <a href="/">，有历史就拦下来改成后退，
    // 没有历史（或 JS 没加载）就照 href 回总览
    $$('[data-go-back]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        if (window.history.length > 1) { e.preventDefault(); window.history.back(); }
      });
    });
    // 顶栏的账本切换下拉：选完就提交
    $$('[data-auto-submit]').forEach((el) => {
      // 确认必须放在 change 里：<select> 的下拉在 mousedown 就展开了，click 上 preventDefault 关不掉它，
      // 随后 change 触发 form.submit()（不派发 submit 事件）照样跳走 —— 用户回答了「不离开」却还是离开了。
      let prev = el.value;
      el.addEventListener('change', () => {
        if (typeof window.hlUnsavedConfirm === 'function' && !window.hlUnsavedConfirm()) { el.value = prev; return; }
        prev = el.value;
        if (el.form) el.form.submit();
      });
    });
  }

  /* ============================ 提交防重复（全局） ============================ */
  // 双击提交钮会把表单发两次：发两次周报、建两个令牌、建两个账户……
  // 必须**延后一拍**再禁用：在 submit 事件里同步 disable 会把按钮的 name=value 从提交体里剔掉
  // （批量栏 / 回收站的按钮带 action=delete / action=purge，丢了就变成「未知操作」）。
  function initSubmitGuard() {
    const submitBtnText = ($('#submit-btn') || {}).textContent || '';
    document.addEventListener('submit', (e) => {
      const btn = e.submitter || document.activeElement;
      if (!btn || btn.disabled) return;
      // 被 data-confirm 的「取消」拦下的提交不算提交：initConfirm 挂在 form 上（target 阶段先跑）
      // 已经 preventDefault，这里再把按钮置灰的话，用户点一次取消按钮就永久点不动了，只能整页刷新。
      if (e.defaultPrevented) return;
      // 下载类表单（响应是 attachment、页面不跳转）不置灰：没有 pageshow 来还原，按钮会永久点不动，
      // 用户想换个日期范围再导一次只能整页刷新。表单上标 data-no-guard 即可。
      if (e.target && e.target.dataset && 'noGuard' in e.target.dataset) return;
      // 打标记：bfcache 还原时只放开「本次会话被这个守卫禁掉的」按钮，
      // 服务端 HTML 里本来就带 disabled 的（回收站的批量按钮、非管理员的 MCP 保存）不能动。
      btn.dataset.hlGuarded = '1';
      // 读屏与用户都看不出「已提交」：置灰之外补 aria-busy（pageshow 还原时一起摘掉）
      btn.setAttribute('aria-busy', 'true');
      setTimeout(() => { btn.disabled = true; }, 0);
      // 同一表单的其它提交按钮也一起置灰：批量条上有 6 个动作按钮，点完「标记待报销」再点「删除」
      // 会打出两次 POST（服务端两句都执行），用户只看到后一次的提示。
      // pageshow 的还原按 data-hl-guarded 遍历，多个标记照样能还原。
      if (e.target && e.target.querySelectorAll) {
        e.target.querySelectorAll('button').forEach((b) => {
          if (b.type !== 'submit' || b.disabled) return;
          b.dataset.hlGuarded = '1';
          setTimeout(() => { b.disabled = true; }, 0);
        });
        // 用 form 属性挂在表单外面的提交按钮（回收站的「恢复所选 / 彻底删除所选 / 清空回收站」）也要一起置灰：
        // 原来只找表单内部的按钮，这三个一个都找不到，点完一个还能再点另一个。
        if (e.target.id) {
          document.querySelectorAll('button[form="' + e.target.id + '"]').forEach((b) => {
            if (b.type !== 'submit' || b.disabled) return;
            b.dataset.hlGuarded = '1';
            setTimeout(() => { b.disabled = true; }, 0);
          });
        }
      }
    });
    // 后退时页面可能从 bfcache 还原，禁用状态会一直留着（按钮停在「保存中…」点不动）
    window.addEventListener('pageshow', (e) => {
      if (!e.persisted) return;
      // 登出后按返回键：bfcache 会原样还原上一位用户渲染好的页面（服务端会话已销毁，但还原不需要会话）。
      // 登出响应带 Clear-Site-Data，登录页也会打标记；这里兜底强制重载，让服务端重新鉴权。
      try {
        // 标记放 localStorage（sessionStorage 按标签页隔离，别的标签页根本看不到）+ 登出时刻：
        // 只有「这次登出发生在我这一页渲染之后」才强制重载，重新登录后渲染的页面不会被误伤
        const at = Number(localStorage.getItem('hl-logged-out') || 0);
        if (at && at > performance.timeOrigin) {
          window.location.reload();
          return;
        }
      } catch (err) { /* 隐私模式下没有 localStorage：靠 Clear-Site-Data 那一层 */ }
      $$('[data-hl-guarded="1"]').forEach((b) => {
        b.disabled = false;
        b.removeAttribute('aria-busy');
        delete b.dataset.hlGuarded;
        if (b.id === 'submit-btn' && submitBtnText) b.textContent = submitBtnText;
      });
    });
  }

  /** 断网 / 恢复联网时给一句提示：整页导航离线会进兜底页，页内操作会提示失败，用户不至于以为 App 坏了 */
  function initOfflineHint() {
    window.addEventListener('offline', () => toast('当前离线：链接暂时打不开，页内操作会提示失败', 'warn'));
    window.addEventListener('online', () => toast('已恢复联网', 'success'));
  }

  /**
   * 软键盘高度写进 CSS 变量 --kb：AI 面板是 position:fixed，键盘弹起时会被盖住 ——
   * 输入框、发送按钮和最后两条气泡都在键盘后面，用户看不见自己在打什么。
   * viewport 的 interactive-widget=resizes-content 只在 Chrome ≥108 生效（那时 innerHeight 会跟着缩，
   * 差值为 0，不会重复抬高）；iOS Safari 与老内核要靠 visualViewport 自己算。
   */
  function initKeyboardOffset() {
    const vv = window.visualViewport;
    if (!vv) return;
    const panel = document.getElementById('aiPanel');
    let lastKb = -1;
    // 页面刚加载时的布局视口高度（没有键盘）。viewport 的 interactive-widget=resizes-content 会让布局视口
    // 跟着键盘一起缩，那时 innerHeight - vv.height 恒为 0 —— 只看这个差值永远判不出键盘弹起，
    // 于是「收起底栏」这条规则在它要解决的那个场景（Chrome / 安卓 WebView）里成了死代码。
    const baseH = window.innerHeight;
    const typing = () => {
      const a = document.activeElement;
      return !!a && /^(INPUT|TEXTAREA)$/.test(a.tagName) && !/^(checkbox|radio|button|submit|file)$/.test(a.type || '');
    };
    const sync = () => {
      const kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      // 键盘弹起时收起底栏（CSS 里 body.kb-open .mobile-nav）：底栏是 fixed，布局视口被压缩后
      // 它紧贴键盘上沿，正好盖住浏览器滚进视口的输入框。
      // 「布局视口被压缩（> 120px，避开地址栏收起带来的波动）+ 有输入框聚焦」同样算键盘弹起。
      const shrunk = baseH - window.innerHeight > 120 && typing();
      document.body.classList.toggle('kb-open', kb > 0 || shrunk);
      // 值没变就别写：--kb 原来写在 :root 上，继承型自定义属性一变就是整棵文档重算样式，而软键盘动画
      // 期间 resize / scroll 会连着触发十几次。现在只写给真正读它的 AI 面板（.ai-panel / .ai-panel-inline
      // 就是 #aiPanel 这一个元素），只读成员页没有面板、也就没人读它
      if (kb === lastKb) return;
      lastKb = kb;
      if (panel) panel.style.setProperty('--kb', kb + 'px');
    };
    vv.addEventListener('resize', sync);
    vv.addEventListener('scroll', sync);
    sync();
  }

  /**
   * 未保存提醒：长表单（记一笔 / 编辑 / 预算 / 周期账单 / 订阅 / 账户 / 设置）填到一半点侧栏链接、
   * 或在顶栏切账本，已填内容会静默丢失。只拦**站内导航**（链接点击与账本切换），不挂 beforeunload ——
   * 后者在自动化里会弹对话框挂住导航，代价大于收益；关标签页 / 手输地址不在覆盖范围内。
   * 只跟踪 method=post 的表单：列表页的筛选是 GET，改了再点链接不该弹提示。
   */
  function initUnsavedGuard() {
    // 登录 / 注册 / 初始化页只有两三个字段，误报比丢数据更烦（点「注册一个」就弹「未保存」）
    if (document.querySelector('.auth-wrap')) return;
    let dirtyForm = null;
    let submitting = false;
    const postFormOf = (t) => (t && t.closest ? t.closest('form[method="post"], form[method="POST"]') : null);
    // AI 面板里还有没确认记入的识别结果：点侧栏链接 / 切账本 / 提交别的表单都会整段丢掉（截图留在「未关联」里
    // 30 天后被清）。AI 面板是 <section> 不是 form，dirtyForm 抓不到它 —— 单独判一次（判据与 assistant.js
    // 「清空对话」的确认同一个选择器）
    const aiPending = () => !!document.querySelector('#aiMsgs .ai-confirm-btn:not(:disabled)');
    const ask = () => window.confirm(aiPending()
      ? 'AI 记账里还有没确认记入的识别结果，离开这个页面会丢掉它们（要重新识别）。确定继续吗？'
      : '这个页面有未保存的输入，离开会丢掉它们。确定继续吗？');
    // 供自动提交（下拉切换账本）复用：form.submit() 不派发 submit 事件，capture 监听拿不到
    window.hlUnsavedConfirm = () => (!dirtyForm && !aiPending()) || submitting || ask();
    const mark = (t) => { const f = postFormOf(t); if (f) dirtyForm = f; };
    // 导航控件与批量选择框不算「填了一半」：
    //   · 账本切换下拉（data-auto-submit）本身就是一次导航，把它标脏会让**每次**切账本都弹确认
    //     （capture 阶段的 input/change 先跑，select 自己的 change 再问 hlUnsavedConfirm），
    //     取消之后 dirtyForm 还指着它，之后点任何链接都继续弹 —— 提示语是假的，用户会养成无脑点确定的习惯；
    //   · 明细页的「全选本页 / 勾选流水」只是选择，不是输入（回收站的同类勾选框在表单外，一直不弹）。
    const isNavControl = (t) => !!(t && t.hasAttribute && t.hasAttribute('data-auto-submit'));
    const isSelectionBox = (t) => !!t && t.type === 'checkbox'
      && (t.name === 'ids' || t.id === 'bulk-all' || (t.classList && t.classList.contains('bulk-all-day')));
    document.addEventListener('input', (e) => {
      const t = e.target;
      if (!postFormOf(t) || isNavControl(t)) return;
      if (t.type === 'hidden' || t.type === 'file' || t.type === 'checkbox' || t.type === 'radio') return;
      mark(t);
    }, true);
    document.addEventListener('change', (e) => {
      const t = e.target;
      if (!postFormOf(t) || isNavControl(t) || isSelectionBox(t)) return;
      if (t.tagName === 'SELECT' || t.type === 'checkbox' || t.type === 'radio') mark(t);
    }, true);
    // 提交后不再拦：表单已经发出去了，这时弹「未保存」只会让人以为没提交。
    // 但**别的**表单（侧栏主题切换、列表里的停用 / 删除…）提交等于整页重载，已填内容会静默消失 ——
    // 原来不分表单一律放行；data-confirm 弹窗点「取消」时 preventDefault 生效、页面没走，守卫却已经被关掉了。
    // 记住被提交的脏表单：data-confirm 的确认框在目标阶段才跑，用户点「取消」时页面没走、
    // 守卫却已经被关掉了（之后点链接不再提示，勾选 / 已填内容静默丢失）。取消时由 initConfirm 调 hlUnsavedRearm。
    let armed = null;
    window.hlUnsavedRearm = () => {
      if (!submitting || !armed) return;
      submitting = false;
      dirtyForm = armed;
      armed = null;
    };
    document.addEventListener('submit', (e) => {
      if (submitting) return;
      // 别的表单（侧栏主题切换、筛选表单…）提交等于整页重载：AI 草稿也会跟着丢
      if (((dirtyForm && e.target !== dirtyForm) || aiPending()) && !ask()) { e.preventDefault(); return; }
      armed = dirtyForm;
      submitting = true;
      dirtyForm = null;
    }, true);
    document.addEventListener('click', (e) => {
      if ((!dirtyForm && !aiPending()) || submitting) return;
      const el = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (!el) return;
      const href = el.getAttribute('href') || '';
      // 锚点、下载、新窗口、跨源链接都不拦
      if (!href || href.startsWith('#') || el.target === '_blank' || el.hasAttribute('download')) return;
      if (/^[a-z]+:/i.test(href) && !href.startsWith(location.origin)) return;
      if (!ask()) {
        e.preventDefault();
        e.stopPropagation();
      } else {
        submitting = true;
      }
    }, true);
  }

  /* ============================ 服务端提示条（flash） ============================ */
  // 设置页保存后跳 #ai / #notify 这类锚点，页面滚到目标卡片，页头的提示条就在视口外（CSS 里是 sticky，
  // 跟着滚）。几秒后淡出并恢复成普通块，免得长期占着顶部。只改 style，不动 DOM 结构
  // —— <div class="flash 类型"><span>… 是青账契约用正则解析的标记，加属性或 class 都会让它失配。
  function initFlash() {
    // 用后代选择器而不是直接子元素：搜索页的三条提示嵌在 .card 里（不是 .content 的直接子元素），
    // 只处理 `.content > .flash` 的话它们会永远保持 sticky、滚动时一直压在结果表上
    const els = document.querySelectorAll('.content .flash');
    if (!els.length) return;
    // 服务端提示条（保存成功 / 操作失败）读屏听不到：整页重载后焦点回到文档开头，提示条既不在焦点处也不播报。
    // 不能给那个 div 加属性（青账契约按正则解析它），套一层又会把它变成 sticky 的包含块（吸顶失效），
    // 所以写进 layout 里常驻的 sr-only live region —— 内容在加载后才写入，live region 只播报「变化」。
    const say = $('#flash-say');
    if (say) setTimeout(() => { say.textContent = (els[0].textContent || '').trim(); }, 120);
    setTimeout(() => {
      els.forEach((el) => {
        el.style.transition = 'opacity .6s ease';
        el.style.opacity = '0';
        setTimeout(() => {
          el.style.position = 'static';
          el.style.boxShadow = 'none';
          el.style.opacity = '1';
        }, 650);
      });
    }, 8000);
  }

  /**
   * 记一笔：窄屏把保存卡挪到分类栅格之前。
   * 原来只用 CSS order 改视觉顺序，读屏与键盘仍按 DOM 顺序走 —— 要滑过近两百个可聚焦的分类项才到
   * 「保存这一笔」。这里直接改 DOM 顺序（表单提交不受影响），宽屏移回原位。
   */
  function initTxnSaveOrder() {
    const side = document.querySelector('.txn-side');
    const bar = document.querySelector('.txn-save-bar');
    const cat = document.getElementById('f-cat-wrap');
    if (!side || !bar || !cat) return;
    const narrow = window.matchMedia('(max-width: 1100px)');
    // 宽屏的「原位」是保存卡下面的那个兄弟节点（提示卡）：appendChild 会把它挪到末尾、掉到提示卡下面
    const home = bar.nextElementSibling;
    const apply = () => {
      if (narrow.matches) {
        if (bar.nextElementSibling !== cat) side.insertBefore(bar, cat);
      } else if (bar.nextElementSibling !== home) {
        side.insertBefore(bar, home);
      }
    };
    apply();
    if (narrow.addEventListener) narrow.addEventListener('change', apply);
  }

  /**
   * 借贷台账：勾着「同时生成账户流水」时到期日没地方存（只记流水、不写台账表）。
   * 把到期日输入框置灰并说清原因 —— 原来用户填了到期日会被静默丢掉，永远等不到提醒。
   */
  function initDebtForm() {
    const box = document.getElementById('f-create_txn');
    const due = document.getElementById('f-due_date');
    if (!box || !due) return;
    const hint = document.getElementById('f-due_date-hint');
    const sync = () => {
      due.disabled = box.checked;
      if (box.checked) due.value = '';
      if (hint) hint.textContent = box.checked ? '生成流水时不能登记到期日：取消勾选才能填' : '';
    };
    box.addEventListener('change', sync);
    sync();
  }

  /**
   * 把字段下面的 .help 说明挂到控件上（aria-describedby）：读屏用户聚焦输入框时能听到口径说明，
   * 原来只有眼睛看得见。模板里逐个加 id 太散（三十多处），这里统一在加载后接一次；
   * 已经有 id 的 .help 不动（有的被 JS 当写入目标，比如借贷页的到期日提示）
   */
  function initHelpDescribedBy() {
    document.querySelectorAll('.field .help').forEach((help, i) => {
      if (help.id) return;
      const field = help.closest('.field');
      if (!field) return;
      const ctrl = field.querySelector('input:not([type="hidden"]), select, textarea');
      if (!ctrl) return;
      // 用元素序号而不是控件 id：同一个字段挂两条说明时（设置页「API Key」就是）按控件 id 生成会撞成同一个 id，
      // 重复 id 是非法 HTML，且 aria-describedby 只会解析到第一条
      const id = 'hl-help-' + i;
      help.id = id;
      const cur = ctrl.getAttribute('aria-describedby');
      ctrl.setAttribute('aria-describedby', cur ? cur + ' ' + id : id);
    });
  }

  /**
   * 校验失败时把出错的字段标给读屏（aria-invalid，并把错误提示挂到它上面）：
   * 错误文案在表单顶部，读屏用户听得到「哪里错了」却不知道是哪个输入框。
   * 字段名由路由从领域错误的 e.field 带来（见 lib/errors.js 的 fieldError / invalid 的第二个参数），
   * 写在错误容器的 data-error-fields 上；没带字段名的错误（系统错误、整表错误）什么都不做。
   * 不移动焦点：焦点已经在错误容器上，自动聚焦输入框会在手机上弹软键盘。
   */
  function initAriaInvalid() {
    // 两种来源：① 原地重渲染的表单错误条（#form-error，字段名写在它的 data-error-fields 上）；
    // ② flash + 跳转的页面（#flash-error-fields，字段名由 failFlash 从领域错误带过来）
    const box = document.getElementById('form-error');
    const flashBox = document.getElementById('flash-error-fields');
    const source = box || flashBox;
    if (!source) return;
    const fields = String(source.dataset.errorFields || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!fields.length) return;
    const inForm = !!box;
    const scope = (box && box.closest('form')) || document;
    // 错误提示挂在哪个元素上：原地重渲染用错误条自己；flash 型用布局里那个 sr-only 播报区（.flash 自身不能加属性）
    const descId = inForm ? box.id : 'flash-say';
    const descEl = document.getElementById(descId);
    // checkVisibility 是较新的 API（Chrome 105+ / Safari 17.4+ / Firefox 125+）：老内核上直接调用会抛错，
    // 而这个函数在 DOMContentLoaded 的初始化链里，抛错会带走后面所有初始化 —— 退到 offsetParent 判可见
    const visible = (el) => (typeof el.checkVisibility === 'function'
      ? el.checkVisibility({ contentVisibilityAuto: true, opacityProperty: true, visibilityProperty: true })
      : !!el.offsetParent);
    fields.forEach((name) => {
      if (!/^[a-z_]+$/i.test(name)) return; // 字段名来自服务端常量，仍挡住意外值
      // 分摊行没有单一控件名：整组标成无效
      if (name === 'splits') {
        const group = scope.querySelector('#split-rows');
        if (group) group.setAttribute('aria-invalid', 'true');
        return;
      }
      const els = Array.from(scope.querySelectorAll('[name="' + name + '"]')).filter((el) => el.type !== 'hidden');
      let targets = els;
      if (!inForm) {
        // flash 型（跳转后）：同名控件可能属于好几个表单，只在「唯一可见的那一个」时标，宁可漏标也不错标
        targets = els.filter(visible);
        if (targets.length !== 1) targets = [];
      } else if (els.length > 1) {
        // 逐行字段（周期账单明细）同名多份：整组标一次，免得把没问题的行也标成无效
        const group = els[0].closest('[role="group"]');
        targets = group ? [group] : [];
      }
      targets.forEach((el) => {
        el.setAttribute('aria-invalid', 'true');
        if (!descEl) return;
        const cur = el.getAttribute('aria-describedby');
        el.setAttribute('aria-describedby', cur ? cur + ' ' + descId : descId);
      });
    });
  }

  /** 登录页的「显示密码」：手机上输错一个字符看不出来，又没有别的补救办法（登录页也加载 app.js） */
  function initPasswordToggle() {
    const btn = document.getElementById('pw-toggle');
    const input = document.getElementById('f-password');
    if (!btn || !input) return;
    btn.addEventListener('click', () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.setAttribute('aria-pressed', show ? 'true' : 'false');
      btn.textContent = show ? '隐藏密码' : '显示密码';
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    // 刚登出：打一个标记，bfcache 还原上一页时强制重载（见 pageshow 的注释）
    try {
      if (location.pathname === '/login' && new URLSearchParams(location.search).has('loggedout')) {
        localStorage.setItem('hl-logged-out', String(Date.now()));
      }
    } catch (err) { /* 没有 sessionStorage 就靠 Clear-Site-Data */ }
    toastBox(); // live region 先注册好，之后的 toast 才播报得出来
    initOfflineHint();
    initKeyboardOffset();
    initSubmitGuard();
    initPasswordToggle();
    initSidebar();
    initFilterDetails();
    initHelpDescribedBy();
    initAriaInvalid();
    initNavDrawer();
    initNativeBack();
    initUserMenu();
    initAvatarUpload();
    initTxnForm();
    initTxnSaveOrder();
    initDebtForm();
    initCalendar();
    initImportPage();
    initSettings();
    initBulk();
    initConfirm();
    initLightbox();
    initListActions();
    initNumberInputs();
    initCopy();
    initDataActions();
    initFlash();
    initUnsavedGuard();
  });
})();
