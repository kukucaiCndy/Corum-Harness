/**
 * 「当前在副栏开着的子会话」（设计源 `AI 会话.pen` → `Ey88X` A 板 ③ 态）。
 *
 * 子 Agent 卡要显示「已开栏」竖条 + 右上角角标，并且「再点 = 聚焦副栏、不重复开」——
 * 这要求卡片知道**分栏里现在是谁**。分栏状态在壳（celer）的 `SplitPaneStore` 里，
 * 本包通过 `ctx.layout` 的能力面（`getSplitSessionId` / `onSplitSessionChange`，
 * 旧壳 ide-shell 没有这两个方法 ⇒ 缺面时恒 undefined，卡片按静息态渲染）订阅。
 *
 * 同一 bundle 内的模块级状态（红线 1 允许：跨 bundle 的共享面仍走 cordis 服务 /
 * `layout` 能力面，这里只是本包自己的 React 读取面）。
 *
 * @module @corum/corum-ui-chat/client/chat/open-split-child
 */
import { useSyncExternalStore } from 'react'

/** 分栏能力面（运行时探测来的窄化形；`undefined` = 该壳没有分栏可读面）。 */
export interface SplitSessionCapability {
  readonly getSplitSessionId: () => string | undefined
  readonly onSplitSessionChange: (listener: (sessionId: string | undefined) => void) => () => void
}

let current: string | undefined
const listeners = new Set<() => void>()

/** 当前副栏里的子会话 id（没有则 undefined）。 */
export function openSplitChildId(): string | undefined {
  return current
}

/**
 * 接上壳的分栏能力面（apply 期调一次）。
 * @param capability - 分栏读取面；缺面时传 undefined（清空并保持 undefined）。
 * @returns 退订函数。
 */
export function bindOpenSplitChild(capability: SplitSessionCapability | undefined): () => void {
  if (capability === undefined) {
    current = undefined
    return () => {}
  }
  try {
    current = capability.getSplitSessionId()
  } catch {
    current = undefined
  }
  const off = capability.onSplitSessionChange((sessionId) => {
    if (sessionId === current) return
    current = sessionId
    for (const listener of listeners) listener()
  })
  return () => {
    off()
    current = undefined
    for (const listener of listeners) listener()
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** 订阅「当前副栏子会话」（uSES：返回字符串原始值，稳定）。 */
export function useOpenSplitChild(): string | undefined {
  return useSyncExternalStore(subscribe, openSplitChildId, () => undefined)
}
