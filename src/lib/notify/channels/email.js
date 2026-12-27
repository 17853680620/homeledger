'use strict';
/** 邮箱渠道：SMTP（nodemailer）。凭据只从配置里读，不写日志；错误消息里不会带授权码。 */
const nodemailer = require('nodemailer');

/** 本机回环上的 SMTP（自建中继 / 测试桩）：流量不出机器，不存在明文上网的问题 */
function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

module.exports = {
  key: 'email',
  label: '邮箱',
  isConfigured: (c) => !!(c.host && c.port && c.user && c.pass && c.to.length),
  // 「配置不完整」要点名缺哪一项：用户只看到这句话不知道要补服务器、端口、发件邮箱、授权码还是收件人
  missing: (c) => [
    !c.host && 'SMTP 服务器', !c.port && '端口', !c.user && '发件邮箱', !c.pass && '授权码', !c.to.length && '收件人',
  ].filter(Boolean),
  /**
   * @param {object} c 配置（notify.email）
   * @param {{title:string, text:string, html?:string}} msg
   */
  async send(c, msg) {
    const transporter = nodemailer.createTransport({
      host: c.host,
      port: c.port,
      // 465 走隐式 SSL；587 / 25 走明文连接再升级 STARTTLS
      secure: !!c.secure,
      // 非 465 且对端不在本机：必须升级成功，否则授权码与账单正文会明文上网。
      // nodemailer 10 的 requireTLS：服务端没提供 STARTTLS 或升级失败时直接报错，不会退回明文
      ...(!c.secure && !isLoopbackHost(c.host) ? { requireTLS: true } : {}),
      auth: { user: c.user, pass: c.pass },
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 30000,
    });
    try {
      await transporter.sendMail({
        from: { name: c.fromName || '家账簿', address: c.user },
        to: c.to.join(', '),
        subject: msg.title,
        text: msg.text,
        ...(msg.html ? { html: msg.html } : {}),
      });
      return { ok: true };
    } finally {
      transporter.close();
    }
  },
};
