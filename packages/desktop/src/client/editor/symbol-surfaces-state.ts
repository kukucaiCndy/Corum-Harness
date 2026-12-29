/**
 * 参考面板钉住与上下文窗高度的纯逻辑（无 DOM / CSS 依赖，供组件与单测共用）。
 */
import type { WordOccurrenceCount, WordOccurrenceItem } from './breadcrumb-nav.ts'

/** 光标处符号快照（`EditorColumn` 的 `symbolInfo` 中参考面板用到的字段）。 */
export interface SymbolReferenceSnapshot {
  word: string | null
  occurrences: readonly WordOccurrenceItem[]
  refCount: WordOccurrenceCount | null
}

/** 钉住的参考面板快照：点 loc 行时记录「当前面板正在展示的」那份数据。 */
export interface PinnedReferenceSnapshot {
  activePath: string
  symbolName: string
  occurrences: readonly WordOccurrenceItem[]
  refCount: WordOccurrenceCount | null
}

/** 参考面板当前实际渲染的数据（pinned 时来自快照，否则跟随光标符号）。 */
export interface ReferenceBrowserViewModel {
  pinned: boolean
  activePath: string
  symbolName: string
  occurrences: readonly WordOccurrenceItem[]
  refCount: WordOccurrenceCount | null
}

/**
 * 从当前正在展示的面板数据生成钉住快照（无有效符号/引用时不钉）。
 */
export function pinReferenceBrowser(view: ReferenceBrowserViewModel | null): PinnedReferenceSnapshot | null {
  if (view === null || view.symbolName === '' || view.occurrences.length === 0) return null
  return {
    activePath: view.activePath,
    symbolName: view.symbolName,
    occurrences: [...view.occurrences],
    refCount: view.refCount,
  }
}

/**
 * 派生参考面板可见性与 props：
 * - `pinnedSnapshot !== null` 且属于当前 `activePath` 时一律用快照，不随 `symbolInfo` 变化；
 * - 快照所属文件与当前文件不一致时直接返回 null（防切文件后首帧拿旧文件引用画在新文件上）。
 */
export function deriveReferenceBrowserView(input: {
  refPanelOpen: boolean
  isPlainCodeTab: boolean
  activePath: string | null
  symbolInfo: SymbolReferenceSnapshot | null
  pinnedSnapshot: PinnedReferenceSnapshot | null
}): ReferenceBrowserViewModel | null {
  const { refPanelOpen, isPlainCodeTab, activePath, symbolInfo, pinnedSnapshot } = input
  if (!refPanelOpen || !isPlainCodeTab || activePath === null) return null
  if (pinnedSnapshot !== null) {
    if (pinnedSnapshot.activePath !== activePath) return null
    if (pinnedSnapshot.symbolName === '' || pinnedSnapshot.occurrences.length === 0) return null
    return {
      pinned: true,
      activePath: pinnedSnapshot.activePath,
      symbolName: pinnedSnapshot.symbolName,
      occurrences: pinnedSnapshot.occurrences,
      refCount: pinnedSnapshot.refCount,
    }
  }
  const symbolName = symbolInfo?.word ?? ''
  const occurrences = symbolInfo?.occurrences ?? []
  if (symbolName === '' || occurrences.length === 0) return null
  return {
    pinned: false,
    activePath,
    symbolName,
    occurrences,
    refCount: symbolInfo?.refCount ?? null,
  }
}

/** 上下文窗高度边界与默认值（稿面 `FH94G` 实高 200，节点名「150」为过时标签；可拖区间 [120, 480]）。 */
export const CONTEXT_WINDOW_DEFAULT_HEIGHT = 200
export const CONTEXT_WINDOW_MIN_HEIGHT = 120
export const CONTEXT_WINDOW_MAX_HEIGHT = 480

/** 上下文窗高度 clamp 到 [120, 480]（非有限数回落默认 200，结果取整像素）。 */
export function clampContextWindowHeight(height: number): number {
  if (!Number.isFinite(height)) return CONTEXT_WINDOW_DEFAULT_HEIGHT
  return Math.min(CONTEXT_WINDOW_MAX_HEIGHT, Math.max(CONTEXT_WINDOW_MIN_HEIGHT, Math.round(height)))
}

/** 右列上段资源管理器固定高度边界与默认值（稿面 `PbLto` 默认 353；用户拍板可拖区间 [120, 600]）。 */
export const EXPLORER_FIXED_DEFAULT_HEIGHT = 353
export const EXPLORER_FIXED_MIN_HEIGHT = 120
export const EXPLORER_FIXED_MAX_HEIGHT = 600

/** 资源管理器固定高度 clamp 到 [120, 600]（非有限数回落默认 353，结果取整像素）。 */
export function clampExplorerFixedHeight(height: number): number {
  if (!Number.isFinite(height)) return EXPLORER_FIXED_DEFAULT_HEIGHT
  return Math.min(EXPLORER_FIXED_MAX_HEIGHT, Math.max(EXPLORER_FIXED_MIN_HEIGHT, Math.round(height)))
}

/** F8 高亮 HUD 视图模型（稿面 `h2WChW`「hud · F8 高亮」）。 */
export interface WordHighlightHudViewModel {
  word: string
  occurrences: readonly WordOccurrenceItem[]
  /** 总命中数：与面包屑「N 处引用」同源（`readWordOccurrencesInModel` 长度 = `countWordOccurrencesInModel.count`）。 */
  total: number
  /** 当前命中序号（从 1 开始；总命中为 0 时不会生成视图模型）。 */
  currentIndex: number
}

/**
 * 按光标位置推导当前命中序号（1 起）：
 * 光标落在某处整词区间内优先取该处；否则取光标之后最近一处；已过最后一处则回到第 1 处。
 */
export function resolveWordHighlightIndex(
  occurrences: readonly WordOccurrenceItem[],
  line: number,
  column: number,
  wordLength: number,
): number {
  if (occurrences.length === 0) return 0
  for (let i = 0; i < occurrences.length; i++) {
    const item = occurrences[i]
    if (item.line === line && column >= item.column && column < item.column + Math.max(1, wordLength)) return i + 1
  }
  for (let i = 0; i < occurrences.length; i++) {
    const item = occurrences[i]
    if (item.line > line || (item.line === line && item.column >= column)) return i + 1
  }
  return 1
}

/** 上一个（-1）/ 下一个（+1）循环步进，序号始终在 [1, total]；total <= 0 返回 0。 */
export function stepWordHighlightIndex(current: number, total: number, delta: -1 | 1): number {
  if (total <= 0) return 0
  const base = current >= 1 && current <= total ? current : 1
  return ((base - 1 + delta) % total + total) % total + 1
}

/**
 * 派生 F8 高亮 HUD 的显隐与数据：
 * 仅高亮开启、普通代码 tab（非 diff / 预览）且存在整词命中时返回视图模型。
 */
export function deriveWordHighlightHudView(input: {
  enabled: boolean
  isPlainCodeTab: boolean
  word: string | null
  occurrences: readonly WordOccurrenceItem[]
  cursorLine: number
  cursorColumn: number
  /** 上一个 / 下一个跳转后显式指定的序号（同词同文件内覆盖光标推导值）。 */
  overrideIndex?: number | null
}): WordHighlightHudViewModel | null {
  const { enabled, isPlainCodeTab, word, occurrences, cursorLine, cursorColumn, overrideIndex } = input
  if (!enabled || !isPlainCodeTab || word === null || word === '' || occurrences.length === 0) return null
  const total = occurrences.length
  const derived = overrideIndex !== undefined && overrideIndex !== null && overrideIndex >= 1 && overrideIndex <= total
    ? overrideIndex
    : resolveWordHighlightIndex(occurrences, cursorLine, cursorColumn, word.length)
  return { word, occurrences, total, currentIndex: derived }
}
