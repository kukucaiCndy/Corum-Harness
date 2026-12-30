// @vitest-environment jsdom
/**
 * S24 资源管理器行内新建/重命名整改守卫（`R3egnb` / `zU705` / `W1UU5S` / `dHgst`）：
 * 1. P0-1：三个行内 input（根目录新建 / 子目录新建 / 重命名）按 Backspace / 方向键不冒泡到 `onTreeKeyDown`
 *    ⇒ 不弹删除确认、`defaultPrevented === false`（字符可正常删）、方向键不跳走树选中。
 * 2. P1 IME：重命名 Enter 带 `isComposing === true` 不提交，`isComposing === false` 才提交。
 * 3. P1 model：`movePath`（重命名 / 目录重命名）成功后旧路径（含已打开子文件旧路径）进 `disposePaths`、
 *    tab `language` 按新后缀重算、`content` 从磁盘重读（非旧缓冲），⌘S 写新路径且不回退；失败文案区分「重命名失败」「移动失败」。
 * 4. P0 客户端校验与 RPC 失败保留输入行：非法字符 / 空串 / `.` / `..` / 超长名 / 可见重名拒绝提交并保留输入行 + 错误提示；
 *    `onCreateFile` / `onRenamePath` 返回 false（对应 RPC `ok: false`）时输入行保留。
 * 5. 视觉：`zU705` h26 / `$accent-tint` / inner accent 描边 / JetBrains Mono 12 / `⏎ 确认` / 图标 12 随扩展名联动；
 *    `W1UU5S` h30 / `$bg-deep` / SlidersHorizontal 11 / JetBrains Mono 11.5 / 「N 项匹配」；
 *    `dHgst` w360 / r0 / `$menu-bg` / `1px $glass-border-active` / 阴影 / trash-2 / 危险键样式，文案不含「废纸篓」。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ExplorerPane, type ExplorerPaneProps, validateInlineName } from '../src/client/editor/ExplorerPane.tsx'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let mockMonacoProps: Array<{ file: { path: string; value: string; language: string }; onContentChange?: (v: string) => void; disposePaths?: readonly string[] }> = []

vi.mock('../src/client/editor/MonacoEditor.tsx', () => {
  const languageFromPath = (path: string, fallback: string): string => {
    const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
    if (ext === 'ts' || ext === 'tsx') return 'typescript'
    if (ext === 'js' || ext === 'jsx') return 'javascript'
    if (ext === 'md') return 'markdown'
    if (ext === 'css') return 'css'
    return fallback
  }
  return {
    languageFromPath,
    MonacoEditor: (props: { file: { path: string; value: string; language: string }; onContentChange?: (v: string) => void; disposePaths?: readonly string[] }) => {
      mockMonacoProps.push(props)
      return createElement('textarea', {
        'data-mock-monaco': props.file.path,
        value: props.file.value,
        onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => props.onContentChange?.(e.target.value),
      })
    },
  }
})
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({ DiffViewer: () => null }))
vi.mock('../src/client/editor/PreviewView.tsx', () => ({
  ImagePreview: () => null,
  MarkdownPreview: () => null,
  SvgPreview: () => null,
  VideoPreview: () => null,
}))
vi.mock('../src/client/editor/BrowserPanel.tsx', () => ({ BrowserPanel: () => null }))
vi.mock('@corum/corum-ui-base/client', () => ({
  ConfirmDialog: (props: { title: string; message: string }) =>
    createElement('div', { 'data-shared-confirm-dialog': '', role: 'alertdialog' }, `${props.title}|${props.message}`),
}))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')

const explorerCss = readFileSync(resolve(__dirname, '../src/client/editor/ExplorerPane.module.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const deleteCss = readFileSync(resolve(__dirname, '../src/client/editor/DeleteConfirmDialog.module.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const deleteTsx = readFileSync(resolve(__dirname, '../src/client/editor/DeleteConfirmDialog.tsx'), 'utf8')

function ruleOf(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
}

const BASE_TREE: Record<string, { name: string; type: 'dir' | 'file' }[]> = {
  '/': [{ name: 'src', type: 'dir' }, { name: 'README.md', type: 'file' }, { name: 'theme.css', type: 'file' }],
  '/src': [{ name: 'main.ts', type: 'file' }, { name: 'panel.tsx', type: 'file' }],
}

function makeProps(overrides: Partial<ExplorerPaneProps> = {}): ExplorerPaneProps {
  return {
    listDir: async (p: string) => ({ ok: true, value: { entries: BASE_TREE[p] ?? [] } }),
    generation: { getSnapshot: () => 0, subscribe: () => () => {} },
    workspaceRoot: { get: () => ({ root: '/proj', rootName: 'proj' }) },
    projectRoot: '/proj',
    onToggleCollapsed: () => {},
    onOpenFile: () => {},
    activeFilePath: null,
    expandedPaths: ['/src'],
    onExpandedChange: () => {},
    refreshGen: 0,
    onCreateFile: () => {},
    onCreateFolder: () => {},
    onDeletePath: () => {},
    onRenamePath: () => {},
    onMovePath: () => {},
    onCopyPath: () => {},
    getAbsolutePath: async () => null,
    revealInFinder: () => {},
    onAddToChat: () => {},
    ...overrides,
  }
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  localStorage.clear()
  mockMonacoProps = []
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
  Element.prototype.scrollIntoView = () => {}
  if (typeof globalThis.CSS === 'undefined' || typeof globalThis.CSS.escape !== 'function') {
    vi.stubGlobal('CSS', { ...(globalThis.CSS ?? {}), escape: (s: string) => s })
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  document.body.querySelectorAll('[role="alertdialog"]').forEach(el => el.remove())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function renderPane(props: ExplorerPaneProps): Promise<void> {
  await act(async () => {
    root.render(createElement(ExplorerPane, props))
    await new Promise(r => setTimeout(r, 20))
  })
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise(r => setTimeout(r, 20))
  })
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function dispatchKey(el: Element, init: KeyboardEventInit): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  act(() => { el.dispatchEvent(ev) })
  return ev
}

function pressContextItem(nodePath: string, label: string): void {
  act(() => {
    container.querySelector<HTMLElement>(`[data-tree-path="${nodePath}"]`)!.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 }),
    )
  })
  const items = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[class*="contextMenu"] button'))
  const btn = items.find(b => b.textContent === label)
  expect(btn, `右键菜单项「${label}」应存在`).toBeDefined()
  act(() => { btn!.click() })
}

function selectedPaths(): (string | null)[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[class*="nodeSelected"][data-tree-path]')).map(el => el.getAttribute('data-tree-path'))
}

function treeSelected(path: string): boolean {
  return selectedPaths().includes(path)
}

async function mountEditor(disk: Record<string, string>, failRename = false) {
  const writeFile = vi.fn(async (p: string, content: string) => { disk[p] = content; return { ok: true } })
  const readFile = vi.fn(async (p: string) => {
    if (!(p in disk)) return { ok: false, error: { message: 'ENOENT' } }
    return { ok: true, value: { content: disk[p], language: p.endsWith('.ts') ? 'typescript' : p.endsWith('.js') ? 'javascript' : 'plaintext' } }
  })
  const renamePath = vi.fn(async (from: string, to: string) => {
    if (failRename) return { ok: false, error: { message: 'EACCES target denied' } }
    if (from in disk) {
      disk[to] = disk[from]
      delete disk[from]
      return { ok: true }
    }
    const children = Object.keys(disk).filter(k => k.startsWith(`${from}/`))
    if (children.length === 0) return { ok: false, error: { message: 'ENOENT' } }
    for (const c of children) {
      disk[to + c.slice(from.length)] = disk[c]
      delete disk[c]
    }
    return { ok: true }
  })
  const deletePath = vi.fn(async (p: string) => { delete disk[p]; return { ok: true } })
  const projectStates = new Map<string, unknown>()
  projectStates.set('/proj', {
    tabs: ['/src/a.ts'], activePath: '/src/a.ts', openTabs: [], expandedDirs: ['/src'],
    explorerCollapsed: false, explorerWidth: 280,
  })
  const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
  const injected = {
    workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
    projectStates,
    closeRegion: () => {},
    editorApi: { openFile: null, openContentDiff: null, hasUnsavedChanges: null, toggleExplorer: null },
    showEditor: () => {},
    explorer: {
      listDir: async (p: string) => {
        const prefix = p === '/' ? '' : p
        const names = new Map<string, 'dir' | 'file'>()
        for (const key of Object.keys(disk)) {
          if (!key.startsWith(`${prefix}/`)) continue
          const rest = key.slice(prefix.length + 1)
          const seg = rest.split('/')[0]
          names.set(seg, rest.includes('/') ? 'dir' : (names.get(seg) ?? 'file'))
        }
        return { ok: true, value: { entries: Array.from(names.entries()).map(([name, type]) => ({ name, type })) } }
      },
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: { get: () => workspaceSnapshot },
    },
    readFile,
    readBinary: async () => ({ ok: false }),
    writeFile,
    mkdirp: async () => ({ ok: true }),
    deletePath,
    renamePath,
    absolutePath: async (p: string) => ({ ok: true, value: { absolutePath: `/proj${p}` } }),
    revealPath: async () => ({ ok: true }),
    addToConversation: () => ({ ok: true }),
    addSelectionToConversation: async () => ({ ok: true }),
    releaseExternalPreview: async () => {},
    startWatch: async () => ({ ok: true }),
    onFileChanged: () => () => {},
  }
  await act(async () => {
    root.render(createElement(EditorColumn as never, injected))
    await new Promise(r => setTimeout(r, 30))
  })
  await act(async () => {
    await (injected.editorApi.openFile as unknown as ((p: string) => Promise<void>) | null)?.('/src/a.ts')
    await new Promise(r => setTimeout(r, 30))
  })
  return { writeFile, readFile, renamePath, deletePath }
}

describe('S24 P0-1 · 行内输入框 Backspace / 方向键不冒泡到树', () => {
  it('三个 input（根新建 / 子目录新建 / 重命名）Backspace defaultPrevented=false、不弹删除确认、字符可删，方向键不跳树选中', async () => {
    const onDeletePath = vi.fn()
    const onCreateFile = vi.fn()
    const onRenamePath = vi.fn()

    // 1) 根目录新建 input
    await renderPane(makeProps({ onDeletePath, onCreateFile, expandedPaths: [] }))
    act(() => { container.querySelector<HTMLElement>('[data-tree-path="/README.md"]')!.click() })
    expect(treeSelected('/README.md')).toBe(true)
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!.click() })
    act(() => {
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find(b => b.querySelector('[class*="moreMenuLabel"]')?.textContent === '新建文件')!.click()
    })
    let input = container.querySelector<HTMLInputElement>('[data-inline-input-row="create"] input')!
    expect(input).not.toBeNull()
    setInputValue(input, 'ab')
    input.focus()
    input.setSelectionRange(1, 1)
    expect(dispatchKey(input, { key: 'Backspace' }).defaultPrevented).toBe(false)
    expect(onDeletePath).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    setInputValue(input, 'a')
    expect(input.value).toBe('a')
    expect(dispatchKey(input, { key: 'ArrowDown' }).defaultPrevented).toBe(false)
    expect(dispatchKey(input, { key: 'ArrowRight' }).defaultPrevented).toBe(false)
    expect(treeSelected('/README.md')).toBe(true)
    dispatchKey(input, { key: 'Escape' })
    await flush()
    expect(container.querySelector('[data-inline-input-row="create"]')).toBeNull()

    // 2) 子目录新建 input（/src 下，注意选中 /src 时焦点目录是 /src，新建行落 /src 子级首位）
    await renderPane(makeProps({ onDeletePath, onCreateFile }))
    pressContextItem('/src', '新建文件')
    const selectedBefore = selectedPaths()
    expect(selectedBefore).toEqual(['/src'])
    input = container.querySelector<HTMLInputElement>('[data-inline-input-row="create"] input')!
    expect(input).not.toBeNull()
    setInputValue(input, 'xy')
    input.focus()
    expect(dispatchKey(input, { key: 'Backspace' }).defaultPrevented).toBe(false)
    expect(onDeletePath).not.toHaveBeenCalled()
    dispatchKey(input, { key: 'ArrowDown' })
    dispatchKey(input, { key: 'ArrowUp' })
    expect(selectedPaths()).toEqual(selectedBefore)
    dispatchKey(input, { key: 'Escape' })
    await flush()

    // 3) 重命名 input（/README.md；重命名行替换该树行按钮，故用受控 selectionPaths + onSelectionChange spy 断言选中未跳走）
    const onSelectionChange = vi.fn()
    await renderPane(makeProps({ onDeletePath, onCreateFile, onRenamePath, selectionPaths: ['/theme.css'], onSelectionChange }))
    pressContextItem('/README.md', '重命名')
    const renameInput = container.querySelector<HTMLInputElement>('[data-inline-input-row="rename"] input')!
    expect(renameInput).not.toBeNull()
    onSelectionChange.mockClear()
    setInputValue(renameInput, 'renamed.md')
    renameInput.focus()
    renameInput.setSelectionRange(3, 3)
    expect(dispatchKey(renameInput, { key: 'Backspace' }).defaultPrevented).toBe(false)
    expect(dispatchKey(renameInput, { key: 'Delete' }).defaultPrevented).toBe(false)
    expect(onDeletePath).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    expect(dispatchKey(renameInput, { key: 'ArrowDown' }).defaultPrevented).toBe(false)
    expect(dispatchKey(renameInput, { key: 'ArrowRight' }).defaultPrevented).toBe(false)
    expect(onSelectionChange).not.toHaveBeenCalled()
    expect(onRenamePath).not.toHaveBeenCalled()
  })
})

describe('S24 P1 · 重命名中文输入法 Enter 顺序', () => {
  it('isComposing=true 按 Enter 不提交；isComposing=false 按 Enter 才提交', async () => {
    const onRenamePath = vi.fn(async () => true)
    await renderPane(makeProps({ onRenamePath }))
    pressContextItem('/README.md', '重命名')
    const input = container.querySelector<HTMLInputElement>('[data-inline-input-row="rename"] input')!
    expect(input).not.toBeNull()
    setInputValue(input, '说明.md')
    const composing = dispatchKey(input, { key: 'Enter', isComposing: true })
    await flush()
    expect(composing.defaultPrevented).toBe(false)
    expect(onRenamePath).not.toHaveBeenCalled()
    expect(container.querySelector('[data-inline-input-row="rename"]')).not.toBeNull()

    dispatchKey(input, { key: 'Enter', isComposing: false })
    await flush()
    expect(onRenamePath).toHaveBeenCalledTimes(1)
    expect(onRenamePath).toHaveBeenCalledWith('/README.md', '说明.md')
    expect(container.querySelector('[data-inline-input-row="rename"]')).toBeNull()
  })
})

describe('S24 P0 · 客户端非法字符 / 重名预检与 RPC 失败保留输入行', () => {
  it('validateInlineName 拒绝 / \\ 空串 . .. 超长名与控制字符', () => {
    for (const bad of ['', '   ', '.', '..', 'a/b.ts', 'a\\b.ts', 'a\u0000b', 'x'.repeat(256)]) {
      expect(validateInlineName(bad), `应拒绝 ${JSON.stringify(bad)}`).not.toBeNull()
    }
    expect(validateInlineName('normal-name.ts')).toBeNull()
    expect(validateInlineName('中文 名.tsx')).toBeNull()
  })

  it('新建非法字符 / 可见重名：拒绝提交 + 输入行保留 + 错误提示', async () => {
    const onCreateFile = vi.fn(async () => true)
    await renderPane(makeProps({ onCreateFile }))

    const openRootCreate = (): HTMLInputElement => {
      act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!.click() })
      act(() => {
        Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
          .find(b => b.querySelector('[class*="moreMenuLabel"]')?.textContent === '新建文件')!.click()
      })
      return container.querySelector<HTMLInputElement>('[data-inline-input-row="create"] input')!
    }

    for (const bad of ['a/b.ts', 'a\\b.ts', '   ', '.', '..']) {
      const input = openRootCreate()
      setInputValue(input, bad)
      dispatchKey(input, { key: 'Enter' })
      await flush()
      expect(onCreateFile, `不应提交 ${JSON.stringify(bad)}`).not.toHaveBeenCalled()
      expect(container.querySelector('[data-inline-input-row="create"]')).not.toBeNull()
      expect(container.querySelector('[data-inline-error="create"]')?.textContent?.length).toBeGreaterThan(0)
      dispatchKey(input, { key: 'Escape' })
      await flush()
    }

    const longInput = openRootCreate()
    setInputValue(longInput, 'x'.repeat(256))
    dispatchKey(longInput, { key: 'Enter' })
    await flush()
    expect(onCreateFile).not.toHaveBeenCalled()
    expect(container.querySelector('[data-inline-error="create"]')?.textContent).toContain('名称过长')
    dispatchKey(longInput, { key: 'Escape' })
    await flush()

    const dupInput = openRootCreate()
    setInputValue(dupInput, 'README.md')
    dispatchKey(dupInput, { key: 'Enter' })
    await flush()
    expect(onCreateFile).not.toHaveBeenCalled()
    expect(container.querySelector('[data-inline-input-row="create"]')).not.toBeNull()
    expect(container.querySelector('[data-inline-error="create"]')?.textContent).toContain('已存在同名文件/文件夹')
    setInputValue(dupInput, 'README-2.md')
    dispatchKey(dupInput, { key: 'Enter' })
    await flush()
    expect(onCreateFile).toHaveBeenCalledWith('/', 'README-2.md')
    expect(container.querySelector('[data-inline-input-row="create"]')).toBeNull()
  })

  it('新建文件夹重名同样拒绝提交；重命名同名兄弟拒绝提交', async () => {
    const onCreateFolder = vi.fn(async () => true)
    const onRenamePath = vi.fn(async () => true)
    await renderPane(makeProps({ onCreateFolder, onRenamePath }))
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!.click() })
    act(() => {
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find(b => b.querySelector('[class*="moreMenuLabel"]')?.textContent === '新建文件夹')!.click()
    })
    const dirInput = container.querySelector<HTMLInputElement>('[data-inline-input-row="create"] input')!
    setInputValue(dirInput, 'src')
    dispatchKey(dirInput, { key: 'Enter' })
    await flush()
    expect(onCreateFolder).not.toHaveBeenCalled()
    expect(container.querySelector('[data-inline-error="create"]')?.textContent).toContain('已存在同名文件/文件夹')
    dispatchKey(dirInput, { key: 'Escape' })
    await flush()

    pressContextItem('/src/main.ts', '重命名')
    const renameInput = container.querySelector<HTMLInputElement>('[data-inline-input-row="rename"] input')!
    setInputValue(renameInput, 'panel.tsx')
    dispatchKey(renameInput, { key: 'Enter' })
    await flush()
    expect(onRenamePath).not.toHaveBeenCalled()
    expect(container.querySelector('[data-inline-input-row="rename"]')).not.toBeNull()
    expect(container.querySelector('[data-inline-error="rename"]')?.textContent).toContain('已存在同名文件/文件夹')
  })

  it('RPC 失败（onCreateFile / onRenamePath 返回 false 或抛错）：输入行不关闭 + 草稿保留 + 错误提示', async () => {
    const onCreateFile = vi.fn(async () => false)
    await renderPane(makeProps({ onCreateFile }))
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!.click() })
    act(() => {
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find(b => b.querySelector('[class*="moreMenuLabel"]')?.textContent === '新建文件')!.click()
    })
    const input = container.querySelector<HTMLInputElement>('[data-inline-input-row="create"] input')!
    setInputValue(input, 'keep-me.ts')
    dispatchKey(input, { key: 'Enter' })
    await flush()
    expect(onCreateFile).toHaveBeenCalledWith('/', 'keep-me.ts')
    expect(container.querySelector('[data-inline-input-row="create"]')).not.toBeNull()
    expect(container.querySelector<HTMLInputElement>('[data-inline-input-row="create"] input')!.value).toBe('keep-me.ts')
    expect(container.querySelector('[data-inline-error="create"]')).not.toBeNull()

    dispatchKey(input, { key: 'Escape' })
    await flush()
    const onRenameFalse = vi.fn(async () => false)
    await renderPane(makeProps({ onRenamePath: onRenameFalse }))
    pressContextItem('/README.md', '重命名')
    const r1 = container.querySelector<HTMLInputElement>('[data-inline-input-row="rename"] input')!
    setInputValue(r1, 'still-here.md')
    dispatchKey(r1, { key: 'Enter' })
    await flush()
    expect(container.querySelector('[data-inline-input-row="rename"]')).not.toBeNull()
    expect(container.querySelector<HTMLInputElement>('[data-inline-input-row="rename"] input')!.value).toBe('still-here.md')
    expect(container.querySelector('[data-inline-error="rename"]')?.textContent?.length).toBeGreaterThan(0)
    dispatchKey(r1, { key: 'Escape' })
    await flush()

    const onRenameThrow = vi.fn(async () => { throw new Error('EACCES permission denied') })
    await renderPane(makeProps({ onRenamePath: onRenameThrow }))
    pressContextItem('/README.md', '重命名')
    const r2 = container.querySelector<HTMLInputElement>('[data-inline-input-row="rename"] input')!
    setInputValue(r2, 'after-throw.md')
    dispatchKey(r2, { key: 'Enter' })
    await flush()
    expect(container.querySelector('[data-inline-input-row="rename"]')).not.toBeNull()
    expect(container.querySelector('[data-inline-error="rename"]')?.textContent).toContain('EACCES permission denied')
  })
})

describe('S24 P1 model · EditorColumn movePath / renamePath 集成', () => {
  it('文件改名：旧路径进 disposePaths、language 按新后缀重算、内容重读磁盘（非旧缓冲）、⌘S 写新路径不回退', async () => {
    const disk: Record<string, string> = { '/src/a.ts': 'disk-v1' }
    const { writeFile, readFile } = await mountEditor(disk)
    disk['/src/a.ts'] = 'disk-v2-from-fs'

    pressContextItem('/src/a.ts', '重命名')
    const input = container.querySelector<HTMLInputElement>('[data-inline-input-row="rename"] input')!
    setInputValue(input, 'b.js')
    dispatchKey(input, { key: 'Enter' })
    await flush()

    const lastProps = mockMonacoProps[mockMonacoProps.length - 1]!
    expect(lastProps.file.path).toBe('/src/b.js')
    expect(lastProps.file.language).toBe('javascript')
    expect(readFile).toHaveBeenCalledWith('/src/b.js')
    expect(lastProps.file.value).toBe('disk-v2-from-fs')
    expect(lastProps.disposePaths ?? []).toContain('/src/a.ts')
    const tabTitles = Array.from(container.querySelectorAll('[data-editor-tab]')).map(el => el.getAttribute('data-editor-tab'))
    expect(tabTitles).toContain('/src/b.js')

    act(() => { lastProps.onContentChange?.('disk-v2-from-fs\n// edit') })
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }))
    })
    await flush()
    expect(writeFile).toHaveBeenCalledWith('/src/b.js', 'disk-v2-from-fs\n// edit')
    expect(disk['/src/b.js']).toBe('disk-v2-from-fs\n// edit')
    expect(writeFile.mock.calls.every(c => c[0] !== '/src/a.ts')).toBe(true)
  })

  it('目录改名：已打开子文件旧路径一并进 disposePaths、新路径重读磁盘并改 language', async () => {
    const disk: Record<string, string> = { '/src/a.ts': 'export const a = 1', '/src/child.md': 'disk md body' }
    await mountEditor(disk)
    act(() => { container.querySelector<HTMLElement>('[data-tree-path="/src/child.md"]')!.click() })
    await flush()
    pressContextItem('/src', '重命名')
    const input = container.querySelector<HTMLInputElement>('[data-inline-input-row="rename"] input')!
    setInputValue(input, 'lib')
    dispatchKey(input, { key: 'Enter' })
    await flush()

    const disposeSets = mockMonacoProps.flatMap(p => p.disposePaths ?? [])
    expect(disposeSets).toContain('/src/a.ts')
    expect(disposeSets).toContain('/src/child.md')
    const tabPaths = Array.from(container.querySelectorAll('[data-editor-tab]')).map(el => el.getAttribute('data-editor-tab'))
    expect(tabPaths).toEqual(expect.arrayContaining(['/lib/a.ts', '/lib/child.md']))
    expect(tabPaths).not.toContain('/src/a.ts')
    expect(disk['/lib/child.md']).toBe('disk md body')
  })

  it('失败文案区分「重命名失败」与「移动失败」', async () => {
    const disk: Record<string, string> = { '/src/a.ts': 'x', '/docs/b.md': 'y' }
    const { renamePath } = await mountEditor(disk, true)
    pressContextItem('/src/a.ts', '重命名')
    const input = container.querySelector<HTMLInputElement>('[data-inline-input-row="rename"] input')!
    setInputValue(input, 'z.ts')
    dispatchKey(input, { key: 'Enter' })
    await flush()
    expect(renamePath).toHaveBeenCalled()
    expect(document.body.textContent).toContain('重命名失败：EACCES target denied')
    const closeBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === '知道了')
    if (closeBtn) act(() => { closeBtn.click() })

    dispatchKey(container.querySelector<HTMLInputElement>('[data-inline-input-row="rename"] input')!, { key: 'Escape' })
    await flush()
    act(() => { container.querySelector<HTMLElement>('[data-tree-path="/src/a.ts"]')!.click() })
    const body = container.querySelector<HTMLElement>('[data-tree-body]')!
    dispatchKey(body, { key: 'x', metaKey: true })
    act(() => { container.querySelector<HTMLElement>('[data-tree-path="/docs"]')!.click() })
    dispatchKey(body, { key: 'v', metaKey: true })
    await flush()
    expect(renamePath).toHaveBeenLastCalledWith('/src/a.ts', '/docs/a.ts')
    expect(document.body.textContent).toContain('移动失败：EACCES target denied')
  })
})

describe('S24 视觉对齐 · zU705 行内行 / W1UU5S 过滤条 / dHgst 删除确认', () => {
  it('zU705 行内行 CSS：h26 / $accent-tint / accent inner 描边 / gap 6 / pad [0,8,0,34] / JetBrains Mono 12 / ⏎ 确认；图标 12 随扩展名联动', async () => {
    const rowCss = ruleOf(explorerCss, '.renameRow')
    expect(rowCss).toMatch(/height:\s*26px/)
    expect(rowCss).toMatch(/background:\s*var\(--corum-accent-tint\)/)
    expect(rowCss).toMatch(/box-shadow:\s*inset 0 0 0 1px var\(--corum-brand-accent\)/)
    expect(rowCss).toMatch(/gap:\s*6px/)
    expect(rowCss).toMatch(/padding:\s*0 8px 0 34px/)
    expect(rowCss).toMatch(/border-radius:\s*0/)
    const inputCss = ruleOf(explorerCss, '.renameInput')
    expect(inputCss).toMatch(/font-family:\s*'JetBrains Mono'/)
    expect(inputCss).toMatch(/font-size:\s*calc\(12px \* var\(--corum-ui-font-scale, 1\)\)/)
    expect(inputCss).toMatch(/background:\s*transparent/)
    expect(inputCss).toMatch(/border:\s*none/)
    expect(inputCss).toMatch(/caret-color:\s*var\(--corum-brand-accent\)/)
    const hintCss = ruleOf(explorerCss, '.renameHint')
    expect(hintCss).toMatch(/font-family:\s*'Inter'/)
    expect(hintCss).toMatch(/font-size:\s*calc\(10px/)
    expect(hintCss).toMatch(/color:\s*var\(--corum-brand-accent\)/)
    expect(hintCss).toMatch(/flex:\s*none/)

    await renderPane(makeProps())
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!.click() })
    act(() => {
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find(b => b.querySelector('[class*="moreMenuLabel"]')?.textContent === '新建文件')!.click()
    })
    const row = container.querySelector<HTMLElement>('[data-inline-input-row="create"]')!
    expect(row).not.toBeNull()
    expect(row.querySelector('[class*="renameHint"]')?.textContent).toBe('⏎ 确认')
    const icon = row.querySelector('svg')!
    expect(icon.getAttribute('width')).toBe('12')
    expect(icon.getAttribute('height')).toBe('12')
    expect(row.querySelector('[class*="fileIcon"]')?.getAttribute('data-tone')).toBe('file-ts')
    const input = row.querySelector('input')!
    setInputValue(input, 'logo.png')
    expect(row.querySelector('[class*="fileIcon"]')?.getAttribute('data-tone')).toBe('file-img')
    setInputValue(input, 'main.ts')
    expect(row.querySelector('[class*="fileIcon"]')?.getAttribute('data-tone')).toBe('file-ts')
  })

  it('W1UU5S 过滤条：h30 / $bg-deep / 1px bottom glass-border / SlidersHorizontal 11 / JetBrains Mono 11.5 / N 项匹配', async () => {
    const rowCss = ruleOf(explorerCss, '.filterRow')
    expect(rowCss).toMatch(/height:\s*30px/)
    expect(rowCss).toMatch(/display:\s*flex/)
    expect(rowCss).toMatch(/background:\s*var\(--corum-bg-deep, #E6E0D0\)/)
    expect(rowCss).toMatch(/border-bottom:\s*1px solid var\(--corum-glass-border\)/)
    expect(rowCss).toMatch(/padding:\s*0 10px/)
    expect(rowCss).toMatch(/gap:\s*6px/)
    expect(explorerCss).toMatch(/body\[data-ds-dark-theme\]\s+\.filterRow\s*\{[^}]*background:\s*var\(--corum-bg-deep, #08080F\)/)
    expect(ruleOf(explorerCss, '.filterIcon')).toMatch(/color:\s*var\(--corum-brand-accent\)/)
    expect(ruleOf(explorerCss, '.filterIcon')).toMatch(/width:\s*11px/)
    const inputCss = ruleOf(explorerCss, '.filterInput')
    expect(inputCss).toMatch(/font-family:\s*'JetBrains Mono'/)
    expect(inputCss).toMatch(/font-size:\s*calc\(11\.5px/)
    expect(inputCss).toMatch(/border:\s*none/)
    expect(inputCss).toMatch(/background:\s*transparent/)
    expect(ruleOf(explorerCss, '.filterCount')).toMatch(/font-size:\s*calc\(10\.5px/)
    expect(ruleOf(explorerCss, '.filterCount')).toMatch(/color:\s*var\(--dsw-alias-label-tertiary\)/)

    await renderPane(makeProps())
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="搜索文件"]')!.click() })
    const bar = container.querySelector<HTMLElement>('[data-explorer-filter]')!
    expect(bar).not.toBeNull()
    const icon = bar.querySelector('svg')!
    expect(icon.getAttribute('width')).toBe('11')
    expect(icon.getAttribute('height')).toBe('11')
    expect(icon.getAttribute('class')).toContain('filterIcon')
    const input = bar.querySelector('input')!
    setInputValue(input, 'README')
    expect(container.querySelector('[data-filter-match-count]')?.textContent).toBe('1 项匹配')
  })

  it('dHgst 删除确认弹窗：w360 / r0 / $menu-bg / glass-border-active / 阴影 / trash-2 / 危险键样式，文案不含「废纸篓」，接入 EditorColumn 删除', async () => {
    const dCss = ruleOf(deleteCss, '.dialog')
    expect(dCss).toMatch(/width:\s*360px/)
    expect(dCss).toMatch(/padding:\s*18px/)
    expect(dCss).toMatch(/gap:\s*12px/)
    expect(dCss).toMatch(/border-radius:\s*0/)
    expect(dCss).toMatch(/background:\s*#FFFFFF/)
    expect(dCss).toMatch(/border:\s*1px solid var\(--corum-glass-border-active\)/)
    expect(dCss).toMatch(/box-shadow:\s*0 10px 28px #00000080/)
    expect(deleteCss).toMatch(/:global\(body\[data-ds-dark-theme\]\)\s+\.dialog\s*\{\s*background:\s*#1B1B27/)
    expect(ruleOf(deleteCss, '.title')).toMatch(/font-size:\s*calc\(13\.5px/)
    expect(ruleOf(deleteCss, '.title')).toMatch(/font-weight:\s*600/)
    expect(ruleOf(deleteCss, '.icon')).toMatch(/color:\s*var\(--dsw-alias-state-error-primary\)/)
    expect(ruleOf(deleteCss, '.desc')).toMatch(/font-size:\s*calc\(12px/)
    expect(ruleOf(deleteCss, '.desc')).toMatch(/line-height:\s*1\.5/)
    const btnCss = ruleOf(deleteCss, '.btn')
    expect(btnCss).toMatch(/height:\s*28px/)
    expect(btnCss).toMatch(/padding:\s*0 12px/)
    expect(btnCss).toMatch(/border-radius:\s*0/)
    const dangerCss = ruleOf(deleteCss, '.btnDanger')
    expect(dangerCss).toMatch(/background:\s*var\(--dsw-alias-code-diff-deleted, #FF7B6E1F\)/)
    expect(dangerCss).toMatch(/border:\s*1px solid var\(--dsw-alias-state-error-primary\)/)
    expect(dangerCss).toMatch(/color:\s*var\(--dsw-alias-state-error-primary\)/)
    expect(dangerCss).toMatch(/font-weight:\s*600/)
    expect(deleteTsx).toContain('Trash2')
    expect(deleteTsx).not.toContain('废纸篓')

    const disk: Record<string, string> = { '/src/a.ts': 'x' }
    const { deletePath } = await mountEditor(disk)
    act(() => { container.querySelector<HTMLElement>('[data-tree-path="/src/a.ts"]')!.click() })
    dispatchKey(container.querySelector('[data-tree-body]')!, { key: 'Backspace' })
    await flush()
    const dlg = document.body.querySelector<HTMLElement>('[data-delete-confirm-dialog]')!
    expect(dlg).not.toBeNull()
    expect(document.body.querySelector('[data-shared-confirm-dialog]')).toBeNull()
    expect(dlg.textContent).toContain('删除 a.ts？')
    expect(dlg.textContent).toContain('永久删除')
    expect(dlg.textContent).not.toContain('废纸篓')
    expect(dlg.querySelector('svg')?.getAttribute('width')).toBe('14')
    expect(dlg.querySelector('[data-delete-confirm-ok]')?.textContent).toBe('删除')
    expect(dlg.querySelector('[data-delete-confirm-cancel]')?.textContent).toBe('取消')

    act(() => { (dlg.querySelector('[data-delete-confirm-cancel]') as HTMLButtonElement).click() })
    expect(deletePath).not.toHaveBeenCalled()
    expect(document.body.querySelector('[data-delete-confirm-dialog]')).toBeNull()

    dispatchKey(container.querySelector('[data-tree-body]')!, { key: 'Backspace' })
    await flush()
    act(() => { (document.body.querySelector('[data-delete-confirm-ok]') as HTMLButtonElement).click() })
    await flush()
    expect(deletePath).toHaveBeenCalledWith('/src/a.ts')
  })
})
