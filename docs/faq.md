# 常见问题

> [← 返回 README](../README.md)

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
