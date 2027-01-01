// @vitest-environment jsdom
/**
 * S22 第三阶段「AI 修改审查 · 与左侧 Review 卡双向同步」—— 编辑器列 × cordis 服务
 * `corumReviewSync` 的真挂集成测试（真 `EditorColumn.tsx` + 真 `createCorumReviewSync`，
 * Monaco / DiffViewer 等用最小桩，同 review-inline-banner.spec.tsx 的夹具）：
 * 1. 编辑器接受 / 拒绝某块 ⇒ 服务快照的该文件待审块数变化（Review 卡据此实时更新）；
 *    降到 0 ⇒ pending = 0（Review 卡据此让该文件从卡片消失）；
 * 2. 服务 `acceptFile`（Review 卡「保留此文件」）⇒ 该文件所有待审块变已接受（不写盘）；
 * 3. **核心**：服务 `rejectFile`（Review 卡「撤销此文件」）⇒ 只拒**待审块**，已接受的块不动；
 * 4. 边界：编辑器没打开的文件（快照里没有该 path）⇒ 服务动作是 no-op（不写盘、不炸）；
 * 5. 编辑器卸载 ⇒ 注销执行面 + 清空发布（文件从 Review 卡消失）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let mockMonacoProps: {
  file: { path: string; value: string }
  reviewHunks?: Array<{ id: string; title: string }>
  onContentChange?: (value: string) => void
  onReviewAccept?: (id: string) => void
  onReviewReject?: (id: string) => void
  reviewRejectDisabled?: boolean
} | null = null

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: () => 'typescript',
  MonacoEditor: (props: typeof mockMonacoProps) => {
    mockMonacoProps = props
    return createElement('div', { 'data-mock-monaco': props?.file.path, className: 'corum-code-editor' })
  },
}))
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({ DiffViewer: () => createElement('div', { 'data-mock-diff-viewer': '' }) }))
vi.mock('../src/client/editor/PreviewView.tsx', () => ({
  ImagePreview: () => null,
  MarkdownPreview: () => null,
  SvgPreview: () => null,
  VideoPreview: () => null,
  formatAssetByteSize: () => '',
  formatAssetFormat: () => '',
}))
vi.mock('../src/client/editor/BrowserPanel.tsx', () => ({ BrowserPanel: () => null }))
vi.mock('../src/client/editor/ExplorerPane.tsx', () => ({
  ExplorerPane: () => null,
  FileTypeIcon: () => null,
}))
vi.mock('@corum/corum-ui-base/client', () => ({
  ConfirmDialog: (props: { title: string; message: unknown; warning?: string; confirmLabel?: string; onConfirm?: () => void; onCancel: () => void }) =>
    createElement(
      'div',
      { 'data-mock-confirm-dialog': '', 'data-title': props.title },
      props.onConfirm !== undefined
        ? createElement('button', { type: 'button', 'data-dialog-confirm': '', onClick: props.onConfirm }, String(props.confirmLabel ?? '确认'))
        : null,
      createElement('button', { type: 'button', 'data-dialog-cancel': '', onClick: props.onCancel }, '取消'),
    ),
  Sparkles: (props: Record<string, unknown>) => createElement('svg', { 'data-lucide': 'sparkles', ...props }),
}))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')
const { createCorumReviewSync } = await import('../src/client/editor/review-sync.ts')
type CorumReviewSyncService = ReturnType<typeof createCorumReviewSync>

const BEFORE = [
  'export interface SidebarState {',
  "  mode: 'pinned' | 'drawer';",
  '  width: 264 | 210;',
  '  explorerOpen: boolean;',
  '}',
  '',
  'export function resize(next: number) {',
  '  if (next < 160 || next > 360) return',
  '  state.width = next as 264 | 210',
  '}',
  '',
].join('\n')

const AFTER = [
  'export interface SidebarState {',
  "  mode: 'pinned' | 'drawer';",
  '  width: number; // 160–360，小于 160 自动收起',
  '  autoCollapseOnSplit: boolean;',
  '  explorerOpen: boolean;',
  '}',
  '',
  'export function resize(next: number) {',
  '  if (next < 160 || next > 360) return',
  '  state.width = next;',
  '  state.explorerOpen = next >= 160;',
  '}',
  '',
].join('\n')

const TAB_PATH = '/src/sidebar.ts'
/** 服务快照里的路径（归一：去前导 `/`）。 */
const SNAP_PATH = 'src/sidebar.ts'

let container: HTMLDivElement
let root: Root
let mounted = false

beforeEach(() => {
  localStorage.clear()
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
  mounted = true
})

afterEach(() => {
  if (mounted) act(() => { root.unmount() })
  mounted = false
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function flush(): Promise<void> {
  await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

interface Mounted {
  sync: CorumReviewSyncService
  writeFileSpy: ReturnType<typeof vi.fn>
  recordRejectSpy: ReturnType<typeof vi.fn>
}

/** 挂载编辑器列：一个 tab（`/src/sidebar.ts`，内容 = Agent 改后的 AFTER），带真实组合根服务。 */
async function mountEditor(): Promise<Mounted> {
  if (mounted) {
    act(() => { root.unmount() })
    container.remove()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    localStorage.clear()
  }
  const sync = createCorumReviewSync()
  const writeFileSpy = vi.fn(async () => ({ ok: true }))
  const recordRejectSpy = vi.fn(async () => ({ recoveryId: 'rec-1' }))
  const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
  const openTabs = [{
    path: TAB_PATH,
    title: 'sidebar.ts',
    content: AFTER,
    savedContent: AFTER,
    language: 'typescript',
    error: null,
    externalChanged: false,
    preview: false,
  }]
  const projectStates = new Map()
  projectStates.set('/proj', {
    tabs: [TAB_PATH],
    activePath: TAB_PATH,
    openTabs,
    explorerWidth: 280,
    explorerCollapsed: false,
    expandedDirs: [],
    splitEditor: false,
    focusedGroup: 'A',
  })
  const injected = {
    workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
    projectStates,
    closeRegion: () => {},
    editorApi: { openFile: null, openContentDiff: null, hasUnsavedChanges: null },
    showEditor: () => {},
    explorer: {
      listDir: async () => ({ ok: true, value: { entries: [] } }),
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: { get: () => workspaceSnapshot },
    },
    readFile: async (path: string) => ({ ok: true, value: { content: openTabs.find(t => t.path === path)?.savedContent ?? '', language: 'typescript' } }),
    readBinary: async () => ({ ok: false }),
    writeFile: writeFileSpy,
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
    fetchReviewFileBefore: async () => ({ exists: true, content: BEFORE, created: false, status: 'content' as const }),
    recordReviewReject: recordRejectSpy,
    reviewSync: sync,
  }
  await act(async () => {
    root.render(createElement(EditorColumn as never, injected))
    await new Promise(r => setTimeout(r, 0))
  })
  // 预镜像探测（异步）→ reviewStates 落地 → 发布给服务。
  await flush()
  await flush()
  return { sync, writeFileSpy, recordRejectSpy }
}

function reviewBanner(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-review-banner]')
}

function bannerCount(): string {
  return reviewBanner()?.querySelector('[data-review-banner-count]')?.textContent ?? ''
}

describe('S22 第三阶段：编辑器 ↔ Review 卡双向同步（corumReviewSync 服务）', () => {
  it('编辑器接受 1 块 ⇒ 服务快照待审 2→1；「接受全部」⇒ 待审归零（Review 卡据此让该文件消失）', async () => {
    const { sync } = await mountEditor()
    // 发布归一路径（无前导 `/`）+ 待审/总块数。
    expect(sync.getSnapshot().files).toEqual([{ path: SNAP_PATH, pending: 2, total: 2 }])
    expect(sync.getPendingCount(SNAP_PATH)).toBe(2)
    expect(sync.getPendingCount(TAB_PATH)).toBe(2)

    // 逐块接受（等价点块头「接受 ⌥Y」）：只改内存标记、不写盘 ⇒ 待审 2→1。
    const firstId = mockMonacoProps?.reviewHunks?.[0]?.id as string
    await act(async () => { mockMonacoProps?.onReviewAccept?.(firstId) })
    expect(sync.getSnapshot().files).toEqual([{ path: SNAP_PATH, pending: 1, total: 2 }])
    expect(bannerCount()).toBe('1 处待审查 · +2 −1')

    // 「接受全部」⇒ 待审归零（Review 卡投影据此把该文件从卡片移除）。
    await act(async () => {
      reviewBanner()!.querySelector<HTMLButtonElement>('[data-review-banner-accept]')!.click()
    })
    expect(sync.getSnapshot().files).toEqual([{ path: SNAP_PATH, pending: 0, total: 2 }])
    expect(sync.getPendingCount(SNAP_PATH)).toBe(0)
  })

  it('编辑器拒绝 1 块（二次确认）⇒ 服务快照待审 2→1；写盘只撤销选中块', async () => {
    const { sync, writeFileSpy } = await mountEditor()
    expect(sync.getPendingCount(SNAP_PATH)).toBe(2)
    const firstId = mockMonacoProps?.reviewHunks?.[0]?.id as string
    await act(async () => { mockMonacoProps?.onReviewReject?.(firstId) })
    const dlg = document.body.querySelector('[data-mock-confirm-dialog]') as HTMLElement | null
    expect(dlg).not.toBeNull()
    await act(async () => {
      dlg!.querySelector<HTMLButtonElement>('[data-dialog-confirm]')!.click()
      await new Promise(r => setTimeout(r, 0))
    })
    expect(writeFileSpy).toHaveBeenCalledTimes(1)
    await flush()
    expect(sync.getSnapshot().files).toEqual([{ path: SNAP_PATH, pending: 1, total: 1 }])
  })

  it('Review 卡「保留此文件」(acceptFile) ⇒ 该文件所有待审块变已接受（不写盘）', async () => {
    const { sync, writeFileSpy } = await mountEditor()
    expect(sync.getPendingCount(SNAP_PATH)).toBe(2)
    await act(async () => { sync.acceptFile(SNAP_PATH) })
    await flush()
    expect(sync.getSnapshot().files).toEqual([{ path: SNAP_PATH, pending: 0, total: 2 }])
    expect(writeFileSpy).not.toHaveBeenCalled()
    // 编辑器横幅随之消失（待审块清零；内容仍是 AFTER）。
    expect(reviewBanner()).toBeNull()
    expect(mockMonacoProps?.file.value).toBe(AFTER)
  })

  it('🔴 核心：Review 卡「撤销此文件」(rejectFile) ⇒ 只拒待审块，已接受的块不动', async () => {
    const { sync, writeFileSpy } = await mountEditor()
    // 先在编辑器里接受第一块（纯内存标记）⇒ 只剩第二块待审。
    const firstId = mockMonacoProps?.reviewHunks?.[0]?.id as string
    await act(async () => { mockMonacoProps?.onReviewAccept?.(firstId) })
    expect(sync.getSnapshot().files).toEqual([{ path: SNAP_PATH, pending: 1, total: 2 }])

    // Review 卡点「撤销此文件」：只拒待审块（第二块），已接受的第一块保持 Agent 改后的样子。
    await act(async () => {
      await sync.rejectFile(SNAP_PATH)
      await new Promise(r => setTimeout(r, 0))
    })
    expect(writeFileSpy).toHaveBeenCalledTimes(1)
    const [writtenPath, writtenContent] = writeFileSpy.mock.calls[0] as [string, string]
    expect(writtenPath).toBe(TAB_PATH)
    // 已接受的第一块（width 两行）仍是 Agent 改后的内容。
    expect(writtenContent).toContain('  width: number; // 160–360，小于 160 自动收起')
    expect(writtenContent).toContain('  autoCollapseOnSplit: boolean;')
    // 待审的第二块（state.width / state.explorerOpen）按 pre-image 反向应用回改前。
    expect(writtenContent).toContain('  state.width = next as 264 | 210')
    expect(writtenContent).not.toContain('  state.width = next;')
    expect(writtenContent).not.toContain('  state.explorerOpen = next >= 160;')
    await flush()
    // 待审归零（文档里剩下的唯一块就是已接受的那块）。
    expect(sync.getPendingCount(SNAP_PATH)).toBe(0)
  })

  it('边界：编辑器没打开的文件（快照里没有该 path）⇒ acceptFile / rejectFile 是 no-op（不写盘）', async () => {
    const { sync, writeFileSpy } = await mountEditor()
    const before = sync.getSnapshot()
    await act(async () => {
      sync.acceptFile('docs/not-open.md')
      await sync.rejectFile('docs/not-open.md')
      await new Promise(r => setTimeout(r, 0))
    })
    expect(writeFileSpy).not.toHaveBeenCalled()
    // 未打开的路径不进快照（编辑器没有它的块状态 ⇒ Review 卡不带待审块数、动作退回
    // 「标记已看过」/ host rollback 旧路径）。
    expect(sync.getSnapshot()).toBe(before)
    expect(sync.getSnapshot().files.map(f => f.path)).toEqual([SNAP_PATH])
    // 编辑器侧状态不受影响：待审仍是 2 块。
    expect(sync.getPendingCount(SNAP_PATH)).toBe(2)
  })

  it('编辑器卸载 ⇒ 注销执行面并清空发布（Review 卡不再认为该文件有待审状态）', async () => {
    const { sync, writeFileSpy } = await mountEditor()
    expect(sync.getPendingCount(SNAP_PATH)).toBe(2)
    act(() => { root.unmount() })
    mounted = false
    expect(sync.getSnapshot().files).toEqual([])
    // 执行面已注销：动作 no-op（不写盘、不抛）。
    await sync.rejectFile(SNAP_PATH)
    sync.acceptFile(SNAP_PATH)
    expect(writeFileSpy).not.toHaveBeenCalled()
  })
})
