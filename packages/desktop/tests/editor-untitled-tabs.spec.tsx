// @vitest-environment jsdom
/**
 * 编辑器 `+` 号行为与未命名 tab 保存面板守卫（MonacoEditor / ExplorerPane / ConfirmDialog 用可控桩替换，不启动真实 Monaco）：
 * 1. 点 `+` → 当前组新增 `untitled://1` 并成为 active；再点一次 → `untitled://2`（A/B 组共用序号空间）。
 * 2. 未命名 tab 可编辑：`onContentChange` 后 content !== savedContent ⇒ dirty。
 * 3. 关闭 dirty 的未命名 tab → 弹 CHvqi 三键确认（UnsavedCloseDialog），取消保留、「不保存」直接关闭。
 * 4. ⌘S 未命名 tab → 打开应用内 SaveAsPanel（**不调 saveFileDialog**）：
 *    - 目录树只列工作区内目录（listDir，'/' = 工作区根），文件不渲染；
 *    - 无路径输入框、无「上一级」出根入口；
 *    - 文件名含 `..` / 绝对路径 / 盘符 → 内联报错、不写盘；
 *    - 确认后 writeFile（工作区相对路径）并更新 tab path/title/savedContent、释放 untitled 模型、刷新资源管理器；
 *    - 取消（按钮 / Esc）→ 静默、不调 writeFile、不清 dirty；
 *    - 目标路径已被其它 tab 打开 → 冲突预检失败、不写盘；写盘失败/异常 → 人话反馈、保留 dirty。
 * 5. 持久化：未命名 tab 不进 localStorage 与 projectStates 的 tabs/openTabs。
 * 6. 已有真实路径 tab：⌘S 仍直接 writeFile(activeTab.path)，不弹面板。
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: (path: string, fallback: string) => path.endsWith('.ts') ? 'typescript' : fallback,
  MonacoEditor: (props: { file: { path: string; value: string; language: string }; editable?: boolean; disposePaths?: readonly string[]; onContentChange?: (v: string) => void }) => (
    createElement('textarea', {
      'data-mock-monaco': props.file.path,
      'data-editable': String(props.editable !== false),
      'data-language': props.file.language,
      'data-dispose-paths': (props.disposePaths ?? []).join(','),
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
  ExplorerPane: (props: { activeFilePath: string | null; createRequestSignal?: number; refreshGen?: number }) =>
    createElement('div', {
      'data-mock-explorer': '',
      'data-active-file': props.activeFilePath ?? '',
      'data-create-signal': String(props.createRequestSignal ?? 0),
      'data-refresh-gen': String(props.refreshGen ?? 0),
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
const { isWorkspaceRelPathSafe } = await import('../src/client/editor/SaveAsPanel.tsx')

let container: HTMLDivElement
let root: Root
let projectStates: Map<string, any>
let writeFileMock: ReturnType<typeof vi.fn>
let readFileMock: ReturnType<typeof vi.fn>
let readBinaryMock: ReturnType<typeof vi.fn>
let saveFileDialogMock: ReturnType<typeof vi.fn>
let listDirMock: ReturnType<typeof vi.fn>
let editorApiRef: { openFile: ((path: string) => Promise<void>) | null }

/** 默认目录桩：根目录含 src/docs 两个目录与 README.md 文件；src 下有 client 目录与 a.ts 文件。 */
function defaultListDirImpl(path: string) {
  if (path === '/') {
    return { ok: true, value: { entries: [
      { name: 'src', type: 'dir' },
      { name: 'README.md', type: 'file' },
      { name: 'docs', type: 'dir' },
      { name: 'package.json', type: 'file' },
    ] } }
  }
  if (path === '/src') {
    return { ok: true, value: { entries: [
      { name: 'client', type: 'dir' },
      { name: 'a.ts', type: 'file' },
    ] } }
  }
  if (path === '/src/client') {
    return { ok: true, value: { entries: [{ name: 'deep.ts', type: 'file' }] } }
  }
  return { ok: true, value: { entries: [] } }
}

/** 与 defaultListDirImpl 中 type === 'file' 的条目一致的「磁盘已存在文本文件」集合（readFile 存在性探测默认桩）。 */
const DEFAULT_EXISTING_TEXT_FILES = new Set(['/README.md', '/package.json', '/src/a.ts', '/src/client/deep.ts'])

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
  readFileMock = vi.fn(async (path: string) => DEFAULT_EXISTING_TEXT_FILES.has(path)
    ? { ok: true, value: { content: `// ${path}\n`, language: 'plaintext' } }
    : { ok: false, error: { message: `cannot read file ${path}: ENOENT` } })
  readBinaryMock = vi.fn(async () => ({ ok: false }))
  saveFileDialogMock = vi.fn(async () => ({ path: null, cancelled: true }))
  listDirMock = vi.fn(async (path: string) => defaultListDirImpl(path))
  editorApiRef = { openFile: null }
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
  const editorApi = { openFile: null as null | ((path: string) => Promise<void>), openContentDiff: null, hasUnsavedChanges: null, toggleExplorer: null }
  const injected = {
    workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
    projectStates,
    closeRegion: () => {},
    editorApi,
    showEditor: () => {},
    explorer: {
      listDir: listDirMock,
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: { get: () => workspaceSnapshot },
    },
    readFile: readFileMock,
    readBinary: readBinaryMock,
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
  editorApiRef = editorApi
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

function panelEl(): HTMLElement {
  const el = document.body.querySelector<HTMLElement>('[data-save-as-panel]')
  expect(el, 'SaveAsPanel 必须已打开').not.toBeNull()
  return el!
}

function setPanelFileName(value: string): void {
  const input = panelEl().querySelector<HTMLInputElement>('input[data-save-as-filename]')!
  expect(input).not.toBeNull()
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function clickPanelDir(dirPath: string): Promise<void> {
  const btn = panelEl().querySelector<HTMLButtonElement>(`button[data-save-as-dir="${dirPath}"]`)!
  expect(btn, `目录项 ${dirPath} 必须存在`).not.toBeNull()
  act(() => { btn.click() })
  await flushAsync()
}

async function submitPanel(): Promise<void> {
  const btn = panelEl().querySelector<HTMLButtonElement>('[data-save-as-submit]')!
  expect(btn).not.toBeNull()
  await act(async () => { btn.click() })
  await flushAsync()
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

  it('关闭 dirty 未命名 tab → 弹 CHvqi 三键确认（保存对 … 的修改？ / 不保存·取消·保存并关闭）；取消保留、「不保存」关闭', async () => {
    await mount()
    clickAdd('A')
    typeInActiveMonaco('未保存内容')

    const tabEl = container.querySelector<HTMLElement>('[data-editor-tab="untitled://1"]')!
    const closeBtn = tabEl.querySelector<HTMLButtonElement>('button[title="关闭"]')!
    act(() => { closeBtn.click() })

    const dialog = document.querySelector<HTMLElement>('[data-unsaved-close-dialog]')!
    expect(dialog).not.toBeNull()
    expect(document.querySelector('[data-mock-confirm]')).toBeNull()
    expect(dialog.querySelector('[data-unsaved-close-title]')?.textContent).toBe('保存对 未命名-1 的修改？')
    expect(dialog.querySelector('[data-unsaved-close-desc]')?.textContent?.trim()).toBe('这个文件有未保存的修改；不保存会丢掉它们，且无法从历史恢复。')
    expect(dialog.querySelector('[data-unsaved-close-discard]')?.textContent).toBe('不保存')
    expect(dialog.querySelector('[data-unsaved-close-cancel]')?.textContent).toBe('取消')
    expect(dialog.querySelector('[data-unsaved-close-save]')?.textContent).toBe('保存并关闭')
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).not.toBeNull()

    // 取消 → 保留 tab
    act(() => { (dialog.querySelector('[data-unsaved-close-cancel]') as HTMLButtonElement).click() })
    expect(document.querySelector('[data-unsaved-close-dialog]')).toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).not.toBeNull()

    // 再点关闭 → 点「不保存」→ 直接关闭 tab（不写盘）
    act(() => { closeBtn.click() })
    act(() => { (document.querySelector('[data-unsaved-close-discard]') as HTMLButtonElement).click() })
    expect(document.querySelector('[data-unsaved-close-dialog]')).toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).toBeNull()
    expect(writeFileMock).not.toHaveBeenCalled()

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
    expect(document.querySelector('[data-unsaved-close-title]')?.textContent).toBe('保存对 未命名-1 的修改？')
  })

  it('⌘S 未命名 tab → 打开应用内面板（不调 saveFileDialog）；默认根目录与默认文件名；目录树只列目录；保存 /src/hello.ts 成功并更新全部状态', async () => {
    await mount()
    clickAdd('A')
    typeInActiveMonaco('export const hello = 1\n')
    const refreshBefore = container.querySelector('[data-mock-explorer]')!.getAttribute('data-refresh-gen')

    pressSave()
    await flushAsync()

    // 不调原生对话框，打开应用内面板
    expect(saveFileDialogMock).not.toHaveBeenCalled()
    const panel = panelEl()
    expect(panel.getAttribute('role')).toBe('dialog')
    // 默认定位工作区根、默认文件名为「未命名-1」
    expect(panel.querySelector('[data-save-as-current-dir]')?.textContent).toBe('/')
    expect(panel.querySelector<HTMLInputElement>('input[data-save-as-filename]')?.value).toBe('未命名-1')
    // 目录树只列目录（src/docs + 根项，不列 README.md / package.json）
    const listedDirs = Array.from(panel.querySelectorAll('[data-save-as-dir]')).map(el => el.getAttribute('data-save-as-dir'))
    expect(listedDirs).toEqual(['/', '/docs', '/src'])
    expect(listDirMock).toHaveBeenCalledWith('/')

    // 进入 src 目录：当前目录显示 src/，树内仍只列目录（client 在，a.ts 不在）
    await clickPanelDir('/src')
    expect(panelEl().querySelector('[data-save-as-current-dir]')?.textContent).toBe('src/')
    const srcListed = Array.from(panelEl().querySelectorAll('[data-save-as-dir]')).map(el => el.getAttribute('data-save-as-dir'))
    expect(srcListed).toContain('/src/client')
    expect(srcListed).not.toContain('/src/a.ts')
    expect(panelEl().textContent).not.toContain('a.ts')

    // 文件名输入带子路径（src/hello.ts）或当前目录下文件名（hello.ts）→ 最终工作区相对路径
    setPanelFileName('hello.ts')
    await submitPanel()

    expect(saveFileDialogMock).not.toHaveBeenCalled()
    expect(writeFileMock).toHaveBeenCalledTimes(1)
    expect(writeFileMock).toHaveBeenCalledWith('/src/hello.ts', 'export const hello = 1\n')

    const savedTab = container.querySelector('[data-editor-tab="/src/hello.ts"]')!
    expect(savedTab).not.toBeNull()
    expect(savedTab.getAttribute('data-tab-active')).toBe('true')
    expect(savedTab.querySelector('[class*="tabTitle"]')?.textContent).toBe('hello.ts')
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).toBeNull()
    expect(savedTab.querySelector('[aria-label="未保存"]')).toBeNull()
    expect(container.querySelector('[data-editor-statusbar]')?.textContent).not.toContain('未保存')
    expect((container.querySelector('textarea[data-mock-monaco="/src/hello.ts"]') as HTMLTextAreaElement).value).toBe('export const hello = 1\n')
    // 面板已关闭、资源管理器刷新信号已 bump、旧 untitled://1 模型已标记释放
    expect(document.body.querySelector('[data-save-as-panel]')).toBeNull()
    expect(Number(container.querySelector('[data-mock-explorer]')!.getAttribute('data-refresh-gen'))).toBe(Number(refreshBefore) + 1)
    const monacoWithDispose = container.querySelector('textarea[data-dispose-paths*="untitled://1"]')
    expect(monacoWithDispose).not.toBeNull()
  })

  it('面板无路径输入框、无「上一级」入口，结构上选不到工作区外（listDir 只收到工作区相对路径）', async () => {
    await mount()
    clickAdd('A')
    pressSave()
    await flushAsync()

    const panel = panelEl()
    // 面板里唯一的 <input> 就是文件名输入框，绝不存在路径输入框
    const inputs = Array.from(panel.querySelectorAll('input'))
    expect(inputs).toHaveLength(1)
    expect(inputs[0]!.getAttribute('data-save-as-filename')).not.toBeNull()
    expect(inputs[0]!.value).toBe('未命名-1')
    // 没有任何「上一级 / 上级目录 / 返回根外」入口按钮
    const buttonTexts = Array.from(panel.querySelectorAll('button')).map(b => b.textContent ?? '')
    for (const text of buttonTexts) {
      expect(text).not.toMatch(/上一级|上级目录|上级|返回上级|\.\.\//)
    }

    // 下钻到 /src/client 后依然没有上级导航；所有 listDir 参数都是 '/' 开头的工作区相对目录
    await clickPanelDir('/src')
    await clickPanelDir('/src/client')
    expect(panelEl().querySelector('[data-save-as-current-dir]')?.textContent).toBe('src/client/')
    const buttonTextsDeep = Array.from(panelEl().querySelectorAll('button')).map(b => b.textContent ?? '')
    for (const text of buttonTextsDeep) {
      expect(text).not.toMatch(/上一级|上级目录|上级|返回上级/)
    }
    const listDirCalls = listDirMock.mock.calls.map(args => String(args[0]))
    expect(listDirCalls.length).toBeGreaterThan(0)
    for (const callPath of listDirCalls) {
      expect(callPath.startsWith('/')).toBe(true)
      expect(callPath).not.toContain('..')
    }
  })

  it('面板内不能选到工作区外：文件名含 ../、/etc/passwd、C:\\ 等一律内联报错、不调 writeFile、不关闭面板', async () => {
    await mount()
    clickAdd('A')
    typeInActiveMonaco('must stay in workspace')
    pressSave()
    await flushAsync()

    const badNames = [
      '../escape.ts',
      'a/../../escape.ts',
      '/etc/passwd',
      'C:\\evil.ts',
      'C:/evil.ts',
      '\\\\server\\share\\x.ts',
      './local.ts',
      'sub//double.ts',
      'sub/',
      '',
      '   ',
    ]
    for (const bad of badNames) {
      setPanelFileName(bad)
      await submitPanel()
      const errEl = panelEl().querySelector('[data-save-as-error]')
      expect(errEl, `输入 ${JSON.stringify(bad)} 必须内联报错`).not.toBeNull()
      expect(errEl!.textContent!.length).toBeGreaterThan(0)
      expect(writeFileMock, `输入 ${JSON.stringify(bad)} 不得写盘`).not.toHaveBeenCalled()
      expect(saveFileDialogMock).not.toHaveBeenCalled()
      expect(container.querySelector('[data-editor-tab="untitled://1"] [aria-label="未保存"]')).not.toBeNull()
    }

    // 即使选中 /src 子目录，文件名带 .. 也不能逃逸
    await clickPanelDir('/src')
    setPanelFileName('../outside.ts')
    await submitPanel()
    expect(panelEl().querySelector('[data-save-as-error]')).not.toBeNull()
    expect(writeFileMock).not.toHaveBeenCalled()
  })

  it('isWorkspaceRelPathSafe 二次校验判据：拒绝非 / 开头、// 开头、.. / . / 空段、反斜杠、盘符冒号', () => {
    expect(isWorkspaceRelPathSafe('/src/hello.ts')).toBe(true)
    expect(isWorkspaceRelPathSafe('/未命名-1')).toBe(true)
    expect(isWorkspaceRelPathSafe('src/hello.ts')).toBe(false)
    expect(isWorkspaceRelPathSafe('//etc/passwd')).toBe(false)
    expect(isWorkspaceRelPathSafe('/../escape.ts')).toBe(false)
    expect(isWorkspaceRelPathSafe('/src/../escape.ts')).toBe(false)
    expect(isWorkspaceRelPathSafe('/src/./a.ts')).toBe(false)
    expect(isWorkspaceRelPathSafe('/src//a.ts')).toBe(false)
    expect(isWorkspaceRelPathSafe('/src/')).toBe(false)
    expect(isWorkspaceRelPathSafe('/')).toBe(false)
    expect(isWorkspaceRelPathSafe('/src\\a.ts')).toBe(false)
    expect(isWorkspaceRelPathSafe('/C:/Windows/a.ts')).toBe(false)
  })

  it('取消（点「取消」按钮）→ 面板返回 null：静默、不调 writeFile、不清 dirty、不调 saveFileDialog', async () => {
    await mount()
    clickAdd('A')
    typeInActiveMonaco('stay dirty')

    pressSave()
    await flushAsync()
    expect(saveFileDialogMock).not.toHaveBeenCalled()
    panelEl()

    act(() => { (document.querySelector('[data-save-as-cancel]') as HTMLButtonElement).click() })
    await flushAsync()

    expect(document.body.querySelector('[data-save-as-panel]')).toBeNull()
    expect(saveFileDialogMock).not.toHaveBeenCalled()
    expect(writeFileMock).not.toHaveBeenCalled()
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).not.toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"] [aria-label="未保存"]')).not.toBeNull()
    expect(container.querySelector('[data-editor-statusbar]')?.textContent).not.toContain('保存失败')
  })

  it('⌘S 未命名 tab：Esc 取消 → 静默、不显示保存失败、不调 writeFile、不清 dirty', async () => {
    await mount()
    clickAdd('A')
    typeInActiveMonaco('cancel stays silent')

    pressSave()
    await flushAsync()
    panelEl()

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    await flushAsync()

    expect(document.body.querySelector('[data-save-as-panel]')).toBeNull()
    expect(saveFileDialogMock).not.toHaveBeenCalled()
    expect(writeFileMock).not.toHaveBeenCalled()
    expect(container.querySelector('[data-editor-statusbar]')?.textContent).not.toContain('保存失败')
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).not.toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"] [aria-label="未保存"]')).not.toBeNull()
  })

  it('冲突预检：目标路径已被另一个已打开 tab 占用 → 状态栏「保存失败」且不写盘', async () => {
    await mount()
    // 先打开已存在的 /src/hello.ts 标签页
    await act(async () => { await editorApiRef.openFile!('/src/hello.ts') })
    await flushAsync()
    expect(container.querySelector('[data-editor-tab="/src/hello.ts"]')).not.toBeNull()
    writeFileMock.mockClear()

    clickAdd('A')
    typeInActiveMonaco('conflicting content')
    pressSave()
    await flushAsync()

    // 以子路径 src/hello.ts 指向已被打开的 /src/hello.ts，触发 saveActive 既有冲突预检
    setPanelFileName('src/hello.ts')
    await submitPanel()

    expect(writeFileMock).not.toHaveBeenCalled()
    expect(saveFileDialogMock).not.toHaveBeenCalled()
    const statusbar = container.querySelector('[data-editor-statusbar]')!
    expect(statusbar.textContent).toContain('保存失败')
    expect(statusbar.textContent).toContain('该文件已在另一个标签页中打开')
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).not.toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"] [aria-label="未保存"]')).not.toBeNull()
  })

  it('⌘S 未命名 tab：写盘失败（writeFile 返回 error）→ 状态栏显示「保存失败」+ 人话，不调 saveFileDialog、保留 dirty 与 tab', async () => {
    writeFileMock.mockResolvedValueOnce({ ok: false, error: { message: '权限不足，无法写入该文件' } })
    await mount()
    clickAdd('A')
    typeInActiveMonaco('write failure must surface')

    pressSave()
    await flushAsync()
    setPanelFileName('fail.ts')
    await submitPanel()

    expect(saveFileDialogMock).not.toHaveBeenCalled()
    expect(writeFileMock).toHaveBeenCalledTimes(1)
    expect(writeFileMock).toHaveBeenCalledWith('/fail.ts', 'write failure must surface')
    const statusbar = container.querySelector('[data-editor-statusbar]')!
    expect(statusbar.textContent).toContain('保存失败')
    expect(statusbar.textContent).toContain('权限不足，无法写入该文件')
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).not.toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"] [aria-label="未保存"]')).not.toBeNull()
  })

  it('⌘S 未命名 tab：写盘抛裸 IPC 异常 → 只显示人话失败反馈（不含裸 IPC 串），保留 dirty', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    writeFileMock.mockRejectedValueOnce(new Error("Error invoking remote method 'corumFs/write': Error: No handler registered for 'corumFs/write'"))
    await mount()
    clickAdd('A')
    typeInActiveMonaco('raw ipc error must not leak')

    pressSave()
    await flushAsync()
    setPanelFileName('ipc.ts')
    await submitPanel()

    expect(saveFileDialogMock).not.toHaveBeenCalled()
    expect(writeFileMock).toHaveBeenCalledTimes(1)
    const statusbar = container.querySelector('[data-editor-statusbar]')!
    expect(statusbar.textContent).toContain('保存失败')
    expect(statusbar.textContent).toContain('保存文件失败，请重试或重启应用')
    expect(statusbar.textContent).not.toContain('Error invoking remote method')
    expect(statusbar.textContent).not.toContain('No handler registered')
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).not.toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"] [aria-label="未保存"]')).not.toBeNull()
    expect(spy.mock.calls.length).toBeGreaterThan(0)
  })

  it('已有真实路径的 tab：⌘S 仍直接 writeFile(activeTab.path)，不弹保存面板、不调 saveFileDialog', async () => {
    localStorage.setItem('corum.ide.editor.v1:/proj', JSON.stringify({ tabs: ['/src/a.ts'], activePath: '/src/a.ts' }))
    await mount()
    await flushAsync()
    expect(container.querySelector('[data-editor-tab="/src/a.ts"]')).not.toBeNull()

    typeInActiveMonaco('updated real file content')
    pressSave()
    await flushAsync()

    expect(writeFileMock).toHaveBeenCalledTimes(1)
    expect(writeFileMock).toHaveBeenCalledWith('/src/a.ts', 'updated real file content')
    expect(document.body.querySelector('[data-save-as-panel]')).toBeNull()
    expect(saveFileDialogMock).not.toHaveBeenCalled()
    expect(container.querySelector('[data-editor-tab="/src/a.ts"] [aria-label="未保存"]')).toBeNull()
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

  it('覆盖确认①：目标磁盘文件不存在 → 直接 writeFile、不弹覆盖确认', async () => {
    readFileMock.mockResolvedValue({ ok: false, error: { message: 'ENOENT' } })
    await mount()
    clickAdd('A')
    typeInActiveMonaco('brand new file')
    pressSave()
    await flushAsync()
    setPanelFileName('brand-new.ts')
    await submitPanel()

    expect(document.querySelector('[data-mock-confirm]')).toBeNull()
    expect(writeFileMock).toHaveBeenCalledTimes(1)
    expect(writeFileMock).toHaveBeenCalledWith('/brand-new.ts', 'brand new file')
    expect(document.body.querySelector('[data-save-as-panel]')).toBeNull()
    expect(container.querySelector('[data-editor-tab="/brand-new.ts"]')).not.toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).toBeNull()
    expect(container.querySelector('[data-editor-statusbar]')?.textContent).not.toContain('未保存')
  })

  it('覆盖确认②：目标已存在（未被任何 tab 打开）→ 弹 danger 覆盖确认且此时不写盘；确认覆盖后写盘、更新 tab、关面板', async () => {
    readFileMock.mockImplementation(async (path: string) => path === '/existing.ts'
      ? { ok: true, value: { content: '// old disk content\n', language: 'typescript' } }
      : { ok: false, error: { message: 'ENOENT' } })
    await mount()
    clickAdd('A')
    typeInActiveMonaco('new overwrite content')
    pressSave()
    await flushAsync()
    setPanelFileName('existing.ts')
    await submitPanel()

    // 覆盖确认出现：ConfirmDialog / 标题「文件已存在」/ 文案含文件名 / danger，此时不写盘
    const dialog = document.querySelector('[data-mock-confirm]')!
    expect(dialog).not.toBeNull()
    expect(dialog.getAttribute('data-tone')).toBe('danger')
    expect(dialog.querySelector('[data-dialog-title]')?.textContent).toBe('文件已存在')
    expect(dialog.querySelector('[data-dialog-message]')?.textContent).toBe('「existing.ts」已存在。')
    expect(dialog.querySelector('[data-dialog-warning]')?.textContent).toBe('覆盖将丢失磁盘上的现有内容。')
    expect(dialog.querySelector('[data-dialog-confirm]')?.textContent).toBe('覆盖')
    expect(document.querySelectorAll('[data-mock-confirm]')).toHaveLength(1)
    expect(writeFileMock).not.toHaveBeenCalled()
    // 确认弹窗打开期间保存面板保持打开（取消可继续改名）
    expect(document.body.querySelector('[data-save-as-panel]')).not.toBeNull()

    // 确认覆盖 → writeFile 调用、tab path/title/savedContent 更新、dirty 清零、面板关闭
    act(() => { (dialog.querySelector('[data-dialog-confirm]') as HTMLButtonElement).click() })
    await flushAsync()

    expect(document.querySelector('[data-mock-confirm]')).toBeNull()
    expect(writeFileMock).toHaveBeenCalledTimes(1)
    expect(writeFileMock).toHaveBeenCalledWith('/existing.ts', 'new overwrite content')
    const savedTab = container.querySelector('[data-editor-tab="/existing.ts"]')!
    expect(savedTab).not.toBeNull()
    expect(savedTab.getAttribute('data-tab-active')).toBe('true')
    expect(savedTab.querySelector('[class*="tabTitle"]')?.textContent).toBe('existing.ts')
    expect(savedTab.querySelector('[aria-label="未保存"]')).toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).toBeNull()
    expect(container.querySelector('[data-editor-statusbar]')?.textContent).not.toContain('未保存')
    expect((container.querySelector('textarea[data-mock-monaco="/existing.ts"]') as HTMLTextAreaElement).value).toBe('new overwrite content')
    expect(document.body.querySelector('[data-save-as-panel]')).toBeNull()
  })

  it('覆盖确认③：取消覆盖 → 不调 writeFile、dirty 保留、保存面板仍开着、状态栏无「保存失败」，可改名重试', async () => {
    readFileMock.mockImplementation(async (path: string) => path === '/existing.ts'
      ? { ok: true, value: { content: '// old disk content\n', language: 'typescript' } }
      : { ok: false, error: { message: 'ENOENT' } })
    await mount()
    clickAdd('A')
    typeInActiveMonaco('keep my draft')
    pressSave()
    await flushAsync()
    setPanelFileName('existing.ts')
    await submitPanel()

    const dialog = document.querySelector('[data-mock-confirm]')!
    expect(dialog).not.toBeNull()
    expect(document.body.querySelector('[data-save-as-panel]')).not.toBeNull()

    act(() => { (dialog.querySelector('[data-dialog-cancel]') as HTMLButtonElement).click() })
    await flushAsync()

    expect(document.querySelector('[data-mock-confirm]')).toBeNull()
    expect(writeFileMock).not.toHaveBeenCalled()
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).not.toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"] [aria-label="未保存"]')).not.toBeNull()
    expect(container.querySelector('[data-editor-statusbar]')?.textContent).not.toContain('保存失败')
    expect(container.querySelector('[data-editor-statusbar]')?.textContent).toContain('未保存')
    // 保存面板仍开着，输入框保留用户输入，可直接改文件名重试
    expect(document.body.querySelector('[data-save-as-panel]')).not.toBeNull()
    expect(panelEl().querySelector<HTMLInputElement>('input[data-save-as-filename]')?.value).toBe('existing.ts')

    setPanelFileName('renamed-new.ts')
    await submitPanel()
    expect(writeFileMock).toHaveBeenCalledTimes(1)
    expect(writeFileMock).toHaveBeenCalledWith('/renamed-new.ts', 'keep my draft')
    expect(document.body.querySelector('[data-save-as-panel]')).toBeNull()
  })

  it('Esc 分层①：无确认框时按 Esc → 保存面板关闭、不调 saveFileDialog、不写盘', async () => {
    await mount()
    clickAdd('A')
    typeInActiveMonaco('esc closes only panel')
    pressSave()
    await flushAsync()
    panelEl()
    expect(document.querySelector('[data-mock-confirm]')).toBeNull()

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    await flushAsync()

    expect(document.body.querySelector('[data-save-as-panel]')).toBeNull()
    expect(document.querySelector('[data-mock-confirm]')).toBeNull()
    expect(saveFileDialogMock).not.toHaveBeenCalled()
    expect(writeFileMock).not.toHaveBeenCalled()
    expect(container.querySelector('[data-editor-tab="untitled://1"] [aria-label="未保存"]')).not.toBeNull()
  })

  it('Esc 分层②：有覆盖确认框时按 Esc → 面板与确认框都保留、不写盘、tab 仍 dirty；随后取消/覆盖行为不变', async () => {
    readFileMock.mockImplementation(async (path: string) => path === '/existing.ts'
      ? { ok: true, value: { content: '// old disk content\n', language: 'typescript' } }
      : { ok: false, error: { message: 'ENOENT' } })
    await mount()
    clickAdd('A')
    typeInActiveMonaco('esc keeps modal stack')
    pressSave()
    await flushAsync()
    setPanelFileName('existing.ts')
    await submitPanel()

    const dialog = document.querySelector('[data-mock-confirm]')!
    expect(dialog).not.toBeNull()
    expect(document.body.querySelector('[data-save-as-panel]')).not.toBeNull()
    expect(writeFileMock).not.toHaveBeenCalled()

    // 按 Esc：不得关掉底层保存面板，确认框也保留；同时 Esc 仍被拦截（defaultPrevented）
    let escapeEvent: KeyboardEvent | undefined
    act(() => {
      escapeEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      window.dispatchEvent(escapeEvent)
    })
    await flushAsync()

    expect(escapeEvent?.defaultPrevented).toBe(true)
    expect(document.body.querySelector('[data-save-as-panel]')).not.toBeNull()
    expect(document.querySelector('[data-mock-confirm]')).not.toBeNull()
    expect(writeFileMock).not.toHaveBeenCalled()
    expect(container.querySelector('[data-editor-tab="untitled://1"] [aria-label="未保存"]')).not.toBeNull()

    // Esc 后点「取消」→ 确认框关闭、面板仍在、dirty 保留、不写盘
    act(() => { (document.querySelector('[data-dialog-cancel]') as HTMLButtonElement).click() })
    await flushAsync()
    expect(document.querySelector('[data-mock-confirm]')).toBeNull()
    expect(document.body.querySelector('[data-save-as-panel]')).not.toBeNull()
    expect(writeFileMock).not.toHaveBeenCalled()
    expect(container.querySelector('[data-editor-tab="untitled://1"] [aria-label="未保存"]')).not.toBeNull()

    // 再次提交触发覆盖确认 → 点「覆盖」→ 正常写盘并关闭面板
    await submitPanel()
    expect(document.querySelector('[data-mock-confirm]')).not.toBeNull()
    act(() => { (document.querySelector('[data-dialog-confirm]') as HTMLButtonElement).click() })
    await flushAsync()
    expect(writeFileMock).toHaveBeenCalledTimes(1)
    expect(writeFileMock).toHaveBeenCalledWith('/existing.ts', 'esc keeps modal stack')
    expect(document.body.querySelector('[data-save-as-panel]')).toBeNull()
  })

  it('覆盖确认④：目标已被另一 tab 打开 → 走既有冲突预检，不弹覆盖确认、不叠弹窗', async () => {
    await mount()
    await act(async () => { await editorApiRef.openFile!('/src/hello.ts') })
    await flushAsync()
    expect(container.querySelector('[data-editor-tab="/src/hello.ts"]')).not.toBeNull()
    writeFileMock.mockClear()

    clickAdd('A')
    typeInActiveMonaco('conflicting with open tab')
    pressSave()
    await flushAsync()
    setPanelFileName('src/hello.ts')
    await submitPanel()

    expect(document.querySelector('[data-mock-confirm]')).toBeNull()
    expect(document.querySelectorAll('[data-mock-confirm]')).toHaveLength(0)
    expect(writeFileMock).not.toHaveBeenCalled()
    const statusbar = container.querySelector('[data-editor-statusbar]')!
    expect(statusbar.textContent).toContain('保存失败')
    expect(statusbar.textContent).toContain('该文件已在另一个标签页中打开')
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
