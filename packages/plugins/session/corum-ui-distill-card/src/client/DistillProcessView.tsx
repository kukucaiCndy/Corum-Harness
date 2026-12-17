/**
 * DistillProcessView —— 「经验提炼会话」的过程展示 + 停止入口。
 *
 * ## 为什么是一个新会话（用户定调）
 *
 * 旧实现：侧栏「提炼经验」→ 打开右栏取片台 → 运行中只有一行 `job.phase` 文本
 * （不展示模型、不展示过程、也没有停止按钮）。用户 2026-12 反馈：「一行字占用
 * 右侧有点不值得，我希望是一个新的 session 展示过程，让用户随时能够停止，
 * 停止后可以将已经提炼的放在取片台」。
 *
 * 新实现：host 在 `distillStart` 时新建一个 live Session（id `corum-distill-…`），
 * 侧栏出现一条「经验提炼」会话；本组件注册为 `conversation.view`（id `distill`）
 * 展示：
 *   - 用的是哪个模型（`job.model`）
 *   - 逐轮进度（`round / totalRounds`）与已沉淀事实（`factsSoFar` + `facts` 预览）
 *   - 「停止提炼」按钮（`corumAgent/distillCancel`）——随时可停
 *   - 停止 / 完成后的「打开取片台取舍」入口（`layout.openDistillArchive`）
 *
 * 停止后 host 会把已提炼的 carry 事实落成 pending 候选（见 memory-distill.ts
 * `finalizeCancelledJob`），本组件在停止收尾后自动打开取片台（有候选时）。
 *
 * @module @corum/corum-ui-distill-card/client/DistillProcessView
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { ArrowRight, Sparkles, Square } from 'lucide-react'
import type { DistillArchiveCapableLayout, DistillProcessJob } from './contract.ts'
import { distillJobIdOf } from './contract.ts'
import css from './DistillProcessView.module.css'

/** 过程轮询间隔（毫秒）：运行中高频（看进度），停后停止。 */
const POLL_INTERVAL_MS = 900

/** 本包 makeCall 构造的 RPC 调用面（窄化，不引实现包）。 */
export type DistillProcessCall = <T>(service: string, method: string, args: Record<string, unknown>) => Promise<T>

/** DistillProcessView 的 props。 */
export interface DistillProcessViewProps {
  /** 提炼会话 id（`corum-distill-…`；由宿主会话作用域下发）。 */
  readonly sessionId: string
  /** RPC 调用面（corum-ui-distill-card 的 makeCall）。 */
  readonly call: DistillProcessCall
  /** 记忆归档能力面（能力探测；缺失时按钮退化）。 */
  readonly layout: DistillArchiveCapableLayout | undefined
}

/** 状态 → 徽标文案。 */
function statusLabel(job: DistillProcessJob | null | undefined): string {
  if (job === undefined) return '加载中'
  if (job === null) return '已过期'
  if (job.stopping === true) return '正在停止'
  switch (job.status) {
    case 'running': return '提炼中'
    case 'done': return '提炼完成'
    case 'cancelled': return '已停止'
    case 'error': return '提炼失败'
  }
}

/** 状态 → 徽标 class。 */
function statusClass(job: DistillProcessJob | null | undefined): string {
  if (job === null || job === undefined || job.status === 'error') return css.chipError
  if (job.stopping === true || job.status === 'cancelled') return css.chipWarn
  if (job.status === 'done') return css.chipSuccess
  return css.chipRunning
}

/**
 * 提炼过程视图（会话主区 occupant）。
 *
 * @param props - 见 {@link DistillProcessViewProps}。
 */
export function DistillProcessView({ sessionId, call, layout }: DistillProcessViewProps): ReactNode {
  const jobId = distillJobIdOf(sessionId)
  const [job, setJob] = useState<DistillProcessJob | null | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const [stopping, setStopping] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  /** 打开取片台（源会话 id 取自 job.sessionId，供取舍落记忆时归属）。 */
  const openArchive = useCallback((sourceSessionId: string): void => {
    if (jobId === undefined || layout === undefined) return
    if (typeof layout.openDistillArchive === 'function') {
      layout.openDistillArchive({ jobId, sessionId: sourceSessionId })
    } else if (typeof layout.openSettingsSection === 'function') {
      layout.openSettingsSection('memory-agent')
    }
  }, [jobId, layout])

  // 轮询 distillStatus：未收尾（running / stopping / 尚未读到）时持续轮询。
  useEffect(() => {
    if (jobId === undefined) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async (): Promise<void> => {
      try {
        const next = await call<DistillProcessJob | null>('corumAgent', 'distillStatus', { input: { jobId } })
        if (!alive) return
        setJob(next)
        setError(null)
        const settled = next !== null && next.status !== 'running' && next.stopping !== true
        if (!settled) {
          timer = setTimeout(() => { void tick() }, POLL_INTERVAL_MS)
        }
      } catch (e) {
        if (!alive) return
        setError(e instanceof Error ? e.message : String(e))
        timer = setTimeout(() => { void tick() }, POLL_INTERVAL_MS * 2)
      }
    }
    void tick()
    return () => {
      alive = false
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [call, jobId])

  /** 停止提炼：调 distillCancel，等 host 收尾（stopping 翻 false）后自动打开取片台。 */
  const stop = useCallback(async (): Promise<void> => {
    if (jobId === undefined || stopping) return
    setStopping(true)
    setActionError(null)
    try {
      await call<{ cancelled: boolean }>('corumAgent', 'distillCancel', { input: { jobId } })
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e))
      setStopping(false)
      return
    }
    // 等收尾：当前轮 LLM 被 abort 后，host 把已提炼的 carry 事实落成候选并翻 stopping=false。
    const deadline = Date.now() + 120_000
    while (Date.now() < deadline) {
      try {
        const next = await call<DistillProcessJob | null>('corumAgent', 'distillStatus', { input: { jobId } })
        if (next !== null) setJob(next)
        if (next !== null && next.status !== 'running' && next.stopping !== true) {
          setStopping(false)
          // 停止后已提炼的候选进取片台（有候选才自动打开，不把空取片台推到用户面前）。
          if ((next.candidates?.length ?? 0) > 0) openArchive(next.sessionId)
          return
        }
      } catch {
        // 单次查询失败继续等（直到超时）。
      }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    setStopping(false)
  }, [call, jobId, openArchive, stopping])

  if (jobId === undefined) {
    return (
      <div className={css.shell}>
        <div className={css.card}>
          <div className={css.titleRow}>
            <Sparkles size={16} aria-hidden="true" />
            <span className={css.title}>经验提炼</span>
          </div>
          <p className={css.note}>这不是一条经验提炼会话。</p>
        </div>
      </div>
    )
  }

  const busy = stopping || job?.stopping === true || job?.status === 'running'
  const settled = job !== undefined && job !== null && job.status !== 'running' && job.stopping !== true
  const candidateCount = job?.candidates?.length ?? job?.factCount ?? 0
  const round = job?.round ?? 0
  const total = job?.totalRounds ?? 0
  const progressRatio = total > 0 ? Math.min(1, round / total) : 0
  const facts = job?.facts ?? []
  const factsSoFar = job?.factsSoFar ?? 0

  return (
    <div className={css.shell} data-distill-process={sessionId}>
      <div className={css.card}>
        <div className={css.titleRow}>
          <span className={css.avatar}><Sparkles size={14} aria-hidden="true" /></span>
          <span className={css.title}>经验提炼</span>
          <span className={`${css.chip} ${statusClass(job)}`} role="status">{statusLabel(job)}</span>
        </div>

        {job === undefined && <p className={css.note}>正在读取提炼任务…</p>}
        {error !== null && job === undefined && <p className={css.error}>读取失败：{error}</p>}
        {job === null && <p className={css.note}>任务已过期或不存在（提炼记录可能已被清理）。</p>}

        {job !== null && job !== undefined && (
          <>
            <dl className={css.meta}>
              <div className={css.metaRow}>
                <dt className={css.metaKey}>模型</dt>
                <dd className={css.metaVal} data-distill-model="">{job.model ?? '—（尚未解析）'}</dd>
              </div>
              <div className={css.metaRow}>
                <dt className={css.metaKey}>轮次</dt>
                <dd className={css.metaVal}>
                  {total > 0 ? `${Math.min(round, total)} / ${total} 轮` : '—'}
                  <span className={css.metaSep}>·</span>
                  已沉淀 {factsSoFar} 条
                </dd>
              </div>
            </dl>

            <div
              className={css.progressTrack}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={total}
              aria-valuenow={Math.min(round, total)}
              aria-label="提炼轮次进度"
            >
              <div
                className={`${css.progressFill} ${settled && job.status === 'cancelled' ? css.progressStopped : ''}`}
                style={{ width: `${Math.round(progressRatio * 100)}%` }}
              />
            </div>

            <p className={css.phase}>{job.phase}</p>
            {job.status === 'error' && job.error !== undefined && (
              <p className={css.error}>失败原因：{job.error}</p>
            )}

            {facts.length > 0 && (
              <div className={css.factsBlock}>
                <div className={css.factsHead}>
                  {settled ? '已提炼的经验' : '当前已提炼的事实'}（{factsSoFar} 条）
                </div>
                <ul className={css.factsList}>
                  {facts.slice(0, 8).map((fact, index) => (
                    <li key={index} className={css.factsItem}>{fact}</li>
                  ))}
                </ul>
                {facts.length > 8 && <div className={css.factsMore}>…还有 {facts.length - 8} 条</div>}
              </div>
            )}

            {actionError !== null && <p className={css.error}>停止失败：{actionError}</p>}

            {busy && (
              <div className={css.actions}>
                <button
                  type="button"
                  className={css.stopBtn}
                  onClick={() => { void stop() }}
                  disabled={stopping || job.stopping === true}
                >
                  <Square size={13} aria-hidden="true" />
                  <span>{stopping || job.stopping === true ? '正在停止…' : '停止提炼'}</span>
                </button>
                <span className={css.hint}>停止后会保留已提炼的经验，并自动打开取片台供取舍。</span>
              </div>
            )}

            {settled && job.status === 'done' && candidateCount === 0 && (
              <p className={css.note}>这一轮没有可沉淀的经验。</p>
            )}

            {settled && job.status === 'cancelled' && candidateCount === 0 && (
              <p className={css.note}>已停止（此时尚未提炼出可沉淀的经验）。</p>
            )}

            {settled && candidateCount > 0 && (
              <div className={css.actions}>
                <button
                  type="button"
                  className={css.primaryBtn}
                  onClick={() => { openArchive(job.sessionId) }}
                  disabled={layout === undefined}
                >
                  <span>打开取片台取舍（{candidateCount} 条）</span>
                  <ArrowRight size={14} aria-hidden="true" />
                </button>
                <span className={css.hint}>
                  {job.status === 'cancelled' ? '已停止：' : '已完成：'}已提炼的经验已放入取片台等待取舍。
                </span>
              </div>
            )}
          </>
        )}

        <p className={css.footnote}>
          逐轮递进提炼：每一轮都把前面已提炼的事实一起交给模型，后面的轮次可以推翻或修正前面的结论。
        </p>
      </div>
    </div>
  )
}

/** 提炼会话底部条（替代输入框：该会话不接受用户输入）。 */
export function DistillComposerBar(): ReactNode {
  return (
    <div className={css.composerBar} role="note">
      <Sparkles size={13} aria-hidden="true" />
      <span>这是经验提炼会话，不接受输入；可在上方查看过程、停止提炼，或到取片台取舍候选经验。</span>
    </div>
  )
}
