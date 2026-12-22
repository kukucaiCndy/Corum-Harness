/**
 * Celer 壳的**可拖宽度**状态机（纯函数，供 `CelerFrame` / `WorkspacePanel` 投影）。
 *
 * ## 哪些块可拖（用户 2026-12-19 裁决）
 *
 * | 分隔条 | 默认 | 区间 | 说明 |
 * |---|---|---|---|
 * | 侧栏（钉住时） | 264 | 200–400 | 拖 `侧栏 | 会话栏` 那条分隔线 |
 * | 会话栏 | 508 | 360–760 | 拖 `会话栏 | 右区` 那条分隔线 |
 * | 资源管理器列 | 210 | 160–360 | 设计稿 `ufMLA` 明写「可拖 160–360」 |
 * | 底部面板高度 | 150 | 96–520 | 既有 `panel-tabs` 的 `clampPanelHeight` 区间 |
 *
 * ## 右区是「余宽」的下限保护
 *
 * 设计稿 ⑨-⑤：右区 = 余宽，**下限 826**（窗口 minWidth 1600 = 264+1+508+1+826）。
 * 侧栏 / 会话栏被拖宽时，右区会先被压到 826 下限；再拖就顶住不动（见
 * `maxAllowedFor`）。例：1728 宽窗里 `sidebar=264, conversation=508` 时，会话栏最多
 * 能拖到 `1728 - 264 - 1 - 1 - 826 = 636`（< 760 上限）——**下限保护先于上限**。
 *
 * ## 为什么是纯函数
 *
 * 拖拽的渲染层要真指针命中区（`-webkit-app-region: no-drag` 与 `pointer` 事件的
 * 相互作用），单测渲染不了；状态转移（夹取 / 余宽保护）是纯判据，收在这里测
 * （与 `sidebar-drawer.ts` / `panel-tabs.ts` 同手法）。
 *
 * @module @corum/corum-celer-ui/client/layout-resize
 */
import {
  BOTTOM_PANEL_HEIGHT, CONVERSATION_WIDTH, RIGHT_WIDTH, SEPARATOR_WIDTH, SIDEBAR_WIDTH,
} from './geometry.ts'

/** 可拖的四个维度。 */
export type ResizeKey = 'sidebar' | 'conversation' | 'explorer' | 'bottomPanel'

/** 一个维度的区间（px，闭区间）。 */
export type ResizeRange = readonly [min: number, max: number]

/** 四维的区间（用户 2026-12-19 裁决；资源管理器 160–360 来自设计稿 `ufMLA`）。 */
export const RESIZE_LIMITS: Readonly<Record<ResizeKey, ResizeRange>> = {
  sidebar: [200, 400],
  conversation: [360, 760],
  explorer: [160, 360],
  bottomPanel: [96, 520],
}

/** 四维当前值（一次拖拽只改一个维度）。 */
export interface LayoutSizes {
  /** 侧栏宽（钉住时占位；未钉住时悬浮抽屉还是这个宽）。 */
  readonly sidebar: number
  /** 会话栏宽（右区展开时；右区关闭时它吃满剩余宽，不看这个值）。 */
  readonly conversation: number
  /** 资源管理器列宽（工作区面板内常驻列）。 */
  readonly explorer: number
  /** 底部面板高度。 */
  readonly bottomPanel: number
}

/** 初始值 = 设计稿的四个像素账（264 / 508 / 210 / 150）。 */
export const INITIAL_LAYOUT_SIZES: LayoutSizes = {
  sidebar: SIDEBAR_WIDTH,
  conversation: CONVERSATION_WIDTH,
  explorer: 210,
  bottomPanel: BOTTOM_PANEL_HEIGHT,
}

/** 把一个数夹进 `[min, max]` 并取整。 */
function clamp(value: number, range: ResizeRange): number {
  if (!Number.isFinite(value)) return range[0]
  return Math.min(range[1], Math.max(range[0], Math.round(value)))
}

/**
 * 给定窗口宽度与当前尺寸，算「右区还够 826 下限」时某维度最多能拖到多少。
 *
 * 右区 = 窗口宽 − 侧栏 − 2×分隔线 − 会话栏（右区关闭时没有这条约束，调用方传 `rightOpen=false`）。
 * 该值再与区间上限取小。
 * @param sizes - 当前尺寸。
 * @param viewportWidth - 窗口内宽（px）。
 * @param rightOpen - 右区是否展开（关闭时右区不吃宽，无余宽约束）。
 * @returns 允许的最大值（px）。
 */
export function maxAllowed(sizes: LayoutSizes, viewportWidth: number, rightOpen: boolean): number {
  if (!rightOpen) return Number.POSITIVE_INFINITY
  return viewportWidth - RIGHT_WIDTH - 2 * SEPARATOR_WIDTH
}

/**
 * 侧栏最大可拖值：受「右区 ≥ 826」与区间上限双重约束。
 * @param sizes - 当前尺寸。
 * @param viewportWidth - 窗口内宽。
 * @param rightOpen - 右区是否展开。
 * @returns 上限（px）。
 */
export function sidebarMax(
  sizes: LayoutSizes, viewportWidth: number, rightOpen: boolean, sidebarOccupies = true,
): number {
  // 悬浮态侧栏不占宽 ⇒ 它不跟右区抢宽度，只受区间上限约束。
  if (!sidebarOccupies) return RESIZE_LIMITS.sidebar[1]
  const budget = maxAllowed(sizes, viewportWidth, rightOpen) - sizes.conversation
  return Math.max(RESIZE_LIMITS.sidebar[0], Math.min(RESIZE_LIMITS.sidebar[1], budget))
}

/**
 * 会话栏最大可拖值：受「右区 ≥ 826」与区间上限双重约束。
 * @param sizes - 当前尺寸。
 * @param viewportWidth - 窗口内宽。
 * @param rightOpen - 右区是否展开。
 * @returns 上限（px）。
 */
export function conversationMax(
  sizes: LayoutSizes, viewportWidth: number, rightOpen: boolean, sidebarOccupies = true,
): number {
  // ⚠️ 预算只在侧栏**占宽**（钉住）时扣掉侧栏那 264：抽屉悬浮态侧栏是覆盖层、不占
  // 布局宽（sidebar-drawer 不变式 1），扣了会白丢 264px 拖拽区间（2026-12-19 实测：
  // 1728 窗未钉住时会话栏只能拖到 636，应到 760）。
  const budget = maxAllowed(sizes, viewportWidth, rightOpen) - (sidebarOccupies ? sizes.sidebar : 0)
  return Math.max(RESIZE_LIMITS.conversation[0], Math.min(RESIZE_LIMITS.conversation[1], budget))
}

/**
 * 把一个维度设成某个值（带区间 + 余宽保护）。
 * @param sizes - 当前尺寸。
 * @param key - 维度。
 * @param value - 目标值（px，可超出区间，会被夹）。
 * @param viewportWidth - 窗口内宽。
 * @param rightOpen - 右区是否展开。
 * @returns 新尺寸；值未变时返回同一引用。
 */
export function setSize(
  sizes: LayoutSizes,
  key: ResizeKey,
  value: number,
  viewportWidth: number,
  rightOpen: boolean,
  sidebarOccupies = true,
): LayoutSizes {
  let next: number
  if (key === 'sidebar') {
    next = clamp(value, [RESIZE_LIMITS.sidebar[0], sidebarMax(sizes, viewportWidth, rightOpen, sidebarOccupies)])
  } else if (key === 'conversation') {
    next = clamp(value, [RESIZE_LIMITS.conversation[0], conversationMax(sizes, viewportWidth, rightOpen, sidebarOccupies)])
  } else {
    next = clamp(value, RESIZE_LIMITS[key])
  }
  if (next === sizes[key]) return sizes
  return { ...sizes, [key]: next }
}

/**
 * 在一次拖拽中按位移（px）改一个维度。
 * @param sizes - 当前尺寸。
 * @param key - 维度。
 * @param delta - 位移（px）：向右 / 向下为正。
 * @param viewportWidth - 窗口内宽。
 * @param rightOpen - 右区是否展开。
 * @param sidebarOccupies - 侧栏是否占宽（钉住 = true；抽屉悬浮 = false）。
 * @returns 新尺寸。
 */
export function resizeBy(
  sizes: LayoutSizes,
  key: ResizeKey,
  delta: number,
  viewportWidth: number,
  rightOpen: boolean,
  sidebarOccupies = true,
): LayoutSizes {
  return setSize(sizes, key, sizes[key] + delta, viewportWidth, rightOpen, sidebarOccupies)
}

/**
 * 从持久化 / 外部输入重建尺寸（非法值逐字段回落初始值，并夹进区间）。
 * @param raw - 任意输入。
 * @param viewportWidth - 窗口内宽。
 * @param rightOpen - 右区是否展开。
 * @param sidebarOccupies - 侧栏是否占宽（钉住 = true；抽屉悬浮 = false）。**缩窗时**由 UI 传
 *   当前态 —— 不传会按「侧栏占 264」把会话栏多压 264（见 conversationMax）。
 * @returns 合法尺寸。
 */
export function restoreLayoutSizes(
  raw: unknown,
  viewportWidth: number,
  rightOpen: boolean,
  sidebarOccupies = true,
): LayoutSizes {
  if (typeof raw !== 'object' || raw === null) return INITIAL_LAYOUT_SIZES
  const r = raw as Record<string, unknown>
  const num = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)
  let sizes: LayoutSizes = {
    sidebar: clamp(num(r.sidebar, INITIAL_LAYOUT_SIZES.sidebar), RESIZE_LIMITS.sidebar),
    conversation: clamp(num(r.conversation, INITIAL_LAYOUT_SIZES.conversation), RESIZE_LIMITS.conversation),
    explorer: clamp(num(r.explorer, INITIAL_LAYOUT_SIZES.explorer), RESIZE_LIMITS.explorer),
    bottomPanel: clamp(num(r.bottomPanel, INITIAL_LAYOUT_SIZES.bottomPanel), RESIZE_LIMITS.bottomPanel),
  }
  // 先夹回区间，再用余宽保护再收一次（持久化回来的是老窗口宽时可能超）。
  // ⚠️ 顺序：**先 session 再 sidebar** —— 反过来会让 conversation 还是旧大值时把 sidebar
  // 压到 200（实测：1600 窗 restore conversation=760 时得 200/572 而不是 264/508）。
  sizes = setSize(sizes, 'conversation', sizes.conversation, viewportWidth, rightOpen, sidebarOccupies)
  sizes = setSize(sizes, 'sidebar', sizes.sidebar, viewportWidth, rightOpen, sidebarOccupies)
  return sizes
}
