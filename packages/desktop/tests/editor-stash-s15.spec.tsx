// @vitest-environment jsdom
/**
 * Git 线第九阶段「Stash（S15 `eQukx` / `iNlwT`）」回归网：
 * 1. 入口：S8 头部「更多」菜单（`data-scm-action="more"`）展开 → Stash 项 ⇒
 *    `[data-stash-view]`（826 全宽独占覆盖层；S8 仍在 DOM 但被 `.mainRowStashOpen` 隐藏）；
 * 2. 结构对照 `.pen`：head h36（返回源代码管理 / 标题 Stash / 数量 chip / 刷新 / 更多 disabled）、
 *    toolbar h46（info `工作区有 N 个未暂存改动` + 新建 Stash）、
 *    卡片（`archive` + 标题 + meta `分支 · stash@{N} · N 个改动 · 时间` + 弹出 / 应用 / 删除）
 *    + files（路径 Mono + 统计 `+14 −3`）+ hint 原文；
 * 3. 新建 Stash：点「新建 Stash」展开说明输入 → 确认发 `gitCore/stashPush`（带 message）；
 * 4. 应用 / 弹出：分别发 `gitCore/stashApply` / `gitCore/stashPop`（带 `stash@{N}`）；
 *    弹出钮 title 明示「应用后该条目会从列表移除」；
 * 5. **弹出冲突**：host 返回 `conflict:true` + 条目已保留错误 ⇒ 明确错误条 + 条目仍在列表 +
 *    不发任何自动丢弃请求；
 * 6. **删除二次确认**：点删除弹统一 `ConfirmDialog`（tone danger + 不可恢复说明）；
 *    取消 ⇒ **不发** `gitCore/stashDrop`；确认 ⇒ 发请求且条目从列表消失；
 * 7. 返回钮回源代码管理；状态栏右段 `Stash 列表` + `N 条暂存`；
 * 8. 纯函数 `stashMetaText` / `stashCountText` / `stashFileStatText` / `stashToolbarInfo`；
 * 9. 源码守卫：CSS 全 r0（visual-tokens 仍有 2 处 999px）；写门禁表含四个写方法、
 *    不含只读的 `stashList`；既有 S14 / S15 / S16 守卫断言不破；Stash 代码里没有
 *    `clear` / `force` 等危险参数；StashView 不直接发请求。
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
const { StashView, STASH_DISABLED_TITLES } = await import('../src/client/editor/StashView.tsx')
const { stashMetaText, stashCountText, stashFileStatText, stashToolbarInfo } = await import('../src/client/editor/stash.ts')

const editorCss = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8')
const editorTsx = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.tsx'), 'utf8')
const stashViewTsx = readFileSync(join(process.cwd(), 'src/client/editor/StashView.tsx'), 'utf8')
const stashTs = readFileSync(join(process.cwd(), 'src/client/editor/stash.ts'), 'utf8')
const gitStatusTs = readFileSync(join(process.cwd(), 'src/client/editor/git-status.ts'), 'utf8')
const gateTs = readFileSync(join(process.cwd(), 'src/host/default-session-directory-gate.ts'), 'utf8')

/** 夹具：两条 stash（与 `.pen` `eQukx` 画面同形：2 条 stash / 2 个改动 + 1 个改动）。 */
interface StashFixture {
  index: number
  ref: string
  message: string
  branch: string
  relativeDate: string
  timestamp: number
  files: { path: string; added: number; deleted: number; binary: boolean }[]
}

function baseStashes(): StashFixture[] {
  return [
    {
      index: 0, ref: 'stash@{0}', message: 'wip: 行级暂存草图', branch: 'main', relativeDate: '10 分钟前', timestamp: 1798764000,
      files: [
        { path: 'src/components/sidebar.tsx', added: 14, deleted: 3, binary: false },
        { path: 'src/components/theme.css', added: 2, deleted: 1, binary: false },
      ],
    },
    {
      index: 1, ref: 'stash@{1}', message: 'wip: 调试 sourcemap 路径', branch: 'main', relativeDate: '3 天前', timestamp: 1798500000,
      files: [{ path: 'vite.config.ts', added: 8, deleted: 0, binary: false }],
    },
  ]
}

const SCM_FILES = [
  { path: 'src/both.ts', status: 'MM', staged: 'M', unstaged: 'M', added: 1, deleted: 0 },
  { path: 'docs/new.md', status: '??', staged: '', unstaged: '?', added: 0, deleted: 0 },
]
const SCM_COMMITS = [{ hash: 'aaaaaaa1', subject: 'init', author: 'tester', relativeDate: '1 分钟前' }]

interface MockState {
  stashes: StashFixture[]
  isRepo: boolean
  headExists: boolean
  overrides: Record<string, Record<string, unknown>>
}
let state: MockState
const chrome: { calls: { method: string; args: Record<string, unknown> }[] } = { calls: [] }

const okResult = (value: unknown) => ({ ok: true, json: async () => ({ result: { ok: true, value } }) })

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
      return okResult({ isRepo: state.isRepo, branch: 'main', ahead: 0, behind: 0, upstream: null, stagedCount: 1, unstagedCount: 2, headExists: state.headExists })
    }
    if (u.includes('/api/gitCore/listChanges')) return okResult({ files: state.isRepo ? SCM_FILES : [] })
    if (u.includes('/api/gitCore/recentLog')) return okResult({ commits: state.isRepo ? SCM_COMMITS : [] })
    if (u.includes('/api/gitCore/aheadBehind')) {
      return okResult({ isRepo: state.isRepo, branch: 'main', ahead: 0, behind: 0, upstream: null, headExists: state.headExists, hasRemote: false })
    }
    if (u.includes('/api/gitCore/branchOverview')) {
      return okResult({ isRepo: state.isRepo, headExists: state.headExists, current: 'main', upstream: null, ahead: 0, behind: 0, local: [], remote: [] })
    }
    if (u.includes('/api/gitCore/stashList')) {
      return okResult({ success: true, isRepo: state.isRepo, headExists: state.headExists, stashes: state.isRepo ? state.stashes : [] })
    }
    if (u.includes('/api/gitCore/stashPush')) {
      if (state.overrides.stashPush !== undefined) return okResult(state.overrides.stashPush)
      const text = String(args.message ?? '').trim()
      state.stashes = [
        {
          index: 0, ref: 'stash@{0}', message: text === '' ? 'WIP on main: 1111111 init' : text, branch: 'main', relativeDate: '刚刚', timestamp: 1798766000,
          files: [{ path: 'src/both.ts', added: 1, deleted: 0, binary: false }],
        },
        ...state.stashes.map((s, i) => ({ ...s, index: i + 1, ref: `stash@{${i + 1}}` })),
      ]
      return okResult({ success: true, created: true, ref: 'stash@{0}' })
    }
    if (u.includes('/api/gitCore/stashApply')) {
      if (state.overrides.stashApply !== undefined) return okResult(state.overrides.stashApply)
      const ref = String(args.ref ?? '')
      return okResult({ success: true, conflict: false, applied: true, retained: true, removed: false, ref, conflictFiles: [] })
    }
    if (u.includes('/api/gitCore/stashPop')) {
      if (state.overrides.stashPop !== undefined) return okResult(state.overrides.stashPop)
      const ref = String(args.ref ?? '')
      state.stashes = state.stashes.filter(s => s.ref !== ref).map((s, i) => ({ ...s, index: i, ref: `stash@{${i}}` }))
      return okResult({ success: true, conflict: false, applied: true, retained: false, removed: true, ref, conflictFiles: [] })
    }
    if (u.includes('/api/gitCore/stashDrop')) {
      if (state.overrides.stashDrop !== undefined) return okResult(state.overrides.stashDrop)
      const ref = String(args.ref ?? '')
      state.stashes = state.stashes.filter(s => s.ref !== ref).map((s, i) => ({ ...s, index: i, ref: `stash@{${i}}` }))
      return okResult({ success: true, dropped: true, ref })
    }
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
  state = { stashes: baseStashes(), isRepo: true, headExists: true, overrides: {} }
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
      openTabs: [makeTab('/src/both.ts', 'export const both = 1\n')],
      activePath: '/src/both.ts',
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
      listDir: async () => ({ ok: true, value: { entries: [{ name: 'src', type: 'dir' }, { name: 'src/both.ts', type: 'file' }] } }),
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

/** 点资源管理器头的 git 钮打开 S8。 */
async function openSourceControl(): Promise<void> {
  const btn = container.querySelector<HTMLButtonElement>('button[aria-label="源代码管理"]')
  expect(btn).not.toBeNull()
  await act(async () => {
    btn!.click()
    await new Promise(r => setTimeout(r, 60))
  })
}

/** S8 头部「更多」→ 菜单项 Stash ⇒ S15。 */
async function openStash(): Promise<void> {
  const more = container.querySelector<HTMLButtonElement>('[data-scm-action="more"]')!
  expect(more, 'S8 头部必须有「更多」钮').not.toBeNull()
  expect(more.disabled).toBe(false)
  await act(async () => {
    more.click()
    await new Promise(r => setTimeout(r, 20))
  })
  const item = container.querySelector<HTMLButtonElement>('[data-scm-more-action="stash"]')!
  expect(item, '「更多」菜单里必须有 Stash 项').not.toBeNull()
  await act(async () => {
    item.click()
    await new Promise(r => setTimeout(r, 120))
  })
}

describe('1 · 入口：S8 头部「更多」菜单 → Stash，返回回源代码管理', () => {
  it('★ 入口可进：菜单展开 → 点 Stash ⇒ `[data-stash-view]` 在 `.mainRow` 内；`.mainRowStashOpen` 挂上；S8 DOM 保留（被隐藏）；只读 stashList 已发', async () => {
    await mount()
    await openSourceControl()
    await openStash()
    const view = container.querySelector<HTMLElement>('[data-stash-view]')!
    expect(view).not.toBeNull()
    expect(view.closest('[class*="mainRow"]')).not.toBeNull()
    expect(container.querySelector('[class*="mainRowStashOpen"]')).not.toBeNull()
    // S8 仍在 DOM 里但被 CSS 隐藏（`.mainRowStashOpen > .scmView { display:none }`）
    expect(container.querySelector('[data-source-control-view]')).not.toBeNull()
    // 发出的 RPC 是只读 stashList（args 只有 path）
    const listCall = chrome.calls.find(c => c.method === 'gitCore/stashList')
    expect(listCall).toBeTruthy()
    expect(listCall!.args).toEqual({ path: '/proj' })
    // 头：arrow-left 返回源代码管理 + 标题 Stash + 数量 chip + 刷新 + 更多（disabled + title）
    const back = view.querySelector<HTMLButtonElement>('[data-stash-back]')!
    expect(back.getAttribute('aria-label')).toBe('返回源代码管理')
    expect(back.querySelector('svg.lucide-arrow-left')).not.toBeNull()
    expect(view.querySelector('[data-stash-head]')!.textContent).toContain('Stash')
    expect(view.querySelector('[data-stash-count]')!.textContent).toBe('2 条 stash')
    const refresh = view.querySelector<HTMLButtonElement>('[data-stash-refresh]')!
    expect(refresh.disabled).toBe(false)
    const more = view.querySelector<HTMLButtonElement>('[data-stash-more]')!
    expect(more.disabled).toBe(true)
    expect(more.getAttribute('title')).toBe(STASH_DISABLED_TITLES.more)
    // 状态栏右段：`Stash 列表` + `2 条暂存`
    expect(container.querySelector('[data-status-stash-title]')!.textContent).toBe('Stash 列表')
    expect(container.querySelector('[data-status-stash-count]')!.textContent).toBe('2 条暂存')
    // 返回源代码管理：Stash 卸载、S8 回来、隐藏 class 摘掉、状态栏右段换回
    await act(async () => {
      back.click()
      await new Promise(r => setTimeout(r, 60))
    })
    expect(container.querySelector('[data-stash-view]')).toBeNull()
    expect(container.querySelector('[data-source-control-view]')).not.toBeNull()
    expect(container.querySelector('[class*="mainRowStashOpen"]')).toBeNull()
    expect(container.querySelector('[data-status-stash-title]')).toBeNull()
  })

  it('刷新钮只读重拉 `gitCore/stashList`（第二次请求，args 仍只有 path）', async () => {
    await mount()
    await openSourceControl()
    await openStash()
    const before = chrome.calls.filter(c => c.method === 'gitCore/stashList').length
    const refresh = container.querySelector<HTMLButtonElement>('[data-stash-refresh]')!
    await act(async () => {
      refresh.click()
      await new Promise(r => setTimeout(r, 120))
    })
    const calls = chrome.calls.filter(c => c.method === 'gitCore/stashList')
    expect(calls.length).toBe(before + 1)
    expect(calls[calls.length - 1]!.args).toEqual({ path: '/proj' })
    // 只读：没有发出任何 stash 写请求
    const writes = chrome.calls.filter(c => ['gitCore/stashPush', 'gitCore/stashApply', 'gitCore/stashPop', 'gitCore/stashDrop'].includes(c.method))
    expect(writes).toEqual([])
  })
})

describe('2 · 视图结构对照 `.pen`（eQukx / iNlwT）', () => {
  it('★ toolbar / 数量 chip / 卡片（标题 + meta + 三钮）/ files（路径 + 统计）/ hint 逐项对齐稿面', async () => {
    await mount()
    await openSourceControl()
    await openStash()
    const view = container.querySelector<HTMLElement>('[data-stash-view]')!
    // toolbar：info `工作区有 2 个未暂存改动` + 新建 Stash
    expect(view.querySelector('[data-stash-info]')!.textContent).toBe('工作区有 2 个未暂存改动')
    const newBtn = view.querySelector<HTMLButtonElement>('[data-stash-new]')!
    expect(newBtn.disabled).toBe(false)
    expect(newBtn.textContent).toContain('新建 Stash')
    expect(newBtn.querySelector('svg.lucide-plus')).not.toBeNull()
    // 数量 chip：`2 条 stash` + archive 图标
    const chip = view.querySelector('[data-stash-count-chip]')!
    expect(chip.textContent).toContain('2 条 stash')
    expect(chip.querySelector('svg.lucide-archive')).not.toBeNull()
    // 卡片：2 张
    const cards = view.querySelectorAll<HTMLElement>('[data-stash-card]')
    expect(cards).toHaveLength(2)
    const first = view.querySelector<HTMLElement>('[data-stash-card="stash@{0}"]')!
    expect(first).not.toBeNull()
    expect(first.getAttribute('data-stash-index')).toBe('0')
    expect(first.querySelector('[data-stash-message="stash@{0}"]')!.textContent).toBe('wip: 行级暂存草图')
    expect(first.querySelector('[data-stash-meta="stash@{0}"]')!.textContent).toBe('main · stash@{0} · 2 个改动 · 10 分钟前')
    // 三钮：弹出（accent）/ 应用 / 删除（危险色 + danger 标记）
    const pop = first.querySelector<HTMLButtonElement>('[data-stash-action="pop"]')!
    const apply = first.querySelector<HTMLButtonElement>('[data-stash-action="apply"]')!
    const drop = first.querySelector<HTMLButtonElement>('[data-stash-action="drop"]')!
    expect(pop.textContent).toBe('弹出')
    expect(apply.textContent).toBe('应用')
    expect(drop.textContent).toBe('删除')
    expect(pop.getAttribute('title')).toContain('应用后该条目会从列表移除')
    expect(apply.getAttribute('title')).toContain('应用但保留')
    expect(drop.getAttribute('title')).toContain('不可恢复')
    expect(drop.getAttribute('data-stash-danger')).toBe('true')
    // files：2 个文件 + 统计 `+14 −3` / `+2 −1`（Mono 10.5 在 CSS 守卫里核对）
    const file1 = first.querySelector<HTMLElement>('[data-stash-file="src/components/sidebar.tsx"]')!
    expect(file1).not.toBeNull()
    expect(file1.querySelector('[data-stash-file-stat="src/components/sidebar.tsx"]')!.textContent).toBe('+14 −3')
    expect(first.querySelector('[data-stash-file-stat="src/components/theme.css"]')!.textContent).toBe('+2 −1')
    // 第二张卡片的 meta：3 天前 / 1 个改动
    expect(view.querySelector('[data-stash-meta="stash@{1}"]')!.textContent).toBe('main · stash@{1} · 1 个改动 · 3 天前')
    // hint 原文
    expect(view.querySelector('[data-stash-hint]')!.textContent).toBe('弹出 = 应用并删除该条 stash；应用 = 应用但保留。Stash 只保存已跟踪文件的改动。')
  })

  it('非 git 仓库 ⇒ 明确空态（不画假卡片）；新建 Stash 禁用并给 title', async () => {
    state.isRepo = false
    await mount()
    await openSourceControl()
    // 非仓库时 S8 头部「更多」仍可点（isRepo false 时 more 被禁用 —— 直接渲染 StashView 验证降级态）
    await act(async () => {
      root.unmount()
    })
    root = createRoot(container)
    await act(async () => {
      root.render(createElement(StashView as never, {
        data: { success: true, isRepo: false, headExists: false, stashes: [] },
        loading: false,
        error: null,
        unstagedCount: 0,
        actions: { onPush: () => {}, onApply: () => {}, onPop: () => {}, onRequestDrop: () => {}, onRefresh: () => {} },
        onBack: () => {},
      } as never))
      await new Promise(r => setTimeout(r, 20))
    })
    expect(container.querySelector('[data-stash-empty="no-repo"]')!.textContent).toBe('当前工作区不是 git 仓库')
    const newBtn = container.querySelector<HTMLButtonElement>('[data-stash-new]')!
    expect(newBtn.disabled).toBe(true)
    expect(newBtn.getAttribute('title')).toBe('当前工作区不是 git 仓库')
    expect(container.querySelectorAll('[data-stash-card]')).toHaveLength(0)
  })
})

describe('3 · 新建 Stash（stashPush）', () => {
  it('★ 点「新建 Stash」展开说明输入 → 填 message → 创建 ⇒ 发 `gitCore/stashPush` 且列表多一条', async () => {
    await mount()
    await openSourceControl()
    await openStash()
    expect(container.querySelector('[data-stash-push-form]')).toBeNull()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-stash-new]')!.click()
      await new Promise(r => setTimeout(r, 20))
    })
    expect(container.querySelector('[data-stash-push-form]')).not.toBeNull()
    const input = container.querySelector<HTMLInputElement>('[data-stash-message-input]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'wip: 新 stash')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 20))
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-stash-push-confirm]')!.click()
      await new Promise(r => setTimeout(r, 140))
    })
    const pushCall = chrome.calls.find(c => c.method === 'gitCore/stashPush')
    expect(pushCall).toBeTruthy()
    expect(pushCall!.args).toEqual({ path: '/proj', message: 'wip: 新 stash' })
    // 表单收起 + 列表刷新出新条目（3 条：新条目在最上）
    expect(container.querySelector('[data-stash-push-form]')).toBeNull()
    expect(container.querySelectorAll('[data-stash-card]')).toHaveLength(3)
    expect(container.querySelector('[data-stash-message="stash@{0}"]')!.textContent).toBe('wip: 新 stash')
    expect(container.querySelector('[data-stash-count]')!.textContent).toBe('3 条 stash')
    expect(container.querySelector('[data-stash-error]')).toBeNull()
  })

  it('取消新建表单不发请求', async () => {
    await mount()
    await openSourceControl()
    await openStash()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-stash-new]')!.click()
      await new Promise(r => setTimeout(r, 20))
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-stash-push-cancel]')!.click()
      await new Promise(r => setTimeout(r, 20))
    })
    expect(container.querySelector('[data-stash-push-form]')).toBeNull()
    expect(chrome.calls.filter(c => c.method === 'gitCore/stashPush')).toEqual([])
  })
})

describe('4 · 应用（stashApply）与弹出（stashPop）', () => {
  it('★ 点应用 ⇒ 发 `gitCore/stashApply { path, ref }`；列表刷新后条目**仍在**（应用不删条目）', async () => {
    await mount()
    await openSourceControl()
    await openStash()
    const listCallsBefore = chrome.calls.filter(c => c.method === 'gitCore/stashList').length
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-stash-card="stash@{0}"] [data-stash-action="apply"]')!.click()
      await new Promise(r => setTimeout(r, 140))
    })
    const applyCall = chrome.calls.find(c => c.method === 'gitCore/stashApply')
    expect(applyCall).toBeTruthy()
    expect(applyCall!.args).toEqual({ path: '/proj', ref: 'stash@{0}' })
    expect(chrome.calls.filter(c => c.method === 'gitCore/stashList').length).toBeGreaterThan(listCallsBefore)
    expect(container.querySelectorAll('[data-stash-card]')).toHaveLength(2)
    expect(container.querySelector('[data-stash-card="stash@{0}"]')).not.toBeNull()
    expect(container.querySelector('[data-stash-error]')).toBeNull()
  })

  it('★ 点弹出 ⇒ 发 `gitCore/stashPop { path, ref }`；成功后该条目从列表移除（另一条 index 移位）', async () => {
    await mount()
    await openSourceControl()
    await openStash()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-stash-card="stash@{0}"] [data-stash-action="pop"]')!.click()
      await new Promise(r => setTimeout(r, 140))
    })
    const popCall = chrome.calls.find(c => c.method === 'gitCore/stashPop')
    expect(popCall).toBeTruthy()
    expect(popCall!.args).toEqual({ path: '/proj', ref: 'stash@{0}' })
    // 列表刷新后只剩原 stash@{1}（移位成 stash@{0}）
    const cards = container.querySelectorAll<HTMLElement>('[data-stash-card]')
    expect(cards).toHaveLength(1)
    expect(container.querySelector('[data-stash-message="stash@{0}"]')!.textContent).toBe('wip: 调试 sourcemap 路径')
    expect(container.querySelector('[data-stash-count]')!.textContent).toBe('1 条 stash')
    expect(container.querySelector('[data-stash-error]')).toBeNull()
  })

  it('★ 弹出冲突：host 返回 冲突 + 条目已保留 ⇒ 明确错误条 + 条目仍在列表 + **不自动丢弃**（无 drop / 无其它写请求）', async () => {
    const conflictError = '弹出 Stash 时发生冲突：冲突现场已留在工作区（含冲突标记），Stash 条目已保留，请手动处理冲突后重试（不会自动丢弃冲突现场）'
    state.overrides.stashPop = {
      success: false, reason: 'conflict', conflict: true, applied: false, retained: true, removed: false,
      ref: 'stash@{0}', conflictFiles: ['src/both.ts'], error: conflictError,
    }
    await mount()
    await openSourceControl()
    await openStash()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-stash-card="stash@{0}"] [data-stash-action="pop"]')!.click()
      await new Promise(r => setTimeout(r, 140))
    })
    const err = container.querySelector<HTMLElement>('[data-stash-error]')!
    expect(err).not.toBeNull()
    expect(err.textContent).toBe(conflictError)
    expect(err.textContent).toContain('冲突')
    expect(err.textContent).toContain('Stash 条目已保留')
    expect(err.textContent).toContain('手动处理')
    // 条目保留（仍是 2 条，stash@{0} 还在）
    expect(container.querySelectorAll('[data-stash-card]')).toHaveLength(2)
    expect(container.querySelector('[data-stash-card="stash@{0}"]')).not.toBeNull()
    // 不自动丢弃：除 stashPop 外没有任何写请求（尤其没有 stashDrop / stashApply / stashPush）
    const writes = chrome.calls.filter(c => ['gitCore/stashPush', 'gitCore/stashApply', 'gitCore/stashPop', 'gitCore/stashDrop'].includes(c.method))
    expect(writes.map(w => w.method)).toEqual(['gitCore/stashPop'])
    // 视图仍留在 Stash 屏（没被错误弹窗吞掉）
    expect(container.querySelector('[data-stash-view]')).not.toBeNull()
  })
})

describe('5 · 删除（stashDrop）：必须二次确认', () => {
  it('★ 点删除 ⇒ 弹 ConfirmDialog（danger · 不可恢复）；**取消不发任何请求**', async () => {
    await mount()
    await openSourceControl()
    await openStash()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-stash-card="stash@{0}"] [data-stash-action="drop"]')!.click()
      await new Promise(r => setTimeout(r, 30))
    })
    const dialog = container.querySelector<HTMLElement>('[data-mock-confirm]')!
    expect(dialog).not.toBeNull()
    expect(dialog.getAttribute('data-tone')).toBe('danger')
    expect(dialog.querySelector('[data-confirm-title]')!.textContent).toContain('stash@{0}')
    expect(dialog.querySelector('[data-confirm-message]')!.textContent).toContain('永久删除')
    expect(dialog.querySelector('[data-confirm-message]')!.textContent).toContain('无法恢复')
    expect(dialog.querySelector('[data-confirm-warning]')!.textContent).toContain('不可恢复')
    expect(dialog.querySelector('[data-confirm-ok]')!.textContent).toBe('删除 Stash')
    // 取消：不发请求、条目仍在
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>('[data-confirm-cancel]')!.click()
      await new Promise(r => setTimeout(r, 60))
    })
    expect(chrome.calls.filter(c => c.method === 'gitCore/stashDrop')).toEqual([])
    expect(container.querySelector('[data-mock-confirm]')).toBeNull()
    expect(container.querySelectorAll('[data-stash-card]')).toHaveLength(2)
  })

  it('★ 确认删除 ⇒ 发 `gitCore/stashDrop { path, ref }`；成功后条目从列表消失', async () => {
    await mount()
    await openSourceControl()
    await openStash()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-stash-card="stash@{0}"] [data-stash-action="drop"]')!.click()
      await new Promise(r => setTimeout(r, 30))
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-confirm-ok]')!.click()
      await new Promise(r => setTimeout(r, 140))
    })
    const dropCall = chrome.calls.find(c => c.method === 'gitCore/stashDrop')
    expect(dropCall).toBeTruthy()
    expect(dropCall!.args).toEqual({ path: '/proj', ref: 'stash@{0}' })
    expect(container.querySelectorAll('[data-stash-card]')).toHaveLength(1)
    expect(container.querySelector('[data-stash-message="stash@{0}"]')!.textContent).toBe('wip: 调试 sourcemap 路径')
    expect(container.querySelector('[data-stash-count]')!.textContent).toBe('1 条 stash')
    expect(container.querySelector('[data-mock-confirm]')).toBeNull()
  })
})

describe('6 · 纯函数（数据层）', () => {
  it('stashMetaText / stashCountText / stashFileStatText / stashToolbarInfo', () => {
    const entry = baseStashes()[0]!
    expect(stashMetaText(entry as never)).toBe('main · stash@{0} · 2 个改动 · 10 分钟前')
    expect(stashMetaText({ ...entry, branch: '', relativeDate: '' } as never)).toBe('未知分支 · stash@{0} · 2 个改动')
    expect(stashCountText(2)).toBe('2 条 stash')
    expect(stashCountText(0)).toBe('0 条 stash')
    expect(stashFileStatText({ path: 'a.ts', added: 14, deleted: 3, binary: false })).toBe('+14 −3')
    expect(stashFileStatText({ path: 'logo.png', added: 0, deleted: 0, binary: true })).toBe('二进制')
    expect(stashToolbarInfo(2)).toBe('工作区有 2 个未暂存改动')
    expect(typeof StashView).toBe('function')
    expect(STASH_DISABLED_TITLES.pop).toContain('应用后该条目会从列表移除')
    expect(STASH_DISABLED_TITLES.drop).toContain('不可恢复')
  })
})

describe('7 · 源码守卫（CSS 全 r0 / 写门禁表 / 既有守卫不破 / 无危险参数）', () => {
  it('`.stash*` CSS 全部 border-radius: 0；关键尺寸/字号对照稿面；visual-tokens 仍只有 2 处 999px', () => {
    const css = editorCss.replace(/\/\*[\s\S]*?\*\//g, '')
    const nonZero = [...css.matchAll(/border-radius\s*:\s*([^;]+);/g)].map(m => m[1].replace('!important', '').trim()).filter(v => v !== '0' && v !== '0px')
    expect(nonZero).toEqual(['999px', '999px'])
    const blockOf = (name: string): string => editorCss.match(new RegExp(`\\.${name}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
    // 头 h36 / 头按钮 26×26 / 标题 12.5/600 / chip h22 gap5 pad[0,8]
    expect(blockOf('stashHead')).toMatch(/height:\s*36px/)
    expect(blockOf('stashHead')).toMatch(/padding:\s*0 12px/)
    expect(blockOf('stashHeadBtn')).toMatch(/width:\s*26px/)
    expect(blockOf('stashHeadBtn')).toMatch(/height:\s*26px/)
    expect(blockOf('stashTitle')).toMatch(/font-size:\s*calc\(12\.5px/)
    expect(blockOf('stashTitle')).toMatch(/font-weight:\s*600/)
    expect(blockOf('stashChip')).toMatch(/height:\s*22px/)
    expect(blockOf('stashChip')).toMatch(/gap:\s*5px/)
    expect(blockOf('stashChip')).toMatch(/padding:\s*0 8px/)
    // toolbar h46 gap10 pad[8,12] / 新建钮 h28 / 卡片 pad12 gap8 / 文件条 bg-deep pad[6,8]
    expect(blockOf('stashToolbar')).toMatch(/height:\s*46px/)
    expect(blockOf('stashToolbar')).toMatch(/gap:\s*10px/)
    expect(blockOf('stashToolbar')).toMatch(/padding:\s*8px 12px/)
    expect(blockOf('stashNewBtn')).toMatch(/height:\s*28px/)
    expect(blockOf('stashNewBtn')).toMatch(/font-size:\s*calc\(11\.5px/)
    expect(blockOf('stashNewBtn')).toMatch(/font-weight:\s*600/)
    expect(blockOf('stashCard')).toMatch(/gap:\s*8px/)
    expect(blockOf('stashCard')).toMatch(/padding:\s*12px/)
    expect(blockOf('stashCardTitle')).toMatch(/font-size:\s*calc\(12\.5px/)
    expect(blockOf('stashCardMeta')).toMatch(/font-size:\s*calc\(11px/)
    expect(blockOf('stashPopBtn')).toMatch(/height:\s*26px/)
    expect(blockOf('stashPopBtn')).toMatch(/padding:\s*0 9px/)
    expect(blockOf('stashApplyBtn')).toMatch(/height:\s*26px/)
    expect(blockOf('stashDangerBtn')).toMatch(/color:\s*var\(--dsw-alias-state-error-primary\)/)
    expect(blockOf('stashFiles')).toMatch(/background:\s*var\(--corum-bg-deep\)/)
    expect(blockOf('stashFiles')).toMatch(/padding:\s*6px 8px/)
    expect(blockOf('stashFileName')).toMatch(/font-size:\s*calc\(10\.5px/)
    expect(blockOf('stashFileStat')).toMatch(/font-size:\s*calc\(10\.5px/)
    expect(blockOf('stashHint')).toMatch(/font-size:\s*calc\(11px/)
    // 826 全宽独占覆盖层口径
    expect(blockOf('stashView')).toMatch(/position:\s*absolute/)
    expect(blockOf('stashView')).toMatch(/inset:\s*0/)
    expect(editorCss).toMatch(/\.mainRowScmOpen\s*>\s*\.stashView\s*\{[^}]*visibility:\s*visible/)
    expect(editorCss).toMatch(/\.mainRowStashOpen\s*>\s*\.scmView\s*\{[^}]*display:\s*none/)
  })

  it('写门禁表包含四个 Stash 写方法、**不含**只读的 `stashList`', () => {
    const line = gateTs.match(/gitCore:\s*\[([^\]]*)\]/)?.[1] ?? ''
    for (const name of ['stashPush', 'stashApply', 'stashPop', 'stashDrop']) {
      expect(line, `写门禁表必须含 ${name}`).toContain(`'${name}'`)
    }
    expect(line).not.toContain("'stashList'")
    expect(gateTs).not.toContain('stashList')
    // 既有写方法仍在表内
    expect(line).toContain("'stageFiles'")
    expect(line).toContain("'switchBranchSafe'")
  })

  it('路由条件挂在 S16 之后（既有 S14 / S15 / S16 / S18 守卫断言不破）；组件源码守卫；前端 RPC 封装', () => {
    // 既有守卫（逐条保持原样）
    expect(editorTsx).toMatch(/scmOpen && lineStage !== null && \(\s*<LineStageView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && \(\s*<SourceControlView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && branchOpen && \(\s*<BranchView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && graphOpen && \(\s*<GraphView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && graphOpen && commitDiffHash !== null && \(\s*<CommitDiffView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && blameFile !== null && \(\s*<BlameView/)
    expect(editorTsx).toMatch(/onOpenBranches: \(\): void => \{ setBranchSwitchError\(null\); setBranchOpen\(true\) \}/)
    // 新增：S15 路由条件 + 隐藏 S8 的 class + 只读/写调用
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && stashOpen && \(\s*<StashView/)
    expect(editorTsx).toMatch(/css\.mainRowStashOpen/)
    expect(editorTsx).toMatch(/fetchStashList/)
    expect(editorTsx).toMatch(/pushGitStash/)
    expect(editorTsx).toMatch(/dropGitStash/)
    // SourceControlView：「更多」菜单接上 onOpenStash
    const scmTsx = readFileSync(join(process.cwd(), 'src/client/editor/SourceControlView.tsx'), 'utf8')
    const scmCode = scmTsx.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(scmCode).toContain('onOpenStash')
    expect(scmCode).toContain('data-scm-more-action="stash"')
    // StashView：不直接发 RPC（数据与写回调全部注入）
    const stashViewCode = stashViewTsx.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(stashViewCode).not.toMatch(/fetch\(/)
    expect(stashViewCode).not.toMatch(/gitCore\//)
    // stash.ts 纯数据层不发请求
    const stashCode = stashTs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(stashCode).not.toMatch(/fetch\(/)
    expect(stashCode).not.toMatch(/gitCore\//)
    // 前端 RPC 封装：五个 endpoint + 参数形态
    expect(gitStatusTs).toContain("'stashList'")
    expect(gitStatusTs).toContain("'stashPush'")
    expect(gitStatusTs).toContain("'stashApply'")
    expect(gitStatusTs).toContain("'stashPop'")
    expect(gitStatusTs).toContain("'stashDrop'")
    expect(gitStatusTs).toMatch(/pushGitStash[\s\S]*?path: projectRoot, message/)
    expect(gitStatusTs).toMatch(/popGitStash[\s\S]*?path: projectRoot, ref/)
    expect(gitStatusTs).toMatch(/dropGitStash[\s\S]*?path: projectRoot, ref/)
  })

  it('源码守卫：Stash 相关前后端代码里没有 `clear` / `force` 之类的危险参数（剥注释后再判）', () => {
    const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    const backend = readFileSync(join(process.cwd(), '../plugins/agent/corum-git-core/src/index.ts'), 'utf8')
    const stashStart = backend.indexOf("@Remote('stashList')")
    const stashEnd = backend.indexOf('// ── 分支管理（S13', stashStart)
    const backendStash = strip(backend.slice(stashStart, stashEnd))
    const frontendStash = [
      strip(stashViewTsx),
      strip(stashTs),
      strip(gitStatusTs.slice(gitStatusTs.indexOf('// ── Stash（S15'))),
    ].join('\n')
    for (const [label, code] of [['host', backendStash], ['renderer', frontendStash]] as const) {
      expect(code, `${label}: 不得出现 stash clear`).not.toMatch(/'stash',\s*'clear'/)
      expect(code, `${label}: 不得出现 clear 词`).not.toMatch(/\bclear\b/)
      expect(code, `${label}: 不得出现 --force`).not.toMatch(/--force/)
      expect(code, `${label}: 不得出现 -f 参数`).not.toMatch(/'\-f'/)
      expect(code, `${label}: 不得出现 -u/-a 参数`).not.toMatch(/'\-[ua]'/)
    }
    // 源码守卫：后端 stash push 只有两种形态（不含未跟踪）
    expect(backendStash).toMatch(/\['stash',\s*'push'\]/)
    // 视图源码里不得出现自动 checkout / reset 丢弃冲突现场的调用
    expect(frontendStash).not.toMatch(/'checkout'|'reset'|'restore'|'clean'/)
  })

  it('渲染与交互过程零 console 错误', async () => {
    const errors: unknown[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args) })
    await mount()
    await openSourceControl()
    await openStash()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-stash-card="stash@{0}"] [data-stash-action="drop"]')!.click()
      await new Promise(r => setTimeout(r, 30))
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-confirm-cancel]')!.click()
      await new Promise(r => setTimeout(r, 30))
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-stash-back]')!.click()
      await new Promise(r => setTimeout(r, 40))
    })
    expect(errors, `console.error 应保持为空：${JSON.stringify(errors.slice(0, 3))}`).toEqual([])
    spy.mockRestore()
  })
})
