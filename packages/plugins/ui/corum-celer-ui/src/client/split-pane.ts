/**
 * 会话分栏状态（设计源 `AI 会话.pen` → `Ey88X`「会话分栏 · 父 ↔ 子 Agent · 只读副栏」）。
 *
 * ## 语义（Ey88X B 板 + P6.2 几何）
 *
 * 点子 Agent 卡的主体 ⇒ **副栏**打开子会话（只读观察），主栏仍是父会话并保留唯一的
 * 输入框。两栏几何取设计稿：`会话块 1335 = 主 760 + 分隔 9 + 副 566`，拖拽范围
 * 主栏 560–980、副栏上限 760、双击分隔条回 50/50（`Ey88X`/`uu2qo` 参数表）。
 *
 * ## 为什么放在壳里、且是 cordis 服务（红线 1）
 *
 * 「打开子会话分栏」的调用方是 `@corum/corum-ui-chat`（子 Agent 卡 / 编排卡，跨
 * bundle），渲染方是 celer 壳的 `CelerFrame`。跨 bundle 共享 ⇒ 必须是 cordis 服务
 * 实例（这里是 `layout` 能力面的扩展方法 `openSplitPane`，见 `celer-layout.ts`）：
 * 同一个 store 实例被 inject 进 `layout` 面（chat 调）与 root 槽注入（壳渲染）。
 *
 * @module @corum/corum-celer-ui/client/split-pane
 */

/** 分栏状态快照（uSES 契约：getSnapshot 必须返回稳定引用）。 */
export interface SplitPaneState {
  /** 是否已开栏。 */
  readonly open: boolean
  /** 副栏显示的子会话 id（未开栏时 undefined）。 */
  readonly sessionId: string | undefined
  /** 副栏栏头标题（子 Agent 名；缺省时用会话默认名）。 */
  readonly title: string
  /** 副栏二态（设计稿 `Ey88X` B 板）：实时流 / 轨迹回放。 */
  readonly mode: 'stream' | 'trajectory'
}

/** 分栏状态源 + 动作。 */
export interface SplitPaneStore {
  /** 稳定引用快照（uSES）。 */
  getSnapshot: () => SplitPaneState
  /** 订阅变更。 */
  subscribe: (listener: () => void) => () => void
  /**
   * 订阅「开合/换人」事件（带状态载荷）。跨包读者（子 Agent 卡要显示「已开栏」
   * 角标，见 `Ey88X` A 板 ③ 态）经 `layout` 能力面拿到这个源。
   */
  onChange: (listener: (state: SplitPaneState) => void) => () => void
  /** 打开（或换成另一个子会话）副栏；`mode` 缺省 stream（卡片 head 的 activity 走 trajectory）。 */
  open: (sessionId: string, title?: string, mode?: 'stream' | 'trajectory') => void
  /** 只切二态（栏头「回放」按钮用）。 */
  setMode: (mode: 'stream' | 'trajectory') => void
  /** 合栏。 */
  close: () => void
  /**
   * `Cmd+\` 开合（设计稿 `Ey88X` P6.9 快捷键）。
   *
   * 合栏时记住「上一次开的子会话」⇒ 再按一次优先重开它；从没开过时用
   * `fallback`（调用方按并行子 Agent 名单给的第一个）。
   */
  toggle: (fallback?: { sessionId: string; title?: string; mode?: 'stream' | 'trajectory' } | undefined) => void
}

/** 初始（关栏）快照。 */
export const SPLIT_CLOSED: SplitPaneState = { open: false, sessionId: undefined, title: '', mode: 'stream' }

/**
 * 建一个分栏状态源。
 *
 * 每次调用新实例（**不要**缓存成模块级单例 —— 红线 1；唯一性由 cordis 根上下文
 * 保证）。
 * @returns 状态源。
 */
export function createSplitPaneStore(): SplitPaneStore {
  let state: SplitPaneState = SPLIT_CLOSED
  /** 上一次开栏的子会话（合栏后仍记得，`toggle` 重开用）。 */
  let last: { sessionId: string; title: string; mode: 'stream' | 'trajectory' } | undefined
  const listeners = new Set<() => void>()
  const changeListeners = new Set<(state: SplitPaneState) => void>()
  const publish = (next: SplitPaneState, force = false): void => {
    if (!force && next.open === state.open && next.sessionId === state.sessionId
      && next.title === state.title && next.mode === state.mode) return
    state = next
    for (const listener of listeners) listener()
    for (const listener of changeListeners) listener(state)
  }
  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    onChange: (listener) => {
      changeListeners.add(listener)
      return () => { changeListeners.delete(listener) }
    },
    open: (sessionId, title = '', mode = 'stream') => {
      last = { sessionId, title, mode }
      // `open` 是「再点卡片 = 聚焦副栏」的入口：即使内容相同也广播一次
      // （新快照对象），让壳能感知「用户又点了一次卡片」—— 窄窗 G 板「返回」后
      // 再点卡片可以重新拉出子会话视图，而不必先合栏再开。
      publish({ open: true, sessionId, title, mode }, true)
    },
    setMode: (mode) => {
      if (!state.open || state.mode === mode) return
      last = state.sessionId === undefined ? last : { sessionId: state.sessionId, title: state.title, mode }
      publish({ ...state, mode })
    },
    close: () => { publish(SPLIT_CLOSED) },
    toggle: (fallback) => {
      if (state.open) {
        publish(SPLIT_CLOSED)
        return
      }
      const target = last ?? (fallback === undefined
        ? undefined
        : { sessionId: fallback.sessionId, title: fallback.title ?? '', mode: fallback.mode ?? 'stream' as const })
      if (target === undefined) return
      last = target
      publish({ open: true, sessionId: target.sessionId, title: target.title, mode: target.mode })
    },
  }
}

/** 分隔条宽度（设计稿 `Ey88X` B 板：`divider · 可拖 9px`）。 */
export const SPLIT_DIVIDER = 9
/** 副栏默认宽（设计稿：主 760 + 分隔 9 + 副 566 = 1335）。 */
export const SPLIT_SECONDARY_DEFAULT = 566
/** 主栏最小宽（`uu2qo` 参数表：拖拽范围主 560–980）。 */
export const SPLIT_MAIN_MIN = 560
/** 主栏最大宽（同上）。 */
export const SPLIT_MAIN_MAX = 980
/** 副栏上限（`Ey88X`：副栏上限 760）。 */
export const SPLIT_SECONDARY_MAX = 760
/**
 * 吸附合栏阈值（设计稿 `Ey88X` E 板：「拖到阈值（副栏小于 380）→ 分隔条变靛蓝、
 * 副栏压到 45% 透明并提示「松手即合栏」，松手才真合」）。
 */
export const SPLIT_SNAP_CLOSE = 380

/**
 * 把「想要的副栏宽」夹进设计稿允许的区间。
 *
 * 约束来自 `uu2qo` 参数表与 `Ey88X` B 板：主栏 560–980、副栏 ≤ 760；
 * 副栏 = 块宽 − 主栏 − 分隔条。
 * @param total - 会话块总宽。
 * @param want - 拖拽/默认给出的副栏宽。
 * @returns 夹取后的副栏宽（px）。
 */
export function clampSplitSecondary(total: number, want: number): number {
  const byMainMin = total - SPLIT_DIVIDER - SPLIT_MAIN_MIN
  const byMainMax = total - SPLIT_DIVIDER - SPLIT_MAIN_MAX
  // 副栏一旦拖到 **380 以下**就进入「松手即合栏」的吸附预览（`Ey88X` E 板）——
  // 预览区不再受「主栏 ≤ 980」约束（那是**并排态**的参数表；预览态本来就是
  // 合栏前一瞬间，主栏要涨到接近满宽）。所以下界取 0，让吸附区在任意块宽下都够得着
  // （1463 块宽下若不放开，副栏最小只能到 474 ⇒ 吸附区永远到不了）。
  if (want < SPLIT_SNAP_CLOSE) {
    const snapLower = 0
    const snapUpper = Math.min(byMainMin, SPLIT_SNAP_CLOSE - 1)
    return Math.round(Math.max(snapLower, Math.min(snapUpper, want)))
  }
  const lower = Math.max(0, Math.min(byMainMax, byMainMin))
  const upper = Math.max(lower, Math.min(SPLIT_SECONDARY_MAX, byMainMin))
  return Math.round(Math.max(lower, Math.min(upper, want)))
}

/** 输入卡 / 会话内容列的四档宽度（Q5/Q6：满栏 860；分栏按 `Ey88X` D 板 / `hVsk1` D7：720 / 620 / 520）。 */
export const COMPOSER_TIERS = [860, 720, 620, 520] as const

/** 主栏宽度 → 输入卡档位（≥860 → 860；≥700 → 720；620–699 → 620；<620 → 520）。 */
export type ComposerTier = typeof COMPOSER_TIERS[number]

/**
 * 主栏宽度 → 输入卡档位。
 * @param mainWidth - 主栏实测宽度（px）。
 * @returns 860 / 720 / 620 / 520。
 */
export function composerTierOf(mainWidth: number): ComposerTier {
  if (mainWidth >= 860) return 860
  if (mainWidth >= 700) return 720
  if (mainWidth >= 620) return 620
  return 520
}

/** 窄窗阈值：会话块窄于此值就不再并排（设计稿 `Ey88X` P6.10「<1200 不并排」）。 */
export const SPLIT_NARROW_WIDTH = 1200

/**
 * 会话块是否窄到不能并排（`Ey88X` P6.10：<1200 ⇒ 单栏 + 面包屑「父 › 子」，
 * 而不是硬挤两栏 —— 挤出来主栏below 560、副栏 0 宽，比不并排更糟）。
 * @param blockWidth - 会话块实测宽度（0 = 还没量到）。
 * @returns 是否需要降级为单栏。
 */
export function isNarrowSplit(blockWidth: number): boolean {
  return blockWidth > 0 && blockWidth < SPLIT_NARROW_WIDTH
}

/**
 * 在并行子 Agent 名单里按 `delta` 取下一个（设计稿 `Ey88X` P6.9：`Option+←/→`
 * 切换并行子 Agent —— 替换副栏内容，不开第三栏；到头回绕）。
 * @param peers - 并行子 Agent 名单。
 * @param currentId - 当前在副栏里的子会话 id。
 * @param delta - +1 下一个 / −1 上一个。
 * @returns 下一个子会话；名单不足 2 项或当前不在名单里时返回 undefined。
 */
export function nextPeerOf<T extends { readonly id: string }>(
  peers: readonly T[],
  currentId: string | undefined,
  delta: 1 | -1,
): T | undefined {
  if (peers.length < 2 || currentId === undefined) return undefined
  const index = peers.findIndex(peer => peer.id === currentId)
  if (index < 0) return undefined
  return peers[(index + delta + peers.length) % peers.length]
}
