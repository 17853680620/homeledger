'use strict';
/**
 * 通用 JSON Webhook：POST {title, body, type}。
 * 这个形状与 Apprise API 的 /notify 兼容——把地址指向自建的 apprise-api 容器，
 * 就能用它支持的 100+ 渠道（钉钉、企业微信、Telegram、Gotify、Bark…），不用再写适配器。
 */
const { postJson } = require('../http');

module.exports = {
  key: 'webhook',
  label: '通用 Webhook',
  isConfigured: (c) => !!c.url,
  missing: (c) => (!c.url ? ['Webhook 地址'] : []),
  /** @param {object} c 配置（notify.webhook） @param {{title:string, text:string}} msg */
  async send(c, msg) {
    const res = await postJson(c.url, { title: msg.title, body: msg.text, type: 'info' });
    if (!res.ok) return { ok: false, error: `Webhook 返回 HTTP ${res.status}` };
    return { ok: true };
  },
};
