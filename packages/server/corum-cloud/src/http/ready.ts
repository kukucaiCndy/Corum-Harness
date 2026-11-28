import { sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'

import type { CorumCloudDb } from '../db/client.js'
import type { ObjectStorage } from '../storage/index.js'

/**
 * 就绪探针 `/readyz`（OPS‑2 ①）。
 *
 * 事实源：`docs/user-management/steps/step-09-ops-and-docs.md` 的 OPS‑2①；
 * 缺口记录在 `src/app.ts`（原文：「readiness（带上 DB ping 的 /readyz）属 OPS‑1」）。
 *
 * ## ① 为什么 `/readyz` 必须与 `/healthz` **分开**
 *
 * `/healthz` 的形状与状态码是**冻结契约**（`src/app.ts:40` 的注释：`{ok,version,service,uptimeSeconds}`）：
 * 它回答「进程还活着吗」—— liveness。容器编排（及任何看门狗）在 liveness 失败时会
 * **重启进程**，所以它**不能**受依赖影响：DB 抖一下就把进程杀掉是灾难（重启不解决问题，
 * 只会把在飞请求全判死、把连接池重建一遍）。
 *
 * `/readyz` 回答的是「现在能不能接流量」—— readiness。它**必须**受依赖影响：DB 不可用时
 * 反代应当把我们摘出上游池（503），而不是继续把请求打进来换一堆 500。
 *
 * 于是两个端点的判据天然相反，语义不能用同一个端点表达。用例把这条写成断言：
 * **停 DB ⇒ `/readyz` 非 200 而 `/healthz` 仍 200**。
 *
 * ## ② 检查两件事，且都是**真往返**（不是「配置读到了」）
 *
 *  · `db`：连接池上跑 `SELECT 1`（`db/client.ts` 那**一个**池，不新建连接）；
 *  · `storage`：对一枚**永远不会存在**的探针键做 `head()`。`head` 的语义是
 *    「存在 ⇒ 元数据 / 不存在 ⇒ null / 通不了 ⇒ 抛」，因此 `null` 正是「存储可达且正常」
 *    的信号 —— 不需要预先在桶里放一个探针对象（那会让部署多一步手工动作，且对象缺失时
 *    就误报不健康）。两个驱动（local / s3）都满足这个语义；s3 上桶不存在会抛，
 *    那也正是该报的「没准备好」。
 *
 * ## ③ 每个检查各自带超时，且**失败不外泄**
 *
 * DB 不可达时 `SELECT 1` 可能挂到连接池的 `connect_timeout`（10s）—— 一个探针挂 10s
 * 会让编排的重启/摘流动作排队。这里每个检查各自 `Promise.race` 一个短超时
 * （`probeTimeoutMs`，默认 2000ms），超时即判 fail。
 *
 * 响应体**不含**错误文本/堆栈/连接串：`/readyz` 是匿名可达的，失败原因只进日志
 * （`request.log.warn`，带 check 名与错误消息）。响应里只有 `ok` / `status` / `durationMs`。
 *
 * ## ④ 形状
 *
 * ```json
 * { "ok": false, "service": "corum-cloud", "version": "0.1.0", "uptimeSeconds": 42,
 *   "checks": { "db": {"status":"fail","durationMs":2000},
 *               "storage": {"status":"ok","durationMs":1} } }
 * ```
 *
 * 全绿 ⇒ **200**；任一 fail ⇒ **503**。不加 BE‑4 信封：与 `/healthz` 同一个理由
 * —— 探针的消费者是编排与监控，它们读的是**状态码**，信封只会多一层解析。
 *
 * @module src/http/ready
 */

/** 探针键前缀（`assertObjectKey()` 放行；这个对象永远不会被写） */
export const READINESS_PROBE_KEY = 'health/readyz-probe'

/** 单个检查的默认超时（毫秒）。 */
export const DEFAULT_PROBE_TIMEOUT_MS = 2000

/** 单个检查的结论。 */
export interface ReadinessCheck {
  readonly status: 'ok' | 'fail'
  readonly durationMs: number
}

/** `/readyz` 的响应体（见文件头④）。 */
export interface ReadinessPayload {
  readonly ok: boolean
  readonly service: string
  readonly version: string
  readonly uptimeSeconds: number
  readonly checks: {
    readonly db: ReadinessCheck
    readonly storage: ReadinessCheck
  }
}

/** 探针依赖（都是 `buildApp` 里那**一个**实例；本模块不新建池、不新建存储驱动）。 */
export interface ReadinessProbeDeps {
  readonly db: CorumCloudDb
  readonly storage: ObjectStorage
  /** 每个检查的超时（毫秒；缺省 `DEFAULT_PROBE_TIMEOUT_MS`）。 */
  readonly probeTimeoutMs?: number | undefined
}

/** 超时哨兵：`Promise.race` 的第二种结局（不用抛错表达，避免与检查自身的异常混淆）。 */
const TIMED_OUT = Symbol('readiness-timeout')

/** 给一个检查套上超时；超时/抛错都折成 `'fail'`（原因由调用方记日志）。 */
async function runCheck(
  probe: () => Promise<unknown>,
  timeoutMs: number,
): Promise<{ status: 'ok' | 'fail'; durationMs: number; error: unknown }> {
  const startedAt = Date.now()
  let timer: NodeJS.Timeout | undefined
  try {
    const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs)
      // 不阻止进程退出（探针不该延长生命周期）
      timer.unref?.()
    })
    const outcome = await Promise.race([probe(), timeout])
    const durationMs = Date.now() - startedAt
    if (outcome === TIMED_OUT) {
      return { status: 'fail', durationMs, error: new Error(`probe timed out after ${timeoutMs}ms`) }
    }
    return { status: 'ok', durationMs, error: null }
  } catch (error) {
    return { status: 'fail', durationMs: Date.now() - startedAt, error }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** DB 存活检查：在**现有**连接池上跑 `SELECT 1`。 */
export async function probeDatabase(db: CorumCloudDb, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS): Promise<ReadinessCheck> {
  const result = await runCheck(() => db.execute(sql`select 1`), timeoutMs)
  return { status: result.status, durationMs: result.durationMs }
}

/** 存储存活检查：对永不存在的探针键 `head()`（见文件头②）。 */
export async function probeStorage(
  storage: ObjectStorage,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<ReadinessCheck> {
  const result = await runCheck(() => storage.head(READINESS_PROBE_KEY), timeoutMs)
  return { status: result.status, durationMs: result.durationMs }
}

export interface RegisterReadyRouteOptions extends ReadinessProbeDeps {
  readonly service: string
  readonly version: string
  /** 与 `/healthz` 同一个时间源（`buildApp` 的 `now`）。 */
  readonly uptimeSeconds: () => number
  readonly probeTimeoutMs?: number | undefined
}

/**
 * 装 `GET /readyz`（挂**根实例**，路径就是 `/readyz` —— 与 `/healthz` 同级，
 * 不带 `/api/v1` 前缀：编排探针不该认识业务前缀）。
 */
export function registerReadyRoute(
  app: FastifyInstance,
  options: RegisterReadyRouteOptions,
): void {
  const timeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS

  app.get('/readyz', async (request, reply): Promise<ReadinessPayload> => {
    // 两个检查**并行**（顺序执行会把延迟相加：DB 慢的时候存储本来没事也会被判超时）
    const [dbCheck, storageCheck] = await Promise.all([
      probeDatabase(options.db, timeoutMs).catch((error: unknown) => {
        // 理论上 probeDatabase 自己已经兜住异常；这里只防「它自己坏了」
        request.log.warn({ check: 'db', err: String(error) }, 'readyz: DB 探针异常')
        return { status: 'fail' as const, durationMs: 0 }
      }),
      probeStorage(options.storage, timeoutMs).catch((error: unknown) => {
        request.log.warn({ check: 'storage', err: String(error) }, 'readyz: 存储探针异常')
        return { status: 'fail' as const, durationMs: 0 }
      }),
    ])

    if (dbCheck.status === 'fail' || storageCheck.status === 'fail') {
      // 失败原因只进日志（`/readyz` 匿名可达，不外泄依赖的内部细节）
      request.log.warn(
        {
          db: dbCheck.status,
          storage: storageCheck.status,
          dbDurationMs: dbCheck.durationMs,
          storageDurationMs: storageCheck.durationMs,
        },
        'readyz: 依赖未就绪（503）',
      )
      reply.code(503)
    }

    return {
      ok: dbCheck.status === 'ok' && storageCheck.status === 'ok',
      service: options.service,
      version: options.version,
      uptimeSeconds: options.uptimeSeconds(),
      checks: { db: dbCheck, storage: storageCheck },
    }
  })
}