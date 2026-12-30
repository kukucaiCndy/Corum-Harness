// @vitest-environment jsdom
/**
 * S20 Source Insight 项目级搜索（`编辑器.pen` `t0O4T` 屏 · `AG1Aa` 面板 / `CBNTN` 结果）守卫：
 * 1. 位置与并排布局：稿面 `AG1Aa` 是 `odKpg`（横向 row）中 `dAHPu` 编辑器列之后的第 3 子节点（宽 280、与代码区并存），
 *    文档流内嵌（`position` 非 `absolute`/`fixed`）；
 * 2. 规格逐值：head 36 / search-input 30 / chip 22 / seg 26 / file-head 28 / 命中行 hug（gap 2 + padding 6px 12px）/
 *    foot 28 / 结果列表 `hl` `#F0B25C40` / 统计 chip pill `border-radius: 999px`（其余 r0）；
 * 3. chip 默认「整词」激活、点击切换立即重搜；统计 chip 真实计数不硬编码「5 处 · 3 个文件」；
 * 4. 交互真实可用：输入防抖搜、x 清空、refresh 重搜、arrow-left 关闭 + ⇧⌘F / Ctrl+Shift+F / 事件再唤出、
 *    命中行点击 openFile + reveal、file-head 折叠、文件/符号 seg（符号 disabled + title）、F3 下一个 / F8 高亮；
 * 5. 打开面板前后 tab 条 / 面包屑 / 状态栏 innerHTML 完全不变（稿面 S20 与 S9/S19 0 差异）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ProjectSearchResult } from '../src/client/editor/corum-fs-client.ts'

const bridgeSpies = vi.hoisted(() => ({
  revealWordOccurrence: vi.fn(),
  revealLine: vi.fn(),
  trigger: vi.fn(),
  setSearchHighlight: vi.fn(),
}))

vi.mock('../src/client/editor/monaco-bridge.ts', () => ({
  getCorumMonacoInstance: () => bridgeSpies,
  setCorumMonacoInstance: () => {},
}))

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: () => 'typescript',
  MonacoEditor: (props: { file: { path: string } }) => createElement('div', { 'data-mock-monaco': props.file.path }),
}))
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({ DiffViewer: () => null }))
vi.mock('../src/client/editor/PreviewView.tsx', () => ({ ImagePreview: () => null, MarkdownPreview: () => null, SvgPreview: () => null, VideoPreview: () => null }))
vi.mock('../src/client/editor/BrowserPanel.tsx', () => ({ BrowserPanel: () => null }))
vi.mock('../src/client/editor/ExplorerPane.tsx', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../src/client/editor/ExplorerPane.tsx')>()
  return { ...orig, ExplorerPane: () => createElement('div', { 'data-mock-explorer': '' }) }
})
vi.mock('@corum/corum-ui-base/client', () => ({ ConfirmDialog: () => null }))

const { EditorColumn, OPEN_PROJECT_SEARCH_EVENT } = await import('../src/client/editor/EditorColumn.tsx')
const { ProjectSearchPanel, splitSearchFilePath, PROJECT_SEARCH_DEBOUNCE_MS } = await import('../src/client/editor/ProjectSearchPanel.tsx')

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeResult(q: string): ProjectSearchResult {
  // 非稿面示例数据：4 处 · 2 个文件（确保统计 chip 不硬编码「5 处 · 3 个文件」）。
  return {
    files: [
      {
        path: '/src/alpha.ts',
        matches: [
          { line: 2, column: 5, text: `const ${q} = 1`, matchStart: 6, matchEnd: 6 + q.length },
          { line: 9, column: 1, text: `${q}()`, matchStart: 0, matchEnd: q.length },
        ],
      },
      {
        path: '/src/sub/beta.tsx',
        matches: [
          { line: 14, column: 10, text: `export { ${q} }`, matchStart: 10, matchEnd: 10 + q.length },
          { line: 20, column: 3, text: `  ${q};`, matchStart: 2, matchEnd: 2 + q.length },
        ],
      },
    ],
    totalMatches: 4,
    fileCount: 2,
    scannedFiles: 18,
    truncated: false,
  }
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const tracker = (input as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker
  tracker?.setValue('')
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.useFakeTimers()
  bridgeSpies.revealWordOccurrence.mockReset()
  bridgeSpies.revealLine.mockReset()
  bridgeSpies.trigger.mockReset()
  bridgeSpies.setSearchHighlight.mockReset()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('ProjectSearchPanel 组件（AG1Aa / CBNTN）', () => {
  function mountPanel(overrides: Partial<Parameters<typeof ProjectSearchPanel>[0]> = {}) {
    const search = vi.fn(async (q: string) => ({ ok: true, value: makeResult(q) }))
    const onOpenMatch = vi.fn()
    const onStepMatch = vi.fn()
    const onClose = vi.fn()
    const onTriggerWordHighlight = vi.fn()
    act(() => {
      root.render(createElement(ProjectSearchPanel, {
        search: search as never,
        onOpenMatch,
        onClose,
        onTriggerWordHighlight,
        debounceMs: 250,
        ...(overrides.onStepMatch !== undefined ? { onStepMatch: overrides.onStepMatch } : {}),
        ...overrides,
      }))
    })
    return { panel: container.querySelector('[data-project-search-panel]') as HTMLElement, search, onOpenMatch, onStepMatch, onClose, onTriggerWordHighlight }
  }

  it('DOM 结构与尺寸/CSS 类：head 36 → form（input 30 + chip 22 + seg 26）→ results（file-head 28 + 命中行 hug）→ foot 28，不硬编码稿面 query', () => {
    const { panel } = mountPanel()
    expect(panel.getAttribute('role')).toBe('region')
    expect(panel.children).toHaveLength(3) // RpUXK head / WBxqn form / CBNTN results

    const head = panel.querySelector('[data-search-part="head"]')!
    expect(head.children).toHaveLength(5) // arrow-left / 搜索 / chip / sp / refresh-cw
    expect(head.querySelector('[data-search-close]')!.getAttribute('class')).toContain('headIconBtn')
    expect(head.querySelector('[data-search-close] svg')!.getAttribute('width')).toBe('14')
    expect(head.querySelector('[data-search-refresh] svg')!.getAttribute('width')).toBe('14')
    expect(head.querySelector('[data-search-title]')!.textContent).toBe('搜索')

    const stats = head.querySelector('[data-search-stats]') as HTMLElement
    expect(stats.className).toContain('resultStatChip')
    expect(stats.querySelector('svg')!.getAttribute('width')).toBe('11')
    expect(stats.textContent).toBe('0 处 · 0 个文件')
    expect(stats.textContent).not.toBe('5 处 · 3 个文件')

    const form = panel.querySelector('[data-search-part="form"]')!
    expect(form.children).toHaveLength(3) // search-input / options / mode-row
    const inputBox = form.querySelector('[data-search-input-box]')!
    expect(inputBox.querySelector('[data-search-input-icon]')!.getAttribute('width')).toBe('12')
    const input = inputBox.querySelector('[data-search-input]') as HTMLInputElement
    expect(input.tagName).toBe('INPUT')
    expect(input.placeholder).not.toBe('createService')
    expect(input.placeholder).not.toContain('createService')

    // 默认整词激活，Aa / .* 未激活；scope 文案
    const caseBtn = form.querySelector('[data-search-toggle="case"]') as HTMLButtonElement
    const wordBtn = form.querySelector('[data-search-toggle="word"]') as HTMLButtonElement
    const regexBtn = form.querySelector('[data-search-toggle="regex"]') as HTMLButtonElement
    expect(caseBtn.getAttribute('aria-pressed')).toBe('false')
    expect(wordBtn.getAttribute('aria-pressed')).toBe('true')
    expect(regexBtn.getAttribute('aria-pressed')).toBe('false')
    expect(wordBtn.className).toContain('searchChipOn')
    expect(caseBtn.className).not.toContain('searchChipOn')
    expect(form.querySelector('[data-search-scope]')!.textContent).toBe('项目 · 全部文件')

    // seg：文件选中，符号 disabled + title；快捷键提示
    const fileMode = form.querySelector('[data-search-mode="file"]') as HTMLButtonElement
    const symbolMode = form.querySelector('[data-search-mode="symbol"]') as HTMLButtonElement
    expect(fileMode.getAttribute('aria-pressed')).toBe('true')
    expect(symbolMode.disabled).toBe(true)
    expect(symbolMode.getAttribute('title')).toContain('TS language service')
    expect(form.querySelector('[data-search-key-hint]')!.textContent).toBe('F3 下一个 · F8 高亮')
    expect(PROJECT_SEARCH_DEBOUNCE_MS).toBe(250)
  })

  it('输入防抖搜索 → 按文件分组渲染（dirPrefix / fileName / 命中数 / 文件类型图标）与真实统计计数 + 结果 hl #F0B25C40', async () => {
    const { panel, search } = mountPanel()
    const input = panel.querySelector('[data-search-input]') as HTMLInputElement
    await act(async () => { setInputValue(input, 'needle') })
    // 防抖窗口内尚未发请求
    expect(search).not.toHaveBeenCalled()
    await act(async () => { vi.advanceTimersByTime(300); await Promise.resolve(); await Promise.resolve() })
    expect(search).toHaveBeenCalledWith('needle', { matchCase: false, wholeWord: true, regex: false, scope: 'project' })

    expect(panel.querySelector('[data-search-stats]')!.textContent).toBe('4 处 · 2 个文件')
    const heads = panel.querySelectorAll('[data-search-file-head]')
    expect(heads).toHaveLength(2)
    expect(heads[0].querySelectorAll('span')[1]!.textContent).toBe('/src/')
    expect(heads[0].textContent).toContain('alpha.ts')
    expect(heads[0].textContent).toContain('2')
    expect(heads[1].querySelector('[data-tone="file-tsx"]')).not.toBeNull()

    const rows = panel.querySelectorAll('[data-search-result]')
    expect(rows).toHaveLength(4)
    const firstRow = rows[0] as HTMLElement
    expect(firstRow.className).toContain('resultItem')
    expect(firstRow.querySelector('span')!.textContent).toBe('L2')
    const hl = firstRow.querySelectorAll('.searchHl, [class*="searchHl"]')[0] as HTMLElement
    expect(hl).toBeTruthy()
    expect(hl.textContent).toBe('needle')
  })

  it('三个 chip 点击切换 aria-pressed 与选中样式并立即重搜（不等防抖）', async () => {
    const { panel, search } = mountPanel()
    const input = panel.querySelector('[data-search-input]') as HTMLInputElement
    await act(async () => { setInputValue(input, 'abc') })
    await act(async () => { vi.advanceTimersByTime(300); await Promise.resolve(); await Promise.resolve() })
    expect(search).toHaveBeenCalledTimes(1)

    const caseBtn = panel.querySelector('[data-search-toggle="case"]') as HTMLButtonElement
    await act(async () => { caseBtn.click(); await Promise.resolve(); await Promise.resolve() })
    expect(caseBtn.getAttribute('aria-pressed')).toBe('true')
    expect(search).toHaveBeenCalledTimes(2)
    expect(search.mock.calls[1]![1]).toMatchObject({ matchCase: true, wholeWord: true, regex: false })

    const wordBtn = panel.querySelector('[data-search-toggle="word"]') as HTMLButtonElement
    await act(async () => { wordBtn.click(); await Promise.resolve(); await Promise.resolve() })
    expect(wordBtn.getAttribute('aria-pressed')).toBe('false')
    expect(wordBtn.className).not.toContain('searchChipOn')
    expect(search.mock.calls[2]![1]).toMatchObject({ matchCase: true, wholeWord: false })

    const regexBtn = panel.querySelector('[data-search-toggle="regex"]') as HTMLButtonElement
    await act(async () => { regexBtn.click(); await Promise.resolve(); await Promise.resolve() })
    expect(regexBtn.getAttribute('aria-pressed')).toBe('true')
    expect(search.mock.calls[3]![1]).toMatchObject({ regex: true })
  })

  it('命中行点击回调 onOpenMatch(path, line, column)；x 清空 / refresh 重搜 / arrow-left 关闭 / file-head 折叠', async () => {
    const { panel, search, onOpenMatch, onClose } = mountPanel()
    const input = panel.querySelector('[data-search-input]') as HTMLInputElement
    await act(async () => { setInputValue(input, 'hit') })
    await act(async () => { vi.advanceTimersByTime(300); await Promise.resolve(); await Promise.resolve() })

    const secondRow = panel.querySelectorAll('[data-search-result]')[1] as HTMLButtonElement
    await act(async () => { secondRow.click(); await Promise.resolve() })
    expect(onOpenMatch).toHaveBeenCalledWith('/src/alpha.ts', 9, 1)
    expect(secondRow.getAttribute('data-selected')).toBe('true')
    expect(secondRow.className).toContain('resultItemSelected') // V8LF3R `$glass-3` 选中行

    // file-head 点击折叠该文件组
    const firstHead = panel.querySelector('[data-search-file-head]') as HTMLElement
    act(() => { firstHead.click() })
    expect(firstHead.getAttribute('aria-expanded')).toBe('false')
    expect(panel.querySelectorAll('[data-search-result]')).toHaveLength(2)

    // refresh 重搜
    search.mockClear()
    await act(async () => { (panel.querySelector('[data-search-refresh]') as HTMLButtonElement).click(); await Promise.resolve(); await Promise.resolve() })
    expect(search).toHaveBeenCalledTimes(1)

    // x 清空（输入非空时存在）→ 结果清空、统计归零
    const clearBtn = panel.querySelector('[data-search-clear]') as HTMLButtonElement
    expect(clearBtn).toBeTruthy()
    act(() => { clearBtn.click() })
    expect(input.value).toBe('')
    expect(panel.querySelector('[data-search-clear]')).toBeNull()
    expect(panel.querySelector('[data-search-stats]')!.textContent).toBe('0 处 · 0 个文件')

    // arrow-left 关闭
    act(() => { (panel.querySelector('[data-search-close]') as HTMLButtonElement).click() })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('F3 循环跳下一个命中（打开文件并定位）与 F8 触发词高亮回调；非法正则错误显式展示', async () => {
    const onOpenMatch = vi.fn()
    const { panel, onTriggerWordHighlight } = mountPanel({ onOpenMatch })
    const input = panel.querySelector('[data-search-input]') as HTMLInputElement
    await act(async () => { setInputValue(input, 'foo') })
    await act(async () => { vi.advanceTimersByTime(300); await Promise.resolve(); await Promise.resolve() })

    // 输入框聚焦时按 F3 → 第 1 条命中；再按 → 第 2 条
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', bubbles: true })); await Promise.resolve() })
    expect(onOpenMatch).toHaveBeenLastCalledWith('/src/alpha.ts', 2, 5)
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', bubbles: true })); await Promise.resolve() })
    expect(onOpenMatch).toHaveBeenLastCalledWith('/src/alpha.ts', 9, 1)

    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'F8', bubbles: true })) })
    expect(onTriggerWordHighlight).toHaveBeenCalledTimes(1)

    // 空结果时 F3 触发一次 flush 重搜而不崩溃；合法无错
    const errorSearch = vi.fn(async () => ({ ok: false, error: { message: '正则匹配失败：Unterminated character class' } }))
    act(() => {
      root.render(createElement(ProjectSearchPanel, { search: errorSearch as never, onOpenMatch: () => {}, onClose: () => {}, debounceMs: 10 }))
    })
    const input2 = container.querySelector('[data-search-input]') as HTMLInputElement
    await act(async () => { setInputValue(input2, '[') })
    await act(async () => { vi.advanceTimersByTime(20); await Promise.resolve(); await Promise.resolve() })
    expect(container.querySelector('[data-search-error]')?.textContent).toContain('正则匹配失败')
    expect(container.querySelector('[data-search-stats]')!.textContent).toBe('0 处 · 0 个文件')
  })

  it('面板内 F3 连续步进 N 次选中项持续递增并循环（不停在第 1 项），焦点留在面板内；F8 不受干扰', async () => {
    const onStepMatch = vi.fn()
    const { panel, onOpenMatch, onTriggerWordHighlight } = mountPanel({ onStepMatch })
    const input = panel.querySelector('[data-search-input]') as HTMLInputElement
    await act(async () => { setInputValue(input, 'foo') })
    await act(async () => { vi.advanceTimersByTime(300); await Promise.resolve(); await Promise.resolve() })

    // 模拟 Monaco 跳转把焦点抢进面板外的编辑器元素；F3 步进完成后焦点必须回到面板内。
    const outsideEditor = document.createElement('div')
    outsideEditor.tabIndex = -1
    outsideEditor.className = 'native-edit-context'
    document.body.appendChild(outsideEditor)

    const pressF3 = async (): Promise<void> => {
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', bubbles: true, cancelable: true }))
        outsideEditor.focus() // 模拟跳转中 Monaco focus() 抢走焦点
        const lastCall = onStepMatch.mock.calls.at(-1)?.[3]
        lastCall?.restoreFocus?.()
        await Promise.resolve()
      })
    }

    // 4 条结果：连续 5 次 F3 → 第 1、2、3、4、1 条（索引 0,1,2,3,0），选中下标持续递增直至循环。
    const expectedFlatIndices = [0, 1, 2, 3, 0]
    const expectedCoords: Array<[string, number, number]> = [
      ['/src/alpha.ts', 2, 5],
      ['/src/alpha.ts', 9, 1],
      ['/src/sub/beta.tsx', 14, 10],
      ['/src/sub/beta.tsx', 20, 3],
      ['/src/alpha.ts', 2, 5],
    ]
    for (let i = 0; i < 5; i++) {
      await pressF3()
      expect(onStepMatch).toHaveBeenCalledTimes(i + 1)
      expect(onOpenMatch).not.toHaveBeenCalled() // F3 步进不走「鼠标点击 onOpenMatch」
      const call = onStepMatch.mock.calls[i]!
      expect(call.slice(0, 3)).toEqual(expectedCoords[i])
      expect(typeof call[3]?.restoreFocus).toBe('function')
      const selectedRows = panel.querySelectorAll('[data-search-result][data-selected="true"]')
      expect(selectedRows).toHaveLength(1)
      expect(selectedRows[0]).toBe(panel.querySelectorAll('[data-search-result]')[expectedFlatIndices[i]!])
      expect(panel.contains(document.activeElement)).toBe(true)
    }
    expect(document.activeElement).toBe(input)

    // F8 不受 F3 修复影响：仍触发词高亮回调且不改变 F3 选中态。
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'F8', bubbles: true, cancelable: true })) })
    expect(onTriggerWordHighlight).toHaveBeenCalledTimes(1)
    expect(panel.querySelectorAll('[data-search-result]')[0]!.getAttribute('data-selected')).toBe('true')
    outsideEditor.remove()
  })

  it('splitSearchFilePath 兼容正斜杠与 Windows 反斜杠路径', () => {
    expect(splitSearchFilePath('/src/components/sidebar.tsx')).toEqual({ dirPrefix: '/src/components/', fileName: 'sidebar.tsx' })
    expect(splitSearchFilePath('C:\\work\\src\\a.ts')).toEqual({ dirPrefix: 'C:/work/src/', fileName: 'a.ts' })
    expect(splitSearchFilePath('README.md')).toEqual({ dirPrefix: '', fileName: 'README.md' })
  })
})

describe('EditorColumn 集成：面板与代码区左右并排、再唤出、跳转、chrome 0 差异', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
    vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => { cb(0); return 0 })
  })

  async function mountEditor(openInDefault?: boolean) {
    localStorage.clear()
    const tab = { path: '/proj/src/sidebar.tsx', title: 'sidebar.tsx', content: 'width a width b\n', savedContent: 'width a width b\n', language: 'typescript', error: null, externalChanged: false }
    const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
    const projectStates = new Map([['/proj', { tabs: [tab.path], activePath: tab.path, openTabs: [tab], explorerWidth: 280, explorerCollapsed: false, expandedDirs: [], splitEditor: false, focusedGroup: 'A' }]])
    const openFileSpy = vi.fn(async () => {})
    const searchProject = vi.fn(async (q: string, _opts: unknown) => ({ ok: true, value: makeResult(q) }))
    const injected = {
      workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
      projectStates,
      closeRegion: () => {},
      editorApi: { openFile: null as null | ((p: string, o?: unknown) => Promise<void>), openContentDiff: null },
      showEditor: () => {},
      explorer: { listDir: async () => ({ ok: true, value: { entries: [] } }), generation: { getSnapshot: () => 0, subscribe: () => () => {} }, workspaceRoot: { get: () => workspaceSnapshot } },
      readFile: async (p: string) => ({ ok: true, value: { content: 'createService line\nsecond createService\n', language: p.endsWith('.ts') ? 'typescript' : 'plaintext' } }),
      searchProject,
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
      onFileChanged: () => () => {},
    }
    await act(async () => { root.render(createElement(EditorColumn as never, injected)) })
    // 替换 editorApi.openFile 为我们可控 spy（EditorColumn mount effect 会写入内部 openFile，这里直接用内部 openFile 走真实 tab 打开）
    const internalOpen = injected.editorApi.openFile
    await act(async () => { await internalOpen?.('/proj/src/sidebar.tsx') })
    void openFileSpy
    return { injected, searchProject, tab }
  }

  it('面板挂在 mainRow 内编辑器列之后（稿面 odKpg：dAHPu → AG1Aa），文档流内嵌非 absolute/fixed，代码区并存且面包屑/tab/状态栏 innerHTML 不变', async () => {
    await mountEditor()
    const mainRow = container.querySelector('[class*="mainRow"]') as HTMLElement
    const editorMain = container.querySelector('[class*="editorMain"]') as HTMLElement
    const crumb = container.querySelector('[data-editor-breadcrumb]') as HTMLElement
    const tabStrip = container.querySelector('[data-tab-strip]') as HTMLElement
    const statusBar = container.querySelector('[data-editor-statusbar]') as HTMLElement

    expect(mainRow.querySelector('[data-project-search-panel]')).toBeNull()
    const crumbHtmlBefore = crumb.innerHTML
    const tabHtmlBefore = tabStrip.innerHTML
    const statusHtmlBefore = statusBar.innerHTML

    // 通过 ⇧⌘F 再唤出机制打开项目搜索
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', metaKey: true, shiftKey: true, bubbles: true })) })
    const panel = mainRow.querySelector('[data-project-search-panel]') as HTMLElement
    expect(panel).not.toBeNull()

    // 位置：mainRow 子节点，紧跟在编辑器列 editorMain 之后（不是内嵌在 editorMain / 面包屑 / 代码区之间）
    const mainRowChildren = Array.from(mainRow.children)
    expect(mainRowChildren.indexOf(panel)).toBe(mainRowChildren.indexOf(editorMain) + 1)
    expect(panel.parentElement).toBe(mainRow)
    expect(panel.className).toContain('searchPanel')
    expect(editorMain.querySelector('[data-project-search-panel]')).toBeNull()

    // 代码区并存未卸载（Monaco 容器仍在 DOM）
    expect(editorMain.querySelector('[data-mock-monaco]')).not.toBeNull()

    // 面包屑 / tab 条 / 状态栏 innerHTML 0 差异
    expect(crumb.innerHTML).toBe(crumbHtmlBefore)
    expect(tabStrip.innerHTML).toBe(tabHtmlBefore)
    expect(statusBar.innerHTML).toBe(statusHtmlBefore)

    // arrow-left 关闭后恢复资源管理器槽位，再经 Ctrl+Shift+F / OPEN_PROJECT_SEARCH_EVENT 唤出
    act(() => { (panel.querySelector('[data-search-close]') as HTMLButtonElement).click() })
    expect(mainRow.querySelector('[data-project-search-panel]')).toBeNull()

    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, shiftKey: true, bubbles: true })) })
    expect(mainRow.querySelector('[data-project-search-panel]')).not.toBeNull()

    act(() => { (mainRow.querySelector('[data-search-close]') as HTMLButtonElement).click() })
    expect(mainRow.querySelector('[data-project-search-panel]')).toBeNull()
    act(() => { window.dispatchEvent(new Event(OPEN_PROJECT_SEARCH_EVENT)) })
    expect(mainRow.querySelector('[data-project-search-panel]')).not.toBeNull()
    expect(crumb.innerHTML).toBe(crumbHtmlBefore)
    expect(tabStrip.innerHTML).toBe(tabHtmlBefore)
    expect(statusBar.innerHTML).toBe(statusHtmlBefore)
  })

  it('点击命中行调用内部 openFile 打开对应文件并触发 Monaco revealWordOccurrence 跳转到对应行；CSS 尺寸/pill/r0 守卫', async () => {
    await mountEditor()
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', metaKey: true, shiftKey: true, bubbles: true })) })
    const panel = container.querySelector('[data-project-search-panel]') as HTMLElement
    const input = panel.querySelector('[data-search-input]') as HTMLInputElement
    await act(async () => { setInputValue(input, 'createService') })
    await act(async () => { vi.advanceTimersByTime(300); await Promise.resolve(); await Promise.resolve() })

    const row = panel.querySelectorAll('[data-search-result]')[1] as HTMLButtonElement
    expect(row.getAttribute('data-search-line')).toBe('9')
    await act(async () => { row.click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })

    // openFile 被调用打开 `/src/alpha.ts`（内部 openFile 走 pin:true 打开新 tab）
    expect(container.querySelector('[data-editor-tab="/src/alpha.ts"]')).not.toBeNull()
    expect(bridgeSpies.revealWordOccurrence).toHaveBeenCalledWith(9, 1)

    // F8 在面板内触发 Monaco `corum.toggle-word-highlight`
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'F8', bubbles: true })) })
    expect(bridgeSpies.trigger).toHaveBeenCalledWith('keyboard', 'corum.toggle-word-highlight')

    // 代码区命中高亮走 bridge.setSearchHighlight（未改 createModel uri）
    expect(bridgeSpies.setSearchHighlight).toHaveBeenCalledWith('createService', { matchCase: false, wholeWord: true, regex: false })
  })

  it('EditorColumn 集成：F3 连续步进焦点留在面板内（revealWordOccurrence focus:false + restoreFocus），鼠标点击仍让焦点进代码区', async () => {
    await mountEditor()
    // 模拟真实 Monaco revealWordOccurrence：focus !== false 时聚焦外部编辑器节点，afterReveal 在定位后同步回调。
    const fakeEditorContext = document.createElement('div')
    fakeEditorContext.tabIndex = -1
    document.body.appendChild(fakeEditorContext)
    bridgeSpies.revealWordOccurrence.mockImplementation((_line: number, _col: number, opts?: { focus?: boolean; afterReveal?: () => void }) => {
      if (opts?.focus !== false) fakeEditorContext.focus()
      opts?.afterReveal?.()
    })

    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', metaKey: true, shiftKey: true, bubbles: true })) })
    const panel = container.querySelector('[data-project-search-panel]') as HTMLElement
    const input = panel.querySelector('[data-search-input]') as HTMLInputElement
    input.focus()
    await act(async () => { setInputValue(input, 'createService') })
    await act(async () => { vi.advanceTimersByTime(300); await Promise.resolve(); await Promise.resolve() })

    // 连续 4 次 F3（跨文件）：选中命中行依次为 0, 1, 2, 3，焦点每次均在面板内。
    const lines = [2, 9, 14, 20]
    for (let i = 0; i < 4; i++) {
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', bubbles: true, cancelable: true }))
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(bridgeSpies.revealWordOccurrence).toHaveBeenLastCalledWith(lines[i]!, expect.any(Number), expect.objectContaining({ focus: false }))
      expect(panel.contains(document.activeElement)).toBe(true)
      const selected = panel.querySelectorAll('[data-search-result][data-selected="true"]')
      expect(selected).toHaveLength(1)
      expect(selected[0]).toBe(panel.querySelectorAll('[data-search-result]')[i])
    }

    // F8 在 F3 步进后依然正常触发词高亮 action。
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'F8', bubbles: true, cancelable: true })) })
    expect(bridgeSpies.trigger).toHaveBeenCalledWith('keyboard', 'corum.toggle-word-highlight')

    // 鼠标点击命中行：不传 opts（走 2 参调用）→ 默认 focus:true，焦点进代码区。
    bridgeSpies.revealWordOccurrence.mockClear()
    await act(async () => {
      ;(panel.querySelectorAll('[data-search-result]')[0] as HTMLButtonElement).click()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(bridgeSpies.revealWordOccurrence).toHaveBeenCalledWith(2, 5)
    expect(fakeEditorContext.ownerDocument.activeElement).toBe(fakeEditorContext)
    fakeEditorContext.remove()
  })

  it('CSS 守卫：各尺寸 / 颜色 token / r0 / 统计 chip pill 999px 例外 / 结果 hl #F0B25C40；不改 EditorColumn.module.css 圆角通则', () => {
    const css = readFileSync(join(import.meta.dirname, '..', 'src/client/editor/ProjectSearchPanel.module.css'), 'utf8')
    const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
    const rule = (sel: string): string => noComments.match(new RegExp(`\\.${sel}\\s*\\{([^}]*)\\}`))?.[1] ?? ''

    expect(rule('searchPanel')).toMatch(/width:\s*280px/)
    expect(rule('searchPanel')).toMatch(/flex:\s*none/)
    expect(rule('searchPanel')).not.toMatch(/position:\s*(absolute|fixed)/)
    expect(rule('searchPanel')).toMatch(/border-radius:\s*0/)

    expect(rule('searchHead')).toMatch(/height:\s*36px[^]*padding:\s*0 12px[^]*border-bottom:\s*1px solid var\(--corum-glass-border\)/)
    expect(rule('headIconBtn')).toMatch(/width:\s*26px[^]*height:\s*26px/)
    expect(rule('headTitle')).toMatch(/font-size:\s*calc\(12\.5px[^]*font-weight:\s*600/)

    expect(rule('resultStatChip')).toMatch(/height:\s*22px[^]*border-radius:\s*999px[^]*background:\s*var\(--corum-glass-2\)/)

    expect(rule('searchForm')).toMatch(/gap:\s*8px[^]*padding:\s*10px 12px/)
    expect(rule('searchInputBox')).toMatch(/height:\s*30px[^]*background:\s*var\(--corum-bg-deep\)[^]*border:\s*1px solid var\(--corum-brand-border-30\)/)
    expect(rule('searchInput')).toMatch(/font-family:\s*'JetBrains Mono'[^]*font-size:\s*calc\(12px[^]*font-weight:\s*600/)

    expect(rule('searchChip')).toMatch(/height:\s*22px[^]*border-radius:\s*0/)
    expect(rule('searchChipOn')).toMatch(/background:\s*var\(--corum-accent-tint\)[^]*color:\s*var\(--corum-brand-accent\)[^]*font-weight:\s*600/)
    expect(rule('modeSeg')).toMatch(/height:\s*26px[^]*gap:\s*2px[^]*padding:\s*2px/)
    expect(rule('modeSegItem')).toMatch(/height:\s*20px[^]*padding:\s*0 8px/)

    expect(rule('fileHead')).toMatch(/height:\s*28px[^]*gap:\s*6px[^]*padding:\s*0 12px[^]*background:\s*var\(--corum-glass-2\)/)
    expect(rule('resultItem')).toMatch(/gap:\s*2px[^]*padding:\s*6px 12px[^]*border-radius:\s*0/)
    expect(rule('resultItem')).not.toMatch(/height:/)
    expect(rule('resultItemSelected')).toMatch(/background:\s*var\(--corum-glass-3\)/)
    expect(rule('searchHl')).toMatch(/background:\s*#F0B25C40[^]*font-weight:\s*600/)
    expect(rule('searchFoot')).toMatch(/height:\s*28px[^]*border-top:\s*1px solid var\(--corum-glass-border\)/)

    // 非零圆角只有 pill 统计 chip 的 999px（与稿面显式 cornerRadius 999 一致）
    const nonZero = [...noComments.matchAll(/border-radius\s*:\s*([^;]+);/g)].map(m => m[1]!.trim()).filter(v => v !== '0' && v !== '0px')
    expect(nonZero).toEqual(['999px'])
  })
})
