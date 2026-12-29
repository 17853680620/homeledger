# 流水线部署（NAS / Jenkins）

> [← 返回 README](../README.md)


NAS 上的 Jenkins 流水线走**共享库 `release-pipeline`**（`git@github.com:17853680620/release-pipeline.git`）：
**流程行为都在库里，仓库里的 `Jenkinsfile` 只声明这个项目的配置**（服务名、Harbor 仓库、目标机、静态检查 / 测试 / 安全扫描用哪个 npm 脚本、冒烟脚本、版本一致性脚本、通知凭据；**不配 `staging:` —— 本项目不发预发布环境**）。
要改流程去改共享库；只改本项目就改 `Jenkinsfile`。

阶段顺序（库保证）：

检出 → 静态检查（`npm run lint` + `npm run test:static`）→ 测试（`npm run test`：3 个前置自检 + 全量套件全绿；再 `npm run smoke:browser`：真浏览器走一遍全部页面）→ 构建镜像 → 安全扫描（`npm audit --omit=dev --audit-level=high`，`securityWarnOnly: false`：**高危漏洞会拦住发布**）→ 推 Harbor（`127.0.0.1:5000/homeledger/app:<构建号>-<sha7>`）→ 分支闸门（`branchGate: true`：非 main 分支要人工确认）→ 人工审批（main 分支会被 `when` 条件跳过，推 main 即部署）→ **部署前预检**（`scripts/precheck-orphans.sh`，只读：线上库有悬空引用就中止发布）→ 部署生产（`/volume1/docker/homeledger`，端口 5111）→ 冒烟生产（`scripts/smoke.sh`）→ 版本一致性（`scripts/verify_deploy_state.sh`）→ **失败自动回滚**（`scripts/rollback.sh`：冒烟 / 版本一致性在部署成功之后失败时回退到上一版，回滚前先跑 `scripts/check-rollback-schema.sh`）→ 微信通知

- **不发布 staging**（2026-12-22 起，用户明确）：`Jenkinsfile` 不配 `staging:` 段，库直接跳过「部署 staging / 冒烟（staging）」两个 stage（`when { expression { staging && !dryRun } }`）。NAS 上的 `/volume1/docker/homeledger-staging` 环境（目录 / 容器 / 端口 5211 / 自己的 data）与仓库里的 `deploy/staging/docker-compose.yaml` **已整个删除**；要恢复见 `Jenkinsfile` 里 `staging:` 段上方的注释
- 静态检查 / 第一段测试 / 安全扫描在 `node:22-slim` 容器里跑（先 `npm ci --no-audit --no-fund`），第二段浏览器冒烟在 `mcr.microsoft.com/playwright` 镜像里跑（浏览器已在镜像里）；任何一段失败就中止、不部署
- **安全扫描是硬闸门**：出现 high 级别漏洞时构建会红、不会发版。真被卡住又必须发版时，临时把 `Jenkinsfile` 的 `securityWarnOnly` 改回 `true`，并在当天把漏洞修掉
- **冒烟**（`scripts/smoke.sh`）全程只读，**四条判据**：① 跑的是本项目镜像且 tag 的 **sha 部分**等于本次构建（部署没生效 / 已回滚 / 被别的构建覆盖都会红）；② 容器 `running` + `healthy`（没配 HEALTHCHECK 直接红，不拿 running 充数）；③ 再从宿主侧打一次 `/healthz`（Jenkins 在容器里，`127.0.0.1` 指向的是它自己，所以借 host 网络的帮手容器打）；④ 启动日志里没有「外键迁移失败」（迁移失败只打日志、应用照常启动，容器会 healthy、`/healthz` 会通，只有日志能看出来；读不到日志只警告、不算红）。前三条缺一即红。`IMAGE` / `TAG` / `SMOKE_TARGET` 由库注入，缺一个就红（无法判定 ≠ 通过）
- **版本一致性**（`scripts/verify_deploy_state.sh`）也只读：部署目录里的 `.deploy-state` 必须与本次构建是**同一个提交**（比 TAG 里的 sha 部分，不是完整 TAG —— 同一个提交重复构建时 `remote-deploy.sh` 会跳过重启，容器与状态文件仍停在上一个构建号，镜像内容一致，不该判红）；不是同一个提交判 1，读不到状态文件或没注入 TAG 判 2（无法判定 ≠ 通过）
- **通知**：成功 / 有告警 / 失败 / 中止都往微信发一条，地址在 Jenkins 凭据 `wxpush-webhook` 里，不进 git
- 部署由 `scripts/deploy.sh`（Jenkins 侧）+ `scripts/remote-deploy.sh`（NAS 侧）执行：拉镜像 → 换容器 → 健康检查 → 失败自动回滚到 `.deploy-state` 记的上一版；数据卷 `./data` 不动；部署互斥锁是部署目录里的 `.deploy.lock`
- 触发方式与并发控制也在共享库里（`Jenkinsfile` 不声明）。`Jenkinsfile` 里**没有** `CONFIRM_DEPLOY` / `DRY_RUN` 参数，也没有 `dryRunDefault`；Jenkins job 若还留着旧的 `DRY_RUN` 参数定义，去掉 `dryRunDefault` 后的第一个构建仍可能只构建不部署（`Jenkinsfile` 里有注释）
- 部署目录里有什么、怎么手动回滚：见 `deploy/README.md`
