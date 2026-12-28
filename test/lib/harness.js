'use strict';
/**
 * 回归套件共用的小工具：带会话的 HTTP 客户端 + 只读打开服务端数据库。
 *
 * 约定：
 *   · 服务实例由 run-all.js 启动（127.0.0.1:8099，独立数据目录）
 *   · 管理员口令从 HL_TEST_ADMIN_PASSWORD 读取，源码里不写口令字面量
 *   · 数据目录从 DATA_DIR 读取，用于核对落库结果与磁盘文件
 *   · 测试请求只会打到上面这个固定的本地实例，且只接受站内相对路径
 *   · 写服务端库只允许这三处（都是构造「HTTP 接口已经拒绝 / 没法用 HTTP 造」的状态），其余一律走 HTTP：
 *       1. 本文件的 forceSetting()：改一条站点设置
 *       2. verify-core.js / verify-guards.js 的 require('../src/db').run(...)：把周期规则的执行日改到过去，构造积压场景
 *       3. verify-core.js 直接调 txnLib.createTransaction(s)：绕开 HTTP 验业务层的单笔 / 批量写入
 *       4. verify-guards.js 进程内调 scheduler.runDailyAsync()：验调度互斥（同一轮里并发再触发一次）
 *     （另：verify-ai-image / verify-model-list / verify-subscriptions 也 require('../src/db')，
 *      但写的是它们自己的独立库，不碰服务端实例这份）
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const BASE = process.env.HL_TEST_BASE || 'http://127.0.0.1:8099';
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : null;

/** 测试请求的目标：只允许指向固定测试实例的相对路径，不接受任何完整 URL 或协议相对地址 */
function localTestUrl(urlPath) {
  const p = String(urlPath || '');
  if (!p.startsWith('/') || p.startsWith('//')) throw new Error(`测试请求只接受站内相对路径：${p}`);
  return new URL(p, BASE);
}

function requireAdminPassword() {
  const pw = process.env.HL_TEST_ADMIN_PASSWORD;
  if (!pw) {
    console.error('缺少 HL_TEST_ADMIN_PASSWORD：请用 `node test/run-all.js` 运行，或先设置该环境变量');
    process.exit(1);
  }
  return pw;
}

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}${detail ? '  — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}  — ${detail}`); }
  return !!ok;
}
function summary(title) {
  console.log(`\n=== ${title}：${pass} 通过 / ${fail} 失败 ===`);
  return fail ? 1 : 0;
}

const csrfOf = (html) => (html.match(/name="_csrf"\s+value="([^"]+)"/) || [])[1] || '';
const pageCsrfOf = (html) => csrfOf(html) || (html.match(/name="csrf" content="([^"]+)"/) || [])[1] || '';

/** 表单值是数组时按重复键展开（application/x-www-form-urlencoded 的多选语义） */
function encodeForm(form) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(form || {})) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) v.forEach((item) => body.append(k, String(item)));
    else body.append(k, String(v));
  }
  return body.toString();
}

const REDIRECTS = [301, 302, 303, 307, 308];
const cookieHeader = (setCookie) => [].concat(setCookie || []).map((c) => c.split(';')[0]).join('; ');

/**
 * 复用连接的专用 agent：整个回归要发几千个请求，每个请求独立连接会在本机堆出成千上万个
 * TIME_WAIT 套接字（19 个套件还会反复重启服务实例），偶发 ECONNRESET；复用连接把量级压到几十个。
 */
const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 1000 });

/** 单次请求到本地测试实例，不处理重定向 */
/**
 * 单次请求上限：服务端卡死（等锁超 busy_timeout、某个 async 路由永不 resolve）时，套件会一直挂到
 * run-all 的 180 秒超时，报出来只是「TIMEOUT 180000ms」，定位不到是哪个请求。
 * 超时**不重试**：请求可能已经被服务端处理过。
 */
const REQ_TIMEOUT_MS = Number(process.env.HL_TEST_REQ_TIMEOUT_MS || 60000);

function sendOnce(method, urlPath, headers, body, retried = false) {
  return new Promise((resolve, reject) => {
    const req = http.request(localTestUrl(urlPath), { method, headers, agent: keepAliveAgent }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
    });
    req.setTimeout(REQ_TIMEOUT_MS, () => {
      req.destroy(new Error(`请求超时 ${REQ_TIMEOUT_MS}ms：${method} ${urlPath}`));
    });
    req.on('error', (err) => {
      // 复用连接池里的空闲连接时，服务端可能刚好已经把它关掉（keepAliveTimeout 到期，或事件循环被长任务
      // 占住后集中回收 —— 例：数据库持锁用例让服务同步等锁 5 秒）：这次请求服务端没处理过，
      // 重试一次是安全的（req.reusedSocket 为真才重试，且只重试一次）。
      if (!retried && req.reusedSocket && (err.code === 'ECONNRESET' || err.message === 'socket hang up')) {
        sendOnce(method, urlPath, headers, body, true).then(resolve, reject);
        return;
      }
      reject(err);
    });
    if (body) req.write(body);
    req.end();
  });
}

/**
 * 新建一个独立会话的客户端。默认跟随重定向（拿到的是最终页面）；
 * 需要断言 302 / 403 时传 noFollow
 */
function makeClient() {
  let jar = '';
  let csrf = '';
  const client = {
    get cookie() { return jar; },
    get csrf() { return csrf; },
    async req(method, p, { form, json, headers = {}, noFollow = false } = {}) {
      const h = { ...headers };
      if (jar) h.cookie = jar;
      let body = null;
      if (form) { h['content-type'] = 'application/x-www-form-urlencoded'; body = encodeForm(form); }
      else if (json !== undefined) {
        h['content-type'] = 'application/json';
        h.accept = 'application/json';
        if (csrf) h['x-csrf-token'] = csrf;
        body = JSON.stringify(json);
      }
      let res = await sendOnce(method, p, h, body);
      const location = res.headers.location || null;
      const setCookie = cookieHeader(res.headers['set-cookie']);
      if (setCookie) jar = setCookie;
      let redirected = false;
      let hops = 0;
      while (!noFollow && REDIRECTS.includes(res.status) && res.headers.location && hops++ < 5) {
        redirected = true;
        res = await sendOnce('GET', res.headers.location, jar ? { cookie: jar } : {}, null);
        const sc = cookieHeader(res.headers['set-cookie']);
        if (sc) jar = sc;
      }
      const text = res.buf.toString('utf8');
      let jsonBody = null;
      try { jsonBody = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
      // 页面里的 CSRF 令牌整个会话通用：顺手记下来，后续请求就不用再取
      const token = pageCsrfOf(text);
      if (token) csrf = token;
      return { status: res.status, redirected, location, headers: res.headers, buf: res.buf, text, json: jsonBody };
    },
    get(p, o) { return client.req('GET', p, o); },
    /** 带 CSRF 的表单提交 */
    post(p, form, o = {}) { return client.req('POST', p, { ...o, form: { _csrf: csrf, ...form } }); },
    /** 带 CSRF 的 JSON 提交 */
    postJson(p, json, o = {}) { return client.req('POST', p, { ...o, json }); },
    login(username, password) { return client.req('POST', '/login', { form: { _csrf: csrf, username, password } }); },
  };
  return client;
}

/** 只读打开服务端数据库，用来核对落库结果；写库只走文件头「约定」里列出的那几处 */
function openDb() {
  if (!DATA_DIR) throw new Error('缺少 DATA_DIR：请通过 run-all.js 运行');
  return new DatabaseSync(path.join(DATA_DIR, 'homeledger.db'), { readOnly: true });
}

const one = (db, sql, ...params) => db.prepare(sql).get(...params);
const many = (db, sql, ...params) => db.prepare(sql).all(...params);

/**
 * 直接改一条站点设置——本文件里唯一允许写库的入口，只用于构造「HTTP 接口已经拒绝」的状态。
 * 例：已有流水时设置页会拒绝改本位币，但「不传币种按本位币入账」这条内核行为仍然要验。
 */
function forceSetting(key, value) {
  if (!DATA_DIR) throw new Error('缺少 DATA_DIR：请通过 run-all.js 运行');
  const w = new DatabaseSync(path.join(DATA_DIR, 'homeledger.db'));
  try {
    w.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(String(key), String(value));
  } finally { w.close(); }
}

/** 递归列出 uploads 目录下的全部文件 */
function uploadFiles(dir = path.join(DATA_DIR || '.', 'uploads')) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    // .trash 是用户删掉、留待清理的截图（见 lib/attachments.js 的 TRASH_DIR）：不算「在用的截图」，
    // 不跳过的话任何「删除后文件数减 1」的断言都会被回收站里的文件带偏
    if (e.isDirectory() && e.name === '.trash') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...uploadFiles(p));
    else out.push(p);
  }
  return out;
}

/** 本地日期字符串（不用 toISOString：那是 UTC，凌晨会比本地慢一天） */
function localDate(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

module.exports = { BASE, DATA_DIR, requireAdminPassword, check, summary, csrfOf, encodeForm, makeClient, openDb, one, many, forceSetting, uploadFiles, localDate };
