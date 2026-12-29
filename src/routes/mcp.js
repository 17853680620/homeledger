'use strict';
/**
 * 开放 API 的 MCP 端点：POST /api/open/mcp（Streamable HTTP，无状态）。
 * 挂在 openapi.js 的令牌鉴权与限流之后，只认 Bearer 令牌、不认 Cookie；每个请求独立处理，不依赖 session id。
 * 工具只读或只增，复用 openapi.js 抽出的三个函数，不另起一套记账逻辑。
 * 三个共用函数由 openapi.js 以工厂参数注入（它挂载本路由时自身还没加载完，反向 require 只会拿到空对象）。
 * 站点设置 mcp.enabled 关着时本端点一律 404；mcp.tools 限定助手能用哪些工具（见 lib/mcp-tools.js）。
 * 工具的定义（annotations / description / inputSchema）只读、不带请求身份，模块加载时构建一次并缓存（TOOL_DEFS）；
 * 每个请求只新建 McpServer 并把 req 注入工具闭包，注册阶段的只读令牌与工具白名单过滤照旧逐请求生效。
 */
const express = require('express');
const { McpServer, createMcpHandler } = require('@modelcontextprotocol/server');
const { toNodeHandler } = require('@modelcontextprotocol/node');
const z = require('zod/v4');
const { get, getSetting, todayStr } = require('../db');
const fd = require('../lib/formdata');
const { parseAllowedTools } = require('../lib/mcp-tools');
const { classifyApiError } = require('../lib/api-error');

const APP_VERSION = require('../../package.json').version;

/** 站点设置 mcp.enabled：只有字符串 'true' 算启用，缺省关闭 */
const isMcpEnabled = () => getSetting('mcp.enabled', 'false') === 'true';

/** 分 → 元：模型看到的金额一律是元 */
const yuan = (cents) => Number(cents || 0) / 100;
/** 金额入参（元）：数字与字符串都收（模型两种都爱传），统一交给内核的解析函数 */
const yuanField = (describe) => z.union([z.string(), z.number()]).describe(describe);
/** 工具结果：数据以 JSON 文本返回给模型 */
const toolResult = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
const toolError = (data) => ({ ...toolResult(data), isError: true });
/** 请求在进 SDK 之前就被拒时回的 JSON-RPC 错误（HTTP 400） */
const rpcReject = (res, message) => res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message } });

/**
 * 工具抛错 → 结构化失败结果：模型能按 code 分支（invalid_request / not_found / idempotency_conflict …），
 * 也能看到 retryable —— 只有限流与 5xx 值得原样重试，参数错误重试多少次都一样。
 */
function failResult(e) {
  // 与 REST 的 sendApiError 共用同一份归类（src/lib/api-error.js）：原来这里自己写了一份简化版，
  // 少了「内部错误」这一档 —— 编程错误 / 系统错误（ENOSPC、EACCES…）在 REST 侧是 500 + 可重试 + 通用文案，
  // 在 MCP 侧却成了 400 + retryable:false + 带服务器路径的原文，模型会当成「参数错了」直接放弃。
  const c = classifyApiError(e);
  return toolError({ ok: false, error: c.message, code: c.code, retryable: c.retryable });
}
// await fn()：账单导入工具要排重活队列（import-flow.js 的 runExclusive），返回的是 Promise；
// 其余工具是同步的，await 一个普通值没有副作用。注册时的处理器本来就是 async。
const runTool = async (fn) => { try { return toolResult(await fn()); } catch (e) { return failResult(e); } };

// 只读工具名单在 TOOL_DEFS 之后从 readOnlyHint 派生（单一来源）

/**
 * 工具定义：名字 → { annotations, description, inputSchema }，都不带请求身份，模块加载时构建一次。
 * 每请求重建 36 套 zod schema 与说明文字是纯浪费；注册时的过滤（只读令牌 / mcp.tools 白名单）
 * 仍在 createLedgerServer 里逐请求做，缓存里的定义只是「有哪些工具、各自长什么样」，绕不过那两道闸。
 */
const TOOL_DEFS = {
  ping: {
    // 工具提示：模型调用前就能看出这个工具是只读还是可能改数据
    annotations: { readOnlyHint: true },
    description: '连通性检查：返回当前账本名、用户名和今天日期，不读写任何数据。',
    inputSchema: z.object({}),
  },
  record_transaction: {
    // 工具提示：模型调用前就能看出这个工具是只读还是可能改数据
    annotations: { readOnlyHint: false, destructiveHint: false },
    description: [
      '记一笔账。金额单位是元（不是分）。日期格式 YYYY-MM-DD，缺省为今天。',
      'type：expense 支出 / income 收入 / transfer 转账（也可传中文）。',
      'category 填分类名（先用 list_categories 查），account 填账户名（先用 list_accounts 查；账户不存在会自动创建），转账必须同时给 account 和 to_account。',
      'currency 缺省为本位币；非本位币必须带 rate（1 外币 = rate 本位币的真实汇率，不能为 1），否则报错。',
      'idempotency_key：网络超时重试时带上同一个键，同一笔只会记一次（重复调用原样返回上次结果，replayed=true）。',
      'auto_create_account=false：账户名不存在就报错，不会自动建账户（不确定账户名时用它）。',
      '金额、日期、账户、分类等不确定时先问用户，不要猜。',
      '成功返回流水 id、解析到的分类、自动创建的账户。',
      '用户发来账单文件（微信 / 支付宝导出的 CSV 等）时：你自己读取并解析这份文件，先把笔数、金额范围和前几笔念给用户核对；',
      '用户确认后逐笔调用本工具录入，每笔都带上 date / amount / category / account。',
      '不要把整份文件内容当参数传进来；同一份账单不要重复录入，不确定是否已录过先用 list_transactions 查。',
    ].join(''),
    inputSchema: z.object({
      type: z.enum(['expense', 'income', 'transfer', '支出', '收入', '转账'], { error: 'type 只支持 expense / income / transfer（或 支出 / 收入 / 转账）' }),
      amount: z.number().positive('金额必须大于 0，单位是元'),
      category: z.string().optional().describe('分类名，可省'),
      account: z.string().optional().describe('账户名；不填会报错（每笔流水都要有账户），不存在的账户会自动创建'),
      to_account: z.string().optional().describe('转入账户名；转账必填'),
      merchant: z.string().optional().describe('商家'),
      note: z.string().optional().describe('备注'),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式必须是 YYYY-MM-DD').optional().describe('日期，缺省为今天'),
      currency: z.string().optional().describe('币种代码，缺省为本位币'),
      rate: z.number().positive('汇率必须是正数').optional().describe('1 外币 = rate 本位币；非本位币必填，不能为 1'),
      idempotency_key: z.string().max(128).optional().describe('幂等键：重试时传同一个值，同一笔只记一次'),
      auto_create_account: z.boolean().default(true).describe('false 时账户名不存在直接报错，不自动建账户'),
    }),
  },
  record_transactions: {
    // 工具提示：模型调用前就能看出这个工具是只读还是可能改数据
    annotations: { readOnlyHint: false, destructiveHint: false },
    description: [
      '一次记多笔（最多 200 笔）：自己解析了账单、或者一次识别出好几笔时用它，比逐笔调 record_transaction 快得多。',
      'items 里每一项的字段与 record_transaction 相同（金额单位是元，日期 YYYY-MM-DD）。',
      '逐笔返回结果：items 是成功的（下标 + 流水 id），errors 是失败的（下标 + 原因），一笔失败不影响其他笔。',
      '整批共用一个 idempotency_key：超时重试时整批回放，不会只补记一半。',
      'auto_create_account=false 时，批里任何一笔的账户名不存在都会让那一笔失败（其余照常）。',
    ].join(''),
    inputSchema: z.object({
      items: z.array(z.object({
        type: z.string().optional().describe('expense / income / transfer（也可传中文），缺省支出'),
        amount: z.number().positive('金额必须大于 0，单位是元'),
        category: z.string().optional(),
        account: z.string().optional(),
        to_account: z.string().optional().describe('转入账户名；转账必填'),
        merchant: z.string().optional(),
        note: z.string().optional(),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式必须是 YYYY-MM-DD').optional(),
        currency: z.string().optional(),
        rate: z.number().positive('汇率必须是正数').optional(),
      })).min(1, '至少一笔').max(200, '一次最多 200 笔'),
      idempotency_key: z.string().max(128).optional().describe('整批共用的幂等键'),
      auto_create_account: z.boolean().default(true).describe('false 时账户名不存在的那一笔失败，不自动建账户'),
    }),
  },
  recognize_bill: {
    // 工具提示：模型调用前就能看出这个工具是只读还是可能改数据
    annotations: { readOnlyHint: false, destructiveHint: false },
    description: [
      '识别账单：把用户口述或粘贴的账单文字（text）和/或账单截图（images）解析成记账草稿。',
      '流程固定两步：① 先用 confirm=false（默认）调用，拿到草稿与 draft_id，把草稿逐笔念给用户核对（type / date / amount / merchant / note / 分类，金额单位是元）；',
      '② 用户明确确认后，带 draft_id 再调用一次并传 confirm=true —— 入库的就是刚才念给用户看的那份内容，不会重新识别，草稿只能用一次（30 分钟内有效）。',
      '不带 draft_id 直接 confirm=true 会被拒绝：用户没确认过的内容不能入库。',
      '草稿里没写付款账户的笔：确认时必须传 default_account（账户名），否则那几笔不会入库，会在 account_unresolved 里点名（可带同一个 draft_id 补上账户重试）。',
      'auto_create_account 缺省 false：确认时不会按账户名新建账户，需要新建请显式传 true。',
      'save_images=true 时草稿阶段也把图片留档（入库时图片本来就会保存）。',
    ].join(''),
    inputSchema: z.object({
      text: z.string().optional().describe('口述或粘贴的账单文字'),
      images: z.array(z.string()).max(6, '最多 6 张图片').optional().describe('账单截图：dataURL 字符串（data:image/...;base64,xxx）'),
      confirm: z.boolean().default(false).describe('false（默认）只返回草稿；用户确认后传 true 才入库'),
      draft_id: z.string().optional().describe('confirm=false 返回的草稿 id：带上它确认，就按那份草稿入库（不重新识别、只能用一次）'),
      default_account: z.string().optional().describe('草稿里没写付款账户的笔落到这个账户（账户名）'),
      auto_create_account: z.boolean().default(false).describe('true = 确认时按账户名新建不存在的账户；缺省不建，解析不到账户的那几笔不入库'),
      save_images: z.boolean().default(false).describe('草稿阶段是否也把图片留档'),
    }),
  },
  import_bill: {
    // 工具提示：模型调用前就能看出这个工具是只读还是可能改数据
    annotations: { readOnlyHint: false, destructiveHint: false },
    description: [
      '导入账单文件（支付宝 / 微信导出的 CSV 或 xlsx，或通用 CSV），两步走，和 recognize_bill 同一个套路。',
      '① confirm=false（默认）：把文件内容作为 dataURL 传进来（file 字段，形如 data:text/csv;base64,xxx），拿到预览——笔数、金额范围、前几笔、没写付款账户的行；',
      '② 把笔数、金额范围和前几笔念给用户核对，确认后带 token 再调一次并传 confirm=true：入库的就是刚才那份预览，不会重新解析（令牌只能用一次、30 分钟内有效）。',
      '不带 token 直接 confirm=true 会被拒绝：用户没核对过的内容不能入库。',
      '「不计收支」的转账 / 提现 / 还款行默认一并导入（账单每一行都要入库），传 include_neutral=false 才跳过；',
      'default_account 填账户名：账单里没写付款账户的行落到它上面，不填这些行就不入库（会在 failed_rows 里带订单号列出来）。',
      '单个文件不超过 20MB、20000 行：超了会被拒绝，请让用户按时间范围拆成几个文件分批导。',
    ].join(''),
    inputSchema: z.object({
      file: z.string().optional().describe('账单文件内容：dataURL（data:text/csv;base64,xxx）'),
      file_name: z.string().optional().describe('文件名（留痕用），如 支付宝账单.csv'),
      confirm: z.boolean().default(false).describe('false（默认）只返回预览；用户确认后带 token 传 true 才入库'),
      token: z.string().optional().describe('confirm=false 返回的预览令牌'),
      include_neutral: z.boolean().default(true).describe('是否导入「不计收支」行（默认 true：账单每一行都要入库）'),
      default_account: z.string().optional().describe('没写付款账户的行落到这个账户（账户名）'),
      auto_create_account: z.boolean().default(true).describe('false 时账单里出现的不认识账户不自动创建'),
    }),
  },
  list_recent_transactions: {
    // 工具提示：模型调用前就能看出这个工具是只读还是可能改数据
    annotations: { readOnlyHint: true },
    description: '查最近 N 笔流水（limit 1–50，默认 10）。返回每笔的 id、type、date、amount（单位：元）、currency、merchant、note、分类、账户。只读。',
    inputSchema: z.object({
      limit: z.number().int().min(1).max(50).default(10).describe('返回笔数，1–50'),
    }),
  },
  list_transactions: {
    // 工具提示：模型调用前就能看出这个工具是只读还是可能改数据
    annotations: { readOnlyHint: true },
    description: [
      '按条件查流水：日期区间（from / to，YYYY-MM-DD）、类型、账户名、分类名、关键词（q），加分页（limit 1–200，page 从 1 开始）。',
      '返回 total / page / pages 与每笔的 id、type、date、amount（单位：元）、currency、merchant、note、分类、账户。只读。',
      '分类或账户名对不上时返回空列表，不会当成「不筛」把全部流水交给你。',
      'type 必须是流水类型 key（expense / income / transfer / lend / borrow / repay_receive / repay_pay / reimburse / refund / fee / interest / invest_buy / invest_sell / adjust，或 支出 / 收入 / 转账 / 借出 / 借入）：写错会直接报错，同样不会当成「不筛」。',
    ].join(''),
    inputSchema: z.object({
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式必须是 YYYY-MM-DD').optional().describe('起始日期（含）'),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式必须是 YYYY-MM-DD').optional().describe('结束日期（含）'),
      type: z.string().optional().describe('expense / income / transfer 等'),
      account: z.string().optional().describe('账户名（转出或转入都算）'),
      category: z.string().optional().describe('分类名或完整路径'),
      q: z.string().optional().describe('备注 / 商家里的关键词'),
      limit: z.number().int().min(1).max(200).default(20).describe('每页笔数'),
      page: z.number().int().min(1).default(1).describe('页码，从 1 开始'),
    }),
  },
  get_transaction: {
    // 工具提示：模型调用前就能看出这个工具是只读还是可能改数据
    annotations: { readOnlyHint: true },
    description: '按 id 取单笔流水的详情（金额单位：元）。只读。',
    inputSchema: z.object({ id: z.number().int().positive('id 必须是正整数') }),
  },
  update_transaction: {
    // 工具提示：模型调用前就能看出这个工具是只读还是可能改数据
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    description: [
      '改单笔流水：只覆盖传了的字段，没传的保持原值，改完返回改后的流水。',
      '要改哪几笔先用 list_transactions 查 id。',
      'account / to_account / category 传的是名字（先用 list_accounts / list_categories 查），不存在就报错，不会自动新建。',
    ].join(''),
    inputSchema: z.object({
      id: z.number().int().positive('id 必须是正整数'),
      type: z.string().optional().describe('expense / income / transfer（不传则保持原类型）'),
      amount: z.number().positive('金额必须大于 0，单位是元').optional(),
      category: z.string().optional().describe('分类名或完整路径'),
      account: z.string().optional().describe('账户名'),
      to_account: z.string().optional().describe('转入账户名（转账用）'),
      merchant: z.string().optional(),
      note: z.string().optional(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式必须是 YYYY-MM-DD').optional(),
      currency: z.string().optional(),
      rate: z.number().positive('汇率必须是正数').optional(),
    }),
  },
  delete_transaction: {
    // 工具提示：模型调用前就能看出这个工具是只读还是可能改数据
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    description: '删单笔流水（软删，可在网页端「回收站」恢复）。删之前先用 list_transactions 确认 id。',
    inputSchema: z.object({ id: z.number().int().positive('id 必须是正整数') }),
  },
  list_accounts: {
    // 工具提示：模型调用前就能看出这个工具是只读还是可能改数据
    annotations: { readOnlyHint: true },
    description: '列出当前账本的账户：名称、类型、图标、余额与期初余额（单位：元）、币种、是否计入净资产。记账前用它确认账户名。只读。默认只返回在用账户；include_archived=true 才会带上已停用的（恢复停用账户要先拿到它的 id，否则 archive_account 的 restore 在开放 API 里根本不可达）。',
    inputSchema: z.object({
      include_archived: z.boolean().optional().describe('带上已停用的账户（恢复停用账户时用）'),
    }),
  },
  create_account: {
    annotations: { readOnlyHint: false, destructiveHint: false },
    description: [
      '新建账户。name 必填；type 用 list_accounts 里看到的类型（cash / debit / credit / consumer_credit / virtual / money_market / ecny / prepaid / investment / social_security / real_asset / receivable / payable / loan / other），缺省 cash。',
      'initial_balance 是期初余额（单位：元，可为负）；credit_limit 是信用卡额度；include_in_net=false 表示不计入净资产（代付卡用）。',
      '成功返回账户详情。账户名重复不会报错——同名账户会并存，建之前先用 list_accounts 确认。',
    ].join(''),
    inputSchema: z.object({
      name: z.string().min(1, '账户名不能为空'),
      type: z.string().optional().describe('账户类型 key，缺省 cash'),
      icon: z.string().optional(),
      currency: z.string().optional().describe('币种代码，缺省 CNY'),
      // 金额字段与其它工具同一口径（字符串或数字都行）：只收字符串的话，模型传数字会被 zod 拒掉
      initial_balance: yuanField('期初余额（元），可为负').optional(),
      credit_limit: yuanField('信用额度（元），信用卡用').optional(),
      bill_day: z.number().int().min(1).max(31).optional(),
      due_day: z.number().int().min(1).max(31).optional(),
      institution: z.string().optional(),
      card_no: z.string().optional().describe('卡号（只留后 4 位）'),
      note: z.string().optional(),
      include_in_net: z.boolean().optional().describe('是否计入净资产，缺省 true'),
    }),
  },
  update_account: {
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    description: [
      '改账户：只覆盖传了的字段，没传的保持原值（与网页端表单不同，这里是 PATCH 语义）。',
      'type / icon / name / credit_limit / bill_day / due_day / include_in_net / note 都能改；',
      '改 initial_balance（期初余额）会重算账面余额——发现余额对不上应该补记漏掉的流水，而不是直接改余额。',
      '账户 id 先用 list_accounts 查。',
    ].join(''),
    inputSchema: z.object({
      id: z.number().int().positive('id 必须是正整数'),
      name: z.string().optional(),
      type: z.string().optional(),
      icon: z.string().optional(),
      currency: z.string().optional(),
      initial_balance: yuanField('期初余额（元），可为负').optional(),
      credit_limit: yuanField('信用额度（元）；传空串表示清掉').optional(),
      bill_day: z.number().int().min(1).max(31).optional(),
      due_day: z.number().int().min(1).max(31).optional(),
      institution: z.string().optional(),
      card_no: z.string().optional(),
      note: z.string().optional(),
      include_in_net: z.boolean().optional(),
    }),
  },
  archive_account: {
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    description: '停用账户（历史记录保留，不再出现在记账下拉里）；传 restore=true 恢复。停用不是删除，流水与余额都还在。',
    inputSchema: z.object({
      id: z.number().int().positive('id 必须是正整数'),
      restore: z.boolean().default(false).describe('true = 恢复已停用的账户'),
    }),
  },
  list_budgets: {
    // 工具提示：模型调用前就能看出这个工具是只读还是可能改数据
    annotations: { readOnlyHint: true },
    description: '列出预算：名称、范围（总预算 / 分类 / 账户）、周期、额度、已用、剩余、预警线与当前区间。金额单位：元。只读。',
    inputSchema: z.object({}),
  },
  create_budget: {
    annotations: { readOnlyHint: false, destructiveHint: false },
    description: [
      '新建预算。scope：overall 总预算 / category 按分类 / account 按账户；选了 category 或 account 就必须给出对应的名字。',
      'period：monthly / yearly / weekly / custom；custom 必须同时给 start_date 和 end_date。',
      'alert_pct 是预警线（1–100，缺省 80）：用到这个比例时提醒。预算只提醒不记账，不会自动改任何流水。',
    ].join(''),
    inputSchema: z.object({
      name: z.string().min(1, '预算名称不能为空'),
      amount: yuanField('额度（元）'),
      scope: z.enum(['overall', 'category', 'account']).default('overall'),
      category: z.string().optional().describe('分类名或完整路径（scope=category 时必填）'),
      account: z.string().optional().describe('账户名（scope=account 时必填）'),
      period: z.enum(['monthly', 'yearly', 'weekly', 'custom']).default('monthly'),
      start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      alert_pct: z.number().int().min(1).max(100).optional(),
    }),
  },
  update_budget: {
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    description: [
      '改预算：只覆盖传了的字段，没传的保持原值（PATCH 语义）。预算 id 先用 list_budgets 查。',
      'scope 改成 category / account 时必须同时给 category / account；period 改成 custom 时必须同时给 start_date 和 end_date。',
      '起止日期必须是真实存在的日期（2026-13-45 这类会被拒）。',
    ].join(''),
    inputSchema: z.object({
      id: z.number().int().positive('id 必须是正整数'),
      name: z.string().optional(),
      amount: yuanField('额度（元）').optional(),
      scope: z.enum(['overall', 'category', 'account']).optional(),
      category: z.string().optional().describe('分类名或完整路径'),
      account: z.string().optional().describe('账户名'),
      period: z.enum(['monthly', 'yearly', 'weekly', 'custom']).optional(),
      start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      alert_pct: z.number().int().min(1).max(100).optional(),
      trigger_type: z.enum(['expense', 'income']).optional().describe('支出型 / 收入型预算'),
      is_active: z.boolean().optional().describe('false = 停用（不再预警）'),
    }),
  },
  delete_budget: {
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    description: '删除预算（只删这条预算规则，已记的流水不受影响）。删之前先用 list_budgets 确认 id。',
    inputSchema: z.object({ id: z.number().int().positive('id 必须是正整数') }),
  },
  list_recurring: {
    annotations: { readOnlyHint: true },
    description: '列出周期账单：名称、频率、每几期、下次执行日、是否自动记账，以及每项明细（类型 / 金额 / 分类 / 账户）。金额单位：元。只读。',
    inputSchema: z.object({}),
  },
  create_recurring: {
    annotations: { readOnlyHint: false, destructiveHint: false },
    description: [
      '新建周期账单（房租、工资、会员这类固定收支）。items 里每一项：type（expense / income / transfer）、amount（元）、category、account，转账还要 to_account；最多 100 项。',
      'frequency：daily / weekly / monthly / yearly；interval_n 是「每几期」（2 = 每两个月）。',
      '只提醒、不自动记账：到期自动记账只能在网页端开启（建错一条会每月自动记错账，智能体撤不回来）。',
    ].join(''),
    inputSchema: z.object({
      name: z.string().min(1, '账单名称不能为空'),
      frequency: z.enum(['daily', 'weekly', 'monthly', 'yearly']).default('monthly'),
      interval_n: z.number().int().min(1).max(365).default(1),
      next_run_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('下次执行日，缺省今天'),
      items: z.array(z.object({
        type: z.enum(['expense', 'income', 'transfer']).default('expense'),
        amount: yuanField('金额（元）'),
        category: z.string().optional(),
        account: z.string().describe('账户名'),
        to_account: z.string().optional().describe('转入账户名；转账必填'),
        note: z.string().optional(),
      })).min(1, '至少一项明细').max(100, '一个周期账单最多 100 项明细'),
    }),
  },
  update_recurring: {
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    description: [
      '改周期账单：只覆盖传了的字段，没传的保持原值（PATCH 语义）。规则 id 先用 list_recurring 查。',
      '传了 items 就整体替换明细（每项的字段与 create_recurring 相同）；不传就保持原明细。',
      'next_run_at 只校验不自动顺延：过去的日期是积压，改它之前先想清楚要不要补记。',
      '自动记账开关不在这里：到期自动记账只能在网页端开启或关闭。',
    ].join(''),
    inputSchema: z.object({
      id: z.number().int().positive('id 必须是正整数'),
      name: z.string().optional(),
      frequency: z.enum(['daily', 'weekly', 'monthly', 'yearly']).optional(),
      interval_n: z.number().int().min(1).max(365).optional().describe('每几期'),
      next_run_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('下次执行日'),
      items: z.array(z.object({
        type: z.enum(['expense', 'income', 'transfer']).default('expense'),
        amount: yuanField('金额（元）'),
        category: z.string().optional(),
        account: z.string().describe('账户名'),
        to_account: z.string().optional().describe('转入账户名；转账必填'),
        note: z.string().optional(),
      })).min(1, '至少一项明细').max(100, '一个周期账单最多 100 项明细').optional(),
    }),
  },
  delete_recurring: {
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    description: '删除周期账单（已按它记出来的流水不受影响）。删之前先用 list_recurring 确认 id。',
    inputSchema: z.object({ id: z.number().int().positive('id 必须是正整数') }),
  },
  list_subscriptions: {
    annotations: { readOnlyHint: true },
    description: '列出订阅：名称、套餐、每期金额与币种、计费周期、下次扣费日、扣费账户、是否自动扣费、折合月成本。金额单位：元。只读。',
    inputSchema: z.object({}),
  },
  create_subscription: {
    annotations: { readOnlyHint: false, destructiveHint: false },
    description: [
      '新建订阅（Netflix、网盘会员这类订阅制消费）。amount 是每期金额（元），cycle：weekly / monthly / quarterly / half_yearly / yearly。',
      '只提醒、不自动扣费：到期自动扣费只能在网页端开启（建错一条会每月自动记错账，智能体撤不回来）。',
      '下次扣费日缺省今天；试用中（status=trial）请给 trial_ends_on。',
    ].join(''),
    inputSchema: z.object({
      name: z.string().min(1, '订阅名称不能为空'),
      amount: yuanField('每期金额（元）'),
      cycle: z.enum(['weekly', 'monthly', 'quarterly', 'half_yearly', 'yearly']).default('monthly'),
      cycle_n: z.number().int().min(1).max(12).default(1).describe('每几期'),
      account: z.string().optional().describe('扣费账户名'),
      category: z.string().optional(),
      plan: z.string().optional().describe('套餐说明'),
      icon: z.string().optional(),
      currency: z.string().optional().describe('币种代码，缺省本位币'),
      next_charge_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      trial_ends_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      status: z.enum(['trial', 'active', 'paused']).default('active'),
      reminder_days: z.number().int().min(0).max(60).optional().describe('提前几天提醒，缺省 3'),
    }),
  },
  update_subscription: {
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    description: [
      '改订阅：只覆盖传了的字段，没传的保持原值（PATCH 语义）。订阅 id 先用 list_subscriptions 查。',
      'status 可以改成 paused / canceled 停掉扣费；自动扣费开关不在这里：到期自动扣费只能在网页端开启或关闭。',
      '不传 next_charge_at 就原样保留（积压的期数不会被推走）；显式传一个过去的日期会按周期顺延到未来 —— 想保留积压就别传这个字段。',
    ].join(''),
    inputSchema: z.object({
      id: z.number().int().positive('id 必须是正整数'),
      name: z.string().optional(),
      amount: yuanField('每期金额（元）').optional(),
      cycle: z.enum(['weekly', 'monthly', 'quarterly', 'half_yearly', 'yearly']).optional(),
      cycle_n: z.number().int().min(1).max(12).optional().describe('每几期'),
      account: z.string().optional().describe('扣费账户名'),
      category: z.string().optional(),
      plan: z.string().optional().describe('套餐说明'),
      icon: z.string().optional(),
      currency: z.string().optional().describe('币种代码'),
      next_charge_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      trial_ends_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      status: z.enum(['trial', 'active', 'paused', 'canceled']).optional(),
      reminder_days: z.number().int().min(0).max(60).optional().describe('提前几天提醒'),
      note: z.string().optional(),
    }),
  },
  delete_subscription: {
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    description: '删除订阅（已扣出来的流水不受影响）。删之前先用 list_subscriptions 确认 id。',
    inputSchema: z.object({ id: z.number().int().positive('id 必须是正整数') }),
  },
  list_goals: {
    // 工具提示：模型调用前就能看出这个工具是只读还是可能改数据
    annotations: { readOnlyHint: true },
    description: '列出储蓄目标：名称、目标金额、已存、还差多少、状态、目标日期。金额单位：元。只读。',
    inputSchema: z.object({}),
  },
  create_goal: {
    annotations: { readOnlyHint: false, destructiveHint: false },
    description: '新建储蓄目标（target_amount 是目标金额，saved_amount 是已经存了多少，缺省 0）。建目标本身不产生流水。',
    inputSchema: z.object({
      name: z.string().min(1, '目标名称不能为空'),
      target_amount: yuanField('目标金额（元）'),
      saved_amount: yuanField('已存金额（元），缺省 0').optional(),
      target_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式必须是 YYYY-MM-DD').optional(),
      account: z.string().optional().describe('关联账户名（生成流水时用）'),
      icon: z.string().optional(),
      note: z.string().optional(),
    }),
  },
  update_goal: {
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    description: [
      '改储蓄目标：只覆盖传了的字段，没传的保持原值（PATCH 语义）。目标 id 先用 list_goals 查。',
      '已存金额不能在这里改：存入 / 取出用 deposit_goal。',
    ].join(''),
    inputSchema: z.object({
      id: z.number().int().positive('id 必须是正整数'),
      name: z.string().optional(),
      target_amount: yuanField('目标金额（元）').optional(),
      target_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式必须是 YYYY-MM-DD').optional(),
      account: z.string().optional().describe('关联账户名'),
      icon: z.string().optional(),
      note: z.string().optional(),
    }),
  },
  delete_goal: {
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    description: '删除储蓄目标（已生成的流水不受影响）。删之前先用 list_goals 确认 id。',
    inputSchema: z.object({ id: z.number().int().positive('id 必须是正整数') }),
  },
  deposit_goal: {
    annotations: { readOnlyHint: false, destructiveHint: true },
    description: [
      '往储蓄目标里存入（正数）或取出（负数）。取出不能超过已存。',
      'create_txn 缺省 false：只改进度，不生成流水；传 true 会同时记一笔支出（存入）或收入（取出），这时需要账户。',
    ].join(''),
    inputSchema: z.object({
      id: z.number().int().positive('id 必须是正整数'),
      amount: yuanField('金额（元）；取出填负数'),
      create_txn: z.boolean().default(false).describe('是否同时生成流水'),
      account: z.string().optional().describe('流水记到哪个账户（create_txn=true 时用）'),
    }),
  },
  list_debts: {
    annotations: { readOnlyHint: true },
    description: '列出借贷台账：方向（receivable 别人欠我 / payable 我欠别人）、对方、本金、未结余额、状态、到期日。金额单位：元。只读。',
    inputSchema: z.object({}),
  },
  settle_debt: {
    annotations: { readOnlyHint: false, destructiveHint: true },
    description: [
      '收 / 还款核销：生成一笔收还款流水并扣减台账余额。',
      'amount 留空 = 按未结余额全额核销；填了不能超过未结余额（超额会被拒，多收的部分另记一笔流水）。',
      '台账 id 先用 list_debts 查。',
    ].join(''),
    inputSchema: z.object({
      id: z.number().int().positive('id 必须是正整数'),
      amount: yuanField('核销金额（元）；留空 = 全额').optional(),
      account: z.string().optional().describe('钱进 / 出哪个账户（账户名），缺省用台账上记的账户'),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式必须是 YYYY-MM-DD').optional(),
    }),
  },
  attach_image: {
    // 工具提示：模型调用前就能看出这个工具是只读还是可能改数据
    annotations: { readOnlyHint: false, destructiveHint: false },
    description: '给已有流水挂一张账单截图（小票、发票照片）：image 传 dataURL（data:image/jpeg;base64,xxx），单张不超过 8MB。报销、对账时用。',
    inputSchema: z.object({
      txn_id: z.number().int().positive('txn_id 必须是正整数'),
      image: z.string().describe('图片 dataURL'),
      file_name: z.string().optional().describe('文件名（留痕用）'),
    }),
  },
  list_changes: {
    annotations: { readOnlyHint: true },
    description: [
      '变更轮询：看「游标之后有哪些流水变了」——新增 / 修改 / 删除都算。',
      '第一次调用不带 cursor，返回最近的 2000 条并给一个 cursor；之后把 cursor 原样传回来，就只返回这个时间之后有变动的流水。',
      '游标是闭区间：同一秒内的改动可能重复出现（宁可重复也不漏），按「重新同步这几笔」处理即可。',
      '没有推送时用它感知用户的改动；truncated=true 表示变动超过 2000 笔（常见于刚导完账单），',
      '这时别拿 cursor 硬翻——改用 list_transactions 全量重新同步一次，再从新的 cursor 继续轮询。',
    ].join(''),
    inputSchema: z.object({
      cursor: z.string().optional().describe('上次返回的游标（updated_at 时间戳），缺省给最近的 2000 条'),
    }),
  },
  list_categories: {
    // 工具提示：模型调用前就能看出这个工具是只读还是可能改数据
    annotations: { readOnlyHint: true },
    description: '列出当前账本的全部分类路径，支出与收入分开。记账前用它确认分类名。只读。',
    inputSchema: z.object({}),
  },
};

/**
 * 只读工具名单：只读令牌只注册这些（写工具不注册，tools/list 里也不出现，模型看不到就不会去调）。
 * 从 TOOL_DEFS 的 readOnlyHint 派生 —— 单一来源。原来硬编码一份，新增只读工具时忘了加进名单，
 * 只读令牌就会拿到写工具、安全边界静默失效，而静态自检只校验工具名与 MCP_TOOLS 一一对应、抓不到。
 */
const READ_ONLY_TOOLS = new Set(
  Object.entries(TOOL_DEFS)
    .filter(([, def]) => def.annotations && def.annotations.readOnlyHint === true)
    .map(([name]) => name),
);

/**
 * 不注入幂等键的工具：recognize_bill / import_bill 靠 draft_id / 预览令牌保证「只能用一次」
 * （重复确认会原样回放上次结果），再给一个 idempotency_key 只会让模型以为可以随便重放。
 */
const NO_IDEMPOTENCY_KEY = new Set(['recognize_bill', 'import_bill']);

/**
 * 写工具统一补一个幂等键字段：逐个 schema 手写容易漏，漏一个就有一个工具重试会重复写
 * （已经自己声明过的两个记账工具保留它们更具体的说明）。在模块加载时做一次，结果进缓存，
 * 请求路径上不再逐次 extend 共享对象。
 */
function withIdempotencyKey(name, def) {
  if (READ_ONLY_TOOLS.has(name) || NO_IDEMPOTENCY_KEY.has(name) || !def.inputSchema || !def.inputSchema.shape) return def;
  if (def.inputSchema.shape.idempotency_key) return def;
  return {
    ...def,
    inputSchema: def.inputSchema.extend({
      idempotency_key: z.string().max(128).optional().describe('幂等键：超时重试时传同一个值，同一次操作只生效一次'),
    }),
  };
}

/** 缓存：工具名 → 最终注册用的配置（写工具已带幂等键）。SDK 只读配置对象，跨请求共用是安全的 */
const TOOL_CONFIGS = Object.fromEntries(
  Object.entries(TOOL_DEFS).map(([name, def]) => [name, withIdempotencyKey(name, def)])
);

module.exports = ({
  createOpenTransaction, createOpenTransactions, runOpenAiBill, recentOpenTransactions,
  listOpenTransactions, getOpenTransaction, updateOpenTransaction, deleteOpenTransaction,
  listOpenAccounts, createOpenAccount, updateOpenAccount, archiveOpenAccount,
  runOpenImport,
  listOpenBudgets, createOpenBudget, updateOpenBudget, deleteOpenBudget,
  listOpenRecurring, createOpenRecurring, updateOpenRecurring, deleteOpenRecurring,
  listOpenSubscriptions, createOpenSubscription, updateOpenSubscription, deleteOpenSubscription,
  listOpenGoals, createOpenGoal, updateOpenGoal, deleteOpenGoal, depositOpenGoal, listOpenDebts, settleOpenDebt,
  attachOpenImage, listOpenChanges,
}) => {
  const router = express.Router();

  /**
   * 每个请求一套 McpServer：工具闭包里带着本次请求的令牌身份（req.openAuth）和审计用的 req。
   * 工具定义（description / inputSchema）取模块级缓存，这里只做注册与注入。
   * 工具抛出的错误由 SDK 转成 isError 结果（消息原样交给模型），这里不吞异常。
   * 只注册站点设置 mcp.tools 允许的工具（清单为空 = 全部允许）；不在清单里的工具不注册，tools/list 里就不出现。
   */
  function createLedgerServer(req) {
    const { ledgerId, username } = req.openAuth;
    // 预先声明 tools 能力：一个工具都没勾时 tools/list 也要回空列表，而不是「方法不存在」
    const mcp = new McpServer({ name: 'homeledger', version: APP_VERSION }, { capabilities: { tools: {} } });
    const allowed = new Set(parseAllowedTools(getSetting('mcp.tools', '')));
    const readOnly = req.openAuth.scope === 'read';
    // server 只是注册入口：保持下面各工具 registerTool 的写法不变，真正的 McpServer 是 mcp
    // 两道闸都在注册阶段逐请求生效（缓存里的定义不分身份）：只读令牌不注册写工具，mcp.tools 之外的工具一律不注册
    const server = {
      registerTool: (name, config, handler) => {
        if (readOnly && !READ_ONLY_TOOLS.has(name)) return;
        if (!allowed.has(name)) return;
        mcp.registerTool(name, config, handler);
      },
    };

    server.registerTool('ping', TOOL_CONFIGS.ping, async () => runTool(() => {
      const ledger = get('SELECT name FROM ledgers WHERE id = ?', ledgerId);
      return { ok: true, ledger: ledger ? ledger.name : null, user: username, today: todayStr() };
    }));

    server.registerTool('record_transaction', TOOL_CONFIGS.record_transaction, async (args) => runTool(() => createOpenTransaction(req, args)));

    server.registerTool('record_transactions', TOOL_CONFIGS.record_transactions, async (args) => runTool(() => createOpenTransactions(req, args)));

    server.registerTool('recognize_bill', TOOL_CONFIGS.recognize_bill, async (args, ctx) => {
      let out;
      try {
        // 客户端取消 / 连接断开时 ctx.signal 会 abort：传下去，别让上游模型调用照跑（白烧一次视觉模型的钱）
        out = await runOpenAiBill(req, args, ctx && ctx.signal);
      } catch (e) {
        return failResult(e);
      }
      if (!out.confirmed) {
        let cats;
        let accounts;
        try {
          cats = fd.flatCategories(ledgerId);
          accounts = fd.accounts(ledgerId);
        } catch (e) {
          // 这两句在 runOpenAiBill 的 try 之外：数据库故障时原来直接抛给 SDK，模型看到 SQLite 原文且没有 retryable
          return failResult(e);
        }
        return toolResult({
          confirmed: false,
          engine: out.engine,
          warnings: out.warnings,
          draft_id: out.draft_id || null,
          drafts: out.drafts.map((d) => ({
            type: d.type,
            date: d.txn_date,
            amount: yuan(d.amount_cents),
            // 币种与账户一起念给用户核对：只念金额的话，外币账单和「记到哪个账户」都要等入库后才发现不对
            currency: d.currency || null,
            merchant: d.merchant,
            note: d.note,
            category: cats.find((c) => Number(c.id) === Number(d.category_id))?.path || null,
            account: accounts.find((a) => Number(a.id) === Number(d.account_id))?.name || d.account_name || null,
            to_account: d.to_account_id ? (accounts.find((a) => Number(a.id) === Number(d.to_account_id))?.name || null) : null,
            // 把握度与「账户是暂填的」要一起给模型：REST 侧带这两个字段，MCP 侧原来剥掉了，
            // 模型念给用户核对时无从提示「这笔没把握 / 账户要确认」，低把握条目照样被确认入库
            confidence: d.confidence ?? null,
            low_confidence: !!d.low_confidence,
            // analyzeBill / normalizeItem 从不设 account_guessed（只有网页端 routes/ai.js 设），
            // 原来恒为 false —— 等于告诉智能体「账户已经认出来了」，而 account_id 可能是 null
            account_guessed: !d.account_id,
          })),
        });
      }
      const result = {
        confirmed: true,
        // 重复确认同一份草稿（超时重试 / 不确定成没成功）：结果原样回放，没有重复入库
        already_confirmed: !!out.already_confirmed,
        engine: out.engine,
        created: out.created,
        ids: out.ids,
        errors: out.errors,
        warnings: out.warnings,
        accounts_created: out.accounts_created,
        // 没解析到付款账户而没入库的那几笔：补上 default_account 重试，或改用 record_transaction 补记
        account_unresolved: out.account_unresolved || [],
        ...(out.available_accounts ? { available_accounts: out.available_accounts } : {}),
      };
      // 一笔都没入库且有失败原因：按失败返回，别让模型把 created: 0 当成记好了
      // （草稿没作废，修正后可以带同一个 draft_id 重试）
      return out.created === 0 && out.errors.length ? toolError(result) : toolResult(result);
    });

    server.registerTool('import_bill', TOOL_CONFIGS.import_bill, async (args) => runTool(() => runOpenImport(req, args)));

    server.registerTool('list_recent_transactions', TOOL_CONFIGS.list_recent_transactions, async ({ limit }) => runTool(() => recentOpenTransactions(ledgerId, limit, req.openAuth.userId).map((t) => ({
      id: t.id,
      type: t.type,
      date: t.txn_date,
      amount: yuan(t.amount_cents),
      currency: t.currency,
      merchant: t.merchant,
      note: t.note,
      category: t.category_path,
      account: t.account_name,
    }))));

    server.registerTool('list_transactions', TOOL_CONFIGS.list_transactions, async (args) => runTool(() => listOpenTransactions(ledgerId, args)));

    server.registerTool('get_transaction', TOOL_CONFIGS.get_transaction, async ({ id }) => runTool(() => getOpenTransaction(req, id)));

    server.registerTool('update_transaction', TOOL_CONFIGS.update_transaction, async (args) => runTool(() => updateOpenTransaction(req, args.id, args)));

    server.registerTool('delete_transaction', TOOL_CONFIGS.delete_transaction, async (args) => runTool(() => deleteOpenTransaction(req, args.id, args)));

    server.registerTool('list_accounts', TOOL_CONFIGS.list_accounts, async (args) => runTool(() => listOpenAccounts(ledgerId, !!(args && args.include_archived))));

    server.registerTool('create_account', TOOL_CONFIGS.create_account, async (args) => runTool(() => createOpenAccount(req, args)));

    server.registerTool('update_account', TOOL_CONFIGS.update_account, async (args) => runTool(() => updateOpenAccount(req, args.id, args)));

    server.registerTool('archive_account', TOOL_CONFIGS.archive_account, async (args) => runTool(() => archiveOpenAccount(req, args.id, !args.restore, args)));

    server.registerTool('list_budgets', TOOL_CONFIGS.list_budgets, async () => runTool(() => listOpenBudgets(ledgerId)));

    server.registerTool('create_budget', TOOL_CONFIGS.create_budget, async (args) => runTool(() => createOpenBudget(req, args)));

    server.registerTool('update_budget', TOOL_CONFIGS.update_budget, async (args) => runTool(() => updateOpenBudget(req, args.id, args)));

    server.registerTool('delete_budget', TOOL_CONFIGS.delete_budget, async (args) => runTool(() => deleteOpenBudget(req, args.id, args)));

    server.registerTool('list_recurring', TOOL_CONFIGS.list_recurring, async () => runTool(() => listOpenRecurring(ledgerId)));

    server.registerTool('create_recurring', TOOL_CONFIGS.create_recurring, async (args) => runTool(() => createOpenRecurring(req, args)));

    server.registerTool('update_recurring', TOOL_CONFIGS.update_recurring, async (args) => runTool(() => updateOpenRecurring(req, args.id, args)));

    server.registerTool('delete_recurring', TOOL_CONFIGS.delete_recurring, async (args) => runTool(() => deleteOpenRecurring(req, args.id, args)));

    server.registerTool('list_subscriptions', TOOL_CONFIGS.list_subscriptions, async () => runTool(() => listOpenSubscriptions(ledgerId)));

    server.registerTool('create_subscription', TOOL_CONFIGS.create_subscription, async (args) => runTool(() => createOpenSubscription(req, args)));

    server.registerTool('update_subscription', TOOL_CONFIGS.update_subscription, async (args) => runTool(() => updateOpenSubscription(req, args.id, args)));

    server.registerTool('delete_subscription', TOOL_CONFIGS.delete_subscription, async (args) => runTool(() => deleteOpenSubscription(req, args.id, args)));

    server.registerTool('list_goals', TOOL_CONFIGS.list_goals, async () => runTool(() => listOpenGoals(ledgerId)));

    server.registerTool('create_goal', TOOL_CONFIGS.create_goal, async (args) => runTool(() => createOpenGoal(req, args)));

    server.registerTool('update_goal', TOOL_CONFIGS.update_goal, async (args) => runTool(() => updateOpenGoal(req, args.id, args)));

    server.registerTool('delete_goal', TOOL_CONFIGS.delete_goal, async (args) => runTool(() => deleteOpenGoal(req, args.id, args)));

    server.registerTool('deposit_goal', TOOL_CONFIGS.deposit_goal, async (args) => runTool(() => depositOpenGoal(req, args.id, args)));

    server.registerTool('list_debts', TOOL_CONFIGS.list_debts, async () => runTool(() => listOpenDebts(ledgerId)));

    server.registerTool('settle_debt', TOOL_CONFIGS.settle_debt, async (args) => runTool(() => settleOpenDebt(req, args.id, args)));

    server.registerTool('attach_image', TOOL_CONFIGS.attach_image, async (args) => runTool(() => attachOpenImage(req, args)));

    server.registerTool('list_changes', TOOL_CONFIGS.list_changes, async (args) => runTool(() => listOpenChanges(ledgerId, args.cursor)));

    server.registerTool('list_categories', TOOL_CONFIGS.list_categories, async () => runTool(() => {
      const cats = fd.flatCategories(ledgerId);
      return {
        expense: cats.filter((c) => c.kind === 'expense').map((c) => c.path),
        income: cats.filter((c) => c.kind === 'income').map((c) => c.path),
      };
    }));

    return mcp;
  }

  // 无状态：每个请求新建一套 handler 与 server，GET / DELETE 由 SDK 的无状态约定回 405。
  // express.json 已解析过请求体（上限 72MB，见 openapi.js 的 bigJson），直接把 req.body 交给 SDK，不再读流
  router.all('/', async (req, res) => {
    // 总开关关闭：端点像不存在一样（仍挂在令牌鉴权之后，没令牌先 401）。先拦下再创建 server，不注册任何工具
    if (!isMcpEnabled()) {
      return res.status(404).json({ ok: false, error: 'MCP 端点未启用' });
    }
    // 批量请求（一个数组里多条 JSON-RPC）在限流里只算一次请求，却能一次写入多笔；本端点一律逐条处理
    if (Array.isArray(req.body)) return rpcReject(res, '不支持批量请求，请逐条发送');
    // 订阅流会开一条不关闭的 SSE 长连接；无状态端点没有东西可推送，只会占住连接
    if ((req.body?.method || req.get('mcp-method')) === 'subscriptions/listen') {
      return rpcReject(res, '本端点无状态，不提供 subscriptions/listen 长连接');
    }
    try {
      const handler = createMcpHandler(() => createLedgerServer(req), {
        onerror: (e) => console.error('[mcp] 请求处理失败:', e.message),
      });
      await toNodeHandler(handler)(req, res, req.body);
    } catch (e) {
      // 传输层自己出错（响应还没开始写）：回 JSON-RPC 内部错误，别让请求悬着；细节只进日志
      console.error('[mcp] 传输层异常:', e.message);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'MCP 端点内部错误' } });
      }
    }
  });

  return router;
};
