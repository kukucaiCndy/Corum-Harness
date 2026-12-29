// @vitest-environment jsdom
/**
 * 报障「右侧参考面板点一下就消失」修复的真实渲染守卫（用户拍板：点引用后钉住该符号）。
 *
 * 真挂 `ProjectEditorColumn`（MonacoEditor 用可控桩替换，不启动真实 Monaco）：
 * - 点参考浏览器 loc 行 → 调用 `revealLine` 且把当前展示符号钉住；
 * - 模拟 `revealLine` 把光标移到行首空白后 Monaco 去抖回传的新 `symbolInfo`（word 变 null 或换词）：
 *   参考面板保持打开且内容不变，而面包屑仍跟随光标变化；
 * - 四种解除钉住时机：F5、面包屑符号点击、切文件（activePath 变化）清 pinned；
 *   chevron-down 改为折叠成底部 24px 标题条（保留 pinned，不清 refPanelOpen）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: () => 'typescript',
  MonacoEditor: (props: { file: { path: string }; onSymbolInfo?: (info: unknown) => void; onWordHighlightEnabledChange?: (enabled: boolean) => void; onWordHighlightStep?: (delta: -1 | 1) => void }) => {
    mockMonacoProps = props
    return createElement('div', { 'data-mock-monaco': props.file.path })
  },
}))
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({ DiffViewer: () => null }))
vi.mock('../src/client/editor/PreviewView.tsx', () => ({
  ImagePreview: () => null,
  MarkdownPreview: () => null,
  SvgPreview: () => null,
  VideoPreview: () => null,
}))
vi.mock('../src/client/editor/BrowserPanel.tsx', () => ({ BrowserPanel: () => null }))
vi.mock('../src/client/editor/ExplorerPane.tsx', () => ({
  ExplorerPane: () => null,
  FileTypeIcon: () => null,
}))
vi.mock('@corum/corum-ui-base/client', () => ({ ConfirmDialog: () => null }))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')
const { setCorumMonacoInstance } = await import('../src/client/editor/monaco-bridge.ts')

let mockMonacoProps: { file: { path: string }; onSymbolInfo?: (info: unknown) => void; onWordHighlightEnabledChange?: (enabled: boolean) => void; onWordHighlightStep?: (delta: -1 | 1) => void } | null = null
let revealLineSpy: ReturnType<typeof vi.fn>
let revealWordSpy: ReturnType<typeof vi.fn>
let triggerSpy: ReturnType<typeof vi.fn>

function infoOf(word: string, line: number, occurrences: { line: number; column: number; snippet: string }[]) {
  return {
    symbol: { name: word, line },
    refCount: { count: occurrences.length, truncated: false },
    occurrences,
    body: null,
    word,
  }
}

const SERVICE_INFO = infoOf('createService', 11, [
  { line: 11, column: 17, snippet: 'export function createService() {' },
  { line: 42, column: 1, snippet: 'const x = createService()' },
])

let container: HTMLDivElement
let root: Root
let editorApi: { openFile: ((path: string, opts?: { preview?: boolean; pin?: boolean }) => Promise<void>) | null }

beforeEach(() => {
  localStorage.clear()
  revealLineSpy = vi.fn()
  revealWordSpy = vi.fn()
  triggerSpy = vi.fn()
  setCorumMonacoInstance({ trigger: triggerSpy, revealLine: revealLineSpy, revealWordOccurrence: revealWordSpy })
  mockMonacoProps = null
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  editorApi = { openFile: null }
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  setCorumMonacoInstance(undefined)
  vi.unstubAllGlobals()
})

async function mountEditor(): Promise<void> {
  const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
  const workspace = {
    get: () => workspaceSnapshot,
    subscribe: () => () => {},
    select: () => {},
    whenReady: async () => {},
  }
  const projectStates = new Map()
  projectStates.set('/proj', {
    tabs: ['/src/service.ts'],
    activePath: '/src/service.ts',
    explorerWidth: 280,
    explorerCollapsed: false,
    expandedDirs: [],
    openTabs: [
      {
        path: '/src/service.ts',
        title: 'service.ts',
        content: 'export function createService() {}\nconst x = createService()',
        savedContent: 'export function createService() {}\nconst x = createService()',
        language: 'typescript',
        error: null,
        externalChanged: false,
        preview: false,
      },
      {
        path: '/src/other.ts',
        title: 'other.ts',
        content: 'export function otherFn() {}',
        savedContent: 'export function otherFn() {}',
        language: 'typescript',
        error: null,
        externalChanged: false,
        preview: false,
      },
    ],
  })
  const injected = {
    workspace,
    projectStates,
    closeRegion: () => {},
    editorApi,
    showEditor: () => {},
    explorer: {
      listDir: async () => ({ ok: true, value: { entries: [] } }),
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: workspace,
    },
    readFile: async (path: string) => ({ ok: true, value: { content: `// ${path}\nexport function otherFn() {}`, language: 'typescript' } }),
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
  }
  await act(async () => {
    root.render(createElement(EditorColumn as never, injected))
  })
  pushSymbolInfo(SERVICE_INFO)
}

function pushSymbolInfo(info: unknown): void {
  act(() => { mockMonacoProps?.onSymbolInfo?.(info) })
}

function refBrowser(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-reference-browser]')
}

function collapsedBar(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-ref-collapsed-bar]')
}

function explorerFixedEl(): HTMLElement {
  return container.querySelector<HTMLElement>('[data-explorer-fixed]')!
}

function resizeHandle(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-ref-resize-handle]')
}

function breadcrumbText(): string {
  return container.querySelector('[data-editor-breadcrumb]')?.textContent ?? ''
}

/** 点 loc 行把面板钉在 createService 上（模拟 revealLine 后光标落空白、120ms 去抖后 symbolInfo 变空）。 */
function clickLocAndMoveCursorToBlank(): void {
  const locs = container.querySelectorAll<HTMLButtonElement>('[data-ref-loc]')
  expect(locs.length).toBe(2)
  act(() => { locs[1].click() })
  expect(revealLineSpy).toHaveBeenCalledWith(42)
  // revealLine 把光标 setPosition(column 1) 后，Monaco 120ms 去抖回传「光标不在词上」。
  pushSymbolInfo({ symbol: null, refCount: null, occurrences: [], body: null, word: null })
}

describe('参考浏览器点引用后钉住符号（稿面：跳完不关闭参考浏览器）', () => {
  it('点 loc 行后：光标移走（word=null / 换词）面板不消失、内容不变，面包屑仍跟随光标', async () => {
    await mountEditor()
    expect(refBrowser()?.textContent).toContain('createService()')
    expect(refBrowser()?.textContent).toContain('2 处')

    clickLocAndMoveCursorToBlank()
    expect(refBrowser()).not.toBeNull()
    expect(refBrowser()?.textContent).toContain('createService()')
    expect(refBrowser()?.textContent).toContain('2 处')
    expect(refBrowser()?.querySelectorAll('[data-ref-loc]').length).toBe(2)

    // 光标再移到别的词上：参考面板仍钉在 createService，面包屑「符号 / N 处引用」跟随光标变 otherFn。
    pushSymbolInfo(infoOf('otherFn', 88, [{ line: 88, column: 5, snippet: 'function otherFn() {}' }]))
    expect(refBrowser()?.textContent).toContain('createService()')
    expect(refBrowser()?.textContent).not.toContain('otherFn()')
    expect(breadcrumbText()).toContain('otherFn')
    expect(breadcrumbText()).toContain('1 处引用')
  })

  it('解除时机 1 —— F5：先收起并清 pinned，再次 F5 重新打开时回到光标当前符号而非旧钉住符号', async () => {
    await mountEditor()
    clickLocAndMoveCursorToBlank()
    pushSymbolInfo(infoOf('otherFn', 88, [{ line: 88, column: 5, snippet: 'function otherFn() {}' }]))
    expect(refBrowser()?.textContent).toContain('createService()')

    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', bubbles: true })) })
    expect(refBrowser()).toBeNull()

    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', bubbles: true })) })
    expect(refBrowser()).not.toBeNull()
    expect(refBrowser()?.textContent).toContain('otherFn()')
    expect(refBrowser()?.textContent).not.toContain('createService()')
  })

  it('解除时机 2 —— 点面包屑符号（crumbSymbolLink）：同时清 pinned，再打开回到光标当前符号', async () => {
    await mountEditor()
    clickLocAndMoveCursorToBlank()
    pushSymbolInfo(infoOf('otherFn', 88, [{ line: 88, column: 5, snippet: 'function otherFn() {}' }]))

    const crumbSymbol = container.querySelector<HTMLButtonElement>('[class*="crumbSymbolLink"]')!
    expect(crumbSymbol.textContent).toBe('otherFn')
    act(() => { crumbSymbol.click() })
    expect(refBrowser()).toBeNull()

    act(() => { container.querySelector<HTMLButtonElement>('[class*="crumbSymbolLink"]')!.click() })
    expect(refBrowser()?.textContent).toContain('otherFn()')
    expect(refBrowser()?.textContent).not.toContain('createService()')
  })

  it('折叠时机 3 —— 参考面板 head 的 chevron-down（onClose）：折叠成底部标题条并保留 pinned，展开后仍是原符号', async () => {
    await mountEditor()
    clickLocAndMoveCursorToBlank()
    pushSymbolInfo(infoOf('otherFn', 88, [{ line: 88, column: 5, snippet: 'function otherFn() {}' }]))

    const closeBtn = refBrowser()!.querySelector<HTMLButtonElement>('[aria-label="收起参考浏览器"]')!
    act(() => { closeBtn.click() })
    expect(refBrowser()).toBeNull()
    expect(collapsedBar()).not.toBeNull()

    // 折叠态按 F5 是整体关闭（标题条也消失）；再 F5 重新打开回到光标当前符号。
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', bubbles: true })) })
    expect(collapsedBar()).toBeNull()

    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', bubbles: true })) })
    expect(refBrowser()?.textContent).toContain('otherFn()')
    expect(refBrowser()?.textContent).not.toContain('createService()')
  })

  it('解除时机 4 —— 切换文件（activePath 变化）：旧文件 pinned 快照清掉，绝不画在新文件上', async () => {
    await mountEditor()
    clickLocAndMoveCursorToBlank()
    expect(refBrowser()?.textContent).toContain('createService()')

    // 切到新文件：Monaco 尚未回传新文件 symbolInfo（为 null），旧 pinned 必须清掉 ⇒ 面板先隐藏而非显示旧引用。
    await act(async () => { await editorApi.openFile!('/src/other.ts') })
    pushSymbolInfo(null)
    expect(refBrowser()).toBeNull()

    // 新文件光标落到新符号：面板按新文件的引用正常跟随显示。
    pushSymbolInfo(infoOf('otherFn', 2, [{ line: 2, column: 17, snippet: 'export function otherFn() {}' }]))
    expect(refBrowser()?.textContent).toContain('otherFn()')
    expect(refBrowser()?.textContent).not.toContain('createService()')
  })
})

describe('参考浏览器折叠成底部 24px 标题条', () => {
  it('点 chevron-down → 底部标题条（高 24）出现、refGroups 不渲染、拖拽柄不渲染、资源管理器吃满剩余高度', async () => {
    await mountEditor()
    expect(container.querySelector('[data-ref-groups]')).not.toBeNull()
    expect(explorerFixedEl().className).toContain('explorerFixed')

    const closeBtn = refBrowser()!.querySelector<HTMLButtonElement>('[aria-label="收起参考浏览器"]')!
    act(() => { closeBtn.click() })

    const bar = collapsedBar()!
    expect(bar).not.toBeNull()
    expect(bar.style.height).toBe('24px')
    expect(refBrowser()).toBeNull()
    expect(container.querySelector('[data-ref-groups]')).toBeNull()
    expect(resizeHandle()).toBeNull()
    // 资源管理器回到 explorerFull（flex:1 吃满剩余），且不再是固定高。
    const pane = container.querySelector<HTMLElement>('[data-explorer-right-pane]')!
    const explorerChild = bar.previousElementSibling as HTMLElement
    expect(explorerChild.parentElement).toBe(pane)
    expect(explorerChild.className).toContain('explorerFull')
    expect(explorerChild.style.height).toBe('')

    // 标题条内容：参考 · 符号() · 计数 + 右侧 chevron-up 唤出钮。
    expect(bar.textContent).toBe('参考·createService()·2 处')
    const expandBtn = bar.querySelector<HTMLButtonElement>('button[aria-label="展开参考浏览器"]')!
    expect(expandBtn).not.toBeNull()

    // 点标题条任意处展开回原样。
    act(() => { bar.click() })
    expect(collapsedBar()).toBeNull()
    expect(refBrowser()).not.toBeNull()
    expect(container.querySelector('[data-ref-groups]')).not.toBeNull()
    expect(explorerFixedEl().className).toContain('explorerFixed')

    // 再次折叠后点 chevron-up 唤出。
    act(() => { refBrowser()!.querySelector<HTMLButtonElement>('[aria-label="收起参考浏览器"]')!.click() })
    act(() => { collapsedBar()!.querySelector<HTMLButtonElement>('button[aria-label="展开参考浏览器"]')!.click() })
    expect(collapsedBar()).toBeNull()
    expect(refBrowser()).not.toBeNull()
  })

  it('折叠态保留 pinnedReference（光标移走后展开仍是钉住符号）', async () => {
    await mountEditor()
    clickLocAndMoveCursorToBlank()
    act(() => { refBrowser()!.querySelector<HTMLButtonElement>('[aria-label="收起参考浏览器"]')!.click() })

    // 折叠期间光标移到别的词上，展开后仍显示钉住的 createService 而非 otherFn。
    pushSymbolInfo(infoOf('otherFn', 88, [{ line: 88, column: 5, snippet: 'function otherFn() {}' }]))
    expect(collapsedBar()!.textContent).toContain('createService()')
    act(() => { collapsedBar()!.click() })
    expect(refBrowser()?.textContent).toContain('createService()')
    expect(refBrowser()?.textContent).not.toContain('otherFn()')
  })

  it('refView === null（无引用数据）时即使 refCollapsed 为 true 也不渲染标题条', async () => {
    await mountEditor()
    act(() => { refBrowser()!.querySelector<HTMLButtonElement>('[aria-label="收起参考浏览器"]')!.click() })
    expect(collapsedBar()).not.toBeNull()

    // 未钉住且光标离开词 ⇒ refView 为 null ⇒ 标题条与参考栏都不渲染。
    pushSymbolInfo({ symbol: null, refCount: null, occurrences: [], body: null, word: null })
    expect(refBrowser()).toBeNull()
    expect(collapsedBar()).toBeNull()
  })
})

describe('资源管理器固定高度拖拽（参考栏顶边分隔线命中区）', () => {
  it('默认 353；上拖 100 → 453；下拖到超限 → 120；上拖到超限 → 600；双击复位 353；拖拽时 body cursor 切换并恢复', async () => {
    await mountEditor()
    const handle = resizeHandle()!
    expect(handle).not.toBeNull()
    const fixed = explorerFixedEl()
    expect(handle.nextElementSibling).toBe(refBrowser())
    expect(fixed.style.height).toBe('353px')

    // 上拖 100px → 353 + 100 = 453。
    act(() => { handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientY: 400 })) })
    expect(document.body.style.cursor).toBe('ns-resize')
    expect(document.body.style.userSelect).toBe('none')
    act(() => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientY: 300 })) })
    expect(explorerFixedEl().style.height).toBe('453px')
    act(() => { window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })) })
    expect(document.body.style.cursor).toBe('')
    expect(document.body.style.userSelect).toBe('')

    // 大幅下拖 → clamp 下限 120（参考栏吃剩余，不受下拖影响）。
    act(() => { handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientY: 100 })) })
    act(() => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientY: 900 })) })
    expect(explorerFixedEl().style.height).toBe('120px')
    act(() => { window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })) })

    // 大幅上拖 → clamp 上限 600。
    act(() => { handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientY: 400 })) })
    act(() => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientY: -500 })) })
    expect(explorerFixedEl().style.height).toBe('600px')
    act(() => { window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })) })

    // 双击复位 353。
    act(() => { handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(explorerFixedEl().style.height).toBe('353px')
  })
})

describe('S19 F8 导航 HUD 与参考返回资源管理器（真挂 EditorColumn）', () => {
  const THREE_OCC_INFO = infoOf('createService', 11, [
    { line: 1, column: 17, snippet: 'import { createService } from "./service"' },
    { line: 11, column: 17, snippet: 'export function createService() {' },
    { line: 42, column: 11, snippet: 'const x = createService()' },
  ])

  function hud(): HTMLElement | null {
    return container.querySelector<HTMLElement>('[data-f8-highlight-hud]')
  }

  it('高亮关闭时不渲染 HUD；开启且存在命中时渲染在面包屑之后、代码区之前；无命中时不渲染', async () => {
    await mountEditor()
    // 默认高亮关闭（MonacoEditor 未回传 enabled=true）⇒ 即使有 symbolInfo 也不画 HUD
    expect(hud()).toBeNull()

    // 高亮开启但光标不在词上（occurrences 为空）⇒ 同样不画 HUD
    pushSymbolInfo({ symbol: null, refCount: null, occurrences: [], body: null, word: null })
    act(() => { mockMonacoProps?.onWordHighlightEnabledChange?.(true) })
    expect(hud()).toBeNull()
    pushSymbolInfo(THREE_OCC_INFO)
    const el = hud()!
    expect(el).not.toBeNull()

    // 位置与文档流内嵌守卫：同一个父容器内 crumb < hud < code，且没有 position absolute/fixed inline style。
    const parent = el.parentElement!
    const crumb = parent.querySelector('[data-editor-breadcrumb]')!
    const codeBox = parent.querySelector('[class*="code"]')!
    expect(Array.from(parent.children).indexOf(crumb)).toBeLessThan(Array.from(parent.children).indexOf(el))
    expect(Array.from(parent.children).indexOf(el)).toBeLessThan(Array.from(parent.children).indexOf(codeBox))
    expect(el.style.position).not.toBe('absolute')
    expect(el.style.position).not.toBe('fixed')

    // 文案与计数（第 1 行词内 → 1 / 3）
    expect(el.querySelector('[data-f8-hud-label]')?.textContent).toBe('F8 高亮 · createService')
    expect(el.querySelector('[data-f8-hud-count]')?.textContent).toBe('1 / 3')
    // 稿面 `h2WChW` 7 个子节点：highlighter 图标 + 文案 + spacer + 计数 + 上一个钮 + 下一个钮 + 关闭钮（x 图标在钮内）
    expect(el.children.length).toBe(7)
    expect(el.children[0].className.baseVal ?? el.children[0].getAttribute('class')).toContain('f8HudIcon')
    expect(el.children[1].className).toContain('f8HudLabel')
    expect(el.children[2].className).toContain('f8HudSpacer')
    expect(el.children[3].className).toContain('f8HudCount')

    const btns = el.querySelectorAll<HTMLButtonElement>('button')
    expect(btns.length).toBe(3)
    // 上一个：f8HudBtn + f8HudBtnPrev，图标 11×11 arrow-up
    expect(btns[0].className).toContain('f8HudBtnPrev')
    expect(btns[0].firstElementChild?.getAttribute('width')).toBe('11')
    expect(btns[0].firstElementChild?.getAttribute('height')).toBe('11')
    // 下一个：f8HudBtn + f8HudBtnNext（无玻璃底类），图标 11×11 arrow-down
    expect(btns[1].className).toContain('f8HudBtnNext')
    expect(btns[1].className).not.toContain('f8HudBtnPrev')
    expect(btns[1].firstElementChild?.getAttribute('width')).toBe('11')
    expect(btns[1].firstElementChild?.getAttribute('height')).toBe('11')
    // 关闭钮：图标 x 12×12
    expect(btns[2].firstElementChild?.getAttribute('width')).toBe('12')
    expect(btns[2].firstElementChild?.getAttribute('height')).toBe('12')
  })

  it('点「下一个」/「上一个」→ 真实跳转到对应出现位置并更新计数序号（首尾循环）；F3 步进回调一致', async () => {
    await mountEditor()
    act(() => { mockMonacoProps?.onWordHighlightEnabledChange?.(true) })
    pushSymbolInfo(THREE_OCC_INFO)
    const nextBtn = hud()!.querySelector<HTMLButtonElement>('button[aria-label="高亮下一个"]')!
    const prevBtn = hud()!.querySelector<HTMLButtonElement>('button[aria-label="高亮上一个"]')!

    act(() => { nextBtn.click() })
    expect(revealWordSpy).toHaveBeenLastCalledWith(11, 17)
    expect(hud()!.querySelector('[data-f8-hud-count]')?.textContent).toBe('2 / 3')

    act(() => { nextBtn.click() })
    expect(revealWordSpy).toHaveBeenLastCalledWith(42, 11)
    expect(hud()!.querySelector('[data-f8-hud-count]')?.textContent).toBe('3 / 3')

    // 3 / 3 再下跳循环回 1 / 1
    act(() => { nextBtn.click() })
    expect(revealWordSpy).toHaveBeenLastCalledWith(1, 17)
    expect(hud()!.querySelector('[data-f8-hud-count]')?.textContent).toBe('1 / 3')

    act(() => { prevBtn.click() })
    expect(revealWordSpy).toHaveBeenLastCalledWith(42, 11)
    expect(hud()!.querySelector('[data-f8-hud-count]')?.textContent).toBe('3 / 3')

    // F3 透传步进：高亮开启且 HUD 有数据时 EditorColumn 给 MonacoEditor 传了 onWordHighlightStep
    expect(mockMonacoProps?.onWordHighlightStep).toBeTypeOf('function')
    act(() => { mockMonacoProps?.onWordHighlightStep?.(1) })
    expect(revealWordSpy).toHaveBeenLastCalledWith(1, 17)
    expect(hud()!.querySelector('[data-f8-hud-count]')?.textContent).toBe('1 / 3')
  })

  it('点 x：调用 corum.toggle-word-highlight 关闭高亮，Monaco 回传关闭后 HUD 消失', async () => {
    await mountEditor()
    act(() => { mockMonacoProps?.onWordHighlightEnabledChange?.(true) })
    pushSymbolInfo(THREE_OCC_INFO)
    expect(hud()).not.toBeNull()

    const closeBtn = hud()!.querySelector<HTMLButtonElement>('button[aria-label="关闭高亮"]')!
    act(() => { closeBtn.click() })
    expect(triggerSpy).toHaveBeenCalledWith('keyboard', 'corum.toggle-word-highlight')
    expect(hud()).toBeNull()
    // 若 Monaco 再次回传高亮仍开启但词无命中，同样不渲染
    pushSymbolInfo({ symbol: null, refCount: null, occurrences: [], body: null, word: null })
    expect(hud()).toBeNull()
  })

  it('参考浏览器「返回资源管理器」：关闭参考栏、清折叠态与钉住，资源管理器保持展开（refCollapsed=false 且右栏含 explorerFull）', async () => {
    await mountEditor()
    // 先把参考栏折叠成底部标题条（refCollapsed=true），再用 F5 重新展开回参考面板
    act(() => { refBrowser()!.querySelector<HTMLButtonElement>('[aria-label="收起参考浏览器"]')!.click() })
    expect(collapsedBar()).not.toBeNull()
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', bubbles: true })) })
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', bubbles: true })) })
    expect(refBrowser()).not.toBeNull()

    const backBtn = refBrowser()!.querySelector<HTMLButtonElement>('button[aria-label="返回资源管理器"]')!
    expect(backBtn.disabled).toBe(false)
    act(() => { backBtn.click() })
    expect(refBrowser()).toBeNull()
    expect(collapsedBar()).toBeNull()
    // 资源管理器仍展开且占满右列（explorerFull，未被切成 explorerFixed）
    expect(container.querySelector('[data-explorer-right-pane]')).not.toBeNull()
    expect(container.querySelector('[data-explorer-fixed]')).toBeNull()
    const explorerFull = container.querySelector('[class*="explorerFull"]')
    expect(explorerFull).not.toBeNull()

    // 再按 F5 重开参考栏后仍可正常显示
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', bubbles: true })) })
    expect(refBrowser()).not.toBeNull()
  })
})
