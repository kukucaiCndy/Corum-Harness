/**
 * 面包屑符号浏览与回溯（`编辑器.pen` v1 `AwxGU` / `GyP7B`）。
 *
 * 数据真源与降级口径（**绝不编造数字**）：
 * - 符号名与行号：TS/JS 语言服务的 worker `getNavigationTree`（typescript/javascript
 *   contribution 已随 `monaco-editor` 主入口注册）；其它语言若未注册文档符号 provider 则
 *   返回 null ⇒ 面包屑不画符号段与「行 N」段。
 * - 「N 处引用」：读光标处词在当前 Monaco 模型里的真实整词出现次数（`findMatches` 传真实词分隔符做整词匹配，
 *   上限 999 条，达到上限时 `truncated: true` ⇒ UI 显示 `999+ 处引用` 而非把截断值当成精确数字）。
 *   注意：这里统计的仍是**当前文件内**的出现次数（S1 面包屑计数语义保持不变）。跨文件引用（含未打开文件）
 *   由同层新增的 `./cross-file-references.ts` 提供：已打开模型带 `file://` URI + `typescriptDefaults` eager sync
 *   + `addExtraLib` 项目源文件供给，worker `getReferencesAtPosition` 返回按文件分组与 `kind`；worker 不可用时
 *   回落到下面的单文件整词匹配。光标处无词（空行/空白）时返回 null ⇒ 省略「N 处引用」文本。
 * - 回溯栈：记录真实光标落点（文件 path + 行 + 列，无合成项），←/→ 在栈内移动并真实调用编辑器跳转；
 *   栈顶/栈底不可走时禁用对应按钮；计数按稿面 `EcFGL` 显示回溯栈长度 `entries.length`（栈空 `0`），不伪造稿面的 `12`。
 */
import type { editor, IPosition } from 'monaco-editor'

/** 当前光标所在符号（面包屑 `createService` 段）。 */
export interface CursorSymbolInfo {
  name: string
  line: number
}

/** 带结束行号的符号范围（供调用方查询光标所在符号区间；S9 定义预览已改用前后 5–8 行上下文）。 */
export interface CursorSymbolRange extends CursorSymbolInfo {
  endLine: number
}

/** 回溯历史项（一次真实落点）。 */
export interface NavHistoryEntry {
  path: string
  line: number
  column: number
}

export interface NavHistoryState {
  entries: readonly NavHistoryEntry[]
  index: number
}

/** 压入一条历史（与当前项完全同位则不重复入栈；截断前进分支后追加，上限 200 条）。 */
export function pushNavHistory(prev: NavHistoryState, next: NavHistoryEntry, limit = 200): NavHistoryState {
  const cur = prev.entries[prev.index]
  if (cur !== undefined && cur.path === next.path && cur.line === next.line && cur.column === next.column) return prev
  const base = prev.entries.slice(0, prev.index + 1)
  const entries = [...base, next].slice(-limit)
  return { entries, index: entries.length - 1 }
}

/** 回溯后退 / 前进一步（越界时原样返回）。 */
export function stepNavHistory(prev: NavHistoryState, delta: -1 | 1): NavHistoryState {
  const nextIndex = prev.index + delta
  if (nextIndex < 0 || nextIndex >= prev.entries.length) return prev
  return { ...prev, index: nextIndex }
}

interface SymbolLike {
  name?: unknown
  range?: { startLineNumber: number; endLineNumber: number }
  children?: readonly SymbolLike[]
}

/** 在嵌套符号树里找包含光标的**最深**符号。 */
export function findDeepestSymbol(symbols: readonly SymbolLike[], line: number): CursorSymbolInfo | null {
  let best: CursorSymbolInfo | null = null
  const visit = (sym: SymbolLike): void => {
    const range = sym.range
    if (range === undefined || line < range.startLineNumber || line > range.endLineNumber) return
    if (typeof sym.name === 'string' && sym.name.trim() !== '' && sym.name !== '<module>') {
      best = { name: sym.name, line: range.startLineNumber }
    }
    for (const child of sym.children ?? []) visit(child)
  }
  for (const sym of symbols) visit(sym)
  return best
}

/** 在嵌套符号树里找包含光标的**最深**符号（带结束行号，供上下文窗截取函数体）。 */
export function findDeepestSymbolRange(symbols: readonly SymbolLike[], line: number): CursorSymbolRange | null {
  let best: CursorSymbolRange | null = null
  const visit = (sym: SymbolLike): void => {
    const range = sym.range
    if (range === undefined || line < range.startLineNumber || line > range.endLineNumber) return
    if (typeof sym.name === 'string' && sym.name.trim() !== '' && sym.name !== '<module>') {
      best = { name: sym.name, line: range.startLineNumber, endLine: range.endLineNumber }
    }
    for (const child of sym.children ?? []) visit(child)
  }
  for (const sym of symbols) visit(sym)
  return best
}

/** TS worker `getNavigationTree` 节点（spans 是字符偏移区间，转为行号后复用同一查找）。 */
interface TsNavTreeNode {
  text?: unknown
  spans?: readonly { start: number; length: number }[]
  childItems?: readonly TsNavTreeNode[]
}

function convertTsTree(model: editor.ITextModel, nodes: readonly TsNavTreeNode[]): SymbolLike[] {
  return nodes.map((node) => {
    const span = node.spans?.[0]
    const startLine = span === undefined ? 0 : model.getPositionAt(span.start).lineNumber
    const endLine = span === undefined ? 0 : model.getPositionAt(span.start + span.length).lineNumber
    return {
      name: node.text,
      range: { startLineNumber: startLine, endLineNumber: endLine },
      children: convertTsTree(model, node.childItems ?? []),
    }
  })
}

/**
 * 读取光标所在符号（TS/JS 用 `typescript.getTypeScriptWorker` / `getJavaScriptWorker` 拉导航树；
 * 动态 import 与 monaco 主入口同一模块表 seed，不引入额外运行时 specifier）。
 */
export async function readSymbolAtCursor(model: editor.ITextModel, position: IPosition): Promise<CursorSymbolInfo | null> {
  const languageId = model.getLanguageId()
  if (languageId !== 'typescript' && languageId !== 'javascript') return null
  const { typescript } = await import('monaco-editor')
  const getWorker = languageId === 'typescript' ? typescript.getTypeScriptWorker : typescript.getJavaScriptWorker
  const worker = await (await getWorker())(model.uri)
  const tree = (await worker.getNavigationTree(model.uri.toString())) as TsNavTreeNode | undefined
  if (tree?.childItems === undefined) return null
  return findDeepestSymbol(convertTsTree(model, tree.childItems), position.lineNumber)
}

/** 当前符号的函数体快照（供 `MonacoEditor` 的 `onSymbolInfo` 透传；S9 定义预览不自动展示该 body，只取被点引用前后 5–8 行）。 */
export interface SymbolBodySnapshot {
  name: string
  startLine: number
  endLine: number
  lines: string[]
}

/**
 * 单次 `getNavigationTree` 同时取光标所在符号 + 完整函数体行（底部上下文窗用，避免两次 worker 往返）。
 * 非 TS/JS 或取不到符号范围时 `body` 为 null（如实降级，绝不拿附近行冒充函数体；S9 定义预览已不消费此 body）。
 */
export async function readSymbolWithBodyAtCursor(
  model: editor.ITextModel,
  position: IPosition,
): Promise<{ symbol: CursorSymbolInfo | null; body: SymbolBodySnapshot | null }> {
  const languageId = model.getLanguageId()
  if (languageId !== 'typescript' && languageId !== 'javascript') return { symbol: null, body: null }
  const { typescript } = await import('monaco-editor')
  const getWorker = languageId === 'typescript' ? typescript.getTypeScriptWorker : typescript.getJavaScriptWorker
  const worker = await (await getWorker())(model.uri)
  const tree = (await worker.getNavigationTree(model.uri.toString())) as TsNavTreeNode | undefined
  if (tree?.childItems === undefined) return { symbol: null, body: null }
  const symbols = convertTsTree(model, tree.childItems)
  const symbol = findDeepestSymbol(symbols, position.lineNumber)
  const range = findDeepestSymbolRange(symbols, position.lineNumber)
  if (range === null || range.endLine < range.line || range.line < 1) return { symbol, body: null }
  const endLine = Math.min(range.endLine, model.getLineCount())
  const lines: string[] = []
  for (let l = range.line; l <= endLine; l++) lines.push(model.getLineContent(l))
  return { symbol, body: { name: range.name, startLine: range.line, endLine, lines } }
}

/** 当前文件内一次整词出现的位置与该行文本（参考浏览器 `loc` 行数据）。 */
export interface WordOccurrenceItem {
  line: number
  column: number
  /** 该行原文（去掉首尾空白后作为代码片段展示，不改语义）。 */
  snippet: string
}

/** 光标处标识符在当前模型内的整词出现列表（与 `countWordOccurrencesInModel` 同一 `findMatches` 参数，保证「N 处」同源）。 */
export function readWordOccurrencesInModel(model: editor.ITextModel, position: IPosition): WordOccurrenceItem[] {
  const word = model.getWordAtPosition(position)
  if (word === null || word.word.trim() === '') return []
  const matches = model.findMatches(word.word, false, false, true, USUAL_WORD_SEPARATORS, false, WORD_OCCURRENCE_LIMIT)
  return matches.map((m) => {
    const line = m.range.startLineNumber
    return { line, column: m.range.startColumn, snippet: model.getLineContent(line).trim() }
  })
}

/**
 * 词分隔符：monaco `ITextModel` 类型面（0.56 `monaco.d.ts` / `editor.api.d.ts`）没有 `getWordSeparators()`，
 * `TextModelResolvedOptions` 也不含 `wordSeparators`（`wordSeparators` 是编辑器选项而非模型选项，模型层拿不到编辑器配置）。
 * 这里用 monaco 自身的默认值 `USUAL_WORD_SEPARATORS`（`wordHelper.js` 定义，与 `EditorOption.wordSeparators`
 * 的默认值一致：`` `~!@#$%^&*()-=+[{]}\\|;:'",.<>/? ``，词高亮 `textualHighlightProvider` 也用它做整词匹配）。
 */
const USUAL_WORD_SEPARATORS = '`~!@#$%^&*()-=+[{]}\\|;\'",.<>/?'

/** 引用计数上限（与 monaco `LIMIT_FIND_COUNT` 默认 999 对齐，显式传入避免依赖隐式默认值）。 */
export const WORD_OCCURRENCE_LIMIT = 999

export interface WordOccurrenceCount {
  /** 已匹配到的出现次数（不超过 `WORD_OCCURRENCE_LIMIT`）。 */
  count: number
  /** 是否触达上限（触达即可能还有更多，UI 显示 `999+` 而非精确的 999）。 */
  truncated: boolean
}

/**
 * 光标处标识符在当前模型内的整词出现次数（大小写敏感整词匹配；统计范围为当前模型全文）。
 * 上限 `WORD_OCCURRENCE_LIMIT`（999），达到上限时返回 `{ count: 999, truncated: true }` ⇒ UI 显示 `999+ 处引用`。
 * 注意统计的是**当前模型**（非项目全量引用；项目级跨文件引用见 `cross-file-references.ts` 的
 * `readCrossFileReferencesOrFallback`）。光标不在词上时返回 null，上层省略「N 处引用」。
 */
export function countWordOccurrencesInModel(model: editor.ITextModel, position: IPosition): WordOccurrenceCount | null {
  const word = model.getWordAtPosition(position)
  if (word === null || word.word.trim() === '') return null
  const matches = model.findMatches(word.word, false, false, true, USUAL_WORD_SEPARATORS, false, WORD_OCCURRENCE_LIMIT)
  return { count: matches.length, truncated: matches.length >= WORD_OCCURRENCE_LIMIT }
}

// S9 跨文件引用数据层：统一从 breadcrumb-nav 与独立模块两处可导出；ReferenceBrowser props 已改为接收多文件 `groups`。
export {
  readCrossFileReferencesAtPosition,
  readCrossFileReferencesOrFallback,
  type CrossFileReferenceGroup,
  type CrossFileReferenceItem,
  type CrossFileReferenceDeps,
  type CrossFileReferencesResult,
  type ReferenceKind,
} from './cross-file-references.ts'
