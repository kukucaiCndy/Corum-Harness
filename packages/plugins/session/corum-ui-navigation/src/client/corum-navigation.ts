/**
 * corum session navigation service — holds the MainSelection state and manages
 * retain/release reference lifecycle, replacing the official `UiWorkspaceService`
 * navigation layer that is disabled in the IDE patch (`cordis.ide.patch.yml:27`).
 *
 * **Why this exists**: rc3 `ISessions` has no `open`/`clear`/`list.current` —
 * navigation is the view owner's job, and the official owner is `uiWorkspace`,
 * which corum disables. This service is the corum-side owner: a cordis Service
 * (singleton across bundles via `reflect.store`), holding a `MainSelection`
 * equivalent and a retained `SessionReference` whose lifecycle mirrors the
 * official `replaceMain`/`clearMain` pattern.
 *
 * **Why this is a separate package** (2026-10-31 circular-dependency fix):
 * Originally this service was provided inside `@corum/corum-ui-conversation`'s
 * `apply()` (as `applyCorumSessionNavigation(ctx)`). But conversation hard-injects
 * `layout` (for user-action/newTaskForm), and `@corum/corum-ide-ui` hard-injects
 * `corumNavigation` (for the shell's session bar). This created a service
 * activation cycle: conversation needs layout (provided by ide-shell) →
 * ide-shell needs corumNavigation (provided by conversation) → neither activates
 * → 23 plugins stuck pending, blocking web boot. Extracting navigation into a
 * package that only injects `sessions` breaks the cycle: navigation activates
 * first (sessions is always available), then ide-shell (gets corumNavigation),
 * then conversation (gets layout from ide-shell + corumNavigation from here).
 *
 * Reference lifecycle (mirrors official navigation.ts:507–530):
 * - `openSession(target)` → `retain(target, {source:'mainView'})`, release the
 *   previous `mainReference`, store the new one, update selection store.
 * - `clearSelection()` → release `mainReference`, clear selection store.
 * - Service `dispose` → release any held reference.
 * - Rapid switching is safe: the previous reference is released synchronously
 *   before the new one is stored, so only one `mainView` reference is live at a
 *   time (no leak).
 */
import { Service, type Context } from '@deepseek-ai/cordis'
import type {
  ISessions,
  SessionReference,
  SessionTarget,
} from '@deepseek-ai/dsh-api-session-controller/client'
// Type-only import for the SessionReferenceSourceMap augmentation: the official
// dsh-client-ui-session package declares `mainView` as a valid SessionReferenceSource
// (used in sessions.retain(target, { source: 'mainView' })). Without this import,
// TypeScript resolves SessionReferenceSource to only 'controllerOperation' | 'gateway'
// and rejects 'mainView'. The import is erased at runtime (type-only).
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { loadLastSession, persistLastSession, shouldRestoreSelection } from './last-session-store.ts'

/**
 * fork（corum）：声明合并 `SessionReferenceSourceMap`，新增 `'splitPane'` 源。
 *
 * 先例同 `mainView`（dsh-client-ui-session 的 declare module，上方 type-only import
 * 拉入）。分栏右栏会话经 `sessions.retain(target, { source: 'splitPane' })` 保留，
 * 保证右栏会话不被回收（GC 只释放无引用的会话；splitPane 引用与 mainView 引用
 * 独立计数，右栏关闭时 release）。
 *
 * 声明合并落本包（corum-ui-navigation）的原因：本包是 session 引用保留的唯一
 * 调用方（openSession→retain('mainView')），splitPane 保留也经同一
 * CorumSessionNavigation 服务发起，类型闭合在此处。
 */
declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    splitPane: unknown
  }
}

/** Equivalent to the official `MainSelection` (navigation.ts:33–36). */
export interface CorumMainSelection {
  readonly sessionId?: SessionId
}

/** corum-side session navigation and selection owner. */
export interface CorumSessionNavigation {
  /** The current main selection observable; `sessionId` is undefined when nothing is selected. */
  readonly selection: ObservableSnapshot<CorumMainSelection>
  /**
   * Select a Session and retain its reference as the main view, releasing the
   * previously retained reference. Fire-and-forget: returns immediately.
   * @param target - Session id to display.
   */
  openSession(target: SessionTarget): void
  /**
   * Clear the current selection and release the retained main reference.
   * Used by "new session" / close-session / archive-current flows.
   */
  clearSelection(): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** corum session navigation owner (replaces disabled uiWorkspace navigation). */
    corumNavigation: CorumSessionNavigation
  }
}

/**
 * Implements corum session navigation as a cordis Service.
 *
 * Singleton across bundles is guaranteed by the root context `reflect.store`
 * (proven in `.dbg/cordis-singleton-probe.md`): `ctx.plugin(CorumSessionNavigationService)`
 * registers one instance under the name `corumNavigation`, and every consumer's
 * `inject(['corumNavigation'])` gets the same instance.
 */
class CorumSessionNavigationServiceImpl extends Service implements CorumSessionNavigation {
  private readonly store = createSnapshotStore<CorumMainSelection>({})
  private mainReference: SessionReference | undefined
  /**
   * 用户是否已经主动操作过选择（切会话 / 清选择）。
   *
   * **竞态**：恢复是异步的（先读 IPC，再等列表 `ready`）。若用户在它完成前
   * 就切了会话，恢复**必须让路** —— 否则用户刚切过去就被拉回旧会话。
   *
   * ⚠️ 「只试一次」靠**闭包里的 `settled` 标志**（在 retain 之前置位）：恢复定局后
   * `tryRestore` 返回 true ⇒ 订阅回调里立刻 `unsubscribe()`，之后列表再怎么变都不会
   * 再进这个函数。**不能只靠退订**：`applySelection` → `retain` 会同步通知列表订阅者
   * （官方 `publishRetention` → `list.set`），重入发生在 `tryRestore` 返回之前，退订
   * 根本来不及 ⇒ 无限递归（2026-12-14 实测事故，见 `restoreLastSelection` 内的注释）。
   */
  private userTouched = false

  constructor(ctx: Context, private readonly sessions: ISessions) {
    super(ctx, 'corumNavigation')
    // Release the main reference when the service is disposed (fiber teardown).
    ctx.effect(() => () => {
      const ref = this.mainReference
      this.mainReference = undefined
      ref?.release()
    }, 'corum-navigation: main reference lifecycle')
    // ⚠️ **订阅必须在 dispose 时退掉**：restoreLastSelection 会订阅会话列表直到
    // `ready`。fiber teardown 后服务已不再持有 mainReference，若订阅还在，
    // 列表变化会回调到一个已废弃的实例上（轻则空转，重则在 teardown 后又
    // retain 一个引用 ⇒ 泄漏）。
    let unsubscribeList: (() => void) | undefined
    ctx.effect(() => () => {
      unsubscribeList?.()
      unsubscribeList = undefined
    }, 'corum-navigation: restore subscription lifecycle')
    this.restoreLastSelection((unsub) => { unsubscribeList = unsub })
  }

  get selection(): ObservableSnapshot<CorumMainSelection> {
    return this.store
  }

  /**
   * 启动时把选择恢复到「上次选中的会话」（#258）。
   *
   * host 重启 → 外壳整页重载 → 选择是纯内存的、已归零。没有这一步，用户会被
   * 带回默认会话、丢掉任务上下文。
   *
   * **只试一次**，且必须等会话列表 `ready`（`pending` 时 `ids` 是空的，判
   * 「不存在」会误杀有效会话）。判据在 `shouldRestoreSelection`（纯函数，可单测）。
   * 失败一律静默：恢复不了就退回默认行为，**绝不**去 retain 一个不存在的会话。
   */
  private restoreLastSelection(registerUnsubscribe: (unsub: () => void) => void): void {
    void (async () => {
      const record = await loadLastSession()
      if (record === null) return
      // 订阅列表直到 ready（或用户已主动操作）：pending 阶段的 ids 不可信。
      //
      // ⚠️ **重入**：`applySelection` → `sessions.retain` → 官方 `publishRetention`
      // 会**同步** `list.set` 并通知本订阅（retainedBy 变化即发）。所以「定局」必须
      // 发生在 retain **之前** —— 否则重入的回调会再进 `applySelection`，无限递归
      // （2026-12-14 实测：启动刷 ~35 条 Maximum call stack size exceeded，恢复的会话
      // 卡在「载入历史…」）。`settled` 是这条防线，退订只是收尾。
      let settled = false
      const tryRestore = (): boolean => {
        if (settled) return true
        // 用户已经主动操作过 ⇒ 恢复作废（否则会把用户拉回旧会话）。
        if (this.userTouched) { settled = true; return true }
        const state = this.sessions.list.getSnapshot()
        if (state.phase !== 'ready') return false
        // 先定局再动 retain：retain 期间的重入回调直接返回 true，不会再 retain。
        settled = true
        if (!shouldRestoreSelection(record.sessionId, state)) return true
        try {
          // 走内部路径而非 openSession：恢复不应再写一次记录（值相同，纯冗余），
          // 更不能把 userTouched 置位（那会让「用户操作过」的语义失真）。
          this.applySelection(record.sessionId as SessionTarget)
        } catch {
          // retain 失败（会话刚被删 / 换了 home）：静默退回默认行为。
        }
        return true
      }
      if (tryRestore()) return
      let unsubscribe: (() => void) | undefined
      unsubscribe = this.sessions.list.subscribe(() => {
        // 返回 true ⇒ 恢复已定局（成功 / 不该恢复 / 用户已操作）⇒ 立刻退订。
        if (tryRestore()) unsubscribe?.()
      })
      // 交给构造器登记：dispose 时必须退订（见构造器里的说明）。
      registerUnsubscribe(unsubscribe)
    })()
  }

  /** retain + 更新选择 + 换引用（不含持久化、不含 userTouched）。 */
  private applySelection(target: SessionTarget): void {
    const reference = this.sessions.retain(target, { source: 'mainView' })
    // If retain resolved a different generation (e.g. target was a subagent
    // address), use the reference's sessionId for selection.
    this.store.set({ sessionId: reference.sessionId })
    // Release the previous reference AFTER storing the new one — ensures no
    // gap where selection is empty mid-switch (official replaceMain pattern).
    const previous = this.mainReference
    this.mainReference = reference
    previous?.release()
  }

  openSession(target: SessionTarget): void {
    // 用户主动操作：恢复必须让路（见 userTouched 的竞态说明）。
    this.userTouched = true
    this.applySelection(target)
    const sessionId = this.store.getSnapshot().sessionId
    // 记下选择（落 home，跨 host 重启/整页重载可恢复）。失败静默：
    // 记不住不该挡住用户切会话。
    if (sessionId !== undefined) void persistLastSession(sessionId)
  }

  clearSelection(): void {
    this.userTouched = true
    const previous = this.mainReference
    this.mainReference = undefined
    this.store.set({})
    previous?.release()
    // 清选择也要清记录，否则下次启动会把用户拉回他刚关掉的会话。
    void persistLastSession('')
  }
}

/** Provide the corum session navigation service. */
export function applyCorumSessionNavigation(ctx: Context): void {
  ctx.plugin(CorumSessionNavigationServiceImpl, ctx.sessions)
}
