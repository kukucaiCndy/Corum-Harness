/**
 * 每轮过程折叠的**统一纯判决**（闭轮 + 运行中「边跑边收」共用一套口径）。
 *
 * 设计源：`AI 会话.pen` → `ndYun`：
 * - 「折叠是最终形态，过程中要边跑边收」
 * - 「步骤一结束就折叠；错误与关键产物永不折叠」
 * - 「刚开始 · 思考实时展开 → 结束后自己收起成一行」
 * - 「正在跑的那一步始终单独成行，已完成的立刻并上一行」
 * - 「失败、超时、被拒绝的步骤保持展开；手动展开 = sticky」
 *
 * 本模块是 `ChatNodeList`（`seatVisibilityOf` / `groupToolRuns` / `headInsertion`）与
 * `ChatNodeSeat`（`.flowItem` 隐藏 / `turnProcess` owner）的**唯一事实源**：座位与
 * 分组器读同一个 `hiddenKeys` / `processOpen` / `foldedSummary`，杜绝两处判据漂移。
 *
 * @module @corum/corum-ui-chat/client/chat/live-fold
 */
import { TURN_PROCESS_INDEPENDENT_KINDS, type TurnProcessSpec } from '../contract/turn-process.ts'
import type { ChatNodeStore } from '../contract/snapshot.ts'
import type { DensityTier } from '../../chat-settings.ts'
import { foldProcessForDensity } from '../density.ts'
import type { StandardFold, FoldPart } from './standard-fold.ts'
import { standardFoldOf } from './standard-fold.ts'
import { foldPartOfNode } from './standard-fold-build.ts'
import {
  FOLD_PART_ORDER, memberPartOf, toolFailed, type TurnCompactFoldSummary,
} from './turn-fold-summary.ts'
import { isRenderableStreamNode } from './stream-visibility.ts'

/** 运行中手动展开在 `turnProcesses` 里的占位 `answerStep`（终态 `answerStep` 恒 >= 1，不会冲突）。 */
export const RUNNING_TURN_PROCESS_ANSWER_STEP = -1

export interface TurnFoldPlan {
  /** 本轮是否被用户手动展开（sticky：保持到手动收起或本轮终态换代）。 */
  readonly manualOpen: boolean
  /** 是否渲染 `turn-process` 折叠组行（手动展开时仍保留组行以便收起；空内容不显示）。 */
  readonly groupRow: boolean
  /** 折叠窗口内的过程成员 key（含答案成员，供 `data-turn-process-member` 标记）。 */
  readonly processMemberKeys: ReadonlySet<string>
  /**
   * **实际隐藏**的座位 key（已扣除 `manualOpen`）。
   * `ChatNodeSeat` 与 `seatVisibilityOf` 直接消费此集合，保证组行数 = 展开可见数。
   */
  readonly hiddenKeys: ReadonlySet<string>
  /** 按 `hiddenKeys` 真实可见成员算出的计数与分项（组行文案唯一数据源）。 */
  readonly foldedSummary: TurnCompactFoldSummary
  /** 紧凑档答案 step（座位保留显示正文、思考内联收起）。 */
  readonly answerStep: number | null
  /** 是否内联隐藏答案 step 的 reasoning（仅闭轮紧凑档生效，与旧行为一致）。 */
  readonly inlineReasoning: boolean
  /** 是否为标准档部分折叠（控制组行「另有 N 个步骤已折叠」文案分支）。 */
  readonly partialFold: boolean
  /** 本轮实际档位。 */
  readonly tier: DensityTier
  readonly turnClosed: boolean
}

const EMPTY_SET: ReadonlySet<string> = new Set<string>()
const EMPTY_SUMMARY: TurnCompactFoldSummary = { foldedCount: 0, failedCount: 0, parts: [] }

function isNeverFoldKind(kind: string): boolean {
  if (TURN_PROCESS_INDEPENDENT_KINDS.has(kind)) return true
  // 审批 / 提问 / 交互类一律不折（宁可多留，不可把等待用户的卡藏进组里）。
  return /approval|permission|question|\bask\b|-ask$|^ask|interaction/i.test(kind)
}

function hasNonEmptyTextBlock(data: unknown): boolean {
  const blocks = (data as { blocks?: readonly { kind?: string; text?: string }[] } | undefined)?.blocks ?? []
  return blocks.some(b => b.kind === 'text' && typeof b.text === 'string' && b.text.trim() !== '')
}

/**
 * 运行中「永不折入」白名单：命中即留在组外可见（不进入可折叠候选，更不进入 hiddenKeys）。
 * 闭轮窗口不使用此规则（闭轮行为 100% 保持原逻辑）。
 */
export function isLiveKeptVisible(key: string, node: { readonly kind: string; readonly data: unknown; readonly anchorSeq: number }): boolean {
  const kind = node.kind
  if (isNeverFoldKind(kind)) return true
  if (kind === 'model-retry') return true
  // 子 Agent / orchestrate 卡是长任务进度面板，运行中保留可见（宁长勿藏）。
  if (kind === 'subagent-call' || kind === 'orchestrate-call') return true
  if (kind === 'tool-call') {
    const root = (node.data as { root?: { kind?: unknown; isError?: unknown } } | undefined)?.root
    // 正在执行中的工具：root 仍是 tool-call（未带 'kind: tool-result'）。
    if (root === null || typeof root !== 'object' || root.kind !== 'tool-result') return true
    // 失败 / 被拒绝 / 超时的工具结果保持展开可见（ndYun：失败步骤永不折叠）。
    if (toolFailed(node.data)) return true
    return false
  }
  if (kind === 'assistant-step') {
    const status = (node.data as { status?: string } | undefined)?.status
    // 正在流式思考 / 正在输出正文的步骤实时可见；正文一旦出现即作为「结论/说明」保留。
    if (status === 'running' || status === 'interrupted') return true
    if (hasNonEmptyTextBlock(node.data)) return true
  }
  void key
  return false
}

function storedOpenForTurn(
  turn: number,
  turnClosed: boolean,
  answerStep: number | null,
  turnProcesses: ReadonlyArray<{ readonly turn: number; readonly answerStep: number }>,
): boolean {
  if (turnClosed) {
    if (answerStep === null) return false
    return turnProcesses.some(entry => entry.turn === turn && entry.answerStep === answerStep)
  }
  // 运行中：使用运行期占位 answerStep（-1）；若终态已产生真实 answerStep，闭轮判据接管。
  const expected = answerStep ?? RUNNING_TURN_PROCESS_ANSWER_STEP
  return turnProcesses.some(entry => entry.turn === turn && entry.answerStep === expected)
}

/** 点击组行 / 内联思考「查看」时写入 store 的 answerStep（与读取判据严格对称）。 */
export function turnProcessActionAnswerStep(turnClosed: boolean, answerStep: number | null): number | null {
  if (turnClosed) return answerStep
  return answerStep ?? RUNNING_TURN_PROCESS_ANSWER_STEP
}

function summarizeHidden(
  hiddenNodeKeys: readonly string[],
  nodeByKey: ReadonlyMap<string, { readonly kind: string; readonly data: unknown }>,
  extraInlineThinking: boolean,
): TurnCompactFoldSummary {
  if (hiddenNodeKeys.length === 0 && !extraInlineThinking) return EMPTY_SUMMARY
  const counts = new Map<FoldPart, number>()
  let failedCount = 0
  for (const key of hiddenNodeKeys) {
    const node = nodeByKey.get(key)
    if (node === undefined) continue
    const part = memberPartOf(node.kind, node.data)
    if (part !== undefined) counts.set(part, (counts.get(part) ?? 0) + 1)
    if (node.kind === 'tool-call' && toolFailed(node.data)) failedCount++
  }
  if (extraInlineThinking) counts.set('thinking', (counts.get('thinking') ?? 0) + 1)
  const foldedCount = hiddenNodeKeys.length + (extraInlineThinking ? 1 : 0)
  return {
    foldedCount,
    failedCount,
    parts: FOLD_PART_ORDER
      .filter(part => part !== 'message' && (counts.get(part) ?? 0) > 0)
      .map(part => ({ part, count: counts.get(part) ?? 0 })),
  }
}

/**
 * 计算所有轮次的过程折叠方案。
 *
 * @param order - 主信息流可见 key（已过滤 `context` / `system-prompt`）。
 * @param nodeStore - 快照节点读取面。
 * @param historyIncomplete - 历史未加载完整（有 `hasMore`）时不折叠。
 * @param tierOfTurn - 按轮次取实际密度档（含 `densityPins`）。
 * @param standardFold - 闭轮标准档判决（`buildStandardFolds`）。
 * @param turnProcesses - 用户手动展开的存储项（`state.turnProcesses`）。
 */
export function computeTurnFoldPlan(
  order: readonly string[],
  nodeStore: ChatNodeStore,
  historyIncomplete: boolean,
  tierOfTurn: (turn: number | undefined) => DensityTier,
  standardFold: ReadonlyMap<number, StandardFold> | undefined,
  turnProcesses: ReadonlyArray<{ readonly turn: number; readonly answerStep: number }>,
): ReadonlyMap<number, TurnFoldPlan> {
  const out = new Map<number, TurnFoldPlan>()
  const tpByTurn = new Map<number, { key: string; closed: boolean; spec: TurnProcessSpec }>()
  const nodesByTurn = new Map<number, { key: string; node: NonNullable<ReturnType<ChatNodeStore['get']>> }[]>()

  for (const key of order) {
    const node = nodeStore.get(key)
    if (node === undefined) continue
    const location = node.location
    if (location.kind !== 'turn' && location.kind !== 'step') continue
    const turn = location.turn.turn
    if (node.kind === 'turn-process') {
      tpByTurn.set(turn, {
        key,
        closed: location.turn.status === 'closed',
        spec: node.data as unknown as TurnProcessSpec,
      })
    }
    const list = nodesByTurn.get(turn)
    const item = { key, node }
    if (list === undefined) nodesByTurn.set(turn, [item])
    else list.push(item)
  }

  for (const [turn, tp] of tpByTurn) {
    const { closed, spec, key: tpKey } = tp
    const tier = tierOfTurn(turn)
    const manualOpen = storedOpenForTurn(turn, closed, spec.answerStep, turnProcesses)
    const base = {
      manualOpen,
      turnClosed: closed,
      tier,
      answerStep: spec.answerStep,
    }
    if (historyIncomplete) {
      out.set(turn, {
        ...base, groupRow: false, processMemberKeys: EMPTY_SET, hiddenKeys: EMPTY_SET,
        foldedSummary: EMPTY_SUMMARY, inlineReasoning: false, partialFold: false,
      })
      continue
    }

    if (closed) {
      // ── 闭轮：与原 ChatNodeSeat / seatVisibilityOf / buildCompactFoldSummaries 完全同口径 ──
      const foldAll = foldProcessForDensity(tier)
      const std = tier === 'standard' ? standardFold?.get(turn) : undefined
      const presentation = nodeStore.process(tpKey)
      const windowReady = spec.answerAnchorSeq !== null
        && (presentation === undefined || presentation.turn === turn)
      const processMemberKeys = new Set<string>()
      const hiddenKeys = new Set<string>()
      if (windowReady && spec.answerAnchorSeq !== null) {
        const answerSeq = spec.answerAnchorSeq
        for (const { key, node } of nodesByTurn.get(turn) ?? []) {
          if (!TURN_PROCESS_INDEPENDENT_KINDS.has(node.kind)
            && node.anchorSeq >= spec.processStartSeq
            && node.anchorSeq < answerSeq) {
            processMemberKeys.add(key)
            if (!isRenderableStreamNode(node)) continue
            if (foldAll) hiddenKeys.add(key)
            else if (std !== undefined && !std.keep.has(key)) hiddenKeys.add(key)
          }
        }
      }
      const partialFold = std !== undefined
      const foldedSummary = partialFold && std !== undefined
        ? { foldedCount: std.foldedCount, failedCount: std.foldedFailed, parts: std.parts }
        : summarizeHidden([...hiddenKeys], new Map((nodesByTurn.get(turn) ?? []).map(({ key, node }) => [key, node])), spec.inlineReasoning)
      // 组行判据沿用旧版（紧凑档看真实可见折叠成员数 > 0；标准档看 standard.foldedCount > 0）；
      // 手动展开时组行保留显示（open=true，动作变「收起」），否则出现「组行消失无法收起」。
      const groupRow = (foldAll && foldedSummary.foldedCount > 0)
        || (std !== undefined && std.foldedCount > 0)
      out.set(turn, {
        ...base,
        manualOpen: manualOpen && groupRow,
        groupRow,
        processMemberKeys,
        hiddenKeys: manualOpen ? EMPTY_SET : hiddenKeys,
        foldedSummary,
        inlineReasoning: spec.inlineReasoning,
        partialFold,
      })
      continue
    }

    // ── 运行中：边跑边收（Codex 同款） ──
    if (!foldProcessForDensity(tier) && tier !== 'standard') {
      // full 档：不折整轮过程。
      out.set(turn, {
        ...base, groupRow: false, processMemberKeys: EMPTY_SET, hiddenKeys: EMPTY_SET,
        foldedSummary: EMPTY_SUMMARY, inlineReasoning: false, partialFold: false,
      })
      continue
    }
    const candidates: { key: string; node: NonNullable<ReturnType<ChatNodeStore['get']>> }[] = []
    const processMemberKeys = new Set<string>()
    for (const item of nodesByTurn.get(turn) ?? []) {
      const { key, node } = item
      if (node.anchorSeq < spec.processStartSeq) continue
      if (!isRenderableStreamNode(node)) continue
      if (isLiveKeptVisible(key, node)) continue
      processMemberKeys.add(key)
      candidates.push(item)
    }

    let selected = candidates
    if (tier === 'standard') {
      // 标准档：keep 规则（读首尾 / 跑最后一条 / 编辑与失败全留）按**整轮已见步骤序列**判
      //（把正在跑的工具 B 算进序列 ⇒ 已完成的工具 A 不是「最后一条 run」会被收掉，
      // 而工具 B 自己在 isLiveKeptVisible 里保留在组外单独成行）。
      const allSteps = (nodesByTurn.get(turn) ?? [])
        .filter(({ node }) => node.anchorSeq >= spec.processStartSeq && isRenderableStreamNode(node))
        .map(({ key, node }) => {
          const part = foldPartOfNode(node.kind, node.data)
          const failed = node.kind === 'tool-call' && toolFailed(node.data)
          return { key, part: part ?? 'tool' as FoldPart, ...(failed ? { failed: true } : {}) }
        })
      const stdLive = standardFoldOf(allSteps)
      selected = candidates.filter(({ key }) => !stdLive.keep.has(key))
    }
    // 白名单工具（如 ask_user_question 等名字带 question 的工具）也绝不折。
    selected = selected.filter(({ node }) => {
      if (node.kind !== 'tool-call') return true
      const root = (node.data as { root?: { name?: string; call?: { name?: string } } }).root
      const name = root?.name ?? root?.call?.name ?? ''
      return !/question|approval/i.test(name)
    })

    const hiddenKeys = manualOpen ? EMPTY_SET : new Set(selected.map(item => item.key))
    const foldedSummary = summarizeHidden(
      selected.map(item => item.key),
      new Map(selected.map(({ key, node }) => [key, node])),
      false,
    )
    // 若 compact 档有至少 1 个可折成员，或 standard 档有非空折入，显示组行。
    const groupRow = selected.length > 0
    out.set(turn, {
      ...base,
      groupRow,
      processMemberKeys,
      hiddenKeys,
      foldedSummary,
      inlineReasoning: false,
      partialFold: tier === 'standard',
    })
  }

  // `turn-process` 节点不在 order 里的轮次不进 tpByTurn ⇒ 无组行也不隐藏（与闭轮契约一致）。
  return out
}
