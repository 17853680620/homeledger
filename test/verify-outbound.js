'use strict';
/**
 * 出站地址闸门自检（独立运行，不起 HTTP 服务、不碰数据库）：
 *
 *   node test/verify-outbound.js
 *
 * 锁两件事：
 *   ① 云元数据 / 链路本地地址一律拒绝 —— 含 IPv4-mapped IPv6（[::ffff:169.254.169.254] 这类写法
 *      fetch 会照常连上去，不归一化就整段绕过）与十进制 / 八进制 IP（`new URL()` 会归一化，同样拦得住）；
 *   ② 私网 / 回环 / 容器名一律放行 —— 这个应用本来就要连局域网里的 Ollama、sherpa-onnx、SMTP 中继，
 *      收紧这条等于把功能关掉。
 */
const { assertSafeOutboundUrl, assertSafeOutboundHost, isBlockedOutboundHost } = require('../src/lib/util');

const TITLE = '出站地址闸门自检';
let pass = 0;
let fail = 0;

function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}${detail ? '  — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? '  — ' + detail : ''}`); }
  return !!ok;
}

async function urlPasses(raw, opts) {
  try { await assertSafeOutboundUrl(raw, opts); return true; } catch { return false; }
}

async function hostPasses(host) {
  try { await assertSafeOutboundHost(host); return true; } catch { return false; }
}

(async () => {
  console.log(`\n=== ${TITLE} ===\n`);

  /* ------------------------------ 必须拒绝 ------------------------------ */
  const mustBlock = [
    'http://169.254.169.254/latest/meta-data/',
    'http://169.254.1.1/',
    'http://2852039166/',                   // 十进制写法：URL 归一化成 169.254.169.254
    'http://0251.0376.0251.0376/',          // 八进制写法
    'http://[::ffff:169.254.169.254]/',     // IPv4-mapped IPv6（点分）
    'http://[::ffff:a9fe:a9fe]/',           // IPv4-mapped IPv6（十六进制，URL 归一化后的形态）
    'http://[0:0:0:0:0:ffff:a9fe:a9fe]/',   // 完整写法
    'http://[fe80::1]/',
    'http://[fd00:ec2::254]/',
    'http://metadata.google.internal/',
    'http://metadata/',
    'http://instance-data/',
  ];
  for (const raw of mustBlock) check(`拒绝 ${raw}`, !(await urlPasses(raw)));

  /* ------------------------------ 必须放行 ------------------------------ */
  const mustAllow = [
    'http://192.168.1.10:11434/',
    'http://10.0.0.5:8080/',
    'http://172.16.0.9/',
    'http://127.0.0.1:6006/',
    'http://[::1]:6006/',
    'http://ollama:11434/',                 // 容器名：解析不了也放行（填错会在真正请求时失败）
    'https://api.example.com/v1',
  ];
  for (const raw of mustAllow) check(`放行 ${raw}`, await urlPasses(raw));

  /* -------------------------------- 协议 -------------------------------- */
  check('拒绝 ftp://', !(await urlPasses('ftp://example.com/')));
  check('默认拒绝 ws://', !(await urlPasses('ws://127.0.0.1:6006/')));
  check('allowWs 放行 ws://', await urlPasses('ws://127.0.0.1:6006/', { allowWs: true }));
  check('allowWs 仍拒绝元数据地址', !(await urlPasses('ws://169.254.169.254/', { allowWs: true })));

  /* --------------------- 只填主机名的那条（SMTP） --------------------- */
  const hostCases = [
    ['metadata.google.internal', false],
    ['169.254.169.254', false],
    ['[::ffff:a9fe:a9fe]', false],
    ['fe80::1', false],
    ['metadata.google.internal:25', false],  // 带端口：整串匹配不上主机名，去掉端口再判一次
    ['169.254.169.254:25', false],
    ['[::ffff:a9fe:a9fe]:25', false],
    ['smtp.lan', true],
    ['smtp.example.com:587', true],
    ['192.168.1.5', true],
    ['::1', true],                           // 回环不带端口：别被「去掉端口」误伤
  ];
  for (const [host, shouldPass] of hostCases) {
    check(`主机名闸门${shouldPass ? '放行' : '拒绝'} ${host}`, (await hostPasses(host)) === shouldPass);
  }

  /* ------------------------- 纯函数层（同步） ------------------------- */
  check('isBlockedOutboundHost 认得 ::ffff:a9fe:a9fe', isBlockedOutboundHost('::ffff:a9fe:a9fe'));
  check('isBlockedOutboundHost 认得 [::ffff:169.254.169.254]', isBlockedOutboundHost('[::ffff:169.254.169.254]'));
  check('isBlockedOutboundHost 不误伤私网', !isBlockedOutboundHost('192.168.1.10'));

  console.log(`\n=== ${TITLE}：${pass} 通过 / ${fail} 失败 ===\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
