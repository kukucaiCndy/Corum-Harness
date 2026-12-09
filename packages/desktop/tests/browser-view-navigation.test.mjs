// 内置浏览器（electron/browser-view.ts）的**安全边界**回归网。
//
// 判据分两层（Electron 主进程难单测，故分层）：
//   ① **纯函数层**（`isAllowedNavigationUrl` / `normalizeAddressInput` /
//      `toContentViewBounds` / `builtinBrowserRecordPath`）：直接 import 编译产物
//      （`lib/types/electron/browser-view.js`）做行为断言 —— 它们不 import electron，
//      所以能在 node --test 下真跑。
//   ② **配置面源码层**（权限双关死 / corumapp 钉 404 / 独立 partition / 无 preload /
//      setWindowOpenHandler deny）：这些只有真起 Electron 才看得到效果，单测跑不了，
//      故按本仓既有做法（`editor-display-ipc-guard.test.mjs`）做源码级断言 ——
//      断言「关死它的代码还在」，删掉任何一处立刻变红。
//
// 为什么导航白名单必须钉死：内置浏览器在同一个 CDP 端口上是一个**可被脚本驱动的
// page target**。若它能导航到 `file:` / `corumapp:` / 本机 loopback，网页就能借它读
// 应用自身 origin、host 网关 cookie 与 `__DSH_BOOT__` 身份（confused-deputy）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// 纯判据层：真 import 编译产物**执行**（不是文本守卫）。
const impl = await import('../lib/types/electron/browser-view-policy.js').catch(() => ({}))
// electron 侧配置面：node --test 装不上 electron，只能源码级断言「关死它的代码还在」。
const source = readFileSync(new URL('../src/electron/browser-view.ts', import.meta.url), 'utf8')
const policySource = readFileSync(new URL('../src/electron/browser-view-policy.ts', import.meta.url), 'utf8')

// ── ① 纯函数层 ─────────────────────────────────────────────────────────────

test('判据层不 import electron（否则 node --test 装不上，判据只能退回文本守卫）', () => {
  assert.ok(!policySource.includes("from 'electron'"), 'browser-view-policy.ts 不得 import electron')
})

test('纯函数面存在（编译产物可加载）', () => {
  for (const name of ['isAllowedNavigationUrl', 'normalizeAddressInput', 'toContentViewBounds', 'builtinBrowserRecordPath']) {
    assert.equal(typeof impl[name], 'function', `${name} 缺失`)
  }
})

test('放行 http/https 公网页面', () => {
  for (const url of [
    'https://example.com',
    'https://example.com/a?b=1#c',
    'http://example.org/path',
    'https://sub.domain.example.com:8443/x',
  ]) {
    assert.deepEqual(impl.isAllowedNavigationUrl(url), { allow: true }, url)
  }
})

test('拒绝非 http/https 协议（file/javascript/data/blob/devtools/corumapp 等）', () => {
  for (const url of [
    'file:///etc/passwd',
    'file:///Users/me/.ssh/id_rsa',
    'javascript:alert(1)',
    'data:text/html,<script>1</script>',
    'blob:https://example.com/abc',
    'devtools://devtools/bundled/inspector.html',
    'corumapp://combo/index.html',
    'corumapp://startup/index.html',
    'about:blank',
    'chrome://settings',
    'view-source:https://example.com',
  ]) {
    const verdict = impl.isAllowedNavigationUrl(url)
    assert.equal(verdict.allow, false, url)
    assert.equal(typeof verdict.reason, 'string')
  }
})

test('拒绝一切本机回环（confused-deputy：网页不能借内置浏览器读应用自身 origin）', () => {
  for (const url of [
    'http://127.0.0.1:9350/',
    'https://127.0.0.1/',
    'http://localhost:3000/',
    'http://LOCALHOST/',
    'http://[::1]:9350/',
    'http://0.0.0.0:8080/',
    'http://127.1.2.3/',
    'http://127.0.0.1:9350/?token=secret',
  ]) {
    assert.equal(impl.isAllowedNavigationUrl(url).allow, false, url)
  }
})

test('非法输入一律拒（空串 / 非 URL / 非字符串）', () => {
  for (const raw of ['', '   ', 'not a url', '://x', null, undefined, 42, {}]) {
    assert.equal(impl.isAllowedNavigationUrl(raw).allow, false, JSON.stringify(raw))
  }
})

test('地址栏归一化：没写协议补 https://，写了协议原样保留（仍要过白名单）', () => {
  assert.equal(impl.normalizeAddressInput('example.com'), 'https://example.com')
  assert.equal(impl.normalizeAddressInput('  example.com/x  '), 'https://example.com/x')
  assert.equal(impl.normalizeAddressInput('http://example.com'), 'http://example.com')
  // 归一化不代替白名单：file: 原样保留，随后被拒。
  assert.equal(impl.normalizeAddressInput('file:///etc/passwd'), 'file:///etc/passwd')
  assert.equal(impl.isAllowedNavigationUrl(impl.normalizeAddressInput('file:///etc/passwd')).allow, false)
  // 归一化后 localhost 仍被拒（补协议不改变主机名）。
  assert.equal(impl.isAllowedNavigationUrl(impl.normalizeAddressInput('localhost:9350')).allow, false)
})

test('占位矩形 → contentView 坐标：取整、尺寸 clamp、非有限数归零', () => {
  assert.deepEqual(impl.toContentViewBounds({ x: 10.4, y: 20.6, width: 300.2, height: 199.9 }), {
    x: 10, y: 21, width: 300, height: 200,
  })
  assert.deepEqual(impl.toContentViewBounds({ x: -5, y: -1, width: -100, height: -1 }), {
    x: -5, y: -1, width: 0, height: 0,
  })
  assert.deepEqual(impl.toContentViewBounds({ x: Number.NaN, y: Infinity, width: '300', height: null }), {
    x: 0, y: 0, width: 0, height: 0,
  })
  assert.deepEqual(impl.toContentViewBounds(undefined), { x: 0, y: 0, width: 0, height: 0 })
})

test('运行记录路径落 $CORUM_HOME/run/builtin-browser.json（与 cdp-router 读的是同一份）', () => {
  assert.equal(impl.builtinBrowserRecordPath({ CORUM_HOME: '/tmp/home' }), join('/tmp/home', 'run', 'builtin-browser.json'))
  assert.equal(impl.builtinBrowserRecordPath({}, '/Users/me'), join('/Users/me', '.corum', 'run', 'builtin-browser.json'))
})

// ── ② 配置面源码层（只有真起 Electron 才看得到效果 ⇒ 断言「关死它的代码还在」）──

test('独立 partition（不碰 defaultSession）', () => {
  assert.match(source, /session\.fromPartition\(`\$\{BUILTIN_BROWSER_PARTITION_PREFIX\}\$\{randomUUID\(\)\}`\)/)
  assert.match(policySource, /BUILTIN_BROWSER_PARTITION_PREFIX = 'corum-browser-'/)
  // 全文件不得**调用** defaultSession（内置浏览器绝不能与壳共享 session）；注释里
  // 提到它是允许的（说明「不碰它」），故只拦 `defaultSession.` / `defaultSession)`。
  for (const [name, text] of [['browser-view.ts', source], ['browser-view-policy.ts', policySource]]) {
    assert.ok(!/defaultSession[.)]/.test(text), `${name} 不得引用 defaultSession`)
  }
})

test('webPreferences：隔离 + 沙箱 + webSecurity，且绝不挂 preload', () => {
  const prefs = source.slice(source.indexOf('new WebContentsView({'), source.indexOf('created.setBackgroundColor'))
  assert.match(prefs, /contextIsolation: true/)
  assert.match(prefs, /nodeIntegration: false/)
  assert.match(prefs, /sandbox: true/)
  assert.match(prefs, /webSecurity: true/)
  assert.match(prefs, /session: ses/)
  // preload 只允许出现在注释里（说明「绝不挂」），不得作为配置项出现。
  assert.ok(!/preload:/.test(prefs), 'webPreferences 里不得出现 preload')
})

test('权限双关死 + corumapp 特权 scheme 钉 404', () => {
  assert.match(source, /setPermissionRequestHandler\(\(_contents, _permission, callback\) => \{ callback\(false\) \}\)/)
  assert.match(source, /setPermissionCheckHandler\(\(\) => false\)/)
  assert.match(source, /protocol\.handle\('corumapp', \(\) => new Response\('forbidden', \{ status: 404 \}\)\)/)
})

test('导航钩子 + 弹窗一律 deny（外链转系统浏览器，只放行白名单）', () => {
  assert.match(source, /contents\.on\('will-navigate'/)
  assert.match(source, /contents\.on\('will-frame-navigate'/)
  assert.match(source, /setWindowOpenHandler\(\(\{ url \}\) => \{/)
  assert.match(source, /return \{ action: 'deny' \}/)
  assert.match(source, /shell\.openExternal\(url\)/)
})

test('close 走 removeChildView + webContents.close()，且先摘记录再关（防记录被写回来）', () => {
  assert.match(source, /win\.contentView\.removeChildView\(current\)/)
  assert.match(source, /current\.webContents\.close\(\)/)
  assert.match(source, /removeBuiltinBrowserRecord\(recordPath\)/)
  // 关闭前必须摘掉会重新写记录的导航监听，否则陈旧记录会让 cdp-router 永久排除一个
  // 已不存在的页。
  const destroy = source.slice(source.indexOf('const destroy = ()'), source.indexOf('const ensureView'))
  for (const event of ['did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-finish-load']) {
    assert.ok(destroy.includes(`removeAllListeners('${event}')`), `destroy 未摘 ${event} 监听`)
  }
})

test('写运行记录用 getOrCreateDevToolsTargetId（cdp-router 按它排除内置页）', () => {
  assert.match(source, /getOrCreateDevToolsTargetId\(\)/)
  assert.match(policySource, /BUILTIN_BROWSER_RECORD = 'builtin-browser\.json'/)
})
