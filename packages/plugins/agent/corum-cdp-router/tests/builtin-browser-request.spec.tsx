// @vitest-environment jsdom
/**
 * 「打开内置浏览器」按钮的**真实点击**判据（jsdom + React DOM 实渲染）。
 *
 * ## 这里钉住的是哪个缺陷
 *
 * 2026-12 实测缺陷：设置 ›「扩展」›「浏览器自动化」的「打开内置浏览器」按钮点了**没有任何
 * 可见效果**。真因是按钮直接调 `window.corumDesktop.openBuiltinBrowser()` —— 它只在主进程
 * 建 `WebContentsView` + loadURL，**不会把编辑器区切到浏览器面板**；没有 `BrowserPanel`
 * 的占位 div 就没有 `setBounds` 上报，view 用默认 bounds 落在不可见处，还留下与面板
 * 生命周期脱钩的孤儿 view/record。
 *
 * 修法 = 语义改正：按钮只发「请求在编辑器区显示浏览器面板」的信号，view 的建/关与
 * bounds 生命周期归 `BrowserPanel`。本文件用真实渲染 + 真实点击钉住三件事：
 *
 *   ① 点击后**确实发出** `corum:open-builtin-browser` 信号；
 *   ② 点击后**绝不调用** `openBuiltinBrowser`（面板不得自己建 view —— 孤儿 view 的来源）；
 *   ③ 壳回执成功 ⇒ 渲染一行可读提示并收起设置；回执失败/无应答 ⇒ 渲染原因，**不静默**。
 *
 * ## 为什么要 jsdom
 *
 * 纯静态渲染（`renderToStaticMarkup`）测不到 onClick 与 effect。这条判据的价值全在
 * 「点击之后发生了什么」，所以必须真挂载 + 真点击。jsdom 是 vitest 3 自带可解析的环境
 * （本仓 `node_modules/.pnpm/vitest@3.2.7_…jsdom@27.4.0…` 已在依赖里），不需要新增依赖。
 *
 * @module @corum/corum-cdp-router/tests/builtin-browser-request
 */

import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'

// React 18 的 act 需要这个全局标记，否则只打警告（本文件要求 act 的警告即失败）。
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

type ClientModule = typeof import('../src/client/index.tsx')

let CdpTargetsPanel: ClientModule['CdpTargetsPanel']
let OPEN_BUILTIN_BROWSER_PANEL_EVENT: string
let OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT: string

beforeAll(async () => {
  // jsdom 环境下 `import.meta.url` 不是 file: URL（fileURLToPath 会抛），故直接用
  // 相对说明符动态 import —— vitest 按被测文件解析，与 cwd 无关。
  ;({ CdpTargetsPanel, OPEN_BUILTIN_BROWSER_PANEL_EVENT, OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT } =
    await import('../src/client/index.tsx') as ClientModule)
})

/** 面板首屏会打三条 RPC；这里全部给最小可用值（判据只看浏览器那一块）。 */
const RPC_STUB = async (service: string, method: string): Promise<unknown> => {
  if (method === 'listTargets') return { configPath: '/x', generation: 1, targets: [], lastError: null }
  if (method === 'lastScan') return { targets: [], problems: [] }
  if (method === 'scanSettings') {
    return {
      autoDiscover: true,
      scanIntervalMs: 60_000,
      activeIntervalMs: 60_000,
      timerActive: true,
      minIntervalMs: 5_000,
      maxIntervalMs: 600_000,
      defaultIntervalMs: 60_000,
      lastScanAt: null,
    }
  }
  throw new Error(`未预期的 RPC：${service}/${method}`)
}

let container: HTMLDivElement
let root: Root
/** 本用例装上去的 window 监听（afterEach 统一摘掉 —— 否则会串到下一个用例）。 */
const attached: (() => void)[] = []

/** 装一个「收到请求事件」监听（自动登记，afterEach 摘除）。 */
function onRequest(handler: (detail: { requestId: string }) => void): void {
  const listener = (e: Event): void => { handler((e as CustomEvent<{ requestId: string }>).detail) }
  window.addEventListener(OPEN_BUILTIN_BROWSER_PANEL_EVENT, listener)
  attached.push(() => { window.removeEventListener(OPEN_BUILTIN_BROWSER_PANEL_EVENT, listener) })
}

/** 装一个「收到请求就按给定回执应答」的假壳监听。 */
function replyOnRequest(ack: { ok: boolean; reason?: string }): void {
  onRequest(({ requestId }) => {
    window.dispatchEvent(new CustomEvent(OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT, { detail: { requestId, ...ack } }))
  })
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  for (const off of attached.splice(0)) off()
  delete (window as unknown as { corumDesktop?: unknown }).corumDesktop
})

/** 挂载面板（`close` 记录调用次数）。 */
async function mount(close?: () => void): Promise<{ closed: number }> {
  const state = { closed: 0 }
  await act(async () => {
    root.render(createElement(CdpTargetsPanel, {
      rpc: RPC_STUB,
      close: close ?? (() => { state.closed += 1 }),
    }))
  })
  return state
}

/** 点那颗「打开内置浏览器」按钮（真 click 事件，不是直接调回调）。 */
async function clickOpen(): Promise<void> {
  const button = container.querySelector<HTMLButtonElement>('[data-browser-open]')
  if (button === null) throw new Error('面板里没有「打开内置浏览器」按钮')
  await act(async () => { button.click() })
}

/** 给壳桥（无桥 = 按钮禁用，等价浏览器环境）。 */
function withShellBridge(openBuiltinBrowser = vi.fn(async () => ({ ok: true }))): ReturnType<typeof vi.fn> {
  ;(window as unknown as { corumDesktop?: unknown }).corumDesktop = { openBuiltinBrowser }
  return openBuiltinBrowser
}

/** 等微任务链（点击后的 Promise 回执 → setState）刷完。 */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise<void>(resolve => { setTimeout(resolve, 0) })
  })
}

describe('「打开内置浏览器」按钮：发信号，不建 view', () => {
  it('点击发出「请求打开浏览器面板」信号，且绝不直接调 openBuiltinBrowser', async () => {
    const open = withShellBridge()
    const requests: { requestId: string }[] = []
    onRequest(detail => { requests.push(detail) })

    await mount()
    await clickOpen()

    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ requestId: expect.any(String) })
    // ⚠️ 面板自己建 view = 缺陷本体（无占位 ⇒ 无 bounds ⇒ 不可见 + 孤儿 view）。
    expect(open).not.toHaveBeenCalled()
  })

  it('壳回执成功 ⇒ 渲染「已在编辑器区打开」并收起设置面板', async () => {
    withShellBridge()
    const closed = { count: 0 }
    replyOnRequest({ ok: true })
    await mount(() => { closed.count += 1 })
    await clickOpen()
    await flush()

    expect(container.querySelector('[data-browser-note]')?.textContent).toContain('已在编辑器区打开内置浏览器')
    expect(closed.count).toBe(1)
  })

  it('壳回执失败（如编辑器区在浮窗）⇒ 渲染原因，不静默、不收起设置', async () => {
    withShellBridge()
    const closed = { count: 0 }
    replyOnRequest({ ok: false, reason: '内置浏览器只在主窗口可用（视图挂在主窗口上）' })
    await mount(() => { closed.count += 1 })
    await clickOpen()
    await flush()

    expect(container.textContent).toContain('内置浏览器只在主窗口可用')
    expect(container.querySelector('[data-browser-note]')).toBeNull()
    expect(closed.count).toBe(0)
  })

  it('无桌面壳（无 openBuiltinBrowser 桥）⇒ 按钮禁用，点击不产生任何信号', async () => {
    const requests: { requestId: string }[] = []
    onRequest(detail => { requests.push(detail) })

    await mount()
    const button = container.querySelector<HTMLButtonElement>('[data-browser-open]')
    expect(button?.disabled).toBe(true)
    await clickOpen()
    expect(requests).toHaveLength(0)
  })
})
