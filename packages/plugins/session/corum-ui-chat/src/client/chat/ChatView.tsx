// An enclosing `[data-conversation-scroll]` owns scrolling when present;
// otherwise this view owns it. Each row subscribes to one stable node key.

import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type MouseEvent as ReactMouseEvent } from 'react'
import type {
  ConversationTimelineSnapshot, RenderMessageImages,
} from '@corum/corum-ui-conversation/client'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'

/** Inbox projection shape (matches @deepseek-ai/dsh-agent InboxState). */
interface InboxState {
  readonly 'next-turn': readonly { readonly id: MessageId; readonly content: readonly { readonly type: string; readonly text?: string }[]; readonly source?: { readonly kind?: unknown; readonly rpcId?: unknown } }[]
  readonly 'next-step': readonly { readonly id: MessageId; readonly content: readonly { readonly type: string; readonly text?: string }[]; readonly source?: { readonly kind?: unknown; readonly rpcId?: unknown } }[]
}
import { Button, IconChevronDownOutlineMedium, MarkdownDelegateProvider, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { Layers } from 'lucide-react'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import type { ChatSnapshot, ChatNodeStore } from '../contract/snapshot.ts'
import { chatRuntimeRef, type RevealSubagentCardResult } from '../chat-runtime.ts'
import { AgentNameContext } from './agent-name-context.ts'
import { PendingSteeringBubble, PendingSubmissionBubble } from './MessageItem.tsx'
import { ChatNodeSeat } from './ChatNodeSeat.tsx'
import { TurnNavigator } from './TurnNavigator.tsx'
import { mergeTurnRailItems, type TurnRailItem } from './turn-rail-items.ts'
import { formatRunDuration } from './message-chrome.ts'
import css from './ChatView.module.css'
import { anchorHrefForExternalOpen } from '../open-external.ts'
import { imageSlotOf } from './image-slot.ts'
import type { DensityTier } from '../../chat-settings.ts'
import { effectiveTierOf } from '../density.ts'
import { buildStandardFolds, foldPartOfNode, type StandardFold } from './standard-fold-build.ts'
import { groupToolRuns, type ToolRunSegment } from './tool-run-groups.ts'
import { mergeReadToolRuns, type ToolMergeEntry, type ToolMergeGroup } from './tool-run-merge.ts'
import { ToolRunMergeRow } from './ToolRunMergeRow.tsx'
import { toolFailed } from './turn-fold-summary.ts'
import { basenameOf } from '@corum/corum-ui-base/client'
import { filePathFromArgs } from '../toolviews/file-tool-card.ts'
import {
  filterChatStreamOrder, formatMessageTime, hasRenderableAssistantBlocks, isRenderableStreamNode,
} from './stream-visibility.ts'
import { AgentHeader } from './AssistantMarkdown.tsx'
import { computeTurnFoldPlan, type TurnFoldPlan } from './live-fold.ts'
import { isSubagentDelegationTool } from '../contract/turn-process.ts'
import { foldProcessForDensity } from '../density.ts'

const FOLLOW_THRESHOLD = 24
/** 定位子卡时最多向前翻几页（超出就如实报 not-loaded，由调用方退化处理）。 */
const REVEAL_MAX_PAGES = 8
/** 高亮态持续时长（ms）：与 notification-bridge 同口径，到点撤销 data-reveal。 */
const REVEAL_HIGHLIGHT_MS = 1600
const SCROLL_SAMPLE_INTERVAL_MS = 500

/** Active column host when present; otherwise the view-local scroller. */
function scrollerOf(from: HTMLElement): HTMLElement {
  return (from.closest('[data-conversation-scroll]')) ?? from
}

interface PagingAnchor {
  /** Stable node/call identity, independent of boundary-spanning group keys. */
  key: string
  /** Row top relative to the scrollport after the latest user scroll. */
  top: number
}

/** Find an already-rendered row without interpolating a selector. */
function anchorElement(list: HTMLElement, key: string): HTMLElement | null {
  for (const row of list.querySelectorAll<HTMLElement>('[data-chat-anchor-key]:not([hidden])')) {
    if (row.dataset.chatAnchorKey === key) return row
  }
  return null
}

/**
 * Turn owning the row at a scrollport line. Scroll frames are hot, so this
 * hit-tests the line first and falls back to one row scan when layout cannot
 * answer (jsdom, pre-paint); neither path queries per navigation item.
 * @param list - the ChatView list element.
 * @param line - viewport y of the reading line.
 * @returns the Turn number, or null when no loaded row covers the line.
 */
function turnAtLine(list: HTMLElement, line: number): number | null {
  const content = list.getBoundingClientRect()
  if (typeof document.elementsFromPoint === 'function' && content.width > 0) {
    for (const element of document.elementsFromPoint(content.left + content.width / 2, line)) {
      const row = element instanceof HTMLElement ? element.closest<HTMLElement>('[data-chat-turn]') : null
      const turn = Number(row?.dataset.chatTurn)
      if (row !== null && list.contains(row) && Number.isSafeInteger(turn)) return turn
    }
  }
  let found: number | null = null
  for (const row of list.querySelectorAll<HTMLElement>('[data-chat-turn]')) {
    if (row.getBoundingClientRect().top > line) break
    const turn = Number(row.dataset.chatTurn)
    if (Number.isSafeInteger(turn)) found = turn
  }
  return found
}

/** Row position in scrollport coordinates (viewport-independent). */
function flowTop(row: HTMLElement, scrollport: HTMLElement): number {
  return row.getBoundingClientRect().top - scrollport.getBoundingClientRect().top
}

/** Select a visible stable node/call identity, falling back only when layout
 * has not exposed a visible box yet. */
function pagingAnchor(list: HTMLElement, scrollport: HTMLElement): HTMLElement | null {
  const viewport = scrollport.getBoundingClientRect()
  const composer = scrollport.querySelector<HTMLElement>('[data-composer-seat]')
  const visibleBottom = composer?.getBoundingClientRect().top ?? viewport.bottom
  // The leading edge preserves nested call identity when it hits a row.
  // Chrome/gap misses use logarithmic layout reads over the ordered flex rows.
  if (typeof document.elementsFromPoint === 'function' && visibleBottom > viewport.top) {
    const content = list.getBoundingClientRect()
    const left = Math.max(viewport.left, content.left)
    const right = Math.min(viewport.right, content.right)
    const x = left + Math.max(0, right - left) / 2
    for (const element of document.elementsFromPoint(x, viewport.top + 1)) {
      const row = element instanceof HTMLElement
        ? element.closest<HTMLElement>('[data-chat-anchor-key]')
        : null
      if (row !== null && list.contains(row)) return row
    }
  }
  const rows = list.querySelectorAll<HTMLElement>(
    '[data-chat-flow] [data-chat-flow-key]:not(:empty):not([hidden])',
  )
  let low = 0
  let high = rows.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (rows.item(middle).getBoundingClientRect().bottom > viewport.top) high = middle
    else low = middle + 1
  }
  const row = rows[low]
  return row !== undefined && row.getBoundingClientRect().top < visibleBottom ? row : rows[0] ?? null
}

type ChatScrollPosition = NonNullable<ReturnType<ChatViewSlotProps['chatScroll']['read']>>

/** Capture a reflow-resistant reader position from the current rendered window. */
function scrollPosition(list: HTMLElement, scrollport: HTMLElement): ChatScrollPosition | null {
  const row = pagingAnchor(list, scrollport)
  const anchorKey = row?.dataset.chatAnchorKey
  if (row === null || anchorKey === undefined) return null
  return {
    anchorKey,
    anchorTop: flowTop(row, scrollport),
    scrollTop: scrollport.scrollTop,
  }
}

/** Host/OS refusal text for the file-open dialog; empty throws keep a locale fallback. */
function openFailureMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error)
  return message === '' ? fallback : message
}

/** ProducedFiles opens the session workspace as `.`. */
function isFolderOpenPath(path: string): boolean {
  return path === '.'
}

/**
 * Prompt-RPC identities already rendered by durable material: user/steering
 * node sources plus queue occurrences. A submission echo whose identity
 * appears here is hidden in the same render, so the echo→durable swap is
 * atomic — no duplicate, no gap — regardless of when the echo leaves the
 * session snapshot.
 */
function observedRpcIds(
  order: readonly string[],
  nodes: ChatSnapshot['nodes'],
  inboxNextTurn: readonly { readonly source?: { readonly kind?: unknown; readonly rpcId?: unknown } }[],
): ReadonlySet<string> {
  const observed = new Set<string>()
  for (const key of order) {
    const node = nodes.get(key)
    if (node === undefined || (node.kind !== 'user' && node.kind !== 'steering')) continue
    const source = (node.data as { readonly source?: unknown }).source as
      | { readonly kind?: unknown; readonly rpcId?: unknown }
      | undefined
    if (source?.kind === 'user' && typeof source.rpcId === 'string') observed.add(source.rpcId)
  }
  for (const item of inboxNextTurn) {
    const source = item.source as { readonly rpcId?: unknown } | undefined
    if (typeof source?.rpcId === 'string') observed.add(source.rpcId)
  }
  return observed
}

function runningTurnStartTime(timeline: ConversationTimelineSnapshot): number | null {
  let latest: number | null = null
  for (const turn of timeline.turns.values()) {
    if (turn.status === 'open') latest = turn.start?.time ?? null
  }
  return latest
}

/** Turn-level model activity label retained across first-token, tool, and streaming phases. */
function TurnStatus({ startTime, t }: {
  /** The running turn's logged `turn/start` time; null falls back to mount
   *  time when that boundary is outside the window. */
  startTime: number | null
  /** The owning view's locale seat. */
  t: ChatViewSlotProps['t']
}) {
  const [mountedAt] = useState(() => Date.now())
  // Anchored to turn/start so a mid-turn reload keeps the real
  // elapsed time and the final footer's Ran-for label matches this clock.
  const anchor = startTime ?? mountedAt
  const [elapsedMs, setElapsedMs] = useState(() => Math.max(0, Date.now() - anchor))
  useEffect(() => {
    const tick = (): void => {
      setElapsedMs(Math.max(0, Date.now() - anchor))
    }
    tick()
    const id = setInterval(tick, 1000)
    return () => { clearInterval(id) }
  }, [anchor])
  // Short turns keep the plain label; the clock only appears once the turn
  // has clearly been running for a while.
  const showClock = elapsedMs >= 15_000
  return (
    <div className={css.turnStatus} role="status" aria-live="polite">
      {t('chat.deepDiving')}
      {showClock && (
        <span className={css.turnStatusClock} aria-hidden>
          {formatRunDuration(elapsedMs, t)}
        </span>
      )}
    </div>
  )
}

type ChatNodeListProps = Omit<ComponentProps<typeof ChatNodeSeat>, 'nodeKey' | 'commitMembers' | 'foldPlan'> & {
  readonly order: readonly string[]
  readonly nodeStore: ChatNodeStore
  /** 节点内容/状态版本信号（每次 Chat 快照发布换新引用），驱动折叠方案在运行中实时重算。 */
  readonly snapshot: ChatSnapshot
}

/**
 * 顶层工具行分组判定（与 `ChatNodeSeat` 的 processHidden 同源：直接读 `TurnFoldPlan.hiddenKeys`）。
 */
interface SeatVisibility {
  /** 该座位是否被 Turn 过程折叠隐藏（`hidden="until-found"`，computed display:none）。 */
  readonly processHidden: boolean
  /** 该节点是否真实渲染 `.flowItem`（与 `ChatNodeSeat` 返回 null 的判据一致）。 */
  readonly renderable: boolean
  /** 是否为可进入顶层工具组的工具节点。 */
  readonly groupableTool: boolean
}

function seatVisibilityOf(
  nodeKey: string,
  nodeStore: ChatNodeStore,
  plan: TurnFoldPlan | undefined,
): SeatVisibility {
  const node = nodeStore.get(nodeKey)
  if (node === undefined || !isRenderableStreamNode(node)) {
    return { processHidden: false, renderable: false, groupableTool: false }
  }
  const processHidden = plan?.hiddenKeys.has(nodeKey) ?? false
  let groupableTool = node.kind === 'tool-call'
  if (groupableTool) {
    const data = node.data as { root?: { name?: unknown; call?: { name?: unknown } } } | undefined
    const toolName = typeof data?.root?.call?.name === 'string'
      ? data.root.call.name
      : typeof data?.root?.name === 'string' ? data.root.name : ''
    if (isSubagentDelegationTool(toolName)) groupableTool = false
  }
  return { processHidden, renderable: true, groupableTool: groupableTool && !processHidden }
}

/** 一轮的 Agent 头信息（消息时间、插入位置 key、排在座位前还是控制节点前）。 */
interface AgentTurnHead {
  readonly turn: number
  readonly timeText: string
  /** 插在该 key **之前**。 */
  readonly beforeKey: string
  /** `turn-process` = 插在该轮组行之前（最稳落点）；`seat` = 插在该轮第一个可见回复座位之前。 */
  readonly anchor: 'turn-process' | 'seat'
}

function computeAgentTurnHeads(
  order: readonly string[],
  nodeStore: ChatNodeStore,
): Map<string, AgentTurnHead> {
  interface TurnInfo {
    turn: number
    firstAssistantTime?: number
    answerTime?: number
    processKey?: string
    firstRenderableStepKey?: string
  }
  const turns = new Map<number, TurnInfo>()
  for (const key of order) {
    const node = nodeStore.get(key)
    if (node === undefined || !isRenderableStreamNode(node)) continue
    const location = node.location
    const turn = location.kind === 'turn' || location.kind === 'step' ? location.turn.turn : undefined
    if (turn === undefined) continue
    let info = turns.get(turn)
    if (info === undefined) {
      info = { turn }
      turns.set(turn, info)
    }
    if (node.kind === 'turn-process') {
      if (info.processKey === undefined) info.processKey = key
    } else if (node.kind === 'assistant-step') {
      const data = (node as import('../contract/chat-nodes.ts').ChatNode<'assistant-step'>).data
      info.firstAssistantTime ??= data.time
      const visible = hasRenderableAssistantBlocks(
        data.blocks,
        data.status === 'running',
        data.status === 'interrupted',
      )
      if (visible) {
        info.firstRenderableStepKey ??= key
      }
      if (data.step !== undefined && (data.blocks.some(b => b.kind === 'text' && b.text.trim() !== '') || data.status === 'interrupted')) {
        info.answerTime ??= data.time
      }
    }
  }
  const out = new Map<string, AgentTurnHead>()
  for (const info of turns.values()) {
    // 若该轮还没有任何 assistant 活动（既无思考也无可见回复），不挂空 Agent 头。
    if (info.firstAssistantTime === undefined) continue
    const time = info.answerTime ?? info.firstAssistantTime
    const timeText = formatMessageTime(time)
    const head: Omit<AgentTurnHead, 'beforeKey'> = { turn: info.turn, timeText, anchor: 'seat' }
    // 优先插在该轮 `turn-process` 组行节点之前（在折叠之上、DOM 顺序在 `[data-turn-process]` 前）。
    // 若该轮组行节点因「无可见折叠内容」不渲染，则改插在第一个可见 assistant-step 之前。
    // 判断组行是否会出现：标准档/紧凑档都依赖闭窗，这里用更稳的判定 —— 只要组行座位会挂载
    // 可见按钮即可；为做到「100% 不出现孤悬在后的 Agent 头」，插入逻辑放到渲染阶段判断。
    if (info.processKey !== undefined) {
      out.set(info.processKey, { ...head, beforeKey: info.processKey, anchor: 'turn-process' })
    } else if (info.firstRenderableStepKey !== undefined) {
      out.set(info.firstRenderableStepKey, { ...head, beforeKey: info.firstRenderableStepKey, anchor: 'seat' })
    }
  }
  return out
}

const ChatNodeList = memo(function ChatNodeList({
  order, nodeStore, snapshot, historyIncomplete, tierOfTurn, standardFold, useStore, cwd, t, ...seatProps
}: ChatNodeListProps) {
  const turnProcesses = useStore(s => s.turnProcesses)
  // 闭轮标准档判决：`snapshot` 入依赖确保运行中每步状态变化（tool-call → tool-result）都会刷新。
  const effectiveStandardFold = useMemo(
    () => buildStandardFolds(order, nodeStore),
    [order, nodeStore, snapshot],
  )
  const foldPlans = useMemo(
    () => computeTurnFoldPlan(order, nodeStore, historyIncomplete, tierOfTurn, effectiveStandardFold, turnProcesses),
    [order, nodeStore, snapshot, historyIncomplete, tierOfTurn, effectiveStandardFold, turnProcesses],
  )
  const visibility = useMemo<ReadonlyMap<string, SeatVisibility>>(() => {
    const map = new Map<string, SeatVisibility>()
    for (const key of order) {
      const node = nodeStore.get(key)
      const loc = node?.location
      const turn = loc !== undefined && (loc.kind === 'turn' || loc.kind === 'step') ? loc.turn.turn : undefined
      map.set(key, seatVisibilityOf(key, nodeStore, turn === undefined ? undefined : foldPlans.get(turn)))
    }
    return map
  }, [order, nodeStore, foldPlans])

  const segments = useMemo<readonly ToolRunSegment[]>(() => {
    return groupToolRuns(
      order,
      key => visibility.get(key)?.groupableTool ?? false,
      // 已被折叠隐藏（display:none）或根本不渲染的非工具座位对 flex 布局完全透明，不打断连续工具段。
      key => visibility.get(key)?.processHidden || visibility.get(key)?.renderable === false,
    )
  }, [order, visibility])

  const agentHeads = useMemo(
    () => computeAgentTurnHeads(order, nodeStore),
    [order, nodeStore, snapshot],
  )
  // 若某轮组行座位最终不显示按钮，把该轮 Agent 头挪到第一个可见座位前（绝不挂在折叠组下面）。
  const headInsertion = useMemo(() => {
    const map = new Map<string, { timeText: string; turn: number }>()
    for (const [anchorKey, head] of agentHeads) {
      if (head.anchor === 'turn-process') {
        const vis = visibility.get(anchorKey)
        const plan = foldPlans.get(head.turn)
        if (plan !== undefined && plan.groupRow && vis !== undefined) {
          map.set(anchorKey, { timeText: head.timeText, turn: head.turn })
          continue
        }
        // 组行不会显示 → 插到该轮第一个可见 assistant-step 之前。
        for (const key of order) {
          const n = nodeStore.get(key)
          if (n === undefined || n.kind !== 'assistant-step') continue
          const loc = n.location
          const t = loc.kind === 'turn' || loc.kind === 'step' ? loc.turn.turn : undefined
          if (t !== head.turn || !visibility.get(key)?.renderable) continue
          map.set(key, { timeText: head.timeText, turn: head.turn })
          break
        }
      } else {
        map.set(anchorKey, { timeText: head.timeText, turn: head.turn })
      }
    }
    return map
  }, [agentHeads, foldPlans, nodeStore, order, visibility])

  const renderSeat = (nodeKey: string) => {
    const head = headInsertion.get(nodeKey)
    const node = nodeStore.get(nodeKey)
    const loc = node?.location
    const turn = loc !== undefined && (loc.kind === 'turn' || loc.kind === 'step') ? loc.turn.turn : undefined
    return (
      <Fragment key={nodeKey}>
        {head !== undefined && (
          <div className={css.flowItem} data-chat-turn={head.turn} data-agent-turn-head-item={head.turn}>
            <AgentHeader time={head.timeText} />
          </div>
        )}
        <ChatNodeSeat
          nodeKey={nodeKey}
          historyIncomplete={historyIncomplete}
          tierOfTurn={tierOfTurn}
          standardFold={effectiveStandardFold}
          foldPlan={turn === undefined ? undefined : foldPlans.get(turn)}
          useStore={useStore}
          t={t}
          {...seatProps}
        />
      </Fragment>
    )
  }

  return segments.map((segment) => {
    if (segment.type !== 'run') {
      return segment.keys.map(renderSeat)
    }
    const toolCount = segment.keys.filter(key => visibility.get(key)?.groupableTool).length
    // T3 `KbNB5`：段内连续、都成功的可见 read ≥ 2 合成一行，放在被合并成员的原位置；
    // 透明节点仍按原位渲染（自身 `hidden="until-found"` 不占高度，并保住 find-in-page 揭示）。
    const isTransparentInSegment = (key: string): boolean => {
      const vis = visibility.get(key)
      return vis?.processHidden === true || vis?.renderable === false
    }
    const entryOf = (key: string): ToolMergeEntry | undefined => {
      const node = nodeStore.get(key)
      if (node === undefined || node.kind !== 'tool-call') return undefined
      const root = (node.data as { root?: { name?: unknown; argsRaw?: unknown; call?: { name?: unknown; argsRaw?: string } } } | undefined)?.root
      const argsRaw = root === undefined || root === null
        ? ''
        : 'kind' in root && root.kind === 'tool-result'
          ? (root.call?.argsRaw ?? '')
          : (typeof root.argsRaw === 'string' ? root.argsRaw : '')
      const filePath = filePathFromArgs(argsRaw)
      return {
        key,
        part: foldPartOfNode('tool-call', node.data),
        isTool: true,
        failed: toolFailed(node.data),
        // 副文案用纯 basename（对齐设计稿 O1XavJ 的 `INDEX.md · Header.tsx · AGENTS.md`），
        // 不用 cwd 相对化 —— cwd 常是会话子目录，外部文件会原样留下完整绝对路径挤爆 ellipsis。
        fileName: filePath === undefined ? undefined : basenameOf(filePath),
      }
    }
    const merges = mergeReadToolRuns(segment.keys, entryOf, isTransparentInSegment)
    const mergeAtAnchor = new Map<number, ToolMergeGroup>()
    const mergedMemberKeys = new Set<string>()
    for (const group of merges) {
      mergeAtAnchor.set(group.anchorIndex, group)
      for (const key of group.memberKeys) mergedMemberKeys.add(key)
    }
    const children = []
    for (let i = 0; i < segment.keys.length; i++) {
      const merge = mergeAtAnchor.get(i)
      if (merge !== undefined) {
        children.push(
          <ToolRunMergeRow
            key={merge.key}
            count={merge.count}
            fileNames={merge.fileNames}
            anchorKey={merge.memberKeys[0] ?? merge.key}
            t={t}
          />,
        )
        continue
      }
      const key = segment.keys[i]
      if (key === undefined || mergedMemberKeys.has(key)) continue
      children.push(renderSeat(key))
    }
    return (
      <div key={segment.key} className={css.toolRun} data-tool-run={toolCount}>
        {children}
      </div>
    )
  })
})


/**
 * The chat view slot entry: pure component over the composed props; each
 * ordered business Node crosses the keyed renderer seat.
 */
export function ChatView({
  useSession, useChat, useChatNode, useChatNodeProcess, useSessions, useStore, actions, renderSlot,
  sessionId, openFile, openExternalLink, loadOlder, loadThrough, loadImage, openView, chatScroll, forkAt, revertSteering, fileMentions,
  retryLastTurn, continuationAvailable,
  useTranscriptView, useDensity, useProjection, t, getAgentName,
}: ChatViewSlotProps) {
  // 对话区 Agent 头昵称（2026-08-31 用户定调：显示 nickname 而非通用「Corum
  // Agent」）：ChatView 查一次放进 context，AssistantMarkdown 的 AgentHeader 消费。
  const [agentName, setAgentName] = useState<string | undefined>(undefined)
  useEffect(() => {
    let alive = true
    getAgentName().then((name) => { if (alive) setAgentName(name) }).catch(() => { /* 查询失败回退通用文案 */ })
    return () => { alive = false }
  }, [getAgentName])
  // 订阅整份 Chat 快照：ChatSnapshotBuilder 每次发布都会返回新引用（即使 `order` 与 `nodes` store
  // 引用不变、只有某个工具从 tool-call 变 tool-result）。用它驱动运行中折叠实时重算，
  // 否则 `useChat(s => s.nodes)` 引用恒定会让「边跑边收」只在组行数变化时才刷新。
  const chatSnapshot = useChat(s => s)
  const snapshotOrder = chatSnapshot.order
  const nodeStore = chatSnapshot.nodes
  // 主信息流视图层过滤：context / system-prompt 只从可见列表去掉，不动 snapshot.nodes / order。
  const order = useMemo(
    () => filterChatStreamOrder(snapshotOrder, key => nodeStore.get(key)),
    [snapshotOrder, nodeStore],
  )
  // The rail's items are accumulated in the Chat snapshot, so this selector is
  // both the data and its change signal: the array identity moves only when a
  // Turn enters, leaves, or changes its preview.
  const turnNavigationItems = useChat(s => s.navigation.items())
  // Host-computed whole-log outline; the merge is view-layer only (the
  // conversation snapshot never carries projection values).
  const turnOutline = useProjection('turnOutline')
  const railItems = useMemo(
    () => mergeTurnRailItems(turnNavigationItems, turnOutline),
    [turnNavigationItems, turnOutline],
  )
  const timeline = useChat(s => s.timeline)
  const inbox = useProjection('inbox') as InboxState | undefined
  const inboxNextTurn = inbox?.['next-turn'] ?? []
  // Workspace root off the session list row: path summaries display relative to it.
  const cwd = useSessions(s => s.byId[sessionId]?.cwd)
  const running = useSession(s => s.running)
  const openState = useSession(s => s.openState)
  const openError = useSession(s => s.openError)
  const hasMore = useSession(s => s.hasMore)
  const loadingOlder = useSession(s => s.loadingOlder)
  const selectedCallId = useStore(s => s.selection?.callId)
  const compactTranscript = useTranscriptView(mode => mode === 'compact')
  // 信息流密度三档（设计源 AI 会话.pen → LnRWd；决策 7 独立字段）：
  // compact 档把整轮过程折成一行组行，standard / full 档保持展开。
  const density = useDensity(tier => tier)

  /**
   * 切换密度**只影响后续轮次**（设计源 `AI 会话.pen` → `T6gd1` 决定 D1=A
   * 「只影响后续轮次 —— 不动历史，不跳位」；交互规则「切密度默认只影响后续轮次，
   * 历史不重排；要重排已完成的 N 轮，走『应用到全部 N 轮』二次确认」）。
   *
   * 实现：切档那一刻把「当时已关闭的轮次」逐轮**钉在旧档**上（`densityPins`），
   * 之后的轮次用新档；「应用到全部 N 轮」清空钉住状态 ⇒ 历史才重排。
   */
  const densityPins = useStore(state => state.densityPins)
  const pinnedDensityRef = useRef(density)
  useEffect(() => {
    if (pinnedDensityRef.current === density) return
    const previous = pinnedDensityRef.current
    pinnedDensityRef.current = density
    const closed = timeline.turnOrder.filter(turn => timeline.turns.get(turn)?.status === 'closed')
    if (closed.length > 0) actions.pinDensity(closed, previous)
  }, [density, timeline, actions])
  /** 某一轮实际用哪一档渲染（钉住优先于当前档）。 */
  const tierOfTurn = useCallback(
    (turn: number | undefined): DensityTier => effectiveTierOf(densityPins, turn, density),
    [density, densityPins],
  )
  /** 仍按旧档显示的已关闭轮次（有的话给出「应用到全部 N 轮」入口）。 */
  const staleTurns = useMemo(
    () => densityPins.filter(pin => pin.tier !== density
      && timeline.turns.get(pin.turn)?.status === 'closed'),
    [densityPins, density, timeline],
  )
  /**
   * D10 定稿（`C6Dcu`）：提示条文案要写**原档名**（「前面 5 轮仍按「标准」档显示」），
   * 弹窗标题/正文写**当前档名**（「把前面 5 轮也改成「紧凑」？」）。旧档名从
   * `densityPins` 的 pin.tier 算；多种旧档混杂时取数量最多的那一档。
   */
  const densityLabelKey = useCallback((tier: DensityTier): 'density.compact' | 'density.standard' | 'density.full' => (
    tier === 'compact' ? 'density.compact' : tier === 'full' ? 'density.full' : 'density.standard'
  ), [])
  const staleTierLabel = useMemo(() => {
    let best: DensityTier = 'standard'
    let bestCount = -1
    for (const tier of new Set(staleTurns.map(pin => pin.tier))) {
      const count = staleTurns.filter(pin => pin.tier === tier).length
      if (count > bestCount) { bestCount = count; best = tier }
    }
    return t(densityLabelKey(best))
  }, [densityLabelKey, staleTurns, t])
  const currentTierLabel = t(densityLabelKey(density))

  /**
   * 标准档（默认档）的**部分折叠**判决：每轮保留哪些步骤、折叠多少（设计源
   * `AI 会话.pen` → `ndYun`「完成后 · 标准」。规则收在 `standard-fold.ts` 的纯
   * 函数里，本处只负责「取一轮的步骤清单」这一件事）。
   *
   * 恒算（不按当前档裁剪）：切档时被钉在标准档的历史轮次仍需要它（D1=A）。
   * 依赖里带 `timeline`：一轮关闭（turn/end）时 `order` 不一定变（过程规格变了），
   * 但 `timeline` 必换 ⇒ 判决跟着重算；否则「关闭那一刻的失败步骤」可能被判成
   * 可折叠（`T6gd1` R1 不许静默吞错）。
   */
  const standardFold = useMemo<ReadonlyMap<number, StandardFold>>(
    () => buildStandardFolds(order, nodeStore),
    [order, nodeStore, timeline],
  )
  const inspectCall = useCallback((callId: string) => {
    openView('trajectory', callId)
  }, [openView])
  /** 「应用到全部 N 轮」的二次确认弹层（`T6gd1` D1=A：历史重排要确认）。 */
  const [confirmDensityApply, setConfirmDensityApply] = useState(false)
  const [fileOpenError, setFileOpenError] = useState<{ path: string; message: string } | null>(null)
  const [fileOpenBusy, setFileOpenBusy] = useState(false)
  // Close/retry must ignore a settlement that started before the latest
  // gesture; otherwise a cancelled in-flight refusal reopens the dialog.
  const fileOpenRequest = useRef(0)

  const requestOpenFile = useCallback((path: string, options?: { line?: number }) => {
    const id = ++fileOpenRequest.current
    setFileOpenBusy(true)
    void openFile(path, options).then(
      () => {
        if (id !== fileOpenRequest.current) return
        setFileOpenError(null)
        setFileOpenBusy(false)
      },
      (error: unknown) => {
        if (id !== fileOpenRequest.current) return
        setFileOpenError({
          path,
          message: openFailureMessage(
            error,
            t(isFolderOpenPath(path) ? 'fileOpen.folderUnknown' : 'fileOpen.unknown'),
          ),
        })
        setFileOpenBusy(false)
      },
    )
  }, [openFile, t])

  // Markdown 链接的编辑器/外链委派（官方 MarkdownText 的 MarkdownDelegateProvider）。
  // 不提供时：本地文件链接（`docs/a.md#L12`）退化成纯文本、外链走原生锚点——而壳的
  // webContents 没有 setWindowOpenHandler，点外链等于静默无反应（用户报「点了没作用」）。
  // provider 落在 scroll 容器上，覆盖整条消息流（含工具卡里的 markdown）。
  const markdownDelegate = useMemo(
    // `options.line` 必须透传：官方 `MarkdownFileLink` 已先用 `parseFileLink` 把目标拆成
    // `{path, line}`（`#L12` / `#L12-L30` 的锚点不在 path 字符串里了），只收 path 就丢行号
    // —— 表现为「文件能打开，但不跳到那一行」。
    () => ({
      openFile: (path: string, options?: { line?: number }) => { requestOpenFile(path, options) },
      openExternalLink,
    }),
    [requestOpenFile, openExternalLink],
  )

  const closeFileOpenError = useCallback(() => {
    fileOpenRequest.current += 1
    setFileOpenError(null)
    setFileOpenBusy(false)
  }, [])

  const pendingSteering = useMemo(
    () => inbox?.['next-step'] ?? [],
    [inbox],
  )
  // 子 Agent 会话的队列所有权在父侧（Host 对 updateQueue 直接拒），撤回按钮
  // 只按失败 toast 路径退化会显得可撤；这里与 QueueDock 的 queueMutable 同口径。
  const queueMutable = useSession(s => s.subagent === null)
  const pendingSubmissions = useSession(s => s.pendingSubmissions)
  // Submission echoes still awaiting their durable counterpart. `order` is the
  // recompute trigger: durable user material always arrives as an append, and
  // every append replaces the order array.
  const visibleSubmissions = useMemo(() => {
    if (pendingSubmissions.length === 0) return pendingSubmissions
    const observed = observedRpcIds(order, nodeStore, inboxNextTurn)
    return pendingSubmissions.filter(submission => (
      submission.placement !== 'queued' && !observed.has(submission.requestId)
    ))
  }, [pendingSubmissions, order, nodeStore, inboxNextTurn])
  /**
   * fork（corum）/ issue #201：图片组按**对齐方向**落到官方附件的两个槽名之一。
   *
   * `align === 'end'`（用户消息右对齐）⇒ `conversation.chat.user.images`；
   * 否则（assistant / 工具结果左对齐）⇒ `conversation.chat.message.images`。
   * 这两个名字是 0.2.1-rc.3 官方 `@deepseek-ai/dsh-client-ui-attachment` 注册 occupant
   * 用的名字；用旧的自造名会「行还在、内容空」（旧名没有 occupant 认领）。
   */
  const renderMessageImages = useCallback<RenderMessageImages>(
    owner => renderSlot(imageSlotOf(owner.align), { ...owner, loadImage }),
    [loadImage, renderSlot],
  )
  const runningTurnStart = useMemo(() => runningTurnStartTime(timeline), [timeline])

  const listRef = useRef<HTMLDivElement | null>(null)
  const columnRef = useRef<HTMLDivElement | null>(null)
  /**
   * 会话流里的原生 HTTP(S) 锚点 → 内置浏览器（2026-12-17）。
   *
   * 官方工具卡（`ui-tool` 的 `WebBlock`/`SafeLink`/`ToolRow.fileLink`）渲染的是裸
   * `<a target="_blank">`，没有 `MarkdownDelegateProvider` 接管 ⇒ 壳的 webContents
   * 又没有 `setWindowOpenHandler`（除内置浏览器视图外） ⇒ 点击会开出一个裸 Electron
   * 新窗口（弹窗）。这里在滚动容器上做**事件委托**：主键点击 http(s) 锚点时
   * `preventDefault` 后走与 Markdown 外链同一条 `openExternalLink`（桌面壳 → 内置浏览器）。
   * 带修饰键/非主键保留原生行为；已被别处 preventDefault 的（官方 MarkdownAnchor
   * 走 delegate 时）不重复接管。
   */
  const onScrollClick = useCallback((event: ReactMouseEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented) return
    const target = event.target
    if (!(target instanceof Element)) return
    const anchor = target.closest('a[href]')
    if (anchor === null) return
    const href = anchor.getAttribute('href')
    const url = anchorHrefForExternalOpen(
      { defaultPrevented: event.defaultPrevented, button: event.button, metaKey: event.metaKey, ctrlKey: event.ctrlKey, shiftKey: event.shiftKey, altKey: event.altKey },
      href,
    )
    if (url === null) return
    event.preventDefault()
    openExternalLink(url)
  }, [openExternalLink])
  // A saved position starts disarmed; the first layout effect synchronously
  // restores it and normalizes a floor-clamped position back to following.
  const [atBottom, setAtBottom] = useState(() => chatScroll.read() === null)
  const atBottomRef = useRef(atBottom)
  const scrollSamplePendingRef = useRef(false)
  const [, setScrollSampleTick] = useState(0)
  const [activeTurn, setActiveTurn] = useState<number | null>(
    () => turnNavigationItems.at(-1)?.turn ?? null,
  )
  /** Last position delivered or written on the main thread. */
  const observedTopRef = useRef(0)
  /** Paging anchor: semantic row/position at click, updated by reader scrolls
   * while the request is pending and restored after the prepend lands. */
  const anchorRef = useRef<PagingAnchor | null>(null)
  /** Unloaded-turn jump in flight: target turn plus its load-through seq. */
  const pendingJumpRef = useRef<{ turn: number; seq: SessionSeq } | null>(null)
  /** Whether the in-flight jump already landed mid-paging (settle then only corrects an untouched landing). */
  const jumpLandedRef = useRef(false)
  const [busyJumpTurn, setBusyJumpTurn] = useState<number | null>(null)
  /** Bumped when a loadThrough completion settles, after its last page's commit. */
  const [jumpSettleTick, setJumpSettleTick] = useState(0)
  /** Window head at the last settle-time repage; an unmoved head falls back instead of repaging forever. */
  const jumpRepageHeadRef = useRef<number | null>(null)

  /**
   * 子卡定位（详情卡「子 Agent」/「并行工作区」行的跳转按钮）所需的实时值。
   *
   * 为什么放 ref 而不是直接把实现写进注册的闭包依赖里：`hasMore` / `loadOlder` 每次渲染
   * 都可能是新引用，注册在 useEffect([...]) 里会导致「注册-撤销」抖动；而定位是**一次性
   * 的用户手势**，读当下的值即可。挂载期只注册一次，值经 ref 取最新的。
   */
  const revealCtxRef = useRef<{ hasMore: boolean; loadOlder: () => void }>({ hasMore: false, loadOlder: () => {} })
  useEffect(() => {
    revealCtxRef.current = { hasMore, loadOlder }
  }, [hasMore, loadOlder])

  /**
   * 把「在当前瀑布里定位子 Agent 卡」注册给 chatRuntime cordis 服务。
   *
   * 为什么实现在这里（而不是 apply）：只有本组件握着 `hasMore` + `loadOlder` —— 会话时间线
   * 是**事件窗口分页**的，窗口外的节点根本不渲染，所以定位可能需要先向前翻页。
   * 找不到时**如实返回原因**（绝不静默放弃）：跳转按钮是用户主动发起的动作。
   */
  useEffect(() => {
    const reveal = async (childSessionId: string): Promise<RevealSubagentCardResult> => {
      const list = listRef.current
      if (list === null) return { ok: false, reason: 'not-ready' }
      const selector = `[data-child-session-id="${CSS.escape(childSessionId)}"]`
      const find = (): HTMLElement | null => list.querySelector<HTMLElement>(selector)
      const settle = (): Promise<void> => new Promise<void>((resolveSettle) => {
        requestAnimationFrame(() => { requestAnimationFrame(() => { resolveSettle() }) })
      })
      /**
       * 落到目标并高亮。
       *
       * ⚠️ **瞬时滚动**（`behavior: 'auto'`），刻意不用 smooth：距离是无界的，实测一个
       * 编排卡在 7522px 之外时，smooth 动画要跑**数秒**才到位，而高亮 1.6s 就撤销 ——
       * 用户会看到「闪了一下但屏幕没动」，判定成「点了没反应」。定位手势要的是**立刻到**。
       */
      const land = (card: HTMLElement): void => {
        card.scrollIntoView({ block: 'center' })
        card.setAttribute('data-reveal', '')
        setTimeout(() => { card.removeAttribute('data-reveal') }, REVEAL_HIGHLIGHT_MS)
      }
      const already = find()
      if (already !== null) { land(already); return { ok: true, pagesLoaded: 0 } }
      // 不在已加载窗口：向前翻页找。两个止损判据 —— 没有更多历史了，或某一页没有带来
      // 任何新行（hasMore 与实际推进不同步时不会空转到上限）。
      let pages = 0
      while (pages < REVEAL_MAX_PAGES && revealCtxRef.current.hasMore) {
        const rowsBefore = list.querySelectorAll('[data-chat-flow-key]').length
        revealCtxRef.current.loadOlder()
        pages += 1
        // eslint-disable-next-line no-await-in-loop -- 逐页推进是这里的语义本身
        await settle()
        const hit = find()
        if (hit !== null) { land(hit); return { ok: true, pagesLoaded: pages } }
        if (list.querySelectorAll('[data-chat-flow-key]').length <= rowsBefore) break
      }
      return { ok: false, reason: 'not-loaded', pagesLoaded: pages }
    }
    chatRuntimeRef.current?.setRevealSubagentCard(reveal)
    return () => { chatRuntimeRef.current?.setRevealSubagentCard(undefined) }
  }, [])
  const firstSeqRef = useRef<number | null>(null)
  const openedRef = useRef(false)
  const lastKeyRef = useRef<string | null>(null)
  const lastSteeringIdRef = useRef<string | null>(null)
  const lastSubmissionIdRef = useRef<string | null>(null)
  /** Flow tip signature — follow-scroll only when this moves, never on a
   *  scroll-driven at-bottom chrome re-render (which would snap inertial
   *  scrolls the rest of the way to the floor). */
  const followSigRef = useRef<string | null>(null)

  const firstKey = order[0]
  const firstSeq = firstKey === undefined ? null : nodeStore.get(firstKey)?.anchorSeq ?? null
  const lastKey = order.at(-1) ?? null
  const lastNode = lastKey === null ? undefined : nodeStore.get(lastKey)
  const lastSteeringId = pendingSteering[pendingSteering.length - 1]?.id ?? null
  const lastSubmissionId = visibleSubmissions[visibleSubmissions.length - 1]?.requestId ?? null
  const followSig = `${openState}:${firstSeq}:${lastKey}:${order.length}:${running ? 1 : 0}:${lastSteeringId ?? ''}:${lastSubmissionId ?? ''}`

  const syncActiveTurn = useCallback((): void => {
    if (scrollSamplePendingRef.current) return
    const local = listRef.current
    const first = turnNavigationItems[0]
    if (local === null || first === undefined) {
      setActiveTurn(null)
      return
    }
    const el = scrollerOf(local)
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_THRESHOLD + 1) {
      const latest = turnNavigationItems.at(-1)?.turn ?? first.turn
      setActiveTurn(current => current === latest ? current : latest)
      return
    }
    const readingLine = el.getBoundingClientRect().top + Math.min(96, el.clientHeight * 0.2)
    const reading = turnAtLine(local, readingLine)
    // No row reaches the line yet: the flow head still owns the mark. Otherwise
    // the row's Turn may be one the rail does not offer (all its nodes hidden),
    // so the newest offered Turn at or above it owns the mark.
    let next = first.turn
    if (reading !== null) {
      for (const item of turnNavigationItems) {
        if (item.turn > reading) break
        next = item.turn
      }
    }
    setActiveTurn(current => current === next ? current : next)
  }, [turnNavigationItems])

  const activeTurnRef = useRef<(() => void) | null>(null)
  const activeFrameRef = useRef<number | null>(null)
  const scheduleActiveTurn = useCallback((): void => {
    if (activeFrameRef.current !== null) return
    if (typeof requestAnimationFrame === 'undefined') {
      syncActiveTurn()
      return
    }
    activeFrameRef.current = requestAnimationFrame(() => {
      activeFrameRef.current = null
      syncActiveTurn()
    })
  }, [syncActiveTurn])

  useEffect(() => () => {
    if (activeFrameRef.current !== null && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(activeFrameRef.current)
    }
  }, [])

  activeTurnRef.current = scheduleActiveTurn

  useLayoutEffect(() => {
    scheduleActiveTurn()
  }, [scheduleActiveTurn])

  /**
   * R6 切档不跳视野（设计源 `AI 会话.pen` → `T6gd1` R6：「切档后当前阅读位置保持
   * —— 不回到顶部、不跳走」）。
   *
   * 折叠态一变，视口**上方**那些行的高度就变了：不锚定的话读者会看到内容突然
   * 上窜/下坠。这里走和「切会话恢复」同一条锚定法：`chatScroll.read()` 里存的是
   * **上一次滚动事件**留下的锚点（行 key + 行的视口偏移），切档本身不触滚动事件 ⇒
   * 那就是切换前的位置；改完布局后量同一行现在的偏移、差多少补多少。
   *
   * 触发源有两处：切密度档（当前轮次重排）、以及「应用到全部 N 轮」（清钉住 ⇒
   * 历史一并重排）。
   */
  const reflowAnchorRef = useRef<{ density: typeof density; pins: number }>({ density, pins: densityPins.length })
  useLayoutEffect(() => {
    const previous = reflowAnchorRef.current
    const current = { density, pins: densityPins.length }
    reflowAnchorRef.current = current
    if (previous.density === current.density && previous.pins === current.pins) return
    const local = listRef.current
    if (local === null) return
    const saved = chatScroll.read()
    if (saved === null) return
    const el = scrollerOf(local)
    const row = anchorElement(local, saved.anchorKey)
    if (row === null) return
    const delta = flowTop(row, el) - saved.anchorTop
    if (Math.abs(delta) < 0.5) return
    el.scrollTop += delta
    observedTopRef.current = el.scrollTop
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_THRESHOLD + 1
    atBottomRef.current = atBottom
    setAtBottom(atBottom)
  }, [density, densityPins.length])

  const toBottom = (el: HTMLElement): void => {
    anchorRef.current = null
    // Returning to the live tail supersedes a jump still landing.
    pendingJumpRef.current = null
    setBusyJumpTurn(current => current === null ? current : null)
    el.scrollTop = el.scrollHeight
    observedTopRef.current = el.scrollTop
    atBottomRef.current = true
    setAtBottom(true)
    chatScroll.save(null)
    setActiveTurn(turnNavigationItems.at(-1)?.turn ?? null)
  }

  // Land a row at the reading line and republish scroll-derived state. A
  // latest-ref, so navigateToTurn's identity stays stable for the memoized rail.
  const landOnRowRef = useRef<(local: HTMLElement, el: HTMLElement, row: HTMLElement, turn: number) => void>(
    () => {},
  )
  landOnRowRef.current = (local, el, row, turn) => {
    el.scrollTop += flowTop(row, el) - 24
    observedTopRef.current = el.scrollTop
    const isAtBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_THRESHOLD + 1
    atBottomRef.current = isAtBottom
    setAtBottom(isAtBottom)
    setActiveTurn(turn)
    const position = isAtBottom ? null : scrollPosition(local, el)
    if (isAtBottom) chatScroll.save(null)
    else if (position !== null) chatScroll.save(position)
  }

  /**
   * Land the pending jump once its Turn has a rendered anchor row; false
   * while it must keep waiting. Mid-jump landings (`settle` false) keep the
   * jump armed with the target row as the paging anchor, so later chunks and
   * the load-earlier button's unmount re-land on the same row; the settling
   * call clears the jump.
   */
  const realizePendingJump = (local: HTMLElement, el: HTMLElement, settle: boolean): boolean => {
    const pending = pendingJumpRef.current
    if (pending === null) return true
    const item = railItems.find(candidate => candidate.turn === pending.turn)
    if (item === undefined || item.anchor.kind !== 'loaded') return false
    const row = anchorElement(local, item.anchor.key)
    if (row === null) return false
    if (settle) {
      pendingJumpRef.current = null
      setBusyJumpTurn(null)
      const held = anchorRef.current
      const landedEarlier = jumpLandedRef.current
      jumpLandedRef.current = false
      anchorRef.current = null
      // A reader who moved off an already-landed target mid-jump keeps their
      // place; a first landing, or an untouched one, takes the correction.
      if (!landedEarlier || held?.key === item.anchor.key) {
        landOnRowRef.current(local, el, row, pending.turn)
      }
      return true
    }
    landOnRowRef.current(local, el, row, pending.turn)
    jumpLandedRef.current = true
    anchorRef.current = { key: item.anchor.key, top: flowTop(row, el) }
    return true
  }

  useLayoutEffect(() => {
    if (scrollSamplePendingRef.current) return
    const local = listRef.current
    /* v8 ignore next -- ref-null guard: React attaches the ref before layout effects run. */
    if (local === null) return
    const el = scrollerOf(local)
    // Open completed: jump to the bottom once — unless a scroll position
    // survives from a previous mount (view-tab switch away and back), which
    // is restored instead of snapping the reader back to the floor.
    if (openState === 'open' && !openedRef.current) {
      openedRef.current = true
      const saved = chatScroll.read()
      if (saved === null) {
        toBottom(el)
      } else {
        el.scrollTop = saved.scrollTop
        const row = anchorElement(local, saved.anchorKey)
        if (row !== null) el.scrollTop += flowTop(row, el) - saved.anchorTop
        observedTopRef.current = el.scrollTop
        const isAtBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_THRESHOLD + 1
        atBottomRef.current = isAtBottom
        setAtBottom(isAtBottom)
        const normalized = isAtBottom ? null : scrollPosition(local, el)
        if (isAtBottom) chatScroll.save(null)
        else if (normalized !== null) chatScroll.save(normalized)
      }
      firstSeqRef.current = firstSeq
      lastKeyRef.current = lastKey
      lastSteeringIdRef.current = lastSteeringId
      lastSubmissionIdRef.current = lastSubmissionId
      followSigRef.current = followSig
      return
    }
    // Prepend (head seq decreased): preserve the same settled row at the
    // position established by the reader's latest scroll. This excludes
    // unrelated tail/composer growth while the request was in flight.
    if (anchorRef.current !== null && firstSeq !== null && firstSeqRef.current !== null && firstSeq < firstSeqRef.current) {
      const anchor = anchorRef.current
      anchorRef.current = null
      const row = anchorElement(local, anchor.key)
      if (row !== null) el.scrollTop += flowTop(row, el) - anchor.top
      observedTopRef.current = el.scrollTop
      // A jump chunk lands here: scroll to the target once its rows exist;
      // until then keep holding the reader's row for the next chunk.
      if (!realizePendingJump(local, el, false) && row !== null) {
        anchorRef.current = { key: anchor.key, top: flowTop(row, el) }
      }
      firstSeqRef.current = firstSeq
      /* v8 ignore next -- ?? arm: a prepend adds nodes, so the flow list here is never empty. */
      lastKeyRef.current = lastKey
      lastSteeringIdRef.current = lastSteeringId
      lastSubmissionIdRef.current = lastSubmissionId
      followSigRef.current = followSig
      return
    }
    firstSeqRef.current = firstSeq
    // Own words must be visible: a new trailing user node force-scrolls
    // (send lives in the composer, so arrival is detected here, not armed there).
    const appendedUser = lastKey !== lastKeyRef.current && lastNode?.kind === 'user'
    const appendedSteering = lastSteeringId !== null && lastSteeringId !== lastSteeringIdRef.current
    const appendedSubmission = lastSubmissionId !== null && lastSubmissionId !== lastSubmissionIdRef.current
    const tipMoved = followSigRef.current !== followSig
    lastKeyRef.current = lastKey
    lastSteeringIdRef.current = lastSteeringId
    lastSubmissionIdRef.current = lastSubmissionId
    followSigRef.current = followSig
    // Follow new flow content while pinned; do NOT re-pin on every render
    // merely because atBottomRef is true (scroll threshold → setState → snap).
    if (appendedUser || appendedSteering || appendedSubmission || (tipMoved && atBottomRef.current)) {
      toBottom(el)
      return
    }
    // A jump whose target committed outside the anchored-prepend path (for
    // example after a mid-jump toBottom dropped the held anchor) lands here.
    if (pendingJumpRef.current !== null) realizePendingJump(local, el, false)
  })

  const onScrollRef = useRef(() => {})
  onScrollRef.current = () => {
    const local = listRef.current
    /* v8 ignore next -- ref-null guard: the handler only fires while mounted. */
    if (local === null) return
    const el = scrollerOf(local)
    // Only reader input may make raw scroll geometry change follow ownership:
    // a delivered position that deviates from the observed-top ledger (every
    // programmatic write records itself there synchronously). This covers
    // wheel, touch, scrollbar, and keyboard alike without naming devices.
    // Browser shrink-clamps land exactly on the floor min and delayed
    // programmatic deliveries land on the ledger itself, so both preserve
    // the current ownership state.
    const floor = Math.max(0, el.scrollHeight - el.clientHeight)
    const movedByReader = Math.abs(el.scrollTop - Math.min(observedTopRef.current, floor)) > 0.5
    const isAtBottom = movedByReader
      ? floor - el.scrollTop <= FOLLOW_THRESHOLD + 1
      : atBottomRef.current
    if (!movedByReader && isAtBottom) {
      toBottom(el)
      return
    }
    atBottomRef.current = isAtBottom
    setAtBottom(isAtBottom)
    const position = isAtBottom ? null : scrollPosition(local, el)
    if (isAtBottom) {
      anchorRef.current = null
    } else if (anchorRef.current !== null && position !== null) {
      anchorRef.current = { key: position.anchorKey, top: position.anchorTop }
    }
    // Continuous save (unmount happens after ref detach, so saving there is
    // too late); pinned-to-bottom clears so a remount keeps following.
    if (isAtBottom) chatScroll.save(null)
    else if (position !== null) chatScroll.save(position)
    observedTopRef.current = el.scrollTop
    scheduleActiveTurn()
  }

  // Raw scroll events only schedule work. Geometry is sampled at most once
  // per interval, with scrollend providing the final sample for a short burst.
  useEffect(() => {
    const local = listRef.current
    /* v8 ignore next -- ref-null guard: effect runs after the list node commits. */
    if (local === null) return
    const el = scrollerOf(local)
    let sampleTimer: number | undefined
    const sample = (): void => {
      if (!scrollSamplePendingRef.current) return
      scrollSamplePendingRef.current = false
      if (sampleTimer !== undefined) window.clearTimeout(sampleTimer)
      sampleTimer = undefined
      onScrollRef.current()
      setScrollSampleTick(tick => tick + 1)
    }
    const onScroll = (): void => {
      scrollSamplePendingRef.current = true
      sampleTimer ??= window.setTimeout(sample, SCROLL_SAMPLE_INTERVAL_MS)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    el.addEventListener('scrollend', sample, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('scrollend', sample)
      if (sampleTimer !== undefined) window.clearTimeout(sampleTimer)
      scrollSamplePendingRef.current = false
    }
  }, [])

  // The ref starts null and is assigned every render, so the placeholder
  // initializer a function initial value would need never exists.
  const followRef = useRef<(() => void) | null>(null)
  followRef.current = () => {
    if (scrollSamplePendingRef.current) return
    const local = listRef.current
    if (local !== null && atBottomRef.current) {
      const el = scrollerOf(local)
      el.scrollTop = el.scrollHeight
      observedTopRef.current = el.scrollTop
      chatScroll.save(null)
    }
  }
  // Streaming, tool disclosures, and other flow changes resize the column;
  // the sticky composer resizes outside it. This observer owns ChatView's
  // dynamic-height follow decisions and writes only while the reader is pinned.
  useEffect(() => {
    const column = columnRef.current
    const local = listRef.current
    if (column === null || local === null || typeof ResizeObserver === 'undefined') return
    const scrollport = scrollerOf(local)
    const composer = scrollport.querySelector<HTMLElement>('[data-composer-seat]')
    // Flow-height changes (image loads, tool disclosures) move rows across the
    // reading line without a scroll event, so the active mark resyncs here too.
    const observer = new ResizeObserver(() => {
      followRef.current?.()
      activeTurnRef.current?.()
    })
    observer.observe(column)
    if (composer !== null) observer.observe(composer)
    return () => { observer.disconnect() }
  }, [])

  // A failed/empty page leaves the head unchanged. Once the request leaves
  // its busy state there is no future prepend for the saved anchor to own.
  useEffect(() => {
    if (!loadingOlder) anchorRef.current = null
  }, [loadingOlder])

  // Jump settlement: every loadThrough completion bumps the tick after its
  // last page's commit, and a plain pull's loadingOlder flip re-settles a
  // jump it made wait. A still-pending jump is realized now, held while a
  // plain load-earlier pull owns the pager (its completion retries below),
  // repaged once per head movement, or landed on the nearest rendered Turn
  // at or after the target (failure, exhausted history, or a Turn with no
  // visible row).
  useEffect(() => {
    const pending = pendingJumpRef.current
    const local = listRef.current
    if (pending === null || local === null) return
    const el = scrollerOf(local)
    // The settling landing runs after the load-earlier button's unmount
    // commit, so the target row cannot drift once the jump clears.
    if (realizePendingJump(local, el, true)) return
    const uncovered = firstSeq === null || firstSeq > pending.seq
    if (uncovered && hasMore) {
      // A plain pull owns the pager right now: hold the jump (busy stays)
      // instead of degrading to a wrong landing.
      if (loadingOlder) return
      if (jumpRepageHeadRef.current !== firstSeq) {
        jumpRepageHeadRef.current = firstSeq
        const held = pagingAnchor(local, el)
        if (held !== null && held.dataset.chatAnchorKey !== undefined) {
          anchorRef.current = { key: held.dataset.chatAnchorKey, top: flowTop(held, el) }
        }
        void loadThrough(pending.seq).finally(() => { setJumpSettleTick(tick => tick + 1) })
        return
      }
    }
    for (const row of local.querySelectorAll<HTMLElement>('[data-chat-turn]:not([hidden])')) {
      const turn = Number(row.dataset.chatTurn)
      if (!Number.isSafeInteger(turn) || turn < pending.turn) continue
      landOnRowRef.current(local, el, row, turn)
      break
    }
    pendingJumpRef.current = null
    setBusyJumpTurn(null)
    // Snapshot values are read at settle time; the completion tick is the trigger.
  }, [jumpSettleTick])

  // A jump held while a plain pull owned the pager waits in the effect
  // above; the pull's completion is its retry signal.
  useEffect(() => {
    if (!loadingOlder && pendingJumpRef.current !== null) setJumpSettleTick(tick => tick + 1)
  }, [loadingOlder])

  const loadOlderAnchored = (): void => {
    const local = listRef.current
    /* v8 ignore next -- ref-null guard: the paging button renders inside the list tree. */
    if (local !== null) {
      const el = scrollerOf(local)
      const row = pagingAnchor(local, el)
      if (row !== null && row.dataset.chatAnchorKey !== undefined) {
        anchorRef.current = {
          key: row.dataset.chatAnchorKey,
          top: flowTop(row, el),
        }
      }
    }
    loadOlder()
  }

  // Identity feeds the memoized rail; a fresh closure per render would defeat it.
  const navigateToTurn = useCallback((item: TurnRailItem): void => {
    const local = listRef.current
    if (local === null) return
    const el = scrollerOf(local)
    if (item.anchor.kind === 'unloaded') {
      // Jumping into history is leaving the live tail: release bottom
      // ownership on the click itself, or the pinned-scroll snap (a
      // non-reader scroll delivery during the first prepend's compensation)
      // would call toBottom and cancel the jump.
      atBottomRef.current = false
      setAtBottom(false)
      // Hold the reader's place through the paging chunks; the layout effect
      // lands on the target once its rows commit.
      const held = pagingAnchor(local, el)
      if (held !== null && held.dataset.chatAnchorKey !== undefined) {
        anchorRef.current = { key: held.dataset.chatAnchorKey, top: flowTop(held, el) }
      }
      pendingJumpRef.current = { turn: item.turn, seq: item.anchor.seq }
      jumpRepageHeadRef.current = null
      jumpLandedRef.current = false
      setBusyJumpTurn(item.turn)
      void loadThrough(item.anchor.seq).finally(() => { setJumpSettleTick(tick => tick + 1) })
      return
    }
    const row = anchorElement(local, item.anchor.key)
    if (row === null) return
    // A loaded-mark click supersedes any jump still landing.
    pendingJumpRef.current = null
    setBusyJumpTurn(current => current === null ? current : null)
    landOnRowRef.current(local, el, row, item.turn)
    // A pending older page still has to compensate the prepended height, so
    // navigation moves that anchor to the new position instead of dropping it.
    const landed = loadingOlder ? pagingAnchor(local, el) : null
    anchorRef.current = landed === null || landed.dataset.chatAnchorKey === undefined
      ? null
      : { key: landed.dataset.chatAnchorKey, top: flowTop(landed, el) }
  }, [loadingOlder, loadThrough])

  return (
    <AgentNameContext.Provider value={agentName}>
    <MarkdownDelegateProvider {...markdownDelegate}>
    <div className={css.root}>
      <div ref={listRef} className={css.scroll} data-chat-scroll="" onClick={onScrollClick}>
        <TurnNavigator
          items={railItems}
          activeTurn={activeTurn}
          busyTurn={busyJumpTurn}
          onNavigate={navigateToTurn}
          t={t}
        />
        <div ref={columnRef} className={css.column} data-chat-flow="">
          {openState === 'loading' && <div className={css.hint}>{t('chat.loadingHistory')}</div>}
          {openState === 'error' && openError !== null && (
            <div className={css.openError}>
              {t('chat.loadError', { message: openError.message, code: openError.code })}
            </div>
          )}
          {hasMore && (
            <div className={css.older}>
              <button type="button" disabled={loadingOlder} onClick={loadOlderAnchored}>
                {loadingOlder ? t('loading') : t('chat.loadOlder')}
              </button>
            </div>
          )}
          {/* 切密度只影响后续轮次（`T6gd1` D1=A）：历史若还停在旧档，给出一个
              显式入口 —— 点它走二次确认后才重排（设计稿正文规则，未画图）。 */}
          {staleTurns.length > 0 && (
            <div className={css.densityHint} data-density-stale={staleTurns.length}>
              <Layers className={css.densityHintIcon} size={13} strokeWidth={2} aria-hidden />
              <span className={css.densityHintText}>
                {t('density.staleHistory', { count: staleTurns.length, tier: staleTierLabel })}
              </span>
              <button
                type="button"
                className={css.densityHintAction}
                onClick={() => { setConfirmDensityApply(true) }}
              >
                {t('density.applyAll', { count: staleTurns.length })}
              </button>
            </div>
          )}
          <ChatNodeList
            order={order}
            nodeStore={nodeStore}
            snapshot={chatSnapshot}
            useChatNode={useChatNode}
            useChatNodeProcess={useChatNodeProcess}
            historyIncomplete={hasMore}
            compactTranscript={compactTranscript}
            tierOfTurn={tierOfTurn}
            standardFold={standardFold}
            useStore={useStore}
            actions={actions}
            selectedCallId={selectedCallId}
            cwd={cwd}
            openFile={requestOpenFile}
            inspectCall={inspectCall}
            forkAt={forkAt}
            retryLastTurn={retryLastTurn}
            continuationAvailable={continuationAvailable}
            loadImage={loadImage}
            renderMessageImages={renderMessageImages}
            fileMentions={fileMentions}
            renderSlot={renderSlot}
            t={t}
          />
          {/* No pending placeholders: questions (ui-user-questions) and approvals
              (ApprovalPanel) both take over the composer, so a flow card would
              double-render the same wait. */}
          {/* Turn-level loading signal: rides the whole running turn (first-token
              wait, tool execution, streaming) so it never flickers per step. */}
          {running && <TurnStatus startTime={runningTurnStart} t={t} />}
          {pendingSteering.map(item => (
            <PendingSteeringBubble
              key={item.id}
              content={item.content}
              // inbox 投影项携带 source：唤醒消息（子 Agent 结算等）在 pending 阶段
              // 就不能被画成用户气泡，判据与 durable 投影同源（conversation 的 trigger-source）。
              source={item.source}
              renderMessageImages={renderMessageImages}
              onRevert={queueMutable
                ? () => revertSteering(item.id)
                : () => Promise.reject(new Error(t('message.revertUnavailable.subagent')))}
              t={t}
            />
          ))}
          {visibleSubmissions.map(submission => (
            <PendingSubmissionBubble
              key={submission.requestId}
              submission={submission}
              renderMessageImages={renderMessageImages}
              t={t}
            />
          ))}
        </div>
        {!atBottom && (
          <div className={css.toBottomSlot}>
            <button
              type="button"
              className={css.toBottom}
              aria-label={t('chat.toBottom')}
              onClick={() => {
                const local = listRef.current
                /* v8 ignore next -- ref-null guard: the button only renders alongside the mounted list. */
                if (local !== null) toBottom(scrollerOf(local))
              }}
            >
              <IconChevronDownOutlineMedium />
            </button>
          </div>
        )}
      </div>
      {/* fork（corum）：Review 卡（文件更改审查）**已移出本视图** —— 它现在是
          `conversation.input.dock` 槽的一个条目（Chat/ReviewDock.tsx，
          apply.ts 里注册），与 TodoPanel 同槽、由 composerSeat 统一吸附。
          曾短暂用 createPortal + DOM 选择器把节点搬进 composerStack，那会因
          宿主类名改名而静默失效；槽注册是同一效果且不依赖 DOM 结构。 */}
      {/* 「应用到全部 N 轮」二次确认（`T6gd1` D1=A）：确认才重排历史。 */}
      {confirmDensityApply && (
        <DensityConfirmDialog
          title={t('density.applyAllTitle', { count: staleTurns.length, tier: currentTierLabel })}
          body={t('density.applyAllDescription', { count: staleTurns.length, tier: currentTierLabel })}
          cancelLabel={t('cancel')}
          applyLabel={t('density.applyAllConfirm')}
          onCancel={() => { setConfirmDensityApply(false) }}
          onApply={() => {
            actions.clearDensityPins()
            setConfirmDensityApply(false)
          }}
        />
      )}
      {fileOpenError !== null && (
        <FileOpenErrorDialog
          path={fileOpenError.path}
          message={fileOpenError.message}
          busy={fileOpenBusy}
          onClose={closeFileOpenError}
          onRetry={() => { requestOpenFile(fileOpenError.path) }}
          t={t}
        />
      )}
    </div>
    </MarkdownDelegateProvider>
    </AgentNameContext.Provider>
  )
}

/** In-page Host open-path refusal: the wire reason plus a retry of the same path. */
function FileOpenErrorDialog({
  path, message, busy, onClose, onRetry, t,
}: {
  path: string
  message: string
  busy: boolean
  onClose: () => void
  onRetry: () => void
  t: ChatViewSlotProps['t']
}) {
  return (
    <Modal
      open
      onClose={onClose}
      closeLabel={t('close')}
      title={t(isFolderOpenPath(path) ? 'fileOpen.folderTitle' : 'fileOpen.title')}
      description={message}
      footer={(
        <>
          <Button variant="outline" className={css.modalAction} onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" className={css.modalAction} disabled={busy} onClick={onRetry}>{t('retry')}</Button>
        </>
      )}
    />
  )
}

/**
 * D10 二次确认弹窗（设计稿 `C6Dcu` `v4b1NO`）：380 宽直角弹窗，Esc / 点遮罩 = 取消。
 * 不复用通用 `Modal`（那是 380 圆角+D24 版面），按 `C6Dcu` 节点样式 1:1 渲染。
 */
function DensityConfirmDialog({
  title, body, cancelLabel, applyLabel, onCancel, onApply,
}: {
  title: string
  body: string
  cancelLabel: string
  applyLabel: string
  onCancel: () => void
  onApply: () => void
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [onCancel])
  return (
    <div
      className={css.densityDialogOverlay}
      onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel() }}
    >
      <div className={css.densityDialog} role="dialog" aria-modal="true" aria-label={title}>
        <span className={css.densityDialogTitle}>{title}</span>
        <span className={css.densityDialogBody}>{body}</span>
        <div className={css.densityDialogActions}>
          <button type="button" className={css.densityDialogCancel} onClick={onCancel}>{cancelLabel}</button>
          <button type="button" className={css.densityDialogApply} onClick={onApply}>{applyLabel}</button>
        </div>
      </div>
    </div>
  )
}
