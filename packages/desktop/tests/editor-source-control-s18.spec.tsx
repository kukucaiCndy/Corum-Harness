// @vitest-environment jsdom
/**
 * Git 线第七阶段「提交 Diff（S18 `Pt1ua` / `LUR7X`）」回归网：
 * 1. 入口：S12 详情面板「查看 diff」从 disabled 接上 + 文件列表每行可点 ⇒ `[data-commit-diff-view]`
 *    （826 全宽独占覆盖层；S12 仍在 DOM 但被 `.mainRowCommitDiffOpen` 隐藏）；
 * 2. 结构对照 `.pen`：head h36（返回变更图谱 / 标题 / 提交 chip / 上一提交 / 下一提交 / 更多）、
 *    commit-summary（标题 / 作者 / 时间 / 父提交 / copy / Cherry-pick / Revert disabled）、
 *    file-head h34、hunk-head h28、row h24（old/new 22 · sign 10 · code 11.5）；
 * 3. 四种边界在视图层的表现：根提交（改前空 ⇒ 只有新增行）、文件删除（改后空 ⇒ 只有删除行）、
 *    合并提交相对第一父（数据来自 host）、二进制文件（`binary:true` 只给标记不给文本）；
 * 4. 上一提交 / 下一提交按图谱顺序换提交并重拉；根提交时下一提交禁用；
 * 5. 返回钮回变更图谱；
 * 6. 纯函数 `computeCommitFileDiff`（hunk 切分 / 行号 / 上下文 3 行 / 状态文案）；
 * 7. 源码守卫：CSS 全 r0（visual-tokens 仍有 2 处 999px）；写门禁表不含只读的
 *    `commitFileDiff`；既有 S14 / S15 守卫断言不破；CommitDiffView 不直接发请求。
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
const { CommitDiffView, COMMIT_DIFF_DISABLED_TITLES } = await import('../src/client/editor/CommitDiffView.tsx')
const { computeCommitFileDiff, commitFileStatusLabel, commitFileStatText } = await import('../src/client/editor/commit-diff.ts')

const editorCss = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8')
const editorTsx = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.tsx'), 'utf8')
const graphTsx = readFileSync(join(process.cwd(), 'src/client/editor/GraphView.tsx'), 'utf8')
const commitDiffTsx = readFileSync(join(process.cwd(), 'src/client/editor/CommitDiffView.tsx'), 'utf8')
const gitStatusTs = readFileSync(join(process.cwd(), 'src/client/editor/git-status.ts'), 'utf8')
const gateTs = readFileSync(join(process.cwd(), 'src/host/default-session-directory-gate.ts'), 'utf8')

const H3 = 'aaaaaaa1'
const H2 = 'bbbbbbb2'
const H1 = 'ccccccc3'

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
    subject: 'feat: two', author: 'test', relativeDate: '2 分钟前',
    refs: { branches: [], remoteBranches: [], tags: [], isHead: false },
  },
  {
    hash: H1, shortHash: 'ccccccc', parents: [],
    subject: 'init', author: 'test', relativeDate: '3 分钟前',
    refs: { branches: [], remoteBranches: [], tags: [], isHead: false },
  },
]
const GRAPH_FIXTURE = { isRepo: true, headExists: true, commits: GRAPH_COMMITS }

/** 提交详情夹具（按 hash 给文件列表；与 host `commitDetail` 同形）。 */
const DETAIL_FIXTURES: Record<string, Record<string, unknown>> = {
  [H3]: {
    success: true, hash: H3, shortHash: 'aaaaaaa', parents: [H2],
    author: 'kukucaiCndy', date: '2026-12-03 20:08',
    subject: 'docs(cloud): 包 README / .env.example 里的门禁判据来源改指共享包',
    files: [
      { status: 'M', path: 'docs/README.md' },
      { status: 'M', path: '.env.example' },
      { status: 'D', path: 'old.txt' },
      { status: 'A', path: 'bin.dat' },
    ],
  },
  [H2]: {
    success: true, hash: H2, shortHash: 'bbbbbbb', parents: [H1],
    author: 'test', date: '2026-12-03 20:07', subject: 'feat: two',
    files: [{ status: 'M', path: 'src/a.ts' }],
  },
  [H1]: {
    success: true, hash: H1, shortHash: 'ccccccc', parents: [],
    author: 'test', date: '2026-12-03 20:06', subject: 'init',
    files: [{ status: 'A', path: 'init.txt' }],
  },
}

/** 提交文件 diff 夹具（`${hash}:${path}`）。 */
const DIFF_FIXTURES: Record<string, Record<string, unknown>> = {
  [`${H3}:docs/README.md`]: {
    success: true, hash: H3, file: 'docs/README.md', status: 'M',
    before: '## 快速开始\n旧行\n## 许可\n',
    after: '## 快速开始\n- `pnpm dev` 启动桌面壳\n- 打开设置 → 关于查看版本\n旧行\n## 许可\n',
    binary: false,
  },
  [`${H3}:.env.example`]: {
    success: true, hash: H3, file: '.env.example', status: 'M',
    before: 'A=1\nB=old\nC=3\n',
    after: 'A=1\nB=new\nC=3\nD=4\n',
    binary: false,
  },
  [`${H3}:old.txt`]: {
    success: true, hash: H3, file: 'old.txt', status: 'D',
    before: 'gone\n', after: '', binary: false,
  },
  [`${H3}:bin.dat`]: {
    success: true, hash: H3, file: 'bin.dat', status: 'A',
    before: '', after: '', binary: true,
  },
  [`${H2}:src/a.ts`]: {
    success: true, hash: H2, file: 'src/a.ts', status: 'M',
    before: 'const a = 1\n', after: 'const a = 2\n', binary: false,
  },
  [`${H1}:init.txt`]: {
    success: true, hash: H1, file: 'init.txt', status: 'A',
    before: '', after: 'hello\nworld\n', binary: false,
  },
}

const SCM_FILES = [{ path: 'src/both.ts', status: 'MM', staged: 'M', unstaged: 'M', added: 1, deleted: 0 }]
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
        isRepo: true, branch: 'main', ahead: 1, behind: 0, upstream: 'origin/main', stagedCount: 1, unstagedCount: 1, headExists: true,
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
      const value = DIFF_FIXTURES[`${hash}:${file}`] ?? {
        success: false, error: '文件不存在', hash, file, status: '', before: '', after: '', binary: false,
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
      openTabs: [makeTab('/src/both.ts', '// main 分支的内容\n')],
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

/** 点 S8 头部「变更图谱」钮进入 S12。 */
async function openGraph(): Promise<void> {
  const btn = container.querySelector<HTMLButtonElement>('[data-scm-action="graph"]')
  expect(btn).not.toBeNull()
  await act(async () => {
    btn!.click()
    await new Promise(r => setTimeout(r, 100))
  })
}

/** 点 S12 详情面板「查看 diff」进入 S18。 */
async function openCommitDiff(): Promise<void> {
  const btn = container.querySelector<HTMLButtonElement>('[data-graph-action="open-diff"]')
  expect(btn).not.toBeNull()
  expect(btn!.disabled).toBe(false)
  await act(async () => {
    btn!.click()
    await new Promise(r => setTimeout(r, 140))
  })
}

async function clickNext(): Promise<void> {
  const btn = container.querySelector<HTMLButtonElement>('[data-commit-diff-action="next"]')!
  expect(btn).not.toBeNull()
  await act(async () => {
    btn.click()
    await new Promise(r => setTimeout(r, 140))
  })
}

describe('1 · 入口：S12 详情「查看 diff」/ 文件行 ⇒ S18，返回回变更图谱', () => {
  it('★ 「查看 diff」可点并进入 `[data-commit-diff-view]`；`.mainRowCommitDiffOpen` 挂上；S12 DOM 保留（被隐藏）；返回钮回变更图谱', async () => {
    await mount()
    await openSourceControl()
    await openGraph()
    const graph = container.querySelector<HTMLElement>('[data-graph-view]')!
    expect(graph).not.toBeNull()
    // S12 详情里「查看 diff」已从 disabled 接上
    const openDiff = graph.querySelector<HTMLButtonElement>('[data-graph-action="open-diff"]')!
    expect(openDiff.disabled).toBe(false)
    expect(openDiff.getAttribute('title')).toBe('查看该提交的 diff')
    expect(openDiff.textContent).toContain('查看 diff')
    await openCommitDiff()
    const view = container.querySelector<HTMLElement>('[data-commit-diff-view]')!
    expect(view).not.toBeNull()
    expect(view.closest('[class*="mainRow"]')).not.toBeNull()
    expect(container.querySelector('[class*="mainRowCommitDiffOpen"]')).not.toBeNull()
    // S12 仍在 DOM 里但被 CSS 隐藏（`.mainRowCommitDiffOpen > .graphView { display:none }`）
    expect(container.querySelector('[data-graph-view]')).not.toBeNull()
    // 头 `p91qOL`：arrow-left 返回变更图谱 + 标题「提交 Diff」+ 提交 chip
    const back = view.querySelector<HTMLButtonElement>('[data-commit-diff-back]')!
    expect(back.getAttribute('aria-label')).toBe('返回变更图谱')
    expect(back.querySelector('svg.lucide-arrow-left')).not.toBeNull()
    expect(view.querySelector('[data-commit-diff-head]')!.textContent).toContain('提交 Diff')
    expect(view.querySelector('[data-commit-diff-chip]')!.textContent).toContain('aaaaaaa')
    // 返回变更图谱
    await act(async () => {
      back.click()
      await new Promise(r => setTimeout(r, 60))
    })
    expect(container.querySelector('[data-commit-diff-view]')).toBeNull()
    expect(container.querySelector('[data-graph-view]')).not.toBeNull()
    expect(container.querySelector('[class*="mainRowCommitDiffOpen"]')).toBeNull()
  })

  it('★ 文件列表每行可点：点 README.md 行进 S18，并请求该文件的 diff（args 带 hash + file）', async () => {
    await mount()
    await openSourceControl()
    await openGraph()
    chrome.calls.length = 0
    const row = container.querySelector<HTMLButtonElement>('[data-graph-detail-file="docs/README.md"]')!
    expect(row).not.toBeNull()
    expect(row.tagName).toBe('BUTTON')
    await act(async () => {
      row.click()
      await new Promise(r => setTimeout(r, 140))
    })
    expect(container.querySelector('[data-commit-diff-view]')).not.toBeNull()
    const call = chrome.calls.find(c => c.method === 'gitCore/commitFileDiff' && c.args.file === 'docs/README.md')
    expect(call).toBeTruthy()
    expect(call!.args).toEqual({ path: '/proj', hash: H3, file: 'docs/README.md' })
    // 视图里该文件块在
    expect(container.querySelector('[data-commit-diff-file="docs/README.md"]')).not.toBeNull()
  })
})

describe('2 · 视图结构对照 `.pen`（Pt1ua / LUR7X）', () => {
  it('★ head / commit-summary / file-head / hunk / 行高与颜色 / 二进制标记 / 删除文件 / 按钮禁用态', async () => {
    await mount()
    await openSourceControl()
    await openGraph()
    await openCommitDiff()
    const view = container.querySelector<HTMLElement>('[data-commit-diff-view]')!
    // 头右侧三钮：上一提交（HEAD 是最新 ⇒ disabled）/ 下一提交 / 更多（disabled + title）
    const prev = view.querySelector<HTMLButtonElement>('[data-commit-diff-action="prev"]')!
    const next = view.querySelector<HTMLButtonElement>('[data-commit-diff-action="next"]')!
    const more = view.querySelector<HTMLButtonElement>('[data-commit-diff-action="more"]')!
    expect(prev.disabled).toBe(true)
    expect(prev.getAttribute('title')).toBe(COMMIT_DIFF_DISABLED_TITLES.prev)
    expect(next.disabled).toBe(false)
    expect(more.disabled).toBe(true)
    expect(more.getAttribute('title')).toBe(COMMIT_DIFF_DISABLED_TITLES.more)
    // commit-summary：标题 / 作者 / 时间（MM-DD HH:mm）/ 父提交（第一父短 hash）/ copy
    expect(view.querySelector('[data-commit-diff-title]')!.textContent).toBe('docs(cloud): 包 README / .env.example 里的门禁判据来源改指共享包')
    expect(view.querySelector('[data-commit-diff-author]')!.textContent).toBe('kukucaiCndy')
    expect(view.querySelector('[data-commit-diff-time]')!.textContent).toBe('12-03 20:08')
    expect(view.querySelector('[data-commit-diff-parent]')!.textContent).toBe('父提交 bbbbbbb')
    expect(view.querySelector('[data-commit-diff-copy="parent"]')).not.toBeNull()
    // Cherry-pick / Revert 仍 disabled + title（本阶段只读，不做写操作）
    for (const action of ['cherry-pick', 'revert']) {
      const btn = view.querySelector<HTMLButtonElement>(`[data-commit-diff-action="${action}"]`)!
      expect(btn.disabled, `${action} 必须仍 disabled`).toBe(true)
      expect(btn.getAttribute('title')).toBe(COMMIT_DIFF_DISABLED_TITLES[action === 'cherry-pick' ? 'cherryPick' : 'revert'])
    }
    // 四个文件块顺序与 stat 文案（`+2 −0 · 已修改` / `+2 −1 · 已修改` / `+0 −1 · 已删除` / 二进制）
    const fileBlocks = Array.from(view.querySelectorAll<HTMLElement>('[data-commit-diff-file]'))
    expect(fileBlocks.map(el => el.getAttribute('data-commit-diff-file'))).toEqual(['docs/README.md', '.env.example', 'old.txt', 'bin.dat'])
    expect(view.querySelector('[data-commit-diff-stat="docs/README.md"]')!.textContent).toBe('+2 −0 · 已修改')
    expect(view.querySelector('[data-commit-diff-stat=".env.example"]')!.textContent).toBe('+2 −1 · 已修改')
    expect(view.querySelector('[data-commit-diff-stat="old.txt"]')!.textContent).toBe('+0 −1 · 已删除')
    expect(view.querySelector('[data-commit-diff-stat="bin.dat"]')!.textContent).toBe('二进制文件')
    // file-head：目录前缀（docs/）+ 文件名（README.md）
    const readmeHead = view.querySelector<HTMLElement>('[data-commit-diff-file="docs/README.md"]')!
    expect(readmeHead.textContent).toContain('docs/')
    expect(readmeHead.textContent).toContain('README.md')
    // README 的 hunk：改前 3 行、改后 5 行 ⇒ `@@ -1,3 +1,5 @@`；2 行新增（+）其余上下文
    const readme = view.querySelector<HTMLElement>('[data-commit-diff-file="docs/README.md"]')!
    expect(readme.querySelector('[data-commit-diff-hunk-title]')!.textContent).toBe('@@ -1,3 +1,5 @@')
    const readmeRows = Array.from(readme.querySelectorAll<HTMLElement>('[data-commit-diff-row]'))
    expect(readmeRows.map(el => el.getAttribute('data-commit-diff-row'))).toEqual(['context', 'added', 'added', 'context', 'context'])
    const addedRow = readmeRows[1]!
    expect(addedRow.querySelector('[data-commit-diff-sign]')!.textContent).toBe('+')
    expect(addedRow.querySelector('[data-commit-diff-code]')!.textContent).toBe('- `pnpm dev` 启动桌面壳')
    expect(addedRow.querySelectorAll('[data-commit-diff-old-no], [data-commit-diff-new-no]')[0]!.textContent).toBe('')
    expect(addedRow.querySelectorAll('[data-commit-diff-old-no], [data-commit-diff-new-no]')[1]!.textContent).toBe('2')
    const contextRow = readmeRows[0]!
    expect(contextRow.querySelector('[data-commit-diff-sign]')!.textContent).toBe(' ')
    expect(contextRow.querySelectorAll('[data-commit-diff-old-no], [data-commit-diff-new-no]')[0]!.textContent).toBe('1')
    // .env.example：1 删 2 增，hunk 头 `@@ -1,3 +1,4 @@`
    const env = view.querySelector<HTMLElement>('[data-commit-diff-file=".env.example"]')!
    expect(env.querySelector('[data-commit-diff-hunk-title]')!.textContent).toBe('@@ -1,3 +1,4 @@')
    expect(Array.from(env.querySelectorAll<HTMLElement>('[data-commit-diff-row]')).map(el => el.getAttribute('data-commit-diff-row'))).toEqual([
      'context', 'removed', 'added', 'context', 'added',
    ])
    // 删除文件：改前 1 行 / 改后 0 行 ⇒ `@@ -1,1 +0,0 @@`，只有 removed 行，sign 是 U+2212
    const deleted = view.querySelector<HTMLElement>('[data-commit-diff-file="old.txt"]')!
    expect(deleted.querySelector('[data-commit-diff-hunk-title]')!.textContent).toBe('@@ -1,1 +0,0 @@')
    const delRows = Array.from(deleted.querySelectorAll<HTMLElement>('[data-commit-diff-row]'))
    expect(delRows.map(el => el.getAttribute('data-commit-diff-row'))).toEqual(['removed'])
    expect(delRows[0]!.querySelector('[data-commit-diff-sign]')!.textContent).toBe('\u2212')
    expect(delRows[0]!.querySelector('[data-commit-diff-code]')!.textContent).toBe('gone')
    // 二进制：标记但没有任何文本行
    const binary = view.querySelector<HTMLElement>('[data-commit-diff-file="bin.dat"]')!
    expect(binary.querySelector('[data-commit-diff-binary="bin.dat"]')!.textContent).toBe('二进制文件不支持文本 diff')
    expect(binary.querySelectorAll('[data-commit-diff-row]').length).toBe(0)
    // diff-hint 稿面原文（默认路径 = 从图谱进入，文案与改动前逐字一致）
    expect(view.querySelector('[data-commit-diff-hint]')!.textContent).toBe('按提交查看完整 diff；可 Cherry-pick / Revert，或返回变更图谱继续浏览。')
    // 图谱入口的 hint 走默认 backLabel ⇒ 不应出现 Blame 字样
    expect(view.querySelector('[data-commit-diff-hint]')!.textContent).not.toContain('返回 Blame')
    // 折叠/展开 file-head（h34 按钮）
    const headBtn = readme.querySelector<HTMLButtonElement>('[data-commit-diff-file-head="docs/README.md"]')!
    expect(headBtn.getAttribute('aria-expanded')).toBe('true')
    await act(async () => {
      headBtn.click()
      await new Promise(r => setTimeout(r, 20))
    })
    expect(readme.querySelectorAll('[data-commit-diff-row]').length).toBe(0)
    await act(async () => {
      headBtn.click()
      await new Promise(r => setTimeout(r, 20))
    })
    expect(readme.querySelectorAll('[data-commit-diff-row]').length).toBe(5)
  })
})

describe('3 · 上一提交 / 下一提交与根提交边界', () => {
  it('★ 点下一提交 ⇒ 换到 feat: two 并重拉该提交的 diff；再点 ⇒ 根提交（改前为空 ⇒ 全新增行、父提交为根提交、下一提交禁用）', async () => {
    await mount()
    await openSourceControl()
    await openGraph()
    await openCommitDiff()
    chrome.calls.length = 0
    await clickNext()
    let view = container.querySelector<HTMLElement>('[data-commit-diff-view]')!
    expect(view.querySelector('[data-commit-diff-chip]')!.textContent).toContain('bbbbbbb')
    expect(view.querySelector('[data-commit-diff-title]')!.textContent).toBe('feat: two')
    expect(view.querySelector('[data-commit-diff-time]')!.textContent).toBe('12-03 20:07')
    expect(view.querySelector('[data-commit-diff-parent]')!.textContent).toBe('父提交 ccccccc')
    expect(view.querySelector('[data-commit-diff-stat="src/a.ts"]')!.textContent).toBe('+1 −1 · 已修改')
    const detailCall = chrome.calls.find(c => c.method === 'gitCore/commitDetail' && c.args.hash === H2)
    expect(detailCall).toBeTruthy()
    const diffCall = chrome.calls.find(c => c.method === 'gitCore/commitFileDiff' && c.args.hash === H2 && c.args.file === 'src/a.ts')
    expect(diffCall).toBeTruthy()
    // 此时上一提交可用（回到 H3），下一提交也可用（到 H1）
    expect(view.querySelector<HTMLButtonElement>('[data-commit-diff-action="prev"]')!.disabled).toBe(false)
    expect(view.querySelector<HTMLButtonElement>('[data-commit-diff-action="next"]')!.disabled).toBe(false)
    await clickNext()
    view = container.querySelector<HTMLElement>('[data-commit-diff-view]')!
    expect(view.querySelector('[data-commit-diff-chip]')!.textContent).toContain('ccccccc')
    expect(view.querySelector('[data-commit-diff-title]')!.textContent).toBe('init')
    // 根提交：parents 为空 ⇒ 父提交文案标明根提交、无 copy 钮
    expect(view.querySelector('[data-commit-diff-parent]')!.textContent).toBe('父提交 （根提交）')
    expect(view.querySelector('[data-commit-diff-copy="parent"]')).toBeNull()
    // 根提交改前为空 ⇒ 全部是新增行，hunk 头 `@@ -0,0 +1,2 @@`
    const rootFile = view.querySelector<HTMLElement>('[data-commit-diff-file="init.txt"]')!
    expect(view.querySelector('[data-commit-diff-stat="init.txt"]')!.textContent).toBe('+2 −0 · 新增')
    expect(rootFile.querySelector('[data-commit-diff-hunk-title]')!.textContent).toBe('@@ -0,0 +1,2 @@')
    const rows = Array.from(rootFile.querySelectorAll<HTMLElement>('[data-commit-diff-row]'))
    expect(rows.map(el => el.getAttribute('data-commit-diff-row'))).toEqual(['added', 'added'])
    expect(rows[0]!.querySelectorAll('[data-commit-diff-old-no], [data-commit-diff-new-no]')[0]!.textContent).toBe('')
    expect(rows[0]!.querySelectorAll('[data-commit-diff-old-no], [data-commit-diff-new-no]')[1]!.textContent).toBe('1')
    // 最早提交 ⇒ 下一提交禁用、上一提交可用
    expect(view.querySelector<HTMLButtonElement>('[data-commit-diff-action="next"]')!.disabled).toBe(true)
    expect(view.querySelector<HTMLButtonElement>('[data-commit-diff-action="next"]')!.getAttribute('title')).toBe(COMMIT_DIFF_DISABLED_TITLES.next)
    expect(view.querySelector<HTMLButtonElement>('[data-commit-diff-action="prev"]')!.disabled).toBe(false)
  })
})

describe('4 · 纯函数 `computeCommitFileDiff` / 状态文案', () => {
  it('普通修改：上下文 3 行、行号两侧对齐、sign 与 header 正确', () => {
    const result = computeCommitFileDiff('a\nb\nc\nd\ne\nf\ng\n', 'a\nb\nc\nd\nE\nf\ng\n')
    expect(result.added).toBe(1)
    expect(result.deleted).toBe(1)
    expect(result.hunks.length).toBe(1)
    const hunk = result.hunks[0]!
    expect(hunk.header).toBe('@@ -2,6 +2,6 @@')
    expect(hunk.oldStart).toBe(2)
    expect(hunk.oldCount).toBe(6)
    expect(hunk.newStart).toBe(2)
    expect(hunk.newCount).toBe(6)
    expect(hunk.rows.map(r => `${r.sign}:${r.oldNo ?? ''}:${r.newNo ?? ''}:${r.text}`)).toEqual([
      ' :2:2:b',
      ' :3:3:c',
      ' :4:4:d',
      '−:5::e',
      '+::5:E',
      ' :6:6:f',
      ' :7:7:g',
    ])
  })

  it('根提交（改前为空）⇒ 纯新增 hunk；删除（改后为空）⇒ 纯删除 hunk', () => {
    const added = computeCommitFileDiff('', 'x\ny\n')
    expect(added.added).toBe(2)
    expect(added.deleted).toBe(0)
    expect(added.hunks.length).toBe(1)
    expect(added.hunks[0]!.header).toBe('@@ -0,0 +1,2 @@')
    expect(added.hunks[0]!.rows.map(r => `${r.kind}:${r.newNo}:${r.text}`)).toEqual(['added:1:x', 'added:2:y'])
    const removed = computeCommitFileDiff('x\ny\n', '')
    expect(removed.added).toBe(0)
    expect(removed.deleted).toBe(2)
    expect(removed.hunks[0]!.header).toBe('@@ -1,2 +0,0 @@')
    expect(removed.hunks[0]!.rows.map(r => `${r.kind}:${r.oldNo}:${r.sign}:${r.text}`)).toEqual(['removed:1:−:x', 'removed:2:−:y'])
  })

  it('相隔较远的改动切成两个 hunk（上下文 3 行）；无改动返回 0 个 hunk', () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
    const afterLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
    afterLines[1] = 'changed two'
    afterLines[19] = 'changed twenty'
    const result = computeCommitFileDiff(before, `${afterLines.join('\n')}\n`)
    expect(result.hunks.length).toBe(2)
    expect(result.added).toBe(2)
    expect(result.deleted).toBe(2)
    expect(result.hunks[0]!.oldStart).toBe(1)
    expect(result.hunks[0]!.oldCount).toBe(5)
    expect(result.hunks[1]!.oldStart).toBe(17)
    expect(result.hunks[1]!.oldCount).toBe(4)
    // 完全一致 ⇒ 无 hunk
    expect(computeCommitFileDiff('same\n', 'same\n')).toEqual({ hunks: [], added: 0, deleted: 0 })
  })

  it('状态文案映射与 stat 文案（`+2 −0 · 已修改`，减号 U+2212）', () => {
    expect(commitFileStatusLabel('M')).toBe('已修改')
    expect(commitFileStatusLabel('A')).toBe('新增')
    expect(commitFileStatusLabel('D')).toBe('已删除')
    expect(commitFileStatusLabel('R100')).toBe('已重命名')
    expect(commitFileStatusLabel('C75')).toBe('已复制')
    expect(commitFileStatusLabel('T')).toBe('类型变更')
    expect(commitFileStatusLabel('')).toBe('已变更')
    expect(commitFileStatText(2, 0, 'M')).toBe('+2 −0 · 已修改')
    expect(commitFileStatText(0, 1, 'D')).toBe('+0 −1 · 已删除')
  })
})

describe('5 · 源码守卫（CSS 全 r0 / 写门禁表 / 既有守卫不破）', () => {
  it('`.commitDiff*` CSS 全部 border-radius: 0；关键尺寸 / 颜色逐值对齐 `.pen`', () => {
    const blocks = [...editorCss.matchAll(/\.commitDiff[\w-]*\s*\{([^}]*)\}/g)].map(m => m[1])
    expect(blocks.length).toBeGreaterThan(30)
    for (const block of blocks) {
      const radii = [...block.matchAll(/border-radius\s*:\s*([^;]+);/g)].map(m => m[1].trim())
      for (const radius of radii) {
        expect(radius === '0' || radius === '0px', `出现非零圆角 ${radius}`).toBe(true)
      }
    }
    const blockOf = (selector: string): string => editorCss.match(new RegExp(`\\.${selector}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
    expect(blockOf('commitDiffView')).toMatch(/position:\s*absolute/)
    expect(blockOf('commitDiffView')).toMatch(/inset:\s*0/)
    expect(blockOf('commitDiffView')).toMatch(/z-index:\s*24/)
    expect(editorCss).toMatch(/\.mainRowScmOpen\s*>\s*\.commitDiffView\s*\{[^}]*visibility:\s*visible/)
    expect(editorCss).toMatch(/\.mainRowCommitDiffOpen\s*>\s*\.graphView\s*\{[^}]*display:\s*none/)
    // 稿面尺寸逐值：头 h36 / summary pad 12 / file-head h34 / hunk-head h28 / row h24
    expect(blockOf('commitDiffHead')).toMatch(/height:\s*36px/)
    expect(blockOf('commitDiffHead')).toMatch(/padding:\s*0 12px/)
    expect(blockOf('commitDiffHead')).toMatch(/gap:\s*8px/)
    expect(blockOf('commitDiffSummary')).toMatch(/padding:\s*12px/)
    expect(blockOf('commitDiffSummary')).toMatch(/gap:\s*10px/)
    expect(blockOf('commitDiffFileHead')).toMatch(/height:\s*34px/)
    expect(blockOf('commitDiffFileHead')).toMatch(/padding:\s*0 12px/)
    expect(blockOf('commitDiffHunkHead')).toMatch(/height:\s*28px/)
    expect(blockOf('commitDiffHunkHead')).toMatch(/gap:\s*6px/)
    expect(blockOf('commitDiffRow')).toMatch(/height:\s*24px/)
    expect(blockOf('commitDiffRow')).toMatch(/gap:\s*8px/)
    expect(blockOf('commitDiffRow')).toMatch(/padding:\s*0 12px/)
    expect(blockOf('commitDiffRowAdd')).toMatch(/background:\s*#5FD3A614/)
    expect(blockOf('commitDiffRowDel')).toMatch(/background:\s*#FF7B6E14/)
    expect(blockOf('commitDiffLn')).toMatch(/width:\s*22px/)
    expect(blockOf('commitDiffSign')).toMatch(/width:\s*10px/)
    expect(blockOf('commitDiffFileDir')).toMatch(/width:\s*56px/)
    expect(blockOf('commitDiffChip')).toMatch(/height:\s*22px/)
    expect(blockOf('commitDiffActBtn')).toMatch(/height:\s*26px/)
    expect(blockOf('commitDiffHint')).toMatch(/min-height:\s*30px/)
    // 字体：标题 12.5/600、file 名 12/600、stat 10.5 Mono、行号 10.5、sign 11、code 11.5
    expect(blockOf('commitDiffTitle')).toMatch(/font-size:\s*calc\(12\.5px/)
    expect(blockOf('commitDiffFileName')).toMatch(/font-size:\s*calc\(12px/)
    expect(blockOf('commitDiffStat')).toMatch(/font-size:\s*calc\(10\.5px/)
    expect(blockOf('commitDiffCode')).toMatch(/font-size:\s*calc\(11\.5px/)
    // visual-tokens 守门仍然只有 2 处 999px
    const cssNoComments = editorCss.replace(/\/\*[\s\S]*?\*\//g, '')
    const nonZero = [...cssNoComments.matchAll(/border-radius\s*:\s*([^;]+);/g)].map(m => m[1].replace('!important', '').trim()).filter(v => v !== '0' && v !== '0px')
    expect(nonZero).toEqual(['999px', '999px'])
  })

  it('写门禁表不含只读的 `commitFileDiff`（全只读 ⇒ 不改表）', () => {
    const line = gateTs.match(/gitCore:\s*\[([^\]]*)\]/)?.[1] ?? ''
    expect(line).not.toContain("'commitFileDiff'")
    expect(gateTs).not.toContain('commitFileDiff')
    // 既有写方法仍在表内
    expect(line).toContain("'stageFiles'")
    expect(line).toContain("'switchBranchSafe'")
  })

  it('路由条件挂在 S12 之后（既有 S14 / S15 守卫断言不破）；组件源码守卫；前端 RPC 封装', () => {
    // 既有守卫（逐条保持原样）
    expect(editorTsx).toMatch(/scmOpen && lineStage !== null && \(\s*<LineStageView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && \(\s*<SourceControlView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && branchOpen && \(\s*<BranchView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && graphOpen && \(\s*<GraphView/)
    expect(editorTsx).toMatch(/onOpenBranches: \(\): void => \{ setBranchSwitchError\(null\); setBranchOpen\(true\) \}/)
    // 新增：S18 路由条件 + 隐藏上一视图的 class
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && graphOpen && commitDiffHash !== null && \(\s*<CommitDiffView/)
    expect(editorTsx).toMatch(/css\.mainRowCommitDiffOpen/)
    expect(editorTsx).toMatch(/fetchCommitFileDiff/)
    // GraphView：「查看 diff」不再读停用表；文件行接 onOpenCommitDiff
    const graphCode = graphTsx.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(graphCode).not.toContain('GRAPH_DISABLED_TITLES.openDiff')
    expect(graphCode).toContain('onOpenCommitDiff')
    expect(graphCode).toContain('data-graph-action="open-diff"')
    // CommitDiffView：不直接发 RPC / 不做任何写操作
    const commitDiffCode = commitDiffTsx.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(commitDiffCode).not.toMatch(/fetch\(/)
    expect(commitDiffCode).not.toMatch(/gitCore\//)
    expect(commitDiffCode).not.toMatch(/stageFiles|unstageFiles|commitStaged|discardChanges|stageLines|unstageLines/)
    expect(commitDiffCode).not.toMatch(/stash/i)
    expect(commitDiffCode).not.toMatch(/blame/i)
    expect(typeof CommitDiffView).toBe('function')
    expect(COMMIT_DIFF_DISABLED_TITLES.cherryPick).toContain('尚未接入')
    expect(COMMIT_DIFF_DISABLED_TITLES.revert).toContain('尚未接入')
    // 前端 RPC 封装：只读 endpoint + 三参（path / hash / file），且不 trim before/after
    expect(gitStatusTs).toContain("const endpoint = 'gitCore/commitFileDiff'")
    expect(gitStatusTs).toMatch(/fetchCommitFileDiff[\s\S]*?path: projectRoot, hash, file/)
    expect(gitStatusTs).toMatch(/before: typeof value\.before === 'string' \? value\.before : ''/)
  })

  it('渲染与交互过程零 console 错误', async () => {
    const errors: unknown[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args) })
    await mount()
    await openSourceControl()
    await openGraph()
    await openCommitDiff()
    await clickNext()
    const view = container.querySelector<HTMLElement>('[data-commit-diff-view]')!
    await act(async () => {
      view.querySelector<HTMLButtonElement>('[data-commit-diff-file-head="src/a.ts"]')!.click()
      await new Promise(r => setTimeout(r, 30))
    })
    expect(errors).toEqual([])
    spy.mockRestore()
  })
})
