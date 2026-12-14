/**
 * 空态输入框下方的建议 chip（`主界面.pen` 候选38 suggestions · 2026-12-09）。
 *
 * 两个空态共用（无会话空态的居中输入框、blank 会话的居中 composer）：点一下把
 * 提示词填进输入框，**不直接发送** —— 发送权始终在用户手里。
 */
export interface Suggestion {
  /** chip 上显示的短标签。 */
  readonly label: string
  /** 填进输入框的提示词。 */
  readonly prompt: string
}

export const SUGGESTIONS: readonly Suggestion[] = [
  { label: '读一份文档', prompt: '读一份文档：帮我梳理它的结构与要点。' },
  { label: '修一个 bug', prompt: '修一个 bug：先定位根因，再给出修复与验证步骤。' },
  { label: '写个落地页', prompt: '写个落地页：给出结构、文案与实现方案。' },
]
