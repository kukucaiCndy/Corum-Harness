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
}

/**
 * 建一个极简 `layout` 服务面。
 *
 * 故意**不**实现 `openSplitPane` / `openDistillArchive` / `toggleRegion`：
 * 那些是旧壳的网格能力，celer 没有网格；实现半吊子的同名方法会让 chat 的
 * 能力探测（`typeof layout.openSplitPane === 'function'`）误判「具备」而走进
 * 一条不存在的路径。缺面 ⇒ 探测为 false ⇒ chat 自己回落 `openSession`。
 *
 * @returns 能力面实例（每次调用新对象——**不要**缓存成模块级单例，红线 1；
 *   服务唯一性由 cordis 根上下文 `reflect.store` 保证，不靠模块变量）。
 */
export function createCelerLayout(): CelerLayoutCapability {
  return {
    openDetails: () => {},
    closeDetails: () => {},
  }
}
