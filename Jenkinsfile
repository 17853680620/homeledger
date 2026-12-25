// 家账簿 HomeLedger 发布流水线 —— 走**共享库** `release-pipeline`
// （检出 → 静态检查 → 测试 → 构建产物 → 安全扫描 → 推制品库 → 分支闸门 → 人工审批
//   → 部署生产 → 冒烟（生产）→ 版本一致性校验 → 通知）。
//
// 行为都在库里（`git@github.com:17853680620/release-pipeline.git`），这里只声明**这个项目的配置**。
// 与另外两个项目的差别只有配置：单台 NAS 目标机；没有在途付费作业（那个开关不开）；
// 数据库迁移只做**部署前只读预检**（下方 `migrations:` 指向 scripts/precheck-orphans.sh，不改库结构）；
// 静态检查 / 测试 / 安全扫描用本项目自己的 npm 脚本，在 node 容器里跑。
//
// ⚠️ **本项目不发布 staging**（2026-12-22 用户明确）：不配 `staging:` 段，库就把「部署 staging」「冒烟（staging）」
//    两个 stage 直接跳过（库里是 `when { expression { staging && !dryRun } }`，没有就跳过、不假装有）。
//    代价：生产部署前没有预演 —— 静态检查 + 全量 HTTP 套件 + 浏览器冒烟 + 生产冒烟就是全部闸门。
//    NAS 上的 staging 环境（`/volume1/docker/homeledger-staging` 目录 + 容器 + 端口 5211）**已整个删除**，
//    仓库里的 `deploy/staging/docker-compose.yaml` 也一并删了；要恢复见下方注释。
@Library('release-pipeline') _

releasePipeline(
  service: 'homeledger',
  repo:    'homeledger/app',
  harbor:  'harbor-homeledger',
  targets: [[name: 'nas', root: '/volume1/docker', health: 'http://127.0.0.1:5111/healthz']],
  timeoutMinutes: 30,
  // 非 main 分支必须人工确认（防手动构建把分支发到生产）
  branchGate: true,
  // 静态检查 / 测试 / 安全扫描：本项目自己的 npm 脚本（容器里先 npm ci）
  // 镜像钉 sha256（可复现）；各 spec 共用同一个 npm 缓存卷：库支持 `spec.volumes`（→ `docker run -v <卷>:<路径>`，
  // mm-studio #813 实测），依赖不再每次全量下载；package.json / 锁文件有更新时只补那一个包。
  staticCheck:  [image: 'node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e', volumes: ['homeledger-npm-cache:/root/.npm'], cmd: 'npm ci --no-audit --no-fund && npm run lint && npm run test:static'],
  // 测试分两段（库支持 List：每段一个独立容器）：
  //   1) `npm test`：3 个前置自检 + 全量 HTTP 套件 —— 逻辑、数据、接口（套件数与断言数以脚本输出为准，别在这里写死）；
  //   2) 前端冒烟：真浏览器把全部页面各走一遍（另含「提交一笔 / 批量删除」两段交互）—— 抓模板渲染错 / 静态资源 404 / 运行期 JS 异常 / CSP 拦截 / 重复 id。
  //      这些 HTTP 套件一个都抓不到：页面返回 200 不等于浏览器里是好的。
  //      ⚠️ 镜像 tag 必须与 package.json 里的 playwright 版本一致（对不上 launch 直接失败）；
  //      浏览器已在镜像里（/ms-playwright），不需要再 `npx playwright install`。
  tests: [
    [image: 'node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e', volumes: ['homeledger-npm-cache:/root/.npm'], cmd: 'npm ci --no-audit --no-fund && npm run test'],
    [image: 'mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199', volumes: ['homeledger-npm-cache:/root/.npm'], cmd: 'npm ci --no-audit --no-fund && npm run smoke:browser'],
  ],
  securityScan: [image: 'node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e', volumes: ['homeledger-npm-cache:/root/.npm'], cmd: 'npm audit --omit=dev --audit-level=high'],
  // 安全扫描现在是**硬闸门**：高危漏洞会拦住发布（之前接入期只告警）。
  // 现状 `npm audit --omit=dev --audit-level=high` 是 0 漏洞，所以不会立刻拦；
  // 以后出现高危漏洞时，构建会红 —— 这是有意的：宁可发不出去，也不要带着已知高危上线。
  // ⚠️ 如果哪天被这个闸门卡住又必须发版，临时改回 true 并在当天修掉。
  securityWarnOnly: false,
  // ⚠️ **不配 `staging:`** —— 本项目不发预发布环境（见文件头）。
  //    要恢复得三步一起做：① 从 git 历史取回 `deploy/staging/docker-compose.yaml`；
  //    ② 在 NAS 上重建 `/volume1/docker/homeledger-staging`（目录 + 自己的 `data/` + 独立 `.env`，端口 5211）；
  //    ③ 打开下面这段配置。库那边不用改。
  //    staging: [
  //      name:       'nas-staging',
  //      root:       '/volume1/docker',
  //      health:     'http://127.0.0.1:5211/healthz',
  //      service:    'homeledger-staging',
  //      composeDir: 'deploy/staging',
  //    ],
  // 冒烟：容器 running/healthy + 从宿主侧再打一次 /healthz（库不默认 curl —— Jenkins 在容器里）
  smoke:  [script: 'scripts/smoke.sh'],
  // 版本一致性：部署目录里的 .deploy-state 必须与本次构建是**同一个提交**（比 TAG 的 sha 部分，不是完整 TAG；只读）
  verifyVersions: 'scripts/verify_deploy_state.sh',
  migrations: 'scripts/precheck-orphans.sh',
  // 冒烟 / 版本一致性在**部署成功之后**失败时，自动回滚到上一版（库 2026-12-22 新增的可选配置）。
  // 库只负责「按目标机逐台调这个脚本 + 注入 Harbor 凭据」，回滚本身在这里：
  // 读目标机的 .deploy-state.prev（remote-deploy.sh 部署成功时记下的上一版）→ 还原 .bak compose → 重新部署并复查健康。
  // 回滚失败不会把构建变绿：库里 catch 住并明说「线上仍是失败的那一版」。
  rollbackOnFailure: 'scripts/rollback.sh',
  // 通知：成功 / 有告警 / 失败 / 中止都往 wxpush 发一条微信（地址在 Jenkins 凭据里，不进 git）
  notify: [webhookCredential: 'wxpush-webhook'],
  // ⚠️ 这里**不要**再写 `dryRunDefault: true` —— 那是首次接入共享库时用的「强制只构建不部署」，
  //    已验通（#98 / #100）后删掉；留着的话每次推送都只构建、不上线。
  //
  // ⚠️ 去掉之后**下一个构建仍是 dry run**：Jenkins 在调度构建时就取好了参数值（用 job 里存的旧定义
  //    DRY_RUN=true），要等一个**成功的**构建把 job 的默认值改回 false → 所以"去掉保护"要推两次才真部署。
)
