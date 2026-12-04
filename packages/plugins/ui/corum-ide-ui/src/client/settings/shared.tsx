/**
 * Settings sections — 共享面（重构 2：从 SettingsSections.tsx 拆出的跨 section 共享层）。
 *
 * 承载 19 个 section 组件共同依赖的：
 * - corum RPC 调用上下文（CorumRpcContext / useCorumRpc）
 * - 「子 Agent」等业务 section 的 settings 面（CorumSettingsContext / useCorumSettings）
 * - section 操作上下文（SectionNavContext / useSectionNav）
 * - 通用玻璃按钮 GlassButton / 通用卡片 InfoCard
 *
 * 各 section 独立文件经本模块复用，消除 SubagentSection 原先的模板重复
 * （docs/plan/PLAN-refactor-orchestration-package-and-settings-center.md 重构 2）。
 */
import { createContext, useContext, type ReactNode } from 'react'
import type { CorumRpcCall } from '@corum/corum-rpc-client/client'
// 账户面：本地能力接口（红线 3）。类型面住 `account-face.ts`，与活动栏用户菜单共用
// 同一个 `editionOf` / 文案函数，避免两处各写一套判据。
import type { AccountFace } from '../account-face.ts'
import css from './SettingsSections.module.css'

/* ── corum RPC 调用上下文（由 index.tsx 在注册 sections 时 provide）────────── */

/** 全局 RPC 调用函数上下文：SkillsSection 等业务 section 经此调 host 服务。 */
export const CorumRpcContext = createContext<CorumRpcCall | null>(null)

/** 「子 Agent」section 的 settings 面（describe 镜像读 + mutate 写）。 */
export interface CorumSettingsFace {
  /** settings 命名空间镜像（uSES 源：getSnapshot/subscribe/ensure）。 */
  readonly describe: {
    getSnapshot(): { status: string; view?: { namespaces: readonly { ns: string; value: unknown; user?: unknown; revision: number }[]; writable: boolean } | undefined; error: string | null }
    subscribe(listener: () => void): () => void
    ensure(): Promise<void>
    acceptView(view: unknown): void
  }
  /** remote.settings.mutate 直通（namespace, ops, expectedRevision）。 */
  readonly mutate: (ns: string, ops: readonly { op: 'set' | 'unset'; path: readonly string[]; value?: unknown }[], revision?: number) => Promise<{ ok: boolean; value?: unknown; error?: { code: string; message: string } }>
}

/** settings 面 Context（与 CorumRpcContext 同构下发；仅「子 Agent」section 消费）。 */
export const CorumSettingsContext = createContext<CorumSettingsFace | null>(null)

export function useCorumSettings(): CorumSettingsFace | null {
  return useContext(CorumSettingsContext)
}

/** 取出 RPC 调用函数；未 provide 时返回 null（组件降级为静态占位）。 */
export function useCorumRpc(): CorumRpcCall | null {
  return useContext(CorumRpcContext)
}

/* ── 通知偏好面（PRD v2 §4.4；由 index.tsx 从 ctx.notifications 裁剪下发）────── */

/**
 * 通知偏好的本地能力接口（dev-conventions §2.4 红线 3：跨 bundle 窄化，不耦合
 * desktop 实现包的 NotificationStore 全面）。值与 desktop `NotificationPrefs` 同形，
 * 此处独立声明避免跨包 import 类型。
 */
export interface NotificationPrefsFace {
  enabled: boolean
  sound: boolean
  dnd: boolean
}

/** 设置页消费的通知偏好写/读面。 */
export interface NotificationPrefsService {
  getPrefs(): NotificationPrefsFace
  setPrefs(patch: Partial<NotificationPrefsFace>): void
  subscribePrefs(listener: () => void): () => void
}

/** 通知偏好 Context（与 CorumSettingsContext 同构下发；仅通知 section 消费）。 */
export const NotificationPrefsContext = createContext<NotificationPrefsService | null>(null)

/** 取出通知偏好面；未 provide 时返回 null（控件降级为禁用 + 未上线）。 */
export function useNotificationPrefs(): NotificationPrefsService | null {
  return useContext(NotificationPrefsContext)
}

/* ── 编辑器/终端「字面」偏好面（PRD v2 §4.23 E1/E2/E3、§4.2 乙类）────────── */

/** 编辑器字面（Monaco 子集；与 desktop font-prefs 同形，跨 bundle 窄化，红线 3）。 */
export interface EditorFontFace {
  fontSize: number
  fontFamily: string
  lineHeight: number
}

/** 终端字面（xterm 子集）。 */
export interface TerminalFontFace {
  fontSize: number
  fontFamily: string
}

/** 字面偏好快照（编辑器 + 终端两组）。 */
export interface FontPrefsFace {
  editor: EditorFontFace
  terminal: TerminalFontFace
}

/** 设置页消费的字面偏好写/读面。 */
export interface FontPrefsService {
  getPrefs(): FontPrefsFace
  setPrefs(patch: { editor?: Partial<EditorFontFace>; terminal?: Partial<TerminalFontFace> }): void
  subscribe(listener: () => void): () => void
}

/** 字面偏好 Context（与 NotificationPrefsContext 同构下发；编辑器/终端 section 消费）。 */
export const FontPrefsContext = createContext<FontPrefsService | null>(null)

/** 取出字面偏好面；未 provide 时返回 null（控件降级为禁用 + 未上线）。 */
export function useFontPrefs(): FontPrefsService | null {
  return useContext(FontPrefsContext)
}

/** 编辑器显示偏好的跨 bundle 能力面；desktop root 提供同一 Cordis 实例。 */
export interface EditorDisplayPrefs {
  lineNumbers: 'on' | 'off' | 'relative'
  minimap: boolean
  renderWhitespace: 'none' | 'selection' | 'all'
  renderLineHighlight: 'none' | 'gutter' | 'line' | 'all'
  bracketPairColorization: boolean
  guides: boolean
  showFoldingControls: 'always' | 'mouseover'
  scrollBeyondLastLine: boolean
  smoothMotion: boolean
}
export interface EditorDisplayPrefsService {
  getPrefs(): Readonly<EditorDisplayPrefs>
  setPrefs(patch: Partial<EditorDisplayPrefs>): void
  subscribe(listener: () => void): () => void
}
export const EditorDisplayPrefsContext = createContext<EditorDisplayPrefsService | null>(null)
export function useEditorDisplayPrefs(): EditorDisplayPrefsService | null {
  return useContext(EditorDisplayPrefsContext)
}

/* ── section 操作上下文（SettingsShell 经 owner props → Host 下发 openSection/close）── */

/** 设置壳的 section 操作面：openSection 切换 section、close 关闭设置面板。 */
export interface SectionActions {
  openSection: (id: string) => void
  close: () => void
  /**
   * 打开插件中心市场浮层（「发现更多插件」入口）：经 LayoutController → grid
   * actions 订阅面通知 corum-ide-plugin-manager-ui 插件（统一事件中心三-2
   * 服务化，原 OPEN_PLUGIN_MANAGER_EVENT CustomEvent 广播已退役——同 bundle
   * 内由 SettingsShell 经 inject 面下发，编译期联动）。
   */
  openPluginManager: () => void
}

/** 设置壳的 section 操作上下文（如 Agent 预设 footer「记忆管理」→ memory；插件管理「发现更多插件」→ 关面板+开市场）。 */
export const SectionNavContext = createContext<SectionActions | null>(null)

/** 取出 section 操作面；未 provide 时返回 null（跳转按钮降级隐藏）。 */
export function useSectionNav(): SectionActions | null {
  return useContext(SectionNavContext)
}

/* ── 账户面（DT‑6：账户与用量分区）────────────────────────────────────── */

/**
 * 账户状态与动作面 Context。
 *
 * 值与 `ctx.accountState`（`@corum/corum-ui-account` 提供的 cordis 服务）同实例 ——
 * 红线 1 的跨 bundle 单例状态，设置页与活动栏用户菜单读**同一份**。类型面是本包的
 * 本地能力接口（`account-face.ts`，红线 3），不 import 实现包。
 *
 * 未 provide 时（理论上不发生：`accountState` 在 index.tsx 的 inject 里）section
 * 降级为一段事实陈述，**不渲染任何假控件**。
 */
export const AccountFaceContext = createContext<AccountFace | null>(null)

/** 取出账户面；未 provide 时返回 null。 */
export function useAccountFace(): AccountFace | null {
  return useContext(AccountFaceContext)
}

/* ── 通用玻璃按钮（设计稿 btn: glass-2, radius 13, padding [9,16]）────── */

export function GlassButton({ children, variant = 'default', onClick, disabled }: { children: ReactNode; variant?: 'default' | 'primary' | 'danger'; onClick?: () => void; disabled?: boolean }) {
  return (
    <button type="button" className={variant === 'primary' ? css.btnPrimary : variant === 'danger' ? css.btnDanger : css.btnDefault} onClick={onClick} disabled={disabled}>
      {children}
    </button>
  )
}

/* ── 通用卡片（设计稿 card: glass-1, radius 16, padding 14）────────────── */

export function InfoCard({ title, desc, chips, actions, isDefault, onClick }: {
  title: string; desc: string; chips?: string[]; actions?: ReactNode; isDefault?: boolean; onClick?: () => void
}) {
  return (
    <div className={css.card} onClick={onClick} role={onClick ? 'button' : undefined}>
      <div className={css.cardInfo}>
        <div className={css.cardTitleRow}>
          <span className={css.cardTitle}>{title}</span>
          {isDefault && <span className={css.defaultBadge}>默认</span>}
        </div>
        <span className={css.cardDesc}>{desc}</span>
        {chips && (
          <div className={css.cardChips}>
            {chips.map(c => <span key={c} className={css.cardChip}>{c}</span>)}
          </div>
        )}
      </div>
      {actions && <div className={css.cardActions} onClick={e => e.stopPropagation()}>{actions}</div>}
    </div>
  )
}
