// @vitest-environment jsdom
/**
 * Git 线第五阶段「分支切换（S13 `mVjgJ`）」回归网：
 * 1. S8 头部分支 chip 点进分支列表（`[data-branch-view]` 826 全宽独占层）；
 * 2. 列表展示本地分支 / 远程分支 / 当前分支标识（`data-branch-*`）；
 * 3. 点击切换 ⇒ 发 `gitCore/switchBranchSafe`（本地 / 远程 `--track` 两种）；
 * 4. 切换成功 ⇒ **主动刷新三处**（源代码管理视图 / 资源管理器树 / 已打开编辑器 tab）；
 * 5. **有未提交改动时被拒绝 + 明确提示**（host 返回 dirty + error 文案）；
 * 6. 切换失败（分支不存在 / Agent 工作中）⇒ 明确报错，不静默、不刷新；
 * 7. 返回按钮回源代码管理视图；
 * 8. 源码守卫：不得出现 `--force` / `-f` 切换参数；CSS 全 r0；写门禁表含 switchBranchSafe。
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
const { BranchView, BRANCH_DISABLED_TITLES } = await import('../src/client/editor/BranchView.tsx')

const editorCss = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8')
const editorTsx = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.tsx'), 'utf8')
const branchTsx = readFileSync(join(process.cwd(), 'src/client/editor/BranchView.tsx'), 'utf8')
const gitStatusTs = readFileSync(join(process.cwd(), 'src/client/editor/git-status.ts'), 'utf8')
const gateTs = readFileSync(join(process.cwd(), 'src/host/default-session-directory-gate.ts'), 'utf8')

/** 分支总览夹具（与 host `branchOverview` 同形）：本地 3 条（main 当前 + feat/x + docs/y）、远程 2 条。 */
const BRANCH_OVERVIEW = {
  isRepo: true,
  headExists: true,
  current: 'main',
  upstream: 'origin/main',
  ahead: 1,
  behind: 0,
  local: [
    { name: 'main', current: true, shortHash: 'a91f3c2', lastCommitRelative: '3 分钟前', upstream: 'origin/main', ahead: 1, behind: 0 },
    { name: 'feat/x', current: false, shortHash: 'f4a8c6a', lastCommitRelative: '2 天前', upstream: 'origin/feat/x', ahead: 2, behind: 0 },
    { name: 'docs/y', current: false, shortHash: '9c96469', lastCommitRelative: '昨天', upstream: null, ahead: 0, behind: 0 },
  ],
  remote: [
    { name: 'origin/main', shortHash: 'a91f3c2', lastCommitRelative: '3 分钟前' },
    { name: 'origin/release/v0.9.3', shortHash: '1eb0341', lastCommitRelative: '12-18 23:22' },
  ],
}

/** 面板/提交夹具（只为让 S8 正常渲染，与分支测试无关）。 */
const SCM_FILES = [
  { path: 'src/both.ts', status: 'MM', staged: 'M', unstaged: 'M', added: 1, deleted: 0 },
  { path: 'src/staged.ts', status: 'A', staged: 'A', unstaged: '', added: 3, deleted: 0 },
]
const SCM_COMMITS = [
  { hash: 'a91f3c2', subject: '拖到最小宽度即收起资源管理器', author: 'dev', relativeDate: '3 分钟前' },
]

let overviewFixture = structuredClone(BRANCH_OVERVIEW)
let panelFixture: Record<string, unknown> = {
  isRepo: true,
  branch: 'main',
  ahead: 1,
  behind: 0,
  upstream: 'origin/main',
  stagedCount: 1,
  unstagedCount: 1,
  headExists: true,
}
/** 读盘内容（切换分支后 `readFile` 会再次被调，用这份表模拟「新分支的树」）。 */
let fileContents = new Map<string, string>([['/src/both.ts', '// main 分支的内容\n']])

/** 记录下来的 fetch 调用（写接口断言用）：method + args。 */
const chrome: { calls: { method: string; args: Record<string, unknown> }[] } = { calls: [] }

/**
 * 造一个 fetch 桩：只读 RPC 回夹具；`switchBranchSafe` 可指定失败形状。
 * @param options - `switchResult` 指定 `switchBranchSafe` 的返回（缺省成功）。
 */
function makeFetch(options: { switchResult?: Record<string, unknown> } = {}) {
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
      return { ok: true, json: async () => ({ result: { ok: true, value: panelFixture } }) }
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
      return { ok: true, json: async () => ({ result: { ok: true, value: overviewFixture } }) }
    }
    if (u.includes('/api/gitCore/switchBranchSafe')) {
      const value = options.switchResult ?? { success: true, switched: true }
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
    path,
    title,
    content,
    savedContent: content,
    language: 'typescript',
    error: null,
    externalChanged: false,
    preview: false,
  }
}

beforeEach(() => {
  localStorage.clear()
  chrome.calls.length = 0
  overviewFixture = structuredClone(BRANCH_OVERVIEW)
  panelFixture = { isRepo: true, branch: 'main', ahead: 1, behind: 0, upstream: 'origin/main', stagedCount: 1, unstagedCount: 1, headExists: true }
  fileContents = new Map<string, string>([['/src/both.ts', '// main 分支的内容\n']])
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

function makeInjected() {
  const workspace = createManualWorkspaceSource(async () => ({ ok: true }))
  workspace.select('/proj', true)
  return {
    workspace,
    // 首屏带一个已打开（未 dirty）的编辑器 tab：切分支后它必须被主动重读（不等文件监听）。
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
      listDir: async () => ({ ok: true, value: { entries: [{ name: 'src', type: 'dir' }] } }),
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: workspace,
    },
    readFile: async (path: string) => ({
      ok: true,
      value: { content: fileContents.get(path) ?? `// ${path}\n`, language: 'typescript' },
    }),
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

/** 点 S8 头部分支 chip 的分支名区进入 S13 分支管理。 */
async function openBranchView(): Promise<void> {
  const btn = container.querySelector<HTMLButtonElement>('[data-scm-action="branches"]')
  expect(btn).not.toBeNull()
  expect(btn!.disabled).toBe(false)
  await act(async () => {
    btn!.click()
    await new Promise(r => setTimeout(r, 60))
  })
}

describe('1 · 分支 chip 点击进入分支列表（S13 826 全宽独占层）', () => {
  it('S8 头部分支 chip 的分支名区是可点按钮（`data-scm-action="branches"`，aria-label=分支管理）；点击后出现 `[data-branch-view]` 且 S8 已不在 DOM', async () => {
    await mount()
    await openSourceControl()
    // 分支 chip 里有了分支管理入口（不再只是静态 span），且 ↑↓ 同步钮并列不嵌套
    const chip = container.querySelector<HTMLElement>('[data-scm-branch-chip]')!
    const branchBtn = chip.querySelector<HTMLButtonElement>('[data-scm-action="branches"]')!
    expect(branchBtn).not.toBeNull()
    expect(branchBtn.getAttribute('aria-label')).toBe('分支管理')
    expect(branchBtn.textContent).toContain('main')
    const syncBtn = chip.querySelector<HTMLButtonElement>('[data-scm-action="sync"]')!
    expect(syncBtn).not.toBeNull()
    // 两个按钮是兄弟（不嵌套 —— 避免嵌套点击歧义）
    expect(branchBtn.querySelector('[data-scm-action="sync"]')).toBeNull()
    expect(syncBtn.parentElement).toBe(branchBtn.parentElement)
    await openBranchView()
    expect(container.querySelector('[data-branch-view]')).not.toBeNull()
    // 826 全宽独占：S13 打开时 `.mainRow` 同时挂 `.mainRowScmOpen` + `.mainRowBranchOpen`
    // （后者把 S8 的 `.scmView` 藏掉，S8 的 DOM 状态保留 ⇒ 返回瞬间恢复）。
    expect(container.querySelector('[class*="mainRowBranchOpen"]')).not.toBeNull()
    expect(container.querySelector('[class*="mainRowScmOpen"]')).not.toBeNull()
    // 头 `VKOza`：arrow-left 返回钮 + 标题「分支管理」+ 统计 chip
    const back = container.querySelector<HTMLButtonElement>('[data-branch-back]')!
    expect(back.getAttribute('aria-label')).toBe('返回源代码管理')
    expect(back.querySelector('svg.lucide-arrow-left')).not.toBeNull()
    expect(container.querySelector('[data-branch-head]')!.textContent).toContain('分支管理')
    expect(container.querySelector('[data-branch-stat-text]')!.textContent).toBe('3 个本地 · 2 个远程')
  })

  it('源码守卫：S8 分支 chip 的分支名区是 button（点进 S13）；S13 路由条件含 `scmOpen && lineStage === null && branchOpen`', () => {
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && branchOpen && \(\s*<BranchView/)
    expect(editorTsx).toMatch(/onOpenBranches: \(\): void => \{ setBranchSwitchError\(null\); setBranchOpen\(true\) \}/)
    expect(editorTsx).toMatch(/<BranchView/)
    // S8/S14 的既有渲染条件保持不变（S14 回归守卫的源码断言不被破坏）
    expect(editorTsx).toMatch(/scmOpen && lineStage !== null && \(\s*<LineStageView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && \(\s*<SourceControlView/)
    // S13 打开时 `.mainRow` 挂 `.mainRowBranchOpen`（把 S8 的 `.scmView` 藏掉）
    expect(editorTsx).toMatch(/css\.mainRowBranchOpen/)
    expect(editorCss).toMatch(/\.mainRowBranchOpen\s*>\s*\.scmView\s*\{[^}]*display:\s*none/)
  })
})

describe('2 · 分支列表展示：本地 / 远程 / 当前分支标识', () => {
  it('当前分支卡片（main + 「当前」徽标 + 上游「origin/main · 领先 1 个提交 · 落后 0」）；本地分支 3 行，远程分支 2 行', async () => {
    await mount()
    await openSourceControl()
    await openBranchView()
    const view = container.querySelector<HTMLElement>('[data-branch-view]')!
    // 当前分支卡片
    const currentCard = view.querySelector<HTMLElement>('[data-branch-current]')!
    expect(currentCard.getAttribute('data-branch-current')).toBe('main')
    expect(view.querySelector('[data-branch-current-name]')!.textContent).toBe('main')
    expect(view.querySelector('[data-branch-current-badge]')!.textContent).toBe('当前')
    expect(view.querySelector('[data-branch-current-meta]')!.textContent).toBe('origin/main · 领先 1 个提交 · 落后 0')
    // 本地分支行（3 条）
    const localRows = Array.from(view.querySelectorAll<HTMLElement>('[data-branch-list="local"] [data-branch-row]'))
    expect(localRows.map(r => r.getAttribute('data-branch-row'))).toEqual(['main', 'feat/x', 'docs/y'])
    expect(view.querySelector('[data-branch-local-count]')!.textContent).toBe('本地分支 · 3')
    // 当前分支行带「当前」徽标、没有「切换」按钮
    const mainRow = localRows[0]!
    expect(mainRow.getAttribute('data-branch-is-current')).toBe('true')
    expect(mainRow.querySelector('[data-branch-badge]')!.textContent).toBe('当前')
    expect(mainRow.querySelector('[data-branch-action="switch"]')).toBeNull()
    // 非当前分支行有「切换」按钮 + meta 带短 hash / 相对时间 / ↑N ↓M
    const featRow = localRows[1]!
    expect(featRow.querySelector('[data-branch-action="switch"]')!.textContent).toContain('切换')
    expect(featRow.textContent).toContain('f4a8c6a')
    expect(featRow.textContent).toContain('2 天前')
    expect(featRow.textContent).toContain('↑2 ↓0')
    // 无上游的分支不显示 ↑↓
    const docsRow = localRows[2]!
    expect(docsRow.textContent).toContain('9c96469')
    expect(docsRow.textContent).not.toContain('↑')
    // 远程分支行（2 条）+ 「检出」按钮
    const remoteRows = Array.from(view.querySelectorAll<HTMLElement>('[data-branch-list="remote"] [data-branch-row]'))
    expect(remoteRows.map(r => r.getAttribute('data-branch-row'))).toEqual(['origin/main', 'origin/release/v0.9.3'])
    expect(view.querySelector('[data-branch-remote-count]')!.textContent).toBe('远程分支 · 2')
    expect(remoteRows[1]!.querySelector('[data-branch-action="checkout"]')!.textContent).toContain('检出')
    expect(remoteRows[1]!.textContent).toContain('1eb0341')
    // 底部提示 `BINl6`
    expect(view.querySelector('[data-branch-hint]')!.textContent).toContain('切换分支前会先处理未提交改动')
  })

  it('★ 当前分支永远排最上（即使 `for-each-ref` 字母序把它放后面）；搜索过滤后同样成立', async () => {
    // 夹具把当前分支 main 挪到最后（模拟 git 字母序）→ 渲染仍应把它排第一
    overviewFixture = {
      ...BRANCH_OVERVIEW,
      local: [
        BRANCH_OVERVIEW.local[1]!,
        BRANCH_OVERVIEW.local[2]!,
        BRANCH_OVERVIEW.local[0]!,
      ],
    }
    await mount()
    await openSourceControl()
    await openBranchView()
    const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-branch-list="local"] [data-branch-row]'))
    expect(rows.map(r => r.getAttribute('data-branch-row'))).toEqual(['main', 'feat/x', 'docs/y'])
    expect(rows[0]!.getAttribute('data-branch-is-current')).toBe('true')
  })

  it('搜索框按名字 / 短 hash 过滤本地与远程；不匹配时给「没有匹配的分支」空态', async () => {
    await mount()
    await openSourceControl()
    await openBranchView()
    const search = container.querySelector<HTMLInputElement>('[data-branch-search]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(search, 'feat')
      search.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 20))
    })
    const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-branch-row]')).map(r => r.getAttribute('data-branch-row'))
    expect(rows).toEqual(['feat/x'])
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(search, 'zzz')
      search.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 20))
    })
    expect(container.querySelector('[data-branch-empty="local"]')?.textContent).toBe('没有匹配的分支')
    expect(container.querySelector('[data-branch-empty="remote"]')?.textContent).toBe('没有匹配的分支')
  })

  it('「新建分支」与「更多」仍 disabled + title 说明缺口（本阶段不做）；非仓库给空态', async () => {
    await mount()
    await openSourceControl()
    await openBranchView()
    const create = container.querySelector<HTMLButtonElement>('[data-branch-action="create"]')!
    expect(create.disabled).toBe(true)
    expect(create.getAttribute('title')).toBe(BRANCH_DISABLED_TITLES.create)
    const more = container.querySelector<HTMLButtonElement>('[data-branch-action="more"]')!
    expect(more.disabled).toBe(true)
    expect(more.getAttribute('title')).toBe(BRANCH_DISABLED_TITLES.more)

    overviewFixture = { ...BRANCH_OVERVIEW, isRepo: false, current: '', local: [], remote: [] }
    await mount()
    await openSourceControl()
    await openBranchView()
    expect(container.querySelector('[data-branch-empty="no-repo"]')?.textContent).toBe('当前工作区不是 git 仓库')
  })
})

describe('3 · 点击切换分支 ⇒ 发 `gitCore/switchBranchSafe`；远程走 --track', () => {
  it('点本地分支的「切换」⇒ 发 `switchBranchSafe { path, branch: feat/x, remote: false }`', async () => {
    chrome.calls.length = 0
    await mount()
    await openSourceControl()
    await openBranchView()
    const btn = container.querySelector<HTMLButtonElement>('[data-branch-action="switch"][data-branch-target="feat/x"]')!
    expect(btn).not.toBeNull()
    await act(async () => {
      btn.click()
      await new Promise(r => setTimeout(r, 60))
    })
    const call = chrome.calls.find(c => c.method === 'gitCore/switchBranchSafe')
    expect(call).toBeTruthy()
    expect(call!.args).toEqual({ path: '/proj', branch: 'feat/x', remote: false })
  })

  it('点远程分支的「检出」⇒ 发 `switchBranchSafe { path, branch: origin/main, remote: true }`', async () => {
    chrome.calls.length = 0
    await mount()
    await openSourceControl()
    await openBranchView()
    const btn = container.querySelector<HTMLButtonElement>('[data-branch-action="checkout"][data-branch-target="origin/main"]')!
    expect(btn).not.toBeNull()
    await act(async () => {
      btn.click()
      await new Promise(r => setTimeout(r, 60))
    })
    const call = chrome.calls.find(c => c.method === 'gitCore/switchBranchSafe')
    expect(call).toBeTruthy()
    expect(call!.args).toEqual({ path: '/proj', branch: 'origin/main', remote: true })
  })

  it('分支屏的获取 / 拉取 / 推送三钮复用第四阶段接口（`gitCore/fetch` / `pull` / `push`），各自独立', async () => {
    chrome.calls.length = 0
    await mount()
    await openSourceControl()
    await openBranchView()
    for (const [action, method] of [['fetch', 'gitCore/fetch'], ['pull', 'gitCore/pull'], ['push', 'gitCore/push']] as const) {
      chrome.calls.length = 0
      const btn = container.querySelector<HTMLButtonElement>(`[data-branch-action="${action}"]`)!
      expect(btn.disabled, action).toBe(false)
      await act(async () => {
        btn.click()
        await new Promise(r => setTimeout(r, 60))
      })
      const call = chrome.calls.find(c => c.method === method)
      expect(call, method).toBeTruthy()
      expect(call!.args).toEqual({ path: '/proj' })
    }
  })
})

describe('4 · ★ 切换成功 ⇒ 主动刷新三处（源代码管理视图 / 资源管理器树 / 编辑器 tab）', () => {
  it('切换成功后：重新拉 `panelStatus`（源代码管理数据）、`listDir`（资源管理器树）、`readFile`（已打开编辑器 tab 换内容）', async () => {
    // 打开一个已打开（非 dirty）的编辑器 tab：切分支后它要主动重读（不等文件监听）
    const workspace = createManualWorkspaceSource(async () => ({ ok: true }))
    workspace.select('/proj', true)
    // 用带 tab 的注入夹具另挂一次（`projectStates` 让首屏就带一个 tab）
    try { act(() => { root.unmount() }) } catch { /* 已卸载 */ }
    container.innerHTML = ''
    root = createRoot(container)
    const injected = makeInjected()
    let listDirCalls = 0
    const baseListDir = injected.explorer.listDir
    injected.explorer.listDir = async (path: string) => { listDirCalls += 1; return await baseListDir(path) }
    let readFileCalls: string[] = []
    const baseReadFile = injected.readFile
    injected.readFile = async (path: string) => { readFileCalls.push(path); return await baseReadFile(path) }
    await workspace.whenReady()
    await act(async () => {
      root.render(createElement(EditorColumn as never, injected as never))
      await new Promise(r => setTimeout(r, 40))
    })
    await openSourceControl()
    await openBranchView()
    // 进入分支屏后，新分支的文件树 / tab 内容变成 feat/x 的
    fileContents.set('/src/both.ts', '// feat/x 分支的内容\n')
    chrome.calls.length = 0
    listDirCalls = 0
    readFileCalls = []
    const btn = container.querySelector<HTMLButtonElement>('[data-branch-action="switch"][data-branch-target="feat/x"]')!
    await act(async () => {
      btn.click()
      await new Promise(r => setTimeout(r, 150))
    })
    const switchCall = chrome.calls.find(c => c.method === 'gitCore/switchBranchSafe')
    expect(switchCall).toBeTruthy()
    // ① 源代码管理视图：panelStatus 被重新调（`treeRefreshGen` bump ⇒ `fetchSourceControlData` 重跑）
    expect(chrome.calls.filter(c => c.method === 'gitCore/panelStatus').length).toBeGreaterThan(0)
    // 分支总览也重拉（S13 列表换新 —— 切完分支当前标识/上游会变）
    expect(chrome.calls.filter(c => c.method === 'gitCore/branchOverview').length).toBeGreaterThan(0)
    // ② 资源管理器树：`refreshGen` bump ⇒ `loadDir('/')` 被重新调用
    expect(listDirCalls).toBeGreaterThan(0)
    // ③ 编辑器 tab：主动 `readFile`（不等文件监听）—— 已打开 tab 路径被重新读
    expect(readFileCalls.length).toBeGreaterThan(0)
    expect(readFileCalls.some(p => p.includes('both'))).toBe(true)
  })

  it('源码守卫：切换成功走 `refreshAfterBranchSwitch`（bump treeRefreshGen + `reloadPathsIntoGroups` 全部文本 tab）；失败不刷新', () => {
    expect(editorTsx).toMatch(/const refreshAfterBranchSwitch = useCallback\(\(\): void => \{/)
    expect(editorTsx).toMatch(/setTreeRefreshGen\(g => g \+ 1\)\n\s*\/\/ ③ 全部已打开文本 tab 主动重读/)
    expect(editorTsx).toMatch(/if \(paths\.length > 0\) reloadPathsIntoGroups\(paths\)/)
    // 成功才刷新；失败直接 return（不刷新、把错误留在屏上）
    expect(editorTsx).toMatch(/if \(!result\.success\) \{\n\s*setBranchSwitchError\(result\.error \?\? '切换分支失败'\)\n\s*return\n\s*\}\n\s*setBranchSwitchError\(null\)\n\s*refreshAfterBranchSwitch\(\)/)
  })
})

describe('5 · ★ 有未提交改动时被拒绝 + 明确提示（核心安全保护）', () => {
  it('host 返回 `dirty`（暂存区 + 工作区都有改动）⇒ 分支屏显示明确错误条（列出改动 + 不会自动 stash）；HEAD 未变、不刷新', async () => {
    const dirtyResult = {
      success: false,
      switched: false,
      reason: 'dirty',
      dirty: { staged: ['src/staged.ts'], unstaged: ['src/both.ts'] },
      error: '有未提交改动，不能切换分支：暂存区有 1 个改动（src/staged.ts）；工作区有 1 个改动（src/both.ts）。请先提交或自行暂存 / 处理后重试（不会自动 stash、不会丢弃改动）',
    }
    vi.stubGlobal('fetch', makeFetch({ switchResult: dirtyResult }))
    await mount()
    await openSourceControl()
    await openBranchView()
    chrome.calls.length = 0
    const btn = container.querySelector<HTMLButtonElement>('[data-branch-action="switch"][data-branch-target="feat/x"]')!
    await act(async () => {
      btn.click()
      await new Promise(r => setTimeout(r, 80))
    })
    const call = chrome.calls.find(c => c.method === 'gitCore/switchBranchSafe')
    expect(call).toBeTruthy()
    // 明确错误条在场（不静默）
    const errorBox = container.querySelector<HTMLElement>('[data-branch-switch-error]')!
    expect(errorBox).not.toBeNull()
    expect(errorBox.textContent).toContain('未提交改动')
    expect(errorBox.textContent).toContain('暂存区')
    expect(errorBox.textContent).toContain('src/staged.ts')
    expect(errorBox.textContent).toContain('工作区')
    expect(errorBox.textContent).toContain('src/both.ts')
    expect(errorBox.textContent).toContain('不会自动 stash')
    // 失败不刷新（没有重新拉 panelStatus / branchOverview）
    expect(chrome.calls.filter(c => c.method === 'gitCore/branchOverview').length).toBe(0)
    expect(chrome.calls.filter(c => c.method === 'gitCore/panelStatus').length).toBe(0)
  })

  it('只暂存区有内容 / 只工作区有改动（host 返回的 error 文案）都原样展示', async () => {
    for (const error of [
      '有未提交改动，不能切换分支：暂存区有 1 个改动（a.ts）。请先提交或自行暂存 / 处理后重试（不会自动 stash、不会丢弃改动）',
      '有未提交改动，不能切换分支：工作区有 1 个改动（b.ts）。请先提交或自行暂存 / 处理后重试（不会自动 stash、不会丢弃改动）',
    ]) {
      vi.stubGlobal('fetch', makeFetch({ switchResult: { success: false, switched: false, reason: 'dirty', error } }))
      await mount()
      await openSourceControl()
      await openBranchView()
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-branch-action="switch"][data-branch-target="feat/x"]')!.click()
        await new Promise(r => setTimeout(r, 80))
      })
      expect(container.querySelector('[data-branch-switch-error]')!.textContent).toBe(error)
    }
  })
})

describe('6 · 切换失败 ⇒ 明确报错，不静默', () => {
  it('分支不存在（host `not-found` + 中文错误）⇒ 顶部错误条显示原文；Agent 工作中（`busy`）同样', async () => {
    vi.stubGlobal('fetch', makeFetch({ switchResult: { success: false, switched: false, reason: 'not-found', error: '分支不存在：ghost' } }))
    await mount()
    await openSourceControl()
    await openBranchView()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-branch-action="switch"][data-branch-target="feat/x"]')!.click()
      await new Promise(r => setTimeout(r, 80))
    })
    expect(container.querySelector('[data-branch-switch-error]')!.textContent).toBe('分支不存在：ghost')

    vi.stubGlobal('fetch', makeFetch({ switchResult: { success: false, switched: false, reason: 'busy', error: 'Agent 正在该工作区工作，暂不可切换分支' } }))
    await mount()
    await openSourceControl()
    await openBranchView()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-branch-action="switch"][data-branch-target="feat/x"]')!.click()
      await new Promise(r => setTimeout(r, 80))
    })
    expect(container.querySelector('[data-branch-switch-error]')!.textContent).toBe('Agent 正在该工作区工作，暂不可切换分支')
  })

  it('切换进行中（busy / switching）时行内按钮禁用 + 文案「切换中…」，防重复点', async () => {
    // 用 BranchView 纯组件（props 注入）验证 switching 态
    try { act(() => { root.unmount() }) } catch { /* 已卸载 */ }
    container.innerHTML = ''
    root = createRoot(container)
    const actions = { onSwitch: (): void => {}, onFetch: (): void => {}, onPull: (): void => {}, onPush: (): void => {}, onRefresh: (): void => {} }
    await act(async () => {
      root.render(createElement(BranchView, {
        projectRoot: '/proj',
        overview: BRANCH_OVERVIEW as never,
        switchError: null,
        switching: 'feat/x',
        actions,
        onBack: () => {},
      }))
      await new Promise(r => setTimeout(r, 20))
    })
    const btn = container.querySelector<HTMLButtonElement>('[data-branch-action="switch"][data-branch-target="feat/x"]')!
    expect(btn.disabled).toBe(true)
    expect(btn.textContent).toContain('切换中…')
  })
})

describe('7 · 返回源代码管理（S8）', () => {
  it('点分支屏的 arrow-left ⇒ 回到 S8（`[data-source-control-view]` 回来、`[data-branch-view]` 消失）', async () => {
    await mount()
    await openSourceControl()
    await openBranchView()
    expect(container.querySelector('[data-branch-view]')).not.toBeNull()
    const back = container.querySelector<HTMLButtonElement>('[data-branch-back]')!
    await act(async () => {
      back.click()
      await new Promise(r => setTimeout(r, 60))
    })
    expect(container.querySelector('[data-branch-view]')).toBeNull()
    expect(container.querySelector('[data-source-control-view]')).not.toBeNull()
  })

  it('S8 自己的返回钮仍直接关掉整个 Git 视图（S13 也从这条链一起清掉）', async () => {
    await mount()
    await openSourceControl()
    await openBranchView()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-branch-back]')!.click()
      await new Promise(r => setTimeout(r, 40))
    })
    const back = container.querySelector<HTMLButtonElement>('[data-scm-back]')!
    await act(async () => {
      back.click()
      await new Promise(r => setTimeout(r, 40))
    })
    expect(container.querySelector('[data-source-control-view]')).toBeNull()
    expect(container.querySelector('[data-branch-view]')).toBeNull()
    expect(container.querySelector('[class*="mainRowScmOpen"]')).toBeNull()
  })
})

describe('8 · 源码守卫与写门禁表', () => {
  it('★ 分支切换不得出现强制切换参数（`--force` / `-f` / `--discard-changes`）—— host 与前端两侧', () => {
    // 前端：switchGitBranch 只发 branch + remote 两个参数，没有任何 force 字段
    const fnBody = gitStatusTs.slice(gitStatusTs.indexOf('export async function switchGitBranch'), gitStatusTs.indexOf('export async function switchGitBranch') + 1200)
    expect(fnBody).not.toMatch(/--force/)
    expect(fnBody).not.toMatch(/['"]-f['"]/)
    expect(fnBody).not.toMatch(/force/)
    expect(fnBody).toMatch(/'switchBranchSafe'/)
    expect(fnBody).toMatch(/remote: boolean/)
    // 分支屏 UI 的**代码体**里没有任何「强制切换」入口 / 字样；不自己拼 git 参数（只调注入的回调）
    const branchCode = branchTsx.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(branchCode).not.toMatch(/强制/)
    expect(branchCode).not.toMatch(/force/i)
    expect(branchCode).not.toMatch(/switchBranchSafe/)
  })

  it('写门禁表：新增的 `switchBranchSafe` 在表内；只读的 `branchOverview` 不在表内', () => {
    const line = gateTs.match(/gitCore:\s*\[([^\]]*)\]/)?.[1] ?? ''
    expect(line).toContain("'switchBranchSafe'")
    expect(line).toContain("'switchBranch'")
    expect(line).not.toContain("'branchOverview'")
    expect(line).not.toContain("'listBranches'")
  })

  it('`.branch*` CSS 全部 border-radius: 0（不破 visual-tokens 守门）', () => {
    const blocks = [...editorCss.matchAll(/\.branch[\w-]*\s*\{([^}]*)\}/g)].map(m => m[1])
    expect(blocks.length).toBeGreaterThan(15)
    for (const block of blocks) {
      const radii = [...block.matchAll(/border-radius\s*:\s*([^;]+);/g)].map(m => m[1].trim())
      for (const radius of radii) {
        expect(radius === '0' || radius === '0px', `出现非零圆角 ${radius}`).toBe(true)
      }
    }
    // `.branchView` 与 S8/S14 同一套 826 全宽独占覆盖层口径
    const viewBlock = editorCss.match(/\.branchView\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(viewBlock).toMatch(/position:\s*absolute/)
    expect(viewBlock).toMatch(/inset:\s*0/)
    expect(editorCss).toMatch(/\.mainRowScmOpen\s*>\s*\.branchView\s*\{[^}]*visibility:\s*visible/)
    // 分支屏头复用 `.scmHead`（h36 / bottom 1px / pad[0,12] / gap 8）
    const headBlock = editorCss.match(/\.scmHead\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(headBlock).toMatch(/height:\s*36px/)
  })
})
