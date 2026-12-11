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

test('服务端重定向也过白名单（will-redirect 单独事件，漏了整条白名单形同虚设）', () => {
  // Electron 的 `will-redirect` **不会**触发 `will-navigate` / `will-frame-navigate`：
  // 一个被放行的公网页只要 302 到 loopback / 其它 scheme 就能绕过去（confused-deputy）。
  const redirect = source.slice(source.indexOf("contents.on('will-redirect'"), source.indexOf('contents.setWindowOpenHandler'))
  assert.match(redirect, /contents\.on\('will-redirect', \(details\) => \{/)
  assert.match(redirect, /isAllowedNavigationUrl\(details\.url\)\.allow/)
  assert.match(redirect, /details\.preventDefault\(\)/)
})

test('close 走 removeChildView + webContents.close()，且先摘记录再关（防记录被写回来）', () => {
  assert.match(source, /win\.contentView\.removeChildView\(current\)/)
  assert.match(source, /current\.webContents\.close\(\)/)
  assert.match(source, /removeBuiltinBrowserRecord\(recordPath\)/)
  // 关闭前必须摘掉会重新写记录的导航监听，否则陈旧记录会让 cdp-router 永久排除一个
  // 已不存在的页。`did-fail-load` 同样要摘：关闭过程里它仍可能触发并补发一条 error。
  const destroy = source.slice(source.indexOf('const destroy = ()'), source.indexOf('const ensureView'))
  for (const event of ['did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-finish-load', 'did-fail-load']) {
    assert.ok(destroy.includes(`'${event}'`), `destroy 未摘 ${event} 监听`)
  }
  assert.match(destroy, /removeAllListeners\(event\)/)
})

// ── ③ 状态推送（2026-12-09 实测缺陷：面板不随 view 关闭而收起 / 残留报错 / 地址栏不同步）──

test('通道名常量与 preload 字面量逐字相同（跨 bundle 契约，漂了就静默失效）', () => {
  assert.equal(impl.BUILTIN_BROWSER_STATE_CHANNEL, 'corum:builtin-browser-state')
  const preload = readFileSync(new URL('../src/electron/preload.ts', import.meta.url), 'utf8')
  assert.match(preload, /ipcRenderer\.on\('corum:builtin-browser-state'/)
  // preload 暴露订阅面（返回退订函数）。
  assert.match(preload, /onBuiltinBrowserState: \(callback: \(event: BuiltinBrowserBridgeEvent\) => void\): \(\(\) => void\) => \{/)
})

test('view 的真实变化全部推送（开始 / 提交 / 页内 / 标题 / 完成 / 失败）', () => {
  const guard = source.slice(source.indexOf('const guardNavigation = (contents: WebContents)'), source.indexOf('const destroy = ()'))
  for (const event of ['did-start-navigation', 'did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-finish-load', 'did-fail-load']) {
    assert.ok(guard.includes(`contents.on('${event}'`), `${event} 未接监听`)
  }
  // 每个事件都走 onLoadEvent（归约错误态 + 推一条 state），不是各自直接 emit。
  assert.equal((guard.match(/onLoadEvent\(/g) ?? []).length, 6, '六个事件都必须走 onLoadEvent')
})

test('错误态是主进程单一所有者：面板只应用 event.error，不自己判断', () => {
  // 判据：emitState 携带归约后的 loadError（而不是恒 null），且面板不再 setError 动作返回值。
  const emitState = source.slice(source.indexOf('const emitState = ()'), source.indexOf('const onLoadEvent'))
  assert.match(emitState, /emit\(\{ kind: 'state', state: snapshot\(\), error: loadError \}\)/)
  const panel = readFileSync(new URL('../src/client/editor/BrowserPanel.tsx', import.meta.url), 'utf8')
  // 订阅里只应用（setError(event.error)），不按 kind 分支判断。
  assert.match(panel, /setError\(event\.error\)/)
  assert.ok(!panel.includes("event.kind === 'error'"), '面板不得按 kind 自行判断错误态')
  // 动作返回值同步 state 但**不**设错。
  const applyState = panel.slice(panel.indexOf('const applyState = useCallback'), panel.indexOf('const report = useCallback'))
  assert.ok(!applyState.includes('setError'), 'applyState 不得设错（否则成了第二个所有者）')
})

test('动作被拒（loadURL 真失败）也进同一个所有者，且防过期动作覆盖新状态', () => {
  const load = source.slice(source.indexOf('const load = async'), source.indexOf('const controller: BuiltinBrowserController'))
  // ERR_ABORTED 不是失败（被后续导航取代）。
  assert.match(load, /if \(\/ERR_ABORTED\/\.test\(message\)\) return withState\(\)/)
  // 真失败必须记进 loadError 并推一条，否则面板什么都看不到。
  assert.match(load, /setActionError\(text, seq\)/)
  const setActionError = source.slice(source.indexOf('const setActionError ='), source.indexOf('const guardNavigation'))
  assert.match(setActionError, /if \(seq !== loadSeq\) return/)
  assert.match(setActionError, /loadError = message/)
})

test('setBounds 不进错误所有者（内部几何同步，不是用户动作）', () => {
  // 面板挂载即上报占位矩形（ResizeObserver / resize / scroll），此时视图可能还没建好。
  // 这类「暂时做不到」若进错误所有者，用户每次打开都会看到一条「内置浏览器未打开」。
  const controller = source.slice(source.indexOf('const controller: BuiltinBrowserController = {'), source.indexOf('return {\n    controller,'))
  const setBounds = controller.slice(controller.indexOf('async setBounds('), controller.indexOf('async close()'))
  assert.ok(!setBounds.includes('rejectAction'), 'setBounds 不得写错误所有者')
  assert.match(setBounds, /return \{ ok: false, error: '内置浏览器未打开' \}/)
  // 用户动作（back / forward / reload）的拒绝仍必须进所有者。
  for (const action of ['async back()', 'async forward()', 'async reload()']) {
    const body = controller.slice(controller.indexOf(action), controller.indexOf(action) + 400)
    assert.ok(body.includes('rejectAction'), `${action} 的拒绝必须进错误所有者`)
  }
})

test('view 被关掉时推 closed（面板据此收起），且清掉错误态（不把上一次的报错带进下一个视图）', () => {
  const destroy = source.slice(source.indexOf('const destroy = ()'), source.indexOf('const ensureView'))
  assert.match(destroy, /emit\(\{ kind: 'closed', state: null, error: null \}\)/)
  assert.match(destroy, /loadError = null/)
  // 控制器动作里不得出现 emit（否则「动作返回 state」与「推送 state」两条通路会打架）。
  const controller = source.slice(source.indexOf('const controller: BuiltinBrowserController = {'), source.indexOf('return {\n    controller,'))
  assert.ok(!controller.includes('emit('), '控制器动作不得自己发事件')
  // main.ts 把事件送到主窗（通道取自判据层常量）。
  const main = readFileSync(new URL('../src/electron/main.ts', import.meta.url), 'utf8')
  assert.match(main, /wc\.send\(BUILTIN_BROWSER_STATE_CHANNEL, event\)/)
  assert.match(main, /createBuiltinBrowser\(\(\) => mainWindow, publishBuiltinBrowserEvent\)/)
})

// ── ④ 错误态归约（纯函数真跑；序列取自 2026-12-09 实机探针）─────────────────────
//
// 实测序列（Chromium 43.4.1，25 个事件）：
//   成功：did-start-navigation → did-navigate → page-title-updated → did-finish-load
//   失败：did-start-navigation → did-fail-load(-100) → did-finish-load（**无** did-navigate）
// ⇒ `did-finish-load` 失败时也会发，绝不能当成功判据（第一版修法就是这么错的）。

/** 按实测序列折叠事件，返回最终错误。 */
function fold(events) {
  let err = null
  for (const e of events) err = impl.nextBuiltinBrowserError(err, e)
  return err
}
const START = (isMainFrame = true, isSameDocument = false) => ({ kind: 'navigate-start', isMainFrame, isSameDocument })
const FAIL = (code, isMainFrame = true, url = 'https://x.invalid/') => ({
  kind: 'fail-load', isMainFrame, errorCode: code, errorDescription: 'ERR_CONNECTION_CLOSED', validatedURL: url,
})

test('纯函数面存在：nextBuiltinBrowserError 可加载', () => {
  assert.equal(typeof impl.nextBuiltinBrowserError, 'function')
  assert.equal(impl.BUILTIN_BROWSER_ERR_ABORTED, -3)
})

test('实测成功序列 ⇒ 无错误', () => {
  assert.equal(fold([START(), { kind: 'navigate-commit' }, { kind: 'title' }, { kind: 'finish-load' }]), null)
})

test('实测失败序列 ⇒ 报错，且 did-finish-load 不得清掉它（第一版修法的根因）', () => {
  const err = fold([START(), FAIL(-100), { kind: 'finish-load' }])
  assert.ok(typeof err === 'string' && err.includes('ERR_CONNECTION_CLOSED'), `失败必须留下错误，实际：${JSON.stringify(err)}`)
})

test('失败后恢复（实测序列）⇒ 错误被清掉（修前「永久残留」的根因）', () => {
  const err = fold([
    START(), FAIL(-100), { kind: 'finish-load' },
    START(), { kind: 'navigate-commit' }, { kind: 'title' }, { kind: 'finish-load' },
  ])
  assert.equal(err, null)
})

test('新文档开始导航即清错（不必等到提交）', () => {
  assert.equal(fold([FAIL(-100), START()]), null)
  // 同文档导航（锚点 / pushState）不清错：它不换文档。
  assert.ok(fold([FAIL(-100), START(true, true)]) !== null)
  // 子 frame 的导航不清主 frame 的错误。
  assert.ok(fold([FAIL(-100), START(false, false)]) !== null)
})

test('ERR_ABORTED（被后续导航取代）不算失败；子 frame 失败不盖主 frame 状态', () => {
  assert.equal(fold([START(), FAIL(-3)]), null)
  assert.equal(fold([START(), FAIL(-3), { kind: 'finish-load' }]), null)
  const mainErr = fold([FAIL(-100)])
  assert.equal(fold([FAIL(-100), FAIL(-2, false)]), mainErr, '子 frame 失败不得改写主 frame 的错误')
})

test('页内导航 / 标题 / 完成加载原样携带错误（只有新文档开始或提交才清）', () => {
  const base = fold([FAIL(-100)])
  for (const e of [{ kind: 'navigate-in-page' }, { kind: 'title' }, { kind: 'finish-load' }]) {
    assert.equal(fold([FAIL(-100), e]), base, `${e.kind} 不得改写错误态`)
  }
})

test('失败信息格式含错误码、描述与 URL（给用户看的一句话）', () => {
  const err = fold([FAIL(-100, true, 'https://this-host.invalid/')])
  assert.match(err, /加载失败：ERR_CONNECTION_CLOSED \(-100\) loading 'https:\/\/this-host\.invalid\/'/)
})

test('写运行记录用 getOrCreateDevToolsTargetId（cdp-router 按它排除内置页）', () => {
  assert.match(source, /getOrCreateDevToolsTargetId\(\)/)
  assert.match(policySource, /BUILTIN_BROWSER_RECORD = 'builtin-browser\.json'/)
})
