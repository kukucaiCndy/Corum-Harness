import { createHash } from 'node:crypto'

import type { ReservedSql, Sql } from 'postgres'

/**
 * 进程间互斥：**PG session 级 advisory lock**（architecture.md §4.5 / BE-7②）。
 *
 * 硬约束（本文件存在的唯一理由）：
 *   `pg_try_advisory_lock` 是**会话级**的 —— 取得、执行 job 主体、释放**必须在同一个
 *   PG 连接上**。连接池会把三条语句派给三个不同后端，那样「锁」只是一个装饰品
 *   （进程 A 在连接 1 拿锁、在连接 2 干活、在连接 3 释放 = 互斥从未发生）。
 *   因此这里唯一允许的形态是：`sql.reserve()` 取一条专属连接 → 在该连接上 try-lock
 *   → 把**同一条连接**交给 job 主体执行 → 在同一连接上 unlock → `release()`。
 *
 * 为什么是 advisory lock 而不是队列表：P0 单实例 + advisory lock 已够，不引外部
 * 队列（Redis/BullMQ）——architecture.md §4.5「不做」段已裁决；P1 扩多实例再换。
 *
 * 锁 key：**稳定 hash**（sha256(锁域 + job 名) 的两段 int4，走
 * `pg_try_advisory_lock(int4, int4)` 两参数形式）。稳定 = 同一 job 名在任何进程、
 * 任何时间都映射到同一个 key；进程崩溃时锁随会话终止由 PG 自动释放（不会留死锁）。
 */

/** 锁域：改动它等于换一整套锁命名空间，只在刻意切割代际时改（v1 起手）。 */
const LOCK_DOMAIN = 'corum-cloud/jobs/v1'

/**
 * job 主体可用的参数类型（与 postgres.js 的可序列化标量对齐）。
 *
 * **时间戳一律传 ISO 字符串并在 SQL 里显式 `$n::timestamptz`**，不要传 `Date`：
 * postgres.js 4.1.1 在 `unsafe` 的这条路径上会把 `Date` 送进 `Buffer.byteLength`
 * ⇒ `ERR_INVALID_ARG_TYPE`（实测，2026-11-25，见证据 raw/step1-jobs/02）。
 * 这里刻意**不给** `Date` 留位置，避免下一个人踩同一个坑。
 */
export type JobSqlParam = string | number | boolean | null

/**
 * job 主体拿到的执行器：**就是持有 advisory lock 的那条连接**。
 * 只提供参数化的 raw SQL（骨架 job 只有 count / delete / group by，不值得为此再
 * 建一套 drizzle 会话；`download_events` 之类的裸表名也从 `schema.ts` 派生，不手写）。
 */
export interface JobSql {
  <Row extends Record<string, unknown>>(
    query: string,
    params?: readonly JobSqlParam[],
  ): Promise<Row[]>
  /** 该会话的 PG 后端进程号 —— 与锁同 pid 是「同一连接」的可证伪判据（证据用）。 */
  readonly backendPid: number
}

/** 一个 job 的 advisory lock key（两段 int4 + 稳定指纹）。 */
export interface JobLockKey {
  readonly namespace: number
  readonly key: number
  /** 日志/证据用的稳定指纹（同一 job 名恒等；不含任何数据）。 */
  readonly fingerprint: string
}

/** 已持有的锁会话；用完必须 `release()`（否则该连接带着锁回到池里）。 */
export interface JobLockSession {
  readonly jobName: string
  readonly lockKey: JobLockKey
  readonly backendPid: number
  readonly sql: JobSql
  release(): Promise<void>
}

/** uint32 → int4（PG 的 `int4` 是有符号的；映射保持双射，等价于按位重解释）。 */
function toInt32(value: number): number {
  return value > 0x7fff_ffff ? value - 0x1_0000_0000 : value
}

function hashInt32(input: string, offset: number): number {
  const digest = createHash('sha256').update(input).digest()
  return toInt32(digest.readUInt32BE(offset))
}

/**
 * job 名 → advisory lock key。纯函数、跨进程稳定：
 *   · namespace = sha256(`${LOCK_DOMAIN}:namespace`)[0..4)
 *   · key       = sha256(`${LOCK_DOMAIN}:job:${jobName}`)[0..4)
 *   · fingerprint = 同一 hash 的前 16 个十六进制字符（人眼对账用）
 */
export function jobLockKey(jobName: string): JobLockKey {
  const digest = createHash('sha256').update(`${LOCK_DOMAIN}:job:${jobName}`).digest()
  return {
    namespace: hashInt32(`${LOCK_DOMAIN}:namespace`, 0),
    // 用 digest 的后半段，避免与 namespace 取到同一段字节
    key: toInt32(digest.readUInt32BE(4)),
    fingerprint: digest.toString('hex').slice(0, 16),
  }
}

const TRY_LOCK_SQL =
  'select pg_try_advisory_lock($1::int4, $2::int4) as locked, pg_backend_pid() as backend_pid'
const UNLOCK_SQL = 'select pg_advisory_unlock($1::int4, $2::int4) as unlocked'

async function backendPidOf(conn: ReservedSql): Promise<number> {
  const rows = await conn.unsafe<{ backend_pid: number }[]>('select pg_backend_pid() as backend_pid')
  return Number(rows[0]?.backend_pid ?? 0)
}

/**
 * 尝试取得某 job 的锁。
 *
 * 返回 `null` = **另一位持有者正在执行**（调用方记 `lock-skip`，不是错误）；
 * 返回会话 = 锁已生效，job 主体必须在 `session.sql` 上跑（同一连接）。
 */
export async function acquireJobLock(sql: Sql, jobName: string): Promise<JobLockSession | null> {
  const lockKey = jobLockKey(jobName)
  const conn = await sql.reserve()
  let locked: boolean
  let backendPid: number
  try {
    const rows = await conn.unsafe<{ locked: boolean; backend_pid: number }[]>(TRY_LOCK_SQL, [
      lockKey.namespace,
      lockKey.key,
    ])
    locked = rows[0]?.locked === true
    backendPid = Number(rows[0]?.backend_pid ?? 0)
  } catch (error) {
    // reserve 成功但 try-lock 失败（连接异常）：把连接还回池里，错误交给上层
    conn.release()
    throw error
  }

  if (!locked) {
    conn.release()
    return null
  }

  if (backendPid === 0) backendPid = await backendPidOf(conn)

  const execute = async <Row extends Record<string, unknown>>(
    query: string,
    params: readonly JobSqlParam[] = [],
  ): Promise<Row[]> => (await conn.unsafe<Row[]>(query, [...params])) as Row[]
  const jobSql: JobSql = Object.assign(execute, { backendPid })

  let released = false
  return {
    jobName,
    lockKey,
    backendPid,
    sql: jobSql,
    async release(): Promise<void> {
      if (released) return
      released = true
      try {
        await conn.unsafe(UNLOCK_SQL, [lockKey.namespace, lockKey.key])
      } catch (error) {
        // 兜底：这条连接是本次 job 专属的，清空它的 advisory lock 是安全的。
        // 若连这条语句都发不出去 ⇒ 会话已断 ⇒ PG 已随会话释放锁。
        try {
          await conn.unsafe('select pg_advisory_unlock_all()')
        } catch {
          /* 会话已不可用，锁随会话终止自动释放 */
        }
        throw error instanceof Error ? error : new Error(String(error))
      } finally {
        conn.release()
      }
    },
  }
}