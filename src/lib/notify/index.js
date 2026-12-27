'use strict';
/**
 * 渠道注册表与分发。新增渠道 = 新建一个文件 + 在这里加一行。
 * 单个渠道失败不影响其他渠道：结果按渠道结构化返回（{channel, ok, error?}），不抛给调用方。
 */
const email = require('./channels/email');
const feishu = require('./channels/feishu');
const webhook = require('./channels/webhook');

const CHANNELS = [email, feishu, webhook];
const BY_KEY = new Map(CHANNELS.map((c) => [c.key, c]));

const listChannels = () => CHANNELS.map((c) => ({ key: c.key, label: c.label }));
const getChannel = (key) => BY_KEY.get(key) || null;

/** 渠道是否「开着且配好了」 */
function isReady(cfg, key) {
  const ch = BY_KEY.get(key);
  return !!ch && !!cfg[key] && !!cfg[key].enabled && ch.isConfigured(cfg[key]);
}

const cleanError = (e) => String((e && e.message) || '未知错误').slice(0, 200);

/**
 * 并发分发到渠道（各渠道互相独立，一个挂了不连累别的）。
 * @param {object} cfg getNotifyConfig() 的结果
 * @param {{title:string, text:string, html?:string, feishuPost?:Array}} msg
 * @param {{only?:string|string[], force?:boolean}} [opts] only=只发某个（或某几个）渠道；force=测试时不管 enabled 开关
 * @returns {Promise<Array<{channel:string, ok:boolean, error?:string}>>}
 */
async function dispatch(cfg, msg, opts = {}) {
  const only = opts.only == null ? null : [].concat(opts.only);
  const targets = CHANNELS.filter((ch) => {
    if (only && !only.includes(ch.key)) return false;
    if (!opts.force && !cfg[ch.key].enabled) return false;
    return true;
  });
  return Promise.all(targets.map(async (ch) => {
    if (!ch.isConfigured(cfg[ch.key])) {
      // 渠道能点名缺哪一项就点名（「配置不完整」四个字用户不知道要补什么）
      const miss = typeof ch.missing === 'function' ? ch.missing(cfg[ch.key]) : [];
      return { channel: ch.key, ok: false, error: miss.length ? `配置不完整：缺${miss.join('、')}` : '配置不完整' };
    }
    try {
      const r = await ch.send(cfg[ch.key], msg);
      return { channel: ch.key, ...r };
    } catch (e) {
      return { channel: ch.key, ok: false, error: cleanError(e) };
    }
  }));
}

module.exports = { CHANNELS, listChannels, getChannel, isReady, dispatch };
