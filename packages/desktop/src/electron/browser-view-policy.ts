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

