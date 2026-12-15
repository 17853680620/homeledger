'use strict';
/**
 * 账单文件一次性上传：POST /api/open/import/upload/:token
 * 只认 create_upload_link 签发的单次令牌（路径参数），不走会话与 CSRF，也不认 Bearer 令牌。
 * 请求体是文件原始字节，由 server.js 挂载的 express.raw 解析；上传成功返回 file_id 给 import_bill 用。
 * 站点设置 mcp.enabled 关着时同样一律 404（与 MCP 端点一起像不存在一样），且先于令牌消费判断。
 */
const express = require('express');
const { getSetting } = require('../db');
const store = require('../lib/import-upload');

const router = express.Router();

/** 站点设置 mcp.enabled：只有字符串 'true' 算启用，缺省关闭 */
const isMcpEnabled = () => getSetting('mcp.enabled', 'false') === 'true';

/**
 * 文件名：Node 按 latin1 解析请求头，curl 直接发 UTF-8 字节时转回 UTF-8，中文名才不会乱码；
 * 转出来带替换字符说明本来就不是 UTF-8 字节，按原样用
 */
function decodeFilename(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'bill.csv';
  const utf8 = Buffer.from(s, 'latin1').toString('utf8');
  return (utf8.includes('\uFFFD') ? s : utf8).slice(0, 100);
}

router.post('/:token', (req, res) => {
  // 总开关关闭：端点像不存在一样。放在消费令牌之前，关着的时候不消耗任何已签发的上传链接
  if (!isMcpEnabled()) return res.status(404).json({ ok: false, error: 'MCP 端点未启用' });

  // 令牌先消费：链接被请求一次就作废，不区分「不存在 / 已用过 / 已过期」
  const issued = store.consumeUploadToken(req.params.token);
  if (!issued) return res.status(404).json({ ok: false, error: '上传链接无效或已过期' });

  // 没带 Content-Type 时请求体会被前面的表单解析器吃掉或直接留空：明确告诉调用方要带
  if (!Buffer.isBuffer(req.body) || !req.body.length) {
    return res.status(400).json({
      ok: false,
      error: '请求体必须是文件原始字节：请带上 Content-Type: text/csv（不要用 multipart 或表单）',
    });
  }

  const filename = decodeFilename(req.headers['x-filename']);
  const fileId = store.storeFile({
    buf: req.body, filename, userId: issued.userId, ledgerId: issued.ledgerId,
  });
  res.json({ ok: true, file_id: fileId, filename, size: req.body.length });
});

module.exports = router;
