// @vitest-environment jsdom
/**
 * Git 线第八阶段「Blame（S16 `q0n0a` / `aL2YC`）」回归网：
 * 1. 入口：S8 源代码管理文件行的 Blame 钮（`data-scm-action="blame"`）⇒ `[data-blame-view]`
 *    （826 全宽独占覆盖层；S8 仍在 DOM 但被 `.mainRowBlameOpen` 隐藏）；
 * 2. 结构对照 `.pen`：head h36（返回源代码管理 / 标题 Blame / 文件 chip / 刷新 / 更多 disabled）、
 *    filebar h36（目录前缀 / 文件名 / meta `N 行 · M 个提交`）、
 *    按提交分组的块（commit-head h32 · 竖条 2×14 · hash 54 / author 78 / time 58 / msg）、
 *    行 h22（行号 18 右对齐 + code 11.5）、blame-hint；
 * 3. 未提交改动块：`isUncommitted` 行聚合为「未提交」块（hash 显示未提交、author 工作区、
 *    提交头禁用不可跳转）；
 * 4. 点某块提交头 ⇒ 打开**提交 Diff**（查看详情 / 打开 diff：该提交的详情 + 文件 diff），
 *    **不跳变更图谱**（S12 不出现）；提交 Diff 的返回钮回 Blame；
 * 5. 返回钮回源代码管理；刷新钮重发只读 `gitCore/fileBlame`；
 * 6. 视图层边界：空文件 / 二进制 / 文件不存在 各自给明确态（不画假行）；
 * 7. 纯函数 `groupBlameLines` / `blameMetaText`（连续同提交分组 / 同 hash 不相邻不合并 / 去重提交数）；
 * 8. 源码守卫：CSS 全 r0（visual-tokens 仍有 2 处 999px）；写门禁表不含只读的 `fileBlame`；
 *    既有 S14 / S15 / S18 守卫断言不破；BlameView 不直接发请求、不做任何写操作。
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
const { BlameView, BLAME_DISABLED_TITLES } = await import('../src/client/editor/BlameView.tsx')
const { groupBlameLines, blameMetaText } = await import('../src/client/editor/blame.ts')

const editorCss = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8')
const editorTsx = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.tsx'), 'utf8')
const blameViewTsx = readFileSync(join(process.cwd(), 'src/client/editor/BlameView.tsx'), 'utf8')
const blameTs = readFileSync(join(process.cwd(), 'src/client/editor/blame.ts'), 'utf8')
const gitStatusTs = readFileSync(join(process.cwd(), 'src/client/editor/git-status.ts'), 'utf8')
const gateTs = readFileSync(join(process.cwd(), 'src/host/default-session-directory-gate.ts'), 'utf8')

const H3 = 'aaaaaaa1'
const H2 = 'bbbbbbb2'
const H1 = 'ccccccc3'
const ZERO = '0'.repeat(40)

/** 图谱夹具（3 条：HEAD → feat: two → 根提交）。 */
const GRAPH_COMMITS = [
  {
    hash: H3, shortHash: 'aaaaaaa', parents: [H2],
    subject: 'docs(cloud): 包 README / .env.example 里的门禁判据来源改指共享包',
    author: 'kukucaiCndy', relativeDate: '1 分钟前',
    refs: { branches: ['main'], remoteBranches: ['origin/main'], tags: [], isHead: true },
  },
  {
    hash: H2, shortHash: 'bbbbbbb', parents: [H1],
    subject: 'feat: two', author: 'bob', relativeDate: '昨天',
    refs: { branches: [], remoteBranches: [], tags: [], isHead: false },
  },
  {
    hash: H1, shortHash: 'ccccccc', parents: [],
    subject: 'init', author: 'alice', relativeDate: '10-21',
    refs: { branches: [], remoteBranches: [], tags: [], isHead: false },
  },
]
const GRAPH_FIXTURE = { isRepo: true, headExists: true, commits: GRAPH_COMMITS }

/** 提交详情夹具（按 hash 给文件列表；与 host `commitDetail` 同形）。 */
const DETAIL_FIXTURES: Record<string, Record<string, unknown>> = {
  [H3]: { success: true, hash: H3, shortHash: 'aaaaaaa', parents: [H2], author: 'kukucaiCndy', date: '2026-12-03 20:08', subject: 'docs(cloud): 包 README / .env.example 里的门禁判据来源改指共享包', files: [{ status: 'M', path: 'src/both.ts' }] },
  [H2]: { success: true, hash: H2, shortHash: 'bbbbbbb', parents: [H1], author: 'bob', date: '2026-12-03 20:07', subject: 'feat: two', files: [{ status: 'M', path: 'src/both.ts' }] },
  [H1]: { success: true, hash: H1, shortHash: 'ccccccc', parents: [], author: 'alice', date: '2026-12-03 20:06', subject: 'init', files: [{ status: 'A', path: 'src/both.ts' }] },
}

/**
 * Blame 夹具：`src/both.ts` 6 行 3 个块（H3 × 3 行 → H2 × 2 行 → 未提交 × 1 行）。
 * 另有 empty.txt（空）/ bin.dat（二进制）/ missing.txt（不存在）三个边界文件。
 */
const BLAME_LINES = [
  { lineNumber: 1, hash: H3, shortHash: 'aaaaaaa', author: 'kukucaiCndy', relativeDate: '3 分钟前', timestamp: 1798764000, subject: 'docs(cloud): 包 README / .env.example 里的门禁判据来源改指共享包', content: "import { a } from './a'", isUncommitted: false },
  { lineNumber: 2, hash: H3, shortHash: 'aaaaaaa', author: 'kukucaiCndy', relativeDate: '3 分钟前', timestamp: 1798764000, subject: 'docs(cloud): 包 README / .env.example 里的门禁判据来源改指共享包', content: '', isUncommitted: false },
  { lineNumber: 3, hash: H3, shortHash: 'aaaaaaa', author: 'kukucaiCndy', relativeDate: '3 分钟前', timestamp: 1798764000, subject: 'docs(cloud): 包 README / .env.example 里的门禁判据来源改指共享包', content: 'export const both = 1', isUncommitted: false },
  { lineNumber: 4, hash: H2, shortHash: 'bbbbbbb', author: 'bob', relativeDate: '昨天', timestamp: 1798670000, subject: 'feat: two', content: 'export function two() {', isUncommitted: false },
  { lineNumber: 5, hash: H2, shortHash: 'bbbbbbb', author: 'bob', relativeDate: '昨天', timestamp: 1798670000, subject: 'feat: two', content: '  return 2', isUncommitted: false },
  { lineNumber: 6, hash: ZERO, shortHash: '0000000', author: 'Not Committed Yet', relativeDate: '刚刚', timestamp: 1798765000, subject: 'Version of src/both.ts from src/both.ts', content: 'const draft = true', isUncommitted: true },
]

const BLAME_FIXTURES: Record<string, Record<string, unknown>> = {
  'src/both.ts': { success: true, file: 'src/both.ts', rev: '', binary: false, empty: false, lines: BLAME_LINES },
  'empty.txt': { success: true, file: 'empty.txt', rev: '', binary: false, empty: true, lines: [] },
  'bin.dat': { success: false, error: '二进制文件无法逐行 Blame', file: 'bin.dat', rev: '', binary: true, empty: false, lines: [] },
  'missing.txt': { success: false, error: '文件不存在或无法读取：missing.txt', file: 'missing.txt', rev: '', binary: false, empty: false, lines: [] },
}

const SCM_FILES = [
  { path: 'src/both.ts', status: 'MM', staged: 'M', unstaged: 'M', added: 1, deleted: 0 },
  { path: 'empty.txt', status: 'A', staged: 'A', unstaged: '', added: 0, deleted: 0 },
  { path: 'bin.dat', status: 'A', staged: 'A', unstaged: '', added: 0, deleted: 0 },
  { path: 'missing.txt', status: 'M', staged: '', unstaged: 'M', added: 1, deleted: 1 },
]
const SCM_COMMITS = [{ hash: H3, subject: 'docs(cloud): 包 README / .env.example 里的门禁判据来源改指共享包', author: 'kukucaiCndy', relativeDate: '1 分钟前' }]

const chrome: { calls: { method: string; args: Record<string, unknown> }[] } = { calls: [] }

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
      return { ok: true, json: async () => ({ result: { ok: true, value: {
        isRepo: true, branch: 'main', ahead: 1, behind: 0, upstream: 'origin/main', stagedCount: 3, unstagedCount: 2, headExists: true,
      } } }) }
    }
    if (u.includes('/api/gitCore/listChanges')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: { files: SCM_FILES } } }) }
    }
    if (u.includes('/api/gitCore/recentLog')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: { commits: SCM_COMMITS } } }) }
    }
    if (u.includes('/api/gitCore/aheadBehind')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: {
        isRepo: true, branch: 'main', ahead: 1, behind: 0, upstream: 'origin/main', headExists: true, hasRemote: true,
      } } }) }
    }
    if (u.includes('/api/gitCore/branchOverview')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: {
        isRepo: true, headExists: true, current: 'main', upstream: 'origin/main', ahead: 1, behind: 0,
        local: [{ name: 'main', current: true, shortHash: 'aaaaaaa', lastCommitRelative: '1 分钟前', upstream: 'origin/main', ahead: 1, behind: 0 }],
        remote: [{ name: 'origin/main', shortHash: 'aaaaaaa', lastCommitRelative: '1 分钟前' }],
      } } }) }
    }
    if (u.includes('/api/gitCore/commitGraph')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: GRAPH_FIXTURE } }) }
    }
    if (u.includes('/api/gitCore/commitDetail')) {
      const hash = String(args.hash ?? '')
      const value = DETAIL_FIXTURES[hash] ?? {
        success: false, error: '读取提交详情失败', hash: '', shortHash: '', parents: [], author: '', date: '', subject: '', files: [],
      }
      return { ok: true, json: async () => ({ result: { ok: true, value } }) }
    }
    if (u.includes('/api/gitCore/commitFileDiff')) {
      const hash = String(args.hash ?? '')
      const file = String(args.file ?? '')
      return { ok: true, json: async () => ({ result: { ok: true, value: {
        success: true, hash, file, status: 'M',
        before: hash === H2 ? 'const two = 1\n' : 'const prev = 1\n',
        after: hash === H2 ? 'export function two() {\n  return 2\n}\n' : 'const next = 1\n',
        binary: false,
      } } }) }
    }
    if (u.includes('/api/gitCore/fileBlame')) {
      const file = String(args.file ?? '')
      const value = BLAME_FIXTURES[file] ?? {
        success: false, error: `文件不存在或无法读取：${file}`, file, rev: '', binary: false, empty: false, lines: [],
      }
      return { ok: true, json: async () => ({ result: { ok: true, value } }) }
    }
    if (method.startsWith('gitCore/')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: { success: true } } }) }
    }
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

/** 点 S8 某文件行的 Blame 钮进入 S16。 */
async function openBlame(file: string): Promise<void> {
  const btn = container.querySelector<HTMLButtonElement>(`[data-scm-file="${file}"] [data-scm-action="blame"]`)
  expect(btn, `${file} 行必须有 Blame 钮`).not.toBeNull()
  await act(async () => {
    btn!.click()
    await new Promise(r => setTimeout(r, 120))
  })
}

describe('1 · 入口：S8 文件行 Blame 钮 ⇒ S16，返回回源代码管理', () => {
  it('★ 入口可进：`[data-blame-view]` 在 `.mainRow` 内；`.mainRowBlameOpen` 挂上；S8 DOM 保留（被隐藏）；返回钮回源代码管理', async () => {
    await mount()
    await openSourceControl()
    const blameBtn = container.querySelector<HTMLButtonElement>('[data-scm-file="src/both.ts"] [data-scm-action="blame"]')!
    expect(blameBtn).not.toBeNull()
    expect(blameBtn.disabled).toBe(false)
    expect(blameBtn.getAttribute('aria-label')).toBe('查看 Blame')
    expect(blameBtn.querySelector('svg.lucide-file-user')).not.toBeNull()
    await openBlame('src/both.ts')
    const view = container.querySelector<HTMLElement>('[data-blame-view]')!
    expect(view).not.toBeNull()
    expect(view.closest('[class*="mainRow"]')).not.toBeNull()
    expect(container.querySelector('[class*="mainRowBlameOpen"]')).not.toBeNull()
    // S8 仍在 DOM 里但被 CSS 隐藏（`.mainRowBlameOpen > .scmView { display:none }`）
    expect(container.querySelector('[data-source-control-view]')).not.toBeNull()
    // 发出的 RPC 是只读 fileBlame（args 只有 path + file，且没带 rev）
    const call = chrome.calls.find(c => c.method === 'gitCore/fileBlame')
    expect(call).toBeTruthy()
    expect(call!.args).toEqual({ path: '/proj', file: 'src/both.ts' })
    // 头：arrow-left 返回源代码管理 + 标题 Blame + 文件 chip + 刷新 + 更多（disabled + title）
    const back = view.querySelector<HTMLButtonElement>('[data-blame-back]')!
    expect(back.getAttribute('aria-label')).toBe('返回源代码管理')
    expect(back.querySelector('svg.lucide-arrow-left')).not.toBeNull()
    expect(view.querySelector('[data-blame-head]')!.textContent).toContain('Blame')
    expect(view.querySelector('[data-blame-file-chip]')!.textContent).toContain('both.ts')
    const refresh = view.querySelector<HTMLButtonElement>('[data-blame-refresh]')!
    expect(refresh.disabled).toBe(false)
    expect(refresh.getAttribute('aria-label')).toBe('刷新 Blame')
    const more = view.querySelector<HTMLButtonElement>('[data-blame-more]')!
    expect(more.disabled).toBe(true)
    expect(more.getAttribute('title')).toBe(BLAME_DISABLED_TITLES.more)
    // 返回源代码管理
    await act(async () => {
      back.click()
      await new Promise(r => setTimeout(r, 60))
    })
    expect(container.querySelector('[data-blame-view]')).toBeNull()
    expect(container.querySelector('[data-source-control-view]')).not.toBeNull()
    expect(container.querySelector('[class*="mainRowBlameOpen"]')).toBeNull()
  })

  it('刷新钮只读重拉 `gitCore/fileBlame`（同文件第二次请求，不带 rev）', async () => {
    await mount()
    await openSourceControl()
    await openBlame('src/both.ts')
    chrome.calls.length = 0
    const refresh = container.querySelector<HTMLButtonElement>('[data-blame-refresh]')!
    await act(async () => {
      refresh.click()
      await new Promise(r => setTimeout(r, 120))
    })
    const calls = chrome.calls.filter(c => c.method === 'gitCore/fileBlame')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.args).toEqual({ path: '/proj', file: 'src/both.ts' })
    expect(container.querySelector('[data-blame-view]')).not.toBeNull()
  })
})

describe('2 · 视图结构对照 `.pen`（q0n0a / aL2YC）', () => {
  it('★ filebar / 按提交分组 / 行内容 / 空行压暗 / 未提交块 / hint，逐项对齐稿面', async () => {
    await mount()
    await openSourceControl()
    await openBlame('src/both.ts')
    const view = container.querySelector<HTMLElement>('[data-blame-view]')!
    // filebar `svowk`：目录前缀 + 文件名 + meta（6 行 · 2 个提交 = 去重已提交 hash 数）
    expect(view.querySelector('[data-blame-path]')!.textContent).toBe('src/')
    expect(view.querySelector('[data-blame-file]')!.textContent).toBe('both.ts')
    expect(view.querySelector('[data-blame-meta]')!.textContent).toBe('6 行 · 2 个提交')
    // 三个块：H3（3 行）→ H2（2 行）→ 未提交（1 行）
    const groups = Array.from(view.querySelectorAll<HTMLElement>('[data-blame-group]'))
    expect(groups).toHaveLength(3)
    expect(groups.map(g => g.getAttribute('data-blame-group'))).toEqual([H3, H2, 'uncommitted'])
    // 块 1（HEAD 提交）：hash / author / time / msg 逐值
    const head1 = groups[0]!.querySelector<HTMLButtonElement>('[data-blame-commit-head]')!
    expect(head1.disabled).toBe(false)
    expect(head1.getAttribute('title')).toBe('查看提交 aaaaaaa 的详情与 diff')
    expect(head1.querySelector('[data-blame-hash]')!.textContent).toBe('aaaaaaa')
    expect(head1.querySelector('[data-blame-author]')!.textContent).toBe('kukucaiCndy')
    expect(head1.querySelector('[data-blame-time]')!.textContent).toBe('3 分钟前')
    expect(head1.querySelector('[data-blame-msg]')!.textContent).toBe('docs(cloud): 包 README / .env.example 里的门禁判据来源改指共享包')
    expect(head1.querySelector('[data-blame-bar]')).not.toBeNull()
    expect(head1.querySelector('svg.lucide-chevron-right')).not.toBeNull()
    // 行：行号 + 内容；空行显示空格且压暗
    const lines = Array.from(groups[0]!.querySelectorAll<HTMLElement>('[data-blame-line]'))
    expect(lines).toHaveLength(3)
    expect(lines[0]!.querySelector('[data-blame-ln]')!.textContent).toBe('1')
    expect(lines[0]!.querySelector('[data-blame-code]')!.textContent).toBe("import { a } from './a'")
    expect(lines[1]!.querySelector('[data-blame-code]')!.textContent).toBe(' ')
    expect(lines[1]!.querySelector('[data-blame-code]')!.className).toContain('blameCodeBlank')
    expect(lines[2]!.getAttribute('data-blame-line')).toBe('3')
    // 块 2（非 HEAD 提交）：hash / author / time / msg
    const head2 = groups[1]!.querySelector<HTMLButtonElement>('[data-blame-commit-head]')!
    expect(head2.getAttribute('data-blame-commit')).toBe(H2)
    expect(head2.querySelector('[data-blame-hash]')!.textContent).toBe('bbbbbbb')
    expect(head2.querySelector('[data-blame-author]')!.textContent).toBe('bob')
    expect(head2.querySelector('[data-blame-time]')!.textContent).toBe('昨天')
    expect(head2.querySelector('[data-blame-msg]')!.textContent).toBe('feat: two')
    // 块 3（工作区未提交）：hash 显示「未提交」/ author 工作区 / msg 提示；提交头禁用不可跳转
    const head3 = groups[2]!.querySelector<HTMLButtonElement>('[data-blame-commit-head]')!
    expect(head3.getAttribute('data-blame-commit-head')).toBe('uncommitted')
    expect(head3.disabled).toBe(true)
    expect(head3.getAttribute('title')).toBe(BLAME_DISABLED_TITLES.uncommitted)
    expect(head3.querySelector('[data-blame-hash]')!.textContent).toBe('未提交')
    expect(head3.querySelector('[data-blame-author]')!.textContent).toBe('工作区')
    expect(head3.querySelector('[data-blame-msg]')!.textContent).toBe('工作区未提交的改动')
    expect(groups[2]!.querySelector('[data-blame-line]')!.getAttribute('data-blame-line-uncommitted')).toBe('true')
    expect(groups[2]!.querySelector('[data-blame-code]')!.textContent).toBe('const draft = true')
    // 全部行 count 与 hint 原文
    expect(view.querySelectorAll('[data-blame-line]')).toHaveLength(6)
    expect(view.querySelector('[data-blame-hint]')!.textContent).toBe('按提交分组的行内注解；点击提交头可查看详情或打开 diff。')
  })
})

describe('3 · 点提交头 ⇒ 打开提交 Diff（查看详情 / 打开 diff），不跳变更图谱', () => {
  it('★ 点非 HEAD 的提交块（H2）⇒ 关掉 Blame、打开提交 Diff（该提交的详情与 diff）、不出现图谱；返回钮回 Blame', async () => {
    await mount()
    await openSourceControl()
    await openBlame('src/both.ts')
    const head2 = container.querySelector<HTMLButtonElement>(`[data-blame-group="${H2}"] [data-blame-commit-head]`)!
    expect(head2.disabled).toBe(false)
    expect(head2.getAttribute('title')).toBe('查看提交 bbbbbbb 的详情与 diff')
    await act(async () => {
      head2.click()
      await new Promise(r => setTimeout(r, 160))
    })
    // Blame 关掉；提交 Diff 出现；**不跳变更图谱**（S12 不在 DOM 里）
    expect(container.querySelector('[data-blame-view]')).toBeNull()
    expect(container.querySelector('[class*="mainRowBlameOpen"]')).toBeNull()
    expect(container.querySelector('[data-graph-view]')).toBeNull()
    const view = container.querySelector<HTMLElement>('[data-commit-diff-view]')!
    expect(view).not.toBeNull()
    expect(view.getAttribute('data-commit-diff-hash')).toBe(H2)
    expect(container.querySelector('[class*="mainRowCommitDiffOpen"]')).not.toBeNull()
    // 显示的是该提交的详情与文件 diff
    expect(view.querySelector('[data-commit-diff-chip]')!.textContent).toContain('bbbbbbb')
    expect(view.querySelector('[data-commit-diff-title]')!.textContent).toBe('feat: two')
    expect(view.querySelector('[data-commit-diff-author]')!.textContent).toBe('bob')
    expect(view.querySelector('[data-commit-diff-time]')!.textContent).toBe('12-03 20:07')
    expect(view.querySelector('[data-commit-diff-parent]')!.textContent).toBe('父提交 ccccccc')
    expect(view.querySelector('[data-commit-diff-file="src/both.ts"]')).not.toBeNull()
    const addedRows = Array.from(view.querySelectorAll<HTMLElement>('[data-commit-diff-row="added"]'))
    expect(addedRows.length).toBeGreaterThan(0)
    expect(addedRows.some(el => (el.querySelector('[data-commit-diff-code]')!.textContent ?? '').includes('export function two()'))).toBe(true)
    // RPC：commitDetail + commitFileDiff 都带 H2
    expect(chrome.calls.some(c => c.method === 'gitCore/commitDetail' && c.args.hash === H2)).toBe(true)
    expect(chrome.calls.some(c => c.method === 'gitCore/commitFileDiff' && c.args.hash === H2 && c.args.file === 'src/both.ts')).toBe(true)
    // 返回钮回 Blame（不是回源代码管理 / 不是回图谱）
    const back = view.querySelector<HTMLButtonElement>('[data-commit-diff-back]')!
    expect(back.getAttribute('aria-label')).toBe('返回 Blame')
    // 底部 hint 跟着 backLabel 走：从 Blame 进入 ⇒ 说「返回 Blame」，不再说「返回变更图谱」
    const blameHint = view.querySelector('[data-commit-diff-hint]')!.textContent
    expect(blameHint).toContain('返回 Blame')
    expect(blameHint).not.toContain('返回变更图谱')
    await act(async () => {
      back.click()
      await new Promise(r => setTimeout(r, 120))
    })
    expect(container.querySelector('[data-commit-diff-view]')).toBeNull()
    expect(container.querySelector('[class*="mainRowCommitDiffOpen"]')).toBeNull()
    expect(container.querySelector('[data-graph-view]')).toBeNull()
    expect(container.querySelector('[class*="mainRowBlameOpen"]')).not.toBeNull()
    const blameView = container.querySelector<HTMLElement>('[data-blame-view]')!
    expect(blameView).not.toBeNull()
    expect(blameView.querySelector('[data-blame-file]')!.textContent).toBe('both.ts')
    expect(Array.from(blameView.querySelectorAll('[data-blame-group]')).map(g => g.getAttribute('data-blame-group'))).toEqual([H3, H2, 'uncommitted'])
  })

  it('未提交块的头被禁用（点击不打开提交 Diff、不改变视图）', async () => {
    await mount()
    await openSourceControl()
    await openBlame('src/both.ts')
    const head3 = container.querySelector<HTMLButtonElement>('[data-blame-commit-head="uncommitted"]')!
    expect(head3.disabled).toBe(true)
    await act(async () => {
      head3.click()
      await new Promise(r => setTimeout(r, 80))
    })
    expect(container.querySelector('[data-blame-view]')).not.toBeNull()
    expect(container.querySelector('[data-graph-view]')).toBeNull()
    expect(container.querySelector('[data-commit-diff-view]')).toBeNull()
  })
})

describe('4 · 视图层边界：空文件 / 二进制 / 不存在', () => {
  it('★ 空文件 ⇒ `[data-blame-empty]`（不画假行）', async () => {
    await mount()
    await openSourceControl()
    await openBlame('empty.txt')
    const view = container.querySelector<HTMLElement>('[data-blame-view]')!
    expect(view.querySelector('[data-blame-empty]')).not.toBeNull()
    expect(view.querySelector('[data-blame-empty]')!.textContent).toContain('空文件')
    expect(view.querySelector('[data-blame-error]')).toBeNull()
    expect(view.querySelectorAll('[data-blame-group]')).toHaveLength(0)
    expect(view.querySelector('[data-blame-meta]')!.textContent).toBe('0 行 · 0 个提交')
  })

  it('★ 二进制文件 ⇒ `[data-blame-error]` 带明确错误与 binary 标记', async () => {
    await mount()
    await openSourceControl()
    await openBlame('bin.dat')
    const view = container.querySelector<HTMLElement>('[data-blame-view]')!
    const err = view.querySelector<HTMLElement>('[data-blame-error]')!
    expect(err).not.toBeNull()
    expect(err.textContent).toBe('二进制文件无法逐行 Blame')
    expect(err.getAttribute('data-blame-binary')).toBe('true')
    expect(view.querySelectorAll('[data-blame-group]')).toHaveLength(0)
  })

  it('★ 文件不存在 ⇒ `[data-blame-error]` 带明确中文错误', async () => {
    await mount()
    await openSourceControl()
    await openBlame('missing.txt')
    const view = container.querySelector<HTMLElement>('[data-blame-view]')!
    expect(view.querySelector('[data-blame-error]')!.textContent).toBe('文件不存在或无法读取：missing.txt')
    expect(view.querySelectorAll('[data-blame-group]')).toHaveLength(0)
  })
})

describe('5 · 纯函数：分组与读数', () => {
  it('groupBlameLines：连续同提交合并成块；同一 hash 不相邻不合并；未提交相邻合并', () => {
    const mk = (lineNumber: number, hash: string, isUncommitted = false) => ({
      lineNumber, hash, shortHash: hash.slice(0, 7), author: isUncommitted ? 'Not Committed Yet' : 'alice',
      relativeDate: '3 分钟前', timestamp: 1, subject: 's', content: `l${lineNumber}`, isUncommitted,
    })
    const groups = groupBlameLines([
      mk(1, H3), mk(2, H3), mk(3, H2), mk(4, H3), mk(5, ZERO, true), mk(6, ZERO, true),
    ])
    expect(groups.map(g => g.isUncommitted ? 'uncommitted' : g.hash)).toEqual([H3, H2, H3, 'uncommitted'])
    expect(groups.map(g => [g.startLine, g.endLine])).toEqual([[1, 2], [3, 3], [4, 4], [5, 6]])
    expect(groups[0]!.lines).toHaveLength(2)
    expect(groups[3]!.lines).toHaveLength(2)
    expect(groups[1]!.shortHash).toBe('bbbbbbb')
  })

  it('blameMetaText：行数与去重提交数（未提交行不算提交）', () => {
    expect(blameMetaText(BLAME_LINES as never)).toBe('6 行 · 2 个提交')
    expect(blameMetaText([])).toBe('0 行 · 0 个提交')
    expect(blameMetaText(BLAME_LINES.slice(5) as never)).toBe('1 行 · 0 个提交')
  })
})

describe('6 · 源码守卫（CSS 全 r0 / 写门禁表 / 既有守卫不破）', () => {
  it('`.blame*` CSS 全部 border-radius: 0；关键尺寸 / 颜色逐值对齐 `.pen`', () => {
    const blocks = [...editorCss.matchAll(/\.blame[\w-]*\s*\{([^}]*)\}/g)].map(m => m[1])
    expect(blocks.length).toBeGreaterThan(25)
    for (const block of blocks) {
      const radii = [...block.matchAll(/border-radius\s*:\s*([^;]+);/g)].map(m => m[1].trim())
      for (const radius of radii) {
        expect(radius === '0' || radius === '0px', `出现非零圆角 ${radius}`).toBe(true)
      }
    }
    const blockOf = (selector: string): string => editorCss.match(new RegExp(`\\.${selector}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
    expect(blockOf('blameView')).toMatch(/position:\s*absolute/)
    expect(blockOf('blameView')).toMatch(/inset:\s*0/)
    expect(blockOf('blameView')).toMatch(/z-index:\s*25/)
    expect(editorCss).toMatch(/\.mainRowScmOpen\s*>\s*\.blameView\s*\{[^}]*visibility:\s*visible/)
    expect(editorCss).toMatch(/\.mainRowBlameOpen\s*>\s*\.scmView\s*\{[^}]*display:\s*none/)
    // 稿面尺寸逐值：头 h36 / filebar h36 / body pad 10 0 gap 10 / commit-head h32 / line h22 / hint h28
    expect(blockOf('blameHead')).toMatch(/height:\s*36px/)
    expect(blockOf('blameHead')).toMatch(/padding:\s*0 12px/)
    expect(blockOf('blameHead')).toMatch(/gap:\s*8px/)
    expect(blockOf('blameFileBar')).toMatch(/height:\s*36px/)
    expect(blockOf('blameFileBar')).toMatch(/padding:\s*0 12px/)
    expect(blockOf('blameFileBar')).toMatch(/gap:\s*8px/)
    expect(blockOf('blameBody')).toMatch(/padding:\s*10px 0/)
    expect(blockOf('blameBody')).toMatch(/gap:\s*10px/)
    expect(blockOf('blameCommitHead')).toMatch(/height:\s*32px/)
    expect(blockOf('blameCommitHead')).toMatch(/padding:\s*0 10px/)
    expect(blockOf('blameCommitHead')).toMatch(/gap:\s*8px/)
    expect(blockOf('blameCommitBar')).toMatch(/width:\s*2px/)
    expect(blockOf('blameCommitBar')).toMatch(/height:\s*14px/)
    expect(blockOf('blameCommitHash')).toMatch(/width:\s*54px/)
    expect(blockOf('blameCommitAuthor')).toMatch(/width:\s*78px/)
    expect(blockOf('blameCommitTime')).toMatch(/width:\s*58px/)
    expect(blockOf('blameLine')).toMatch(/height:\s*22px/)
    expect(blockOf('blameLine')).toMatch(/gap:\s*10px/)
    expect(blockOf('blameLine')).toMatch(/padding:\s*0 10px/)
    expect(blockOf('blameLn')).toMatch(/width:\s*18px/)
    expect(blockOf('blameLn')).toMatch(/text-align:\s*right/)
    expect(blockOf('blameHint')).toMatch(/min-height:\s*28px/)
    expect(blockOf('blameHint')).toMatch(/padding:\s*0 12px/)
    // 字体：标题 12.5/600、chip 11、file 名 11.5/600、hash 11/600、time 10.5、code 11.5、行号 10.5
    expect(blockOf('blameTitle')).toMatch(/font-size:\s*calc\(12\.5px/)
    expect(blockOf('blameTitle')).toMatch(/font-weight:\s*600/)
    expect(blockOf('blameChip')).toMatch(/height:\s*22px/)
    expect(blockOf('blameChip')).toMatch(/gap:\s*5px/)
    expect(blockOf('blameChip')).toMatch(/padding:\s*0 8px/)
    expect(blockOf('blameFileName')).toMatch(/font-size:\s*calc\(11\.5px/)
    expect(blockOf('blameCommitHash')).toMatch(/font-size:\s*calc\(11px/)
    expect(blockOf('blameCommitHash')).toMatch(/font-weight:\s*600/)
    expect(blockOf('blameCommitHash')).toMatch(/color:\s*var\(--corum-brand-accent\)/)
    expect(blockOf('blameCommitTime')).toMatch(/font-size:\s*calc\(10\.5px/)
    expect(blockOf('blameCode')).toMatch(/font-size:\s*calc\(11\.5px/)
    expect(blockOf('blameLn')).toMatch(/font-size:\s*calc\(10\.5px/)
    // visual-tokens 守门仍然只有 2 处 999px
    const cssNoComments = editorCss.replace(/\/\*[\s\S]*?\*\//g, '')
    const nonZero = [...cssNoComments.matchAll(/border-radius\s*:\s*([^;]+);/g)].map(m => m[1].replace('!important', '').trim()).filter(v => v !== '0' && v !== '0px')
    expect(nonZero).toEqual(['999px', '999px'])
  })

  it('写门禁表不含只读的 `fileBlame`（全只读 ⇒ 不改表）', () => {
    const line = gateTs.match(/gitCore:\s*\[([^\]]*)\]/)?.[1] ?? ''
    expect(line).not.toContain("'fileBlame'")
    expect(gateTs).not.toContain('fileBlame')
    // 既有写方法仍在表内
    expect(line).toContain("'stageFiles'")
    expect(line).toContain("'switchBranchSafe'")
  })

  it('路由条件挂在 S8 之后（既有 S14 / S15 / S18 守卫断言不破）；组件源码守卫；前端 RPC 封装', () => {
    // 既有守卫（逐条保持原样）
    expect(editorTsx).toMatch(/scmOpen && lineStage !== null && \(\s*<LineStageView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && \(\s*<SourceControlView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && branchOpen && \(\s*<BranchView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && graphOpen && \(\s*<GraphView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && graphOpen && commitDiffHash !== null && \(\s*<CommitDiffView/)
    expect(editorTsx).toMatch(/onOpenBranches: \(\): void => \{ setBranchSwitchError\(null\); setBranchOpen\(true\) \}/)
    // 新增：S16 路由条件 + 隐藏 S8 的 class + 只读调用
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && blameFile !== null && \(\s*<BlameView/)
    expect(editorTsx).toMatch(/css\.mainRowBlameOpen/)
    expect(editorTsx).toMatch(/fetchFileBlame/)
    // 新增：S16 提交头打开的提交 Diff（不经过图谱 ⇒ `!graphOpen`）+ 返回回 Blame
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && !graphOpen && commitDiffBackToBlame !== null && commitDiffHash !== null && \(\s*<CommitDiffView/)
    expect(editorTsx).toMatch(/onOpenCommitDiff=\{openBlameCommitDiff\}/)
    expect(editorTsx).toMatch(/backLabel="返回 Blame"/)
    // SourceControlView：文件行 Blame 钮接上 onOpenBlame
    const scmTsx = readFileSync(join(process.cwd(), 'src/client/editor/SourceControlView.tsx'), 'utf8')
    const scmCode = scmTsx.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(scmCode).toContain('onOpenBlame')
    expect(scmCode).toContain('data-scm-action="blame"')
    // BlameView：不直接发 RPC / 不做任何写操作
    const blameViewCode = blameViewTsx.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(blameViewCode).not.toMatch(/fetch\(/)
    expect(blameViewCode).not.toMatch(/gitCore\//)
    expect(blameViewCode).not.toMatch(/stageFiles|unstageFiles|commitStaged|discardChanges|stageLines|unstageLines|commitFiles|switchBranch|push|pull|fetch/)
    expect(blameViewCode).not.toMatch(/stash/i)
    // BlameView：提交头接 onOpenCommitDiff（不再有 onOpenCommit）；未提交禁用文案不变
    expect(blameViewCode).toContain('onOpenCommitDiff')
    expect(blameViewCode).not.toContain('onOpenCommit(')
    expect(blameViewCode).toContain('工作区未提交的改动没有提交可跳转')
    // blame.ts 纯数据层不发请求
    const blameCode = blameTs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(blameCode).not.toMatch(/fetch\(/)
    expect(blameCode).not.toMatch(/gitCore\//)
    expect(typeof BlameView).toBe('function')
    expect(BLAME_DISABLED_TITLES.more).toContain('尚未接入')
    // 前端 RPC 封装：只读 endpoint + path / file（可选 rev），并映射 isUncommitted
    expect(gitStatusTs).toContain("const endpoint = 'gitCore/fileBlame'")
    expect(gitStatusTs).toMatch(/fetchFileBlame[\s\S]*?path: projectRoot, file/)
    expect(gitStatusTs).toMatch(/isUncommitted: line\.isUncommitted === true/)
  })

  it('渲染与交互过程零 console 错误', async () => {
    const errors: unknown[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args) })
    await mount()
    await openSourceControl()
    await openBlame('src/both.ts')
    await act(async () => {
      container.querySelector<HTMLButtonElement>(`[data-blame-group="${H2}"] [data-blame-commit-head]`)!.click()
      await new Promise(r => setTimeout(r, 160))
    })
    expect(errors).toEqual([])
    spy.mockRestore()
  })
})
