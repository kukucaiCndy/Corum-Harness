/**
 * 「记忆归档（取片台）」的**打开信号** + 归档能力面的状态（设计源 `AI 会话.pen` →
 * `q2El6` / `OklNo`「记忆归档 v2 · 取片台」）。
 *
 * ## 为什么需要它
 *
 * 取片台（`corum-memory` 的 `LightTable`）2026-12-16 已实现，但它在 celer 里**进不去**：
 * 调用方 `corum-ui-distill-card` 与宿主 `corum-memory` 都按「能力探测」走
 * `ctx.layout` 的五个记忆归档方法（`distill-face.ts` 的 `DistillArchiveCapableLayout`）。
 * celer 的 `layout` 面（`celer-layout.ts`）之前没有这五个方法 ⇒ 卡片按钮按「不具备」
 * 降级 ⇒ 归档永远打不开（本轮调研见台账 `audit.p8.memory-archive-unreachable-in-celer`）。
 *
 * ## 语义（照旧壳 `AppFrame.tsx:1598-1622` 的 pending 模式）
 *
 * - `open(payload)`：有订阅者就逐个通知；**没有订阅者就把 payload 存为 pending**
 *   （occupant 还没挂上时不丢信号）。
 * - `consumePending()`：occupant 挂载时取走 pending（一次性）。
 * - `getPayload()`：重挂载恢复当前归档（不是一次性）。
 * - `close()`：清掉 payload（取片台自己被 Esc / ★ 关闭时也会调）。
 *
 * @module @corum/corum-celer-ui/client/distill-archive
 */

/** 打开记忆归档的载荷（与 `distill-face.ts` 的 `DistillArchivePayload` 逐字一致）。 */
export interface DistillArchivePayload {
  readonly jobId?: string
  readonly sessionId?: string
}

/** 归档打开信号源（红线 1：由 `layout` 服务面持有同一实例，跨 bundle 共享）。 */
export interface DistillArchiveStore {
  /** 打开归档（无订阅者时记为 pending）。 */
  open: (payload: DistillArchivePayload) => void
  /** 关闭归档（清 payload）。 */
  close: () => void
  /** 订阅「打开归档」；返回退订函数。 */
  onOpen: (listener: (payload: DistillArchivePayload) => void) => () => void
  /** 取走 pending 载荷（一次性；无则 null）。 */
  consumePending: () => DistillArchivePayload | null
  /** 读当前载荷（可重复读；无则 null）。 */
  getPayload: () => DistillArchivePayload | null
}

/**
 * 建一个归档信号源。
 * @returns 信号源实例（每次调用新实例；唯一性靠 cordis 根上下文，红线 1）。
 */
export function createDistillArchiveStore(): DistillArchiveStore {
  let payload: DistillArchivePayload | null = null
  let pending: DistillArchivePayload | null = null
  const listeners = new Set<(payload: DistillArchivePayload) => void>()
  return {
    open: (next) => {
      payload = next
      if (listeners.size === 0) {
        pending = next
        return
      }
      for (const listener of listeners) listener(next)
    },
    close: () => {
      payload = null
      pending = null
    },
    onOpen: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    consumePending: () => {
      const taken = pending
      pending = null
      return taken
    },
    getPayload: () => payload,
  }
}
