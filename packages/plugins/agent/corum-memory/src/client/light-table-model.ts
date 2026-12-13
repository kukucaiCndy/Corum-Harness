/**
 * 取片台的**纯函数层**（2026-12-12）。
 *
 * 取片台（接触印相 + 放大镜 + 取材盘）的交互规则全部收在这里，便于单测、不依赖 React。
 * 组件层只负责渲染与事件绑定。
 *
 * ## 三态决定模型
 *
 * 每张印相有一个「决定」：`keep`（保留）/ `hold`（待定）/ `discard`（舍弃）/ `none`（未定）。
 *
 * - **未定** = 还没碰过 ⇒ 不计入「已定」，也不进取材盘；
 * - **待定** = 明确搁置 ⇒ 同样不计入已定、不进取材盘（设计稿 2.3）；
 * - 「已定 N / M」只统计 **保留 + 舍弃**。
 *
 * @module @corum/corum-memory/client/light-table-model
 */

/** 一张印相的决定。 */
export type Decision = 'keep' | 'hold' | 'discard' | 'none'

/** 候选的留存档。 */
export type Retention = 'temporary' | 'short' | 'long' | 'permanent'

/** 取片台上的一张印相（候选 + 本地决定 + 本地编辑）。 */
export interface PrintItem {
  readonly id: string
  /** 事实文本（可能被用户改写）。 */
  readonly fact: string
  readonly importance: number
  readonly retention: Retention
  /** 原始事实（改写后保留，防改坏 —— 设计稿 3.2）。 */
  readonly originalFact: string
  readonly decision: Decision
}

/** 排序方式（设计稿 2.4）。 */
export type SortMode = 'importance' | 'retention'

/** 落点（留存档 → 写去哪里）。 */
export const RETENTION_DEST: Readonly<Record<Retention, { readonly label: string; readonly dest: string }>> = {
  permanent: { label: '永久', dest: '中心球' },
  long: { label: '长期', dest: '长期外壳' },
  short: { label: '短期', dest: '短期外壳' },
  temporary: { label: '临时', dest: '临时外壳' },
}

/** 留存档在排序里的权重（越大越靠前）。 */
const RETENTION_RANK: Readonly<Record<Retention, number>> = {
  permanent: 3,
  long: 2,
  short: 1,
  temporary: 0,
}

/** 决定 → 中文标签。 */
export const DECISION_LABEL: Readonly<Record<Decision, string>> = {
  keep: '保留',
  hold: '待定',
  discard: '舍弃',
  none: '未定',
}

/**
 * 「已定」计数：**只统计保留 + 舍弃**（设计稿 2.5）。
 *
 * 待定与未定都不算 —— 待定是明确搁置，不该让人以为进度推进了。
 *
 * @param items - 当前印相列表。
 * @returns `{ decided, total }`。
 */
export function countDecided(items: readonly PrintItem[]): { readonly decided: number; readonly total: number } {
  let decided = 0
  for (const it of items) {
    if (it.decision === 'keep' || it.decision === 'discard') decided += 1
  }
  return { decided, total: items.length }
}

/**
 * 循环三态（空格键）：保留 → 待定 → 舍弃 → 未定 → 保留…
 *
 * 设计稿 2.3「可用空格在同一条上循环三态」。这里把「未定」也算进循环 ——
 * 否则用户没法把一条改回「没碰过」。
 *
 * @param current - 当前决定。
 * @returns 下一个决定。
 */
export function cycleDecision(current: Decision): Decision {
  switch (current) {
    case 'none': return 'keep'
    case 'keep': return 'hold'
    case 'hold': return 'discard'
    case 'discard': return 'none'
  }
}

/**
 * 按排序方式重排（**不改动任何决定** —— 设计稿 2.4）。
 *
 * 稳定排序：同权重保持原顺序，避免每次渲染顺序抖动。
 *
 * @param items - 印相列表。
 * @param mode - 排序方式。
 * @returns 新数组（原数组不变）。
 */
export function sortPrints(items: readonly PrintItem[], mode: SortMode): PrintItem[] {
  const indexed = items.map((item, index) => ({ item, index }))
  indexed.sort((a, b) => {
    const diff = mode === 'importance'
      ? b.item.importance - a.item.importance
      : RETENTION_RANK[b.item.retention] - RETENTION_RANK[a.item.retention]
    // 同权重保持原顺序（稳定）。
    return diff !== 0 ? diff : a.index - b.index
  })
  return indexed.map(x => x.item)
}

/** 「只看未定」过滤（设计稿 2.4）。 */
export function filterUndecided(items: readonly PrintItem[]): PrintItem[] {
  return items.filter(it => it.decision === 'none')
}

/** 取材盘的一档（保留项按留存自动分档 —— 设计稿 4.1）。 */
export interface TrayShelf {
  readonly retention: Retention
  readonly label: string
  readonly dest: string
  readonly items: readonly PrintItem[]
}

/**
 * 取材盘分档：**只有「保留」的进盘**（设计稿 4.1）。
 *
 * 四档固定顺序（永久 → 临时）；空档也返回（由调用方决定是否显示「空档不写入」）。
 *
 * @param items - 印相列表。
 * @returns 四档，每档内按重要度降序。
 */
export function buildTray(items: readonly PrintItem[]): readonly TrayShelf[] {
  const order: readonly Retention[] = ['permanent', 'long', 'short', 'temporary']
  return order.map((retention) => ({
    retention,
    label: RETENTION_DEST[retention].label,
    dest: RETENTION_DEST[retention].dest,
    items: items
      .filter(it => it.decision === 'keep' && it.retention === retention)
      .sort((a, b) => b.importance - a.importance),
  }))
}

/** 取材盘入列总数（保留项）。 */
export function trayCount(items: readonly PrintItem[]): number {
  return items.filter(it => it.decision === 'keep').length
}

/**
 * 找「下一条未定」的索引（Enter 键 / 标记后自动前进）。
 *
 * 从 `from` 之后找；到末尾回到开头（循环），都没有则返回 `null`。
 *
 * @param items - 印相列表（**已排序后的顺序**）。
 * @param from - 当前索引。
 * @returns 下一条未定的索引；没有则 `null`。
 */
export function nextUndecidedIndex(items: readonly PrintItem[], from: number): number | null {
  const n = items.length
  if (n === 0) return null
  for (let offset = 1; offset <= n; offset++) {
    const i = (from + offset) % n
    if (items[i]!.decision === 'none') return i
  }
  return null
}

/**
 * 方向键移动选中（设计稿 ⑥ 键盘）。
 *
 * `columns` 列的网格：左右 ±1，上下 ±columns。越界不移动（不环绕 ——
 * 环绕会让用户「按右」结果跳到下一行行首，方向感错乱）。
 *
 * @param current - 当前索引。
 * @param total - 总条数。
 * @param columns - 每行列数。
 * @param delta - 移动量（-1 / +1 / -columns / +columns）。
 * @returns 新索引；越界返回 `current`。
 */
export function moveSelection(current: number, total: number, columns: number, delta: number): number {
  const next = current + delta
  if (next < 0 || next >= total) return current
  return next
}

/**
 * 窄态断点（px）：容器宽度低于它 ⇒ 印相 1 列 + 放大镜改覆盖式抽屉。
 *
 * 推导：放大镜 340 + 单列印相最小可读宽 300 + 左右 padding 40 + gap 12 ≈ 692，取 700。
 * 依据设计稿 5.5（「主栏 720 · 印相 1 列」+「放大镜改为覆盖式抽屉（434），点印相滑出」）。
 *
 * ⚠️ 2026-12-13 实测教训：容器 818px 时若仍按「2 列 + 放大镜常驻」，印相网格只剩
 * 426px ⇒ 单张卡片 206px（竖条，读不了）。**容器宽度而非窗口宽度才是判据** ——
 * 取片台常挂在分栏右栏里，窗口 1728px 时容器仍可能只有 818px。
 */
export const NARROW_BREAKPOINT = 700

/**
 * 是否窄态（**纯函数**）。
 *
 * 宽度为 0（未测量 / 早期渲染分支）时**不算窄态** —— 未知的宽度不该让 UI 降级；
 * 测到后再切（`ResizeObserver` 会在挂载后立刻给一次真实宽度）。
 *
 * @param containerWidth - 主体行可用宽度（px）。
 * @returns 是否窄态。
 */
export function isNarrow(containerWidth: number): boolean {
  return containerWidth > 0 && containerWidth < NARROW_BREAKPOINT
}

/** 网格列数：宽态 2 列，窄态 1 列。 */
export function gridColumns(narrow: boolean): number {
  return narrow ? 1 : 2
}

/**
 * 把候选列表转成印相（初始全部「未定」）。
 *
 * @param candidates - RPC 返回的候选。
 * @returns 印相列表。
 */
export function toPrints(
  candidates: readonly { readonly id: string; readonly fact: string; readonly importance: number; readonly retention: Retention }[],
): PrintItem[] {
  return candidates.map(c => ({
    id: c.id,
    fact: c.fact,
    originalFact: c.fact,
    importance: c.importance,
    retention: c.retention,
    decision: 'none' as const,
  }))
}

/**
 * 改写一条（设计稿 3.2：改写后保留原文以防改坏）。
 *
 * **不改决定** —— 改写是措辞调整，不是取舍。
 *
 * @param items - 印相列表。
 * @param id - 目标 id。
 * @param fact - 新文本。
 * @returns 新数组。
 */
export function rewritePrint(items: readonly PrintItem[], id: string, fact: string): PrintItem[] {
  return items.map(it => (it.id === id ? { ...it, fact } : it))
}

/** 一条是否被改写过（原文与现文不同）。 */
export function isRewritten(item: PrintItem): boolean {
  return item.fact !== item.originalFact
}

/**
 * **实际会落库的留存档**（与底座 `resolveRetentionOnWrite` 同口径）。
 *
 * 底座规则（`memory-policy.ts:96-105`，注释标「用户拍板」）：`author='user'` ⇒
 * **至少 long** —— 显式选的 `short` / `temporary` 会被抬成 `long`。
 *
 * 取片台提交走 `distillCommit`，它固定用 `author: 'user'`（用户确认语义），所以
 * **用户在放大镜里选「短期」实际落库是「长期」**。UI 必须按实际落点显示，否则就是
 * 「界面说改了、磁盘没改」（2026-12-12 实机抓到：UI 显示短期外壳，listFacts 落 long）。
 *
 * ⚠️ 这是底座既有策略，**不是取片台引入的**；本函数只让 UI 如实反映它。
 * 是否为「取片台里显式选的低档」放宽该规则，属产品决策。
 *
 * @param requested - 用户在放大镜里选的档。
 * @returns 实际落库的档。
 */
export function effectiveRetention(requested: Retention): Retention {
  if (requested === 'permanent') return 'permanent'
  if (requested === 'long') return 'long'
  // short / temporary 被底座抬成 long。
  return 'long'
}

/** 选中的档会被底座抬高时返回被抬到的档（用于 UI 提示）；不抬高返回 `null`。 */
export function retentionUpgradedTo(requested: Retention): Retention | null {
  const eff = effectiveRetention(requested)
  return eff === requested ? null : eff
}

/**
 * 撤销栈的一步（设计稿 2.3「⌘Z 可连续撤销，跨印相生效」）。
 *
 * 记录「哪条印相的哪个字段从什么变成什么」，撤销时精确回滚。
 */
export interface UndoStep {
  readonly id: string
  readonly field: 'decision' | 'fact' | 'importance' | 'retention'
  readonly before: string | number
  readonly after: string | number
}

/** 应用一步撤销（把 `before` 写回去）。 */
export function applyUndo(items: readonly PrintItem[], step: UndoStep): PrintItem[] {
  return items.map((it) => {
    if (it.id !== step.id) return it
    switch (step.field) {
      case 'decision': return { ...it, decision: step.before as Decision }
      case 'fact': return { ...it, fact: step.before as string }
      case 'importance': return { ...it, importance: step.before as number }
      case 'retention': return { ...it, retention: step.before as Retention }
    }
  })
}

/**
 * 写入用的 items（只提交**保留**项 —— 设计稿 4.4）。
 *
 * @param items - 印相列表。
 * @returns `distillCommit` 的 items（按当前排序）。
 */
export function toCommitItems(items: readonly PrintItem[]): Array<{ id: string; fact: string; importance: number; retention: Retention }> {
  return items
    .filter(it => it.decision === 'keep')
    .map(it => ({ id: it.id, fact: it.fact, importance: it.importance, retention: it.retention }))
}
