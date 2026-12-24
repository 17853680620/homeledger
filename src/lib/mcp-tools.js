'use strict';
/**
 * MCP 端点的工具目录与允许清单解析（纯数据，不碰数据库，静态自检可直接 require）。
 * mcp.js（按清单注册工具）与 admin.js（设置页勾选项 / 保存）都从这里取名单，避免两处各写一份。
 *
 * 允许清单存在站点设置 mcp.tools 里：
 *   · 空串 / 未设置 = 全部允许（默认）
 *   · 逗号分隔的工具名 = 只允许这些；不在 MCP_TOOLS 里的名字一律忽略
 *   · NO_TOOLS = 明确的「全部禁用」，与「未设置 = 全选」区分开
 */

/** 工具目录：name 必须与 mcp.js 里 registerTool 的名字一一对应，label 是给用户看的一句说明 */
const MCP_TOOLS = [
  { name: 'ping', label: '连通性检查（返回当前账本名、用户名和今天日期）' },
  { name: 'record_transaction', label: '记一笔（支出 / 收入 / 转账，支持幂等键）' },
  { name: 'record_transactions', label: '一次记多笔（最多 200 笔，逐笔返回结果）' },
  { name: 'recognize_bill', label: '识别账单文字或截图（先出草稿，确认后入库）' },
  { name: 'import_bill', label: '导入账单文件（先预览，确认后入库）' },
  { name: 'list_recent_transactions', label: '查看最近流水（最近 N 笔）' },
  { name: 'list_transactions', label: '按日期 / 账户 / 分类 / 关键词查流水（可翻页）' },
  { name: 'get_transaction', label: '按 id 查单笔流水' },
  { name: 'update_transaction', label: '改单笔流水（只覆盖传了的字段）' },
  { name: 'delete_transaction', label: '删单笔流水（软删，可在回收站恢复）' },
  { name: 'list_accounts', label: '查看全部账户（类型 / 余额 / 期初余额）' },
  { name: 'create_account', label: '新建账户' },
  { name: 'update_account', label: '改账户（只覆盖传了的字段）' },
  { name: 'archive_account', label: '停用 / 恢复账户' },
  { name: 'list_budgets', label: '查看预算（额度 / 已用 / 剩余）' },
  { name: 'create_budget', label: '新建预算' },
  { name: 'update_budget', label: '改预算（只覆盖传了的字段）' },
  { name: 'delete_budget', label: '删除预算' },
  { name: 'list_recurring', label: '查看周期账单' },
  { name: 'create_recurring', label: '新建周期账单（默认仅提醒）' },
  { name: 'update_recurring', label: '改周期账单（只覆盖传了的字段）' },
  { name: 'delete_recurring', label: '删除周期账单' },
  { name: 'list_subscriptions', label: '查看订阅' },
  { name: 'create_subscription', label: '新建订阅（默认不自动扣费）' },
  { name: 'update_subscription', label: '改订阅（只覆盖传了的字段）' },
  { name: 'delete_subscription', label: '删除订阅' },
  { name: 'list_goals', label: '查看储蓄目标' },
  { name: 'create_goal', label: '新建储蓄目标' },
  { name: 'update_goal', label: '改储蓄目标（只覆盖传了的字段）' },
  { name: 'delete_goal', label: '删除储蓄目标' },
  { name: 'deposit_goal', label: '储蓄目标存入 / 取出' },
  { name: 'list_debts', label: '查看借贷台账' },
  { name: 'settle_debt', label: '收 / 还款核销' },
  { name: 'attach_image', label: '给已有流水挂账单截图' },
  { name: 'list_changes', label: '变更轮询（看游标之后改了哪些流水）' },
  { name: 'list_categories', label: '查看全部分类' },
];

const ALL_TOOL_NAMES = MCP_TOOLS.map((t) => t.name);

/** 「全部禁用」标记：一个工具都没勾时存它（不是合法工具名，解析后得到空清单） */
const NO_TOOLS = 'none';

/**
 * 解析允许清单，返回允许的工具名数组。
 * 空串 / 未设置 → 全部工具；NO_TOOLS → 空数组；其余按逗号切开，只保留 MCP_TOOLS 里存在的名字。
 */
function parseAllowedTools(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return [...ALL_TOOL_NAMES];
  if (s === NO_TOOLS) return [];
  return [...new Set(s.split(',').map((v) => v.trim()).filter((name) => ALL_TOOL_NAMES.includes(name)))];
}

/**
 * 允许清单与工具目录的差异（只读，给设置页提示用）。
 * 白名单是「只允许勾选的」：目录里**新增**的工具不会自动进白名单，清单里**已经下线**的名字会被静默忽略。
 * 两种情况都不报错，线上表现只是「助手比代码少几个工具」——所以要在设置页点名，否则没人对得上。
 * @param {string} raw 站点设置 mcp.tools 的原始值
 * @returns {{isAll: boolean, isNone: boolean, enabled: string[], unknown: string[], disabled: string[]}}
 *   unknown = 清单里有、目录里已没有的名字；disabled = 目录里有、清单没放开的工具
 *   （NO_TOOLS 是有意全禁，不算漂移，disabled 返回空数组）
 */
function describeAllowedTools(raw) {
  const s = String(raw ?? '').trim();
  const isAll = !s;
  const isNone = s === NO_TOOLS;
  const enabled = parseAllowedTools(raw);
  const listed = isAll || isNone ? [] : [...new Set(s.split(',').map((v) => v.trim()).filter(Boolean))];
  return {
    isAll,
    isNone,
    enabled,
    unknown: listed.filter((name) => !ALL_TOOL_NAMES.includes(name)),
    disabled: isAll || isNone ? [] : ALL_TOOL_NAMES.filter((name) => !enabled.includes(name)),
  };
}

module.exports = { MCP_TOOLS, ALL_TOOL_NAMES, NO_TOOLS, parseAllowedTools, describeAllowedTools };
