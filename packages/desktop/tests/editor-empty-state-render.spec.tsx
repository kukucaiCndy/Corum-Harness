// @vitest-environment jsdom
/**
 * `编辑器.pen` 行 15 两屏空态（`I2gYz` 未打开文件 / `emUDg` 未打开文件夹）真实渲染判据：
 * 统一骨架（36 tab 条含 + 与 tab-actions、1px separator、280 资源管理器、22 状态栏、28 参考引用手风琴）、
 * `Kfhv2` 水印与 4 行纯文本快捷键（无 kbd 框）、`FHLi4` / `bnElO` 接 pickDirectory → select、
 * 状态栏空态治理（隐藏右段、未打开仓库/未打开文件夹、真 git 分支）、`⌘O`/`⌘N`/拖入文件与 `⌘P` 不接监听。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: (p: string) => p.endsWith('.md') ? 'markdown' : 'typescript',
  MonacoEditor: (props: { file: { path: string } }) => createElement('div', { 'data-monaco-editor': '', 'data-mock-monaco': props.file.path }),
}))
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({ DiffViewer: () => null }))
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
vi.mock('@corum/corum-ui-base/client', () => ({ ConfirmDialog: () => null }))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')
const { createManualWorkspaceSource } = await import('../src/client/editor/project-workspace.ts')

const emptyCss = readFileSync(join(process.cwd(), 'src/client/editor/EditorEmptyState.module.css'), 'utf8')
const explorerCss = readFileSync(join(process.cwd(), 'src/client/editor/ExplorerPane.module.css'), 'utf8')
const editorTsx = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.tsx'), 'utf8')
const editorCss = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8')

function cssRule(source: string, selector: string): string {
  const escaped = selector.replace('.', '\\.')
  return source.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
}

let container: HTMLDivElement
let root: Root
let pickDirectoryMock: ReturnType<typeof vi.fn>
let pickFileMock: ReturnType<typeof vi.fn>
let gitState: { isRepo: boolean; branch: string; changes: { path: string; status: string }[] }

interface MountedEditor {
  selectRoot: (next: string | null) => Promise<void>
  injectedRef: { current: Record<string, unknown> }
}

function makeInjected(workspace: ReturnType<typeof createManualWorkspaceSource>, overrides: Record<string, unknown> = {}) {
  return {
    workspace,
    projectStates: new Map(),
    closeRegion: () => {},
    editorApi: { openFile: null, openContentDiff: null, hasUnsavedChanges: null, toggleExplorer: null },
    showEditor: () => {},
    explorer: {
      listDir: async () => ({ ok: true, value: { entries: [{ name: 'src', type: 'dir' }, { name: 'a.ts', type: 'file' }] } }),
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: workspace,
    },
    readFile: async (path: string) => ({ ok: true, value: { content: `// content of ${path}\n`, language: 'typescript' } }),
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
    ...overrides,
  }
}

beforeEach(() => {
  localStorage.clear()
  gitState = { isRepo: false, branch: '', changes: [] }
  pickDirectoryMock = vi.fn(async () => ({ path: '/picked/demo-folder', cancelled: false }))
  pickFileMock = vi.fn(async () => ({ path: null, cancelled: true }))
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url)
    if (u.includes('/api/gitCore/panelStatus')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: { isRepo: gitState.isRepo, branch: gitState.branch } } }) }
    }
    if (u.includes('/api/gitCore/listChanges')) {
      return { ok: true, json: async () => ({ result: { ok: true, value: { files: gitState.changes } } }) }
    }
    if (u.includes('/api/corumFs/openExternalPreview')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { payload: { args: { path: string } } }
      const abs = body.payload.args.path
      return { ok: true, json: async () => ({ result: { ok: true, value: { path: `corum-preview://token${encodeURIComponent(abs)}` } } }) }
    }
    return { ok: false, json: async () => ({}) }
  }))
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
  if (typeof globalThis.CSS === 'undefined' || typeof globalThis.CSS.escape !== 'function') {
    vi.stubGlobal('CSS', { ...(globalThis.CSS ?? {}), escape: (s: string) => s })
  }
  Element.prototype.scrollIntoView = () => {}
  ;(window as unknown as { corumDesktop?: unknown }).corumDesktop = {
    pickDirectory: pickDirectoryMock,
    pickFile: pickFileMock,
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
  delete (window as unknown as { corumDesktop?: unknown }).corumDesktop
})

async function mountEmpty(rootPath: string | null): Promise<MountedEditor> {
  // 每次全新 root（beforeEach 的 root 可能已被上一次 mount/unmount 释放）
  try { act(() => { root.unmount() }) } catch { /* 已卸载时忽略 */ }
  container.innerHTML = ''
  root = createRoot(container)
  const workspace = createManualWorkspaceSource(async () => ({ ok: true }))
  if (rootPath !== null) {
    workspace.select(rootPath, true)
    await workspace.whenReady()
  }
  const injected = makeInjected(workspace)
  const injectedRef = { current: injected as unknown as Record<string, unknown> }
  await act(async () => {
    root.render(createElement(EditorColumn as never, injectedRef.current))
    await new Promise(r => setTimeout(r, 30))
  })
  return {
    injectedRef,
    selectRoot: async (next: string | null) => {
      await act(async () => {
        workspace.select(next, true)
        await workspace.whenReady()
        await new Promise(r => setTimeout(r, 30))
      })
    },
  }
}

/** 向编辑器列内部派发自定义键盘事件（capture 监听在 window 上）。 */
function pressKey(init: KeyboardEventInit, target: EventTarget = window): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(ev)
  return ev
}

describe('1 · 骨架统一：未打开文件夹也是完整编辑器卡骨架', () => {
  it('有 280 资源管理器、1px separator、22 状态栏、tab 条 + 按钮、tab-actions、参考引用 28px 折叠条', async () => {
    await mountEmpty(null)
    expect(container.querySelector('[data-code-editor-column]')).not.toBeNull()
    const pane = container.querySelector<HTMLElement>('[data-explorer-right-pane]')!
    expect(pane).not.toBeNull()
    expect(pane.style.width).toBe('280px')
    const sash = container.querySelector<HTMLElement>('[data-explorer-sash]')!
    expect(sash).not.toBeNull()
    const sb = container.querySelector<HTMLElement>('[data-editor-statusbar]')!
    expect(sb).not.toBeNull()
    expect(container.querySelector('[data-tab-add]')).not.toBeNull()
    // tab-actions 保留（拆分 / 终端）
    expect(container.querySelector('button[aria-label="拆分编辑器"]')).not.toBeNull()
    expect(container.querySelector('button[aria-label="终端面板"]')).not.toBeNull()
    // 0 文件 tab，无面包屑
    expect(container.querySelectorAll('[data-editor-tab]').length).toBe(0)
    // 底部参考引用折叠手风琴在场
    expect(container.querySelector('[data-ref-collapsed-bar]')?.textContent).toContain('参考引用')
    expect(container.querySelector('[data-ref-collapsed-bar]')?.getAttribute('style')).toContain('height: 28px')
    // 保留内置浏览器入口：空态 Globe 钮在 DOM 中且存在
    expect(container.querySelector('[data-editor-action="open-builtin-browser"]')).not.toBeNull()
    expect(editorTsx).not.toContain('打开项目对话后，即可浏览项目文件')
  })
})

describe('2 · `Kfhv2` 主区空态与 `FHLi4` / `bnElO`', () => {
  it('64×64 opacity 0.16 水印 + 4 行纯文本快捷键（无 kbd 框）+ tip + 容器/列 CSS 精确值', async () => {
    await mountEmpty(null)
    const state = container.querySelector<HTMLElement>('[data-editor-empty-state="no-root"]')!
    expect(state).not.toBeNull()
    const wm = state.querySelector<SVGSVGElement>('svg[data-empty-watermark]')!
    expect(wm.getAttribute('width')).toBe('64')
    expect(wm.getAttribute('height')).toBe('64')
    // 3 个开口环 path + 1 个粉点 rect
    expect(wm.querySelectorAll('path').length).toBe(3)
    expect(wm.querySelector('rect')?.getAttribute('x')).toBe('32.608')
    expect(wm.querySelector('rect')?.getAttribute('rx')).toBe('0.3738')
    const wmCss = cssRule(emptyCss, '.watermark')
    expect(wmCss).toMatch(/opacity:\s*0\.16/)
    expect(wmCss).toMatch(/width:\s*64px/)
    expect(wmCss).toMatch(/height:\s*64px/)

    // 4 行纯文本快捷键：文案与顺序逐字对齐，且无 <kbd> 元素、无 kbd 背景边框
    expect(state.querySelectorAll('kbd').length).toBe(0)
    const rows = Array.from(state.querySelectorAll('[data-empty-shortcut]'))
    expect(rows.map(r => r.getAttribute('data-empty-shortcut'))).toEqual(['⇧⌘P', '⌘P', '⌘O', '⌘N'])
    expect(rows.map(r => r.textContent)).toEqual(['⇧⌘P命令面板', '⌘P快速打开', '⌘O打开文件', '⌘N新建文件'])
    const shortcutCss = cssRule(emptyCss, '.shortcut')
    expect(shortcutCss).toMatch(/background:\s*transparent/)
    expect(shortcutCss).toMatch(/border:\s*none/)
    expect(cssRule(emptyCss, '.shortcutKey')).toMatch(/width:\s*44px/)

    expect(state.textContent).toContain('也可以把文件拖进窗口')
    const stCss = cssRule(emptyCss, '.emptyState')
    expect(stCss).toMatch(/padding:\s*24px/)
    expect(stCss).toMatch(/justify-content:\s*center/)
    expect(stCss).toMatch(/align-items:\s*center/)
    expect(stCss).toMatch(/background:\s*var\(--corum-bg-deep\)/)
    expect(cssRule(emptyCss, '.emptyCol')).toMatch(/gap:\s*18px/)
  })

  it('`FHLi4` 仅 `emUDg` 有（$accent-tint 底 + 1px $brand-accent 描边 + r0 + folder-open），点击走 pickDirectory → select', async () => {
    const m = await mountEmpty(null)
    const btn = container.querySelector<HTMLButtonElement>('[data-empty-open-folder]')!
    expect(btn).not.toBeNull()
    expect(btn.textContent).toBe('打开文件夹…')
    expect(btn.querySelector('svg.lucide-folder-open')).not.toBeNull()
    const btnCss = cssRule(emptyCss, '.openFolderBtn')
    expect(btnCss).toMatch(/background:\s*var\(--corum-accent-tint\)/)
    expect(btnCss).toMatch(/border:\s*1px solid var\(--corum-brand-accent\)/)
    expect(btnCss).toMatch(/border-radius:\s*0/)

    await act(async () => { btn.click(); await new Promise(r => setTimeout(r, 20)) })
    expect(pickDirectoryMock).toHaveBeenCalledTimes(1)
    expect(m.injectedRef.current.workspace.get().root).toBe('/picked/demo-folder')
    expect(m.injectedRef.current.workspace.get().manualOverride).toBe(true)
  })

  it('`bnElO` 仅无根资源管理器内：顶对齐 / pad 16 / gap 6 + `GBfcx` 链接，点击同链路；有根 0 tab 显示树且无 FHLi4', async () => {
    await mountEmpty(null)
    const bn = container.querySelector<HTMLElement>('[data-explorer-empty-folder]')!
    expect(bn).not.toBeNull()
    const css = cssRule(explorerCss, '.emptyFolderState')
    expect(css).toMatch(/padding:\s*16px/)
    expect(css).toMatch(/gap:\s*6px/)
    expect(css).toMatch(/justify-content:\s*flex-start/)
    expect(css).toMatch(/align-items:\s*flex-start/)
    const link = bn.querySelector<HTMLButtonElement>('[data-explorer-open-folder-link]')!
    expect(link.textContent).toBe('打开文件夹…')
    const linkCss = cssRule(explorerCss, '.emptyFolderLink')
    expect(linkCss).toMatch(/color:\s*var\(--corum-brand-accent\)/)
    expect(linkCss).toMatch(/border:\s*none/)
    expect(linkCss).toMatch(/background:\s*transparent/)
    await act(async () => { link.click(); await new Promise(r => setTimeout(r, 20)) })
    expect(pickDirectoryMock).toHaveBeenCalled()

    // 有根 0 tab（`I2gYz`）：无 FHLi4、无 bnElO（资源管理器走正常树），主区空态仍在
    await mountEmpty('/proj')
    expect(container.querySelector('[data-editor-empty-state="root"]')).not.toBeNull()
    expect(container.querySelector('[data-empty-open-folder]')).toBeNull()
    expect(container.querySelector('[data-explorer-empty-folder]')).toBeNull()
  })
})

describe('3 · 状态栏空态治理与非空态不回归', () => {
  it('无根态左段「未打开仓库 / 未打开文件夹」，右段 4 项全隐藏', async () => {
    await mountEmpty(null)
    const sb = container.querySelector<HTMLElement>('[data-editor-statusbar]')!
    const left = sb.firstElementChild as HTMLElement
    const right = sb.lastElementChild as HTMLElement
    expect(left.textContent).toBe('未打开仓库未打开文件夹')
    expect(right.textContent).toBe('')
  })

  it('有根 0 tab：非 git 不画假 main 分支；真 git 仓库画真分支与改动数；右段隐藏', async () => {
    await mountEmpty('/proj')
    const sb = () => container.querySelector<HTMLElement>('[data-editor-statusbar]')!
    expect(sb().firstElementChild!.textContent).toContain('未打开仓库')
    expect(sb().firstElementChild!.textContent).not.toContain('main')
    expect(sb().lastElementChild!.textContent).toBe('')

    gitState = { isRepo: true, branch: 'feature-x', changes: [{ path: 'a.ts', status: 'M' }, { path: 'b.ts', status: '??' }] }
    // 卸载后全新挂载让 fetchGitStatusSummary 拉到 mock 真值
    act(() => { root.unmount() })
    root = createRoot(container)
    await mountEmpty('/proj')
    await act(async () => { await new Promise(r => setTimeout(r, 50)) })
    expect(sb().firstElementChild!.textContent).toContain('feature-x · 2 个改动')
    expect(sb().lastElementChild!.textContent).toBe('')
  })

  it('打开文件后非空态状态栏右段恢复 Ln / UTF-8 / 行尾 / 语言（既有行为不变）', async () => {
    await mountEmpty('/proj')
    // 点文件树文件打开（验证非空态状态栏右段恢复）
    const treeRow = await (async () => {
      for (let i = 0; i < 20; i++) {
        const el = container.querySelector<HTMLElement>('[data-tree-path="/a.ts"]')
        if (el !== null) return el
        await new Promise(r => setTimeout(r, 10))
      }
      return null
    })()
    expect(treeRow).not.toBeNull()
    await act(async () => { treeRow!.click(); await new Promise(r => setTimeout(r, 30)) })
    const right = container.querySelector<HTMLElement>('[data-editor-statusbar]')!.lastElementChild as HTMLElement
    expect(right.textContent).toContain('Ln 1, Col 1')
    expect(right.textContent).toContain('UTF-8')
  })
})

describe('4 · ⌘O / ⌘N / 窗口拖入文件；⌘P 与 ⇧⌘P 不接监听', () => {
  it('⌘O：capture 阶段 + 作用域守卫；工作区内走 openFile、区外走 openExternalPreview', async () => {
    await mountEmpty('/proj')
    // 1) 工作区内文件 → openFile('/src/a.ts')
    pickFileMock.mockResolvedValueOnce({ path: '/proj/src/a.ts', cancelled: false })
    let bubbleOnTargetFired = false
    const inner = container.querySelector('[data-tab-strip="A"]')!
    const target = inner.querySelector('[aria-label="已打开的文件"]') as HTMLElement
    const bubbleSpy = () => { bubbleOnTargetFired = true }
    target.addEventListener('keydown', bubbleSpy)
    await act(async () => {
      pressKey({ key: 'o', metaKey: true }, target)
      await new Promise(r => setTimeout(r, 30))
    })
    target.removeEventListener('keydown', bubbleSpy)
    expect(pickFileMock).toHaveBeenCalledTimes(1)
    // capture 阶段已 stopPropagation：同节点 bubble 阶段收不到
    expect(bubbleOnTargetFired).toBe(false)
    expect(container.querySelector('[data-editor-tab="/src/a.ts"]')).not.toBeNull()

    // 2) 工作区外文件 → openExternalPreview → corum-preview:// 令牌打开
    const callsBefore = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length
    pickFileMock.mockResolvedValueOnce({ path: '/outside/docs/spec.md', cancelled: false })
    await act(async () => {
      pressKey({ key: 'o', ctrlKey: true }, container.querySelector('[data-tab-strip="A"]')!)
      await new Promise(r => setTimeout(r, 30))
    })
    const extCalls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.slice(callsBefore).filter(c => String(c[0]).includes('openExternalPreview'))
    expect(extCalls.length).toBe(1)
    const extBody = JSON.parse(String(extCalls[0]![1].body))
    expect(extBody.payload.args.path).toBe('/outside/docs/spec.md')
    expect(container.querySelector('[data-editor-tab^="corum-preview://"]')).not.toBeNull()

    // 3) 编辑器列外 input 聚焦不触发
    const outsideInput = document.createElement('input')
    document.body.appendChild(outsideInput)
    outsideInput.focus()
    pressKey({ key: 'o', metaKey: true }, outsideInput)
    await act(async () => { await new Promise(r => setTimeout(r, 10)) })
    expect(pickFileMock).toHaveBeenCalledTimes(2)
    outsideInput.remove()

    // 4) 编辑器列内非 Monaco input 也不抢
    const innerInput = document.createElement('input')
    container.querySelector('[data-tab-strip="A"]')!.appendChild(innerInput)
    await act(async () => {
      pressKey({ key: 'o', metaKey: true }, innerInput)
      await new Promise(r => setTimeout(r, 10))
    })
    expect(pickFileMock).toHaveBeenCalledTimes(2)
    innerInput.remove()
  })

  it('⌘N：有根调 createUntitledTab；未打开文件夹时不建未命名 tab、不弹 SaveAsPanel', async () => {
    await mountEmpty('/proj')
    await act(async () => {
      pressKey({ key: 'n', metaKey: true }, container.querySelector('[data-tab-strip="A"]')!)
      await new Promise(r => setTimeout(r, 20))
    })
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).not.toBeNull()
    expect(document.querySelector('[data-save-as-panel]')).toBeNull()

    await mountEmpty(null)
    const ev = pressKey({ key: 'n', metaKey: true }, container.querySelector('[data-tab-strip="A"]')!)
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
    expect(ev.defaultPrevented).toBe(false)
    expect(container.querySelector('[data-editor-tab^="untitled://"]')).toBeNull()
    expect(document.querySelector('[data-save-as-panel]')).toBeNull()
    // 无根空态 `⌘N` 提示行有降级 title 说明
    expect(container.querySelector('[data-empty-shortcut="⌘N"]')?.getAttribute('title')).toBe('请先打开文件夹后再新建文件')
  })

  it('窗口拖入文件：dataTransfer.files 落点后打开工作区内文件与外部文件', async () => {
    await mountEmpty('/proj')
    const col = container.querySelector<HTMLElement>('[data-code-editor-column]')!

    // 工作区内文件（File.path）
    const inFile = new File(['x'], 'in.ts')
    Object.defineProperty(inFile, 'path', { value: '/proj/src/in.ts' })
    const inDrop = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent
    Object.defineProperty(inDrop, 'dataTransfer', {
      value: { types: ['Files'], files: [inFile], getData: () => '' },
    })
    await act(async () => {
      col.dispatchEvent(inDrop)
      await new Promise(r => setTimeout(r, 30))
    })
    expect(inDrop.defaultPrevented).toBe(true)
    expect(container.querySelector('[data-editor-tab="/src/in.ts"]')).not.toBeNull()

    // 外部文件（无 path 时用 text/uri-list）
    const outFile = new File(['y'], 'notes.txt')
    const outDrop = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent
    Object.defineProperty(outDrop, 'dataTransfer', {
      value: { types: ['Files'], files: [outFile], getData: (t: string) => t === 'text/uri-list' ? 'file:///tmp/dropped/notes.txt\n' : '' },
    })
    await act(async () => {
      col.dispatchEvent(outDrop)
      await new Promise(r => setTimeout(r, 30))
    })
    expect(outDrop.defaultPrevented).toBe(true)
    expect(container.querySelector('[data-editor-tab^="corum-preview://"]')).not.toBeNull()
  })

  it('⌘P / ⇧⌘P 不触发任何监听（不 preventDefault、不弹 pickFile、不改 DOM）', async () => {
    await mountEmpty('/proj')
    const before = container.innerHTML
    for (const init of [{ key: 'p', metaKey: true }, { key: 'p', metaKey: true, shiftKey: true }, { key: 'p', ctrlKey: true }, { key: 'p', ctrlKey: true, shiftKey: true }]) {
      let ev: KeyboardEvent
      await act(async () => {
        ev = pressKey(init, container.querySelector('[data-tab-strip="A"]')!)
        await new Promise(r => setTimeout(r, 10))
      })
      expect(ev!.defaultPrevented).toBe(false)
    }
    expect(pickFileMock).not.toHaveBeenCalled()
    expect(container.innerHTML).toBe(before)
  })
})

describe('5 · 无根空态 Globe 钮不压 tabActions', () => {
  it('`.emptyBrowserEntryBtn` right 避让 tabActions 实算宽度，`.editorActions` 尺寸未动且 Globe 钮仍渲染', async () => {
    await mountEmpty(null)
    const actions = container.querySelector('[class*="editorActions"]')!
    // 无根单栏态 explorerCollapsed 初值 false ⇒ 仅「拆分编辑器」「终端面板」2 个钮；
    // 即便 explorerCollapsed=true（N=3，多出「唤出资源管理器」）也不重叠，断言取最坏 N=3 宽度下界或实测宽度。
    const buttonCount = actions.querySelectorAll('button').length
    expect(container.querySelector('button[aria-label="拆分编辑器"]')).not.toBeNull()
    expect(container.querySelector('button[aria-label="终端面板"]')).not.toBeNull()
    expect(container.querySelector('button[aria-label="唤出资源管理器"]')).toBeNull()
    expect(buttonCount).toBe(2)

    const editorCssNoComments = editorCss.replace(/\/\*[\s\S]*?\*\//g, '')
    const actionsCss = cssRule(editorCssNoComments, '.editorActions')
    // `.editorActions` 的 padding / gap 未被改动
    expect(actionsCss).toMatch(/padding:\s*0 6px/)
    expect(actionsCss).toMatch(/gap:\s*2px/)

    const entryCss = cssRule(editorCssNoComments, '.emptyBrowserEntryBtn')
    const rightMatch = entryCss.match(/right:\s*(\d+(?:\.\d+)?)px/)
    expect(rightMatch).not.toBeNull()
    const rightPx = Number(rightMatch![1])
    // 公式：左右 padding 各 6px = 12px + 24N + 2(N-1)
    const expectedBoxWidth = 12 + 24 * buttonCount + 2 * (buttonCount - 1)
    expect(expectedBoxWidth).toBe(62)
    expect(rightPx).toBeGreaterThanOrEqual(expectedBoxWidth + 2)
    // 即便 N=3（多一个「唤出资源管理器」钮，盒宽 88px、最左钮左缘在 right 82px 处），84px 仍不压任何按钮
    expect(rightPx).toBeGreaterThanOrEqual(82 + 2)
    expect(entryCss).not.toMatch(/right:\s*8px/)

    // Globe 钮仍然渲染（未删除入口）
    expect(container.querySelector('[data-editor-action="open-builtin-browser"]')).not.toBeNull()
  })
})
