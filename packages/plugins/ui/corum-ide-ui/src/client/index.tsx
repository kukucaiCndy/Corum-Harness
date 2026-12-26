/**
 * @corum/corum-ide-ui client half — the IDE shell plugin (the one always-on IDE
 * plugin; it holds NO business content, only the region system).
 *
 * One register() call contributes IdeAppFrame into the runtime's built-in
 * 'root' slot and, in the same breath, declares every slot the IDE composes
 * (declaration = exclusive render authority):
 *
 *   - The INHERITED official slots, re-declared with the same keys and
 *     contracts so official plugins mount unchanged: `conversation`
 *     (ui-conversation), `details` (its DetailsPanel drawer), `shell.overlay`,
 *     and `sidebar.settings` (ui-settings-general — disabling ui-sidebar
 *     strands this seat, so the shell re-declares it and renders it in the
 *     left column's foot).
 *   - The shell's OWN `corum.*` region slots (columns / bars / drawer /
 *     overlay / floating mount): `corum.sidebar`, `corum.editor`,
 *     `corum.tabStrip`, `corum.panel`,
 *     `corum.floating`. The official `sidebar` slot is deliberately NOT
 *     re-declared — the shell's left column content lives in `corum.sidebar`
 *     (official ui-sidebar is disabled in IDE mode).
 *
 * Plus: the layout store + the `ctx.layout` panel-action face (the official
 * ILayout exact semantics — toggleSidebar/openDetails/closeDetails — so
 * ui-conversation / app-shell resolve it unchanged), the
 * ThemePresenter (forked from ui-layout: body palette projection **+ the content
 * font-size axis `--dsh-content-font-size`** — official ui-layout is disabled in
 * IDE mode, so the shell owns this duty; the font-size axis was missing until
 * 2026-09-16, which made the「会话正文字号」setting write-only, see
 * `corum-ui-base/src/client/theme-presenter.ts`), the
 * `corum-glass` token override layer, and the glass CSS / ambient glow /
 * font stack / reduced-motion degradation (theme.css, inlined at build).
 */
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { type Context as ClientContext } from '@deepseek-ai/cordis'
import type { ReactElement, ReactNode } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import type { GridActions, PanelActions, SidebarMode } from './service.ts'
import { IdeAppFrame } from './AppFrame.tsx'
// 集成中心（PR4）：面板本体 + 三个内容子槽的 owner 面类型（真源在组件文件，
// 本文件只消费——SlotMap 登记与 root children 两处都引用同一个类型，不各写一份）。
// PR 公开降级：`INTEGRATIONS_SECTIONS` / `INTEGRATIONS_SECTION_SLOTS` 是**值**
// （下面按真实 occupant 算页签集合，槽键与页签键的映射只有那一份真源）。
import {
  INTEGRATIONS_SECTIONS, INTEGRATIONS_SECTION_SLOTS,
  type IntegrationsOccupied, type IntegrationsPageOwnerProps, type IntegrationsSection,
} from './IntegrationsFrame.tsx'
import {
  SessionStatusPill, SessionTrajectoryButton, SessionDetailsButton, FloatingCloseButton,
  SESSION_BAR_IDS, SESSION_BAR_SLOTS, TRAJECTORY_REGION,
  type RevealOutcome,
} from './session-bar.tsx'
import type { RemoteEventFace } from './session-bar.tsx'
import type { ReadChildProgress } from './session-bar.tsx'
import type { SubagentCatalogEntry } from './session-bar.tsx'
import { createLayoutStore } from './stores.ts'
import { LayoutController } from './service.ts'
import {
  createPanelRegistryCore, WORKSPACE_PANEL_ID,
  type PanelDescriptor, type PanelRegistryFace, type PanelRegistryState,
} from './panel-registry.ts'
import { Blocks, FolderKanban, Lock, MessageSquare, Search } from 'lucide-react'
import { ThemePresenter, GLASS_TOKENS, applyCorumVars } from '@corum/corum-ui-base/client'
import { applyUiFontScale, subscribeUiFontBase } from './ui-font-scale.ts'
import { applyUiDensity, subscribeUiDensity } from './ui-density.ts'
import { applyUiFontFamily, subscribeUiFontFamily } from './ui-font-family.ts'
import { TestModule } from './TestModule.tsx'
import { setAclElevation, clearAclElevation, getAclElevationSnapshot, subscribeAclElevation } from './acl-elevation.ts'
import { registerSlot, getSlotMeta, drainPendingSlots } from '@corum/corum-ui-base/client'
import type { SlotMeta, SlotRegistryFace } from '@corum/corum-ui-base/client'
import { makeCorumRpcCall } from '@corum/corum-rpc-client/client'
import type { CorumRpcCall } from '@corum/corum-rpc-client/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { SettingsShell } from './SettingsShell.tsx'
import type { CorumEditorCapable, UpdateApi, UpdateState } from './update/update-api.ts'
import type {
  SettingsOnboardingStep, SettingsRootInjected, SettingsSectionRow,
} from './shell-contract.ts'
import { CloseLabel, HeaderContent, TriggerContent } from './settings-chrome.tsx'
import { SECTION_DEFS } from './settings/SettingsSections.tsx'
import { DataSection } from './settings/sections/SettingsDataSection.tsx'
import {
  SessionArchiveContext,
  type SessionArchiveCapable,
  type SessionArchiveResolver,
} from './settings/sections/useSessionArchiveCapability.tsx'
import { AppearanceSection } from './settings/sections/SettingsAppearanceSection.tsx'
import { CorumRpcContext, CorumSettingsContext, EditorDisplayPrefsContext, FontPrefsContext, NotificationPrefsContext, type CorumSettingsFace, type EditorDisplayPrefsService } from './settings/shared.tsx'
import { createOptionalAccountSource, type AccountSourceContext } from './account-source.ts'
import { SettingsSectionHost } from './settings/SettingsSectionHost.tsx'
import { en as settingsEn, zh as settingsZh, type SettingsKey } from './settings-locales.ts'
import type {
  SettingsGeneralItemOwnerProps, SettingsHeaderOwnerProps, SettingsOnboardingOwnerProps,
} from '@deepseek-ai/dsh-client-ui-settings/client'
import './ide-layout.ts' // 副作用：注册 IDE 业务槽位（corum.*）
// 官方 rightbar 槽的 owner 面（局部接口，红线 3：不 import 官方布局实现包）。
import type { RightbarOwnerFace } from './rightbar-owner.ts'
import './theme.css'

export { LayoutController } from './service.ts'
export type { ChromeSource, ChromeState, DistillArchivePayload, ILayout, SidebarMode, SidebarModeSource, SplitPaneOpenPayload } from './service.ts'
export { registerSlot, getSlotMeta, getAllRegisteredSlots } from '@corum/corum-ui-base/client'
export type { SlotMeta } from '@corum/corum-ui-base/client'
// B2：IDE 壳的静态网格槽域（registerSlot 写点/ideDefaultGrid/浮动窗渲染的
// 编译期保障锚点；feature 插件不需要它——经 registerSlot() 动态注册进网格）。
export { IDE_GRID_SLOTS } from './ide-layout.ts'
export type { IdeGridSlot } from './ide-layout.ts'
// 集成中心（PR4）：五个内容子槽的键域 + owner 面。内容包用 type-only 消费
// （`import type {} from '@corum/corum-ide-ui/client'`）拉入 SlotMap 键；
// 需要按名解构 `INTEGRATIONS_SECTION_SLOTS` 的组合可直接 value-import 本出口。
export { INTEGRATIONS_SECTION_SLOTS } from './IntegrationsFrame.tsx'
export type {
  IntegrationsPageOwnerProps, IntegrationsSection, IntegrationsSectionSlot,
} from './IntegrationsFrame.tsx'
// 开发者模式开关（P5b）：内容包（corum-ide-integrations-pages-ui）按设计稿
// §1.3 在扩展包页头部「导入本地扩展包」按钮的 gating 上消费它；现从未导出，
// 此处补出 useDeveloperMode / getDeveloperMode 两个出口（不新增开关，见设计稿）。
export { useDeveloperMode, getDeveloperMode } from './settings/developer-mode.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Settings shell chrome + shell-owned General section copy. */
    settings: SettingsKey
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The outward face only; the concrete service stays inside this plugin. */
    layout: import('./service.ts').ILayout
    /**
     * 槽位注册表服务（C1）：壳 provide，插件在自己 apply 里经
     * `ctx.slotRegistry.register(...)` 自声明槽位（跨 bundle 单例——实例唯一性
     * 由 root context reflect.store 保证，实证 .dbg/cordis-singleton-probe.md）。
     * 插件也可用 ui-base 的 registerSlot()（壳已 bindSlotRegistry 桥接到同一实例）。
     */
    slotRegistry: import('@corum/corum-ui-base/client').SlotRegistryFace
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    // ── Inherited official slots, re-declared (same keys, same contracts) ──
    'conversation': { kind: 'single'; scope: 'session-maybe'; owner: ConvOwnerProps }
    'details': { kind: 'single'; scope: 'session'; owner: DetailsOwnerProps }
    'shell.overlay': { kind: 'list'; scope: 'root' }
    'sidebar.settings': { kind: 'single'; scope: 'root'; owner: SidebarSettingsOwnerProps }
    /**
     * 官方右栏 dock 体系（ui-sidebar-right 的 RightbarRoot occupant）。
     *
     * corum 壳保留自己的 details 抽屉（工具调用详情），但官方 ui-plan 的
     * 「计划·Markdown」卡点击后调 `ctx.sidebarRight.openResource(planAddress(…))`，
     * 该通路需要一个**可见的 rightbar 渲染点**才能把计划预览 tab 挂出来。
     * 此槽声明让 AppFrame 能 `renderSlot('rightbar', owner)`，官方 ui-sidebar-right
     * 的 panel 自带 `position:absolute; right:0` 定位（见其 DisclosureRow.module.css）。
     *
     * owner 面 = 官方 `RightbarOwnerProps` 的三格（width / viewportWidth / canShow，
     * 局部接口见 rightbar-owner.ts）；此前这里没有 owner 声明、调用点传 `{}`，
     * 官方面板宽就成了 `undefinedpx`。
     */
    'rightbar': { kind: 'single'; scope: 'root'; owner: RightbarOwnerFace }
    // ── Settings child slots (declared by this shell's sidebar.settings occupant;
    //    same keys/contracts as official ui-settings-general so feature
    //    registrants — corum-ui-settings-models, official ui-settings-plugins —
    //    mount unchanged). ──
    /** Trigger-row content seat (icon + label). */
    'settings.trigger': { kind: 'single'; scope: 'root'; owner: SettingsTriggerOwnerProps }
    /** Panel title text seat (nav heading). */
    'settings.header': { kind: 'single'; scope: 'root'; owner: SettingsHeaderOwnerProps }
    /** Header action buttons (e.g. open-document), ordered by `order`. */
    'settings.action': { kind: 'list'; scope: 'root'; owner: SettingsHeaderOwnerProps }
    /** Close button accessible-name text seat. */
    'settings.close': { kind: 'single'; scope: 'root'; owner: SettingsHeaderOwnerProps }
    /** One settings page section; owner {close} arrives from the shell. */
    'settings.section': { kind: 'list'; scope: 'root'; owner: SettingsSectionOwnerProps }
    /** Ordered onboarding steps (empty-Hero gate rides ctx sessions). */
    'settings.onboarding': { kind: 'list'; scope: 'root'; owner: SettingsOnboardingOwnerProps }
    /** Items inside the shell-owned General section. */
    'settings.general.item': { kind: 'list'; scope: 'root'; owner: SettingsGeneralItemOwnerProps }
    /**
     * Items inside the shell-owned Data-management section（数据管理页自己的子槽）。
     *
     * ⚠️ **必须在此登记键名**，否则 `children` 与 `slots.inject` 会被类型系统直接拒绝
     * （实测 TS2769 / TS2345）。原因：槽键校验的是**全局 SlotMap 联合**，
     * 它由本增强块与官方契约（`ui-settings/src/client/contract/slots.ts`）**合并**而成 ——
     * 所以「新设置子槽不能只在注册处声明」。
     *
     * owner 复用 `SettingsGeneralItemOwnerProps`：两者都是**空标记**
     * （行内文案 / 控件 / 写路径全部由注册方自带），无字段可传。
     */
    'settings.data.item': { kind: 'list'; scope: 'root'; owner: SettingsGeneralItemOwnerProps }
    // ── The shell's own region slots (corum.*) ──
    /** Left column: the session list (design.pen ① 会话列表, 280px). */
    'corum.sidebar': { kind: 'single'; scope: 'root'; owner: CorumSidebarOwnerProps }
    /** Right column: the resident Monaco editor + embedded file tree (design.pen ③
     *  编辑器区合并卡, 2026-09-03 改版：编辑器 main + 资源管理器 210 子面板同一张
     *  玻璃卡，资源管理器不再是独立槽位）。 */
    'corum.editor': { kind: 'single'; scope: 'root' }
    /** 右侧「轨迹」区域（fork #12 occupant；右上角轨迹按钮点亮）。session-maybe：
     *  无当前会话时 occupant 渲染空态。 */
    'corum.trajectory': { kind: 'single'; scope: 'session-maybe' }
    /** Top bar over the conversation column: editor tab strip (0-height when empty). */
    'corum.tabStrip': { kind: 'list'; scope: 'root' }
    /** Bottom bar: terminal / todos / queue (design.pen ⑥ 底部面板, 150px; 0 = collapsed). */
    'corum.panel': { kind: 'single'; scope: 'root' }
    /** Floating-window mount point (`?floating=<slotKey>`, S3; declared now so plugins can target it). */
    'corum.floating': { kind: 'single'; scope: 'root' }
    /**
     * 统一标题栏（2026-09-30；**声明权在本壳** —— 声明 = 排他渲染权）。
     * occupant = `@corum/corum-ui-titlebar`。
     *
     * 由来：这条 40px 带子此前被两个 owner 分别持有（壳的窗口按钮行 + 对话区
     * leaf 内的会话顶栏），折叠态下后者的空态拖拽带（`app-region: drag`）盖住
     * 前者的控件层，物理鼠标点击被当拖拽吞掉。现合并成唯一 owner。
     *
     * ⚠️ 三件事缺一不可（与 `corum.integrations.*` 同款纪律）：
     *   ① 此处登记 SlotMap 键名（否则 children 与注册方都会被类型系统拒掉）；
     *   ② root 条目 `children` 表里声明（见下方 ctx.slots.register）；
     *   ③ 注册方（corum-ui-titlebar 的 client apply）的 `name` 与之一致。
     */
    'corum.titlebar': { kind: 'single'; scope: 'root'; owner: TitlebarOwnerProps }
    // ── 侧栏子槽（corum-ide-sidebar-ui 骨架声明，填充插件按发行版组合）──
    /** 侧栏 · 任务模式内容（会话列表）。骨架在 corum.sidebar 注册时声明此洞。 */
    'corum.sidebar.sessions': { kind: 'single'; scope: 'root' }
    /** 侧栏 · 项目模式内容（项目空态/详情/创建向导）。付费版才有 occupant；空洞时骨架不显示「项目」tab。 */
    'corum.sidebar.project': { kind: 'single'; scope: 'root' }
    // ── 集成中心内容子槽（PR4；**声明权在本壳** —— 声明 = 排他渲染权）──
    /**
     * 集成中心 ·「插件」页（occupant = corum-ide-integrations-ui 的 PluginsPage）。
     *
     * 键名此前只以「占位」形式活在 PR5 包（`INTEGRATIONS_PLUGINS_SLOT`）与 PR6 包
     * （`INTEGRATIONS_PAGE_SLOTS`）里，**两个内容包刻意都不 declare SlotMap**——
     * 各自的注释写明了原因：SlotMap 是合并接口，同一键在两处声明而 `owner` 不同
     * 即编译错（TS2717），抢先登记会让骨架合入时撞键。故三个键由本壳一行登记。
     *
     * ⚠️ 三件事缺一不可（AGENTS.md / 壳注释的纪律）：
     *   ① **此处登记 SlotMap 键名**（否则 `children` 与注册方都会被类型系统拒掉）；
     *   ② root 条目 `children` 表里声明（见下方 ctx.slots.register —— 声明 = 排他渲染权）；
     *   ③ 注册方（两个内容包的 client apply）的 `name` 与之一致。
     */
    'corum.integrations.plugins': { kind: 'single'; scope: 'root'; owner: IntegrationsPageOwnerProps }
    /** 集成中心 · MCP 页（occupant = corum-ide-integrations-pages-ui 的 McpPage）。 */
    'corum.integrations.mcp': { kind: 'single'; scope: 'root'; owner: IntegrationsPageOwnerProps }
    /** 集成中心 · 技能页（occupant = corum-ide-integrations-pages-ui 的 SkillsPage）。 */
    'corum.integrations.skills': { kind: 'single'; scope: 'root'; owner: IntegrationsPageOwnerProps }
    /**
     * 集成中心 · 扩展包页（P5b；occupant = corum-ide-integrations-pages-ui 的 ExtensionsPage）。
     *
     * 只读列表 + 详情 + 空态 + 开发者 gated 本地导入（§2.1/§3）。声明权与本壳其它
     * 集成中心槽同款：① 此处 SlotMap 登记；② root children 声明；③ 注册方 name 一致。
     */
    'corum.integrations.extensions': { kind: 'single'; scope: 'root'; owner: IntegrationsPageOwnerProps }
    /**
     * 集成中心 · 市场页（P5b 占位；occupant 由后续 P5e 注册）。
     *
     * 本轮只声明槽位 + 壳子导航出现「市场」页签；occupant 暂不注册 ⇒ 空面板
     * （IntegrationsFrame 的 renderSlot 未注册时为空，不白屏）。P5e 落地时由
     * 内容包补 ctx.slots.inject。
     */
    'corum.integrations.market': { kind: 'single'; scope: 'root'; owner: IntegrationsPageOwnerProps }
    /**
     * 测试中心（全屏独占工作面；occupant 由 corum-test-suite-ui-dev 经
     * ctx.slots.inject 注册）。
     *
     * 与集成中心（corum.integrations.*）同属「壳级全屏工作面」——声明权在本壳
     * （声明 = 排他渲染权），occupant 由独立内容包注册。槽空着时 renderSlot
     * 返回空、面板空白是预期（occupant 未注册 / 被停用）。
     *
     * ⚠️ 与 corum.integrations.* 同款三件事缺一不可：
     *   ① 此处登记 SlotMap 键名（否则 children 与注册方都会被类型系统拒掉）；
     *   ② root 条目 `children` 表里声明（见下方 ctx.slots.register）；
     *   ③ 注册方（corum-test-suite-ui-dev 的 client apply）的 `name` 与之一致。
     */
    'corum.testsuite': { kind: 'single'; scope: 'root' }
    /**
     * 分栏视图槽（2026-11）：跨 bundle 打开 API（LayoutController.openSplitPane）
     * 的渲染落地。occupant 由扩展包经 ctx.slots.inject 注册。
     *
     * 与 conversation 中心叶同格互斥（不再抢 editor 格）：打开时 conversation 进
     * detached、本叶顶替其位置与权重；关闭时 conversation 恢复。
     *
     * ⚠️ 与 corum.testsuite 同款三件事缺一不可：
     *   ① 此处登记 SlotMap 键名（否则 children 与注册方都会被类型系统拒掉）；
     *   ② root 条目 `children` 表里声明（见下方 ctx.slots.register）；
     *   ③ 注册方（occupant 包的 client apply）的 `name` 与之一致。
     */
    'corum.splitpane': { kind: 'single'; scope: 'root' }
    /**
     * 记忆归档槽（corum.distill）：右列常驻叶（照 corum.trajectory 模式）。
     * occupant 由扩展包经 ctx.slots.inject 注册。归档五 API（openDistillArchive 等）
     * 经 LayoutController 驱动 showRegion + 置 payload + 通知。
     *
     * ⚠️ 与 corum.splitpane 同款三件事缺一不可：
     *   ① 此处登记 SlotMap 键名（否则 children 与注册方都会被类型系统拒掉）；
     *   ② root 条目 `children` 表里声明（见下方 ctx.slots.register）；
     *   ③ 注册方（occupant 包的 client apply）的 `name` 与之一致。
     */
    'corum.distill': { kind: 'single'; scope: 'root' }
  }
}

/** Conversation owner share: business state and actions belong to the registrant. */
export interface ConvOwnerProps {}

/** Details owner share: empty — sessionId arrives as a framework-standard prop. */
export interface DetailsOwnerProps {}

/** Settings-seat owner share (mirrors the official ui-sidebar contract: the column display state). */
export interface SidebarSettingsOwnerProps {
  /** Whether the sidebar renders wide content (false = 56px rail). */
  wide: boolean
}

/** Trigger-content owner share (mirrors the official settings.trigger contract). */
export interface SettingsTriggerOwnerProps {
  /** Whether the sidebar renders wide content (false = 56px rail). */
  wide: boolean
}

/** Section owner share: the shell hands every section a close callback. */
export interface SettingsSectionOwnerProps {
  /** Close the settings panel (e.g. after an in-section navigation action). */
  close: () => void
}

/** Left-column owner share: live column state from the frame's concession solve. */
export interface CorumSidebarOwnerProps {
  /** Whether the column renders wide content (false = 56px rail). */
  wide: boolean
  /** Rendered column width in px. */
  width: number
  /** Rail icons request expansion; flips the narrow-expanded / closed state. */
  expandSidebar: () => void
}

/**
 * 统一标题栏 owner share：壳下发的形态与几何（业务数据由 occupant 自己的
 * inject 提供——会话折叠态/集成中心走 ctx.layout 的 chrome 状态）。
 */
export interface TitlebarOwnerProps {
  /** `'main'` = 主窗（红绿灯让位 76）；`'floating'` = 浮窗自带顶栏（让位 66）。 */
  variant: 'main' | 'floating'
  /**
   * 带子总宽（px）：右缘 = 活动栏 + 侧栏 + 对话区格右缘（见 AppFrame 的测量）；
   * win32/linux 上铺到窗口右缘（自绘窗口控制按钮贴窗口右上角，2026-12-18）。
   */
  bandWidth: number
  /** 控件段右缘（px）：会话段自它起渲染（P2 起用）。 */
  controlsWidth: number
  /**
   * 会话段右缘（px）：= 对话区格右缘（旧 bandWidth 的语义）。win32/linux 上
   * bandWidth 铺到窗口右缘后，会话段仍必须止于对话区右缘（否则盖到编辑器/
   * 终端上方）；macOS 上可缺省（= bandWidth）。
   */
  sessionRight?: number
}

/** Required services (cordis fiber inject). `locale` feeds the settings shell's
 *  dictionaries + nav-label thunk resolution.
 *
 *  ⚠️ **`accountState` 刻意不在此列**（公开发行降级）：它是 `@corum/corum-ui-account`
 *  提供的私有能力，而 cordis 的 `inject` 没有可选依赖形态（声明即硬依赖、缺服务
 *  本 fiber 不激活）⇒ 写在这里会让「公开发行组合（无账户包）」整个 IDE 壳装不起来。
 *  账户面改由 `account-source.ts` 的**可选源**解析（严格 `reflect.get` +
 *  `internal/service` 事件重读），服务在场时行为与原来完全一致。 */
export const inject = ['slots', 'theme', 'locale', 'connection', 'remote', 'remote.settings', 'configForms', 'corumNavigation', 'sessions', 'notifications', 'fontPrefs', 'editorDisplayPrefs']

/**
 * Client plugin body: provide ctx.layout, stack the glass token layer, then
 * one register() call — the IDE shell into 'root' with every slot declaration,
 * the layout store seat, and the inject hook that hands the store's bound
 * actions to the service. A second effect seats the theme presenter.
 * @param ctx - client root context.
 */
/**
 * 构造 UpdateApi 能力面：把 CorumRpcCall 窄化成 AppFrame/UpdatePanel 只需的
 * getState / check / download 三方法。失败静默返回 null（服务未装配时不报错）。
 */
function makeUpdateApi(rpc: CorumRpcCall): UpdateApi {
  return {
    getState: async () => {
      try { return await rpc<UpdateState | null>('updateChecker', 'getUpdateState', {}) }
      catch { return null }
    },
    check: async () => rpc<UpdateState>('updateChecker', 'check', {}),
    download: async () => rpc<UpdateState>('updateChecker', 'download', {}),
  }
}

/**
 * 构造「会话管理」能力解析器（issue #121 修订版）。
 *
 * 存档能力在 `corum-session-archive`（可选插件）。与侧栏保存入口同一手法：
 * `ctx.reflect.get` 读 store 而**不带 inject 要求**（未装配返回 undefined）。
 * 返回的是**解析器**而不是常量 —— 槽的 inject 面按 entry 永久缓存，若在此
 * 固化成常量，插件晚于本壳装配时页面会永久冻结成降级态。
 * 类型面用局部能力接口收窄（红线 3），不 import session 组实现包。
 *
 * 2026-10-22：原 ManageDialog 形态被用户验收否掉 ⇒ 改为独立 section 页，
 * 这里下发的就是那一页需要的动作面（还原 / 单条导出 / 批量导出 / 删除 /
 * 导入 + 行数据发布 + 结果消解）。
 */
function resolveSessionArchive(ctx: ClientContext): SessionArchiveResolver {
  return () => {
    const archive = (ctx.reflect as unknown as {
      get: (name: string) => {
        readonly desktopAvailable: boolean
        readonly store: unknown
        archivedRows: () => readonly unknown[]
        setManageRows: (rows: readonly unknown[]) => void
        restoreArchived: (ids: readonly string[]) => Promise<void>
        save: (sessionId: string) => Promise<void>
        exportArchived: (ids: readonly string[]) => Promise<void>
        deleteArchived: (ids: readonly string[]) => Promise<void>
        import: () => Promise<void>
        dismissManageOutcome: () => void
      } | undefined
    }).get('sessionArchive')
    if (archive === undefined) return null
    // 绑定实例方法（类实例方法作裸引用会丢 this）。
    return {
      desktopAvailable: archive.desktopAvailable,
      store: archive.store as SessionArchiveCapable['store'],
      archivedRows: () => archive.archivedRows(),
      setManageRows: (rows: readonly unknown[]) => { archive.setManageRows(rows) },
      restoreArchived: (ids: readonly string[]) => archive.restoreArchived(ids),
      saveSession: (sessionId: string) => archive.save(sessionId as never),
      exportArchived: (ids: readonly string[]) => archive.exportArchived(ids),
      deleteArchived: (ids: readonly string[]) => archive.deleteArchived(ids),
      importSessionLog: () => archive.import(),
      dismissManageOutcome: () => { archive.dismissManageOutcome() },
    }
  }
}

export function apply(ctx: ClientContext): void {
  const layout = new LayoutController()

  /**
   * 账户面**可选源**（公开发行降级，见 `account-source.ts` 的文件头）：
   *
   * `accountState` 由 `@corum/corum-ui-account` 提供——**不在本壳的顶层 inject 里**
   * （声明即硬依赖，缺包时整个壳不激活）。这里解析成两个 uSES 源：
   *   - `face`：服务实例（`AccountFace | null`），设置中心账户页要动作面；
   *   - `view`：状态快照（`AccountViewFace | null`），活动栏文案与档位判定读它。
   *
   * 服务晚装 / 换实例 / 卸载都会由 cordis 的 `internal/service` 事件驱动重读并
   * 通知两个源的订阅者 ⇒ 界面不冻结在 apply 时的降级态（槽的 inject 面按 entry
   * 永久缓存，固化成常量正是要避免的坑）。
   */
  const accountSource = createOptionalAccountSource(ctx as unknown as AccountSourceContext)
  ctx.effect(() => () => { accountSource.dispose() }, 'ide-shell: optional account source')

  /**
   * 集成中心五槽占用态的缓存（见 root inject 面的 `hooks.integrationsOccupied`）。
   *
   * 两个变量都在本 apply 的闭包里（服务化状态在 ctx.layout / 槽账本，这里只是
   * uSES 快照的缓存，不是第二份真值）：版本号初值 -1 强制首次读取重算；快照引用
   * 只在任一槽 version 变化时替换（uSES 要求「没变就同一引用」）。
   */
  const occupiedVersions: Record<IntegrationsSection, number> = { plugins: -1, mcp: -1, skills: -1, extensions: -1, market: -1 }
  let occupied: IntegrationsOccupied = { plugins: false, mcp: false, skills: false, extensions: false, market: false }

  /**
   * 可被插件覆盖的右侧区域（与 `@corum/plugin-ui-contract` 的
   * `REGION_OVERRIDE_SLOTS` 保持一致；契约包是公开投影，这里是壳侧的唯一实现点）。
   */
  const PLUGIN_OVERRIDABLE_REGIONS = ['corum.editor', 'corum.trajectory', 'corum.panel'] as const

  /**
   * 是否被插件接管：该槽存在 `priority < 0` 的占用者（宿主自己占用在 0）。
   * 读的是官方槽注册表，不做任何缓存 —— 注册/卸载即时生效。
   */
  const pluginOverrides = (key: string): boolean => {
    try {
      const entries = ctx.slots.entries(key as never)
      return entries.some(entry => ((entry.options.priority as number | undefined) ?? 0) < 0)
    } catch {
      return false
    }
  }

  /** 点亮被插件接管的区域（AppFrame 未接线时静默跳过：接线后 attachGridActions 会再跑一次）。 */
  const revealPluginOverriddenRegions = (actions: GridActions): void => {
    for (const key of PLUGIN_OVERRIDABLE_REGIONS) {
      if (!pluginOverrides(key)) continue
      try {
        actions.showRegion(key)
      } catch {
        /* 壳尚未就绪：只影响可见性，不影响插件注册 */
      }
    }
  }
  ctx.effect(() => {
    // 插件可能晚于壳挂载才注册（cordis 激活序不定）⇒ 订阅这三个槽的注册变化，
    // 一出现 priority < 0 的占用者就点亮（策略逻辑与 attachGridActions 共用一份）。
    const unwatch = PLUGIN_OVERRIDABLE_REGIONS.map(key => ctx.slots.subscribe(key as never, () => {
      if (!pluginOverrides(key)) return
      try {
        layout.showRegion(key)
      } catch {
        /* AppFrame 未接线：等 attachGridActions 那一次补点 */
      }
    }))
    ctx.effect(() => () => { for (const dispose of unwatch) dispose() })
    const disposeService = ctx.reflect.provide('layout', layout)

    // ── 右区 TAB 面板注册表（design.lib.pen C 段 ⑦ 面板容器 6 条）──────────
    // 红线 1：provide 成 cordis 服务（根上下文 reflect.store 天然跨 bundle 单例），
    // **不是** window 全局 / 模块级单例——面板的读者与写者跨 bundle（壳渲染 TAB 条、
    // occupant 包注册面板、侧栏与标题栏开关面板）。
    //
    // ⚠️ provide 必须落在 **client root 的同步 apply 体**里（不能放进嵌套 inject 块：
    // `corum-desktop/src/client/index.ts` 的注释记着「nested inject block provides are
    // invisible to sibling bundles」）。本处与 ctx.layout 同级，符合。
    const panelCore = createPanelRegistryCore()
    const panelListeners = new Set<(state: PanelRegistryState) => void>()
    const notifyPanels = (state: PanelRegistryState): void => {
      for (const listener of [...panelListeners]) listener(state)
    }
    const panelRegistryImpl: PanelRegistryFace = {
      register: (descriptor: PanelDescriptor) => {
        notifyPanels(panelCore.register(descriptor))
        return () => { notifyPanels(panelCore.unregister(descriptor.id)) }
      },
      getState: () => panelCore.getState(),
      open: (id) => { notifyPanels(panelCore.open(id)) },
      close: (id) => { notifyPanels(panelCore.close(id)) },
      focus: (id) => { notifyPanels(panelCore.focus(id)) },
      closeOthers: (id) => { notifyPanels(panelCore.closeOthers(id)) },
      subscribe: (listener) => {
        panelListeners.add(listener)
        return () => { panelListeners.delete(listener) }
      },
    }
    const disposePanelRegistry = ctx.reflect.provide('panelRegistry', panelRegistryImpl)

    // 壳内置面板注册（内建）：工作区（编辑器 + 资源管理器）与测试中心。
    // 测试中心由扩展包注册（`corum-test-suite-ui`），壳只声明工作区这一个内建面板；
    // 面板 = 「右区里放什么」，槽位声明权仍归壳，occupant 零改动（见 panel-registry.ts）。
    ctx.effect(() => {
      const disposes: Array<() => void> = []
      disposes.push(panelRegistryImpl.register({
        id: WORKSPACE_PANEL_ID,
        title: '工作区',
        kind: 'builtin',
        order: 10,
        // ⑦-⑥：只有工作区不是满高 —— 它 = 上部 fill + 1px + 底部面板 150。
        fullHeight: false,
      }))
      return () => { for (const d of disposes) d() }
    }, 'ide-shell: builtin panel registration')

    // ── 壳内置活动栏入口注册（注册驱动：与扩展包入口走同一条通道） ──────
    // 任务 / 项目 / 搜索 = 主导航组（nav）；集成中心 = 底部工具组（tools）。
    // 测试中心不由壳注册——它由 corum-test-suite-ui 扩展包注册（卸载后消失）。
    // 激活态读 chrome 状态（integrationsOpen）+ 侧栏模式（sidebarMode），
    // 经 layout 服务的 getter 取值（注册时闭包捕获 layout 实例）。
    ctx.effect(() => {
      const disposes: Array<() => void> = []
      // 任务（nav 组，order 10）
      disposes.push(layout.registerActivityItem({
        id: 'shell-task',
        order: 10,
        group: 'nav',
        title: '任务',
        ariaLabel: '任务工作面',
        icon: MessageSquare,
        active: () => layout.getSidebarMode() === 'task' && !layout.getChrome().integrationsOpen && !layout.getChrome().testSuiteOpen,
        onClick: () => { layout.setSidebarMode('task') },
      }))
      // 项目（nav 组，order 20；社区版 locked）
      disposes.push(layout.registerActivityItem({
        id: 'shell-project',
        order: 20,
        group: 'nav',
        title: '项目',
        ariaLabel: '项目工作面',
        icon: FolderKanban,
        active: () => layout.getSidebarMode() === 'project' && !layout.getChrome().integrationsOpen && !layout.getChrome().testSuiteOpen,
        locked: true, // 社区版：专业版功能，暂未开放
        onClick: () => { layout.setSidebarMode('project') },
      }))
      // 搜索（nav 组，order 30）
      disposes.push(layout.registerActivityItem({
        id: 'shell-search',
        order: 30,
        group: 'nav',
        title: '搜索',
        ariaLabel: '搜索工作面',
        icon: Search,
        active: () => false, // 搜索是即时操作，无持续激活态
        onClick: () => { /* 搜索工作面待实现 */ },
      }))
      // 集成中心（tools 组，order 100；全屏独占 exclusive）
      disposes.push(layout.registerActivityItem({
        id: 'shell-integrations',
        order: 100,
        group: 'tools',
        title: '集成中心',
        ariaLabel: '集成中心工作面',
        icon: Blocks,
        active: () => layout.getChrome().integrationsOpen,
        exclusive: true,
        onClick: () => { layout.toggleIntegrations() },
      }))
      return () => { for (const d of disposes) d() }
    })
    // C1：槽位注册表服务化——provide 为 cordis 服务（跨 bundle 单例），并把
    // ui-base registerSlot() 的写路径桥接到同一实例。此后任何 bundle 的
    // registerSlot()/ctx.slotRegistry.register() 都落到这张共享表上。
    const registryTable = new Map<string, SlotMeta>()
    const slotRegistryImpl: SlotRegistryFace = {
      register: (key, meta) => { registryTable.set(key, meta) },
      getMeta: (key) => registryTable.get(key),
      getAll: () => [...registryTable.keys()],
    }
    const disposeRegistry = ctx.reflect.provide('slotRegistry', slotRegistryImpl)
    // 一次性桥（合法 window 挂载：written once, read-only，规范 §1 例外）：
    // ui-base 的 registerSlot()/getSlotMeta() 每次调用时经此桥解析到服务实例——
    // 模块顶层（壳 apply 前）的注册暂存 fallback，drainPendingSlots 在此合并。
    ;(window as unknown as { __corumSlotRegistry?: SlotRegistryFace }).__corumSlotRegistry = slotRegistryImpl
    drainPendingSlots(slotRegistryImpl)
    // 设计盘（全量映射官方 alias）。2026-12-13 起不再有「强调色」第二层覆盖 —— 设计稿
    // 只有唯一彩色靖蓝，brand token 是墨/米白的明度翻转，不允许被用户改成彩色大底。
    const disposeTokens = ctx.theme.overrideTokens('corum-glass', GLASS_TOKENS)
    // 界面字号：把乘数写到根元素。全仓 615 处 font-size 已改为
    // calc(<N>px * var(--corum-ui-font-scale, 1))（见 ui-font-scale.ts）。
    // 先立即应用一次（覆盖刷新后的已持久化值），再订阅变更。
    applyUiFontScale()
    const offFontBase = subscribeUiFontBase(() => { applyUiFontScale() })
    // 界面密度：同款通道，写 --corum-density-scale（全仓 1287 处间距已改为消费它）。
    applyUiDensity()
    const offDensity = subscribeUiDensity(() => { applyUiDensity() })
    // 界面字体：写 --corum-ui-font-family（194 处 UI 字族栈已改为消费它）。
    // ⚠️ 写入的是完整字族栈，保证本机缺字时能回退（详见 ui-font-family.ts）。
    applyUiFontFamily()
    const offFontFamily = subscribeUiFontFamily(() => { applyUiFontFamily() })
    const disposeRegistration = ctx.slots.register({
      name: 'root',
      children: {
        // Inherited official slots (re-declared; see module doc).
        'conversation': { kind: 'single', scope: 'session-maybe' },
        'details': { kind: 'single', scope: 'session' },
        'shell.overlay': { kind: 'list', scope: 'root' },
        'sidebar.settings': { kind: 'single', scope: 'root' },
        // 官方右栏 dock（ui-sidebar-right 的 RightbarRoot occupant）：
        // 让 ui-plan 的「计划·Markdown」卡点击后在右栏可见打开计划预览。
        'rightbar': { kind: 'single', scope: 'root' },
        // The shell's own region slots.
        'corum.sidebar': { kind: 'single', scope: 'root' },
        'corum.editor': { kind: 'single', scope: 'root' },
        'corum.trajectory': { kind: 'single', scope: 'session-maybe' },
        'corum.tabStrip': { kind: 'list', scope: 'root' },
        'corum.panel': { kind: 'single', scope: 'root' },
        'corum.floating': { kind: 'single', scope: 'root' },
        // 统一标题栏（2026-09-30）：窗口顶部 40px 带子的唯一 owner。声明在此 =
        // 本壳是它的排他渲染者（AppFrame 的惰性挂载位 renderSlot 它）；occupant
        // 由 @corum/corum-ui-titlebar 经 ctx.slots.inject 注册（保证「声明先于
        // 注册」的时序）。壳只提供定位/宽度/pointer-events，**不带任何 app-region**
        // （drag 命中区一律由该组件产生，见其 CSS 的拖拽不变式）。
        'corum.titlebar': { kind: 'single', scope: 'root' },
        // 集成中心内容子槽（PR4）：声明在此 = 本壳是它们的排他渲染者
        // （IntegrationsFrame 按子导航选中项 renderSlot 其中一个）。occupant 由
        // corum-ide-integrations-ui / corum-ide-integrations-pages-ui 经
        // ctx.slots.inject 注册（inject 保证「声明先于注册」的时序）。
        'corum.integrations.plugins': { kind: 'single', scope: 'root' },
        'corum.integrations.mcp': { kind: 'single', scope: 'root' },
        'corum.integrations.skills': { kind: 'single', scope: 'root' },
        // 扩展包页（P5b）：occupant = corum-ide-integrations-pages-ui 的 ExtensionsPage。
        'corum.integrations.extensions': { kind: 'single', scope: 'root' },
        // 市场页（P5b 占位）：occupant 由后续 P5e 注册；本轮槽位声明即可见页签。
        'corum.integrations.market': { kind: 'single', scope: 'root' },
        // 测试中心（全屏独占工作面）：occupant 由 corum-test-suite-ui-dev 经
        // ctx.slots.inject 注册（inject 保证「声明先于注册」的时序）。壳在
        // AppFrame 网格外条件渲染它（testSuiteOpen 时 renderSlot）。
        'corum.testsuite': { kind: 'single', scope: 'root' },
        // 分栏视图槽（2026-11）：跨 bundle 打开 API（LayoutController.openSplitPane）
        // 的渲染落地。occupant 由扩展包经 ctx.slots.inject 注册（inject 保证
        // 「声明先于注册」的时序）。壳在 AppFrame 的 renderGridSlot 特判渲染它
        // （corum.splitpane 槽，与 conversation 同格互斥——打开时 conversation 进
        // detached、本叶顶替其位置与权重，不再抢 editor 格）。
        'corum.splitpane': { kind: 'single', scope: 'root' },
        // 记忆归档槽（corum.distill）：右列常驻叶（照 corum.trajectory 模式）。
        // occupant 由扩展包经 ctx.slots.inject 注册（inject 保证「声明先于注册」的
        // 时序）。壳在 AppFrame 的 renderGridSlot 特判渲染它（corum.distill 槽）。
        // 归档五 API（openDistillArchive 等）经 LayoutController 驱动。
        'corum.distill': { kind: 'single', scope: 'root' },
      },
      store: createLayoutStore,
      inject: (actions: PanelActions) => {
        layout.attachPanels(actions)
        // 主题面注入：AppFrame 是纯组件不碰 cordis，这里把 theme 服务投影成
        // inject 面经 props 下发。`hooks.theme` 是 theme/change 驱动的
        // HostObservable（uSES 契约），组件侧以 `useTheme()` 选择器取
        // preference；`setTheme` 直通服务。preference 翻转经 ThemePresenter
        // 重投影 body palette，本组件同时经 useTheme 重渲染高亮态。
        //
        // attachGridActions：grid actions 反向桥——AppFrame 挂载后调它把区域
        // 操作面（attachGrid）挂进 LayoutController，ctx.layout 服务方法即可
        // 直连网格（替代原 window CustomEvent 事件桥）。
        return {
          setTheme: (p: 'light' | 'dark' | 'system') => { ctx.theme.setTheme(p) },
          attachGridActions: (a: GridActions) => {
            layout.attachGrid(a)
            // 壳策略（2026-10-21）：某区域一旦有**插件接管**（priority < 0 的占用者），
            // 壳自动点亮它。否则「插件注册了 occupant 却永远看不见」——而点亮区域
            // 属于**布局**，不该由插件做（docs/PLUGIN-SPEC.md §9b）。
            revealPluginOverriddenRegions(a)
          },
          // details 抽屉真值回送（2026-10-29）：store 的 details 还能被 AppFrame
          // 自己的 backdrop 点击 / 会话切换复位（以及官方 DetailsPanel 的关闭按钮）
          // 直接改写，绕过 LayoutController 的 openDetails/closeDetails。AppFrame
          // 是 `useStore` 真值的持有者，故由它回送开合，`detailsSnapshot()` 才不会陈旧。
          reportDetailsOpen: (open: boolean) => { layout.reportDetailsOpen(open) },
          // 活动栏工作面面（PR3）：setSidebarMode 直通 ctx.layout 的幂等写
          // （PR2 已建通路）——活动栏「任务/项目」点击写它，侧栏骨架按同一份
          // 跨 bundle 单例状态切换面板（不再需要侧栏内部的模式切换 UI）。
          setSidebarMode: (mode: SidebarMode) => { layout.setSidebarMode(mode) },
          // 窗口 chrome 面（2026-09-30）：侧栏折叠 / 集成中心开关从 AppFrame 的
          // 局部 useState 收敛进 ctx.layout 的**跨 bundle 单例状态**——标题栏
          // 改成独立插件（@corum/corum-ui-titlebar）后壳与插件读同一份（红线 1）。
          setSidebarCollapsed: (v: boolean) => { layout.setSidebarCollapsed(v) },
          toggleSidebarCollapsed: () => { layout.toggleSidebarCollapsed() },
          setIntegrationsOpen: (v: boolean) => { layout.setIntegrationsOpen(v) },
          toggleIntegrations: () => { layout.toggleIntegrations() },
          // 测试中心开关（与集成中心同款 chrome 状态面；打开时互斥关闭集成中心）。
          setTestSuiteOpen: (v: boolean) => { layout.setTestSuiteOpen(v) },
          toggleTestSuite: () => { layout.toggleTestSuite() },
          // 插件中心触发：壳不持面板（业务 chrome 已拆出），经 LayoutController
          // → grid actions 订阅面通知，corum-ide-plugin-manager-ui 插件认领并
          // 打开自己的 modal 面板（三-2 服务化，原 CustomEvent 广播已退役）。
          openPluginManager: () => { layout.openPluginManager() },
          // 设置中心触发（活动栏用户菜单）：直通 ctx.layout 的 openSettingsSection
          // 广播（OPEN_SETTINGS_SECTION_EVENT），SettingsShell 监听后打开指定页。
          openSettingsSection: (id: string) => { layout.openSettingsSection(id) },
          // 应用更新能力面（2026-10-15）：窄化 host 侧 updateChecker RPC 成本地
          // UpdateApi 接口（红线 3）。connection.rpc.call 通道，与 makeCorumRpcCall
          // 同契约。安装动作走 IPC（window.corumDesktop.installUpdate）。
          updateApi: makeUpdateApi(makeCorumRpcCall(ctx.get('connection') as ConnectionHandle)),
          // 更新面板品牌头图：corumapp:// 协议读 desktop assets。
          updateHeroImageSrc: 'corumapp://app/assets/brand-update-dark.png',
          // 编辑器打开能力（`ctx.corumEditor`，corum-desktop client provide 的
          // cordis 服务）。更新日志要在编辑器里看（只读预览），面板与「升级后
          // 自动打开」都经它。取不到（非桌面壳）时 null ⇒ 面板省略该入口。
          // 用局部能力接口收窄（红线 3），不 import 实现包。
          editorApi: ctx.get('corumEditor') as CorumEditorCapable | undefined ?? null,
          // ACL 提权修复 RPC 调用函数（makeCorumRpcCall 窄化，与 updateApi/corumRpc
          // 同一 connection.rpc.call 通道）。AppFrame 的 AclElevationDialog 点「一键
          // 修复」时调 platform/fixWorkspaceAclElevated。
          aclRpcCall: makeCorumRpcCall(ctx.get('connection') as ConnectionHandle),
          hooks: {
            theme: {
              getSnapshot: () => ctx.theme.getTheme().preference,
              subscribe: (fn: () => void) => ctx.on('theme/change', fn),
            },
            // 活动栏的两个选择器源（PR3）：当前侧栏模式 + 项目工作面可用性。
            // 前者复用 PR2 的服务快照源；后者 = `corum.sidebar.project` 槽占用
            // 判定（与 corum-ide-sidebar-ui 的 projectOccupied 同一判据，社区版
            // 无 occupant ⇒ false ⇒ 活动栏项目图标置灰 + lock 角标）。
            sidebarMode: layout.sidebarModeSnapshot(),
            // 窗口 chrome 源（2026-09-30）：侧栏折叠 + 集成中心开关（同一份跨
            // bundle 单例状态，引用只在字段变化时换）。
            chrome: layout.chromeSnapshot(),
            // 活动栏入口列表源（注册驱动）：壳内置入口 + 扩展包注册的入口统一
            // 走这一份。AppFrame 的 ActivityBar 读它渲染按钮。卸载扩展包时
            // effect cleanup 反注册 → 按钮消失。
            activityItems: layout.activityItemsSnapshot(),
            projectOccupied: {
              getSnapshot: () => ctx.slots.entriesOfSlot('corum.sidebar.project').length > 0,
              subscribe: (fn: () => void) => ctx.slots.subscribe('corum.sidebar.project', fn),
            },
            // 账户状态源（DT-5）：**可选源**转发的 uSES 视图（见 account-source.ts）。
            // 服务未装配时快照恒 null（公开独立版恒此格），用户菜单两行文案与
            // edition 的第二数据源照旧读它（两者都已按 null 降级）。
            account: accountSource.view,
            // 账户**服务**源（同一可选源的另一面）：AppFrame 用它判断「有没有账户
            // 服务」——没有时账户相关菜单项整项不渲染（不是禁用按钮）。
            accountFace: accountSource.face,
            // 集成中心五槽占用态（PR 公开降级）：getSnapshot 返回按 `INTEGRATIONS_SECTIONS`
            // 顺序缓存的 Record<IntegrationsSection, boolean>（引用只在任一槽的
            // version 变化时换，满足 uSES 契约）；subscribe 同时订五个槽。
            integrationsOccupied: {
              getSnapshot: (): IntegrationsOccupied => {
                const changed = INTEGRATIONS_SECTIONS.some(
                  key => ctx.slots.getVersion(INTEGRATIONS_SECTION_SLOTS[key]) !== occupiedVersions[key],
                )
                if (changed) {
                  for (const key of INTEGRATIONS_SECTIONS) {
                    occupiedVersions[key] = ctx.slots.getVersion(INTEGRATIONS_SECTION_SLOTS[key])
                  }
                  occupied = {
                    plugins: ctx.slots.entriesOfSlot(INTEGRATIONS_SECTION_SLOTS.plugins).length > 0,
                    mcp: ctx.slots.entriesOfSlot(INTEGRATIONS_SECTION_SLOTS.mcp).length > 0,
                    skills: ctx.slots.entriesOfSlot(INTEGRATIONS_SECTION_SLOTS.skills).length > 0,
                    extensions: ctx.slots.entriesOfSlot(INTEGRATIONS_SECTION_SLOTS.extensions).length > 0,
                    market: ctx.slots.entriesOfSlot(INTEGRATIONS_SECTION_SLOTS.market).length > 0,
                  }
                }
                return occupied
              },
              subscribe: (fn: () => void): (() => void) => {
                const offs = INTEGRATIONS_SECTIONS.map(
                  key => ctx.slots.subscribe(INTEGRATIONS_SECTION_SLOTS[key], fn),
                )
                return () => { for (const off of offs) off() }
              },
            },
            // ACL 提权引导源（同包模块级 observable，见 acl-elevation.ts）：
            // apply 订阅事件写 state，AppFrame 经 useSyncExternalStore 读，
            // 有值时渲染 AclElevationDialog。
            aclElevation: {
              getSnapshot: getAclElevationSnapshot,
              subscribe: subscribeAclElevation,
            },
          },
        }
      },
    }, IdeAppFrame)
    /**
     * 官方右栏的**标准面**（2026-11-13，历史缺陷：右栏整块渲染不出）。
     *
     * 官方 `dsh-client-ui-layout` 在 minimal 模式用
     * `ctx.slots.provideRoot({ hooks: { panelInfo } })` 把“中央主面板选择”快照源
     * 交给标准面；框架据此给**每个** root 作用域 occupant 合成 `usePanelInfo`
     * 选择器钩子（官方 AppFrame / DocumentTitle / 右栏 RightbarRoot 都靠它）。
     * IDE 模式 ui-layout 被禁用（`packages/desktop/cordis.ide.patch.yml`）⇒ 该源
     * 随之缺席 ⇒ 官方 ui-sidebar-right 的 `RightbarRoot({ usePanelInfo, useViews })`
     * 解构出的 usePanelInfo 是 undefined，每次渲染抛
     * `TypeError: usePanelInfo is not a function`（A/B 两线各 4 条 console error，
     * 右栏里的「计划·Markdown」预览根本没有挂载点）。
     *
     * 修法照抄官方同一数据源：本服务早已有 panelInfo 面（官方语义：中央主面板
     * 选择恒 null = Conversation；frozen 引用、subscribe 永不广播，见
     * `LayoutController.panelInfo`），把它 provide 回标准面即可。
     *
     * **`views` 不在此列**：它是 ui-sidebar-right 自己 register 时声明的 inject 面
     * （`hooks.views`），由框架注入成 `useViews`。owner props 的优先级最高
     * （renderEntry 里 `...kit, ...injected, ...ownerProps`），在这里或 owner 面
     * 再传一份等于**覆盖真源**——右栏会渲染出空列表（换一种假绿），故不传。
     */
    const disposePanelInfoStandard = ctx.slots.provideRoot({ hooks: { panelInfo: layout.panelInfo } })
    return () => {
      disposeRegistration()
      disposePanelInfoStandard()
      void disposeTokens()
      offFontBase()
      offDensity()
      offFontFamily()
      void disposeService()
      void disposeRegistry()
      void disposePanelRegistry()
    }
  }, 'ide-shell: service + token layer + root registration')

  /**
   * 会话顶栏的 corum 段（2026-09-10「顶栏归会话」）：注册进**会话级**槽
   * `conversation.session.header.actions`（状态胶囊 + 常驻 Agent 胶囊）与
   * `.utilities`（轨迹按钮，右对齐），宿主是会话插件 ConversationSessionHeader
   * 的 titleRow——该行随会话视图渲染，会话拖出为独立窗口时自带顶栏。
   *
   * 为什么是这两个槽：二者由 `@corum/corum-ui-conversation` 在 apply.ts 声明为
   * **list** 子槽，此前无人 renderSlot（2026-08-29 删 titleRow 后成为死槽），
   * 故壳往这里注册不会与官方/会话插件自己的注册冲突（对比：直接在壳里注册
   * `conversation.session.header` 这个 **single** 槽会重复注册，实测让会话插件
   * apply 失败、对话区整体不渲染——本轮已避开该路径）。
   *
   * 用 `ctx.slots.inject(槽名, …)` 包裹注册：槽由别的插件声明，inject 面保证
   * 「声明先于注册」的时序（与会话插件自己的 queueDockEntry 同法）。
   */
  ctx.effect(() => {
    const remote = ctx.remote as unknown as RemoteEventFace
    /**
     * 状态胶囊注入面：子 Agent 花名册 + 子会话跳转 + 台账冷启动基线。
     *
     * `connection` 用于拉**隔离台账的冷启动基线**：台账推送只在变更时 emit，
     * 页面刷新后不重放，纯推送订阅的历史会话永远看不到「N 个隔离工作区 · 待集成」
     * （而未集成分支可能被后续 cleanup 清掉，是最需要可见的信息）。
     */
    /**
     * 从 cordis 取 `chatRuntime` 的「定位子卡」能力并窄化（红线 3/4）。
     *
     * 为什么不用 `ctx.chatRuntime`：本包不 import 那个 bundle 的类型面（会把它拖进本包
     * 运行时）；服务实例的唯一性由 root context `reflect.store` 保证，所以运行时按名字取
     * 一次 + 形状校验即可。取不到就当没有这个能力（调用方退化），绝不抛。
     */
    const chatRevealCapable = (): ((childSessionId: string) => Promise<RevealOutcome>) | undefined => {
      const service = (ctx as unknown as { get?: (name: string) => unknown }).get?.('chatRuntime') as
        | { revealSubagentCard?: unknown }
        | undefined
      const fn = service?.revealSubagentCard
      if (typeof fn !== 'function') return undefined
      return (childSessionId: string) => (fn as (id: string) => Promise<RevealOutcome>).call(service, childSessionId)
    }

    /**
     * 从 cordis 取 `chatRuntime` 的「子会话进度」能力并窄化（红线 3/4，与上同源）。
     *
     * 为什么要它（2026-09-28 实测）：本包 session-bar 的种子会为每个已结束子会话拉一次进度，
     * 而视图每次激活都重新挂载 ⇒ 一轮动作 ~30 次 `getChildSessionProgress`（~270 ms/次）。
     * 走 bundle B 的共享缓存（终态结果整页只拉一次）即可省掉这些重复劳动。
     * 服务未装配 / 未实现 ⇒ 返回 undefined，组件回落直连 RPC（行为不变）。
     */
    const chatChildProgressCapable = (): ReadChildProgress | undefined => {
      const service = (ctx as unknown as { get?: (name: string) => unknown }).get?.('chatRuntime') as
        | { childProgress?: unknown }
        | undefined
      const fn = service?.childProgress
      if (typeof fn !== 'function') return undefined
      return (sessionId: string) => (fn as (id: string) => Promise<never>).call(service, sessionId) as never
    }

    const statusInjected = () => ({
      remote,
      openSession: (sessionId: string) => { ctx.corumNavigation.openSession(sessionId as never) },
      /**
       * 子会话查看改分栏（2026-11-23）：能力探测调
       * `ctx.layout.openSplitPane({key:'session', title:'子 Agent 查看', props:{sessionId, mode:'view'}})`；
       * 不具备 openSplitPane（官方基座或非 corum 壳）时返回 false ⇒ 组件回落 openSession（顶替主视图）。
       * 照 corum-ui-chat 的 splitPaneLayout / openChildInSplit 同款（本地能力面收窄，不 import chat 包）。
       */
      openChildInSplit: (sessionId: string): boolean => {
        const layout = ctx.layout as unknown as { openSplitPane?: unknown }
        if (typeof layout?.openSplitPane !== 'function') return false
        ;(layout as { openSplitPane: (p: { key: string; title: string; props?: Record<string, unknown> }) => void }).openSplitPane({
          key: 'session',
          title: '子 Agent 查看',
          props: { sessionId, mode: 'view' },
        })
        return true
      },
      /**
       * 「在父会话瀑布里定位子 Agent 卡」的窄化能力（2026-09-18 用户需求）。
       *
       * 红线 1：跨 bundle 的共享能力必须是 cordis 服务 —— 子卡的 DOM 在
       * `@corum/corum-ui-chat` 的 ChatView 里，而入口在本包（另一个 bundle），
       * 所以经 `chatRuntime` 服务（bundle B `ctx.provide('chatRuntime', …)`）交付。
       * 红线 3：本包只声明用到的那个方法，不耦合服务实现（窄化 + 运行时形状校验）。
       * 服务未装配/未实现时返回 undefined 方法 ⇒ 组件的跳转按钮走退化路径（进子会话）。
       */
      revealCard: chatRevealCapable(),
      /** 子会话进度共享读取（见 `chatChildProgressCapable` 的说明）。 */
      readChildProgress: chatChildProgressCapable(),
      connection: ctx.get('connection') as ConnectionHandle | undefined,
      /**
       * 子 Agent 花名册的 durable 基线源（官方投影存储 subagentCatalog）。
       * 胶囊必须显示**已经跑完的**与**编排模式下派出的**子 Agent，而 corum 推送帧只在
       * 变更时发、刷新后不重放，所以基线走官方投影存储（`refreshProjections` 经
       * `remote.session.projections({sessionId})` 加载，durable、零新增 RPC）。
       * 这里只下发能力，拉取与订阅生命周期留在组件内（红线 4：经 inject 交付）。
       *
       * rc3 修法：旧版基线读 `subagentsByParent` 幻影键（全 fork 无写入方）→ 基线恒空
       * → 切会话后胶囊排消失。现改为读投影存储 `subagentCatalog`
       * （`ctx.sessions.list` 的 `projectionsBySession[parentSessionId].values.subagentCatalog`）。
       */
      catalog: {
        read: (parentSessionId: string) => {
          const snapshot = ctx.sessions.list.getSnapshot() as {
            projectionsBySession?: Readonly<Record<string, {
              readonly values?: Readonly<{ subagentCatalog?: readonly unknown[] }>
            }>>
          }
          const entries = snapshot.projectionsBySession?.[parentSessionId]?.values?.subagentCatalog
          return entries as readonly SubagentCatalogEntry[] | undefined
        },
        subscribe: (_parentSessionId: string, cb: () => void) => {
          // 官方无 per-parent 公开订阅面；list.subscribe 粒度=全列表。
          // refresh 后 markDirty 会触发，故订阅 + refresh 组合足够保鲜。
          return ctx.sessions.list.subscribe(cb)
        },
        refresh: (parentSessionId: string) => { void ctx.sessions.refreshProjections(parentSessionId as never) },
        // rc3: `setSubagentCatalogOpen` removed from ISessions. 目录新鲜度靠
        // refresh + subscribe 兜底（见 useSubagentRoster 的 effect 注释）。
        setCatalogOpen: (_parentSessionId: string, _open: boolean) => {
          // no-op: rc3 已移除 setSubagentCatalogOpen
        },
      },
    })
    /** 轨迹按钮注入面：切换壳的轨迹区域显隐（浮窗内 layout 无网格，静默 no-op）。 */
    const trajectoryInjected = () => ({
      toggleTrajectory: () => { layout.toggleRegion(TRAJECTORY_REGION) },
    })
    const disposeStatus = ctx.slots.inject(SESSION_BAR_SLOTS.status, () => ctx.slots.register({
      name: SESSION_BAR_SLOTS.status,
      id: SESSION_BAR_IDS.status,
      order: 10,
      inject: statusInjected,
    }, SessionStatusPill))
    const disposeTrajectory = ctx.slots.inject(SESSION_BAR_SLOTS.trajectory, () => ctx.slots.register({
      name: SESSION_BAR_SLOTS.trajectory,
      id: SESSION_BAR_IDS.trajectory,
      order: 10,
      inject: trajectoryInjected,
    }, SessionTrajectoryButton))
    /**
     * 详情抽屉开关（2026-10-29）：抽屉本体（AppFrame `[data-details]` + DetailsPanel）
     * 一直存在，但**没有任何 UI 入口**能打开它 ⇒ 用户看不到工具调用详情。这里把公开
     * `ctx.layout.openDetails()/closeDetails()` 接上一个真实入口；开合真值读
     * `detailsSnapshot()`（AppFrame 回送的真值镜像），故 aria-pressed 与抽屉一致。
     */
    const detailsInjected = () => ({
      toggleDetails: () => {
        if (layout.detailsSnapshot().getSnapshot().open) layout.closeDetails()
        else layout.openDetails()
      },
      hooks: { details: layout.detailsSnapshot() },
    })
    const disposeDetails = ctx.slots.inject(SESSION_BAR_SLOTS.trajectory, () => ctx.slots.register({
      name: SESSION_BAR_SLOTS.trajectory,
      id: SESSION_BAR_IDS.details,
      order: 11,
      inject: detailsInjected,
    }, SessionDetailsButton))
    // 浮窗里的「收回到主窗口」（order 20 = 排在轨迹按钮右侧；非浮窗自身返回 null）。
    const disposeFloatingClose = ctx.slots.inject(SESSION_BAR_SLOTS.trajectory, () => ctx.slots.register({
      name: SESSION_BAR_SLOTS.trajectory,
      id: SESSION_BAR_IDS.floatingClose,
      order: 20,
    }, FloatingCloseButton))
    return () => {
      disposeStatus()
      disposeTrajectory()
      disposeDetails()
      disposeFloatingClose()
    }
  }, 'ide-shell: session bar slots (status pill + trajectory)')

  // Theme presentation: pure DOM writes from resolved snapshots.
  ctx.effect(() => {
    const presenter = new ThemePresenter()
    const apply = (snapshot: ReturnType<typeof ctx.theme.getTheme>): void => {
      presenter.apply(snapshot)
      // corum 自有变量（`--corum-*`）：与 GLASS_TOKENS 同源，投影到根元素。
      // 会话渲染层（corum-ui-chat / corum-ui-conversation）消费的是这一批，
      // 原先只在 theme.css 的 `body` 里静态定义 —— 深/浅翻转靠 body 属性，
      // 但若主题由其它来源驱动（celer 壳 / 运行时切换），静态值与快照会脱节。
      // 统一由快照投影一份（同为同一色板，见 ui-base/corum-tokens.ts）。
      applyCorumVars(document.documentElement, snapshot.active.colorScheme === 'dark')
    }
    apply(ctx.theme.getTheme())
    const off = ctx.on('theme/change', apply)
    return () => {
      off()
      presenter.dispose()
    }
  }, 'ide-shell: theme presenter')

  // ── ACL 提权引导（corum/acl/elevation-required 事件订阅）──
  // sandbox-local 在 tryFixWorkspaceAcl 返回 'needs-elevation' 时 emit 此事件
  // （fail-closed：同时抛 AclElevationRequiredError）。本 effect 订阅后把事件
  // 载荷写入模块级 observable（acl-elevation.ts），AppFrame 经 hooks.aclElevation
  // 的 useSyncExternalStore 读到非 null 即渲染 AclElevationDialog。
  ctx.effect(() => {
    const remote = ctx.remote as unknown as { $on: (event: string, listener: (data: never) => void) => () => void }
    const dispose = remote.$on('corum/acl/elevation-required', (data) => {
      const payload = data as { workspaceRoot: string; message: string; manualCommands: string }
      setAclElevation({
        workspaceRoot: payload.workspaceRoot,
        message: payload.message,
        manualCommands: payload.manualCommands,
      })
    })
    return () => {
      dispose()
      // 清空 state：避免卸载后 dialog 残留（AppFrame 卸载时也不该再弹）。
      clearAclElevation()
    }
  }, 'ide-shell: ACL elevation event subscription')

  // ── Settings shell (official ui-settings-general is disabled in IDE mode) ──
  // The shell itself occupies sidebar.settings with the portal-based
  // SettingsShell and declares the settings.* child slots; it also re-registers
  // the shell-owned content the official package carried: chrome
  // (trigger/header/close copy), the General section, and the `settings`
  // dictionaries. Feature sections (corum-ui-settings-models, official
  // ui-settings-plugins …) register into settings.section through slots.inject
  // and are unaffected by the occupant swap.
  ctx.effect(() => {
    const NS = 'settings'
    const disposeDicts = ctx.locale.register(NS, { zh: settingsZh, en: settingsEn })
    // Copy freshness is framework-owned: components read the standard `t`
    // seat, and the nav label is a thunk the owner resolves per render.
    const t = ctx.locale.bind(NS)

    // Ledger → nav-row projection as an observable source (uSES contract:
    // getSnapshot returns the cached rows until the ledger version moves).
    // Labels may be locale-following thunks, so the cache key includes the
    // locale revision and subscribers ride both sources.
    let rowsVersion = -1
    let rowsRevision = -1
    let rows: readonly SettingsSectionRow[] = []
    let onboardingVersion = -1
    let onboardingSteps: readonly SettingsOnboardingStep[] = []
    const shellInjected = (): SettingsRootInjected => ({
      t: t as (key: string) => string,
      // 「发现更多插件」触发面：直通 LayoutController → grid actions 订阅面
      //（三-2 服务化；SettingsShell 经 SectionNavContext 下发到 section 组件）。
      openPluginManager: () => { layout.openPluginManager() },
      hooks: {
        sections: {
          getSnapshot: () => {
            const version = ctx.slots.getVersion('settings.section')
            const revision = ctx.locale.getSnapshot().revision
            if (version !== rowsVersion || revision !== rowsRevision) {
              rowsVersion = version
              rowsRevision = revision
              rows = ctx.slots.entries('settings.section')
                .map(e => ({
                  id: e.options.id ?? '',
                  order: e.options.order ?? 0,
                  label: resolveSlotLabel(e.options.label) ?? '',
                }))
                .sort((a, b) => a.order - b.order)
            }
            return rows
          },
          subscribe: (listener: () => void) => {
            const offLedger = ctx.slots.subscribe('settings.section', listener)
            const offLocale = ctx.locale.subscribe(listener)
            return () => {
              offLedger()
              offLocale()
            }
          },
        },
        onboardingSteps: {
          getSnapshot: () => {
            const version = ctx.slots.getVersion('settings.onboarding')
            if (version !== onboardingVersion) {
              onboardingVersion = version
              onboardingSteps = ctx.slots.entries('settings.onboarding')
                .map(e => ({
                  id: e.options.id ?? '',
                  order: e.options.order ?? 0,
                }))
                .sort((a, b) => a.order - b.order)
            }
            return onboardingSteps
          },
          subscribe: (listener: () => void) => ctx.slots.subscribe('settings.onboarding', listener),
        },
        // 账户**服务**源（与活动栏同一份可选源，见 account-source.ts）：设置壳用它
        // 把当前 face 下发给账户页（`AccountFaceContext.Provider` 在 SettingsPanel 里），
        // 并据此决定「'account' 页回跳是否打开」（服务缺席时那页没有内容可看）。
        // ⚠️ 下发的是**源**而不是 apply 时的快照：槽的 inject 面按 entry 永久缓存，
        // 固化成常量会让服务晚装时账户页永远停在 null 降级态。
        accountFace: accountSource.face,
        // 插件中心 occupant 能力源（公开降级）：没有 occupant 认领
        // `layout.openPluginManager` 时，设置壳把「插件中心」导航行整项过滤掉
        // （公开发行组合里没有插件中心包 ⇒ 不出现入口，不是禁用按钮）。
        pluginManagerAvailable: layout.pluginManagerAvailability(),
      },
    })

    // The settings shell: this plugin occupies the sidebar-owned hole and
    // declares the settings child slots.
    const disposeOccupant = ctx.slots.inject('sidebar.settings', () => ctx.slots.register({
      name: 'sidebar.settings',
      children: {
        'settings.trigger': { kind: 'single', scope: 'root' },
        'settings.header': { kind: 'single', scope: 'root' },
        'settings.action': { kind: 'list', scope: 'root' },
        'settings.close': { kind: 'single', scope: 'root' },
        'settings.section': { kind: 'list', scope: 'root' },
        'settings.onboarding': { kind: 'list', scope: 'root' },
        // settings.general.item 的子槽声明放在「外观」section 条目上（2026-09-16
        // 重组：自原 general 分区迁入，见下方 appearance 分支），不在 sidebar.settings
        // occupant 重复声明——slots 运行时禁止同一槽被声明两次（"already declared"）。
      },
      inject: shellInjected,
    }, SettingsShell))

    // Shell-owned content (chrome + General section).
    const disposeTrigger = ctx.slots.inject('settings.trigger', () =>
      ctx.slots.register({ name: 'settings.trigger', locale: NS }, TriggerContent))
    const disposeHeader = ctx.slots.inject('settings.header', () =>
      ctx.slots.register({ name: 'settings.header', locale: NS }, HeaderContent))
    const disposeClose = ctx.slots.inject('settings.close', () =>
      ctx.slots.register({ name: 'settings.close', locale: NS }, CloseLabel))
    // ── 批量注册设计稿 section（外观/通知/快捷键/权限/.../配置档案）──
    // 每个 section 用 SettingsSections.tsx 中的组件渲染。业务 section（技能等）
    // 需调 host RPC：这里构造全局 caller 并经 CorumRpcContext 下发（官方
    // connection.rpc.call 通道，与 makeCorumRpcCall 同契约；不用 ctx.remote——
    // 见 PROGRESS §4 「ctx.remote 命名空间代理」坑）。
    const corumRpc = makeCorumRpcCall(ctx.get('connection') as ConnectionHandle)
    // 账户面（DT-6）：**不再在 apply 时固化成常量**（那会让服务晚装时账户页永远
    // 停在降级态——槽的 inject 面按 entry 永久缓存）。现在由 SettingsShell 经
    // `useAccountFace`（= `hooks.accountFace` 这一可选源）取当前实例，再在
    // SettingsPanel 里包 `AccountFaceContext.Provider` 下发给账户与用量分区。
    // 服务缺席（公开独立版）时源恒 null ⇒ 账户页走既有的 null 降级。
    // 「子 Agent」section 的 settings 面（describe 镜像读 + remote.settings.mutate 写；
    // 经 CorumSettingsContext 下发——service 消费走 inject 声明（红线 4），
    // 组件不直接持 ctx，保持与 CorumRpcContext 同构的下发模式）。
    const corumSettings: CorumSettingsFace = {
      describe: ctx.configForms.describe(),
      mutate: (ns, ops, revision) => ctx.remote.settings.mutate(
        ns,
        ops.map(op => op.op === 'set'
          ? { op: 'set' as const, path: [...op.path], value: op.value as never }
          : { op: 'unset' as const, path: [...op.path] }),
        revision,
      ),
    }
    // 仅目录迁移依赖编辑器查询；不阻塞 layout 和既有数据管理页的装配。
    // 经 inject 声明获取（红线 4）：编辑器服务由 desktop client provide，装配时序晚于
    // 本 effect ⇒ 不能 ctx.get 直接读未装配的服务。
    let directoryEditor: { hasUnsavedChanges(): boolean } | null = null
    const directoryEditorFork = ctx.inject(['corumEditor'], editorCtx => {
      directoryEditor = editorCtx.get('corumEditor') as { hasUnsavedChanges(): boolean }
      return () => { directoryEditor = null }
    })
    const hasUnsavedChanges = (): boolean => {
      if (!directoryEditor) throw new Error('编辑器状态尚未就绪，请重试')
      return directoryEditor.hasUnsavedChanges()
    }
    // 通知偏好面（PRD v2 §4.4）：从 ctx.notifications cordis 服务裁剪出偏好子面
    // （本地能力接口收窄，红线 3——本 bundle 不 import desktop 实现包的类型）。
    // ctx.notifications 由 corum-desktop provide，cordis root reflect.store 保证
    // 跨 bundle 单例（红线 1 合规，非 window 全局）；经 inject 声明获取（红线 4，
    // 不可未 inject 直接读）。故设置页的写入与 toast 栈的读取命中同一实例，
    // 实时联动。服务缺席时置 null，通知 section 控件降级为禁用 + 未上线。
    interface NotificationPrefsFaceLocal {
      enabled: boolean
      sound: boolean
      dnd: boolean
    }
    const notificationsSvc = ctx.get('notifications') as {
      getPrefs(): NotificationPrefsFaceLocal
      setPrefs(patch: Partial<NotificationPrefsFaceLocal>): void
      subscribePrefs(listener: () => void): () => void
    } | undefined ?? null
    // 字面偏好面（PRD §4.23 E1/E2/E3、§4.2 乙类）：fontPrefs cordis 服务
    // （desktop provide，跨 bundle 单例；inject 声明获取，红线 4）。本地能力
    // 接口收窄（红线 3）；编辑器/终端 section 经 context 接真源、实时联动。
    const editorDisplayPrefsSvc = ctx.get('editorDisplayPrefs') as EditorDisplayPrefsService | undefined ?? null
    interface FontPrefsFaceLocal {
      editor: { fontSize: number; fontFamily: string; lineHeight: number }
      terminal: { fontSize: number; fontFamily: string }
    }
    const fontPrefsSvc = ctx.get('fontPrefs') as {
      getPrefs(): FontPrefsFaceLocal
      setPrefs(patch: { editor?: Partial<FontPrefsFaceLocal['editor']>; terminal?: Partial<FontPrefsFaceLocal['terminal']> }): void
      subscribe(listener: () => void): () => void
    } | undefined ?? null
    // fork（corum）：general section 也包 CorumSettingsContext.Provider——其「工作区」
    // 组（新工作区始终初始化 git 开关，2026-09-09 用户需求）是 GeneralSection 里第一个
    // 真实持久化项，需要 settings 面；此前 GeneralSection 单独注册未包 Provider（纯静态
    // 占位），导致 WorkspaceGitGroup 的 useContext(CorumSettingsContext) 拿 null 降级隐藏。
    // 2026-09-16 重组：「通用」页（general 分区）已拆散删除 ——
    //   应用级项（界面语言 language / 忙碌时回车 composer-enter）经 settings.general.item
    //   子槽迁入**外观页**（见下方 appearance 注册的 renderSlot 承接）；
    //   Agent 语义组（改动审查保留 / Agent 执行阈值）迁入**智能体设置页**（general-groups.tsx）。
    //   原 GeneralSection 的 settings.general.item 渲染点随之移到外观页——该槽的注册方
    //   （官方 locale / conversation fork 等）不动，仅渲染点迁移。
    //
    // ⚠️ 外观单独注册且**必须在 SECTION_DEFS 批量之前**：slot 列表的导航投影按
    //   「注册（装配）顺序」排序，order 字段不参与（实测：外观后注册时 order=5/200
    //   都落到数据管理之后）。外观是 general 组首项，故在原 general 的位置先注册。
    const disposeAppearance = ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section',
      id: 'appearance',
      order: 10,
      label: () => t('nav.appearance'),
      locale: NS,
      children: { 'settings.general.item': { kind: 'list', scope: 'root' } },
    }, (props: SettingsSectionOwnerProps & { renderSlot: (key: 'settings.general.item', owner: object, opts?: { only?: string }) => ReactNode }) => (
      <CorumRpcContext.Provider value={corumRpc}>
        <CorumSettingsContext.Provider value={corumSettings}>
          <SettingsSectionHost {...props} render={() => <AppearanceSection renderSlot={props.renderSlot} />} />
        </CorumSettingsContext.Provider>
      </CorumRpcContext.Provider>
    )))
    const disposeSections = SECTION_DEFS.map(def => {
      // 「插件管理」section 已整块移除（2026-10-03）：插件管理由集成中心「插件」页
      // 接管，本壳不再注册 extensions 分区。随它消失的还有 settings.plugins.tab
      // 子槽的唯一渲染者——corum fork 的「插件配置」tab（corum-ui-settings-plugins）
      // 与官方 plugin-inventory「插件列表」tab 都注册进该共享槽，而该槽只在被删除的
      // ExtensionsSection 的 renderTabSlot 里被渲染 ⇒ 两个 tab 均不再出现。
      // 「数据管理」section 声明 settings.data.item 子槽 ——
      // 供 corum-session-archive 的「导入会话日志」行迁入（PRD §4.8 DA5）。
      // ⚠️ 两件事缺一不可：① SlotMap 登记键名（见上方增强块）；
      // ② 此处的 children 声明；③ 注册方改挂到该 key。
      // 「归档会话」整组（含该子槽的渲染点）已随 issue #121 修订版迁往
      // 「会话管理」独立 section 页（2026-10-22），此处保留声明仅为不破坏
      // 已注册方的挂载（渲染点已不在本页 ⇒ 子槽自然不出现）。
      if (def.id === 'data') {
        return ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: def.id,
          order: def.order,
          label: () => t(def.label),
          locale: NS,
          children: { 'settings.data.item': { kind: 'list', scope: 'root' } },
        }, (props: SettingsSectionOwnerProps & { renderSlot: (key: 'settings.data.item', owner: Record<string, never>, opts?: { only?: string }) => ReactNode }) => (
          <CorumRpcContext.Provider value={corumRpc}>
            <CorumSettingsContext.Provider value={corumSettings}>
              <SettingsSectionHost {...props} render={() => <DataSection renderSlot={props.renderSlot} hasUnsavedChanges={hasUnsavedChanges} />} />
            </CorumSettingsContext.Provider>
          </CorumRpcContext.Provider>
        )))
      }
      // 「会话管理」section（issue #121 修订版）：归档会话的还原/导出/删除/导入。
      // 能力解析器经 context 下发（存档插件可选，缺席时页面降级为事实陈述）。
      if (def.id === 'session-management') {
        return ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: def.id,
          order: def.order,
          label: () => t(def.label),
          locale: NS,
        }, (props: SettingsSectionOwnerProps) => (
          <CorumRpcContext.Provider value={corumRpc}>
            <CorumSettingsContext.Provider value={corumSettings}>
              <SessionArchiveContext.Provider value={resolveSessionArchive(ctx)}>
                <SettingsSectionHost {...props} render={def.Component} />
              </SessionArchiveContext.Provider>
            </CorumSettingsContext.Provider>
          </CorumRpcContext.Provider>
        )))
      }
      return ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: def.id,
        order: def.order,
        // label 传 thunk（SlotLabel 支持 `() => string`，每次读取时求值）⇒
          // 导航标签跟随当前语言，无需重新注册。SECTION_DEFS 只存 key，
          // 绑 t 的动作在注册处（此处 t 已由 ctx.locale.bind(NS) 得到）。
          label: () => t(def.label),
        locale: NS,
      }, (props: SettingsSectionOwnerProps) => (
        <CorumRpcContext.Provider value={corumRpc}>
          <CorumSettingsContext.Provider value={corumSettings}>
            <NotificationPrefsContext.Provider value={notificationsSvc}>
              <FontPrefsContext.Provider value={fontPrefsSvc}>
                <EditorDisplayPrefsContext.Provider value={editorDisplayPrefsSvc}>
                  {/* 注：`AccountFaceContext.Provider` **不在这里**——账户面是可选的
                      （公开独立版没有 accountState），由 SettingsPanel 用
                      `useAccountFace` 取当前实例后包在 settings.section 渲染点外层
                      （见 SettingsShell.tsx），这样服务晚装也会即时生效。 */}
                  <SettingsSectionHost {...props} render={def.Component} />
                </EditorDisplayPrefsContext.Provider>
              </FontPrefsContext.Provider>
            </NotificationPrefsContext.Provider>
          </CorumSettingsContext.Provider>
        </CorumRpcContext.Provider>
      )))
    })

    return () => {
      void directoryEditorFork.dispose()
      disposeAppearance()
      for (const dispose of disposeSections) dispose()
      disposeClose()
      disposeHeader()
      disposeTrigger()
      disposeOccupant()
      disposeDicts()
    }
  }, 'ide-shell: settings shell (occupant + chrome + general + dictionaries)')

  // ── S0 test modules for the shell's own slots ──
  // details 槽的 S0 测试占位卡已移除：B 方案 fork 的 @corum/corum-ui-conversation 带
  // 官方 DetailsPanel 接管 details 槽（原注释「until the official DetailsPanel takes
  // it over」已兑现）。corum.sidebar / corum.panel / conversation 由专职 ide-* 插件
  // （或 fork）填充。

  // ── 插件 UI 扫描：自声明槽的「 hidden 兜底」层 ──
  // C1 后：插件应在自己 apply 里 registerSlot(id, { visibility }) 自声明槽位；
  // 本扫描只处理「未自声明」的 boot entry——它们默认 visibility:'hidden'
  // （无独立 UI 的纯服务/壳自身/测试占位插件不再注册进网格清单）。
  // 此前这里是一份 24 条硬编码 EXCLUDE 清单：插件加/改名就要改壳——C1 把它
  // 收敛为「未自声明 ⇒ hidden」一条规则，壳不再枚举业务插件。
  ctx.effect(() => {
    const boot = (window as unknown as { __DSH_BOOT__?: { entries?: { id: string }[] } }).__DSH_BOOT__
    if (boot?.entries === undefined) return () => {}
    for (const entry of boot.entries) {
      // 插件已自声明（任意 visibility）→ 尊重插件声明，不覆盖。
      if (getSlotMeta(entry.id) !== undefined) continue
      // 未自声明 ⇒ hidden：纯服务/加载器/壳自身等无独立 UI 的插件不进任何清单。
      registerSlot(entry.id, { label: entry.id, defaultWeight: 400, visibility: 'hidden' })
    }
    return () => {}
  }, 'ide-shell: mark undeclared plugin entries hidden')
}
