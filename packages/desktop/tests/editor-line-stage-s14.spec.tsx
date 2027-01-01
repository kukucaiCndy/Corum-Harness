// @vitest-environment jsdom
/**
 * S14「行级暂存」视图（`MG9kv` / `YFGmV`）回归网（2026-12-31 第三阶段）：
 * 1. 入口：从 S8 文件行点进 S14（未暂存分区 ⇒ 暂存侧；已暂存分区 ⇒ 取消暂存侧）；
 * 2. 826 全宽独占覆盖层（`.lineStageView` absolute inset 0），S14 打开时 S8 不在 DOM 里；
 * 3. hunk / diff 行按稿面渲染（hunk 头 `@@` 文本、`+`/`-`/context 行、行号两列、符号列）；
 * 4. 行首方框勾选 → hunk 按钮/全部暂存把**正确的行选区**发给 `stageLines` / `unstageLines`；
 * 5. 原子改动块（`chunkAtomic`）整块联动；「全部取消暂存」侧别正确；
 * 6. 停用钮（放弃此块 / 全部放弃 / 刷新 / 更多）disabled + title 说明；
 * 7. 新 CSS 全部 `border-radius: 0`（不破 visual-tokens 守门）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: () => 'typescript',
  MonacoEditor: () => createElement('div', { 'data-mock-monaco': '' }),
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
vi.mock('../src/client/editor/SymbolSurfaces.tsx', () => ({ ContextWindow: () => null, ReferenceBrowser: () => null }))
vi.mock('../src/client/editor/ts-extra-libs.ts', () => ({ acquireProjectExtraLibs: () => () => {} }))
vi.mock('@corum/corum-ui-base/client', () => ({
  ConfirmDialog: () => null,
}))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')
const { createManualWorkspaceSource } = await import('../src/client/editor/project-workspace.ts')
const { LineStageView, LINE_STAGE_DISABLED_TITLES } = await import('../src/client/editor/LineStageView.tsx')

const editorCss = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8')
const editorTsx = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.tsx'), 'utf8')
const lineStageTsx = readFileSync(join(process.cwd(), 'src/client/editor/LineStageView.tsx'), 'utf8')

/** 未暂存侧 diff：一个 hunk，含改行块（-l3 / +CHANGED3）与两行 context。 */
const DIFF_MODIFY = {
  success: true,
  untracked: false,
  added: 1,
  deleted: 1,
  hunks: [{
    oldStart: 1, oldCount: 5, newStart: 1, newCount: 5, suffix: '',
    lines: [
      { type: ' ', text: 'l1', oldNo: 1, newNo: 1, noNewline: false, chunk: 0, chunkAtomic: false },
      { type: ' ', text: 'l2', oldNo: 2, newNo: 2, noNewline: false, chunk: 1, chunkAtomic: false },
      { type: '-', text: 'l3', oldNo: 3, newNo: null, noNewline: false, chunk: 2, chunkAtomic: false },
      { type: '+', text: 'CHANGED3', oldNo: null, newNo: 3, noNewline: false, chunk: 2, chunkAtomic: false },
      { type: ' ', text: 'l4', oldNo: 4, newNo: 4, noNewline: false, chunk: 3, chunkAtomic: false },
      { type: ' ', text: 'l5', oldNo: 5, newNo: 5, noNewline: false, chunk: 4, chunkAtomic: false },
    ],
  }],
}

const chrome = {
  calls: [] as { method: string; args: Record<string, unknown> }[],
}
let lineDiffFixture: Record<string, unknown> = DIFF_MODIFY
let scmFiles = [
  { path: 'src/f.ts', status: 'M', staged: '', unstaged: 'M', added: 1, deleted: 1 },
  { path: 'src/g.ts', status: 'MM', staged: 'M', unstaged: 'M', added: 2, deleted: 0 },
]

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
      return { ok: true, json: async () => ({ result: { ok: true, value: { isRepo: true, branch: 'main', ahead: 0, behind: 0, upstream: 'origin/main', stagedCount: 1, unstagedCount: 2, headExists: true } } }) }
    }
    if (u.includes('/api/gitCore/listChanges')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: { files: scmFiles } } }) }
    }
    if (u.includes('/api/gitCore/recentLog')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: { commits: [] } } }) }
    }
    if (method === 'gitCore/lineDiff') {
      return { ok: true, json: async () => ({ result: { ok: true, value: lineDiffFixture } }) }
    }
    if (method.startsWith('gitCore/')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: { success: true } } }) }
    }
    return { ok: false, json: async () => ({}) }
  })
}

let container: HTMLDivElement
let root: Root

function makeTab(path: string) {
  return {
    path,
    title: path.split('/').pop() ?? path,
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
  lineDiffFixture = DIFF_MODIFY
  scmFiles = [
    { path: 'src/f.ts', status: 'M', staged: '', unstaged: 'M', added: 1, deleted: 1 },
    { path: 'src/g.ts', status: 'MM', staged: 'M', unstaged: 'M', added: 2, deleted: 0 },
  ]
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
    projectStates: new Map<string, unknown>(),
    closeRegion: () => {},
    editorApi: { openFile: null, openContentDiff: null, hasUnsavedChanges: null, toggleExplorer: null },
    showEditor: () => {},
    explorer: {
      listDir: async () => ({ ok: true, value: { entries: [] } }),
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
  await act(async () => {
    root.render(createElement(EditorColumn as never, makeInjected() as never))
    await new Promise(r => setTimeout(r, 40))
  })
}

/** 点资源管理器头的 git 钮打开 S8。 */
async function openSourceControl(): Promise<void> {
  const btn = container.querySelector<HTMLButtonElement>('button[aria-label="源代码管理"]')!
  await act(async () => { btn.click(); await new Promise(r => setTimeout(r, 60)) })
}

/** 点 S8 某个分区的文件行进入 S14（未暂存分区 / 已暂存分区）。 */
async function openLines(section: 'staged' | 'unstaged', file: string): Promise<void> {
  const row = container.querySelector<HTMLElement>(`[data-scm-section="${section}"] [data-scm-file="${file}"]`)!
  expect(row).not.toBeNull()
  await act(async () => { row.click(); await new Promise(r => setTimeout(r, 60)) })
}

describe('1 · 入口与 826 全宽独占', () => {
  it('从 S8 未暂存分区的文件行点进 S14：S14 视图在场、S8 不在 DOM 里、826 全宽覆盖层', async () => {
    await mount()
    await openSourceControl()
    expect(container.querySelector('[data-source-control-view]')).not.toBeNull()
    await openLines('unstaged', 'src/f.ts')
    const view = container.querySelector<HTMLElement>('[data-line-stage-view]')!
    expect(view).not.toBeNull()
    expect(view.closest('[class*="mainRow"]')).not.toBeNull()
    // S14 独占这一层：S8 不再渲染
    expect(container.querySelector('[data-source-control-view]')).toBeNull()
    expect(view.getAttribute('data-line-stage-side')).toBe('unstaged')
    expect(view.getAttribute('data-line-stage-file')).toBe('src/f.ts')
    // 头 `duIWl`：arrow-left 返回钮 + 标题「行级暂存」+ 文件 chip
    const back = view.querySelector<HTMLElement>('[data-line-stage-back]')!
    expect(back.getAttribute('aria-label')).toBe('返回源代码管理')
    expect(back.querySelector('svg.lucide-arrow-left')).not.toBeNull()
    expect(view.textContent).toContain('行级暂存')
    expect(view.querySelector('[data-line-stage-chip]')!.textContent).toContain('f.ts')
  })

  it('S14 激活时 `.mainRowScmOpen` 仍在（编辑器列 + 资源管理器被 hidden），`.lineStageView` 可见', () => {
    expect(editorCss).toMatch(/\.lineStageView\s*\{[^}]*position:\s*absolute/)
    expect(editorCss).toMatch(/\.lineStageView\s*\{[^}]*inset:\s*0/)
    expect(editorCss).toMatch(/\.mainRowScmOpen\s*>\s*\.lineStageView\s*\{[^}]*visibility:\s*visible/)
    expect(editorTsx).toMatch(/scmOpen && lineStage !== null && \(\s*<LineStageView/)
    expect(editorTsx).toMatch(/scmOpen && lineStage === null && \(\s*<SourceControlView/)
  })

  it('从 S8 已暂存分区的文件行点进 S14：侧别 = staged（取消暂存方向）', async () => {
    await mount()
    await openSourceControl()
    await openLines('staged', 'src/g.ts')
    const view = container.querySelector<HTMLElement>('[data-line-stage-view]')!
    expect(view).not.toBeNull()
    expect(view.getAttribute('data-line-stage-side')).toBe('staged')
    // 侧别会带到 lineDiff RPC
    const call = chrome.calls.filter(c => c.method === 'gitCore/lineDiff').at(-1)!
    expect(call.args).toEqual({ path: '/proj', file: 'src/g.ts', staged: true })
  })

  it('返回钮点击 ⇒ 回到 S8（S8 视图回来、S14 消失）', async () => {
    await mount()
    await openSourceControl()
    await openLines('unstaged', 'src/f.ts')
    expect(container.querySelector('[data-line-stage-view]')).not.toBeNull()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-line-stage-back]')!.click()
      await new Promise(r => setTimeout(r, 40))
    })
    expect(container.querySelector('[data-line-stage-view]')).toBeNull()
    expect(container.querySelector('[data-source-control-view]')).not.toBeNull()
  })
})

describe('2 · 稿面渲染（hunk / diff 行 / 统计）', () => {
  it('file-bar：目录前缀 + 文件名 + `+N` / `−M` 统计（与 lineDiff 的 added/deleted 一致）', async () => {
    await mount()
    await openSourceControl()
    await openLines('unstaged', 'src/f.ts')
    const view = container.querySelector<HTMLElement>('[data-line-stage-view]')!
    expect(view.querySelector('[data-line-stage-dir]')!.textContent).toBe('src/')
    expect(view.querySelector('[data-line-stage-name]')!.textContent).toBe('f.ts')
    expect(view.querySelector('[data-line-stage-added]')!.textContent).toBe('+1')
    expect(view.querySelector('[data-line-stage-deleted]')!.textContent).toBe('−1')
  })

  it('hunk 头：`@@ -1,5 +1,5 @@` 标题 + 行数；diff 行：6 行（2 ctx + 1 删 + 1 增 + 2 ctx），行号两列与符号正确', async () => {
    await mount()
    await openSourceControl()
    await openLines('unstaged', 'src/f.ts')
    const view = container.querySelector<HTMLElement>('[data-line-stage-view]')!
    expect(view.querySelectorAll('[data-line-stage-hunk]').length).toBe(1)
    expect(view.querySelector('[data-line-stage-hunk-title]')!.textContent).toBe('@@ -1,5 +1,5 @@')
    const rows = Array.from(view.querySelectorAll<HTMLElement>('[data-line-stage-line]'))
    expect(rows.length).toBe(6)
    expect(rows.map(r => r.getAttribute('data-line-stage-line'))).toEqual(['ctx', 'ctx', 'del', 'add', 'ctx', 'ctx'])
    // 删行：oldNo=3 / newNo 空；增行：newNo=3 / oldNo 空
    expect(rows[2]!.getAttribute('data-line-stage-old')).toBe('3')
    expect(rows[2]!.getAttribute('data-line-stage-new')).toBeNull()
    expect(rows[3]!.getAttribute('data-line-stage-new')).toBe('3')
    expect(rows[3]!.getAttribute('data-line-stage-old')).toBeNull()
    // 符号列：删 = `−`，增 = `+`
    expect(rows[2]!.querySelector('[data-line-stage-sign]')!.textContent).toBe('−')
    expect(rows[3]!.querySelector('[data-line-stage-sign]')!.textContent).toBe('+')
    // context 行没有可勾选方框（只有 12×12 占位），变更行才有 checkbox
    expect(rows[0]!.querySelector('[data-line-stage-checkbox]')).toBeNull()
    expect(rows[2]!.querySelector('[data-line-stage-checkbox]')).not.toBeNull()
    expect(rows[3]!.querySelector('[data-line-stage-checkbox]')).not.toBeNull()
  })

  it('底部 stage-hint 文案（稿面 `c2oGx`）与停用钮（放弃此块 / 全部放弃）disabled + title', async () => {
    await mount()
    await openSourceControl()
    await openLines('unstaged', 'src/f.ts')
    const view = container.querySelector<HTMLElement>('[data-line-stage-view]')!
    expect(view.querySelector('[data-line-stage-hint]')!.textContent).toBe('点击行首方框按行暂存 / 取消暂存；hunk 标题右侧可整块暂存或放弃。')
    const discardHunk = view.querySelector<HTMLButtonElement>('[data-line-stage-action="discard-hunk"]')!
    expect(discardHunk.disabled).toBe(true)
    expect(discardHunk.title).toBe(LINE_STAGE_DISABLED_TITLES.discardHunk)
    const discardAll = view.querySelector<HTMLButtonElement>('[data-line-stage-action="discard-all"]')!
    expect(discardAll.disabled).toBe(true)
    expect(discardAll.title).toBe(LINE_STAGE_DISABLED_TITLES.discardAll)
    expect(view.querySelector<HTMLButtonElement>('[data-line-stage-action="refresh"]')!.disabled).toBe(true)
    expect(view.querySelector<HTMLButtonElement>('[data-line-stage-action="more"]')!.disabled).toBe(true)
  })
})

describe('3 · 暂存交互：勾选 → 应用（正确选区 + 正确 RPC）', () => {
  it('勾选一行 `+CHANGED3` → hunk 按钮文案变「暂存选中 1 行」→ 点击发 `stageLines`（selection=[add:3]）', async () => {
    await mount()
    await openSourceControl()
    await openLines('unstaged', 'src/f.ts')
    const view = container.querySelector<HTMLElement>('[data-line-stage-view]')!
    // 未勾选时：hunk 按钮文案 = 暂存此块（整块）
    const hunkBtn = () => view.querySelector<HTMLButtonElement>('[data-line-stage-action="hunk"]')!
    expect(hunkBtn().textContent).toBe('暂存此块')
    // 勾选 +CHANGED3 那一行的方框
    const addRow = view.querySelector<HTMLElement>('[data-line-stage-line="add"]')!
    await act(async () => {
      addRow.querySelector<HTMLButtonElement>('[data-line-stage-checkbox]')!.click()
      await new Promise(r => setTimeout(r, 20))
    })
    expect(addRow.getAttribute('data-line-stage-picked')).toBe('true')
    expect(hunkBtn().textContent).toBe('暂存选中 1 行')
    chrome.calls.length = 0
    await act(async () => { hunkBtn().click(); await new Promise(r => setTimeout(r, 40)) })
    const call = chrome.calls.find(c => c.method === 'gitCore/stageLines')
    expect(call).toBeTruthy()
    expect(call!.args).toEqual({ path: '/proj', file: 'src/f.ts', selection: [{ kind: 'add', line: 3 }] })
  })

  it('勾选「-」行（old 3）与「+」行（new 3）→ selection 同时含 del:3 与 add:3', async () => {
    await mount()
    await openSourceControl()
    await openLines('unstaged', 'src/f.ts')
    const view = container.querySelector<HTMLElement>('[data-line-stage-view]')!
    const delRow = view.querySelector<HTMLElement>('[data-line-stage-line="del"]')!
    const addRow = view.querySelector<HTMLElement>('[data-line-stage-line="add"]')!
    await act(async () => {
      delRow.querySelector<HTMLButtonElement>('[data-line-stage-checkbox]')!.click()
      addRow.querySelector<HTMLButtonElement>('[data-line-stage-checkbox]')!.click()
      await new Promise(r => setTimeout(r, 20))
    })
    chrome.calls.length = 0
    await act(async () => {
      view.querySelector<HTMLButtonElement>('[data-line-stage-action="hunk"]')!.click()
      await new Promise(r => setTimeout(r, 40))
    })
    const call = chrome.calls.find(c => c.method === 'gitCore/stageLines')!
    expect(call.args.selection).toEqual([{ kind: 'del', line: 3 }, { kind: 'add', line: 3 }])
  })

  it('无勾选时点 hunk 按钮 = 整块（selection 含该 hunk 全部变更行）', async () => {
    await mount()
    await openSourceControl()
    await openLines('unstaged', 'src/f.ts')
    chrome.calls.length = 0
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-line-stage-view] [data-line-stage-action="hunk"]')!.click()
      await new Promise(r => setTimeout(r, 40))
    })
    const call = chrome.calls.find(c => c.method === 'gitCore/stageLines')!
    expect(call.args.selection).toEqual([{ kind: 'del', line: 3 }, { kind: 'add', line: 3 }])
  })

  it('「全部暂存」= 该文件全部变更行；已暂存侧文案变「全部取消暂存」并发 `unstageLines`', async () => {
    await mount()
    await openSourceControl()
    await openLines('unstaged', 'src/f.ts')
    const view = container.querySelector<HTMLElement>('[data-line-stage-view]')!
    expect(view.querySelector<HTMLButtonElement>('[data-line-stage-action="all"]')!.textContent).toBe('全部暂存')
    chrome.calls.length = 0
    await act(async () => {
      view.querySelector<HTMLButtonElement>('[data-line-stage-action="all"]')!.click()
      await new Promise(r => setTimeout(r, 40))
    })
    const call = chrome.calls.find(c => c.method === 'gitCore/stageLines')!
    expect(call.args).toEqual({
      path: '/proj', file: 'src/f.ts',
      selection: [{ kind: 'del', line: 3 }, { kind: 'add', line: 3 }],
    })
  })

  it('已暂存侧（staged=true）：按钮文案 / 选区走 `unstageLines`', async () => {
    await mount()
    await openSourceControl()
    await openLines('staged', 'src/g.ts')
    const view = container.querySelector<HTMLElement>('[data-line-stage-view]')!
    expect(view.querySelector<HTMLButtonElement>('[data-line-stage-action="all"]')!.textContent).toBe('全部取消暂存')
    chrome.calls.length = 0
    await act(async () => {
      view.querySelector<HTMLButtonElement>('[data-line-stage-action="hunk"]')!.click()
      await new Promise(r => setTimeout(r, 40))
    })
    const call = chrome.calls.find(c => c.method === 'gitCore/unstageLines')
    expect(call).toBeTruthy()
    expect(call!.args.selection).toEqual([{ kind: 'del', line: 3 }, { kind: 'add', line: 3 }])
    // 不该发 stageLines
    expect(chrome.calls.some(c => c.method === 'gitCore/stageLines')).toBe(false)
  })

  it('原子改动块（chunkAtomic）整块联动：勾一行 ⇒ 同块两行都选中', async () => {
    // 造一个无尾换行的原子改行块（-b / +b2，chunk 相同且 chunkAtomic=true）
    lineDiffFixture = {
      success: true,
      untracked: false,
      added: 1,
      deleted: 1,
      hunks: [{
        oldStart: 1, oldCount: 2, newStart: 1, newCount: 2, suffix: '',
        lines: [
          { type: ' ', text: 'a', oldNo: 1, newNo: 1, noNewline: false, chunk: 0, chunkAtomic: false },
          { type: '-', text: 'b', oldNo: 2, newNo: null, noNewline: true, chunk: 1, chunkAtomic: true },
          { type: '+', text: 'b2', oldNo: null, newNo: 2, noNewline: true, chunk: 1, chunkAtomic: true },
        ],
      }],
    }
    await mount()
    await openSourceControl()
    await openLines('unstaged', 'src/f.ts')
    const view = container.querySelector<HTMLElement>('[data-line-stage-view]')!
    const delRow = view.querySelector<HTMLElement>('[data-line-stage-line="del"]')!
    const addRow = view.querySelector<HTMLElement>('[data-line-stage-line="add"]')!
    await act(async () => {
      addRow.querySelector<HTMLButtonElement>('[data-line-stage-checkbox]')!.click()
      await new Promise(r => setTimeout(r, 20))
    })
    // 勾了 + 侧 ⇒ - 侧也被勾上（原子块）
    expect(delRow.getAttribute('data-line-stage-picked')).toBe('true')
    expect(addRow.getAttribute('data-line-stage-picked')).toBe('true')
    expect(view.querySelector<HTMLButtonElement>('[data-line-stage-action="hunk"]')!.textContent).toBe('暂存选中 2 行')
  })
})

describe('4 · 降级与错误态', () => {
  it('lineDiff 失败：内容区给错误文案（不画假 hunk），按钮全部禁用', async () => {
    lineDiffFixture = { success: false, error: '读取 diff 失败', hunks: [], untracked: false, added: 0, deleted: 0 }
    await mount()
    await openSourceControl()
    await openLines('unstaged', 'src/f.ts')
    const view = container.querySelector<HTMLElement>('[data-line-stage-view]')!
    expect(view.querySelector('[data-line-stage-error]')!.textContent).toBe('读取 diff 失败')
    expect(view.querySelectorAll('[data-line-stage-hunk]').length).toBe(0)
    expect(view.querySelector<HTMLButtonElement>('[data-line-stage-action="all"]')!.disabled).toBe(true)
  })

  it('无改动（hunks 空）：给空态文案，不渲染 hunk', async () => {
    lineDiffFixture = { success: true, untracked: false, hunks: [], added: 0, deleted: 0 }
    await mount()
    await openSourceControl()
    await openLines('unstaged', 'src/f.ts')
    const view = container.querySelector<HTMLElement>('[data-line-stage-view]')!
    expect(view.querySelector('[data-line-stage-empty]')!.textContent).toBe('该文件没有未暂存的改动')
  })

  it('组件级（直接渲染 LineStageView）：`staged=true` 空态文案是「已暂存的改动」', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const r = createRoot(host)
    const actions = { onStageLines: vi.fn(), onUnstageLines: vi.fn() }
    act(() => {
      r.render(createElement(LineStageView, {
        file: 'src/f.ts',
        staged: true,
        diff: { success: true, untracked: false, hunks: [], added: 0, deleted: 0 },
        actions,
        onBack: () => {},
      }))
    })
    expect(host.querySelector('[data-line-stage-empty]')!.textContent).toBe('该文件没有已暂存的改动')
    act(() => { r.unmount() })
    host.remove()
  })
})

describe('5 · 新 CSS 全部 border-radius: 0（不破 visual-tokens 守门）', () => {
  it('`.lineStage*` 规则里不存在非零圆角', () => {
    const blocks = [...editorCss.matchAll(/\.lineStage[\w-]*\s*\{([^}]*)\}/g)].map(m => m[1])
    expect(blocks.length).toBeGreaterThan(20)
    for (const block of blocks) {
      const radii = [...block.matchAll(/border-radius\s*:\s*([^;]+);/g)].map(m => m[1].trim())
      for (const radius of radii) {
        expect(radius === '0' || radius === '0px', `出现非零圆角 ${radius}`).toBe(true)
      }
    }
  })

  it('源码守卫：S14 组件不直接发请求（写只经注入的 actions），不复用 S8 已停用的 open-diff 路由', () => {
    expect(lineStageTsx).not.toMatch(/fetch\(/)
    expect(lineStageTsx).toMatch(/onStageLines/)
    expect(lineStageTsx).toMatch(/onUnstageLines/)
    // 稿面 `MG9kv` 关键尺寸（hunk-head h32 / file-bar h44 / diff 行 h26 / head h36）
    expect(editorCss).toMatch(/\.lineStageHunkHead\s*\{[^}]*height:\s*32px/)
    expect(editorCss).toMatch(/\.lineStageFileBar\s*\{[^}]*height:\s*44px/)
    expect(editorCss).toMatch(/\.lineStageLine\s*\{[^}]*height:\s*26px/)
    expect(editorCss).toMatch(/\.lineStageHint\s*\{[^}]*min-height:\s*30px/)
  })
})
