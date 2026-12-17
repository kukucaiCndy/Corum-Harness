/**
 * 助手正文外链的打开路径。
 *
 * **为什么需要这一层**（用户报障 2026-11「Agent 总结里的链接点了没作用」）：助手
 * 正文的链接是 Markdown `<a>`。官方 `MarkdownText` 只有在 `MarkdownDelegateProvider`
 * 提供了 `openExternalLink` 时才接管点击（`MarkdownAnchor` 的 `onClick` 走 delegate），
 * 否则走**原生锚点**——而本壳的 webContents 没挂 `setWindowOpenHandler`，
 * `target="_blank"` 的原生导航等于静默丢弃（既不跳转也不报错）。
 *
 * 2026-12-17 起（用户报障「点击会话流中的页面不会进入侧边栏浏览器，而是打开弹窗」）：
 * 桌面壳里 HTTP(S) 链接优先走**编辑器区内置浏览器面板**（`corum:open-builtin-browser`
 * 请求信号，面板承接 view 的建/关与 bounds）；只有壳没接（纯浏览器运行 / 浮窗 / 面板
 * 没有应答）才回落到原来的两条通道：壳桥 `window.corumDesktop.openExternal`（系统默认
 * 浏览器）、最终 `window.open`。
 *
 * @module corum-ui-chat/client/open-external
 */

/** 桥面（preload 的 `corum:open-external`；老 preload 可能缺席）。 */
export interface OpenExternalBridge {
  openExternal?: (url: string) => Promise<{ ok: boolean; error?: string }>
  /** 桌面壳的内置浏览器能力（只用于「有没有内置浏览器」的能力判断，不在这里调用它）。 */
  openBuiltinBrowser?: (url?: string) => Promise<{ ok: boolean; error?: string }>
}

/** 失败反馈（由调用方注入，避免本模块依赖通知桥）。 */
export type OpenExternalReporter = (title: string, detail?: string | undefined) => void

/** 「请编辑器区显示内置浏览器面板」请求/回执事件（与壳 `builtin-browser-signal.ts` 逐字相同）。 */
export const OPEN_BUILTIN_BROWSER_PANEL_EVENT = 'corum:open-builtin-browser'
export const OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT = 'corum:open-builtin-browser:ack'

/** 壳若无回应，多久后回落到系统浏览器（与壳侧 pending 超时 3000ms 同量级）。 */
export const BUILTIN_BROWSER_ACK_TIMEOUT_MS = 4000

/** 结果：`{ ok: true }` = 面板已认领；`{ ok: false, reason }` = 壳没接（理由给用户看）。 */
export interface OpenInBuiltinBrowserResult {
  readonly ok: boolean
  readonly reason?: string
}

/** 事件面最小接口（不依赖具体 Window 类型，便于测试注入）。 */
export interface EventWindow {
  addEventListener(type: string, listener: (event: Event) => void): void
  removeEventListener(type: string, listener: (event: Event) => void): void
  dispatchEvent(event: Event): boolean
}

/**
 * 发一次「在内置浏览器面板打开这个 URL」请求并等回执。
 *
 * 事件细节只带 `{ requestId, url }`（AGENTS 红线 1 的合法例外：一次性触发事件，
 * 不承载共享可变状态）。壳侧由 `corum-desktop` client 的 `createBuiltinBrowserPanelBus`
 * 接住：点亮编辑器区 → `BrowserPanel` 挂载 → 面板自己 `openBuiltinBrowser(url)` +
 * 上报占位矩形 → 回执 `ok`。
 *
 * @param url - 目标地址（http/https）。
 * @param options.window - 事件面（缺省 `window`；便于测试注入）。
 * @param options.timeoutMs - 等回执的预算。
 * @returns 面板是否接住；失败时 `reason` 是一句可读原因。
 */
export function requestBuiltinBrowserPanelUrl(
  url: string,
  options: { window?: EventWindow | undefined; timeoutMs?: number | undefined } = {},
): Promise<OpenInBuiltinBrowserResult> {
  return new Promise<OpenInBuiltinBrowserResult>((resolve) => {
    const win = options.window ?? (typeof window === 'undefined' ? undefined : window)
    if (win === undefined) {
      resolve({ ok: false, reason: '当前环境没有窗口事件通道（需要桌面壳）' })
      return
    }
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const timer = setTimeout(() => {
      win.removeEventListener(OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT, onAck)
      resolve({ ok: false, reason: '内置浏览器面板没有应答' })
    }, options.timeoutMs ?? BUILTIN_BROWSER_ACK_TIMEOUT_MS)
    const onAck = (event: Event): void => {
      const detail = (event as CustomEvent<{ requestId?: string; ok?: boolean; reason?: string }>).detail
      if (detail === null || detail === undefined || detail.requestId !== requestId) return
      clearTimeout(timer)
      win.removeEventListener(OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT, onAck)
      resolve({ ok: detail.ok === true, ...(detail.reason === undefined ? {} : { reason: detail.reason }) })
    }
    win.addEventListener(OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT, onAck)
    win.dispatchEvent(new CustomEvent(OPEN_BUILTIN_BROWSER_PANEL_EVENT, { detail: { requestId, url } }))
  })
}

/**
 * 用系统默认浏览器打开外链。
 *
 * 只处理 http/https：其它 scheme 到主进程也会被拒，提前拦下省一次 IPC 往返，
 * 且不会把 `file:` / `javascript:` 之类交给系统。
 *
 * 桌面壳（调用方注入了 `openInBuiltinBrowser`）里**优先请求编辑器区内置浏览器面板**；
 * 面板没接（拒绝 / 超时 / 浮窗）再回落到系统浏览器。非桌面壳（纯浏览器）直接走
 * `window.open`。
 *
 * @param url - 目标地址（来自 Markdown href / 会话流工具卡锚点，属不可信输入）。
 * @param options.bridge - `window.corumDesktop`（缺省时回落 `window.open`）。
 * @param options.openInBuiltinBrowser - 请求面板打开该地址（桌面壳由调用方注入
 *   `requestBuiltinBrowserPanelUrl`；纯浏览器运行不传）。
 * @param options.openWindow - 浏览器回落面（注入以便测试）。
 * @param options.report - 失败反馈。
 * @param options.warn - 诊断输出（注入以便测试）。
 * @returns 是否已交给某条通道（false = scheme 不合法，直接放弃）。
 */
export function openExternalUrl(
  url: string,
  options: {
    bridge?: OpenExternalBridge | undefined
    openInBuiltinBrowser?: ((href: string) => Promise<OpenInBuiltinBrowserResult>) | undefined
    openWindow?: ((href: string) => void) | undefined
    report?: OpenExternalReporter | undefined
    warn?: ((message: string, detail?: unknown) => void) | undefined
  } = {},
): boolean {
  const { bridge, openInBuiltinBrowser, openWindow, report, warn } = options
  if (!/^https?:\/\//i.test(url)) {
    warn?.('[ui-chat] openExternal refused a non-http(s) link', { url })
    return false
  }
  /** 回落通道：系统默认浏览器（壳桥），没有壳才是 window.open。 */
  const openInSystemBrowser = (reason?: string): void => {
    if (reason !== undefined) warn?.('[ui-chat] builtin browser unavailable, falling back to system browser:', reason)
    if (bridge?.openExternal === undefined) {
      // 纯浏览器运行时这是正常路径（没有壳）；桌面壳里不该走到这里。
      openWindow?.(url)
      return
    }
    void bridge.openExternal(url).then((result) => {
      if (result.ok) return
      warn?.('[ui-chat] openExternal failed:', result.error)
      report?.('无法打开链接', result.error)
    }).catch((error: unknown) => {
      warn?.('[ui-chat] openExternal threw:', error)
      report?.('无法打开链接', error instanceof Error ? error.message : String(error))
    })
  }
  if (openInBuiltinBrowser !== undefined) {
    void openInBuiltinBrowser(url).then((result) => {
      if (result.ok) return
      openInSystemBrowser(result.reason)
    }).catch((error: unknown) => {
      openInSystemBrowser(error instanceof Error ? error.message : String(error))
    })
    return true
  }
  openInSystemBrowser()
  return true
}

/**
 * 会话流里一个可点击锚点是不是「应进内置浏览器的 HTTP(S) 外链」。
 *
 * 只认 http/https（`file:` / `javascript:` / `data:` / 相对路径不接管）。
 *
 * @param href - `a.getAttribute('href')`（或 null）。
 * @returns 是否应拦截并交给 `openExternalUrl`。
 */
export function isExternalHttpAnchor(href: string | null | undefined): boolean {
  if (typeof href !== 'string') return false
  return /^https?:\/\//i.test(href.trim())
}

/** 一次点击事件里与本判据相关的字段（便于纯函数单测）。 */
export interface AnchorClickLike {
  readonly defaultPrevented?: boolean
  readonly button?: number
  readonly metaKey?: boolean
  readonly ctrlKey?: boolean
  readonly shiftKey?: boolean
  readonly altKey?: boolean
}

/**
 * 从一次点击 + 锚点 href 判出「要不要拦截并进内置浏览器」。
 *
 * - 已被别处 `preventDefault`（官方 `MarkdownAnchor` 自己接管了）⇒ 返回 null，避免双开；
 * - 非主键 / 带修饰键（⌘/Ctrl/Shift/Alt）⇒ 保留原生行为（新标签、复制链接等）；
 * - 只认 http/https 外链。
 *
 * @param event - 点击事件（最少字段）。
 * @param href - 锚点 `href`。
 * @returns 要打开的 URL（trim 后）；不接管返回 null。
 */
export function anchorHrefForExternalOpen(
  event: AnchorClickLike,
  href: string | null | undefined,
): string | null {
  if (event.defaultPrevented === true) return null
  if ((event.button ?? 0) !== 0) return null
  if (event.metaKey === true || event.ctrlKey === true || event.shiftKey === true || event.altKey === true) return null
  if (!isExternalHttpAnchor(href)) return null
  return (href as string).trim()
}
