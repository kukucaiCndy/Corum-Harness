// @vitest-environment jsdom
/**
 * 「请求在编辑器区显示内置浏览器面板」端到端（renderer 半）的**真实渲染**判据。
 *
 * ## 钉住的是哪个缺陷
 *
 * 2026-12 实测：设置 ›「扩展」›「浏览器自动化」的「打开内置浏览器」按钮点了**没有任何
 * 可见效果**。真因是它只建 view、不切编辑器区 —— 没有 `BrowserPanel` 的占位 div 就没有
 * `setBounds` 上报，view 用默认 bounds 落在不可见处（还留下孤儿 view/record）。
 *
 * 修法 = 语义改正：面板只发请求，**编辑器区**收到后 `setBrowserOpen(true)`；view 的建/关
 * 与 bounds 生命周期归 `BrowserPanel`（挂载 open + 上报矩形，卸载 close）。
 *
 * ## 为什么是真渲染而不是源码守卫
 *
 * 这条链路的价值全在「请求真的到了、面板真的挂上了、view 真的由面板建」：源码文本守卫
 * 挡不住「订阅写在错的地方（组件挂载前信号已过）」这类只在运行时才成立的错。故这里：
 * jsdom + `createRoot` 真挂 `EditorColumn`，用真实 window 事件走完整链路。
 *
 *   ① 请求 → 编辑器区出现浏览器面板（`data-editor-browser="open"` / `[data-builtin-browser-panel]`）；
 *   ② **view 由面板建**：挂载后 `openBuiltinBrowser` 被调一次、随后 `setBuiltinBrowserBounds`
 *      上报了占位矩形（= view 真的被摆到可见位置）；面板**自己**不发请求；
 *   ③ 关闭面板 → `closeBuiltinBrowser`（不留孤儿 view）；
 *   ④ 「请求先到、区域后点亮」的 pending：EditorColumn 还没挂载时请求已发出 → 挂载即认领。
 *
 * @module corum-desktop/tests/builtin-browser-panel-render
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Monaco 在 jsdom 里起不来（worker/测量 API 缺失）；编辑器卡只在「有文件 tab」时才挂它，
// 本用例走空态（未打开项目），故这里只需保证导入链不炸。
vi.mock('monaco-editor', () => ({ editor: { create: () => ({ dispose() {}, onDidChangeCursorPosition() {}, getModel: () => null, layout() {}, addCommand() {}, onDidChangeModelContent() {}, setValue() {}, getValue: () => '', focus() {}, trigger() {} }), defineTheme() {}, setTheme() {} } }))
// `@corum/corum-ui-base/client`（ConfirmDialog）与 PreviewView（MarkdownText）静态 import 了
// dsh 官方 CSS Module，node 下无法解析 `.css`：本用例不关心样式/正文渲染，统一桩掉。
vi.mock('@corum/corum-ui-base/client', () => ({ ConfirmDialog: () => null }))
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({ MarkdownText: () => null }))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')
const { createWorkspaceSource } = await import('../src/client/editor/project-workspace.ts')
const {
  createBuiltinBrowserPanelBus,
  OPEN_BUILTIN_BROWSER_PANEL_EVENT,
  OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT,
} = await import('../src/client/editor/builtin-browser-signal.ts')

/** 壳桥的七个方法全部记账（判据要区分「谁建的 view」「有没有上报 bounds」）。 */
function shellBridge() {
  const calls: string[] = []
  const bounds: { x: number; y: number; width: number; height: number }[] = []
  const stateListeners = new Set<(event: unknown) => void>()
  const ok = async (): Promise<{ ok: true; state: undefined }> => ({ ok: true, state: undefined })
  const bridge = {
    openBuiltinBrowser: vi.fn(async () => { calls.push('open'); return ok() }),
    navigateBuiltinBrowser: vi.fn(async () => { calls.push('navigate'); return ok() }),
    builtinBrowserBack: vi.fn(ok),
    builtinBrowserForward: vi.fn(ok),
    builtinBrowserReload: vi.fn(ok),
    setBuiltinBrowserBounds: vi.fn(async (rect: { x: number; y: number; width: number; height: number }) => {
      calls.push('bounds')
      bounds.push(rect)
      return ok()
    }),
    closeBuiltinBrowser: vi.fn(async () => { calls.push('close'); return ok() }),
    // 主进程推送订阅面（2026-12-09 新增）：测试侧用 push() 模拟 view 的真实变化。
    onBuiltinBrowserState: vi.fn((callback: (event: unknown) => void) => {
      stateListeners.add(callback)
      return () => { stateListeners.delete(callback) }
    }),
  }
  ;(window as unknown as { corumDesktop?: unknown }).corumDesktop = bridge
  return {
    bridge,
    calls,
    bounds,
    /** 模拟主进程推一条状态事件。 */
    push: (event: unknown): void => {
      for (const listener of [...stateListeners]) listener(event)
    },
  }
}

/** 最小注入面（空态：未打开项目）。 */
function injected(bus: ReturnType<typeof createBuiltinBrowserPanelBus>) {
  // workspace 必须是**引用稳定**的 uSES 源（getSnapshot 每次新建对象 ⇒ React 无限重渲染），
  // 故直接用真实的 createWorkspaceSource（空态 = 不 select）。
  const workspace = createWorkspaceSource(async () => ({ ok: true }))
  return {
    workspace,
    projectStates: new Map(),
    closeRegion: () => {},
    editorApi: { openFile: null, openContentDiff: null },
    showEditor: () => {},
    explorer: {
      listDir: async () => ({ ok: true, value: { entries: [] } }),
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: workspace,
    },
    readFile: async () => ({ ok: false }),
    readBinary: async () => ({ ok: false }),
    writeFile: async () => ({ ok: true }),
    mkdirp: async () => ({ ok: true }),
    deletePath: async () => ({ ok: true }),
    renamePath: async () => ({ ok: true }),
    absolutePath: async () => ({ ok: false }),
    revealPath: async () => ({ ok: true }),
    addToConversation: () => ({ ok: true }),
    addSelectionToConversation: async () => ({ ok: true }),
    releaseExternalPreview: async () => {},
    startWatch: async () => ({ ok: true }),
    onFileChanged: () => () => {},
    onBuiltinBrowserPanelRequest: (handler: (request: { url?: string }) => void) => bus.subscribe(handler),
  } as never
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

/** 挂载编辑器卡（未打开项目 → 空态）。 */
async function mount(bus: ReturnType<typeof createBuiltinBrowserPanelBus>): Promise<void> {
  await act(async () => {
    root.render(createElement(EditorColumn as never, injected(bus)))
  })
}

describe('请求打开浏览器面板 → 编辑器区显示 BrowserPanel', () => {
  it('请求发出后：浏览器面板出现，且 view 由面板建并上报了占位矩形', async () => {
    const { bridge, calls, bounds } = shellBridge()
    const lit: string[] = []
    const acks: { requestId: string; ok: boolean }[] = []
    window.addEventListener(OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT, (e) => {
      acks.push((e as CustomEvent<{ requestId: string; ok: boolean }>).detail)
    })
    const bus = createBuiltinBrowserPanelBus({ lightUp: () => { lit.push('lit') } })
    const dispose = bus.listen()
    await mount(bus)

    expect(container.querySelector('[data-editor-browser]')).toBeNull()

    await act(async () => {
      window.dispatchEvent(new CustomEvent(OPEN_BUILTIN_BROWSER_PANEL_EVENT, { detail: { requestId: 'r1' } }))
    })
    await act(async () => { await new Promise<void>(r => { setTimeout(r, 0) }) })

    // ① 区域被点亮 + 面板真的挂上
    expect(lit).toEqual(['lit'])
    expect(container.querySelector('[data-editor-browser="open"]')).not.toBeNull()
    expect(container.querySelector('[data-builtin-browser-panel="open"]')).not.toBeNull()
    // ② view 由面板建：open + 至少一次 bounds 上报（这正是旧实现缺的那一步）
    expect(bridge.openBuiltinBrowser).toHaveBeenCalledTimes(1)
    expect(calls).toContain('bounds')
    expect(bounds.length).toBeGreaterThan(0)
    // 面板自己不发请求（请求只有一个来源：设置面板那颗按钮）
    expect(acks).toEqual([{ requestId: 'r1', ok: true }])
    dispose()
  })

  it('关闭面板 ⇒ 壳里的 view 被关掉（不留孤儿 view）', async () => {
    const { bridge } = shellBridge()
    const bus = createBuiltinBrowserPanelBus({})
    const dispose = bus.listen()
    await mount(bus)
    await act(async () => {
      window.dispatchEvent(new CustomEvent(OPEN_BUILTIN_BROWSER_PANEL_EVENT, { detail: { requestId: 'r2' } }))
    })
    await act(async () => { await new Promise<void>(r => { setTimeout(r, 0) }) })
    expect(bridge.openBuiltinBrowser).toHaveBeenCalledTimes(1)

    const close = container.querySelector<HTMLButtonElement>('[data-browser-action="close"]')
    expect(close).not.toBeNull()
    await act(async () => { close!.click() })
    await act(async () => { await new Promise<void>(r => { setTimeout(r, 0) }) })

    expect(container.querySelector('[data-editor-browser]')).toBeNull()
    expect(bridge.closeBuiltinBrowser).toHaveBeenCalledTimes(1)
    dispose()
  })

  it('请求先到、编辑器区后挂载：挂载即认领 pending（不丢信号）', async () => {
    const { bridge } = shellBridge()
    const acks: { requestId: string; ok: boolean }[] = []
    window.addEventListener(OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT, (e) => {
      acks.push((e as CustomEvent<{ requestId: string; ok: boolean }>).detail)
    })
    const bus = createBuiltinBrowserPanelBus({})
    const dispose = bus.listen()

    // 编辑器区此时**还没挂载**（区域此前隐藏）
    await act(async () => {
      window.dispatchEvent(new CustomEvent(OPEN_BUILTIN_BROWSER_PANEL_EVENT, { detail: { requestId: 'r-pending' } }))
    })
    expect(acks).toEqual([])

    await mount(bus)
    await act(async () => { await new Promise<void>(r => { setTimeout(r, 0) }) })

    expect(container.querySelector('[data-editor-browser="open"]')).not.toBeNull()
    expect(acks).toEqual([{ requestId: 'r-pending', ok: true }])
    expect(bridge.openBuiltinBrowser).toHaveBeenCalledTimes(1)
    dispose()
  })

  it('带 url 的请求：面板挂载时直接把该地址交给 openBuiltinBrowser（不先开默认首页）', async () => {
    const { bridge } = shellBridge()
    const bus = createBuiltinBrowserPanelBus({})
    const dispose = bus.listen()
    await mount(bus)

    await act(async () => {
      window.dispatchEvent(new CustomEvent(OPEN_BUILTIN_BROWSER_PANEL_EVENT, {
        detail: { requestId: 'r-url', url: 'https://example.com/a' },
      }))
    })
    await act(async () => { await new Promise<void>(r => { setTimeout(r, 0) }) })

    expect(container.querySelector('[data-builtin-browser-panel="open"]')).not.toBeNull()
    expect(bridge.openBuiltinBrowser).toHaveBeenCalledTimes(1)
    expect(bridge.openBuiltinBrowser).toHaveBeenCalledWith('https://example.com/a')
    // 地址栏同步为该地址。
    expect(container.querySelector<HTMLInputElement>('[data-browser-address]')!.value).toBe('https://example.com/a')
    dispose()
  })

  it('面板已开时再来带 url 的请求：导航到新地址（不重建面板，保留历史）', async () => {
    const { bridge, dispose } = await openPanel(createBuiltinBrowserPanelBus({}))
    expect(bridge.openBuiltinBrowser).toHaveBeenCalledTimes(1)

    await act(async () => {
      window.dispatchEvent(new CustomEvent(OPEN_BUILTIN_BROWSER_PANEL_EVENT, {
        detail: { requestId: 'r-url-2', url: 'https://example.com/second' },
      }))
    })
    await act(async () => { await new Promise<void>(r => { setTimeout(r, 0) }) })

    // 不重挂面板：create 仍只发生一次；改为导航到新地址。
    expect(bridge.openBuiltinBrowser).toHaveBeenCalledTimes(1)
    expect(bridge.navigateBuiltinBrowser).toHaveBeenCalledWith('https://example.com/second')
    dispose()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 主进程推送同步（2026-12-09 实测缺陷）
//
// 根因：工具条此前**只在动作返回值里**拿 state。于是 ① view 被别处关掉（工具
// `cdp_builtin_browser_close`）时面板不收起、还留着报错；② view 内部导航（页面内链接 /
// `location.href`）时地址栏与后退前进不跟随；③ 一次被后续导航取代的加载（ERR_ABORTED）
// 报错永久挂着 —— 成功后不清。
// ─────────────────────────────────────────────────────────────────────────────

/** 挂上浏览器面板并返回桥与推送入口（跑完记得 dispose）。 */
async function openPanel(bus: ReturnType<typeof createBuiltinBrowserPanelBus>) {
  const shell = shellBridge()
  const dispose = bus.listen()
  await mount(bus)
  await act(async () => {
    window.dispatchEvent(new CustomEvent(OPEN_BUILTIN_BROWSER_PANEL_EVENT, { detail: { requestId: 'r-push' } }))
  })
  await act(async () => { await new Promise<void>(r => { setTimeout(r, 0) }) })
  return { ...shell, dispose }
}

const STATE = (url: string, title: string, canGoBack: boolean, canGoForward = false) => ({
  targetId: 'BUILTIN-TARGET',
  url,
  title,
  canGoBack,
  canGoForward,
})

describe('主进程推送 → 工具条同步', () => {
  it('view 内部导航（不经面板动作）也同步地址栏 / 标题 / 后退前进', async () => {
    const { push, dispose } = await openPanel(createBuiltinBrowserPanelBus({}))
    const address = () => container.querySelector<HTMLInputElement>('[data-browser-address]')
    const back = () => container.querySelector<HTMLButtonElement>('[data-browser-action="back"]')
    expect(address()!.value).toBe('')
    expect(back()!.disabled).toBe(true)

    await act(async () => { push({ kind: 'state', state: STATE('https://example.com/', 'Example Domain', false), error: null }) })
    expect(address()!.value).toBe('https://example.com/')
    expect(address()!.title).toBe('Example Domain')
    expect(back()!.disabled).toBe(true)

    await act(async () => { push({ kind: 'state', state: STATE('https://www.iana.org/help/example-domains', 'Example Domains', true), error: null }) })
    expect(address()!.value).toBe('https://www.iana.org/help/example-domains')
    expect(back()!.disabled).toBe(false)
    dispose()
  })

  it('错误态只应用主进程结论：推送带 error 就显示、推送 error:null 就清掉（面板不判断）', async () => {
    const { push, dispose } = await openPanel(createBuiltinBrowserPanelBus({}))
    const errorText = () => container.querySelector('[class*="browserError"]')?.textContent ?? null
    expect(errorText()).toBeNull()

    // 主进程推「此刻有错误」（真实失败序列的结论）。
    await act(async () => {
      push({
        kind: 'state',
        state: STATE('https://this-host.invalid/', 'this-host.invalid', true),
        error: "加载失败：ERR_CONNECTION_CLOSED (-100) loading 'https://this-host.invalid/'",
      })
    })
    expect(errorText()).toContain('ERR_CONNECTION_CLOSED')

    // 主进程推「此刻没有错误」（新文档提交后）⇒ 面板清掉。这正是修前「残留报错」的判据。
    await act(async () => { push({ kind: 'state', state: STATE('https://www.iana.org/', 'Example Domains', true), error: null }) })
    expect(errorText()).toBeNull()
    dispose()
  })

  it('动作被拒（state 为 null）时仍显示错误 —— 面板不依赖 state 存在', async () => {
    const { push, dispose } = await openPanel(createBuiltinBrowserPanelBus({}))
    const errorText = () => container.querySelector('[class*="browserError"]')?.textContent ?? null

    // 白名单拒绝 / 视图未开：主进程推一条 state:null + error（实测回归：此前面板毫无提示）。
    await act(async () => {
      push({ kind: 'state', state: null, error: '只放行 http/https 公网页面（file: 被拒）' })
    })
    expect(errorText()).toContain('只放行 http/https')
    // 面板没有因 state 缺失而崩掉，仍在。
    expect(container.querySelector('[data-builtin-browser-panel="open"]')).not.toBeNull()
    dispose()
  })

  it('动作返回值不设错（否则成了第二个所有者）：bridge 返回 ok:false 时面板不自行显示', async () => {
    const { bridge, push, dispose } = await openPanel(createBuiltinBrowserPanelBus({}))
    const errorText = () => container.querySelector('[class*="browserError"]')?.textContent ?? null
    // 让下一次 navigate 的返回值带 ok:false（模拟主进程拒绝）。
    bridge.navigateBuiltinBrowser.mockResolvedValueOnce({ ok: false, error: '动作层的错误' } as never)

    const address = container.querySelector<HTMLInputElement>('[data-browser-address]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(address, 'iana.org')
      address.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { address.form!.requestSubmit() })
    await act(async () => { await new Promise<void>(r => { setTimeout(r, 0) }) })

    // 面板**不**因为动作返回值显示错误 —— 错误只来自推送。
    expect(errorText()).toBeNull()
    // 推送来了才显示。
    await act(async () => { push({ kind: 'state', state: null, error: '动作层的错误' }) })
    expect(errorText()).toContain('动作层的错误')
    dispose()
  })

  it('view 被别处关掉（工具 close）⇒ 面板自己收起，不留指向已销毁 view 的占位', async () => {
    const { bridge, push, dispose } = await openPanel(createBuiltinBrowserPanelBus({}))
    expect(container.querySelector('[data-builtin-browser-panel="open"]')).not.toBeNull()

    await act(async () => { push({ kind: 'closed', state: null, error: null }) })
    await act(async () => { await new Promise<void>(r => { setTimeout(r, 0) }) })

    expect(container.querySelector('[data-editor-browser]')).toBeNull()
    expect(container.querySelector('[data-builtin-browser-panel]')).toBeNull()
    // 面板卸载时那一次 close 仍会发（幂等），但面板**不是**因为自己点的关闭按钮收起的。
    expect(bridge.closeBuiltinBrowser).toHaveBeenCalledTimes(1)
    dispose()
  })

  it('用户正在地址栏输入时，推送不覆盖输入（提交后恢复同步）', async () => {
    const { bridge, push, dispose } = await openPanel(createBuiltinBrowserPanelBus({}))
    const address = container.querySelector<HTMLInputElement>('[data-browser-address]')!
    await act(async () => { address.focus() })
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(address, 'iana.org')
      address.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(address.value).toBe('iana.org')

    await act(async () => { push({ kind: 'state', state: STATE('https://example.com/', 'Example Domain', false), error: null }) })
    expect(address.value).toBe('iana.org')

    // 提交 ⇒ 归一化后的真实 URL 随推送回来。
    await act(async () => { address.form!.requestSubmit() })
    await act(async () => { await new Promise<void>(r => { setTimeout(r, 0) }) })
    expect(bridge.navigateBuiltinBrowser).toHaveBeenCalledTimes(1)
    await act(async () => { push({ kind: 'state', state: STATE('https://iana.org/', 'IANA', false), error: null }) })
    expect(address.value).toBe('https://iana.org/')
    dispose()
  })
})
