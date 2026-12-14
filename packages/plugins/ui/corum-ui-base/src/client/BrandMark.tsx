/**
 * BrandMark —— 矩道 Celer 标识 v3（`design.lib.pen` → `Y0VhR2` BRAND · 标识 v3 的 SVG 落地）。
 *
 * 几何**全部由边长 S 推导**（缩放只改一个量，比例不动）：
 *   · 三条同轴弧带：外径 S / 0.7984 S / 0.597 S，内径比 0.8527 / 0.8155 / 0.7534；
 *     开口 71° 居右（startAngle 35.5° + sweep 289°，径向切刀，缩放只变细不变糊）。
 *   · 中心「> ▪」是命令行提示符：caret 与环带同色，方点是**唯一彩色**。
 *   · caret 线宽 = 7.2 × S / 320（1px 为下限）；S ≤ 20 时舍去 caret，只留环带 + 粉点。
 *
 * 配色：环带 + caret 走 `currentColor`（深底米白 / 浅底墨，由使用方给色）；
 * 粉点恒定 `#F5276C` —— 这是界面里**唯一允许出现品红的位置**（DESIGN §1.4）。
 *
 * 不再用任何位图标识（旧鲸鱼位图已随换盘停用）。
 * @module corum-ui-base/client/BrandMark
 */

const BANDS = [
  { offset: 0, size: 1, inner: 0.8527 },
  { offset: 0.1008, size: 0.7984, inner: 0.8155 },
  { offset: 0.2015, size: 0.597, inner: 0.7534 },
] as const

/** 开口 71° 居右：从 +x 轴顺时针 35.5° 起，扫 289°。 */
const START_DEG = 35.5
const SWEEP_DEG = 289
/** 标识方点（界面唯一的品红）。 */
const MARK_PINK = '#F5276C'

function polar(cx: number, cy: number, r: number, deg: number): [number, number] {
  const rad = (deg * Math.PI) / 180
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)]
}

/** 一条弧带（环形扇区）的路径：外弧顺时针 → 径向切 → 内弧逆时针 → 闭合。 */
function bandPath(cx: number, cy: number, outer: number, inner: number): string {
  const end = START_DEG + SWEEP_DEG
  const [x0, y0] = polar(cx, cy, outer, START_DEG)
  const [x1, y1] = polar(cx, cy, outer, end)
  const [x2, y2] = polar(cx, cy, inner, end)
  const [x3, y3] = polar(cx, cy, inner, START_DEG)
  const n = (v: number): string => String(Number(v.toFixed(4)))
  return `M${n(x0)} ${n(y0)}A${n(outer)} ${n(outer)} 0 1 1 ${n(x1)} ${n(y1)}L${n(x2)} ${n(y2)}A${n(inner)} ${n(inner)} 0 1 0 ${n(x3)} ${n(y3)}Z`
}

export interface BrandMarkProps {
  /** 边长（px）。S ≤ 20 时不画 caret。 */
  size?: number
  /** 环带 + caret 的颜色（默认跟随文字色）。 */
  color?: string
  className?: string
  /** 无障碍名；不给则视为装饰（aria-hidden）。 */
  title?: string
}

export function BrandMark({ size = 24, color = 'currentColor', className, title }: BrandMarkProps) {
  const s = size
  const dot = 0.0834 * s
  const caretBox = { x: 0.3995 * s, y: 0.4625 * s, w: 0.0606 * s, h: 0.0911 * s }
  // caret 的线宽以**节点 px** 计（7.2 × S / 320，1px 下限）；换算进它自己的 viewBox 单位。
  const caretStrokePx = Math.max(1, (7.2 * s) / 320)
  const caretStrokeUnits = caretStrokePx / (caretBox.w / 26)
  return (
    <svg
      className={className}
      width={s}
      height={s}
      viewBox={`0 0 ${s} ${s}`}
      fill="none"
      role={title === undefined ? 'presentation' : 'img'}
      aria-label={title}
      aria-hidden={title === undefined ? true : undefined}
      data-brand-mark=""
    >
      {BANDS.map((band) => {
        const outer = (band.size * s) / 2
        const cx = band.offset * s + outer
        return <path key={band.inner} d={bandPath(cx, cx, outer, outer * band.inner)} fill={color} />
      })}
      {s > 20 && (
        <svg x={caretBox.x} y={caretBox.y} width={caretBox.w} height={caretBox.h} viewBox="0 0 26 40">
          <path d="M3.6 3.6L22.4 20L3.6 36.4" stroke={color} strokeWidth={caretStrokeUnits} />
        </svg>
      )}
      <rect x={0.5095 * s} y={0.4665 * s} width={dot} height={dot} rx={0.07 * dot} fill={MARK_PINK} />
    </svg>
  )
}
