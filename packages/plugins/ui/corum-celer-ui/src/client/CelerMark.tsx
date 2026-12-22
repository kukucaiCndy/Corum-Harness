/**
 * Celer 标识（`design.lib.pen` 的「mark 24 · 标识 v3（定稿几何）」，24×24）。
 *
 * ## 几何（逐字取自设计稿，不估算）
 *
 * ```
 * 三层同心开口环（innerRadius + startAngle 35.5 + sweepAngle 289）
 *   band 1  24×24              @0,0                   innerRadius 0.8527
 *   band 2  19.1616×19.1616    @2.4192,2.4192         innerRadius 0.8155
 *   band 3  14.328×14.328      @4.836,4.836           innerRadius 0.7468
 * caret  1.4544×2.1864  @9.588,11.1   stroke 0.54 $mark-band（viewBox 26×40 的 `M7 6l13 14-13 14`）
 * dot    2.0016×2.0016  @12.228,11.196 r=0.140112 $mark-pink
 * ```
 *
 * 设计稿里环是 `ellipse + innerRadius / startAngle / sweepAngle`（pen 的开口环捷径）。
 * 本组件用 SVG 弧线画同一段环，颜色走设计变量（`--celer-mark-band` / `--celer-mark-pink`）。
 *
 * @module @corum/corum-celer-ui/client/CelerMark
 */
import type { ReactElement } from 'react'

/** 标识尺寸（px）。设计稿定值：20（铭牌 wordmark 内）· 24（悬浮 logo / Win 展开键）·
 *  96（右侧空态水印，opacity 0.14，§vSKbj）。 */
export type CelerMarkSize = 20 | 24 | 96

/** 设计稿的开口环参数（三层共用）。 */
const RING_START_ANGLE = 35.5
const RING_SWEEP_ANGLE = 289

/** 三层环（24 尺寸下的几何；innerRadius 是相对外半径的比例）。 */
const RINGS = [
  { size: 24, x: 0, y: 0, innerRadius: 0.8527 },
  { size: 19.1616, x: 2.4192, y: 2.4192, innerRadius: 0.8155 },
  { size: 14.328, x: 4.836, y: 4.836, innerRadius: 0.7468 },
] as const

/** 中心的 caret（24 尺寸下）。 */
const CARET = { x: 9.588, y: 11.1, width: 1.4544, height: 2.1864, stroke: 0.54 } as const

/** 粉点（24 尺寸下的几何）。 */
const DOT = { x: 12.228, y: 11.196, size: 2.0016, radius: 0.140112 } as const

/**
 * 画一个开口圆环（stroke 弧）的 SVG `d`。
 * @param cx - 圆心 x（px）。
 * @param cy - 圆心 y（px）。
 * @param r - 中线半径（px）。
 * @param startDeg - 起始角（度；0° 在右侧，顺时针为正）。
 * @param sweepDeg - 扫过角（度）。
 * @returns `d` 属性字符串。
 */
function arcPath(cx: number, cy: number, r: number, startDeg: number, sweepDeg: number): string {
  const rad = (deg: number): number => (deg * Math.PI) / 180
  const a0 = rad(startDeg)
  const a1 = rad(startDeg + sweepDeg)
  const x0 = cx + r * Math.cos(a0)
  const y0 = cy + r * Math.sin(a0)
  const x1 = cx + r * Math.cos(a1)
  const y1 = cy + r * Math.sin(a1)
  const largeArc = sweepDeg > 180 ? 1 : 0
  return `M ${x0} ${y0} A ${r} ${r} 0 ${largeArc} 1 ${x1} ${y1}`
}

/**
 * Celer 标识。
 *
 * 设计稿里 **mark 20（铭牌 wordmark 内）只有三层环 + 粉点**，**mark 24（悬浮 logo /
 * Win·Linux 展开键）多一个 caret**（viewBox 26×40 的 `M7 6l13 14-13 14`）。
 * 两者几何逐字取自设计稿 R2PDv / k1c2eJ。
 * @param props.size - 尺寸（20 / 24 / 96，设计稿定值）。
 * @param props.color - 环 / caret 色（缺省读 `--celer-mark-band`，深色为米白）。
 * @returns 标识元素树。
 */
export function CelerMark({ size = 24, color = 'var(--celer-mark-band)' }: {
  size?: CelerMarkSize
  color?: string
}): ReactElement {
  const k = size / 24
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      fill="none"
      aria-hidden="true"
      data-celer-mark={size}
    >
      {RINGS.map((ring, index) => {
        const outer = ring.size / 2
        const inner = outer * ring.innerRadius
        const mid = (outer + inner) / 2
        const cx = (ring.x + outer) * k
        const cy = (ring.y + outer) * k
        return (
          <path
            key={index}
            d={arcPath(cx, cy, mid * k, RING_START_ANGLE, RING_SWEEP_ANGLE)}
            stroke={color}
            strokeWidth={(outer - inner) * k}
            strokeLinecap="butt"
          />
        )
      })}
      {size === 24 && (
        <svg
          x={CARET.x}
          y={CARET.y}
          width={CARET.width}
          height={CARET.height}
          viewBox="0 0 26 40"
          overflow="visible"
        >
          <path
            d="M7 6l13 14-13 14"
            stroke={color}
            strokeWidth={CARET.stroke}
            strokeLinecap="butt"
            strokeLinejoin="miter"
            fill="none"
          />
        </svg>
      )}
      <rect
        x={DOT.x * k}
        y={DOT.y * k}
        width={DOT.size * k}
        height={DOT.size * k}
        rx={DOT.radius * k}
        fill="var(--celer-mark-pink)"
      />
    </svg>
  )
}
