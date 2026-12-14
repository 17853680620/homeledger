# 家账簿部署目录

> NAS：`/volume1/docker/homeledger`

这个目录**只放运行必需的东西**。跑起来的是 Harbor 里的镜像，不是这里的任何文件 → 改这里的代码不会生效。

| 条目 | 说明 |
|---|---|
| `docker-compose.yaml` | **由流水线同步**过来。别手改——下次发版会被覆盖；确实要改的放 `docker-compose.override.yaml`（流水线不动它，`docker compose` 会自动合并） |
| `.env` | 运行时环境变量（含凭据，600 权限，不进 git）：`SESSION_SECRET`、`ADMIN_USER`、`ADMIN_PASSWORD` 等；可选 `TRUST_PROXY`（反代跳数，不配 = 不信任 XFF，登录限流按直连 IP 算） |
| `data/` | **唯一的数据卷**（容器挂载到 `/data`）：`homeledger.db` 与 `uploads/` 账单截图。**备份就是拷这个目录** |
| `.deploy-state` | 当前部署版本（`<构建号>-<sha7>`），回滚时看它 |
| `.deploy.lock` | **部署互斥锁**（`scripts/remote-deploy.sh` 的 flock 用）。必须放这里：NAS 的部署跑在 `docker run --rm` 的帮手容器里，那个容器没挂 /tmp |
| `.docker-compose.yaml.bak` | 上一次部署前的 compose（回滚基准） |

## 想改代码？

去**仓库**（`git@github.com:17853680620/homeledger.git`）改 → push → 流水线构建镜像 → 部署到这里。
部署目录里不放源码。

## 手动回滚到上一版

版本号在 `.deploy-state` 里，镜像地址固定为 Harbor 的 `127.0.0.1:5000/homeledger/app`。
compose 里的 `IMAGE` / `TAG` 是必填注入项（没有默认值），所以必须显式带上再 `up`：

```bash
cd /volume1/docker/homeledger
IMAGE=127.0.0.1:5000/homeledger/app TAG="$(cat .deploy-state)" docker compose up -d
```

`.docker-compose.yaml.bak` 只是「上一次部署前的 compose 文件」备份，内容与现役的 `docker-compose.yaml` 相同、
**不含版本信息**，单独拿它 `docker compose up -d` 会因为缺 `IMAGE`/`TAG` 直接报错。
首次部署（还没有 `.deploy-state`）时没有可回滚的版本，只能手动指定一个 Harbor 里已有的 tag。
