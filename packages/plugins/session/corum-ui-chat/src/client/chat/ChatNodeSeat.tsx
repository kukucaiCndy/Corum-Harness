import { memo, useCallback, useMemo } from 'react'
import { JsonBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ConversationLocationDataStore, ConversationTurnDataMap } from '@corum/corum-ui-conversation/client'
import type { ChatNodeOwnerProps, ChatViewSlotProps } from '../contract/slots.ts'
import type { ChatNode } from '../contract/chat-nodes.ts'
import { TURN_PROCESS_INDEPENDENT_KINDS } from '../contract/turn-process.ts'
import { storedTurnProcessEntry } from '../stores.ts'
import { useSearchableHidden } from './searchable-hidden.ts'
import css from './ChatView.module.css'

interface ChatNodeSeatProps extends ChatNodeOwnerProps {
  readonly nodeKey: string
  readonly useChatNode: ChatViewSlotProps['useChatNode']
  readonly useChatNodeProcess: ChatViewSlotProps['useChatNodeProcess']
  readonly historyIncomplete: boolean
  readonly compactTranscript: boolean
  /** 密度档是否把本轮过程折成一行（`foldProcessForDensity(density)`）。 */
  readonly foldProcess: boolean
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
  nodeKey, useChatNode, useChatNodeProcess, historyIncomplete, foldProcess,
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
  // fork（corum）2026-12-25：闸门从官方 `transcriptView==='compact'` 换成密度档
  // 的 `foldProcess`（决策 7：密度是独立字段，由它决定「过程折不折」）。
  // 换成这个判据之前只改了 `foldable`，而 `processWindowReady` 仍看旧的
  // `compactTranscript` ⇒ 组行画出来了、成员步骤却没被隐藏（实机抓到）。
  const processWindowReady = processSpec !== undefined
    && processPresentation !== undefined
    && foldProcess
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
  // ndYun；用户 2026-12-25 拍板三档）。`foldProcess` 由 ChatView 按当前档算：
  //   compact  → true  （整轮过程折成一行组行）
  //   standard → false （本轮暂不折 —— 「保留关键步骤」的部分折叠是 P5.2 第二步）
  //   full     → false （全展开）
  // 早先这里是恒 false（2026-08-29「工具调用不再折叠」的产品决定）；P5 把该决定
  // 收进密度档：full 档即旧行为的等价。
  const foldable = foldProcess
  const turnProcess = useMemo(() => processSpec === undefined
    ? undefined
    : {
      spec: processSpec,
      foldable,
      open: processOpen,
      setOpen,
    }, [
    foldable, processOpen, processSpec, setOpen,
  ])
  const controllerInactive = routedNode?.kind === 'turn-process'
    && !foldable
  const compactAnswer = processAnswer
    && foldable
    && processPresentation.compactAnswer
    && !processOpen
  const processHidden = controllerInactive || (foldable && processMember && !processOpen)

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
