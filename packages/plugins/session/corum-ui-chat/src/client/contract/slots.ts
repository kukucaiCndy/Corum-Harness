/** Chat-owned Slot declarations and composed component props. */
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type {
  CommandNode, CompactionSummaryNode, ConversationLocationDataStore, ConversationTurnDataMap,
  MessageImageLoader, MessageImagesOwnerProps, RenderMessageImages, ToolCallBlock, TurnLocation,
} from '@corum/corum-ui-conversation/client'
import type {
  InjectFace, KeyedSnapshotSelectorHook, PropsLocale, PropsRenderSlots, PropsRuntime, PropsStore,
  SlotHookFactory, SnapshotSelectorHook,
} from '@deepseek-ai/dsh-client-ui-slots'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { MarkdownFileMentions } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { createChatStore } from '../stores.ts'
import type { ToolCallId, SelectionTarget } from './store.ts'
import type { ChatConversationViewNode, ChatNode, ChatNodeKind } from './chat-nodes.ts'
import type {
  ChatNodeProcessSource, ChatNodeSource, ChatSnapshot, ChatTurnProcessPresentation,
} from './snapshot.ts'
import type { TurnProcessSpec } from './turn-process.ts'
import type { DensityTier, TranscriptViewMode } from '../../chat-settings.ts'

/** Selector hook over the current Conversation binding's Chat target. */
export type UseChat = SnapshotSelectorHook<ChatSnapshot>

/** Per-key selector hook over one Chat Node. */
export type UseChatNode = KeyedSnapshotSelectorHook<ChatConversationViewNode | undefined>

/** Per-key selector hook over one Chat Node's Turn-process presentation. */
export type UseChatNodeProcess = KeyedSnapshotSelectorHook<ChatTurnProcessPresentation | undefined>

/** Owner currency of the completed-Turn extension chain. */
export interface TurnTailOwnerProps {
  turn: TurnLocation
  seq: number
  openFile: (path: string) => void
}

/** Owner currency of finalized-assistant actions. */
export interface AssistantActionOwnerProps {
  messageId: MessageId
}

/** Optional prose file-mention provider consumed by Chat. */
export interface ChatFileMentions {
  /**
   * Resolve prose links for one closing Turn.
   * @param owner - closing-Turn identity and file opener.
   * @returns link resolver when available.
   */
  forClosing(owner: TurnTailOwnerProps): MarkdownFileMentions | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional prose file-mention provider. */
    chatFileMentions: ChatFileMentions
  }
}

/** Hook constrained to business data published on the current Chat Node's Turn. */
export type UseChatNodeTurnData = <Key extends Extract<keyof ConversationTurnDataMap, string>>(
  key: Key,
) => Readonly<ConversationTurnDataMap[Key]> | undefined

/**
 * `conversation.chat.node` 的**座位上下文**（渲染时随 `renderSlot` 下发）。
 *
 * rc3（2026-10-29）：官方把「Turn 数据」与「disclosure 复位信号」一起放进
 * hookContext——官方注册进本槽的渲染器（`ui-tool` 的 ToolRow/ToolCallTree、
 * `ui-chat` 的 AssistantMarkdown 等）在 props 里读 `useDisclosure`，而它的复位
 * 世代就来自这里。fork 之前只下发 turnData ⇒ 官方渲染器 `useDisclosure` 为
 * undefined，打开历史会话时工具行整批崩（console：`useDisclosure is not a function`）。
 */
export interface ChatNodeHookContext {
  /** 本座位的 Turn 数据面（`useTurnData(key)` 的源）。 */
  readonly turnData: ConversationLocationDataStore<ConversationTurnDataMap>
  /** 复位世代源：座位被所属 Turn 的分组隐藏/换代时世代前进。 */
  readonly disclosureReset: { subscribe(listener: () => void): () => void; getSnapshot(): number }
}

/** Slot-level Hook factories for keyed Chat renderers（座位 inject 面）。 */
export interface ChatNodeTurnDataInjected {
  hooks: {
    turnData: SlotHookFactory<'conversation.chat.node', UseChatNodeTurnData>
    /** rc3：每座位独立开合状态（`Disclosure` 三件套）。 */
    disclosure: SlotHookFactory<'conversation.chat.node', () => import('../chat/use-disclosure.ts').Disclosure>
  }
}

/** Stable owner currency delivered to a keyed Chat renderer. */
export interface ChatNodeOwnerProps {
  selectedCallId?: ToolCallId | undefined
  cwd?: string | undefined
  openFile: (path: string) => void
  inspectCall: (callId: ToolCallId) => void
  forkAt: (seq: number) => void
  /**
   * 重试上一轮（设计源 `AI 会话.pen` → `pg00400` 错误卡定稿 UAewJ）。
   *
   * 语义 = **原样重发**最后一条 user 提问（走 `session.prompt(queue)`），
   * 原错误行留档不删（设计稿：「原错误行留档不删」）。
   * 由 `ChatViewInjected.retryLastTurn` 经 ChatView → ChatNodeSeat 下传；
   * 缺席（apply 失败 / 无 session 绑定）时错误卡不渲染「重试」按钮。
   */
  retryLastTurn?: (() => Promise<boolean>) | undefined
  /**
   * 从断点续跑（设计源同上）。当前机制（`SessionFace.prompt` 只有 queue/steer，
   * 无 resume）**不具备** ⇒ 由 apply 传 undefined；错误卡按设计稿「降级规则」把
   * 「继续」降级成「重试」，并在 tooltip 说明原因。
   */
  continuationAvailable?: boolean | undefined
  /**
   * Session-authorized image loader, down-threaded from the Chat view so a
   * chat-node renderer can render the attachment presentation slot directly
   * with only the durable references plus this loader, instead of receiving a
   * rendering closure.
   */
  loadImage: MessageImageLoader
  renderMessageImages: RenderMessageImages
  fileMentions: (owner: TurnTailOwnerProps) => MarkdownFileMentions | undefined
  /** Turn-process state when this Node belongs to a projected Turn. */
  turnProcess?: TurnProcessOwnerProps | undefined
}

/** Shared presentation state for one Turn-process answer generation. */
export interface TurnProcessOwnerProps {
  readonly spec: TurnProcessSpec
  readonly foldable: boolean
  readonly open: boolean
  setOpen(open: boolean): void
  /**
   * 标准档（默认档）的部分折叠摘要：折了多少步 + 分项（设计源 `AI 会话.pen` →
   * `LnRWd` B 板「另有 N 个步骤已折叠（…）」）。紧凑档折全部时用节点自身的计数，
   * 不用本字段。
   */
  readonly partial?: {
    readonly foldedCount: number
    /** 折叠组内的失败步骤数（`T6gd1` R1 角标只报折叠组内的失败）。 */
    readonly foldedFailed: number
    readonly parts: readonly { readonly part: string; readonly count: number }[]
  } | undefined
  /**
   * 实际折进组的**可见**步骤总数与分项（由 ChatNodeList 按主信息流真实可渲染成员算出）。
   * 紧凑档与标准档都下发；有本字段时 `TurnProcessNodeView` 优先用它，不再用整轮预聚合计数。
   */
  readonly effectiveFold?: {
    readonly foldedCount: number
    readonly failedCount?: number | undefined
    readonly parts: readonly { readonly part: string; readonly count: number }[]
  } | undefined
}

/** Full props of one keyed Chat renderer. */
export type ChatNodeViewProps<Kind extends ChatNodeKind = ChatNodeKind> =
  PropsRuntime<'conversation.chat.node', Kind> & PropsLocale<'chat'>

/** Tool block rendered in the details panel. */
export interface DetailsToolOwnerProps {
  block: ToolCallBlock
  cwd?: string | undefined
}

/** Command-row owner share. */
export interface CommandRowOwnerProps {
  node: CommandNode
  compaction?: CompactionSummaryNode
}

/** Full props of a registered command row. */
export type CommandRowProps = PropsRuntime<'conversation.chat.commandview'>

/** Shared Chat store handle. */
export type ChatStore = ReturnType<typeof createChatStore>

/** In-memory reader position resilient to transcript reflow. */
export interface ChatScrollPosition {
  readonly anchorKey: string
  readonly anchorTop: number
  readonly scrollTop: number
}

/** Business callbacks injected into the Chat view. */
export interface ChatViewInjected {
  hooks: {
    /** Persisted completed-Turn transcript presentation. */
    transcriptView: SnapshotStore<TranscriptViewMode>
    /**
     * 持久化的信息流密度档（设计源 AI 会话.pen → LnRWd；决策 7 = 独立字段）。
     * 绑成 `useDensity` 供 ChatView 决定「过程是否折成一行」。
     */
    density: SnapshotStore<DensityTier>
  }
  keyedHooks: {
    /** Resolve the stable source for one Chat Node key. */
    chatNode: (key: string) => ChatNodeSource
    /** Resolve the stable Turn-process source for one Chat Node key. */
    chatNodeProcess: (key: string) => ChatNodeProcessSource
  }
  openDetails: (target: SelectionTarget) => void
  /**
   * 在内置编辑器打开一个文件路径。
   * @param path - 绝对路径或相对当前会话 cwd 的路径。
   * @param options - Markdown 目标带行时（`#L12` / `#L12-L30`）为起始行。
   */
  openFile: (path: string, options?: { line?: number }) => Promise<void>
  /**
   * 打开外链（http/https）到系统默认浏览器。
   *
   * 助手正文里的链接是 Markdown `<a>`：官方 `MarkdownText` 只有在
   * `MarkdownDelegateProvider` 提供 `openExternalLink` 时才接管点击，否则走原生
   * 锚点——而壳的 webContents 没有 `setWindowOpenHandler`，点击等于静默无反应
   * （用户报「链接点了没作用」）。壳提供本面后由 `ChatView` 包一层 provider。
   */
  openExternalLink: (url: string) => void
  loadOlder: () => void
  /** Jump loader: page history back through seq; resolves when the window covers it. */
  loadThrough: (seq: SessionSeq) => Promise<void>
  loadImage: MessageImageLoader
  chatScroll: {
    save: (position: ChatScrollPosition | null) => void
    read: () => ChatScrollPosition | null
  }
  forkAt: (seq: number) => void
  /**
   * 重试上一轮（设计源 `AI 会话.pen` → `pg00400` 错误卡定稿 UAewJ）。
   *
   * 语义 = **原样重发**最后一条 user 提问：读当前 Chat 快照里最后一条
   * `user` 节点的文本，走 `session.prompt([{type:'text',text}], 'queue')`
   * 重新投递；原错误行留档不删（设计稿原文）。失败时折成用户可读提示。
   * @returns 成功 true / 失败 false（调用方决定是否提示）。
   */
  retryLastTurn?: (() => Promise<boolean>) | undefined
  /**
   * 是否支持「从断点续跑」（设计源 `AI 会话.pen` → `pg00400` 错误卡的「继续」形态）。
   * 当前机制 `SessionFace.prompt` 只有 queue / steer、**没有 resume** ⇒ apply 传
   * `false`；错误卡按设计稿「降级」规则把「继续」降级成「重试」并在 tooltip 说明。
   */
  continuationAvailable?: boolean | undefined
  /**
   * Withdraw one pre-claim steering occurrence back to the pending queue
   * (host updateQueue remove; the window closes at `agent/inbox/claimed`,
   * after which the durable steering card no longer offers this).
   */
  revertSteering: (itemId: MessageId) => Promise<void>
  fileMentions: (owner: TurnTailOwnerProps) => MarkdownFileMentions | undefined
  /** 当前会话的 Agent 显示名（nickname/title/id）；查询失败或非 corum Agent 会话返回 undefined。 */
  getAgentName: () => Promise<string | undefined>
}

/** Full Chat view props. */
export type ChatViewSlotProps =
  PropsRuntime<'conversation.view'>
  & PropsRenderSlots<
    'conversation.chat.node' | 'conversation.chat.message.images' | 'conversation.chat.user.images'
  >
  & PropsStore<ChatStore>
  & InjectFace<ChatViewInjected>
  & PropsLocale<'chat'>

/**
 * Full props of the durable-message image renderer.
 *
 * fork（corum）/ issue #201：槽名跟随 0.2.1-rc.3 官方附件插件的注册名
 * （`conversation.chat.user.images` / `conversation.chat.message.images`）。
 * 原先本包用自己的 `conversation.message.images`，官方 occupant 注册的是这两个新名，
 * 谁都不认领旧名 ⇒ IDE 模式下附件行渲染出来但是**空的**（用户报「单独发图片看不到预览」）。
 */
export type MessageImagesProps =
  | (PropsRuntime<'conversation.chat.user.images'> & PropsLocale<'conversation'>)
  | (PropsRuntime<'conversation.chat.message.images'> & PropsLocale<'conversation'>)

/** Details-panel callbacks. */
export interface DetailsInjected {
  closeDetails: () => void
}

/** Full details-panel props. */
export type DetailsSlotProps =
  PropsRuntime<'details'>
  & PropsRenderSlots<'conversation.details.tool'>
  & PropsStore<ChatStore>
  & InjectFace<DetailsInjected>
  & PropsLocale<'chat'>

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SessionStandardProps {
    /** Selector hook over the current Conversation binding's Chat target. */
    useChat: UseChat
  }

  interface LocaleNamespaceMap {
    /** Chat target, transcript node, statistics, and details copy. */
    chat: import('../locale.ts').ChatKey
  }

  interface SlotMap {
    /**
     * fork（corum, 0.1.5 适配）：会话级 Tool-call details 抽屉面板槽。
     *
     * 运行时声明由壳 @corum/corum-ide-ui 持有（AppFrame renderSlot('details') +
     * stores 的 details 抽屉宽/开关）。官方 0.1.5 把 details 栏替换成 rightbar
     * dock 体系（root 作用域、RightbarOwnerProps 几何面），但 **corum 壳保留
     * 自己的 session 级 details 抽屉**（未采官方 rightbar 架构）——故本槽名仍是
     * 'details' 而非 'rightbar'。壳是反向依赖（chat 不依赖壳），本包自身类型闭包
     * 看不到壳的 SlotMap 行，`PropsRuntime<'details'>` 会报 TS2344。此处照
     * corum-ide-statusbar-ui/src/client/statusbar-slot.ts 的先例**只补类型闭合、
     * 不改运行时**：重声明与壳一致的契约（single / session / 无 owner 注入面，
     * owner 由壳 DetailsOwnerProps{} 合并）。
     */
    'details': { kind: 'single'; scope: 'session' }
    /**
     * Final Chat node renderer, keyed by `ChatNodeKind`. The component receives
     * the typed node, shared Chat actions, and Turn-data hook. Reusing a key
     * replaces that node renderer; a kind with no occupant renders no row.
     */
    'conversation.chat.node': {
      kind: 'keyed'
      scope: 'session'
      owner: ChatNodeOwnerProps
      keyProps: { [Kind in ChatNodeKind]: { node: ChatNode<Kind> } }
      hookContext: ChatNodeHookContext | undefined
      inject: ChatNodeTurnDataInjected
    }
    /**
     * Renderer for one consecutive group of durable message images. The owner
     * supplies image references, an authorized loader, and alignment. A
     * registration replaces the shipped gallery; without one, images are omitted.
     *
     * fork（corum）/ issue #201：**两个槽名与官方附件插件一致**（user = 用户消息，
     * message = assistant 消息）。此前只有本包自造的单一旧名，官方 occupant 注册在
     * 这两个新名下 ⇒ 旧名永远无人认领、图片整片不渲染。
     */
    'conversation.chat.user.images': { kind: 'single'; scope: 'session'; owner: MessageImagesOwnerProps }
    'conversation.chat.message.images': { kind: 'single'; scope: 'session'; owner: MessageImagesOwnerProps }
    /**
     * Command row keyed by the command name. The component receives the folded
     * command lifecycle and linked compaction when present. Reusing a key
     * replaces that command renderer; an unoccupied key uses the generic card.
     */
    'conversation.chat.commandview': { kind: 'keyed'; scope: 'session'; owner: CommandRowOwnerProps }
    /**
     * Ordered feature contributions before a completed Turn's action row. Each
     * entry receives the Turn, closing sequence, and file opener. A fresh `id`
     * adds an entry; entries without content return null.
     *
     * rc3（2026-10-29）：官方把本槽从 `chain` 改成 `list`（`ui-chat` 的
     * `TurnTailNodeView` 也改 `renderSlot`），因为官方 deliverables / plan /
     * schedule 三个包都以 list 条目注册在此（chain 需要 `options.select`，
     * 以 chain 声明本槽会让它们注册即抛
     * `chain slot "conversation.chat.turnTail" requires options.select`）。
     */
    'conversation.chat.turnTail': { kind: 'list'; scope: 'session'; owner: TurnTailOwnerProps }
    /**
     * Ordered actions for one finalized assistant message. Each entry receives
     * the durable message id; a fresh `id` adds an action and reusing one replaces
     * that entry. With no entries, the standard action row remains unchanged.
     */
    'conversation.chat.assistant-actions': { kind: 'list'; scope: 'session'; owner: AssistantActionOwnerProps }
    /**
     * Whole details-panel body for the selected Tool call. The component receives
     * the running or settled block and optional workspace root. A registration
     * replaces the shipped Tool details renderer; absence uses the raw fallback.
     */
    'conversation.details.tool': { kind: 'single'; scope: 'session'; owner: DetailsToolOwnerProps }
  }
}
