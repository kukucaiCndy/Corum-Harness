/**
 * 面包屑符号浏览与回溯（`编辑器.pen` v1 `AwxGU` / `GyP7B`）。
 *
 * 数据真源与降级口径（**绝不编造数字**）：
 * - 符号名与行号：TS/JS 语言服务的 worker `getNavigationTree`（typescript/javascript
 *   contribution 已随 `monaco-editor` 主入口注册）；其它语言若未注册文档符号 provider 则
 *   返回 null ⇒ 面包屑不画符号段与「行 N」段。
 * - 「N 处引用」：读光标处词在当前 Monaco 模型里的真实整词出现次数（`findMatches` 整词匹配）。
 *   注意：这是**当前文件内**的出现次数（基座未挂载跨文件引用索引投影）；光标处无词（空行/空白）时
 *   返回 null ⇒ 省略「N 处引用」文本。
 * - 回溯栈：记录真实光标落点（文件 path + 行 + 列），←/→ 在栈内移动并真实调用编辑器跳转；
 *   栈顶/栈底不可走时禁用对应按钮，计数显示 `当前序号/总数`（栈空 `0`），不伪造稿面的 `12`。
 */
import type { editor, IPosition } from 'monaco-editor'

/** 当前光标所在符号（面包屑 `createService` 段）。 */
export interface CursorSymbolInfo {
  name: string
  line: number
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

/**
 * 光标处标识符在当前模型内的整词出现次数（真实计数；非全项目引用投影）。
 * 光标不在词上时返回 null，上层省略「N 处引用」。
 */
export function countWordOccurrencesInModel(model: editor.ITextModel, position: IPosition): number | null {
  const word = model.getWordAtPosition(position)
  if (word === null || word.word.trim() === '') return null
  return model.findMatches(word.word, false, true, true, null, true).length
}
