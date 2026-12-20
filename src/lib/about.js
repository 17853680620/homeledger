'use strict';
/**
 * 「关于」页静态数据与反馈配置
 *
 * GITHUB_REPO：功能需求提交跳转的仓库地址。
 *   - 当前已配置；更换仓库时改这里即可（环境变量 HOMELEDGER_GITHUB_REPO 优先）。
 *   - 环境变量留空时回退到这里的内置地址，反馈按钮照常可用；
 *     只有地址非法（如 javascript:）时按钮才置灰，页面其余内容不受影响。
 */
const GITHUB_REPO = 'https://github.com/17853680620/homeledger';

const APP = {
  name: '家账簿 HomeLedger',
  slogan: '为家庭打造的轻量自托管记账系统',
  description:
    '纯后端 SSR 架构，数据 100% 存放在你自己的 NAS / 服务器上。' +
    '支持文字、语音与截图 AI 自动记账，订阅扣费与周期账单管理，预算与储蓄目标，' +
    '账单小结推送到邮箱 / 飞书，开放 API 与 MCP 对接，零原生依赖，单进程即可运行。',
  author: '蘇先生',
  aiNote: '本项目的部分代码与文档由 AI 辅助生成。',
};

/** 功能亮点（关于页卡片） */
const FEATURES = [
  { ico: '🤖', title: 'AI 智能记账', desc: '发一句「午饭 35 元」或一张账单截图，自动识别并入库' },
  { ico: '🎤', title: '语音记账', desc: '按住说话、松开结束，边说边出字；系统语音不可用时自动改为录音上传转写' },
  { ico: '🗣️', title: '本地流式识别', desc: '自建流式识别服务，语音数据不出 NAS；没开时自动退回整段上传转写' },
  { ico: '🔔', title: '通知推送', desc: '周 / 月 / 季 / 年账单小结推到邮箱、飞书群机器人或 Webhook' },
  { ico: '🧾', title: '订阅扣费', desc: '管理软件/网站的每月自动扣费，月均与年化成本一目了然' },
  { ico: '🔁', title: '周期账单', desc: '房租、工资这类固定收支按期自动记账，到期提醒' },
  { ico: '🎯', title: '预算与目标', desc: '分类预算超支预警，储蓄目标进度可视' },
  { ico: '🤝', title: '借贷台账', desc: '人情往来、借入借出，到期自动提醒' },
  { ico: '📥', title: '账单导入', desc: '微信（CSV / Excel）、支付宝账单一键导入并自动分类' },
  { ico: '🔌', title: '开放 API 与 MCP', desc: '令牌鉴权的 REST API + 29 个 MCP 工具，智能体可以直接记账查账' },
];

/**
 * 版本更新日志（倒序）。发布新版本时在数组头部加一条即可，
 * 关于页与未来的「检查更新」都读这里。
 */
const CHANGELOG = [
  {
    version: '1.3.0',
    date: '2026-12-20',
    tag: '当前版本',
    items: [
      '语音「边说边出字」换成自建的流式识别服务（sherpa-onnx）：按住说话时边说边出字，音频不出 NAS，也不再每 2 秒整段重算',
      '流式服务没开或连不上时自动退回原来的「累积上传」，最终文本仍由模型服务转写（本地结果只做兜底）',
      '设置页新增「本地流式识别」开关与地址',
    ],
  },
  {
    version: '1.2.0',
    date: '2026-12-20',
    tag: '',
    items: [
      '语音记账改成微信式的「按住说话」：输入栏左侧切换键盘 / 语音，语音模式下整条是「按住 说话」大按钮；按住录音、松开结束，上滑取消',
      '说话过程中边说边出字（录音期间把已录的整段上传转写，实时刷新），松开后把文字填进输入框、不自动发送',
      '语音自检新增「浏览器录音」探测：浏览器拿不到麦克风时直接给出结论，不再靠猜',
    ],
  },
  {
    version: '1.1.0',
    date: '2026-12-19',
    tag: '',
    items: [
      'MCP 接入：29 个工具（记账、账户、预算、周期账单、订阅、储蓄目标、借贷核销、附件、变更轮询），支持只读令牌与工具白名单',
      '通知推送：周 / 月 / 季 / 年账单小结发到邮箱、飞书群机器人或 Webhook，AI 写两句点评',
      '语音记账：点麦克风说一句就记；依次试浏览器 Web Speech、App 里的系统语音识别，都不可用时录音上传转写',
      'AI 记账入口合并：/ai 页与悬浮小机器人是同一个对话面板（文字 / 语音 / 截图 / 拍照）',
      '回收站：软删的流水可以恢复；微信账单 xlsx 直接导入',
      '账户类型扩到 15 种（消费信贷 / 月付等），分类 239 个',
      'iPhone「添加到主屏幕」全屏运行（PWA）',
      '可靠性与安全：写操作幂等键、批量写入进事务、导入与周期账单上限、变更轮询补盲区、xlsx 解压上限、开放 API 鉴权后才解析请求体',
    ],
  },
  {
    version: '1.0.0',
    date: '2026-09-25',
    tag: '首发版本',
    items: [
      '首个公开发布版本：核心记账、预算与储蓄目标、借贷台账、账单导入',
      '订阅扣费管理：周期扣费自动生成流水，月均/年化成本统计与到期提醒',
      'AI 记账助手：站内文字/截图自动记账，规则引擎兜底，模型可自由切换',
      '开放 API：令牌鉴权 REST 接口，支持小龙虾 / 脚本 / 自动化接入',
      '顶栏用户菜单：头像上传与用户名修改，审计日志中文化',
      '「关于」页：产品介绍、功能亮点、版本日志、隐私声明一站呈现',
      '飞牛 fnOS fpk 应用包，桌面内嵌运行',
    ],
  },
];

/** 技术栈（关于页展示） */
const TECH = [
  { name: 'Node.js ≥ 22.13', desc: '零原生依赖，纯 JS 单进程' },
  { name: 'SQLite', desc: 'node:sqlite 内置驱动，数据自持' },
  { name: 'EJS SSR', desc: '服务端渲染，低带宽也流畅' },
  { name: '飞牛 fnOS', desc: 'fpk 应用包，桌面内嵌运行' },
];

/**
 * 仓库地址：环境变量 HOMELEDGER_GITHUB_REPO 优先，其次下方 GITHUB_REPO。
 * 运行时读取，便于测试与不同环境覆盖。
 */
function repoUrl() {
  const repo = String(process.env.HOMELEDGER_GITHUB_REPO || GITHUB_REPO || '').trim();
  return repo.replace(/\/+$/, '');
}

/** GitHub Issues 入口（仓库地址为空或不符合 https://github.com/<owner>/<repo> 格式时返回 null，由页面降级展示） */
function issuesUrl() {
  const repo = repoUrl();
  if (!repo || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(repo)) return null;
  return repo + '/issues';
}

module.exports = { APP, FEATURES, CHANGELOG, TECH, GITHUB_REPO, repoUrl, issuesUrl };
