/**
 * 错误卡动作决策（设计源 `AI 会话.pen` → `pg00400` 错误卡定稿 UAewJ）。
 *
 * ## 判据（设计稿「判据：显示「重试」还是「继续」」三条原文）
 *
 * | 条件 | 动作 | 说明 |
 * |---|---|---|
 * | 本轮 **0 条输出**（首个 delta 都没到） | **重试** | 原样重发这条提问，作为新 turn；原错误行留档不删 |
 * | **已有 ≥1 条 assistant 输出**，或工具已执行过 | **继续** | 从断点续跑，已完成的工具调用不重跑 |
 * | 模型 / 网关不支持断点续跑 | 「继续」**降级**成「重试」 | tooltip 说明：「此模型无法续跑，将重发提问」 |
 *
 * 机制现状（2026-12-25）：`SessionFace.prompt` 只有 `queue` / `steer`、**没有 resume**
 * ⇒ `continuationAvailable` 恒 `false` ⇒ 有输出时走「继续」的降级分支：按钮文案仍是
 * 「继续」（它是设计稿的形态），但点击行为与「重试」一致（重发提问），tooltip 写明原因。
 *
 * @module @corum/corum-ui-chat/client/chat/error-card-action
 */

/** 错误卡主按钮的档位。 */
export type ErrorCardActionKind = 'retry' | 'continue' | 'continue-downgraded'

/**
 * 决定错误卡主按钮的档位。
 * @param hasOutput - 本轮是否已有输出（assistant-step / tool-call）。
 * @param continuationAvailable - 机制是否具备断点续跑（当前恒 false）。
 * @returns 档位：`retry`（0 输出）/ `continue`（有输出且能续跑）/ `continue-downgraded`（有输出但不能续跑）。
 */
export function errorCardActionKind(hasOutput: boolean, continuationAvailable: boolean): ErrorCardActionKind {
  if (!hasOutput) return 'retry'
  return continuationAvailable ? 'continue' : 'continue-downgraded'
}

/**
 * 主按钮的展示文案键（`chat` 命名空间）。
 *
 * 有输出时（含降级）文案是「继续」——设计稿的形态标签；降级只换 tooltip 与行为。
 * @param kind - {@link errorCardActionKind} 的结果。
 * @returns locale key。
 */
export function errorCardActionLabelKey(kind: ErrorCardActionKind):
  | 'message.turnError.retry'
  | 'message.turnError.continue' {
  return kind === 'retry' ? 'message.turnError.retry' : 'message.turnError.continue'
}

/**
 * 主按钮是否应按「重试（重发提问）」执行 —— 降级档与重试档都重发。
 * @param kind - 档位。
 * @returns true = 重发提问（`session.prompt`）。
 */
export function errorCardActionResends(kind: ErrorCardActionKind): boolean {
  return kind !== 'continue'
}

/**
 * 主按钮的 tooltip 键（降级时给原因；否则 undefined 不给 title）。
 * @param kind - 档位。
 * @returns locale key 或 undefined。
 */
export function errorCardActionTitleKey(kind: ErrorCardActionKind): 'message.turnError.continueDowngraded' | undefined {
  return kind === 'continue-downgraded' ? 'message.turnError.continueDowngraded' : undefined
}
