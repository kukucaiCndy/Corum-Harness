/**
 * 会话主信息流（ChatView）的节点可见性规则（视图层过滤，不删快照节点）。
 *
 * 只隐藏两类系统注入行：
 * - `context`：所有非 `source.kind === 'user'` 的 `user/message` 注入
 *   （runtime-context / agent-instructions / plugin 系统提示词快照 / skill 目录与正文 /
 *   user-approval / working-directory / agent-message / subagent-settled 等）；
 * - `system-prompt`：`system/message` 产生的「系统提示词」折叠行。
 *
 * 保留：`user`、`steering`、`assistant-step`、思考/过程组、`tool-call`、`compaction`、
 * `manual-compaction`、`command`、子 Agent / orchestrate 卡等。
 *
 * 过滤只作用于 ChatView 最后要渲染的可见 key 列表：
 * - `snapshot.nodes` 保持完整，角封上下文占用、用量统计、turn 排序 anchor 与
 *   `referenceLabels` 关联不受影响；
 * - 轨迹视图独立消费事件流，仍能查看全部注入记录；
 * - 过滤先于 `groupToolRuns` 执行，原本隔着注入行的两个相邻工具卡自然贴合进同一 `tool-run`；
 * - `ChatView` 的列表是平铺座位（无按 turn 包裹的外层壳），被过滤节点直接不挂载座位，
 *   不会留下空 turn 容器、孤立 gap 或时间戳。
 *
 * @module @corum/corum-ui-chat/client/chat/stream-visibility
 */

import type { AssistantBlock } from '@corum/corum-ui-conversation/client'

export const HIDDEN_CHAT_NODE_KINDS: ReadonlySet<string> = new Set(['context', 'system-prompt'])

/** 判断节点 kind 是否应在主信息流（ChatView）中渲染。 */
export function isVisibleInChatStream(node: { readonly kind: string }): boolean {
  return !HIDDEN_CHAT_NODE_KINDS.has(node.kind)
}

/**
 * 按主信息流可见性过滤顶层 `snapshot.order`，返回新的可见 key 列表（引用稳定由调用方 memo 保证）。
 * 节点缺失时保持原有座位语义（交给座位自身返回 null，此处不擅自丢弃未知 key）。
 */
export function filterChatStreamOrder(
  order: readonly string[],
  nodeOf: (key: string) => { readonly kind: string } | undefined,
): string[] {
  return order.filter((key) => {
    const node = nodeOf(key)
    return node === undefined || isVisibleInChatStream(node)
  })
}

/**
 * AssistantMarkdown 是否真正会画出可见内容（纯 tool-call 壳或纯空白文本返回 false；
 * 非空思考行也算可见 —— 它会画成一条 `ReasoningRow` 摘要行）。
 */
export function hasRenderableAssistantBlocks(
  blocks: readonly AssistantBlock[],
  streaming: boolean,
  interrupted: boolean,
): boolean {
  if (streaming || interrupted) return true
  return blocks.some((block) => {
    if (block.kind === 'tool-call') return false
    if (block.kind === 'text' || block.kind === 'reasoning') return block.text.trim() !== ''
    return true
  })
}

export function hasNonEmptyReasoningBlock(blocks: readonly AssistantBlock[]): boolean {
  return blocks.some(block => block.kind === 'reasoning' && block.text.trim() !== '')
}

/**
 * 节点在主信息流里是否**真实可见渲染**（座位与折叠计数共用同一判据）：
 * - `context` / `system-prompt`：已被视图层过滤，false；
 * - 只含 `tool-call` 块的 `assistant-step`：AssistantMarkdown 返回 null 的空壳，false；
 * - 纯 `reasoning` 且非空的 `assistant-step`：会画思考摘要行（或被过程组折成 1 步思考），true；
 * - 其余正常节点：true。
 */
export function isRenderableStreamNode(node: {
  readonly kind: string
  readonly visibility?: string
  readonly data?: unknown
}): boolean {
  if (!isVisibleInChatStream(node)) return false
  if (node.visibility === 'hidden') return false
  if (node.kind === 'assistant-step') {
    const data = node.data as { blocks?: readonly AssistantBlock[]; status?: string } | undefined
    const blocks = data?.blocks ?? []
    return hasRenderableAssistantBlocks(
      blocks,
      data?.status === 'running',
      data?.status === 'interrupted',
    )
  }
  return true
}

/** 把消息时间戳（epoch ms）格式化为 `HH:mm`；非法时间返回空串。 */
export function formatMessageTime(time: unknown): string {
  if (typeof time !== 'number' || !Number.isFinite(time)) return ''
  return new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}
