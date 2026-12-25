/** `approval` namespace dictionaries. */

/** Simplified Chinese dictionary and key-set source of truth. */
export const zh = {
  waiting: '等待审批',
  'detail.aria': '审批详情',
  escalation: '工具 {toolName} 请求越权执行',
  reject: '拒绝',
  allowOnce: '允许一次',
  allowOptions: '允许方式',
  allowSession: '允许这类',
  allowSessionRequest: '仅相同工具和审批原因，断开连接后失效',
  allowSessionEscalation: '本会话内相同提权档位免问',
  /** 卡头 `· 请求授权（越权写入工作区之外）`（设计稿 pg00400 定稿原文）。 */
  'headline.why': '· 请求授权（越权写入工作区之外）',
  /** 卡底一行提示（设计稿 pg00400 定稿原文）。 */
  waitNote: 'Agent 在这里暂停，等你决定（不超时、不自动放行）',
} satisfies Record<string, string>

/** Approval dictionary key union. */
export type ApprovalKey = keyof typeof zh

/** English dictionary, checked against the Chinese key set. */
export const en = {
  waiting: 'Waiting for approval',
  'detail.aria': 'Approval details',
  escalation: 'Tool {toolName} requests privileged execution',
  reject: 'Reject',
  allowOnce: 'Allow once',
  allowOptions: 'Approval options',
  allowSession: 'Allow this kind',
  allowSessionRequest: 'Same tool and reason only; cleared on disconnect',
  allowSessionEscalation: 'Same escalation mode in this session',
  'headline.why': '· Requesting permission (writing outside the workspace)',
  waitNote: 'The Agent is paused here waiting for your decision (no timeout, no auto-allow)',
} satisfies Record<ApprovalKey, string>
