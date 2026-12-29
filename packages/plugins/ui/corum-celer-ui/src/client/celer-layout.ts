/**
 * Celer 壳的 `layout` **能力面**（极简）——只为让会话渲染层（`@corum/corum-ui-chat`）
 * 能在 celer combo 下激活而过 `inject` 门禁。
 *
 * ## 为什么必须 provide 一个
 *
 * `corum-ui-chat` 的模块级 `inject` 硬声明了 `'layout'`
 * （`corum-ui-chat/src/client/apply.ts:196-217`），而 celer combo 里
 * `ui-layout`（官方）与 `corum-ide-ui`（旧壳）都被禁用 ⇒ **没人 provide `layout`**
 * ⇒ chat 的 fiber 永久 pending ⇒ 渲染端「零 pending」硬门禁拒 boot
 * （`cordis.celer.patch.yml:155-160` 记着这条）。
 *
 * 但 chat 只把 `layout` 当**可选能力面**用（三处都是 optional-call，缺面 no-op）：
 *
 * | 消费点 | 调用 | 缺面时行为 |
 * |---|---|---|
 * | `apply.ts:485` `detailsLayout(ctx).openDetails?.()` | 选 tool call 拉详情抽屉 | no-op（不拉抽屉） |
 * | `apply.ts:619` `closeDetails?.()` | DetailsPanel 关闭 | no-op |
 * | `apply.ts:444` `splitPaneLayout(ctx.layout)` | 子会话查看开分栏 | 探测缺面 ⇒ 回落 `openSession` |
 *
 * 故一个「只有空方法」的 `layout` 就足以让 chat 激活，行为按上面的降级走。
 *
 * ## 与旧壳 `corum-ide-ui` 的 `layout` 的差别（不要把它们当成同一个面）
 *
 * 旧壳的 `LayoutController` 是二维网格权重模型（`toggleRegion` / `resetLayout` /
 * `openSplitPane` / `openDistillArchive` …）。celer 是**固定块骨架**，没有网格树。
 * 这里只实现 chat **实际会调用**的那两个无参方法，并且**有意不实现**任何写行为
 * —— 分栏 / 抽屉是 P4–P6 的真实能力，到那时在 celer 壳里长出对应实现（见
 * `docs/plan/PLAN-2026-12-25-celer-ai-session-fidelity.md`）。
 *
 * @module @corum/corum-celer-ui/client/celer-layout
 */

/**
 * chat 消费的 `layout` 能力面（红线 3：本地能力接口收窄，不 import 实现包）。
 *
 * 形状取自 `corum-ui-chat/src/client/apply.ts:139-165` 的 `DetailsCapableLayout` /
 * `SplitPaneCapableLayout`（两者都是 optional 成员）—— 这里只声明我们**真的实现**
 * 的那两个，其余缺省 = 能力探测判「不具备」。
 */
export interface CelerLayoutCapability {
  /** 拉详情抽屉：celer 无抽屉 ⇒ no-op（占位实现，见文件头）。 */
  openDetails(): void
  /** 关详情抽屉：同上，no-op。 */
  closeDetails(): void
  /**
   * 在**副栏**打开一个子会话（设计源 `AI 会话.pen` → `Ey88X`「会话分栏 ·
   * 父 ↔ 子 Agent · 只读副栏」）。
   *
   * 形状与 chat 侧 `SplitPaneCapableLayout`（`corum-ui-chat/src/client/apply.ts:159`）
   * 逐字一致：`{ key: 'session', title, props: { sessionId, mode: 'view' } }`。
   * chat 在能力具备时走分栏、不具备时回落 `openSession`（顶替主视图）——
   * 2026-12-25 之前 celer 有意不实现它，所以子会话查看一直顶替主视图。
   */
  openSplitPane(payload: { key: string; title: string; props?: Record<string, unknown> }): void
  /**
   * 读当前分栏 payload（形状与旧壳 `LayoutController.getSplitPanePayload` 一致）。
   *
   * **为什么必须有**：`corum-ui-conversation` 的 `splitPaneChatLayout(layout)` 探测
   * 的是 `openSplitPane` **且** `getSplitPanePayload` 两个方法；少一个就整条
   * 「咨询会话分栏」能力判缺席（`apply.ts` 里是 `… !== undefined ? {…} : {}`）——
   * 2026-12-26 排查 `setSidebarMode` 同类缺陷时发现：celer 只实现了前者，
   * 于是咨询会话在 celer 下根本开不出来（不是降级，是完全没有入口）。
   */
  getSplitPanePayload(): { key: string; title: string; props?: Record<string, unknown> } | null
  /**
   * 记忆归档（取片台）五方法（设计源 `AI 会话.pen` → `q2El6` / `OklNo`；形状与
   * `corum-memory` 的 `DistillArchiveCapableLayout` 逐字一致）。调用方是
   * `corum-ui-distill-card`（卡片上的「查看归档」）与 `corum-memory`（occupant 订阅）。
   */
  /**
   * 读当前分栏里的子会话 id（设计源 `Ey88X` A 板 ③ 态：子 Agent 卡要显示
   * 「已开栏」竖条 + 角标 ⇒ 需要知道「我这一栏现在开着吗」）。
   */
  getSplitSessionId(): string | undefined
  /** 订阅分栏开合/换人（回调带新的子会话 id；合栏时 undefined）。 */
  onSplitSessionChange(listener: (sessionId: string | undefined) => void): () => void
  openDistillArchive(payload: { jobId?: string; sessionId?: string }): void
  onOpenDistillArchive(listener: (payload: { jobId?: string; sessionId?: string }) => void): () => void
  consumePendingDistillArchive(): { jobId?: string; sessionId?: string } | null
  getDistillArchivePayload(): { jobId?: string; sessionId?: string } | null
  closeDistillArchive(): void
  /**
   * 区域显隐 / 关闭三方法（签名与 corum `LayoutController` / `GridActions` 逐字一致，
   * 见 `corum-ide-ui/src/client/service.ts:233-235,396-398`）。
   *
   * 消费方是 `@corum/corum-desktop`（`desktop/src/client/index.ts:295,297,333,334`）：
   * `setRegionHidden` 与 `closeRegion` 是非可选链直调，`showRegion` 走可选链能力探测。
   * celer 无网格「区域隐藏」概念 ⇒ 映射到面板注册表的「打开并聚焦 / 关闭编辑器 tab」，
   * 未知 slot 一律安全 no-op，绝不抛错。
   */
  setRegionHidden(slot: string, hidden: boolean): void
  closeRegion(slot: string): void
  showRegion(slot: string): void
}

/**
 * 建一个 `layout` 服务面。
 *
 * `openSplitPane` 只接 `key === 'session'`（子 Agent 子会话查看 → 980 P6 副栏）；
 * `openDistillArchive` 已接；`toggleRegion` 等仍是旧壳网格能力，celer 没有网格 ⇒
 * **不实现**（缺面让能力探测如实判 false）。
 *
 * `panels` 可选传入面板注册表面（不传 = 区域三方法退化为安全 no-op，单测可独立建）。
 * 区域三方法只对 `'corum.editor'` 槽有映射（对应面板 id `'editor'`）；其它 slot
 * 在 celer 无对应固定面板语义 ⇒ no-op，与旧壳 `closeRegion` 对不在树中 slot 的
 * 幂等行为一致。
 *
 * @returns 能力面实例（每次调用新对象——**不要**缓存成模块级单例，红线 1；
 *   服务唯一性由 cordis 根上下文 `reflect.store` 保证，不靠模块变量）。
 */
export function createCelerLayout(
  split: import('./split-pane.ts').SplitPaneStore,
  archive: import('./distill-archive.ts').DistillArchiveStore,
  panels?: Pick<import('./panel-registry.ts').PanelRegistryFace, 'open' | 'close' | 'focus'>,
): CelerLayoutCapability {
  return {
    openDetails: () => {},
    closeDetails: () => {},
    getSplitSessionId: () => {
      const snapshot = split.getSnapshot()
      return snapshot.open ? snapshot.sessionId : undefined
    },
    onSplitSessionChange: (listener) => split.onChange((snapshot) => {
      listener(snapshot.open ? snapshot.sessionId : undefined)
    }),
    getSplitPanePayload: () => {
      const snapshot = split.getSnapshot()
      if (!snapshot.open || snapshot.sessionId === undefined) return null
      return {
        key: 'session',
        title: snapshot.title,
        props: {
          sessionId: snapshot.sessionId,
          mode: 'view',
          replay: snapshot.mode === 'trajectory',
        },
      }
    },
    openSplitPane: (payload) => {
      // 只接 `key === 'session'`（子会话查看）；其它 key 是旧壳网格的面，celer 无网格。
      if (payload.key !== 'session') return
      const sessionId = payload.props?.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') return
      // `replay: true` ⇒ 副栏直接开在「轨迹回放」态（设计稿 `Ey88X` B 板：卡片 head 的
      // activity 按钮与副栏栏头同一颗；点它 = 副栏切轨迹模式）。
      const replay = payload.props?.replay === true
      split.open(sessionId, payload.title, replay ? 'trajectory' : 'stream')
    },
    // 记忆归档（取片台）：打开信号 + pending 语义都压在 `distill-archive.ts` 的
    // 状态源里（与旧壳 AppFrame 的 openDistillArchiveSignal 同款）。
    openDistillArchive: (payload) => { archive.open(payload) },
    onOpenDistillArchive: (listener) => archive.onOpen(listener),
    consumePendingDistillArchive: () => archive.consumePending(),
    getDistillArchivePayload: () => archive.getPayload(),
    closeDistillArchive: () => { archive.close() },
    // celer 无区域隐藏：编辑器区域的显隐 = 编辑器面板 tab 的打开并聚焦 / 关闭。
    setRegionHidden: (slot, hidden) => {
      if (slot !== 'corum.editor' || panels === undefined) return
      if (hidden) panels.close('editor')
      else { panels.open('editor'); panels.focus('editor') }
    },
    closeRegion: (slot) => {
      if (slot !== 'corum.editor' || panels === undefined) return
      panels.close('editor')
    },
    showRegion: (slot) => {
      if (slot !== 'corum.editor' || panels === undefined) return
      panels.open('editor')
      panels.focus('editor')
    },
  }
}
