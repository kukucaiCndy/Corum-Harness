/**
 * 「请求在编辑器区显示内置浏览器面板」总线的行为契约（`builtin-browser-signal.ts`）。
 *
 * ## 这里钉住的是哪个缺陷
 *
 * 2026-12 实测：设置 ›「扩展」›「浏览器自动化」的「打开内置浏览器」按钮点了**没有任何
 * 可见效果**。真因：面板直接调 `openBuiltinBrowser()` 只在主进程建 view，不切编辑器区；
 * 没有 `BrowserPanel` 的占位 div 就没有 `setBounds` 上报 ⇒ view 落在不可见处。
 *
 * 修法：面板只发请求，**编辑器区**接住后 `setBrowserOpen(true)`。这条链路上最容易假绿的
 * 一点是「编辑器区默认隐藏 ⇒ 请求到达时 EditorColumn 还没挂载」：监听若装在组件里，信号
 * 必丢。所以本文件钉住四条：
 *
 *   ① 已挂载：请求 → `lightUp()` + 交付 + 回执 ok；
 *   ② **未挂载**：请求 → 先点亮区域 → 挂载订阅即认领 pending → 回执 ok（不是超时失败）；
 *   ③ 浮窗：`refuse` 给出的一句话如实回执失败，且**不点亮**区域、不交付；
 *   ④ 一直不挂载：超时要回执失败（不许无限等，也**不许假报成功**）。
 *
 * 用的是编译产物（`lib/types/client/editor/builtin-browser-signal.js`），与运行时同一份。
 *
 * @module corum-desktop/tests/builtin-browser-signal
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

const {
  OPEN_BUILTIN_BROWSER_PANEL_EVENT,
  OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT,
  BUILTIN_BROWSER_PANEL_MOUNT_TIMEOUT_MS,
  createBuiltinBrowserPanelBus,
} = await import('../lib/types/client/editor/builtin-browser-signal.js')

/** 极简 window 事件面（node --test 下没有 DOM；只实现用到的四个方法）。 */
function fakeWindow() {
  const listeners = new Map()
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
    dispatchEvent(event) {
      for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event)
      return true
    },
    CustomEvent: class {
      constructor(type, init) {
        this.type = type
        this.detail = init?.detail
      }
    },
  }
}

/** 装上假 window 并返回「收到的回执」列表 + 派发请求的函数。 */
function harness(busOptions = {}) {
  const win = fakeWindow()
  globalThis.window = win
  const acks = []
  win.addEventListener(OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT, (e) => { acks.push(e.detail) })
  const bus = createBuiltinBrowserPanelBus(busOptions)
  const dispose = bus.listen()
  return {
    bus,
    acks,
    dispose,
    request: (requestId = 'r1') => {
      win.dispatchEvent(new win.CustomEvent(OPEN_BUILTIN_BROWSER_PANEL_EVENT, { detail: { requestId } }))
    },
  }
}

test('已挂载：请求 → 点亮区域 + 交付 + 回执 ok', () => {
  let lit = 0
  let opened = 0
  const { bus, acks, dispose, request } = harness({ lightUp: () => { lit += 1 } })
  bus.subscribe(() => { opened += 1 })

  request('r1')

  assert.equal(lit, 1, '必须点亮编辑器区域（默认隐藏，不点亮面板不会挂载）')
  assert.equal(opened, 1, '必须交付给 EditorColumn（setBrowserOpen(true)）')
  assert.deepEqual(acks, [{ requestId: 'r1', ok: true }])
  dispose()
})

test('未挂载：先点亮区域，EditorColumn 挂载订阅即认领 pending → 回执 ok', () => {
  let lit = 0
  let opened = 0
  const { bus, acks, dispose, request } = harness({ lightUp: () => { lit += 1 } })

  request('r-pending')
  // 请求到达时编辑器区还没挂载：已点亮，但尚未交付、尚未回执。
  assert.equal(lit, 1)
  assert.equal(opened, 0)
  assert.deepEqual(acks, [])

  // EditorColumn 挂载（订阅即认领）
  bus.subscribe(() => { opened += 1 })
  assert.equal(opened, 1, '挂载订阅必须认领 pending 请求')
  assert.deepEqual(acks, [{ requestId: 'r-pending', ok: true }])
  dispose()
})

test('浮窗：refuse 的一句话如实回执失败，不点亮区域、不交付', () => {
  let lit = 0
  let opened = 0
  const { bus, acks, dispose, request } = harness({
    refuse: () => '内置浏览器只在主窗口可用（视图挂在主窗口上）',
    lightUp: () => { lit += 1 },
  })
  bus.subscribe(() => { opened += 1 })

  request('r-floating')

  assert.equal(lit, 0, '被拒时不得点亮编辑器区域')
  assert.equal(opened, 0, '被拒时不得交付（浮窗占位矩形报给主窗口会画错位置）')
  assert.deepEqual(acks, [{
    requestId: 'r-floating',
    ok: false,
    reason: '内置浏览器只在主窗口可用（视图挂在主窗口上）',
  }])
  dispose()
})

test('一直不挂载：超时要回执失败（不许假报成功，也不许无限等）', async () => {
  const { acks, dispose, request } = harness({ lightUp: () => {} })
  request('r-timeout')
  assert.deepEqual(acks, [], '超时前不许有任何回执')
  await new Promise(resolve => setTimeout(resolve, BUILTIN_BROWSER_PANEL_MOUNT_TIMEOUT_MS + 50))
  assert.equal(acks.length, 1)
  assert.equal(acks[0].requestId, 'r-timeout')
  assert.equal(acks[0].ok, false, '编辑器区没接住 = 失败，不许假报成功')
  assert.ok(typeof acks[0].reason === 'string' && acks[0].reason.length > 0, '失败必须带一句可读原因')
  dispose()
})

test('退订后不再交付（编辑器区卸载 ⇒ 不再有人接请求）', () => {
  let opened = 0
  const { bus, acks, dispose, request } = harness({ lightUp: () => {} })
  const unsubscribe = bus.subscribe(() => { opened += 1 })
  unsubscribe()

  request('r-after-unmount')
  assert.equal(opened, 0)
  assert.deepEqual(acks, [], '没人接 ⇒ 走 pending/超时，不许立刻回执 ok')
  dispose()
})

// ─────────────────────────────────────────────────────────────────────────────
// 可选 url（2026-12-17）：会话流链接点击走同一条通道，带着目标地址来
// ─────────────────────────────────────────────────────────────────────────────

test('带 url 的请求：已挂载时把 url 交给编辑器区（面板据此直接导航）', () => {
  const received = []
  const { win, bus, acks, dispose } = harnessWithWindow({ lightUp: () => {} })
  bus.subscribe((request) => { received.push(request) })

  win.dispatchEvent(new win.CustomEvent(OPEN_BUILTIN_BROWSER_PANEL_EVENT, {
    detail: { requestId: 'r-url', url: 'https://example.com/a' },
  }))

  assert.deepEqual(received, [{ url: 'https://example.com/a' }])
  assert.deepEqual(acks, [{ requestId: 'r-url', ok: true }])
  dispose()
})

test('不带 url 的旧请求：编辑器区收到空对象（= 默认首页，旧行为不变）', () => {
  const received = []
  const { win, bus, acks, dispose } = harnessWithWindow({ lightUp: () => {} })
  bus.subscribe((request) => { received.push(request) })

  win.dispatchEvent(new win.CustomEvent(OPEN_BUILTIN_BROWSER_PANEL_EVENT, { detail: { requestId: 'r-nourl' } }))

  assert.deepEqual(received, [{}])
  assert.deepEqual(acks, [{ requestId: 'r-nourl', ok: true }])
  dispose()
})

test('未挂载时 pending 也保留 url，挂载认领时一并交付', () => {
  const received = []
  const { win, bus, acks, dispose } = harnessWithWindow({ lightUp: () => {} })

  win.dispatchEvent(new win.CustomEvent(OPEN_BUILTIN_BROWSER_PANEL_EVENT, {
    detail: { requestId: 'r-pending-url', url: 'https://example.com/pending' },
  }))
  assert.deepEqual(acks, [])

  bus.subscribe((request) => { received.push(request) })
  assert.deepEqual(received, [{ url: 'https://example.com/pending' }])
  assert.deepEqual(acks, [{ requestId: 'r-pending-url', ok: true }])
  dispose()
})

test('非 http(s) 的 url 被丢弃：编辑器区收到空对象，不把 file:/javascript: 递给面板', () => {
  const received = []
  const { win, bus, acks, dispose } = harnessWithWindow({ lightUp: () => {} })
  bus.subscribe((request) => { received.push(request) })

  for (const [index, bad] of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x'].entries()) {
    win.dispatchEvent(new win.CustomEvent(OPEN_BUILTIN_BROWSER_PANEL_EVENT, {
      detail: { requestId: `r-bad-${index}`, url: bad },
    }))
  }

  assert.deepEqual(received, [{}, {}, {}])
  assert.equal(acks.length, 3)
  assert.ok(acks.every(a => a.ok === true))
  dispose()
})

/** 与 harness 同形，另把假 window 一并返回（带 url 的用例要直接派发自定义 detail）。 */
function harnessWithWindow(busOptions = {}) {
  const win = fakeWindow()
  globalThis.window = win
  const acks = []
  win.addEventListener(OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT, (e) => { acks.push(e.detail) })
  const bus = createBuiltinBrowserPanelBus(busOptions)
  const dispose = bus.listen()
  return { win, bus, acks, dispose }
}
