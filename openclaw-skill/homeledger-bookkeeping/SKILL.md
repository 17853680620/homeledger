---
name: homeledger-bookkeeping
description: 家账簿（HomeLedger）自动记账。当用户发送账单截图、支付记录截图或口述消费（如"午饭花了 35"）时，调用家账簿开放 API 自动记账并汇报结果。
---

# 家账簿自动记账技能

> **宿主支持 MCP 就优先用 MCP**：家账簿提供 `POST /api/open/mcp`（类型化 schema + 幂等键 + 结构化错误码），
> 记账 / 识别 / 查账 / 挂图都有对应工具（`record_transaction`、`recognize_bill`、`list_recent_transactions`、`ping`、`attach_image` …），
> 用的就是同一套令牌（`Authorization: Bearer`，「设置 → 开放 API」签发）。
> 本技能用 curl 调 REST 开放 API，功能与 MCP 工具高度重合，**仅供不支持 MCP 的文件技能宿主使用**。

## 前置配置（技能环境变量或对话中告知）

- `HOMELEDGER_URL`：家账簿地址，例如 `http://<NAS_IP>:5111`（NAS 局域网内可达）
- `HOMELEDGER_TOKEN`：API 令牌，在家账簿「设置 → 开放 API」中生成（`hl_` 开头）

两个变量缺一个时，先向用户询问，不要猜。

## 工作流程

### 1. 用户发来账单/支付截图

把截图转为 dataURL（`data:image/png;base64,…`），**先出草稿**：

```bash
curl -sS -X POST "$HOMELEDGER_URL/api/open/ai/bill" \
  -H "Authorization: Bearer $HOMELEDGER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"images":["<dataURL>"],"save_images":true}'
```

把返回的 `drafts`（每笔含 `type/txn_date/amount_cents/merchant/note`）逐笔念给用户核对；
用户确认后，**带上 `draft_id`** 再调用一次入库：

```bash
curl -sS -X POST "$HOMELEDGER_URL/api/open/ai/bill" \
  -H "Authorization: Bearer $HOMELEDGER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"draft_id":"<上一步返回的 draft_id>","confirm":true}'
```

- **不带 `draft_id` 直接 `confirm: true` 会被拒绝**（返回 400 与说明）：用户没确认过的内容不能入库。
- 入库的就是刚才念给用户看的那份内容，不会重新识别；草稿只能用一次，30 分钟内有效。
- 返回 `ok: true` 时，用 `created`（笔数）和 `warnings` 向用户汇报；`errors` 非空要如实转述。

**截图留档要显式要求**：只有草稿调用带 `"save_images": true` 时，家账簿才会把本次图片存进账本附件库
（默认不留档，避免试探性调用堆积无用图片）。按草稿确认入库时，这些图片会关联到这批记录上
（一图一笔则一一对应，否则整组图挂在第一笔），响应里的 `images` 给出对应关系：

```json
{ "ok": true, "created": 1, "ids": [128],
  "images": [{ "id": 7, "path": "/uploads/202609/1730f3a2.png?s=…&e=…", "size": 42813, "txn_id": 128 }] }
```

- 确认那一步**不要再传 `images`**（内容已经定下来了，再传只会重复留档）。没带 `save_images` 的草稿调用不会留档，
  确认后响应里也就没有 `images` —— 别向用户汇报「截图已存档」。
- 留档但一直没有关联到交易的图片 90 天后会被清理。
- 一次识别最多入库 **50 笔**；账单更长就分几次调用。
- 在聊天里回执时可以附原图：把响应里的 `path` **原样**拼到家账簿地址后面即可。它是带签名的临时链接（**7 天**内有效、不需要登录），不要自己删掉 `?s=…&e=…` 参数，否则会返回 401。
- 链接过期或需要长期保存时，用带令牌的接口取回：
  `GET $HOMELEDGER_URL/api/open/attachments/7` + `Authorization: Bearer $HOMELEDGER_TOKEN`。
- 令牌的权限随成员身份变化：账号被降为只读、移出账本或被禁用后，接口会返回 401/403。遇到时如实告诉用户「令牌已失效，请在家账簿里重新生成」。

### 2. 用户口述消费 / 粘贴账单文字

优先走 AI 识别（能自动归类），同样**先出草稿、再确认**：

```bash
# ① 出草稿
curl -sS -X POST "$HOMELEDGER_URL/api/open/ai/bill" \
  -H "Authorization: Bearer $HOMELEDGER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"text":"昨天午饭 35 元，打车 26.5 元"}'

# ② 用户核对后，带 draft_id 确认
curl -sS -X POST "$HOMELEDGER_URL/api/open/ai/bill" \
  -H "Authorization: Bearer $HOMELEDGER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"draft_id":"<上一步返回的 draft_id>","confirm":true}'
```

一条明确简单的记录也可以直接记（更稳、更快，不需要草稿确认）：

```bash
curl -sS -X POST "$HOMELEDGER_URL/api/open/transactions" \
  -H "Authorization: Bearer $HOMELEDGER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"type":"expense","amount":35,"category":"餐饮","account":"微信零钱","merchant":"面馆","note":"午饭","date":"2026-09-15"}'
```

**注意**：若家账簿尚未配置 AI 模型，`/ai/bill` 会退回内置规则引擎——它只在**逗号 / 分号 / 句号 / 换行**处拆句：
- 用逗号分隔的多笔（"午饭 35，打车 26.5"）能正确拆成 2 笔；
- 用空格连写的多笔（"午饭 35 打车 26.5"）只取最大金额，**会丢账**。

遇到空格连写的多笔口述时应：
- 把多笔文本**拆成多条**，逐条走 `/transactions` 直记；或
- 在响应 `warnings` 提示下，引导用户到「设置 → AI 记账」配置视觉模型后再用截图/整段识别。

字段说明：
- `type`：`expense` 支出 / `income` 收入 / `transfer` 转账（也接受中文"支出/收入/转账"）
- `amount`：元（小数）；`category`：分类名，如"餐饮"、"交通/打车"（父/子分类）
- `account`：支付账户名，不存在会自动创建并在响应 `accounts_created` 里提示
- `date`：`YYYY-MM-DD`，缺省为今天
- `currency`：币种，缺省为本位币（一般是 CNY）。**非本位币必须同时传 `rate`（折算为本位币的实际汇率，不能为 1），否则返回 400**

### 3. 查询连通性与最近记录

```bash
# 连通性
curl -sS "$HOMELEDGER_URL/api/open/ping" -H "Authorization: Bearer $HOMELEDGER_TOKEN"

# 最近 10 笔（每笔含 images：已关联的账单截图）
curl -sS "$HOMELEDGER_URL/api/open/transactions/recent?limit=10" -H "Authorization: Bearer $HOMELEDGER_TOKEN"
```

用户问「刚才那笔记上了吗」时用 `/transactions/recent` 回答，不要凭记忆编。

## 汇报格式

记账成功后向用户简要汇报，例如：

> ✅ 已记 2 笔：餐饮/午餐 ¥35.00（微信零钱）、交通/打车 ¥26.50（微信零钱），来自截图识别。

识别失败或 AI 未配置时，把接口返回的 `error` / `warnings` **原样**转述给用户，
不要自行下结论说「模型不支持图片」——先看 `warnings` 具体是哪一种：

| `warnings` 现象 | 原因 | 让用户做什么 |
| --- | --- | --- |
| `模型返回 429：该模型当前访问量过大` | 免费视觉模型高峰限流 | 「设置 → AI 记账」点**获取可用模型**，换成列表里带 ✅ 的另一个模型并保存 |
| `模型返回 400：… type 参数非法，取值范围 ['text']` | 当前配的是纯文本模型（如 `glm-4.7-flash`） | 同上：用「获取可用模型」换成标 ✅ 可读图的模型 |
| `当前模型未开启视觉能力，无法读取截图内容` | 设置页「模型支持图片（视觉）」没勾 | 勾选后保存 |
| `尚未配置 AI 模型…` | 没配模型 | 填接口地址与 API Key → 点「获取可用模型」选一个 → 点「测试连接」 |

**「获取可用模型」**在家账簿「设置 → AI 记账」的模型名称旁边：读取该接口的模型清单，
能读图的标 ✅，选中即自动填入并联动勾选视觉开关。模型名也可以手动填写，不限于清单。
