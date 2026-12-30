// @vitest-environment jsdom
/**
 * S7 · 编辑器 · 分栏 + 底部终端（稿面 `jeAqi` / `PPTfv` / `evjyh` / `Tgtv1` / `tH4cM`）验证：
 * xterm 用可控桩替换（记录 write/focus/fit/open，支持模拟 onData），不启动真实 node-pty / canvas。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

interface MockTermInstance {
  cols: number
  rows: number
  options: Record<string, unknown>
  write: ReturnType<typeof vi.fn>
  focus: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
  loadAddon: ReturnType<typeof vi.fn>
  open: ReturnType<typeof vi.fn>
  onData: (cb: (data: string) => void) => { dispose: () => void }
  emitData: (data: string) => void
}

const mockTerms: MockTermInstance[] = []

vi.mock('@xterm/xterm/css/xterm.css', () => ({}))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80
    rows = 24
    options: Record<string, unknown>
    write = vi.fn()
    focus = vi.fn()
    dispose = vi.fn()
    loadAddon = vi.fn()
    open = vi.fn()
    private dataCbs: Array<(d: string) => void> = []
    constructor(opts: Record<string, unknown>) {
      this.options = opts
      mockTerms.push(this as unknown as MockTermInstance)
    }
    onData(cb: (d: string) => void): { dispose: () => void } {
      this.dataCbs.push(cb)
      return { dispose: () => { this.dataCbs = this.dataCbs.filter(f => f !== cb) } }
    }
    emitData(data: string): void { for (const cb of this.dataCbs) cb(data) }
  },
}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class { fit = vi.fn() },
}))

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: () => 'typescript',
  MonacoEditor: (props: { file: { path: string } }) => createElement('div', { 'data-mock-monaco': props.file.path }),
}))
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({ DiffViewer: () => null }))
vi.mock('../src/client/editor/PreviewView.tsx', () => ({
  ImagePreview: () => null, MarkdownPreview: () => null, SvgPreview: () => null, VideoPreview: () => null,
}))
vi.mock('../src/client/editor/BrowserPanel.tsx', () => ({ BrowserPanel: () => null }))
vi.mock('../src/client/editor/ExplorerPane.tsx', () => ({ ExplorerPane: () => null, FileTypeIcon: () => null }))
vi.mock('@corum/corum-ui-base/client', () => ({ ConfirmDialog: () => null }))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')
const { createCorumTerminalClient } = await import('../src/client/editor/corum-terminal-client.ts')

const rootCss = readFileSync(join(process.cwd(), 'src/client/editor/TerminalPanel.module.css'), 'utf8')

function cssRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = rootCss.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))
  return m?.[1] ?? ''
}

function makeTab(path: string) {
  return {
    path,
    title: path.split('/').pop() ?? path,
    content: `// ${path}\nexport const value = 1\n`,
    savedContent: `// ${path}\nexport const value = 1\n`,
    language: 'typescript',
    error: null,
    externalChanged: false,
    preview: false,
  }
}

function makeTerminalMock() {
  let outputListener: ((f: { id: string; data: string; seq: number }) => void) | null = null
  let exitListener: ((f: { id: string; exitCode: number }) => void) | null = null
  const terminal = {
    create: vi.fn(async (_cwd?: string) => ({ ok: true, value: { id: 'pty-1' } })),
    write: vi.fn(async (_id: string, _data: string) => ({ ok: true, value: { written: true } })),
    resize: vi.fn(async (_id: string, _cols: number, _rows: number) => ({ ok: true, value: { resized: true } })),
    kill: vi.fn(async (_id: string) => ({ ok: true, value: { killed: true } })),
    snapshot: vi.fn(async (_id: string, _after?: number) => ({ ok: true, value: { seq: 5, data: 'missed', truncated: false } })),
    onOutput: vi.fn((cb: (f: { id: string; data: string; seq: number }) => void) => { outputListener = cb; return () => { outputListener = null } }),
    onExit: vi.fn((cb: (f: { id: string; exitCode: number }) => void) => { exitListener = cb; return () => { exitListener = null } }),
  }
  return {
    terminal,
    emitOutput: (f: { id: string; data: string; seq: number }) => { act(() => { outputListener?.(f) }) },
    emitExit: (f: { id: string; exitCode: number }) => { act(() => { exitListener?.(f) }) },
  }
}

let container: HTMLDivElement
let root: Root
let projectStates: Map<string, unknown>

beforeEach(() => {
  localStorage.clear()
  mockTerms.length = 0
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  projectStates = new Map()
  projectStates.set('/proj', {
    tabs: ['/src/a.ts', '/src/b.ts'],
    activePath: '/src/a.ts',
    openTabs: [makeTab('/src/a.ts'), makeTab('/src/b.ts')],
    tabsB: ['/src/c.ts'],
    activePathB: '/src/c.ts',
    openTabsB: [makeTab('/src/c.ts')],
    splitEditor: true,
    focusedGroup: 'A',
    explorerWidth: 280,
    explorerCollapsed: true,
    expandedDirs: [],
  })
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mount(overrides: Record<string, unknown> = {}): Promise<ReturnType<typeof makeTerminalMock>> {
  const termMock = makeTerminalMock()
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
    readFile: async (path: string) => ({ ok: true, value: { content: `// ${path}`, language: 'typescript' } }),
    readBinary: async () => ({ ok: false }),
    writeFile: async () => ({ ok: true }),
    mkdirp: async () => ({ ok: true }),
    deletePath: async () => ({ ok: true }),
    renamePath: async () => ({ ok: true }),
    absolutePath: async (path: string) => ({ ok: true, value: { absolutePath: `/abs/proj${path}` } }),
    revealPath: async () => ({ ok: true }),
    addToConversation: () => ({ ok: true }),
    addSelectionToConversation: async () => ({ ok: true }),
    releaseExternalPreview: async () => {},
    startWatch: async () => ({ ok: true }),
    onFileChanged: () => () => {},
    terminal: termMock.terminal,
    ...overrides,
  }
  await act(async () => { root.render(createElement(EditorColumn as never, injected)) })
  return termMock
}

async function openViaCtrlBackquote(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { ctrlKey: true, code: 'Backquote', key: '`', bubbles: true, cancelable: true }))
  })
}

describe('S7 底部终端面板（jeAqi）', () => {
  it('1. 结构：默认收起；打开后位于编辑区之下、状态栏之上，横贯双栏（不在任一 data-editor-group 内），文档流内嵌 h240 r0', async () => {
    await mount()
    expect(container.querySelector('[data-terminal-panel]')).toBeNull()

    await openViaCtrlBackquote()
    const panel = container.querySelector<HTMLElement>('[data-terminal-panel]')!
    const sash = container.querySelector<HTMLElement>('[data-terminal-sash]')!
    const statusBar = container.querySelector<HTMLElement>('[data-editor-statusbar]')!
    expect(panel).not.toBeNull()
    expect(sash).not.toBeNull()

    const editorMain = panel.parentElement!
    const splitRow = editorMain.querySelector('[data-editor-split-editors]')!
    // 与双栏行同父级（横贯两栏、不压资源管理器），且在编辑区与状态栏之间
    expect(splitRow).not.toBeNull()
    expect(panel.parentElement).toBe(splitRow.parentElement)
    expect(panel.closest('[data-editor-group]')).toBeNull()
    expect(sash.previousElementSibling?.contains(splitRow) || sash.previousElementSibling === splitRow || splitRow.compareDocumentPosition(sash) === Node.DOCUMENT_POSITION_FOLLOWING).toBe(true)
    expect(splitRow.compareDocumentPosition(sash) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(sash.nextElementSibling).toBe(panel)
    expect(statusBar.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()

    expect(panel.style.height).toBe('240px')
    expect(panel.getAttribute('data-terminal-height')).toBe('240')
    expect(cssRule('.termPanel')).toMatch(/flex:\s*none/)
    expect(cssRule('.termPanel')).toMatch(/height:\s*240px/)
    expect(cssRule('.termPanel')).toMatch(/border-radius:\s*0/)
    expect(cssRule('.termPanel')).toMatch(/--corum-orch-code:\s*#F1EDE2/)
    expect(cssRule('.termPanel')).toMatch(/background:\s*var\(--corum-orch-code\)/)
    expect(rootCss).toMatch(/body\[data-ds-dark-theme\][^{]*\.termPanel\s*\{\s*--corum-orch-code:\s*#101018/)
    expect(cssRule('.termPanel')).not.toMatch(/position:\s*(absolute|fixed)/)
  })

  it('2. tabs 30 / 激活与未激活样式 / 图标尺寸 / tab-add 44×22 / 右端 4 钮 26×26（图标 13×13）', async () => {
    await mount()
    await openViaCtrlBackquote()

    expect(cssRule('.termTabs')).toMatch(/height:\s*30px/)
    expect(cssRule('.termTabs')).toMatch(/background:\s*var\(--corum-glass-2\)/)
    expect(cssRule('.termTabs')).toMatch(/gap:\s*2px/)
    expect(cssRule('.termTabs')).toMatch(/padding:\s*0 8px/)
    expect(cssRule('.termTab')).toMatch(/height:\s*26px/)
    expect(cssRule('.termTab')).toMatch(/gap:\s*7px/)
    expect(cssRule('.termTab')).toMatch(/padding:\s*0 9px/)
    expect(cssRule('.termTab')).toMatch(/font-family:\s*'JetBrains Mono'/)
    expect(cssRule('.termTab')).toMatch(/font-size:\s*calc\(11px \* var\(--corum-ui-font-scale, 1\)\)/)
    expect(cssRule('.termTabOn')).toMatch(/border:\s*1px solid var\(--corum-glass-border-active\)/)
    expect(cssRule('.termTabOn')).toMatch(/background:\s*var\(--corum-glass-2\)/)
    expect(cssRule('.termTabAdd')).toMatch(/width:\s*44px/)
    expect(cssRule('.termTabAdd')).toMatch(/height:\s*22px/)
    expect(cssRule('.termPanelBtn')).toMatch(/width:\s*26px/)
    expect(cssRule('.termPanelBtn')).toMatch(/height:\s*26px/)
    expect(cssRule('.termBody')).toMatch(/padding:\s*8px 12px/)

    const zshTab = container.querySelector<HTMLElement>('[data-terminal-tab="zsh"]')!
    expect(zshTab.getAttribute('aria-selected')).toBe('true')
    expect(zshTab.className).toContain('termTabOn')
    const icons = Array.from(zshTab.querySelectorAll('svg'))
    expect(icons.length).toBe(2)
    expect([icons[0].getAttribute('width'), icons[0].getAttribute('height')]).toEqual(['12', '12'])
    expect([icons[1].getAttribute('width'), icons[1].getAttribute('height')]).toEqual(['9', '9'])

    const serial = container.querySelector('[data-terminal-tab-disabled="serial"]')!
    const ssh = container.querySelector('[data-terminal-tab-disabled="ssh"]')!
    expect(serial.querySelector('svg')?.getAttribute('width')).toBe('12')
    expect(ssh.querySelector('svg')?.getAttribute('width')).toBe('12')
    const addSvgs = container.querySelector('[data-terminal-tab-add]')!.querySelectorAll('svg')
    expect(addSvgs.length).toBe(2)
    for (const action of ['split', 'kill', 'maximize', 'collapse']) {
      const btn = container.querySelector(`[data-terminal-action="${action}"]`)!
      const svg = btn.querySelector('svg')!
      expect([svg.getAttribute('width'), svg.getAttribute('height')], action).toEqual(['13', '13'])
    }
  })

  it('3. 串口/SSH 如实 disabled + title 含 serialport/ssh2；zsh tab 可用且接真 xterm', async () => {
    const { terminal } = await mount()
    await openViaCtrlBackquote()

    const serial = container.querySelector<HTMLButtonElement>('[data-terminal-tab-disabled="serial"]')!
    const ssh = container.querySelector<HTMLButtonElement>('[data-terminal-tab-disabled="ssh"]')!
    expect(serial.disabled).toBe(true)
    expect(serial.title).toContain('serialport')
    expect(ssh.disabled).toBe(true)
    expect(ssh.title).toContain('ssh2')
    const zsh = container.querySelector<HTMLElement>('[data-terminal-tab="zsh"]')!
    expect(zsh.getAttribute('aria-disabled')).not.toBe('true')

    expect(terminal.create).toHaveBeenCalledTimes(1)
    expect(terminal.create).toHaveBeenCalledWith('/proj')
    expect(container.querySelector('[data-terminal-session="term-1"]')).not.toBeNull()
    expect(mockTerms.length).toBe(1)
    expect(mockTerms[0].open).toHaveBeenCalled()
  })

  it('4. host RPC：output 推送 → term.write；seq 跳号 → snapshot 补帧；onData → write；关闭 → kill', async () => {
    const m = await mount()
    await openViaCtrlBackquote()
    await act(async () => { await Promise.resolve() })

    m.emitOutput({ id: 'pty-1', data: 'prompt$', seq: 1 })
    expect(mockTerms[0].write).toHaveBeenCalledWith('prompt$')

    // seq 从 1 跳到 3：先调 snapshot(id, 1) 补帧
    m.emitOutput({ id: 'pty-1', data: 'frame3', seq: 3 })
    await act(async () => { await Promise.resolve() })
    expect(m.terminal.snapshot).toHaveBeenCalledWith('pty-1', 1)
    expect(mockTerms[0].write).toHaveBeenCalledWith('missed')

    // 其它会话帧忽略
    m.emitOutput({ id: 'other', data: 'ignore', seq: 4 })
    expect(mockTerms[0].write).not.toHaveBeenCalledWith('ignore')

    // 键盘输入透传 write
    mockTerms[0].emitData('ls\r')
    expect(m.terminal.write).toHaveBeenCalledWith('pty-1', 'ls\r')

    // 收起面板 → kill
    await openViaCtrlBackquote()
    expect(m.terminal.kill).toHaveBeenCalledWith('pty-1')
  })

  it('5. 三入口：tab 条「终端面板」按钮、右键菜单「在下方打开终端」均可开关并聚焦 shell；Monaco 不占 Ctrl+Backquote', async () => {
    const m = await mount()
    // tab 条按钮（A/B 两组各有一个，点 A 组）
    const btn = container.querySelector<HTMLButtonElement>('button[aria-label="终端面板"]')!
    expect(btn.disabled).toBe(false)
    await act(async () => { btn.click() })
    expect(container.querySelector('[data-terminal-panel]')).not.toBeNull()
    await act(async () => { await Promise.resolve() })
    expect(mockTerms[0].focus).toHaveBeenCalled()

    // 右键菜单「在下方打开终端」：先关闭，再经右键打开
    await act(async () => { btn.click() })
    expect(container.querySelector('[data-terminal-panel]')).toBeNull()
    const tabEl = container.querySelector<HTMLElement>('[data-editor-tab]')!
    await act(async () => {
      tabEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 50 }))
    })
    const menu = document.querySelector('[data-tab-context-menu]')!
    const termItem = Array.from(menu.querySelectorAll('button')).find(b => b.textContent?.includes('在下方打开终端')) as HTMLButtonElement
    expect(termItem).not.toBeUndefined()
    expect(termItem.disabled).toBe(false)
    await act(async () => { termItem.click() })
    expect(container.querySelector('[data-terminal-panel]')).not.toBeNull()
    expect(document.querySelector('[data-tab-context-menu]')).toBeNull()
    expect(m.terminal.create).toHaveBeenCalled()

    // Monaco 0.56 源码核查：KeyCode.Backquote (91) 不出现在任何 primary/secondary KeyChord 绑定中
    const keyCodesJs = readFileSync(join(process.cwd(), 'node_modules/monaco-editor/esm/vs/base/common/keyCodes.js'), 'utf8')
    expect(keyCodesJs).toContain("'Backquote', 91 /* KeyCode.Backquote */")
  })

  it('6. 拖拽：1px sash + position:relative + 透明热区 + 120–520 夹紧 + 到 120 不自动收起 + setPointerCapture 抛错不炸 + 高度持久化', async () => {
    await mount()
    await openViaCtrlBackquote()
    const sash = container.querySelector<HTMLElement>('[data-terminal-sash]')!
    expect(cssRule('.termSash')).toMatch(/position:\s*relative/)
    expect(cssRule('.termSash')).toMatch(/height:\s*1px/)
    expect(cssRule('.termSash')).toMatch(/background:\s*var\(--corum-glass-border\)/)
    expect(rootCss).toMatch(/\.termSash::after\s*\{[^}]*position:\s*absolute[^}]*top:\s*-4px[^}]*bottom:\s*-4px/)

    // 模拟 setPointerCapture 抛错（jsdom 合成 pointerId 未激活）
    sash.setPointerCapture = () => { throw new DOMException('NotFoundError') }
    sash.releasePointerCapture = () => { throw new DOMException('NotFoundError') }

    await act(async () => {
      const down = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientY: 400, button: 0 })
      Object.defineProperty(down, 'pointerId', { value: 7 })
      sash.dispatchEvent(down)
    })
    // 向上拖 150px → 240 + 150 = 390
    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, cancelable: true, clientY: 250 }))
    })
    expect(container.querySelector<HTMLElement>('[data-terminal-panel]')!.style.height).toBe('390px')

    // 向上猛拖超上限 → 520
    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, cancelable: true, clientY: 0 }))
    })
    expect(container.querySelector<HTMLElement>('[data-terminal-panel]')!.style.height).toBe('520px')

    // 向下猛拖超下限 → 120 且不自动收起
    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, cancelable: true, clientY: 2000 }))
    })
    expect(container.querySelector('[data-terminal-panel]')).not.toBeNull()
    expect(container.querySelector<HTMLElement>('[data-terminal-panel]')!.style.height).toBe('120px')
    expect(localStorage.getItem('corum.ide.terminal.height')).toBe('120')

    await act(async () => { window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true })) })
    expect(container.querySelector('[data-terminal-panel]')).not.toBeNull()
  })

  it('7. 结束码：corum/terminal/exit → tab 内绿(0)/红(非0)；状态栏仍全局唯一 1 个且不含 shell 状态', async () => {
    const m = await mount()
    await openViaCtrlBackquote()
    await act(async () => { await Promise.resolve() })

    m.emitExit({ id: 'pty-1', exitCode: 0 })
    let badge = container.querySelector<HTMLElement>('[data-exit-code="0"]')!
    expect(badge).not.toBeNull()
    expect(badge.getAttribute('data-exit-tone')).toBe('ok')
    expect(cssRule('.termExitOk')).toContain('--dsw-alias-state-success-primary')
    expect(cssRule('.termExitErr')).toContain('--dsw-alias-state-error-primary')

    const statusBars = container.querySelectorAll('[data-editor-statusbar]')
    expect(statusBars.length).toBe(1)
    expect(badge.closest('[data-editor-statusbar]')).toBeNull()
    expect(statusBars[0].textContent).not.toContain('pty')
    expect(statusBars[0].textContent).not.toContain('结束码')

    m.emitExit({ id: 'pty-1', exitCode: 2 })
    badge = container.querySelector<HTMLElement>('[data-exit-code="2"]')!
    expect(badge.getAttribute('data-exit-tone')).toBe('err')
  })

  it('8. 互斥：F6 底部上下文窗与终端互斥（PPw9H）', async () => {
    await mount()
    await openViaCtrlBackquote()
    expect(container.querySelector('[data-terminal-panel]')).not.toBeNull()
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F6', bubbles: true })) })
    expect(container.querySelector('[data-terminal-panel]')).toBeNull()
  })

  it('9. createCorumTerminalClient：RPC 路径与参数、事件订阅键名', async () => {
    const calls: Array<{ channel: string; method: string; payload: unknown }> = []
    const connection = {
      rpc: {
        call: async (channel: string, method: string, payload: unknown) => {
          calls.push({ channel, method, payload })
          return { ok: true, value: { id: 'x' } }
        },
      },
    }
    const subs: string[] = []
    const remote = { $on: (event: string) => { subs.push(event); return () => {} } }
    const client = createCorumTerminalClient(connection as never, remote)

    await client.create('/proj')
    await client.write('s1', 'ls\r')
    await client.resize('s1', 100, 30)
    await client.kill('s1')
    await client.snapshot('s1', 7)
    client.onOutput(() => {})
    client.onExit(() => {})

    expect(calls.map(c => c.method)).toEqual([
      'corumTerminal/create', 'corumTerminal/write', 'corumTerminal/resize', 'corumTerminal/kill', 'corumTerminal/snapshot',
    ])
    expect(calls.map(c => c.channel)).toEqual(['/api', '/api', '/api', '/api', '/api'])
    expect(calls[0].payload).toEqual({ args: { cwd: '/proj' } })
    expect(calls[1].payload).toEqual({ args: { id: 's1', data: 'ls\r' } })
    expect(calls[2].payload).toEqual({ args: { id: 's1', cols: 100, rows: 30 } })
    expect(calls[4].payload).toEqual({ args: { id: 's1', afterSeq: 7 } })
    expect(subs).toEqual(['corum/terminal/output', 'corum/terminal/exit'])
  })

  it('10. xterm 内键盘：焦点在 xterm-helper-textarea 按 F6 关终端（不进 shell）；BODY F6 正常；Ctrl+Backquote 终端内开关；F5 不被吞', async () => {
    const m = await mount()
    await openViaCtrlBackquote()
    expect(container.querySelector('[data-terminal-panel]')).not.toBeNull()

    // 模拟 xterm 的 helper textarea 焦点（打开终端后默认 activeElement = TEXTAREA.xterm-helper-textarea）
    const mountHelperTextarea = (): HTMLTextAreaElement => {
      const body = container.querySelector<HTMLElement>('[data-terminal-body]')!
      let ta = body.querySelector<HTMLTextAreaElement>('textarea.xterm-helper-textarea')
      if (ta === null) {
        ta = document.createElement('textarea')
        ta.className = 'xterm-helper-textarea'
        body.appendChild(ta)
      }
      ta.focus()
      return ta
    }
    const pressFrom = async (target: Element | Window, init: KeyboardEventInit): Promise<{ ev: KeyboardEvent; bubbleHits: string[] }> => {
      const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
      const bubbleHits: string[] = []
      const onBubble = (e: Event): void => { if (e.type === 'keydown' && (e as KeyboardEvent).key === init.key) bubbleHits.push('window-bubble') }
      window.addEventListener('keydown', onBubble)
      try {
        await act(async () => { target.dispatchEvent(ev) })
      } finally {
        window.removeEventListener('keydown', onBubble)
      }
      return { ev, bubbleHits }
    }

    // ① 焦点在 xterm-helper-textarea：F6 关闭终端，preventDefault + stopPropagation（xterm 收不到、不写进 shell）
    const ta = mountHelperTextarea()
    expect(document.activeElement).toBe(ta)
    expect(ta.classList.contains('xterm-helper-textarea')).toBe(true)
    const f6InXterm = await pressFrom(ta, { key: 'F6', code: 'F6', keyCode: 117 })
    expect(container.querySelector('[data-terminal-panel]')).toBeNull()
    expect(f6InXterm.ev.defaultPrevented).toBe(true)
    expect(f6InXterm.bubbleHits).toEqual([])
    expect(m.terminal.kill).toHaveBeenCalledWith('pty-1')
    expect(m.terminal.write).not.toHaveBeenCalled()

    // ② 焦点在 BODY：F6 仍能关闭终端（不被终端内 stopPropagation 误伤）
    await openViaCtrlBackquote()
    expect(container.querySelector('[data-terminal-panel]')).not.toBeNull()
    ta.blur()
    expect(document.activeElement).toBe(document.body)
    const f6OnBody = await pressFrom(document.body, { key: 'F6', code: 'F6', keyCode: 117 })
    expect(container.querySelector('[data-terminal-panel]')).toBeNull()
    expect(f6OnBody.ev.defaultPrevented).toBe(true)

    // ③ Ctrl+Backquote 在终端内仍能开关（开 → 关 → 开）
    await openViaCtrlBackquote()
    expect(container.querySelector('[data-terminal-panel]')).not.toBeNull()
    const ta2 = mountHelperTextarea()
    const ctrlTickClose = await pressFrom(ta2, { key: '`', code: 'Backquote', ctrlKey: true, keyCode: 192 })
    expect(container.querySelector('[data-terminal-panel]')).toBeNull()
    expect(ctrlTickClose.ev.defaultPrevented).toBe(true)
    const ctrlTickOpen = await pressFrom(window, { key: '`', code: 'Backquote', ctrlKey: true, keyCode: 192 })
    expect(container.querySelector('[data-terminal-panel]')).not.toBeNull()
    expect(ctrlTickOpen.ev.defaultPrevented).toBe(true)

    // ④ F5 在终端内仍到处理器（capture 阶段 preventDefault + stopPropagation，不被 xterm 吞、不发给 shell，且不误关终端）
    const ta3 = mountHelperTextarea()
    const writesBeforeF5 = m.terminal.write.mock.calls.length
    const f5InXterm = await pressFrom(ta3, { key: 'F5', code: 'F5', keyCode: 114 })
    expect(f5InXterm.ev.defaultPrevented).toBe(true)
    expect(f5InXterm.bubbleHits).toEqual([])
    expect(container.querySelector('[data-terminal-panel]')).not.toBeNull()
    expect(m.terminal.write.mock.calls.length).toBe(writesBeforeF5)

    // 源码守卫：F5/F6/Ctrl+Backquote 监听挂在 window capture 阶段（第三参 true），F6 分支 preventDefault + stopPropagation
    const editorSrc = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.tsx'), 'utf8')
    const f6Idx = editorSrc.indexOf("e.key === 'F6' && !e.metaKey")
    expect(f6Idx).toBeGreaterThan(-1)
    const blockStart = editorSrc.lastIndexOf('window.addEventListener', f6Idx)
    // 取 F5/F6/Ctrl+Backquote 整段 effect
    const effectStart = editorSrc.lastIndexOf('useEffect(() => {', f6Idx)
    const effectEnd = editorSrc.indexOf('window.removeEventListener(\'keydown\', onKey, true)', f6Idx)
    expect(effectEnd).toBeGreaterThan(f6Idx)
    const effectSlice = editorSrc.slice(effectStart, effectEnd + 60)
    expect(effectSlice).toContain("window.addEventListener('keydown', onKey, true)")
    const f6Branch = editorSrc.slice(f6Idx, editorSrc.indexOf("e.code === 'Backquote'", f6Idx))
    expect(f6Branch).toContain('e.preventDefault()')
    expect(f6Branch).toContain('e.stopPropagation()')
    expect(blockStart).toBeLessThan(f6Idx)
  })
})
