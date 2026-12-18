/* ============================================================
   家账簿 HomeLedger — 前端增强脚本
   仅做「渐进增强」：页面在无 JS 时依然完整可用
   ============================================================ */
(function () {
  'use strict';

  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.prototype.slice.call((r || document).querySelectorAll(s));
  const csrf = (document.querySelector('meta[name="csrf"]') || {}).content || '';
  const money = (cents) => '¥' + (Math.abs(Number(cents) || 0) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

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
  function toast(message, type) {
    let box = $('#toast-box');
    if (!box) {
      box = document.createElement('div');
      box.id = 'toast-box';
      box.style.cssText = 'position:fixed;left:50%;top:18px;transform:translateX(-50%);z-index:200;display:flex;flex-direction:column;gap:8px;pointer-events:none';
      document.body.appendChild(box);
    }
    const el = document.createElement('div');
    el.className = 'flash ' + (type || 'info');
    el.style.cssText = 'box-shadow:var(--shadow);margin:0;min-width:220px;max-width:90vw';
    el.innerHTML = '<span>' + esc(message) + '</span>';
    box.appendChild(el);
    setTimeout(() => { el.style.transition = 'opacity .3s'; el.style.opacity = '0'; setTimeout(() => el.remove(), 320); }, 3200);
  }
  window.hlToast = toast;

  /* ---------------------------- 图片读取 ---------------------------- */
  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(new Error('读取文件失败'));
      fr.readAsDataURL(file);
    });
  }

  /* ---------------------------- 语音输入 ---------------------------- */
  // 浏览器原生 Web Speech：iOS Safari 14.5+、桌面 Chrome / Edge / Safari 支持；
  // 壳内 WebView 不一定暴露这个 API（没有就返回 null，调用方据此隐藏按钮）。
  // /ai 页与 AI 助手面板共用这一份，避免两处各写一遍、出错时状态不一致。
  const SPEECH_ERRORS = {
    'not-allowed': '需要麦克风权限：请在浏览器地址栏的权限设置里允许「麦克风」，或在系统设置里给这个应用开麦克风',
    'service-not-allowed': '需要麦克风权限：请在浏览器地址栏的权限设置里允许「麦克风」，或在系统设置里给这个应用开麦克风',
    'no-speech': '没听清，请再说一次',
    network: '语音识别需要联网',
    'audio-capture': '没找到可用的麦克风',
  };
  const speechErrorText = (code) => SPEECH_ERRORS[code] || ('语音识别失败：' + (code || '未知错误'));

  /**
   * @param {{onStateChange?:(listening:boolean)=>void, onResult?:(text:string)=>void,
   *          onError?:(code:string)=>void, onEnd?:(info:{failed:boolean})=>void}} [cb]
   * @returns {{listening:boolean, start:()=>void, stop:()=>void}|null} 不支持时返回 null
   */
  function createSpeechInput(cb = {}) {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return null;
    let rec = null;
    let listening = false;
    let failed = false;
    const setState = (on) => { listening = on; if (cb.onStateChange) cb.onStateChange(on); };
    return {
      get listening() { return listening; },
      start() {
        if (listening) return;
        rec = new SR();
        rec.lang = 'zh-CN';
        rec.interimResults = true;
        rec.maxAlternatives = 1;
        failed = false;
        rec.onresult = (ev) => {
          let text = '';
          for (let i = 0; i < ev.results.length; i++) text += ev.results[i][0].transcript;
          if (cb.onResult) cb.onResult(text);
        };
        rec.onerror = (ev) => {
          // 出错立刻收工：不能等 onend（有的环境不触发，按钮会一直卡在「正在听…」）
          failed = true;
          setState(false);
          if (cb.onError) cb.onError((ev && ev.error) || 'unknown');
        };
        rec.onend = () => { setState(false); if (cb.onEnd) cb.onEnd({ failed }); };
        setState(true);
        try { rec.start(); } catch (e) { setState(false); if (cb.onError) cb.onError('start-failed'); }
      },
      stop() {
        if (!rec) return;
        // 再点一次 = 手动停止：onend 里照常回调，调用方决定要不要继续处理已说出的内容
        try { rec.stop(); } catch (e) { setState(false); if (cb.onEnd) cb.onEnd({ failed }); }
      },
    };
  }
  window.hlSpeech = createSpeechInput;
  window.hlSpeechError = speechErrorText;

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
    let data = null;
    try { data = await res.json(); } catch (e) { data = { ok: false, error: '服务器返回异常（' + res.status + '）' }; }
    if (!res.ok && !data.error) data.error = '请求失败（' + res.status + '）';
    return data;
  }

  /* ============================ 记账表单 ============================ */
  function initTxnForm() {
    const form = $('#txn-form');
    if (!form) return;

    // 类型切换由模板内联脚本统一处理（主类型 + 更多类型都写 #f-type）。
    // 这里原先还有一份只绑主类型的副本：两套实现互相覆盖，且「更多类型」漏写隐藏域会记错类型。

    // 分类选择
    $$('.cat-item').forEach((item) => {
      item.addEventListener('click', (e) => {
        e.preventDefault();
        $('#f-category').value = item.dataset.id;
        $$('.cat-item').forEach((i) => i.classList.toggle('selected', i === item));
        const hint = $('#cat-hint');
        if (hint) hint.textContent = item.dataset.path || item.dataset.name || '';
      });
    });
    $$('.cat-parent').forEach((p) => {
      p.addEventListener('click', (e) => {
        e.preventDefault();
        const wrap = p.closest('.cat-group');
        $$('.cat-children', wrap).forEach((c) => c.classList.toggle('hidden'));
      });
    });

    // 分账行
    const splitWrap = $('#split-rows');
    const addSplit = $('#add-split');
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
        row.innerHTML = '<input type="text" name="split_name" placeholder="成员" style="flex:1">' +
          '<input type="text" name="split_amount" placeholder="金额" inputmode="decimal" style="flex:1">' +
          '<button type="button" class="btn btn-sm btn-ghost del-split">✕</button>';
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
      });
    }

    // 金额输入：只允许数字与负号（余额调整要能填负数；服务端对非 adjust 类型会取绝对值）
    const amt = $('#f-amount');
    if (amt) {
      amt.addEventListener('input', () => { amt.value = amt.value.replace(/[^\d.-]/g, ''); });
      if (!amt.value) setTimeout(() => amt.focus(), 120);
    }

    // 提交防重复
    form.addEventListener('submit', () => {
      const btn = $('#submit-btn');
      if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
    });
  }

  /* ============================ 记账日历 ============================ */
  function initCalendar() {
    // 窄屏下当天明细排在日历和热力图下面：点完日期页面重载后要滚过去，否则看着像没反应
    if (!new URLSearchParams(location.search).has('date')) return;
    const detail = $('#cal-day-detail');
    if (detail && window.matchMedia('(max-width: 820px)').matches) detail.scrollIntoView({ block: 'start' });
  }

  /* ============================ AI 截图记账 ============================ */
  function initAiPage() {
    const zone = $('#ai-dropzone');
    if (!zone) return;

    const input = $('#ai-file');
    const thumbs = $('#ai-thumbs');
    const state = { images: [] }; // {dataUrl, name}
    let lastScanIds = [];
    let scanning = false;

    function renderThumbs() {
      thumbs.innerHTML = state.images.map((img, i) =>
        '<div class="thumb"><img src="' + img.dataUrl + '" alt=""><button type="button" data-i="' + i + '">✕</button></div>'
      ).join('');
      $$('button[data-i]', thumbs).forEach((b) => b.addEventListener('click', () => {
        state.images.splice(Number(b.dataset.i), 1);
        renderThumbs();
      }));
      const btn = $('#ai-scan-btn');
      // 识别过程中不重新启用：否则中途增删图片或打字就会把按钮点亮，发出第二次请求
      if (btn) btn.disabled = scanning || (state.images.length === 0 && !($('#ai-text') || {}).value.trim());
    }

    async function addFiles(files) {
      for (const f of Array.prototype.slice.call(files)) {
        if (!/^image\//.test(f.type)) { toast('只支持图片文件：' + f.name, 'warn'); continue; }
        if (f.size > 8 * 1024 * 1024) { toast('图片请小于 8MB：' + f.name, 'warn'); continue; }
        if (state.images.length >= 6) { toast('一次最多 6 张截图', 'warn'); break; }
        try { state.images.push({ dataUrl: await fileToDataUrl(f), name: f.name }); } catch (e) { toast(e.message, 'error'); }
      }
      renderThumbs();
    }

    zone.addEventListener('click', () => input && input.click());
    if (input) input.addEventListener('change', () => { addFiles(input.files); input.value = ''; });
    // 手机上直接调摄像头：带 capture 的 input 会被安卓 WebView（APK）转成 ACTION_IMAGE_CAPTURE；
    // 上面那个不带 capture 的走系统文件选择器，多数机型只给相册 / 文件
    const cam = $('#ai-camera');
    const camBtn = $('#ai-camera-btn');
    if (cam && camBtn) {
      camBtn.addEventListener('click', () => cam.click());
      cam.addEventListener('change', () => { addFiles(cam.files); cam.value = ''; });
    }
    ['dragenter', 'dragover'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add('dragover'); }));
    ['dragleave', 'drop'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.remove('dragover'); }));
    zone.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files); });

    // 支持直接 Ctrl+V 粘贴截图
    document.addEventListener('paste', (e) => {
      if (!e.clipboardData) return;
      const items = Array.prototype.slice.call(e.clipboardData.items || []);
      const files = items.filter((it) => it.kind === 'file').map((it) => it.getAsFile()).filter(Boolean);
      if (files.length) { addFiles(files); toast('已粘贴 ' + files.length + ' 张截图'); }
    });

    const textEl = $('#ai-text');
    if (textEl) textEl.addEventListener('input', renderThumbs);

    const scanBtn = $('#ai-scan-btn');
    const resultBox = $('#ai-result');

    if (scanBtn) {
      scanBtn.addEventListener('click', async () => {
        const text = (textEl && textEl.value.trim()) || '';
        if (!state.images.length && !text) return toast('请上传截图或输入账单文字', 'warn');
        scanning = true;
        scanBtn.disabled = true;
        const oldLabel = scanBtn.textContent;
        scanBtn.textContent = '识别中…';
        resultBox.innerHTML = '<div class="card"><div class="row"><span class="muted">AI 正在识别账单，请稍候…</span></div></div>';
        try {
          const data = await postJson('/api/ai/scan', { images: state.images, text });
          if (!data.ok) throw new Error(data.error || '识别失败');
          lastScanIds = (data.images || []).map((i) => i.id);
          renderDrafts(data);
        } catch (e) {
          resultBox.innerHTML = '<div class="flash error">识别失败：' + esc(e.message) + '</div>';
        } finally {
          scanning = false;
          scanBtn.textContent = oldLabel;
          // 识别期间输入可能已经变了：按钮状态按当前输入重算，而不是一律点亮
          renderThumbs();
        }
      });
    }

    function renderDrafts(data) {
      const engines = { llm: 'AI 视觉模型', rule: '内置规则引擎' };
      let html = '';
      html += '<div class="row between mb12"><h2>识别结果（' + data.items.length + ' 笔）</h2>' +
        '<span class="chip primary">' + esc(engines[data.engine] || data.engine) + (data.model ? ' · ' + esc(data.model) : '') + '</span></div>';
      (data.warnings || []).forEach((w) => { html += '<div class="flash warn">' + esc(w) + '</div>'; });
      if (!data.items.length) {
        html += '<div class="card"><div class="empty"><span class="big">🤔</span>没有识别出可记账的交易<br><span class="small">可以换个更清晰的截图，或直接手动输入账单文字</span></div></div>';
        resultBox.innerHTML = html;
        return;
      }
      html += '<form id="ai-confirm-form">';
      data.items.forEach((it, i) => {
        const conf = Number(it.confidence) || 0;
        const cls = conf >= 0.8 ? 'high' : conf >= 0.5 ? 'mid' : 'low';
        html += '<div class="draft" data-i="' + i + '">' +
          '<div class="draft-head">' +
            '<span class="chip ' + (it.type === 'income' ? 'income' : 'expense') + '">' + (it.type === 'income' ? '收入' : it.type === 'transfer' ? '转账' : '支出') + '</span>' +
            '<span class="chip">' + esc(it.category_path) + '</span>' +
            '<span class="confidence ' + cls + '">把握 ' + Math.round(conf * 100) + '%</span>' +
            '<span class="spacer"></span>' +
            '<button type="button" class="btn btn-sm btn-ghost draft-del">删除</button>' +
          '</div>' +
          '<div class="draft-grid">' +
            '<div class="field"><label>金额</label><input type="text" inputmode="decimal" class="d-amount" value="' + (it.amount_cents / 100).toFixed(2) + '"></div>' +
            '<div class="field"><label>日期</label><input type="date" class="d-date" value="' + esc(it.txn_date) + '"></div>' +
            '<div class="field d-type-wrap"><label>类型</label><select class="d-type">' +
              ['expense', 'income', 'transfer'].map((t) => '<option value="' + t + '"' + (t === it.type ? ' selected' : '') + '>' + ({ expense: '支出', income: '收入', transfer: '转账' }[t]) + '</option>').join('') +
            '</select></div>' +
            '<div class="field d-cat-wrap" style="' + (it.type === 'transfer' ? 'display:none' : '') + '"><label>分类</label><select class="d-category"></select></div>' +
            '<div class="field"><label>账户</label><select class="d-account"></select></div>' +
            // 转账草稿必须有转入账户：内核拒绝缺对手方的转账，没有这个框用户只能删掉重记
            '<div class="field d-to-wrap" style="' + (it.type === 'transfer' ? '' : 'display:none') + '"><label>转入账户</label><select class="d-to-account"></select></div>' +
            '<div class="field"><label>商家 / 备注</label><input type="text" class="d-note" value="' + esc((it.merchant || '') + (it.note && it.note !== it.merchant ? ' ' + it.note : '')) + '"></div>' +
          '</div>' +
        '</div>';
      });
      html += '<div class="row mt16"><button type="submit" class="btn btn-primary btn-lg" id="ai-save">确认并保存 ' + data.items.length + ' 笔</button>' +
        '<button type="button" class="btn btn-ghost" id="ai-clear">清空重来</button>' +
        '<span class="muted small" id="ai-save-hint"></span></div></form>';
      resultBox.innerHTML = html;

      // 填充下拉
      const cfg = window.__AI_FORM__ || { categories: [], accounts: [] };
      $$('.draft', resultBox).forEach((card) => {
        const it = data.items[Number(card.dataset.i)];
        const catSel = $('.d-category', card);
        const accSel = $('.d-account', card);
        const toSel = $('.d-to-account', card);
        const toWrap = $('.d-to-wrap', card);
        const kind = it.type === 'income' ? 'income' : 'expense';
        catSel.innerHTML = '<option value="">未分类</option>' + cfg.categories
          .filter((c) => c.kind === kind)
          .map((c) => '<option value="' + c.id + '"' + (Number(c.id) === Number(it.category_id) ? ' selected' : '') + '>' + esc(c.path) + '</option>').join('');
        const accOptions = (sel) => {
          sel.innerHTML = '<option value="">未指定</option>' + cfg.accounts
            .map((a) => '<option value="' + a.id + '"' + (Number(a.id) === Number(sel.dataset.pick || 0) ? ' selected' : '') + '>' + esc(a.icon + ' ' + a.name) + '</option>').join('');
        };
        accSel.dataset.pick = it.account_id || 0;
        toSel.dataset.pick = it.to_account_id || 0;
        accOptions(accSel);
        accOptions(toSel);
        const catWrap = $('.d-cat-wrap', card);
        // 切换类型时联动分类，并按需显示转入账户 / 隐藏分类（转账没有分类）
        $('.d-type', card).addEventListener('change', (e) => {
          const k = e.target.value === 'income' ? 'income' : 'expense';
          const isTransfer = e.target.value === 'transfer';
          catSel.innerHTML = '<option value="">未分类</option>' + cfg.categories.filter((c) => c.kind === k)
            .map((c) => '<option value="' + c.id + '">' + esc(c.path) + '</option>').join('');
          if (toWrap) toWrap.style.display = isTransfer ? '' : 'none';
          if (catWrap) catWrap.style.display = isTransfer ? 'none' : '';
        });
        $('.draft-del', card).addEventListener('click', () => card.remove());
      });

      const clearBtn = $('#ai-clear');
      if (clearBtn) clearBtn.addEventListener('click', () => {
        resultBox.innerHTML = '';
        state.images = [];
        thumbs.innerHTML = '';
        if (textEl) textEl.value = '';
      });

      const confirmForm = $('#ai-confirm-form');
      confirmForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        // kept 与 items 一一对应：服务端返回的 failed_indexes 是相对 items 的下标，
        // 部分失败时据此把已入库的草稿从页面上摘掉，只留失败的让用户改了重试
        const kept = [];
        const items = [];
        $$('.draft', resultBox).forEach((card) => {
          const type = $('.d-type', card).value;
          // 金额框是普通文本框，用户会粘「1,500」这种带千分位的值：
          // parseFloat('1,500') 只取到 1，入库就少记 1499 元
          const amtRaw = String($('.d-amount', card).value || '').replace(/[^\d.-]/g, '');
          const amountCents = Math.round(parseFloat(amtRaw || '0') * 100);
          if (!(amountCents > 0)) return;
          kept.push(card);
          items.push({
            type,
            amount_cents: amountCents,
            // 带上识别出的币种：不带就等于按本位币入账，外币账单会被静默记成本位币金额
            currency: (data.items[Number(card.dataset.i)] || {}).currency,
            txn_date: $('.d-date', card).value,
            // 转账不挂分类（界面里这一栏也是隐藏的）
            category_id: type === 'transfer' ? null : ($('.d-category', card).value || null),
            account_id: $('.d-account', card).value || null,
            to_account_id: type === 'transfer' ? ($('.d-to-account', card).value || null) : null,
            note: $('.d-note', card).value,
            merchant: $('.d-note', card).value,
          });
        });
        if (!items.length) return toast('请至少保留一笔有效金额', 'warn');
        const saveBtn = $('#ai-save');
        const hint = $('#ai-save-hint');
        if (hint) hint.textContent = '';
        saveBtn.disabled = true;
        saveBtn.textContent = '保存中…';
        const res = await postJson('/api/ai/confirm', { items, image_ids: lastScanIds, source: 'ai_screenshot' });
        if (res.ok) {
          const failedIdx = new Set(res.failed_indexes || []);
          const failed = kept.filter((c, i) => failedIdx.has(i));
          kept.filter((c, i) => !failedIdx.has(i)).forEach((c) => c.remove());
          if (failed.length) {
            // 部分失败：不能跳转——原来 0.8 秒后跳走，失败原因只在页面上闪一下就没了
            toast('已保存 ' + res.created + ' 笔，' + failed.length + ' 笔没入库', 'warn');
            const warn = document.createElement('div');
            warn.className = 'flash warn mt12';
            warn.textContent = '下面 ' + failed.length + ' 笔没有入库（已入库的草稿已从页面移除）：' + (res.errors || []).join('；');
            const row = saveBtn.closest('.row');
            if (row && row.parentNode) row.parentNode.insertBefore(warn, row);
            saveBtn.disabled = false;
            saveBtn.textContent = '重试 ' + failed.length + ' 笔';
            return;
          }
          toast('已保存 ' + res.created + ' 笔', 'success');
          setTimeout(() => { window.location.href = '/transactions'; }, 800);
        } else {
          toast('保存失败：' + (res.error || (res.errors || []).join('；')), 'error');
          saveBtn.disabled = false;
          saveBtn.textContent = '确认并保存';
        }
      });
    }

    // 文本快速记账
    const quickBtn = $('#ai-text-quick');
    if (quickBtn) {
      quickBtn.addEventListener('click', async () => {
        const text = ($('#ai-quick-text') || {}).value || '';
        if (!text.trim()) return toast('请输入内容', 'warn');
        quickBtn.disabled = true;
        const res = await postJson('/api/ai/text', { text });
        quickBtn.disabled = false;
        if (!res.ok) return toast('识别失败：' + res.error, 'error');
        resultBox.innerHTML = '';
        (res.warnings || []).forEach((w) => toast(w, 'warn'));
        if (!res.items.length) return toast('没能识别出金额，请换个说法，例如「午饭 35 元 支付宝」', 'warn');
        const single = res.items[0];
        const url = '/transactions/new?type=' + encodeURIComponent(single.type) +
          '&amount=' + encodeURIComponent((single.amount_cents / 100).toFixed(2)) +
          '&date=' + encodeURIComponent(single.txn_date) +
          (single.category_id ? '&category_id=' + single.category_id : '') +
          (single.account_id ? '&account_id=' + single.account_id : '') +
          // 转账草稿带上转入账户，记一笔页才能预选好（否则用户要自己再找一遍）
          (single.to_account_id ? '&to_account_id=' + single.to_account_id : '') +
          // 外币草稿带上币种，记一笔页才能预选对币种（否则会按本位币入账）
          (single.currency ? '&currency=' + encodeURIComponent(single.currency) : '') +
          '&note=' + encodeURIComponent(single.note || single.merchant || '') + '&from_ai=1';
        if (res.items.length === 1) { window.location.href = url; return; }
        // 多笔：走草稿确认
        lastScanIds = [];
        renderDrafts({ items: res.items, engine: res.engine, warnings: res.warnings || [] });
      });
    }

    // 语音输入（与 AI 助手面板共用 window.hlSpeech）：按钮默认 hidden，检测到支持才显示。
    // 识别结果只填进输入框并触发解析——解析只出草稿 / 预填表单，不会直接入库。
    const voiceBtn = $('#ai-voice-btn');
    const quickInput = $('#ai-quick-text');
    const speech = voiceBtn && quickInput && quickBtn && typeof window.hlSpeech === 'function'
      ? window.hlSpeech({
        onStateChange: (on) => { voiceBtn.textContent = on ? '⏹ 正在听…' : '🎤 说一句'; },
        onResult: (text) => { quickInput.value = text; },
        onError: (code) => toast(window.hlSpeechError(code), 'warn'),
        // 说完（或手动点停）就解析；出错时不动，免得把半截内容送出去
        onEnd: ({ failed }) => { if (!failed && quickInput.value.trim()) quickBtn.click(); },
      })
      : null;
    if (speech) {
      voiceBtn.hidden = false;
      voiceBtn.addEventListener('click', () => (speech.listening ? speech.stop() : speech.start()));
    }

    renderThumbs();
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
      h += '<div class="notice mb12">' + notice + '</div>';
      h += '<div class="scroll-x"><table class="table responsive"><thead><tr><th>日期</th><th class="num">金额</th><th>商家/说明</th><th>订单号</th><th>原因</th></tr></thead><tbody>';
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

    async function handle(file) {
      if (!file) return;
      if (file.size > 20 * 1024 * 1024) return toast('文件请小于 20MB', 'warn');
      preview.innerHTML = '<div class="card"><span class="muted">正在解析账单文件…</span></div>';
      try {
        const dataUrl = await fileToDataUrl(file);
        const res = await postJson('/api/import/preview', { dataUrl, fileName: file.name });
        if (!res.ok) throw new Error(res.error);
        state.token = res.token;
        renderPreview(res, file.name);
      } catch (e) {
        preview.innerHTML = '<div class="flash error">解析失败：' + esc(e.message) + '</div>';
      }
    }

    function renderPreview(res, fileName) {
      let html = '<div class="card">';
      html += '<div class="card-head"><h2>解析结果</h2><span class="chip primary">' + esc(res.sourceLabel) + '</span>' +
        '<span class="chip">编码 ' + esc(res.encoding) + '</span><span class="chip">共 ' + res.count + ' 条</span></div>';
      html += '<div class="grid grid-4 mb16">' +
        '<div class="stat"><div class="label">支出合计</div><div class="value amount expense">' + money(res.stat.expense) + '</div></div>' +
        '<div class="stat"><div class="label">收入合计</div><div class="value amount income">' + money(res.stat.income) + '</div></div>' +
        '<div class="stat"><div class="label">转账合计</div><div class="value amount neutral">' + money(res.stat.transfer) + '</div></div>' +
        '<div class="stat"><div class="label">时间范围</div><div class="value tiny" style="font-size:13px">' + esc(res.stat.minDate || '—') + '<br>' + esc(res.stat.maxDate || '—') + '</div></div>' +
      '</div>';
      if (res.skipped) html += '<div class="notice mb12">已自动跳过 ' + res.skipped + ' 条（状态为已关闭 / 交易关闭 / 已退款 / 全额退款 / 退款成功 / 失败 / 已撤销 / 已取消 / 待付款 / 待收货 / 银行处理中 / 已退回的记录）不参与导入。</div>';
      if (res.invalid) html += '<div class="notice mb12">另有 ' + res.invalid + ' 条金额或日期无法识别，未参与导入。</div>';
      html += '<div class="row mb12"><label class="check"><input type="checkbox" id="imp-auto-acc" checked> 自动创建缺失的支付账户</label>' +
        '<label class="small muted">未识别出支付账户的记录记入：<select id="imp-default-acc">' +
        '<option value="">不导入（记为失败）</option>' +
        (res.accounts || []).map((a) => '<option value="' + Number(a.id) + '">' + esc(a.name) + '</option>').join('') +
        '</select></label>' +
        '<span class="spacer"></span>' +
        '<button class="btn btn-primary" id="imp-commit">确认导入 ' + res.count + ' 条</button></div>';
      html += '</div>';

      if (res.neutralCount) {
        html += '<div class="card">';
        html += '<div class="card-head"><h2>「不计收支」记录</h2><span class="chip">' + res.neutralCount + ' 条</span></div>';
        html += '<div class="notice mb12">提现、充值、零钱通转出等记录属于<b>账户之间搬钱</b>，导入后会记成转账、不计入收支统计。' +
          '默认不导入，若你的账户余额需要与账单对齐，可勾选下方选项一并导入。</div>';
        html += '<div class="row mb12"><label class="check"><input type="checkbox" id="imp-include-neutral"> 一并导入这 ' + res.neutralCount + ' 条「不计收支」记录（记作账户间转账）</label></div>';
        // 两端账户按账单语义推：推不出可靠两端的宁可不入库，也不把方向记反
        const risky = res.neutralSample.filter((r) => r.guess_to_status && r.guess_to_status !== 'matched');
        if (risky.length) {
          const willCreate = risky.filter((r) => r.guess_to_status === 'new').length;
          const willSkip = risky.length - willCreate;
          html += '<div class="notice mb12">' +
            (willCreate ? '其中 ' + willCreate + ' 条会先自动新建一个同名理财账户再入库；' : '') +
            (willSkip ? '另外 ' + willSkip + ' 条<b>不会入库</b>：对不上账户、两端相同、转出账户不明，或不是本人账户付的钱——' +
              '方向记反比不记更糟，所以跳过。' : '') +
            '</div>';
        }
        html += '<div class="scroll-x"><table class="table responsive"><thead><tr><th>日期</th><th class="num">金额</th><th>说明</th><th>转出</th><th>转入</th></tr></thead><tbody>';
        res.neutralSample.forEach((r) => {
          const st = r.guess_to_status;
          const mark = st === 'new' ? ' <span class="chip warn">需新建</span>'
            : st === 'same' ? ' <span class="chip expense">两边相同·跳过</span>'
            : st === 'unresolved' ? ' <span class="chip expense">对不上账户·跳过</span>'
            : st === 'no-from' ? ' <span class="chip expense">转出账户不明·跳过</span>'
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
          '这些行账单里没写付款账户：选了默认账户就落到默认账户，没选就<b>不入库</b>。' +
          '支付宝 / 微信 App 的账单详情页能看到真实付款方式（导出文件里常没有这一列），照着订单号查到后可以补记。');
      }

      html += '<div class="card">';
      html += '<div class="card-head"><h2>将导入的明细</h2></div>';
      if (res.guessedAccountCount) {
        html += '<div class="flash warn">其中 <b>' + res.guessedAccountCount + '</b> 笔账单没写收/付款方式，' +
          '账户是从说明文字里猜的（标了「猜的」）：导入后请到明细里核对，猜错的改一下账户即可。</div>';
      }
      html += '<div class="scroll-x"><table class="table responsive"><thead><tr><th>日期</th><th>类型</th><th class="num">金额</th><th>商家/说明</th><th>建议分类</th><th>账户</th></tr></thead><tbody>';
      res.sample.slice(0, 60).forEach((r) => {
        html += '<tr><td class="nowrap">' + esc(r.txn_date) + '</td>' +
          '<td><span class="chip ' + (r.type === 'income' ? 'income' : r.type === 'transfer' ? '' : 'expense') + '">' + esc(r.type_label) + '</span></td>' +
          '<td class="num amount ' + (r.type === 'income' ? 'income' : 'expense') + '">' + money(r.amount_cents) + '</td>' +
          '<td>' + esc(r.merchant || r.note || '—') + '</td>' +
          '<td class="small muted">' + esc(r.guess_category || '—') + '</td>' +
          '<td class="small muted">' + esc(r.guess_account || '—') +
            (r.guess_account_guessed ? ' <span class="chip warn" title="账单没写收/付款方式，这个账户是从说明文字里猜的">猜的</span>' : '') +
            '</td></tr>';
      });
      html += '</tbody></table></div>';
      if (res.count > 60) html += '<p class="small muted mt8">仅预览前 60 条，导入时会包含全部 ' + res.count + ' 条。</p>';
      html += '</div>';
      preview.innerHTML = html;

      const neutralBox = $('#imp-include-neutral');
      if (neutralBox) {
        neutralBox.addEventListener('change', () => {
          const btn = $('#imp-commit');
          if (btn) btn.textContent = '确认导入 ' + (res.count + (neutralBox.checked ? res.neutralCount : 0)) + ' 条';
        });
      }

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
          toast('成功导入 ' + r.imported + ' 条，跳过重复 ' + r.skipped + ' 条，失败 ' + r.failed + ' 条', r.failed ? 'warn' : 'success');
          // 付款账户是猜的行照样入库了，但用户得知道有这些行需要核对
          if (r.guessedAccounts) toast(r.guessedAccounts + ' 笔的付款账户是猜的，请到明细里核对', 'warn');
          // 有行没入库时把明细留在页面上：只报条数的话，用户没法照着去账单详情里查真实付款方式
          if (r.failedRows && r.failedRows.length) {
            btn.textContent = '已导入';
            preview.insertAdjacentHTML('beforeend', failedRowsCard(r.failedRows, '没有入库的记录', r.failed,
              '这些行<b>没有入库</b>。支付宝 / 微信 App 的账单详情页能看到真实付款方式（导出文件里常没有这一列），' +
              '照着订单号查到后可以补记一笔转账，或告诉别人帮你补。'));
            return;
          }
          // 有「猜的账户」提示时多留一会儿再跳转，否则提示一闪就没了
          setTimeout(() => { window.location.href = '/transactions'; }, r.guessedAccounts ? 3200 : 900);
        } else {
          toast('导入失败：' + r.error, 'error');
          btn.disabled = false; btn.textContent = '重试导入';
        }
      });
    }

    zone.addEventListener('click', () => input && input.click());
    if (input) input.addEventListener('change', () => { handle(input.files[0]); input.value = ''; });
    ['dragenter', 'dragover'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add('dragover'); }));
    ['dragleave', 'drop'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.remove('dragover'); }));
    zone.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files[0]) handle(e.dataTransfer.files[0]); });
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
        const dataUrl = await fileToDataUrl(f);
        const res = await postJson('/backup/restore', { dataUrl });
        // 服务端成功时返回 { ok: true, message }；失败时返回 { ok: false, error }
        toast(res.ok ? '已接收，请按页面提示完成恢复' : '失败：' + (res.error || '请求失败'), res.ok ? 'success' : 'error');
        restoreInput.value = '';
        setTimeout(() => window.location.reload(), 1500);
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
    function update() {
      const n = boxes.filter((b) => b.checked).length;
      if (bar) {
        bar.classList.toggle('hidden', n === 0);
        const cnt = $('#bulk-count');
        if (cnt) cnt.textContent = n;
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
        if (!confirm(f.dataset.confirm)) e.preventDefault();
      });
    });
    // 批量表单混着无损操作（改分类/加标签），不能整表挂 data-confirm，只拦「删除」
    const bulkForm = $('#bulk-form');
    if (bulkForm) {
      bulkForm.addEventListener('submit', (e) => {
        const action = e.submitter && e.submitter.value;
        if (action !== 'delete') return;
        const n = Number(($('#bulk-count') || {}).textContent) || 0;
        if (!confirm(`确认删除选中的 ${n} 笔记录？`)) e.preventDefault();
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
    imgs.forEach((img) => img.addEventListener('click', () => {
      const mask = document.createElement('div');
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
      // 打开期间锁住背景滚动、按 Esc 关闭；原来只能点一下关，键盘用户与手机返回键都关不掉
      const prevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      const onKey = (e) => { if (e.key === 'Escape') close(); };
      let unregister = null;
      const close = () => {
        mask.remove();
        document.body.style.overflow = prevOverflow;
        document.removeEventListener('keydown', onKey);
        if (unregister) unregister();
      };
      unregister = pushOverlay(close);
      mask.addEventListener('click', close);
      document.addEventListener('keydown', onKey);
      document.body.appendChild(mask);
      mask.focus();
    }));
  }

  /* ============================ 列表页快捷操作 ============================ */
  function initListActions() {
    $$('[data-del-txn]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.preventDefault();
        if (!confirm('删除这笔记录？')) return;
        const res = await postJson('/transactions/' + btn.dataset.delTxn + '/delete', { _json: '1' });
        if (res.ok) {
          // 只删 DOM 的话，页头的「共 N 笔 / 支出 / 收入 / 结余」、日期小计和批量条的勾选状态全是旧值，
          // 用户会照着错的合计做判断——整页重载最省事也最一致（滚动位置浏览器会还原）
          toast('已删除', 'success');
          setTimeout(() => location.reload(), 500);
        } else toast('删除失败：' + (res.error || '未知错误'), 'error');
      });
    });
  }

  /* ============================ 数字输入美化 ============================ */
  function initNumberInputs() {
    $$('input[inputmode="decimal"]').forEach((inp) => {
      inp.addEventListener('blur', () => {
        // 预填值可能带千分位（「1,500.00」）：直接 parseFloat 会得到 1，离开输入框就把筛选条件改坏
        const v = parseFloat(String(inp.value || '').replace(/,/g, ''));
        if (!isNaN(v) && inp.dataset.fixed !== '0') inp.value = v.toFixed(2);
      });
    });
  }

  /* ============================ 一键复制 ============================ */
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
          if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
          } else {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.cssText = 'position:fixed;opacity:0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            ta.remove();
          }
          done();
        } catch (e) {
          window.prompt('复制失败，请手动复制：', text);
        }
      });
    });
  }

  /* ============================ 侧栏滚动记忆 ============================ */
  function initSidebar() {
    const sb = document.querySelector('.sidebar');
    if (!sb) return;
    const KEY = 'hl-sidebar-scroll';
    // 跳转后恢复上次的内部滚动位置，菜单不会"跳回开头"
    const saved = sessionStorage.getItem(KEY);
    if (saved) sb.scrollTop = Number(saved) || 0;
    sb.addEventListener('scroll', () => {
      try { sessionStorage.setItem(KEY, String(sb.scrollTop)); } catch (e) { /* 隐私模式下忽略 */ }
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
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      drop.classList.toggle('hidden');
    });
    document.addEventListener('click', (e) => {
      if (!drop.classList.contains('hidden') && !drop.contains(e.target)) drop.classList.add('hidden');
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') drop.classList.add('hidden');
    });
  }

  /* ============================ 头像上传 ============================ */
  /** 通用头像选择绑定：pickEl 点击弹文件框，fileEl 选中后上传。任何页面都可调用 */
  function bindAvatarPicker(pickEl, fileEl) {
    if (!pickEl || !fileEl) return;
    pickEl.addEventListener('click', (e) => {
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
        setTimeout(() => window.location.reload(), 600);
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
        setTimeout(() => window.location.reload(), 600);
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
    // 收起时整块 inert：侧栏只是被移出屏幕，不处理的话键盘 Tab 会先落进一串看不见的链接
    const sync = () => {
      const open = document.body.classList.contains('nav-open');
      if (sidebar) sidebar.inert = narrow.matches && !open;
      // 打开时反过来把主区（开关按钮除外）设为 inert：否则 Tab 会从侧栏末尾跳进被遮住的正文
      const lock = narrow.matches && open;
      if (main) {
        $$('.topbar > *', main).forEach((el) => { if (el !== btn) el.inert = lock; });
        const content = $('.content', main);
        if (content) content.inert = lock;
      }
      // 只有窄屏才锁滚动：抽屉开着时把窗口拉宽，锁不解除的话整页就不能滚了
      document.body.style.overflow = lock ? 'hidden' : '';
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
        btn.focus();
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

  document.addEventListener('DOMContentLoaded', () => {
    initSidebar();
    initNavDrawer();
    initNativeBack();
    initUserMenu();
    initAvatarUpload();
    initTxnForm();
    initCalendar();
    initAiPage();
    initImportPage();
    initSettings();
    initBulk();
    initConfirm();
    initLightbox();
    initListActions();
    initNumberInputs();
    initCopy();
  });
})();
