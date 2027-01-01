// @vitest-environment jsdom
/**
 * S3 预览态状态栏守卫（E25）：EditorColumn 在图片预览 tab 激活时，右侧 4 项切为
 * 「尺寸 / 大小 / 缩放 / 格式」（PNG），不含 Ln/Col/UTF-8/Plain Text；左侧 git + 问题数不变。
 * 切回普通代码 tab 恢复 Ln/UTF-8 行尾语言项。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PNG_B64 = 'A'.repeat(131072) // 精确换算为 98304 字节 = 96 KB

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: () => 'plaintext',
  MonacoEditor: () => createElement('div', { 'data-mock-monaco': '' }),
}))
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({ DiffViewer: () => null }))
vi.mock('../src/client/editor/BrowserPanel.tsx', () => ({ BrowserPanel: () => null }))
vi.mock('../src/client/editor/ExplorerPane.tsx', () => ({
  ExplorerPane: () => null,
  FileTypeIcon: () => null,
}))
vi.mock('@corum/corum-ui-base/client', () => ({ ConfirmDialog: () => null }))
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({ MarkdownText: () => null }))

// 不 mock PreviewView：让真实 ImagePreview + onSummaryChange 驱动状态栏
const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  localStorage.clear()
  // git 状态桩：gitCore/panelStatus + gitCore/listChanges → main · 2 个改动
  vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
    const url = String(input)
    if (url.includes('panelStatus')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: { branch: 'main', isRepo: true } } }) }
    }
    if (url.includes('listChanges')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: { files: [{ path: 'a.ts' }, { path: 'b.ts' }] } } }) }
    }
    return { ok: false, json: async () => ({}) }
  }))
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('图片预览态状态栏右侧为尺寸/大小/缩放/PNG，无 Ln/UTF-8/Plain Text；左侧 git+问题数不变；交互不改 content/不写文件', async () => {
  const projectStates = new Map<string, unknown>()
  const tabs = [
    { path: '/src/a.ts', title: 'a.ts', content: 'const a = 1\n', savedContent: 'const a = 1\n', language: 'typescript', error: null, externalChanged: false, preview: false },
    { path: '/assets/logo.png', title: 'logo.png', content: '', savedContent: '', language: 'plaintext', error: null, externalChanged: false, preview: false, kind: 'image' },
  ]
  projectStates.set('/proj', {
    tabs: ['/src/a.ts', '/assets/logo.png'],
    activePath: '/assets/logo.png',
    openTabs: tabs,
    tabsB: [],
    openTabsB: [],
    activePathB: null,
    splitEditor: false,
    focusedGroup: 'A',
    explorerWidth: 280,
    explorerCollapsed: false,
    expandedDirs: [],
  })
  const writeFile = vi.fn(async () => ({ ok: true as const }))
  const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
  const injected = {
    workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
    projectStates,
    closeRegion: () => {},
    editorApi: {},
    showEditor: () => {},
    explorer: {
      listDir: async () => ({ ok: true, value: { entries: [] } }),
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: { get: () => workspaceSnapshot },
    },
    readFile: async () => ({ ok: true, value: { content: 'const a = 1\n', language: 'typescript' } }),
    readBinary: async () => ({ ok: true, value: { mime: 'image/png', base64: PNG_B64 } }),
    writeFile,
    mkdirp: async () => ({ ok: true }),
    deletePath: async () => ({ ok: true }),
    renamePath: async () => ({ ok: true }),
    absolutePath: async (p: string) => ({ ok: true, value: { absolutePath: `/proj${p}` } }),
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
  const img = container.querySelector('img') as HTMLImageElement
  expect(img).not.toBeNull()
  Object.defineProperty(img, 'naturalWidth', { value: 1024, configurable: true })
  Object.defineProperty(img, 'naturalHeight', { value: 1024, configurable: true })
  await act(async () => {
    img.dispatchEvent(new Event('load'))
  })
  await act(async () => {
    await new Promise(r => setTimeout(r, 20))
  })

  const statusRight = container.querySelector('[data-editor-statusbar]')?.lastElementChild as HTMLElement
  expect(statusRight.getAttribute('data-preview-status')).toBe('')
  const items = Array.from(statusRight.children).map(el => el.textContent)
  expect(items).toEqual(['1024 × 1024', '96 KB', expect.stringMatching(/^\d+%$/), 'PNG'])
  expect(statusRight.textContent).not.toContain('Ln')
  expect(statusRight.textContent).not.toContain('Col')
  expect(statusRight.textContent).not.toContain('UTF-8')
  expect(statusRight.textContent).not.toContain('Plain Text')

  // 左侧 git + 问题数在预览态保持不变
  const statusLeft = container.querySelector('[data-editor-statusbar]')?.firstElementChild as HTMLElement
  expect(statusLeft.textContent).toContain('main · 2 个改动')
  expect(statusLeft.textContent).toContain('0 个问题')

  // 预览交互只改视图、不改文件内容、不触发写文件
  const plusBtn = container.querySelector('button[aria-label="放大"]') as HTMLButtonElement
  act(() => { plusBtn.click() })
  expect(writeFile).not.toHaveBeenCalled()
  expect(tabs[1]?.content).toBe('')

  // 切回代码 tab：状态栏右侧恢复 Ln / Col / UTF-8 文案，不带预览标记
  const codeTab = container.querySelector('[data-editor-tab="/src/a.ts"]') as HTMLElement
  act(() => { codeTab.click() })
  const restoredRight = container.querySelector('[data-editor-statusbar]')?.lastElementChild as HTMLElement
  expect(restoredRight.getAttribute('data-preview-status')).toBeNull()
  expect(restoredRight.textContent).toContain('Ln ')
  expect(restoredRight.textContent).toContain('UTF-8')
})
