import { sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'

import { DEFAULT_READYZ_PROBE_CACHE_MS } from '../config.js'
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
 *  · `storage`：`put(READINESS_PROBE_KEY)` 写一枚 **4 字节**的探针对象 → 通了就是
 *    「存储可读**且可写**」→ 立刻 `delete()` 删掉。
 *
 * **为什么不能只 `head()`（2026‑12 修正，本文件曾经的缺陷）**：旧实现对一枚**永远不会存在**
 * 的键做 `head()`，把「返回 `null`」当成「存储可达」。但 `head` 只验**读可达**：
 * 磁盘写满 / 存储被挂成只读 / 权限降级成只读时，`head` 仍然正常返回 `null` ⇒ `/readyz`
 * 200，而**每次上传都会 500**。发布门（`deploy_release` 与 `scripts/rollback.sh`）等的
 * 正是 readyz 转绿，于是「readyz 假绿」会让**部署/回滚报告成功而服务实际上传不了**
 * —— 同一个「探活只验一半」家族的最后一条。
 *
 * 探针键是**固定**的（`health/readyz-probe`），因此不需要部署时手工预置任何对象：
 * 探针自己写、自己删；正常路径上不留对象（`delete` 幂等，不存在时返回 `false` 不抛）。
 * `delete` 失败**不判 fail**（只 warn）：探针自己留下的垃圾不该把服务报成不健康，而
 * 原始失败（`put` 抛错/超时）必须原样向上抛 —— 所以清理写在 `finally` 里且自己吞异常。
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
 * ## ⑤ 成功结果有短 TTL 缓存（写放大控制）
 *
 * `/readyz` 可能被反代/监控每几秒打一次，而探针现在**会写一个对象**。于是成功结果按
 * `probeCacheMs`（默认 10000ms，`READYZ_PROBE_CACHE_MS` 可调）缓存：TTL 内后续请求直接
 * 返回上次结论，不再碰存储。
 *
 * **只缓存成功**：失败不缓存（恢复必须立刻可见）。命中缓存不改变响应形状 —— 此时
 * `durationMs` 报的是**上次真实往返**的耗时（不是 0，免得监控把「被缓存」误读成
 * 「探针瞬间完成」）。缓存是**进程级**的（按存储实例区分，见 `storageProbeCache`）；
 * 测试用 `probeCacheMs: 0` 关闭它，否则「停存储 ⇒ 503」那类用例会被上一次成功掩盖。
 *
 * @module src/http/ready
 */

/** 探针键（**固定键**；探针会短暂写这个对象，随后删掉 —— 部署无需预置任何对象）。 */
export const READINESS_PROBE_KEY = 'health/readyz-probe'

/**
 * 探针写入的负载：**4 字节**。
 *
 * 只要能让驱动真的碰一次底层（local 落盘 / s3 一次 PUT），字节数无关紧要；取极小值是为了
 * 让「每 10s 一次探针」的写放大可以忽略。
 */
export const READINESS_PROBE_BODY = Buffer.from('ping')

/** 单个检查的默认超时（毫秒）。 */
export const DEFAULT_PROBE_TIMEOUT_MS = 2000

/** 存储探针**成功结果**的默认缓存 TTL（毫秒；见文件头⑤，`probeCacheMs: 0` 关闭）。 */
export const DEFAULT_PROBE_CACHE_MS = DEFAULT_READYZ_PROBE_CACHE_MS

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

/** 缓存的一条成功记录（`at` = 那次**真实往返**结束的时刻，供 TTL 判定）。 */
interface StorageProbeCacheEntry {
  readonly at: number
  readonly durationMs: number
}

/**
 * 存储探针的**进程级**成功缓存（见文件头⑤）。
 *
 * 按**存储实例**分键（`WeakMap`）而不是一个全局时间戳：同一个进程里可能同时活着多个
 * `ObjectStorage`（测试就是如此 —— 每个用例注入自己的桩），全局时间戳会让「A 存储成功」
 * 掩盖「B 存储只读」。`WeakMap` 还顺带保证被丢弃的存储实例不会拖住内存。
 *
 * **只存成功**：失败时这个键被删掉（`probeStorage` 里），所以恢复立刻可见。
 */
const storageProbeCache = new WeakMap<ObjectStorage, StorageProbeCacheEntry>()

/** 存储探针的可选行为（缓存 TTL / 时钟 / 清理失败的告警出口）。 */
export interface StorageProbeOptions {
  /** 成功结果的缓存 TTL（毫秒；缺省 `DEFAULT_PROBE_CACHE_MS`，**`0` = 关闭缓存**）。 */
  readonly cacheMs?: number | undefined
  /** 时钟（毫秒；缺省 `Date.now`）。测试注入它就能确定性地验 TTL 边界。 */
  readonly now?: (() => number) | undefined
  /** `delete()` 清理失败时的出口（缺省不记：`probeStorage` 也可以被无日志的调用方直接用）。 */
  readonly onCleanupError?: ((error: unknown) => void) | undefined
}

/**
 * 真往返 + 自清理：写探针对象，**无论成败**都尝试删掉它（见文件头②）。
 *
 * 清理放在 `finally` 里且自己吞掉异常，因此：
 *  · 正常路径不留下对象（`delete` 幂等，对象不存在返回 `false` 不抛）；
 *  · 清理失败**不掩盖** `put` 的原始错误（原始错误照常向上抛 → 判 fail）；
 *  · 清理失败单独成一条时也只 warn，**不**把健康实例报成不健康。
 */
async function writeAndRemoveProbeObject(
  storage: ObjectStorage,
  onCleanupError: ((error: unknown) => void) | undefined,
): Promise<void> {
  try {
    await storage.put(READINESS_PROBE_KEY, READINESS_PROBE_BODY)
  } finally {
    try {
      await storage.delete(READINESS_PROBE_KEY)
    } catch (error) {
      // 只 warn：探针自己留下的垃圾不该让 /readyz 变红（变红会摘流量 / 拦住发布门）
      onCleanupError?.(error)
    }
  }
}

/**
 * 存储存活检查：**真往返** —— `put` 极小探针对象 → `delete` 掉（见文件头②）。
 *
 * `head()` 验不出「写不进去」（磁盘满 / 只读挂载 / 权限只读时它照样返回 `null`），
 * 所以判据必须是写。成功结果按 `options.cacheMs` 缓存（只缓存成功，见文件头⑤）。
 */
export async function probeStorage(
  storage: ObjectStorage,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  options: StorageProbeOptions = {},
): Promise<ReadinessCheck> {
  const cacheMs = options.cacheMs ?? DEFAULT_PROBE_CACHE_MS
  const now = options.now ?? Date.now

  if (cacheMs > 0) {
    const cached = storageProbeCache.get(storage)
    if (cached !== undefined && now() - cached.at < cacheMs) {
      return { status: 'ok', durationMs: cached.durationMs }
    }
  }

  const result = await runCheck(
    () => writeAndRemoveProbeObject(storage, options.onCleanupError),
    timeoutMs,
  )

  if (cacheMs > 0) {
    if (result.status === 'ok') {
      storageProbeCache.set(storage, { at: now(), durationMs: result.durationMs })
    } else {
      // 失败不缓存（并顺手清掉可能存在的旧成功记录 ⇒ 恢复立刻可见）
      storageProbeCache.delete(storage)
    }
  }

  return { status: result.status, durationMs: result.durationMs }
}

export interface RegisterReadyRouteOptions extends ReadinessProbeDeps {
  readonly service: string
  readonly version: string
  /** 与 `/healthz` 同一个时间源（`buildApp` 的 `now`）。 */
  readonly uptimeSeconds: () => number
  readonly probeTimeoutMs?: number | undefined
  /**
   * 存储探针**成功结果**的缓存 TTL（毫秒；缺省 `DEFAULT_PROBE_CACHE_MS`，`0` = 关闭）。
   *
   * 生产由 `config.readiness.probeCacheMs`（`READYZ_PROBE_CACHE_MS`）给值；测试给 `0`
   * 以免「停存储 ⇒ 503」被上一次成功掩盖。
   */
  readonly probeCacheMs?: number | undefined
  /** 缓存的时间源（缺省 `Date.now`）；`buildApp` 的 `now`，测试可注入。 */
  readonly now?: (() => number) | undefined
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
  const cacheMs = options.probeCacheMs ?? DEFAULT_PROBE_CACHE_MS
  const now = options.now ?? Date.now

  app.get('/readyz', async (request, reply): Promise<ReadinessPayload> => {
    // 两个检查**并行**（顺序执行会把延迟相加：DB 慢的时候存储本来没事也会被判超时）
    const [dbCheck, storageCheck] = await Promise.all([
      probeDatabase(options.db, timeoutMs).catch((error: unknown) => {
        // 理论上 probeDatabase 自己已经兜住异常；这里只防「它自己坏了」
        request.log.warn({ check: 'db', err: String(error) }, 'readyz: DB 探针异常')
        return { status: 'fail' as const, durationMs: 0 }
      }),
      probeStorage(options.storage, timeoutMs, {
        cacheMs,
        now,
        // 探针对象的清理失败只 warn（不影响判据），但必须留痕：留垃圾说明存储行为已经不对了
        onCleanupError: (error: unknown) => {
          request.log.warn(
            { check: 'storage', key: READINESS_PROBE_KEY, err: String(error) },
            'readyz: 探针对象清理失败（不影响判定）',
          )
        },
      }).catch((error: unknown) => {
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