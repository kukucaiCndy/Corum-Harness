/**
 * LightTable —— 取片台（接触印相 + 放大镜 + 取材盘）。
 *
 * ## 交互骨架（2026-12-12，用户定调「设计稿只是参考，不一定要一致」）
 *
 * 三段主交互：
 *   ① **接触印相**（主区网格）：单击选中、就地标记（P/?/X 或底部三按钮）、空格循环三态；
 *   ② **放大镜**（右侧）：选中即同步；重要度滑轨、留存四档、改写都在这里定，不回网格；
 *   ③ **取材盘**（底部）：保留项按留存自动分档，写入只提交保留项。
 *
 * 键盘全流程可完成（设计稿 ⑥）：方向键 / J K 移动选中，P 保留、? 待定、X 舍弃、
 * Space 循环、Enter 跳下一条未定、⌘Z 撤销、⌘↵ 写入、Esc 退出。
 *
 * ## 字段缺口如实降级（不伪造行为）
 *
 * 底座 `DistillCandidate` 只有 `id / fact / importance / retention / state` 五个字段。
 * 设计稿里的「原文引述 / 为什么 / 实体链 / 命中次数 / 底片信息 / 相似记忆」**底座没有**
 * ⇒ 这些段**整段不渲染**（不显示假数据、不显示空占位）。
 *
 * 「生效范围：永久档全 Agent 可见」底座**不成立**（`searchFacts` 严格按 agentId 隔离），
 * 故本组件**不显示该段**，避免承诺做不到的事。
 *
 * ## 落点命名
 *
 * 永久 → 中心球；长期 → 长期外壳；短期 → 短期外壳；临时 → 临时外壳
 * （2026-12-12 用户裁定，与 `MemorySpace` 的星环标签统一）。
 *
 * @module @corum/corum-memory/client/LightTable
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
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
  gridColumns,
  isNarrow,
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
  /** 不透明底（窄态抽屉用；壳的 `--dsw-alias-bg-base` 深浅双值均不透明）。 */
  bgBase: 'var(--dsw-alias-bg-base, #0D0817)',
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

/** 网格列数（设计稿 2.4：宽态 2 列；窄态由 `narrow` 切 1 列）。 */
const COLUMNS = 2



/** 运行态轮询间隔（毫秒）。 */
const POLL_INTERVAL_MS = 2000

/** 决定 → 圆点/徽标颜色。 */
function decisionColor(d: Decision): { readonly fg: string; readonly bg: string } {
  switch (d) {
    case 'keep': return { fg: T.success, bg: T.successBg }
    case 'hold': return { fg: T.warn, bg: T.warnBg }
    case 'discard': return { fg: T.error, bg: T.errorTint }
    case 'none': return { fg: T.labelDimmed, bg: 'transparent' }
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

/** 进度点颜色（设计稿 2.5：颜色 = 决定）。 */
function progressDotColor(d: Decision): string {
  switch (d) {
    case 'keep': return T.brandAccent
    case 'hold': return T.warn
    case 'discard': return T.labelDimmed
    case 'none': return T.border
  }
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
  /** 撤销栈（设计稿 2.3：可连续撤销、跨印相）。 */
  const [undoStack, setUndoStack] = useState<UndoStep[]>([])
  /**
   * 放大镜是否展开（✕ 只收起放大镜，不清空选择与决定 —— 设计稿 3.1）。
   *
   * ⚠️ 窄态下默认**收起**：抽屉是覆盖式的，默认展开会盖住印相（2026-12-13 实测
   * 截图坐实）。设计稿 5.5 的语义是「点印相滑出」—— 用户主动点才出现。
   * 宽态常驻占位，默认展开。
   */
  const [loupeOpen, setLoupeOpen] = useState(true)
  /** 窄态判定后是否已应用过默认收起（只做一次，避免用户手动展开后又被收起）。 */
  const narrowDefaultApplied = useRef(false)
  /** 改写中（放大镜事实区变输入框）。 */
  const [rewriting, setRewriting] = useState(false)
  /**
   * 容器宽度（px）。**决定窄态**（设计稿 5.5）：
   * 宽态 → 印相 2 列 + 放大镜常驻；窄态 → 印相 1 列 + 放大镜**覆盖式抽屉**。
   *
   * ⚠️ 2026-12-13 实测：取片台挂在右栏分栏（818px），而放大镜固定 340px 常驻
   * ⇒ 印相网格只剩 426px ⇒ 单张卡片 206px（竖条）。必须按容器宽度切换。
   */
  const [containerWidth, setContainerWidth] = useState(0)

  const [submitting, setSubmitting] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [result, setResult] = useState<{ readonly written: number; readonly failed: number } | null>(null)

  const pollRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined)
  const jobIdRef = useRef(jobId)
  jobIdRef.current = jobId
  /** 容器 ref（键盘事件挂在容器上，避免抢全局焦点）。 */
  const rootRef = useRef<HTMLDivElement>(null)

  /** 可见列表（排序 + 过滤；**不改任何决定**）。 */
  const visible = useMemo(() => {
    const sorted = sortPrints(prints, sortMode)
    return onlyUndecided ? filterUndecided(sorted) : sorted
  }, [prints, sortMode, onlyUndecided])

  const progress = useMemo(() => countDecided(prints), [prints])
  const tray = useMemo(() => buildTray(prints), [prints])
  const keptCount = useMemo(() => trayCount(prints), [prints])

  /** 选中的印相（可见列表越界时回落最后一条 —— 设计稿 2.4「过滤掉选中的印相时放大镜保留最后一条」）。 */
  const current = visible.length === 0 ? null : visible[Math.min(selected, visible.length - 1)] ?? null

  /**
   * 窄态判据（设计稿 5.5：主栏 720 时印相 1 列 + 放大镜抽屉）。
   *
   * 阈值取 `Loupe 340 + 最小可读印相 300 + padding/gap 52 ≈ 692`，取 700：
   * 低于它时两列印相会窄到读不了（实测 206px），必须切 1 列 + 抽屉。
   */
  const narrow = isNarrow(containerWidth)
  /** 网格列数：宽态 2 列，窄态 1 列。 */
  const columns = gridColumns(narrow)

  // 首次判定为窄态时收起放大镜（抽屉覆盖印相，默认不该挡住内容）。
  useEffect(() => {
    if (!narrow || narrowDefaultApplied.current) return
    narrowDefaultApplied.current = true
    setLoupeOpen(false)
  }, [narrow])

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

  /** running 时轮询（done 后停）。 */
  useEffect(() => {
    if (job === null || job.status !== 'running') {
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

  /** 改写当前条（不改决定 —— 设计稿 3.2）。 */
  const rewrite = useCallback((id: string, fact: string): void => {
    setPrints((prev) => {
      const target = prev.find(p => p.id === id)
      if (target !== undefined && target.fact !== fact) {
        pushUndo({ id, field: 'fact', before: target.fact, after: fact })
      }
      return rewritePrint(prev, id, fact)
    })
  }, [pushUndo])

  /** 改留存（改落点；不改决定 —— 设计稿 3.3）。 */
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

  /** 写入保留项（只提交 keep —— 设计稿 4.4）。 */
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

  /** 全部丢弃（二次确认后；不可恢复 —— 设计稿 4.3）。 */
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

  /** 键盘（设计稿 ⑥）：容器内生效，不抢全局。 */
  const onKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>): void => {
    // 改写中：输入框自己处理，只放行 Esc / ⌘↵。
    if (rewriting) {
      if (e.key === 'Escape') { e.preventDefault(); setRewriting(false) }
      return
    }
    if (current === null) return
    const mod = e.metaKey || e.ctrlKey
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); return }
    if (mod && e.key === 'Enter') { e.preventDefault(); void commit(); return }
    switch (e.key) {
      // 步长用**当前列数**：窄态 1 列时上下键就是 ±1（否则会跳过看不见的格子）。
      case 'ArrowLeft': e.preventDefault(); setSelected(s => moveSelection(s, visible.length, columns, -1)); break
      case 'ArrowRight': e.preventDefault(); setSelected(s => moveSelection(s, visible.length, columns, 1)); break
      case 'ArrowUp': e.preventDefault(); setSelected(s => moveSelection(s, visible.length, columns, -columns)); break
      case 'ArrowDown': e.preventDefault(); setSelected(s => moveSelection(s, visible.length, columns, columns)); break
      case 'j': case 'J': e.preventDefault(); setSelected(s => moveSelection(s, visible.length, columns, columns)); break
      case 'k': case 'K': e.preventDefault(); setSelected(s => moveSelection(s, visible.length, columns, -columns)); break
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
      case 'Escape': e.preventDefault(); close(); break
      default: break
    }
  }, [rewriting, current, visible, selected, columns, undo, commit, setDecision, close])

  /** 挂载时聚焦容器（键盘立即可用）。 */
  useEffect(() => { rootRef.current?.focus() }, [])

  /**
   * 观察**实际可用宽度**（ResizeObserver）→ 决定窄态。
   *
   * ⚠️ 两个坑（2026-12-13 实测）：
   * 1. **不能测 rootRef 自己**：容器由外层 `position: absolute` 的分栏 cell 定宽，
   *    早期渲染分支（加载/空态）时 rootRef 还没挂上，`useEffect(..., [])` 跑一次
   *    就固定了 ⇒ 量到 0 ⇒ 窄态永不生效。
   * 2. **不能用 `window.innerWidth`**：取片台常挂在分栏右栏，窗口 1728px 时
   *    容器只有 818px。
   *
   * 故：观察 **bodyRef（主体行）** —— 它在主界面分支才挂载，且宽度就是网格可用宽。
   */
  const bodyRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = bodyRef.current
    if (el === null) return undefined
    setContainerWidth(el.getBoundingClientRect().width)
    if (typeof ResizeObserver === 'undefined') return undefined
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width
      if (typeof w === 'number') setContainerWidth(w)
    })
    ro.observe(el)
    return () => { ro.disconnect() }
  })


  // ── 渲染分支 ──

  if (loading && job === null && !expired) {
    return <Frame><CenteredNote text="加载中…" /></Frame>
  }

  if (expired && job === null) {
    return (
      <Frame>
        <CenteredNote text="任务已过期或不存在" />
        {pendingJobs.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '0 20px 20px' }}>
            <span style={{ fontFamily: FONT, fontSize: 11, color: T.labelTertiary }}>其他待取舍任务：</span>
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
      </Frame>
    )
  }

  if (job === null) {
    return <Frame><CenteredNote text={error ?? '读取候选失败'} /></Frame>
  }

  if (job.status === 'running') {
    return <Frame><CenteredNote text={`${job.phase || '提取中'}…`} /></Frame>
  }

  if (prints.length === 0) {
    return (
      <Frame>
        <CenteredNote text="这一轮没有可沉淀的记忆" />
        <div style={{ display: 'flex', justifyContent: 'center', paddingBottom: 20 }}>
          <button type="button" onClick={close} style={ghostButtonStyle}>回到会话</button>
        </div>
      </Frame>
    )
  }

  return (
    <div
      ref={rootRef}
      tabIndex={0}
      onKeyDown={onKeyDown}
      data-light-table=""
      style={{
        display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, outline: 'none',
        fontFamily: FONT, color: T.labelPrimary,
      }}
    >
      {/* ── 档案头 ── */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '14px 20px 10px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 15, fontWeight: 600 }}>记忆归档</span>
          <span style={{ ...chipStyle, background: T.glass2, color: T.labelSecondary, fontFamily: MONO }}>第 {job.factCount} 条候选</span>
          <span style={{ flex: 1 }} />
          <span style={{ fontFamily: MONO, fontSize: 11, color: T.labelSecondary }}>已定 {progress.decided} / {progress.total}</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }} aria-label={`已定 ${progress.decided} / ${progress.total}`}>
            {prints.map(p => (
              <span key={p.id} style={{ width: 14, height: 4, borderRadius: 2, background: progressDotColor(p.decision) }} />
            ))}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 10.5, color: T.labelTertiary, flex: 1 }}>
            印相按重要度排序，选中一张到右侧放大镜细看
          </span>
          <button type="button" onClick={() => setSortMode(m => (m === 'importance' ? 'retention' : 'importance'))} style={ghostButtonStyle}>
            {sortMode === 'importance' ? '按重要度' : '按留存'}
          </button>
          <button type="button" onClick={() => setOnlyUndecided(v => !v)} style={{ ...ghostButtonStyle, ...(onlyUndecided ? { color: T.brandAccent } : {}) }}>
            只看未定
          </button>
          <button type="button" onClick={close} style={{ ...ghostButtonStyle, color: T.error }}>放弃取舍并返回</button>
        </div>
      </div>

      {error !== null && (
        <div style={{ margin: '0 20px 8px', padding: '8px 10px', borderRadius: 8, background: T.errorTint, color: T.error, fontSize: 11 }}>
          {error}
        </div>
      )}

      {/* ── 主体：印相网格 + 放大镜（窄态：放大镜改覆盖式抽屉，不挤占网格宽度）── */}
      <div ref={bodyRef} style={{ display: 'flex', flex: 1, minHeight: 0, gap: 12, padding: '0 20px', position: 'relative' }}>
        {/* 接触印相 */}
        <div style={{ flex: 1, minWidth: 0, overflowY: 'auto', display: 'grid', gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gap: 12, alignContent: 'start' }}>
          {visible.map((p, i) => (
            <PrintCard
              key={p.id}
              item={p}
              index={i}
              selected={i === Math.min(selected, visible.length - 1)}
              onSelect={() => { setSelected(i); if (narrow) setLoupeOpen(true) }}
              onDecide={(d) => setDecision(p.id, d, true)}
              onRewrite={() => { setSelected(i); setRewriting(true); if (narrow) setLoupeOpen(true) }}
            />
          ))}
          {visible.length === 0 && (
            <div style={{ gridColumn: `span ${columns}`, padding: 24, textAlign: 'center', fontSize: 11, color: T.labelTertiary }}>
              没有未定的印相了
            </div>
          )}
        </div>

        {/* 放大镜：宽态常驻占位；窄态覆盖式抽屉（设计稿 5.5：点印相滑出，关掉回原位置）。 */}
        {loupeOpen && current !== null && (
          <div
            data-loupe-host=""
            data-narrow={narrow || undefined}
            style={narrow
              ? { position: 'absolute', top: 0, right: 20, bottom: 0, zIndex: 2, display: 'flex' }
              : { display: 'flex', flex: 'none' }}
          >
            <Loupe
              item={current}
              index={Math.min(selected, visible.length - 1)}
              total={visible.length}
              rewriting={rewriting}
              opaque={narrow}
              onClose={() => setLoupeOpen(false)}
              onRewrite={rewrite}
              onStartRewrite={() => setRewriting(true)}
              onEndRewrite={() => setRewriting(false)}
              onRetention={(r) => setRetention(current.id, r)}
              onImportance={(n) => setImportance(current.id, n)}
              onDecide={(d) => setDecision(current.id, d, true)}
            />
          </div>
        )}
        {!loupeOpen && (
          <button type="button" onClick={() => setLoupeOpen(true)} style={{ ...ghostButtonStyle, alignSelf: 'flex-start' }}>
            展开放大镜
          </button>
        )}
      </div>
      {/* ── 取材盘 ── */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '12px 20px 16px', borderTop: `1px solid ${T.border}`, marginTop: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span style={{ fontSize: 11, fontWeight: 600, color: T.brandAccent }}>取材盘 · 入列 {keptCount}</span>
          <span style={{ fontSize: 10.5, color: T.labelTertiary, flex: 1 }}>保留的候选按留存档自动分档，写入时各归各位</span>
        </div>
        {tray.map(shelf => (
          <div key={shelf.retention} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, width: 128, flex: 'none' }}>
              <span style={{ ...chipStyle, ...retentionColor(shelf.retention) }}>{shelf.label}</span>
              <span style={{ fontSize: 10, color: T.labelTertiary }}>→</span>
              <span style={{ fontSize: 10.5, color: T.labelSecondary }}>{shelf.dest}</span>
            </div>
            <div style={{ display: 'flex', flex: 1, minWidth: 0, gap: 8, flexWrap: 'wrap' }}>
              {shelf.items.length === 0
                ? <span style={{ fontSize: 10, color: T.labelTertiary }}>本次没有保留的候选 · 空档不写入</span>
                : shelf.items.map(it => (
                  <span key={it.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%', padding: '6px 10px', borderRadius: 8, background: T.glass1, border: `1px solid ${T.border}` }}>
                    <span style={{ width: 5, height: 5, borderRadius: '50%', background: retentionColor(it.retention).fg, flex: 'none' }} />
                    <span style={{ fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.fact}</span>
                    <button
                      type="button"
                      onClick={() => setDecision(it.id, 'none', false)}
                      title="取消保留（回到未定，不是删除候选）"
                      style={{ border: 0, background: 'transparent', color: T.labelTertiary, cursor: 'pointer', padding: 0, fontSize: 11, lineHeight: 1 }}
                    >✕</button>
                  </span>
                ))}
            </div>
          </div>
        ))}

        {/* 操作条 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, paddingTop: 6 }}>
          {confirmDiscard ? (
            <>
              <span style={{ fontSize: 11.5, color: T.error, fontWeight: 600 }}>确定丢弃 {keptCount} 条已保留的候选？丢弃后不可恢复</span>
              <button type="button" onClick={() => setConfirmDiscard(false)} style={ghostButtonStyle}>取消</button>
              <button type="button" onClick={() => void discardAll()} disabled={submitting} style={{ ...ghostButtonStyle, color: T.error, borderColor: T.error }}>确认丢弃</button>
            </>
          ) : (
            <button type="button" onClick={() => setConfirmDiscard(true)} disabled={submitting} style={{ ...ghostButtonStyle, color: T.error }}>全部丢弃</button>
          )}
          <span style={{ flex: 1 }} />
          <span style={{ fontSize: 10, color: T.labelTertiary }}>写入后可回溯 · 失败项单独重试</span>
          <button
            type="button"
            onClick={() => void commit()}
            disabled={submitting || keptCount === 0}
            title={keptCount === 0 ? '还没有保留任何候选' : undefined}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 7, padding: '9px 16px', borderRadius: 9, border: 0,
              background: T.brand, color: T.labelOnBrand, fontFamily: FONT, fontSize: 12.5, fontWeight: 600,
              cursor: submitting || keptCount === 0 ? 'not-allowed' : 'pointer',
              opacity: submitting || keptCount === 0 ? 0.5 : 1,
            }}
          >
            {submitting ? '写入中…' : `写入 ${keptCount} 条记忆`}
          </button>
        </div>

        {result !== null && (
          <div style={{ fontSize: 11, color: result.failed > 0 ? T.warn : T.success }}>
            写入 {result.written} 条{result.failed > 0 ? ` · 失败 ${result.failed} 条（可单独重试）` : ''}
          </div>
        )}
      </div>
    </div>
  )
}

/* ── 子组件 ─────────────────────────────────────────────────────────── */

const chipStyle: CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 4, padding: '1px 6px', borderRadius: 5,
  fontSize: 9.5, fontWeight: 600, fontFamily: FONT, flex: 'none',
}

const ghostButtonStyle: CSSProperties = {
  border: `1px solid ${T.border}`, background: 'transparent', color: T.labelSecondary,
  borderRadius: 6, padding: '4px 8px', fontFamily: FONT, fontSize: 11, cursor: 'pointer',
}

/** 面板外框。 */
function Frame({ children }: { readonly children: ReactNode }): ReactNode {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, fontFamily: FONT, color: T.labelPrimary }}>
      {children}
    </div>
  )
}

/** 居中提示（空态 / 加载 / 失败）。 */
function CenteredNote({ text }: { readonly text: string }): ReactNode {
  return (
    <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, fontSize: 12, color: T.labelSecondary, textAlign: 'center' }}>
      {text}
    </div>
  )
}

/** 一张印相。 */
function PrintCard(props: {
  readonly item: PrintItem
  readonly index: number
  readonly selected: boolean
  readonly onSelect: () => void
  readonly onDecide: (d: Decision) => void
  readonly onRewrite: () => void
}): ReactNode {
  const { item, index, selected, onSelect, onDecide, onRewrite } = props
  const dc = decisionColor(item.decision)
  const rc = retentionColor(item.retention)
  return (
    <div
      onClick={onSelect}
      data-print-card={item.id}
      data-selected={selected || undefined}
      data-decision={item.decision}
      style={{
        display: 'flex', flexDirection: 'column', gap: 8, padding: 12, borderRadius: 12, boxSizing: 'border-box',
        background: T.glass1,
        border: `1px solid ${selected ? T.brandAccent : T.border}`,
        // 选中 = 品牌色描边 + 提亮一格（设计稿 2.1）；舍弃 = 降饱和仍可读（2.2）。
        opacity: item.decision === 'discard' ? 0.62 : 1,
        cursor: 'pointer',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ fontFamily: MONO, fontSize: 10.5, color: T.labelTertiary }}>{String(index + 1).padStart(2, '0')}</span>
        <span style={{ flex: 1 }} />
        {item.decision !== 'none' && (
          <span style={{ ...chipStyle, color: dc.fg, background: dc.bg }}>
            <span style={{ width: 5, height: 5, borderRadius: '50%', background: dc.fg }} />
            {DECISION_LABEL[item.decision]}
          </span>
        )}
        <span style={{ fontFamily: MONO, fontSize: 10.5, color: T.labelSecondary }}>{item.importance}</span>
      </div>
      <span style={{
        fontSize: 14, color: T.labelPrimary, lineHeight: 1.4,
        textDecoration: item.decision === 'discard' ? 'line-through' : 'none',
      }}>{item.fact}</span>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ ...chipStyle, color: rc.fg, background: rc.bg }}>{RETENTION_DEST[item.retention].label}</span>
        {isRewritten(item) && <span style={{ ...chipStyle, color: T.labelTertiary, background: T.glass2 }}>已改写</span>}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 2 }} onClick={(e) => { e.stopPropagation() }}>
        {(['keep', 'hold', 'discard'] as const).map(d => (
          <button
            key={d}
            type="button"
            onClick={() => onDecide(d)}
            style={{
              border: 0, background: item.decision === d ? decisionColor(d).bg : 'transparent',
              color: item.decision === d ? decisionColor(d).fg : T.labelTertiary,
              borderRadius: 6, padding: '3px 7px', fontFamily: FONT, fontSize: 10, cursor: 'pointer',
            }}
          >{DECISION_LABEL[d]}</button>
        ))}
        <span style={{ flex: 1 }} />
        <button
          type="button"
          onClick={onRewrite}
          title="改写这条"
          style={{ border: 0, background: 'transparent', color: T.labelTertiary, cursor: 'pointer', padding: '3px 5px', fontSize: 10, fontFamily: FONT }}
        >改写</button>
      </div>
    </div>
  )
}

/** 放大镜（单条细看）。 */
function Loupe(props: {
  readonly item: PrintItem
  readonly index: number
  readonly total: number
  readonly rewriting: boolean
  /** 覆盖式抽屉（窄态）：用不透明底，避免透出下面的印相文字。 */
  readonly opaque: boolean
  readonly onClose: () => void
  readonly onRewrite: (id: string, fact: string) => void
  readonly onStartRewrite: () => void
  readonly onEndRewrite: () => void
  readonly onRetention: (r: Retention) => void
  readonly onImportance: (n: number) => void
  readonly onDecide: (d: Decision) => void
}): ReactNode {
  const { item, index, total, rewriting, opaque, onClose, onRewrite, onStartRewrite, onEndRewrite, onRetention, onImportance, onDecide } = props
  const [draft, setDraft] = useState(item.fact)
  useEffect(() => { setDraft(item.fact) }, [item.id, item.fact])

  return (
    <div
      data-loupe=""
      style={{
        width: 340, flex: 'none', display: 'flex', flexDirection: 'column', gap: 14, padding: '14px 16px',
        borderRadius: 14, border: `1px solid ${T.border}`, overflowY: 'auto',
        // 窄态抽屉叠在印相上 ⇒ 必须**不透明**（glass-1 只有 62% 会透出下面的文字，
        // 2026-12-13 截图坐实）。宽态常驻在空白处，用玻璃即可。
        background: opaque ? T.bgBase : T.glass1,
      }}
    >
      {/* 头 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>放大镜</span>
        <span style={{ ...chipStyle, background: T.glass2, color: T.labelSecondary }}>{index + 1} / {total}</span>
        <span style={{ flex: 1 }} />
        <button type="button" onClick={onClose} title="收起放大镜（不清空选择与决定）" style={{ border: 0, background: 'transparent', color: T.labelTertiary, cursor: 'pointer', fontSize: 13 }}>✕</button>
      </div>

      {/* 事实 */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <span style={{ ...chipStyle, color: T.brandAccent, background: T.brandBg, alignSelf: 'flex-start' }}>待裁决 · 事实候选</span>
        {rewriting ? (
          <>
            <textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={4}
              autoFocus
              style={{
                width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 8,
                border: `1px solid ${T.brandAccent}`, background: T.glass2, color: T.labelPrimary,
                fontFamily: FONT, fontSize: 13, resize: 'vertical',
              }}
            />
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 10.5, color: T.labelTertiary, flex: 1 }}>原文保留可还原</span>
              <button type="button" onClick={() => { onRewrite(item.id, draft); onEndRewrite() }} style={ghostButtonStyle}>保存</button>
              <button type="button" onClick={() => { setDraft(item.fact); onEndRewrite() }} style={ghostButtonStyle}>取消</button>
            </div>
          </>
        ) : (
          <>
            <span style={{ fontSize: 16, fontWeight: 600, lineHeight: 1.4 }}>{item.fact}</span>
            {isRewritten(item) && (
              <span style={{ fontSize: 11, color: T.labelTertiary }}>原文 · {item.originalFact}</span>
            )}
            <button type="button" onClick={onStartRewrite} style={{ ...ghostButtonStyle, alignSelf: 'flex-start' }}>改写这条（E）</button>
          </>
        )}
      </div>

      <div style={{ height: 1, background: T.border }} />

      {/* 重要度 */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span style={{ fontSize: 11.5, fontWeight: 600, color: T.labelSecondary }}>重要度</span>
          <span style={{ fontFamily: MONO, fontSize: 18, fontWeight: 700 }}>{item.importance}<span style={{ fontSize: 11, fontWeight: 400, color: T.labelTertiary }}>/100</span></span>
        </div>
        <input
          type="range"
          min={0}
          max={100}
          value={item.importance}
          onChange={(e) => onImportance(Number(e.target.value))}
          aria-label="重要度"
          style={{ width: '100%' }}
        />
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: T.labelTertiary }}>
          <span>0</span><span>50 · 常规</span><span>100 · 核心约束</span>
        </div>
      </div>

      <div style={{ height: 1, background: T.border }} />

      {/* 留存 */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <span style={{ fontSize: 11.5, fontWeight: 600, color: T.labelSecondary }}>留存周期</span>
        <div style={{ display: 'flex', gap: 3, padding: 3, borderRadius: 9, background: T.glass2, border: `1px solid ${T.border}` }}>
          {(['permanent', 'long', 'short', 'temporary'] as const).map(r => {
            const active = item.retention === r
            return (
              <button
                key={r}
                type="button"
                onClick={() => onRetention(r)}
                style={{
                  flex: 1, height: 30, borderRadius: 6, cursor: 'pointer', fontFamily: FONT, fontSize: 12.5,
                  fontWeight: active ? 600 : 400,
                  border: active ? `1px solid ${T.brandAccent}` : '0',
                  background: active ? T.brandBg : 'transparent',
                  color: active ? T.brandAccent : T.labelSecondary,
                }}
              >{RETENTION_DEST[r].label}</button>
            )
          })}
        </div>
        {/* 落点按「实际会落库的档」显示（底座 author='user' ⇒ 至少 long，见 effectiveRetention）。 */}
        <span style={{ fontSize: 12, color: T.labelPrimary }}>写入 → {RETENTION_DEST[effectiveRetention(item.retention)].dest}</span>
        {retentionUpgradedTo(item.retention) !== null && (
          <span style={{ fontSize: 10.5, color: T.labelTertiary }}>
            你选了「{RETENTION_DEST[item.retention].label}」，但用户确认的记忆至少落「长期」—— 实际写入 {RETENTION_DEST[effectiveRetention(item.retention)].dest}。
          </span>
        )}
      </div>

      <div style={{ height: 1, background: T.border }} />

      {/* 决定 */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <button
          type="button"
          onClick={() => onDecide('keep')}
          style={{
            height: 40, borderRadius: 8, border: 0, background: T.brand, color: T.labelOnBrand,
            fontFamily: FONT, fontSize: 13.5, fontWeight: 600, cursor: 'pointer',
          }}
        >保留（P）</button>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" onClick={() => onDecide('hold')} style={{ flex: 1, height: 36, borderRadius: 8, border: `1px solid ${T.border}`, background: T.glass3, color: T.labelPrimary, fontFamily: FONT, fontSize: 13, cursor: 'pointer' }}>待定（?）</button>
          <button type="button" onClick={() => onDecide('discard')} style={{ flex: 1, height: 36, borderRadius: 8, border: `1px solid ${T.error}`, background: T.errorTint, color: T.error, fontFamily: FONT, fontSize: 13, cursor: 'pointer' }}>舍弃（X）</button>
        </div>
        <span style={{ fontSize: 11, color: T.labelTertiary, textAlign: 'center' }}>保留 = 进入待写入队列</span>
      </div>
    </div>
  )
}
