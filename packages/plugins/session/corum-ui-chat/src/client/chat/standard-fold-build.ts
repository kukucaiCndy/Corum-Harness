/**
 * 把 Chat 快照翻译成「标准档（`density === 'standard'`）每轮保留哪些步骤」的判决表。
 *
 * `standard-fold.ts` 是纯规则；这里只做一件配套的事：从 `order` + `nodeStore`
 * 取出**每一轮的过程成员**（与 `ChatNodeSeat` 的 `processMember` 同口径：
 * `anchorSeq ∈ [processStartSeq, answerAnchorSeq)` 且 kind 不属于
 * `TURN_PROCESS_INDEPENDENT_KINDS`），把每个成员归到 `FoldPart`，再交给纯函数。
 *
 * @module @corum/corum-ui-chat/client/chat/standard-fold-build
 */
import { TURN_PROCESS_INDEPENDENT_KINDS, isSubagentDelegationTool, type TurnProcessSpec } from '../contract/turn-process.ts'
import { hasAssistantReplyContent } from '../contract/assistant-content.ts'
import type { AssistantBlock, ToolCallBlock } from '@corum/corum-ui-conversation/client'
import type { ChatNodeStore } from '../contract/snapshot.ts'
import { foldPartOfTool, standardFoldOf, type FoldPart, type FoldStep, type StandardFold } from './standard-fold.ts'
import { isRenderableStreamNode } from './stream-visibility.ts'

export type { StandardFold } from './standard-fold.ts'

/** 取一个工具块的名字（running root 有 `name`；tool-result 的名字在 `root.call.name`）。 */
function toolNameOf(root: unknown): string {
  if (root === null || typeof root !== 'object') return ''
  const direct = (root as { name?: unknown }).name
  if (typeof direct === 'string') return direct
  const nested = (root as { call?: { name?: unknown } }).call?.name
  return typeof nested === 'string' ? nested : ''
}

/** 已落定且报错（`RunningToolCall` 没有 `kind`，只有结果节点才有 `isError`）。 */
function toolFailed(root: unknown): boolean {
  if (root === null || typeof root !== 'object') return false
  const value = root as { kind?: unknown; isError?: unknown }
  return value.kind === 'tool-result' && value.isError === true
}

/** 一个节点在折叠判决里的类别（`undefined` = 这个 kind 不参与折叠，永远保留）。 */
export function foldPartOfNode(kind: string, data: unknown): FoldPart | undefined {
  switch (kind) {
    case 'tool-call': {
      const name = toolNameOf((data as { root?: unknown } | undefined)?.root)
      return foldPartOfTool(name, isSubagentDelegationTool(name))
    }
    case 'subagent-call':
    case 'orchestrate-call':
      return 'subagent'
    case 'assistant-step': {
      // 中途助手正文（设计稿 B 板的 agent-say）是产品内容，保留；纯思考才折。
      const blocks = (data as { blocks?: readonly AssistantBlock[] } | undefined)?.blocks ?? []
      return hasAssistantReplyContent(blocks) ? 'message' : 'thinking'
    }
    /* v8 ignore next -- 其余 kind 不在过程成员里，或按工具类永远保留 */
    default:
      return 'tool'
  }
}

/**
 * 计算本轮各 turn 的标准档折叠判决。
 * @param order - Chat 可见节点顺序（`snapshot.order`）。
 * @param nodeStore - 节点读取面（`snapshot.nodes`）。
 * @returns turn → 判决；没有可折步骤的轮不出现在表里。
 */
export function buildStandardFolds(
  order: readonly string[],
  nodeStore: ChatNodeStore,
): ReadonlyMap<number, StandardFold> {
  const specs = new Map<number, TurnProcessSpec>()
  const members = new Map<number, FoldStep[]>()
  for (const key of order) {
    const node = nodeStore.get(key)
    if (node === undefined) continue
    const location = node.location
    if (location.kind !== 'turn' && location.kind !== 'step') continue
    const turn = location.turn.turn
    const spec = nodeStore.process(key)?.spec
    if (spec !== undefined && spec.turn === turn) specs.set(turn, spec)
    const kind = node.kind as string
    if (TURN_PROCESS_INDEPENDENT_KINDS.has(kind)) continue
    // 主信息流根本不渲染的成员（context / system-prompt / 纯 tool-call 空壳 step 等）不参与折叠计数。
    if (!isRenderableStreamNode(node)) continue
    const part = foldPartOfNode(kind, node.data)
    /* v8 ignore next -- foldPartOfNode 恒返回值 */
    if (part === undefined) continue
    const root = (node.data as { root?: ToolCallBlock } | undefined)?.root
    const entry: FoldStep = {
      key,
      part,
      ...kind === 'tool-call' ? { failed: toolFailed(root) } : {},
    }
    const list = members.get(turn)
    if (list === undefined) members.set(turn, [entry])
    else list.push(entry)
  }
  const folds = new Map<number, StandardFold>()
  for (const [turn, steps] of members) {
    const spec = specs.get(turn)
    // 只对**已关闭**且有答案锚点的轮折叠（与座位 `processWindowReady` 同口径：
    // 流式进行中的轮不折叠）。
    if (spec === undefined || spec.answerAnchorSeq === null) continue
    const answerSeq = spec.answerAnchorSeq
    const processSteps = steps.filter((step) => {
      const node = nodeStore.get(step.key)
      const anchor = node?.anchorSeq
      return anchor !== undefined && anchor >= spec.processStartSeq && anchor < answerSeq
    })
    if (processSteps.length === 0) continue
    folds.set(turn, standardFoldOf(processSteps))
  }
  return folds
}
