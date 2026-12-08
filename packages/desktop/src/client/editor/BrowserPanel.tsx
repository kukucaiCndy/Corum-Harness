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

/**
 * `window.corumDesktop` 的**本地面**（红线 3：不 import preload 的类型，
 * 只声明本面板用到的那七个方法）。
 */
interface BuiltinBrowserBridge {
  openBuiltinBrowser?: (url?: string) => Promise<BrowserResult>
  navigateBuiltinBrowser?: (url: string) => Promise<BrowserResult>
  builtinBrowserBack?: () => Promise<BrowserResult>
  builtinBrowserForward?: () => Promise<BrowserResult>
  builtinBrowserReload?: () => Promise<BrowserResult>
  setBuiltinBrowserBounds?: (rect: { x: number; y: number; width: number; height: number }) => Promise<BrowserResult>
  closeBuiltinBrowser?: () => Promise<BrowserResult>
}

/** 取内置浏览器桥（不在桌面壳里 = undefined）。 */
function browserBridge(): BuiltinBrowserBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { corumDesktop?: BuiltinBrowserBridge }).corumDesktop
}

/** BrowserPanel 的 props。 */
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

  /** 把壳返回的 state 同步进工具条。 */
  const applyState = useCallback((result: BrowserResult): void => {
    if (result.state !== undefined) {
      setAddress(result.state.url)
      setTitle(result.state.title)
      setCanGoBack(result.state.canGoBack)
      setCanGoForward(result.state.canGoForward)
    }
    setError(result.ok ? null : result.error ?? '操作失败')
  }, [])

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

  // 挂载：拉起壳里的视图 + 装几何监听；卸载：关掉视图（不留孤儿 target）。
  useEffect(() => {
    if (!available) return
    let disposed = false
    void (async () => {
      const result = await bridge?.openBuiltinBrowser?.(initialUrl)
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
  }, [available, bridge, initialUrl, applyState, report])

  const run = useCallback((action: (() => Promise<BrowserResult> | undefined) | undefined): void => {
    const result = action?.()
    if (result === undefined) return
    void result.then(applyState).catch((e: unknown) => {
      setError(e instanceof Error ? e.message : String(e))
    })
  }, [applyState])

  const submit = useCallback((event: React.FormEvent): void => {
    event.preventDefault()
    const url = address.trim()
    if (url === '') return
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
