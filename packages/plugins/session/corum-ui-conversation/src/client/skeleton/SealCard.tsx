/**
 * 角封展开态 · **卡 1 / 卡 2**（设计源 `AI 会话.pen` → `uqkB6`「spec · 空态稿（布局不变）」
 * `njR6p` 空态卡 1 458 / `ak63p` 空态卡 2 380 / `cYrng` 正常卡 1 / `ryDvX` 正常卡 2）。
 *
 * ## 布局不变（取代已被取代的 `R2fmpP` D1「整段不渲染」）
 *
 * - 所有段、骨架、1px 分隔线**永远渲染**；字段缺席只把字段值换成灰色「—」（`#676257`），
 *   占位圆点 `#3A3833`，环底轨 `#F2EFE52E`、空态弧 `#3A3833`；
 * - 空态不是错误态：不给红框、不给警示色、不给 tooltip（占位与卡内按钮均无 title）；
 * - 左列结构固定：`ctx → div → compress → metrics → div → subs`。
 *
 * ## 卡 1 ↔ 卡 2 展开等高不变量
 *
 * - 档 A（默认 3 行档）：卡 1 = 208×380、卡 2 = 输入框同宽（`calc(100% + 2px)`）×380，`.subs` 高 **152**；
 * - 档 B（点「查看全部」展开列表，或 0 条空态 5 行骨架档）：卡 1 = 208×458，
 *   卡 2 根同步 `height: 458px`（与卡 1 完全同高，绝不卡 1 高卡 2 矮），`.subs` 高 **230**；
 * - 卡 1 当前档位高度直接写在卡片根 `style.height`，展开卡 2 时保持不变（同一档位同一 height）。
 *
 * 环几何：外径 64、`innerRadius: 0.79` ⇒ 环厚 **6.72px**、中线半径 **R = 28.64**。
 * 四段弧平头、段间 1.5° 缝；无有效占用 / 无 segments 时按稿画 4 段 `#3A3833` 灰弧。
 *
 * @module @corum/corum-ui-conversation/client/skeleton/SealCard
 */
import { useState, type MouseEvent, type ReactElement } from 'react'
import { Archive, ChevronsLeft, ChevronsRight } from 'lucide-react'
import css from './SealCard.module.css'

/** 环的一段（名字 + 占比 + 颜色）。 */
export interface SealCardSegment {
  readonly key: string
  readonly label: string
  readonly percent: number
  readonly color: string
}

/**
 * 子 Agent 列表分档（上一轮用户拍板链接规则保留：默认 3 条，点「查看全部」最多展开到 6 条，
 * 展开后 >6 条余量显示纯文本，无「收起」）。
 */
export const SUBS_COLLAPSED_ROWS = 3
export const SUBS_MAX_ROWS = 6
/** 档 B 空态占位的占位行数（`njR6p` 5 行占位骨架）。 */
export const EMPTY_SUBS_TALL_ROWS = 5
/** 压缩读数固定分母：设计稿 `z407KA` 原文为「已压缩 2/5 轮」，分母恒为 5。 */
export const SEAL_COMPRESS_DENOM = 5

/** 卡 2 右列 · 会话读数（缺失字段渲染灰色「—」，不删格）。 */
export interface SealCardReadouts {
  readonly tokensIn?: number | undefined
  readonly tokensOut?: number | undefined
  /** durable 工具调用次数投影（无投影 ⇒ 「—」，不拿 steps 顶替）。 */
  readonly toolCalls?: number | undefined
  readonly thinkMs?: number | undefined
  readonly durationMs?: number | undefined
  readonly turns?: number | undefined
  readonly steps?: number | undefined
}

/** 卡 2 右列 · 生成速度（`avgTps` 与可选 `peakTps` / `firstTokenMs` / 采样序列）。 */
export interface SealCardSpeed {
  readonly avgTps: number
  readonly peakTps?: number | undefined
  readonly firstTokenMs?: number | undefined
  /** 近 60s 采样序列（有则画彩色柱；无则画设计稿 20 根灰色占位柱）。 */
  readonly samples?: readonly number[] | undefined
}

/** 子 Agent 三态（状态点：运行 `#5FD3A6`，完成/排队 `#6E6960`）。 */
export type SealCardSubStatus = 'running' | 'done' | 'queued'

/** 卡 1 子 Agent 行：`statusText` 仅在数据源拿到真实状态并拼出文案时传入。 */
export interface SealCardSubagent {
  readonly id: string
  readonly name: string
  readonly status?: SealCardSubStatus | undefined
  readonly statusText?: string | undefined
}

/** `sessions.list` 中子会话行里与角封卡 1 有关的最小字段子集（来自 `SessionSummary`）。 */
export interface SealChildSessionState {
  readonly title?: string | undefined
  readonly displayTitle?: string | undefined
  readonly running: boolean
  readonly updatedAt: number
}

/** `subagentCatalog` 条目里角封卡 1 用到的字段。 */
export interface SealSubagentCatalogEntry {
  readonly id: string
  readonly label?: string | undefined
  readonly createdAt: number
}

/**
 * 角封子 Agent 行映射（诚实原则：只拼真实拿得到的字段，绝不编造 Step x/y）。
 */
export function deriveSealSubagents(
  catalog: readonly SealSubagentCatalogEntry[] | undefined,
  states: readonly (SealChildSessionState | undefined)[],
  now: number = Date.now(),
): readonly SealCardSubagent[] | undefined {
  if (catalog === undefined || catalog.length === 0) return undefined
  return catalog.map((entry, index) => {
    const child = states[index]
    const title = child?.title ?? child?.displayTitle
    const name = entry.label ?? (title !== undefined && title !== '' ? title : entry.id.slice(0, 8))
    if (child === undefined) return { id: entry.id, name }
    if (child.running) {
      const elapsed = now - entry.createdAt
      const statusText = elapsed >= 0 ? `进行中 · 已用时 ${formatDuration(elapsed)}` : '进行中'
      return { id: entry.id, name, status: 'running', statusText }
    }
    const totalMs = child.updatedAt - entry.createdAt
    const statusText = totalMs >= 0 ? `已完成 · ${formatDuration(totalMs)}` : '已完成'
    return { id: entry.id, name, status: 'done', statusText }
  })
}

/** 卡 1 / 卡 2 的 props。 */
export interface SealCardProps {
  /** 当前占用百分比（缺 ⇒ 环画 `#3A3833` 灰弧、中心「—」）。 */
  readonly occupancyPercent?: number | undefined
  /** 环的四段（缺或空 ⇒ 灰环；单段百分比非有限数 ⇒ 该图例值「—」）。 */
  readonly segments?: readonly SealCardSegment[] | undefined
  /** 缓存命中率（0–100；缺 ⇒ 「—」）。 */
  readonly cacheHitPercent?: number | undefined
  /** 已压缩次数（非纯空态显示 `已压缩 N/5 轮`，纯空态显示「尚未压缩」；仅纯空态才置灰按钮）。 */
  readonly compressionsDone?: number | undefined
  /** @deprecated 分母固定为设计稿的 5（`SEAL_COMPRESS_DENOM`），此 prop 保留仅为兼容、不再参与文案。 */
  readonly compressionsTotal?: number | undefined
  /** 累计被压缩的历史条数（可选读数补充；缺省不影响标签）。 */
  readonly compressedItems?: number | undefined
  /** 手动压缩回调（执行 `/compact`；返回 true/false）。 */
  readonly onCompact?: (() => Promise<boolean>) | undefined
  /** `command` 通道缺席时点击「压缩」的通知回调。 */
  readonly onCompactUnavailable?: (() => void) | undefined
  /** 子 Agent 列表（0 条 / undefined ⇒ 渲染占位骨架与「暂无子 Agent」）。 */
  readonly subagents?: readonly SealCardSubagent[] | undefined
  /** 卡 2（同容器加宽到与输入框同宽：左列原样 + 右列弹性骨架）。 */
  readonly expanded?: boolean | undefined
  /** 右列 · 会话读数。 */
  readonly readouts?: SealCardReadouts | undefined
  /** 右列 · 生成速度。 */
  readonly speed?: SealCardSpeed | undefined
  /** 切卡 1 / 卡 2（卡片右缘 16×64 竖长条）。 */
  readonly onToggleExpanded?: (() => void) | undefined
}

/** 空态中性色常量（`uqkB6` 逐节点原色）。 */
export const SEAL_EMPTY_COLORS = {
  muted: '#676257',
  phDot: '#3A3833',
  track: '#F2EFE52E',
  divider: '#F2EFE524',
  barPlaceholder: '#2A2A33',
} as const

const DEFAULT_LEGEND = [
  { key: 'dialog', label: '对话', color: '#A9ACFF' },
  { key: 'tools', label: '工具', color: '#5FD3A6' },
  { key: 'system', label: '系统', color: '#F0B25C' },
  { key: 'free', label: '其他', color: '#6E6960' },
] as const

/** `ak63p` / `ryDvX` 近 60s 20 根柱高度（px，对应高 58、gap 2px 容器）。 */
export const SPEED_PLACEHOLDER_BARS = [
  10.2, 16.1, 13.2, 21.9, 19, 27.8, 24.9, 35.1, 30.7, 39.5,
  29.3, 36.6, 23.4, 17.6, 20.5, 32.2, 42.4, 45.4, 51.2, 57.1,
] as const

/**
 * 20 根柱逐根 opacity（0.40 → 1.0 左淡右浓渐显）：
 * - 正常态 `ryDvX`（chart `xnbRH`）：fill `#A9ACFF`（`$brand-accent`）；
 * - 空态 `ak63p`（chart `O5a01`）：fill `#2A2A33`，共用同一组递增 opacity。
 */
export const BAR_OPACITIES = [
  0.40, 0.43, 0.46, 0.49, 0.53, 0.56, 0.59, 0.62, 0.65, 0.68,
  0.72, 0.75, 0.78, 0.81, 0.84, 0.87, 0.91, 0.94, 0.97, 1,
] as const

/** 环描边中线半径与环厚（外径 64、innerRadius 0.79 ⇒ 内径 50.56、环厚 6.72）。 */
const R = 28.64
const RING_STROKE = 6.72
const GAP_DEG = 1.5
const START_OFFSET_DEG = 0.75
/** 空态四段灰弧的设计角度（`k7wpt` 等：185.7 / 63.3 / 41.7 / 63.3，累计起点按 +1.5° 缝顺推）。 */
const PH_ARC_ANGLES = [
  { start: 270.75, sweep: 185.7 },
  { start: 458, sweep: 63.3 },
  { start: 522.8, sweep: 41.7 },
  { start: 566, sweep: 63.3 },
] as const

function polarPoint(angleDeg: number): { x: string; y: string } {
  const rad = (angleDeg * Math.PI) / 180
  return { x: (32 + R * Math.cos(rad)).toFixed(3), y: (32 + R * Math.sin(rad)).toFixed(3) }
}

function arcD(startAngle: number, sweepDeg: number): string {
  const start = polarPoint(startAngle)
  const end = polarPoint(startAngle + sweepDeg)
  return `M ${start.x} ${start.y} A ${String(R)} ${String(R)} 0 ${sweepDeg > 180 ? 1 : 0} 1 ${end.x} ${end.y}`
}

function SegmentRing({ segments, hasRing }: {
  readonly segments: readonly SealCardSegment[]
  readonly hasRing: boolean
}): ReactElement {
  let cumulativePercent = 0
  return (
    <svg className={css.ring} viewBox="0 0 64 64" role="img" aria-label="上下文构成">
      <circle cx="32" cy="32" r={R} fill="none" stroke="#F2EFE52E" strokeWidth={RING_STROKE} />
      {hasRing
        ? segments.map((segment) => {
            const percent = Number.isFinite(segment.percent) ? Math.max(0, segment.percent) : 0
            const startAngle = 270 + (cumulativePercent * 3.6) + START_OFFSET_DEG
            cumulativePercent += percent
            const sweepDeg = (percent / 100) * 360 - GAP_DEG
            if (percent < 0.5 || sweepDeg <= 0) return null
            return (
              <path
                key={segment.key}
                d={arcD(startAngle, sweepDeg)}
                fill="none"
                stroke={segment.color}
                strokeWidth={RING_STROKE}
                strokeLinecap="butt"
                data-seal-segment={segment.key}
              />
            )
          })
        : PH_ARC_ANGLES.map((angle, index) => (
            <path
              key={DEFAULT_LEGEND[index]!.key}
              d={arcD(angle.start, angle.sweep)}
              fill="none"
              stroke="#3A3833"
              strokeWidth={RING_STROKE}
              strokeLinecap="butt"
              data-seal-segment-placeholder={DEFAULT_LEGEND[index]!.key}
            />
          ))}
    </svg>
  )
}

/** 毫秒 → 「4m 12s」/「12s」/「840ms」。 */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${String(Math.round(ms))}ms`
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

/** 压缩计数器读取的最小节点结构（兼容 `ChatNodeStore.values()` 与 `Map.values()`）。 */
export interface SealCompactionNodeLike {
  readonly kind: string
  readonly data: unknown
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

/**
 * 统计已真实落盘的会话压缩次数（与 `corum-ui-chat` 的 view node 口径一致）：
 * - 自动压缩：`node.kind === 'compaction'`（`buildViewNode` 仅在 checkpoint 落盘后才产出）；
 * - 手动 `/compact`：`commandDefinition` 对名为 compact 的命令产出 `kind === 'manual-compaction'`
 *   （`data = { command, compaction }`），其 `compaction` 非 null 才代表 checkpoint 真正落盘；
 *   同时兼容 `kind === 'command'` 携带 `{ command, compaction }` 的形态。
 * 两组来源互斥（`compaction.ts` 显式跳过带 `sourceCommandId` 的压缩），直接相加即为总次数，
 * 不会重复计数；「无可压缩历史」(`compaction === null`) / 失败 / 进行中的命令均不计入。
 */
export function countSealCompressions(nodes: Iterable<SealCompactionNodeLike>): number {
  let count = 0
  for (const node of nodes) {
    if (node.kind === 'compaction') {
      count += 1
      continue
    }
    if (node.kind !== 'manual-compaction' && node.kind !== 'command') continue
    const data = asRecord(node.data)
    if (data === undefined) continue
    const command = asRecord(data.command) ?? data
    const outcome = asRecord(command.outcome)
    if (command.name === 'compact' && outcome?.kind === 'success' && asRecord(data.compaction) !== undefined) {
      count += 1
    }
  }
  return count
}

const stopBubble = (e: MouseEvent): void => { e.stopPropagation() }

/**
 * 卡 1 / 卡 2（`uqkB6` 空态布局不变 + 档 A 380 / 档 B 458 卡 1↔卡 2 同高）。
 */
export function SealCard({
  occupancyPercent, segments, cacheHitPercent, compressionsDone,
  onCompact, onCompactUnavailable, subagents,
  expanded = false, readouts, speed, onToggleExpanded,
}: SealCardProps): ReactElement {
  const hasRing = occupancyPercent !== undefined
    && Number.isFinite(occupancyPercent)
    && segments !== undefined
    && segments.length > 0
  const ringSegments = segments ?? []
  /** 子 Agent 是否点过「查看全部」（只进不退，无「收起」）。 */
  const [subsOpen, setSubsOpen] = useState(false)
  const [compactPending, setCompactPending] = useState(false)

  const subTotal = subagents?.length ?? 0
  const hasSubs = subTotal > 0
  // 档 B：点「查看全部」展开（态 1b，458）或 0 条空态 5 行骨架档（njR6p，458）？
  // 用户拍板：档 A 默认 3 行子 Agent 档（380，含空态默认 3 行占位）；
  // 档 B = 点「查看全部」展开列表（态 1b）或处于空态 5 行骨架时 → 458。
  const tierB = hasSubs && subsOpen
  const cardHeight = tierB ? 458 : 380

  const visibleSubs = subagents === undefined
    ? []
    : subagents.slice(0, subsOpen ? SUBS_MAX_ROWS : SUBS_COLLAPSED_ROWS)
  const runningSubs = subagents === undefined ? 0 : subagents.filter(sub => sub.status === 'running').length
  const hasKnownStatus = subagents !== undefined && subagents.some(sub => sub.status !== undefined)

  // 纯空态（无 occupancyPercent 且无 segments 读数）才置灰；会话内即使 0 次压缩也是 accent 正常态。
  const isEmptyContext = occupancyPercent === undefined && (segments === undefined || segments.length === 0)
  const compressLabel = isEmptyContext
    ? '尚未压缩'
    : `已压缩 ${String(compressionsDone ?? 0)}/${String(SEAL_COMPRESS_DENOM)} 轮`

  const handleCompact = async (e: MouseEvent<HTMLButtonElement>): Promise<void> => {
    e.preventDefault()
    e.stopPropagation()
    if (compactPending) return
    if (onCompact === undefined) {
      onCompactUnavailable?.()
      return
    }
    setCompactPending(true)
    try {
      await onCompact()
    } catch {
      // 调用方负责 toast；这里吞掉异常避免未处理拒绝。
    } finally {
      setCompactPending(false)
    }
  }

  // 卡 2 右列：3 行 × 2 列固定槽位（缺席写「—」，绝不挤位或删格）。
  const readoutCells = [
    { key: 'tokensIn', label: '词元输入', value: readouts?.tokensIn === undefined ? undefined : formatTokens(readouts.tokensIn) },
    { key: 'tokensOut', label: '词元输出', value: readouts?.tokensOut === undefined ? undefined : formatTokens(readouts.tokensOut) },
    { key: 'toolCalls', label: '工具调用', value: readouts?.toolCalls === undefined ? undefined : `${String(readouts.toolCalls)} 次` },
    { key: 'think', label: 'LLM 思考', value: readouts?.thinkMs === undefined ? undefined : formatDuration(readouts.thinkMs) },
    {
      key: 'duration',
      label: '时长',
      value: readouts?.durationMs === undefined
        ? undefined
        : (readouts.durationMs < 60_000 ? `${String(Math.round(readouts.durationMs / 1000))}s` : `${String(Math.floor(readouts.durationMs / 60_000))}m ${String(Math.round((readouts.durationMs % 60_000) / 1000))}s`),
    },
    {
      key: 'turns',
      label: '轮次',
      value: readouts?.turns === undefined
        ? undefined
        : readouts.steps === undefined ? `${String(readouts.turns)} 轮` : `${String(readouts.turns)} 轮 · ${String(readouts.steps)} 步`,
    },
  ]
  const hasSpeedValue = speed !== undefined && Number.isFinite(speed.avgTps)
  const peakText = speed?.peakTps !== undefined ? String(Math.round(speed.peakTps)) : '—'
  const firstTokenText = speed?.firstTokenMs !== undefined ? formatDuration(speed.firstTokenMs) : '—'

  const legendItems = DEFAULT_LEGEND.map((def) => {
    const seg = ringSegments.find(s => s.key === def.key || s.label === def.label)
    const valid = hasRing && seg !== undefined && Number.isFinite(seg.percent)
    return {
      key: def.key,
      label: seg?.label ?? def.label,
      color: seg?.color ?? def.color,
      value: valid ? `${String(Math.round(seg.percent))}%` : undefined,
    }
  })

  return (
    <div
      className={css.card}
      style={{ height: `${String(cardHeight)}px` }}
      data-celer-seal-card="true"
      data-seal-card-root="true"
      data-expanded={expanded ? 'true' : undefined}
      data-height-tier={tierB ? 'b' : 'a'}
      data-card-height={String(cardHeight)}
    >
      {/* 左下角 R18.5 同心咬口：圆心 = 卡左下角。 */}
      <span className={css.biteClip} aria-hidden>
        <span className={css.bite} />
      </span>
      <div className={css.left} style={{ height: `${String(cardHeight)}px` }}>
        <div className={css.ctx}>
          <div className={css.ringWrap}>
            <SegmentRing segments={ringSegments} hasRing={hasRing} />
            <span className={css.ringCenter}>
              <span
                className={`${css.ringValue}${hasRing ? '' : ' ' + css.valueMuted}`}
                data-seal-occupancy="true"
              >
                {hasRing ? `${String(Math.round(occupancyPercent))}%` : '—'}
              </span>
              <span className={`${css.ringKey}${hasRing ? '' : ' ' + css.valueMuted}`}>占用</span>
            </span>
          </div>
          <ul className={css.legend}>
            {legendItems.map(item => (
              <li key={item.key} className={css.legendRow}>
                <span className={css.legendName}>
                  <span className={css.dot} style={{ background: item.color }} aria-hidden />
                  <span>{item.label}</span>
                </span>
                <span className={`${css.legendValue}${item.value === undefined ? ' ' + css.valueMuted : ''}`}>{item.value ?? '—'}</span>
              </li>
            ))}
          </ul>
        </div>

        <span className={css.divider} aria-hidden />

        <div className={css.compress} data-seal-compress="true">
          <span className={css.compressLeft}>
            <Archive size={11} strokeWidth={1.8} color={isEmptyContext ? '#676257' : '#969188'} aria-hidden />
            <span className={`${css.compressText}${isEmptyContext ? ' ' + css.valueMuted : ''}`} data-seal-compress-text="true">{compressLabel}</span>
          </span>
          <button
            type="button"
            className={`${css.compressBtn}${!isEmptyContext && !compactPending ? ' ' + css.compressBtnActive : ''}`}
            data-seal-compress-btn="true"
            data-seal-compact-btn="true"
            data-pending={compactPending ? 'true' : undefined}
            aria-busy={compactPending}
            onMouseDown={(e) => { e.stopPropagation(); e.preventDefault() }}
            onPointerDown={stopBubble}
            onClick={(e) => { void handleCompact(e) }}
          >
            压缩
          </button>
        </div>

        <div className={css.metrics}>
          <div className={css.metric}>
            <span className={css.metricKey}>缓存命中</span>
            <span
              className={`${css.metricValue}${cacheHitPercent === undefined ? ' ' + css.valueMuted : ''}`}
              data-seal-cache-hit="true"
            >
              {cacheHitPercent === undefined ? '—' : `${String(Math.round(cacheHitPercent))}%`}
            </span>
          </div>
          <div className={css.metric}>
            <span className={css.metricKey}>费用预估</span>
            <span className={`${css.metricValue} ${css.valueMuted}`} data-seal-cost="true">—</span>
          </div>
        </div>

        <span className={css.divider} aria-hidden />

        <div className={`${css.subs}${tierB ? ' ' + css.subsTall : ''}`} data-seal-subs="true">
          <div className={css.subsHead}>
            <span className={`${css.subsTitle}${hasSubs ? '' : ' ' + css.valueMuted}`}>子 AGENT</span>
            <span className={`${css.subsTotal}${hasSubs ? '' : ' ' + css.valueMuted}`} data-seal-subs-summary="true">
              {hasSubs && !hasKnownStatus ? `共 ${String(subTotal)}` : `${String(runningSubs)} 运行 · 共 ${String(subTotal)}`}
            </span>
          </div>

          {hasSubs ? (
            <>
              {visibleSubs.map((sub) => {
                const dotColor = sub.status === 'running' ? '#5FD3A6' : '#6E6960'
                return (
                  <div key={sub.id} className={css.subRow} data-seal-sub-row="true">
                    <span className={css.subDotWrap} aria-hidden>
                      <span className={css.subDot} style={{ background: dotColor }} />
                    </span>
                    <span className={css.subBody}>
                      <span className={css.subName}>{sub.name}</span>
                      {sub.statusText !== undefined && sub.statusText !== '' && (
                        <span className={css.subStatus} data-seal-sub-status="true">{sub.statusText}</span>
                      )}
                    </span>
                  </div>
                )
              })}
              {subTotal > SUBS_COLLAPSED_ROWS && !subsOpen && (
                <button
                  type="button"
                  className={css.subsLink}
                  data-seal-subs-toggle="true"
                  aria-expanded={false}
                  onMouseDown={stopBubble}
                  onClick={(e) => { e.stopPropagation(); setSubsOpen(true) }}
                >
                  {`查看全部 ${String(subTotal)} 个 ›`}
                </button>
              )}
              {subsOpen && subTotal > SUBS_MAX_ROWS && (
                <span className={css.subsPlain} data-seal-subs-rest="true">
                  {`其余 ${String(subTotal - SUBS_MAX_ROWS)} 个在卡 2「后台任务」›`}
                </span>
              )}
            </>
          ) : (
            <div className={`${css.subsEmpty}${tierB ? ' ' + css.subsEmptyTall : ''}`} data-seal-subs-empty="true">
              {Array.from({ length: tierB ? EMPTY_SUBS_TALL_ROWS : SUBS_COLLAPSED_ROWS }).map((_, i) => (
                <div key={i} className={css.subPhRow} data-seal-subs-placeholder={i + 1}>
                  <span className={css.subPhDot} aria-hidden />
                  <span className={css.subPhText}>—</span>
                </div>
              ))}
              <span className={css.subsEmptyHint} data-seal-subs-hint="true">暂无子 Agent</span>
            </div>
          )}
        </div>
      </div>

      {expanded && (
        <>
          <span className={css.vDivider} aria-hidden />
          <div className={css.right} data-seal-wide="true">
            <div className={css.rowTop}>
              <section className={css.readoutBlock} data-seal-readout-block="true">
                <span className={css.rightTitle}>会话读数</span>
                <div className={css.readoutGrid}>
                  {readoutCells.map(cell => (
                    <div key={cell.key} className={css.readout} data-seal-readout={cell.key}>
                      <span className={css.readoutKey}>{cell.label}</span>
                      <span className={`${css.readoutValue}${cell.value === undefined ? ' ' + css.valueMuted : ''}`}>{cell.value ?? '—'}</span>
                    </div>
                  ))}
                </div>
              </section>

              <section className={css.speedBlock} data-seal-speed-block="true">
                <span className={css.rightTitle}>生成速度</span>
                <span className={css.speedRow}>
                  <span className={`${css.speedValue}${hasSpeedValue ? '' : ' ' + css.valueMuted}`} data-seal-speed="true">
                    {hasSpeedValue ? String(Math.round(speed.avgTps)) : '—'}
                  </span>
                  <span className={css.speedUnit}>词元 / s</span>
                </span>
                <span className={css.speedNote} data-seal-ttft="true">
                  {`峰值 ${peakText} · 首词元 ${firstTokenText} · 近 60s`}
                </span>
                <div className={css.chart} data-seal-chart="true">
                  {speed !== undefined
                    ? SPEED_PLACEHOLDER_BARS.map((h, i) => (
                        <span
                          key={i}
                          className={css.barsNormal}
                          data-seal-bar="live"
                          style={{ height: `${String(h)}px`, opacity: BAR_OPACITIES[i] }}
                        />
                      ))
                    : SPEED_PLACEHOLDER_BARS.map((h, i) => (
                        <span
                          key={i}
                          className={css.barsEmpty}
                          data-seal-bar="placeholder"
                          style={{ height: `${String(h)}px`, opacity: BAR_OPACITIES[i] }}
                        />
                      ))}
                </div>
                <div className={css.chartAxis}>
                  <span>−60s</span>
                  <span>现在</span>
                </div>
              </section>
            </div>

            <span className={css.rightDivider} aria-hidden />

            <div className={css.rowBottom}>
              <div className={css.bottomBlock} data-seal-bg-tasks="true">
                <div className={css.bottomHead}>
                  <span className={`${css.rightTitle} ${css.valueMuted}`}>后台任务</span>
                  <span className={`${css.rightSummary} ${css.valueMuted}`}>0 运行 · 共 0</span>
                </div>
                {Array.from({ length: 5 }).map((_, i) => (
                  <div key={i} className={css.phTask} data-seal-task-placeholder={i + 1}>
                    <span className={css.phDot5} aria-hidden />
                    <span className={css.phName}>—</span>
                    <span className={css.phSpacer} aria-hidden />
                    <span className={css.phStatus}>—</span>
                  </div>
                ))}
                <span className={css.bottomHint}>暂无后台任务</span>
              </div>

              <span className={css.bottomDivider} aria-hidden />

              <div className={css.bottomBlock} data-seal-workspaces="true">
                <div className={css.bottomHead}>
                  <span className={`${css.rightTitle} ${css.valueMuted}`}>并行工作区</span>
                  <span className={`${css.rightSummary} ${css.valueMuted}`}>0 个 · 0 已合入</span>
                </div>
                {Array.from({ length: 3 }).map((_, i) => (
                  <div key={i} className={css.phWs} data-seal-ws-placeholder={i + 1}>
                    <span className={css.phWsNameRow}>
                      <span className={css.phDot5} aria-hidden />
                      <span className={css.phName}>—</span>
                    </span>
                    <span className={css.phStatus}>—</span>
                  </div>
                ))}
                <span className={css.wsHint} data-seal-ws-hint="true">暂无并行工作区</span>
              </div>
            </div>
          </div>
        </>
      )}

      {onToggleExpanded !== undefined && (
        <button
          type="button"
          className={css.strip}
          data-seal-expand-strip="true"
          aria-label={expanded ? '收起' : '展开'}
          aria-expanded={expanded}
          onClick={(e) => { e.stopPropagation(); onToggleExpanded() }}
        >
          <span className={css.stripChevrons} aria-hidden>
            {expanded ? <ChevronsLeft size={12} strokeWidth={2} /> : <ChevronsRight size={12} strokeWidth={2} />}
          </span>
        </button>
      )}
    </div>
  )
}
