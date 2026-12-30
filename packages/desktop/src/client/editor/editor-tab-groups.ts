/**
 * 编辑器 tab 条纯逻辑：A/B 双栏分组的溢出折叠窗口计算、关闭分栏合并与菜单文案。
 * 不依赖 React / DOM / CSS，供 EditorColumn 组件与 node --test 单测共用。
 */

/** 编辑器分组标识：单栏 / A 组 / B 组（B 组仅在左右分栏时显示）。 */
export type EditorGroupId = 'A' | 'B'

/** 溢出折叠组 `K6zeB` 的默认预留宽度（「⋯」13 + gap 2 + 两位计数 + 左右各 5 padding）。 */
export const DEFAULT_OVERFLOW_CHIP_WIDTH = 52
/** tab 条子项间距（`$glass-1` tab 条 gap 1）。 */
export const TAB_STRIP_GAP = 1

/** 未测量到真实 DOM 宽度时的 tab 宽度估算（12px Inter + 12 图标 + 11 关闭钮 + pad[0,5]）。 */
export function estimateTabWidth(title: string, dirty = false, hasViewModeToggle = false): number {
  // CJK 全角字按 ~12px，ASCII 按 ~6.8px 估；与 `.tab` 的 max-width: 200px 对齐封顶。
  let textWidth = 0
  for (const ch of title) textWidth += ch.charCodeAt(0) > 0x2e80 ? 12 : 6.8
  // `.tabViewModeBtn` 实测宽 = svg 11px（padding/border 均 0），再加 `.tab` 的 gap 2px = 13px。
  const extra = (dirty ? 2 + 6 : 0) + (hasViewModeToggle ? 2 + 11 : 0)
  return Math.min(200, Math.ceil(10 + 12 + 2 + textWidth + extra + 2 + 11))
}

/** 溢出菜单 `cF5Mq` 宽度（px，与 `.tabOverflowMenu` 的 width: 250px 一致）。 */
export const OVERFLOW_MENU_WIDTH = 250
/** 溢出菜单顶边与 chip 底边的间隙（px，稿面 `cF5Mq` y=40 − tab 条底 y=36 = 4）。 */
export const OVERFLOW_MENU_TOP_GAP = 4
/** 溢出菜单右缘距编辑器列右缘的距离（px，稿面列宽 545 − 菜单右缘 533 = 12）。 */
export const OVERFLOW_MENU_RIGHT_INSET = 12

/**
 * 计算 `cF5Mq` 溢出菜单的 fixed 定位（视口坐标）：
 * - 垂直：top = chip 底边 + 4px 间隙（菜单恒在 chip 下方，垂直方向不会盖住 chip）；
 * - 水平：优先对齐稿面「菜单右缘距编辑器列右缘 12px」（left = 列右缘 − 12 − 250）；
 * - 视口夹紧：left 不小于 0，且 left + 250 不超过视口宽（视口极窄不足 250 时贴 left=0）。
 */
export function computeOverflowMenuPosition(
  chipRect: { bottom: number },
  columnRight: number,
  viewportWidth: number,
): { x: number; y: number } {
  const rawLeft = columnRight - OVERFLOW_MENU_RIGHT_INSET - OVERFLOW_MENU_WIDTH
  const maxLeft = Math.max(0, (Number.isFinite(viewportWidth) ? viewportWidth : 0) - OVERFLOW_MENU_WIDTH)
  const x = Math.min(maxLeft, Math.max(0, Number.isFinite(rawLeft) ? rawLeft : 0))
  const bottom = Number.isFinite(chipRect.bottom) ? chipRect.bottom : 0
  return { x, y: bottom + OVERFLOW_MENU_TOP_GAP }
}

export interface TabOverflowResult<T> {
  /** 当前可见的 tab（保持原相对顺序的连续窗口）。 */
  visibleTabs: T[]
  /** 被收进 `⋯` 折叠组的其余 tab（保持原顺序，供 250px 菜单列出）。 */
  hiddenTabs: T[]
  /** 是否发生溢出（hiddenTabs.length > 0）。 */
  overflow: boolean
}

/**
 * 按可用宽度计算可见 tab 窗口（稿面口径：不要横向滚动把 tab 压扁；最大可见数无上限）。
 *
 * - 全部放得下 → 全部可见、无折叠组；
 * - 放不下 → 预留折叠组宽度（chipWidth + 1 个 gap），枚举所有连续窗口：
 *   有 activePath 时只在「包含 active tab」的窗口里选可容纳 tab 数最多的连续窗口（保证激活 tab 恒可见、不被塞进 `⋯`）；
 *   无 activePath 时也选可容纳 tab 数最多的连续窗口；同数时取更靠左（start 小）的窗口；
 * - 点溢出菜单里的 tab 后 activePath 变化 → 下一轮计算自动把含它的窗口滑入可见区并成为 active。
 */
export function computeTabOverflow<T extends { path: string }>(
  tabs: readonly T[],
  widths: readonly number[],
  availableWidth: number,
  activePath: string | null,
  chipWidth: number = DEFAULT_OVERFLOW_CHIP_WIDTH,
  gap: number = TAB_STRIP_GAP,
): TabOverflowResult<T> {
  const n = tabs.length
  if (n === 0) return { visibleTabs: [], hiddenTabs: [], overflow: false }
  const w = (i: number): number => Math.max(0, widths[i] ?? 0)
  const total = tabs.reduce((sum, _t, i) => sum + w(i), 0) + gap * (n - 1)
  if (!Number.isFinite(availableWidth) || total <= availableWidth) {
    return { visibleTabs: [...tabs], hiddenTabs: [], overflow: false }
  }

  const budget = Math.max(0, availableWidth - chipWidth - gap)
  const activeIdx = activePath === null ? -1 : tabs.findIndex(t => t.path === activePath)
  let bestStart = -1
  let bestCount = 0

  for (let start = 0; start < n; start++) {
    let used = 0
    let count = 0
    for (let i = start; i < n; i++) {
      const next = used + (count > 0 ? gap : 0) + w(i)
      if (next > budget) break
      used = next
      count++
    }
    if (activeIdx >= 0 && (activeIdx < start || activeIdx >= start + count)) continue
    if (count > bestCount || (count === bestCount && (bestStart < 0 || start < bestStart))) {
      bestStart = start
      bestCount = count
    }
  }

  // 极端窄栏连一个 tab + 折叠组都放不下时：至少保住 active tab（或首个 tab）不被折叠组取代。
  if (bestCount === 0) {
    bestStart = activeIdx >= 0 ? activeIdx : 0
    bestCount = 1
  }

  const visibleSet = new Set<number>()
  for (let i = bestStart; i < bestStart + bestCount; i++) visibleSet.add(i)
  const visibleTabs = tabs.filter((_t, i) => visibleSet.has(i))
  const hiddenTabs = tabs.filter((_t, i) => !visibleSet.has(i))
  return { visibleTabs, hiddenTabs, overflow: hiddenTabs.length > 0 }
}

/**
 * 关闭分栏时把 B 组合并回 A 组：按 path 去重但绝不丢 tab；
 * 若同 path 两边都有且 B 组带未保存修改，保留 B 组 dirty 版本以免丢编辑内容。
 */
export function mergeTabGroups<T extends { path: string; content?: string; savedContent?: string }>(
  tabsA: readonly T[],
  activePathA: string | null,
  tabsB: readonly T[],
  activePathB: string | null,
  focusedGroup: EditorGroupId,
): { tabs: T[]; activePath: string | null } {
  const merged = [...tabsA]
  for (const tb of tabsB) {
    const idx = merged.findIndex(t => t.path === tb.path)
    if (idx < 0) {
      merged.push(tb)
      continue
    }
    const ta = merged[idx]
    const bDirty = tb.content !== undefined && tb.savedContent !== undefined && tb.content !== tb.savedContent
    const aDirty = ta.content !== undefined && ta.savedContent !== undefined && ta.content !== ta.savedContent
    if (bDirty && !aDirty) merged[idx] = tb
  }
  const has = (p: string | null): p is string => p !== null && merged.some(t => t.path === p)
  const activePath = focusedGroup === 'B' && has(activePathB) ? activePathB
    : has(activePathA) ? activePathA
    : has(activePathB) ? activePathB
    : merged[merged.length - 1]?.path ?? null
  return { tabs: merged, activePath }
}

/** 溢出菜单项文案：带目录前缀的项目相对路径（去掉前导 `/`），合成/外部预览 tab 用 title。 */
export function formatOverflowTabLabel(path: string, title: string): string {
  if (path.includes('://')) return title
  return path.replace(/^\/+/, '') || title
}

// ── S6 左右分栏：窄工作区自动收起右侧面板 + 分栏 sash 比例计算（纯函数，供组件与单测共用） ──

/** 工作区可用宽度阈值（稿面 `YQMvB` / `J9fxW`：工作区可用宽度 < 760 时触发左右分栏自动收起右侧面板）。 */
export const SPLIT_AUTO_COLLAPSE_WORKSPACE_MAX_WIDTH = 760
/** 分栏单栏最小宽度（稿面动作表 `lylz8`「窄到 380 停住，不折叠成 0」/ `izprU`「单栏 < 380」）。 */
export const SPLIT_PANE_MIN_WIDTH = 380

/**
 * 开启分栏时判断是否需要因 `<760` 自动收起右侧面板。
 * 判据宽度 = 开启分栏前「工作区分配给编辑器的可用宽度」（即 `editorMain` 外宽：826 面板扣掉资源管理器 281 后 = 545 < 760）。
 * 760 = 2 × 380（`SPLIT_PANE_MIN_WIDTH`）：编辑器可用宽度 < 760 时两栏各分不到 380，故收起右侧面板释放全部面板宽（826 → 每栏 413）。
 * 注意：只在开启瞬间（DOM 尚未重排成双栏时）求值一次，不用开启后变化后的宽度反复判断，避免抖动。
 */
export function shouldAutoCollapseExplorerForSplit(workspaceAvailableWidth: number): boolean {
  return workspaceAvailableWidth < SPLIT_AUTO_COLLAPSE_WORKSPACE_MAX_WIDTH
}

/**
 * 分栏 A 栏 flex-grow 份额的边界夹紧（B 栏份额 = 1 - 返回值）。
 * `totalWidth` = 双栏容器扣掉 1px sash 后的可分配宽度。
 * 两侧均不小于 minPaneWidth（默认 380），拖动到边界即停住、不折叠成 0；若容器本身不足 2*380，两侧取等宽中值（仍不小于 0）。
 */
export function clampSplitRatio(ratio: number, totalWidth: number, minPaneWidth: number = SPLIT_PANE_MIN_WIDTH): number {
  if (!(totalWidth > 0)) return 0.5
  const clampedMin = Math.min(minPaneWidth, totalWidth / 2)
  const lo = clampedMin / totalWidth
  const hi = 1 - lo
  if (!Number.isFinite(ratio)) return Math.min(hi, Math.max(lo, 0.5))
  return Math.min(hi, Math.max(lo, ratio))
}
