# 家账簿部署目录

> NAS：`/volume1/docker/homeledger`

这个目录**只放运行必需的东西**。跑起来的是 Harbor 里的镜像，不是这里的任何文件 → 改这里的代码不会生效。

| 条目 | 说明 |
|---|---|
| `docker-compose.yaml` | **由流水线同步**过来。别手改——下次发版会被覆盖；确实要改的放 `docker-compose.override.yaml`（流水线不动它，`docker compose` 会自动合并） |
| `README.md` | 本文件。**同样由流水线同步**过来（`scripts/deploy.sh` 把仓库里的 `deploy/README.md` 拷进部署目录），别手改 |
| `.env` | 运行时环境变量（含凭据，600 权限，不进 git）：`SESSION_SECRET`、`ADMIN_USER`、`ADMIN_PASSWORD` 等；可选 `TRUST_PROXY`（反代跳数，不配 = 不信任 XFF，登录限流按直连 IP 算）、`TZ`（不写就沿用镜像的 Asia/Shanghai）、`RUN_AS_USER`（见下文「容器运行身份」）。⚠️ compose 用 `env_file` 注入**整份** .env：只给脚本用的口令（如 `SEED_ADMIN_PASSWORD` / `RESET_PASSWORD`）不要放进来 |
| `data/` | **唯一的数据卷**（容器挂载到 `/data`）：`homeledger.db` 与 `uploads/` 账单截图。**备份就是拷这个目录** |
| `.deploy-state` | 当前部署版本（`<构建号>-<sha7>`）。**只有部署成功才写**（`scripts/remote-deploy.sh` 健康检查通过后写入）；手动回滚时既要读它、也要改它（见下） |
| `.deploy-state.prev` | **上一版**（本次部署成功时把原来的 `.deploy-state` 挪到这里；**只在本次 tag 与上一版不同时才写** —— 同 tag 重复部署不会把它写成与自己相同的值，否则下一次自动回滚会变成「原地重建还报成功」）。冒烟 / 版本一致性是在部署成功**之后**才失败的，那时 `.deploy-state` 已经是坏版本 —— `scripts/rollback.sh` 靠这个文件知道该退回哪一版 |
| `.deploy.lock` | **部署互斥锁**（`scripts/remote-deploy.sh` 的 flock 用）。必须放这里：NAS 的部署跑在 `docker run --rm` 的帮手容器里，那个容器没挂 /tmp |
| `.docker-compose.yaml.bak` | 上一次部署前的 compose（回滚基准） |

部署脚本**不在这个目录里**：`scripts/deploy.sh` 每次部署时把 `remote-deploy.sh` 拷进帮手容器的 `/tmp` 执行，跑完不留。

## 流水线用到的仓库脚本（都不在部署目录里）

| 脚本 | 干什么 |
|---|---|
| `scripts/deploy.sh` | Jenkins 侧编排：暂存 compose 与本 README、起帮手容器、显式登录 Harbor；**compose 的备份与覆盖交给 `remote-deploy.sh` 在锁内做**（通过 `STAGE_COMPOSE` 告诉它暂存的新版在哪） |
| `scripts/remote-deploy.sh` | NAS 侧：拿部署锁 → **在锁内备份旧 compose 到 `.docker-compose.yaml.bak` 并换成暂存的新版**（回滚路径不传 `STAGE_COMPOSE`，不会碰 `.bak`）→ 拉镜像 → 换容器 → 健康检查 → 失败自动回滚到 `.deploy-state` 记的上一版；**成功才写 `.deploy-state`**（并把原来的挪进 `.deploy-state.prev`） |
| `scripts/rollback.sh` | Jenkins 侧编排：冒烟 / 版本一致性在**部署成功之后**失败时由共享库的 `rollbackOnFailure` 调起 —— **先拿部署锁**（读 `.deploy-state.prev`、还原 `.docker-compose.yaml.bak` 都在锁内做，否则与并发部署交错会读到过期的上一版、或把 `.bak` 覆盖成新部署刚写好的 compose）、读目标机的 `.deploy-state.prev`、**先跑 `check-rollback-schema.sh`**、还原 `.docker-compose.yaml.bak`、用上一版的 tag 重新走一遍 `remote-deploy.sh`（关掉二次回滚；锁的 fd 传下去，`DEPLOY_LOCK_ALREADY_HELD=1` 让它不再重复 flock）。回滚失败不会让构建变绿，库里会明说「线上仍是失败的那一版」 |
| `scripts/check-rollback-schema.sh` | 回滚前的 schema 校验（**只读**，在帮手容器里跑）：回滚只换镜像、不回库结构，库里已跑过更新的迁移时回旧镜像会坏（删除路径被外键拦住）。只在**能明确判定「库 user_version > 目标镜像 SCHEMA_VERSION」**时 exit 3 拦住自动回滚；读不到库 / 读不到镜像常量 / 版本兼容都放行（exit 0）—— 回滚是救火动作，误拦比漏拦更糟 |
| `scripts/smoke.sh` | 部署后冒烟（**只读**），四条判据：① 跑的是本项目镜像且 tag 的 sha 部分等于本次构建（部署没生效 / 已回滚会红）；② 容器 `running` + `healthy`（没配 HEALTHCHECK 直接红）；③ 从宿主侧再打一次 `/healthz`；④ 启动日志里没有「外键迁移失败」（迁移失败只打日志、应用照常启动，容器会 healthy、/healthz 会通，只有日志能看出来；读不到日志只警告不算红）。前三项缺一即红，**只在生产跑一次**（流水线已不发布 staging） |
| `scripts/precheck-orphans.sh` | 部署前预检（**只读**）：数「NOT NULL 外键列」上的悬空行 —— 有就中止发布（exit 1），预检做不下去也中止（exit 2）；线上容器不存在（首次部署）或没在跑则跳过放行。查两类外键：库里现有的（从线上库自己的 schema 推导）+ **本次要补的**（从 `src/db.js` 的 `FOREIGN_KEYS` 解析，库里的现状查不到「还没迁移的新外键」，而那正是这个预检要防的）；列可空 / 表不在库里等列进「未检查」并说明原因。**解析不用 node**（Jenkins 代理上没有 node，用 `sed` / `grep` / `paste` 解析）；解析出 0 条、或「条目行数 ≠ 解析条数」都按「判据没生效」中止发布（确认无误可设 `PRECHECK_ALLOW_NO_PENDING=1` 放行）—— 原来解析失败会静默传空数组，闸门空跑还打「预检通过」 |
| `scripts/verify_deploy_state.sh` | 版本一致性（**只读**）：线上必须与本次构建是**同一个提交**（比 sha 部分，不是完整 TAG —— 同 sha 重复构建会跳过重启，状态文件仍停在上一个构建号，镜像内容一致不算红）。**以容器实际跑的镜像为准**：`.deploy-state` 只是它的记录，读不到状态文件或记的是旧值时看容器镜像（与 `smoke.sh` 同一口径）—— 原来读不到状态文件就判「无法判定」，库会把它当部署后失败、把一次健康部署回滚到上上版。不是同一个提交判 1，读不到且容器也不是本次镜像判 2 |

流程本身在**共享库 `release-pipeline`**（`git@github.com:17853680620/release-pipeline.git`）：阶段顺序、触发与并发控制都在库里，仓库的 `Jenkinsfile` 只声明这个项目的配置。

## 想改代码？

去**仓库**（`git@github.com:17853680620/homeledger.git`）改 → push → 流水线构建镜像 → 部署到这里。
部署目录里不放源码。

## 手动回滚到指定版本

镜像地址固定为 Harbor 的 `127.0.0.1:5000/homeledger/app`，tag 形如 `<构建号>-<sha7>`。
compose 里的 `IMAGE` / `TAG` 是必填注入项（没有默认值），所以必须显式带上再 `up`。

⚠️ **别用 `TAG="$(cat .deploy-state)"`**：`.deploy-state` 记的就是**当前线上版本**（部署成功才写），
拿它再 `up` 一次只是把现役版本重建一遍，**不是回滚**。真回滚要自己从 Harbor 挑一个旧 tag，**并且把 `.deploy-state` 一起改掉**。

⚠️ **手动回滚前先拿部署锁**（在部署目录里 `exec 9>.deploy.lock && flock 9`）：流水线部署现在在**锁内**备份 / 覆盖 compose，
手动回滚在锁外改 compose 与 `.deploy-state` 的话，两者交错会让回滚基准错一版。

⚠️⚠️ **2026-12-24 起（v1.4.1，提交 `650d4f3`）：库结构升到 schema 2（22 张表补了 43 条真外键）——回滚到 1.4.0 及更早的镜像会出问题。**
迁移是幂等的单向门：旧镜像启动时不会把外键拆掉，于是**旧代码的删除路径会被外键拦住**——
最典型的是「硬删用户」（旧代码直接 `DELETE FROM users`，新代码先迁引用）与「删账本」（旧代码的删表顺序与 RESTRICT 冲突）。
回滚前先确认要回的那一版是否已经带上外键；真要退到更早的版本，**仓库里没有拆外键的脚本或步骤**（`src/db.js` 的「真外键」段只有加外键的迁移），
只能手工把带外键的表重建一遍，或者接受「硬删用户 / 删账本 / 删被订阅引用的分类会报错」这一点（记账、报表、导入导出不受影响）。

⚠️ **schema 3（`audit_logs.ledger_id` 的删除策略从 CASCADE 改成 SET NULL）**：`src/db.js` 的 `SCHEMA_VERSION` 是 3。
回滚到 schema 2 的镜像时，审计表的外键策略不同（删账本会连带删掉审计行 vs 保留并置空）——
`scripts/check-rollback-schema.sh` 只比版本号与外键条数，不会拦这种「同条数、不同策略」的差异；
回滚后如果发现审计行行为与预期不同，先看这一条。

**迁移失败不是事故**：整批重建包在一个事务里，失败就整批回滚、库保持原结构、应用照常起来（只是没有外键），下次启动会再试。

**迁移唯一会删数据的地方**：NOT NULL 列上的悬空引用（指向已不存在的父行）只能删行才加得上外键。默认遇到就**中止整批迁移**，
并把表名、列名、行数与 rowid 样本打进日志；确认这些行可以删掉，才设 `HL_FK_DROP_ORPHANS=true` 重启。删掉的行不会自己回来。

```bash
cd /volume1/docker/homeledger

# 1. 先拿部署锁（见上面的警告：流水线在锁内备份 / 覆盖 compose，锁外改会让回滚基准错一版），再看当前版本
exec 9>.deploy.lock && flock 9
cat .deploy-state

# 2. 选一个 Harbor 里已有的旧 tag，先拉下来（本地没有就拉；Harbor 要登录时用 docker login，口令别写进命令行）
OLD_TAG=101-abc1234
docker pull "127.0.0.1:5000/homeledger/app:${OLD_TAG}"

# 3. 换容器
IMAGE=127.0.0.1:5000/homeledger/app TAG="${OLD_TAG}" docker compose up -d

# 4. 验证：容器 healthy + /healthz 通
#    （裸跑 `docker compose ps` 会因为缺 IMAGE / TAG 直接报错 —— compose 的 image 是必填注入项；
#      查状态用 docker ps，或把 IMAGE / TAG 一起带上）
docker ps --filter 'name=^/homeledger$' --format '{{.Names}}  {{.Image}}  {{.Status}}'
curl -fsS -m 15 http://127.0.0.1:5111/healthz

# 5. 健康检查通过后，把版本写回 .deploy-state（顺序别反：没验证过就写，等于谎报线上版本）
printf '%s' "${OLD_TAG}" > .deploy-state.tmp && mv -f .deploy-state.tmp .deploy-state
cat .deploy-state
```

**第 5 步不能省**：不写回的话 `.deploy-state` 还记着那个坏版本 —— 下一次自动部署失败时 `remote-deploy.sh` 会按它「自动回滚」把坏版本再拉回来；
同 sha 跳过逻辑也会误判（以为线上还跑着那个 sha，直接跳过重启）。`.deploy-state` 是「线上真正在跑哪个版本」的唯一记录。

`.docker-compose.yaml.bak` 只是「上一次部署前的 compose 文件」备份，**不含版本信息**，单独拿它 `docker compose up -d`
会因为缺 `IMAGE`/`TAG` 直接报错。**它不一定与现役的 `docker-compose.yaml` 相同**：本次发版改过 compose 时它是**上一版**的
compose（自动回滚正是靠它把 compose 一起退回去）；只有 compose 没变的发版才与现役那份相同。
首次部署（还没有 `.deploy-state`）时没有可回滚的版本，只能手动指定一个 Harbor 里已有的 tag。

## staging —— 已整个删除（2026-12-22）

用户 2026-12-22 明确「当前项目不用发布 staging 预发布环境」，随后要求「整个删掉」：

- `Jenkinsfile` 不配 `staging:` 段 → 库跳过「部署 staging / 冒烟（staging）」两个 stage（构建 #106 实测两段都是 `skipped due to when conditional`）
- NAS 上 `/volume1/docker/homeledger-staging`（目录 + 容器 `homeledger-staging` + 网络 `homeledger-staging_default` + 它自己的 `data/` 与 `.env`，共 360K）已删除
- 仓库里的 `deploy/staging/docker-compose.yaml` 也一并删了

要恢复：`Jenkinsfile` 里 `staging:` 段上方写了三步（从 git 历史取回 compose 文件 → 在 NAS 重建目录 / `data/` / `.env` → 打开配置）。库那边不用改。

下面这张对照表留着，是因为**万一以后再起 staging，四样必须都不同**（少一样就是拿 staging 覆盖生产）：

| 条目 | 生产 | staging |
|---|---|---|
| 部署目录 | `/volume1/docker/homeledger` | `/volume1/docker/homeledger-staging` |
| 容器名 | `homeledger` | `homeledger-staging` |
| 端口 | `5111` | `5211`（**只在内网**，没有公网入口 / Kuma 探针） |
| 数据 | `data/`（SQLite `homeledger.db`） | 自己的 `data/`（**绝不能与生产共用** —— 单文件库，共用 = 直接写坏生产） |
| `.env` | 生产密钥 | 独立随机密钥（`SESSION_SECRET` 与生产不同，否则两边 session 可互相伪造） |

## 容器运行身份（非 root）

**现网已经是非 root**：2026-12-22 起线上容器以 UID 1000 运行 —— 部署目录的 `.env` 里有
`RUN_AS_USER=1000:1000`，`data/`（数据库文件、-wal/-shm 与 uploads/）属主已 `chown` 成 1000:1000。
仓库里的 compose 写成 `user: "${RUN_AS_USER:-0:0}"`：**默认值仍是 root**（新机器上不改也不会起不来），
线上靠 `.env` 里那一行切到非 root —— 换机器 / 重建部署目录 / 恢复 `.env` 时**别把这一行与 data 属主弄丢**：
以 root 跑时新写的文件属主会变回 root，之后再切回 1000 就写不进去（`PRAGMA journal_mode = WAL` 报 readonly），
部署与回滚都会起不来。

要在一台新机器上切到非 root，两步（顺序不能反）：

```bash
# 1. 先把宿主数据目录交给 1000:1000（数据库文件、-wal/-shm 与 uploads/ 一起，递归）
sudo chown -R 1000:1000 /volume1/docker/homeledger/data

# 2. 再在**部署目录**的 .env 里加一行（.env 是 600 root，流水线不会覆盖它）
echo 'RUN_AS_USER=1000:1000' | sudo tee -a /volume1/docker/homeledger/.env
```

下次流水线部署就会以 UID 1000 起容器。**回滚**只要把那一行删掉（属主不用改回去，root 照样能写）。

- 只写 `RUN_AS_USER`、不改属主 → 容器以 UID 1000 跑，对着 `root:root` 的 `./data` 写不进去，**启动直接失败**
- 只改属主、不写 `RUN_AS_USER` → 容器仍以 root 跑，加固没生效（白改）
- 以后若再起 staging：同一套约定，各自的 `data/` 各自 `chown`，**别把 staging 的 data 指到生产目录**
- 改完请在 NAS 上确认一次：`docker compose ps` 起来是 `Up ... (healthy)`，且 `/healthz` 200 —— 写不进去时容器会直接退出，不会"看起来正常"

## 帮手镜像（jenkins-jenkins:latest）

5 个部署脚本（deploy / rollback / smoke / precheck-orphans / verify_deploy_state）都用同一个帮手容器镜像跑 NAS 侧的命令。
它是 NAS 应用商店自建镜像（自带 docker CLI；官方 jenkins/jenkins 没有 docker 命令），**没有 RepoDigest，钉不了 digest**。

NAS 应用商店更新 `:latest` 会同时换掉这 5 条路径的 docker CLI 与 entrypoint —— 多数情况让部署变红（可见），
少数情况可能假绿（`smoke.sh` 靠镜像里的 HEALTHCHECK 当判据、`deploy.sh` 靠它的 entrypoint）。
所以脚本启动时会比对镜像 ID，不一致就**警告**（不中止，免得一次更新让所有部署失败）：

```
[warn] 帮手镜像 ID 变了：sha256:…（预期 sha256:adaf9533…）—— NAS 应用商店可能更新过它
```

当前预期 ID 只记在**一处**：`scripts/helper-image.env`（五个脚本都 source 它，2026-12-28 起；此前是 5 个脚本
各写一份、文档里再写一份，应用商店更新一次要改 6 处）。核对方法：在 NAS 上 `docker image inspect jenkins-jenkins:latest --format '{{.Id}}'`。

看到警告后：核对新镜像是否还带 docker CLI 与 HEALTHCHECK；确认没问题就把 `scripts/helper-image.env` 里那个 ID
换掉（或用环境变量 `HELPER_ID_EXPECTED` 覆盖）。要彻底摆脱对应用商店的依赖，可以把帮手镜像收进仓库
（`deploy/helper.Dockerfile` + 流水线构建推 Harbor —— 那时才有 digest 可钉）。

## 还原演练（备份没验证过 = 没有备份）

设置页的「导出备份」只自动化到「落出 `restore-pending.db` + 安全备份」为止，真正换库是三步手工操作
（停容器 → 覆盖 → **删掉 `-wal` / `-shm`** → 起容器）。这三步现在有脚本：`scripts/swap-db.sh`
（默认只预检，加 `--yes` 才动；换完会写 7 天孤儿截图宽限标记，并在容器起来后清会话、吊销全部开放 API 令牌）。
2026-12-29 在 NAS 上用一次性容器实测过「停容器 → 覆盖 → 删 -wal/-shm → 起容器」这条路径（覆盖真的生效、
旧 WAL 没有把新库带歪）。**换库会把数据回退到备份那一刻：从上传备份到换完库之前不要继续记账。**

`scripts/restore-drill.sh` 把「拿一份备份起起来」变成一条可重复执行的命令：

```sh
# 在 NAS 上跑（需要 docker；不动线上容器、不动线上数据）
sudo bash scripts/restore-drill.sh /path/to/备份.db            # 镜像缺省取线上正在跑的那个
sudo bash scripts/restore-drill.sh /path/to/备份.db <镜像>     # 或显式指定
```

它做的事：校验魔数 → 临时目录 + 一次性容器（独立端口 5199、独立数据目录）→ 等 `/healthz` →
只读核对（用户 / 账本 / 账户 / 流水数 / 余额合计）→ 清理。**通过只说明「手上这份备份在当前镜像下起得来、
读得动、数据完整」**，不代表备份策略本身没问题（有没有定期做、做在哪、谁能拿到，都是另一回事）。

两个已实测的坑（脚本里都有处理）：

- 容器以非 root（UID 1000）运行，而演练目录常是 root 建的 —— 不放宽权限的话应用启动时
  `PRAGMA journal_mode = WAL` 直接报 `attempt to write a readonly database`。脚本对临时目录 `chmod -R 777`
  （用完即删，没有安全影响）。
- 备份旁边如果留着 `-wal` / `-shm`，说明它不是通过应用下载的（`/backup/db` 用 `safeCopyDb` 已 checkpoint 进主库），
  可能漏了 WAL 里还没落盘的数据。脚本会警告，并且**照样只放主库** —— 通过了也不代表这份备份完整。

建议按月跑一次（NAS 定时任务），失败要能被人看到。

## 构建被中止 / 超时时会发生什么

Jenkins 中止构建（或撞 30 分钟超时）时，它杀掉的是 `docker run` **客户端**；NAS 上那个帮手容器**不会被停**，
`scripts/remote-deploy.sh` 通常会自己跑完（失败仍会走它自己的自动回滚）。所以中止之后：

- 先在 NAS 上确认线上到底停在哪一版：`cat /volume1/docker/homeledger/.deploy-state` + `docker ps --filter name=homeledger`；
  帮手容器的 id 在部署日志开头有（`帮手容器 id=…`），要停它就 `docker stop <id>`。
- **中止不会触发回滚**（共享库的 `rollbackOnFailure` 只在 `post.failure` 里跑）：线上可能已经是新容器、状态文件还停在旧版，
  需要人工确认后再决定是否回滚。信号真的传到脚本时，它会把现场（状态文件 / 容器镜像与健康）打进构建日志并以 143 退出。
- 脚本会忽略 SIGPIPE：客户端被杀后它的 stdout 没人读，日志写不出去也不会让部署在半截死掉。

## 运行时健康探针（`hl-healthz-probe`）

`deploy/docker-compose.yaml` 里的第二个服务，随应用一起部署（同一个镜像，命令换成 `node probe/healthz-probe.js`）。
它每 5 分钟打一次 `/healthz`，异常时发微信（wxpush），恢复时再发一条。

**为什么是独立容器**：应用容器挂了、或者反代 / 隧道断了，只有外部探针看得见；而 `/healthz` 的 `checks` 里的
数据目录剩余空间、外键迁移状态、时区，是「服务还活着但已经在错」（磁盘写满 / 迁移中止 / 时区落到 UTC），应用自己不会喊。

判据（都是 `/healthz` 的 `checks`）：`ok` 不为 true、HTTP 非 200、响应不是 JSON、`disk.freePct` 低于
`PROBE_DISK_LOW`（默认 10）、`fk.failed`、`tz` 为空 / UTC / Etc/Unknown；另外应用本身正常但 `PROBE_PUBLIC_URL`
不通时也报（公网入口坏了）。**同一个问题连续两次才发**（部署重启、网络抖动都会让单次探针失败），异常持续时最多每
`PROBE_REMIND_SEC`（默认 6 小时）重提一次，恢复时发一条「已恢复」。

告警地址来自部署目录 `.env` 的 `ALERT_WEBHOOK_URL`（没有就只记日志、不发）；`ALERT_WX_BASE_URL` 可选，
默认 `https://wxpush.zhanghaiqiang.top`（不带的话 go-wxpush 会把详情页指到它自带的第三方域名）。

```sh
# 看探针在做什么 / 有没有发出去
docker logs --tail 50 hl-healthz-probe

# 验证推送通道（发一条自测消息就退出，不影响正在跑的探针）
docker exec -e PROBE_TEST_SEND=1 hl-healthz-probe node --no-warnings probe/healthz-probe.js
```

⚠️ **这个容器不能崩、也不能是 unhealthy**：部署脚本的健康检查遍历 compose 里的所有容器（`healthy` 或 `running` 才算过），
探针 crash-loop 或被判 unhealthy 都会让一次正常发布被回滚。**镜像自带的 HEALTHCHECK 必须关掉**（`healthcheck: disable: true`）——
它打的是容器自己的 5111，而探针不监听端口，继承下来就恒 unhealthy（2026-12-29 第 333 次构建就是这么红的，
回滚后线上仍是上一版，孤儿探针容器要手工 `docker rm -f hl-healthz-probe` 清掉）。
脚本里还兜住了未捕获异常与未处理的 Promise 拒绝；真要改它，先确认它还能常驻。

⚠️ 容器名**故意不叫 homeledger**：`precheck-orphans.sh` / `restore-drill.sh` / `swap-db.sh` 都按 `^homeledger$` 精确匹配容器，
带前缀的名字会被它们误认成应用容器。

