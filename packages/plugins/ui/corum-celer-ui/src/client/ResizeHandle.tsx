/**
 * 可拖分隔条（1px 视觉分隔线的 5px 命中区）。
 *
 * ## 为什么是独立组件
 *
 * 骨架里三条分隔线（侧栏|会话栏、会话栏|右区、编辑器|资源管理器）+ 底部面板
 * 上边界都要能拖。拖拽的命中区比那条 1px 线宽（否则鼠标对不上），所以把它做成
 * 包住 separator 的 `position: relative` 手柄，里面放 1px 视觉线 + 5px 透明命中块。
 *
 * ## 指针逻辑（为什么监听 window 而不是靠 setPointerCapture）
 *
 * 用 `pointerdown` 记起点，然后 `window.addEventListener('pointermove'/'pointerup')`
 * 收尾 —— 不用 `setPointerCapture`。理由：CDP 的 `Input.dispatchMouseEvent`（合成
 * 鼠标事件）在捕获下**不把 move/up 路由回被捕获的元素**（实测：`resizing` 一直置位、
 * handle 只收到 pointerdown，拖不动），而 window 级监听对真实鼠标与合成事件都成立。
 * 真实鼠标也有指针离开 handle 的情况（拖到别处），window 监听正好覆盖。
 *
 * ⚠️ 手柄必须 `-webkit-app-region: no-drag`：标题栏的拖动区会吞掉鼠标事件
 * （旧壳 AppFrame.tsx:2108-2112 的实测坑）。
 *
 * @module @corum/corum-celer-ui/client/ResizeHandle
 */
import { useCallback, useEffect, useRef } from 'react'
import type { ReactElement } from 'react'
import css from './ResizeHandle.module.css'

/** 手柄方向：`vertical` = 竖线（拖宽度）、`horizontal` = 横线（拖高度）。 */
export type ResizeAxis = 'vertical' | 'horizontal'

/** 手柄的注入面。 */
export interface ResizeHandleProps {
  /** 竖线拖宽度 / 横线拖高度。 */
  readonly axis: ResizeAxis
  /** 无障碍标签（如「调整侧栏宽度」）。 */
  readonly label: string
  /** 按下瞬间回调（调用方在此记下起点尺寸）。 */
  readonly onResizeStart?: () => void
  /**
   * 拖拽中每次移动回调：位移是**相对按下点**的累计值（不是增量）。
   * 调用方自己按 `startSize + offset` 算新值。
   * @param offset - 累计位移（px）：向右 / 向下为正。
   */
  readonly onResize: (offset: number) => void
  /**
   * 拖拽结束回调（可选）：调用方据此「提交」当前值。
   */
  readonly onResizeEnd?: () => void
  /** 双击手柄：一些分隔条双击复位（可选）。 */
  readonly onReset?: () => void
  /** 附加 data 属性（测试定位用）。 */
  readonly testId?: string
}

/**
 * 可拖分隔条手柄。
 * @param props - 见 {@link ResizeHandleProps}。
 * @returns 手柄元素树。
 */
export function ResizeHandle({
  axis, label, onResizeStart, onResize, onResizeEnd, onReset, testId,
}: ResizeHandleProps): ReactElement {
  const drag = useRef<{ start: number; active: boolean }>({ start: 0, active: false })
  // 回调放 ref：window 监听器只在拖拽期间挂一次，不能因 props 变化重挂（重挂会丢事件）。
  const cb = useRef({ onResize, onResizeEnd, axis })
  cb.current = { onResize, onResizeEnd, axis }

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    // 只响应主键（左键）。
    if (e.button !== 0) return
    e.preventDefault()
    drag.current = { start: axis === 'vertical' ? e.clientX : e.clientY, active: true }
    document.body.dataset.resizing = axis
    onResizeStart?.()
  }, [axis, onResizeStart])

  // 拖拽期间挂 window 级监听（见模块头：CDP 合成鼠标事件下 pointer capture 不路由）。
  useEffect(() => {
    const onMove = (e: PointerEvent): void => {
      if (!drag.current.active) return
      const pos = cb.current.axis === 'vertical' ? e.clientX : e.clientY
      cb.current.onResize(pos - drag.current.start)
    }
    const onUp = (): void => {
      if (!drag.current.active) return
      drag.current.active = false
      delete document.body.dataset.resizing
      cb.current.onResizeEnd?.()
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [])

  return (
    <div
      className={css.handle}
      data-axis={axis}
      data-testid={testId}
      role="separator"
      aria-orientation={axis === 'vertical' ? 'vertical' : 'horizontal'}
      aria-label={label}
      onPointerDown={onPointerDown}
      onDoubleClick={onReset}
    >
      <span className={css.line} aria-hidden="true" />
    </div>
  )
}
