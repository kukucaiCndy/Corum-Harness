/**
 * `accountState` 服务的**可选**解析源（公开独立版降级）。
 *
 * ## 为什么不能继续写在顶层 `inject` 里
 *
 * 账户服务的实现在 `@corum/corum-ui-account`（云端账户 = 私有能力）。cordis 的
 * `inject` **没有可选依赖形态**：声明即硬依赖，服务缺席时本 fiber 不激活 ⇒
 * 整个 IDE 壳（活动栏 / 网格 / 设置中心）都装不起来。公开发行组合里没有该包，
 * 于是「有账户服务」与「无账户服务」必须都能让壳正常激活。
 *
 * ## 用什么替代（两条判据，缺一不可）
 *
 * ① **严格读**：`ctx.reflect.get('accountState', true)` —— `reflect.get` 的文档语义
 *    正是「Read a service from the store **without the inject requirement**」，而
 *    `strict=true` 保证只拿到「提供方 fiber 处于 ACTIVE 态」的实现（未装配 / 装配中
 *    一律 undefined）。同款用法见 `corum-ide-sidebar-ui` 的 `resolveSaveSession`。
 * ② **事件重读**：`ctx.on('internal/service', …)` 由 cordis 在 store 变更
 *    （provide / 卸载 / 换实例）时 emit。⚠️ 事件携带的 `value` **不可信**——它是
 *    `_getImpl(name, false)`（非严格）读到的值，可能正是「还没 ACTIVE」的实例；
 *    因此 listener 只按 `name` 过滤，随后**再严格读一次**，以重读结果为准。
 *    不轮询：事件驱动，服务晚装 / 换实例 / 卸载都会被这一条路径覆盖。
 *
 * ## 为什么是「稳定源」而不是「apply 时快照」
 *
 * 槽的 inject 面结果被 ui-renderer **按 entry 永久缓存**（`rootInjectCache` 只跑一次
 * `runInject`），所以 apply 时算出的 `AccountFace` 一旦固化成常量，服务晚于本壳装配
 * 时界面会永久冻结在降级态。这里下发的是 uSES 源（`getSnapshot` + `subscribe`）：
 * 组件侧以选择器 hook 读，服务晚装 / 换实例 / 卸载都会触发重渲染。
 *
 * 两个面：
 *   - `face`：服务实例本身（`AccountFace | null`）——账户页要调动作，必须拿到实例；
 *   - `view`：`face?.view.getSnapshot() ?? null`（`AccountViewFace | null`）——
 *     活动栏文案与 `edition` 判定只要快照。
 *
 * `view.subscribe` 同时订阅「服务实例变化」与「当前实例的 view 变化」：服务晚装时
 * 重新绑定（旧实例的 view 订阅已随卸载失效），卸载后快照回落 `null`。
 *
 * @module corum-ide-ui/client/account-source
 */
import type { AccountFace, AccountViewFace } from './account-face.ts'

/**
 * 服务名（跨 bundle **逐字一致**；与 `@corum/corum-ui-account` 的
 * `ACCOUNT_STATE_SERVICE` 同一字面量）。本包不 import 实现包取常量（红线 3：
 * 公开壳不得依赖私有实现包，连 type import 都不新增）。
 */
const ACCOUNT_STATE_SERVICE = 'accountState'

/** uSES 兼容源（`useSyncExternalStore` 契约）。 */
export interface OptionalSource<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/** 账户面可选源的两个面 + 释放。 */
export interface OptionalAccountSource {
  /** 服务实例面：`null` = 未装配（公开版恒此格）。 */
  readonly face: OptionalSource<AccountFace | null>
  /** 状态快照面：`null` = 未装配（服务有实例但快照为空的情况不会出现）。 */
  readonly view: OptionalSource<AccountViewFace | null>
  /** 退订内部监听（apply 的 effect cleanup 调用）。 */
  dispose(): void
}

/**
 * 本模块需要的 context 最小面（壳的 ClientContext 结构上满足；单测可用假对象）。
 *
 * 刻意不写 `Context`：测试不需要真 cordis，`reflect.get` + `on` 两个方法即可。
 */
export interface AccountSourceContext {
  readonly reflect: { get(name: string, strict?: boolean): unknown }
  on(name: 'internal/service', listener: (name: string, value: unknown) => void): () => void
}

/**
 * 形状守卫：只接受**服务实例该有的样子**（有 uSES 契约的 `view`）。
 *
 * 为什么需要：`reflect.get` 返回 `any`，而 `undefined`/`null`/半装配对象都可能出现。
 * 有了守卫，`face === null` 就是「不可用」的唯一判据，调用方不必再逐个探测方法。
 * @param value - `reflect.get` 的原始返回值。
 * @returns 收窄后的账户面，或 `null`。
 */
function asAccountFace(value: unknown): AccountFace | null {
  if (value === null || typeof value !== 'object') return null
  const view = (value as { view?: unknown }).view
  if (view === null || typeof view !== 'object') return null
  const seat = view as { getSnapshot?: unknown; subscribe?: unknown }
  if (typeof seat.getSnapshot !== 'function' || typeof seat.subscribe !== 'function') return null
  return value as AccountFace
}

/**
 * 造一个可选的账户面源（服务缺席时两个面都返回 `null`，不是一个「假服务」）。
 * @param ctx - 壳 context（只需要 `reflect.get` 与 `on`，见 {@link AccountSourceContext}）。
 * @returns 稳定的两个 uSES 源 + 释放函数。
 */
export function createOptionalAccountSource(ctx: AccountSourceContext): OptionalAccountSource {
  /** 严格读一次（唯一读点，`getSnapshot` 之外的路径都经过它）。 */
  const read = (): AccountFace | null => asAccountFace(ctx.reflect.get(ACCOUNT_STATE_SERVICE, true))

  let face: AccountFace | null = read()
  /** 服务实例变化（`face` 引用变化）的订阅者。 */
  const faceListeners = new Set<() => void>()
  /** 状态快照变化的订阅者（实例变化 + 当前实例 view 变化都通知）。 */
  const viewListeners = new Set<() => void>()
  let offView: (() => void) | undefined
  let offService: (() => void) | undefined
  let disposed = false

  const notify = (listeners: Set<() => void>): void => {
    // 快照替换：listener 在回调里可能退订（Set 迭代期间改动会跳过项）。
    for (const listener of [...listeners]) listener()
  }

  /** 绑定「当前实例」的 view 订阅（实例换/卸载时先退旧订阅）。 */
  const bindView = (): void => {
    offView?.()
    offView = undefined
    if (face === null) return
    offView = face.view.subscribe(() => { notify(viewListeners) })
  }

  /** 事件到了之后按名字过滤再**严格重读**（不用事件里的 value）。 */
  const refresh = (): void => {
    const next = read()
    if (next === face) return
    face = next
    bindView()
    notify(viewListeners)
    notify(faceListeners)
  }

  bindView()
  offService = ctx.on('internal/service', (name) => {
    if (name !== ACCOUNT_STATE_SERVICE) return
    refresh()
  })

  return {
    face: {
      getSnapshot: () => face,
      subscribe: (listener) => {
        faceListeners.add(listener)
        return () => { faceListeners.delete(listener) }
      },
    },
    view: {
      // 直接转发实现侧的 uSES 快照（引用在服务侧变化时才换，故此处无需缓存）；
      // 服务未装配时恒 `null`（稳定引用，不会让 uSES 认为「变了」）。
      getSnapshot: () => face?.view.getSnapshot() ?? null,
      subscribe: (listener) => {
        viewListeners.add(listener)
        return () => { viewListeners.delete(listener) }
      },
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      offService?.()
      offService = undefined
      offView?.()
      offView = undefined
      faceListeners.clear()
      viewListeners.clear()
      face = null
    },
  }
}
