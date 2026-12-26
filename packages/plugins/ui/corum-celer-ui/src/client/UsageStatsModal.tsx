/**
 * 用量统计弹窗（设计稿 `e9oWVn` · K · 每月用量统计 · 入口与弹窗，1360×1730）。
 *
 * ## 结构（月度态 920×638 / 日级明细态 920×766）
 *
 * modal-head 34（ic 34×34 + 标题/副标题 + month-switcher 133×30 + close 24×24）
 * → stats 872×168（两行 × 4 卡 211×79）
 * → body 872×304（左 grid-col 358：weekdays + 月历热力图 5 档 + legend；右 detail-col 490：
 *   分类明细 + 高峰日 Top 3）→ modal-foot 30（口径说明两行 + 导出 CSV / 关闭）。
 *
 * 日级明细态：body 432（左热力图不变 + 当日时段分布 358×118；右 当日总计 106 /
 * 当日分类 144 / 会话明细 153），副标题带日期，foot n1 换文案，按钮换「返回整月」。
 *
 * ## 数据口径（硬约束，不编造）
 *
 * - 数据源：`session/list` RPC 行的 `projections.values`（`tokenUsage` / `sessionStats` /
 *   `sessionListMetadata`）。
 * - 次数 = `sessionStats.steps` 合计（1 次 = 一次模型请求，含工具调用轮次）；
 *   输入 = `uncachedInputTokens`；输出 = `outputTokens`；
 *   费用 = 输入 × $0.40/M + 输出 × $1.60/M（设计稿固定刊例价）。
 * - 按日归集用 `sessionListMetadata.lastPromptAt`（每会话只有一个时间点 = 最后一次）。
 * - 分类：`origin === 'subagent'` → Agent 任务，其余 AI 对话；「终端与构建」本机无数据源
 *   ⇒ 该行不渲染（不显示 0 充数）。
 * - 算不出的（较上月、单日峰值、占比、平均单次）**不渲染那一行副文**或显示 `—`。
 *
 * @module @corum/corum-celer-ui/client/UsageStatsModal
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { ChartColumn, ChevronLeft, ChevronRight, X } from 'lucide-react'
import css from './UsageStatsModal.module.css'

/* ── 数据面（纯函数）────────────────────────────────────────────── */

/** 输入 Token 刊例价（美元 / 百万 token；设计稿 foot n2 固定口径）。 */
export const INPUT_PRICE_PER_M = 0.40
/** 输出 Token 刊例价（美元 / 百万 token；设计稿 foot n2 固定口径）。 */
export const OUTPUT_PRICE_PER_M = 1.60

/** `session/list` 行解析后的用量行。 */
export interface UsageSessionRow {
  readonly id: string
  readonly title: string
  readonly subagent: boolean
  readonly lastPromptAt: number | null
  readonly steps: number
  readonly inputTokens: number
  readonly outputTokens: number
}

/** 按日聚合桶。 */
export interface UsageDayBucket {
  readonly day: number
  readonly steps: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly aiSteps: number
  readonly agentSteps: number
  readonly hours: readonly number[]
  readonly sessions: readonly UsageSessionRow[]
}

/** 按月聚合结果。 */
export interface UsageMonthBucket {
  readonly year: number
  readonly month: number
  readonly daysInMonth: number
  readonly steps: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly aiSteps: number
  readonly agentSteps: number
  readonly activeDays: number
  readonly byDay: ReadonlyMap<number, UsageDayBucket>
  readonly peak: { readonly day: number; readonly steps: number } | null
}

function numOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/**
 * 把 `session/list` 的返回值解析成用量行。
 *
 * 形状不对（不是对象 / 没有 items 数组）返回空数组 —— 调用方按不可用降级（显示 `—`）。
 * @param value - `connection.rpc.call('/api', 'session/list', …)` 的 value。
 * @returns 用量行。
 */
export function parseUsageRows(value: unknown): UsageSessionRow[] {
  if (value === null || typeof value !== 'object') return []
  const items = (value as { items?: unknown }).items
  if (!Array.isArray(items)) return []
  const rows: UsageSessionRow[] = []
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    const raw = item as {
      sessionId?: unknown
      title?: unknown
      origin?: unknown
      projections?: { values?: Record<string, unknown> }
    }
    const values = raw.projections?.values ?? {}
    const usage = values.tokenUsage as { uncachedInputTokens?: unknown; outputTokens?: unknown } | undefined
    const stats = values.sessionStats as { steps?: unknown } | undefined
    const meta = values.sessionListMetadata as { lastPromptAt?: unknown } | undefined
    const rawTitle = values.title
    const id = typeof raw.sessionId === 'string' ? raw.sessionId : ''
    const title = typeof rawTitle === 'string' && rawTitle !== ''
      ? rawTitle
      : typeof raw.title === 'string' && raw.title !== ''
        ? raw.title
        : id !== '' ? id : '未命名会话'
    const lastPromptAt = typeof meta?.lastPromptAt === 'number' && Number.isFinite(meta.lastPromptAt)
      ? meta.lastPromptAt
      : null
    rows.push({
      id,
      title,
      subagent: raw.origin === 'subagent',
      lastPromptAt,
      steps: numOf(stats?.steps),
      inputTokens: numOf(usage?.uncachedInputTokens),
      outputTokens: numOf(usage?.outputTokens),
    })
  }
  return rows
}

/**
 * 费用（美元）：输入 × $0.40/M + 输出 × $1.60/M。
 * @param inputTokens - 输入 token 数。
 * @param outputTokens - 输出 token 数。
 * @returns 美元金额。
 */
export function costOf(inputTokens: number, outputTokens: number): number {
  return (inputTokens * INPUT_PRICE_PER_M + outputTokens * OUTPUT_PRICE_PER_M) / 1e6
}

/** 某年某月的自然日数。 */
export function daysInMonthOf(year: number, month: number): number {
  return new Date(year, month + 1, 0).getDate()
}

/**
 * 热力图 5 档固定阈值（0 / 1–29 / 30–54 / 55–74 / 75+ 次）。
 * @param count - 当天次数。
 * @returns 档位 0..4（对应 `--celer-usage-heat-1..5`）。
 */
export function heatLevel(count: number): number {
  if (count <= 0) return 0
  if (count <= 29) return 1
  if (count <= 54) return 2
  if (count <= 74) return 3
  return 4
}

interface MutableDay {
  day: number
  steps: number
  inputTokens: number
  outputTokens: number
  aiSteps: number
  agentSteps: number
  hours: number[]
  sessions: UsageSessionRow[]
}

/**
 * 按月聚合 `lastPromptAt` 落在该月（本地时区）的会话用量。
 * @param rows - 解析后的会话用量行。
 * @param year - 年份。
 * @param month - 月份（0 基）。
 * @returns 聚合结果。
 */
export function aggregateMonth(
  rows: readonly UsageSessionRow[], year: number, month: number,
): UsageMonthBucket {
  const buckets = new Map<number, MutableDay>()
  let steps = 0
  let inputTokens = 0
  let outputTokens = 0
  let aiSteps = 0
  let agentSteps = 0
  for (const row of rows) {
    if (row.lastPromptAt === null) continue
    if (row.steps <= 0 && row.inputTokens <= 0 && row.outputTokens <= 0) continue
    const at = new Date(row.lastPromptAt)
    if (Number.isNaN(at.getTime())) continue
    if (at.getFullYear() !== year || at.getMonth() !== month) continue
    const day = at.getDate()
    let bucket = buckets.get(day)
    if (bucket === undefined) {
      bucket = {
        day, steps: 0, inputTokens: 0, outputTokens: 0, aiSteps: 0, agentSteps: 0,
        hours: Array.from({ length: 24 }, () => 0),
        sessions: [],
      }
      buckets.set(day, bucket)
    }
    bucket.steps += row.steps
    bucket.inputTokens += row.inputTokens
    bucket.outputTokens += row.outputTokens
    const hour = at.getHours()
    bucket.hours[hour] = (bucket.hours[hour] ?? 0) + row.steps
    if (row.subagent) bucket.agentSteps += row.steps
    else bucket.aiSteps += row.steps
    bucket.sessions.push(row)
    steps += row.steps
    inputTokens += row.inputTokens
    outputTokens += row.outputTokens
    if (row.subagent) agentSteps += row.steps
    else aiSteps += row.steps
  }
  let peak: { day: number; steps: number } | null = null
  for (const bucket of buckets.values()) {
    if (bucket.steps <= 0) continue
    if (peak === null || bucket.steps > peak.steps) peak = { day: bucket.day, steps: bucket.steps }
  }
  return {
    year,
    month,
    daysInMonth: daysInMonthOf(year, month),
    steps,
    inputTokens,
    outputTokens,
    aiSteps,
    agentSteps,
    activeDays: buckets.size,
    byDay: buckets,
    peak,
  }
}

/* ── 格式化 ─────────────────────────────────────────────────────── */

const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

/** 星期中文名（`周二`）。 */
export function weekdayName(date: Date): string {
  return WEEKDAY_NAMES[date.getDay()] ?? ''
}

/** 整数计数（千分位：`1,284`）。 */
export function formatInt(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

/** 词元数（大数用 B / M / K，一位小数；小数千分位）。 */
export function formatTokens(n: number): string {
  const abs = Math.abs(n)
  if (abs >= 1e9) return `${(n / 1e9).toFixed(1)}B`
  if (abs >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return formatInt(n)
}

/** 金额（两位小数：`$54.16`）。 */
export function formatCost(n: number): string {
  return `$${n.toFixed(2)}`
}

/** 单次费用（< $0.10 三位小数：`$0.042`；否则两位）。 */
export function formatCostPerCall(n: number): string {
  return n < 0.1 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`
}

/** 占比百分比（一位小数）。 */
function formatPercent(part: number, total: number): string {
  return `${((part / total) * 100).toFixed(1)}%`
}

/** 带符号的百分比变化（`+18%` / `-5%`）。 */
function signedPercent(cur: number, prev: number): string {
  const pct = Math.round(((cur - prev) / prev) * 100)
  return `${pct >= 0 ? '+' : ''}${pct}%`
}

/** 日均值展示（整数不带小数，否则一位小数：`41.4`）。 */
function formatAverage(n: number): string {
  if (!Number.isFinite(n)) return '—'
  if (Number.isInteger(n)) return formatInt(n)
  return n.toFixed(1)
}

/** 上一个月（跨年）。 */
function prevMonthOf(year: number, month: number): { year: number; month: number } {
  return month === 0 ? { year: year - 1, month: 11 } : { year, month: month - 1 }
}

/** ISO 周数（设计稿「周二 · 第 52 周」）。 */
function isoWeekNumber(d: Date): number {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()))
  t.setUTCDate(t.getUTCDate() + 3 - ((t.getUTCDay() + 6) % 7))
  const firstThursday = new Date(Date.UTC(t.getUTCFullYear(), 0, 4))
  firstThursday.setUTCDate(firstThursday.getUTCDate() + 3 - ((firstThursday.getUTCDay() + 6) % 7))
  return 1 + Math.round((t.getTime() - firstThursday.getTime()) / (7 * 86400000))
}

/* ── 组件 ───────────────────────────────────────────────────────── */

/** 一个统计卡的数据。 */
interface StatCard {
  readonly label: string
  readonly value: string
  readonly unit?: string | undefined
  readonly sub?: string | undefined
}

/** UsageStatsModal 的注入面。 */
export interface UsageStatsModalProps {
  /** 关闭弹窗（Esc / 关闭按钮 / 点遮罩）。 */
  readonly onClose: () => void
  /**
   * 读 `session/list` 的 RPC 返回值（形状不对/失败返回 undefined）。
   * 由 `client/index.tsx` 构造（侧栏不碰 cordis ctx）。
   */
  readonly loadRows?: (() => Promise<unknown>) | undefined
  /** 点击会话明细行 → 打开该会话（`onSelectSession`）。 */
  readonly onOpenSession?: ((id: string) => void) | undefined
}

/** 分类明细行。 */
interface CategoryRow {
  readonly kind: 'ai' | 'agent'
  readonly name: string
  readonly steps: number
}

/**
 * 把「每条会话只有 lastPromptAt 一个点」的口径说明与当前月/日数据渲染成弹窗。
 * @param props - 见 {@link UsageStatsModalProps}。
 * @returns 弹窗元素（经 portal 挂到 document.body）。
 */
export function UsageStatsModal({ onClose, loadRows, onOpenSession }: UsageStatsModalProps): ReactElement | null {
  const now = useMemo(() => new Date(), [])
  const [view, setView] = useState<{ year: number; month: number }>(
    () => ({ year: now.getFullYear(), month: now.getMonth() }),
  )
  const [selectedDay, setSelectedDay] = useState<number | null>(null)
  // 键盘光标（方向键选中 = 加 2px 描边；Enter 才进当天明细）—— 设计稿
  // 「点击任意方块（或方向键选中后 Enter）查看当天明细；再点同一块或 Esc 回到整月」。
  const [cursorDay, setCursorDay] = useState<number | null>(null)
  const [selectedCategory, setSelectedCategory] = useState<number | null>(null)
  const [rows, setRows] = useState<readonly UsageSessionRow[]>([])
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'unavailable'>('loading')
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const cellRefs = useRef(new Map<number, HTMLButtonElement>())

  // 打开时取一次 session/list；失败/未装配按不可用降级（显示 —，不编造）。
  useEffect(() => {
    let cancelled = false
    if (loadRows === undefined) {
      setLoadState('unavailable')
      return undefined
    }
    setLoadState('loading')
    void (async () => {
      try {
        const value = await loadRows()
        if (cancelled) return
        if (value === undefined) {
          setLoadState('unavailable')
          setRows([])
          return
        }
        setRows(parseUsageRows(value))
        setLoadState('ready')
      } catch {
        if (!cancelled) {
          setLoadState('unavailable')
          setRows([])
        }
      }
    })()
    return () => { cancelled = true }
  }, [loadRows])

  // 打开弹窗时把焦点落到对话框（Esc / 方向键可立即生效）。
  useEffect(() => {
    dialogRef.current?.focus()
  }, [])

  const month = useMemo(() => aggregateMonth(rows, view.year, view.month), [rows, view])
  const prevSteps = useMemo(() => {
    const prev = prevMonthOf(view.year, view.month)
    return aggregateMonth(rows, prev.year, prev.month).steps
  }, [rows, view])

  const available = loadState === 'ready'
  const day = selectedDay
  const dayBucket = day === null ? null : (month.byDay.get(day) ?? null)

  const shiftMonth = (delta: number): void => {
    setSelectedDay(null)
    setCursorDay(null)
    setSelectedCategory(null)
    setView((prev) => {
      const total = prev.year * 12 + prev.month + delta
      return { year: Math.floor(total / 12), month: ((total % 12) + 12) % 12 }
    })
  }

  const categoryRows: readonly CategoryRow[] = [
    { kind: 'ai', name: 'AI 对话', steps: available ? month.aiSteps : 0 },
    { kind: 'agent', name: 'Agent 任务', steps: available ? month.agentSteps : 0 },
  ]

  const moveCategory = (delta: number): void => {
    setSelectedCategory((prev) => {
      const count = categoryRows.length
      if (count === 0) return null
      if (prev === null) return delta > 0 ? 0 : count - 1
      return (prev + delta + count) % count
    })
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      if (selectedDay !== null) setSelectedDay(null)
      else onClose()
      return
    }
    // 焦点在月历格上时方向键归格内处理（移光标 + 加描边），其余地方按设计稿 caption：
    // ← → 切月份、↑ ↓ 选分类；Esc 关闭（日级明细里退回整月）。
    const inCalendar = e.target instanceof Element && e.target.closest('[data-day]') !== null
    if (inCalendar) return
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      moveCategory(e.key === 'ArrowUp' ? -1 : 1)
      return
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault()
      shiftMonth(e.key === 'ArrowLeft' ? -1 : 1)
    }
  }

  /* ── 统计卡（8 张，两行）── */

  const totalTokens = month.inputTokens + month.outputTokens
  const cost = costOf(month.inputTokens, month.outputTokens)
  const daysInMonth = month.daysInMonth
  const dash = '—'

  const inputSubParts: string[] = []
  if (available && totalTokens > 0) inputSubParts.push(`占比 ${formatPercent(month.inputTokens, totalTokens)}`)
  if (available && month.steps > 0) inputSubParts.push(`${formatTokens(month.inputTokens / month.steps)} / 次`)
  const outputSubParts: string[] = []
  if (available && totalTokens > 0) outputSubParts.push(`占比 ${formatPercent(month.outputTokens, totalTokens)}`)
  if (available && month.steps > 0) outputSubParts.push(`${formatTokens(month.outputTokens / month.steps)} / 次`)

  const peak = month.peak
  const idleDays = daysInMonth - month.activeDays
  const perCallTokens = month.steps > 0 ? totalTokens / month.steps : null

  const row1: readonly StatCard[] = [
    {
      label: '本月总用量',
      value: available ? formatInt(month.steps) : dash,
      unit: available ? '次' : undefined,
      // 「较上月」只在两个月都有数据时才有意义：本月 0 或上月无数据都不渲染
      // （否则会显示语义误导的 -100%）。
      sub: available && month.steps > 0 && prevSteps > 0
        ? `较上月 ${signedPercent(month.steps, prevSteps)}`
        : undefined,
    },
    {
      label: '输入 Token',
      value: available ? formatTokens(month.inputTokens) : dash,
      sub: available && inputSubParts.length > 0 ? inputSubParts.join(' · ') : undefined,
    },
    {
      label: '输出 Token',
      value: available ? formatTokens(month.outputTokens) : dash,
      sub: available && outputSubParts.length > 0 ? outputSubParts.join(' · ') : undefined,
    },
    {
      label: '本月费用',
      value: available ? formatCost(cost) : dash,
      sub: available && totalTokens > 0
        ? `输入 ${formatCost(costOf(month.inputTokens, 0))} · 输出 ${formatCost(costOf(0, month.outputTokens))}`
        : undefined,
    },
  ]
  const row2: readonly StatCard[] = [
    {
      label: '日均用量',
      value: available ? formatAverage(month.steps / daysInMonth) : dash,
      unit: available ? '次' : undefined,
      sub: `按 ${daysInMonth} 个自然日计`,
    },
    {
      label: '活跃天数',
      value: available ? formatInt(month.activeDays) : dash,
      unit: available ? `/ ${daysInMonth} 天` : undefined,
      sub: available && idleDays > 0 ? `${idleDays} 天无用量` : undefined,
    },
    {
      label: '单日峰值',
      value: available && peak !== null ? formatInt(peak.steps) : dash,
      unit: available && peak !== null ? '次' : undefined,
      sub: available && peak !== null
        ? `${view.month + 1}/${peak.day} · ${weekdayName(new Date(view.year, view.month, peak.day))}`
        : undefined,
    },
    {
      label: '平均单次',
      value: available && perCallTokens !== null ? formatTokens(perCallTokens) : dash,
      unit: available && perCallTokens !== null ? 'tokens' : undefined,
      sub: available && month.steps > 0
        ? `${formatCostPerCall(cost / month.steps)} / 次 · 输入 ${formatTokens(month.inputTokens / month.steps)} + 输出 ${formatTokens(month.outputTokens / month.steps)}`
        : undefined,
    },
  ]

  /* ── 月历（周一为首列）── */

  const firstWeekday = (new Date(view.year, view.month, 1).getDay() + 6) % 7
  const cells: (number | null)[] = []
  for (let i = 0; i < firstWeekday; i += 1) cells.push(null)
  for (let d = 1; d <= daysInMonth; d += 1) cells.push(d)
  while (cells.length % 7 !== 0) cells.push(null)
  while (cells.length < 35) cells.push(null)
  const weekCount = cells.length / 7
  const weeks: (number | null)[][] = []
  for (let w = 0; w < weekCount; w += 1) weeks.push(cells.slice(w * 7, w * 7 + 7))

  /* ── 导出 CSV（当月日级明细）── */

  const exportCsv = (): void => {
    if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof Blob === 'undefined') return
    const header = ['日期', '调用次数', '输入Token', '输出Token', '费用(USD)']
    const lines = [header.join(',')]
    for (let d = 1; d <= daysInMonth; d += 1) {
      const bucket = month.byDay.get(d)
      const steps = bucket?.steps ?? 0
      const input = bucket?.inputTokens ?? 0
      const output = bucket?.outputTokens ?? 0
      lines.push([
        `${view.year}-${String(view.month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
        String(steps), String(input), String(output), costOf(input, output).toFixed(4),
      ].join(','))
    }
    const blob = new Blob([`\uFEFF${lines.join('\n')}`], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `usage-${view.year}-${String(view.month + 1).padStart(2, '0')}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  /* ── 子视图 ── */

  const renderStat = (card: StatCard): ReactElement => (
    <div className={css.statCard} key={card.label}>
      <span className={css.statK}>{card.label}</span>
      <span className={css.statVRow}>
        <span className={css.statV}>{card.value}</span>
        {card.unit !== undefined && <span className={css.statU}>{card.unit}</span>}
      </span>
      {card.sub !== undefined && <span className={css.statSub}>{card.sub}</span>}
    </div>
  )

  const renderCategoryCard = (
    cats: readonly CategoryRow[],
    total: number | null,
    title: string,
    selectable: boolean,
  ): ReactElement => (
    <div className={`${css.card} ${css.cardCats}`}>
      <div className={css.cardHead}>
        <span className={css.cardTitle}>{title}</span>
        <span className={css.spacer} />
        <span className={css.cardNote}>{`合计 ${total === null ? '—' : formatInt(total)} 次`}</span>
      </div>
      <div className={css.catList}>
        {cats.map((cat, index) => {
          const width = total !== null && total > 0 ? `${String((cat.steps / total) * 100)}%` : '0%'
          const selected = selectable && selectedCategory === index
          return (
            <div key={cat.kind} className={css.catRow} data-selected={selected ? 'true' : 'false'} data-cat={cat.kind}>
              <div className={css.catTop}>
                <span className={css.catName}>{cat.name}</span>
                <span className={css.spacer} />
                <span className={css.catVal}>{total === null ? '—' : `${formatInt(cat.steps)} 次`}</span>
              </div>
              <div className={css.catBar}>
                <div className={css.catFill} data-kind={cat.kind} style={{ width }} />
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )

  const renderCalendar = (): ReactElement => (
    <>
      <div className={css.weekdays}>
        {['一', '二', '三', '四', '五', '六', '日'].map(w => (
          <span key={w} className={css.weekday}>{w}</span>
        ))}
      </div>
      <div className={css.weeks}>
        {weeks.map((week, wi) => (
          <div key={wi} className={css.week}>
            {week.map((cell, ci) => {
              if (cell === null) {
                return <span key={`e${String(ci)}`} className={css.dayCell} data-empty="true" aria-hidden="true" />
              }
              const bucket = month.byDay.get(cell)
              const count = bucket?.steps ?? 0
              const selected = selectedDay === cell
              const focused = cursorDay === cell
              const openDay = (): void => { setSelectedDay(prev => (prev === cell ? null : cell)) }
              return (
                <button
                  key={`d${String(cell)}`}
                  type="button"
                  ref={(el) => {
                    if (el !== null) cellRefs.current.set(cell, el)
                    else cellRefs.current.delete(cell)
                  }}
                  className={css.dayCell}
                  data-day={cell}
                  data-level={heatLevel(count)}
                  data-selected={selected ? 'true' : 'false'}
                  data-focused={focused ? 'true' : 'false'}
                  title={`${view.month + 1}/${cell} · ${formatInt(count)} 次`}
                  onClick={openDay}
                  onFocus={() => { setCursorDay(cell) }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      e.stopPropagation()
                      openDay()
                      return
                    }
                    const delta = e.key === 'ArrowLeft' ? -1
                      : e.key === 'ArrowRight' ? 1
                        : e.key === 'ArrowUp' ? -7
                          : e.key === 'ArrowDown' ? 7 : 0
                    if (delta === 0) return
                    e.preventDefault()
                    e.stopPropagation()
                    let target = cell + delta
                    while (target >= 1 && target <= daysInMonth) {
                      const el = cellRefs.current.get(target)
                      if (el !== undefined) { el.focus(); return }
                      target += Math.sign(delta)
                    }
                  }}
                >
                  {cell}
                </button>
              )
            })}
          </div>
        ))}
      </div>
      <div className={css.legend}>
        <span className={css.legendText}>少</span>
        {[0, 1, 2, 3, 4].map(level => (
          <span key={level} className={css.legendSwatch} data-level={level} />
        ))}
        <span className={css.legendText}>多</span>
        <span className={css.spacer} />
        <span className={css.legendText}>空格 = 无用量 · 悬停看次数</span>
      </div>
    </>
  )

  const renderMonthBody = (): ReactElement => {
    const top3 = [...month.byDay.values()]
      .filter(b => b.steps > 0)
      .sort((a, b) => b.steps - a.steps)
      .slice(0, 3)
    return (
      <div className={`${css.body} ${css.bodyMonth}`}>
        <div className={css.gridCol}>
          {renderCalendar()}
        </div>
        <div className={css.detailCol}>
          {renderCategoryCard(categoryRows, available ? month.steps : null, '分类明细', true)}
          <div className={`${css.card} ${css.cardTop3}`}>
            <div className={css.cardHead}>
              <span className={css.cardTitle}>高峰日 Top 3</span>
              <span className={css.spacer} />
              <span className={css.cardNote}>点击跳到当天明细</span>
            </div>
            {top3.map((bucket) => {
              const date = new Date(view.year, view.month, bucket.day)
              return (
                <button
                  key={bucket.day}
                  type="button"
                  className={css.topRow}
                  data-top-day={bucket.day}
                  onClick={() => { setSelectedDay(bucket.day) }}
                >
                  <span className={css.topDate}>{`${view.month + 1}/${bucket.day}`}</span>
                  <span className={css.topWeek}>{weekdayName(date)}</span>
                  <span className={css.spacer} />
                  <span className={css.topCount}>{`${formatInt(bucket.steps)} 次`}</span>
                </button>
              )
            })}
          </div>
        </div>
      </div>
    )
  }

  const renderDayBody = (): ReactElement => {
    const dayNumber = selectedDay ?? 1
    const bucket = dayBucket
    const dayDate = new Date(view.year, view.month, dayNumber)
    const daySteps = bucket?.steps ?? 0
    const dayInput = bucket?.inputTokens ?? 0
    const dayOutput = bucket?.outputTokens ?? 0
    const dayCost = costOf(dayInput, dayOutput)
    const hours = bucket?.hours ?? Array.from({ length: 24 }, () => 0)
    const maxHour = hours.reduce((m, n) => Math.max(m, n), 0)
    let peakHour: number | null = null
    for (let h = 0; h < 24; h += 1) {
      if ((hours[h] ?? 0) > 0 && (peakHour === null || (hours[h] ?? 0) > (hours[peakHour] ?? 0))) peakHour = h
    }
    const dayCats: readonly CategoryRow[] = [
      { kind: 'ai', name: 'AI 对话', steps: bucket?.aiSteps ?? 0 },
      { kind: 'agent', name: 'Agent 任务', steps: bucket?.agentSteps ?? 0 },
    ]
    const avgPerDay = daysInMonth > 0 ? month.steps / daysInMonth : 0
    const dayCompare = avgPerDay > 0 ? signedPercent(daySteps, avgPerDay) : null
    const sessionRows = bucket === null
      ? []
      : [...bucket.sessions]
        .filter(row => row.steps > 0 || row.inputTokens > 0 || row.outputTokens > 0)
        .sort((a, b) => (b.steps - a.steps) || ((b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens)))
        .slice(0, 3)
    const hourHead = peakHour !== null
      ? `峰值 ${String(peakHour).padStart(2, '0')}:00 · ${formatInt(hours[peakHour] ?? 0)} 次 · 共 ${formatInt(daySteps)} 次`
      : `共 ${formatInt(daySteps)} 次`
    return (
      <div className={`${css.body} ${css.bodyDay}`}>
        <div className={css.gridCol}>
          {renderCalendar()}
          <div className={`${css.card} ${css.cardHours}`}>
            <div className={css.cardHead}>
              <span className={css.cardTitle}>当日时段分布</span>
              <span className={css.spacer} />
              <span className={css.cardNote}>{hourHead}</span>
            </div>
            <div className={css.hours}>
              {hours.map((count, hourIndex) => {
                const height = maxHour > 0 && count > 0 ? Math.max(2, Math.round((count / maxHour) * 48)) : 0
                return (
                  <span
                    key={hourIndex}
                    className={css.hourBar}
                    data-level={heatLevel(count)}
                    title={`${String(hourIndex).padStart(2, '0')}:00 · ${formatInt(count)} 次`}
                    style={{ height }}
                  />
                )
              })}
            </div>
            <div className={css.axis}>
              {['00', '06', '12', '18', '23'].map(tick => (
                <span key={tick}>{tick}</span>
              ))}
            </div>
          </div>
        </div>
        <div className={css.detailCol}>
          <div className={`${css.card} ${css.cardDaySummary}`}>
            <div className={css.cardHead}>
              <span className={css.dayDate}>{`${view.month + 1} 月 ${dayNumber} 日`}</span>
              <span className={css.dayWeek}>{`${weekdayName(dayDate)} · 第 ${isoWeekNumber(dayDate)} 周`}</span>
              <span className={css.spacer} />
              {dayCompare !== null && <span className={css.chip}>{`较日均 ${dayCompare}`}</span>}
            </div>
            <div className={css.dayStats}>
              <div className={css.dayStat}>
                <span className={css.dayStatK}>调用</span>
                <span className={css.dayStatV}>{formatInt(daySteps)}</span>
              </div>
              <div className={css.dayStat}>
                <span className={css.dayStatK}>输入 Token</span>
                <span className={css.dayStatV}>{formatTokens(dayInput)}</span>
              </div>
              <div className={css.dayStat}>
                <span className={css.dayStatK}>输出 Token</span>
                <span className={css.dayStatV}>{formatTokens(dayOutput)}</span>
              </div>
              <div className={css.dayStat}>
                <span className={css.dayStatK}>费用</span>
                <span className={css.dayStatV}>{formatCost(dayCost)}</span>
              </div>
            </div>
          </div>
          {renderCategoryCard(dayCats, available ? daySteps : null, '当日分类', false)}
          <div className={`${css.card} ${css.cardSessions}`}>
            <div className={css.cardHead}>
              <span className={css.cardTitle}>会话明细</span>
              <span className={css.spacer} />
              <span className={css.cardNote}>按用量排序 · 点击打开会话</span>
            </div>
            {sessionRows.length === 0 && <span className={css.sessionEmpty}>当日无会话用量</span>}
            <div className={css.sessionList}>
            {sessionRows.map((row) => {
              const sessionCost = costOf(row.inputTokens, row.outputTokens)
              const body = (
                <>
                  <span className={css.sessionCol}>
                    <span className={css.sessionTitle}>{row.title}</span>
                    <span className={css.sessionMeta}>
                      {`${row.subagent ? 'Agent 任务' : 'AI 对话'} · ${formatInt(row.steps)} 次`}
                    </span>
                  </span>
                  <span className={css.sessionTokCol}>
                    <span className={css.sessionTok}>{`${formatTokens(row.inputTokens)} / ${formatTokens(row.outputTokens)}`}</span>
                    <span className={css.sessionFee}>{`入 / 出 · ${formatCost(sessionCost)}`}</span>
                  </span>
                </>
              )
              return onOpenSession === undefined
                ? <div key={row.id} className={css.sessionRow}>{body}</div>
                : (
                  <button
                    key={row.id}
                    type="button"
                    className={css.sessionRow}
                    data-session-row={row.id}
                    onClick={() => { onOpenSession(row.id) }}
                  >
                    {body}
                  </button>
                )
            })}
            </div>
          </div>
        </div>
      </div>
    )
  }

  if (typeof document === 'undefined') return null

  const dayView = selectedDay !== null
  const subtitle = dayView
    ? `${view.year} 年 ${view.month + 1} 月 ${selectedDay} 日 · ${weekdayName(new Date(view.year, view.month, selectedDay))} · 日级明细`
    : `${view.year} 年 ${view.month + 1} 月 · 按天明细（本地保留 12 个月）`
  const note1 = dayView
    ? '点击任意方块（或方向键选中后 Enter）查看当天明细；再点同一块或 Esc 回到整月。当日数据为实时值。'
    : '数据每日 00:05 结算；当月为实时值。1 次 = 一次模型请求（含工具调用轮次）。'
  const note2 = '费用按模型刊例价估算（输入 $0.40 / M、输出 $1.60 / M），不含缓存折扣；未登录看本机用量，登录后多端合并。'

  return createPortal(
    <div
      className={css.backdrop}
      data-usage-modal="true"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div
        ref={dialogRef}
        className={css.modal}
        role="dialog"
        aria-modal="true"
        aria-label="用量统计"
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        {/* modal-head 34 */}
        <div className={css.head}>
          <span className={css.headIcon}>
            <ChartColumn size={16} strokeWidth={2} color="var(--celer-brand-accent)" />
          </span>
          <div className={css.headCol}>
            <span className={css.title}>用量统计</span>
            <span className={css.subtitle}>{subtitle}</span>
          </div>
          <span className={css.spacer} />
          <div className={css.monthSwitcher}>
            <button type="button" className={css.monthBtn} aria-label="上个月" onClick={() => { shiftMonth(-1) }}>
              <ChevronLeft size={13} strokeWidth={2} color="var(--celer-label-tertiary)" />
            </button>
            <span className={css.monthLabel}>{`${view.year} 年 ${view.month + 1} 月`}</span>
            <button type="button" className={css.monthBtn} aria-label="下个月" onClick={() => { shiftMonth(1) }}>
              <ChevronRight size={13} strokeWidth={2} color="var(--celer-label-tertiary)" />
            </button>
          </div>
          <button type="button" className={css.closeBtn} aria-label="关闭" onClick={onClose}>
            <X size={14} strokeWidth={2} color="var(--celer-label-tertiary)" />
          </button>
        </div>

        {/* stats 872×168 */}
        <div className={css.stats}>
          <div className={css.statsRow}>{row1.map(renderStat)}</div>
          <div className={css.statsRow}>{row2.map(renderStat)}</div>
        </div>

        {/* body */}
        {dayView ? renderDayBody() : renderMonthBody()}

        {/* modal-foot 30 */}
        <div className={css.foot}>
          <div className={css.footNote}>
            <span className={css.n1}>{note1}</span>
            <span className={css.n2}>{note2}</span>
          </div>
          {dayView
            ? (
              <button
                type="button"
                className={`${css.btn} ${css.btnSecondary}`}
                data-usage-action="back"
                onClick={() => { setSelectedDay(null) }}
              >
                返回整月
              </button>
            )
            : (
              <button
                type="button"
                className={`${css.btn} ${css.btnExport}`}
                data-usage-action="export"
                onClick={exportCsv}
              >
                导出 CSV
              </button>
            )}
          <button
            type="button"
            className={`${css.btn} ${css.btnPrimary}`}
            data-usage-action="close"
            onClick={onClose}
          >
            关闭
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
