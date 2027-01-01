/**
 * 设置中心——celer 壳自建（`设置中心.pen` v4，**全部经 MCP `execute` 读叶子节点**）。
 *
 * ## 结构（面板 826×960）
 *
 * ```
 * root ─ nav 176（搜索 + 6 组 19 项）│ content 650（D/E/F 组固定 650）
 *                                    ├ header 56（标题 + 右侧：计数 / 状态 pill / 按钮）
 *                                    ├ 1px 分隔（A/B/C 组 `$orch-divider`，D/E/F 组 `$glass-border`）
 *                                    └ body（滚动）
 * ```
 *
 * ## 密度（MCP 读到的节点值）
 * - `a`：A 组 4 页 — header 18/600 · 标题 11/600 · 说明 9/1.2 · 行 40 · body pad 14
 * - `b`：B/C 组 — header 17/600 · 标题 13/600 · 说明 11 · 行 40 · body pad 12（团队/预设 20,24,24,24）
 * - `d`：D/E/F 组 — header 15/700 · 标题 12/600 · 说明 10.5/1.35 · 行 pad 10/0 · body pad 14
 *
 * ## header 右侧
 * 每页不同：A/B/C 组是「N 行 / N 项 / N 个岗位 · N 个 Agent / 3 供应商」这类静态计数；
 * D/E/F 组是状态 pill（当前生效 / 本地优先 / Playwright）或按钮（重新统计 / 搜索 / 全选）。
 * 页面通过 `shell.setHeaderRight` 上报自己的节点（切换页面自动清空）。
 *
 * @module @corum/corum-celer-ui/client/SettingsCenter
 */
import { useCallback, useMemo, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import {
  Bot, Brain, Code, Cpu, Database, Folder, Globe, History, Keyboard, MonitorPlay, Palette,
  Search, Shield, ShieldCheck, Sparkles, Stethoscope, Terminal, User, Users, Workflow,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import {
  filterSettingsNav, isNavEmpty,
  type SettingsFace, type SettingsNavItem, type SettingsSectionId,
} from './settings-face.ts'
import { useSettingsSnapshot } from './settings-hooks.ts'
import { AppearancePage, EditorPage, ShortcutsPage, TerminalPage } from './settings-pages-a.tsx'
import {
  AgentPresetsPage, DiagnosticsPage, HooksPage, PermissionsPage, TeamPage,
} from './settings-pages-b.tsx'
import { BrowserPage, ModelsPage, WebSearchPage } from './settings-pages-c.tsx'
import { AccountPage, DataPage, PrivacyPage, SessionsPage } from './settings-pages-d.tsx'
import { MemoryAgentsPage, MemoryProjectPage, MemorySettingsPage } from './settings-pages-f.tsx'
import { MemorySpacePage, ProjectExperiencePage } from './settings-memory-space.tsx'
import type { SessionsFace } from './settings-pages-d.tsx'
import css from './SettingsCenter.module.css'

/** 设计稿 lucide 小写名 → lucide 组件（19 项一一对应，见 `mu8Fo`）。 */
const NAV_ICONS: Readonly<Record<string, LucideIcon>> = {
  palette: Palette,
  code: Code,
  terminal: Terminal,
  keyboard: Keyboard,
  cpu: Cpu,
  'shield-check': ShieldCheck,
  workflow: Workflow,
  sparkles: Sparkles,
  users: Users,
  brain: Brain,
  bot: Bot,
  folder: Folder,
  user: User,
  shield: Shield,
  database: Database,
  history: History,
  globe: Globe,
  'monitor-play': MonitorPlay,
  stethoscope: Stethoscope,
}

/** 记忆二级下钻视（S3 / S5；设置中心 content 区内二级页，不是左 nav 第 20 项）。 */
export type SettingsDetailView =
  | { readonly kind: 'memory-space'; readonly agentId: string; readonly agentName: string }
  | { readonly kind: 'project-experience'; readonly projectName: string }

/** 页面组件入参：数据面 + 归档会话读面 + 壳回填面。 */
export interface SettingsPageProps {
  readonly face: SettingsFace
  /** 归档会话读面（只「会话管理」页用；缺席 ⇒ 该页给仅桌面端可用的事实说明）。 */
  readonly sessions?: SessionsFace | undefined
  /** 壳回填面：页面用它上报 header 右侧节点与动态计数文案。 */
  readonly shell?: ShellHooks | undefined
  /** 打开「记忆空间」二级页（S3；由「智能体记忆」页的行点击触发）。 */
  readonly onOpenMemorySpace?: ((agent: { readonly agentId: string; readonly agentName: string }) => void) | undefined
  /** 打开「项目经验」二级页（S5；由「项目经验」页的行点击触发）。 */
  readonly onOpenProjectExperience?: ((project: { readonly projectName: string }) => void) | undefined
}

/** 页面可用的壳回填面（header 右侧节点 + 动态计数）。 */
export interface ShellHooks {
  /**
   * 上报 header 右侧节点。
   *
   * ⚠️ 传的是「返回节点的函数」而不是节点本身——用对象包一层，避免把函数直接交给
   * `useState` 被当成 updater（实测：`setHeaderRight(() => ...)` 会被立即调用，
   * state 变成 ReactNode ⇒ 后续 `headerRight()` 抛 `headerRight is not a function`）。
   */
  readonly setHeaderRight: (renderer: (() => ReactNode) | null) => void
  readonly setCountText: (text: string | null) => void
}

/** header 右侧节点的持有形（对象，不是裸函数——见 ShellHooks.setHeaderRight 注释）。 */
interface HeaderRightSlot {
  readonly render: () => ReactNode
}

/** 密度（对齐设计稿三组行/标题尺度）。 */
type Density = 'a' | 'b' | 'd'

/** body 的 padding 变体（设计稿逐页值）。 */
type BodyPad = 'default' | 'dense' | 'tight' | 'mid' | 'memory'

/** 每页的静态壳配置（标题 + 密度 + body padding + 静态计数；逐字取自 MCP 读到的 header）。 */
const PAGE_META: Record<SettingsSectionId, {
  title: string
  density: Density
  bodyPad: BodyPad
  count?: string
}> = {
  appearance: { title: '外观与通知', density: 'a', bodyPad: 'default', count: '9 行' },
  editor: { title: '编辑器', density: 'a', bodyPad: 'default', count: '12 行' },
  terminal: { title: '终端', density: 'a', bodyPad: 'default', count: '5 行' },
  shortcuts: { title: '快捷键', density: 'a', bodyPad: 'default', count: '6 行' },
  models: { title: '模型', density: 'b', bodyPad: 'tight', count: '3 供应商' },
  permissions: { title: '权限与沙箱', density: 'b', bodyPad: 'tight', count: '3 档 · 4 条规则' },
  hooks: { title: '自动化 Hooks', density: 'b', bodyPad: 'tight', count: '3 行' },
  'agent-presets': { title: 'Agent 预设', density: 'b', bodyPad: 'dense', count: '名片列表 · 全部预设' },
  team: { title: '团队', density: 'b', bodyPad: 'dense', count: '4 个岗位 · 7 个 Agent' },
  'memory-settings': { title: '记忆 · 全局设置', density: 'd', bodyPad: 'memory' },
  'memory-agents': { title: '记忆 · 智能体记忆', density: 'd', bodyPad: 'default' },
  'memory-project': { title: '记忆 · 项目经验', density: 'd', bodyPad: 'default' },
  account: { title: '账户与用量', density: 'd', bodyPad: 'default' },
  privacy: { title: '隐私', density: 'd', bodyPad: 'default' },
  data: { title: '数据管理', density: 'd', bodyPad: 'default' },
  sessions: { title: '会话管理', density: 'd', bodyPad: 'default' },
  'web-search': { title: '联网搜索', density: 'd', bodyPad: 'default' },
  browser: { title: '浏览器自动化', density: 'd', bodyPad: 'default' },
  diagnostics: { title: '诊断', density: 'b', bodyPad: 'tight', count: '4 项' },
}

/**
 * 设置中心外壳。
 * @param props.face - 数据面（由 client/index.tsx 组装）。
 * @param props.sessions - 归档会话读面。
 * @param props.initialSection - 首屏设置页（缺省 `appearance`）。
 * @returns 设置中心元素树。
 */
export function SettingsCenter({
  face, sessions, initialSection = 'appearance',
}: {
  face: SettingsFace
  sessions?: SessionsFace | undefined
  initialSection?: SettingsSectionId | undefined
}): ReactElement {
  const [section, setSection] = useState<SettingsSectionId>(initialSection)
  const [detail, setDetail] = useState<SettingsDetailView | null>(null)
  const [query, setQuery] = useState('')
  // 页面可上报 header 右侧动态节点；换页时清空（避免上一页残留）。
  const [headerRight, setHeaderRight] = useState<HeaderRightSlot | null>(null)
  const [countText, setCountText] = useState<string | null>(null)
  // 壳回填面必须稳定引用：页面在 useEffect 里调它，新对象会让 effect 每帧重跑。
  const shell = useMemo<ShellHooks>(() => ({
    setHeaderRight: renderer => { setHeaderRight(renderer === null ? null : { render: renderer }) },
    setCountText: text => { setCountText(text) },
  }), [])
  useSettingsSnapshot(face)

  const groups = useMemo(() => filterSettingsNav(query), [query])
  const meta = detail === null
    ? PAGE_META[section]
    : detail.kind === 'memory-space'
      ? {
        title: `记忆 · ${detail.agentName} · 记忆空间`,
        density: 'd' as const,
        bodyPad: 'default' as const,
        count: undefined,
      }
      : {
        title: `记忆 · ${detail.projectName} · 项目经验`,
        density: 'd' as const,
        bodyPad: 'default' as const,
        count: undefined,
      }
  // 二级空间页期间左 nav 保持来源项高亮（S3 ← 智能体记忆 / S5 ← 项目经验）。
  const activeId: SettingsSectionId = detail === null
    ? section
    : detail.kind === 'memory-space' ? 'memory-agents' : 'memory-project'

  const clearPageHooks = useCallback(() => {
    setHeaderRight(null)
    setCountText(null)
    shell.setHeaderRight(null)
  }, [shell])

  const go = useCallback((id: SettingsSectionId) => {
    setSection(id)
    setDetail(null)
    clearPageHooks()
  }, [clearPageHooks])

  const openDetail = useCallback((view: SettingsDetailView) => {
    setDetail(view)
    clearPageHooks()
  }, [clearPageHooks])

  const count = countText ?? meta.count

  return (
    <div
      className={css.root}
      data-settings-center="true"
      data-section={section}
      data-density={meta.density}
      data-detail={detail?.kind}
      data-memory-space={detail?.kind}
    >
      <nav className={css.nav} aria-label="设置导航">
        <div className={css.search}>
          <Search size={12} strokeWidth={2} color="var(--celer-label-tertiary)" />
          <input
            className={css.searchInput}
            type="search"
            value={query}
            placeholder="搜索设置…"
            aria-label="搜索设置"
            onChange={(e) => { setQuery(e.target.value) }}
          />
        </div>
        <div className={css.navSpacer} />
        {groups.map((group) => (
          <div key={group.id} className={css.navGroup} data-nav-group={group.id}>
            <div className={css.navSec}>{group.title}</div>
            {group.items.map((item) => (
              <NavItem
                key={item.id}
                item={item}
                active={item.id === activeId}
                onSelect={() => { go(item.id) }}
              />
            ))}
          </div>
        ))}
        {isNavEmpty(groups) && (
          <div className={css.emptyNote} data-nav-empty="true">没有匹配的设置项</div>
        )}
      </nav>

      <section className={css.content}>
        <header className={css.header}>
          <h2 className={css.headerTitle}>{meta.title}</h2>
          {headerRight !== null
            ? <div className={css.headerRight}>{headerRight.render()}</div>
            : count !== undefined
              ? <span className={css.headerCount} data-settings-count="true">{count}</span>
              : null}
        </header>
        <div className={css.headerDivider} />
        <div className={css.body} data-padding={meta.bodyPad === 'default' ? undefined : meta.bodyPad}>
          {detail === null
            ? (
              <SectionBody
                section={section}
                face={face}
                sessions={sessions}
                shell={shell}
                onOpenMemorySpace={(agent) => { openDetail({ kind: 'memory-space', ...agent }) }}
                onOpenProjectExperience={(project) => { openDetail({ kind: 'project-experience', ...project }) }}
              />
            )
            : detail.kind === 'memory-space'
              ? (
                <MemorySpacePage
                  face={face}
                  agentId={detail.agentId}
                  agentName={detail.agentName}
                  onBack={() => { setDetail(null) }}
                />
              )
              : (
                <ProjectExperiencePage
                  face={face}
                  projectName={detail.projectName}
                  onBack={() => { setDetail(null) }}
                />
              )}
        </div>
      </section>
    </div>
  )
}

/** 导航项（`nav-item · <icon> <label>`）。 */
function NavItem({
  item, active, onSelect,
}: { item: SettingsNavItem; active: boolean; onSelect: () => void }): ReactElement {
  const Icon = NAV_ICONS[item.icon]
  return (
    <button
      type="button"
      className={css.navItem}
      data-active={active ? 'true' : 'false'}
      data-nav-item={item.id}
      aria-current={active ? 'page' : undefined}
      onClick={onSelect}
    >
      {Icon !== undefined && <Icon className={css.navIcon} size={14} strokeWidth={2} aria-hidden />}
      <span className={css.navItemLabel}>{item.label}</span>
    </button>
  )
}

/** 路由到具体页面组件。 */
function SectionBody({
  section, face, sessions, shell, onOpenMemorySpace, onOpenProjectExperience,
}: {
  section: SettingsSectionId
  face: SettingsFace
  sessions?: SessionsFace | undefined
  shell: ShellHooks
  onOpenMemorySpace?: ((agent: { readonly agentId: string; readonly agentName: string }) => void) | undefined
  onOpenProjectExperience?: ((project: { readonly projectName: string }) => void) | undefined
}): ReactElement {
  const props = { face, sessions, shell, onOpenMemorySpace, onOpenProjectExperience }
  switch (section) {
    case 'appearance': return <AppearancePage {...props} />
    case 'editor': return <EditorPage {...props} />
    case 'terminal': return <TerminalPage {...props} />
    case 'shortcuts': return <ShortcutsPage {...props} />
    case 'models': return <ModelsPage {...props} />
    case 'permissions': return <PermissionsPage {...props} />
    case 'hooks': return <HooksPage {...props} />
    case 'agent-presets': return <AgentPresetsPage {...props} />
    case 'team': return <TeamPage {...props} />
    case 'memory-settings': return <MemorySettingsPage {...props} />
    case 'memory-agents': return <MemoryAgentsPage {...props} />
    case 'memory-project': return <MemoryProjectPage {...props} />
    case 'account': return <AccountPage {...props} />
    case 'privacy': return <PrivacyPage {...props} />
    case 'data': return <DataPage {...props} />
    case 'sessions': return <SessionsPage {...props} />
    case 'web-search': return <WebSearchPage {...props} />
    case 'browser': return <BrowserPage {...props} />
    case 'diagnostics': return <DiagnosticsPage {...props} />
  }
}

/** 订阅钩子再导出（页面组件也用同一面）。 */
export { useSettingsSnapshot }
