'use strict';
/**
 * 启动前加载仓库根目录的 .env
 *
 * 必须在读取 process.env 的模块（src/db.js 读 DATA_DIR、server.js 读 PORT 等）之前调用。
 * 文件不存在或格式不对时静默跳过；已存在的环境变量优先于文件里的值。
 */
const path = require('node:path');

function loadEnvFile(file = path.join(__dirname, '..', '..', '.env')) {
  try {
    if (typeof process.loadEnvFile === 'function') process.loadEnvFile(file);
  } catch {
    /* 没有 .env 或格式不对：按未配置处理 */
  }
}

module.exports = { loadEnvFile };
