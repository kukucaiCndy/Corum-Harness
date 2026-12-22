/**
 * 底部面板 tab 组的**纯状态机**（2026-12-19 抽出来供单测守卫）。
 *
 * ## 为什么单独一个文件
 *
 * 设计稿 `design.lib.pen` ⑧ / ⑦ 面板容器 6 条要求底部面板是**独立的一组 tab**
 * （终端 / 输出 / 问题），并且：
 *
 * - ④ 它**只属于「工作区」这一个面板**：切到别的面板时整体收起，切回工作区时
 *   **恢复原来的高度与 tab 选择（状态保留、不重置、不重开）**。
 * - ⑥ 面板高度契约：工作区 = 上部面板 fill + 1px + 底部面板 150；其它面板满高 960、
 *   底部面板不出现。
 *
 * 「切走再切回不丢状态」这条判据**不能**靠渲染树测：本仓组件测试工具链只有
 * `renderToStaticMarkup`，而 BottomPanel 挂真 xterm.js（`Terminal` / `FitAddon` /
 * `ResizeObserver` / `ctx.remote.$on`），单测里渲染不了。所以状态转移收成纯函数，
 * 组件只做 `{...panelTabsState}` 式的机械投影——属性来源只有这一处，单测就是该
 * DOM 契约的守卫（与 `corum-ide-sidebar-ui/tests/session-row-identity.spec.ts` 同手法）。
 *
 * ## 三条不变式（实现时当断言用）
 *
 * 1. **tab 选择是「工作区状态」**，不是「面板状态」——它随底部面板的显隐一起被
 *    挂起/恢复，切到设置/测试中心/浏览器再回来必须还是原来那个 tab。
 * 2. **收起 ≠ 卸载**：切走时 tab 选择与高度只被标记为挂起（`suspended`），不重置、
 *    不重开终端会话（重开 = 丢 shell 上下文）。
 * 3. **tab 集合是封闭的**：`terminal` / `output` / `problems` 三个内建；插件要加
 *    tab 走注册（后续阶段），本函数只认已注册的 id。
 *
 * @module @corum/corum-ide-panel-bottom-ui/client/panel-tabs
 */

/** 底部面板的 tab 标识（封闭集合；顺序即 tab 条从左到右的顺序）。 */
export const PANEL_TAB_IDS = ['terminal', 'output', 'problems'] as const

/** 单个 tab 的 id。 */
export type PanelTabId = (typeof PANEL_TAB_IDS)[number]

/** tab 的展示文案（设计稿 ⑧ slot-hint「tabs（终端 / 输出 / 问题 + 动作）」）。 */
export const PANEL_TAB_LABELS: Readonly<Record<PanelTabId, string>> = {
  terminal: '终端',
  output: '输出',
  problems: '问题',
}

/**
 * 底部面板的状态（**工作区状态**——切面板时整体挂起，不重置）。
 */
export interface PanelTabsState {
  /** 当前选中的 tab。 */
  readonly active: PanelTabId
  /**
   * 是否被挂起（切到非「工作区」面板时为 true）。
   *
   * 挂起 = 面板不渲染、但 `active` 与 `height` 原样留着（不变式 2）。
   */
  readonly suspended: boolean
  /**
   * 底部面板高度（px）。设计稿 ⑧ = 150；用户可拖（见 {@link clampPanelHeight}）。
   * 挂起时**保留**——切回工作区恢复原高度（不变式 1）。
   */
  readonly height: number
}

/** 设计稿 ⑧ 的底部面板高度（px）。 */
export const PANEL_HEIGHT_DEFAULT = 150

/** 底部面板高度下限（px）：再矮 tab 条 26 + 内容就没了。 */
export const PANEL_HEIGHT_MIN = 96

/** 底部面板高度上限（px）：不吃掉上部面板的可用面（设计稿 ⑥ 上部 fill）。 */
export const PANEL_HEIGHT_MAX = 520

/** 初始状态：终端 tab、展开、150 高。 */
export const INITIAL_PANEL_TABS_STATE: PanelTabsState = {
  active: 'terminal',
  suspended: false,
  height: PANEL_HEIGHT_DEFAULT,
}

/**
 * 是否是已注册的 tab id（封闭集合判据）。
 * @param value - 待判定的值（可能来自持久化 / 外部输入）。
 * @returns 是 {@link PanelTabId} 则返回 true。
 */
export function isPanelTabId(value: unknown): value is PanelTabId {
  return typeof value === 'string' && (PANEL_TAB_IDS as readonly string[]).includes(value)
}

/**
 * 把任意输入收敛成合法高度（拖拽 / 持久化读回都走这里）。
 *
 * 非有限数（NaN / Infinity）回落默认值——**不**回落下限：持久化里的脏值不该
 * 让面板莫名变矮，回落默认才是「看起来没坏」。
 * @param value - 待收敛的高度。
 * @returns 落在 [MIN, MAX] 内的整数高度。
 */
export function clampPanelHeight(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return PANEL_HEIGHT_DEFAULT
  return Math.min(PANEL_HEIGHT_MAX, Math.max(PANEL_HEIGHT_MIN, Math.round(value)))
}

/**
 * 选中一个 tab（不变式 3：只认已注册 id）。
 *
 * 已挂起时**允许**改选择——挂起只冻结渲染，不冻结状态；这样「切到设置 → 从设置里
 * 触发一个问题跳转 → 切回工作区」能落在正确的 tab 上。
 * @param state - 当前状态。
 * @param id - 目标 tab。
 * @returns 新状态；id 非法时**原样返回**同一个引用（便于 `===` 判等）。
 */
export function selectPanelTab(state: PanelTabsState, id: unknown): PanelTabsState {
  if (!isPanelTabId(id) || id === state.active) return state
  return { ...state, active: id }
}

/**
 * 调整高度（拖拽 sash）。
 * @param state - 当前状态。
 * @param height - 目标高度（px）。
 * @returns 新状态；高度未变时原样返回同一个引用。
 */
export function resizePanel(state: PanelTabsState, height: unknown): PanelTabsState {
  const next = clampPanelHeight(height)
  if (next === state.height) return state
  return { ...state, height: next }
}

/**
 * 切到某个面板时调用：只有「工作区」保留底部面板，其余一律挂起（设计稿 ⑦-④）。
 *
 * **只挂起、不重置**（不变式 2）：`active` 与 `height` 原样保留。
 * @param state - 当前状态。
 * @param panelId - 目标面板 id（`workspace` = 工作区）。
 * @returns 新状态；状态未变时原样返回同一个引用。
 */
export function onPanelSwitch(state: PanelTabsState, panelId: string): PanelTabsState {
  const shouldSuspend = panelId !== 'workspace'
  if (shouldSuspend === state.suspended) return state
  return { ...state, suspended: shouldSuspend }
}

/**
 * 从持久化 / 外部输入重建状态（**不**接受 `suspended`：显隐永远由当前面板决定，
 * 不从存储恢复——否则「上次停在设置」会让底部面板一启动就是收起的）。
 * @param raw - 持久化读回的任意值。
 * @returns 合法状态；任何字段非法都逐字段回落初始值。
 */
export function restorePanelTabsState(raw: unknown): PanelTabsState {
  if (typeof raw !== 'object' || raw === null) return INITIAL_PANEL_TABS_STATE
  const record = raw as Record<string, unknown>
  return {
    active: isPanelTabId(record.active) ? record.active : INITIAL_PANEL_TABS_STATE.active,
    suspended: false,
    height: clampPanelHeight(record.height),
  }
}
