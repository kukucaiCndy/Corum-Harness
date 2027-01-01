// @vitest-environment jsdom
/**
 * Git 线第六阶段「变更图谱（S12 `Wxgy4` / `Frmwy`）」回归网：
 * 1. 入口：S8 头部「变更图谱」钮 / 最近提交区 history 钮 / 快速打开命令 `Git：打开变更图谱` ⇒
 *    进入 `[data-graph-view]`（826 全宽独占覆盖层；S8 仍在 DOM 但被 `.mainRowGraphOpen` 隐藏）；
 * 2. 表格结构：表头列（图谱 54 / 提交说明 fill / 时间 78 / 作者 78 / 提交 54 / act 22）+ 行 h40；
 * 3. 泳道算法（纯函数）：线性 / 分叉 / 合并 / 合并点（多泳道汇合）/ outLanes / inLanes / through；
 * 4. 泳道渲染：54px 列内 SVG（线宽 2 / 节点 r4 / 合并节点描边 / HEAD 强调色 / 曲线入出边）；
 * 5. 引用标记与 HEAD 标识：HEAD 徽标唯一、分支 / 远程 / 标签 chip、`origin/HEAD` 被排除；
 * 6. 点提交行 ⇒ 选中（`$glass-3`）+ 底部 detail h160 展示该提交信息 + 文件列表；
 * 7. 筛选（搜索 / 全部 / 当前分支 / 含标签）与计数 `N / M`；
 * 8. 返回钮回源代码管理；
 * 9. 源码守卫：CSS 全 r0；写门禁表**不含**只读的 `commitGraph` / `commitDetail`；S14 守卫断言不破。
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
const { GraphView, GRAPH_DISABLED_TITLES } = await import('../src/client/editor/GraphView.tsx')
const graphModel = await import('../src/client/editor/commit-graph.ts')

const editorCss = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8')
const editorTsx = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.tsx'), 'utf8')
const graphTsx = readFileSync(join(process.cwd(), 'src/client/editor/GraphView.tsx'), 'utf8')
const gateTs = readFileSync(join(process.cwd(), 'src/host/default-session-directory-gate.ts'), 'utf8')
const quickPickTs = readFileSync(join(process.cwd(), 'src/client/editor/quick-pick.ts'), 'utf8')

/** 图谱夹具（与 host `commitGraph` 同形）：合并 + 分叉 + 标签 + HEAD + 远程分支。 */
const GRAPH_COMMITS = [
  {
    hash: 'm000001', shortHash: 'm000001', parents: ['m000002', 'f000002'],
    subject: 'Merge feat/x into main', author: 'test', relativeDate: '1 分钟前',
    refs: { branches: ['main'], remoteBranches: ['origin/main'], tags: [], isHead: true },
  },
  {
    hash: 'f000002', shortHash: 'f000002', parents: ['f000001'],
    subject: 'feat: two', author: 'test', relativeDate: '2 分钟前',
    refs: { branches: ['feat/x'], remoteBranches: [], tags: ['v2.0'], isHead: false },
  },
  {
    hash: 'm000002', shortHash: 'm000002', parents: ['b000000'],
    subject: 'main: advance', author: 'test', relativeDate: '3 分钟前',
    refs: { branches: [], remoteBranches: [], tags: ['v1.0'], isHead: false },
  },
  {
    hash: 'f000001', shortHash: 'f000001', parents: ['b000000'],
    subject: 'feat: one', author: 'test', relativeDate: '4 分钟前',
    refs: { branches: [], remoteBranches: [], tags: [], isHead: false },
  },
  {
    hash: 'b000000', shortHash: 'b000000', parents: [],
    subject: 'init', author: 'test', relativeDate: '5 分钟前',
    refs: { branches: [], remoteBranches: [], tags: [], isHead: false },
  },
]

const GRAPH_FIXTURE = { isRepo: true, headExists: true, commits: GRAPH_COMMITS }

/** 提交详情夹具（按 hash 给文件列表；与 host `commitDetail` 同形）。 */
const DETAIL_FIXTURES: Record<string, Record<string, unknown>> = {
  m000001: {
    success: true, hash: 'm000001', shortHash: 'm000001', parents: ['m000002', 'f000002'],
    author: 'test', date: '2026-12-31 10:05', subject: 'Merge feat/x into main',
    files: [{ status: 'A', path: 'f1.txt' }, { status: 'A', path: 'f2.txt' }],
  },
  f000002: {
    success: true, hash: 'f000002', shortHash: 'f000002', parents: ['f000001'],
    author: 'test', date: '2026-12-31 10:04', subject: 'feat: two',
    files: [{ status: 'A', path: 'src/feature2.txt' }],
  },
}

const SCM_FILES = [{ path: 'src/both.ts', status: 'MM', staged: 'M', unstaged: 'M', added: 1, deleted: 0 }]
const SCM_COMMITS = [{ hash: 'm000001', subject: 'Merge feat/x into main', author: 'test', relativeDate: '1 分钟前' }]

let graphFixture: Record<string, unknown> = structuredClone(GRAPH_FIXTURE)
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
        local: [{ name: 'main', current: true, shortHash: 'm000001', lastCommitRelative: '1 分钟前', upstream: 'origin/main', ahead: 1, behind: 0 }],
        remote: [{ name: 'origin/main', shortHash: 'm000001', lastCommitRelative: '1 分钟前' }],
      } } }) }
    }
    if (u.includes('/api/gitCore/commitGraph')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: graphFixture } }) }
    }
    if (u.includes('/api/gitCore/commitDetail')) {
      const hash = String(args.hash ?? '')
      const value = DETAIL_FIXTURES[hash] ?? {
        success: false, error: '读取提交详情失败', hash: '', shortHash: '', parents: [], author: '', date: '', subject: '', files: [],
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
  graphFixture = structuredClone(GRAPH_FIXTURE)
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
  expect(btn!.disabled).toBe(false)
  await act(async () => {
    btn!.click()
    await new Promise(r => setTimeout(r, 80))
  })
}

describe('1 · 入口与 826 全宽独占', () => {
  it('S8 头部「变更图谱」钮可点 ⇒ `[data-graph-view]` 出现；`.mainRowGraphOpen` 挂上；S8 DOM 保留（被隐藏）；返回钮回源代码管理', async () => {
    await mount()
    await openSourceControl()
    expect(container.querySelector('[data-source-control-view]')).not.toBeNull()
    await openGraph()
    const view = container.querySelector<HTMLElement>('[data-graph-view]')!
    expect(view).not.toBeNull()
    expect(view.closest('[class*="mainRow"]')).not.toBeNull()
    expect(container.querySelector('[class*="mainRowGraphOpen"]')).not.toBeNull()
    // S8 仍在 DOM 里但被 CSS 隐藏（`.mainRowGraphOpen > .scmView { display:none }`）
    expect(container.querySelector('[data-source-control-view]')).not.toBeNull()
    // 头 `TIqoF`：arrow-left 返回钮 + 标题「变更图谱」+ 分支 chip + 刷新 / 更多
    const back = view.querySelector<HTMLButtonElement>('[data-graph-back]')!
    expect(back.getAttribute('aria-label')).toBe('返回源代码管理')
    expect(back.querySelector('svg.lucide-arrow-left')).not.toBeNull()
    expect(view.querySelector('[data-graph-head]')!.textContent).toContain('变更图谱')
    expect(view.querySelector('[data-graph-head-chip]')!.textContent).toContain('main · 5 条提交')
    expect(view.querySelector<HTMLButtonElement>('[data-graph-action="refresh"]')!.disabled).toBe(false)
    const more = view.querySelector<HTMLButtonElement>('[data-graph-action="more"]')!
    expect(more.disabled).toBe(true)
    expect(more.getAttribute('title')).toBe(GRAPH_DISABLED_TITLES.more)
    // 返回源代码管理
    await act(async () => {
      back.click()
      await new Promise(r => setTimeout(r, 50))
    })
    expect(container.querySelector('[data-graph-view]')).toBeNull()
    expect(container.querySelector('[data-source-control-view]')).not.toBeNull()
    expect(container.querySelector('[class*="mainRowGraphOpen"]')).toBeNull()
  })

  it('最近提交区的 history 钮也进入变更图谱（S12 同一个入口）', async () => {
    await mount()
    await openSourceControl()
    const btn = container.querySelector<HTMLButtonElement>('[data-scm-action="history"]')!
    expect(btn.disabled).toBe(false)
    await act(async () => {
      btn.click()
      await new Promise(r => setTimeout(r, 80))
    })
    expect(container.querySelector('[data-graph-view]')).not.toBeNull()
  })

  it('★ 快速打开命令 `Git：打开变更图谱` 已放出：出现在命令列表里，点击打开变更图谱', async () => {
    await mount()
    const editorTarget = container.querySelector<HTMLElement>('[data-code-editor-column]')!
    editorTarget.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', code: 'KeyP', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }))
    await act(async () => { await new Promise(r => setTimeout(r, 40)) })
    const overlay = container.querySelector<HTMLElement>('[data-quick-pick]')!
    expect(overlay).not.toBeNull()
    const items = Array.from(container.querySelectorAll<HTMLElement>('[data-qp-kind="command"]'))
    const gitItem = items.find(el => el.textContent?.includes('Git：打开变更图谱'))
    expect(gitItem).toBeTruthy()
    expect(gitItem!.getAttribute('data-qp-command')).toBe('git.open-graph')
    expect(gitItem!.textContent).toContain('命令 · 源代码管理')
    expect(gitItem!.textContent).toContain('⇧⌘G')
    await act(async () => {
      gitItem!.click()
      await new Promise(r => setTimeout(r, 80))
    })
    expect(container.querySelector('[data-quick-pick]')).toBeNull()
    expect(container.querySelector('[data-graph-view]')).not.toBeNull()
    const call = chrome.calls.find(c => c.method === 'gitCore/commitGraph')
    expect(call).toBeTruthy()
    expect(call!.args).toEqual({ path: '/proj' })
  })

  it('`⇧⌘G` 快捷键也在编辑器作用域内打开变更图谱', async () => {
    await mount()
    const editorTarget = container.querySelector<HTMLElement>('[data-code-editor-column]')!
    await act(async () => {
      editorTarget.dispatchEvent(new KeyboardEvent('keydown', { key: 'G', code: 'KeyG', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }))
      await new Promise(r => setTimeout(r, 80))
    })
    expect(container.querySelector('[data-graph-view]')).not.toBeNull()
  })
})

describe('2 · 表格结构（不是自由画布）与行高', () => {
  it('表头 6 个列位（图谱 / 提交说明 / 时间 / 作者 / 提交 / act）+ 5 行提交；选中行是 `$glass-3`', async () => {
    await mount()
    await openSourceControl()
    await openGraph()
    const view = container.querySelector<HTMLElement>('[data-graph-view]')!
    const cols = Array.from(view.querySelectorAll<HTMLElement>('[data-graph-table-head] [data-graph-col]')).map(el => el.getAttribute('data-graph-col'))
    expect(cols).toEqual(['graph', 'subject', 'time', 'author', 'hash', 'act'])
    expect(view.querySelector('[data-graph-col="graph"]')!.textContent).toBe('图谱')
    const rows = Array.from(view.querySelectorAll<HTMLElement>('[data-graph-row]'))
    expect(rows.length).toBe(5)
    // 默认选中 HEAD（merge 提交）
    expect(rows[0]!.getAttribute('data-graph-selected')).toBe('true')
    expect(rows[0]!.getAttribute('data-graph-row')).toBe('m000001')
    // 行内列读数对照夹具
    expect(rows[0]!.querySelector('[data-graph-msg]')!.textContent).toBe('Merge feat/x into main')
    expect(rows[0]!.querySelector('[data-graph-time]')!.textContent).toBe('1 分钟前')
    expect(rows[0]!.querySelector('[data-graph-author]')!.textContent).toBe('test')
    expect(rows[0]!.querySelector('[data-graph-hash]')!.textContent).toBe('m000001')
    // CSS 挖暗：行 h40 / 图谱列 54 / 时间·作者 78 / 提交 54 / act 22 / detail 160
    const css = editorCss
    const rowBlock = css.match(/\.graphRow\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(rowBlock).toMatch(/height:\s*40px/)
    expect(rowBlock).toMatch(/gap:\s*8px/)
    expect(rowBlock).toMatch(/padding:\s*0 12px/)
    expect(css.match(/\.graphColGraph\s*\{([^}]*)\}/)?.[1] ?? '').toMatch(/width:\s*54px/)
    expect(css.match(/\.graphColTime\s*\{([^}]*)\}/)?.[1] ?? '').toMatch(/width:\s*78px/)
    expect(css.match(/\.graphColAuthor\s*\{([^}]*)\}/)?.[1] ?? '').toMatch(/width:\s*78px/)
    expect(css.match(/\.graphColHash\s*\{([^}]*)\}/)?.[1] ?? '').toMatch(/width:\s*54px/)
    expect(css.match(/\.graphColAct\s*\{([^}]*)\}/)?.[1] ?? '').toMatch(/width:\s*22px/)
    expect(css.match(/\.graphDetail\s*\{([^}]*)\}/)?.[1] ?? '').toMatch(/height:\s*160px/)
    expect(css.match(/\.graphRowSelected\s*\{([^}]*)\}/)?.[1] ?? '').toMatch(/background:\s*var\(--corum-glass-3\)/)
  })
})

describe('3 · 泳道算法（与指挥规格逐条对照）', () => {
  it('线性历史：单泳道，每步 lane 0；父提交落在同一泳道；根提交无出边', () => {
    const linear = [
      { hash: 'C', shortHash: 'C', parents: ['B'], subject: '', author: '', relativeDate: '', refs: { branches: [], remoteBranches: [], tags: [], isHead: true } },
      { hash: 'B', shortHash: 'B', parents: ['A'], subject: '', author: '', relativeDate: '', refs: { branches: [], remoteBranches: [], tags: [], isHead: false } },
      { hash: 'A', shortHash: 'A', parents: [], subject: '', author: '', relativeDate: '', refs: { branches: [], remoteBranches: [], tags: [], isHead: false } },
    ]
    const { rows, maxActiveLanes } = graphModel.computeCommitLanes(linear)
    expect(rows.map(r => r.lane)).toEqual([0, 0, 0])
    expect(rows[0]).toMatchObject({ hash: 'C', inLanes: [], outLanes: [0], isMerge: false, isMergePoint: false })
    expect(rows[1]).toMatchObject({ hash: 'B', inLanes: [0], outLanes: [0] })
    expect(rows[2]).toMatchObject({ hash: 'A', inLanes: [0], outLanes: [], throughLanes: [] })
    expect(maxActiveLanes).toBe(1)
  })

  it('★ 分叉 + 合并：合并提交 parents 2 个 → 第 2 个 parent 占新泳道；两条泳道在 base 汇合（inLanes [0,1]，lane=0）', () => {
    const { rows, maxActiveLanes } = graphModel.computeCommitLanes(GRAPH_COMMITS)
    const byHash = new Map(rows.map(r => [r.hash, r]))
    // merge：lane 0；出边 = 第 1 父留 lane 0 + 第 2 父起 lane 1
    expect(byHash.get('m000001')).toMatchObject({ lane: 0, inLanes: [], outLanes: [0, 1], isMerge: true, isMergePoint: false })
    // feat/x 两支：lane 1
    expect(byHash.get('f000002')).toMatchObject({ lane: 1, inLanes: [1], outLanes: [1], throughLanes: [0], isMerge: false })
    // main 线：lane 0，但 lane 1 正在等 f000001 ⇒ throughLanes [1]
    expect(byHash.get('m000002')).toMatchObject({ lane: 0, inLanes: [0], outLanes: [0], throughLanes: [1] })
    expect(byHash.get('f000001')).toMatchObject({ lane: 1, inLanes: [1], outLanes: [1], throughLanes: [0] })
    // base：两条泳道汇合到 lane 0（最小下标），inLanes [0,1]，之后两条泳道都空闲
    expect(byHash.get('b000000')).toMatchObject({ lane: 0, inLanes: [0, 1], outLanes: [], isMerge: false, isMergePoint: true, throughLanes: [] })
    expect(maxActiveLanes).toBe(2)
  })

  it('多分支（3 条泳道）与「无等待泳道 ⇒ 取最小空闲 / 没有就 append」；parent 复用已有等待泳道', () => {
    const multi = [
      { hash: 'M', shortHash: 'M', parents: ['P1', 'P2', 'P3'], subject: '', author: '', relativeDate: '', refs: { branches: [], remoteBranches: [], tags: [], isHead: true } },
      { hash: 'P1', shortHash: 'P1', parents: ['B'], subject: '', author: '', relativeDate: '', refs: { branches: [], remoteBranches: [], tags: [], isHead: false } },
      { hash: 'P2', shortHash: 'P2', parents: ['B'], subject: '', author: '', relativeDate: '', refs: { branches: [], remoteBranches: [], tags: [], isHead: false } },
      { hash: 'P3', shortHash: 'P3', parents: ['B'], subject: '', author: '', relativeDate: '', refs: { branches: [], remoteBranches: [], tags: [], isHead: false } },
      { hash: 'B', shortHash: 'B', parents: [], subject: '', author: '', relativeDate: '', refs: { branches: [], remoteBranches: [], tags: [], isHead: false } },
    ]
    const { rows, maxActiveLanes } = graphModel.computeCommitLanes(multi)
    const byHash = new Map(rows.map(r => [r.hash, r]))
    // 三条分支 = 3 条泳道（octopus 合并：parents.length=3）
    expect(byHash.get('M')).toMatchObject({ lane: 0, outLanes: [0, 1, 2], isMerge: true })
    expect(byHash.get('P1')!.lane).toBe(0)
    expect(byHash.get('P2')!.lane).toBe(1)
    expect(byHash.get('P3')!.lane).toBe(2)
    // 三者都以 B 为父 ⇒ B 汇聚三条入边到 lane 0
    expect(byHash.get('B')).toMatchObject({ lane: 0, inLanes: [0, 1, 2], outLanes: [], isMergePoint: true })
    expect(maxActiveLanes).toBe(3)
    // 独立尖端（无等待泳道）：取最小下标空闲槽（P3 结束后 lane 2 空闲）
    const twoHeads = [
      { hash: 'H1', shortHash: 'H1', parents: [], subject: '', author: '', relativeDate: '', refs: { branches: [], remoteBranches: [], tags: [], isHead: false } },
      { hash: 'H2', shortHash: 'H2', parents: [], subject: '', author: '', relativeDate: '', refs: { branches: [], remoteBranches: [], tags: [], isHead: false } },
    ]
    expect(graphModel.computeCommitLanes(twoHeads).rows.map(r => r.lane)).toEqual([0, 0])
  })

  it('几何常量：54px 列 / 行高 40 / 泳道间距 10 / 首泳道中心 12 / 最多 5 条 / 节点半径 4（合并 4.5）', () => {
    expect(graphModel.GRAPH_CELL_WIDTH).toBe(54)
    expect(graphModel.GRAPH_ROW_HEIGHT).toBe(40)
    expect(graphModel.LANE_SPACING).toBe(10)
    expect(graphModel.LANE_FIRST_CENTER_X).toBe(12)
    expect(graphModel.MAX_LANES).toBe(5)
    expect(graphModel.NODE_RADIUS).toBe(4)
    expect(graphModel.MERGE_NODE_RADIUS).toBe(4.5)
    expect([0, 1, 4, 9].map(graphModel.laneCenterX)).toEqual([12, 22, 52, 52])
  })

  it('排序与引用过滤：sortCurrentFirst 当前分支排最前；filterGraphCommits 三模式 + 搜索', () => {
    expect(graphModel.sortCurrentFirst(['docs/y', 'main', 'feat/x'], 'main')).toEqual(['main', 'docs/y', 'feat/x'])
    // 当前分支可达：HEAD=merge ⇒ 沿 parents 回溯覆盖全部 5 条
    expect(graphModel.reachableFromHead(GRAPH_COMMITS).size).toBe(5)
    expect(graphModel.filterGraphCommits(GRAPH_COMMITS, 'tagged', '').map(c => c.hash)).toEqual(['f000002', 'm000002'])
    expect(graphModel.filterGraphCommits(GRAPH_COMMITS, 'all', 'feat').map(c => c.hash)).toEqual(['m000001', 'f000002', 'f000001'])
    expect(graphModel.filterGraphCommits(GRAPH_COMMITS, 'all', 'feat/x').map(c => c.hash)).toEqual(['m000001'])
    expect(graphModel.filterGraphCommits(GRAPH_COMMITS, 'all', 'test').length).toBe(5)
  })
})

describe('4 · 泳道渲染（54px 列内 SVG）', () => {
  it('行泳道号、节点 lane、合并节点样式、HEAD 强调色、入边出边与贯穿线都在', async () => {
    await mount()
    await openSourceControl()
    await openGraph()
    const view = container.querySelector<HTMLElement>('[data-graph-view]')!
    const rowOf = (hash: string): HTMLElement => view.querySelector<HTMLElement>(`[data-graph-row="${hash}"]`)!
    // 泳道号写进行属性
    expect(rowOf('m000001').getAttribute('data-graph-lane')).toBe('0')
    expect(rowOf('f000002').getAttribute('data-graph-lane')).toBe('1')
    expect(rowOf('m000002').getAttribute('data-graph-lane')).toBe('0')
    expect(rowOf('f000001').getAttribute('data-graph-lane')).toBe('1')
    expect(rowOf('b000000').getAttribute('data-graph-lane')).toBe('0')
    // 合并提交 = 2 parents ⇒ 行上有 merge 标记 + 节点是描边样式（9×9 口径 r=4.5）
    expect(rowOf('m000001').getAttribute('data-graph-merge')).toBe('true')
    const mergeNode = rowOf('m000001').querySelector<SVGCircleElement>('[data-graph-node]')!
    expect(mergeNode.getAttribute('r')).toBe('4.5')
    expect(mergeNode.getAttribute('data-graph-merge-node')).toBe('true')
    expect(mergeNode.getAttribute('data-graph-head-node')).toBe('true')
    expect(mergeNode.getAttribute('cx')).toBe('12')
    // 普通节点 r=4；feat 分支节点在 lane 1 (=22)
    const featNode = rowOf('f000002').querySelector<SVGCircleElement>('[data-graph-node]')!
    expect(featNode.getAttribute('r')).toBe('4')
    expect(featNode.getAttribute('cx')).toBe('22')
    // 合并提交的出边：第 1 父直下 + 第 2 父曲线（out-curve）
    const mergeCanvas = rowOf('m000001').querySelector<SVGElement>('[data-graph-canvas]')!
    expect(mergeCanvas.querySelectorAll('[data-graph-line="out"]').length).toBe(1)
    expect(mergeCanvas.querySelectorAll('[data-graph-line="out-curve"]').length).toBe(1)
    // feat 线的穿过行：m000002 有 through lane 1 的竖线
    const mainCanvas = rowOf('m000002').querySelector<SVGElement>('[data-graph-canvas]')!
    const through = mainCanvas.querySelector<SVGRectElement>('[data-graph-line="through"]')!
    expect(through.getAttribute('data-graph-line-lane')).toBe('1')
    // base 汇合点：一条入边直线 + 一条入边曲线 + merge-point 标记
    expect(rowOf('b000000').getAttribute('data-graph-merge-point')).toBe('true')
    const baseCanvas = rowOf('b000000').querySelector<SVGElement>('[data-graph-canvas]')!
    expect(baseCanvas.querySelectorAll('[data-graph-line="in"]').length).toBe(1)
    expect(baseCanvas.querySelectorAll('[data-graph-line="in-curve"]').length).toBe(1)
    // CSS：线宽 2 / 节点半径常量、泳道色 token 存在、暗色覆盖存在
    const css = editorCss
    expect(css).toMatch(/\.graphCanvas\s*\{[^}]*width:\s*54px[^}]*height:\s*40px/)
    expect(css).toMatch(/\.graphLane0\s*\{\s*color:\s*var\(--corum-file-img,\s*#15803D\)/)
    expect(css).toMatch(/\.graphLane1\s*\{\s*color:\s*var\(--corum-file-jsx,\s*#B84A12\)/)
    expect(css).toMatch(/\.graphLane2\s*\{\s*color:\s*var\(--corum-file-violet,\s*#6D28D9\)/)
    expect(css).toMatch(/\.graphLaneHead\s*\{\s*color:\s*var\(--corum-brand-accent\)/)
    expect(css).toMatch(/body\[data-ds-dark-theme\]\s+\.graphLane0\s*\{\s*color:\s*var\(--corum-file-img,\s*#5FD3A6\)/)
  })
})

describe('5 · 引用标记与 HEAD 标识', () => {
  it('HEAD 徽标只在 HEAD 提交上；分支 / 远程 / 标签 chip 正确；`origin/HEAD` 不出现', async () => {
    await mount()
    await openSourceControl()
    await openGraph()
    const view = container.querySelector<HTMLElement>('[data-graph-view]')!
    const rowOf = (hash: string): HTMLElement => view.querySelector<HTMLElement>(`[data-graph-row="${hash}"]`)!
    // HEAD 徽标唯一且只在 merge 行
    expect(view.querySelectorAll('[data-graph-head-badge]').length).toBe(1)
    expect(rowOf('m000001').querySelector('[data-graph-head-badge]')!.textContent).toBe('HEAD')
    // 分支 chip：main（当前分支高亮）+ origin/main
    const mainRefs = Array.from(rowOf('m000001').querySelectorAll<HTMLElement>('[data-graph-ref]'))
    expect(mainRefs.map(el => `${el.getAttribute('data-graph-ref')}:${el.getAttribute('data-graph-ref-name')}`)).toEqual([
      'branch:main',
      'remote:origin/main',
    ])
    expect(mainRefs[0]!.getAttribute('data-graph-ref-current')).toBe('true')
    // feat/x 行：分支 + 标签 v2.0
    const featRefs = Array.from(rowOf('f000002').querySelectorAll<HTMLElement>('[data-graph-ref]'))
    expect(featRefs.map(el => `${el.getAttribute('data-graph-ref')}:${el.getAttribute('data-graph-ref-name')}`)).toEqual([
      'branch:feat/x',
      'tag:v2.0',
    ])
    // 全局没有任何 origin/HEAD 引用 chip
    expect(view.textContent).not.toContain('origin/HEAD')
    // 长标签截断（20 字符 + …）
    expect(graphModel.truncateRefName('archive/closed-plugins-long-name')).toBe('archive/closed-plugi…')
  })
})

describe('6 · 选中行 + detail h160 + 文件列表', () => {
  it('★ 点提交行 ⇒ 换选中（`$glass-3`）并请求该提交详情；detail 显示标题 / 作者 / 时间 / 提交 / 父提交 / 文件列表', async () => {
    await mount()
    await openSourceControl()
    await openGraph()
    const view = container.querySelector<HTMLElement>('[data-graph-view]')!
    // 初始选中 HEAD（m000001），详情来自 commitDetail（不含文件时的兜底文案也在）
    expect(view.querySelector<HTMLElement>('[data-graph-row="m000001"]')!.getAttribute('data-graph-selected')).toBe('true')
    const detail = view.querySelector<HTMLElement>('[data-graph-detail]')!
    expect(detail).not.toBeNull()
    expect(detail.querySelector('[data-graph-detail-title]')!.textContent).toBe('Merge feat/x into main')
    expect(detail.querySelector('[data-graph-detail-author]')!.textContent).toBe('test')
    expect(detail.querySelector('[data-graph-detail-date]')!.textContent).toBe('2026-12-31 10:05')
    expect(detail.querySelector('[data-graph-detail-hash]')!.textContent).toBe('m000001')
    expect(detail.querySelector('[data-graph-detail-parents]')!.textContent).toContain('m000002')
    expect(detail.querySelector('[data-graph-detail-parents]')!.textContent).toContain('f000002')
    expect(Array.from(detail.querySelectorAll<HTMLElement>('[data-graph-detail-file]')).map(el => el.getAttribute('data-graph-detail-file'))).toEqual([
      'f1.txt',
      'f2.txt',
    ])
    // 点 feat: two 行 ⇒ 选中切换 + 详情重拉（args 带该 hash）
    chrome.calls.length = 0
    await act(async () => {
      (view.querySelector<HTMLElement>('[data-graph-row="f000002"]')!).click()
      await new Promise(r => setTimeout(r, 80))
    })
    expect(view.querySelector<HTMLElement>('[data-graph-row="f000002"]')!.getAttribute('data-graph-selected')).toBe('true')
    expect(view.querySelector<HTMLElement>('[data-graph-row="m000001"]')!.getAttribute('data-graph-selected')).toBeNull()
    const detailCall = chrome.calls.find(c => c.method === 'gitCore/commitDetail')
    expect(detailCall).toBeTruthy()
    expect(detailCall!.args).toEqual({ path: '/proj', hash: 'f000002' })
    expect(view.querySelector('[data-graph-detail-title]')!.textContent).toBe('feat: two')
    expect(view.querySelector('[data-graph-detail-date]')!.textContent).toBe('2026-12-31 10:04')
    expect(view.querySelector('[data-graph-detail-parents]')!.textContent).toContain('f000001')
    expect(Array.from(view.querySelectorAll<HTMLElement>('[data-graph-detail-file]')).map(el => el.getAttribute('data-graph-detail-file'))).toEqual([
      'src/feature2.txt',
    ])
    expect(view.querySelector('[data-graph-detail-file-status]')!.textContent).toBe('A')
    // 详情里的动作钮：「查看 diff」已接入 S18 提交 Diff（S18 阶段放开）；Cherry-pick / Revert 仍 disabled
    const openDiff = view.querySelector<HTMLButtonElement>('[data-graph-action="open-diff"]')!
    expect(openDiff.disabled).toBe(false)
    expect(openDiff.getAttribute('title')).toBe('查看该提交的 diff')
    for (const action of ['cherry-pick', 'revert']) {
      const btn = view.querySelector<HTMLButtonElement>(`[data-graph-action="${action}"]`)!
      expect(btn.disabled).toBe(true)
      expect(btn.getAttribute('title')).toBeTruthy()
    }
    // 行内 act 钮（选中行才有）
    const rowCite = view.querySelector<HTMLButtonElement>('[data-graph-action="row-cite"]')!
    expect(rowCite).not.toBeNull()
    expect(rowCite.disabled).toBe(true)
    expect(rowCite.getAttribute('title')).toBe(GRAPH_DISABLED_TITLES.rowCite)
  })
})

describe('7 · 筛选与计数', () => {
  it('搜索匹配提交说明 / 作者 / hash；三枚 chip 切换；计数 `N / M`', async () => {
    await mount()
    await openSourceControl()
    await openGraph()
    const view = container.querySelector<HTMLElement>('[data-graph-view]')!
    expect(view.querySelector('[data-graph-count]')!.textContent).toBe('5 / 5')
    // 默认「全部」高亮
    expect(view.querySelector('[data-graph-filter="all"]')!.getAttribute('data-graph-filter-active')).toBe('true')
    const input = view.querySelector<HTMLInputElement>('[data-graph-search]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'feat')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 30))
    })
    expect(Array.from(view.querySelectorAll<HTMLElement>('[data-graph-row]')).map(el => el.getAttribute('data-graph-row'))).toEqual(['m000001', 'f000002', 'f000001'])
    expect(view.querySelector('[data-graph-count]')!.textContent).toBe('3 / 5')
    // 清空搜索 + 切「含标签」
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, '')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 20))
    })
    await act(async () => {
      view.querySelector<HTMLButtonElement>('[data-graph-filter="tagged"]')!.click()
      await new Promise(r => setTimeout(r, 20))
    })
    expect(Array.from(view.querySelectorAll<HTMLElement>('[data-graph-row]')).map(el => el.getAttribute('data-graph-row'))).toEqual(['f000002', 'm000002'])
    expect(view.querySelector('[data-graph-count]')!.textContent).toBe('2 / 5')
    // 切「当前分支」：HEAD 可达全部 5 条
    await act(async () => {
      view.querySelector<HTMLButtonElement>('[data-graph-filter="current"]')!.click()
      await new Promise(r => setTimeout(r, 20))
    })
    expect(view.querySelectorAll('[data-graph-row]').length).toBe(5)
    // 无匹配文案
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'zzz-no-such-commit')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 20))
    })
    expect(view.querySelector('[data-graph-empty="no-match"]')!.textContent).toBe('没有匹配的提交')
  })
})

describe('8 · 刷新与非仓库 / 空仓库降级', () => {
  it('刷新钮重拉 `gitCore/commitGraph`（只读，无写接口调用）', async () => {
    await mount()
    await openSourceControl()
    await openGraph()
    chrome.calls.length = 0
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-graph-action="refresh"]')!.click()
      await new Promise(r => setTimeout(r, 80))
    })
    expect(chrome.calls.filter(c => c.method === 'gitCore/commitGraph').length).toBe(1)
    // 没发任何写接口
    const writes = chrome.calls.filter(c => /stageFiles|unstageFiles|commitStaged|discardChanges|stageLines|unstageLines|push|pull|switchBranch/.test(c.method))
    expect(writes).toEqual([])
  })

  it('空仓库（headExists=false / commits=[]）：表格空态「还没有提交（空仓库）」；非仓库：明确空态', async () => {
    graphFixture = { isRepo: true, headExists: false, commits: [] }
    await mount()
    await openSourceControl()
    await openGraph()
    let view = container.querySelector<HTMLElement>('[data-graph-view]')!
    expect(view.querySelector('[data-graph-empty="no-commits"]')!.textContent).toBe('还没有提交（空仓库）')
    expect(view.querySelector('[data-graph-count]')!.textContent).toBe('0 / 0')
    // 非仓库
    graphFixture = { isRepo: false, headExists: false, commits: [] }
    await mount()
    await openSourceControl()
    await openGraph()
    view = container.querySelector<HTMLElement>('[data-graph-view]')!
    expect(view.querySelector('[data-graph-empty="no-repo"]')!.textContent).toBe('当前工作区不是 git 仓库')
  })
})

describe('9 · 源码守卫（CSS 全 r0 / 写门禁表 / 既有守卫不破）', () => {
  it('`.graph*` CSS 全部 border-radius: 0（含 chip 也按 r0）；826 全宽独占覆盖层口径', () => {
    const blocks = [...editorCss.matchAll(/\.graph[\w-]*\s*\{([^}]*)\}/g)].map(m => m[1])
    expect(blocks.length).toBeGreaterThan(30)
    for (const block of blocks) {
      const radii = [...block.matchAll(/border-radius\s*:\s*([^;]+);/g)].map(m => m[1].trim())
      for (const radius of radii) {
        expect(radius === '0' || radius === '0px', `出现非零圆角 ${radius}`).toBe(true)
      }
    }
    const viewBlock = editorCss.match(/\.graphView\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(viewBlock).toMatch(/position:\s*absolute/)
    expect(viewBlock).toMatch(/inset:\s*0/)
    expect(editorCss).toMatch(/\.mainRowScmOpen\s*>\s*\.graphView\s*\{[^}]*visibility:\s*visible/)
    expect(editorCss).toMatch(/\.mainRowGraphOpen\s*>\s*\.scmView\s*\{[^}]*display:\s*none/)
    // visual-tokens 守门仍然只有 2 处 999px
    const cssNoComments = editorCss.replace(/\/\*[\s\S]*?\*\//g, '')
    const nonZero = [...cssNoComments.matchAll(/border-radius\s*:\s*([^;]+);/g)].map(m => m[1].replace('!important', '').trim()).filter(v => v !== '0' && v !== '0px')
    expect(nonZero).toEqual(['999px', '999px'])
  })

  it('写门禁表不含只读的 `commitGraph` / `commitDetail`（全只读 ⇒ 不改表）', () => {
    const line = gateTs.match(/gitCore:\s*\[([^\]]*)\]/)?.[1] ?? ''
    expect(line).not.toContain("'commitGraph'")
    expect(line).not.toContain("'commitDetail'")
    // 既有写方法仍在表内（没有被顺手删）
    expect(line).toContain("'stageFiles'")
    expect(line).toContain("'switchBranchSafe'")
  })

  it('既有 S14/S13 守卫断言不被破坏；S12 路由条件与图组件源码守卫；快速打开注释已改掉「先隐藏」', () => {
    expect(editorTsx).toMatch(/scmOpen && lineStage !== null && \(\s*<LineStageView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && \(\s*<SourceControlView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && branchOpen && \(\s*<BranchView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && graphOpen && \(\s*<GraphView/)
    expect(editorTsx).toMatch(/onOpenBranches: \(\): void => \{ setBranchSwitchError\(null\); setBranchOpen\(true\) \}/)
    expect(editorTsx).toMatch(/css\.mainRowGraphOpen/)
    expect(editorTsx).toMatch(/id === 'git\.open-graph'/)
    // 快速打开：两条注释都不再写「先隐藏」；命令项已加入
    expect(quickPickTs).not.toContain('先隐藏')
    expect(quickPickTs).toContain("id: 'git.open-graph'")
    expect(quickPickTs).toContain('Git：打开变更图谱')
    expect(quickPickTs).toContain("group: '命令 · 源代码管理'")
    // GraphView 不直接发 RPC、不做 Stash / Blame / 冲突屏（提交 Diff 已由 S18 独立组件承载）
    const graphCode = graphTsx.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(graphCode).not.toMatch(/fetch\(/)
    expect(graphCode).not.toMatch(/gitCore\//)
    expect(graphCode).not.toMatch(/stash/i)
    expect(graphCode).not.toMatch(/blame/i)
    // GraphView 暴露的组件可独立导入（供单测/后续阶段复用）
    expect(typeof GraphView).toBe('function')
    // 「查看 diff」已接入 S18（不再挂在停用钮表里）；其余停用钮仍带说明
    expect('openDiff' in GRAPH_DISABLED_TITLES).toBe(false)
    expect(GRAPH_DISABLED_TITLES.cherryPick).toContain('尚未接入')
  })

  it('渲染与交互过程零 console 错误', async () => {
    const errors: unknown[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args) })
    await mount()
    await openSourceControl()
    await openGraph()
    const view = container.querySelector<HTMLElement>('[data-graph-view]')!
    await act(async () => {
      view.querySelector<HTMLElement>('[data-graph-row="f000002"]')!.click()
      await new Promise(r => setTimeout(r, 60))
    })
    expect(errors).toEqual([])
    spy.mockRestore()
  })
})
