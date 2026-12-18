'use strict';
/** 邮箱渠道：SMTP（nodemailer）。凭据只从配置里读，不写日志；错误消息里不会带授权码。 */
const nodemailer = require('nodemailer');

module.exports = {
  key: 'email',
  label: '邮箱',
  isConfigured: (c) => !!(c.host && c.port && c.user && c.pass && c.to.length),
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
