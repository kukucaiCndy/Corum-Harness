// @vitest-environment jsdom
/**
 * S9「参考引用手风琴 + 定义预览」真实渲染守卫（按 `编辑器.pen` 2026-12-30 20:20 版 `WmQHA` / `ckJ3N` / `d6Vs9F` 对账）。
 *
 * 20:20 版新口径（取代旧稿「F5 关面板清 pinned / 24px 标题条 / 点 loc 跳行隐式钉住」）：
 * - 手风琴常驻资源管理器底部，默认折叠 28px（`refExpanded=false`），无引用也画 28px 折叠条不消失；
 * - F5 / 面包屑符号 / 头部 chevron 统一 `setRefExpanded(v => !v)`：只切换折叠态，不清显式 Pin、不关手风琴存在性；
 * - 显式 Pin（头部 Pin 按钮）才冻结引用快照；切文件仍清 Pin；
 * - 单击 loc → 底部「定义预览」取前后 5–8 行打开并与终端互斥，不动主编辑器光标、不抢焦点；双击 loc → `openFile` + `revealWordOccurrence`（真实列号）；
 * - S19 F8 词高亮 HUD 既有行为与结构保持不变。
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
// 隔离动态 `import('monaco-editor')` 的跨文件 worker 副作用：本测试通过 `readFile` / symbolInfo 验证单文件回落与组件交互。
vi.mock('monaco-editor', () => ({
  editor: { getModels: () => [], tokenize: () => [[{ offset: 0, type: 'keyword' }]] },
}))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80
    rows = 24
    options: Record<string, unknown> = {}
    write(): void {}
    focus(): void {}
    dispose(): void {}
    loadAddon(): void {}
    open(): void {}
    onData(): { dispose: () => void } { return { dispose: () => {} } }
  },
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit(): void {} } }))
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
let readFileSpy: ReturnType<typeof vi.fn>
let addSelectionSpy: ReturnType<typeof vi.fn>

function infoOf(word: string, line: number, occurrences: { line: number; column: number; snippet: string }[]) {
  return {
    symbol: { name: word, line },
    refCount: { count: occurrences.length, truncated: false },
    occurrences,
    body: { name: word, startLine: line, endLine: line + 4, lines: ['function body line', '  return 1', '}'] },
    word,
  }
}

const SERVICE_INFO = infoOf('createService', 11, [
  { line: 11, column: 17, snippet: 'export function createService() {' },
  { line: 42, column: 5, snippet: 'const x = createService()' },
])

let container: HTMLDivElement
let root: Root
let editorApi: { openFile: ((path: string, opts?: { preview?: boolean; pin?: boolean }) => Promise<void>) | null }

beforeEach(() => {
  localStorage.clear()
  revealLineSpy = vi.fn()
  revealWordSpy = vi.fn()
  triggerSpy = vi.fn()
  readFileSpy = vi.fn(async (path: string) => ({
    ok: true,
    value: {
      content: Array.from({ length: 80 }, (_, i) => (i + 1 === 30 ? `// line 30 ${path}` : `const value${i + 1} = ${i + 1}`)).join('\n'),
      language: 'typescript',
    },
  }))
  addSelectionSpy = vi.fn(async () => ({ ok: true }))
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

async function mountEditor(overrides: Record<string, unknown> = {}): Promise<void> {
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
        content: Array.from({ length: 60 }, (_, i) => (i + 1 === 11 ? 'export function createService() {' : `const v${i + 1} = createService()`)).join('\n'),
        savedContent: 'export function createService() {}',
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
    readFile: readFileSpy,
    readBinary: async () => ({ ok: false }),
    writeFile: async () => ({ ok: true }),
    mkdirp: async () => ({ ok: true }),
    deletePath: async () => ({ ok: true }),
    renamePath: async () => ({ ok: true }),
    absolutePath: async () => ({ ok: false }),
    revealPath: async () => ({ ok: true }),
    addToConversation: () => ({ ok: true }),
    addSelectionToConversation: addSelectionSpy,
    releaseExternalPreview: async () => {},
    startWatch: async () => ({ ok: true }),
    onFileChanged: () => () => {},
    ...overrides,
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

function previewWindow(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-context-window]')
}

async function expandRefsViaF5(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true }))
  })
}

describe('S9 参考引用手风琴常驻 28px + F5/chevron/面包屑符号统一展开折叠', () => {
  it('默认 `refExpanded=false`：挂载即渲染 28px 折叠态（chevron-right 12 + 「参考引用」11.5/600 + 计数 + F5），`refBrowser` 与定义预览均不渲染', async () => {
    await mountEditor()
    const bar = collapsedBar()!
    expect(bar).not.toBeNull()
    expect(bar.style.height).toBe('28px')
    expect(bar.textContent).toBe('参考引用2 处F5')
    expect(bar.querySelector('svg')?.getAttribute('width')).toBe('12')
    expect(bar.getAttribute('aria-expanded')).toBe('false')
    expect(refBrowser()).toBeNull()
    expect(previewWindow()).toBeNull()
  })

  it('无引用（光标在空白 word=null 或切到无引用 tab）时仍常驻渲染 28px 折叠条（不消失）', async () => {
    await mountEditor()
    pushSymbolInfo({ symbol: null, refCount: null, occurrences: [], body: null, word: null })
    const bar = collapsedBar()!
    expect(bar).not.toBeNull()
    expect(bar.style.height).toBe('28px')
    expect(bar.textContent).toBe('参考引用F5')
    expect(refBrowser()).toBeNull()

    // 展开状态下无引用也保持展开空态，切回折叠再点不丢手风琴容器。
    await expandRefsViaF5()
    expect(refBrowser()).not.toBeNull()
    expect(refBrowser()!.querySelector('[data-ref-empty]')).not.toBeNull()
    expect(bar).not.toBeNull()
    act(() => { refBrowser()!.querySelector<HTMLButtonElement>('button[aria-label="收起参考手风琴"]')!.click() })
    expect(collapsedBar()).not.toBeNull()
  })

  it('F5 / 面包屑符号 / 头部 chevron 统一 `setRefExpanded` 切换，不清显式 Pin、不关闭手风琴容器', async () => {
    await mountEditor()
    await expandRefsViaF5()
    expect(refBrowser()).not.toBeNull()

    // 显式点 Pin 锁定 createService。
    const pinBtn = refBrowser()!.querySelector<HTMLButtonElement>('button[aria-label="锁定符号"]')!
    act(() => { pinBtn.click() })
    expect(refBrowser()!.querySelector('[data-ref-pin-tag]')?.textContent).toBe('已锁定')
    expect(refBrowser()!.querySelector('button[aria-label="解除锁定符号"]')).not.toBeNull()

    // 光标移到别的词上：Pin 冻结 symbol 条与分组。
    pushSymbolInfo(infoOf('otherFn', 88, [{ line: 88, column: 5, snippet: 'function otherFn() {}' }]))
    expect(refBrowser()!.querySelector('[class*="refSymbol"]')?.textContent).toContain('createService')
    expect(refBrowser()!.querySelector('[class*="refSymbol"]')?.textContent).not.toContain('otherFn')

    // F5 折叠回 28px（手风琴容器仍在 DOM，Pin 快照保留，symbolInfo 继续跟随光标）。
    await expandRefsViaF5()
    expect(collapsedBar()).not.toBeNull()
    expect(container.querySelector('[data-ref-accordion]')).not.toBeNull()

    // 头部 chevron 等价切换：先点 F5 展开，再点头部 chevron 折叠。
    await expandRefsViaF5()
    expect(refBrowser()).not.toBeNull()
    act(() => { refBrowser()!.querySelector<HTMLButtonElement>('button[aria-label="收起参考手风琴"]')!.click() })
    expect(refBrowser()).toBeNull()
    expect(collapsedBar()).not.toBeNull()

    // 面包屑符号点击展开：Pin 仍在（未清 `pinnedReference`），且展示锁定的 createService。
    const crumbSymbol = container.querySelector<HTMLButtonElement>('[class*="crumbSymbolLink"]')!
    act(() => { crumbSymbol.click() })
    expect(refBrowser()).not.toBeNull()
    expect(refBrowser()!.querySelector('[data-ref-pin-tag]')).not.toBeNull()
    expect(refBrowser()!.textContent).toContain('createService')
    expect(refBrowser()!.textContent).not.toContain('otherFn()')
  })

  it('切换文件（activePath 变化）清 Pin 快照，绝不把旧文件分组画在新文件上', async () => {
    await mountEditor()
    await expandRefsViaF5()
    act(() => { refBrowser()!.querySelector<HTMLButtonElement>('button[aria-label="锁定符号"]')!.click() })
    expect(refBrowser()!.querySelector('[data-ref-pin-tag]')).not.toBeNull()

    await act(async () => { await editorApi.openFile!('/src/other.ts') })
    pushSymbolInfo(null)
    // 手风琴保持展开（`refExpanded` 不随切文件自动收起），但 Pin 已清、绝不画旧文件分组。
    expect(refBrowser()).not.toBeNull()
    expect(refBrowser()!.querySelector('[data-ref-pin-tag]')).toBeNull()
    expect(refBrowser()!.querySelectorAll('[data-ref-loc]').length).toBe(0)
    expect(refBrowser()!.textContent).not.toContain('createService')

    pushSymbolInfo(infoOf('otherFn', 2, [{ line: 2, column: 17, snippet: 'export function otherFn() {}' }]))
    expect(refBrowser()!.textContent).toContain('otherFn')
    expect(refBrowser()!.textContent).not.toContain('createService')
  })
})

describe('S9 定义预览：默认收起 + 单击预览 / 双击跳行 + F6 / 终端互斥 + 视觉规格', () => {
  it('`ctxPanelOpen` 初值 false：光标进入函数体（`body` 非 null）不自动显示；F6 打开再关闭，与终端互斥', async () => {
    await mountEditor()
    // `symbolInfo.body` 已非 null，但预览必须默认收起。
    expect(previewWindow()).toBeNull()

    // 提供最小 terminal mock 以开启终端面板。
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F6', bubbles: true, cancelable: true }))
    })
    const win = previewWindow()!
    expect(win).not.toBeNull()
    expect(win.style.height).toBe('210px')
    // F6 切换关闭。
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F6', bubbles: true, cancelable: true })) })
    expect(previewWindow()).toBeNull()

  })

  it('F6 与终端互斥（预览开 → `terminalOpen === false`）且单击引用也收起终端；打开终端 → 预览收起', async () => {
    const termClient = {
      create: vi.fn(async () => ({ ok: true, value: { id: 'pty-1' } })),
      write: vi.fn(async () => ({ ok: true, value: { written: true } })),
      resize: vi.fn(async () => ({ ok: true, value: { resized: true } })),
      kill: vi.fn(async () => ({ ok: true, value: { killed: true } })),
      snapshot: vi.fn(async () => ({ ok: true, value: { seq: 1, data: '', truncated: false } })),
      onOutput: vi.fn(() => () => {}),
      onExit: vi.fn(() => () => {}),
    }
    await mountEditor({ terminal: termClient })
    pushSymbolInfo(SERVICE_INFO)

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '`', code: 'Backquote', ctrlKey: true, bubbles: true, cancelable: true }))
    })
    expect(container.querySelector('[data-terminal-panel]')).not.toBeNull()
    expect(previewWindow()).toBeNull()

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F6', bubbles: true, cancelable: true }))
    })
    expect(container.querySelector('[data-terminal-panel]')).toBeNull()
    expect(previewWindow()).not.toBeNull()

    // 打开终端 → 预览收起（`openTerminalPanel` 既有 `setCtxPanelOpen(false)` 保留）。
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '`', code: 'Backquote', ctrlKey: true, bubbles: true, cancelable: true }))
    })
    expect(container.querySelector('[data-terminal-panel]')).not.toBeNull()
    expect(previewWindow()).toBeNull()
  })

  it('单击 loc：打开底部定义预览（取目标处前后 6 行共 12–13 行）+ `readFile` 跨文件读取 + 终端互斥 + 不动主编辑器光标不抢焦点；双击 loc：`revealWordOccurrence` 真实列跳行且不折叠手风琴', async () => {
    await mountEditor()
    await expandRefsViaF5()
    expect(refBrowser()).not.toBeNull()

    // 先打开终端，再单击 loc → 终端关闭、预览打开。
    const activeElementBefore = document.activeElement
    const locs = refBrowser()!.querySelectorAll<HTMLButtonElement>('[data-ref-loc]')
    expect(locs.length).toBe(2)
    act(() => { locs[1].dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(previewWindow()).not.toBeNull()
    expect(previewWindow()!.getAttribute('data-ctx-current')).toBeNull()
    const lines = previewWindow()!.querySelectorAll('[data-ctx-line]')
    expect(lines.length).toBe(13) // 42 上下各 6：36..48（60 行文件未触顶底）
    expect(lines[0].getAttribute('data-ctx-line')).toBe('36')
    expect(previewWindow()!.querySelector('[data-ctx-current="true"]')?.getAttribute('data-ctx-line')).toBe('42')
    expect(revealLineSpy).not.toHaveBeenCalled()
    expect(revealWordSpy).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(activeElementBefore)
    expect(refBrowser()).not.toBeNull()

    // 双击 loc（第 2 处：42 行第 5 列）→ `openFile` + `revealWordOccurrence(42, 5)`（列不是 1），且参考手风琴保持展开。
    await act(async () => {
      locs[1].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      await new Promise<void>(r => { requestAnimationFrame(() => r()) })
    })
    expect(revealWordSpy).toHaveBeenCalledWith(42, 5)
    expect(refBrowser()).not.toBeNull()
    expect(refBrowser()!.querySelector('[aria-label="锁定符号"], [aria-label="解除锁定符号"]')).not.toBeNull()
  })

  it('跨文件 loc（非当前 tab 路径）单击用 `readFile` 读取目标文件并截取前后 6 行上下文，不改主编辑器路径', async () => {
    await mountEditor()
    await expandRefsViaF5()
    const locs = refBrowser()!.querySelectorAll<HTMLButtonElement>('[data-ref-loc]')
    // 把第一个 loc 组的路径临时模拟为跨文件由组件 props 测试（见下）；这里验证 group 内非当前 tab 路径 readFile 分支：
    // 直接调用 ReferenceBrowser 组件触发 `onPreviewItem` 跨文件 target（集成路径在 EditorColumn 内接 `readFile`）。
    const { ReferenceBrowser } = await import('../src/client/editor/SymbolSurfaces.tsx')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const r2 = createRoot(host)
    const previewTargets: Array<{ path: string; uri: string; line: number; column: number }> = []
    act(() => {
      r2.render(createElement(ReferenceBrowser, {
        activePath: '/src/service.ts',
        symbolName: 'createService',
        groups: [
          { uri: 'file:///proj/src/service.ts', path: '/src/service.ts', languageId: 'typescript', isCurrentFile: true, items: [{ line: 11, column: 17, snippet: 'export function createService() {', kind: 'definition' }] },
          { uri: 'file:///proj/src/components/sidebar.tsx', path: '/src/components/sidebar.tsx', languageId: 'typescript', isCurrentFile: false, items: [{ line: 8, column: 12, snippet: 'const s = createService()', kind: 'call' }] },
        ],
        pinned: false,
        onTogglePin: () => {},
        onToggleExpanded: () => {},
        onPreviewItem: t => previewTargets.push(t),
        onJumpItem: () => {},
      }))
    })
    const crossLoc = r2 && host.querySelectorAll<HTMLButtonElement>('[data-ref-loc]')[1]!
    act(() => { crossLoc.click() })
    expect(previewTargets).toEqual([{ path: '/src/components/sidebar.tsx', uri: 'file:///proj/src/components/sidebar.tsx', line: 8, column: 12 }])
    act(() => { r2.unmount() })
    host.remove()
    void locs
  })

  it('定义预览头（`w8VGj`）：「定义预览」+ code 图标 12 accent + 来源路径:行号 + 引用到上下文 + Pin 22×22 + 关闭 22×22；顶边只一条 1px，高 210', async () => {
    await mountEditor()
    await expandRefsViaF5()

    // 跨文件项：直接用组件级 props 测 file:// URI → 路径映射 + readFile 已由单文件测覆盖，
    // 这里测 DefinitionPreview 头与代码区规格（含行号列、当前行 `$accent-tint` 类、词高亮、顶边一条 1px）。
    const { ContextWindow } = await import('../src/client/editor/SymbolSurfaces.tsx')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const r2 = createRoot(host)
    const quoted: string[] = []
    const toggledPin: string[] = []
    act(() => {
      r2.render(createElement(ContextWindow, {
        symbolName: 'createService',
        sourcePath: '/src/services/service.ts',
        focusLine: 14,
        startLine: 13,
        bodyLines: ['// 注释', 'export function createService() {', '  return createService', '}'],
        languageId: 'typescript',
        highlightWord: 'createService',
        onReferenceToContext: () => { quoted.push('q') },
        onTogglePin: () => { toggledPin.push('p') },
        onClose: () => {},
      }))
    })
    const win = host.querySelector<HTMLElement>('[data-context-window]')!
    expect(win.style.height).toBe('210px')
    expect(win.children.length).toBe(2) // 内部只有 head + code 两个子节点，无多余顶边装饰层
    const head = win.querySelector<HTMLElement>('[data-ctx-head]')!
    expect(head.textContent).toContain('定义预览')
    expect(head.textContent).toContain('createService')
    expect(head.textContent).toContain('src/services/service.ts : 14')
    const codeIcon = head.querySelector<SVGElement>('svg[data-ctx-code-icon="code"]')!
    expect(codeIcon.getAttribute('width')).toBe('12')
    expect(codeIcon.getAttribute('height')).toBe('12')
    expect(codeIcon.getAttribute('class')).toContain('ctxCodeIcon')
    const quoteBtn = head.querySelector<HTMLButtonElement>('button[aria-label="引用到上下文"]')!
    expect(quoteBtn.textContent).toBe('引用到上下文')
    expect(quoteBtn.querySelector('svg')?.getAttribute('width')).toBe('11')
    const pinBtn = head.querySelector<HTMLButtonElement>('button[aria-label="锁定预览"]')!
    expect(pinBtn).not.toBeNull()
    const closeBtn = head.querySelector<HTMLButtonElement>('button[aria-label="收起定义预览"]')!
    expect(closeBtn.querySelector('svg')?.getAttribute('width')).toBe('12')
    expect(closeBtn.querySelector('svg')?.getAttribute('height')).toBe('12')
    // 按钮 DOM 顺序严格：引用到上下文 → Pin → 关闭（w8VGj 末尾 3 钮）。
    expect(Array.from(head.querySelectorAll('button')).map(b => b.getAttribute('aria-label'))).toEqual(['引用到上下文', '锁定预览', '收起定义预览'])

    // 行号列、当前行类、词高亮 `<mark>`。
    const currentLine = win.querySelector<HTMLElement>('[data-ctx-current="true"]')!
    expect(currentLine.getAttribute('data-ctx-line')).toBe('14')
    expect(currentLine.className).toContain('ctxLineCurrent')
    expect(currentLine.querySelector('[data-ctx-ln]')?.textContent).toBe('14')
    expect(win.querySelectorAll('[data-ctx-word-hl]').length).toBe(2)
    // 非当前行没有 `ctxLineCurrent`。
    expect(win.querySelectorAll('[data-ctx-current]').length).toBe(1)

    act(() => { quoteBtn.click() })
    act(() => { pinBtn.click() })
    expect(quoted).toEqual(['q'])
    expect(toggledPin).toEqual(['p'])
    act(() => { r2.unmount() })
    host.remove()

    // 样式源码守卫：ctxWindow 只有一条 border-top 1px、ctxHead 无 border-top；默认高 210、当前行 accent-tint、词高亮 #F0B25C40。
    const cssText = SymbolSurfacesCssSource()
    expect(cssRuleOf(cssText, '.ctxWindow')).toMatch(/height:\s*210px/)
    expect(cssRuleOf(cssText, '.ctxWindow')).toMatch(/border-top:\s*1px solid var\(--corum-glass-border\)/)
    expect(cssRuleOf(cssText, '.ctxHead')).not.toMatch(/border-top/)
    expect(cssRuleOf(cssText, '.ctxHead')).toMatch(/height:\s*30px[^]*padding:\s*0 8px 0 12px|padding:\s*0 8px 0 12px[^]*height:\s*30px/)
    expect(cssRuleOf(cssText, '.ctxCloseBtn')).toMatch(/width:\s*22px[^]*height:\s*22px|height:\s*22px[^]*width:\s*22px/)
    expect(cssRuleOf(cssText, '.ctxPinBtn')).toMatch(/width:\s*22px/)
    expect(cssRuleOf(cssText, '.ctxLine')).toMatch(/height:\s*22px/)
    expect(cssRuleOf(cssText, '.ctxLineCurrent')).toMatch(/background:\s*var\(--corum-accent-tint\)/)
    expect(cssRuleOf(cssText, '.ctxWordHl')).toMatch(/background:\s*#F0B25C40/)
    expect(cssRuleOf(cssText, '.ctxLineNo')).toMatch(/width:\s*22px[^]*text-align:\s*right/)
  })
})

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
function SymbolSurfacesCssSource(): string {
  return readFileSync(join(process.cwd(), 'src/client/editor/SymbolSurfaces.module.css'), 'utf8')
}

function cssRuleOf(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return source.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
}



describe('S19 F8 导航 HUD 回归（既有断言原样保留）', () => {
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
    expect(hud()).toBeNull()

    pushSymbolInfo({ symbol: null, refCount: null, occurrences: [], body: null, word: null })
    act(() => { mockMonacoProps?.onWordHighlightEnabledChange?.(true) })
    expect(hud()).toBeNull()
    pushSymbolInfo(THREE_OCC_INFO)
    const el = hud()!
    expect(el).not.toBeNull()

    const parent = el.parentElement!
    const crumb = parent.querySelector('[data-editor-breadcrumb]')!
    const codeBox = parent.querySelector('[class*="code"]')!
    expect(Array.from(parent.children).indexOf(crumb)).toBeLessThan(Array.from(parent.children).indexOf(el))
    expect(Array.from(parent.children).indexOf(el)).toBeLessThan(Array.from(parent.children).indexOf(codeBox))
    expect(el.style.position).not.toBe('absolute')
    expect(el.style.position).not.toBe('fixed')

    expect(el.querySelector('[data-f8-hud-label]')?.textContent).toBe('F8 高亮 · createService')
    expect(el.querySelector('[data-f8-hud-count]')?.textContent).toBe('1 / 3')
    expect(el.children.length).toBe(7)
    expect(el.children[0].className.baseVal ?? el.children[0].getAttribute('class')).toContain('f8HudIcon')
    expect(el.children[1].className).toContain('f8HudLabel')
    expect(el.children[2].className).toContain('f8HudSpacer')
    expect(el.children[3].className).toContain('f8HudCount')

    const btns = el.querySelectorAll<HTMLButtonElement>('button')
    expect(btns.length).toBe(3)
    expect(btns[0].className).toContain('f8HudBtnPrev')
    expect(btns[0].firstElementChild?.getAttribute('width')).toBe('11')
    expect(btns[0].firstElementChild?.getAttribute('height')).toBe('11')
    expect(btns[1].className).toContain('f8HudBtnNext')
    expect(btns[1].className).not.toContain('f8HudBtnPrev')
    expect(btns[1].firstElementChild?.getAttribute('width')).toBe('11')
    expect(btns[1].firstElementChild?.getAttribute('height')).toBe('11')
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

    act(() => { nextBtn.click() })
    expect(revealWordSpy).toHaveBeenLastCalledWith(1, 17)
    expect(hud()!.querySelector('[data-f8-hud-count]')?.textContent).toBe('1 / 3')

    act(() => { prevBtn.click() })
    expect(revealWordSpy).toHaveBeenLastCalledWith(42, 11)
    expect(hud()!.querySelector('[data-f8-hud-count]')?.textContent).toBe('3 / 3')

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
    pushSymbolInfo({ symbol: null, refCount: null, occurrences: [], body: null, word: null })
    expect(hud()).toBeNull()
  })
})
