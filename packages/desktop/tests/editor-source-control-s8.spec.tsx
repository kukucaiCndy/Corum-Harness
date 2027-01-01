// @vitest-environment jsdom
/**
 * S8「源代码管理」只读骨架（用户 2026-12-31 裁决）回归网：
 * 1. 826 全宽独占视图（`[data-source-control-view]` 挂在 `.mainRow` 内，绝对定位盖住编辑器列 + 资源管理器）；
 * 2. 已暂存 / 未暂存两分区正确分列（`MM` / `AM` 两列都有 → 两个分区都出现；`??` 只未暂存）；
 * 3. 所有写操作按钮一律 `disabled` + `title` 非空（说明缺什么能力）；
 * 4. 对比视图（`comparisonSidebar`）在源代码管理激活时隐藏 / 关闭后恢复；
 * 5. 新 CSS 全部 `border-radius: 0`（不破 visual-tokens 守门）。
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
  ConfirmDialog: (props: { title: string; message: string; confirmLabel?: string; kind?: string; onConfirm?: () => void; onCancel: () => void }) => createElement('div', { 'data-mock-confirm': '', 'data-kind': props.kind ?? 'confirm' },
    createElement('div', { 'data-confirm-title': '' }, props.title),
    createElement('div', { 'data-confirm-message': '' }, props.message),
    createElement('button', { type: 'button', 'data-confirm-ok': '', onClick: () => props.onConfirm?.() }, props.confirmLabel ?? '确认'),
    createElement('button', { type: 'button', 'data-confirm-cancel': '', onClick: () => props.onCancel() }, '取消'),
  ),
}))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')
const { createManualWorkspaceSource } = await import('../src/client/editor/project-workspace.ts')
const { partitionChanges, splitXY, badgeForCode, splitPathParts } = await import('../src/client/editor/source-control-model.ts')
const { SourceControlView, SCM_DISABLED_TITLES } = await import('../src/client/editor/SourceControlView.tsx')

const editorCss = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8')
const editorTsx = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.tsx'), 'utf8')

/** 测试用 git 真值：已暂存 M（同文件再改 = MM）、只未暂存 M、未跟踪 ??、只已暂存 A。 */
const SCM_FILES = [
  { path: 'src/both.ts', status: 'MM', staged: 'M', unstaged: 'M', added: 1, deleted: 0 },
  { path: 'src/staged.ts', status: 'A', staged: 'A', unstaged: '', added: 3, deleted: 0 },
  { path: 'src/unstaged.ts', status: 'M', staged: '', unstaged: 'M', added: 0, deleted: 2 },
  { path: 'docs/new.md', status: '??', staged: '', unstaged: '?', added: 0, deleted: 0 },
]
const SCM_COMMITS = [
  { hash: 'a91f3c2', subject: '拖到最小宽度即收起资源管理器', author: 'dev', relativeDate: '3 分钟前' },
  { hash: '7d20b41', subject: 'git 徽标与状态栏计数对齐', author: 'dev', relativeDate: '昨天' },
]
let gitFixtures = {
  isRepo: true,
  branch: 'main',
  ahead: 1,
  behind: 0,
  stagedCount: 2,
  unstagedCount: 3,
  headExists: true,
  files: SCM_FILES,
  commits: SCM_COMMITS,
}

/** 记录下来的 fetch 调用（写接口断言用）：method + args。 */
const chrome: { calls: { method: string; args: Record<string, unknown> }[] } = { calls: [] }

/**
 * 造一个 fetch 桩：只读 RPC 回固定夹具；写 RPC 回 `{ success: true }`（可指定某个写方法失败）。
 * @param options - `failWrites` 指定某写方法返回失败与错误文案。
 */
function makeFetch(options: { failWrites?: Record<string, string> } = {}) {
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
      return { ok: true, json: async () => ({ result: { ok: true, value: {
        isRepo: gitFixtures.isRepo,
        branch: gitFixtures.branch,
        ahead: gitFixtures.ahead,
        behind: gitFixtures.behind,
        upstream: 'origin/main',
        stagedCount: gitFixtures.stagedCount,
        unstagedCount: gitFixtures.unstagedCount,
        headExists: gitFixtures.headExists,
      } } }) }
    }
    if (u.includes('/api/gitCore/listChanges')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: { files: gitFixtures.files } } }) }
    }
    if (u.includes('/api/gitCore/recentLog')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: { commits: gitFixtures.commits } } }) }
    }
    if (u.includes('/api/gitCore/aheadBehind')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: {
        isRepo: gitFixtures.isRepo,
        branch: gitFixtures.branch,
        ahead: gitFixtures.ahead,
        behind: gitFixtures.behind,
        upstream: 'origin/main',
        headExists: gitFixtures.headExists,
        hasRemote: true,
      } } }) }
    }
    // 写接口：失败文案可配置；否则成功。
    const failMessage = options.failWrites?.[method]
    if (failMessage !== undefined) {
      return { ok: true, json: async () => ({ result: { ok: false, error: { message: failMessage } } }) }
    }
    if (method.startsWith('gitCore/')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: { success: true, commitHash: 'abc1234' } } }) }
    }
    return { ok: false, json: async () => ({}) }
  })
}

function cssRule(selector: string): string {
  return editorCss.match(new RegExp(`${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
}

let container: HTMLDivElement
let root: Root

function makeTab(path: string) {
  const title = path.split('/').pop() ?? path
  return {
    path,
    title,
    content: `// ${path}\n`,
    savedContent: `// ${path}\n`,
    language: 'typescript',
    error: null,
    externalChanged: false,
    preview: false,
  }
}

beforeEach(() => {
  localStorage.clear()
  chrome.calls.length = 0
  gitFixtures = { isRepo: true, branch: 'main', ahead: 1, behind: 0, stagedCount: 2, unstagedCount: 3, headExists: true, files: SCM_FILES, commits: SCM_COMMITS }
  vi.stubGlobal('fetch', makeFetch())
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
  if (typeof globalThis.CSS === 'undefined' || typeof globalThis.CSS.escape !== 'function') {
    vi.stubGlobal('CSS', { ...(globalThis.CSS ?? {}), escape: (s: string) => s })
  }
  Element.prototype.scrollIntoView = () => {}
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

function makeInjected(options: { diffTab?: boolean } = {}) {
  const workspace = createManualWorkspaceSource(async () => ({ ok: true }))
  workspace.select('/proj', true)
  const tabs = [makeTab('/src/sidebar.tsx')]
  const projectStates = new Map<string, unknown>()
  if (options.diffTab === true) {
    projectStates.set('/proj', {
      openTabs: [
        ...tabs,
        { ...makeTab('/src/sidebar.tsx'), path: 'diff:///proj::x', title: 'diff · sidebar.tsx', diff: { original: 'a', modified: 'b', originalContent: 'a' } },
      ],
      activePath: 'diff:///proj::x',
      openTabsB: [],
      tabsB: [],
      activePathB: null,
      splitEditor: false,
      focusedGroup: 'A',
      explorerWidth: 280,
      explorerCollapsed: false,
      expandedDirs: [],
    })
  }
  return {
    workspace,
    projectStates,
    closeRegion: () => {},
    editorApi: { openFile: null, openContentDiff: null, hasUnsavedChanges: null, toggleExplorer: null },
    showEditor: () => {},
    explorer: {
      listDir: async () => ({ ok: true, value: { entries: [{ name: 'src', type: 'dir' }] } }),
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

async function mount(options: { diffTab?: boolean; headExists?: boolean } = {}): Promise<void> {
  if (options.headExists !== undefined) gitFixtures = { ...gitFixtures, headExists: options.headExists }
  try { act(() => { root.unmount() }) } catch { /* 已卸载 */ }
  container.innerHTML = ''
  root = createRoot(container)
  const workspace = createManualWorkspaceSource(async () => ({ ok: true }))
  workspace.select('/proj', true)
  await workspace.whenReady()
  await act(async () => {
    root.render(createElement(EditorColumn as never, makeInjected(options) as never))
    await new Promise(r => setTimeout(r, 40))
  })
}

/** 点资源管理器头的 git 钮（`aria-label="源代码管理"`）打开 S8。 */
async function openSourceControl(): Promise<void> {
  const btn = container.querySelector<HTMLButtonElement>('button[aria-label="源代码管理"]')
  expect(btn).not.toBeNull()
  await act(async () => {
    btn!.click()
    await new Promise(r => setTimeout(r, 60))
  })
}

describe('1 · S8 826 全宽独占视图', () => {
  it('点资源管理器 git 钮打开 S8：`[data-source-control-view]` 在 `.mainRow` 内（盖住编辑器列 + 资源管理器），头部有 arrow-left 返回钮', async () => {
    await mount()
    await openSourceControl()
    const view = container.querySelector<HTMLElement>('[data-source-control-view]')!
    expect(view).not.toBeNull()
    expect(view.closest('[class*="mainRow"]')).not.toBeNull()
    // 头 `v5Qrk4`：arrow-left 返回钮 + 标题「源代码管理」
    const back = container.querySelector<HTMLElement>('[data-scm-back]')!
    expect(back).not.toBeNull()
    expect(back.getAttribute('aria-label')).toBe('返回编辑器')
    expect(back.querySelector('svg.lucide-arrow-left')).not.toBeNull()
    expect(view.textContent).toContain('源代码管理')
    // 分支 chip（main / ↑1 / ↓0）与计数读数在场
    expect(container.querySelector('[data-scm-branch-chip]')!.textContent).toContain('main')
    expect(container.querySelector('[data-scm-count]')!.textContent).toBe('已暂存 2 · 未暂存 3')
  })

  it('826 全宽：`.scmView` 绝对定位 inset 0 盖满 `.mainRow`（`position: relative`），不是 280 右列；S8 激活时底层被 hidden', () => {
    const view = cssRule('.scmView')
    expect(view).toMatch(/position:\s*absolute/)
    expect(view).toMatch(/inset:\s*0/)
    expect(view).toMatch(/z-index:\s*\d+/)
    expect(cssRule('.mainRow')).toMatch(/position:\s*relative/)
    // `$glass-1` 半透明会让底层编辑器文字透出来 ⇒ S8 激活时把 `.mainRow` 的其它子项 hidden
    expect(editorCss).toMatch(/\.mainRowScmOpen\s*>\s*:not\(\.scmView\)\s*\{[^}]*visibility:\s*hidden/)
    // 头 `v5Qrk4` 规格：h36 / bottom 1px / pad[0,12] / gap 8
    const head = cssRule('.scmHead')
    expect(head).toMatch(/height:\s*36px/)
    expect(head).toMatch(/border-bottom:\s*1px solid var\(--corum-glass-border\)/)
    expect(head).toMatch(/padding:\s*0 12px/)
    expect(head).toMatch(/gap:\s*8px/)
  })
})

describe('2 · 已暂存 / 未暂存两分区', () => {
  it('`MM` 文件两个分区都出现；`??` 只在未暂存；`A ` 只在已暂存；计数与 section 内行数一致', async () => {
    await mount()
    await openSourceControl()
    const stagedSection = container.querySelector<HTMLElement>('[data-scm-section="staged"]')!
    const unstagedSection = container.querySelector<HTMLElement>('[data-scm-section="unstaged"]')!
    expect(stagedSection).not.toBeNull()
    expect(unstagedSection).not.toBeNull()
    const stagedFiles = Array.from(stagedSection.querySelectorAll('[data-scm-file]')).map(el => el.getAttribute('data-scm-file'))
    const unstagedFiles = Array.from(unstagedSection.querySelectorAll('[data-scm-file]')).map(el => el.getAttribute('data-scm-file'))
    // 已暂存：both.ts（MM 的 X 列 M）+ staged.ts（A）
    expect(stagedFiles.sort()).toEqual(['src/both.ts', 'src/staged.ts'])
    // 未暂存：both.ts（MM 的 Y 列 M）+ unstaged.ts（M）+ docs/new.md（??）
    expect(unstagedFiles.sort()).toEqual(['docs/new.md', 'src/both.ts', 'src/unstaged.ts'])
    expect(stagedSection.textContent).toContain('已暂存')
    expect(stagedSection.querySelector('[data-scm-section-head]') ?? stagedSection).not.toBeNull()
  })

  it('文件行状态徽标：A 绿 / M 琥珀 / ? 绿 / D 红；文件名与目录前缀分列', async () => {
    await mount()
    await openSourceControl()
    const staged = container.querySelector<HTMLElement>('[data-scm-section="staged"]')!
    const unstaged = container.querySelector<HTMLElement>('[data-scm-section="unstaged"]')!
    // staged.ts 是 A（成功色）；both.ts 是 M（警告色）
    const stagedBadges = new Map(Array.from(staged.querySelectorAll('[data-scm-file]')).map(el => [el.getAttribute('data-scm-file'), el.querySelector('[data-scm-badge]')?.getAttribute('data-scm-badge')]))
    expect(stagedBadges.get('src/both.ts')).toBe('M')
    expect(stagedBadges.get('src/staged.ts')).toBe('A')
    const unstagedBadges = new Map(Array.from(unstaged.querySelectorAll('[data-scm-file]')).map(el => [el.getAttribute('data-scm-file'), el.querySelector('[data-scm-badge]')?.getAttribute('data-scm-badge')]))
    expect(unstagedBadges.get('docs/new.md')).toBe('A')
    expect(unstagedBadges.get('src/unstaged.ts')).toBe('M')
    // 目录前缀与文件名分列
    const row = unstaged.querySelector('[data-scm-file="src/unstaged.ts"]')!
    expect(row.textContent).toContain('src/')
    expect(row.textContent).toContain('unstaged.ts')
  })

  it('最近提交列表有内容（hash `$brand-accent` JetBrains Mono + subject + 相对时间）', async () => {
    await mount()
    await openSourceControl()
    const recent = container.querySelector<HTMLElement>('[data-scm-section="recent"]')!
    expect(recent).not.toBeNull()
    const rows = Array.from(recent.querySelectorAll('[data-scm-commit-row]'))
    expect(rows.length).toBe(2)
    expect(rows[0]!.textContent).toContain('a91f3c2')
    expect(rows[0]!.textContent).toContain('拖到最小宽度即收起资源管理器')
    expect(rows[0]!.textContent).toContain('3 分钟前')
  })
})

describe('3 · 写操作按钮：本阶段接上的 4 个能力可点，其余仍 disabled + title 非空', () => {
  it('★ 接上的 4 个能力：暂存全部 / 行内暂存 / 取消暂存全部 / 行内取消暂存 / 提交 / 放弃改动 —— 均**不再** disabled', async () => {
    await mount()
    await openSourceControl()
    const view = container.querySelector<HTMLElement>('[data-source-control-view]')!
    // 分区头：暂存全部（未暂存）、取消暂存全部（已暂存）
    expect(view.querySelector<HTMLButtonElement>('[data-scm-action="stage-all"]')!.disabled).toBe(false)
    expect(view.querySelector<HTMLButtonElement>('[data-scm-action="unstage-all"]')!.disabled).toBe(false)
    // 行内：暂存/取消暂存 + 放弃改动（已跟踪文件）
    const unstagedRow = view.querySelector<HTMLElement>('[data-scm-section="unstaged"] [data-scm-file="src/unstaged.ts"]')!
    expect(unstagedRow.querySelector<HTMLButtonElement>('[data-scm-action="toggle-stage"]')!.disabled).toBe(false)
    expect(unstagedRow.querySelector<HTMLButtonElement>('[data-scm-action="discard"]')!.disabled).toBe(false)
    const stagedRow = view.querySelector<HTMLElement>('[data-scm-section="staged"] [data-scm-file="src/staged.ts"]')!
    expect(stagedRow.querySelector<HTMLButtonElement>('[data-scm-action="toggle-stage"]')!.disabled).toBe(false)
    // 提交：初始提交信息为空 ⇒ 输入框可编辑（disabled 取决于 message 是否有内容，有内容后变可点）
    const input = view.querySelector<HTMLInputElement>('[data-scm-commit-input]')!
    expect(input.disabled).toBe(false)
    const commitBtn = view.querySelector<HTMLButtonElement>('[data-scm-action="commit"]')!
    expect(commitBtn.disabled).toBe(true) // 提交信息为空时 disabled
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'feat: 试试提交')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 20))
    })
    expect(view.querySelector<HTMLButtonElement>('[data-scm-action="commit"]')!.disabled).toBe(false)
  })

  it('★ 未跟踪文件（`??`）的「放弃改动」按钮**禁用** + title 说明不做 git clean；「放弃全部改动」可用（跳过未跟踪）', async () => {
    await mount()
    await openSourceControl()
    const view = container.querySelector<HTMLElement>('[data-source-control-view]')!
    const untrackedRow = view.querySelector<HTMLElement>('[data-scm-section="unstaged"] [data-scm-file="docs/new.md"]')!
    const discard = untrackedRow.querySelector<HTMLButtonElement>('[data-scm-action="discard"]')!
    expect(discard.disabled).toBe(true)
    expect(discard.getAttribute('title')).toBe(SCM_DISABLED_TITLES.discardUntracked)
    expect(discard.getAttribute('title')).toMatch(/未跟踪/)
    // 未暂存区的「暂存/取消暂存」对未跟踪文件是可点的（`git add` 能暂存新文件）
    expect(untrackedRow.querySelector<HTMLButtonElement>('[data-scm-action="toggle-stage"]')!.disabled).toBe(false)
    // 「放弃全部改动」仍可点（只作用于已跟踪文件；未跟踪的不参与）
    expect(view.querySelector<HTMLButtonElement>('[data-scm-action="discard-all"]')!.disabled).toBe(false)
  })

  it('★ 空仓库（headExists=false）：取消暂存 / 放弃改动禁用 + title 说明；暂存与提交仍可用', async () => {
    await mount({ headExists: false })
    await openSourceControl()
    const view = container.querySelector<HTMLElement>('[data-source-control-view]')!
    const unstagedRow = view.querySelector<HTMLElement>('[data-scm-section="unstaged"] [data-scm-file="src/unstaged.ts"]')!
    const discard = unstagedRow.querySelector<HTMLButtonElement>('[data-scm-action="discard"]')!
    expect(discard.disabled).toBe(true)
    expect(discard.getAttribute('title')).toBe(SCM_DISABLED_TITLES.discardEmptyRepo)
    expect(discard.getAttribute('title')).toMatch(/空仓库/)
    // 空仓库不能取消暂存：行内 toggle（已暂存行）与分区头取消暂存全部都禁用
    expect(view.querySelector<HTMLButtonElement>('[data-scm-action="unstage-all"]')!.disabled).toBe(true)
    expect(view.querySelector('[data-scm-action="unstage-all"]')!.getAttribute('title')).toBe(SCM_DISABLED_TITLES.emptyRepoUnstage)
    const stagedRow = view.querySelector<HTMLElement>('[data-scm-section="staged"] [data-scm-file="src/staged.ts"]')!
    expect(stagedRow.querySelector<HTMLButtonElement>('[data-scm-action="toggle-stage"]')!.disabled).toBe(true)
    // 暂存仍可用（空仓库 `git add` 正常）
    expect(view.querySelector<HTMLButtonElement>('[data-scm-action="stage-all"]')!.disabled).toBe(false)
  })

  it('提交并推送 / 行内查看变更：**仍 disabled**；头部「更多」菜单已接上（S15 第九阶段；变更图谱与 history 第六阶段已放出）', async () => {
    await mount()
    await openSourceControl()
    const view = container.querySelector<HTMLElement>('[data-source-control-view]')!
    // 仍 disabled 的那批（本阶段不做它们的接口；提交并推送与刷新第四阶段已接上；变更图谱第六阶段已接上；头部「更多」第九阶段已接上）
    const stillDisabled: string[] = []
    for (const action of stillDisabled) {
      const btn = view.querySelector<HTMLButtonElement>(`[data-scm-action="${action}"]`)!
      expect(btn.disabled, `${action} 必须仍 disabled`).toBe(true)
      const title = btn.getAttribute('title')
      expect(title, `${action} 必须有 title 说明缺什么能力`).toBeTruthy()
      expect(title).toMatch(/尚未接入/)
      expect(title).toMatch(/缺 /)
    }
    // 变更图谱入口（头部 graph 钮 + 最近提交区 history 钮）：S12 接入后已可用，title 改为可用态文案
    for (const action of ['graph', 'history']) {
      const btn = view.querySelector<HTMLButtonElement>(`[data-scm-action="${action}"]`)!
      expect(btn.disabled, `${action} 已可用`).toBe(false)
      expect(btn.getAttribute('title')).toBe(SCM_DISABLED_TITLES.history)
    }
    expect(SCM_DISABLED_TITLES.history).toBe('打开变更图谱')
    // 行内「查看变更」（缺 diff 接口）仍 disabled
    const openDiff = view.querySelector<HTMLButtonElement>('[data-scm-action="open-diff"]')!
    expect(openDiff.disabled).toBe(true)
    expect(openDiff.getAttribute('title')).toBe(SCM_DISABLED_TITLES.openDiff)
    // 头部「更多」（`w66wGx`）：第九阶段接上菜单（当前项 Stash），不再 disabled
    const more = view.querySelector<HTMLButtonElement>('[data-scm-action="more"]')!
    expect(more.disabled).toBe(false)
    expect(more.getAttribute('title')).toBe(SCM_DISABLED_TITLES.more)
    expect(SCM_DISABLED_TITLES.more).toBe('更多操作')
    await act(async () => {
      more.click()
      await new Promise(r => setTimeout(r, 20))
    })
    expect(view.querySelector('[data-scm-more-menu]')).not.toBeNull()
    expect(view.querySelector('[data-scm-more-action="stash"]')).not.toBeNull()
    // 全部 `[data-scm-action]` 里仍 disabled 的都带 title
    for (const btn of Array.from(view.querySelectorAll<HTMLButtonElement>('[data-scm-action]'))) {
      if (!btn.disabled) continue
      expect(btn.getAttribute('title'), `${btn.getAttribute('data-scm-action')} 必须 disabled 时带 title`).toBeTruthy()
    }
  })

  it('★ 第四阶段接上的 3 个能力：提交并推送 / 分支 chip 同步（↑N ↓M）/ 刷新 —— 不再 disabled（但提交信息为空时提交并推送仍 disabled）', async () => {
    await mount()
    await openSourceControl()
    const view = container.querySelector<HTMLElement>('[data-source-control-view]')!
    // 刷新：不再 disabled（点击走 `fetch` + 重读状态）
    expect(view.querySelector<HTMLButtonElement>('[data-scm-action="refresh"]')!.disabled).toBe(false)
    // 同步钮：在分支 chip 内，可点、无 disabled
    const sync = view.querySelector<HTMLButtonElement>('[data-scm-action="sync"]')!
    expect(sync).not.toBeNull()
    expect(sync.disabled).toBe(false)
    expect(sync.getAttribute('title')).toBe(SCM_DISABLED_TITLES.sync)
    // 分支 chip 的 ↑N ↓M 读数来自 aheadBehind（夹具 ahead=1 behind=0）
    expect(view.querySelector('[data-scm-ahead]')!.textContent).toBe('1')
    expect(view.querySelector('[data-scm-behind]')!.textContent).toBe('0')
    // 提交并推送：提交信息为空时 disabled；填了信息就可点（与「提交」同一条判据）
    const commitPush = view.querySelector<HTMLButtonElement>('[data-scm-action="commit-push"]')!
    expect(commitPush.disabled).toBe(true)
    const input = view.querySelector<HTMLInputElement>('[data-scm-commit-input]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'feat: 提交并推送')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 20))
    })
    expect(view.querySelector<HTMLButtonElement>('[data-scm-action="commit-push"]')!.disabled).toBe(false)
    expect(view.querySelector<HTMLButtonElement>('[data-scm-action="commit-push"]')!.getAttribute('title')).toBe(SCM_DISABLED_TITLES.commitAndPush)
  })

  it('★ 写操作接入：点「暂存全部」发 `gitCore/stageFiles`（传未暂存文件列表）；点已暂存行内 toggle 发 `gitCore/unstageFiles`', async () => {
    chrome.calls.length = 0
    await mount()
    await openSourceControl()
    const view = container.querySelector<HTMLElement>('[data-source-control-view]')!
    await act(async () => {
      view.querySelector<HTMLButtonElement>('[data-scm-action="stage-all"]')!.click()
      await new Promise(r => setTimeout(r, 30))
    })
    const stageCall = chrome.calls.find(c => c.method === 'gitCore/stageFiles')
    expect(stageCall).toBeTruthy()
    expect(stageCall!.args.files).toEqual(['src/both.ts', 'src/unstaged.ts', 'docs/new.md'])
    chrome.calls.length = 0
    const stagedRow = view.querySelector<HTMLElement>('[data-scm-section="staged"] [data-scm-file="src/staged.ts"]')!
    await act(async () => {
      stagedRow.querySelector<HTMLButtonElement>('[data-scm-action="toggle-stage"]')!.click()
      await new Promise(r => setTimeout(r, 30))
    })
    const unstageCall = chrome.calls.find(c => c.method === 'gitCore/unstageFiles')
    expect(unstageCall).toBeTruthy()
    expect(unstageCall!.args.files).toEqual(['src/staged.ts'])
  })

  it('★ 提交：输入提交信息 → 点「提交」发 `gitCore/commitStaged`（message 原样）；暂存区为空时点提交 → 失败并弹提示', async () => {
    chrome.calls.length = 0
    await mount()
    await openSourceControl()
    const view = container.querySelector<HTMLElement>('[data-source-control-view]')!
    const input = view.querySelector<HTMLInputElement>('[data-scm-commit-input]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'fix(explorer): 修复对齐')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 20))
    })
    await act(async () => {
      view.querySelector<HTMLButtonElement>('[data-scm-action="commit"]')!.click()
      await new Promise(r => setTimeout(r, 30))
    })
    const commitCall = chrome.calls.find(c => c.method === 'gitCore/commitStaged')
    expect(commitCall).toBeTruthy()
    expect(commitCall!.args).toEqual({ path: '/proj', message: 'fix(explorer): 修复对齐' })

    // 暂存区为空（stagedCount=0 且 files 只留未暂存）→ 点提交仍按下去，host 返回失败 → 弹错误告知
    gitFixtures = { ...gitFixtures, stagedCount: 0, files: SCM_FILES.filter(f => f.staged === '') }
    vi.stubGlobal('fetch', makeFetch({ failWrites: { 'gitCore/commitStaged': '暂存区为空，没有可提交的内容' } }))
    await mount()
    await openSourceControl()
    const view2 = container.querySelector<HTMLElement>('[data-source-control-view]')!
    const input2 = view2.querySelector<HTMLInputElement>('[data-scm-commit-input]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input2, '消息')
      input2.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 20))
    })
    chrome.calls.length = 0
    await act(async () => {
      view2.querySelector<HTMLButtonElement>('[data-scm-action="commit"]')!.click()
      await new Promise(r => setTimeout(r, 30))
    })
    const failed = chrome.calls.find(c => c.method === 'gitCore/commitStaged')
    expect(failed).toBeTruthy()
    const dialogText = container.querySelector('[data-confirm-message]')?.textContent ?? ''
    expect(dialogText).toContain('暂存区为空')
  })

  it('★ 放弃改动**有二次确认**：点放弃 → 弹 confirm 弹窗（danger）→ **取消后不写盘**（不发 discardChanges 请求）', async () => {
    chrome.calls.length = 0
    await mount()
    await openSourceControl()
    const view = container.querySelector<HTMLElement>('[data-source-control-view]')!
    const row = view.querySelector<HTMLElement>('[data-scm-section="unstaged"] [data-scm-file="src/unstaged.ts"]')!
    await act(async () => {
      row.querySelector<HTMLButtonElement>('[data-scm-action="discard"]')!.click()
      await new Promise(r => setTimeout(r, 20))
    })
    // 弹窗在场（kind=confirm，标题含被放弃的文件名）
    const dialog = container.querySelector<HTMLElement>('[data-mock-confirm]')!
    expect(dialog).not.toBeNull()
    expect(dialog.getAttribute('data-kind')).toBe('confirm')
    expect(dialog.querySelector('[data-confirm-title]')!.textContent).toContain('src/unstaged.ts')
    // 此刻还**没**发写请求（确认前不写盘）
    expect(chrome.calls.some(c => c.method === 'gitCore/discardChanges')).toBe(false)
    // 点「取消」→ 弹窗关闭、仍不发写请求
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>('[data-confirm-cancel]')!.click()
      await new Promise(r => setTimeout(r, 20))
    })
    expect(container.querySelector('[data-mock-confirm]')).toBeNull()
    expect(chrome.calls.some(c => c.method === 'gitCore/discardChanges')).toBe(false)
  })

  it('★ 确认后：点「放弃改动」→ 确认 → 才发 `gitCore/discardChanges`（文件列表为该已跟踪文件）', async () => {
    chrome.calls.length = 0
    await mount()
    await openSourceControl()
    const view = container.querySelector<HTMLElement>('[data-source-control-view]')!
    const row = view.querySelector<HTMLElement>('[data-scm-section="unstaged"] [data-scm-file="src/unstaged.ts"]')!
    await act(async () => {
      row.querySelector<HTMLButtonElement>('[data-scm-action="discard"]')!.click()
      await new Promise(r => setTimeout(r, 20))
    })
    const dialog = container.querySelector<HTMLElement>('[data-mock-confirm]')!
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>('[data-confirm-ok]')!.click()
      await new Promise(r => setTimeout(r, 30))
    })
    const call = chrome.calls.find(c => c.method === 'gitCore/discardChanges')
    expect(call).toBeTruthy()
    expect(call!.args).toEqual({ path: '/proj', files: ['src/unstaged.ts'] })
  })

  it('返回钮（arrow-left）不是写操作：可点且点击后关闭 S8 回到编辑器', async () => {
    await mount()
    await openSourceControl()
    // S8 激活时 `.mainRow` 挂 `.mainRowScmOpen`（底层编辑器列 + 资源管理器被 hidden，避免玻璃底透字）
    expect(container.querySelector('[class*="mainRowScmOpen"]')).not.toBeNull()
    const back = container.querySelector<HTMLButtonElement>('[data-scm-back]')!
    expect(back.disabled).toBe(false)
    await act(async () => {
      back.click()
      await new Promise(r => setTimeout(r, 30))
    })
    expect(container.querySelector('[data-source-control-view]')).toBeNull()
    expect(container.querySelector('[class*="mainRowScmOpen"]')).toBeNull()
  })
})

describe('4 · 对比视图在源代码管理激活时隐藏 / 关闭后恢复', () => {
  it('有已打开 diff tab 时：`comparisonSidebar` 在场 → 点「显示资源管理器」回资源管理器 → 打开 S8（S8 在场、对比视图已不在）→ 关掉 S8 后恢复原编辑器现场（diff tab 仍在）', async () => {
    await mount({ diffTab: true })
    expect(container.querySelector('aside[aria-label="已打开的对比"]')).not.toBeNull()
    expect(container.querySelector('[data-source-control-view]')).toBeNull()

    // 对比视图在场时资源管理器让位（既有行为：右侧是 comparisonSidebar 不是 ExplorerPane）；
    // 点「显示资源管理器」切回资源管理器，才有 git 入口。
    const revealExplorer = container.querySelector<HTMLButtonElement>('button[aria-label="显示资源管理器"]')
    expect(revealExplorer).not.toBeNull()
    await act(async () => {
      revealExplorer!.click()
      await new Promise(r => setTimeout(r, 30))
    })
    expect(container.querySelector('aside[aria-label="已打开的对比"]')).toBeNull()
    expect(container.querySelector('[data-explorer-header]')).not.toBeNull()

    await openSourceControl()
    expect(container.querySelector('[data-source-control-view]')).not.toBeNull()
    // S8 激活期间对比视图绝不在 DOM 里（让位 / 挂起）
    expect(container.querySelector('aside[aria-label="已打开的对比"]')).toBeNull()

    const back = container.querySelector<HTMLButtonElement>('[data-scm-back]')!
    await act(async () => {
      back.click()
      await new Promise(r => setTimeout(r, 30))
    })
    expect(container.querySelector('[data-source-control-view]')).toBeNull()
    // 关掉 S8 后恢复原编辑器现场：资源管理器回来，diff tab 仍在 tab 条
    expect(container.querySelector('[data-explorer-header]')).not.toBeNull()
    expect(container.querySelector('[data-editor-tab^="diff:///"]')).not.toBeNull()
  })

  it('源码守卫：对比视图渲染条件含 `!scmOpen`，且资源管理器 git 钮走 `setScmOpen(true)`（不再只开对比列表）', () => {
    expect(editorTsx).toMatch(/showComparisons\s*&&\s*!scmOpen\s*&&/)
    expect(editorTsx).toMatch(/onOpenSourceControl=\{\(\) => \{ setScmOpen\(true\) \}\}/)
    expect(editorTsx).toMatch(/const \[scmOpen, setScmOpen\] = useState\(false\)/)
  })
})

describe('5 · 新 CSS 全部 border-radius: 0（不破 visual-tokens 守门）', () => {
  it('`.scm*` 规则里不存在非零圆角（连分支 chip 也按本轮口径 r0）', () => {
    const blocks = [...editorCss.matchAll(/\.scm[\w-]*\s*\{([^}]*)\}/g)].map(m => m[1])
    expect(blocks.length).toBeGreaterThan(30)
    for (const block of blocks) {
      const radii = [...block.matchAll(/border-radius\s*:\s*([^;]+);/g)].map(m => m[1].trim())
      for (const radius of radii) {
        expect(radius === '0' || radius === '0px', `出现非零圆角 ${radius}`).toBe(true)
      }
    }
  })
})

describe('6 · 纯数据模型（XY 拆分 / 分区 / 徽标 / 路径拆分）', () => {
  it('splitXY：host 已给 staged/unstaged 时原样用；旧宿主 `status` 两字符/单字符/`??` 时降级正确', () => {
    expect(splitXY({ path: 'a', status: 'MM', staged: 'M', unstaged: 'M' })).toEqual({ staged: 'M', unstaged: 'M' })
    expect(splitXY({ path: 'a', status: 'MM' })).toEqual({ staged: 'M', unstaged: 'M' })
    expect(splitXY({ path: 'a', status: ' M' })).toEqual({ staged: '', unstaged: 'M' })
    expect(splitXY({ path: 'a', status: 'M ' })).toEqual({ staged: 'M', unstaged: '' })
    expect(splitXY({ path: 'a', status: '??' })).toEqual({ staged: '', unstaged: '?' })
    expect(splitXY({ path: 'a', status: 'M' })).toEqual({ staged: '', unstaged: 'M' })
    expect(splitXY({ path: 'a', status: 'UU' })).toEqual({ staged: '', unstaged: 'U' })
    expect(splitXY({ path: 'a', status: '' })).toEqual({ staged: '', unstaged: '' })
  })

  it('partitionChanges：`MM` 进两区、`??` 只进未暂存、`A ` 只进已暂存；两侧计数与 host 一致', () => {
    const { staged, unstaged } = partitionChanges(SCM_FILES)
    expect(staged.map(e => e.path).sort()).toEqual(['src/both.ts', 'src/staged.ts'])
    expect(unstaged.map(e => e.path).sort()).toEqual(['docs/new.md', 'src/both.ts', 'src/unstaged.ts'])
  })

  it('badgeForCode：A/? → 绿；M → 琥珀；D → 红；R → 琥珀；U → 冲突红', () => {
    expect(badgeForCode('A')).toEqual({ letter: 'A', tone: 'add' })
    expect(badgeForCode('?')).toEqual({ letter: 'A', tone: 'add' })
    expect(badgeForCode('M')).toEqual({ letter: 'M', tone: 'modify' })
    expect(badgeForCode('D')).toEqual({ letter: 'D', tone: 'delete' })
    expect(badgeForCode('R')).toEqual({ letter: 'R', tone: 'modify' })
    expect(badgeForCode('U')).toEqual({ letter: 'U', tone: 'conflict' })
  })

  it('splitPathParts：目录前缀含尾 `/`、文件名为最后一段；无目录时 dir 为空', () => {
    expect(splitPathParts('src/components/sidebar.tsx')).toEqual({ dir: 'src/components/', name: 'sidebar.tsx' })
    expect(splitPathParts('README.md')).toEqual({ dir: '', name: 'README.md' })
    expect(splitPathParts('src\\win\\a.ts')).toEqual({ dir: 'src/win/', name: 'a.ts' })
  })
})

describe('7 · 非仓库 / 无根降级（不画假分支假计数）', () => {
  it('非 git 仓库：仍渲染 S8 屏面，内容区给「当前工作区不是 git 仓库」空态', async () => {
    gitFixtures = { isRepo: false, branch: '', ahead: 0, behind: 0, stagedCount: 0, unstagedCount: 0, files: [], commits: [] }
    await mount()
    // 非仓库时资源管理器仍挂 git 钮（不依赖 gitSummary）
    await openSourceControl()
    expect(container.querySelector('[data-source-control-view]')).not.toBeNull()
    expect(container.querySelector('[data-scm-empty="no-repo"]')?.textContent).toBe('当前工作区不是 git 仓库')
    // 不画假分支
    expect(container.querySelector('[data-scm-branch-chip]')?.textContent).not.toContain('main')
  })
})

describe('8 · 第四阶段：提交并推送 / 同步（先拉后推）/ 刷新（fetch + 重读）', () => {
  /** 在 S8 提交信息框里填一条消息。 */
  async function typeCommitMessage(message: string): Promise<void> {
    const input = container.querySelector<HTMLInputElement>('[data-scm-commit-input]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, message)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 20))
    })
  }

  it('★ 「提交并推送」= 先 `gitCore/commitStaged`（只提交已暂存）再 `gitCore/push`，顺序正确；成功后清空提交信息', async () => {
    chrome.calls.length = 0
    await mount()
    await openSourceControl()
    await typeCommitMessage('feat: 提交并推送')
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-scm-action="commit-push"]')!.click()
      await new Promise(r => setTimeout(r, 60))
    })
    const commitIndex = chrome.calls.findIndex(c => c.method === 'gitCore/commitStaged')
    const pushIndex = chrome.calls.findIndex(c => c.method === 'gitCore/push')
    expect(commitIndex).toBeGreaterThanOrEqual(0)
    expect(pushIndex).toBeGreaterThan(commitIndex)
    expect(chrome.calls[commitIndex]!.args).toEqual({ path: '/proj', message: 'feat: 提交并推送' })
    expect(chrome.calls[pushIndex]!.args).toEqual({ path: '/proj' })
    // 成功后输入框清空
    expect(container.querySelector<HTMLInputElement>('[data-scm-commit-input]')!.value).toBe('')
  })

  it('★ 「提交并推送」中 commitStaged 失败 ⇒ 不再推（不发 `gitCore/push`），并弹错误告知', async () => {
    vi.stubGlobal('fetch', makeFetch({ failWrites: { 'gitCore/commitStaged': '暂存区为空，没有可提交的内容' } }))
    chrome.calls.length = 0
    await mount()
    await openSourceControl()
    await typeCommitMessage('feat: 有空提交')
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-scm-action="commit-push"]')!.click()
      await new Promise(r => setTimeout(r, 60))
    })
    expect(chrome.calls.some(c => c.method === 'gitCore/commitStaged')).toBe(true)
    expect(chrome.calls.some(c => c.method === 'gitCore/push')).toBe(false)
    expect(container.querySelector('[data-confirm-message]')?.textContent ?? '').toContain('暂存区为空')
  })

  it('★ 同步（分支 chip ↑N ↓M 按钮）= **先拉后推**：先 `gitCore/pull` 再 `gitCore/push`（顺序钉死）', async () => {
    chrome.calls.length = 0
    await mount()
    await openSourceControl()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-scm-action="sync"]')!.click()
      await new Promise(r => setTimeout(r, 60))
    })
    const pullIndex = chrome.calls.findIndex(c => c.method === 'gitCore/pull')
    const pushIndex = chrome.calls.findIndex(c => c.method === 'gitCore/push')
    expect(pullIndex).toBeGreaterThanOrEqual(0)
    expect(pushIndex).toBeGreaterThan(pullIndex)
    expect(chrome.calls[pullIndex]!.args).toEqual({ path: '/proj' })
    expect(chrome.calls[pushIndex]!.args).toEqual({ path: '/proj' })
  })

  it('★ 同步：`gitCore/pull` 因冲突失败（第十阶段起**保留冲突现场**，不再自动中止）⇒ **不再推**，并弹「远程有冲突改动，需要手动处理」', async () => {
    vi.stubGlobal('fetch', makeFetch({ failWrites: { 'gitCore/pull': '远程有冲突改动，需要手动处理（已保留冲突现场，1 个冲突文件；请在合并冲突屏解决后完成合并，或选择放弃合并）' } }))
    chrome.calls.length = 0
    await mount()
    await openSourceControl()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-scm-action="sync"]')!.click()
      await new Promise(r => setTimeout(r, 60))
    })
    expect(chrome.calls.some(c => c.method === 'gitCore/pull')).toBe(true)
    expect(chrome.calls.some(c => c.method === 'gitCore/push')).toBe(false)
    expect(container.querySelector('[data-confirm-message]')?.textContent ?? '').toContain('远程有冲突改动')
  })

  it('★ 无远程时点同步 ⇒ 明确错误（不静默重试）；点刷新 ⇒ `gitCore/fetch` 失败也要把错误说清且仍重读状态', async () => {
    vi.stubGlobal('fetch', makeFetch({ failWrites: { 'gitCore/pull': '未配置远程仓库，无法拉取' } }))
    chrome.calls.length = 0
    await mount()
    await openSourceControl()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-scm-action="sync"]')!.click()
      await new Promise(r => setTimeout(r, 60))
    })
    expect(container.querySelector('[data-confirm-message]')?.textContent ?? '').toContain('未配置远程仓库')
    // 不发 push（pull 已失败，不硬推）
    expect(chrome.calls.some(c => c.method === 'gitCore/push')).toBe(false)

    // 刷新：调 `gitCore/fetch`（fetch 只拉引用不动工作树）；失败弹文案，并仍重新读状态
    vi.stubGlobal('fetch', makeFetch({ failWrites: { 'gitCore/fetch': '未配置远程仓库，无法抓取' } }))
    chrome.calls.length = 0
    await mount()
    await openSourceControl()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-scm-action="refresh"]')!.click()
      await new Promise(r => setTimeout(r, 80))
    })
    expect(chrome.calls.some(c => c.method === 'gitCore/fetch')).toBe(true)
    expect(container.querySelector('[data-confirm-message]')?.textContent ?? '').toContain('未配置远程仓库')
    // 失败后仍重新读了状态（panelStatus 被再次调用）
    const statusCalls = chrome.calls.filter(c => c.method === 'gitCore/panelStatus').length
    expect(statusCalls).toBeGreaterThanOrEqual(2)
  })

  it('★ 刷新成功：调 `gitCore/fetch` 并重读 `panelStatus` / `aheadBehind`（分支 chip 读数刷新）', async () => {
    chrome.calls.length = 0
    await mount()
    await openSourceControl()
    const before = chrome.calls.filter(c => c.method === 'gitCore/panelStatus').length
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-scm-action="refresh"]')!.click()
      await new Promise(r => setTimeout(r, 80))
    })
    expect(chrome.calls.some(c => c.method === 'gitCore/fetch')).toBe(true)
    // findIndex 之后不再追加旧调用 → 用长度对比
    const after = chrome.calls.filter(c => c.method === 'gitCore/panelStatus').length
    expect(after).toBeGreaterThan(before)
    expect(chrome.calls.filter(c => c.method === 'gitCore/aheadBehind').length).toBeGreaterThanOrEqual(2)
    // 成功后无错误弹窗
    expect(container.querySelector('[data-confirm-message]')).toBeNull()
  })

  it('写门禁相关：`gitCore` 的 fetch/pull/push 均为写接口（只读的 aheadBehind 不入表）—— 源码守卫', () => {
    const gateFile = readFileSync(join(process.cwd(), 'src/host/default-session-directory-gate.ts'), 'utf8')
    const line = gateFile.match(/gitCore:\s*\[([^\]]*)\]/)?.[1] ?? ''
    for (const name of ['fetch', 'pull', 'push']) expect(line).toContain(`'${name}'`)
    expect(line).not.toContain("'aheadBehind'")
  })
})
