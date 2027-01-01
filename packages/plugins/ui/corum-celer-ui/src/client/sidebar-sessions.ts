/**
 * 侧栏会话数据面 —— 把 cordis 的 `sessions` / `workspaces` / `uiSession` /
 * `corumNavigation` 服务投影成 {@link SidebarData}，并提供会话/工作区的全部动作。
 *
 * ## 设计稿语义（design.lib.pen C 段 ⑥b / S 段 eNE2a）
 *
 * - 散会话区**平铺**（不做二级时间分组），按 `updatedAt` 倒序。
 * - 子 Agent 会话**不列出**（`origin === 'subagent'` 过滤掉）。
 * - 状态点按 `uiSession.sessionStatus` 的真实信号判（不按时间/子 Agent 身份）：
 *   `running` → brand-primary · `pendingInteraction` → state-warn ·
 *   `completionUnread` → state-success · 否则空闲。
 * - 工作区手风琴：一次只展开一个（展开新的自动收起旧的）。
 * - 手动排序：每工作区一份顺序，落 `desktop-settings.json`（主进程 IPC）。
 *
 * ## 能力接口收窄（红线 3）
 *
 * 本模块不 import 实现包类型，按「本壳实际用到的方法」声明本地能力接口。
 *
 * ## uSES 稳定引用（红线 —— 已踩坑 React error #185）
 *
 * `getSnapshot` **必须永远返回稳定引用**：每次渲染都调它，返回新对象会触发
 * 「Maximum update depth exceeded」把 root 槽打崩。缓存只在 subscribe 回调里失效。
 *
 * @module @corum/corum-celer-ui/client/sidebar-sessions
 */
import type { SessionRow, SidebarData, WorkspaceGroup } from './CelerSidebar.tsx'

/* ── 时间文案（设计稿 15 态逐字照抄）────────────────────────────────── */

/** 时间文案的分界（相对 delta 口径）。 */
const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

/**
 * 相对时间文案（设计稿第三版统一口径，13 种形态逐字照抄：
 * `刚刚` / `5 分钟前` / `12 分钟前` / `42 分钟前` / `1 小时前` / `20 小时前` /
 * `1 天前` / `2 天前` / `3 天前` / `4 天前` / `5 天前` / `9月18日`）。
 *
 * 规则（**相对 delta 口径**，不是日历日 —— 昨天 23:00 距今 20h 是「20 小时前」）：
 * - < 1 分钟（含未来时间戳 delta < 0）→ `刚刚`
 * - < 1 小时 → `N 分钟前`
 * - < 1 天 → `N 小时前`
 * - < 7 天 → `N 天前`
 * - 更早 → `M月D日`（**不补零**，如 `9月18日`）
 *
 * ⚠️ `7 天` 分界是推断：设计稿样本里 `N 天前` 最大 5 天、`M月D日` 最小是 95 天前。
 * @param updatedAt - 毫秒时间戳。
 * @param now - 当前时间戳（注入以便单测钉住）。
 * @returns 短文案；缺失/非法返回 `—`。
 */
export function formatRelativeTime(updatedAt: number | undefined, now: number): string {
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return '—'
  const delta = now - updatedAt
  if (delta < MINUTE_MS) return '刚刚'
  if (delta < HOUR_MS) return `${Math.floor(delta / MINUTE_MS)} 分钟前`
  if (delta < DAY_MS) return `${Math.floor(delta / HOUR_MS)} 小时前`
  if (delta < 7 * DAY_MS) return `${Math.floor(delta / DAY_MS)} 天前`
  const d = new Date(updatedAt)
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

/* ── 状态点判据（uiSession.sessionStatus 真实信号）────────────────────── */

/** `uiSession.sessionStatus` 快照里单条会话状态的窄化形态。 */
export interface SessionStatusEntry {
  readonly running?: boolean | undefined
  readonly pendingInteraction?: unknown
  readonly completionUnread?: boolean | undefined
}

/**
 * 会话行状态点颜色（设计稿四色，按 `uiSession.sessionStatus` 的真实信号判）。
 *
 * 判据优先级（DESIGN.md §1.7）：
 * 1. `running === true` → `brand`（`$brand-primary`）
 * 2. `pendingInteraction !== undefined` → `warn`（`$state-warn`）
 * 3. `completionUnread === true` → `success`（`$state-success`）
 * 4. 否则 → `idle`
 *
 * 不按时间或子 Agent 身份判（用户已确认）。
 * @param status - 该会话的 `sessionStatus` 条目（缺失 = 空闲）。
 * @returns 状态点颜色。
 */
export function sessionDot(status: SessionStatusEntry | undefined): SessionRow['dot'] {
  if (status === undefined) return 'idle'
  if (status.running === true) return 'brand'
  if (status.pendingInteraction !== undefined) return 'warn'
  if (status.completionUnread === true) return 'success'
  return 'idle'
}

/* ── 散会话 / 工作区归属划分 ────────────────────────────────────────── */

/** 会话摘要的窄化形态（内部投影用）。 */
export interface RawSession {
  readonly id: string
  readonly title: string
  readonly updatedAt: number | undefined
  readonly cwd: string | undefined
  readonly blank: boolean
  readonly origin: string | undefined
}

/**
 * 把会话摘要表投影成内部形态。
 *
 * 子 Agent 会话**不列出**（`origin === 'subagent'` 跳过；入口由进入主会话后的
 * 其它组件承接）。这是散会话与工作区成员的唯一入口，在这里过滤即覆盖两处。
 */
export function readSessions(
  byId: Record<string, {
    displayTitle?: string
    title?: string
    updatedAt?: number
    blank?: boolean
    cwd?: string
    origin?: string
  }> | undefined,
): RawSession[] {
  const src = byId ?? {}
  const out: RawSession[] = []
  for (const [id, row] of Object.entries(src)) {
    if (row === null || typeof row !== 'object') continue
    if (row.origin === 'subagent') continue
    out.push({
      id,
      title: row.displayTitle ?? row.title ?? id,
      updatedAt: row.updatedAt,
      cwd: row.cwd,
      blank: row.blank === true,
      origin: row.origin,
    })
  }
  return out
}

/**
 * 把全部会话划分成「散会话」与「各工作区成员」。
 *
 * 设计稿语义：会话区只放未归入任何工作区的散会话；归入的显示在对应工作区集合里。
 * 一个会话若同时出现在多个工作区的 `sessionIds` 里（数据异常），归到第一个。
 * @param all - 全部会话摘要。
 * @param workspaceItems - 工作区列表项。
 * @returns 散会话列表 + 每个工作区的成员映射。
 */
export function partitionSessions(
  all: readonly RawSession[],
  workspaceItems: readonly { workspaceId?: string; sessionIds?: readonly string[] }[],
): { loose: RawSession[]; membersByWorkspace: Map<string, RawSession[]> } {
  const byId = new Map<string, RawSession>()
  for (const s of all) byId.set(s.id, s)
  const claimed = new Set<string>()
  const membersByWorkspace = new Map<string, RawSession[]>()
  for (const ws of workspaceItems) {
    const wid = ws.workspaceId ?? ''
    const members: RawSession[] = []
    for (const sid of ws.sessionIds ?? []) {
      const hit = byId.get(sid)
      if (hit === undefined) continue
      if (claimed.has(sid)) continue
      claimed.add(sid)
      members.push(hit)
    }
    membersByWorkspace.set(wid, members)
  }
  const loose = all.filter(s => !claimed.has(s.id))
  return { loose, membersByWorkspace }
}

/* ── 手动排序 ────────────────────────────────────────────────────────── */

/**
 * 散会话（「任务」分组）手动顺序的保留键。
 *
 * 与真工作区 id 同权：主进程 `startup-settings` 的键是任意字符串、`ipc.ts`
 * 只校验 `typeof workspaceId === 'string'`，故 `getManualOrder` /
 * `saveManualOrder` 对任意字符串键都工作。真工作区 id 是 `randomUUID()`（v4，
 * 36 字符带连字符），不可能等于 `__loose__`。
 */
export const LOOSE_ORDER_KEY = '__loose__'

/**
 * 工作区**列表**（工作区行拖拽排序）的保留键。
 *
 * 与 {@link LOOSE_ORDER_KEY} 同构：拖拽 hook 用它区分「拖的是工作区行」还是
 * 「拖的是会话行」。不可能等于真 workspaceId（v4 UUID）。
 */
export const WORKSPACES_LIST_KEY = '__workspaces__'

/**
 * 排序模式（**按列表各自持有**：任务 / 工作区互不影响）。
 *
 * 设计稿 eNE2a 只画了「工作区」标题 ⋯ 的排序子菜单；2026-12-23 用户定调
 * 「任务」与「工作区」各自一个 ⋯ 菜单、各自切自己的排序方式，故两个列表
 * 各有一份 mode，不再共用一个全局 `sortMode`（共用会让入口看起来在 A 上、
 * 效果落在 B 上 —— 用户报障的原始 BUG）。
 */
export type SortMode = 'recency' | 'manual'

/** 两个可排序的列表。 */
export type SortTarget = 'loose' | 'workspaces'

/**
 * 按手动顺序重排工作区成员。
 *
 * 不在 `manualOrder` 里的会话（新建会话）追加到末尾；`manualOrder` 里引用了
 * 但实际不存在的会话跳过。
 * @param members - 工作区成员列表。
 * @param manualOrder - 手动顺序（会话 id 数组）。
 * @returns 重排后的成员列表。
 */
export function applyManualOrder(
  members: readonly RawSession[],
  manualOrder: readonly string[],
): RawSession[] {
  const byId = new Map<string, RawSession>()
  for (const m of members) byId.set(m.id, m)
  const out: RawSession[] = []
  const seen = new Set<string>()
  for (const id of manualOrder) {
    const hit = byId.get(id)
    if (hit === undefined) continue
    out.push(hit)
    seen.add(id)
  }
  for (const m of members) {
    if (!seen.has(m.id)) out.push(m)
  }
  return out
}

/**
 * 按置顶顺序重排会话行：置顶区（`pinnedIds` 顺序即显示顺序，最新置顶在最前）
 * → 非置顶区（保持 `rows` 原顺序）。不存在的 id 跳过，重复 id 只取一次。
 *
 * 与工作区 `orderWorkspaceItems` 的置顶逻辑同口径（2026-12-24 用户既定规则）。
 * @param rows - 已按当前排序模式排好的行（置顶前）。
 * @param pinnedIds - 置顶会话 id（最新置顶在最前）。
 * @returns 置顶区在前的行列表。
 */
export function applySessionPinOrder<T extends { readonly id: string }>(
  rows: readonly T[],
  pinnedIds: readonly string[],
): T[] {
  const byId = new Map<string, T>()
  for (const row of rows) byId.set(row.id, row)
  const pinnedOut: T[] = []
  const taken = new Set<string>()
  for (const id of pinnedIds) {
    const hit = byId.get(id)
    if (hit !== undefined && !taken.has(id)) { pinnedOut.push(hit); taken.add(id) }
  }
  const restOut = rows.filter(row => !taken.has(row.id))
  return [...pinnedOut, ...restOut]
}

/**
 * 计算拖拽放下后的新顺序（插入位置计算）。
 *
 * @param currentOrder - 当前顺序（id 数组）。
 * @param dragId - 被拖拽的会话 id。
 * @param targetIndex - 目标行的索引（拖到列表上/下半区决定前/后，已在调用方算好）。
 * @returns 新顺序数组。
 */
export function computeDropOrder(
  currentOrder: readonly string[],
  dragId: string,
  targetIndex: number,
): string[] {
  const withoutDrag = currentOrder.filter(id => id !== dragId)
  // targetIndex 是相对「去掉 dragId 后」的列表；夹到合法区间。
  const clamped = Math.max(0, Math.min(targetIndex, withoutDrag.length))
  return [...withoutDrag.slice(0, clamped), dragId, ...withoutDrag.slice(clamped)]
}

/**
 * 键盘 ⌥↑ / ⌥↓ 移动一位后的新顺序。
 * @param currentOrder - 当前顺序。
 * @param id - 选中的会话 id。
 * @param direction - `-1` 上移 / `+1` 下移。
 * @returns 新顺序（移动非法时返回原数组引用）。
 */
export function keyboardMoveOrder(
  currentOrder: readonly string[],
  id: string,
  direction: -1 | 1,
): readonly string[] {
  const idx = currentOrder.indexOf(id)
  if (idx === -1) return currentOrder
  const newIdx = idx + direction
  if (newIdx < 0 || newIdx >= currentOrder.length) return currentOrder
  const arr = [...currentOrder]
  const [item] = arr.splice(idx, 1)
  arr.splice(newIdx, 0, item)
  return arr
}

/* ── 能力接口（红线 3：本地收窄，不 import 实现包）───────────────────── */

/** `sessions` 服务窄化面。 */
export interface SessionsServiceFace {
  readonly list?: {
    getSnapshot(): {
      byId?: Record<string, {
        displayTitle?: string
        title?: string
        updatedAt?: number
        blank?: boolean
        cwd?: string
        origin?: string
      }>
      /** 快照阶段：`pending`（加载中）/ `ready`（已就绪）。pending 时 byId 可能为空。 */
      phase?: string
    }
    subscribe?: (listener: () => void) => () => void
  }
  readonly refresh?: () => void
  readonly create?: (opts?: { workspaceId?: string; cwd?: string; sessionId?: string }) => Promise<string>
}

/** `corumNavigation` 服务窄化面（切会话的唯一权威口径）。 */
export interface NavigationServiceFace {
  readonly selection?: { getSnapshot(): { sessionId?: string }; subscribe?: (listener: () => void) => () => void }
  readonly openSession?: (id: string) => void
  readonly clearSelection?: () => void
}

/** `uiSession` 服务窄化面（会话 UI 状态）。 */
export interface UiSessionServiceFace {
  readonly sessionStatus?: {
    getSnapshot(): ReadonlyMap<string, SessionStatusEntry>
    subscribe?: (listener: () => void) => () => void
  }
  /**
   * 槽机制的 session scope 绑定来源（`uiSession.adapter.current`）：
   * `key !== undefined` = 当前有主视图会话（可以渲染 `scope: 'session'` 的严格子槽）。
   *
   * ⚠️ 与 `navigation.selection.sessionId`（列表选择态）不是同一个量 —— 见
   * `corum-ui-titlebar/TitleBar.tsx:66-70` 的注释：选中的会话与主视图保留的会话
   * 在「选了会话但主视图保留的不是它」时不等，拿列表选择态当守卫会放行渲染并炸掉
   * 整条带子。故 `corum.titlebar.session`（strict session 槽）的渲染守卫必须用
   * **这一份**（就是槽机制自己用的那份绑定）。
   */
  readonly adapter?: {
    readonly current?: {
      getSnapshot(): { key?: string } | undefined
      subscribe?: (listener: () => void) => () => void
    }
  }
}

/**
 * `notifications` 服务窄化面（`corum-desktop` client 半 provide 的通知 store）。
 *
 * 只读未读计数所需的最小面：快照 = `CorumNotification[]`，未读 = `!read` 的条数
 * （store 自己的注释即此口径：「未读数 = `!read` 的条数，即 bell 徽标数字」）。
 * 服务缺席（纯 web / 精简组合）时 `ctx.get('notifications', false)` 返回 undefined ⇒ 未读 0。
 */
export interface NotificationsServiceFace {
  readonly getSnapshot?: () => readonly { readonly read?: boolean | undefined }[]
  readonly subscribe?: (listener: () => void) => () => void
}

/**
 * `workspaces` 服务窄化面。
 *
 * 字段位置按实机快照：`workspaceId` / `path` / `title` / `sessionIds` ——
 * 路径字段叫 `path`（不是 `cwd`）；会话归属由 `sessionIds` 给出。
 */
export interface WorkspacesServiceFace {
  readonly list?: {
    getSnapshot(): {
      items?: readonly {
        workspaceId?: string
        path?: string
        title?: string
        sessionIds?: readonly string[]
      }[]
      archivedSessionIds?: readonly string[]
      /** 快照阶段：`pending`（加载中）/ `ready`（已就绪）。pending 时 items 可能为空。 */
      phase?: string
    }
    subscribe?: (listener: () => void) => () => void
  }
  readonly create?: (input?: unknown) => Promise<unknown> | unknown
  readonly rename?: (workspaceId: string, title: string) => Promise<void> | void
  readonly delete?: (workspaceId: string) => Promise<void> | void
  readonly archiveSession?: (workspaceId: string, sessionId: string) => Promise<void> | void
  readonly unarchiveSession?: (workspaceId: string, sessionId: string) => Promise<void> | void
  readonly insertSessionBefore?: (workspaceId: string, sessionId: string, beforeId: string | null) => Promise<void> | void
  /** 重新拉一次工作区列表（subscribe 时主动调用，保证 ready 数据进缓存）。 */
  readonly refresh?: () => void
  /** 初始化默认工作区（无工作区时首次加载触发）。 */
  readonly initializeDefault?: () => void
}

/**
 * 桌面桥里手动排序持久化用到的两个方法（红线 3：本地能力接口）。
 *
 * 真源在主进程 `desktop-settings.json`（不用 localStorage —— host webserver
 * 绑临时端口，每次重启全新 origin）。
 */
export interface WorkspaceOrderBridge {
  getWorkspaceManualOrders?: (() => Promise<Record<string, string[]>>) | undefined
  setWorkspaceManualOrder?: ((workspaceId: string, order: string[]) => Promise<void>) | undefined
  /** 工作区列表的排序模式 / 手动顺序 / 置顶顺序（`desktop-settings.json`）。 */
  getWorkspaceListPrefs?: (() => Promise<{ sortMode: 'recency' | 'manual'; manualOrder: readonly string[]; pinned: readonly string[]; pinnedSessions: readonly string[] }>) | undefined
  setWorkspaceListPrefs?: ((prefs: Partial<{ sortMode: 'recency' | 'manual'; manualOrder: string[]; pinned: string[]; pinnedSessions: string[] }>) => Promise<unknown>) | undefined
}

/**
 * 会话行的动作能力面（右键菜单用；红线 3 本地收窄）。
 *
 * 全部可缺席：**无能力 ⇒ 菜单项不渲染**（不留死按钮）。实现由 `index.tsx` 在
 * apply 内用可用服务/RPC 组装后注入 —— 本模块不认识 cordis ctx。
 */
export interface SessionOps {
  /** 重命名会话（`session/rename`）。 */
  readonly renameSession?: ((id: string, title: string) => Promise<void> | void) | undefined
  /** 归档会话（`workspaces.archiveSession`）。 */
  readonly archiveSession?: ((id: string) => Promise<void> | void) | undefined
  /** 分叉会话（`corumAgent/forkTaskAgent`），返回新会话 id（有则切过去）。 */
  readonly forkSession?: ((id: string) => Promise<string | undefined> | string | undefined) | undefined
  /** 经验提炼（`corumAgent/distillStart`）。 */
  readonly distillSession?: ((id: string) => Promise<void> | void) | undefined
}

/* ── 侧栏数据面 ──────────────────────────────────────────────────────── */

/** 侧栏会话数据面的对外形状。 */
export interface SidebarSessionsFace {
  /** 当前快照投影（每次渲染由 `useSyncExternalStore` 触发）。 */
  readonly getSnapshot: () => SidebarData
  /**
   * 数据源是否已就绪（`sessions` / `workspaces` 的 `phase` 都是 `ready`）。
   *
   * 消费方的 uSES 层用它决定**能不能缓存快照**：未就绪时的空快照不能缓存 ——
   * 快照源只在数据真变化时通知（实测 `workspaces.list.subscribe` 在 items 早已
   * 30 项且 ready 时 fired 次数 = 0），缓存了就永远停在「工作区 0」。
   */
  readonly isDataReady: () => boolean
  /** 订阅会话/工作区/导航变更。 */
  readonly subscribe: (listener: () => void) => () => void
  /** 新建会话（失败返回错误文案，成功返回 null）。 */
  readonly createSession: (workspaceId?: string) => Promise<string | null>
  /** 切到某个会话（失败返回错误文案，成功返回 null）。 */
  readonly selectSession: (id: string) => Promise<string | null>
  /** 当前激活的会话 id（用于高亮）。 */
  readonly activeSessionId: () => string | undefined
  /**
   * 切侧栏导航的当前页（`task` / `market` / `integrations` / `plugins` / `skills` /
   * `mcp` / `extensions`）。唯一状态源 —— 导航选中态与集成中心子项的展开态都由它派生。
   */
  readonly selectNav: (id: string) => void
  /** 能力是否齐备。 */
  readonly capabilities: {
    readonly sessions: boolean
    readonly workspaces: boolean
    readonly create: boolean
    readonly navigate: boolean
  }
  /** 展开的工作区 id（手风琴：一次只展开一个）。 */
  readonly expandedWorkspace: () => string | undefined
  /** 展开 / 收起工作区（展开新的自动收起旧的）。 */
  readonly toggleWorkspace: (id: string) => void
  /** 显式写入工作区焦点（点行内 ⊕ 新建会话时置为焦点；undefined 清除焦点），不改变手风琴以外的状态。 */
  readonly setFocusedWorkspaceId: (id: string | undefined) => void
  /** 新建工作区（选目录）。失败返回错误文案，成功返回 null。 */
  readonly createWorkspace: () => Promise<string | null>
  /** 重命名工作区。失败返回错误文案，成功返回 null。 */
  readonly renameWorkspace: (workspaceId: string, title: string) => Promise<string | null>
  /** 从列表移除工作区（不删除会话）。失败返回错误文案，成功返回 null。 */
  readonly removeWorkspace: (workspaceId: string) => Promise<string | null>
  /** 排序模式（按目标查：任务 / 工作区各一份，互不影响）。 */
  readonly sortMode: (target: SortTarget) => SortMode
  /** 切排序模式（recency / manual），只影响指定列表。 */
  readonly setSortMode: (mode: SortMode, target: SortTarget) => void
  /** 读取某工作区的手动顺序。 */
  readonly getManualOrder: (workspaceId: string) => readonly string[]
  /** 保存某工作区的手动顺序（落主进程 desktop-settings.json）。 */
  readonly saveManualOrder: (workspaceId: string, order: string[]) => void
  /** 工作区列表的手动顺序（工作区 id 数组，落盘）。 */
  readonly getWorkspaceListOrder: () => readonly string[]
  /** 保存工作区列表的手动顺序（拖拽后落盘）。 */
  readonly saveWorkspaceListOrder: (order: string[]) => void
  /** 置顶的工作区 id（最新置顶在最前；落盘）。 */
  readonly getPinnedWorkspaces: () => readonly string[]
  /** 置顶 / 取消置顶一个工作区（置顶时放到最前）。 */
  readonly togglePinnedWorkspace: (workspaceId: string) => void
  /** 置顶 / 取消置顶一个任务列表散会话（置顶时放到最前；落盘）。 */
  readonly togglePinnedSession: (sessionId: string) => void
  /** 会话行动作的能力面（缺席即对应菜单项不渲染 / 不禁用死按钮）。 */
  readonly capabilities2: {
    readonly renameSession: boolean
    readonly archiveSession: boolean
    readonly forkSession: boolean
    readonly distillSession: boolean
  }
  /** 重命名会话（`session/rename` RPC）。失败返回错误文案，成功返回 null。 */
  readonly renameSession: (id: string, title: string) => Promise<string | null>
  /** 归档会话（隐藏出列表，日志保留）。失败返回错误文案，成功返回 null。 */
  readonly archiveSession: (id: string) => Promise<string | null>
  /** 分叉会话（`corumAgent/forkTaskAgent`）并切到子会话。失败返回错误文案，成功返回 null。 */
  readonly forkSession: (id: string) => Promise<string | null>
  /** 经验提炼会话（`corumAgent/distillStart`）。失败返回错误文案，成功返回 null。 */
  readonly distillSession: (id: string) => Promise<string | null>
}

/**
 * 等新会话行出现在客户端列表快照里。
 * @param sessions - `sessions` 服务。
 * @param sessionId - 新会话 id。
 * @param timeoutMs - 等待上限。
 * @returns 行是否出现。
 */
export async function waitForSessionRow(
  sessions: SessionsServiceFace | undefined,
  sessionId: string,
  timeoutMs = 3000,
): Promise<boolean> {
  const has = (): boolean => {
    const byId = sessions?.list?.getSnapshot()?.byId
    return byId !== undefined && byId[sessionId] !== undefined
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (has()) return true
    await new Promise(resolve => setTimeout(resolve, 60))
  }
  return has()
}

/**
 * 取工作区显示名：有自定义标题用标题，否则取路径末段。
 * @param item - 工作区列表项。
 * @returns 显示名。
 */
export function workspaceDisplayName(item: { title?: string; path?: string }): string {
  if (item.title !== undefined && item.title !== '') return item.title
  const path = item.path ?? ''
  const segments = path.split(/[\\/]/).filter(x => x !== '')
  return segments[segments.length - 1] ?? path
}

/**
 * 组装侧栏数据面。
 * @param sessions - `sessions` 服务（缺席传 undefined）。
 * @param workspaces - `workspaces` 服务（缺席传 undefined）。
 * @param navigation - `corumNavigation` 服务（缺席传 undefined）。
 * @param uiSession - `uiSession` 服务（缺席传 undefined）。
 * @param orderBridge - 手动排序持久化桥（缺席传 undefined）。
 * @param now - 当前时间戳（默认 `Date.now()`；单测注入）。
 * @param sessionOps - 会话行动作面（右键菜单用；缺席即对应菜单项不渲染）。
 * @param notifications - `notifications` 服务窄化面（未读角标；缺席 = 未读 0）。
 * @returns 侧栏数据面。
 */
export function createSidebarSessionsFace(
  sessions: SessionsServiceFace | undefined,
  workspaces: WorkspacesServiceFace | undefined,
  navigation: NavigationServiceFace | undefined,
  uiSession: UiSessionServiceFace | undefined,
  orderBridge: WorkspaceOrderBridge | undefined,
  now: number = Date.now(),
  sessionOps: SessionOps | undefined = undefined,
  notifications: NotificationsServiceFace | undefined = undefined,
): SidebarSessionsFace {
  const activeId = (): string | undefined => navigation?.selection?.getSnapshot()?.sessionId
  const capabilities = {
    sessions: sessions !== undefined,
    workspaces: workspaces !== undefined,
    create: typeof sessions?.create === 'function',
    navigate: typeof navigation?.openSession === 'function',
  }

  // 当前导航选中页（唯一状态源）。默认「任务 / 普通会话」语境 ⇒ 任务 active、集成中心收起。
  // 2026-12-26 Q4 拍板：集成中心子项的展开态改由页面状态驱动（不再写死 active /
  // 也不再在 CelerSidebar 里用本地 useState(true) 恒展开）。
  let selectedNav = 'task'
  /** 可被选中的导航页 id（「项目」带锁 = 未上线语义，不可选中）。 */
  const SELECTABLE_NAV = new Set(['task', 'market', 'integrations', 'plugins', 'skills', 'mcp', 'extensions'])

  // 手风琴状态：一次只展开一个工作区（设计稿规则 5）。
  let expandedWs: string | undefined = undefined
  // 两个列表的排序模式（默认都是「最近更新」）。
  // 任务（散会话）与工作区**列表本身**各自独立（2026-12-24 用户澄清：
  // 「工作区排序」指工作区列表排序，不是工作区内的会话排序）。
  const sortModes: Record<SortTarget, SortMode> = { loose: 'recency', workspaces: 'recency' }
  // 手动顺序缓存：workspaceId → sessionId[]（工作区**内**会话顺序，启动时从桥异步加载）。
  const manualOrderCache = new Map<string, string[]>()
  // 工作区列表的手动顺序（工作区 id 数组）+ 置顶顺序（最新置顶在最前）。
  let wsListManualOrder: string[] = []
  let pinnedWorkspaces: string[] = []
  // 任务列表（散会话）的置顶顺序（最新置顶在最前）。
  let pinnedSessions: string[] = []

  // 启动时从主进程读一次手动顺序。
  if (orderBridge?.getWorkspaceManualOrders !== undefined) {
    void orderBridge.getWorkspaceManualOrders().then(orders => {
      if (orders === null || typeof orders !== 'object') return
      for (const [wid, order] of Object.entries(orders)) {
        if (Array.isArray(order)) {
          manualOrderCache.set(wid, order.filter(id => typeof id === 'string'))
        }
      }
    }).catch(() => { /* 排序只是观感，读失败不打断 */ })
  }

  // 启动时从主进程读一次工作区列表偏好（排序模式 / 手动顺序 / 置顶）。
  if (orderBridge?.getWorkspaceListPrefs !== undefined) {
    void orderBridge.getWorkspaceListPrefs().then(prefs => {
      if (prefs === null || typeof prefs !== 'object') return
      if (prefs.sortMode === 'manual' || prefs.sortMode === 'recency') sortModes.workspaces = prefs.sortMode
      if (Array.isArray(prefs.manualOrder)) wsListManualOrder = prefs.manualOrder.filter(id => typeof id === 'string')
      if (Array.isArray(prefs.pinned)) pinnedWorkspaces = prefs.pinned.filter(id => typeof id === 'string')
      if (Array.isArray(prefs.pinnedSessions)) pinnedSessions = prefs.pinnedSessions.filter(id => typeof id === 'string')
      notify()
    }).catch(() => { /* 读失败不打断 */ })
  }

  const projectRow = (
    raw: RawSession,
    current: string | undefined,
    status: SessionStatusEntry | undefined,
  ): SessionRow => ({
    id: raw.id,
    title: raw.title,
    time: formatRelativeTime(raw.updatedAt, now),
    dot: sessionDot(status),
    ...(raw.id === current ? { active: true } : {}),
  })

  /**
   * 工作区列表的顺序：置顶优先（**最新置顶在最前**）→ 其余按 sortMode
   * （`recency` = host 原顺序 / `manual` = 用户拖拽后的 `wsListManualOrder`）。
   * @param items - host 给的工作区列表（原顺序）。
   * @returns 排好序的工作区列表。
   */
  const orderWorkspaceItems = <T extends { workspaceId?: string }>(items: readonly T[]): T[] => {
    const byId = new Map<string, T>()
    for (const it of items) if (it.workspaceId !== undefined) byId.set(it.workspaceId, it)
    // 置顶区：pinnedWorkspaces 顺序即显示顺序（最新置顶在最前），不存在的跳过。
    const pinnedOut: T[] = []
    const taken = new Set<string>()
    for (const wid of pinnedWorkspaces) {
      const hit = byId.get(wid)
      if (hit !== undefined && !taken.has(wid)) { pinnedOut.push(hit); taken.add(wid) }
    }
    // 非置顶区：manual 按 wsListManualOrder，否则保持 host 顺序。
    const restBase = items.filter((it) => it.workspaceId === undefined || !taken.has(it.workspaceId))
    let restOut: T[]
    if (sortModes.workspaces === 'manual' && wsListManualOrder.length > 0) {
      const orderIdx = new Map(wsListManualOrder.map((id, i) => [id, i]))
      restOut = [...restBase].sort((a, b) => {
        const ia = orderIdx.get(a.workspaceId ?? '') ?? Number.MAX_SAFE_INTEGER
        const ib = orderIdx.get(b.workspaceId ?? '') ?? Number.MAX_SAFE_INTEGER
        return ia - ib
      })
    } else {
      restOut = restBase
    }
    return [...pinnedOut, ...restOut]
  }

  const projectWorkspaceGroups = (
    all: readonly RawSession[],
    current: string | undefined,
    statusMap: ReadonlyMap<string, SessionStatusEntry> | undefined,
  ): WorkspaceGroup[] => {
    const rawItems = workspaces?.list?.getSnapshot()?.items ?? []
    const items = orderWorkspaceItems(rawItems)
    const { membersByWorkspace } = partitionSessions(all, rawItems)
    const groups: WorkspaceGroup[] = []
    for (const item of items) {
      const wid = item.workspaceId ?? ''
      const members = membersByWorkspace.get(wid) ?? []
      // 工作区**内**的会话行固定按最近更新倒序（2026-12-24 用户澄清：
      // 「工作区排序」指工作区列表排序；工作区内会话不再有手动排序）。
      const ordered = [...members].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      groups.push({
        id: wid,
        name: workspaceDisplayName(item),
        path: item.path,
        pinned: pinnedWorkspaces.includes(wid),
        sessions: ordered.map(raw => projectRow(raw, current, statusMap?.get(raw.id))),
        ...(wid === expandedWs ? { expanded: true } : {}),
      })
    }
    return groups
  }

  // 快照缓存（uSES 稳定引用：只在 subscribe 回调里失效）。
  // ⚠️ pending 阶段不缓存 —— 数据还没 ready，缓存了会卡在空列表（workspaces 坑：
  // subscribe 早于 ready ⇒ 首次 getSnapshot 读到 items=0 ⇒ 缓存 ⇒ ready 后快照源
  // 不保证通知（items 没变）⇒ 永远停在 0）。pending 时每次都重算，ready 后才缓存。
  let snapshotCache: SidebarData | undefined = undefined

  /** 订阅方集合（主动动作后要通知它们，否则消费方缓存不失效、UI 不动）。 */
  const listeners = new Set<() => void>()
  /**
   * 主动动作后：失效缓存 + 通知所有订阅方。
   *
   * 6 个主动动作（toggleWorkspace / createWorkspace / renameWorkspace /
   * removeWorkspace / setSortMode / saveManualOrder）原先只清 `snapshotCache` 而不通知，
   * 消费方（`index.tsx` 的 `sidebarCache`）因此一直读旧快照 ⇒ 点工作区行无反应。
   */
  const notify = (): void => {
    snapshotCache = undefined
    for (const fn of listeners) fn()
  }

  /** 两个快照源是否都已 ready（pending 时不缓存）。 */
  const isDataReady = (): boolean => {
    const wsPhase = workspaces?.list?.getSnapshot()?.phase
    const sPhase = sessions?.list?.getSnapshot()?.phase
    // phase 缺失时保守按 ready 处理（旧版服务不报 phase 也能工作）。
    const wsReady = wsPhase === undefined || wsPhase === 'ready'
    const sReady = sPhase === undefined || sPhase === 'ready'
    return wsReady && sReady
  }

  /**
   * 未读消息数（`notifications` store 的真实未读数 = `!read` 的条数；服务缺席 / 空 = 0）。
   * 设计稿 `X9DxN ZuKm9` 的角标只在 > 0 时渲染 —— 0 不画块是正确的默认态，
   * 设计稿上的数字 3 是示例数据（不写死）。
   */
  const unreadCount = (): number => {
    const items = notifications?.getSnapshot?.() ?? []
    let n = 0
    for (const item of items) {
      if (item !== null && typeof item === 'object' && item.read !== true) n += 1
    }
    return n
  }

  const face: SidebarSessionsFace = {
    capabilities,
    activeSessionId: () => activeId(),
    isDataReady,
    getSnapshot: () => {
      // ⚠️ **无条件返回稳定引用**（uSES 契约）：pending 期返回新对象会触发
      // 「Maximum update depth exceeded」（React error #185）把 root 槽打崩
      // —— 2026-12-22 实测两次（一次在消费方 index.tsx，一次在这里）。
      // 就绪时序由**订阅侧**解决（index.tsx 的就绪轮询 + 本 face 的主动 refresh）。
      if (snapshotCache !== undefined) return snapshotCache
      const current = activeId()
      const sessionsSnap = sessions?.list?.getSnapshot()
      // 归档会话**不出现在侧栏列表**（`workspaces.list.archivedSessionIds` 是归档集
      // 的唯一口径；归档 = 隐藏出列表，日志保留。右键菜单「归档」的可见效果就靠这里）。
      const archivedSet = new Set(workspaces?.list?.getSnapshot()?.archivedSessionIds ?? [])
      // 空草稿会话（`blank: true`，未发首条消息）**不进侧栏历史列表**：既不污染
      // 「任务」散会话列表（looseSessions），也不进工作区子会话（projectWorkspaceGroups
      // 消费同一个 all）；发出首条消息后 blank 变 false 自动出现（S4 规格）。
      const all = readSessions(sessionsSnap?.byId)
        .filter(s => !s.blank && !archivedSet.has(s.id))
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      const statusMap = uiSession?.sessionStatus?.getSnapshot()
      const wsGroups = projectWorkspaceGroups(all, current, statusMap)
      // 散会话 = 全部会话 − 工作区成员。
      const wsSessionIds = new Set<string>()
      for (const ws of workspaces?.list?.getSnapshot()?.items ?? []) {
        for (const sid of ws.sessionIds ?? []) wsSessionIds.add(sid)
      }
      const loose = all.filter(s => !wsSessionIds.has(s.id))
      // 散会话排序：manual 模式按 `LOOSE_ORDER_KEY` 下保存的顺序（**只看 loose 那份**），
      // recency 模式保持 updatedAt 倒序（all 已排序）。
      let looseOrdered: RawSession[]
      if (sortModes.loose === 'manual') {
        const savedLoose = manualOrderCache.get(LOOSE_ORDER_KEY)
        looseOrdered = applyManualOrder(loose, savedLoose ?? [])
        // 手动顺序只描述非置顶会话（置顶区恒由 `pinnedSessions` 决定；拖拽不覆盖置顶）。
        const looseNonPinned = looseOrdered.map(m => m.id).filter(id => !pinnedSessions.includes(id))
        if (looseNonPinned.length > (savedLoose?.length ?? 0)) {
          manualOrderCache.set(LOOSE_ORDER_KEY, looseNonPinned)
        }
      } else {
        looseOrdered = loose
      }
      // 置顶区永远在非置顶区之前（最新置顶在最前；置顶不受 recency 时间刷新影响）。
      const loosePinned = applySessionPinOrder(looseOrdered, pinnedSessions)
      const snapshot: SidebarData = {
        brand: { wordmark: 'eler', version: '0.2.0' },
        // 导航选中态按当前页派生（**不写死**）：
        // - 默认 / 普通会话语境：只有「任务」active，集成中心无 active（CelerSidebar 据此收起子项）
        // - 在集成中心父页：父行 active（展开 + chevron-up）
        // - 在某个子页：该子项 active（父行仅展开态，按设计稿 X9DxN `Mb06L` + `YMrdb`）
        nav: [
          { id: 'task', label: '任务', icon: 'message-square', ...(selectedNav === 'task' ? { active: true } : {}) },
          { id: 'project', label: '项目', icon: 'folder-kanban', locked: true },
          { id: 'market', label: '市场', icon: 'store', ...(selectedNav === 'market' ? { active: true } : {}) },
          {
            id: 'integrations',
            label: '集成中心',
            icon: 'blocks',
            expandable: true,
            ...(selectedNav === 'integrations' ? { active: true } : {}),
            children: [
              { id: 'plugins', label: '插件', ...(selectedNav === 'plugins' ? { active: true } : {}) },
              { id: 'skills', label: '技能', ...(selectedNav === 'skills' ? { active: true } : {}) },
              { id: 'mcp', label: 'MCP 服务器', ...(selectedNav === 'mcp' ? { active: true } : {}) },
              { id: 'extensions', label: '扩展包', ...(selectedNav === 'extensions' ? { active: true } : {}) },
            ],
          },
        ],
        newSessionLabel: '新会话',
        // 只有散会话带 `pinned` 标记；工作区内会话（projectWorkspaceGroups）不带。
        looseSessions: loosePinned.map(raw => ({
          ...projectRow(raw, current, statusMap?.get(raw.id)),
          pinned: pinnedSessions.includes(raw.id),
        })),
        looseSortMode: sortModes.loose,
        workspaces: {
          label: '工作区',
          count: wsGroups.length,
          groups: wsGroups,
          sortMode: sortModes.workspaces,
          hasWorkspaces: wsGroups.length > 0,
        },
        foot: { name: '本机使用', sub: '未登录', edition: '社区版', unread: unreadCount() },
      }
      // 无条件缓存（uSES 稳定引用）；就绪由订阅侧推。
      snapshotCache = snapshot
      return snapshot
    },
    subscribe: (listener) => {
      listeners.add(listener)
      const invalidate = (): void => { snapshotCache = undefined; listener() }
      const a = sessions?.list?.subscribe?.(invalidate)
      const b = workspaces?.list?.subscribe?.(invalidate)
      // 导航选中态：外部切到某个会话（任何入口）时，无论此前停在哪一页都落回「任务」
      // 语境（集成中心随之收起）。只对**换了一个非空会话**生效 —— 清空选择（关闭会话）
      // 不回退，避免用户刚点进集成中心就被拉回任务。
      let lastSessionId = activeId()
      const onSelection = (): void => {
        const cur = activeId()
        if (cur !== undefined && cur !== lastSessionId) selectedNav = 'task'
        lastSessionId = cur
        invalidate()
      }
      const c = navigation?.selection?.subscribe?.(onSelection)
      const d = uiSession?.sessionStatus?.subscribe?.(invalidate)
      // 未读角标的数据源（notifications store）：变更即使缓存失效并通知。
      const e = notifications?.subscribe?.(invalidate)
      // 主动刷新两个源（让 host 的 ready/added 事件推数据过来）。
      void sessions?.refresh?.()
      void workspaces?.refresh?.()
      // 立即失效缓存 + 通知 listener：保证「订阅时刻的数据」一定进缓存。
      // 快照源不保证「ready 时一定通知一次」（workspaces 坑：items 早已 ready 且稳定
      // ⇒ subscribe 后永不通知 ⇒ 缓存停在 pending 时的空列表）。主动推一次兜底。
      snapshotCache = undefined
      listener()
      return () => { listeners.delete(listener); a?.(); b?.(); c?.(); d?.(); e?.() }
    },
    selectNav: (id) => {
      if (!SELECTABLE_NAV.has(id) || selectedNav === id) return
      selectedNav = id
      notify()
    },
    createSession: async (workspaceId?: string) => {
      if (typeof sessions?.create !== 'function') return '当前组合未提供新建会话能力'
      try {
        // S1b / S1c：指定工作区建会话 ⇒ 焦点落在该工作区；点「新会话」（无参）⇒ 焦点离开工作区。
        expandedWs = workspaceId
        const opts = workspaceId !== undefined ? { workspaceId } : {}
        // 在对象上调用（保 this）：解绑会丢 this（`sessions.create` / `navigation.openSession`）。
        const id = await sessions.create(opts)
        navigation?.clearSelection?.()
        if (typeof navigation?.openSession === 'function') {
          if (await waitForSessionRow(sessions, id)) navigation.openSession(id)
        }
        // 新建并打开会话 ⇒ 落回「任务 / 普通会话」语境。
        if (selectedNav !== 'task') { selectedNav = 'task'; notify() }
        sessions.refresh?.()
        return null
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    },
    selectSession: async (id) => {
      if (typeof navigation?.openSession !== 'function') return '当前组合未提供切换会话能力'
      try {
        // 必须在 navigation 对象上调用（保 this）——解绑调用实测报
        // `TypeError: Cannot set properties of undefined (setting 'userTouched')`。
        navigation.openSession(id)
        // 打开会话 ⇒ 落回「任务 / 普通会话」语境（导航高亮回「任务」、集成中心收起）。
        if (selectedNav !== 'task') { selectedNav = 'task'; notify() }
        return null
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    },
    expandedWorkspace: () => expandedWs,
    toggleWorkspace: (id) => {
      expandedWs = expandedWs === id ? undefined : id
      notify()
    },
    setFocusedWorkspaceId: (id) => {
      if (expandedWs === id) return
      expandedWs = id
      notify()
    },
    createWorkspace: async () => {
      if (typeof workspaces?.create !== 'function') return '当前组合未提供新建工作区能力'
      try {
        await workspaces.create()
        // 新建后自动展开第一个（设计稿规则 10）。
        const items = workspaces.list?.getSnapshot()?.items ?? []
        if (items.length > 0) {
          expandedWs = items[items.length - 1]?.workspaceId
        }
        notify()
        return null
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    },
    renameWorkspace: async (workspaceId, title) => {
      if (typeof workspaces?.rename !== 'function') return '当前组合未提供重命名工作区能力'
      try {
        await workspaces.rename(workspaceId, title)
        notify()
        return null
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    },
    removeWorkspace: async (workspaceId) => {
      if (typeof workspaces?.delete !== 'function') return '当前组合未提供移除工作区能力'
      try {
        await workspaces.delete(workspaceId)
        if (expandedWs === workspaceId) expandedWs = undefined
        notify()
        return null
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    },
    sortMode: (target) => sortModes[target],
    setSortMode: (mode, target) => {
      sortModes[target] = mode
      // 工作区列表的排序模式要落盘（重启后保持）；任务那份是纯观感、不落盘。
      if (target === 'workspaces') {
        orderBridge?.setWorkspaceListPrefs?.({ sortMode: mode }).catch(() => { /* 只是观感 */ })
      }
      notify()
    },
    getManualOrder: (workspaceId) => manualOrderCache.get(workspaceId) ?? [],
    saveManualOrder: (workspaceId, order) => {
      // 散会话的手动顺序不含置顶 id：置顶区恒由 `pinnedSessions` 排序，拖拽只重排非置顶区。
      const next = workspaceId === LOOSE_ORDER_KEY
        ? order.filter(id => !pinnedSessions.includes(id))
        : order
      manualOrderCache.set(workspaceId, next)
      orderBridge?.setWorkspaceManualOrder?.(workspaceId, next).catch(() => { /* 排序只是观感 */ })
      notify()
    },
    getWorkspaceListOrder: () => wsListManualOrder,
    saveWorkspaceListOrder: (order) => {
      wsListManualOrder = [...order]
      orderBridge?.setWorkspaceListPrefs?.({ manualOrder: wsListManualOrder }).catch(() => { /* 排序只是观感 */ })
      notify()
    },
    getPinnedWorkspaces: () => pinnedWorkspaces,
    togglePinnedWorkspace: (workspaceId) => {
      const idx = pinnedWorkspaces.indexOf(workspaceId)
      if (idx === -1) {
        // 新置顶**放到最前**（用户要求：最新置顶的在最上面）。
        pinnedWorkspaces = [workspaceId, ...pinnedWorkspaces]
      } else {
        pinnedWorkspaces = pinnedWorkspaces.filter(id => id !== workspaceId)
      }
      orderBridge?.setWorkspaceListPrefs?.({ pinned: pinnedWorkspaces }).catch(() => { /* 只是观感 */ })
      notify()
    },
    togglePinnedSession: (sessionId) => {
      const idx = pinnedSessions.indexOf(sessionId)
      if (idx === -1) {
        // 新置顶**放到最前**（用户要求：最新置顶的在最上面）。
        pinnedSessions = [sessionId, ...pinnedSessions]
      } else {
        pinnedSessions = pinnedSessions.filter(id => id !== sessionId)
      }
      orderBridge?.setWorkspaceListPrefs?.({ pinnedSessions }).catch(() => { /* 只是观感 */ })
      notify()
    },
    capabilities2: {
      renameSession: typeof sessionOps?.renameSession === 'function',
      archiveSession: typeof sessionOps?.archiveSession === 'function',
      forkSession: typeof sessionOps?.forkSession === 'function',
      distillSession: typeof sessionOps?.distillSession === 'function',
    },
    renameSession: async (id, title) => {
      if (sessionOps?.renameSession === undefined) return '当前组合未提供重命名会话能力'
      try {
        await sessionOps.renameSession(id, title)
        sessions?.refresh?.()
        notify()
        return null
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    },
    archiveSession: async (id) => {
      if (sessionOps?.archiveSession === undefined) return '当前组合未提供归档会话能力'
      try {
        await sessionOps.archiveSession(id)
        sessions?.refresh?.()
        notify()
        return null
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    },
    forkSession: async (id) => {
      if (sessionOps?.forkSession === undefined) return '当前组合未提供分叉会话能力'
      try {
        const childId = await sessionOps.forkSession(id)
        if (childId !== undefined && typeof navigation?.openSession === 'function') {
          navigation.openSession(childId)
        }
        sessions?.refresh?.()
        notify()
        return null
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    },
    distillSession: async (id) => {
      if (sessionOps?.distillSession === undefined) return '当前组合未提供经验提炼能力'
      try {
        await sessionOps.distillSession(id)
        sessions?.refresh?.()
        notify()
        return null
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    },
  }
  return face
}
