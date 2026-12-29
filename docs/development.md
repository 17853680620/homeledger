# 目录结构与回归测试

> [← 返回 README](../README.md)

## 目录结构

```
homeledger/
├── server.js               # 入口：初始化、中间件、路由挂载、优雅关闭
├── package.json            # 7 个生产依赖（ejs / express / express-session / nodemailer / zod / @modelcontextprotocol/server / @modelcontextprotocol/node）+ scripts
├── package-lock.json       # 锁版本（生产 88 个包 + 开发 86 个，npm ci 按它装）
├── .env.example            # 环境变量模板
├── eslint.config.js        # ESLint 扁平配置（服务端 / 脚本 / 测试 与 浏览器脚本分开）
├── .gitattributes          # 换行符：*.sh / Jenkinsfile / deploy/*.yaml / packaging/fpk/cmd-main 一律 LF
├── src/
│   ├── db.js               # 建表、种子数据、预编译语句、余额重算引擎
│   ├── lib/
│   │   ├── auth.js         # scrypt 哈希、会话存储、权限、CSRF、审计、通知
│   │   ├── txn.js          # 交易写入/查询/统计聚合
│   │   ├── ai.js           # 双引擎 AI（大模型 + 关键词规则）
│   │   ├── asr.js          # 语音转文字：录音上传给模型服务（/speech_to_text）
│   │   ├── asr-stream.js   # 本地流式语音识别（自建 sherpa-onnx 服务）的会话桥接
│   │   ├── attachments.js  # 账单截图存档、签名链接、/uploads 读取守卫
│   │   ├── subscriptions.js# 订阅扣费：周期生成、摊平月均、到期提醒
│   │   ├── importers.js    # 支付宝/微信/通用 CSV 与 Excel 解析与入库
│   │   ├── xlsx.js         # 极简 xlsx 读取（微信账单实际是 Excel）
│   │   ├── import-preview.js # 账单导入预览拼装（网页端预览用）
│   │   ├── mcp-tools.js    # MCP 工具目录与勾选解析
│   │   ├── accounts.js     # 账户读写核心（网页端与开放 API 共用）
│   │   ├── planning.js     # 预算 / 周期账单 / 借贷 / 储蓄目标的写入核心
│   │   ├── import-flow.js  # 账单导入的「预览 → 确认」流程（网页端与开放 API 共用）
│   │   ├── charts.js       # 服务端 SVG 图表引擎
│   │   ├── scheduler.js    # 周期账单、订阅扣费、预算预警、到期提醒
│   │   ├── about.js        # 关于页数据（仓库地址、版本日志）
│   │   ├── env.js          # 启动时加载 .env
│   │   ├── formdata.js     # 表单下拉数据
│   │   ├── ratelimit.js    # 进程内限流（开放 API 按令牌 / AI 接口按用户）
│   │   ├── notify/         # 通知推送：渠道适配器（邮箱 / 飞书 / Webhook）、账单小结的汇总与渲染、到点发送
│   │   └── util.js         # 金额/日期/转义/输入校验工具
│   ├── routes/             # auth / dashboard / transactions / accounts / planning / subscriptions / ai / reports / admin / notify / about / openapi / mcp
│   └── views/              # EJS 模板（含 layout 布局与 partials）
├── public/                 # css / js / manifest（PWA）
├── scripts/                # reset-password.js 密码重置 / seed-demo.js 演示数据 / deploy.sh + remote-deploy.sh 流水线部署 / smoke.sh 部署后冒烟 / verify_deploy_state.sh 版本一致性校验 / precheck-orphans.sh 部署前只读预检 / rollback.sh 失败自动回滚 + check-rollback-schema.sh 回滚前库版本校验
├── deploy/                 # NAS 部署描述：docker-compose.yaml（生产）+ README.md 部署目录说明
├── packaging/fpk/          # 飞牛 fnOS .fpk 打包（build-fpk.sh / make-fpk.py / cmd-main）
├── Jenkinsfile             # 唯一的 CI/CD：只声明本项目配置，流程行为在共享库 release-pipeline
├── openclaw-skill/         # 小龙虾自动记账技能（对接开放 API）
├── test/                   # 回归套件（verify-*.js）+ 一键跑批 run-all.js + 静态自检 selfcheck-static.js + 前端冒烟 frontend-smoke.js + 共用客户端 lib/harness.js + fixtures/
├── data/                   # 运行时生成（被 .gitignore 忽略）：SQLite 数据库 + 上传的附件，备份就拷这个
├── Dockerfile              # 运行时镜像（npm ci 按锁文件装依赖）
├── .dockerignore           # 构建镜像时排除的文件
└── docker-compose.yml      # 本地 / 自建部署用（build: .）
```

## 回归测试

改完代码提交前跑一遍（每个套件自动起独立实例、独立数据目录，互不污染）：

```bash
npm run lint                   # ESLint（扁平配置，服务端 / 浏览器分开），0 违规即通过
npm test                       # 先跑 3 个前置自检（语音取消 / 外键迁移 / 出站地址闸门），再跑全量 HTTP 套件，全绿即通过
node test/selfcheck-static.js  # 静态自检：模板编译 / JS 语法 / 版本一致性 / 悬空引用 / 遗留文件与忽略规则（等价于 npm run test:static）
npm run smoke:browser          # 前端冒烟：真 Chromium 登录后把全部页面各走一遍，再真实提交一笔、批量删除一笔（首次要 npx playwright install chromium）
```

跑批每次随机生成管理员口令并通过环境变量 `HL_TEST_ADMIN_PASSWORD` 传给服务实例与套件，源码里不写口令。
跑批还会显式覆盖 5 个环境变量（`COOKIE_SECURE=false`、`TRUST_PROXY=false`、`HOMELEDGER_GITHUB_REPO=`、`SESSION_SECRET=`、`TZ=Asia/Shanghai`）——宿主环境里带着它们会让套件假红（例如 `COOKIE_SECURE=true` 时 HTTP 下会话 Cookie 不落库，全部套件会登录失败；时区不钉死则跨日 / 账单日边界的断言在 CI（UTC）与生产（`Asia/Shanghai`）差 8 小时）。单独复跑时管理员用户名也走环境变量 `HL_TEST_ADMIN_USER`（缺省 `admin`），口令 `HL_TEST_ADMIN_PASSWORD` 必填。
单独复跑某个套件时要把这些一起带上，否则跑批能过、单跑会红：

```bash
PORT=8099 HOST=127.0.0.1 DATA_DIR=<repo>/data-verify ADMIN_USER=admin ADMIN_PASSWORD=*** ALLOW_REGISTER=true \
  COOKIE_SECURE=false TRUST_PROXY=false HOMELEDGER_GITHUB_REPO= SESSION_SECRET= TZ=Asia/Shanghai node server.js
# 另开一个终端
HL_TEST_ADMIN_PASSWORD=*** DATA_DIR=<repo>/data-verify node test/verify-xxx.js
```
