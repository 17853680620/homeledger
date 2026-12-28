# 基础镜像钉 digest（可复现）：与 Jenkinsfile 的 CI 镜像（静态检查 / 测试 / 安全扫描）同一个 sha256，
# 本地 docker build 与流水线跑的是同一份 node:22-slim
FROM node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

# 时区可被环境变量覆盖
ENV TZ=Asia/Shanghai \
    NODE_ENV=production \
    PORT=5111 \
    DATA_DIR=/data

WORKDIR /app

# 先装依赖，利用镜像层缓存；按锁文件装（npm ci），保证每次构建的依赖版本一致
COPY package.json package-lock.json ./
# --ignore-scripts：锁里现在没有任何安装脚本，纯加固；将来引入带脚本的依赖时脚本不会在构建里以 root 执行
RUN npm ci --omit=dev --no-audit --no-fund --ignore-scripts

# 再拷贝源码
COPY . .

# 数据卷：所有账本数据都在这里，备份=拷走这一个目录
RUN mkdir -p /data && chown -R node:node /data /app
VOLUME ["/data"]

USER node

EXPOSE 5111

# 超时给 15 秒：账单导入是同步的（2 万行实测 3–5 秒，NAS 上更慢），期间整个进程无响应，
# 5 秒会把正常的大额导入判成不健康。真卡死时 3 次重试（约 90 秒）照样能发现。
HEALTHCHECK --interval=30s --timeout=15s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||5111)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--no-warnings", "server.js"]
