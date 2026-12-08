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
 * 判据（`isAllowedNavigationUrl` 等）在 `./browser-view-policy.ts` —— 那个模块**不 import
 * electron**，于是能被单测直接 import 编译产物真跑（`tests/browser-view-navigation.test.mjs`）；
 * 本模块负责视图生命周期与 electron 侧的安全配置（权限/partition/导航钩子）。
 *
 * ## 运行记录
 *
 * 打开期间写 `$CORUM_HOME/run/builtin-browser.json`（含 CDP targetId + 当前 url/title），
 * close 时删除。cdp-router 的默认选页读它来**排除内置浏览器 target**（不抢主界面），
 * 同时它也是「AI 怎么知道内置浏览器现在开着、targetId 是多少」的唯一事实源。
 *
 * @module corum-desktop/electron/browser-view
 */

import { randomUUID } from 'node:crypto'
import { shell, WebContentsView, session, type BrowserWindow, type Session, type WebContents } from 'electron'
import {
  BUILTIN_BROWSER_HOME,
  BUILTIN_BROWSER_PARTITION_PREFIX,
  BUILTIN_BROWSER_RECORD,
  builtinBrowserRecordPath,
  isAllowedNavigationUrl,
  normalizeAddressInput,
  removeBuiltinBrowserRecord,
  toContentViewBounds,
  writeBuiltinBrowserRecord,
  type BuiltinBrowserResult,
  type BuiltinBrowserState,
  type BuiltinBrowserController,
} from './browser-view-policy.ts'

// 判据层的公共面从这里原样再导出（调用方只认 `browser-view.ts` 这一个入口）。
export {
  BUILTIN_BROWSER_HOME,
  BUILTIN_BROWSER_PARTITION_PREFIX,
  BUILTIN_BROWSER_RECORD,
  builtinBrowserRecordPath,
  isAllowedNavigationUrl,
  normalizeAddressInput,
  removeBuiltinBrowserRecord,
  toContentViewBounds,
  writeBuiltinBrowserRecord,
}
export type {
  BuiltinBrowserRecord,
  BuiltinBrowserResult,
  BuiltinBrowserState,
  BuiltinBrowserController,
  BrowserViewRect,
  NavigationVerdict,
} from './browser-view-policy.ts'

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
