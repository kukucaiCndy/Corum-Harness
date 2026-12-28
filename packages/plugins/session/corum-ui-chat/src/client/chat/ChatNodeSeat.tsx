import { memo, useCallback, useMemo } from 'react'
import { JsonBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConversationLocationDataStore, ConversationTurnDataMap } from '@corum/corum-ui-conversation/client'
import type { ChatNodeOwnerProps, ChatViewSlotProps } from '../contract/slots.ts'
import type { ChatNode } from '../contract/chat-nodes.ts'
import type { StandardFold } from './standard-fold.ts'
import type { DensityTier } from '../../chat-settings.ts'
import type { TurnCompactFoldSummary } from './turn-fold-summary.ts'
import { turnProcessActionAnswerStep, type TurnFoldPlan } from './live-fold.ts'
import { useSearchableHidden } from './searchable-hidden.ts'
import { isRenderableStreamNode } from './stream-visibility.ts'
import css from './ChatView.module.css'

interface ChatNodeSeatProps extends ChatNodeOwnerProps {
  readonly nodeKey: string
  readonly useChatNode: ChatViewSlotProps['useChatNode']
  readonly useChatNodeProcess: ChatViewSlotProps['useChatNodeProcess']
  readonly historyIncomplete: boolean
  readonly compactTranscript: boolean
  /**
   * 某一轮**实际**用哪一档渲染（`T6gd1` D1=A：切档时历史轮次被钉在旧档上，
   * 所以这里按轮次问，而不是读全局当前档）。
   */
  readonly tierOfTurn: (turn: number | undefined) => DensityTier
  /**
   * 标准档（默认档）的部分折叠判决：turn → 「保留哪些关键步骤 + 折了多少」。
   * 仅 `density === 'standard'` 时有值（其它档传 undefined）。
   */
  readonly standardFold?: ReadonlyMap<number, StandardFold> | undefined
  /** 紧凑档下按真实可见折叠成员算出的每组统计（用于组行计数与「空折叠组不出现」）。 */
  readonly compactFold?: ReadonlyMap<number, TurnCompactFoldSummary> | undefined
  /**
   * 由 `ChatNodeList.computeTurnFoldPlan` 统一算出的本轮折叠方案（闭轮 + 运行中同一份）。
   * 座位与 `seatVisibilityOf` / `groupToolRuns` 共用同一 `hiddenKeys`，绝不各自再判一次。
   */
  readonly foldPlan?: TurnFoldPlan | undefined
  readonly useStore: ChatViewSlotProps['useStore']
  readonly actions: ChatViewSlotProps['actions']
  readonly renderSlot: ChatViewSlotProps['renderSlot']
  readonly t: ChatViewSlotProps['t']
}

type RoutedChatNodeOwner = {
  [Kind in ChatNode['kind']]: ChatNodeOwnerProps & { readonly node: ChatNode<Kind> }
}[ChatNode['kind']]

function turnDataOf(node: ChatNode | undefined): ConversationLocationDataStore<ConversationTurnDataMap> | undefined {
  const location = node?.location
  return location?.kind === 'turn' || location?.kind === 'step' ? location.turn.data : undefined
}

function turnOf(node: ChatNode | undefined): number | undefined {
  const location = node?.location
  return location?.kind === 'turn' || location?.kind === 'step' ? location.turn.turn : undefined
}

/** Subscribe, apply Turn-process visibility, and dispatch one stable Context key. */
export const ChatNodeSeat = memo(function ChatNodeSeat({
  nodeKey, useChatNode, useChatNodeProcess, foldPlan, actions, renderSlot, t, ...props
}: ChatNodeSeatProps) {
  const { useStore } = props
  const node = useChatNode(nodeKey)
  const routedNode = node as ChatNode | undefined
  const processPresentation = useChatNodeProcess(nodeKey)
  const processSpec = processPresentation?.spec

  const turnClosed = foldPlan?.turnClosed ?? processPresentation?.turnClosed ?? false
  const actionAnswerStep = turnProcessActionAnswerStep(turnClosed, processSpec?.answerStep ?? null)
  const processOpen = foldPlan?.manualOpen ?? false
  const setOpen = useCallback((open: boolean) => {
    if (processSpec !== undefined && actionAnswerStep !== null) {
      actions.setTurnProcessOpen(processSpec.turn, actionAnswerStep, open)
    }
  }, [actionAnswerStep, actions, processSpec])

  const groupRow = foldPlan?.groupRow ?? false
  const processHidden = foldPlan?.hiddenKeys.has(nodeKey) ?? false
  const processMember = foldPlan?.processMemberKeys.has(nodeKey) ?? false
  const processAnswer = foldPlan !== undefined
    && processSpec?.answerStep != null
    && routedNode?.kind === 'assistant-step'
    && routedNode.data.step === foldPlan.answerStep

  const effectiveFold = useMemo(() => foldPlan === undefined || !foldPlan.groupRow
    ? undefined
    : {
      foldedCount: foldPlan.foldedSummary.foldedCount,
      failedCount: foldPlan.foldedSummary.failedCount,
      parts: foldPlan.foldedSummary.parts,
    }, [foldPlan])

  const partial = foldPlan !== undefined && foldPlan.partialFold
    ? {
      foldedCount: foldPlan.foldedSummary.foldedCount,
      foldedFailed: foldPlan.foldedSummary.failedCount,
      parts: foldPlan.foldedSummary.parts,
    }
    : undefined

  const turnProcess = useMemo(() => processSpec === undefined || foldPlan === undefined
    ? undefined
    : {
      spec: processSpec,
      foldable: foldPlan.groupRow,
      open: foldPlan.manualOpen,
      setOpen,
      ...partial !== undefined ? { partial } : {},
      ...effectiveFold !== undefined ? { effectiveFold } : {},
    }, [
    effectiveFold, foldPlan, partial, processSpec, setOpen,
  ])

  const compactAnswer = processAnswer
    && foldPlan !== undefined
    && foldPlan.tier === 'compact'
    && groupRow
    && (processPresentation?.compactAnswer ?? false)
    && !processOpen

  // 折叠隐藏的座位同样让 `revealProcess`（浏览器查找 beforematch）能把组展开。
  const revealProcess = useCallback(() => {
    if (processMember || processHidden) setOpen(true)
  }, [processHidden, processMember, setOpen])
  const wrapperRef = useSearchableHidden(processHidden, revealProcess)
  const owner = useMemo<ChatNodeOwnerProps | null>(() => node === undefined
    ? null
    : {
      selectedCallId: props.selectedCallId,
      cwd: props.cwd,
      openFile: props.openFile,
      inspectCall: props.inspectCall,
      forkAt: props.forkAt,
      retryLastTurn: props.retryLastTurn,
      continuationAvailable: props.continuationAvailable,
      loadImage: props.loadImage,
      renderMessageImages: props.renderMessageImages,
      fileMentions: props.fileMentions,
      turnProcess,
    }, [
    node, props.selectedCallId, props.cwd, props.openFile, props.inspectCall, props.forkAt,
    props.retryLastTurn, props.continuationAvailable, props.loadImage, props.renderMessageImages,
    props.fileMentions, turnProcess,
  ])
  // 主信息流根本不渲染的节点（context / system-prompt / 纯 tool-call 空壳 step）不输出
  // 任何 `.flowItem` 壳 div，彻底杜绝空占位 div 撑出垂直 gap 或干扰「展开后看到几项」统计。
  if (routedNode === undefined || owner === null || !isRenderableStreamNode(routedNode)) return null
  const turnData = turnDataOf(routedNode)
  const routedOwner = { ...owner, node: routedNode } as RoutedChatNodeOwner
  const rendered = renderSlot('conversation.chat.node', routedOwner, {
    entryKey: routedNode.kind,
    hookContext: turnData === undefined ? undefined : {
      turnData,
      disclosureReset: {
        subscribe: () => () => {},
        getSnapshot: () => (processHidden ? 1 : 0),
      },
    },
    fallback: (
      <JsonBlock
        label={t('message.unknownSurface', { type: routedNode.kind })}
        payload={routedNode.data}
        truncatedLabel={total => t('json.truncated', { total })}
      />
    ),
  })
  return (
    <div
      ref={wrapperRef}
      className={css.flowItem}
      data-chat-anchor-key={routedNode.key}
      data-chat-flow-key={routedNode.key}
      data-chat-flow-kind={routedNode.kind}
      data-chat-turn={turnOf(routedNode)}
      data-turn-process-member={processMember || undefined}
      data-turn-process-hidden={processHidden || undefined}
      data-turn-process-answer={compactAnswer || undefined}
    >
      {rendered}
    </div>
  )
})
