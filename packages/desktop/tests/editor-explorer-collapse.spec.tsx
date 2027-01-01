// @vitest-environment jsdom
/**
 * `编辑器.pen`「态 · 资源管理器收起（拖到 160 以下即藏）（`RzjWP`）」屏整改验证（Monaco / ConfirmDialog 用桩，ExplorerPane 用真实组件）：
 * 1. 拖到 160 以下松手即收起（无确认、不丢 expandedDirs、explorerWidth 保留拖前合法值、唤出/⌘B 按上次宽度回来）；=160 精确值不收起；≥160 夹紧 [160, 360]。
 * 2. `⌘B`（metaKey）/ `Ctrl+B`（ctrlKey）切换资源管理器，capture 阶段拦截，编辑器列外或编辑器外 input/textarea 内不触发。
 * 3. 唤出钮 `Wd09p` 双段式自定义 tooltip：单栏与分栏 B 组均有，悬停显示 / 移开隐藏 / pointer-events: none / 无原生 title 双显。
 * 4. 树内手动多选 selection（目录 / 未打开文件 / 多选）在收起（ExplorerPane 卸载）再展开后保留；方案 A 受控 + 无 props 内部 state 兜底均验证。
 * 5. S6 隔离：`shouldAutoCollapseExplorerForSplit` 与 `explorerBeforeAutoCollapseRef` 分栏自动收起/恢复不受影响。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ExplorerPane } from '../src/client/editor/ExplorerPane.tsx'
import { shouldAutoCollapseExplorerForSplit } from '../src/client/editor/editor-tab-groups.ts'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const confirmDialogCalls: unknown[] = []

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: () => 'typescript',
  MonacoEditor: (props: { file: { path: string } }) => createElement('div', { 'data-monaco-editor': '', 'data-mock-monaco': props.file.path }),
}))
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({ DiffViewer: () => null }))
vi.mock('../src/client/editor/PreviewView.tsx', () => ({
  ImagePreview: () => null,
  MarkdownPreview: () => null,
  SvgPreview: () => null,
  VideoPreview: () => null,
}))
vi.mock('../src/client/editor/BrowserPanel.tsx', () => ({ BrowserPanel: () => null }))
vi.mock('@corum/corum-ui-base/client', () => ({
  ConfirmDialog: (props: unknown) => {
    confirmDialogCalls.push(props)
    return createElement('div', { 'data-test-confirm-dialog': '' })
  },
}))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')
const editorCss = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8')
const editorTsx = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.tsx'), 'utf8')

function makeTab(path: string) {
  const title = path.split('/').pop() ?? path
  return {
    path,
    title,
    content: `// ${path}\nexport const value = 1\n`,
    savedContent: `// ${path}\nexport const value = 1\n`,
    language: 'typescript',
    error: null,
    externalChanged: false,
    preview: false,
  }
}

const TREE_ENTRIES: Record<string, { name: string; type: 'dir' | 'file' }[]> = {
  '/': [{ name: 'src', type: 'dir' }, { name: 'docs', type: 'dir' }, { name: 'README.md', type: 'file' }],
  '/src': [{ name: 'nested', type: 'dir' }, { name: 'a.ts', type: 'file' }],
  '/docs': [{ name: 'guide.md', type: 'file' }],
  '/src/nested': [],
}

let container: HTMLDivElement
let root: Root
let projectStates: Map<string, unknown>

beforeEach(() => {
  localStorage.clear()
  confirmDialogCalls.length = 0
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
  Element.prototype.scrollIntoView = () => {}
  if (typeof globalThis.CSS === 'undefined' || typeof globalThis.CSS.escape !== 'function') {
    vi.stubGlobal('CSS', { ...(globalThis.CSS ?? {}), escape: (s: string) => s })
  }
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const cls = String(this.className)
    if (cls.includes('editorMain')) return { width: 545, height: 900, left: 0, top: 40, right: 545, bottom: 940 } as DOMRect
    return { width: 24, height: 24, left: 776, top: 46, right: 800, bottom: 70 } as DOMRect
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  projectStates = new Map()
  projectStates.set('/proj', {
    tabs: ['/src/a.ts'],
    activePath: '/src/a.ts',
    openTabs: [makeTab('/src/a.ts')],
    splitEditor: false,
    focusedGroup: 'A',
    explorerWidth: 280,
    explorerCollapsed: false,
    expandedDirs: ['/src', '/docs'],
  })
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

/** 全新挂载（每次新 projectStates Map，避免组件内 useState 缓存旧初值）。 */
async function mount(overrides: Record<string, unknown> = {}): Promise<void> {
  const prevState = (projectStates.get('/proj') as Record<string, unknown>) ?? {}
  act(() => { root.unmount() })
  root = createRoot(container)
  projectStates = new Map([['/proj', {
    tabs: ['/src/a.ts'],
    activePath: '/src/a.ts',
    openTabs: [makeTab('/src/a.ts')],
    splitEditor: false,
    focusedGroup: 'A',
    explorerWidth: 280,
    explorerCollapsed: false,
    expandedDirs: ['/src', '/docs'],
    ...prevState,
    ...overrides,
  }]])
  const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
  const injected = {
    workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
    projectStates,
    closeRegion: () => {},
    editorApi: { openFile: null, openContentDiff: null, hasUnsavedChanges: null, toggleExplorer: null },
    showEditor: () => {},
    explorer: {
      listDir: async (p: string) => ({ ok: true, value: { entries: TREE_ENTRIES[p] ?? [] } }),
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: { get: () => workspaceSnapshot },
    },
    readFile: async (path: string) => ({ ok: true, value: { content: `// ${path}`, language: 'typescript' } }),
    readBinary: async () => ({ ok: false }),
    writeFile: async () => ({ ok: true }),
    mkdirp: async () => ({ ok: true }),
    deletePath: async () => ({ ok: true }),
    renamePath: async () => ({ ok: true }),
    absolutePath: async (path: string) => ({ ok: true, value: { absolutePath: `/abs/proj${path}` } }),
    revealPath: async () => ({ ok: true }),
    addToConversation: () => ({ ok: true }),
    addSelectionToConversation: async () => ({ ok: true }),
    releaseExternalPreview: async () => {},
    startWatch: async () => ({ ok: true }),
    onFileChanged: () => () => {},
  }
  await act(async () => {
    root.render(createElement(EditorColumn as never, injected))
    await new Promise(r => setTimeout(r, 20))
  })
}

function pane(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-explorer-right-pane]')
}

function paneWidth(): string | undefined {
  return pane()?.style.width
}

/** 模拟一次完整鼠标拖拽（sash 在右缘，向右拖 clientX 增大 → 变窄）。 */
async function dragSash(clientXs: number[], initialClientX = 500): Promise<void> {
  const sash = container.querySelector<HTMLElement>('[data-explorer-sash]')!
  act(() => {
    sash.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: initialClientX, button: 0 }))
  })
  for (const clientX of clientXs) {
    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX }))
    })
  }
  act(() => {
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: clientXs[clientXs.length - 1] ?? initialClientX }))
  })
}

function pressKey(init: KeyboardEventInit, target?: EventTarget, captureSpy?: (phase: number) => void): boolean {
  let dispatched = true
  const spy = captureSpy !== undefined ? (e: KeyboardEvent): void => captureSpy(e.eventPhase) : null
  if (spy !== null) window.addEventListener('keydown', spy, true)
  act(() => {
    dispatched = (target ?? window).dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
  })
  if (spy !== null) window.removeEventListener('keydown', spy, true)
  return dispatched
}

function clickTreePath(path: string, init: MouseEventInit = {}): void {
  const el = container.querySelector<HTMLButtonElement>(`[data-tree-path="${path}"]`)!
  expect(el, `树节点 ${path} 应存在`).not.toBeNull()
  act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, ...init })) })
}

function nodeSelected(path: string): boolean {
  const el = container.querySelector<HTMLElement>(`[data-tree-path="${path}"]`)
  return el !== null && String(el.className).includes('nodeSelected')
}

describe('拖到 160 以下松手即收起', () => {
  it('拖到 120（<160）松手 → 收起、右列与 sash 消失、无确认弹窗、不丢 expandedDirs、explorerWidth 保留拖前 320、唤出回 320', async () => {
    await mount({ explorerWidth: 320, expandedDirs: ['/src', '/docs'] })
    expect(paneWidth()).toBe('320px')
    // 初始 clientX=500，向右 200px 到 clientX=700 → 目标宽 320 - 200 = 120
    await dragSash([640, 700], 500)
    expect(pane()).toBeNull()
    expect(container.querySelector('[data-explorer-sash]')).toBeNull()
    expect(container.querySelector('button[aria-label="唤出资源管理器"]')).not.toBeNull()
    expect(confirmDialogCalls).toEqual([])
    expect(container.querySelector('[data-test-confirm-dialog]')).toBeNull()
    const stored = JSON.parse(localStorage.getItem('corum.ide.editor.v1:/proj')!)
    expect(stored.explorerCollapsed).toBe(true)
    expect(stored.explorerWidth).toBe(320)
    expect(stored.expandedDirs).toEqual(['/src', '/docs'])

    // 点第 3 钮唤出：回到 320，目录展开态仍在（/src 展开显示子节点 a.ts）
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="唤出资源管理器"]')!.click() })
    expect(paneWidth()).toBe('320px')
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
    expect(container.querySelector('[data-tree-path="/src/a.ts"]')).not.toBeNull()
  })

  it('拖拽中视觉宽度允许 <160（120px）但停在下限 80px，不为 0 或负数；松手收起后唤出恢复拖前宽度', async () => {
    await mount({ explorerWidth: 200 })
    const sash = container.querySelector<HTMLElement>('[data-explorer-sash]')!
    act(() => {
      sash.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 500, button: 0 }))
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: 580 }))
    })
    expect(paneWidth()).toBe('120px')
    // 继续向右拖过头到 clientX=1200（目标宽 -500）→ 停在视觉下限 80
    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: 1200 }))
    })
    expect(paneWidth()).toBe('80px')
    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: 1200 }))
    })
    expect(pane()).toBeNull()
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="唤出资源管理器"]')!.click() })
    expect(paneWidth()).toBe('200px')
  })

  it('≥160 保持展开且夹紧 [160, 360]：=160 精确值不收起、200 不收起、>360 夹到 360', async () => {
    await mount({ explorerWidth: 280 })
    // 280 - 120 = 160：clientX 500 → 620
    await dragSash([620], 500)
    expect(paneWidth()).toBe('160px')
    expect(JSON.parse(localStorage.getItem('corum.ide.editor.v1:/proj')!).explorerCollapsed).toBe(false)
    // 从 160 向左拖 40 到 200：clientX 620 → 580
    await dragSash([580], 620)
    expect(paneWidth()).toBe('200px')
    expect(JSON.parse(localStorage.getItem('corum.ide.editor.v1:/proj')!).explorerCollapsed).toBe(false)
    // 从 200 向左拖 260 到 460 → 夹紧 360 不收起（clientX 580 → 320）
    await dragSash([320], 580)
    expect(paneWidth()).toBe('360px')
    expect(JSON.parse(localStorage.getItem('corum.ide.editor.v1:/proj')!).explorerCollapsed).toBe(false)
    // 从 360 向右拖到 150（clientX 320 → 530）→ 松手收起，唤出回拖前 360
    await dragSash([480, 530], 320)
    expect(pane()).toBeNull()
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="唤出资源管理器"]')!.click() })
    expect(paneWidth()).toBe('360px')
  })
})

describe('⌘B / Ctrl+B 快捷键切换资源管理器', () => {
  it('收起态按 ⌘B → 按上次宽度 320 展开；展开态按 ⌘B → 收起；Ctrl+B 同样切换；capture 阶段拦截', async () => {
    await mount({ explorerCollapsed: true, explorerWidth: 320 })
    const col = container.querySelector<HTMLElement>('[data-code-editor-column]')!
    let seenPhase = 0
    // document bubble 监听：若 window capture 已 stopPropagation 则不触发
    const docBubbleSpy = vi.fn()
    document.addEventListener('keydown', docBubbleSpy)

    const notPrevented = pressKey({ key: 'b', metaKey: true }, col, (phase) => { seenPhase = phase })
    expect(notPrevented).toBe(false)
    expect(seenPhase).toBe(1) // Event.CAPTURING_PHASE === 1
    expect(docBubbleSpy).not.toHaveBeenCalled()
    document.removeEventListener('keydown', docBubbleSpy)

    expect(paneWidth()).toBe('320px')
    // 展开态按 ⌘B → 收起
    pressKey({ key: 'b', metaKey: true }, col)
    expect(pane()).toBeNull()
    // Ctrl+B（win/linux）→ 展开回 320
    pressKey({ key: 'b', ctrlKey: true }, col)
    expect(paneWidth()).toBe('320px')
    // 先拖到 <160 松手收起后按 Ctrl+B → 仍回上次合法宽度 320
    await dragSash([900], 500)
    expect(pane()).toBeNull()
    pressKey({ key: 'B', ctrlKey: true }, col)
    expect(paneWidth()).toBe('320px')
    // ⌘⇧B 不触发
    pressKey({ key: 'B', metaKey: true, shiftKey: true }, col)
    expect(paneWidth()).toBe('320px')
  })

  it('作用域：焦点在编辑器列外的按钮或编辑器内 input/textarea 时不触发 ⌘B', async () => {
    await mount({ explorerCollapsed: true, explorerWidth: 280 })
    const outsideBtn = document.createElement('button')
    document.body.appendChild(outsideBtn)
    pressKey({ key: 'b', metaKey: true }, outsideBtn)
    expect(pane()).toBeNull()
    outsideBtn.remove()

    const col = container.querySelector<HTMLElement>('[data-code-editor-column]')!
    const input = document.createElement('input')
    const textarea = document.createElement('textarea')
    col.appendChild(input)
    col.appendChild(textarea)
    pressKey({ key: 'b', metaKey: true }, input)
    pressKey({ key: 'b', ctrlKey: true }, textarea)
    expect(pane()).toBeNull()
    input.remove()
    textarea.remove()
  })
})

describe('唤出资源管理器钮的自定义 tooltip（`Wd09p`）', () => {
  it('单栏第 3 钮悬停显示双段 tooltip、移开隐藏、无 title 双显；分栏 B 组第 3 钮同样生效；其它按钮不显示', async () => {
    await mount({ explorerCollapsed: true })
    const openBtn = container.querySelector<HTMLButtonElement>('button[aria-label="唤出资源管理器"]')!
    expect(openBtn.getAttribute('title')).toBeNull()
    expect(document.querySelector('[data-explorer-open-tooltip]')).toBeNull()

    act(() => { openBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
    const tip = document.querySelector<HTMLElement>('[data-explorer-open-tooltip]')
    expect(tip).not.toBeNull()
    expect(tip!.getAttribute('role')).toBe('tooltip')
    expect(tip!.textContent).toBe('资源管理器⌘B')
    expect(tip!.children.length).toBe(2)
    expect(tip!.children[0].textContent).toBe('资源管理器')
    expect(tip!.children[1].textContent).toBe('⌘B')
    expect(tip!.style.top).toBe('74px')
    expect(tip!.style.right).toBe(`${window.innerWidth - 800}px`)
    // 根因守卫：right 定位已右对齐，叠加 translateX(-100%) 会让浮层多左移自身宽
    expect(tip!.style.transform).toBe('')
    expect(editorCss).not.toMatch(/\.explorerOpenTooltip[^{]*\{[^}]*translateX\(-100%\)/)

    act(() => { openBtn.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })) })
    expect(document.querySelector('[data-explorer-open-tooltip]')).toBeNull()

    // 分栏 B 组第 3 钮（分栏自动收起在 editorMainWidth=545 下不触发，用 editorMain mock 宽度改大再挂载）
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const cls = String(this.className)
      if (cls.includes('editorMain')) return { width: 826, height: 900, left: 0, top: 40, right: 826, bottom: 940 } as DOMRect
      return { width: 24, height: 24, left: 776, top: 46, right: 800, bottom: 70 } as DOMRect
    })
    await mount({ splitEditor: true, explorerCollapsed: true, focusedGroup: 'B' })
    const btnB = container.querySelector<HTMLButtonElement>('[data-open-explorer-b]')!
    expect(btnB.getAttribute('title')).toBeNull()
    act(() => { btnB.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
    const tipB = document.querySelector<HTMLElement>('[data-explorer-open-tooltip]')!
    expect(tipB).not.toBeNull()
    expect(tipB.textContent).toBe('资源管理器⌘B')
    act(() => { btnB.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })) })
    const splitBtn = container.querySelector<HTMLButtonElement>('button[aria-label="取消左右分栏"], button[aria-label="拆分编辑器"]')!
    act(() => { splitBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
    expect(document.querySelector('[data-explorer-open-tooltip]')).toBeNull()
  })

  it('CSS 逐值对账 `Wd09p`：height 26 · 1px $glass-border · $menu-bg light/dark · gap 8 · pad [0,9] · center · r0 · 无阴影 · 字号字重色值', () => {
    const box = editorCss.match(/\.explorerOpenTooltip\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(box).not.toBe('')
    expect(box).toMatch(/height:\s*26px/)
    expect(box).toMatch(/border:\s*1px solid var\(--corum-glass-border\)/)
    expect(box).toMatch(/background:\s*#FFFFFF/)
    expect(box).toMatch(/gap:\s*8px/)
    expect(box).toMatch(/padding:\s*0 9px/)
    expect(box).toMatch(/align-items:\s*center/)
    expect(box).toMatch(/border-radius:\s*0/)
    expect(box).toMatch(/box-shadow:\s*none/)
    expect(box).toMatch(/pointer-events:\s*none/)
    expect(box).toMatch(/position:\s*fixed/)
    expect(editorCss).toMatch(/body\[data-ds-dark-theme\]\s+\.explorerOpenTooltip\s*\{\s*background:\s*#1B1B27;?\s*\}/)
    const label = editorCss.match(/\.explorerOpenTooltipLabel\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(label).toMatch(/font-family:\s*'Inter'/)
    expect(label).toMatch(/font-size:\s*calc\(11\.5px \* var\(--corum-ui-font-scale, 1\)\)/)
    expect(label).toMatch(/font-weight:\s*normal/)
    expect(label).toMatch(/color:\s*var\(--dsw-alias-label-primary\)/)
    const key = editorCss.match(/\.explorerOpenTooltipKey\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(key).toMatch(/font-family:\s*'JetBrains Mono'/)
    expect(key).toMatch(/font-size:\s*calc\(10\.5px \* var\(--corum-ui-font-scale, 1\)\)/)
    expect(key).toMatch(/font-weight:\s*normal/)
    expect(key).toMatch(/color:\s*var\(--dsw-alias-label-tertiary\)/)
    const stripStart = editorTsx.indexOf('function EditorTabStrip(')
    const stripEnd = editorTsx.indexOf('function ProjectEditorColumn', stripStart)
    const stripSrc = editorTsx.slice(stripStart, stripEnd)
    const openBtnIdx = stripSrc.indexOf('aria-label="唤出资源管理器"')
    expect(stripSrc.slice(openBtnIdx - 80, openBtnIdx + 400)).not.toContain('title=')
  })
})

describe('树内选中集 selection 收起后保留（真实 ExplorerPane 集成）', () => {
  it('手动选中目录 + ⌘Click 未打开文件组成多选 → ⌘B 收起（ExplorerPane 卸载）→ ⌘B 展开 → 目录/多选选中集仍在', async () => {
    await mount({ explorerCollapsed: false, expandedDirs: [] })
    clickTreePath('/src')
    expect(nodeSelected('/src')).toBe(true)
    clickTreePath('/README.md', { metaKey: true })
    expect(nodeSelected('/src')).toBe(true)
    expect(nodeSelected('/README.md')).toBe(true)

    const col = container.querySelector<HTMLElement>('[data-code-editor-column]')!
    pressKey({ key: 'b', metaKey: true }, col)
    expect(pane()).toBeNull() // ExplorerPane 已卸载
    pressKey({ key: 'b', metaKey: true }, col)
    expect(pane()).not.toBeNull()
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
    expect(nodeSelected('/src')).toBe(true)
    expect(nodeSelected('/README.md')).toBe(true)
  })
})

describe('ExplorerPane 非受控 selection 兜底（不传新 props 的既有调用方兼容）', () => {
  it('不传 selectionPaths/onSelectionChange 时内部 state 正常工作', async () => {
    await act(async () => {
      root.render(createElement(ExplorerPane, {
        listDir: async (p: string) => ({ ok: true, value: { entries: TREE_ENTRIES[p] ?? [] } }),
        generation: { getSnapshot: () => 0, subscribe: () => () => {} },
        workspaceRoot: { get: () => ({ root: '/proj', rootName: 'proj' }) },
        onToggleCollapsed: () => {},
        onOpenFile: () => {},
        activeFilePath: null,
        expandedPaths: [],
        onExpandedChange: () => {},
        refreshGen: 0,
        onCreateFile: () => {},
        onCreateFolder: () => {},
        onDeletePath: () => {},
        onRenamePath: () => {},
        onMovePath: () => {},
        onCopyPath: () => {},
        getAbsolutePath: async () => null,
        revealInFinder: () => {},
        onAddToChat: () => {},
        workspacePath: '/proj',
      }))
      await new Promise(r => setTimeout(r, 20))
    })
    clickTreePath('/README.md')
    expect(nodeSelected('/README.md')).toBe(true)
  })
})

describe('S6 自动收起机制隔离', () => {
  it('shouldAutoCollapseExplorerForSplit 仍只在 <760 触发；explorerBeforeAutoCollapseRef 快照不被拖 sash 污染', async () => {
    expect(shouldAutoCollapseExplorerForSplit(759)).toBe(true)
    expect(shouldAutoCollapseExplorerForSplit(760)).toBe(false)
    await mount({ explorerCollapsed: false, explorerWidth: 340, splitEditor: false })
    const splitBtn = container.querySelector<HTMLButtonElement>('button[aria-label="拆分编辑器"]')!
    act(() => { splitBtn.click() })
    expect(pane()).toBeNull()
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="取消左右分栏"]')!.click() })
    expect(paneWidth()).toBe('340px')
  })
})
