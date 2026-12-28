/**
 * Chat-owned selection state shared by the transcript and details panel.
 *
 * @module @corum/corum-ui-chat/client/contract/store
 */
import type { DensityTier } from '../../chat-settings.ts'

/** Tool call identity as carried by Chat nodes. */
export type ToolCallId = string

/** Selection target for the Chat details linkage channel. */
export interface SelectionTarget {
  turnSeq: number
  stepSeq?: number
  callId?: ToolCallId
  toolName?: string
}

/**
 * 手动展开的轮次过程组记录。
 * 键为稳定 stepId：本轮首个过程证据的 durable seq，运行中与闭轮同值
 * （`T6gd1` R2/D1：展开集合按 stepId 记忆，切档后自动还原）。
 */
export interface TurnProcessViewEntry {
  readonly turn: number
  readonly controlAnchorSeq: number
}

/** 一个 Turn 被「钉住」的密度档（`T6gd1` D1=A：切密度只影响后续轮次）。 */
export interface DensityPinEntry {
  readonly turn: number
  readonly tier: DensityTier
}

/** Per-Session state shared only by the Chat view and details surface. */
export interface ChatStoreState {
  selection: SelectionTarget | null
  turnProcesses: TurnProcessViewEntry[]
  /**
   * 切密度时被钉在旧档上的轮次（设计源 `AI 会话.pen` → `T6gd1` 决定 D1=A
   * 「只影响后续轮次 —— 不动历史，不跳位」）。
   *
   * 语义：`densityPins` 里出现的 turn 用**钉住的档**渲染，其余 turn 用当前密度档。
   * 切档那一刻把「当时已存在的轮次」逐轮钉住；「应用到全部 N 轮」清空它。
   */
  densityPins: DensityPinEntry[]
}
