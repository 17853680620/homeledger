'use strict';
/**
 * 开放 API 的 MCP 端点：POST /api/open/mcp（Streamable HTTP，无状态）。
 * 挂在 openapi.js 的令牌鉴权与限流之后，只认 Bearer 令牌、不认 Cookie；每个请求独立处理，不依赖 session id。
 * 工具只读或只增，复用 openapi.js 抽出的三个函数，不另起一套记账逻辑。
 * 三个共用函数由 openapi.js 以工厂参数注入（它挂载本路由时自身还没加载完，反向 require 只会拿到空对象）。
 * 站点设置 mcp.enabled 关着时本端点一律 404；mcp.tools 限定助手能用哪些工具（见 lib/mcp-tools.js）。
 */
const express = require('express');
const { McpServer, createMcpHandler } = require('@modelcontextprotocol/server');
const { toNodeHandler } = require('@modelcontextprotocol/node');
const z = require('zod/v4');
const { get, getSetting, todayStr } = require('../db');
const auth = require('../lib/auth');
const fd = require('../lib/formdata');
const importer = require('../lib/importers');
const { buildImportPreview } = require('../lib/import-preview');
const uploadStore = require('../lib/import-upload');
const { parseAllowedTools } = require('../lib/mcp-tools');

const APP_VERSION = require('../../package.json').version;

/** 站点设置 mcp.enabled：只有字符串 'true' 算启用，缺省关闭 */
const isMcpEnabled = () => getSetting('mcp.enabled', 'false') === 'true';

/** 分 → 元：模型看到的金额一律是元 */
const yuan = (cents) => Number(cents || 0) / 100;
/** 工具结果：数据以 JSON 文本返回给模型 */
const toolResult = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
const toolError = (data) => ({ ...toolResult(data), isError: true });

module.exports = ({ createOpenTransaction, runOpenAiBill, recentOpenTransactions }) => {
  const router = express.Router();

  /**
   * 每个请求一套 McpServer：工具闭包里带着本次请求的令牌身份（req.openAuth）和审计用的 req。
   * 工具抛出的错误由 SDK 转成 isError 结果（消息原样交给模型），这里不吞异常。
   * 只注册站点设置 mcp.tools 允许的工具（清单为空 = 全部允许）；不在清单里的工具不注册，tools/list 里就不出现。
   */
  function createLedgerServer(req) {
    const { userId, ledgerId, username } = req.openAuth;
    const mcp = new McpServer({ name: 'homeledger', version: APP_VERSION });
    const allowed = new Set(parseAllowedTools(getSetting('mcp.tools', '')));
    // server 只是注册入口：保持下面各工具 registerTool 的写法不变，真正的 McpServer 是 mcp
    const server = {
      registerTool: (name, config, handler) => {
        if (allowed.has(name)) mcp.registerTool(name, config, handler);
      },
    };

    server.registerTool('ping', {
      description: '连通性检查：返回当前账本名、用户名和今天日期，不读写任何数据。',
      inputSchema: z.object({}),
    }, async () => {
      const ledger = get('SELECT name FROM ledgers WHERE id = ?', ledgerId);
      return toolResult({ ok: true, ledger: ledger ? ledger.name : null, user: username, today: todayStr() });
    });

    server.registerTool('record_transaction', {
      description: [
        '记一笔账。金额单位是元（不是分）。日期格式 YYYY-MM-DD，缺省为今天。',
        'type：expense 支出 / income 收入 / transfer 转账（也可传中文）。',
        'category 填分类名（先用 list_categories 查），account 填账户名（先用 list_accounts 查；账户不存在会自动创建），转账必须同时给 account 和 to_account。',
        'currency 缺省为本位币；非本位币必须带 rate（1 外币 = rate 本位币的真实汇率，不能为 1），否则报错。',
        '金额、日期、账户、分类等不确定时先问用户，不要猜。',
        '成功返回流水 id、解析到的分类、自动创建的账户。',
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
      }),
    }, async (args) => toolResult(createOpenTransaction(req, args)));

    server.registerTool('recognize_bill', {
      description: [
        '识别账单：把用户口述或粘贴的账单文字（text）和/或账单截图（images）解析成记账草稿。',
        '必须先用 confirm=false（默认）调用，把返回的草稿逐笔念给用户核对（type / date / amount / merchant / note / 分类，金额单位是元）；',
        '只有用户明确确认后，才带着同样的 text / images 再调用一次并传 confirm=true 入库，用户没确认不要入库。',
        '识别结果有拿不准的地方就问用户，不要猜。',
        'save_images=true 时草稿阶段也把图片留档（入库时图片本来就会保存）。',
      ].join(''),
      inputSchema: z.object({
        text: z.string().optional().describe('口述或粘贴的账单文字'),
        images: z.array(z.string()).max(6, '最多 6 张图片').optional().describe('账单截图：dataURL 字符串（data:image/...;base64,xxx）'),
        confirm: z.boolean().default(false).describe('false（默认）只返回草稿；用户确认后传 true 才入库'),
        save_images: z.boolean().default(false).describe('草稿阶段是否也把图片留档'),
      }),
    }, async (args) => {
      const out = await runOpenAiBill(req, args);
      if (!out.confirmed) {
        const cats = fd.flatCategories(ledgerId);
        return toolResult({
          confirmed: false,
          engine: out.engine,
          warnings: out.warnings,
          drafts: out.drafts.map((d) => ({
            type: d.type,
            date: d.txn_date,
            amount: yuan(d.amount_cents),
            merchant: d.merchant,
            note: d.note,
            category: cats.find((c) => Number(c.id) === Number(d.category_id))?.path || null,
          })),
        });
      }
      const result = {
        confirmed: true,
        engine: out.engine,
        created: out.created,
        ids: out.ids,
        errors: out.errors,
        warnings: out.warnings,
        accounts_created: out.accounts_created,
      };
      // 一笔都没入库且有失败原因：按失败返回，别让模型把 created: 0 当成记好了
      return out.created === 0 && out.errors.length ? toolError(result) : toolResult(result);
    });

    server.registerTool('list_recent_transactions', {
      description: '查最近 N 笔流水（limit 1–50，默认 10）。返回每笔的 id、type、date、amount（单位：元）、currency、merchant、note、分类、账户。只读。',
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).default(10).describe('返回笔数，1–50'),
      }),
    }, async ({ limit }) => toolResult(recentOpenTransactions(ledgerId, limit).map((t) => ({
      id: t.id,
      type: t.type,
      date: t.txn_date,
      amount: yuan(t.amount_cents),
      currency: t.currency,
      merchant: t.merchant,
      note: t.note,
      category: t.category_name,
      account: t.account_name,
    }))));

    server.registerTool('list_accounts', {
      description: '列出当前账本的全部账户及余额（余额单位：元）。记账前用它确认账户名。只读。',
      inputSchema: z.object({}),
    }, async () => toolResult(fd.accounts(ledgerId).map((a) => ({
      name: a.name,
      balance: yuan(a.balance_cents),
      currency: a.currency,
    }))));

    server.registerTool('list_categories', {
      description: '列出当前账本的全部分类路径，支出与收入分开。记账前用它确认分类名。只读。',
      inputSchema: z.object({}),
    }, async () => {
      const cats = fd.flatCategories(ledgerId);
      return toolResult({
        expense: cats.filter((c) => c.kind === 'expense').map((c) => c.path),
        income: cats.filter((c) => c.kind === 'income').map((c) => c.path),
      });
    });

    server.registerTool('create_upload_link', {
      description: [
        '为「用户发来的账单文件」（微信 / 支付宝导出的 CSV）申请一次性上传地址。',
        '拿到 upload_url 后，用 execute 工具执行返回的 curl 命令：把占位符换成附件提示里的工作区路径和文件名，上传成功会返回 file_id。',
        '地址只能用一次、10 分钟内有效；过期或用过都要重新申请。',
        '这个地址本身就是凭据：不要把长期令牌（Bearer）写进任何命令或消息。',
      ].join(''),
      inputSchema: z.object({}),
    }, async () => {
      const token = uploadStore.createUploadToken({ userId, ledgerId, tokenId: req.openAuth.tokenId });
      const proto = String(req.get('x-forwarded-proto') || '').split(',')[0].trim() || req.protocol;
      const host = req.get('x-forwarded-host') || req.get('host');
      const uploadUrl = `${proto}://${host}/api/open/import/upload/${token}`;
      return toolResult({
        upload_url: uploadUrl,
        expires_in_seconds: Math.round(uploadStore.TOKEN_TTL_MS / 1000),
        curl: `curl --data-binary @<文件的工作区路径> -H "Content-Type: text/csv" -H "X-Filename: <文件名>" "${uploadUrl}"`,
      });
    });

    server.registerTool('import_bill', {
      description: [
        '导入用户发来的账单文件（微信 / 支付宝导出的 CSV）。完整流程：先调 create_upload_link 拿上传地址 → 用 execute 执行 curl 上传拿到 file_id → 调本工具（confirm=false）拿预览并念给用户核对 → 用户确认后带同一个 file_id 调 confirm=true 入库。',
        '金额单位是元（不是分）。',
        '用户没确认不要入库；预览里有拿不准的地方就问用户，不要猜。',
        '短的口述账单文字仍然用 recognize_bill，不要用这个工具。',
      ].join(''),
      inputSchema: z.object({
        file_id: z.string().describe('上传成功后返回的 file_id'),
        confirm: z.boolean().default(false).describe('false（默认）只返回预览；用户确认后传 true 才入库'),
        auto_create_account: z.boolean().default(true).describe('账单里的支付方式在账本里不存在时是否自动建账户'),
        default_account: z.string().optional().describe('识别不出支付账户的记录落到哪个账户（账户名，须与当前账本的账户名完全一致）'),
        include_neutral: z.boolean().default(false).describe('是否同时导入「不计收支」记录（提现 / 充值等）'),
      }),
    }, async (args) => {
      const file = uploadStore.getFile(args.file_id, userId, ledgerId);
      if (!file) {
        return toolError({ ok: false, error: '没有找到这个账单文件：可能已过期、已导入过，或不属于当前账本。请重新调用 create_upload_link 上传。' });
      }
      // 解析结果缓存在文件条目上：预览与确认用的是同一份，确认时不再重解
      if (!file.parsed) file.parsed = importer.parseBill(file.buf);
      const parsed = file.parsed;
      if (parsed.error) return toolError({ ok: false, error: parsed.error });

      if (!args.confirm) {
        const { sample, stat } = buildImportPreview(ledgerId, parsed);
        return toolResult({
          file_id: args.file_id,
          filename: file.filename,
          source: parsed.source,
          encoding: parsed.encoding,
          count: parsed.records.length,
          skipped: parsed.skipped || 0,
          invalid: parsed.invalid || 0,
          neutral_count: (parsed.neutralRecords || []).length,
          date_range: stat.minDate ? { start: stat.minDate, end: stat.maxDate } : null,
          totals: { income: yuan(stat.income), expense: yuan(stat.expense), transfer: yuan(stat.transfer) },
          sample: sample.slice(0, 20).map((r) => ({
            date: r.txn_date,
            type: r.type,
            amount: yuan(r.amount_cents),
            merchant: r.merchant,
            note: r.note,
            category: r.guess_category,
            account: r.account_hint,
          })),
          hint: '把条数、金额范围和前几笔念给用户核对；用户确认后，带同一个 file_id 再调用一次并传 confirm=true 入库。',
        });
      }

      // default_account 按账户名精确匹配当前账本账户，匹配不到就按没给处理
      const defaultName = String(args.default_account || '').trim();
      const defaultAccountId = defaultName
        ? Number(fd.accounts(ledgerId).find((a) => a.name === defaultName)?.id) || null
        : null;
      const r = importer.importRecords({
        ledgerId, userId,
        records: parsed.records,
        neutralRecords: parsed.neutralRecords || [],
        includeNeutral: args.include_neutral === true,
        source: parsed.source,
        fileName: file.filename,
        autoCreateAccount: args.auto_create_account !== false,
        defaultAccountId,
      });
      uploadStore.deleteFile(args.file_id);
      auth.audit(req, 'import.commit', {
        ledgerId, detail: `开放API·${req.openAuth.tokenName} ${file.filename} 导入 ${r.imported} 笔`,
      });
      const result = {
        imported: r.imported, skipped: r.skipped, failed: r.failed,
        created_accounts: r.createdAccounts, job_id: r.jobId,
      };
      // 一笔都没入库且有失败原因：按失败返回，别让模型把 imported: 0 当成导入好了
      return r.imported === 0 && r.failed > 0 ? toolError(result) : toolResult(result);
    });

    return mcp;
  }

  // 无状态：每个请求新建一套 handler 与 server，GET / DELETE 由 SDK 的无状态约定回 405。
  // express.json 已解析过请求体，直接把 req.body 交给 SDK（不再读流，也不受 SDK 自己的 4MB 上限约束）
  router.all('/', async (req, res) => {
    // 总开关关闭：端点像不存在一样（仍挂在令牌鉴权之后，没令牌先 401）。先拦下再创建 server，不注册任何工具
    if (!isMcpEnabled()) {
      return res.status(404).json({ ok: false, error: 'MCP 端点未启用' });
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
