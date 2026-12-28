'use strict';
/**
 * 把小结数据渲染成三种形态：纯文本（Webhook / 邮件兜底）、邮件 HTML、飞书富文本。
 * 数字全部来自 digest.js；AI 只负责末尾的点评段落——没配模型或调用失败时如实标注，不静默降级。
 */
const ai = require('../ai');
const u = require('../util');
const { FREQ_LABEL } = require('./config');

const SYSTEM_PROMPT = '你是家庭记账助手。根据给定的账单统计，用 2-3 句中文写一段简短小结：'
  + '点出最大的支出项、与上期的变化，再给一个具体可执行的建议。'
  + '不要复述全部数字，不要编造数字，不要用 Markdown 标题、列表或加粗。';

/** 环比：上期是 0 时不能说「+∞%」 */
function delta(cur, prev) {
  if (!prev) return cur ? '新增' : '持平';
  const d = ((cur - prev) / Math.abs(prev)) * 100;
  return `${d >= 0 ? '+' : ''}${d.toFixed(1)}%`;
}

/** 订阅可能是外币：按原币种显示，别按本位币符号折算 */
function subAmount(s, base) {
  const cents = Number(s.amount_cents || 0);
  return s.currency && s.currency !== base ? `${u.fmtAmount(cents)} ${s.currency}` : u.money(cents, base);
}

/** 纯文本正文（飞书与 Webhook 也用它） */
function textLines(data, llm) {
  const base = data.currency;
  const s = data.summary;
  const out = [
    `收入 ${u.money(s.income, base)}｜支出 ${u.money(s.expense, base)}｜结余 ${u.money(s.net, base)}（${s.count} 笔）`,
  ];
  if (data.prev.count) out.push(`较上期：收入 ${delta(s.income, data.prev.income)}，支出 ${delta(s.expense, data.prev.expense)}`);
  // 写明是「当前」：它是发送时刻的余额（含本期之后的收支），不是这一期期末的
  out.push(`当前净资产 ${u.money(data.accounts.net, base)}`);
  if (data.expenseTop.length) {
    out.push('', '支出 Top：');
    data.expenseTop.forEach((c, i) => {
      const share = s.expense ? Math.round((c.total / s.expense) * 100) : 0;
      out.push(`${i + 1}. ${c.icon} ${c.name} ${u.money(c.total, base)}（${share}% · ${c.cnt} 笔）`);
    });
  }
  if (data.incomeTop.length) {
    out.push('', '收入来源：');
    data.incomeTop.forEach((c, i) => {
      const share = s.income ? Math.round((c.total / s.income) * 100) : 0;
      out.push(`${i + 1}. ${c.icon} ${c.name} ${u.money(c.total, base)}（${share}% · ${c.cnt} 笔）`);
    });
  }
  if (data.biggest) {
    const b = data.biggest;
    out.push('', `最大单笔：${b.txn_date} ${b.merchant || b.note || '（无商家）'} ${u.money(b.amount, base)}${b.category ? `（${b.category}）` : ''}`);
  }
  if (data.budgets.length) {
    out.push('', '预算执行：');
    data.budgets.forEach((b) => out.push(`· ${b.name}：${b.income ? '已入' : '已用'} ${u.money(b.used, base)} / ${u.money(b.amount, base)}（${b.pct}%${b.over ? '，已超支' : ''}）`));
  }
  if (data.recurring.length || data.subscriptions.length) {
    out.push('', '近期到期（未来 14 天，含逾期）：');
    const overdue = (d) => (data.today && String(d) < data.today ? '已逾期 ' : '');
    data.recurring.forEach((r) => out.push(`· 周期账单「${r.name}」${overdue(r.next_run_at)}${r.next_run_at}`));
    data.subscriptions.forEach((x) => out.push(`· 订阅「${x.name}${x.plan ? `（${x.plan}）` : ''}」${overdue(x.next_charge_at)}${x.next_charge_at} ${subAmount(x, base)}`));
    const moreText = (Number(data.recurringTotal) || 0) - data.recurring.length + (Number(data.subscriptionsTotal) || 0) - data.subscriptions.length;
    if (moreText > 0) out.push(`· 另有 ${moreText} 项未列出（各只列最近到期的 8 项）`);
  }
  if (data.goals.length) {
    out.push('', '储蓄目标：');
    data.goals.forEach((g) => out.push(`· ${g.icon} ${g.name}：${g.pct}%（${u.money(g.saved, base)} / ${u.money(g.target, base)}）`));
  }
  if (llm && llm.text) out.push('', `小结：${llm.text}`);
  else if (llm && llm.degraded) out.push('', `（AI 小结未生成：${llm.reason}；以上为模板内容）`);
  return out;
}

const H = (t) => u.esc(t);
const cell = (label, value, color) =>
  `<td style="background:#f4f6fb;border-radius:10px;padding:12px;text-align:center">`
  + `<div style="color:#8a9099;font-size:12px">${H(label)}</div>`
  + `<div style="font-size:18px;font-weight:600;color:${color}">${H(value)}</div></td>`;
const section = (title, body) =>
  `<h3 style="font-size:15px;margin:18px 0 8px">${H(title)}</h3>${body}`;
const table = (head, rows) =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:13px">`
  + `<thead><tr style="color:#8a9099;text-align:left">${head.map((h) => `<th style="padding:4px 6px;font-weight:500">${H(h)}</th>`).join('')}</tr></thead>`
  + `<tbody>${rows.map((r) => `<tr style="border-top:1px solid #eef0f4">${r.map((c, i) => `<td style="padding:6px${i ? ';text-align:right' : ''}">${H(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;

/** 邮件 HTML：全内联样式，邮件客户端不加载外部 CSS */
function htmlBody(data, llm) {
  const base = data.currency;
  const s = data.summary;
  const parts = [
    `<h2 style="margin:0 0 4px;font-size:20px">📊 ${H(data.ledger.name)} · ${H(FREQ_LABEL[data.freq])}</h2>`,
    // 周报的 label 本身就是区间（period.js），再拼一遍会印成「2026-01-05 ~ 2026-01-11（2026-01-05 ~ 2026-01-11）」
    `<div style="color:#8a9099;font-size:13px;margin-bottom:16px">${H(data.label)}${data.freq === 'weekly' ? '' : `（${H(data.start)} ~ ${H(data.end)}）`}</div>`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate;border-spacing:8px 0"><tr>`
    + cell('收入', u.money(s.income, base), '#52c41a') + cell('支出', u.money(s.expense, base), '#f5222d')
    + cell('结余', u.money(s.net, base), '#1f2329') + `</tr></table>`,
  ];
  if (data.prev.count) {
    parts.push(`<p style="margin:0 0 6px;font-size:13px;color:#4a4f57">较上期：收入 ${H(delta(s.income, data.prev.income))}，支出 ${H(delta(s.expense, data.prev.expense))}</p>`);
  }
  parts.push(`<p style="margin:0;font-size:13px;color:#4a4f57">当前净资产 ${H(u.money(data.accounts.net, base))} · 共 ${H(s.count)} 笔</p>`);
  if (data.expenseTop.length) {
    parts.push(section('支出 Top', table(['分类', '金额', '占比', '笔数'], data.expenseTop.map((c) => [
      `${c.icon} ${c.name}`, u.money(c.total, base), `${s.expense ? Math.round((c.total / s.expense) * 100) : 0}%`, String(c.cnt),
    ]))));
  }
  if (data.incomeTop.length) {
    parts.push(section('收入来源', table(['分类', '金额', '占比', '笔数'], data.incomeTop.map((c) => [
      `${c.icon} ${c.name}`, u.money(c.total, base), `${s.income ? Math.round((c.total / s.income) * 100) : 0}%`, String(c.cnt),
    ]))));
  }
  if (data.biggest) {
    const b = data.biggest;
    parts.push(`<p style="margin:12px 0 0;font-size:13px">最大单笔：${H(b.txn_date)} ${H(b.merchant || b.note || '（无商家）')} <b>${H(u.money(b.amount, base))}</b>${b.category ? `（${H(b.category)}）` : ''}</p>`);
  }
  if (data.budgets.length) {
    parts.push(section('预算执行', table(['预算', '已用 / 已入', '额度', '进度'], data.budgets.map((b) => [
      b.name, u.money(b.used, base), u.money(b.amount, base), `${b.pct}%${b.over ? '（已超支）' : ''}`,
    ]))));
  }
  if (data.recurring.length || data.subscriptions.length) {
    const overdue = (d) => (data.today && String(d) < data.today ? '已逾期 ' : '');
    const rows = data.recurring.map((r) => [`周期账单 · ${r.name}`, `${overdue(r.next_run_at)}${r.next_run_at}`, ''])
      .concat(data.subscriptions.map((x) => [`订阅 · ${x.name}${x.plan ? `（${x.plan}）` : ''}`, `${overdue(x.next_charge_at)}${x.next_charge_at}`, subAmount(x, base)]));
    const moreHtml = (Number(data.recurringTotal) || 0) - data.recurring.length + (Number(data.subscriptionsTotal) || 0) - data.subscriptions.length;
    if (moreHtml > 0) rows.push(['另有 ' + moreHtml + ' 项未列出（各只列最近到期的 8 项）', '', '']);
    parts.push(section('近期到期（未来 14 天，含逾期）', table(['项目', '日期', '金额'], rows)));
  }
  if (data.goals.length) {
    parts.push(section('储蓄目标', table(['目标', '已存', '目标金额', '进度'], data.goals.map((g) => [
      `${g.icon} ${g.name}`, u.money(g.saved, base), u.money(g.target, base), `${g.pct}%`,
    ]))));
  }
  if (llm && llm.text) {
    parts.push(`<div style="margin-top:18px;padding:12px 14px;background:#f4f6fb;border-radius:10px;font-size:14px;line-height:1.7">`
      + `<b>小结：</b>${H(llm.text)}</div>`);
  } else if (llm && llm.degraded) {
    parts.push(`<p style="margin-top:14px;color:#8a9099;font-size:12px">（AI 小结未生成：${H(llm.reason)}；以上为模板内容）</p>`);
  }
  parts.push(`<p style="margin:18px 0 0;color:#8a9099;font-size:12px">由家账簿自动生成 · 数据只保存在你的 NAS</p>`);
  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;max-width:640px;margin:0 auto;padding:16px;color:#1f2329;background:#fff">${parts.join('')}</div>`;
}

/**
 * @param {object} data buildDigest 的结果
 * @param {{text:string, degraded:boolean, reason:string}} [llm] polish 的结果
 * @returns {{title:string, text:string, html:string, feishuPost:Array}}
 */
function renderDigest(data, llm) {
  const lines = textLines(data, llm);
  return {
    title: `📊 ${data.ledger.name} · ${FREQ_LABEL[data.freq]}（${data.label}）`,
    text: lines.join('\n'),
    html: htmlBody(data, llm),
    // 飞书富文本：一行一段，空行不要（空段落会被飞书丢掉）
    feishuPost: lines.filter((l) => l.trim()).map((l) => [{ tag: 'text', text: l }]),
  };
}

/** 模型输出清洗：去掉 Markdown 记号、压掉空行、限长（不让它把整封邮件写成长文） */
function cleanLlm(s) {
  return String(s || '').replace(/[#*`>]/g, '').replace(/\n{2,}/g, '\n').trim().slice(0, 400);
}

/**
 * 让模型写一段点评。只做文字，不碰数字。
 * @returns {Promise<{text:string, degraded:boolean, reason:string}>} degraded=true 表示没用上模型（原因在 reason）
 */
async function polish(data, cfg) {
  if (!cfg.llm) return { text: '', degraded: false, reason: '' };
  // 用 isAiUsable 而不是 isAiReady：管理员关掉「启用 AI 识别」（不想再把账本数据发到外网）之后，
  // 小结不该继续把区间、收支、分类名、预算 / 订阅 / 目标名 POST 给模型
  if (!ai.isAiUsable()) return { text: '', degraded: true, reason: '未配置或已关闭 AI 模型' };
  const base = data.currency;
  const compact = {
    区间: data.label,
    收入: u.money(data.summary.income, base),
    支出: u.money(data.summary.expense, base),
    结余: u.money(data.summary.net, base),
    笔数: data.summary.count,
    上期收入: u.money(data.prev.income, base),
    上期支出: u.money(data.prev.expense, base),
    支出前几: data.expenseTop.map((c) => `${c.name} ${u.money(c.total, base)}`),
    收入来源: data.incomeTop.map((c) => `${c.name} ${u.money(c.total, base)}`),
    预算: data.budgets.map((b) => `${b.name} 已用 ${b.pct}%`),
    即将到期: data.recurring.map((r) => r.name).concat(data.subscriptions.map((x) => x.name)),
    储蓄目标: data.goals.map((g) => `${g.name} ${g.pct}%`),
  };
  try {
    const out = await ai.callModel([
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(compact) },
    ]);
    const text = cleanLlm(out);
    // 模型返回空内容（本地小模型 / 被截到 0 / content 为 null）：如实标注，不静默少一段点评
    return text ? { text, degraded: false, reason: '' } : { text: '', degraded: true, reason: '模型返回空内容' };
  } catch (e) {
    return { text: '', degraded: true, reason: String((e && e.message) || e).slice(0, 120) };
  }
}

module.exports = { renderDigest, polish, textLines };
