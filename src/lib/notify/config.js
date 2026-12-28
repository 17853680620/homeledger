'use strict';
/**
 * 通知推送的配置：全部存在站点设置（notify.*）里，只在设置页由管理员填写，源码里不写任何凭据。
 * 密钥（邮箱授权码、飞书 webhook 与加签密钥、webhook 地址）读取时原样返回，
 * 写回时「留空 = 保持不变」，勾选清除才清空。
 */
const { get, getSetting, setSetting, tx } = require('../../db');
const u = require('../util');

const FREQS = ['weekly', 'monthly', 'quarterly', 'yearly'];
const FREQ_LABEL = { weekly: '周报', monthly: '月报', quarterly: '季报', yearly: '年报' };
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const HOST_RE = /^[A-Za-z0-9.-]{1,253}$/;
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
const URL_RE = /^https?:\/\/\S+$/i;

const clampInt = (v, min, max, dflt) => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n >= min && n <= max ? n : dflt;
};
const flag = (key) => u.isTrue(getSetting(key, 'false'));
const text = (key) => String(getSetting(key, '') || '').trim();
/** 收件人：逗号 / 分号 / 空格分隔都行 */
function splitEmails(raw) {
  return String(raw || '').split(/[,;\s，；]+/).map((s) => s.trim()).filter(Boolean);
}

/** 读配置。密钥原样返回——调用方要么是发送流程，要么是 viewConfig（脱敏后再进模板） */
function getNotifyConfig() {
  const time = text('notify.time');
  return {
    ledgerId: Number(getSetting('notify.ledger_id', '0')) || 0,
    time: TIME_RE.test(time) ? time : '08:00',
    llm: u.isTrue(getSetting('notify.llm', 'true')),
    freq: {
      weekly: { enabled: flag('notify.weekly.enabled'), weekday: clampInt(getSetting('notify.weekly.weekday', '1'), 1, 7, 1) },
      monthly: { enabled: flag('notify.monthly.enabled'), day: clampInt(getSetting('notify.monthly.day', '1'), 1, 28, 1) },
      quarterly: { enabled: flag('notify.quarterly.enabled'), day: clampInt(getSetting('notify.quarterly.day', '1'), 1, 28, 1) },
      yearly: {
        enabled: flag('notify.yearly.enabled'),
        month: clampInt(getSetting('notify.yearly.month', '1'), 1, 12, 1),
        day: clampInt(getSetting('notify.yearly.day', '1'), 1, 28, 1),
      },
    },
    email: {
      enabled: flag('notify.email.enabled'),
      host: text('notify.email.host'),
      port: clampInt(getSetting('notify.email.port', '465'), 1, 65535, 465),
      secure: u.isTrue(getSetting('notify.email.secure', 'true')),
      user: text('notify.email.user'),
      pass: text('notify.email.pass'),
      fromName: text('notify.email.from_name') || '家账簿',
      to: splitEmails(text('notify.email.to')),
    },
    feishu: {
      enabled: flag('notify.feishu.enabled'),
      webhook: text('notify.feishu.webhook'),
      secret: text('notify.feishu.secret'),
    },
    webhook: {
      enabled: flag('notify.webhook.enabled'),
      url: text('notify.webhook.url'),
    },
  };
}

/** 给设置页用：密钥一律不回填，只告诉页面「存过没有」 */
function viewConfig(cfg = getNotifyConfig()) {
  return {
    ...cfg,
    email: { ...cfg.email, pass: '', to: cfg.email.to.join(', ') },
    feishu: { ...cfg.feishu, webhook: '', secret: '' },
    webhook: { ...cfg.webhook, url: '' },
    has: {
      emailPass: !!cfg.email.pass,
      feishuWebhook: !!cfg.feishu.webhook,
      feishuSecret: !!cfg.feishu.secret,
      webhookUrl: !!cfg.webhook.url,
    },
  };
}

/**
 * 汇总哪个账本：设置里选了用设置的，没选就用系统里第一个账本。
 * 配了账本但它已被删 → 返回 0（调用方会报「没有可汇总的账本」），**不能兜底到别的账本** ——
 * 那会把另一个账本的收支 / 净资产 / 账户余额发给原先配置的邮箱 / 飞书 / Webhook，
 * 设置页与日志都没有任何提示。
 */
function resolveLedgerId(cfg = getNotifyConfig()) {
  // 已归档的账本不再汇总：调度其它步骤（周期账单 / 预算 / 借贷 / 订阅）都跳过归档账本，口径要一致
  if (cfg.ledgerId) {
    const row = get('SELECT id FROM ledgers WHERE id = ? AND is_archived = 0', cfg.ledgerId);
    return row ? cfg.ledgerId : 0;
  }
  // 没配账本就不发：原来兜底到「全站第一个账本」，会把别人家账本的收支 / 净资产 / 账户余额
  // 发给配置里的邮箱 / 飞书 / Webhook，而设置页与日志都没有任何提示
  return 0;
}

function validate(body) {
  const str = (k) => String(body[k] == null ? '' : body[k]).trim();
  const out = {};
  // 留空原来会静默回落旧值：提示「已保存」但发送时间其实没变，用户以为改了
  const time = str('notify.time');
  if (!time) throw new Error('发送时间不能为空（HH:MM）');
  if (!TIME_RE.test(time)) throw new Error('发送时间格式不对（HH:MM）');
  out.time = time;

  const host = str('notify.email.host');
  if (host && !HOST_RE.test(host)) throw new Error('SMTP 服务器只填主机名（如 smtp.qq.com），不要带协议和端口');
  // 端口与下面的周期字段一样：表单里总有值（数字框 / 下拉），留空只可能是误清或构造的请求。
  // 原来留空会静默回落旧值、照样提示「通知设置已保存」，用户以为改了。
  const port = str('notify.email.port');
  if (!port) throw new Error('SMTP 端口不能为空（常见 465 / 587）');
  if (!(Number(port) >= 1 && Number(port) <= 65535)) throw new Error('SMTP 端口不对（1–65535，常见 465 / 587）');
  for (const [key, label, min, max] of [
    ['notify.weekly.weekday', '周报发送日', 1, 7],
    ['notify.monthly.day', '月报发送日', 1, 28],
    ['notify.quarterly.day', '季报发送日', 1, 28],
    ['notify.yearly.month', '年报发送月', 1, 12],
    ['notify.yearly.day', '年报发送日', 1, 28],
  ]) {
    const raw = str(key);
    if (!raw) throw new Error(`${label}不能为空`);
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label}不对（${min}–${max}）`);
  }
  const user = str('notify.email.user');
  if (user && !EMAIL_RE.test(user)) throw new Error('发件邮箱格式不对');
  // 收件人不是密钥：留空就是清空（邮箱渠道会变成「未配置」，不会误发到旧地址）
  const to = splitEmails(str('notify.email.to'));
  if (to.length > 10) throw new Error('收件人最多 10 个');
  if (to.some((x) => !EMAIL_RE.test(x))) throw new Error('收件人里有格式不对的邮箱');
  out.to = to;

  for (const [key, label] of [['notify.feishu.webhook', '飞书机器人地址'], ['notify.webhook.url', 'Webhook 地址']]) {
    const val = str(key);
    if (val && !URL_RE.test(val)) throw new Error(`${label}需以 http:// 或 https:// 开头`);
  }
  return out;
}

/**
 * 校验并写回配置。失败抛错（消息给用户看），不写半份：
 * 校验全部在写入前做完，写入本身放在一个事务里，中途出错整体回滚。
 * @param {object} body 设置页表单
 */
function saveNotifyConfig(body = {}) {
  const before = getNotifyConfig();
  const v = validate(body);
  const str = (k) => String(body[k] == null ? '' : body[k]).trim();
  const on = (k) => (body[k] ? 'true' : 'false');
  // 密钥：留空 = 保持原值；勾选清除才清空
  const secret = (key, clearKey, old) => (body[clearKey] ? '' : (str(key) || old));

  // 「原账本已删除或已归档」是下拉里的 disabled 占位项、提交为空：存成 0 就是「自动」，
  // 而 resolveLedgerId 对 0 的处理是「没配账本就返回 0、不兜底」（早先会兜底到第一个未归档账本，
  // 那会把别的账本的收支 / 净资产发到原先为那个账本配的渠道）
  const rawLedger = str('notify.ledger_id');
  if (!rawLedger) throw new Error('请先选择要汇总的账本');
  const ledgerId = Number(rawLedger) || 0;
  // 归档账本 resolveLedgerId 一律当「没有可汇总的账本」，存进去只会静默停发
  if (ledgerId && !get('SELECT id FROM ledgers WHERE id = ? AND is_archived = 0', ledgerId)) throw new Error('汇总账本不存在或已归档');

  const writes = [
    ['notify.ledger_id', String(ledgerId)],
    ['notify.time', v.time],
    ['notify.llm', on('notify.llm')],
    ['notify.weekly.enabled', on('notify.weekly.enabled')],
    ['notify.weekly.weekday', String(clampInt(str('notify.weekly.weekday'), 1, 7, before.freq.weekly.weekday))],
    ['notify.monthly.enabled', on('notify.monthly.enabled')],
    ['notify.monthly.day', String(clampInt(str('notify.monthly.day'), 1, 28, before.freq.monthly.day))],
    ['notify.quarterly.enabled', on('notify.quarterly.enabled')],
    ['notify.quarterly.day', String(clampInt(str('notify.quarterly.day'), 1, 28, before.freq.quarterly.day))],
    ['notify.yearly.enabled', on('notify.yearly.enabled')],
    ['notify.yearly.month', String(clampInt(str('notify.yearly.month'), 1, 12, before.freq.yearly.month))],
    ['notify.yearly.day', String(clampInt(str('notify.yearly.day'), 1, 28, before.freq.yearly.day))],
    ['notify.email.enabled', on('notify.email.enabled')],
    ['notify.email.host', str('notify.email.host')],
    ['notify.email.port', String(clampInt(str('notify.email.port'), 1, 65535, before.email.port))],
    ['notify.email.secure', on('notify.email.secure')],
    ['notify.email.user', str('notify.email.user')],
    ['notify.email.pass', secret('notify.email.pass', 'clear_email_pass', before.email.pass)],
    ['notify.email.from_name', str('notify.email.from_name') || '家账簿'],
    ['notify.email.to', v.to.join(',')],
    ['notify.feishu.enabled', on('notify.feishu.enabled')],
    ['notify.feishu.webhook', secret('notify.feishu.webhook', 'clear_feishu_webhook', before.feishu.webhook)],
    ['notify.feishu.secret', secret('notify.feishu.secret', 'clear_feishu_secret', before.feishu.secret)],
    ['notify.webhook.enabled', on('notify.webhook.enabled')],
    ['notify.webhook.url', secret('notify.webhook.url', 'clear_webhook_url', before.webhook.url)],
  ];
  // 一次事务写完：中途 DB 报错整体回滚，不会留下「渠道开了一半」的中间状态
  tx(() => {
    for (const [key, value] of writes) setSetting(key, value);
  });
  return getNotifyConfig();
}

module.exports = { FREQS, FREQ_LABEL, getNotifyConfig, viewConfig, resolveLedgerId, saveNotifyConfig };
