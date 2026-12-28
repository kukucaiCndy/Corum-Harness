/** Target-neutral Conversation slot declarations and composed component props. */
import type { ReactNode, RefObject } from 'react'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { FileUploadReceiptId } from '@deepseek-ai/dsh-client-file-upload/client'
import type { ConnectionState } from '@deepseek-ai/dsh-client-connection/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {
  MaybeSnapshotSelectorHook, ObservableSnapshot, SnapshotSelectorHook,
} from '@deepseek-ai/dsh-client-store'
import type {
  InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime, PropsStore,
} from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { ComposerBlock } from './composer-blocks.ts'
import type {
  ComposerKeyboard, DraftAttachmentId, EditSelection, InputActions, InputNotice, InputState,
} from './input.ts'
import type { createConversationStore } from '../stores.ts'
import type { ComposerSubmitGesture, InputSubmitMode } from './composer-submission.ts'
import type { ConversationSnapshot } from './snapshot.ts'
import type { ViewTab } from './views.ts'

/**
 * fork（corum, 0.1.5 适配）：壳 @corum/corum-ide-ui 的 Conversation shell owner
 * 面镜像（空 interface {}，与壳 ConvOwnerProps 同名同形）。本包不能 import 壳包
 * （壳依赖本包，反向依赖成环），故本地镜像同名空接口，供下方 SlotMap
 * 'conversation' 行 owner 字段与壳声明结构等价、声明合并不冲突（TS2717 要求
 * 后续属性声明类型相同，空 interface 两两结构等价）。
 */
export interface ConvOwnerProps {}

/** Browser-owned draft attachment that has not crossed the durable Host boundary. */
export type ComposerAttachment = ComposerImageAttachment | ComposerFileAttachment

/** Browser-owned image, base64-encoded into the prompt at send time. */
export interface ComposerImageAttachment {
  kind: 'image'
  id: DraftAttachmentId
  file: File
  previewUrl: string
  /** Intrinsic pixel width, filled asynchronously by the intake header probe. */
  width?: number
  /** Intrinsic pixel height, filled asynchronously by the intake header probe. */
  height?: number
}

/** Browser-owned generic file whose bytes upload to the Host as soon as it is picked. */
export interface ComposerFileAttachment {
  kind: 'file'
  id: DraftAttachmentId
  file: File
}

/** Upload lifecycle of one picked file draft (files upload on pick, not on send). */
export type DraftFileUpload =
  | { readonly status: 'uploading'; readonly loaded: number; readonly total?: number }
  | { readonly status: 'ready'; readonly receiptId: FileUploadReceiptId; readonly file: FileAttachmentRef }
  | { readonly status: 'error'; readonly message: string }

/** Per-draft upload states keyed by draft attachment id. */
export type DraftFileUploads = Readonly<Record<string, DraftFileUpload>>

/** Input state handed to the optional attachment presentation plugin. */
export interface ComposerAttachmentsOwnerProps {
  /** Browser-owned draft attachments in input order. */
  attachments: readonly ComposerAttachment[]
  /** Whether a document-level file drop may add attachments now. */
  canAcceptDrop: boolean
  /** Add one dropped batch through the composer's validation path. */
  onAddFiles: (files: readonly File[]) => void
  /** Remove one draft attachment through the Conversation service. */
  onRemoveAttachment: (id: DraftAttachmentId) => void
  /** Current per-draft upload states for file-kind attachments. */
  uploads: DraftFileUploads
  /** Restart one failed file upload. */
  onRetryFile: (id: DraftAttachmentId) => void
  /** Display-ready limits for the drop invitation. */
  dropLimits?: { readonly count: number; readonly size: string } | undefined
}

/**
 * One image inside a message record: a durable admitted reference, or the
 * local preview of a submission echo whose admission is still in flight.
 */
export type MessageImageSource =
  | { readonly attachment: ImageAttachmentRef }
  | {
    readonly preview: {
      /** Browser-owned preview URL (lifecycle stays with the submitter). */
      readonly url: string
      readonly name?: string
      /** Intrinsic pixel width, when the intake probe has resolved it. */
      readonly width?: number
      /** Intrinsic pixel height, when the intake probe has resolved it. */
      readonly height?: number
    }
  }

/** Durable image loader with an optional synchronous cache read. */
export type MessageImageLoader = ((attachment: ImageAttachmentRef) => Promise<string>) & {
  peek?: (attachment: ImageAttachmentRef) => string | undefined
}

/** Message image group handed to the optional attachment presentation plugin. */
export interface MessageImagesOwnerProps {
  /** Durable references or submission-echo previews in source order. */
  images: readonly MessageImageSource[]
  /** Session-authorized image URL loader for the durable arm. */
  loadImage: MessageImageLoader
  /** Horizontal placement inside the owning record. */
  align: 'start' | 'end'
  /** Force every image into the compact message-attachment tile size. */
  compact?: boolean
}

/** Slot-backed renderer used by Conversation targets without importing an attachment implementation. */
export type RenderMessageImages = (owner: Omit<MessageImagesOwnerProps, 'loadImage'>) => ReactNode

/** Selector hook over the current Session's assembled Conversation. */
export type UseConversation = SnapshotSelectorHook<ConversationSnapshot>
/** Selector hook over the registered Conversation View roster. */
export type UseConversationViews = SnapshotSelectorHook<readonly ViewTab[]>

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /**
     * Resident Conversation shell beneath its root-scoped grid cell.
     *
     * fork（corum, 0.1.5 适配）：本槽的运行时声明由壳 @corum/corum-ide-ui
     * （AppFrame 网格 leaf + renderSlot('conversation')）持有——与官方 0.1.5 的
     * `main.conversation`/`main`/ConversationPanel 层级体系**不同**：corum 壳保留
     * 自己的网格布局，未采用官方的 rightbar/main 抽屉架构。壳是反向依赖
     * （conversation 不依赖壳），故本包自身类型闭包看不到壳的 SlotMap 行，
     * `PropsRuntime<'conversation'>` 会因 SlotMap 未声明而报 TS2344。此处照
     * corum-ide-statusbar-ui/src/client/statusbar-slot.ts 的先例**只补类型闭合、
     * 不改运行时**：重声明与壳一致的契约（single / session-maybe / owner 空
     * 接口 ConvOwnerProps——与壳 @corum/corum-ide-ui 的 ConvOwnerProps{} 同名
     * 空接口，结构等价）。运行时 owner 由壳 ConvOwnerProps{} 合并，零运行时耦合。
     */
    'conversation': { kind: 'single'; scope: 'session-maybe'; owner: ConvOwnerProps }
    /** Strict per-Session Conversation body. */
    'conversation.session': { kind: 'single'; scope: 'session' }
    // CORUM-PATCH(P2, 2026-09-30)：会话顶栏的宿主从「对话区 leaf 内的顶栏卡片」
    // 搬到**统一标题栏的会话段**——原 `conversation.session.header` 行随之退役。
    // 声明权归带子的 occupant（@corum/corum-ui-titlebar 的 `corum.titlebar` 条目），
    // 本包只作 occupant；此处补类型闭合（与那份声明**逐字一致**：TS 接口合并要求
    // 相同的属性类型）。同时退役 `conversation.session.header.lineage`（官方
    // ui-subagent 往它注册的子代理下拉；本改版仍刻意不渲染它，且该包在 IDE 组合里
    // 因缺 `uiWorkspace` 服务而永久 pending，注册从未发生）。
    /** corum 统一标题栏的会话段：面包屑 + 状态胶囊 + 轨迹（宿主 = 标题栏插件）。 */
    'corum.titlebar.session': { kind: 'single'; scope: 'session' }
    /** Title-adjacent Session actions in ascending order. */
    'conversation.session.header.actions': {
      kind: 'list'
      scope: 'session'
      owner: ConversationHeaderActionOwnerProps
    }
    /** Right-aligned Session utilities in ascending order. */
    'conversation.session.header.utilities': {
      kind: 'list'
      scope: 'session'
      owner: ConversationHeaderActionOwnerProps
    }
    /** Registered Conversation target Views, rendered one at a time. */
    'conversation.view': { kind: 'list'; scope: 'session'; owner: ConvViewOwnerProps }
    /** Selector-routed replacements for the current Session's resident composer. */
    'conversation.composer': { kind: 'chain'; scope: 'session'; owner: ComposerChainProps }
    /** Workspace picker shown by the blank-session Hero. */
    'conversation.hero.workspace': { kind: 'single'; scope: 'root'; owner: EmptyWorkspaceOwnerProps }
    /** Brand mark shown before the blank-session headline. */
    'conversation.hero.brand.mark': { kind: 'single'; scope: 'root'; owner: HeroBrandMarkOwnerProps }
    /** Agent-preset control staged for a New Session. */
    'conversation.hero.agentPreset': { kind: 'single'; scope: 'root'; owner: HeroAgentPresetOwnerProps }
    /** Full-width entries above the composer card. */
    'conversation.input.dock': { kind: 'list'; scope: 'session'; owner: InputZone }
    /** Floating entries rendered inside the resident composer card. */
    'conversation.input.overlay': { kind: 'list'; scope: 'session' }
    /** Ambient entries below the composer card. */
    'conversation.composer.dock': { kind: 'list'; scope: 'session' }
    /** Compact controls at the left of the composer tool row. */
    'conversation.input.left': { kind: 'list'; scope: 'session' }
    /** Compact controls before the composer submit action. */
    'conversation.input.right': { kind: 'list'; scope: 'session' }
    /** Resident composer body, including the no-Session inert state. */
    'conversation.composer.bar': { kind: 'single'; scope: 'session-maybe'; owner: ComposerBarOwnerProps }
    /** Optional draft-attachment rail and drop target. */
    'conversation.input.attachments': {
      kind: 'single'
      scope: 'session-maybe'
      owner: ComposerAttachmentsOwnerProps
    }
    /** Plan control inside the composer tool row. */
    'conversation.input.plan': { kind: 'single'; scope: 'session'; owner: InputControlOwnerProps }
    /** Model selector inside the composer tool row. */
    'conversation.input.model': { kind: 'single'; scope: 'session'; owner: InputControlOwnerProps }
  }

  interface GlobalStandardProps {
    /** Workspace selector supplied by the independently loaded Workspace UI. */
    useWorkspaces: SnapshotSelectorHook<WorkspaceSnapshot>
  }

  interface SessionStandardProps {
    /** Selector hook over target-neutral Conversation assembly. */
    useConversation: UseConversation
    /** Selector hook over the Session input machine. */
    useInput: SnapshotSelectorHook<InputState>
    /** Stable public input actions for this Session. */
    inputActions: InputActions
  }

  interface SessionMaybeStandardProps {
    /** Selector hook whose values are absent without a current Session. */
    useConversation: MaybeSnapshotSelectorHook<ConversationSnapshot>
    /** Input values are absent without a current Session. */
    useInput: MaybeSnapshotSelectorHook<InputState>
    /** Input actions are absent without a current Session. */
    inputActions: InputActions | undefined
  }
}

/** Owner share of the Hero agent-preset control. */
export interface HeroAgentPresetOwnerProps {
  /** Marker field: the occupant owns its roster and staged selection. */
  children?: never
}

/** Header actions derive their state from standard Session props. */
export interface ConversationHeaderActionOwnerProps {
  /** Marker field: entries receive no owner-specific values. */
  children?: never
}

/** Point-in-time owner values for composer extension entries. */
export interface InputZone {
  readonly session: SessionSnapshot
  readonly input: InputState
}

/** Conversation View entries obtain their data from registered standard hooks. */
export interface ConvViewOwnerProps {
  /** Focus request addressed to the selected View. */
  viewRequest: import('./views.ts').ConversationViewRequest | null
  /** Select a View and address one opaque focus identity to it. */
  openView: (view: string, focus: string) => void
  /** Acknowledge the current one-shot focus request. */
  completeViewRequest: () => void
}

/** Base props of one target-owned Conversation View entry. */
export type ConvViewProps = PropsRuntime<'conversation.view'>

/** Business callbacks injected into the resident Conversation shell. */
export interface ConversationInjected {
  /** Connect and open a blank Session in the selected Workspace. */
  selectWorkspace: (workspaceId: WorkspaceId) => Promise<void>
  /** Session-addressed composer block source, or the stable absent source. */
  hooks: { composerBlock: ObservableSnapshot<ComposerBlock | undefined> }
  emptyActions: {
    // 项目模式剥离（2026-09-26）：原 `listProjects` / `openProject` / `newProject`
    // 三个声明已随项目模式迁到闭源仓 Corum-Harness-Project 的
    // `@corum/corum-ide-project-ui`（那里提供项目模式的空态入口）。开源侧的空态
    // 只剩任务模式两枚。
    /** 进入某个任务泳道（切任务模式 + sessions.open）。 */
    openTask: (sessionId: string) => Promise<void>
    /** 新建任务并打开（切任务模式 + 起 task 泳道），返回新会话 id。
     *  cwd 省略 = 无工作区会话，由 host 分配独立目录（PR #153 最小移植）。
     *  profileId 缺省用内置 task profile；permission 缺省沿用全局默认档位。 */
    createTask: (options?: NewTaskOptions) => Promise<{ sessionId: string }>
    /** 新建任务（createTask 的无返回值形态，兼容既有调用）。 */
    newTask: (options?: NewTaskOptions) => Promise<void>
    /** 空态「直接对话」：把第一条消息投进刚建的会话（等输入机就绪 → 灌草稿 → 提交）。 */
    sendFirstMessage: (sessionId: string, text: string) => Promise<void>
    /** 可选的 Agent profile 列表（corumAgent.listProfiles，含各 Agent 默认模型）。 */
    listAgents: () => Promise<readonly AgentOption[]>
    /** 已配置的默认 Agent 预设 id（`agent-presets.default` settings；host 侧热更新生效）。
     *  未配置时返回 undefined——调用方回落列表第一项。空态新建任务表单用它初始化
     *  Agent 下拉的默认选中值。与 listAgents 同源（listProfiles RPC 顶层字段）。 */
    defaultAgentPreset: () => Promise<string | undefined>
    /** 可选模型目录（corumAgent.listModels，provider→models）。新建任务表单模型
     *  下拉的数据源：选定 Agent 后默认取该 Agent 的默认模型，用户仍可改。 */
    listModels: () => Promise<readonly ModelProviderOption[]>
    /** 含推理元数据的模型目录（session/modelCatalog，与 composer 模型选择器同源）。
     *  新建任务表单的「模型 + 推理等级」两级面板数据源：每个模型带 reasoning
     *  （efforts + defaultEffort）；无 reasoning 的模型（如部分第三方路由）不显示
     *  推理等级入口。 */
    listModelCatalog: () => Promise<{ default: NewTaskOptions['model']; groups: readonly ModelProviderGroup[] }>
    /** 可选的访问权限档位（corumAgent.listPermissionPresets，官方 preset 表）。
     *  返回含 `defaultPreset` 的整体值——默认档位取官方 defaultPreset（组合默认
     *  workspace-write），不能取列表首项（表首项恰是 read-only，最严档）。 */
    listPermissions: () => Promise<PermissionSelect>
    /** 选择工作目录（host directoryPicker Remote）；取消返回 null。 */
    pickDirectory: () => Promise<string | null>
    /** task 泳道会话的 Agent 显示名（设计稿副标语「由 X 执行」）；非 task 会话/查询失败返回 undefined。 */
    getTaskAgentName: (sessionId: string) => Promise<string | undefined>
    /** task 泳道会话的 Agent 名片信息（显示名 + 岗位 + 岗位维度）——对话起始页
     *  按专业方向定制推荐命令的数据源；非 task 会话/查询失败返回 undefined。 */
    getTaskAgentInfo: (sessionId: string) => Promise<TaskAgentInfo | undefined>
    /** task 泳道会话当前绑定的 Agent profileId（composer 可选 Agent chip 的选中值）；非 task 会话/查询失败返回 undefined。 */
    getTaskAgentProfileId: (sessionId: string) => Promise<string | undefined>
    /** 切换 task 泳道的 Agent（新会话界面 composer 可选 Agent chip）。blank 限定：
     *  泳道已开始（有 turn）时 host 拒绝（agent-preset/locked），调用方应 catch 呈现。 */
    selectTaskAgent: (sessionId: string, profileId: string) => Promise<void>
    /** 可切换的 Agent 预设目录（官方 `agentPresets/list`，含 corum profile 与官方 preset id）。 */
    listPresetOptions?: () => Promise<readonly { id: string; label?: string }[]>
    /** blank 会话切换 Agent 预设（官方 `agentPresets/select`，首条消息前可用）。 */
    selectAgentPreset?: (sessionId: string, presetId: string) => Promise<void>
    /** 已注册的工作区列表（官方 ctx.workspaces 快照）——新建任务在**已有列表里选**。 */
    listWorkspaces: () => Promise<readonly WorkspaceOption[]>
    /** 侧栏工作区焦点源（由壳经 cordis `sidebarWorkspaceFocus` 提供；缺面时返回 null = 无焦点 S1c 可选态）。 */
    getWorkspaceFocus?: () => WorkspaceFocusSource | null
    /** blank 会话（首条消息前）切换工作区归属：按目标工作区（或 null = 无工作区）新建并迁移草稿、打开新会话。 */
    selectSessionWorkspace?: (
      sessionId: string,
      target: { workspaceId: string } | { path: string } | null,
    ) => Promise<void>
  }
  /**
   * 会话内提示词润色（corumAgent/polishConversation）：结合当前 session 最近
   * 若干条「user 提问 + AI 最终输出」（不含 reasoning/tool），把草稿改写成
   * Agent 能充分理解意图、良好衔接任务的输入。意图自动判断（推进/新问题/BUG）。
   */
  polishDraft: (sessionId: string, text: string) => Promise<string>
  /** 无会话空态草稿润色（无对话历史，history: []），供 EmptyStateHero 的 sparkle 调用。 */
  polishPrompt?: ((text: string) => Promise<string>) | undefined
  /**
   * fork（corum）：提示词中英互译（corumAgent/translatePrompt，中文→英文 / 英文→
   * 中文 / 其它→中文，方向自动判定），供 InputBar 的翻译按钮调用——与 `polishDraft`
   * 同型下发（owner 提供 RPC 面，occupant 不反向依赖 RPC）。
   */
  translateDraft?: (text: string) => Promise<string>
  /**
   * 「新建对话」信号面（侧栏顶部主入口 / ⌘N → 空态联动）。实现桥到 ctx.layout 的
   * 服务层（监听者集 + pending 标记）：已挂载时 onOpen 监听者被直推；未挂载（在会话
   * 视图）时 consumePending 在挂载时认领标记。空态收到信号后**聚焦居中输入框**
   * （候选38：不再有「新建任务」表单那条导航）。原 CustomEvent 桥已退役。
   */
  newTaskForm: {
    /** 订阅「新建对话」信号（EmptyStateHero 挂载期）。返回退订函数。 */
    onOpen: (listener: () => void) => () => void
    /** 认领 pending 的打开标记（EmptyStateHero 挂载时调一次）。 */
    consumePending: () => boolean
  }
}

export interface AgentOption {
  id: string
  /** 显示名（nickname 优先，其次 title/id）。 */
  name: string
  /** 该 Agent 的默认模型（profile.model）——选定 Agent 后模型下拉默认选中它。 */
  defaultModel?: { provider: string; model: string; reasoningEffort?: string }
  /** 目录来源（2026-09-02 并列展示）：'corum' = corum Agent；'official' = 官方
   *  四模式（cordis/minimal/ptc/standard，模型跟随部署默认）。下拉按此分组标注。 */
  source?: 'corum' | 'official'
  /** 信任级（corum profile.trust）：'system' = Corum 内置（25 个行业预置 +
   *  PM/Task 兜底）；'user' = 用户自定义。official preset 恒为 system 但其分组
   *  由 source 决定（「通用」组），分组判断先看 source、corum 内再看 trust。 */
  trust?: 'system' | 'user'
  /** 岗位 / 职位（corum profile.title；official preset 无）。 */
  title?: string
  /** 岗位维度（corum profile.dimension：研发/产品/设计/市场/自媒体/创作；official 无）。 */
  dimension?: string
}

/** task 泳道 Agent 的名片信息（对话起始页按专业方向定制推荐命令）。 */
export interface TaskAgentInfo {
  /** 显示名（nickname 优先，其次 title/id）。 */
  name: string
  /** 岗位 / 职位（corum profile.title；official preset 无）。 */
  title?: string
  /** 岗位维度（corum profile.dimension；official preset 无 → 推荐命令回退通用集）。 */
  dimension?: string
}

/** 模型目录里的一个 provider（corumAgent.listModels 投影）。 */
export interface ModelProviderOption {
  id: string
  name: string
  models: readonly { id: string; name: string }[]
}

/** 一个推理档位（session/modelCatalog 投影的 adapter-owned effort）。 */
export interface ModelEffortOption {
  id: string
  name: string
  description?: string
}
/** 一个模型的推理元数据（可选档位 + provider 默认档）。 */
export interface ModelReasoningInfo {
  efforts: readonly ModelEffortOption[]
  defaultEffort?: string
}
/** 含推理元数据的一个模型（session/modelCatalog 投影）。 */
export interface ModelCatalogModelOption {
  id: string
  name: string
  reasoning?: ModelReasoningInfo
}
/** 含推理元数据的模型 provider 分组（session/modelCatalog 投影）。 */
export interface ModelProviderGroup {
  id: string
  name: string
  models: readonly ModelCatalogModelOption[]
}

/** 新建任务表单的一个访问权限档位（官方 permissionPresets 预设表投影）。 */
export interface PermissionOption {
  /** 档位 id（= 官方 preset key：read-only / workspace-write / danger-full-access）。 */
  id: string
  /** 官方配置的显示名（未配置时回落到 preset key）。 */
  name: string
  /** 官方配置的一句话说明。 */
  description?: string
}

/** 权限档位选择器的整体值：可选档位 + 官方默认档位。 */
export interface PermissionSelect {
  presets: readonly PermissionOption[]
  /** 官方 defaultPreset（组合默认 = workspace-write）。 */
  defaultPreset: string
}

/** 新建任务表单的提交参数。 */
/** 新建任务表单的一个工作区选项（官方 ctx.workspaces 快照投影）。 */
export interface WorkspaceOption {
  id: string
  /** 显示名（官方 title）。 */
  title: string
  /** 绝对目录路径。 */
  path: string
}

/** 侧栏工作区焦点订阅源（窄能力面，`getSnapshot` 返回工作区 id 原始值或 undefined，保证引用稳定）。 */
export interface WorkspaceFocusSource {
  readonly getSnapshot: () => string | undefined
  readonly subscribe: (listener: () => void) => () => void
}

export interface NewTaskOptions {
  /** 工作目录；省略 = 无工作区会话，由 host 为本会话分配独立目录。 */
  cwd?: string
  /** Agent profile id（缺省用内置 task profile）。 */
  profileId?: string
  /** 访问权限档位 id（缺省沿用全局默认）。 */
  permission?: string
  /** 覆盖模型（缺省用 Agent profile 的默认模型）。 */
  model?: { provider: string; model: string; reasoningEffort?: string }
}

/** Business callbacks injected into the strict Session body. */
export interface ConversationSessionInjected {
  /** Package-owned View roster source bound only for the Conversation body. */
  readonly hooks: { readonly conversationViews: ObservableSnapshot<readonly ViewTab[]> }
  /** Bind input draft persistence to the Session-owned store instance. */
  bindDraftMirror: (write: (text: string) => void) => () => void
  /** Select and activate one View while addressing an opaque focus request to it. */
  openView: (view: string, focus: string) => void
  /**
   * fork（corum, 2026-11-22）：「选中→询问 AI」浮条点击回调。
   *
   * 接收用户在主会话区 prose 内选中的文本片段，创建/复用咨询会话并 setDraft。
   * `undefined` 当 layout 不具备 openSplitPane 能力（浮条不挂载）。
   * @param quote - 选中的会话片段文本（未截断，helper 内部截断）。
   */
  askAi?: (quote: string) => void
  /**
   * fork（corum, 2026-11-23）：分栏右栏目标 sessionId 的延迟读取。
   *
   * 浮条 scope 检查时调用：选区所在 embedded 的 `data-embedded-session`
   * === 此值时排除（不在右栏会话内弹浮条）。未开分栏时返回 undefined。
   * `undefined`（能力不具备）等同未开分栏，embedded 全部放行。
   */
  rightPaneSessionId?: () => string | undefined
}

/** Business callbacks injected into the strict Session header. */
export interface ConversationSessionHeaderInjected {
  /** Select a Session through the Session Controller. */
  open: (sessionId: SessionId) => void
}

/** Owner share of the resident composer bar. */
export interface ComposerBarOwnerProps {
  /** Hero uses centered placement; composer uses the active bottom placement. */
  variant: 'hero' | 'composer'
  /**
   * 空态角封与紧凑工具排（blank 会话的居中输入框）：画币 34 + 徽轨（无轮步字、
   * 不可点），隐藏 Git/左右业务槽，输入卡固定 720×112 r0，不加 data-seal-visible
   * 的 26px padding-top。会话激活态不传。
   */
  heroSeal?: boolean
  /** A feature-owned reason that makes message input inert while leaving model selection live. */
  blocked?: { readonly reason: string }
  /** Lock all message actions while preserving the resident composer surface. */
  disabled?: boolean
  /** Whether the shared Workspace picker is expanded. */
  workspacePickerOpen?: boolean
  /** Open the Workspace picker from the inert composer surface. */
  onRequestWorkspace?: () => void
  placeholder?: string
  /** Optional content rendered above the composer surface. */
  accessory?: ReactNode
  /** fork（corum）：工具栏左侧前导内容（Agent 选择下拉），渲染在
   * 访问模式选择器之后、`conversation.input.left` 槽之前。官方 0.1.3 删除了
   * leftItems owner prop，corum 以此增量字段保留工具栏内定制（不改官方字段）。
   *  注：AI 润色按钮**不在**此处——设计稿唯一入口是输入区右上角的 sparkle
   *  （InputBar 自渲染），润色实现经下方 `polishDraft` 下发（2026-09-09 去重）。
   *  翻译按钮与润色同位（输入区右上角，sparkle 旁），实现经 `translateDraft` 下发。 */
  toolbarLeading?: ReactNode
  /** fork（corum）：会话内提示词润色（corumAgent/polishConversation + 最近 6 条
   *  user/AI 最终输出），供 InputBar 的 sparkle 按钮调用——设计稿里润色只有这一个
   *  入口，实现由 owner（ConversationRoot）下发，避免 occupant 反向依赖 RPC 面。 */
  polishDraft?: (sessionId: string, text: string) => Promise<string>
  /** 无会话 / 草稿态提示词润色（不依赖 sessionId，history 传空数组）。 */
  polishDraftText?: ((text: string) => Promise<string>) | undefined
  /** fork（corum）：提示词中英互译（corumAgent/translatePrompt，方向自动判定），
   *  供 InputBar 的翻译按钮调用（与 polishDraft 同型下发）。 */
  translateDraft?: ((text: string) => Promise<string>) | undefined
}

/** Package-private operations injected into the resident composer bar. */
export interface ComposerBarInjected {
  keyboard: ComposerKeyboard | undefined
  addFiles: ((files: readonly File[]) => string | null) | undefined
  removeAttachment: ((id: DraftAttachmentId) => void) | undefined
  resolveDraftAttachments: ((ids: readonly DraftAttachmentId[]) => readonly ComposerAttachment[]) | undefined
  /** Restart one failed file upload; absent without a session. */
  retryFileUpload: ((id: DraftAttachmentId) => void) | undefined
  resolveSubmitMode: (
    running: boolean,
    gesture: ComposerSubmitGesture,
    steeringAvailable: boolean,
  ) => InputSubmitMode
  toggleCommandMenu: ((selection: EditSelection) => void) | undefined
  /** 「+」菜单二级数据源：拉取当前会话可见的真实技能列表（官方 skills/list RPC）。 */
  listSkills?: (() => Promise<readonly { name: string; description?: string }[]>) | undefined
  /** 「+」菜单：打开官方技能候选面板（inputTriggers.toggleSource('skill')）。 */
  openSkillMenu?: (() => void) | undefined
  /**
   * 停止当前 turn。
   *
   * fork（corum）2026-11-17（**N3**）：新增可选 `mode`。当会话还有在跑的子会话时，
   * 输入框会先问用户要哪种停止（两段语义，用户拍板）：
   *   · `'graceful'` —— 只停子会话，**不**停父 turn，让编排自然 settle 后主 Agent
   *     继续做收尾汇总（「收尾后停止」）；
   *   · `'hard'`（缺省）—— 停父 turn + 停所有在跑子会话，不产出收尾报告。
   */
  stop: ((mode?: 'hard' | 'graceful') => void) | undefined
  /**
   * fork（corum）2026-11-17（**N3**）：当前会话**还在跑**的子会话数量（同步读，无 I/O）。
   *
   * 输入框用它决定点「停止」时要不要先问用户（两段语义）。缺省（未接线 / 极简壳）
   * 时按 0 处理 ⇒ 行为与旧版完全一致（直接 cancel 父 turn）。
   */
  subagentChildrenCount?: (() => number) | undefined
  command: ((line: string) => Promise<boolean>) | undefined
  /**
   * 访问权限档位目录（`corumAgent/listPermissionPresets` 的进程级 preset 表）。
   *
   * rc3（2026-10-29 实测）：会话级 `permissions` 投影**只带 `currentValue`**，
   * 档位表搬到了进程级目录。composer 的访问模式胶囊要从这里取可切换项——
   * 只读投影会把 `options` 读成 `undefined` 并抛 `undefined.find`，整个
   * `conversation.composer.bar` 被槽错误边界吞掉。缺省（取值失败）时胶囊回落
   * 为「只显示当前档」。
   */
  permissionPresets: (() => Promise<PermissionSelect>) | undefined
  /**
   * 清掉当前 info 级提示（用户 2026-11-12：「出现一行无法消除的小字」）。
   *
   * info 提示是**常驻**灰字，必须能被用户关掉、也必须自己过期；错误级仍走 Toast。
   * 放在 injected 面（不是 `hooks` 里）：`hooks` 子对象是 observable 座，会被
   * InjectFace 折成 `useXxx` 钩子，普通回调放进去拿不到。
   */
  dismissNotice?: (() => void) | undefined
  /**
   * fork（corum）2026-11-21：后台连接状态（官方 `connection.state` 源，可选）。
   *
   * 可选：只装 conversation 极简壳 / 测试台没有 connection 服务时缺席，输入区
   * 按「连接正常」处理（= 旧行为）。接上时组件侧得到 `useConnectionState`。
   */
  hooks: {
    /** Live per-draft upload states for file-kind drafts. */
    fileUploads: ObservableSnapshot<DraftFileUploads>
    notices: ObservableSnapshot<InputNotice | null>
    lexicon: ObservableSnapshot<ReadonlyMap<'/' | '@', readonly string[]>>
    menuLauncher: ObservableSnapshot<string | null>
    /**
     * fork（corum）2026-11-21：连接生命周期（`connected` / `connecting` /
     * `disconnected`）。host 在运行中死掉时 `running` 仍是 durable snapshot 的值，
     * 输入区必须能看出「后台不在了」，否则会锁在「停止生成」还一直打同一条死连接。
     */
    connectionState?: ObservableSnapshot<ConnectionState | undefined>
  }
}

/** Owner share of the named plan and model controls. */
export interface InputControlOwnerProps {
  /** Whether the composer currently refuses interaction. */
  locked: boolean
}

/** Full props of the resident composer bar. */
export type ComposerBarProps =
  PropsRuntime<'conversation.composer.bar'>
  & PropsRenderSlots<
    | 'conversation.input.attachments' | 'conversation.input.overlay'
    | 'conversation.input.left' | 'conversation.input.plan'
    | 'conversation.input.right' | 'conversation.input.model'
    | 'conversation.composer.dock'
  >
  & InjectFace<ComposerBarInjected>
  & PropsLocale<'conversation'>

/** Owner values used to elect a composer takeover. */
export interface ComposerChainProps {
  /** Current Session identity used by temporary business-owned entries. */
  sessionId: SessionId | undefined
  /** Current Session lifecycle state, absent without a selected Session. */
  session: SessionSnapshot | undefined
  /** Effective business-owned interaction awaiting the user in this Session. */
  pendingInteraction: SessionPendingInteraction | undefined
}

/** Presentation props supplied to the blank-session brand mark. */
export interface HeroBrandMarkOwnerProps {
  /** Requested square edge in pixels. */
  size: number
  /** Host class preserving the surrounding mark geometry. */
  className?: string | undefined
}

/**
 * 外壳级 owner props（2026-11-19「外壳对齐轮」）：只读外壳。
 *
 * 分栏的第二实例化视图（EmbeddedConversation）渲染的就是这个 occupant，它需要
 * 一条「同会话双开 / 查看子会话」时不可输入的形态。放 owner props 而不是放
 * session scope 数据：只读与否是**渲染方**的决定，与是哪条会话无关。
 *
 * ⚠️ 不走 SlotMap 的 owner 声明（`ConvOwnerProps`）：那条声明由壳
 * @corum/corum-ide-ui 持有一份空接口镜像，两侧必须逐字等价（见上方 ConvOwnerProps
 * 注释里的 TS2717 约束）。这里直接并进 props 类型，运行时由 SlotView 的
 * ownerProps 透传（与 `conversation.composer.bar` 现有 ownerProps 同款机制：
 * renderEntry 里 `{...kit}{...injected}{...slotInjected.props}{...ownerProps}`，
 * ownerProps 最后展开、优先级最高）。
 */
export interface ConversationShellOwnerProps {
  /**
   * 只读外壳：不渲染输入区（composer 链 / 输入条 / 输入 dock 全部让位），
   * 改为一行提示。同会话双开与 mode='view' 的子会话查看用它。
   */
  readOnly?: boolean
  /**
   * 只读提示文案覆盖。缺省「与左栏同一会话，输入请在左栏」只适用于同会话双开；
   * 查看**另一个**会话（子 Agent）时由渲染方传入自己的措辞。
   */
  hintText?: string
}

/** Full props of the resident optional-Session Conversation shell. */
export type ConversationSlotProps =
  PropsRuntime<'conversation'>
  & PropsRenderSlots<
    | 'conversation.session'
    | 'conversation.composer' | 'conversation.composer.bar'
    | 'conversation.input.dock'
    | 'conversation.hero.brand.mark'
    | 'conversation.hero.workspace'
    | 'conversation.hero.agentPreset'
  >
  & InjectFace<ConversationInjected>
  & PropsLocale<'conversation'>
  & ConversationShellOwnerProps

/** Shared target-neutral Conversation store handle. */
export type ConversationStore = ReturnType<typeof createConversationStore>

/** Full props of the strict Session body. */
export type ConversationSessionSlotProps =
  PropsRuntime<'conversation.session'>
  & PropsRenderSlots<'conversation.view' | 'conversation.approval.stream'>
  & PropsStore<ConversationStore>
  & InjectFace<ConversationSessionInjected>

/** Full props of the unified-titlebar Session band (was: strict Session header). */
export type ConversationSessionHeaderSlotProps =
  PropsRuntime<'corum.titlebar.session'>
  & PropsRenderSlots<
    'conversation.session.header.actions'
    | 'conversation.session.header.utilities'
  >
  & InjectFace<ConversationSessionHeaderInjected>
  & PropsLocale<'conversation'>

/** Full props of the draft-attachment renderer. */
export type ComposerAttachmentsProps =
  PropsRuntime<'conversation.input.attachments'> & PropsLocale<'conversation'>

/** Owner share common to blank-session Workspace pickers. */
export interface EmptyWorkspaceOwnerProps {
  open: boolean
  anchorRef?: RefObject<HTMLElement>
  /** Currently selected Workspace, when available. */
  selectedId?: WorkspaceId | undefined
  onPick: (workspaceId: WorkspaceId) => void
  onClose: () => void
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /**
     * fork（corum）2026-11-11（issue #172）：会话流中的待审批卡片。
     *
     * 审批插件注册 occupant（读官方 `uiSession.sessionStatus` 的 `pendingInteraction`），
     * 会话壳在消息流与输入框之间渲染它 —— 审批不再以 overlay 姿态顶掉输入框。
     */
    'conversation.approval.stream': { kind: 'list'; scope: 'session' }
  }
}
