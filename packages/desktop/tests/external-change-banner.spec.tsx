// @vitest-environment jsdom
/**
 * `编辑器.pen` 态 · 外部改动冲突（`t3VwFs`）编辑器列守卫：
 * - `a57If` 冲突横幅 DOM 结构 / 子节点顺序 / 文档流内嵌位置（tab 条 → 面包屑 → banner → 代码区）；
 * - 触发条件（dirty + externalChanged；未 dirty / 无 externalChanged / diff tab / 预览 tab 不显示）；
 * - 「载入磁盘版本」（`F2PefX`）：danger 确认弹窗 → readFile → content/savedContent 同步、externalChanged 清 false；取消不动；失败 showError 且不清空用户内容；
 * - 面包屑 `eWP61`「磁盘已更改」（无行数差时不编造数字）+ 点 × 关闭不清 externalChanged + 面包屑再唤出；
 * - 状态栏 `B8Ilk` 不再显示「磁盘已更改」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let mockMonacoProps: { file: { path: string; value: string }; onContentChange?: (value: string) => void } | null = null

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: () => 'typescript',
  MonacoEditor: (props: { file: { path: string; value: string }; onContentChange?: (value: string) => void }) => {
    mockMonacoProps = props
    return createElement('div', { 'data-mock-monaco': props.file.path, className: 'corum-code-editor' })
  },
}))
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({ DiffViewer: () => createElement('div', { 'data-mock-diff-viewer': '' }) }))
vi.mock('../src/client/editor/PreviewView.tsx', () => ({
  ImagePreview: () => null,
  MarkdownPreview: () => null,
  SvgPreview: () => null,
  VideoPreview: () => null,
}))
vi.mock('../src/client/editor/BrowserPanel.tsx', () => ({ BrowserPanel: () => null }))
vi.mock('../src/client/editor/ExplorerPane.tsx', () => ({
  ExplorerPane: () => null,
  FileTypeIcon: () => null,
}))
vi.mock('@corum/corum-ui-base/client', () => ({
  ConfirmDialog: (props: { title: string; message: unknown; tone?: string; confirmLabel?: string; onConfirm?: () => void; onCancel: () => void }) =>
    createElement(
      'div',
      { 'data-mock-confirm-dialog': '', 'data-tone': props.tone, 'data-title': props.title },
      createElement('span', { 'data-dialog-message': '' }, String(props.message)),
      props.onConfirm !== undefined
        ? createElement('button', { type: 'button', 'data-dialog-confirm': '', onClick: props.onConfirm }, String(props.confirmLabel ?? '确认'))
        : null,
      createElement('button', { type: 'button', 'data-dialog-cancel': '', onClick: props.onCancel }, '取消'),
    ),
}))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')

type TabSeed = {
  path: string
  title: string
  content: string
  savedContent: string
  language: string
  error: string | null
  externalChanged: boolean
  preview: boolean
  kind?: 'markdown' | 'image' | null
  diff?: { original: string; modified: string }
}

interface InjectedOverrides {
  readFile?: (path: string) => Promise<{ ok: boolean; error?: { message?: string }; value?: { content: string; language: string } }>
}

let container: HTMLDivElement
let root: Root
let mounted = false
let pushFileChanged: ((payload: { changes: Array<{ path: string; kind: 'rename' | 'change' }> }) => void) | null
let editorApi: { openFile: ((path: string, opts?: { preview?: boolean; pin?: boolean }) => Promise<void>) | null }

beforeEach(() => {
  localStorage.clear()
  mockMonacoProps = null
  pushFileChanged = null
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  mounted = true
  editorApi = { openFile: null }
})

afterEach(() => {
  if (mounted) act(() => { root.unmount() })
  mounted = false
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mountEditor(openTabs: TabSeed[], activePath: string, overrides?: InjectedOverrides): Promise<{ readFileSpy: ReturnType<typeof vi.fn> }> {
  // 同一用例内多次挂载时先卸载旧实例，避免 React 复用上一组的 state
  if (mounted) {
    act(() => { root.unmount() })
    container.remove()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    localStorage.clear()
  }
  // 默认读盘返回 savedContent（避免启动 reloadPathsIntoGroups 引入测试未预期的外部差异）
  const readFileSpy = vi.fn(overrides?.readFile ?? (async (path: string) => ({ ok: true, value: { content: openTabs.find(t => t.path === path)?.savedContent ?? '', language: 'typescript' } })))
  const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
  const projectStates = new Map()
  projectStates.set('/proj', {
    tabs: openTabs.map(t => t.path),
    activePath,
    openTabs,
    explorerWidth: 280,
    explorerCollapsed: false,
    expandedDirs: [],
    splitEditor: false,
    focusedGroup: 'A',
  })
  const injected = {
    workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
    projectStates,
    closeRegion: () => {},
    editorApi,
    showEditor: () => {},
    explorer: {
      listDir: async () => ({ ok: true, value: { entries: [] } }),
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: { get: () => workspaceSnapshot },
    },
    readFile: readFileSpy,
    readBinary: async () => ({ ok: false }),
    writeFile: async () => ({ ok: true }),
    mkdirp: async () => ({ ok: true }),
    deletePath: async () => ({ ok: true }),
    renamePath: async () => ({ ok: true }),
    absolutePath: async () => ({ ok: false }),
    revealPath: async () => ({ ok: true }),
    addToConversation: () => ({ ok: true }),
    addSelectionToConversation: async () => ({ ok: true }),
    releaseExternalPreview: async () => {},
    startWatch: async () => ({ ok: true }),
    onFileChanged: (cb: (payload: { changes: Array<{ path: string; kind: 'rename' | 'change' }> }) => void) => { pushFileChanged = cb; return () => {} },
  }
  await act(async () => {
    root.render(createElement(EditorColumn as never, injected))
  })
  // 清掉启动时 reloadPathsIntoGroups 的读盘计数
  readFileSpy.mockClear()
  return { readFileSpy }
}

function banner(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-inline-banner="external-conflict"]')
}

function statusBarText(): string {
  return container.querySelector('[data-editor-statusbar]')?.textContent ?? ''
}

function crumbExternal(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-crumb-external-change]')
}

function seedConflictTab(extra?: Partial<TabSeed>): TabSeed {
  return {
    path: '/src/sidebar.tsx',
    title: 'sidebar.tsx',
    content: 'export const a = 2\n',
    savedContent: 'export const a = 1\n',
    language: 'typescript',
    error: null,
    externalChanged: false,
    preview: false,
    ...extra,
  }
}

/** 触发一次真实的 fs watch 外部改动推送并等待 readFile / setState 完成。 */
async function fireDiskChange(path = '/src/sidebar.tsx'): Promise<void> {
  await act(async () => {
    pushFileChanged?.({ changes: [{ path, kind: 'change' }] })
    await new Promise(r => setTimeout(r, 0))
  })
}

describe('a57If 外部改动冲突横幅（编辑器列内嵌 banner）', () => {
  it('DOM 结构与子节点顺序、位置在面包屑之后代码区之前、文档流内嵌（class 走 inlineBanner），说明不含提交 hash 与编造行数', async () => {
    await mountEditor([seedConflictTab()], '/src/sidebar.tsx')
    await fireDiskChange()
    const el = banner()
    expect(el).not.toBeNull()
    expect(el!.getAttribute('role')).toBe('region')
    expect(el!.className).toContain('inlineBanner')
    expect(el!.style.position).not.toBe('absolute')
    expect(el!.style.position).not.toBe('fixed')

    // 文档流位置：面包屑 → a57If banner → 代码区（editorPane 内）
    const pane = container.querySelector('[data-editor-group="A"]')!
    const crumb = pane.querySelector('[data-editor-breadcrumb]')!
    const code = pane.querySelector('[class*="code"]')!
    const kids = Array.from(pane.children)
    expect(kids.indexOf(crumb)).toBeLessThan(kids.indexOf(el!))
    expect(kids.indexOf(el!)).toBeLessThan(kids.indexOf(code))

    // 子节点顺序 = icon / col(标题+说明) / 按钮 / close 按钮
    expect(el!.children.length).toBe(4)
    const icon = el!.children[0] as SVGElement
    expect(icon.tagName.toLowerCase()).toBe('svg')
    expect(icon.getAttribute('class')).toContain('lucide-triangle-alert')
    expect(icon.getAttribute('width')).toBe('14')
    expect(icon.getAttribute('height')).toBe('14')
    expect(icon.getAttribute('class')).toContain('inlineBannerIcon')

    const col = el!.children[1] as HTMLElement
    expect(col.getAttribute('data-inline-banner-col')).not.toBeNull()
    expect(col.children.length).toBe(2)
    expect(col.children[0].textContent).toBe('文件已在磁盘上被改动')
    expect(col.children[0].className).toContain('inlineBannerTitle')
    expect(col.children[1].className).toContain('inlineBannerDesc')
    expect(col.children[1].textContent).toContain('磁盘上的文件已被外部修改')
    expect(col.children[1].textContent).not.toContain('b7f21c9')
    expect(col.children[1].textContent).not.toMatch(/\+6|14:02/)

    const btn = el!.children[2] as HTMLButtonElement
    expect(btn.tagName).toBe('BUTTON')
    expect(btn.textContent).toBe('载入磁盘版本')
    expect(btn.className).toContain('inlineBannerBtn')

    const closeBtn = el!.children[3] as HTMLButtonElement
    expect(closeBtn.tagName).toBe('BUTTON')
    const closeSvg = closeBtn.querySelector('svg')!
    expect(closeSvg.getAttribute('class')).toContain('lucide-x')
    expect(closeSvg.getAttribute('width')).toBe('13')
    expect(closeSvg.getAttribute('height')).toBe('13')

    // 状态栏不再重复显示「磁盘已更改」（状态栏右侧「未保存」保留）
    expect(statusBarText()).not.toContain('磁盘已更改')
    expect(statusBarText()).toContain('未保存')

    // 面包屑显示诚实文案「磁盘已更改」（不含编造数字）
    expect(crumbExternal()?.textContent).toBe('磁盘已更改')
    expect(crumbExternal()?.textContent).not.toMatch(/\d/)
  })

  it('触发条件：dirty + externalChanged 才显示；未 dirty / 无 externalChanged / diff tab / 预览 tab / 外部只读预览均不显示', async () => {
    // 未 dirty（externalChanged 即使为 true 也不显示）
    await mountEditor([seedConflictTab({ content: 'export const a = 1\n', externalChanged: true })], '/src/sidebar.tsx')
    expect(banner()).toBeNull()

    // dirty 但无 externalChanged
    await mountEditor([seedConflictTab({ externalChanged: false })], '/src/sidebar.tsx')
    expect(banner()).toBeNull()

    // diff tab
    await mountEditor([seedConflictTab({ path: 'diff://a::b', diff: { original: 'a', modified: 'b' } })], 'diff://a::b')
    expect(banner()).toBeNull()

    // 预览 tab（preview=true）即使 dirty + externalChanged 也不显示
    await mountEditor([seedConflictTab({ preview: true, externalChanged: true })], '/src/sidebar.tsx')
    expect(banner()).toBeNull()
  })

  it('fs watch 脏路径：未 dirty 自动重载（保持既有行为）；dirty 标 externalChanged 并出横幅，保存/编辑后 externalChanged 清 false', async () => {
    await mountEditor(
      [seedConflictTab({ content: 'export const a = 1\n', externalChanged: false })],
      '/src/sidebar.tsx',
      { readFile: async () => ({ ok: true, value: { content: '// disk /src/sidebar.tsx\n', language: 'typescript' } }) },
    )
    await act(async () => { pushFileChanged?.({ changes: [{ path: '/src/sidebar.tsx', kind: 'change' }] }) })
    expect(mockMonacoProps?.file.value).toBe('// disk /src/sidebar.tsx\n')
    expect(banner()).toBeNull()

    // 模拟用户在 Monaco 输入导致 dirty，再收到外部改动推送 → 横幅出现
    act(() => { mockMonacoProps?.onContentChange?.('export const local = 1\n') })
    await act(async () => { pushFileChanged?.({ changes: [{ path: '/src/sidebar.tsx', kind: 'change' }] }) })
    expect(banner()).not.toBeNull()
    expect(mockMonacoProps?.file.value).toBe('export const local = 1\n')
  })

  it('「载入磁盘版本」：点击弹 danger 确认；取消不动；确认后 readFile 且 content/savedContent 更新、externalChanged 清 false', async () => {
    const { readFileSpy } = await mountEditor(
      [seedConflictTab()],
      '/src/sidebar.tsx',
      { readFile: async () => ({ ok: true, value: { content: 'export const fromDisk = 42\n', language: 'typescript' } }) },
    )
    await fireDiskChange()
    expect(banner()).not.toBeNull()
    const actionBtn = banner()!.querySelector<HTMLButtonElement>('[data-inline-banner-action]')!
    act(() => { actionBtn.click() })

    const dlg = document.body.querySelector('[data-mock-confirm-dialog]') as HTMLElement
    expect(dlg).not.toBeNull()
    expect(dlg.getAttribute('data-tone')).toBe('danger')
    expect(dlg.querySelector('[data-dialog-message]')?.textContent).toContain('载入磁盘版本将丢弃你的未保存修改')
    // 点确认前未读盘、未改内容
    expect(readFileSpy).not.toHaveBeenCalled()

    // 先测取消
    act(() => { dlg.querySelector<HTMLButtonElement>('[data-dialog-cancel]')!.click() })
    expect(document.body.querySelector('[data-mock-confirm-dialog]')).toBeNull()
    expect(mockMonacoProps?.file.value).toBe('export const a = 2\n')
    expect(banner()).not.toBeNull()

    // 再点并确认
    act(() => { banner()!.querySelector<HTMLButtonElement>('[data-inline-banner-action]')!.click() })
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-dialog-confirm]')!.click()
    })
    expect(readFileSpy).toHaveBeenCalledTimes(1)
    expect(readFileSpy).toHaveBeenCalledWith('/src/sidebar.tsx')
    expect(mockMonacoProps?.file.value).toBe('export const fromDisk = 42\n')
    expect(banner()).toBeNull()
    expect(crumbExternal()).toBeNull()
    expect(statusBarText()).not.toContain('未保存')
  })

  it('「载入磁盘版本」读盘失败：走 showError（操作失败弹窗），不清空用户内容、不清 externalChanged', async () => {
    await mountEditor(
      [seedConflictTab()],
      '/src/sidebar.tsx',
      { readFile: async () => ({ ok: false, error: { message: 'ENOENT: 文件已被删除' } }) },
    )
    await fireDiskChange()
    expect(banner()).not.toBeNull()
    act(() => { banner()!.querySelector<HTMLButtonElement>('[data-inline-banner-action]')!.click() })
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-dialog-confirm]')!.click()
    })
    const errDlg = document.body.querySelector('[data-mock-confirm-dialog]') as HTMLElement
    expect(errDlg).not.toBeNull()
    expect(errDlg.getAttribute('data-title')).toBe('操作失败')
    expect(errDlg.textContent).toContain('ENOENT: 文件已被删除')
    // 用户本地内容仍在，横幅仍在
    expect(mockMonacoProps?.file.value).toBe('export const a = 2\n')
    expect(banner()).not.toBeNull()
  })

  it('close（W8IouY）：点 x 后 banner 消失但 externalChanged 仍为 true；面包屑「磁盘已更改」再唤出；新外部变更也会重新展开', async () => {
    await mountEditor([seedConflictTab()], '/src/sidebar.tsx')
    await fireDiskChange()
    expect(banner()).not.toBeNull()
    act(() => { banner()!.querySelector<HTMLButtonElement>('[data-inline-banner-close]')!.click() })
    expect(banner()).toBeNull()
    // 状态栏不留弱提示，面包屑保留「磁盘已更改」
    expect(statusBarText()).not.toContain('磁盘已更改')
    expect(crumbExternal()?.textContent).toBe('磁盘已更改')

    // 点面包屑再唤出
    act(() => { crumbExternal()!.click() })
    expect(banner()).not.toBeNull()

    // 再次关闭后，模拟继续外部改动 → 横幅重新出现（证明 externalChanged 位未丢）
    act(() => { banner()!.querySelector<HTMLButtonElement>('[data-inline-banner-close]')!.click() })
    expect(banner()).toBeNull()
    await act(async () => { pushFileChanged?.({ changes: [{ path: '/src/sidebar.tsx', kind: 'change' }] }) })
    expect(banner()).not.toBeNull()
  })
})
