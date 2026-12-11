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
  BUILTIN_BROWSER_STATE_CHANNEL,
  builtinBrowserRecordPath,
  isAllowedNavigationUrl,
  nextBuiltinBrowserError,
  normalizeAddressInput,
  removeBuiltinBrowserRecord,
  toContentViewBounds,
  writeBuiltinBrowserRecord,
  type BuiltinBrowserResult,
  type BuiltinBrowserState,
  type BuiltinBrowserController,
  type BuiltinBrowserEvent,
  type BuiltinBrowserLoadEvent,
} from './browser-view-policy.ts'

// 判据层的公共面从这里原样再导出（调用方只认 `browser-view.ts` 这一个入口）。
export {
  BUILTIN_BROWSER_HOME,
  BUILTIN_BROWSER_PARTITION_PREFIX,
  BUILTIN_BROWSER_RECORD,
  BUILTIN_BROWSER_STATE_CHANNEL,
  builtinBrowserRecordPath,
  isAllowedNavigationUrl,
  nextBuiltinBrowserError,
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
  BuiltinBrowserEvent,
  BuiltinBrowserLoadEvent,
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
 * @param onEvent - view 的真实变化（导航落地 / 标题变化 / 加载失败 / 被关掉）推给渲染层；
 *   只在创建时给一次。**控制器动作不自己发事件** —— 事件唯一来源是 view 自身的 electron
 *   事件，这样「页面内链接跳转」「被工具关掉」这类不经过面板动作的变化也能同步到工具条。
 * @returns 控制器 + 清理函数
 */
export function createBuiltinBrowser(
  getWindow: () => BrowserWindow | null,
  onEvent?: (event: BuiltinBrowserEvent) => void,
): InternalBrowserView {
  let view: WebContentsView | null = null
  let ses: Session | null = null
  let disposed = false
  /** 此刻的加载错误（null = 没有）。主进程是唯一所有者，面板只应用。 */
  let loadError: string | null = null
  /** `load()` 的发起序号（防过期动作的失败覆盖新状态，见 {@link setActionError}）。 */
  let loadSeq = 0
  const recordPath = builtinBrowserRecordPath()

  /** 发事件（回调缺席/抛错都不许影响视图本身）。 */
  const emit = (event: BuiltinBrowserEvent): void => {
    if (onEvent === undefined) return
    try {
      onEvent(event)
    } catch {
      // 推送只是 UI 同步，失败不得连累导航/关闭。
    }
  }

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

  /**
   * 推「view 现在的状态」，**连同此刻的加载错误**一起。
   *
   * 错误态由 {@link nextBuiltinBrowserError} 归约，主进程是**唯一所有者**：消费方
   * （面板）只应用 `event.error`，不做任何「该不该清」的判断。实测依据见该函数注释
   * —— `did-finish-load` 失败时也会发，所以「成功即清错」这条直觉是错的。
   *
   * `state` 允许为 null（视图还没建 / 已销毁）：动作被拒时仍要报错，而此刻没有 view
   * 可快照。
   */
  const emitState = (): void => {
    emit({ kind: 'state', state: snapshot(), error: loadError })
  }

  /**
   * 记一次加载事件并推状态。
   *
   * `publishRecord` 只在**文档级**变化时跑（`did-navigate` / `did-navigate-in-page` /
   * 标题 / 完成加载），与既有行为一致；错误归约对全部事件都跑。
   */
  const onLoadEvent = (event: BuiltinBrowserLoadEvent, publish = true): void => {
    loadError = nextBuiltinBrowserError(loadError, event)
    if (publish) publishRecord()
    emitState()
  }

  /**
   * **同步**拒绝一次动作（白名单拒绝 / 视图未开 / 没有可后退的历史）：把原因记进
   * **同一个**错误所有者并推一条。
   *
   * 这类失败**不产生 view 事件**，主进程不推就等于面板什么提示都没有（实测回归：
   * 输 `file://` 后工具条毫无反应）。同步路径没有「过期」问题（拒绝发生在任何
   * `await` 之前），所以不需要序号保护；异步的 `loadURL` 失败走
   * {@link setActionError}。
   *
   * @param message - 给用户看的一句话
   * @returns 动作结果（与既有 `{ ok:false, error }` 形状一致）
   */
  const rejectAction = (message: string): { ok: false; error: string } => {
    loadError = message
    emitState()
    return { ok: false, error: message }
  }

  /**
   * **异步**动作失败（`loadURL` reject）时，把原因记进同一个所有者并推一条。
   *
   * ⚠️ 必须防「过期动作覆盖新状态」：用户连点两次时，第一次的 `loadURL` 可能在新导航
   * 已经提交之后才 reject。故只在**本次 load 仍是最新一次**时才写。
   *
   * @param message - 给用户看的一句话
   * @param seq - 发起这次动作时的序号（与 {@link loadSeq} 比对）
   */
  const setActionError = (message: string, seq: number): void => {
    if (seq !== loadSeq) return
    loadError = message
    emitState()
  }

  const guardNavigation = (contents: WebContents): void => {
    // 主 frame 与子 frame 一律过白名单（子 frame 也不能借道读本机）。
    contents.on('will-navigate', (event, url) => {
      if (!isAllowedNavigationUrl(url).allow) event.preventDefault()
    })
    contents.on('will-frame-navigate', (event) => {
      if (!isAllowedNavigationUrl(event.url).allow) event.preventDefault()
    })
    // ⚠️ 服务端 3xx 重定向**不会**触发上面两个事件（Electron 单独给 `will-redirect`）——
    // 不补这一条，一个被放行的公网页就能用 302 把 view 带到 loopback / 其它 scheme，
    // 整条白名单形同虚设（confused-deputy）。实测见 tests/browser-view-navigation.test.mjs。
    contents.on('will-redirect', (details) => {
      if (!isAllowedNavigationUrl(details.url).allow) details.preventDefault()
    })
    contents.setWindowOpenHandler(({ url }) => {
      // 新窗口一律 deny；http/https 外链转系统浏览器（其余 scheme 丢弃）。
      if (isAllowedNavigationUrl(url).allow) void shell.openExternal(url)
      return { action: 'deny' }
    })
    // ── 状态推送（工具条同步）─────────────────────────────────────────────────
    // 每个 electron 事件都归约一次错误态并推一条 state；谁设错/谁清错见
    // nextBuiltinBrowserError（依据 2026-12-09 实测的事件序列）。
    contents.on('did-start-navigation', (details) => {
      onLoadEvent({ kind: 'navigate-start', isMainFrame: details.isMainFrame, isSameDocument: details.isSameDocument }, false)
    })
    contents.on('did-navigate', () => { onLoadEvent({ kind: 'navigate-commit' }) })
    contents.on('did-navigate-in-page', () => { onLoadEvent({ kind: 'navigate-in-page' }) })
    contents.on('page-title-updated', () => { onLoadEvent({ kind: 'title' }) })
    contents.on('did-finish-load', () => { onLoadEvent({ kind: 'finish-load' }) })
    contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      onLoadEvent({ kind: 'fail-load', isMainFrame, errorCode, errorDescription, validatedURL })
    })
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
      for (const event of ['did-start-navigation', 'did-navigate', 'did-navigate-in-page', 'page-title-updated', 'did-finish-load', 'did-fail-load'] as const) {
        try {
          if (!contents.isDestroyed()) contents.removeAllListeners(event)
        } catch { /* 已销毁 */ }
      }
    }
    ses = null
    removeBuiltinBrowserRecord(recordPath)
    // 视图没了，错误态也不该带进下一个视图（否则重开时闪一条上一次的报错）。
    loadError = null
    // view 没了 ⇒ 面板必须收起（否则留着一条指向已销毁 view 的占位 + 上一次的报错）。
    // 放在摘监听**之后**：关闭过程里 `did-fail-load`（ERR_ABORTED 之类）不会再补发一条 state。
    emit({ kind: 'closed', state: null, error: null })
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
    if (!verdict.allow) return rejectAction(verdict.reason)
    const ensured = ensureView()
    if (!ensured.ok) return rejectAction(ensured.error)
    const seq = ++loadSeq
    try {
      await ensured.contents.loadURL(url)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      // 被后续导航取代（ERR_ABORTED）**不是失败**：view 马上会加载新地址，届时
      // `did-navigate` 会推真实 state。这里若回一个 error，面板就会把「加载失败」一直
      // 挂着（实测缺陷的第二条来源）。
      if (/ERR_ABORTED/.test(message)) return withState()
      const text = `加载失败：${message}`
      setActionError(text, seq)
      return { ok: false, error: text }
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
      if (contents === null) return rejectAction('内置浏览器未打开')
      if (!contents.navigationHistory.canGoBack()) return rejectAction('没有可后退的历史记录')
      contents.navigationHistory.goBack()
      return withState()
    },
    async forward() {
      const contents = currentContents()
      if (contents === null) return rejectAction('内置浏览器未打开')
      if (!contents.navigationHistory.canGoForward()) return rejectAction('没有可前进的历史记录')
      contents.navigationHistory.goForward()
      return withState()
    },
    async reload() {
      const contents = currentContents()
      if (contents === null) return rejectAction('内置浏览器未打开')
      contents.reload()
      return withState()
    },
    async setBounds(request) {
      // ⚠️ `setBounds` 是**内部几何同步**（面板的 ResizeObserver / resize / scroll 都会发），
      // 不是用户动作 —— 视图还没建好时它会被正常调用（面板挂载即上报占位矩形）。这类
      // 「暂时做不到」**绝不能**显示给用户（否则每次打开都闪一条「内置浏览器未打开」）。
      // 故这里保持既有的 `{ ok:false }` 返回，**不**进错误所有者。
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
