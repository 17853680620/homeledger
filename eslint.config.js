// ESLint 扁平配置（ESLint 10）。
// 目标：抓「会真的出问题」的写法（未定义变量、未用变量、== 混用、var、漏 await 之类），
// 不做风格警察 —— 格式交给阅读，规则只留能对应到 bug 的那几条。
const js = require('@eslint/js');
const globals = require('globals');

/** 服务端 / 脚本 / 测试共用的一套规则 */
const commonRules = {
  ...js.configs.recommended.rules,
  // 未用变量：保留 `_` 前缀的占位参数；catch 绑定不查（`catch (e)` 里不用 e 是常见写法）
  'no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
  // `== null` 是刻意的（同时判 null / undefined），其余必须全等
  eqeqeq: ['error', 'always', { null: 'ignore' }],
  'prefer-const': 'error',
  'no-var': 'error',
  // 服务端本来就靠 console 出日志
  'no-console': 'off',
};

module.exports = [
  { ignores: ['node_modules/**', 'data*/**', 'dist/**', '.tmp/**', 'packaging/**', 'fpk-work/**'] },

  // 服务端、脚本、测试：CommonJS + Node 全局
  {
    files: ['server.js', 'src/**/*.js', 'scripts/**/*.js', 'test/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: commonRules,
  },

  // 前端冒烟：文件本身是 Node 脚本，但 Playwright 的 page.evaluate 回调是在浏览器里跑的（要用 document），
  // 两套全局都得给，否则回调里的 document 会被判成未定义
  {
    files: ['test/frontend-smoke.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: { ...globals.node, ...globals.browser },
    },
    rules: commonRules,
  },

  // 浏览器脚本：普通 <script>，没有模块系统
  {
    files: ['public/js/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script',
      globals: { ...globals.browser },
    },
    rules: commonRules,
  },
];
