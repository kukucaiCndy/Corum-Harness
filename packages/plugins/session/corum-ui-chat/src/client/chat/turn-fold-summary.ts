/**
 * 每轮「真实折进过程组的可见步骤」汇总（视图层纯函数）。
 *
 * 背景：`turn-process` 节点自带的 `toolCallCount / messageCount / reasoningCount`
 * 来自事件流预聚合的**整轮统计**，与主信息流实际能展开出来的可见座位对不上：
 * - `context` / `system-prompt` 已被主信息流过滤，展开后根本不存在；
 * - 只含 `tool-call` 块的 `assistant-step` 在 `AssistantMarkdown` 里是 `null` 空壳；
 * - 子 Agent / orchestrate 的 delegation 工具行被卡片取代（不在 `order` 里）；
 * - 答案 step 的内联思考（`inlineReasoning`）是在答案座位内部内联隐藏的，不在窗口节点里。
 *
 * 本模块按「展开后用户能实际看到的成员」重算合计与分项，保证组行写的数 = 展开后看到的数；
 * 若实际可见折叠数为 0，调用方直接不渲染折叠组行、也不隐藏任何成员。
 *
 * @module @corum/corum-ui-chat/client/chat/turn-fold-summary
 */
import { TURN_PROCESS_INDEPENDENT_KINDS, isSubagentDelegationTool, type TurnProcessSpec } from '../contract/turn-process.ts'
import type { ToolCallBlock } from '@corum/corum-ui-conversation/client'
import type { ChatNodeStore } from '../contract/snapshot.ts'
import { foldPartOfTool, type FoldPart } from './standard-fold.ts'
import { hasNonEmptyReasoningBlock, isRenderableStreamNode } from './stream-visibility.ts'

export interface TurnCompactFoldSummary {
  /** 实际折叠的可见步骤总数（含内联折进组的思考）。 */
  readonly foldedCount: number
  /** 实际折叠可见成员的分项计数（固定顺序）。 */
  readonly parts: readonly { readonly part: FoldPart; readonly count: number }[]
  /** 折叠成员中失败工具步骤数。 */
  readonly failedCount: number
}

export const FOLD_PART_ORDER: readonly FoldPart[] = ['thinking', 'read', 'edit', 'run', 'tool', 'subagent', 'message']
const PART_ORDER = FOLD_PART_ORDER

/** `tool-call` 节点 root 的工具名。 */
function toolNameOf(data: unknown): string {
  const root = (data as { root?: ToolCallBlock } | undefined)?.root
  if (root === null || typeof root !== 'object') return ''
  const direct = (root as { name?: unknown }).name
  if (typeof direct === 'string') return direct
  const call = (root as { call?: { name?: unknown } }).call?.name
  return typeof call === 'string' ? call : ''
}

export function toolFailed(data: unknown): boolean {
  const root = (data as { root?: ToolCallBlock } | undefined)?.root
  if (root === null || typeof root !== 'object') return false
  return (root as { kind?: unknown; isError?: unknown }).kind === 'tool-result'
    && (root as { isError?: unknown }).isError === true
}

/** 一个可见窗口成员的分项（`undefined` = 计入合计但不单独出分项标签，如中途正文/命令卡）。 */
export function memberPartOf(kind: string, data: unknown): FoldPart | undefined {
  if (kind === 'tool-call') {
    const name = toolNameOf(data)
    return foldPartOfTool(name, isSubagentDelegationTool(name))
  }
  if (kind === 'subagent-call' || kind === 'orchestrate-call') return 'subagent'
  if (kind === 'assistant-step') {
    const blocks = (data as { blocks?: Parameters<typeof hasNonEmptyReasoningBlock>[0] } | undefined)?.blocks ?? []
    const hasReasoning = hasNonEmptyReasoningBlock(blocks)
    const hasOtherVisible = blocks.some((b) => {
      if (b.kind === 'tool-call' || b.kind === 'reasoning') return false
      if (b.kind === 'text') return b.text.trim() !== ''
      return true
    })
    if (hasReasoning && !hasOtherVisible) return 'thinking'
    // 同时带正文的思考 step 作为 1 个座位展开（正文直接可见），不单列思考标签避免重复。
    return undefined
  }
  return undefined
}

/**
 * 计算每个 turn 在紧凑档（foldAll）下真实折叠的可见成员统计。
 * @param order - 主信息流可见 key 列表（已过滤 context 等，或含部分 context 均安全，内部再判一次）。
 * @param nodeStore - 快照节点读取面。
 */
export function buildCompactFoldSummaries(
  order: readonly string[],
  nodeStore: ChatNodeStore,
): ReadonlyMap<number, TurnCompactFoldSummary> {
  const specs = new Map<number, TurnProcessSpec>()
  const byTurn = new Map<number, { key: string; kind: string; anchorSeq: number; data: unknown }[]>()
  for (const key of order) {
    const node = nodeStore.get(key)
    if (node === undefined) continue
    const location = node.location
    const turn = location.kind === 'turn' || location.kind === 'step' ? location.turn.turn : undefined
    if (turn === undefined) continue
    if (node.kind === 'turn-process') {
      specs.set(turn, node.data as unknown as TurnProcessSpec)
    }
    const list = byTurn.get(turn)
    const entry = { key, kind: node.kind as string, anchorSeq: node.anchorSeq, data: node.data }
    if (list === undefined) byTurn.set(turn, [entry])
    else list.push(entry)
  }

  const out = new Map<number, TurnCompactFoldSummary>()
  for (const [turn, spec] of specs) {
    const nodes = byTurn.get(turn) ?? []
    if (spec.answerAnchorSeq === null) {
      out.set(turn, { foldedCount: 0, parts: [], failedCount: 0 })
      continue
    }
    const answerSeq = spec.answerAnchorSeq
    const startSeq = spec.processStartSeq
    const counts = new Map<FoldPart, number>()
    let total = 0
    let failed = 0
    for (const item of nodes) {
      if (TURN_PROCESS_INDEPENDENT_KINDS.has(item.kind)) continue
      if (item.anchorSeq < startSeq || item.anchorSeq >= answerSeq) continue
      if (!isRenderableStreamNode({ kind: item.kind, data: item.data })) continue
      total++
      const part = memberPartOf(item.kind, item.data)
      if (part !== undefined) counts.set(part, (counts.get(part) ?? 0) + 1)
      if (item.kind === 'tool-call' && toolFailed(item.data)) failed++
    }
    // 答案 step 的内联思考：答案座位不折，但其 ReasoningRow 在紧凑折叠时内联隐藏，
    // 展开组行后同样会展开显示 ⇒ 计入 1 步思考，保证「写的数 = 展开后看到的数」。
    if (spec.inlineReasoning) {
      total++
      counts.set('thinking', (counts.get('thinking') ?? 0) + 1)
    }
    out.set(turn, {
      foldedCount: total,
      parts: PART_ORDER
        .filter(part => part !== 'message' && (counts.get(part) ?? 0) > 0)
        .map(part => ({ part, count: counts.get(part) ?? 0 })),
      failedCount: failed,
    })
  }
  return out
}
