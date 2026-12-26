/**
 * 标题栏带子的横向几何（会话段宽 + 尾部拖拽填充宽）——纯函数，便于单测钉住。
 *
 * ## 为什么单独成文件
 * 2026-12-18 用户报障（Windows 真机）：打开编辑器后，最小化/最大化/关闭按钮
 * 不贴在窗口右上角，而是落在「对话区右缘」（画面中间）。根因：标题栏带子只
 * 铺到对话区右缘（`bandWidth`），自绘窗口按钮是带子的最后一个元素 ⇒ 带子多宽，
 * 按钮就在哪里。修法（壳侧 AppFrame）：win32/linux 把 `bandWidth` 铺到**窗口
 * 右缘**，另传 `sessionRight`（对话区右缘）——会话段仍止于对话区右缘，右侧
 * （编辑器/终端上方）出一段 `.dragTail` 纯拖拽填充，窗口按钮贴带子最右缘
 * （= 窗口右上角）。macOS 有系统红绿灯、无自绘按钮，带子仍只到对话区右缘。
 *
 * 这条几何错了不报错，只会让按钮错位或压住编辑器标签行，故抽成纯函数 + 单测。
 *
 * @module corum-ui-titlebar/client/titlebar-band-geometry
 */

/** 三个自绘窗口控制按钮的总宽（3 × 46，见 TitleBar.module.css 的 .winBtn）。 */
export const WINDOW_CONTROLS_WIDTH = 138

/** 几何输入（全部 px）。 */
export interface TitlebarBandGeometryInput {
  /** 带子总宽：macOS = 对话区右缘；win32/linux = 窗口右缘（壳下发）。 */
  readonly bandWidth: number
  /** 会话段右缘（= 对话区右缘）；缺省 = bandWidth（macOS / 浮窗旧语义）。 */
  readonly sessionRight?: number | undefined
  /** 控件段右缘（会话段左缘）：窗口按钮之前那块控件层 + 左让位的总右缘。 */
  readonly controlsWidth: number
  /** 浮窗时为红绿灯让位（66），主窗不使用（会话段左缘用 controlsWidth）。 */
  readonly leftColumnReserve: number
  /** 是否渲染自绘窗口控制按钮（仅主窗 + win32/linux）。 */
  readonly showWindowControls: boolean
  /** 是否浮窗变体（会话段左缘 = leftColumnReserve）。 */
  readonly floating: boolean
}

/** 几何输出。 */
export interface TitlebarBandGeometry {
  /** 会话段宽（px）：自 controlsWidth 起。 */
  readonly sessionWidth: number
  /** 会话段右缘 → 窗口按钮左缘的尾部拖拽填充宽（px）；macOS 恒 0。 */
  readonly tailWidth: number
}

/**
 * 计算会话段宽与尾部拖拽填充宽。
 *
 * @param input - 见 {@link TitlebarBandGeometryInput}。
 * @returns 会话段宽 + 尾部填充宽（都为非负 px）。
 */
export function titlebarBandGeometry(input: TitlebarBandGeometryInput): TitlebarBandGeometry {
  const controlsW = input.showWindowControls ? WINDOW_CONTROLS_WIDTH : 0
  // 带子可用右缘：有自绘窗口按钮时按钮固定占最右 138px（贴窗口右上角），
  // 会话段不得压到按钮下面 ⇒ 右缘 = min(会话段右缘, 带子右缘 − 按钮宽)。
  const bandRight = Math.min(
    input.sessionRight !== undefined ? input.sessionRight : input.bandWidth,
    Math.max(0, input.bandWidth - controlsW),
  )
  const sessionLeft = input.floating ? input.leftColumnReserve : input.controlsWidth
  const sessionWidth = Math.max(0, bandRight - sessionLeft)
  const sessionEnd = sessionLeft + sessionWidth
  const tailWidth = input.showWindowControls
    ? Math.max(0, input.bandWidth - controlsW - sessionEnd)
    : 0
  return { sessionWidth, tailWidth }
}
