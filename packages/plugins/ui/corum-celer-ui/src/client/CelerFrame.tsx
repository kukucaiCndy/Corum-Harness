/**
 * Celer 壳的整窗骨架（`design.lib.pen` → `C · 框架 区域` ①–⑨，1:1 还原）。
 *
 * ## 整窗结构（设计稿 l3ZmF / UektP / Z8O9M1）
 *
 * ```
 * macOS   标题栏 40 │ 统一标题栏 264 │1│ 会话块 508 │1│ 右块 826 = TAB 条(+8) + 拖动留白 + 面板开关 28×28
 *         body 960  │ 侧栏 264 │1│ 会话栏 508 │1│ 右区 826 = 面板内容 809 + 1px + 底部面板 150
 * Win/Linux 侧栏 264 从 y=0 顶到窗口底（跨过标题栏）；标题栏 + body 从 x=265 起（1335 宽）：
 *         标题栏 40 │ 会话块 508 │1│ 右块 余宽（TAB 条 + 拖动留白 + 面板开关 + 窗口三键 138）
 * ```
 *
 * ## 与旧壳的三条根本差别
 *
 * 1. **固定块，不是网格**：块宽是像素常数（264/508/826），窗口 minWidth = 1600。
 *   区块宽度余量给右区（⑨-⑤「右区（编辑器，余宽）」）：窗口 > 1600 时右区吃满右缘。
 * 2. **侧栏是抽屉**：钉住占 264；未钉住 8px 热区悬停拉出（悬浮覆盖不重排）。
 * 3. **右区只有一种容器**：TAB 面板（⑦ 六条）。
 *
 * ## 面板 TAB 条（设计稿 MLDq4）
 *
 * 在标题栏右块内、**从右区左缘 +8 起**（⑨-⑤：tab 永远与编辑器左边缘对齐）：
 * `tab 工作区（选中 74×28）+ tab 测试中心（86×28）+ tab 浏览器（74×28）+ tab-add 26×26`。
 *
 * ## 平台 Chrome（⑨ ④ 条 · ⑨-⑦ 互斥）
 *
 * - macOS：`hiddenInset` 保留系统红绿灯（在左 264 块内，无额外占位）；
 *   收起入口 = 悬浮 logo（贴左缘、8px 热区悬停拉出、不占宽）。
 * - Win/Linux：`titleBarStyle: 'hidden'` 移除了原生栏 → 渲染层自绘三键 46×40×3
 *   （关闭 hover `#E81123`）；收起入口 = 标题栏左上角 logo 按钮（28×28，x=8）。
 *   两种 chrome **绝不同框**。
 *
 * @module @corum/corum-celer-ui/client/CelerFrame
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { ArrowLeft, Minus, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, Plus, Search, Square, X } from 'lucide-react'
import {
  BODY_HEIGHT, PANEL_TOGGLE, RIGHT_WIDTH,
  SEPARATOR_WIDTH, SIDEBAR_HOTZONE_WIDTH, TAB_STRIP_OFFSET, TITLEBAR_HEIGHT,
} from './geometry.ts'
import {
  INITIAL_DRAWER_STATE, clickCollapseEntry, collapseEntryKind, entryIsHoverTriggered,
  hoverEnter, hoverLeave, pin, sidebarOccupiesWidth, sidebarVisible, togglePin,
  type DrawerPlatform, type DrawerState,
} from './sidebar-drawer.ts'
import {
  INITIAL_PANEL_TABS_STATE, PANEL_TAB_IDS, PANEL_TAB_LABELS, onPanelSwitch,
  selectPanelTab, type PanelTabsState,
} from './panel-tabs.ts'
import {
  INITIAL_LAYOUT_SIZES, restoreLayoutSizes, setSize, type LayoutSizes, type ResizeKey,
} from './layout-resize.ts'
import { PanelContainer } from './PanelContainer.tsx'
import { ResizeHandle } from './ResizeHandle.tsx'
import { CelerBrandHead, CelerSidebar, DESIGN_SIDEBAR_DATA } from './CelerSidebar.tsx'
import type { CelerUpdateState, SidebarActions, SidebarData } from './CelerSidebar.tsx'
import { CelerMark } from './CelerMark.tsx'
import type { PanelId, PanelRegistryState } from './panel-registry.ts'
import { bgGradientCss } from './tokens.ts'
import css from './CelerFrame.module.css'
import { SplitSecondaryPane } from './SplitSecondaryPane.tsx'
import {
  SPLIT_CLOSED, SPLIT_DIVIDER, SPLIT_SECONDARY_DEFAULT, SPLIT_SNAP_CLOSE,
  clampSplitSecondary, composerTierOf, isNarrowSplit, nextPeerOf,
  type SplitPaneStore,
} from './split-pane.ts'

/** 关栏快照（稳定引用；uSES 的 getSnapshot 必须稳定）。 */
const SPLIT_CLOSED_STATE = SPLIT_CLOSED

/** 副栏宽夹取（把「会话块 + 分隔条」当总量算，见 `clampSplitSecondary`）。 */
function clampedSplitOf(blockWidth: number, want: number): number {
  return clampSplitSecondary(blockWidth, want)
}

/**
 * 桌面桥的窗口控制面（红线 3：局部窄化，不 declare global）。
 *
 * 只有 Win/Linux 用得到 —— 那两个平台是 `titleBarStyle: 'hidden'`，原生栏被移除，
 * 渲染层自绘三键（设计稿 ⑨-b / xEeb8 46×40）。macOS 用系统红绿灯（⑨-a）。
 */
interface WindowControlBridge {
  getPlatform?: () => 'darwin' | 'linux' | 'win32'
  minimizeWindow?: () => void
  toggleMaximizeWindow?: () => void
  closeWindow?: () => void
  isMaximized?: () => Promise<boolean>
  onMaximizeChange?: (callback: (maximized: boolean) => void) => () => void
}

/** 读桌面桥（非桌面 / SSR 返回 undefined）。 */
function readWindowBridge(): WindowControlBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { corumDesktop?: WindowControlBridge }).corumDesktop
}

/** CelerFrame 的注入面。 */
export interface CelerFrameProps {
  /** 运行期平台（决定收起入口形态与窗口 chrome，⑨-⑧ / ⑨-⑦）。 */
  readonly platform: DrawerPlatform
  /** 面板注册表状态快照（**必须**由 `useSyncExternalStore` 订阅，否则 open/close 不重渲染）。 */
  readonly panels: PanelRegistryState
  /** 打开 / 聚焦一个面板。 */
  readonly onOpenPanel: (id: PanelId) => void
  /** 关掉一个面板。 */
  readonly onClosePanel: (id: PanelId) => void
  /** 渲染面板内容（工作区 / 消息中心 / 测试中心 / 浏览器）。 */
  readonly renderPanel: (id: PanelId) => ReactNode
  /** 会话分栏状态源（红线 1：跨 bundle 共享面 = cordis 服务面提供的同一实例）。 */
  readonly splitPane?: SplitPaneStore | undefined
  /** 跨 bundle 槽渲染面（`SessionScopeOverride` + `SlotView`，来自 `uiRenderer` 服务）。 */
  readonly scopedSlots?: { SessionScopeOverride?: unknown; SlotView?: unknown } | undefined
  /**
   * 记忆归档（取片台）槽 occupant（`corum.distill`）。挂在常驻零尺寸容器里 ——
   * `LightTable` 自己是 `position: fixed` 的 portal（`document.body`），只要 occupant
   * 挂载即可显示，不占任何布局（设计源 `AI 会话.pen` → `q2El6` / `OklNo`）。
   */
  readonly distillArchive?: ReactNode
  /**
   * 副栏切换器的数据面（父会话的直接子会话目录；设计稿 `Ey88X` C 板「最多两栏，
   * 并行靠换人」）。由 root 注入面提供（读 `sessions.list` 的 `subagentCatalog`）。
   */
  readonly readSubagentPeers?: ((parentId: string) => readonly { id: string; title: string; running: boolean }[]) | undefined
  /** 订阅会话列表变更（切换器名单保鲜）。 */
  readonly subscribeSessionList?: ((listener: () => void) => () => void) | undefined
  /** 当前（主栏）会话 id —— 切换器的「并行子 Agent」都挂在它下面。 */
  readonly currentSessionId?: string | undefined
  /**
   * 标题栏左块（macOS：264 侧栏宽内，系统红绿灯自己画在上面；Win/Linux：不渲染，
   * 那块区域被 264 侧栏整列占据）。
   */
  readonly titlebarLeft?: ReactNode
  /**
   * 未读消息数（决定收起态 C logo 右上角的未读圆点，设计稿 `pl3Te`）。
   * 缺省取设计稿示例（`DESIGN_SIDEBAR_DATA.foot.unread`）。**0 时不显示圆点** ——
   * 用户要求：只有有消息才出现，否则就是正常 C 图标。
   */
  readonly unread?: number
  /**
   * 侧栏数据（真实会话 / 工作区）。缺省回落设计稿示例数据 —— 只有壳层没接上
   * `sessions` 服务时才走这条路径（单测与静态态用）。
   */
  readonly sidebarData?: SidebarData | undefined
  /** 点「新会话」（缺省不可点，保持设计稿静态态）。 */
  readonly onNewSession?: (() => void) | undefined
  /** 点会话行 → 切到该会话（缺省不可点）。 */
  readonly onSelectSession?: ((id: string) => void) | undefined
  /** 侧栏工作区动作面（展开/收起、新建/重命名/移除工作区、排序）。 */
  readonly sidebarActions?: SidebarActions | undefined
  /**
   * 打开设置中心并直接落到指定 section（用户菜单「账户与用量」/「升级 PRO」）。
   * 与 `onOpenSettings`（无参，落到默认页）并列。
   */
  readonly onOpenSettingsSection?: ((section: string) => void) | undefined
  /** 读 updateChecker 快照（`updateChecker/getUpdateState`；缺席/失败返回 undefined）。 */
  readonly getUpdateState?: (() => Promise<CelerUpdateState | undefined>) | undefined
  /** 触发一次更新检查（`updateChecker/check`）。 */
  readonly checkForUpdates?: (() => Promise<CelerUpdateState | undefined>) | undefined
  /** 重启安装已下载的更新（桌面桥 IPC）。 */
  readonly installUpdate?: ((path: string) => Promise<{ ok: boolean; error?: string }>) | undefined
  /** 读 `session/list` 的 RPC 返回值（用量统计弹窗的数据面；缺席按不可用降级）。 */
  readonly loadUsageRows?: (() => Promise<unknown>) | undefined
  /**
   * 会话栏内容（`conversation` 槽的渲染结果）。
   *
   * 缺省时渲染设计稿的居中 slot-hint（框架阶段形态）。接上 conversation fork 后
   * 由壳层传真实对话视图进来。
   */
  readonly conversation?: ReactNode
  /**
   * 会话顶栏段（`corum.titlebar.session` 槽 occupant，高 44）。
   *
   * 设计源 `AI 会话.pen` → `pg00524`「会话顶栏」裁决：顶栏**只留会话标题 + 右侧
   * 轨迹按钮**（胶囊 / chevron / 下拉浮层整套移除），子 Agent 走面包屑。
   * occupant 由 `@corum/corum-ui-conversation` 的 `ConversationSessionHeader` 提供。
   * 缺省不渲染该带子（无会话时不占位）。
   */
  readonly sessionHeader?: ReactNode
}

/**
 * Celer 整窗骨架。
 * @param props - 见 {@link CelerFrameProps}。
 * @returns 骨架元素树。
 */
export function CelerFrame({
  platform, panels, onOpenPanel, onClosePanel, renderPanel, titlebarLeft, splitPane, scopedSlots, distillArchive,
  readSubagentPeers, currentSessionId, subscribeSessionList,
  unread = DESIGN_SIDEBAR_DATA.foot.unread,
  sidebarData = DESIGN_SIDEBAR_DATA, onNewSession, onSelectSession, sidebarActions, conversation,
  sessionHeader,
  onOpenSettingsSection, getUpdateState, checkForUpdates, installUpdate, loadUsageRows,
}: CelerFrameProps): ReactElement {
  const [drawer, setDrawer] = useState<DrawerState>(INITIAL_DRAWER_STATE)
  const [tabs, setTabs] = useState<PanelTabsState>(INITIAL_PANEL_TABS_STATE)
  // 右区默认**不展开** —— 用户 2026-12-25 拍板（AI 会话 1:1 复刻开发计划 §5 决策 1）：
  // 「骨架是右侧展开形态，开发时**默认右侧不展开时是当前设计稿的宽度**（会话块 1335 =
  // 508 + 1 + 826），展开后是骨架给出的宽度（508 + 右区 826）」。`AI 会话.pen` 的
  // 会话交互整页（J0yqo / lCH25）全是 1335 会话块 —— 不展开才是设计稿的主形态。
  // 展开仍可点标题栏右端的「展开面板」按钮（.panelToggle）。
  const [rightOpen, setRightOpen] = useState(false)


  const [pickerOpen, setPickerOpen] = useState(false)
  const [maximized, setMaximized] = useState(false)
  const hoverTimer = useRef<number | null>(null)
  // 可拖宽度（用户 2026-12-19 裁决）：侧栏 / 会话栏 / 资源管理器 / 底部面板，各自有
  // min–max 区间 + 右区 ≥826 的余宽保护（见 layout-resize.ts）。
  const [sizes, setSizes] = useState<LayoutSizes>(INITIAL_LAYOUT_SIZES)
  // 拖拽起点：按下时记下「当时的尺寸」，拖拽中按「起点 + 累计位移」算新值（不累加 delta，
  // 否则夹到下限后回拖会「粘」住——实测坑）。
  const dragStart = useRef<{ key: ResizeKey; size: number } | null>(null)
  // 视口宽（拖动时按当前窗口宽做余宽保护）。
  const viewportW = useRef(typeof window === 'undefined' ? 1600 : window.innerWidth)

  // Win/Linux 自绘三键：最大化态换图标（设计稿 ⑨ ② 条「Windows 最大化后中间键变还原图标」），
  // 经 preload 桥订阅主进程的 maximize 事件。macOS 没有三键（⑨-⑦ 平台 chrome 互斥）。
  useEffect(() => {
    if (platform === 'darwin') return undefined
    const bridge = readWindowBridge()
    if (bridge?.onMaximizeChange === undefined) return undefined
    void bridge.isMaximized?.().then((value) => { setMaximized(value) }).catch(() => { /* 查询失败保持默认 */ })
    return bridge.onMaximizeChange((value) => { setMaximized(value) })
  }, [platform])

  // ⑦-④：底部面板只属于「工作区」面板 —— 切走整体收起，切回恢复（状态保留）。
  //
  // ⚠️ 空态（`active === null`，⑦-③）**也必须收起**：空态没有任何面板在显示，
  // 底部面板没有宿主。传 `''`（不是任何面板 id）让 onPanelSwitch 判为「非工作区」。
  // 早先写 `panels.active ?? 'workspace'` 会把空态当成工作区 ⇒ 底部面板赖着不走
  // （2026-12-19 实测）。
  const activePanelId = panels.active ?? ''
  useEffect(() => {
    setTabs(prev => onPanelSwitch(prev, activePanelId))
  }, [activePanelId])

  /**
   * 面板注册表「新增打开」⇒ 右区自动展开。
   *
   * 设计稿的轨迹按钮（vfglL「动作 = 点击 toggle 右侧区域显隐」）与侧栏「设置」入口
   * 都是**先在注册表里 open 面板**、再由 CelerFrame 的本地 `rightOpen` 决定右区是否
   * 占位。右区收起时点轨迹按钮：tab 进了 open、active 也变了，但 rightOpen 还是 false
   * ⇒ 面板看不见（2026-12-25 实测：btnActive=true、rightOpen=false、panel 无 DOM）。
   *
   * 判据只认 **open 列表变长**（新增一个面板）：用户手动点「收起面板」只置
   * rightOpen=false，不改 open 列表 ⇒ 不会被这条 effect 重新弹开（不打架）。
   */
  const prevOpenRef = useRef<readonly PanelId[]>(panels.open)
  useEffect(() => {
    const prev = prevOpenRef.current
    const grew = panels.open.length > prev.length
    prevOpenRef.current = panels.open
    if (grew && panels.open.length > 0) setRightOpen(true)
  }, [panels.open])

  /* ── 会话分栏（设计源 `AI 会话.pen` → Ey88X）──────────────────────────── */
  const splitState = useSyncExternalStore(
    useCallback((listener: () => void) => splitPane?.subscribe(listener) ?? (() => {}), [splitPane]),
    () => splitPane?.getSnapshot() ?? SPLIT_CLOSED_STATE,
  )
  const [secondaryWidth, setSecondaryWidth] = useState(SPLIT_SECONDARY_DEFAULT)
  /**
   * 会话块**实测**宽度（不是 `sizes.conversation` 的规划值）：
   * 右区关闭时 `<main>` 是 flex 吃余宽（无显式 width），规划值 ≠ 实际宽度 ——
   * 用规划值夹取会把副栏夹成 0（:9333 实测副栏 1px）。用 ResizeObserver 读实际宽。
   */
  const conversationRef = useRef<HTMLElement>(null)
  const [blockWidth, setBlockWidth] = useState(0)
  useEffect(() => {
    const el = conversationRef.current
    if (el === null) return undefined
    const publish = (): void => { setBlockWidth(Math.round(el.getBoundingClientRect().width)) }
    publish()
    const observer = new ResizeObserver(publish)
    observer.observe(el)
    return () => { observer.disconnect() }
  }, [])
  const splitOpen = splitState.open && splitState.sessionId !== undefined
  const clampedSecondary = blockWidth === 0
    ? SPLIT_SECONDARY_DEFAULT
    : clampedSplitOf(blockWidth, secondaryWidth)
  /**
   * 主栏宽度 → 输入卡档位（设计稿 `Ey88X` D 板 + `uu2qo`：主栏被拖窄时 720 → 620 →
   * 520 精简三档）。分栏时主栏 = 块宽 − 分隔 − 副栏。
   */
  /** 并行子 Agent 名单（切换器用；开栏时按父会话读一次）。 */
  const [subagentPeers, setSubagentPeers] = useState<readonly { id: string; title: string; running: boolean }[]>([])
  useEffect(() => {
    if (!splitOpen || currentSessionId === undefined || readSubagentPeers === undefined) {
      setSubagentPeers([])
      return undefined
    }
    const publish = (): void => {
      const next = readSubagentPeers(currentSessionId)
      setSubagentPeers(prev => JSON.stringify(prev) === JSON.stringify(next) ? prev : next)
    }
    publish()
    return subscribeSessionList?.(publish)
  }, [splitOpen, currentSessionId, readSubagentPeers, subscribeSessionList, splitState.sessionId])

  /**
   * 窄窗降级（设计稿 `Ey88X` P6.10：<1200 不并排）：会话块窄到放不下两栏时**不硬挤**
   * —— 单栏显示子会话（D5 G 板：44 顶栏面包屑 + 只读说明行）；否则副栏会被夹成 0 宽
   * （右区打开时会话块 508，实测挤出来主栏 499 + 副栏 0）。
   */
  const narrowSplit = splitOpen && isNarrowSplit(blockWidth)
  const sideBySide = splitOpen && !narrowSplit
  /**
   * 窄窗 G 板「返回」钮：点击 = 关闭窄窗子会话视图回父会话，**不销毁副栏状态**
   * （store 保持打开、副栏会话组件仍挂载；回到并排 / 换人 / 合栏自动复位）。
   */
  const [narrowDismissedId, setNarrowDismissedId] = useState<string | undefined>(undefined)
  const narrowChildHidden = narrowSplit
    && narrowDismissedId !== undefined
    && narrowDismissedId === splitState.sessionId
  const splitNarrow = narrowSplit && !narrowChildHidden
  useEffect(() => {
    if (!splitOpen || !narrowSplit) setNarrowDismissedId(undefined)
  }, [splitOpen, narrowSplit])
  // 再点卡片（store `open` 强制广播新快照）⇒ 窄窗「返回」后重新拉出子会话视图。
  useEffect(() => { setNarrowDismissedId(undefined) }, [splitState])
  /**
   * 开栏 / 合栏动效（设计稿 `Ey88X` P6.8 / D11 定稿）：
   * - 开栏 220ms `cubic-bezier(.16, 1, .3, 1)`：副栏宽度 0 → 目标宽（主栏 flex 余量
   *   同曲线同步插值，不再瞬时跳变）；
   * - 合栏 180ms `cubic-bezier(.4, 0, 1, 1)`：**保留副栏组件实例不卸载**（含内容的
   *   DOM 容器 `translateX(0 → 100%)` + 淡出 + 宽度收到 0，主栏同曲线同步插值），
   *   180ms 后才真正卸载。
   */
  const [opening, setOpening] = useState(false)
  const [closing, setClosing] = useState<{
    readonly sessionId: string
    readonly title: string
    readonly mode: 'stream' | 'trajectory'
    readonly width: number
  } | undefined>(undefined)
  const lastOpenSplit = useRef<{
    readonly sessionId: string
    readonly title: string
    readonly mode: 'stream' | 'trajectory'
  } | undefined>(undefined)
  const prevSplitOpen = useRef(false)
  const splitWidthRef = useRef(clampedSecondary)
  splitWidthRef.current = clampedSecondary
  // 保持「最后一次打开的副栏信息」新鲜（换人 / 切二态时不重播开栏动效）。
  useEffect(() => {
    if (!splitOpen || splitState.sessionId === undefined) return
    lastOpenSplit.current = {
      sessionId: splitState.sessionId,
      title: splitState.title,
      mode: splitState.mode,
    }
  }, [splitOpen, splitState.sessionId, splitState.title, splitState.mode])
  useEffect(() => {
    if (splitOpen) {
      setClosing(undefined)
      if (!prevSplitOpen.current) {
        prevSplitOpen.current = true
        setOpening(true)
        const timer = window.setTimeout(() => { setOpening(false) }, 220)
        return () => { window.clearTimeout(timer) }
      }
      return undefined
    }
    prevSplitOpen.current = false
    const last = lastOpenSplit.current
    if (last === undefined) return undefined
    lastOpenSplit.current = undefined
    setClosing({ ...last, width: splitWidthRef.current })
    const timer = window.setTimeout(() => { setClosing(undefined) }, 180)
    return () => { window.clearTimeout(timer) }
  }, [splitOpen])
  const mainPaneWidth = sideBySide ? blockWidth - SPLIT_DIVIDER - clampedSecondary : blockWidth
  const composerTier = composerTierOf(mainPaneWidth)
  /**
   * 分栏快捷键（设计稿 `Ey88X` P6.9：Esc 合栏；`Cmd+\` 开合；`Option+←/→` 切换并行
   * 子 Agent；`Cmd+1/2` 聚焦主/副栏）。
   *
   * 修饰键统一 `metaKey || ctrlKey`（macOS 是 Cmd、win/linux 是 Ctrl —— 三平台同一实现，
   * 不做平台分支）；`Option` = `altKey`。
   */
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const mod = event.metaKey || event.ctrlKey
      // Cmd+\ 开合（闭合时优先重开上一次的子会话，否则用并行名单第一个）。
      if (mod && !event.altKey && (event.code === 'Backslash' || event.key === '\\')) {
        event.preventDefault()
        splitPane?.toggle(subagentPeers[0] === undefined
          ? undefined
          : { sessionId: subagentPeers[0].id, title: subagentPeers[0].title })
        return
      }
      if (!splitOpen) return
      // Esc 合栏。
      if (event.key === 'Escape') {
        splitPane?.close()
        return
      }
      // Cmd+1 / Cmd+2：聚焦主栏 / 副栏。
      if (mod && !event.altKey && (event.key === '1' || event.key === '2')) {
        event.preventDefault()
        const selector = event.key === '1' ? '[data-celer-split-main]' : '[data-celer-split-pane]'
        const target = document.querySelector<HTMLElement>(selector)
        target?.focus({ preventScroll: true })
        return
      }
      // Option+←/→：在并行子 Agent 之间切换（替换副栏内容，不开第三栏）。
      if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        if (subagentPeers.length < 2) return
        const next = nextPeerOf(subagentPeers, splitState.sessionId, event.key === 'ArrowRight' ? 1 : -1)
        if (next === undefined) return
        event.preventDefault()
        splitPane?.open(next.id, next.title)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey) }
  }, [splitOpen, splitPane, splitState.sessionId, subagentPeers])
  /**
   * 吸附合栏预览（设计稿 `Ey88X` E 板）：拖到「副栏宽 < 380」时进入预览 ——
   * 分隔条转靛蓝、副栏压到 45% 透明、浮出「松手即合栏」；**松手才真合**。
   */
  const snapPreview = splitOpen && !narrowSplit && clampedSecondary < SPLIT_SNAP_CLOSE
  const onSplitDragStart = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = clampedSecondary
    const onMove = (move: PointerEvent): void => {
      // 分隔条左移 ⇒ 副栏变宽（副栏在右）。
      setSecondaryWidth(startWidth - (move.clientX - startX))
    }
    const onUp = (move: PointerEvent): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      // 松手时副栏仍在吸附区内 ⇒ 合栏（合栏后主栏复原满宽）。
      const released = startWidth - (move.clientX - startX)
      if (released < SPLIT_SNAP_CLOSE) splitPane?.close()
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }, [clampedSecondary, splitPane])

  const occupies = sidebarOccupiesWidth(drawer)
  const visible = sidebarVisible(drawer)
  const entryKind = collapseEntryKind(drawer, platform)

  // 视口宽 + **缩窗 / 钉住伸缩后的重新夹取**：拖宽某块后把窗口缩小（或把抽屉从「悬浮
  // 不占宽」钉成「占 264」），若不重夹，右区会被 flex 压到 826 下限之下（几何不变式
  // ⑨-⑤ 被静默打破，且没有任何 UI 提示）。两处都收成同一句 restoreLayoutSizes。
  useEffect(() => {
    const onResizeViewport = (): void => {
      viewportW.current = window.innerWidth
      setSizes(prev => restoreLayoutSizes(prev, window.innerWidth, rightOpen, occupies))
    }
    window.addEventListener('resize', onResizeViewport)
    return () => { window.removeEventListener('resize', onResizeViewport) }
  }, [rightOpen, occupies])
  useEffect(() => {
    setSizes(prev => restoreLayoutSizes(prev, viewportW.current, rightOpen, occupies))
  }, [rightOpen, occupies])

  // 抽屉的悬停开合：触发面是「C logo 图标」（设计稿 ④/⑤「悬停 C logo → 浮层预览」），
  // 不是贴边 8px 热区。进入 logo 拉出；离开 logo 或抽屉后延迟收起（120ms 便于
  // 鼠标从 logo 滑进抽屉时不断开——logo 在 (12,10) 28×28，抽屉从 y=40 起，两者相接）。
  const onHotzoneEnter = useCallback(() => {
    if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current)
    setDrawer(prev => hoverEnter(prev))
  }, [])
  const onDrawerLeave = useCallback(() => {
    hoverTimer.current = window.setTimeout(() => { setDrawer(prev => hoverLeave(prev)) }, 120)
  }, [])
  useEffect(() => () => {
    if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current)
  }, [])

  // ⑦-⑥：只有工作区不是满高 —— 它 = 上部 fill + 1px + 底部面板 150。
  const showBottomPanel = !tabs.suspended && rightOpen

  /**
   * 打开一个面板并确保右区展开。
   *
   * 为什么包一层：面板注册表 `registry.open(id)` 只改 tab 清单与 active，
   * 不改右区开合（`rightOpen` 是 CelerFrame 本地状态）。设计稿的轨迹按钮
   * 「点击 = 切换右侧区域显隐」—— 右区收起时点它必须把右区打开，否则 tab
   * 有了、面板却看不见（2026-12-25 实测：btnActive=true 但 rightOpen=false）。
   */
  const openPanel = useCallback((id: PanelId): void => {
    onOpenPanel(id)
    setRightOpen(true)
  }, [onOpenPanel])
  // 底部面板高：尺寸拖拽（sizes.bottomPanel）与 tab 组状态（tabs.height）合并到一处
  // —— tabs.height 由旧的 range 控件写入，尺寸拖拽写 sizes.bottomPanel（见 sync 下面）。
  const bottomHeight = sizes.bottomPanel

  /** 拖拽开始：记下起点尺寸（累计位移算法，不累加 delta）。 */
  const beginResize = useCallback((key: ResizeKey) => {
    dragStart.current = { key, size: key === 'sidebar' ? sizes.sidebar : key === 'conversation' ? sizes.conversation : key === 'explorer' ? sizes.explorer : sizes.bottomPanel }
  }, [sizes])

  /**
   * 拖拽中：按「起点 + 累计位移」算新值并夹取。
   * @param key - 维度（与 beginResize 一致）。
   * @param offset - 累计位移（px）。
   */
  const applyResize = useCallback((key: ResizeKey, offset: number) => {
    const start = dragStart.current
    if (start === null || start.key !== key) return
    const next = setSize(sizes, key, start.size + offset, viewportW.current, rightOpen, occupies)
    setSizes(next)
    // 底部面板同步 tabs.height（旧 range 控件读它）
    if (key === 'bottomPanel') setTabs(prev => (prev.height === next.bottomPanel ? prev : { ...prev, height: next.bottomPanel }))
  }, [sizes, rightOpen, occupies])
  /** 拖拽结束：清起点（尺寸已在 setSizes 里落定）。 */
  const endResize = useCallback(() => { dragStart.current = null }, [])

  // Win/Linux 帧（设计稿 UektP）：侧栏 264 从 y=0 顶到窗口底部（跨过标题栏），
  // 标题栏与 body 从 x=265 起、高 1000；macOS 帧（l3ZmF）：标题栏 40 横贯整窗，
  // 侧栏在 body 内（y=40 起）。这是⑨-b「侧栏 264 直接顶到窗口顶部（标题栏从 x=265 起）」。
  const winFrame = platform !== 'darwin'
  // Win/Linux 帧收起：侧栏列不占宽 → 会话栏吃掉侧栏那 264（设计稿 ⑨-b3「侧栏隐藏不占宽 →
  // 标题栏与 body 从 x=0 起，会话栏吃掉 264 变 772」）。macOS 帧收起仍是有 8px 热区占位
  // 的会话块 517（⑨-⑤），不在这里。
  const sidebarWidth = occupies ? sizes.sidebar : 0
  const conversationWidth = winFrame
    ? (occupies ? sizes.conversation : sizes.conversation + sizes.sidebar)
    : sizes.conversation

  // 侧栏抽屉在 body 内是「钉住占 264 / 未钉住 = 8 热区 + 悬浮覆盖」。两种都在 DOM 里常驻
  // （收起时滑出 + 淡出，不是卸载）—— 这样展开/收起才有动画可 transition（DESIGN.md §7
  // 抽屉 400ms 基础缓动），也避免每次折叠重挂载侧栏子树。`data-open` 驱动。
  const sidebarOpen = visible

  /** 统一标题栏的两个按钮（btn-sidebar 折叠/展开 · btn-search 搜索）—— macOS 帧用。
   *  钉住态挂在 `.titlebarLeft`（占 264）；**收起态挂在 `.titlebarConversation`**：
   *  收起时 titlebarLeft 宽 0，按钮挂在零宽祖先下面会让 app-region 的 no-drag 失效 ⇒
   *  真鼠标点击被标题栏 drag 区吃掉（用户 2026-12-19：「收起后点展开按钮没作用」）。 */
  const unifiedButtons = (
    <>
      <button
        type="button"
        className={`${css.tbIconBtn} ${css.tbBtnSidebar}`}
        aria-label={drawer.pinned ? '折叠侧栏' : '展开并钉住'}
        data-titlebar-btn="sidebar"
        /* Win/Linux：收起态这对按钮要和侧栏头里那对（`.headBtnSearch { right:42 }` /
           `.headBtnCollapse { right:12 }`，宽 26）**同一 x** —— 否则收起↔展开/浮层时按钮会
           跳 116px（2026-12-21 用户：「这两个按钮的位置也不应该改变」）。
           macOS 保持标题栏固定的 80/112（CSS 的 left）。 */
        style={winFrame ? { left: sizes.sidebar - 38 } : undefined}
        onClick={() => { setDrawer(prev => togglePin(prev)) }}
      >
        {drawer.pinned
          ? <PanelLeftClose size={14} strokeWidth={2} color="var(--celer-label-secondary)" />
          : <PanelLeftOpen size={14} strokeWidth={2} color="var(--celer-label-secondary)" />}
      </button>
      <button
        type="button"
        className={`${css.tbIconBtn} ${css.tbBtnSearch}`}
        aria-label="搜索"
        data-titlebar-btn="search"
        style={winFrame ? { left: sizes.sidebar - 68 } : undefined}
      >
        <Search size={14} strokeWidth={2} color="var(--celer-label-secondary)" />
      </button>
    </>
  )

  /** 侧栏抽屉本体（两个平台各自挂在对应的列容器里）。 */
  const sidebarAside = (
    <aside
      className={css.sidebar}
      style={{ width: sizes.sidebar }}
      data-overlay={occupies ? 'false' : 'true'}
      data-open={sidebarOpen ? 'true' : 'false'}
      aria-hidden={!sidebarOpen}
      /* 鼠标从 C logo 滑进抽屉要继续开着（清掉那条 120ms 收起定时）；移出抽屉才收。 */
      onPointerEnter={occupies ? undefined : onHotzoneEnter}
      onPointerLeave={occupies ? undefined : onDrawerLeave}
    >
      <CelerSidebar
        pinned={drawer.pinned}
        /* Win/Linux 的侧栏头自己带搜索/折叠按钮（钉住与浮层预览都由它提供）；macOS 恒 hidden
           （那对按钮住在标题栏里）。
           浮层预览时标题栏那对临时不渲染（见 titlebarConversation 的 `!occupies && !(winFrame
           && sidebarOpen)`）—— 浮层从 y=0 起会盖住它，而侧栏根底色是 transparent+blur，不隐藏
           就会透出两套按钮（2026-12-21 用户报「很不合理」）。 */
        headButtons={winFrame ? 'visible' : 'hidden'}
        onCollapse={() => { setDrawer(prev => togglePin(prev)) }}
        onOpenSettings={() => { openPanel('settings') }}
        onOpenSettingsSection={onOpenSettingsSection}
        getUpdateState={getUpdateState}
        checkForUpdates={checkForUpdates}
        installUpdate={installUpdate}
        data={sidebarData}
        onNewSession={onNewSession}
        onSelectSession={onSelectSession}
        actions={sidebarActions}
        loadUsageRows={loadUsageRows}
      />
    </aside>
  )

  /**
   * 主栏内容（纯对话视图）。分栏/不分栏都用它 —— 分栏时它进主栏，
   * 不重复一份 JSX（避免两处渲染不同步）。
   *
   * Q1 用户 2026-12-26 拍板：原 44px `sessionTopbar` 独立行已删除（会话顶栏内嵌进
   * 40px 窗口标题栏会话段，见 `<header>` 的 `.sessionHeaderSlot`）—— body 从 y=40
   * 直接是消息流。
   */
  const sessionChrome = (
    <>
      {/* 接上 conversation fork 后渲染真实对话视图；未接时保留设计稿的居中
          slot-hint（fs10 · $label-tertiary · opacity .6），文案按状态取设计稿原文：
          ① 已钉住 / ② 右关闭 / ③ 消息中心。 */}
      {conversation ?? (
        <div className={css.conversationSlot}>
          <span className={css.slotHint}>
            {panels.active === 'messages'
              ? '会话栏（消息中心打开时不变）'
              : (rightOpen
                ? '会话栏（消息流 + Chat Input）'
                : '会话栏（消息流 + Chat Input）· 右区域关闭后整列 1335')}
          </span>
        </div>
      )}
    </>
  )

  /** 副栏只读提示（设计稿 Ey88X B 板副栏流首行原文）。 */
  const SPLIT_READONLY_NOTE = '只读 · 子 Agent 独立上下文，无需人工干预；要调整请在主栏继续。'

  /** 窄窗 G 板只读说明行原文（D5：要调整请回父会话继续）。 */
  const SPLIT_READONLY_NOTE_NARROW = '只读 · 子 Agent 独立上下文，无需人工干预；要调整请回父会话继续。'

  /** `uiRenderer` 服务面收窄成副栏 / 窄窗需要的那两个组件（缺失时只渲染壳）。 */
  const ScopeOverride = scopedSlots?.SessionScopeOverride as
    ((props: { sessionId: string; children: ReactNode }) => ReactNode) | undefined
  const SlotOutletView = scopedSlots?.SlotView as
    ((props: { slotKey: string; ownerProps?: object; opts?: object | undefined }) => ReactNode) | undefined
  const scopedRenderer = ScopeOverride !== undefined && SlotOutletView !== undefined
    ? { SessionScopeOverride: ScopeOverride, SlotView: SlotOutletView }
    : undefined

  /**
   * 副栏有效子会话信息：分栏态取 store 快照；合栏 180ms 滑出期间取 `closing` 快照
   * （副栏组件实例保持挂载、内容仍是原会话 —— D11）。
   */
  const splitChildId = splitOpen ? (splitState.sessionId ?? '') : (closing?.sessionId ?? '')
  const splitChildTitle = splitOpen ? splitState.title : (closing?.title ?? '')
  const splitChildMode: 'stream' | 'trajectory' = splitOpen ? splitState.mode : (closing?.mode ?? 'stream')

  return (
    <div
      className={css.frame}
      data-platform={platform}
      data-sidebar-pinned={drawer.pinned ? 'true' : 'false'}
      data-sidebar-occupies={occupies ? 'true' : 'false'}
      data-sidebar-open={sidebarOpen ? 'true' : 'false'}
      data-right-open={rightOpen ? 'true' : 'false'}
      style={{
        ['--celer-titlebar-h' as string]: `${TITLEBAR_HEIGHT}px`,
        ['--celer-body-h' as string]: `${BODY_HEIGHT}px`,
        ['--celer-sidebar-w' as string]: `${sidebarWidth}px`,
        ['--celer-conversation-w' as string]: `${sizes.conversation}px`,
        ['--celer-right-min-w' as string]: `${RIGHT_WIDTH}px`,
        ['--celer-sep-w' as string]: `${SEPARATOR_WIDTH}px`,
        ['--celer-hotzone-w' as string]: `${SIDEBAR_HOTZONE_WIDTH}px`,
        ['--celer-tabstrip-offset' as string]: `${TAB_STRIP_OFFSET}px`,
        ['--celer-toggle-inset' as string]: `${PANEL_TOGGLE.inset}px`,
        ['--celer-toggle-size' as string]: `${PANEL_TOGGLE.size}px`,
        ['--celer-bg-gradient' as string]: bgGradientCss(),
      }}
    >
      {/* Win/Linux 帧：侧栏 264 顶到窗口顶部（y=0..1000），独立于标题栏 / body 的列。
          ⚠️ 列宽必须含那条 1px 分隔线：设计稿 UektP「侧栏 264 + separator 1 = 265」，
          主列（标题栏 / body）从 x=265 起。列只给 264 会让分隔线溢出到列外 ⇒ 主列落到
          x=264（Windows 实测踩到，差 1px）。 */}
      {winFrame && (
        <div
          className={css.winSidebarCol}
          style={{ width: occupies ? sizes.sidebar + SEPARATOR_WIDTH : 0 }}
          data-win-sidebar-col="true"
          data-collapsed={occupies ? 'false' : 'true'}
        >
          {sidebarAside}
          {occupies && (
            <ResizeHandle
              axis="vertical"
              label="调整侧栏宽度"
              testId="resize-sidebar-win"
              onResizeStart={() => { beginResize('sidebar') }}
              onResize={(offset) => { applyResize('sidebar', offset) }}
              onResizeEnd={endResize}
            />
          )}
        </div>
      )}

      {/* 主列：macOS 帧 = 整窗；Win/Linux 帧 = x=265 起的余宽 */}
      <div className={css.mainCol}>
        {/* ── 标题栏 40 ── */}
        <header className={css.titlebar} style={{ height: TITLEBAR_HEIGHT }}>
          {!winFrame && occupies && (
            <>
              {/* macOS 钉住态左 264 块 = 「统一标题栏 · 融合（macOS · 侧栏头）」（设计稿 AH1lN
                  17:20 版，264×40 layout=none）：红绿灯让位 76 + btn-sidebar @80,7 +
                  btn-search @112,7（紧跟 sidebar 钮，收起 / 展开都不换位）。
                  收起态这块不渲染 —— 两个按钮改挂在会话块里（见 titlebarConversation）。 */}
              <div className={css.titlebarLeft} style={{ width: sidebarWidth }}>
                {titlebarLeft}
                <div className={css.unifiedTitlebar} data-unified-titlebar="true">
                  {unifiedButtons}
                </div>
              </div>
              <div className={css.separatorV} style={{ width: SEPARATOR_WIDTH }} />
            </>
          )}
          {/* 右区关闭时：只有一个吃满的会话块（设计稿 ② 的 NNkuz「拖动区（会话块 · 右区关闭吃满）」），
              展开按钮落在它最右端（⑨-⑥「收起态落在会话块最右」）。 */}
          <div
            className={css.titlebarConversation}
            style={rightOpen ? { width: conversationWidth } : undefined}
          >
            {/* Win/Linux 收起态：**常显整块品牌头**（铭牌 Celer 0.2.0 + 搜索 + 折叠/展开按钮）
                —— 2026-12-21 用户要求「按截图常显，视觉上更好」。复用侧栏的 CelerBrandHead，
                与展开态逐像素同一（mark 20 @(12,10)、按钮右锚 196/226）；不再只留一个 C logo。
                浮层预览打开时（sidebarOpen）这块不渲染：浮层自带同一份头部，避免两套。
                ⚠️ 它必须挂在 titlebarConversation 里（零宽祖先下 no-drag 失效 → 点不动）。 */}
            {winFrame && !occupies && !sidebarOpen && (
              <div
                className={css.winBrandHead}
                data-win-brand-head="true"
                style={{ width: sizes.sidebar }}
              >
                <CelerBrandHead
                  brand={DESIGN_SIDEBAR_DATA.brand}
                  pinned={false}
                  onCollapse={() => { setDrawer(prev => togglePin(prev)) }}
                />
              </div>
            )}
            {/* Win/Linux 收起态：品牌头左边那块是「悬停/点击展开」的入口（C 本身）。
                它是覆盖在 CelerBrandHead 上的透明命中区：悬停 = 浮层预览、点击 = 钉住
                （macOS 的 hover-logo 同语义）。放在品牌头之上，所以不会被浮层盖住。 */}
            {winFrame && !occupies && (
              <button
                type="button"
                className={css.winBrandHit}
                aria-label="展开侧栏"
                title={sidebarOpen ? '点击钉住侧栏' : '悬停展开 · 点击钉住'}
                data-collapse-entry="titlebar-logo-button"
                onPointerEnter={onHotzoneEnter}
                onPointerLeave={onDrawerLeave}
                onClick={() => { setDrawer(prev => clickCollapseEntry(prev)) }}
              />
            )}
            {/* macOS 收起态：统一标题栏的两个按钮（展开并钉住 + 搜索）挂在**这个**会话块里
                （设计稿 ④⑤ 的「拖动区 · 会话块 517」里就有 btn-sidebar @80 与 btn-search）——
                不能挂在 width:0 的 titlebarLeft 下面（零宽祖先下 no-drag 失效 → 点不动）。 */}
            {!winFrame && !occupies && (
              <div className={css.unifiedTitlebar} data-unified-titlebar="true">
                {unifiedButtons}
              </div>
            )}
            {/* Q1 用户 2026-12-26 拍板：会话顶栏**内嵌进 40px 标题栏会话段**
                （设计源 `AI 会话.pen` → `J0yqo` a3qTaS/PloiH）—— occupant 是
                `corum.titlebar.session` 槽的 `ConversationSessionHeader`（会话标题 /
                父›子面包屑 + 右侧 `conversation.session.header.utilities` 里的恒显轨迹钮）。
                它 `flex: 1` 占满到面板开关之前 ⇒ 轨迹钮恒在会话段右侧、面板开关左边，
                位置恒定不跳动。无会话时它自己 `display:none` 不占位（会话段保持拖动区）。
                左块（macOS 红绿灯/按钮）与右块（TAB 条）不动。 */}
            {sessionHeader !== undefined && (
              <div className={css.sessionHeaderSlot} data-celer-session-header="true">
                {sessionHeader}
              </div>
            )}
            {!rightOpen && (
              <>
                {/* 无会话顶栏时保留空白拖动占位（titlebar 整条 drag，可点元素各自
                    no-drag）；有会话顶栏时会话段内的空白由 header 承担拖动。 */}
                {sessionHeader === undefined && <span className={css.dragGap} />}
                <button
                  type="button"
                  className={css.panelToggle}
                  aria-label="展开面板"
                  onClick={() => { setRightOpen(true) }}
                >
                  <PanelRightOpen size={PANEL_TOGGLE.icon} strokeWidth={2} color="var(--celer-label-secondary)" />
                </button>
              </>
            )}
          </div>
          {rightOpen && <div className={css.separatorV} style={{ width: SEPARATOR_WIDTH }} />}
          {rightOpen && (
            <div className={css.titlebarRight}>
              {/* 面板 TAB 条：从右区左缘 +8 起（⑨-⑤：tab 与编辑器左边缘对齐）。 */}
              <div className={css.panelTabStrip} style={{ marginLeft: TAB_STRIP_OFFSET }}>
                {panels.open.map((id) => {
                  const panel = panels.registered.find(p => p.id === id)
                  if (panel === undefined) return null
                  const selected = id === panels.active
                  return (
                    <div
                      key={id}
                      className={css.panelTab}
                      role="tab"
                      aria-selected={selected}
                      data-panel-id={id}
                      data-active={selected ? 'true' : 'false'}
                    >
                      <button
                        type="button"
                        className={css.panelTabName}
                        onClick={() => { openPanel(id) }}
                      >
                        {panel.title}
                      </button>
                      <button
                        type="button"
                        className={css.panelTabClose}
                        aria-label={`关闭 ${panel.title}`}
                        onClick={() => { onClosePanel(id) }}
                      >
                        <X size={11} strokeWidth={2} color="var(--celer-label-tertiary)" />
                      </button>
                    </div>
                  )
                })}
                {/* tab-add · 新增面板（26×26） */}
                <button
                  type="button"
                  className={css.panelTabAdd}
                  aria-label="新增面板"
                  aria-haspopup="menu"
                  aria-expanded={pickerOpen}
                  data-panel-tab-add="true"
                  onClick={() => { setPickerOpen(v => !v) }}
                >
                  {/* Q3 / 轨道 A D5：tab-add 的 plus 尺寸 14 · $label-tertiary。 */}
                  <Plus size={14} strokeWidth={2} color="var(--celer-label-tertiary)" />
                </button>
              </div>
              <span className={css.dragGap} />
              {/* ⑨-06：面板开关恒在「最后一个可见块」右端。 */}
              <button
                type="button"
                className={css.panelToggle}
                aria-label="收起面板"
                onClick={() => { setRightOpen(false) }}
              >
                <PanelRightClose size={PANEL_TOGGLE.icon} strokeWidth={2} color="var(--celer-label-secondary)" />
              </button>
            </div>
          )}
          {/* Win/Linux 自绘三键（⑨-b / xEeb8 46×40）：macOS 帧不渲染（⑨-⑦ 平台 chrome 互斥）。
              ⑨-06「Win/Linux 帧的最右是窗口三键，所以面板开关落在三键左侧」—— 本块排在最后。 */}
          {winFrame && (
            <div className={css.winCtl} data-win-ctl="true">
              <button
                type="button"
                className={css.winBtn}
                aria-label="最小化"
                onClick={() => { readWindowBridge()?.minimizeWindow?.() }}
              >
                <Minus size={12} strokeWidth={2} color="var(--celer-label-secondary)" />
              </button>
              <button
                type="button"
                className={css.winBtn}
                aria-label={maximized ? '还原' : '最大化'}
                onClick={() => { readWindowBridge()?.toggleMaximizeWindow?.() }}
              >
                <Square size={12} strokeWidth={2} color="var(--celer-label-secondary)" />
              </button>
              <button
                type="button"
                className={`${css.winBtn} ${css.winBtnClose}`}
                aria-label="关闭"
                onClick={() => { readWindowBridge()?.closeWindow?.() }}
              >
                <X size={12} strokeWidth={2} color="#FF7B6E" />
              </button>
            </div>
          )}
        </header>

        {/* ── body 960 ── */}
        <div className={css.body} style={{ height: BODY_HEIGHT }}>
          {/* macOS 帧左侧槽：宽 265（钉住：侧栏 264 + 分隔 1）↔ 9（未钉住：热区 8 + 分隔 1）。
              用 width 过渡让会话栏 / 右区的挤压也是平滑的（避免钉住↔未钉住时瞬间跳位）。
              Win/Linux 帧的侧栏在 .winSidebarCol 里（顶到窗口顶部），这里不重复。 */}
          {!winFrame && (
            <div
              className={css.sidebarSlot}
              style={{ width: occupies ? sizes.sidebar + SEPARATOR_WIDTH : SIDEBAR_HOTZONE_WIDTH + SEPARATOR_WIDTH }}
            >
              {!occupies && (
                /* 8px 热区只做「占位」（⑨-05 会话块 517 = 8 + 1 + 508 的像素账），
                   不再承担悬停触发 —— 设计稿 ④/⑤ 写的是「悬停 C logo → 浮层出现」，
                   触发面是那个 28×28 的 logo 图标本身（见 .hoverLogo）。 */
                <div
                  className={css.hotzone}
                  style={{ width: SIDEBAR_HOTZONE_WIDTH }}
                  data-collapse-entry={entryKind}
                />
              )}
              {sidebarAside}
              {occupies ? (
                <ResizeHandle
                  axis="vertical"
                  label="调整侧栏宽度"
                  testId="resize-sidebar"
                  onResizeStart={() => { beginResize('sidebar') }}
                  onResize={(offset) => { applyResize('sidebar', offset) }}
                  onResizeEnd={endResize}
                />
              ) : (
                <div className={css.separatorV} style={{ width: SEPARATOR_WIDTH }} />
              )}
            </div>
          )}

          {/* macOS 收起入口：悬浮 logo（设计稿 Y5g3s = (12,10) 28×28，内含 mark 20 @0,0）
              —— 与展开态侧栏铭牌的 mark 20 同在 (12,10)，收起/展开不跳动。
              ① **悬停这个 C logo 才拉出浮层**（设计稿 ④/⑤「悬停 C logo → 浮层预览」），
                 贴边 8px 热区不再触发；离开 logo 走延迟收起（鼠标滑进抽屉不断开）。
              ② **点击 C logo = 钉住**（用户 2026-12-19 要求：悬停拉出后点它一下正式钉住，
                 之后侧栏占位 264、鼠标离开也不收）。钉住后 `entryKind === 'none'`，
                 这个按钮不再渲染（收起入口消失了）。
              ③ 未读圆点（`pl3Te`）只在 unread > 0 且收起态出现；抽屉展开时整个收起态
                 C logo 渐隐（见 CSS 的 data-sidebar-open，带 400ms 延迟等抽屉收完才渐显）。
              与 Win 按钮绝不并存。 */}
          {entryKind === 'hover-logo' && (
            <button
              type="button"
              className={css.hoverLogo}
              aria-label={sidebarOpen ? '钉住侧栏' : '展开侧栏'}
              title={sidebarOpen ? '点击钉住侧栏' : '悬停展开 · 点击钉住'}
              data-collapse-entry="hover-logo"
              onPointerEnter={onHotzoneEnter}
              onPointerLeave={onDrawerLeave}
              onClick={() => { setDrawer(prev => pin(prev)) }}
            >
              <CelerMark size={20} />
              {unread > 0 && <span className={css.hoverLogoDot} aria-hidden="true" />}
            </button>
          )}

          {/* 会话栏 508（设计稿 fVubt：会话顶栏 36 + 消息流 + Chat Input 96）。
              右区关闭 → 吃满剩余宽（② / ⑩：1335 为 1600 窗下的值；窗口更宽时同样吃满）。 */}
          <main
            ref={conversationRef}
            className={css.conversation}
            style={rightOpen ? { width: conversationWidth } : undefined}
            data-split-open={splitOpen || undefined}
            data-composer-tier={composerTier}
          >
            {splitOpen || closing !== undefined
              ? (
                /* 会话分栏（设计源 `AI 会话.pen` → Ey88X B 板 + D5/D8/D11 定稿）：
                   主栏（对话）| 分隔 9 | 副栏 566 只读。只有主栏保留输入框。
                   **窄窗单栏（D5 G 板）与并排共用这一棵子树**（只切外层 data 属性 +
                   CSS）⇒ 副栏会话组件实例在窄窗 ↔ 并排间**不卸载**，滚动位置保留（G③）。
                   合栏 180ms 期间 `closing` 仍保留同一棵子树（副栏实例不销毁），
                   滑出动画结束后才卸载（D11）。 */
                <div
                  className={css.splitBody}
                  data-celer-split={splitOpen && !splitNarrow ? 'true' : undefined}
                  data-celer-split-narrow={splitNarrow ? 'true' : undefined}
                  data-narrow-dismissed={narrowSplit && narrowChildHidden ? 'true' : undefined}
                  data-closing={closing !== undefined ? 'true' : undefined}
                  style={{
                    ['--celer-split-open-w' as string]: `${clampedSecondary}px`,
                    ['--celer-split-w' as string]: `${closing?.width ?? clampedSecondary}px`,
                  }}
                >
                  <div
                    className={css.splitMain}
                    data-celer-split-main="true"
                    data-hidden={splitNarrow ? 'true' : undefined}
                    tabIndex={-1}
                  >
                    {sessionChrome}
                  </div>
                  {!splitNarrow && !narrowChildHidden && (
                    <div
                      className={css.splitDivider}
                      role="separator"
                      aria-orientation="vertical"
                      aria-label="调整分栏宽度"
                      data-celer-split-divider="true"
                      data-snap={snapPreview ? 'true' : undefined}
                      onPointerDown={onSplitDragStart}
                      onDoubleClick={() => {
                        // 双击分隔条回 50/50（设计稿 P6.2）。
                        setSecondaryWidth(Math.floor(blockWidth / 2))
                      }}
                    />
                  )}
                  <div
                    className={css.splitSecondary}
                    style={splitNarrow ? undefined : (splitOpen ? { width: clampedSecondary } : undefined)}
                    data-celer-split-secondary="true"
                    data-narrow={splitNarrow ? 'true' : undefined}
                    data-narrow-dismissed={narrowSplit && narrowChildHidden ? 'true' : undefined}
                    data-snap={snapPreview ? 'true' : undefined}
                    data-opening={opening && splitOpen && !splitNarrow ? 'true' : undefined}
                    data-closing={closing !== undefined ? 'true' : undefined}
                  >
                    {/* 窄窗 G 板 44 顶栏：返回钮 24×24（lucide arrow-left 16）+ 父›子面包屑
                        （复用 ConversationSessionHeader 的面包屑，`SlotView` 在子会话作用域里
                        渲染 `corum.titlebar.session` ⇒ 该 header 的当前会话 id 指向子会话，
                        自然带出父 crumb → chevron → 当前 crumb 链）+ 右侧恒显轨迹钮。 */}
                    <div
                      className={css.narrowHead}
                      data-celer-split-narrow-head="true"
                      data-open={splitNarrow ? 'true' : 'false'}
                    >
                      {/* 只在窄窗单栏态挂内容：并排态不额外挂一份子会话 header
                          （避免多一份 scoped 会话顶栏 / 重复的 data-trajectory-button）。 */}
                      {splitNarrow && (
                        <>
                          <button
                            type="button"
                            className={css.narrowBack}
                            aria-label="返回父会话"
                            title="返回父会话"
                            onClick={() => { setNarrowDismissedId(splitState.sessionId) }}
                          >
                            <ArrowLeft size={16} strokeWidth={2} />
                          </button>
                          <div className={css.narrowHeaderSlot}>
                            {ScopeOverride !== undefined && SlotOutletView !== undefined
                              && splitChildId !== ''
                              ? (
                                <ScopeOverride sessionId={splitChildId}>
                                  <SlotOutletView slotKey="corum.titlebar.session" ownerProps={{}} />
                                </ScopeOverride>
                              )
                              : <span className={css.narrowHeaderFallback}>{splitChildTitle}</span>}
                          </div>
                        </>
                      )}
                    </div>
                    <div className={css.splitPaneHost} data-celer-split-pane-host="true">
                      <SplitSecondaryPane
                        sessionId={splitChildId}
                        title={splitChildTitle}
                        onClose={() => { splitPane?.close() }}
                        renderer={scopedRenderer}
                        readonlyNote={splitNarrow ? SPLIT_READONLY_NOTE_NARROW : SPLIT_READONLY_NOTE}
                        closeLabel="合栏"
                        peers={subagentPeers}
                        currentId={splitOpen ? splitState.sessionId : splitChildId}
                        onSwitch={(id, title) => { splitPane?.open(id, title) }}
                        canReplay={scopedRenderer !== undefined}
                        mode={splitChildMode}
                        onModeChange={(next) => { splitPane?.setMode(next) }}
                        narrow={splitNarrow}
                      />
                    </div>
                    {/* 吸附提示徽标：放在副栏槽里、`.splitPaneHost` 之外 ⇒ 不被
                        45% 压暗（z-index 高于副栏内容）；位置由 CSS 给（距副栏左缘 12 /
                        距底 12，D8 定稿）。 */}
                    {snapPreview && (
                      <span className={css.snapTip} data-celer-split-snap-tip="true">松手即合栏</span>
                    )}
                  </div>
                </div>
              )
              : sessionChrome}
          </main>

          {rightOpen && (
            <ResizeHandle
              axis="vertical"
              label="调整会话栏宽度"
              testId="resize-conversation"
              onResizeStart={() => { beginResize('conversation') }}
              onResize={(offset) => { applyResize('conversation', offset) }}
              onResizeEnd={endResize}
            />
          )}

          {/* 右区（flex:1 → 余宽 ≥ 826）：TAB 面板容器 + 底部面板 150。 */}
          {/* 记忆归档（取片台）宿主：零尺寸、常驻。occupant 的 LightTable 是
              `position: fixed` portal，挂载即显示、不参与布局。 */}
          <div className={css.distillHost} data-celer-distill-host="true">
            {distillArchive}
          </div>

          {rightOpen && (
            <section className={css.right}>
              <div className={css.panelArea}>
                <PanelContainer
                  state={panels}
                  renderPanel={renderPanel}
                  onOpen={openPanel}
                  pickerOpen={pickerOpen}
                  onClosePicker={() => { setPickerOpen(false) }}
                  onOpenPicker={() => { setPickerOpen(true) }}
                />
              </div>
              {showBottomPanel && (
                <ResizeHandle
                  axis="horizontal"
                  label="调整底部面板高度"
                  testId="resize-bottom-panel"
                  onResizeStart={() => { beginResize('bottomPanel') }}
                  onResize={(offset) => { applyResize('bottomPanel', -offset) }}
                  onResizeEnd={endResize}
                />
              )}
              {showBottomPanel && (
                <div className={css.bottomPanel} style={{ height: bottomHeight }}>
                  {/* ⑧ 底部面板：tabs 槽 26 + 内容槽 96（设计稿 2026-12-19 去掉描边与圆角） */}
                  <div className={css.bottomTabs} role="tablist" aria-label="底部面板">
                    {PANEL_TAB_IDS.map(id => (
                      <button
                        key={id}
                        type="button"
                        role="tab"
                        className={css.bottomTab}
                        aria-selected={tabs.active === id}
                        data-tab-id={id}
                        data-active={tabs.active === id ? 'true' : 'false'}
                        onClick={() => { setTabs(prev => selectPanelTab(prev, id)) }}
                      >
                        {PANEL_TAB_LABELS[id]}
                      </button>
                    ))}
                    {/* 底部面板高度只由拖拽手柄调（用户 2026-12-19：去掉那个 range 滑条）。
                        这里只留一个可伸长的占位，把 tabs 槽右端撑开。 */}
                    <span className={css.bottomSpacer} />
                  </div>
                  <div className={css.bottomContent}>
                    <span className={css.slotHint}>底部面板（终端 / 输出 / 问题）</span>
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  )
}
