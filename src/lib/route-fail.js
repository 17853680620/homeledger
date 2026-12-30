'use strict';
/**
 * 表单写路由的失败出口：记一行带上下文的日志 + 给用户一句能看懂的话。
 *
 * 原来这些 catch 只 `res.flash('error', e.message)`：
 *   · 服务端零日志 —— 磁盘写满 / 库被锁住时用户看到「操作失败」，而访问日志里只有一串正常的 302；
 *   · 数据库原文（database is locked / database or disk is full）原样回给用户，还会随 flash 写进 sessions 表。
 * 业务校验错误（用户能照着改的，中文）照旧原样给；数据库 / 系统错误只给通用文案，原文进日志。
 */
const u = require('./util');
const { fieldOf } = require('./errors');

/**
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {string} tag 动作名（进日志，例：'创建预算'）
 * @param {unknown} e 捕获到的错误
 * @param {string} [fallback] 数据库 / 系统错误时给用户的通用文案
 */
/**
 * 只记日志、不写 flash：给「校验失败后原地重渲染」用 —— flash 是给下一次请求看的，
 * 重渲染时写了不会显示在这一页，还会留到下一页再冒出来一次。
 */
function logRouteFail(req, res, tag, e) {
  console.error(`[route] ${tag} 失败`, req.method, req.path,
    `uid=${req.session?.userId ?? '-'} ledger=${res.locals?.ledger?.id ?? '-'}`,
    e && e.stack ? e.stack : e);
}

function failFlash(req, res, tag, e, fallback = '操作失败，请稍后重试') {
  logRouteFail(req, res, tag, e);
  // 把「出错的表单字段名」一起带进 flash：跳转后的页面据此把那个输入框标给读屏（见 app.js 的 initAriaInvalid）
  res.flash('error', u.userMessage(e, fallback), fieldOf(e));
}

/**
 * 系统 / 编程错误统一出口：记日志 + 回 500 通用文案（不回填表单 —— 那不是用户能改的问题，
 * 让他对着表单反复重试同一个坏请求没有意义）。业务校验错误返回 false，交给调用方按 400 回填。
 * @returns {boolean} true = 已经响应（调用方直接 return）
 */
function failSystem(req, res, tag, e) {
  if (!u.isSystemError(e)) return false;
  logRouteFail(req, res, tag, e);
  if (res.headersSent) return true;
  res.status(500).render('error', { title: '出错了', message: '服务器内部错误，请稍后重试' });
  return true;
}

module.exports = { failFlash, logRouteFail, failSystem };
