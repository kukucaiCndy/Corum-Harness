// @vitest-environment jsdom
/**
 * S10「Markdown 源码」（`编辑器.pen` `i39Jd` · `LBP2u` 工具条 / `IwN1h` tab 图标）守卫：
 * 1. P0 回归：Markdown 源码态 `⌘F` 自建查找横幅可打开（`findBannerEligible` 放行 + `onFindSessionChange` 已接）；
 *    切到预览态后即使 Monaco find session 仍处于 revealed 也不弹横幅（预览态无 Monaco）；
 * 2. Markdown `<MonacoEditor>` 补传 `onLineEndingChange` / `onDiagnosticsCount`（源码守卫）；
 * 3. `.md` 默认 `viewMode === 'source'`，tab 上无 `.tabViewModeBtn`，tab 图标为 `book-open` 12×12 `$file-md`；
 * 4. 工具条按 `LBP2u`：h36 / pad 0 12px / gap 8，左侧 book-open 13×13 + 文件名 + 状态字，右侧 seg（源码/预览）+ `⌘⇧V`，「分栏」在 seg 外；
 * 5. `⌘⇧V` / `Ctrl+Shift+V`：capture 阶段切换 source ↔ preview；编辑器列外、非 Monaco 输入框内、`e.repeat`、非 Markdown 激活 tab 均不触发。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FindSession } from '../src/client/editor/find-session.ts'
import { FIND_CONTROLLER_ID } from '../src/client/editor/find-session.ts'

const monacoMock = vi.hoisted(() => ({
  lastProps: null as null | Record<string, unknown>,
  lastFake: null as null | { session: FindSession; actions: Map<string, { run: () => void }>; eol: string },
  mountCount: 0,
}))

vi.mock('../src/client/editor/MonacoEditor.tsx', async () => {
  const findModule = await import('../src/client/editor/find-session.ts')
  return {
    languageFromPath: (p: string) => (p.endsWith('.md') ? 'markdown' : 'typescript'),
    MonacoEditor: (props: Record<string, unknown> & { file: { path: string; value: string }; onFindSessionChange?: (s: unknown) => void; onLineEndingChange?: (eol: 'LF' | 'CRLF') => void }) => {
      useEffect(() => {
        monacoMock.lastProps = props
        monacoMock.mountCount++
        const listeners = new Set<() => void>()
        const state = { searchString: '', replaceString: '', matchCase: true, isRegex: false, wholeWord: false, matchesPosition: 0, matchesCount: 0, isRevealed: false,
          onFindReplaceStateChange: (cb: () => void) => { listeners.add(cb); return { dispose: () => listeners.delete(cb) } },
          change: (next: Record<string, unknown>) => { Object.assign(state, next); for (const cb of listeners) cb() },
        }
        const controller = {
          getState: () => state,
          start: async (_opts: unknown, newState?: Record<string, unknown>) => { Object.assign(state, newState, { isRevealed: true, matchesCount: 2, matchesPosition: 1 }); for (const cb of listeners) cb() },
          closeFindWidget: () => { state.isRevealed = false; for (const cb of listeners) cb() },
          moveToNextMatch: () => true, moveToPrevMatch: () => true, replace: () => true, replaceAll: () => true,
          toggleCaseSensitive: () => {}, toggleWholeWords: () => {}, toggleRegex: () => {},
        }
        const editorInstance = {
          getModel: () => ({ getValue: () => props.file.value, getValueInRange: () => 'md', getWordAtPosition: () => ({ word: 'md' }), getEOL: () => (props.file.value.includes('\r\n') ? '\r\n' : '\n') }),
          getContribution: (id: string) => (id === FIND_CONTROLLER_ID ? controller : null),
          getSelection: () => ({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1, isEmpty: () => true, getStartPosition: () => ({ lineNumber: 1, column: 1 }) }),
          onDidChangeModel: () => ({ dispose: () => {} }),
          addAction: () => ({ dispose: () => {} }),
        }
        const session = new findModule.FindSession(editorInstance as never)
        const actions = new Map<string, { run: () => void }>([['actions.find', { run: () => session.open({ withReplace: false, seed: 'none' }) }]])
        monacoMock.lastFake = { session, actions, eol: 'CRLF' }
        props.onFindSessionChange?.(session)
        props.onLineEndingChange?.('CRLF')
        ;(props as { onDiagnosticsCount?: (n: number) => void }).onDiagnosticsCount?.(3)
        return () => { props.onFindSessionChange?.(null) }
      }, [])
      return createElement('div', { 'data-mock-monaco': props.file.path, 'data-monaco-editor': '' })
    },
  }
})
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({ DiffViewer: () => null }))
vi.mock('../src/client/editor/PreviewView.tsx', () => ({
  ImagePreview: () => null,
  MarkdownPreview: ({ text }: { text: string }) => createElement('div', { 'data-mock-md-preview': '' }, text),
  SvgPreview: () => null,
  VideoPreview: () => null,
}))
vi.mock('../src/client/editor/BrowserPanel.tsx', () => ({ BrowserPanel: () => null }))
vi.mock('../src/client/editor/ExplorerPane.tsx', () => ({ ExplorerPane: () => null, FileTypeIcon: () => null }))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
let editorApi: { openFile: null | ((p: string) => Promise<void>) }

const TREE = {
  '/': [{ name: 'README.md', type: 'file' }, { name: 'src', type: 'dir' }],
  '/src': [{ name: 'a.ts', type: 'file' }],
} as Record<string, { name: string; type: string }[]>

beforeEach(() => {
  localStorage.clear()
  document.body.setAttribute('data-ds-dark-theme', '')
  monacoMock.lastProps = null
  monacoMock.lastFake = null
  monacoMock.mountCount = 0
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  editorApi = { openFile: null }
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  delete document.body.dataset.dsDarkTheme
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function mountEditor(initialPath = '/README.md'): Promise<void> {
  const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
  const injected = {
    workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
    projectStates: new Map(),
    closeRegion: () => {},
    editorApi,
    showEditor: () => {},
    explorer: {
      listDir: async (p: string) => ({ ok: true, value: { entries: TREE[p] ?? [] } }),
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: { get: () => workspaceSnapshot },
    },
    readFile: async (path: string) => ({ ok: true, value: { content: `# 标题\r\n正文 md 内容 ${path}\n`, language: path.endsWith('.md') ? 'markdown' : 'typescript' } }),
    readBinary: async () => ({ ok: false }),
    writeFile: async () => ({ ok: true }),
    mkdirp: async () => ({ ok: true }),
    deletePath: async () => ({ ok: true }),
    renamePath: async () => ({ ok: true }),
    absolutePath: async (p: string) => ({ ok: true, value: { absolutePath: `/abs/proj${p}` } }),
    revealPath: async () => ({ ok: true }),
    addToConversation: () => ({ ok: true }),
    addSelectionToConversation: async () => ({ ok: true }),
    releaseExternalPreview: async () => {},
    startWatch: async () => ({ ok: true }),
    onFileChanged: () => () => {},
  }
  await act(async () => {
    root.render(createElement(EditorColumn as never, injected))
    await new Promise(r => setTimeout(r, 0))
  })
  if (initialPath) await act(async () => { await editorApi.openFile?.(initialPath) })
}

function pressChord(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  act(() => { target.dispatchEvent(ev) })
  return ev
}

describe('S10 Markdown 源码态：P0 查找与回调接线', () => {
  it('源码态按 actions.find（⌘F）弹自建横幅；切预览态后即使 session 仍 open 也不弹；切回源码恢复', async () => {
    await mountEditor('/README.md')
    expect(container.querySelector('[data-markdown-mode]')?.getAttribute('data-markdown-mode')).toBe('source')
    expect(container.querySelector('[data-mock-monaco]')).not.toBeNull()

    const fake = monacoMock.lastFake!
    act(() => { fake.actions.get('actions.find')!.run() })
    expect(container.querySelector('[data-find-banner]')).not.toBeNull()
    expect(container.querySelector('[data-crumb-find-count]')?.textContent).toContain('匹配')

    // 切预览态：无 Monaco，横幅与面包屑计数都隐藏
    const previewBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-md-view-seg] button')).find(b => b.textContent === '预览')!
    act(() => { previewBtn.click() })
    expect(container.querySelector('[data-markdown-mode]')?.getAttribute('data-markdown-mode')).toBe('preview')
    expect(container.querySelector('[data-mock-md-preview]')).not.toBeNull()
    expect(container.querySelector('[data-mock-monaco]')).toBeNull()
    expect(container.querySelector('[data-find-banner]')).toBeNull()
    expect(container.querySelector('[data-crumb-find-count]')).toBeNull()

    // 切回源码：Monaco 重新挂载 → 新 session 未 open（横幅关闭是正确行为，不拿旧 session 冒充）；再按 ⌘F 即弹出新横幅
    const sourceBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-md-view-seg] button')).find(b => b.textContent === '源码')!
    act(() => { sourceBtn.click() })
    expect(container.querySelector('[data-mock-monaco]')).not.toBeNull()
    expect(container.querySelector('[data-find-banner]')).toBeNull()
    const reopenedFake = monacoMock.lastFake!
    act(() => { reopenedFake.actions.get('actions.find')!.run() })
    expect(container.querySelector('[data-find-banner]')).not.toBeNull()
    expect(container.querySelector('[data-crumb-find-count]')?.textContent).toContain('匹配')
  })

  it('Markdown `<MonacoEditor>` 收到 onFindSessionChange / onDiagnosticsCount / onLineEndingChange（状态栏 LF 更新）', async () => {
    await mountEditor('/README.md')
    expect(typeof monacoMock.lastProps?.onFindSessionChange).toBe('function')
    expect(typeof monacoMock.lastProps?.onDiagnosticsCount).toBe('function')
    expect(typeof monacoMock.lastProps?.onLineEndingChange).toBe('function')
    // 桩调用了 onLineEndingChange('CRLF') → 状态栏右侧行尾段显示 CRLF
    const status = container.querySelector('[data-editor-statusbar]')!
    expect(status.textContent).toContain('CRLF')
    expect(status.textContent).toContain('3 个问题')

    // 源码守卫（防止分支上再次漏传）
    const tsx = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.tsx'), 'utf8')
    const mdBranch = tsx.slice(tsx.indexOf("tab.kind === 'markdown' && file !== null"), tsx.indexOf("tab.viewMode === 'preview' && tab.kind === 'svg'"))
    expect(mdBranch).toContain('onFindSessionChange={session => handleFindSessionChange(groupId, session)}')
    expect(mdBranch).toContain('onLineEndingChange={(eol) => { if (isFocused) setLineEnding(eol) }}')
    expect(mdBranch).toContain('onDiagnosticsCount: setDiagnosticsCount')
    // 内置 `.find-widget` 的 CSS 隐藏仍保留（S5 依赖）
    const cssText = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8')
    expect(cssText).toContain('.monaco-editor .find-widget')
    expect(cssText).toMatch(/\.find-widget[\s\S]{0,200}display:\s*none\s*!important/)
  })
})

describe('S10 tab 与工具条稿面对账', () => {
  it('.md 默认 viewMode=source，tab 无 .tabViewModeBtn，图标为 book-open 12×12 且用 $file-md 变量 + dark fallback', async () => {
    await mountEditor('/README.md')
    const tab = container.querySelector<HTMLElement>('[data-editor-tab="/README.md"]')!
    expect(tab).not.toBeNull()
    expect(tab.querySelector('[class*="tabViewModeBtn"]')).toBeNull()
    const icon = tab.querySelector('svg.lucide-book-open')!
    expect(icon).not.toBeNull()
    expect(icon.getAttribute('width')).toBe('12')
    expect(icon.getAttribute('height')).toBe('12')
    expect(icon.getAttribute('class')).toContain('tabFileIconMd')

    const cssText = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8')
    expect(cssText).toMatch(/\.tabFileIconMd[^{]*\{[^}]*color:\s*var\(--corum-file-md,\s*#2F6F9F\)/)
    expect(cssText).toMatch(/body\[data-ds-dark-theme\]\s+\.tabFileIcon\s+\.tabFileIconMd\s*\{\s*color:\s*var\(--corum-file-md,\s*#8CC8EE\)/)
    expect(cssText).not.toContain('.tabViewModeBtn')
  })

  it('恢复占位（localStorage persisted）的 `.md` 同样默认 viewMode=source；estimateTabWidth 调用点不再传第三参数', async () => {
    localStorage.setItem('corum.ide.editor.v1:/proj', JSON.stringify({ tabs: ['/README.md'], activePath: '/README.md' }))
    await mountEditor('')
    expect(container.querySelector('[data-editor-tab="/README.md"][data-tab-active]')).not.toBeNull()
    expect(container.querySelector('[data-markdown-mode]')?.getAttribute('data-markdown-mode')).toBe('source')
    expect(container.querySelector('[data-mock-monaco]')).not.toBeNull()

    const tsx = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.tsx'), 'utf8')
    expect(tsx).toContain('estimateTabWidth(t.title, t.content !== t.savedContent)')
    expect(tsx).not.toContain('hasViewModeToggle')
    expect(tsx).not.toContain('toggleViewMode')
  })

  it('工具条结构：左 book-open 13×13 + 文件名 + 状态字；右侧「分栏」在 seg 外，seg 仅源码/预览两段，末尾 `⌘⇧V`', async () => {
    await mountEditor('/README.md')
    const toolbar = container.querySelector<HTMLElement>('[role="group"][aria-label="Markdown 显示方式"]')!
    expect(toolbar).not.toBeNull()
    const book = toolbar.querySelector<SVGElement>('svg[data-md-toolbar-icon="book-open"]')!
    expect(book.getAttribute('width')).toBe('13')
    expect(book.getAttribute('height')).toBe('13')
    expect(toolbar.textContent).toContain('README.md')
    expect(toolbar.querySelector('[data-md-toolbar-status]')?.textContent).toBe('源码')

    const seg = toolbar.querySelector<HTMLElement>('[data-md-view-seg]')!
    const segButtons = Array.from(seg.querySelectorAll('button'))
    expect(segButtons.map(b => b.textContent)).toEqual(['源码', '预览'])
    expect(segButtons[0].getAttribute('aria-pressed')).toBe('true')
    expect(segButtons[1].getAttribute('aria-pressed')).toBe('false')
    expect(segButtons[0].querySelector('svg.lucide-code')).not.toBeNull()
    expect(segButtons[1].querySelector('svg.lucide-eye')).not.toBeNull()

    const splitBtn = Array.from(toolbar.querySelectorAll('button')).find(b => b.textContent === '分栏')!
    expect(seg.contains(splitBtn)).toBe(false)
    // 「分栏」按钮行为不变（切到 split，不干扰源码/预览两段）
    act(() => { splitBtn.click() })
    expect(container.querySelector('[data-markdown-mode]')?.getAttribute('data-markdown-mode')).toBe('split')
    expect(toolbar.querySelector('[data-md-toolbar-status]')?.textContent).toBe('分栏')

    const hint = toolbar.querySelector('[data-md-shortcut-hint]')!
    expect(hint.textContent).toBe('⌘⇧V')

    const cssText = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const block = (sel: string): string => {
      const m = cssText.match(new RegExp(sel.replace(/\./g, '\\.') + '\\s*\\{([^}]*)\\}'))
      expect(m, `缺少 ${sel}`).not.toBeNull()
      return m![1]
    }
    expect(block('.previewToolbar')).toMatch(/height:\s*36px/)
    expect(block('.previewToolbar')).toMatch(/box-sizing:\s*border-box/)
    expect(block('.previewToolbar')).toMatch(/padding:\s*0 12px/)
    expect(block('.previewToolbar')).toMatch(/gap:\s*8px/)
    expect(block('.previewToolbar')).toMatch(/align-items:\s*center/)
    expect(block('.previewToolbar')).toMatch(/border-bottom:\s*1px solid var\(--corum-glass-border\)/)

    expect(block('.mdToolbarFileName')).toMatch(/font-family:\s*'Inter'/)
    expect(block('.mdToolbarFileName')).toMatch(/font-size:\s*calc\(12px \* var\(--corum-ui-font-scale, 1\)\)/)
    expect(block('.mdToolbarFileName')).toMatch(/font-weight:\s*600/)
    expect(block('.mdToolbarFileName')).toMatch(/color:\s*var\(--dsw-alias-label-primary\)/)
    expect(block('.mdToolbarStatus')).toMatch(/font-size:\s*calc\(11px \* var\(--corum-ui-font-scale, 1\)\)/)
    expect(block('.mdToolbarStatus')).toMatch(/color:\s*var\(--dsw-alias-label-tertiary\)/)

    expect(block('.mdViewSeg')).toMatch(/height:\s*24px/)
    expect(block('.mdViewSeg')).toMatch(/border:\s*1px solid var\(--corum-glass-border\)/)
    expect(block('.mdViewSeg')).toMatch(/padding:\s*2px/)
    expect(block('.mdViewSeg')).toMatch(/gap:\s*2px/)
    expect(block('.mdViewSeg')).toMatch(/background:\s*var\(--corum-bg-deep\)/)

    expect(block('.mdSegBtn')).toMatch(/height:\s*18px/)
    expect(block('.mdSegBtn')).toMatch(/padding:\s*0 8px/)
    expect(block('.mdSegBtn')).toMatch(/border:\s*none/)
    expect(block('.mdSegBtn')).toMatch(/background:\s*transparent/)
    expect(block('.mdSegBtn')).toMatch(/font-weight:\s*normal/)
    expect(block('.mdSegBtn')).toMatch(/color:\s*var\(--dsw-alias-label-secondary\)/)

    expect(block('.mdSegBtnActive')).toMatch(/background:\s*var\(--corum-accent-tint\)/)
    expect(block('.mdSegBtnActive')).toMatch(/color:\s*var\(--dsw-alias-label-primary\)/)
    expect(block('.mdSegBtnActive')).toMatch(/font-weight:\s*600/)
    expect(block('.mdSegBtnActive')).not.toMatch(/border\s*:/)
    expect(block('.mdSegBtnActive .mdSegIcon')).toMatch(/color:\s*var\(--corum-brand-accent\)/)
  })
})

describe('S10 `⌘⇧V` / `Ctrl+Shift+V` 快捷键', () => {
  it('编辑器列内 markdown tab 在 source ↔ preview 切换，且 capture 阶段拦截不冒泡', async () => {
    await mountEditor('/README.md')
    const column = container.querySelector<HTMLElement>('[data-code-editor-column]')!
    const insideTarget = container.querySelector<HTMLElement>('[data-editor-main]')!
    const bubbleSpy = vi.fn()
    window.addEventListener('keydown', bubbleSpy)
    try {
      const ev1 = pressChord(insideTarget, { key: 'V', metaKey: true, shiftKey: true })
      expect(container.querySelector('[data-markdown-mode]')?.getAttribute('data-markdown-mode')).toBe('preview')
      expect(ev1.defaultPrevented).toBe(true)
      expect(bubbleSpy).not.toHaveBeenCalled() // capture 阶段 stopPropagation

      pressChord(insideTarget, { key: 'v', ctrlKey: true, shiftKey: true })
      expect(container.querySelector('[data-markdown-mode]')?.getAttribute('data-markdown-mode')).toBe('source')
    } finally {
      window.removeEventListener('keydown', bubbleSpy)
    }
    expect(column).not.toBeNull()
  })

  it('排除 e.repeat、非 Monaco 输入框、编辑器列外焦点、非 markdown 激活 tab', async () => {
    await mountEditor('/README.md')
    const inside = container.querySelector<HTMLElement>('[data-editor-main]')!

    pressChord(inside, { key: 'V', metaKey: true, shiftKey: true, repeat: true })
    expect(container.querySelector('[data-markdown-mode]')?.getAttribute('data-markdown-mode')).toBe('source')

    const input = document.createElement('input')
    inside.appendChild(input)
    pressChord(input, { key: 'V', metaKey: true, shiftKey: true })
    expect(container.querySelector('[data-markdown-mode]')?.getAttribute('data-markdown-mode')).toBe('source')
    input.remove()

    // 「编辑器列外不触发」须让真实列外元素获得焦点：activeElement 是 outside 时，即使 target 写成 body 也不触发
    const outside = document.createElement('div')
    outside.tabIndex = -1
    document.body.appendChild(outside)
    act(() => { outside.focus() })
    expect(document.activeElement).toBe(outside)
    pressChord(outside, { key: 'V', metaKey: true, shiftKey: true })
    pressChord(document.body, { key: 'V', metaKey: true, shiftKey: true })
    expect(container.querySelector('[data-markdown-mode]')?.getAttribute('data-markdown-mode')).toBe('source')
    outside.remove()

    // 切到普通代码 tab（非 markdown）不响应
    await act(async () => { await editorApi.openFile?.('/src/a.ts') })
    pressChord(inside, { key: 'V', metaKey: true, shiftKey: true })
    expect(container.querySelector('[data-markdown-mode]')).toBeNull()
  })

  it('预览态（Monaco 已卸载）焦点落 body 时，⌘⇧V 能切回源码', async () => {
    await mountEditor('/README.md')
    const previewBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-md-view-seg] button')).find(b => b.textContent === '预览')!
    act(() => { previewBtn.click() })
    expect(container.querySelector('[data-markdown-mode]')?.getAttribute('data-markdown-mode')).toBe('preview')
    expect(container.querySelector('[data-mock-monaco]')).toBeNull()

    // Monaco 卸载后焦点回落 body：确保 activeElement 确为 body（按钮焦点若仍在须 blur）
    act(() => { (document.activeElement as HTMLElement | null)?.blur() })
    expect(document.activeElement).toBe(document.body)
    // 关键：target 是 document.body（不是编辑器列内的元素）
    pressChord(document.body, { key: 'V', metaKey: true, shiftKey: true })
    expect(container.querySelector('[data-markdown-mode]')?.getAttribute('data-markdown-mode')).toBe('source')
    expect(container.querySelector('[data-mock-monaco]')).not.toBeNull()
  })
})
