/* ============================================================
   家账簿 · AI 记账助手（全局浮动面板）
   依赖 layout.ejs 注入的 #aiFab / #aiPanel 结构与 meta[name=csrf]
   ============================================================ */
'use strict';
(function () {
  const fab = document.getElementById('aiFab');
  const panel = document.getElementById('aiPanel');
  if (!fab || !panel) return;

  const $ = (id) => document.getElementById(id);
  const msgs = $('aiMsgs');
  const textEl = $('aiText');
  const sendBtn = $('aiSend');
  const attachBtn = $('aiAttach');
  const cameraBtn = $('aiCamera');
  const modeBtn = $('aiMode');
  const talkBtn = $('aiTalk');
  const fileEl = $('aiFile');
  const cameraEl = $('aiCameraFile');
  const thumbsEl = $('aiThumbs');
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';

  const pendingImages = []; // { dataUrl, name }
  let busy = false;
  let speech = null;

  // /ai 页把面板挂进页面当「全屏版」：同一个组件，页面里不再有第二套输入，也不再有悬浮入口
  const mount = document.getElementById('aiPanelMount');
  const inline = !!mount;
  if (inline) {
    panel.classList.add('ai-panel-inline');
    panel.classList.remove('hidden');
    mount.appendChild(panel);
    fab.classList.add('hidden');
    const closeBtn = $('aiClose');
    if (closeBtn) closeBtn.classList.add('hidden');
    restorePending();
  }

  function esc(s) {
    // 与 app.js 的 esc 一致：五个字符全转义。靠 textContent 兜只转 & < >，哪天拿它拼属性就是 XSS
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* ------------------------------ 开合 ------------------------------ */
  let unregisterOverlay = null;
  // 浮动形态下面板盖在正文之上：按对话框播报，并把背景（侧栏 / 正文 / 底栏）设为不可聚焦，
  // 否则键盘 Tab 会从面板末尾跳进被遮住的页面。/ai 页的 inline 形态是页面内容，不做这两件事。
  if (!inline) {
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.tabIndex = -1; // 只为编程聚焦：focus 一个 div 不会弹软键盘（输入框才会，用户明确要求别弹）
  }
  const lockBackdrop = (on) => {
    if (typeof window.hlSetInert !== 'function') return; // app.js 没加载时退化成不锁背景
    // skip-link 是 body 的直接子元素（在 .shell 之外）：不锁它的话，键盘用户从面板末尾 Tab 出去
    // 会落到「跳到主内容」上，再按回车跳进已被 inert 的 #main —— 焦点逃出模态框
    [document.getElementById('sidebar'), document.querySelector('main.main'), document.querySelector('.mobile-nav'),
      document.querySelector('.skip-link')]
      .forEach((el) => window.hlSetInert(el, on));
  };
  // 会话过期跳转前存下的内容（见 send 的 401 分支）：登录回来就恢复，不用重打一遍。
  // 抽成函数：原来只写在 open() 里，而 /ai 页是 inline 形态、open() 第一行就 return ——
  // 手机上浮动面板打不开，/ai 是唯一入口，那条路径上恢复永远不执行，文字与截图全丢。
  function restorePending() {
    try {
      const raw = sessionStorage.getItem('hl-ai-pending');
      if (raw) {
        sessionStorage.removeItem('hl-ai-pending');
        const saved = JSON.parse(raw) || {};
        if (saved.text && !textEl.value) { textEl.value = String(saved.text); textEl.style.height = 'auto'; textEl.style.height = Math.min(textEl.scrollHeight, 110) + 'px'; }
        if (Array.isArray(saved.images) && saved.images.length) { pendingImages.push(...saved.images); renderThumbs(); }
      }
    } catch (err) { /* 读不到就当没有 */ }
  }
  function open() {
    if (inline) return;
    restorePending();
    panel.classList.remove('hidden');
    fab.classList.add('hidden');
    msgs.scrollTop = msgs.scrollHeight;
    // 不主动 focus 输入框：手机上会自动弹键盘，把面板顶掉一半（用户 2026-12-20 明确要求别弹）。
    // 焦点给面板容器本身：键盘用户的 Tab 从面板内开始，也不会漏回被遮住的正文。
    panel.focus();
    lockBackdrop(true);
    // 进浮层栈：安卓返回键先关面板，而不是后退离开页面（app.js 没加载时没有这个函数，退化成普通关闭）
    if (typeof window.hlPushOverlay === 'function') unregisterOverlay = window.hlPushOverlay(close);
  }
  function close() {
    if (inline) return;
    panel.classList.add('hidden');
    fab.classList.remove('hidden');
    // 面板收起了就别让麦克风继续开着、也别让在途的转写继续上传计费：
    // 「转写中」收起面板同样要取消，否则结果会写进已经隐藏的输入框
    if (voiceUi.state !== 'idle') cancelTalk();
    lockBackdrop(false);
    // 焦点还给入口：否则键盘用户收起面板后焦点落回 body，得从头 Tab 一遍
    fab.focus();
    if (unregisterOverlay) { unregisterOverlay(); unregisterOverlay = null; }
  }
  if (!inline) {
    fab.addEventListener('click', open);
    $('aiClose').addEventListener('click', close);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !panel.classList.contains('hidden')) close();
    });
  }
  $('aiClear').addEventListener('click', () => {
    // 有请求在途时不清空：响应回来后答案会孤零零挂在一个空对话里，用户对不上是哪一句的结果
    if (busy) return;
    // 「确认记入」在途（按钮置灰）时也不清空：请求回来后气泡会被重写成「已记 N 笔」，而那个气泡已经不在文档里了 ——
    // 用户看不到结果，账却已经记进去了（原来只看 .ai-confirm-btn 存在就弹确认框，点确定照样摘掉）。
    if (msgs.querySelector('.ai-confirm-btn:disabled')) return;
    // 有未确认的识别结果时先问一句：清空会把「确认记入 / 取消」一起删掉，只能重新识别
    // （重新调模型、重新上传图片）。手机上垃圾桶紧挨着「收起」，很容易点错。
    if (msgs.querySelector('.ai-confirm-btn') && !confirm('清空对话？还没确认记入的识别结果会丢失，需要重新识别。')) return;
    while (msgs.children.length > 1) msgs.removeChild(msgs.lastChild);
  });

  /* --------------------------- 输入与附件 --------------------------- */
  textEl.addEventListener('input', () => {
    textEl.style.height = 'auto';
    textEl.style.height = Math.min(textEl.scrollHeight, 110) + 'px';
  });
  textEl.addEventListener('keydown', (e) => {
    // 中文输入法组字时按回车是「上屏」而不是发送：不排除的话半句拼音就被发出去了
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });
  sendBtn.addEventListener('click', send);
  /** 选图 / 拍照共用：最多 6 张、单张不超过 8MB */
  let adding = 0; // 正在读的图片数：读图是异步的，上限判断必须把它算进去，
                  // 否则连选两次（第二次的循环在第一次还在读图时跑）会双双通过检查、最后超限
  async function addFiles(files) {
    let dropped = 0;
    let notImage = 0;
    for (const f of Array.from(files || [])) {
      // 超限不能静默丢：用户以为 7 张都挂上了，缩略图区只有 6 张，核对金额时对不上
      if (pendingImages.length + adding >= 6) { dropped++; continue; }
      // 非图片也照收的话，会整段 base64 塞进 JSON body（单张上限 8MB），最后只收到一句笼统的「识别失败」
      if (!String(f.type || '').startsWith('image/')) { notImage++; continue; }
      // 手机直接选原图十几 MB：不在这里拦的话会撞服务端 body 上限，只回一句笼统的「识别失败」
      if (f.size > 8 * 1024 * 1024) {
        addBubble('bot error', `图片「${esc(f.name)}」超过 8MB，请压缩或换一张`);
        continue;
      }
      adding += 1;
      let dataUrl;
      try { dataUrl = await readImage(f); } finally { adding -= 1; }
      if (!dataUrl) {
        addBubble('bot error', `图片「${esc(f.name)}」读不出来，已跳过`);
        continue;
      }
      pendingImages.push({ dataUrl, name: f.name });
    }
    if (dropped) addBubble('bot error', `一次最多 6 张，已忽略多出来的 ${dropped} 张`);
    if (notImage) addBubble('bot error', `已跳过 ${notImage} 个非图片文件（AI 记账只认账单截图）`);
    renderThumbs();
  }
  attachBtn.addEventListener('click', () => fileEl.click());
  fileEl.addEventListener('change', () => { addFiles(fileEl.files); fileEl.value = ''; });
  if (cameraBtn && cameraEl) {
    // 带 capture 的 input 在安卓 WebView（APK）里会被 Capacitor 转成直接调相机；📎 那个走文件选择器
    cameraBtn.addEventListener('click', () => cameraEl.click());
    cameraEl.addEventListener('change', () => { addFiles(cameraEl.files); cameraEl.value = ''; });
  }
  // 粘贴 / 拖拽截图：AI 页原来有这两个入口，合并后不能丢
  panel.addEventListener('paste', (e) => {
    const files = (e.clipboardData && e.clipboardData.files) || [];
    if (files.length) { e.preventDefault(); addFiles(files); }
  });
  ['dragenter', 'dragover'].forEach((ev) => panel.addEventListener(ev, (e) => e.preventDefault()));
  panel.addEventListener('drop', (e) => {
    e.preventDefault();
    if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files);
  });

  /* --------------------------- 语音输入（按住说话） --------------------------- */
  // 与 /ai 页共用 app.js 的 window.hlSpeech（app.js 没加载或浏览器不支持时保持隐藏）。
  // 识别结果只填进输入框、不自动发送：语音可能听错金额，让用户看一眼再点 ➤
  // （开了「识别后自动入库」时发送即入账，更该留这一步）。
  const HOLD_MIN_MS = 400;   // 按住不足这么久算误触：直接取消并提示「按住说话」
  const CANCEL_DY = 70;      // 手指上滑超过这么多像素进入取消区
  const MAX_TALK_MS = 60000; // 保险：浏览器语音引擎自己不会停，到点由界面收工
  const voiceUi = createVoiceUi();
  let pressing = false;      // 手指是否还按着（松手 / 被系统打断时置 false）
  let voiceMode = false;     // 输入栏当前是键盘模式还是语音模式
  let downAt = 0;
  let downY = 0;
  let cancelling = false;
  let maxTimer = 0;

  if (modeBtn && talkBtn && typeof window.hlSpeech === 'function') {
    speech = window.hlSpeech({
      onResult: (text) => voiceUi.setLiveText(text),
      onLevel: (lv) => voiceUi.setLevel(lv),
      onError: (code) => voiceUi.fail(window.hlSpeechError ? window.hlSpeechError(code) : '语音识别失败'),
      onEnd: (info) => {
        if (!info || info.cancelled) return; // 取消：什么都不做
        if (info.failed) return;             // 失败已经由 onError 提示过
        voiceUi.done(info.text || voiceUi.liveText);
      },
      onEngine: (name, index) => voiceUi.setEngine(name, index),
    });
    if (speech) {
      modeBtn.hidden = false;
      modeBtn.addEventListener('click', () => setVoiceMode(!voiceMode));
      talkBtn.addEventListener('pointerdown', onPointerDown);
      // 长按别弹系统菜单：安卓 WebView 会弹「复制 / 保存」那类菜单，把按住打断
      talkBtn.addEventListener('contextmenu', (e) => e.preventDefault());
      // 移动与松手必须挂在 window 上：浮层弹出来会盖住按钮，手指在浮层上松开时按钮收不到事件，
      // 结果就是「松手了还在录」，一直录到 60 秒上限（用户真机踩过）
      window.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
      ['pointerup', 'touchend', 'mouseup'].forEach((t) => window.addEventListener(t, onRelease, { capture: true, passive: true }));
      ['pointercancel', 'touchcancel'].forEach((t) => window.addEventListener(t, onInterrupt, { capture: true, passive: true }));
      // 键盘回车 / 空格触发的是 click（detail 为 0）：键盘没法「按住」，按「点一下开始、再点一下结束」处理
      talkBtn.addEventListener('click', (e) => {
        if (e.detail !== 0) return; // 鼠标 / 触摸的点击已经由 pointer 事件处理
        if (voiceUi.state === 'recording') stopTalk();
        else if (voiceUi.state === 'transcribing') cancelTalk();
        else if (voiceUi.state === 'idle') startTalk();
      });
      // 转写期间点浮层任意处 = 取消（长录音转写要等几秒，得给个退出口）；录音期间在浮层上再按一下 = 结束
      // 同一次按压会先来 pointerdown 再来 click：结束录音的那一下不能紧接着被 click 当成「转写中取消」
      let stoppedByMask = false;
      voiceUi.mask.addEventListener('pointerdown', () => {
        stoppedByMask = false;
        if (voiceUi.state === 'recording') { stoppedByMask = true; stopTalk(); }
      });
      voiceUi.mask.addEventListener('click', () => {
        if (stoppedByMask) { stoppedByMask = false; return; }
        if (voiceUi.state === 'transcribing') cancelTalk();
      });
      document.addEventListener('keydown', (e) => {
        if (voiceUi.state === 'idle') return;
        // 转写最长几十秒，键盘用户必须能取消（原来只有录音中认 Escape，转写中只能干等）
        if (e.key === 'Escape') { cancelTalk(); return; }
        // 浮层声明了 aria-modal：Tab 不能落到被遮住的页面上（浮层里没有可聚焦控件，焦点钉在遮罩上）
        if (e.key === 'Tab') e.preventDefault();
      });
      // 切后台就别让麦克风一直开着
      document.addEventListener('visibilitychange', () => { if (document.hidden && voiceUi.recording) cancelTalk(); });
    }
  }

  /** 微信式输入栏：键盘模式是输入框，语音模式整条换成「按住 说话」大按钮 */
  function setVoiceMode(on) {
    if (on && voiceUi.recording) cancelTalk();
    voiceMode = on;
    talkBtn.hidden = !on;
    textEl.hidden = on;
    modeBtn.innerHTML = on ? ICON_KEYBOARD : ICON_MIC;
    modeBtn.title = on ? '键盘输入' : '语音输入';
    modeBtn.setAttribute('aria-label', on ? '键盘输入' : '语音输入');
    // 切回键盘模式也不 focus：要打字用户自己点输入框，否则手机上每次识别完都弹键盘
  }

  function startTalk() {
    cancelling = false;
    pressing = true;
    voiceUi.open();
    clearTimeout(maxTimer);
    maxTimer = setTimeout(() => { if (voiceUi.state === 'recording') stopTalk(); }, MAX_TALK_MS);
    speech.start();
  }
  function stopTalk() {
    clearTimeout(maxTimer);
    pressing = false;
    voiceUi.setTranscribing();
    speech.stop();
  }
  function cancelTalk(hint) {
    clearTimeout(maxTimer);
    pressing = false;
    speech.cancel();
    voiceUi.close();
    if (hint) addBubble('bot', esc(hint));
  }
  /** 取事件里的纵坐标：指针 / 触摸 / 鼠标三种形态都兼容 */
  function pointY(e) {
    if (e.touches && e.touches.length) return e.touches[0].clientY;
    if (e.changedTouches && e.changedTouches.length) return e.changedTouches[0].clientY;
    return typeof e.clientY === 'number' ? e.clientY : downY;
  }
  function onPointerDown(e) {
    if (e.button > 0) return;
    e.preventDefault();
    if (voiceUi.state !== 'idle') return; // 录音中 / 转写中：这次按下不算开始
    downAt = Date.now();
    downY = pointY(e);
    startTalk();
  }
  function onPointerMove(e) {
    if (!pressing || voiceUi.state !== 'recording') return;
    const c = downY - pointY(e) > CANCEL_DY;
    if (c !== cancelling) { cancelling = c; voiceUi.setCancelling(c); }
  }
  function onRelease() {
    pressing = false;
    // 不再只认「开始那根手指」：录音中收到任何松手都收工，免得 pointerup 丢了麦克风一直开着
    if (voiceUi.state !== 'recording') return; // 空闲 / 转写中：这次松手不算
    if (cancelling) { cancelTalk(); return; }
    if (Date.now() - downAt < HOLD_MIN_MS) { cancelTalk('按住说话，说完松开'); return; }
    stopTalk();
  }
  function onInterrupt() {
    // 系统把手势接管了（滚动、弹窗之类）：当取消处理，别让麦克风一直开着
    pressing = false;
    if (voiceUi.state === 'recording') cancelTalk();
  }

  /**
   * 按住说话的浮层：实时文字 + 波形 + 计时 + 取消态。
   * DOM 由脚本创建（不改视图），状态机：idle → recording → transcribing → idle
   */
  function createVoiceUi() {
    const mask = document.createElement('div');
    mask.className = 'vo-mask hidden';
    // 按住说话时这块浮层盖住整个面板：标成对话框并给名字，读屏才知道「现在在语音输入」而不是一片空白。
    // tabindex="-1"：打开时把焦点接进来（浮层不是输入框，手机上不会弹软键盘）
    mask.setAttribute('role', 'dialog');
    mask.setAttribute('aria-modal', 'true');
    mask.setAttribute('aria-label', '语音输入');
    mask.setAttribute('tabindex', '-1');
    mask.innerHTML = ''
      // aria-live 只挂在实时文字上：面板里还有每 250ms 刷新的计时器和波形，整个面板都播报会把读屏刷屏
      + '<div class="vo-panel">'
      + '<div class="vo-text" role="status" aria-live="polite"><span class="vo-live"></span><i class="vo-caret"></i></div>'
      + '<div class="vo-wave">' + '<i></i>'.repeat(16) + '</div>'
      + '<div class="vo-meta"><span class="vo-time">00:00</span><span class="vo-engine"></span></div>'
      + '<div class="vo-hint"></div>'
      + '</div>';
    document.body.appendChild(mask);
    const liveEl = mask.querySelector('.vo-live');
    const bars = Array.from(mask.querySelectorAll('.vo-wave i'));
    const timeEl = mask.querySelector('.vo-time');
    const engineEl = mask.querySelector('.vo-engine');
    const hintEl = mask.querySelector('.vo-hint');
    return {
      mask,
      state: 'idle',
      liveText: '',
      level: 0,
      levelAt: 0,
      startedAt: 0,
      raf: 0,
      timer: 0,
      get recording() { return this.state === 'recording'; },
      open() {
        this.state = 'recording';
        this.liveText = '';
        this.level = 0;
        this.levelAt = 0;
        this.startedAt = Date.now();
        liveEl.textContent = '';
        engineEl.textContent = '';
        mask.classList.remove('hidden', 'vo-cancel');
        mask.focus({ preventScroll: true });
        // 进浮层栈：安卓返回键先关浮层，而不是后退离开页面（正在录 / 正在转写的这一轮全丢）
        if (typeof window.hlPushOverlay === 'function') {
          this.unregisterOverlay = window.hlPushOverlay(() => { if (voiceUi.state !== 'idle') cancelTalk(); });
        }
        this.setHint();
        this.tick();
        this.timer = setInterval(() => this.tick(), 250);
        const loop = () => { this.draw(); this.raf = requestAnimationFrame(loop); };
        this.raf = requestAnimationFrame(loop);
        talkBtn.classList.add('vo-active');
        talkBtn.textContent = '松开 结束';
      },
      close() {
        this.state = 'idle';
        if (this.timer) { clearInterval(this.timer); this.timer = 0; }
        if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
        mask.classList.add('hidden');
        mask.classList.remove('vo-cancel');
        if (this.unregisterOverlay) { this.unregisterOverlay(); this.unregisterOverlay = null; }
        // 焦点还给了「按住 说话」按钮（它是这个浮层的开关）；按钮已经不在了（识别完切回键盘模式）就不动焦点，
        // 免得焦点落到一个已经隐藏的元素上、键盘用户从头 Tab
        if (!talkBtn.hidden) talkBtn.focus({ preventScroll: true });
        // 识别完切回键盘模式时「按住 说话」已经隐藏：焦点交给模式切换按钮（按钮不会弹软键盘），
        // 否则焦点落到 body，键盘用户得从文档开头重新 Tab
        else if (modeBtn && !modeBtn.hidden) modeBtn.focus({ preventScroll: true });
        talkBtn.classList.remove('vo-active');
        talkBtn.textContent = '按住 说话';
      },
      setLiveText(text) { this.liveText = String(text || ''); liveEl.textContent = this.liveText; },
      setLevel(lv) { this.level = lv; this.levelAt = Date.now(); },
      setEngine(name, index) {
        engineEl.textContent = name === 'asr'
          ? (index > 0 ? '系统语音不可用 · 录音识别' : '录音识别')
          : (name === 'native' ? '系统语音识别' : '浏览器语音识别');
      },
      setCancelling(on) { mask.classList.toggle('vo-cancel', !!on); this.setHint(); },
      /** 录音结束、开始转写：计时停在录音时长上、波形静止，别让人以为还在录 */
      setTranscribing() {
        this.state = 'transcribing';
        if (this.timer) { clearInterval(this.timer); this.timer = 0; }
        if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
        bars.forEach((b) => { b.style.transform = 'scaleY(1)'; });
        this.setHint();
      },
      setHint() {
        if (this.state === 'transcribing') { hintEl.textContent = '正在转写…（点一下取消）'; return; }
        if (mask.classList.contains('vo-cancel')) { hintEl.textContent = '松开取消'; return; }
        hintEl.textContent = '上滑取消 · 松开结束';
      },
      tick() {
        const s = Math.floor((Date.now() - this.startedAt) / 1000);
        timeEl.textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
      },
      /** 波形：有音量就跟着音量跳，没有（浏览器语音引擎拿不到音量）就做个「在听」的起伏 */
      draw() {
        // 系统开了「减少动态效果」就不画波形：它是 JS 每帧改 16 根柱子的内联 height，
        // CSS 的 transition-duration 拦不住（app.css 里那条 reduced-motion 规则只管 CSS 动画）
        if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        const t = Date.now();
        const hasLevel = t - this.levelAt < 400;
        bars.forEach((b, i) => {
          const wave = Math.abs(Math.sin(i * 0.7 + t / 140));
          const h = hasLevel ? 8 + this.level * 34 * (0.35 + 0.65 * wave) : 8 + 6 * wave;
          // 写 transform 而不是 height：合成层属性，不触发布局（原来每帧改 height 且带 height 过渡，
          // 等于每帧重启一次过渡 → 每帧一次样式重算 + 布局 + 整屏遮罩重绘）
          b.style.transform = 'scaleY(' + (h / 8).toFixed(3) + ')';
        });
      },
      fail(msg) { this.close(); addBubble('bot error', esc(msg)); },
      done(text) {
        const t = String(text || '').trim();
        // 先切回键盘模式再收摊：close() 里「按钮已经不在了就不动焦点」的判断才会命中（焦点交给模式切换按钮）。
        // 原来先 close() 把焦点给了 talkBtn、随后 setVoiceMode(false) 把它藏掉，焦点直接落到 body。
        // 写值也必须在切模式之后：输入框还 hidden 时 scrollHeight 是 0，自适应高度会把高度压成 0（长句被裁成一行半）
        setVoiceMode(false);
        this.close();
        if (!t) { addBubble('bot error', esc('没听清，请再说一次')); return; }
        textEl.value = t;
        textEl.dispatchEvent(new Event('input')); // 触发输入框自适应高度
      },
    };
  }

  function readImage(file) {
    return new Promise((resolve) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => resolve('');
      fr.readAsDataURL(file);
    });
  }

  function renderThumbs() {
    thumbsEl.innerHTML = '';
    thumbsEl.classList.toggle('hidden', !pendingImages.length);
    pendingImages.forEach((p, i) => {
      const d = document.createElement('div');
      d.className = 't';
      const img = document.createElement('img');
      img.src = p.dataUrl;
      img.alt = '';
      d.appendChild(img);
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = '✕';
      b.title = '移除';
      b.setAttribute('aria-label', '移除这张截图');
      b.addEventListener('click', () => { pendingImages.splice(i, 1); renderThumbs(); });
      d.appendChild(b);
      thumbsEl.appendChild(d);
    });
  }

  /* ------------------------------ 气泡 ------------------------------ */
  function addBubble(cls, html) {
    const d = document.createElement('div');
    d.className = 'ai-bubble ' + cls;
    d.innerHTML = html;
    msgs.appendChild(d);
    msgs.scrollTop = msgs.scrollHeight;
    return d;
  }

  function showTyping() {
    const d = document.createElement('div');
    d.className = 'ai-bubble bot';
    d.id = 'aiTyping';
    d.innerHTML = '<span class="ai-typing"><i></i><i></i><i></i></span>';
    msgs.appendChild(d);
    msgs.scrollTop = msgs.scrollHeight;
  }
  function hideTyping() {
    const t = document.getElementById('aiTyping');
    if (t) t.remove();
  }

  // 图标与视图同一套线性风格（.ic：24 视框 / 2px 线宽 / currentColor），不用 emoji ——
  // emoji 在不同系统上长得不一样，线性图标才能和侧栏、输入栏的按钮对得上
  const ICON_MIC = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0"/><path d="M12 18v3"/></svg>';
  const ICON_KEYBOARD = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6.5 10h.01"/><path d="M10 10h.01"/><path d="M13.5 10h.01"/><path d="M17 10h.01"/><path d="M7.5 14.5h9"/></svg>';
  const ICON_INCOME = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5v10"/><path d="M7.5 9.5 12 14l4.5-4.5"/><path d="M4.5 19.5h15"/></svg>';
  const ICON_EXPENSE = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 14V4"/><path d="M7.5 8.5 12 4l4.5 4.5"/><path d="M4.5 19.5h15"/></svg>';
  const ICON_TRANSFER = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9h13"/><path d="M13.5 5.5 17 9l-3.5 3.5"/><path d="M20 15H7"/><path d="M10.5 11.5 7 15l3.5 3.5"/></svg>';

  /** 站点本位币（layout 的 meta；老页面没有这个 meta 时按 CNY） */
  function baseCurrency() {
    const m = document.querySelector('meta[name="base-currency"]');
    return m && m.content ? m.content : 'CNY';
  }

  /** 金额按币种显示符号：写死 ¥ 的话，本位币不是 CNY 的站点与外币条目都会标错 */
  function fmtCents(c, currency) {
    const cur = String(currency || baseCurrency()).toUpperCase();
    // 表要与服务端 src/lib/util.js 的 CURRENCY_SYMBOL 一致（11 种），少 5 种时外币条目会标成「KRW 」而不是 ₩
    const known = {
      CNY: '¥', USD: '$', EUR: '€', GBP: '£', HKD: 'HK$', JPY: '¥',
      KRW: '₩', SGD: 'S$', AUD: 'A$', CAD: 'C$', TWD: 'NT$',
    }[cur];
    // 未知币种要拼进 innerHTML：必须转义（服务端 normalizeItem 已收敛成 3 位字母，这里是第二道）
    const sym = known || `${esc(cur)} `;
    // 用 toLocaleString 而不是 toFixed：大额（房贷 / 理财）在草稿卡里原来没有千分位，
    // 与账单明细、导入预览（都用千分位）显示成两种样子，核对金额时容易看错位
    return sym + ((Number(c || 0) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  }

  /** 暂填账户的下拉：选项来自 data.accounts（只在有暂填条目时才非空），选中项是服务端暂填的那个 */
  function guessedAccountSelect(accounts, it, index) {
    const opts = accounts.map((a) => (
      `<option value="${esc(a.id)}"${String(a.id) === String(it.account_id) ? ' selected' : ''}>${esc(a.name)}</option>`
    )).join('');
    return `<select data-guessed="${index}" aria-label="选择付款账户">${opts}</select>`;
  }

  /**
   * 转账草稿缺转入账户时的下拉：没有它「确认记入」必然被内核拒（转账需要两端账户），
   * 用户只能取消整批 —— 规则引擎是未配模型时的默认路径，「转账 500」这类句子正好落在这条路上。
   * 第一个选项是「请选择」且默认选中：不能默认选中某个账户，否则下拉显示的与实际提交的不是同一个。
   */
  function toAccountSelect(accounts, it, index) {
    const opts = '<option value="" selected disabled>请选择转入账户</option>' + accounts.map((a) => (
      `<option value="${esc(a.id)}"${String(a.id) === String(it.to_account_id) ? ' selected' : ''}>${esc(a.name)}</option>`
    )).join('');
    return `<select data-to-account="${index}" aria-label="选择转入账户">${opts}</select>`;
  }

  /** 「到记一笔补录」的预填链接（/transactions/new 支持 type / amount / date / merchant / note / currency 预填） */
  function manualHref(it) {
    const qs = new URLSearchParams();
    qs.set('type', String((it && it.type) || 'expense'));
    if (it && it.amount_cents != null) qs.set('amount', (Number(it.amount_cents) / 100).toFixed(2));
    if (it && it.txn_date) qs.set('date', String(it.txn_date).slice(0, 10));
    if (it && it.merchant) qs.set('merchant', String(it.merchant));
    if (it && it.note) qs.set('note', String(it.note));
    if (it && it.currency) qs.set('currency', String(it.currency));
    return '/transactions/new?' + qs.toString();
  }

  /**
   * 自动入库时被跳过的条目逐笔点名：服务端原来只给一句计数（「有 N 笔没认出付款账户」），
   * 用户不知道是哪几笔没进账，只能自己对着原图找。
   */
  function skippedHtml(data) {
    const list = (data && data.skipped) || [];
    if (!list.length) return '';
    return '<div class="tiny muted mt4">这 ' + list.length + ' 笔没有自动入账，点条目可以带预填到「记一笔」补录：'
      + list.map((it) => `<a href="${esc(manualHref(it))}">${esc(it.merchant || '一笔')} ${esc(fmtCents(it.amount_cents, it.currency))}</a>`
        + (it.reason === 'account_unresolved' ? '（没认出付款账户）' : '（把握不足）')).join('、')
      + '</div>';
  }

  function resultHtml(data) {
    let h = '';
    if (Array.isArray(data.items) && data.items.length) {
      h += '<div>';
      const accounts = Array.isArray(data.accounts) ? data.accounts : [];
      data.items.forEach((it, i) => {
        const income = it.type === 'income';
        const transfer = it.type === 'transfer';
        const title = it.merchant || it.note || (income ? '一笔收入' : transfer ? '一笔转账' : '一笔支出');
        // 账户是服务端暂填的（没认出付款账户）：那一段换成下拉让用户改，别让他照着错账户点「确认记入」；
        // 没有可选账户（不该发生）就退回原来的纯文本，一行都不多渲染
        const guessed = it.account_guessed === true && accounts.length > 0;
        const accountText = guessed ? '' : esc(it.account_name_resolved || '');
        // 转账不挂分类，显示两端账户；没识别出转入账户时明说，别让用户以为点「确认记入」就能记上
        const flow = transfer
          ? [accountText, esc(it.to_account_name_resolved || '（未识别转入账户）')].filter(Boolean).join(' → ')
          : [esc(it.category_path || '未分类'), accountText].filter(Boolean).join(' · ');
        // 草稿阶段的日期由下面那行行内编辑框负责：这里不能再印一份，否则改了日期副标题还写着旧值
        const sub = [flow, (!data.needs_confirm && it.txn_date) ? esc(it.txn_date) : ''].filter(Boolean).join(' · ');
        // 把握不足的条目要显眼：它照样能确认记入，但用户得先对照原图核对金额
        const shaky = it.low_confidence
          ? '<span class="ai-warn" style="display:inline-block;margin-top:4px">⚠ 识别把握不足，请对照原图核对</span>'
          : '';
        // 外币条目：AI 入口没有汇率输入框，内核又要求外币必须给真实汇率 → 提交必然失败。
        // 草稿上先说清楚，别让用户点「确认记入」撞一堵墙、报错还让他去填一个界面上不存在的字段
        const foreign = it.currency && String(it.currency).toUpperCase() !== String(baseCurrency()).toUpperCase()
          ? `<span class="ai-warn" style="display:inline-block;margin-top:4px">⚠ 外币（${esc(it.currency)}）：AI 入口不填汇率，这笔不会入库 → <a href="${esc(manualHref(it))}">到「记一笔」补录</a></span>`
          : '';
        // 下拉单独占一行：塞进上面那个 span 会被 white-space:nowrap + overflow:hidden 裁掉后面的日期
        const picker = guessed ? guessedAccountSelect(accounts, it, i) : '';
        // 转账缺转入账户：给一个下拉（原来只有一句「（未识别转入账户）」，「确认记入」必然被内核拒 → 死胡同）
        const toPicker = transfer && !it.to_account_id && accounts.length > 0 ? toAccountSelect(accounts, it, i) : '';
        // 草稿阶段给金额与日期的行内编辑：模型认错日期 / 金额时原来只能取消整批重发（截图还要重传）
        // 或先入账再去明细改。已入账的结果（needs_confirm 为假）不给改
        const editRow = data.needs_confirm
          ? '<div class="ai-edit-row">'
            + `<label>金额 <input type="text" inputmode="decimal" data-amt="${i}" value="${esc((Number(it.amount_cents) / 100).toFixed(2))}" aria-label="金额"></label>`
            + `<label>日期 <input type="date" data-date="${i}" value="${esc(String(it.txn_date || '').slice(0, 10))}" aria-label="日期"></label>`
            + '</div>'
          : '';
        h += '<div class="ai-record">'
          + `<span class="ico">${income ? ICON_INCOME : transfer ? ICON_TRANSFER : ICON_EXPENSE}</span>`
          + `<div class="m"><b>${esc(title)}</b><span>${sub}</span>${shaky}${foreign}${picker}${toPicker}${editRow}</div>`
          + `<span class="amt ${income ? 'income' : transfer ? '' : 'expense'}">${income ? '+' : transfer ? '' : '−'}${fmtCents(it.amount_cents, it.currency)}</span>`
          + '</div>';
      });
      h += '</div>';
      if (data.needs_confirm) {
        // 未开启「识别后自动入库」：先让用户核对，再决定记不记
        h += '<div class="ai-meta"><span>识别到 ' + data.items.length + ' 笔，确认后入账</span></div>'
          + '<div class="ai-actions">'
          + `<button type="button" class="ai-send ai-confirm-btn">确认记入 ${data.items.length} 笔</button>`
          + '<button type="button" class="ai-icon-btn ai-cancel-btn" title="不要记这笔">取消</button>'
          + '</div>';
      } else {
        const tag = data.engine === 'llm' ? (data.model ? `模型 ${data.model}` : 'AI 识别') : '规则解析';
        h += `<div class="ai-meta"><span>已记 ${data.created} 笔</span><span>·</span><span>${esc(tag)}</span><span>·</span><a href="/transactions">查看明细 →</a></div>`;
      }
    }
    if (data.errors && data.errors.length) {
      h += `<div class="ai-warn">⚠ ${esc(data.errors.join('；'))}</div>`;
    }
    if (data.warnings && data.warnings.length) {
      h += `<div class="ai-warn">⚠ ${esc(data.warnings.join('；'))}</div>`;
    }
    return h;
  }

  /**
   * 把识别结果转成 /api/ai/confirm 需要的字段。
   * 外币条目**不提交**：内核要求外币必须给真实汇率（rate 不能为 1），而 AI 草稿没有汇率输入框 ——
   * 提交上去只会整批失败，报错还让用户去填一个界面上不存在的字段。
   * @returns {{drafts: object[], skippedForeign: number, indexMap: number[]}}
   *   skippedForeign 是被跳过的外币条数；indexMap[i] 是 drafts[i] 在 items 里的下标 ——
   *   服务端的 failed_indexes 相对的是**提交上去的 drafts**，要换算回 items 才能过滤（见 bindConfirm）
   */
  function toDrafts(items) {
    const base = String(baseCurrency()).toUpperCase();
    const drafts = [];
    const indexMap = [];
    let skippedForeign = 0;
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      if (it.currency && String(it.currency).toUpperCase() !== base) { skippedForeign += 1; continue; }
      indexMap.push(i);
      drafts.push({
        type: it.type || 'expense',
        amount_cents: Number(it.amount_cents) || 0,
        // 不传币种：服务端按本位币兜底。写死 CNY 的话，本位币不是 CNY 的站点会被外币门禁整批拦下
        currency: it.currency || undefined,
        txn_date: it.txn_date,
        category_id: it.category_id || null,
        account_id: it.account_id || null,
        // 转账必须带上转入账户：漏了的话确认时内核直接拒，用户只能取消
        to_account_id: it.to_account_id || null,
        note: it.note || '',
        merchant: it.merchant || '',
      });
    }
    return { drafts, skippedForeign, indexMap };
  }

  /** 暂填账户的下拉：改选后写回 data.items，toDrafts() 与「确认记入」才会按用户选的那个账户入账 */
  function bindAccountSelects(bubble, data) {
    bubble.querySelectorAll('select[data-guessed]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const it = (data.items || [])[Number(sel.dataset.guessed)];
        const picked = (data.accounts || []).find((a) => String(a.id) === sel.value);
        if (!it || !picked) return;
        it.account_id = picked.id;
        it.account_name_resolved = picked.name;
      });
    });
    // 转账的「转入账户」下拉：选完写回 data.items，toDrafts() 才带得上（否则确认时内核拒「转账需要两端账户」）
    bubble.querySelectorAll('select[data-to-account]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const it = (data.items || [])[Number(sel.dataset.toAccount)];
        const picked = (data.accounts || []).find((a) => String(a.id) === sel.value);
        if (!it || !picked) return;
        it.to_account_id = picked.id;
        it.to_account_name_resolved = picked.name;
      });
    });
    // 金额 / 日期的行内编辑：改完写回 data.items，toDrafts() 才带得上
    bubble.querySelectorAll('input[data-amt]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const it = (data.items || [])[Number(inp.dataset.amt)];
        if (!it) return;
        const cents = Math.round(Number(String(inp.value).replace(/[^\d.-]/g, '')) * 100);
        // 非法就原样退回：别把草稿改成 0 元（内核会拒，用户还不知道是这里改坏的）
        if (!Number.isFinite(cents) || cents <= 0) {
          inp.value = (Number(it.amount_cents) / 100).toFixed(2);
          return;
        }
        it.amount_cents = cents;
        const rec = inp.closest('.ai-record');
        const amt = rec ? rec.querySelector('.amt') : null;
        if (amt) amt.textContent = (it.type === 'income' ? '+' : it.type === 'transfer' ? '' : '−') + fmtCents(cents, it.currency);
      });
    });
    bubble.querySelectorAll('input[data-date]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const it = (data.items || [])[Number(inp.dataset.date)];
        if (!it || !inp.value) return;
        it.txn_date = inp.value;
      });
    });
  }

  /**
   * 带超时的 fetch。app.js 的 postJson 有 90s 超时，这里的两处抄漏了：
   * 连接挂起时 busy 一直是 true、发送钮一直 disabled、面板停在「正在识别…」，用户只能刷新页面。
   */
  async function fetchWithTimeout(url, options, timeoutMs = 90000) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: ctl.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * AI 请求的前端超时：服务端瞬态失败会退避后**重试一次**（ai.js 的 callModel），
   * 最坏耗时是 2×timeout + 退避，所以这里按两倍算再多等 15 秒。
   * 只按一倍算的话：服务端第二次尝试还在跑，前端已经 abort 并提示「请求超时」，
   * 而服务端不会因为断连而取消 —— 勾了「识别后自动入库」的话账照样写进去了，用户重发一次就是重复记账。
   */
  function aiTimeoutMs() {
    const meta = document.querySelector('meta[name="ai-timeout"]');
    return (Number(meta && meta.content) || 90000) * 2 + 15000;
  }

  /** 草稿气泡上的「确认记入 / 取消」 */
  function bindConfirm(bubble, data) {
    const okBtn = bubble.querySelector('.ai-confirm-btn');
    const noBtn = bubble.querySelector('.ai-cancel-btn');
    // 命中防重指纹时置位：这批其实已经记进去了（指纹只在有入库时才存），「取消」不能再告诉用户「没有记账」
    let alreadyCreated = 0;
    if (noBtn) {
      noBtn.addEventListener('click', () => {
        // 确认请求在途时点「取消」不能生效：请求返回后会把这个气泡重写成「已记 N 笔」，
        // 用户点了「不要记这笔」却看到账已经记进去了（窄屏两个按钮紧挨着，误触很常见）。
        if (okBtn && okBtn.disabled) return;
        // 截图在识别前就已经落盘了（txn_id 为空）：取消后它会一直挂在「未关联」里，30 天后被调度器连文件一起清掉 ——
        // 用户以为「取消」就什么都没留下。说清楚它在哪、怎么用。
        // 已经记进去过（部分失败的 data.created，或命中防重指纹）时不能再说「没有记账」：
        // 用户照那句话手工再录一遍就是重复入账 —— 正是防重指纹想避免的结果在最后一步被界面推翻。
        const shots = Number(data && data.sentImages) || 0;
        const created = Math.max(Number(data && data.created) || 0, alreadyCreated);
        const text = alreadyCreated > 0
          ? `这批记录刚才已经记入过（${created} 笔），取消不会撤销它们；要撤销请到「账单明细」删除。`
          : (created > 0 ? `好的，剩下的没有记账（之前已记入 ${created} 笔）。` : '好的，没有记账。');
        bubble.innerHTML = esc(text)
          + (shots > 0
            ? '<div class="tiny muted mt4">你发的 ' + shots + ' 张截图还留在「账单截图」里（未关联，30 天后自动清理）。'
              + '要挂到某笔流水上：打开那笔的「编辑」页，用「上传截图」重新选一次；不想要就到「账单截图」页删掉。</div>'
            : '');
      });
    }
    if (!okBtn) return;
    okBtn.addEventListener('click', async () => {
      okBtn.disabled = true;
      okBtn.textContent = '记入中…';
      // 取消按钮跟着置灰：请求在途时它点了也拦不住结果（见上面 noBtn 的注释）
      if (noBtn) noBtn.disabled = true;
      try {
        const { drafts, skippedForeign, indexMap } = toDrafts(data.items);
        if (!drafts.length) {
          // 全是外币：提交上去只会被内核整批拒（外币必须给真实汇率，草稿没有汇率输入框）
          throw new Error(`这 ${skippedForeign} 笔都是外币：AI 入口不填汇率，请到「记一笔」页手动录入`);
        }
        const res = await fetchWithTimeout('/api/ai/confirm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf, Accept: 'application/json' },
          body: JSON.stringify({
            items: drafts,
            image_ids: (data.images || []).map((i) => i.id),
            source: 'ai_chat',
            // 识别时的账本：切过账本再确认会得到 409 + 「这份草稿属于另一个账本」，而不是一句莫名其妙的「请选择账户」
            ledger_id: data.ledger_id || null,
          }),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok && out.redirect) { window.location.href = out.redirect; return; }
        if (!res.ok || !out.ok) {
          throw new Error(out.error || (out.errors || []).join('；') || (res.ok ? '记入失败' : httpErrorText(res.status)));
        }
        // 命中防重指纹：服务端原样回放上次结果、没有再写库。原来的代码只看 ok / created，
        // 于是气泡照样渲染「已记 N 笔」—— 用户以为第二笔记上了，实际被静默吞掉
        if (out.duplicate) {
          // 命中防重指纹：服务端原样回放上次结果、没有再写库 —— 但**上一次是写成功了的**
          //（指纹只在有入库时才存）。原来只追加一条警告并把两个按钮重新启用，用户点「取消」会被告知
          //「好的，没有记账。」，而账其实已经记进去了 → 照那句话手工再录一遍就是重复入账。
          // 这里把「已经记入 N 笔」交给取消按钮（见 bindConfirm 的 alreadyCreated），文案如实。
          alreadyCreated = Number(out.created) || 0;
          const warn = document.createElement('div');
          warn.className = 'ai-warn';
          warn.textContent = '⚠ ' + ((out.warnings && out.warnings[0])
            || '这批记录刚才已经记入过，本次没有再记；确实是另一笔的话请换个说法或稍后再发');
          bubble.appendChild(warn);
          okBtn.disabled = false;
          okBtn.textContent = '确认记入';
          if (noBtn) noBtn.disabled = false;
          return;
        }
        // 部分失败：把已入库的摘掉，只留没记上的那几笔重新出「确认记入」。
        // 整批重提会把已经成功的再写一遍（服务端按内容指纹去重，改过任何一项指纹就变了）；
        // 已经挂到流水上的截图也不能再传 —— linkImagesToTxns 会无条件覆盖 txn_id，重传会把图从成功的流水上挪走。
        const failed = Array.isArray(out.failed_indexes) ? out.failed_indexes.map(Number) : [];
        if (failed.length) {
          // failed_indexes 相对的是**提交上去的 drafts**（已剔除外币），必须换算回 data.items 的下标才能过滤。
          // 不换算的话：真正失败的那笔会被当成已入库摘掉、留下的反而是外币那笔 —— 再点确认又整批被剔除，用户卡死。
          const failedOrig = failed.map((i) => indexMap[i]).filter((i) => Number.isInteger(i));
          const linkedIds = new Set((out.linked || []).map((p) => Number(p.image_id)));
          const next = {
            ...data,
            items: (data.items || []).filter((_, i) => failedOrig.includes(i)),
            images: (data.images || []).filter((im) => !linkedIds.has(Number(im.id))),
            needs_confirm: true,
            created: out.created,
            errors: out.errors,
            warnings: [`已有 ${out.created} 笔记入成功；下面是没记上的 ${failed.length} 笔，改好后可以再确认一次。`],
          };
          // 已挂到流水上的图不算「还留在截图库里」：取消时的说明按剩下的张数说
          next.sentImages = (next.images || []).length;
          bubble.innerHTML = resultHtml(next);
          bindAccountSelects(bubble, next);
          msgs.scrollTop = msgs.scrollHeight;
          // 按钮被整段替换掉后焦点会掉到 body（面板是 aria-modal，背景已 inert）：交回气泡本身
          bubble.tabIndex = -1;
          bubble.focus();
          if (next.items.length) bindConfirm(bubble, next);
          return;
        }
        bubble.innerHTML = resultHtml({ ...data, needs_confirm: false, created: out.created, errors: out.errors });
        msgs.scrollTop = msgs.scrollHeight;
        bubble.tabIndex = -1;
        bubble.focus();
      } catch (e) {
        okBtn.disabled = false;
        okBtn.textContent = '确认记入';
        if (noBtn) noBtn.disabled = false;
        const warn = document.createElement('div');
        warn.className = 'ai-warn';
        // 网络 / 超时属于「结果未知」：服务端可能已经记进去了，直接让用户重试会重复记账。
        // 浏览器给的原文还是英文（「Failed to fetch」「The user aborted a request.」），用户看不懂。
        // 服务端明确返回的错误（out.error）本来就是中文，照原样给。
        const msg = String((e && e.message) || '');
        const unknown = (e && e.name === 'AbortError') || /fetch|network/i.test(msg);
        warn.textContent = unknown
          ? `⚠ ${e && e.name === 'AbortError' ? '请求超时' : '网络异常'}：这几笔是否已入账不确定，请先到「账单明细」核对，再决定要不要重试`
          : '⚠ ' + msg;
        // 同一句失败原因不重复堆叠：用户重试几次就会看到几行一模一样的
        const dup = Array.from(bubble.querySelectorAll('.ai-warn'))
          .some((w) => w.textContent === warn.textContent);
        if (!dup) bubble.appendChild(warn);
      }
    });
  }

  /** 非 JSON 响应（多半是登录过期 / 权限页）时说清状态码与大概原因，别只丢一句「识别失败」 */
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

  /* ------------------------------ 发送 ------------------------------ */
  async function send() {
    if (busy) return;
    const text = textEl.value.trim();
    if (!text && !pendingImages.length) return;
    busy = true;
    sendBtn.disabled = true;

    // 图片走 DOM API 挂上去：dataUrl 拼进 innerHTML 属性里，图片名 / 类型哪天能带引号就是 XSS
    const userBubble = addBubble('user', esc(text || '(发来一张截图)'));
    for (const p of pendingImages) {
      const img = document.createElement('img');
      img.src = p.dataUrl;
      img.alt = '';
      userBubble.appendChild(img);
    }

    textEl.value = '';
    textEl.style.height = 'auto';
    const images = pendingImages.splice(0);
    const sentImages = images.length;
    // 失败（服务端拒 / 网络异常）时把文字与截图放回输入区：发之前清空是为了「发送中」界面干净
    const restoreInputs = () => {
      if (images.length) { pendingImages.push(...images); renderThumbs(); }
      if (text && !textEl.value) { textEl.value = text; textEl.style.height = 'auto'; }
    };
    renderThumbs();
    showTyping();

    try {
      const res = await fetchWithTimeout('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf, Accept: 'application/json' },
        body: JSON.stringify({ text, images }),
      }, aiTimeoutMs());
      const data = await res.json().catch(() => ({}));
      hideTyping();
      // 会话过期：401 的 JSON 里带 redirect，直接跳登录页，别让用户停在失效页面上。
      // 跳转前把文字与截图存进 sessionStorage，登录回来打开面板时恢复 —— 否则用户打好的整段文字
      // 和最多 6 张截图随跳转丢失（截图可能超过 sessionStorage 配额，存不下就只留文字）。
      if (!res.ok && data.redirect) {
        try { sessionStorage.setItem('hl-ai-pending', JSON.stringify({ text, images })); }
        catch (err) { try { sessionStorage.setItem('hl-ai-pending', JSON.stringify({ text, images: [] })); } catch (e2) { /* 存不下就算了 */ } }
        window.location.href = data.redirect;
        return;
      }
      // 成功后把气泡里的 data URL 换成落盘后的 URL：8MB 原图的 data URL 是 10.7MB 的字符串，留在 DOM 里
      // 一直占内存、不能被回收（一次发 6 张就是 60MB+，连着发几十张上 GB）。只有「存下来的张数与发出的
      // 一致」才按下标换 —— 有图存失败时 saved 会少几个，按下标换会张冠李戴；失败分支不动（还要重发）。
      if (res.ok && data.ok && Array.isArray(data.images) && data.images.length === images.length) {
        const imgs = userBubble.querySelectorAll('img');
        data.images.forEach((sv, i) => { if (imgs[i] && sv && sv.url) imgs[i].src = sv.url; });
      }
      if (!res.ok || !data.ok) {
        const msg = data.error || (data.errors && data.errors.join('；')) || (res.ok ? '识别失败，请稍后重试' : httpErrorText(res.status));
        const isCfg = data.code === 'not_configured' || /尚未配置|未配置/.test(msg);
        addBubble('bot error', esc(msg) + (isCfg ? ' <a href="/settings">去配置 →</a>' : ''));
        // 服务端明确拒了（429 / 503 繁忙 / 400 / 500）：结果已知没记上，把文字与截图放回输入区，
        // 否则用户打的整段文字和最多 6 张 8MB 截图直接丢了，只能重新选图重新打字
        restoreInputs();
      } else if (!data.items || !data.items.length) {
        // 空结果也要把 warnings / low_confidence / skipped 带出来：模型 401、没开视觉、有几笔被跳过 ——
        // 只说「没识别到」的话用户只会反复重发、反复花钱
        let extra = '';
        const warns = (data.warnings && data.warnings.length)
          ? `<div class="ai-warn">⚠ ${esc(data.warnings.join('；'))}</div>` : '';
        extra += warns;
        // 自动入库时服务端会把同一批条目同时放进 low_confidence 与 skipped（响应体形状是对外契约，不改）：
        // skipped 那一份带 type / note、还标了原因，信息更全 —— 有它就别再渲染 low_confidence，
        // 否则同一笔会出现两条补录链接，用户点两次就把同一笔记两回
        const shaky = (data.skipped && data.skipped.length) ? [] : (data.low_confidence || []);
        if (shaky.length) {
          extra += `<div class="tiny muted mt4">这 ${shaky.length} 笔把握不足，没有自动入账，点条目可以带预填到「记一笔」补录：`
            + shaky.map((it) => `<a href="${esc(manualHref(it))}">${esc(it.merchant || it.note || '一笔')} ${esc(fmtCents(it.amount_cents, it.currency))}</a>`).join('、')
            + '</div>';
        }
        extra += skippedHtml(data);
        // 用户刚发过截图时别再让他「发一张账单截图」：下面的 warnings 会说清为什么没识别出来（熔断 / 没配模型 / 没开视觉）
        const lead = (data.images || []).length
          ? '截图里没有识别出可记账的内容。'
          : '没有识别到可记账的内容，请用一句话说清金额和用途，或发一张账单截图。';
        addBubble('bot', lead + extra);
      } else {
        // warnings 由 resultHtml 统一渲染（它的结尾已经拼了 data.warnings）：这里再拼一遍会让同一条黄色警告
        // 在气泡里出现两次，用户以为有两个问题。resultHtml 是它的唯一出口。
        const bubble = addBubble('bot', resultHtml(data) + skippedHtml(data));
        bindAccountSelects(bubble, data);
        if (data.needs_confirm) { data.sentImages = sentImages; bindConfirm(bubble, data); }
      }
    } catch (e) {
      hideTyping();
      // 失败时把文字与截图放回输入区：发之前清空是为了「发送中」界面干净，但失败后用户只能重新
      // 选图重新打字（最多 6 张 8MB 的截图已经不在待发列表里，气泡里看得见却拿不回来）。
      restoreInputs();
      // fetchWithTimeout 主动 abort 时 e.name 是 AbortError，message 是浏览器给的英文原文
      // （「The user aborted a request.」）—— 直接甩给用户看不懂
      const msg = e && e.name === 'AbortError' ? '请求超时，请稍后重试' : '网络异常：' + esc(e.message);
      addBubble('bot error', msg);
    } finally {
      busy = false;
      sendBtn.disabled = false;
      msgs.scrollTop = msgs.scrollHeight;
    }
  }
})();
