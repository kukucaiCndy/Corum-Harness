/**
 * 右区 **TAB 面板注册表**（设计稿 `design.lib.pen` → `C · 框架 区域` ⑦ 面板容器 6 条）。
 *
 * ## 这是什么
 *
 * 设计稿 ⑦-① 定死：「右侧只有一种容器：TAB 面板。新增能力 = 新增一个 tab；
 * 禁止再新增「区域」或另开一列」。本文件是那个「唯一容器」的**状态面**：
 * 哪些面板已注册、哪些已打开、当前聚焦谁。TAB 条的渲染在 `PanelContainer.tsx`。
 *
 * ## 为什么是 cordis 服务（红线 1）
 *
 * dsh 把 `@corum/*` 源码内联进每个消费方 bundle ⇒ 模块级状态按 bundle 分裂、
 * 永不汇合（`__corumSidebarMode` 事故）。面板注册表的读者/写者跨 bundle：
 * 壳渲染 TAB 条、occupant 包（自测中心扩展包、桌面 client 的编辑器列）注册面板、
 * 侧栏与标题栏开关面板。故必须 provide 成 cordis 服务——根上下文的
 * `reflect.store` 天然跨 bundle 单例。与 `ctx.layout` / `slotRegistry` 同款。
 *
 * ## 跨 bundle 类型面（红线 3）
 *
 * 本文件**不 import** 任何实现包。消费方（其它插件包）各自声明本地能力接口 +
 * `ctx.get('panelRegistry')` 延迟取（照 `ShowRegionCapableLayout` /
 * `DistillArchiveCapableLayout` 先例），不耦合本包。
 *
 * ## 与槽位（slot）的关系
 *
 * 面板**不是**新槽位——槽位是「壳排他渲染的洞」，面板是「洞里放什么」的可注册项。
 * 现有 occupant 继续经 `ctx.slots.inject` 挂进各自的槽（`corum.editor` /
 * `corum.testsuite` / …），面板容器**按 id renderSlot 那个槽**。这样：
 *
 * - 槽的声明权仍归壳（`kind:'single'` 排他不变）；
 * - occupant 包**零改动**（不用把 `slots.inject` 换成面板注册）；
 * - 「禁止新增区域」由面板容器兑现——右区只有它一个叶子。
 *
 * ## 三条不变式（实现时当断言用）
 *
 * 1. **已注册 ≠ 已打开**：注册只进清单；打开才进 `open` 序列。未注册的面板
 *    **不能**被打开（`openPanel` 对未知 id 是 no-op，不是自动注册）。
 * 2. **关掉最后一个 tab ≠ 关右区**（设计稿 ⑦-③ `O13Gt`）：进**空态**（`vSKbj`
 *    欢迎引导 + 快捷能力卡片），右区仍在。整列收起走标题栏那个键，不走这里。
 * 3. **「工作区」是底部面板的唯一宿主**（设计稿 ⑦-④/⑥）：切到别的面板时底部
 *    面板整体收起、当前面板占满右列；切回工作区恢复原高度与 tab 选择。本服务
 *    只负责把 `active` 报出去，**底部面板的挂起由它自己按 active 决定**
 *    （见 `corum-ide-panel-bottom-ui` 的 `panel-tabs.ts`）。
 *
 * @module @corum/corum-celer-ui/client/panel-registry
 */

/** 面板来源（设计稿 ⑦ 面板清单的 kind 列）。 */
export const PANEL_KINDS = ['builtin', 'extension', 'plugin'] as const

/** 面板来源分类。 */
export type PanelKind = (typeof PANEL_KINDS)[number]

/** 面板 id（`workspace` / `testsuite` / `settings` / `browser` / `messages` / …）。 */
export type PanelId = string

/** 「工作区」面板的固定 id —— 底部面板只属于它（设计稿 ⑦-④）。 */
export const WORKSPACE_PANEL_ID: PanelId = 'workspace'

/** 一个面板的注册项。 */
export interface PanelDescriptor {
  /** 唯一 id（同时是它要 render 的槽名，见 {@link PanelRegistryFace.register}）。 */
  readonly id: PanelId
  /** tab 上的展示名。 */
  readonly title: string
  /** 来源：内建 / 扩展 / 插件（「扩展」标识由 kind !== 'builtin' 决定）。 */
  readonly kind: PanelKind
  /** 排序权重（小的靠左；同权重按 id 字典序，保证稳定）。 */
  readonly order?: number
  /**
   * 该面板占满右列高度（设计稿 ⑦-⑥：除工作区外都满高 960、底部面板不出现）。
   * 缺省 = `true`；「工作区」显式给 `false`（它 = 上部 fill + 1px + 底部面板 150）。
   */
  readonly fullHeight?: boolean
  /** 面板不可用（插件已卸载但 tab 还在）时为 false —— tab 置灰、点击不动。 */
  readonly available?: boolean
}

/** 注册表状态快照（不可变；每次变更产生新对象）。 */
export interface PanelRegistryState {
  /** 全部已注册面板（按 order → id 排序）。 */
  readonly registered: readonly PanelDescriptor[]
  /** 已打开的面板 id 序列（tab 条从左到右的顺序 = 打开顺序）。 */
  readonly open: readonly PanelId[]
  /** 当前聚焦的面板 id；空态（`open` 为空）时为 null。 */
  readonly active: PanelId | null
}

/** 状态变更订阅者。 */
export type PanelRegistryListener = (state: PanelRegistryState) => void

/**
 * 面板注册表的服务面（cordis 服务名 `'panelRegistry'`）。
 *
 * 消费方按红线 3 自声明本地能力接口，不 import 本类型。
 */
export interface PanelRegistryFace {
  /**
   * 注册一个面板（幂等：同 id 重复注册 = 覆盖描述，不重开、不改顺序）。
   * @param descriptor - 面板描述。
   * @returns 注销函数。
   */
  register(descriptor: PanelDescriptor): () => void
  /** 取当前状态快照。 */
  getState(): PanelRegistryState
  /**
   * 打开一个面板（未注册则 **no-op**，见不变式 1）。已打开则聚焦。
   * @param id - 面板 id。
   */
  open(id: PanelId): void
  /**
   * 关掉一个面板。关掉最后一个 → `active` 变 null（进空态，右区仍在，不变式 2）。
   * @param id - 面板 id。
   */
  close(id: PanelId): void
  /** 聚焦一个已打开的面板（未打开则 no-op）。 */
  focus(id: PanelId): void
  /** 关掉除 id 外的全部面板。 */
  closeOthers(id: PanelId): void
  /**
   * 订阅状态变更。
   * @param listener - 每次变更收到新快照。
   * @returns 退订函数。
   */
  subscribe(listener: PanelRegistryListener): () => void
}

/** 默认排序：order 升序（缺省 100），同权重按 id 字典序（保证跨 bundle 注册顺序无关）。 */
export function comparePanels(a: PanelDescriptor, b: PanelDescriptor): number {
  const oa = a.order ?? 100
  const ob = b.order ?? 100
  if (oa !== ob) return oa - ob
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** 面板是否占满右列高度（设计稿 ⑦-⑥）。 */
export function isFullHeightPanel(panel: PanelDescriptor): boolean {
  return panel.fullHeight ?? true
}

/** 面板是否带「扩展」标识（设计稿 ⑦-②）。 */
export function isExtensionPanel(panel: PanelDescriptor): boolean {
  return panel.kind !== 'builtin'
}

/**
 * 面板注册表的**纯状态机**（无 cordis、无 DOM，可单测）。
 *
 * 与 `corum-ide-panel-bottom-ui` 的 `panel-tabs.ts` 同手法：渲染层挂真 slot /
 * 真组件，单测渲染不了，所以把状态转移收成纯函数，组件只做机械投影。
 */
export interface PanelRegistryCore {
  getState(): PanelRegistryState
  register(descriptor: PanelDescriptor): PanelRegistryState
  unregister(id: PanelId): PanelRegistryState
  open(id: PanelId): PanelRegistryState
  close(id: PanelId): PanelRegistryState
  focus(id: PanelId): PanelRegistryState
  closeOthers(id: PanelId): PanelRegistryState
}

/**
 * 建一个纯状态机实例。
 * @returns 状态机。
 */
export function createPanelRegistryCore(): PanelRegistryCore {
  let registered = new Map<PanelId, PanelDescriptor>()
  let open: PanelId[] = []
  let active: PanelId | null = null
  let snapshot: PanelRegistryState = { registered: [], open: [], active: null }

  const commit = (): PanelRegistryState => {
    snapshot = {
      registered: [...registered.values()].sort(comparePanels),
      open: [...open],
      active,
    }
    return snapshot
  }

  return {
    getState: () => snapshot,

    register: (descriptor) => {
      registered.set(descriptor.id, descriptor)
      return commit()
    },

    unregister: (id) => {
      if (!registered.delete(id)) return snapshot
      // 注销 = 连同已开的 tab 一起收掉（插件卸载后不留死 tab）。
      open = open.filter(x => x !== id)
      if (active === id) active = open[open.length - 1] ?? null
      return commit()
    },

    open: (id) => {
      // 不变式 1：未注册不能打开。
      if (!registered.has(id)) return snapshot
      if (open.includes(id)) {
        if (active === id) return snapshot
        active = id
        return commit()
      }
      open = [...open, id]
      active = id
      return commit()
    },

    close: (id) => {
      if (!open.includes(id)) return snapshot
      const index = open.indexOf(id)
      open = open.filter(x => x !== id)
      // 关掉的不是当前聚焦 → active 不动；是 → 落到左邻（没有左邻取右邻）。
      if (active === id) active = open[index - 1] ?? open[0] ?? null
      return commit()
    },

    focus: (id) => {
      if (!open.includes(id) || active === id) return snapshot
      active = id
      return commit()
    },

    closeOthers: (id) => {
      if (!open.includes(id)) return snapshot
      if (open.length === 1) return snapshot
      open = [id]
      active = id
      return commit()
    },
  }
}
