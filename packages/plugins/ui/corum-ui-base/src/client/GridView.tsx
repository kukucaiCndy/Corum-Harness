/**
 * GridView —— 递归渲染布局树：分支（row/column split）按 weights 分配空间，
 * 相邻子节点间一条 sash（复用 VSCode Sash 拖拽机制）；叶子是模块窗格
 * （标题栏可拖 + 槽位内容）。拖标题到另一窗格四边 → split，中心 → 交换。
 *
 * 纯组件：树与回调经 props 传入，槽位内容经 renderSlot 解析。
 */
import { forwardRef, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { BranchNode, DropZone, GridNode, GridSlot, LeafNode } from './grid.ts'
import { subtreeMinSize, isPinnedSlot, getSlotMeta, isCollapsibleSlot, shouldSnapCollapse, SNAP_EXPAND_MIN } from './grid.ts'
import { RegionCard, INTERACTIVE_SELECTOR, CARD_SELECTOR } from './RegionCard.tsx'
import css from './GridView.module.css'

/** GridView 的整体 props。 */
export interface GridViewProps {
  root: GridNode
  /** 槽位内容渲染（壳的 renderSlot）。 */
  renderSlot: (slot: GridSlot) => ReactNode
  /** sash 拖拽：branchId + 子节点下标 + 份额 delta。 */
  onResize: (branchId: string, sashIndex: number, deltaFraction: number) => void
  /** 拖放：source leaf id → target leaf id 的 zone。 */
  onDrop: (sourceId: string, targetId: string, zone: DropZone) => void
  /** 脱出某槽位到浮动窗（可选）。 */
  onPopOut?: (slot: GridSlot) => void
  /** 关闭某槽位（不显示，可在状态栏恢复）。 */
  onClose?: (slot: GridSlot) => void
  /** 从面板拖入新槽位到 target leaf 的某侧。 */
  onDropNewSlot?: (slot: GridSlot, targetId: string, zone: DropZone) => void
  /** 已脱出到浮动窗的槽位集合——运行时折叠（树不动）。 */
  detachedSlots?: ReadonlySet<string>
  /** 透明整卡的槽位（子卡独立、间隙透出背景，不垫外层玻璃卡）。由子壳按设计注入。 */
  transparentSlots?: ReadonlySet<string>
  /** 顶层 row 分支各格内容顶部下移像素（design.pen：titlebar-row 只压左列，
   *  sidebar/conversation 格内容让位标题栏，right-col 格顶到容器顶）。
   *  数组 = 沿主轴按 child 下标取数（默认布局的格序固定）；函数 = 按格实时几何
   *  取数（用户拖拽重排顶层格后，下标不再对应「哪一格在标题栏下」，必须用
   *  实际 cellLeft 与标题栏带右缘比较）。 */
  leafTopOffset?: readonly number[] | ((slot: GridSlot | null, index: number, cellLeft: number) => number)
  /**
   * 折叠收起的槽位集合（如 IDE 侧栏收成 56px 图标轨）：这些 leaf 渲染为各自
   *  SlotMeta.collapsedWidth 的固定宽（不参与 weight 分配、两侧 sash 隐藏不可
   *  拖），不再是 detached 的 0 宽。P2-2：折叠态由本 prop 显式传入
   *  （grid.ts 不再持有模块级折叠 Set），subtreeMinSize 在折叠态取
   *  collapsedWidth，窗口自适应不会拉回展开宽。
   */
  collapsedSlots?: ReadonlySet<string>
  /**
   * 运行时锁定宽（px）：slot → 固定宽。与 collapsedSlots 的 locked 同机制
   * （locked 格宽度锁定、不参与 weight 分配、两侧 sash 隐藏），但宽度由壳
   * 直接给（不走 SlotMeta.collapsedWidth 注册表）。用于「某区域临时锁为
   * 固定宽」的壳层场景——如 IDE 右侧三区域全隐藏时，侧栏锁为 300（而非按
   * 300:509 占比被拉宽，2026-08-30 用户定调 A）。
   */
  lockedSlots?: ReadonlyMap<string, number>
  /**
   * 拖动越过折叠阈值 → 请求把该槽位折叠整列（snap 折叠，VSCode SplitView 同款）。
   * `restoreWidth` = 本次拖动开始前该格的像素宽（壳据此在展开时恢复原宽）。
   * 仅对声明了 SlotMeta.collapsedWidth 的槽位触发。
   */
  onSnapCollapse?: (slot: GridSlot, restoreWidth: number) => void
  /**
   * 折叠态边界 sash 向右拖过阈值 → 请求展开该槽位（配合 `collapsedSlots`）。
   */
  onSnapExpand?: (slot: GridSlot) => void
}

/** 每格主轴最小尺寸来自各子树的 subtreeMinSize（grid.ts 注册表 + 兜底），本文件不再持有硬编码常量。 */

/** 一条 sash（沿用 AppFrame 验证过的 VSCode 机制）；ref 透传给分支布局写位置。 */
const Sash = forwardRef<HTMLDivElement, {
  direction: 'row' | 'column'
  onDrag: (delta: number) => void
  /** 拖动开始（mousedown 时）——分支用它快照相邻格的起始像素宽（snap 折叠用）。 */
  onDragStart?: () => void
  /** 拖动结束（mouseup 时）——分支用它清拖动状态。 */
  onDragEnd?: () => void
}>(function Sash(props, ref) {
  const vertical = props.direction === 'row' // row 分支的 sash 是竖条（拖左右）
  const origin = useRef(0)
  const cbRef = useRef(props.onDrag)
  cbRef.current = props.onDrag
  const startRef = useRef(props.onDragStart)
  startRef.current = props.onDragStart
  const endRef = useRef(props.onDragEnd)
  endRef.current = props.onDragEnd

  const onMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    startRef.current?.()
    origin.current = vertical ? e.clientX : e.clientY
    const cursor = vertical ? 'col-resize' : 'row-resize'
    const style = document.createElement('style')
    style.textContent = `* { cursor: ${cursor} !important; user-select: none !important; -webkit-user-select: none !important; }`
    document.head.appendChild(style)
    const onMove = (ev: MouseEvent) => {
      ev.preventDefault()
      cbRef.current((vertical ? ev.clientX : ev.clientY) - origin.current)
      origin.current = vertical ? ev.clientX : ev.clientY
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove, true)
      window.removeEventListener('mouseup', onUp, true)
      style.remove()
      endRef.current?.()
    }
    window.addEventListener('mousemove', onMove, true)
    window.addEventListener('mouseup', onUp, true)
  }, [vertical])

  return <div ref={ref} className={vertical ? css.sashV : css.sashH} onMouseDown={onMouseDown} data-sash={props.direction} />
})

/** 一个叶子窗格：标准区域卡片（RegionCard 基座）+ grid 拖放高亮。 */
function LeafView(props: {
  leaf: LeafNode
  renderSlot: (slot: GridSlot) => ReactNode
  onDrop: GridViewProps['onDrop']
  onPopOut?: GridViewProps['onPopOut']
  onDropNewSlot?: GridViewProps['onDropNewSlot']
  transparentSlots?: ReadonlySet<string> | undefined
}) {
  const { leaf, renderSlot, onDrop, onPopOut, onDropNewSlot, transparentSlots } = props
  // 钉住的 leaf（如 IDE 侧栏）不参与自由组合：不作拖拽源（不可拖走/脱出）、
  // 不响应 dragover/drop（不可被拖入 split/swap）。
  const pinned = isPinnedSlot(leaf.slot)
  const [zone, setZone] = useState<DropZone | null>(null)
  /** 当前叶子是否为拖拽源：拖拽源自身不响应 dragover（落到自己是 no-op，不该高亮）。 */
  const [sourceDragging, setSourceDragging] = useState(false)
  const ref = useRef<HTMLDivElement | null>(null)
  /** 当前拖拽的 ghost 克隆移除句柄（dragstart 设置，dragend 清理——所有结束路径）。 */
  const ghostCleanupRef = useRef<(() => void) | null>(null)

  const zoneFromPoint = (clientX: number, clientY: number): DropZone => {
    const el = ref.current
    if (el === null) return 'center'
    const r = el.getBoundingClientRect()
    const fx = (clientX - r.left) / r.width
    const fy = (clientY - r.top) / r.height
    const EDGE = 0.25
    if (fx < EDGE) return 'left'
    if (fx > 1 - EDGE) return 'right'
    if (fy < EDGE) return 'top'
    if (fy > 1 - EDGE) return 'bottom'
    return 'center'
  }

  // 接受两种 drag 类型：已有窗格拖拽（corum/leaf-id）和面板新槽位拖入（corum/new-slot）
  const hasDropType = (types: readonly string[]) => types.includes('corum/leaf-id') || types.includes('corum/new-slot')

  // 网格内重排 + 拖出浮动窗的统一拖拽源：整叶 draggable（设计稿无区域标题栏）。
  // 让位只排除「明确交互控件 + 已选中文字」，其余区域按下拖动即发起
  // corum/leaf-id：窗口内释放 → 网格内 split/swap；拖出窗口外 → 浮动窗。
  //
  // 关键（2026-08-30 实测根因）：原生 HTML5 DnD 的 dragstart 由浏览器在
  // 「mousedown + 移动超过阈值」时向上找**最近的 draggable 祖先**（= 整叶根，
  // 因整叶 draggable=true）并**在该祖先上派发**——因此本回调的 e.target 是
  // leaf 根本身，**不是** mousedown 命中的正文/按钮。用 e.target.closest(...)
  // 查交互/卡片恒 null（卡片是 leaf 的后代非祖先），清单形同虚设。故判定
  // 让位必须用 **mousedown 真实命中点元素**（dragstart 的 clientX/Y 与按下点
  // 一致，elementFromPoint 复取），不能用 e.target。
  const onLeafDragStart = (e: React.DragEvent<HTMLDivElement>) => {
    // 钉住的 leaf 不作拖拽源（位置固定，不可拖走/脱出浮动窗）。
    if (pinned) { e.preventDefault(); return }
    // mousedown 真实命中的元素（e.target 是 leaf 根——见上方注释）。
    const hit = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null
    const target = (hit !== null && (e.currentTarget as HTMLElement).contains(hit) ? hit : e.target) as HTMLElement
    // 让位：交互控件（按钮/输入/Monaco/图片等）上的按下不触发整叶拖拽。
    // 注意 INTERACTIVE_SELECTOR 不能含 [draggable="true"]，否则会命中整叶根
    // 自身，导致每次 dragstart 都被 preventDefault、整叶永远拖不动。
    if (target.closest(INTERACTIVE_SELECTOR)) { e.preventDefault(); return }
    // 让位：卡片容器（消息气泡/工具卡/审批卡/Review 卡/会话行/文件树行等）
    // 整体不可拖（2026-08-30 用户定调）——卡片上按下拖动 = 选中文字或无反应。
    if (target.closest(CARD_SELECTOR)) { e.preventDefault(); return }
    const selection = window.getSelection()
    if (selection !== null && !selection.isCollapsed) { e.preventDefault(); return }
    e.dataTransfer.setData('corum/leaf-id', leaf.id)
    e.dataTransfer.effectAllowed = 'move'
    setSourceDragging(true)
    // 显式 drag image（2026-08-30 终版 · 最小可用形态）：leaf 的 will-change:
    // transform 独立合成层 + 0.1.2 会话区换肤的 backdrop-filter 玻璃层组合下，
    // Chromium 的整页 native ghost 失效（空态拍进相邻区域 / 非空态无 ghost）。
    // 因此克隆 leaf 作显式 drag image（只含本区域、剥离 backdrop-filter）。
    //
    // 坑（2026-08-30 多轮实测收敛）：不要对克隆加 transform/opacity/scrollTop
    // 等任何会触发「非平凡渲染」的样式——非空态消息流克隆含合成层+玻璃层，
    // 任何额外渲染干预都会让 Chromium 对克隆的快照拍空（无 ghost）。克隆就
    // 原样挂 body 末尾、z-index:-1 压底（不被看见），快照稳定可见。快照内容
    // 是克隆滚动容器 scrollTop=0 的顶部画面（非空态不含底部 composer）——
    // 这是「稳定有 ghost」与「画面含 composer」二选一的取舍，用户确认保稳定。
    //
    // ghost 源用 e.currentTarget（= leaf 根，整叶画面）。
    const sourceEl = e.currentTarget as HTMLElement
    const rect = sourceEl.getBoundingClientRect()
    const ghost = sourceEl.cloneNode(true) as HTMLElement
    ghost.setAttribute('data-drag-ghost', '')
    ghost.style.position = 'fixed'
    ghost.style.left = '0'
    ghost.style.top = '0'
    ghost.style.width = `${rect.width}px`
    ghost.style.height = `${rect.height}px`
    // 克隆本体不被看见：负 margin-top 把内容推出视口（纯布局位移——不碰
    // top/transform/opacity/scrollTop 这些会让 Chromium 快照拍空的渲染样式；
    // z-index:-1 在含背景/transform 的祖先下压不住，曾致克隆在左上角可见）。
    // position:fixed 相对视口定位，top:0 + margin-top:-(height+100) → 内容整体
    // 在视口外，不占屏幕像素；快照仍可拍（文档内、可见、非 display:none）。
    ghost.style.margin = '0'
    ghost.style.marginTop = `${-Math.ceil(rect.height) - 100}px`
    ghost.style.pointerEvents = 'none'
    document.body.appendChild(ghost)
    e.dataTransfer.setDragImage(
      ghost,
      Math.round(e.clientX - rect.left),
      Math.round(e.clientY - rect.top),
    )
    // 克隆移除统一收进 onLeafDragEnd（React dragend——所有拖拽结束路径都走：
    // 窗口内 drop / 窗口外释放 / Esc 取消）；此闭包只保留「窗口外释放 → 脱出」。
    ghostCleanupRef.current = () => ghost.remove()
    // 拖出主窗口外 → 该区域脱出为独立浮动窗。document 的 dragend 在窗口外释放
    // 时也触发；释放点坐标越界（离开窗口可视区）视为「拖到 APP 外」，触发脱出
    // 而非网格内拆分。网格内释放则走各 leaf 的 onDrop（split / swap）。
    const onDragEndDoc = (ev: DragEvent) => {
      document.removeEventListener('dragend', onDragEndDoc, true)
      // ghost 清理同时收在 document 级 dragend（capture）：drop 改树后源 leaf
      // 可能被摘除/换位（split/swap → 源 LeafView 卸载），React 的 onDragEnd
      // 不再派发 ⇒ ghost 残留在 DOM（实测 drop 后仍有 [data-drag-ghost]）。
      ghostCleanupRef.current?.()
      ghostCleanupRef.current = null
      setSourceDragging(false)
      setZone(null)
      const outX = ev.clientX <= 0 || ev.clientX >= window.innerWidth
      const outY = ev.clientY <= 0 || ev.clientY >= window.innerHeight
      if ((outX || outY) && onPopOut) onPopOut(leaf.slot)
    }
    document.addEventListener('dragend', onDragEndDoc, true)
  }
  const onLeafDragEnd = (): void => {
    ghostCleanupRef.current?.()
    ghostCleanupRef.current = null
    setSourceDragging(false)
    setZone(null)
  }

  return (
    <div
      ref={ref}
      className={css.leaf}
      data-slot={leaf.slot}
      data-drop-zone={zone ?? undefined}
      data-pinned={pinned || undefined}
      draggable={!pinned}
      onDragStart={onLeafDragStart}
      onDragEnd={onLeafDragEnd}
      onDragOver={(e) => {
        if (sourceDragging) return // 拖拽源自身不响应 dragover
        if (pinned) return // 钉住的 leaf 不可被拖入 split/swap，不显示 drop hint
        if (!hasDropType(e.dataTransfer.types)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = e.dataTransfer.types.includes('corum/new-slot') ? 'copy' : 'move'
        setZone(zoneFromPoint(e.clientX, e.clientY))
      }}
      onDragLeave={() => setZone(null)}
      onDrop={(e) => {
        const newSlot = e.dataTransfer.getData('corum/new-slot') as GridSlot | ''
        const sourceId = e.dataTransfer.getData('corum/leaf-id')
        setZone(null)
        if (newSlot !== '') {
          e.preventDefault()
          onDropNewSlot?.(newSlot, leaf.id, zoneFromPoint(e.clientX, e.clientY))
        } else if (sourceId !== '') {
          e.preventDefault()
          onDrop(sourceId, leaf.id, zoneFromPoint(e.clientX, e.clientY))
        }
      }}
    >
      <RegionCard
        slotKey={leaf.slot}
        transparent={transparentSlots?.has(leaf.slot) ?? false}
      >
        {renderSlot(leaf.slot)}
      </RegionCard>
      {zone !== null && <div className={css.dropHint} data-zone={zone} aria-hidden="true" />}
    </div>
  )
}

/** 递归渲染一个节点。 */
function NodeView(props: GridViewProps & { node: GridNode; depth?: number }) {
  const { node, depth = 0, ...rest } = props
  if (node.type === 'leaf') {
    return <LeafView leaf={node} renderSlot={rest.renderSlot} onDrop={rest.onDrop} onPopOut={rest.onPopOut} onDropNewSlot={rest.onDropNewSlot} transparentSlots={rest.transparentSlots} />
  }
  return <BranchView branch={node} depth={depth} {...rest} />
}

/**
 * 计算一个分支各格的主轴像素（VSCode SplitView proportionalLayout 的对应物，
 * splitview.ts L856–873）：可见格按 weight 占比瓜分容器主轴 span，脱出的格
 * size=0（不占 offset），Σmin > span 时等比压缩到正好放下（不溢出截断）。
 * weights 即各格目标像素；sash 拖动只在相邻两格转移 weight（Σ不变），所以
 * 非相邻格的计算结果像素严格不变——不传导。
 */
function computeCellSizes(weights: number[], detached: boolean[], mins: number[], span: number, locked: readonly (number | null)[] = [], fixed: readonly boolean[] = [], maxs: readonly number[] = []): number[] {
  const n = weights.length
  const maxOf = (i: number): number => maxs[i] ?? Infinity
  // locked 格：宽度锁定（折叠轨），从 span 先扣除，不参与 weight 分配。
  // fixed 格（SlotMeta.fixedWidth）：**宽度按自身 weight（像素）固定**，从 span
  // 先扣除后再把剩余按权重比例分给其它可见格（2026-12-18：侧栏开放拖动后仍要
  // 保「隐藏编辑器 / 窗口缩放时侧栏不被按比例拉宽」的观感；sash 拖动仍可改它
  // 的 weight，与 lockedSlots 的完全锁死不同）。fixed 格同时夹到 maxWidth
  // （用户要求会话栏最大 510）。
  let fixedTotal = 0
  for (let i = 0; i < n; i++) {
    if (locked[i] != null) fixedTotal += locked[i] as number
    else if (fixed[i] && !detached[i]) fixedTotal += Math.min(Math.max(0, weights[i] ?? 0), maxOf(i))
  }
  const freeSpan = span - fixedTotal
  const visible = weights.map((_, i) => !detached[i] && locked[i] == null && !fixed[i])
  const visCount = visible.filter(Boolean).length
  const result: number[] = weights.map((_, i) => {
    if (locked[i] != null) return locked[i] as number
    if (!detached[i] && fixed[i]) return Math.min(Math.max(0, weights[i] ?? 0), maxOf(i))
    return 0
  })
  if (visCount === 0 || freeSpan <= 0) return result
  let total = 0
  for (let i = 0; i < n; i++) if (visible[i]) total += Math.max(0, weights[i] ?? 0)
  if (total <= 0) {
    // 防御：可见格 weight 全 0（非法树）——均分。
    const each = freeSpan / visCount
    for (let i = 0; i < n; i++) if (visible[i]) result[i] = each
    return result
  }
  let sizes = weights.map((w, i) => (visible[i] ? (Math.max(0, w) / total) * freeSpan : 0))
  // 各格最小尺寸（脱出的格不参与求和——它不占空间）。
  let minTotal = 0
  for (let i = 0; i < n; i++) if (visible[i]) minTotal += mins[i] ?? 0
  if (minTotal >= freeSpan) {
    // 容器太窄：按各格 min 比例分配（而非等比平分）——保住各区域声明的
    // 最小比，小窗不丢布局、大窗恢复后仍贴近用户拖的比例，绝不溢出截断。
    for (let i = 0; i < n; i++) if (visible[i]) result[i] = ((mins[i] ?? 0) / minTotal) * freeSpan
    return result
  }
  // 夹各格自己的 min，夹取的差额从仍有富余的格里按比例补给（保持 Σ = freeSpan）。
  let deficit = 0
  sizes = sizes.map((s, i) => {
    if (!visible[i]) return 0
    const min = mins[i] ?? 0
    if (s < min) { deficit += min - s; return min }
    return s
  })
  if (deficit > 0) {
    const slack = sizes.reduce((a, s, i) => a + Math.max(0, s - (visible[i] ? mins[i] ?? 0 : 0)), 0)
    if (slack > 0) {
      sizes = sizes.map((s, i) => {
        const min = visible[i] ? mins[i] ?? 0 : 0
        return s > min ? s - (Math.max(0, s - min) / slack) * deficit : s
      })
    }
  }
  // 2026-12-18：夹 maxWidth（声明了上限的格）。被夹掉的宽度按余量比例补给
  // 无限上限的可见格（全到上限则丢弃）。
  let excess = 0
  sizes = sizes.map((s, i) => {
    if (!visible[i]) return 0
    const mx = maxOf(i)
    if (s > mx) { excess += s - mx; return mx }
    return s
  })
  if (excess > 0) {
    const free = sizes.map((s, i) => (visible[i] && !Number.isFinite(maxOf(i)) ? i : -1)).filter(i => i >= 0)
    if (free.length > 0) {
      const each = excess / free.length
      for (const i of free) sizes[i] += each
    }
  }
  for (let i = 0; i < n; i++) if (visible[i]) result[i] = sizes[i]
  return result
}

/**
 * sash 是否可见（2026-12-18 改）：
 *   - 只有「左邻是可见格（或折叠格把手）」的那一条 sash 显示——隐藏/脱出格
 *     （如默认隐藏的 corum.splitpane）夹在中间时，由左侧最近可见格自己那条
 *     承担该边界（同一位置只显示一条，不重复）。
 *   - 折叠格（collapsedWidth===0 的整列隐藏，`collapsed[i]`）也作左锚点：它的
 *     右边界 sash 就是「拖出展开」的把手，只要右侧有可见且非 locked 的格即显示。
 *   - 两侧都可见且非折叠格 → 两侧均非 locked 才显示（locked 折叠轨不可拖）。
 */
function sashVisible(
  sizes: readonly number[],
  detached: readonly boolean[],
  locked: readonly (number | null)[],
  sashIndex: number,
  collapsed: readonly boolean[] = [],
): boolean {
  const anchorAt = (i: number): boolean => i >= 0 && i < sizes.length && !detached[i] && ((sizes[i] ?? 0) > 0 || (collapsed[i] ?? false))
  if (!anchorAt(sashIndex)) return false
  let b = sashIndex + 1
  while (b < sizes.length && !anchorAt(b)) b++
  if (b >= sizes.length) return false
  // 左邻是折叠格（宽 0 的把手）：右邻可见且非 locked 即显示。
  if (collapsed[sashIndex] ?? false) return locked[b] == null
  if (locked[sashIndex] != null) return false
  // 右侧是折叠格（它自己那条承载把手）→ 本 sash 不显示，避免同位置重复。
  if (collapsed[b] ?? false) return false
  return locked[b] == null
}

/**
 * 渲染一个分支（VSCode SplitView 式绝对定位）：容器 position:relative，每格
 * position:absolute，left/top/width/height 由 JS 沿主轴累加 offset 算出并
 * 直接写 DOM style（不经 setState，避免每格重渲染）。容器尺寸用
 * ResizeObserver 监听（rAF 节流），变化时按 weights 占比重标定（自适应）。
 * sash 位置 = 相邻格边界；相邻有脱出格时该缝隐藏（拖它会改隐藏格 weight，
 * 经比例分配传导到非相邻格，违背「只相邻两格变」）。
 */
function BranchView(props: Omit<GridViewProps, 'root'> & { branch: BranchNode; depth?: number }) {
  const { branch, depth = 0, ...rest } = props
  const containerRef = useRef<HTMLDivElement | null>(null)
  const cellRefs = useRef(new Map<string, HTMLDivElement>())
  const innerRefs = useRef(new Map<string, HTMLDivElement>())
  const sashRefs = useRef(new Map<number, HTMLDivElement>())

  // 折叠 = 运行时脱出（detachedSlots）或持久化关闭（hidden）。两者都折叠为
  // 0 宽、相邻填满；hidden 进持久化（重启保持关闭），detached 是临时的。
  // 注意：直接子可能是嵌套 branch（如 right-col 里的 row(editor,explorer)）——
  // 不能只看 c.type==='leaf' 的 c.hidden，否则 branch 子其内部 leaf 全 hidden 也
  // 判不出，该支仍按 weight 占位、兄弟格（终端/对话区）不铺满。branch 子用
  // 递归判「所有后代 leaf 全隐藏（leaf.hidden 或 detachedSlots）」——2026-08-30
  // 修复：nodeAllHidden 只看 leaf.hidden，detachedSlots（右侧三区域默认隐藏/
  // 浮动窗脱出）不在其内 → right-col 全 detached 也判不出，对话区不铺满空缺。
  const allDetached = (node: GridNode): boolean =>
    node.type === 'leaf'
      ? ((rest.detachedSlots?.has(node.slot) ?? false) || node.hidden === true)
      : node.children.every(allDetached)
  const detached = branch.children.map((c) =>
    c.type === 'leaf'
      ? ((rest.detachedSlots?.has(c.slot) ?? false) || c.hidden === true)
      : allDetached(c))
  // 折叠收起（collapsedSlots）：leaf 锁定为各自 collapsedWidth 的固定宽（非 0），
  // 不参与 weight 分配、两侧 sash 隐藏不可拖。折叠态直接来自本 prop（P2-2：
  // grid.ts 无状态，leafMinSize 经 collapsed 参数取同一份声明值）。
  // lockedSlots（壳层运行时锁定宽，如右侧全隐藏时侧栏锁 300）优先——同一
  // locked 机制，宽度由壳直给。
  const locked = branch.children.map((c) => {
    if (c.type !== 'leaf') return null
    const runtimeLocked = rest.lockedSlots?.get(c.slot)
    if (runtimeLocked !== undefined) return runtimeLocked
    if (!(rest.collapsedSlots?.has(c.slot) ?? false)) return null
    return getSlotMeta(c.slot)?.collapsedWidth ?? null
  })
  // 折叠态（声明 collapsedWidth 且当前在 collapsedSlots 里）——collapsedWidth===0
  // 的是「整列隐藏」，其边界 sash 作为「拖出展开」的把手显示（见 sashVisible
  // 注释）；非 0 的折叠轨（如 56px 图标轨）按原行为两侧 sash 隐藏。
  const collapsed = branch.children.map((c) =>
    c.type === 'leaf'
      && (rest.collapsedSlots?.has(c.slot) ?? false)
      && getSlotMeta(c.slot)?.collapsedWidth === 0)
  // 像素固定宽格（SlotMeta.fixedWidth，仅 row 分支）：宽度恒等于自身 weight，
  // 不参与剩余空间的比例瓜分（见 computeCellSizes 注释）。
  const fixed = branch.direction === 'row'
    ? branch.children.map((c) => {
      if (c.type === 'leaf') return getSlotMeta(c.slot)?.fixedWidth === true
      return c.children.every((d) => d.type === 'leaf' && getSlotMeta(d.slot)?.fixedWidth === true)
    })
    : branch.children.map(() => false)
  // 各格 maxWidth（row 轴上，含 fixed 格）：声明了 maxWidth 的槽位宽度上限
  // （2026-12-18 用户要求会话栏最大 510）。只在 row 轴有意义，其它方向不限。
  const maxs = branch.direction === 'row'
    ? branch.children.map((c) => {
      if (c.type === 'leaf') return getSlotMeta(c.slot)?.maxWidth ?? Infinity
      const m = c.children.map((d) => (d.type === 'leaf' ? getSlotMeta(d.slot)?.maxWidth ?? Infinity : Infinity))
      return c.direction === 'row' ? m.reduce((a, b) => a + b, 0) : m.reduce((a, b) => Math.max(a, b), 0)
    })
    : branch.children.map(() => Infinity)

  // 每次渲染重建的最新 layout 闭包（读最新 branch/detached/locked），供 RO/rAF 调用。
  const layoutRef = useRef<() => void>(() => {})
  layoutRef.current = () => {
    const el = containerRef.current
    if (el === null) return
    const w = el.clientWidth
    const h = el.clientHeight
    if (w <= 0 || h <= 0) return
    const isRow = branch.direction === 'row'
    const span = isRow ? w : h
    // 各子树 min：全 detached 的子树（leaf.hidden 或 detachedSlots）min 取 0——
    // subtreeMinSize 只看 leaf.hidden，detachedSlots（右侧三区域默认隐藏/浮动窗
    // 脱出）不在其内；否则全 detached 支的 min 仍计入 minTotal，兄弟格被「隐形
    // min」顶住无法铺满空缺（2026-08-30：right-col 全隐藏后对话区不填满）。
    const mins = branch.children.map((c, i) => (detached[i] ? 0 : subtreeMinSize(c, isRow, rest.collapsedSlots)))
    const sizes = computeCellSizes(branch.weights, detached, mins, span, locked, fixed, maxs)
    // 顶层 row 的 leafTopOffset：内容格 top 下移、height 相应缩短（绝对定位格
    // 自身仍占满全高，内容格让位）。只作用于 depth=0 的 row 分支。
    const topOffsets = depth === 0 && isRow ? rest.leafTopOffset : undefined
    let offset = 0
    for (let i = 0; i < branch.children.length; i++) {
      const size = sizes[i] ?? 0
      // sash i-1 在 cell i 的左/上边界上。
      if (i > 0) {
        const sash = sashRefs.current.get(i - 1)
        if (sash) {
          // 折叠轨相邻的 sash 隐藏（折叠格宽度锁定不可拖；拖它会改锁定格）。
          // 2026-12-18：单元格 hidden/detached（size=0）夹在两格之间时，两侧的
          // sash 不能跟着消失——否则拖动可见两列之间的分隔条永远拖不动（实测：
          // 默认隐藏的 corum.splitpane 夹在 conversation 与 right-col 之间，导致
          // 两条 sash 全 hidden，整行不可调宽）。判据改为「本 sash 右侧格 i 可见
          // 且左侧存在最近的可见格（跨过隐藏格），两者均非 locked」。
          const show = sashVisible(sizes, detached, locked, i - 1, collapsed)
          sash.style.visibility = show ? 'visible' : 'hidden'
          // 折叠态边界 sash 是展开把手：折叠格宽 0 → offset 落在它右缘（= 相邻
          // 可见格左缘），sash 的 8px 命中区会被容器左缘裁掉一半，故把手整体
          // 右移 4px 贴在内侧。属性供 CSS/测试识别。
          const snapHandle = collapsed[i - 1] ?? false
          if (snapHandle) sash.setAttribute('data-snap-collapsed', '')
          else sash.removeAttribute('data-snap-collapsed')
          if (isRow) {
            sash.style.left = `${snapHandle ? offset : offset - 4}px`
            sash.style.top = '0px'
            sash.style.height = `${h}px`
          } else {
            sash.style.top = `${offset - 4}px`
            sash.style.left = '0px'
            sash.style.width = `${w}px`
          }
        }
      }
      const cell = cellRefs.current.get(branch.children[i].id)
      if (cell) {
        if (size <= 0) {
          cell.style.visibility = 'hidden'
        } else {
          cell.style.visibility = 'visible'
          if (isRow) {
            cell.style.left = `${offset}px`
            cell.style.top = '0px'
            cell.style.width = `${size}px`
            cell.style.height = `${h}px`
            // 内容格让位：top 下移 offset、height 缩短 offset（卡片从标题栏下方开始）。
            const inner = innerRefs.current.get(branch.children[i].id)
            if (inner) {
              const child = branch.children[i]
              const topOff = typeof topOffsets === 'function'
                ? topOffsets(child.type === 'leaf' ? child.slot : null, i, offset)
                : (topOffsets?.[i] ?? 0)
              inner.style.top = `${topOff}px`
              inner.style.height = `${Math.max(0, h - topOff)}px`
            }
          } else {
            cell.style.top = `${offset}px`
            cell.style.left = '0px'
            cell.style.height = `${size}px`
            cell.style.width = `${w}px`
          }
        }
      }
      offset += size
    }
  }

  // 渲染后（paint 前）重排：树 weights / detached / 方向任何变化都立刻反映。
  useLayoutEffect(() => {
    layoutRef.current()
  })

  // 容器尺寸变化（窗口缩放 / 父格重排）→ rAF 节流后按占比重标定 + layout。
  useEffect(() => {
    const el = containerRef.current
    if (el === null) return
    let raf: number | null = null
    const observer = new ResizeObserver(() => {
      raf ??= requestAnimationFrame(() => {
        raf = null
        layoutRef.current()
      })
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
      if (raf !== null) cancelAnimationFrame(raf)
    }
  }, [])

  // sash 拖动：把 px delta 直接当像素转移（weights 就是像素），交给上层改树。
  // 另外做「snap 折叠」判定（2026-12-18）：对可折叠槽位（声明 collapsedWidth，
  // 如侧栏），用本次拖动的**累计目标宽**（拖动开始时的像素宽 + 累计 delta，
  // 不受 min 夹取）与阈值比较；越过 min×0.5 即请求壳折叠整列（VSCode SplitView
  // snap 同款），同时不再把 delta 传给 onResize（避免折叠前把权重压到 min 之后
  // 展开回不到原宽——壳会在展开时恢复 restoreWidth）。
  // 折叠态下，折叠格与相邻可见格之间的 sash 是「展开把手」：向右拖过
  // SNAP_EXPAND_MIN 即请求展开。
  const dragStateRef = useRef<{ sashIndex: number; startWidths: number[]; dx: number; snapDone: boolean } | null>(null)
  const makeSashDrag = (sashIndex: number) => (pxDelta: number) => {
    const st = dragStateRef.current
    if (st === null || st.sashIndex !== sashIndex) {
      dragStateRef.current = { sashIndex, startWidths: branch.children.map(() => 0), dx: 0, snapDone: false }
      return
    }
    st.dx += pxDelta
    if (st.snapDone) return
    // 定位 sash 的有效两侧（跨过隐藏/脱出格，但**保留**折叠格作有效侧——
    // 折叠格宽度 0 但它的边界 sash 就是展开把手）。
    const skip = (i: number): boolean => detached[i] || (locked[i] != null && locked[i] !== 0)
    let l = sashIndex
    while (l >= 0 && skip(l)) l--
    let r = sashIndex + 1
    while (r < branch.children.length && skip(r)) r++
    const leafAt = (i: number): LeafNode | null => (i >= 0 && i < branch.children.length && branch.children[i].type === 'leaf' ? branch.children[i] as LeafNode : null)
    // 只对「可折叠槽位」（声明 collapsedWidth）触发 snap；其它槽位照旧走 onResize。
    for (const side of ['l', 'r'] as const) {
      const idx = side === 'l' ? l : r
      const leaf = leafAt(idx)
      if (leaf === null || !isCollapsibleSlot(leaf.slot)) continue
      const collapsed = rest.collapsedSlots?.has(leaf.slot) ?? false
      if (collapsed) {
        // 折叠态展开把手：向展开方向拖（折叠格在左 → dx>0；在右 → dx<0）。
        const expandDir = side === 'l' ? 1 : -1
        if (st.dx * expandDir >= SNAP_EXPAND_MIN && rest.onSnapExpand) {
          st.snapDone = true
          rest.onSnapExpand(leaf.slot)
          return
        }
        continue
      }
      // 展开态：目标宽 = 拖动起始宽 + 该格随鼠标位移的宽度变化（左格跟随 dx，
      // 右格反向 -dx）。dx 自带符号，不再额外乘方向。
      const deltaSize = side === 'l' ? st.dx : -st.dx
      const baseWidth = st.startWidths[idx] ?? 0
      const target = baseWidth + deltaSize
      if (shouldSnapCollapse(leaf.slot, target) && rest.onSnapCollapse) {
        st.snapDone = true
        rest.onSnapCollapse(leaf.slot, baseWidth)
        return
      }
    }
    rest.onResize(branch.id, sashIndex, pxDelta)
  }
  // 拖动开始时快照各格当前像素宽（用于累计目标宽与恢复原宽）。
  const onSashDragStart = (sashIndex: number): void => {
    const widths = branch.children.map((c, i) => {
      const cell = cellRefs.current.get(c.id)
      return cell ? cell.getBoundingClientRect().width : 0
    })
    dragStateRef.current = { sashIndex, startWidths: widths, dx: 0, snapDone: false }
  }
  const onSashDragEnd = (): void => {
    dragStateRef.current = null
  }

  const cells: ReactNode[] = []
  branch.children.forEach((child, i) => {
    if (i > 0) {
      const sashIndex = i - 1
      cells.push(
        <Sash
          key={`sash-${i}`}
          ref={(el) => {
            if (el) sashRefs.current.set(sashIndex, el)
            else sashRefs.current.delete(sashIndex)
          }}
          direction={branch.direction}
          onDrag={makeSashDrag(sashIndex)}
          onDragStart={() => { onSashDragStart(sashIndex) }}
          onDragEnd={onSashDragEnd}
        />,
      )
    }
    cells.push(
      <div
        key={child.id}
        ref={(el) => {
          if (el) cellRefs.current.set(child.id, el)
          else cellRefs.current.delete(child.id)
        }}
        className={css.branchCell}
        data-detached={detached[i] || undefined}
      >
        <div
          ref={(el) => {
            if (el) innerRefs.current.set(child.id, el)
            else innerRefs.current.delete(child.id)
          }}
          className={css.branchInner}
        >
          {detached[i] ? null : <NodeView {...rest} root={child} node={child} depth={depth + 1} />}
        </div>
      </div>,
    )
  })

  return (
    <div
      ref={containerRef}
      className={branch.direction === 'row' ? css.branchRow : css.branchColumn}
      data-branch={branch.id}
      data-direction={branch.direction}
    >
      {cells}
    </div>
  )
}

/** 顶层 GridView：网格 + 浮动窗拖回的实时插入预览。 */
export function GridView(props: GridViewProps) {
  const gridRef = useRef<HTMLDivElement | null>(null)
  // 浮动窗拖回预览：{x, y} 相对网格左上角；dragging=false 时清除。
  const [preview, setPreview] = useState<{ x: number; y: number } | null>(null)

  useEffect(() => {
    const bridge = (window as unknown as { corumDesktop?: { onFloatingDrag?: (cb: (p: { dragging: boolean; x?: number; y?: number }) => void) => () => void } }).corumDesktop
    if (bridge?.onFloatingDrag === undefined) return
    return bridge.onFloatingDrag((p) => {
      const grid = gridRef.current
      if (grid === null) return
      if (!p.dragging || p.x === undefined || p.y === undefined) {
        setPreview(null)
        return
      }
      // p.x/p.y 是相对主窗口左上角的屏幕坐标；换算成相对网格的坐标。
      const r = grid.getBoundingClientRect()
      setPreview({ x: p.x - r.left, y: p.y - r.top })
    })
  }, [])

  // 命中的窗格 + zone：从预览坐标向下找 leaf，再按相对位置判 zone。
  const previewTarget = preview === null ? null : (() => {
    const grid = gridRef.current
    if (grid === null) return null
    const r = grid.getBoundingClientRect()
    const el = document.elementFromPoint(r.left + preview.x, r.top + preview.y)
    // LeafView 根同时带 data-slot 与 draggable（RegionCard 的 data-slot 在内层、无
    // draggable），用「draggable 的网格叶子」精确命中，避免双条件选择器落空。
    const leafEl = el?.closest('[data-slot][draggable="true"]') as HTMLElement | null
    if (leafEl == null) return null
    const lr = leafEl.getBoundingClientRect()
    const fx = (r.left + preview.x - lr.left) / lr.width
    const fy = (r.top + preview.y - lr.top) / lr.height
    const EDGE = 0.25
    const zone = fx < EDGE ? 'left' : fx > 1 - EDGE ? 'right' : fy < EDGE ? 'top' : fy > 1 - EDGE ? 'bottom' : 'center'
    // 预览块的几何：zone 覆盖 leaf 的一半，center 覆盖全部（相对网格坐标）。
    let rect: { left: number; top: number; width: number; height: number }
    const relLeft = lr.left - r.left
    const relTop = lr.top - r.top
    if (zone === 'left') rect = { left: relLeft, top: relTop, width: lr.width / 2, height: lr.height }
    else if (zone === 'right') rect = { left: relLeft + lr.width / 2, top: relTop, width: lr.width / 2, height: lr.height }
    else if (zone === 'top') rect = { left: relLeft, top: relTop, width: lr.width, height: lr.height / 2 }
    else if (zone === 'bottom') rect = { left: relLeft, top: relTop + lr.height / 2, width: lr.width, height: lr.height / 2 }
    else rect = { left: relLeft, top: relTop, width: lr.width, height: lr.height }
    return { rect, zone }
  })()

  return (
    <div className={css.grid} ref={gridRef} style={{ position: 'relative' }}>
      <NodeView {...props} node={props.root} />
      {previewTarget !== null && (
        <div
          className={css.dockPreview}
          data-zone={previewTarget.zone}
          style={{
            left: previewTarget.rect.left,
            top: previewTarget.rect.top,
            width: previewTarget.rect.width,
            height: previewTarget.rect.height,
          }}
          aria-hidden="true"
        />
      )}
    </div>
  )
}
