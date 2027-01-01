/**
 * Chat Input **角封（seal）** —— 设计源 `AI 会话.pen` → `VVoDi` `I0w5TJ`（组件源）
 * + `i4SE5d`「boards · 角封点击展开（定稿 · 四态）」。
 *
 * ## 1:1 几何（逐字取自设计稿，不估算）
 *
 * | 件 | 几何 | 颜色 |
 * |---|---|---|
 * | seal 框 | 150×60，`position:absolute`，**相对输入卡 (-22,-22)** | 透明 |
 * | coin | 34×34 @ (5,5)，r999，阴影 `0 3 8 #00000040` | `$mark-cream` = `#F2EFE5` |
 * | mark | 24×24 @ coin 内 (5,5)（三层开口环 + caret + 粉点） | `$mark-ink` / `$mark-pink` |
 * | ring track | 44×44 @ (0,0)，stroke 2.6 round | `#F2EFE596` |
 * | ring 弧 | 44×44 @ (0,0)，stroke 2.6 round，**18.6% 的强调弧** | `$brand-accent` = `#A9ACFF` |
 * | 轮步字 | JetBrains Mono 11，@ (52,8) | `$label-tertiary` |
 *
 * **币心正落在输入框左上角**（coin 34 居中于 (22,22) = 卡左上角；故 seal 框偏移 -22）。
 * 徽轨只在「框内」——弧从右上方 (−4°) 扫到左下方 (−86°)，覆盖卡片上边+左边那一角。
 *
 * ## 未展开态（态 0）：本组件实现的部分
 *
 * 未展开态承担三件事（设计稿 `i4SE5d` p3）：
 * ① 空闲时 = 上下文占用指示器（1/4 徽轨里 18.6% 的强调弧）；
 * ② 顶边上方那行等宽字「7 轮 / 5 步」= 轮次读数；
 * ③ 点它 = 披露开关（四态在后续轮次接）。
 *
 * 弧比例：设计稿示例画 18.6%（静态示例值）。这里按 `contextPressure` 的**占用率**
 * 驱动（`contextOccupancy`）：`percent/100 × 84°`（1/4 徽轨 90° 的 −4°…−86° 区间），
 * 最少画 18.6% 的示例小弧以免空环看起来像坏掉。数据缺失回落 18.6%。
 *
 * @module @corum/corum-ui-conversation/client/skeleton/Seal
 */
import type { ReactElement } from 'react'
import css from './Seal.module.css'

/** 1/4 徽轨的起止角（度；0° 在右侧，顺时针为正 —— 与设计稿 −4°…−86° 等价）。 */
const ARC_START_DEG = -4
const ARC_SWEEP_DEG = 82 // −86 − (−4) → 扫 82°（设计稿「−4°…−86°」）

/** 设计稿示例的强调弧百分比（18.6%；数据缺失时的回落值）。 */
export const DEFAULT_SEAL_PERCENT = 18.6

/**
 * 三层开口环（mark 24 的几何，设计稿 `design.lib.pen` 标识 v3）。
 * 与 `corum-celer-ui/CelerMark` 同源（同一份设计稿数值；跨包不能 import）。
 */
const RINGS = [
  { size: 24, x: 0, y: 0, innerRadius: 0.8527 },
  { size: 19.1616, x: 2.4192, y: 2.4192, innerRadius: 0.8155 },
  { size: 14.328, x: 4.836, y: 4.836, innerRadius: 0.7468 },
] as const
const RING_START_ANGLE = 35.5
const RING_SWEEP_ANGLE = 289
const CARET = { x: 9.588, y: 11.1, width: 1.4544, height: 2.1864, stroke: 0.54 } as const
const DOT = { x: 12.228, y: 11.196, size: 2.0016, radius: 0.140112 } as const

/** 画一段开口圆环的 SVG `d`。 */
function arcPath(cx: number, cy: number, r: number, startDeg: number, sweepDeg: number): string {
  const rad = (deg: number): number => (deg * Math.PI) / 180
  const a0 = rad(startDeg)
  const a1 = rad(startDeg + sweepDeg)
  const x0 = cx + r * Math.cos(a0)
  const y0 = cy + r * Math.sin(a0)
  const x1 = cx + r * Math.cos(a1)
  const y1 = cy + r * Math.sin(a1)
  return `M ${x0} ${y0} A ${r} ${r} 0 ${sweepDeg > 180 ? 1 : 0} 1 ${x1} ${y1}`
}

/** 品牌标识（mark 24×24，三层环 + caret + 粉点）。 */
function SealMark(): ReactElement {
  return (
    <svg width={24} height={24} viewBox="0 0 24 24" fill="none" aria-hidden="true" data-seal-mark="24">
      {RINGS.map((ring, index) => {
        const outer = ring.size / 2
        const inner = outer * ring.innerRadius
        const mid = (outer + inner) / 2
        const cx = ring.x + outer
        const cy = ring.y + outer
        return (
          <path
            key={index}
            d={arcPath(cx, cy, mid, RING_START_ANGLE, RING_SWEEP_ANGLE)}
            stroke="var(--corum-mark-ink, #0E0E1C)"
            strokeWidth={outer - inner}
            strokeLinecap="butt"
          />
        )
      })}
      <svg x={CARET.x} y={CARET.y} width={CARET.width} height={CARET.height} viewBox="0 0 26 40" overflow="visible">
        <path
          d="M7 6l13 14-13 14"
          stroke="var(--corum-mark-ink, #0E0E1C)"
          strokeWidth={CARET.stroke}
          strokeLinecap="butt"
          strokeLinejoin="miter"
          fill="none"
        />
      </svg>
      <rect x={DOT.x} y={DOT.y} width={DOT.size} height={DOT.size} rx={DOT.radius} fill="var(--corum-mark-pink, #F5276C)" />
    </svg>
  )
}

/**
 * 1/4 徽轨（44×44）：底轨 + 占用弧。
 *
 * 底轨 `M42.95 23.46a21 21 0 0 1-19.49 19.49`（设计稿 `Krxt8`）—— 一段 1/4 弧：
 * 圆心 (22,22)，半径 ~21，起点 ≈ (42.95, 23.46)（3 点钟略下），终点 ≈ (23.46, 42.95)（6 点钟）。
 * 占用弧 `N2tTl8` 是同一段弧上比例更短的一段（18.6% → `4.72,23.46 → 3.6,28.92`）。
 * 本实现按**同一段弧的比例**用 AI 助手给的公式动态算（弧长参数化）。
 * @param percent - 占用率（0..100）。
 * @returns 两段 path。
 */
function SealRing({ percent }: { percent: number }): ReactElement {
  const cx = 22
  const cy = 22
  const r = 21
  // 弧 = 从 3 点钟偏下一点（设计稿 −4°）顺时针扫 82°（到 −86°）。
  // 设计稿的 SVG 用「圆心 22,22 / r=21 / 起点在 (42.95,23.46)」—— 这里按同一起点角算。
  const startRad = Math.atan2(23.46 - cy, 42.95 - cx)
  const trackEndRad = Math.atan2(42.95 - cy, 23.46 - cx)
  const pt = (rad: number): { x: number; y: number } => ({ x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) })
  const trackEnd = pt(trackEndRad)
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : DEFAULT_SEAL_PERCENT))
  const eff = Math.max(clamped / 100, DEFAULT_SEAL_PERCENT / 100) // 最小 18.6%（设计稿示例弧）
  const sweep = (trackEndRad - startRad) * eff
  const arcEnd = pt(startRad + sweep)
  return (
    <svg className={css.ring} width={44} height={44} viewBox="0 0 44 44" fill="none" aria-hidden="true">
      <path
        d={`M42.95 23.46 A ${r} ${r} 0 0 1 ${trackEnd.x.toFixed(2)} ${trackEnd.y.toFixed(2)}`}
        stroke="#F2EFE596"
        strokeWidth={2.6}
        strokeLinecap="round"
        fill="none"
      />
      <path
        className={css.arc}
        d={`M42.95 23.46 A ${r} ${r} 0 0 1 ${arcEnd.x.toFixed(2)} ${arcEnd.y.toFixed(2)}`}
        stroke="var(--corum-brand-accent, #A9ACFF)"
        strokeWidth={2.6}
        strokeLinecap="round"
        fill="none"
      />
    </svg>
  )
}

/** 角封 props。 */
export interface SealProps {
  /** 上下文占用百分比（`contextOccupancy(percent)`）；缺省 18.6%。 */
  readonly percent?: number | undefined
  /** 轮次 / 步数读数（设计稿 `7 轮 / 5 步`）；缺省不渲染该行。 */
  readonly rounds?: { readonly turns: number; readonly steps: number } | undefined
  /** 点角封（披露开关 —— 展开态后续轮次接）。 */
  readonly onToggle?: (() => void) | undefined
  /** 展开态：封角旋转 180°（设计稿 `pg00400` p2：「点击角封 → 封角旋转 180°」）。 */
  readonly rotated?: boolean | undefined
  /**
   * 纯视觉角封（空态 `vqdIs` 裁决）：只画币 34 + 1/4 徽轨，不画轮步字、
   * 不可点击（币光标 default、不弹卡 1，title「新会话」）。
   */
  readonly bare?: boolean | undefined
}

/**
 * Chat Input 角封（未展开态）。
 * @returns seal 元素树（绝对定位在输入卡左上角）。
 */
export function Seal({ percent, rounds, onToggle, rotated = false, bare = false }: SealProps): ReactElement {
  return (
    <div className={css.seal} data-celer-seal="true" data-seal-anchor="true" data-rotated={rotated ? 'true' : undefined} data-seal-bare={bare ? 'true' : undefined}>
      {!bare && rounds !== undefined && (
        <span className={css.rounds} data-seal-rounds="true">{`${rounds.turns} 轮 / ${rounds.steps} 步`}</span>
      )}
      <SealRing percent={percent ?? DEFAULT_SEAL_PERCENT} />
      {bare ? (
        <div
          className={css.coin}
          data-seal-coin-bare="true"
          aria-label="新会话"
          role="img"
          title="新会话"
        >
          <span className={css.markWrap}>
            <SealMark />
          </span>
        </div>
      ) : (
        <button
          type="button"
          className={css.coin}
          aria-label="会话上下文与轮次"
          title={rounds === undefined ? undefined : `${rounds.turns} 轮 / ${rounds.steps} 步`}
          onClick={onToggle}
        >
          <span className={css.markWrap}>
            <SealMark />
          </span>
        </button>
      )}
    </div>
  )
}
