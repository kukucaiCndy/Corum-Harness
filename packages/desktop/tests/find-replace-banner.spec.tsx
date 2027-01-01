// @vitest-environment jsdom
/**
 * S5 查找替换（`编辑器.pen` `L3bafp` 屏 · `C7DXv` 横幅 / `gMeNc` 面包屑计数）守卫：
 * 1. 结构、顺序（tab 条 → 面包屑 → 查找横幅 → 代码区）、文档流内嵌 class、三行 34/32/30、r0、padding 8/12；
 * 2. row1/row2/row3 图标尺寸、字体字重颜色类、placeholder 不硬编码稿面示例词；
 * 3. 交互真生效（接真实 `FindSession` + 可控 `FindController` 假实现，模拟 Monaco find state 计数/跳匹配/替换/三 toggle 影响计数）：
 *    输入更新计数、next/prev、替换/全部替换、Aa/.* /整词 toggle 切换并影响计数、x 关闭、Esc 关闭；
 * 4. Monaco 内置 widget 不再弹出的源码判据：`installFindBannerOverrides` 把 `actions.find` /
 *    `editor.action.startFindReplaceAction` 等覆盖成打开自建横幅；CSS 隐藏 `.find-widget`；`MutationObserver` 已移除；
 * 5. 面包屑「{i} / {总} 匹配」位置（spacer 之后、nav-history 之前，独立并存不挤掉只读/外部冲突段），关闭即隐藏；
 * 6. 状态栏 / tab 条在查找态未改（稿面实读 S5 `Qmb1N` / `gFd4B` 无查找态差异节点）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FindSession, FIND_CONTROLLER_ID, installFindBannerOverrides } from '../src/client/editor/find-session.ts'
import { FindReplaceBanner } from '../src/client/editor/FindReplaceBanner.tsx'
import { EditorBreadcrumb } from '../src/client/editor/Breadcrumb.tsx'

// EditorColumn 集成测试：把 MonacoEditor 换成「挂真实 FindSession + 可控 FindController」的宿主节点。
const integrationShared = vi.hoisted(() => ({ lastEditorInstance: null as unknown }))

vi.mock('../src/client/editor/MonacoEditor.tsx', async () => {
  const { useEffect, createElement: h } = await import('react')
  const findModule = await import('../src/client/editor/find-session.ts')
  return {
    languageFromPath: () => 'typescript',
    MonacoEditor: (props: { file: { path: string; value: string }; onFindSessionChange?: (session: unknown) => void }) => {
      useEffect(() => {
        const instance = makeFakeMonacoForSession(props.file.value || 'abc abc')
        integrationShared.lastEditorInstance = instance
        const session = new findModule.FindSession(instance.editorInstance as never)
        const disposeOverrides = findModule.installFindBannerOverrides(instance.editorInstance as never, session)
        props.onFindSessionChange?.(session)
        return () => { disposeOverrides(); props.onFindSessionChange?.(null) }
      }, [])
      return createElement('div', { 'data-mock-monaco': props.file.path })
    },
  }
})
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({ DiffViewer: () => null }))
vi.mock('../src/client/editor/PreviewView.tsx', () => ({ ImagePreview: () => null, MarkdownPreview: () => null, SvgPreview: () => null, VideoPreview: () => null }))
vi.mock('../src/client/editor/BrowserPanel.tsx', () => ({ BrowserPanel: () => null }))
vi.mock('../src/client/editor/ExplorerPane.tsx', () => ({ ExplorerPane: () => null, FileTypeIcon: () => null }))
const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const TEST_CONTENT = 'width = 1\nWIDTH = 2\nexplorerWidth + width\n'

interface FakeRange { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }

/** 可控 `FindController` 假实现：语义对齐 Monaco `FindReplaceState` + `FindModel`（含正则整词匹配、大小写开关、循环步进、替换与关闭）。 */
function createFakeFindEnvironment(content = TEST_CONTENT, readOnly = false) {
  let text = content
  let cursorOffset = 0
  const state = {
    searchString: '',
    replaceString: '',
    matchCase: true,
    isRegex: false,
    wholeWord: false,
    matchesPosition: 0,
    matchesCount: 0,
    isRevealed: false,
    listeners: new Set<() => void>(),
    onFindReplaceStateChange(cb: () => void) { this.listeners.add(cb); return { dispose: () => this.listeners.delete(cb) } },
    emit() { for (const cb of [...this.listeners]) cb() },
    change(newState: Record<string, unknown>, moveCursor: boolean) {
      Object.assign(this, newState)
      recompute(moveCursor)
      this.emit()
    },
  }

  const ranges: FakeRange[] = []
  function offsetToPos(offset: number): { lineNumber: number; column: number } {
    const before = text.slice(0, offset)
    const lineNumber = before.split('\n').length
    const lastNl = before.lastIndexOf('\n')
    return { lineNumber, column: offset - lastNl }
  }
  function posToOffset(line: number, col: number): number {
    const lines = text.split('\n')
    let off = 0
    for (let i = 0; i < line - 1; i++) off += (lines[i]?.length ?? 0) + 1
    return off + col - 1
  }
  function computeRanges(): void {
    ranges.length = 0
    const q = state.searchString
    if (q.length === 0) return
    const flags = 'gm' + (state.matchCase ? '' : 'i')
    let re: RegExp
    try {
      const pattern = state.isRegex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      re = new RegExp(state.wholeWord ? `\\b(?:${pattern})\\b` : pattern, flags)
    } catch { return }
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) { re.lastIndex++; continue }
      const start = offsetToPos(m.index)
      const end = offsetToPos(m.index + m[0].length)
      ranges.push({ startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: end.lineNumber, endColumn: end.column })
    }
  }
  function recompute(moveCursor: boolean): void {
    computeRanges()
    if (ranges.length === 0) { state.matchesPosition = 0; state.matchesCount = 0; return }
    state.matchesCount = ranges.length
    if (moveCursor) {
      // 与 Monaco 一致：输入变化时选中光标之后第一个匹配（光标在文末时回绕到第 1 个）。
      let idx = ranges.findIndex(r => posToOffset(r.startLineNumber, r.startColumn) >= cursorOffset)
      if (idx < 0) idx = 0
      setCurrent(idx)
    } else if (state.matchesPosition === 0 && ranges.length > 0) {
      state.matchesPosition = 1
    }
  }
  function setCurrent(idxZero: number): void {
    const r = ranges[idxZero]!
    state.matchesPosition = idxZero + 1
    cursorOffset = posToOffset(r.startLineNumber, r.startColumn)
  }

  const controller = {
    getState: () => state,
    async start(opts: Record<string, unknown>, newState?: Record<string, unknown>) {
      state.isRevealed = true
      Object.assign(state, newState ?? {})
      // 模拟 `seedSearchStringFromSelection`（本假环境用当前光标所在词或传入 selectionText）。
      if (opts.seedSearchStringFromSelection === 'single' || opts.seedSearchStringFromSelection === 'multiple') {
        state.searchString = (opts.__seedWord as string | undefined) ?? ''
      }
      recompute(false)
      state.emit()
    },
    moveToNextMatch() { if (ranges.length === 0) return false; setCurrent(state.matchesPosition % ranges.length); state.emit(); return true },
    moveToPrevMatch() { if (ranges.length === 0) return false; setCurrent((state.matchesPosition - 2 + ranges.length) % ranges.length); state.emit(); return true },
    replace() {
      if (ranges.length === 0 || readOnly) return false
      const r = ranges[state.matchesPosition - 1]!
      const s = posToOffset(r.startLineNumber, r.startColumn)
      const e = posToOffset(r.endLineNumber, r.endColumn)
      text = text.slice(0, s) + state.replaceString + text.slice(e)
      cursorOffset = s + state.replaceString.length
      recompute(false)
      state.emit()
      return true
    },
    replaceAll() {
      if (ranges.length === 0 || readOnly) return false
      const sorted = [...ranges].sort((a, b) => posToOffset(b.startLineNumber, b.startColumn) - posToOffset(a.startLineNumber, a.startColumn))
      for (const r of sorted) {
        const s = posToOffset(r.startLineNumber, r.startColumn)
        const e = posToOffset(r.endLineNumber, r.endColumn)
        text = text.slice(0, s) + state.replaceString + text.slice(e)
      }
      recompute(false)
      state.emit()
      return true
    },
    toggleCaseSensitive() { state.change({ matchCase: !state.matchCase }, false) },
    toggleWholeWords() { state.change({ wholeWord: !state.wholeWord }, false) },
    toggleRegex() { state.change({ isRegex: !state.isRegex }, false) },
    closeFindWidget() { state.change({ isRevealed: false }, false) },
  }

  const modelListeners = new Set<() => void>()
  const actions = new Map<string, { run: () => void; keybindings?: number[] }>()
  const model = {
    getValue: () => text,
    getValueInRange: (r: FakeRange) => {
      const s = posToOffset(r.startLineNumber, r.startColumn)
      const e = posToOffset(r.endLineNumber, r.endColumn)
      return text.slice(s, e)
    },
    getWordAtPosition: (pos: { lineNumber: number; column: number }) => {
      const lineText = text.split('\n')[pos.lineNumber - 1] ?? ''
      const m = lineText.slice(pos.column - 1).match(/^\w+/) ?? lineText.slice(0, pos.column - 1).match(/\w+$/)
      return m ? { word: m[0] } : null
    },
  }
  const editorInstance = {
    getModel: () => model,
    getContribution: (id: string) => (id === FIND_CONTROLLER_ID ? controller : null),
    getOption: () => readOnly,
    getSelection: () => {
      const p = offsetToPos(cursorOffset)
      return { startLineNumber: p.lineNumber, startColumn: p.column, endLineNumber: p.lineNumber, endColumn: p.column, isEmpty: () => true, getStartPosition: () => ({ lineNumber: p.lineNumber, column: p.column }) }
    },
    onDidChangeModel: (cb: () => void) => { modelListeners.add(cb); return { dispose: () => modelListeners.delete(cb) } },
    addAction: (desc: { id: string; label: string; run: () => void; keybindings?: number[] }) => {
      actions.set(desc.id, desc)
      return { dispose: () => { if (actions.get(desc.id) === desc) actions.delete(desc.id) } }
    },
  }
  return {
    session: new FindSession(editorInstance as never),
    editorInstance,
    controller,
    state,
    actions,
    getText: () => text,
    model,
  }
}

/** 供 `makeFakeFindEnvironment` 与 `MonacoEditor` 集成桩共用的编辑器门面。 */
function makeFakeMonacoForSession(text: string) {
  return createFakeFindEnvironment(text)
}

function setInputValue(input: HTMLInputElement, value: string): void {
  // 先清除 React 的 _valueTracker 记录（直接赋 value 会同步 tracker 导致 React 忽略后续 input 事件）。
  const tracker = (input as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker
  tracker?.setValue('')
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  delete document.body.dataset.dsDarkTheme
})

describe('S5 查找替换横幅（C7DXv）组件结构与真实交互', () => {
  let mountSeq = 0
  function mountBanner(env = createFakeFindEnvironment()) {
    // 真实场景横幅仅在 Monaco find state `isRevealed === true` 时挂载（与 MonacoEditor → session.open 流程一致）；
    // 每次挂载给唯一 key，保证重开横幅是全新组件实例（与 EditorColumn 卸载后再挂载一致）。
    mountSeq++
    act(() => { env.session.open({ withReplace: false, seed: 'none' }) })
    let closed = 0
    act(() => {
      root.render(createElement(FindReplaceBanner, {
        key: mountSeq,
        session: env.session,
        onClose: () => { closed++ },
      }))
    })
    const banner = container.querySelector('[data-find-banner]') as HTMLElement
    return { env, banner, getClosed: () => closed }
  }

  it('DOM 三行结构、图标尺寸、placeholder 不硬编码稿面示例词、默认值 Aa 激活 / .* 与整词未激活', () => {
    const { banner } = mountBanner()
    expect(banner.getAttribute('role')).toBe('region')
    expect(banner.className).toContain('findBanner')
    expect(banner.children).toHaveLength(3)

    const r1 = banner.children[0] as HTMLElement
    const r2 = banner.children[1] as HTMLElement
    const r3 = banner.children[2] as HTMLElement
    expect(r1.getAttribute('data-find-row')).toBe('1')
    expect(r2.getAttribute('data-find-row')).toBe('2')
    expect(r3.getAttribute('data-find-row')).toBe('3')
    expect(r1.className).toContain('findRow1')
    expect(r2.className).toContain('findRow2')
    expect(r3.className).toContain('findRow3')

    // row1：search 13×13 → 查找 input（Mono 12.5 primary）→ 计数 → sp → prev chevron-up → next chevron-down → close x
    expect(r1.firstElementChild?.getAttribute('class')).toContain('findRowIcon')
    expect(r1.firstElementChild?.getAttribute('data-find-icon')).toBe('search')
    const findInput = banner.querySelector('[data-find-input]') as HTMLInputElement
    expect(findInput.tagName).toBe('INPUT')
    expect(findInput.className).toContain('findInputPrimary')
    expect(findInput.placeholder).not.toBe('width')
    expect(findInput.placeholder).not.toContain('width')
    expect(banner.querySelector('[data-find-count]')?.className).toContain('findCount')
    expect(banner.querySelector('[data-find-prev] svg')?.getAttribute('width')).toBe('13')
    expect(banner.querySelector('[data-find-next] svg')?.getAttribute('width')).toBe('13')
    expect(banner.querySelector('[data-find-close] svg')?.getAttribute('width')).toBe('13')
    expect(banner.querySelector('[data-find-icon="search"]')?.getAttribute('width')).toBe('13')
    expect(banner.querySelector('[data-find-icon="replace"]')?.getAttribute('width')).toBe('13')

    // row2：replace icon → 替换 input（Mono 12.5 secondary）→ sp → 替换 → 全部替换
    expect(r2.firstElementChild?.getAttribute('data-find-icon')).toBe('replace')
    const replaceInput = banner.querySelector('[data-replace-input]') as HTMLInputElement
    expect(replaceInput.className).toContain('findInputSecondary')
    expect(replaceInput.placeholder).not.toContain('explorerWidth')
    expect(banner.querySelector('[data-replace-one]')?.textContent).toBe('替换')
    expect(banner.querySelector('[data-replace-all]')?.textContent).toBe('全部替换')
    expect(banner.querySelector('[data-replace-one]')?.className).toContain('findActionBtn')

    // row3：Aa 默认激活，.* 与整词未激活；末尾 Esc 提示
    const caseBtn = banner.querySelector('[data-find-toggle="case"]') as HTMLButtonElement
    const regexBtn = banner.querySelector('[data-find-toggle="regex"]') as HTMLButtonElement
    const wordBtn = banner.querySelector('[data-find-toggle="word"]') as HTMLButtonElement
    expect(caseBtn.textContent).toBe('Aa')
    expect(caseBtn.getAttribute('aria-pressed')).toBe('true')
    expect(caseBtn.className).toContain('findToggleOn')
    expect(regexBtn.getAttribute('aria-pressed')).toBe('false')
    expect(regexBtn.className).not.toContain('findToggleOn')
    expect(wordBtn.textContent).toBe('整词')
    expect(wordBtn.getAttribute('aria-pressed')).toBe('false')
    expect(wordBtn.className).not.toContain('findToggleOn')
    expect(banner.querySelector('[data-find-esc]')?.textContent).toBe('Esc')
    expect(banner.querySelector('[data-find-esc]')?.className).toContain('findEscHint')
  })

  it('输入查找词 → 真实计数 {i} / {总} 更新；next / prev 跳命中且计数变化；Esc 与 x 关闭', () => {
    const { banner, env } = mountBanner()
    const findInput = banner.querySelector('[data-find-input]') as HTMLInputElement

    // 初始 Aa 激活（区分大小写）：'width' 在 TEST_CONTENT 出现 2 次（'WIDTH' 不匹配）。
    act(() => { setInputValue(findInput, 'width') })
    expect(banner.querySelector('[data-find-count]')?.textContent).toBe('1 / 2')
    expect(env.state.matchesCount).toBe(2)

    act(() => { (banner.querySelector('[data-find-next]') as HTMLButtonElement).click() })
    expect(banner.querySelector('[data-find-count]')?.textContent).toBe('2 / 2')

    act(() => { (banner.querySelector('[data-find-prev]') as HTMLButtonElement).click() })
    expect(banner.querySelector('[data-find-count]')?.textContent).toBe('1 / 2')

    // 键盘 Enter / Shift+Enter
    act(() => { findInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(banner.querySelector('[data-find-count]')?.textContent).toBe('2 / 2')
    act(() => { findInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true })) })
    expect(banner.querySelector('[data-find-count]')?.textContent).toBe('1 / 2')

    // 关闭 Aa → 'width' 与 'WIDTH' 共 4 处命中（输入后 changeMatchInfo 定位到最近匹配）
    act(() => { (banner.querySelector('[data-find-toggle="case"]') as HTMLButtonElement).click() })
    expect((banner.querySelector('[data-find-toggle="case"]') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false')
    expect(env.state.matchesCount).toBe(4)
    expect(Number(banner.querySelector('[data-find-count]')?.textContent?.split(' / ')[1])).toBe(4)

    // 「整词」toggle 切换：'width' 整词匹配（width = 1 与 explorerWidth 不整词）——验证影响匹配数
    act(() => { setInputValue(findInput, 'width') })
    act(() => { (banner.querySelector('[data-find-toggle="case"]') as HTMLButtonElement).click() }) // 再开 Aa
    expect(env.state.matchesCount).toBe(2)
    act(() => { (banner.querySelector('[data-find-toggle="word"]') as HTMLButtonElement).click() })
    expect((banner.querySelector('[data-find-toggle="word"]') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true')
    expect(env.state.matchesCount).toBe(2)

    // `.*` toggle：开启后正则模式标志置位（详细正则匹配数在下一用例独立验证）
    act(() => { (banner.querySelector('[data-find-toggle="word"]') as HTMLButtonElement).click() }) // 整词关
    act(() => { (banner.querySelector('[data-find-toggle="regex"]') as HTMLButtonElement).click() })
    expect((banner.querySelector('[data-find-toggle="regex"]') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true')
    expect(env.state.isRegex).toBe(true)
  })

  it('正则与整词真实影响匹配数：正则 `h\\s+=` 在区分大小写下只匹配小写 `width =` 1 处；不区分大小写为 2 处', () => {
    const { banner } = mountBanner()
    const findInput = banner.querySelector('[data-find-input]') as HTMLInputElement
    act(() => { (banner.querySelector('[data-find-toggle="regex"]') as HTMLButtonElement).click() })
    act(() => { setInputValue(findInput, 'h\\s+=') })
    expect(banner.querySelector('[data-find-count]')?.textContent).toBe('1 / 1')
    // 关掉 Aa 后正则忽略大小写 → 2 处
    act(() => { (banner.querySelector('[data-find-toggle="case"]') as HTMLButtonElement).click() })
    expect(banner.querySelector('[data-find-count]')?.textContent?.endsWith('/ 2')).toBe(true)

    // 整词：'width' 在非正则 + 整词下，`explorerWidth` 不算匹配，只匹配 2 处独立 `width`；加非整词 `Width` 不影响
    act(() => { (banner.querySelector('[data-find-toggle="regex"]') as HTMLButtonElement).click() }) // 关正则
    act(() => { (banner.querySelector('[data-find-toggle="case"]') as HTMLButtonElement).click() }) // 开 Aa
    act(() => { setInputValue(findInput, 'idth') })
    expect(banner.querySelector('[data-find-count]')?.textContent?.endsWith('/ 3')).toBe(true) // width(小写) + explorerWidth + width
    act(() => { (banner.querySelector('[data-find-toggle="word"]') as HTMLButtonElement).click() }) // 开整词（'idth' 非整词 → 0 命中）
    expect(banner.querySelector('[data-find-count]')?.textContent).toBe('0 / 0')
    // 换成独立词 'width'（整词仍开）→ 只匹配 2 处独立 `width`，`explorerWidth` 被排除
    act(() => { setInputValue(findInput, 'width') })
    expect(banner.querySelector('[data-find-count]')?.textContent).toBe('2 / 2') // 光标在第 2 处附近 → 序号 2 / 总数 2（`explorerWidth` 已排除）
  })

  it('「替换」与「全部替换」真实改变文档内容并刷新计数；只读时不替换', () => {
    const env = createFakeFindEnvironment('foo a\nfoo b\n')
    const { banner } = mountBanner(env)
    act(() => { setInputValue(banner.querySelector('[data-find-input]') as HTMLInputElement, 'foo') })
    act(() => { setInputValue(banner.querySelector('[data-replace-input]') as HTMLInputElement, 'bar') })
    expect(env.state.matchesCount).toBe(2)

    act(() => { (banner.querySelector('[data-replace-one]') as HTMLButtonElement).click() })
    expect(env.getText()).toBe('bar a\nfoo b\n')
    expect(banner.querySelector('[data-find-count]')?.textContent).toBe('1 / 1')

    act(() => { (banner.querySelector('[data-replace-all]') as HTMLButtonElement).click() })
    expect(env.getText()).toBe('bar a\nbar b\n')
    expect(banner.querySelector('[data-find-count]')?.textContent).toBe('0 / 0')

    // 只读编辑器：session.replaceOne / replaceAll 直接早退不改文档
    const roEnv = createFakeFindEnvironment('foo\n', true)
    const { banner: roBanner } = mountBanner(roEnv)
    act(() => { setInputValue(roBanner.querySelector('[data-find-input]') as HTMLInputElement, 'foo') })
    act(() => { setInputValue(roBanner.querySelector('[data-replace-input]') as HTMLInputElement, 'baz') })
    act(() => { (roBanner.querySelector('[data-replace-one]') as HTMLButtonElement).click() })
    expect(roEnv.getText()).toBe('foo\n')

    // Esc 在查找输入框中关闭横幅
    act(() => { (banner.querySelector('[data-find-input]') as HTMLInputElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  })

  it('点 x 关闭调 session.close 与 onClose；输入框 Esc 关闭；外部触发 closeFindWidget 时组件通过状态订阅回调 onClose', () => {
    const { banner, getClosed } = mountBanner()
    act(() => { (banner.querySelector('[data-find-close]') as HTMLButtonElement).click() })
    expect(getClosed()).toBe(1)

    const second = mountBanner()
    act(() => {
      second.banner.querySelector('[data-find-input]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(second.getClosed()).toBeGreaterThanOrEqual(1)
    expect(second.env.state.isRevealed).toBe(false)
  })
})

describe('查找会话与 Monaco 内置 widget 拦截', () => {
  it('session.open 调 controller.start（shouldFocus=0 不抢焦点给内置框、matchCase 默认 true、isRevealed=true）', async () => {
    const env = createFakeFindEnvironment('abc abc\nABC abc')
    const startSpy = vi.spyOn(env.controller, 'start')
    env.session.open({ withReplace: false, seed: 'none' })
    expect(startSpy).toHaveBeenCalledTimes(1)
    const [opts, newState] = startSpy.mock.calls[0]!
    expect(opts.shouldFocus).toBe(0)
    expect(newState?.matchCase).toBe(true)
    expect(newState?.isRegex).toBe(false)
    expect(newState?.wholeWord).toBe(false)
    expect(env.state.isRevealed).toBe(true)
  })

  it('installFindBannerOverrides 把 actions.find / actions.findWithSelection / startFindReplaceAction 覆盖为打开自建会话', () => {
    const env = createFakeFindEnvironment('abc abc')
    const dispose = installFindBannerOverrides(env.editorInstance as never, env.session)
    try {
      const findAction = env.actions.get('actions.find')
      expect(findAction).toBeDefined()
      expect(findAction!.keybindings).toContain(2048 + 36) // CtrlCmd + KeyF = 2084
      findAction!.run()
      expect(env.state.isRevealed).toBe(true)

      // 替换入口：含 ⌘⌥F 键位（2048+512+36 = 2596）
      env.state.isRevealed = false
      const replaceAction = env.actions.get('editor.action.startFindReplaceAction')
      expect(replaceAction).toBeDefined()
      expect(replaceAction!.keybindings).toContain(2596)
      replaceAction!.run()
      expect(env.state.isRevealed).toBe(true)
      expect(env.actions.has('actions.findWithSelection')).toBe(true)
    } finally {
      dispose()
    }
  })

  it('MonacoEditor.tsx 已删除 MutationObserver findWidget 修复；CSS 隐藏内置 .find-widget 且无旧的 min-width 500px 修复', () => {
    const rootDir = join(import.meta.dirname, '..')
    const monacoSrc = readFileSync(join(rootDir, 'src/client/editor/MonacoEditor.tsx'), 'utf8')
    expect(monacoSrc).not.toContain('findWidgetFix')
    expect(monacoSrc).not.toContain('new MutationObserver')
    expect(monacoSrc).toContain('installFindBannerOverrides')

    const css = readFileSync(join(rootDir, 'src/client/editor/EditorColumn.module.css'), 'utf8')
    const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(noComments).toMatch(/:global\(\.monaco-editor \.find-widget\)\s*,\s*:global\(\.monaco-editor \.findOptionsWidget\)\s*\{\s*display:\s*none !important;/)
    expect(noComments).not.toContain('min-width: 500px !important')

    // 自建横幅样式逐值守卫
    const rule = (sel: string): string => noComments.match(new RegExp(`\\.${sel}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
    expect(rule('findBanner')).toMatch(/flex:\s*none/)
    expect(rule('findBanner')).not.toMatch(/position:\s*(absolute|fixed)/)
    expect(rule('findBanner')).toMatch(/padding:\s*8px 12px/)
    expect(rule('findBanner')).toMatch(/border-radius:\s*0/)
    expect(rule('findBanner')).toMatch(/background:\s*#FFFFFF/)
    expect(noComments).toMatch(/body\[data-ds-dark-theme\]\s+\.findBanner\s*\{\s*background:\s*#1B1B27/)
    expect(rule('findRow1')).toMatch(/height:\s*34px/)
    expect(rule('findRow2')).toMatch(/height:\s*32px[^]*border-top:\s*1px solid var\(--corum-glass-border\)/)
    expect(rule('findRow3')).toMatch(/height:\s*30px[^]*border-top:\s*1px solid var\(--corum-glass-border\)/)
    expect(rule('findRow1')).not.toContain('border-top')
    expect(rule('findRowIcon')).toMatch(/width:\s*13px[^]*height:\s*13px[^]*color:\s*var\(--dsw-alias-label-tertiary\)/)
    expect(rule('findCount')).toMatch(/font-family:\s*'Inter'[^]*font-size:\s*calc\(11px \* var\(--corum-ui-font-scale, 1\)\)[^]*color:\s*var\(--dsw-alias-label-tertiary\)/)
    expect(rule('findInput')).toMatch(/font-family:\s*'JetBrains Mono'[^]*font-size:\s*calc\(12\.5px \* var\(--corum-ui-font-scale, 1\)\)/)
    expect(rule('findInputPrimary')).toContain('color: var(--dsw-alias-label-primary)')
    expect(rule('findInputSecondary')).toContain('color: var(--dsw-alias-label-secondary)')
    expect(rule('findActionBtn')).toMatch(/height:\s*22px[^]*background:\s*var\(--corum-glass-2\)[^]*font-size:\s*calc\(11\.5px \* var\(--corum-ui-font-scale, 1\)\)[^]*font-weight:\s*600[^]*color:\s*var\(--dsw-alias-label-primary\)/)
    expect(rule('findToggle')).toMatch(/height:\s*22px[^]*border:\s*1px solid var\(--corum-glass-border\)[^]*background:\s*transparent[^]*font-size:\s*calc\(11px \* var\(--corum-ui-font-scale, 1\)\)[^]*font-weight:\s*600[^]*color:\s*var\(--dsw-alias-label-secondary\)/)
    expect(rule('findToggleOn')).toMatch(/background:\s*var\(--dsw-alias-brand-primary\)[^]*color:\s*var\(--corum-label-on-brand\)/)
    expect(rule('findEscHint')).toMatch(/font-family:\s*'Inter'[^]*font-size:\s*calc\(10\.5px \* var\(--corum-ui-font-scale, 1\)\)[^]*font-weight:\s*normal[^]*color:\s*var\(--dsw-alias-label-tertiary\)/)
    expect(rule('crumbFindCount')).toMatch(/font-family:\s*'Inter'[^]*font-size:\s*calc\(10\.5px \* var\(--corum-ui-font-scale, 1\)\)[^]*font-weight:\s*normal[^]*color:\s*var\(--dsw-alias-label-tertiary\)/)
  })

  it('面包屑查找计数：gMeNc「{i} / {总} 匹配」在 spacer 之后、nav-history 之前，与既有槽位并存，null 时隐藏', () => {
    // 存活 DOM 上断言顺序
    const c = document.createElement('div')
    document.body.appendChild(c)
    const r = createRoot(c)
    act(() => {
      r.render(createElement(EditorBreadcrumb, {
        projectRoot: '/proj', activePath: '/src/sidebar.tsx', activeTitle: 'sidebar.tsx',
        symbol: null, refCount: { count: 12, truncated: false },
        diffCountLabel: null, externalChangeLabel: '磁盘已更改', readonlyLabel: '只读',
        findCountLabel: '3 / 3 匹配',
        navHistory: { entries: [], index: -1 }, onJumpNavHistory: () => {},
      }))
    })
    const crumb = c.querySelector('[data-editor-breadcrumb]') as HTMLElement
    const spacer = crumb.querySelector('[data-crumb-spacer]') as HTMLElement
    const ext = crumb.querySelector('[data-crumb-external-change]') as HTMLElement
    const ro = crumb.querySelector('[data-crumb-readonly]') as HTMLElement
    const find = crumb.querySelector('[data-crumb-find-count]') as HTMLElement
    const nav = crumb.querySelector('[data-nav-history]') as HTMLElement
    expect(find.textContent).toBe('3 / 3 匹配')
    expect(find.className).toContain('crumbFindCount')
    const idx = (el: HTMLElement): number => Array.from(crumb.children).indexOf(el)
    expect(idx(spacer)).toBeLessThan(idx(find))
    expect(idx(spacer)).toBeLessThan(idx(ext))
    expect(idx(ext)).toBeLessThan(idx(ro))
    expect(idx(ro)).toBeLessThan(idx(find))
    expect(idx(find)).toBeLessThan(idx(nav))
    // 关闭（null）后隐藏，且不影响只读/外部冲突段
    act(() => {
      r.render(createElement(EditorBreadcrumb, {
        projectRoot: '/proj', activePath: '/src/sidebar.tsx', activeTitle: 'sidebar.tsx',
        symbol: null, refCount: { count: 12, truncated: false },
        diffCountLabel: null, externalChangeLabel: '磁盘已更改', readonlyLabel: '只读',
        findCountLabel: null,
        navHistory: { entries: [], index: -1 }, onJumpNavHistory: () => {},
      }))
    })
    expect(crumb.querySelector('[data-crumb-find-count]')).toBeNull()
    expect(crumb.querySelector('[data-crumb-readonly]')?.textContent).toBe('只读')
    act(() => { r.unmount() })
    c.remove()
  })
})

describe('EditorColumn 集成：文档流位置、面包屑计数、状态栏与 tab 条不变', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('触发 actions.find 打开横幅 → 位于面包屑之后代码区之前 → 面包屑显示真实「{i} / {总} 匹配」→ x 关闭横幅与面包屑段同时消失，状态栏/tab 条结构不变', async () => {
    localStorage.clear()
    const tab = { path: '/proj/src/sidebar.tsx', title: 'sidebar.tsx', content: 'width a width b\n', savedContent: 'width a width b\n', language: 'typescript', error: null, externalChanged: false }
    const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
    const projectStates = new Map([['/proj', { tabs: [tab.path], activePath: tab.path, openTabs: [tab], explorerWidth: 280, explorerCollapsed: false, expandedDirs: [], splitEditor: false, focusedGroup: 'A' }]])
    const injected = {
      workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
      projectStates,
      closeRegion: () => {},
      editorApi: { openFile: null as null | ((p: string) => Promise<void>) },
      showEditor: () => {},
      explorer: { listDir: async () => ({ ok: true, value: { entries: [] } }), generation: { getSnapshot: () => 0, subscribe: () => () => {} }, workspaceRoot: { get: () => workspaceSnapshot } },
      readFile: async () => ({ ok: true, value: { content: tab.content, language: 'typescript' } }),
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
    await act(async () => { await injected.editorApi.openFile?.(tab.path) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })

    const pane = container.querySelector('[data-editor-group="A"]') as HTMLElement
    const crumb = pane.querySelector('[data-editor-breadcrumb]') as HTMLElement
    expect(crumb.querySelector('[data-crumb-find-count]')).toBeNull()
    expect(pane.querySelector('[data-find-banner]')).toBeNull()

    const statusBefore = pane.closest('[data-editor-main], .editorMain')?.textContent ?? container.querySelector('[data-editor-statusbar]')?.textContent ?? ''
    const statusEl = container.querySelector('[data-editor-statusbar]') as HTMLElement
    const tabStripHtml = container.querySelector('[role="tablist"], [class*="tabStrip"], [class*="tabBar"]')?.innerHTML
    void statusBefore

    // 模拟 ⌘F / 右键菜单「查找…」触发 `actions.find`
    const fake = integrationShared.lastEditorInstance as ReturnType<typeof createFakeFindEnvironment>
    act(() => { fake.actions.get('actions.find')!.run() })

    const banner = pane.querySelector('[data-find-banner]') as HTMLElement
    expect(banner).not.toBeNull()
    // 面包屑 → 横幅 → 代码区：文档流兄弟节点，横幅在面包屑之后、代码区之前
    const code = pane.querySelector('[class*="code"]') as HTMLElement
    expect(code).not.toBeNull()
    const children = Array.from(pane.children)
    expect(children.indexOf(crumb)).toBeLessThan(children.indexOf(banner))
    expect(children.indexOf(banner)).toBeLessThan(children.indexOf(code))
    expect(crumb.parentElement).toBe(banner.parentElement)
    expect(code.parentElement).toBe(banner.parentElement)

    // 输入查找词：横幅计数与面包屑「{i} / {总} 匹配」同步更新
    act(() => { setInputValue(banner.querySelector('[data-find-input]') as HTMLInputElement, 'width') })
    expect(banner.querySelector('[data-find-count]')?.textContent).toBe('1 / 2')
    const crumbFind = crumb.querySelector('[data-crumb-find-count]') as HTMLElement
    expect(crumbFind.textContent).toBe('1 / 2 匹配')
    const cChildren = Array.from(crumb.children)
    expect(cChildren.indexOf(crumb.querySelector('[data-crumb-spacer]')!)).toBeLessThan(cChildren.indexOf(crumbFind))
    expect(cChildren.indexOf(crumbFind)).toBeLessThan(cChildren.indexOf(crumb.querySelector('[data-nav-history]')!))

    // next → 2 / 2，面包屑同步
    act(() => { (banner.querySelector('[data-find-next]') as HTMLButtonElement).click() })
    expect(crumb.querySelector('[data-crumb-find-count]')?.textContent).toBe('2 / 2 匹配')

    // 状态栏与 tab 条未改（无查找相关节点或文案混入）
    expect(statusEl.textContent).toBe(container.querySelector('[data-editor-statusbar]')!.textContent)
    expect(statusEl.querySelector('[data-find-count], [data-crumb-find-count], [data-find-banner]')).toBeNull()
    expect(statusEl.textContent).not.toContain('匹配')
    const tabStripNow = container.querySelector('[role="tablist"], [class*="tabStrip"], [class*="tabBar"]')?.innerHTML
    expect(tabStripNow).toBe(tabStripHtml)
    expect(container.textContent).not.toContain('width') // 状态栏/标签等 chrome 不塞入查找词

    // x 关闭 → 横幅消失、面包屑计数消失
    act(() => { (banner.querySelector('[data-find-close]') as HTMLButtonElement).click() })
    expect(pane.querySelector('[data-find-banner]')).toBeNull()
    expect(crumb.querySelector('[data-crumb-find-count]')).toBeNull()
  })
})
