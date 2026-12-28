'use strict';
/**
 * 回归（纯单测，不需要服务）：AI 路由兜底错误的分类
 *
 * 背景：/api/ai/chat、/api/ai/asr、/api/ai/asr/stream 原来一律 400 + e.message，
 * 于是编程错误与网络故障（TypeError、fetch failed、ECONNREFUSED、ENOENT、AbortError）也被报成
 * 「参数错了、别重试」，英文原文直接回给客户端；领域错误（errors.js 的 INVALID / NOT_FOUND）带 code，
 * 又不能因为「有 code」就被当成服务端故障。判据只看错误的 name / code，不看文案。
 */
const { check, summary } = require('./lib/harness');
const { classifyAiError } = require('../src/lib/ai-error');
const { invalid, notFound } = require('../src/lib/errors');

const TITLE = 'AI 路由错误分类';
const SERVER_SIDE = 'AI 服务暂时不可用，请稍后重试';

/* ---------- ① 校验类错误：照旧 400 + 原文案 ---------- */
{
  const r = classifyAiError(new Error('未配置 AI 模型'));
  check('AI 库自己抛的校验错误 → 400 + 原文案，不记日志',
    r.status === 400 && r.error === '未配置 AI 模型' && r.log === null, JSON.stringify(r));
}
{
  const r = classifyAiError(invalid('账户「工资卡」已停用，不能再记账'));
  check('领域错误 INVALID（带 code）不会被当成服务端故障',
    r.status === 400 && r.error.includes('已停用') && r.log === null, JSON.stringify(r));
}
{
  const r = classifyAiError(notFound('账户不存在'));
  check('领域错误 NOT_FOUND（带 code）同上',
    r.status === 400 && r.error === '账户不存在' && r.log === null, JSON.stringify(r));
}

/* ---------- ② SQLite 故障：503 + 通用文案，原文只进日志 ---------- */
{
  const e = Object.assign(new Error('SQLITE_ERROR: no such column: t.foo'), { code: 'ERR_SQLITE_ERROR' });
  const r = classifyAiError(e);
  check('SQLite 故障 → 503 + 通用文案（不回表名 / 列名）',
    r.status === 503 && r.error === '数据库暂时不可用，请稍后重试'
    && !r.error.includes('column') && !!r.log, JSON.stringify(r));
}

/* ---------- ③ 编程错误与系统 / 网络故障：502 + 通用文案 ---------- */
const serverSide = [
  ['TypeError（编程错误）', new TypeError("Cannot read properties of undefined (reading 'items')")],
  ['ReferenceError', new ReferenceError('foo is not defined')],
  ['fetch failed（网络故障）', Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })],
  ['系统错误带 code（ECONNREFUSED）', Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' })],
  ['系统错误带 code（ENOENT）', Object.assign(new Error('no such file or directory'), { code: 'ENOENT' })],
  ['AbortError（上游超时 / 客户端断开）', Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })],
];
for (const [label, e] of serverSide) {
  const r = classifyAiError(e);
  check(`${label} → 502 + 通用文案，英文原文只进日志`,
    r.status === 502 && r.error === SERVER_SIDE && !r.error.includes(e.message) && !!r.log, JSON.stringify(r));
}

/* ---------- ④ 兜底：错误对象为空 / 不是对象也不能抛 ---------- */
{
  const a = classifyAiError(null);
  const b = classifyAiError('字符串错误');
  check('错误为空或不是对象时给 400 + 兜底文案（原来 e.message 会让 catch 自己再抛一次）',
    a.status === 400 && a.error === '处理失败' && b.status === 400 && b.error === '处理失败',
    JSON.stringify([a, b]));
}

process.exit(summary(TITLE));
