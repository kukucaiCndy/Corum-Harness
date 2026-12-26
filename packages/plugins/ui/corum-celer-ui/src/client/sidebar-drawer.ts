/**
 * 侧栏**抽屉状态机**（`design.lib.pen` → `C · 框架 区域` ①④⑤ + ⑨-⑧）。
 *
 * ## 设计稿口径
 *
 * - ①④⑤：「侧栏 = 可钉住的抽屉：钉住则占位 264；未钉住则自动收起、鼠标移入拉出
 *   （**悬浮覆盖不重排**）—— 空间优先，只填槽位不重画」。
 * - ⑥ 侧栏组件：`btn-pin` 在抽屉头部右端；「钉住按钮两态（动作语义：图标 = 点击后
 *   会发生什么）」。
 * - ⑨-⑧：「侧栏收起后的入口按平台分：macOS 左上 76 被红绿灯占用 → 保留「悬浮 logo」
 *   （贴左缘、8px 热区悬停拉出，不占宽）；Win / Linux 左上空闲 → 用标题栏左上角 logo
 *   按钮（28×28，落在会话块内 x=8，点一下展开左侧栏）。**两种都不许在同一个帧里并存**」。
 *
 * ## 为什么是纯函数
 *
 * 抽屉的渲染层要真 DOM 命中区（8px 热区、`-webkit-app-region` 与 `no-drag` 的相互作用
 * ——旧壳 `AppFrame.tsx:2108-2112` 记着「drag 区吞掉全部鼠标事件、no-drag 打不穿」的
 * 实测坑），单测渲染不了。所以把**状态转移**收成纯函数，组件只做机械投影。
 *
 * ## 三条不变式（实现时当断言用）
 *
 * 1. **未钉住 = 不占宽度**：收起/拉出都是**悬浮覆盖**，会话栏宽度不变（508）——
 *    拉出时内容不重排。切到未钉住态时侧栏不参与布局。
 * 2. **入口按平台二选一，绝不并存**（⑨-⑧）：macOS = 悬浮 logo（热区触发）；
 *    Win/Linux = 标题栏左上角 logo 按钮（点击触发）。任何一帧只有一个入口。
 * 3. **钉住与悬停正交**：钉住时 hover 不改变任何东西（侧栏常驻）；未钉住时 hover
 *    只在「自动收起」与「拉出」之间切换，不写回钉住位。
 *
 * @module @corum/corum-celer-ui/client/sidebar-drawer
 */

/** 运行期平台（与 `window.corumDesktop.getPlatform()` / 官方 `getPlatform()` 同源）。 */
export type DrawerPlatform = 'darwin' | 'win32' | 'linux'

/** 抽屉状态。 */
export interface DrawerState {
  /** 用户是否钉住（钉住 = 占位 264；未钉住 = 自动收起、悬停拉出）。 */
  readonly pinned: boolean
  /**
   * 未钉住时抽屉是否被鼠标拉出（悬浮覆盖）。
   *
   * 钉住时恒为 false（不变式 3：钉住时 hover 不改变任何东西）。
   */
  readonly hoverOpen: boolean
}

/** 初始状态：钉住（设计稿 ① 是常态基准屏）。 */
export const INITIAL_DRAWER_STATE: DrawerState = { pinned: true, hoverOpen: false }

/** 侧栏在当前状态下是否**占布局宽度**（不变式 1：只有钉住才占）。 */
export function sidebarOccupiesWidth(state: DrawerState): boolean {
  return state.pinned
}

/** 侧栏当前是否可见（钉住常显；未钉住只在拉出时显）。 */
export function sidebarVisible(state: DrawerState): boolean {
  return state.pinned || state.hoverOpen
}

/**
 * 切换钉住（设计稿 ⑥：`btn-pin` 两态，图标 = 点击后会发生什么）。
 *
 * 取消钉住时**同时收起**——否则会停在「未钉住但展开」的中间态（设计稿没有这个态）。
 * @param state - 当前状态。
 * @returns 新状态。
 */
export function togglePin(state: DrawerState): DrawerState {
  if (state.pinned) return { pinned: false, hoverOpen: false }
  return { pinned: true, hoverOpen: false }
}

/** 显式钉住。 */
export function pin(state: DrawerState): DrawerState {
  if (state.pinned) return state
  return { pinned: true, hoverOpen: false }
}

/** 显式取消钉住（收起）。 */
export function unpin(state: DrawerState): DrawerState {
  if (!state.pinned) return state
  return { pinned: false, hoverOpen: false }
}

/**
 * 鼠标移入 8px 热区 / 抽屉本体（仅未钉住时有效）。
 *
 * 不变式 3：钉住时 hover 不改变任何东西 ⇒ 返回同一引用。
 * @param state - 当前状态。
 * @returns 新状态。
 */
export function hoverEnter(state: DrawerState): DrawerState {
  if (state.pinned || state.hoverOpen) return state
  return { ...state, hoverOpen: true }
}

/**
 * 鼠标移出抽屉（仅未钉住时有效）。
 *
 * 钉住时返回同一引用（不变式 3）。
 * @param state - 当前状态。
 * @returns 新状态。
 */
export function hoverLeave(state: DrawerState): DrawerState {
  if (state.pinned || !state.hoverOpen) return state
  return { ...state, hoverOpen: false }
}

/**
 * 收起入口的形态（⑨-⑧：两种**绝不并存**）。
 *
 * - `hover-logo`：macOS —— 左上 76 被红绿灯占用，悬浮 logo 贴左缘、8px 热区悬停拉出、
 *   不占宽。
 * - `titlebar-logo-button`：Win/Linux —— 左上空闲，标题栏左上角 logo 按钮 28×28，
 *   落在会话块内 x=8，点一下展开。
 * - `none`：侧栏正钉住着，不需要收起入口。
 */
export type CollapseEntryKind = 'hover-logo' | 'titlebar-logo-button' | 'none'

/**
 * 当前状态下应渲染哪种收起入口（不变式 2 的唯一判据）。
 * @param state - 抽屉状态。
 * @param platform - 运行期平台。
 * @returns 入口形态。
 */
export function collapseEntryKind(state: DrawerState, platform: DrawerPlatform): CollapseEntryKind {
  // 钉住时侧栏常驻，不存在「收起入口」。
  if (state.pinned) return 'none'
  return platform === 'darwin' ? 'hover-logo' : 'titlebar-logo-button'
}

/**
 * 入口是否由**悬停**触发（macOS 悬浮 logo = 是；Win/Linux 按钮 = 否，点一下）。
 * @param kind - 入口形态。
 * @returns 悬停触发则 true。
 */
export function entryIsHoverTriggered(kind: CollapseEntryKind): boolean {
  return kind === 'hover-logo'
}

/**
 * Win/Linux 的 logo 按钮点击：展开侧栏 = **钉住**（⑨-⑧「点一下展开左侧栏」）。
 *
 * 语义上与 macOS 的悬停拉出不同：按钮是显式动作，点了就是常驻；macOS 的热区只是
 * 临时拉出、移开就收。故这里走 `pin` 而非 `hoverEnter`。
 * @param state - 当前状态。
 * @returns 新状态。
 */
export function clickCollapseEntry(state: DrawerState): DrawerState {
  return pin(state)
}
