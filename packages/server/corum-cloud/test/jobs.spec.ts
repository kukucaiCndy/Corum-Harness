import postgres from 'postgres'

import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DEFAULT_GATE_PROFILE, loadConfig, loadEnvFiles, type AppConfig } from '../src/config.js'
import { createDb, type DbHandle } from '../src/db/client.js'
import {
  createJobScheduler,
  findJob,
  listJobNames,
  resolveTickIntervalMs,
  runJobOnce,
  type JobDefinition,
  type JobLogger,
} from '../src/jobs/index.js'
import { acquireJobLock, jobLockKey } from '../src/jobs/lock.js'
import { DEFAULT_RATE_LIMITS } from '../src/http/rate-limit.js'
import { DEFAULT_SECURITY_HEADERS } from '../src/http/security-headers.js'
import { LocalStorage } from '../src/storage/local.js'
import { TEST_MONITORING_CONFIG, TEST_READINESS_CONFIG, TEST_UPSTREAM_CONFIG } from './helpers/config.js'

/**
 * BE-7（进程内 job 调度）的正式回归用例。
 *
 * 来源：此前是包外临时脚本 + 手工双进程实测（证据见
 * `docs/user-management/server/EVIDENCE/raw/step1-jobs/`）。临时脚本不进仓 ⇒ 改锁/改调度
 * 时没有任何东西会红。这里把**不依赖双进程**的部分固化下来：
 *
 *   ① 纯函数面（无 DB，永远跑）：锁 key 的稳定性/区分度、tick 间隔解析；
 *   ② 需要 PostgreSQL 的面（探测不到就**显式 skip**，并在报告里写清原因）：
 *      - 锁与执行在**同一条连接**上（`backendPid` 相等 + 旁观连接看得见该 advisory lock）；
 *      - 第二次取锁 ⇒ `lock-skip`（幂等语义，不是错误）；
 *      - `runJobOnce`：dry-run 不改数据、job 抛错被收敛成 `status:'error'`、锁被释放；
 *      - 调度器：启动即 tick、单条 job 抛错不杀循环、`stop()` 后 tick 不再增长。
 *
 * 双进程锁竞争（8788/8789 那一场）不可能在单测里等价复现，仍归证据文件；这里覆盖的是
 * 「同一进程内两次取锁互斥」这一必要条件。
 */

// ───────────────────────── 公共夹具 ─────────────────────────

const silentLogger: JobLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

/**
 * 本文件的 job 都**不碰对象存储**，但 `runJobOnce` / `createJobScheduler` 的 `storage`
 * 是必填的（`auth/purge-due` 匿名化要删头像对象，见 `JobContext.storage`）。给一个指向
 * 临时目录的真实 local 驱动 ⇒ 装配口不因测试而放宽；本文件不写入任何对象。
 */
const storage = new LocalStorage(join(tmpdir(), 'corum-jobs-spec-storage'))

/** 测试用的最小 `AppConfig`（只有 jobs 段与 DB 串会被读到）。 */
function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    service: 'corum-cloud',
    version: '0.0.0-test',
    nodeEnv: 'test',
    host: '127.0.0.1',
    port: 0,
    logLevel: 'silent',
    databaseUrl: process.env.DATABASE_URL ?? 'postgresql://test@127.0.0.1:5432/test',
    databaseUrlApp:
      process.env.DATABASE_URL_APP ?? 'postgresql://test@127.0.0.1:5432/test',
    jwt: {
      algorithm: 'EdDSA',
      keyId: 'k',
      issuer: 'i',
      audience: 'a',
      accessTtlSeconds: 900,
      privateKey: '',
      publicKey: '',
      // SEC-7②：本文件不测轮换 ⇒ 无保留旧钥（与生产缺省一致）
      verifyKeys: [],
    },
    ipHashSalt: 'z'.repeat(32),
    storage: { driver: 'local', localRoot: 'var/storage', s3: null },
    mail: {
      driver: 'log',
      smtpHost: '127.0.0.1',
      smtpPort: 1025,
      from: 'noreply@test.local',
      uiUrl: '',
    },
    jobs: { tickIntervalMs: 30_000 },
    // SEC-1 的阈值：HTTP/jobs 用例不测限流，给默认表即可（深度用例在 test/rate-limit.spec.ts）
    rateLimits: DEFAULT_RATE_LIMITS,
    // MK-3 门禁档位：本文件不测门禁，给默认档（深度用例在 test/gate/*.spec.ts）
    // C.1 的宿主版本基准：本文件不测门禁 ⇒ 不给（null = 该判据降级跳过，与生产未配 env 时一致）
    gate: { profile: DEFAULT_GATE_PROFILE, hostVersion: null },
    retention: {
      deletionGraceDays: 14,
      auditRetentionDays: 365,
      downloadEventsRetentionDays: 90,
    },
    // SEC-3：安全头（本文件不测，给生产缺省）
    security: DEFAULT_SECURITY_HEADERS,
    // MK-UP / OPS-2 的新增段（本文件不测；缺省值一处维护在 helpers/config.ts）
    upstream: TEST_UPSTREAM_CONFIG,
    monitoring: TEST_MONITORING_CONFIG,
    // OPS-2①：/readyz 存储探针是真往返（写+删），测试里关掉成功缓存（见 helpers/config.ts）
    readiness: TEST_READINESS_CONFIG,
    ...overrides,
  }
}

// ───────────────────────── ① 纯函数面（不需要 DB） ─────────────────────────

describe('job 锁 key（纯函数，跨进程稳定）', () => {
  it('同一 job 名恒等、不同 job 名互不相同', () => {
    const a = jobLockKey('stats/purge-events')
    const b = jobLockKey('stats/purge-events')
    expect(a).toEqual(b)
    expect(a.fingerprint).toBe(b.fingerprint)
    expect(jobLockKey('stats/refresh-weekly').fingerprint).not.toBe(a.fingerprint)
    expect(jobLockKey('auth/purge-due').fingerprint).not.toBe(a.fingerprint)
  })

  it('namespace / key 都是 int4 域内的整数（PG 两参数形式要求）', () => {
    const key = jobLockKey('stats/purge-events')
    for (const value of [key.namespace, key.key]) {
      expect(Number.isInteger(value)).toBe(true)
      expect(value).toBeGreaterThanOrEqual(-2_147_483_648)
      expect(value).toBeLessThanOrEqual(2_147_483_647)
    }
  })

  it('指纹是 16 个十六进制字符（日志/证据对账用，不含任何数据）', () => {
    expect(jobLockKey('auth/purge-due').fingerprint).toMatch(/^[0-9a-f]{16}$/)
  })
})

describe('tick 间隔解析（config 里的唯一值）', () => {
  it('合法值原样返回', () => {
    expect(resolveTickIntervalMs(makeConfig({ jobs: { tickIntervalMs: 300 } }))).toBe(300)
  })

  it('非法值（0 / 负数 / 小数）当场抛，不让 setInterval 变成热循环', () => {
    for (const bad of [0, -1, 1.5]) {
      expect(() => resolveTickIntervalMs(makeConfig({ jobs: { tickIntervalMs: bad } }))).toThrow(
        /tickIntervalMs/,
      )
    }
  })
})

describe('job 注册表', () => {
  it('三条 job 都在注册表里，且都写得清幂等口径', () => {
    expect(listJobNames()).toEqual([
      'auth/purge-due',
      'stats/purge-events',
      'stats/refresh-weekly',
    ])
    for (const name of listJobNames()) {
      const job = findJob(name)
      expect(job).toBeDefined()
      expect(job?.idempotency.length).toBeGreaterThan(0)
      expect(job?.description.length).toBeGreaterThan(0)
    }
    expect(findJob('no/such-job')).toBeUndefined()
  })
})

// ───────────────────────── ② 需要 PostgreSQL 的面 ─────────────────────────

/**
 * DB 可达性探测：**探不到就红，不 skip**（fail-loud）。
 *
 * 口径（与 VF-1 的测试基座一致）：需要 PostgreSQL / MinIO 的用例，栈没起是**环境配置问题**，
 * 「自动 skip」会让 CI 上一个都没跑却全绿（`skipped=N` 被当成通过读）。本机栈与 CI 的
 * `postgres` service 都应当由 compose/CI 提供；缺了就该在报告里当场看到红。
 * （`test/storage.spec.ts` 里对 MinIO 的显式 skip 是 BE-5 时期的既有记账，归 VF-1 统一，
 * 本文件不跟它对齐 —— 宁可多红一次，也不要多一次「静默没跑」。）
 */
async function probeDatabase(): Promise<{ ok: boolean; reason: string }> {
  try {
    loadEnvFiles()
    const config = loadConfig({ ...process.env })
    const url = config.databaseUrlApp
    const sql = postgres(url, { max: 1, connect_timeout: 3, idle_timeout: 1, onnotice: () => {} })
    try {
      await sql`select 1 as ok`
      return { ok: true, reason: '' }
    } finally {
      await sql.end({ timeout: 2 })
    }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

const dbProbe = await probeDatabase()

if (!dbProbe.ok) {
  // fail-loud：栈没起不是「跳过」，是一条真实的红
  describe('PostgreSQL 不可达（fail-loud，不是 skip）', () => {
    it('本组用例要求可达的 PostgreSQL（见 README §1 的 docker-compose 三件套）', () => {
      throw new Error(`PostgreSQL 不可达：${dbProbe.reason}`)
    })
  })
}

describe.skipIf(!dbProbe.ok)('PostgreSQL：锁、单次执行与调度器', () => {
  let config: AppConfig
  let handle: DbHandle

  beforeAll(() => {
    loadEnvFiles()
    config = loadConfig({ ...process.env })
    handle = createDb(config.databaseUrlApp, { max: 6 })
  })

  afterAll(async () => {
    await handle?.close()
  })

  /** 计数用的确定性 job：只读探测，不改任何数据。 */
  function countingJob(name: JobDefinition['name']): JobDefinition {
    return {
      name,
      description: '测试用只读 job',
      idempotency: '只读 ⇒ 连跑第二次结果相同，不改数据',
      run: async (context) => {
        const rows = await context.sql<{ n: number }>('select count(*)::int as n from users')
        return { rows: Number(rows[0]?.n ?? 0), details: { backendPid: context.sql.backendPid } }
      },
    }
  }

  it('锁与执行在同一条连接上（backendPid 相等，旁观连接看得见该 advisory lock）', async () => {
    const session = await acquireJobLock(handle.sql, 'test/same-connection')
    expect(session).not.toBeNull()
    if (session === null) return
    try {
      const rows = await session.sql<{ pid: number }>('select pg_backend_pid() as pid')
      expect(Number(rows[0]?.pid)).toBe(session.backendPid)
      // 旁观连接（同一池里的另一条连接）能看到这个 pid 持有的 session 级 advisory lock。
      // 这是「锁真的落在那个后端上」的可证伪判据（不是看指纹自证）。
      const seen = await handle.sql.unsafe<Array<{ n: number }>>(
        'select count(*)::int as n from pg_locks where locktype = $1 and pid = $2::int',
        ['advisory', session.backendPid],
      )
      expect(Number(seen[0]?.n ?? 0)).toBeGreaterThanOrEqual(1)
    } finally {
      await session.release()
    }
  })

  it('第二次取同一 job 锁 ⇒ null（lock-skip 语义，不是错误）；释放后可再取', async () => {
    const first = await acquireJobLock(handle.sql, 'test/lock-conflict')
    expect(first).not.toBeNull()
    try {
      const second = await acquireJobLock(handle.sql, 'test/lock-conflict')
      expect(second).toBeNull()
    } finally {
      await first?.release()
    }
    const again = await acquireJobLock(handle.sql, 'test/lock-conflict')
    expect(again).not.toBeNull()
    await again?.release()
  })

  it('runJobOnce：dry-run 不改数据，执行与 dry-run 的 rows 口径一致', async () => {
    const job = countingJob('stats/refresh-weekly')
    const dry = await runJobOnce({
      sql: handle.sql,
      job,
      config,
      storage,
      logger: silentLogger,
      dryRun: true,
    })
    expect(dry.status).toBe('dry-run')
    expect(dry.dryRun).toBe(true)

    const real = await runJobOnce({ sql: handle.sql, job, config, storage, logger: silentLogger })
    expect(real.status).toBe('executed')
    // 只读 job ⇒ 两次看到同一个数（幂等口径可判据）
    expect(real.rows).toBe(dry.rows)
    expect(real.backendPid).toBeGreaterThan(0)
    expect(real.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('runJobOnce：job 抛错被收敛成 status=error（不向上抛），且锁已释放', async () => {
    const exploding: JobDefinition = {
      name: 'stats/purge-events',
      description: '测试用抛错 job',
      idempotency: '不适用（测试用）',
      run: async () => {
        throw new Error('probe: job exploded')
      },
    }
    const outcome = await runJobOnce({
      sql: handle.sql,
      job: exploding,
      config,
      storage,
      logger: silentLogger,
    })
    expect(outcome.status).toBe('error')
    expect(outcome.rows).toBe(0)
    expect(outcome.error).toContain('probe: job exploded')

    // 锁必须已释放：同名 job 现在能立刻再取到
    const session = await acquireJobLock(handle.sql, exploding.name)
    expect(session).not.toBeNull()
    await session?.release()
  })

  it('runJobOnce：锁被别人持有时记 lock-skip（不执行 job 主体）', async () => {
    // 用真实 job 名取锁 ⇒ 随后 runJobOnce 取同一把锁必然失败
    const holder = await acquireJobLock(handle.sql, 'auth/purge-due')
    expect(holder).not.toBeNull()
    let ran = false
    const job: JobDefinition = {
      name: 'auth/purge-due',
      description: '测试用 job（锁被占时不该被执行）',
      idempotency: '不适用（测试用）',
      run: async () => {
        ran = true
        return { rows: 0 }
      },
    }
    const busy = await runJobOnce({
      sql: handle.sql,
      job,
      config,
      storage,
      logger: silentLogger,
    })
    await holder?.release()
    expect(ran).toBe(false)
    expect(busy.status).toBe('lock-skip')
    expect(busy.rows).toBe(0)
    expect(busy.lockKey.fingerprint).toBe(jobLockKey('auth/purge-due').fingerprint)
  })

  it('调度器：启动即 tick、单条 job 抛错不杀循环、stop() 后 tick 不再增长', async () => {
    const good = countingJob('stats/refresh-weekly')
    const bad: JobDefinition = {
      name: 'stats/purge-events',
      description: '测试用抛错 job（每 tick 都抛，循环必须继续）',
      idempotency: '不适用（测试用）',
      run: async () => {
        throw new Error('probe: per-tick failure')
      },
    }
    const scheduler = createJobScheduler({
      sql: handle.sql,
      config,
      storage,
      logger: silentLogger,
      tickIntervalMs: 60,
      jobs: [good, bad],
    })
    expect(scheduler.tickCount).toBe(0)
    scheduler.start()
    // 启动即 tick ⇒ 第一轮不等间隔
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(scheduler.tickCount).toBeGreaterThanOrEqual(1)

    const report = await scheduler.runTick()
    const statuses = report.outcomes.map((outcome) => outcome.status)
    // 一条照跑、一条被隔离
    expect(statuses).toContain('executed')
    expect(statuses).toContain('error')

    await scheduler.stop()
    const after = scheduler.tickCount
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(scheduler.tickCount).toBe(after)
  })

  it('真实 job（stats/purge-events）在空窗口上幂等：连跑两次 rows 都是 0', async () => {
    const job = findJob('stats/purge-events')
    expect(job).toBeDefined()
    if (job === undefined) return
    const first = await runJobOnce({ sql: handle.sql, job, config, storage, logger: silentLogger })
    const second = await runJobOnce({ sql: handle.sql, job, config, storage, logger: silentLogger })
    expect(first.status).toBe('executed')
    expect(second.status).toBe('executed')
    // 90 天窗口内 dev 库没有更早的事件 ⇒ 两次都不该删到行（真删行数的幂等判据）
    expect(second.rows).toBe(0)
  })
})