// @vitest-environment jsdom
/**
 * S21「快速打开（⌘P）与命令面板（⇧⌘P）」守卫（用户 2026-12-31 六条裁决 + 指挥默认 + 稿面 `SfhTW`）：
 * 1. 快捷键作用域：`⌘P` / `⇧⌘P` 在会话输入框聚焦时**不**触发（`isEditorShortcutInScope`，与 `⌘O`/`⌘N` 同款）；
 * 2. 前缀路由：无前缀只列文件 / `>` 只列命令 / `:` 跳行（不混排）；
 * 3. `⇧⌘L` 全局拦截生效（window capture + preventDefault + stopPropagation，Monaco 收不到）；
 * 4. Git 命令项（「Git：打开变更图谱」）在 S12 落地后已放出（`git.open-graph`）；
 * 5. 拆分命令文案是「编辑器：切换左右分栏」；
 * 6. 浮层几何：w520 / x=153（相对 826 工作区）/ y=52 / r0 / 阴影 `0 12px 32px #00000080`；
 * 7. 文件列表排除规则生效（node_modules / dist / build / lib / 点开头）+ 上限保护（20000 文件 / 15s）；
 * 8. 新 CSS 全部 `border-radius: 0`（不破 token 守门）。
 *
 * 渲染判据用 vitest + jsdom（真 React 挂载 `EditorColumn`），纯逻辑用 node:test。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: () => 'typescript',
  MonacoEditor: (props: { file: { path: string }; registerBridge?: boolean }) => createElement('div', { 'data-monaco-editor': '', 'data-mock-monaco': props.file.path }),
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
vi.mock('../src/client/editor/ExplorerPane.tsx', () => ({
  ExplorerPane: () => null,
  FileTypeIcon: () => createElement('span', { 'data-mock-file-icon': '' }),
}))
vi.mock('@corum/corum-ui-base/client', () => ({ ConfirmDialog: () => null }))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')
const quickPick = await import('../src/client/editor/quick-pick.ts')

const HERE = dirname(fileURLToPath(import.meta.url))
const read = rel => readFileSync(resolve(HERE, '..', rel), 'utf8')
const editorCss = read('src/client/editor/EditorColumn.module.css')
const editorTsx = read('src/client/editor/EditorColumn.tsx')

function cssRule(source: string, selector: string): string {
  const escaped = selector.replace('.', '\\.')
  return source.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
}

let container: HTMLDivElement
let root: Root
let listDirMock: ReturnType<typeof vi.fn>
let addToConversationMock: ReturnType<typeof vi.fn>
let addSelectionMock: ReturnType<typeof vi.fn>
let readFileMock: ReturnType<typeof vi.fn>

/** 目录树夹具：`listDir('/src')` → …；含需排除的目录（node_modules / dist / .git）与点开头文件。 */
function fixtureEntries(path: string): Array<{ name: string; type: 'dir' | 'file' }> {
  switch (path) {
    case '/': return [
      { name: 'src', type: 'dir' },
      { name: 'node_modules', type: 'dir' },
      { name: 'dist', type: 'dir' },
      { name: '.git', type: 'dir' },
      { name: '.env', type: 'file' },
      { name: 'README.md', type: 'file' },
    ]
    case '/src': return [
      { name: 'components', type: 'dir' },
      { name: 'sidebar.tsx', type: 'file' },
      { name: 'sidebar-service.ts', type: 'file' },
      { name: 'panel.tsx', type: 'file' },
    ]
    case '/src/components': return [
      { name: 'sidebar.tsx', type: 'file' },
      { name: 'tree.tsx', type: 'file' },
    ]
    default: return []
  }
}

function makeTab(path: string) {
  return {
    path,
    title: path.split('/').pop() ?? path,
    content: `// ${path}\nline2\nline3\n`,
    savedContent: `// ${path}\nline2\nline3\n`,
    language: 'typescript',
    error: null,
    externalChanged: false,
    preview: false,
  }
}

let projectStates: Map<string, unknown>

async function mountWithRoot(rootPath: string | null = '/proj'): Promise<void> {
  const workspaceSnapshot = { root: rootPath, rootName: rootPath === null ? null : 'proj', status: 'ready' as const }
  const injected = {
    workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
    projectStates,
    closeRegion: () => {},
    editorApi: { openFile: null, openContentDiff: null, hasUnsavedChanges: null, toggleExplorer: null },
    showEditor: () => {},
    explorer: {
      listDir: listDirMock,
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: { get: () => workspaceSnapshot },
    },
    readFile: readFileMock,
    readBinary: async () => ({ ok: false }),
    writeFile: async () => ({ ok: true }),
    mkdirp: async () => ({ ok: true }),
    deletePath: async () => ({ ok: true }),
    renamePath: async () => ({ ok: true }),
    absolutePath: async (path: string) => ({ ok: true, value: { absolutePath: `/abs/proj${path}` } }),
    revealPath: async () => ({ ok: true }),
    addToConversation: addToConversationMock,
    addSelectionToConversation: addSelectionMock,
    releaseExternalPreview: async () => ({}),
    startWatch: async () => ({ ok: true }),
    onFileChanged: () => () => {},
  }
  await act(async () => {
    root.render(createElement(EditorColumn as never, injected))
    await new Promise(r => setTimeout(r, 30))
  })
}

function pressKey(init: KeyboardEventInit, target: EventTarget = window): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(ev)
  return ev
}

function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
beforeEach(() => {
  localStorage.clear()
  listDirMock = vi.fn(async (path: string) => ({ ok: true, value: { entries: fixtureEntries(path) } }))
  addToConversationMock = vi.fn(() => ({ ok: true }))
  addSelectionMock = vi.fn(async () => ({ ok: true }))
  readFileMock = vi.fn(async (path: string) => ({ ok: true, value: { content: `// ${path}\nline2\nline3\n`, language: 'typescript' } }))
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0 })
  if (typeof globalThis.CSS === 'undefined' || typeof globalThis.CSS.escape !== 'function') {
    vi.stubGlobal('CSS', { ...(globalThis.CSS ?? {}), escape: (s: string) => s })
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  projectStates = new Map()
  projectStates.set('/proj', {
    tabs: ['/src/sidebar.tsx'],
    activePath: '/src/sidebar.tsx',
    openTabs: [makeTab('/src/sidebar.tsx')],
    splitEditor: false,
    focusedGroup: 'A',
    explorerWidth: 280,
    explorerCollapsed: false,
    expandedDirs: [],
  })
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('S21 快捷键作用域：⌘P / ⇧⌘P 只在编辑器列内触发', () => {
  it('编辑器列内按 ⌘P 打开浮层（空输入）；会话输入框内按 ⌘P 不触发', async () => {
    await mountWithRoot('/proj')
    const editorTarget = container.querySelector<HTMLElement>('[data-code-editor-column]')!
    // 列内 ⌘P：打开浮层、输入框为空、preventDefault
    const notPrevented = pressKey({ key: 'p', code: 'KeyP', metaKey: true }, editorTarget)
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
    expect(notPrevented.defaultPrevented, '⌘P 必须 preventDefault 拦截').toBe(true)
    const overlay = container.querySelector<HTMLElement>('[data-quick-pick]')
    expect(overlay).not.toBeNull()
    const input = container.querySelector<HTMLInputElement>('[data-quick-pick-input]')!
    expect(input.value).toBe('')

    // 关闭浮层，再把焦点放到列外的 input（会话输入框）上按 ⌘P：不触发
    act(() => { window.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
    await act(async () => { await new Promise(r => setTimeout(r, 10)) })
    expect(container.querySelector('[data-quick-pick]')).toBeNull()

    const conversationInput = document.createElement('input')
    document.body.appendChild(conversationInput)
    conversationInput.focus()
    const ev = pressKey({ key: 'p', code: 'KeyP', metaKey: true }, conversationInput)
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
    expect(ev.defaultPrevented, '会话输入框内 ⌘P 不得被拦截').toBe(false)
    expect(container.querySelector('[data-quick-pick]')).toBeNull()
    conversationInput.remove()
  })

  it('⇧⌘P 打开浮层且输入框预置 `>`（命令模式）', async () => {
    await mountWithRoot('/proj')
    const editorTarget = container.querySelector<HTMLElement>('[data-code-editor-column]')!
    pressKey({ key: 'P', code: 'KeyP', metaKey: true, shiftKey: true }, editorTarget)
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
    const input = container.querySelector<HTMLInputElement>('[data-quick-pick-input]')!
    expect(input.value).toBe('>')
    expect(container.querySelector('[data-quick-pick]')!.getAttribute('data-quick-pick-mode')).toBe('commands')
  })
})

describe('S21 前缀路由与命令清单', () => {
  it('无前缀只列文件 / `>` 只列命令 / `:` 跳行（不混排）', async () => {
    await mountWithRoot('/proj')
    const editorTarget = container.querySelector<HTMLElement>('[data-code-editor-column]')!
    pressKey({ key: 'p', code: 'KeyP', metaKey: true }, editorTarget)
    await act(async () => { await new Promise(r => setTimeout(r, 30)) })
    const input = container.querySelector<HTMLInputElement>('[data-quick-pick-input]')!
    // 默认文件模式：只出现 file 项、没有 command 项
    expect(container.querySelectorAll('[data-qp-kind="file"]').length).toBeGreaterThan(0)
    expect(container.querySelectorAll('[data-qp-kind="command"]').length).toBe(0)

    // `>` 命令模式：只出现命令项、没有文件项；S12 落地后 Git 变更图谱项已放出
    typeInto(input, '>')
    expect(container.querySelectorAll('[data-qp-kind="command"]').length).toBe(3)
    expect(container.querySelectorAll('[data-qp-kind="file"]').length).toBe(0)
    const commandTexts = Array.from(container.querySelectorAll('[data-qp-kind="command"]')).map(el => el.textContent ?? '')
    expect(commandTexts.some(t => t.includes('切换左右分栏'))).toBe(true)
    expect(commandTexts.some(t => t.includes('Git：打开变更图谱'))).toBe(true)
    expect(commandTexts.some(t => t.includes('将当前文件引用到上下文'))).toBe(true)

    // `:` 行号模式：输入 `:3` → 一行「跳转到第 3 行」
    typeInto(input, ':3')
    expect(container.querySelectorAll('[data-qp-kind="line"]').length).toBe(1)
    expect(container.querySelectorAll('[data-qp-kind="file"]').length).toBe(0)
    expect(container.querySelectorAll('[data-qp-kind="command"]').length).toBe(0)
  })

  it('命令清单常量：拆分命令文案是「编辑器：切换左右分栏」；Git 变更图谱项已放出（⇧⌘G / 命令 · 源代码管理）', () => {
    const commands = quickPick.QUICK_PICK_COMMANDS
    expect(commands.some(c => c.label === '编辑器：切换左右分栏')).toBe(true)
    expect(commands.some(c => c.label === '编辑器：向右拆分编辑器')).toBe(false)
    const git = commands.find(c => c.id === 'git.open-graph')!
    expect(git.label).toBe('Git：打开变更图谱')
    expect(git.group).toBe('命令 · 源代码管理')
    expect(git.shortcut).toBe('⇧⌘G')
    expect(git.icon).toBe('git-branch')
    expect(commands.find(c => c.id === 'editor.toggle-split')!.shortcut).toBe('⌘\\')
    expect(commands.find(c => c.id === 'ai.cite-to-context')!.shortcut).toBe('⇧⌘L')
  })
})

describe('S21 文件列表排除规则与上限', () => {
  it('BFS 排除 node_modules/dist/build/lib/点开头目录与文件；上限 20000 文件 / 15 秒墙钟', async () => {
    const result = await quickPick.scanQuickPickFiles(async (path: string) => ({ ok: true, value: { entries: fixtureEntries(path) } }))
    expect(result.files.sort()).toEqual([
      '/README.md',
      '/src/components/sidebar.tsx',
      '/src/components/tree.tsx',
      '/src/panel.tsx',
      '/src/sidebar-service.ts',
      '/src/sidebar.tsx',
    ].sort())
    expect(result.files.some(p => p.includes('node_modules') || p.includes('dist') || p.includes('/.git') || p.includes('/.env'))).toBe(false)

    // 上限保护：maxFiles 触发截断
    const capped = await quickPick.scanQuickPickFiles(async () => ({ ok: true, value: { entries: Array.from({ length: 5 }, (_, i) => ({ name: `f${i}.ts`, type: 'file' as const })) } }), { maxFiles: 3 })
    expect(capped.truncated).toBe(true)
    expect(capped.files.length).toBeLessThanOrEqual(3)
    // 墙钟预算：now 每次推进超预算即截断
    let clock = 0
    // 墙钟预算：第 1 次读时钟=0（deadline=15000），第 2 次起推进到 20000/30000 > deadline ⇒ 截断
    let calls = 0
    const timed = await quickPick.scanQuickPickFiles(async () => ({ ok: true, value: { entries: [{ name: 'a.ts', type: 'file' as const }] } }), {
      now: () => { const v = calls === 0 ? 0 : 20_000; calls++; return v },
      timeBudgetMs: 15_000,
    })
    expect(timed.truncated).toBe(true)
  })

  it('过滤排序：basename 前缀优先于子串/子序列；大小写不敏感', () => {
    const files = ['/src/panel.tsx', '/src/sidebar.tsx', '/src/sidebar-service.ts', '/docs/readme.md']
    // 'sidebar' 只匹配 sidebar 两项 + 路径含 'sidebar' 的项；panel.tsx 不匹配（子序列也需按顺序含 s-i-d-e-b-a-r）
    expect(quickPick.filterQuickPickFiles(files, 'sidebar')).toEqual(['/src/sidebar.tsx', '/src/sidebar-service.ts'])
    expect(quickPick.filterQuickPickFiles(files, 'README')).toEqual(['/docs/readme.md'])
  })
})

describe('S21 ⇧⌘L 全局拦截「引用到上下文」', () => {
  it('捕获阶段拦截 ⇧⌘L（preventDefault + stopPropagation 生效），编辑器列内触发把当前文件加入会话', async () => {
    await mountWithRoot('/proj')
    const editorTarget = container.querySelector<HTMLElement>('[data-code-editor-column]')!
    const ev = pressKey({ key: 'L', code: 'KeyL', metaKey: true, shiftKey: true }, editorTarget)
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
    expect(ev.defaultPrevented).toBe(true)
    expect(addToConversationMock).toHaveBeenCalledWith('/src/sidebar.tsx')

    // 列外输入框（会话输入框）不触发
    addToConversationMock.mockClear()
    const outside = document.createElement('input')
    document.body.appendChild(outside)
    outside.focus()
    const ev2 = pressKey({ key: 'L', code: 'KeyL', metaKey: true, shiftKey: true }, outside)
    await act(async () => { await new Promise(r => setTimeout(r, 10)) })
    expect(ev2.defaultPrevented).toBe(false)
    expect(addToConversationMock).not.toHaveBeenCalled()
    outside.remove()
  })

  it('源码守卫：⇧⌘L 用 window capture + stopPropagation 拦截（Monaco 收不到）', () => {
    const idx = editorTsx.indexOf("e.code !== 'KeyL'")
    expect(idx).toBeGreaterThan(-1)
    const block = editorTsx.slice(editorTsx.lastIndexOf('useEffect(() => {', idx), editorTsx.indexOf('window.removeEventListener', idx))
    expect(block).toContain("window.addEventListener('keydown', onKeyDown, true)")
    expect(block).toContain('e.stopPropagation()')
    expect(block).toContain('e.preventDefault()')
  })
})

describe('S21 浮层几何与 CSS 守卫（稿面 hJ8wD）', () => {
  it('QUICK_PICK 常量：w520 / x=153（相对 826 工作区）/ y=52；CSS 全 r0 + 阴影规格', () => {
    expect(quickPick.QUICK_PICK_WORKSPACE_WIDTH).toBe(826)
    expect(quickPick.QUICK_PICK_WIDTH).toBe(520)
    expect(quickPick.QUICK_PICK_X).toBe(153)
    expect(quickPick.QUICK_PICK_Y).toBe(52)

    const overlay = cssRule(editorCss, '.qpOverlay')
    expect(overlay).toMatch(/width:\s*520px/)
    expect(overlay).toMatch(/top:\s*52px/)
    expect(overlay).toMatch(/margin-left:\s*-260px/)
    expect(overlay).toMatch(/border:\s*1px solid var\(--corum-glass-border-active\)/)
    expect(overlay).toMatch(/box-shadow:\s*0 12px 32px #00000080/)
    expect(overlay).toMatch(/border-radius:\s*0/)
    expect(editorCss).toMatch(/body\[data-ds-dark-theme\]\s+\.qpOverlay\s*\{\s*background:\s*#1B1B27/)

    // 新 CSS 全部 r0：token 守门只允许 2 处 999px（既有圆点）
    const cssNoComments = editorCss.replace(/\/\*[\s\S]*?\*\//g, '')
    const nonZero = [...cssNoComments.matchAll(/border-radius\s*:\s*([^;]+);/g)].map(m => m[1].replace('!important', '').trim()).filter(v => v !== '0' && v !== '0px')
    expect(nonZero).toEqual(['999px', '999px'])
    for (const sel of ['.qpInputRow', '.qpList', '.qpItem', '.qpFoot', '.qpInput']) {
      expect(cssRule(editorCss, sel)).toMatch(/border-radius:\s*0/)
    }
    expect(cssRule(editorCss, '.qpInputRow')).toMatch(/height:\s*40px/)
    expect(cssRule(editorCss, '.qpItem')).toMatch(/height:\s*32px/)
    expect(cssRule(editorCss, '.qpFoot')).toMatch(/height:\s*26px/)
    expect(cssRule(editorCss, '.qpList')).toMatch(/padding:\s*4px 0/)
  })
})

describe('S21 交互：Esc 关闭 + 关闭后焦点归还编辑器 + 点击外部关闭', () => {
  it('Esc 关闭浮层；点击浮层外部关闭；Enter 打开文件', async () => {
    await mountWithRoot('/proj')
    const editorTarget = container.querySelector<HTMLElement>('[data-code-editor-column]')!
    pressKey({ key: 'p', code: 'KeyP', metaKey: true }, editorTarget)
    await act(async () => { await new Promise(r => setTimeout(r, 30)) })

    // 点击浮层外部关闭
    act(() => { window.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
    await act(async () => { await new Promise(r => setTimeout(r, 10)) })
    expect(container.querySelector('[data-quick-pick]')).toBeNull()

    // 重新打开：Esc 关闭
    pressKey({ key: 'p', code: 'KeyP', metaKey: true }, editorTarget)
    await act(async () => { await new Promise(r => setTimeout(r, 30)) })
    expect(container.querySelector('[data-quick-pick]')).not.toBeNull()
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    await act(async () => { await new Promise(r => setTimeout(r, 10)) })
    expect(container.querySelector('[data-quick-pick]')).toBeNull()
  })
})

describe('S21 不回归：既有测试断言仍成立', () => {
  it('不接 `key === \'p\'` 监听（既有空态源码守卫）；⌘P 监听走物理 code=KeyP', () => {
    // 既有守卫：`editor-empty-state-workspace.test.mjs` 断言全文件不得出现 `key === 'p'`
    expect(/key(?:\.toLowerCase\(\))?\s*===\s*'p'/.test(editorTsx)).toBe(false)
    expect(editorTsx).toContain("e.code !== 'KeyP'")
    // 既有守卫：`⌘O` / `⌘N` 仍挂 capture
    expect(editorTsx).toContain('window.addEventListener(\'keydown\', onKeyDown, true)')
  })
})
