/**
 * 「请求在编辑器区显示内置浏览器面板」信号 —— 壳侧的**接收端**。
 *
 * ## 为什么需要它
 *
 * 「打开内置浏览器」的正确语义是**在编辑器区显示浏览器面板**，不是「只建 view」。
 * view 的位置/尺寸只由 `BrowserPanel` 的占位 div 上报（`setBuiltinBrowserBounds`）；
 * 谁在面板外面直接调 `openBuiltinBrowser()`，谁就得到一个用默认 bounds 的 view ——
 * 没有占位就没有 bounds 上报，view 落在不可见处，用户点完**什么也看不到**，还会留下
 * 与面板生命周期脱钩的孤儿 view/record（实测缺陷）。
 *
 * 故请求方（设置 ›「扩展」›「浏览器自动化」面板）只发一次性 window 事件
 * `corum:open-builtin-browser`（detail `{ requestId }`，形态同壳既有的
 * `OPEN_SETTINGS_SECTION_EVENT`：AGENTS 红线 1 的合法例外——发完即弃，不承载共享
 * 可变状态），由**编辑器区**接住：
 *
 *   ① 点亮编辑器区域（清 `corum.editor` 的两层隐藏）；
 *   ② `setBrowserOpen(true)` → `<BrowserPanel>` 挂载 → 面板自己 `openBuiltinBrowser`
 *      + `report()` 上报占位矩形；
 *   ③ 回执 `corum:open-builtin-browser:ack`（`{ requestId, ok, reason? }`）——失败如实
 *      回报（浮窗 / 槽位缺席 / 编辑器区未挂载），请求方据此给用户一行提示，**不静默**。
 *
 * detail 另带可选的 `url`（2026-12-17 起）：会话流里的 HTTP(S) 链接点击走同一条通道，
 * 带着目标地址来；编辑器区把 url 递给 `BrowserPanel`，面板挂载时直接导航到它
 * （而不是先开默认首页再让用户手动输一遍）。不带 url = 打开默认首页（旧行为）。
 *
 * ## 三个必须说清的事实（否则会假绿）
 *
 * 1. **编辑器区默认是隐藏的**（`DEFAULT_HIDDEN` 含 `corum.editor`，另有持久化的
 *    `leaf.hidden`；`detachedSlots` 语义下隐藏即**不挂载 occupant**）。所以请求到达时
 *    `EditorColumn` 往往**还没挂载** —— 只发事件、让组件自己监听，必然丢信号。
 *    本模块因此提供 **pending + 挂载认领**（同 `corum-editor.ts` 的 pending 模式）：
 *    监听装在插件 apply（每窗常驻），`EditorColumn` 挂载时订阅即认领。
 * 2. **浮窗里不接**：内置浏览器 view 挂在**主窗口**的 contentView 上，浮窗
 *    （`?floating=<slot>`）里的占位矩形报给主窗口会画错位置 —— `BrowserPanel` 自己在
 *    浮窗里只给一句提示、不发 IPC（见 `window-role.ts`）。请求多半来自主窗的设置壳，
 *    但浮窗里同样装了监听，故用 `refuse` 显式拒绝并回执。
 * 3. **收不到 = 失败，不是成功**：pending 超时（编辑器区没挂载 / 被拖成了浮窗）一律
 *    回执 `ok:false` + 一句可读原因。
 *
 * 本模块保持 cordis-free（纯库纪律）：无 cordis import。
 *
 * @module corum-desktop/client/editor/builtin-browser-signal
 */

/** 请求事件名（与 `@corum/corum-cdp-router` client 半的 `OPEN_BUILTIN_BROWSER_PANEL_EVENT` 逐字相同）。 */
export const OPEN_BUILTIN_BROWSER_PANEL_EVENT = 'corum:open-builtin-browser'

/** 回执事件名（请求方监听它取结果）。 */
export const OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT = 'corum:open-builtin-browser:ack'

/** 请求事件的 detail。 */
export interface BuiltinBrowserPanelRequest {
  /** 请求方生成的关联号；回执原样带回，请求方据此丢弃过期回执。 */
  readonly requestId: string
  /**
   * 可选目标地址（http(s)）—— 会话流里的链接点击走这条通道时带着 URL 来，
   * 面板直接导航到该地址；缺省 = 打开默认首页（设置面板那颗按钮）。
   * 只收 http/www 形状的字符串；非法/缺省一律按「无 url」处理（不在这里做安全
   * 白名单——真正的导航白名单在主进程 `browser-view-policy.ts`，这里提前剔掉
   * 明显非 http(s) 的值只是避免把垃圾传给 IPC）。
   */
  readonly url?: string
}

/** 编辑器区收到的一次请求（订阅回调的入参）。 */
export type BuiltinBrowserPanelRequestHandler = (request: { url?: string }) => void

/** 回执事件的 detail（`reason` 是给用户看的一句话）。 */
export interface BuiltinBrowserPanelAck {
  readonly requestId: string
  readonly ok: boolean
  readonly reason?: string
}

/** pending 认领超时：编辑器区在这段时间内没挂载 = 失败（不是无限等）。 */
export const BUILTIN_BROWSER_PANEL_MOUNT_TIMEOUT_MS = 3000

/** 请求到达时「本窗该不该接」的判定返回。 */
export interface BuiltinBrowserPanelBusOptions {
  /**
   * 返回非 null 的一句话 = **拒绝**本次请求（不再点亮区域、不等认领，直接回执失败）。
   * 浮窗用它回「内置浏览器只在主窗口可用」。
   */
  readonly refuse?: () => string | null
  /** 点亮编辑器区域（清两层隐藏；`EditorColumn` 在下一次渲染才挂载）。 */
  readonly lightUp?: () => void
}

/** 请求总线（`index.ts` 创建一份，装监听并下发 `subscribe` 给 `EditorColumn`）。 */
export interface BuiltinBrowserPanelBus {
  /**
   * `EditorColumn` 挂载时订阅「请显示浏览器面板」信号。
   *
   * 订阅即认领：订阅时若已有 pending 请求，立刻交付并回执 ok。
   *
   * @param handler - 收到请求的动作（`setBrowserOpen(true)` + 取 `request.url`）
   * @returns 退订函数
   */
  subscribe(handler: BuiltinBrowserPanelRequestHandler): () => void
  /** 装上 window 监听（插件 apply 时调一次）。返回 dispose。 */
  listen(): () => void
}

/** 归一请求里的可选 url：只留 `http(s)://` 或裸域名风格（交给主进程归一）的非空字符串。 */
function normalizeRequestUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  if (value === '') return undefined
  // 明显不是 http(s) 的 scheme 直接丢（file:/javascript:/data: …）——真正的导航白名单在主进程。
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^https?:/i.test(value)) return undefined
  return value
}

/**
 * 创建请求总线。
 *
 * 一次请求的完整链路：`window` 事件 → `refuse`？→ `lightUp()` → 有订阅者则立刻交付 +
 * 回执 ok；没有则存 pending，`EditorColumn` 挂载订阅时认领；超时回执失败。
 *
 * @param options - 见 {@link BuiltinBrowserPanelBusOptions}
 * @returns 总线（`subscribe` / `listen`）
 */
export function createBuiltinBrowserPanelBus(options: BuiltinBrowserPanelBusOptions = {}): BuiltinBrowserPanelBus {
  const handlers = new Set<BuiltinBrowserPanelRequestHandler>()
  let pending: { requestId: string; url?: string; timer: ReturnType<typeof setTimeout> } | null = null

  const ack = (ack: BuiltinBrowserPanelAck): void => {
    if (typeof window === 'undefined') return
    window.dispatchEvent(new CustomEvent(OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT, { detail: ack }))
  }
  const clearPending = (): void => {
    if (pending === null) return
    clearTimeout(pending.timer)
    pending = null
  }
  const deliver = (requestId: string, url?: string): void => {
    for (const handler of [...handlers]) handler(url === undefined ? {} : { url })
    ack({ requestId, ok: true })
  }

  const onRequest = (request: BuiltinBrowserPanelRequest): void => {
    const refused = options.refuse?.() ?? null
    if (refused !== null) {
      ack({ requestId: request.requestId, ok: false, reason: refused })
      return
    }
    const url = normalizeRequestUrl(request.url)
    options.lightUp?.()
    if (handlers.size > 0) {
      deliver(request.requestId, url)
      return
    }
    // 编辑器区还没挂载（区域此前是隐藏的）：存 pending，等 EditorColumn 订阅认领。
    clearPending()
    const timer = setTimeout(() => {
      pending = null
      ack({
        requestId: request.requestId,
        ok: false,
        reason: '编辑器区没有应答（未挂载，或已被拖成浮窗）',
      })
    }, BUILTIN_BROWSER_PANEL_MOUNT_TIMEOUT_MS)
    pending = { requestId: request.requestId, ...(url === undefined ? {} : { url }), timer }
  }

  return {
    subscribe(handler) {
      handlers.add(handler)
      // 挂载认领：订阅时已有 pending 请求 ⇒ 立刻交付（否则请求方等到超时）。
      if (pending !== null) {
        const { requestId, url } = pending
        clearPending()
        deliver(requestId, url)
      }
      return () => { handlers.delete(handler) }
    },
    listen() {
      if (typeof window === 'undefined') return () => {}
      const listener = (event: Event): void => {
        const detail = (event as CustomEvent<BuiltinBrowserPanelRequest>).detail
        if (detail === null || detail === undefined || typeof detail.requestId !== 'string') return
        onRequest(detail.url === undefined ? { requestId: detail.requestId } : { requestId: detail.requestId, url: detail.url })
      }
      window.addEventListener(OPEN_BUILTIN_BROWSER_PANEL_EVENT, listener)
      return () => {
        window.removeEventListener(OPEN_BUILTIN_BROWSER_PANEL_EVENT, listener)
        clearPending()
      }
    },
  }
}
