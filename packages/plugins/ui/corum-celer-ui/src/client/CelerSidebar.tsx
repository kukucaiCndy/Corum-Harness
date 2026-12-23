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
import type {
  KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactElement, RefObject,
} from 'react'
import {
  Bell, Blocks, Briefcase, ChartColumn, Check, ChevronDown, ChevronRight, ChevronUp,
  CircleCheck, CirclePlus, Download, Ellipsis, Folder, FolderKanban, FolderOpen, FolderPlus,
  GripVertical, History,
  Lock, MessageSquare, PanelLeftClose, PanelLeftOpen, Pencil, Plus, RefreshCw, RotateCw,
  Search, Settings, SquarePen, Star, Store, Trash2, User,
} from 'lucide-react'
import { CelerMark } from './CelerMark.tsx'
import { UsageStatsModal } from './UsageStatsModal.tsx'
import { computeDropOrder, keyboardMoveOrder } from './sidebar-sessions.ts'
import type { SortMode } from './sidebar-sessions.ts'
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
}

/** 工作区集合。 */
export interface WorkspaceGroup {
  readonly id: string
  readonly name: string
  /** 工作区目录路径（⋯ 菜单「打开文件夹」用，不常驻显示）。 */
  readonly path?: string | undefined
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

/** 设计稿 ⑥ 的示例数据（静态态用，真数据由 sidebarSessions face 提供）。 */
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
  looseSessions: [
    { id: 's1', title: '侧栏工作区改造', time: '刚刚', dot: 'success', active: true },
    { id: 's2', title: 'IDE 壳 GridView', time: '12m', dot: 'brand' },
  ],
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
  dragOptionsFor: (ws: WorkspaceGroup) => RowDragOptions
} {
  const [drag, setDrag] = useState<DragState | null>(null)
  const [savedTip, setSavedTip] = useState(false)
  const tipTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scrollElRef = useRef<HTMLDivElement | null>(null)
  const autoScrollRef = useRef<number | null>(null)
  const dragRef = useRef<DragState | null>(null)
  dragRef.current = drag
  /** 拖拽是否处于活动态（`drag !== null` 的布尔，用作 effect 依赖）。 */
  const dragging = drag !== null
  /** groups 的最新引用（自动滚动 rAF 回调里要读最新数据）。 */
  const groupsRef = useRef(data.workspaces.groups)
  groupsRef.current = data.workspaces.groups

  /**
   * 用光标 y 重算落点几何（行矩形直接量 DOM；线 top 相对滚屏元素内容）。
   * @param wsId - 工作区 id。
   * @param rowId - 被拖行 id。
   * @param pointerY - 光标 y（视口坐标）。
   * @returns 落点几何；查不到工作区返回 null。
   */
  const geometryFor = (wsId: string, rowId: string, pointerY: number): DropGeometry | null => {
    const ws = groupsRef.current.find(g => g.id === wsId)
    if (ws === undefined) return null
    return computeDropGeometry(ws.sessions, rowId, pointerY)
  }

  // 自动滚动：拖到列表上下边缘 24px 内滚动，**速度随靠近加深**（线性：距边缘 24px → 0px，贴边 / 越界 → max）。
  useEffect(() => {
    if (!dragging) return undefined
    const tick = (): void => {
      autoScrollRef.current = null
      const el = scrollElRef.current
      const current = dragRef.current
      if (el === null || current === null) return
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
    window.addEventListener('keydown', onKey, true)
    return () => { window.removeEventListener('keydown', onKey, true) }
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
    actions?.onSaveManualOrder?.(wsId, [...nextOrder])
    showSavedTip()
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

  const onDragEnd = (cancelled: boolean): void => {
    const current = dragRef.current
    if (current === null) return
    // 先清 ref 再 setState：Esc 已取消时 ref 是 null ⇒ 这里不会重复提交。
    dragRef.current = null
    setDrag(null)
    if (cancelled) return
    const ws = groupsRef.current.find(g => g.id === current.workspaceId)
    if (ws === undefined) return
    const currentOrder = ws.sessions.map(r => r.id)
    // ⌥ 的落点在松手那一刻重算一次（drag 态里的 dropIndex 可能是上一帧的）。
    const geo = geometryFor(current.workspaceId, current.rowId, current.pointerY)
    const drop = geo?.index ?? current.dropIndex
    if (drop === null) return
    // 拖回原位 ⇒ 不保存、不弹回执（设计稿 note）：新顺序与现顺序一致即返回。
    const orderAfter = computeDropOrder(currentOrder, current.rowId, drop)
    if (orderAfter.join('\u0000') === currentOrder.join('\u0000')) return
    commit(current.workspaceId, orderAfter)
  }

  const onKeyMove = (wsId: string, rowId: string, direction: -1 | 1): void => {
    const ws = groupsRef.current.find(g => g.id === wsId)
    if (ws === undefined) return
    const currentOrder = ws.sessions.map(r => r.id)
    const next = keyboardMoveOrder(currentOrder, rowId, direction)
    // 已是顶 / 底：纯函数返回原数组引用 ⇒ 不白存一次。
    if (next === currentOrder) return
    commit(wsId, next)
  }

  const dragRow = ((): SessionRow | null => {
    if (drag === null) return null
    const ws = groupsRef.current.find(g => g.id === drag.workspaceId)
    return ws?.sessions.find(s => s.id === drag.rowId) ?? null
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
    dragOptionsFor: (ws) => ({
      manual: data.workspaces.sortMode === 'manual',
      workspaceId: ws.id,
      drag,
      onDragStart,
      onDragMove,
      onDragEnd,
      onKeyMove,
    }),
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
function SessionRowView({ row, compact, onSelect, drag: dragOptions }: {
  row: SessionRow
  compact?: boolean
  onSelect?: ((id: string) => void) | undefined
  /** 手动排序拖拽面（仅工作区内会话传入；散会话不传 ⇒ 无手柄、无拖拽）。 */
  drag?: RowDragOptions | undefined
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
    e.currentTarget.setPointerCapture(e.pointerId)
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
    >
      {compact === true && <span className={css.rail} />}
      <Dot kind={row.dot} compact={compact} />
      <span className={css.sessionTitle}>{row.title}</span>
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
            if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
            dragOptions?.onDragEnd(false)
          }}
          onPointerCancel={e => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
            dragOptions?.onDragEnd(true)
          }}
          onLostPointerCapture={() => {
            // 窗口失焦 / 捕获丢失也算取消（设计稿：Esc / 拖回原位不改变顺序）。
            dragOptions?.onDragEnd(true)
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

/**
 * 会话 slot 的可见行数（设计稿：24 分组头 + 8×30 行 + 7×1 gap = 272 视口高）。
 *
 * 默认态只露 8 行 + 底部「更多 N 条」；点「更多」后展开（按钮收起 + 视口可滚）。
 */
const VISIBLE_ROWS = 8

/**
 * 工作区行的 ⋯ 菜单（设计稿 tOVXu：168×96，三项 154×26）。
 */
function WorkspaceMenu({ workspaceId, onAction, onClose }: {
  workspaceId: string
  onAction: (action: 'open-folder' | 'rename' | 'remove', workspaceId: string) => void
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
      {WS_MENU_ITEMS.map((label, i) => {
        const action = i === 0 ? 'open-folder' : i === 1 ? 'rename' : 'remove'
        return (
          <button
            key={label}
            type="button"
            role="menuitem"
            className={css.wsMenuItem}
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
    <div className={css.sortMenu} ref={ref} role="menu">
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
 */
function WorkspaceRowView({ ws, onSelect, onMenuAction, onPlus, onRename }: {
  ws: WorkspaceGroup
  onSelect: (id: string) => void
  onMenuAction: (action: 'open-folder' | 'rename' | 'remove', workspaceId: string) => void
  onPlus: (workspaceId: string) => void
  onRename: (workspaceId: string, title: string) => void
}): ReactElement {
  const [hovered, setHovered] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const expanded = ws.expanded === true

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
          onAction={(action, id) => {
            if (action === 'rename') setRenaming(true)
            else onMenuAction(action, id)
          }}
          onClose={() => { setMenuOpen(false) }}
        />
      )}
      <ChevronDown
        size={12}
        strokeWidth={2}
        color="var(--celer-label-tertiary)"
        style={{ transform: expanded ? undefined : 'rotate(-90deg)' }}
      />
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
  /** 切排序模式。 */
  onSetSortMode?: (mode: SortMode) => void
  /** 保存某工作区的手动顺序（落 `desktop-settings.json`）。 */
  onSaveManualOrder?: (workspaceId: string, order: string[]) => void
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
  // 「集成中心」子项展开态（设计稿 qMkj2 收起态：子项与行尾 chevron 都消失）。
  const [integrationsExpanded, setIntegrationsExpanded] = useState(true)
  // 8 行视口展开态（点「更多 N 条」后：按钮收起 + 视口可滚）。
  const [sessionsExpanded, setSessionsExpanded] = useState(false)
  // 排序方式子菜单。
  const [sortMenuOpen, setSortMenuOpen] = useState(false)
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
    actions?.onCreateSessionInWorkspace?.(workspaceId)
  }

  return (
    <div className={css.sidebar} ref={rootRef} data-pinned={pinned ? 'true' : 'false'} data-head-buttons={headButtons}>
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
              data-expandable={item.expandable === true ? 'true' : undefined}
              {...(item.expandable === true
                ? {
                    role: 'button',
                    tabIndex: 0,
                    'aria-expanded': integrationsExpanded,
                    onClick: () => { setIntegrationsExpanded(v => !v) },
                    onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setIntegrationsExpanded(v => !v)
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
                integrationsExpanded
                  ? <ChevronUp size={13} strokeWidth={2} color="var(--celer-label-tertiary)" />
                  : <ChevronDown size={13} strokeWidth={2} color="var(--celer-label-tertiary)" />
              )}
            </div>
            {item.children !== undefined && item.children.length > 0 && (item.expandable !== true || integrationsExpanded) && (
              <div className={css.navSub}>
                {item.children.map((sub) => (
                  <div key={sub.id} className={css.navSubItem} data-sub-id={sub.id} data-active={sub.active === true ? 'true' : 'false'}>
                    <Blocks size={13} strokeWidth={2} color={sub.active === true ? 'var(--celer-brand-text)' : 'var(--celer-label-secondary)'} />
                    <span className={css.navSubLabel}>{sub.label}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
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
            <div className={css.sessionSlotViewport} data-expanded={viewportExpanded ? 'true' : 'false'}>
              <div
                className={css.groupHead}
                data-collapsed={sessionsCollapsed ? 'true' : 'false'}
                data-session-group="true"
                role="button"
                tabIndex={0}
                aria-expanded={!sessionsCollapsed}
                aria-label="展开/收起「任务」"
                onClick={() => { setSessionsCollapsed(v => !v) }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setSessionsCollapsed(v => !v)
                  }
                }}
              >
                <span className={css.groupLabel}>任务</span>
                <span className={css.groupSpacer} />
                <span className={css.groupToggle}>
                  <ChevronDown
                    size={11}
                    strokeWidth={2}
                    color="var(--celer-label-tertiary)"
                    style={{ transform: sessionsCollapsed ? 'rotate(-90deg)' : undefined }}
                  />
                </span>
              </div>
              {visibleSessions.map(row => (
                <SessionRowView key={row.id} row={row} onSelect={onSelectSession} />
              ))}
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
              onMouseLeave={() => { setWsHeadHovered(false); setPlusMenuOpen(false); setSortMenuOpen(false) }}
            >
              <Briefcase size={12} strokeWidth={2} color="var(--celer-label-tertiary)" />
              <span className={css.groupLabel}>{data.workspaces.label}</span>
              <span className={css.groupCount}>{data.workspaces.count}</span>
              <span className={css.groupSpacer} />
              {data.workspaces.sortMode === 'manual' && (
                <span className={css.sortChip}>手动排序</span>
              )}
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
                  {sortMenuOpen && (
                    <SortMenu
                      mode={data.workspaces.sortMode}
                      onPick={(mode) => { actions?.onSetSortMode?.(mode) }}
                      onClose={() => { setSortMenuOpen(false) }}
                    />
                  )}
                  <button
                    type="button"
                    className={css.wsHeadBtn}
                    aria-label="新建工作区"
                    onClick={e => { e.stopPropagation(); setPlusMenuOpen(v => !v) }}
                  >
                    <Plus size={11} strokeWidth={2} color="var(--celer-label-primary)" />
                  </button>
                  {plusMenuOpen && (
                    <PlusMenu
                      onAction={() => { setNewWorkspaceInput(true) }}
                      onClose={() => { setPlusMenuOpen(false) }}
                    />
                  )}
                </>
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
              </>
            )}
            </div>
          </div>
        </div>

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
