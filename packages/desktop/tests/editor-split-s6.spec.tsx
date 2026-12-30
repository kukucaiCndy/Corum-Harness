// @vitest-environment jsdom
/**
 * S6 · 编辑器 · 分栏（左右）（稿面 `eCkM8`）整改行为验证（MonacoEditor 用桩替换，不启动真实 Monaco）：
 * 1. 工作区可用宽 < 760 开启分栏自动收起右侧面板（记住原宽度与原收起态，写盘仍记用户原偏好），关闭分栏恢复；≥760 不自动收起。
 * 2. 两条分栏 sash 同步拖拽改比例、实时生效、下限 380 不折叠成 0、`setPointerCapture` 抛错不炸、不破坏「点哪栏哪栏聚焦」。
 * 3. 非焦点栏 tab 条拿到 `isFocused=false` 与降级样式类，焦点栏与单栏态不变。
 * 4. `⌘\` / `Ctrl+\` 触发拆分；`⇧⌥⌘C` 复制当前聚焦组路径；避开 Monaco 的 `⇧⌘\` 与 `⌘⌥C`（附 Monaco 0.56 源码证据断言）。
 * 5. B 组 tab-actions 第 3 钮「唤出资源管理器」（A 组只有 2 钮），点击唤出；单栏态行为不变。
 * 6. 不回归：状态栏全局唯一 1 个；资源管理器 `.sash`（160–360）行为不变。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: () => 'typescript',
  MonacoEditor: (props: { file: { path: string }; registerBridge?: boolean }) => (
    createElement('div', { 'data-mock-monaco': props.file.path, 'data-bridge': String(props.registerBridge !== false) })
  ),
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

let container: HTMLDivElement
let root: Root
let projectStates: Map<string, unknown>
/** 模拟开启分栏前 `.editorMain` 的实际可用宽度（工作区可用宽度，不含资源管理器）。 */
let editorMainWidth: number
let writeTextMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  localStorage.clear()
  editorMainWidth = 545 // 826 面板展开 280 资源管理器时的默认编辑器可用宽
  writeTextMock = vi.fn(async () => {})
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: writeTextMock } })
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get() {
      if (String(this.className).includes('editorMain')) return editorMainWidth
      if (String(this.className).includes('tabBarsRow') || String(this.className).includes('editorSplitRow')) return 826
      return 0
    },
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const cls = String(this.className)
    if (cls.includes('editorMain')) {
      return { width: editorMainWidth, height: 900, left: 0, top: 0, right: editorMainWidth, bottom: 900 } as DOMRect
    }
    if (cls.includes('tabBarsRow') || cls.includes('editorSplitRow')) {
      return { width: 826, height: cls.includes('tabBarsRow') ? 36 : 800, left: 100, top: 0, right: 926, bottom: 800 } as DOMRect
    }
    return { width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 } as DOMRect
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)

  projectStates = new Map()
  projectStates.set('/proj', {
    tabs: ['/src/panel.tsx', '/src/sidebar.tsx'],
    activePath: '/src/sidebar.tsx',
    openTabs: [makeTab('/src/panel.tsx'), makeTab('/src/sidebar.tsx')],
    tabsB: ['/styles/theme.css', '/docs/README.md'],
    activePathB: '/styles/theme.css',
    openTabsB: [makeTab('/styles/theme.css'), makeTab('/docs/README.md')],
    splitEditor: false,
    focusedGroup: 'A',
    explorerWidth: 280,
    explorerCollapsed: false,
    expandedDirs: [],
  })
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function remount(overrides: Record<string, unknown> = {}): Promise<void> {
  act(() => { root.unmount() })
  container.innerHTML = ''
  root = createRoot(container)
  await mount(overrides)
}

async function mount(overrides: Record<string, unknown> = {}): Promise<void> {
  projectStates.set('/proj', { ...(projectStates.get('/proj') as object), ...overrides })
  const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
  const injected = {
    workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
    projectStates,
    closeRegion: () => {},
    editorApi: { openFile: null, openContentDiff: null, hasUnsavedChanges: null, toggleExplorer: null },
    showEditor: () => {},
    explorer: {
      listDir: async () => ({ ok: true, value: { entries: [] } }),
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: { get: () => workspaceSnapshot },
    },
    readFile: async (path: string) => ({ ok: true, value: { content: `// ${path}\nexport const value = 1\n`, language: 'typescript' } }),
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
  await act(async () => { root.render(createElement(EditorColumn as never, injected)) })
}

function actionButtons(group: 'A' | 'B'): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll(`[data-tab-strip="${group}"] [class*="editorActions"] button`))
}

function splitClick(selector: string, clientX: number, pointerId = 7): void {
  const el = container.querySelector<HTMLElement>(selector)!
  act(() => {
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX, pointerId, button: 0 }))
  })
}

function pointerMove(clientX: number, pointerId = 7): void {
  act(() => {
    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, clientX, pointerId }))
  })
}

function pointerUp(clientX: number, pointerId = 7): void {
  act(() => {
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX, pointerId }))
  })
}

function paneGrow(group: 'A' | 'B'): number {
  const el = container.querySelector<HTMLElement>(`[data-editor-group="${group}"]`)!
  return Number(el.style.flexGrow)
}

function stripGrow(group: 'A' | 'B'): number {
  const el = container.querySelector<HTMLElement>(`[data-tab-strip="${group}"]`)!
  return Number(el.style.flexGrow)
}

function pressKey(init: KeyboardEventInit, target?: EventTarget): boolean {
  let dispatched = true
  act(() => {
    dispatched = (target ?? window).dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
  })
  return dispatched
}

describe('S6 分栏：窄宽自动收起右侧面板', () => {
  it('可用宽 545（<760）开启分栏 → 自动收起资源管理器、释放宽度，写盘仍记用户原 explorerCollapsed=false；关闭分栏恢复原收起态与原宽度 320', async () => {
    await mount({ explorerWidth: 320, explorerCollapsed: false })
    expect(container.querySelector('[data-explorer-right-pane]')).not.toBeNull()

    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="拆分编辑器"]')!.click() })
    expect(container.querySelectorAll('[data-tab-strip]').length).toBe(2)
    // 自动收起后资源管理器消失，编辑器列吃满
    expect(container.querySelector('[data-explorer-right-pane]')).toBeNull()
    // 持久化不污染用户原偏好（localStorage 与 projectStates 均保留原 collapsed=false）
    const stored = JSON.parse(localStorage.getItem('corum.ide.editor.v1:/proj')!)
    expect(stored.explorerCollapsed).toBe(false)
    expect((projectStates.get('/proj') as { explorerCollapsed: boolean }).explorerCollapsed).toBe(false)

    // 关闭分栏 → 恢复原收起态（展开）与原宽度 320
    act(() => { container.querySelector<HTMLButtonElement>('[data-tab-strip="A"] button[aria-label="取消左右分栏"]')!.click() })
    expect(container.querySelectorAll('[data-tab-strip]').length).toBe(1)
    const pane = container.querySelector<HTMLElement>('[data-explorer-right-pane]')
    expect(pane).not.toBeNull()
    expect(pane!.style.width).toBe('320px')
  })

  it('分栏自动收起期间用户手动唤出资源管理器后，关闭分栏尊重用户最新选择（不再回滚成收起）', async () => {
    await mount()
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="拆分编辑器"]')!.click() })
    expect(container.querySelector('[data-explorer-right-pane]')).toBeNull()
    // 点 B 组第 3 钮唤出资源管理器
    act(() => { container.querySelector<HTMLButtonElement>('[data-open-explorer-b]')!.click() })
    expect(container.querySelector('[data-explorer-right-pane]')).not.toBeNull()
    // 关闭分栏：保持用户刚唤出的展开态
    act(() => { container.querySelector<HTMLButtonElement>('[data-tab-strip="A"] button[aria-label="取消左右分栏"]')!.click() })
    expect(container.querySelector('[data-explorer-right-pane]')).not.toBeNull()
  })

  it('开启分栏前原资源管理器已是收起态：关闭分栏仍恢复为收起态（不记忆成展开）', async () => {
    editorMainWidth = 700 // 即便原本收起，700 < 760 也触发记录快照
    await mount({ explorerCollapsed: true, explorerWidth: 280 })
    expect(container.querySelector('[data-explorer-right-pane]')).toBeNull()
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="拆分编辑器"]')!.click() })
    expect(container.querySelector('[data-explorer-right-pane]')).toBeNull()
    act(() => { container.querySelector<HTMLButtonElement>('[data-tab-strip="A"] button[aria-label="取消左右分栏"]')!.click() })
    expect(container.querySelector('[data-explorer-right-pane]')).toBeNull()
  })

  it('可用宽 ≥760（如 826）开启分栏：不自动收起资源管理器，保持用户原状', async () => {
    editorMainWidth = 826
    await mount()
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="拆分编辑器"]')!.click() })
    expect(container.querySelectorAll('[data-tab-strip]').length).toBe(2)
    expect(container.querySelector('[data-explorer-right-pane]')).not.toBeNull()
  })
})

describe('S6 分栏：两条 sash 同步拖拽与焦点跟随', () => {
  it('tab 条 sash 与编辑区 sash 共享比例、实时改宽（未松手已生效）、下限 380、setPointerCapture 抛 NotFoundError 不炸', async () => {
    await mount({ splitEditor: true })
    // 模拟仓内记录的坑：合成 pointerId 下 setPointerCapture / releasePointerCapture 抛 NotFoundError
    HTMLElement.prototype.setPointerCapture = () => { throw new DOMException('Invalid pointer id', 'NotFoundError') }
    HTMLElement.prototype.releasePointerCapture = () => { throw new DOMException('Invalid pointer id', 'NotFoundError') }

    // 初始 50/50（等宽）：A、B pane 与两条 tab 条份额一致
    expect(paneGrow('A')).toBeCloseTo(0.5)
    expect(paneGrow('B')).toBeCloseTo(0.5)

    // 在 tab 条 sash 上按下（row 左缘 x=100，可用宽 825）
    splitClick('[data-editor-tab-sash]', 513)
    // 拖到 x=500（A 目标宽 400px，B 425px，均 ≥380）—— 未发 pointerup，断言实时生效
    pointerMove(500)
    expect(paneGrow('A') * 825).toBeCloseTo(400)
    expect(paneGrow('B') * 825).toBeCloseTo(425)
    // 两条 sash 同步：tab 条 flexGrow 与编辑区 pane flexGrow 严格相等
    expect(stripGrow('A')).toBeCloseTo(paneGrow('A'))
    expect(stripGrow('B')).toBeCloseTo(paneGrow('B'))

    // 继续向左拖出界（x=50 < 左缘 100）→ A 停在 380 下限，不折叠成 0
    pointerMove(50)
    expect(paneGrow('A') * 825).toBeCloseTo(380)
    expect(paneGrow('B') * 825).toBeCloseTo(445)
    pointerUp(50)
    // 松手后再 move 不再改宽
    pointerMove(400)
    expect(paneGrow('A') * 825).toBeCloseTo(380)

    // 拖下方编辑区 sash：拖到最右（x=1100）→ B 停在 380 下限
    splitClick('[data-editor-split-sash]', 500)
    pointerMove(1100)
    expect(paneGrow('B') * 825).toBeCloseTo(380)
    expect(paneGrow('A') * 825).toBeCloseTo(445)
    expect(stripGrow('B')).toBeCloseTo(paneGrow('B'))
    pointerUp(1100)
  })

  it('拖拽 sash 不破坏「点哪一栏哪一栏聚焦」', async () => {
    await mount({ splitEditor: true, focusedGroup: 'A' })
    // 点 B 组 pane 内空白 → B 成为聚焦组（bridge 切到 B）
    act(() => {
      container.querySelector<HTMLElement>('[data-editor-group="B"]')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    })
    expect(container.querySelector('[data-tab-strip="B"]')!.getAttribute('data-tab-strip-focused')).toBe('true')
    expect(container.querySelector('[data-tab-strip="A"]')!.getAttribute('data-tab-strip-focused')).toBe('false')
    expect(container.querySelector('[data-mock-monaco="/styles/theme.css"]')?.getAttribute('data-bridge')).toBe('true')
    expect(container.querySelector('[data-mock-monaco="/src/sidebar.tsx"]')?.getAttribute('data-bridge')).toBe('false')

    // 拖 sash 后焦点仍留在 B（不被抢回 A）；x=530 → A 目标宽 430，B 395
    splitClick('[data-editor-split-sash]', 513)
    pointerMove(530)
    pointerUp(530)
    expect(container.querySelector('[data-tab-strip="B"]')!.getAttribute('data-tab-strip-focused')).toBe('true')
    expect(paneGrow('A') * 825).toBeCloseTo(430)
  })
})

describe('S6 分栏：非焦点栏 tab 视觉与 B 组动作组', () => {
  it('isFocused 只传给聚焦组：非焦点栏有 tabsUnfocused 降级类且无整栏描边样式，切焦后跟随切换；单栏恒 true 不带降级类', async () => {
    await mount({ splitEditor: true, focusedGroup: 'A' })
    const stripA = container.querySelector<HTMLElement>('[data-tab-strip="A"]')!
    const stripB = container.querySelector<HTMLElement>('[data-tab-strip="B"]')!
    expect(stripA.dataset.tabStripFocused).toBe('true')
    expect(stripA.className).not.toContain('tabsUnfocused')
    expect(stripB.dataset.tabStripFocused).toBe('false')
    expect(stripB.className).toContain('tabsUnfocused')
    // 非焦点栏的 active tab 存在且不带 inline 描边
    const activeB = stripB.querySelector<HTMLElement>('[data-editor-tab][data-tab-active]')!
    expect(activeB).not.toBeNull()
    expect(activeB.style.border).toBe('')
    expect(stripB.style.border).toBe('')

    // 点 A 组 active tab 使焦点留在 A，再点 B 组非 active tab 使焦点转到 B：降级类切到 A
    act(() => { stripB.querySelector<HTMLElement>('[data-editor-tab="/docs/README.md"]')!.click() })
    expect(container.querySelector('[data-tab-strip="A"]')!.className).toContain('tabsUnfocused')
    expect(container.querySelector('[data-tab-strip="B"]')!.className).not.toContain('tabsUnfocused')

    // 单栏态：不带 tabsUnfocused，isFocused=true
    editorMainWidth = 826
    await remount({ splitEditor: false, explorerCollapsed: true })
    const single = container.querySelector<HTMLElement>('[data-tab-strip="A"]')!
    expect(single.dataset.tabStripFocused).toBe('true')
    expect(single.className).not.toContain('tabsUnfocused')
  })

  it('B 组 tab-actions 第 3 钮「唤出资源管理器」26×26 / 13×13 panel-right-open，A 组只有 2 钮；单栏态门控不变', async () => {
    await mount({ splitEditor: true, explorerCollapsed: false })
    // A 组恒 2 钮（拆分 + 终端），即使分栏自动收起态或资源管理器展开态都不出现第 3 钮
    expect(actionButtons('A').length).toBe(2)
    // B 组 3 钮
    const bBtns = actionButtons('B')
    expect(bBtns.length).toBe(3)
    const openBtn = bBtns[2]
    expect(openBtn.getAttribute('aria-label')).toBe('唤出资源管理器')
    expect(openBtn.className).toContain('btnOpenExplorerSplit')
    const icon = openBtn.querySelector('svg.lucide-panel-right-open')
    expect(icon, 'B 组第 3 钮必须是 panel-right-open 图标').not.toBeNull()
    expect(icon!.getAttribute('width')).toBe('13')
    expect(icon!.getAttribute('height')).toBe('13')

    // 分栏态点击唤出（即便 explorerCollapsed=false 时也复用 forceOpen=true 唤出，不反向收起）
    act(() => { openBtn.click() })
    expect(container.querySelector('[data-explorer-right-pane]')).not.toBeNull()

    // 单栏态：explorerCollapsed=false 只有 2 钮；explorerCollapsed=true 才出现原 `btnOpenExplorer`（15×15 图标）
    await remount({ splitEditor: false, explorerCollapsed: false })
    expect(actionButtons('A').length).toBe(2)
    await remount({ splitEditor: false, explorerCollapsed: true })
    expect(actionButtons('A').length).toBe(3)
    const singleOpen = actionButtons('A')[2]
    expect(singleOpen.className).toContain('btnOpenExplorer')
    expect(singleOpen.className).not.toContain('btnOpenExplorerSplit')
    expect(singleOpen.querySelector('svg.lucide-panel-right-open')!.getAttribute('width')).toBe('15')
  })
})

describe('S6 快捷键：⌘\\ / Ctrl+\\ 拆分与 ⇧⌥⌘C 复制路径', () => {
  it('mac metaKey+\\ 与 win/linux ctrlKey+\\ 均触发拆分/取消；⇧⌘\\（上下分栏占位）与编辑器外输入框内不触发', async () => {
    await mount()
    expect(container.querySelectorAll('[data-tab-strip]').length).toBe(1)
    const targetInsideEditor = container.querySelector<HTMLElement>('[data-code-editor-column]')!

    // mac ⌘\ 开启
    const notPrevented1 = pressKey({ key: '\\', metaKey: true }, targetInsideEditor)
    expect(notPrevented1, '⌘\\ 必须 preventDefault 拦截').toBe(false)
    expect(container.querySelectorAll('[data-tab-strip]').length).toBe(2)

    // win/linux Ctrl+\ 关闭
    const notPrevented2 = pressKey({ key: '\\', ctrlKey: true }, targetInsideEditor)
    expect(notPrevented2).toBe(false)
    expect(container.querySelectorAll('[data-tab-strip]').length).toBe(1)

    // ⇧⌘\ 不触发（稿面「不做上下分栏」，⇧⌘\ 为右键 disabled 占位）
    pressKey({ key: '\\', metaKey: true, shiftKey: true }, targetInsideEditor)
    expect(container.querySelectorAll('[data-tab-strip]').length).toBe(1)

    // 焦点在编辑器外的 input：不抢键
    const outsideInput = document.createElement('input')
    document.body.appendChild(outsideInput)
    pressKey({ key: '\\', metaKey: true }, outsideInput)
    expect(container.querySelectorAll('[data-tab-strip]').length).toBe(1)
    outsideInput.remove()
  })

  it('Monaco 0.56 源码核查：CtrlCmd+Backslash 与 Shift+Alt+CtrlCmd+KeyC 均无 Monaco 内建绑定，且我们的监听不抢 Monaco 的 ⌘⇧\\ / ⌘⌥C', () => {
    const monacoEsm = join(process.cwd(), 'node_modules/monaco-editor/esm/vs')
    const bracketSrc = readFileSync(join(monacoEsm, 'editor/contrib/bracketMatching/browser/bracketMatching.js'), 'utf8')
    // Monaco 唯一引用 KeyCode.Backslash 键绑的位置是 CtrlCmd + Shift + Backslash（跳括号），不带 Shift 的 CtrlCmd+Backslash 未占用
    expect(bracketSrc).toContain('2048 /* KeyMod.CtrlCmd */ | 1024 /* KeyMod.Shift */ | 93 /* KeyCode.Backslash */')
    // 扫描 vs/editor 下全部 JS：凡出现 `93 /* KeyCode.Backslash */` 的 primary/secondary 组合必须带 Shift
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.js') ? [join(dir, e.name)] : [])
    const backslashLines = walk(join(monacoEsm, 'editor')).flatMap(file =>
      readFileSync(file, 'utf8').split('\n').filter(l => l.includes('KeyCode.Backslash') && (l.includes('primary') || l.includes('secondary') || l.includes('mac:'))),
    )
    expect(backslashLines.length).toBeGreaterThan(0)
    for (const line of backslashLines) {
      expect(line, `Monaco 若占用无 Shift 的 CtrlCmd+Backslash 需在此发现：${line}`).toContain('KeyMod.Shift')
    }
    // Shift+Alt+CtrlCmd+KeyC（⇧⌥⌘C）未被占用；Monaco 占用的是 Alt+C（win/linux 大小写）与 ⌘⌥C（mac 大小写），二者均无 Shift
    const findModelSrc = readFileSync(join(monacoEsm, 'editor/contrib/find/browser/findModel.js'), 'utf8')
    expect(findModelSrc).toContain('primary: 512 /* KeyMod.Alt */ | 33 /* KeyCode.KeyC */')
    expect(findModelSrc).toContain('mac: { primary: 2048 /* KeyMod.CtrlCmd */ | 512 /* KeyMod.Alt */ | 33 /* KeyCode.KeyC */ }')
  })

  it('⇧⌥⌘C 复制当前聚焦组绝对路径；不带 Shift 的 ⌘⌥C 不触发（保留给 Monaco 查找大小写切换）', async () => {
    await mount({ splitEditor: true, focusedGroup: 'B' })
    const editorEl = container.querySelector<HTMLElement>('[data-code-editor-column]')!

    // 不带 Shift 的 ⌘⌥C：不触发复制路径
    pressKey({ key: 'c', metaKey: true, altKey: true }, editorEl)
    expect(writeTextMock).not.toHaveBeenCalled()

    // ⇧⌥⌘C（大写 C 或小写 c 均可）：复制聚焦组 B 的 activePath '/styles/theme.css'
    const ok = pressKey({ key: 'C', metaKey: true, shiftKey: true, altKey: true }, editorEl)
    expect(ok).toBe(false)
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(writeTextMock).toHaveBeenCalledWith('/abs/proj/styles/theme.css')

    // win/linux Ctrl+Shift+Alt+C 同样可用
    writeTextMock.mockClear()
    pressKey({ key: 'c', ctrlKey: true, shiftKey: true, altKey: true }, editorEl)
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(writeTextMock).toHaveBeenCalledWith('/abs/proj/styles/theme.css')
  })
})

describe('S6 不回归：状态栏唯一、资源管理器 sash 160–360 不变', () => {
  it('分栏与单栏态状态栏均只有 1 个；资源管理器 .sash 仍按 160–360 拖拽', async () => {
    await mount({ splitEditor: true, explorerCollapsed: false })
    expect(container.querySelectorAll('[data-editor-statusbar]').length).toBe(1)

    // 资源管理器右侧面板仍在（宽 826 默认测试环境非 760 自动收起仅在「开启」瞬间触发，挂载分栏恢复态另测；
    // 这里初始 splitEditor=true 且 editorMainWidth=545 时挂载首帧检查也会自动收起 → 先把 editorMainWidth 调大验证资源管理器在场）
    editorMainWidth = 826
    await remount({ splitEditor: false, explorerCollapsed: false, explorerWidth: 280 })
    expect(container.querySelectorAll('[data-editor-statusbar]').length).toBe(1)
    const explorerSash = container.querySelector<HTMLElement>('[data-explorer-sash]')!
    expect(explorerSash).not.toBeNull()
    expect(explorerSash.className).toContain('sash')
    expect(explorerSash.className).not.toContain('tabBarSash')

    const paneBefore = container.querySelector<HTMLElement>('[data-explorer-right-pane]')!
    expect(paneBefore.style.width).toBe('280px')
    // 向左拖 50px → 资源管理器变宽 330（原逻辑 delta 取反）
    act(() => {
      explorerSash.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 500, button: 0 }))
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: 450 }))
    })
    expect(container.querySelector<HTMLElement>('[data-explorer-right-pane]')!.style.width).toBe('330px')
  })

  it('≥160 精确停在 160 不收起、保持 160px', async () => {
    editorMainWidth = 826
    await mount({ splitEditor: false, explorerCollapsed: false, explorerWidth: 280 })
    const explorerSash = container.querySelector<HTMLElement>('[data-explorer-sash]')!
    act(() => {
      explorerSash.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 500, button: 0 }))
      // 向右拖 120px（clientX 500→620）→ 目标宽 280-120=160 精确值
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: 620 }))
    })
    expect(container.querySelector<HTMLElement>('[data-explorer-right-pane]')!.style.width).toBe('160px')
    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: 620 }))
    })
    expect(container.querySelector<HTMLElement>('[data-explorer-right-pane]')!.style.width).toBe('160px')
    expect(container.querySelector('[data-explorer-sash]')).not.toBeNull()
    expect(JSON.parse(localStorage.getItem('corum.ide.editor.v1:/proj')!).explorerCollapsed).toBe(false)
  })

  it('<160 拖拽中视觉下限不为负、松手即收起、唤出恢复拖前合法宽度', async () => {
    editorMainWidth = 826
    await mount({ splitEditor: false, explorerCollapsed: false, explorerWidth: 280 })
    const explorerSash = container.querySelector<HTMLElement>('[data-explorer-sash]')!
    act(() => {
      explorerSash.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 500, button: 0 }))
      // 向右拖远超 160（目标宽 280 - 950 = -670）→ 拖拽中视觉下限停在 80px，不为 0 或负数
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: 1450 }))
    })
    expect(container.querySelector<HTMLElement>('[data-explorer-right-pane]')!.style.width).toBe('80px')
    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: 1450 }))
    })
    // 松手即收起：右列与 sash 消失，唤出第 3 钮出现，不弹确认
    expect(container.querySelector('[data-explorer-right-pane]')).toBeNull()
    expect(container.querySelector('[data-explorer-sash]')).toBeNull()
    expect(container.querySelector('[role="dialog"]')).toBeNull()
    const openBtn = container.querySelector<HTMLButtonElement>('button[aria-label="唤出资源管理器"]')!
    expect(openBtn).not.toBeNull()
    // explorerWidth 未被 <160 非法值污染，持久化仍是拖前合法值 280 与 collapsed=true
    const stored = JSON.parse(localStorage.getItem('corum.ide.editor.v1:/proj')!)
    expect(stored.explorerWidth).toBe(280)
    expect(stored.explorerCollapsed).toBe(true)
    // 点唤出钮按上次宽度 280 回来
    act(() => { openBtn.click() })
    expect(container.querySelector<HTMLElement>('[data-explorer-right-pane]')!.style.width).toBe('280px')
  })
})
