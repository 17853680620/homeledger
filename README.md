# 📒 家账簿 HomeLedger

**自托管的家庭记账系统**：网页手动记账 + AI 截图/文本/语音自动记账 + 开放 API 与 MCP 对接 AI 助手和聊天机器人，所有账目数据都留在你自己的 NAS / 服务器上。

- **全类型记账**：支出 / 收入 / 转账 / 借贷 / 投资 / 报销 / 退款等 14 种交易类型、15 种账户、239 个内置分类，支持多币种与 AA 分账
- **AI 自动记账**：发一张账单截图或说一句话，自动识别分类、账户、金额后入库，账单原图随记录存档；未配置模型时内置规则引擎兜底，纯离线可用
- **家庭共享**：多账本、邀请码加入、四档成员角色、报表按成员拆分
- **理财规划**：预算、周期账单、订阅扣费、借贷台账、储蓄目标，到期与超支自动提醒
- **报表图表**：收支趋势、净资产曲线、分类构成、日历热力图，服务端 SVG 渲染、完全离线
- **部署简单**：`docker compose up -d` 一条命令跑通；也支持 `npm start` 直接运行与飞牛 fnOS 原生应用包（.fpk）；单文件 SQLite，备份 = 拷贝 `data/` 目录

技术形态：Node.js ≥ 22.13 / Express / EJS / `node:sqlite`（Node 内置，无需编译），纯后端服务端渲染，零原生依赖，不依赖任何前端构建工具。

---

## 一、快速开始：Docker / Compose 部署（推荐）

> **本仓库不发布预构建镜像。** 镜像由 NAS 上的 Jenkins 流水线构建并推到本机 Harbor（见第八节），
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
| `COOKIE_SECURE` / `TRUST_PROXY` | 可选。走 HTTPS 反代时按第七节设置 |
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
- **飞牛 fnOS 原生应用**：无需 Docker，自行打包成 `.fpk` 后一键安装，见[第五节](#五飞牛-fnos-应用包fpk)

---

## 二、功能一览

### 记账内核

- **14 种交易类型**：支出 / 收入 / 转账 / 借出 / 借入 / 还款（收/付）/ 报销 / 退款 / 手续费 / 利息 / 投资买入 / 投资卖出 等
  - 转账、借贷、投资买卖 **不计入收支统计**，只影响账户余额，统计口径更准确
- **15 种账户类型**：现金 / 储蓄卡 / 信用卡 / 消费信贷（花呗、白条、月付）/ 虚拟账户（支付宝、微信）/ 货币基金（余额宝、零钱通）/ 数字人民币 / 储值卡、预付 / 投资账户 / 社保公积金 / 实物资产（房、车、贵金属）/ 应收款 / 应付款 / 贷款、负债 / 其他
  - 信用卡支持额度、账单日、还款日
- **239 个内置分类**（支出 193 + 收入 46），两级树形；内置分类（系统级）不能修改、删除或归档，自建分类可增删改（已被记录引用的只能归档，不能硬删）
- **标签**、**商家**、**备注**、**附件凭证**
- **AA 分账**：一笔消费拆给多个成员，各自承担份额
- **多币种**：原币金额 + 汇率 + 折算本位币金额

### AI 记账

- **站内 AI 小助手**：全站右下角浮动助手，底部「AI 记账」页（`/ai`）是它的全屏版（同一套对话，输入只有这一处）；发文字、语音、截图（粘贴 / 拖拽 / 选择 / 拍照）即可识别，识别结果先列出来、你点「确认记入」后入账（开启「识别后自动入库」后才直接记账）；未配置模型时规则引擎兜底
- **截图记账**：拖拽 / 粘贴 / 选择账单截图 → 视觉大模型识别 → 生成结构化草稿 → 二次确认后入库
- **截图自动存档**：记账用的账单图会一并保存并关联到对应记录，交易列表有 📎 标记、编辑页可回看原图；识别后一直没确认入库的截图会在 30 天后自动清理
- **文本记账**：「晚餐 88，打车 26.5」这类用逗号 / 分号 / 句号 / 换行分隔的自然语言直接拆成多笔
  （规则引擎只在这些标点处拆句；用空格连写的「晚餐 88 打车 26.5」只取最大金额，会丢账——拆开写，或配置 AI 模型）
- **语音记账（按住说话）**：输入栏点 🎙️ 切到语音模式，整条输入框换成微信式「**按住 说话**」大按钮 —— 按住说、松开结束、**上滑取消**；
  浮层里边说边出字（实时文字 + 波形 + 计时 + 当前用的是哪个引擎）。松手后文字**只填进输入框、不自动发送**（金额自己核一眼再点 ➤）；
  按住不足 0.4 秒按误触取消，单条最长 60 秒，转写期间点一下浮层可取消
  - 引擎按顺序自动接力，用户只按一次：**浏览器 Web Speech** → **App 里的系统语音识别**（`@capacitor-community/speech-recognition`）→ **录音识别**（浏览器自己录音）；
    前一个硬失败自动换下一个，硬失败过的引擎冷却 30 分钟，不再每次按下都白试一遍
  - 录音识别优先走**本地流式识别**（自建 sherpa-onnx 服务，音频不出 NAS、零调用费）；没开或连不上时自动退回**累积上传**（只在开头 15 秒内，每隔约 2 秒把已录的整段交给模型服务转写一次，用来边说边出字）
  - 松手后最终用哪边的文本，由设置里的「最终文本用哪个识别」决定：默认**本地流式**；改成**模型服务**则整段上传转写，本地结果仍作兜底（模型服务转不出来不会让你白说一遍）
  - 整段几乎无声（平均音量过低）直接判「没听清」**不上传** —— 模型对着静音会「幻听」出字
  - 录音上传交给已配置的模型服务（MiniMax 是 `<接口地址>/speech_to_text` + 模型 `asr-1.0`，用同一个接口地址与 Key），在「设置 → AI 记账」里单独开关、改模型名；本地流式识别的开关与地址（`ws://…`）也在同一处。音频只在请求里传给模型服务，不落盘
- **模型可切换**：设置页一键读取接口的可用模型列表，下拉切换；也可手填任意 OpenAI 兼容模型名
- **双引擎设计**：
  - **视觉/文本大模型**：OpenAI 兼容接口，可接智谱 GLM、通义千问、DeepSeek、本地 Ollama
  - **规则引擎兜底**：**未配置任何 API Key 时自动降级**，靠关键词规则 + 金额/日期正则解析，纯离线可用、零成本
- 自动推断分类、账户、日期、金额，识别不了的在确认页手动改

### 家庭多人共享

- 一个账本可邀请多名成员，角色分 **所有者 / 管理员 / 成员 / 只读**
- 邀请链接打开后先显示确认页，确认后才加入；邀请码只对账本管理员可见
- 邀请码加入，成员可各自记账，报表支持按成员维度拆分
- 支持多账本切换（个人账本 / 家庭账本 / 旅行账本…）

### 规划与提醒

- **预算**：按月 / 季 / 年设总额或分类预算，周期内实时进度，超支预警
- **周期账单**：房租、工资等固定收支自动按期记账
- **订阅扣费**：软件 / 会员 / 云盘 / 服务器的自动续费集中管理
  - 计费周期支持每周 / 每月 / 每季 / 每半年 / 每年，可设「每 N 期」与扣费日（大小月自动收敛）
  - 月付与年付**统一摊平成月均**，一眼看出每月固定被扣多少钱、全年合计多少
  - 到期**自动记账**（`source=subscription`，可在账单明细按「订阅」筛选），也可关掉自动记账改成只提醒
  - 试用期管理：试用结束前提醒、到期自动转为生效中
  - 支持暂停 / 恢复 / 跳过本期 / 标记已取消 / 删除，历史扣费记录始终保留
  - 内置 Netflix、Spotify、iCloud+、ChatGPT Plus 等常用服务快选，一键带出图标与周期
- **积压清单**：过期的周期账单 / 订阅扣费会在页面顶部列出来（过期几期、每期多少、为什么补不了），可逐项手动「补记一期」，不必等后台一次性补完
- **借贷台账**：借出借入登记、还款进度、到期提醒
- **储蓄目标**：目标金额 + 截止日期 + 进度条
- **通知中心**：预算预警、账单与订阅到期、借贷逾期、目标达成（同一提醒自动去重，不会重复轰炸）
- **账单日 / 还款日提醒**：信用卡 / 消费信贷账户填了账单日或还款日，临近时站内提醒（还款日提前 3 天、账单日当天与前一天），同一期只提醒一次
- **通知推送（账单小结）**：按周 / 月 / 季 / 年把上一期的账单小结推到**邮箱（SMTP）、飞书群机器人、通用 Webhook**
  - 小结内容：收支与环比、净资产、支出 Top、最大单笔、预算执行、未来 14 天到期的周期账单与订阅、储蓄目标
  - 可让已配置的模型在末尾写两句点评（**数字全部由账本算出，模型不参与计算**；没配模型或调用失败会在消息里注明）
  - 全部在「设置 → 通知推送」里配（仅管理员）：渠道默认全关，密钥留空 = 保持原值；一个渠道都没配好时只落站内通知
  - 通用 Webhook 发的是 `{title, body, type}`，指向自建的 [apprise-api](https://github.com/caronc/apprise-api) `/notify/<tag>` 就能用它支持的 100+ 渠道

### 报表与图表

- 收支总览、**净趋势**、**净资产曲线**
- 分类 / 子分类构成、**成员维度**、**每日分布**
- 排行条、环形图、柱状图、折线图、**日历热力图**
- 时间范围预设：本月 / 上月 / 本年 / 自定义区间

### 数据进出

- **导入**：支付宝账单 CSV（自动识别 GBK 编码）、微信支付账单（CSV 或 Excel `.xlsx`——微信「下载账单」给的就是 Excel）、通用 CSV
  - 自动识别来源、映射分类与账户、按「日期+金额+商家+订单号」去重
  - 账户名只取「收/付款方式」里的主支付工具（支付宝会把主卡和优惠用 `&` 串在一起）
  - 自动跳过交易关闭 / 已退款 / 失败的记录
  - **「不计收支」记录单独归类**（提现、充值、零钱通转出等）：**默认一并导入**并记为账户间转账，保证双边平衡；预览页上的勾选框默认勾选，取消勾选才跳过（开放 API / MCP 传 `include_neutral=false` 同效）
- **导出**：CSV（带 BOM，Excel 直接打开不乱码）/ JSON 全量导出
- **备份**：一键下载数据库文件，也支持上传还原

### 其他

- 记账日历（按日查看、热力着色）
- 全局搜索与多维筛选（类型 / 分类 / 账户 / 成员 / 标签 / 日期 / 关键词 / 报销状态）
- 批量操作（批量改分类、批量删）
- 回收站：删错的流水先软删、可恢复；确认不要的可「彻底删除所选」或「清空回收站」（连同标签、分摊与账单截图一起删，不可恢复）
- 报销台账（标记待报销 / 已报销）
- 审计日志（谁在什么时候改了什么）
- 通知中心
- **关于页**（`/about`）：产品介绍、功能亮点、版本日志、隐私声明、运行环境展示；
  「提功能需求」一键跳转 GitHub Issues。**内置默认值指向本仓库**（`src/lib/about.js` 的 `GITHUB_REPO` = `https://github.com/17853680620/homeledger`），
  要换成别的仓库，设环境变量 `HOMELEDGER_GITHUB_REPO` 即可覆盖（只接受 `https://github.com/<owner>/<repo>` 这一种形状：自建 GitLab、带子路径、`.git` 后缀都会被判非法）；**留空会回退到内置地址，按钮不会置灰**，只有地址非法（如 `javascript:`）时按钮才置灰
- PWA：手机可「添加到主屏幕」，像 App 一样用
- 浅色 / 深色主题手动切换（默认浅色）
- 移动端适配：底部导航栏 + 悬浮记账按钮

---

## 三、配置 AI 识别

登录后进入 **「设置」→「AI 记账」** 标签页（`/settings#ai`），填写：

| 项 | 说明 |
| --- | --- |
| **启用 AI 识别** | **总开关，默认关闭。不勾选的话，下面几项填得再全也只会走规则引擎，而且不会有任何提示**（「测试连接」照样显示成功，因为它不检查这个开关） |
| 服务地址 | OpenAI 兼容的 `base_url`，例如智谱 `https://open.bigmodel.cn/api/paas/v4` |
| API Key | 你的密钥 |
| 模型名 | **自由填写，不固定**。填该 `base_url` 支持的任意模型名即可，例如 `glm-4v-flash`、`qwen-vl-plus`、`gpt-4o-mini`、`qwen2.5vl:7b`。截图记账必须填**能读图的视觉模型** |
| 模型支持图片（视觉） | **截图记账必须勾选**。取消勾选后程序不会把图片发给模型，会提示「当前模型未开启视觉能力」 |
| 识别后自动入库 | 开启后识别结果直接记账；默认关闭，先出草稿让你确认 |
| 超时时间（毫秒） | 单次模型调用的超时，默认 `90000`；慢模型可调大（后台钳制在 5 秒 ~ 2 分钟之间，上限 120 秒：`src/routes/admin.js` 的 `Math.min(120000, Math.max(5000, …))`） |

> AI 配置属于系统级设置，**只有管理员可以修改**。

**不填任何配置也能用** —— 会走内置规则引擎，截图识别不可用，但文本记账和账单 CSV 导入照常工作。

**怎么知道有哪些模型可选？** 模型名旁边有 **「获取可用模型」** 按钮：

1. 填好「接口地址」和「API Key」（没有 Key 的本地模型可留空）→ 点 **获取可用模型**
2. 程序会读取该接口的模型清单，下拉框里能读图的标 **✅**（按模型名判断，判断不出就不标）
3. 选中一个即自动填入模型名，并联动勾选/取消「模型支持图片（视觉）」→ 最后点 **保存配置**

同一个网关（one-api / LiteLLM / Ollama 等）通常挂着多个模型，模型名也可以手动填写，不限于清单。
**换了接口地址就要跟着换模型名。** 也可以直接用命令行看：

```bash
curl -s "$BASE_URL/models" -H "Authorization: Bearer $API_KEY"
```

> 列表里的 ✅ 只是按模型名推测（网关不返回模态信息），不确定时以模型文档为准，填好后点「测试连接」验证。

> **报「模型返回 429：访问量过大」？** 免费视觉模型（`glm-4v-flash` 这类）在高峰期经常限流，此时程序会降级为规则解析、截图识别不出来。解决办法：换同一网关下的另一个视觉模型，或稍后重试。

> **报「`type` 参数非法，取值范围 ['text']」？** 说明你填的是**纯文本模型**（如 `glm-4.7-flash`、`deepseek-chat`），它不接受图片。换成视觉模型即可。

> **截图识别报「模型不支持图片 / url cannot be empty」？** 先确认「模型支持图片（视觉）」已勾选，再点「测试连接」核实模型确实能读图（纯文本模型不行，需换成 `glm-4v-flash`、`qwen-vl-plus` 这类视觉模型）。

> 数据安全提示：截图识别会把图片发往你配置的模型服务。若账目敏感，可指向局域网内的 Ollama，数据不出内网。

> **局域网地址 ≠ 一定不用填 Key。** 系统把 `localhost` / `127.0.0.1` / `0.0.0.0` / `host.docker.internal` / `192.168.*` / `10.*` / `172.16-31.*` 视为「本地推理」，允许 Key 留空（直连 Ollama 就是这种）。但如果你在 NAS 上跑的是 one-api、LiteLLM 这类**带鉴权的网关**，仍然必须填 Key —— 否则请求会返回 `401`，界面会提示「该接口需要 API Key」。

---

## 四、让 AI 助手直接记账：MCP 与开放 API

家账簿把「智能体」当成一等用户：记账、查账、导入、挂图都开放给 AI 助手调用。两条路，**宿主支持 MCP 就优先用 MCP**：

- **MCP 端点**（推荐）：类型化 schema + 幂等键 + 结构化错误码，助手把它当工具直接调，不用自己拼请求
- **REST 开放 API + 小龙虾（OpenClaw）技能**：给不支持 MCP 的文件技能宿主用，功能与 MCP 工具高度重合

两条路共用**同一套令牌**（都在「设置 → 开放 API」签发）与同一套限流、审计、权限校验。

幂等键的窗口是 **24 小时**（单令牌最多保留 2 万条，超出按时间淘汰最旧的）：同一个键 + 同一份请求体（键序不同也算同一份）在窗口内重试会原样回放上次结果（`replayed: true`）；窗口过去或被淘汰之后同键重试会**重新执行**，所以隔天重试请换一个键。

### MCP：让 AI 助手直接调用记账工具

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

### 开放 API 与小龙虾（OpenClaw）技能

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

---

## 五、飞牛 fnOS 应用包（.fpk）

无需 Docker，应用内置 Node.js 运行时，以飞牛应用形式安装到系统应用中心：

1. 自行打包出 `.fpk`：`bash packaging/fpk/build-fpk.sh`（本仓库的 Releases 里没有 `.fpk` 产物）
2. 飞牛桌面 → **应用中心** → 右上角 **设置** → **手动安装应用** → 选择 `.fpk`
3. 安装后桌面出现「家账簿」图标，点击在浏览器打开，默认端口 **5111**
4. 账本数据存放在飞牛托管的应用数据目录（`TRIM_PKGVAR/data`），**升级/覆盖安装不丢数据**；只有卸载（且勾选「清除本地数据」）才会删除 —— 升级请**直接覆盖安装，不要先卸载**

打包细节见 `packaging/fpk/README.md`。

---

## 六、备份与迁移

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

---

## 七、安全说明

- 密码用 **scrypt** 加盐哈希存储，不存明文
- 修改密码后，该账号已签发的开放 API / MCP 令牌会一并作废（令牌等于写账权限）；需要的话到「设置 → 开放 API」「设置 → MCP 接入」重新签发
- **没有默认口令，也没有默认会话密钥**；自助注册默认关闭
- 打开自助注册后可以再加一道**邀请码闸门**：设置环境变量 `REGISTER_INVITE_CODE`（留空 = 不启用，行为与从前一致）。启用后注册页会多出「邀请码」输入框，不带或带错一律 400；比较用常量时间、响应不回显邀请码、错误文案不提长度，猜错同样计入登录 / 注册的洪水限流（30 次/分钟/IP）
- 会话持久化在 SQLite，重启不掉线
- 全站 **CSRF 令牌**保护所有写操作
- 登录失败 **限流**，防暴力破解（默认不信任 `X-Forwarded-For`，见 `TRUST_PROXY`）
- 账单截图与头像需登录且属于该账本，或带有效签名链接
- 角色权限（只读 / 成员 / 管理员 / 所有者）在服务端强制校验，账本管理按目标账本逐个校验
- 导出的 CSV 会对以 `=`、`+`、`-`、`@`、Tab、回车开头的文本加一个单引号做转义，避免 Excel 把它当公式执行（往返导入时那个单引号会留在备注里）
- 建议：**只在局域网内使用**；若要暴露到公网，请套一层反向代理 + HTTPS，设置 `COOKIE_SECURE=true`，并把 `TRUST_PROXY` 设为 `1`（或你的代理网段）
  - ⚠️ **这两个必须同时开**：只开 `COOKIE_SECURE` 不开 `TRUST_PROXY` 时，应用认为连接不是 HTTPS（`req.secure` 为假），会话 Cookie **根本不会下发** —— 表现为所有人登不上，而不是「更安全」
  - ⚠️ `TRUST_PROXY=1` 的前提是 **5111 端口不能被客户端直连**（只绑回环或只允许反代访问）：直连方自带 `X-Forwarded-For` 就能伪造来源 IP，登录失败限流与审计里的 IP 全部失效
  - 不开 `TRUST_PROXY` 时代码是安全的（不信任 `X-Forwarded-For`），代价是登录限流按反代的 IP 算、审计日志里的 IP 也是反代 IP，事后无法溯源

---

## 八、目录结构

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

### 回归测试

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

### NAS 自动部署（Jenkins）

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

---

## 九、常见问题

**Q：端口被占用？**
改 `.env` 里的 `PORT`，或用 `PORT=9000 npm start`。

**Q：忘记管理员密码？**
没有默认账号可试。改过密码且忘记时，用仓库自带的**密码重置脚本**（数据不会丢）：

```bash
# 1. 找到数据目录（NAS 上可执行下面这句定位）
find /volume1 /vol1 -name homeledger.db 2>/dev/null

# 2. 重置密码（DATA_DIR 指向 homeledger.db 所在目录；node 可用应用内置 runtime/node）
#    DATA_DIR 必须显式给出（脚本不读仓库 .env，也不缺省到仓库 data/）；它会先打印目标库绝对路径与库里的用户数 / 账本数，
#    核对无误后带 --yes 才动手（交互终端不带 --yes 会问一次 y/N，非交互环境直接拒绝）
#    口令走环境变量 RESET_PASSWORD（≥8 位，与应用内规则一致），**不要**放在命令行参数里：argv 会进 ps 与 shell history
DATA_DIR=/path/to/data RESET_PASSWORD='新密码' node scripts/reset-password.js admin --yes

# Docker 部署（NAS 上没有 Node 时）：镜像里不带 scripts/，先在容器里建目录、拷进去再执行
scp scripts/reset-password.js <NAS>:/tmp/        # 或用别的方式把脚本放到 NAS
ssh <NAS> 'docker exec homeledger mkdir -p /app/scripts \
  && docker cp /tmp/reset-password.js homeledger:/app/scripts/reset-password.js'
# 口令在 NAS 上现读、不回显、不进命令行：
ssh <NAS> 'read -rsp "新口令: " PW && export RESET_PASSWORD="$PW" \
  && docker exec -e DATA_DIR=/data -e RESET_PASSWORD homeledger node /app/scripts/reset-password.js admin --yes'
```

脚本会更新密码哈希，并清除该用户的全部登录会话与开放 API 令牌，立即生效。没有其他后门：删掉用户记录后重启只会回到初始化向导（`/setup`），账本成员关系会丢失，不推荐。

**Q：导入后账户余额不对？**
导入的记录按账单里的「收/付款方式」自动建/匹配账户。若你的账户名和账单里的不一致，请在「账户」里改名对齐后再重新导入，或导入后在账户页手动调整初始余额。

**Q：截图识别一直失败？**
先确认「AI 记账」设置里的服务地址、Key、模型名是否填对，并且**所选模型支持图片输入**。不配置则只能用文本记账。

报 `401` 且提示「该接口需要 API Key」→ 你的网关要鉴权，去设置里补 Key。
报「接口地址或模型名含有非法字符」→ 复制粘贴时带进了中文或全角符号（如全角连字符 `－`），重打一遍即可。

**Q：保存 AI 设置后，API Key 会被页面上那串圆点覆盖吗？**
不会。输入框既**不回填真实 Key，也不回填掩码**，所以不存在「只改了模型名却把掩码存成 Key」这回事；留空保存 = 保持原值，要更换就直接粘贴新 Key，要删掉就勾选「清除已保存的 API Key」。历史上被掩码污染过的配置，程序启动后会自动清除，重新粘贴一次 Key 即可。

**Q：数据存在哪？会丢吗？**
全部在 `data/` 目录。只要这个目录在，账就不会丢。所以**务必定期备份它**。
