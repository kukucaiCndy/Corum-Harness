/**
 * 内置浏览器的**纯判据层** —— 导航白名单 / 地址归一化 / 矩形换算 / 运行记录路径。
 *
 * ## 为什么单独一个模块
 *
 * 主进程模块 `browser-view.ts` import electron，而 electron 在 `node --test` 下**装不上**
 * （`Named export 'WebContentsView' not found`），于是「导航白名单是否真的拒 file: /
 * corumapp: / loopback」这条安全判据无法被真实执行断言 —— 只能退回源码文本守卫。
 * 把不依赖 electron 的判据抽到这里，`tests/browser-view-navigation.test.mjs` 就能
 * **直接 import 编译产物真跑**（判据成立，而不是「代码里写过」）。
 *
 * 运行时行为不变：`browser-view.ts` 从这里 re-export 这些函数，调用点一个没动。
 *
 * @module corum-desktop/electron/browser-view-policy
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 运行记录的文件名（落 `$CORUM_HOME/run/`）。 */
export const BUILTIN_BROWSER_RECORD = 'builtin-browser.json'

/**
 * 主进程 → 渲染层的**内置浏览器状态推送**通道名（preload 据此订阅）。
 *
 * ## 为什么需要推送（2026-12-09 实测缺陷）
 *
 * 面板的工具条此前**只在动作返回值里**拿到 state：地址栏/后退前进只在用户自己点按钮
 * 时同步。于是 ① view 被**别处**关掉（工具 `cdp_builtin_browser_close`、面板自己卸载）
 * 时面板不收起，还留着上一次的报错；② view 内部发生导航（页面内链接、`location.href`、
 * 前进/后退）时地址栏与按钮可用态不跟随 —— 用户看到的地址栏是空的或过期的。
 *
 * 推送把「view 现在是什么状态」变成**唯一事实源**：导航落地、标题变化、加载失败、
 * 视图被关掉，主进程都推一条，工具条据此同步；`close` 那条让面板自己收起（否则
 * 面板还挂着一条指向已销毁 view 的占位）。
 *
 * 通道名是 preload↔主进程之间的契约（跨 bundle 不共享模块状态，见 AGENTS 红线 1：
 * 这里只发一次性事件，不承载共享可变状态）。
 */
export const BUILTIN_BROWSER_STATE_CHANNEL = 'corum:builtin-browser-state'

/** 内置浏览器 session 的 partition 前缀（每个视图一个 uuid，互不共享）。 */
export const BUILTIN_BROWSER_PARTITION_PREFIX = 'corum-browser-'

/** 默认首页（面板「打开内置浏览器」拉起时用）。 */
export const BUILTIN_BROWSER_HOME = 'https://example.com'

/**
 * 导航白名单的判定结果。
 * - `allow` —— 放行；
 * - `deny` —— 明确拒绝（原因给用户看）。
 */
export type NavigationVerdict = { readonly allow: true } | { readonly allow: false; readonly reason: string }

/** 显式拒绝的 scheme（与白名单「只放行 http/https」互为冗余，措辞更明确）。 */
const DENIED_SCHEMES: readonly string[] = [
  'file:', 'javascript:', 'data:', 'blob:', 'devtools:', 'corumapp:', 'about:', 'chrome:', 'chrome-extension:', 'view-source:', 'ws:', 'wss:',
]

/** loopback 主机名（拒绝一切本机回环，防 confused-deputy）。 */
const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0']

/**
 * 判定一个 URL 是否允许在内置浏览器里导航（**纯函数，不 import electron**）。
 *
 * 判据（宽到能覆盖真实网页，窄到不会把应用自身 origin 暴露给网页）：
 * 1. 解析失败 ⇒ 拒；
 * 2. 显式拒绝的 scheme ⇒ 拒（`file:` / `javascript:` / `data:` / `blob:` /
 *    `devtools:` / `corumapp:` …）；
 * 3. 只放行 `http:` / `https:`；
 * 4. 主机名是任何 loopback 形态 ⇒ 拒（`127.0.0.1` / `localhost` / `::1` /
 *    `0.0.0.0`；含 `127.x.y.z` 整段与 IPv6 字面量）。
 *
 * @param raw - 待判定 URL
 * @returns 判定结果（拒绝时带可展示的原因）
 */
export function isAllowedNavigationUrl(raw: string): NavigationVerdict {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (value === '') return { allow: false, reason: '地址为空' }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return { allow: false, reason: '地址不是合法 URL' }
  }
  const scheme = url.protocol.toLowerCase()
  if (DENIED_SCHEMES.includes(scheme)) {
    return { allow: false, reason: `内置浏览器不支持 ${scheme} 协议` }
  }
  if (scheme !== 'http:' && scheme !== 'https:') {
    return { allow: false, reason: '内置浏览器只允许 http/https 地址' }
  }
  const host = url.hostname.toLowerCase()
  if (LOOPBACK_HOSTS.includes(host)) {
    return { allow: false, reason: '内置浏览器不允许访问本机回环地址（127.0.0.1 / localhost）' }
  }
  if (/^127\.\d+\.\d+\.\d+$/.test(host)) {
    return { allow: false, reason: '内置浏览器不允许访问本机回环地址（127.0.0.1 / localhost）' }
  }
  return { allow: true }
}

/**
 * 归一化用户在地址栏里输入的内容：没写协议时补 `https://`。
 *
 * 纯函数（可单测）。补完仍要过 {@link isAllowedNavigationUrl}。
 *
 * @param raw - 地址栏原文
 * @returns 归一化后的 URL 字符串（非法输入原样返回，交给白名单判拒）
 */
export function normalizeAddressInput(raw: string): string {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (value === '') return value
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return value
  return `https://${value}`
}

/** 矩形（与 electron `Rectangle` 同形，避免 import electron 拖累纯函数单测）。 */
export interface BrowserViewRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/**
 * 渲染层上报的占位矩形 → contentView 坐标（**纯函数**，可单测）。
 *
 * 渲染层上报的是**视口坐标**（`getBoundingClientRect()`）；contentView 的原点
 * 是窗口内容区左上角，两者在无边框窗口下同原点，但主窗有自绘标题栏内联在
 * 内容区里（macOS `hiddenInset`），所以坐标换算必须显式：
 * `contentView 坐标 = 视口坐标 × zoomFactor`。
 *
 * ⚠️ 缺 `devicePixelRatio` 修正：Electron 的 `setBounds` 用的是 DIP（逻辑像素），
 * 渲染层的 `getBoundingClientRect` 也是 CSS 像素 —— 两者同单位，**不乘 DPR**。
 *
 * 非有限数 / 负尺寸一律 clamp 成 0，避免把 NaN 交给 Electron（它会抛）。
 *
 * @param rect - 渲染层上报的矩形
 * @returns 可直接交给 `view.setBounds` 的矩形
 */
export function toContentViewBounds(rect: {
  x?: unknown
  y?: unknown
  width?: unknown
  height?: unknown
}): BrowserViewRect {
  const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
  const clampSize = (value: unknown): number => Math.max(0, Math.round(num(value)))
  return {
    x: Math.round(num(rect?.x)),
    y: Math.round(num(rect?.y)),
    width: clampSize(rect?.width),
    height: clampSize(rect?.height),
  }
}

/** 内置浏览器的对外状态（面板工具条用；也是运行记录的来源）。 */
export interface BuiltinBrowserState {
  /** CDP target id（`webContents.getOrCreateDevToolsTargetId()`）—— `/json/list` 里的 id。 */
  readonly targetId: string
  /** 当前 URL（脱敏后）。 */
  readonly url: string
  /** 当前页面标题（`/json/list` 的 title）。 */
  readonly title: string
  readonly canGoBack: boolean
  readonly canGoForward: boolean
}

/** 每次操作的统一结果（失败不抛，给面板显示）。 */
export interface BuiltinBrowserResult {
  readonly ok: boolean
  readonly error?: string
  readonly state?: BuiltinBrowserState
}

/**
 * 主进程推给渲染层的状态事件（`BUILTIN_BROWSER_STATE_CHANNEL`）。
 *
 * - `kind: 'state'` —— `error` 是**此刻**的加载错误（没有则为 null）；`state` 是此刻的
 *   url/title/历史可用性，**视图还没建 / 已销毁时为 null**（动作被拒的推送就是这种：
 *   要报错，但此刻没有 view 可快照）；
 * - `kind: 'closed'` —— view 已不存在（被工具、被面板自己、或随窗口销毁）。面板据此
 *   **收起**，不留一条指向已销毁 view 的占位。`state` 为 null。
 *
 * ## 为什么 `error` 与 `state` 同在一条事件里（而不是分成 `state` / `error` 两种 kind）
 *
 * 2026-12-09 实测的两个极端都是错的：
 *  - 修之前：面板只在动作返回值里拿 state，失败提示**永久残留**（成功也不清）；
 *  - 第一版修法：主进程每次状态变化都推 `error: null`，于是**失败页自身的
 *    `did-finish-load` 把刚设上的错误立刻清掉** ⇒ 根本不报错。
 *
 * 实测事件序列（Chromium 43.4.1，25 个事件，见 `docs/LESSONS.md` 对应条目）：
 * - 成功：`did-start-navigation` → `did-navigate` → `page-title-updated` → `did-finish-load`
 * - 失败：`did-start-navigation` → `did-fail-load(-100)` → `did-finish-load`（**无** `did-navigate`）
 *
 * ⇒ `did-finish-load` **不能**当「成功」判据（失败也发它）。所以错误态由主进程按
 * {@link nextBuiltinBrowserError} 归约，事件只**携带**结论；消费方不做任何判断、只应用
 * （`setError(event.error)`）——「谁清错」这件事只有主进程一个所有者。
 *
 * ## 为什么**动作被拒**也要推一条
 *
 * 白名单拒绝 / 视图未开 / 无历史 这类失败**不产生 view 事件**。面板既已不做判断，
 * 主进程不推就等于**什么提示都没有**（实测回归：输 `file://` 后工具条毫无反应）。
 * 所以所有拒绝路径都必须写进同一个所有者并推一条 —— `state` 允许为 null 正是为此。
 */
export type BuiltinBrowserEvent =
  | { readonly kind: 'state'; readonly state: BuiltinBrowserState | null; readonly error: string | null }
  | { readonly kind: 'closed'; readonly state: null; readonly error: null }

/** Chromium 的 `net::ERR_ABORTED`（加载被后续导航取代 ⇒ **不是**失败）。 */
export const BUILTIN_BROWSER_ERR_ABORTED = -3

/**
 * 内置 view 上与「加载错误」有关的事件（纯数据，不 import electron）。
 *
 * 与 electron 事件的对应关系见 {@link nextBuiltinBrowserError} 的逐条注释。
 */
export type BuiltinBrowserLoadEvent =
  | { readonly kind: 'navigate-start'; readonly isMainFrame: boolean; readonly isSameDocument: boolean }
  | { readonly kind: 'navigate-commit' }
  | { readonly kind: 'navigate-in-page' }
  | { readonly kind: 'title' }
  | { readonly kind: 'finish-load' }
  | {
    readonly kind: 'fail-load'
    readonly isMainFrame: boolean
    readonly errorCode: number
    readonly errorDescription: string
    readonly validatedURL: string
  }

/** 把一次失败格式化成给用户看的一句话（纯函数）。 */
export function formatBuiltinBrowserLoadError(
  errorCode: number,
  errorDescription: string,
  validatedURL: string,
): string {
  return `加载失败：${errorDescription} (${errorCode}) loading '${validatedURL}'`
}

/**
 * 归约「此刻该显示什么错误」（**纯函数，不 import electron**，可单测）。
 *
 * 规则与依据（全部来自 2026-12-09 实测的事件序列，不是推断）：
 *
 * | 事件 | 错误态 | 为什么 |
 * |---|---|---|
 * | `navigate-start`（主 frame、非 same-document） | **清空** | 新文档已在路上，旧错误不再描述当前意图 |
 * | `navigate-commit`（`did-navigate`） | **清空** | 文档已提交成功（失败时**没有**这个事件 —— 实测） |
 * | `fail-load`（主 frame、非 `ERR_ABORTED`） | **设为**格式化后的一句话 | 真失败 |
 * | `fail-load`（子 frame） | 不变 | 子 frame 失败不该盖掉主 frame 的状态 |
 * | `fail-load`（`ERR_ABORTED`） | 不变 | 被后续导航取代，**不是**失败 |
 * | `navigate-in-page` / `title` / `finish-load` | **原样携带** | `did-finish-load` 失败时也会发 ⇒ 绝不能拿它当成功判据 |
 *
 * ⚠️ 唯一能清错的是「新文档开始 / 新文档提交」。`did-finish-load` 清错正是
 * 「失败页不报错」的根因；`did-fail-load` 不设错正是「错误永久残留」的根因。
 *
 * @param current - 此刻的错误（null = 没有）
 * @param event - 刚发生的事件
 * @returns 归约后的错误（null = 没有）
 */
export function nextBuiltinBrowserError(
  current: string | null,
  event: BuiltinBrowserLoadEvent,
): string | null {
  switch (event.kind) {
    case 'navigate-start':
      return event.isMainFrame && !event.isSameDocument ? null : current
    case 'navigate-commit':
      return null
    case 'fail-load':
      if (!event.isMainFrame) return current
      if (event.errorCode === BUILTIN_BROWSER_ERR_ABORTED) return current
      return formatBuiltinBrowserLoadError(event.errorCode, event.errorDescription, event.validatedURL)
    case 'navigate-in-page':
    case 'title':
    case 'finish-load':
      return current
  }
}

/** 内置浏览器控制器的公共面（ipc.ts 只用这七个方法）。 */
export interface BuiltinBrowserController {
  open(request?: { url?: unknown }): Promise<BuiltinBrowserResult>
  navigate(request?: { url?: unknown }): Promise<BuiltinBrowserResult>
  back(): Promise<BuiltinBrowserResult>
  forward(): Promise<BuiltinBrowserResult>
  reload(): Promise<BuiltinBrowserResult>
  setBounds(request?: { x?: unknown; y?: unknown; width?: unknown; height?: unknown }): Promise<BuiltinBrowserResult>
  close(): Promise<BuiltinBrowserResult>
  /** 当前状态（未打开时 null）。 */
  state(): BuiltinBrowserState | null
}

/**
 * 运行记录的文件路径（`$CORUM_HOME/run/builtin-browser.json`）。
 *
 * home 解析与 `ipc.ts` 的 `readBootDiagnostics` 同口径：`CORUM_HOME` > `~/.corum`
 * （主进程启动时 `resolveDesktopHome()` 已把 `CORUM_HOME` 写进进程环境）。
 *
 * @param env - 环境变量（测试可注入）
 * @param home - 用户主目录（测试可注入）
 * @returns 记录文件的绝对路径
 */
export function builtinBrowserRecordPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = process.env.HOME ?? '',
): string {
  const configured = env.CORUM_HOME
  const base = configured !== undefined && configured.trim() !== ''
    ? configured
    : home !== '' ? join(home, '.corum') : '.corum'
  return join(base, 'run', BUILTIN_BROWSER_RECORD)
}

/** 运行记录的内容形状（cdp-router 侧按同一形状读 `targetId`）。 */
export interface BuiltinBrowserRecord {
  readonly targetId: string
  readonly url: string
  readonly title: string
  readonly openedAt: string
}

/**
 * 写运行记录（best-effort：失败只打 stderr，不影响视图本身）。
 *
 * @param path - 记录文件路径
 * @param record - 记录内容
 */
export function writeBuiltinBrowserRecord(path: string, record: BuiltinBrowserRecord): void {
  try {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  } catch (error: unknown) {
    process.stderr.write(`[corum-browser] 写运行记录失败：${String(error)}\n`)
  }
}

/** 删运行记录（幂等；失败只打 stderr）。 */
export function removeBuiltinBrowserRecord(path: string): void {
  try {
    rmSync(path, { force: true })
  } catch (error: unknown) {
    process.stderr.write(`[corum-browser] 删运行记录失败：${String(error)}\n`)
  }
}

