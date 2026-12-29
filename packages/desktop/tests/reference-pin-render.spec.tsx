// @vitest-environment jsdom
/**
 * 报障「右侧参考面板点一下就消失」修复的真实渲染守卫（用户拍板：点引用后钉住该符号）。
 *
 * 真挂 `ProjectEditorColumn`（MonacoEditor 用可控桩替换，不启动真实 Monaco）：
 * - 点参考浏览器 loc 行 → 调用 `revealLine` 且把当前展示符号钉住；
 * - 模拟 `revealLine` 把光标移到行首空白后 Monaco 去抖回传的新 `symbolInfo`（word 变 null 或换词）：
 *   参考面板保持打开且内容不变，而面包屑仍跟随光标变化；
 * - 四种解除钉住时机逐一验证：F5、面包屑符号点击、参考面板 chevron-down 收起、切文件（activePath 变化）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: () => 'typescript',
  MonacoEditor: (props: { file: { path: string }; onSymbolInfo?: (info: unknown) => void }) => {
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

let mockMonacoProps: { file: { path: string }; onSymbolInfo?: (info: unknown) => void } | null = null
let revealLineSpy: ReturnType<typeof vi.fn>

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
  setCorumMonacoInstance({ trigger: () => {}, revealLine: revealLineSpy })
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

  it('解除时机 3 —— 参考面板 head 的 chevron-down（onClose）：关闭并清 pinned，F5 重开不恢复旧快照', async () => {
    await mountEditor()
    clickLocAndMoveCursorToBlank()
    pushSymbolInfo(infoOf('otherFn', 88, [{ line: 88, column: 5, snippet: 'function otherFn() {}' }]))

    const closeBtn = refBrowser()!.querySelector<HTMLButtonElement>('[aria-label="收起参考浏览器"]')!
    act(() => { closeBtn.click() })
    expect(refBrowser()).toBeNull()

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
