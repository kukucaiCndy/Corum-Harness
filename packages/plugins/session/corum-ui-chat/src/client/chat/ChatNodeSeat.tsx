import { memo, useCallback, useMemo } from 'react'
import { JsonBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConversationLocationDataStore, ConversationTurnDataMap } from '@corum/corum-ui-conversation/client'
import type { ChatNodeOwnerProps, ChatViewSlotProps } from '../contract/slots.ts'
import type { ChatNode } from '../contract/chat-nodes.ts'
import { TURN_PROCESS_INDEPENDENT_KINDS } from '../contract/turn-process.ts'
import { foldProcessForDensity } from '../density.ts'
import type { StandardFold } from './standard-fold.ts'
import type { DensityTier } from '../../chat-settings.ts'
import { storedTurnProcessEntry } from '../stores.ts'
import { useSearchableHidden } from './searchable-hidden.ts'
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
  nodeKey, useChatNode, useChatNodeProcess, historyIncomplete, tierOfTurn, standardFold,
  selectedCallId, cwd, openFile, inspectCall, forkAt, retryLastTurn, continuationAvailable,
  loadImage, renderMessageImages, fileMentions, useStore, actions, renderSlot, t,
}: ChatNodeSeatProps) {
  const node = useChatNode(nodeKey)
  const routedNode = node as ChatNode | undefined
  const turn = turnOf(routedNode)
  const processPresentation = useChatNodeProcess(nodeKey)
  const processSpec = processPresentation?.spec
  const storedEntry = useStore(state => processSpec === undefined
    ? undefined
    : storedTurnProcessEntry(state, processSpec.turn))
  const processEntry = processSpec !== undefined
    && processSpec.answerStep !== null
    && storedEntry?.answerStep === processSpec.answerStep
    ? storedEntry
    : undefined
  const processOpen = processEntry !== undefined
  const setOpen = useCallback((open: boolean) => {
    if (processSpec !== undefined && processSpec.answerStep !== null) {
      actions.setTurnProcessOpen(processSpec.turn, processSpec.answerStep, open)
    }
  }, [actions, processSpec])
  // 本轮的密度档（`T6gd1` D1=A 之后按轮次取；必须算在闸门之前）。
  const turnTier = tierOfTurn(turn)
  const foldAll = foldProcessForDensity(turnTier)
  const standardForGate = turnTier === 'standard' ? standardFold?.get(turn ?? -1) : undefined

  // fork（corum）2026-12-25：闸门从官方 `transcriptView==='compact'` 换成密度档。
  // 两个档都要进这个闸门：compact 折全部、standard 折一部分（只看 compact 的
  // 判据会让标准档整档失效 —— 实机抓到）。
  const processWindowReady = processSpec !== undefined
    && processPresentation !== undefined
    && (foldAll || standardForGate !== undefined)
    && processSpec.answerAnchorSeq !== null
    && processPresentation.turn === processSpec.turn
    && processPresentation.turnClosed
    && !historyIncomplete
  const processMember = routedNode !== undefined
    && processWindowReady
    && !TURN_PROCESS_INDEPENDENT_KINDS.has(routedNode.kind)
    && routedNode.anchorSeq >= processSpec.processStartSeq
    && routedNode.anchorSeq < processSpec.answerAnchorSeq
  const processAnswer = routedNode !== undefined
    && processWindowReady
    && routedNode.kind === 'assistant-step'
    && routedNode.data.step === processSpec.answerStep
  const ownsDisclosure = routedNode?.kind === 'turn-process' || processAnswer
  // fork（corum）：折叠开关由「信息流密度」档决定（设计源 AI 会话.pen → LnRWd +
  // ndYun；用户 2026-12-25 拍板三档）。按**轮次**取档（`T6gd1` D1=A：切档只影响
  // 后续轮次，历史轮次被钉在旧档）。两个独立判据：
  //   compact  → 整轮过程折成一行（折全部）
  //   standard → 只折「非关键」步骤（读→改→跑的关键步骤留下）
  //   full     → 都不折（全展开）
  // 早先这里是恒 false（2026-08-29「工具调用不再折叠」的产品决定）；P5 把该决定
  // 收进密度档：full 档即旧行为的等价。
  const foldable = foldAll
  // 标准档（默认档）的部分折叠：只隐藏「非关键」成员，关键步骤（读 → 改 → 跑的首尾、
  // 改动、交互、失败）留下（`ndYun` 策略表「完成后 · 标准」）。
  const standard = standardForGate
  const partialFold = standard !== undefined && processWindowReady
  /** 组行是否出现（紧凑 = 折全部；标准 = 折部分且有东西可折）。 */
  const groupRow = foldable || (partialFold && standard.foldedCount > 0)
  /** 本座位是否被标准档折掉。 */
  const partialHidden = partialFold && standard !== undefined
    && processMember && !processOpen && !standard.keep.has(nodeKey)
  const turnProcess = useMemo(() => processSpec === undefined
    ? undefined
    : {
      spec: processSpec,
      foldable: groupRow,
      open: processOpen,
      setOpen,
      ...partialFold && standard !== undefined
        ? { partial: { foldedCount: standard.foldedCount, foldedFailed: standard.foldedFailed, parts: standard.parts } }
        : {},
    }, [
    foldable, groupRow, partialFold, processOpen, processSpec, setOpen, standard,
  ])
  const controllerInactive = routedNode?.kind === 'turn-process'
    && !groupRow
  const compactAnswer = processAnswer
    && foldable
    && processPresentation.compactAnswer
    && !processOpen
  const processHidden = controllerInactive
    || (foldable && processMember && !processOpen)
    || partialHidden

  const revealProcess = useCallback(() => {
    if (processMember) setOpen(true)
  }, [processMember, setOpen])
  const wrapperRef = useSearchableHidden(processHidden, revealProcess)
  const owner = useMemo<ChatNodeOwnerProps | null>(() => node === undefined
    ? null
    : {
      selectedCallId,
      cwd,
      openFile,
      inspectCall,
      forkAt,
      retryLastTurn,
      continuationAvailable,
      loadImage,
      renderMessageImages,
      fileMentions,
      turnProcess,
    }, [
    node, selectedCallId, cwd, openFile, inspectCall, forkAt, retryLastTurn, continuationAvailable,
    loadImage, renderMessageImages, fileMentions, turnProcess,
  ])
  if (routedNode === undefined || owner === null) return null
  const turnData = turnDataOf(routedNode)
  // Runtime dispatch owns the correlation: every Node's discriminant is the
  // keyed-slot entry passed alongside that same Node. TypeScript does not
  // distribute an object containing a union into a union of objects itself.
  const routedOwner = { ...owner, node: routedNode } as RoutedChatNodeOwner
  const rendered = renderSlot('conversation.chat.node', routedOwner, {
    entryKey: routedNode.kind,
    /**
     * 座位上下文（rc3）：`turnData` + **disclosure 复位世代**。
     *
     * 官方注册进本槽的渲染器（ui-tool 的工具行/工具树、ui-chat 的 assistant
     * markdown）读 `useDisclosure`，其复位世代来自这里：本座位被所属 Turn 的
     * 折叠分组隐藏时世代前进（`processHidden` 翻转 = 「被 Turn 收回去」），
     * 开合状态随之回到收起 —— 与官方 `bindDisclosure` 的语义一致。
     * 世代源用 `processHidden` 的布尔投影（0/1）：同一座位连续渲染不变，
     * 只在「展开↔收起」边界换世代，等价于官方「座位被隐藏即复位」。
     */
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
      data-chat-turn={turn}
      data-turn-process-member={processMember || undefined}
      data-turn-process-hidden={processHidden || undefined}
      data-turn-process-answer={compactAnswer || undefined}
    >
      {rendered}
    </div>
  )
})
