/**
 * 侧栏 264（`design.lib.pen` → `C 段 ⑥ region · 侧栏 264（合并）` X9DxN / ⑥b 工作区 15 态 SRapg→J5a3MM）。
 *
 * ## 设计稿 15 态（逐条实现）
 *
 * 1. 折叠（默认）：只显示名字，行尾 chevron-right，无路径无计数
 * 2. 展开（选中）：folder-open + chevron-down + 名字加粗，下方列集合会话
 * 3. 悬停折叠行：整行玻璃高亮，名字转 label-primary，行尾露 ⊕ ⋯，chevron 保留最右
 * 4. 悬停展开行：⊕ ⋯ 出现在 chevron 左侧，集合内容保持可读
 * 5. ⋯ 菜单：168×96，右对齐行尾，覆盖下方内容
 * 6. 重命名中：行切输入态（玻璃底+边框+光标），回车确认 / Esc 取消，chevron 保留
 * 7. 悬停标题：标题默认只有名字与计数，悬停右侧才露 ＋
 * 8. ＋ 菜单：210×40 一项「新建工作区」，右对齐 ＋
 * 9. 新建工作区（输入）：行内联出现在列表底部，默认名 + 光标，回车创建 / Esc 取消
 * 10. 新建完成（空集合）：创建后自动展开，新行高亮，集合内提示空态
 * 11. 空态（无工作区）：一句说明 + 选择工作目录按钮
 * 12. 移除反馈：⋯ → 从列表中移除；移除后会话回到散列表，底部 toast
 * 13. 会话很多：slot 固定 300 / 8 行视口 + 「更多」按钮
 * 14. 工作区很多（手风琴）：折叠态每行 30px；展开新的自动收起旧的
 * 15. 窗口很矮（≤560）：工作区降级为一行入口，点开在浮层里选
 *
 * @module @corum/corum-celer-ui/client/CelerSidebar
 */
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type {
  KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactElement, RefObject,
} from 'react'
import {
  Archive, Bell, Blocks, Briefcase, ChartColumn, Check, ChevronDown, ChevronRight, ChevronUp,
  CircleCheck, CirclePlus, Download, Ellipsis, Folder, FolderKanban, FolderOpen, FolderPlus,
  GitFork, GripVertical, History,
  Lock, MessageSquare, Package, PanelLeftClose, PanelLeftOpen, Pencil, Pin, Plus, RefreshCw, RotateCw,
  Search, Server, Settings, Sparkles, SquarePen, Star, Store, Trash2, User, WandSparkles,
} from 'lucide-react'
import { CelerMark } from './CelerMark.tsx'
import { UsageStatsModal } from './UsageStatsModal.tsx'
import { computeDropOrder, keyboardMoveOrder, LOOSE_ORDER_KEY, WORKSPACES_LIST_KEY } from './sidebar-sessions.ts'
import type { SortMode, SortTarget } from './sidebar-sessions.ts'
import css from './CelerSidebar.module.css'

/** 集成中心的四个子项。 */
export interface NavSubItem {
  readonly id: string
  readonly label: string
  readonly active?: boolean
}

/** 主导航项。 */
export interface NavItem {
  readonly id: string
  readonly label: string
  readonly icon: 'message-square' | 'folder-kanban' | 'store' | 'blocks'
  readonly active?: boolean
  readonly locked?: boolean
  readonly expandable?: boolean
  readonly children?: readonly NavSubItem[]
}

/** 会话行。 */
export interface SessionRow {
  readonly id: string
  readonly title: string
  readonly time: string
  /** 状态点颜色（设计稿四色）。 */
  readonly dot: 'success' | 'brand' | 'warn' | 'idle'
  readonly active?: boolean | undefined
  /** 是否置顶（仅任务列表的散会话会带；工作区内会话不带）。 */
  readonly pinned?: boolean | undefined
}

/** 工作区集合。 */
export interface WorkspaceGroup {
  readonly id: string
  readonly name: string
  /** 工作区目录路径（⋯ 菜单「打开文件夹」用，不常驻显示）。 */
  readonly path?: string | undefined
  /** 是否置顶（最新置顶的排在最前）。 */
  readonly pinned?: boolean | undefined
  readonly sessions: readonly SessionRow[]
  readonly expanded?: boolean | undefined
}

/** 侧栏的全部数据。 */
export interface SidebarData {
  readonly brand: { readonly wordmark: string; readonly version: string }
  readonly nav: readonly NavItem[]
  readonly newSessionLabel: string
  /** 散会话区：平铺的未归入任何工作区的会话（按 updatedAt 倒序，无二级分组）。 */
  readonly looseSessions: readonly SessionRow[]
  /** 「任务」分组自己的排序模式（与工作区各自独立，设计稿 eNE2a 只画了工作区的）。 */
  readonly looseSortMode: SortMode
  readonly workspaces: {
    readonly label: string
    readonly count: number
    readonly groups: readonly WorkspaceGroup[]
    readonly sortMode: SortMode
    readonly hasWorkspaces: boolean
  }
  readonly foot: {
    readonly name: string
    readonly sub: string
    readonly edition: string
    readonly unread: number
  }
}

/**
 * 设计稿 ⑥ 的示例数据（静态态用，真数据由 sidebarSessions face 提供）。
 *
 * 导航选中态（2026-12-26 Q4 拍板：集成中心子项改路由/页面态驱动展开）：
 * 默认落在「任务 / 普通会话」语境 —— 只有「任务」active，集成中心**收起**（无子项），
 * 不再写死「插件」常亮（旧静态样本 `X9DxN` 的「任务 + 插件」双高亮是示例，不是默认态）。
 */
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
        { id: 'plugins', label: '插件' },
        { id: 'skills', label: '技能' },
        { id: 'mcp', label: 'MCP 服务器' },
        { id: 'extensions', label: '扩展包' },
      ],
    },
  ],
  newSessionLabel: '新会话',
  looseSessions: [
    { id: 's1', title: '侧栏工作区改造', time: '刚刚', dot: 'success', active: true },
    { id: 's2', title: 'IDE 壳 GridView', time: '12m', dot: 'brand' },
  ],
  looseSortMode: 'recency',
  workspaces: {
    label: '工作区', count: 1, sortMode: 'recency', hasWorkspaces: true,
    groups: [
      {
        id: 'ws1', name: '矩道布局设计', expanded: true, path: '/Users/demo/rect-design',
        sessions: [
          { id: 'w1', title: '契约层重构', time: '5m', dot: 'success', active: true },
          { id: 'w2', title: '图标与侧栏对齐', time: '42m', dot: 'idle' },
        ],
      },
    ],
  },
  foot: { name: '本机使用', sub: '未登录', edition: '社区版', unread: 0 },
}

/** 主导航图标映射。 */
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

/**
 * 「集成中心」4 个子项的图标映射（设计稿 `X9DxN q5c7qY` 四位各不相同，13px）。
 *
 * 插件 = `blocks` · 技能 = `wand-sparkles` · MCP 服务器 = `server` · 扩展包 = `package`。
 * 选中态 icon 色 `$brand-text`，未选中 `$label-secondary`（同节点 `Mb06L` / `Wnxzu`）。
 */
function NavSubIcon({ id, active }: { id: string; active: boolean }): ReactElement {
  const color = active ? 'var(--celer-brand-text)' : 'var(--celer-label-secondary)'
  const props = { size: 13, strokeWidth: 2, color }
  switch (id) {
    case 'plugins': return <Blocks {...props} />
    case 'skills': return <WandSparkles {...props} />
    case 'mcp': return <Server {...props} />
    case 'extensions': return <Package {...props} />
    default: return <Blocks {...props} />
  }
}

/** 状态点（设计稿 sr 行的 dot）。 */
function Dot({ kind, compact }: { kind: SessionRow['dot']; compact?: boolean | undefined }): ReactElement {
  const map: Record<SessionRow['dot'], string> = {
    success: 'var(--celer-state-success)',
    brand: 'var(--celer-brand-primary)',
    warn: 'var(--celer-state-warn)',
    idle: 'var(--celer-label-tertiary)',
  }
  return <span className={css.dot} data-compact={compact === true ? 'true' : undefined} style={{ background: map[kind] }} />
}

/* ── 手动排序拖拽（设计稿 eNE2a / qMkj2）──────────────────────────────── */

/** drag-ghost 尺寸：224×30（设计稿 qSYuC；比行宽 248 窄 24）。 */
const GHOST_W = 224
const GHOST_H = 30
/** 自动滚动触发带：列表上下边缘 24px 内（设计稿「落点与自动滚动」）。 */
const AUTOSCROLL_EDGE = 24
/** 自动滚动最大速度（px / 秒）。 */
const AUTOSCROLL_MAX_SPEED = 480
/** 保存回执停留时长：0.8s（设计稿 note「高亮 0.8s」）。 */
const SAVED_TIP_MS = 800

/** 拖拽态（`rowId` 非空即拖拽中）。 */
interface DragState {
  readonly workspaceId: string
  readonly rowId: string
  readonly pointerX: number
  readonly pointerY: number
  /** 拖拽开始时侧栏根的视口矩形（ghost 用 absolute 定位在 .sidebar 坐标系里）。 */
  readonly originX: number
  readonly originY: number
  /** 落点索引（相对「去掉被拖行后」的列表）；null = 未知（不画落点线）。 */
  readonly dropIndex: number | null
  /** 落点线在列表内容坐标系里的 top（含 scrollTop）；null = 不画。 */
  readonly dropTop: number | null
}

/** 落点线几何（一次 DOM 测量得出）。 */
interface DropGeometry {
  readonly index: number
  readonly top: number
}

/**
 * 计算**工作区列表**的落点几何（工作区行拖拽）。
 *
 * 与 {@link computeDropGeometry} 同一套口径，只是量的是 `[data-workspace-id]`。
 * 落点线绝对定位在 `.workspaceList`（滚动容器）内 ⇒ top 用「行顶 − 容器顶 +
 * 容器 scrollTop」换算到内容坐标（abs-child 相对 padding box 原点，原点随滚动移动）。
 * @param rows - 工作区行 id 序列（按显示顺序）。
 * @param dragId - 被拖工作区 id。
 * @param clientY - 光标 y（视口坐标）。
 * @param container - `.workspaceList` 元素（滚动容器）。
 * @returns 落点几何；列表为空返回 null。
 */
function computeWorkspaceDropGeometry(
  rows: readonly string[],
  dragId: string,
  clientY: number,
  container: HTMLElement | null,
): DropGeometry | null {
  if (container === null) return null
  const contRect = container.getBoundingClientRect()
  const rects: { rect: DOMRect; top: number }[] = []
  for (const id of rows) {
    if (id === dragId) continue
    const el = document.querySelector(`[data-workspace-id="${id}"]`)
    if (el === null) continue
    const r = el.getBoundingClientRect()
    rects.push({ rect: r, top: r.top - contRect.top + container.scrollTop })
  }
  if (rects.length === 0) return null
  for (let i = 0; i < rects.length; i++) {
    const { rect, top } = rects[i]!
    if (clientY <= rect.top + rect.height / 2) return { index: i, top }
  }
  const last = rects[rects.length - 1]!
  return { index: rects.length, top: last.top + last.rect.height }
}

/** 拖拽 hook 的入参（由 CelerSidebar 传下来）。 */
interface RowDragOptions {
  /** 该行所属工作区是否处于手动排序模式。 */
  manual: boolean
  /** 该行的工作区 id。 */
  workspaceId: string
  drag: DragState | null
  onDragStart: (wsId: string, rowId: string, pointerX: number, pointerY: number) => void
  onDragMove: (pointerX: number, pointerY: number) => void
  onDragEnd: (cancelled: boolean) => void
  /** 键盘 ⌥↑ / ⌥↓ 移动一位。 */
  onKeyMove: (wsId: string, rowId: string, direction: -1 | 1) => void
}

/**
 * 计算落点几何：按光标所在行的上 / 下半区决定插入到前 / 后（设计稿「落点与自动滚动」）。
 *
 * 落点索引相对「去掉被拖行后」的列表（{@link computeDropOrder} 的口径）：
 * 光标在行 i 上半区 ⇒ 插到行 i 之前（索引 i）；下半区 ⇒ 插到行 i 之后。
 * `top` 相对行的父容器（`.workspaceKids`，已设 position:relative）—— 落点线绝对定位在
 * 那里，随列表内容一起滚动，无需加 scrollTop。
 * @param rows - 本工作区的成员行（含被拖行）。
 * @param dragId - 被拖行的 id。
 * @param clientY - 光标 y（视口坐标）。
 * @returns 落点几何；列表为空返回 null。
 */
function computeDropGeometry(
  rows: readonly SessionRow[],
  dragId: string,
  clientY: number,
): DropGeometry | null {
  const rects: { rect: DOMRect; boxTop: number }[] = []
  for (const row of rows) {
    if (row.id === dragId) continue
    const el = document.querySelector(`[data-session-id="${row.id}"]`)
    if (el === null) continue
    const parent = el.parentElement
    // 落点线的父容器：行的直接父元素（.workspaceKids，position:relative）。
    const boxTop = parent === null ? 0 : parent.getBoundingClientRect().top
    rects.push({ rect: el.getBoundingClientRect(), boxTop })
  }
  if (rects.length === 0) return null
  for (let i = 0; i < rects.length; i++) {
    const { rect, boxTop } = rects[i]!
    if (clientY <= rect.top + rect.height / 2) {
      return { index: i, top: rect.top - boxTop }
    }
  }
  const last = rects[rects.length - 1]!
  return { index: rects.length, top: last.rect.bottom - last.boxTop }
}

/**
 * 拖拽 + 落点线 + 自动滚动 + 保存回执的整套状态（设计稿 eNE2a / qMkj2）。
 *
 * 不走 HTML5 DnD（设计稿要「浮起行跟随光标 + 2px 落点线」——系统拖拽影像做不到），
 * 全程 pointer 事件 + `setPointerCapture`。
 */
function useManualSortDrag({
  data, actions, rootRef,
}: {
  data: SidebarData
  actions?: SidebarActions | undefined
  /** 侧栏根元素（ghost 绝对定位的坐标系）。 */
  rootRef: RefObject<HTMLDivElement | null>
}): {
  drag: DragState | null
  dropLine: { top: number; wsId: string } | null
  dragRow: SessionRow | null
  savedTip: boolean
  listRef: (el: HTMLDivElement | null) => void
  /** 散会话滚动容器（`.sessionSlotViewport`）的 ref 回调。 */
  slotListRef: (el: HTMLDivElement | null) => void
  dragOptionsFor: (ws: WorkspaceGroup) => RowDragOptions
  /** 散会话（「任务」分组）的拖拽面：`workspaceId` 固定为 {@link LOOSE_ORDER_KEY}。 */
  looseDragOptions: RowDragOptions
  /** 工作区行的拖拽面（手动排序时工作区行可拖拽重排）。 */
  workspaceDragOptions: RowDragOptions
} {
  const [drag, setDrag] = useState<DragState | null>(null)
  const [savedTip, setSavedTip] = useState(false)
  const tipTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scrollElRef = useRef<HTMLDivElement | null>(null)
  /** 散会话（「任务」分组）的滚动容器 `.sessionSlotViewport`（自动滚动的另一个目标）。 */
  const slotElRef = useRef<HTMLDivElement | null>(null)
  const autoScrollRef = useRef<number | null>(null)
  const dragRef = useRef<DragState | null>(null)
  dragRef.current = drag
  /** 拖拽是否处于活动态（`drag !== null` 的布尔，用作 effect 依赖）。 */
  const dragging = drag !== null
  /** 按列表 id 取成员行的 latest-context 缓存（rAF 回调里要读最新数据）。 */
  const rowsRef = useRef<(id: string) => readonly SessionRow[]>(() => [])
  rowsRef.current = (id: string): readonly SessionRow[] => {
    if (id === LOOSE_ORDER_KEY) return data.looseSessions
    return data.workspaces.groups.find(g => g.id === id)?.sessions ?? []
  }
  /** 工作区列表的显示顺序（拖拽排序用；`rowsRef` 只覆盖会话行）。 */
  const wsIdsRef = useRef<readonly string[]>([])
  wsIdsRef.current = data.workspaces.groups.map(g => g.id)

  /**
   * 用光标 y 重算落点几何（行矩形直接量 DOM；线 top 相对滚屏元素内容）。
   * @param wsId - 列表 id（工作区 id / 散会话的 `LOOSE_ORDER_KEY` / `WORKSPACES_LIST_KEY`）。
   * @param rowId - 被拖行 id。
   * @param pointerY - 光标 y（视口坐标）。
   * @returns 落点几何；列表为空返回 null。
   */
  const geometryFor = (wsId: string, rowId: string, pointerY: number): DropGeometry | null => {
    if (wsId === WORKSPACES_LIST_KEY) {
      return computeWorkspaceDropGeometry(wsIdsRef.current, rowId, pointerY, scrollElRef.current)
    }
    return computeDropGeometry(rowsRef.current(wsId), rowId, pointerY)
  }

  // 自动滚动：拖到列表上下边缘 24px 内滚动，**速度随靠近加深**（线性：距边缘 24px → 0px，贴边 / 越界 → max）。
  useEffect(() => {
    if (!dragging) return undefined
    const tick = (): void => {
      autoScrollRef.current = null
      const current = dragRef.current
      if (current === null) return
      // 按被拖列表选滚动容器：散会话（「任务」分组）滚 .sessionSlotViewport，
      // 工作区会话滚 .workspaceList。以前恒定用 .workspaceList ⇒ 拖散会话时读的是
      // 工作区列表的矩形，命中边缘就误触滚动并覆盖 dropIndex。
      const el = current.workspaceId === LOOSE_ORDER_KEY ? slotElRef.current : scrollElRef.current
      if (el === null) return
      const rect = el.getBoundingClientRect()
      const distTop = current.pointerY - rect.top
      const distBottom = rect.bottom - current.pointerY
      let delta = 0
      if (distTop < AUTOSCROLL_EDGE && distTop > -AUTOSCROLL_EDGE) {
        delta = -AUTOSCROLL_MAX_SPEED * (1 - Math.max(0, distTop) / AUTOSCROLL_EDGE)
      } else if (distBottom < AUTOSCROLL_EDGE && distBottom > -AUTOSCROLL_EDGE) {
        delta = AUTOSCROLL_MAX_SPEED * (1 - Math.max(0, distBottom) / AUTOSCROLL_EDGE)
      }
      if (delta !== 0) {
        const max = el.scrollHeight - el.clientHeight
        const next = Math.max(0, Math.min(max, el.scrollTop + delta / 60))
        if (next !== el.scrollTop) {
          el.scrollTop = next
          // 滚动后行位移变了：用当前指针 y 重算落点。
          const geo = geometryFor(current.workspaceId, current.rowId, current.pointerY)
          setDrag(prev => (prev === null ? prev : {
            ...prev,
            dropIndex: geo?.index ?? null,
            dropTop: geo?.top ?? null,
          }))
        }
      }
      if (dragRef.current !== null) autoScrollRef.current = requestAnimationFrame(tick)
    }
    autoScrollRef.current = requestAnimationFrame(tick)
    return () => {
      if (autoScrollRef.current !== null) cancelAnimationFrame(autoScrollRef.current)
      autoScrollRef.current = null
    }
  }, [dragging])

  // Esc 取消拖拽：清 drag 状态、不保存、不弹回执。
  useEffect(() => {
    if (!dragging) return undefined
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      dragRef.current = null
      setDrag(null)
    }
    // pointerup 兜底（window 级，capture 阶段）：若 setPointerCapture 失败（无活动
    // 指针 / 合成事件 / 某些环境），pointerup 不会派发到 grip 上 ⇒ 拖拽永远停在
    // 「dragging」态、ghost 不消失（实测：CDP drag 后 dragging=1 卡住）。
    // capture 成功后 pointerup 会先到 grip（onPointerUp → dragRef 清空），
    // 本兜底再进来时 dragRef 已是 null ⇒ 幂等，不会重复提交。
    const onUp = (e: PointerEvent): void => {
      if (dragRef.current === null) return
      onDragEnd(false, e.clientX, e.clientY)
    }
    const onMove = (e: PointerEvent): void => {
      if (dragRef.current === null) return
      onDragMove(e.clientX, e.clientY)
    }
    const onCancel = (): void => {
      if (dragRef.current === null) return
      onDragEnd(true)
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- onDragEnd 每次渲染重建，仅依赖 dragging
  }, [dragging])

  useEffect(() => () => {
    if (tipTimer.current !== null) clearTimeout(tipTimer.current)
  }, [])

  const showSavedTip = (): void => {
    setSavedTip(true)
    if (tipTimer.current !== null) clearTimeout(tipTimer.current)
    tipTimer.current = setTimeout(() => { setSavedTip(false) }, SAVED_TIP_MS)
  }

  const commit = (wsId: string, nextOrder: readonly string[]): void => {
    if (wsId === WORKSPACES_LIST_KEY) {
      actions?.onSaveWorkspaceListOrder?.([...nextOrder])
    } else {
      actions?.onSaveManualOrder?.(wsId, [...nextOrder])
    }
    showSavedTip()
  }

  /** 当前被拖列表的完整 id 序（会话行取自 rowsRef；工作区列表取自 wsIdsRef）。 */
  const orderOf = (listId: string): readonly string[] => {
    if (listId === WORKSPACES_LIST_KEY) return wsIdsRef.current
    const rows = rowsRef.current(listId)
    return rows.map(r => r.id)
  }

  const onDragStart = (workspaceId: string, rowId: string, pointerX: number, pointerY: number): void => {
    const geo = geometryFor(workspaceId, rowId, pointerY)
    const rootRect = rootRef.current?.getBoundingClientRect()
    setDrag({
      workspaceId,
      rowId,
      pointerX,
      pointerY,
      originX: rootRect?.left ?? 0,
      originY: rootRect?.top ?? 0,
      dropIndex: geo?.index ?? null,
      dropTop: geo?.top ?? null,
    })
  }

  const onDragMove = (pointerX: number, pointerY: number): void => {
    const current = dragRef.current
    if (current === null) return
    const geo = geometryFor(current.workspaceId, current.rowId, pointerY)
    setDrag(prev => (prev === null ? prev : {
      ...prev,
      pointerX,
      pointerY,
      dropIndex: geo?.index ?? null,
      dropTop: geo?.top ?? null,
    }))
  }

  const onDragEnd = (cancelled: boolean, pointerX?: number, pointerY?: number): void => {
    const current = dragRef.current
    if (current === null) return
    // 先清 ref 再 setState：Esc 已取消时 ref 是 null ⇒ 这里不会重复提交。
    dragRef.current = null
    setDrag(null)
    if (cancelled) return
    const currentOrder = orderOf(current.workspaceId)
    if (currentOrder.length === 0) return
    // ⌥ 的落点在松手那一刻重算一次（drag 态里的 dropIndex 可能是上一帧的）。
    // 落点必须用**松手那一刻**的光标 y：pointer capture 失败时 grip 上的 onPointerMove
    // 收不到后续移动（实测 CDP 下 pointermove 目标变 DIV）⇒ dragRef 里的 pointerY 是
    // 陈旧的，落点会算回原位导致「拖不动」。用事件里带的坐标兜底。
    const endY = pointerY ?? current.pointerY
    const geo = geometryFor(current.workspaceId, current.rowId, endY)
    const drop = geo?.index ?? current.dropIndex
    if (drop === null) return
    // 拖回原位 ⇒ 不保存、不弹回执（设计稿 note）：新顺序与现顺序一致即返回。
    const orderAfter = computeDropOrder(currentOrder, current.rowId, drop)
    if (orderAfter.join('\u0000') === currentOrder.join('\u0000')) return
    commit(current.workspaceId, orderAfter)
  }

  const onKeyMove = (wsId: string, rowId: string, direction: -1 | 1): void => {
    const currentOrder = orderOf(wsId)
    if (currentOrder.length === 0) return
    const next = keyboardMoveOrder(currentOrder, rowId, direction)
    // 已是顶 / 底：纯函数返回原数组引用 ⇒ 不白存一次。
    if (next === currentOrder) return
    commit(wsId, next)
  }

  const dragRow = ((): SessionRow | null => {
    if (drag === null) return null
    if (drag.workspaceId === WORKSPACES_LIST_KEY) {
      // 工作区行被拖：ghost 复用上一行的数据形状（标题=工作区名）。
      const ws = data.workspaces.groups.find(g => g.id === drag.rowId)
      if (ws === undefined) return null
      return { id: ws.id, title: ws.name, time: '', dot: 'idle' }
    }
    return rowsRef.current(drag.workspaceId).find(s => s.id === drag.rowId) ?? null
  })()

  const dropLine = ((): { top: number; wsId: string } | null => {
    if (drag === null || drag.dropTop === null) return null
    return { top: drag.dropTop, wsId: drag.workspaceId }
  })()

  return {
    drag,
    dropLine,
    dragRow,
    savedTip,
    listRef: (el) => { scrollElRef.current = el },
    slotListRef: (el) => { slotElRef.current = el },
    dragOptionsFor: (ws) => ({
      // 2026-12-24 用户澄清：工作区排序 = 工作区**列表**排序，工作区内的会话不再有
      // 手动排序（固定按最近更新倒序）⇒ manual 恒 false（不渲染手柄）。
      manual: false,
      workspaceId: ws.id,
      drag,
      onDragStart,
      onDragMove,
      onDragEnd,
      onKeyMove,
    }),
    looseDragOptions: {
      manual: data.looseSortMode === 'manual',
      workspaceId: LOOSE_ORDER_KEY,
      drag,
      onDragStart,
      onDragMove,
      onDragEnd,
      onKeyMove,
    },
    /** 工作区行的拖拽面（手动排序时工作区行可拖拽重排）。 */
    workspaceDragOptions: {
      manual: data.workspaces.sortMode === 'manual',
      workspaceId: WORKSPACES_LIST_KEY,
      drag,
      onDragStart,
      onDragMove,
      onDragEnd,
      onKeyMove,
    },
  }
}

/** 落点线（设计稿：高 2px，fill `$brand-accent`，铺满列表宽，absolute 跟随列表内容）。 */
function DropLine({ top }: { top: number }): ReactElement {
  return <div className={css.dropLine} data-drop-line="true" style={{ top }} aria-hidden="true" />
}

/** 浮起行 drag-ghost（设计稿 224×30，$glass-4 底，pad [0,8,0,24]，gap 8，跟随光标）。 */
function DragGhost({ row, x, y }: { row: SessionRow; x: number; y: number }): ReactElement {
  return (
    <div
      className={css.dragGhost}
      data-drag-ghost="true"
      style={{ left: x - GHOST_W / 2, top: y - GHOST_H / 2 }}
      aria-hidden="true"
    >
      <Dot kind={row.dot} compact />
      <span className={css.ghostTitle}>{row.title}</span>
      <span className={css.ghostTime}>{row.time}</span>
      <GripVertical size={12} strokeWidth={2} color="var(--celer-label-secondary)" />
    </div>
  )
}

/** 已保存回执（设计稿 jLqLq：90×22，$glass-3 底，pad [0,10]，fs 10 $label-secondary）。 */
function SavedTip(): ReactElement {
  return (
    <div className={css.savedTip} data-saved-tip="true" role="status">
      <span className={css.savedTipText}>已保存手动顺序</span>
    </div>
  )
}

/** 一条会话行（设计稿 sr：散会话 248×30 / 集合内 248×26）。 */
function SessionRowView({ row, compact, onSelect, drag: dragOptions, onContextMenu, renaming, onSubmitRename, onCancelRename }: {
  row: SessionRow
  compact?: boolean
  onSelect?: ((id: string) => void) | undefined
  /** 手动排序拖拽面（仅工作区内会话传入；散会话不传 ⇒ 无手柄、无拖拽）。 */
  drag?: RowDragOptions | undefined
  /** 右键 → 打开会话菜单（坐标由调用方按鼠标点记）。 */
  onContextMenu?: ((id: string, x: number, y: number) => void) | undefined
  /** 行内重命名态。 */
  renaming?: boolean | undefined
  onSubmitRename?: ((title: string) => void) | undefined
  onCancelRename?: (() => void) | undefined
}): ReactElement {
  const interactive = onSelect !== undefined
  const manual = dragOptions?.manual === true
  const empty = dragOptions?.drag ?? null
  const dragging = empty !== null && empty.rowId === row.id

  const handlePointerDown = (e: ReactPointerEvent<HTMLSpanElement>): void => {
    if (dragOptions === undefined || !manual) return
    if (e.button !== 0) return
    // 阻止行本身的选择行为，并捕获指针（拖出元素后仍能收到事件）。
    e.preventDefault()
    // 非真实活动指针（合成事件 / CDP 派发）下 setPointerCapture 会抛 NotFoundError，
    // 不包 try/catch 会中断拖拽启动（与会话行同款，2026-12-24 修）。
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* 无活动指针 */ }
    dragOptions.onDragStart(dragOptions.workspaceId, row.id, e.clientX, e.clientY)
  }

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      if (dragOptions === undefined || !manual) return
      e.preventDefault()
      dragOptions.onKeyMove(dragOptions.workspaceId, row.id, e.key === 'ArrowUp' ? -1 : 1)
      return
    }
    if (interactive && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault()
      onSelect?.(row.id)
    }
  }

  return (
    <div
      className={css.sessionRow}
      data-session-id={row.id}
      data-active={row.active === true ? 'true' : 'false'}
      data-compact={compact === true ? 'true' : 'false'}
      data-manual={manual ? 'true' : 'false'}
      data-dragging={dragging ? 'true' : undefined}
      {...(interactive
        ? {
            role: 'button',
            tabIndex: 0,
            onClick: () => { if (!dragging) onSelect?.(row.id) },
            onKeyDown: handleKeyDown,
          }
        : {})}
      onContextMenu={onContextMenu === undefined ? undefined : (e) => {
        e.preventDefault()
        e.stopPropagation()
        // 菜单锚定在**被右键行的顶部**（用户 2026-12-24：菜单顶 = 行顶，而非鼠标点）。
        // 鼠标点在行下半区时 / 鼠标 y 在行底附近，菜单会看起来「跟着下一行走」，
        // 用户会误以为菜单属于下一行。取行矩形 top 最稳。
        const rect = e.currentTarget.getBoundingClientRect()
        onContextMenu(row.id, e.clientX, rect.top)
      }}
    >
      {compact === true && <span className={css.rail} />}
      <Dot kind={row.dot} compact={compact} />
      {renaming === true
        ? (
          <input
            className={css.sessionRenameInput}
            autoFocus
            defaultValue={row.title}
            data-session-rename-input="true"
            onClick={e => { e.stopPropagation() }}
            onContextMenu={e => { e.stopPropagation() }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); onSubmitRename?.(e.currentTarget.value) }
              else if (e.key === 'Escape') { e.preventDefault(); onCancelRename?.() }
            }}
            onBlur={e => { onSubmitRename?.(e.currentTarget.value) }}
          />
        )
        : <span className={css.sessionTitle}>{row.title}</span>}
      {/* 置顶标记（仅散会话带 `pinned`；放在时间左侧，与时间同级的 flex:none 小标） */}
      {row.pinned === true && (
        <span className={css.wsPinMark} data-session-pinned="true" aria-label="已置顶">
          <Pin size={11} strokeWidth={2} color="var(--celer-brand-accent)" />
        </span>
      )}
      <span className={css.sessionTime}>{row.time}</span>
      {/* 拖拽手柄（仅手动排序模式 + 仅工作区内会话；recency 不渲染） */}
      {manual && (
        <span
          className={css.grip}
          data-grip="true"
          aria-label="拖拽排序"
          onClick={e => { e.stopPropagation() }}
          onPointerDown={handlePointerDown}
          onPointerMove={e => { dragOptions?.onDragMove(e.clientX, e.clientY) }}
          onPointerUp={e => {
            // ⚠️ 顺序要紧：先提交「非取消」的 onDragEnd，再 releasePointerCapture。
            // releasePointerCapture 会**同步**派发 lostpointercapture；若丢失捕获被当成取消，
            // 它先到 ⇒ `onDragEnd(true)` 清空 dragRef，随后真正的 onDragEnd(false) 被幂等门
            // 挡掉 ⇒ 永不落盘、ghost 消失（真鼠标报障「拖不动」的根因）。
            dragOptions?.onDragEnd(false)
            if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
          }}
          onPointerCancel={e => {
            // 真取消（系统打断 / 手势被接管）：先取消再释放捕获，理由同上。
            dragOptions?.onDragEnd(true)
            if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
          }}
        >
          <GripVertical size={12} strokeWidth={2} color="currentColor" />
        </span>
      )}
    </div>
  )
}

/** ⋯ 菜单的三项文案（设计稿逐字照抄）。 */
const WS_MENU_ITEMS = ['打开文件夹', '重命名', '从列表中移除'] as const

/** 远端会话菜单能力全缺席时用的占位（置顶项不受它门禁）。 */
const NO_SESSION_MENU_CAPS = { rename: false, archive: false, fork: false, distill: false } as const

/**
 * 会话行右键菜单（2026-12-23 用户要求；设计稿 `design.lib.pen` 侧栏区域**没有**
 * 这个菜单的设计 —— 已按设计稿同一套菜单语言补规格，见
 * `docs/DESIGN-REQUEST-session-context-menu.md`）。
 *
 * 尺寸/配色沿用工作区 ⋯ 菜单 `tOVXu`（168 宽 / pad 7 / gap 2 / 每项 26 高 pad [0,7]
 * gap 8 / fs 12 / 图标 13 `$label-secondary` / 浮层 `$overlay-bg` + 1px `$glass-border`
 * + 阴影 0 8 24 `#08080FCC`）—— 同一套菜单，不另创风格。
 *
 * 能力缺席的项**不渲染**（`capabilities` 为 false）—— 不留「点了没反应」的死按钮；
 * 置顶项例外（2026-12-24 用户要求）：散会话恒渲染，不受其它能力门禁。
 */
function SessionMenu({ x, y, canPin, pinned, capabilities, onAction, onTogglePin, sessionId, onClose }: {
  x: number
  y: number
  /** 是否可置顶（只有任务列表的散会话可置顶；工作区内会话传 false）。 */
  canPin: boolean
  /** 该会话当前是否已置顶（决定文案「取消置顶 / 置顶」）。 */
  pinned: boolean
  capabilities: { readonly rename: boolean; readonly archive: boolean; readonly fork: boolean; readonly distill: boolean }
  onAction: (action: 'rename' | 'archive' | 'fork' | 'distill') => void
  onTogglePin: (sessionId: string) => void
  /** 被右键的会话 id（置顶项用）。 */
  sessionId: string
  onClose: () => void
}): ReactElement {
  const ref = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClose() }
    const onDown = (e: PointerEvent): void => {
      if (ref.current?.contains(e.target as Node) !== true) onClose()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onDown, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onDown, true)
    }
  }, [onClose])
  const entries: readonly { key: 'rename' | 'archive' | 'fork' | 'distill'; label: string; icon: ReactElement }[] = [
    { key: 'rename', label: '重命名', icon: <Pencil size={13} strokeWidth={2} color="var(--celer-label-secondary)" /> },
    { key: 'archive', label: '归档', icon: <Archive size={13} strokeWidth={2} color="var(--celer-label-secondary)" /> },
    { key: 'fork', label: '分叉会话', icon: <GitFork size={13} strokeWidth={2} color="var(--celer-label-secondary)" /> },
    { key: 'distill', label: '提炼经验', icon: <Sparkles size={13} strokeWidth={2} color="var(--celer-label-secondary)" /> },
  ]
  const visible = entries.filter(e => capabilities[e.key])
  // 置顶项不受 capabilities 门禁（散会话恒可置顶）；其余全缺席且不可置顶才不渲染菜单。
  if (!canPin && visible.length === 0) return <></>
  // ⚠️ 用 portal 挂到 body：`.sidebar` 有 `backdrop-filter` ⇒ 它成为 position:fixed 的
  // **包含块**，fixed 的 top 会相对侧栏（y=40 起）而不是视口 ⇒ 实测 style.top=385px 的
  // 菜单画在 425px（差 40 = 标题栏高度）。portal 到 body 后 top 就是视口坐标。
  return createPortal(
    <div
      className={css.sessionMenu}
      ref={ref}
      role="menu"
      data-session-menu="true"
      style={{ left: x, top: y }}
    >
      {/* 置顶 / 取消置顶（第一项；散会话恒渲染，不受其它能力门禁） */}
      {canPin && (
        <button
          type="button"
          role="menuitem"
          className={css.sessionMenuItem}
          data-session-menu-item="pin"
          onClick={() => { onTogglePin(sessionId); onClose() }}
        >
          <Pin size={13} strokeWidth={2} color={pinned ? 'var(--celer-brand-accent)' : 'var(--celer-label-secondary)'} />
          <span className={css.sessionMenuItemText}>{pinned ? '取消置顶' : '置顶'}</span>
        </button>
      )}
      {visible.map(entry => (
        <button
          key={entry.key}
          type="button"
          role="menuitem"
          className={css.sessionMenuItem}
          data-session-menu-item={entry.key}
          onClick={() => { onAction(entry.key); onClose() }}
        >
          {entry.icon}
          <span className={css.sessionMenuItemText}>{entry.label}</span>
        </button>
      ))}
    </div>,
    document.body,
  )
}

/**
 * 会话 slot 的可见行数（设计稿：24 分组头 + 8×30 行 + 7×1 gap = 272 视口高）。
 *
 * 默认态只露 8 行 + 底部「更多 N 条」；点「更多」后展开（按钮收起 + 视口可滚）。
 */
const VISIBLE_ROWS = 8

/**
 * 工作区行的 ⋯ 菜单（设计稿 tOVXu：168×96，三项 154×26）。
 *
 * 2026-12-24 增补：加「置顶 / 取消置顶」一项（用户要求，可置顶多个、最新置顶在最前）。
 * 置顶项放最前（最重要的显性动作），其余三项保持设计稿原序。
 */
function WorkspaceMenu({ workspaceId, pinned, onAction, onTogglePin, onClose }: {
  workspaceId: string
  pinned: boolean
  onAction: (action: 'open-folder' | 'rename' | 'remove', workspaceId: string) => void
  onTogglePin: (workspaceId: string) => void
  onClose: () => void
}): ReactElement {
  const ref = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClose() }
    const onDown = (e: PointerEvent): void => {
      if (ref.current?.contains(e.target as Node) !== true) onClose()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onDown, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onDown, true)
    }
  }, [onClose])
  const icons = [
    <Folder key="open" size={13} strokeWidth={2} color="var(--celer-label-secondary)" />,
    <Pencil key="rename" size={13} strokeWidth={2} color="var(--celer-label-secondary)" />,
    <Trash2 key="remove" size={13} strokeWidth={2} color="var(--celer-label-secondary)" />,
  ]
  return (
    <div className={css.wsMenu} ref={ref} role="menu">
      {/* 置顶 / 取消置顶（可置顶多个；最新置顶的排最上） */}
      <button
        type="button"
        role="menuitem"
        className={css.wsMenuItem}
        data-workspace-menu-item="pin"
        onClick={() => { onTogglePin(workspaceId) }}
      >
        <Pin size={13} strokeWidth={2} color={pinned ? 'var(--celer-brand-accent)' : 'var(--celer-label-secondary)'} />
        <span className={css.wsMenuItemText} style={pinned ? { color: 'var(--celer-label-primary)' } : undefined}>
          {pinned ? '取消置顶' : '置顶'}
        </span>
      </button>
      {WS_MENU_ITEMS.map((label, i) => {
        const action = i === 0 ? 'open-folder' : i === 1 ? 'rename' : 'remove'
        return (
          <button
            key={label}
            type="button"
            role="menuitem"
            className={css.wsMenuItem}
            data-workspace-menu-item={action}
            data-danger={action === 'remove' ? 'true' : undefined}
            onClick={() => { onAction(action, workspaceId); onClose() }}
          >
            {icons[i]}
            <span className={css.wsMenuItemText}>{label}</span>
          </button>
        )
      })}
    </div>
  )
}

/**
 * ＋ 菜单（设计稿 ZFmWu：210×40，一项「新建工作区」）。
 */
function PlusMenu({ onAction, onClose }: {
  onAction: () => void
  onClose: () => void
}): ReactElement {
  const ref = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClose() }
    const onDown = (e: PointerEvent): void => {
      if (ref.current?.contains(e.target as Node) !== true) onClose()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onDown, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onDown, true)
    }
  }, [onClose])
  return (
    <div className={css.plusMenu} ref={ref} role="menu">
      <button type="button" role="menuitem" className={css.plusMenuItem} data-highlighted="true" onClick={() => { onAction(); onClose() }}>
        <FolderPlus size={13} strokeWidth={2} color="var(--celer-brand-text)" />
        <span className={css.plusMenuItemText}>新建工作区</span>
      </button>
    </div>
  )
}

/**
 * 排序方式子菜单（设计稿 eNE2a：210 宽，两项 26 高 pad [0,7] gap 8）。
 *
 * 勾选只在**当前选中项**（底 `$glass-3`）：选中项文字 `$label-primary` + `check` 12
 * `$brand-accent`；未选中项文字 `$label-secondary`。点一项立即生效并关闭（不弹确认）。
 */
function SortMenu({ mode, onPick, onClose }: {
  mode: SortMode
  onPick: (mode: SortMode) => void
  onClose: () => void
}): ReactElement {
  const ref = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClose() }
    const onDown = (e: PointerEvent): void => {
      if (ref.current?.contains(e.target as Node) !== true) onClose()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onDown, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onDown, true)
    }
  }, [onClose])
  const items: readonly { key: SortMode; label: string; icon: ReactElement }[] = [
    { key: 'recency', label: '最近更新', icon: <History size={13} strokeWidth={2} color="var(--celer-label-secondary)" /> },
    { key: 'manual', label: '手动排序', icon: <GripVertical size={13} strokeWidth={2} color="var(--celer-label-primary)" /> },
  ]
  return (
    <div
      className={css.sortMenu}
      ref={ref}
      role="menu"
      onClick={e => { e.stopPropagation() }}
      onPointerDown={e => { e.stopPropagation() }}
    >
      {items.map(item => {
        const selected = mode === item.key
        return (
          <button
            key={item.key}
            type="button"
            role="menuitemradio"
            aria-checked={selected}
            className={css.sortMenuItem}
            data-selected={selected ? 'true' : undefined}
            onClick={() => { onPick(item.key); onClose() }}
          >
            {item.icon}
            <span className={css.sortMenuItemText}>{item.label}</span>
            <span className={css.groupSpacer} />
            {selected && <Check size={12} strokeWidth={2} color="var(--celer-brand-accent)" />}
          </button>
        )
      })}
    </div>
  )
}

/**
 * 重命名 / 新建输入态（设计稿 CH4B3：248×30，玻璃底+边框+光标）。
 *
 * 行：tile 20×20（$glass-3）→ 输入文本 → spacer → 仅重命名态有 chevron。
 * hint 在输入行下方 4px（不是 placeholder）；输入框**不画 placeholder**。
 */
function WorkspaceInput({ defaultValue, hint, icon, showChevron, onConfirm, onCancel }: {
  defaultValue?: string
  hint: string
  icon: 'folder' | 'folder-plus'
  showChevron?: boolean | undefined
  onConfirm: (value: string) => void
  onCancel: () => void
}): ReactElement {
  const ref = useRef<HTMLInputElement | null>(null)
  useEffect(() => { ref.current?.focus(); ref.current?.select() }, [])
  const [value, setValue] = useState(defaultValue ?? '')
  return (
    <>
      <div className={css.wsInputRow}>
        <span className={css.folderTile}>
          {icon === 'folder-plus'
            ? <FolderPlus size={12} strokeWidth={2} color="var(--celer-brand-text)" />
            : <Folder size={12} strokeWidth={2} color="var(--celer-label-secondary)" />}
        </span>
        <input
          ref={ref}
          className={css.wsInput}
          value={value}
          onChange={e => { setValue(e.target.value) }}
          onKeyDown={e => {
            if (e.key === 'Enter') { e.preventDefault(); onConfirm(value) }
            else if (e.key === 'Escape') { e.preventDefault(); onCancel() }
          }}
          onBlur={() => { onConfirm(value) }}
        />
        <span className={css.groupSpacer} />
        {showChevron === true && (
          <ChevronRight size={12} strokeWidth={2} color="var(--celer-label-tertiary)" />
        )}
      </div>
      <div className={css.wsInputHint}>{hint}</div>
    </>
  )
}

/** 移除 toast（设计稿 eqq97：232×22，底部）。 */
function RemoveToast({ message }: { message: string }): ReactElement {
  return (
    <div className={css.toast} role="status">
      <CircleCheck size={12} strokeWidth={2} color="var(--celer-state-success)" />
      <span className={css.toastText}>{message}</span>
    </div>
  )
}

/** 空工作区空态（设计稿 Wpm9V：folder-plus tile + 说明 + 按钮）。 */
function WorkspaceEmptyState({ onCreate }: { onCreate: () => void }): ReactElement {
  return (
    <div className={css.wsEmptyState}>
      <span className={css.wsEmptyTile}>
        <FolderPlus size={15} strokeWidth={2} color="var(--celer-label-tertiary)" />
      </span>
      <span className={css.wsEmptyTitle}>还没有工作区</span>
      <span className={css.wsEmptyDesc}>选择本地目录即可创建</span>
      <button type="button" className={css.wsEmptyBtn} onClick={onCreate}>
        <FolderOpen size={11} strokeWidth={2} color="var(--celer-label-tertiary)" />
        <span>选择工作目录…</span>
      </button>
    </div>
  )
}

/** 矮窗浮层（设计稿 eCal1：232×145，窗口 ≤560 时工作区降级为浮层）。 */
function CompactWorkspaceFloat({ groups, onSelect, onClose }: {
  groups: readonly WorkspaceGroup[]
  onSelect: (id: string) => void
  onClose: () => void
}): ReactElement {
  const ref = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClose() }
    const onDown = (e: PointerEvent): void => {
      if (ref.current?.contains(e.target as Node) !== true) onClose()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onDown, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onDown, true)
    }
  }, [onClose])
  return (
    <div className={css.wsFloat} ref={ref} role="menu">
      {groups.map(ws => (
        <button
          key={ws.id}
          type="button"
          role="menuitem"
          className={css.wsFloatItem}
          data-active={ws.expanded === true ? 'true' : 'false'}
          onClick={() => { onSelect(ws.id); onClose() }}
        >
          {ws.expanded === true
            ? <FolderOpen size={12} strokeWidth={2} color="var(--celer-brand-text)" />
            : <Folder size={12} strokeWidth={2} color="var(--celer-label-secondary)" />}
          <span className={css.wsFloatItemText}>{ws.name}</span>
          <span className={css.wsFloatCount}>{ws.sessions.length}</span>
        </button>
      ))}
      <div className={css.divider} />
      <button type="button" role="menuitem" className={css.wsFloatItem} data-action="new">
        <FolderPlus size={12} strokeWidth={2} color="var(--celer-label-tertiary)" />
        <span className={css.wsFloatItemText} data-new="true">选择工作目录…</span>
      </button>
    </div>
  )
}

/**
 * 工作区行（设计稿 Qg01h：248×30，folder tile + 名 + chevron + 悬停露 ⊕ ⋯）。
 *
 * 2026-12-24 增补（用户要求）：
 * - 置顶：右键菜单「置顶 / 取消置顶」，可置顶多个，**最新置顶的在最上**（数据层排好）；
 *   置顶态行首带 pin 标记。
 * - 手动排序（工作区列表「手动排序」模式下）：行右侧有拖拽手柄，可拖拽重排工作区本身。
 */
function WorkspaceRowView({ ws, onSelect, onMenuAction, onPlus, onRename, onTogglePin, drag }: {
  ws: WorkspaceGroup
  onSelect: (id: string) => void
  onMenuAction: (action: 'open-folder' | 'rename' | 'remove', workspaceId: string) => void
  onPlus: (workspaceId: string) => void
  onRename: (workspaceId: string, title: string) => void
  /** 置顶 / 取消置顶（右键菜单）。 */
  onTogglePin?: ((workspaceId: string) => void) | undefined
  /** 工作区行的拖拽面（手动排序模式下传入）。 */
  drag?: RowDragOptions | undefined
}): ReactElement {
  const [hovered, setHovered] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const expanded = ws.expanded === true
  const manual = drag?.manual === true
  const dragging = drag?.drag !== null && drag?.drag !== undefined && drag.drag.rowId === ws.id

  if (renaming) {
    return (
      <WorkspaceInput
        defaultValue={ws.name}
        hint="回车确认 · Esc 取消"
        icon="folder"
        showChevron
        onConfirm={value => {
          setRenaming(false)
          if (value.trim() !== '' && value !== ws.name) {
            onRename(ws.id, value.trim())
          }
        }}
        onCancel={() => { setRenaming(false) }}
      />
    )
  }

  return (
    <div
      className={css.workspaceRow}
      data-workspace-id={ws.id}
      data-expanded={expanded ? 'true' : 'false'}
      data-hovered={hovered ? 'true' : undefined}
      data-pinned={ws.pinned === true ? 'true' : undefined}
      data-manual={manual ? 'true' : undefined}
      data-dragging={dragging ? 'true' : undefined}
      onMouseEnter={() => { setHovered(true) }}
      onMouseLeave={() => { setHovered(false); setMenuOpen(false) }}
    >
      <span
        className={css.folderTile}
        role="button"
        tabIndex={0}
        onClick={() => { onSelect(ws.id) }}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(ws.id) } }}
      >
        {expanded
          ? <FolderOpen size={12} strokeWidth={2} color="var(--celer-brand-text)" />
          : <Folder size={12} strokeWidth={2} color="var(--celer-label-secondary)" />}
      </span>
      <span
        className={css.workspaceName}
        role="button"
        tabIndex={0}
        onClick={() => { onSelect(ws.id) }}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(ws.id) } }}
      >
        {ws.name}
      </span>
      {/* 置顶标记（pin 12 $brand-accent；置顶态常显，悬停时也在） */}
      {ws.pinned === true && (
        <span className={css.wsPinMark} data-ws-pinned="true" aria-label="已置顶">
          <Pin size={11} strokeWidth={2} color="var(--celer-brand-accent)" />
        </span>
      )}
      {/* 悬停时露 ⊕ ⋯（在 chevron 左侧） */}
      {hovered && !menuOpen && (
        <>
          <button
            type="button"
            className={css.wsActionBtn}
            aria-label="新建会话"
            onClick={e => { e.stopPropagation(); onPlus(ws.id) }}
          >
            <CirclePlus size={13} strokeWidth={2} color="var(--celer-label-secondary)" />
          </button>
          <button
            type="button"
            className={css.wsActionBtn}
            aria-label="更多操作"
            onClick={e => { e.stopPropagation(); setMenuOpen(true) }}
          >
            <Ellipsis size={13} strokeWidth={2} color="var(--celer-label-secondary)" />
          </button>
        </>
      )}
      {menuOpen && (
        <WorkspaceMenu
          workspaceId={ws.id}
          pinned={ws.pinned === true}
          onAction={(action, id) => {
            if (action === 'rename') setRenaming(true)
            else onMenuAction(action, id)
          }}
          onTogglePin={(id) => { onTogglePin?.(id); setMenuOpen(false) }}
          onClose={() => { setMenuOpen(false) }}
        />
      )}
      {/* 拖拽手柄（仅「手动排序」模式；与设计稿 eNE2a 的 grip 同口径 12×12） */}
      {manual && drag !== undefined && (
        <span
          className={css.grip}
          data-grip="true"
          data-ws-grip="true"
          aria-label="拖拽排序工作区"
          onClick={e => { e.stopPropagation() }}
          onPointerDown={(e) => {
            if (e.button !== 0) return
            e.preventDefault()
            // ⚠️ setPointerCapture 在「非真实活动指针」下会抛 NotFoundError（合成事件 /
            // CDP 派发的 pointerdown 均如此）。不包 try/catch 会让这里中断、拖拽永远
            // 起不来（实测：CDP drag 后 pointerup 目标不是 grip、dragging 卡住）。
            try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* 无活动指针 */ }
            drag.onDragStart(drag.workspaceId, ws.id, e.clientX, e.clientY)
          }}
          onPointerMove={e => { drag.onDragMove(e.clientX, e.clientY) }}
          onPointerUp={(e) => {
            drag.onDragEnd(false)
            if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
          }}
          onPointerCancel={(e) => {
            drag.onDragEnd(true)
            if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
          }}
        >
          <GripVertical size={12} strokeWidth={2} color="currentColor" />
        </span>
      )}
      {/* 方向与「集成中心」/ 任务分组头统一（2026-12-24 用户）：展开=chevron-up，收起=chevron-down。
          设计稿 LghkV 的 chev 在展开态也是 chevron-up。 */}
      {expanded
        ? <ChevronUp size={12} strokeWidth={2} color="var(--celer-label-tertiary)" />
        : <ChevronDown size={12} strokeWidth={2} color="var(--celer-label-tertiary)" />}
    </div>
  )
}

/**
 * 品牌头（铭牌 + 搜索 + 折叠按钮）。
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
      <button type="button" className={`${css.headBtn} ${css.headBtnSearch}`} aria-label="搜索" data-head-btn="search">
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

/**
 * 更新检查状态（本地窄化面；与 `@corum/corum-update-checker` 的 `UpdateState` 同构）。
 *
 * 红线 3：不 import 实现包 —— 只声明侧栏真的用到的字段。
 */
export interface CelerUpdateState {
  readonly phase: 'idle' | 'checking' | 'up-to-date' | 'update-available' | 'downloading' | 'downloaded-ready' | 'check-failed' | 'download-failed'
  readonly currentVersion: string
  readonly latestVersion: string | null
  readonly downloadedFile: { readonly path: string; readonly filename: string; readonly size: number } | null
}

/**
 * 侧栏组件需要的动作面（由 CelerFrame 从 sidebarSessions face 传入）。
 */
export interface SidebarActions {
  /** 切主导航 / 集成中心子项的当前页（`task` / `market` / `integrations` / 子页 id）。 */
  onSelectNav?: (id: string) => void
  /** 展开 / 收起工作区（手风琴）。 */
  onToggleWorkspace?: (id: string) => void
  /** 新建工作区（选目录）。 */
  onCreateWorkspace?: () => void
  /** 重命名工作区。 */
  onRenameWorkspace?: (workspaceId: string, title: string) => void
  /** 从列表移除工作区（不删除会话）。 */
  onRemoveWorkspace?: (workspaceId: string) => void
  /** 打开工作区文件夹。 */
  onOpenWorkspaceFolder?: (workspaceId: string, path: string) => void
  /** 在工作区内新建会话。 */
  onCreateSessionInWorkspace?: (workspaceId: string) => void
  /** 写入侧栏工作区焦点（点工作区行 ⊕ 时先于建会话调用，S1b）。 */
  onSetWorkspaceFocus?: (workspaceId: string | undefined) => void
  /** 切排序模式（`target` 决定是「任务」还是「工作区」那份排序）。 */
  onSetSortMode?: (mode: SortMode, target: SortTarget) => void
  /** 保存某工作区的手动顺序（落 `desktop-settings.json`）。 */
  onSaveManualOrder?: (workspaceId: string, order: string[]) => void
  /** 保存工作区列表的手动顺序（工作区行拖拽后落盘）。 */
  onSaveWorkspaceListOrder?: (order: string[]) => void
  /** 置顶 / 取消置顶一个工作区（置顶时放到最前）。 */
  onTogglePinWorkspace?: (workspaceId: string) => void
  /** 置顶 / 取消置顶一个任务列表散会话（置顶时放到最前）。 */
  onTogglePinSession?: (sessionId: string) => void
  /** 会话行右键：重命名。失败返回错误文案（null = 成功）。 */
  onRenameSession?: (sessionId: string, title: string) => Promise<string | null>
  /** 会话行右键：归档。 */
  onArchiveSession?: (sessionId: string) => Promise<string | null>
  /** 会话行右键：分叉会话。 */
  onForkSession?: (sessionId: string) => Promise<string | null>
  /** 会话行右键：经验提炼。 */
  onDistillSession?: (sessionId: string) => Promise<string | null>
  /** 会话行右键能力位（缺席即该菜单项不渲染，不留死按钮）。 */
  sessionMenuCapabilities?: {
    readonly rename: boolean
    readonly archive: boolean
    readonly fork: boolean
    readonly distill: boolean
  } | undefined
}

/**
 * 侧栏 264。
 */
export function CelerSidebar({
  data = DESIGN_SIDEBAR_DATA, pinned, headButtons = 'visible', onCollapse, onOpenSettings,
  onOpenSettingsSection, getUpdateState, checkForUpdates, installUpdate,
  onNewSession, onSelectSession, actions, loadUsageRows,
}: {
  data?: SidebarData
  pinned: boolean
  headButtons?: 'visible' | 'hidden'
  onCollapse?: () => void
  onOpenSettings?: (() => void) | undefined
  /** 打开设置中心并直接落到指定 section（用户菜单「账户与用量」/「升级 PRO」用）。 */
  onOpenSettingsSection?: ((section: string) => void) | undefined
  /**
   * 读 `session/list` 的 RPC 返回值（用量统计弹窗的数据面）。
   * 侧栏不碰 cordis ctx：能力面由 `client/index.tsx` 构造后经 props 传下来。
   */
  loadUsageRows?: (() => Promise<unknown>) | undefined
  /**
   * 读 updateChecker 快照（`updateChecker/getUpdateState`，服务缺席/调用失败时返回 undefined）。
   *
   * ⚠️ 侧栏**不碰 cordis ctx**（与 `actions` 同一模式）：能力面由 `client/index.tsx`
   * 构造后经 props 传下来。updateChecker 没有 subscribe ⇒ 这里自己 5s 轮询。
   */
  getUpdateState?: (() => Promise<CelerUpdateState | undefined>) | undefined
  /** 触发一次检查（`updateChecker/check`）；失败时返回 undefined（按「无更新」渲染）。 */
  checkForUpdates?: (() => Promise<CelerUpdateState | undefined>) | undefined
  /** 重启安装已下载的更新（`window.corumDesktop.installUpdate` 的窄化；Windows 走退出时安装）。 */
  installUpdate?: ((path: string) => Promise<{ ok: boolean; error?: string }>) | undefined
  onNewSession?: (() => void) | undefined
  onSelectSession?: ((id: string) => void) | undefined
  /** 工作区动作面。 */
  actions?: SidebarActions | undefined
}): ReactElement {
  // 用户菜单。
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  // 用量统计弹窗（用户菜单「用量统计」→ 主窗居中弹窗，设计稿 e9oWVn）。
  const [usageModalOpen, setUsageModalOpen] = useState(false)
  const closeUsageModal = (): void => {
    setUsageModalOpen(false)
    // 关闭后焦点回到触发处（用户菜单触发器 —— 菜单本身已关闭，菜单项已卸载）。
    triggerRef.current?.focus()
  }
  // 更新状态（三态：无更新 / 有更新未下载 / 已下载待重启）。
  const [updateState, setUpdateState] = useState<CelerUpdateState | undefined>(undefined)
  useEffect(() => {
    if (getUpdateState === undefined) return undefined
    let cancelled = false
    const tick = (): void => {
      void getUpdateState().then((next) => {
        if (!cancelled) setUpdateState(next)
      })
    }
    tick()
    // updateChecker 服务面没有 subscribe ⇒ 轮询（IDE 壳同款 5s 节奏）。
    const timer = window.setInterval(tick, 5000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [getUpdateState])
  // 三态归类（设计稿 xiAsi 三实例）：无更新 / 有更新·未下载 / 已下载·待重启。
  const updatePending = updateState !== undefined
    && (updateState.phase === 'update-available' || updateState.phase === 'downloading' || updateState.phase === 'download-failed')
  const updateReady = updateState?.phase === 'downloaded-ready'
  const updateVersion = updateState?.latestVersion ?? null
  const updateLabel = updateVersion !== null && updateVersion !== '' ? `v${updateVersion}` : null
  const onCheckUpdate = (): void => {
    if (checkForUpdates === undefined) return
    // 菜单**不关闭**（设计稿未要求关闭）；拉完刷新状态。
    void checkForUpdates().then((next) => { if (next !== undefined) setUpdateState(next) })
  }
  const onInstallUpdate = (): void => {
    const path = updateState?.downloadedFile?.path
    if (path === undefined || installUpdate === undefined) { onCheckUpdate(); return }
    void installUpdate(path)
  }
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

  // 工作区标题悬停 → 露 ＋ 菜单。
  const [wsHeadHovered, setWsHeadHovered] = useState(false)
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)
  const [newWorkspaceInput, setNewWorkspaceInput] = useState(false)
  // 移除 toast。
  const [toast, setToast] = useState<string | undefined>(undefined)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 矮窗浮层（窗口 ≤560）。
  const [compactFloatOpen, setCompactFloatOpen] = useState(false)

  const showToast = (msg: string): void => {
    setToast(msg)
    if (toastTimer.current !== null) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => { setToast(undefined) }, 2400)
  }

  // 矮窗判定（窗口高度 ≤560）。
  const [compactWindow, setCompactWindow] = useState(false)
  useEffect(() => {
    const check = (): void => { setCompactWindow(window.innerHeight <= 560) }
    check()
    window.addEventListener('resize', check)
    return () => { window.removeEventListener('resize', check) }
  }, [])

  // 会话分组「任务」折叠态（设计稿 group · 今天 的 btn · 展开/收起）。
  const [sessionsCollapsed, setSessionsCollapsed] = useState(false)
  // 「集成中心」子项的展开态**由当前页面态派生**（2026-12-26 Q4 拍板：路由 / 页面状态驱动）：
  // 当前页落在集成中心父行或其任一子项（`active` 落在自己身上或子项上）→ 展开，其余语境
  // （默认「任务」）→ 收起（设计稿 `J0yqo` / `qMkj2` 的 119 高收起态）。
  // 不再有独立的本地展开 state —— 旧的 `useState(true)` 会让任意页都展开 4 子项（nav 恒 229）。
  // 8 行视口展开态（点「更多 N 条」后：按钮收起 + 视口可滚）。
  const [sessionsExpanded, setSessionsExpanded] = useState(false)
  // 排序方式子菜单（工作区标题 ⋯ 用；任务标题 ⋯ 用同一个组件、各自 state）。
  const [sortMenuOpen, setSortMenuOpen] = useState(false)
  const [looseSortMenuOpen, setLooseSortMenuOpen] = useState(false)
  // 任务分组头悬停（露 ⋯ 排序钮）—— 与工作区标题的 ⋯ 同一个交互模式。
  const [slotHeadHovered, setSlotHeadHovered] = useState(false)
  // 会话行右键菜单（坐标 = 鼠标点，fixed 定位）+ 重命名中的会话 id。
  const [sessionMenu, setSessionMenu] = useState<{ id: string; x: number; y: number; canPin: boolean } | null>(null)
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null)
  // 手动排序拖拽（设计稿 eNE2a / qMkj2：手柄 + 浮起行 + 落点线 + 自动滚动 + 保存回执）。
  const rootRef = useRef<HTMLDivElement | null>(null)
  const manualSort = useManualSortDrag({ data, actions, rootRef })

  const moreCount = Math.max(0, data.looseSessions.length - VISIBLE_ROWS)
  // `moreCount === 0` 时按钮不渲染，视口直接可滚（设计稿：仅「还有更多」才给「更多 N 条」）。
  const viewportExpanded = sessionsExpanded || moreCount === 0
  const visibleSessions = sessionsCollapsed
    ? []
    : (viewportExpanded ? data.looseSessions : data.looseSessions.slice(0, VISIBLE_ROWS))
  const showMoreButton = !sessionsCollapsed && !viewportExpanded

  const handleMenuAction = (action: 'open-folder' | 'rename' | 'remove', workspaceId: string): void => {
    if (action === 'open-folder') {
      const ws = data.workspaces.groups.find(g => g.id === workspaceId)
      const path = ws?.path ?? ''
      if (path !== '') actions?.onOpenWorkspaceFolder?.(workspaceId, path)
    } else if (action === 'rename') {
      // rename 由 WorkspaceRowView 内联处理输入态，这里仅用于外部触发。
    } else if (action === 'remove') {
      actions?.onRemoveWorkspace?.(workspaceId)
      showToast('已从列表移除 · 会话回到上方')
    }
  }

  const handlePlusInWorkspace = (workspaceId: string): void => {
    // S1b：点该行 ⊕ 也算工作区获得焦点 —— 先写焦点再建会话（原建会话行为不变）。
    actions?.onSetWorkspaceFocus?.(workspaceId)
    actions?.onCreateSessionInWorkspace?.(workspaceId)
  }

  /** 切当前页（导航选中态由 `sidebar-sessions` face 里的唯一状态源持有，经 actions 回传）。 */
  const selectNav = (id: string): void => { actions?.onSelectNav?.(id) }

  /**
   * 顶部导航点击。点「任务」时同时切换下方任务列表的展开/收起：
   * 已在 `task` 且当前展开 → 只收起；否则（含从其它页切回 / 当前已收起）→ 选中 `task` 并展开。
   */
  const onNavClick = (item: NavItem): void => {
    if (item.id === 'task') {
      if (item.active === true && !sessionsCollapsed) {
        setSessionsCollapsed(true)
        return
      }
      selectNav(item.id)
      setSessionsCollapsed(false)
      return
    }
    selectNav(item.id)
  }

  return (
    <div className={css.sidebar} ref={rootRef} data-pinned={pinned ? 'true' : 'false'} data-head-buttons={headButtons}>
      <CelerBrandHead brand={data.brand} pinned={pinned} onCollapse={onCollapse} />

      {/* nav · 4 项（+ 集成中心 4 子项，仅当当前页在集成中心语境时展开） */}
      <nav className={css.nav} aria-label="主导航">
        {data.nav.map((item) => {
          // 展开态 = 当前页在集成中心父行或其任一子项上（设计稿 X9DxN q5c7qY 的展开态；
          // J0yqo / qMkj2 的收起态 = 当前页在「任务」等其它语境）。
          const expanded = item.expandable === true
            && (item.active === true || item.children?.some(c => c.active === true) === true)
          const interactive = item.locked !== true
          return (
            <div key={item.id}>
              <div
                className={css.navItem}
                data-nav-id={item.id}
                data-active={item.active === true ? 'true' : 'false'}
                data-locked={item.locked === true ? 'true' : 'false'}
                data-expandable={item.expandable === true ? 'true' : undefined}
                {...(interactive
                  ? {
                      role: 'button',
                      tabIndex: 0,
                      ...(item.expandable === true ? { 'aria-expanded': expanded } : {}),
                      onClick: () => { onNavClick(item) },
                      onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          onNavClick(item)
                        }
                      },
                    }
                  : {})}
              >
                {item.active === true && <span className={css.navIndicator} />}
                <NavIcon kind={item.icon} active={item.active === true} />
                <span className={css.navLabel}>{item.label}</span>
                <span className={css.navSpacer} />
                {item.locked === true && <Lock size={11} strokeWidth={2} color="var(--celer-label-tertiary)" />}
                {item.expandable === true && (
                  expanded
                    ? <ChevronUp size={13} strokeWidth={2} color="var(--celer-label-tertiary)" />
                    : <ChevronDown size={13} strokeWidth={2} color="var(--celer-label-tertiary)" />
                )}
              </div>
              {item.children !== undefined && item.children.length > 0 && (item.expandable !== true || expanded) && (
                <div className={css.navSub}>
                  {item.children.map((sub) => (
                    <div
                      key={sub.id}
                      className={css.navSubItem}
                      data-sub-id={sub.id}
                      data-active={sub.active === true ? 'true' : 'false'}
                      role="button"
                      tabIndex={0}
                      onClick={() => { selectNav(sub.id) }}
                      onKeyDown={(e: ReactKeyboardEvent<HTMLDivElement>) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          selectNav(sub.id)
                        }
                      }}
                    >
                      <NavSubIcon id={sub.id} active={sub.active === true} />
                      <span className={css.navSubLabel}>{sub.label}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )
        })}
      </nav>

      <div className={css.divider} />

      {/* body：btn-new-session + scroll（会话 + 工作区单一滚动区）+ foot */}
      <div className={css.body}>
        <button type="button" className={css.newSession} data-new-session="true" onClick={onNewSession}>
          <SquarePen size={14} strokeWidth={2} color="var(--celer-label-on-brand)" />
          <span className={css.newSessionLabel}>{data.newSessionLabel}</span>
        </button>

        <div className={css.scroll}>
          {/* slot · 会话（未归入工作区）· 固定 300 / 8 行 + 更多 */}
          <div className={css.sessionSlot} data-collapsed={sessionsCollapsed ? 'true' : 'false'}>
            <div className={css.sessionSlotViewport} data-expanded={viewportExpanded ? 'true' : 'false'} ref={manualSort.slotListRef}>
              {/* 「任务」分组头：chevron 常显（与「集成中心」的展开/收起箭头同一套：展开=chevron-up、
                  收起=chevron-down）；整行可点（点击整行/「任务」文字/箭头都切换展开-收起，箭头与 ⋯
                  各自 stopPropagation 只切一次）；⋯ 排序入口仍悬停才显示。
                  用户要求「手动排序不需要写那四个字，仅在菜单看选中项」⇒ 分组头**不渲染 sortChip**。
                  ⋯ 在左、chevron 在右（2026-12-23 要求互换）。 */}
              <div
                className={css.groupHead}
                data-collapsed={sessionsCollapsed ? 'true' : 'false'}
                data-session-group="true"
                data-hovered={slotHeadHovered ? 'true' : undefined}
                role="button"
                tabIndex={0}
                aria-expanded={!sessionsCollapsed}
                onClick={() => { setSessionsCollapsed(v => !v) }}
                onKeyDown={(e: ReactKeyboardEvent<HTMLDivElement>) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setSessionsCollapsed(v => !v)
                  }
                }}
                onMouseEnter={() => { setSlotHeadHovered(true) }}
                onMouseLeave={() => { setSlotHeadHovered(false) }}
              >
                <span className={css.groupLabel}>任务</span>
                <span className={css.groupSpacer} />
                {/* ⋯ 排序入口（悬停露出） */}
                {slotHeadHovered && (
                  <button
                    type="button"
                    className={css.wsHeadBtn}
                    data-session-group-menu-btn="true"
                    aria-label="任务排序方式"
                    onClick={e => { e.stopPropagation(); setLooseSortMenuOpen(v => !v) }}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') e.stopPropagation()
                    }}
                  >
                    <Ellipsis size={12} strokeWidth={2} color="var(--celer-label-secondary)" />
                  </button>
                )}
                <button
                  type="button"
                  className={css.groupToggle}
                  data-session-group-toggle="true"
                  aria-expanded={!sessionsCollapsed}
                  aria-label="展开/收起「任务」"
                  onClick={(e) => { e.stopPropagation(); setSessionsCollapsed(v => !v) }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') e.stopPropagation()
                  }}
                >
                  {/* 方向与「集成中心」（nav 项）完全一致：展开=chevron-up，收起=chevron-down */}
                  {sessionsCollapsed
                    ? <ChevronDown size={11} strokeWidth={2} color="var(--celer-label-tertiary)" />
                    : <ChevronUp size={11} strokeWidth={2} color="var(--celer-label-tertiary)" />}
                </button>
                {/* 排序菜单挂在组头内（与工作区标题同构）：`.sessionSlotViewport` 是
                    overflow:hidden 的滚动容器，菜单放那里会被裁掉、点不到。 */}
                {looseSortMenuOpen && (
                  <SortMenu
                    mode={data.looseSortMode}
                    onPick={(mode) => { actions?.onSetSortMode?.(mode, 'loose') }}
                    onClose={() => { setLooseSortMenuOpen(false) }}
                  />
                )}
              </div>
              {visibleSessions.map(row => (
                <SessionRowView
                  key={row.id}
                  row={row}
                  onSelect={onSelectSession}
                  drag={manualSort.looseDragOptions}
                  onContextMenu={(id, x, y) => { setSessionMenu({ id, x, y, canPin: true }) }}
                  renaming={renamingSessionId === row.id}
                  onSubmitRename={(title) => {
                    setRenamingSessionId(null)
                    const trimmed = title.trim()
                    if (trimmed !== '' && trimmed !== row.title) {
                      void actions?.onRenameSession?.(row.id, trimmed).then((error) => {
                        if (error !== null && error !== undefined) showToast(`重命名失败：${error}`)
                      })
                    }
                  }}
                  onCancelRename={() => { setRenamingSessionId(null) }}
                />
              ))}
              {/* 落点线：绝对定位在 .sessionSlotViewport 里（该容器已 position: relative） */}
              {sessionsCollapsed !== true
                && manualSort.dropLine !== null
                && manualSort.dropLine.wsId === LOOSE_ORDER_KEY
                && <DropLine top={manualSort.dropLine.top} />}
            </div>
            {showMoreButton && (
              <button
                type="button"
                className={css.moreBtn}
                onClick={() => { setSessionsExpanded(true) }}
              >
                <span className={css.moreBtnText}>更多 {moreCount} 条</span>
                <ChevronDown size={12} strokeWidth={2} color="var(--celer-label-tertiary)" />
              </button>
            )}
          </div>

          <div className={css.divider} />

          {/* 工作区区 */}
          <div className={css.workspaceSection}>
            <div
              className={css.groupHead}
              data-ws-head="true"
              data-hovered={wsHeadHovered ? 'true' : undefined}
              onMouseEnter={() => { setWsHeadHovered(true) }}
              onMouseLeave={() => { setWsHeadHovered(false) }}
            >
              <Briefcase size={12} strokeWidth={2} color="var(--celer-label-tertiary)" />
              <span className={css.groupLabel}>{data.workspaces.label}</span>
              <span className={css.groupCount}>{data.workspaces.count}</span>
              <span className={css.groupSpacer} />
              {/* 2026-12-24 用户：手动排序不写「手动排序」四个字 —— 只在 ⋯ 菜单里看选中项 */}
              {/* 悬停时露 ⋯（排序方式）与 ＋（新建工作区）—— 18×18 纯图标钮 */}
              {wsHeadHovered && (
                <>
                  <button
                    type="button"
                    className={css.wsHeadBtn}
                    aria-label="更多（排序 / 折叠）"
                    onClick={e => { e.stopPropagation(); setSortMenuOpen(v => !v) }}
                  >
                    <Ellipsis size={12} strokeWidth={2} color="var(--celer-label-secondary)" />
                  </button>
                  <button
                    type="button"
                    className={css.wsHeadBtn}
                    aria-label="新建工作区"
                    onClick={e => { e.stopPropagation(); setPlusMenuOpen(v => !v) }}
                  >
                    <Plus size={11} strokeWidth={2} color="var(--celer-label-primary)" />
                  </button>
                </>
              )}
              {/* 两个菜单挂在悬停分支之外：它们是 position: absolute 且几何上在 groupHead
                  之外，若随 `wsHeadHovered` 一起卸载，鼠标一下移进菜单就整块消失。
                  关闭由各自组件的外部 pointerdown + Esc 负责（与 WorkspaceRowView 同构）。 */}
              {sortMenuOpen && (
                <SortMenu
                  mode={data.workspaces.sortMode}
                  onPick={(mode) => { actions?.onSetSortMode?.(mode, 'workspaces') }}
                  onClose={() => { setSortMenuOpen(false) }}
                />
              )}
              {plusMenuOpen && (
                <PlusMenu
                  onAction={() => { setNewWorkspaceInput(true) }}
                  onClose={() => { setPlusMenuOpen(false) }}
                />
              )}
            </div>

            {/* scroll · 工作区列表（独立内部滚动区，sec-head 不滚） */}
            <div className={css.workspaceList} ref={manualSort.listRef}>

            {/* 矮窗模式：工作区降级为一行入口 + 浮层 */}
            {compactWindow ? (
              <>
                <button
                  type="button"
                  className={css.wsCompactEntry}
                  onClick={() => { setCompactFloatOpen(true) }}
                >
                  <Briefcase size={12} strokeWidth={2} color="var(--celer-brand-text)" />
                  <span className={css.wsCompactEntryLabel}>{data.workspaces.label}</span>
                  <span className={css.wsCompactCount}>{data.workspaces.count}</span>
                  <span className={css.groupSpacer} />
                  <ChevronUp size={12} strokeWidth={2} color="var(--celer-label-tertiary)" />
                </button>
                {compactFloatOpen && (
                  <CompactWorkspaceFloat
                    groups={data.workspaces.groups}
                    onSelect={(id) => { actions?.onToggleWorkspace?.(id) }}
                    onClose={() => { setCompactFloatOpen(false) }}
                  />
                )}
              </>
            ) : (
              <>
                {data.workspaces.hasWorkspaces ? (
                  data.workspaces.groups.map((ws) => (
                    <div key={ws.id}>
                      <WorkspaceRowView
                        ws={ws}
                        onSelect={(id) => { actions?.onToggleWorkspace?.(id) }}
                        onMenuAction={handleMenuAction}
                        onPlus={handlePlusInWorkspace}
                        onRename={(workspaceId, title) => { actions?.onRenameWorkspace?.(workspaceId, title) }}
                        onTogglePin={(id) => { actions?.onTogglePinWorkspace?.(id) }}
                        drag={manualSort.workspaceDragOptions}
                      />
                      {ws.expanded === true && (
                        <div className={css.workspaceKids}>
                          {ws.sessions.length === 0 ? (
                            <div className={css.wsKidsEmpty}>
                              <span className={css.rail} />
                              <span>暂无会话 · 点 ⊕ 新建</span>
                            </div>
                          ) : (
                            ws.sessions.map((row) => (
                              <SessionRowView
                                key={row.id}
                                row={row}
                                compact
                                onSelect={onSelectSession}
                                drag={manualSort.dragOptionsFor(ws)}
                                onContextMenu={(id, x, y) => { setSessionMenu({ id, x, y, canPin: false }) }}
                                renaming={renamingSessionId === row.id}
                                onSubmitRename={(title) => {
                                  setRenamingSessionId(null)
                                  const trimmed = title.trim()
                                  if (trimmed !== '' && trimmed !== row.title) {
                                    void actions?.onRenameSession?.(row.id, trimmed).then((error) => {
                                      if (error !== null && error !== undefined) showToast(`重命名失败：${error}`)
                                    })
                                  }
                                }}
                                onCancelRename={() => { setRenamingSessionId(null) }}
                              />
                            ))
                          )}
                          {/* 落点线：绝对定位在 .workspaceKids 里，top 由光标 y 量出 */}
                          {manualSort.dropLine !== null
                            && manualSort.dropLine.wsId === ws.id
                            && <DropLine top={manualSort.dropLine.top} />}
                        </div>
                      )}
                    </div>
                  ))
                ) : (
                  <WorkspaceEmptyState onCreate={() => { actions?.onCreateWorkspace?.() }} />
                )}

                {/* 新建工作区输入态（列表底部内联） */}
                {newWorkspaceInput && (
                  <WorkspaceInput
                    defaultValue="未命名工作区"
                    hint="回车创建 · Esc 取消"
                    icon="folder-plus"
                    onConfirm={value => {
                      setNewWorkspaceInput(false)
                      if (value.trim() !== '') actions?.onCreateWorkspace?.()
                    }}
                    onCancel={() => { setNewWorkspaceInput(false) }}
                  />
                )}
                {/* 工作区列表的落点线（手动排序拖工作区行时；绝对定位在 .workspaceList 里） */}
                {manualSort.dropLine !== null
                  && manualSort.dropLine.wsId === WORKSPACES_LIST_KEY
                  && <DropLine top={manualSort.dropLine.top} />}
              </>
            )}
            </div>
          </div>
        </div>

        {/* divider（设计稿 X9DxN `DMgdn`：body 里位于 `f6Cf7` scroll 与 `P2LTeW` foot 之间；
            fill 透明 = 不画线，只是缝隙。滚动区内另有设计稿 `zM1nM` 那条（slot → 工作区）。 */}
        <div className={css.divider} />

        {/* 移除 toast */}
        {toast !== undefined && <RemoveToast message={toast} />}

        {/* 已保存回执（设计稿 jLqLq：90×22，0.8s 后消失） */}
        {manualSort.savedTip && <SavedTip />}

        {/* 拖拽浮起行（224×30，跟随光标） */}
        {manualSort.drag !== null && manualSort.dragRow !== null && (
          <DragGhost
            row={manualSort.dragRow}
            x={manualSort.drag.pointerX - manualSort.drag.originX}
            y={manualSort.drag.pointerY - manualSort.drag.originY}
          />
        )}

        {/* foot · 44 */}
        <div className={css.foot}>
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
            <img className={css.editionMark} src="corumapp://app/assets/edition-community.png" alt="" aria-hidden="true" />
            <span className={css.editionText}>{data.foot.edition}</span>
          </span>
          <span className={css.footSpacer} />
          <button type="button" className={css.bellButton} aria-label={`消息（未读 ${data.foot.unread}）`}>
            <Bell size={15} strokeWidth={2} color="var(--celer-label-secondary)" />
            {data.foot.unread > 0 && <span className={css.bellBadge}>{data.foot.unread}</span>}
          </button>
        </div>
      </div>

      {/* 用户菜单 */}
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
          <button type="button" role="menuitem" className={css.menuItem} data-menu-item="账户与用量"
                  onClick={() => { setMenuOpen(false); onOpenSettingsSection?.('account') }}>
            <User size={14} strokeWidth={2} color="var(--celer-label-secondary)" />
            <span className={css.menuItemText}>账户与用量</span>
          </button>
          <button type="button" role="menuitem" className={css.menuItem} data-menu-item="用量统计"
                  data-menu-trigger="usage-stats"
                  onClick={() => { setMenuOpen(false); setUsageModalOpen(true) }}>
            <ChartColumn size={14} strokeWidth={2} color="var(--celer-label-secondary)" />
            <span className={css.menuItemText}>用量统计</span>
          </button>
          <button type="button" role="menuitem" className={css.menuItem} data-menu-item="升级 PRO"
                  onClick={() => { setMenuOpen(false); onOpenSettingsSection?.('account') }}>
            <Star size={14} strokeWidth={2} color="var(--celer-brand-text)" />
            <span className={css.menuItemText} data-primary="true">升级 PRO</span>
          </button>
          {/* 三态（设计稿 xiAsi 三实例）：无更新 / 有更新·未下载 / 已下载·待重启。
              版本与红点**只来自真实 updateChecker 状态**，服务缺席/调用失败按「无更新」渲染。 */}
          <button
            type="button"
            role="menuitem"
            className={css.menuItem}
            data-menu-item="检查更新"
            data-update-state={updateReady ? 'ready' : updatePending ? 'pending' : 'none'}
            onClick={updateReady ? onInstallUpdate : onCheckUpdate}
          >
            {updateReady
              ? <RotateCw size={14} strokeWidth={2} color="var(--celer-brand-text)" />
              : updatePending
                ? <Download size={14} strokeWidth={2} color="var(--celer-label-secondary)" />
                : <RefreshCw size={14} strokeWidth={2} color="var(--celer-label-secondary)" />}
            <span
              className={css.menuItemText}
              style={updateReady ? { fontWeight: 600, color: 'var(--celer-brand-text)' } : undefined}
            >
              {updateReady
                ? (updateLabel === null ? '重启安装' : `重启安装 ${updateLabel}`)
                : '检查更新'}
            </span>
            {updatePending && (
              <>
                <span className={css.menuItemSpacer} />
                <span className={css.menuUpdateDot} aria-hidden="true" />
                <span className={css.menuUpdateVer}>{updateLabel === null ? '有新版本' : `${updateLabel} 可用`}</span>
              </>
            )}
            {updateReady && (
              <>
                <span className={css.menuItemSpacer} />
                <span className={css.menuUpdateDot} aria-hidden="true" style={{ background: 'var(--celer-brand-primary)' }} />
              </>
            )}
          </button>
          <button type="button" role="menuitem" className={css.menuItem} data-menu-item="设置" onClick={() => { setMenuOpen(false); onOpenSettings?.() }}>
            <Settings size={14} strokeWidth={2} color="var(--celer-label-secondary)" />
            <span className={css.menuItemText}>设置</span>
          </button>
        </div>
      )}

      {/* 会话行右键菜单（fixed 定位在鼠标点；点外部 / Esc 关闭）。 */}
      {sessionMenu !== null && (sessionMenu.canPin || actions?.sessionMenuCapabilities !== undefined) && (
        <SessionMenu
          x={sessionMenu.x}
          y={sessionMenu.y}
          canPin={sessionMenu.canPin}
          pinned={data.looseSessions.find(r => r.id === sessionMenu.id)?.pinned === true}
          sessionId={sessionMenu.id}
          capabilities={actions?.sessionMenuCapabilities ?? NO_SESSION_MENU_CAPS}
          onTogglePin={(id) => { actions?.onTogglePinSession?.(id) }}
          onAction={(action) => {
            const id = sessionMenu.id
            const fail = (error: string | null): void => {
              if (error !== null) showToast(`操作失败：${error}`)
            }
            if (action === 'rename') setRenamingSessionId(id)
            else if (action === 'archive') void actions?.onArchiveSession?.(id).then(fail)
            else if (action === 'fork') void actions?.onForkSession?.(id).then(fail)
            else if (action === 'distill') void actions?.onDistillSession?.(id).then(fail)
          }}
          onClose={() => { setSessionMenu(null) }}
        />
      )}

      {/* 用量统计弹窗（设计稿 e9oWVn）：居中弹窗 + 遮罩，Esc / 点遮罩关闭。 */}
      {usageModalOpen && (
        <UsageStatsModal
          onClose={closeUsageModal}
          loadRows={loadUsageRows}
          onOpenSession={onSelectSession}
        />
      )}
    </div>
  )
}
