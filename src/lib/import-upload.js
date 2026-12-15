'use strict';
/**
 * 一次性上传令牌与待导入账单文件：全部放进程内存，不落库、不写日志。
 * MCP 工具 create_upload_link 签发令牌 → 裸上传端点消费令牌并存文件 → MCP 工具 import_bill 取文件解析。
 * 进程重启即全部失效；令牌、file_id、文件内容都不进日志。
 */
const crypto = require('node:crypto');

const TOKEN_TTL_MS = 10 * 60 * 1000;
const FILE_TTL_MS = 15 * 60 * 1000;
const MAX_FILES_PER_USER = 5;

const tokens = new Map(); // 令牌 -> { userId, ledgerId, tokenId, createdAt }
const files = new Map(); // file_id -> { buf, filename, userId, ledgerId, createdAt, parsed }

/** 每次操作顺手清掉过期条目：令牌与待导入文件都不留过期的 */
function sweep(now = Date.now()) {
  for (const [k, v] of tokens) if (now - v.createdAt > TOKEN_TTL_MS) tokens.delete(k);
  for (const [k, v] of files) if (now - v.createdAt > FILE_TTL_MS) files.delete(k);
}

/** 签发一次性上传令牌：绑定签发它的令牌所属的用户与账本 */
function createUploadToken({ userId, ledgerId, tokenId }) {
  sweep();
  const token = crypto.randomBytes(24).toString('base64url');
  tokens.set(token, {
    userId: Number(userId), ledgerId: Number(ledgerId), tokenId: Number(tokenId), createdAt: Date.now(),
  });
  return token;
}

/**
 * 消费上传令牌：不存在 / 已用过 / 已过期一律返回 null，调用方不区分原因。
 * 令牌一旦被消费立即作废——校验通过后请求体再有问题也不会把链接留成可重试的
 */
function consumeUploadToken(token) {
  sweep();
  const key = String(token || '');
  const entry = tokens.get(key);
  if (!entry) return null;
  tokens.delete(key);
  return entry;
}

/** 存下待导入文件，返回 file_id；同一用户最多同时留 MAX_FILES_PER_USER 个，超出删最旧的 */
function storeFile({ buf, filename, userId, ledgerId }) {
  sweep();
  const mine = [...files.entries()]
    .filter(([, f]) => f.userId === Number(userId))
    .sort((a, b) => a[1].createdAt - b[1].createdAt);
  while (mine.length >= MAX_FILES_PER_USER) files.delete(mine.shift()[0]);

  const fileId = crypto.randomBytes(24).toString('base64url');
  files.set(fileId, {
    buf, filename, userId: Number(userId), ledgerId: Number(ledgerId), createdAt: Date.now(), parsed: null,
  });
  return fileId;
}

/** 取待导入文件：不存在 / 已过期 / 不属于该用户或账本，一律返回 null。返回的条目可写 parsed 缓存 */
function getFile(fileId, userId, ledgerId) {
  sweep();
  const entry = files.get(String(fileId || ''));
  if (!entry || entry.userId !== Number(userId) || entry.ledgerId !== Number(ledgerId)) return null;
  return entry;
}

/** 导入成功后删除文件条目：同一个 file_id 只能确认一次 */
function deleteFile(fileId) {
  files.delete(String(fileId || ''));
}

module.exports = {
  createUploadToken, consumeUploadToken, storeFile, getFile, deleteFile, TOKEN_TTL_MS, FILE_TTL_MS,
};
