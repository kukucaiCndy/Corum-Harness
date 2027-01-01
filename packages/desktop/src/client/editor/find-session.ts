/**
 * 自建「查找替换」横幅的 Monaco 会话桥（`编辑器.pen` S5 `C7DXv`）。
 *
 * 接法（全部按本仓 monaco-editor@0.56.0 源码核实）：
 * - 控制器：通过 `editor.getContribution('editor.contrib.findController')` 取 `FindController`
 *   （继承 `CommonFindController`，见 `findController.js:68, 72-74, 862` 注册），
 *   复用其公开方法：`start(opts, newState)`（`:284`）/ `getState()`（`:163`）/
 *   `moveToNextMatch()`（`:287`）/ `moveToPrevMatch()`（`:294`）/ `replace()`（`:308`）/
 *   `replaceAll()`（`:315`）/ `toggleCaseSensitive()`（`:173`）/ `toggleWholeWords()`（`:179`）/
 *   `toggleRegex()`（`:185`）/ `closeFindWidget()`（`:166`）。
 * - 状态：`getState()` 返回 `FindReplaceState`（`findState.js:19`），字段 `searchString` /
 *   `replaceString` / `matchCase` / `isRegex` / `wholeWord` / `matchesPosition`（1 起，0=未落在匹配）/
 *   `matchesCount`（`matchesPosition` / `matchesCount` 由 `findModel.js:189` 的 `changeMatchInfo` 写入并触发
 *   `onFindReplaceStateChange` 事件，`findState.js:60-107`）。
 *   写查询词用 `state.change({ searchString }, true)`（与内置输入框 `findWidget.js:818` 完全一致），
 *   **不用** `controller.setSearchString`（`:219-224` 在正则模式下会 escape 用户输入的正则元字符）。
 *
 * 为什么内置悬浮 `.find-widget` 不会弹出（也不遮挡代码）：
 * - Monaco 的 `CommonFindController._onStateChanged`（`findController.js:125-132`）在 `isRevealed` 变 false 时会
 *   `disposeModel()`（销毁查找模型），且替换命令 `editor.action.replaceOne` / `replaceAll` 的 precondition
 *   是 `CONTEXT_FIND_WIDGET_VISIBLE`（`:947, :967`）。因此横幅打开期间**保留 `isRevealed: true`**，让 Monaco
 *   正常维护 `FindModelBoundToEditorModel`、命中装饰、计数与 `findWidgetVisible` context key。
 * - 控制器 `start` 传 `shouldFocus: 0`（`FindStartFocusAction.NoFocusChange`，`:105`）⇒ 内置 `_start`（`:391-397`）
 *   不会把焦点抢进内置输入框；`MonacoEditor` 创建时 `find.addExtraSpaceOnTop` 已为 `false`（原 `MonacoEditor.tsx:295`）
 *   ⇒ `_showViewZone` 早退（`findWidget.js:514-516`），Monaco 内部不插入占位 viewZone、不撑顶。
 * - 内置 `.find-widget` 与 `.findOptionsWidget` 由 CSS `display: none !important` 纯视觉隐藏
 *   （`EditorColumn.module.css`），不占布局、不悬浮、不可见；代码下推只来自外层文档流内的自建横幅。
 *
 * 入口接管（覆盖成打开自建横幅）：
 * - 用官方公开 API `editor.addAction({ id, keybindings, keybindingContext, run })`
 *   （`standaloneCodeEditor.js:98-145`）：既把 `this._actions.set(id, internalAction)` 覆盖为自建回调
 *   （`editor.trigger` 首查 `this.getAction(handlerId)`，`codeEditorWidget.js:816-820`；右键菜单 `trigger` 即走此路），
 *   又注册 `weight1 = 1000` 的动态键绑（高于内置 EditorContrib 的 `weight: 100`，`findController.js:440, 817`），
 *   拦截键盘 ⌘F / Ctrl+F、⌘⌥F / Ctrl+Alt+F、Ctrl+H 而不弹内置 widget。
 * - 关闭：稿面 row3 的 Esc —— 输入框内 `Escape` 调 `session.close()`（`controller.closeFindWidget()`），
 *   编辑器焦点内 `Escape` 走 Monaco 原生 `closeFindWidget`（precondition `findWidgetVisible` 此时为 true），
 *   两条路径都把 `isRevealed` 置 false，经 `onFindReplaceStateChange` 同步关闭自建横幅并隐藏面包屑计数。
 */

import type { editor as MonacoEditorApi } from 'monaco-editor'

/** `editor.contrib.findController` contribution id（`findController.js:68`）。 */
export const FIND_CONTROLLER_ID = 'editor.contrib.findController'

/** 0.56 真实 command id（`findModel.js:48-67` `FIND_IDS`；均已在本仓源码逐条 grep 确认）。 */
export const FIND_ACTION_IDS = {
  find: 'actions.find',
  findWithSelection: 'actions.findWithSelection',
  replace: 'editor.action.startFindReplaceAction',
} as const

// `KeyMod` / `KeyCode` 数值（`findController.js:439, 815-816`）：CtrlCmd=2048，Alt=512，KeyF=36，KeyH=38。
const KEY_MOD_CTRL_CMD = 2048
const KEY_MOD_ALT = 512
const KEY_CODE_KEY_F = 36
const KEY_CODE_KEY_H = 38
/** Monaco 内置 `readOnly` option 序号（`findController.js:827`）。 */
const EDITOR_OPTION_READ_ONLY = 104

/** Monaco `FindReplaceState` 的最小结构面。 */
interface FindReplaceStateLike {
  searchString: string
  replaceString: string
  matchCase: boolean
  isRegex: boolean
  wholeWord: boolean
  matchesPosition: number
  matchesCount: number
  isRevealed: boolean
  onFindReplaceStateChange: (cb: () => void) => { dispose(): void }
  change: (newState: Record<string, unknown>, moveCursor: boolean, updateHistory?: boolean) => void
}

/** Monaco `CommonFindController` 的最小结构面（方法名均见 `findController.js`）。 */
interface CommonFindControllerLike {
  getState(): FindReplaceStateLike
  start(opts: Record<string, unknown>, newState?: Record<string, unknown>): Promise<void>
  moveToNextMatch(): boolean
  moveToPrevMatch(): boolean
  replace(): boolean
  replaceAll(): boolean
  toggleCaseSensitive(): void
  toggleWholeWords(): void
  toggleRegex(): void
  closeFindWidget(): void
}

/** 横幅对外快照（React 渲染与面包屑「{i} / {总} 匹配」共用同一份真值）。 */
export interface FindBannerSnapshot {
  readonly open: boolean
  readonly searchString: string
  readonly replaceString: string
  readonly matchCase: boolean
  readonly isRegex: boolean
  readonly wholeWord: boolean
  /** 当前命中序号（1 起；未命中/未定位到匹配且总数>0 时取 `matchesPosition`，0 表示尚未定位）。 */
  readonly currentMatch: number
  readonly totalMatches: number
}

export interface OpenFindBannerOptions {
  /** true 打开后聚焦替换输入框（⌘⌥F / 替换…），false 聚焦查找输入框（⌘F / 查找…）。 */
  readonly withReplace: boolean
  /** 查找词种子：`'seed'` 取选区/光标词（⌘F）、`'selection'` 强制取选区（查找选中）、`'none'` 保持现有词。 */
  readonly seed: 'seed' | 'selection' | 'none'
}

type FocusTarget = 'find' | 'replace'

/** 一个 Monaco 实例对应一个查找会话（单栏 / 分栏各自独立，互不抢焦点）。 */
export class FindSession {
  private readonly editor: MonacoEditorApi.IStandaloneCodeEditor
  private readonly controller: CommonFindControllerLike | null
  private readonly focusListeners = new Set<(target: FocusTarget) => void>()
  private pendingFocus: FocusTarget | null = null

  constructor(editor: MonacoEditorApi.IStandaloneCodeEditor) {
    this.editor = editor
    const contribution = typeof editor.getContribution === 'function' ? editor.getContribution(FIND_CONTROLLER_ID) : null
    const candidate = contribution as unknown as Partial<CommonFindControllerLike> | null
    this.controller = candidate !== null && typeof candidate === 'object' && typeof candidate.getState === 'function' && typeof candidate.start === 'function'
      ? candidate as CommonFindControllerLike
      : null
  }

  isSupported(): boolean {
    return this.controller !== null
  }

  getSnapshot(): FindBannerSnapshot {
    const state = this.controller?.getState()
    if (state === undefined || this.controller === null) {
      return { open: false, searchString: '', replaceString: '', matchCase: true, isRegex: false, wholeWord: false, currentMatch: 0, totalMatches: 0 }
    }
    const totalMatches = state.matchesCount
    return {
      open: state.isRevealed,
      searchString: state.searchString,
      replaceString: state.replaceString,
      matchCase: state.matchCase,
      isRegex: state.isRegex,
      wholeWord: state.wholeWord,
      currentMatch: totalMatches > 0 ? state.matchesPosition : 0,
      totalMatches,
    }
  }

  /** 订阅 find state（含计数 `changeMatchInfo`）与换模型事件；回调由调用方读取 `getSnapshot()`。 */
  subscribe(listener: () => void): () => void {
    if (this.controller === null) return () => {}
    const sub = this.controller.getState().onFindReplaceStateChange(listener)
    const modelSub = this.editor.onDidChangeModel(listener)
    return () => { sub.dispose(); modelSub.dispose() }
  }

  /** 请求横幅把焦点切到查找或替换输入框（由组件 `onRequestFocus` 接收并执行 DOM focus；挂载前的请求在订阅时立即补发）。 */
  onRequestFocus(listener: (target: FocusTarget) => void): () => void {
    this.focusListeners.add(listener)
    if (this.pendingFocus !== null) {
      const target = this.pendingFocus
      this.pendingFocus = null
      listener(target)
    }
    return () => { this.focusListeners.delete(listener) }
  }

  private emitFocus(target: FocusTarget): void {
    this.pendingFocus = target
    for (const listener of this.focusListeners) listener(target)
    if (this.focusListeners.size > 0) this.pendingFocus = null
  }

  /**
   * 打开（或聚焦已打开的）查找横幅：
   * - 首次打开（`isRevealed` 为 false）：调 `controller.start` 创建 `FindModelBoundToEditorModel`，
   *   `newState` 一次性写入稿面默认选项（Aa 激活 `matchCase: true`，`.*` 与「整词」关闭）及 `isReplaceRevealed`。
   * - 已打开时再按 ⌘F / ⌘⌥F：保留用户已调的 toggle 与查找词，只按需要补种子词并切焦点。
   */
  open(opts: OpenFindBannerOptions): void {
    if (this.controller === null || this.editor.getModel() === null) return
    const state = this.controller.getState()
    if (state.isRevealed) {
      if (opts.seed !== 'none') {
        const seeded = this.readSeed(opts.seed)
        if (seeded !== null) state.change({ searchString: seeded }, true)
      }
      state.change({ isReplaceRevealed: true }, false)
      this.emitFocus(opts.withReplace ? 'replace' : 'find')
      return
    }
    const focusTarget: FocusTarget = opts.withReplace ? 'replace' : 'find'
    void this.controller.start({
      forceRevealReplace: opts.withReplace,
      seedSearchStringFromSelection: opts.seed === 'selection' ? 'multiple' : opts.seed === 'seed' ? 'single' : 'none',
      // 与内置 ⌘F 一致：选区为空时回落到光标所在词（`getSelectionSearchString` 的 `false === nonEmpty` 分支，`findController.js:54`）。
      seedSearchStringFromNonEmptySelection: false,
      seedSearchStringFromGlobalClipboard: false,
      shouldFocus: 0, // FindStartFocusAction.NoFocusChange：不聚焦内置悬浮输入框
      shouldAnimate: false,
      updateSearchScope: false,
      loop: true,
    }, {
      matchCase: true,
      isRegex: false,
      wholeWord: false,
      isReplaceRevealed: true, // 稿面 `C7DXv` 三行恒展示（row2 为替换行），聚焦目标由 focusTarget 区分
    })
    this.emitFocus(focusTarget)
  }

  /** 读取选区文本；无选区时 `'seed'` 回落光标词，`'selection'` 也回落单行词（与 `getSelectionSearchString` 一致）。 */
  private readSeed(seed: 'seed' | 'selection'): string | null {
    const model = this.editor.getModel()
    const selection = this.editor.getSelection()
    if (model === null || selection === null) return null
    if (!selection.isEmpty() && selection.startLineNumber === selection.endLineNumber) {
      return model.getValueInRange(selection)
    }
    if (seed === 'selection') {
      if (!selection.isEmpty()) return model.getValueInRange(selection)
    }
    return model.getWordAtPosition?.(selection.getStartPosition())?.word ?? null
  }

  /** 关闭横幅：`controller.closeFindWidget()` 置 `isRevealed: false`（销毁 find model、清装饰并聚焦编辑器）。 */
  close(): void {
    if (this.controller === null) return
    this.controller.closeFindWidget()
  }

  setSearchString(value: string): void {
    this.controller?.getState().change({ searchString: value }, true)
  }

  setReplaceString(value: string): void {
    this.controller?.getState().change({ replaceString: value }, false)
  }

  toggleMatchCase(): void {
    if (this.controller === null || !this.controller.getState().isRevealed) return
    this.controller.toggleCaseSensitive()
  }

  toggleRegex(): void {
    if (this.controller === null || !this.controller.getState().isRevealed) return
    this.controller.toggleRegex()
  }

  toggleWholeWord(): void {
    if (this.controller === null || !this.controller.getState().isRevealed) return
    this.controller.toggleWholeWords()
  }

  moveNext(): void {
    this.controller?.moveToNextMatch()
  }

  movePrev(): void {
    this.controller?.moveToPrevMatch()
  }

  private isReadOnly(): boolean {
    return typeof this.editor.getOption === 'function' ? Boolean(this.editor.getOption(EDITOR_OPTION_READ_ONLY)) : false
  }

  replaceOne(): void {
    if (this.controller === null || this.isReadOnly()) return
    this.controller.replace()
  }

  replaceAll(): void {
    if (this.controller === null || this.isReadOnly()) return
    this.controller.replaceAll()
  }
}

/**
 * 把 Monaco 查找/替换的 3 个打开入口覆盖成打开自建横幅（`actions.find`、
 * `actions.findWithSelection`、`editor.action.startFindReplaceAction`）。
 * action id 保持不变 ⇒ 代码右键菜单 `editor-context-menu.tsx` 与全局快捷键兜底无需改 id/文案，
 * 但它们触发的 `run` 行为已替换为打开自建横幅。返回卸载函数。
 */
export function installFindBannerOverrides(
  editor: MonacoEditorApi.IStandaloneCodeEditor,
  session: FindSession,
): () => void {
  const disposables = [
    editor.addAction({
      id: FIND_ACTION_IDS.find,
      label: '查找',
      keybindings: [KEY_MOD_CTRL_CMD | KEY_CODE_KEY_F], // ⌘F / Ctrl+F
      keybindingContext: 'editorFocus',
      run: () => { session.open({ withReplace: false, seed: 'seed' }) },
    }),
    editor.addAction({
      id: FIND_ACTION_IDS.findWithSelection,
      label: '查找选中',
      run: () => { session.open({ withReplace: false, seed: 'selection' }) },
    }),
    editor.addAction({
      id: FIND_ACTION_IDS.replace,
      label: '替换',
      keybindings: [
        KEY_MOD_CTRL_CMD | KEY_MOD_ALT | KEY_CODE_KEY_F, // ⌘⌥F（mac）/ Ctrl+Alt+F
        KEY_MOD_CTRL_CMD | KEY_CODE_KEY_H, // Ctrl+H（Windows / Linux 替换快捷键）
      ],
      keybindingContext: 'editorFocus',
      run: () => { session.open({ withReplace: true, seed: 'seed' }) },
    }),
  ]
  return () => { for (const d of disposables) d.dispose() }
}
