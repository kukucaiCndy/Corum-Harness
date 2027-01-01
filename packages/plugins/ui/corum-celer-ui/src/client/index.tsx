/**
 * @corum/corum-celer-ui client half — Celer 壳（`celer` combo）。
 *
 * ## 这是什么
 *
 * 按 `design.lib.pen` → `C · 框架 区域` ①–⑨ **1:1 还原**的整窗骨架，与旧
 * `corum-ide-ui`（网格权重模型）无继承关系。
 *
 * ## 面板注册表是 cordis 服务（红线 1）
 *
 * `ctx.reflect.provide('panelRegistry', …)` —— 跨 bundle 单例经根上下文
 * `reflect.store` 保证。**不**用 window 全局 / 模块级单例。
 *
 * ⚠️ provide 必须在 **client root 的同步 apply 体**里（旧壳
 * `corum-desktop/src/client/index.ts` 记着「nested inject block provides are invisible
 * to sibling bundles」的实测失败）。
 *
 * @module @corum/corum-celer-ui/client
 */
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls the `ctx.theme` Context merge + the `theme/change` event.
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import { type Context as ClientContext } from '@deepseek-ai/cordis'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { CelerFrame } from './CelerFrame.tsx'
import type { CelerFrameProps } from './CelerFrame.tsx'
import type { CelerUpdateState, SidebarData } from './CelerSidebar.tsx'
import { MessagesPanel } from './MessagesPanel.tsx'
import { WorkspacePanel } from './WorkspacePanel.tsx'
import { SettingsCenter } from './SettingsCenter.tsx'
import { assembleSessionsFace, assembleSettingsFace } from './settings-face-assemble.ts'
import { createSidebarSessionsFace } from './sidebar-sessions.ts'
import type {
  NavigationServiceFace, NotificationsServiceFace, SessionOps, SessionsServiceFace, SidebarSessionsFace,
  UiSessionServiceFace, WorkspaceOrderBridge, WorkspacesServiceFace,
} from './sidebar-sessions.ts'
import type { SidebarActions } from './CelerSidebar.tsx'
import type { SortMode, SortTarget } from './sidebar-sessions.ts'
import { applyTokens, isDarkTheme } from './tokens.ts'
import { GLASS_TOKENS, applyCorumVars } from '@corum/corum-ui-base/client'
import { createCelerLayout } from './celer-layout.ts'
import { createSplitPaneStore } from './split-pane.ts'
import { createDistillArchiveStore } from './distill-archive.ts'
import { TrajectoryButton } from './TrajectoryButton.tsx'
import { applyAppearanceVars, loadAppearancePrefs } from './appearance-prefs.ts'
import type { DrawerPlatform } from './sidebar-drawer.ts'
import type { ArchivedRow, SessionsFace } from './settings-pages-d.tsx'
import type { SettingsFace, SettingsOp, SettingsSectionId, SettingsSnapshot } from './settings-face.ts'
import {
  WORKSPACE_PANEL_ID, createPanelRegistryCore,
  type PanelDescriptor, type PanelRegistryFace, type PanelRegistryState,
} from './panel-registry.ts'

/**
 * Celer 壳自己声明的槽位面。
 *
 * `conversation` 是**继承官方契约的槽**（与 ide 壳逐字相同：`kind: 'single'` +
 * `scope: 'session-maybe'`）—— 声明权在壳（本壳是它的排他渲染者），occupant 由
 * `@corum/corum-ui-conversation` 经 `ctx.slots.inject('conversation', …)` 填。
 * 不声明它，occupant 无处挂载、`SlotView` 也没有该域（实测报
 * `'conversation' does not exist in type 'ChildrenDecl'`）。
 *
 * `corum.titlebar.session` 是 **conversation fork 在 apply 期注册**的会话顶栏槽
 * （`corum-ui-conversation/src/client/apply.ts:786`），其声明权原本归
 * `@corum/corum-ui-titlebar`（该包在 celer 下未挂）。槽注册要求父条目先声明它，
 * 否则 conversation 的 fiber 直接 **FAILED**：
 * `slot "corum.titlebar.session" is not declared (a parent entry's children table
 * must declare it)` —— 2026-12-22 实机抓到（渲染端「零 pending」门禁只报
 * `failed`，真因要从 fiber 的 `_error` 读）。故本壳补上声明，occupant 零改动。
 *
 * ⚠️ 与 titlebar 包 / conversation fork 的同名声明必须**逐字一致**
 * （`{ kind: 'single'; scope: 'session' }`）—— TS 接口合并要求属性类型完全相同。
 */
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    conversation: { kind: 'single'; scope: 'session-maybe'; owner: Record<string, never> }
    'corum.titlebar.session': { kind: 'single'; scope: 'session' }
    /**
     * 轨迹区域（设计源 `AI 会话.pen` → vfglL「形态 = 壳网格右列区域 corum.trajectory，
     * 与编辑器 / 终端同列同构：minWidth 320、默认宽 471、默认隐藏」）。
     *
     * celer 无网格 ⇒ 落在右区 TAB 面板容器的 `trajectory` 面板（面板内容 = 本槽）；
     * occupant 由 `@corum/corum-ui-trajectory` 注册（apply 期 `slots.inject('corum.trajectory')`）。
     * scope 与 ide 壳逐字一致：`{ kind: 'single'; scope: 'session-maybe' }`
     * —— 无会话时 occupant 渲染空态「打开一个会话后查看轨迹」。
     */
    'corum.trajectory': { kind: 'single'; scope: 'session-maybe' }
    /**
     * 记忆归档（取片台）面板槽（设计源 `AI 会话.pen` → `q2El6` / `OklNo`）。
     * 声明权在壳；occupant 由 `@corum/corum-memory` 注册（`index.tsx:219`
     * `slots.inject('corum.distill')`）。kind/scope 与旧壳 `corum-ide-ui` 逐字一致。
     */
    'corum.distill': { kind: 'single'; scope: 'root' }
    /**
     * 编辑器区域槽。kind/scope 与旧壳 `corum-ide-ui` 逐字一致
     * （`corum-ide-ui/src/client/index.tsx:200,654`）；occupant 由
     * `@corum/corum-desktop` 经 `slots.inject('corum.editor', …)` 零改动挂载
     * （`desktop/src/client/index.ts:329`）。celer 下 `ide-shell` 已被
     * `cordis.celer.patch.yml` 禁用，不存在同名槽双壳声明冲突。
     */
    'corum.editor': { kind: 'single'; scope: 'root' }
    /**
     * 会话顶栏右侧工具位（list 槽）。声明权归 `@corum/corum-ui-conversation`
     * 的 `corum.titlebar.session` 条目（`apply.ts:790`）；这里补一条**逐字一致**
     * 的 SlotMap 行，只是为了让本包的类型闭包能注册 occupant（轨迹按钮，
     * 见 `TrajectoryButton.tsx`）—— 与上方 `corum.titlebar.session` 同款手法。
     */
    'conversation.session.header.utilities': { kind: 'list'; scope: 'session' }
  }
}

/**
 * `layout` 在 celer 下的 Context 合并（**极简能力面**，见 `celer-layout.ts`）。
 *
 * 为什么 celer 必须 provide 它：会话渲染层 `@corum/corum-ui-chat` 的模块级 `inject`
 * 硬声明 `'layout'`（`apply.ts:196-217`）；celer 里官方 `ui-layout` 与 `corum-ide-ui`
 * 都被禁用 ⇒ 没人 provide ⇒ chat 的 fiber 永久 pending ⇒ 渲染端「零 pending」硬门禁
 * 拒 boot（`cordis.celer.patch.yml:155-160`）。chat 对 layout 的三处消费全是
 * optional-call（缺面 no-op），故一个只有空方法的能力面即足以激活。
 *
 * ⚠️ 与官方 `ILayout`（`@deepseek-ai/dsh-client-ui-layout/client` 声明了 `layout:
 * ILayout`）**不是同一个面**：官方 `ILayout` 有 panelInfo / selectPanel / toggleSidebar
 * / openRightbar / closeRightbar。这里用 `unknown` 的窄声明，避免与官方接口合并冲突
 * —— celer 壳自身不消费 `ctx.layout`，只有 chat 通过能力探测读它。
 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 极简 layout 能力面（见 celer-layout.ts 头注释）。 */
    layout: import('./celer-layout.ts').CelerLayoutCapability
  }
}

/**
 * 本插件的 inject 声明（红线 4）。
 *
 * 设置中心的数据面要读 `remote.settings`（写设置）与 `configForms`（读镜像）——
 * cordis 的 `remote.*` 命名空间是**逐个 inject 名**门禁的：不声明 `remote.settings`
 * 时访问 `ctx.remote.settings` 会直接抛 `cannot get property "remote.settings"
 * without inject`（实测，2026-12-20）。`remote` / `remote.credentials` /
 * `configForms` / `connection` 同理。
 *
 * 这些行在 celer combo 下都未被禁用（`cordis.celer.patch.yml` 只禁 presentation
 * 层），故声明为硬依赖安全。`workspaces` 也必须在 inject 里声明：cordis 只有在
 * 声明后才会等它 provide 完成，否则 `apply` 期 `ctx.get('workspaces', false)`
 * 会永久捕获 `undefined`（实测「工作区恒 0」的根因）。其余可选服务
 * （`notifications` / `fontPrefs` / `editorDisplayPrefs` / `shortcuts` /
 * `sessions`）仍走 `ctx.get(..., false)`，缺席时各页按事实说明降级。
 */
export const inject = ['slots', 'theme', 'remote', 'remote.settings', 'remote.credentials', 'configForms', 'connection', 'workspaces', 'uiRenderer']

/**
 * 槽组件从注册表拿到的子槽渲染面（官方机制：`props.renderSlot` 直接传下来，
 * **不需要**经 `uiRenderer` 服务取 `SlotView` 组件 —— 那是给「非槽组件」跨 bundle
 * 渲染槽内容用的间接层；本壳自己是 `root` 的槽组件，直接消费 props 即可）。
 *
 * 这里按红线 3 收窄成「本壳只用到的那一个键」，不 import 官方 slots 类型。
 */
export interface CelerSlotRenderShare {
  /**
   * 渲染一个已声明的子槽（`conversation` 对话区 / `corum.titlebar.session`
   * 会话顶栏段）。官方 `renderSlot` 按 SlotMap 静态收窄到本条目声明的 children。
   */
  readonly renderSlot: (
    key: 'conversation' | 'corum.titlebar.session' | 'corum.trajectory' | 'corum.distill' | 'corum.editor',
    owner: Record<string, never>,
  ) => ReactNode
  /**
   * 渲染会话顶栏段（`corum.titlebar.session` occupant，设计源 `AI 会话.pen`
   * `pg00524` 裁决：顶栏只留会话标题 + 右侧轨迹按钮，子 Agent 走面包屑）。
   *
   * 该槽的 occupant 由 `@corum/corum-ui-conversation` 的 `ConversationSessionHeader`
   * 在 apply 期注册（`apply.ts:786`）；celer 壳声明该槽（见 SlotMap）并**在此渲染** ——
   * 2026-12-25 之前只声明不渲染，顶栏 occupant 挂上了却看不见（无标题 / 无面包屑）。
   */
  readonly renderSessionHeader?: (owner: Record<string, never>) => ReactNode
  /** `session-maybe` 域子槽的会话作用域 Provider。 */
  readonly SessionProvider?: (props: { sessionId: string; children: ReactNode }) => ReactNode
}

/** 面板注册表的服务名。 */
export const PANEL_REGISTRY_SERVICE = 'panelRegistry'

/**
 * 会话域绑定源（`uiSession.adapter.current` 的窄化）：`getSnapshot().key !== undefined`
 * 表示槽机制当前绑定了主视图会话 ⇒ strict `session` 槽可安全渲染。
 */
export interface SessionBandSource {
  getSnapshot(): { key?: string } | undefined
  subscribe(listener: () => void): () => void
}

/**
 * 运行期平台（⑨-⑧ 收起入口按平台二选一）。
 *
 * 桥在就问桥；桥缺席退 UA 粗判；都判不出**保守按 win32**（不占红绿灯位）。
 * @returns 运行期平台。
 */
function resolvePlatform(): DrawerPlatform {
  const bridge = (window as unknown as {
    corumDesktop?: { getPlatform?: () => string }
  }).corumDesktop
  const fromBridge = bridge?.getPlatform?.()
  if (fromBridge === 'darwin' || fromBridge === 'win32' || fromBridge === 'linux') return fromBridge
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent
  if (/Mac|iPhone|iPad/.test(ua)) return 'darwin'
  if (/Win/.test(ua)) return 'win32'
  if (/Linux|X11/.test(ua)) return 'linux'
  return 'win32'
}

/**
 * 工作区手动排序的持久化桥（主进程 `desktop-settings.json`，经 IPC）。
 *
 * 与外观偏好（`appearance-prefs.ts`）同一套模式：真源在主进程，渲染层只是缓存。
 * host webserver 绑临时端口，每次重启全新 origin ⇒ localStorage 读回 null。
 * @returns 桥面（桥缺席时为 undefined）。
 */
function createWorkspaceOrderBridge(): WorkspaceOrderBridge | undefined {
  if (typeof window === 'undefined') return undefined
  const b = (window as unknown as {
    corumDesktop?: {
      getWorkspaceManualOrders?: () => Promise<Record<string, string[]>>
      setWorkspaceManualOrder?: (workspaceId: string, order: string[]) => Promise<void>
      getWorkspaceListPrefs?: () => Promise<{ sortMode: 'recency' | 'manual'; manualOrder: string[]; pinned: string[]; pinnedSessions: string[] }>
      setWorkspaceListPrefs?: (prefs: Partial<{ sortMode: 'recency' | 'manual'; manualOrder: string[]; pinned: string[]; pinnedSessions: string[] }>) => Promise<unknown>
    }
  }).corumDesktop
  if (b === undefined) return undefined
  return {
    getWorkspaceManualOrders: typeof b.getWorkspaceManualOrders === 'function' ? b.getWorkspaceManualOrders.bind(b) : undefined,
    setWorkspaceManualOrder: typeof b.setWorkspaceManualOrder === 'function' ? b.setWorkspaceManualOrder.bind(b) : undefined,
    getWorkspaceListPrefs: typeof b.getWorkspaceListPrefs === 'function' ? b.getWorkspaceListPrefs.bind(b) : undefined,
    setWorkspaceListPrefs: typeof b.setWorkspaceListPrefs === 'function' ? b.setWorkspaceListPrefs.bind(b) : undefined,
  }
}

/**
 * 会话行动作面（右键菜单用）。
 *
 * 能力按**事实**检测，缺席即 `undefined` ⇒ 菜单项不渲染（不留死按钮）：
 * - 重命名：`ctx.sessions.binding(id).session.rename(title)`（官方对象层，恒定提供）；
 * - 归档：`ctx.workspaces.archiveSession(id)`（官方对象层，恒定提供）；
 * - 分叉：双通道 —— 优先 `corumAgent/forkTaskAgent`（corum 泳道会话的自有实现，
 *   绕开官方 preset 解析）；该插件缺席（celer 内置 combo `plugins: []` ⇒ host 没挂，
 *   实测 404）时回退官方 `session/fork`（对官方 preset 会话仍可用）；
 * - 提炼经验：仅 `corumAgent/distillStart` 可达时提供（celer 未挂 `corum-agent`
 *   / `corum-memory` ⇒ **该项不渲染**，不留点了 404 的死按钮）。
 *
 * 能力探测走 `window.__DSH_BOOT__.entries`（渲染端已知的启动条目清单）——
 * 插件不在就**不发那一次必然 404 的请求**（浏览器 network 层会记一条 console error）。
 *
 * 全部包成 Promise；失败抛错由 face 折成文案。
 * @param ctx - client 根 context。
 * @returns 会话行动作面（可能为空对象）。
 */
function createSessionOps(ctx: ClientContext): SessionOps {
  const sessions = ctx.get('sessions', false) as {
    binding?: (id: string) => { session: { rename(title: string): Promise<{ ok: boolean; error?: { message: string } }> } } | undefined
  } | undefined
  const workspaces = ctx.get('workspaces', false) as {
    archiveSession?: (sessionId: string) => Promise<void>
  } | undefined
  const connection = ctx.get('connection', false) as { rpc?: CorumRpc } | undefined
  const rpc = connection?.rpc
  const hasPlugin = (packageName: string): boolean => {
    if (typeof window === 'undefined') return false
    const boot = (window as unknown as { __DSH_BOOT__?: { entries?: { id?: string; name?: string }[] } }).__DSH_BOOT__
    const entries = boot?.entries
    if (!Array.isArray(entries)) return false
    return entries.some(e => e.id === packageName || e.name === packageName)
  }
  const agentPlugin = hasPlugin('@corum/corum-agent')
  return {
    renameSession: typeof sessions?.binding === 'function'
      ? async (id: string, title: string) => {
        const binding = sessions.binding?.(id)
        if (binding === undefined) throw new Error(`未知会话 "${id}"`)
        const result = await binding.session.rename(title)
        if (!result.ok) throw new Error(result.error?.message ?? '重命名失败')
      }
      : undefined,
    archiveSession: typeof workspaces?.archiveSession === 'function'
      ? async (id: string) => { await workspaces.archiveSession?.(id) }
      : undefined,
    // 分叉：corum 端点优先（泳道会话绕开官方 preset 解析）；插件缺席 ⇒ 回退官方。
    forkSession: rpc === undefined
      ? undefined
      : async (id: string) => {
        if (agentPlugin) {
          const result = await rpc.call('/api', 'corumAgent/forkTaskAgent', { args: { sessionId: id } })
          if (result.ok) {
            const value = result.value as { sessionId?: string } | undefined
            return value?.sessionId
          }
          // 404 / 未注册 ⇒ 退回官方 fork（不是致命错误）。
          if (result.error?.code !== 'gateway/not-found' && result.error?.code !== 'gateway/unknown-route') {
            throw new Error(`${result.error.code}: ${result.error.message}`)
          }
        }
        const result = await rpc.call('/api', 'session/fork', { args: { request: { sessionId: id } } })
        if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
        const value = result.value as { sessionId?: string } | undefined
        return value?.sessionId
      },
    distillSession: agentPlugin && rpc !== undefined
      ? async (id: string) => {
        const result = await rpc.call('/api', 'corumAgent/distillStart', { args: { input: { sessionId: id } } })
        if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
      }
      : undefined,
  }
}

/** 内置面板清单（设计稿 ⑦ 面板清单表）。 */
export const BUILTIN_PANELS: readonly PanelDescriptor[] = [
  // ⑦-⑥：只有工作区不是满高 —— 它 = 上部 fill + 1px + 底部面板 150。
  { id: WORKSPACE_PANEL_ID, title: '工作区', kind: 'builtin', order: 10, fullHeight: false },
  // 编辑器面板：id 'editor' 是面板 tab 标识，渲染的槽是 'corum.editor'
  // （映射见 renderPanelContent 的 case 'editor'；与 trajectory 同款）。
  { id: 'editor', title: '编辑器', kind: 'builtin', order: 12 },
  // 设计稿 ⑦ 面板清单表：设置 = 内建面板（用户菜单「设置」/ Cmd+, → 打开为右区 tab）。
  { id: 'settings', title: '设置', kind: 'builtin', order: 15 },
  { id: 'messages', title: '消息中心', kind: 'builtin', order: 20 },
  // 轨迹面板（设计源 AI 会话.pen → vfglL）：默认**不打开**（设计稿「默认隐藏」），
  // 由会话顶栏的轨迹按钮（开发者模式门禁）toggle 打开/收起。
  { id: 'trajectory', title: '轨迹', kind: 'builtin', order: 25 },
  { id: 'testsuite', title: '测试中心', kind: 'extension', order: 30 },
  { id: 'browser', title: '浏览器', kind: 'extension', order: 40 },
]

/**
 * 面板内容渲染（设计稿 ⑦ 各面板的 slot 内容）。
 * @param id - 面板 id。
 * @param settingsFace - 设置数据面。
 * @param sessionsFace - 归档会话读面。
 * @param settingsNav - 设置中心的落页状态（section + 重挂载 nonce）。
 * @returns 面板内容。
 */
function renderPanelContent(
  id: string,
  settingsFace: SettingsFace,
  sessionsFace: SessionsFace | undefined,
  settingsNav: SettingsNavState,
  trajectorySlot: ReactNode,
  editorSlot: ReactNode,
): ReactNode {
  switch (id) {
    case WORKSPACE_PANEL_ID:
      return <WorkspacePanel />
    case 'messages':
      return <MessagesPanel />
    // 编辑器面板：面板 id 为 'editor'，内容 = `corum.editor` 槽（desktop occupant 零改动）。
    case 'editor':
      return (
        <div
          style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}
          data-celer-editor-panel="true"
        >
          {editorSlot}
        </div>
      )
    // 轨迹面板（设计源 AI 会话.pen → vfglL「形态 = 壳网格右列区域 corum.trajectory」）：
    // celer 无网格 ⇒ 落在右区 TAB 面板的 `trajectory` 面板，面板内容 = `corum.trajectory` 槽。
    case 'trajectory':
      return (
        <div
          style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}
          data-celer-trajectory-panel="true"
        >
          {trajectorySlot}
        </div>
      )
    // 设置 = 内建面板（设计稿 ⑦ 面板清单表）：渲染完整设置中心（826×960 面板）。
    // ⚠️ `PanelContainer` 以 `panel.id` 为 key 且关掉面板不卸载 ⇒ 单改 prop 不生效；
    // 用 nonce key 强制重挂载，否则「账户与用量」点完仍停在上一次的 section。
    case 'settings':
      return (
        <SettingsCenter
          key={`settings-${String(settingsNav.nonce)}`}
          face={settingsFace}
          sessions={sessionsFace}
          initialSection={settingsNav.section}
        />
      )
    default:
      return (
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          height: '100%', fontSize: 12, color: 'var(--celer-label-tertiary)',
        }}
        >
          {id} · 面板内容待接 occupant
        </div>
      )
  }
  void sessionsFace
}

/** 设置中心的落页状态（`openSettingsSection` 写、`renderPanelContent` 读）。 */
interface SettingsNavState {
  section: SettingsSectionId | undefined
  nonce: number
}

/**
 * 构造更新检查能力面（`updateChecker` RPC + 桌面桥的安装 IPC）。
 *
 * 红线 3：窄化为侧栏只需的四个方法，不 import 实现包；服务缺席 / 调用失败一律
 * **返回 undefined**（侧栏按「无更新」渲染，不抛错、不造版本号）。
 * @param rpc - 宿主 RPC 调用（`connection.rpc.call` 的窄化）。
 * @param install - 桌面桥的 `installUpdate`（缺席即无）。
 * @returns 更新能力面。
 */
function createUpdateApi(rpc: CorumRpc | undefined, install: ((path: string) => Promise<{ ok: boolean; error?: string }>) | undefined): UpdateApi {
  const call = async <T,>(method: string): Promise<T | undefined> => {
    if (rpc === undefined) return undefined
    try {
      const res = await rpc.call('/api', `updateChecker/${method}`, { args: {} })
      if (!res.ok) return undefined
      return res.value as T
    } catch {
      return undefined
    }
  }
  return {
    getUpdateState: async () => await call<CelerUpdateState>('getUpdateState'),
    checkForUpdates: async () => await call<CelerUpdateState>('check'),
    installUpdate: install,
  }
}

/** `connection.rpc.call` 的窄化信封。 */
interface CorumRpc {
  call(channel: string, endpoint: string, payload: { args: Record<string, unknown> }): Promise<
    { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } }
  >
}

/** 侧栏更新能力面。 */
interface UpdateApi {
  readonly getUpdateState: () => Promise<CelerUpdateState | undefined>
  readonly checkForUpdates: () => Promise<CelerUpdateState | undefined>
  readonly installUpdate?: ((path: string) => Promise<{ ok: boolean; error?: string }>) | undefined
}

/**
 * Client plugin body：provide 面板注册表 + 注册内置面板 + 把 CelerFrame 挂进 root 槽。
 * @param ctx - client root context.
 */
/**
 * 订阅面板注册表 + 侧栏会话数据（`useSyncExternalStore`）。
 *
 * ## 为什么需要这层包装
 *
 * 注册表是纯状态机，变更靠 `subscribe` 通知。若把 `core.getState()` 的**一次性快照**
 * 当 props 传给 CelerFrame，open/close 改了 core 却**不会触发重渲染** —— tab 条与内容区
 * 永远停在初始态（2026-12-19 实测：「+」打开消息中心后 tab 列表不变、底部面板不收起）。
 * 侧栏会话列表同理：`sessions` / `corumNavigation.selection` 的变更也必须经 uSES 订阅
 * 才能驱动重渲染（否则新建会话后列表不动、选中高亮不跟）。
 *
 * ⚠️ `getSnapshot` 必须返回**稳定引用** —— uSES 每次渲染都调它，引用一变就无限重渲染。
 * 故侧栏快照缓存引用，订阅回调里失效，由下一次 `getSnapshot` 重算。
 * @param props.registry - 面板注册表面。
 * @param props.sidebarSessions - 侧栏会话数据面（缺席则不订阅）。
 * @returns 骨架元素树。
 */
function CelerFrameSubscribed({
  registry, sidebarSessions, renderSlot, settingsNav, updateApi, sessionBand, renderPanelBase, ...rest
}: Omit<CelerFrameProps, 'panels' | 'onOpenPanel' | 'onClosePanel' | 'sidebarData' | 'onNewSession' | 'onSelectSession' | 'renderPanel'> & {
  registry: PanelRegistryFace
  sidebarSessions?: SidebarSessionsFace | undefined
  /** 设置中心落页的共享持有形（注入闭包 `renderPanel` 也读同一份）。 */
  settingsNav: SettingsNavState
  updateApi: UpdateApi
  /** 会话域绑定源（`uiSession.adapter.current`）：决定 strict `session` 槽能否渲染。 */
  sessionBand?: SessionBandSource | undefined
  /** 面板内容渲染（注入面提供：`(id, trajectorySlot, editorSlot) => ReactNode`）。 */
  renderPanelBase: (id: string, trajectorySlot: ReactNode, editorSlot: ReactNode) => ReactNode
  /** 官方机制：子槽渲染面由注册表按声明的 children 传下来（`PropsRenderSlots`）。 */
  renderSlot: CelerSlotRenderShare['renderSlot']
}): ReactElement {
  const [navVersion, setNavVersion] = useState(0)
  /**
   * 打开设置中心并按 section 落页。
   *
   * ⚠️ `PanelContainer` 以 `panel.id` 为 key 且关掉面板不卸载 ⇒ 只改 prop 不会
   * 重挂载（用户点了「账户与用量」仍停在上一次的 section）。故这里写共享的
   * `settingsNav` 并推 nonce（`renderPanelContent` 拿它当 `SettingsCenter` 的
   * `key`），同时 `setNavVersion` 触发本组件重渲染（否则注入闭包建的旧元素树
   * 不会重渲染）。
   */
  const openSettingsSection = useCallback((section: string) => {
    settingsNav.section = section as SettingsSectionId
    settingsNav.nonce += 1
    setNavVersion(v => v + 1)
    registry.open('settings')
  }, [registry, settingsNav])
  void navVersion
  const panels = useSyncExternalStore(
    useCallback((listener: () => void) => registry.subscribe(() => { listener() }), [registry]),
    () => registry.getState(),
  )
  const sidebarCache = useRef<{ data: SidebarData | undefined }>({ data: undefined })
  const subscribeSidebar = useCallback((listener: () => void) => {
    if (sidebarSessions === undefined) return () => {}
    const invalidate = (): void => {
      sidebarCache.current = { data: undefined }
      listener()
    }
    const off = sidebarSessions.subscribe(invalidate)
    // ⚠️ **就绪重试**（2026-12-22 实机：工作区恒 0 的真根因）：
    // 壳的 apply 早于 `workspaces` / `sessions` 的 `phase: pending → ready`，首次
    // `getSnapshot()` 拿到空表并被缓存；而快照源**只在数据真变化时通知**
    // （实测 `workspaces.list.subscribe` 在 items 早已 30 项且 ready 时 fired 次数 = 0）
    // ⇒ 缓存永远不失效。
    //
    // ❌ 不能让 `getSnapshot` 在未就绪时返回新对象 —— uSES 契约要求它**无条件**
    // 返回稳定引用，否则「Maximum update depth exceeded」（React error #185）把
    // root 槽打崩（已实测两次）。
    //
    // ✅ 故在**订阅侧**轮询就绪：就绪那一刻主动失效一次缓存，此后停止轮询。
    let retryTimer: number | undefined
    const poll = (): void => {
      if (sidebarSessions.isDataReady()) {
        invalidate()
        return
      }
      retryTimer = window.setTimeout(poll, 150)
    }
    poll()
    return () => {
      off()
      if (retryTimer !== undefined) window.clearTimeout(retryTimer)
    }
  }, [sidebarSessions])
  // ⚠️ `getSnapshot` **必须永远返回稳定引用**（uSES 每次渲染都调它；返回新对象就
  // 触发「Maximum update depth exceeded」把 root 槽打崩 —— React error #185，
  // 2026-12-22 实机两次）。故缓存只在 subscribe 回调 / 就绪轮询里失效。
  const sidebarData = useSyncExternalStore(
    subscribeSidebar,
    () => {
      if (sidebarSessions === undefined) return undefined
      const cached = sidebarCache.current.data
      if (cached === undefined) sidebarCache.current = { data: sidebarSessions.getSnapshot() }
      return sidebarCache.current.data
    },
  )
  // 侧栏工作区动作面（从 sidebarSessions face 构造，传给 CelerFrame → CelerSidebar）。
  const sidebarActions: SidebarActions | undefined = sidebarSessions === undefined ? undefined : {
    // 导航选中态（2026-12-26 Q4）：选中页由 sidebarSessions face 唯一持有，
    // 集成中心子项展开 / 任务高亮都由它派生（不写死、不再本地展开 state）。
    onSelectNav: (id: string) => { sidebarSessions.selectNav(id) },
    onToggleWorkspace: (id: string) => { sidebarSessions.toggleWorkspace(id) },
    onCreateWorkspace: () => { void sidebarSessions.createWorkspace() },
    onRenameWorkspace: (workspaceId: string, title: string) => { void sidebarSessions.renameWorkspace(workspaceId, title) },
    onRemoveWorkspace: (workspaceId: string) => { void sidebarSessions.removeWorkspace(workspaceId) },
    onOpenWorkspaceFolder: (_workspaceId: string, _path: string) => {
      // 「打开文件夹」需要主进程的 shell.openPath —— 现阶段先不接线（设计稿 ⋯ 菜单有入口，
      // 实际打开行为由父 Agent 在实机验收时决定是否接 window.corumDesktop 的文件系统桥）。
    },
    onCreateSessionInWorkspace: (workspaceId: string) => { void sidebarSessions.createSession(workspaceId) },
    onSetWorkspaceFocus: (workspaceId: string | undefined) => { sidebarSessions.setFocusedWorkspaceId(workspaceId) },
    onSetSortMode: (mode: SortMode, target: SortTarget) => { sidebarSessions.setSortMode(mode, target) },
    onSaveManualOrder: (workspaceId: string, order: string[]) => { sidebarSessions.saveManualOrder(workspaceId, order) },
    onSaveWorkspaceListOrder: (order: string[]) => { sidebarSessions.saveWorkspaceListOrder(order) },
    onTogglePinWorkspace: (workspaceId: string) => { sidebarSessions.togglePinnedWorkspace(workspaceId) },
    onTogglePinSession: (sessionId: string) => { sidebarSessions.togglePinnedSession(sessionId) },
    // 会话行右键菜单（2026-12-23）：能力位来自 face.capabilities2，缺席即菜单项不渲染。
    onRenameSession: (sessionId: string, title: string) => sidebarSessions.renameSession(sessionId, title),
    onArchiveSession: (sessionId: string) => sidebarSessions.archiveSession(sessionId),
    onForkSession: (sessionId: string) => sidebarSessions.forkSession(sessionId),
    onDistillSession: (sessionId: string) => sidebarSessions.distillSession(sessionId),
    sessionMenuCapabilities: {
      rename: sidebarSessions.capabilities2.renameSession,
      archive: sidebarSessions.capabilities2.archiveSession,
      fork: sidebarSessions.capabilities2.forkSession,
      distill: sidebarSessions.capabilities2.distillSession,
    },
  }

  // 是否有主视图会话（`uiSession.adapter.current.key !== undefined`）。
  // 只有它有值时才能渲染 strict `session` 槽 `corum.titlebar.session`，
  // 否则渲染器直接抛 `SlotAssemblyError` 整页白屏（2026-12-25 实测）。
  // uSES 契约：getSnapshot 必须返回稳定引用 —— 这里返回的是**布尔原始值**，天然稳定。
  const hasSession = useSyncExternalStore(
    useCallback((listener: () => void) => sessionBand?.subscribe(listener) ?? (() => {}), [sessionBand]),
    () => (sessionBand?.getSnapshot()?.key !== undefined),
  )
  /** 当前会话 id（副栏切换器按它找「并行子 Agent」名单；uSES 返回字符串原始值，稳定）。 */
  const currentSessionId = useSyncExternalStore(
    useCallback((listener: () => void) => sessionBand?.subscribe(listener) ?? (() => {}), [sessionBand]),
    () => sessionBand?.getSnapshot()?.key,
  )

  return (
    <CelerFrame
      {...rest}
      renderPanel={id => renderPanelBase(id, renderSlot('corum.trajectory', {}), renderSlot('corum.editor', {}))}
      distillArchive={renderSlot('corum.distill', {})}
      currentSessionId={currentSessionId}
      panels={panels}
      onOpenPanel={id => { registry.open(id) }}
      onClosePanel={id => { registry.close(id) }}
      sidebarData={sidebarData}
      /* 未读数与侧栏 footer 的铃铛角标同源（notifications store 的真实未读；0 = 不显示）。 */
      unread={sidebarData?.foot.unread ?? 0}
      onNewSession={sidebarSessions === undefined ? undefined : () => { void sidebarSessions.createSession() }}
      onSelectSession={sidebarSessions === undefined ? undefined : (id: string) => { void sidebarSessions.selectSession(id) }}
      sidebarActions={sidebarActions}
      onOpenSettingsSection={openSettingsSection}
      getUpdateState={updateApi.getUpdateState}
      checkForUpdates={updateApi.checkForUpdates}
      installUpdate={updateApi.installUpdate}
      conversation={renderSlot('conversation', {})}
      sessionHeader={hasSession ? renderSlot('corum.titlebar.session', {}) : undefined}
    />
  )
}

export function apply(ctx: ClientContext): void {
  const core = createPanelRegistryCore()
  const listeners = new Set<(state: PanelRegistryState) => void>()
  const notify = (state: PanelRegistryState): void => {
    for (const listener of [...listeners]) listener(state)
  }
  const registry: PanelRegistryFace = {
    register: (descriptor: PanelDescriptor) => {
      notify(core.register(descriptor))
      return () => { notify(core.unregister(descriptor.id)) }
    },
    getState: () => core.getState(),
    open: (id) => { notify(core.open(id)) },
    close: (id) => { notify(core.close(id)) },
    focus: (id) => { notify(core.focus(id)) },
    closeOthers: (id) => { notify(core.closeOthers(id)) },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }

  const platform = resolvePlatform()
  // 装配设置中心数据面：任何服务读写抛错都不该拖垮壳（否则整个 celer 插件 failed、
  // 应用停在启动失败页）。组装失败时退化成一个空 face —— 各页给事实说明。
  let settingsFace: SettingsFace
  try {
    settingsFace = assembleSettingsFace(ctx)
  } catch (error) {
    console.error('[celer-shell] settings face assembly failed', error)
    settingsFace = {}
  }
  let sessionsFace: SessionsFace | undefined
  try {
    sessionsFace = assembleSessionsFace(ctx)
  } catch (error) {
    console.error('[celer-shell] sessions face assembly failed', error)
    sessionsFace = undefined
  }

  // 侧栏会话数据面（真实 `sessions` / `workspaces` / `corumNavigation` / `uiSession`）。
  // 四个服务都按可选取（红线 4 的可选口径）：任一缺席时对应能力降级，绝不抛错拖垮壳。
  // 手动排序持久化走主进程 IPC（desktop-settings.json），不用 localStorage。
  let sidebarSessions: SidebarSessionsFace | undefined
  try {
    const sessions = ctx.get('sessions', false) as SessionsServiceFace | undefined
    const workspaces = ctx.get('workspaces', false) as WorkspacesServiceFace | undefined
    const navigation = ctx.get('corumNavigation', false) as NavigationServiceFace | undefined
    const uiSession = ctx.get('uiSession', false) as UiSessionServiceFace | undefined
    // 未读消息角标的真实数据源（`notifications` store，由 corum-desktop 的 client 半
    // provide；cordis 服务，红线 1 合规）。可选口径 + `false` 兜底 ⇒ 缺席时未读 0。
    const notifications = ctx.get('notifications', false) as NotificationsServiceFace | undefined
    const orderBridge = createWorkspaceOrderBridge()
    if (sessions !== undefined) {
      sidebarSessions = createSidebarSessionsFace(
        sessions, workspaces, navigation, uiSession, orderBridge, Date.now(),
        createSessionOps(ctx), notifications,
      )
    }
  } catch (error) {
    console.error('[celer-shell] sidebar sessions face assembly failed', error)
    sidebarSessions = undefined
  }

  // 设置中心的落页状态（`openSettingsSection` 写、`renderPanelContent` 读）。
  // 用普通对象（不是 React state）：注入闭包 `renderPanel` 与 CelerFrameSubscribed
  // 必须共享同一份引用。
  const settingsNav: SettingsNavState = { section: undefined, nonce: 0 }

  /**
   * 会话域绑定源（`uiSession.adapter.current`）：`key !== undefined` = 有主视图会话。
   *
   * 用途：`corum.titlebar.session` 是 **strict `session` 槽** —— 无绑定时渲染会抛
   * `SlotAssemblyError: strict session slot 'corum.titlebar.session' rendered without a
   * scope binding` 整页白屏（2026-12-25 实测）。判据必须取**槽机制自己那份绑定**
   * （`uiSession.adapter.current`），不是列表选择态（见 `corum-ui-titlebar/TitleBar.tsx:66`）。
   */
  let sessionBand: SessionBandSource | undefined
  try {
    const uiSession = ctx.get('uiSession', false) as UiSessionServiceFace | undefined
    const current = uiSession?.adapter?.current
    if (current !== undefined && typeof current.getSnapshot === 'function') {
      sessionBand = {
        getSnapshot: () => current.getSnapshot(),
        subscribe: listener => current.subscribe?.(listener) ?? (() => {}),
      }
    }
  } catch {
    sessionBand = undefined
  }

  // 侧栏「检查更新」的能力面：`connection.rpc.call` 的 updateChecker RPC（服务缺席
  // / 调用失败一律 undefined ⇒ 按「无更新」渲染）+ 桌面桥的安装 IPC。
  const connection = ctx.get('connection', false) as { rpc?: CorumRpc } | undefined
  const installUpdate = typeof window === 'undefined'
    ? undefined
    : (window as unknown as {
      corumDesktop?: { installUpdate?: (path: string) => Promise<{ ok: boolean; error?: string }> }
    }).corumDesktop?.installUpdate
  const updateApi: UpdateApi = createUpdateApi(
    connection?.rpc,
    // 包一层箭头：`corumDesktop` 的成员被解构后丢失 `this`，与其它桥接调用同法。
    installUpdate === undefined ? undefined : (path: string) => installUpdate(path),
  )

  // 用量统计弹窗的数据面：读 `session/list`（与设置中心「账户与用量」同一条 RPC）。
  // RPC 缺席 / 失败 ⇒ 返回 undefined（弹窗按「不可用」显示 —，不编造）。
  const rpc = connection?.rpc
  const loadUsageRows = rpc === undefined
    ? undefined
    : async (): Promise<unknown> => {
      try {
        const res = await rpc.call('/api', 'session/list', { args: { _request: { limit: 500 } } })
        if (!res.ok) return undefined
        return res.value
      } catch {
        return undefined
      }
    }

  ctx.effect(() => {
    // 设计 token 写入根元素（--celer-*）。
    //
    // 主题由 **`ctx.theme`** 驱动（官方 ui-theme 服务，celer 行未禁）：`getTheme()` 的
    // `colorScheme` 是已解析的 light/dark（preference=system 时按 OS 解析）。
    // ⚠️ 旧实现只看 `body[data-ds-dark-theme]` 属性 + `prefers-color-scheme` —— 而
    // 把该属性写上去的 `ThemePresenter` 是 `ide-shell`（celer 禁用它）挂的 ⇒ celer 下
    // 「外观主题」改完只落盘、DOM 不变（用户实测「不起作用」）。现在自己订阅 theme/change，
    // 并把 resolved scheme 传给 applyTokens（不依赖 DOM 属性）。
    // 外观本地偏好（界面字体 / 字号 / 密度）：启动即**从主进程读**并投影到根变量。
    //
    // 真源在主进程（desktop-settings.json）而不是 localStorage —— host webserver 绑
    // 临时端口，每次重启都是全新 origin，localStorage 读回 null（LESSONS §10.31；
    // 2026-12-21 Windows 真机复现）。桥读是异步的，所以先用缓存投影一次（避免闪一下
    // 默认字号），读回来再覆盖。
    applyAppearanceVars()
    void loadAppearancePrefs()

    /**
     * 把当前主题快照投影到 DOM（tokens + body 深色属性）。
     *
     * ⚠️ **防重入**：下面有 MutationObserver 监听 `data-ds-dark-theme`（兜底外部改属性），
     * 而本函数又会写该属性 ⇒ 不加护栏会 **setAttribute → observer → applyFromTheme →
     * setAttribute …** 无限循环把页面卡死（2026-12-21 实测：eval 超时 15s）。
     * 用 `applying` 标志 + 「值没变就不写」双保险。
     */
    let applying = false
    /** 上一次写进 body 的 token 名（撤回集，照 ThemePresenter 的 appliedTokens 语义）。 */
    let appliedTokens: string[] = []
    const applyFromTheme = (): void => {
      if (applying) return
      applying = true
      try {
        const theme = ctx.get('theme') as {
          getTheme?: () => {
            active?: { colorScheme?: string; tokens?: Record<string, string> }
            fontSizes?: { text?: number }
          }
        } | undefined
        const snapshot = theme?.getTheme?.()
        const scheme = snapshot?.active?.colorScheme
        const dark = scheme === 'dark' ? true : scheme === 'light' ? false : undefined
        applyTokens(document.documentElement, dark)
        // 会话渲染层（corum-ui-chat / corum-ui-conversation）读的是 `--corum-*` 一批
        // 变量：celer 禁了 ide-shell ⇒ 它们的唯一写入者不在场（实测 `--corum-glass-1`
        // 为空 ⇒ 卡片全透明）。从共享设计盘（ui-base/corum-tokens）投影同一份值。
        applyCorumVars(document.documentElement, dark ?? isDarkTheme())
        // 官方 `--dsw-alias-*` 盘：由 theme 服务组合（含 `overrideTokens('corum-glass')`
        // 层）后**放进 snapshot.active.tokens**，但把它写进 DOM 是官方 ThemePresenter /
        // corum-ui-base ThemePresenter 的职责 —— celer 禁了 ide-shell、又没挂 base 的
        // 那个 presenter ⇒ `--dsw-alias-*` 一个都没写（实测 `--dsw-alias-label-primary`
        // 还是官方蓝灰 `#f9fafb`）。这里照 ThemePresenter 的同一语义补写：
        // 清掉上一轮写入 → 写本轮全部 → 记撤回集。
        const body = typeof document === 'undefined' ? null : document.body
        if (body !== null && snapshot?.active?.tokens !== undefined) {
          for (const name of appliedTokens) body.style.removeProperty(name)
          appliedTokens = []
          for (const [name, value] of Object.entries(snapshot.active.tokens)) {
            body.style.setProperty(name, value)
            appliedTokens.push(name)
          }
        }
        // color-scheme（原生 UA chrome）+ 正文字号轴（`--dsh-content-font-size`）：
        // 同 ThemePresenter 的活；celer 下无人写，补上（会话区 CSS 消费它）。
        // 阶段 3（Q8 用户拍板）：会话区正文基线改为设计稿 15px（`uPedP` / 气泡 `v7hJIp`），
        // 缩放仍跟随 celer「界面字号」偏好 `--corum-ui-font-scale`（默认 1 ⇒ 15px）。
        // 原先这里把 ui-theme 的 `fontSizes.text`（:9333 profile 里是 17px）直接写进来，
        // 会话正文被固定顶到 17；改为「15px * 界面字号比例」，用户调字号时按比例缩放。
        if (typeof document !== 'undefined') {
          document.documentElement.style.colorScheme = scheme ?? ''
          body?.style.setProperty('--dsh-content-font-size', 'calc(15px * var(--corum-ui-font-scale, 1))')
          // Q8：设计稿正文 15px / line-height 1.6（24px）。ui-theme 在 body 上把
          // `--dsh-content-font-delta` 声明为 `size - 14px`（15 时 = 1px，行高会被
          // 顶成 25px）；这里同一元素内联覆写为 `size * 1.6 - 24px`（默认 0px），
          // body 上派生的 `--dsw-font-markdown-*` 行高 token 随之回到 24px，缩放时
          // 仍按 1.6 比例跟随（18px → 28.8px）。必须在 body 上写：markdown token 在
          // body 处求值，写在后代无效。
          body?.style.setProperty('--dsh-content-font-delta', 'calc(15px * var(--corum-ui-font-scale, 1) * 1.6 - 24px)')
        }
        // 官方组件（`--dsw-*` 盘）读 body[data-ds-dark-theme]；celer 禁了 ide-shell，
        // 那个 ThemePresenter 没人挂 ⇒ 自己按同一语义维护它（存在=深色，值是空串）。
        if (body !== null) {
          const has = body.hasAttribute('data-ds-dark-theme')
          if (dark === true && !has) body.setAttribute('data-ds-dark-theme', '')
          else if (dark === false && has) body.removeAttribute('data-ds-dark-theme')
        }
      } finally {
        applying = false
      }
    }
    // 设计盘 · 官方 alias 覆盖层（`--dsw-alias-*`，深浅双值随主题自动组合）：
    // 与 ide-shell 同一个 source 名（`corum-glass`）+ 同一份 GLASS_TOKENS ——
    // 两个壳的官方组件配色因此逐字一致。overrideTokens 内部会 publish（emit
    // theme/change）⇒ 下面的 offTheme 订阅到后会重跑 applyFromTheme。
    const disposeTokens = ctx.theme.overrideTokens('corum-glass', GLASS_TOKENS)
    applyFromTheme()
    const offTheme = ctx.on('theme/change', () => { applyFromTheme() })
    const media = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null
    const onScheme = (): void => { applyFromTheme() }
    media?.addEventListener('change', onScheme)
    // 兜底：外部直接改 body 属性（旧壳 / 其它插件）时也能跟上（防重入见上）。
    const themeObserver = new MutationObserver(() => { applyFromTheme() })
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })

    const disposeRegistry = ctx.reflect.provide(PANEL_REGISTRY_SERVICE, registry)

    // `layout` 极简能力面：仅为让 `@corum/corum-ui-chat` 过 inject 门禁（它的
    // `inject` 硬声明 `layout`，而 celer 里官方 ui-layout + corum-ide-ui 都被禁）。
    // 必须在 root 的**同步 apply 体**里 provide（放嵌套 inject 块会被兄弟 bundle 看不见）。
    // 见 celer-layout.ts 头注释：三处 chat 消费都是 optional-call，缺面即降级。
    // 会话分栏状态（红线 1：跨 bundle 共享面走 cordis 服务；本实例同时喂给
    // `layout.openSplitPane`（chat 调）与 root 槽注入（壳渲染））。
    const splitPane = createSplitPaneStore()
    // 记忆归档（取片台）的打开信号源（P8：distill 卡 / corum-memory 经 layout 面共用）。
    const distillArchive = createDistillArchiveStore()
    const disposeLayout = ctx.reflect.provide('layout', createCelerLayout(splitPane, distillArchive, registry))

    // `sidebarWorkspaceFocus`：跨 bundle 共享的侧栏工作区焦点面（红线 1，供 corum-ui-conversation
    // 空态工作区胶囊读焦点与订阅变更）。与 layout 同处根同步 apply 体内 provide（兄弟 bundle 可见）。
    const disposeWorkspaceFocus = ctx.reflect.provide('sidebarWorkspaceFocus', {
      getFocusedWorkspaceId: () => sidebarSessions?.expandedWorkspace(),
      subscribe: (listener: () => void): (() => void) => {
        if (sidebarSessions === undefined) return () => {}
        return sidebarSessions.subscribe(listener)
      },
      setFocusedWorkspaceId: (id: string | undefined): void => {
        sidebarSessions?.setFocusedWorkspaceId(id)
      },
    })

    /**
     * 副栏切换器（设计源 `AI 会话.pen` → `Ey88X` C 板「最多两栏，并行靠换人不加栏」）
     * 的数据面：读父会话的**直接子会话目录**（rc3 在 `sessions.list` 的
     * `projectionsBySession[parentId].values.subagentCatalog`，与旧壳 session-bar 同源）。
     *
     * 返回 { id, title, running }；标题从 `byId[childId].displayTitle` 取，缺则退回投影
     * 条目的 label。读不到就返回空数组（不编造名单）。
     */
    const readSubagentPeers = (parentId: string): readonly { id: string; title: string; running: boolean }[] => {
      try {
        const sessions = ctx.get('sessions', false) as
          | {
            list?: { getSnapshot?: () => {
              byId?: Record<string, { displayTitle?: string; running?: boolean } | undefined>
              projectionsBySession?: Record<string, { values?: { subagentCatalog?: readonly { id: string; label?: string }[] } } | undefined>
            } }
            refreshProjections?: (id: string) => void
          }
          | undefined
        const snapshot = sessions?.list?.getSnapshot?.()
        const catalog = snapshot?.projectionsBySession?.[parentId]?.values?.subagentCatalog ?? []
        if (catalog.length === 0) sessions?.refreshProjections?.(parentId)
        return catalog.map(entry => ({
          id: entry.id,
          // 名字优先取投影条目的 `label`（= 派活时给的 description，如「研究 · 索引对账」），
          // 缺了才退回会话标题（那是首条用户消息，四个并行子 Agent 往往一模一样 ⇒ 认不出谁是谁）。
          title: entry.label ?? snapshot?.byId?.[entry.id]?.displayTitle ?? entry.id,
          running: snapshot?.byId?.[entry.id]?.running === true,
        }))
      } catch {
        return []
      }
    }
    /** 订阅会话列表变更（切册 / 子会话新增 / running 变化都触发 → 切换器名单保鲜）。 */
    const subscribeSessionList = (listener: () => void): (() => void) => {
      try {
        const sessions = ctx.get('sessions', false) as
          | { list?: { subscribe?: (cb: () => void) => () => void } }
          | undefined
        const off = sessions?.list?.subscribe?.(listener)
        return typeof off === 'function' ? off : () => {}
      } catch {
        return () => {}
      }
    }

    const disposes: Array<() => void> = []
    for (const panel of BUILTIN_PANELS) disposes.push(registry.register(panel))
    // 设计稿 ①：默认打开工作区 + 三个 tab（工作区 / 测试中心 / 浏览器）。
    registry.open(WORKSPACE_PANEL_ID)
    registry.open('testsuite')
    registry.open('browser')
    registry.focus(WORKSPACE_PANEL_ID)

    const disposeRoot = ctx.slots.register(
      {
        name: 'root',
        children: {
          // 对话区：声明权在壳（本壳是它的排他渲染者），occupant 由
          // `@corum/corum-ui-conversation` 经 `ctx.slots.inject('conversation', …)`
          // 填（inject 保证「声明先于注册」的时序）。scope 与 ide 壳同款：
          // `session-maybe` —— 没有选中会话时 occupant 渲染空态分支。
          conversation: { kind: 'single', scope: 'session-maybe' },
          // 会话顶栏段：conversation fork 在 apply 期 `slots.register` 它（apply.ts:786），
          // 注册要求父条目先声明 —— 本壳不声明，conversation 的 fiber 直接 FAILED
          // （`slot "corum.titlebar.session" is not declared`，2026-12-22 实机抓到）。
          // celer 不挂 titlebar 包，故声明权收归本壳；本壳不渲染它（会话栏有自己
          // 的顶栏位），声明只为让 occupant 挂得上。
          'corum.titlebar.session': { kind: 'single', scope: 'session' },
          // 轨迹区域（设计源 AI 会话.pen → vfglL）：occupant 由 corum-ui-trajectory 注册
          // （apply 期 slots.inject('corum.trajectory')）。celer 无网格 ⇒ 渲染在右区
          // TAB 面板的 `trajectory` 面板里（renderPanelContent 的 case）。
          'corum.trajectory': { kind: 'single', scope: 'session-maybe' },
          // 记忆归档（取片台）：occupant 由 corum-memory 注册；celer 把它挂在一个
          // 常驻零尺寸容器里 —— LightTable 自己是 `position: fixed` 的 portal，
          // 只要 occupant 挂载即可显示（不占布局）。
          'corum.distill': { kind: 'single', scope: 'root' },
          // 编辑器区域：occupant 由 corum-desktop（desktop/src/client/index.ts:329）
          // 注册；celer 无网格 ⇒ 渲染在右区 TAB 面板的 `editor` 面板里。
          'corum.editor': { kind: 'single', scope: 'root' },
        },
        inject: () => ({
          platform,
          registry,
          sidebarSessions,
          settingsNav,
          updateApi,
          loadUsageRows,
          sessionBand,
          splitPane,
          readSubagentPeers,
          subscribeSessionList,
          scopedSlots: (ctx.get('uiRenderer') as { SessionScopeOverride?: unknown; SlotView?: unknown } | undefined),
          renderPanelBase: (id: string, trajectorySlot: ReactNode, editorSlot: ReactNode) => renderPanelContent(id, settingsFace, sessionsFace, settingsNav, trajectorySlot, editorSlot),
        }),
      },
      CelerFrameSubscribed,
    )

    // 会话顶栏轨迹按钮（设计源 AI 会话.pen → vfglL）：
    // occupant 挂在 `conversation.session.header.utilities`（list 槽，id 'trajectory-button'）。
    // 按钮的 active = 面板注册表里 `trajectory` 是否打开；toggle = registry.open/close。
    // 槽是本壳声明的 `corum.titlebar.session` 条目的 children（conversation fork 注册）。
    const TrajectoryButtonOccupant = (): ReactElement => {
      const state = useSyncExternalStore(
        useCallback((listener: () => void) => registry.subscribe(() => { listener() }), [registry]),
        () => registry.getState(),
      )
      // Q2 用户 2026-12-26 拍板：顶栏只放**恒显**轨迹钮（开发者模式门禁取消 ⇒
      // 原先「门禁关闭自动收起轨迹区域」的 effect 一并移除）。
      const active = state.active === 'trajectory' && state.open.includes('trajectory')
      return (
        <TrajectoryButton
          active={active}
          onToggle={() => {
            if (state.open.includes('trajectory')) registry.close('trajectory')
            else registry.open('trajectory')
          }}
        />
      )
    }
    const disposeTrajectoryBtn = ctx.slots.inject('conversation.session.header.utilities', () =>
      ctx.slots.register({
        name: 'conversation.session.header.utilities',
        id: 'trajectory-button',
        order: 0,
      }, TrajectoryButtonOccupant))

    return () => {
      disposeRoot()
      void disposeTrajectoryBtn()
      for (const d of disposes) d()
      media?.removeEventListener('change', onScheme)
      themeObserver.disconnect()
      offTheme()
      disposeTokens()
      void disposeLayout()
      void disposeWorkspaceFocus()
      void disposeRegistry()
    }
  }, 'celer-shell: tokens + panel registry + root frame')
}

/** 导出主题判据供测试与外部复用。 */
export { isDarkTheme }
