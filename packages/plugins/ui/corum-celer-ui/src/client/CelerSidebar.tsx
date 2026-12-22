/**
 * 侧栏 264（`design.lib.pen` → `C · 框架 区域` ⑥ `region · 侧栏 264（合并）` X9DxN）。
 *
 * ## 1:1 还原
 *
 * 逐节点照设计稿实现，**不自行简化**：
 *
 * | 设计稿 | 规格 |
 * |---|---|
 * | head · 40 | 铭牌 195×34（`$mark-ink` r6 + `#F2EFE51F` 描边 + inset rule r3）+ divider-h 1×12 + btn-pin 24×24 r6 |
 * | nav · 4 项 | 每项 264×29，gap 1，pad `[0,10,0,16]`；选中项 `$glass-3` + 2×13 `$brand-primary` indicator r2 + 文案 600 |
 * | nav-sub · 集成中心 4 项 | 每项 264×27，pad `[0,10,0,28]`，图标 13×13 |
 * | divider | 264×1 `$glass-border` |
 * | body | pad `[10,8]` gap 8：btn-new-session 248×32（`$brand-primary` r6）+ scroll（会话 + 工作区单一滚动区）+ divider |
 * | foot · 44 | avatar 24（`$glass-3` r999 + `$glass-border`）+ who（本机使用 / 未登录）+ edition-badge + 消息铃铛 26×26（未读角标 `$brand-accent` r999 + `$bg-base` 描边） |
 *
 * 图标全部是 lucide（设计稿 `library: "lucide"`）：message-square / folder-kanban /
 * store / blocks / chevron-up / pin / square-pen / folder-open / user / bell。
 *
 * @module @corum/corum-celer-ui/client/CelerSidebar
 */
import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import {
  Bell, Blocks, Briefcase, ChartColumn, ChevronDown, ChevronUp, Folder, FolderKanban, FolderOpen, Lock,
  MessageSquare, PanelLeftClose, PanelLeftOpen, RefreshCw, Search, Settings, SquarePen, Star, Store, User,
} from 'lucide-react'
import { CelerMark } from './CelerMark.tsx'
import css from './CelerSidebar.module.css'

/** 集成中心的四个子项（设计稿 q5c7qY）。 */
export interface NavSubItem {
  readonly id: string
  readonly label: string
  readonly active?: boolean
}

/** 主导航项（设计稿 EgDmR 的 4 项）。 */
export interface NavItem {
  readonly id: string
  readonly label: string
  readonly icon: 'message-square' | 'folder-kanban' | 'store' | 'blocks'
  readonly active?: boolean
  /** 社区版置灰 + 右下角锁角标（设计稿 t6WCG）。 */
  readonly locked?: boolean
  /** 右侧 chevron（设计稿 YMrdb 集成中心）。 */
  readonly expandable?: boolean
  /** 展开时的子项。 */
  readonly children?: readonly NavSubItem[]
}

/** 会话行（设计稿 S55PU 的 sr · *）。 */
export interface SessionRow {
  readonly id: string
  readonly title: string
  readonly time: string
  /** 状态点颜色（设计稿：`$state-success` / `$brand-primary` / `$state-warn`）。 */
  readonly dot: 'success' | 'brand' | 'warn' | 'idle'
  readonly active?: boolean
}

/** 工作区集合（设计稿 JQ28f 的 ws · *）。 */
export interface WorkspaceGroup {
  readonly id: string
  readonly name: string
  /** 集合内会话（设计稿 a09DzG 的 sr · *）。 */
  readonly sessions: readonly SessionRow[]
  readonly active?: boolean
}

/** 侧栏的全部数据（本阶段照设计稿示例数据；后续接真数据源）。 */
export interface SidebarData {
  readonly brand: { readonly wordmark: string; readonly version: string }
  readonly nav: readonly NavItem[]
  readonly newSessionLabel: string
  readonly sessionGroups: readonly { readonly id: string; readonly label: string; readonly count: number; readonly sessions: readonly SessionRow[] }[]
  readonly workspaces: { readonly label: string; readonly count: number; readonly groups: readonly WorkspaceGroup[] }
  readonly foot: {
    readonly name: string
    readonly sub: string
    readonly edition: string
    readonly unread: number
  }
}

/** 设计稿 ⑥ 的示例数据（逐字照抄，1:1 还原用）。 */
export const DESIGN_SIDEBAR_DATA: SidebarData = {
  brand: { wordmark: 'eler', version: '0.2.0' },
  nav: [
    { id: 'task', label: '任务', icon: 'message-square', active: true },
    { id: 'project', label: '项目', icon: 'folder-kanban', locked: true },
    { id: 'market', label: '市场', icon: 'store' },
    {
      id: 'integrations',
      label: '集成中心',
      icon: 'blocks',
      expandable: true,
      children: [
        { id: 'plugins', label: '插件', active: true },
        { id: 'skills', label: '技能' },
        { id: 'mcp', label: 'MCP 服务器' },
        { id: 'extensions', label: '扩展包' },
      ],
    },
  ],
  newSessionLabel: '新会话',
  sessionGroups: [
    {
      id: 'today',
      label: '今天',
      count: 3,
      sessions: [
        { id: 's1', title: '侧栏工作区改造', time: '刚刚', dot: 'success', active: true },
        { id: 's2', title: 'IDE 壳 GridView', time: '12m', dot: 'brand' },
        { id: 's3', title: '浮动终端改造', time: '1h', dot: 'warn' },
      ],
    },
  ],
  workspaces: {
    label: '工作区',
    count: 2,
    groups: [
      {
        id: 'ws1',
        name: '矩道布局设计',
        active: true,
        sessions: [
          { id: 'w1', title: '契约层重构', time: '5m', dot: 'success', active: true },
          { id: 'w2', title: '图标与侧栏对齐', time: '42m', dot: 'idle' },
          { id: 'w3', title: '打包链路复跑', time: '昨天', dot: 'idle' },
        ],
      },
      { id: 'ws2', name: 'celer 站点', sessions: [] },
    ],
  },
  foot: { name: '本机使用', sub: '未登录', edition: '社区版', unread: 3 },
}

/** 主导航图标（设计稿 `library: "lucide"` 的 icon 名映射）。 */
function NavIcon({ kind, active }: { kind: NavItem['icon']; active: boolean }): ReactElement {
  const color = active ? 'var(--celer-brand-text)' : 'var(--celer-label-secondary)'
  const props = { size: 15, strokeWidth: 2, color }
  switch (kind) {
    case 'message-square': return <MessageSquare {...props} />
    case 'folder-kanban': return <FolderKanban {...props} />
    case 'store': return <Store {...props} />
    case 'blocks': return <Blocks {...props} />
  }
}

/** 状态点（设计稿 sr 行的 dot）。 */
function Dot({ kind }: { kind: SessionRow['dot'] }): ReactElement {
  const map: Record<SessionRow['dot'], string> = {
    success: 'var(--celer-state-success)',
    brand: 'var(--celer-brand-primary)',
    warn: 'var(--celer-state-warn)',
    idle: 'var(--celer-label-tertiary)',
  }
  return <span className={css.dot} style={{ background: map[kind] }} />
}

/** 一条会话行（设计稿 sr · *：248×30 r8 pad [0,8] gap 8）。 */
function SessionRowView({ row, compact }: { row: SessionRow; compact?: boolean }): ReactElement {
  return (
    <div
      className={css.sessionRow}
      data-session-id={row.id}
      data-active={row.active === true ? 'true' : 'false'}
      data-compact={compact === true ? 'true' : 'false'}
    >
      {compact === true && <span className={css.rail} />}
      <Dot kind={row.dot} />
      <span className={css.sessionTitle}>{row.title}</span>
      <span className={css.sessionTime}>{row.time}</span>
    </div>
  )
}

/**
 * 侧栏 264。
 * @param props.data - 侧栏数据（缺省用设计稿示例）。
 * @param props.pinned - 当前是否钉住（决定 btn-sidebar 的图标语义：图标 = 点击后会发生什么）。
 * @param props.headButtons - head 图标钮显隐（`hidden` = 按钮在标题栏·融合，macOS 帧）。
 * @param props.onCollapse - 折叠 / 展开并钉住侧栏。
 * @returns 侧栏元素树。
 */
/**
 * 品牌头（铭牌 + 搜索 + 折叠按钮）—— 侧栏 head 的**可复用形态**。
 *
 * 2026-12-21 用户要求 Windows/Linux **收起侧栏后仍常显「Celer 0.2.0 铭牌 + 搜索 + 折叠按钮」**
 * （不再只留一个 C logo）。复用同一份 JSX/CSS，保证展开与收起**逐像素同一**：
 * 264 宽时 mark @(12,10) / wordmark @0 / 版本 @76.8,21.5 / 搜索 @196 · 折叠 @226。
 *
 * @param props.brand - 品牌数据（wordmark / version）。
 * @param props.pinned - 当前是否钉住（图标语义：钉住=panel-left-close）。
 * @param props.onCollapse - 折叠 / 展开并钉住。
 * @returns 头部元素（高 40，与侧栏 .head 同高）。
 */
export function CelerBrandHead({ brand, pinned, onCollapse }: {
  brand: { wordmark: string; version: string }
  pinned: boolean
  onCollapse?: (() => void) | undefined
}): ReactElement {
  return (
    <div className={`${css.head} ${css.headStandalone}`}>
      <div className={css.nameplate}>
        <div className={css.nameplateInset}>
          <div className={css.wordmark}>
            <CelerMark size={20} color="var(--celer-mark-cream)" />
            <span className={css.wordmarkText}>{brand.wordmark}</span>
          </div>
          <span className={css.version}>{brand.version}</span>
        </div>
      </div>
      <span className={css.headDivider} />
      <button
        type="button"
        className={`${css.headBtn} ${css.headBtnSearch}`}
        aria-label="搜索"
        data-head-btn="search"
      >
        <Search size={14} strokeWidth={2} color="var(--celer-label-secondary)" />
      </button>
      <button
        type="button"
        className={`${css.headBtn} ${css.headBtnCollapse}`}
        aria-label={pinned ? '折叠侧栏' : '展开并钉住'}
        data-head-btn="collapse"
        onClick={onCollapse}
      >
        {pinned
          ? <PanelLeftClose size={14} strokeWidth={2} color="var(--celer-label-secondary)" />
          : <PanelLeftOpen size={14} strokeWidth={2} color="var(--celer-label-secondary)" />}
      </button>
    </div>
  )
}

export function CelerSidebar({
  data = DESIGN_SIDEBAR_DATA, pinned, headButtons = 'visible', onCollapse, onOpenSettings,
}: {
  data?: SidebarData
  pinned: boolean
  /**
   * head 图标钮显隐：`visible` = 按钮画在侧栏里（Win/Linux 帧）；
   * `hidden` = 按钮挪到标题栏「统一标题栏 · 融合」（macOS 帧，设计稿覆写 opacity 0）。
   */
  headButtons?: 'visible' | 'hidden'
  /** 折叠侧栏（btn-sidebar · 26×26 @226,7 · 图标 panel-left-close）。 */
  onCollapse?: () => void
  /** 用户菜单「设置」→ 打开设置面板（设计稿 ⑦ 面板清单表：设置 = 右区 tab）。 */
  onOpenSettings?: (() => void) | undefined
}): ReactElement {
  // 用户菜单（设计稿 yGmDX / xiAsi）：点 footer 用户区弹出，点外部 / Esc / 选中后关。
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    if (!menuOpen) return undefined
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setMenuOpen(false) }
    const onDown = (e: PointerEvent): void => {
      const t = e.target
      if (!(t instanceof Element)) return
      if (menuRef.current?.contains(t) === true) return
      if (triggerRef.current?.contains(t) === true) return
      setMenuOpen(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onDown, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onDown, true)
    }
  }, [menuOpen])

  return (
    <div className={css.sidebar} data-pinned={pinned ? 'true' : 'false'} data-head-buttons={headButtons}>
      {/* head · 40：复用 CelerBrandHead（与 Win/Linux 收起态常显的同一份实现） */}
      <CelerBrandHead brand={data.brand} pinned={pinned} onCollapse={onCollapse} />

      {/* nav · 4 项（+ 集成中心 4 子项） */}
      <nav className={css.nav} aria-label="主导航">
        {data.nav.map((item) => (
          <div key={item.id}>
            <div
              className={css.navItem}
              data-nav-id={item.id}
              data-active={item.active === true ? 'true' : 'false'}
              data-locked={item.locked === true ? 'true' : 'false'}
            >
              {item.active === true && <span className={css.navIndicator} />}
              <NavIcon kind={item.icon} active={item.active === true} />
              <span className={css.navLabel}>{item.label}</span>
              <span className={css.navSpacer} />
              {item.locked === true && (
                <Lock size={11} strokeWidth={2} color="var(--celer-label-tertiary)" />
              )}
              {item.expandable === true && (
                <ChevronUp size={13} strokeWidth={2} color="var(--celer-label-tertiary)" />
              )}
            </div>
            {item.children !== undefined && item.children.length > 0 && (
              <div className={css.navSub}>
                {item.children.map((sub) => (
                  <div
                    key={sub.id}
                    className={css.navSubItem}
                    data-sub-id={sub.id}
                    data-active={sub.active === true ? 'true' : 'false'}
                  >
                    <Blocks
                      size={13}
                      strokeWidth={2}
                      color={sub.active === true ? 'var(--celer-brand-text)' : 'var(--celer-label-secondary)'}
                    />
                    <span className={css.navSubLabel}>{sub.label}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </nav>

      <div className={css.divider} />

      {/* body：btn-new-session + scroll（会话 + 工作区单一滚动区）+ divider */}
      <div className={css.body}>
        <button type="button" className={css.newSession}>
          <SquarePen size={14} strokeWidth={2} color="var(--celer-label-on-brand)" />
          <span className={css.newSessionLabel}>{data.newSessionLabel}</span>
        </button>

        <div className={css.scroll}>
          {data.sessionGroups.map((group) => (
            <div key={group.id} className={css.sessionGroup}>
              <div className={css.groupHead}>
                <span className={css.groupLabel}>{group.label}</span>
                <span className={css.groupSpacer} />
                <span className={css.groupCount}>{group.count}</span>
              </div>
              {group.sessions.map((row) => <SessionRowView key={row.id} row={row} />)}
            </div>
          ))}

          <div className={css.divider} />

          <div className={css.workspaceSection}>
            <div className={css.groupHead}>
              <Briefcase size={12} strokeWidth={2} color="var(--celer-label-tertiary)" />
              <span className={css.groupLabel}>{data.workspaces.label}</span>
              <span className={css.groupCount}>{data.workspaces.count}</span>
              <span className={css.groupSpacer} />
            </div>
            {data.workspaces.groups.map((ws) => (
              <div key={ws.id}>
                <div
                  className={css.workspaceRow}
                  data-workspace-id={ws.id}
                  data-active={ws.active === true ? 'true' : 'false'}
                >
                  <span className={css.folderTile}>
                    {ws.active === true
                      ? <FolderOpen size={12} strokeWidth={2} color="var(--celer-brand-text)" />
                      : <Folder size={12} strokeWidth={2} color="var(--celer-label-secondary)" />}
                  </span>
                  <span className={css.workspaceName}>{ws.name}</span>
                  <ChevronDown
                    size={12}
                    strokeWidth={2}
                    color="var(--celer-label-tertiary)"
                    style={{ transform: ws.active === true ? undefined : 'rotate(-90deg)' }}
                  />
                </div>
                {ws.sessions.length > 0 && (
                  <div className={css.workspaceKids}>
                    {ws.sessions.map((row) => <SessionRowView key={row.id} row={row} compact />)}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>

        <div className={css.divider} />

        {/* foot · 44：avatar + who + edition-badge + 消息铃铛 */}
        <div className={css.foot}>
          {/* 用户区 = 用户菜单的开关（设计稿 overlay · 用户菜单「点 footer 用户区弹出」） */}
          <button
            type="button"
            ref={triggerRef}
            className={css.whoTrigger}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            data-user-trigger="true"
            onClick={() => { setMenuOpen(v => !v) }}
          >
            <span className={css.avatar}>
              <User size={13} strokeWidth={2} color="var(--celer-label-secondary)" />
            </span>
            <span className={css.who}>
              <span className={css.whoName}>{data.foot.name}</span>
              <span className={css.whoSub}>{data.foot.sub}</span>
            </span>
          </button>
          <span className={css.editionBadge}>
            <img
              className={css.editionMark}
              src="corumapp://app/assets/edition-community.png"
              alt=""
              aria-hidden="true"
            />
            <span className={css.editionText}>{data.foot.edition}</span>
          </span>
          <span className={css.footSpacer} />
          <button type="button" className={css.bellButton} aria-label={`消息（未读 ${data.foot.unread}）`}>
            <Bell size={15} strokeWidth={2} color="var(--celer-label-secondary)" />
            {data.foot.unread > 0 && (
              <span className={css.bellBadge}>{data.foot.unread}</span>
            )}
          </button>
        </div>
      </div>
      {/* 用户菜单（设计稿 yGmDX / xiAsi）：200 宽 · glass-4 · 1px glass-border-active 描边 ·
          padding 8 · gap 2；定位 left 8 / bottom 36（1000 高窗下顶边 = 775 = 设计稿 y） */}
      {menuOpen && (
        <div className={css.userMenu} role="menu" aria-label="用户菜单" data-user-menu="true" ref={menuRef}>
          <div className={css.menuHead}>
            <span className={css.menuAvatar}>
              <User size={14} strokeWidth={2} color="var(--celer-label-secondary)" />
            </span>
            <span className={css.menuInfo}>
              <span className={css.menuName}>{data.foot.name}</span>
              <span className={css.menuSub}>{data.foot.sub}</span>
            </span>
          </div>
          <div className={css.menuDivider} />
          <button type="button" role="menuitem" className={css.menuItem} data-menu-item="账户与用量">
            <User size={14} strokeWidth={2} color="var(--celer-label-secondary)" />
            <span className={css.menuItemText}>账户与用量</span>
          </button>
          <button type="button" role="menuitem" className={css.menuItem} data-menu-item="用量统计">
            <ChartColumn size={14} strokeWidth={2} color="var(--celer-label-secondary)" />
            <span className={css.menuItemText}>用量统计</span>
          </button>
          <button type="button" role="menuitem" className={css.menuItem} data-menu-item="升级 PRO">
            <Star size={14} strokeWidth={2} color="var(--celer-brand-text)" />
            <span className={css.menuItemText} data-primary="true">升级 PRO</span>
          </button>
          <button type="button" role="menuitem" className={css.menuItem} data-menu-item="检查更新">
            <RefreshCw size={14} strokeWidth={2} color="var(--celer-label-secondary)" />
            <span className={css.menuItemText}>检查更新</span>
            <span className={css.menuItemSpacer} />
            <span className={css.menuUpdateDot} aria-hidden="true" />
            <span className={css.menuUpdateVer}>v0.2.0 可用</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className={css.menuItem}
            data-menu-item="设置"
            onClick={() => { setMenuOpen(false); onOpenSettings?.() }}
          >
            <Settings size={14} strokeWidth={2} color="var(--celer-label-secondary)" />
            <span className={css.menuItemText}>设置</span>
          </button>
        </div>
      )}
    </div>
  )
}
