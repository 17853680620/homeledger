# MCP 与开放 API：让 AI 助手直接记账

> [← 返回 README](../README.md)

家账簿把「智能体」当成一等用户：记账、查账、导入、挂图都开放给 AI 助手调用。两条路，**宿主支持 MCP 就优先用 MCP**：

- **MCP 端点**（推荐）：类型化 schema + 幂等键 + 结构化错误码，助手把它当工具直接调，不用自己拼请求
- **REST 开放 API + 小龙虾（OpenClaw）技能**：给不支持 MCP 的文件技能宿主用，功能与 MCP 工具高度重合

两条路共用**同一套令牌**（都在「设置 → 开放 API」签发）与同一套限流、审计、权限校验。

幂等键的窗口是 **24 小时**（单令牌最多保留 2 万条，超出按时间淘汰最旧的）：同一个键 + 同一份请求体（键序不同也算同一份）在窗口内重试会原样回放上次结果（`replayed: true`）；窗口过去或被淘汰之后同键重试会**重新执行**，所以隔天重试请换一个键。

## MCP：让 AI 助手直接调用记账工具

家账簿提供一个 MCP 端点，AI 助手（如腾讯云 Octop）可以把它当成自定义连接器直接调用。

- **端点**：`POST https://<家账簿地址>/api/open/mcp`（Streamable HTTP，无状态：每个请求独立处理，不依赖 session id；`GET` / `DELETE` 按无状态约定返回 405）
- **鉴权**：`Authorization: Bearer <令牌>`，与开放 API 是同一套令牌（在「设置 → 开放 API」中生成），只认令牌、不认 Cookie

共 36 个工具，按用途分组：

| 分组 | 工具 |
| --- | --- |
| 记账 | `record_transaction`（单笔，支持幂等键与 `auto_create_account`）、`record_transactions`（一次最多 200 笔，逐笔返回结果） |
| 识别与导入 | `recognize_bill`（文字 / 截图 → 草稿 → 确认；确认时缺省**不**自动建账户，要建得显式传 `auto_create_account`，认不出账户的笔会逐笔标失败并回 `available_accounts`）、`import_bill`（账单文件 → 预览 → 确认） |
| 查账 | `list_transactions`（筛选 + 分页）、`list_recent_transactions`、`get_transaction`、`list_changes`（变更轮询）、`list_accounts`、`list_categories`、`list_budgets`、`list_recurring`、`list_subscriptions`、`list_goals`、`list_debts` |
| 改账 | `update_transaction`、`delete_transaction`（软删）、`update_account`、`archive_account`、`deposit_goal`、`settle_debt` |
| 新建 | `create_account`、`create_budget`、`create_recurring`、`create_subscription`、`create_goal` |
| 改 / 删（规划类） | `update_budget`、`delete_budget`、`update_recurring`、`delete_recurring`、`update_subscription`、`delete_subscription`、`update_goal`、`delete_goal`（都是 PATCH 语义：没传的字段保持原值） |
| 附件 | `attach_image`（给已有流水挂账单截图） |
| 连通性 | `ping` |

几条约定：

- **余额调整（`adjust_account_balance`）不暴露给 MCP**：它能改账面余额且不进收支统计，交给智能体风险最高；需要时走开放 API 的 `POST /api/open/accounts/:id/adjust`。
- **会自动入账的东西在 MCP 里根本开不了**：周期账单的「到期自动记账」与订阅的「到期自动扣费」只能在网页端开启（建错一条会每月自动记错账，智能体撤不回来），助手建的默认只提醒。
- **储蓄目标默认只改进度**、不生成流水；借贷核销超额会被拒（不静默截断）。
- **变更轮询用闭区间时间游标**：同一秒内的改动可能重复出现（宁可重复也不漏），调用方按「重新同步这几笔」处理。
- 每个工具都带 annotations（只读 / 可能改数据 / 是否幂等），模型调用前就能判断。
- 失败一律结构化：`code`（`invalid_request` / `not_found` / `account_not_found` / `idempotency_conflict`）+ `retryable`。

工具是否暴露由「MCP 接入」里的勾选决定；端点关闭时返回 404。只读令牌只看得到只读工具（`list_*` / `get_*` / `ping`）。

**导入微信 / 支付宝账单**：直接把文件作为 dataURL 传给 `import_bill`（先预览、用户确认后带 token 入库）；也可以由助手自己解析后调 `record_transactions` 批量录入。

**启用与授权**：在「设置 → MCP 接入」里启用端点（默认关闭），按需勾选助手可用的工具，并为助手单独签发令牌（签发时可选「只读」——这种令牌只能查账，写请求一律 403）。

**给 Octop 的填法**（添加自定义 MCP 连接器）：

- transport：`streamable_http`
- URL：`https://<家账簿地址>/api/open/mcp`
- Headers：一行 `Authorization: Bearer hl_…`（专门为 MCP 签发的令牌）

**安全提示**：令牌等于写账权限，请给 MCP 单独签发一个令牌（名字写明用途），不用时随时在「设置 → 开放 API」吊销；不要把端点或令牌转发给第三方。端点与开放 API 共用按令牌的限流（120 次 / 分钟；账单识别另有单独一档：每个令牌 10 次 / 分钟，只数真正调模型的识别请求）。

## 开放 API 与小龙虾（OpenClaw）技能

想**在飞书 / 企业微信 / Telegram 里直接发截图或说一句话就记账**？给飞牛上的小龙虾配一个技能即可，家账簿已内置配套的开放 API。

**① 生成令牌**：家账簿「设置 → 开放 API」→ 生成新令牌（明文只展示一次）。

**② 安装技能**：把 `openclaw-skill/homeledger-bookkeeping/` 整个目录放进小龙虾的技能目录（或在技能页导入），并在技能配置里填：

- `HOMELEDGER_URL`：家账簿地址，如 `http://<NAS_IP>:5111`
- `HOMELEDGER_TOKEN`：第①步生成的令牌

**③ 开聊天**：发一张支付截图说"记一下"，或直接说"午饭 35 元"，小龙虾会调 API 自动记账并汇报。

开放 API 一览（鉴权均为 `Authorization: Bearer <令牌>`）：

| 接口 | 用途 |
| --- | --- |
| `GET /api/open/ping` | 连通测试，返回账本与用户 |
| `POST /api/open/transactions` | 直接记一笔（支持中文类型、按名称解析分类/账户、缺账户自动创建）；非本位币须同时传 `rate`（实际汇率，不能为 1），否则 400；可带 `Idempotency-Key` 头防重试重复记账 |
| `POST /api/open/transactions/batch` | 一次记多笔（最多 200 笔），逐笔返回成功（下标 + id）与失败（下标 + 原因），整批共用一个幂等键 |
| `GET /api/open/transactions` | 按日期区间 / 类型 / 账户 / 分类 / 关键词查，可翻页（`limit` ≤ 200） |
| `GET /api/open/transactions/:id` | 单笔详情 |
| `PATCH /api/open/transactions/:id` | 改单笔：只覆盖传了的字段 |
| `DELETE /api/open/transactions/:id` | 软删（网页端「回收站」可恢复） |
| `POST /api/open/ai/bill` | 截图 / 文字识别记账；先 `confirm:false` 拿 `draft_id`，把草稿逐笔念给用户核对，用户确认后带 `draft_id` + `confirm:true` 入库（不带 `draft_id` 直接 `confirm:true` 返回 400） |
| `POST /api/open/import` | 账单文件导入（支付宝 / 微信 CSV 或 xlsx、通用 CSV）：先预览（笔数、金额范围、前几笔、没写付款账户的行），带 `token` 再确认入库 |
| `GET` / `POST` `/api/open/accounts`、`PATCH /api/open/accounts/:id` | 账户：列表 / 新建 / 改（PATCH 语义）；另有 `POST /accounts/:id/adjust`（余额调整）与 `POST /accounts/:id/archive`（停用 / 恢复） |
| `GET` / `POST` `/api/open/budgets`、`/recurring`、`/subscriptions`、`/goals` | 预算 / 周期账单 / 订阅 / 储蓄目标的查询与创建；另有 `POST /goals/:id/deposit` |
| `GET /api/open/debts`、`POST /debts/:id/settle` | 借贷台账查询与收还款核销 |
| `POST /api/open/attachments` | 给已有流水挂一张账单截图（dataURL，单张 ≤ 8MB） |
| `GET /api/open/changes?cursor=` | 变更轮询：游标时间之后有变动的流水（含被软删的） |
| `GET /api/open/transactions/recent?limit=10` | 最近记账（每笔含 `images`：已关联的账单截图） |
| `GET /api/open/attachments/:id` | 取回某张账单截图（需令牌） |

**账单截图要随记录存档，得在草稿阶段就留档。** 图片只在草稿调用（`confirm:false`）传了 `save_images: true` 时才保存进附件库；
之后带 `draft_id` + `confirm:true` 入库时，草稿里这几张图会关联到这批记录上（一图一笔则一一对应，否则整组图挂在第一笔），响应里给出对应关系
（按草稿确认时不要再传 `images`：内容已经定下来了，再传只会重复留档）：

```json
{ "ok": true, "created": 1, "ids": [128],
  "images": [{ "id": 7, "path": "/uploads/202609/1730f3a2.png?s=…&e=…", "size": 42813, "txn_id": 128 }] }
```

- 响应里的 `path` 是**带签名的临时链接**（7 天内有效、不需要登录、不可缓存），可以直接拼到家账簿地址后面在聊天里回执原图；过期后改用带令牌的 `GET /api/open/attachments/:id`。签名链接是能力凭证：泄露后在这 7 天内任何人都能看这张截图，令牌吊销也不会让它失效 —— 别把它贴到公开的地方
- 网页端的 `/uploads/...` 需要登录且是附件所属账本的成员，没有「知道链接就能看」这回事

- 草稿模式（`confirm:false`）默认**不留档**，避免试探性调用堆积无用图片；需要留档时传 `"save_images": true`（留档但一直没有关联到交易的图片 90 天后清理）
- 网页端 `/attachments`（全部账单截图）**没有侧栏入口**：只能从「AI 记账」页「识别历史 → 全部 →」进入，或在已关联截图的流水**编辑页**点「全部截图 →」；交易列表有 📎 标记、编辑页可直接看图

安全设计：令牌库中只存 SHA-256 摘要，可随时吊销、即时生效；接口不走网页会话与 CSRF；**所有写操作**都记入审计日志（记一笔、批量、改、删、建账户、导入、挂图……），纯查询不记。令牌绑定创建者当时的账本，权限随成员身份实时变化——被降为只读、移出账本、账号被禁用或修改密码后，令牌立即失效。令牌等于写账权限，请勿泄露；只需要查账的助手请签发**只读令牌**（设置页签发时选「只读」，写请求一律 403）。每个令牌限流 **120 次 / 分钟**（超了返回 429），站内 AI 接口按登录用户限流 **60 次 / 分钟**；单次识别（`POST /ai/bill`，含 MCP 的 `recognize_bill`）最多入库 **50 笔**，超限报错、请分批调用；**真正调模型的识别请求另有单独一档：每个令牌 10 次 / 分钟**（超了同样回 429 + `rate_limited` + `retryable`；确认草稿不再调模型，不占这一档）。
