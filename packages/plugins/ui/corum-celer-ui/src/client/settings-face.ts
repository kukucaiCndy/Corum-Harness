/**
 * Celer 设置中心的**数据面**（`设置中心.pen` v4，26 页）。
 *
 * ## 为什么在 celer 壳里自建（不复用 `corum-ide-ui` 的 SettingsShell）
 *
 * `celer` combo 的 overlay 把 `ide-shell` 整行禁用（`cordis.celer.patch.yml`），
 * 而旧设置壳（`SettingsShell` + `settings.section` 槽）是 `ide-shell` 的一部分
 * ⇒ celer 下不存在任何设置槽位。故设置中心必须在 `@corum/corum-celer-ui` 内
 * 自建：一组纯状态/纯数据模块 + React 组件，由 `client/index.tsx` 把面板注册表
 * 的 `settings` 面板渲染到它上面。
 *
 * ## 面向的数据面（红线 3：本地能力接口收窄，不 import 实现包）
 *
 * 全部经 cordis `inject` 声明取得（红线 4）：
 *
 * | 面 | cordis 服务 / ns | 用途 |
 * |---|---|---|
 * | 设置镜像 + 写 | `configForms`（`describe()` / `remote.settings.mutate`） | 外观 / 编辑器 / 终端 / 权限 / 模型 ns |
 * | 通知偏好 | `notifications`（desktop provide） | 任务完成时通知 / 勿扰 |
 * | 字面偏好 | `fontPrefs`（desktop provide） | 编辑器字体字号 / 终端字体字号 |
 * | 显示偏好 | `editorDisplayPrefs`（desktop provide） | 显示细节 10 项 |
 * | 快捷键目录 | `shortcuts`（官方行，celer 未禁） | 快捷键页 |
 * | 桌面桥 | `window.corumDesktop` | 诊断复制 / 打开目录 / 会话归档 |
 *
 * ## 本文件只放**纯数据类型 + 纯函数**（可单测，无 cordis / 无 DOM）
 *
 * 组件只做机械投影；状态机与归一化收在这里测。
 *
 * @module @corum/corum-celer-ui/client/settings-face
 */

/** 一个设置命名空间的镜像视图（`configForms.describe()` 的窄化子集）。 */
export interface SettingsNamespaceView {
  readonly ns: string
  readonly value?: unknown
  readonly user?: unknown
  readonly revision?: number
}

/** 设置镜像快照（`describe().getSnapshot()` 的窄化子集）。 */
export interface SettingsSnapshot {
  readonly status: string
  readonly view?: {
    readonly namespaces: readonly SettingsNamespaceView[]
    readonly writable: boolean
  } | undefined
  readonly error?: string | null
}

/** 一次写入的结果。 */
export interface SettingsWriteResult {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: { readonly code: string; readonly message: string }
}

/** 设置操作（与官方 `SettingsPathOpView` 同形）。 */
export type SettingsOp =
  | { readonly op: 'set'; readonly path: readonly string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: readonly string[] }

/**
 * 设置中心的数据面（由 `client/index.tsx` 在 apply 内组装，下发给组件树）。
 *
 * 所有方法都可缺席（服务未提供 / 只读环境）——组件按「缺席即禁用 + 事实说明」
 * 降级（§6.1：不留死控件）。用可选字段而不是让调用方判空。
 */
export interface SettingsFace {
  /** 读设置镜像快照（`configForms.describe()`）。 */
  readonly describe?: {
    getSnapshot(): SettingsSnapshot
    subscribe(listener: () => void): () => void
    ensure(): Promise<void>
    /** 把一次写入返回的 namespace 视图折叠回镜像（与旧壳同一手法）。 */
    acceptView(view: unknown): void
  }
  /** 写一个命名空间（`remote.settings.mutate` 直通）。 */
  readonly mutate?: (ns: string, ops: readonly SettingsOp[], revision?: number) => Promise<SettingsWriteResult>
  /** 通知偏好（desktop provide 的 `notifications` 服务窄化面）。 */
  readonly notifications?: {
    getPrefs(): { enabled: boolean; sound: boolean; dnd: boolean }
    setPrefs(patch: Partial<{ enabled: boolean; sound: boolean; dnd: boolean }>): void
    subscribePrefs(listener: () => void): () => void
  }
  /** 编辑器 / 终端字面偏好（desktop provide 的 `fontPrefs` 服务窄化面）。 */
  readonly fontPrefs?: {
    getPrefs(): {
      editor: { fontSize: number; fontFamily: string; lineHeight: number }
      terminal: { fontSize: number; fontFamily: string }
    }
    setPrefs(patch: {
      editor?: Partial<{ fontSize: number; fontFamily: string; lineHeight: number }>
      terminal?: Partial<{ fontSize: number; fontFamily: string }>
    }): void
    subscribe(listener: () => void): () => void
  }
  /** 编辑器显示偏好（desktop provide 的 `editorDisplayPrefs` 服务窄化面）。 */
  readonly editorDisplayPrefs?: {
    getPrefs(): {
      lineNumbers: 'on' | 'off' | 'relative'
      minimap: boolean
      renderWhitespace: 'none' | 'selection' | 'all'
      renderLineHighlight: 'none' | 'gutter' | 'line' | 'all'
      bracketPairColorization: boolean
      guides: boolean
      showFoldingControls: 'always' | 'mouseover'
      scrollBeyondLastLine: boolean
      smoothMotion: boolean
    }
    setPrefs(patch: Record<string, unknown>): void
    subscribe(listener: () => void): () => void
  }
  /** 桌面桥（诊断 / 会话归档等）。 */
  readonly desktop?: {
    getPlatform?: () => string
    getBakedTargetPlatform?: () => string
    getAppVersion?: () => string
    getDshBaselineVersion?: () => string
    getBuildChannel?: () => string
    getBootDiagnostics?: () => Promise<unknown>
    showItemInFolder?: (path: string) => Promise<{ ok: boolean; error?: string }>
    saveSessionLog?: (sessionId: string) => Promise<{ path: string | null; error?: string }>
    exportSessionsZip?: (sessionIds: string[]) => Promise<{ path: string | null; failed?: string[]; error?: string }>
    /** 返回 imported / skipped 两个**会话 id 数组**（`preload.ts` 的 `importSessionLog` 实测形状）。 */
    importSessionLog?: () => Promise<{ imported: string[]; skipped: string[]; cancelled?: boolean; error?: string }>
    deleteSession?: (sessionId: string) => Promise<{ deleted: boolean; wasLive?: boolean; cancelled?: boolean; error?: string }>
  }
  /**
   * 官方快捷键服务的窄化面（`ctx.shortcuts`，celer 行未禁）。
   *
   * `config.getSnapshot().revision` 是 **UUID 字符串**（`Branded<'ShortcutRevision'>`），
   * 不是数字；`edit` 返回 `{ status, snapshot }` 判成功看 `status === 'saved'`。
   */
  readonly shortcuts?: {
    readonly catalog: { getSnapshot(): readonly ShortcutCatalogRow[]; subscribe(l: () => void): () => void }
    readonly config: { getSnapshot(): ShortcutConfigRow; subscribe(l: () => void): () => void }
    readonly edit: (edit: ShortcutEditRow, revision: string) => Promise<ShortcutSaveRow>
  }
  /** 宿主 RPC 调用（`/api/<ns>/<method>`；服务未提供时为 undefined）。 */
  readonly rpc?: <T = unknown>(service: string, method: string, args?: Record<string, unknown>) => Promise<T>
  /**
   * 记忆只读面（`memory/listFacts` 的窄化；celer 下 `@corum/corum-memory` 若在册则可读）。
   *
   * 参数形状按 gateway 约定包一层 `{ input: filter }`；只看不写。
   */
  readonly memory?: {
    readonly listFacts: (filter?: MemoryFactFilter) => Promise<readonly MemoryFactView[]>
  }
  /**
   * 项目只读面（`workspaces` 服务的窄化；S4 / S5 用）。
   *
   * 项目经验维度已在后端移除 —— 这里只提供**真实工作区列表**供 S4 列表与
   * S5 标题取值，不伪造项目记忆数据。
   */
  readonly projects?: {
    readonly list: () => readonly ProjectOption[]
    readonly subscribe: (listener: () => void) => () => void
  }
  /** 应用版本 / 平台（诊断页用；不伪造，取不到给空串）。 */
  readonly appInfo?: () => { version: string; platform: string; electron: string }
  /**
   * 当前组合是否挂了某插件（按 `window.__DSH_BOOT__.entries` 的包名判）。
   *
   * 为什么要这个：celer 内置 combo 的 `plugins: []` ⇒ `corumAgent/listProfiles` 一类
   * RPC 打到 host 会 **404**（浏览器 network 层记一条 console error）。页面先问一句
   * 「插件在不在」，不在就给事实说明，**不发那一次必然 404 的请求**。
   */
  readonly hasPlugin?: (packageName: string) => boolean
  /** 凭据读写面（`ctx.remote.credentials` 的窄化；值永不过线，只读 configured/source）。 */
  readonly credentials?: {
    describe(refs: readonly string[]): Promise<{ ok: boolean; value?: Record<string, { configured: boolean; source?: string; writable: boolean }>; error?: { message: string } }>
    set(ref: string, value: string): Promise<{ ok: boolean; error?: { message: string } }>
    unset(ref: string): Promise<{ ok: boolean; error?: { message: string } }>
  }
  /** 官方设置文档（`remote.settings.openSettingsDocument`，诊断页「打开 settings.yaml」）。 */
  readonly openSettingsDocument?: () => Promise<{ opened: boolean }>
}

/** 快捷键目录行（`ctx.shortcuts.catalog` 的窄化子集）。 */
export interface ShortcutCatalogRow {
  readonly id: string
  readonly label: string
  readonly keys: readonly string[]
  readonly modified: boolean
}

/** 快捷键配置快照（`revision` 是 UUID 字符串）。 */
export interface ShortcutConfigRow {
  readonly revision: string
  readonly status: 'loading' | 'ready' | 'unreadable'
  readonly usingDefaults: boolean
}

/** 快捷键编辑形态。 */
export type ShortcutEditRow =
  | { readonly type: 'reset-all' }
  | { readonly type: 'reset'; readonly id: string }
  | { readonly type: 'set'; readonly id: string; readonly binding: unknown }

/** 快捷键保存结果（`status === 'saved'` 判成功）。 */
export interface ShortcutSaveRow {
  readonly status: 'saved' | 'stale' | 'unreadable' | 'write-failed' | 'not-ready' | 'conflict'
  readonly snapshot: ShortcutConfigRow
}

/** 记忆存续期档位（`corum-memory` 的四档；S3/S5 表格「层」列）。 */
export type MemoryRetention = 'temporary' | 'short' | 'long' | 'permanent'

/** `memory/listFacts` 的过滤条件（窄化子集）。 */
export interface MemoryFactFilter {
  readonly agentId?: string
  readonly source?: string
  readonly includeExpired?: boolean
}

/** 记忆条目视图（`memory/listFacts` 的窄化子集，S3/S5 表格逐列取值）。 */
export interface MemoryFactView {
  readonly id: string
  readonly fact: string
  readonly retention?: MemoryRetention
  readonly importance?: number
  readonly readCount?: number
  readonly createdAt?: number
  readonly expiresAt?: number | null
  readonly agentId?: string
  readonly source?: string
  readonly entity?: string
  readonly relation?: string
}

/** 真实工作区项目（S4 列表行 / S5 标题取值）。 */
export interface ProjectOption {
  readonly id: string
  readonly name: string
  readonly path: string
}

/**
 * 从设置镜像快照里取一个命名空间的视图。
 * @param snapshot - 镜像快照。
 * @param ns - 命名空间名。
 * @returns 视图；不在册时 undefined。
 */
export function findNamespace(
  snapshot: SettingsSnapshot | undefined,
  ns: string,
): SettingsNamespaceView | undefined {
  return snapshot?.view?.namespaces.find(n => n.ns === ns)
}

/**
 * 取一个命名空间的用户层（`user`）与合成层（`value`），并给出「该键是否被覆盖」。
 *
 * 设置中心的「已修改」判据 = `user[field] !== undefined`（与旧壳同一口径）。
 * @param snapshot - 镜像快照。
 * @param ns - 命名空间名。
 * @param field - 字段名。
 * @returns `{ value, overridden, writable, revision }`。
 */
export function readField<T = unknown>(
  snapshot: SettingsSnapshot | undefined,
  ns: string,
  field: string,
): { value: T | undefined; overridden: boolean; writable: boolean; revision: number | undefined } {
  const view = findNamespace(snapshot, ns)
  const user = (view?.user ?? {}) as Record<string, unknown>
  const resolved = (view?.value ?? {}) as Record<string, unknown>
  return {
    value: (user[field] !== undefined ? user[field] : resolved[field]) as T | undefined,
    overridden: user[field] !== undefined,
    writable: snapshot?.view?.writable === true,
    revision: view?.revision,
  }
}

/**
 * 设置镜像是否处于可用（可选择/可写）态。
 *
 * `status` 为 `loading` / `idle` 时描述还没到 ⇒ 报表类控件一律禁用，避免把
 * 「还没读到」显示成「用户没设过」。
 * @param snapshot - 镜像快照。
 * @returns 可写且已就绪为 true。
 */
export function isSettingsReady(snapshot: SettingsSnapshot | undefined): boolean {
  if (snapshot === undefined) return false
  if (snapshot.view?.writable !== true) return false
  return snapshot.status !== 'loading' && snapshot.status !== 'idle'
}

/**
 * 把一个字段的写入折成 op 数组（`value === undefined` ⇒ unset，回落合成值）。
 * @param field - 字段名。
 * @param value - 新值；undefined 表示清除用户覆盖。
 * @returns 操作数组。
 */
export function fieldOp(field: string, value: unknown): SettingsOp[] {
  return value === undefined
    ? [{ op: 'unset', path: [field] }]
    : [{ op: 'set', path: [field], value }]
}

/** 外观页「界面字号」的档位（按设计稿：小 / 默认 / 大）。 */
export const UI_FONT_SCALE_STEPS = [
  { id: 'small', label: '小', px: 12 },
  { id: 'default', label: '默认', px: 14 },
  { id: 'large', label: '大', px: 16 },
] as const

/**
 * 把界面字号（px）映射到档位 id（就近取档）。
 * @param px - 基准字号。
 * @returns 档位 id。
 */
export function uiFontScaleStepOf(px: number): string {
  let best = UI_FONT_SCALE_STEPS[1] as (typeof UI_FONT_SCALE_STEPS)[number]
  let bestDelta = Number.POSITIVE_INFINITY
  for (const step of UI_FONT_SCALE_STEPS) {
    const delta = Math.abs(step.px - px)
    if (delta < bestDelta) { best = step; bestDelta = delta }
  }
  return best.id
}

/** 设置页 id（与设计稿导航 19 项一一对应；顺序见 {@link SETTINGS_NAV}）。 */
export type SettingsSectionId =
  | 'appearance' | 'editor' | 'terminal' | 'shortcuts'
  | 'models' | 'permissions' | 'hooks' | 'agent-presets' | 'team'
  | 'memory-settings' | 'memory-agents' | 'memory-project'
  | 'account' | 'privacy' | 'data' | 'sessions'
  | 'web-search' | 'browser'
  | 'diagnostics'

/** 导航分组 id（设计稿 settings-nav-v4 的 sec 标题）。 */
export type SettingsNavGroupId = 'general' | 'agent' | 'memory' | 'data' | 'extensions' | 'system'

/** 一条导航项（设计稿 `nav-item · <label>`）。 */
export interface SettingsNavItem {
  readonly id: SettingsSectionId
  readonly label: string
  /** 导航图标（设计稿 lucide 小写名，如 `palette` / `monitor-play`；由组件侧映射为组件）。 */
  readonly icon: string
  /** 导航上的可选角标（如 Beta / 规划中）。 */
  readonly badge?: string
}

/** 一个导航分组（`sec · <title>`）。 */
export interface SettingsNavGroup {
  readonly id: SettingsNavGroupId
  readonly title: string
  readonly items: readonly SettingsNavItem[]
}

/**
 * 导航树（`设置中心.pen` → `settings-nav-v4` `mu8Fo`，6 组 **19 项**，逐字照抄）。
 *
 * 与设计稿一致：搜索框之下按 `通用 / 智能体 / 记忆 / 数据与隐私 / 扩展 / 系统` 六组
 * 分组；组内顺序即 `order`（不另设 order 字段——数组顺序就是设计稿的视觉顺序）。
 */
export const SETTINGS_NAV: readonly SettingsNavGroup[] = [
  {
    id: 'general',
    title: '通用',
    items: [
      { id: 'appearance', label: '外观与通知', icon: 'palette' },
      { id: 'editor', label: '编辑器', icon: 'code' },
      { id: 'terminal', label: '终端', icon: 'terminal' },
      { id: 'shortcuts', label: '快捷键', icon: 'keyboard' },
    ],
  },
  {
    id: 'agent',
    title: '智能体',
    items: [
      { id: 'models', label: '模型', icon: 'cpu' },
      { id: 'permissions', label: '权限与沙箱', icon: 'shield-check' },
      { id: 'hooks', label: '自动化', icon: 'workflow' },
      { id: 'agent-presets', label: 'Agent 预设', icon: 'sparkles' },
      { id: 'team', label: '团队', icon: 'users' },
    ],
  },
  {
    id: 'memory',
    title: '记忆',
    items: [
      { id: 'memory-settings', label: '全局设置', icon: 'brain' },
      { id: 'memory-agents', label: '智能体记忆', icon: 'bot' },
      { id: 'memory-project', label: '项目经验', icon: 'folder' },
    ],
  },
  {
    id: 'data',
    title: '数据与隐私',
    items: [
      { id: 'account', label: '账户与用量', icon: 'user' },
      { id: 'privacy', label: '隐私', icon: 'shield' },
      { id: 'data', label: '数据管理', icon: 'database' },
      { id: 'sessions', label: '会话管理', icon: 'history' },
    ],
  },
  {
    id: 'extensions',
    title: '扩展',
    items: [
      { id: 'web-search', label: '联网搜索', icon: 'globe' },
      { id: 'browser', label: '浏览器自动化', icon: 'monitor-play' },
    ],
  },
  {
    id: 'system',
    title: '系统',
    items: [
      { id: 'diagnostics', label: '诊断', icon: 'stethoscope' },
    ],
  },
]

/** 导航项总数（设计稿 settings-nav-v4 实为 19 项：4+5+3+4+2+1）。 */
export const SETTINGS_NAV_ITEM_COUNT = SETTINGS_NAV.reduce((n, g) => n + g.items.length, 0)

/**
 * 按 id 找导航项（含它所属分组）。
 * @param id - 设置页 id。
 * @returns 导航项与分组；找不到返回 undefined。
 */
export function findNavItem(id: SettingsSectionId): { group: SettingsNavGroup; item: SettingsNavItem } | undefined {
  for (const group of SETTINGS_NAV) {
    const item = group.items.find(i => i.id === id)
    if (item !== undefined) return { group, item }
  }
  return undefined
}

/**
 * 导航搜索过滤（设计稿「搜索设置…」输入框；**不搜内容只搜导航标签与分组名**）。
 *
 * @param query - 用户输入（忽略大小写与首尾空白）。
 * @returns 命中分组的过滤副本（空 query 返回全部）。
 */
export function filterSettingsNav(query: string): readonly SettingsNavGroup[] {
  const q = query.trim().toLowerCase()
  if (q === '') return SETTINGS_NAV
  const out: SettingsNavGroup[] = []
  for (const group of SETTINGS_NAV) {
    const hitGroup = group.title.toLowerCase().includes(q)
    const items = hitGroup
      ? group.items
      : group.items.filter(item => item.label.toLowerCase().includes(q))
    if (items.length > 0) out.push({ ...group, items })
  }
  return out
}

/**
 * 把「导航搜索无结果」判定收成一处（设计稿「整窗 · 搜索无结果」态）。
 * @param groups - {@link filterSettingsNav} 的结果。
 * @returns 无任何命中为 true。
 */
export function isNavEmpty(groups: readonly SettingsNavGroup[]): boolean {
  return groups.length === 0
}
