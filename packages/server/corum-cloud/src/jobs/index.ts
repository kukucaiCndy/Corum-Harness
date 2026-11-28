import type { Sql } from 'postgres'

import type { AppConfig } from '../config.js'
import type { ObjectStorage } from '../storage/index.js'
import { authPurgeDueJob } from './auth-purge-due.js'
import { acquireJobLock, jobLockKey, type JobLockKey, type JobSql } from './lock.js'
import { statsPurgeEventsJob } from './stats-purge-events.js'
import { statsRefreshWeeklyJob } from './stats-refresh-weekly.js'

/**
 * 进程内 job 调度（architecture.md §4.5 / BE-7）。
 *
 * 三层职责，刻意分开：
 *   1. **注册表**（`JOB_DEFINITIONS`）：job 名 → 定义（描述 / 幂等口径 / run）；
 *   2. **单次执行**（`runJobOnce`）：取锁 → 在**同一连接**上跑 job → 释放锁。
 *      锁冲突（另一位持有者正在跑）返回 `lock-skip`，**不是错误**；
 *      单条 job 抛错被收敛成 `status: 'error'` 并进日志，**绝不向上抛**。
 *   3. **循环器**（`createJobScheduler`）：启动即 tick，之后每 N 毫秒 tick；
 *      上一 tick 未完成则跳过本次（不叠跑），`stop()` 清定时器并等在建的一 tick 收尾。
 *
 * 承载的三条 job **全部是真实现**：`auth/purge-due`（AUTH-9 匿名化，step-03）、
 * `stats/purge-events`（MK-8 ⑦：按 `DOWNLOAD_EVENTS_RETENTION_DAYS` 删过期明细）、
 * `stats/refresh-weekly`（MK-8 ③：7 日滚动聚合回灌 `plugins.weekly_downloads`）。
 * 三条的 `rows` 口径统一见 `JobResult.rows`（dry-run = 将处理 N 行 / execute = 实际改动 N 行，
 * 幂等判据 = 同一输入连跑第二次 `rows === 0`）。
 */

/** job 名（同时是 advisory lock 的稳定 hash 输入，**改名 = 换锁**，别随手动）。 */
export type JobName = 'auth/purge-due' | 'stats/purge-events' | 'stats/refresh-weekly'

/**
 * 日志器最小面（pino 风格 `(fields, message)`）。
 * Fastify 的 `app.log` 天然满足；CLI 用一个 stderr JSON 行实现（stdout 只留结果）。
 */
export interface JobLogger {
  info(fields: Record<string, unknown>, message: string): void
  warn(fields: Record<string, unknown>, message: string): void
  error(fields: Record<string, unknown>, message: string): void
}

/** 单次执行时交给 job 主体的上下文。 */
export interface JobContext {
  readonly job: JobName
  /** dry-run：只读探测，**不得**改数据；`rows` 表示「将处理 N 行」。 */
  readonly dryRun: boolean
  readonly now: Date
  readonly config: AppConfig
  /** 与 advisory lock **同一 PG 会话**的执行器（见 lock.ts 的硬约束）。 */
  readonly sql: JobSql
  /**
   * 对象存储，**与 HTTP 侧同一个实例**（`buildApp` 注入的那一个）。
   *
   * 为什么必填而不是可选：`auth/purge-due` 的匿名化必须删掉对象存储里的头像文件，
   * 而这个缺口的历史成因正是「job 只拿到 SQL，谁也没把 storage 接进来」——
   * 可选字段会让「忘了接线」重新变成一个静默的隐私缺口（job 照跑、文件照留）。
   * 必填 ⇒ 每一个装配点（`src/index.ts` 调度器、`jobs/cli.ts` 手工跑）在编译期被强制交出它。
   *
   * 生命周期归**调用方**（与连接池同一个口径）：job 不 `close()` 它。
   */
  readonly storage: ObjectStorage
  readonly logger: JobLogger
}

/** job 主体的产出。 */
export interface JobResult {
  /**
   * dry-run = 「将处理 N 行」；execute = **实际写入/清除的行数**。
   * 幂等判据就用它：同一 job 连跑第二次必须为 0。
   */
  readonly rows: number
  /** 只读观测（候选行数 / 配置快照 / 未接线的域），不参与幂等判据。 */
  readonly details?: Record<string, unknown>
}

export interface JobDefinition {
  readonly name: JobName
  readonly description: string
  /** 幂等口径：连跑第二次为什么是 no-op（写进 `job:run --list`，便于人工复核）。 */
  readonly idempotency: string
  run(context: JobContext): Promise<JobResult>
}

export const JOB_DEFINITIONS: readonly JobDefinition[] = [
  authPurgeDueJob,
  statsPurgeEventsJob,
  statsRefreshWeeklyJob,
]

export function listJobNames(): JobName[] {
  return JOB_DEFINITIONS.map((job) => job.name)
}

export function findJob(name: string): JobDefinition | undefined {
  return JOB_DEFINITIONS.find((job) => job.name === name)
}

export type JobRunStatus = 'executed' | 'dry-run' | 'lock-skip' | 'error'

/** 一次执行的完整结论（CLI 直接把它打进 stdout；调度器进日志）。 */
export interface JobRunOutcome {
  readonly job: JobName
  readonly status: JobRunStatus
  /** 调度器侧的 tick 序号（CLI 单跑没有 tick ⇒ 缺省）。用于跨实例按 tick 对账 lock-skip。 */
  readonly tick?: number
  readonly dryRun: boolean
  readonly rows: number
  readonly details?: Record<string, unknown>
  readonly durationMs: number
  readonly lockKey: JobLockKey
  /** 执行 job 的 PG 后端 pid（与持锁会话同一个 —— 证据用）。 */
  readonly backendPid?: number
  readonly error?: string
  /** 锁已生效但释放失败（罕见；连接已还池，需人看）。 */
  readonly lockReleaseError?: string
}

export interface RunJobOptions {
  readonly sql: Sql
  readonly job: JobDefinition
  readonly config: AppConfig
  /** 对象存储（与 HTTP 侧同一实例；`auth/purge-due` 用它删头像对象）。必填，理由见 `JobContext.storage`。 */
  readonly storage: ObjectStorage
  readonly logger: JobLogger
  readonly dryRun?: boolean
  readonly now?: () => Date
  /** 调度器 tick 序号（可缺省；只进日志与 outcome，不影响行为）。 */
  readonly tick?: number
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 执行一条 job 一次：**取锁 → 同连接执行 → 释放锁**。
 * 本函数不抛（锁冲突 / job 抛错 / 连接不可用都收敛成 outcome），因为调用方是循环器。
 */
export async function runJobOnce(options: RunJobOptions): Promise<JobRunOutcome> {
  const { job, logger } = options
  const dryRun = options.dryRun ?? false
  const now = (options.now ?? (() => new Date()))()
  const lockKey = jobLockKey(job.name)
  const startedAt = Date.now()
  // tick 序号只用于跨实例对账（同一 tick 上一个 executed、另一个 lock-skip），不影响任何行为
  const tickFields = options.tick === undefined ? {} : { tick: options.tick }
  const tickOutcome = options.tick === undefined ? {} : { tick: options.tick }

  let session: Awaited<ReturnType<typeof acquireJobLock>>
  try {
    session = await acquireJobLock(options.sql, job.name)
  } catch (error) {
    const message = errorMessage(error)
    logger.error({ ...tickFields, job: job.name, lockKey: lockKey.fingerprint, err: message }, 'job 取锁失败（本轮不执行）')
    return {
      ...tickOutcome,
      job: job.name,
      status: 'error',
      dryRun,
      rows: 0,
      durationMs: Date.now() - startedAt,
      lockKey,
      error: `取锁失败：${message}`,
    }
  }

  if (session === null) {
    const durationMs = Date.now() - startedAt
    logger.info(
      { ...tickFields, job: job.name, status: 'lock-skip', lockKey: lockKey.fingerprint, durationMs },
      'job lock-skip（另一实例正持有该 job 锁）',
    )
    return { ...tickOutcome, job: job.name, status: 'lock-skip', dryRun, rows: 0, durationMs, lockKey }
  }

  const base = { ...tickOutcome, job: job.name, dryRun, lockKey, backendPid: session.backendPid }
  let outcome: JobRunOutcome
  try {
    const result = await job.run({
      job: job.name,
      dryRun,
      now,
      config: options.config,
      sql: session.sql,
      storage: options.storage,
      logger,
    })
    const rows = Number.isFinite(result.rows) ? result.rows : 0
    const durationMs = Date.now() - startedAt
    outcome = {
      ...base,
      status: dryRun ? 'dry-run' : 'executed',
      rows,
      ...(result.details === undefined ? {} : { details: result.details }),
      durationMs,
    }
    logger.info(
      {
        ...tickFields,
        job: job.name,
        status: outcome.status,
        rows,
        dryRun,
        lockKey: lockKey.fingerprint,
        backendPid: session.backendPid,
        durationMs,
        ...(result.details === undefined ? {} : { details: result.details }),
      },
      dryRun ? `job ${job.name} dry-run：将处理 ${rows} 行（未改数据）` : `job ${job.name} 执行完成：处理 ${rows} 行`,
    )
  } catch (error) {
    const durationMs = Date.now() - startedAt
    const message = errorMessage(error)
    outcome = { ...base, status: 'error', rows: 0, durationMs, error: message }
    // 异常隔离的第一层：这里只记日志，绝不抛出（循环器下一 tick 照跑）
    logger.error(
      {
        ...tickFields,
        job: job.name,
        status: 'error',
        lockKey: lockKey.fingerprint,
        backendPid: session.backendPid,
        durationMs,
        err: message,
      },
      'job 执行异常（已隔离，循环继续）',
    )
  }

  try {
    await session.release()
    return outcome
  } catch (error) {
    const message = errorMessage(error)
    logger.error({ ...tickFields, job: job.name, lockKey: lockKey.fingerprint, err: message }, 'job 锁释放失败')
    return { ...outcome, lockReleaseError: message }
  }
}

export interface TickReport {
  readonly tick: number
  readonly startedAt: string
  readonly durationMs: number
  readonly outcomes: readonly JobRunOutcome[]
}

export interface JobSchedulerOptions {
  readonly sql: Sql
  readonly config: AppConfig
  /** 对象存储（与 HTTP 侧同一实例；必填，理由见 `JobContext.storage`）。 */
  readonly storage: ObjectStorage
  readonly logger: JobLogger
  /** tick 间隔（毫秒）；缺省走 `resolveTickIntervalMs(config)`。 */
  readonly tickIntervalMs?: number
  /** 只读模式（默认 false）：给将来的「观测实例」用；CLI 走 `runJobOnce` 不经过这里。 */
  readonly dryRun?: boolean
  readonly now?: () => Date
  /** 只跑这些 job（缺省 = 全部注册的 job）；测试/运维裁面用。 */
  readonly jobs?: readonly JobDefinition[]
}

export interface JobScheduler {
  readonly tickIntervalMs: number
  /** 已完成的 tick 数（`stop()` 后不再增长）。 */
  readonly tickCount: number
  /** 启动即 tick，随后按间隔循环。重复调用幂等。 */
  start(): void
  /** 停定时器 + 等在建的一 tick 收尾（**不**留悬空 Promise）。 */
  stop(): Promise<void>
  /** 手工跑一次 tick（`start()` 之外也可用；不叠跑）。 */
  runTick(): Promise<TickReport>
}

/**
 * tick 间隔解析：**只读配置里的唯一最终值** `config.jobs.tickIntervalMs`。
 *
 * 历史：本单元此前在就地读 `JOB_TICK_INTERVAL_MS`（因为 `src/config.ts` 属 BE-1 的写面），
 * 于是「秒 / 毫秒」两个键各有一份真值、谁生效取决于调用路径。现在键已收进
 * `config.ts`（`resolveJobTickIntervalMs`：`JOB_TICK_INTERVAL_MS` 优先，
 * `JOB_TICK_SECONDS` 兼容），jobs 层**不再有任何 `process.env` 读点**。
 *
 * 保留本函数的理由：它是「值必须为正整数毫秒」的**单点校验**（`AppConfig` 可被测试直接
 * 构造，注入非法值在这里当场炸，而不是让 `setInterval` 静默变成 1ms 热循环）。
 */
export function resolveTickIntervalMs(config: AppConfig): number {
  const tickIntervalMs = config.jobs.tickIntervalMs
  if (!Number.isInteger(tickIntervalMs) || tickIntervalMs <= 0) {
    throw new Error('config.jobs.tickIntervalMs 必须是正整数（毫秒；值不打印）')
  }
  return tickIntervalMs
}

/** 建循环器。`start()` 前不产生任何副作用（不发 SQL）。 */
export function createJobScheduler(options: JobSchedulerOptions): JobScheduler {
  const { logger, config } = options
  const jobs = options.jobs ?? JOB_DEFINITIONS
  const dryRun = options.dryRun ?? false
  const tickIntervalMs = options.tickIntervalMs ?? resolveTickIntervalMs(config)
  if (!Number.isInteger(tickIntervalMs) || tickIntervalMs <= 0) {
    throw new Error('job tick 间隔必须是正整数（毫秒）')
  }

  let timer: NodeJS.Timeout | null = null
  let inFlight: Promise<TickReport> | null = null
  let ticks = 0
  let started = false

  const runTick = async (): Promise<TickReport> => {
    ticks += 1
    const tick = ticks
    const startedAt = new Date()
    const startedMs = Date.now()
    logger.info(
      { tick, tickIntervalMs, dryRun, jobs: jobs.map((job) => job.name) },
      'job tick',
    )

    const outcomes: JobRunOutcome[] = []
    for (const job of jobs) {
      try {
        outcomes.push(
          await runJobOnce({
            sql: options.sql,
            job,
            config,
            storage: options.storage,
            logger,
            dryRun,
            tick,
            ...(options.now === undefined ? {} : { now: options.now }),
          }),
        )
      } catch (error) {
        // 第二层异常隔离（runJobOnce 已不抛，这里兜住「意外」）：
        // 单条 job 的任何问题都不得杀掉循环。
        logger.error(
          { tick, job: job.name, err: errorMessage(error) },
          'job tick 单条 job 抛出未收敛异常（循环继续）',
        )
      }
    }

    const report: TickReport = {
      tick,
      startedAt: startedAt.toISOString(),
      durationMs: Date.now() - startedMs,
      outcomes,
    }
    logger.info(
      {
        tick,
        durationMs: report.durationMs,
        executed: outcomes.filter((item) => item.status === 'executed').length,
        dryRun: outcomes.filter((item) => item.status === 'dry-run').length,
        lockSkip: outcomes.filter((item) => item.status === 'lock-skip').length,
        failed: outcomes.filter((item) => item.status === 'error').length,
        rows: outcomes.reduce((sum, item) => sum + item.rows, 0),
      },
      'job tick 完成',
    )
    return report
  }

  /** 起一 tick 并登记为「在建」，tick 级的任何异常都在此收敛（不杀循环）。 */
  const trackTick = (): void => {
    const promise: Promise<TickReport> = runTick().catch((error: unknown): TickReport => {
      logger.error({ err: errorMessage(error) }, 'job tick 整体失败（循环继续）')
      return { tick: ticks, startedAt: new Date().toISOString(), durationMs: 0, outcomes: [] }
    })
    inFlight = promise
    void promise
      .finally(() => {
        if (inFlight === promise) inFlight = null
      })
      .catch(() => {
        /* finally 链上的异常不影响循环 */
      })
  }

  return {
    tickIntervalMs,
    get tickCount(): number {
      return ticks
    },
    runTick,
    start(): void {
      if (started) return
      started = true
      // 启动即 tick（BE-7①：服务起来就能在日志里看到 `job tick`）
      trackTick()
      timer = setInterval(() => {
        if (inFlight !== null) {
          logger.warn({ tick: ticks + 1 }, 'job tick 跳过：上一 tick 尚未完成')
          return
        }
        trackTick()
      }, tickIntervalMs)
      logger.info(
        { tickIntervalMs, dryRun, jobs: jobs.map((job) => job.name) },
        'job 调度已启动（启动即 tick）',
      )
    },
    async stop(): Promise<void> {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
      const pending = inFlight
      if (pending !== null) {
        try {
          await pending
        } catch {
          /* runTick 内部已收敛，这里只保证不悬空 */
        }
      }
      started = false
      logger.info({ ticks }, 'job 调度已停止')
    },
  }
}