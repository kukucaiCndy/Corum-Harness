/**
 * 内置浏览器视图 —— 主进程侧的**真浏览器**（`WebContentsView` + 独立 session partition）。
 *
 * ## 它是什么
 *
 * 用户与 AI 都能在右侧编辑器/资源浏览器区域拉起一个**真浏览器视图**做自动化：
 * 面板（壳 UI）只画工具条 + 一个占位 div，真正的网页渲染由本模块的
 * `WebContentsView` 覆盖在占位矩形上（占位矩形经 `setBounds` 上报）。
 *
 * 它在 CDP 端口的 `/json/list` 里是一个**独立的 `type:page` target**，所以
 * cdp-router 可以像操作任何普通网页那样操作它（evaluate / run_script / 截图）。
 *
 * ## 安全边界（每一条都是必须的，别为了方便放宽）
 *
 * 1. **独立 partition**（`corum-browser-<uuid>`）：不碰 `defaultSession`，
 *    与应用自身的 cookie / storage / 缓存完全隔离。
 * 2. **无 preload**：`contextIsolation` + `nodeIntegration:false` + `sandbox`，
 *    页面拿不到 `window.corumDesktop` 桥 —— 内置浏览器里的网页**不是**应用的一部分。
 * 3. **权限双关死**：`setPermissionRequestHandler` / `setPermissionCheckHandler`
 *    一律 false（定位/通知/媒体/剪贴板/USB… 全拒）。
 * 4. **导航白名单**：只放行 `http:` / `https:`，且**显式拒绝** `file:` /
 *    `javascript:` / `data:` / `blob:` / `devtools:` / `corumapp:` 与任何
 *    `127.0.0.1` / `localhost` —— 防 confused-deputy：网页若能把内置浏览器
 *    导航到本机 loopback，就能借它去读应用自身 origin 与身份（`__DSH_BOOT__`、
 *    host 网关的 cookie）。
 * 5. **`corumapp` 特权 scheme 在本 session 上显式钉死 404**（`protocol.handle`），
 *    即使有人绕过了导航钩子也拿不到壳的特权路径。
 * 6. **`setWindowOpenHandler` deny**：页面 `window.open` 一律不开新窗；
 *    外链转 `shell.openExternal`（同样只放行 http/https）。
 *
 * 判据（`isAllowedNavigationUrl`）是**纯函数**，不 import electron，可直接单测
 * （见 `packages/desktop/tests/browser-view-navigation.test.mjs`）。
 *
 * ## 运行记录
 *
 * 打开期间写 `$CORUM_HOME/run/builtin-browser.json`（含 CDP targetId + 当前 url/title），
 * close 时删除。cdp-router 的默认选页读它来**排除内置浏览器 target**（不抢主界面），
 * 同时它也是「AI 怎么知道内置浏览器现在开着、targetId 是多少」的唯一事实源。
 *
 * @module corum-desktop/electron/browser-view
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { shell, WebContentsView, session, type BrowserWindow, type Session, type WebContents } from 'electron'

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

/**
 * 给一个 session 装上内置浏览器的安全策略（**纯配置面**，不创建视图）。
 *
 * 拆出来是为了让它能被源码级/配置面断言（`tests/browser-view-navigation.test.mjs`
 * 钉住「权限双关死 + corumapp 钉 404 + 不挂 preload」）。
 *
 * @param ses - 目标 session（必须是内置浏览器自己的 partition）
 */
export function hardenBuiltinBrowserSession(ses: Session): void {
  // 权限双关死：请求与检查两条路径都拒（Electron 文档明确要求两个都设）。
  ses.setPermissionRequestHandler((_contents, _permission, callback) => { callback(false) })
  ses.setPermissionCheckHandler(() => false)
  // 特权 scheme 在本 session 上钉死 404：即使有人绕过导航钩子也拿不到壳的页面。
  ses.protocol.handle('corumapp', () => new Response('forbidden', { status: 404 }))
}

/** 视图的内部门面（`createBuiltinBrowser` 的返回值）。 */
interface InternalBrowserView {
  readonly controller: BuiltinBrowserController
  /** 窗口销毁时调用（清理视图 + 记录）。 */
  dispose(): void
}

/**
 * 创建内置浏览器视图（挂在给定窗口的 contentView 上）。
 *
 * 一个窗口一个视图：重复 `open` 只导航到新地址（视图复用）。
 *
 * @param getWindow - 取当前主窗口（窗口可能还没建 / 已销毁）
 * @returns 控制器 + 清理函数
 */
export function createBuiltinBrowser(getWindow: () => BrowserWindow | null): InternalBrowserView {
  let view: WebContentsView | null = null
  let ses: Session | null = null
  let disposed = false
  const recordPath = builtinBrowserRecordPath()

  const currentContents = (): WebContents | null => {
    if (view === null) return null
    const contents = view.webContents
    return contents.isDestroyed() ? null : contents
  }

  const snapshot = (): BuiltinBrowserState | null => {
    const contents = currentContents()
    if (contents === null) return null
    const history = contents.navigationHistory
    return {
      targetId: contents.getOrCreateDevToolsTargetId(),
      url: contents.getURL(),
      title: contents.getTitle(),
      canGoBack: history.canGoBack(),
      canGoForward: history.canGoForward(),
    }
  }

  const withState = (): BuiltinBrowserResult => {
    const state = snapshot()
    return state === null ? { ok: true } : { ok: true, state }
  }

  const publishRecord = (): void => {
    const state = snapshot()
    if (state === null) {
      removeBuiltinBrowserRecord(recordPath)
      return
    }
    writeBuiltinBrowserRecord(recordPath, {
      targetId: state.targetId,
      url: state.url,
      title: state.title,
      openedAt: new Date().toISOString(),
    })
  }

  const guardNavigation = (contents: WebContents): void => {
    // 主 frame 与子 frame 一律过白名单（子 frame 也不能借道读本机）。
    contents.on('will-navigate', (event, url) => {
      if (!isAllowedNavigationUrl(url).allow) event.preventDefault()
    })
    contents.on('will-frame-navigate', (event) => {
      if (!isAllowedNavigationUrl(event.url).allow) event.preventDefault()
    })
    contents.setWindowOpenHandler(({ url }) => {
      // 新窗口一律 deny；http/https 外链转系统浏览器（其余 scheme 丢弃）。
      if (isAllowedNavigationUrl(url).allow) void shell.openExternal(url)
      return { action: 'deny' }
    })
    contents.on('did-navigate', () => { publishRecord() })
    contents.on('did-navigate-in-page', () => { publishRecord() })
    contents.on('page-title-updated', () => { publishRecord() })
    contents.on('did-finish-load', () => { publishRecord() })
  }

  const destroy = (): void => {
    const win = getWindow()
    const current = view
    view = null
    // 先摘导航钩子再关 webContents：`did-navigate` / `page-title-updated` /
    // `did-finish-load` 在关闭过程中仍可能触发，若它们在 `view = null` **之后**
    // 跑，publishRecord 会拿不到 contents 而把刚删掉的记录**重新写回来**（陈旧记录
    // 会让 cdp-router 永久排除一个已不存在的 target）。`once` 单次触发也会被
    // removeListener 摘掉，故显式 removeAllListeners。
    if (current !== null) {
      const contents = current.webContents
      try {
        if (!contents.isDestroyed()) contents.removeAllListeners('did-navigate')
      } catch { /* 已销毁 */ }
      try {
        if (!contents.isDestroyed()) contents.removeAllListeners('did-navigate-in-page')
      } catch { /* 已销毁 */ }
      try {
        if (!contents.isDestroyed()) contents.removeAllListeners('page-title-updated')
      } catch { /* 已销毁 */ }
      try {
        if (!contents.isDestroyed()) contents.removeAllListeners('did-finish-load')
      } catch { /* 已销毁 */ }
    }
    ses = null
    removeBuiltinBrowserRecord(recordPath)
    if (current === null) return
    try {
      if (win !== null && !win.isDestroyed()) win.contentView.removeChildView(current)
    } catch { /* 窗口已销毁 */ }
    try {
      if (!current.webContents.isDestroyed()) current.webContents.close()
    } catch { /* 已关闭 */ }
  }

  const ensureView = (): { ok: true; contents: WebContents } | { ok: false; error: string } => {
    if (disposed) return { ok: false, error: '内置浏览器已随窗口关闭' }
    const existing = currentContents()
    if (existing !== null) return { ok: true, contents: existing }
    const win = getWindow()
    if (win === null || win.isDestroyed()) return { ok: false, error: '窗口尚未就绪' }
    // 独立 partition：与 defaultSession 完全隔离（cookie / storage / 缓存都不共享）。
    ses = session.fromPartition(`${BUILTIN_BROWSER_PARTITION_PREFIX}${randomUUID()}`)
    hardenBuiltinBrowserSession(ses)
    const created = new WebContentsView({
      webPreferences: {
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
        // ⚠️ 绝不挂 preload：页面拿不到 window.corumDesktop 桥。
      },
    })
    created.setBackgroundColor('#ffffff')
    guardNavigation(created.webContents)
    win.contentView.addChildView(created)
    created.setVisible(true)
    view = created
    return { ok: true, contents: created.webContents }
  }

  const load = async (raw: unknown): Promise<BuiltinBrowserResult> => {
    const url = normalizeAddressInput(typeof raw === 'string' ? raw : '')
    const verdict = isAllowedNavigationUrl(url)
    if (!verdict.allow) return { ok: false, error: verdict.reason }
    const ensured = ensureView()
    if (!ensured.ok) return ensured
    try {
      await ensured.contents.loadURL(url)
    } catch (error: unknown) {
      return { ok: false, error: `加载失败：${error instanceof Error ? error.message : String(error)}` }
    }
    publishRecord()
    return withState()
  }

  const controller: BuiltinBrowserController = {
    async open(request) {
      const raw = request?.url
      return await load(typeof raw === 'string' && raw.trim() !== '' ? raw : BUILTIN_BROWSER_HOME)
    },
    navigate: async (request) => await load(request?.url),
    async back() {
      const contents = currentContents()
      if (contents === null) return { ok: false, error: '内置浏览器未打开' }
      if (!contents.navigationHistory.canGoBack()) return { ok: false, error: '没有可后退的历史记录' }
      contents.navigationHistory.goBack()
      return withState()
    },
    async forward() {
      const contents = currentContents()
      if (contents === null) return { ok: false, error: '内置浏览器未打开' }
      if (!contents.navigationHistory.canGoForward()) return { ok: false, error: '没有可前进的历史记录' }
      contents.navigationHistory.goForward()
      return withState()
    },
    async reload() {
      const contents = currentContents()
      if (contents === null) return { ok: false, error: '内置浏览器未打开' }
      contents.reload()
      return withState()
    },
    async setBounds(request) {
      const contents = currentContents()
      if (contents === null || view === null) return { ok: false, error: '内置浏览器未打开' }
      view.setBounds(toContentViewBounds(request ?? {}))
      return withState()
    },
    async close() {
      // 已关闭时 `disposed` 为真：让 close 走 dispose 的幂等路径（重复 close 不出错）。
      if (view === null) {
        removeBuiltinBrowserRecord(recordPath)
        return { ok: true }
      }
      destroy()
      return { ok: true }
    },
    state: () => snapshot(),
  }

  return {
    controller,
    dispose: () => {
      if (disposed) return
      disposed = true
      destroy()
    },
  }
}
