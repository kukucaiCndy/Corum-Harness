/**
 * 「高亮」开关的词高亮实现（稿面 `utlVl`「高亮 F8」/ S19 `BJTEY`：开关 + 当前文件内高亮 + overviewRuler 标记；
 * 导航 HUD 在 `EditorColumn` 文档流内嵌渲染）。
 *
 * 为什么不走 Monaco 内置 `editor.action.wordHighlight.trigger`：
 * - 0.56 无 `editor.action.wordHighlight` 这个 action；`wordHighlight.trigger` 只是恢复内部高亮，
 *   依赖 `editor.occurrencesHighlight !== 'off'`（Monaco 默认 `'singleFile'` 的光标移动自动高亮）与 `editor.hasTextFocus()`
 *   （点菜单后焦点不在文本上则 `_stopAll()`），做不成可靠的「开/关」开关。
 * - 本实现用独立的 `createDecorationsCollection` 画光标处词的当前文件整词出现位置（复用面包屑引用计数同款整词匹配
 *   `readWordOccurrencesInModel`），且只在自己建的装饰集合上增删，不碰 Monaco 默认光标词高亮装饰。
 */
import type { editor } from 'monaco-editor'
import { readWordOccurrencesInModel } from './breadcrumb-nav.ts'

export const WORD_HIGHLIGHT_CLASS_NAME = 'corum-word-highlight'
/** overviewRuler 标记色：稿面 `iuwDQ` / `ZK3cE` `$state-warn` 暗色值（S19 屏为 dark 主题）。 */
export const WORD_HIGHLIGHT_OVERVIEW_RULER_COLOR = '#F0B25C'
/** Monaco `OverviewRulerLane.Right`（枚举值 4）。本地保留数值而不做运行时 import，保证本模块可在 Node 单测直接加载。 */
const OVERVIEW_RULER_LANE_RIGHT = 4 as editor.OverviewRulerLane

interface HighlightRange {
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
}

/** 计算光标处词在当前模型里的整词高亮区间（无词或超 999 截断时仍用已找到部分）。 */
export function computeWordHighlightRanges(model: editor.ITextModel, position: { lineNumber: number; column: number } | null): HighlightRange[] {
  if (position === null) return []
  const word = model.getWordAtPosition(position)
  if (word === null || word.word.trim() === '') return []
  const occurrences = readWordOccurrencesInModel(model, position)
  return occurrences.map(item => ({
    startLineNumber: item.line,
    startColumn: item.column,
    endLineNumber: item.line,
    endColumn: item.column + word.word.length,
  }))
}

/** 词高亮集合控制器：开启后随光标移动刷新高亮，关闭时清空自有装饰。 */
export class WordHighlightController {
  private collection: ReturnType<editor.IStandaloneCodeEditor['createDecorationsCollection']> | null = null
  private enabled = false

  constructor(private readonly instance: editor.IStandaloneCodeEditor) {}

  isEnabled(): boolean {
    return this.enabled
  }

  setEnabled(next: boolean): void {
    this.enabled = next
    this.refresh()
  }

  toggle(): boolean {
    this.setEnabled(!this.enabled)
    return this.enabled
  }

  refresh(): void {
    if (this.collection === null) {
      this.collection = this.instance.createDecorationsCollection()
    }
    const model = this.instance.getModel()
    if (!this.enabled || model === null) {
      this.collection.clear()
      return
    }
    const ranges = computeWordHighlightRanges(model, this.instance.getPosition()).map(range => ({
      range,
      options: {
        className: WORD_HIGHLIGHT_CLASS_NAME,
        overviewRuler: { color: WORD_HIGHLIGHT_OVERVIEW_RULER_COLOR, position: OVERVIEW_RULER_LANE_RIGHT },
      },
    }))
    this.collection.set(ranges)
  }

  dispose(): void {
    this.collection?.clear()
    this.collection = null
    this.enabled = false
  }
}
