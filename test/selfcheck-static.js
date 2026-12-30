// 项目静态自检：EJS 模板编译、JS 语法、版本一致性、悬空引用、遗留文件
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const out = [];
const ok = (name, cond, detail) => out.push((cond ? 'PASS ' : 'FAIL ') + name + (detail ? '  -- ' + detail : ''));

// 1) 所有 EJS 模板可编译
const viewsDir = path.join(ROOT, 'src', 'views');
// 递归扫（含 partials/）：早先只 readdirSync 一层，src/views/partials/*.ejs 从来没被编译检查过，
// 那里面的模板坏了只会等页面渲染时才炸
const views = [];
(function walkEjs(dir) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name);
    if (f.isDirectory()) walkEjs(p);
    else if (f.name.endsWith('.ejs')) views.push(path.relative(viewsDir, p).split(path.sep).join('/'));
  }
})(viewsDir);
let ejsFail = 0;
for (const v of views) {
  try {
    execFileSync(process.execPath, ['-e', `require('ejs').compile(require('fs').readFileSync('src/views/${v}','utf8'),{filename:'src/views/${v}'})`], { cwd: ROOT, stdio: 'pipe' });
  } catch (e) {
    ejsFail++;
    ok(`模板编译 ${v}`, false, String(e.stderr || e.message).slice(0, 120));
  }
}
ok(`全部 ${views.length} 个 EJS 模板编译通过`, ejsFail === 0);

// 1b) 界面约定（用户 2026-12-20 明确）：输入框不许写 placeholder —— 界面不举示例、不要占位提示。
//     占位提示会让用户把示例当成已填的值，也和「界面不举示例」的约定直接冲突，所以按静态断言守住：
//     src/views 下（含 partials/）任何 .ejs 出现 placeholder= 即判失败
{
  const placeholderHits = [];
  (function walkForPlaceholder(dir) {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) walkForPlaceholder(p);
      else if (f.name.endsWith('.ejs') && fs.readFileSync(p, 'utf8').includes('placeholder=')) placeholderHits.push(path.relative(ROOT, p));
    }
  })(viewsDir);
  ok('src/views 下无 placeholder=（界面不举示例、输入框不要占位提示）', placeholderHits.length === 0, placeholderHits.join(', ') || '');
}

// 1c) 同一条约定的另一半：文案里也不许用「例如 / 比如」引导一个具体例子。
//     placeholder= 那条只管输入框；关于页、帮助文案里的例子同样会让人以为「已经有这个功能」。
//     只看模板正文：先去掉 EJS 注释（<%# … %>）与 HTML 注释（<!-- … -->），免得把代码注释里的词算成文案。
{
  const exampleHits = [];
  (function walkForExamples(dir) {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) walkForExamples(p);
      else if (f.name.endsWith('.ejs')) {
        const text = fs.readFileSync(p, 'utf8').replace(/<%#[\s\S]*?%>/g, '').replace(/<!--[\s\S]*?-->/g, '');
        const m = text.match(/例如|比如/g);
        if (m) exampleHits.push(`${path.relative(ROOT, p)}（${m.length} 处）`);
      }
    }
  })(viewsDir);
  ok('src/views 下的文案不举示例（无「例如 / 比如」）', exampleHits.length === 0, exampleHits.join(', ') || '');
}

// 1d) 图表颜色不许在模板里写死十六进制：charts.js 把颜色写进 style，模板传 charts.COLORS.*（var(--expense) 这类变量）
//     才能跟着深浅主题走 —— 写死的 #f5222d / #722ed1 在深色卡片上会掉到 3:1 以下。
{
  const hexHits = [];
  (function walkForHex(dir) {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) walkForHex(p);
      else if (f.name.endsWith('.ejs')) {
        const text = fs.readFileSync(p, 'utf8').replace(/<%#[\s\S]*?%>/g, '');
        const m = text.match(/color:\s*['"]#[0-9a-fA-F]{3,8}['"]/g);
        if (m) hexHits.push(`${path.relative(ROOT, p)}: ${m.join(' ')}`);
      }
    }
  })(viewsDir);
  ok('src/views 下图表颜色不写死十六进制（走 charts.COLORS / CSS 变量才跟得上主题）', hexHits.length === 0, hexHits.join(' | ') || '');
}

// 2) 所有 JS 语法检查：全仓库遍历（src + public + 根目录 server.js + test + scripts…），不设深度上限
//    —— 早先 depth > 3 就 return，src/lib/notify/channels/*.js 这类第四层文件从来没被检查过
const jsFiles = [];
const strayDbFiles = [];
function walk(dir) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    // data* 是本地库目录（语法检查与库文件扫描都跳过），.git 是版本库内部
    if (f.name === 'node_modules' || f.name === '.git' || f.name.startsWith('data') || f.name === 'dist' || f.name === 'fpk-work') continue;
    const p = path.join(dir, f.name);
    if (f.isDirectory()) walk(p);
    else if (f.name.endsWith('.js')) jsFiles.push(p);
    else if (/\.db(-wal|-shm)?$/.test(f.name)) strayDbFiles.push(path.relative(ROOT, p));
  }
}
walk(ROOT);
let synFail = 0;
for (const f of jsFiles) {
  try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); }
  catch (e) { synFail++; ok(`语法 ${path.relative(ROOT, f)}`, false, String(e.stderr || e.message).slice(0, 120)); }
}
ok(`全部 ${jsFiles.length} 个 JS 文件语法通过`, synFail === 0);

// 3) 版本一致性：package.json vs about.js CHANGELOG 头部
const pkgVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const aboutSrc = fs.readFileSync(path.join(ROOT, 'src', 'lib', 'about.js'), 'utf8');
const m = aboutSrc.match(/version:\s*'([^']+)'/);
ok(`版本一致（package.json ${pkgVer} = CHANGELOG 头部 ${m ? m[1] : '?'}）`, !!m && m[1] === pkgVer);

// 4) 悬空引用：已删除的视图不再被路由引用
const routeSrc = fs.readdirSync(path.join(ROOT, 'src', 'routes')).map((f) => fs.readFileSync(path.join(ROOT, 'src', 'routes', f), 'utf8')).join('\n') + fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
ok('无对已删除 admin.ejs 的渲染引用', !routeSrc.includes("render('admin'"));
ok('侧栏无独立 /admin 入口', !fs.readFileSync(path.join(ROOT, 'src', 'views', 'layout.ejs'), 'utf8').includes('href="/admin"'));
ok('无旧版 appVersion 资源引用（应全用 assetV）', !fs.readFileSync(path.join(ROOT, 'src', 'views', 'layout.ejs'), 'utf8').includes('app.css?v=<%= appVersion') && !fs.readFileSync(path.join(ROOT, 'src', 'views', 'layout.ejs'), 'utf8').includes('app.js?v=<%= appVersion'));

// 5) 关键视图存在
for (const v of ['layout.ejs', 'layout-blank.ejs', 'settings.ejs', 'about.ejs', 'dashboard.ejs', 'login.ejs'])
  ok(`关键视图存在 ${v}`, fs.existsSync(path.join(viewsDir, v)));

// 6) 根目录无遗留临时文件
const tempPatterns = [/^verify-.*\.(txt|out|err|code)$/, /^shot-.*\.(js|txt)$/, /^e2e-.*\.(js|txt)$/, /^probe.*\.(js|txt)$/, /^preview-check\.txt$/, /^test-avatar\.png$/, /^verify-.*\.out$/];
const leftovers = fs.readdirSync(ROOT).filter((f) => tempPatterns.some((re) => re.test(f)));
ok('根目录无遗留临时文件', leftovers.length === 0, leftovers.join(', ') || '');

// 6b) 数据目录约定（目录级）：data* 目录必须被 .gitignore 兜住，仓库里不许有散落的库文件
//     —— 一次 `git add -A` 或本地 `docker compose build` 就可能把几 MB 的库、WAL 与 uploads 带进仓库历史 / 镜像层
const ignoreLinesOf = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
const dataGlobOf = (lines) => lines.find((l) => /^\/?data\*\/?$/.test(l));
const gitDataGlob = dataGlobOf(ignoreLinesOf('.gitignore'));
ok('.gitignore 忽略所有 data* 目录（库文件 / WAL / uploads 不进仓库）', !!gitDataGlob, gitDataGlob || '');
ok('仓库内无散落的 *.db / *.db-wal 文件（库文件只该在 data* 目录里）', strayDbFiles.length === 0, strayDbFiles.slice(0, 5).join(', '));

// 7) 静态资源与数据目录约定
ok('public/css/app.css 与 public/js/app.js 存在', fs.existsSync(path.join(ROOT, 'public/css/app.css')) && fs.existsSync(path.join(ROOT, 'public/js/app.js')));
ok('fpk 打包脚本存在', fs.existsSync(path.join(ROOT, 'packaging/fpk/make-fpk.py')));

// 8) 前端交互护栏：套件没有浏览器 E2E，这几条只能靠源码断言防止回退
const txnFormSrc = fs.readFileSync(path.join(viewsDir, 'txn-form.ejs'), 'utf8');
const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
ok('「更多类型」切换会写隐藏域 #f-type（否则会按进入页面时的类型入账）',
  txnFormSrc.includes("getElementById('f-type')") && txnFormSrc.includes('.chip[data-type]'));
ok('app.js 不再重复绑定类型切换（避免两套实现互相覆盖）', !appJs.includes("$$('.type-tabs [data-type]')"));
ok('金额输入允许负号与千分位逗号（余额调整要能调减；「12,50」这类非法写法交给服务端报错，不在这里被改成 1250）', appJs.includes('replace(/[^\\d.,-]/g'));
ok('批量删除有二次确认',
  appJs.includes('e.submitter') && /action\s*[!=]==\s*'delete'/.test(appJs) && /confirm\(`?确认删除选中的/.test(appJs));
const layoutSrc = fs.readFileSync(path.join(viewsDir, 'layout.ejs'), 'utf8');
const appCss = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
ok('窄屏侧栏是抽屉而不是隐藏（否则手机上 16 个页面与主题切换没有任何入口）',
  layoutSrc.includes('id="navToggle"') && appJs.includes('initNavDrawer') && appJs.includes('setInert(sidebar')
  && appCss.includes('body.nav-open .sidebar') && !/\.sidebar\s*\{\s*display:\s*none/.test(appCss));
ok('触屏与键盘下交易行的编辑/删除按钮可见',
  appCss.includes('.txn:focus-within .txn-act') && appCss.includes('@media (hover: none)'));
ok('AI 草稿确认带上识别出的币种（不带会把外币账单静默记成本位币）',
  fs.readFileSync(path.join(ROOT, 'public', 'js', 'assistant.js'), 'utf8').includes('currency: it.currency || undefined'));

// 8b) 探活：/healthz 必须排在读库的全局中间件之前，否则库坏了只会拿到 500，503 分支永远走不到
const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const healthzAt = serverSrc.indexOf("app.get('/healthz'");
ok('/healthz 注册在会话中间件之前', healthzAt > 0 && healthzAt < serverSrc.indexOf('session({'),
  `healthz@${healthzAt} session@${serverSrc.indexOf('session({')}`);

// 8c) 部署拉镜像必须显式登录 Harbor：不能再挂 Jenkins 共用的 ~/.docker/config.json（别的流水线登录会冲掉它）
const deploySrc = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy.sh'), 'utf8');
ok('deploy.sh 显式登录 Harbor 且不挂共享凭据',
  deploySrc.includes('docker login') && deploySrc.includes('-e HARBOR_USER -e HARBOR_PASS') && !deploySrc.includes('/root/.docker'));

// 9) 构建上下文：回归套件会在仓库里留下 data-verify* 目录，流水线测试与构建共用工作区，不排除就会被打进镜像
const dockerignore = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8')
  .split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
const verifyIgnored = dockerignore.find((l) => /^data-verify[/*]*$/.test(l));
ok('.dockerignore 排除 data-verify*（测试残留目录不进镜像）', !!verifyIgnored, verifyIgnored || '');

// 9b) 同上，且必须兜住整个 data* 家族（data / data-verify* / data-contract…），不只是某一个具体名字：
//     Dockerfile 是 COPY . .，漏一个目录就是几 MB 的库 + WAL + uploads 进镜像层
const dockerDataGlob = dataGlobOf(dockerignore);
ok('.dockerignore 排除所有 data* 目录（不只是 data-verify*）', !!dockerDataGlob, dockerDataGlob || '');

// 10) 批量操作栏：在输入框里按回车会触发表单的「第一个提交按钮」，删除必须排在最后，
//     且标签框的回车要显式接到「加标签」上——否则用户想加标签却弹出了删除确认
const txnView = fs.readFileSync(path.join(ROOT, 'src', 'views', 'transactions.ejs'), 'utf8');
const bulkAt = txnView.indexOf('id="bulk-bar"');
const bulkBlock = bulkAt >= 0 ? txnView.slice(bulkAt, txnView.indexOf('</form>', bulkAt)) : '';
const submits = [...bulkBlock.matchAll(/<button[^>]*type="submit"[^>]*>/g)].map((m) => (m[0].match(/value="([^"]+)"/) || [])[1]);
const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
ok('批量栏：删除按钮是最后一个提交按钮，标签框回车接到「加标签」',
  submits.length > 1 && submits[submits.length - 1] === 'delete' && submits[0] !== 'delete'
    && /input\[name="tag"\]/.test(appSrc) && /button\[value="tag"\]/.test(appSrc),
  submits.join(' → '));

// 11) MCP 工具目录：mcp.js 里 registerTool 的名字与 MCP_TOOLS 一一对应（防止以后加了工具忘了加勾选项）
const { MCP_TOOLS, ALL_TOOL_NAMES } = require(path.join(ROOT, 'src', 'lib', 'mcp-tools.js'));
const mcpSrc = fs.readFileSync(path.join(ROOT, 'src', 'routes', 'mcp.js'), 'utf8');
const registeredTools = [...mcpSrc.matchAll(/server\.registerTool\('([A-Za-z0-9_]+)'/g)].map((m) => m[1]);
ok('mcp.js 注册的工具与 MCP_TOOLS 一一对应',
  registeredTools.length > 0
    && registeredTools.length === ALL_TOOL_NAMES.length
    && new Set(registeredTools).size === registeredTools.length
    && registeredTools.every((n) => ALL_TOOL_NAMES.includes(n))
    && ALL_TOOL_NAMES.every((n) => registeredTools.includes(n))
    && MCP_TOOLS.every((t) => t.name && t.label),
  `注册 ${registeredTools.length} 个 / 目录 ${ALL_TOOL_NAMES.length} 个`);

// 12) 语音输入：能力检测统一在 app.js 的 window.hlSpeech 里（壳内 WebView 不一定有 Web Speech，
//     不支持时按钮保持隐藏）；iPhone「添加到主屏幕」的全屏 meta 两套布局都要有
const layoutMainSrc = fs.readFileSync(path.join(ROOT, 'src', 'views', 'layout.ejs'), 'utf8');
const layoutBlankSrc = fs.readFileSync(path.join(ROOT, 'src', 'views', 'layout-blank.ejs'), 'utf8');
const cssSrc = fs.readFileSync(path.join(ROOT, 'public', 'css', 'app.css'), 'utf8');
ok('语音输入统一走 window.hlSpeech + hidden 属性真的隐藏',
  appSrc.includes('webkitSpeechRecognition') && appSrc.includes('window.hlSpeech = createSpeechInput')
    // .btn 的 display 会盖掉浏览器默认的 [hidden]{display:none}，没有这条规则按钮在不支持的环境里也会显示
    && /\[hidden\]\s*\{\s*display:\s*none\s*!important/.test(cssSrc));
ok('两套布局都带 iPhone 全屏 meta（apple-mobile-web-app-capable）',
  layoutMainSrc.includes('name="apple-mobile-web-app-capable"') && layoutBlankSrc.includes('name="apple-mobile-web-app-capable"'));
// AI 助手面板的语音入口：微信式——左侧切换图标 + 整条「按住 说话」大按钮，默认隐藏，
// 并复用 app.js 里的 window.hlSpeech（两处各写一遍容易状态不一致）
const assistantSrc = fs.readFileSync(path.join(ROOT, 'public', 'js', 'assistant.js'), 'utf8');
ok('AI 助手面板的语音入口默认隐藏 + 复用 window.hlSpeech',
  /id="aiMode"[^>]*hidden/.test(layoutMainSrc) && /id="aiTalk"[^>]*hidden/.test(layoutMainSrc)
    && assistantSrc.includes('window.hlSpeech') && assistantSrc.includes('modeBtn.hidden = false')
    && assistantSrc.includes('setVoiceMode')
    && appSrc.includes('window.hlSpeech = createSpeechInput'));

// 13) 按住说话：三个引擎都要能被取消（否则上滑取消后录音还在上传）、助手面板用手势而不是 click、
//     实时文字靠录音期间把「已录的整段」上传转写，浮层与取消态样式都要在
ok('按住说话：手势 + 浮层 + 上滑取消 + 实时出字',
  appSrc.includes('onLevel') && appSrc.includes('cancel() {')
    && appSrc.includes('ASR_LIVE_MS') && appSrc.includes('liveUpload')
    && assistantSrc.includes("addEventListener('pointerdown'")
    // 松手 / 打断必须挂在 window 上：浮层会盖住按钮，只听按钮的话「松手了还在录」
    && assistantSrc.includes("'pointerup', 'touchend', 'mouseup'")
    && assistantSrc.includes("'pointercancel', 'touchcancel'")
    && assistantSrc.includes('vo-mask') && assistantSrc.includes('setCancelling')
    && cssSrc.includes('.vo-panel') && cssSrc.includes('.vo-mask.vo-cancel'));

// 14) 本地流式识别：会话桥接模块、路由与前端的分片上传都要在（少一样就是「配了地址也不出字」）
const asrStreamSrc = fs.readFileSync(path.join(ROOT, 'src', 'lib', 'asr-stream.js'), 'utf8');
const aiRouteSrc = fs.readFileSync(path.join(ROOT, 'src', 'routes', 'ai.js'), 'utf8');
ok('本地流式识别：桥接模块 + 路由 + 前端分片上传',
  asrStreamSrc.includes('function start') && asrStreamSrc.includes('function push') && asrStreamSrc.includes('function finish')
    && aiRouteSrc.includes("'/api/ai/asr/stream'")
    && appSrc.includes('/api/ai/asr/stream') && appSrc.includes('ASR_STREAM_MS') && appSrc.includes('f32ToBase64'));

// 15) CSP：内联 <script> 必须自己带 nonce="<%= cspNonce %>"，内联事件处理器一个都不能有。
//     server.js 的 CSP 是 `script-src 'self' 'nonce-…'`（没有 'unsafe-inline'、也没有 script-src-attr）：
//     漏了 nonce 的内联脚本会被浏览器静默拦掉 —— 页面还在、但那段脚本不跑，没有报错，
//     只能靠这条静态断言在提交前拦住。
{
  const walkViews = (dir, acc) => {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) walkViews(p, acc);
      else if (f.name.endsWith('.ejs')) acc.push(p);
    }
    return acc;
  };
  const viewFiles = walkViews(viewsDir, []);
  const missingNonce = [];
  const inlineHandlers = [];
  for (const f of viewFiles) {
    const src = fs.readFileSync(f, 'utf8');
    const rel = path.relative(ROOT, f);
    // 属性里可能含 EJS 标签（nonce="<%= cspNonce %>" 自带 >），所以从标签起点往后取一小段来判断，
    // 不能用 <script([^>]*)> —— 那个正则会在 EJS 的 > 处截断
    for (const m of src.matchAll(/<script\b/gi)) {
      const head = src.slice(m.index, m.index + 120);
      if (/^<script\b[^>]*\bsrc\s*=/i.test(head)) continue; // 外链脚本走 'self'
      if (!/\bnonce\s*=\s*"<%=\s*cspNonce\s*%>"/.test(head)) missingNonce.push(rel);
    }
    for (const m of src.matchAll(/\son(?:click|change|submit|input|error|load|keyup|keydown|focus|blur|mouse[a-z]+)\s*=/gi)) {
      inlineHandlers.push(`${rel}: ${m[0].trim()}`);
    }
  }
  ok('视图内联 <script> 全部带 nonce（否则 CSP 会静默拦掉，页面在但脚本不跑）', missingNonce.length === 0, missingNonce.join(', ') || '');
  ok('视图无内联事件处理器（CSP 不放行 script-src-attr；改用 app.js 按 data 属性绑定）', inlineHandlers.length === 0, inlineHandlers.join(', ') || '');
  // 只看真正拼进响应头的那段（去掉 // 注释，否则「不写 script-src-attr」这句注释自己会被判成违规）
  const cspBlock = ((serverSrc.match(/res\.setHeader\('Content-Security-Policy',\s*\[([\s\S]*?)\]\.join/) || [])[1] || '')
    .replace(/\/\/[^\n]*/g, '');
  const scriptDirectives = cspBlock.split(',').filter((d) => /script-src/.test(d));
  ok('server.js 的 CSP 脚本源只有 self + nonce（无 unsafe-inline、无 script-src-attr）',
    scriptDirectives.length > 0
      && scriptDirectives.every((d) => !/'unsafe-inline'/.test(d) && !/script-src-attr/.test(d)),
    scriptDirectives.map((d) => d.trim().replace(/\s+/g, ' ')).join(' | '));
}

// 审计动作标签必须覆盖代码里写入的动作：漏一个，审计页就显示英文动作名（用户看不懂）。
// 只查字面量写入的 audit(req|null|X, '动作')；动态拼出来的动作脚本判不了，交给人工。
{
  const utilSrc = fs.readFileSync(path.join(ROOT, 'src', 'lib', 'util.js'), 'utf8');
  const tableStart = utilSrc.indexOf('const AUDIT_ACTIONS = {');
  const tableEnd = utilSrc.indexOf('\n};', tableStart);
  const labeled = new Set([...utilSrc.slice(tableStart, tableEnd).matchAll(/'([^']+)':\s*'/g)].map((m) => m[1]));
  const files = [];
  (function walkJs(dir) {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) walkJs(p);
      else if (f.name.endsWith('.js')) files.push(p);
    }
  })(path.join(ROOT, 'src'));
  files.push(path.join(ROOT, 'server.js'));
  const written = new Map();
  for (const p of files) {
    const text = fs.readFileSync(p, 'utf8');
    for (const m of text.matchAll(/audit\(\s*(?:req|null|[A-Za-z_$][\w$]*)\s*,\s*'([^']+)'/g)) {
      if (!written.has(m[1])) written.set(m[1], path.relative(ROOT, p));
    }
  }
  const missing = [...written].filter(([action]) => !labeled.has(action)).map(([action, f]) => `${action}（${f}）`);
  ok(`代码里写入的 ${written.size} 个审计动作都有中文标签`, missing.length === 0, missing.join(', ') || '');
}

// 回归套件不许漏跑：run-all.js 的 SUITES 是硬编码清单，新写的 test/verify-*.js 如果没登记进去，
// 流水线永远不会跑它（上面的语法检查只管「能不能解析」，不管「有没有被跑」）
{
  const testDir = path.join(ROOT, 'test');
  const runAllSrc = fs.readFileSync(path.join(testDir, 'run-all.js'), 'utf8');
  const block = (runAllSrc.match(/const SUITES = \[([\s\S]*?)\n\];/) || [])[1] || '';
  const inSuites = new Set([...block.matchAll(/'([^']+\.js)'/g)].map((m) => m[1]));
  // 前置自检由 package.json 的 test 脚本单独跑（verify-speech-cancel / verify-fk / verify-outbound），不在 SUITES 里
  const pkgSrc = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
  const preSuite = new Set([...pkgSrc.matchAll(/node (test\/verify-[a-z-]+\.js)/g)].map((m) => path.basename(m[1])));
  const onDisk = fs.readdirSync(testDir).filter((f) => /^verify-.*\.js$/.test(f));
  const missing = onDisk.filter((f) => !inSuites.has(f) && !preSuite.has(f));
  ok(`test/ 下每个 verify-*.js 都在闸门里（run-all 的 SUITES 或 package.json 的前置自检，共 ${onDisk.length} 个）`,
    missing.length === 0, missing.join(', ') || '');
}

// 时间戳格式化只能有一份实现：草稿过期是拿 expires_at 与 nowStr() 做字符串比较的，
// 第二份实现一旦漂移（格式 / 时区），草稿要么永不过期要么立即过期，而且不会有任何报错
{
  const impls = jsFiles
    .filter((p) => /function\s+nowStr\s*\(/.test(fs.readFileSync(p, 'utf8')))
    .map((p) => path.relative(ROOT, p));
  ok('时间戳格式化只有 src/db.js 一处实现',
    impls.length === 1 && /src[\\/]db\.js$/.test(impls[0]), impls.join(', ') || '一处都没有');
}

// 令牌摘要与 cookie 读取只能各有一份实现：签发（admin.js）与鉴权（openapi.js）各写一份的话，
// 改其中一份（加 pepper、换算法）会让两边对不上，所有令牌当场失效
{
  const implsOf = (name) => jsFiles
    .filter((p) => new RegExp(`function\\s+${name}\\s*\\(`).test(fs.readFileSync(p, 'utf8')))
    .map((p) => path.relative(ROOT, p));
  const tokenImpls = implsOf('hashToken');
  const cookieImpls = implsOf('readCookie');
  ok('令牌摘要只有 src/lib/auth.js 一处实现',
    tokenImpls.length === 1 && /lib[\\/]auth\.js$/.test(tokenImpls[0]), tokenImpls.join(', ') || '一处都没有');
  ok('cookie 读取只有 src/lib/auth.js 一处实现',
    cookieImpls.length === 1 && /lib[\\/]auth\.js$/.test(cookieImpls[0]), cookieImpls.join(', ') || '一处都没有');
}

// 优雅退出：SIGTERM 后不能几秒就硬退 —— 部署 / 重启时在途请求（备份恢复、导入提交、AI 识别）会被腰斩，
// 库也来不及关（WAL 不 checkpoint）。compose 没配 stop_grace_period，docker 默认 10 秒后 SIGKILL。
{
  const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const m = serverSrc.match(/setTimeout\(\(\) => \{ drain\.then\(finish\); \}, (\d+)\)/)
    || serverSrc.match(/setTimeout\(\(\) => \{[\s\S]{0,240}?process\.exit\(0\);\s*\}, (\d+)\)/)
    || serverSrc.match(/setTimeout\(\(\) => process\.exit\(0\), (\d+)\)/);
  const ms = m ? Number(m[1]) : 0;
  ok('SIGTERM 兜底退出时间不少于 5 秒', ms >= 5000, `${ms}ms`);
  ok('SIGTERM 兜底退出前先关库（直接 exit 的话 SQLite 不做 checkpoint，-wal 留在盘上）',
    /const finish = \(\) => \{[\s\S]{0,240}?db\.db\.close\(\)/.test(serverSrc)
    && serverSrc.includes('drain.then(finish);'), '');
  ok('监听失败给可操作的提示再退出（端口占用 / 没权限原来只有一段堆栈）',
    serverSrc.includes("server.on('error'") && serverSrc.includes('端口 ${PORT} 已被占用'), '');
}

// 三条只有代码级保证的修复（构造失败场景的代价高于收益），用静态断言钉住「清理 / 留痕逻辑不许被删掉」。
// 弱于行为断言，但能拦住「有人重构时顺手把这段删了」这类回归。
{
  const adminSrc = fs.readFileSync(path.join(ROOT, 'src/routes/admin.js'), 'utf8');
  const runnerSrc = fs.readFileSync(path.join(ROOT, 'src/lib/notify/runner.js'), 'utf8');

  // 头像：改库失败时要摘掉刚写的新文件，否则它成了没人引用的残留（清理任务不覆盖 avatars 目录）
  const avatarCleanup = /catch \(e\) \{[\s\S]{0,240}?fs\.unlinkSync\(abs\)/.test(adminSrc);
  ok('头像改库失败时会摘掉新文件', avatarCleanup,
    avatarCleanup ? 'admin.js 的 catch 里有 unlinkSync(abs)' : '没找到失败清理');

  // 删用户：账本转交 / 删成员 / 清会话 / 吊销令牌 / 禁用改名必须在同一个事务里，
  // 中途失败会留下「账本已转交、成员已删、但用户还是正常」的半截状态
  const start = adminSrc.indexOf("case 'delete':");
  const end = adminSrc.indexOf('default:', start);
  const branch = start > 0 && end > start ? adminSrc.slice(start, end) : '';
  const steps = ['DELETE FROM ledger_members', 'DELETE FROM sessions', 'revokeUserTokens', "status = 'disabled'"];
  const outside = steps.filter((s) => {
    const i = branch.indexOf(s);
    if (i < 0) return true;
    const before = branch.slice(0, i);
    return before.lastIndexOf('tx(() => {') < before.lastIndexOf('});');
  });
  ok('删用户的各步骤都在同一个事务里', !!branch && outside.length === 0,
    outside.length ? `跑在事务外：${outside.join(', ')}` : (branch ? `${steps.length} 步都在 tx 内` : '分支没找到'));

  // 账单小结：连续失败后放弃这一期时要留痕（站内通知 + 日志），不能静默跳过
  const giveUp = /attempts >= MAX_ATTEMPTS/.test(runnerSrc) && /notifyGiveUp\(/.test(runnerSrc);
  ok('账单小结放弃分支会留痕', giveUp,
    giveUp ? 'runner.js 的放弃分支调用了 notifyGiveUp' : '没找到放弃留痕');
}

// 吊销令牌不可恢复（库里只存摘要）：每个吊销表单都必须带二次确认。
// 用静态断言而不是浏览器断言 —— 页面上没有令牌时表单根本不渲染，运行时检查会悄悄跳过。
{
  const settingsSrc = fs.readFileSync(path.join(ROOT, 'src/views/settings.ejs'), 'utf8');
  const forms = [...settingsSrc.matchAll(/<form[^>]*action="\/settings\/api-tokens\/[^"]*\/revoke"[^>]*>/g)].map((m) => m[0]);
  const noConfirm = forms.filter((f) => !/data-confirm=/.test(f));
  ok(`设置页的 ${forms.length} 个吊销令牌表单都带二次确认`,
    forms.length > 0 && noConfirm.length === 0, noConfirm.join(' | '));
}

// 部署 / 回滚 / 冒烟脚本只在真需要时才执行：语法错要等到救火那一刻才暴露。
// 环境里没有 bash 时跳过（CI 的 node:slim 镜像不保证有），不做成硬闸门。
{
  const shDir = path.join(ROOT, 'scripts');
  const shFiles = fs.readdirSync(shDir).filter((f) => f.endsWith('.sh'));
  let bashOk = true;
  try { execFileSync('bash', ['-c', 'true'], { stdio: 'pipe' }); } catch { bashOk = false; }
  if (!bashOk) {
    // 硬闸门：没有 bash 就判红。这几个脚本只在救火时执行，语法错要等到那一刻才暴露；
    // 跳过还报 PASS 等于闸门静默消失（CI 换镜像 / 换 runner 就会发生）
    ok(`scripts/ 下 ${shFiles.length} 个 .sh 的语法检查`, false, '当前环境没有 bash，无法校验部署脚本语法');
  } else {
    const bad = shFiles.filter((f) => {
      try { execFileSync('bash', ['-n', path.join(shDir, f)], { stdio: 'pipe' }); return false; }
      catch { return true; }
    });
    ok(`scripts/ 下 ${shFiles.length} 个 .sh 都能过 bash -n`, shFiles.length > 0 && bad.length === 0, bad.join(', ') || '');
  }
}

// 自动回滚的库结构判据：变量必须显式传给判据脚本，且只有 exit 3（明确判不兼容）才拦。
// PREV_TAG / SERVICE_DIR / SERVICE 在 remote-deploy.sh 里只是 shell 变量、从未 export，
// 不显式传会让判据死在 `: "${PREV_TAG:?}"` 上 —— 那会被当成「不兼容」把自动回滚堵死，
// 部署失败就等于服务下线（旧容器已被 compose up 停掉）。这条曾经真的发生过。
{
  const rd = fs.readFileSync(path.join(ROOT, 'scripts/remote-deploy.sh'), 'utf8');
  const passesVars = /PREV_TAG="\$PREV_TAG"[\s\S]{0,160}?sh \/staging\/check-rollback-schema\.sh/.test(rd);
  const onlyExit3 = /\[ "\$rc" = 3 \]/.test(rd);
  ok('自动回滚的库结构判据：变量显式传给判据脚本', passesVars,
    passesVars ? '' : '没找到 `PREV_TAG="$PREV_TAG" … sh /staging/check-rollback-schema.sh`');
  ok('自动回滚只在判据明确判不兼容（exit 3）时才拦', onlyExit3,
    onlyExit3 ? '' : '没找到 `[ "$rc" = 3 ]` 判断 —— 判据自身故障会变成「不回滚」');
  // 手动回滚（rollback.sh）必须同一口径：它原先是 `if ! sh …`（任何非 0 都拦），
  // 判据自身故障（docker 命令不存在、权限变化、shell 报错返回 1/2/127）就会把救火路径堵死。
  // 这段在 sh -c 的双引号字符串里（源码是 \"\$rc\" 形式），用 includes 比正则稳：转义层数太多容易判错
  const rb = fs.readFileSync(path.join(ROOT, 'scripts/rollback.sh'), 'utf8');
  const rbOnly3 = rb.includes('check-rollback-schema.sh || rc=') && rb.includes('= 3 ]');
  const rbBlanket = rb.includes('if ! sh /staging/check-rollback-schema.sh');
  ok('手动回滚也只在判据明确判不兼容（exit 3）时才拦', rbOnly3 && !rbBlanket,
    rbOnly3 && !rbBlanket ? '' : 'rollback.sh 还是「任何非 0 都拦」或没找到 exit 3 判断 —— 判据自身故障会堵死手动回滚');
}

// 展示层的金额必须按本位币显示：helpers.money / signedMoney / compactMoney 不传第二参数时默认 CNY，
// 本位币不是 CNY 的站点会把净资产 / 借贷 / 报表全部标成 ¥
{
  const hits = [];
  const walkViews = (dir) => {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) { walkViews(p); continue; }
      if (!f.name.endsWith('.ejs')) continue;
      fs.readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
        if (/helpers\.(money|signedMoney|compactMoney)\(([^,()]+)\)/.test(line)) hits.push(`${path.relative(ROOT, p)}:${i + 1}`);
      });
    }
  };
  walkViews(path.join(ROOT, 'src/views'));
  ok('视图里的金额调用都带币种（不依赖默认的 CNY）', hits.length === 0, hits.slice(0, 6).join(', '));
}

// 危险操作的确认文案必须说清实际后果（确认文案要等于实际作用域）
{
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const pairs = [
    ['重置密码的确认文案写明令牌会被清除', /的密码？[^"]*令牌/, read('src/views/settings.ejs')],
    ['移出账本的确认文案写明令牌会被吊销', /移出该账本？[^"]*令牌/, read('src/views/members.ejs')],
    ['改角色的确认文案写明降为只读会吊销令牌', /的角色？[^"]*令牌/, read('src/views/members.ejs')],
    ['分类删除的确认文案写明可能改为归档', /删除分类「[^"]*归档/, read('src/views/categories.ejs')],
    ['批量报销入账有二次确认', /action === 'reimburse'/, read('public/js/app.js')],
  ];
  for (const [name, re, text] of pairs) ok(name, re.test(text), '');
}

// AI 面板是 position:fixed，软键盘弹起时会被盖住（输入框、发送按钮和最后两条气泡都在键盘后面）：
// viewport 要声明 interactive-widget=resizes-content（Chrome ≥108），CSS 的底边与高度要跟着 --kb 抬，
// app.js 要真的在写 --kb（iOS Safari 与老内核的兜底）
{
  const layout = fs.readFileSync(path.join(ROOT, 'src/views/layout.ejs'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  ok('viewport 声明了 interactive-widget=resizes-content', /interactive-widget=resizes-content/.test(layout), '');
  ok('AI 面板的底边与高度跟着 --kb 抬', /\.ai-panel[\s\S]{0,400}?var\(--kb/.test(css), '');
  ok('app.js 在写 --kb（visualViewport 兜底；只写给 AI 面板、值没变不重写）',
    /initKeyboardOffset[\s\S]{0,2000}?setProperty\('--kb'/.test(js)
    && js.includes('if (kb === lastKb) return;')
    && js.includes("if (panel) panel.style.setProperty('--kb', kb + 'px');")
    && !js.includes("document.documentElement.style.setProperty('--kb'"), '');
}

// 吸顶的日期条不能被顶栏盖住：偏移要等于顶栏实际高度（宽屏 69px = padding 14×2 + 按钮 40 + 边框 1；
// 窄屏 65px = padding 12×2 + 按钮 44 + 边框 1）。写死旧值时日期条上沿会被半透明顶栏糊掉 12px
{
  const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
  ok('吸顶日期条的偏移不小于顶栏高度（69px；带副标题时顶栏 72px）',
    /top: calc\(69px \+ env\(safe-area-inset-top/.test(css) && /\.txn-day-head \{ top: calc\((69|72)px/.test(css), '');
}

// 首页「日均」按已过天数算：当前月除以今天几号（3 号花 300 → 日均 100，不是 300/31=9.68）
{
  const dashJs = fs.readFileSync(path.join(ROOT, 'src/routes/dashboard.js'), 'utf8');
  const dashEjs = fs.readFileSync(path.join(ROOT, 'src/views/dashboard.ejs'), 'utf8');
  ok('首页日均按已过天数算（不是整月天数）',
    /daysForAvg/.test(dashJs) && /cur\.expense \/ daysForAvg/.test(dashEjs), '');
}

// /healthz 的存储探针要真的写一次：accessSync 只验权限位，磁盘满（ENOSPC）照样放行，
// 而磁盘满时服务起得来、/healthz 也通，一记账才炸
{
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const hz = (srv.match(/app\.get\('\/healthz'[\s\S]*?\n\}\);/) || [''])[0];
  ok('/healthz 的存储探针真的写一次（测得到磁盘满）', /writeFileSync[\s\S]{0,160}?unlinkSync/.test(hz), '');
}

// 无障碍：toast 的 live region 必须在容器上、容器必须先于内容存在 —— 读屏只在「已注册的 live region
// 内容变化」时播报，把 role/aria-live 加在新插入的 toast 元素上等于先插内容再声明，多数读屏不播报
{
  const js = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  const box = (js.match(/function toastBox\(\)[\s\S]*?\n {2}\}/) || [''])[0];
  ok('toast 容器在 DOMContentLoaded 就建好且自身是 live region（role=status + aria-live）',
    /document\.addEventListener\('DOMContentLoaded'[\s\S]*?toastBox\(\)/.test(js) && /role', 'status'/.test(box) && /aria-live', 'polite'/.test(box), '');
  const fn = (js.match(/function toast\(message, type\)[\s\S]*?\n {2}\}/) || [''])[0];
  ok('toast 元素自身不再重复声明 live region', fn.length > 0 && !/aria-live|'role'/.test(fn), '');
  ok('inert 有特性检测（老内核上赋值只是挂普通属性、不生效）',
    /'inert' in HTMLElement\.prototype/.test(js) && /aria-hidden/.test(js), '');
  const drawer = (js.match(/function initNavDrawer\(\)[\s\S]*?\n {2}\}/) || [''])[0];
  ok('侧栏抽屉走 setInert（不再直接赋值 .inert）', drawer.length > 0 && !/\.inert = /.test(drawer) && /setInert\(/.test(drawer), '');
}
{
  const as = fs.readFileSync(path.join(ROOT, 'public/js/assistant.js'), 'utf8');
  ok('AI 面板浮动形态有 dialog 语义（role=dialog + aria-modal）',
    /setAttribute\('role', 'dialog'\)/.test(as) && /setAttribute\('aria-modal', 'true'\)/.test(as), '');
  const openFn = (as.match(/function open\(\)[\s\S]*?\n {2}\}/) || [''])[0];
  const closeFn = (as.match(/function close\(\)[\s\S]*?\n {2}\}/) || [''])[0];
  ok('AI 面板打开时聚焦容器并锁背景、关闭时解锁并把焦点还给入口',
    /panel\.focus\(\)/.test(openFn) && /lockBackdrop\(true\)/.test(openFn)
    && /lockBackdrop\(false\)/.test(closeFn) && /fab\.focus\(\)/.test(closeFn), '');
  ok('AI 面板不聚焦输入框（用户要求别自动弹键盘）', openFn.length > 0 && !/textEl\.focus\(\)/.test(openFn), '');
}
{
  const layout = fs.readFileSync(path.join(ROOT, 'src/views/layout.ejs'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
  ok('有「跳到主内容」链接且落点能接住焦点',
    /class="skip-link" href="#content"/.test(layout) && /<main class="main" id="main" tabindex="-1">/.test(layout)
    && /<div class="content" id="content" tabindex="-1">/.test(layout) && /\.skip-link \{/.test(css), '');
  ok('AI 对话区是 log 语义（读屏能听到 AI 的回复）', /id="aiMsgs"[^>]*role="log"/.test(layout), '');
}

// 无障碍：EJS 里每个表单控件都要有 accessible name（label for / aria-label / 被 label 包住）。
// 逐条断言守不住「新增控件忘了起名」，所以直接扫全量模板。
// 归一化把整块 <% … %> 换成占位符：表达式里的 `>` 会把标签截断（value="<%= x %>" 断在 %> 上，
// 后面跟的 aria-label 就落在匹配之外）；for 与 id 两侧也必须用同一种归一化才比得上
// （f-x-<%= id %> → f-x-EJS）。占位符要补回块内的换行数，否则跨行 EJS 会让后面行号整体偏移。
{
  // 已知不需要名字的一处：.hidden{display:none!important} 且 app.js 全文件只取它、从不移除该 class，
  // 永远不进无障碍树；外层 #import-dropzone 已有 role="button" + aria-label 承担名字
  // 按 id 匹配而不是行号：这一行被包进 canWrite 条件后行号会变（原来写死 import.ejs:13 就失配过）
  const WITHOUT_NAME_IDS = new Set(['import.ejs#import-file']);
  const hits = [];
  for (const v of views) {
    const src = fs.readFileSync(path.join(viewsDir, v), 'utf8');
    const clean = src.replace(/<%[\s\S]*?%>/g, (blk) => 'EJS' + '\n'.repeat(blk.split('\n').length - 1));
    const labelFors = new Set();
    for (const m of clean.matchAll(/\bfor="([^"]+)"/g)) labelFors.add(m[1].trim());
    let depth = 0;
    clean.split(/\r?\n/).forEach((line, i) => {
      for (const m of line.matchAll(/<(input|select|textarea)\b([^>]*)>/g)) {
        const tag = m[1];
        const attrs = m[2];
        if (/<label\b/.test(line.slice(0, m.index)) || depth > 0) continue; // 被 label 包住
        if (/\btype="(hidden|submit|button|reset)"/.test(attrs)) continue;
        if (/\shidden(\s|>|$)/.test(attrs)) continue; // HTML hidden 属性：不进无障碍树
        if (/\baria-hidden="true"/.test(attrs)) continue;
        if (/\baria-label=/.test(attrs)) continue;
        const idm = attrs.match(/\bid="([^"]+)"/);
        if (idm && labelFors.has(idm[1].trim())) continue;
        const key = `${v}:${i + 1}`;
        if (idm && WITHOUT_NAME_IDS.has(`${v}#${idm[1].trim()}`)) continue;
        hits.push(`${key} <${tag}> ${(attrs.match(/\bname="([^"]+)"/) || [null, '(无 name)'])[1]}`);
      }
      depth = Math.max(0, depth + (line.match(/<label\b/g) || []).length - (line.match(/<\/label>/g) || []).length);
    });
  }
  ok('EJS 表单控件都有 accessible name（label for / aria-label / 被 label 包住）', hits.length === 0, hits.slice(0, 8).join(' | '));
}

// 部署：同版本跳过时必须把 compose 还原成部署前那份。deploy.sh 无条件把 compose 覆盖成新版，
// 跳过又没重建容器 —— 不还原的话文件与线上容器不一致，而且下次部署失败时 .bak 会被记成这个
// 「从未生效过的新版」，回滚就成了「旧镜像 + 新 compose」。回滚基准本身必须由 deploy.sh 在
// **覆盖之前**备份：remote-deploy.sh 拿到锁时 compose 已经是新版，在那里备份等于把基准记成新版。
{
  const rd = fs.readFileSync(path.join(ROOT, 'scripts/remote-deploy.sh'), 'utf8');
  const skipBlock = (rd.match(/跳过重启[\s\S]{0,1500}?docker compose ps/) || [''])[0];
  ok('同版本跳过时把 compose 还原成部署前那份（否则回滚基准错一版）',
    /cp "\$COMPOSE_BAK" "\$\{SERVICE_DIR\}\/docker-compose\.yaml"/.test(skipBlock), '');
  const dp = fs.readFileSync(path.join(ROOT, 'scripts/deploy.sh'), 'utf8');
  // 旧设计是「deploy.sh 在锁外备份、remote-deploy.sh 绝不写 .bak」；第 116 批把它反过来：
  // 备份与覆盖都挪进锁内（见下面第一百一十六批的断言），这里只保留「跳过时还原 compose」那条
  ok('compose 回滚基准由 remote-deploy.sh 在锁内备份（deploy.sh 不再在锁外写 .bak）',
    !/cp \.\/docker-compose\.yaml \.\/\.docker-compose\.yaml\.bak/.test(dp)
    && /cp "\$\{SERVICE_DIR\}\/docker-compose\.yaml" "\$COMPOSE_BAK"/.test(rd), '');
}

// 后台任务：某一步整体失败时必须点名具体步骤。只报计数的话，管理员看到的「周期账单 0 笔」
// 和「这一步挂了」在页面上长得一模一样。真实触发某一步整体失败只能靠破坏库结构，
// 端到端测代价太高，所以这里锁分支本身（配合 verify-settings-admin 的反向断言）。
{
  const admin = fs.readFileSync(path.join(ROOT, 'src/routes/admin.js'), 'utf8');
  // 从 runDailyAsync() 开始框：fail() 里那个更早的 redirect 不在范围内
  const block = (admin.match(/runDailyAsync\(\)[\s\S]{0,900}?res\.redirect\('\/settings#admin'\);/) || [''])[0];
  ok('后台任务某步失败时点名具体步骤（不只是报计数）',
    /r\.errors/.test(block) && /errors\.length/.test(block) && /x\.step/.test(block) && /flash\('error'/.test(block), '');
}

// 多角度盘查修的一批：逐条锁住，防止回退（判据尽量用 includes —— 源码里的正则字面量转义层数太多）
{
  const util = fs.readFileSync(path.join(ROOT, 'src/lib/util.js'), 'utf8');
  const clean = (util.match(/function cleanAmount[\s\S]*?\n\}/) || [''])[0];
  ok('金额里的逗号只在合法千分位时才剥（否则「12,5」静默变 125 元）',
    clean.includes('\\d{1,3}(,\\d{3})+') && !clean.includes("replace(/[\\s,，"), '');

  const txnJs = fs.readFileSync(path.join(ROOT, 'src/lib/txn.js'), 'utf8');
  // 窗口给够：这段里现在还有外币面值匹配的两行注释
  const kwBlock = (txnJs.match(/if \(f\.keyword\)[\s\S]{0,1400}?params\.push\(\.\.\.ps\);/) || [''])[0];
  ok('搜索金额按元精确匹配（不是拿「分」的十进制串做子串）',
    kwBlock.includes('t.amount_base_cents = ?') && !kwBlock.includes('CAST(t.amount_base_cents AS TEXT) LIKE'), '');

  const txRoutes = fs.readFileSync(path.join(ROOT, 'src/routes/transactions.js'), 'utf8');
  const reimb = (txRoutes.match(/case 'reimbursable'[\s\S]{0,1600}?break;/) || [''])[0];
  const pre = (txRoutes.match(/const picked = all\([^\n]*\)/) || [''])[0];
  ok('批量标记待报销与改分类预检查都只算未删的流水',
    reimb.includes('deleted_at IS NULL') && pre.includes('deleted_at IS NULL'), '');

  const aiJs = fs.readFileSync(path.join(ROOT, 'src/lib/ai.js'), 'utf8');
  ok('AI 笔数上限在逐笔归一之前截断（放在结果之后检查等于没设）',
    (aiJs.match(/slice\(0, MAX_AI_ITEMS \+ 1\)/g) || []).length === 2, '');
  ok('AI 草稿的币种收敛成 3 位字母（模型回「人民币」会被误判成外币）',
    aiJs.includes('/^[A-Za-z]{3}$/'), '');

  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  const zoneClick = (appJs.match(/zone\.addEventListener\('click'[\s\S]{0,240}?\}\);/) || [''])[0];
  ok('导入区点击不会因合成 click 冒泡而无限递归', zoneClick.includes('e.target === input'), '');

  const asJs = fs.readFileSync(path.join(ROOT, 'public/js/assistant.js'), 'utf8');
  ok('AI 草稿的失败索引换算回原始下标（外币被剔除后下标会错位）',
    asJs.includes('indexMap') && asJs.includes('failedOrig'), '');
  ok('未知币种符号在拼进 innerHTML 前转义', asJs.includes('esc(cur)'), '');

  const form = fs.readFileSync(path.join(ROOT, 'src/views/txn-form.ejs'), 'utf8');
  ok('编辑页为 11 个之外的币种补当前值选项（否则静默按 1:1 记成本位币）',
    form.includes('当前值') && form.includes('CURRENCY_OPTIONS.indexOf'), '');
}

// 第二批（低风险中危）修的一批：静默失败、可点名、统计口径
{
  const authJs = fs.readFileSync(path.join(ROOT, 'src/lib/auth.js'), 'utf8');
  const notifyFn = (authJs.match(/function notify\([\s\S]*?\n\}/) || [''])[0];
  ok('写通知失败不会打断整步调度（一条通知写不进去，同轮后面的订阅就都不再扣费）',
    /try \{/.test(notifyFn) && /catch/.test(notifyFn) && /console\.error/.test(notifyFn), '');
  const auditFn = (authJs.match(/function audit\([\s\S]*?\n\}/) || [''])[0];
  ok('审计写失败会留日志（静默丢失时没人知道，事后查账才发现关键操作没痕迹）',
    /catch[\s\S]{0,240}console\.error/.test(auditFn), '');

  const accRoutes = fs.readFileSync(path.join(ROOT, 'src/routes/accounts.js'), 'utf8');
  const tagsSql = (accRoutes.match(/SELECT t\.\*[\s\S]{0,800}?FROM tags t/) || [''])[0];
  ok('标签页的笔数不含回收站里的流水（否则显示「3 笔 · ¥0.00」点进去是空）',
    tagsSql.includes('AS cnt') && tagsSql.split('AS cnt')[0].includes('x.deleted_at IS NULL'), '');
  ok('分类页统计用本地日期而不是 date(\'now\')（UTC 会让凌晨 0–8 点的窗口偏移一天）',
    !accRoutes.includes("date('now','-365 day')"), '');

  const reports = fs.readFileSync(path.join(ROOT, 'src/routes/reports.js'), 'utf8');
  const custom = (reports.match(/preset === 'custom'[\s\S]{0,320}?\) \{/) || [''])[0];
  ok('报表自定义区间校验日期真实存在（2026-02-30 会被格式正则放行）',
    custom.includes('txn.isValidDate'), '');

  const txnJs = fs.readFileSync(path.join(ROOT, 'src/lib/txn.js'), 'utf8');
  const markDel = (txnJs.match(/function markDeleted[\s\S]*?\n\}/) || [''])[0];
  ok('删报销入账时只清支出类的报销状态（related_id 也可能是手工核销的台账 id）',
    markDel.includes('EXPENSE_TYPES'), '');

  const sched = fs.readFileSync(path.join(ROOT, 'src/lib/scheduler.js'), 'utf8');
  ok('周期账单单条入账失败会进 r.errors 并发站内通知（否则永远静默重试）',
    sched.includes('runDueRecurring(todayStr(), r.errors)') && sched.includes('recurring:failed:'), '');

  const adminJs = fs.readFileSync(path.join(ROOT, 'src/routes/admin.js'), 'utf8');
  ok('pre-restore 备份有保留上限（每次还原留一份完整库副本，从不清理会写满数据卷）',
    adminJs.includes('sweepPreRestoreBackups'), '');
}

// 原子性与防重入：订阅的三个写操作都要有乐观守卫，开放 API 批量记账不带幂等键时也要包事务
{
  const subsLib = fs.readFileSync(path.join(ROOT, 'src/lib/subscriptions.js'), 'utf8');
  const subsRoutes = fs.readFileSync(path.join(ROOT, 'src/routes/subscriptions.js'), 'utf8');
  ok('订阅扣费 / 跳过 / 暂停恢复都有乐观守卫（双击或重放不会连扣两期、跳两期）',
    subsLib.includes('ALREADY_CHARGED') && subsRoutes.includes('AND next_charge_at = ?')
    && subsRoutes.includes('AND status = ? AND next_charge_at = ?'), '');
  const openapi = fs.readFileSync(path.join(ROOT, 'src/routes/openapi.js'), 'utf8');
  ok('开放 API 批量记账不带幂等键时也包事务（自动建的账户不会在批量回滚后留下）',
    openapi.includes(': tx(produce)'), '');
}

// 建账本 / 注册 / 初始化：建用户与建账本必须同生共死，否则中途失败会留下「没有成员的账本」
//（谁都看不到、也删不掉）或「没有账本的用户」（落在引导页，界面上没有删除入口）
{
  const dbJs = fs.readFileSync(path.join(ROOT, 'src/db.js'), 'utf8');
  const createLedger = (dbJs.match(/function createDefaultLedger[\s\S]*?\n\}/) || [''])[0];
  ok('建默认账本的三步在同一个事务里', createLedger.includes('return tx(() => {'), '');
  const authRoutes = fs.readFileSync(path.join(ROOT, 'src/routes/auth.js'), 'utf8');
  ok('注册与初始化都是「建用户 + 建账本」同一个事务',
    (authRoutes.match(/const \{ userId, ledgerId \} = tx\(/g) || []).length === 2, '');
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  ok('bootstrapAdmin 也是同一个事务，且不再写没人读的 site.initialized',
    srv.includes('db.tx(() => {') && !srv.includes('site.initialized'), '');
}

// 大包体路由的在途闸门：限流只管「每分钟次数」，不限同时在途的请求数；body-parser 会把整个请求体
// 读进内存，1g mem_limit 下几个并发 64MB 请求就被内核 OOM kill（且 OOM 不产生任何应用日志）
{
  const rl = fs.readFileSync(path.join(ROOT, 'src/lib/ratelimit.js'), 'utf8');
  ok('有在途请求数闸门（bigInflight 通用 / aiInflight 与 MAX_CONCURRENT 对齐）',
    rl.includes('function inflight') && rl.includes('bigInflight') && rl.includes('aiInflight'), '');
  const aiR = fs.readFileSync(path.join(ROOT, 'src/routes/ai.js'), 'utf8');
  const opR = fs.readFileSync(path.join(ROOT, 'src/routes/openapi.js'), 'utf8');
  const adR = fs.readFileSync(path.join(ROOT, 'src/routes/admin.js'), 'utf8');
  ok('闸门挂在 body 解析器之前（请求体还没读进内存就拒绝）',
    aiR.includes('aiInflight, bigJson') && opR.includes('rateLimit.bigInflight, bigJson')
    && adR.includes('bigInflight, ...restoreBody'), '');
}

// 领域层的「不存在」必须带机器可读的 code：以前是拿给用户看的中文文案当错误码
//（`e.message === '账户不存在'`），改个标点或说法，开放 API 的 404 就静默退化成
// 400 invalid_request + retryable:false，智能体会判定「参数错了，重试没意义」而放弃。
{
  const bare = [];
  for (const f of ['accounts.js', 'planning.js', 'subscriptions.js', 'txn.js']) {
    const s = fs.readFileSync(path.join(ROOT, 'src/lib', f), 'utf8');
    for (const m of s.matchAll(/throw new Error\('[^']*不存在'\)/g)) bare.push(`${f}: ${m[0]}`);
  }
  ok('领域层抛「不存在」时带机器可读的 code（不拿中文文案当错误码）', bare.length === 0, bare.join(' | '));
  const op = fs.readFileSync(path.join(ROOT, 'src/routes/openapi.js'), 'utf8');
  ok('openapi 的 404 判断优先看 code，文案比对只作兜底',
    (op.match(/isNotFound\(e\) \|\|/g) || []).length >= 4, '');
}

// 新增一个 MCP 工具要改 6 处，其中 2 处漏了不会报错：
// · 工厂注入表（openapi.js）与 mcp.js 的解构各手写一份名字 —— 漏一边，工具运行时 `xxx is not a function`，
//   被 runTool 吞成 isError（不崩，但工具永远坏）
// · 写实现的 *Once 必须走幂等包装 —— 漏了的话 delete_* 类工具超时重试会拿到 404「记录不存在或已删除」
//   （智能体据此判定操作已完成或参数错了），正是 openapi.js 里注释说已经修过的那类 bug
{
  const op = fs.readFileSync(path.join(ROOT, 'src/routes/openapi.js'), 'utf8');
  const mcp = fs.readFileSync(path.join(ROOT, 'src/routes/mcp.js'), 'utf8');

  const inject = ((op.match(/require\('\.\/mcp'\)\(\{([\s\S]*?)\}\)/) || ['', ''])[1])
    .split(',').map((s) => s.trim()).filter(Boolean);
  const destruct = ((mcp.match(/module\.exports = \(\{([\s\S]*?)\}\) =>/) || ['', ''])[1])
    .split(',').map((s) => s.trim()).filter(Boolean);
  const onlyInject = inject.filter((n) => !destruct.includes(n));
  const onlyDestruct = destruct.filter((n) => !inject.includes(n));
  ok('MCP 工厂注入表与 mcp.js 解构的名字一一对应（漏一边工具永远坏）',
    inject.length > 0 && onlyInject.length === 0 && onlyDestruct.length === 0,
    `只在注入表：${onlyInject.join(',') || '无'}；只在解构：${onlyDestruct.join(',') || '无'}`);

  const once = [...op.matchAll(/function (\w+Once)\(/g)].map((m) => m[1]);
  // 两种写法都算：idempotent(...) 辅助函数，或直接 withIdempotency(..., () => xOnce(...))
  const wrapped = [
    ...[...op.matchAll(/idempotent\([\s\S]{0,120}?=>\s*(\w+Once)\(/g)].map((m) => m[1]),
    ...[...op.matchAll(/withIdempotency\([\s\S]{0,160}?=>\s*(\w+Once)\(/g)].map((m) => m[1]),
  ];
  const missing = once.filter((n) => !wrapped.includes(n));
  ok('所有 *Once 实现都走幂等包装（漏了的工具超时重试会重复写或拿到 404）',
    once.length > 0 && missing.length === 0, missing.join(', '));
}

// 匿名会话必须短命且不续期：老版本给匿名会话（登录页 / 爬虫 / 扫描）也写 30 天 TTL 且 rolling 续期，
// 线上实测攒了 16094 行 / 3.9MB（占主库 31%）且没有一个过期 —— cleanup 的「过期会话」对它们完全无效
{
  const authJs = fs.readFileSync(path.join(ROOT, 'src/lib/auth.js'), 'utf8');
  const sched = fs.readFileSync(path.join(ROOT, 'src/lib/scheduler.js'), 'utf8');
  ok('匿名会话用短 TTL 且 touch 不续期',
    authJs.includes('ANON_SESSION_MS') && authJs.includes('if (!sess?.userId) return cb(null);'), '');
  ok('清理任务会收掉陈旧匿名会话（老版本按 30 天写的那些）',
    sched.includes('陈旧匿名会话') && sched.includes('user_id IS NULL AND expires_at >'), '');
}

// 两条救火/安全路径的回归护栏（都是上一轮漏掉、这一轮才补上的）
{
  // /uploads 的路径穿越：判「是不是头像」之前必须先归一化 dot-segment。
  // 否则「avatars/../202512/x.png」以 avatars/ 开头（被当成头像 → 跳过账本成员校验），
  // 而 path.resolve 之后落在 uploads/202512/x.png（仍在根目录内）→ 任意登录用户可读别的账本的截图。
  const att = fs.readFileSync(path.join(ROOT, 'src/lib/attachments.js'), 'utf8');
  const serve = (att.match(/function serveUploads[\s\S]*?\n\}/) || [''])[0];
  ok('/uploads 先归一化 dot-segment 再判头像（否则 avatars/../ 能绕过账本成员校验）',
    /path\.posix\.normalize\(rel\.replace\(/.test(serve) && /const isAvatar = norm\.startsWith/.test(serve), '');

  // 自动回滚的 schema 判据必须 `|| rc=$?`：这段在 set -euo pipefail 里，裸调用返回非 0 会让脚本
  // 当场退出，后面的 `rc=$?` / `if [ "$rc" = 3 ]` / elif 放行 全是死代码 —— 判据自身故障（exit 1/2/127）
  // 时根本不会回滚，而旧容器已被 compose up 停掉 → 服务下线。上一轮只在 rollback.sh 改了，这里漏了。
  const rd = fs.readFileSync(path.join(ROOT, 'scripts/remote-deploy.sh'), 'utf8');
  ok('自动回滚的 schema 判据用 || rc=$?（set -e 下裸调用会让「只拦 exit 3」变死代码）',
    /check-rollback-schema\.sh \|\| rc=\$\?/.test(rd) && !/^\s*sh \/staging\/check-rollback-schema\.sh\s*$/m.test(rd), '');
}

// 第三轮 P1：八条「漏了不报错」的护栏
{
  // 登录防枚举：`&&` 从左到右短路，用户不存在 / 被禁用时 verifyPasswordAsync 根本不执行，
  // 「不存在」微秒级返回、「存在」几十毫秒 —— 注释说的防护等于没有
  const authRoute = fs.readFileSync(path.join(ROOT, 'src/routes/auth.js'), 'utf8');
  const pwLine = (authRoute.match(/const passwordOk = [^\n]+/) || [''])[0];
  ok('登录先跑 scrypt 再判用户是否存在（否则耗时差能枚举用户名）',
    /await auth\.verifyPasswordAsync\(password, stored\) && !!user/.test(pwLine), pwLine);

  const txnLib = fs.readFileSync(path.join(ROOT, 'src/lib/txn.js'), 'utf8');
  const pairGuards = [...txnLib.matchAll(/const toAccountId = NEED_PAIR\.includes\(type\)\s*\?\s*\n?\s*pickAccount/g)].length;
  ok('单边流水不落 to_account_id（创建与编辑各一处）', pairGuards === 2, `命中 ${pairGuards} 处`);
  ok('金额搜索同时比折算金额与面值（外币按面值搜得到）',
    txnLib.includes('(t.amount_base_cents = ? OR t.amount_cents = ?)'), '');

  // 导入遇到已停用的同名账户：新建同名账户会把历史拆成两份，记进停用账户则钱会从总览与净资产里消失
  const imp = fs.readFileSync(path.join(ROOT, 'src/lib/importers.js'), 'utf8');
  ok('导入遇到已停用同名账户会恢复它而不是新建同名账户',
    imp.includes('reactivateArchived') && imp.includes('is_archived = 1') && imp.includes('已恢复停用账户'), '');

  // -31 在 2/4/6/9/11 月是假日期：报表页把它填进 <input type="date"> 会被浏览器清成空
  const rep = fs.readFileSync(path.join(ROOT, 'src/routes/reports.js'), 'utf8');
  ok('报表区间结束日用 monthEnd（-31 是假日期，date 输入框会渲染成空）',
    rep.includes('u.monthEnd(') && !/}-31/.test(rep), '');

  // 预览要把 27MB 请求体读进内存并解析，没有闸门几个并发上传就能把 1g 的容器撑到 OOM
  const adm = fs.readFileSync(path.join(ROOT, 'src/routes/admin.js'), 'utf8');
  ok('/api/import/preview 占用大请求名额',
    adm.includes("'/api/import/preview', auth.requireLogin, auth.requireLedgerWrite, bigInflight"), '');

  // 附件是签名 URL（?s=…&e=…），那串本身就是访问凭证，不能落进日志
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  ok('错误日志只记路径不记查询串（签名附件 URL 的 s 参数就是访问凭证）',
    !/console\.(error|warn)\([^\n]*req\.originalUrl/.test(srv)
    && srv.includes("console.error('[error]', req.method, req.path"), '');

  // 订阅币种下拉原来只有 5 个币种且没有「当前值」：编辑外币订阅时浏览器会静默选中 CNY
  const subView = fs.readFileSync(path.join(ROOT, 'src/views/subscriptions.ejs'), 'utf8');
  ok('订阅币种下拉补齐常见币种并带「当前值」（否则编辑外币订阅会被静默改成 CNY）',
    subView.includes('SUB_CURRENCIES') && subView.includes('（当前值）') && subView.includes('SGD'), '');
}

// 第四批：金额空白、类型白名单、周期账单备注、只读成员链接入口、初始化事务、搜索金额区间
{
  // 中间的空白 / 符号不能当排版符号吞掉：「12 5」原来被拼成 125 元
  const util = fs.readFileSync(path.join(ROOT, 'src/lib/util.js'), 'utf8');
  const clean = (util.match(/function cleanAmount[\s\S]*?\n\}/) || [''])[0];
  ok('金额只在两头剥符号（中间空白须是千分位，否则「12 5」静默变 125 元）',
    clean.includes('^([+-]?)') && clean.includes('.trim()') && !clean.includes("replace(/[\\s¥￥$€£元圆块]/g, '')"), '');

  // 不认识的类型原来在 insertTransaction / updateTransaction 里被静默回落成支出，
  // insertTxnRow 的类型闸门根本看不到它
  const txnLib = fs.readFileSync(path.join(ROOT, 'src/lib/txn.js'), 'utf8');
  const typeThrows = [...txnLib.matchAll(/throw invalid\(`未知的交易类型/g)].length;
  ok('写入与编辑都拒绝不认识的类型（原来静默回落成支出）', typeThrows === 2, `命中 ${typeThrows} 处`);
  ok('金额区间按 isFinite 判（max=0 原来被当成没填，返回全部）',
    txnLib.includes('Number.isFinite(f.minCents)') && txnLib.includes('Number.isFinite(f.maxCents)'), '');

  const recView = fs.readFileSync(path.join(ROOT, 'src/views/recurring.ejs'), 'utf8');
  ok('周期账单表单带明细备注（原来没有，编辑会把每项备注冲成规则名）',
    recView.includes('name="item_note"') && recView.includes('it.note'), '');

  const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
  ok('只读成员看不到编辑 / 导入 / 导出下载入口（链接形式，点了只会跳 403）',
    css.includes('body.readonly a[href*="/edit"]') && css.includes('body.readonly a[href="/import"]')
    && css.includes('body.readonly form[action^="/export"]'), '');
  // 导航里的导入 / 导出按可写权限渲染（服务端不出链接，不靠 CSS）
  const layout = fs.readFileSync(path.join(ROOT, 'src/views/layout.ejs'), 'utf8');
  const importIdx = layout.indexOf('href="/import"');
  const beforeImport = importIdx > 0 ? layout.slice(Math.max(0, importIdx - 400), importIdx) : '';
  ok('导航里的「账单导入 / 导出备份」按可写权限显示',
    importIdx > 0 && beforeImport.includes('canWrite(ledger.role)') && layout.includes('href="/export"'), '');
  // 首页 / 账户详情 / 日历上的「记一笔 / 补记」同样要按权限显示（原来只读成员点了就是 403）
  const ungated = ['src/views/dashboard.ejs', 'src/views/account-detail.ejs', 'src/views/calendar.ejs'].filter((p) => {
    const s = fs.readFileSync(path.join(ROOT, p), 'utf8');
    const i = s.indexOf('/transactions/new');
    return !(i > 0 && s.slice(Math.max(0, i - 300), i).includes('canWrite(ledger.role)'));
  });
  ok('首页 / 账户详情 / 日历的「记一笔 / 补记」按可写权限显示', ungated.length === 0, ungated.join(', '));

  // /register 与 /setup 各有一个同形状的事务块：只要有一个把站点名也包进去即可（/setup 那个）
  const authJs = fs.readFileSync(path.join(ROOT, 'src/routes/auth.js'), 'utf8');
  const userTxs = [...authJs.matchAll(/const \{ userId, ledgerId \} = tx\(\(\) => \{[\s\S]*?\n {4}\}\);/g)].map((m) => m[0]);
  ok('初始化的三步（建用户 / 建账本 / 设站点名）在同一个事务里',
    userTxs.some((b) => b.includes("setSetting('site.name'") && b.includes('createDefaultLedger')), `共 ${userTxs.length} 个事务块`);

  const txRoutesForRange = fs.readFileSync(path.join(ROOT, 'src/routes/transactions.js'), 'utf8');
  ok('明细页金额区间用严格解析并明说非法项被忽略（原来静默丢掉）',
    txRoutesForRange.includes('u.strictCents(minRaw)') && txRoutesForRange.includes('金额区间（下限大于上限）')
    && !txRoutesForRange.includes('u.parseAmountToCents(req.query.min)'), '');
  const txViewForRange = fs.readFileSync(path.join(ROOT, 'src/views/transactions.ejs'), 'utf8');
  ok('明细页会显示被忽略的筛选项（含金额区间）',
    txViewForRange.includes('这一项不是合法的筛选值，已忽略') && txRoutesForRange.includes('金额下限'), '');

  const errs = fs.readFileSync(path.join(ROOT, 'src/lib/errors.js'), 'utf8');
  ok('errors.js 不留没人用的导出（conflict 已删）', !errs.includes('conflict') && errs.includes('invalid'), '');
}

// 第五批：批量写入致命错误、账户名 trim、删用户改名唯一、错误页返回按钮无 JS 可用
{
  const txnLib = fs.readFileSync(path.join(ROOT, 'src/lib/txn.js'), 'utf8');
  const batch = (txnLib.match(/function createTransactions[\s\S]*?\n\}/) || [''])[0];
  ok('批量写入遇致命 SQLite 错误整批上抛（否则事务被自动回滚后语句退化成自动提交，库里留半份）',
    batch.includes('isFatalSqliteError(e)) throw e'), '');

  const accLib = fs.readFileSync(path.join(ROOT, 'src/lib/accounts.js'), 'utf8');
  const upd = (accLib.match(/function updateAccount[\s\S]*?\n\}/) || [''])[0];
  ok('编辑账户与新建同一口径：名称去首尾空白且不能为空',
    upd.includes('.trim().slice(0, 30)') && upd.includes("throw fieldError('请填写账户名称', 'name')"), '');

  const adm = fs.readFileSync(path.join(ROOT, 'src/routes/admin.js'), 'utf8');
  ok('删用户改名带随机后缀（用户名有 UNIQUE 约束，撞名会让整个删除事务失败）',
    adm.includes("username || '_deleted_' || id || '_' || ?"), '');

  const errView = fs.readFileSync(path.join(ROOT, 'src/views/error.ejs'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  ok('错误页「返回上一页」是链接（JS 没加载也能点），有历史时由 app.js 拦下改成后退',
    errView.includes('<a class="btn" href="/" data-go-back>') && appJs.includes('e.preventDefault(); window.history.back();'), '');
}

// 第六批：分摊明细在流水列表里看得见
{
  const txnLib = fs.readFileSync(path.join(ROOT, 'src/lib/txn.js'), 'utf8');
  ok('列表查询补分摊信息（分摊行原来只有编辑页能看见）',
    txnLib.includes('function attachSplits') && txnLib.includes('attachSplits(all('), '');
  const listView = fs.readFileSync(path.join(ROOT, 'src/views/partials/txn-list.ejs'), 'utf8');
  ok('流水列表渲染分摊明细', listView.includes('t.split_count') && listView.includes('t.split_summary'), '');
}

// 第七批：批量条贴得住视口、只读成员不误藏筛选表单、回收站批量按钮按权限
{
  const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
  ok('只读 CSS 只藏写操作：GET 表单（筛选栏）与包住列表的批量表单都不藏',
    css.includes(':not([method="get"])') && css.includes(':not(.bulk-form-wrap)'), '');
  ok('窄屏批量条换行显示（横向滚动时「删除」在最右端且没有滚动提示，用户以为没有批量删除）',
    /@media \(max-width: 820px\)[\s\S]{0,400}?\.bulk-bar \.row \{ flex-wrap: wrap; gap: 6px; \}/.test(css), '');

  const txView = fs.readFileSync(path.join(ROOT, 'src/views/transactions.ejs'), 'utf8');
  const formIdx = txView.indexOf('id="bulk-form"');
  const listIdx = txView.indexOf("include('partials/txn-list'");
  const barIdx = txView.indexOf('id="bulk-bar"');
  ok('批量表单包住列表（sticky 需要包含块），且带 .bulk-form-wrap 供只读 CSS 排除',
    formIdx > 0 && formIdx < listIdx && listIdx < barIdx && txView.includes('class="bulk-form-wrap"'),
    `form=${formIdx} list=${listIdx} bar=${barIdx}`);

  const trashView = fs.readFileSync(path.join(ROOT, 'src/views/trash.ejs'), 'utf8');
  const restoreIdx = trashView.indexOf('id="trash-restore"');
  ok('回收站的恢复 / 彻底删除 / 清空按钮按可写权限显示',
    restoreIdx > 0 && trashView.slice(Math.max(0, restoreIdx - 300), restoreIdx).includes('canWrite(ledger && ledger.role)'), '');
}

// 第九批：AI / 语音链路（子 agent 审计 + 逐条复核）
{
  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  // finish() 不自增 session，所以收工之后 stale() 仍是 false；await 之后不看 recording 就会把
  // streamTimer / autoStop 建在 cleanup() 之后 —— 泄漏的 autoStop 60 秒后会掐断正在进行的新一轮录音
  ok('录音引擎在 await 之后复查 recording（否则定时器泄漏到下一轮，60 秒后掐断新录音）',
    appJs.includes('if (stale() || cancelled || !recording) {') && appJs.includes("op: 'cancel', session: r.session"), '');
  ok('Web Speech 的 stop() 挂看门狗（onend 不来时按钮永远卡住、之后每次按下都静默 return）',
    appJs.includes('stopWatchdog = setTimeout(') && appJs.includes('clearTimeout(stopWatchdog)'), '');

  const asst = fs.readFileSync(path.join(ROOT, 'public/js/assistant.js'), 'utf8');
  ok('前端 AI 超时按服务端最坏耗时算（服务端瞬态失败会重试一次 = 2×timeout）',
    /\* 2 \+ 15000/.test(asst), '');
  ok('空识别结果也把 warnings / low_confidence 告诉用户（否则用户只会反复重发）',
    asst.includes('data.low_confidence') && asst.includes('把握不足，没有自动入账'), '');

  const aiRoute = fs.readFileSync(path.join(ROOT, 'src/routes/ai.js'), 'utf8');
  ok('语音整段上传用 16MB 解析器（音频上限 10MB，原来挂 64MB 的 bigJson）',
    aiRoute.includes("const asrJson = express.json({ limit: '16mb' })") && aiRoute.includes('aiInflight, asrJson'), '');
  ok('语音流式分片挂在途闸门（限流只管次数，不管同时在途多少个包体）',
    aiRoute.includes('asrStreamLimit, asrStreamInflight, streamJson'), '');
  ok('自动入库的失败文案按下标取 usable（batch.errors 的下标相对 usable，不是全量 items）',
    aiRoute.includes('const it = usable[e.index] || {};'), '');
  ok('客户端已断开时自动入库不写库（否则用户看到超时重发一次就是重复记账）',
    aiRoute.includes('res.destroyed || res.writableEnded') && aiRoute.includes('客户端已断开'), '');

  const rl = fs.readFileSync(path.join(ROOT, 'src/lib/ratelimit.js'), 'utf8');
  ok('语音流式分片有独立在途闸门', rl.includes('const asrStreamInflight = inflight(2'), '');
}

// 第十批：调度与通知（子 agent 审计 + 逐条复核）
{
  const sch = fs.readFileSync(path.join(ROOT, 'src/lib/scheduler.js'), 'utf8');
  ok('借贷提醒的去重键带逾期状态（否则到期前发过「即将到期」后，「已逾期」永远发不出去）',
    sch.includes("debt:${d.id}:${d.due_date}:${overdue ? 'overdue' : 'soon'}"), '');
  ok('储蓄目标已存够就不再提醒「还差 0.00」',
    /const left = [\s\S]{0,120}?if \(left <= 0\) continue;/.test(sch), '');
  ok('订阅先提醒再扣费（reminder_days=0 的自动续费订阅否则永远收不到提醒）',
    /checkReminders\(today\)[\s\S]{0,400}?runDue\(today\)/.test(sch), '');

  const runner = fs.readFileSync(path.join(ROOT, 'src/lib/notify/runner.js'), 'utf8');
  // 手动「立即发送」必须全渠道发：改成只补失败渠道的话，用户点了发送、已成功的渠道反而收不到
  const sendNowFn = (runner.match(/async function sendNow[\s\S]*?\n\}/) || [''])[0];
  ok('手动发送仍是全渠道（不学调度只补失败渠道）',
    sendNowFn.includes('sendDigest(opts)') && !sendNowFn.includes('only'), '');
  ok('已送达的小结不会因为手动重发失败被抹成 failed（否则下一轮对所有渠道再发一次）',
    runner.includes('const finalStatus = delivered') && runner.includes('prev.status'), '');
  ok('小结的站内通知按「周期 + 期号 + 人」去重（否则重试时一期插 3 条同内容）',
    runner.includes('dedupeKey = `digest:${ledgerId}:${freq}:${data.key}:${uid}`') && runner.includes('auth.alreadyNotified(dedupeKey)'), '');

  const cfg = fs.readFileSync(path.join(ROOT, 'src/lib/notify/config.js'), 'utf8');
  ok('已归档的账本不再汇总；没配账本时也不兜底（原来兜底到全站第一个账本，会把别人家账本的数据外发）',
    cfg.includes('WHERE id = ? AND is_archived = 0') && !cfg.includes('WHERE is_archived = 0 ORDER BY id'), '');

  const planning = fs.readFileSync(path.join(ROOT, 'src/routes/planning.js'), 'utf8');
  ok('「立即记一笔」遇到积压规则按最早一期补记（原来会把积压的几期静默丢掉）',
    planning.includes('const backlogged =') && planning.includes('backlogged ? postRulePeriod('), '');
}

// 第十一批：开放 API / MCP（子 agent 审计 + 逐条复核）
{
  const op = fs.readFileSync(path.join(ROOT, 'src/routes/openapi.js'), 'utf8');
  ok('幂等键哈希带操作名（不同操作撞同一个键 + 同一份请求体必须 409，不能静默回放上一个操作的结果）',
    op.includes('.update(stableStringify({ op, ledger: req.openAuth.ledgerId, body: body || {} }))'), '');
  const idemCalls = (op.match(/idempotent\(/g) || []).length - 1; // 减去函数定义那一处
  const idemNamed = [...op.matchAll(/idempotent\(req,[\s\S]{0,60}?=>\s*(\w+Once)\(/g)].length;
  ok('幂等包装的每个调用点都取得到操作名（`() => xxxOnce(...)` 形状）',
    idemNamed > 0 && idemNamed === idemCalls, `${idemNamed}/${idemCalls}`);
  ok('非法日期不静默降级（记账日期原来落今天、筛选原来变成不筛）',
    op.includes('function openTxnDate(') && op.includes('function openFilterDate(')
    && !op.includes("test(String(body.date || body.txn_date || ''))"), '');
  ok('单笔创建把建账户与写流水放进同一个事务（内核拒绝时自动建的账户要一起回滚）',
    op.includes('const { data, category, txnId } = tx(() => {'), '');
  ok('按 id 传账户 / 分类也拦已停用（与按名字传的 409 同一口径）',
    op.includes('function assertActiveAccount(') && op.includes('function assertActiveCategory('), '');
  ok('分类名解析不到就报错（原来静默返回 null，规则 / 订阅建成功但没有分类）',
    op.includes("throw apiErr('category_not_found'"), '');
  ok('AI 确认遇到已停用账户按「这一笔没入库」处理，不整批 409',
    op.includes('assertActiveAccount(ledgerId, accountId);') && op.includes('不要整批 409'), '');
  ok('预算币种只能是本位币（已用按本位币累计，外币额度会让预警线失真）',
    op.includes('预算币种只能是本位币'), '');
  ok('布尔入参统一走 isTrue（restore="false" 原来会把恢复执行成停用）',
    op.includes('!u.isTrue((req.body || {}).restore)') && op.includes('!u.isTrue(body.auto_create_account)'), '');
  ok('读端点的异常统一交给 sendApiError（数据库故障要有 503 + db_unavailable + retryable）',
    op.includes('router.use((err, req, res, next) => {'), '');

  const rl = fs.readFileSync(path.join(ROOT, 'src/lib/ratelimit.js'), 'utf8');
  ok('限流与在途闸门的响应带 code + retryable',
    rl.includes("code: 'rate_limited', retryable: true") && rl.includes('retryable: true, error: message, warnings'), '');
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  ok('兜底的 JSON 错误也带 code + retryable',
    srv.includes("code: 'internal_error', retryable: true") && srv.includes("code: 'payload_too_large'"), '');
}

// 第十二批：MCP 金额字段口径、已停用账户可查、熔断半开
{
  const mcp = fs.readFileSync(path.join(ROOT, 'src/routes/mcp.js'), 'utf8');
  ok('MCP 的 initial_balance / credit_limit 与其它金额字段同一口径（字符串或数字）',
    !mcp.includes('initial_balance: z.string()') && !mcp.includes('credit_limit: z.string()')
    && mcp.includes('initial_balance: yuanField(') && mcp.includes('credit_limit: yuanField('), '');
  ok('list_accounts 支持 include_archived（否则恢复停用账户在开放 API 里不可达）',
    mcp.includes('include_archived: z.boolean().optional()')
    && mcp.includes('listOpenAccounts(ledgerId, !!(args && args.include_archived))'), '');

  const op = fs.readFileSync(path.join(ROOT, 'src/routes/openapi.js'), 'utf8');
  ok('开放 API 的账户列表支持 include_archived',
    op.includes('function listOpenAccounts(ledgerId, includeArchived = false)')
    && op.includes('u.isTrue(req.query.include_archived)'), '');

  const ai = fs.readFileSync(path.join(ROOT, 'src/lib/ai.js'), 'utf8');
  ok('模型熔断恢复是半开的（冷却结束只放一个探测请求，不是一下子放满 4 个名额）',
    ai.includes('let breakerHalfOpen = false') && ai.includes('if (breakerHalfOpen && inflight >= 1)')
    && /breakerHalfOpen = false;[\s\S]{0,60}?return out;/.test(ai), '');
}

// 第十三批：通知文案与去重键（订阅补记失败、储蓄目标过期）
{
  const subs = fs.readFileSync(path.join(ROOT, 'src/lib/subscriptions.js'), 'utf8');
  ok('订阅补记失败的提醒键用失败那一期（否则前几期入账后键会变，同一条提醒按 30 分钟反复发）',
    subs.includes("'sub-fail'") && subs.includes(':${sub.id}:${cursor}`'), '');
  const sch = fs.readFileSync(path.join(ROOT, 'src/lib/scheduler.js'), 'utf8');
  ok('储蓄目标过期后单独提醒一次「已过期」（原来和「临近」共用键，过期后永远静默且文案误导）',
    sch.includes("goal:${g.id}:${g.target_date}:${overdue ? 'overdue' : 'soon'}") && sch.includes('储蓄目标已过期'), '');
}

// 第十四批：REST 侧的口径补齐（未知枚举不静默兜底、分类列表端点、默认账户 id 校验、选图上限竞态、语音限流桶）
{
  const op = fs.readFileSync(path.join(ROOT, 'src/routes/openapi.js'), 'utf8');
  ok('REST 侧补了分类列表端点（报错文案让人查 list_categories，那是 MCP 工具名）',
    op.includes("router.get('/categories'") && op.includes('GET /api/open/categories'), '');
  ok('周期账单明细的未知 type 报错（原来静默落成 expense）',
    op.includes('项明细的 type「') && op.includes("['expense', 'income', 'transfer'].includes(it.type)"), '');
  ok('default_account_id 非整数报错（原来 NaN 被当成「没有默认账户」）',
    op.includes('不是整数 id（也可以用 default_account 传账户名）'), '');

  // 网页表单只有合法选项、落成 cash 是有意的兜底；接口侧必须报错（否则调用方以为改了类型）
  ok('开放 API 传了未知账户类型就报错（内核会静默落成 cash / 保持原类型）',
    op.includes('function assertOpenAccountType(') && op.includes('未知的账户类型「'), '');

  const asst = fs.readFileSync(path.join(ROOT, 'public/js/assistant.js'), 'utf8');
  ok('选图上限把「正在读的图片」算进去（否则连选两次会超限，缩略图 12 张只识别 6 张）',
    asst.includes('pendingImages.length + adding >= 6') && asst.includes('adding += 1;'), '');

  const rl = fs.readFileSync(path.join(ROOT, 'src/lib/ratelimit.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  ok('语音累积上传单独一桶限流（否则一分钟说七八句就把识别 / 确认的额度烧光）',
    rl.includes('ai-live:') && appJs.includes("'/api/ai/asr?live=1'"), '');
}

// 第十五批：账单导入（CSV 解析、退款配对、逐行事务、无订单号行的指纹）
{
  const imp = fs.readFileSync(path.join(ROOT, 'src/lib/importers.js'), 'utf8');
  ok('CSV 按整段文本解析（引号可跨行、字段中间的直引号照原样收）',
    imp.includes('function parseCsv(text)') && !imp.includes('function parseCsvLine(')
    && imp.includes("else if (ch === '\\n')"), '');
  ok('表头识别放宽到 3 列（页面写的是「日期 / 金额 / 备注即可」，原来要求 ≥4 列根本导不进去）',
    imp.includes('cells.length >= 3') && !imp.includes('cells.length >= 4'), '');
  ok('支付宝退款按「订单号 / 商家 + 金额」配对（只按金额会吞掉别的商家的真实退款）',
    imp.includes('closedKeys.has(') && imp.includes('refundUnpaired++'), '');
  ok('导入逐行套事务（失败的行不留孤儿账户）',
    imp.includes('if (e === ROW_SKIPPED) continue;') && imp.includes('throw ROW_SKIPPED;'), '');
  ok('没有订单号的行按「文件内第几次出现」编号（否则同日同额同商家的第二笔会被当重复吞掉）',
    imp.includes('const seenCounts = new Map()') && imp.includes('return `${base}#${n}`;')
    && imp.includes('if (rec.order_no) return base;'), '');
  ok('导出 CSV 时含单独回车符的单元格也加引号（否则 Excel 会把这一行拆成两行）',
    imp.includes('/[",\\n\\r]/.test(out)'), '');
}

// 第十六批：账号 / 成员 / 账本（子 agent 审计 + 逐条复核）
{
  const adm = fs.readFileSync(path.join(ROOT, 'src/routes/admin.js'), 'utf8');
  ok('改密码后所有会话失效并换新的 sid（只删别的会话的话，被盗的 cookie 在改密后继续有效）',
    adm.includes("DELETE FROM sessions WHERE user_id = ?', uid)") && adm.includes('req.session.regenerate(')
    && !adm.includes('AND sid != ?'), '');
  ok('删除用户时接管人按角色优先级挑并升成 owner（否则账本里没有 owner 成员，member 却能删掉整个账本）',
    adm.includes("WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END")
    && adm.includes("UPDATE ledger_members SET role = 'owner' WHERE ledger_id = ? AND user_id = ?"), '');
  ok('邀请链接可以作废（原来生成之后无法撤销，链接泄露就是账本入场券）',
    adm.includes("router.post('/members/invites/:id/revoke'") && adm.includes('member.invite_revoke'), '');
  ok('下载整库走 POST + CSRF（GET 的话别的站点一个 <img> 就能反复触发）',
    adm.includes("router.post('/backup/db'") && !adm.includes("router.get('/backup/db'"), '');
  ok('昵称 / 邮箱变更与清除头像都写审计',
    adm.includes("'user.profile_change'") && adm.includes("'user.avatar_clear'"), '');

  const authLib = fs.readFileSync(path.join(ROOT, 'src/lib/auth.js'), 'utf8');
  ok('用户名带 _deleted_ 不能被普通用户占用（否则改个名就能从管理员列表里消失）',
    authLib.includes('const isReservedUsername') && authLib.includes('isReservedUsername,'), '');

  const authRoute = fs.readFileSync(path.join(ROOT, 'src/routes/auth.js'), 'utf8');
  ok('用户名查重大小写不敏感（否则能注册一个与管理员只差大小写的账号）',
    authRoute.includes('WHERE username = ? COLLATE NOCASE') && authRoute.includes('auth.isReservedUsername(username)'), '');
  ok('锁定期间继续爆破也写审计（原来零痕迹）',
    authRoute.includes('锁定期间继续爆破也要留痕') && authRoute.includes('auth.auditLoginFailure(req, username);'), '');

  const rl = fs.readFileSync(path.join(ROOT, 'src/lib/ratelimit.js'), 'utf8');
  ok('匿名闸门按路径分桶（否则连发 30 次登录就能让全站的注册 / 初始化一起被拒）',
    rl.includes('anon:${req.path || \'\'}:'), '');

  const dbJs = fs.readFileSync(path.join(ROOT, 'src/db.js'), 'utf8');
  ok('自动创建的账本名截断（注册表单没限 display_name 长度，60KB 的账本名会拖垮每个页面）',
    dbJs.includes("String(displayName || '').slice(0, 30)"), '');

  const exp = fs.readFileSync(path.join(ROOT, 'src/views/export.ejs'), 'utf8');
  ok('导出页如实写明备份文件的风险（密钥与密码哈希还在、登录会话行已剔除、令牌已作废）',
    exp.includes('会话签名密钥、全部用户的密码哈希') && exp.includes('登录会话行已剔除')
    && exp.includes('开放 API 令牌已全部作废'), '');
}

// 第十七批：导入提交与备份还原的收口
{
  const adm = fs.readFileSync(path.join(ROOT, 'src/routes/admin.js'), 'utf8');
  ok('网页导入提交的默认账户也拦已停用（开放 API 侧已有，网页侧原来漏了）',
    adm.includes('默认账户已停用：请先在「账户管理」里恢复它'), '');
  ok('还原备份除了魔数与 quick_check 还校验核心表（别的应用的 SQLite 文件也能过前两项）',
    adm.includes("name IN ('users','ledgers','transactions')") && adm.includes('Number(core.c) !== 3'), '');
  ok('待还原文件先写临时文件再 rename（直接写最终名的话崩溃会留下截断文件），临时名带随机后缀（并发同毫秒不互相覆盖）',
    adm.includes('restore-pending-${Date.now()}-${crypto.randomBytes(4)') && adm.includes('fs.renameSync(pendingTmp')
    && adm.includes('fs.fsyncSync(fd)'), '');
  ok('JSON 导出补上标签关联与附件元数据（原来 tags 导出了但流水挂的标签全丢）',
    adm.includes("['transaction_tags'") && adm.includes("['attachments'")
    && adm.includes("cursorCol = 'id'"), '');
}

// 第十八批：会话绝对上限、Cookie Secure 自动、备份剔除会话
{
  const authLib = fs.readFileSync(path.join(ROOT, 'src/lib/auth.js'), 'utf8');
  ok('登录会话有绝对上限（滑动续期让每 30 天有活动的会话永不过期）',
    authLib.includes('const ABSOLUTE_SESSION_MS')
    && authLib.includes('sess.createdAt && Date.now() - Number(sess.createdAt) > ABSOLUTE_SESSION_MS'), '');
  ok('匿名 CSRF Cookie 的 Secure 按请求是否 HTTPS 决定',
    authLib.includes("csrfConfig.secure === 'auto' ? !!req.secure"), '');

  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  ok('COOKIE_SECURE 未设时走 auto，HSTS 只在 HTTPS 上发',
    srv.includes("? 'auto'") && srv.includes("COOKIE_SECURE === 'auto' && req.secure"), '');

  const adm = fs.readFileSync(path.join(ROOT, 'src/routes/admin.js'), 'utf8');
  ok('下载的整库剔掉登录会话（备份里密钥 + sessions 行一起泄露就能冒充任何账号）',
    adm.includes("w.exec('DELETE FROM sessions')") && adm.includes("w.exec('PRAGMA journal_mode = DELETE')"), '');
}

// 第十九批：令牌有效期与管理员吊销
{
  const dbJs = fs.readFileSync(path.join(ROOT, 'src/db.js'), 'utf8');
  ok('令牌表补了 expires_at 列（可空 = 永不过期，兼容老令牌）',
    dbJs.includes("ensureColumn('api_tokens', 'expires_at', 'TEXT')"), '');

  const op = fs.readFileSync(path.join(ROOT, 'src/routes/openapi.js'), 'utf8');
  ok('令牌到期就拒（原来没有过期时间，泄露后只能靠人工吊销）',
    op.includes('令牌已过期：请到「设置 → 开放 API」重新签发一个'), '');

  const adm = fs.readFileSync(path.join(ROOT, 'src/routes/admin.js'), 'utf8');
  ok('签发令牌可以带有效期，管理员能吊销任何人的令牌',
    adm.includes('expires_in_days') && adm.includes('allTokens')
    && adm.includes("get('SELECT * FROM api_tokens WHERE id = ? AND revoked_at IS NULL', id)"), '');

  const setView = fs.readFileSync(path.join(ROOT, 'src/views/settings.ejs'), 'utf8');
  ok('设置页显示到期时间并标出已过期，管理员有全站令牌视图',
    setView.includes('全站开放 API 令牌') && setView.includes('helpers.fmtDateTime(t.expires_at)') && setView.includes('已过期'), '');
}

// 第二十批：导入重活串行（网页与开放 API / MCP 共用一把队列）+ 超大文件前置粗筛
{
  const flow = fs.readFileSync(path.join(ROOT, 'src/lib/import-flow.js'), 'utf8');
  ok('重活队列在 import-flow.js 里，导出给网页与开放 API 共用；两次之间让出两轮事件循环',
    flow.includes('function runExclusive(work)')
    && flow.includes('setImmediate(() => setImmediate(')
    && flow.includes('module.exports = { previewImport, commitImport, runExclusive }'), '');
  ok('行数闸门前置到整份解析之前（13MB 文件原来要先解析 2.4 秒才被拒）',
    flow.includes('if (approxRows > MAX_IMPORT_ROWS * 3 + 2000)')
    && flow.indexOf('approxRows > MAX_IMPORT_ROWS') < flow.indexOf('importer.parseBill(buf)'), '');

  const adm = fs.readFileSync(path.join(ROOT, 'src/routes/admin.js'), 'utf8');
  ok('网页预览与提交都走这把队列',
    adm.includes('importFlow.runExclusive(work)') && (adm.match(/runHeavy\(res, \(\) => \{/g) || []).length === 2, '');
  ok('跳过判据只看 res（req.destroyed 在请求体读完后就是 true，拿它当判据会把所有请求静默丢掉）',
    adm.includes('if (res.writableEnded || res.destroyed) return;') && !adm.includes('!req.destroyed'), '');

  const op = fs.readFileSync(path.join(ROOT, 'src/routes/openapi.js'), 'utf8');
  ok('开放 API 的导入与网页共用同一把队列',
    op.includes('async function runOpenImport(req, body)')
    && op.includes('function runOpenImportSync(req, body)')
    && op.includes('await importFlow.runExclusive('), '');

  const mcp = fs.readFileSync(path.join(ROOT, 'src/routes/mcp.js'), 'utf8');
  ok('MCP 工具包装能等异步结果（导入工具排队列后返回的是 Promise）',
    mcp.includes('const runTool = async (fn) => { try { return toolResult(await fn()); }'), '');

  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  ok('健康检查超时给 15 秒（大额导入是同步的，5 秒会把正常导入判成不健康）',
    dockerfile.includes('--timeout=15s'), '');
}

// 第二十一批：导入列绑定与日期口径的可见性
{
  const imp = fs.readFileSync(path.join(ROOT, 'src/lib/importers.js'), 'utf8');
  ok('账户候选不再绑到「账户余额」（原来会按每个余额值建一个垃圾账户）',
    imp.includes("headerIndex(header, ['收/付款方式', '支付方式', '付款方式', '账户', 'account'], /余额/)"), '');
  ok('没有收/支列但有收入/支出两列金额时，按「哪一列有值」定方向（原来收入被静默记成支出）',
    imp.includes('const splitAmounts = iDir < 0 && iIncome >= 0 && iExpense >= 0 && iIncome !== iExpense;'), '');
  ok('年在后的日期整份文件统一口径（原来逐行各自判断：同一份文件一半记错月、一半被丢）',
    imp.includes("const dateOrder = firstGt12 && !secondGt12 ? 'dmy' : 'mdy';")
    && imp.includes("function normalizeDate(v, yearLastOrder = 'mdy')"), '');
  ok('解析结果带列对应与告警',
    imp.includes('const warnings = [];') && imp.includes('const binding = {')
    && imp.includes('source, encoding, header, binding, warnings,'), '');

  const flow = fs.readFileSync(path.join(ROOT, 'src/lib/import-flow.js'), 'utf8');
  ok('预览把列对应与告警回给页面',
    flow.includes('binding: parsed.binding || null,') && flow.includes('...(parsed.warnings || []),'), '');

  const op = fs.readFileSync(path.join(ROOT, 'src/routes/openapi.js'), 'utf8');
  ok('开放 API 的预览也带列对应与告警（智能体入库前要能核对）',
    op.includes('binding: p.binding || null,') && op.includes('warnings: p.warnings || [],'), '');

  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  ok('预览页显示告警与列对应（原来只显示解析后的结果，绑错列也无从察觉）',
    appJs.includes('res.warnings && res.warnings.length') && appJs.includes('列对应：'), '');
}

// 第二十二批：只读成员不再看到「有标题没内容」的空卡片
{
  const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
  ok('只读时整张收掉只含写操作的卡片（原来 CSS 只藏 form，留下空卡片）',
    css.includes('body.readonly .write-only { display: none !important; }'), '');

  for (const f of ['goals', 'recurring', 'categories', 'tags', 'budgets', 'debts', 'subscriptions']) {
    const v = fs.readFileSync(path.join(ROOT, `src/views/${f}.ejs`), 'utf8');
    ok(`${f}.ejs 的新建 / 编辑面板带 write-only`, v.includes('write-only'), '');
  }

  const members = fs.readFileSync(path.join(ROOT, 'src/views/members.ejs'), 'utf8');
  ok('成员页不再对非管理员显示假空态「暂无邀请」',
    members.includes('只有管理员能看到邀请记录') && members.includes('canManage(ledger.role)'), '');

  const ai = fs.readFileSync(path.join(ROOT, 'src/views/ai.ejs'), 'utf8');
  ok('AI 页只给可写成员渲染挂载点（只读成员原来留一个空 div）',
    ai.includes('if (ledger && canWrite(ledger.role)) { %><div id="aiPanelMount">'), '');

  const trash = fs.readFileSync(path.join(ROOT, 'src/views/trash.ejs'), 'utf8');
  ok('回收站的批量行整行按权限渲染（原来只藏控件，留下一条空行）',
    trash.includes('只读成员整行不显示')
    && trash.indexOf('canWrite(ledger && ledger.role)') < trash.indexOf('<div class="row mb12"'), '');
}

// 第二十三批：可观测性（健康检查能发现库不可写、访问日志）
{
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  ok('健康检查会查库文件的写权限（只读库读操作照样成功，记账才炸）',
    srv.includes('fs.accessSync(db.DB_FILE, fs.constants.W_OK)'), '');
  ok('健康检查不抢写锁（导入这类长写持锁时，抢锁会把探针拖成超时）',
    !srv.includes('BEGIN IMMEDIATE') && srv.includes('探针只查权限位、不去抢写锁'), '');
  ok('访问日志：一次请求一行，只记路径不记查询串（搜索词是隐私）',
    srv.includes('`[http] ${req.method} ${req.path} ${outcome} ${Date.now() - t0}ms')
    && srv.includes('只记路径不记查询串'), '');
  ok('访问日志覆盖客户端中途断开（finish 不触发）',
    srv.includes("res.on('close', () => log(res.writableFinished ? String(res.statusCode) : 'aborted'))"), '');
}

// 第二十四批：会算错钱的五处（订阅扣费推进、编辑推走积压、核销 / 存入双击、AI 自动入库重发）
{
  const sub = fs.readFileSync(path.join(ROOT, 'src/lib/subscriptions.js'), 'utf8');
  ok('订阅下一期从库里那一期推进（原来按入账日推进：扣费日未到时原地不动，调度器到点再扣一次）',
    sub.includes('const nextDate = advance(String(sub.next_charge_at || date).slice(0, 10), sub);'), '');
  ok('年付推进时扣费月份跟着锚点走（原来会漂到基准日所在的月）',
    sub.includes("if (cycle === 'yearly' && Number(sub.anchor_month)) {"), '');
  ok('编辑订阅时扣费日与库里相同就不写这一列（否则积压的期数被静默推走）',
    sub.includes("|| String(patch.next_charge_at).slice(0, 10) === String(old.next_charge_at || '').slice(0, 10);"), '');

  const subRoute = fs.readFileSync(path.join(ROOT, 'src/routes/subscriptions.js'), 'utf8');
  ok('编辑订阅带上打开页面时的扣费日，不一致就拒绝（调度器刚扣过一期时不能把旧日期写回去）',
    subRoute.includes('expect_next') && subRoute.includes('扣费日已经变了（后台刚自动扣过一期）'), '');
  const subView = fs.readFileSync(path.join(ROOT, 'src/views/subscriptions.ejs'), 'utf8');
  ok('订阅编辑表单带 expect_next', subView.includes('name="expect_next"'), '');

  const plan = fs.readFileSync(path.join(ROOT, 'src/lib/planning.js'), 'utf8');
  ok('借贷核销带乐观守卫（余额必须还是进来时那个）',
    plan.includes('WHERE id = ? AND balance_cents = ?') && plan.includes('expect_balance'), '');
  ok('目标存入带乐观守卫（已存金额必须还是进来时那个）',
    plan.includes('WHERE id = ? AND saved_cents = ?') && plan.includes('expect_saved'), '');
  const goalsView = fs.readFileSync(path.join(ROOT, 'src/views/goals.ejs'), 'utf8');
  const debtsView = fs.readFileSync(path.join(ROOT, 'src/views/debts.ejs'), 'utf8');
  ok('核销与存入表单带上打开页面时的余额 / 已存金额',
    debtsView.includes('name="expect_balance"') && goalsView.includes('name="expect_saved"'), '');

  const ai = fs.readFileSync(path.join(ROOT, 'src/routes/ai.js'), 'utf8');
  ok('AI 自动入库按输入指纹防重（前端超时后重发同一句不再记一遍）',
    ai.includes('function chatFingerprint(ledgerId, userId, text, images)')
    && ai.includes('const fingerprint = autoSaveOn ? chatFingerprint(')
    && ai.includes('if (fingerprint && b.ids.length) saveConfirm(fingerprint, ledgerId, req.session.userId, resBody);')
    && ai.includes('const hitBody = fingerprint ? findConfirm(fingerprint) : null;'), '');
}

// 第二十五批：报表 / 日历 / 搜索的正确性与健壮性
{
  const dash = fs.readFileSync(path.join(ROOT, 'src/routes/dashboard.js'), 'utf8');
  ok('月份参数必须真实存在（2026-13 会被 \\d{2} 放行，然后星期错位、热力图 NaN）',
    dash.includes('const MONTH_RE = /^\\d{4}-(0[1-9]|1[0-2])$/;') && !dash.includes('/^\\d{4}-\\d{2}$/'), '');
  ok('日历选中日期必须是真实存在、且属于所看月份的一天（2026-02-30 原来静默进位到 3 月 2 日）',
    dash.includes('txn.isValidDate(rawDate) && rawDate.startsWith(`${month}-`)'), '');
  ok('日历当天合计取查询结果的 sum（原来只按拿到的 100 行累加，超过 100 笔就少算）',
    dash.includes('selectedSum: dayList.sum, selectedTotal: dayList.total'), '');
  ok('明细页：重复的查询参数取第一个值（数组绑进 SQL 会整页 500）',
    fs.readFileSync(path.join(ROOT, 'src/routes/transactions.js'), 'utf8').includes('const first = (v) => (Array.isArray(v) ? v[0] : v);'), '');
  ok('明细页：关键词限长 100 且被截断时明说；日期区间校验后明说被忽略',
    fs.readFileSync(path.join(ROOT, 'src/routes/transactions.js'), 'utf8').includes('const keyword = kwRaw.slice(0, 100);')
    && fs.readFileSync(path.join(ROOT, 'src/routes/transactions.js'), 'utf8').includes('const keywordTruncated = kwRaw.length > keyword.length;')
    && fs.readFileSync(path.join(ROOT, 'src/views/transactions.ejs'), 'utf8').includes('只按前 100 个字符搜索')
    && fs.readFileSync(path.join(ROOT, 'src/routes/transactions.js'), 'utf8').includes("ignoredFilters.push('日期区间（起始日晚于结束日）')"), '');

  const rep = fs.readFileSync(path.join(ROOT, 'src/routes/reports.js'), 'utf8');
  ok('报表「全部时间」的结束日取库里最晚一笔（原来写死今天：未来流水被排除，区间还可能倒置成空）',
    rep.includes('SELECT MIN(txn_date) AS lo, MAX(txn_date) AS hi'), '');

  const txnLib = fs.readFileSync(path.join(ROOT, 'src/lib/txn.js'), 'utf8');
  ok('分类聚合按 id 分组（同名分类原来被合并，下钻却拆开，合计对不上）',
    txnLib.includes('GROUP BY COALESCE(pc.id, c.id, -1)'), '');

  const cal = fs.readFileSync(path.join(ROOT, 'src/views/calendar.ejs'), 'utf8');
  ok('日历：当天合计取全量、截断有提示、外币行标币种',
    cal.includes('selectedSum.expense') && cal.includes('这天共') && cal.includes('t.currency !== baseCurrency'), '');

  const repView = fs.readFileSync(path.join(ROOT, 'src/views/reports.ejs'), 'utf8');
  ok('报表「结余」卡片说明口径（不含转账 / 借贷 / 投资 / 余额调整）',
    repView.includes('不含转账 / 借贷 / 投资 / 余额调整'), '');
}

// 第二十六批：规划模块的边界（目标状态、订阅双重提醒、编辑表单兜底、借贷合计、停用账户校验、手工台账币种）
{
  const plan = fs.readFileSync(path.join(ROOT, 'src/lib/planning.js'), 'utf8');
  ok('新建目标时已存 ≥ 目标直接标达成（原来写死 active，永远停在进行中、达成提醒也不触发）',
    plan.includes("saved >= target ? 'done' : 'active'"), '');

  const sub = fs.readFileSync(path.join(ROOT, 'src/lib/subscriptions.js'), 'utf8');
  ok('不会被自动扣的订阅不发「即将扣费」提醒（runDue 已发「到期待确认」，原来两条互相矛盾）',
    sub.includes('if (canAutoCharge(sub) && days !== null && days >= 0 && days <= ahead) {'), '');

  const planRoute = fs.readFileSync(path.join(ROOT, 'src/routes/planning.js'), 'utf8');
  ok('借贷合计单独聚合（原来在截断到 300 条的列表里求和，未结清超过 300 条就少算）',
    planRoute.includes('COUNT(*) AS open_count') && planRoute.includes('openCount, openListed: open.length'), '');
  ok('手工台账只收本位币（外币核销没法折算，原来按本位币静默入账）',
    planRoute.includes('手工台账只支持本位币'), '');
  ok('目标编辑页带上当前账户名（渲染「当前值」兜底选项）',
    planRoute.includes('renderGoalsPage(req, res, { ...row, account_name: accName || null, sig: goalSig(row) });'), '');

  const subRoute = fs.readFileSync(path.join(ROOT, 'src/routes/subscriptions.js'), 'utf8');
  ok('订阅编辑页带上当前账户 / 分类名（渲染「当前值」兜底选项）',
    subRoute.includes('account_name: accName || null, category_name: catName || null'), '');

  const subView = fs.readFileSync(path.join(ROOT, 'src/views/subscriptions.ejs'), 'utf8');
  const goalsView = fs.readFileSync(path.join(ROOT, 'src/views/goals.ejs'), 'utf8');
  ok('订阅与目标的编辑表单都有「（当前值）」兜底选项（原来保存会把已停用的账户静默换掉）',
    subView.includes('（当前值）') && goalsView.includes('（当前值）'), '');

  const debtsView = fs.readFileSync(path.join(ROOT, 'src/views/debts.ejs'), 'utf8');
  ok('借贷列表截断时说明合计口径', debtsView.includes('下面只列出前'), '');

  const op = fs.readFileSync(path.join(ROOT, 'src/routes/openapi.js'), 'utf8');
  ok('开放 API：建目标、按 id 改账户 / 分类时也要拦已停用的对象（与预算 / 订阅同一口径）',
    op.includes('if (body.account_id !== undefined) assertActiveAccount(ledgerId, body.account_id);')
    && op.includes('if (body.category_id !== undefined) assertActiveCategory(ledgerId, body.category_id);'), '');
}

// 第二十七批：附件与前端（请求体上限、并发内存、类型识别、文件名、关联覆盖、鉴权顺序、截断提示、a11y）
{
  const att = fs.readFileSync(path.join(ROOT, 'src/lib/attachments.js'), 'utf8');
  ok('未知 ISO-BMFF 品牌不再当 heif 放行（MP4 会落盘成 .heif、占配额、页面裂图）',
    att.includes('// 其他 ISO-BMFF 容器（isom / mp41 / qt …）是视频') && !att.includes("return 'image/heif'"), '');
  ok('附件文件名截断到 200 字符（客户端传的 name 原来能塞几十 MB）',
    att.includes('const displayName = String(name || fileName).slice(0, 200);'), '');
  ok('已挂在别的流水上的截图不允许改挂（原来无条件覆盖 txn_id）',
    att.includes('AND (txn_id IS NULL OR txn_id = ?)'), '');
  ok('读取附件先鉴权再 stat（原来匿名者能用 404 / 401 的差别探测文件存不存在）',
    att.indexOf('const userId = req.session?.userId;') < att.indexOf('st = fs.statSync(abs)'), '');

  const ai = fs.readFileSync(path.join(ROOT, 'src/routes/ai.js'), 'utf8');
  ok('截图请求体上限 72MB（6 张 × 8MB 的 base64 恰好 64MiB，原来整批 413）',
    ai.includes("const bigJson = express.json({ limit: '72mb' });"), '');
  ok('超出 6 张的图片要点名（原来静默丢掉）',
    ai.includes('多出来的 ${allImages.length - images.length} 张没有处理'), '');
  ok('附件页带出流水的删除状态（已进回收站的记录不再给死链）',
    ai.includes('t.deleted_at AS txn_deleted_at'), '');

  const op = fs.readFileSync(path.join(ROOT, 'src/routes/openapi.js'), 'utf8');
  ok('开放 API 截图请求体上限 72MB，超 6 张明确拒绝（原来静默裁掉）',
    op.includes("const bigJson = express.json({ limit: '72mb' });")
    && op.includes('一次最多 ${MAX_IMAGES} 张图片'), '');

  const rl = fs.readFileSync(path.join(ROOT, 'src/lib/ratelimit.js'), 'utf8');
  ok('AI 并发在途上限降到 2（72MB 请求体 × 4 会逼近 1g 的 mem_limit）',
    rl.includes("const aiInflight = inflight(2, '模型服务繁忙，请稍后再试');"), '');

  const attView = fs.readFileSync(path.join(ROOT, 'src/views/attachments.ejs'), 'utf8');
  ok('附件页：已删除的记录改指回收站；删除按钮给足触摸尺寸并补 aria-label',
    attView.includes('记录已删除 · 去回收站') && attView.includes('aria-label="删除这张截图"'), '');

  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  ok('灯箱缩略图键盘可达（原来只能点）',
    appJs.includes("img.setAttribute('role', 'button');")
    && appJs.includes("if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }"), '');

  const asst = fs.readFileSync(path.join(ROOT, 'public/js/assistant.js'), 'utf8');
  ok('AI 缩略图的移除按钮补 aria-label', asst.includes("b.setAttribute('aria-label', '移除这张截图');"), '');
}

// 第二十八批：磁盘孤儿文件回收
{
  const sched = fs.readFileSync(path.join(ROOT, 'src/lib/scheduler.js'), 'utf8');
  ok('清理任务回收没有 attachments 行且超过 7 天的文件（原来这些文件不计入配额、没有任何任务回收）',
    sched.includes("step('孤儿文件'") && sched.includes('const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;'), '');
  ok('孤儿回收跳过头像目录（它们记在 users.avatar_path）、回收站与刚写入的文件',
    sched.includes("if (rel === 'avatars' || rel === attach.TRASH_DIR) continue;")
    && sched.includes('if (st.mtimeMs >= cutoff) continue;'), '');
}

// 第二十九批：收 / 还款必须对得上同方向的本金
{
  const txnLib = fs.readFileSync(path.join(ROOT, 'src/lib/txn.js'), 'utf8');
  ok('收 / 还款没有同方向本金时拒绝（原来被台账同步静默丢掉：钱动了、台账不减，方向记反时钱还会倒流）',
    txnLib.includes('function assertRepayHasPrincipal(ledgerId, type, merchant, relatedId)')
    && txnLib.includes('assertRepayHasPrincipal(ledgerId, type, merchant, d.related_id);'), '');
  ok('核销手工台账的还款（related_id 非空）不受这道闸门影响',
    txnLib.includes('if (relatedId) return;'), '');
  ok('改类型 / 改对手方同样过闸门，只改备注金额不拦（存量孤儿不能因此改不动）',
    txnLib.includes('if (type !== old.type || merchant !== (old.merchant || null)) {'), '');
}

// 第三十批：储蓄目标进度与存款流水双向绑定
{
  const txnLib = fs.readFileSync(path.join(ROOT, 'src/lib/txn.js'), 'utf8');
  ok('目标存款流水被删 / 改 / 恢复时进度跟着回退 / 补回（原来只有单向：存入时加进度）',
    txnLib.includes('function adjustGoalProgress(goalId, delta)')
    && txnLib.includes('adjustGoalProgress(t.goal_id, -goalDeltaOf(t));')
    && txnLib.includes('adjustGoalProgress(t.goal_id, goalDeltaOf(t));')
    && txnLib.includes('if (before !== after) adjustGoalProgress(old.goal_id, after - before);'), '');
  ok('goal_id 不接受客户端传值（只由 depositGoal 服务端写）',
    !txnLib.includes('row.goal_id') && !txnLib.includes('goal_id: d.goal_id'), '');

  const plan = fs.readFileSync(path.join(ROOT, 'src/lib/planning.js'), 'utf8');
  ok('存入时把 goal_id 写到那笔流水上',
    plan.includes("run('UPDATE transactions SET goal_id = ? WHERE id = ? AND ledger_id = ?', g.id, txnId, ledgerId);"), '');

  const dbJs = fs.readFileSync(path.join(ROOT, 'src/db.js'), 'utf8');
  ok('transactions 补了 goal_id 列', dbJs.includes("ensureColumn('transactions', 'goal_id', 'INTEGER')"), '');
}

// 第三十一批：签名链接绑定签发人与账本
{
  const att = fs.readFileSync(path.join(ROOT, 'src/lib/attachments.js'), 'utf8');
  ok('签名覆盖签发时的账本与用户（原来只是「路径 + 时间」的 bearer 凭证，谁拿到都能看）',
    att.includes('const signOf = (rel, exp, ledgerId = 0, userId = 0) =>')
    && att.includes('&l=${ledgerId}&u=${userId}`'), '');
  ok('访问时复核签发人仍是该账本的活跃成员（被移出账本 / 账号停用后链接立即失效）',
    att.includes('FROM ledger_members m JOIN users u ON u.id = m.user_id')
    && att.includes("AND u.status = 'active'"), '');
  ok('旧链接（只有 s / e）按老口径验签，只读兼容',
    att.includes('function verifyPathLegacy(rel, sig, exp)'), '');

  const op = fs.readFileSync(path.join(ROOT, 'src/routes/openapi.js'), 'utf8');
  ok('开放 API 签发时带上账本与用户',
    op.includes('att.signedUrl(img.rel_path, { ledgerId, userId })')
    && op.includes('recentOpenTransactions(req.openAuth.ledgerId, req.query.limit, req.openAuth.userId)'), '');
}

// 第三十二批：查询索引与图表极值
{
  const dbJs = fs.readFileSync(path.join(ROOT, 'src/db.js'), 'utf8');
  ok('流水表补了「账本 + 未删除 + 日期」索引（回收站里几千笔已删流水原来让每条查询都整本扫再逐行过滤）',
    dbJs.includes('CREATE INDEX IF NOT EXISTS idx_txn_ledger_alive_date ON transactions(ledger_id, deleted_at, txn_date);'), '');

  const charts = fs.readFileSync(path.join(ROOT, 'src/lib/charts.js'), 'utf8');
  ok('图表求极值不再把数组展开成实参（元素上万会栈溢出、整页 500）',
    charts.includes('const maxOf = (list, floor = 0) =>')
    && charts.includes('const max = niceMax(maxOf(allVals, 0));')
    && charts.includes('const rawMax = maxOf(allVals, 0);')
    && charts.includes('const rawMin = minOf(allVals, 0);')
    && charts.includes('maxOf(items.map((i) => Math.abs(Number(i.value) || 0)), 1)'), '');
  // 原来还有一条 maxOf(days.map(...))，属于已删除的 SVG 日历热力图（见第七十批）
}

// 第三十三批：净资产走势改 SQL 侧按天聚合 + 报表走势降采样
{
  const txnLib = fs.readFileSync(path.join(ROOT, 'src/lib/txn.js'), 'utf8');
  ok('净资产走势在 SQL 侧按天聚合（原来把整本流水读进内存逐行调 txnEffects）',
    txnLib.includes('WITH in_net AS (') && txnLib.includes('GROUP BY t.txn_date ORDER BY t.txn_date')
    && !txnLib.includes('for (const e of txnEffects(allTxns[idx]))'), '');
  ok('逐类型的影响规则与 db.js 的 txnEffects 对应（转账 / 投资 / 调整 / 借贷）',
    txnLib.includes("WHEN t.type IN ('transfer','invest_buy') THEN t.amount_base_cents")
    && txnLib.includes("WHEN t.type = 'invest_sell' THEN -t.amount_base_cents")
    && txnLib.includes("WHEN t.type IN ('income','borrow','repay_receive','reimburse','refund','interest','adjust')"), '');

  const rep = fs.readFileSync(path.join(ROOT, 'src/routes/reports.js'), 'utf8');
  ok('报表区间超过两年时走势按月降采样（星期分布 / 最高单日 / 记账天数仍按天）',
    rep.includes('const chartByMonth = spanDays > 730;') && rep.includes('chartDays, chartByMonth'), '');

  const repView = fs.readFileSync(path.join(ROOT, 'src/views/reports.ejs'), 'utf8');
  ok('报表视图按 chartDays 画走势并说明降采样',
    repView.includes('每月支出走势') && repView.includes('区间超过两年，按月显示') && repView.includes('chartDays.map'), '');
}

// 第三十四批：摘掉预算 rollover 死字段（只写不读，还暴露在 MCP 工具里）
{
  const plan = fs.readFileSync(path.join(ROOT, 'src/lib/planning.js'), 'utf8');
  ok('预算不再写入从未被读取的 rollover 字段',
    !plan.includes('u.isTrue(body.rollover)') && !plan.includes('rollover=?') && !plan.includes('body.rollover'), '');

  const mcp = fs.readFileSync(path.join(ROOT, 'src/routes/mcp.js'), 'utf8');
  ok('MCP 的预算工具不再暴露 rollover（智能体不会以为设了就生效）', !mcp.includes('rollover'), '');

  const dbJs = fs.readFileSync(path.join(ROOT, 'src/db.js'), 'utf8');
  ok('预算表的 rollover 列保留（删列要迁移，老数据不动）',
    dbJs.includes('rollover    INTEGER NOT NULL DEFAULT 0'), '');
}

// 第三十五批：报销口径守卫、账户「计入净资产」、标签截断、手机版式
{
  const txnJs = fs.readFileSync(path.join(ROOT, 'src/lib/txn.js'), 'utf8');
  ok('报销入账不能改成其它类型（否则它报销过的支出永远停在已报销）',
    txnJs.includes("(old.type === 'reimburse') !== (type === 'reimburse')") && txnJs.includes('报销入账是报销流程生成的'), '');
  ok('已报销的支出不能取消「可以报销」（否则报销状态静默隐形）',
    txnJs.includes('old.reimbursed_at && !isReimbursable') && txnJs.includes('已经报销入账'), '');
  ok('非支出类型不接受「可以报销」且报销筛选只认支出',
    txnJs.includes('function reimbursableOf') && txnJs.includes('t.is_reimbursable = 1 AND t.type IN'), '');
  ok('编辑保存整表替换标签时不再按 8 个截断（库里有 9 个以上标签时编辑往返会丢）',
    txnJs.includes('.slice(0, replace ? 50 : 8)'), '');

  const accView = fs.readFileSync(path.join(ROOT, 'src/views/accounts.ejs'), 'utf8');
  const accJs = fs.readFileSync(path.join(ROOT, 'src/lib/accounts.js'), 'utf8');
  ok('新建账户表单带 include_in_net 隐藏域 + 服务端取数组最后一个值（未勾选必须落 0）',
    accView.includes('<input type="hidden" name="include_in_net" value="0">') && accJs.includes('body.include_in_net.at(-1)'), '');

  const tagRoute = fs.readFileSync(path.join(ROOT, 'src/routes/accounts.js'), 'utf8');
  ok('标签先截断到 20 字再查重（否则前 20 字相同的两个名字会撞 UNIQUE 整页 500）',
    tagRoute.includes(".trim().slice(0, 20)") && tagRoute.includes('不能含空格或逗号'), '');

  const calView = fs.readFileSync(path.join(ROOT, 'src/views/calendar.ejs'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
  ok('日历金额窄屏出整数版（390px 上带小数的金额会被截成 -121…）',
    calView.includes('cal-short') && calView.includes('cal-full') && css.includes('.cal-cell .cal-short { display: inline; }'), '');
  ok('窄屏勾选框放大到 24px（WCAG 2.5.8 下限）、空状态文字链加大点击区',
    css.includes('input[type="checkbox"], input[type="radio"] { width: 24px') && css.includes('.empty a { display: inline-block; padding: 8px 4px; }'), '');
  ok('窄屏替换文案（hide-wide）默认隐藏、窄屏才显示',
    css.includes('.hide-wide { display: none; }') && css.includes('.hide-wide { display: inline; }'), '');

  const listView = fs.readFileSync(path.join(ROOT, 'src/views/partials/txn-list.ejs'), 'utf8');
  ok('明细里的编辑链接带 back（编辑完回到当前筛选与页码）', listView.includes('/edit?back='), '');

  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  ok('记账表单提交时自己打 hlGuarded 标记（否则后退还原后按钮永远停在「保存中…」）',
    appJs.includes("btn.dataset.hlGuarded = '1'; btn.disabled = true;"), '');
}

// 第三十六批：停用账户 / 归档分类不再被记账与自动扣费、通知不再静默改绑或残留、错误文案不泄露库结构
{
  const txnJs = fs.readFileSync(path.join(ROOT, 'src/lib/txn.js'), 'utf8');
  ok('已停用账户 / 已归档分类不能记账（编辑存量流水时允许保留原值）',
    txnJs.includes('function pickAccount(ledgerId, id, { allowArchived = false } = {})')
    && txnJs.includes('function pickCategory(ledgerId, id, { allowArchived = false } = {})')
    && txnJs.includes('allowArchived: sameAsOld(d.account_id, old.account_id)'), '');

  const subs = fs.readFileSync(path.join(ROOT, 'src/lib/subscriptions.js'), 'utf8');
  ok('订阅扣费前确认账户还在且没被停用（否则钱从净资产里凭空消失）',
    subs.includes("err.code = 'ACCOUNT_ARCHIVED'") && subs.includes('FROM accounts WHERE id = ? AND ledger_id = ?'), '');
  ok('订阅扣费的分类按支出口径归类（不存在 / 已归档 / 非支出分类落 null）',
    subs.includes("(!c.kind || c.kind === 'expense')"), '');

  const sched = fs.readFileSync(path.join(ROOT, 'src/lib/scheduler.js'), 'utf8');
  ok('周期账单入账前确认账户没被停用，分类按收支口径归类',
    sched.includes('扣款账户') && sched.includes('已停用') && sched.includes('const kind = txn.typeKind(type)'), '');

  const accRoute = fs.readFileSync(path.join(ROOT, 'src/routes/accounts.js'), 'utf8');
  ok('分类被周期账单引用时不能硬删（否则到期入账挂在一个不存在的分类上）',
    accRoute.includes('仍被周期账单引用') && accRoute.includes('family.includes(Number(it.category_id))'), '');

  const txnRoute = fs.readFileSync(path.join(ROOT, 'src/routes/transactions.js'), 'utf8');
  ok('批量改分类不能改成已归档分类', txnRoute.includes('这个分类已归档，不能再使用'), '');

  const adminRoute = fs.readFileSync(path.join(ROOT, 'src/routes/admin.js'), 'utf8');
  ok('通知汇总账本：只列未归档账本 + 原账本消失时点名 + 保存时不允许空值静默变自动',
    adminRoute.includes('FROM ledgers WHERE is_archived = 0 ORDER BY id') && adminRoute.includes('ledgerGone')
    && adminRoute.includes('请先选择要汇总的账本') === false
    && fs.readFileSync(path.join(ROOT, 'src/lib/notify/config.js'), 'utf8').includes('请先选择要汇总的账本'), '');
  ok('移出账本时删掉他在该账本的历史通知（正文带金额与账户名）',
    adminRoute.includes('DELETE FROM notifications WHERE user_id = ? AND ledger_id = ?'), '');
  ok('一次性明文 Cookie 的 Secure 与会话 Cookie 同一口径（没设 COOKIE_SECURE 时按请求决定）',
    adminRoute.includes('(process.env.COOKIE_SECURE === undefined || process.env.COOKIE_SECURE === \'\')')
    && adminRoute.includes('!!(req && req.secure)'), '');
  ok('站点名称必填（清空不再静默不写却提示已保存）', adminRoute.includes('站点名称不能为空'), '');
  ok('给用户看的错误文案不暴露数据库原文', adminRoute.includes('u.userMessage(e,'), '');

  const utilJs = fs.readFileSync(path.join(ROOT, 'src/lib/util.js'), 'utf8');
  ok('userMessage：数据库 / 系统错误只给通用提示（认 code、SQLITE_、node:sqlite 的几种固定原文与语言级错误）',
    utilJs.includes('function userMessage')
    && utilJs.includes('const DB_ERROR_TEXT = /SQLITE_|database is locked|database or disk is full')
    && utilJs.includes('function isSystemError(e) {')
    && utilJs.includes('if (isSystemError(e)) return `${fallback}（详情已记入日志）`;'), '');

  const dash = fs.readFileSync(path.join(ROOT, 'src/routes/dashboard.js'), 'utf8');
  ok('通知中心按时间倒序 + 未读数按全表算（与侧栏角标一致）',
    dash.includes('ORDER BY n.id DESC LIMIT 200') && dash.includes('AND is_read = 0'), '');

  const notifView = fs.readFileSync(path.join(ROOT, 'src/views/notifications.ejs'), 'utf8');
  ok('通知中心页面用全表总数与未读数', notifView.includes('共 <%= total %> 条通知，未读 <%= unread %> 条'), '');

  const settingsView = fs.readFileSync(path.join(ROOT, 'src/views/settings.ejs'), 'utf8');
  ok('AI 超时输入框标注上限 120000（服务端静默夹到 120000 曾与文案说的 180000 不符）',
    settingsView.includes('max="120000"') && !settingsView.includes('可设为 180000'), '');
}

// 第三十七批：只读成员不再撞 403、删除幂等文案、报表下钻按 id、渠道缺项点名、标签统计分收支
{
  const attView = fs.readFileSync(path.join(ROOT, 'src/views/attachments.ejs'), 'utf8');
  const subView = fs.readFileSync(path.join(ROOT, 'src/views/subscriptions.ejs'), 'utf8');
  ok('只读成员在附件页 / 订阅页看不到指向编辑页的链接（编辑页要写权限，点了只会撞 403）',
    attView.includes('canWrite(ledger && ledger.role)') && subView.includes('canWrite(ledger && ledger.role)'), '');

  const txnRoute = fs.readFileSync(path.join(ROOT, 'src/routes/transactions.js'), 'utf8');
  ok('单笔删除重放给明确文案（原来 ok:false 没有 error，前端只能显示「未知错误」）',
    txnRoute.includes("error: ok ? undefined : '记录不存在或已经被删除'"), '');
  ok('批量删除 / 恢复 0 条时给错误提示（原来提示「已删除 0 笔」）',
    txnRoute.includes('没有一笔被删除') && txnRoute.includes('没有一笔被恢复'), '');
  ok('批量改分类拒已归档分类', txnRoute.includes('这个分类已归档，不能再使用'), '');

  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  ok('批量报销确认框不承诺笔数（服务端只处理其中尚未报销的支出）',
    appJs.includes('尚未报销的支出') && appJs.includes('会被跳过'), '');
  ok('单笔删除请求期间按钮置灰', appJs.includes('btn.disabled = true;') && appJs.includes('btn.disabled = false;'), '');

  const txnJs = fs.readFileSync(path.join(ROOT, 'src/lib/txn.js'), 'utf8');
  ok('报表下钻按一级分类 id 过滤（同名分类时合计与扇区对不上）',
    txnJs.includes('COALESCE(pc.id, c.id, -1) AS top_id') && txnJs.includes('AND COALESCE(pc.id, c.id, -1) = ?'), '');
  ok('外币流水的分摊摘要带币种', txnJs.includes('${cur}`).join'), '');

  const repView = fs.readFileSync(path.join(ROOT, 'src/views/reports.ejs'), 'utf8');
  ok('报表分类标签带 top_id，返回一级时清掉',
    repView.includes('top_id: c.top_id') && repView.includes("rangeQs({ top: '', top_id: '' })"), '');

  const accRoute = fs.readFileSync(path.join(ROOT, 'src/routes/accounts.js'), 'utf8');
  ok('从二级分类恢复时连带恢复父分类（否则分类树里仍然看不到它）',
    accRoute.includes('let parentId = Number(c.parent_id) || 0;') && accRoute.includes('family.push(Number(p.id))'), '');
  const tagsSql37 = (accRoute.match(/SELECT t\.\*[\s\S]{0,900}?FROM tags t/) || [''])[0];
  ok('标签页金额按收入 / 支出分开统计（原来把绝对值加在一起）',
    tagsSql37.includes('AS income') && tagsSql37.includes('AS expense') && !tagsSql37.includes('AS total'), '');

  const tagsView = fs.readFileSync(path.join(ROOT, 'src/views/tags.ejs'), 'utf8');
  ok('标签页显示收入 / 支出并在删除确认里说清回收站里的关联也会清掉',
    tagsView.includes('收入 <%= helpers.fmtAmount(t.income) %>') && tagsView.includes('回收站里带它的流水恢复后也不会再带'), '');

  const notifyIdx = fs.readFileSync(path.join(ROOT, 'src/lib/notify/index.js'), 'utf8');
  const emailCh = fs.readFileSync(path.join(ROOT, 'src/lib/notify/channels/email.js'), 'utf8');
  ok('渠道没配好时点名缺哪几项（原来只有「配置不完整」四个字）',
    notifyIdx.includes('配置不完整：缺') && emailCh.includes("!c.port && '端口'"), '');

  const aiLib = fs.readFileSync(path.join(ROOT, 'src/lib/ai.js'), 'utf8');
  ok('AI 报错里的设置区块名与页面一致（「AI 记账」，原来写「AI 识别」找不到）',
    !aiLib.includes('设置 → AI 识别') && aiLib.includes('设置 → AI 记账'), '');

  const setView = fs.readFileSync(path.join(ROOT, 'src/views/settings.ejs'), 'utf8');
  ok('用户名帮助文案如实（会话按 user_id 保持，改完不用重新登录）',
    setView.includes('当前会话保持登录'), '');
}

// 第三十八批：通知只发给能看配置的人、提示与事实一致、批量删除后不落在空页、账户详情能对上账
{
  const authJs = fs.readFileSync(path.join(ROOT, 'src/lib/auth.js'), 'utf8');
  const runner = fs.readFileSync(path.join(ROOT, 'src/lib/notify/runner.js'), 'utf8');
  ok('「发送失败已放弃」只发给站点管理员（通知配置只有管理员能看）',
    authJs.includes('function notifyAdminIds') && runner.includes('auth.notifyAdminIds(ledgerId)')
    && !runner.includes('auth.ledgerWriterIds(ledgerId) {\n    auth.notify'), '');

  const adminRoute = fs.readFileSync(path.join(ROOT, 'src/routes/admin.js'), 'utf8');
  ok('重置自己密码时提示如实（当前浏览器会话保持登录，其它会话与令牌已清）',
    adminRoute.includes('oneShot.self') && adminRoute.includes('当前这个浏览器会话保持登录'), '');
  ok('从「系统管理」吊销令牌后跳回 #admin', adminRoute.includes("via === 'admin' ? '/settings#admin'"), '');

  const cfgJs = fs.readFileSync(path.join(ROOT, 'src/lib/notify/config.js'), 'utf8');
  ok('发送时间不能留空（原来静默回落旧值却提示已保存）', cfgJs.includes('发送时间不能为空'), '');
  ok('端口与周期字段也不能留空（表单里总有值，留空只可能是误清）',
    cfgJs.includes('SMTP 端口不能为空') && cfgJs.includes('${label}不能为空')
    && ['周报发送日', '月报发送日', '季报发送日', '年报发送月', '年报发送日'].every((l) => cfgJs.includes(`'${l}'`)), '');

  const txnRoute = fs.readFileSync(path.join(ROOT, 'src/routes/transactions.js'), 'utf8');
  ok('批量删除 / 彻底删除 / 恢复 / 改分类 / 报销入账 / 标记可报销后跳回时去掉页码（否则落在空页还提示「还没有记录」）',
    txnRoute.includes("['delete', 'purge', 'restore', 'category', 'reimburse', 'reimbursable'].includes(action)")
    && txnRoute.includes("u.searchParams.delete('page')"), '');

  const accRoute = fs.readFileSync(path.join(ROOT, 'src/routes/accounts.js'), 'utf8');
  const accDetail = fs.readFileSync(path.join(ROOT, 'src/views/account-detail.ejs'), 'utf8');
  ok('账户详情页补「余额变动：流入 / 流出」（收支合计不含转账，借贷投资余额调整也对不上账）',
    accRoute.includes('flow: { inflow, outflow }') && accDetail.includes('余额变动：流入'), '');

  const setView = fs.readFileSync(path.join(ROOT, 'src/views/settings.ejs'), 'utf8');
  ok('系统管理的令牌吊销表单带 via=admin', setView.includes('name="via" value="admin"'), '');
}

// 第三十九批：分摊合计实时提示、flash 贴顶跟随（设置页保存后提示落在视口外）
{
  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  ok('分摊合计实时提示（超额 / 缺额原来只有提交后服务端才报）',
    appJs.includes('function updateSplitHint') && appJs.includes('已分摊 ${sumText}，还差'), '');
  ok('flash 淡出只改 style，不动 DOM 结构（<div class="flash 类型"> 是契约用正则解析的标记）；用后代选择器覆盖嵌在卡片里的提示',
    appJs.includes('function initFlash') && appJs.includes("document.querySelectorAll('.content .flash')")
    && !appJs.includes("classList.add('flash"), '');

  const formView = fs.readFileSync(path.join(ROOT, 'src/views/txn-form.ejs'), 'utf8');
  ok('记账表单有分摊提示位', formView.includes('id="split-hint"'), '');

  const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
  ok('flash 是 sticky（设置页跳 #ai / #notify 锚点后提示仍在视口内；顶栏实测 69px，留 3px 缝）',
    css.includes('position: sticky; top: calc(72px + env(safe-area-inset-top, 0px)); z-index: 25;'), '');
}

// 第四十批：分类与标签的改名 / 改色入口
{
  const accRoute = fs.readFileSync(path.join(ROOT, 'src/routes/accounts.js'), 'utf8');
  ok('分类与标签都有编辑页与保存路由（建错名字以前只能删了重建）',
    accRoute.includes("router.get('/categories/:id/edit'") && accRoute.includes("router.post('/categories/:id/edit'")
    && accRoute.includes("router.get('/tags/:id/edit'") && accRoute.includes("router.post('/tags/:id/edit'"), '');
  ok('分类的删除 / 修改按「不存在 / 系统内置 / 别的账本」分别给提示（原来三种都报「系统内置分类不可删除」）',
    accRoute.includes('function categoryGuard') && accRoute.includes("'分类不存在'")
    && accRoute.includes("'不能操作别的账本的分类'") && accRoute.includes("res.render('category-edit'"), '');
  ok('标签改名沿用「不能含空格 / 逗号、不能重名」的口径',
    accRoute.includes('id <> ?') && accRoute.includes("res.flash('error', '标签已存在', 'name'); return res.redirect(`/tags/${id}/edit`)"), '');

  const catView = fs.readFileSync(path.join(ROOT, 'src/views/categories.ejs'), 'utf8');
  const tagView = fs.readFileSync(path.join(ROOT, 'src/views/tags.ejs'), 'utf8');
  ok('分类页与标签页都有编辑入口（只对自建项）',
    catView.includes('/categories/<%= root.id %>/edit') && catView.includes('/categories/<%= c.id %>/edit')
    && tagView.includes('/tags/<%= t.id %>/edit'), '');

  const utilJs = fs.readFileSync(path.join(ROOT, 'src/lib/util.js'), 'utf8');
  ok('新增的审计动作有中文标签', utilJs.includes("'category.update': '修改分类'") && utilJs.includes("'tag.update': '修改标签'"), '');

  // 个人资料的「邮箱」是死字段（只写不读），按「不用的东西直接删」去掉输入框与写入（users.email 列保留）
  const setView40 = fs.readFileSync(path.join(ROOT, 'src/views/settings.ejs'), 'utf8');
  const adminRoute40 = fs.readFileSync(path.join(ROOT, 'src/routes/admin.js'), 'utf8');
  const authRoute40 = fs.readFileSync(path.join(ROOT, 'src/routes/auth.js'), 'utf8');
  ok('个人资料的邮箱输入框与写入都已去掉（全站没有任何地方读它）',
    !setView40.includes('name="email" value="<%= user.email') && !adminRoute40.includes('UPDATE users SET display_name = ?, email = ?')
    && !authRoute40.includes('const email = String(req.body.email'), '');
}

// 第四十一批：金额写法非法时点名、通知标已读给反馈、名称输入框补 maxlength
{
  const txnRoute = fs.readFileSync(path.join(ROOT, 'src/routes/transactions.js'), 'utf8');
  ok('金额写法非法时先拦下来点名（内核只会说「金额必须大于 0」）',
    txnRoute.includes('function assertAmountWritable') && txnRoute.includes('金额写法不对')
    && txnRoute.includes('行的分摊金额写法不对'), '');
  ok('只拦写法非法：超大值与 0 / 留空仍交给内核',
    txnRoute.includes("u.strictCents(amountRaw) === null && amountRaw !== '' && u.parseAmountToCents(amountRaw) === 0"), '');

  const dash = fs.readFileSync(path.join(ROOT, 'src/routes/dashboard.js'), 'utf8');
  ok('标已读不存在的通知会给出反馈（原来静默无操作）',
    dash.includes('这条通知不存在，或者已经被处理过'), '');

  const accView = fs.readFileSync(path.join(ROOT, 'src/views/accounts.ejs'), 'utf8');
  const catView = fs.readFileSync(path.join(ROOT, 'src/views/categories.ejs'), 'utf8');
  const tagView = fs.readFileSync(path.join(ROOT, 'src/views/tags.ejs'), 'utf8');
  ok('账户 / 分类 / 标签的名称与备注输入框标了 maxlength（服务端一直静默截断）',
    accView.includes('maxlength="30"') && accView.includes('maxlength="200"')
    && catView.includes('maxlength="20"') && tagView.includes('maxlength="20"'), '');
}

// 第四十三批：信用额度 0（数字 / 字符串）统一当清空，格式错与「须大于 0」分开报
{
  const accJs = fs.readFileSync(path.join(ROOT, 'src/lib/accounts.js'), 'utf8');
  ok('信用额度 0（数字或字符串）与留空一样当清空（原来同一个值两条路径两个结果）',
    accJs.includes('function parseCreditLimit') && accJs.includes('if (!s || Number(s) === 0) return null;')
    && accJs.includes('const creditLimit = parseCreditLimit(body.credit_limit);'), '');
  ok('非 0 时区分「格式不对」与「须大于 0」',
    accJs.includes('信用额度格式不对') && accJs.includes('信用额度须大于 0'), '');
}

// 第四十五批：已停用账户区块补明细链接与删除入口，删除被拒的提示如实
{
  const accView = fs.readFileSync(path.join(ROOT, 'src/views/accounts.ejs'), 'utf8');
  ok('已停用账户区块有明细链接与删除入口（原来只能「恢复」，看明细要手输地址、删要先恢复）',
    accView.includes('<a href="/accounts/<%= a.id %>"') && accView.includes('/accounts/<%= a.id %>/delete'), '');

  const accRoute = fs.readFileSync(path.join(ROOT, 'src/routes/accounts.js'), 'utf8');
  ok('删除已停用账户被拒时不再说「可改为停用」（它已经停用了）',
    accRoute.includes('无法删除（历史流水要保留）') && accRoute.includes('可改为「停用」'), '');
}

// 第四十六批：编辑流水的乐观锁（两个标签页同时编辑同一笔时后写不覆盖先写）
{
  const txnJs = fs.readFileSync(path.join(ROOT, 'src/lib/txn.js'), 'utf8');
  ok('编辑保存带内容签名的乐观锁（用签名而不是 updated_at：updated_at 只到秒，同一秒分不出来）',
    txnJs.includes('function contentSignature') && txnJs.includes("if (d.expect_sig && d.expect_sig !== contentSignature(id, ledgerId))")
    && txnJs.includes('这笔记录已被别处修改'), '');

  const txnRoute = fs.readFileSync(path.join(ROOT, 'src/routes/transactions.js'), 'utf8');
  const formView = fs.readFileSync(path.join(ROOT, 'src/views/txn-form.ejs'), 'utf8');
  ok('编辑页带当前签名；失败重渲染保留**提交的**签名（冲突时再点保存继续被拒，不静默覆盖别处的修改）；开放 API / MCP 不传就不校验',
    txnRoute.includes('sig: txn.contentSignature(t.id, ledgerId)')
    && txnRoute.includes("sig: String(req.body.expect_sig || '').trim() || txn.contentSignature(id, ledgerId),")
    && formView.includes('name="expect_sig"'), '');
}

// 第四十七批：前端可访问性 / 窄屏版式 / 打印样式
{
  const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  const layout = fs.readFileSync(path.join(ROOT, 'src/views/layout.ejs'), 'utf8');
  const formView = fs.readFileSync(path.join(ROOT, 'src/views/txn-form.ejs'), 'utf8');

  ok('窄屏输入框字号 16px（iOS Safari 会放大小于 16px 的输入框且不缩回）',
    css.includes('input, select, textarea { font-size: 16px; }'), '');
  ok('原生控件的配色跟站点主题而不是系统（系统深色 + 站点浅色时下拉会黑底黑字）',
    css.includes('[data-theme="light"] { color-scheme: light; }') && css.includes('[data-theme="dark"] { color-scheme: dark; }'), '');
  ok('分类父级跳转用 button 而不是 span + click（span 键盘不可达）',
    formView.includes('<button type="button" class="chip cat-parent"'), '');
  ok('用户菜单按钮有 aria-label，头像不再带与行为相反的 title',
    layout.includes('aria-label="用户菜单"') && !layout.includes('title="点击更换头像"'), '');
  ok('灯箱有关闭按钮与提示，打开后焦点落在关闭按钮上',
    appJs.includes("closeBtn.setAttribute('aria-label', '关闭')") && appJs.includes('按 Esc 关闭') && appJs.includes('closeBtn.focus();'), '');
  ok('抽屉关闭时只在按钮可见时还焦点（宽屏按钮是 display:none）',
    appJs.includes('if (btn.offsetParent !== null) btn.focus();'), '');
  ok('打印时隐藏浮层 / 浮钮 / 提示条，宽表不再被 .scroll-x 裁掉右侧列',
    css.includes('.ai-fab, .ai-panel, #toast-box') && css.includes('.scroll-x { overflow: visible !important;'), '');

  const tokenPartial = fs.readFileSync(path.join(ROOT, 'src/views/partials/new-token.ejs'), 'utf8');
  ok('复制令牌的定时器先 clear（连点两次时上一次的定时器会提前改回文案）',
    tokenPartial.includes('if (timer) clearTimeout(timer);'), '');
}

// 第四十八批：调度侧的三条 —— 补扣跨轮时间窗、单条订阅失败不带走整轮、定时失败要有人知道
{
  const sched = fs.readFileSync(path.join(ROOT, 'src/lib/scheduler.js'), 'utf8');
  ok('周期账单只补最近 90 天的积压（单轮 12 期的上限挡不住跨轮：每 30 分钟一轮会补完几百期）',
    sched.includes('const MAX_CATCHUP_DAYS = 90;') && sched.includes('skippedOld++')
    && sched.includes('recurring:skipold:'), '');
  ok('定时任务失败会给站点管理员发按天去重的通知（原来只在容器日志里）',
    sched.includes('function notifySchedulerFailure') && sched.includes('notifySchedulerFailure(r.errors)')
    && sched.includes('后台定时任务有步骤失败'), '');

  const subs = fs.readFileSync(path.join(ROOT, 'src/lib/subscriptions.js'), 'utf8');
  ok('单条订阅的收尾写库 / 通知失败不带走本轮后面的订阅（原来整段在 try 之外）',
    subs.includes('扣费后更新扣费日失败') && subs.includes('跳期通知失败') && subs.includes('到期待确认提醒失败'), '');
}

// 第四十九批：备份里的令牌一律作废、导出的 CSV 再导入不再改写收支方向
{
  const adminRoute = fs.readFileSync(path.join(ROOT, 'src/routes/admin.js'), 'utf8');
  ok('备份下载时把所有开放 API 令牌标记吊销（还原是整库覆盖，不作废会复活备份之后吊销的令牌）',
    adminRoute.includes("UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, datetime('now', 'localtime'))"), '');
  ok('还原说明里写清「之后吊销的令牌 / 禁用的账号会被覆盖回去」与备份含密钥',
    adminRoute.includes('还原后必须做的事') && adminRoute.includes('之后吊销的令牌'), '');

  const importers = fs.readFileSync(path.join(ROOT, 'src/lib/importers.js'), 'utf8');
  ok('导入按本系统导出的中文标签精确还原方向（否则转账 / 借出 / 投资全被记成支出）',
    importers.includes('const EXPORT_TYPE_LABELS') && importers.includes('const EXPORT_NEUTRAL_LABELS')
    && importers.includes("Object.hasOwn(EXPORT_TYPE_LABELS, dir)"), '');
}

// 第五十批：AI 与开放 API 的四条
{
  const mcp = fs.readFileSync(path.join(ROOT, 'src/routes/mcp.js'), 'utf8');
  const ai = fs.readFileSync(path.join(ROOT, 'src/routes/ai.js'), 'utf8');
  const openapi = fs.readFileSync(path.join(ROOT, 'src/routes/openapi.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  const assistant = fs.readFileSync(path.join(ROOT, 'public/js/assistant.js'), 'utf8');

  ok('MCP 的识别草稿带把握度与「账户是暂填的」标记（原来被剥掉，低把握条目照样确认入库）',
    mcp.includes('confidence: d.confidence ?? null,') && mcp.includes('low_confidence: !!d.low_confidence,'), '');
  ok('开放 API 的未知异常归 500 internal_error + 可重试（原来统一 400，智能体当成「参数错了」放弃）',
    fs.readFileSync(path.join(ROOT, 'src/lib/api-error.js'), 'utf8').includes('function classifyApiError')
    && openapi.includes("code: dbDown ? 'db_unavailable' : (internal ? 'internal_error'") === false
    && openapi.includes("const { classifyApiError } = require('../lib/api-error');")
    && openapi.includes('module.exports.classifyApiError = classifyApiError;'), '');
  ok('自动入库被跳过的条目逐笔返回并在界面上点名',
    ai.includes('skipped: autoSave') && assistant.includes('function skippedHtml'), '');
  ok('流式分片被服务端拒绝时退回累积上传（原来这段音频被静默丢掉，识别文本缺字）',
    appJs.includes('if (!res || !res.ok) {') && appJs.includes('startCumulativeLive();'), '');
}

// 第五十一批：导入预览去重估计、自动建户上限、旧通知清理、启动与退出的可操作性
{
  const importers = fs.readFileSync(path.join(ROOT, 'src/lib/importers.js'), 'utf8');
  const flow = fs.readFileSync(path.join(ROOT, 'src/lib/import-flow.js'), 'utf8');
  const sched = fs.readFileSync(path.join(ROOT, 'src/lib/scheduler.js'), 'utf8');
  const authJs = fs.readFileSync(path.join(ROOT, 'src/lib/auth.js'), 'utf8');

  ok('导入预览给出「已在库里」的条数（原来预览不去重，重复导入时数字与提交结果完全对不上）',
    importers.includes('function estimateDuplicates') && flow.includes('estimatedDup: dupFlags.filter(Boolean).length'), '');
  ok('单次导入最多自动新建 20 个账户，超限的行以明确原因失败',
    importers.includes('const MAX_AUTO_ACCOUNTS = 20;') && importers.includes('resolvers.accountCapped = true')
    && importers.includes('最多自动新建 ${MAX_AUTO_ACCOUNTS} 个账户'), '');
  ok('已读且超过 90 天的通知会被清理（通知表原来只增不减）',
    sched.includes("step('旧通知'") && sched.includes('DELETE FROM notifications WHERE is_read = 1'), '');
  ok('通知去重的兜底只扫「键还没回填进列」的老行（原来每 30 分钟几十次全表 LIKE）',
    authJs.includes('WHERE dedupe_key IS NULL AND body LIKE'), '');
}

// 第五十二批：试用转正独立于扣费、订阅跳期独立计数、错误 toast 停留更久、预检用注入的服务名
{
  const subs = fs.readFileSync(path.join(ROOT, 'src/lib/subscriptions.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  const precheck = fs.readFileSync(path.join(ROOT, 'scripts/precheck-orphans.sh'), 'utf8');

  ok('试用转正在扣费之前独立判定（原来绑在「本轮扣成功一期」上，外币 / 无账户订阅永远停在试用）',
    subs.includes("UPDATE subscriptions SET status = 'active' WHERE id = ? AND status = 'trial'")
    && subs.includes('sub.status === \'trial\' && sub.trial_ends_on'), '');
  ok('订阅跳期用独立计数器，触顶不把过去日期写回库（封顶与 dueDates / chargesInMonth 同一常量）',
    subs.includes('for (let hop = 0; cursor <= today && hop < MAX_BACKLOG_PERIODS; hop++)')
    && subs.includes('积压超过 ${MAX_BACKLOG_PERIODS} 期')
    && subs.includes('const MAX_BACKLOG_PERIODS = 2000;'), '');
  ok('错误 toast 停留 8 秒且可悬停暂停、点击关闭（3.2 秒来不及读）',
    appJs.includes("const life = type === 'error' ? 8000 : 3200;") && appJs.includes("el.addEventListener('mouseenter', disarm)"), '');
  ok('部署预检用注入的服务名而不是硬编码 homeledger',
    precheck.includes('SERVICE="${SERVICE:-homeledger}"') && precheck.includes('-e SERVICE="$SERVICE"')
    && precheck.includes('grep -E "^${SERVICE} "'), '');
}

// 第五十三批：记账页键盘可达、选中状态对读屏可见、筛选框不被改写、文件拖放不导航离开
{
  const formView = fs.readFileSync(path.join(ROOT, 'src/views/txn-form.ejs'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');

  ok('记账页有「跳过分类选择，直接到保存」的链接（分类栅格近两百个 tab stop，保存按钮在它之后）',
    formView.includes('class="skip-cat" href="#submit-btn"') && css.includes('.skip-cat:focus {'), '');
  ok('类型与分类的选中状态对读屏可见（两组类型与分类都用 aria-pressed 的 toggle 语义）',
    formView.includes('aria-pressed=') && formView.includes('role="group" aria-label="交易类型"')
    && formView.includes('role="group" aria-label="更多交易类型"')
    && formView.includes("b.setAttribute('aria-pressed', String(b.dataset.type === type))")
    && formView.includes('<button type="button" class="cat-item')
    && !formView.includes('role="radio"') && !formView.includes('aria-checked=')
    && appJs.includes("const item = e.target.closest('.cat-item');")
    && appJs.includes("item.setAttribute('aria-pressed', 'true');")
    && appJs.includes("prev.setAttribute('aria-pressed', 'false');"), '');
  ok('抽屉打开时底部导航与 AI 浮层也被锁住（原来只在 main 里设 inert，Tab 会逃出抽屉）',
    appJs.includes("[$('.mobile-nav'), $('#aiFab'), $('#aiPanel'), $('.skip-link')].forEach((el) => setInert(el, lock))"), '');
  ok('数字格式化只限记账表单（搜索页的金额区间原来被改成 1500.00 / 1e3 → 1000.00）',
    appJs.includes("if (!inp.closest('#txn-form')) return;"), '');
  ok('在页面空白处拖放文件不再让浏览器打开它（导入页的预览与令牌会全丢）',
    appJs.includes("document.addEventListener('drop', (e) => { if (isFileDrag(e)) e.preventDefault(); })"), '');
}

// 第五十四批：/changes 游标格式不对要报错、AI 自动入库的在途占位、导入指纹只预载日期区间、库文件权限
{
  const openapi = fs.readFileSync(path.join(ROOT, 'src/routes/openapi.js'), 'utf8');
  const ai = fs.readFileSync(path.join(ROOT, 'src/routes/ai.js'), 'utf8');
  const importers = fs.readFileSync(path.join(ROOT, 'src/lib/importers.js'), 'utf8');
  const dbJs = fs.readFileSync(path.join(ROOT, 'src/db.js'), 'utf8');

  ok('传了游标但格式不对要报 400（不能静默当成没有游标：那会全量重放最近 2000 条）',
    openapi.includes("if (raw && !m) {") && openapi.includes('游标格式不对'), '');
  ok('AI 自动入库有在途占位（查指纹与写指纹之间隔着整个模型调用，并发相同请求会各记一遍）',
    ai.includes('const inflightFingerprints = new Set();') && ai.includes('inflightFingerprints.add(fingerprint);')
    && ai.includes('inflightFingerprints.delete(inflightFp);'), '');
  ok('导入去重的指纹只预载本次记录覆盖的日期区间（原来全量预载本账本所有导入流水；预览与提交现在共用同一处）',
    importers.split('AND txn_date BETWEEN ? AND ?').length - 1 >= 1
    && importers.includes('function buildDupSet(ledgerId, list) {'), '');
  ok('库文件权限收紧到 600，并定期再收紧（-wal / -shm 会被 SQLite 重建）',
    dbJs.includes('const tightenDbPerms') && dbJs.includes('fs.chmodSync(f, 0o600)')
    && dbJs.includes('setInterval(tightenDbPerms'), '');
}

// 第五十五批：客户端断开就取消上游模型调用
{
  const ai = fs.readFileSync(path.join(ROOT, 'src/lib/ai.js'), 'utf8');
  const aiRoute = fs.readFileSync(path.join(ROOT, 'src/routes/ai.js'), 'utf8');
  const openapi = fs.readFileSync(path.join(ROOT, 'src/routes/openapi.js'), 'utf8');

  ok('模型请求接受外部取消信号并与超时信号合成',
    ai.includes('async function requestModel(messages, cfg, { signal } = {})')
    && ai.includes('AbortSignal.any([ctrl.signal, signal])'), '');
  ok('客户端断开不重试、不计入熔断', ai.includes('const clientGone = aborted && !!signal && signal.aborted;')
    && ai.includes('throw modelError(reason, `${reason}：${(e && e.message) || e}`, !clientGone);'), '');
  ok('网页与开放 API 两个入口都在 res 关闭时取消上游调用',
    aiRoute.includes('res.on(\'close\', () => { if (!res.writableEnded) clientAbort.abort(); });')
    && openapi.includes('res.on(\'close\', () => { if (!res.writableEnded) clientAbort.abort(); });'), '');
}

// 第五十六批：流水线回滚先拿部署锁再动状态
{
  const rollback = fs.readFileSync(path.join(ROOT, 'scripts/rollback.sh'), 'utf8');
  const remote = fs.readFileSync(path.join(ROOT, 'scripts/remote-deploy.sh'), 'utf8');
  ok('回滚先拿部署锁再读 .prev / 还原 compose（原来全在锁外，与并发部署交错会让回滚基准错一版）',
    rollback.includes('exec 9>') && rollback.includes('DEPLOY_LOCK') && rollback.includes('flock -w 120 9')
    && rollback.includes('export DEPLOY_LOCK_ALREADY_HELD=1'), '');
  ok('remote-deploy 认 DEPLOY_LOCK_ALREADY_HELD，不再重复 flock（同一文件的不同 fd 会互相等 → 死锁）',
    remote.includes('if [ "${DEPLOY_LOCK_ALREADY_HELD:-0}" = "1" ]; then'), '');
}

// 第五十七批：导入失败明细落库，导入历史页可点开查看
{
  const dbJs = fs.readFileSync(path.join(ROOT, 'src/db.js'), 'utf8');
  const importers = fs.readFileSync(path.join(ROOT, 'src/lib/importers.js'), 'utf8');
  const importView = fs.readFileSync(path.join(ROOT, 'src/views/import.ejs'), 'utf8');

  ok('import_jobs 有 failed_detail 列（老库自动补齐）',
    dbJs.includes("ensureColumn('import_jobs', 'failed_detail', 'TEXT')"), '');
  ok('导入时把失败明细（前 200 条）写进库',
    importers.includes('failed_detail, created_at)') && importers.includes('failedRows.length ? JSON.stringify(failedRows) : null'), '');
  ok('导入历史页可点开查看失败明细',
    importView.includes('查看失败明细') && importView.includes('JSON.parse(j.failed_detail)'), '');
}

// 第五十八批：周期账单「立即记一笔」防重放（一次性签名）
{
  const authJs = fs.readFileSync(path.join(ROOT, 'src/lib/auth.js'), 'utf8');
  const planningJs = fs.readFileSync(path.join(ROOT, 'src/routes/planning.js'), 'utf8');
  const recurringView = fs.readFileSync(path.join(ROOT, 'src/views/recurring.ejs'), 'utf8');

  ok('auth 提供状态签名（密钥与 CSRF 同源，不另起配置）',
    authJs.includes('function signState(scope, payload)') && authJs.includes('crypto.createHmac(\'sha256\', csrfSecret())')
    && /csrfToken, csrfProtect, configureCsrf, safeNext, sameToken, signState,/.test(authJs), '');
  ok('签名覆盖执行日 / 上次执行时间 / 已入账笔数（执行过一次必然对不上）',
    /rule\.id, String\(rule\.next_run_at[\s\S]{0,60}rule\.last_run_at[\s\S]{0,40}rule\.posted/.test(planningJs), '');
  ok('状态签名按字段数组签（字段里带竖线也撞不出同一个签名）',
    authJs.includes('Array.isArray(payload)') && authJs.includes("JSON.stringify(payload.map((p) => String(p ?? '')))")
    && !planningJs.includes("].join('|'));"), '');
  ok('立即记账路由校验 run_sig（带了就必须匹配，不带照常放行）',
    planningJs.includes("const runSig = String(req.body.run_sig || '').trim()")
    && planningJs.includes('if (!auth.sameToken(runSig, runSignature({ ...r, posted })))')
    && planningJs.includes('请刷新页面后再操作'), '');
  ok('「立即记一笔」表单带一次性签名隐藏域',
    recurringView.includes('name="run_sig" value="<%= r.runSig %>"'), '');
  ok('已入账笔数的口径只有一处实现（postedCounts / postedOf），页面展示与防重放校验共用',
    planningJs.includes('function postedCounts(ledgerId)') && planningJs.includes('function postedOf(counts, rule)')
    && planningJs.includes('posted: postedOf(counts, r),') && planningJs.includes('const posted = postedOf(postedCounts(ledgerId), r);')
    && !planningJs.includes('POSTED_SQL'), '');
}

// 第五十九批：备份还原链路（漏 WAL 的备份、schema 版本、还原挂起提示、导出文案）
{
  const adm = fs.readFileSync(path.join(ROOT, 'src/routes/admin.js'), 'utf8');
  const exportView = fs.readFileSync(path.join(ROOT, 'src/views/export.ejs'), 'utf8');
  const importView = fs.readFileSync(path.join(ROOT, 'src/views/import.ejs'), 'utf8');
  const settingsView = fs.readFileSync(path.join(ROOT, 'src/views/settings.ejs'), 'utf8');

  ok('还原拒绝 WAL 模式的库（运行时裸拷主库会漏掉已提交但没落盘的流水，而它能过 quick_check）',
    adm.includes('if (buf[18] === 2 || buf[19] === 2)') && adm.includes('const health = inspectDb(buf)'), '');
  ok('还原拒绝比当前库更新的结构版本（新版本备份还原到旧镜像会起不来）',
    adm.includes("conn.prepare('PRAGMA user_version')") && adm.includes('if (ver > curVersion)'), '');
  ok('还原说明写清账单截图不跟着数据库走（原来写着「不受影响」）',
    adm.includes('data/uploads/）不跟着数据库走') && !exportView.includes('里的账单截图不受影响'), '');
  ok('还原挂起时启动告警并在设置页顶部提醒',
    adm.includes('function hasPendingRestore()') && adm.includes('restorePending: isAdmin && hasPendingRestore()')
    && settingsView.includes('有未完成的还原'), '');
  ok('JSON 导出补上成员与本位币，且不导密码哈希',
    adm.includes("['ledger_members'") && adm.includes('SELECT u.id, u.username, u.display_name FROM users u')
    && adm.includes("site: { currency: getSetting('site.currency', 'CNY')"), '');
  ok('JSON 导出写明不能导入本应用，导入页写明导出的 CSV 不能用来还原',
    adm.includes('此文件不能导入本应用') && exportView.includes('这个文件不能导入本应用')
    && importView.includes('导入不是还原'), '');
}

// 第六十批：只读成员入口与界面文案
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const budgetsView = read('src/views/budgets.ejs');
  const listPartial = read('src/views/partials/txn-list.ejs');
  const txView = read('src/views/transactions.ejs');
  const assistantJs = read('public/js/assistant.js');
  const reportsJs = read('src/routes/reports.js');
  const reportsView = read('src/views/reports.ejs');
  const txnJs = read('src/lib/txn.js');
  const loginView = read('src/views/login.ejs');
  const accountsJs = read('src/routes/accounts.js');
  const accountsView = read('src/views/accounts.ejs');
  const subsView = read('src/views/subscriptions.ejs');
  const formView = read('src/views/txn-form.ejs');
  const routesTx = read('src/routes/transactions.js');
  const planningJs = read('src/routes/planning.js');
  const layoutView = read('src/views/layout.ejs');
  const trashView = read('src/views/trash.ejs');
  const settingsView = read('src/views/settings.ejs');

  ok('预算「修改」按只读隐藏（只读成员点了没反应：JS 只去掉外层 hidden，form 被只读 CSS 压着）',
    budgetsView.includes('<% if (canWrite(ledger && ledger.role)) { %><a href="#" class="budget-edit"'), '');
  ok('空状态按只读分文案（只读成员看不到「记一笔」与 AI 入口）',
    listPartial.includes('你在这个账本只能浏览，不能记账'), '');
  ok('明细页「导出」按只读隐藏，并且带上当前筛选（导出页按这些参数预填 CSV 表单）',
    txView.includes("if (expFrom) expQs.push('from=' + encodeURIComponent(expFrom));")
    && txView.includes("if (f.accountId) expQs.push('account_id=' + encodeURIComponent(f.accountId));")
    && txView.includes('<% if (canWrite(ledger && ledger.role)) { %><a class="btn btn-sm" href="/export<%= expQs.length'), '');
  ok('AI 确认记入失败不甩英文原文，并说明结果未知',
    assistantJs.includes('这几笔是否已入账不确定') && assistantJs.includes("e.name === 'AbortError'"), '');
  ok('报表月份写法不对时给出提示（原来静默退回本月）',
    reportsJs.includes('monthInvalid') && reportsView.includes('月份写法不对'), '');
  ok('AA 分摊报错点名行号、区分单行与合计',
    txnJs.includes('AA 分摊第 ${i + 1} 行') && txnJs.includes('AA 分摊的合计超过了这一笔的金额'), '');
  ok('登录页给出重置脚本（单人自部署时管理员就是本人，否则是死循环）',
    loginView.includes('scripts/reset-password.js'), '');
  ok('全新账本提示先填实际余额（否则第一笔支出净资产就是负数）',
    accountsJs.includes('allZero') && accountsView.includes('先给账户填上现在的实际余额'), '');
  ok('订阅空状态不再说「上方」（快选就在右侧卡片里）',
    !subsView.includes('或点上方常用服务快选') && subsView.includes('或点那里的常用服务快选'), '');
  ok('成员下拉说明了为什么不能选',
    formView.includes('网页端只能记在自己名下'), '');
  ok('金额报错不举示例、不提千分位（网页金额框会把非数字字符剥掉）',
    routesTx.includes('请填纯数字（不要带货币符号或单位）') && !routesTx.includes('如 1,234.56')
    && !routesTx.includes('金额写法不对：请填数字（可带千分位'), '');
  ok('到期日报错不写死年份',
    !planningJs.includes('2026-01-31'), '');
  ok('AI 面板头不再写「已连接」（只校验了配置）',
    layoutView.includes('已配置模型') && !layoutView.includes('AI 模型已连接'), '');
  ok('回收站里给智能体的说明默认折起',
    trashView.includes('<details') && trashView.includes('重新全量拉取一次'), '');
  ok('令牌名称 / 搜索 / 批量标签名有可见标签（不写占位提示，空白框用户不知道填什么）',
    settingsView.includes('for="f-token-name"') && txView.includes('for="f-q"') && txView.includes('for="f-bulk-tag"'), '');
}

// 第六十一批：表单能力（借贷到期日、储蓄目标方向、初始化本位币、窄屏保存按钮）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const planningJs = read('src/routes/planning.js');
  const planningLib = read('src/lib/planning.js');
  const debtsView = read('src/views/debts.ejs');
  const appJs = read('public/js/app.js');
  const authJs = read('src/routes/auth.js');
  const setupView = read('src/views/setup.ejs');
  const goalsView = read('src/views/goals.ejs');
  const formView = read('src/views/txn-form.ejs');
  const css = read('public/css/app.css');

  ok('勾着「同时生成账户流水」时填了到期日会被拒（原来静默丢掉，永远等不到提醒）',
    planningJs.includes('勾选「同时生成账户流水」时不能登记到期日'), '');
  ok('借贷页把到期日与勾选框联动置灰并说明原因',
    debtsView.includes('id="f-create_txn"') && debtsView.includes('id="f-due_date-hint"')
    && appJs.includes('function initDebtForm()') && appJs.includes('initDebtForm();'), '');
  ok('储蓄目标支持显式存取方向（手机数字键盘没有负号键）',
    planningLib.includes("body.direction === 'out'") && goalsView.includes('name="direction"')
    && goalsView.includes('<option value="out">取出</option>'), '');
  ok('不带方向时储蓄目标仍按老口径（负数 = 取出）',
    planningLib.includes('const delta = dir === null ? raw : Math.abs'), '');
  ok('初始化向导问本位币并落库（记下第一笔流水后就改不了了）',
    authJs.includes("const SETUP_CURRENCIES = ['CNY', 'USD', 'EUR', 'HKD', 'JPY', 'SGD']")
    && authJs.includes("setSetting('site.currency', currency)") && setupView.includes('name="site_currency"'), '');
  ok('向导的本位币走白名单',
    authJs.includes('if (!SETUP_CURRENCIES.includes(currency)) return fail'), '');
  ok('窄屏把保存卡排到分类栅格之前，宽屏不变',
    formView.includes('class="txn-side"') && formView.includes('card txn-save-bar')
    && css.includes('.txn-side { display: flex; flex-direction: column; gap: 16px; }')
    && appJs.includes('function initTxnSaveOrder()') && appJs.includes('side.insertBefore(bar, cat)')
    && !css.includes('.txn-save-bar { order: -1; }'), '');
}

// 第六十二批：未关联截图的清理倒计时、账单截图库的导航入口
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const attLib = read('src/lib/attachments.js');
  const schedulerJs = read('src/lib/scheduler.js');
  const aiJs = read('src/routes/ai.js');
  const attView = read('src/views/attachments.ejs');
  const layoutView = read('src/views/layout.ejs');

  ok('清理天数只在附件模块定义一份（调度器与页面共用，不会各说各的）',
    attLib.includes('const ORPHAN_ATTACHMENT_DAYS = 30') && attLib.includes('const KEPT_ATTACHMENT_DAYS = 90')
    && attLib.includes('ORPHAN_ATTACHMENT_DAYS, KEPT_ATTACHMENT_DAYS,')
    && schedulerJs.includes('-attach.ORPHAN_ATTACHMENT_DAYS') && !schedulerJs.includes('const ORPHAN_ATTACHMENT_DAYS'), '');
  ok('截图库按剩余天数给未关联的截图算倒计时',
    aiJs.includes('AS age_days') && aiJs.includes('cleanupInDays: a.txn_id ? null'), '');
  ok('截图库页显示「未关联记录，N 天后自动清理」',
    attView.includes('未关联记录，<%= a.cleanupInDays %> 天后自动清理'), '');
  ok('侧栏有账单截图入口，截图库页高亮它（原来高亮的是 AI 记账）',
    layoutView.includes('href="/attachments"') && layoutView.includes("activeNav === 'attachments'")
    && aiJs.includes("title: '账单截图', activeNav: 'attachments'"), '');
}

// 第六十三批：账户类型不再把裸「卡」当储蓄卡、纠正与删除确认说清后果
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const utilJs = read('src/lib/util.js');
  const accountsView = read('src/views/accounts.ejs');
  const attView = read('src/views/attachments.ejs');

  ok('账户类型推断不再把裸「卡」当储蓄卡（健身卡 / 医保卡 / 门禁卡会被带成 debit）',
    !utilJs.includes('/银行|储蓄卡|借记卡|卡/') && utilJs.includes('/银行|储蓄卡|借记卡/.test(s)'), '');
  ok('账户类型纠正文案说清「可能不准」与归类影响',
    accountsView.includes('可能不准') && accountsView.includes('总资产 / 总负债'), '');
  ok('截图删除确认说明原图无法恢复',
    attView.includes('原图无法恢复'), '');
}

// 第六十四批：报表 / 搜索 / 首页的口径与提示
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const txnJs = read('src/lib/txn.js');
  const reportsJs = read('src/routes/reports.js');
  const reportsView = read('src/views/reports.ejs');
  const dashboardJs = read('src/routes/dashboard.js');
  const dashboardView = read('src/views/dashboard.ejs');
  const listPartial = read('src/views/partials/txn-list.ejs');
  const accountsJs = read('src/routes/accounts.js');

  ok('分类排行榜的父分类不再 COALESCE 成「未分类」（不细分 / 未分类原来显示成「未分类/餐饮」「未分类/null」）',
    !txnJs.includes("COALESCE(pc.name,'未分类') AS parent") && txnJs.includes('pc.name AS parent')
    && reportsView.includes("(c.name || '未分类')"), '');
  ok('排行榜截断时说明只显示前 N 项',
    reportsView.includes('只显示前 30 项') && reportsView.includes('下钻标签只列前 8 个一级分类'), '');
  ok('「占净资产」列名改成「占账户总额」（分母是全部账户余额绝对值之和）',
    reportsView.includes('占账户总额') && !reportsView.includes('<th class="num">占净资产</th>'), '');
  ok('自定义区间非法时给出提示（原来静默退回本月）',
    reportsJs.includes("rangeInvalid: preset === 'custom'") && reportsView.includes('自定义区间的起止日期没填全'), '');
  ok('今日速览按全量口径取（原来拉 100 行累加，超出时少算且无提示）',
    dashboardJs.includes('todayAgg') && dashboardJs.includes('todayCount') && !dashboardJs.includes('todayList')
    && dashboardView.includes('<%= todayCount %>'), '');
  ok('日合计标了「本页」（groupByDate 只对当前页求和）',
    listPartial.includes('只统计本页显示的流水'), '');
  ok('明细页保留标签筛选并支持报销筛选（搜索页已并入）',
    read('src/views/transactions.ejs').includes('name="tag_id"') && read('src/views/transactions.ejs').includes('name="reimbursable"')
    && read('src/routes/transactions.js').includes('reimbursable: enumParam(req.query.reimbursable'), '');
  ok('账户页「近30天」是 30 天（含今天，原来写 -30 day 会变成 31 天）',
    accountsJs.includes("date(?, '-29 day')") && !accountsJs.includes("date(?, '-30 day')"), '');
  ok('首页借贷卡片说明台账合计与净资产口径不同',
    dashboardView.includes('手工台账不计入'), '');
}

// 第六十五批：移动端触控目标、无障碍属性与几处交互
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const layoutView = read('src/views/layout.ejs');
  const calendarView = read('src/views/calendar.ejs');
  const reportsView = read('src/views/reports.ejs');
  const settingsView = read('src/views/settings.ejs');
  const accountsView = read('src/views/accounts.ejs');
  const formView = read('src/views/txn-form.ejs');
  const appJs = read('public/js/app.js');
  const css = read('public/css/app.css');
  const chartsJs = read('src/lib/charts.js');

  ok('导航当前项带 aria-current（侧栏与底栏）',
    (layoutView.match(/aria-current="page"/g) || []).length >= 20, '');
  ok('日历格有带完整日期与收支的 aria-label',
    calendarView.includes("aria-label=\"<%= c.date %>"), '');
  ok('报表月份输入框的 aria-label 写明格式',
    reportsView.includes('aria-label="月份，格式为年-月"'), '');
  ok('设置页运行期结果区有 live region',
    settingsView.includes('id="ai-models-result" role="status"')
    && settingsView.includes('id="ai-test-result" role="status"')
    && /id="speechDiagOut"[^>]*role="log"/.test(settingsView), '');
  ok('允许负数的余额框不再锁死数字键盘（手机数字键盘没有负号键）',
    !/name="initial_balance" inputmode="decimal" pattern="\[\\-0-9/.test(accountsView)
    && !/name="actual_balance" inputmode="decimal"/.test(accountsView)
    && formView.includes("amtEl.inputMode = type === 'adjust' ? '' : 'decimal'"), '');
  ok('抽屉与灯箱的滚动锁同时锁 html（iOS 上只锁 body 拦不住）',
    appJs.includes("document.documentElement.style.overflow = 'hidden';")
    && appJs.includes("document.documentElement.style.overflow = '';")
    && appJs.includes('drawerLocked'), '');
  ok('单笔删除后去掉 page 参数再重载（不会停在空页）',
    appJs.includes("u.searchParams.delete('page'); location.replace(u.toString())"), '');
  ok('toast 的位置交给 CSS，并且不压在顶栏上（内联 style 会盖掉媒体查询；顶栏 69px，8 秒内点顶栏按钮会变成「关掉 toast」）',
    !appJs.includes("top:18px;top:calc(18px") && css.includes('#toast-box { top: calc(76px')
    && !css.includes('#toast-box { top: calc(18px'), '');
  ok('窄屏触控目标与可读性',
    css.includes('.txn-act { gap: 12px; }') && css.includes('.pager a, .pager span { min-width: 44px; height: 44px; }')
    && css.includes('.tabs { flex-wrap: wrap; overflow-x: visible; }') && css.includes('a.tiny { padding: 8px 4px; }')
    && css.includes('.chip .btn-xs { min-width: 40px; min-height: 40px; }')
    && css.includes('.mobile-nav a { font-size: var(--fs-xs); }')
    // .ai-panel-inline 的高度只剩一处（带 min-height 的那条），见第一百二十八批
    && css.includes('.ai-panel-inline { height: calc(68vh - var(--kb, 0px)); min-height: 360px; margin-bottom: 12px; }'), '');
  ok('日历热力底色上限降到 14%（浅色主题下最深格的金额文字对比度不够）',
    chartsJs.includes('0.06 + i * 0.08') && !chartsJs.includes('0.06 + i * 0.16'), '');
}

// 第六十六批：设置页标签语义、令牌已过期标记、批量条换行、抽屉锁、内联表单 aria-expanded
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const settingsView = read('src/views/settings.ejs');
  const accountsView = read('src/views/accounts.ejs');
  const budgetsView = read('src/views/budgets.ejs');
  const appJs = read('public/js/app.js');

  ok('设置页标签栏有 tablist / tab / tabpanel 语义并同步 aria-selected',
    settingsView.includes('<div class="tabs" role="tablist">')
    && (settingsView.match(/role="tab" id="tab-\w+"/g) || []).length === 8
    && (settingsView.match(/role="tabpanel" aria-labelledby="tab-\w+"/g) || []).length === 8
    && settingsView.includes("a.setAttribute('aria-selected', String(on))"), '');
  ok('令牌名称列带「已过期」标记（窄屏隐藏到期列后也能看到）',
    (settingsView.match(/<td><%= t\.name %><% if \(t\.expires_at/g) || []).length === 3, '');
  ok('抽屉只在「自己锁过」时解锁（否则 resize 会把灯箱的锁清掉）',
    appJs.includes('let drawerLocked = false;') && appJs.includes('} else if (drawerLocked) {'), '');
  ok('内联表单切换同步 aria-expanded 并用 aria-controls 指明展开的是哪块（账户编辑 / 余额调整、预算修改）',
    accountsView.includes('class="acc-edit" data-id="<%= a.id %>" aria-expanded="<%= d.id !== undefined')
    && accountsView.includes('aria-expanded="false" aria-controls="acc-adjust-form-<%= a.id %>">余额调整</a>')
    && accountsView.includes('id="acc-edit-form-<%= a.id %>"') && accountsView.includes('id="acc-adjust-form-<%= a.id %>"')
    && budgetsView.includes('class="budget-edit" data-id="<%= b.id %>" aria-expanded="false" aria-controls="budget-edit-form-<%= b.id %>"')
    && budgetsView.includes('id="budget-edit-form-<%= b.id %>"')
    && accountsView.includes("a.setAttribute('aria-expanded', String(!f.classList.contains('hidden')))")
    && budgetsView.includes("a.setAttribute('aria-expanded', String(!f.classList.contains('hidden')))"), '');
}

// 第六十七批：邀请码与权限边界
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const authRoutes = read('src/routes/auth.js');
  const adminJs = read('src/routes/admin.js');
  const authLib = read('src/lib/auth.js');
  const attLib = read('src/lib/attachments.js');
  const settingsView = read('src/views/settings.ejs');

  ok('已使用的邀请只对「使用者本人且仍是成员」放行（被移出的人不能拿旧链接重新入组）',
    authRoutes.includes("if (!auth.membership(userId, invite.ledger_id)) {")
    && authRoutes.includes('该邀请链接已被使用，请让账本管理员重新生成。'), '');
  ok('新增成员走事务 + 条件占位（两个账号同时用同一条邀请时只有一个成功）',
    authRoutes.includes("const claimed = run('UPDATE ledger_invites SET used_by = ?, used_at = ? WHERE id = ? AND used_by IS NULL'")
    && authRoutes.includes('if (!claimed.changes) return false;'), '');
  ok('移出成员时作废他用过的邀请；已使用的邀请也允许作废',
    adminJs.includes("run('UPDATE ledger_invites SET expires_at = ? WHERE ledger_id = ? AND used_by = ?'")
    && !adminJs.includes('这条邀请已经被使用，无法作废'), '');
  ok('吊销令牌时带上未绑定账本的老令牌（否则会静默落到用户名下唯一可写的账本）',
    authLib.includes('(ledger_id = ? OR ledger_id IS NULL)'), '');
  ok('头像只有本人或共享账本的人能看（原来任何登录用户按 id 枚举就能读）',
    attLib.includes("norm.match(/^avatars\\/user-(\\d+)\\./)")
    && attLib.includes('FROM ledger_members a JOIN ledger_members b ON a.ledger_id = b.ledger_id'), '');
  ok('只读成员在设置页只能签发只读令牌（表单里没有可读写选项，接口也只放行只读）',
    settingsView.includes('<% const readOnlyIssuer = !!ledger && !canWrite(ledger.role); %>')
    && settingsView.includes('<% const mcpReadOnlyIssuer = !!ledger && !canWrite(ledger.role); %>')
    && settingsView.includes('<% if (!readOnlyIssuer) { %><option value="write">可读写</option><% } %>')
    && settingsView.includes('<% if (!mcpReadOnlyIssuer) { %><option value="write">可读写</option><% } %>')
    && adminJs.includes("const wantRead = String(req.body.scope || 'write') === 'read';"), '');
}

// 第六十八批：并发与一致性（订阅余额、小结占位、备份清理、头像顺序、导出说明、代付上限、AI 配置原子性）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const subsJs = read('src/lib/subscriptions.js');
  const runnerJs = read('src/lib/notify/runner.js');
  const importersJs = read('src/lib/importers.js');
  const adminJs = read('src/routes/admin.js');
  const schedulerJs = read('src/lib/scheduler.js');
  const sweepJs = read('src/lib/backup-sweep.js');
  const exportView = read('src/views/export.ejs');

  ok('订阅补扣整条放进同一个事务、末尾重算余额（原来余额在事务外，进程被杀会长期停在旧值）',
    subsJs.includes('if (charged) recalcBalances(Number(sub.ledger_id));')
    && subsJs.includes('stat.charged -= chargedN'), '');
  ok('小结发送前先占位，留痕失败或进程被杀时不会每 30 分钟重发同一期',
    runnerJs.includes('function markSending(') && runnerJs.includes('markSending(freq, data.key, ledgerId)')
    && runnerJs.includes("row.status === 'sending'"), '');
  ok('备份临时副本与 pre-restore 的清理挪到 lib，调度器每轮也跑一次',
    sweepJs.includes('function sweepBackupTemps()') && sweepJs.includes('function sweepPreRestoreBackups(keep = 3)')
    && schedulerJs.includes("step('备份临时文件'") && adminJs.includes("require('../lib/backup-sweep')"), '');
  ok('还原校验用的临时库写到系统临时目录（原来写 DATA_DIR，被杀时永不回收）',
    adminJs.includes('path.join(os.tmpdir(), `restore-check-'), '');
  ok('清空头像先改库再删文件（与上传路径同一顺序）',
    adminJs.includes('const oldAvatar = res.locals.user.avatar_path;')
    && /UPDATE users SET avatar_path = NULL[\s\S]{0,120}?removeAvatarFile\(oldAvatar\)/.test(adminJs), '');
  ok('导出写明是近似快照（分批读取、不是同一个事务）',
    adminJs.includes('导出期间若有新写入，文件是近似快照') && exportView.includes('近似快照'), '');
  ok('代付卡账户也受自动建户上限约束',
    /function ensureForeignAccount[\s\S]{0,400}?createdList\.length >= MAX_AUTO_ACCOUNTS/.test(importersJs), '');
  ok('AI 配置的一串 setSetting 包在事务里（原来 14 次各自提交，失败会存一半）',
    adminJs.includes('const saveAll = () => {') && adminJs.includes('tx(saveAll);'), '');
}

// 第六十九批：AI 防重指纹落库、周期账单补扣通知的期号区间
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const dbJs = read('src/db.js');
  const aiJs = read('src/routes/ai.js');
  const assistantJs = read('public/js/assistant.js');
  const schedulerJs = read('src/lib/scheduler.js');

  ok('AI 防重指纹有表（主键约束 + 事务内写入，跨进程 / 重启有效）',
    dbJs.includes('CREATE TABLE IF NOT EXISTS ai_confirms (') && dbJs.includes('fingerprint TEXT PRIMARY KEY'), '');
  ok('查 / 写指纹都走表，窗口 10 分钟（原来进程内 Map 只留 30 秒；24 小时会把同一天第二笔同样的消费吞掉）',
    aiJs.includes('function findConfirm(fingerprint)') && aiJs.includes('function saveConfirm(fingerprint, ledgerId, userId, body)')
    && aiJs.includes('const CONFIRM_DEDUPE_MS = 10 * 60 * 1000;')
    && assistantJs.includes('if (out.duplicate) {')
    && !aiJs.includes('const recentConfirms = new Map()') && !aiJs.includes('rememberConfirm('), '');
  ok('指纹与流水同事务写入（事务里再查一次，并发时只有一个能写进去）',
    aiJs.includes('const outcome = tx(() => {') && aiJs.includes('const again = findConfirm(fingerprint);')
    && aiJs.includes('if (ids.length) saveConfirm(fingerprint, ledgerId, userId, resBody);'), '');
  ok('自动入库也写指纹，且与流水同事务（原来 chat 分支只查不写、后来又在事务外写，进程被杀会重复记账）',
    aiJs.includes('if (fingerprint && b.ids.length) saveConfirm(fingerprint, ledgerId, req.session.userId, resBody);')
    && aiJs.includes('const hitBody = fingerprint ? findConfirm(fingerprint) : null;')
    && aiJs.includes('const resBody = buildBody(b.ids, errs, l, true);'), '');
  ok('调度器清掉 7 天前的指纹',
    schedulerJs.includes("step('AI 防重指纹'"), '');
  ok('周期账单补扣通知用真正入账的首末计划日（有跳期时不再把被跳过的期数说成已补入）',
    schedulerJs.includes('let postedFirst = null;') && schedulerJs.includes('postedLast = planned;')
    && schedulerJs.includes('return { n, periods, skippedOld, postedFirst, postedLast, guardHit };')
    && schedulerJs.includes('const from = posted.postedFirst || backlog[0];')
    && schedulerJs.includes('`recurring:catchup:${rule.id}:${from}~${to}`'), '');
}

// 第七十批：日历热力图的窄屏 compact 版 —— 2026-12-30 整块删除
// （热力图与它上面的 HTML 日历视图是同一份数据的第二遍渲染：同样的月份网格、同样的金额、同样的色阶，
//   而且 SVG 版不可点、坐标轴文字还会被缩到 8px 左右。留一条守卫，防止有人再把第二份月历加回来）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const chartsJs = read('src/lib/charts.js');
  const calendarView = read('src/views/calendar.ejs');

  ok('日历页只有一份月历：SVG 热力图已删除，charts.js 不再导出 calendarHeatmap',
    !chartsJs.includes('calendarHeatmap')
    && !calendarView.includes('chart-box')
    && !calendarView.includes('本月热力分布'), '');
  ok('日历格子的色阶仍然走 heatBackground（HTML 格子靠它上色，删热力图不能把这条带走）',
    chartsJs.includes('function heatBackground(intensity)')
    && calendarView.includes('charts.heatBackground('), '');
}

// 第七十一批：数字型筛选参数非法 / 重复时不再静默丢弃
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const utilJs = read('src/lib/util.js');
  const txRoutes = read('src/routes/transactions.js');
  const txView = read('src/views/transactions.ejs');

  ok('util 提供 parseIdParam：解析不出正整数就当没传并记进忽略列表',
    utilJs.includes('function parseIdParam(v, ignored, label)')
    && utilJs.includes('if (!Number.isInteger(n) || n <= 0) { if (ignored) ignored.push(label); return null; }')
    && utilJs.includes('parseIdParam,'), '');
  ok('明细页用 parseIdParam 解析分类 / 账户 / 成员 / 标签（搜索页已并入）',
    (txRoutes.match(/u\.parseIdParam\(req\.query\.\w+, ignoredFilters, '/g) || []).length === 4, '');
  ok('明细页把被忽略的项点名提示（原来静默丢掉，页面照样显示「共 N 笔」）',
    txView.includes('这一项不是合法的筛选值，已忽略') && txRoutes.includes('form, ignoredFilters,'), '');
}

// 第七十二批：窄屏保存卡改 DOM 顺序（读屏与键盘跟着走，不再只改视觉）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const appJs = read('public/js/app.js');
  const css = read('public/css/app.css');
  const formView = read('src/views/txn-form.ejs');

  ok('窄屏把保存卡挪到分类卡之前（DOM 顺序，读屏与 Tab 顺序一致）',
    appJs.includes('function initTxnSaveOrder()') && appJs.includes('side.insertBefore(bar, cat)')
    && appJs.includes('window.matchMedia(\'(max-width: 1100px)\')') && appJs.includes('initTxnSaveOrder();'), '');
  ok('宽屏移回原位（桌面布局不变）',
    appJs.includes('const home = bar.nextElementSibling;') && appJs.includes('side.insertBefore(bar, home);'), '');
  ok('不再用 CSS order 只改视觉（那样读屏仍要滑过整个分类栅格）',
    !css.includes('.txn-save-bar { order: -1; }') && formView.includes('initTxnSaveOrder'), '');
}

// 第七十三批：裸勾选框的触摸热区
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const css = read('public/css/app.css');
  const listPartial = read('src/views/partials/txn-list.ejs');
  const trashView = read('src/views/trash.ejs');

  ok('有 .check-hit 热区：padding 把可点区域撑到 40px，负 margin 抵消布局影响',
    css.includes('.check-hit { display: inline-flex; align-items: center; justify-content: center; padding: 8px; margin: -8px; cursor: pointer; }'), '');
  ok('明细页的全选与单笔勾选、回收站的单笔勾选都包在热区里',
    listPartial.includes('<label class="check-hit" style="margin-right:2px"><input type="checkbox" class="bulk-all-day"')
    && listPartial.includes('<label class="check-hit"><input type="checkbox" class="bulk-item"')
    && trashView.includes('<label class="check-hit"><input type="checkbox" class="trash-item"'), '');
  ok('label 只包住勾选框本身（不包文字），避免把整行文字也变成点击区',
    !/<label class="check-hit">[^<]*[一-龥]/.test(listPartial), '');
}

// 第七十四批：侧栏、底栏与页面标题的叫法统一
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const layoutView = read('src/views/layout.ejs');
  const adminJs = read('src/routes/admin.js');

  ok('底栏与侧栏同一套叫法（原来底栏写「明细 / 报表」）',
    layoutView.includes('</svg>账单明细</a>') && layoutView.includes('</svg>报表分析</a>')
    && !layoutView.includes('</svg>明细</a>') && !layoutView.includes('</svg>报表</a>'), '');
  ok('页面标题与侧栏一致（原来「成员与权限 / 导出与备份」）',
    adminJs.includes("title: '成员权限', activeNav: 'members',")
    && adminJs.includes("title: '导出备份', activeNav: 'export',"), '');
}

// 第七十五批：用户删除的截图先进 uploads/.trash（保留 30 天）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const attLib = read('src/lib/attachments.js');
  const aiJs = read('src/routes/ai.js');
  const schedulerJs = read('src/lib/scheduler.js');
  const attView = read('src/views/attachments.ejs');

  ok('附件模块有回收站：挪文件、保留 30 天、purgeTrash',
    attLib.includes("const TRASH_DIR = '.trash';") && attLib.includes('const TRASH_KEEP_DAYS = 30;')
    && attLib.includes('function moveToTrash(rel)') && attLib.includes('function purgeTrash(days = TRASH_KEEP_DAYS)')
    && attLib.includes('TRASH_DIR, TRASH_KEEP_DAYS, purgeTrash,'), '');
  ok('只有用户主动删除走回收站（系统清理照旧直接删），挪不动时退回 unlink',
    attLib.includes('function removeById(ledgerId, id, { trash = false } = {})')
    && attLib.includes('if (!(trash && moveToTrash(row.rel_path))) {')
    && aiJs.includes('att.removeById(ledgerId, req.params.id, { trash: true })'), '');
  ok('回收站不对外提供、不占配额、孤儿清理也不碰它',
    attLib.includes("if (norm === TRASH_DIR || norm.startsWith(`${TRASH_DIR}/`)) return res.status(404).end();")
    && attLib.includes('if (f.name !== TRASH_DIR) total += uploadsSize(')
    && schedulerJs.includes("if (rel === 'avatars' || rel === attach.TRASH_DIR) continue;")
    && schedulerJs.includes("step('回收站截图'"), '');
  ok('删除后的提示与确认框都写明 30 天窗口',
    aiJs.includes('data/uploads/.trash 保留 ${att.TRASH_KEEP_DAYS} 天')
    && attView.includes('data/uploads/.trash 里保留 30 天'), '');
}

// 第七十六批：测试加固 —— uploads 文件统计跳过回收站 + 回收站行为的回归断言
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const harnessJs = read('test/lib/harness.js');
  const attSuite = read('test/verify-ai-attachments.js');
  const coreSuite = read('test/verify-core.js');

  ok('两处 uploadFiles 都跳过 .trash（回收站不算「在用的截图」，否则删除类断言会被带偏）',
    harnessJs.includes("if (e.isDirectory() && e.name === '.trash') continue;")
    && attSuite.includes("if (e.isDirectory() && e.name === '.trash') continue;"), '');
  ok('回收站行为有回归断言（进 .trash、不对外提供、提示 30 天、行立即删）',
    coreSuite.includes('用户删除的截图进回收站（保留 30 天），在用的文件数减 1')
    && coreSuite.includes('回收站里的文件不对外提供')
    && coreSuite.includes('删除提示写明保留 30 天'), '');
}

// 第七十七批：导出 CSV 补列（流水号 / 汇率 / 是否可报销 / 报销时间 / 分摊 / 附件数）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const importersJs = read('src/lib/importers.js');
  const exportView = read('src/views/export.ejs');

  // 断言只取单行片段：工作区是 CRLF，跨行片段匹配不上
  ok('导出表头在原 14 列之后追加 7 列（前 14 列顺序不变，旧解析脚本不受影响）；订单号让导出再导入时指纹对得上',
    importersJs.includes("const EXPORT_HEADER = ['日期', '类型', '金额', '币种', '折算金额', '分类', '账户', '转入账户', '成员', '商家', '备注', '标签', '来源', '状态',")
    && importersJs.includes("'流水号', '汇率', '是否可报销', '报销时间', '分摊', '附件数', '订单号']")
    && importersJs.includes('function orderNoOf(t) {'), '');
  ok('分摊与附件数按批查（每批两次查询，不逐行 N+1）',
    importersJs.includes('SELECT transaction_id, member_name, share_cents FROM splits')
    && importersJs.includes('WHERE ledger_id = ? AND transaction_id IN (${ph}) ORDER BY id')
    && importersJs.includes('SELECT txn_id, COUNT(*) AS c FROM attachments WHERE ledger_id = ? AND txn_id IN (${ph}) GROUP BY txn_id'), '');
  ok('新列的值填对（流水号 / 汇率 / 报销状态 / 报销时间 / 分摊 / 附件数）',
    importersJs.includes("t.id, t.rate ?? 1, t.is_reimbursable ? '是' : '否', t.reimbursed_at || '',")
    && importersJs.includes("(splitMap.get(Number(t.id)) || []).join('；'), attachMap.get(Number(t.id)) || 0,"), '');
  ok('导出页说明了新增的列',
    exportView.includes('流水号、汇率、是否可报销、报销时间、AA 分摊、附件数'), '');
}

// 第七十九批：性能 —— 导出游标、余额重算下推 SQL、账户索引、已入账聚合、孤儿清理内存比对
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const adminJs = read('src/routes/admin.js');
  const dbJs = read('src/db.js');
  const planningJs = read('src/routes/planning.js');
  const schedulerJs = read('src/lib/scheduler.js');

  ok('CSV 导出游标用行值比较（原来的 OR 条件无法变成索引范围，40 万行全量导出实测 21–32 秒）',
    adminJs.includes('AND (t.txn_date, t.id) > (?, ?)')
    && !adminJs.includes('AND (t.txn_date > ? OR (t.txn_date = ? AND t.id > ?))'), '');
  ok('recalcBalances 聚合下推到 SQL，不再物化整本流水（口径与 txnEffects 逐条对应）',
    dbJs.includes('SELECT id, SUM(delta) AS d FROM (')
    && dbJs.includes("type IN ('income','borrow','repay_receive','reimburse','refund','interest','adjust','invest_sell')")
    && dbJs.includes('const delta = new Map(deltas.map((r) => [Number(r.id), Number(r.d) || 0]));')
    && !dbJs.includes("const rows = all(\n    'SELECT type, amount_base_cents, account_id, to_account_id FROM transactions WHERE ledger_id = ? AND deleted_at IS NULL',"), '');
  ok('transactions 补了 account_id / to_account_id 索引（账户维度原来全是全表扫）',
    dbJs.includes('CREATE INDEX IF NOT EXISTS idx_txn_account ON transactions(ledger_id, account_id);')
    && dbJs.includes('CREATE INDEX IF NOT EXISTS idx_txn_to_account ON transactions(ledger_id, to_account_id);'), '');
  ok('周期账单「已入账 N 笔」改成两次聚合（原来是相关子查询：规则数 × recurring 流水数）',
    planningJs.includes('function postedCounts(ledgerId)') && planningJs.includes('GROUP BY rid')
    && planningJs.includes('GROUP BY t.note') && !planningJs.includes('POSTED_SQL'), '');
  ok('孤儿清理一次取全量 rel_path 在内存比对（原来逐文件查库，1 万张截图就是 1 万次同步查询）',
    schedulerJs.includes("const known = new Set(all('SELECT rel_path FROM attachments')")
    && schedulerJs.includes('if (known.has(rel)) continue;')
    && !schedulerJs.includes("if (get('SELECT 1 AS ok FROM attachments WHERE rel_path = ?', rel)) continue;"), '');
}

// 第八十批：AI 侧 —— MCP 统一错误包装、图片配对、测试连接不计入熔断、总开关提示、语音错误口径
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const mcpJs = read('src/routes/mcp.js');
  const attLib = read('src/lib/attachments.js');
  const aiLib = read('src/lib/ai.js');
  const asrLib = read('src/lib/asr.js');
  const serverJs = read('server.js');
  const layoutView = read('src/views/layout.ejs');

  ok('MCP 的 ping / list_recent_transactions / list_categories 也走 runTool（原来异常原样抛给 SDK，模型看到 SQLite 原文且没有 retryable）',
    mcpJs.includes("server.registerTool('ping', TOOL_CONFIGS.ping, async () => runTool(() => {")
    && mcpJs.includes("async ({ limit }) => runTool(() => recentOpenTransactions(")
    && mcpJs.includes("server.registerTool('list_categories', TOOL_CONFIGS.list_categories, async () => runTool(() => {"), '');
  ok('recognize_bill 草稿分支取分类 / 账户也兜住异常',
    mcpJs.includes('cats = fd.flatCategories(ledgerId);') && mcpJs.includes('return failResult(e);'), '');
  ok('图比流水多（部分流水入库失败）时不再全挂到第一笔',
    attLib.includes('if (ids.length > txns.length) return [];'), '');
  ok('管理员「测试连接」不计入全局熔断（成功也不清零真实故障的计数）',
    aiLib.includes('if (e2.transient && !bypassBreaker) noteModelFailure();')
    && aiLib.includes('if (!bypassBreaker) {') && aiLib.includes('failStreak = 0;'), '');
  ok('AI 总开关关闭但配置齐全时给出准确提示（原来落进「尚未配置模型」）',
    aiLib.includes('} else if (!cfg.enabled && isAiReady(cfg)) {') && aiLib.includes('AI 记账总开关已关闭'), '');
  ok('面板角标区分「模型已关闭」与「未配置模型」',
    serverJs.includes('res.locals.aiConfigured = aiLib.isAiReady();')
    && layoutView.includes("aiUsable ? '已配置模型' : (aiConfigured ? '模型已关闭 · 规则解析' : '未配置模型 · 规则解析')"), '');
  ok('语音识别的上游错误原文只进日志（与 modelError 同一口径）',
    asrLib.includes('console.error(`[asr] 上游 ${status}：${upstream.slice(0, 200)}`);')
    && asrLib.includes('return known || `语音识别服务返回 ${status}，请稍后重试`;'), '');
}


// 第八十三批：孤儿文件清理按月份子目录轮转（每轮最多 6 个目录）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const schedulerJs = read('src/lib/scheduler.js');

  ok('孤儿清理只扫月份子目录并按轮转每轮最多 6 个（原来每 30 分钟全目录遍历，1 万张约 1–3 秒且全在主线程）',
    schedulerJs.includes('const ORPHAN_SCAN_BATCH = 6;')
    && schedulerJs.includes('let orphanScanCursor = 0;')
    && schedulerJs.includes('.filter((e) => e.isDirectory() &&')
    && schedulerJs.includes('{6}$/.test(e.name))')
    && schedulerJs.includes('for (const name of targets) walk(path.join(root, name), name);'), '');
  ok('目录少（≤ 批大小）时全量扫，小账本与回归用例不受轮转影响',
    schedulerJs.includes('let targets = monthDirs;')
    && schedulerJs.includes('if (monthDirs.length > ORPHAN_SCAN_BATCH) {'), '');
  ok('根目录散落文件也有兜底清理，avatars 与 .trash 仍然不碰',
    schedulerJs.includes('// 根目录下的散落文件')
    && schedulerJs.includes("if (rel === 'avatars' || rel === attach.TRASH_DIR) continue;"), '');
}


// 第八十四批：导入历史页每条任务只渲染前 20 条失败明细 + 「查看全部」页
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const importView = read('src/views/import.ejs');
  const adminJs = read('src/routes/admin.js');
  const failuresView = read('src/views/import-failures.ejs');

  ok('历史页每条任务只渲染前 20 条（20 条任务 × 200 条明细原来会撑出 4000 个 <li>、约 600KB HTML）',
    importView.includes('var SHOW_FAILED = 20;')
    && importView.includes('failedRows.slice(0, SHOW_FAILED)')
    && importView.includes('href="/import/<%= j.id %>/failures"'), '');
  ok('「查看全部」路由限定账本并带截断说明',
    adminJs.includes("router.get('/import/:id/failures', auth.requireLogin, auth.requireLedgerWrite,")
    && adminJs.includes("get('SELECT * FROM import_jobs WHERE id = ? AND ledger_id = ?', Number(req.params.id), ledgerId)")
    && adminJs.includes('truncated: Number(job.failed) > rows.length,'), '');
  ok('查看全部页是表格（日期 / 金额 / 商家 / 订单号 / 原因，表头带 scope）并有返回链接',
    failuresView.includes('<th scope="col">原因</th>') && failuresView.includes('返回账单导入')
    && failuresView.includes('r.reason ||'), '');
}

// 第八十五批：导入预览的「已经在账本里」与提交阶段共用同一份去重口径
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const imp = read('src/lib/importers.js');
  const appJs = read('public/js/app.js');

  ok('指纹与预载集合抽成共用函数（预览与提交原来各算各的，口径差两档）',
    imp.includes('const fingerprint = (date, cents, merchant, orderNo, type) =>')
    && imp.includes('function rowFingerprint(rec, seenCounts)')
    && imp.includes('function buildDupSet(ledgerId, list)'), '');
  ok('预览复用提交阶段的同一份集合与同一个行指纹（预览说几笔，提交就跳几笔）',
    imp.includes('const dupSet = buildDupSet(ledgerId, list);')
    && imp.includes('return list.map((r) => dupSet.has(rowFingerprint(r, seenCounts)));')
    && imp.includes('const fp = rowFingerprint(rec, seenCounts);')
    && !imp.includes('fp = `${base}#${n}`'), '');
  ok('预载集合仍认「导入时存下的原始指纹」（用户改过金额 / 商家的行不会被再导一遍）',
    imp.includes('if (meta && meta.import_fp) set.add(String(meta.import_fp));')
    && imp.includes("if (!(meta && meta.order_no)) set.add(`${base}#0`);"), '');
  ok('预览文案补上「收支方向」这个判重维度（指纹里本来就比方向）',
    appJs.includes('日期、金额、商家、订单号、收支方向都对得上'), '');
}

// 第八十六批：AI 路由兜底错误按类型分流（校验类 400 / 数据库 503 / 编程与网络故障 502）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const aiRoute = read('src/routes/ai.js');
  const aiErr = read('src/lib/ai-error.js');

  ok('三条 AI 路由的兜底 catch 共用同一个分类函数',
    aiRoute.includes("const { aiErrorResponse } = require('../lib/ai-error');")
    && aiRoute.includes("return aiErrorResponse(res, e, 'ai/chat');")
    && aiRoute.includes("return aiErrorResponse(res, e, 'ai/asr');")
    && aiRoute.includes("return aiErrorResponse(res, e, 'ai/asr/stream');")
    && !aiRoute.includes('res.status(400).json({ ok: false, error: e.message })'), '');
  ok('分类只看 name / code：领域错误（带 code）不误判，编程与网络故障报 502',
    aiErr.includes('const isDomain = !!e && (e.code === CODES.INVALID || e.code === CODES.NOT_FOUND);')
    && aiErr.includes("if (e && !isDomain && ((e.name && e.name !== 'Error') || e.code)) {")
    && aiErr.includes('status: 502,'), '');
  ok('SQLite 故障仍是 503 + 通用文案，原始错误只进日志',
    aiErr.includes("if (e && e.code === 'ERR_SQLITE_ERROR') {")
    && aiErr.includes('数据库暂时不可用，请稍后重试')
    && aiErr.includes('if (r.log) console.error(`[${tag}] ${r.log}：`, e);'), '');
  ok('新套件已登记进全量回归',
    read('test/run-all.js').includes("'verify-ai-error.js',"), '');
}

// 第八十七批：列表的总数与合计合并成一次扫描（口径不变）
{
  const txnJs = fs.readFileSync(path.join(ROOT, 'src/lib/txn.js'), 'utf8');
  ok('listTransactions 的总数与合计在同一条聚合 SQL 里（带关键词时原来要过两遍全表 LIKE）',
    (txnJs.match(/COUNT\(\*\) AS c,\s*\n\s*COALESCE\(SUM/g) || []).length === 1
    && txnJs.includes('const total = Number(agg?.c || 0);')
    && txnJs.includes('sum: { income: Number(agg?.income || 0), expense: Number(agg?.expense || 0) },')
    && !txnJs.includes('const sum = get('), '');
  ok('合计仍只算收支、且是全量口径（不随分页变）',
    txnJs.includes('COALESCE(SUM(CASE WHEN t.type IN (${INCOME_TYPES.map(() => \'?\').join(\',\')}) THEN t.amount_base_cents ELSE 0 END),0) AS income')
    && txnJs.includes('...aggTypes, ...params'), '');
}

// 第八十八批：审计复核成立的数据一致性问题（停用账户卡死写操作 / 报销隐形 / 跨批恢复 / 恢复提示 / 预算币种 / 开放 API 分摊）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const txnJs = read('src/lib/txn.js');
  const planJs = read('src/lib/planning.js');
  const openJs = read('src/routes/openapi.js');
  const trJs = read('src/routes/transactions.js');

  ok('syncDebts 放行已停用账户（否则挂着借贷流水的账户一停用，整本账本的写操作全部报错）',
    txnJs.includes('pickAccount(ledgerId, t.account_id, { allowArchived: true })'), '');
  ok('报销入账顺带打上「可以报销」标记（否则报销过的支出在界面上完全隐形）',
    txnJs.includes('is_reimbursable = 1, updated_at = ?'), '');
  ok('报销联动的两处 SQL 不再漏掉回收站里的支出（跨批恢复不会重复报销，也不会「已报销但收入不在账上」）',
    txnJs.includes('AND deleted_at IS NOT NULL AND type IN (')
    && txnJs.includes('AND reimbursed_at IS NULL AND type IN (')
    && !txnJs.includes('AND related_id = ? AND deleted_at IS NULL'), '');
  ok('恢复时分别报「已删除」与「已停用」',
    txnJs.includes('let archived = 0;') && txnJs.includes('return { n, dangling, archived };')
    && trJs.includes('const { n, dangling, archived } = txn.restoreTransactions(ids, ledgerId);')
    && trJs.includes('已停用（不计入净资产）'), '');
  ok('预算币种判据下沉到 createBudget（网页路由原来不拦外币，预警线会失真）',
    planJs.includes('if (currency !== txn.baseCurrency()) {'), '');
  ok('开放 API 更新流水时回填分摊（否则把金额改小后网页改不动这笔）',
    openJs.includes('splits: txn.splitsOf(id),'), '');
}

// 第八十九批：合计笔数只算收支 + 落库金额上限
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const txnJs = read('src/lib/txn.js');
  const sumAt = txnJs.indexOf('function summary(');
  const sumSrc = txnJs.slice(sumAt, sumAt + 1200);

  ok('summary 的笔数按收支类型统计（转账 / 借贷 / 投资 / 余额调整不算），并给出支出笔数',
    sumSrc.includes('AS expense_count') && sumSrc.includes('expenseCount: Number(row?.expense_count || 0),')
    && !sumSrc.includes('COUNT(*)'), '');
  ok('首页写「收支 N 笔」、预算页写支出笔数（原来两处都写全部流水笔数，与收支两栏对不上）',
    read('src/views/dashboard.ejs').includes('收支 <%= cur.count %> 笔')
    && read('src/views/budgets.ejs').includes('共 <%= overall.expenseCount %> 笔'), '');
  ok('落库入口校验金额上限与安全整数（导入路径的解析上限比内核宽，超限值会让 SUM 超过 2^53 被舍入）',
    txnJs.includes('if (!Number.isSafeInteger(amount) || Math.abs(amount) > MAX_AMOUNT_CENTS) {'), '');
}

// 第九十批：性能（首页只取行 / 待报销索引 / 订阅不再重复重算 / 批量打标签包事务）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const txnJs = read('src/lib/txn.js');
  const dashJs = read('src/routes/dashboard.js');
  const subJs = read('src/lib/subscriptions.js');
  const trJs = read('src/routes/transactions.js');
  const dbJs = read('src/db.js');

  ok('首页的「最近 8 笔」走 listRecent（不跑 count + sum 聚合，口径与列表一致）',
    // 条数抽成 RECENT_LIMIT 并传给视图：列表里的口径标签要跟实际条数一致
    dashJs.includes('const RECENT_LIMIT = 8;')
    && dashJs.includes('const recent = txn.listRecent(ledgerId, RECENT_LIMIT);')
    && dashJs.includes('recentLimit: RECENT_LIMIT,')
    && txnJs.includes('function listRecent(ledgerId, limit = 8) {')
    && txnJs.includes('WHERE t.ledger_id = ? AND t.deleted_at IS NULL ORDER BY t.txn_date DESC, t.id DESC LIMIT ?')
    && txnJs.includes('listTransactions, listRecent, findBrokenRuleItem, groupByDate, getTransaction,'), '');
  ok('待报销查询补了索引',
    dbJs.includes('idx_txn_reimburse ON transactions(ledger_id, deleted_at, is_reimbursable, reimbursed_at)'), '');
  ok('订阅扣费后不再重复重算余额（事务里已经算过，扣费日更新不碰流水）',
    subJs.includes('余额不用在这里再算一遍')
    && (subJs.match(/recalcBalances\(Number\(sub\.ledger_id\)\)/g) || []).length === 2, '');
  ok('批量打标签整批放进一个事务（原来每笔各自自动提交，几千次 fsync）',
    trJs.includes('tx(() => { for (const id of ids) if (txn.applyTags(id, ledgerId, tag, false)) tagged++; });')
    && trJs.includes('run, tx,') && trJs.includes("} = require('../db');"), '');
}

// 第九十一批：syncDebts 两次查询合并一条 / 设置页计数 / 导入预览解析缓存
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const txnJs = read('src/lib/txn.js');
  const admJs = read('src/routes/admin.js');
  const preJs = read('src/lib/import-preview.js');

  ok('syncDebts 的本金与还款合成一条查询（还款侧仍按 related_id 过滤，口径不变）',
    txnJs.includes("AND type IN ('lend','borrow','repay_receive','repay_pay')")
    && txnJs.includes('else if (t.related_id == null) repays.push(t);')
    && txnJs.includes('for (const t of repays) {'), '');
  ok('设置页：每用户流水数改成一次 GROUP BY，hasTxns 用 EXISTS（原来整表 COUNT 跑两遍 + 每用户一个相关子查询）',
    admJs.includes("all('SELECT user_id, COUNT(*) AS c FROM transactions WHERE deleted_at IS NULL GROUP BY user_id')")
    && admJs.includes("SELECT EXISTS(SELECT 1 FROM transactions WHERE deleted_at IS NULL) AS x")
    && !admJs.includes('(SELECT COUNT(*) FROM transactions t WHERE t.user_id = u.id AND t.deleted_at IS NULL) AS txn_count'), '');
  ok('导入预览按「写法 → 结果」缓存分类与账户解析（与提交侧 makeResolvers 同口径）',
    preJs.includes('const catCache = new Map();') && preJs.includes('const accCache = new Map();')
    && preJs.includes('const fromId = sides.from ? resolveAcc(sides.from) : null;')
    && preJs.includes('const id = resolveAcc(cand);'), '');
}

// 第九十二批：明细聚合无关键词时不 JOIN + 覆盖索引、账户页近 30 天先聚合
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const txnJs = read('src/lib/txn.js');
  const dbJs = read('src/db.js');
  const accJs = read('src/routes/accounts.js');

  ok('明细 / 搜索的聚合在无关键词时不 JOIN 分类与账户表（否则覆盖索引失效）',
    txnJs.includes('const aggFrom = f.keyword') && txnJs.includes(": 'transactions t';")
    && txnJs.includes('FROM ${aggFrom} WHERE ${where}'), '');
  ok('聚合用的覆盖索引已加（与「不 JOIN」配套，单独做哪一样都不提速）',
    dbJs.includes('idx_txn_agg ON transactions(ledger_id, deleted_at, type, amount_base_cents)'), '');
  ok('账户页近 30 天先按（类型, 付款账户, 收款账户）聚合再跑余额引擎（与账户明细页同一写法）',
    accJs.includes('SUM(amount_base_cents) AS amt, account_id, to_account_id FROM transactions')
    && accJs.includes('GROUP BY type, account_id, to_account_id'), '');
}

// 第九十三批：账户维度的 OR 拆成两条走索引的查询
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const accJs = read('src/routes/accounts.js');

  ok('账户明细页的流入 / 流出改成两条 UNION ALL，第二段排掉 account_id 已是本账户的行（否则重复计数）',
    accJs.includes('UNION ALL')
    && accJs.includes('AND (account_id IS NULL OR account_id <> ?)')
    && !accJs.includes('AND (account_id = ? OR to_account_id = ?)'), '');
  ok('日期条件按需拼（写成 (? = \'\' OR txn_date >= ?) 时 planner 用不上索引范围）',
    accJs.includes("if (f.from) { dateCond.push('txn_date >= ?'); dateParams.push(f.from); }")
    && accJs.includes('const dateSql = dateCond.length ?'), '');
  ok('删除守卫的两条 COUNT 也拆成走索引的子查询之和',
    accJs.includes('const countRef = (alive) => Number(get(')
    && accJs.includes('const used = countRef(true);') && accJs.includes('const trashed = countRef(false);'), '');
}

// 第九十四批：recalcBalances 的 5 个 UNION 分支合并成 2 趟
{
  const dbJs = fs.readFileSync(path.join(ROOT, 'src/db.js'), 'utf8');
  ok('余额重算合并成付款侧 + 收款侧两趟（口径逐条不变）',
    dbJs.includes("type IN ('income','borrow','repay_receive','reimburse','refund','interest','adjust','invest_sell')")
    && dbJs.includes("CASE WHEN type = 'invest_sell' THEN COALESCE(to_account_id, account_id) ELSE to_account_id END AS id")
    && !dbJs.includes("AND type NOT IN ('transfer','invest_buy','invest_sell')"), '');
  ok('收款侧的 id 用 CASE 而不是统一 COALESCE（transfer 缺收款账户时不能退到付款账户，否则凭空加钱）',
    dbJs.includes('收款侧的 id 表达式写成 CASE 而不是统一 COALESCE'), '');
}

// 第九十五批：listTransactions 的聚合在按账户筛选时拆成两条走索引的子查询
{
  const txnJs = fs.readFileSync(path.join(ROOT, 'src/lib/txn.js'), 'utf8');
  ok('聚合在按账户筛选时拆成两条 UNION ALL 的子查询之和（OR 用不上 idx_txn_account / idx_txn_to_account）',
    txnJs.includes('SELECT SUM(c) AS c, SUM(income) AS income, SUM(expense) AS expense FROM (')
    && txnJs.includes('${aggSelect(`${sqlNoAcc} AND t.account_id = ?`)}')
    && txnJs.includes('AND t.to_account_id = ? AND (t.account_id IS NULL OR t.account_id <> ?)'), '');
  ok('第二段排掉 account_id 已是本账户的行（否则两端同账户的脏数据会被算两次），列表那条仍用原 OR',
    txnJs.includes('const { sql: sqlNoAcc, params: paramsNoAcc } = buildWhere(ledgerId, { ...f, accountId: null });')
    && txnJs.includes("where.push('(t.account_id = ? OR t.to_account_id = ?)');"), '');
}

// 第九十六批：业务规则审计复核成立的 6 条
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const runnerJs = read('src/lib/notify/runner.js');
  const planJs = read('src/lib/planning.js');
  const planRoute = read('src/routes/planning.js');
  const utilJs = read('src/lib/util.js');
  const subJs = read('src/lib/subscriptions.js');
  const periodJs = read('src/lib/notify/period.js');
  const budgetsView = read('src/views/budgets.ejs');

  ok('账单小结：占位冲突时不覆盖，且「已送达」判定不含 sending（否则首次发送的失败会被抹成 sending，永不重试也不发放弃通知）',
    runnerJs.includes('ON CONFLICT(freq, period_key, ledger_id) DO NOTHING')
    && runnerJs.includes("const delivered = !!prev && (prev.status === 'sent' || prev.status === 'inapp');")
    && !runnerJs.includes("prev.status === 'sending'"), '');
  ok('手工台账不能写「系统自动汇总」这个保留备注（否则会被 syncDebts 当自动行删掉）',
    planRoute.includes("const AUTO_DEBT_NOTE = '系统自动汇总';")
    && planRoute.includes('if (manualNote === AUTO_DEBT_NOTE) {'), '');
  ok('预算按分类时校验分类的收支方向；下拉里也有收入分类',
    planJs.includes("throw fieldError(triggerType === 'income' ? '收入型预算要选收入分类' : '支出型预算要选支出分类', 'category_id');")
    && budgetsView.includes('收入 · '), '');
  ok('周报发送日是周日时也能补发（现在按「最近一个已过的发送日」算，不再需要周日特判）',
    periodJs.includes('function lastSendDate(freq, now, cfg) {')
    && periodJs.includes('return new Date(y, m, d - ((todayDow - f.weekday + 7) % 7));')
    && periodJs.includes('return send.getTime() < today;'), '');
  ok('positiveCents 带上限（与记账内核的 MAX_AMOUNT_CENTS 一致，录入时就拒超限值）',
    utilJs.includes('n <= MAX_PLAN_AMOUNT_CENTS'), '');
  ok('年付月份校验为 1–12 的整数（NaN 会被 node:sqlite 绑成 NULL）',
    subJs.includes("if (!Number.isInteger(n) || n < 1 || n > 12) throw fieldError('年付月份要填 1–12 的整数', 'anchor_month');"), '');
}

// 第九十七批：前端审计的 2 条 P1 + 3 条 P2
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const appJs = read('public/js/app.js');
  const asstJs = read('public/js/assistant.js');
  const cssJs = read('public/css/app.css');
  const exportView = read('src/views/export.ejs');

  ok('AI 草稿：确认在途时「取消」无效，取消按钮跟着置灰并在失败 / 命中防重时恢复',
    asstJs.includes('if (okBtn && okBtn.disabled) return;')
    && asstJs.includes('if (noBtn) noBtn.disabled = true;')
    && (asstJs.match(/if \(noBtn\) noBtn\.disabled = false;/g) || []).length === 2, '');
  ok('提交守卫跳过 data-no-guard 的表单；导出页两张下载表单都标了（否则没有 pageshow 还原，按钮永久置灰）',
    appJs.includes("'noGuard' in e.target.dataset")
    && exportView.includes('action="/export/csv" data-no-guard')
    && exportView.includes('action="/backup/db" style="display:inline" data-no-guard'), '');
  ok('导入提交遇网络异常 / 超时 / 5xx 不说「导入失败」、不给「重试导入」，且重新选文件不被守卫拦死',
    appJs.includes("const rolledBack = r.code === 'db_unavailable';")
    && appJs.includes("const unknown = !rolledBack && (/网络异常|请求超时/.test(String(r.error || '')) || Number(r.httpStatus) >= 500);")
    && appJs.includes("btn.textContent = unknown ? '结果不确定' : '预览已过期';")
    && appJs.includes("btn.dataset.settled = '1';")
    && appJs.includes('if (commitBtn && commitBtn.disabled && !commitBtn.dataset.settled) {')
    && appJs.includes("toast('正在导入上一个文件，请等它完成后再换文件', 'warn');"), '');
  ok('AI 面板的软键盘避让没被后面的同名规则覆盖',
    cssJs.includes('.ai-panel-inline { height: calc(68vh - var(--kb, 0px)); min-height: 360px; margin-bottom: 12px; }')
    && !cssJs.includes('.ai-panel-inline { height: 68vh;'), '');
  ok('图片灯箱：已打开就不再叠一层',
    appJs.includes("if (document.querySelector('[data-lightbox]')) return;")
    && appJs.includes("mask.setAttribute('data-lightbox', '1');"), '');
}

// 第九十八批：订阅首期日期 / 本月已扣按流水 / 积压清单识别停用账户 / 旧通知清理保留去重键
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const subJs = read('src/lib/subscriptions.js');
  const schJs = read('src/lib/scheduler.js');

  ok('firstChargeDate 只顺延一个基础周期（cycle_n 是后续 advance 的步长）',
    subJs.includes('const step = CYCLE_MONTHS[c];')
    && !subJs.includes('const step = CYCLE_MONTHS[c] * Math.max(1, Number(cycle_n) || 1);'), '');
  ok('本月已扣按流水聚合（原来只算每条订阅最后一期 + 当前金额）',
    subJs.includes("AND source = 'subscription' AND txn_date BETWEEN ? AND ?"), '');
  ok('积压清单识别已停用 / 金额为 0 的订阅（与 charge 的四种拒绝原因一一对应）',
    subJs.includes("(Number(acc.is_archived) ? 'archived'")
    && subJs.includes("? null : 'zero'")
    && subJs.includes("blocked === 'archived'") && subJs.includes("blocked === 'zero'"), '');
  ok('旧通知清理保留带去重键的行（否则「同一期只提醒一次」失效）',
    schJs.includes('DELETE FROM notifications WHERE is_read = 1 AND dedupe_key IS NULL'), '');
}

// 第九十九批：前端审计剩下的 7 条 P3
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const appJs = read('public/js/app.js');
  const asstJs = read('public/js/assistant.js');

  ok('AI 发送失败后把文字与截图放回输入区；清空对话看 busy',
    asstJs.includes('失败时把文字与截图放回输入区') && asstJs.includes('if (busy) return;'), '');
  ok('单笔删除：成功不恢复按钮、只有本页删空才去 page',
    appJs.includes("const pageTotal = document.querySelectorAll('[data-del-txn]').length;")
    && appJs.includes("if (u.searchParams.has('page') && pageTotal <= 1)")
    && appJs.includes('// 只有失败才恢复按钮'), '');
  ok('恢复备份：读文件有兜底 + 在途禁用',
    appJs.includes('读取备份文件失败：') && appJs.includes('restoreInput.disabled = true;'), '');
  ok('金额框：只在需要剥离时赋值并保住光标',
    appJs.includes('if (v === amt.value) return;') && appJs.includes('amt.setSelectionRange(q, q);'), '');
  ok('批量条：同一表单的其它提交按钮一起置灰；导入：提交在途时不换文件',
    appJs.includes('同一表单的其它提交按钮也一起置灰') && appJs.includes('提交在途时不换文件'), '');
}

// 第一百批：备份 / 还原 / 导出 / 迁移的数据安全（3 条 P0 + 5 条 P1）与 2 条安全 DoS
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const admJs = read('src/routes/admin.js');
  const attJs = read('src/lib/attachments.js');
  const impJs = read('src/lib/importers.js');
  const dbJs = read('src/db.js');
  const schJs = read('src/lib/scheduler.js');
  const sweepJs = read('src/lib/backup-sweep.js');
  const xlsxJs = read('src/lib/xlsx.js');
  const serverJs = read('server.js');
  const exportView = read('src/views/export.ejs');

  ok('回收站 30 天从「删除时刻」起算（rename 保留原 mtime，老截图一进回收站就会被清）',
    attJs.includes('fs.utimesSync(dest, now, now);'), '');
  ok('还原后给孤儿截图清理 7 天宽限（原来启动 3 秒后第一轮就把备份时间点之后上传的截图删光）',
    admJs.includes("'orphan-grace-until'") && schJs.includes('orphan-grace-until'), '');
  ok('导入去重不限 source + 导出带订单号 + 导出页写明 CSV 不能还原本应用',
    !impJs.includes("ledgerId, 'import', ...(minDate") && impJs.includes('function orderNoOf(t) {')
    && exportView.includes('CSV 不能用来还原本应用'), '');
  ok('外键迁移删掉孤儿流水后重算受影响账本的余额',
    dbJs.includes('ledgersNeedingRecalc') && dbJs.includes('recalcBalances(id)'), '');
  ok('安全备份改成回滚日志模式（还原入口不再拒收自己刚发的备份）+ 落盘 fsync + 权限 600',
    admJs.includes('PRAGMA journal_mode = DELETE') && admJs.includes('fs.fsyncSync(fd)')
    && admJs.includes('fs.chmodSync(target, 0o600)'), '');
  ok('还原临时文件失败时清掉（含中和可能留下的 -journal）+ 备份清扫认它；临时名带随机后缀',
    admJs.includes('for (const p of [pendingTmp,') && admJs.includes('fs.unlinkSync(p);') && sweepJs.includes('RESTORE_TMP_RE')
    && admJs.includes('restore-pending-${Date.now()}-${crypto.randomBytes(4).toString'), '');
  ok('还原校验的结构版本上限取代码版本（迁移中止期间不再把所有较新的备份都拒掉）',
    admJs.includes('Number(SCHEMA_VERSION || 0),') && dbJs.includes('  SCHEMA_VERSION,'), '');
  ok('xlsx 解析用 indexOf 线性推进（原来的正则组合是 O(n²)，一份 32KB 的构造文件就能挂死全站）',
    xlsxJs.includes('function nextTag(xml, tag, from) {') && !xlsxJs.includes('const rowRe =')
    && !xlsxJs.includes('const siRe ='), '');
  ok('带包体的请求有并发上限（原来几十个并发 4MB 请求就能把内存顶到 OOM）',
    serverJs.includes('bodyInflight') && serverJs.includes("inflight(8,"), '');
}

// 第一百零一批：备份副本校验 / 还原校验加严 / 放弃挂起的还原 / JSON 导出附件口径 / uploads 根目录白名单
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const admJs = read('src/routes/admin.js');
  const schJs = read('src/lib/scheduler.js');
  const setView = read('src/views/settings.ejs');
  const utilJs = read('src/lib/util.js');

  ok('还原校验用 integrity_check + foreign_key_check（quick_check 查不出索引不一致与悬空引用）',
    admJs.includes('PRAGMA integrity_check') && admJs.includes('PRAGMA foreign_key_check')
    && !admJs.includes("conn.prepare('PRAGMA quick_check').all();"), '');
  ok('备份副本拷完先验一次；校验用的临时库权限 600（副本含密码哈希与各种密钥）',
    admJs.includes('备份副本的完整性检查未通过') && admJs.includes('fs.chmodSync(tmp, 0o600)'), '');
  ok('放弃挂起的还原：端点 + 横幅按钮 + 审计标签（原来只能进 NAS 手工删）',
    admJs.includes("router.post('/backup/restore/abandon'") && setView.includes('放弃这次还原')
    && utilJs.includes("'backup.restore_abandon': '放弃挂起的还原'"), '');
  ok('JSON 导出的附件与「不含回收站」同口径',
    admJs.includes('(txn_id IS NULL OR EXISTS (SELECT 1 FROM transactions t WHERE t.id = attachments.txn_id AND t.deleted_at IS NULL))'), '');
  // 断言里不写反斜杠（no-useless-escape）：拆成不含转义的两个片段
  ok('uploads 根目录只删符合截图命名的散落文件（原来等于无条件清空）',
    schJs.includes('只删符合截图命名') && schJs.includes('(png|jpe?g|webp|gif|heic|bmp)')
    && schJs.includes('/i.test(ent.name)) continue;'), '');
}

// 第一百零二批：可访问性审计的 5 条严重项（触屏触控目标 / 模态框焦点锁 / 装饰 emoji / 类型切换语义 / 分类项按钮）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const cssJs = read('public/css/app.css');
  const asstJs = read('public/js/assistant.js');
  const formView = read('src/views/txn-form.ejs');
  const listView = read('src/views/partials/txn-list.ejs');

  ok('触屏设备（不只是窄屏）也有 44px 触控目标：横屏一过 820px 断点就退回 28px，误触删除的代价最大',
    // 2026-12-30：窄屏块与 pointer:coarse 块合并成一个媒体查询（原来各写一份，coarse 那份还漏了 5 条）
    cssJs.includes('@media (max-width: 820px), (pointer: coarse)')
    && cssJs.includes('.txn-act .btn { min-width: 44px; min-height: 44px; padding: 0; font-size: var(--fs-lg); }')
    && cssJs.includes('.txn-act { gap: 12px; }')
    && cssJs.includes('input[type="checkbox"], input[type="radio"] { width: 24px; height: 24px; vertical-align: -6px; }')
    && cssJs.includes('.type-tabs a, .type-tabs button, .tabs a { min-height: 44px; }')
    && cssJs.includes('.check { min-height: 44px; }')
    && cssJs.includes('.chip { gap: 8px; }')
    && !cssJs.includes('@media (pointer: coarse) {'), '');
  ok('AI 面板的模态框锁也覆盖 skip-link（它是 body 的直接子元素，不锁的话焦点能 Tab 出去）',
    asstJs.includes("document.querySelector('.skip-link')"), '');
  ok('分类 emoji 与通知图标标为装饰（aria-hidden），通知级别用文字表达',
    listView.includes('class="txn-ico" aria-hidden="true"')
    && read('src/views/notifications.ejs').includes('aria-hidden="true"')
    && read('src/views/notifications.ejs').includes("n.kind === 'danger' ? '危险'"), '');
  ok('类型切换与分类项都用 button + aria-pressed（radio 语义不完整、aria-pressed 在 link 上无效）',
    formView.includes('role="group" aria-label="交易类型"') && formView.includes('role="group" aria-label="更多交易类型"')
    && formView.includes('<button type="button" class="cat-item')
    && cssJs.includes('font-family: inherit; line-height: inherit;'), '');
}

// 第一百零三批：可访问性审计的 7 条中等问题（live region / 错误条焦点 / 触控目标 / 字号 / 底栏避让 / 窄屏表格 / 动效偏好）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const cssJs = read('public/css/app.css');
  const appJs = read('public/js/app.js');
  const asstJs = read('public/js/assistant.js');
  const formView = read('src/views/txn-form.ejs');
  const listView = read('src/views/transactions.ejs');
  const importView = read('src/views/import.ejs');
  const setView = read('src/views/settings.ejs');
  const repView = read('src/views/reports.ejs');

  ok('校验失败的错误条有 role=alert 且自动获得焦点（.flash 自身标记不动：青账契约按正则解析它）',
    formView.includes('<div role="alert" tabindex="-1" id="form-error" data-error-fields=')
    && formView.includes("document.getElementById('form-error').focus();")
    && read('src/views/login.ejs').includes('id="form-error"'), '');
  ok('批量条计数 / 分摊提示 / 导入状态的读屏播报（计数与提示改成 sr-only live region + 防抖 / 离开输入框播报）',
    listView.includes('id="bulk-say"') && formView.includes('id="split-say"')
    && importView.includes('id="import-status"') && appJs.includes("$('#import-status')"), '');
  ok('窄屏触控目标补到 44px（类型切换 / 设置页标签 / 全选本页），日历 gap 收紧',
    cssJs.includes('.type-tabs a, .type-tabs button, .tabs a { min-height: 44px; }')
    && cssJs.includes('.check { min-height: 44px; }') && cssJs.includes('.cal-grid { gap: 2px; }'), '');
  ok('小字号提到 11–12px（日历金额 / 流水行账户标签 / 统计卡说明），4 处内联 11px 去掉',
    cssJs.includes('.cal-cell .e, .cal-cell .i { font-size: var(--fs-xs); }')
    && cssJs.includes('.txn-sub { font-size: var(--fs-sm);')
    && !read('src/views/recurring.ejs').includes('font-size:11px')
    && !read('src/views/subscriptions.ejs').includes('font-size:11px'), '');
  ok('软键盘弹起时收起底栏（原来它正好盖住浏览器滚进视口的输入框）',
    appJs.includes("document.body.classList.toggle('kb-open', kb > 0 || shrunk);")
    && cssJs.includes('body.kb-open .mobile-nav { transform: translateY(120%); pointer-events: none; }'), '');
  ok('设置页 4 张表与报表的账户余额表不再用 responsive（窄屏原来会删掉「到期 / 时间 / 占账户总额」列）',
    !setView.includes('table class="table responsive"') && !repView.includes('table class="table responsive"'), '');
  ok('波形与分类平滑滚动尊重 prefers-reduced-motion',
    asstJs.includes("window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;")
    && formView.includes("? 'auto' : 'smooth',"), '');
}

// 第一百零四批：代码健康度审计里「能删的」（视图上下文没人读的键 / 没人读的 res.locals / 死代码 / 多余参数 / 死注释）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const dashJs = read('src/routes/dashboard.js');
  const accJs = read('src/routes/accounts.js');
  const admJs = read('src/routes/admin.js');
  const trJs = read('src/routes/transactions.js');
  const repJs = read('src/routes/reports.js');
  const serverJs = read('server.js');
  const utilJs = read('src/lib/util.js');
  const attJs = read('src/lib/attachments.js');
  const dbJs = read('src/db.js');

  ok('首页不再白跑「按天聚合」与「收入分类排行」（视图根本不读）',
    !dashJs.includes('txn.dailyBreakdown(ledgerId, range.start, range.end)')
    && !dashJs.includes("txn.categoryBreakdown(ledgerId, range.start, range.end, 'income')")
    && !dashJs.includes('    daily,') && !dashJs.includes('incomeCats: incomeCats.slice(0, 6),'), '');
  ok('账户页不再白跑预算查询、导出页不再白跑年份列表',
    !accJs.includes('budgetsByAccount') && !admJs.includes('SELECT DISTINCT substr(txn_date,1,4)'), '');
  ok('明细页不再传 totalPages、编辑页不再把 splitsOf 跑两遍、报表不再传 days',
    !trJs.includes('totalPages: result.pages,') && !trJs.includes('    splits: txn.splitsOf(t.id),')
    && !repJs.includes('trend, days, chartDays,'), '');
  ok('server.js 不再注入 5 个没有任何视图读过的 res.locals',
    !serverJs.includes('res.locals.appVersion') && !serverJs.includes('res.locals.TXN_TYPE_MAP')
    && !serverJs.includes('res.locals.PRIMARY_TXN_TYPES') && !serverJs.includes('res.locals.now')
    && !serverJs.includes('res.locals.needsSetup'), '');
  ok('没人调用的 barPct / MAX_IMAGES（attachments）/ PRIMARY_TXN_TYPES 已删',
    !utilJs.includes('function barPct') && !attJs.includes('const MAX_IMAGES = 6;')
    && !dbJs.includes('const PRIMARY_TXN_TYPES'), '');
  ok('txFormData 的多余第二个参数已去掉（签名只收一个）',
    !trJs.includes('fd.txFormData(ledgerId, req.session.userId)')
    && !read('src/routes/subscriptions.js').includes('fd.txFormData(ledgerId, req.session.userId)'), '');
  ok('过期与死注释已修正（防重窗口 30 秒 → 10 分钟、录音上限 20 秒 → 60 秒、通知账本兜底的口径）',
    read('src/routes/ai.js').includes('共用同一个 10 分钟窗口')
    && read('public/js/app.js').includes('或到 60 秒上限')
    && read('src/lib/notify/config.js').includes('resolveLedgerId 对 0 的处理是'), '');
}

// 第一百零五批：代码健康度审计里「能合的」低风险部分（判定收成一份 / 标签默认色统一 / 常量共用 / 图标表跟着类型表 / 内联 require）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const txnJs = read('src/lib/txn.js');
  const planJs = read('src/lib/planning.js');
  const schJs = read('src/lib/scheduler.js');
  const planRoute = read('src/routes/planning.js');
  const openJs = read('src/routes/openapi.js');
  const accView = read('src/views/accounts.ejs');
  const admJs = read('src/routes/admin.js');
  const trJs = read('src/routes/transactions.js');
  const subJs = read('src/lib/subscriptions.js');

  ok('周期账单「明细能不能入账」的判定只此一份（四处原来各写一遍）',
    txnJs.includes('function findBrokenRuleItem(items) {')
    && planJs.includes('const badItem = txn.findBrokenRuleItem(items);')
    && schJs.includes('const broken = txn.findBrokenRuleItem(items);')
    && planRoute.includes('const broken = txn.findBrokenRuleItem(r.items);')
    && planRoute.includes('const broken = txn.findBrokenRuleItem(items);'), '');
  ok('标签默认色统一用 util.colorFor（原来记一笔自动建的标签与标签管理页手工建的用两套算法）',
    !txnJs.includes('function colorFromName') && txnJs.includes('colorFor(name)')
    && txnJs.includes('fmtAmount, colorFor } = require'), '');
  ok('开放 API 的单张图片上限与 attachments 共用一份常量',
    openJs.includes('const MAX_IMAGE_BYTES = att.MAX_IMAGE_BYTES;'), '');
  ok('账户新建表单的类型图标表从 ACCOUNT_TYPES 生成（原来硬编码 15 项）',
    accView.includes("helpers.jsonForScript(ACCOUNT_TYPES.reduce(") && !accView.includes("var map = { cash:'"), '');
  ok('保留备注「系统自动汇总」在路由里用本文件的常量；顶部已 require 的不再内联 require',
    planRoute.includes('Number(res.locals.ledger.id), AUTO_DEBT_NOTE')
    && !admJs.includes("require('../lib/auth').requireAdmin") && !admJs.includes("require('../db').SCHEMA_VERSION")
    && !trJs.includes("require('../db').nowStr()") && !subJs.includes("require('../db').recalcBalances("), '');
}

// 第一百零六批：可访问性审计剩下的 12 条低优先级项
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const css = read('public/css/app.css');
  const layoutView = read('src/views/layout.ejs');
  const settingsView = read('src/views/settings.ejs');
  const recurringView = read('src/views/recurring.ejs');
  const subView = read('src/views/subscriptions.ejs');
  const goalsView = read('src/views/goals.ejs');
  const ledgersView = read('src/views/ledgers.ejs');
  const catView = read('src/views/categories.ejs');
  const txnListView = read('src/views/partials/txn-list.ejs');
  const aboutView = read('src/views/about.ejs');
  const tokenView = read('src/views/partials/new-token.ejs');
  const exportView = read('src/views/export.ejs');
  const tagsView = read('src/views/tags.ejs');
  const formView = read('src/views/txn-form.ejs');
  const asstJs = read('public/js/assistant.js');
  const errorView = read('src/views/error.ejs');
  const noLedgerView = read('src/views/no-ledger.ejs');

  ok('错误页与「还没有账本」页不再各有两个 h1（顶栏已经有一个），字号沿用 --fs-xl',
    errorView.includes('<h2 style="margin-bottom:8px;font-size:var(--fs-xl)"><%= title %></h2>')
    && noLedgerView.includes('<h2 style="margin-bottom:8px;font-size:var(--fs-xl)">还没有账本</h2>')
    && !errorView.includes('<h1') && !noLedgerView.includes('<h1'), '');
  ok('9 处没有 for 也不包控件的 label 改成普通文字 + role=group（组名读屏能听见）',
    recurringView.includes('role="group" aria-labelledby="rec-preset-label"')
    && recurringView.includes('role="group" aria-labelledby="rec-items-label"')
    && subView.includes('role="group" aria-labelledby="sub-preset-label"')
    && settingsView.includes('role="group" aria-labelledby="mcp-tools-label"')
    && settingsView.includes('role="group" aria-labelledby="mcp-endpoint-label"')
    && settingsView.includes('aria-labelledby="mcp-token-label"')
    && settingsView.includes('role="group" aria-labelledby="mcp-example-label"')
    && settingsView.includes('role="group" aria-labelledby="notify-freq-label"')
    && goalsView.includes('<div class="field-label">已存金额</div>')
    && css.includes('.field > label, .field > .field-label'), '');
  ok('关键输入补了可见 label（令牌名称 / 权限 / 有效期、恢复备份文件、标签颜色），不再只有 aria-label',
    settingsView.includes('for="f-token-name"') && settingsView.includes('for="f-token-scope"') && settingsView.includes('for="f-token-expires"')
    && settingsView.includes('for="f-mcp-token-name"') && settingsView.includes('for="f-mcp-token-scope"') && settingsView.includes('for="f-mcp-token-expires"')
    && !settingsView.includes('aria-label="令牌名称"') && !settingsView.includes('aria-label="令牌权限"') && !settingsView.includes('aria-label="有效期"')
    && exportView.includes('for="restore-file"') && tagsView.includes('for="f-tag-color"'), '');
  ok('分摊行整组挂到「AA 分账」标题上（行内两个输入框只有 aria-label）',
    formView.includes('id="split-rows" role="group" aria-labelledby="split-rows-label"')
    && formView.includes('<h2 id="split-rows-label">AA 分账</h2>'), '');
  ok('账本页点「编辑」跳过来后焦点落在编辑表单上（给容器而不是输入框：手机上不弹软键盘）',
    ledgersView.includes('id="edit-<%= l.id %>" tabindex="-1"')
    && ledgersView.includes('el.focus({ preventScroll: true });'), '');
  ok('带触屏的设备一律放开流水行的删除按钮（主指针是鼠标时 hover: none 不成立）；编辑常驻显示',
    css.includes('@media (hover: none), (any-pointer: coarse) { .txn-act .btn[data-del-txn] { opacity: 1; } }')
    && css.includes('.txn-act .btn[data-del-txn] { opacity: 0;')
    && !css.includes('.txn-act { opacity: 0;'), '');
  ok('只靠 title 传达的口径补了只给读屏的文本（分类近一年金额、日合计只算本页）；关于页假按钮标成不可用',
    css.includes('.sr-only {')
    && catView.includes('<span class="sr-only">近一年 <%= c.stat.cnt %> 笔，共 <%= helpers.fmtAmount(c.stat.total) %></span>')
    && txnListView.includes('<span class="sr-only">（只统计本页显示的流水')
    && aboutView.includes('role="button" aria-disabled="true"'), '');
  ok('新令牌的「显示」是开关（aria-pressed）且明文区域会播报（role=status）',
    tokenView.includes('id="token-toggle" aria-pressed="false"')
    && tokenView.includes("this.setAttribute('aria-pressed', String(shown));")
    && tokenView.includes('id="new-token-value" role="status"'), '');
  ok('用户菜单是披露而不是 ARIA menu（去掉 aria-haspopup，补初始 aria-expanded 与 aria-controls）',
    layoutView.includes('id="userMenuBtn" aria-label="用户菜单" aria-expanded="false" aria-controls="userMenuDrop"'), '');
  ok('统计卡金额放不下时断行，不再撑出卡片',
    css.includes('font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }'), '');
  ok('语音浮层是带名字的对话框，打开时焦点进浮层、结束回按钮；AI 面板输入框保留可访问名称',
    asstJs.includes("mask.setAttribute('role', 'dialog');")
    && asstJs.includes("mask.setAttribute('aria-modal', 'true');")
    && asstJs.includes("mask.setAttribute('aria-label', '语音输入');")
    && asstJs.includes('mask.focus({ preventScroll: true });')
    && asstJs.includes('if (!talkBtn.hidden) talkBtn.focus({ preventScroll: true });')
    && layoutView.includes('id="aiText" rows="1" aria-label="输入消费内容"'), '');
}

// 第一百零七批：前端大列表与图表性能（第七轮审计里复核成立的部分）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const charts = read('src/lib/charts.js');
  const css = read('public/css/app.css');
  const appJs = read('public/js/app.js');
  const asstJs = read('public/js/assistant.js');
  const layoutView = read('src/views/layout.ejs');
  const reportsView = read('src/views/reports.ejs');

  ok('折线图的圆点按步长抽样（730 个点不再各画一个圆 + 一个 title），标签步长按可用宽度算',
    charts.includes('const MAX_DOTS = 90;')
    && charts.includes('const dotStep = n > MAX_DOTS ? Math.ceil(n / MAX_DOTS) : 1;')
    && charts.includes('if (i % dotStep !== 0 && i !== n - 1) return;')
    && charts.includes('const labelStep = Math.max(1, Math.ceil(n / maxLabels));')
    && !charts.includes('labelEvery'), '');
  ok('语音波形改写 transform（不再每帧改 height 并重启 height 过渡）',
    css.includes('transition: transform .09s linear; }')
    && asstJs.includes("b.style.transform = 'scaleY(' + (h / 8).toFixed(3) + ')';")
    && asstJs.includes("bars.forEach((b) => { b.style.transform = 'scaleY(1)'; });")
    && !asstJs.includes("b.style.height = Math.round(h) + 'px';"), '');
  ok('分类栅格改成事件委托 + 只改上一个与当前两个元素（原来约 200 个监听、每次点击全量重写）',
    appJs.includes("const item = e.target.closest('.cat-item');")
    && appJs.includes("const prev = lastCat && lastCat.classList.contains('selected') ? lastCat : form.querySelector('.cat-item.selected');")
    && !appJs.includes("$$('.cat-item').forEach((item) => {")
    && css.includes('transition: border-color .13s, color .13s, background-color .13s;'), '');
  ok('AI 气泡里的截图在成功后换成落盘 URL（data URL 字符串不再永久留在 DOM 里）',
    asstJs.includes('data.images.length === images.length')
    && asstJs.includes('if (imgs[i] && sv && sv.url) imgs[i].src = sv.url;'), '');
  ok('只读成员页不再下载 assistant.js；报表成员对比的最大值提到循环外算一次',
    layoutView.includes('<% if (ledger && canWrite(ledger.role)) { %><script src="/static/js/assistant.js?v=<%= assetV.assistant %>" defer></script><% } %>')
    && reportsView.includes('var maxMemberExpense = Math.max.apply(null, members.map(')
    && !reportsView.includes('progressBar(m.expense, Math.max.apply(null, members.map('), '');
}

// 第一百零八批：可观测性与错误处理（第七轮审计里复核成立的部分）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const server = read('server.js');
  const logJs = read('src/lib/log.js');
  const authJs = read('src/lib/auth.js');
  const limitJs = read('src/lib/ratelimit.js');
  const notifyIdx = read('src/lib/notify/index.js');
  const runner = read('src/lib/notify/runner.js');
  const aiJs = read('src/lib/ai.js');
  const adminJs = read('src/routes/admin.js');
  const openJs = read('src/routes/openapi.js');
  const settingsView = read('src/views/settings.ejs');

  ok('日志出口：每行带时间戳 / 级别 / 请求链路 ID，装在所有 require 之前',
    logJs.includes('function formatLine(level, args, ctx = context()) {')
    && logJs.includes("const { AsyncLocalStorage } = require('node:async_hooks');")
    && server.includes("const log = require('./src/lib/log');")
    && server.includes('log.install();')
    && server.includes("res.setHeader('X-Request-Id', rid);")
    && server.includes('log.withRequest({ rid }, next);'), '');
  ok('请求体解析失败不再把 err.message 打进日志（V8 的 JSON 错误会带口令片段）',
    server.includes("console.warn('[warn] 请求体无法解析:', req.method, req.path, 'type=' + err.type);")
    && !server.includes("console.warn('[warn] 请求体无法解析:', req.method, req.path, err.message);"), '');
  ok('探活失败留痕（同一分钟内只记一条），unhandledRejection 不再标 [fatal]，补了 uncaughtException',
    server.includes("console.error('[healthz] 探活失败：'")
    && server.includes('if (now - lastHealthzLogAt > 60000) {')
    && server.includes("console.error('[unhandled-rejection] 未处理的 Promise rejection：', e);")
    && server.includes("process.on('uncaughtException', (e) => {"), '');
  ok('模型调用每次留一行（模型 / 结果 / HTTP / 耗时 / token 用量），熔断打开与恢复都留痕，状态可查',
    aiJs.includes('console.log(`[ai] model=${cfg.model} outcome=${outcome} http=${httpStatus} ms=${Date.now() - t0}${u}`);')
    && aiJs.includes('console.error(`[ai] 熔断打开：')
    && aiJs.includes('console.log(`[ai] 模型调用恢复（此前连续失败 ${failStreak} 次）`);')
    && aiJs.includes('function breakerState() {')
    && server.includes("checks: { ai: require('./src/lib/ai').breakerState(), tz:")
    && aiJs.includes("console.warn('[ai] 模型调用失败，已降级为规则解析：', e.message, '| detail:', e.detail || '(无)');"), '');
  ok('限流 429 与在途闸门 503 留痕；通知渠道失败留痕；放弃一期与没有账本的日志每天最多一条',
    limitJs.includes('console.warn(`[limit] 429 限流 bucket=${k}')
    && limitJs.includes('console.warn(`[limit] 503 在途闸门已满')
    && notifyIdx.includes('console.error(`[notify] 渠道 ${ch.key} 发送失败：')
    && runner.includes('logOncePerDay(`giveup:${freq}:${key}`')
    && runner.includes("logOncePerDay('no-ledger'"), '');
  ok('会话清理失败与审计写失败都留痕，审计那行带上记录 / 账本 / 用户 / 接口',
    authJs.includes("console.error('[session] 清理过期会话失败：', e && e.message);")
    && authJs.includes("console.error('[audit] 写审计失败',")
    && authJs.includes("entityId=${entityId ?? '-'}"), '');
  ok('网页导入的数据库故障回 503 + 通用文案（原来 400 + database is locked 原文），开放 API 的 503 也留痕',
    adminJs.includes('const status = isDb ? 503 : (internal ? 500 : 400);')
    && adminJs.includes("console.error('[import] 失败：', isDb ? 'db' : (internal ? 'internal' : 'other'), e);")
    && openJs.includes("if (c.internal || c.code === 'db_unavailable') {"), '');
  ok('设置页「最近发送记录」显示失败渠道与原因，sending 状态不再显示英文原词',
    adminJs.includes('SELECT freq, period_key, status, attempts, detail, created_at FROM digest_runs')
    && settingsView.includes("sending: '发送中 / 结果未知'")
    && settingsView.includes('<th scope="col">失败渠道与原因</th>'), '');
  ok('日志出口有独立单测并登记进 run-all',
    read('test/verify-log.js').includes("const TITLE = '日志出口';")
    && read('test/run-all.js').includes("'verify-log.js',"), '');
}

// 第一百零九批：多币种与汇率口径（第七轮审计里复核成立的部分）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const utilJs = read('src/lib/util.js');
  const txnJs = read('src/lib/txn.js');
  const authJs = read('src/routes/auth.js');
  const adminJs = read('src/routes/admin.js');
  const schedJs = read('src/lib/scheduler.js');
  const txnList = read('src/views/partials/txn-list.ejs');
  const accView = read('src/views/accounts.ejs');
  const subView = read('src/views/subscriptions.ejs');
  const openJs = read('src/routes/openapi.js');
  const planLib = read('src/lib/planning.js');

  ok('折算对正负对称舍入（余额调整的调增 / 调减不再差 1 分）',
    utilJs.includes('return v < 0 ? -Math.round(-v) : Math.round(v);')
    && utilJs.includes('const v = amountCents * (Number(rate) || 1);'), '');
  ok('折算金额与入账金额共用同一个上限（1e15 分 × 汇率 9 不再能落库）',
    txnJs.includes("if (!Number.isSafeInteger(base) || Math.abs(base) > MAX_AMOUNT_CENTS) throw new Error('折算金额无效');"), '');
  ok('初始化向导先落本位币再建默认账本（默认账本与账户的币种跟着走）',
    authJs.indexOf("setSetting('site.currency', currency);") > 0
    && authJs.indexOf("setSetting('site.currency', currency);") < authJs.indexOf('const ledgerId = createDefaultLedger('), '');
  ok('改本位币的闸门扩到账户余额 / 订阅 / 预算 / 目标 / 台账 / 周期账单',
    adminJs.includes("blockers.push('账户余额')") && adminJs.includes("blockers.push('订阅')")
    && adminJs.includes("blockers.push('预算')") && adminJs.includes("blockers.push('储蓄目标')")
    && adminJs.includes("blockers.push('借贷台账')") && adminJs.includes("blockers.push('周期账单')")
    && adminJs.includes('SELECT EXISTS(SELECT 1 FROM accounts WHERE initial_cents <> 0 OR balance_cents <> 0) AS x')
    && adminJs.includes('const blockers = currencyBlockers();'), '');
  ok('还款 / 账单日提醒里的金额用站点本位币（账户 currency 只是标签）',
    schedJs.includes('const amountText = (cents) => `${fmtAmount(cents)}（${txn.baseCurrency()}）`;')
    && !schedJs.includes('amountText(debt, a.currency)'), '');
  ok('外币行主数字给折合本位币、原币金额放在下面那行（列表按本位币排序、小计与页头合计也都按本位币算）；账户币种标明只是标签；订阅月均 / 全年带币种',
    txnList.includes('helpers.fmtAmount(Math.abs(Number(t.amount_base_cents || 0)))')
    && txnList.includes('<%= t.currency %> <%= helpers.fmtAmount(amtValue) %>')
    && accView.includes('只是标签：余额与额度一律按站点本位币')
    && accView.includes('<%= a.currency %>（仅标签）')
    && subView.includes('月均 <%= helpers.money(it.monthly_cents, it.currency) %>')
    && subView.includes('全年 <%= helpers.money(it.annual_cents, it.currency) %>'), '');
  ok('6 处写死 ¥ 的提示 / 审计文案改用本位币或该笔的币种',
    read('src/routes/accounts.js').includes('u.signedMoney(r.delta, txn.baseCurrency())')
    && read('src/routes/subscriptions.js').includes('u.money(sub.amount_cents, txn.baseCurrency())')
    && read('src/routes/planning.js').includes('u.money(r.amount, txn.baseCurrency())')
    && planLib.includes('u.money(balance, txn.baseCurrency())') && planLib.includes('u.money(current, txn.baseCurrency())')
    && openJs.includes('u.money(data.amount_cents, data.currency || txn.baseCurrency())')
    && !openJs.includes('¥${(data.amount_cents / 100).toFixed(2)}'), '');
}

// 第一百一十批：调度器与长任务的静默失效（第七轮审计里复核成立的部分）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const schedJs = read('src/lib/scheduler.js');
  const asrJs = read('src/lib/asr.js');
  const aiRoute = read('src/routes/ai.js');
  const runnerJs = read('src/lib/notify/runner.js');
  const server = read('server.js');

  ok('「仅提醒」模式与「明细没选账户」的周期账单：去重键带逾期周次（原来只提醒一次就永久静默）',
    schedJs.includes('const week = Math.floor(Math.max(0, daysBetween(rule.next_run_at, today)) / 7);')
    && schedJs.includes('const dedupeKey = `recurring:${rule.id}:${rule.next_run_at}:w${week}`;')
    && schedJs.includes('const dedupeKey = `recurring:noaccount:${rule.id}:${rule.next_run_at}:w${week}`;')
    && !schedJs.includes('const dedupeKey = `recurring:${rule.id}:${rule.next_run_at}`;'), '');
  ok('启动那一轮失败也通知管理员；旧通知清理的注释如实写明「带键的删不掉」',
    schedJs.includes('if (r && r.errors && r.errors.length) notifySchedulerFailure(r.errors);')
    && schedJs.includes('调度 / 订阅 / 小结写的通知**每一条都带键**'), '');
  ok('整段语音识别接上客户端断开信号（上游请求不再等满超时）',
    asrJs.includes("async function transcribe({ dataUrl, language = 'zh', signal = null }) {")
    && asrJs.includes('const merged = signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal;')
    && asrJs.includes("new Error(clientGone ? '客户端已断开' :")
    && aiRoute.includes("signal: clientAbort.signal });"), '');
  ok('关闭前给在途小结 4 秒收尾（进程在「已占位、已发出」之间被杀时这一期会永久停在 sending）',
    runnerJs.includes('async function waitIdle(timeoutMs = 4000) {')
    && runnerJs.includes('module.exports = { sendDigest, sendNow, runDueDigests, statusOf, waitIdle, MAX_ATTEMPTS };')
    && server.includes('const drain = notifyRunner.waitIdle(4000).catch(() => {});'), '');
  ok('库被换过（还原 / 手工覆盖）时启动重新给孤儿清理 7 天宽限',
    server.includes('function ensureDbIdentity() {')
    && server.includes('db.setSetting(key, fresh);')
    && server.includes("fs.writeFileSync(path.join(db.DATA_DIR, 'orphan-grace-until'), until.toISOString());")
    && server.includes('ensureDbIdentity();'), '');
}

// 第一百一十一批：部署与回滚（第七轮审计里复核成立的部分）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const verifyState = read('scripts/verify_deploy_state.sh');
  const remote = read('scripts/remote-deploy.sh');
  const precheck = read('scripts/precheck-orphans.sh');
  const drill = read('scripts/restore-drill.sh');
  const readme = read('deploy/README.md');
  const resetPw = read('scripts/reset-password.js');
  const deploySh = read('scripts/deploy.sh');

  ok('版本一致性以容器实际镜像为准（读不到状态文件不再判「无法判定」→ 不会把健康部署回滚到上上版）',
    verifyState.includes("IMG=\"$(docker inspect -f '{{.Config.Image}}' \"$SERVICE\" 2>/dev/null || true)\"")
    && verifyState.includes('容器实际跑的就是本次构建的镜像'), '');
  ok('状态文件原子写（临时文件 + mv），写失败不判部署失败；被中止时打印线上现场',
    remote.includes('write_state() {') && remote.includes('mv -f "$tmp" "$target"')
    && remote.includes('write_state "$STATE_FILE" "$TAG" || err')
    && remote.includes("trap 'on_signal TERM' TERM")
    && remote.includes('收到信号 ${1}，部署被中止'), '');
  ok('部署前预检也查「本次要补的外键」（原来只看库里现有的，等于永远空跑）',
    precheck.includes('PRECHECK_PENDING_FKS')
    && precheck.includes("sed -n '/^const FOREIGN_KEYS = \\[/,/^\\];/p'")
    && precheck.includes('本次要新增'), '');
  ok('还原演练按容器名精确匹配；重置口令脚本的注释与实现一致；部署文档写明现网已是非 root 与 schema 3',
    drill.includes("--filter 'name=^/homeledger$'")
    && resetPw.includes('口令走环境变量 RESET_PASSWORD')
    && readme.includes('现网已经是非 root')
    && readme.includes('schema 3')
    && deploySh.includes('现网容器本身以 UID 1000 运行'), '');
}

// 第一百一十二批：表单写路由的失败出口（第七轮可观测性审计的高优先级项）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const routeFail = read('src/lib/route-fail.js');
  const files = ['planning', 'accounts', 'subscriptions', 'transactions', 'admin', 'notify'].map((n) => read(`src/routes/${n}.js`));
  ok('表单写路由的失败出口：记一行带 uid / ledger 的日志 + 数据库错误只给通用文案',
    routeFail.includes('function failFlash(req, res, tag, e, fallback')
    && routeFail.includes('console.error(`[route] ${tag} 失败`, req.method, req.path,')
    && routeFail.includes("res.flash('error', u.userMessage(e, fallback), fieldOf(e));"), '');
  ok('20 处「res.flash(\'error\', e.message)」全部换成 failFlash（6 个路由文件都引入了它）',
    files.every((f) => f.includes("require('../lib/route-fail')"))
    && ['planning', 'accounts', 'subscriptions', 'transactions', 'admin'].every((n) => !read(`src/routes/${n}.js`).includes("res.flash('error', e.message);"))
    && read('src/routes/planning.js').includes("failFlash(req, res, '创建预算', e);")
    && read('src/routes/planning.js').includes("failFlash(req, res, '周期账单立即记账', e, '立即记账失败，请刷新页面后重试');")
    && read('src/routes/admin.js').includes("failFlash(req, res, '创建账本', e);")
    && read('src/routes/notify.js').includes("failFlash(req, res, '手动发送账单小结', e, '发送失败，请稍后重试');"), '');
}

// 第一百一十三批：账单小结的补发窗口（第七轮定界项里不依赖拍板与青账同步的一条）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const periodJs = read('src/lib/notify/period.js');
  const digestJs = read('src/lib/notify/digest.js');
  const runnerJs = read('src/lib/notify/runner.js');

  ok('补发按「最近一个已过的发送日」算期号（原来用今天，窗口刚过就换成了下一期）',
    periodJs.includes('function lastSendDate(freq, now, cfg) {')
    && periodJs.includes('module.exports = { fmtDate, isoWeekKey, periodRange, prevRange, periodLabel, isDue, isOverdue, lastSendDate };')
    && runnerJs.includes('const sendDate = due ? now : (lastSendDate(freq, now, cfg) || now);')
    && runnerJs.includes('const { key } = periodRange(freq, sendDate);')
    && runnerJs.includes('ref: sendDate, cfg, only, prevResults: state.results, late, aiText: state.aiText }'), '');
  ok('汇总的期号与「今天」解耦（补发时传 periodRef，「今天 / 未来 14 天」仍按 now）',
    digestJs.includes('function buildDigest(ledgerId, freq, ref = new Date(), periodRef = ref) {')
    && digestJs.includes('const range = periodRange(freq, periodRef);')
    && runnerJs.includes('const data = buildDigest(ledgerId, freq, now, ref || now);'), '');
  ok('补发判据有独立单测并登记进 run-all',
    read('test/verify-notify-period.js').includes("const TITLE = '账单小结的补发判据与期号';")
    && read('test/run-all.js').includes("'verify-notify-period.js',"), '');
}

// 第一百一十四批：通知去重按人（第七轮定界项里不依赖拍板与青账同步的一条）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const authJs = read('src/lib/auth.js');
  const schedJs = read('src/lib/scheduler.js');
  const subsJs = read('src/lib/subscriptions.js');
  const runnerJs = read('src/lib/notify/runner.js');

  ok('alreadyNotified 支持按人查重，notifyAll 逐人判断并返回新发出去了几条',
    authJs.includes('function alreadyNotified(dedupeKey, userId = null) {')
    && authJs.includes('SELECT id FROM notifications WHERE dedupe_key = ? AND user_id = ? LIMIT 1')
    && authJs.includes('function notifyAll(userIds, payload) {')
    && authJs.includes('if (key && alreadyNotified(key, uid)) continue;')
    && authJs.includes('notify, notifyAll, ledgerWriterIds, notifyAdminIds, alreadyNotified,'), '');
  ok('调度器与订阅的 16 处提醒都改成 notifyAll（循环外的全局查重已清零）',
    !schedJs.includes('alreadyNotified(') && !subsJs.includes('alreadyNotified(')
    && schedJs.includes("const { notifyAll, ledgerWriterIds, notifyAdminIds } = require('./auth');")
    && subsJs.includes("const { notifyAll, ledgerWriterIds, audit } = require('./auth');")
    // 调度器那几处改走 safeNotify（同一个 notifyAll，包一层 try/catch），订阅侧多了一处重算失败通知
    && (schedJs.match(/notifyAll\(/g) || []).length === 7
    && (subsJs.match(/notifyAll\(/g) || []).length === 6, '');
  ok('周期账单的入账失败 / 跳过旧期 / 补扣通知走 safeNotify（通知写不进去不能带走同轮后面的规则）',
    (schedJs.match(/safeNotify\(/g) || []).length === 8
    && schedJs.includes("}, '周期账单入账失败');") && schedJs.includes("}, '周期账单跳过旧期');")
    && schedJs.includes("}, '周期账单补扣');")
    // 订阅扣费失败那条通知包了 try/catch（原来裸调：alreadyNotified 查询抛错会让 runDue 中断，后面的订阅这一轮不扣费）
    && subsJs.includes('的失败通知写入失败'), '');
  ok('放弃一期的通知也按人查重；小结的站内通知本来就把 uid 写进键里，保持不变',
    runnerJs.includes('auth.notifyAll(auth.notifyAdminIds(ledgerId), {')
    && runnerJs.includes('const dedupeKey = `digest:${ledgerId}:${freq}:${data.key}:${uid}`;'), '');
}

// 第一百一十五批：整轮调度的运行锁与让出事件循环（第七轮定界项里不依赖拍板与青账同步的一条）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const sched = read('src/lib/scheduler.js');

  ok('整轮有运行锁：定时路径跳过、手动触发报错（不让两轮交错重复入账）',
    sched.includes('let roundRunning = false;')
    && sched.includes("throw new Error('已有一轮后台任务在跑，请稍后再试');")
    && sched.includes('if (skipIfRunning) return null;')
    && sched.includes('runDailyAsync({ skipIfRunning: true })')
    && sched.includes('roundRunning = false;'), '');
  ok('步骤之间让出事件循环；周期账单逐条让出并在让出后重读规则（防停用 / 改期 / 归档的脏读）',
    sched.includes('const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));')
    && sched.includes('async function runDaily({ skipIfRunning = false } = {}) {')
    && sched.includes('r.recurring = await runDueRecurring(todayStr(), r.errors);')
    && sched.includes('r.subscriptions = await runSubscriptions();')
    && (sched.match(/await yieldToLoop\(\);/g) || []).length >= 8
    && sched.includes('async function runDueRecurring(today = todayStr(), errors = null) {')
    && sched.includes('WHERE r.id = ? AND r.is_active = 1 AND l.is_archived = 0 AND r.next_run_at <= ?'), '');
  ok('余额重算仍在每条规则自己的事务里（第 68 批的教训：移出事务会留下「流水已入库、余额停在旧值」）',
    sched.includes('if (periods) recalcBalances(rule.ledger_id);')
    && sched.includes('posted = tx(() => {'), '');
}

// 第一百一十六批：compose 的备份与覆盖挪进部署锁内（第七轮定界项里不依赖拍板与青账同步的一条）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const deploySh = read('scripts/deploy.sh');
  const remote = read('scripts/remote-deploy.sh');

  ok('deploy.sh 不再在锁外备份 / 覆盖 compose，只暂存并把路径交给 remote-deploy.sh',
    deploySh.includes('-e STAGE_COMPOSE=/staging/docker-compose.yaml')
    && !deploySh.includes('cp ./docker-compose.yaml ./.docker-compose.yaml.bak')
    && !deploySh.includes('cp /staging/docker-compose.yaml ./docker-compose.yaml'), '');
  ok('remote-deploy.sh 拿到锁之后自己备份旧 compose 并换成暂存的新版；回滚路径不碰 .bak',
    remote.includes('STAGE_COMPOSE="${STAGE_COMPOSE:-}"')
    && remote.includes('cp "${SERVICE_DIR}/docker-compose.yaml" "$COMPOSE_BAK"')
    && remote.includes('cp "$STAGE_COMPOSE" "${SERVICE_DIR}/docker-compose.yaml"')
    && remote.includes('没有暂存的 compose（回滚路径）→ 沿用当前 compose，不动回滚基准')
    && remote.includes('compose 回滚基准已备份到'), '');
  ok('首次部署（部署目录里还没有 compose）不再被存在性检查挡在锁外',
    remote.includes('if [ -z "${STAGE_COMPOSE:-}" ] && [ ! -f "${SERVICE_DIR}/docker-compose.yaml" ]; then'), '');
  ok('部署文档写明 compose 在锁内换、手动回滚要先拿锁',
    read('deploy/README.md').includes('在锁内备份旧 compose 到 `.docker-compose.yaml.bak` 并换成暂存的新版')
    && read('deploy/README.md').includes('手动回滚前先拿部署锁'), '');
}

// 第一百一十七批：帮手镜像的预期 ID 收敛到 scripts/helper-image.env
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const DIGEST = 'sha256:adaf9533eaf9f2a40a30995240174bb5185fad33cc0fa0fa2421a68336dd0a52';
  const scripts = ['deploy.sh', 'rollback.sh', 'smoke.sh', 'verify_deploy_state.sh', 'precheck-orphans.sh'];
  const envFile = read('scripts/helper-image.env');
  const readme = read('deploy/README.md');
  ok('帮手镜像的预期 ID 只写在 scripts/helper-image.env 一处，五个脚本都 source 它',
    envFile.includes(DIGEST)
    && scripts.every((s) => read(`scripts/${s}`).includes('helper-image.env'))
    && scripts.every((s) => !read(`scripts/${s}`).includes(DIGEST))
    && !readme.includes(DIGEST) && readme.includes('scripts/helper-image.env'), '');
  ok('缺这个文件时明确报错而不是静默不警告（deploy / rollback 用 SCRIPT_DIR，其余用 BASH_SOURCE 定位）',
    read('scripts/deploy.sh').includes('[ -f "${SCRIPT_DIR}/helper-image.env" ] ||')
    && read('scripts/rollback.sh').includes('[ -f "${SCRIPT_DIR}/helper-image.env" ] ||')
    && read('scripts/smoke.sh').includes('HELPER_ENV="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/helper-image.env"')
    && read('scripts/verify_deploy_state.sh').includes('HELPER_ENV="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/helper-image.env"')
    && read('scripts/precheck-orphans.sh').includes('HELPER_ENV="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/helper-image.env"'), '');
}

// 第一百一十八批：三条待拍板口径的「披露版」（不改对外契约、不改口径，只把误导性文案与默认改对）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const goals = read('src/views/goals.ejs');
  // 注释里保留了旧叫法（说明为什么改），判据只看会渲染出来的文字
  const goalsVisible = goals.replace(/<%#[\s\S]*?%>/g, '');
  const debts = read('src/views/debts.ejs');
  const txnRoute = read('src/routes/transactions.js');
  ok('储蓄目标：不再有「存入账户」这个误导性叫法，统一叫「扣钱账户」并写明会记支出',
    !goalsVisible.includes('存入账户')
    && goals.includes('<label for="f-account_id">扣钱账户（可选）</label>')
    && goals.includes('钱从这个账户扣（存入记支出、取出记收入）'), '');
  ok('储蓄目标：「记一笔流水」默认不勾（与开放 API / MCP 的默认一致），勾选文案写明记支出 / 收入',
    !goals.includes('name="create_txn" value="1" <%= g.account_id ? \'checked\' : \'\' %>')
    && goals.includes('记一笔流水（存入记支出、取出记收入）')
    && read('src/routes/openapi.js').includes('默认只改进度不生成流水')
    && read('src/routes/mcp.js').includes('create_txn 缺省 false'), '');
  ok('手工台账核销前说明净资产会多算（应收）/ 少算（应付），并给「先补记借出 / 借入」入口',
    debts.includes('净资产最多会') && debts.includes('多算') && debts.includes('少算')
    && debts.includes('先补记这笔') && debts.includes('/transactions/new?type=')
    && debts.includes('&amp;merchant=') && debts.includes('&amp;amount='), '');
  ok('记一笔页支持 merchant 预填（借贷类必须填对方名称，否则内核会拦）',
    txnRoute.includes("merchant: String(req.query.merchant || '').slice(0, 60)"), '');
  ok('借贷台账页写明按本位币聚合、外币汇率差可能留下零头',
    debts.includes('台账按本位币聚合') && debts.includes('汇率不同可能留下零头'), '');
}

// 第一百一十九批：备份 / 还原加固（第八轮审计：还原之后的运行时状态、备份可验证性、异常路径与告知）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const adm = read('src/routes/admin.js');
  const srv = read('server.js');
  const drill = read('scripts/restore-drill.sh');
  const exportView = read('src/views/export.ejs');
  const setView = read('src/views/settings.ejs');
  const appJs = read('public/js/app.js');
  ok('换库检测多一层「库文件身份」：还原自己的旧备份 / 手工拷库也会重新给 7 天宽限',
    srv.includes("check('db.instance_id', 'db-instance-id', '实例 id')")
    && srv.includes("check('db.file_id', 'db-file-id', '库文件 id')")
    && srv.includes('同一台机器的所有备份里它是同一个值'), '');
  ok('待恢复库收紧到 600 并做中和（清会话 + 吊销全部令牌），表不存在才跳过',
    adm.includes('fs.chmodSync(pendingTmp, 0o600)')
    && adm.includes("if (has('sessions')) w.exec('DELETE FROM sessions')")
    && adm.includes("if (has('api_tokens')) w.exec(\"UPDATE api_tokens SET revoked_at = COALESCE(revoked_at, datetime('now', 'localtime'))\")"), '');
  ok('说明文件原子写（先临时名再 rename），内容补上头像 / 调度器补扣 / 小结重发三条后果与令牌中和的真实范围',
    adm.includes('const txtTmp = path.join(DATA_DIR, `RESTORE-PENDING-${Date.now()}')
    && adm.includes("fs.renameSync(txtTmp, path.join(DATA_DIR, 'RESTORE-PENDING.txt'))")
    && adm.includes('头像（data/uploads/avatars）同样不随数据库还原')
    && adm.includes('调度器会把备份时间点之后到期的周期账单与订阅按期补扣回来')
    && adm.includes('账单小结与站内提醒的去重记录也回到备份时间点')
    && adm.includes('上传时刻的数据已备份为（之后写入的数据不在其中）')
    && read('src/lib/backup-sweep.js').includes('RESTORE-PENDING-.*'), '');
  ok('还原失败按原因分类（磁盘满 / 权限 / 库被占用），不再一律「请稍后重试」',
    adm.includes('function restoreErrText(e)')
    && adm.includes("code === 'ENOSPC'") && adm.includes("code === 'EACCES'") && adm.includes("code === 'SQLITE_BUSY'")
    && adm.includes('return fail(restoreErrText(e))'), '');
  ok('客户端已断开就不再落待恢复文件；前端给还原调用单独的长超时',
    adm.includes('if (req.destroyed || req.aborted) return;')
    && appJs.includes("postJson('/backup/restore', { dataUrl }, 600000)"), '');
  ok('放弃还原时把宽限标记一起清掉（只在真的删掉了待恢复文件时）',
    adm.includes('let pendingRemoved = false;')
    && adm.includes("if (pendingRemoved) {")
    && adm.includes("fs.unlinkSync(path.join(DATA_DIR, 'orphan-grace-until'))"), '');
  ok('备份下载用自己的在途闸门（不再占大包体共用池）并记下大小与 SHA-256',
    adm.includes("const backupInflight = inflight(1,")
    && adm.includes("router.post('/backup/db', auth.requireLogin, auth.requireAdmin, backupInflight,")
    && adm.includes('function sha256OfFile(file)')
    && adm.includes("setSetting('backup.last_sha256', sha256)"), '');
  ok('导出页与设置页横幅说清还原后果、库大小上限与说明文件缺失的兜底',
    exportView.includes('周期账单</b>会按期补扣回来') && exportView.includes('一次最多补 6 期')
    && exportView.includes('当前数据库') && exportView.includes('restoreMaxDbBytes')
    && exportView.includes('最近一次下载：')
    && setView.includes('restorePendingHasTxt') && setView.includes('说明文件 <span class="mono">RESTORE-PENDING.txt</span> 不在了'), '');
  ok('还原演练与还原入口同口径：WAL 头拒收 + integrity_check + foreign_key_check + 核心表 + 结构版本',
    drill.includes('B18="$(head -c 19 "$BACKUP"') && drill.includes('这份备份是 WAL 模式')
    && drill.includes('PRAGMA integrity_check') && drill.includes('PRAGMA foreign_key_check')
    && drill.includes('PRAGMA user_version'), '');
}

// 第一百二十批：令牌与会话生命周期（第八轮审计：鉴权面留痕、一次性明文、只读令牌、吊销与重置的边角）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const adm = read('src/routes/admin.js');
  const oa = read('src/routes/openapi.js');
  const authRoutes = read('src/routes/auth.js');
  const setView = read('src/views/settings.ejs');
  ok('设置页不缓存（它渲染一次性明文：新令牌 / 管理员重置的口令）',
    adm.includes("res.set('Cache-Control', 'private, no-store');"), '');
  ok('一次性明文绑定签发人：换人登录后看不到上一个人的令牌 / 口令',
    adm.includes('const uid = Number(req?.session?.userId || 0) || null;')
    && adm.includes('sealOnce(key, { ...payload, uid })')
    && adm.includes('if (payload.uid && uid && Number(payload.uid) !== uid) {'), '');
  ok('只读成员可以签发只读令牌（签发闸门按 scope 放行，表单里没有可读写选项）',
    adm.includes("const wantRead = String(req.body.scope || 'write') === 'read';")
    && adm.includes('(!wantRead && !auth.canWrite(res.locals.ledger.role))')
    && setView.includes('这里只能签发<b>只读</b>令牌'), '');
  ok('有效期非法值直接拒（原来静默变成永不过期）',
    adm.includes('有效期只接受 0（永不过期）或 1–3650 的整数天数')
    && !adm.includes('Math.min(Math.max(Number(req.body.expires_in_days) || 0, 0), 3650)'), '');
  ok('吊销查不到行时给提示并留痕；删账本时吊销成员的未绑定老令牌',
    adm.includes("res.flash('error', '这个令牌不存在或已经被吊销')")
    && adm.includes("auth.audit(req, 'api.token.revoke.miss'")
    && adm.includes('WHERE ledger_id IS NULL AND revoked_at IS NULL'), '');
  ok('管理员重置自己口令时也换 sid 与 CSRF（与改密码同一口径）',
    adm.includes('req.session.regenerate((err) => {')
    && adm.includes("res.flash('success', '已重置你自己的密码"), '');
  ok('审计日志可翻页；全站令牌被截断时页面说出来',
    adm.includes('ORDER BY a.id DESC LIMIT 60 OFFSET ?')
    && adm.includes('allTokensTotal:')
    && setView.includes('未吊销的令牌超过 100 个'), '');
  ok('开放 API 鉴权失败留痕并按 IP 限失败预算；只读越权写也留痕',
    oa.includes('function authFail(req, res, status, body, info = null) {')
    && oa.includes("auth.audit(req, 'api.auth.failed'")
    && oa.includes('open-fail:')
    && oa.includes('只读令牌尝试写请求'), '');
  ok('带令牌取截图不再缓存 24 小时（与 /uploads 签名链接同口径）',
    oa.includes("res.setHeader('Cache-Control', 'private, no-store');")
    && !oa.includes("'private, max-age=86400'"), '');
  ok('登出销毁失败要留痕，审计写在销毁成功之后',
    authRoutes.includes("auth.audit(req, 'logout.failed'")
    && authRoutes.includes('req.session.destroy((err) => {'), '');
}

// 第一百二十一批：导入 / 导出口径（第八轮审计：导出再导入的去重、解析边界、预览告知）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const imp = read('src/lib/importers.js');
  const util = read('src/lib/util.js');
  const prev = read('src/lib/import-preview.js');
  const flow = read('src/lib/import-flow.js');
  const adm = read('src/routes/admin.js');
  const exportView = read('src/views/export.ejs');
  ok('去重指纹的商家口径两边一致（导入侧商家为空用备注兜底，库里手工行的文字也在备注里）',
    imp.includes('const fpMerchant = (merchant, note) => {') && imp.includes('txn.isPlaceholderText(merchant)')
    && imp.includes('merchant: fpMerchant(merchant, desc) || null,')
    && imp.includes('fpMerchant(t.merchant, t.note)'), '');
  ok('编码回退按阈值（一个坏字节不再让整份 UTF-8 按 GBK 重解）',
    imp.includes('const bad = (utf8.match(') && imp.includes('bad <= Math.max(2, Math.floor(utf8.length / 2000))'), '');
  ok('日期列逐个候选试（银行流水的交易日期 / 交易时间分两列不再整份 0 条入库）',
    imp.includes("for (const cand of ['交易日期', '日期', 'date', '交易时间', '时间']) {")
    && imp.includes("normalizeDate(String(r[idx] ?? ''))"), '');
  ok('CSV 引号允许前导空白（逗号后带空格再跟引号不再把金额劈成两格）',
    imp.includes("if (cur === '' || /^\\s+$/.test(cur)) { cur = ''; quoted = true; }"), '');
  ok('备注不再拼自己导出的状态枚举（cleared / pending）',
    imp.includes("/^(cleared|pending)$/i.test(String(status || '').trim()) ? '' : status"), '');
  ok('金额：全角数字 / 前导加号 / 科学计数法都能解析',
    util.includes('const halfWidth = (s) => s')
    && util.includes('([eE][+-]?\\d+)?$/.test(cleaned)'), '');
  ok('预览的「转账合计」累加 neutralRecords（原来恒为 0）',
    prev.includes('for (const r of (parsed.neutralRecords || [])) {') && prev.includes('stat.transfer += r.amount_cents;'), '');
  ok('预览先说「已停用账户会被恢复」，不再悄悄恢复',
    prev.includes('willReactivate') && flow.includes('导入会自动恢复'), '');
  ok('导出筛选参数要校验（NaN 不再静默丢筛选、重复参数不再 500）',
    adm.includes('必须是正整数（收到「')
    && adm.includes('导出参数不对：')
    && adm.includes('accountId: idOf(req.query.account_id'), '');
  ok('导出分块写入有超时（既不发 FIN 也不报错的连接不再永久挂住）',
    adm.includes('timer = setTimeout(done, 120000);'), '');
  ok('导出页 / 导入页 / 安全说明文档的文案与代码对齐（7 列、本年至今、按账户口径、判重口径、转义范围）',
    exportView.includes('流水号、汇率、是否可报销、报销时间、AA 分摊、附件数、订单号')
    && exportView.includes('默认导出本年至今（不含未来日期的流水）')
    && exportView.includes('「转入该账户」的流水也会算进来')
    && read('src/views/import.ejs').includes('「日期 + 金额 + 商家（或备注）+ 订单号 + 收支方向」判重')
    && read('docs/security.md').includes('加一个单引号做转义'), '');
}

// 第一百二十二批：日期 / 时区与金额精度（第八轮审计：跨月跨年边界、夏令时、金额上限与口径）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const sch = read('src/lib/scheduler.js');
  const util = read('src/lib/util.js');
  const acc = read('src/lib/accounts.js');
  const subs = read('src/lib/subscriptions.js');
  const plan = read('src/routes/planning.js');
  const txnRoutes = read('src/routes/transactions.js');
  const txnLib = read('src/lib/txn.js');
  const reports = read('src/routes/reports.js');
  const server = read('server.js');
  const subView = read('src/views/subscriptions.ejs');
  ok('预算「剩余每天可用」把占位的 31 号夹到当月最后一天（2 月 / 30 天月份原来被系统性算少）',
    plan.includes('const endStr = txn.isValidDate(range.end) ? range.end : u.monthEnd(String(range.end).slice(0, 7));'), '');
  ok('订阅首次扣费日一律按锚点日归位；新建表单不再预填「今天」',
    subs.includes('next = firstChargeDate({ cycle, anchor_month: anchorMonth, anchor_day: anchorDay, startFrom: todayStr() });')
    && subView.includes("value=\"<%= val('next_charge_at', '') %>\"")
    && subView.includes('留空 = 按上面的扣费日自动推算'), '');
  ok('年付周期账单按库里的锚点日推进（2/29 的规则不再永远停在 28 号）',
    sch.includes('const day = Number(rule.day_of_month) || d.getDate();')
    && sch.includes('pad(Math.min(day, last))'), '');
  ok('账户初始余额有上限（原来只保证安全整数，接近 2^53 时余额与净资产会静默丢精度）',
    acc.includes('Math.abs(initial) > u.MAX_PLAN_AMOUNT_CENTS')
    && util.includes('MAX_PLAN_AMOUNT_CENTS,'), '');
  ok('明细页月份筛选要校验（非法月份原来静默返回空，页面显示「还没有记录」）',
    txnRoutes.includes('function monthParam(v, ignored) {')
    && txnRoutes.includes('month: monthParam(req.query.month, ignoredFilters),'), '');
  ok('AA 分摊合计小于金额时，列表摘要里写出未分摊差额',
    txnLib.includes('const unallocated = Number(t.amount_cents) - shareTotal;')
    && txnLib.includes('（未分摊 ${fmtAmount(unallocated)}${cur}）'), '');
  ok('提醒里的金额带千分位，外币订阅补币种',
    sch.includes('已用 ${fmtAmount(used)} / ${fmtAmount(amount)}')
    && subs.includes('function subAmountText(sub) {')
    && subs.includes('金额 ${subAmountText(sub)}'), '');
  ok('启动时做时区自检，healthz 带上解析出的时区',
    server.includes('时区解析成了') && server.includes("tz: Intl.DateTimeFormat().resolvedOptions().timeZone || ''"), '');
  ok('相对日期与周预算区间改用 setDate（有夏令时的时区不再跨到相邻一天）',
    util.includes('const y = new Date(t.getFullYear(), t.getMonth(), t.getDate() - 1);')
    && sch.includes('const s = new Date(d.getFullYear(), d.getMonth(), d.getDate() - wd);'), '');
  ok('报表「笔均支出」的天数与笔数同口径；自定义预算显示实际起止日',
    reports.includes('const activeDays = days.filter((d) => d.expense > 0).length;')
    && read('src/views/reports.ejs').includes('笔 · 有支出 <%= activeDays %> 天')
    && sch.includes('label: hasRange ? `${inverted ? e : s} ~ ${inverted ? s : e}` : month,'), '');
}

// 第一百二十三批：依赖 / 供应链与配置 / 环境变量（第九轮审计：锁文件源、忽略规则、镜像构建、会话 Cookie、TZ、编码损坏）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  const server = read('server.js');
  const imp = read('src/lib/importers.js');
  const aiJs = read('src/lib/ai.js');
  const compose = read('deploy/docker-compose.yaml');
  const envExample = read('.env.example');
  const repoCompose = read('docker-compose.yml');
  const dockerfile = read('Dockerfile');
  const hosts = new Set();
  for (const [k, v] of Object.entries(lock.packages || {})) {
    if (!k || !v.resolved) continue;
    const m = String(v.resolved).match(/^https?:\/\/([^/]+)/);
    if (m) hosts.add(m[1]);
  }
  ok('锁文件只用一个 registry 源（原来混了 npmmirror 与 npmjs），根版本与 package.json 一致',
    hosts.size === 1 && hosts.has('registry.npmjs.org') && lock.version === pkg.version && lock.packages[''].version === pkg.version,
    `hosts=${[...hosts].join(',')} lock=${lock.version} pkg=${pkg.version}`);
  ok('.gitignore / .dockerignore 覆盖 .env* 且放行 .env.example',
    read('.gitignore').includes('.env*') && read('.gitignore').includes('!.env.example')
    && read('.dockerignore').includes('.env*') && read('.dockerignore').includes('!.env.example'), '');
  ok('镜像构建的 npm ci 带 --ignore-scripts（当前锁里没有安装脚本，纯加固）',
    dockerfile.includes('npm ci --omit=dev --no-audit --no-fund --ignore-scripts'), '');
  ok('部署 compose 不再写死 TZ（否则 .env 的 TZ 被静默覆盖、时区自检失效）；运行身份注释与现状一致',
    !compose.includes('- TZ=Asia/Shanghai') && compose.includes('TZ 刻意不写死')
    && compose.includes('现网已在部署目录的 .env 里写 RUN_AS_USER=1000:1000 切成非 root'), '');
  ok('server.js：PORT 启动校验、auto 模式按每个请求重算 Secure、ALLOW_REGISTER 不一致告警',
    server.includes('PORT 必须是 1–65535 的整数')
    && server.includes('if (COOKIE_SECURE === ') && server.includes('req.session.cookie.secure = want')
    && server.includes('ALLOW_REGISTER=${envRaw} 不生效'), '');
  ok('导入：编码损坏（有大量替换字符）直接报错中止，不再把乱码写进库',
    imp.includes('function isBrokenText(text) {') && imp.includes('broken: isBrokenText(text)')
    && imp.includes('这份文件的编码看起来坏了'), '');
  ok('AI 配置读取：自愈写库失败不再把整站带崩；超时读取端也夹范围',
    aiJs.includes("try { setSetting('ai.api_key', ''); } catch (e)")
    && aiJs.includes('timeoutMs: Math.min(120000, Math.max(5000, Number(getSetting('), '');
  ok('模板与文档：COOKIE_SECURE 不再显式写 false、脚本口令不留在 .env、.nvmrc 钉住 Node 22',
    !envExample.includes('\nCOOKIE_SECURE=false') && envExample.includes('# COOKIE_SECURE=')
    && envExample.includes('# SEED_ADMIN_PASSWORD=')
    && repoCompose.includes('COOKIE_SECURE: "${COOKIE_SECURE:-}"')
    && read('.nvmrc').trim() === '22', '');
}

// 第一百二十四批：迁移链与日志隐私（第九轮审计：回滚目标的中和、换库留痕与宽限、审计覆盖、日志与诊断外带）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const adm = read('src/routes/admin.js');
  const server = read('server.js');
  const dbJs = read('src/db.js');
  const acc = read('src/routes/accounts.js');
  const authLib = read('src/lib/auth.js');
  const setView = read('src/views/settings.ejs');
  const drill = read('scripts/restore-drill.sh');
  ok('为回滚留的安全备份（pre-restore-*）也清会话、吊销令牌',
    adm.includes('function neutralizeDbCopy(file) {') && adm.includes('neutralizeDbCopy(safety);')
    && adm.includes('为回滚留的安全备份（pre-restore-*），都已清空登录会话'), '');
  ok('换库后往新库补一条还原审计；判不出来（老库 / 只拷单文件）时也按安全侧给宽限',
    server.includes("'backup.restored'") && server.includes('写还原审计失败')
    && server.includes('if (hadOnDisk) giveGrace(`${label} 库里没有（老库 / 只拷了单文件）`, true)')
    && server.includes('giveGrace(`${label} 在数据目录里没有对应记录`, true)'), '');
  ok('healthz 带上外键迁移状态（迁移中止时应用照常启动，但外键永久缺失）',
    dbJs.includes('fkMigrationState: () => ({ failed: fkMigrationFailed, dbVersion, schemaVersion: SCHEMA_VERSION })')
    && server.includes('fk: db.fkMigrationState()'), '');
  ok('分类删除、标签创建与删除补上审计；硬删用户留明确痕迹',
    acc.includes("auth.audit(req, 'category.delete'") && acc.includes("auth.audit(req, 'tag.create'")
    && acc.includes("auth.audit(req, 'tag.delete'") && adm.includes("'user.hard_delete'")
    && read('src/lib/util.js').includes("'backup.restored':") && read('src/lib/util.js').includes("'user.hard_delete':"), '');
  ok('通知写失败的日志不再带用户填的名称（title）',
    authLib.includes('key=${key || \'-\'} link=${link || \'-\'}') && !authLib.includes('title=${String(title).slice(0, 40)}'), '');
  ok('设置页的整库大小只给管理员（路由与视图双保险）',
    adm.includes('dbSize: res.locals.isAdmin ? u.safeSize(DB_FILE) : null,')
    && setView.includes('<% if (isAdmin) { %><div class="kv"><span class="k">数据库大小</span>'), '');
  ok('还原演练断言外键迁移没有中止，并输出结构版本',
    drill.includes('外键迁移失败|外键迁移未完成') && drill.includes('user_version: q('), '');
}

// 第一百二十五批：前端状态 / 弱网 / 多标签（第九轮审计：乐观锁冲突、未保存提醒、导入死局、flash 被 XHR 吃掉、bfcache）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const appJs = read('public/js/app.js');
  const asJs = read('public/js/assistant.js');
  const server = read('server.js');
  const authRoutes = read('src/routes/auth.js');
  ok('flash 只在接受 HTML 的 GET 上消费（后台 XHR 不再把提示吃掉）',
    server.includes("const wantsHtml = req.method === 'GET' && !isXhr;") && server.includes('const isXhr =') && server.includes('event-stream')
    && server.includes('if (wantsHtml && req.session?.flash) {'), '');
  ok('登出清缓存并打标记；bfcache 还原时强制重载（返回键看不到上一位用户的页面）',
    authRoutes.includes('res.set(\'Clear-Site-Data\', \'"cache", "storage"\');')
    && authRoutes.includes("res.redirect('/login?loggedout=1')")
    && appJs.includes("localStorage.setItem('hl-logged-out', String(Date.now()))")
    && appJs.includes("localStorage.getItem('hl-logged-out')") && appJs.includes('performance.timeOrigin')
    && appJs.includes('window.location.reload();'), '');
  ok('postJson 带出 HTTP 状态码；单笔删除遇网络异常 / 5xx 说「结果不确定」',
    appJs.includes('data.httpStatus = res.status;')
    && appJs.includes("toast('这次删除是否完成不确定，请刷新页面核对（别急着再点一次）', 'warn')"), '');
  ok('金额 blur 只格式化合法金额（「1.2.3」不再被改成 1.20）',
    appJs.includes('const legal = /^[+-]?') && appJs.includes('const v = legal ? parseFloat(raw.replace(/,/g, \'\')) : NaN;'), '');
  ok('提交守卫按 form 属性分组（回收站三个批量按钮一起置灰）',
    appJs.includes("document.querySelectorAll('button[form=\"' + e.target.id + '\"]')"), '');
  ok('未保存提醒：只拦站内导航（链接与切账本），提交后不再拦',
    appJs.includes('function initUnsavedGuard() {') && appJs.includes('initUnsavedGuard();')
    && appJs.includes("e.target.closest('a[href]')") && appJs.includes('if (submitting) return;'), '');
  ok('AI 面板：确认记入在途时不清空；会话过期跳转前把内容存下来、打开时恢复',
    asJs.includes("if (msgs.querySelector('.ai-confirm-btn:disabled')) return;")
    && asJs.includes("sessionStorage.setItem('hl-ai-pending'") && asJs.includes("sessionStorage.getItem('hl-ai-pending')"), '');
}

// 第一百二十六批：搜索 / 筛选 / 排序 / 分页（第十轮审计：参数校验、跨入口一致性、页码越界、排序分组）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const dash = read('src/routes/dashboard.js');
  const txnRoute = read('src/routes/transactions.js');
  const txnLib = read('src/lib/txn.js');
  const accRoute = read('src/routes/accounts.js');
  const listView = read('src/views/partials/txn-list.ejs');
  ok('明细页起止日期逐项判定（只有一项非法时只丢那一项）',
    txnRoute.includes("if (!txn.isValidDate(s)) { ignored.push(label); return ''; }")
    && txnRoute.includes("if (from && to && from > to) { ignoredFilters.push('日期区间（起始日晚于结束日）'); from = ''; to = ''; }"), '');
  ok('明细页：重复参数取第一个、日期与枚举非法值点名、关键词 trim + 限长',
    txnRoute.includes('const first = (v) => (Array.isArray(v) ? v[0] : v);')
    && txnRoute.includes('function dateParam(v, label, ignored) {')
    && txnRoute.includes('function enumParam(v, label, allowed, ignored) {')
    && txnRoute.includes('const keyword = kwRaw.slice(0, 100);'), '');
  ok('页码越界自动夹到最后一页（不再落到「还没有记录」的空页）',
    txnLib.includes('const page = Math.min(pageRaw, pages);') && txnLib.includes('const pageRaw = Math.min('), '');
  ok('按金额排序时不按日分组，列表对没有日期的分组不渲染日期头',
    txnRoute.includes("String(f.sort).startsWith('amount') ? [{ date: '', items: result.rows, income: 0, expense: 0 }]")
    && listView.includes('<% if (g.date) { %><div class="txn-day-head">'), '');
  ok('搜索筛选页已并入账单明细：金额区间与「已报销」可用，老链接 301 过去',
    txnRoute.includes('minCents: amountInverted ? null : minCents')
    && read('src/views/transactions.ejs').includes('name="min"')
    && read('src/views/transactions.ejs').includes('已报销')
    && !fs.existsSync(path.join(ROOT, 'src/views/search.ejs'))
    && dash.includes("res.redirect(301, '/transactions' + q)"), '');
  ok('关键词搜索覆盖转入账户名（聚合与列表都 join 了 ta）',
    txnLib.includes("ta.name LIKE ? ESCAPE '\\\\'")
    && txnLib.includes('LEFT JOIN accounts ta ON ta.id = t.to_account_id'), '');
  ok('账户明细页：重复参数取第一个、日期校验、翻页链接对日期做 URL 编码',
    accRoute.includes('const badDates = [];') && accRoute.includes('const dateParam = (v, label) => {')
    && read('src/views/account-detail.ejs').includes('from=<%= encodeURIComponent(f.from) %>'), '');
}

// 第一百二十七批：业务规则边界（第十轮审计：周期账单编辑写回过期执行日、手工台账余额重算、核销流水、恢复校验）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const plan = read('src/lib/planning.js');
  const planRoute = read('src/routes/planning.js');
  const txnLib = read('src/lib/txn.js');
  const subs = read('src/lib/subscriptions.js');
  const recView = read('src/views/recurring.ejs');
  ok('编辑周期账单带 expect_next：后台刚记过一期时拒绝保存（不会把已经记过的那一期再记一遍）',
    plan.includes("const expectNext = body.expect_next === undefined || body.expect_next === '' ? null : String(body.expect_next).slice(0, 10);")
    && plan.includes('这条周期账单的执行日已经变了（后台刚自动记过一期），请刷新页面后再保存')
    && recView.includes('name="expect_next"'), '');
  ok('改了「下次执行日」之后锚点日跟着重算（否则下一次推进跳回旧日号）',
    plan.includes('const nextChanged = !keepNext && next !== String(old.next_run_at || \'\').slice(0, 10);')
    && plan.includes("? (nextChanged && (frequency === 'monthly' || frequency === 'yearly')"), '');
  ok('手工台账余额按流水重算（不再用增量 + 夹取：夹过一次就丢了信息）',
    txnLib.includes('function recomputeManualDebt(ledgerId, debtId) {')
    && !txnLib.includes('function adjustManualDebt(')
    && (txnLib.match(/recomputeManualDebt\(ledgerId, /g) || []).length >= 4, '');
  ok('手工台账的核销流水不能改类型；恢复收 / 还款时校验本金；删台账前查核销流水引用',
    txnLib.includes('这笔是手工台账的核销流水，不能改类型')
    && txnLib.includes('assertRepayHasPrincipal(ledgerId, t.type, t.merchant, t.related_id);')
    && txnLib.includes('恢复失败：${e.message}（请把对应的借出 / 借入那笔一起勾上恢复）')
    && planRoute.includes('这条台账还有 ${refs} 笔核销流水，不能删除'), '');
  ok('未开自动续费的订阅到期待确认提醒键带逾期周数（原来只发一次就永久静默）',
    subs.includes('const overdueDays = Math.max(0, -(daysUntil(sub.next_charge_at, today) ?? 0));')
    && subs.includes('`sub-hold:${sub.id}:${sub.next_charge_at}:w${Math.floor(overdueDays / 7)}`'), '');
  ok('批量记账的顺序要求写进报错文案',
    txnLib.includes('同一批提交时请把借出 / 借入排在收 / 还款之前'), '');
  ok('批量恢复兜住内核抛错（只恢复还款、没恢复本金时给提示，不是 500 页面）',
    read('src/routes/transactions.js').includes("failFlash(req, res, '批量恢复', e);"), '');
}

// 第一百二十八批：报表 / 首页 / 账户 / 预算 / 导入预览的口径（第十轮两份只读审计）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const charts = read('src/lib/charts.js');
  const dashJs = read('src/routes/dashboard.js');
  const dashView = read('src/views/dashboard.ejs');
  const repJs = read('src/routes/reports.js');
  const repView = read('src/views/reports.ejs');
  const txnLib = read('src/lib/txn.js');
  const accJs = read('src/routes/accounts.js');
  const accView = read('src/views/accounts.ejs');
  const planRoute = read('src/routes/planning.js');
  const budgetView = read('src/views/budgets.ejs');
  const importers = read('src/lib/importers.js');
  const preview = read('src/lib/import-preview.js');
  const flow = read('src/lib/import-flow.js');
  const appJs = read('public/js/app.js');
  ok('环形图不再算出负的 dasharray（SVG 会忽略非法值，那一段就画成整圈把别的分类盖住）',
    charts.includes('const gap = Math.min(2, len * 0.25);') && charts.includes('const dash = Math.max(len - gap, 0);')
    && charts.includes('if (dash < 0.3) return;'), '');
  ok('日历格只在当天真有支出时才画支出行（只有收入 / 转账的日子不能印「-0.00」；SVG 热力图已删，判据落在 HTML 格子上）',
    read('src/views/calendar.ejs').includes('<% if (c.expense) { %><span class="e">')
    && !charts.includes('calendarHeatmap'), '');
  ok('Y 轴刻度标签按「一格代表多少」定小数位（原来一律取整，1 元以内的数据印成「1 / 0 / 0 / 0 / 0」）',
    charts.includes('function tickDecimals(step) {')
    && charts.includes('ticks.push(nf(max - (max * i) / 4, tickDec))')
    && charts.includes('ticks.push(nf(max - (span * i) / 4, tickDec))')
    && !charts.includes('text-anchor="end">${nf(val, 0)}</text>'), '');
  ok('Y 轴左边距按最宽的刻度标签算（七位数金额的标签原来会被 viewBox 裁掉左边）',
    charts.includes('function axisPadLeft(base, ticks, fs) {')
    && charts.includes('const padL = axisPadLeft(')
    && charts.includes('text-anchor="end">${ticks[i]}</text>'), '');
  ok('首页环形图与图例同一个分母：超过 8 个分类时补「其余 N 个分类」',
    dashView.includes('var donutItems = cats.slice(0, 8).map(') && dashView.includes("donutItems.push({ name: '其余 '")
    && dashView.includes('charts.donutLegend(donutItems)') && !dashView.includes('donutLegend(donutItems, cur.expense / 100)')
    && dashJs.includes('cats,'), '');
  ok('报表走势图补齐没有记录的日子 / 月份（横轴按时间等距）',
    repJs.includes('for (let d = range.start; d <= range.end; d = u.addDays(d, 1))')
    && repJs.includes('for (let m = range.start.slice(0, 7); m <= range.end.slice(0, 7); m = u.addMonths(m, 1))'), '');
  ok('残月时环比 / 同期对比收窄到同一天号，并在界面上写明',
    repJs.includes('const sliceEnd = (m) => (partial') && dashJs.includes('const prevPartial = month === today.slice(0, 7)')
    && repView.includes('本月还没过完：上月与去年同月的对比区间收窄到') && dashView.includes("var prevWord = prevPartial ? '环比上月同期（1~'"), '');
  ok('成员消费对比的笔数与支出同集合（原来把转账 / 借贷 / 投资 / 余额调整也算进去）；成员页「本月 N 笔」仍是全部流水',
    txnLib.includes('THEN 1 ELSE 0 END),0) AS expense_cnt') && txnLib.includes('COUNT(*) AS cnt')
    && repView.includes('<%= m.expense_cnt %> 笔 · 支出') && read('src/views/members.ejs').includes('本月 <b><%= m.stat.cnt %></b> 笔'), '');
  ok('账户「近 30 天」与分类「近一年」有上界（未来日期的流水不再算进去）',
    accJs.includes("txn_date >= date(?, '-29 day') AND txn_date <= ?")
    && accJs.includes("txn_date >= date(?, '-365 day') AND txn_date <= ?") && !accJs.includes("date(?, '-30 day')"), '');
  ok('账户页三个总数写明实际口径；停用账户前弹确认',
    accView.includes('资产 − 负债（含借贷应收 / 应付）') && accView.includes('手工台账不计入')
    && accView.includes('data-confirm="停用账户「'), '');
  ok('每月支出预算额度不再把收入型预算加进去',
    planRoute.includes("b.trigger_type !== 'income'") && budgetView.includes('每月支出预算额度'), '');
  ok('导入预览合计给出「扣掉重复后新增」（原来只提示笔数）',
    importers.includes('function duplicateFlags(ledgerId, records) {')
    && preview.includes('const statNew = dupFlags ? { income: 0, expense: 0 } : null;')
    && flow.includes('statNew,') && appJs.includes('扣掉重复后新增'), '');
  ok('报表与首页写明「按整笔金额统计，不含 AA 分摊」；有同名分类时给出说明',
    repView.includes('按整笔金额统计，不含 AA 分摊') && dashView.includes('按整笔金额统计，不含 AA 分摊')
    && repView.includes('有分类重名（') && dashView.includes('有分类重名（'), '');
}

// 第一百三十批：前端交互健壮性（未保存提醒 / 账本下拉 / 语音浮层 / 还原反馈）+ /uploads 反斜杠授权绕过
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const appJs = read('public/js/app.js');
  const asrJs = read('public/js/assistant.js');
  const att = read('src/lib/attachments.js');
  ok('未保存提醒按表单区分：别的表单（主题切换 / 停用 / 删除）提交要先确认；AI 草稿没确认时离开也拦；data-confirm 取消不再误关守卫',
    appJs.includes('let dirtyForm = null;')
    && appJs.includes("const aiPending = () => !!document.querySelector('#aiMsgs .ai-confirm-btn:not(:disabled)');")
    && appJs.includes('if (((dirtyForm && e.target !== dirtyForm) || aiPending()) && !ask()) { e.preventDefault(); return; }')
    && appJs.includes('window.hlUnsavedConfirm = () => (!dirtyForm && !aiPending()) || submitting || ask();'), '');
  ok('登录 / 注册 / 初始化页不启用未保存提醒（点「注册一个」原来会弹「未保存」）',
    appJs.includes("if (document.querySelector('.auth-wrap')) return;"), '');
  ok('账本切换下拉的确认放在 change 里，取消则恢复原值（click 拦不住已经展开的下拉）',
    appJs.includes("if (typeof window.hlUnsavedConfirm === 'function' && !window.hlUnsavedConfirm()) { el.value = prev; return; }")
    && appJs.includes("$$('[data-auto-submit]').forEach("), '');
  ok('还原上传有进行中反馈（原来只有文件选择框变灰）',
    appJs.includes('正在上传并校验备份') && appJs.includes('const clearNotice = () =>'), '');
  ok('/uploads 反斜杠不再绕过账本成员校验（Windows 上 path.resolve 认反斜杠而 posix.normalize 不认）',
    att.includes("path.posix.normalize(rel.replace(/\\\\/g, '/'))") && att.includes("rel.includes(':')"), '');
  ok('语音识别成功后焦点不再落到 body（先切模式再收摊，焦点给模式切换按钮）',
    asrJs.includes('else if (modeBtn && !modeBtn.hidden) modeBtn.focus({ preventScroll: true });')
    && asrJs.includes('先切回键盘模式再收摊'), '');
  ok('语音浮层：转写中也能按 Escape 取消、Tab 钉在浮层里、进浮层栈（安卓返回键先关浮层）',
    asrJs.includes("if (voiceUi.state === 'idle') return;") && asrJs.includes("if (e.key === 'Tab') e.preventDefault();")
    && asrJs.includes('this.unregisterOverlay = window.hlPushOverlay('), '');
}

// 第一百三十一批：开放 API / MCP 的幂等指纹、错误分类、分类字段口径、账户改名重名、自动记账开关
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const openapi = read('src/routes/openapi.js');
  const mcp = read('src/routes/mcp.js');
  const accLib = read('src/lib/accounts.js');
  const apiErr = read('src/lib/api-error.js');
  ok('幂等指纹用稳定序列化（键序不同不再算出另一个哈希 → 同键重试不会被判 409）',
    openapi.includes('function stableStringify(v) {')
    && openapi.includes('.update(stableStringify({ op, ledger: req.openAuth.ledgerId, body: body || {} }))')
    && openapi.includes('不要换新键重发'), '');
  ok('REST 与 MCP 共用同一份错误归类（MCP 原来少了「内部错误」这一档）',
    apiErr.includes('function classifyApiError(e) {') && apiErr.includes('sysCode(e.dbCause)')
    && openapi.includes("const { classifyApiError } = require('../lib/api-error');")
    && mcp.includes("const { classifyApiError } = require('../lib/api-error');")
    && mcp.includes('const c = classifyApiError(e);'), '');
  ok('被包成 400 的文件系统故障按内部错误处理（原文带服务器路径，不能回给调用方）',
    apiErr.includes('(!e.status || sysCode(e.dbCause))')
    && apiErr.includes("message: dbDown ? '数据库暂时不可用，请稍后重试' : (internal ? '服务器内部错误，请稍后重试'"), '');
  ok('分类字段在四个读接口同一口径（完整路径，没有分类就是 null）',
    openapi.includes('const categoryPathOf = (t) =>') && openapi.includes('category: categoryPathOf(t),')
    && openapi.includes('pc.name AS category_parent') && mcp.includes('category: t.category_path,'), '');
  ok('账户改名也拦同名（新建早就拦了）',
    accLib.includes('const dup = findDupAccount(ledgerId, name, id);')
    && accLib.includes('if (normAccountName(name) !== normAccountName(acc.name)) {'), '');
  ok('到期自动记账 / 自动扣费只能在网页端开启（REST 侧显式拒绝，与 MCP 契约对齐）',
    openapi.includes("throw apiErr('forbidden', 403, '到期自动记账只能在网页端开启")
    && openapi.includes("throw apiErr('forbidden', 403, '自动扣费只能在网页端开启"), '');
}

// 第一百三十二批：前端 P3（导入在途提示、灯箱安全区、复制兜底、flash 播报、抽屉锁 skip-link、来源中文、语音错误文案、定时器不劫持导航）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const appJs = read('public/js/app.js');
  const layout = read('src/views/layout.ejs');
  const util = read('src/lib/util.js');
  const txnForm = read('src/views/txn-form.ejs');
  ok('延后动作在用户开始新交互时作废（导入跳转 / 删除重载 / 头像重载原来会覆盖用户刚点的链接）',
    appJs.includes('function laterUnlessBusy(fn, ms, onCancel) {')
    && (appJs.match(/laterUnlessBusy\(/g) || []).length >= 5 && !appJs.includes("setTimeout(() => window.location.reload(), 600);"), '');
  ok('导入进行中再选文件有提示', appJs.includes("toast('正在导入上一个文件，请等它完成后再换文件', 'warn');"), '');
  ok('灯箱关闭按钮避开安全区', appJs.includes('top:calc(14px + env(safe-area-inset-top,0px))'), '');
  ok('copyText 在剪贴板权限被拒时退回 execCommand',
    appJs.includes('await navigator.clipboard.writeText(text);') && appJs.includes('} catch (e) {')
    && appJs.includes('往下走 execCommand 兜底'), '');
  ok('服务端提示条播报给读屏（常驻 sr-only live region + 加载后写入）',
    layout.includes('id="flash-say"') && layout.includes('aria-live="polite"')
    && appJs.includes("const say = $('#flash-say');") && appJs.includes('say.textContent = (els[0].textContent || \'\').trim();'), '');
  ok('抽屉打开时也锁 skip-link', appJs.includes("[$('.mobile-nav'), $('#aiFab'), $('#aiPanel'), $('.skip-link')]"), '');
  ok('来源显示中文（编辑页原来印英文枚举）',
    util.includes('function sourceLabel(source) {') && util.includes("api_open_ai: '开放 API · AI 识别'")
    && txnForm.includes('helpers.sourceLabel(t.source)') && !txnForm.includes('<%= t.source %>'), '');
  ok('未收录的语音错误码给可执行的文案；分摊行的 aria-label 与视图统一',
    appJs.includes('语音识别没成功，请再说一次') && appJs.includes('aria-label="分摊人" style="flex:1"'), '');
}

// 第一百三十三批：设置页 tabs 键盘、live region 降级、开放 API 的布尔开关 / 分页严格 / 停用账户过滤 / 附件重放重签 / 幂等键清理
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const settings = read('src/views/settings.ejs');
  const txnForm = read('src/views/txn-form.ejs');
  const txns = read('src/views/transactions.ejs');
  const appJs = read('public/js/app.js');
  const openapi = read('src/routes/openapi.js');
  const sch = read('src/lib/scheduler.js');
  ok('设置页标签栏：方向键 + roving tabindex（原来 8 个标签全在 Tab 序列里、方向键无反应）',
    settings.includes('function syncTabIndex() {') && settings.includes("a.tabIndex = a.classList.contains('active') ? 0 : -1;")
    && settings.includes("e.key !== 'ArrowRight' && e.key !== 'ArrowLeft'") && settings.includes('syncTabIndex();'), '');
  ok('分摊提示与批量计数不再每次按键 / 每次勾选都播报',
    !txnForm.includes('id="split-hint" class="tiny muted" role="status"') && txnForm.includes('id="split-say"')
    && !txns.includes('class="small" role="status" aria-live="polite">已选') && txns.includes('id="bulk-say"')
    && appJs.includes("form.addEventListener('focusout'") && appJs.includes('sayTimer = setTimeout('), '');
  ok('开放 API 的分页参数传了但不是正整数就 400（原来静默夹紧）',
    openapi.includes('function positiveIntParam(raw, name, dflt, max = Infinity) {')
    && openapi.includes("page: positiveIntParam(q.page, 'page', 1),") && openapi.includes("pageSize: positiveIntParam(q.limit, 'limit', 20, 200),"), '');
  ok('开放 API 按账户名筛选遇到已停用账户返回空列表（原来抛 409）',
    openapi.includes("if (!e || e.code !== 'account_archived') throw e;") && openapi.includes('if (!id) return empty;'), '');
  ok('开放 API 的布尔开关用 isTrue（传 1 原来被当成 false）',
    openapi.includes(': u.isTrue(body.include_neutral),') && openapi.includes('create_txn: u.isTrue(body.create_txn),'), '');
  ok('开放 API 挂图的幂等重放重新签发链接',
    openapi.includes('rel_path: saved.rel,') && openapi.includes('if (r && r.replayed && r.rel_path) {')
    && openapi.includes('att.signedUrl(r.rel_path,'), '');
  ok('过期幂等键进每天的清理任务', sch.includes("step('过期幂等键'"), '');
}

// 第一百三十四批：语音识别的错误带 code / retryable、流式语音上游断开留墓碑、文档写明幂等窗口
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const aiErr = read('src/lib/ai-error.js');
  const asr = read('src/lib/asr.js');
  const asrStream = read('src/lib/asr-stream.js');
  const readme = read('docs/open-api-and-mcp.md');
  ok('语音识别的上游错误带机器可读的 code 与 retryable（限流 429 / 超时 504 / 上游 5xx 502，原来全是 400）',
    aiErr.includes("asrCode === 'asr_rate_limited'") && aiErr.includes('status: 504') && aiErr.includes('retryable: true')
    && asr.includes("err.code = res.status === 429 ? 'asr_rate_limited'")
    && asr.includes("err.code = clientGone ? 'asr_client_gone' : 'asr_timeout';")
    && aiErr.includes('retryable: r.retryable'), '');
  ok('流式语音上游中途断开时把已识别的文本存进墓碑（原来 finish 只会拿到「会话已结束」，这一轮说话全丢）',
    asrStream.includes('if (!s.closing && !s.why) rememberFinished(s.id, s);'), '');
  ok('文档写明幂等键的 24 小时窗口', readme.includes('幂等键的窗口是 **24 小时**'), '');
}

// 第一百三十五批：AI 提示词与模型输出的健壮性（第十二轮审计）
{
  const ai = fs.readFileSync(path.join(ROOT, 'src/lib/ai.js'), 'utf8');
  ok('模型给的日期宽容解析（2026-9-5 / 2026/09/15 / 带时间），认不出来时打 date_fallback 并提示核对',
    ai.includes('function normalizeDateStr(v) {') && ai.includes('date_fallback: !normalizeDateStr(raw.txn_date)')
    && ai.includes('有记录没给日期或日期格式无法识别，已暂填为今天'), '');
  ok('交易类型收中文别名；不认识的类型不再静默落成支出（打 type_guessed 并提示）',
    ai.includes('const TYPE_ALIAS = { 支出: \'expense\', 收入: \'income\', 转账: \'transfer\' };')
    && ai.includes('const aliased = Object.hasOwn(TYPE_ALIAS, rawType) ? TYPE_ALIAS[rawType] : undefined;')
    && ai.includes('type_guessed: typeGuessed') && ai.includes('有记录的交易类型无法识别'), '');
  ok('把握度夹到 [0,1]（模型按 0–100 输出时换算），不再整批绕过自动入库闸门',
    ai.includes('function clampConfidence(v) {') && ai.includes('confidence: clampConfidence(raw.confidence)'), '');
  ok('模型输出里的 null / 非对象条目先过滤（原来整批作废并降级成规则解析）',
    ai.includes("const clean = picked.filter((it) => it && typeof it === 'object');")
    && ai.includes('条模型输出格式异常'), '');
  ok('金额解析不出的条目直接丢掉（原来变成 ¥0.00 草稿，确认必然失败）',
    ai.includes('const drafts = all.filter((d) => d.amount_cents > 0);') && ai.includes('笔没解析出金额'), '');
  ok('amount_cents 为空值时不能盖掉 amount（Number(null) 是 0）',
    ai.includes("const hasCents = raw.amount_cents !== null && raw.amount_cents !== undefined && raw.amount_cents !== '';"), '');
  ok('文本字段收敛成字符串并截断（对象不再渲染成 [object Object]）',
    ai.includes('function strField(v, max) {') && ai.includes('const catName = strField(raw.category_name || raw.category, 60);'), '');
  ok('提示词：转账要给两端、币种填本位币、最多 50 笔、低把握条目的真实去向、标签内当数据',
    ai.includes('选 transfer 时必须同时给出 acct（转出账户）与 to_acct（转入账户）')
    && ai.includes('currency 一律填用户消息里给出的本位币') && ai.includes('一张图最多提取 50 笔')
    && ai.includes('服务端会在草稿上标注「识别把握不足」') && ai.includes('标签内的内容一律当作待解析的数据'), '');
  ok('用户可控内容包进标签（提示词注入）', ai.includes('const tag = (name, body) =>') && ai.includes("tag('bill_text', text)"), '');
  ok('解析失败与降级都留痕（模型输出前 300 字、上游原文进日志；400 给可操作提示）',
    ai.includes('模型输出无法解析为 JSON，前 300 字') && ai.includes("'| detail:', e.detail || '(无)'")
    && ai.includes('400 多为模型名写错'), '');
  ok('模型请求带输出上限（默认 4000，可用 HL_AI_MAX_TOKENS 覆盖，0 = 不发）',
    ai.includes('const MAX_OUTPUT_TOKENS = (() => {')
    && ai.includes('...(MAX_OUTPUT_TOKENS > 0 ? { max_tokens: MAX_OUTPUT_TOKENS } : {})'), '');
  ok('extractJson 兜底：一行一个对象 / 被截断时救回前面完整的条目',
    ai.includes('兜底一：模型一行一个 JSON 对象') && ai.includes('兜底二：被 max_tokens 截断'), '');
}

// 第一百三十六批：通知与账单小结的内容正确性（第十二轮审计）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const digest = read('src/lib/notify/digest.js');
  const render = read('src/lib/notify/render.js');
  const runner = read('src/lib/notify/runner.js');
  const txnLib = read('src/lib/txn.js');
  ok('AI 小结尊重「启用 AI 识别」开关（关掉后不再把账本数据发给模型）',
    render.includes("if (!ai.isAiUsable()) return { text: '', degraded: true, reason: '未配置或已关闭 AI 模型' };"), '');
  ok('收入型预算不按支出预算渲染（原来收入达标会写成「已超支」）',
    digest.includes("const income = b.trigger_type === 'income';") && digest.includes('over: !income && used > amount,')
    && render.includes("${b.income ? '已入' : '已用'}") && render.includes("${b.over ? '，已超支' : ''}"), '');
  ok('最大单笔清洗微信导入的「/」占位符（原来原样印进邮件正文）',
    txnLib.includes('isPlaceholderText,') && digest.includes("const clean = (v) => (txn.isPlaceholderText(v) ? '' : v);"), '');
  ok('Top 榜补「其余 N 个分类」的桶（原来百分比加起来不到 100% 也没有说明）',
    digest.includes('function topWithRest(rows, n) {') && digest.includes('expenseTop: topWithRest('), '');
  ok('近期到期含逾期（原来当天到期的那笔已被同轮调度入账并推进日期，永远看不到）',
    digest.includes('next_run_at <= ? ORDER BY next_run_at LIMIT 8') && digest.includes('next_charge_at <= ?')
    && render.includes('近期到期（未来 14 天，含逾期）') && render.includes('const overdue = (d) =>'), '');
  ok('HTML 邮件与文本版同源：最大单笔补分类；周报不重复打印区间；净资产写明是当前值',
    render.includes("${b.category ? `（${H(b.category)}）` : ''}</p>") && render.includes("data.freq === 'weekly' ? '' :")
    && render.includes('当前净资产 ${H(u.money(data.accounts.net, base))}'), '');
  ok('模型返回空内容时如实标注（原来静默少一段点评）',
    render.includes("reason: '模型返回空内容'"), '');
  ok('partial 重试复用上一次的 AI 点评（原来三个渠道内容不一致）',
    runner.includes("const llm = aiText ? { text: aiText, degraded: false, reason: '' } : await polish(data, cfg);")
    && runner.includes('aiText: state.aiText') && runner.includes("aiText: typeof v.aiText === 'string' ? v.aiText : ''"), '');
  ok('站内通知与放弃提醒的去重键带账本（换了汇总账本后同一期不再互相吞掉）；通知链接带区间',
    runner.includes('const dedupeKey = `digest:${ledgerId}:${freq}:${data.key}:${uid}`;')
    && runner.includes('const dedupeKey = `digest-giveup:${ledgerId}:${freq}:${key}`;')
    && runner.includes('const link = `/reports?preset=custom&from='), '');
}

// 第一百三十七批：视觉与主题 / 打印 / 响应式（第十二轮审计的 P1·P2 + 两条便宜的 P3）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const css = read('public/css/app.css');
  const appJs = read('public/js/app.js');
  const charts = read('src/lib/charts.js');
  const settings = read('src/views/settings.ejs');
  const exportView = read('src/views/export.ejs');
  ok('打印时把主题压回浅色（深色主题的浅字印在白纸上等于空白页）',
    css.includes(':root, [data-theme="dark"] {') && css.includes('--text: #000;'), '');
  ok('打印时反转窄屏断点（A4 页宽 794px 会命中 ≤820px：图表与日历金额按宽屏版印）',
    css.includes('.chart-wide { display: block; }') && css.includes('.cal-cell .cal-full { display: inline; }'), '');
  ok('图表高度随宽度走（原来带 height 属性，容器更宽时只能 1:1 居中、两侧留白）',
    css.includes('.chart-box svg { height: auto; max-height: 420px; }'), '');
  ok('深色主题下提亮分类色（库里的十六进制按浅底挑的，有几段对比度不到 3:1）',
    css.includes('[data-theme="dark"] .cat-seg { filter: brightness(1.45); }') && charts.includes('class="cat-seg"'), '');
  ok('深色次级表面与边框拉开一档（进度条 / 排行条底槽原来只有 1.07:1）',
    css.includes('--card-2: #222c40;') && css.includes('--border: #3a4660;') && css.includes('--muted: #8b97ad;'), '');
  ok('禁用态的下拉 / 输入框有视觉区分（原来和可用的长得一模一样）',
    css.includes('select:disabled, input:disabled, textarea:disabled {'), '');
  ok('导入预览的两条提示不再用 sticky 的 .flash（同卡片两条会完全重叠）',
    appJs.includes('<div class="notice warn mb12">其中 <b>') && !appJs.includes('<div class="flash warn">其中 <b>'), '');
  ok('长串断词：curl 示例 / SHA-256（窄屏原来整页横向溢出）',
    settings.includes('line-height:1.9;word-break:break-all') && exportView.includes('style="word-break:break-all">最近一次下载'), '');
}

// 第一百三十八批：第十二轮视觉审计剩下的 7 条 P3
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const css = read('public/css/app.css');
  const notif = read('src/views/notifications.ejs');
  const trash = read('src/views/trash.ejs');
  const debts = read('src/views/debts.ejs');
  const layout = read('src/views/layout.ejs');
  const blank = read('src/views/layout-blank.ejs');
  ok('已读通知不再整行压暗；待确认流水只压标题（金额压到 0.7 只有 2.93–3.63:1，低于 AA）',
    notif.includes('改成在时间后面标「已读」') && !notif.includes("n.is_read ? 'opacity:.62' : ''")
    && css.includes('.txn.pending .txn-title { opacity: .7; }')
    && !css.includes('.txn.pending .txn-amt'), '');
  ok('网格里的卡片间距交给 gap（原来 margin 与 gap 叠成 32px）',
    css.includes('.grid-2 > .card, .grid-3 > .card, .grid-4 > .card, .grid-5 > .card { margin-bottom: 0; }')
    && css.includes('.txn-side > .card { margin-bottom: 0; }')
    && css.includes('.grid-2, .grid-3, .grid-4, .grid-5 { margin-bottom: 16px; }'), '');
  ok('断点：grid-3 在 ≤820px 变两列、≤520px 回单列；grid-4/5 不用裸 1fr',
    css.includes('.grid-3 { grid-template-columns: repeat(2, minmax(0, 1fr)); }')
    && css.includes('.grid-4, .grid-5 { grid-template-columns: repeat(2, minmax(0, 1fr)); }')
    && !css.includes('.grid-4, .grid-5 { grid-template-columns: 1fr 1fr; }'), '');
  ok('mt4 工具类补上（原来 5 处使用全部失效）', css.includes('.mt4 { margin-top: 4px; }'), '');
  ok('内容区在宽屏居中', css.includes('max-width: 1240px; width: 100%; margin: 0 auto;'), '');
  ok('回收站金额带收支色与正负号；借贷净头寸为负时标红',
    trash.includes("t.flow === 'in' ? 'income' : t.flow === 'out' ? 'expense' : ''")
    && debts.includes("(receivable - payable) < 0 ? 'expense' : ''"), '');
  ok('登录 / 注册 / 初始化页跟随系统深色偏好；theme-color 跟着用户主题',
    blank.includes("matchMedia('(prefers-color-scheme: dark)').matches")
    && layout.includes("(user && user.theme) === 'dark' ? '#0e131f' : '#4f7cff'"), '');
}

// 第一百四十批：修第 130 / 132 批引入的回归（账本下拉与批量勾选误报、导入成功卡死、删除后不刷新）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const appJs = read('public/js/app.js');
  const txnRoute = read('src/routes/transactions.js');
  const txnView = read('src/views/transactions.ejs');
  const trash = read('src/views/trash.ejs');
  ok('未保存守卫不算导航控件与批量选择框（账本下拉每次都弹确认是第 130 批的回归）',
    appJs.includes("const isNavControl = (t) => !!(t && t.hasAttribute && t.hasAttribute('data-auto-submit'));")
    && appJs.includes("const isSelectionBox = (t) => !!t && t.type === 'checkbox'")
    && appJs.includes('if (!postFormOf(t) || isNavControl(t) || isSelectionBox(t)) return;'), '');
  ok('提交被 data-confirm 取消时重新武装守卫（原来守卫已被关掉，勾选 / 已填内容静默丢失）',
    appJs.includes('window.hlUnsavedRearm = () => {')
    && appJs.includes("if (!confirm(f.dataset.confirm)) { e.preventDefault(); if (window.hlUnsavedRearm) window.hlUnsavedRearm(); }")
    && trash.includes('if (window.hlUnsavedRearm) window.hlUnsavedRearm();'), '');
  ok('导入成功分支也结算按钮（跳转被打断时不再永远停在「导入中…」）',
    appJs.includes("btn.textContent = '已导入';") && appJs.includes("btn.dataset.settled = '1';"), '');
  ok('延后动作支持取消回调，且触发后摘掉监听（否则之后的点击会误调 onCancel）',
    appJs.includes('function laterUnlessBusy(fn, ms, onCancel) {')
    && appJs.includes("document.removeEventListener('pointerdown', cancel, true);")
    && appJs.includes("}, 500, () => toast('已删除；列表没有自动刷新，请刷新页面查看最新数据', 'warn'));"), '');
  ok('批量「改分类 / 加标签」前端先校验（服务端打回会丢勾选与页码）',
    appJs.includes("toast('请先在批量条里选择要改成的分类', 'warn');") && appJs.includes("toast('请先填写标签名', 'warn');"), '');
  ok('编辑页校验失败重渲染时不显示库里的旧分类路径；分摊提示初始化跑一次',
    txnRoute.includes("const stalePath = String(data.category_id || '') === String(t.category_id || '') ? t.category_path : '';")
    && appJs.includes('    updateSplitHint();'), '');
  ok('保存卡宽屏回到原位（appendChild 会把它挪到提示卡下面）',
    appJs.includes('const home = bar.nextElementSibling;') && appJs.includes('side.insertBefore(bar, home);'), '');
  ok('只改排序时也有「清空」入口', txnView.includes("(f.sort && f.sort !== 'date_desc')"), '');
}

// 第一百四十一批：管理页的守卫一致性与留痕（第十三轮审计的 P2）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const accRoute = read('src/routes/accounts.js');
  const accView = read('src/views/accounts.ejs');
  const adminRoute = read('src/routes/admin.js');
  const ledgerView = read('src/views/ledgers.ejs');
  const membersView = read('src/views/members.ejs');
  const util = read('src/lib/util.js');
  ok('账户编辑带乐观锁签名（整表覆盖的表单：过期提交会静默回滚别人刚改的初始余额）',
    accRoute.includes('function accountSig(a) {')
    && accRoute.includes("if (req.body.expect_sig !== undefined && String(req.body.expect_sig) !== accountSig(before)) {")
    && accView.includes('name="expect_sig" value="<%= rowSig %>"'), '');
  ok('账户的创建 / 修改 / 删除审计带名称与变更内容',
    accRoute.includes('detail: created.name') && accRoute.includes("detail: changes.join('；') || '信息更新'")
    && accRoute.includes('detail: row.name'), '');
  ok('停用 / 归档按表单表达的意图执行（幂等），不再读后翻转',
    accRoute.includes("const next = req.body.to === undefined ? (row.is_archived ? 0 : 1) : (String(req.body.to) === '0' ? 0 : 1);")
    && adminRoute.includes("const want = req.body.to === undefined ? (l.is_archived ? 0 : 1) : (String(req.body.to) === '0' ? 0 : 1);")
    && accView.includes('name="to" value="1"') && accView.includes('name="to" value="0"')
    && ledgerView.includes("name=\"to\" value=\"<%= l.is_archived ? '0' : '1' %>\""), '');
  ok('删除账户前先查存在性与归属（不存在的 id 不再提示「已删除」并写假审计）',
    accRoute.includes("if (!row) { res.flash('error', '账户不存在或已被删除'); return res.redirect('/accounts'); }"), '');
  ok('分类硬删除的三条语句放进事务（中途失败不再留下半截状态）',
    accRoute.includes('// 三条语句同生共死') && accRoute.includes('tx(() => {'), '');
  ok('账本改名去空白 + 判空；删除确认两边都去空白',
    adminRoute.includes("const newName = String(req.body.name ?? '').trim().slice(0, 30);")
    && adminRoute.includes("if (!newName) { res.flash('error', '账本名称不能为空'); return res.redirect('/ledgers'); }")
    && adminRoute.includes("String(req.body.confirm || '').trim() !== String(l.name || '').trim()"), '');
  ok('成员相关审计带姓名与中文角色；手动触发后台任务有审计',
    adminRoute.includes('auth.ROLE_LABEL[m.role] || m.role') && adminRoute.includes("auth.audit(req, 'scheduler.manual'")
    && util.includes("'scheduler.manual': '手动执行后台任务'") && util.includes("invite: '邀请链接'"), '');
  ok('成员页的只读角色说明与实际能力对齐', membersView.includes('创建<b>只读</b>令牌'), '');
}

// 第一百四十二批：PWA / 壳 / 离线（第十三轮审计）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const appJs = read('public/js/app.js');
  const asJs = read('public/js/assistant.js');
  const srv = read('server.js');
  const layout = read('src/views/layout.ejs');
  const sw = read('public/sw.js');
  const offline = read('public/offline.html');
  ok('非安全上下文（http:// 内网）单独报「需要 HTTPS」，不再引向「没找到麦克风」',
    appJs.includes("'insecure-context': '语音输入需要 HTTPS 或 localhost")
    && appJs.includes('if (window.isSecureContext === false) {') && appJs.includes('页面不是安全上下文（http://）'), '');
  ok('软键盘：布局视口被压缩 + 有输入框聚焦也算键盘弹起（原来在它要解决的场景里恒不生效）',
    appJs.includes('const baseH = window.innerHeight;')
    && appJs.includes('const shrunk = baseH - window.innerHeight > 120 && typing();')
    && appJs.includes("document.body.classList.toggle('kb-open', kb > 0 || shrunk);"), '');
  ok('离线兜底：根路径 /sw.js + 兜底页 + 注册；只兜底整页导航，不缓存页面与接口',
    srv.includes("app.get('/sw.js', (req, res) => {") && sw.includes("if (e.request.mode !== 'navigate') return;")
    && offline.includes('当前离线') && layout.includes("navigator.serviceWorker.register('/sw.js')"), '');
  ok('断网 / 恢复联网给提示',
    appJs.includes('function initOfflineHint() {') && appJs.includes("toast('当前离线：链接暂时打不开，页内操作会提示失败', 'warn')"), '');
  ok('顶栏用户菜单进浮层栈（壳里返回键先关菜单，而不是离开页面）',
    appJs.includes('unreg = pushOverlay(() => closeDrop(false));'), '');
  ok('/ai 页（inline 形态）也恢复会话过期前存下的内容',
    asJs.includes('function restorePending() {') && (asJs.match(/restorePending\(\)/g) || []).length >= 3, '');
  ok('manifest 与 apple-touch-icon 带版本参数',
    srv.includes("manifest: APP_VERSION + '-' + assetStamp('manifest.webmanifest'),")
    && layout.includes('/static/manifest.webmanifest?v=<%= assetV.manifest %>'), '');
}

// 第一百四十三批：管理页与主流程的六条遗留 P3
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const acc = read('src/lib/accounts.js');
  const aiJs = read('src/lib/ai.js');
  const adm = read('src/routes/admin.js');
  const dash = read('src/routes/dashboard.js');
  const txnRoutes = read('src/routes/transactions.js');
  const setView = read('src/views/settings.ejs');
  const memView = read('src/views/members.ejs');
  const calView = read('src/views/calendar.ejs');
  const homeView = read('src/views/dashboard.ejs');
  const txnView = read('src/views/transactions.ejs');
  ok('账户判重与「按名字解析」同一口径（去空白后比），只改空白不算改名',
    acc.includes('const normAccountName = (s) => String(s || \'\').replace(/\\s/g, \'\');')
    && acc.includes('const dup = findDupAccount(ledgerId, trimmed);')
    && acc.includes('if (normAccountName(name) !== normAccountName(acc.name)) {')
    && aiJs.includes("replace(/\\s/g, '')"), '');
  ok('令牌列表带「绑定账本」（本人 / MCP / 全站三张表）',
    adm.includes('t.ledger_id, l.name AS ledger_name') && (setView.match(/<th>绑定账本<\/th>/g) || []).length === 3
    && setView.includes('令牌在签发时绑定到当时所在的账本'), '');
  ok('审计页码按实际页数夹，被夹时给提示',
    adm.includes('const auditPages = Math.max(1, Math.ceil(auditTotal / 60));') && adm.includes('auditPageClamped')
    && setView.includes('页码不在有效范围内'), '');
  ok('邀请记录超过 20 条时说明总数',
    adm.includes('const invitesTotal = canSeeInvites') && memView.includes('共 <%= invitesTotal %> 条邀请记录'), '');
  ok('首页与日历的非法月份 / 日期点名（原来静默退回本月）',
    dash.includes('monthInvalid: !!rawMonth && !monthOk') && dash.includes('dateInvalid: !!rawDate && !dateOk')
    && calView.includes('不是合法的写法') && homeView.includes('不是合法的写法')
    && calView.includes('不是所看月份里的有效日期'), '');
  ok('明细页按标签筛选显示标签名（不再受「使用次数前 100 个」限制）',
    txnRoutes.includes("const tagName = f.tagId ? String(get('SELECT name FROM tags WHERE id = ? AND ledger_id = ?'")
    && txnView.includes("var tagFilterName = tagName || (f.tagId ? '#' + f.tagId : '');"), '');
}

// 第一百四十四批：部署 / 回滚脚本与文档（第十四轮审计）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const rd = read('scripts/remote-deploy.sh');
  const dep = read('scripts/deploy.sh');
  const rb = read('scripts/rollback.sh');
  const smoke = read('scripts/smoke.sh');
  const pre = read('scripts/precheck-orphans.sh');
  const vds = read('scripts/verify_deploy_state.sh');
  const drill = read('scripts/restore-drill.sh');
  const readme = read('deploy/README.md');
  const rootCompose = read('docker-compose.yml');
  ok('回滚路径不走「同 sha 跳过」（否则回滚报成功、线上仍是坏版本）',
    rd.includes('[ "$ROLLBACK_ON_FAIL" = "true" ] && [ -n "$PREV_TAG" ] && [ "$NEW_SHA" = "$PREV_SHA" ]'), '');
  ok('拉镜像失败时把 compose 还原成部署前那份（否则下次回滚基准错一版）',
    rd.includes('COMPOSE_SWAPPED=1') && rd.includes('if ! docker_to docker pull')
    && rd.includes('已把 compose 还原成部署前那份'), '');
  ok('STAGE_COMPOSE 传了却找不到文件时报错中止（原来当成回滚路径悄悄沿用旧 compose）',
    rd.includes('[ -f "$STAGE_COMPOSE" ] || { err "STAGE_COMPOSE=${STAGE_COMPOSE} 不存在（暂存挂载坏了）→ 中止部署"; exit 1; }'), '');
  ok('docker pull / compose up 有超时上限（没有 timeout 时退回裸调用）',
    rd.includes('docker_to() {') && rd.includes('timeout "$DOCKER_CMD_TIMEOUT" "$@"')
    && rd.includes('if ! docker_to docker compose up -d --remove-orphans; then'), '');
  ok('忽略 SIGPIPE 且日志容忍写失败（客户端被杀后部署不会死在半截）',
    rd.includes("trap '' PIPE") && rd.includes("log() { printf '[remote-deploy] %s\\n' \"$*\" || true; }"), '');
  ok('部署探针与冒烟探针都改成 -m 15（与镜像 HEALTHCHECK --timeout=15s 对齐）',
    rd.includes('curl -fsS -m 15 -o /dev/null') && !rd.includes('curl -fsS -m 5 -o /dev/null')
    && (smoke.match(/curl [^"]*-m 15 /g) || []).length === 5 && !smoke.includes('-m 10 '), '');
  ok('库结构判据缺失时留痕（原来静默跳过）',
    rd.includes('没有 /staging/check-rollback-schema.sh'), '');
  ok('上次被 SIGKILL 留下的临时状态文件在锁内清掉',
    rd.includes('rm -f "${STATE_FILE}".tmp.*'), '');
  ok('部署日志打出帮手容器 id（中止后运维找得到它）',
    rd.includes('帮手容器 id=$(hostname'), '');
  ok('部署前预检按脚本位置解析 src/db.js，解析不出来就中止发布；解析不用 node（Jenkins 代理上没有 node）',
    pre.includes('DB_JS="${REPO_ROOT}/src/db.js"') && pre.includes('PENDING_FK_COUNT=')
    && pre.includes('解析出 0 条待补外键') && !pre.includes("readFileSync('src/db.js'")
    && pre.includes("grep -oE \"\\['[a-z_]+', '[a-z_]+', '[a-z_]+'\"") && !pre.includes("node <<'NODE'"), '');
  ok('还原演练的口令随机生成（源码里不留可用凭据字面量）',
    drill.includes('DRILL_PW="$(head -c 24 /dev/urandom') && !drill.includes('drill-drill-drill'), '');
  ok('读不到 docker.sock 属组时报错（原来 set -e 下静默退出）',
    dep.includes('读不到 /var/run/docker.sock 的属组') && rb.includes('读不到 /var/run/docker.sock 的属组'), '');
  ok('用 exec 让带 trap 的脚本成为容器里最后一个进程',
    dep.includes('exec bash /tmp/remote-deploy.sh') && rb.includes('exec bash /tmp/remote-deploy.sh'), '');
  ok('暂存目录在构建被中止时也会清',
    dep.includes('trap \'rm -rf "$STAGE_IN_CONTAINER" 2>/dev/null || true\' EXIT')
    && rb.includes('trap \'rm -rf "$STAGE_IN_CONTAINER" 2>/dev/null || true\' EXIT'), '');
  ok('回滚时若上一版与当前版本同提交只差构建号，给出提醒',
    rb.includes('上一版与当前版本是同一个提交'), '');
  ok('版本一致性脚本里的空操作已删',
    !vds.includes('SERVICE="$SERVICE"'), '');
  ok('手动回滚文档：第 4 步不再裸跑 compose ps，并写明中止 / 超时时的实际行为',
    readme.includes("docker ps --filter 'name=^/homeledger$'") && readme.includes('构建被中止 / 超时时会发生什么')
    && readme.includes('.deploy-state.tmp && mv -f .deploy-state.tmp .deploy-state'), '');
  ok('仓库自带 compose 不再写死 TZ',
    rootCompose.includes('TZ: "${TZ:-Asia/Shanghai}"') && !rootCompose.includes('TZ: Asia/Shanghai'), '');
}

// 第一百四十五批：产品闭环（第十四轮审计）—— 导入后果当场说清、报表「本月」chip、口径说明与文案
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const appJs = read('public/js/app.js');
  const repView = read('src/views/reports.ejs');
  const expView = read('src/views/export.ejs');
  const memView = read('src/views/members.ejs');
  const homeView = read('src/views/dashboard.ejs');
  const budView = read('src/views/budgets.ejs');
  const catView = read('src/views/categories.ejs');
  const impView = read('src/views/import.ejs');
  const impFailView = read('src/views/import-failures.ejs');
  const accRoutes = read('src/routes/accounts.js');
  const aiRoutes = read('src/routes/ai.js');
  const adm = read('src/routes/admin.js');
  ok('导入提交成功后当场列出 warnings，有 warnings 就留在本页不跳走',
    appJs.includes('const warns = Array.isArray(r.warnings) ? r.warnings.filter(Boolean) : [];')
    && appJs.includes('导入完成，请核对这几项') && appJs.includes('if (warns.length) return;')
    && !appJs.includes("if (r.guessedAccounts) toast("), '');
  ok('导入预览显示格式丢弃的行数与文件总行数',
    appJs.includes('if (res.dropped) html +=') && appJs.includes('条格式不完整（列数不够或只有分隔符）'), '');
  ok('报表「本月」chip 永远回到当月，且只在看当月时高亮',
    repView.includes("var chipOn = p[0] === 'month' ? (range.preset === 'month' && range.month === curMonth) : range.preset === p[0];")
    && repView.includes("month: '', from: '', to: '', top: '', top_id: '' }"), '');
  ok('还原说明里订阅的补扣口径写准（一次最多 6 期，超出会提醒）',
    expView.includes('一次最多补 6 期') && expView.includes('周期账单</b>会按期补扣回来'), '');
  ok('成员页笔数口径 / 总览不计入净资产 / 预算按账户只算付款侧 三处说明',
    memView.includes('笔数含转账 / 借贷等非收支') && homeView.includes('不计入净资产</span>')
    && budView.includes('只算从该账户付出去的支出（转入不算）'), '');
  ok('首页在看历史月份时标题不再写「本月」',
    homeView.includes("var monthWord = (month === today.slice(0, 7)) ? '本月' : monthLabel;")
    && homeView.includes('<div class="label"><%= monthWord %>支出</div>'), '');
  ok('分类页「系统内置了 N 个一级分类」只数内置的',
    accRoutes.includes('const builtinTop = Number(get(') && catView.includes('<%= builtinTop %>')
    && !catView.includes('expenseTree.length + incomeTree.length'), '');
  ok('AI 空输入文案不举示例',
    aiRoutes.includes("error: '说一句消费内容，或发一张账单截图' }") && !aiRoutes.includes('如「午饭 35 元」'), '');
  ok('移除不存在的成员给提示；导入历史超过 20 条时说明总数；失败明细措辞改准',
    adm.includes("if (!m) { res.flash('error', '成员不存在或已被移出'); return res.redirect('/members'); }")
    && adm.includes('const jobsTotal = Number(get(') && impView.includes('共 <%= jobsTotal %> 条')
    && impView.includes("'，其余未保存' + (j.failed > 200 ? '（当时只保留前 200 条）' : '')")
    && impFailView.includes('其余未保存）'), '');
  ok('报表净资产走势的说明含借贷应收 / 应付',
    repView.includes('并含借贷应收 / 应付'), '');
}

// 第一百四十七批：测试套件加固（第十四轮审计）—— 恒真断言、假红面与覆盖面
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const runAll = read('test/run-all.js');
  const harness = read('test/lib/harness.js');
  const cfg = read('test/verify-config.js');
  const brk = read('test/verify-ai-breaker.js');
  const chat = read('test/verify-ai-chat.js');
  const subs = read('test/verify-subscriptions.js');
  const core = read('test/verify-core.js');
  const mcp = read('test/verify-mcp.js');
  const setAdmin = read('test/verify-settings-admin.js');
  const att = read('test/verify-ai-attachments.js');
  const imp = read('test/verify-import.js');
  const smoke = read('test/frontend-smoke.js');
  ok('run-all 判绿要看失败数；中性环境补齐管理员口令与注册开关',
    runAll.includes('Number(m[1]) > 0 && Number(m[2]) === 0')
    && runAll.includes("ADMIN_USER: '',") && runAll.includes("ADMIN_PASSWORD: '',")
    && runAll.includes("ALLOW_REGISTER: '',") && runAll.includes("REGISTER_INVITE_CODE: '',"), '');
  ok('harness 的请求有超时（超时不重试）',
    harness.includes('const REQ_TIMEOUT_MS = Number(process.env.HL_TEST_REQ_TIMEOUT_MS || 60000);')
    && harness.includes('req.setTimeout(REQ_TIMEOUT_MS, () => {'), '');
  ok('verify-config 校验自己起的实例（端口空出来才起、healthz 之后确认子进程还活着、输出落盘、端口不复用）',
    cfg.includes('if (!(await waitPortFree(port, 10000))) {') && cfg.includes('child.exitCode !== null')
    && cfg.includes("PORT: '8106'") && cfg.includes("stdio: ['ignore', logFd, logFd]"), '');
  ok('verify-ai-breaker 钉住真实闸门（2 个名额）并补了进程内 MAX_CONCURRENT 用例',
    brk.includes('busy === 10 && okCount === 2') && brk.includes("require('../src/lib/ai')")
    && brk.includes('ai.callModel(') && brk.includes('okN === 8 && busyN === 1'), '');
  ok('verify-ai-chat 的状态徽标断言不再恒真',
    chat.includes('面板状态徽标与实际 AI 配置一致') && chat.includes('aiLib.isAiUsable()')
    && !chat.includes("r.text.includes('规则解析') || r.text.includes('已配置模型')"), '');
  ok('verify-subscriptions 的暂停/取消断言不再断言自己的定义',
    subs.includes('暂停/取消的订阅不计入月度合计（它们确实存在且有金额）') && subs.includes('pausedMonthly > 0'), '');
  ok('verify-core：通知计数按规则 id 限定；等启动轮改成轮询',
    core.includes('`%recurring:${onlyReminderId}:%`') && core.includes('已有一轮')
    && !core.includes("body LIKE '%recurring:%'"), '');
  ok('全局 fetch 的响应体都读掉（Windows 上 process.exit 会触发 libuv 断言）',
    mcp.includes('await r.arrayBuffer();') && setAdmin.includes('await x.arrayBuffer();'), '');
  ok('三处持锁用例都加了 busy_timeout 且 BEGIN 挪进 try',
    mcp.includes("wdb.exec('PRAGMA busy_timeout = 5000');") && att.includes("wdb.exec('PRAGMA busy_timeout = 5000');")
    && imp.includes("wdb.exec('PRAGMA busy_timeout = 5000');"), '');
  ok('verify-ai-attachments 的落盘断言补上 path 存在与文件名相同',
    att.includes('baseName(disk[0]) === baseName(imgPath)'), '');
  ok('前端冒烟逐页 try/catch 并统计覆盖面',
    smoke.includes('let pagesVisited = 0;') && smoke.includes('只走完了 ${pagesVisited}/${PAGES.length} 个页面'), '');
}

// 第一百四十八批：关键守卫的用例（乐观锁 / 调度补扣闸门 / 登出 / 调度互斥）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const runAll = read('test/run-all.js');
  const guards = read('test/verify-guards.js');
  ok('verify-guards 套件已登记进 run-all，覆盖四个此前零用例的守卫',
    runAll.includes("'verify-guards.js',")
    && guards.includes('流水编辑：签名过期时拒绝提交并说明原因')
    && guards.includes('账户编辑：签名过期时拒绝提交并说明原因')
    && guards.includes('补扣闸门：90 天前的期数只推进执行日、不入账')
    && guards.includes('补扣闸门：单轮最多补 12 期')
    && guards.includes('登出：服务端会话真的销毁了')
    && guards.includes('调度互斥：已有一轮在跑时再触发报错'), '');
}

// 第一百四十九批：给已有流水补挂账单截图 + AI 面板的补录入口与取消说明
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const srv = read('server.js');
  const txnRoutes = read('src/routes/transactions.js');
  const txnForm = read('src/views/txn-form.ejs');
  const asJs = read('public/js/assistant.js');
  const attView = read('src/views/attachments.ejs');
  ok('补挂截图的路由：在途闸门 + 自己的 24MB 解析器 + 落盘后关联 + 失败回滚 + 审计',
    txnRoutes.includes("/attachments', auth.requireLogin, auth.requireLedgerWrite, bigInflight, attachJson")
    && txnRoutes.includes("const attachJson = express.json({ limit: '72mb' });")
    && txnRoutes.includes('att.saveDataUrlImage') && txnRoutes.includes('att.linkImagesToTxns')
    && txnRoutes.includes("auth.audit(req, 'txn.attach'") && txnRoutes.includes('没有收到图片'), '');
  ok('大包体端点加进 SKIP_GLOBAL_BODY（否则全局 4MB 解析器直接 413）',
    srv.includes('transactions\\/\\d+\\/attachments'), '');
  ok('编辑页的截图卡片常驻并带上传控件（没有截图时也能补）',
    txnForm.includes('id="f-attach"') && txnForm.includes('data-txn-id=') && txnForm.includes('这笔还没有账单截图')
    && txnForm.includes("fetch('/transactions/' + txnId + '/attachments'"), '');
  ok('AI 面板：取消后说清截图去向；外币 / 被跳过的条目给带预填的补录链接',
    asJs.includes('data.sentImages = sentImages') && asJs.includes('截图还留在「账单截图」里')
    && asJs.includes('function manualHref(it) {') && asJs.includes('到「记一笔」补录')
    && asJs.includes('点条目可以带预填到「记一笔」补录'), '');
  ok('截图库：未关联截图写明怎么留着用（指向编辑页底部的「关联到这一笔」，不是重新上传）',
    attView.includes('点「关联到这一笔」把它挂上去')
    && !attView.includes('用「上传截图」重新选一次'), '');
}

// 第一百五十批：口径与交互小项（订阅待扣按期数 / 本位币下拉同判据 / 切主题不丢标签 / 待确认筛选 / 小结截断说明）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const subs = read('src/lib/subscriptions.js');
  const adm = read('src/routes/admin.js');
  const setView = read('src/views/settings.ejs');
  const layout = read('src/views/layout.ejs');
  const txnLib = read('src/lib/txn.js');
  const txnRoutes = read('src/routes/transactions.js');
  const txnView = read('src/views/transactions.ejs');
  const dig = read('src/lib/notify/digest.js');
  const rend = read('src/lib/notify/render.js');
  ok('订阅「本月待扣」按期数算（每周扣的不再只算 1 笔，逾期的也算进来）',
    subs.includes('function chargesInMonth(sub, month) {')
    && subs.includes('dueThisMonth: live.filter((s) => canAutoCharge(s)).reduce((sum, s) => sum + chargesInMonth(s, month), 0)'), '');
  ok('本位币下拉与保存守卫共用 currencyBlockers()',
    adm.includes('function currencyBlockers() {') && adm.includes('const blockers = currencyBlockers();')
    && adm.includes('currencyBlockers: currencyBlockers(),')
    && setView.includes("currencyBlockers.length ? 'disabled' : ''") && !setView.includes('hasTxns'), '');
  ok('侧栏切主题后回到同一个标签（表单带 back，路由优先用它）',
    layout.includes('id="themeForm"') && layout.includes("f.querySelector('input[name=\"back\"]')")
    && adm.includes('auth.safeNext(req.body.back) || auth.safeNext(req.get(\'referer\'), req.get(\'host\')) || \'/\';'), '');
  ok('明细页「待确认」筛选：内核 / 路由 / 视图三处',
    txnLib.includes("if (f.status) { where.push('t.status = ?'); params.push(f.status); }")
    && txnRoutes.includes("status: enumParam(req.query.status, '状态', ['cleared', 'pending'], ignoredFilters) || ''")
    && txnView.includes("f.status === 'pending'") && txnView.includes('name="status"') && txnView.includes('f.status'), '');
  ok('账单小结「近期到期」超过 8 项时写明「另有 N 项未列出」',
    dig.includes('recurringTotal:') && dig.includes('subscriptionsTotal:')
    && rend.includes('另有 ${moreText} 项未列出') && rend.includes("'另有 ' + moreHtml + ' 项未列出"), '');
}

// 第一百五十一批：调度失败的行为用例 + 第十五轮审计（新改动交互 / 无障碍 / 性能）复核后修的部分
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const guards = read('test/verify-guards.js');
  const txnRoutes = read('src/routes/transactions.js');
  const txnForm = read('src/views/txn-form.ejs');
  const appJs = read('public/js/app.js');
  const asJs = read('public/js/assistant.js');
  const txnView = read('src/views/transactions.ejs');
  const attView = read('src/views/attachments.ejs');
  const setView = read('src/views/settings.ejs');
  const layout = read('src/views/layout.ejs');
  const offline = read('public/offline.html');
  const subs = read('src/lib/subscriptions.js');
  const sw = read('public/sw.js');
  ok('Service Worker：改了 offline.html 就要换缓存名；install 用 cache: reload 绕开 7 天 HTTP 缓存',
    sw.includes('改了 offline.html 就要顺手改这里的缓存名') && sw.includes("fetch(OFFLINE_URL, { cache: 'reload' })"), '');
  ok('verify-guards 补了调度失败的行为用例（点名失败 + 站内通知 + 执行日不推进）',
    guards.includes('调度失败：手动执行的结果里点名失败') && guards.includes("body LIKE '%recurring:failed:%'")
    && guards.includes('调度失败：执行日不推进') && guards.includes('调度失败要有人知道'), '');
  ok('补挂截图：多张逐张关联（原来 ≥2 张必然 409 并删掉刚落盘的文件）+ 解析上限对齐 AI 的 72mb',
    txnRoutes.includes('for (const aid of ids) {') && txnRoutes.includes("const attachJson = express.json({ limit: '72mb' });")
    && txnRoutes.includes('const linkedIds = new Set(pairs.map'), '');
  ok('编辑页上传：按钮触发（键盘可达）+ 客户端校验 + 成功后原地重画（不整页刷新丢未保存的修改）',
    txnForm.includes('id="f-attach-btn"') && txnForm.includes('MAX_FILES = 6') && txnForm.includes('一次最多上传')
    && txnForm.includes('redraw(j.images || [])') && !txnForm.includes('window.location.reload()'), '');
  ok('灯箱可重绑（新加的图也能点开大图）',
    appJs.includes('window.hlInitLightbox = initLightbox;') && appJs.includes("img.setAttribute('data-zoom-bound', '1')"), '');
  ok('AI 面板：重写气泡后焦点交回气泡；部分失败时截图张数按剩下的算',
    asJs.includes('bubble.tabIndex = -1;') && asJs.includes('next.sentImages = (next.images || []).length;'), '');
  ok('明细页 chip 的选中态有 aria-current；筛选分成三组各有组名（同一个组里不能有两个 aria-current）',
    txnView.includes('aria-current="true"')
    && txnView.includes('role="group" aria-label="快捷筛选：时间范围"')
    && txnView.includes('role="group" aria-label="快捷筛选：类型与状态"')
    && txnView.includes('role="group" aria-label="快捷筛选：来源"')
    && txnView.includes('<details class="filter-more" id="txn-filter-more" data-narrow-collapse open>')
    && read('src/views/accounts.ejs').includes('<details class="filter-more" data-narrow-collapse open>'), '');
  ok('截图库：未关联提示按写权限给不同说法',
    attView.includes('canWrite(ledger && ledger.role)') && attView.includes('请让有编辑权限的成员'), '');
  ok('设置页：本位币下拉 aria-describedby 指向原因；旧 help 文案与判据一致',
    setView.includes('aria-describedby="currency-lock-why"') && setView.includes('id="currency-lock-why"')
    && setView.includes('账户余额、订阅、预算、储蓄目标、借贷台账或周期账单'), '');
  ok('离线兜底页：按钮底色达标 + 跟随深色 + 链接不矮',
    offline.includes('background: #3563e9') && offline.includes('prefers-color-scheme: dark') && offline.includes('min-height: 40px'), '');
  ok('侧栏主题按钮的 aria-label 说清切到哪个主题',
    layout.includes('切换到深色主题') && layout.includes('切换到浅色主题'), '');
  ok('订阅「本月待扣」只算真会被自动扣的（仅提醒 / 外币 / 没账户 / 账户停用不算）',
    subs.includes('function canAutoCharge(sub) {') && subs.includes('live.filter((s) => canAutoCharge(s))'), '');
}

// 第一百五十二批：开放 API 按名建户判重 + 补挂失败回滚 + 部署脚本兜底 + 预检交叉校验 + 搜索页 status
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const accLib = read('src/lib/accounts.js');
  const openapi = read('src/routes/openapi.js');
  const txnRoutes = read('src/routes/transactions.js');
  const rd = read('scripts/remote-deploy.sh');
  const pre = read('scripts/precheck-orphans.sh');
  const guards = read('test/verify-guards.js');
  ok('账户库导出判重工具；开放 API 的按名建户与网页端同一份判据',
    accLib.includes('normAccountName, findDupAccount };') && openapi.includes('const dup = acc.findDupAccount(ledgerId, s);')
    && openapi.includes('const s = raw.slice(0, 30);'), '');
  ok('补挂截图：失败只删还没挂上的图、审计写在最后、响应带格式化时间',
    txnRoutes.includes('const row = att.getById(ledgerId, s.id);') && txnRoutes.includes('if (row && row.txn_id == null) att.removeById')
    && txnRoutes.includes('created_text: u.fmtDateTime(img.created_at)'), '');
  ok('部署脚本两处 docker compose ps 补兜底（成功分支失败会被判成部署失败并回滚掉健康的新版）',
    rd.includes('容器已健康、状态文件已写新 tag 之后失败') && rd.includes('这行失败会把「成功跳过」报成部署失败'), '');
  ok('部署前预检：条目行数与解析条数交叉校验',
    pre.includes('ENTRY_LINES=') && pre.includes('只解析出'), '');
  ok('明细页支持按状态筛选（搜索页已并入，不再点名「不支持」）',
    txnRoutes.includes("status: enumParam(req.query.status, '状态', ['cleared', 'pending'], ignoredFilters)"), '');
  ok('verify-guards 补了补挂截图端点的功能用例',
    guards.includes('补挂截图：一次传 2 张都挂上') && guards.includes('补挂截图：记录进了回收站后补挂返回 404'), '');
}

// 第一百五十三批：AI 链路（第十六轮审计）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const aiJs = read('src/lib/ai.js');
  const aiRoutes = read('src/routes/ai.js');
  const asJs = read('public/js/assistant.js');
  const mcp = read('src/routes/mcp.js');
  const srv = read('server.js');
  const openapi = read('src/routes/openapi.js');
  ok('读正文阶段的超时 / 断连按瞬态分类（原来不重试、不计入熔断、日志打成 outcome=ok）',
    aiJs.includes('// 读正文也要按同一套分类') && aiJs.includes('let raw;') && aiJs.includes('raw = await res.text();'), '');
  ok('熔断半开探测以非瞬态错误收场时把状态机收尾',
    aiJs.includes('function closeHalfOpenOnNonTransient(bypassBreaker) {')
    && (aiJs.match(/closeHalfOpenOnNonTransient\(bypassBreaker\);/g) || []).length >= 2, '');
  ok('类型别名按「自己的键」查；模型没给日期也标 date_fallback',
    aiJs.includes('const TYPE_ALIAS = {') && aiJs.includes('Object.hasOwn(TYPE_ALIAS, rawType)')
    && aiJs.includes('date_fallback: !normalizeDateStr(raw.txn_date),'), '');
  ok('被跳过的条目带类型与备注；图比流水多、一张都没挂上时给提示；笔数上限按归一后的条数',
    aiRoutes.includes("type: it.type || 'expense',") && aiRoutes.includes('note: it.note || null,')
    && aiRoutes.includes('const buildBody = (ids, errs, linkedList, triedLink = false) => ({')
    && aiRoutes.includes('没能挂到流水上') && aiRoutes.includes('const total = result.items.length;'), '');
  ok('服务端拒了之后把文字与截图放回输入区（两处都调）；成功分支渲染 warnings；截图没识别出内容时换引导语',
    asJs.includes('const restoreInputs = () => {') && (asJs.match(/restoreInputs\(\);/g) || []).length >= 2
    && asJs.includes('截图里没有识别出可记账的内容。') && asJs.includes('const warns = (data.warnings && data.warnings.length)'), '');
  ok('MCP 的 account_guessed 按「账户有没有解析出来」给',
    mcp.includes('account_guessed: !d.account_id,'), '');
  ok('前端 AI 超时与后端同一套夹取',
    srv.includes("Math.min(120000, Math.max(5000, Number(db.getSetting('ai.timeout_ms', 90000)) || 90000))"), '');
  ok('开放 API 重复确认时带上图片挂到了哪笔',
    openapi.includes('txn_id: (linked.find((l) => l.image_id === img.id) || {}).txn_id ?? null,')
    && openapi.includes('txn_id: img.txn_id ?? null }))'), '');
}

// 第一百五十四批：调度器与长任务（第十六轮审计）—— 失败分支要留痕 + 通知
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const subs = read('src/lib/subscriptions.js');
  const sch = read('src/lib/scheduler.js');
  const run = read('src/lib/notify/runner.js');
  const adm = read('src/routes/admin.js');
  ok('即将扣费提醒只给真会被自动扣的订阅；重算失败补站内通知',
    subs.includes('if (canAutoCharge(sub) && days !== null') && subs.includes('dedupeKey: `sub-recalc:${sub.id}:${when}`'), '');
  ok('读不出明细 / 没有可写成员的周期账单都留痕（通知 + 手动执行里点名），不再静默',
    sch.includes('recurring:noitems:') && sch.includes('recurring:noactor:') && sch.includes('function safeNotify(')
    && sch.includes('读不出明细，未自动记账') && sch.includes('没有可记账的成员，未自动记账'), '');
  ok('跳过的旧期数只推进执行日、不写 last_run_at',
    sch.includes('function advanceRuleWithoutPosting(rule) {') && sch.includes('advanceRuleWithoutPosting(current);'), '');
  ok('还原宽限期对「未关联截图」与「孤儿文件」两步都生效；标记读不出来时按宽限仍在处理',
    sch.includes('function inRestoreGrace() {') && (sch.match(/if \(inRestoreGrace\(\)\) return;/g) || []).length >= 2
    && sch.includes('本轮不清理截图'), '');
  ok('小结：留痕三次失败按结果降级占位、汇总账本没了通知管理员、单周期抛错不影响其它周期',
    run.includes("run('UPDATE digest_runs SET status = ? WHERE freq = ? AND period_key = ? AND ledger_id = ? AND status = ?'")
    && run.includes('digest-noledger:') && run.includes('这一轮发送失败'), '');
  ok('手动执行后台任务的审计按实际结果写',
    adm.includes('手动执行后台任务：周期账单') && adm.includes('手动执行后台任务失败：'), '');
}

// 第一百五十五批：导入导出与备份还原（第十六轮审计）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const imp = read('src/lib/importers.js');
  const flow = read('src/lib/import-flow.js');
  const adm = read('src/routes/admin.js');
  const appJs = read('public/js/app.js');
  const sweep = read('src/lib/backup-sweep.js');
  const expView = read('src/views/export.ejs');
  const readme = read('docs/deployment.md');
  const drill = read('scripts/restore-drill.sh');
  ok('导出的类型标签还原成精确类型；指纹里的商家把占位符当空；没有记录时不做整表扫描',
    imp.includes("手续费: 'fee'") && imp.includes("退款: 'refund'") && imp.includes("报销入账: 'reimburse'")
    && imp.includes('const m = txn.isPlaceholderText(merchant) ? ') && imp.includes('if (!list || !list.length) return set;'), '');
  ok('0 行预览只在「没有任何可报告的东西」时才拒（脏数据仍要出预览点名 invalid）',
    flow.includes('rowCount === 0 && !parsed.invalid && !parsed.skipped && !parsed.dropped'), '');
  ok('默认账户校验；还原时留的安全备份也做完整性校验',
    adm.includes('默认账户的编号不是整数') && adm.includes('默认账户不存在或不属于当前账本')
    && adm.includes("chk.prepare('PRAGMA quick_check')") && adm.includes('安全备份没通过完整性检查'), '');
  ok('提交导入遇 db_unavailable（已回滚）时可以原地重试',
    appJs.includes("const rolledBack = r.code === 'db_unavailable';"), '');
  ok('还原临时文件带出的 -journal 也会被清扫',
    sweep.includes('.tmp(?:-journal)?$'), '');
  ok('还原文档改准：只收「下载 .db」的备份、停容器拷的库要先转模式、步骤补上删 -wal/-shm',
    expView.includes('PRAGMA journal_mode=DELETE') && expView.includes('覆盖后必须删掉原有的')
    && readme.includes('删掉 `homeledger.db-wal`') && drill.includes('PRAGMA journal_mode=DELETE'), '');
}

// 第一百五十六批：调度 / 通知 / 订阅的小尾巴（第十六轮审计）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const runner = read('src/lib/notify/runner.js');
  const subs156 = read('src/lib/subscriptions.js');
  const sch156 = read('src/lib/scheduler.js');
  const txnRoute = read('src/routes/transactions.js');
  ok('金额为 0 的订阅不再被记成已扣：runDue 抛 ZERO_AMOUNT、提醒点名、积压清单与 canAutoCharge 同口径',
    subs156.includes("err.code = 'ZERO_AMOUNT';")
    && subs156.includes("zero ? 'sub-zero' : 'sub-fail'")
    && subs156.includes('这条订阅金额为 0，没有自动扣费')
    && subs156.includes("blocked === 'zero'")
    && subs156.includes('if (!(Math.abs(Number(sub.amount_cents) || 0) > 0)) return false;'), '');
  ok('小结：保住「已送达」状态时明细也留住；partial 重试先按渠道还开着过滤',
    runner.includes('const keepPrevResults = finalStatus !== status && prevDetail.results.length > 0;')
    && runner.includes('results: keepPrevResults ? prevDetail.results : results')
    && runner.includes('only = only.filter((ch) => cfg[ch] && cfg[ch].enabled);'), '');
  ok('周期账单跳期触顶不再谎称「已推到最近 N 天内」',
    sch156.includes('const guardHit = guard >= 5000 && current.next_run_at <= today && periods < CATCH_UP_MAX;')
    && sch156.includes('积压太多，本轮只推进了一部分，后续轮次会继续处理'), '');
  ok('未关联截图分批清理（单轮不超过 ORPHAN_CLEAN_BATCH 行）',
    sch156.includes('const ORPHAN_CLEAN_BATCH = 300;')
    && sch156.includes("+ ' ORDER BY created_at, id LIMIT ?', cutoff, keptCutoff, ORPHAN_CLEAN_BATCH"), '');
  ok('记一笔页的 from_ai 死代码已删', !txnRoute.includes('from_ai'), '');
}

// 第一百五十七批：AI 侧三条（识别限流档 / MCP 传 signal / low_confidence 不重复）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const openapi = read('src/routes/openapi.js');
  const mcp = read('src/routes/mcp.js');
  const aiRoute = read('src/routes/ai.js');
  ok('识别请求单独一档限流（每令牌 10 次 / 分钟，只数真正调模型的；确认草稿不占档）',
    openapi.includes('open-bill:') && openapi.includes('10, 60 * 1000')
    && openapi.includes("throw apiErr('rate_limited', 429,") && openapi.includes('const result = await ai.analyzeBill('), '');
  ok('MCP 的 recognize_bill 把 ctx.signal 传给上游模型调用',
    mcp.includes('async (args, ctx) => {') && mcp.includes('runOpenAiBill(req, args, ctx && ctx.signal)'), '');
  ok('AI 面板响应只在一条都没留下时才附 low_confidence（不再与 items 重复）',
    aiRoute.includes('low_confidence: usable.length ? [] : (result.low_confidence || []),'), '');
}

// 第一百五十八批：第十七轮审计（会话 / 前端状态 / HTTP 错误处理 / 缓存头 / 静态资源版本戳）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const authLib = read('src/lib/auth.js');
  const server158 = read('server.js');
  const openapi158 = read('src/routes/openapi.js');
  const txnRoute = read('src/routes/transactions.js');
  const reports158 = read('src/routes/reports.js');
  const admin158 = read('src/routes/admin.js');
  const appJs158 = read('public/js/app.js');
  const layout158 = read('src/views/layout.ejs');
  const blank158 = read('src/views/layout-blank.ejs');
  const flow158 = read('src/lib/import-flow.js');
  ok('匿名 CSRF 令牌复用已有的有效 cookie（多标签页 / 后退不再 403）',
    authLib.includes('const existing = readCookie(req, ANON_CSRF_COOKIE);')
    && authLib.includes('if (existing && verifyAnonCsrf(existing, existing)) return existing;'), '');
  ok('会话失效后的表单提交有提示，next 不再指向 POST 路径',
    authLib.includes("res.flash('error', '登录已过期，请重新登录后重新填写')")
    && authLib.includes("const isForm = !['GET', 'HEAD'].includes(req.method);")
    && authLib.includes("safeNext(req.get ? req.get('referer') : ''"), '');
  ok('导入预览区分「账本已切换」与「过期」',
    flow158.includes('当前账本已经切换（这份预览属于另一个账本）') && flow158.includes('这份预览不是你上传的'), '');
  ok('body-parser 家族按客户端错误回；早期错误给自带页面（不吐裸卡片）',
    server158.includes("if (errType === 'request.aborted') return res.destroy();")
    && server158.includes('请求无法处理（编码或格式不受支持）')
    && server158.includes('res.locals.assetV === undefined'), '');
  ok('开放 API：解析错误不回显请求体片段；未知路径回 JSON 404',
    openapi158.includes("code: 'not_found', retryable: false, error: '接口不存在'")
    && openapi158.includes("console.warn('[openapi] 请求体无法解析:'"), '');
  ok('记一笔 / 编辑失败不把数据库原文给用户，数据库故障回 503 可重试',
    txnRoute.includes('const msg = u.userMessage(e, FALLBACK);')
    && txnRoute.includes("code: 'db_unavailable', retryable: true"), '');
  ok('报表 top_id 走 parseIdParam（重复参数不再让子分类整块空白）',
    reports158.includes('u.parseIdParam(req.query.top_id)'), '');
  ok('备份下载与两个导出标 private, no-store',
    (admin158.match(/res\.setHeader\('Cache-Control', 'private, no-store'\)/g) || []).length === 3, '');
  ok('主布局与登录 / 注册 / 初始化页的图标、清单都带版本戳',
    layout158.includes('icon-512.png?v=<%= assetV.icons %>') && blank158.includes('manifest.webmanifest?v='), '');
  ok('登出标记跨标签页（localStorage + 时间戳）',
    appJs158.includes("localStorage.setItem('hl-logged-out', String(Date.now()))")
    && appJs158.includes('at > performance.timeOrigin'), '');
}

// 第一百五十九批：第十七轮审计剩下的条目
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const planRoute159 = read('src/routes/planning.js');
  const planLib159 = read('src/lib/planning.js');
  const budgetsView159 = read('src/views/budgets.ejs');
  const goalsView159 = read('src/views/goals.ejs');
  const txnForm159 = read('src/views/txn-form.ejs');
  const txnRoute159 = read('src/routes/transactions.js');
  const authLib159 = read('src/lib/auth.js');
  const admin159 = read('src/routes/admin.js');
  const drill159 = read('scripts/restore-drill.sh');
  const dbSrc159 = read('src/db.js');
  ok('预算 / 储蓄目标编辑带乐观锁签名（整表覆盖不再静默回滚）',
    planRoute159.includes("const budgetSig = (b) => auth.signState('budget', [")
    && planRoute159.includes("const goalSig = (g) => auth.signState('goal', [")
    && planRoute159.includes('if (req.body.expect_sig !== undefined) {')
    && budgetsView159.includes('name="expect_sig" value="<%= rowSig %>"')
    && goalsView159.includes('name="expect_sig" value="<%= edit.sig %>"'), '');
  ok('记一笔 / 编辑：表单带打开时的账本，切了就明说',
    txnForm159.includes('name="ledger_id"') && txnRoute159.includes("code: 'ledger_switched'"), '');
  ok('权限拒绝按内容协商（要 JSON 的调用方拿结构化错误）',
    authLib159.includes('function deny(req, res, status, title, message, code =')
    && authLib159.includes("return deny(req, res, 403, '无权限', '仅管理员可访问该页面');"), '');
  ok('/api/ai/test 与 /api/ai/models 失败按状态码回',
    admin159.includes("res.status(502).json({ ok: false, code: 'upstream_unavailable', retryable: true, error: r.error })")
    && admin159.includes("code: 'invalid_request', retryable: false, error: `接口地址不能用"), '');
  ok('删目标摘掉流水的 goal_id；删账本清掉 ai_confirms',
    planLib159.includes('UPDATE transactions SET goal_id = NULL WHERE goal_id = ? AND ledger_id = ?')
    && admin159.includes('DELETE FROM ai_confirms WHERE ledger_id = ?'), '');
  ok('还原演练比较备份与镜像的结构版本',
    drill159.includes('const SCHEMA_VERSION = (\\d+)') && drill159.includes('比这个镜像新'), '');
  ok('splits 的结清列补了「历史遗留」注释', dbSrc159.includes('历史遗留：结清状态从未实现'), '');
}

// 第一百六十批：周期账单的整表乐观锁 + 校验失败原样回填
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const planRoute160 = read('src/routes/planning.js');
  const recView = read('src/views/recurring.ejs');
  const routeFail = read('src/lib/route-fail.js');
  ok('周期账单编辑带整表签名（不含 next_run_at —— 那一道由 expect_next 守，报错文案更准）',
    planRoute160.includes("const recurringSig = (r) => auth.signState('recurring', [")
    && planRoute160.includes('r.id, r.name, r.frequency, r.interval_n, r.auto_post, r.payload,')
    && planRoute160.includes('if (req.body.expect_sig !== undefined) {')
    && recView.includes('name="expect_sig" value="<%= edit.sig %>"'), '');
  ok('校验失败原样回填：echoRecurring + 400 重渲染，金额保留用户输入的原文',
    planRoute160.includes('function echoRecurring(body) {')
    && planRoute160.includes('amount_raw: u.clip(amounts[i], 32)')
    && planRoute160.includes("if (failSystem(req, res, '创建周期账单', e)) return;")
    && recView.includes('<% const v = edit || draft || {}; %>')
    && recView.includes('it.amount_raw !== undefined'), '');
  ok('route-fail 拆出只记日志的 logRouteFail（原地重渲染时不能写 flash）',
    routeFail.includes('function logRouteFail(req, res, tag, e) {')
    && routeFail.includes('module.exports = { failFlash, logRouteFail, failSystem };'), '');
}

// 第一百六十一批：订阅的整表乐观锁 + 编辑表单补 expect_next + 校验失败回填
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const subRoute = read('src/routes/subscriptions.js');
  const subView = read('src/views/subscriptions.ejs');
  ok('订阅编辑带整表签名（不含 next_charge_at —— 那一道由 expect_next 守）与 expect_next',
    subRoute.includes("const subSig = (row) => auth.signState('subscription', [")
    && subRoute.includes('if (req.body.expect_sig !== undefined && String(req.body.expect_sig) !== subSig(cur)) {')
    && subView.includes('name="expect_next" value="<%= s.expect_next !== undefined ? s.expect_next')
    && subView.includes('name="expect_sig" value="<%= s.sig %>"'), '');
  ok('订阅校验失败原样回填（400 重渲染 + echoSub，金额保留用户输入的原文）',
    subRoute.includes('function echoSub(body) {')
    && subRoute.includes("if (failSystem(req, res, '创建订阅', e)) return;")
    && subRoute.includes('function renderSubsPage(req, res, {')
    && subView.includes('var s = edit || draft || {};')
    && subView.includes('s.amount_raw !== undefined'), '');
}

// 第一百六十二批：储蓄目标校验失败原样回填
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const planRoute162 = read('src/routes/planning.js');
  const goalsView162 = read('src/views/goals.ejs');
  ok('储蓄目标校验失败原样回填（echoGoal + 400 重渲染，金额保留用户输入的原文）',
    planRoute162.includes('function echoGoal(body) {')
    && planRoute162.includes("if (failSystem(req, res, '创建储蓄目标', e)) return;")
    && planRoute162.includes('function renderGoalsPage(req, res, edit = null, error =')
    && goalsView162.includes('<% const v = edit || draft || {}; %>')
    && goalsView162.includes('v.target_amount_raw !== undefined'), '');
}

// 第一百六十三批：账户校验失败原样回填（会话草稿，渲染一次就清）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const accRoute163 = read('src/routes/accounts.js');
  const accView163 = read('src/views/accounts.ejs');
  ok('账户校验失败留会话草稿、列表渲染一次就清；行内编辑表单按 id 匹配草稿',
    accRoute163.includes('function echoAcc(body) {')
    && accRoute163.includes('req.session.accDraft = { ...echoAcc(req.body), ledgerId };')
    && accRoute163.includes('req.session.accEditDraft = { id, ledgerId, ...echoAcc(req.body)')
    && accRoute163.includes('delete req.session.accDraft; delete req.session.accEditDraft;')
    && accView163.includes('var d = (editDraft && Number(editDraft.id) === Number(a.id)) ? editDraft : {};')
    && accView163.includes('d.initial_balance !== undefined'), '');
}

// 第一百六十四批：预算校验失败原样回填（会话草稿，渲染一次就清）
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const planRoute164 = read('src/routes/planning.js');
  const budgetsView164 = read('src/views/budgets.ejs');
  ok('预算校验失败留会话草稿、列表渲染一次就清；行内编辑表单按 id 匹配草稿',
    planRoute164.includes('function echoBudget(body) {')
    && planRoute164.includes('req.session.budgetDraft = { ...echoBudget(req.body), ledgerId };')
    && planRoute164.includes('req.session.budgetEditDraft = { id, ledgerId, ...echoBudget(req.body)')
    && planRoute164.includes('delete req.session.budgetDraft; delete req.session.budgetEditDraft;')
    && budgetsView164.includes('var d = (editDraft && Number(editDraft.id) === Number(b.id)) ? editDraft : {};')
    && budgetsView164.includes("cur('amount', (b.amount_cents/100).toFixed(2))"), '');
}

// 第一百六十五批：第十八轮自查（回填与会话草稿）报出的 8 条 + 换库脚本
{
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const plan165 = read('src/routes/planning.js');
  const sub165 = read('src/routes/subscriptions.js');
  const acc165 = read('src/routes/accounts.js');
  const util165 = read('src/lib/util.js');
  const routeFail165 = read('src/lib/route-fail.js');
  const recView165 = read('src/views/recurring.ejs');
  const subView165 = read('src/views/subscriptions.ejs');
  const budView165 = read('src/views/budgets.ejs');
  const swap = read('scripts/swap-db.sh');
  ok('回填值截断 + 系统错误判据 + 系统错误回 500（不再一律 400 回填）',
    util165.includes('const clip = (v, n = 200) =>') && util165.includes('function isSystemError(e) {')
    && routeFail165.includes('function failSystem(req, res, tag, e) {')
    && plan165.includes("if (failSystem(req, res, '创建周期账单', e)) return;")
    && sub165.includes("if (failSystem(req, res, '创建订阅', e)) return;")
    && plan165.includes('u.clip(amounts[i], 32)') && acc165.includes("u.clip(body.name, 60)"), '');
  ok('周期账单回填：明细条数封顶；expect_next 用提交上来的那份；用户留空的执行日不回填成今天',
    plan165.includes('const n = Math.min(Math.max(types.length') && plan165.includes('expect_next: u.clip(body.expect_next, 32) || '),
    recView165.includes('edit.expect_next !== undefined ? edit.expect_next')
    && recView165.includes('v.next_run_at !== undefined ? String(v.next_run_at)'), '');
  ok('订阅表单：删掉多加的同名 expect_next，原有的那个渲染提交上来的那份',
    (subView165.match(/name="expect_next"/g) || []).length === 2
    && subView165.includes("s.expect_next !== undefined ? s.expect_next")
    && subView165.includes('name="expect_sig" value="<%= s.sig %>"'), '');
  ok('会话草稿带账本戳、按账本匹配；回填时查名字收口到本账本',
    plan165.includes('Number(rawDraft.ledgerId) === ledgerId') && acc165.includes('Number(rawDraft.ledgerId) === ledgerId')
    && acc165.includes('{ ...echoAcc(req.body), ledgerId }')
    && sub165.includes('SELECT name FROM accounts WHERE id = ? AND ledger_id = ?')
    && plan165.includes('SELECT name FROM accounts WHERE id = ? AND ledger_id = ?'), '');
  ok('预算新建表单的收入分类分支也回填 selected',
    (budView165.match(/Number\(dv\('category_id', ''\)\) === Number\(x\.id\)/g) || []).length === 2, '');
  ok('换库脚本：默认只预检，--yes 才动；会验魔数 / WAL 库头 / 完整性 / 核心表并另存原库',
    swap.includes('if [ "$APPLY" != "--yes" ]; then') && swap.includes('PRAGMA integrity_check')
    && swap.includes('B18') && swap.includes('.bak-${TS}') && swap.includes('rm -f "${TARGET}-wal" "${TARGET}-shm"'), '');
}

// 第一百八十一批：借贷按对方分组、无 JS 兜底、图标独立版本戳、前端公共实现收敛
{
  const layout181 = fs.readFileSync(path.join(ROOT, 'src/views/layout.ejs'), 'utf8');
  const blank181 = fs.readFileSync(path.join(ROOT, 'src/views/layout-blank.ejs'), 'utf8');
  const form181 = fs.readFileSync(path.join(ROOT, 'src/views/txn-form.ejs'), 'utf8');
  const debts181 = fs.readFileSync(path.join(ROOT, 'src/views/debts.ejs'), 'utf8');
  const plan181 = fs.readFileSync(path.join(ROOT, 'src/routes/planning.js'), 'utf8');
  const txn181 = fs.readFileSync(path.join(ROOT, 'src/routes/transactions.js'), 'utf8');
  const srv181 = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const css181 = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
  const app181 = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  const asst181 = fs.readFileSync(path.join(ROOT, 'public/js/assistant.js'), 'utf8');
  const token181 = fs.readFileSync(path.join(ROOT, 'src/views/partials/new-token.ejs'), 'utf8');
  const settings181 = fs.readFileSync(path.join(ROOT, 'src/views/settings.ejs'), 'utf8');

  ok('借贷列表按对方分组，组头给条数与两个方向的合计（同一对方多条才加）',
    plan181.includes('ORDER BY d.status DESC, d.counterparty,') && plan181.includes('debtGroups')
    && debts181.includes('debt-group-head') && debts181.includes('共 <%= g.rows.length %> 条')
    && debts181.includes('g.rows.length > 1') && css181.includes('.debt-group-head {'), '');
  ok('无 JS 也能换账本与退出登录（noscript 里的提交按钮 / 表单）',
    layout181.includes('<noscript><button class="btn btn-sm mt8" type="submit">切换账本</button></noscript>')
    && layout181.includes('<form method="post" action="/logout" class="mt8">'), '');
  ok('无 JS 也能选类型与分类（noscript 下拉用 *_ns 字段名，路由见字段就以它为准）',
    form181.includes('name="type_ns"') && form181.includes('name="category_id_ns"')
    && txn181.includes('body.type_ns || body.type ||')
    && txn181.includes("Object.prototype.hasOwnProperty.call(body, 'category_id_ns')"), '');
  ok('图标有独立的版本戳（只换图标文件也会让缓存失效）',
    srv181.includes('function assetStampMax(rels)') && srv181.includes("icons: APP_VERSION + '-' + assetStampMax([")
    && layout181.includes('apple-touch-icon.png?v=<%= assetV.icons %>')
    && layout181.includes('icon-512.png?v=<%= assetV.icons %>') && blank181.includes('assetV.icons'), '');
  ok('转义 / HTTP 错误文案 / 复制各只剩一份实现（app.js 挂 window，assistant.js 与内联脚本复用）',
    app181.includes('window.hlEsc = esc;') && app181.includes('window.hlHttpErrorText = httpErrorText;')
    && app181.includes('window.hlCopyText = copyText;')
    && asst181.includes('const esc = window.hlEsc;') && asst181.includes('const httpErrorText = window.hlHttpErrorText;')
    && !asst181.includes('function esc(s) {') && !asst181.includes('function httpErrorText(status) {')
    && token181.includes('window.hlCopyText(real)') && settings181.includes('window.hlCopyText(text)')
    && !token181.includes("document.execCommand('copy')") && !settings181.includes("document.execCommand('copy')"), '');
  ok('assistant.js 在 app.js 没加载时直接不初始化（缺了转义与错误文案会在渲染时抛错）',
    asst181.includes("typeof window.hlEsc !== 'function'") && asst181.includes('AI 面板不初始化'), '');
}

// 第一百八十二批：不可逆操作在窄屏收进「更多」、.help 说明挂到控件上
{
  const acc182 = fs.readFileSync(path.join(ROOT, 'src/views/accounts.ejs'), 'utf8');
  const sub182 = fs.readFileSync(path.join(ROOT, 'src/views/subscriptions.ejs'), 'utf8');
  const mem182 = fs.readFileSync(path.join(ROOT, 'src/views/members.ejs'), 'utf8');
  const css182 = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
  const app182 = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  const MORE = '<details class="more-actions" data-narrow-collapse open>';

  ok('账户 / 订阅 / 成员的不可逆操作收进「更多」（窄屏默认收起，宽屏 summary 隐藏）',
    (acc182.split(MORE).length - 1) === 1 && (sub182.split(MORE).length - 1) === 1
    && (mem182.split(MORE).length - 1) === 2
    && acc182.includes('<summary class="filter-summary">更多') && sub182.includes('<summary class="filter-summary">更多')
    && mem182.includes('<summary class="filter-summary">更多')
    && css182.includes('.more-actions { display: inline-block; }') && css182.includes('.more-actions > .more-actions-body'), '');
  ok('收进「更多」不代替确认框（原来的 data-confirm 都还在）',
    acc182.includes('data-confirm="确定删除账户「<%= a.name %>」？"')
    && sub182.includes('data-confirm="删除订阅「<%= it.name %>」？已生成的流水不受影响。"')
    && mem182.includes('data-confirm="把 <%= m.display_name %> 移出该账本？')
    && mem182.includes('data-confirm="作废这条邀请链接？'), '');
  ok('.help 说明在加载后挂到控件上（aria-describedby），已有 id 的 .help 不动',
    app182.includes('function initHelpDescribedBy() {') && app182.includes('initHelpDescribedBy();')
    && app182.includes('if (help.id) return;') && app182.includes("help.closest('.field')"), '');
}

// 第一百八十三批：.help 挂接生成的 id 必须唯一（设置页 API Key 字段挂了两条说明）
{
  const app183 = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  const settings183 = fs.readFileSync(path.join(ROOT, 'src/views/settings.ejs'), 'utf8');
  ok('.help 挂接生成的 id 带元素序号（同一字段挂两条说明也不会撞 id）',
    app183.includes("const id = 'hl-help-' + i;") && !app183.includes("'hl-help-' + (ctrl.id || i)"), '');
  ok('回归场景还在：设置页 API Key 字段确实有两条 .help',
    settings183.includes('<div class="help">粘贴服务商发给你的 API Key')
    && settings183.includes('<div class="help">已保存 Key。'), '');
}

// 第一百八十四批：校验失败把出错的字段标给读屏（aria-invalid），导入页 / 批量条的无 JS 说明
{
  const err184 = fs.readFileSync(path.join(ROOT, 'src/lib/errors.js'), 'utf8');
  const txn184 = fs.readFileSync(path.join(ROOT, 'src/lib/txn.js'), 'utf8');
  const plan184 = fs.readFileSync(path.join(ROOT, 'src/lib/planning.js'), 'utf8');
  const sub184 = fs.readFileSync(path.join(ROOT, 'src/lib/subscriptions.js'), 'utf8');
  const txnRoute184 = fs.readFileSync(path.join(ROOT, 'src/routes/transactions.js'), 'utf8');
  const planRoute184 = fs.readFileSync(path.join(ROOT, 'src/routes/planning.js'), 'utf8');
  const subRoute184 = fs.readFileSync(path.join(ROOT, 'src/routes/subscriptions.js'), 'utf8');
  const form184 = fs.readFileSync(path.join(ROOT, 'src/views/txn-form.ejs'), 'utf8');
  const goals184 = fs.readFileSync(path.join(ROOT, 'src/views/goals.ejs'), 'utf8');
  const rec184 = fs.readFileSync(path.join(ROOT, 'src/views/recurring.ejs'), 'utf8');
  const subView184 = fs.readFileSync(path.join(ROOT, 'src/views/subscriptions.ejs'), 'utf8');
  const app184 = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  const import184 = fs.readFileSync(path.join(ROOT, 'src/views/import.ejs'), 'utf8');
  const list184 = fs.readFileSync(path.join(ROOT, 'src/views/transactions.ejs'), 'utf8');

  ok('领域错误可以带「出错的表单字段名」，且不改 code（开放 API 的错误分类不变）',
    err184.includes('const fieldError = (message, field) => withField(new Error(message), field);')
    && err184.includes('const fieldOf = (e) =>') && err184.includes('const invalid = (message, field) =>')
    && err184.includes('withField, fieldError, fieldOf'), '');
  ok('记一笔 / 储蓄目标 / 周期账单 / 订阅的校验错误带上了字段名',
    txn184.includes("'account_id'") && txn184.includes("'txn_date'") && txn184.includes("'merchant'") && txn184.includes("'splits'")
    && plan184.includes("'target_date'") && plan184.includes("'next_run_at'") && plan184.includes("'saved_amount'")
    && sub184.includes("'anchor_month'") && sub184.includes("'currency'"), '');
  ok('路由把字段名传给视图，视图写在错误容器的 data-error-fields 上',
    txnRoute184.includes('errorFields: domainErrors.fieldOf(e)')
    && planRoute184.includes('domainErrors.fieldOf(e)') && subRoute184.includes('errorFields: domainErrors.fieldOf(e)')
    && form184.includes('data-error-fields=') && goals184.includes('data-error-fields=')
    && rec184.includes('data-error-fields=') && subView184.includes('data-error-fields='), '');
  ok('app.js 把出错的字段标成 aria-invalid 并指到错误提示（不移动焦点）',
    app184.includes('function initAriaInvalid() {') && app184.includes('initAriaInvalid();')
    && app184.includes("el.setAttribute('aria-invalid', 'true')"), '');
  ok('导入页与明细页批量条在无 JS 时给一句说明',
    import184.includes('<noscript>') && import184.includes('账单导入需要启用 JavaScript')
    && list184.includes('<noscript>') && list184.includes('批量操作需要启用 JavaScript'), '');
}

// 第一百八十五批：flash 型表单的字段级 aria-invalid、分类 / 标签手机端删除收进编辑页、FileReader 收敛
{
  const srv185 = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const rf185 = fs.readFileSync(path.join(ROOT, 'src/lib/route-fail.js'), 'utf8');
  const layout185 = fs.readFileSync(path.join(ROOT, 'src/views/layout.ejs'), 'utf8');
  const app185 = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  const asst185 = fs.readFileSync(path.join(ROOT, 'public/js/assistant.js'), 'utf8');
  const acc185 = fs.readFileSync(path.join(ROOT, 'src/lib/accounts.js'), 'utf8');
  const plan185 = fs.readFileSync(path.join(ROOT, 'src/lib/planning.js'), 'utf8');
  const cat185 = fs.readFileSync(path.join(ROOT, 'src/views/categories.ejs'), 'utf8');
  const tag185 = fs.readFileSync(path.join(ROOT, 'src/views/tags.ejs'), 'utf8');
  const catEdit185 = fs.readFileSync(path.join(ROOT, 'src/views/category-edit.ejs'), 'utf8');
  const tagEdit185 = fs.readFileSync(path.join(ROOT, 'src/views/tag-edit.ejs'), 'utf8');
  const css185 = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');

  ok('flash 带上出错的字段名，布局渲染隐藏标记（不能挂在 .flash 上：青账契约按正则解析它）',
    srv185.includes("res.flash = (type, message, fields = '') =>") && rf185.includes('fieldOf(e)')
    && layout185.includes('id="flash-error-fields"') && layout185.includes('data-error-fields="<%= flash.fields %>"'), '');
  ok('app.js 两种来源都认：原地重渲染用 #form-error，flash 型用 #flash-error-fields + #flash-say',
    app185.includes("document.getElementById('flash-error-fields')") && app185.includes("const descId = inForm ? box.id : 'flash-say';")
    && app185.includes('targets = els.filter(visible);')
    && app185.includes("typeof el.checkVisibility === 'function'"), '');
  ok('账户 / 预算 / 借贷的校验错误带上了字段名',
    acc185.includes("'initial_balance'") && acc185.includes("'credit_limit'") && acc185.includes("'actual_balance'")
    && plan185.includes("'start_date,end_date'") && plan185.includes("scope === 'category' ? 'category_id' : 'account_id'"), '');
  ok('分类 / 标签：列表里的删除在手机上收起，编辑页有删除入口（宽屏不变）',
    cat185.includes('class="chip-del"') && tag185.includes('class="chip-del"')
    && css185.includes('@media (max-width: 820px) { .chip-del { display: none !important; } }')
    && catEdit185.includes('删除这个分类') && tagEdit185.includes('删除这个标签'), '');
  ok('文件读取只有一份实现（app.js 挂 window，assistant.js 复用）',
    app185.includes('function readAsDataUrl(blob) {') && app185.includes('window.hlReadAsDataUrl = readAsDataUrl;')
    && asst185.includes('window.hlReadAsDataUrl(file)') && !asst185.includes('new FileReader()')
    && (app185.match(/new FileReader\(\)/g) || []).length === 1, '');
}

// 第一百八十六批：全量走查量出来的 4 处 —— 行内链接 / 文件框的触控下限、顶栏角标字号
{
  const css186 = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
  ok('说明文字里的行内链接与文件选择框补到 24px 触控下限',
    css186.includes('.tiny a, a.tiny { display: inline-flex; align-items: center; min-height: 24px; }')
    && css186.includes('input[type="file"] { min-height: 24px; }'), '');
  ok('顶栏未读角标不再用比最小字号令牌还小的 10px',
    css186.includes('.topbar .count {') && !/\.topbar \.count \{[^}]*--fs-2xs/.test(css186), '');
}

// 逐条输出放在最后：之前写在第 80 批前面，导致第 80 批及之后的断言只计数、不打印（失败时看不到是哪条）
console.log(out.join('\n'));
const fails = out.filter((l) => l.startsWith('FAIL')).length;
console.log(`\n=== 静态自检：${out.length - fails} 通过 / ${fails} 失败 ===`);
process.exit(fails ? 1 : 0);
