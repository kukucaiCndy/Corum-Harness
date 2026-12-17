/**
 * BrowserPanel —— 右侧编辑器/资源浏览器区域里的**内置浏览器面板**（壳 UI 半）。
 *
 * ## 它画什么、不画什么
 *
 * 面板只画两样东西：顶部工具条（地址栏 + 后退/前进/刷新 + 关闭）+ 一个**占位 div**。
 * 真正的网页渲染在主进程的 `WebContentsView` 里（见 `electron/browser-view.ts`），
 * 它覆盖在占位矩形之上 —— 占位矩形经 ResizeObserver 上报主进程 `setBounds`。
 *
 * 导航逻辑在壳（主进程白名单），工具条只是把用户意图转成 IPC。
 *
 * ## 坐标口径
 *
 * `getBoundingClientRect()` 给的是**视口 CSS 像素**；Electron `view.setBounds` 要的是
 * **contentView 坐标（DIP）**。无边框窗口（macOS `hiddenInset`）下 web 内容铺满
 * contentView，两者同原点同单位，故直接上报、**不乘 devicePixelRatio**（DIP ≠ 物理
 * 像素）。主进程侧 `toContentViewBounds` 做取整与 clamp。
 *
 * ## 只在主窗口可用
 *
 * 内置浏览器视图挂在**主窗口**的 contentView 上。编辑器卡被拖成浮窗时（`?floating=`），
 * 占位矩形属于浮窗，把它报给主窗口的视图会画错位置 —— 所以浮窗里本面板只给一句提示，
 * 不发任何 IPC（`isFloatingWindow()`）。
 *
 * @module corum-desktop/client/editor/BrowserPanel
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, RotateCw, X } from 'lucide-react'
import { isFloatingWindow } from '../window-role.ts'
import css from './EditorColumn.module.css'

/** 内置浏览器 IPC 的结果（与 preload 暴露的 `BuiltinBrowserBridgeResult` 同形）。 */
interface BrowserResult {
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

type BrowserState = NonNullable<BrowserResult['state']>

/**
 * 主进程推来的状态事件（与 preload 的 `BuiltinBrowserBridgeEvent` 同形）。
 *
 * `error` 是**此刻**的加载错误（null = 没有）；面板只应用，不判断该不该清
 * （主进程是唯一所有者，见组件注释）。`state` 为 null = 此刻没有视图可快照
 * （动作被拒 / 视图未开），此时仍要显示 `error`。
 */
type BrowserEvent =
  | { readonly kind: 'state'; readonly state: BrowserState | null; readonly error: string | null }
  | { readonly kind: 'closed'; readonly state: null; readonly error: null }

/**
 * `window.corumDesktop` 的**本地面**（红线 3：不 import preload 的类型，
 * 只声明本面板用到的那八个方法）。
 */
interface BuiltinBrowserBridge {
  openBuiltinBrowser?: (url?: string) => Promise<BrowserResult>
  navigateBuiltinBrowser?: (url: string) => Promise<BrowserResult>
  builtinBrowserBack?: () => Promise<BrowserResult>
  builtinBrowserForward?: () => Promise<BrowserResult>
  builtinBrowserReload?: () => Promise<BrowserResult>
  setBuiltinBrowserBounds?: (rect: { x: number; y: number; width: number; height: number }) => Promise<BrowserResult>
  closeBuiltinBrowser?: () => Promise<BrowserResult>
  /** 主进程推送订阅（返回退订）。旧壳没有它 ⇒ 退化为「只在动作返回值里同步」。 */
  onBuiltinBrowserState?: (callback: (event: BrowserEvent) => void) => () => void
}

/** 取内置浏览器桥（不在桌面壳里 = undefined）。 */
function browserBridge(): BuiltinBrowserBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { corumDesktop?: BuiltinBrowserBridge }).corumDesktop
}

/**
 * BrowserPanel 的 props。
 */
export interface BrowserPanelProps {
  /** 退出浏览器模式（关闭工具条；面板卸载时会关掉壳里的视图）。 */
  onClose: () => void
  /** 初始地址（缺省由壳用默认首页）。 */
  initialUrl?: string
}

/**
 * 内置浏览器面板。
 *
 * 生命周期：挂载 → `openBuiltinBrowser`（壳建视图）→ 每次几何变化 `setBuiltinBrowserBounds`；
 * 卸载 → `closeBuiltinBrowser`（壳摘视图 + 删 run 记录）。
 *
 * ## 状态同步有两条通路，以**推送**为准
 *
 * ① **主进程推送**（`onBuiltinBrowserState`）：view 自身的变化——导航落地、页内导航、
 *    标题变化、加载失败、**被关掉**——都会推一条。工具条据此同步，所以页面内链接、
 *    `location.href`、前进/后退、以及**别处**关掉 view（工具 `cdp_builtin_browser_close`）
 *    都能跟上。`kind: 'closed'` 时面板自己收起（否则留着一条指向已销毁 view 的占位）。
 * ② **动作返回值**（`applyState`）：面板自己发起的动作立即回一份 state，用于即时反馈；
 *    之后 view 的真实变化仍由推送校正。
 *
 * ## 错误态：面板只**应用**，不判断
 *
 * 主进程是错误态的唯一所有者（按 2026-12-09 实测的事件序列归约，推送里带结论）。
 * 面板在动作返回值里**不**设错——否则就是第二个所有者，两者互相覆盖。唯一例外是 IPC
 * 本身抛错（桥不可用），那种失败主进程收不到。
 *
 * @param props - 见 {@link BrowserPanelProps}
 * @returns 面板元素
 */
export function BrowserPanel({ onClose, initialUrl }: BrowserPanelProps): React.ReactElement {
  const floating = isFloatingWindow()
  const bridge = browserBridge()
  const available = !floating && bridge !== undefined && bridge.openBuiltinBrowser !== undefined
  const placeholderRef = useRef<HTMLDivElement | null>(null)
  const [address, setAddress] = useState(initialUrl ?? '')
  const [title, setTitle] = useState('')
  const [canGoBack, setCanGoBack] = useState(false)
  const [canGoForward, setCanGoForward] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** 用户正在地址栏里打字：此时推送来的 URL 不该覆盖输入（否则打字被打断）。 */
  const editingRef = useRef(false)

  /** 把一份 state 同步进工具条。 */
  const applySnapshot = useCallback((state: BrowserState): void => {
    if (!editingRef.current) setAddress(state.url)
    setTitle(state.title)
    setCanGoBack(state.canGoBack)
    setCanGoForward(state.canGoForward)
  }, [])

  /**
   * 处理动作的返回值：**只同步 state，不碰错误**。
   *
   * 错误态的唯一所有者是主进程（它按实测事件序列归约，推送里带结论）——面板若在动作
   * 返回值里自己 `setError`，就成了**第二个所有者**，两者会互相覆盖（2026-12-09 实测：
   * 面板把动作的 `ok:false` 设上、主进程随后推 `error:null` 清掉，或反之）。
   * 动作的即时 state 仍然有用（按钮立刻可点），所以保留同步。
   */
  const applyState = useCallback((result: BrowserResult): void => {
    if (result.state !== undefined) applySnapshot(result.state)
  }, [applySnapshot])

  /** 上报占位矩形（视口坐标 = contentView 坐标，见模块头注释）。 */
  const report = useCallback((): void => {
    const el = placeholderRef.current
    if (el === null) return
    const rect = el.getBoundingClientRect()
    void bridge?.setBuiltinBrowserBounds?.({
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
    })
  }, [bridge])

  // 订阅主进程推送：view 的真实变化是工具条的唯一事实源。
  useEffect(() => {
    if (!available) return
    const subscribe = bridge?.onBuiltinBrowserState
    if (subscribe === undefined) return
    let disposed = false
    const unsubscribe = subscribe((event: BrowserEvent) => {
      if (disposed) return
      if (event.kind === 'closed') {
        // view 没了（工具关的 / 随窗口销毁）：面板必须收起，且**不要再发 close**——
        // 视图已经不在，卸载时那一次 close 只会变成一次无谓的 IPC。
        onClose()
        return
      }
      if (event.state !== null && event.state !== undefined) applySnapshot(event.state)
      // 错误态**只应用**主进程的结论（唯一所有者）：面板不做「该不该清」的判断。
      setError(event.error)
    })
    return () => {
      disposed = true
      unsubscribe()
    }
  }, [available, bridge, onClose, applySnapshot])

  // 挂载：拉起壳里的视图 + 装几何监听；卸载：关掉视图（不留孤儿 target）。
  // 挂载时用「挂载那一刻」的 initialUrl；之后的 initialUrl 变化由下面的导航 effect 处理
  // （不重挂面板 —— 重挂会关掉 view 再重建，丢掉历史栈）。
  const mountUrlRef = useRef(initialUrl)
  useEffect(() => {
    if (!available) return
    let disposed = false
    void (async () => {
      const result = await bridge?.openBuiltinBrowser?.(mountUrlRef.current)
      if (disposed || result === undefined) return
      applyState(result)
      report()
    })()

    const el = placeholderRef.current
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { report() }) : null
    if (observer !== null && el !== null) observer.observe(el)
    // 位置变化（窗口缩放 / 外层滚动）ResizeObserver 抓不到，补两个事件。
    const onGeometry = (): void => { report() }
    window.addEventListener('resize', onGeometry)
    window.addEventListener('scroll', onGeometry, true)

    return () => {
      disposed = true
      observer?.disconnect()
      window.removeEventListener('resize', onGeometry)
      window.removeEventListener('scroll', onGeometry, true)
      void bridge?.closeBuiltinBrowser?.()
    }
  }, [available, bridge, applyState, report])

  /**
   * 面板已开时来了新的目标地址（会话流里再点一个链接 / 编辑器区把新 url 递进来）：
   * 直接 `navigateBuiltinBrowser` 导航过去，不重挂面板（保留前进/后退历史）。
   */
  const lastRequestedUrlRef = useRef(initialUrl)
  useEffect(() => {
    if (!available) return
    if (initialUrl === lastRequestedUrlRef.current) return
    lastRequestedUrlRef.current = initialUrl
    if (initialUrl === undefined || initialUrl === '') return
    const result = bridge?.navigateBuiltinBrowser?.(initialUrl)
    if (result === undefined) return
    void result.then(applyState).catch((e: unknown) => {
      setError(e instanceof Error ? e.message : String(e))
    })
  }, [available, bridge, initialUrl, applyState])

  const run = useCallback((action: (() => Promise<BrowserResult> | undefined) | undefined): void => {
    const result = action?.()
    if (result === undefined) return
    // 动作失败（含 IPC 抛错）**不**在这里设错误：主进程会把原因记进同一个所有者并推一条
    // （见 applyState 的注释）。唯一例外是 IPC 本身抛错（桥不可用）——那种失败主进程
    // 收不到，面板只能自己显示，否则用户什么都看不到。
    void result.then(applyState).catch((e: unknown) => {
      setError(e instanceof Error ? e.message : String(e))
    })
  }, [applyState])

  const submit = useCallback((event: React.FormEvent): void => {
    event.preventDefault()
    const url = address.trim()
    if (url === '') return
    // 提交后不再算「正在输入」：让随后的推送把地址栏校正成归一化后的真实 URL。
    editingRef.current = false
    run(() => bridge?.navigateBuiltinBrowser?.(url))
  }, [address, bridge, run])

  if (!available) {
    return (
      <div className={css.browserPanel} data-builtin-browser-panel="unavailable">
        <div className={css.browserUnavailable}>
          {floating
            ? '内置浏览器只在主窗口可用（视图挂在主窗口上）。'
            : '当前运行环境没有内置浏览器能力（需要桌面壳）。'}
        </div>
      </div>
    )
  }

  return (
    <div className={css.browserPanel} data-builtin-browser-panel="open">
      <form className={css.browserToolbar} onSubmit={submit}>
        <button
          type="button"
          className={css.editorAction}
          aria-label="后退"
          title="后退"
          data-browser-action="back"
          disabled={!canGoBack}
          onClick={() => { run(() => bridge?.builtinBrowserBack?.()) }}
        >
          <ArrowLeft size={15} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className={css.editorAction}
          aria-label="前进"
          title="前进"
          data-browser-action="forward"
          disabled={!canGoForward}
          onClick={() => { run(() => bridge?.builtinBrowserForward?.()) }}
        >
          <ArrowRight size={15} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className={css.editorAction}
          aria-label="刷新"
          title="刷新"
          data-browser-action="reload"
          onClick={() => { run(() => bridge?.builtinBrowserReload?.()) }}
        >
          <RotateCw size={15} strokeWidth={1.8} />
        </button>
        <input
          className={css.browserAddress}
          aria-label="地址"
          data-browser-address=""
          placeholder="输入网址（仅 http/https）"
          value={address}
          title={title}
          onFocus={() => { editingRef.current = true }}
          onBlur={() => { editingRef.current = false }}
          onChange={event => setAddress(event.target.value)}
        />
        <button
          type="button"
          className={css.editorAction}
          aria-label="关闭内置浏览器"
          title="关闭内置浏览器"
          data-browser-action="close"
          onClick={onClose}
        >
          <X size={15} strokeWidth={1.8} />
        </button>
      </form>
      {error !== null && <div className={css.browserError} role="status">{error}</div>}
      {/* 占位：真正的网页由主进程 WebContentsView 覆盖在这里。 */}
      <div className={css.browserPlaceholder} ref={placeholderRef} data-builtin-browser-placeholder="" />
    </div>
  )
}
