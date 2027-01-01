/**
 * corum-desktop preload: exposes the `window.corumDesktop` IPC bridge to the
 * page. Sandboxed (CJS), so only ipcRenderer/contextBridge are reachable; the
 * renderer never touches Electron APIs directly.
 * @module corum-desktop/electron/preload
 */

import { contextBridge, ipcRenderer } from 'electron'
import type { StartupThemeCatalog, StartupThemeInfo } from './startup-themes.ts'
import type { DefaultSessionDirectoryStatus } from '../host/default-session-directory-status.ts'
import { defaultDirectoryReloadUrl, type DefaultDirectoryReloadOptions } from './default-directory-reload-url.ts'

const floatingListeners = new Set<(slotKey: string, detached: boolean) => void>()
const floatingDragListeners = new Set<(payload: { slotKey: string; dragging: boolean; x?: number; y?: number }) => void>()
const nativeNotificationClickListeners = new Set<(payload: { notificationId: string | null }) => void>()
const notificationCenterListeners = new Set<() => void>()
const maximizeListeners = new Set<(maximized: boolean) => void>()
const builtinBrowserStateListeners = new Set<(event: BuiltinBrowserBridgeEvent) => void>()
/** 启动诊断的渲染层视图（字段与 host 侧 `BootDiagnostics` 一致）。 */
export interface BootDiagnosticsInfo {
  generatedAt: string
  hostVersion: string
  profileName: string
  supportedApis: readonly number[]
  skipped: Array<{ packageName: string; reason: string; detail: string }>
  undeclared: string[]
  /**
   * 启动后自查发现的**可选条目装配失败**（host 侧 `assembly-diagnose.ts`）。
   * 与 `skipped` 的区别：这些条目**进了** loader（所以会出现在 `pluginManager/list` 里、
   * 用户能在插件中心看到它），但装配失败、fiber 永远为空 —— vendor 只说 `failed to import`。
   */
  assemblyFailures?: Array<{
    id: string
    packageName: string
    cause: 'no-apply' | 'assembly-other' | 'import-failed'
    reason: string
    causes: readonly string[]
    namespaceKeys: readonly string[]
    hasApply: boolean
    inject?: string
  }>
}

type StartupStatus = { phase: 'loading' | 'ready' | 'error'; stage?: 'env' | 'plugins' | 'mounting'; progress?: number; message?: string }

/** 内置浏览器操作的结果（与主进程 `BuiltinBrowserResult` 同形）。 */
export interface BuiltinBrowserBridgeResult {
  readonly ok: boolean
  readonly error?: string
  readonly state?: {
    readonly targetId: string
    readonly url: string
    readonly title: string
    readonly canGoBack: boolean
    readonly canGoForward: boolean
  }
}

/**
 * 主进程推来的内置浏览器状态事件（与 `browser-view-policy.ts` 的 `BuiltinBrowserEvent` 同形）。
 *
 * 通道名在这里**字面量**写死（不 import 主进程模块）：preload 是 sandboxed CJS，只认
 * `ipcRenderer`；跨 bundle 共享常量会按红线 1 拆成两份，故契约是「两处逐字相同」。
 *
 * `error` 是**此刻**的加载错误（null = 没有）：主进程是唯一所有者，渲染层只应用。
 * `state` 为 null = 此刻没有视图可快照（动作被拒 / 视图未开），此时仍要显示 `error`。
 */
export type BuiltinBrowserBridgeEvent =
  | { readonly kind: 'state'; readonly state: NonNullable<BuiltinBrowserBridgeResult['state']> | null; readonly error: string | null }
  | { readonly kind: 'closed'; readonly state: null; readonly error: null }

ipcRenderer.on('corum:builtin-browser-state', (_event, payload: BuiltinBrowserBridgeEvent) => {
  for (const listener of [...builtinBrowserStateListeners]) listener(payload)
})
const startupListeners = new Set<(status: StartupStatus) => void>()
ipcRenderer.on('corum:startup-status', (_event, status: StartupStatus) => {
  for (const listener of startupListeners) listener(status)
})

ipcRenderer.on('corum:maximize-change', (_event, maximized: boolean) => {
  for (const listener of [...maximizeListeners]) listener(maximized)
})

ipcRenderer.on('corum:floating-change', (_event, payload: { slotKey: string; detached: boolean }) => {
  for (const listener of [...floatingListeners]) listener(payload.slotKey, payload.detached)
})

ipcRenderer.on('corum:floating-drag', (_event, payload: { slotKey: string; dragging: boolean; x?: number; y?: number }) => {
  for (const listener of [...floatingDragListeners]) listener(payload)
})

// 系统通知被点击：主进程已唤醒/聚焦窗口，这里把 id 交给 renderer 执行跳转。
ipcRenderer.on('corum:native-notification-clicked', (_event, payload: { notificationId: string | null }) => {
  for (const listener of [...nativeNotificationClickListeners]) listener(payload)
})

// 托盘菜单点了「通知中心」：主进程已显示窗口，这里让 renderer 展开自己的通知面板。
ipcRenderer.on('corum:open-notification-center', () => {
  for (const listener of [...notificationCenterListeners]) listener()
})

/**
 * `window.corumDesktop` 的形状（桥的权威声明）。AGENTS.md 红线 1 的合法 window
 * 挂载例外：只写一次、只读；消费侧按红线 3 用**本地能力接口**收窄自己用到的那
 * 几个方法（tray-bridge / session-archive 的既有形态），不 import 本文件。
 */
export interface CorumDesktopBridge {
  getDefaultSessionDirectory: () => Promise<DefaultSessionDirectoryStatus>
  pickDefaultSessionDirectory: () => Promise<string | null>
  migrateDefaultSessionDirectory: (path: string) => Promise<DefaultSessionDirectoryStatus>
  reloadDefaultSessionDirectory: (options?: DefaultDirectoryReloadOptions) => Promise<void>
  getEditorDisplayPrefs: () => Promise<unknown>
  setEditorDisplayPrefs: (prefs: unknown) => Promise<void>
  /**
   * 外观本地偏好（界面字体 / 界面字号 / 界面密度）——落 home（`desktop-settings.json`）。
   *
   * 不能放渲染层 `localStorage`：host webserver 绑临时端口，每次重启都是全新 origin
   * ⇒ 读回 null（docs/LESSONS.md §10.31；2026-12-21 Windows 真机复现）。
   */
  getAppearancePrefs: () => Promise<unknown>
  setAppearancePrefs: (prefs: unknown) => Promise<unknown>
  /**
   * 读「上次选中的会话」（#258：host 重启后整页重载，把用户带回原会话）。
   *
   * 落在 home 而非渲染层：webserver 绑临时端口，同源判定含端口 ⇒ 每次重启都是
   * 全新 origin，`localStorage` 天然为空（2026-12-11 实测）。
   *
   * 返回 `null` = 没有记录 / 记录损坏；**记录里的会话可能已不存在**，有效性由
   * 调用方用会话列表判定。
   */
  getLastSession: () => Promise<{ sessionId: string; at: number } | null>
  /** 记下当前选中的会话；**空串 = 清掉记录**（对应 clearSelection）。 */
  setLastSession: (sessionId: string) => Promise<void>
  listStartupThemes: () => Promise<StartupThemeCatalog>
  importStartupTheme: () => Promise<{ cancelled: boolean; theme?: StartupThemeInfo }>
  selectStartupTheme: (id: string) => Promise<void>
  /**
   * 删除已安装的启动主题。
   *
   * `options.confirmed === true` 表示**调用方已在应用内确认过**（设置了带警示文案的
   * ConfirmDialog），此时跳过主进程的原生确认弹窗，避免「先弹应用内确认、再弹系统确认」的双重确认；
   * 不传则保持旧语义（主进程原生确认弹窗，默认取消）。
   */
  deleteStartupTheme: (id: string, options?: { confirmed?: boolean }) => Promise<{ cancelled: boolean }>
  previewStartupTheme: (id: string) => Promise<void>
  getStartupAnimationEnabled: () => Promise<boolean>
  setStartupAnimationEnabled: (enabled: boolean) => Promise<boolean>
  getStartupStatus: () => Promise<StartupStatus | undefined>
  onStartupStatus: (callback: (status: StartupStatus) => void) => () => void
  finishStartup: () => void
  retryStartup: () => void
  /**
   * 实际运行平台（'darwin' | 'linux' | 'win32'）——渲染层的**平台行为事实源**
   * （docs/PLAN-2026-10-07 §3③：渲染层经 preload 同步查平台；合法 window 挂载，
   * 「写一次、只读」，与 `__DSH_BOOT__` 同类）。同步而非 Promise：平台是启动期
   * 常量，异步拉取会迫使所有消费面变异步。**行为决策只跟随它**（= host 侧
   * `getPlatform()` 的同一事实）；「这份产物是为谁打的」（烘入目标）仅供
   * 诊断，经 `getBakedTargetPlatform` 取，**禁止用于选实现**。
   */
  getPlatform: () => 'darwin' | 'linux' | 'win32'
  /**
   * 启动诊断（profile 预检结果）。host 死在装载阶段时，这是 renderer 唯一
   * 能拿到「哪个插件被跳过、为什么」的通道。无诊断时返回 undefined。
   */
  getBootDiagnostics: () => Promise<BootDiagnosticsInfo | undefined>
  /** 烘入的目标平台（诊断用；dev 态为 undefined）。禁止用于选实现。 */
  getBakedTargetPlatform: () => 'darwin' | 'linux' | 'win32' | undefined
  /** 应用版本号（读 `packages/desktop/package.json`）：品牌行的版本小字用。 */
  getAppVersion: () => Promise<string>
  /**
   * 构建渠道：`release` = 正式发布产物，`local` = 本地构建。
   *
   * 本地包与线上包的**版本号完全相同**（都读 package.json），没有这个标识就无法
   * 分辨手上的是哪一个。判据由打包期写入 Resources/host/build-channel。
   */
  getBuildChannel: () => Promise<'release' | 'local'>
  /** dsh 基座版本号（实际安装的官方锚点包）：只进「复制诊断信息」，不在界面单独展示。 */
  getDshBaselineVersion: () => Promise<string | undefined>
  /** 重启安装已下载的更新（spawn 安装脚本 → quit → 替换 → 重启）。 */
  installUpdate: (downloadedPath: string) => Promise<{ ok: boolean; error?: string }>
  /**
   * 上次「退出时安装」的结果（Windows，2026-12-11）。
   *
   * `failed` = 安装器跑过但版本没前进（装失败）。渲染层必须让用户看见。
   */
  getExitInstallOutcome: () => Promise<
    { kind: 'none' } | { kind: 'applied'; version: string } | { kind: 'failed'; version: string }
  >
  /** Dev: hot-restart the host bridge child (host-side code changed). */
  restartHost: () => Promise<{ ok: boolean }>
  /** Open one slot's content in a detached floating window (?floating=<slotKey>). */
  openFloating: (slotKey: string) => Promise<{ ok: boolean; error?: string }>
  /** Close a detached floating window; omitted slotKey closes them all. */
  closeFloating: (slotKey?: string) => Promise<{ ok: boolean; closed: number }>
  /** 发一条系统通知（见实现处的完整说明）。 */
  notifyNative: (request: {
    title: string
    body?: string
    silent?: boolean
    notificationId?: string
  }) => Promise<{ ok: boolean; error?: string }>
  /** 订阅系统通知点击。 */
  onNativeNotificationClick: (callback: (payload: { notificationId: string | null }) => void) => () => void
  /** 把未读数推给主进程（菜单栏标题上的数字）。 */
  setNotificationCount: (count: { unread: number; total: number }) => void
  /** 取「常驻模式」一次性提示的展示资格。 */
  getTrayHint: () => Promise<{ resident: boolean; firstTime: boolean }>
  /** 主进程托盘菜单点了「通知中心」→ 展开渲染层的通知面板。 */
  onOpenNotificationCenter: (callback: () => void) => () => void
  /** Main window: subscribe to slot detach/restore (floating open/close). */
  onFloatingChange: (callback: (slotKey: string, detached: boolean) => void) => () => void
  /** Main window: subscribe to floating-window drag coordinates (live dock preview). */
  onFloatingDrag: (callback: (payload: { slotKey: string; dragging: boolean; x?: number; y?: number }) => void) => () => void
  /** Save one session's log ZIP via a native save dialog. */
  saveSessionLog: (sessionId: string) => Promise<{ path: string | null; error?: string }>
  /**
   * Export several sessions' logs into ONE zip via a native save dialog.
   * Each member is that session's own export zip (importable individually).
   * `failed` names the ids the host could not build (skipped, not fatal).
   */
  exportSessionsZip: (sessionIds: string[]) => Promise<{ path: string | null; failed?: string[]; error?: string }>
  /** Import session log ZIP(s) via a native open dialog. */
  importSessionLog: () => Promise<{ imported: string[]; skipped: string[]; cancelled?: boolean; error?: string }>
  /** Physically delete one session after a native confirm dialog. */
  deleteSession: (sessionId: string) => Promise<{ deleted: boolean; wasLive?: boolean; cancelled?: boolean; error?: string }>
  /** Pick a working directory via a native open-directory dialog (project cwd). */
  pickDirectory: (options?: { title?: string; defaultPath?: string }) => Promise<{ path: string | null; cancelled?: boolean; error?: string }>
  /** Pick a file via a native open-file dialog (e.g. extension-pack ZIP import). */
  pickFile: (options?: { title?: string; defaultPath?: string; filters?: Array<{ name: string; extensions: string[] }> }) => Promise<{ path: string | null; cancelled?: boolean; error?: string }>
  /** 原生保存文件对话框（只选保存路径，调用方负责写盘；取消返回 `{ path: null, cancelled: true }`）。 */
  saveFileDialog: (options?: { title?: string; defaultPath?: string; filters?: Array<{ name: string; extensions: string[] }> }) => Promise<{ path: string | null; cancelled?: boolean; error?: string }>
  /**
   * 在系统文件管理器中**揭示**一个已存在的文件（更新面板「打开所在目录」）。
   * 只揭示、不执行；路径不存在时返回 `{ ok: false }`。
   */
  showItemInFolder: (path: string) => Promise<{ ok: boolean; error?: string }>
  /** 壳层 combo 管理页：读取所有已配置且可用的 combo。 */
  listCombos: () => Promise<unknown[]>
  /** 壳层 combo 管理页：按 combo 注入 env/cwd/覆盖规则并启动 dsh host。 */
  launchCombo: (id: string) => Promise<{ ok: boolean; error?: string }>
  /** 记录 combo 使用时间。 */
  touchCombo: (id: string) => Promise<{ ok: boolean }>
  /**
   * 窗口控制（无原生标题栏平台的自绘按钮用）。
   *
   * 仅 win32 / linux 有意义（它们用 `titleBarStyle:'hidden'` 移除了原生栏，
   * 渲染层右上角自绘三个按钮）。macOS 用 `hiddenInset` 保留了系统红绿灯，
   * 不需要这套。这些方法是纯主进程窗口操作，无返回值载荷。
   */
  minimizeWindow: () => void
  /** 最大化 ⟷ 还原（toggle）。 */
  toggleMaximizeWindow: () => void
  /** 关闭主窗口（走 `close` 事件 ⇒ 托盘常驻时 hide、否则 quit）。 */
  closeWindow: () => void
  /** 查询窗口当前是否最大化（自绘按钮的图标态用）。 */
  isMaximized: () => Promise<boolean>
  /** 订阅最大化态变化（按钮图标跟着切）。 */
  onMaximizeChange: (callback: (maximized: boolean) => void) => () => void
  /**
   * 用系统默认浏览器打开外链（只放行 http/https，其余 scheme 由主进程拒绝）。
   *
   * 渲染层**不能用 `window.open` 代替**：壳的 webContents 会把它当新窗口处理
   * （被拦，或开出一个没有壳的裸窗口）。外链只有这一条路。
   */
  openExternal: (url: string) => Promise<{ ok: boolean; error?: string }>
  /**
   * 内置浏览器（右侧编辑器/资源浏览器区域拉起的真 WebContentsView）。
   *
   * 面板只画工具条 + 占位 div：真正的网页渲染在主进程的 WebContentsView 里，
   * 占位矩形经 `setBuiltinBrowserBounds` 上报。导航白名单（只放行 http/https、
   * 拒绝 file:/javascript:/data:/blob:/devtools:/corumapp: 与任何 loopback）、
   * 权限双关死、独立 partition、绝不挂 preload —— 全部在主进程 `browser-view.ts`。
   *
   * 返回 `{ ok:false, error }` 表示被拒/失败（不抛）；`state` 是当前 URL/标题/
   * 历史可用性（工具条据此禁用后退/前进）。
   */
  openBuiltinBrowser: (url?: string) => Promise<BuiltinBrowserBridgeResult>
  navigateBuiltinBrowser: (url: string) => Promise<BuiltinBrowserBridgeResult>
  builtinBrowserBack: () => Promise<BuiltinBrowserBridgeResult>
  builtinBrowserForward: () => Promise<BuiltinBrowserBridgeResult>
  builtinBrowserReload: () => Promise<BuiltinBrowserBridgeResult>
  /** 上报占位矩形（视口坐标，DIP；主进程转 contentView 坐标后 setBounds）。 */
  setBuiltinBrowserBounds: (rect: { x: number; y: number; width: number; height: number }) => Promise<BuiltinBrowserBridgeResult>
  closeBuiltinBrowser: () => Promise<BuiltinBrowserBridgeResult>
  /**
   * **只读**状态查询（IPC `corum:browser-state`）——唯一的非动作方法。
   *
   * 未打开时返回 `{ ok: true }` 且**没有 `state` 字段**（不是错误）：「没开」与
   * 「查失败」必须是两种答案，调用方据此判断 `open: false` 还是报错。
   */
  builtinBrowserState: () => Promise<BuiltinBrowserBridgeResult>
  /**
   * 订阅主进程推来的内置浏览器状态（导航落地 / 标题变化 / 加载失败 / 被关掉）。
   *
   * 为什么必须有它：面板此前**只在动作返回值里**拿 state，于是 view 内部发生的导航
   * （页面内链接、`location.href`、前进/后退）与**别处**关掉 view（工具
   * `cdp_builtin_browser_close`）都不会同步到工具条 —— 地址栏是空的、面板不收起、
   * 失败提示一直挂着（2026-12-09 实测缺陷）。返回退订函数。
   */
  onBuiltinBrowserState: (callback: (event: BuiltinBrowserBridgeEvent) => void) => () => void
}

/**
 * 打包链 tsdown `define` 烘入的目标平台（preload 与 main 同一条打包链注入）。
 * dev 态未烘入时标识符不存在，读取走 typeof 守卫。仅供诊断，禁止用于选实现。
 */
declare const __CORUM_TARGET_PLATFORM__: string | undefined

const RUNTIME_PLATFORM = process.platform as 'darwin' | 'linux' | 'win32'
const BAKED_TARGET_PLATFORM: 'darwin' | 'linux' | 'win32' | undefined =
  typeof __CORUM_TARGET_PLATFORM__ === 'undefined'
    ? undefined
    : __CORUM_TARGET_PLATFORM__ as 'darwin' | 'linux' | 'win32'

contextBridge.exposeInMainWorld('corumDesktop', {
  getDefaultSessionDirectory: (): Promise<DefaultSessionDirectoryStatus> => ipcRenderer.invoke('corum:default-directory-get'),
  pickDefaultSessionDirectory: (): Promise<string | null> => ipcRenderer.invoke('corum:default-directory-pick'),
  migrateDefaultSessionDirectory: (path: string): Promise<DefaultSessionDirectoryStatus> => ipcRenderer.invoke('corum:default-directory-migrate', path),
  reloadDefaultSessionDirectory: async (options?: DefaultDirectoryReloadOptions): Promise<void> => {
    const url: string = await ipcRenderer.invoke('corum:default-directory-reload')
    ;(globalThis as unknown as { location: { replace(url: string): void } }).location.replace(defaultDirectoryReloadUrl(url, options))
  },
  getEditorDisplayPrefs: (): Promise<unknown> => ipcRenderer.invoke('corum:editor-display-get'),
  setEditorDisplayPrefs: (prefs: unknown): Promise<void> => ipcRenderer.invoke('corum:editor-display-set', prefs),
  getAppearancePrefs: (): Promise<unknown> => ipcRenderer.invoke('corum:appearance-get'),
  setAppearancePrefs: (prefs: unknown): Promise<unknown> => ipcRenderer.invoke('corum:appearance-set', prefs),
  getWorkspaceManualOrders: (): Promise<Record<string, string[]>> =>
    ipcRenderer.invoke('corum:workspace-orders-get'),
  setWorkspaceManualOrder: (workspaceId: string, order: string[]): Promise<void> =>
    ipcRenderer.invoke('corum:workspace-order-set', workspaceId, order),
  /** 工作区列表的排序（手动拖拽顺序）与置顶（最新置顶在最前）；`pinnedSessions` = 任务列表散会话置顶。 */
  getWorkspaceListPrefs: (): Promise<{ sortMode: 'recency' | 'manual'; manualOrder: string[]; pinned: string[]; pinnedSessions: string[] }> =>
    ipcRenderer.invoke('corum:workspace-list-prefs-get'),
  setWorkspaceListPrefs: (prefs: Partial<{ sortMode: 'recency' | 'manual'; manualOrder: string[]; pinned: string[]; pinnedSessions: string[] }>): Promise<{ sortMode: 'recency' | 'manual'; manualOrder: string[]; pinned: string[]; pinnedSessions: string[] }> =>
    ipcRenderer.invoke('corum:workspace-list-prefs-set', prefs),
  getLastSession: (): Promise<{ sessionId: string; at: number } | null> =>
    ipcRenderer.invoke('corum:last-session-get'),
  setLastSession: (sessionId: string): Promise<void> =>
    ipcRenderer.invoke('corum:last-session-set', sessionId),
  listStartupThemes: (): Promise<StartupThemeCatalog> => ipcRenderer.invoke('corum:startup-themes-list'),
  importStartupTheme: (): Promise<{ cancelled: boolean; theme?: StartupThemeInfo }> => ipcRenderer.invoke('corum:startup-themes-import'),
  selectStartupTheme: (id: string): Promise<void> => ipcRenderer.invoke('corum:startup-themes-select', id),
  deleteStartupTheme: (id: string, options?: { confirmed?: boolean }): Promise<{ cancelled: boolean }> =>
    // 传对象而不是裸 id：主进程据此知道「应用内已确认」，从而不再弹原生确认框。
    ipcRenderer.invoke('corum:startup-themes-delete', { id, confirmed: options?.confirmed === true }),
  previewStartupTheme: (id: string): Promise<void> => ipcRenderer.invoke('corum:startup-themes-preview', id),
  /**
   * 实际运行平台（process.platform，写一次只读的模块常量）。同步返回：
   * 平台是启动期常量，不值得为它走 IPC（异步会迫使消费面全变异步）。
   */
  getPlatform: (): 'darwin' | 'linux' | 'win32' => RUNTIME_PLATFORM,
  getBootDiagnostics: (): Promise<BootDiagnosticsInfo | undefined> => ipcRenderer.invoke('corum:boot-diagnostics'),
  getStartupAnimationEnabled: (): Promise<boolean> => ipcRenderer.invoke('corum:startup-animation-get'),
  setStartupAnimationEnabled: (enabled: boolean): Promise<boolean> => ipcRenderer.invoke('corum:startup-animation-set', enabled),
  getStartupStatus: (): Promise<StartupStatus | undefined> => ipcRenderer.invoke('corum:startup-status-get'),
  onStartupStatus: (callback: (status: StartupStatus) => void): (() => void) => {
    startupListeners.add(callback)
    return () => { startupListeners.delete(callback) }
  },
  finishStartup: (): void => { ipcRenderer.send('corum:startup-finish') },
  retryStartup: (): void => { ipcRenderer.send('corum:startup-retry') },

  /** 烘入的目标平台（诊断用；dev 态 undefined）。禁止用于选实现。 */
  getBakedTargetPlatform: (): 'darwin' | 'linux' | 'win32' | undefined => BAKED_TARGET_PLATFORM,

  /**
   * 应用版本号（主进程 `app.getVersion()`）。IPC 而不是 sendSync：同步 IPC 会
   * 阻塞 renderer，而版本号只在品牌行挂载时拉一次，异步足够（调用方缓存进
   * React state）。取不到时调用方静默不显示版本——桥不该为「拿不到一个字串」抛。
   */
  getAppVersion: (): Promise<string> =>
    ipcRenderer.invoke('corum:app-version'),

  getBuildChannel: (): Promise<'release' | 'local'> =>
    ipcRenderer.invoke('corum:build-channel'),

  getBuildTime: (): Promise<string> =>
    ipcRenderer.invoke('corum:build-time'),

  getDshBaselineVersion: (): Promise<string | undefined> =>
    ipcRenderer.invoke('corum:dsh-baseline-version'),

  /**
   * 更新日志（随包分发的 CHANGELOG.md 正文 + 其绝对路径）。
   * 面板内直接渲染正文；「在编辑器打开」用 path 走 corumEditor.openFile
   * （工作区外路径由 openExternalPreview 兜底成只读预览）。
   * 老产物没有该文件时解析为 null，调用方省略日志区而不是编造内容。
   */
  getChangelog: (): Promise<{ path: string; content: string } | null> =>
    ipcRenderer.invoke('corum:changelog'),

  /** 重启安装已下载的更新。 */
  installUpdate: (downloadedPath: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('corum:update-install', { downloadedPath }),

  /**
   * 上次「退出时安装」的结果（Windows）。
   *
   * `failed` = 安装器跑过但版本没前进（装失败）——渲染层必须让用户看见，
   * 否则就是「点了更新、什么都没发生」。
   */
  getExitInstallOutcome: (): Promise<
    { kind: 'none' } | { kind: 'applied'; version: string } | { kind: 'failed'; version: string }
  > => ipcRenderer.invoke('corum:update-exit-install-outcome'),

  /** Dev: hot-restart the host bridge child (host-side code changed). */
  restartHost: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('corum:host-restart'),

  /** Open one slot's content in a detached floating window (?floating=<slotKey>). */
  openFloating: (slotKey: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('corum:open-floating', { slotKey }),

  /**
   * Close a detached floating window. `slotKey` 缺省 = 关掉所有浮窗。
   * @returns `closed` = 实际关掉的数量（0 = 本来没开）。
   */
  closeFloating: (slotKey?: string): Promise<{ ok: boolean; closed: number }> =>
    ipcRenderer.invoke('corum:close-floating', slotKey === undefined ? {} : { slotKey }),

  /**
   * 发一条**系统通知**（macOS 通知中心）。返回 ok:false 表示平台不支持或失败，
   * 调用方应静默降级（应用内 toast 仍然在）。
   */
  notifyNative: (request: {
    title: string
    body?: string
    silent?: boolean
    notificationId?: string
  }): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('corum:notify-native', request),
  /** 订阅系统通知点击（主进程已唤醒窗口；这里执行跳转）。 */
  onNativeNotificationClick: (callback: (payload: { notificationId: string | null }) => void): (() => void) => {
    nativeNotificationClickListeners.add(callback)
    return () => {
      nativeNotificationClickListeners.delete(callback)
    }
  },

  // ── 托盘常驻（macOS 菜单栏）──────────────────────────────────────────

  /**
   * 把未读数推给主进程（菜单栏标题上的数字）。
   *
   * 单向 `send`（无返回值）：这是**显示**同步，renderer 不需要等待；主进程侧对
   * 形状做钳制（`ipc.ts`）。
   */
  setNotificationCount: (count: { unread: number; total: number }): void => {
    ipcRenderer.send('corum:notifications-count', count)
  },

  /**
   * 取「常驻模式」一次性提示的展示资格（renderer 的托盘桥装好后主动拉一次）。
   * @returns resident=当前是否托盘常驻；firstTime=这次该不该提示（拉取即落盘去重）。
   */
  getTrayHint: (): Promise<{ resident: boolean; firstTime: boolean }> =>
    ipcRenderer.invoke('corum:tray-hint'),
  /** 主进程托盘菜单点了「通知中心」→ 展开渲染层的通知面板。 */
  onOpenNotificationCenter: (callback: () => void): (() => void) => {
    notificationCenterListeners.add(callback)
    return () => {
      notificationCenterListeners.delete(callback)
    }
  },
  /** Main window: subscribe to slot detach/restore (floating open/close). */
  onFloatingChange: (callback: (slotKey: string, detached: boolean) => void): (() => void) => {
    floatingListeners.add(callback)
    return () => {
      floatingListeners.delete(callback)
    }
  },
  /** Main window: subscribe to floating-window drag coordinates (live dock preview). */
  onFloatingDrag: (callback: (payload: { slotKey: string; dragging: boolean; x?: number; y?: number }) => void): (() => void) => {
    floatingDragListeners.add(callback)
    return () => {
      floatingDragListeners.delete(callback)
    }
  },

  /** Save one session's log ZIP via a native save dialog; resolves the saved path or null when cancelled. */
  saveSessionLog: (sessionId: string): Promise<{ path: string | null; error?: string }> =>
    ipcRenderer.invoke('corum:save-session-log', { sessionId }),
  /** Export several sessions' logs into ONE zip via a native save dialog. */
  exportSessionsZip: (sessionIds: string[]): Promise<{ path: string | null; failed?: string[]; error?: string }> =>
    ipcRenderer.invoke('corum:export-sessions-zip', { sessionIds }),
  /** Import session log ZIP(s) via a native open dialog; resolves the import outcome. */
  importSessionLog: (): Promise<{ imported: string[]; skipped: string[]; cancelled?: boolean; error?: string }> =>
    ipcRenderer.invoke('corum:import-session-log'),
  /** Physically delete one session after a native confirm dialog; running sessions are refused. */
  deleteSession: (sessionId: string): Promise<{ deleted: boolean; wasLive?: boolean; cancelled?: boolean; error?: string }> =>
    ipcRenderer.invoke('corum:delete-session', { sessionId }),
  /** Pick a working directory via a native open-directory dialog (project cwd). */
  pickDirectory: (options?: { title?: string; defaultPath?: string }): Promise<{ path: string | null; cancelled?: boolean; error?: string }> =>
    ipcRenderer.invoke('corum:pick-directory', options ?? {}),
  /**
   * 在系统文件管理器中揭示一个已存在的文件（更新面板「打开所在目录」）。
   * @param path - 绝对路径（须存在）。
   * @returns 是否成功揭示。
   */
  showItemInFolder: (path: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('corum:show-item-in-folder', { path }),
  /** Pick a file via a native open-file dialog (e.g. extension-pack ZIP import). */
  pickFile: (options?: { title?: string; defaultPath?: string; filters?: Array<{ name: string; extensions: string[] }> }): Promise<{ path: string | null; cancelled?: boolean; error?: string }> =>
    ipcRenderer.invoke('corum:pick-file', options ?? {}),
  /** 原生保存文件对话框（编辑器未命名 tab ⌘S 另存为；只选路径不写盘）。 */
  saveFileDialog: (options?: { title?: string; defaultPath?: string; filters?: Array<{ name: string; extensions: string[] }> }): Promise<{ path: string | null; cancelled?: boolean; error?: string }> =>
    ipcRenderer.invoke('corum:save-file-dialog', options ?? {}),
  /** 壳层 combo 管理页：读取所有已配置且可用的 combo。 */
  listCombos: (): Promise<unknown[]> =>
    ipcRenderer.invoke('corum:combos-list'),
  /** 壳层 combo 管理页：按 combo 注入 env/cwd/覆盖规则并启动 dsh host。 */
  launchCombo: (id: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('corum:combo-launch', { id }),
  /** 记录 combo 使用时间。 */
  touchCombo: (id: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('corum:combo-touch', { id }),

  // ── 窗口控制（win32/linux 无原生标题栏，渲染层自绘按钮用）──────────────
  /** 最小化主窗口。 */
  minimizeWindow: (): void => {
    ipcRenderer.send('corum:window-minimize')
  },
  /** 最大化 ⟷ 还原。 */
  toggleMaximizeWindow: (): void => {
    ipcRenderer.send('corum:window-toggle-maximize')
  },
  /** 关闭主窗口（托盘常驻时走 hide，否则 quit）。 */
  closeWindow: (): void => {
    ipcRenderer.send('corum:window-close')
  },
  /** 查询当前是否最大化（自绘按钮图标态用）。 */
  isMaximized: (): Promise<boolean> =>
    ipcRenderer.invoke('corum:window-is-maximized'),
  /** 订阅最大化态变化。 */
  onMaximizeChange: (callback: (maximized: boolean) => void): (() => void) => {
    maximizeListeners.add(callback)
    return () => {
      maximizeListeners.delete(callback)
    }
  },
  /** 用系统默认浏览器打开外链（http/https only；主进程侧校验并返回 ok/error）。 */
  openExternal: (url: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('corum:open-external', { url }),

  // ── 内置浏览器（七个动作 + 一个只读状态查询）──────────────────────────────
  openBuiltinBrowser: (url?: string): Promise<BuiltinBrowserBridgeResult> =>
    ipcRenderer.invoke('corum:browser-open', url === undefined ? {} : { url }),
  navigateBuiltinBrowser: (url: string): Promise<BuiltinBrowserBridgeResult> =>
    ipcRenderer.invoke('corum:browser-navigate', { url }),
  builtinBrowserBack: (): Promise<BuiltinBrowserBridgeResult> =>
    ipcRenderer.invoke('corum:browser-back'),
  builtinBrowserForward: (): Promise<BuiltinBrowserBridgeResult> =>
    ipcRenderer.invoke('corum:browser-forward'),
  builtinBrowserReload: (): Promise<BuiltinBrowserBridgeResult> =>
    ipcRenderer.invoke('corum:browser-reload'),
  setBuiltinBrowserBounds: (rect: { x: number; y: number; width: number; height: number }): Promise<BuiltinBrowserBridgeResult> =>
    ipcRenderer.invoke('corum:browser-set-bounds', rect),
  closeBuiltinBrowser: (): Promise<BuiltinBrowserBridgeResult> =>
    ipcRenderer.invoke('corum:browser-close'),
  builtinBrowserState: (): Promise<BuiltinBrowserBridgeResult> =>
    ipcRenderer.invoke('corum:browser-state'),
  onBuiltinBrowserState: (callback: (event: BuiltinBrowserBridgeEvent) => void): (() => void) => {
    builtinBrowserStateListeners.add(callback)
    return () => {
      builtinBrowserStateListeners.delete(callback)
    }
  },
})
