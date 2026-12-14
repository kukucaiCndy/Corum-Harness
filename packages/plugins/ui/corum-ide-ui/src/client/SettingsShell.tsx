/**
 * SettingsShell —— ide-shell 自建的设置壳（sidebar.settings occupant）。
 *
 * 1:1 复刻 design.pen 设置中心 (KybzJ > MEGzM 等 44 页)：
 * - SettingsShell: 1040×820, glass-1 面板, cornerRadius 24, background_blur 16,
 *   shadow #00000040 offset(0,16) blur 48
 * - nav: 200px, 搜索框 + 分组标题 + 导航项 (height 28, gap 2, padding [12,10,8,10])
 * - content: header (h56, title + scope-switch + close) + body (group 卡片)
 * - group: glass-1 fill, cornerRadius 16, glass-border stroke, padding [6,16,10,16]
 * - row: space_between, gap 12, padding [10,2], meta(label+desc) ↔ control(select/switch)
 *
 * 面板经 createPortal 挂到 document.body——网格 .leaf 的 will-change:transform +
 * overflow:hidden 会困住 position:fixed 面板（React 18 事件委托挂在 root 容器，
 * portal 子树仍在 React 树内，onClick 全部生效）。
 *
 * 壳是纯组合面：nav 分组/项文案、面板标题、关闭按钮可及名、sections 全部经
 * slots 到达；打开状态与 active section id 是组件本地 viewing state；
 * onboarding 协调器在空 Hero 事实激活期间挂载恰好一个有序 registrant。
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import {
  Archive, Bell, Bot, Box, Brain, ChevronDown, Code, Command, Cpu, Layers,
  Lock, Plug, Search, Settings as SettingsIcon, Shield, Sparkles,
  Star, Sun, Terminal, Trash2, User, Webhook, Repeat, Wrench, X,
} from 'lucide-react'
import type { SettingsRootComponentProps, SettingsSectionRow } from './shell-contract.ts'
// Type-only: pulls `useSessions` into GlobalStandardProps (0.1.2 起由 ui-session 声明)。
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import { AccountFaceContext, SectionNavContext } from './settings/shared.tsx'
import type { AccountFace } from './account-face.ts'
import type { SettingsKey } from './settings-locales.ts'
import { NAV_GROUP_BY_ID, type SettingsNavGroup } from './settings/SettingsSections.tsx'
import { OPEN_SETTINGS_SECTION_EVENT } from './service.ts'
import css from './SettingsShell.module.css'
import { DefaultDirectoryNoticeContext, consumeDefaultDirectoryResume, type DefaultDirectoryNotice } from './settings/default-directory-resume.ts'

/**
 * 公开独立版降级：`plugin-center` 这一行**只在**插件中心 occupant 在场时出现。
 *
 * 为什么按 id 过滤整行（而不是禁用入口页里的按钮）：本页只持「打开插件中心」的
 * 触发面（`layout.openPluginManager()`），而那个浮层由 `corum-ide-plugin-manager-ui`
 * 这个**可选包**渲染。公开发行组合里没有它 ⇒ 没有订阅方 ⇒ 点进去必然毫无反应。
 * 用户口径是「不要入口」，故整行过滤，连占位都不留。
 *
 * 注册（SECTION_DEFS → settings.section 槽）不动：占槽逻辑与入口可见性解耦，
 * 需要该入口的发行版不受影响。
 */
const PLUGIN_CENTER_SECTION_ID = 'plugin-center'

/** 账户页 section id（`openSettingsSection('account')` 的目标）。 */
const ACCOUNT_SECTION_ID = 'account'

/** 隐私页 section id（见 {@link PRIVACY_SECTION_IMPLEMENTED}）。 */
const PRIVACY_SECTION_ID = 'privacy'

/**
 * 「隐私」分区**有没有可用实现**（`false` ⇒ 该导航行整项不出现）。
 *
 * ## 为什么是显式常量而不是能力源
 *
 * `settings/sections/SettingsPrivacySection.tsx` 里的三项（匿名使用统计 / 崩溃报告 /
 * 敏感文件排除）**全部 `disabled` + 「未上线」徽标，且没有任何写路径**——遥测的真实
 * 控制只在环境变量层（`DSH_TELEMETRY_DISABLED`），页面是空壳。用户口径：一个点进去
 * 什么都做不了的入口不该出现（与 `plugin-center` 同一口径：不要入口，不是禁用按钮）。
 *
 * 与 `plugin-center` 的差别只在**判据来源**：那一行有真实的能力源（插件中心有没有
 * occupant），这一行没有——**也不要为了「对称」另造一个隐私可用性服务或假 stub**
 * （那只会多一份永远返回 false 的状态）。故用显式常量：注册（SECTION_DEFS → 槽）不动，
 * 只在壳的导航投影里过滤。
 *
 * ⚠️ **刻意不按构建渠道判断**：这一行在公开构建与正式构建里都隐藏，直到未来真的有
 * 可用实现。把常量改成 `true` 的前置条件 = 隐私页至少有一项接上真源；届时本常量与其
 * 注释必须一起改，避免注册处漏改。
 */
const PRIVACY_SECTION_IMPLEMENTED = false

/* ── 导航分组定义（设计稿 nav: secA/B/C/D/E/F）───────────────────────── */

interface NavItemDef {
  id: string
  icon: ReactNode
}

interface NavGroupDef {
  title: string
  items: NavItemDef[]
}

/** 导航项图标（lucide-react 14×14，与设计稿 icon 节点一一对应）。 */
function navIcon(id: string): ReactNode {
  const cls = css.navIcon
  const map: Record<string, ReactNode> = {
    general: <SettingsIcon className={cls} size={14} />,
    appearance: <Sun className={cls} size={14} />,
    editor: <Code className={cls} size={14} />,
    notifications: <Bell className={cls} size={14} />,
    shortcuts: <Command className={cls} size={14} />,
    models: <Cpu className={cls} size={14} />,
    'agent-presets': <Layers className={cls} size={14} />,
    permissions: <Lock className={cls} size={14} />,
    // ➖ rules 图标已随该分区移除（用户裁定：以 Agent 为单位管控，见
    //    SettingsSections.tsx 的 SECTION_DEFS 注释）。
    // 记忆组两项（2026-09-21；2026-09-22「移除项目记忆」收敛为两项）：
    // 全局设置 = 大脑、智能体记忆 = 机器人。项目记忆 icon 已随该 section 删除。
    'memory-settings': <Brain className={cls} size={14} />,
    'memory-agent': <Bot className={cls} size={14} />,
    terminal: <Terminal className={cls} size={14} />,
    hooks: <Webhook className={cls} size={14} />,
    'agent-settings': <Repeat className={cls} size={14} />,
    account: <User className={cls} size={14} />,
    privacy: <Shield className={cls} size={14} />,
    data: <Archive className={cls} size={14} />,
    // 「会话管理」独立 section 页（issue #121 修订版）：归档会话生命周期管理，
    // 与「数据管理」同组（第 4 组，标题见 settings-locales 的 `group.data`）。
    'session-management': <Archive className={cls} size={14} />,
    extensions: <Box className={cls} size={14} />,
    mcp: <Plug className={cls} size={14} />,
    skills: <Star className={cls} size={14} />,
    'ai-polish': <Sparkles className={cls} size={14} />,
    advanced: <Wrench className={cls} size={14} />,
  }
  return map[id] ?? <SettingsIcon className={cls} size={14} />
}

/**
 * 导航分组：从注册的 section rows 中读每个 section 自声明的 `navGroup`（经
 * NAV_GROUP_BY_ID 数据源），缺省归 'extensions'（扩展）。6 组标题/顺序：
 * 通用 → 智能体 → 记忆 → 数据 → 扩展 → 高级，不再有「其他」桶——所有
 * section 都有归属。（第 4 组原名「数据与隐私」；隐私页隐藏后改名「数据」/「Data」，
 * 见 settings-locales.ts 的 `group.data`。）
 */
/**
 * 导航分组定义：`titleKey` 是 locale key（不是显示文本）——分组标题必须跟随语言，
 * 否则切到 English 后 5 个分组标题仍是中文（实测就是这样）。渲染处用 `t(titleKey)`
 * 求值（`t` 已是本 effect 的 `ctx.locale.bind(NS)` 绑定）。
 */
const NAV_GROUPS: { key: SettingsNavGroup; titleKey: SettingsKey }[] = [
  { key: 'general', titleKey: 'group.general' },
  { key: 'agent', titleKey: 'group.agent' },
  // ➕ 记忆独立成组（2026-09-21 用户裁定「将记忆单独列一个项，放在智能体下方」；
  //    2026-09-22「移除项目记忆」收敛为两项）：含「全局设置 / 智能体记忆」两个
  //    section（由 @corum/corum-memory 插件自注册，归属见 SettingsSections.NAV_GROUP_BY_ID）。
  { key: 'memory', titleKey: 'group.memory' },
  { key: 'data', titleKey: 'group.data' },
  { key: 'extensions', titleKey: 'group.extensions' },
  { key: 'advanced', titleKey: 'group.advanced' },
]

/** 读某 section 的归属分组（自声明；缺省归扩展）。 */
function navGroupOf(id: string): SettingsNavGroup {
  return NAV_GROUP_BY_ID[id] ?? 'extensions'
}

/**
 * 导航分组投影（纯函数）：把（已过滤的）行按自声明的 `navGroup` 分到 6 个固定分组里，
 * 标题经 `t` 求值（跟随语言），空分组整组不渲染。
 *
 * 抽成模块级纯函数的理由与 {@link visibleSettingsRows} 相同：分组标题是否跟随语言、
 * 空分组是否消失，都要能被单测直接钉住，而不是只能对源码文本断言。
 *
 * @param rows - 已过搜索与能力过滤的导航行。
 * @param t - settings 命名空间绑定（分组标题的 locale key 求值）。
 * @returns 非空分组（保持 NAV_GROUPS 的固定顺序）。
 */
export function navGroupsOf(
  rows: readonly SettingsSectionRow[],
  t: (key: string) => string,
): { title: string; items: readonly SettingsSectionRow[] }[] {
  return NAV_GROUPS
    .map(group => ({
      title: t(group.titleKey),
      items: rows.filter(r => navGroupOf(r.id) === group.key),
    }))
    .filter(g => g.items.length > 0)
}

/* ── 导航行过滤（纯函数：SettingsShell 的 useMemo 唯一实现点）────────── */

/**
 * 导航行投影 = 账本行 - 能力缺席的入口。
 *
 * 抽成模块级纯函数（而非在 `useMemo` 里写内联表达式）的理由：
 *   ① 三条过滤的判据要能被单测直接钉住（`allRows` 只是数组，不依赖 React / 槽运行时）；
 *   ② 判据只有这一处实现点，`SettingsShell` 的 `useMemo` 与测试用的是同一份代码。
 *
 * @param rows - `settings.section` 账本投影出的全部导航行（顺序即注册顺序，不改）。
 * @param accountServicePresent - `accountState` 服务是否装配（`accountFace !== null`）。
 * @param pluginManagerAvailable - 插件中心浮层是否有 occupant 认领。
 * @returns 该出现的导航行（原顺序、原对象引用）。
 */
export function visibleSettingsRows(
  rows: readonly SettingsSectionRow[],
  accountServicePresent: boolean,
  pluginManagerAvailable: boolean,
): readonly SettingsSectionRow[] {
  return rows.filter(row => {
    if (row.id === ACCOUNT_SECTION_ID) return accountServicePresent
    if (row.id === PLUGIN_CENTER_SECTION_ID) return pluginManagerAvailable
    if (row.id === PRIVACY_SECTION_ID) return PRIVACY_SECTION_IMPLEMENTED
    return true
  })
}

/* ── 面板 ────────────────────────────────────────────────────────── */

type PanelProps = {
  rows: readonly SettingsSectionRow[]
  renderSlot: SettingsRootComponentProps['renderSlot']
  activeId: string | undefined
  onSelect: (id: string) => void
  onClose: () => void
  /** 「发现更多插件」触发（inject 面下发，直通 LayoutController.openPluginManager）。 */
  onOpenPluginManager: () => void
  /**
   * 当前账户面（`useAccountFace` 选择器读出的服务实例；`null` = 服务未装配）。
   * 由面板包 `AccountFaceContext.Provider` 下发给设置页（账户与用量那一页读它）。
   */
  accountFace: AccountFace | null
  t: (key: string) => string
}

/**
 * The modal layer: full-viewport mask + centered panel.
 * Close paths: header button, mask click, Escape (mounted only while open).
 */
function SettingsPanel({ rows, renderSlot, activeId, onSelect, onClose, onOpenPluginManager, accountFace, t }: PanelProps) {
  // Entries can unmount underneath the requested id, so the render-time
  // projection falls back to the first row when the id is gone.
  const active = rows.find(r => r.id === activeId)?.id ?? rows[0]?.id
  const titleId = useId()
  const closeButton = useRef<HTMLButtonElement | null>(null)

  // 搜索状态
  const [searchQuery, setSearchQuery] = useState('')

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [onClose])

  // Baseline focus management: entering the dialog lands on the close button.
  useEffect(() => { closeButton.current?.focus() }, [])

  // 按 nav 分组投影 rows；搜索过滤。
  const lowerQuery = searchQuery.trim().toLowerCase()
  const filteredRows = lowerQuery === ''
    ? rows
    : rows.filter(r => r.label.toLowerCase().includes(lowerQuery) || r.id.includes(lowerQuery))

  // 为每个分组计算可见项：读每个 section 自声明的 navGroup（缺省归扩展），
  // 保持 5 组标题/顺序现状；无「其他」桶。判据实现点是纯函数 navGroupsOf。
  const visibleGroups = navGroupsOf(filteredRows, t)

  return (
    <div className={css.overlay} role="presentation">
      <div className={css.mask} aria-hidden="true" onClick={onClose} />
      <div className={css.panel} role="dialog" aria-modal="true" aria-labelledby={titleId}>
        {/* ── Nav (200px) ───────────────────────────────────────────── */}
        <nav className={css.nav}>
          <div className={css.navSearch}>
            <Search className={css.navSearchIcon} size={13} />
            <input
              className={css.navSearchInput}
              type="text"
              placeholder={t('search')}
              value={searchQuery}
              onChange={e => { setSearchQuery(e.target.value) }}
            />
          </div>
          <div className={css.navSpacer} />
          {visibleGroups.map((group, gi) => (
            <div key={group.title} className={css.navGroup}>
              {gi > 0 && <div className={css.navSpacer} />}
              <div className={css.navSecTitle}>{group.title}</div>
              {group.items.map(row => (
                <button
                  key={row.id}
                  type="button"
                  // `data-slot` = 导航项的**稳定语义锚点**（黑盒自测定位用）。
                  // 为什么需要它：导航项此前只能靠显示文案（`text:` 裸匹配，随语言/措辞
                  // 变动即碎）或 CSS Modules 哈希类名（每次构建变化）定位；`row.id` 是
                  // section 的稳定标识（跨语言、跨构建不变），故以它作锚点。
                  // **只加属性，不改行为/样式/结构。**
                  data-slot={`settings.nav.${row.id}`}
                  className={clsx(css.navCell, row.id === active && css.navCellActive)}
                  aria-current={row.id === active ? 'true' : undefined}
                  onClick={() => { onSelect(row.id) }}
                >
                  {navIcon(row.id)}
                  <span className={css.navLabel}>{row.label}</span>
                </button>
              ))}
            </div>
          ))}
        </nav>

        {/* ── Content ────────────────────────────────────────────────── */}
        <div className={css.content}>
          <div className={css.header}>
            <span className={css.headerTitle} id={titleId}>
              {active !== undefined
                ? (rows.find(r => r.id === active)?.label ?? t('title'))
                : t('title')}
            </span>
            <div className={css.headerRight}>
              {/* close */}
              <button
                ref={closeButton}
                type="button"
                className={css.closeBtn}
                onClick={onClose}
                aria-label={t('close')}
              >
                <X size={20} />
              </button>
            </div>
          </div>
          <div className={css.headerDivider} />
          <div className={css.body}>
            {/* section 操作面（openSection 切换 + close 关面板）经 context 下发，
                不走 slot owner props（slot 契约不含这些）。 */}
            <SectionNavContext.Provider value={{ openSection: onSelect, close: onClose, openPluginManager: onOpenPluginManager }}>
              {/* 账户面就在这里下发（而不是在 index.tsx 的 section 注册处）：只有
                  「当前真实实例」有意义，服务晚装 / 换实例时随重渲染自动生效；
                  未装配时 value=null ⇒ 账户页走既有 null 降级（不渲染假控件）。 */}
              <AccountFaceContext.Provider value={accountFace}>
                {active !== undefined && renderSlot('settings.section', { close: onClose }, { only: active })}
              </AccountFaceContext.Provider>
            </SectionNavContext.Provider>
          </div>
        </div>
      </div>
    </div>
  )
}

/* ── 壳 ────────────────────────────────────────────────────────── */

/**
 * Render the settings trigger and panel.
 * @param props - composed slot props (contract/slots.ts).
 * @returns the settings shell element tree.
 */
export function SettingsShell(props: SettingsRootComponentProps) {
  const {
    wide, useSections, useOnboardingSteps, useSessions, useAccountFace, usePluginManagerAvailable,
    renderSlot, openPluginManager,
  } = props
  const [open, setOpen] = useState(false)
  const [directoryNotice, setDirectoryNotice] = useState<DefaultDirectoryNotice | null>(null)
  const [activeId, setActiveId] = useState<string | undefined>(undefined)
  const [completedOnboarding, setCompletedOnboarding] = useState<ReadonlySet<string>>(() => new Set())
  const close = useCallback(() => {
    setOpen(false)
    setActiveId(undefined)
  }, [])
  const openSection = useCallback((id: string) => {
    setActiveId(id)
    setOpen(true)
  }, [])

  // 账户服务（可选）：快照为实例或 null（公开独立版恒 null）。
  // 用它做两件事：① 下发给账户页（见 SettingsPanel 的 Provider）；② 决定
  // 「'account' 页回跳」要不要打开面板（服务缺席时那一页没有内容可看）。
  const accountFace = useAccountFace(f => f)
  // 插件中心 occupant 能力：false ⇒ 「插件中心」导航行整项不出现（公开发行组合）。
  const pluginManagerAvailable = usePluginManagerAvailable(available => available)

  // 监听壳「打开设置某 section」事件（如插件中心入口 → 扩展面板）。
  // OPEN_SETTINGS_SECTION_EVENT 是一次性触发信号（detail=section id），合法 window 用法。
  useEffect(() => {
    const handler = (e: Event): void => {
      const id = (e as CustomEvent<string>).detail
      if (typeof id !== 'string' || id === '') return
      // 账户页回跳（活动栏「账户与用量」/「升级 PRO」）在**没有账户服务**时不开面板：
      // 那页没有账户面可渲染，打开只会露出一个空壳。普通设置页（'general' 等）照旧打开。
      if (id === ACCOUNT_SECTION_ID && accountFace === null) return
      openSection(id)
    }
    window.addEventListener(OPEN_SETTINGS_SECTION_EVENT, handler)
    return () => { window.removeEventListener(OPEN_SETTINGS_SECTION_EVENT, handler) }
  }, [openSection, accountFace])

  // 默认会话目录迁移完成后，宿主 reload 到带标记的 URL ⇒ 这里消费标记、打开数据管理页
  // 显示结果，并**清掉 URL 标记**（`consumeDefaultDirectoryResume` 走 history.replaceState），
  // 故刷新不会重复提示。
  useEffect(() => {
    const notice = consumeDefaultDirectoryResume(window.location, window.history)
    if (notice) { setDirectoryNotice(notice); openSection('data') }
  }, [openSection])

  const allRows = useSections(s => s)
  /**
   * 导航行 = 账本投影 - 能力缺席的入口（纯函数 {@link visibleSettingsRows}）。
   *
   * 三条过滤各自独立、互不耦合（能力翻转时行列表随之增减，无 setState 循环）：
   *   - `plugin-center`：纯触发面，没有 occupant 订阅 `openPluginManager` 时点了毫无反应；
   *   - `account`：账户服务缺席时那一页只能渲染「服务未装配」的事实陈述，且「账户页回跳」
   *     守卫（见上方事件处理）本来就不开面板 ⇒ 入口与页面必须同时消失，否则点不进去；
   *   - `privacy`：整页全 disabled + 未上线、无实现 ⇒ 公开与正式构建都隐藏（见
   *     {@link PRIVACY_SECTION_IMPLEMENTED}）。
   *
   * 其余行一律不动（它们的 section 由本壳自己注册，内容永远在场）。注册（SECTION_DEFS
   * → `settings.section` 槽）不动：占槽逻辑与入口可见性解耦，正式版能力出现时照旧显示。
   */
  const rows = useMemo(
    () => visibleSettingsRows(allRows, accountFace !== null, pluginManagerAvailable),
    [allRows, accountFace, pluginManagerAvailable],
  )
  const onboardingSteps = useOnboardingSteps(s => s)
  const onboardingActive = useSessions(state =>
    state.phase === 'ready'
    // rc3: SessionListState.current was removed; onboarding shows when no
    // non-blank session exists (no active conversation to draw attention from).
    && (state.ids.length === 0 || state.ids.every(id => state.byId[id]?.blank === true)))
  const onboardingStep = onboardingActive
    ? onboardingSteps.find((step: { id: string }) => !completedOnboarding.has(step.id))
    : undefined

  useEffect(() => {
    if (onboardingActive) return
    setCompletedOnboarding(new Set())
  }, [onboardingActive])

  const completeOnboardingStep = useCallback((id: string) => {
    setCompletedOnboarding((previous) => {
      if (previous.has(id)) return previous
      return new Set([...previous, id])
    })
  }, [])

  // t：settings 命名空间绑定（InjectFace 注入面）
  const t = props.t

  return (
    <>
      <button
        type="button"
        className={clsx(css.trigger, !wide && css.rail)}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => { setOpen(true) }}
      >
        {renderSlot('settings.trigger', { wide })}
      </button>
      {/* 面板经 createPortal 到 document.body */}
      {open && createPortal(
        <DefaultDirectoryNoticeContext.Provider value={directoryNotice}>
          <SettingsPanel
            rows={rows}
            renderSlot={renderSlot}
            activeId={activeId}
            onSelect={setActiveId}
            onClose={close}
            onOpenPluginManager={openPluginManager}
            accountFace={accountFace}
            t={t}
          />
        </DefaultDirectoryNoticeContext.Provider>,
        document.body,
      )}
      {onboardingStep !== undefined && renderSlot('settings.onboarding', {
        stepId: onboardingStep.id,
        complete: () => { completeOnboardingStep(onboardingStep.id) },
        openSection,
      }, { only: onboardingStep.id })}
    </>
  )
}
