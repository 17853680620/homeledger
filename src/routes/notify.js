'use strict';
/** 通知推送：保存设置、发测试、立即发送一期、预览。全部只给管理员（会往外部发消息）。 */
const express = require('express');
const auth = require('../lib/auth');
const u = require('../lib/util');
const cfgLib = require('../lib/notify/config');
const channels = require('../lib/notify');
const digest = require('../lib/notify/digest');
const render = require('../lib/notify/render');
const runner = require('../lib/notify/runner');
const { failFlash } = require('../lib/route-fail');

const router = express.Router();
const admin = [auth.requireLogin, auth.requireAdmin];

const pickFreq = (raw) => (cfgLib.FREQS.includes(raw) ? raw : null);

/** 渠道结果 → 一句人话（给 flash 与审计用；渠道错误里不含地址与凭据） */
function describe(results) {
  if (!results.length) return '没有可用的渠道（先启用并填好至少一个）';
  return results.map((r) => {
    const label = (channels.getChannel(r.channel) || {}).label || r.channel;
    return `${label}：${r.ok ? '成功' : `失败（${r.error}）`}`;
  }).join('；');
}

router.post('/settings/notify', admin, async (req, res) => {
  try {
    // 管理员填的出站地址先过闸门：只加「挡云元数据 / 链路本地」这一层（不挡私网 —— 自建 SMTP 中继、
    // apprise 都在局域网里）。协议是否合法仍交给 saveNotifyConfig 的 validate() 报它自己的文案，
    // 这里不重复判定、也不抢它的错误消息。
    // 留空 = 保持原值（见 saveNotifyConfig 的 secret()），所以只校验这次真填了的。
    const b = req.body || {};
    for (const k of ['notify.webhook.url', 'notify.feishu.webhook']) {
      const v = String(b[k] == null ? '' : b[k]).trim();
      if (!v) continue;
      let hostname = '';
      try { hostname = new URL(v).hostname; } catch { continue; } // 解析不了 → 交给 validate() 报「需以 http(s) 开头」
      if (hostname) await u.assertSafeOutboundHost(hostname);
    }
    const host = String(b['notify.email.host'] == null ? '' : b['notify.email.host']).trim();
    if (host) await u.assertSafeOutboundHost(host);
    cfgLib.saveNotifyConfig(b);
    auth.audit(req, 'settings.notify', { detail: '通知推送设置' });
    res.flash('success', '通知设置已保存');
  } catch (e) {
    // 校验错误（用户能照着改的）原样显示；数据库 / 系统错误的原文带表名与约束名，只进日志
    console.error('[notify] 保存通知设置失败：', e && e.message);
    res.flash('error', u.userMessage(e, '通知设置保存失败，请稍后重试'));
  }
  res.redirect('/settings#notify');
});

const TEST_TEXT = '这是一条测试消息：说明通知渠道已经配好，账单小结会按设定的时间发到这里。';

router.post('/settings/notify/test', admin, u.asyncRoute(async (req, res) => {
  const only = String((req.body || {}).channel || '').trim();
  if (only && !channels.getChannel(only)) {
    res.flash('error', '未知渠道');
    return res.redirect('/settings#notify');
  }
  const cfg = cfgLib.getNotifyConfig();
  const msg = {
    title: '📊 家账簿 · 通知测试',
    text: TEST_TEXT,
    html: `<div style="font-family:sans-serif;padding:16px"><h2>📊 家账簿 · 通知测试</h2><p>${TEST_TEXT}</p></div>`,
    feishuPost: [[{ tag: 'text', text: TEST_TEXT }]],
  };
  // 指定渠道 = 单独测它（不管开关）；不指定 = 只测已启用的
  const results = await channels.dispatch(cfg, msg, only ? { only, force: true } : {});
  auth.audit(req, 'notify.test', { detail: describe(results) });
  res.flash(results.length && results.every((r) => r.ok) ? 'success' : 'error', `测试发送：${describe(results)}`);
  res.redirect('/settings#notify');
}));

router.post('/settings/notify/send', admin, u.asyncRoute(async (req, res) => {
  const freq = pickFreq(String((req.body || {}).freq || '').trim());
  if (!freq) {
    res.flash('error', '未知的小结周期');
    return res.redirect('/settings#notify');
  }
  const cfg = cfgLib.getNotifyConfig();
  const ledgerId = cfgLib.resolveLedgerId(cfg);
  if (!ledgerId) {
    // 原来只说「没有可汇总的账本」：用户不知道是没选、还是选中的账本已归档 / 删除
    res.flash('error', '还没有可汇总的账本：请在通知设置里「汇总哪个账本」选一个（选中的账本如果已归档或删除，也要重新选）');
    return res.redirect('/settings#notify');
  }
  try {
    const r = await runner.sendNow({ freq, ledgerId, cfg });
    auth.audit(req, 'notify.send', { ledgerId, detail: `${cfgLib.FREQ_LABEL[freq]} ${r.key}：${describe(r.results)}` });
    // 一个渠道都没有时不能说「已发送」并用成功样式：statusOf([]) 回的是 inapp（只落站内），
    // 与 describe([]) 拼出来的「没有可用的渠道」自相矛盾；部分失败也要让人看得见该去查哪个渠道。
    const noChannel = !Array.isArray(r.results) || r.results.length === 0;
    const kind = r.status === 'failed' || noChannel ? 'error' : (r.status === 'partial' ? 'warn' : 'success');
    res.flash(kind, noChannel
      ? `${cfgLib.FREQ_LABEL[freq]}（${r.label}）没有发出去：没有可用的渠道（先到下面启用并填好至少一个）`
      : `${cfgLib.FREQ_LABEL[freq]}（${r.label}）${r.status === 'partial' ? '部分发送' : '已发送'}：${describe(r.results)}`);
  } catch (e) {
    failFlash(req, res, '手动发送账单小结', e, '发送失败，请稍后重试');
  }
  res.redirect('/settings#notify');
}));

router.get('/settings/notify/preview', admin, (req, res) => {
  const freq = pickFreq(String(req.query.freq || '').trim()) || 'monthly';
  const cfg = cfgLib.getNotifyConfig();
  const ledgerId = cfgLib.resolveLedgerId(cfg);
  if (!ledgerId) {
    res.flash('error', '还没有可汇总的账本：请在通知设置里「汇总哪个账本」选一个（选中的账本如果已归档或删除，也要重新选）');
    return res.redirect('/settings#notify');
  }
  const data = digest.buildDigest(ledgerId, freq);
  const msg = render.renderDigest(data, null);
  res.render('notify-preview', {
    title: '账单小结预览', activeNav: 'settings',
    freq,
    freqLabel: cfgLib.FREQ_LABEL[freq],
    freqs: cfgLib.FREQS.map((f) => ({ key: f, label: cfgLib.FREQ_LABEL[f] })),
    digestTitle: msg.title,
    text: msg.text,
  });
});

module.exports = router;
