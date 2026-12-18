/**
 * LightTable —— 取片台（接触印相 + 放大镜 + 取材盘）。
 *
 * ## 布局（2026-12-16 按 design.pen「记忆归档 v2 · 取片台（接触印相 + 放大镜）」q2El6）
 *
 * 取片台是一个**全屏取舍模式**（覆盖会话区 + 右列，左侧栏与标题栏保持可见）：
 *
 * ```
 * ┌─ session-topbar 44 ─────────────────────────────┬─ 放大镜 434 ─┐
 * │ 会话标题 · 取舍模式 · Esc 回到会话 · 收起        │ 44 header    │
 * ├─ content（居中 900 列）─────────────────────────┤ ┤ 事实/重要度 │
 * │ anchor（记忆归档 · 候选 N 条 · 已定 x/y · dots） │ │ 留存/改写   │
 * │ contact-sheet（2 列，卡片固定 424×264，内部滚动）│ │ 写入预览    │
 * │ tray · 取材盘（四档 + action-bar）              │ │ 底部决定区  │
 * └─────────────────────────────────────────────────┴─────────────┘
 * ```
 *
 * - **固定卡片宽高**：印相卡片 = 424×264（2 列、gap 12、行高固定 264），候选条目
 *   再多也不会压缩/变形，只在接触印相区内滚动（用户 2026-12-16 报障：候选条目
 *   多了后布局就变了）。宽窗口下由 860 宽居中内容列保证 424 宽；窗口变窄时列宽
 *   等比收缩但高度恒为 264。
 * - **字段缺口如实降级**：本组件只渲染 `PrintItem` 里真实存在的字段；设计稿里
 *   依赖远端未提供数据的段落（会话摘录 / 原文引述 / 为什么 / 实体链 / 命中次数 /
 *   底片信息 / 相似记忆）整段不渲染。
 *
 * ## 交互骨架
 *
 * 三段主交互：接触印相（选印相/标记/空格三态）、放大镜（重要度/留存/改写）、
 * 取材盘（保留项按留存分档，只提交保留项）。键盘：方向键/J K、P 保留、? 待定、
 * X 舍弃、Space 循环、Enter 下一条未定、E 改写、⌘Z 撤销、⌘↵ 写入、Esc 退出。
 *
 * @module @corum/corum-memory/client/LightTable
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { MemoryCall } from './MemorySettingsPage.tsx'
import type {
  DistillCommitResult,
  DistillDiscardResult,
  DistillJob,
  DistillListPendingResult,
} from './distill-face.ts'
import {
  DECISION_LABEL,
  RETENTION_DEST,
  applyUndo,
  buildTray,
  countDecided,
  cycleDecision,
  effectiveRetention,
  filterUndecided,
  isRewritten,
  moveSelection,
  nextUndecidedIndex,
  retentionUpgradedTo,
  rewritePrint,
  sortPrints,
  toCommitItems,
  toPrints,
  trayCount,
  type Decision,
  type PrintItem,
  type Retention,
  type SortMode,
  type UndoStep,
} from './light-table-model.ts'

/* ── token（照 ui.tsx 的 T；此处复制以避免循环依赖）───────────────────── */

const T = {
  glass1: 'var(--corum-glass-1, rgba(255,255,255,0.08))',
  bgBase: 'var(--dsw-alias-bg-base)',
  glass2: 'var(--corum-glass-2, rgba(255,255,255,0.12))',
  glass3: 'var(--corum-glass-3, rgba(255,255,255,0.18))',
  border: 'var(--corum-glass-border, rgba(255,255,255,0.14))',
  labelPrimary: 'var(--dsw-alias-label-primary)',
  labelSecondary: 'var(--dsw-alias-label-secondary)',
  labelTertiary: 'var(--dsw-alias-label-tertiary)',
  labelDimmed: 'var(--dsw-alias-label-dimmed)',
  labelOnBrand: 'var(--corum-label-on-brand, #fff)',
  brand: 'var(--dsw-alias-brand-primary)',
  brandAccent: 'var(--corum-brand-accent, var(--dsw-alias-brand-primary))',
  brandBg: 'var(--corum-brand-bg, rgba(58,62,168,0.12))',
  success: 'var(--dsw-alias-state-success-primary)',
  successBg: 'var(--dsw-alias-state-success-bg, rgba(31,107,79,0.12))',
  warn: 'var(--dsw-alias-state-warn-primary)',
  warnBg: 'var(--dsw-alias-state-warn-bg, rgba(138,90,18,0.12))',
  error: 'var(--dsw-alias-state-error-primary)',
  errorTint: 'var(--dsw-alias-state-error-tint, rgba(179,38,30,0.08))',
} as const

const FONT = 'var(--corum-ui-font-family, Inter, -apple-system, sans-serif)'
const MONO = 'var(--corum-code-font-family, "JetBrains Mono", monospace)'

/** 网格列数（设计稿：固定 2 列）。 */
const COLUMNS = 2
/** 印相卡片固定高度（设计稿 q2El6 print = 424×264；宽度由 860 列宽推导 = 424）。 */
const PRINT_HEIGHT = 264
/** 接触印相内容列宽（设计稿 900 面板 - 2×20 padding = 860；2 列 (860-12)/2 = 424）。 */
const SHEET_WIDTH = 860
/**
 * 接触印相滚动容器宽：比内容列多留 20px 给 classic 滚动条（Windows/Linux
 * 非 overlay 滚动条约 17px），否则滚动条一出现内容列就被挤窄 → 卡片不再是 424。
 */
const SHEET_SCROLL_WIDTH = SHEET_WIDTH + 20
/** 两列固定 424 卡片所需的最小覆盖层宽（内容区 880 + 左右 20 padding×2 = 920）。 */
const TWO_COLUMN_MIN_OVERLAY = SHEET_SCROLL_WIDTH + 40
/** 并排放大镜列所需的最小覆盖层宽（内容区 920 + 放大镜 434 = 1354）。 */
const INLINE_LOUPE_MIN_OVERLAY = TWO_COLUMN_MIN_OVERLAY + 434
/** 放大镜列宽（设计稿 434）。 */
const LOUPE_WIDTH = 434

/**
 * 取材盘候选列表的最大高度（超出内部滚动）。
 *
 * 2026-12-18 用户报障：保留项一多，取材盘里的 chip 不断换行撑高，把上方接触印相
 * 挤没、action-bar 也被顶出视口（外层 overflow:hidden 裁掉，无法点击/查看）——
 * 取材盘必须限高并在自身滚动，action-bar 永远留在底部可见。
 * 用 clamp 兼顾小窗（不抢掉接触印相全部高度）与大屏（不无限长）。
 */
const TRAY_LIST_MAX_HEIGHT = 'clamp(88px, 26vh, 220px)'

/** 运行态轮询间隔（毫秒）。 */
const POLL_INTERVAL_MS = 2000

/** 决定 → 圆点/徽标颜色。 */
function decisionColor(d: Decision): { readonly fg: string; readonly bg: string } {
  switch (d) {
    case 'keep': return { fg: T.success, bg: T.successBg }
    case 'hold': return { fg: T.warn, bg: T.warnBg }
    case 'discard': return { fg: T.error, bg: T.errorTint }
    case 'none': return { fg: T.labelTertiary, bg: 'transparent' }
  }
}

/** 留存档 → chip 颜色（与 MemorySpace 星环同色系）。 */
function retentionColor(r: Retention): { readonly fg: string; readonly bg: string } {
  switch (r) {
    case 'permanent': return { fg: T.brandAccent, bg: T.brandBg }
    case 'long': return { fg: T.success, bg: T.successBg }
    case 'short': return { fg: T.warn, bg: T.warnBg }
    case 'temporary': return { fg: T.labelSecondary, bg: T.glass3 }
  }
}

/** 留存档含义说明（放大镜「写入 → …」卡）。 */
const RETENTION_NOTE: Readonly<Record<Retention, string>> = {
  permanent: '永久档写入中心球，是不会被衰减的核心约定与硬经验。',
  long: '跨会话持续生效，随时间衰减但命中时会续期，适合架构约定与稳定偏好。',
  short: '阶段结论：当前项目阶段内有效，阶段结束后自然过期。',
  temporary: '仅当前任务的即时上下文，任务结束即可遗忘。',
}

/** 进度点颜色（设计稿：颜色 = 决定）。 */
function progressDotColor(d: Decision): string {
  switch (d) {
    case 'keep': return T.brandAccent
    case 'hold': return T.warn
    case 'discard': return T.labelDimmed
    case 'none': return T.border
  }
}

/* ── 图标（内联 SVG：本包无 lucide-react 依赖，几何照设计稿 icon 尺寸） ── */

function Glyph({ size = 12, children }: { readonly size?: number | undefined; readonly children: ReactNode }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  )
}
const ArrowLeftGlyph = ({ size }: { size?: number | undefined }): ReactNode => (
  <Glyph size={size}><path d="m12 19-7-7 7-7" /><path d="M19 12H5" /></Glyph>
)
const ChevronLeftGlyph = ({ size }: { size?: number | undefined }): ReactNode => (
  <Glyph size={size}><path d="m15 18-6-6 6-6" /></Glyph>
)
const ChevronRightGlyph = ({ size }: { size?: number | undefined }): ReactNode => (
  <Glyph size={size}><path d="m9 18 6-6-6-6" /></Glyph>
)
const XGlyph = ({ size }: { size?: number | undefined }): ReactNode => (
  <Glyph size={size}><path d="M18 6 6 18" /><path d="m6 6 12 12" /></Glyph>
)
const PencilGlyph = ({ size }: { size?: number | undefined }): ReactNode => (
  <Glyph size={size}><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" /></Glyph>
)
const ChevronUpGlyph = ({ size }: { size?: number | undefined }): ReactNode => (
  <Glyph size={size}><path d="m18 15-6-6-6 6" /></Glyph>
)
const ArrowDownGlyph = ({ size }: { size?: number | undefined }): ReactNode => (
  <Glyph size={size}><path d="M12 5v14" /><path d="m19 12-7 7-7-7" /></Glyph>
)

/** 把 24px viewBox 图标缩放到 CSS 里的 13px 等场景时统一用 size 参数。 */

/** 键盘按键 chip（action-bar 的 P / ? / X / ↵ 与放大镜按钮里的键位）。 */
function Kbd({ label, inverse = false }: { readonly label: string; readonly inverse?: boolean }): ReactNode {
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '1px 5px',
        borderRadius: 4,
        background: inverse ? 'rgba(14,14,28,0.18)' : T.glass2,
        border: inverse ? 'none' : `1px solid ${T.border}`,
        fontSize: 9.5,
        fontWeight: 500,
        color: inverse ? T.labelOnBrand : T.labelSecondary,
        fontFamily: MONO,
        lineHeight: 1.2,
      }}
    >
      {label}
    </span>
  )
}

/** 设计稿关键字（chip / 小标签）共用样式。 */
const chipBase: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: '1px 6px',
  borderRadius: 5,
  fontSize: 9.5,
  fontWeight: 600,
  lineHeight: 1.2,
  flex: 'none',
}

const dividerStyle: CSSProperties = { width: '100%', height: 1, background: T.border, flex: 'none' }

/**
 * 量取「覆盖层左边界」：左侧栏（活动栏 76 + 侧栏 244）右缘；侧栏收起时退到活动栏右缘。
 *
 * 取片台是全屏取舍模式：覆盖会话区 + 右列，保留左侧栏可切换/查看会话与标题栏。
 */
function measureOverlayLeft(): number {
  if (typeof document === 'undefined') return 320
  let right = 0
  for (const el of document.querySelectorAll('[data-slot="corum.sidebar"]')) {
    const r = el.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) right = Math.max(right, r.right)
  }
  const rail = document.querySelector('[role="toolbar"][aria-label^="活动栏"]')
  if (rail !== null) {
    const r = rail.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) right = Math.max(right, r.right)
  }
  return right > 0 ? Math.round(right) : 320
}

/** 观察覆盖层左边界变化（窗口缩放 / 侧栏拖宽 / 侧栏收起）。 */
function useOverlayLeft(): number {
  const [left, setLeft] = useState<number>(() => measureOverlayLeft())
  useEffect(() => {
    const update = (): void => { setLeft(measureOverlayLeft()) }
    update()
    window.addEventListener('resize', update)
    let ro: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      const targets: Element[] = []
      for (const el of document.querySelectorAll('[data-slot="corum.sidebar"]')) targets.push(el)
      const rail = document.querySelector('[role="toolbar"][aria-label^="活动栏"]')
      if (rail !== null) targets.push(rail)
      if (targets.length > 0) {
        ro = new ResizeObserver(update)
        for (const el of targets) ro.observe(el)
      }
    }
    return () => {
      window.removeEventListener('resize', update)
      ro?.disconnect()
    }
  }, [])
  return left
}

/** 观察窗口宽度变化（覆盖层宽度 = 窗口宽 - 侧栏右缘；决定并排放大镜/两列/单列）。 */
function useViewportWidth(): number {
  const [width, setWidth] = useState<number>(() => (typeof window === 'undefined' ? 1728 : window.innerWidth))
  useEffect(() => {
    const update = (): void => { setWidth(window.innerWidth) }
    window.addEventListener('resize', update)
    return () => { window.removeEventListener('resize', update) }
  }, [])
  return width
}

/** LightTable 的 props（由 occupant 下发）。 */
export interface LightTableProps {
  /** host RPC 调用函数（本包 makeCall 构造）。 */
  readonly call: MemoryCall
  /** 关闭回调（occupant 下发，调 closeDistillArchive）。 */
  readonly close: () => void
  /** 初始 jobId（可选；缺省时取最新 pending）。 */
  readonly jobId?: string
  /** 关联会话 id（可选）。 */
  readonly sessionId?: string
  /** 源会话标题（可选；session-topbar 展示）。 */
  readonly sessionTitle?: string
}

/**
 * 取片台主组件。
 *
 * @param props - 见 {@link LightTableProps}。
 * @returns 取片台元素。
 */
export function LightTable(props: LightTableProps): ReactNode {
  const { call, close, jobId: initialJobId } = props

  const [job, setJob] = useState<DistillJob | null>(null)
  const [jobId, setJobId] = useState<string | undefined>(initialJobId)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [expired, setExpired] = useState(false)
  const [pendingJobs, setPendingJobs] = useState<DistillJob[]>([])

  /** 印相列表（本地状态：决定 + 编辑都落这里，不回写 host 直到提交）。 */
  const [prints, setPrints] = useState<PrintItem[]>([])
  /** 选中索引（**在排序/过滤后的可见列表里**）。 */
  const [selected, setSelected] = useState(0)
  const [sortMode, setSortMode] = useState<SortMode>('importance')
  const [onlyUndecided, setOnlyUndecided] = useState(false)
  /** 撤销栈（设计稿：可连续撤销、跨印相）。 */
  const [undoStack, setUndoStack] = useState<UndoStep[]>([])
  /**
   * 放大镜是否展开（✕ 只收起放大镜，不清空选择与决定）。
   *
   * 宽窗（覆盖层 ≥1354）：默认并排展开（设计稿 q2El6）。
   * 窄窗（如 Windows 1024×768 远程机）：默认收起；点印相/「展开放大镜」滑出
   * 覆盖式抽屉，不挤占卡片网格宽度。
   */
  const [loupeOpen, setLoupeOpen] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true
    return window.innerWidth - measureOverlayLeft() >= INLINE_LOUPE_MIN_OVERLAY
  })
  /** 改写中（放大镜改写区变输入框）。 */
  const [rewriting, setRewriting] = useState(false)

  const [submitting, setSubmitting] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [result, setResult] = useState<{ readonly written: number; readonly failed: number } | null>(null)

  const pollRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined)
  const jobIdRef = useRef(jobId)
  jobIdRef.current = jobId
  /** 容器 ref（键盘事件挂在容器上，避免抢全局焦点）。 */
  const rootRef = useRef<HTMLDivElement>(null)

  /** 覆盖层左边界（侧栏右缘；固定全屏模式的起点）。 */
  const overlayLeft = useOverlayLeft()
  /** 窗口宽度 → 覆盖层宽度（决定放大镜并排/抽屉、接触印相 2 列/1 列）。 */
  const viewportWidth = useViewportWidth()
  const overlayWidth = Math.max(0, viewportWidth - overlayLeft)
  /** 宽窗并排放大镜（设计稿）；窄窗抽屉。 */
  const inlineLoupe = overlayWidth >= INLINE_LOUPE_MIN_OVERLAY
  /** 覆盖层够宽才用 2 列固定 424；否则单列固定 424 居中（Windows 1024 屏仍保持 424×264）。 */
  const twoColumn = overlayWidth >= TWO_COLUMN_MIN_OVERLAY
  const prevInlineLoupeRef = useRef(inlineLoupe)
  useEffect(() => {
    if (prevInlineLoupeRef.current !== inlineLoupe) {
      prevInlineLoupeRef.current = inlineLoupe
      setLoupeOpen(inlineLoupe)
    }
  }, [inlineLoupe])

  /** 可见列表（排序 + 过滤；**不改任何决定**）。 */
  const visible = useMemo(() => {
    const sorted = sortPrints(prints, sortMode)
    return onlyUndecided ? filterUndecided(sorted) : sorted
  }, [prints, sortMode, onlyUndecided])

  const progress = useMemo(() => countDecided(prints), [prints])
  const tray = useMemo(() => buildTray(prints), [prints])
  const keptCount = useMemo(() => trayCount(prints), [prints])

  /** 选中的印相（可见列表越界时回落最后一条）。 */
  const current = visible.length === 0 ? null : visible[Math.min(selected, visible.length - 1)] ?? null

  /** 拉取 job。 */
  const refreshJob = useCallback(async (jid: string): Promise<void> => {
    try {
      const r = await call<DistillJob | null>('corumAgent', 'distillStatus', { input: { jobId: jid } })
      setJob(r)
      setExpired(r === null)
      if (r !== null && r.candidates !== undefined) {
        // 只在候选 id 集合变化时重建印相（避免轮询覆盖用户的决定/编辑）。
        setPrints((prev) => {
          const prevIds = prev.map(p => p.id).join(',')
          const nextIds = r.candidates!.map(c => c.id).join(',')
          if (prevIds === nextIds) return prev
          return toPrints(r.candidates!)
        })
      }
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [call])

  /** 初始化：无 jobId 时取最新 pending。 */
  useEffect(() => {
    void (async (): Promise<void> => {
      if (jobIdRef.current !== undefined) {
        await refreshJob(jobIdRef.current)
        return
      }
      try {
        const r = await call<DistillListPendingResult>('corumAgent', 'distillListPending', {})
        const jobs = r.jobs ?? []
        setPendingJobs(jobs)
        if (jobs.length > 0) {
          setJobId(jobs[0]!.jobId)
          await refreshJob(jobs[0]!.jobId)
        } else {
          setExpired(true)
          setLoading(false)
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        setLoading(false)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [call])

  /** running（或取消已受理但本轮 LLM 未收尾 = stopping）时轮询，收尾后停。 */
  useEffect(() => {
    if (job === null || (job.status !== 'running' && job.stopping !== true)) {
      if (pollRef.current !== undefined) {
        clearInterval(pollRef.current)
        pollRef.current = undefined
      }
      return
    }
    const jid = job.jobId
    pollRef.current = setInterval(() => { void refreshJob(jid) }, POLL_INTERVAL_MS)
    return () => {
      if (pollRef.current !== undefined) {
        clearInterval(pollRef.current)
        pollRef.current = undefined
      }
    }
  }, [job, refreshJob])

  /** 推一步撤销栈。 */
  const pushUndo = useCallback((step: UndoStep): void => {
    setUndoStack(prev => [...prev, step])
  }, [])

  /** 设定某条的决定（记撤销 + 可选自动前进）。 */
  const setDecision = useCallback((id: string, decision: Decision, advance: boolean): void => {
    setPrints((prev) => {
      const target = prev.find(p => p.id === id)
      if (target !== undefined && target.decision !== decision) {
        pushUndo({ id, field: 'decision', before: target.decision, after: decision })
      }
      return prev.map(p => (p.id === id ? { ...p, decision } : p))
    })
    if (advance) {
      // 标记后默认前进到下一条未定（设计稿 2.2）。
      const idx = visible.findIndex(p => p.id === id)
      const next = nextUndecidedIndex(visible, idx)
      if (next !== null) setSelected(next)
    }
  }, [visible, pushUndo])

  /** 撤销上一步（⌘Z，可连续、跨印相）。 */
  const undo = useCallback((): void => {
    setUndoStack((prev) => {
      const step = prev.at(-1)
      if (step === undefined) return prev
      setPrints(items => applyUndo(items, step))
      return prev.slice(0, -1)
    })
  }, [])

  /** 改写当前条（不改决定）。 */
  const rewrite = useCallback((id: string, fact: string): void => {
    setPrints((prev) => {
      const target = prev.find(p => p.id === id)
      if (target !== undefined && target.fact !== fact) {
        pushUndo({ id, field: 'fact', before: target.fact, after: fact })
      }
      return rewritePrint(prev, id, fact)
    })
  }, [pushUndo])

  /** 改留存（改落点；不改决定）。 */
  const setRetention = useCallback((id: string, retention: Retention): void => {
    setPrints((prev) => {
      const target = prev.find(p => p.id === id)
      if (target !== undefined && target.retention !== retention) {
        pushUndo({ id, field: 'retention', before: target.retention, after: retention })
      }
      return prev.map(p => (p.id === id ? { ...p, retention } : p))
    })
  }, [pushUndo])

  /** 改重要度（放大镜滑轨）。 */
  const setImportance = useCallback((id: string, importance: number): void => {
    setPrints((prev) => {
      const target = prev.find(p => p.id === id)
      if (target !== undefined && target.importance !== importance) {
        pushUndo({ id, field: 'importance', before: target.importance, after: importance })
      }
      return prev.map(p => (p.id === id ? { ...p, importance } : p))
    })
  }, [pushUndo])

  /** 写入保留项（只提交 keep）。 */
  const commit = useCallback(async (): Promise<void> => {
    if (jobId === undefined) return
    const items = toCommitItems(prints)
    if (items.length === 0) return
    setSubmitting(true)
    setError(null)
    try {
      const r = await call<DistillCommitResult>('corumAgent', 'distillCommit', { input: { jobId, items } })
      setResult({ written: r.written, failed: r.failed })
      await refreshJob(jobId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }, [call, jobId, prints, refreshJob])

  /** 全部丢弃（二次确认后；不可恢复）。 */
  const discardAll = useCallback(async (): Promise<void> => {
    if (jobId === undefined) return
    setSubmitting(true)
    setError(null)
    try {
      const r = await call<DistillDiscardResult>('corumAgent', 'distillDiscard', { input: { jobId } })
      setResult({ written: 0, failed: 0 })
      setConfirmDiscard(false)
      void r
      await refreshJob(jobId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }, [call, jobId, refreshJob])

  /** 键盘（容器内生效，不抢全局）。 */
  const onKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>): void => {
    // 改写中：输入框自己处理，只放行 Esc / ⌘↵。
    if (rewriting) {
      if (e.key === 'Escape') { e.preventDefault(); setRewriting(false) }
      return
    }
    if (e.key === 'Escape') { e.preventDefault(); close(); return }
    if (current === null) return
    const mod = e.metaKey || e.ctrlKey
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); return }
    if (mod && e.key === 'Enter') { e.preventDefault(); void commit(); return }
    switch (e.key) {
      case 'ArrowLeft': e.preventDefault(); setSelected(s => moveSelection(s, visible.length, COLUMNS, -1)); break
      case 'ArrowRight': e.preventDefault(); setSelected(s => moveSelection(s, visible.length, COLUMNS, 1)); break
      case 'ArrowUp': e.preventDefault(); setSelected(s => moveSelection(s, visible.length, COLUMNS, -COLUMNS)); break
      case 'ArrowDown': e.preventDefault(); setSelected(s => moveSelection(s, visible.length, COLUMNS, COLUMNS)); break
      case 'j': case 'J': e.preventDefault(); setSelected(s => moveSelection(s, visible.length, COLUMNS, COLUMNS)); break
      case 'k': case 'K': e.preventDefault(); setSelected(s => moveSelection(s, visible.length, COLUMNS, -COLUMNS)); break
      case 'p': case 'P': e.preventDefault(); setDecision(current.id, 'keep', true); break
      case '?': case '/': e.preventDefault(); setDecision(current.id, 'hold', true); break
      case 'x': case 'X': e.preventDefault(); setDecision(current.id, 'discard', true); break
      case ' ': e.preventDefault(); setDecision(current.id, cycleDecision(current.decision), false); break
      case 'Enter': {
        e.preventDefault()
        const next = nextUndecidedIndex(visible, selected)
        if (next !== null) setSelected(next)
        break
      }
      case 'e': case 'E': e.preventDefault(); setRewriting(true); break
      default: break
    }
  }, [rewriting, current, visible, selected, undo, commit, setDecision, close])

  /** 挂载时聚焦容器（键盘立即可用）。 */
  useEffect(() => { rootRef.current?.focus() }, [])

  // ── 渲染工具 ──

  const overlayStyle: CSSProperties = {
    position: 'fixed',
    top: 40,
    left: overlayLeft,
    right: 0,
    bottom: 0,
    zIndex: 9999,
    display: 'flex',
    alignItems: 'stretch',
    background: T.bgBase,
    fontFamily: FONT,
    color: T.labelPrimary,
    outline: 'none',
    boxShadow: `0 0 0 1px ${T.border}`,
    boxSizing: 'border-box',
  }

  /** 任一状态都包在同一个全屏取舍壳里（保留会话标题顶栏 + Esc 退出）。 */
  const renderShell = (body: ReactNode, loupe?: ReactNode): ReactNode => {
    if (typeof document === 'undefined') return null
    return createPortal(
      <div
        ref={rootRef}
        tabIndex={0}
        onKeyDown={onKeyDown}
        data-light-table=""
        style={overlayStyle}
      >
        <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          <ReviewTopbar title={props.sessionTitle ?? '记忆归档'} onClose={close} />
          {body}
        </div>
        {loupe}
      </div>,
      document.body,
    )
  }

  /** 非主态（加载/过期/失败/运行中/空）的居中提示区。 */
  const stateBody = (content: ReactNode): ReactNode => (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 14, padding: 24 }}>
      {content}
    </div>
  )

  // ── 渲染分支 ──

  if (loading && job === null && !expired) {
    return renderShell(stateBody(<CenteredNote text="加载中…" />))
  }

  if (expired && job === null) {
    return renderShell(stateBody(
      <>
        <CenteredNote text="任务已过期或不存在" />
        {pendingJobs.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'center' }}>
            <span style={{ fontSize: 11, color: T.labelTertiary }}>其他待取舍任务：</span>
            {pendingJobs.map(j => (
              <button
                key={j.jobId}
                type="button"
                onClick={() => { setJobId(j.jobId); setJob(null); setPrints([]); setUndoStack([]); setLoading(true); void refreshJob(j.jobId) }}
                style={ghostButtonStyle}
              >
                {j.origin ?? j.jobId} · {j.factCount} 条
              </button>
            ))}
          </div>
        )}
        <button type="button" onClick={close} style={ghostButtonStyle}>回到会话</button>
      </>,
    ))
  }

  if (job === null) {
    return renderShell(stateBody(<CenteredNote text={error ?? '读取候选失败'} />))
  }

  if (job.status === 'running' || job.stopping === true) {
    const modelNote = job.model === undefined ? '' : ` · ${job.model}`
    return renderShell(stateBody(<CenteredNote text={`${job.phase || '提取中'}${modelNote}…`} />))
  }

  if (prints.length === 0) {
    return renderShell(stateBody(
      <>
        <CenteredNote text="这一轮没有可沉淀的记忆" />
        <button type="button" onClick={close} style={ghostButtonStyle}>回到会话</button>
      </>,
    ))
  }

  const decidedIndex = Math.min(selected, visible.length - 1)
  const loupe = loupeOpen && current !== null
    ? (
      <>
        {!inlineLoupe && (
          <div
            aria-hidden="true"
            onClick={() => setLoupeOpen(false)}
            style={{ position: 'absolute', inset: 0, zIndex: 1, background: 'rgba(0,0,0,0.45)' }}
          />
        )}
        <Loupe
          item={current}
          index={decidedIndex}
          total={visible.length}
          sourceLabel={props.sessionTitle ?? job.sessionId}
          rewriting={rewriting}
          drawer={!inlineLoupe}
          onClose={() => setLoupeOpen(false)}
          onPrev={() => { setRewriting(false); setSelected(s => moveSelection(s, visible.length, COLUMNS, -1)) }}
          onNext={() => { setRewriting(false); setSelected(s => moveSelection(s, visible.length, COLUMNS, 1)) }}
          onRewrite={rewrite}
          onStartRewrite={() => setRewriting(true)}
          onEndRewrite={() => setRewriting(false)}
          onRetention={(r) => setRetention(current.id, r)}
          onImportance={(n) => setImportance(current.id, n)}
          onDecide={(d) => setDecision(current.id, d, true)}
        />
      </>
    )
    : undefined

  const body = (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', overflow: 'hidden' }}>
      <div style={{ width: '100%', maxWidth: 920, flex: 1, minHeight: 0, boxSizing: 'border-box', padding: '16px 20px 20px', display: 'flex', flexDirection: 'column', gap: 16 }}>
        {/* ── anchor · 档案头 ── */}
        <div style={{ width: SHEET_WIDTH, maxWidth: '100%', margin: '0 auto', flex: 'none', display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button
              type="button"
              onClick={close}
              aria-label="返回会话"
              title="返回会话（Esc）"
              style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 18, height: 18, padding: 0, border: 0, background: 'transparent', color: T.labelTertiary, cursor: 'pointer' }}
            >
              <ArrowLeftGlyph size={13} />
            </button>
            <span style={{ fontSize: 15, fontWeight: 600, color: T.labelPrimary }}>记忆归档</span>
            <span style={{ ...chipBase, background: T.glass2, color: T.labelSecondary, fontWeight: 400, fontFamily: MONO, fontSize: 10 }}>候选 {prints.length} 条</span>
            <span style={{ flex: 1 }} />
            <span style={{ fontFamily: MONO, fontSize: 11, color: T.labelSecondary }}>已定 {progress.decided} / {progress.total}</span>
            <div
              aria-label={`已定 ${progress.decided} / ${progress.total}`}
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 4, maxWidth: 280 }}
            >
              {prints.map(p => (
                <span key={p.id} style={{ width: 14, height: 4, borderRadius: 2, background: progressDotColor(p.decision), flex: 'none' }} />
              ))}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 10.5, color: T.labelTertiary, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {sortMode === 'importance' ? '印相按重要度排序，选中一张到右侧放大镜细看' : '印相按留存排序，选中一张到右侧放大镜细看'}
            </span>
            {!loupeOpen && current !== null && (
              <button type="button" onClick={() => setLoupeOpen(true)} style={{ ...ghostButtonStyle, fontSize: 10.5, padding: '2px 6px' }}>
                展开放大镜
              </button>
            )}
            <button type="button" onClick={close} style={{ border: 0, background: 'transparent', padding: 0, cursor: 'pointer', fontFamily: FONT, fontSize: 10.5, color: T.error }}>
              放弃取舍并返回
            </button>
          </div>
        </div>

        {error !== null && (
          <div style={{ width: SHEET_WIDTH, maxWidth: '100%', margin: '0 auto', flex: 'none', padding: '8px 10px', borderRadius: 8, background: T.errorTint, color: T.error, fontSize: 11 }}>
            {error}
          </div>
        )}

        {/* ── contact-sheet · 接触印相（宽窗 2 列固定 424×264；窄窗单列固定 424×264，内部滚动） ── */}
        <div style={{ flex: 1, minHeight: 0, width: '100%', display: 'flex', justifyContent: 'center' }}>
          <div style={{ width: SHEET_SCROLL_WIDTH, maxWidth: '100%', flex: 1, minHeight: 0, overflowY: 'auto' }} data-contact-sheet="">
            <div
              style={{
                width: SHEET_WIDTH,
                maxWidth: '100%',
                margin: '0 auto',
                display: 'grid',
                gridTemplateColumns: twoColumn ? `repeat(${COLUMNS}, minmax(0, 1fr))` : 'minmax(0, 424px)',
                justifyContent: twoColumn ? 'normal' : 'center',
                gridAutoRows: `${PRINT_HEIGHT}px`,
                gap: 12,
                alignContent: 'start',
              }}
            >
              {visible.map((p, i) => (
                <PrintCard
                  key={p.id}
                  item={p}
                  index={i}
                  selected={i === decidedIndex}
                  onSelect={() => { setSelected(i); setRewriting(false); setLoupeOpen(true) }}
                  onDecide={(d) => setDecision(p.id, d, true)}
                  onRewrite={() => { setSelected(i); setRewriting(true); setLoupeOpen(true) }}
                />
              ))}
              {visible.length === 0 && (
                <div style={{ gridColumn: twoColumn ? `span ${COLUMNS}` : 'span 1', padding: 24, textAlign: 'center', fontSize: 11, color: T.labelTertiary }}>
                  没有未定的印相了
                </div>
              )}
            </div>
          </div>
        </div>

        {/* ── tray · 取材盘 ── */}
        <div style={{ width: SHEET_WIDTH, maxWidth: '100%', margin: '0 auto', flex: 'none', display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 12, borderTop: `1px solid ${T.border}`, boxSizing: 'border-box' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 11, fontWeight: 600, color: T.brandAccent, flex: 'none' }}>取材盘 · 入列 {keptCount}</span>
            <span style={{ fontSize: 10.5, color: T.labelTertiary, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>保留的候选按留存档自动分档，写入时各归各位</span>
            <button
              type="button"
              onClick={() => setOnlyUndecided(v => !v)}
              title="只看未定"
              style={{ border: 0, background: 'transparent', padding: 0, cursor: 'pointer', fontFamily: FONT, fontSize: 10, color: onlyUndecided ? T.brandAccent : T.labelTertiary }}
            >
              只看未定
            </button>
            <button
              type="button"
              onClick={() => setSortMode(m => (m === 'importance' ? 'retention' : 'importance'))}
              title="切换排序方式"
              style={{ border: 0, background: 'transparent', padding: 0, cursor: 'pointer', fontFamily: FONT, fontSize: 10, color: T.labelTertiary }}
            >
              {sortMode === 'importance' ? '按重要度排序' : '按留存排序'}
            </button>
          </div>
          {/* 保留项列表：限高 + 内部滚动（2026-12-18 用户报障：保留项多了
              后会无限撑高，把接触印相和 action-bar 顶出视口、无法点击）。
              action-bar 在滚动容器外，始终留在底部可见。 */}
          <div
            data-tray-list=""
            style={{
              maxHeight: TRAY_LIST_MAX_HEIGHT,
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              paddingRight: 4,
              boxSizing: 'border-box',
            }}
          >
            {tray.map(shelf => (
              <div key={shelf.retention} style={{ display: 'flex', alignItems: 'flex-start', gap: 10, flex: 'none' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, width: 128, flex: 'none', minHeight: 28 }}>
                  <span style={{ ...chipBase, ...retentionColor(shelf.retention) }}>{shelf.label}</span>
                  <span style={{ fontSize: 10, color: T.labelTertiary }}>→</span>
                  <span style={{ fontSize: 10.5, color: T.labelSecondary }}>{shelf.dest}</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', flex: 1, minWidth: 0, gap: 8, flexWrap: 'wrap' }}>
                  {shelf.items.length === 0
                    ? <span style={{ fontSize: 10, color: T.labelTertiary }}>本次没有保留的候选 · 空档不写入</span>
                    : shelf.items.map(it => (
                      <span key={it.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%', padding: '6px 10px', borderRadius: 8, background: T.glass1, border: `1px solid ${T.border}`, boxSizing: 'border-box' }}>
                        <span style={{ width: 5, height: 5, borderRadius: '50%', background: retentionColor(it.retention).fg, flex: 'none' }} />
                        <span style={{ fontSize: 11, color: T.labelPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.fact}</span>
                        <button
                          type="button"
                          onClick={() => setDecision(it.id, 'none', false)}
                          title="取消保留（回到未定，不是删除候选）"
                          aria-label="取消保留"
                          style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: 0, border: 0, background: 'transparent', color: T.labelTertiary, cursor: 'pointer', flex: 'none' }}
                        >
                          <XGlyph size={11} />
                        </button>
                      </span>
                    ))}
                </div>
              </div>
            ))}
          </div>
          {/* action-bar */}
          <div style={{ height: 52, paddingTop: 6, display: 'flex', alignItems: 'center', gap: 10, boxSizing: 'border-box', flex: 'none' }}>
            {confirmDiscard ? (
              <>
                <span style={{ fontSize: 11.5, color: T.error, fontWeight: 600 }}>全部丢弃这 {prints.length} 条候选？</span>
                <button type="button" onClick={() => { void discardAll() }} disabled={submitting} style={{ ...ghostButtonStyle, color: T.error, fontSize: 11.5, fontWeight: 600, padding: '2px 6px' }}>确认丢弃</button>
                <button type="button" onClick={() => setConfirmDiscard(false)} style={{ ...ghostButtonStyle, fontSize: 11.5, padding: '2px 6px' }}>取消</button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setConfirmDiscard(true)}
                  style={{ border: 0, background: 'transparent', padding: 0, cursor: 'pointer', fontFamily: FONT, fontSize: 11.5, fontWeight: 600, color: T.error, flex: 'none' }}
                >
                  全部丢弃
                </button>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flex: 'none' }}>
                  <Kbd label="P" /><span style={{ fontSize: 10, color: T.labelTertiary }}>保留</span>
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flex: 'none' }}>
                  <Kbd label="?" /><span style={{ fontSize: 10, color: T.labelTertiary }}>待定</span>
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flex: 'none' }}>
                  <Kbd label="X" /><span style={{ fontSize: 10, color: T.labelTertiary }}>舍弃</span>
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flex: 'none' }}>
                  <Kbd label="↵" /><span style={{ fontSize: 10, color: T.labelTertiary }}>下一条</span>
                </span>
              </>
            )}
            <span style={{ flex: 1, minWidth: 0 }} />
            {result !== null && (
              <span style={{ fontSize: 11, color: result.failed > 0 ? T.error : T.labelSecondary, flex: 'none' }}>
                {result.written > 0 ? `已写入 ${result.written} 条` : '未写入新记忆'}{result.failed > 0 ? ` · 失败 ${result.failed}` : ''}
              </span>
            )}
            <span style={{ fontSize: 10, color: T.labelTertiary, flex: 'none' }}>写入后可回溯 · 失败项单独重试</span>
            <button
              type="button"
              onClick={() => { void commit() }}
              disabled={submitting || keptCount === 0}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 7, padding: '9px 16px', borderRadius: 9, border: 0,
                background: T.brand, color: T.labelOnBrand, fontFamily: FONT, fontSize: 12.5, fontWeight: 600,
                cursor: submitting || keptCount === 0 ? 'not-allowed' : 'pointer', opacity: submitting || keptCount === 0 ? 0.45 : 1, flex: 'none',
              }}
            >
              <ArrowDownGlyph size={13} />
              <span>{submitting ? '写入中…' : `写入 ${keptCount} 条记忆`}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  )

  return renderShell(body, loupe)
}

/* ── 会话标题顶栏（取舍模式） ── */

function ReviewTopbar({ title, onClose }: { readonly title: string; readonly onClose: () => void }): ReactNode {
  return (
    <div style={{ flex: 'none', height: 44, display: 'flex', alignItems: 'center', gap: 10, padding: '0 20px', boxSizing: 'border-box' }}>
      <span style={{ fontSize: 14, fontWeight: 600, color: T.labelPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>{title}</span>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '3px 8px', borderRadius: 7, background: T.brandBg, flex: 'none' }}>
        <span style={{ width: 5, height: 5, borderRadius: '50%', background: T.brandAccent }} />
        <span style={{ fontSize: 10.5, fontWeight: 600, color: T.brandAccent }}>取舍模式</span>
      </span>
      <span style={{ flex: 1 }} />
      <button
        type="button"
        onClick={onClose}
        title="回到会话（Esc）"
        style={{ border: 0, background: 'transparent', padding: '2px 4px', cursor: 'pointer', fontFamily: FONT, fontSize: 10.5, color: T.labelTertiary }}
      >
        Esc 回到会话
      </button>
      <button
        type="button"
        onClick={onClose}
        aria-label="收起取片台"
        title="收起取片台，回到会话"
        style={{ width: 24, height: 24, padding: 0, borderRadius: 6, border: `1px solid ${T.border}`, background: T.glass2, color: T.labelSecondary, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}
      >
        <ChevronUpGlyph size={12} />
      </button>
    </div>
  )
}

/* ── 印相卡片（固定 424×264） ── */

function PrintCard({
  item,
  index,
  selected,
  onSelect,
  onDecide,
  onRewrite,
}: {
  readonly item: PrintItem
  readonly index: number
  readonly selected: boolean
  readonly onSelect: () => void
  readonly onDecide: (decision: Decision) => void
  readonly onRewrite: () => void
}): ReactNode {
  const decColor = decisionColor(item.decision)
  const dimmed = item.decision === 'discard'
  const badgeLabel = item.decision === 'none' ? '未定' : DECISION_LABEL[item.decision]
  const retColor = retentionColor(item.retention)
  const rewritten = isRewritten(item)
  const actionStyle = (active: boolean, color: string): CSSProperties => ({
    display: 'inline-flex', alignItems: 'center', padding: '3px 7px', borderRadius: 6, border: 0,
    background: active ? decColor.bg : 'transparent',
    color: active ? color : T.labelTertiary,
    fontFamily: FONT, fontSize: 10, fontWeight: active ? 600 : 400, cursor: 'pointer',
  })
  return (
    <div
      data-print-card={item.id}
      data-selected={selected || undefined}
      onClick={onSelect}
      role="button"
      tabIndex={-1}
      style={{
        height: PRINT_HEIGHT,
        boxSizing: 'border-box',
        padding: 12,
        borderRadius: 12,
        background: selected ? T.glass2 : T.glass1,
        // border 宽度必须与选中态无关（2026-12-18 用户报障：切换焦点时失焦卡片的
        // 文本换行变化 —— 选中态曾改用 1.5px 边框、未选中 1px，box-sizing: border-box
        // 下内容宽度差 1px，文字重排。宽度固定 1.5px，只切换颜色）。
        border: `1.5px solid ${selected ? T.brandAccent : T.border}`,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        cursor: 'pointer',
        overflow: 'hidden',
        outline: 'none',
        userSelect: 'none',
      }}
    >
      {/* top：序号 + 决定徽标 + 重要度 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, height: 15, flex: 'none' }}>
        <span style={{ fontFamily: MONO, fontSize: 10.5, color: T.labelTertiary }}>{String(index + 1).padStart(2, '0')}</span>
        <span style={{ flex: 1 }} />
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: item.decision === 'none' ? '2px 6px' : '2px 6px', borderRadius: 5, background: item.decision === 'none' ? 'transparent' : decColor.bg, color: item.decision === 'none' ? T.labelTertiary : decColor.fg, fontSize: 9.5, fontWeight: 600, flex: 'none' }}>
          {item.decision !== 'none' && <span style={{ width: 5, height: 5, borderRadius: '50%', background: decColor.fg }} />}
          {badgeLabel}
        </span>
        <span style={{ fontFamily: MONO, fontSize: 10.5, color: dimmed ? T.labelDimmed : T.labelSecondary }}>{item.importance}</span>
      </div>

      {/* fact（长文本截断：高度固定，不撑卡片） */}
      <div style={{ flex: 1, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        <span
          style={{
            color: dimmed ? T.labelDimmed : T.labelPrimary, fontSize: 14, lineHeight: 1.45,
            display: '-webkit-box', WebkitLineClamp: 6, WebkitBoxOrient: 'vertical', overflow: 'hidden', wordBreak: 'break-word',
          }}
        >
          {item.fact}
        </span>
        {isRewritten(item) && (
          <span style={{ marginTop: 6, fontSize: 10.5, color: T.labelTertiary }}>原文已保留（放大镜可查看/还原）</span>
        )}
      </div>

      {/* meta：留存档 chip + 已改写 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, height: 14, flex: 'none' }}>
        <span style={{ ...chipBase, ...retColor, fontSize: 9.5 }}>{RETENTION_DEST[item.retention].label}</span>
        {rewritten && <span style={{ ...chipBase, background: T.glass2, color: T.labelTertiary, fontWeight: 400, fontSize: 9.5 }}>已改写</span>}
        <span style={{ flex: 1 }} />
      </div>

      {/* actions：保留 / 待定 / 舍弃 + 改写 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 2, height: 18, flex: 'none' }}>
        <button type="button" onClick={(e) => { e.stopPropagation(); onDecide('keep') }} style={actionStyle(item.decision === 'keep', T.success)}>保留</button>
        <button type="button" onClick={(e) => { e.stopPropagation(); onDecide('hold') }} style={actionStyle(item.decision === 'hold', T.warn)}>待定</button>
        <button type="button" onClick={(e) => { e.stopPropagation(); onDecide('discard') }} style={actionStyle(item.decision === 'discard', T.error)}>舍弃</button>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onRewrite() }}
          aria-label="改写这条"
          title="改写这条（E）"
          style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 18, height: 18, padding: 0, border: 0, background: 'transparent', color: T.labelTertiary, cursor: 'pointer' }}
        >
          <PencilGlyph size={11} />
        </button>
      </div>
    </div>
  )
}

/* ── 放大镜（右侧 434 列） ── */

function Loupe({
  item,
  index,
  total,
  sourceLabel,
  rewriting,
  drawer,
  onClose,
  onPrev,
  onNext,
  onRewrite,
  onStartRewrite,
  onEndRewrite,
  onRetention,
  onImportance,
  onDecide,
}: {
  readonly item: PrintItem
  readonly index: number
  readonly total: number
  readonly sourceLabel: string
  readonly rewriting: boolean
  /** 窄窗覆盖式抽屉（不占主区宽度；用不透明底避免透出下面的印相文字）。 */
  readonly drawer: boolean
  readonly onClose: () => void
  readonly onPrev: () => void
  readonly onNext: () => void
  readonly onRewrite: (id: string, fact: string) => void
  readonly onStartRewrite: () => void
  readonly onEndRewrite: () => void
  readonly onRetention: (retention: Retention) => void
  readonly onImportance: (importance: number) => void
  readonly onDecide: (decision: Decision) => void
}): ReactNode {
  const [draft, setDraft] = useState(item.fact)
  useEffect(() => { setDraft(item.fact) }, [item.id, item.fact])

  const effective = effectiveRetention(item.retention)
  const upgraded = effective !== item.retention
  const dest = RETENTION_DEST[effective]
  const retColor = retentionColor(item.retention)
  const ordinal = String(index + 1).padStart(2, '0')
  const rewritten = isRewritten(item)
  const canSave = draft.trim() !== '' && draft !== item.fact

  const saveRewrite = (): void => {
    if (canSave) onRewrite(item.id, draft.trim())
    onEndRewrite()
  }

  const retentionOptions: readonly Retention[] = ['permanent', 'long', 'short', 'temporary']
  const retentionText: Readonly<Record<Retention, string>> = { permanent: '永久', long: '长期', short: '短期', temporary: '临时' }

  return (
    <div
      data-loupe=""
      style={{
        width: LOUPE_WIDTH, maxWidth: '100%', minHeight: 0, display: 'flex', flexDirection: 'column',
        background: drawer ? T.bgBase : T.glass1, borderLeft: `1px solid ${T.border}`,
        borderTopLeftRadius: 14, borderBottomLeftRadius: 14, boxSizing: 'border-box', overflow: 'hidden',
        ...(drawer
          ? { position: 'absolute', top: 0, right: 0, bottom: 0, zIndex: 2, boxShadow: '-12px 0 32px rgba(0,0,0,0.35)' }
          : { flex: 'none' }),
      }}
    >
      {/* loupe-header */}
      <div style={{ flex: 'none', height: 44, display: 'flex', alignItems: 'center', gap: 8, padding: '0 16px 0 20px', boxSizing: 'border-box' }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: T.labelPrimary }}>放大镜</span>
        <span style={{ ...chipBase, background: T.glass2, border: `1px solid ${T.border}`, color: T.labelSecondary, fontFamily: MONO, fontWeight: 500, fontSize: 10.5, padding: '2px 7px', borderRadius: 6 }}>
          {index + 1} / {total}
        </span>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          onClick={onPrev}
          aria-label="上一条"
          title="上一条"
          disabled={total <= 1}
          style={{ width: 26, height: 26, padding: 0, borderRadius: 6, border: `1px solid ${T.border}`, background: T.glass2, color: T.labelSecondary, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: total <= 1 ? 'not-allowed' : 'pointer', opacity: total <= 1 ? 0.45 : 1 }}
        >
          <ChevronLeftGlyph size={13} />
        </button>
        <button
          type="button"
          onClick={onNext}
          aria-label="下一条"
          title="下一条"
          disabled={total <= 1}
          style={{ width: 26, height: 26, padding: 0, borderRadius: 6, border: `1px solid ${T.border}`, background: T.glass2, color: T.labelSecondary, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: total <= 1 ? 'not-allowed' : 'pointer', opacity: total <= 1 ? 0.45 : 1 }}
        >
          <ChevronRightGlyph size={13} />
        </button>
        <span style={{ width: 1, height: 14, background: T.border, flex: 'none' }} />
        <button
          type="button"
          onClick={onClose}
          aria-label="收起放大镜"
          title="收起放大镜"
          style={{ width: 26, height: 26, padding: 0, borderRadius: 6, border: `1px solid ${T.border}`, background: T.glass2, color: T.labelSecondary, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}
        >
          <XGlyph size={13} />
        </button>
      </div>
      <div style={dividerStyle} />

      {/* loupe-body */}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 14, padding: '22px 20px 20px', boxSizing: 'border-box' }}>
        {/* section-fact */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ ...chipBase, background: T.brandBg, color: T.brandAccent, fontSize: 10.5, padding: '2px 8px', borderRadius: 6 }}>
              <span style={{ width: 5, height: 5, borderRadius: '50%', background: T.brandAccent }} />
              待裁决 · 事实候选
            </span>
            <span style={{ flex: 1 }} />
            <span style={{ fontSize: 10.5, color: T.labelTertiary, fontFamily: MONO }}>CAND-{ordinal}</span>
          </div>
          <div style={{ fontSize: 18, fontWeight: 600, lineHeight: 1.45, color: T.labelPrimary, wordBreak: 'break-word' }}>{item.fact}</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: T.labelTertiary }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>来源会话 · {sourceLabel}</span>
          </div>
        </div>
        <div style={dividerStyle} />

        {/* section-importance */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: T.labelSecondary }}>重要度</span>
            <span style={{ fontSize: 11, color: T.labelTertiary, flex: 1 }}>越高越先被注入</span>
            <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 3 }}>
              <span style={{ fontSize: 22, fontWeight: 700, fontFamily: MONO, color: T.labelPrimary, lineHeight: 1 }}>{item.importance}</span>
              <span style={{ fontSize: 11, color: T.labelTertiary }}>/100</span>
            </span>
          </div>
          <input
            type="range"
            min={0}
            max={100}
            step={1}
            value={item.importance}
            onChange={(e) => { onImportance(Number(e.target.value)) }}
            aria-label="重要度"
            style={{ width: '100%', height: 22, margin: 0, accentColor: T.brandAccent, cursor: 'pointer' }}
          />
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: T.labelTertiary, fontFamily: MONO }}>
            <span>0</span>
            <span>50 · 常规</span>
            <span>100 · 核心约束</span>
          </div>
        </div>
        <div style={dividerStyle} />

        {/* section-retention */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <span style={{ fontSize: 11.5, fontWeight: 600, color: T.labelSecondary }}>留存周期</span>
          <div style={{ display: 'flex', gap: 3, padding: 3, background: T.glass2, border: `1px solid ${T.border}`, borderRadius: 9, boxSizing: 'border-box' }}>
            {retentionOptions.map(r => {
              const active = item.retention === r
              return (
                <button
                  key={r}
                  type="button"
                  onClick={() => { onRetention(r) }}
                  style={{
                    flex: 1, height: 30, borderRadius: 6, cursor: 'pointer', fontFamily: FONT, fontSize: 12.5,
                    fontWeight: active ? 600 : 400,
                    background: active ? T.brandBg : 'transparent',
                    border: active ? `1px solid ${T.brandAccent}` : '1px solid transparent',
                    color: active ? T.brandAccent : T.labelSecondary,
                  }}
                >
                  {retentionText[r]}
                </button>
              )
            })}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '10px 12px', background: T.glass2, borderRadius: 8, boxSizing: 'border-box' }}>
            <span style={{ fontSize: 12.5, fontWeight: 500, color: T.labelPrimary }}>写入 → {dest.dest} · 该 Agent</span>
            <span style={{ fontSize: 11.5, color: T.labelTertiary, lineHeight: 1.5 }}>{RETENTION_NOTE[effective]}</span>
            {upgraded && (
              <span style={{ fontSize: 11, color: T.warn, lineHeight: 1.5 }}>
                你选了{retentionText[item.retention]}，但实际写入的是{retentionText[effective]}（短期档至少进长期外壳以防过早过期）
              </span>
            )}
          </div>
        </div>
        <div style={dividerStyle} />

        {/* section-rewrite */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {!rewriting ? (
            <>
              <button
                type="button"
                onClick={onStartRewrite}
                style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '10px 12px', borderRadius: 8, border: `1px solid ${T.border}`, background: T.glass2, cursor: 'pointer', boxSizing: 'border-box' }}
              >
                <span style={{ display: 'inline-flex', color: T.labelSecondary }}><PencilGlyph size={12} /></span>
                <span style={{ fontSize: 13, fontWeight: 500, color: T.labelPrimary, fontFamily: FONT }}>改写这条</span>
                <span style={{ flex: 1 }} />
                <span style={{ fontSize: 11, color: T.labelTertiary }}>{rewritten ? '已改写 · 再次编辑' : '编辑措辞'}</span>
                <ChevronRightGlyph size={12} />
              </button>
              <span style={{ fontSize: 11.5, color: T.labelTertiary }}>改写后保留原文以防改坏</span>
            </>
          ) : (
            <>
              <textarea
                value={draft}
                onChange={(e) => { setDraft(e.target.value) }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setDraft(item.fact); onEndRewrite() }
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); saveRewrite() }
                }}
                autoFocus
                rows={4}
                aria-label="改写事实"
                style={{
                  width: '100%', boxSizing: 'border-box', padding: '10px 12px', borderRadius: 8,
                  border: `1px solid ${T.brandAccent}`, background: T.bgBase, color: T.labelPrimary,
                  fontFamily: FONT, fontSize: 13.5, lineHeight: 1.5, resize: 'vertical',
                }}
              />
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 11, color: T.labelTertiary, flex: 1 }}>改写后保留原文以便还原</span>
                <button type="button" onClick={() => { setDraft(item.fact); onEndRewrite() }} style={{ ...ghostButtonStyle, fontSize: 11.5 }}>取消</button>
                <button
                  type="button"
                  onClick={saveRewrite}
                  disabled={!canSave}
                  style={{
                    padding: '5px 12px', borderRadius: 7, border: 0, background: T.brand, color: T.labelOnBrand,
                    fontFamily: FONT, fontSize: 11.5, fontWeight: 600, cursor: canSave ? 'pointer' : 'not-allowed', opacity: canSave ? 1 : 0.45,
                  }}
                >
                  保存改写
                </button>
              </div>
            </>
          )}
        </div>
        <div style={dividerStyle} />

        {/* section-preview（真实可推导：写入后的记忆行） */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: T.labelSecondary }}>写入后这样显示</span>
            <span style={{ flex: 1 }} />
            <span style={{ fontSize: 11, color: T.brandAccent }}>{dest.dest} · {dest.label}</span>
          </div>
          <div style={{ padding: '8px 10px', borderRadius: 8, background: T.glass2, borderLeft: `2px solid ${T.brandAccent}`, fontSize: 11.5, color: T.labelPrimary, lineHeight: 1.5, wordBreak: 'break-word' }}>
            - {item.fact}（CAND-{ordinal} · {dest.label}）
          </div>
        </div>
      </div>

      {/* loupe-footer-decision */}
      <div style={dividerStyle} />
      <div style={{ flex: 'none', display: 'flex', flexDirection: 'column', gap: 10, padding: '14px 20px 18px', background: T.glass2, boxSizing: 'border-box' }}>
        <button
          type="button"
          onClick={() => { onDecide('keep') }}
          style={{
            display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, width: '100%', height: 40, borderRadius: 8,
            border: 0, background: T.brand, color: T.labelOnBrand, fontFamily: FONT, fontSize: 13.5, fontWeight: 600, cursor: 'pointer',
          }}
        >
          <span>保留</span>
          <Kbd label="P" inverse />
        </button>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            onClick={() => { onDecide('hold') }}
            style={{
              flex: 1, height: 36, borderRadius: 8, border: `1px solid ${T.border}`, background: T.glass3,
              color: T.labelPrimary, fontFamily: FONT, fontSize: 13, fontWeight: 500, cursor: 'pointer',
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 7,
            }}
          >
            <span>待定</span>
            <Kbd label="?" />
          </button>
          <button
            type="button"
            onClick={() => { onDecide('discard') }}
            style={{
              flex: 1, height: 36, borderRadius: 8, border: `1px solid ${T.error}`, background: T.errorTint,
              color: T.error, fontFamily: FONT, fontSize: 13, fontWeight: 600, cursor: 'pointer',
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 7,
            }}
          >
            <span>舍弃</span>
            <Kbd label="X" />
          </button>
        </div>
        <span style={{ fontSize: 11, color: T.labelTertiary, textAlign: 'center' }}>保留 = 进入待写入队列</span>
      </div>
    </div>
  )
}

/* ── 居中提示（加载/过期/失败/空） ── */

function CenteredNote({ text }: { readonly text: string }): ReactNode {
  return (
    <div style={{ fontSize: 13, color: T.labelSecondary, fontFamily: FONT, textAlign: 'center', lineHeight: 1.6 }}>
      {text}
    </div>
  )
}

const ghostButtonStyle: CSSProperties = {
  padding: '5px 10px',
  borderRadius: 8,
  border: `1px solid ${T.border}`,
  background: T.glass2,
  color: T.labelSecondary,
  fontFamily: FONT,
  fontSize: 11.5,
  cursor: 'pointer',
}
