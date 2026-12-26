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
import { useState, type ReactElement } from 'react'
import css from './SealCard.module.css'

/** 环的一段（名字 + 占比 + 颜色）。 */
export interface SealCardSegment {
  readonly key: string
  readonly label: string
  readonly percent: number
  readonly color: string
}

/**
 * 卡 1 子 Agent 列表的分档（设计源 `pg00400` 态 1b：「点『查看全部 5 个 ›』—— 不弹层、
 * 不滚动：同一张卡向上长高 78px，列表从 3 条补齐到 5 条，链接翻成『收起 3 个 ‹』」；
 * 「列表最高长到 6 条（再高会顶到顶栏）」）。
 */
export const SUBS_COLLAPSED_ROWS = 3
export const SUBS_MAX_ROWS = 6

/** 卡 2 右列 · 会话读数（全部来自 `tokenUsage` + `sessionStats`，缺的项不渲染）。 */
export interface SealCardReadouts {
  readonly tokensIn?: number | undefined
  readonly tokensOut?: number | undefined
  readonly thinkMs?: number | undefined
  readonly durationMs?: number | undefined
  readonly turns?: number | undefined
  readonly steps?: number | undefined
}

/** 卡 2 右列 · 生成速度（`decodeTokens/decodeMs` 与 `ttftMs/ttftSteps`）。 */
export interface SealCardSpeed {
  readonly avgTps: number
  readonly firstTokenMs?: number | undefined
}

/** 卡 1 / 卡 2 的 props（全部可选 —— 缺数据的块整段不渲染）。 */
export interface SealCardProps {
  /** 当前占用百分比（占 contextWindow；缺则不画环）。 */
  readonly occupancyPercent?: number | undefined
  /** 环的四段（按占比给；缺则不画图例与环）。 */
  readonly segments?: readonly SealCardSegment[] | undefined
  /** 缓存命中率（0–100；缺则不渲染该格）。 */
  readonly cacheHitPercent?: number | undefined
  /** 子 Agent 列表（只有名字，状态行不渲染）。 */
  readonly subagents?: readonly { readonly id: string; readonly name: string }[] | undefined
  /** 卡 2（同容器加宽到 720）：左列原样 + 右列 512 增量。 */
  readonly expanded?: boolean | undefined
  /** 右列 · 会话读数。 */
  readonly readouts?: SealCardReadouts | undefined
  /** 右列 · 生成速度。 */
  readonly speed?: SealCardSpeed | undefined
  /** 切卡 1 / 卡 2（卡片右缘那颗 16×64 竖长条）。 */
  readonly onToggleExpanded?: (() => void) | undefined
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
/** 毫秒 → 「4m 12s」/「12s」/「840ms」。 */
function formatDuration(ms: number): string {
  if (ms < 1000) return `${String(Math.round(ms))}ms`
  // 10 秒以内保留一位小数（设计稿「首词元 1.2s」），再长就取整到秒。
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`
  const totalSeconds = Math.round(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return minutes > 0 ? `${String(minutes)}m ${String(seconds)}s` : `${String(seconds)}s`
}

/** 词元数 → 「86.4k」/「1.2M」/「512」。 */
function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`
  return String(count)
}

/**
 * 卡 1 / 卡 2（设计稿 `pg00400` 态 1 / 态 2）。
 *
 * 卡 2 = **同容器加宽到 720**：左列（208）原样保留 + 右列 512 增量（会话读数 /
 * 生成速度）。设计稿右列还有「后台任务」「并行工作区」两块 —— 本插件的数据面
 * 拿不到任务队列与 worktree，故**整块不渲染**（照降级表，不编）。
 *
 * @param props - 见 {@link SealCardProps}。
 * @returns 卡片元素树。
 */
export function SealCard({
  occupancyPercent, segments, cacheHitPercent, subagents,
  expanded = false, readouts, speed, onToggleExpanded,
}: SealCardProps): ReactElement {
  const hasRing = occupancyPercent !== undefined && segments !== undefined && segments.length > 0
  const hasSubs = subagents !== undefined && subagents.length > 0
  /** 子 Agent 列表展开态（同一张卡长高，不弹层不滚动）。 */
  const [subsOpen, setSubsOpen] = useState(false)
  const subTotal = subagents?.length ?? 0
  const visibleSubs = subagents === undefined
    ? []
    : subagents.slice(0, subsOpen ? SUBS_MAX_ROWS : SUBS_COLLAPSED_ROWS)
  const canToggleSubs = subTotal > SUBS_COLLAPSED_ROWS
  const readoutRows = readouts === undefined ? [] : [
    readouts.tokensIn === undefined ? undefined : { key: 'tokensIn', label: '词元输入', value: formatTokens(readouts.tokensIn) },
    readouts.tokensOut === undefined ? undefined : { key: 'tokensOut', label: '词元输出', value: formatTokens(readouts.tokensOut) },
    readouts.thinkMs === undefined ? undefined : { key: 'think', label: 'LLM 思考', value: formatDuration(readouts.thinkMs) },
    readouts.durationMs === undefined ? undefined : { key: 'duration', label: '时长', value: formatDuration(readouts.durationMs) },
    readouts.turns === undefined
      ? undefined
      : { key: 'turns', label: '轮次', value: readouts.steps === undefined ? `${String(readouts.turns)} 轮` : `${String(readouts.turns)} 轮 · ${String(readouts.steps)} 步` },
  ].filter((row): row is { key: string; label: string; value: string } => row !== undefined)
  const hasRight = expanded && (readoutRows.length > 0 || speed !== undefined)
  return (
    <div
      className={css.card}
      data-celer-seal-card="true"
      data-expanded={expanded ? 'true' : undefined}
    >
      <div className={css.left}>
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
              {visibleSubs.map(sub => (
                <div key={sub.id} className={css.subRow}>
                  <span className={css.subDot} aria-hidden />
                  <span className={css.subName}>{sub.name}</span>
                </div>
              ))}
              {canToggleSubs && (
                <button
                  type="button"
                  className={css.subsLink}
                  data-seal-subs-toggle="true"
                  aria-expanded={subsOpen}
                  onClick={() => { setSubsOpen(open => !open) }}
                >
                  {subsOpen
                    ? `收起 ${String(SUBS_COLLAPSED_ROWS)} 个 ‹`
                    : `查看全部 ${String(subTotal)} 个 ›`}
                </button>
              )}
            </div>
          </>
        )}
      </div>
      {hasRight && (
        <div className={css.right} data-seal-wide="true">
          {readoutRows.length > 0 && (
            <section className={css.rightBlock}>
              <span className={css.rightTitle}>会话读数</span>
              <div className={css.readoutGrid}>
                {readoutRows.map(row => (
                  <div key={row.key} className={css.readout} data-seal-readout={row.key}>
                    <span className={css.readoutKey}>{row.label}</span>
                    <span className={css.readoutValue}>{row.value}</span>
                  </div>
                ))}
              </div>
            </section>
          )}
          {speed !== undefined && (
            <section className={css.rightBlock}>
              <span className={css.rightTitle}>生成速度</span>
              <span className={css.speedRow}>
                <span className={css.speedValue} data-seal-speed="true">{String(Math.round(speed.avgTps))}</span>
                <span className={css.speedUnit}>词元 / s</span>
              </span>
              {speed.firstTokenMs !== undefined && (
                <span className={css.speedNote} data-seal-ttft="true">
                  {`首词元 ${formatDuration(speed.firstTokenMs)} · 平均`}
                </span>
              )}
            </section>
          )}
        </div>
      )}
      {onToggleExpanded !== undefined && (
        <button
          type="button"
          className={css.strip}
          data-seal-expand-strip="true"
          aria-label={expanded ? '收起' : '展开'}
          aria-expanded={expanded}
          title={expanded ? '收起' : '展开'}
          onClick={onToggleExpanded}
        >
          <span className={css.stripChevrons} aria-hidden>{expanded ? '‹‹' : '››'}</span>
        </button>
      )}
    </div>
  )
}
