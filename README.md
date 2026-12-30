# 📒 家账簿 HomeLedger

**自托管的家庭记账系统**：网页手动记账 + AI 截图/文本/语音自动记账 + 开放 API 与 MCP 对接 AI 助手和聊天机器人，所有账目数据都留在你自己的 NAS / 服务器上。

- **全类型记账**：支出 / 收入 / 转账 / 借贷 / 投资 / 报销 / 退款等 14 种交易类型、15 种账户、239 个内置分类，支持多币种与 AA 分账
- **AI 自动记账**：发一张账单截图或说一句话，自动识别分类、账户、金额后入库，账单原图随记录存档；未配置模型时内置规则引擎兜底，纯离线可用
- **家庭共享**：多账本、邀请码加入、四档成员角色、报表按成员拆分
- **理财规划**：预算、周期账单、订阅扣费、借贷台账、储蓄目标，到期与超支自动提醒
- **报表图表**：收支趋势、净资产曲线、分类构成、每日与星期分布，服务端 SVG 渲染、完全离线
- **部署简单**：`docker compose up -d` 一条命令跑通；也支持 `npm start` 直接运行与飞牛 fnOS 原生应用包（.fpk）；单文件 SQLite，备份 = 拷贝 `data/` 目录

技术形态：Node.js ≥ 22.13 / Express / EJS / `node:sqlite`（Node 内置，无需编译），纯后端服务端渲染，零原生依赖，不依赖任何前端构建工具。

---

## 30 秒上手

```bash
git clone https://github.com/17853680620/homeledger.git
cd homeledger
docker compose up -d          # 仓库自带 docker-compose.yml（build: . 本地构建）
```

打开 `http://<NAS或服务器的IP>:5111`，按引导创建管理员（**没有内置默认账号**）。

> **本仓库不发布预构建镜像。** 镜像由 NAS 上的 Jenkins 流水线构建并推到本机 Harbor（见 [流水线部署](docs/pipeline.md)），
> 所以这里统一**从源码构建**：需要机器上有 Git 与 Docker。
> （上游项目在 GHCR 上有镜像，但那是上游代码，不含本仓库的修复，别直接拉来用。）

> **数据目录属主要对得上**：镜像里是 `USER node`（UID 1000），而 `./data` 若由 Docker 守护进程自动创建，属主是 `root:root`、权限 0755，容器写不进去、启动会失败。二选一：
> - 先手动建目录并授权：`mkdir -p data && sudo chown -R 1000:1000 data`
> - 或在 `docker-compose.yml` 里加一行 `user: "0:0"`（容器以 root 运行，与流水线部署的 `deploy/docker-compose.yaml` 一致）
>
> 已有数据目录时（升级、迁移），按现有目录的属主选上面其中一种即可，不要改目录属主以免数据库文件读写异常。

纯 Docker、`npm start` 源码运行、飞牛 fnOS `.fpk`、环境变量与首次启动的完整说明都在 [部署与运维](docs/deployment.md)。

---

## 文档

| 文档 | 内容 |
| --- | --- |
| [部署与运维](docs/deployment.md) | Docker / Compose / 源码运行 / 飞牛 `.fpk`、首次启动与环境变量、备份与迁移、换库脚本 |
| [功能一览](docs/features.md) | 记账内核、AI 记账、家庭共享、规划与提醒、报表与图表、数据进出 |
| [配置 AI 识别](docs/ai.md) | 接口地址 / Key / 模型名、视觉开关、可用模型列表、常见报错 |
| [MCP 与开放 API](docs/open-api-and-mcp.md) | 36 个 MCP 工具、REST 端点一览、令牌与限流、小龙虾（OpenClaw）技能 |
| [安全说明](docs/security.md) | 口令与会话、CSRF、登录限流、反代与 `TRUST_PROXY`、导出转义 |
| [目录结构与回归测试](docs/development.md) | 源码地图、本地跑 lint / 静态自检 / 全量回归 / 浏览器冒烟 |
| [流水线部署（NAS / Jenkins）](docs/pipeline.md) | 共享库阶段顺序、各项闸门、生产冒烟与版本一致性、失败自动回滚 |
| [常见问题](docs/faq.md) | 端口占用、忘记管理员密码、导入后余额不对、截图识别失败 |

给 AI 代理的工程指南（架构与依赖方向、硬约束、验证与上线流程）在 [AGENTS.md](AGENTS.md)。

---

## 常用命令

```bash
npm ci                  # 按锁文件装依赖（生产 7 个直接依赖，无原生编译）
npm start               # 本地跑起来：http://localhost:5111
npm run lint            # ESLint（扁平配置，服务端 / 浏览器分开）
npm run test:static     # 静态自检：模板编译 / JS 语法 / 版本一致 / 界面约定 / CSP …
npm test                # 3 个前置自检 + 全量 HTTP 回归套件
npm run smoke:browser   # 真 Chromium 把全部页面走一遍 + 两段真实交互
```

跑回归前确认 **8099 端口空闲**；单独复跑某个套件要带齐环境变量，细节与常见假红见 [目录结构与回归测试](docs/development.md)。

---

## 目录速览

```
server.js   入口（装配根）                     src/      db.js + lib/ + routes/ + views/
public/     css / js / PWA 清单                test/     回归套件 + 跑批 + 静态自检 + 浏览器冒烟
scripts/    部署 / 回滚 / 冒烟 / 换库 / 重置口令  deploy/   生产 compose 与部署目录说明
probe/      外部健康探针容器                    docs/     上表各篇
```

完整目录树（含每个文件的职责）见 [目录结构与回归测试](docs/development.md)。
