// @vitest-environment jsdom
/**
 * 编辑器 `+` 号行为改造守卫（MonacoEditor / ExplorerPane / ConfirmDialog 用可控桩替换，不启动真实 Monaco）：
 * 1. 点 `+` → 当前组新增 `untitled://1` 并成为 active；再点一次 → `untitled://2`（A/B 组共用序号空间）。
 * 2. 未命名 tab 可编辑：`onContentChange` 后 content !== savedContent ⇒ dirty。
 * 3. 关闭 dirty 的未命名 tab → 复用 ConfirmDialog 弹确认（标题/文案/「仍要关闭」），取消保留、确认关闭。
 * 4. ⌘S 未命名 tab → 调 saveFileDialog；选定路径后 writeFile（相对项目根路径）并更新 tab 的 path/title/savedContent；
 *    返回 null（取消）→ 不调 writeFile、不清 dirty。
 * 5. 持久化：未命名 tab 不进 localStorage 与 projectStates 的 tabs/openTabs。
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: (path: string, fallback: string) => path.endsWith('.ts') ? 'typescript' : fallback,
  MonacoEditor: (props: { file: { path: string; value: string; language: string }; editable?: boolean; onContentChange?: (v: string) => void }) => (
    createElement('textarea', {
      'data-mock-monaco': props.file.path,
      'data-editable': String(props.editable !== false),
      'data-language': props.file.language,
      value: props.file.value,
      onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => props.onContentChange?.(e.target.value),
    })
  ),
}))
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({ DiffViewer: () => null }))
vi.mock('../src/client/editor/PreviewView.tsx', () => ({
  ImagePreview: () => null,
  MarkdownPreview: () => null,
  SvgPreview: () => null,
  VideoPreview: () => null,
}))
vi.mock('../src/client/editor/BrowserPanel.tsx', () => ({ BrowserPanel: () => null }))
vi.mock('../src/client/editor/ExplorerPane.tsx', () => ({
  ExplorerPane: (props: { activeFilePath: string | null; createRequestSignal?: number }) =>
    createElement('div', {
      'data-mock-explorer': '',
      'data-active-file': props.activeFilePath ?? '',
      'data-create-signal': String(props.createRequestSignal ?? 0),
    }),
  FileTypeIcon: () => null,
}))
vi.mock('@corum/corum-ui-base/client', () => ({
  ConfirmDialog: (props: { title: string; message: React.ReactNode; warning?: React.ReactNode; confirmLabel?: React.ReactNode; tone?: string; kind?: string; onConfirm?: () => void; onCancel: () => void }) => (
    createElement('div', { role: 'alertdialog', 'data-mock-confirm': '', 'data-tone': props.tone ?? '' },
      createElement('div', { 'data-dialog-title': '' }, props.title),
      createElement('div', { 'data-dialog-message': '' }, props.message),
      props.warning !== undefined ? createElement('div', { 'data-dialog-warning': '' }, props.warning) : null,
      createElement('button', { type: 'button', 'data-dialog-confirm': '', onClick: () => props.onConfirm?.() }, props.confirmLabel),
      createElement('button', { type: 'button', 'data-dialog-cancel': '', onClick: () => props.onCancel() }, '取消'),
    )
  ),
}))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')

let container: HTMLDivElement
let root: Root
let projectStates: Map<string, any>
let writeFileMock: ReturnType<typeof vi.fn>
let saveFileDialogMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  projectStates = new Map()
  writeFileMock = vi.fn(async () => ({ ok: true }))
  saveFileDialogMock = vi.fn(async () => ({ path: null, cancelled: true }))
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mount(opts?: { split?: boolean }): Promise<void> {
  if (opts?.split === true) {
    projectStates.set('/proj', {
      tabs: [],
      activePath: null,
      openTabs: [],
      tabsB: [],
      activePathB: null,
      openTabsB: [],
      splitEditor: true,
      focusedGroup: 'A',
      explorerWidth: 280,
      explorerCollapsed: false,
      expandedDirs: [],
    })
  }
  const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
  const injected = {
    workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
    projectStates,
    closeRegion: () => {},
    editorApi: { openFile: null, openContentDiff: null, hasUnsavedChanges: null, toggleExplorer: null },
    showEditor: () => {},
    explorer: {
      listDir: async () => ({ ok: true, value: { entries: [] } }),
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: { get: () => workspaceSnapshot },
    },
    readFile: async (path: string) => ({ ok: true, value: { content: `// ${path}\n`, language: 'plaintext' } }),
    readBinary: async () => ({ ok: false }),
    writeFile: writeFileMock,
    saveFileDialog: saveFileDialogMock,
    mkdirp: async () => ({ ok: true }),
    deletePath: async () => ({ ok: true }),
    renamePath: async () => ({ ok: true }),
    absolutePath: async (path: string) => ({ ok: true, value: { absolutePath: `/proj${path}` } }),
    revealPath: async () => ({ ok: true }),
    addToConversation: () => ({ ok: true }),
    addSelectionToConversation: async () => ({ ok: true }),
    releaseExternalPreview: async () => {},
    startWatch: async () => ({ ok: true }),
    onFileChanged: () => () => {},
  }
  await act(async () => { root.render(createElement(EditorColumn as never, injected)) })
}

function clickAdd(groupId: string): void {
  const btn = container.querySelector<HTMLButtonElement>(`[data-tab-strip="${groupId}"] button[data-tab-add]`)!
  expect(btn, `组 ${groupId} 必须渲染 + 按钮`).not.toBeNull()
  act(() => { btn.click() })
}

function typeInActiveMonaco(text: string): void {
  const ta = container.querySelector<HTMLTextAreaElement>('textarea[data-mock-monaco]')!
  expect(ta, 'active 未命名 tab 必须渲染可编辑 Monaco').not.toBeNull()
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, text)
    ta.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function pressSave(): void {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }))
  })
}

async function flushAsync(): Promise<void> {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await new Promise(r => setTimeout(r, 0)) })
}

describe('编辑器 + 新建未命名内存 tab', () => {
  it('点 + 新增 untitled://1 并成为 active；再点新增 untitled://2；双栏 A/B 共用序号空间且可编辑 dirty', async () => {
    await mount({ split: true })
    const explorerBefore = container.querySelector('[data-mock-explorer]')!
    expect(explorerBefore.getAttribute('data-create-signal')).toBe('0')

    clickAdd('A')
    const tab1 = container.querySelector('[data-tab-strip="A"] [data-editor-tab="untitled://1"]')!
    expect(tab1).not.toBeNull()
    expect(tab1.getAttribute('data-tab-active')).toBe('true')
    expect(tab1.querySelector('[class*="tabTitle"]')?.textContent).toBe('未命名-1')
    expect(container.querySelector('textarea[data-mock-monaco="untitled://1"]')?.getAttribute('data-editable')).toBe('true')
    expect(container.querySelector('[data-mock-explorer]')?.getAttribute('data-create-signal')).toBe('0')
    expect(container.querySelector('[data-mock-explorer]')?.getAttribute('data-active-file')).toBe('')

    clickAdd('A')
    expect(container.querySelector('[data-tab-strip="A"] [data-editor-tab="untitled://2"]')?.getAttribute('data-tab-active')).toBe('true')
    expect(tab1.getAttribute('data-tab-active')).toBeNull()

    // 未命名 tab 可编辑：onContentChange 后 content !== savedContent ⇒ dirty
    typeInActiveMonaco('const x = 1\n')
    expect((container.querySelector('textarea[data-mock-monaco="untitled://2"]') as HTMLTextAreaElement).value).toBe('const x = 1\n')
    expect(container.querySelector('[data-editor-tab="untitled://2"] [aria-label="未保存"]')).not.toBeNull()
    expect(container.querySelector('[data-editor-statusbar]')?.textContent).toContain('未保存')

    // B 组点 + 分配 untitled://3（与 A 组共用序号空间，不撞号）
    clickAdd('B')
    expect(container.querySelector('[data-tab-strip="B"] [data-editor-tab="untitled://3"]')?.getAttribute('data-tab-active')).toBe('true')
  })

  it('关闭 dirty 未命名 tab → 复用 ConfirmDialog（标题/文案/仍要关闭 + danger）；取消保留、确认关闭', async () => {
    await mount()
    clickAdd('A')
    typeInActiveMonaco('未保存内容')

    const tabEl = container.querySelector<HTMLElement>('[data-editor-tab="untitled://1"]')!
    const closeBtn = tabEl.querySelector<HTMLButtonElement>('button[title="关闭"]')!
    act(() => { closeBtn.click() })

    const dialog = document.querySelector('[data-mock-confirm]')!
    expect(dialog).not.toBeNull()
    expect(dialog.getAttribute('data-tone')).toBe('danger')
    expect(dialog.querySelector('[data-dialog-title]')?.textContent).toBe('关闭标签页')
    expect(dialog.querySelector('[data-dialog-message]')?.textContent).toBe('「未命名-1」有未保存的修改。')
    expect(dialog.querySelector('[data-dialog-warning]')?.textContent).toBe('关闭将丢弃这些修改。')
    expect(dialog.querySelector('[data-dialog-confirm]')?.textContent).toBe('仍要关闭')
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).not.toBeNull()

    // 取消 → 保留 tab
    act(() => { (dialog.querySelector('[data-dialog-cancel]') as HTMLButtonElement).click() })
    expect(document.querySelector('[data-mock-confirm]')).toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).not.toBeNull()

    // 再点关闭 → 点「仍要关闭」→ 关闭 tab
    act(() => { closeBtn.click() })
    act(() => { (document.querySelector('[data-dialog-confirm]') as HTMLButtonElement).click() })
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).toBeNull()

    // tab 右键菜单「关闭」也走同一 closeTab 确认路径（重新建一个验证）
    clickAdd('A')
    typeInActiveMonaco('dirty via menu')
    // 序号按「当前已存在最大序号 + 1」分配：关光 untitled 后回到 1
    const tabAgain = container.querySelector<HTMLElement>('[data-editor-tab="untitled://1"]')!
    expect(tabAgain).not.toBeNull()
    act(() => { tabAgain.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 })) })
    const menu = document.querySelector('[data-tab-context-menu]')!
    const closeMenuItem = Array.from(menu.querySelectorAll('button')).find(b => b.textContent?.includes('关闭'))!
    act(() => { closeMenuItem.click() })
    expect(document.querySelector('[data-dialog-message]')?.textContent).toBe('「未命名-1」有未保存的修改。')
  })

  it('⌘S 未命名 tab → 调 saveFileDialog；选定路径后 writeFile（相对项目根路径）并更新 tab path/title/savedContent', async () => {
    saveFileDialogMock.mockResolvedValueOnce({ path: '/proj/src/hello.ts' })
    await mount()
    clickAdd('A')
    typeInActiveMonaco('export const hello = 1\n')

    pressSave()
    await flushAsync()

    expect(saveFileDialogMock).toHaveBeenCalledTimes(1)
    expect(saveFileDialogMock).toHaveBeenCalledWith({ title: '保存文件', defaultPath: '/proj/未命名-1' })
    expect(writeFileMock).toHaveBeenCalledTimes(1)
    expect(writeFileMock).toHaveBeenCalledWith('/src/hello.ts', 'export const hello = 1\n')

    const savedTab = container.querySelector('[data-editor-tab="/src/hello.ts"]')!
    expect(savedTab).not.toBeNull()
    expect(savedTab.getAttribute('data-tab-active')).toBe('true')
    expect(savedTab.querySelector('[class*="tabTitle"]')?.textContent).toBe('hello.ts')
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).toBeNull()
    expect(savedTab.querySelector('[aria-label="未保存"]')).toBeNull()
    expect((container.querySelector('textarea[data-mock-monaco="/src/hello.ts"]') as HTMLTextAreaElement).value).toBe('export const hello = 1\n')
  })

  it('⌘S 未命名 tab：对话框返回 null（取消）→ 不调 writeFile、不清 dirty', async () => {
    saveFileDialogMock.mockResolvedValueOnce({ path: null, cancelled: true })
    await mount()
    clickAdd('A')
    typeInActiveMonaco('stay dirty')

    pressSave()
    await flushAsync()

    expect(saveFileDialogMock).toHaveBeenCalledTimes(1)
    expect(writeFileMock).not.toHaveBeenCalled()
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).not.toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"] [aria-label="未保存"]')).not.toBeNull()
  })

  it('未命名 tab 不进 localStorage 与 projectStates 的 tabs/openTabs/activePath', async () => {
    localStorage.setItem('corum.ide.editor.v1:/proj', JSON.stringify({ tabs: ['/src/a.ts'], activePath: '/src/a.ts' }))
    await mount()
    clickAdd('A')
    typeInActiveMonaco('memory only')
    clickAdd('A')
    clickAdd('A')
    await flushAsync()

    expect(container.querySelector('[data-editor-tab="untitled://3"]')).not.toBeNull()
    const stored = JSON.parse(localStorage.getItem('corum.ide.editor.v1:/proj')!) as { tabs: string[]; activePath: string | null }
    expect(stored.tabs.some(p => p.startsWith('untitled://'))).toBe(false)
    expect(stored.tabs).toContain('/src/a.ts')
    expect(stored.activePath?.startsWith('untitled://') ?? false).toBe(false)

    const cached = projectStates.get('/proj')!
    expect(cached.tabs.some((p: string) => p.startsWith('untitled://'))).toBe(false)
    expect(cached.tabsB.some((p: string) => p.startsWith('untitled://'))).toBe(false)
    expect(cached.openTabs.some((t: { path: string }) => t.path.startsWith('untitled://'))).toBe(false)
    expect(cached.openTabsB.some((t: { path: string }) => t.path.startsWith('untitled://'))).toBe(false)
    expect(cached.activePath?.startsWith('untitled://') ?? false).toBe(false)
  })

  it('⌘S 未命名 tab：saveFileDialog 桥返回 error → 状态栏显示「保存失败」+ 人话，不调 writeFile、保留 dirty 与 tab', async () => {
    saveFileDialogMock.mockResolvedValueOnce({ path: null, error: '保存对话框桥不可用（请重启应用）' })
    await mount()
    clickAdd('A')
    typeInActiveMonaco('bridge error must not be swallowed')

    pressSave()
    await flushAsync()

    expect(saveFileDialogMock).toHaveBeenCalledTimes(1)
    expect(writeFileMock).not.toHaveBeenCalled()
    const statusbar = container.querySelector('[data-editor-statusbar]')!
    expect(statusbar.textContent).toContain('保存失败')
    expect(statusbar.textContent).toContain('保存对话框桥不可用（请重启应用）')
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).not.toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"] [aria-label="未保存"]')).not.toBeNull()
  })

  it('⌘S 未命名 tab：saveFileDialog 桥抛裸 IPC 异常 → 只显示人话失败反馈（不含裸 IPC 串），不调 writeFile、保留 dirty', async () => {
    saveFileDialogMock.mockRejectedValueOnce(new Error("Error invoking remote method 'corum:save-file-dialog': Error: No handler registered for 'corum:save-file-dialog'"))
    await mount()
    clickAdd('A')
    typeInActiveMonaco('raw ipc error must not leak')

    pressSave()
    await flushAsync()

    expect(saveFileDialogMock).toHaveBeenCalledTimes(1)
    expect(writeFileMock).not.toHaveBeenCalled()
    const statusbar = container.querySelector('[data-editor-statusbar]')!
    expect(statusbar.textContent).toContain('保存失败')
    expect(statusbar.textContent).toContain('保存对话框异常，请重试或重启应用')
    expect(statusbar.textContent).not.toContain('Error invoking remote method')
    expect(statusbar.textContent).not.toContain('No handler registered')
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).not.toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"] [aria-label="未保存"]')).not.toBeNull()
  })

  it('⌘S 未命名 tab：纯取消 { path: null, cancelled: true }（无 error）→ 静默、不显示保存失败、不调 writeFile、不清 dirty', async () => {
    saveFileDialogMock.mockResolvedValueOnce({ path: null, cancelled: true })
    await mount()
    clickAdd('A')
    typeInActiveMonaco('cancel stays silent')

    pressSave()
    await flushAsync()

    expect(saveFileDialogMock).toHaveBeenCalledTimes(1)
    expect(writeFileMock).not.toHaveBeenCalled()
    expect(container.querySelector('[data-editor-statusbar]')?.textContent).not.toContain('保存失败')
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).not.toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"] [aria-label="未保存"]')).not.toBeNull()
  })

  it('源码守卫：client/index.ts 的 saveFileDialog wrapper 用 try/catch 包住 bridge.saveFileDialog，catch 里返回 { path: null, error: … } 且不 rethrow', () => {
    const srcPath = resolve(process.cwd(), 'src/client/index.ts')
    const src = readFileSync(existsSync(srcPath) ? srcPath : resolve(process.cwd(), 'packages/desktop/src/client/index.ts'), 'utf8')
    const start = src.indexOf('saveFileDialog: async (options) => {')
    expect(start).toBeGreaterThanOrEqual(0)
    const blockEnd = src.indexOf('mkdirp: async', start)
    expect(blockEnd).toBeGreaterThan(start)
    const block = src.slice(start, blockEnd)

    expect(block).toMatch(/try\s*\{[\s\S]*return await bridge\.saveFileDialog\(options\)[\s\S]*\}\s*catch\s*\((?:err|error)\)\s*\{/)
    const catchStart = block.search(/catch\s*\((?:err|error)\)\s*\{/)
    const catchBody = block.slice(catchStart)
    expect(catchBody).toContain('return { path: null, error:')
    expect(catchBody).not.toMatch(/\bthrow\b/)
  })
})
