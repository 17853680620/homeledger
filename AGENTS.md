# 家账簿 HomeLedger — ZCode 工作指南

> 这份文件是给 ZCode 的**常驻指令**：在这个仓库里怎么干活、动手前先做什么、哪些不能碰、改完怎么验证、怎么上线、怎么跟用户配合。
> 优先级：用户当前明确指令 > 本文件 > 用户级 `~/.zcode/AGENTS.md` > 技能与 hook 注入的条文。
> 本文件只写**这个项目独有**的约定；通用工程纪律（安全红线、代码风格、Git 基本约定）在用户级 `AGENTS.md`。
> 人读文档：`README.md` 是入口（定位 + 30 秒上手 + 文档索引），细节在 `docs/` 八篇（deployment / features / ai / open-api-and-mcp / security / development / pipeline / faq）；部署目录与回滚细节看 `deploy/README.md`（由流水线同步进部署目录、被脚本与静态自检按章节名引用）。

---

## 1. 项目是什么（够定位就行）

自托管家庭记账：Node.js ≥ 22.13 + Express 4 + EJS 服务端渲染 + `node:sqlite`，CommonJS，生产依赖 7 个，**无前端构建、无原生依赖、单进程**。

- 入口 `server.js` 是装配根；数据全在 `DATA_DIR`（`homeledger.db` + `uploads/`），备份 = 拷走这个目录。
- 三类调用方共用一套内核：网页端（会话 + CSRF）、开放 API（Bearer）、MCP（`POST /api/open/mcp`，36 个工具）。
- 同一个前端还被 Android APK 壳（另一个仓库）与 PWA 复用 —— 改 `public/` 要想到 WebView 里跑着的旧版脚本。

## 2. 范围边界（先划清，别越界）

- **我只负责老端 homeledger（本仓库）**。青账（FastAPI + Vue 3 重写版）、homeledger-android、ecs-nas-setup 都不归我操作，除非用户当次明确要求。
- 但**行为对齐是硬要求**：改任一端的可见行为要同步另一端，并更新契约基线（基线在青账那一侧）。已知的对齐点：
  - MCP 工具集：name / 顺序 / inputSchema / description **不能单方面改**；
  - `.flash` 提示条 markup（`<div class="flash 类型"><span>…`）被青账契约用正则解析，**不能给那个 div 加属性或 class**；
  - 跑契约套件老端侧时 `HL_LEGACY_DATA_DIR` 必须与被测实例的 `DATA_DIR` 一致，否则调度 / 通知用例会假红。
- 不要在老端仓库里加青账的东西，也不要为了对齐去改青账。

## 3. 动手前必须做的

1. 读相关代码 + `docs/` 里对应那一篇 + 本文件；改 EJS 视图先看 `test/selfcheck-static.js` 里对应的护栏断言。
2. `git status` / `git log -5`：本地 main 上**可能有别人未推送的提交**（共享工作区），只推自己的改动要用 git plumbing 造「只含我改动」的 tree。
3. 先定边界：这次必须改什么、明确不碰什么、不顺带重构。
4. 需求有歧义：低风险给默认方案 + 指出分歧继续做；不可逆 / 动线上数据 / 改流水线 / 删用户数据 → 先确认。

## 4. 怎么改代码

依赖方向：`routes → lib → db`；`views` / `public` 只被 routes 渲染；`server.js` 装配。

| 层 | 位置 | 规则 |
|---|---|---|
| 数据 | `src/db.js` | 常规 SQL 只在这里；新增列用 `ensureColumn()`（幂等），不改已发布的建表语句 |
| 内核 | `src/lib/*` | 校验与写入**只写一份**，网页端与开放 API / MCP 共用；失败抛错，不碰 `req` / `res` |
| 入口 | `src/routes/*` | 只做参数解析、鉴权、渲染 / JSON、错误映射；不重复写业务规则 |
| 表现 | `src/views/*.ejs` + `public/` | 视图只输出片段（layout 包装）；前端脚本是渐进增强 |
| 装配 | `server.js` | 中间件顺序敏感（见 §5） |

**必须成对同步的口径**（改一边不改另一边 = 静默坏数据）：

- `db.txnEffects()` ↔ `db.recalcBalances()` 的 SQL 分支 —— 余额是**全量重算**、不是增量维护；写交易 / 账户 / 导入 / 还原后必须重算。
- `src/lib/mcp-tools.js` 的 `MCP_TOOLS` ↔ `src/routes/mcp.js` 的 `registerTool`（静态自检断言一一对应）。
- `src/lib/about.js` 的 `CHANGELOG` / `FEATURES` ↔ `package.json` 版本（静态自检断言一致）—— 改了用户可见功能就同步。
- `test/run-all.js` 的 `SUITES` ↔ 新增的 `test/verify-*.js`（新套件必须登记）。
- `test/frontend-smoke.js` 的 `PAGES` ↔ 新增页面（覆盖面断言会红）。
- `server.js` 的 `SKIP_GLOBAL_BODY` ↔ 新增大包体端点。

**写代码时固定用的口径**：

- 金额一律「分」整数（`amount_cents` + `rate` + `amount_base_cents`），不引入浮点累加；「0 是合法值」的字段用 `strictCents()`，其余用 `parseAmountToCents()`。
- 时间戳统一 `db.nowStr()`（字符串比较口径），不要自己写格式化。
- 领域错误用 `src/lib/errors.js` 的 `notFound()` / `invalid()`；**不要拿中文文案当错误码比较**（文案一改，开放 API 的 404 会静默退化成 400）。
- 开放 API 与 MCP 的错误统一走 `src/lib/api-error.js` 的 `classifyApiError()`（同一故障在两条入口必须同一套 `code` / `status` / `retryable`）；网页端写路由走 `src/lib/route-fail.js`。
- 事务用 `db.tx()`（嵌套自动 SAVEPOINT）；批量写入遇 `isFatalSqliteError()` 必须整批抛出回滚，不能逐行吞掉。
- 新增写接口：对应的 `require*` 中间件 + CSRF + 限流（`src/lib/ratelimit.js`）+ 审计（`auth.audit`）四件都要挂。
- 出站请求（AI / SMTP / 飞书 / Webhook / 流式 ASR）必须过 `util.assertSafeOutboundUrl()` / `assertSafeOutboundHost()`。
- 异步路由：Express 4 不转发 rejection —— 要么自己 `try/catch`，要么 `u.asyncRoute()`，否则请求挂到超时、只在 `unhandledRejection` 留一行。

## 5. 硬约束：这些不能碰

**安全**

- 源码、测试、文档都不写口令 / 令牌 / 密钥；测试口令走 `HL_TEST_ADMIN_PASSWORD`（跑批每次随机）。
- 日志不记查询串、请求体原文、签名 URL 的 `s` / `e`、上游返回体原文。
- 令牌与重置口令的明文只走一次性 Cookie（`hl.once`），不经 session。
- 不新增静默兜底：配置错误、未配模型、没配账本要能说出来，降级必须留痕。

**前端**

- CSP 是 `script-src 'self' 'nonce-…'`：内联 `<script>` 必须自带 `nonce="<%= cspNonce %>"`（现在 19 处），**渲染出口不能自动补 nonce**（那样被注入的脚本也会被补上）；**禁止内联事件处理器**（用 `data-*` 属性 + `app.js` 绑定）；不要给 CSP 加 `unsafe-inline` / `script-src-attr`。
- 内联数据走 `helpers.jsonForScript()`（转义 `<` `>` `&` U+2028/9）。
- 不写 `frame-ancestors` / `X-Frame-Options`（飞牛桌面要 iframe 内嵌，WebView 也要）。
- 改 `public/offline.html` 必须同时改 `public/sw.js` 的 `CACHE` 名。
- `public/js/app.js` 顶层不能碰 DOM / 浏览器全局（`verify-speech-cancel.js` 用 `node:vm` 原样加载它）。

**中间件顺序（三处都有注释或静态断言说明原因）**

- `/healthz` 必须在会话中间件之前；`/api/open` 必须在 `csrfProtect` 之前；大包体解析器必须在鉴权之后。

**流水线与仓库**

- 部署只走 Jenkins 流水线（共享库 `release-pipeline`，`Jenkinsfile` 只声明配置）。**不要**手动构建镜像、不要直接拉远端镜像部署、不要手改 NAS 部署目录里的 `docker-compose.yaml` / `README.md`（会被流水线覆盖）；要改就改仓库里的 `deploy/` 与 `scripts/`。
- 安全扫描是硬闸门（`securityWarnOnly: false`）；真被卡住又必须发版时，临时改回 `true` 并当天修掉。
- 探针容器 `hl-healthz-probe` 不能崩、不能 unhealthy（部署健康检查遍历 compose 全部容器，探针不健康会把正常发布判红回滚）。
- `*.sh` / `Jenkinsfile` / `deploy/*.yaml` / `packaging/fpk/cmd-main` 必须 LF（`.gitattributes` 锁）。
- `data*` 目录不进仓库、不进镜像（`.gitignore` + `.dockerignore`，有静态断言）。
- 流水线必须始终保持「真能部署 + 真能跑回归」：不要为了让某个闸门变绿而关掉检查。

**文档**

- 人读文档要跟着改：改了用户可见功能 / 部署方式 / 目录结构 / 流水线 / 安全口径，就同步 `docs/` 对应那一篇；`README.md` 只放定位、30 秒上手与索引，**不要往里堆细节**。
- `docs/` 里有三句被静态自检钉住：`security.md` 的「加一个单引号做转义」、`open-api-and-mcp.md` 的「幂等键的窗口是 **24 小时**」、`deployment.md` 的「删掉 `homeledger.db-wal`」。改这些句子前先看 `test/selfcheck-static.js`，改完跑 `npm run test:static`。
- `deploy/README.md` 由流水线同步进部署目录，脚本与静态自检都按章节名引用它 —— 内容可以改，**不要改章节名**。

## 6. 改完必须验证（本机就能跑，不需要 Docker）

```
npm run lint            # ESLint 10 扁平配置：只抓会真的出 bug 的写法
npm run test:static     # 静态自检：EJS 编译 / JS 语法 / 版本一致 / 界面约定 / CSP / MCP 目录…
npm test                # 3 个前置自检 + run-all 全量 HTTP 套件（每套件独立实例与数据目录）
npm run smoke:browser   # 真 Chromium 走 25 个页面 + 两段交互
```

**跑之前**

- 确认 **8099 端口空闲**，否则套件会连到残留实例大面积 401（run-all 直接判 `PORT_BUSY`）。
- 跑套件期间**不要改文件**（尤其 EJS 视图）。
- 改 EJS 视图：标签边界要**扫描**确认，不能只靠正则。

**判红时先怀疑环境，再怀疑代码**

- 本机内存紧张或并行跑重负载时 `run-all` 会假红（偶发 `read ECONNRESET`、`exit=127` 零输出）→ 重跑。
- 套件里的 `openDb()` 是只读连接；写库或持锁断言要另开 `DatabaseSync`，且持锁断言在本机 IO 抖动时会让整套崩。
- 写新套件别用全局 `fetch`（Windows 上 `process.exit` 会触发 libuv 断言，把全绿判 RED）；套件只打 `http://127.0.0.1:8099` 的站内相对路径（`harness.localTestUrl` 拒绝完整 URL）；写服务端库只允许 `test/lib/harness.js` 头部列出的那几处。
- 单独复跑套件要带齐 `README.md` 里那串环境变量（`COOKIE_SECURE=false`、`TRUST_PROXY=false`、`HOMELEDGER_GITHUB_REPO=`、`SESSION_SECRET=`、`TZ=Asia/Shanghai`、`HL_TEST_ADMIN_PASSWORD`…）。
- 验流水线那道 `npm audit` 硬闸门要加 `--registry=https://registry.npmjs.org`（本机 npm 配的是镜像，没实现安全公告接口）。
- 单跑 `smoke:browser` 时 playwright 浏览器版本要与 `package.json` 对齐。

**前端改动必须用浏览器实测**：`public/js` 没有浏览器回归，静态字符串断言会放行错误写法。内置浏览器走查的已知限制：截图别用 fullPage、locator 点击会超时、表单提交用 `requestSubmit`、改视口不派发 resize、只差 hash 的跳转不重载、confirm 弹窗会挂住后续调用。

## 7. 提交与上线

- **提交 / 推送只在用户要求时做**（本次会话的授权不跨会话）。
- 提交信息：`type(scope): 中文描述`，一批一件事，不含调试代码。节奏是「修一批 → 提交推送走流水线 → 用真实线上服务做页面 UI 测试」，批与批之间不停下来等确认。
- **推送即部署**（推 main 就触发流水线上线），这是预期行为，不是风险。
- 触发构建只走「推提交 + webhook」；webhook 没触发先等 SCM 轮询兜底，再用 GitHub API 重投。不要指望登录 Jenkins 点界面。
- Jenkins 会把同一窗口的多次推送**合并进一次构建**；上一次构建还在跑时再推，不会进那次构建。
- **推完必须核实真的上线了**：判据是部署目录 `.deploy-state` 里的 sha 是不是刚推的提交（比 sha / tree，不是构建号）—— 与冒烟、版本一致性脚本同口径。
- 先试 `git push`；若在项目目录内被隔离（报 not a git repository），走 GitHub Git Data API 搬提交：
  - 文件内容按 **blob sha** 传（`cat-file blob` → base64 → `/git/blobs` 并断言 sha）；直接内联内容会因工作区 CRLF 与对象库 LF 建出不一致的 tree。
  - 用 `git log -1 --pretty=%T` 拿 tree sha（`HEAD^{tree}` 的 `^` 会被 cmd.exe 吃掉）。
  - 本地 main 含别人未推送提交时，用 git plumbing 造「只含我改动」的 tree（`read-tree` 远端 tree + `hash-object` + `update-index` + `write-tree` + `commit-tree`，文件内容取远端原版再改），推前导出远端 tree 实跑并逐文件校验非空。
  - API 搬运会丢消息末尾换行、留下 sha 分叉的孪生提交，之后本地 push 会被非快进拒绝 —— 判「是否真推上去了」要比 tree，不是比 sha。
- **不要主动做部署前备份或周期性备份**（用户已明确：镜像仓库的历史镜像足够）。

## 8. 线上服务与真实数据

- 任务要动用户真实账本或处理他给的真实文件时，**直接操作线上服务**，不要用本地演示实例顶替。
- 线上核验默认**只读**；核验脚本绝不写数据（曾经差点误删「现金」）。
- 用脚本驱动线上服务：登录后的写请求必须带会话里的 `_csrf`（登录页那张是匿名令牌，绑 `hl.csrf`），cookie 要带全（`hl.sid` + `hl.csrf`），否则 403。
- 断言「外部能不能访问 / 线上跑的是什么」之前**必须实测**（审计日志里的来源 IP ≠ 服务端可达）。
- 需要账号或点界面的 NAS / Jenkins / Harbor 收尾，用户要我**自己用管理员账号做**，不要列成「需要你做」；凭据只从既有渠道取，不写进仓库、日志、文档。
- 不可逆操作（删数据、清空、迁移、批量修复）：先 dry-run 打印目标集合与条数，按调用者本人 + id 逐个核对，命中多条即中止。

## 9. 界面与文案（用户明确要求，别自作主张）

- 输入框**不写 `placeholder`**、文案**不用「例如 / 比如」举例子**（静态自检会红）。
- **不要自动 focus 输入框**（手机上会弹软键盘把面板顶掉一半）；焦点给容器，例外是 `#form-error`。
- 界面要「去 AI 化」：不要一眼看上去像模板生成的。
- 不用的页面 / 接口直接删掉，不要以「留着以防万一」为由保留。
- 语音交互是微信式「按住 说话」整条大按钮；松手 / 打断监听必须挂 `window`（浮层会盖住按钮）；静音不上传（模型会凭空出字）。
- 改 `public/` 要想到 APK 的 WebView 与 7 天静态缓存（版本戳 `assetV` 会自动失效，但别指望用户立刻刷新）。

## 10. 这个环境里的坑（Windows / Git Bash）

- 后台起的 node / python 用 `kill $!` 杀不掉：按监听端口找 PID 再 `taskkill //PID //F`，否则下次起服务 `EADDRINUSE`、测试打到旧实例。
- 用 `node -e` / heredoc 往文件里写含正则的代码，反斜杠会被多层转义吃掉（`\d` 变成 `d`）且语法检查照样通过：写完必须回读，或改用 Edit / Write（Edit / Write 要求先用 Read 读过该文件）。
- `grep` 排除路径时反斜杠会让过滤失效（git/grep 输出 `src\db.js`，`grep -v "^src/db.js"` 过滤不掉）：删导出或死代码前用能匹配反斜杠的写法，或用 node 脚本比对。
- `node:sqlite` 里把数字参数拼进 LIKE 模式（`'%x' || ? || 'y'`）一条都匹配不到：模式要在 JS 里拼好再绑一个参数。
- 本机到 GitHub / Jenkins 会间歇断连；NAS 上没有 git 二进制，也读不到别的流水线的 Jenkinsfile。

## 11. 跟用户沟通

- 结论先行、通俗易懂（先讲大白话，术语只在必须时出现并当场解释）；不客套、不重复用户已知信息。
- 长任务（流水线构建、部署、跑套件）**主动报进度与预计剩余时间**，别等用户来问。
- 用户问「麻烦不 / 合理性 / 给个方案」这类评估选型问题：给详细分析 + 方案清单 + 需要他拍板的决策点，**不要动代码也不要替他决定**（他明说「按你觉得合适的方式做」时除外）。
- 被授权卡住时不要只重复「等你授权」：给出可复制的回复，且授权范围内的零风险改进直接做完。
- 改完回复四段：改了什么 · 验证了什么 · 未验证或仍有风险 · 明确没碰的范围。
- 现在是开发测试阶段：已就绪的收尾不要拿「等线上稳定几次」压着；但删用户数据、改回滚拦截行为、改流水线要先拍板。

## 12. 已定死、不要重新论证或重提的决定

- 报销口径、外币订阅汇率、APK 签名与版本号、帮手镜像只警告不拦、原图签名链接 TTL 7 天、不加 autoheal 侧车 —— 都已拍板保留现状。
- 共享库 DRY_RUN 保持原样、两端都不加 inflightCheck；「先迁移再部署」三步走已全部上线 —— 别重新论证。
- 运行时健康告警走随应用部署的探针容器 `hl-healthz-probe`（告警走部署 `.env` 的 `ALERT_WEBHOOK_URL`）；NAS 上装不了普通用户 crontab，root crontab 与 Kuma 探针数被门禁断言 —— 别再想用 cron / Kuma 做告警。
- 通知去重：判「某期漏发」前先按 `periodRange` 算键（周报发的是上一周、键也是上一周）；调度入口在 `server.js` 的 `initScheduler` extra 里（只 grep `scheduler.js` 会误判没人发）。
- 语音：本地流式（sherpa-onnx）默认，可切成模型服务；MiniMax 只有「上传音频 → 转文字」，没有实时识别，且对几乎无声的音频会凭空出字。
- MCP 端点本身已验证正常（36 个工具、ping / tools/call 成功、吊销后 401）；微信记账那条链路的卡点在 Octop 连接器，不在家账簿侧，别再从家账簿排查。
- 2026 两份全年账单是测试数据，已全部导入并验证完；账单**每一行都要入库**（不接受跳过，也不接受把补记留给用户）。

## 13. 附：会改变行为的关键常量（改之前先看这里）

| 事实 | 值 / 位置 |
|---|---|
| 交易类型 / 账户类型 | `db.js` 的 `TXN_TYPES`（14）/ `ACCOUNT_TYPES`（15），全站从这两张表取 |
| 金额上限 | `MAX_AMOUNT_CENTS = 1e15`（`lib/txn.js`）；折算后为 0 判非法 |
| 余额 | `db.recalcBalances(ledgerId)` 全量重算、幂等 |
| schema 版本 | `SCHEMA_VERSION = 3` 写进 `PRAGMA user_version`；外键迁移失败**不**写新版本 |
| 会话 | `hl.sid`，SQLite 存储，30 天 rolling，SameSite=Lax；匿名会话 2 小时不续期 |
| AI 草稿 | 站内 `ai_confirms` 指纹 10 分钟窗口；开放 API `ai_drafts` 30 分钟 TTL、只能用一次、重放上次结果 |
| AI 熔断 | 连续 5 次瞬态失败 → 冷却 60 秒；在途上限 8；期间降级为规则解析 |
| AI 规则引擎 | 只认文字、不换汇率、`confidence` 0.45、单次最多 50 笔 |
| 附件 | 单张 8MB、单次 6 张、单账本 2GB；孤儿 30 天（留档 90 天）；签名链接 7 天 |
| 语音 | 整段 ≤ 10MB；静音 RMS < 0.008 不请求上游；流式会话全局 20 / 单用户 2 / 90 秒回收 |
| 调度 | 启动 3 秒跑第一轮，之后每 30 分钟；补扣单轮 12 期、跨轮只补 90 天内 |
| 通知 | `digest_runs` `UNIQUE(freq, period_key, ledger_id)`；同一期最多 3 次；`sending` 也算已处理 |
| 请求体 | 全局 4MB、匿名入口 64KB、`/api/open` 普通端点 1MB、大包体端点 72MB |
| MCP | 36 个工具；`mcp.enabled` 默认关；`mcp.tools` 白名单是「只允许勾选的」 |

易漂移的值（套件数、断言数、镜像 tag、构建号、版本号）不要在文档里写死，以脚本输出与 `.deploy-state` 为准。
