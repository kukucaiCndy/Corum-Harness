/**
 * 参考面板钉住、定义预览上下文切片与右列拖分界高度的纯逻辑（无 DOM / CSS 依赖，供组件与单测共用）。
 */
import type { WordOccurrenceCount, WordOccurrenceItem } from './breadcrumb-nav.ts'
import type { CrossFileReferenceGroup, ReferenceKind } from './cross-file-references.ts'
import { workspaceRelativePath } from '../../shared/preview-path.ts'

/** 光标处符号快照（`EditorColumn` 的 `symbolInfo` 中参考面板用到的字段）。 */
export interface SymbolReferenceSnapshot {
  word: string | null
  occurrences: readonly WordOccurrenceItem[]
  refCount: WordOccurrenceCount | null
}

/** 一组跨文件引用 + 所属分组文件路径（参考面板按文件分组渲染的数据单元）。 */
export type ReferenceGroupWithPath = CrossFileReferenceGroup & { path: string }

/** 参考面板当前渲染的数据模型（按文件分组；未钉住时跟随光标符号）。 */
export interface ReferenceBrowserViewModel {
  pinned: boolean
  activePath: string
  symbolName: string
  groups: readonly ReferenceGroupWithPath[]
  totalCount: number
  /** 存在非空文件分组的文件数（与 symbol 条「N 处 · M 文件」一致）。 */
  fileCount: number
}

/**
 * 把 TS worker 返回的 `file://` URI 映射为 corumFs 相对路径（如 `/src/service.ts`）。
 * 工作区外 URI 或非法 URI 返回 null（不伪造路径）。
 */
export function uriToWorkspacePath(uri: string, projectRoot: string): string | null {
  const raw = uri.startsWith('file://') ? decodeURIComponent(uri.slice('file://'.length)) : uri
  const normalized = raw.replace(/\\/g, '/')
  const rel = workspaceRelativePath(projectRoot, normalized)
  if (rel !== null && rel !== '/') return rel
  // Windows 盘符被 `workspaceRelativePath` 处理为 `/C:/...` 的情况兜底：若本身已在根下则直接返回。
  if (projectRoot !== '' && normalized.startsWith(projectRoot.replace(/\\/g, '/').replace(/\/+$/, '') + '/')) {
    const p = normalized.slice(projectRoot.replace(/\\/g, '/').replace(/\/+$/, '').length)
    return p.startsWith('/') ? p : `/${p}`
  }
  return null
}

/** 由 `groups` + 降级 occurrences 组装视图模型数据（空分组剔除，文件计数精确）。 */
export function normalizeReferenceGroups(groups: readonly ReferenceGroupWithPath[]): { groups: ReferenceGroupWithPath[]; totalCount: number; fileCount: number } {
  const nonEmpty = groups.filter(g => g.items.length > 0)
  return {
    groups: nonEmpty,
    totalCount: nonEmpty.reduce((sum, g) => sum + g.items.length, 0),
    fileCount: nonEmpty.length,
  }
}

/**
 * 生成参考面板视图模型：
 * - 有 `crossGroups`（跨文件 worker 结果）时优先使用；为空且给了降级 `symbolInfo.occurrences` 时回落当前文件一组；
 * - 未钉住且光标不在词上（无分组）仍返回 `symbolName: ''` 的空模型，供常驻 28px 手风琴显示（不消失）。
 */
export function buildReferenceViewModel(input: {
  pinned: boolean
  activePath: string
  symbolInfo: SymbolReferenceSnapshot | null
  crossGroups?: readonly ReferenceGroupWithPath[] | null | undefined
  crossSymbolName?: string | undefined
}): ReferenceBrowserViewModel {
  const { pinned, activePath, symbolInfo, crossGroups, crossSymbolName } = input
  let rawGroups: ReferenceGroupWithPath[] = []
  if (crossGroups !== undefined && crossGroups !== null) {
    rawGroups = crossGroups.map(g => ({ ...g, path: g.path || g.uri }))
  } else if (symbolInfo !== null && symbolInfo.word !== null && symbolInfo.occurrences.length > 0) {
    rawGroups = [{
      uri: activePath,
      path: activePath,
      languageId: 'typescript',
      isCurrentFile: true,
      items: symbolInfo.occurrences.map(o => ({ ...o, kind: 'unknown' as ReferenceKind })),
    }]
  }
  const norm = normalizeReferenceGroups(rawGroups)
  const symbolName = crossSymbolName !== undefined && crossSymbolName !== ''
    ? crossSymbolName
    : (symbolInfo?.word ?? '')
  return { pinned, activePath, symbolName, groups: norm.groups, totalCount: norm.totalCount, fileCount: norm.fileCount }
}

/** 上下文预览前后行数（稿面 `sNrIv`：「前后 5–8 行上下文」）。 */
export const CONTEXT_WINDOW_RADIUS_LINES = 6

export interface DefinitionPreviewContext {
  path: string
  symbolName: string
  focusLine: number
  column: number
  startLine: number
  endLine: number
  bodyLines: string[]
  languageId: string
}

/** 从完整文件文本中截取 `focusLine` 前后各 6 行（共约 12–13 行，行号区间在边界处夹紧）。 */
export function sliceContextAroundLine(content: string, focusLine: number, radius = CONTEXT_WINDOW_RADIUS_LINES): { startLine: number; endLine: number; bodyLines: string[] } {
  const all = content.replace(/\r\n/g, '\n').split('\n')
  const lineCount = Math.max(1, all.length)
  const center = Math.min(lineCount, Math.max(1, Math.round(focusLine)))
  const startLine = Math.max(1, center - radius)
  const endLine = Math.min(lineCount, center + radius)
  const bodyLines: string[] = []
  for (let l = startLine; l <= endLine; l++) bodyLines.push(all[l - 1] ?? '')
  return { startLine, endLine, bodyLines }
}

/** 把 URI 或相对路径统一换算为工作区相对路径（无法归入工作区时保留原值供展示）。 */
export function referenceItemWorkspacePath(uriOrPath: string, projectRoot: string): string {
  if (uriOrPath.startsWith('file://')) {
    const p = uriToWorkspacePath(uriOrPath, projectRoot)
    if (p !== null) return p
    const raw = decodeURIComponent(uriOrPath.slice('file://'.length)).replace(/\\/g, '/')
    return raw
  }
  if (uriOrPath.startsWith('/')) {
    const rel = workspaceRelativePath(projectRoot, uriOrPath)
    if (rel !== null && rel !== '/') return rel
    return uriOrPath
  }
  return `/${uriOrPath}`
}

/** 上下文预览高度边界与默认值（稿面 `d6Vs9F` 与 `FH94G` `height` 均为 210；可拖区间 [120, 480]）。 */
export const CONTEXT_WINDOW_DEFAULT_HEIGHT = 210
export const CONTEXT_WINDOW_MIN_HEIGHT = 120
export const CONTEXT_WINDOW_MAX_HEIGHT = 480

/** 上下文预览高度 clamp 到 [120, 480]（非有限数回落默认 210，结果取整像素）。 */
export function clampContextWindowHeight(height: number): number {
  if (!Number.isFinite(height)) return CONTEXT_WINDOW_DEFAULT_HEIGHT
  return Math.min(CONTEXT_WINDOW_MAX_HEIGHT, Math.max(CONTEXT_WINDOW_MIN_HEIGHT, Math.round(height)))
}

/**
 * 右列上段资源管理器拖分界高度（「可拖分界线调高」覆盖值）：
 * 默认 `null` = 不固定像素，资源管理器 `flex: 1` 吃满、手风琴按内容自适应（稿面 `mJAfJ` fill_container + `WmQHA` 内容撑高）。
 * 拖动后写入像素值（区间 [120, 900]），手风琴以 `flex: 1` 吃剩余高度；双击分界恢复 `null`（自适应）。
 */
export const EXPLORER_PINNED_MIN_HEIGHT = 120
export const EXPLORER_PINNED_MAX_HEIGHT = 900

export function clampExplorerPinnedHeight(height: number): number {
  if (!Number.isFinite(height)) return EXPLORER_PINNED_MIN_HEIGHT
  return Math.min(EXPLORER_PINNED_MAX_HEIGHT, Math.max(EXPLORER_PINNED_MIN_HEIGHT, Math.round(height)))
}

/** 兼容既有导出别名（语义更新为「拖分界覆盖高度」而非固定 353）。 */
export const EXPLORER_FIXED_DEFAULT_HEIGHT: number | null = null
export const EXPLORER_FIXED_MIN_HEIGHT = EXPLORER_PINNED_MIN_HEIGHT
export const EXPLORER_FIXED_MAX_HEIGHT = EXPLORER_PINNED_MAX_HEIGHT
export function clampExplorerFixedHeight(height: number): number {
  return clampExplorerPinnedHeight(height)
}

/** 钉住的参考面板快照（显式 Pin 按钮触发；F5 / chevron 折叠展开不清，切文件清）。 */
export interface PinnedReferenceSnapshot {
  activePath: string
  symbolName: string
  groups: ReferenceGroupWithPath[]
  totalCount: number
}

/** 由当前展示的参考面板视图生成 Pin 快照（深拷贝分组 items，防外部原地修改；空符号不 Pin）。 */
export function pinReferenceBrowser(view: ReferenceBrowserViewModel): PinnedReferenceSnapshot | null {
  if (view.symbolName === '') return null
  const groups = view.groups.map(g => ({ ...g, items: [...g.items] }))
  return { activePath: view.activePath, symbolName: view.symbolName, groups, totalCount: view.totalCount }
}

/** 参考面板内 `unknown` 标签中性文案（与稿面「定义 / 导入 / 调用」三标签区分）。 */
export const REFERENCE_KIND_LABEL: Record<ReferenceKind, string> = {
  definition: '定义',
  import: '导入',
  call: '调用',
  unknown: '其它',
}

/**
 * 保留 `deriveReferenceBrowserView` 兼容入口（纯函数测试与既有调用方共用）：
 * 未展开（`refExpanded=false`）时不返回引用组；空引用时仍返回空模型供常驻手风琴使用。
 */
export function deriveReferenceBrowserView(input: {
  refPanelOpen?: boolean
  refExpanded?: boolean
  isPlainCodeTab: boolean
  activePath: string | null
  symbolInfo: SymbolReferenceSnapshot | null
  pinnedSnapshot?: { activePath: string; symbolName: string; groups?: readonly ReferenceGroupWithPath[]; totalCount?: number } | null
  crossGroups?: readonly ReferenceGroupWithPath[] | null | undefined
  crossSymbolName?: string | undefined
}): ReferenceBrowserViewModel | null {
  const { refPanelOpen = true, refExpanded, isPlainCodeTab, activePath, symbolInfo, pinnedSnapshot = null, crossGroups, crossSymbolName } = input
  if (refExpanded !== undefined ? !refExpanded : !refPanelOpen) return null
  if (!isPlainCodeTab || activePath === null) return null
  if (pinnedSnapshot !== null) {
    if (pinnedSnapshot.activePath !== activePath) return null
    const groups = pinnedSnapshot.groups ?? [{
      uri: activePath,
      path: activePath,
      languageId: 'typescript',
      isCurrentFile: true,
      items: [],
    }]
    return { pinned: true, activePath, symbolName: pinnedSnapshot.symbolName, ...normalizeReferenceGroups(groups) }
  }
  return buildReferenceViewModel({ pinned: false, activePath, symbolInfo, crossGroups, crossSymbolName })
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
