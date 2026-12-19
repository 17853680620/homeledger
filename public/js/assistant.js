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
    if (speech && speech.listening) speech.stop();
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

  /* --------------------------- 语音输入 --------------------------- */
  // 与 /ai 页共用 app.js 的 window.hlSpeech（app.js 没加载或浏览器不支持时保持隐藏）。
  // 识别结果只填进输入框、不自动发送：语音可能听错金额，让用户看一眼再点 ➤
  // （开了「识别后自动入库」时发送即入账，更该留这一步）。
  if (voiceBtn && typeof window.hlSpeech === 'function') {
    speech = window.hlSpeech({
      onStateChange: (on) => {
        voiceBtn.textContent = on ? '⏹' : '🎤';
        voiceBtn.title = on ? '正在听…点一下停止' : '语音输入';
      },
      onResult: (text) => {
        textEl.value = text;
        textEl.dispatchEvent(new Event('input')); // 触发输入框自适应高度
      },
      onError: (code) => addBubble('bot error', esc(window.hlSpeechError ? window.hlSpeechError(code) : '语音识别失败')),
      onEnd: () => textEl.focus(),
      // 前面的引擎（浏览器 / 系统语音）都不可用、自动换成录音上传识别时，先说清楚怎么用
      onEngine: (name, index) => {
        if (name === 'asr' && index > 0) {
          addBubble('bot', '系统语音不可用，已改成<b>录音识别</b>：说完点一下 ⏹，我把录音转成文字。');
        }
      },
    });
    if (speech) {
      voiceBtn.hidden = false;
      voiceBtn.addEventListener('click', () => (speech.listening ? speech.stop() : speech.start()));
    }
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
