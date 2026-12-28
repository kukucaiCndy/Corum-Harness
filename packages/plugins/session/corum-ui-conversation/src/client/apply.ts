/** Registers the target-neutral Conversation assembly, shell, input, and docks. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import { createSnapshotStore, type BoundActions } from '@deepseek-ai/dsh-client-store'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
// Type-only service and declaration merges used by this assembly.
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { UiConversation } from './conversation/assembly.ts'
import { makeCorumRpcCall } from '@corum/corum-rpc-client/client'
import { isHostAllocatedSessionDir } from '@corum/corum-ui-base/client'
// C3b：corum-agent 跨域 RPC 契约——方法名常量 + args/result 类型（type-only；
// 服务端改 @Remote 方法名/参数时本文件编译期报错，而非运行时发现）。
// 项目模式剥离（2026-09-26）：`CORUM_PROJECT_METHODS` 与 project 侧 args/result
// （ListProjectsResult / OpenProjectArgs / OpenProjectByPathArgs）已随项目模式
// 迁到闭源仓的契约子路径，本文件不再引入。
import {
  CORUM_AGENT_METHODS,
  type CreateTaskAgentArgs, type CreateTaskAgentResult,
  type ListProfilesResult, type ListModelsResult, type ListPermissionPresetsResult,
  type ListTaskAgentsResult,
} from '@corum/corum-agent/contract'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
// C3a：侧栏模式写（openProject/newProject→project、openTask/newTask→task）收敛进
// IDE 壳 cordis 服务 ctx.layout.setSidebarMode（跨 bundle 单例）——原 ui-base
// window 全局 __corumSidebarMode 死写已退役（ui-base sidebar-mode.ts 随之删除）。
// 项目模式剥离（2026-09-26）后本插件只剩 'task' 一侧的写（'project' 由闭源
// `@corum/corum-ide-project-ui` 写；侧栏模式按钮本体仍由 corum-ide-sidebar-ui
// 两侧都提供）。
// 类型说明见下方 SidebarModeCapableLayout：本插件 inject 的 ctx.layout 类型来自
// 官方基座 dsh-client-ui-layout 的窄 ILayout（3 方法），corum IDE 壳的运行时
// LayoutController 是其超集（另含侧栏模式面）；用局部能力接口收窄，与 C3b 契约
// 同思路——编译期类型保障、零运行时改动、不强耦合 @corum/corum-ide-ui 包。
import type { ViewTab } from './contract/views.ts'
import type {
  ComposerBarInjected, ConversationInjected, ConversationSessionHeaderInjected,
  ConversationSessionInjected, DraftFileUploads, NewTaskOptions,
  PermissionSelect as PermissionPresetCatalog, WorkspaceFocusSource,
} from './contract/slots.ts'
import type { InputNotice } from './contract/input.ts'
import { createConversationStore, readConversationViewPreference } from './stores.ts'
import { ConversationController, UnsupportedImageMediaTypeError } from './service.ts'
import type { IConversation } from './service.ts'
import { ComposerBlockRegistry } from './input/blocks.ts'
import type { ComposerBlock } from './contract/composer-blocks.ts'
import { InputHub } from './input/hub.ts'
import { ComposerSubmissionPolicy } from './input/submission-policy.ts'
import { queueDockEntry } from './queue/QueueDock.tsx'
import { goalDockEntry } from './goal/GoalDock.tsx'
import { EnterBehaviorRow } from './settings/EnterBehaviorRow.tsx'
import type { EnterBehaviorRowInjected } from './settings/EnterBehaviorRow.tsx'
import { ConversationRoot } from './skeleton/ConversationRoot.tsx'
import { ConversationSession, ConversationSessionHeader } from './skeleton/ConversationSession.tsx'
import { InputBar } from './skeleton/InputBar.tsx'
import { EmbeddedConversation, useMainSessionId, scopedSlotComponents, embeddedSessions, type ConversationEmbedService } from './embedded.tsx'
// 嵌入视图包裹层的全局样式（类名是 embedded.tsx 的裸字符串，非 CSS Modules）。
// 这份样式承载「确定高度 flex 列」契约——缺它则内部分栏会话不能滚动、composer
// 沉到视口外（2026-11-23 布局修复轮）。经 build 第三步 corum-inline-css 注入（红线 6）。
import './embedded.css'
import {
  splitPaneChatLayout, askAiAboutSelection, getSplitPaneSessionId, setDraftForSession,
} from './chat-assistant.ts'
import { todoDockEntry } from './skeleton/TodoPanel.tsx'
import { resolveActiveView } from './view-selection.ts'
import { en, NS, zh, type ConversationKey } from './locales.ts'
import { CONVERSATION_SETTINGS_NAMESPACE, type ConversationSettings } from '../submission-settings.ts'
// corumNavigation is now provided by the standalone @corum/corum-ui-navigation
// plugin (2026-10-31 circular-dependency fix). This plugin injects it instead
// of providing it, breaking the layout↔corumNavigation activation cycle.
// The navigation service implementation remains exported from this package
// (see index.ts → corum-navigation.ts) for the standalone plugin to import.

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Conversation shell, composer, queue, and dock copy. */
    conversation: ConversationKey
  }
}

// 红线 1：conversationEmbed 服务暴露 EmbeddedConversation + useMainSessionId 给
// 其他 bundle（corum-ui-split-pane），替代跨 bundle 运行时 import（dsh 内联会导致
// duplicate factory）。cordis provide 保证跨 bundle 单例。
declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Embedded conversation view service (split-pane consumer). */
    conversationEmbed: ConversationEmbedService
  }
}

/** Services required by the Conversation plugin. */
export const inject = [
  // fork（corum）：移除 'uiWorkspace'——kkc IDE 禁用官方 ui-workspace（uiWorkspace 服务
  // 不存在），工作区导航由 corum 侧栏自研。uiWorkspace 改 ctx.get 可选获取 + 降级。
  // fork（corum 修正 2026-09-07）：'fileUpload' 必须保留——官方 0.1.3 把它作为必需
  // inject，createDrafts→beginFileUpload 链经 ctx.fileUpload.upload 真上传（此前按
  // 「空态操作卡不需上传」的旧假设误删，导致文件附件上传 fail，CDP 实测抓出）。
  // workspaces 补回：空态操作卡「打开目录」需要 ctx.workspaces.create（2026-08-30）。
  //
  // ⚠️ 2026-10-31 循环依赖修复：'layout' 从硬 inject 移除。
  // layout 只在用户 action（setSidebarMode）和 newTaskForm（gridActions）的**回调**
  // 里用——这些都在 apply() 之后、用户交互/事件触发时才执行，不参与激活判定。
  // 原硬 inject 'layout' + ide-shell 硬 inject 'corumNavigation'（当时由本插件
  // apply() 提供）构成 layout↔corumNavigation 激活循环 ⇒ 23 插件 pending。
  // 修法：① corumNavigation 拆到独立 @corum/corum-ui-navigation 插件（只 inject
  // sessions，无 layout 依赖）⇒ 先激活；② ide-shell 拿到 corumNavigation ⇒ 激活
  // ⇒ 提供 layout；③ 本插件 inject corumNavigation（已由独立插件提供）+ 下面其余
  // 服务 ⇒ 激活。layout 回调里改用 ctx.get('layout') 延迟取（见 sidebarModeLayout
  // / newTaskForm），不再硬要求激活时 layout 已存在。
  'slots', 'sessions', 'fileUpload', 'uiSession', 'locale', 'configForms', 'workspaces', 'corumNavigation',
  // P2-3（2026-09-09 复核补齐）：空态操作卡 2 处 ctx.get('connection')（RPC 桥 /
  // 润色 RPC）此前未声明 inject——红线 4 违规，补齐后由 cordis 保证激活时序。
  'connection',
  // 红线 1：EmbeddedConversation（分栏会话视图）需要 renderer 的 SessionScopeOverride /
  // SlotView / useScopeBinding 组件——经 uiRenderer cordis 服务拿组件引用，不做跨 bundle
  // 运行时 import（dsh 内联会导致 duplicate factory）。uiRenderer 由 renderer 插件 provide，
  // inject 声明保证 renderer 先于本插件激活。
  'uiRenderer',
]

/** Conversation runtime configuration. */
export interface Config {
  /** Maximum generic-file uploads allowed to run concurrently in browser Workers. */
  maxConcurrentFileUploads?: number
}

/** Validated Conversation runtime configuration. */
export const Config: z<Config> = z.object({
  maxConcurrentFileUploads: z.natural().min(1).default(2),
})

// Stable no-session sources keep the renderer's observable-hook cache and
// hook order unchanged across current-Session transitions.
const ABSENT_NOTICES = {
  getSnapshot: (): InputNotice | null => null,
  subscribe: () => () => {},
}
const ABSENT_BLOCK = {
  getSnapshot: (): ComposerBlock | undefined => undefined,
  subscribe: () => () => {},
}
const EMPTY_LEXICON: ReadonlyMap<'/' | '@', readonly string[]> = new Map()
const ABSENT_LEXICON = {
  getSnapshot: () => EMPTY_LEXICON,
  subscribe: () => () => {},
}
const ABSENT_MENU_LAUNCHER = {
  getSnapshot: (): string | null => null,
  subscribe: () => () => {},
}
const EMPTY_FILE_UPLOADS: DraftFileUploads = {}
const ABSENT_FILE_UPLOADS = {
  getSnapshot: () => EMPTY_FILE_UPLOADS,
  subscribe: () => () => {},
}

interface WorkspaceNavigation {
  connectWorkspace(
    workspaceId: Parameters<ConversationInjected['selectWorkspace']>[0],
  ): Promise<SessionId>
}

/** 侧栏模式（design mode-switch：任务=默认 / 项目）。 */
type SidebarMode = 'task' | 'project'

/**
 * ctx.layout 的侧栏模式能力面（corum IDE 壳 LayoutController 提供，超出官方
 * 基座窄 ILayout 的部分）。cordis 服务跨 bundle 单例（实证 .dbg/cordis-
 * singleton-probe.md），本插件经它写模式，侧栏骨架（corum-ide-sidebar-ui）
 * 经同一服务读——空态操作卡与侧栏 tab 由此联动。
 *
 * ⚠️ 2026-10-31 循环依赖修复：'layout' 从硬 inject 移除（见 inject 注释）。
 * 本函数只在用户 action 回调里调用（openTask/newTask），不在 apply() 同步路径。
 * 用 ctx.get('layout') 延迟取——回调执行时 ide-shell 已激活（corumNavigation
 * 先激活打破循环），layout 一定已 provide。
 */
interface SidebarModeCapableLayout {
  setSidebarMode(mode: SidebarMode): void
}

/**
 * 取 ctx.layout 的侧栏模式面（延迟获取；回调执行时 layout 已由壳提供）。
 *
 * **能力探测**（红线 3：别把「壳有 layout」当成「layout 有这个面」）：
 * ide-shell 的 layout 有 `setSidebarMode`，而 celer 的固定块骨架（`celer-layout.ts`）
 * 没有侧栏 tab 这回事。2026-12-26 Windows 实测：从空态直接发消息（empty-hero
 * `createTask`）会在这句抛 `TypeError: sidebarModeLayout(...).setSidebarMode is not a
 * function` —— 会话建不出来，整个「新会话」入口在 celer 下是坏的。
 * 缺面时返回 no-op（侧栏高亮是视觉联动，不阻断建会话）。
 */
function sidebarModeLayout(ctx: Context): SidebarModeCapableLayout {
  const layout = ctx.get('layout') as { setSidebarMode?: unknown } | undefined
  if (layout === undefined || typeof layout.setSidebarMode !== 'function') {
    // 壳没有侧栏模式（celer）/ layout 还没装配：fail-soft 而非 crash。
    return { setSidebarMode() { /* shell has no sidebar mode face */ } }
  }
  return layout as unknown as SidebarModeCapableLayout
}

/** 侧栏工作区焦点的局部窄能力接口（celer 壳在根同步 apply 里 provide）。 */
interface SidebarWorkspaceFocusCapable {
  getFocusedWorkspaceId(): string | undefined
  subscribe?(listener: () => void): () => void
}

/**
 * 回调期延迟取 `sidebarWorkspaceFocus`（红线 3 能力探测 + 红线 4 可选 `false` 口径）。
 * **不**写进本包 `inject` 数组：IDE 壳（`cordis.ide.patch.yml`）不 provide 该服务，
 * 硬 inject 会让本包永久 pending；缺面时返回 undefined（消费方按无焦点 S1c 处理）。
 */
function sidebarWorkspaceFocusCapable(ctx: Context): SidebarWorkspaceFocusCapable | undefined {
  try {
    const svc = ctx.get('sidebarWorkspaceFocus', false) as
      | { getFocusedWorkspaceId?: unknown; subscribe?: unknown }
      | undefined
    if (svc === undefined || svc === null || typeof svc.getFocusedWorkspaceId !== 'function') return undefined
    return svc as SidebarWorkspaceFocusCapable
  } catch {
    return undefined
  }
}

/** Resolve the session-scoped Conversation action face, failing loud. */
function scopedConversation(sessions: ISessions, id: SessionId): IConversation {
  const scoped = sessions.scope(id)
  if (scoped === undefined) throw new Error(`ui-conversation: session "${id}" resolved no scope`)
  const conversation = scoped.get('conversation')
  if (conversation === undefined) {
    throw new Error('ui-conversation: conversation service unavailable through the session scope')
  }
  return conversation
}

/** Resolve package-internal attachment operations from the public service. */
function concreteConversation(ctx: Context): ConversationController {
  const conversation = ctx.get('conversation') as ConversationController | undefined
  if (conversation === undefined) throw new Error('ui-conversation: conversation service unavailable')
  return conversation
}

/**
 * Mount the Conversation core and target-neutral presentation.
 * @param ctx - Client root context.
 */
export function apply(ctx: Context, config: Config = Config({})): void {
  const sessions = ctx.sessions
  // corumNavigation is now provided by the standalone @corum/corum-ui-navigation
  // plugin (inject 'sessions' only, no layout dependency). This plugin injects
  // it (see the inject array above) — cordis guarantees it is activated before
  // this apply() runs. The old applyCorumSessionNavigation(ctx) call was removed
  // to break the layout↔corumNavigation activation cycle (2026-10-31).
  const corumNavigation = ctx.corumNavigation
  const slots = ctx.slots
  // Schemastery's field default is materialized before Cordis calls apply.
  const maxConcurrentFileUploads = config.maxConcurrentFileUploads as number
  // fork（corum）：uiWorkspace 在 kkc IDE 不存在（已禁 ui-workspace）——可选获取，undefined
  // 时 selectWorkspace 降级为抛错（kkc 用侧栏自研工作区导航，不经此入口）。
  const workspaceNavigation = ctx.get('uiWorkspace') as unknown as WorkspaceNavigation | undefined
  const uiConversation = new UiConversation(ctx, sessions)

  // 红线 1：从 uiRenderer 服务拿 renderer 的 scoped-slot 组件引用（SessionScopeOverride /
  // SlotView / useScopeBinding），写入 embedded.tsx 的模块级 ref。EmbeddedConversation 与
  // useMainSessionId 在渲染时读此 ref——渲染必在 apply 之后，故 ref 已挂。
  // uiRenderer 在 inject 声明里（硬依赖），apply 同步路径取值安全。不做跨 bundle 运行时
  // import（dsh 内联会导致 duplicate factory registration）。
  const uiRenderer = ctx.get('uiRenderer') as
    | {
        SessionScopeOverride: (props: { sessionId: string; children: import('react').ReactNode }) => import('react').ReactNode
        SlotView: (props: { slotKey: string; ownerProps?: object; opts?: object | undefined }) => import('react').ReactNode
        useScopeBinding: () => { key: string | undefined }
      }
    | undefined
  if (uiRenderer !== undefined) {
    scopedSlotComponents.current = uiRenderer
  }

  // 分栏迷你头标题（2026-11-23 布局修复轮）：EmbeddedMiniHeader 从 sessions 快照
  // 读 displayTitle（照 corum-ui-split-pane 的 readDisplayTitle 先例），而不是显示
  // 裸 sessionId。sessions 在 inject 声明里（硬依赖，apply 上方已取到 ctx.sessions），
  // 写入 embedded.tsx 的模块级 ref 供渲染时读。读不到时回落短 id（见 readEmbeddedTitle）。
  embeddedSessions.current = sessions

  // 红线 1：provide conversationEmbed 服务——暴露 EmbeddedConversation + useMainSessionId
  // 给其他 bundle（corum-ui-split-pane），替代跨 bundle 运行时 import。cordis provide
  // 保证跨 bundle 单例（reflect.store 天然单例）。
  // useMainSessionId 是 React hook——消费方在自己的组件函数内调（组件渲染在 renderer
  // React 树里，renderer 的 scope context 已在上层）。这里只暴露函数引用。
  ctx.provide('conversationEmbed', {
    EmbeddedConversation,
    useMainSessionId,
  } satisfies ConversationEmbedService)

  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-conversation: dictionaries')
  const t = ctx.locale.bind(NS)
  const conversationStore = createConversationStore()
  const submissionPolicy = new ComposerSubmissionPolicy(
    ctx.configForms.get<ConversationSettings>(CONVERSATION_SETTINGS_NAMESPACE),
  )

  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item',
    id: 'composer-enter',
    order: 20,
    locale: NS,
    inject: (): EnterBehaviorRowInjected => ({
      hooks: { busyEnter: submissionPolicy.busyEnter },
      setBusyEnter: (behavior) => { submissionPolicy.setBusyEnter(behavior) },
    }),
  }, EnterBehaviorRow))

  const viewTabs = (): ViewTab[] => {
    const tabs: ViewTab[] = []
    for (const entry of slots.entries('conversation.view')) {
      /* v8 ignore next -- list registration validates id at load. */
      if (entry.options.id === undefined) continue
      tabs.push({
        id: entry.options.id,
        label: resolveSlotLabel(entry.options.label) ?? entry.options.id,
      })
    }
    return tabs
  }
  const activateView = (sessionId: SessionId, preferred: string | null): void => {
    const active = resolveActiveView(viewTabs(), preferred)
    if (active !== undefined) uiConversation.binding(sessionId).activate(active.id)
  }
  const restoreView = (sessionId: SessionId): void => {
    activateView(sessionId, readConversationViewPreference(sessionId))
  }
  const restoreCurrentView = (): void => {
    const sessionId = corumNavigation.selection.getSnapshot().sessionId
    if (sessionId !== undefined && sessions.binding(sessionId) !== undefined) {
      restoreView(sessionId)
    }
  }
  const conversationViews = createSnapshotStore<readonly ViewTab[]>(viewTabs())
  const refreshViews = (): void => {
    const current = conversationViews.getSnapshot()
    const next = viewTabs()
    const unchanged = current.length === next.length
      && current.every((tab, index) => {
        const candidate = next.at(index)
        return candidate !== undefined && tab.id === candidate.id && tab.label === candidate.label
      })
    if (!unchanged) conversationViews.set(next)
    restoreCurrentView()
  }
  ctx.effect(() => {
    let currentSessionId = corumNavigation.selection.getSnapshot().sessionId
    const disposeViews = slots.subscribe('conversation.view', refreshViews)
    const disposeLocale = ctx.locale.subscribe(refreshViews)
    const disposeCurrent = corumNavigation.selection.subscribe(() => {
      const nextSessionId = corumNavigation.selection.getSnapshot().sessionId
      if (nextSessionId === currentSessionId) return
      currentSessionId = nextSessionId
      restoreCurrentView()
    })
    return () => {
      disposeCurrent()
      disposeLocale()
      disposeViews()
    }
  }, 'ui-conversation: View selection')

  const inputHub = new InputHub(ctx, t)
  const composerBlocks = new ComposerBlockRegistry()

  // Conversation assembly and input share the Session binding lifecycle. The
  // source roster is installed before any consuming Slot entry.
  ctx.uiSession.provide({
    hooks: ['conversation', 'input'],
    props: ['inputActions'],
    resolve: (binding) => {
      const shell = inputHub.shellFor(binding)
      const conversation = uiConversation.binding(binding)
      restoreView(binding.sessionId)
      return {
        hooks: {
          conversation: conversation.snapshot,
          input: shell.state,
        },
        props: { inputActions: shell.actions },
      }
    },
  })

  let polishTextRunner: ((text: string, sessionId?: string) => Promise<string>) | undefined

  const registerConversationRoot = () => slots.register({
    name: 'conversation',
    locale: NS,
    children: {
      'conversation.session': { kind: 'single', scope: 'session' },
      // CORUM-PATCH(P2, 2026-09-30)：`conversation.session.header` 子槽退役——
      // 会话顶栏的宿主搬到统一标题栏（@corum/corum-ui-titlebar 的
      // `corum.titlebar.session`，声明权在那边）。本条目不再渲染它。
      'conversation.composer': { kind: 'chain', scope: 'session' },
      'conversation.composer.bar': { kind: 'single', scope: 'session-maybe' },
      'conversation.input.dock': { kind: 'list', scope: 'session' },
      'conversation.hero.brand.mark': { kind: 'single', scope: 'root' },
      'conversation.hero.workspace': { kind: 'single', scope: 'root' },
      'conversation.hero.agentPreset': { kind: 'single', scope: 'root' },
    },
    inject: (sessionId: SessionId | undefined): ConversationInjected => ({
      hooks: {
        composerBlock: sessionId === undefined ? ABSENT_BLOCK : composerBlocks.storeFor(sessionId),
      },
      selectWorkspace: async (workspaceId) => {
        // fork（corum）：uiWorkspace 缺失时降级（kkc 不经 hero 工作区切换入口）。
        if (workspaceNavigation === undefined) throw new Error('uiWorkspace unavailable in corum IDE (use sidebar workspace navigation)')
        const nextId = await workspaceNavigation.connectWorkspace(workspaceId)
        if (sessionId !== undefined && nextId !== sessionId) {
          const from = inputHub.shell(sessionId)
          const draft = from.snapshot.draft
          const attachmentIds = from.snapshot.attachmentIds
          const next = inputHub.shell(nextId)
          if (attachmentIds.length === 0 || next.addAttachments(attachmentIds)) {
            if (sessions.binding(nextId) === undefined) {
              throw new Error(`ui-conversation: session "${nextId}" resolved no binding`)
            }
            concreteConversation(ctx).rebindDraftFiles(nextId, attachmentIds)
            if (draft !== '') {
              next.setDraft(draft)
              from.setDraft('')
            }
            if (attachmentIds.length > 0) {
              for (const id of attachmentIds) from.removeAttachment(id)
            }
          }
        }
        corumNavigation.openSession(nextId)
      },
      // 空态操作卡（2026-08-30 圆桌收敛）：最近项目 + 任务/项目两进入动作。
      emptyActions: (() => {
        const connection = ctx.get('connection') as ConnectionHandle
        const call = makeCorumRpcCall(connection)
        /**
         * 目录选择（host directoryPicker Remote，native OS 对话框）。
         *
         * **坑（2026-08-30 实测）**：`ctx.remote.directoryPicker` 在**本插件的
         * fiber** 里取不到——dsh 的 Context 代理 getter 对未注入的命名空间抛错
         * （console: Uncaught (in promise) at get → apply.ts），点「选择」静默
         * 无反应。侧栏 corum-ide-sidebar-ui 能用的原因是它的 inject 声明了
         * `connection`（`ctx.remote` 由 connection 服务随 fiber 装配）。
         * 当时本插件 inject 没有 connection，故 `ctx.remote` 不存在。
         *
         * ⚠️ **2026-09-10 更正**：上面这条「inject 没有 connection」的**前提已不成立**——
         * 2026-09-09 P2-3 复核已把 `'connection'` 补进本插件 inject（见文件顶部
         * inject 声明，红线 4 违规修复）。`ctx.remote` 命名空间现在应当可用。
         *
         * 但**本处继续用 `connection.rpc.call` 直打**，这是有意保留的：走显式
         * `{args}` 契约、不依赖命名空间代理的装配时序，行为与 `makeCorumRpcCall`
         * 同通道。**不要**因为 inject 补齐就顺手改回 `ctx.remote.directoryPicker`
         * ——那是无收益的重构，且会重新引入对 fiber 装配时序的隐式依赖。
         * （新代码若需要 `ctx.remote`（如统一事件中心的 `$on` 订阅）可直接用。）
         *
         * 修法：不碰 `ctx.remote`，直接用官方 `connection.rpc.call` 打同一个
         * Remote 端点 `directoryPicker/pick`——与 `makeCorumRpcCall` 同通道、
         * 同 `{args}` 契约，且**不依赖 fiber 上的 remote 命名空间**。实测可正常
         * 唤起 native 对话框（osascript choose folder）。
         */
        const pickDir = async (): Promise<string | null> => {
          const result = await connection.rpc.call('/api', 'directoryPicker/pick', { args: {} })
          if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
          return result.value as string | null
        }
        /**
         * 兑现「新建任务」表单选的模型/推理等级（BUG-25）。
         *
         * 为什么必须补这一步：**blank 泳道没有会话级模型选择**，composer 的
         * `ModelDirectory` 取值口径是 `projected.next ?? catalog.default`
         * （见 corum-ui-model-selection/directory.ts），其中 `catalog.default`
         * 是**部署默认**（`agentDefaultModel.currentSelection()`）。于是表单里选的
         * 模型/档位只被 host 记进了 request 覆盖（见 corum-agent 的
         * `installTaskModelSelection`），**没进会话的 modelSelection 投影**——用户
         * 实测：表单填 `Kimi-k3 · High`，进会话却显示部署默认（`… · Default`），
         * 「所选非所得」。这里用官方 `session/selectModel` 通道补一次显式选择：
         * 落 `model/selection` 事件 → 投影 next 成立 → composer 显示的就是表单选的那项，
         * 且与真实请求一致（不再依赖 request 覆盖兜底）。
         *
         * 副作用与 composer 里手动换模型**完全一致**（官方 selectModel 会把该选择存为
         * 部署默认）——同一交互的同一语义，不自造第二套。
         *
         * 失败不阻断建任务：泳道已可用，请求侧仍有 `installTaskModelSelection` 兜底。
         */
        const applyFormModel = async (sessionId: string, model: NewTaskOptions['model']): Promise<void> => {
          if (model === undefined) return
          try {
            const result = await connection.rpc.call('/api', 'session/selectModel', {
              args: {
                request: {
                  sessionId,
                  provider: model.provider,
                  model: model.model,
                  ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
                },
              },
            })
            if (!result.ok) {
              console.warn('[new-task] selectModel rejected', result.error)
            }
          } catch (error) {
            console.warn('[new-task] selectModel failed', error)
          }
        }
        /**
         * 建一条 task 泳道会话并打开，返回新会话 id。
         *
         * PR #153 最小移植（2026-12-13）：**cwd 可省略** —— 省略即「无工作区会话」，
         * 由 host 在 `<CORUM_HOME>/workspaces/<sessionId>` 下分配独立目录；不再弹目录
         * 选择器兜底。返回 sessionId 是因为空态「直接对话」要拿它把第一条消息投进去。
         */
        const createTaskLane = async (options?: NewTaskOptions): Promise<string> => {
          const { cwd, profileId, permission, model } = options ?? {}
          const args: CreateTaskAgentArgs = {
            ...(cwd === undefined || cwd === '' ? {} : { cwd }),
            ...(profileId === undefined || profileId === '' ? {} : { profileId }),
            ...(permission === undefined || permission === '' ? {} : { permission }),
            ...(model === undefined ? {} : { model }),
          }
          const { sessionId } = await call<CreateTaskAgentResult>('corumAgent', CORUM_AGENT_METHODS.createTaskAgent, args)
          corumNavigation.openSession(sessionId as SessionId)
          await applyFormModel(sessionId, model)
          return sessionId
        }
        return {
          // 项目模式剥离（2026-09-26）：原 `listProjects` / `openProject` /
          // `newProject` 三个 emptyActions 分支（走 corumProject RPC）已随项目模式
          // 迁到闭源仓 Corum-Harness-Project 的 `@corum/corum-ide-project-ui`
          // ——项目模式的空态入口由那个插件自己提供，开源侧只留任务模式。
          openTask: async (sessionId) => {
            sidebarModeLayout(ctx).setSidebarMode('task')
            corumNavigation.openSession(sessionId as SessionId)
          },
          createTask: async (options) => {
            sidebarModeLayout(ctx).setSidebarMode('task')
            return { sessionId: await createTaskLane(options) }
          },
          newTask: async (options) => {
            sidebarModeLayout(ctx).setSidebarMode('task')
            await createTaskLane(options)
          },
          /**
           * 空态「直接对话」：把第一条消息投进刚建的会话。
           *
           * 新建会话的输入机要等会话作用域物化才有 binding（见 chat-assistant 的
           * setDraftForSession：轮询等待 / 3s 超时），故不能假设立即可写；灌完草稿后
           * 调 `submit()` 走与 composer 回车完全相同的提交通路（→ session.prompt）。
           */
          sendFirstMessage: async (sessionId, text) => {
            const ready = await setDraftForSession(inputHub, sessionId, text)
            if (!ready) throw new Error('会话输入区尚未就绪，请在新建的会话里重新发送')
            inputHub.shell(sessionId as SessionId).actions.submit()
          },
          listAgents: async () => {
            const result = await call<ListProfilesResult>('corumAgent', CORUM_AGENT_METHODS.listProfiles, {})
            return (result.profiles ?? []).map((p) => ({
              id: p.id,
              name: p.nickname ?? p.title ?? p.id,
              ...(p.model === undefined ? {} : { defaultModel: p.model }),
              ...(p.source === undefined ? {} : { source: p.source }),
              ...(p.trust === undefined ? {} : { trust: p.trust as 'system' | 'user' }),
              ...(p.title === undefined ? {} : { title: p.title }),
              ...(p.dimension === undefined ? {} : { dimension: p.dimension }),
            }))
          },
          defaultAgentPreset: async () => {
            // 复用同一条 listProfiles RPC（host 侧已把 agent-presets.default
            // 解析进 result.defaultProfileId）——不新造 RPC 端点（RPC 面冻结）。
            const result = await call<ListProfilesResult>('corumAgent', CORUM_AGENT_METHODS.listProfiles, {})
            return result.defaultProfileId
          },
          listModels: async () => {
            const result = await call<ListModelsResult>('corumAgent', CORUM_AGENT_METHODS.listModels, {})
            return (result.providers ?? []).map((p) => ({ id: p.id, name: p.name, models: p.models ?? [] }))
          },
          listModelCatalog: async () => {
            // session/modelCatalog（与 composer 模型选择器同源）——含推理元数据。
            // 用 connection.rpc.call 直打（不依赖 ctx.remote 的 fiber inject，与
            // pickDir 同通道同契约）。
            const result = await connection.rpc.call('/api', 'session/modelCatalog', { args: {} })
            if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
            const catalog = result.value as { default?: NewTaskOptions['model']; groups?: { id: string; name?: string; models?: { id: string; name?: string; reasoning?: { efforts?: { id: string; name: string; description?: string }[]; defaultEffort?: string } }[] }[] }
            return { default: catalog.default, groups: (catalog.groups ?? []).map((g) => ({
              id: g.id,
              name: g.name ?? g.id,
              models: (g.models ?? []).map((m) => ({
                id: m.id,
                name: m.name ?? m.id,
                ...(m.reasoning === undefined
                  ? {}
                  : {
                    reasoning: {
                      efforts: (m.reasoning.efforts ?? []).map((e) => ({
                        id: e.id,
                        name: e.name,
                        ...(e.description === undefined ? {} : { description: e.description }),
                      })),
                      ...(m.reasoning.defaultEffort === undefined ? {} : { defaultEffort: m.reasoning.defaultEffort }),
                    },
                  }),
              })),
            })) }
          },
          listPermissions: async () => {
            const result = await call<ListPermissionPresetsResult>('corumAgent', CORUM_AGENT_METHODS.listPermissionPresets, {})
            return { presets: result.presets ?? [], defaultPreset: result.defaultPreset ?? '' }
          },
          getTaskAgentName: async (sessionId) => {
            // task 泳道会话的 Agent 显示名（设计稿副标语「由 X 执行」）：
            // listTaskAgents 拿 profileId → listProfiles 映射名称。任一步失败回退 undefined。
            try {
              const [tasks, profiles] = await Promise.all([
                call<ListTaskAgentsResult>('corumAgent', CORUM_AGENT_METHODS.listTaskAgents, {}),
                call<ListProfilesResult>('corumAgent', CORUM_AGENT_METHODS.listProfiles, {}),
              ])
              const task = (tasks.tasks ?? []).find((x) => x.sessionId === sessionId)
              if (task === undefined) return undefined
              const profile = (profiles.profiles ?? []).find((p) => p.id === task.profileId)
              return profile === undefined ? undefined : (profile.nickname ?? profile.title ?? profile.id)
            } catch {
              return undefined
            }
          },
          getTaskAgentProfileId: async (sessionId) => {
            try {
              const tasks = await call<ListTaskAgentsResult>('corumAgent', CORUM_AGENT_METHODS.listTaskAgents, {})
              return (tasks.tasks ?? []).find((x) => x.sessionId === sessionId)?.profileId
            } catch {
              return undefined
            }
          },
          getTaskAgentInfo: async (sessionId) => {
            // task 泳道 Agent 的名片信息（对话起始页按专业方向定制推荐命令）：
            // listTaskAgents 拿 profileId → listProfiles 映射 name/title/dimension。
            // 任一步失败回退 undefined（推荐命令回退通用集）。
            try {
              const [tasks, profiles] = await Promise.all([
                call<ListTaskAgentsResult>('corumAgent', CORUM_AGENT_METHODS.listTaskAgents, {}),
                call<ListProfilesResult>('corumAgent', CORUM_AGENT_METHODS.listProfiles, {}),
              ])
              const task = (tasks.tasks ?? []).find((x) => x.sessionId === sessionId)
              if (task === undefined) return undefined
              const profile = (profiles.profiles ?? []).find((p) => p.id === task.profileId)
              if (profile === undefined) return undefined
              return {
                name: profile.nickname ?? profile.title ?? profile.id,
                ...(profile.title === undefined ? {} : { title: profile.title }),
                ...(profile.dimension === undefined ? {} : { dimension: profile.dimension }),
              }
            } catch {
              return undefined
            }
          },
          listPresetOptions: async () => {
            const result = await connection.rpc.call('/api', 'agentPresets/list', { args: {} })
            if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
            const presets = (result.value as { presets?: { id: string; name?: string }[] })?.presets ?? []
            return presets.map(p => ({ id: p.id, ...(p.name === undefined ? {} : { label: p.name }) }))
          },
          selectAgentPreset: async (sessionId, presetId) => {
            const result = await connection.rpc.call('/api', 'agentPresets/select', {
              args: { agentId: sessionId, agentPreset: presetId },
            })
            if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
          },
          selectTaskAgent: async (sessionId, profileId) => {
            await call('corumAgent', 'selectTaskAgentProfile', { sessionId, profileId })
            /**
             * ★ 2026-09-21 修：把**该 Agent 的模型**补写进会话的 `model/selection` 投影。
             *
             * ## 用户实测缺陷（指挥模式会话的空态）
             *
             * 截图现场：Agent chip = 「指挥模式-编排指挥」（预设 `conductor-lead`，其
             * `model` = `localhost/kimi-k3-1 · high`），而模型 chip 显示
             * **`glm-5.3-flash · Default`**。经 RPC 实证：
             *   · `session/modelCatalog.default` = `localhost/glm-5.3-flash` ← 就是它；
             *   · `conductor-lead` 自己的模型 = `localhost/kimi-k3-1 · high`。
             *
             * ## 根因
             *
             * composer 的模型 chip 取值口径是 `projected.next ?? catalog.default`
             * （见 `corum-ui-model-selection/directory.ts:174`）。而本函数此前只调
             * `selectTaskAgentProfile` —— 那只改 **host 侧的 request 覆盖**
             * （`selection.current`，见 agent-service 的 `installTaskModelSelection`），
             * **从不写会话的 `modelSelection` 投影**。于是 `projected.next` 一直是空，
             * chip 恒落回部署默认。
             *
             * 这不是「覆盖没生效」—— 请求侧其实是对的；是**显示与请求不一致**，
             * 而用户看到的就是显示。
             *
             * ## 为什么用官方 `session/selectModel`（而不是自造一套）
             *
             * 与新建任务流程的 `applyFormModel` **完全同一条通路、同一语义**（见上方
             * 那段注释：它修的是「表单填 Kimi-k3 · High，进会话显示部署默认」的同一个
             * 家族缺陷）。官方 `selectModel` 会落 `model/selection` 事件 ⇒ 投影 `next`
             * 成立 ⇒ chip 显示该项，且与真实请求一致。
             *
             * 失败不阻断切换：Agent 已换成功（请求侧覆盖已生效），只是 chip 可能仍显示
             * 部署默认 —— 如实告警，不静默吞。
             */
            try {
              const { profiles } = await call<{ profiles: Array<{ id: string, model?: { provider: string, model: string, reasoningEffort?: string } }> }>(
                'corumAgent', 'listProfiles', {},
              )
              const model = profiles.find(p => p.id === profileId)?.model
              if (model === undefined) return
              const result = await connection.rpc.call('/api', 'session/selectModel', {
                args: {
                  request: {
                    sessionId,
                    provider: model.provider,
                    model: model.model,
                    ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
                  },
                },
              })
              if (!result.ok) console.warn('[conversation] switch agent → selectModel rejected', result.error)
            } catch (error) {
              console.warn('[conversation] switch agent → selectModel failed', error)
            }
          },
          pickDirectory: pickDir,
          listWorkspaces: async () => {
            // 官方 ctx.workspaces.list 快照（与侧栏工作区分组同源）。
            // 排除 host 分配的默认会话目录（PR #153 最小移植：它们在注册表里也是条目，
            // 标题 = sessionId，但不是用户注册的工作区）——与侧栏同一口径。
            const items = ctx.workspaces.list.getSnapshot().items
            return items
              .filter((w) => !isHostAllocatedSessionDir(w.path))
              .map((w) => ({ id: String(w.workspaceId), title: w.title, path: w.path }))
          },
          getWorkspaceFocus: (): WorkspaceFocusSource | null => {
            const svc = sidebarWorkspaceFocusCapable(ctx)
            if (svc === undefined) return null
            return {
              getSnapshot: () => {
                try {
                  const id = svc.getFocusedWorkspaceId()
                  return typeof id === 'string' && id !== '' ? id : undefined
                } catch {
                  return undefined
                }
              },
              subscribe: (listener) => {
                if (typeof svc.subscribe !== 'function') return () => {}
                try {
                  const off = svc.subscribe(listener)
                  return typeof off === 'function' ? off : () => {}
                } catch {
                  return () => {}
                }
              },
            }
          },
          selectSessionWorkspace: async (sessionId, target) => {
            // blank 会话首条消息前换工作区：host 的 session cwd 在建会话时写死不可改，
            // 故按目标位置新建会话并迁移草稿 / 附件 / Agent 预设 / 模型选择后切过去（原 blank 未发消息，留在后台无影响）。
            const from = inputHub.shell(sessionId as SessionId)
            const draft = from.snapshot.draft
            const attachmentIds = from.snapshot.attachmentIds
            const projValues = sessions.list.getSnapshot().projectionsBySession?.[sessionId as SessionId]?.values as
              | { agentPreset?: unknown; modelSelection?: { next?: { provider: string; model: string; reasoningEffort?: string } | null } }
              | undefined
            const currentPreset = typeof projValues?.agentPreset === 'string' ? projValues.agentPreset : undefined
            const currentModel = projValues?.modelSelection?.next ?? undefined
            const createOpts = target === null
              ? {}
              : 'workspaceId' in target
                ? { workspaceId: target.workspaceId as WorkspaceId }
                : { cwd: target.path }
            const nextId = await sessions.create(createOpts)
            if (currentPreset !== undefined) {
              try {
                await connection.rpc.call('/api', 'agentPresets/select', { args: { agentId: nextId, agentPreset: currentPreset } })
              } catch { /* 预设继承失败不阻断切换 */ }
            }
            if (currentModel != null) {
              try {
                await connection.rpc.call('/api', 'session/selectModel', {
                  args: {
                    request: {
                      sessionId: nextId,
                      provider: currentModel.provider,
                      model: currentModel.model,
                      ...(currentModel.reasoningEffort === undefined ? {} : { reasoningEffort: currentModel.reasoningEffort }),
                    },
                  },
                })
              } catch { /* 模型继承失败不阻断切换 */ }
            }
            const next = inputHub.shell(nextId)
            let carryFiles = attachmentIds.length === 0
            if (!carryFiles) {
              carryFiles = next.addAttachments(attachmentIds)
              if (carryFiles && sessions.binding(nextId) !== undefined) {
                concreteConversation(ctx).rebindDraftFiles(nextId, attachmentIds)
              }
            }
            if (draft !== '') {
              next.setDraft(draft)
              from.setDraft('')
            }
            if (carryFiles && attachmentIds.length > 0) {
              for (const id of attachmentIds) from.removeAttachment(id)
            }
            corumNavigation.openSession(nextId)
          },
        }
      })(),
      polishDraft: (() => {
        const connection = ctx.get('connection') as ConnectionHandle
        const call = makeCorumRpcCall(connection)
        const runPolishText = async (text: string, sessionId?: string): Promise<string> => {
          let history: Array<{ role: 'user' | 'assistant'; text: string }> = []
          if (sessionId !== undefined && sessionId !== '') {
            try {
              // 拉泳道事件 → 最近 6 条「user 提问 + AI 最终输出」；超时/失败降级空历史，绝不阻断润色。
              const r = await Promise.race([
                call<{ events: Array<{ type: string; data: unknown }> }>('corumAgent', 'getTaskSessionEvents', { sessionId, fromSeq: 0 }),
                new Promise<never>((_, reject) => { setTimeout(() => { reject(new Error('history timeout')) }, 5000) }),
              ])
              for (const e of r.events) {
                const content = (e.data as { content?: Array<{ type: string; text?: string }> } | undefined)?.content ?? []
                const text2 = content.filter(c => c.type === 'text').map(c => c.text ?? '').join('\n').trim()
                if (text2 === '') continue
                if (e.type === 'user/message') history.push({ role: 'user', text: text2 })
                else if (e.type === 'assistant/message') history.push({ role: 'assistant', text: text2 })
              }
              history = history.slice(-6)
            } catch (error) {
              console.warn('[conversation] polish history fetch failed, fallback to empty history', error)
              history = []
            }
          }
          const out = await call<{ polished: string }>('corumAgent', 'polishConversation', { text, history })
          if (typeof out?.polished !== 'string' || out.polished.trim() === '') {
            throw new Error('模型未返回有效的润色结果')
          }
          return out.polished
        }
        polishTextRunner = runPolishText
        return (sid: string, text: string) => runPolishText(text, sid || undefined)
      })(),
      polishPrompt: (text: string) => {
        if (polishTextRunner === undefined) return Promise.reject(new Error('润色服务尚未就绪'))
        return polishTextRunner(text, undefined)
      },
      // 提示词中英互译（corumAgent/translatePrompt，方向自动判定）——单段文本，
      // 不需会话历史，与 polishDraft 同型下发供 InputBar 翻译按钮调用。
      translateDraft: (() => {
        const connection = ctx.get('connection') as ConnectionHandle
        const call = makeCorumRpcCall(connection)
        return async (text: string) => {
          const out = await call<{ translated: string }>('corumAgent', 'translatePrompt', { text })
          return out.translated
        }
      })(),
      // 「新建任务表单」打开信号面：经 ctx.layout 服务层缓冲路径（AppFrame
      // 持有的监听者集 + pending 标记）。grid actions 尚未 attach（AppFrame
      // 首渲染前）时由服务层 #pendingNewTaskListeners 缓冲，attachGrid 后补
      // 订阅——镜像 plugin-manager 的成熟模式。
      // ⚠️ 2026-10-31：layout 从硬 inject 移除，改 ctx.get('layout') 延迟取。
      // cordis 装配竞态下 ctx.get('layout').gridActions() 可能取不到（grid
      // 未 attach）→ 原直取路径监听器永不注册 + pending 永不认领（+号失效，
      // CMD+R 刷新后时序恢复故可恢复）。现走服务层 onOpenNewTaskForm /
      // consumePendingNewTaskForm 方法，内部缓冲兜底。
      newTaskForm: {
        onOpen: (listener) => {
          const layout = ctx.get('layout') as
            { onOpenNewTaskForm?: (l: () => void) => () => void } | undefined
          return layout?.onOpenNewTaskForm?.(listener) ?? (() => {})
        },
        consumePending: () => {
          const layout = ctx.get('layout') as
            { consumePendingNewTaskForm?: () => boolean } | undefined
          return layout?.consumePendingNewTaskForm?.() ?? false
        },
      },
    }),
  }, ConversationRoot)

  const registerConversationSession = () => slots.register({
    name: 'conversation.session',
    children: {
      'conversation.view': { kind: 'list', scope: 'session' },
      // fork（corum）2026-11-11（issue #172）：会话流里的待审批卡（approval 插件注册 occupant）。
      'conversation.approval.stream': { kind: 'list', scope: 'session' },
    },
    store: conversationStore,
    inject: (sessionId: SessionId, actions: BoundActions<typeof conversationStore>): ConversationSessionInjected => ({
      hooks: { conversationViews },
      bindDraftMirror: write => inputHub.shell(sessionId).bindMirror(write),
      openView: (view, focus) => {
        activateView(sessionId, view)
        actions.openView(view, focus)
      },
      // fork（corum, 2026-11-22）：「选中→询问 AI」浮条点击回调。
      // 能力不具备（layout 无 openSplitPane）时不注入 ⇒ 浮条不挂载。
      ...(splitPaneChatLayout(ctx.get('layout')) !== undefined ? {
        askAi: (quote: string) => {
          const cwd = sessions.list.getSnapshot().byId[sessionId]?.cwd
          if (cwd === undefined || cwd === '') return
          const layout = splitPaneChatLayout(ctx.get('layout'))
          const rpc = makeCorumRpcCall(ctx.get('connection') as ConnectionHandle)
          void askAiAboutSelection(rpc, cwd, layout, inputHub, quote)
        },
        // fork（corum, 2026-11-23）：右栏目标 sessionId 的延迟读取，
        // 供浮条 scope 检查排除右栏会话自身的选区（不论会话类型）。
        rightPaneSessionId: () => getSplitPaneSessionId(splitPaneChatLayout(ctx.get('layout'))),
      } : {}),
    }),
  }, ConversationSession)

  // CORUM-PATCH(P2, 2026-09-30)：会话顶栏改为统一标题栏的**会话段** occupant
  // （宿主 = @corum/corum-ui-titlebar 的 corum.titlebar occupant，声明权在那边）。
  // 它同时声明并渲染 `.actions` / `.utilities` 两个 list 子槽——名字保持官方原样
  // （壳的 session-bar 与官方生态的注册面零改签），只换了宿主。
  // 官方 `conversation.session.header.lineage` 子槽随宿主退役（本改版从不渲染它，
  // 且它的占位者官方 ui-subagent 在 IDE 组合里因缺 uiWorkspace 服务永久 pending）。
  // 多视图 tabs 行不再渲染（40px 带子放不下；IDE 里 conversation.view 只有 chat
  // 一个 occupant ⇒ tabs.length > 1 不可达），故本条目不再需要会话 store。
  const registerConversationHeader = () => slots.register({
    name: 'corum.titlebar.session',
    locale: NS,
    children: {
      'conversation.session.header.actions': { kind: 'list', scope: 'session' },
      'conversation.session.header.utilities': { kind: 'list', scope: 'session' },
    },
    inject: (sessionId: SessionId): ConversationSessionHeaderInjected => {
      // fork（corum, 2026-11-19 入口精简轮）：头部「分栏」「咨询」按钮已移除
      // （用户裁定：入口不清晰，分栏不需单独按钮）。分栏唤起入口现为：侧栏右键 +
      // 选区「在侧边对话中提问」+ 编排卡子会话查看。chat-assistant helper 保留。
      return {
        open: (id) => { corumNavigation.openSession(id) },
      }
    },
  }, ConversationSessionHeader)

  const registerComposerBar = () => slots.register({
    name: 'conversation.composer.bar',
    locale: NS,
    children: {
      'conversation.input.attachments': { kind: 'single', scope: 'session-maybe' },
      'conversation.input.overlay': { kind: 'list', scope: 'session' },
      'conversation.input.left': { kind: 'list', scope: 'session' },
      'conversation.input.plan': { kind: 'single', scope: 'session' },
      'conversation.input.right': { kind: 'list', scope: 'session' },
      'conversation.input.model': { kind: 'single', scope: 'session' },
      'conversation.composer.dock': { kind: 'list', scope: 'session' },
    },
    inject: (sessionId: SessionId | undefined): ComposerBarInjected => {
      /**
       * fork（corum）2026-11-21：后台连接状态（只读观察者，无 I/O）。
       *
       * ## 为什么输入区需要它
       *
       * host 子进程在运行中死掉时（两次实测：19:41:39 与 22:16:04），输入框的
       * `running` 是 **durable snapshot** 派的 —— host 不在就永远不更新，于是
       * 一直锁在「停止生成」：用户既发不出去（每个 RPC 都被 gateway 折成
       * `client api: <endpoint> failed: Failed to fetch (gateway/internal)`，
       * 就是报障截图那一行），也停不下来（那个按钮打的还是同一条死连接）。
       *
       * 官方 `connection.state` 是**公开**的可观察状态源（`connected` /
       * `connecting` / `disconnected`，见 dsh-client-connection 的
       * ConnectionStateSource），外壳也已做到「host 死后自动重启 + 重新 loadURL」
       * —— 所以这里只需要让用户看见「后台断开/正在重连」，并在断开期间不再假装
       * 可以发送或停止。不猜会话语义、不改写官方 snapshot。
       */
      const connectionState = (ctx.get('connection') as ConnectionHandle | undefined)?.state
      /**
       * 访问权限档位目录（rc3 修复：`permissions` 会话投影只带 `currentValue`，
       * 档位表在**进程级** `corumAgent/listPermissionPresets`）。composer 的
       * 访问模式胶囊需要这份目录才能渲染可切换菜单 —— 此前直接读
       * `projection.options`（rc3 已删）⇒ `undefined.find` 抛错、整个
       * `conversation.composer.bar` 被槽错误边界吞掉（实测 2026-10-29）。
       */
      const permissionPresets = async (): Promise<PermissionPresetCatalog> => {
        const result = await makeCorumRpcCall(ctx.get('connection') as ConnectionHandle)(
          'corumAgent', CORUM_AGENT_METHODS.listPermissionPresets, {},
        ) as ListPermissionPresetsResult
        return { presets: result.presets ?? [], defaultPreset: result.defaultPreset ?? '' }
      }
      if (sessionId === undefined) {
        return {
          listSkills: undefined,
          openSkillMenu: undefined,
          keyboard: undefined,
          addFiles: undefined,
          removeAttachment: undefined,
          resolveDraftAttachments: undefined,
          retryFileUpload: undefined,
          resolveSubmitMode: (running, gesture, steeringAvailable) =>
            submissionPolicy.resolve(running, gesture, steeringAvailable),
          toggleCommandMenu: undefined,
          stop: undefined,
          command: undefined,
          permissionPresets,
          hooks: {
            fileUploads: ABSENT_FILE_UPLOADS,
            notices: ABSENT_NOTICES,
            lexicon: ABSENT_LEXICON,
            menuLauncher: ABSENT_MENU_LAUNCHER,
            ...(connectionState === undefined ? {} : { connectionState }),
          },
        }
      }
      const conversation = concreteConversation(ctx)
      const shell = inputHub.shell(sessionId)
      const inputTriggers = inputHub.inputTriggers(sessionId)
      return {
        keyboard: shell,
        listSkills: async () => {
          const connection = ctx.get('connection') as ConnectionHandle | undefined
          if (connection === undefined) return []
          const result = await connection.rpc.call('/api', 'skills/list', { args: { request: { sessionId } } })
          if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
          const skills = (result.value as { skills?: { name: string; description?: string }[] } | null)?.skills ?? []
          return skills.map(s => ({ name: s.name, ...(s.description === undefined ? {} : { description: s.description }) }))
        },
        openSkillMenu: inputTriggers === undefined
          ? undefined
          : () => {
            shell.dismissPopup()
            const snapshot = shell.snapshot
            const span = shell.caretSpan()
            inputTriggers.toggleSource('skill', {
              trigger: '/',
              query: '',
              quoted: false,
              position: snapshot.draft.slice(0, span.start).trim() === '' ? 'leading' : 'inline',
              span: { ...span, draftRev: snapshot.draftRev },
            })
          },
        addFiles: (files) => {
          if (sessions.binding(sessionId) === undefined) return t('file.sessionUnavailable')
          try {
            const drafts = conversation.createDrafts(sessionId, files)
            if (!shell.addAttachments(drafts.map(draft => draft.id))) {
              conversation.releaseDraftAttachments(drafts)
            }
            return null
          } catch (error: unknown) {
            if (error instanceof UnsupportedImageMediaTypeError) return t('image.unsupportedType')
            return error instanceof Error ? error.message : String(error)
          }
        },
        removeAttachment: (id) => {
          if (shell.removeAttachment(id)) conversation.releaseDraftAttachment(id)
        },
        resolveDraftAttachments: ids => conversation.resolveDraftAttachments(ids),
        retryFileUpload: (id) => {
          if (sessions.binding(sessionId) !== undefined) conversation.retryFileUpload(sessionId, id)
        },
        resolveSubmitMode: (running, gesture, steeringAvailable) =>
          submissionPolicy.resolve(running, gesture, steeringAvailable),
        toggleCommandMenu: inputTriggers === undefined
          ? undefined
          : (selection) => {
            shell.dismissPopup()
            const snapshot = shell.snapshot
            inputTriggers.toggleSource('command', {
              trigger: '/',
              query: '',
              quoted: false,
              position: snapshot.draft.slice(0, selection.start).trim() === '' ? 'leading' : 'inline',
              span: { ...selection, draftRev: snapshot.draftRev },
            })
          },
        /**
         * fork（corum）2026-11-17（**N3**）：停止 = 「停父 turn + 一并停掉在跑的子会话」。
         *
         * ## 旧行为的问题（2026-11-16 现场实测）
         *
         * 原先只有 `cancel()` —— 它只停**本会话自己的 turn**。主会话在跑
         * `orchestrate` 4 任务并行编排时，用户点「停止生成」后主 turn 停了，但
         * **4 个子 Agent 全部继续运行**（它们是独立 Agent 实例，不在那棵 turn 树上），
         * 编排卡的分支计数一动不动。用户看到的正是「点了没反应」。
         *
         * ## 现在的分工（用户 2026-11-17 拍板）
         *
         * **两段语义的询问在 InputBar 里做**（那里有 composer 区域可以就地放确认条，
         * 且它是「停止」按钮的真正宿主）；本回调只负责**执行**最终决定：
         *   · `stop()`            = 直接终止（停父 turn + 停所有在跑子会话）；
         *   · `stop('graceful')`  = 收尾后停止（只停子会话，**不**停父 turn，
         *                            让 orchestration 自然 settle 后主 Agent 继续收尾汇总）。
         *
         * 为什么 graceful 必须保留父 turn：收尾汇总正是主 Agent 的工作。停掉父 turn
         * 就等于把「收尾」本身砍了，与用户要的语义相反。
         *
         * ## 为什么用 `ctx.get('chatRuntime', false)` 可选取
         *
         * `chatRuntime` 由 `@corum/corum-ui-chat` provide。本包**不能**依赖 chat 包
         * （chat 依赖 conversation，反向即环）。故声明**本地能力接口**收窄，服务缺席
         * （只装 conversation 的极简壳）时优雅退回旧行为 —— 与 dev-conventions
         * §2.4/§3.5 的「能力接口 + 可选获取」一致。
         */
        stop: (mode?: 'hard' | 'graceful') => {
          const cancelTurn = (): void => {
            scopedConversation(sessions, sessionId).cancel().catch(() => {
              // Stop failure is published through Session promptError.
            })
          }
          const chatRuntime = ctx.get('chatRuntime', false) as {
            interruptChildren?: (
              parentSessionId: string,
              childSessionIds: readonly string[],
            ) => Promise<{ interrupted: readonly string[]; errors: readonly { sessionId: string; error: string }[] } | undefined>
            runningChildIdsOf?: (parentSessionId: string) => readonly string[]
          } | undefined
          const runningChildren = chatRuntime?.runningChildIdsOf?.(sessionId) ?? []
          if (mode !== 'graceful') cancelTurn()
          if (runningChildren.length === 0 || chatRuntime?.interruptChildren === undefined) return
          void chatRuntime.interruptChildren(sessionId, runningChildren)
        },
        /**
         * fork（corum）2026-11-17（N3）：给输入框一个**同步、廉价**的「有无在跑子会话」判据。
         * 走同一个可选 `chatRuntime` 能力接口；服务缺席时返回 0（= 旧行为）。
         */
        subagentChildrenCount: () => {
          const chatRuntime = ctx.get('chatRuntime', false) as {
            runningChildIdsOf?: (parentSessionId: string) => readonly string[]
          } | undefined
          return chatRuntime?.runningChildIdsOf?.(sessionId)?.length ?? 0
        },
        command: async (line) => {
          const session = sessions.binding(sessionId)?.session
          if (session === undefined) return false
          const result = await session.command(line)
          return result.ok && result.value.matched
        },
        permissionPresets,
        hooks: {
          fileUploads: conversation.fileUploads,
          notices: shell.notices,
          lexicon: shell.lexicon,
          menuLauncher: inputTriggers?.launcher ?? ABSENT_MENU_LAUNCHER,
          ...(connectionState === undefined ? {} : { connectionState }),
        },
      }
    },
  }, InputBar)

  slots.inject('conversation', function* () {
    yield registerConversationRoot()
    yield registerConversationSession()
    yield registerConversationHeader()
    yield registerComposerBar()
  })

  ctx.plugin(ConversationController, {
    input: inputHub,
    blocks: composerBlocks,
    maxConcurrentFileUploads,
  })
  ctx.plugin(todoDockEntry)
  ctx.plugin(goalDockEntry)
  ctx.plugin(queueDockEntry)

  // 注册 'session' 分栏内容渲染器（2026-11-20）：
  // 会话顶栏的「分栏」按钮调 layout.openSplitPane({key:'session', ...})，
  // 分栏容器的 occupant（corum-ui-split-pane）经 splitPaneContent 服务
  // 查 'session' 渲染器 → 返回 EmbeddedConversation(props.sessionId)。
  //
  // splitPaneContent 服务由 @corum/corum-ui-split-pane 提供（cordis provide，
  // 跨 bundle 单例）。本插件不在 inject 里声明它（可能未装配——非 corum 壳
  // 或 split-pane 插件被禁），用 ctx.get 延迟取 + 能力探测。不具备时跳过
  //（按钮仍会触发 openSplitPane，但分栏显示「未知内容类型」——可接受的降级）。
  //
  // ⚠️ ctx.get('splitPaneContent') 在服务未 provide 时返回 undefined（红线 4
  // 变体）：不报错、不阻断，只是渲染器不注册。
  // 静态 import EmbeddedConversation（dsh 闭包 inlineDynamicImports: true，
  // 不支持动态 import；EmbeddedConversation 是纯组件、无副作用）。
  const splitPaneContent = ctx.get('splitPaneContent') as
    | { registerRenderer: (key: string, renderer: (props: Record<string, unknown>) => import('react').ReactNode) => () => void }
    | undefined
  if (splitPaneContent !== undefined) {
    splitPaneContent.registerRenderer('session', (props) => {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : undefined
      if (sessionId === undefined) return null
      const readOnly = props.readOnly === true
      return EmbeddedConversation({ sessionId, readOnly })
    })
  }
}
