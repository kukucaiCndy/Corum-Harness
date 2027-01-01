// @vitest-environment jsdom
/**
 * `CHvqi`「态 · 脏文件关闭确认」守卫（`UnsavedCloseDialog` + `EditorColumn` 三键动作链）：
 * 1. 遮罩 `#0E0E1C99` / 无 blur（backdrop-filter: none）/ r0 / fixed inset:0 覆盖整窗。
 * 2. 对话框 460 宽 / r0 / dark #1B1B27 + light #FFFFFF / 1px $glass-border / 0 16px 40px #00000080 /
 *    pad 20 / gap 14 / 整窗居中（flex center，不写死 x=421）。
 * 3. 标题 lucide file-pen 15×15 `$state-warn` + Inter 15/700 `$label-primary` + 「保存对 {文件名} 的修改？」。
 * 4. 描述 Inter 12.5 / `$label-secondary` / line-height 1.6，文案无「3 处」数字（裁决 3 降级）。
 * 5. 三按钮 h32 / r0 / Inter 12.5/600，DOM 顺序 sp → 不保存 → 取消 → 保存并关闭，配色按稿面，无右上角 ×。
 * 6. 动作链：普通文件保存成功关 / 失败保留并报错；untitled 走 SaveAsPanel（成功关 / 取消保留）；不保存直关；取消保留。
 * 7. 干净 tab 直关不弹确认；中键关闭同样走三键确认。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: (path: string, fallback: string) => path.endsWith('.ts') ? 'typescript' : fallback,
  MonacoEditor: (props: { file: { path: string; value: string; language: string }; onContentChange?: (v: string) => void }) => (
    createElement('textarea', {
      'data-mock-monaco': props.file.path,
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
  ExplorerPane: () => createElement('div', { 'data-mock-explorer': '' }),
  FileTypeIcon: () => null,
}))
vi.mock('@corum/corum-ui-base/client', () => ({
  ConfirmDialog: (props: { title: string; message: React.ReactNode; confirmLabel?: React.ReactNode; kind?: string; onConfirm?: () => void; onCancel: () => void }) => (
    createElement('div', { role: 'alertdialog', 'data-mock-confirm': '', 'data-kind': props.kind ?? 'confirm' },
      createElement('div', { 'data-dialog-title': '' }, props.title),
      createElement('div', { 'data-dialog-message': '' }, props.message),
      createElement('button', { type: 'button', 'data-dialog-confirm': '', onClick: () => props.onConfirm?.() }, props.confirmLabel),
      createElement('button', { type: 'button', 'data-dialog-cancel': '', onClick: () => props.onCancel() }, '知道了'),
    )
  ),
}))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')

const cssText = readFileSync(resolve(__dirname, '../src/client/editor/UnsavedCloseDialog.module.css'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
const tsxText = readFileSync(resolve(__dirname, '../src/client/editor/UnsavedCloseDialog.tsx'), 'utf8')

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = cssText.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))
  expect(m, `CSS 必须存在规则 ${selector}`).not.toBeNull()
  return m![1]
}

let container: HTMLDivElement
let root: Root
let writeFileMock: ReturnType<typeof vi.fn>
let readFileMock: ReturnType<typeof vi.fn>
let listDirMock: ReturnType<typeof vi.fn>
let editorApiRef: { openFile: ((path: string) => Promise<void>) | null }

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
  writeFileMock = vi.fn(async () => ({ ok: true }))
  readFileMock = vi.fn(async (path: string) => path === '/src/a.ts'
    ? { ok: true, value: { content: 'export const a = 1\n', language: 'typescript' } }
    : { ok: false, error: { message: `ENOENT ${path}` } })
  listDirMock = vi.fn(async () => ({ ok: true, value: { entries: [{ name: 'src', type: 'dir' }] } }))
  editorApiRef = { openFile: null }
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mount(): Promise<void> {
  const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
  const editorApi = { openFile: null as null | ((path: string) => Promise<void>), openContentDiff: null, hasUnsavedChanges: null, toggleExplorer: null }
  const injected = {
    workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
    projectStates: new Map(),
    closeRegion: () => {},
    editorApi,
    showEditor: () => {},
    explorer: {
      listDir: listDirMock,
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: { get: () => workspaceSnapshot },
    },
    readFile: readFileMock,
    readBinary: vi.fn(async () => ({ ok: false })),
    writeFile: writeFileMock,
    saveFileDialog: vi.fn(async () => ({ path: null, cancelled: true })),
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

async function flushAsync(): Promise<void> {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await new Promise(r => setTimeout(r, 0)) })
}

async function openCleanFile(path = '/src/a.ts'): Promise<HTMLElement> {
  await act(async () => { await editorApiRef.openFile!(path) })
  await flushAsync()
  const tab = container.querySelector<HTMLElement>(`[data-editor-tab="${path}"]`)
  expect(tab, `文件 ${path} 必须已打开为 tab`).not.toBeNull()
  return tab!
}

function typeInTab(path: string, text: string): void {
  const ta = container.querySelector<HTMLTextAreaElement>(`textarea[data-mock-monaco="${path}"]`)
  expect(ta, `tab ${path} 必须正在渲染 Monaco`).not.toBeNull()
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta!, text)
    ta!.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function clickClose(path: string): void {
  const btn = container.querySelector<HTMLButtonElement>(`[data-editor-tab="${path}"] button[title="关闭"]`)
  expect(btn, `tab ${path} 必须有 × 关闭钮`).not.toBeNull()
  act(() => { btn!.click() })
}

function dialogEl(): HTMLElement {
  const el = document.body.querySelector<HTMLElement>('[data-unsaved-close-dialog]')
  expect(el, 'CHvqi 三键确认对话框必须打开').not.toBeNull()
  return el!
}

function clickDialogButton(attr: 'data-unsaved-close-discard' | 'data-unsaved-close-cancel' | 'data-unsaved-close-save'): void {
  const btn = dialogEl().querySelector<HTMLButtonElement>(`[${attr}]`)!
  act(() => { btn.click() })
}

describe('CHvqi 脏文件关闭确认 · 稿面规格', () => {
  it('1. 遮罩：#0E0E1C99 / backdrop-filter: none（无 blur）/ r0 / fixed inset:0 覆盖整窗', () => {
    const s = rule('.scrim')
    expect(s).toMatch(/position:\s*fixed/)
    expect(s).toMatch(/inset:\s*0/)
    expect(s).toMatch(/background:\s*#0E0E1C99/)
    expect(s).toMatch(/backdrop-filter:\s*none/)
    expect(s).toMatch(/border-radius:\s*0/)
    expect(s).not.toMatch(/blur\(/)
  })

  it('2. 对话框：460 宽 / r0 / dark #1B1B27 + light #FFFFFF / 1px $glass-border / 阴影 / pad 20 / gap 14 / 整窗居中（不写死 x=421）', () => {
    const s = rule('.scrim')
    expect(s).toMatch(/align-items:\s*center/)
    expect(s).toMatch(/justify-content:\s*center/)
    const d = rule('.dialog')
    expect(d).toMatch(/width:\s*460px/)
    expect(d).toMatch(/border-radius:\s*0/)
    expect(d).toMatch(/background:\s*#FFFFFF/)
    expect(d).toMatch(/border:\s*1px\s+solid\s+var\(--corum-glass-border\)/)
    expect(d).toMatch(/box-shadow:\s*0\s+16px\s+40px\s+#00000080/)
    expect(d).toMatch(/padding:\s*20px/)
    expect(d).toMatch(/gap:\s*14px/)
    expect(d).not.toMatch(/left:\s*421px|top:\s*340px/)
    expect(tsxText).not.toMatch(/left:\s*421|x:\s*421/)
    expect(cssText).not.toMatch(/left:\s*421px/)
    expect(rule(':global(body[data-ds-dark-theme]) .dialog')).toMatch(/background:\s*#1B1B27/)
  })

  it('3. 标题与描述：file-pen 15×15 $state-warn + Inter 15/700 + 动态文件名；描述无数字 · Inter 12.5 / $label-secondary / 1.6', async () => {
    const iconRule = rule('.icon')
    expect(iconRule).toMatch(/width:\s*15px/)
    expect(iconRule).toMatch(/height:\s*15px/)
    expect(iconRule).toMatch(/color:\s*var\(--dsw-alias-state-warn-primary\)/)
    const t = rule('.title')
    expect(t).toMatch(/font-family:\s*'Inter'/)
    expect(t).toMatch(/font-size:\s*calc\(15px \* var\(--corum-ui-font-scale, 1\)\)/)
    expect(t).toMatch(/font-weight:\s*700/)
    expect(t).toMatch(/color:\s*var\(--dsw-alias-label-primary\)/)
    const desc = rule('.desc')
    expect(desc).toMatch(/font-size:\s*calc\(12\.5px \* var\(--corum-ui-font-scale, 1\)\)/)
    expect(desc).toMatch(/color:\s*var\(--dsw-alias-label-secondary\)/)
    expect(desc).toMatch(/line-height:\s*1\.6/)

    await mount()
    await openCleanFile('/src/a.ts')
    typeInTab('/src/a.ts', 'export const a = 2\n')
    clickClose('/src/a.ts')

    const dlg = dialogEl()
    const icon = dlg.querySelector('svg.lucide') ?? dlg.querySelector('svg')!
    expect(icon).not.toBeNull()
    expect(icon.getAttribute('width')).toBe('15')
    expect(icon.getAttribute('height')).toBe('15')
    expect(icon.classList.contains('lucide-file-pen')).toBe(true)
    expect(dlg.querySelector('[data-unsaved-close-title]')?.textContent).toBe('保存对 a.ts 的修改？')
    const descText = dlg.querySelector('[data-unsaved-close-desc]')?.textContent?.trim()
    expect(descText).toBe('这个文件有未保存的修改；不保存会丢掉它们，且无法从历史恢复。')
    expect(descText).not.toMatch(/\d/)
  })

  it('4. 三按钮：顺序 sp → 不保存 → 取消 → 保存并关闭；h32 / r0 / 12.5/600 / 配色按稿面；无右上角 ×', async () => {
    const actions = rule('.actions')
    expect(actions).toMatch(/gap:\s*8px/)
    expect(actions).toMatch(/align-items:\s*center/)
    expect(rule('.spacer')).toMatch(/flex:\s*1\s+1\s+0/)
    const btn = rule('.btn')
    expect(btn).toMatch(/height:\s*32px/)
    expect(btn).toMatch(/border-radius:\s*0/)
    expect(btn).toMatch(/font-size:\s*calc\(12\.5px \* var\(--corum-ui-font-scale, 1\)\)/)
    expect(btn).toMatch(/font-weight:\s*600/)
    expect(btn).not.toMatch(/width:\s*\d+px/)
    const discard = rule('.btnDiscard')
    expect(discard).toMatch(/background:\s*var\(--dsw-alias-code-diff-deleted/)
    expect(discard).toMatch(/color:\s*var\(--dsw-alias-state-error-primary\)/)
    expect(discard).toMatch(/padding:\s*0\s+12px/)
    const cancel = rule('.btnCancel')
    expect(cancel).toMatch(/border:\s*1px\s+solid\s+var\(--corum-glass-border\)/)
    expect(cancel).toMatch(/background:\s*var\(--corum-glass-2\)/)
    expect(cancel).toMatch(/color:\s*var\(--dsw-alias-label-primary\)/)
    expect(cancel).toMatch(/padding:\s*0\s+14px/)
    const save = rule('.btnSave')
    expect(save).toMatch(/background:\s*var\(--dsw-alias-brand-primary\)/)
    expect(save).toMatch(/color:\s*var\(--corum-label-on-brand\)/)
    expect(save).toMatch(/padding:\s*0\s+14px/)

    await mount()
    await openCleanFile('/src/a.ts')
    typeInTab('/src/a.ts', 'dirty')
    clickClose('/src/a.ts')
    const dlg = dialogEl()
    const actRow = dlg.querySelector('[data-unsaved-close-actions]')!
    expect(Array.from(actRow.children).map(el =>
      el.hasAttribute('data-unsaved-close-spacer') ? 'sp'
      : el.hasAttribute('data-unsaved-close-discard') ? '不保存'
      : el.hasAttribute('data-unsaved-close-cancel') ? '取消'
      : el.hasAttribute('data-unsaved-close-save') ? '保存并关闭' : 'other',
    )).toEqual(['sp', '不保存', '取消', '保存并关闭'])
    expect(dlg.querySelectorAll('button')).toHaveLength(3)
    expect(dlg.querySelector('button[aria-label="关闭"]')).toBeNull()
  })
})

describe('CHvqi 脏文件关闭确认 · 动作链与接入点', () => {
  it('「不保存」直接关 tab 不写盘；「取消」只关对话框保留 tab 与脏内容；干净 tab 不弹确认直关', async () => {
    await mount()
    await openCleanFile('/src/a.ts')
    // 干净 tab：直关不弹
    clickClose('/src/a.ts')
    expect(document.body.querySelector('[data-unsaved-close-dialog]')).toBeNull()
    expect(container.querySelector('[data-editor-tab="/src/a.ts"]')).toBeNull()

    await openCleanFile('/src/a.ts')
    typeInTab('/src/a.ts', 'dirty text')
    clickClose('/src/a.ts')
    expect(dialogEl()).not.toBeNull()

    // 取消
    clickDialogButton('data-unsaved-close-cancel')
    expect(document.body.querySelector('[data-unsaved-close-dialog]')).toBeNull()
    expect(container.querySelector('[data-editor-tab="/src/a.ts"]')).not.toBeNull()
    expect((container.querySelector('textarea[data-mock-monaco="/src/a.ts"]') as HTMLTextAreaElement).value).toBe('dirty text')
    expect(writeFileMock).not.toHaveBeenCalled()

    // 不保存
    clickClose('/src/a.ts')
    clickDialogButton('data-unsaved-close-discard')
    expect(document.body.querySelector('[data-unsaved-close-dialog]')).toBeNull()
    expect(container.querySelector('[data-editor-tab="/src/a.ts"]')).toBeNull()
    expect(writeFileMock).not.toHaveBeenCalled()
  })

  it('「保存并关闭」普通文件：writeFile 成功后 tab 关闭；writeFile 返回失败时 tab 保留 + 错误提示', async () => {
    await mount()
    await openCleanFile('/src/a.ts')
    typeInTab('/src/a.ts', 'save me v1')

    // 成功路径
    clickClose('/src/a.ts')
    clickDialogButton('data-unsaved-close-save')
    await flushAsync()
    expect(writeFileMock).toHaveBeenCalledWith('/src/a.ts', 'save me v1')
    expect(document.body.querySelector('[data-unsaved-close-dialog]')).toBeNull()
    expect(container.querySelector('[data-editor-tab="/src/a.ts"]')).toBeNull()

    // 失败路径：ok:false
    await openCleanFile('/src/a.ts')
    typeInTab('/src/a.ts', 'save me v2')
    writeFileMock.mockImplementationOnce(async () => ({ ok: false, error: { message: 'disk full' } }))
    clickClose('/src/a.ts')
    clickDialogButton('data-unsaved-close-save')
    await flushAsync()
    expect(writeFileMock).toHaveBeenCalledWith('/src/a.ts', 'save me v2')
    expect(container.querySelector('[data-editor-tab="/src/a.ts"]')).not.toBeNull()
    expect((container.querySelector('textarea[data-mock-monaco="/src/a.ts"]') as HTMLTextAreaElement).value).toBe('save me v2')
    expect(container.querySelector('[data-editor-tab="/src/a.ts"] [aria-label="未保存"]')).not.toBeNull()
    const errDlg = document.body.querySelector('[data-mock-confirm]')
    expect(errDlg).not.toBeNull()
    expect(errDlg!.getAttribute('data-kind')).toBe('info')
    expect(errDlg!.textContent).toContain('disk full')

    // 关闭错误提示后再验证异常路径（reject）
    act(() => { (document.body.querySelector('[data-dialog-cancel]') as HTMLButtonElement).click() })
    expect(document.body.querySelector('[data-mock-confirm]')).toBeNull()
    writeFileMock.mockRejectedValueOnce(new Error('IPC boom'))
    clickClose('/src/a.ts')
    clickDialogButton('data-unsaved-close-save')
    await flushAsync()
    expect(container.querySelector('[data-editor-tab="/src/a.ts"]')).not.toBeNull()
    expect(document.body.querySelector('[data-mock-confirm]')?.textContent).toContain('IPC boom')
  })

  it('「保存并关闭」untitled://：打开 SaveAsPanel；保存成功后原 tab 关闭；取消保存面板则 tab 保留', async () => {
    await mount()
    // 点 tab 条 + 新建未命名 tab
    const addBtn = container.querySelector<HTMLButtonElement>('[data-tab-strip="A"] button[data-tab-add]')!
    act(() => { addBtn.click() })
    typeInTab('untitled://1', 'untitled draft content')

    // 第一次：取消保存面板 → tab 保留
    clickClose('untitled://1')
    clickDialogButton('data-unsaved-close-save')
    await flushAsync()
    expect(document.body.querySelector('[data-unsaved-close-dialog]')).toBeNull()
    expect(document.body.querySelector('[data-save-as-panel]')).not.toBeNull()
    expect(writeFileMock).not.toHaveBeenCalled()

    act(() => { (document.body.querySelector('[data-save-as-cancel]') as HTMLButtonElement).click() })
    await flushAsync()
    expect(document.body.querySelector('[data-save-as-panel]')).toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).not.toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"] [aria-label="未保存"]')).not.toBeNull()

    // 第二次：在 SaveAsPanel 提交保存 → 写盘成功（untitled 改名为 /saved-draft.ts）→ 关 tab（不留新 tab）
    clickClose('untitled://1')
    clickDialogButton('data-unsaved-close-save')
    await flushAsync()
    const input = document.body.querySelector<HTMLInputElement>('input[data-save-as-filename]')!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'saved-draft.ts')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      (document.body.querySelector('[data-save-as-submit]') as HTMLButtonElement).click()
    })
    await flushAsync()
    expect(writeFileMock).toHaveBeenCalledTimes(1)
    expect(writeFileMock).toHaveBeenCalledWith('/saved-draft.ts', 'untitled draft content')
    expect(document.body.querySelector('[data-save-as-panel]')).toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).toBeNull()
    expect(container.querySelector('[data-editor-tab="/saved-draft.ts"]')).toBeNull()
  })

  it('「保存并关闭」untitled:// 写盘失败：保留原 untitled tab 不关、保存面板保留可重试', async () => {
    await mount()
    const addBtn = container.querySelector<HTMLButtonElement>('[data-tab-strip="A"] button[data-tab-add]')!
    act(() => { addBtn.click() })
    typeInTab('untitled://1', 'must survive failed write')

    clickClose('untitled://1')
    clickDialogButton('data-unsaved-close-save')
    await flushAsync()
    writeFileMock.mockImplementationOnce(async () => ({ ok: false, error: { message: 'permission denied' } }))
    await act(async () => {
      (document.body.querySelector('[data-save-as-submit]') as HTMLButtonElement).click()
    })
    await flushAsync()
    expect(writeFileMock).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-editor-tab="untitled://1"]')).not.toBeNull()
    expect(container.querySelector('[data-editor-tab="untitled://1"] [aria-label="未保存"]')).not.toBeNull()
    expect(document.body.querySelector('[data-save-as-panel]')).not.toBeNull()
  })

  it('「保存并关闭」非聚焦 tab / 中键关闭同样接入同一三键确认', async () => {
    await mount()
    await openCleanFile('/src/a.ts')
    typeInTab('/src/a.ts', 'middle click dirty')
    const tab = container.querySelector<HTMLElement>('[data-editor-tab="/src/a.ts"]')!
    act(() => {
      tab.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }))
    })
    expect(dialogEl()).not.toBeNull()
    clickDialogButton('data-unsaved-close-save')
    await flushAsync()
    expect(writeFileMock).toHaveBeenCalledWith('/src/a.ts', 'middle click dirty')
    expect(container.querySelector('[data-editor-tab="/src/a.ts"]')).toBeNull()
  })
})
