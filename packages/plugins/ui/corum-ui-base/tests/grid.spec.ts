/**
 * P2-2（.dbg/event-bus-audit-2026-09.md）：折叠态从 grid.ts 的模块级 Set 改为
 * 显式参数后，grid 数学（leafMinSize / subtreeMinSize / rescaleGrid / resizeBranch）
 * 必须继续按 collapsedWidth 处理折叠叶子。本 spec 钉死这条链路。
 */
import { describe, expect, it } from 'vitest'
import {
  leafNode, loadGrid, registerSlot, rescaleGrid, resizeBranch, rowBranch, subtreeMinSize,
  isCollapsibleSlot, slotMinWidth, slotMaxWidth, shouldSnapCollapse, leafWeight, setLeafWeight,
  type GridNode,
} from '../src/client/grid.ts'

// 折叠态槽位声明（56px 图标轨）。
registerSlot('spec.sidebar', { label: '侧栏', defaultWeight: 300, minWidth: 300, collapsedWidth: 56 })
registerSlot('spec.main', { label: '主区', defaultWeight: 500, minWidth: 400 })
registerSlot('spec.other', { label: '其它', defaultWeight: 200, minWidth: 100 })

const COLLAPSED: ReadonlySet<string> = new Set(['spec.sidebar'])
const NONE: ReadonlySet<string> = new Set()

function tree(): GridNode {
  return rowBranch([leafNode('spec.sidebar'), leafNode('spec.main'), leafNode('spec.other')], [300, 500, 200])
}

describe('subtreeMinSize — 折叠态取 collapsedWidth', () => {
  it('未折叠 → 声明 minWidth', () => {
    expect(subtreeMinSize(leafNode('spec.sidebar'), true, NONE)).toBe(300)
  })

  it('折叠 → collapsedWidth（row 轴）', () => {
    expect(subtreeMinSize(leafNode('spec.sidebar'), true, COLLAPSED)).toBe(56)
  })

  it('column 轴不受折叠影响（折叠只收宽）', () => {
    expect(subtreeMinSize(leafNode('spec.sidebar'), false, COLLAPSED)).toBe(200 /* 无 minHeight → 兜底 */)
  })

  it('缺省 collapsed 参数 = 未折叠', () => {
    expect(subtreeMinSize(leafNode('spec.sidebar'), true)).toBe(300)
  })
})

describe('rescaleGrid — 窗口缩放时折叠叶子按折叠宽让位', () => {
  // 语义说明：折叠叶子的**渲染宽**由 GridView 的 lockedSlots 固定为 collapsedWidth
  // （见 GridView.computeCellSizes）；grid 数学里 collapsedWidth 是该叶子的 min，
  // 作用是让它在缩放/sash 传导中不再按展开 min(300) 占位。故这里断言
  // 「≥56 且 <300，且比未折叠时更窄」，而不是恒等于 56。
  it('折叠态 + 窄窗口：折叠叶子权重 ≥56 且 < 展开 min(300)', () => {
    const next = rescaleGrid(tree(), 700, 800, COLLAPSED)
    const branch = next.type === 'branch' ? next : null
    const w0 = branch?.weights[0] ?? 0
    expect(w0).toBeGreaterThanOrEqual(56)
    expect(w0).toBeLessThan(300)
  })

  it('折叠比未折叠让出更多宽度', () => {
    const collapsed = rescaleGrid(tree(), 700, 800, COLLAPSED)
    const plain = rescaleGrid(tree(), 700, 800, NONE)
    const cw = collapsed.type === 'branch' ? collapsed.weights[0] : 0
    const pw = plain.type === 'branch' ? plain.weights[0] : 0
    expect(cw).toBeLessThan(pw)
  })
})

describe('resizeBranch — sash 拖拽时折叠叶子不被压过/拉过折叠宽', () => {
  it('折叠叶子在 min 夹取下保持 56（向左拖到底）', () => {
    const root = tree()
    const branchId = root.type === 'branch' ? root.id : ''
    const next = resizeBranch(root, branchId, 0, -10_000, undefined, COLLAPSED)
    const branch = next.type === 'branch' ? next : null
    expect(branch?.weights[0]).toBeGreaterThanOrEqual(56)
  })
})

// 2026-12-18：隐藏/脱出格（leaf.hidden 或运行时 detachedSlots）夹在中间时，
// 可见两列之间的 sash 必须仍可拖——跨过隐藏格找有效两侧，delta 不落在隐藏格上。
describe('resizeBranch — 跨过隐藏/脱出格找有效两侧', () => {
  registerSlot('spec.hidden', { label: '隐藏格', defaultWeight: 400, minWidth: 50 })
  function rowWithHidden(): GridNode {
    return rowBranch(
      [leafNode('spec.main'), leafNode('spec.other'), leafNode('spec.hidden')],
      [500, 300, 400],
    )
  }
  it('拖 sash0 时 delta 不落在中间隐藏格上', () => {
    const root = rowWithHidden()
    const branchId = root.type === 'branch' ? root.id : ''
    const next = resizeBranch(root, branchId, 0, 50, undefined, NONE, new Set(['spec.hidden']))
    const branch = next.type === 'branch' ? next : null
    expect(branch?.weights[0]).toBe(550)
    expect(branch?.weights[1]).toBe(250)
  })
  it('被隐藏格夹在中间的两条 sash：从右侧可见格跨过去也能拖', () => {
    const root = rowWithHidden()
    const branchId = root.type === 'branch' ? root.id : ''
    // sash1 在 other 与 hidden 之间；hidden 是最后一格，无右侧可见格 → 不动
    const noop = resizeBranch(root, branchId, 1, 50, undefined, NONE, new Set(['spec.hidden']))
    const nb = noop.type === 'branch' ? noop : null
    expect(nb?.weights[0]).toBe(500)
  })
  it('隐藏格自身的 weight 不被改动', () => {
    const root = rowWithHidden()
    const branchId = root.type === 'branch' ? root.id : ''
    const next = resizeBranch(root, branchId, 0, 50, undefined, NONE, new Set(['spec.hidden']))
    const branch = next.type === 'branch' ? next : null
    expect(branch?.weights[2]).toBe(400)
  })
})

// 2026-12-18：rescaleGrid 不把隐藏/脱出格算进权重分配——旧实现把隐藏格的
// weight 也算进 total，可见格被压到自己 min 以下（sash 无余量、整列拖不动）。
describe('rescaleGrid — 隐藏/脱出格不占权重份额', () => {
  registerSlot('spec.colEditor', { label: '列编辑', defaultWeight: 700, minHeight: 200 })
  registerSlot('spec.colHidden', { label: '列隐藏', defaultWeight: 260, minHeight: 200 })
  registerSlot('spec.colPanel', { label: '列面板', defaultWeight: 227, minHeight: 227 })
  function colTree(): GridNode {
    return {
      type: 'branch', id: 'col-1', direction: 'column',
      children: [leafNode('spec.colEditor'), leafNode('spec.colHidden'), leafNode('spec.colPanel')],
      weights: [198, 198, 227],
    }
  }
  it('隐藏格不参与分配：可见两格之和 = 容器高', () => {
    const next = rescaleGrid(colTree(), 800, 900, NONE, new Set(['spec.colHidden']))
    const b = next.type === 'branch' ? next : null
    expect(Math.round((b?.weights[0] ?? 0) + (b?.weights[2] ?? 0))).toBe(900)
  })
  it('可见格不被压到 min 以下（有后续 sash 拖动余量）', () => {
    const next = rescaleGrid(colTree(), 800, 900, NONE, new Set(['spec.colHidden']))
    const b = next.type === 'branch' ? next : null
    expect(b?.weights[0]).toBeGreaterThanOrEqual(200)
    expect(b?.weights[2]).toBeGreaterThanOrEqual(227)
  })
  it('隐藏格旧 weight 原样保留（重新显示时再参与归一）', () => {
    const next = rescaleGrid(colTree(), 800, 900, NONE, new Set(['spec.colHidden']))
    const b = next.type === 'branch' ? next : null
    expect(b?.weights[1]).toBe(198)
  })
  it('隐藏格恢复可见后重新参与分配（总和仍 = 容器高）', () => {
    const next = rescaleGrid(colTree(), 800, 900, NONE, new Set())
    const b = next.type === 'branch' ? next : null
    const sum = (b?.weights ?? []).reduce((a, w) => a + w, 0)
    expect(Math.round(sum)).toBe(900)
  })
})

// 2026-12-18：loadGrid 不再用「顶层 row 槽序必须与默认一致」的签名守卫——用户
// 拖拽重排（交换顶层两格 / split 到另一格边上）会改变顶层槽序，旧守卫会让布局
// 在刷新后整树回退默认。本组钉住「顶层改序的持久化布局必须原样加载」。
describe('loadGrid — 拖拽重排后的顶层布局刷新仍保留', () => {
  const KEY = 'spec.grid.reordered'
  function withStorage(raw: string | null, fn: () => void): void {
    const store = new Map<string, string>()
    if (raw !== null) store.set(KEY, raw)
    const prev = (globalThis as { localStorage?: unknown }).localStorage
    ;(globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v) },
      removeItem: (k: string) => { store.delete(k) },
    }
    try { fn() } finally { (globalThis as { localStorage?: unknown }).localStorage = prev }
  }
  it('顶层交换（main ↔ other）的布局不被废弃回默认', () => {
    // 默认 = row[main, other]；持久化的被换成 row[other, main]（用户中心交换后）
    const persisted = JSON.stringify({
      t: 'b', d: 'row', c: [{ t: 'l', slot: 'spec.other' }, { t: 'l', slot: 'spec.main' }],
      w: [200, 500],
    })
    withStorage(persisted, () => {
      const root = loadGrid(() => rowBranch([leafNode('spec.main'), leafNode('spec.other')], [500, 200]), KEY)
      const b = root.type === 'branch' ? root : null
      expect(b?.children.map(c => (c.type === 'leaf' ? c.slot : '?'))).toEqual(['spec.other', 'spec.main'])
    })
  })
  it('无持久化时回退默认', () => {
    withStorage(null, () => {
      const root = loadGrid(() => rowBranch([leafNode('spec.main'), leafNode('spec.other')], [500, 200]), KEY)
      const b = root.type === 'branch' ? root : null
      expect(b?.children.map(c => (c.type === 'leaf' ? c.slot : '?'))).toEqual(['spec.main', 'spec.other'])
    })
  })
})

// 2026-12-18：侧栏开放左右拖拽 + 拖过最小阈值自动折叠整列（用户确认方案）。
// 这里钉住 grid 数学侧的三条：fixedWidth 不随比例拉伸、可折叠槽位判定、
// snap 阈值 = minWidth × 0.5、展开恢复重量（setLeafWeight / leafWeight）。
describe('sidebar drag — fixedWidth / snap 折叠阈值 / 重量读写', () => {
  registerSlot('spec.fixedSidebar', { label: '固定侧栏', defaultWeight: 244, minWidth: 240, collapsedWidth: 0, fixedWidth: true })
  registerSlot('spec.stretchMain', { label: '伸缩主区', defaultWeight: 509, minWidth: 360 })
  function fixedRow(): GridNode {
    return rowBranch([leafNode('spec.fixedSidebar'), leafNode('spec.stretchMain')], [244, 509])
  }
  it('rescaleGrid：fixedWidth 槽 weight 不随容器缩放改变，差额归伸缩格', () => {
    const next = rescaleGrid(fixedRow(), 1200, 900)
    const b = next.type === 'branch' ? next : null
    expect(Math.round(b?.weights[0] ?? 0)).toBe(244)
    expect(Math.round((b?.weights[0] ?? 0) + (b?.weights[1] ?? 0))).toBe(1200)
  })
  it('rescaleGrid：窗口变化后固定宽格仍保持像素宽', () => {
    const a = rescaleGrid(fixedRow(), 1200, 900)
    const b = rescaleGrid(a, 1600, 900)
    const br = b.type === 'branch' ? b : null
    expect(Math.round(br?.weights[0] ?? 0)).toBe(244)
  })
  it('isCollapsibleSlot / slotMinWidth：声明了 collapsedWidth 的槽可折叠，min 取 minWidth', () => {
    expect(isCollapsibleSlot('spec.fixedSidebar')).toBe(true)
    expect(isCollapsibleSlot('spec.stretchMain')).toBe(false)
    expect(slotMinWidth('spec.fixedSidebar')).toBe(240)
  })
  it('shouldSnapCollapse：目标宽 <= min×0.5 才触发，不可折叠槽恒 false', () => {
    expect(shouldSnapCollapse('spec.fixedSidebar', 120)).toBe(true)
    expect(shouldSnapCollapse('spec.fixedSidebar', 121)).toBe(false)
    expect(shouldSnapCollapse('spec.fixedSidebar', 300)).toBe(false)
    expect(shouldSnapCollapse('spec.stretchMain', 10)).toBe(false)
  })
  it('leafWeight / setLeafWeight：读写某槽在父分支里的像素权重', () => {
    const root = fixedRow()
    expect(leafWeight(root, 'spec.fixedSidebar')).toBe(244)
    const next = setLeafWeight(root, 'spec.fixedSidebar', 344)
    expect(leafWeight(next, 'spec.fixedSidebar')).toBe(344)
    // 原树不被就地改写（clone 语义）
    expect(leafWeight(root, 'spec.fixedSidebar')).toBe(244)
  })
  it('setLeafWeight：不在树里的槽原样返回（不改引用）', () => {
    const root = fixedRow()
    expect(setLeafWeight(root, 'spec.unknown', 500)).toBe(root)
  })
})

// 2026-12-18：用户要求会话栏最大宽度 510。maxWidth 在 resizeBranch（增长侧
// 夹住）、rescaleGrid（fixed 格及普通格夹住）、setLeafWeight（恢复原宽也夹）
// 三处生效。
describe('maxWidth — 会话栏上限 510', () => {
  registerSlot('spec.maxSidebar', { label: '上限侧栏', defaultWeight: 244, minWidth: 240, maxWidth: 510, collapsedWidth: 0, fixedWidth: true })
  registerSlot('spec.maxMain', { label: '上限主区', defaultWeight: 1402, minWidth: 360 })
  function maxRow(): GridNode {
    return rowBranch([leafNode('spec.maxSidebar'), leafNode('spec.maxMain')], [244, 1402])
  }
  it('slotMaxWidth：声明了返回上限，未声明为 Infinity', () => {
    expect(slotMaxWidth('spec.maxSidebar')).toBe(510)
    expect(slotMaxWidth('spec.maxMain')).toBe(Infinity)
  })
  it('resizeBranch：向右拖到超过上限时侧栏停在 510（不放行）', () => {
    const root = maxRow()
    const branchId = root.type === 'branch' ? root.id : ''
    // 一次拖 1000px（远超 244→510 的 266px）：侧栏应封顶 510，主区让出 266。
    const next = resizeBranch(root, branchId, 0, 1000)
    const b = next.type === 'branch' ? next : null
    expect(Math.round(b?.weights[0] ?? 0)).toBe(510)
    expect(Math.round(b?.weights[1] ?? 0)).toBe(1402 - (510 - 244))
    expect(Math.round((b?.weights ?? []).reduce((a, w) => a + w, 0))).toBe(244 + 1402)
  })
  it('resizeBranch：未超上限时照常增长（拖 100px → 344）', () => {
    const root = maxRow()
    const branchId = root.type === 'branch' ? root.id : ''
    const next = resizeBranch(root, branchId, 0, 100)
    const b = next.type === 'branch' ? next : null
    expect(Math.round(b?.weights[0] ?? 0)).toBe(344)
  })
  it('rescaleGrid：持久化里超过上限的固定宽被夹到 510', () => {
    const root = rowBranch([leafNode('spec.maxSidebar'), leafNode('spec.maxMain')], [600, 509])
    const next = rescaleGrid(root, 1200, 900)
    const b = next.type === 'branch' ? next : null
    expect(Math.round(b?.weights[0] ?? 0)).toBe(510)
  })
  it('setLeafWeight：写超上限被夹到 510', () => {
    const root = maxRow()
    const next = setLeafWeight(root, 'spec.maxSidebar', 999)
    expect(leafWeight(next, 'spec.maxSidebar')).toBe(510)
  })
  it('setLeafWeight：写下限以下被夹到 minWidth（240）', () => {
    const root = maxRow()
    const next = setLeafWeight(root, 'spec.maxSidebar', 10)
    expect(leafWeight(next, 'spec.maxSidebar')).toBe(240)
  })
})
