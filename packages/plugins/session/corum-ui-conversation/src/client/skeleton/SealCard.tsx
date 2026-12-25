/**
 * 角封展开态 · **卡 1**（设计源 `AI 会话.pen` → `pg00400`「show · 态1 卡1」，
 * 208 宽 · `#1E1E2B` · `gap:12` · `pad:[16,16,28,16]`）。
 *
 * ## 字段缺口如实降级（照 `corum-memory` 的 `LightTable` 先例）
 *
 * 设计稿画了四段环 + 压缩行 + 两格指标 + 子 Agent 列表；本组件**只渲染数据面真有的**：
 *
 * | 设计稿字段 | 数据面 | 处置 |
 * |---|---|---|
 * | 环四段：对话 / 工具 / 系统 | `contextBreakdown.{message,tools,system}Tokens` | ✅ 真数 |
 * | 环第四段：检索 | 无（基座无检索段投影） | 该段不画，余量并入「未用」 |
 * | 中心「18.6% 占用」 | `contextPressure.{pressureTokens,contextWindow}` | ✅ 真数 |
 * | 「已压缩 2/5 轮」+ 压缩按钮 | 无（无会话级压缩计数投影） | **整段不渲染** |
 * | 「费用预估 ≈ ¥3.42」 | 无（基座无会话级费用投影，见 ide-ui session-bar 同名注释） | **整格不渲染** |
 * | 「缓存命中 68%」 | `tokenUsage.{cacheRead,cacheWrite,uncachedInput}Tokens` | ✅ 真数（算出） |
 * | 子 AGENT 列表（名 + 状态行） | `subagentCatalog[].label` | 只有名 ⇒ 状态行不渲染（不编「Step 2/3 · 4m 12s」） |
 *
 * 环的百分比一律是**占当前占用（pressureTokens）的比例**，四段合计恒 100%（未用补数，
 * 与 ide-ui `AgentStatusDetail` 同口径——那里修过「四段相加 129%」的几何不成立 bug）。
 *
 * @module @corum/corum-ui-conversation/client/skeleton/SealCard
 */
import type { ReactElement } from 'react'
import css from './SealCard.module.css'

/** 环的一段（名字 + 占比 + 颜色）。 */
export interface SealCardSegment {
  readonly key: string
  readonly label: string
  readonly percent: number
  readonly color: string
}

/** 卡 1 的 props（全部可选 —— 缺数据的块整段不渲染）。 */
export interface SealCardProps {
  /** 当前占用百分比（占 contextWindow；缺则不画环）。 */
  readonly occupancyPercent?: number | undefined
  /** 环的四段（按占比给；缺则不画图例与环）。 */
  readonly segments?: readonly SealCardSegment[] | undefined
  /** 缓存命中率（0–100；缺则不渲染该格）。 */
  readonly cacheHitPercent?: number | undefined
  /** 子 Agent 列表（只有名字，状态行不渲染）。 */
  readonly subagents?: readonly { readonly id: string; readonly name: string }[] | undefined
}

/** 环半径与描边（设计稿 64 环）。 */
const R = 26
const STROKE = 12
const CIRCUMFERENCE = 2 * Math.PI * R

/**
 * 环：一段一条 `stroke-dasharray`（自 12 点方向起顺时针累加）。
 * @param props - 段落与颜色。
 * @returns SVG。
 */
function SegmentRing({ segments }: { readonly segments: readonly SealCardSegment[] }): ReactElement {
  let offset = 0
  return (
    <svg className={css.ring} viewBox="0 0 64 64" role="img" aria-label="上下文构成">
      <circle cx="32" cy="32" r={R} fill="none" stroke="#F2EFE52E" strokeWidth={STROKE} />
      {segments.filter(s => s.percent > 0).map((segment) => {
        const length = (segment.percent / 100) * CIRCUMFERENCE
        const dash = `${String(length)} ${String(CIRCUMFERENCE - length)}`
        const element = (
          <circle
            key={segment.key}
            cx="32"
            cy="32"
            r={R}
            fill="none"
            stroke={segment.color}
            strokeWidth={STROKE}
            strokeDasharray={dash}
            strokeDashoffset={-offset}
            transform="rotate(-90 32 32)"
            data-seal-segment={segment.key}
          />
        )
        offset += length
        return element
      })}
    </svg>
  )
}

/**
 * 卡 1（设计稿 `pg00400` 态 1）。
 * @param props - 见 {@link SealCardProps}。
 * @returns 卡片元素树。
 */
export function SealCard({ occupancyPercent, segments, cacheHitPercent, subagents }: SealCardProps): ReactElement {
  const hasRing = occupancyPercent !== undefined && segments !== undefined && segments.length > 0
  const hasSubs = subagents !== undefined && subagents.length > 0
  return (
    <div className={css.card} data-celer-seal-card="true">
      {hasRing && (
        <div className={css.ctx}>
          <div className={css.ringWrap}>
            <SegmentRing segments={segments} />
            <span className={css.ringCenter}>
              <span className={css.ringValue} data-seal-occupancy="true">{`${String(Math.round(occupancyPercent))}%`}</span>
              <span className={css.ringKey}>占用</span>
            </span>
          </div>
          <ul className={css.legend}>
            {segments.map(segment => (
              <li key={segment.key} className={css.legendRow}>
                <span className={css.legendName}>
                  <span className={css.dot} style={{ background: segment.color }} aria-hidden />
                  <span>{segment.label}</span>
                </span>
                <span className={css.legendValue}>{`${String(Math.round(segment.percent))}%`}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {cacheHitPercent !== undefined && (
        <>
          <span className={css.divider} aria-hidden />
          <div className={css.metrics}>
            <div className={css.metric}>
              <span className={css.metricKey}>缓存命中</span>
              <span className={css.metricValue} data-seal-cache-hit="true">{`${String(Math.round(cacheHitPercent))}%`}</span>
            </div>
          </div>
        </>
      )}
      {hasSubs && (
        <>
          <span className={css.divider} aria-hidden />
          <div className={css.subs}>
            <div className={css.subsHead}>
              <span className={css.subsTitle}>子 AGENT</span>
              <span className={css.subsTotal}>{`共 ${String(subagents.length)}`}</span>
            </div>
            {subagents.map(sub => (
              <div key={sub.id} className={css.subRow}>
                <span className={css.subDot} aria-hidden />
                <span className={css.subName}>{sub.name}</span>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
