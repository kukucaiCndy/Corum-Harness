/**
 * 官方 `rightbar` 槽的 **owner 面**（父级 `renderSlot('rightbar', owner)` 的入参）。
 *
 * ## 为什么有这个文件（2026-11-13，历史缺陷：右侧栏整块渲染不出）
 *
 * 官方 `@deepseek-ai/dsh-client-ui-layout` 的 AppFrame 这样渲染右栏：
 *
 * ```ts
 * renderSlot('rightbar', { width: normal.rightbar, viewportWidth: viewport, canShow: normal.rightbar > 0 })
 * ```
 *
 * 官方 `@deepseek-ai/dsh-client-ui-sidebar-right` 的 `RightbarRoot` 把这三个值
 * 原样下发给每个会话子树，`RightbarSeat` 直接拿它们算面板像素宽：
 * `width: fullscreen ? '100vw' : width` 与 `--dsh-sidebar-width: ${width}px`。
 * 壳此前传的是 `{}`（见 git 历史里的 `renderSlot('rightbar', {})`）⇒ `undefined`
 * ⇒ 面板宽度是 `undefinedpx`（CSS 里是无效声明）。
 *
 * 故本壳必须给出与官方**同语义**的三格：
 *  - `width`：正常态右栏面板宽（px，**0 = 容不下**；不是保存的偏好值）；
 *  - `viewportWidth`：当前帧宽（px）；
 *  - `canShow`：能否在 400px 中央面旁保住 300px 的右栏。
 *
 * ## 为什么是局部接口而不是 import 官方实现包（红线 3）
 *
 * 形状取自官方 `dsh-client-ui-layout` 的 `RightbarOwnerProps`（纯数据，无行为），
 * 在本包按**能力面**重声明：跨 bundle 的类型面收窄成局部接口，不把官方实现包
 * 拖进本包的运行时依赖。
 *
 * ## 口径（照抄官方 `computeColumns` 的右列段）
 *
 * 官方：`available = viewport - sidebar - 400`；
 * `r = rightbar === 0 || available < 300 ? 0 : min(available, clamp(pref, 300, viewport * 0.7))`，
 * 其中偏好 `pref = viewport * 0.45`（`layoutInfo.rightbar ?? viewport * .45`）。
 *
 * 本壳的右栏是**覆盖层**（`AppFrame.module.css` 的 `.rightbarCol` 是 `inset: 0`
 * 的绝对定位层，官方面板自带 `position: absolute; right: 0`），不参与网格列宽
 * 求解 ⇒ 没有侧栏让位这一步，`available = viewport - 400` 即可；其余口径不变。
 *
 * @module @corum/corum-ide-ui/client/rightbar-owner
 */

/** 官方右栏面板的最小可用宽（px）。 */
const RIGHTBAR_MIN_WIDTH = 300
/** 中央面为右栏让位所需的最小宽（px）。 */
const RIGHTBAR_CENTER_MIN_WIDTH = 400
/** 右栏最多占帧宽的比例（官方 `RIGHTBAR_MAX_RATIO`）。 */
const RIGHTBAR_MAX_RATIO = 0.7
/** 右栏宽默认偏好占帧宽的比例（官方 `layoutInfo.rightbar ?? viewport * .45`）。 */
const RIGHTBAR_PREFERENCE_RATIO = 0.45

/**
 * `rightbar` 槽的 owner 面（与官方 `RightbarOwnerProps` 同形同义）。
 *
 * 只放**数据**：`usePanelInfo` / `useViews` 两个选择器钩子**不在这里**——
 * 前者由标准面（`ctx.slots.provideRoot({ hooks: { panelInfo } })`）注入，
 * 后者是 `ui-sidebar-right` 自己的 inject 面（`hooks.views`）。owner 面的
 * 优先级最高，把钩子塞在这里等于覆盖真源（右栏会变成空壳）。
 */
export interface RightbarOwnerFace {
  /** 正常态右栏面板宽（px；0 = 当前帧宽容不下，不显示右栏）。 */
  readonly width: number
  /** 当前帧宽（px）。 */
  readonly viewportWidth: number
  /** 是否能在 400px 中央面旁保住 300px 的右栏。 */
  readonly canShow: boolean
}

/**
 * 由帧宽算出右栏 owner 面（官方 `computeColumns` 右列段的同语义实现）。
 * @param frameWidth - 帧宽（px；未测量时为 0）。
 * @returns owner 面三格；容纳不下时 `width = 0`、`canShow = false`。
 */
export function rightbarOwnerProps(frameWidth: number): RightbarOwnerFace {
  const viewportWidth = Number.isFinite(frameWidth) && frameWidth > 0 ? Math.round(frameWidth) : 0
  const available = viewportWidth - RIGHTBAR_CENTER_MIN_WIDTH
  if (available < RIGHTBAR_MIN_WIDTH) return { width: 0, viewportWidth, canShow: false }
  const preference = Math.round(viewportWidth * RIGHTBAR_PREFERENCE_RATIO)
  const width = Math.min(
    available,
    Math.min(viewportWidth * RIGHTBAR_MAX_RATIO, Math.max(RIGHTBAR_MIN_WIDTH, preference)),
  )
  return { width: Math.round(width), viewportWidth, canShow: width > 0 }
}
