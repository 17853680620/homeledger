# 部署与运维

> [← 返回 README](../README.md)

## 快速开始：Docker / Compose 部署（推荐）

> **本仓库不发布预构建镜像。** 镜像由 NAS 上的 Jenkins 流水线构建并推到本机 Harbor（见 [流水线部署](pipeline.md)），
> 所以这里统一**从源码构建**：需要机器上有 Git 与 Docker。
> （上游项目在 GHCR 上有镜像，但那是上游代码，不含本仓库的修复，别直接拉来用。）

### 方式 A：Docker Compose（推荐）

```bash
git clone https://github.com/17853680620/homeledger.git
cd homeledger
docker compose up -d          # 仓库自带 docker-compose.yml（build: . 本地构建）
```

打开 `http://<NAS或服务器的IP>:5111` 即可使用。

> **数据目录属主要对得上**：镜像里是 `USER node`（UID 1000），而 `./data` 若由 Docker 守护进程自动创建，属主是 `root:root`、权限 0755，容器写不进去、启动会失败。二选一：
> - 先手动建目录并授权：`mkdir -p data && sudo chown -R 1000:1000 data`
> - 或在 `docker-compose.yml` 里加一行 `user: "0:0"`（容器以 root 运行，与流水线部署的 `deploy/docker-compose.yaml` 一致）
>
> 已有数据目录时（升级、迁移），按现有目录的属主选上面其中一种即可，不要改目录属主以免数据库文件读写异常。

仓库自带的 `docker-compose.yml` 已配好端口、数据卷与环境变量，常见可调项：

| 配置项 | 说明 |
| --- | --- |
| `ports` | 左侧为对外访问端口，冲突可改；右侧保持 5111 |
| `volumes` | 账本数据、截图附件全部落在宿主机 `./data` 目录，**删容器不丢账**，备份就是拷这个目录 |
| `ADMIN_USER` / `ADMIN_PASSWORD` | 可选。同时填写时，首次启动自动创建管理员（仅当库中还没有用户时生效）；留空则首次打开页面时引导你创建 |
| `SESSION_SECRET` | 可选。留空时自动生成随机密钥并存入数据库（重启不掉登录）；也可填 `openssl rand -hex 32` 的结果 |
| `ALLOW_REGISTER` | 可选，默认 `false`（自助注册关闭） |
| `REGISTER_INVITE_CODE` | 可选，**留空 = 不启用**。填了非空值，则自助注册必须提交这个邀请码（不带或带错都注册不了；猜错同样计入登录 / 注册的洪水限流）。打开了自助注册、又不想让公网随便造号时用它。注意 `docker-compose.yml` 只对 `environment:` 里列出的变量生效，纯 `docker run` 用 `-e` 传 |
| `DATA_DIR` | 可选。**容器内**默认 `/data`（镜像的 ENV 设的），一般不用改；**源码运行（`npm start`）的默认值是仓库下的 `data/`**（不存在会自动建），别把 `/data` 抄进 `.env` |
| `HOST` | 可选，应用默认 `0.0.0.0`。仓库自带的 `docker-compose.yml` **不传**它（容器内固定按默认值监听）；只有源码运行或流水线部署（`deploy/docker-compose.yaml` 用 `env_file` 注入部署目录的 `.env`）才生效。只本机访问请把 `ports` 左侧改成 `127.0.0.1:5111:5111`（容器内只监听 `127.0.0.1` 会让端口映射失效） |
| `COOKIE_SECURE` / `TRUST_PROXY` | 可选。走 HTTPS 反代时按 [安全说明](security.md) 设置 |
| `restart: unless-stopped` | 开机自启、异常自动拉起 |

### 方式 B：纯 Docker（不想用 Compose）

```bash
git clone https://github.com/17853680620/homeledger.git && cd homeledger
docker build -t homeledger:local .
docker run -d --name homeledger --restart unless-stopped -p 5111:5111 \
  -e TZ=Asia/Shanghai \
  -v "$PWD/data:/data" homeledger:local
```

### 首次启动

**没有内置默认账号。** 第一次打开页面时，程序会引导你创建管理员（用户名 + 至少 8 位的密码），创建完直接进入。

> ⚠️ **初始化向导 `/setup` 只接受本机 / 局域网直连**（loopback 与私网地址，且请求不得带 `X-Forwarded-*` / `Forwarded` / `X-Real-IP`）。走反代域名是打不开、也认领不了管理员的 —— 否则部署后还没初始化时，第一个访问者就能拿到管理员。
> 所以经反代对外提供服务时，**用下面的 `ADMIN_USER` / `ADMIN_PASSWORD` 环境变量初始化**（配了这两个变量，`/setup` 直接关闭）。

也可以在启动前用环境变量指定，启动时自动创建（仅当库里还没有任何用户时生效）：

```env
ADMIN_USER=你的用户名
ADMIN_PASSWORD=你的强密码
```

> **源码运行**（`npm start`）会自动加载仓库根目录的 `.env`（参考 `.env.example`），已存在的环境变量优先于文件里的值。`DATA_DIR` 缺省是仓库下的 `data/`（`src/db.js` 会自动建目录）—— `.env.example` 里的 `DATA_DIR=/data` 是容器内路径，源码运行请删掉那一行或改成 `./data`。
> **镜像里没有 `.env`**（构建时被 `.dockerignore` 排除），容器只能靠环境变量注入：仓库自带的 `docker-compose.yml` 会读同目录的 `.env`，但只对 `environment:` 里列出的变量生效（`PORT=5111`、`DATA_DIR=/data`、`TZ` 写死；`HOST`、`HOMELEDGER_GITHUB_REPO` 等没列出的要改得在 compose 里补一行 `environment`）；流水线部署由 `deploy/docker-compose.yaml` 的 `env_file` 注入部署目录下的 `.env`；纯 `docker run` 用 `-e` 传。

### 其他部署方式

- **直接运行（本地开发 / 已有 Node ≥ 22.13 环境）**：
  ```bash
  cd homeledger
  npm ci               # 按锁文件装（要改依赖才用 npm install，且锁文件要单独提交）；7 个纯 JS 直接依赖：生产 88 个包（npm ci --omit=dev），另装 86 个开发依赖（eslint / playwright），无原生编译
  npm start            # 打开 http://localhost:5111
  ```
- **飞牛 fnOS 原生应用**：无需 Docker，自行打包成 `.fpk` 后一键安装，见[飞牛 fnOS 应用包（.fpk）](#飞牛-fnos-应用包fpk)

## 飞牛 fnOS 应用包（.fpk）

无需 Docker，应用内置 Node.js 运行时，以飞牛应用形式安装到系统应用中心：

1. 自行打包出 `.fpk`：`bash packaging/fpk/build-fpk.sh`（本仓库的 Releases 里没有 `.fpk` 产物）
2. 飞牛桌面 → **应用中心** → 右上角 **设置** → **手动安装应用** → 选择 `.fpk`
3. 安装后桌面出现「家账簿」图标，点击在浏览器打开，默认端口 **5111**
4. 账本数据存放在飞牛托管的应用数据目录（`TRIM_PKGVAR/data`），**升级/覆盖安装不丢数据**；只有卸载（且勾选「清除本地数据」）才会删除 —— 升级请**直接覆盖安装，不要先卸载**

打包细节见 `packaging/fpk/README.md`。

## 备份与迁移

**备份**：整个 `data/` 目录就是全部数据。

```bash
# 停服务后直接拷贝
tar -czf homeledger-backup-$(date +%F).tar.gz data/
```

- Docker 部署：NAS 上的 `./data` 目录
- 也可在网页「导出与备份」页（`/export`）直接下载 `.db` 文件（下载前会先把 WAL 落盘，给的是完整快照）
- **还原**：停服务 → 用备份覆盖 `data/` → **删掉 `homeledger.db-wal` / `homeledger.db-shm`** → 启动（留着旧 WAL 的话 SQLite 会拿它去套新库）
  - 网页「导出与备份」页的「还原备份」**只做上传与校验**（完整性 / 外键 / 核心表 / 结构版本），把库落成 `data/restore-pending.db` 并另存一份当前库的安全备份，**不会自动换库**；真正换库仍要按上面三步手工做（推荐用下面的脚本）。**从上传到换完库之前不要继续记账** —— 换库会把数据回退到上传那一刻。
  - 换库用 `scripts/swap-db.sh <新库.db> [容器名] [数据目录]`：默认只预检（魔数 / WAL 库头 / `quick_check` / 核心表），加 `--yes` 才停容器 → 原库另存 `.bak-<时间戳>` → 覆盖 → 删 `-wal`/`-shm` → 写 7 天孤儿截图宽限标记 → 起容器并等 `/healthz` → 清会话、吊销全部开放 API 令牌（与网页还原入口同一口径）。库超过 48MB 或服务已经起不来时也走它。

建议配合 NAS 的快照/同步套件（如飞牛的备份、Hyper Backup）做定期异地备份。
