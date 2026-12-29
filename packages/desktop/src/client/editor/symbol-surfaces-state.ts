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

/** 上下文窗高度边界与默认值（稿面 `d6Vs9F` 默认 225；用户拍板可拖区间 [120, 480]）。 */
export const CONTEXT_WINDOW_DEFAULT_HEIGHT = 225
export const CONTEXT_WINDOW_MIN_HEIGHT = 120
export const CONTEXT_WINDOW_MAX_HEIGHT = 480

/** 上下文窗高度 clamp 到 [120, 480]（非有限数回落默认 225，结果取整像素）。 */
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
