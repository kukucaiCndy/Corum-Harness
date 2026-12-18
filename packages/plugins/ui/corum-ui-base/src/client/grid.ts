/**
 * GridView 布局树 —— VSCode editor-group 式自由二维网格的数据模型。
 *
 * 布局是一棵分割树：
 *   - Leaf：一个模块窗格（持有 slotKey，渲染对应槽位内容）。
 *   - Branch：一个水平(row)或垂直(column) split，含若干子节点 + 各子节点
 *     占比 weight（相对份额，渲染时换算成 px/fr），子节点间是 sash。
 *
 * 本包（shell-base）只提供通用机制：树类型 + 全部树操作 + 槽位注册表 +
 * 构造 helper（leafNode/rowBranch/columnBranch）+ 持久化（key 可配）。
 * 不含任何内置槽位与默认布局——子壳用 registerSlot() 注册自己的槽位、
 * 用构造 helper 写字面量布局树作为初始布局。
 *
 * 这棵树是唯一事实源，持久化到 localStorage（尺寸份额 + 结构）。
 */

/**
 * 可进网格的槽位 key。泛型槽域：默认 `string`（运行时动态注册，行为与历史
 * 完全一致）；子壳可用字面量联合实例化（如 ide-shell 的 IdeGridSlot）让
 * registerSlot 等定义处获得拼写/重命名的编译期保障。纯类型层——本文件保持
 * cordis-free（零 import），运行时零变化；树结构 GridNode 仍是 string 槽域
 * （运行时本就可容纳动态注册的任意槽，不做静态收窄）。
 */
export type GridSlot<T extends string = string> = T

/** 槽位元数据：显示名 + 默认权重 + 区域最小尺寸（可选）。 */
export interface SlotMeta {
  label: string
  defaultWeight: number
  /**
   * 区域最小宽度（px）：叶子落在 row 分支（左右并排）时，sash 拖拽收窄的
   * 下限。不声明时用 SLOT_FALLBACK_MIN_WIDTH 兜底，保证基本浏览体验。
   */
  minWidth?: number
  /**
   * 区域最大宽度（px）：叶子落在 row 分支时，sash 拖动 / 布局给该格宽度的
   * 上限（2026-12-18 用户要求会话栏最大 510）。缺省无上限。
   */
  maxWidth?: number
  /** 区域最小高度（px）：叶子落在 column 分支（上下叠放）时的下限；缺省 SLOT_FALLBACK_MIN_HEIGHT。 */
  minHeight?: number
  /**
   * 钉住（pinned）：该槽位的 leaf 在网格中位置/归属固定，不参与自由组合——
   * 不可被 drop 拖走（作 source）、不可被拖入 split/swap（作 target）、不可被
   * 摘除。用于 IDE 侧栏这类「位置固定、其余区域自由组合」的壳。sash 拖拽不
   * 受此限（它只调相邻权重、不移动 leaf 位置；钉住叶独立成列后天然不被其它
   * sash 影响）。缺省 false（全部区域自由组合）。
   */
  pinned?: boolean
  /**
   * 折叠宽（px）：该槽位可被「折叠收起」为一条窄轨（如 IDE 侧栏收成 56px
   * 图标轨）。声明后 GridView 经 `collapsedSlots` 运行时状态把它渲染成此固定
   * 宽（不参与 weight 分配、不可 sash 拖），同时 subtreeMinSize 在折叠态取此值
   * （替代 minWidth——窗口自适应不会把它拉回展开宽）。缺省不可折叠。
   */
  collapsedWidth?: number
  /**
   * 像素固定宽（2026-12-18）：该槽位在 row 分支里**宽度恒等于自身 weight（像素）
   * ，不参与「剩余空间按权重比例瓜分」**——隐藏邻格 / 窗口缩放时不会被按比例
   * 拉宽或压窄（IDE 侧栏的观感）；但 sash 拖动仍可改它的 weight（区别于
   * `lockedSlots` 的完全锁死：那会让两侧 sash 隐藏不可拖）。缺省 false。
   */
  fixedWidth?: boolean
  /**
   * 可见性（C1 插件自声明槽）：
   *   - 'fixed'   —— 壳/专职插件固定占位的槽（侧栏/对话区/编辑器…），不进
   *                 「添加区域」面板与插件中心视图管理；
   *   - 'addable' —— 用户可经「添加区域」/视图管理自由拖入网格（缺省值，
   *                 与历史行为一致）；
   *   - 'hidden'  —— 无独立 UI 的插件（纯服务/壳自身/测试占位），注册表只
   *                 记录、任何清单都不展示。
   * 缺省 'addable'（历史 registerSlot 不带本字段即自动可添加）。
   */
  visibility?: 'fixed' | 'addable' | 'hidden'
}

/**
 * 槽位注册表面（C1：cordis 服务跨 bundle 单例载体）。
 *
 * 壳（corum-ide-ui）把实现本接口的实例经 `ctx.reflect.provide('slotRegistry')`
 * 注册为 cordis 服务——实例唯一性由 root context `reflect.store` 保证，与各
 * bundle 的模块实例无关（实证 `.dbg/cordis-singleton-probe.md`），故任何插件
 * 在自己 bundle 里调 registerSlot()，壳的 bundle 立即可见。
 *
 * 本文件保持 cordis-free（纯库纪律）：接口为结构类型，无任何 cordis import。
 */
export interface SlotRegistryFace {
  register<T extends string = string>(key: T, meta: SlotMeta): void
  getMeta(key: string): SlotMeta | undefined
  getAll(): string[]
}

/**
 * 注册表后端解析（C1 关键设计——模块顶层时序解耦）。
 *
 * 背景：cordis 插件的**模块顶层**在「加载依赖图」阶段执行（此时壳的 apply
 * 尚未跑、服务未 provide），**apply** 才在「激活」阶段执行。ide-layout.ts
 * 的内建槽注册在模块顶层，若用「模块级 backend 变量 + bind 后直读」会把
 * 顶层注册永久锁进 fallback Map（bind 时 backend 还是 null，之后不再重判）。
 *
 * 解法：后端解析推迟到**每次调用时**——
 *   1. 首选 window.__corumSlotRegistry（壳 apply 提供的一次性桥）。
 *      **这是合法的 window 挂载**（written once, read-only，规范 §1 例外，与
 *      window.corumDesktop / __DSH_BOOT__ 同类），**不是红线 1 禁止的「可变
 *      共享状态挂 window」**——本文件是 cordis-free 纯库（零 cordis import，
 *      被 tsdown 内联进每个 bundle），无法 inject/ctx.get，window 桥是它拿到
 *      壳 `ctx.slotRegistry` 服务实例的**唯一通道**。删除它会让 registerSlot
 *      锁进各 bundle 自己的 fallback Map，slotRegistry 跨 bundle 单例立刻退化
 *      为按 bundle 拆分（回到 C1 之前）。2026-09 统一事件中心二期复核：保留。
 *   2. 桥未挂（无壳组合 / 壳 apply 前的顶层调用）落模块级 fallback Map；
 *   3. 壳 apply 在 provide 后调用 drainPendingSlots() 把 fallback 里的早期
 *      注册合并进服务，保证「顶层早于 apply」的注册最终汇聚到同一实例。
 */
const REGISTRY_BRIDGE_KEY = '__corumSlotRegistry'

function resolveBackend(): SlotRegistryFace | null {
  if (typeof window === 'undefined') return null
  return (window as unknown as Record<string, SlotRegistryFace | undefined>)[REGISTRY_BRIDGE_KEY] ?? null
}

/** 模块级 fallback 注册表（服务桥未挂时的暂存 + 无壳组合的永久载体）。 */
const slotRegistry = new Map<string, SlotMeta>()

/**
 * 把 fallback 里的早期注册合并进服务（壳 apply 提供桥后调一次）。
 * 合并后清空 fallback，之后所有读写直达服务。
 */
export function drainPendingSlots(face: SlotRegistryFace): void {
  for (const [key, meta] of slotRegistry) face.register(key, meta)
  slotRegistry.clear()
}

/** 注册一个槽位（重复注册覆盖旧元数据）。泛型 T 让子壳把注册 key 收窄进
 *  自己的字面量槽域（拼错即编译错，B2）；缺省 string 与历史一致。
 *  写路径每次调用时解析：桥已挂直达服务（跨 bundle 单例）；未挂暂存
 *  fallback（壳 apply 时 drain 合并）。 */
export function registerSlot<T extends string = string>(key: T, meta: SlotMeta): void {
  const backend = resolveBackend()
  if (backend !== null) { backend.register(key, meta); return }
  slotRegistry.set(key, meta)
}

/** 查询某槽位的元数据。 */
export function getSlotMeta(key: string): SlotMeta | undefined {
  const backend = resolveBackend()
  if (backend !== null) return backend.getMeta(key)
  return slotRegistry.get(key)
}

/** 该槽位是否被钉住（位置/归属固定，不参与 drop 自由组合）。 */
export function isPinnedSlot(key: string): boolean {
  return getSlotMeta(key)?.pinned === true
}

/**
 * 折叠态的空集缺省（调用方不传 collapsed 时用）。
 *
 * P2-2（2026-09-09，.dbg/event-bus-audit-2026-09.md）：原实现在本模块持有一个
 * 模块级可变 `collapsedSlots` Set（`setSlotCollapsed` 写 / `leafMinSize` 读）。
 * ui-base 是**被各 bundle 内联的纯库**——同一份源码在每个 bundle 各有一份模块
 * 实例，Set 因此按 bundle 分裂（与 `__corumSidebarMode` 同型风险，当时靠
 * 「写读同 bundle」幸存）。现改为**显式参数**：折叠态由壳（AppFrame 的
 * sidebarCollapsed）持有并传入 grid 数学与 GridView，本模块不再有任何可变状态。
 */
const EMPTY_COLLAPSED: ReadonlySet<string> = new Set()

/** 列出所有已注册的槽位 key（有序）。 */
export function getAllRegisteredSlots(): string[] {
  const backend = resolveBackend()
  if (backend !== null) return backend.getAll()
  return [...slotRegistry.keys()]
}

/** 未声明 minWidth 的槽位在 row 分支里的最小宽度兜底（px）——保证基本浏览与交互。 */
export const SLOT_FALLBACK_MIN_WIDTH = 200

/** 未声明 minHeight 的槽位在 column 分支里的最小高度兜底（px）——与宽度兜底同为 200 正方形。 */
export const SLOT_FALLBACK_MIN_HEIGHT = 200

/** 叶子在指定轴上的最小尺寸：折叠态取 collapsedWidth；否则 SlotMeta 声明优先，缺省走兜底。 */
function leafMinSize(slot: GridSlot, isRow: boolean, collapsed: ReadonlySet<string>): number {
  const meta = getSlotMeta(slot)
  // 折叠态（仅 row 轴的宽度方向生效——折叠收的是宽）：min 取折叠宽，
  // 窗口自适应 rescaleGrid 不会把它拉回展开宽。
  if (isRow && collapsed.has(slot) && meta?.collapsedWidth !== undefined) {
    return meta.collapsedWidth
  }
  const declared = isRow ? meta?.minWidth : meta?.minHeight
  return declared ?? (isRow ? SLOT_FALLBACK_MIN_WIDTH : SLOT_FALLBACK_MIN_HEIGHT)
}

/**
 * 折叠触发阈值（px）：可折叠的槽位在 sash 拖动中宽度降到 `leafMinSize *
 * SNAP_COLLAPSE_RATIO` 以下即自动折叠整列（VSCode SplitView 的 `snap` 同款：
 * 拖过最小宽的一半就吸附收起）。折叠态的边界 sash 向右拖过
 * `SNAP_EXPAND_MIN` 即请求展开。
 */
export const SNAP_COLLAPSE_RATIO = 0.5
/** 折叠态边界 sash 向右拖过多少 px 即触发展开。 */
export const SNAP_EXPAND_MIN = 8

/** 槽位是否「可折叠」（声明了 collapsedWidth）。 */
export function isCollapsibleSlot(slot: GridSlot): boolean {
  return getSlotMeta(slot)?.collapsedWidth !== undefined
}

/** 节点是否像素固定宽（SlotMeta.fixedWidth；branch 看所有叶子都固定宽）。 */
function isFixedWidthNode(node: GridNode): boolean {
  if (node.type === 'leaf') return getSlotMeta(node.slot)?.fixedWidth === true
  return node.children.every(isFixedWidthNode)
}

/** 槽位在 row 轴上的最小宽（px）——折叠阈值的基准（缺省走兜底）。 */
export function slotMinWidth(slot: GridSlot): number {
  return leafMinSize(slot, true, EMPTY_COLLAPSED)
}

/** 槽位在 row 轴上的最大宽（px）——未声明 maxWidth 时为 Infinity（无上限）。 */
export function slotMaxWidth(slot: GridSlot): number {
  return getSlotMeta(slot)?.maxWidth ?? Infinity
}

/** 子树的 maxWidth（同轴分支求和、正交分支取最大；叶未声明为 Infinity）。 */
function subtreeMaxWidth(node: GridNode, isRow: boolean): number {
  if (node.type === 'leaf') return slotMaxWidth(node.slot)
  const mx = node.children.map(c => subtreeMaxWidth(c, isRow))
  return node.direction === (isRow ? 'row' : 'column')
    ? mx.reduce((a, b) => a + b, 0)
    : mx.reduce((a, b) => Math.max(a, b), 0)
}

/**
 * 拖动中该槽位的目标宽是否已越过折叠阈值（应自动折叠整列）。判据是 VSCode
 * SplitView 的 snap：可折叠槽位宽 < `minWidth * SNAP_COLLAPSE_RATIO`。不可折叠
 * 的槽位恒 false。
 */
export function shouldSnapCollapse(slot: GridSlot, targetWidth: number): boolean {
  return isCollapsibleSlot(slot) && targetWidth <= slotMinWidth(slot) * SNAP_COLLAPSE_RATIO
}

/**
 * 叶子在父分支里的当前权重（px，weights 即目标像素）。
 * 不在树里/根 leaf（无父）时返回 null。
 */
export function leafWeight(root: GridNode, slot: GridSlot): number | null {
  const leaf = findLeafBySlot(root, slot)
  if (leaf === null) return null
  const loc = findNode(root, leaf.id)
  if (loc === null || loc.parent === null) return null
  return loc.parent.weights[loc.index] ?? null
}

/**
 * 把某槽位叶子的权重写成 `weight`（px）。用于折叠态展开恢复原宽、或拖动折叠
 * 时把权重写回折叠前的值（权重即像素，见 grid.ts 单位约定）。返回新树；
 * 叶子不在树里/根 leaf 时原样返回（不改引用）。
 */
export function setLeafWeight(root: GridNode, slot: GridSlot, weight: number): GridNode {
  const leaf = findLeafBySlot(root, slot)
  if (leaf === null) return root
  const loc = findNode(root, leaf.id)
  if (loc === null || loc.parent === null) return root
  const tree = cloneNode(root)
  const after = findNode(tree, leaf.id)
  if (after === null || after.parent === null) return root
  // clamp 到 [minWidth, maxWidth]（maxWidth 缺省 Inf；展开恢复原宽时也受上限）。
  after.parent.weights[after.index] = Math.max(slotMinWidth(slot), Math.min(slotMaxWidth(slot), Math.max(0, weight)))
  return tree
}

/**
 * 子树在指定轴上的最小尺寸（sash 拖拽 / 窗口自适应 / 渲染夹取三处统一取值）：
 *   - 同轴分支（row 分支求宽度 / column 分支求高度）= 各子最小之和（并排需同时满足）；
 *   - 正交分支（row 分支求高度 / column 分支求宽度）= 各子最小的最大值
 *     （叠放共用同一主轴宽度，取最宽需求）。
 * 整体隐藏的子树（nodeAllHidden：leaf hidden，或 branch 所有后代 leaf 全 hidden）
 * min=0——它已不占空间，若仍计入 min 会让兄弟格被「隐形 min」顶住、无法在
 * computeCellSizes 里填满（2026-08-28 走查：隐藏编辑器+资源管理器后终端不铺满，
 * 除 detached 误判外，subtreeMinSize 把全隐藏 top-row 的 min 633 也算进 minTotal）。
 * 部分隐藏的 branch 仍按可见子树计 min（可见部分需要下限）；单 leaf hidden 同理
 * 取 0。
 */
export function subtreeMinSize(node: GridNode, isRow: boolean, collapsed: ReadonlySet<string> = EMPTY_COLLAPSED): number {
  if (node.type === 'leaf') return node.hidden === true ? 0 : leafMinSize(node.slot, isRow, collapsed)
  const sizes = node.children.map(c => subtreeMinSize(c, isRow, collapsed))
  return node.direction === (isRow ? 'row' : 'column')
    ? sizes.reduce((a, b) => a + b, 0)
    : sizes.reduce((a, b) => Math.max(a, b), 0)
}

export interface LeafNode {
  type: 'leaf'
  id: string
  slot: GridSlot
  /** 用户关闭（不显示）：保留在树里（可恢复），渲染时折叠为 0 宽、相邻填满。 */
  hidden?: boolean
}

export interface BranchNode {
  type: 'branch'
  id: string
  /** row = 水平排列（左右分，sash 垂直）；column = 垂直排列（上下分，sash 水平）。 */
  direction: 'row' | 'column'
  children: GridNode[]
  /** 与 children 等长的相对份额（渲染换算；拖拽 sash 改它）。 */
  weights: number[]
}

export type GridNode = LeafNode | BranchNode

let idSeq = 0
const nid = (p: string) => `${p}-${++idSeq}-${Math.random().toString(36).slice(2, 7)}`

// ── 构造 helper（帮子壳省 nid 细节，直接写字面量布局树）────────────────

/** 构造一个叶子节点。 */
export function leafNode(slot: GridSlot): LeafNode {
  return { type: 'leaf', id: nid('l'), slot }
}

/** 构造一个水平分支（左右排列）。weights 缺省时每格 400。 */
export function rowBranch(children: GridNode[], weights?: number[]): BranchNode {
  return { type: 'branch', id: nid('b'), direction: 'row', children, weights: weights ?? children.map(() => 400) }
}

/** 构造一个垂直分支（上下排列）。weights 缺省时每格 400。 */
export function columnBranch(children: GridNode[], weights?: number[]): BranchNode {
  return { type: 'branch', id: nid('b'), direction: 'column', children, weights: weights ?? children.map(() => 400) }
}

/** 深拷贝（操作用纯函数，返回新树）。 */
export function cloneNode(node: GridNode): GridNode {
  if (node.type === 'leaf') return { ...node }
  return { ...node, children: node.children.map(cloneNode), weights: [...node.weights] }
}

/** 按 id 找节点 + 其父分支 + 在父中的下标。 */
export function findNode(root: GridNode, id: string): { node: GridNode; parent: BranchNode | null; index: number } | null {
  if (root.id === id) return { node: root, parent: null, index: -1 }
  if (root.type === 'branch') {
    for (let i = 0; i < root.children.length; i++) {
      const found = findNode(root.children[i], id)
      if (found) {
        return found.parent === null && found.node.id === root.children[i].id
          ? { node: found.node, parent: root, index: i }
          : found
      }
    }
  }
  return null
}

/** 找到某 leaf 的第一个匹配（按 slot）。 */
export function findLeafBySlot(root: GridNode, slot: GridSlot): LeafNode | null {
  if (root.type === 'leaf') return root.slot === slot ? root : null
  for (const child of root.children) {
    const found = findLeafBySlot(child, slot)
    if (found) return found
  }
  return null
}

export type DropZone = 'left' | 'right' | 'top' | 'bottom' | 'center'

/**
 * 把 `sourceId` 的 leaf 放到 `targetId` 的 leaf 的某个 zone：
 *  - 四边：在该方向 split —— 若目标父分支方向与该边一致则直接插入相邻位，
 *    否则把目标 leaf 包成一个新分支（两个子节点），source 插入对应侧。
 *  - center：交换两格的 slot。
 * 源格从原位置摘除；剪枝后返回新树。source === target 时 no-op。
 */
export function dropLeaf(root: GridNode, sourceId: string, targetId: string, zone: DropZone): GridNode {
  if (sourceId === targetId) return root
  const tree = cloneNode(root)
  const src = findNode(tree, sourceId)
  const tgt = findNode(tree, targetId)
  if (!src || !tgt || src.node.type !== 'leaf' || tgt.node.type !== 'leaf') return root

  const srcLeaf = src.node as LeafNode
  const tgtLeaf = tgt.node as LeafNode

  // 钉住的 leaf 不参与自由组合：source 是 pinned（不可被拖走）或 target 是
  // pinned（不可被拖入 split/swap）都 no-op。
  if (isPinnedSlot(srcLeaf.slot) || isPinnedSlot(tgtLeaf.slot)) return root

  if (zone === 'center') {
    // 交换两格内容。
    const tmp = srcLeaf.slot
    srcLeaf.slot = tgtLeaf.slot
    tgtLeaf.slot = tmp
    return tree
  }

  // 先从原位置摘除 source。
  removeLeaf(tree, sourceId)
  // 摘除后 tgt 的父/下标可能变化，重新定位。
  const tgtAfter = findNode(tree, targetId)
  if (!tgtAfter) return tree
  // 根分支被 prune 塌陷成单 leaf（原根只有两格、摘掉一格后剩一格）时
  // tgtAfter.parent === null —— 不能放弃（source 已被摘除，放弃就丢窗格），
  // 把根包成新分支，按 zone 排两个子节点。
  if (tgtAfter.parent === null) {
    const wantDir: BranchNode['direction'] = (zone === 'left' || zone === 'right') ? 'row' : 'column'
    const insertFirst = (zone === 'left' || zone === 'top')
    const remaining = tree // 此时 tree 已是塌陷后的单 leaf（即 tgt）
    return {
      type: 'branch',
      id: nid('b'),
      direction: wantDir,
      children: insertFirst ? [srcLeaf, remaining] : [remaining, srcLeaf],
      weights: [1, 1], // 包成新根分支：两格均分（render 端按容器 flexBasis，均分即各半）
    }
  }
  const parent = tgtAfter.parent
  const index = tgtAfter.index

  const wantDirection: BranchNode['direction'] = (zone === 'left' || zone === 'right') ? 'row' : 'column'
  const insertBefore = (zone === 'left' || zone === 'top')

  if (parent.direction === wantDirection) {
    // 父分支同向：直接插入目标相邻位。
    const at = insertBefore ? index : index + 1
    parent.children.splice(at, 0, srcLeaf)
    // 目标原份额拆分：source 拿目标份额的一半。
    const targetWeight = parent.weights[index] ?? 1
    const srcWeight = targetWeight / 2
    parent.weights[index] = targetWeight / 2
    parent.weights.splice(at, 0, srcWeight)
  } else {
    // 父分支反向：把目标 leaf 包成一个新分支（两个子节点）。weights 是像素
    // （flexBasis）——两格按目标格原份额各半，不能写死 [1,1]（那会塌陷成
    // 1px 直到下一次窗口 resize 才修复）。
    const targetWeight = parent.weights[index] ?? 1
    const half = targetWeight / 2
    const wrapper: BranchNode = {
      type: 'branch',
      id: nid('b'),
      direction: wantDirection,
      children: insertBefore ? [srcLeaf, tgtAfter.node] : [tgtAfter.node, srcLeaf],
      weights: [half, half],
    }
    parent.children[index] = wrapper
  }
  return tree
}

/** 按 slot 设置某 leaf 的 hidden（关闭/恢复显示）。树保留该 leaf，只翻标记。 */
export function setLeafHidden(root: GridNode, slot: GridSlot, hidden: boolean): GridNode {
  const tree = cloneNode(root)
  const leaf = findLeafBySlot(tree, slot)
  if (leaf !== null) leaf.hidden = hidden
  return tree
}

/**
 * 该节点是否「整体隐藏」——leaf 看自身 hidden；branch 看其**所有后代 leaf 是否
 * 全部 hidden**（全隐藏则整支不占空间，兄弟格填满）。GridView 的 BranchView 用它
 * 判定各格 detached：否则外层分支的直接子是嵌套 branch（如 right-col 里的
 * row(editor,explorer)）时，其内部 leaf 全 hidden 也判不出，导致该支仍按 weight
 * 占位、兄弟格（终端/对话区）不铺满（2026-08-28 走查两问题根因）。
 * detachedSlots（运行时脱出）只作用于 leaf，branch 不判——脱出是临时态。
 */
export function nodeAllHidden(node: GridNode): boolean {
  if (node.type === 'leaf') return node.hidden === true
  return node.children.every(nodeAllHidden)
}

/** 列出当前关闭（hidden）的槽位。 */
export function hiddenSlots(root: GridNode): GridSlot[] {
  const out: GridSlot[] = []
  const walk = (n: GridNode): void => {
    if (n.type === 'leaf') { if (n.hidden === true) out.push(n.slot); return }
    n.children.forEach(walk)
  }
  walk(root)
  return out
}

/** 列出当前在网格中的所有槽位（含 hidden 的）。 */
export function slotsInGrid(root: GridNode): Set<GridSlot> {
  const out = new Set<GridSlot>()
  const walk = (n: GridNode): void => {
    if (n.type === 'leaf') { out.add(n.slot); return }
    n.children.forEach(walk)
  }
  walk(root)
  return out
}

/** 列出当前不在网格中的槽位（可添加的）。 */
export function slotsNotInGrid(root: GridNode): GridSlot[] {
  const inGrid = slotsInGrid(root)
  return getAllRegisteredSlots().filter((s) => !inGrid.has(s))
}

/**
 * 把一个槽位作为新 leaf 添加到网格末尾（根分支右侧）。
 * 如果根不是分支则包一层。返回新树。
 */
export function addSlot(root: GridNode, slot: GridSlot): GridNode {
  const leaf: LeafNode = { type: 'leaf', id: nid('l'), slot }
  const weight = getSlotMeta(slot)?.defaultWeight ?? 400
  if (root.type === 'leaf') {
    return { type: 'branch', id: nid('b'), direction: 'row', children: [root, leaf], weights: [800, weight] }
  }
  const tree = cloneNode(root)
  if (tree.type !== 'branch') return root
  tree.children.push(leaf)
  tree.weights.push(weight)
  return tree
}

/**
 * 把一个新槽位 drop 到网格中已有 leaf 的某侧（split 或包壳）。
 * 与 dropLeaf 类似，但 source 是新创建的 leaf（不从树里摘除）。
 */
export function addSlotAt(root: GridNode, slot: GridSlot, targetId: string, zone: DropZone): GridNode {
  if (zone === 'center') return root // 新槽位不支持 swap
  const tree = cloneNode(root)
  const tgt = findNode(tree, targetId)
  if (!tgt || tgt.node.type !== 'leaf') return root

  const newLeaf: LeafNode = { type: 'leaf', id: nid('l'), slot }
  const wantDirection: BranchNode['direction'] = (zone === 'left' || zone === 'right') ? 'row' : 'column'
  const insertBefore = (zone === 'left' || zone === 'top')

  // 钉住的 leaf 不可被拖入 split（新槽位落到它四边会改变它的位置/归属）。
  if (isPinnedSlot(tgt.node.slot)) return root

  if (tgt.parent === null) {
    // 目标是根 leaf —— 包成新分支。新叶子按 slot 默认份额，已有叶保留
    // 合理份额（与包壳处「目标份额各半」同思路，基准取 defaultWeight）。
    const newWeight = getSlotMeta(slot)?.defaultWeight ?? 400
    return {
      type: 'branch', id: nid('b'), direction: wantDirection,
      children: insertBefore ? [newLeaf, tree] : [tree, newLeaf],
      weights: insertBefore ? [newWeight, 400] : [400, newWeight],
    }
  }

  const parent = tgt.parent
  const index = tgt.index

  if (parent.direction === wantDirection) {
    const at = insertBefore ? index : index + 1
    const targetWeight = parent.weights[index] ?? 400
    const half = targetWeight / 2
    parent.weights[index] = half
    parent.children.splice(at, 0, newLeaf)
    parent.weights.splice(at, 0, half)
  } else {
    const targetWeight = parent.weights[index] ?? 400
    const half = targetWeight / 2
    const wrapper: BranchNode = {
      type: 'branch', id: nid('b'), direction: wantDirection,
      children: insertBefore ? [newLeaf, tgt.node] : [tgt.node, newLeaf],
      weights: [half, half],
    }
    parent.children[index] = wrapper
  }
  return tree
}

/** 从树里摘除一个 leaf 并剪枝（父分支只剩一个子时提升该子）。 */
export function removeLeaf(root: GridNode, id: string): GridNode {
  const found = findNode(root, id)
  if (!found || !found.parent) return root
  // 钉住的 leaf 不可被摘除（防御：drop 拖走的 source 拦截已覆盖，这里兜底）。
  if (found.node.type === 'leaf' && isPinnedSlot(found.node.slot)) return root
  const parent = found.parent
  parent.children.splice(found.index, 1)
  parent.weights.splice(found.index, 1)
  return prune(root)
}

/** 剪枝：任何只剩一个子的分支被该子替换（自底向上）。 */
export function prune(node: GridNode): GridNode {
  if (node.type === 'leaf') return node
  node.children = node.children.map(prune)
  // 移除非法空分支。
  node.children = node.children.filter((c) => c.type === 'leaf' || c.children.length > 0)
  if (node.children.length === 1) return node.children[0]
  // 权重长度对齐 children（防御）。
  if (node.weights.length !== node.children.length) {
    node.weights = node.children.map((_, i) => node.weights[i] ?? 1)
  }
  return node
}

/**
 * 调整某分支里两个相邻子节点间的 sash（带传导推动）。
 * delta>0 = 左/上侧（sashIndex）变大、推向右/下方；delta<0 = 右/下侧变大、
 * 推向左/上方。份额总量守恒，只在被推动的一侧内部转移：
 *   - 先与紧贴 sash 的邻格互相消长（邻格最多让到自己的 min）；
 *   - 邻格顶到 min 后仍有未消化的 delta 时，**沿推动方向向同分支后续格传导**：
 *     下一格让出自己的富余（当前值 − 自身 min），逐格传递，直到 delta 耗尽或
 *     该方向没有任何余量（2026-08-27 用户定调：隔壁到 min 后推动该方向仍有
 *     余量的区域，直到无余量为止）。传导只在同分支内进行，不跨嵌套下钻。
 * 被拉动侧自身也夹到自己的 min（不会为给对侧让路而压过 min）。
 * 各格最小份额 = 各侧子树的 subtreeMinSize（SlotMeta 声明 + 兜底）；minWeight
 * 显式传入时覆盖紧贴 sash 的两侧（保留给特殊调方）。
 */
export function resizeBranch(root: GridNode, branchId: string, sashIndex: number, delta: number, minWeight?: number, collapsed: ReadonlySet<string> = EMPTY_COLLAPSED, detached?: ReadonlySet<string>): GridNode {
  if (delta === 0) return root
  const tree = cloneNode(root)
  const found = findNode(tree, branchId)
  if (!found || found.node.type !== 'branch') return root
  const branch = found.node
  const i = sashIndex
  if (i < 0 || i >= branch.weights.length - 1) return root
  const isRow = branch.direction === 'row'
  const mins = branch.children.map(c => subtreeMinSize(c, isRow, collapsed))
  // 2026-12-18：折叠/隐藏格（detachedSlots / leaf.hidden）不参与 sash 传导——
  // 否则拖可见两列之间的 sash 时，delta 会先被夹在中间的隐藏格（如默认隐藏的
  // corum.splitpane）的权重吃掉，表现为「拖了半天没反应 / 传到看不见的格」。
  const hidden = branch.children.map(c => nodeDetached(c, detached))
  // sash i 的**有效两侧**：向左/向右最近的可见格（跨过隐藏/脱出格）。
  // 隐藏格的 weight 不被改动、也不接收增长——增长/减少只落在真正可见的两格上。
  let l = i
  while (l >= 0 && hidden[l]) l--
  let r = i + 1
  while (r < branch.weights.length && hidden[r]) r++
  if (l < 0 || r >= branch.weights.length) return root
  if (minWeight !== undefined) { mins[l] = minWeight; mins[r] = minWeight }
  // 2026-12-18：增长侧夹 maxWidth（用户要求会话栏最大 510）。给了上限的格子
  // 吃到的增长不能超过 max - 当前权重；吃不完的 delta 留给同一方向后续可见格
  // （沿推动方向传导），直到没人有余量。无 max 定义时行为不变。
  const maxOf = (idx: number): number => {
    const c = branch.children[idx]
    if (c.type !== 'leaf') return Infinity
    const mw = getSlotMeta(c.slot)?.maxWidth
    return mw ?? Infinity
  }

  if (delta > 0) {
    // 左侧可见格（l）要增大：受 maxWidth 限制；超出部分沿推动方向继续给右侧
    // 其它可见格（它们各自按权重增长？不——传导只改 l 之外的格子：这里 l 已经
    // 是 sash 左侧紧邻的可见格，增长只能落在 l 上，超过 max 的 delta 丢弃）。
    let want = delta
    const cap = Math.max(0, maxOf(l) - branch.weights[l])
    want = Math.min(want, cap)
    for (let j = r; j < branch.weights.length && want > 0; j++) {
      if (hidden[j]) continue
      const slack = Math.max(0, branch.weights[j] - mins[j])
      const give = Math.min(slack, want)
      branch.weights[j] -= give
      want -= give
    }
    const gained = Math.min(delta, cap) - want // 实际从右侧凑到的量
    branch.weights[l] += gained
  } else {
    // 右侧可见格（r）要增大：受 maxWidth 限制。
    let want = -delta
    const cap = Math.max(0, maxOf(r) - branch.weights[r])
    want = Math.min(want, cap)
    for (let j = l; j >= 0 && want > 0; j--) {
      if (hidden[j]) continue
      const slack = Math.max(0, branch.weights[j] - mins[j])
      const give = Math.min(slack, want)
      branch.weights[j] -= give
      want -= give
    }
    const gained = Math.min(-delta, cap) - want
    branch.weights[r] += gained
  }
  return tree
}

/**
 * 节点是否整体不可见（leaf.hidden 或运行时脱出 detachedSlots；branch 看全部
 * 后代）。与 GridView 的 allDetached 同一判据——sash 显示与权重传导共用。
 */
function nodeDetached(node: GridNode, detached: ReadonlySet<string> | undefined): boolean {
  if (node.type === 'leaf') {
    if (node.hidden === true) return true
    return detached?.has(node.slot) ?? false
  }
  return node.children.every(c => nodeDetached(c, detached))
}

/**
 * 窗口尺寸变化时按当前比例重标定所有分支的 weights 到新总宽（自适应）。
 * weights 是像素；窗口缩放时各列等比缩放，不截断、不溢出。row 分支沿宽度
 * 缩放、column 分支沿高度缩放——按方向分别处理。
 */
export function rescaleGrid(node: GridNode, width: number, height: number, collapsed: ReadonlySet<string> = EMPTY_COLLAPSED, detached?: ReadonlySet<string>): GridNode {
  const scale = (branch: BranchNode, span: number): void => {
    const isRow = branch.direction === 'row'
    // 2026-12-18：隐藏/脱出格（leaf.hidden 或运行时 detachedSlots）**不参与**
    // 权重重标定——旧实现把它们的 weight 也算进 total，可见格被按比例压到
    // 自己 min 以下（实测：右列隐藏轨迹/蒸馏/测试中心后，编辑器 weight 198.64
    // < minHeight 200，sash 拖动 slack 恒 0、整列拖不动）。隐藏格的旧 weight
    // 原样保留（重新显示时再参与归一），只按可见格重新瓜分 span。
    const hidden = branch.children.map(c => nodeDetached(c, detached))
    // 像素固定宽槽位（SlotMeta.fixedWidth，row 分支，如 IDE 侧栏）：weight 不随
    // 容器缩放重标定（保持像素原值），从 span 扣除后才把剩余分给其它可见格。
    const fixedIdx = isRow ? branch.children.map((c, i) => (isFixedWidthNode(c) ? i : -1)).filter(i => i >= 0 && !hidden[i]) : []
    const fixedSet = new Set(fixedIdx)
    const visIdx = branch.children.map((_, i) => i).filter(i => !hidden[i] && !fixedSet.has(i))
    const mins = branch.children.map(c => subtreeMinSize(c, isRow, collapsed))
    const maxs = branch.children.map(c => subtreeMaxWidth(c, isRow))
    if (visIdx.length === 0 || span <= 0) return
    // 固定宽格夹到各自 maxWidth（2026-12-18：用户要求会话栏最大 510——持久化里
    // 的旧值可能超上限）。
    for (const i of fixedIdx) {
      const mw = maxs[i] ?? Infinity
      if (branch.weights[i] > mw) branch.weights[i] = mw
    }
    const fixedTotal = fixedIdx.reduce((a, i) => a + Math.max(0, branch.weights[i] ?? 0), 0)
    const avail = span - fixedTotal
    if (avail <= 0) {
      // 固定宽已占满（窗口极窄）：固定格按比例压到 span，其余归零。
      const ft = fixedTotal
      for (const i of fixedIdx) branch.weights[i] = ((branch.weights[i] ?? 0) / ft) * span
      for (const i of visIdx) branch.weights[i] = 0
      return
    }
    const total = visIdx.reduce((a, i) => a + Math.max(0, branch.weights[i] ?? 0), 0)
    if (total <= 0) {
      const each = avail / visIdx.length
      for (const i of visIdx) branch.weights[i] = each
      return
    }
    // 先按比例分配（仅非固定可见格）。
    let ws = visIdx.map(i => (Math.max(0, branch.weights[i] ?? 0) / total) * avail)
    // 每格至少自己的 min；但若 Σmin 超过可用空间（窗口太窄），按各格 min 的
    // 比例分配（而非等比平分）——保住各区域声明的最小比，小窗不丢布局、
    // 大窗恢复后仍贴近用户拖的比例，绝不溢出截断。
    const minTotal = visIdx.reduce((a, i) => a + (mins[i] ?? 0), 0)
    if (minTotal >= avail) {
      visIdx.forEach((i, k) => { branch.weights[i] = ((mins[i] ?? 0) / minTotal) * avail })
      return
    }
    // 正常：夹 min，夹取的差额从仍有富余的格里补给（保持 Σ = avail）。
    let deficit = 0
    ws = ws.map((w, k) => {
      const i = visIdx[k]
      const min = mins[i] ?? 0
      if (w < min) { deficit += min - w; return min }
      return w
    })
    if (deficit > 0) {
      const slack = ws.reduce((a, w, k) => a + Math.max(0, w - (mins[visIdx[k]] ?? 0)), 0)
      if (slack > deficit) {
        ws = ws.map((w, k) => {
          const min = mins[visIdx[k]] ?? 0
          return w > min ? w - (Math.max(0, w - min) / slack) * deficit : w
        })
      } else {
        // 富余不够补差额（多格同时低于 min）：按各格 min 比例分配（与上面
        // minTotal>=span 分支同策略），保证 Σ=span 恒成立、绝不溢出、不丢最小比。
        visIdx.forEach((i, k) => { branch.weights[i] = ((mins[i] ?? 0) / minTotal) * avail })
        return
      }
    }
    // 2026-12-18：夹 maxWidth（声明了上限的格，如会话栏 510）。被夹掉的宽度
    // 补给未声明上限的可见格（按权重比例分）；全都到顶则丢弃（留白不越上限）。
    let excess = 0
    ws = ws.map((w, k) => {
      const mx = maxs[visIdx[k]] ?? Infinity
      if (w > mx) { excess += w - mx; return mx }
      return w
    })
    if (excess > 0) {
      const freeIdx = visIdx.map((_, k) => k).filter((k) => !Number.isFinite(maxs[visIdx[k]] ?? Infinity))
      if (freeIdx.length > 0) {
        const each = excess / freeIdx.length
        for (const k of freeIdx) ws[k] += each
      }
    }
    visIdx.forEach((i, k) => { branch.weights[i] = ws[k] })
  }
  const walk = (n: GridNode, w: number, h: number): void => {
    if (n.type === 'leaf') return
    // 整支隐藏（全部后代不可见）的分支不重标定，也不往下走。
    if (nodeDetached(n, detached)) return
    const isRow = n.direction === 'row'
    scale(n, isRow ? w : h)
    // 子分支的正交尺寸 = 父分支该方向尺寸；子分支沿其主轴的尺寸 = 它自己的 weight。
    n.children.forEach((child, i) => {
      const cw = isRow ? n.weights[i] : w
      const ch = isRow ? h : n.weights[i]
      walk(child, cw, ch)
    })
  }
  const tree = cloneNode(node)
  walk(tree, width, height)
  return tree
}

// ── 持久化 ────────────────────────────────────────────────────────────

/** 默认持久化 key；子壳应传自己的 key（如 ide-shell 用 'corum.ide.grid.v3'）。 */
export const DEFAULT_GRID_STORAGE_KEY = 'corum.grid.v1'

/** 序列化树（weights 保留两位小数）。 */
export function serializeGrid(node: GridNode): string {
  const strip = (n: GridNode): unknown => n.type === 'leaf'
    ? (n.hidden === true ? { t: 'l', slot: n.slot, h: 1 } : { t: 'l', slot: n.slot })
    : { t: 'b', d: n.direction, c: n.children.map(strip), w: n.weights.map((w) => Math.round(w * 100) / 100) }
  return JSON.stringify(strip(node))
}

/** 反序列化（重新发 id，结构非法时返回 null，由调用方回退到自己的默认布局）。
 *  `topLevelRow` 可选：传子壳默认布局的顶层 row 拓扑签名（叶子=槽名、
 *  分支='*'）——持久化的顶层 row 与默认签名不同（如旧版把 conversation
 *  嵌进了 right-col 内部）时**整树废弃回退默认**，不沿用旧拓扑。否则旧
 *  布局（对话区被裹进 right-col 分支）会被 root leafTopOffset 按「非叶子
 *  格 offset=0」整支抬顶，撞破只压左列的标题栏浮层（2026-09-04：编辑器/
 *  资源管理器没有顶在窗口最上面、反而压在会话区标题栏下方的根因）。 */
export function deserializeGrid(json: string, topLevelRow?: readonly string[]): GridNode | null {
  try {
    const build = (raw: unknown): GridNode | null => {
      if (typeof raw !== 'object' || raw === null) return null
      const r = raw as Record<string, unknown>
      if (r.t === 'l' && typeof r.slot === 'string') {
        // 槽位已不在注册表（插件被移除等）——丢弃该叶子，避免永久显示
        // 「此区域暂无内容」且无法从「添加区域」清除。
        if (getSlotMeta(r.slot) === undefined) return null
        return { type: 'leaf', id: nid('l'), slot: r.slot as GridSlot, ...(r.h === 1 ? { hidden: true } : {}) }
      }
      if (r.t === 'b' && (r.d === 'row' || r.d === 'column') && Array.isArray(r.c) && Array.isArray(r.w)) {
        const children = r.c.map(build).filter((c): c is GridNode => c !== null)
        if (children.length === 0) return null
        return { type: 'branch', id: nid('b'), direction: r.d, children, weights: r.w.map((w) => (typeof w === 'number' ? w : 1)) }
      }
      return null
    }
    const tree = build(JSON.parse(json))
    if (tree === null) return null
    // 顶层 row 拓扑守卫：与默认布局的顶层槽序不一致即废弃（见上注释）。
    if (topLevelRow !== undefined) {
      if (tree.type !== 'branch' || tree.direction !== 'row') return null
      // 顶层格的拓扑签名：叶子=槽名、分支='*'（分支位置可变——right-col 等
      // 分支格允许存在，但叶子槽序必须与默认一致；旧布局把叶子嵌进分支
      // 内部时槽序对不上即废弃）。分支格内的结构（嵌套/权重）不校验——
      // 用户拖拽重组自由，只保证顶层叶子仍直接挂在 root row 下。
      const sig = tree.children.map((c) => (c.type === 'leaf' ? c.slot : '*'))
      if (sig.length !== topLevelRow.length || sig.some((s, i) => s !== topLevelRow[i])) return null
    }
    // 对齐 weights/children 长度并剪枝（含 slot 校验丢弃叶子后的塌陷）。
    const pruned = prune(tree)
    // 整树被剪空（如只剩一个未注册 slot 的叶子）时回退默认布局。
    if (pruned.type === 'branch' && pruned.children.length === 0) return null
    return pruned
  } catch {
    return null
  }
}

/**
 * 读持久化布局；无或非法时回退 `fallback()`（子壳的默认布局）。
 * key 缺省 DEFAULT_GRID_STORAGE_KEY；子壳传自己的 key 以隔离/兼容存量布局。
 */
export function loadGrid(fallback: () => GridNode, key: string = DEFAULT_GRID_STORAGE_KEY): GridNode {
  if (typeof localStorage === 'undefined') return fallback()
  const raw = localStorage.getItem(key)
  if (raw === null) return fallback()
  // 2026-12-18：不再用「顶层 row 槽序必须与默认一致」的严格签名守卫——
  // 用户拖拽重组（交换顶层两格 / 把一格分到另一格边上）必然改变顶层槽序，
  // 旧守卫会把用户刚拖好的布局在下次加载时整树废弃回默认（实测：会话区与
  // 编辑器中心交换后刷新，布局回到默认）。标题栏让位已改为按「格是否与标题栏
  // 带横向重叠」动态计算（AppFrame 的 topBand），不再依赖顶层格序，故旧拓扑
  // （历史把 conversation 嵌进 right-col 的布局）也能正确让位，无需再整树废弃。
  // `topLevelRow` 形参保留（向后兼容的公开签名），传了仍按旧规则校验。
  return deserializeGrid(raw) ?? fallback()
}

/** 写持久化布局。key 缺省 DEFAULT_GRID_STORAGE_KEY。 */
export function saveGrid(node: GridNode, key: string = DEFAULT_GRID_STORAGE_KEY): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(key, serializeGrid(node))
  } catch { /* quota/private mode — non-fatal */ }
}

/** 清空持久化（恢复子壳默认布局）。key 缺省 DEFAULT_GRID_STORAGE_KEY。 */
export function resetGridStorage(key: string = DEFAULT_GRID_STORAGE_KEY): void {
  if (typeof localStorage === 'undefined') return
  localStorage.removeItem(key)
}
