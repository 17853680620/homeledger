'use strict';
/**
 * 服务端 SVG 图表引擎
 * 全部图表在服务端渲染成内联 SVG：无需前端图表库、无外网依赖、NAS 离线可用
 */
const { esc, relDate } = require('./util');

// Math.max(...arr) 把整个数组铺成实参：元素上万（报表「全部时间」按天渲染）会抛
// Maximum call stack size exceeded，整页 500。按值归约没有这个上限，结果完全一致。
const maxOf = (list, floor = 0) => list.reduce((m, v) => Math.max(m, Number(v) || 0), floor);
const minOf = (list, ceil = 0) => list.reduce((m, v) => Math.min(m, Number(v) || 0), ceil);

// 颜色一律走 CSS 变量，图表才能跟着深浅主题走：
// 写死十六进制的话，深色主题下环形图中心的数字（--chart-text-strong）几乎看不见。
// ⚠️ 变量只能出现在 style 里 —— SVG 的 fill/stroke **属性**不认 var()，所以下面所有颜色都写成 style。
const C = {
  grid: 'var(--chart-grid)',
  axis: 'var(--chart-axis)',
  text: 'var(--chart-text)',
  textStrong: 'var(--chart-text-strong)',
  // 收支语义色与 app.css 的 --income / --expense / --primary 同源（原来图表用 #52c41a、列表金额用 #16a34a，
  // 同一页上的「收入」是两种绿）
  income: 'var(--income)',
  expense: 'var(--expense)',
  primary: 'var(--primary)',
  warn: 'var(--warn)',
};

function nf(n, d = 2) {
  return Number(n || 0).toLocaleString('zh-CN', { minimumFractionDigits: d, maximumFractionDigits: d });
}

/** 取一个好看的 Y 轴上界 */
function niceMax(v) {
  if (v <= 0) return 100;
  const exp = Math.floor(Math.log10(v));
  const base = Math.pow(10, exp);
  const m = v / base;
  const step = m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10;
  return step * base;
}

/**
 * Y 轴刻度标签保留几位小数：按「一格代表多少」定，够用就 0 位。
 * 原来一律取整 —— 数据全在 1 元以内时 5 条刻度会印成「1 / 0 / 0 / 0 / 0」，
 * 网格线明明画在 0.5 / 0.375 上，标签却说 0，图和数对不上。
 */
function tickDecimals(step) {
  if (!Number.isFinite(step) || step <= 0) return 0;
  if (Number.isInteger(step)) return 0;
  return Math.abs(step * 10 - Math.round(step * 10)) < 1e-9 ? 1 : 2;
}

/**
 * 渐变 id 必须在整个页面内唯一：同一页有两张折线图时都用 lg0 的话，
 * 第二张的填充会取到第一张的定义（净资产图会变成支出的红色）
 */
let gradientSeq = 0;
const nextGradientId = () => `hl-lg${++gradientSeq}`;

/* ------------------------------ 柱状图（收支趋势） ----------------------------- */

/**
 * @param {object} o
 * @param {string[]} o.labels   横轴标签
 * @param {Array<{name:string,color:string,data:number[],dashed?:boolean}>} o.series 数据（单位为元）
 * @param {boolean} [o.compact] 窄屏版：viewBox 收窄、字号加大、标签太密时隔一个显示一个。
 *   宽屏 SVG 在 330px 的框里会被缩到 0.46 倍，坐标轴字根本看不清；页面上两版按媒体查询二选一。
 */
function barChart({ labels = [], series = [], height = 240, showLegend = true, valueUnit = '', compact = false } = {}) {
  const W = compact ? 360 : 720;
  const H = compact ? Math.min(height, 190) : height;
  const padL = compact ? 54 : 52, padR = compact ? 8 : 16;
  const padT = showLegend ? (compact ? 30 : 34) : 16, padB = compact ? 26 : 30;
  const fs = compact ? 12 : 11;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const allVals = series.flatMap((s) => s.data.map((v) => Math.abs(Number(v) || 0)));
  const max = niceMax(maxOf(allVals, 0));
  const n = Math.max(labels.length, 1);
  const groupW = innerW / n;
  const barW = Math.min(compact ? 12 : 18, (groupW * 0.62) / Math.max(series.length, 1));
  const gap = compact ? 3 : 4;
  const labelStep = compact && n > 7 ? 2 : 1;

  // role="img" 没有可访问名称时读屏只会念「图片」：用系列名与数据点范围拼一句摘要
  const ariaLabel = `${series.map((x) => x.name).join('、') || '图表'}：${labels.length} 个数据点`
    + (labels.length ? `（${labels[0]} 至 ${labels[labels.length - 1]}）` : '');
  let s = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${esc(ariaLabel)}" style="display:block">`;
  // 网格线 + Y 轴刻度（标签小数位按「一格代表多少」定，见 tickDecimals）
  const tickDec = tickDecimals(max / 4);
  for (let i = 0; i <= 4; i++) {
    const y = padT + (innerH * i) / 4;
    const val = max - (max * i) / 4;
    s += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" style="stroke:${C.grid}" stroke-width="1"/>`;
    s += `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" font-size="${fs}" style="fill:${C.axis}" text-anchor="end">${nf(val, tickDec)}</text>`;
  }
  // 柱子
  labels.forEach((lab, i) => {
    const cx = padL + groupW * i + groupW / 2;
    const totalW = series.length * barW + (series.length - 1) * gap;
    let x0 = cx - totalW / 2;
    series.forEach((se) => {
      const v = Math.abs(Number(se.data[i]) || 0);
      const h = max > 0 ? (v / max) * innerH : 0;
      const y = padT + innerH - h;
      if (h > 0.5) {
        s += `<rect x="${x0.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="3" style="fill:${esc(se.color)}"><title>${esc(se.name)} ${esc(lab)}：${nf(v)}${esc(valueUnit)}</title></rect>`;
      } else {
        s += `<rect x="${x0.toFixed(1)}" y="${(padT + innerH - 1.5).toFixed(1)}" width="${barW.toFixed(1)}" height="1.5" rx="0.75" style="fill:${esc(se.color)}" opacity="0.25"/>`;
      }
      x0 += barW + gap;
    });
    if (i % labelStep === 0) {
      s += `<text x="${cx.toFixed(1)}" y="${H - 10}" font-size="${fs}" style="fill:${C.axis}" text-anchor="middle">${esc(lab)}</text>`;
    }
  });
  // 图例
  if (showLegend) {
    let lx = padL;
    series.forEach((se) => {
      s += `<rect x="${lx}" y="10" width="10" height="10" rx="2" style="fill:${esc(se.color)}"/>`;
      s += `<text x="${lx + 15}" y="19" font-size="12" style="fill:${C.text}">${esc(se.name)}</text>`;
      lx += 15 + se.name.length * 12 + (compact ? 14 : 22);
    });
  }
  s += `</svg>`;
  return s;
}

/* ------------------------------ 折线图（余额/走势） ---------------------------- */

/**
 * @param {boolean} [o.compact] 窄屏版：与 barChart 同理，viewBox 收窄、字号加大
 */
function lineChart({ labels = [], series = [], height = 220, fill = true, valueUnit = '', compact = false } = {}) {
  const W = compact ? 360 : 720;
  const H = compact ? Math.min(height, 190) : height;
  const padL = 58, padR = compact ? 8 : 16, padT = compact ? 28 : 32, padB = compact ? 26 : 30;
  const fs = compact ? 12 : 11;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const allVals = series.flatMap((s) => s.data.map((v) => Number(v) || 0));
  const rawMax = maxOf(allVals, 0);
  const rawMin = minOf(allVals, 0);
  const max = niceMax(rawMax);
  const min = rawMin < 0 ? -niceMax(Math.abs(rawMin)) : 0;
  const span = max - min || 1;
  const n = labels.length;
  // 圆点 + <title> 是给鼠标悬停看具体数值的：点太多时（一年以上）横轴每个点不到 1px，730 个圆点会糊成
  // 一条粗线、<title> 也读不出是哪天。只按步长抽样保留圆点与悬停提示；折线本身仍画全部数据点，走势不变。
  const MAX_DOTS = 90;
  const dotStep = n > MAX_DOTS ? Math.ceil(n / MAX_DOTS) : 1;
  const xAt = (i) => padL + (n === 1 ? innerW / 2 : (innerW * i) / (n - 1));
  const yAt = (v) => padT + innerH - ((Number(v || 0) - min) / span) * innerH;

  // 同 barChart：读屏需要可访问名称
  const ariaLabel = `${series.map((x) => x.name).join('、') || '图表'}：${labels.length} 个数据点`
    + (labels.length ? `（${labels[0]} 至 ${labels[labels.length - 1]}）` : '');
  let s = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${esc(ariaLabel)}" style="display:block">`;
  const gradientIds = series.map(nextGradientId);
  s += `<defs>`;
  series.forEach((se, si) => {
    s += `<linearGradient id="${gradientIds[si]}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" style="stop-color:${esc(se.color)};stop-opacity:.28"/>
      <stop offset="100%" style="stop-color:${esc(se.color)};stop-opacity:.02"/></linearGradient>`;
  });
  s += `</defs>`;
  const tickDec = tickDecimals(span / 4);
  for (let i = 0; i <= 4; i++) {
    const y = padT + (innerH * i) / 4;
    const val = max - (span * i) / 4;
    s += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" style="stroke:${C.grid}"/>`;
    s += `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" font-size="${fs}" style="fill:${C.axis}" text-anchor="end">${nf(val, tickDec)}</text>`;
  }
  series.forEach((se, si) => {
    const pts = se.data.map((v, i) => [xAt(i), yAt(v)]);
    if (!pts.length) return;
    const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
    if (fill) {
      s += `<path d="${d} L${pts[pts.length - 1][0].toFixed(1)},${(padT + innerH).toFixed(1)} L${pts[0][0].toFixed(1)},${(padT + innerH).toFixed(1)} Z" fill="url(#${gradientIds[si]})"/>`;
    }
    s += `<path d="${d}" fill="none" style="stroke:${esc(se.color)}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    pts.forEach((p, i) => {
      if (i % dotStep !== 0 && i !== n - 1) return;
      // 数据点的白底要跟着主题走：写死 #fff 的话深色主题下会是一个刺眼的白点
      s += `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="2.8" style="fill:var(--card);stroke:${esc(se.color)}" stroke-width="2"><title>${esc(se.name)} ${esc(labels[i])}：${nf(se.data[i])}${esc(valueUnit)}</title></circle>`;
    });
  });
  // 横轴标签按可用宽度算步长：原来写死「隔一个画一个」，区间超过约 45 天就必然重叠
  // （366 个「12-28」挤在 646px 里：间距 1.8px、字宽 30px）。标签宽度按字符数估（月标签 7 字、日标签 5 字）。
  const labelPx = Math.max(34, (labels[0] || '').length * (compact ? 6.6 : 6.1) + 8);
  const maxLabels = Math.max(2, Math.floor(innerW / labelPx));
  const labelStep = Math.max(1, Math.ceil(n / maxLabels));
  labels.forEach((lab, i) => {
    const last = i === n - 1;
    // 末尾那个日期离前一个太近就只留末尾，否则两个日期会叠在一起
    if (i % labelStep !== 0 && !(last && (n - 1) % labelStep >= Math.ceil(labelStep / 2))) return;
    s += `<text x="${xAt(i).toFixed(1)}" y="${H - 10}" font-size="${fs}" style="fill:${C.axis}" text-anchor="middle">${esc(lab)}</text>`;
  });
  let lx = padL;
  series.forEach((se) => {
    s += `<line x1="${lx}" y1="14" x2="${lx + 14}" y2="14" style="stroke:${esc(se.color)}" stroke-width="2.5" stroke-linecap="round"/>`;
    s += `<text x="${lx + 19}" y="18" font-size="12" style="fill:${C.text}">${esc(se.name)}</text>`;
    lx += 19 + se.name.length * 12 + (compact ? 14 : 20);
  });
  s += `</svg>`;
  return s;
}

/* ------------------------------ 环形图（分类占比） ---------------------------- */

function donutChart(items = [], { size = 200, thickness = 26, centerTitle = '', centerValue = '', valueUnit = '' } = {}) {
  const total = items.reduce((a, b) => a + Math.abs(Number(b.value) || 0), 0);
  const r = size / 2 - thickness / 2 - 2;
  const cx = size / 2, cy = size / 2;
  const circ = 2 * Math.PI * r;
  let offset = 0;
  // 同上：读屏需要可访问名称
  const ariaLabel = `${centerTitle || '占比'}：${items.length} 项`
    + (items.length ? `（${items.slice(0, 3).map((x) => x.name).join('、')}${items.length > 3 ? ' 等' : ''}）` : '');
  let s = `<svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" role="img" aria-label="${esc(ariaLabel)}" style="display:block">`;
  if (total <= 0) {
    s += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" style="stroke:${C.grid}" stroke-width="${thickness}"/>`;
  } else {
    items.forEach((it) => {
      const v = Math.abs(Number(it.value) || 0);
      if (v <= 0) return;
      const len = (v / total) * circ;
      // 段与段之间留 2px 的缝；占比很小的段（len < 2）原来会算出**负的** dasharray ——
      // SVG 遇到非法值会把整个属性忽略掉，那一段就画成整圈，把其它分类全盖住。
      // 缝按段长的四分之一封顶；不足 0.3px 的段不画（数值在图例与悬停提示里仍然看得到）。
      const gap = Math.min(2, len * 0.25);
      const dash = Math.max(len - gap, 0);
      const start = offset;
      offset += len;
      if (dash < 0.3) return;
      s += `<circle class="cat-seg" cx="${cx}" cy="${cy}" r="${r}" fill="none" style="stroke:${esc(it.color)}"
        stroke-width="${thickness}" stroke-dasharray="${dash.toFixed(2)} ${(circ - dash).toFixed(2)}"
        stroke-dashoffset="${(-start).toFixed(2)}" transform="rotate(-90 ${cx} ${cy})" stroke-linecap="butt">
        <title>${esc(it.name)}：${nf(v)}${esc(valueUnit)}（${((v / total) * 100).toFixed(1)}%）</title></circle>`;
    });
  }
  if (centerValue) {
    s += `<text x="${cx}" y="${cy - 2}" font-size="16" font-weight="700" style="fill:${C.textStrong}" text-anchor="middle">${esc(centerValue)}</text>`;
  }
  if (centerTitle) {
    s += `<text x="${cx}" y="${cy + 16}" font-size="11" style="fill:${C.axis}" text-anchor="middle">${esc(centerTitle)}</text>`;
  }
  s += `</svg>`;
  return s;
}

/** 环形图配套图例列表（HTML） */
function donutLegend(items = [], total = null, valueUnit = '') {
  const sum = total === null ? items.reduce((a, b) => a + Math.abs(Number(b.value) || 0), 0) : total;
  return items
    .map((it) => {
      const v = Math.abs(Number(it.value) || 0);
      const p = sum ? ((v / sum) * 100).toFixed(1) : '0.0';
      return `<div class="legend-row">
        <span class="legend-dot" style="background:${esc(it.color)}"></span>
        <span class="legend-name">${esc(it.name)}</span>
        <span class="legend-bar"><i style="width:${p}%;background:${esc(it.color)}"></i></span>
        <span class="legend-pct">${p}%</span>
        <span class="legend-val">${nf(v)}${esc(valueUnit)}</span>
      </div>`;
    })
    .join('');
}

/* ----------------------------- 水平条形排行（TOP N） ---------------------------- */

function rankBars(items = [], { valueUnit = '', max: maxOverride = null } = {}) {
  const max = maxOverride !== null ? maxOverride : maxOf(items.map((i) => Math.abs(Number(i.value) || 0)), 1);
  return items
    .map(
      (it, idx) => `<div class="rank-row">
      <span class="rank-idx">${idx + 1}</span>
      <span class="rank-name" title="${esc(it.name)}">${esc(it.name)}</span>
      <span class="rank-track"><i style="width:${Math.max((Math.abs(it.value) / max) * 100, 1.5).toFixed(1)}%;background:${esc(it.color || C.primary)}"></i></span>
      <span class="rank-val">${nf(it.value)}${esc(valueUnit)}</span>
    </div>`
    )
    .join('');
}

/* ------------------------------ 日历热力图（记账日历） ---------------------------- */

/**
 * 支出色阶（返回不透明度）：HTML 日历格与 SVG 热力图必须共用同一条，
 * 否则同一份数据在同一个页面上会呈现两种深浅。颜色统一走 CSS 变量 --expense，不写死 rgba。
 * @param {number} intensity 0–1（当天支出 ÷ 本月最大日支出）
 */
function heatAlpha(intensity) {
  const i = Math.min(Math.max(Number(intensity) || 0, 0), 1);
  // 上限 14%（原来 22%）：浅色主题下最深那格上的金额文字对比度不到 4.5:1，颜色深浅本身还是「花了多少」的线索
  return Number((0.06 + i * 0.08).toFixed(3));
}

/** HTML 元素用的同一条色阶：color-mix 混 --expense（app.css 已全面使用 color-mix） */
function heatBackground(intensity) {
  return `color-mix(in srgb, var(--expense) ${(heatAlpha(intensity) * 100).toFixed(1)}%, transparent)`;
}

/**
 * @param {object} o
 * @param {string} o.month  YYYY-MM
 * @param {Array<{date:string,income:number,expense:number,count:number}>} o.days
 * @param {boolean} [o.compact] 窄屏版：格子收窄到 48（7 列正好铺满 336px 的卡片内宽，缩放比 1:1）、
 *   字号加大、金额只出整数且不画收入行。宽屏版 viewBox 是 518 宽，在 336px 的框里会被缩到 0.65 倍，
 *   日期与金额文字只剩 7–8px；页面上两版按媒体查询二选一（.chart-wide / .chart-narrow），
 *   与 barChart / lineChart 同一套机制。
 */
function calendarHeatmap({ month, days = [], today = '', compact = false } = {}) {
  const { firstWeekday, daysInMonth, fmtAmount } = require('./util');
  const total = daysInMonth(month);
  const startWd = firstWeekday(month);
  const maxExpense = maxOf(days.map((d) => d.expense || 0), 1);
  const map = new Map(days.map((d) => [d.date, d]));
  const cell = compact ? 48 : 74, gapY = compact ? 4 : 6;
  const cols = 7, rows = Math.ceil((startWd + total) / 7);
  const W = cols * cell;
  const rowH = compact ? cell * 0.8 : cell * 0.86;
  const top = compact ? 18 : 22;
  const H = rows * (rowH + gapY) + (compact ? 20 : 26);
  const fsDay = compact ? 13 : 12;
  const fsAmt = compact ? 11 : 10.5;
  const padX = compact ? 2 : 3;
  const textX = compact ? 7 : 9;

  // 同上：读屏需要可访问名称
  const ariaLabel = `${month} 的每日支出热力图：${days.length} 天有记录`;
  let s = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${esc(ariaLabel)}" style="display:block">`;
  ['日', '一', '二', '三', '四', '五', '六'].forEach((wd, i) => {
    s += `<text x="${i * cell + cell / 2}" y="12" font-size="12" style="fill:${C.axis}" text-anchor="middle">${wd}</text>`;
  });
  for (let i = 0; i < startWd + total; i++) {
    const col = i % 7, row = Math.floor(i / 7);
    const dayNum = i - startWd + 1;
    const x = col * cell + padX;
    const y0 = top + row * (rowH + gapY);
    const w = cell - padX * 2, h = rowH;
    if (dayNum < 1 || dayNum > total) continue;
    const dateStr = `${month}-${String(dayNum).padStart(2, '0')}`;
    const d = map.get(dateStr) || { expense: 0, income: 0, count: 0 };
    const intensity = Math.min((d.expense || 0) / maxExpense, 1);
    // 有支出的格子走 --expense + 不透明度（与 HTML 日历格同一条色阶），没支出的保持卡片底色
    const fillCss = d.expense > 0
      ? `fill:var(--expense);fill-opacity:${heatAlpha(intensity)}`
      : 'fill:var(--card-2)';
    const isToday = dateStr === today;
    s += `<rect x="${x}" y="${y0}" width="${w}" height="${h}" rx="8" style="${fillCss};stroke:${isToday ? C.primary : C.grid}" stroke-width="${isToday ? 1.6 : 1}"/>`;
    s += `<text x="${x + textX}" y="${y0 + (compact ? 16 : 17)}" font-size="${fsDay}" font-weight="600" style="fill:${isToday ? C.primary : C.text}">${dayNum}</text>`;
    if (d.count > 0) {
      // 窄屏格子放不下带小数的金额（与 HTML 日历格的 cal-short 同一口径），收入行也不画：完整值在 title 与当天明细里
      // 只在当天真有支出时才画支出行：只有收入 / 转账的日子原来会印出「-0.00」，看着像记了一笔 0 元支出
      if (d.expense > 0) {
        const amtText = compact ? `-${fmtAmount(d.expense, 0)}` : `-${fmtAmount(d.expense, d.expense >= 100000 ? 0 : 2)}`;
        s += `<text x="${x + textX}" y="${(y0 + h - (compact ? 8 : 18)).toFixed(1)}" font-size="${fsAmt}" style="fill:${C.expense}" font-weight="600">${amtText}</text>`;
      }
      // 收入行与支出行同一套小数口径（≥1000 元不带小数）：原来收入永远两位小数，发工资那天
      // 「+18,500.00」在格子里放不下会被截成「+18,500…」，而同一格的支出已经是不带小数的
      if (!compact && d.income > 0) s += `<text x="${x + textX}" y="${(y0 + h - 6).toFixed(1)}" font-size="${fsAmt}" style="fill:${C.income}" font-weight="600">+${fmtAmount(d.income, d.income >= 100000 ? 0 : 2)}</text>`;
    }
    s += `<title>${relDate(dateStr)} 支出 ${fmtAmount(d.expense)} 收入 ${fmtAmount(d.income)} 共 ${d.count} 笔</title>`;
  }
  s += `</svg>`;
  return s;
}

/* --------------------------------- 进度条 --------------------------------- */

function progressBar(used, total, { color = C.primary, height = 8, warn = false } = {}) {
  const p = total > 0 ? Math.min((used / total) * 100, 100) : 0;
  const over = used > total;
  const c = over || warn ? C.expense : p > 80 ? C.warn : color;
  return `<div class="progress" style="height:${height}px"><i style="width:${p.toFixed(1)}%;background:${esc(c)}"></i></div>`;
}

module.exports = { barChart, lineChart, donutChart, donutLegend, rankBars, calendarHeatmap, progressBar, niceMax, heatAlpha, heatBackground, COLORS: C };
