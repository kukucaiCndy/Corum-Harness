// @vitest-environment jsdom
/**
 * S22「AI 修改审查」编辑器列守卫（真挂 `EditorColumn.tsx`，Monaco / DiffViewer 等用最小桩）：
 * 1. 横幅结构（`iU2qU`）：`Agent 已修改 {file}` + `{k} 处待审查 · +A −R`（U+2212）+ 拒绝全部 / 接受全部；
 *    文档流内嵌位置（tab 条 → 面包屑 → 审查横幅 → 代码区）；不绝对定位；
 * 2. **拿不到 pre-image 时隐藏整个横幅**（`status: unavailable` / `missing` / RPC 抛错 / 无注入面）—— 不是禁用钮；
 * 3. 「接受全部」**没有键盘监听**（`⇧⌘↵` 不触发任何动作，也不注册该键位监听）；
 * 4. 「接受」不落盘（`writeFile` 不被调用）；仅内存状态 → 该块从待审列表消失；
 * 5. 「拒绝」有二次确认（ConfirmDialog danger），取消不写盘；确认后**只反向应用选中的那一块**，
 *    同文件其它块原样保留（核心裁决 1），并**主动刷新**编辑器内容（`file.value` 立即变，不等 fs watch）；
 * 6. `⌥Y` / `⌥N` 生效（macOS 上 Option 组合 `event.key` 为 `¥`/`˜`，按 `code` 识别）；
 * 7. 与外部冲突横幅并存时：冲突横幅在上、审查横幅在下；「拒绝全部」禁用、`⌥N` 也不触发；
 * 8. 空的 `reviewHunks` / 无审查态时不渲染任何审查 DOM（既有单测不受影响）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let mockMonacoProps: { file: { path: string; value: string }; reviewHunks?: unknown[]; onContentChange?: (value: string) => void; onReviewAccept?: (id: string) => void; onReviewReject?: (id: string) => void; reviewRejectDisabled?: boolean } | null = null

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
}))
vi.mock('../src/client/editor/BrowserPanel.tsx', () => ({ BrowserPanel: () => null }))
vi.mock('../src/client/editor/ExplorerPane.tsx', () => ({
  ExplorerPane: () => null,
  FileTypeIcon: () => null,
}))
vi.mock('@corum/corum-ui-base/client', () => ({
  ConfirmDialog: (props: { title: string; message: unknown; warning?: string; tone?: string; confirmLabel?: string; onConfirm?: () => void; onCancel: () => void }) =>
    createElement(
      'div',
      { 'data-mock-confirm-dialog': '', 'data-tone': props.tone, 'data-title': props.title },
      createElement('span', { 'data-dialog-message': '' }, String(props.message)),
      createElement('span', { 'data-dialog-warning': '' }, String(props.warning ?? '')),
      props.onConfirm !== undefined
        ? createElement('button', { type: 'button', 'data-dialog-confirm': '', onClick: props.onConfirm }, String(props.confirmLabel ?? '确认'))
        : null,
      createElement('button', { type: 'button', 'data-dialog-cancel': '', onClick: props.onCancel }, '取消'),
    ),
  Sparkles: (props: Record<string, unknown>) => createElement('svg', { 'data-lucide': 'sparkles', ...props }),
}))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')

type TabSeed = {
  path: string
  title: string
  content: string
  savedContent: string
  language: string
  error: string | null
  externalChanged: boolean
  preview: boolean
}

interface InjectedOverrides {
  readFile?: (path: string) => Promise<{ ok: boolean; error?: { message?: string }; value?: { content: string; language: string } }>
  writeFile?: (path: string, content: string) => Promise<{ ok: boolean; error?: { message?: string } }>
  fetchReviewFileBefore?: ((path: string) => Promise<{ exists: boolean; content: string; created: boolean; status: 'content' | 'absent' | 'unavailable' | 'missing' } | null>) | null
  onFileChanged?: (cb: (payload: { changes: Array<{ path: string; kind: 'rename' | 'change' }> }) => void) => () => void
  recordReviewReject?: ((input: { path: string; afterContent: string; rejectedContent: string; hunkIds: readonly string[] }) => Promise<{ recoveryId: string } | null>) | null
  undoReviewReject?: ((recoveryId: string) => Promise<{ ok: boolean; path?: string; content?: string; message?: string } | null>) | null
}

let pushFileChanged: ((payload: { changes: Array<{ path: string; kind: 'rename' | 'change' }> }) => void) | null = null

let container: HTMLDivElement
let root: Root
let mounted = false

beforeEach(() => {
  localStorage.clear()
  mockMonacoProps = null
  pushFileChanged = null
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

function seedTab(extra?: Partial<TabSeed>): TabSeed {
  return {
    path: '/src/sidebar.ts',
    title: 'sidebar.ts',
    content: AFTER,
    savedContent: AFTER,
    language: 'typescript',
    error: null,
    externalChanged: false,
    preview: false,
    ...extra,
  }
}

async function mountEditor(openTabs: TabSeed[], activePath: string, overrides?: InjectedOverrides): Promise<{ writeFileSpy: ReturnType<typeof vi.fn> }> {
  if (mounted) {
    act(() => { root.unmount() })
    container.remove()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    localStorage.clear()
  }
  const readFileSpy = vi.fn(overrides?.readFile ?? (async (path: string) => ({ ok: true, value: { content: openTabs.find(t => t.path === path)?.savedContent ?? '', language: 'typescript' } })))
  const writeFileSpy = vi.fn(overrides?.writeFile ?? (async () => ({ ok: true })))
  const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
  const projectStates = new Map()
  projectStates.set('/proj', {
    tabs: openTabs.map(t => t.path),
    activePath,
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
    readFile: readFileSpy,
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
    onFileChanged: (cb: (payload: { changes: Array<{ path: string; kind: 'rename' | 'change' }> }) => void) => { pushFileChanged = cb; return () => {} },
    // 默认给了 pre-image（审查态成立）；`null` = 完全不注入该能力（最小夹具），undefined = 用默认。
    ...(overrides?.fetchReviewFileBefore === null
      ? {}
      : { fetchReviewFileBefore: overrides?.fetchReviewFileBefore ?? (async () => ({ exists: true, content: BEFORE, created: false, status: 'content' as const })) }),
    // S22 拒绝可撤销：默认不注入（旧夹具走兼容路径）；显式给了才验证记录/撤销。
    ...(overrides?.recordReviewReject !== undefined && overrides.recordReviewReject !== null
      ? { recordReviewReject: overrides.recordReviewReject }
      : {}),
    ...(overrides?.undoReviewReject !== undefined && overrides.undoReviewReject !== null
      ? { undoReviewReject: overrides.undoReviewReject }
      : {}),
  }
  await act(async () => {
    root.render(createElement(EditorColumn as never, injected))
    await new Promise(r => setTimeout(r, 0))
  })
  return { writeFileSpy }
}

/** 重新渲染后重新拿到最新的 Monaco props（mock 只在渲染时写入）。 */
function monacoProps(): typeof mockMonacoProps {
  return mockMonacoProps
}

function reviewBanner(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-review-banner]')
}

function reviewUndoBar(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-review-undo-bar]')
}

function externalBanner(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-inline-banner="external-conflict"]')
}

function pressKey(init: KeyboardEventInit, target: EventTarget = window): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(ev)
  return ev
}

describe('S22 AI 修改审查（编辑器列内嵌横幅 + 逐 hunk 内嵌块）', () => {
  it('横幅结构：标题 / 副文案 {k} 处待审查 · +A −R（U+2212）/ 拒绝全部 / 接受全部；文档流内嵌且位置在面包屑之后、代码区之前', async () => {
    await mountEditor([seedTab()], '/src/sidebar.ts')
    const el = reviewBanner()
    expect(el).not.toBeNull()
    expect(el!.getAttribute('role')).toBe('region')
    expect(el!.getAttribute('aria-label')).toBe('Agent 修改审查')
    expect(el!.className).toContain('reviewBanner')
    expect(el!.style.position).not.toBe('absolute')
    expect(el!.style.position).not.toBe('fixed')
    const title = el!.querySelector('[data-review-banner-title]')?.textContent ?? ''
    expect(title).toBe('Agent 已修改 sidebar.ts')
    const count = el!.querySelector('[data-review-banner-count]')?.textContent ?? ''
    expect(count).toBe('2 处待审查 · +4 −2')
    expect(count).toContain('\u2212')
    const reject = el!.querySelector<HTMLButtonElement>('[data-review-banner-reject]')!
    expect(reject.textContent).toBe('拒绝全部')
    const accept = el!.querySelector<HTMLButtonElement>('[data-review-banner-accept]')!
    expect(accept.textContent).toBe('接受全部')
    // 图标是 sparkles
    expect(el!.querySelector('[data-review-banner-icon]')).not.toBeNull()
    // 位置：面包屑（crumb）之后、代码区（.code）之前。
    const crumb = container.querySelector('[data-editor-breadcrumb]')
    const code = container.querySelector('[data-mock-monaco]')
    const el2 = reviewBanner()!
    expect(crumb).not.toBeNull()
    expect(el2.compareDocumentPosition(crumb!) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
    expect(code).not.toBeNull()
    // 逐 hunk 块数据传给 MonacoEditor（2 块，块头标题「改动 1 / 2 · +2 −1」/「改动 2 / 2 · +2 −1」）
    const hunks = (monacoProps()?.reviewHunks ?? []) as Array<{ title: string; lines: Array<{ kind: string; text: string }> }>
    expect(hunks.length).toBe(2)
    expect(hunks[0].title).toBe('改动 1 / 2 · +2 −1')
    expect(hunks[1].title).toBe('改动 2 / 2 · +2 −1')
    expect(hunks[0].lines[0]).toEqual({ kind: 'del', text: '  width: 264 | 210;' })
  })

  it('拿不到 pre-image（unavailable / missing / RPC 抛错 / 无注入面）→ 整个审查横幅隐藏（不是禁用钮）', async () => {
    for (const status of ['unavailable', 'missing'] as const) {
      await mountEditor([seedTab()], '/src/sidebar.ts', {
        fetchReviewFileBefore: async () => ({ exists: false, content: '', created: false, status }),
      })
      expect(reviewBanner()).toBeNull()
    }
    await mountEditor([seedTab()], '/src/sidebar.ts', {
      fetchReviewFileBefore: async () => { throw new Error('rpc down') },
    })
    expect(reviewBanner()).toBeNull()
    // 无注入面（最小夹具）：同样隐藏。
    await mountEditor([seedTab()], '/src/sidebar.ts', { fetchReviewFileBefore: null })
    expect(reviewBanner()).toBeNull()
  })

  it('「接受全部」没有键盘监听：⇧⌘↵ 不触发接受、也不注册该键位监听；点按钮才接受（仅内存，不写盘）', async () => {
    const src = await import('node:fs')
    const { resolve } = await import('node:path')
    const colTsx = src.readFileSync(resolve(process.cwd(), 'src/client/editor/EditorColumn.tsx'), 'utf8')
    // 全文件不得出现对 ⇧⌘↵（shift+meta+Enter）的键盘监听/匹配（用户裁决 2：接受全部只点鼠标）。
    const reviewSlice = colTsx.slice(colTsx.indexOf('S22 逐块接受 / 拒绝'), colTsx.indexOf('S22 逐块接受 / 拒绝') + 6000)
    expect(reviewSlice).not.toMatch(/shiftKey[\s\S]{0,80}Enter/)
    expect(reviewSlice).not.toMatch(/Enter[\s\S]{0,80}acceptAll/)

    const { writeFileSpy } = await mountEditor([seedTab()], '/src/sidebar.ts')
    expect(reviewBanner()).not.toBeNull()
    // 发 ⇧⌘↵（bubbles 在 window capture 也应无法触发任何接受）
    const ev = pressKey({ key: 'Enter', code: 'Enter', metaKey: true, shiftKey: true })
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    void ev
    // 没有任何键盘事件触发接受动作 → 横幅仍显示全部 2 块。
    expect(reviewBanner()!.querySelector('[data-review-banner-count]')?.textContent).toBe('2 处待审查 · +4 −2')
    expect(writeFileSpy).not.toHaveBeenCalled()

    // 点「接受全部」→ 仅内存状态：待审块清空 → 横幅消失、不写盘。
    act(() => { reviewBanner()!.querySelector<HTMLButtonElement>('[data-review-banner-accept]')!.click() })
    expect(writeFileSpy).not.toHaveBeenCalled()
    expect(reviewBanner()).toBeNull()
  })

  it('逐块「接受」（⌥Y 或按钮）不写盘；逐块「拒绝」弹二次确认、取消不写盘', async () => {
    const { writeFileSpy } = await mountEditor([seedTab()], '/src/sidebar.ts')
    // ⌥Y（macOS 上 key 是 ¥，code=KeyY）→ 接受当前块（光标 line 1 → 命中第一块）→ 剩余 1 块。
    await act(async () => {
      pressKey({ key: '¥', code: 'KeyY', altKey: true })
      await new Promise(r => setTimeout(r, 0))
    })
    expect(writeFileSpy).not.toHaveBeenCalled()
    expect(reviewBanner()!.querySelector('[data-review-banner-count]')?.textContent).toBe('1 处待审查 · +2 −1')

    // ⌥N（key=˜, code=KeyN）→ 弹确认（danger），点取消不写盘、不改内容。
    await act(async () => {
      pressKey({ key: '˜', code: 'KeyN', altKey: true })
      await new Promise(r => setTimeout(r, 0))
    })
    const dlg = document.body.querySelector('[data-mock-confirm-dialog]') as HTMLElement | null
    expect(dlg).not.toBeNull()
    expect(dlg!.getAttribute('data-tone')).toBe('danger')
    expect(dlg!.querySelector('[data-dialog-warning]')?.textContent).toContain('拒绝可撤销')
    expect(writeFileSpy).not.toHaveBeenCalled()
    act(() => { dlg!.querySelector<HTMLButtonElement>('[data-dialog-cancel]')!.click() })
    expect(writeFileSpy).not.toHaveBeenCalled()
    expect(reviewBanner()!.querySelector('[data-review-banner-count]')?.textContent).toBe('1 处待审查 · +2 −1')
    expect(monacoProps()?.file.value).toBe(AFTER)
  })

  it('🔴 核心：拒绝只反向应用选中的那一块，同文件其它块原样保留；写盘并主动刷新编辑器内容（不等 fs watch）', async () => {
    const { writeFileSpy } = await mountEditor([seedTab()], '/src/sidebar.ts')
    // 通过 MonacoEditor 的 onReviewReject 触发「拒绝第一块」（就等同点块内「拒绝 ⌥N」)。
    const firstId = (monacoProps()?.reviewHunks ?? [])[0].id as string
    act(() => { monacoProps()?.onReviewReject?.(firstId) })
    const dlg = document.body.querySelector('[data-mock-confirm-dialog]') as HTMLElement | null
    expect(dlg).not.toBeNull()
    expect(dlg!.getAttribute('data-title')).toBe('拒绝这块改动？')
    // 点确认 → 写盘（只写一次，内容是反向应用后的部分回退版本）。
    await act(async () => {
      dlg!.querySelector<HTMLButtonElement>('[data-dialog-confirm]')!.click()
      await new Promise(r => setTimeout(r, 0))
    })
    expect(writeFileSpy).toHaveBeenCalledTimes(1)
    const [writtenPath, writtenContent] = writeFileSpy.mock.calls[0] as [string, string]
    expect(writtenPath).toBe('/src/sidebar.ts')
    // 第一块（width）恢复为 before 行；第二块（aSmZB 那处）仍保留（核心裁决 1）。
    expect(writtenContent).toContain('  width: 264 | 210;')
    expect(writtenContent).not.toContain('  width: number; // 160–360，小于 160 自动收起')
    expect(writtenContent).not.toContain('  autoCollapseOnSplit: boolean;')
    expect(writtenContent).toContain('  state.width = next;')
    expect(writtenContent).toContain('  state.explorerOpen = next >= 160;')
    // 主动刷新：编辑器 file.value 立即等于写盘内容（不依赖 fs watch）。
    expect(monacoProps()?.file.value).toBe(writtenContent)
    // 待审块只剩第二块。
    expect(reviewBanner()!.querySelector('[data-review-banner-count]')?.textContent).toBe('1 处待审查 · +2 −1')
  })

  it('外部冲突横幅并存：冲突横幅在上、审查横幅在下（不绝对定位）；「拒绝全部」禁用且 ⌥N 不触发', async () => {
    await mountEditor([seedTab()], '/src/sidebar.ts')
    expect(reviewBanner()).not.toBeNull()
    // 真实驱动：模拟用户在编辑器中输入造成 dirty，再收到磁盘外部改动推送 → 冲突横幅出现。
    await act(async () => {
      mockMonacoProps?.onContentChange?.(AFTER + '// local edit\n')
      await new Promise(r => setTimeout(r, 0))
    })
    await act(async () => {
      pushFileChanged?.({ changes: [{ path: '/src/sidebar.ts', kind: 'change' }] })
      await new Promise(r => setTimeout(r, 0))
    })
    const ext = externalBanner()
    const rev = reviewBanner()
    expect(ext).not.toBeNull()
    expect(rev).not.toBeNull()
    // 顺序：冲突横幅在审查横幅之前（置顶）。
    expect(ext!.compareDocumentPosition(rev!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const rejectBtn = rev!.querySelector<HTMLButtonElement>('[data-review-banner-reject]')!
    expect(rejectBtn.disabled).toBe(true)
    // 逐块拒绝也禁用
    expect(monacoProps()?.reviewRejectDisabled).toBe(true)
    // ⌥N 不弹确认
    await act(async () => {
      pressKey({ key: '˜', code: 'KeyN', altKey: true })
      await new Promise(r => setTimeout(r, 0))
    })
    expect(document.body.querySelector('[data-mock-confirm-dialog]')).toBeNull()
  })

  it('空审查态 / 普通文件无改动：不渲染任何审查 DOM（既有 22 屏断言不受影响）', async () => {
    await mountEditor([seedTab({ content: BEFORE, savedContent: BEFORE })], '/src/sidebar.ts')
    // 无改动（baseline === content）→ 待审 0 块 → 横幅不渲染。
    expect(reviewBanner()).toBeNull()
    expect((monacoProps()?.reviewHunks ?? []).length).toBe(0)
  })

  it('S22 拒绝可撤销：拒绝写盘前先记撤销点；写盘成功后出「撤销拒绝」提示条；确认撤销由 host 写回并主动刷新编辑器', async () => {
    const recordSpy = vi.fn(async () => ({ recoveryId: 'rec-1' }))
    const undoSpy = vi.fn(async (recoveryId: string) => ({
      ok: true,
      path: '/src/sidebar.ts',
      content: AFTER,
      message: undefined,
    }))
    const { writeFileSpy } = await mountEditor([seedTab()], '/src/sidebar.ts', {
      recordReviewReject: recordSpy as never,
      undoReviewReject: undoSpy as never,
    })
    expect(reviewUndoBar()).toBeNull()
    // 通过 MonacoEditor 的 onReviewReject 触发「拒绝第一块」并确认。
    const firstId = (monacoProps()?.reviewHunks ?? [])[0].id as string
    act(() => { monacoProps()?.onReviewReject?.(firstId) })
    const dlg = document.body.querySelector('[data-mock-confirm-dialog]') as HTMLElement | null
    await act(async () => {
      dlg!.querySelector<HTMLButtonElement>('[data-dialog-confirm]')!.click()
      await new Promise(r => setTimeout(r, 0))
    })
    // 写盘前先记了撤销点：入参是拒绝前的 after + 拒绝后要写入的 nextContent + 被拒块 id。
    expect(recordSpy).toHaveBeenCalledTimes(1)
    const [recordInput] = recordSpy.mock.calls[0] as unknown as [{ path: string; afterContent: string; rejectedContent: string; hunkIds: string[] }]
    expect(recordInput.path).toBe('/src/sidebar.ts')
    expect(recordInput.afterContent).toBe(AFTER)
    expect(recordInput.hunkIds).toEqual([firstId])
    expect(recordInput.rejectedContent).toContain('  width: 264 | 210;')
    expect(recordInput.rejectedContent).not.toContain('  width: number; // 160–360，小于 160 自动收起')
    expect(writeFileSpy).toHaveBeenCalledTimes(1)
    expect(writeFileSpy.mock.calls[0][1]).toBe(recordInput.rejectedContent)
    // 写盘成功后出「撤销拒绝」提示条（文档流内嵌）。
    const bar = reviewUndoBar()
    expect(bar).not.toBeNull()
    expect(bar!.getAttribute('role')).toBe('region')
    expect(bar!.getAttribute('aria-label')).toBe('拒绝可撤销')
    expect(bar!.querySelector('[data-review-undo-label]')?.textContent).toContain('已拒绝 1 处改动')
    // 点「撤销拒绝」→ 弹 danger 二次确认；取消不调 host 撤销、不改编辑器。
    const undoBtn = bar!.querySelector<HTMLButtonElement>('[data-review-undo-action]')!
    act(() => { undoBtn.click() })
    const undoDlg = document.body.querySelector('[data-mock-confirm-dialog]') as HTMLElement | null
    expect(undoDlg).not.toBeNull()
    expect(undoDlg!.getAttribute('data-title')).toBe('撤销拒绝？')
    expect(undoDlg!.getAttribute('data-tone')).toBe('danger')
    act(() => { undoDlg!.querySelector<HTMLButtonElement>('[data-dialog-cancel]')!.click() })
    expect(undoSpy).not.toHaveBeenCalled()
    expect(monacoProps()?.file.value).toBe(writeFileSpy.mock.calls[0][1])
    // 再次点「撤销拒绝」并确认 → host 写回 Agent 改后的内容；编辑器立即刷新回 AFTER，撤销条消失。
    act(() => { undoBtn.click() })
    const undoDlg2 = document.body.querySelector('[data-mock-confirm-dialog]') as HTMLElement | null
    await act(async () => {
      undoDlg2!.querySelector<HTMLButtonElement>('[data-dialog-confirm]')!.click()
      await new Promise(r => setTimeout(r, 0))
    })
    expect(undoSpy).toHaveBeenCalledTimes(1)
    expect(undoSpy).toHaveBeenCalledWith('rec-1')
    expect(monacoProps()?.file.value).toBe(AFTER)
    expect(monacoProps()?.file.value).not.toContain('  width: 264 | 210;')
    expect(reviewUndoBar()).toBeNull()
    // 撤销后审查态恢复 2 块待审查（只改了被拒那一块，其它保持不变）。
    expect(reviewBanner()!.querySelector('[data-review-banner-count]')?.textContent).toBe('2 处待审查 · +4 −2')
  })

  it('S22 拒绝可撤销：撤销点记录失败 → 不写盘（拒绝不执行，不留下无撤销点的拒绝）', async () => {
    const recordSpy = vi.fn(async () => null)
    const { writeFileSpy } = await mountEditor([seedTab()], '/src/sidebar.ts', {
      recordReviewReject: recordSpy as never,
      undoReviewReject: async () => ({ ok: true, content: AFTER }) as never,
    })
    const firstId = (monacoProps()?.reviewHunks ?? [])[0].id as string
    act(() => { monacoProps()?.onReviewReject?.(firstId) })
    const dlg = document.body.querySelector('[data-mock-confirm-dialog]') as HTMLElement | null
    await act(async () => {
      dlg!.querySelector<HTMLButtonElement>('[data-dialog-confirm]')!.click()
      await new Promise(r => setTimeout(r, 0))
    })
    expect(recordSpy).toHaveBeenCalledTimes(1)
    expect(writeFileSpy).not.toHaveBeenCalled()
    expect(monacoProps()?.file.value).toBe(AFTER)
    expect(reviewUndoBar()).toBeNull()
    // 如实告知记录撤销点失败（info 弹窗）。
    const info = document.body.querySelector('[data-mock-confirm-dialog]') as HTMLElement | null
    expect(info).not.toBeNull()
  })

  it('S22 拒绝可撤销：撤销提示条在退出审查态（关闭提示 / 切到别的文件）后消失', async () => {
    const recordSpy = vi.fn(async () => ({ recoveryId: 'rec-2' }))
    const { writeFileSpy } = await mountEditor([seedTab(), seedTab({ path: '/src/other.ts', title: 'other.ts', content: BEFORE, savedContent: BEFORE })], '/src/sidebar.ts', {
      recordReviewReject: recordSpy as never,
      undoReviewReject: async () => ({ ok: true, path: '/src/sidebar.ts', content: AFTER }) as never,
    })
    const firstId = (monacoProps()?.reviewHunks ?? [])[0].id as string
    act(() => { monacoProps()?.onReviewReject?.(firstId) })
    const dlg = document.body.querySelector('[data-mock-confirm-dialog]') as HTMLElement | null
    await act(async () => {
      dlg!.querySelector<HTMLButtonElement>('[data-dialog-confirm]')!.click()
      await new Promise(r => setTimeout(r, 0))
    })
    expect(writeFileSpy).toHaveBeenCalledTimes(1)
    expect(reviewUndoBar()).not.toBeNull()
    // 切到另一个 tab（无审查态）→ 撤销提示条消失。
    await act(async () => {
      container.querySelector<HTMLElement>('[data-editor-tab="/src/other.ts"]')!.click()
      await new Promise(r => setTimeout(r, 0))
    })
    expect(reviewUndoBar()).toBeNull()
    // 切回被拒文件 → 提示条不再出现（撤销入口只对当前那次拒绝有效，退出即清）。
    await act(async () => {
      container.querySelector<HTMLElement>('[data-editor-tab="/src/sidebar.ts"]')!.click()
      await new Promise(r => setTimeout(r, 0))
    })
    expect(reviewUndoBar()).toBeNull()
  })
})
