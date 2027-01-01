// @vitest-environment jsdom
/**
 * Git 线第十阶段「合并冲突（S17 `ndlfb` / `V9VXkT`）」回归网：
 * 1. 触发时机：进入源代码管理时探测到「合并中 + 有冲突文件」⇒ 自动打开冲突屏；S8 返回后
 *    冲突入口行（`data-scm-conflict-entry`）仍在 ⇒ 可再进（返回不丢冲突现场）；
 *    `pull` 返回 `conflict:true`（第十阶段起保留冲突现场）⇒ 自动打开冲突屏；
 * 2. 结构对照 `.pen`：头 h36（返回源代码管理 / 标题 合并冲突 / 芯片 `main ← origin/main` /
 *    刷新 / 更多 disabled）、横幅 h44（文案 + 两个**禁用**的批量钮）、文件行（图标 + 目录 +
 *    文件名 + `N 个冲突` 徽标 + chevron）、对比标题 `冲突 1 / 2 · 行 17`、两栏对比（当前 /
 *    传入 + 共同祖先按需）、差异行高亮、动作条（采用当前 / 采用传入 / 两者保留 / 手动编辑 /
 *    标记已解决）、提示原文 + 放弃合并 / 完成合并；
 * 3. 三方内容：base / ours / theirs 原样渲染（共同祖先开关打开后显示 base）；
 * 4. 「采用当前」/「采用传入」：**二次确认**（危险 + 明确「将丢弃另一侧的改动」），
 *    取消不发请求；确认发 `gitCore/resolveConflictFile { path, file, resolution:{kind} }`；
 * 5. 手动编辑：展开编辑框 → 改内容 → 「标记已解决」二次确认 → `{ kind:'manual', content }`；
 *    「两者保留」= manual + 两侧内容（仍二次确认）；
 * 6. 未解决完时「完成合并」disabled（title 说明还有 N 个）且 host 拒绝时错误条明示；
 *    全部解决后可用 → `gitCore/finishMerge`；
 * 7. 「放弃合并」：二次确认（危险 + 丢弃已做解决工作）→ 取消不发请求；确认发
 *    `gitCore/abortMerge`；
 * 8. 状态栏右段 `合并冲突 · N 处未解决`；返回钮回源代码管理；
 * 9. 纯函数（`merge-conflict.ts`）：chip / 横幅 / 标题 / 状态栏文案、LCS 差异标记、
 *    两者保留、`canFinishMerge` / `finishMergeDisabledReason`；
 * 10. 源码守卫：CSS 全 r0（visual-tokens 仍只有 2 处 999px）；写门禁表含三个写方法与
 *    `pull`，**不含**只读的 `conflictStatus`；既有 S14 / S15 / S16 / S18 路由与禁词守卫不破；
 *    MergeConflictView 不直接发请求；无 `--force` / `-f` / `checkout --ours` / `--theirs`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: () => 'typescript',
  MonacoEditor: (props: { file: { path: string } }) => createElement('div', { 'data-monaco-editor': '', 'data-mock-monaco': props.file.path }),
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
vi.mock('../src/client/editor/TerminalPanel.tsx', () => ({
  TerminalPanel: () => null,
  TERMINAL_DEFAULT_HEIGHT: 200,
  clampTerminalHeight: (n: number) => n,
}))
vi.mock('../src/client/editor/SymbolSurfaces.tsx', () => ({
  ContextWindow: () => null,
  ReferenceBrowser: () => null,
}))
vi.mock('../src/client/editor/ts-extra-libs.ts', () => ({ acquireProjectExtraLibs: () => () => {} }))
vi.mock('@corum/corum-ui-base/client', () => ({
  ConfirmDialog: (props: {
    title: string
    message: string
    warning?: string
    tone?: string
    confirmLabel?: string
    kind?: string
    onConfirm?: () => void
    onCancel: () => void
  }) => createElement('div', { 'data-mock-confirm': '', 'data-kind': props.kind ?? 'confirm', 'data-tone': props.tone ?? '' },
    createElement('div', { 'data-confirm-title': '' }, props.title),
    createElement('div', { 'data-confirm-message': '' }, props.message),
    ...(props.warning === undefined ? [] : [createElement('div', { 'data-confirm-warning': '' }, props.warning)]),
    createElement('button', { type: 'button', 'data-confirm-ok': '', onClick: () => props.onConfirm?.() }, props.confirmLabel ?? '确认'),
    createElement('button', { type: 'button', 'data-confirm-cancel': '', onClick: () => props.onCancel() }, '取消'),
  ),
}))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')
const { createManualWorkspaceSource } = await import('../src/client/editor/project-workspace.ts')
const { MergeConflictView, MERGE_CONFLICT_DISABLED_TITLES } = await import('../src/client/editor/MergeConflictView.tsx')
const mc = await import('../src/client/editor/merge-conflict.ts')

const editorCss = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8')
const editorTsx = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.tsx'), 'utf8')
const scmViewTsx = readFileSync(join(process.cwd(), 'src/client/editor/SourceControlView.tsx'), 'utf8')
const conflictViewTsx = readFileSync(join(process.cwd(), 'src/client/editor/MergeConflictView.tsx'), 'utf8')
const conflictTs = readFileSync(join(process.cwd(), 'src/client/editor/merge-conflict.ts'), 'utf8')
const gitStatusTs = readFileSync(join(process.cwd(), 'src/client/editor/git-status.ts'), 'utf8')
const gateTs = readFileSync(join(process.cwd(), 'src/host/default-session-directory-gate.ts'), 'utf8')
const backendTs = readFileSync(join(process.cwd(), '../plugins/agent/corum-git-core/src/index.ts'), 'utf8')

/** 冲突夹具（与 `.pen` `ndlfb` 画面同形：sidebar.tsx 1 个冲突 / theme.css 4 个冲突）。 */
const BASE_SIDEBAR = "  const state: SidebarState = {\n    mode: 'pinned',\n    width: 264,\n  }\n"
const OURS_SIDEBAR = "  const state: SidebarState = {\n    mode: 'pinned',\n    width: 264,\n    explorerOpen: true,\n  }\n"
const THEIRS_SIDEBAR = "  const state: SidebarState = {\n    mode: 'pinned',\n    width: 264,\n    explorerWidth: 210,\n    sidebarOpen: false,\n  }\n"
const WORKTREE_SIDEBAR = [
  "  const state: SidebarState = {",
  "    mode: 'pinned',",
  "    width: 264,",
  '<<<<<<< HEAD',
  '    explorerOpen: true,',
  '=======',
  '    explorerWidth: 210,',
  '    explorerOpen: true,',
  '>>>>>>> origin/main',
  '  }',
  '',
].join('\n')

interface ConflictFileFixture {
  path: string
  conflictCount: number
  binary: boolean
  base: { exists: boolean; text: string }
  ours: { exists: boolean; text: string }
  theirs: { exists: boolean; text: string }
  worktree: string
  markers: { startLine: number; separatorLine: number; endLine: number }[]
}

function baseConflictFiles(): ConflictFileFixture[] {
  return [
    {
      path: 'src/components/sidebar.tsx',
      conflictCount: 1,
      binary: false,
      base: { exists: true, text: BASE_SIDEBAR },
      ours: { exists: true, text: OURS_SIDEBAR },
      theirs: { exists: true, text: THEIRS_SIDEBAR },
      worktree: WORKTREE_SIDEBAR,
      markers: [{ startLine: 4, separatorLine: 6, endLine: 9 }],
    },
    {
      path: 'src/components/theme.css',
      conflictCount: 4,
      binary: false,
      base: { exists: true, text: 'a\nb\n' },
      ours: { exists: true, text: 'a\nOURS-CSS\n' },
      theirs: { exists: true, text: 'a\nTHEIRS-CSS\n' },
      worktree: 'a\n<<<<<<< HEAD\nOURS-CSS\n=======\nTHEIRS-CSS\n>>>>>>> origin/main\n',
      markers: [
        { startLine: 2, separatorLine: 4, endLine: 6 },
        { startLine: 7, separatorLine: 9, endLine: 11 },
        { startLine: 12, separatorLine: 14, endLine: 16 },
        { startLine: 17, separatorLine: 19, endLine: 21 },
      ],
    },
  ]
}

const SCM_FILES = [
  { path: 'src/components/sidebar.tsx', status: 'UU', staged: 'U', unstaged: 'U', added: 1, deleted: 0 },
  { path: 'src/components/theme.css', status: 'UU', staged: 'U', unstaged: 'U', added: 1, deleted: 0 },
]
const SCM_COMMITS = [{ hash: 'aaaaaaa1', subject: 'init', author: 'tester', relativeDate: '1 分钟前' }]

interface MockState {
  files: ConflictFileFixture[]
  mergeInProgress: boolean
  branch: string
  incoming: string
  mergeHead: string
  isRepo: boolean
  pullResult: Record<string, unknown> | null
  overrides: Record<string, Record<string, unknown>>
}
let state: MockState
const chrome: { calls: { method: string; args: Record<string, unknown> }[] } = { calls: [] }

const okResult = (value: unknown) => ({ ok: true, json: async () => ({ result: { ok: true, value } }) })

function conflictStatusValue(): Record<string, unknown> {
  return {
    success: true,
    isRepo: state.isRepo,
    mergeInProgress: state.mergeInProgress,
    operation: state.mergeInProgress ? '合并' : null,
    branch: state.branch,
    upstream: state.incoming,
    incoming: state.mergeInProgress ? state.incoming : '',
    mergeHead: state.mergeInProgress ? state.mergeHead : '',
    files: state.mergeInProgress ? state.files : [],
  }
}

function makeFetch() {
  return vi.fn(async (url: string, init?: { body?: string }) => {
    const u = String(url)
    const method = u.includes('/api/') ? u.slice(u.indexOf('/api/') + 5) : u
    let args: Record<string, unknown> = {}
    try {
      const body = JSON.parse(String(init?.body ?? '{}')) as { payload?: { args?: Record<string, unknown> } }
      args = body.payload?.args ?? {}
    } catch { /* 非法 body 当空参数 */ }
    chrome.calls.push({ method, args })
    if (u.includes('/api/gitCore/panelStatus')) {
      return okResult({ isRepo: state.isRepo, branch: state.branch, ahead: 0, behind: 0, upstream: state.incoming, stagedCount: 0, unstagedCount: 2, headExists: true })
    }
    if (u.includes('/api/gitCore/listChanges')) return okResult({ files: state.isRepo ? SCM_FILES : [] })
    if (u.includes('/api/gitCore/recentLog')) return okResult({ commits: state.isRepo ? SCM_COMMITS : [] })
    if (u.includes('/api/gitCore/aheadBehind')) {
      return okResult({ isRepo: state.isRepo, branch: state.branch, ahead: 0, behind: 1, upstream: state.incoming, headExists: true, hasRemote: true })
    }
    if (u.includes('/api/gitCore/branchOverview')) {
      return okResult({ isRepo: state.isRepo, headExists: true, current: state.branch, upstream: state.incoming, ahead: 0, behind: 1, local: [], remote: [] })
    }
    if (u.includes('/api/gitCore/stashList')) return okResult({ success: true, isRepo: true, headExists: true, stashes: [] })
    if (u.includes('/api/gitCore/conflictStatus')) return okResult(conflictStatusValue())
    if (u.includes('/api/gitCore/resolveConflictFile')) {
      if (state.overrides.resolveConflictFile !== undefined) return okResult(state.overrides.resolveConflictFile)
      const file = String(args.file ?? '')
      const resolution = (args.resolution ?? {}) as { kind?: string; content?: string }
      const kind = String(resolution.kind ?? '')
      state.files = state.files.filter(f => f.path !== file)
      return okResult({
        success: true,
        file,
        kind,
        resolved: true,
        deleted: false,
        remaining: state.files.length,
        discarded: { side: kind === 'ours' ? 'theirs' : kind === 'theirs' ? 'ours' : null, text: kind === 'ours' ? THEIRS_SIDEBAR : '' },
      })
    }
    if (u.includes('/api/gitCore/finishMerge')) {
      if (state.overrides.finishMerge !== undefined) return okResult(state.overrides.finishMerge)
      if (state.files.length > 0) {
        return okResult({ success: false, reason: 'unresolved', error: `还有 ${state.files.length} 个冲突文件未解决，请全部解决后再完成合并`, conflictFiles: state.files.map(f => f.path) })
      }
      state.mergeInProgress = false
      return okResult({ success: true, commitHash: 'abc1234', conflictFiles: [] })
    }
    if (u.includes('/api/gitCore/abortMerge')) {
      if (state.overrides.abortMerge !== undefined) return okResult(state.overrides.abortMerge)
      state.mergeInProgress = false
      state.files = []
      return okResult({ success: true, aborted: true, restored: true, previousHead: 'head0', head: 'head0' })
    }
    if (u.includes('/api/gitCore/pull')) {
      if (state.pullResult !== null) {
        state.mergeInProgress = state.pullResult.conflict === true
        return okResult(state.pullResult)
      }
      return okResult({ success: true, conflict: false, aborted: false, conflictFiles: [], mergeInProgress: false, previousHead: '', head: '' })
    }
    if (u.includes('/api/gitCore/push')) return okResult({ success: true, pushed: true })
    if (u.includes('/api/gitCore/fetch')) return okResult({ success: true, hasRemote: true, summary: '' })
    if (method.startsWith('gitCore/')) return okResult({ success: true })
    return { ok: false, json: async () => ({}) }
  })
}

let container: HTMLDivElement
let root: Root

function makeTab(path: string, content: string) {
  const title = path.split('/').pop() ?? path
  return {
    path, title, content, savedContent: content, language: 'typescript',
    error: null, externalChanged: false, preview: false,
  }
}

beforeEach(() => {
  localStorage.clear()
  chrome.calls.length = 0
  state = {
    files: baseConflictFiles(),
    mergeInProgress: true,
    branch: 'main',
    incoming: 'origin/main',
    mergeHead: 'b7f21c9',
    isRepo: true,
    pullResult: null,
    overrides: {},
  }
  vi.stubGlobal('fetch', makeFetch())
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
  if (typeof globalThis.CSS === 'undefined' || typeof globalThis.CSS.escape !== 'function') {
    vi.stubGlobal('CSS', { ...(globalThis.CSS ?? {}), escape: (s: string) => s })
  }
  Element.prototype.scrollIntoView = () => {}
  if (typeof (document as unknown as { execCommand?: unknown }).execCommand !== 'function') {
    ;(document as unknown as { execCommand: () => boolean }).execCommand = () => true
  }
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

function makeInjected() {
  const workspace = createManualWorkspaceSource(async () => ({ ok: true }))
  workspace.select('/proj', true)
  return {
    workspace,
    projectStates: new Map<string, unknown>([['/proj', {
      openTabs: [makeTab('/src/components/sidebar.tsx', 'export const both = 1\n')],
      activePath: '/src/components/sidebar.tsx',
      openTabsB: [],
      tabsB: [],
      activePathB: null,
      splitEditor: false,
      focusedGroup: 'A',
      explorerWidth: 280,
      explorerCollapsed: false,
      expandedDirs: [],
    }]]),
    closeRegion: () => {},
    editorApi: { openFile: null, openContentDiff: null, hasUnsavedChanges: null, toggleExplorer: null },
    showEditor: () => {},
    explorer: {
      listDir: async () => ({ ok: true, value: { entries: [{ name: 'src', type: 'dir' }, { name: 'src/components', type: 'dir' }] } }),
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: workspace,
    },
    readFile: async (path: string) => ({ ok: true, value: { content: `// ${path}\n`, language: 'typescript' } }),
    readBinary: async () => ({ ok: false }),
    writeFile: async () => ({ ok: true }),
    mkdirp: async () => ({ ok: true }),
    deletePath: async () => ({ ok: true }),
    renamePath: async () => ({ ok: true }),
    absolutePath: async (path: string) => ({ ok: true, value: { absolutePath: `/abs${path}` } }),
    revealPath: async () => ({ ok: true }),
    addToConversation: () => ({ ok: true }),
    addSelectionToConversation: async () => ({ ok: true }),
    releaseExternalPreview: async () => ({ ok: true }),
    startWatch: async () => ({ ok: true }),
    onFileChanged: () => () => {},
  }
}

async function mount(): Promise<void> {
  try { act(() => { root.unmount() }) } catch { /* 已卸载 */ }
  container.innerHTML = ''
  root = createRoot(container)
  const workspace = createManualWorkspaceSource(async () => ({ ok: true }))
  workspace.select('/proj', true)
  await workspace.whenReady()
  await act(async () => {
    root.render(createElement(EditorColumn as never, makeInjected() as never))
    await new Promise(r => setTimeout(r, 40))
  })
}

/** 点资源管理器头的 git 钮打开 S8（合并中时探测到冲突会随即自动打开 S17）。 */
async function openSourceControl(): Promise<void> {
  const btn = container.querySelector<HTMLButtonElement>('button[aria-label="源代码管理"]')
  expect(btn).not.toBeNull()
  await act(async () => {
    btn!.click()
    await new Promise(r => setTimeout(r, 140))
  })
}

/** 等冲突屏出现（自动触发）。 */
async function waitForConflictView(): Promise<HTMLElement> {
  for (let i = 0; i < 20; i++) {
    const view = container.querySelector<HTMLElement>('[data-conflict-view]')
    if (view !== null) return view
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
  }
  throw new Error('合并冲突屏没有出现')
}

/** 点某个冲突动作钮并等二次确认框出现。 */
async function clickAction(action: string): Promise<HTMLElement> {
  const btn = container.querySelector<HTMLButtonElement>(`[data-conflict-action="${action}"]`)
  expect(btn, `必须有 data-conflict-action="${action}" 按钮`).not.toBeNull()
  await act(async () => {
    btn!.click()
    await new Promise(r => setTimeout(r, 30))
  })
  const dialog = container.querySelector<HTMLElement>('[data-mock-confirm]')
  expect(dialog, `点 ${action} 后必须弹二次确认`).not.toBeNull()
  return dialog!
}

async function clickDialog(which: 'ok' | 'cancel', wait = 140): Promise<void> {
  const btn = container.querySelector<HTMLButtonElement>(`[data-confirm-${which}]`)!
  expect(btn).not.toBeNull()
  await act(async () => {
    btn.click()
    await new Promise(r => setTimeout(r, wait))
  })
}

describe('1 · 触发与入口：探测自动打开 / 返回后可再进 / pull 冲突自动打开', () => {
  it('★ 进入源代码管理探测到「合并中 + 有冲突文件」⇒ 自动打开冲突屏；`.mainRowConflictOpen` 挂上；S8 DOM 保留', async () => {
    await mount()
    await openSourceControl()
    const view = await waitForConflictView()
    expect(view.closest('[class*="mainRow"]')).not.toBeNull()
    expect(container.querySelector('[class*="mainRowConflictOpen"]')).not.toBeNull()
    // S8 仍在 DOM 里（被 CSS 隐藏）
    expect(container.querySelector('[data-source-control-view]')).not.toBeNull()
    // 只读 conflictStatus 已发（args 只有 path）
    const statusCall = chrome.calls.find(c => c.method === 'gitCore/conflictStatus')
    expect(statusCall).toBeTruthy()
    expect(statusCall!.args).toEqual({ path: '/proj' })
    // 没有任何写请求被自动发出（绝不自动解决）
    const writes = chrome.calls.filter(c => ['gitCore/resolveConflictFile', 'gitCore/finishMerge', 'gitCore/abortMerge'].includes(c.method))
    expect(writes).toEqual([])
  })

  it('★ 返回源代码管理不丢冲突现场：S8 显示冲突入口行 → 点它可再进冲突屏', async () => {
    await mount()
    await openSourceControl()
    await waitForConflictView()
    // 返回
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-conflict-back]')!.click()
      await new Promise(r => setTimeout(r, 80))
    })
    expect(container.querySelector('[data-conflict-view]')).toBeNull()
    expect(container.querySelector('[data-source-control-view]')).not.toBeNull()
    expect(container.querySelector('[class*="mainRowConflictOpen"]')).toBeNull()
    // S8 冲突入口行（合并中 + 有冲突才渲染）
    const entry = container.querySelector<HTMLButtonElement>('[data-scm-conflict-entry]')
    expect(entry).not.toBeNull()
    expect(entry!.textContent).toContain('合并冲突 · 2 个文件未解决')
    // 返回没有发任何写请求（不 abort、不动工作树）
    expect(chrome.calls.some(c => c.method === 'gitCore/abortMerge')).toBe(false)
    expect(chrome.calls.some(c => c.method === 'gitCore/resolveConflictFile')).toBe(false)
    // 再进
    await act(async () => {
      entry!.click()
      await new Promise(r => setTimeout(r, 120))
    })
    await waitForConflictView()
  })

  it('★ pull 返回 conflict:true（第十阶段保留冲突现场）⇒ 自动打开冲突屏（不自动 abort）', async () => {
    state.mergeInProgress = false
    state.files = baseConflictFiles()
    state.pullResult = {
      success: false,
      reason: 'conflict',
      conflict: true,
      aborted: false,
      conflictFiles: ['src/components/sidebar.tsx', 'src/components/theme.css'],
      mergeInProgress: true,
      previousHead: 'head0',
      head: 'head0',
      error: '远程有冲突改动，需要手动处理（已保留冲突现场，2 个冲突文件；请在合并冲突屏解决后完成合并，或选择放弃合并）',
    }
    await mount()
    await openSourceControl()
    // 此时无自动打开（mergeInProgress=false）
    expect(container.querySelector('[data-conflict-view]')).toBeNull()
    // 点同步（先拉后推）⇒ pull 冲突
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-scm-action="sync"]')!.click()
      await new Promise(r => setTimeout(r, 160))
    })
    expect(chrome.calls.some(c => c.method === 'gitCore/pull')).toBe(true)
    // 不再推
    expect(chrome.calls.some(c => c.method === 'gitCore/push')).toBe(false)
    // 自动打开冲突屏 + 没有自动 abort / 自动解决
    const view = await waitForConflictView()
    expect(chrome.calls.some(c => c.method === 'gitCore/abortMerge')).toBe(false)
    expect(chrome.calls.some(c => c.method === 'gitCore/resolveConflictFile')).toBe(false)
    // 打开即重拉（不会停在 pull 前的旧数据上）：横幅 / 文件列表都在
    await act(async () => { await new Promise(r => setTimeout(r, 160)) })
    const freshView = container.querySelector<HTMLElement>('[data-conflict-view]')!
    expect(freshView.querySelector('[data-conflict-banner-text]')!.textContent).toContain('有 2 个冲突文件')
    expect(freshView.querySelectorAll('[data-conflict-file]')).toHaveLength(2)
    expect(freshView.querySelector('[data-conflict-empty="no-merge"]')).toBeNull()
    expect(view).not.toBeNull()
  })
})

describe('2 · 结构与三方内容（对照 `.pen` `ndlfb`）', () => {
  it('★ 头 / 横幅（批量钮禁用）/ 文件行 / 对比标题 / 两栏内容 / 差异高亮 / 提示原文', async () => {
    await mount()
    await openSourceControl()
    const view = await waitForConflictView()
    // 头：返回钮（arrow-left）+ 标题 + 芯片
    const back = view.querySelector<HTMLButtonElement>('[data-conflict-back]')!
    expect(back.getAttribute('aria-label')).toBe('返回源代码管理')
    expect(back.querySelector('svg.lucide-arrow-left')).not.toBeNull()
    expect(view.querySelector('[data-conflict-head]')!.textContent).toContain('合并冲突')
    expect(view.querySelector('[data-conflict-chip-text]')!.textContent).toBe('main ← origin/main')
    expect(view.querySelector('[data-conflict-more]')!.hasAttribute('disabled')).toBe(true)
    expect(view.querySelector('[data-conflict-refresh]')!.hasAttribute('disabled')).toBe(false)
    // 横幅：文案 + 两个**禁用**的批量钮（安全要求：逐文件显式选择）
    expect(view.querySelector('[data-conflict-banner-text]')!.textContent).toBe('合并 origin/main 到 main 时有 2 个冲突文件，解决后才能提交。')
    const bulkOurs = view.querySelector<HTMLButtonElement>('[data-conflict-bulk="ours"]')!
    const bulkTheirs = view.querySelector<HTMLButtonElement>('[data-conflict-bulk="theirs"]')!
    expect(bulkOurs.disabled).toBe(true)
    expect(bulkTheirs.disabled).toBe(true)
    expect(bulkOurs.getAttribute('title')).toBe(MERGE_CONFLICT_DISABLED_TITLES.bulkOurs)
    expect(bulkOurs.getAttribute('title')).toContain('已禁用')
    // 文件列表：2 行 + 徽标
    const rows = view.querySelectorAll('[data-conflict-file]')
    expect(rows).toHaveLength(2)
    expect(view.querySelector('[data-conflict-file="src/components/sidebar.tsx"]')!.textContent).toContain('sidebar.tsx')
    expect(view.querySelector('[data-conflict-file-badge="src/components/sidebar.tsx"]')!.textContent).toBe('1 个冲突')
    expect(view.querySelector('[data-conflict-file-badge="src/components/theme.css"]')!.textContent).toBe('4 个冲突')
    expect(view.querySelector('[data-conflict-file="src/components/sidebar.tsx"]')!.getAttribute('data-conflict-file-selected')).toBe('true')
    // 对比标题：冲突 1 / 2 · 行 4
    expect(view.querySelector('[data-conflict-head-text]')!.textContent).toBe('冲突 1 / 2 · 行 4')
    // 两栏：当前 / 传入（内容 = ours / theirs），差异行被标出
    const ours = view.querySelector('[data-conflict-side="ours"]')!
    const theirs = view.querySelector('[data-conflict-side="theirs"]')!
    expect(ours.textContent).toContain('explorerOpen: true,')
    expect(theirs.textContent).toContain('explorerWidth: 210,')
    expect(ours.textContent).toContain('HEAD (main)')
    expect(theirs.textContent).toContain('传入 · origin/main')
    expect(ours.querySelectorAll('[data-conflict-line-diff="true"]').length).toBeGreaterThan(0)
    expect(theirs.querySelectorAll('[data-conflict-line-diff="true"]').length).toBeGreaterThan(0)
    // 动作条五钮 + 提示原文 + 放弃合并 / 完成合并
    for (const action of ['ours', 'theirs', 'both', 'manual', 'resolved', 'abort', 'finish']) {
      expect(view.querySelector(`[data-conflict-action="${action}"]`), `缺动作钮 ${action}`).not.toBeNull()
    }
    expect(view.querySelector('[data-conflict-hint]')!.textContent).toContain('点击上方按钮生成解决结果；所有冲突标记为已解决后，源代码管理里的提交按钮才可用。')
    // 文案一致
    expect(view.querySelector('[data-conflict-action="ours"]')!.getAttribute('title')).toContain('将丢弃另一侧')
    expect(view.querySelector('[data-conflict-action="theirs"]')!.getAttribute('title')).toContain('将丢弃另一侧')
    // 状态栏右段
    expect(container.querySelector('[data-status-conflict="title"]')!.textContent).toBe('合并冲突 · 2 处未解决')
    expect(container.querySelector('[data-status-conflict="file"]')!.textContent).toBe('sidebar.tsx')
  })

  it('★ 共同祖先（base）按需显示：默认不渲染，点「共同祖先」后出现第三栏（内容 = base）', async () => {
    await mount()
    await openSourceControl()
    const view = await waitForConflictView()
    expect(view.querySelector('[data-conflict-side="base"]')).toBeNull()
    await act(async () => {
      view.querySelector<HTMLButtonElement>('[data-conflict-base-toggle]')!.click()
      await new Promise(r => setTimeout(r, 20))
    })
    const base = view.querySelector('[data-conflict-side="base"]')!
    expect(base).not.toBeNull()
    expect(base.textContent).toContain("mode: 'pinned',")
    expect(base.textContent).not.toContain('explorerOpen: true,')
  })
})

describe('3 · 采用当前 / 采用传入：二次确认 + 「将丢弃另一侧的改动」', () => {
  it('★ 采用当前：弹 ConfirmDialog（danger + 明确丢弃另一侧）；**取消不发请求**', async () => {
    await mount()
    await openSourceControl()
    const view = await waitForConflictView()
    const dialog = await clickAction('ours')
    expect(dialog.getAttribute('data-tone')).toBe('danger')
    expect(dialog.querySelector('[data-confirm-title]')!.textContent).toContain('采用当前版本')
    expect(dialog.querySelector('[data-confirm-title]')!.textContent).toContain('src/components/sidebar.tsx')
    expect(dialog.querySelector('[data-confirm-message]')!.textContent).toContain('将丢弃另一侧的改动')
    expect(dialog.querySelector('[data-confirm-warning]')!.textContent).toContain('将丢弃另一侧的改动')
    expect(dialog.querySelector('[data-confirm-ok]')!.textContent).toBe('采用当前')
    await clickDialog('cancel')
    expect(chrome.calls.filter(c => c.method === 'gitCore/resolveConflictFile')).toEqual([])
    expect(container.querySelector('[data-mock-confirm]')).toBeNull()
    // 文件仍在列表里
    expect(view.querySelectorAll('[data-conflict-file]')).toHaveLength(2)
  })

  it('★ 采用当前 + 确认 ⇒ 发 `gitCore/resolveConflictFile { path, file, resolution:{kind:\'ours\'} }`；该文件从列表消失、剩余 1', async () => {
    await mount()
    await openSourceControl()
    await waitForConflictView()
    await clickAction('ours')
    await clickDialog('ok')
    const call = chrome.calls.find(c => c.method === 'gitCore/resolveConflictFile')
    expect(call).toBeTruthy()
    expect(call!.args).toEqual({
      path: '/proj',
      file: 'src/components/sidebar.tsx',
      resolution: { kind: 'ours' },
    })
    // 只发了一次；没有别的写请求
    expect(chrome.calls.filter(c => c.method === 'gitCore/resolveConflictFile')).toHaveLength(1)
    expect(chrome.calls.some(c => c.method === 'gitCore/finishMerge')).toBe(false)
    expect(chrome.calls.some(c => c.method === 'gitCore/abortMerge')).toBe(false)
    const view = container.querySelector<HTMLElement>('[data-conflict-view]')!
    expect(view.querySelectorAll('[data-conflict-file]')).toHaveLength(1)
    expect(view.querySelector('[data-conflict-file="src/components/theme.css"]')).not.toBeNull()
  })

  it('★ 采用传入：标题/文案不同（采用传入版本）→ 确认 ⇒ `resolution:{kind:\'theirs\'}`', async () => {
    await mount()
    await openSourceControl()
    await waitForConflictView()
    const dialog = await clickAction('theirs')
    expect(dialog.getAttribute('data-tone')).toBe('danger')
    expect(dialog.querySelector('[data-confirm-title]')!.textContent).toContain('采用传入版本')
    expect(dialog.querySelector('[data-confirm-message]')!.textContent).toContain('将丢弃另一侧的改动')
    expect(dialog.querySelector('[data-confirm-ok]')!.textContent).toBe('采用传入')
    await clickDialog('ok')
    const call = chrome.calls.find(c => c.method === 'gitCore/resolveConflictFile')
    expect(call).toBeTruthy()
    expect(call!.args).toEqual({
      path: '/proj',
      file: 'src/components/sidebar.tsx',
      resolution: { kind: 'theirs' },
    })
  })
})

describe('4 · 手动编辑 / 两者保留 / 标记已解决', () => {
  it('★ 手动编辑：展开编辑框（预填当前工作区内容）→ 改写 → 标记已解决（二次确认）⇒ `{ kind:\'manual\', content }`', async () => {
    await mount()
    await openSourceControl()
    const view = await waitForConflictView()
    // 编辑框默认不展开；「标记已解决」因此禁用
    expect(view.querySelector('[data-conflict-manual-input]')).toBeNull()
    expect(view.querySelector<HTMLButtonElement>('[data-conflict-action="resolved"]')!.disabled).toBe(true)
    await act(async () => {
      view.querySelector<HTMLButtonElement>('[data-conflict-action="manual"]')!.click()
      await new Promise(r => setTimeout(r, 30))
    })
    const input = view.querySelector<HTMLTextAreaElement>('[data-conflict-manual-input]')!
    expect(input).not.toBeNull()
    // 预填工作区当前内容（含冲突标记，由用户自己改）
    expect(input.value).toContain('<<<<<<< HEAD')
    const custom = "  const state: SidebarState = {\n    mode: 'pinned',\n    width: 264,\n    merged: true,\n  }\n"
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(input, custom)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 20))
    })
    const resolvedBtn = view.querySelector<HTMLButtonElement>('[data-conflict-action="resolved"]')!
    expect(resolvedBtn.disabled).toBe(false)
    const dialog = await clickAction('resolved')
    expect(dialog.getAttribute('data-tone')).toBe('danger')
    expect(dialog.querySelector('[data-confirm-title]')!.textContent).toContain('写入解决结果并标记已解决')
    expect(dialog.querySelector('[data-confirm-message]')!.textContent).toContain('只影响这一个文件')
    await clickDialog('ok')
    const call = chrome.calls.find(c => c.method === 'gitCore/resolveConflictFile')
    expect(call).toBeTruthy()
    expect(call!.args).toEqual({
      path: '/proj',
      file: 'src/components/sidebar.tsx',
      resolution: { kind: 'manual', content: custom },
    })
  })

  it('★ 两者保留：二次确认后以 `manual` 提交两侧内容（当前在前、传入在后）', async () => {
    await mount()
    await openSourceControl()
    await waitForConflictView()
    const dialog = await clickAction('both')
    expect(dialog.getAttribute('data-tone')).toBe('danger')
    expect(dialog.querySelector('[data-confirm-message]')!.textContent).toContain('只影响这一个文件')
    await clickDialog('ok')
    const call = chrome.calls.find(c => c.method === 'gitCore/resolveConflictFile')
    expect(call).toBeTruthy()
    expect(call!.args.path).toBe('/proj')
    expect(call!.args.file).toBe('src/components/sidebar.tsx')
    const resolution = call!.args.resolution as { kind: string; content: string }
    expect(resolution.kind).toBe('manual')
    expect(resolution.content).toBe(mc.mergeBothContent(OURS_SIDEBAR, THEIRS_SIDEBAR))
    expect(resolution.content).toContain('explorerOpen: true,')
    expect(resolution.content).toContain('explorerWidth: 210,')
  })
})

describe('5 · 完成合并（未解决完禁用 / 全部解决后成功）与放弃合并（二次确认）', () => {
  it('★ 未解决完：完成合并钮 disabled + title 说明；全部解决后变可用 → 发 `gitCore/finishMerge`', async () => {
    await mount()
    await openSourceControl()
    const view = await waitForConflictView()
    const finish = view.querySelector<HTMLButtonElement>('[data-conflict-action="finish"]')!
    expect(finish.disabled).toBe(true)
    expect(finish.getAttribute('title')).toContain('还有 2 个冲突文件未解决')
    expect(finish.textContent).toContain('还有 2 个未解决')
    // 解决两个文件（采用当前 / 采用传入）
    await clickAction('ours')
    await clickDialog('ok')
    const view2 = container.querySelector<HTMLElement>('[data-conflict-view]')!
    expect(view2.querySelector<HTMLButtonElement>('[data-conflict-action="finish"]')!.disabled).toBe(true)
    expect(view2.querySelector<HTMLButtonElement>('[data-conflict-action="finish"]')!.textContent).toContain('还有 1 个未解决')
    await clickAction('theirs')
    await clickDialog('ok')
    const view3 = container.querySelector<HTMLElement>('[data-conflict-view]')!
    // 所有冲突已解决：空态 + 完成合并可用
    expect(view3.querySelector('[data-conflict-empty="all-resolved"]')).not.toBeNull()
    const finish2 = view3.querySelector<HTMLButtonElement>('[data-conflict-action="finish"]')!
    expect(finish2.disabled).toBe(false)
    expect(finish2.textContent).toBe('完成合并')
    await act(async () => {
      finish2.click()
      await new Promise(r => setTimeout(r, 140))
    })
    const call = chrome.calls.find(c => c.method === 'gitCore/finishMerge')
    expect(call).toBeTruthy()
    expect(call!.args).toEqual({ path: '/proj' })
    // 成功后回到源代码管理
    expect(container.querySelector('[data-conflict-view]')).toBeNull()
    expect(container.querySelector('[data-source-control-view]')).not.toBeNull()
  })

  it('完成合并被 host 拒绝（unresolved）⇒ 错误条原样显示，不静默', async () => {
    state.overrides.finishMerge = { success: false, reason: 'unresolved', error: '还有 2 个冲突文件未解决（src/components/sidebar.tsx、src/components/theme.css），请全部解决后再完成合并', conflictFiles: ['src/components/sidebar.tsx', 'src/components/theme.css'] }
    await mount()
    await openSourceControl()
    const view = await waitForConflictView()
    // 强制点一下（按钮 disabled，改用直接调用宿主行为不可能；这里让 mock 通过「解决后」场景触发）
    // 解决两个文件后再点完成（此时 host 仍按 override 拒绝）
    state.overrides.resolveConflictFile = undefined
    state.files = []
    await act(async () => {
      view.querySelector<HTMLButtonElement>('[data-conflict-refresh]')!.click()
      await new Promise(r => setTimeout(r, 120))
    })
    const view2 = container.querySelector<HTMLElement>('[data-conflict-view]')!
    const finish = view2.querySelector<HTMLButtonElement>('[data-conflict-action="finish"]')!
    expect(finish.disabled).toBe(false)
    await act(async () => {
      finish.click()
      await new Promise(r => setTimeout(r, 140))
    })
    expect(container.querySelector('[data-conflict-error]')!.textContent).toContain('还有 2 个冲突文件未解决')
    // 仍停在冲突屏（没假装成功）
    expect(container.querySelector('[data-conflict-view]')).not.toBeNull()
  })

  it('★ 放弃合并：二次确认（danger + 丢弃已做解决工作）；**取消不发请求**；确认 ⇒ `gitCore/abortMerge` 并回源代码管理', async () => {
    await mount()
    await openSourceControl()
    await waitForConflictView()
    const dialog = await clickAction('abort')
    expect(dialog.getAttribute('data-tone')).toBe('danger')
    expect(dialog.querySelector('[data-confirm-title]')!.textContent).toContain('放弃合并')
    expect(dialog.querySelector('[data-confirm-message]')!.textContent).toContain('回到合并前的状态')
    expect(dialog.querySelector('[data-confirm-message]')!.textContent).toContain('冲突解决工作会全部丢失')
    expect(dialog.querySelector('[data-confirm-warning]')!.textContent).toContain('丢弃')
    expect(dialog.querySelector('[data-confirm-ok]')!.textContent).toBe('放弃合并')
    await clickDialog('cancel')
    expect(chrome.calls.filter(c => c.method === 'gitCore/abortMerge')).toEqual([])
    expect(container.querySelector('[data-mock-confirm]')).toBeNull()
    // 确认
    await clickAction('abort')
    await clickDialog('ok')
    const call = chrome.calls.find(c => c.method === 'gitCore/abortMerge')
    expect(call).toBeTruthy()
    expect(call!.args).toEqual({ path: '/proj' })
    expect(container.querySelector('[data-conflict-view]')).toBeNull()
    expect(container.querySelector('[data-source-control-view]')).not.toBeNull()
  })
})

describe('6 · 纯函数（merge-conflict.ts）', () => {
  it('chip / 横幅 / 徽标 / 标题 / 状态栏文案与稿面一致', () => {
    expect(mc.conflictChipText('main', 'origin/main', 'b7f21c9')).toBe('main ← origin/main')
    expect(mc.conflictChipText('main', '', 'b7f21c9')).toBe('main ← b7f21c9')
    expect(mc.conflictChipText('', '', '')).toBe('当前分支 ← 传入')
    expect(mc.conflictBannerText('main', 'origin/main', 'b7f21c9', 2)).toBe('合并 origin/main 到 main 时有 2 个冲突文件，解决后才能提交。')
    expect(mc.conflictBannerText('main', '', 'b7f21c9', 1)).toBe('合并 b7f21c9 到 main 时有 1 个冲突文件，解决后才能提交。')
    expect(mc.conflictFileBadge(1)).toBe('1 个冲突')
    expect(mc.conflictFileBadge(4)).toBe('4 个冲突')
    expect(mc.conflictHeadText(1, 1, 12)).toBe('冲突 1 / 1 · 行 12')
    expect(mc.conflictHeadText(2, 3, 0)).toBe('冲突 2 / 3 · 无冲突标记')
    expect(mc.conflictStatusBarText(2)).toBe('合并冲突 · 2 处未解决')
  })

  it('sideLines：按行切（末尾换行不产生空行）；空文本 = 空数组', () => {
    expect(mc.sideLines('a\nb\n')).toEqual(['a', 'b'])
    expect(mc.sideLines('a\nb')).toEqual(['a', 'b'])
    expect(mc.sideLines('')).toEqual([])
  })

  it('changedLineFlags：相同行不标、不同行两侧都标；空一侧全标', () => {
    const a = ['l1', 'OURS', 'l3']
    const b = ['l1', 'THEIRS', 'l3', 'l4']
    const { a: aFlags, b: bFlags } = mc.changedLineFlags(a, b)
    expect(aFlags).toEqual([false, true, false])
    expect(bFlags).toEqual([false, true, false, true])
    expect(mc.changedLineFlags(['x'], ['x'])).toEqual({ a: [false], b: [false] })
    const empty = mc.changedLineFlags([], ['x'])
    expect(empty.a).toEqual([])
    expect(empty.b).toEqual([true])
  })

  it('mergeBothContent：两侧都保留（各保尾部换行不粘连）；相同则只一份', () => {
    expect(mc.mergeBothContent('a\n', 'b\n')).toBe('a\nb\n')
    expect(mc.mergeBothContent('a', 'b')).toBe('a\nb\n')
    expect(mc.mergeBothContent('same\n', 'same\n')).toBe('same\n')
  })

  it('conflictFileIconKind：tsx = react / css = style / 其它 = file', () => {
    expect(mc.conflictFileIconKind('a/b.tsx')).toBe('react')
    expect(mc.conflictFileIconKind('a/b.css')).toBe('style')
    expect(mc.conflictFileIconKind('a/b.txt')).toBe('file')
  })

  it('canFinishMerge / finishMergeDisabledReason：未解决完不可完成 / 全部解决可完成', () => {
    const base = mc.EMPTY_CONFLICT_STATUS
    expect(mc.canFinishMerge(null)).toBe(false)
    expect(mc.canFinishMerge({ ...base, success: true, isRepo: true, mergeInProgress: true, files: [] })).toBe(true)
    expect(mc.canFinishMerge({ ...base, success: true, isRepo: true, mergeInProgress: true, files: [{ path: 'a' } as never] })).toBe(false)
    expect(mc.canFinishMerge({ ...base, success: true, isRepo: true, mergeInProgress: false, files: [] })).toBe(false)
    expect(mc.finishMergeDisabledReason(null, false)).toBe('正在读取冲突状态…')
    expect(mc.finishMergeDisabledReason({ ...base, success: true, isRepo: true, mergeInProgress: true, files: [{ path: 'a' } as never] }, false)).toContain('还有 1 个冲突文件未解决')
    expect(mc.finishMergeDisabledReason({ ...base, success: true, isRepo: true, mergeInProgress: true, files: [] }, false)).toBe('')
    expect(mc.finishMergeDisabledReason({ ...base, success: true, isRepo: true, mergeInProgress: true, files: [] }, true)).toBe('操作进行中…')
    expect(typeof MergeConflictView).toBe('function')
    expect(MERGE_CONFLICT_DISABLED_TITLES.bulkOurs).toContain('已禁用')
  })
})

describe('7 · 源码守卫（CSS 全 r0 / 写门禁表 / 既有守卫不破 / 无批量覆盖命令）', () => {
  it('`.mConflict*` CSS 全部 border-radius: 0；关键尺寸/字号对照稿面；visual-tokens 仍只有 2 处 999px', () => {
    const css = editorCss.replace(/\/\*[\s\S]*?\*\//g, '')
    const nonZero = [...css.matchAll(/border-radius\s*:\s*([^;]+);/g)].map(m => m[1].replace('!important', '').trim()).filter(v => v !== '0' && v !== '0px')
    expect(nonZero).toEqual(['999px', '999px'])
    const blockOf = (name: string): string => editorCss.match(new RegExp(`\\.${name}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
    // 头 h36 / 头按钮 26×26 / 标题 12.5/600 / 芯片 h22 gap5 pad[0,8]
    expect(blockOf('mConflictHead')).toMatch(/height:\s*36px/)
    expect(blockOf('mConflictHead')).toMatch(/padding:\s*0 12px/)
    expect(blockOf('mConflictHeadBtn')).toMatch(/width:\s*26px/)
    expect(blockOf('mConflictHeadBtn')).toMatch(/height:\s*26px/)
    expect(blockOf('mConflictTitle')).toMatch(/font-size:\s*calc\(12\.5px/)
    expect(blockOf('mConflictTitle')).toMatch(/font-weight:\s*600/)
    expect(blockOf('mConflictChip')).toMatch(/height:\s*22px/)
    expect(blockOf('mConflictChip')).toMatch(/gap:\s*5px/)
    expect(blockOf('mConflictChip')).toMatch(/padding:\s*0 8px/)
    // 横幅 h44 / gap8 / pad[0,12] / 批量钮 h28
    expect(blockOf('mConflictBanner')).toMatch(/min-height:\s*44px/)
    expect(blockOf('mConflictBanner')).toMatch(/gap:\s*8px/)
    expect(blockOf('mConflictBanner')).toMatch(/padding:\s*0 12px/)
    expect(blockOf('mConflictBannerBtn')).toMatch(/height:\s*28px/)
    // 文件行 h36 / 徽标 h20 pad[0,7] 10.5/600
    expect(blockOf('mConflictFileRow')).toMatch(/height:\s*36px/)
    expect(blockOf('mConflictFileRow')).toMatch(/padding:\s*0 12px/)
    expect(blockOf('mConflictFileBadge')).toMatch(/height:\s*20px/)
    expect(blockOf('mConflictFileBadge')).toMatch(/padding:\s*0 7px/)
    expect(blockOf('mConflictFileBadge')).toMatch(/font-size:\s*calc\(10\.5px/)
    expect(blockOf('mConflictFileBadge')).toMatch(/font-weight:\s*600/)
    // 对比标题 h30 / 侧头 h28 / 行 h22 / 动作条 h48 / 钮 h28 / 提示 pad[10,12]
    expect(blockOf('mConflictCompareHead')).toMatch(/height:\s*30px/)
    expect(blockOf('mConflictSideHead')).toMatch(/height:\s*28px/)
    expect(blockOf('mConflictLine')).toMatch(/min-height:\s*22px/)
    expect(blockOf('mConflictActions')).toMatch(/height:\s*48px/)
    expect(blockOf('mConflictActions')).toMatch(/gap:\s*10px/)
    expect(blockOf('mConflictBtn')).toMatch(/height:\s*28px/)
    expect(blockOf('mConflictBtn')).toMatch(/padding:\s*0 10px/)
    expect(blockOf('mConflictResolveBtn')).toMatch(/height:\s*28px/)
    expect(blockOf('mConflictHint')).toMatch(/padding:\s*10px 12px/)
    // 差异行高亮（稿面 #FF7B6E1F → rgba(255,123,110,0.1216)）
    expect(blockOf('mConflictSide')).toMatch(/border-radius:\s*0/)
    expect(editorCss).toMatch(/\.mConflictLine\[data-conflict-line-diff="true"\]\s*\{[^}]*background:\s*rgba\(255, 123, 110, 0\.1216\)/)
    // 826 全宽独占覆盖层口径
    expect(blockOf('mConflictView')).toMatch(/position:\s*absolute/)
    expect(blockOf('mConflictView')).toMatch(/inset:\s*0/)
    expect(editorCss).toMatch(/\.mainRowScmOpen\s*>\s*\.mConflictView\s*\{[^}]*visibility:\s*visible/)
    expect(editorCss).toMatch(/\.mainRowConflictOpen\s*>\s*\.scmView\s*\{[^}]*display:\s*none/)
  })

  it('写门禁表包含三个合并冲突写方法（与 pull）、**不含**只读的 `conflictStatus`', () => {
    const line = gateTs.match(/gitCore:\s*\[([^\]]*)\]/)?.[1] ?? ''
    for (const name of ['resolveConflictFile', 'finishMerge', 'abortMerge', 'pull']) {
      expect(line, `写门禁表必须含 ${name}`).toContain(`'${name}'`)
    }
    expect(line).not.toContain("'conflictStatus'")
    expect(line).not.toContain('conflictStatus')
    // 既有写方法仍在表内
    expect(line).toContain("'stageFiles'")
    expect(line).toContain("'switchBranchSafe'")
    expect(line).toContain("'stashDrop'")
  })

  it('路由条件挂在 S15 之后（既有 S14 / S15 / S16 / S18 守卫断言不破）；S8 入口；前端 RPC 封装', () => {
    // 既有守卫（逐条保持原样）
    expect(editorTsx).toMatch(/scmOpen && lineStage !== null && \(\s*<LineStageView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && \(\s*<SourceControlView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && branchOpen && \(\s*<BranchView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && graphOpen && \(\s*<GraphView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && graphOpen && commitDiffHash !== null && \(\s*<CommitDiffView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && blameFile !== null && \(\s*<BlameView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && stashOpen && \(\s*<StashView/)
    expect(editorTsx).toMatch(/onOpenBranches: \(\): void => \{ setBranchSwitchError\(null\); setBranchOpen\(true\) \}/)
    // 新增：S17 路由条件 + 隐藏 S8 的 class + 只读/写调用
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && conflictOpen && \(\s*<MergeConflictView/)
    expect(editorTsx).toMatch(/css\.mainRowConflictOpen/)
    expect(editorTsx).toMatch(/fetchConflictStatus/)
    expect(editorTsx).toMatch(/resolveGitConflict/)
    expect(editorTsx).toMatch(/finishGitMerge/)
    expect(editorTsx).toMatch(/abortGitMerge/)
    // pull 冲突 ⇒ 打开合并冲突屏（第十阶段）
    expect(editorTsx).toMatch(/pulled\.conflict === true\) openMergeConflict\(\)/)
    // SourceControlView：冲突入口行 + actions.onOpenConflict
    const scmCode = scmViewTsx.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(scmCode).toContain('onOpenConflict')
    expect(scmCode).toContain('data-scm-conflict-entry')
    // MergeConflictView：不直接发 RPC（数据与回调全部注入）
    const viewCode = conflictViewTsx.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(viewCode).not.toMatch(/fetch\(/)
    expect(viewCode).not.toMatch(/gitCore\//)
    // merge-conflict.ts 纯数据层不发请求
    const mcCode = conflictTs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(mcCode).not.toMatch(/fetch\(/)
    expect(mcCode).not.toMatch(/gitCore\//)
    // 前端 RPC 封装：四个 endpoint + 参数形态（resolution 是对象）
    expect(gitStatusTs).toContain("'conflictStatus'")
    expect(gitStatusTs).toContain("'resolveConflictFile'")
    expect(gitStatusTs).toContain("'finishMerge'")
    expect(gitStatusTs).toContain("'abortMerge'")
    expect(gitStatusTs).toMatch(/resolveGitConflict[\s\S]*?\{ path: projectRoot, file, resolution \}/)
    expect(gitStatusTs).toMatch(/finishGitMerge[\s\S]*?\{ path: projectRoot \}/)
  })

  it('源码守卫：合并冲突前后端代码里不得出现 `--force` / `-f` / `checkout --ours` / `checkout --theirs`（剥注释后再判）', () => {
    const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    const backendStart = backendTs.indexOf("@Remote('conflictStatus')")
    const backendEnd = backendTs.indexOf('private async isUntrackedFile', backendStart)
    expect(backendStart).toBeGreaterThan(0)
    expect(backendEnd).toBeGreaterThan(backendStart)
    const backendConflict = strip(backendTs.slice(backendStart, backendEnd))
    const frontendConflict = [
      strip(conflictViewTsx),
      strip(conflictTs),
      strip(gitStatusTs.slice(gitStatusTs.indexOf('// ── 合并冲突（S17'))),
      strip(editorTsx.slice(editorTsx.indexOf('const openMergeConflict'), editorTsx.indexOf('const runScmWrite'))),
    ].join('\n')
    for (const [label, code] of [['host', backendConflict], ['renderer', frontendConflict]] as const) {
      expect(code, `${label}: 不得出现 --force`).not.toMatch(/--force/)
      expect(code, `${label}: 不得出现 -f 参数`).not.toMatch(/'\-f'/)
      expect(code, `${label}: 不得出现 checkout --ours/--theirs`).not.toMatch(/checkout/)
      expect(code, `${label}: 不得出现 --ours/--theirs 选项`).not.toMatch(/'--(?:ours|theirs)'/)
      expect(code, `${label}: 不得出现 reset --hard`).not.toMatch(/reset',\s*'--hard/)
      expect(code, `${label}: 不得出现 git clean`).not.toMatch(/'clean'/)
    }
    // 后端只用「读 stage blob + 写文件 + git add」；前端只发 gitCore RPC
    expect(backendConflict).toMatch(/\['add',\s*'--',\s*target\]/)
    expect(backendConflict).toMatch(/\['merge',\s*'--abort'\]/)
    expect(frontendConflict).toMatch(/resolveGitConflict|resolveConflictFile/)
    // 绝不自动解决：前端没有自动调用 resolve 的地方（只在 ConfirmDialog 的 onConfirm 里）
    expect(frontendConflict).toMatch(/onConfirm: \(\) => \{ void runConflictWrite\(\(\) => resolveGitConflict/)
  })

  it('渲染与交互过程零 console 错误', async () => {
    const errors: unknown[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args) })
    await mount()
    await openSourceControl()
    await waitForConflictView()
    await clickAction('ours')
    await clickDialog('cancel')
    // 「手动编辑」只展开编辑框（不发请求、不弹确认）
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-conflict-action="manual"]')!.click()
      await new Promise(r => setTimeout(r, 30))
    })
    expect(container.querySelector('[data-conflict-manual-input]')).not.toBeNull()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-conflict-action="abort"]')!.click()
      await new Promise(r => setTimeout(r, 30))
    })
    await clickDialog('cancel')
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-conflict-back]')!.click()
      await new Promise(r => setTimeout(r, 40))
    })
    expect(errors, `console.error 应保持为空：${JSON.stringify(errors.slice(0, 3))}`).toEqual([])
    spy.mockRestore()
  })
})
