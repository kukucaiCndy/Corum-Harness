// @vitest-environment jsdom
/**
 * S2 diff tab 在 EditorColumn 中的集成渲染守卫（DiffViewer 用可控桩回传 summary 与引用内容）：
 * 1. 单文件 diff（`openContentDiff`）tab 图标为 `file-diff`（`lucide-file-diff`），不是 `file-code`；
 *    普通文件仍 `file-code`、图片仍 `image`。
 * 2. 单文件 diff tab 文案为 `diff · sidebar.tsx`；普通文件不带 `diff · ` 前缀。
 * 3. 面包屑在 diff tab 显示 `diff · +N −M`（U+2212），位置在 spacer 之后、nav-history 之前；
 *    切回普通代码 tab 后不显示 diff 计数段。
 * 4. DiffViewer 的 `onReferenceToContext` 回调触发既有 `addSelectionToConversation`（绝对路径 + 变更文本）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let mockDiffProps: Record<string, unknown> | null = null

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: () => 'typescript',
  MonacoEditor: (props: { file: { path: string } }) => createElement('div', { 'data-mock-monaco': props.file.path }),
}))
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({
  DiffViewer: (props: Record<string, unknown>) => {
    mockDiffProps = props
    return createElement('div', { 'data-mock-diff-viewer': props.modified as string })
  },
}))
vi.mock('../src/client/editor/PreviewView.tsx', () => ({
  ImagePreview: () => createElement('div', { 'data-mock-image-preview': '' }),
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

let container: HTMLDivElement
let root: Root
let projectStates: Map<string, unknown>
let editorApi: { openFile: unknown; openContentDiff: ((input: { path: string; originalContent: string }) => Promise<void>) | null; hasUnsavedChanges: unknown; toggleExplorer: unknown }

beforeEach(() => {
  localStorage.clear()
  mockDiffProps = null
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  projectStates = new Map()
  projectStates.set('/proj', {
    tabs: ['/src/sidebar.tsx', '/assets/logo.png'],
    activePath: '/src/sidebar.tsx',
    openTabs: [
      { path: '/src/sidebar.tsx', title: 'sidebar.tsx', content: 'export const a = 1\n', savedContent: 'export const a = 1\n', language: 'typescript', error: null, externalChanged: false, preview: false },
      { path: '/assets/logo.png', title: 'logo.png', content: '', savedContent: '', language: 'plaintext', error: null, externalChanged: false, preview: false, kind: 'image' },
    ],
    tabsB: [],
    openTabsB: [],
    activePathB: null,
    splitEditor: false,
    focusedGroup: 'A',
    explorerWidth: 280,
    explorerCollapsed: false,
    expandedDirs: [],
  })
  editorApi = { openFile: null, openContentDiff: null, hasUnsavedChanges: null, toggleExplorer: null }
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mount(extra?: { addSelectionToConversation?: (path: string, sel: { startLine: number; endLine: number; text: string }) => Promise<{ ok: boolean; error?: string }> }): Promise<void> {
  const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
  const injected = {
    workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
    projectStates,
    closeRegion: () => {},
    editorApi,
    showEditor: () => {},
    explorer: {
      listDir: async () => ({ ok: true, value: { entries: [] } }),
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: { get: () => workspaceSnapshot },
    },
    readFile: async (path: string) => ({ ok: true, value: { content: `// ${path}\n`, language: 'typescript' } }),
    readBinary: async () => ({ ok: false }),
    writeFile: async () => ({ ok: true }),
    mkdirp: async () => ({ ok: true }),
    deletePath: async () => ({ ok: true }),
    renamePath: async () => ({ ok: true }),
    absolutePath: async (path: string) => ({ ok: true, value: { absolutePath: `/proj${path}` } }),
    revealPath: async () => ({ ok: true }),
    addToConversation: () => ({ ok: true }),
    addSelectionToConversation: extra?.addSelectionToConversation ?? (async () => ({ ok: true })),
    releaseExternalPreview: async () => {},
    startWatch: async () => ({ ok: true }),
    onFileChanged: () => () => {},
  }
  await act(async () => { root.render(createElement(EditorColumn as never, injected)) })
}

describe('S2 diff tab 图标 / 文案 / 面包屑计数 / 引用到上下文', () => {
  it('diff tab 用 file-diff + `diff · sidebar.tsx`，面包屑显示 `diff · +5 −2`；普通代码与图片图标/计数不回归', async () => {
    const addSelection = vi.fn(async () => ({ ok: true as const }))
    await mount({ addSelectionToConversation: addSelection })

    // 初始普通代码 tab：file-code，无 diff 计数段
    const codeTab = container.querySelector('[data-editor-tab="/src/sidebar.tsx"]')!
    expect(codeTab.querySelector('svg.lucide-file-code')).not.toBeNull()
    expect(codeTab.querySelector('svg.lucide-file-diff')).toBeNull()
    expect(codeTab.textContent).toContain('sidebar.tsx')
    expect(codeTab.textContent).not.toContain('diff · ')
    expect(container.querySelector('[data-crumb-diff-count]')).toBeNull()

    // 初始图片 tab 图标为 image
    const imageTab = container.querySelector('[data-editor-tab="/assets/logo.png"]')!
    expect(imageTab.querySelector('svg.lucide-image')).not.toBeNull()

    // 通过 editorApi.openContentDiff 打开 Review 单文件 diff
    await act(async () => {
      await editorApi.openContentDiff!({ path: '/src/components/sidebar.tsx', originalContent: 'a\nb\n' })
    })
    const diffTab = container.querySelector('[data-editor-tab][data-tab-active]')!
    expect(diffTab.textContent).toContain('diff · sidebar.tsx')
    expect(diffTab.textContent).not.toContain('↔')
    expect(diffTab.querySelector('svg.lucide-file-diff')).not.toBeNull()
    expect(diffTab.querySelector('svg.lucide-file-code')).toBeNull()

    // DiffViewer 桩已收到 props；模拟 Monaco diff 完成算出 +5 −2
    expect(mockDiffProps).not.toBeNull()
    act(() => {
      (mockDiffProps!.onSummaryChange as (s: { added: number; removed: number } | null) => void)({ added: 5, removed: 2 })
    })
    const crumb = container.querySelector('[data-editor-breadcrumb]')!
    const spacer = crumb.querySelector('[data-crumb-spacer]')!
    const diffCount = crumb.querySelector('[data-crumb-diff-count]') as HTMLElement
    const nav = crumb.querySelector('[data-nav-history]')!
    expect(diffCount).not.toBeNull()
    expect(diffCount.textContent).toBe('diff · +5 −2')
    expect(diffCount.textContent).toContain('−')
    const kids = Array.from(crumb.children)
    expect(kids.indexOf(spacer)).toBeLessThan(kids.indexOf(diffCount))
    expect(kids.indexOf(diffCount)).toBeLessThan(kids.indexOf(nav))

    // 点击「引用到上下文」回调 → 既有 addSelectionToConversation 收到 modified 绝对路径与变更内容
    await act(async () => {
      (mockDiffProps!.onReferenceToContext as (p: { text: string; startLine: number; endLine: number }) => void)({ text: '--- 删除\nx\n\n+++ 新增\ny', startLine: 2, endLine: 4 })
    })
    expect(addSelection).toHaveBeenCalledTimes(1)
    expect(addSelection.mock.calls[0]?.[0]).toBe('/proj/src/components/sidebar.tsx')
    expect(addSelection.mock.calls[0]?.[1]).toEqual({ startLine: 2, endLine: 4, text: '--- 删除\nx\n\n+++ 新增\ny' })

    // 切回普通代码 tab：图标恢复 file-code，面包屑不再显示 diff 计数段
    act(() => { (codeTab as HTMLElement).click() })
    expect(container.querySelector('[data-editor-tab="/src/sidebar.tsx"] svg.lucide-file-code')).not.toBeNull()
    expect(container.querySelector('[data-crumb-diff-count]')).toBeNull()
  })
})
