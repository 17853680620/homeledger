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
  const voiceBtn = $('aiVoice');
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
  }

  function esc(s) {
    const d = document.createElement('div');
    d.textContent = String(s == null ? '' : s);
    return d.innerHTML;
  }

  /* ------------------------------ 开合 ------------------------------ */
  let unregisterOverlay = null;
  function open() {
    if (inline) return;
    panel.classList.remove('hidden');
    fab.classList.add('hidden');
    msgs.scrollTop = msgs.scrollHeight;
    textEl.focus();
    // 进浮层栈：安卓返回键先关面板，而不是后退离开页面（app.js 没加载时没有这个函数，退化成普通关闭）
    if (typeof window.hlPushOverlay === 'function') unregisterOverlay = window.hlPushOverlay(close);
  }
  function close() {
    if (inline) return;
    panel.classList.add('hidden');
    fab.classList.remove('hidden');
    // 面板收起了就别让麦克风继续开着
    if (voiceUi.recording) cancelTalk();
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
  async function addFiles(files) {
    for (const f of Array.from(files || [])) {
      if (pendingImages.length >= 6) break;
      // 手机直接选原图十几 MB：不在这里拦的话会撞服务端 body 上限，只回一句笼统的「识别失败」
      if (f.size > 8 * 1024 * 1024) {
        addBubble('bot error', `图片「${esc(f.name)}」超过 8MB，请压缩或换一张`);
        continue;
      }
      const dataUrl = await readImage(f);
      if (dataUrl) pendingImages.push({ dataUrl, name: f.name });
    }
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
  const HOLD_MIN_MS = 400;   // 按住不足这么久算「轻点」：进入持续录音，再点一下结束
  const CANCEL_DY = 70;      // 手指上滑超过这么多像素进入取消区
  const MAX_TALK_MS = 60000; // 保险：浏览器语音引擎自己不会停，到点由界面收工
  const voiceUi = createVoiceUi();
  let downAt = 0;
  let downY = 0;
  let cancelling = false;
  let maxTimer = 0;

  if (voiceBtn && typeof window.hlSpeech === 'function') {
    speech = window.hlSpeech({
      onResult: (text) => voiceUi.setLiveText(text),
      onLevel: (lv) => voiceUi.setLevel(lv),
      onError: (code) => voiceUi.fail(window.hlSpeechError ? window.hlSpeechError(code) : '语音识别失败'),
      onEnd: (info) => {
        if (!info || info.cancelled) return; // 上滑取消：什么都不做
        if (info.failed) return;             // 失败已经由 onError 提示过
        voiceUi.done(info.text || voiceUi.liveText);
      },
      onEngine: (name, index) => voiceUi.setEngine(name, index),
    });
    if (speech) {
      voiceBtn.hidden = false;
      voiceBtn.title = '按住说话';
      voiceBtn.addEventListener('pointerdown', onPointerDown);
      voiceBtn.addEventListener('pointermove', onPointerMove);
      voiceBtn.addEventListener('pointerup', onPointerUp);
      voiceBtn.addEventListener('pointercancel', () => { if (voiceUi.recording) cancelTalk(); });
      // 长按别弹系统菜单：安卓 WebView 会弹「复制 / 保存」那类菜单，把按住打断
      voiceBtn.addEventListener('contextmenu', (e) => e.preventDefault());
      // 键盘回车 / 空格触发的是 click（detail 为 0）：按「点一下开始、再点一下结束」处理
      voiceBtn.addEventListener('click', (e) => {
        if (e.detail !== 0) return; // 鼠标 / 触摸的点击已经由 pointer 事件处理
        if (voiceUi.recording) stopTalk();
        else if (voiceUi.state === 'idle') startTalk(true);
      });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && voiceUi.recording) cancelTalk(); });
      // 切后台就别让麦克风一直开着
      document.addEventListener('visibilitychange', () => { if (document.hidden && voiceUi.recording) cancelTalk(); });
    }
  }

  function startTalk(tap) {
    cancelling = false;
    voiceUi.open(tap);
    clearTimeout(maxTimer);
    maxTimer = setTimeout(() => { if (voiceUi.recording) stopTalk(); }, MAX_TALK_MS);
    speech.start();
  }
  function stopTalk() {
    clearTimeout(maxTimer);
    voiceUi.setTranscribing();
    speech.stop();
  }
  function cancelTalk() {
    clearTimeout(maxTimer);
    speech.cancel();
    voiceUi.close();
  }
  function onPointerDown(e) {
    if (e.button > 0) return;
    e.preventDefault();
    if (voiceUi.state === 'transcribing') return; // 正在转写，别再开一次
    downAt = Date.now();
    downY = e.clientY;
    cancelling = false;
    try { voiceBtn.setPointerCapture(e.pointerId); } catch (err) { /* 老 WebView 没有指针捕获，照常用 */ }
    // 持续录音中再按一下是「结束」手势：松手时再决定是结束还是上滑取消
    if (voiceUi.state === 'idle') startTalk(false);
  }
  function onPointerMove(e) {
    if (!voiceUi.recording) return;
    const c = downY - e.clientY > CANCEL_DY;
    if (c !== cancelling) { cancelling = c; voiceUi.setCancelling(c); }
  }
  function onPointerUp() {
    if (!voiceUi.recording) return;
    if (cancelling) { cancelTalk(); return; }
    if (voiceUi.state === 'tap') { stopTalk(); return; }                       // 持续录音中再点一下 = 结束
    if (Date.now() - downAt < HOLD_MIN_MS) { voiceUi.setTapMode(); return; }   // 轻点 → 持续录音
    stopTalk();
  }

  /**
   * 按住说话的浮层：实时文字 + 波形 + 计时 + 取消态。
   * DOM 由脚本创建（不改视图），状态机：idle → recording →（轻点）tap → transcribing → idle
   */
  function createVoiceUi() {
    const mask = document.createElement('div');
    mask.className = 'vo-mask hidden';
    mask.innerHTML = ''
      + '<div class="vo-panel" role="status" aria-live="polite">'
      + '<div class="vo-text"><span class="vo-live"></span><i class="vo-caret"></i></div>'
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
      state: 'idle',
      liveText: '',
      level: 0,
      levelAt: 0,
      startedAt: 0,
      raf: 0,
      timer: 0,
      get recording() { return this.state === 'recording' || this.state === 'tap'; },
      open(tap) {
        this.state = tap ? 'tap' : 'recording';
        this.liveText = '';
        this.level = 0;
        this.levelAt = 0;
        this.startedAt = Date.now();
        liveEl.textContent = '';
        engineEl.textContent = '';
        mask.classList.remove('hidden', 'vo-cancel');
        this.setHint();
        this.tick();
        this.timer = setInterval(() => this.tick(), 250);
        const loop = () => { this.draw(); this.raf = requestAnimationFrame(loop); };
        this.raf = requestAnimationFrame(loop);
        voiceBtn.classList.add('vo-active');
        voiceBtn.textContent = '⏹';
      },
      close() {
        this.state = 'idle';
        if (this.timer) { clearInterval(this.timer); this.timer = 0; }
        if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
        mask.classList.add('hidden');
        mask.classList.remove('vo-cancel');
        voiceBtn.classList.remove('vo-active');
        voiceBtn.textContent = '🎤';
      },
      setLiveText(text) { this.liveText = String(text || ''); liveEl.textContent = this.liveText; },
      setLevel(lv) { this.level = lv; this.levelAt = Date.now(); },
      setEngine(name, index) {
        engineEl.textContent = name === 'asr'
          ? (index > 0 ? '系统语音不可用 · 录音识别' : '录音识别')
          : (name === 'native' ? '系统语音识别' : '浏览器语音识别');
      },
      setTapMode() { this.state = 'tap'; this.setHint(); },
      setCancelling(on) { mask.classList.toggle('vo-cancel', !!on); this.setHint(); },
      setTranscribing() { this.state = 'transcribing'; this.setHint(); },
      setHint() {
        if (this.state === 'transcribing') { hintEl.textContent = '正在转写…'; return; }
        if (mask.classList.contains('vo-cancel')) { hintEl.textContent = '松开取消'; return; }
        hintEl.textContent = this.state === 'tap' ? '点一下结束 · 上滑取消' : '上滑取消 · 松开结束';
      },
      tick() {
        const s = Math.floor((Date.now() - this.startedAt) / 1000);
        timeEl.textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
      },
      /** 波形：有音量就跟着音量跳，没有（浏览器语音引擎拿不到音量）就做个「在听」的起伏 */
      draw() {
        const t = Date.now();
        const hasLevel = t - this.levelAt < 400;
        bars.forEach((b, i) => {
          const wave = Math.abs(Math.sin(i * 0.7 + t / 140));
          const h = hasLevel ? 8 + this.level * 34 * (0.35 + 0.65 * wave) : 8 + 6 * wave;
          b.style.height = Math.round(h) + 'px';
        });
      },
      fail(msg) { this.close(); addBubble('bot error', esc(msg)); },
      done(text) {
        this.close();
        const t = String(text || '').trim();
        if (!t) { addBubble('bot error', esc('没听清，请再说一次')); return; }
        textEl.value = t;
        textEl.dispatchEvent(new Event('input')); // 触发输入框自适应高度
        textEl.focus();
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

  function fmtCents(c) {
    return '¥' + (Number(c || 0) / 100).toFixed(2);
  }

  function resultHtml(data) {
    let h = '';
    if (Array.isArray(data.items) && data.items.length) {
      h += '<div>';
      for (const it of data.items) {
        const income = it.type === 'income';
        const transfer = it.type === 'transfer';
        const title = it.merchant || it.note || (income ? '一笔收入' : transfer ? '一笔转账' : '一笔支出');
        // 转账不挂分类，显示两端账户；没识别出转入账户时明说，别让用户以为点「确认记入」就能记上
        const flow = transfer
          ? [it.account_name_resolved, it.to_account_name_resolved || '（未识别转入账户）'].filter(Boolean).join(' → ')
          : [it.category_path || '未分类', it.account_name_resolved].filter(Boolean).join(' · ');
        const sub = [flow, it.txn_date].filter(Boolean).map(esc).join(' · ');
        h += '<div class="ai-record">'
          + `<span class="ico">${income ? '💰' : transfer ? '🔄' : '💸'}</span>`
          + `<div class="m"><b>${esc(title)}</b><span>${sub}</span></div>`
          + `<span class="amt ${income ? 'income' : transfer ? '' : 'expense'}">${income ? '+' : transfer ? '' : '−'}${fmtCents(it.amount_cents)}</span>`
          + '</div>';
      }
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

  /** 把识别结果转成 /api/ai/confirm 需要的字段 */
  function toDrafts(items) {
    return items.map((it) => ({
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
    }));
  }

  /** 草稿气泡上的「确认记入 / 取消」 */
  function bindConfirm(bubble, data) {
    const okBtn = bubble.querySelector('.ai-confirm-btn');
    const noBtn = bubble.querySelector('.ai-cancel-btn');
    if (noBtn) {
      noBtn.addEventListener('click', () => {
        bubble.innerHTML = esc('好的，没有记账。');
      });
    }
    if (!okBtn) return;
    okBtn.addEventListener('click', async () => {
      okBtn.disabled = true;
      okBtn.textContent = '记入中…';
      try {
        const res = await fetch('/api/ai/confirm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf, Accept: 'application/json' },
          body: JSON.stringify({
            items: toDrafts(data.items),
            image_ids: (data.images || []).map((i) => i.id),
            source: 'ai_chat',
          }),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok || !out.ok) {
          throw new Error(out.error || (out.errors || []).join('；') || '记入失败');
        }
        bubble.innerHTML = resultHtml({ ...data, needs_confirm: false, created: out.created, errors: out.errors });
        msgs.scrollTop = msgs.scrollHeight;
      } catch (e) {
        okBtn.disabled = false;
        okBtn.textContent = '确认记入';
        const warn = document.createElement('div');
        warn.className = 'ai-warn';
        warn.textContent = '⚠ ' + e.message;
        bubble.appendChild(warn);
      }
    });
  }

  /* ------------------------------ 发送 ------------------------------ */
  async function send() {
    if (busy) return;
    const text = textEl.value.trim();
    if (!text && !pendingImages.length) return;
    busy = true;
    sendBtn.disabled = true;

    let userHtml = esc(text || '(发来一张截图)');
    for (const p of pendingImages) userHtml += `<img src="${p.dataUrl}" alt="">`;
    addBubble('user', userHtml);

    textEl.value = '';
    textEl.style.height = 'auto';
    const images = pendingImages.splice(0);
    renderThumbs();
    showTyping();

    try {
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf, Accept: 'application/json' },
        body: JSON.stringify({ text, images }),
      });
      const data = await res.json().catch(() => ({}));
      hideTyping();
      if (!res.ok || !data.ok) {
        const msg = data.error || (data.errors && data.errors.join('；')) || '识别失败，请稍后重试';
        const isCfg = data.code === 'not_configured' || /尚未配置|未配置/.test(msg);
        addBubble('bot error', esc(msg) + (isCfg ? ' <a href="/settings">去配置 →</a>' : ''));
      } else if (!data.items || !data.items.length) {
        addBubble('bot', '没有识别到可记账的内容 🤔 试试像这样描述：<em>午饭 35 元</em>、<em>昨天加油 300</em>，或发一张账单截图。');
      } else {
        const bubble = addBubble('bot', resultHtml(data));
        if (data.needs_confirm) bindConfirm(bubble, data);
      }
    } catch (e) {
      hideTyping();
      addBubble('bot error', '网络异常：' + esc(e.message));
    } finally {
      busy = false;
      sendBtn.disabled = false;
      msgs.scrollTop = msgs.scrollHeight;
    }
  }
})();
