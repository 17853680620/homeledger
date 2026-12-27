'use strict';
/**
 * 飞书群自定义机器人。规格查自官方文档（open.feishu.cn/document/client-docs/bot-v3/add-custom-bot）：
 *   POST <webhook>，富文本 {"msg_type":"post","content":{"post":{"zh_cn":{"title":…,"content":[[{tag:'text',text:…}]]}}}}
 *   加签：stringToSign = timestamp + "\n" + secret 作为 HMAC-SHA256 的 key、对空字节串求摘要、base64；
 *         timestamp（秒）与 sign 放进请求体，时间戳须在 3600 秒内。
 *   限流：每个机器人 100 次/分、5 次/秒，请求体 ≤ 20KB。
 * 机器人只做消息透传，所以这里只发汇总数字，不发任何账号、卡号之类的明文。
 */
const crypto = require('node:crypto');
const { postJson } = require('../http');

/** 官方上限 20KB，留一点余量给签名与 JSON 壳 */
const MAX_BODY_BYTES = 18 * 1024;
const ERRORS = {
  9499: '请求体格式不对',
  19024: '机器人设了关键词，但消息里没有',
  19022: '来源 IP 不在机器人白名单里',
  19021: '加签校验失败或时间戳超出一小时',
  11232: '触发飞书限流（每分钟 100 次 / 每秒 5 次）',
};

/** 飞书加签：timestamp + "\n" + secret 当 key，对空串求 HMAC-SHA256 */
function sign(secret, timestamp) {
  return crypto.createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64');
}

module.exports = {
  key: 'feishu',
  label: '飞书群机器人',
  isConfigured: (c) => !!c.webhook,
  missing: (c) => (!c.webhook ? ['Webhook 地址'] : []),
  sign,
  /**
   * @param {object} c 配置（notify.feishu）
   * @param {{title:string, feishuPost:Array}} msg feishuPost 是「段落数组」，每段是节点数组
   */
  async send(c, msg) {
    const body = {
      msg_type: 'post',
      content: { post: { zh_cn: { title: msg.title, content: msg.feishuPost } } },
    };
    if (c.secret) {
      const ts = String(Math.floor(Date.now() / 1000));
      body.timestamp = ts;
      body.sign = sign(c.secret, ts);
    }
    if (Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES) {
      return { ok: false, error: '内容超过飞书 20KB 上限' };
    }
    const res = await postJson(c.webhook, body);
    if (!res.ok) return { ok: false, error: `飞书返回 HTTP ${res.status}` };
    // 成功是 {"code":0,...}；老格式只有 StatusCode
    const code = res.json && (res.json.code !== undefined ? res.json.code : res.json.StatusCode);
    if (code !== undefined && Number(code) !== 0) {
      return { ok: false, error: `飞书返回 ${code}：${ERRORS[code] || (res.json && res.json.msg) || '未知错误'}` };
    }
    return { ok: true };
  },
};
