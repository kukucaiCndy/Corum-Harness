import { createHash } from 'node:crypto'

import type { FastifyReply, FastifyRequest } from 'fastify'

import { ConfigError } from '../config.js'
import { apiErrors } from './errors.js'

/**
 * 分桶限流（SEC‑1）+ 进程内内存后端（**P0 已接受的权衡，F‑12f：不许藏着不写**）。
 *
 * ---
 * ## ⚠️ 后端 = 进程内内存（P0 单实例）
 *
 * 计数活在**本进程的 `Map`** 里：
 *  · 单实例部署下语义正确；
 *  · **多实例 / 滚动发布时每个实例各算一份** ⇒ 实际配额会变成 `N × 阈值`，且实例重启
 *    即清零。P0 的拓扑是**单机 compose 单 server 进程**（architecture.md 落值），所以
 *    这是**明确接受**的权衡，不是遗漏；
 *  · 多实例化时必须换成 Redis（或任意共享计数后端）—— 已登记为 **P1‑13**。
 *    换的时候只需替换 `RateLimiter` 这一层（本文件的接口就是替换边界），阈值/桶名/双维
 *    语义与端点声明都不用动。
 *
 * 上面这段必须同时进 README（F‑12f 的原文要求：文档写明，不许只在代码里）。
 * 本单元不改 README（文件面在别的 worker 手上），已报给主 Agent 补一段。
 * ---
 *
 * ## 桶清单：**12 个**（step-02 SEC‑1 标题写「9 个」，正文列了 12 个名字 —— 计数笔误）
 *
 * login / register / recover / auth / refresh / upload / device-code / device-poll /
 * device-approve / search / download / review。
 *
 * 每个桶**独立配额**（打满登录桶不影响检索桶 —— SEC‑1①）。桶名是**线上判据**（出现在
 * `429` 的 `details.bucket` 上），改名等于改契约。
 *
 * ## 双维：IP + 账户（SEC‑1③）
 *
 * 每个桶在 `dimensions` 里声明自己按哪几维计：
 *  · **只按 IP**：同 IP 换着账户爆破会被 IP 桶拦住；
 *  · **只按账户**：同账户换着 IP 打（肉鸡）会被账户桶拦住；
 *  · **两维都有**：两把锁都要过，任一超限即 `429`（`details.dimension` 指出是哪一把）。
 *
 * 声明了某一维而调用方没给该维的标识 ⇒ **当场抛错**（`RateLimitKeysError`）。理由：
 * 静默跳过一维等于把这道锁悄悄拆掉，而线上表现是「限流看起来在工作」（另一维仍在计数）。
 *
 * ## 时钟可注入（`now` 选项）
 *
 * 窗口是时间判据，测试不能靠 `sleep`：`createRateLimiter({ now })` 注入毫秒时间源，
 * `Retry-After` 与窗口滚动都由它推出（与 `domains/auth/clock.ts` 同一套纪律）。
 *
 * ## `slow_down` 与硬上限是两件事（SEC‑1⑤）
 *
 * `device-poll` 桶只是**硬上限**（防炸库/防 DoS）。RFC 8628 的 `slow_down` 是**协议退避**：
 * 由 `device_codes.interval_s` / `last_polled_at` 判定、由 Step 3 消费。两者**互不替代**，
 * 也不在同一个函数里混合判断 —— 本文件只提供那个硬上限。
 *
 * ## `device-approve` 的失败冷却（F‑3）
 *
 * 批准页的 userCode 是**人读短码**（10 分钟有效、可猜），所以除了粗粒度桶之外还要有
 * **失败冷却**：同 `IP + 会话 + userCode` 的失败尝试达到 `maxFailures` 次 ⇒ 该键进入
 * `cooldownSeconds` 冷却，冷却期内**连查都不查 DB** 直接 `429`（这是防枚举的关键：
 * 否则一秒几千次猜测仍能靠字典刷完码空间）。成功一次即清空计数。
 */

/** 12 个桶名（顺序即文档顺序；**线上判据**，不要改名）。 */
export const RATE_LIMIT_BUCKETS = [
  'login',
  'register',
  'recover',
  'auth',
  'refresh',
  'upload',
  'device-code',
  'device-poll',
  'device-approve',
  'search',
  'download',
  'review',
] as const

export type RateLimitBucket = (typeof RATE_LIMIT_BUCKETS)[number]

/** 计数维度（`ip` = 来源地址，`account` = 用户/邮箱/设备码等调用方身份）。 */
export type RateLimitDimension = 'ip' | 'account'

export interface BucketPolicy {
  /** 窗口内允许的次数。 */
  limit: number
  /** 窗口长度（秒）。 */
  windowSeconds: number
  /** 该桶按哪几维计（至少一维）。 */
  dimensions: readonly RateLimitDimension[]
}

/** `device-approve` 的失败冷却策略（F‑3）。 */
export interface DeviceApproveGuardPolicy {
  /** 窗口内允许的失败次数；达到即进冷却。 */
  maxFailures: number
  /** 失败计数的统计窗口（秒）。 */
  windowSeconds: number
  /** 达到失败上限后的冷却时长（秒）；冷却期内直接 429。 */
  cooldownSeconds: number
}

export interface RateLimits {
  buckets: Readonly<Record<RateLimitBucket, BucketPolicy>>
  deviceApproveGuard: DeviceApproveGuardPolicy
  /** 计数表的有界上限（超过后按最早插入先淘汰）。 */
  maxEntries: number
  /** 过期条目清理间隔（秒）—— 惰性清理，不引定时器。 */
  sweepIntervalSeconds: number
}

/**
 * 默认阈值（全部 env 可调 —— 见 `resolveRateLimits`）。
 *
 * 取值口径：按「正常用户绝碰不到，脚本一定会碰到」定。
 *  · `login` 10/5min：够一个人手滑三次以上；
 *  · `device-poll` 120/5min：`interval` 默认 5s ⇒ 正常轮询 60 次/5min，留一倍余量；
 *  · `search` / `download` 120/1min：公开端点，成本低但要有天花板。
 */
export const DEFAULT_RATE_LIMITS: RateLimits = {
  buckets: {
    login: { limit: 10, windowSeconds: 300, dimensions: ['ip', 'account'] },
    register: { limit: 5, windowSeconds: 3600, dimensions: ['ip'] },
    recover: { limit: 5, windowSeconds: 3600, dimensions: ['ip', 'account'] },
    auth: { limit: 20, windowSeconds: 300, dimensions: ['ip', 'account'] },
    refresh: { limit: 60, windowSeconds: 300, dimensions: ['ip'] },
    upload: { limit: 20, windowSeconds: 3600, dimensions: ['ip', 'account'] },
    'device-code': { limit: 10, windowSeconds: 600, dimensions: ['ip'] },
    'device-poll': { limit: 120, windowSeconds: 300, dimensions: ['ip'] },
    'device-approve': { limit: 10, windowSeconds: 600, dimensions: ['ip'] },
    search: { limit: 120, windowSeconds: 60, dimensions: ['ip'] },
    download: { limit: 120, windowSeconds: 60, dimensions: ['ip'] },
    review: { limit: 10, windowSeconds: 3600, dimensions: ['ip', 'account'] },
  },
  deviceApproveGuard: { maxFailures: 10, windowSeconds: 600, cooldownSeconds: 600 },
  maxEntries: 20_000,
  sweepIntervalSeconds: 60,
}

/** env 键名：`RATE_LIMIT_<BUCKET_UPPER_SNAKE>_{LIMIT,WINDOW_SECONDS}`。 */
export function rateLimitEnvKey(
  bucket: RateLimitBucket,
  field: 'LIMIT' | 'WINDOW_SECONDS',
): string {
  return `RATE_LIMIT_${bucket.replace(/-/g, '_').toUpperCase()}_${field}`
}

function readPositiveInt(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
): number {
  const raw = env[key]
  if (raw === undefined || raw.trim() === '') return fallback
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    // 值不打印（与 config.ts 同一纪律：报键名与原因）
    throw new ConfigError(`${key} 必须是正整数（当前值不合法；值不打印）`)
  }
  return parsed
}

/**
 * 合成最终阈值：默认值 + 逐桶 env 覆盖。**纯函数**（`env` 由调用方给）。
 *
 * 为什么这里读 `env` 而不是 `process.env`：`src/config.ts` 是运行期**唯一**的 env 读点
 * （该文件的文件头写明了这条纪律）。本函数把 env **当参数**收下，由 config 侧一行
 * `rateLimits: resolveRateLimits(env)` 接线 —— 于是「谁生效」只有一处答案，
 * 而且测试可以直接构造 env 字典验覆盖，不必污染进程环境。
 */
export function resolveRateLimits(env: NodeJS.ProcessEnv = {}): RateLimits {
  const buckets = {} as Record<RateLimitBucket, BucketPolicy>
  for (const bucket of RATE_LIMIT_BUCKETS) {
    const base = DEFAULT_RATE_LIMITS.buckets[bucket]
    buckets[bucket] = {
      limit: readPositiveInt(env, rateLimitEnvKey(bucket, 'LIMIT'), base.limit),
      windowSeconds: readPositiveInt(
        env,
        rateLimitEnvKey(bucket, 'WINDOW_SECONDS'),
        base.windowSeconds,
      ),
      dimensions: base.dimensions,
    }
  }
  return {
    buckets,
    deviceApproveGuard: {
      maxFailures: readPositiveInt(
        env,
        'RATE_LIMIT_DEVICE_APPROVE_MAX_FAILURES',
        DEFAULT_RATE_LIMITS.deviceApproveGuard.maxFailures,
      ),
      windowSeconds: readPositiveInt(
        env,
        'RATE_LIMIT_DEVICE_APPROVE_WINDOW_SECONDS',
        DEFAULT_RATE_LIMITS.deviceApproveGuard.windowSeconds,
      ),
      cooldownSeconds: readPositiveInt(
        env,
        'RATE_LIMIT_DEVICE_APPROVE_COOLDOWN_SECONDS',
        DEFAULT_RATE_LIMITS.deviceApproveGuard.cooldownSeconds,
      ),
    },
    maxEntries: readPositiveInt(env, 'RATE_LIMIT_MAX_ENTRIES', DEFAULT_RATE_LIMITS.maxEntries),
    sweepIntervalSeconds: readPositiveInt(
      env,
      'RATE_LIMIT_SWEEP_INTERVAL_SECONDS',
      DEFAULT_RATE_LIMITS.sweepIntervalSeconds,
    ),
  }
}

/** 计数键：声明了某维却没给标识 ⇒ 抛它（静默跳过一维 = 静默拆锁，不允许）。 */
export class RateLimitKeysError extends Error {
  readonly bucket: RateLimitBucket
  readonly dimension: RateLimitDimension

  constructor(bucket: RateLimitBucket, dimension: RateLimitDimension) {
    super(`限流桶 ${bucket} 声明了 ${dimension} 维，但调用方没有提供该维标识`)
    this.name = 'RateLimitKeysError'
    this.bucket = bucket
    this.dimension = dimension
  }
}

export interface RateLimitKeys {
  /** 来源 IP（`request.ip`；`trustProxy` 关闭时不可伪造）。 */
  ip: string
  /** 调用方身份：邮箱（匿名端点）/ userId / deviceCode 摘要。 */
  account?: string | undefined
}

export interface RateLimitDecision {
  allowed: boolean
  bucket: RateLimitBucket
  /** 超限时被哪一维拦住；未超限为 `null`。 */
  dimension: RateLimitDimension | null
  limit: number
  /** 最紧那一维的剩余次数（`0` 表示这次已经用完了配额）。 */
  remaining: number
  /** 建议等待秒数（`429` 的 `Retry-After`）；未超限为 `0`。 */
  retryAfterSeconds: number
  windowSeconds: number
}

export interface ApproveGuardKeys {
  ip: string
  /** 网页会话 id（WebSession）；匿名猜测也按 ip 计。 */
  sessionId: string
  /** 提交的 userCode（归一化后的大写形态）。 */
  userCode: string
}

export interface ApproveGuardDecision {
  allowed: boolean
  /** 冷却中 ⇒ 直接 429 且**不查库**。 */
  retryAfterSeconds: number
  /** 本窗口内还剩几次失败机会。 */
  failuresLeft: number
}

export interface RateLimiterOptions {
  limits?: RateLimits | undefined
  /** 毫秒时间源（缺省 `Date.now`；测试注入以验窗口边界）。 */
  now?: (() => number) | undefined
}

export interface RateLimiter {
  readonly limits: RateLimits
  /** 计数一次（超限也计数，最多记到 `limit + 1`）；返回判定。 */
  consume(bucket: RateLimitBucket, keys: RateLimitKeys): RateLimitDecision
  /** 只读判定（不计数）。 */
  peek(bucket: RateLimitBucket, keys: RateLimitKeys): RateLimitDecision
  /** 冷却判定（只读，不计数）。 */
  checkApproveGuard(keys: ApproveGuardKeys): ApproveGuardDecision
  /** 记一次失败；达到上限即进冷却并返回判定。 */
  recordApproveFailure(keys: ApproveGuardKeys): ApproveGuardDecision
  /** 成功一次 ⇒ 清空该键的失败计数（不留「差一次就冷却」的残留）。 */
  recordApproveSuccess(keys: ApproveGuardKeys): void
  /** 惰性清理过期条目，返回清掉的条数。 */
  sweep(): number
  /** 当前条目数（有界性用例断言它 ≤ `maxEntries`）。 */
  size(): number
  /** 清空（仅测试用）。 */
  reset(): void
}

interface CounterEntry {
  count: number
  /** 窗口起点（毫秒）。 */
  windowStartMs: number
  /** 到期时刻（毫秒）= 窗口终点；过期即可清。 */
  expiresAtMs: number
}

interface ApproveEntry {
  failures: number
  windowStartMs: number
  cooldownUntilMs: number
  expiresAtMs: number
}

function digest(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u0000'), 'utf8').digest('base64url').slice(0, 22)
}

/**
 * 造一个限流器（进程内）。
 *
 * 有界性：两张表合计条目数受 `maxEntries` 约束 —— 插入时若已满，先清过期条目，
 * 仍满就按**插入顺序**淘汰最早的（`Map` 保序；更新时 delete+set 让顺序近似 LRU）。
 * 于是「攻击者用海量随机 IP 打进来」不会把内存打爆（F‑12f 的另一半：有界）。
 */
export function createRateLimiter(options: RateLimiterOptions = {}): RateLimiter {
  const limits = options.limits ?? DEFAULT_RATE_LIMITS
  const now = options.now ?? (() => Date.now())

  const counters = new Map<string, CounterEntry>()
  const approve = new Map<string, ApproveEntry>()
  let nextSweepAtMs = 0

  function totalSize(): number {
    return counters.size + approve.size
  }

  function evictIfNeeded(nowMs: number): void {
    if (totalSize() < limits.maxEntries) return
    sweepInternal(nowMs)
    while (totalSize() >= limits.maxEntries) {
      const oldestCounter = counters.keys().next()
      if (!oldestCounter.done) {
        counters.delete(oldestCounter.value)
        continue
      }
      const oldestApprove = approve.keys().next()
      if (!oldestApprove.done) {
        approve.delete(oldestApprove.value)
        continue
      }
      return
    }
  }

  function sweepInternal(nowMs: number): number {
    let removed = 0
    for (const [key, entry] of counters) {
      if (entry.expiresAtMs <= nowMs) {
        counters.delete(key)
        removed += 1
      }
    }
    for (const [key, entry] of approve) {
      if (entry.expiresAtMs <= nowMs && entry.cooldownUntilMs <= nowMs) {
        approve.delete(key)
        removed += 1
      }
    }
    nextSweepAtMs = nowMs + limits.sweepIntervalSeconds * 1000
    return removed
  }

  function maybeSweep(nowMs: number): void {
    if (nowMs >= nextSweepAtMs) sweepInternal(nowMs)
  }

  function counterKey(bucket: RateLimitBucket, dimension: RateLimitDimension, value: string): string {
    return `${bucket}:${dimension}:${digest([value])}`
  }

  function requiredKeys(
    bucket: RateLimitBucket,
    keys: RateLimitKeys,
  ): { dimension: RateLimitDimension; key: string }[] {
    const policy = limits.buckets[bucket]
    const out: { dimension: RateLimitDimension; key: string }[] = []
    for (const dimension of policy.dimensions) {
      const value = dimension === 'ip' ? keys.ip : keys.account
      if (typeof value !== 'string' || value.trim() === '') {
        throw new RateLimitKeysError(bucket, dimension)
      }
      out.push({ dimension, key: counterKey(bucket, dimension, value.trim()) })
    }
    return out
  }

  function evaluate(
    bucket: RateLimitBucket,
    keys: RateLimitKeys,
    increment: boolean,
  ): RateLimitDecision {
    const policy = limits.buckets[bucket]
    const nowMs = now()
    if (increment) maybeSweep(nowMs)
    const targets = requiredKeys(bucket, keys)

    let blockedDimension: RateLimitDimension | null = null
    let minRemaining = policy.limit
    let worstRetryAfterSeconds = 0
    let limitReached = false

    for (const target of targets) {
      let entry = counters.get(target.key)
      if (entry === undefined || entry.expiresAtMs <= nowMs) {
        entry = {
          count: 0,
          windowStartMs: nowMs,
          expiresAtMs: nowMs + policy.windowSeconds * 1000,
        }
      }
      if (increment) {
        // 最多记到 limit+1：再多也是同一个判定，不值得让计数无界增长
        entry.count = Math.min(entry.count + 1, policy.limit + 1)
        // delete+set ⇒ 近似 LRU（把刚用过的键挪到插入顺序末尾）
        counters.delete(target.key)
        counters.set(target.key, entry)
        evictIfNeeded(nowMs)
      }

      const exceeded = entry.count > policy.limit
      const remaining = Math.max(0, policy.limit - entry.count)
      if (remaining < minRemaining) minRemaining = remaining
      if (entry.count >= policy.limit) limitReached = true
      if (exceeded) {
        if (blockedDimension === null) blockedDimension = target.dimension
        const retryAfter = Math.ceil((entry.expiresAtMs - nowMs) / 1000)
        if (retryAfter > worstRetryAfterSeconds) worstRetryAfterSeconds = retryAfter
      }
    }

    return {
      allowed: blockedDimension === null,
      bucket,
      dimension: blockedDimension,
      limit: policy.limit,
      remaining: minRemaining,
      // 恰好用满（count === limit）时这次仍放行，但下一次会被拒 ⇒ Retry-After 先给出
      retryAfterSeconds:
        blockedDimension === null
          ? limitReached
            ? Math.max(1, worstRetryAfterSeconds)
            : 0
          : Math.max(1, worstRetryAfterSeconds),
      windowSeconds: policy.windowSeconds,
    }
  }

  function approveKey(keys: ApproveGuardKeys): string {
    return `approve:${digest([keys.ip, keys.sessionId, keys.userCode.trim().toUpperCase()])}`
  }

  function readApprove(keys: ApproveGuardKeys, nowMs: number): ApproveEntry {
    const key = approveKey(keys)
    const existing = approve.get(key)
    if (
      existing === undefined ||
      (existing.expiresAtMs <= nowMs && existing.cooldownUntilMs <= nowMs)
    ) {
      return {
        failures: 0,
        windowStartMs: nowMs,
        cooldownUntilMs: 0,
        expiresAtMs: nowMs + limits.deviceApproveGuard.windowSeconds * 1000,
      }
    }
    // 统计窗口已过（但仍在冷却中）⇒ 失败计数重新开始，冷却继续有效
    if (existing.expiresAtMs <= nowMs) {
      return {
        failures: 0,
        windowStartMs: nowMs,
        cooldownUntilMs: existing.cooldownUntilMs,
        expiresAtMs: nowMs + limits.deviceApproveGuard.windowSeconds * 1000,
      }
    }
    return existing
  }

  function approveDecision(entry: ApproveEntry, nowMs: number): ApproveGuardDecision {
    if (entry.cooldownUntilMs > nowMs) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.cooldownUntilMs - nowMs) / 1000)),
        failuresLeft: 0,
      }
    }
    return {
      allowed: true,
      retryAfterSeconds: 0,
      failuresLeft: Math.max(0, limits.deviceApproveGuard.maxFailures - entry.failures),
    }
  }

  return {
    limits,
    consume(bucket, keys) {
      return evaluate(bucket, keys, true)
    },
    peek(bucket, keys) {
      return evaluate(bucket, keys, false)
    },
    checkApproveGuard(keys) {
      const nowMs = now()
      maybeSweep(nowMs)
      return approveDecision(readApprove(keys, nowMs), nowMs)
    },
    recordApproveFailure(keys) {
      const nowMs = now()
      maybeSweep(nowMs)
      const key = approveKey(keys)
      const entry = readApprove(keys, nowMs)
      if (entry.cooldownUntilMs > nowMs) {
        approve.set(key, entry)
        return approveDecision(entry, nowMs)
      }
      entry.failures += 1
      if (entry.failures >= limits.deviceApproveGuard.maxFailures) {
        entry.cooldownUntilMs = nowMs + limits.deviceApproveGuard.cooldownSeconds * 1000
        entry.expiresAtMs = Math.max(entry.expiresAtMs, entry.cooldownUntilMs)
      }
      approve.delete(key)
      approve.set(key, entry)
      evictIfNeeded(nowMs)
      return approveDecision(entry, nowMs)
    },
    recordApproveSuccess(keys) {
      approve.delete(approveKey(keys))
    },
    sweep() {
      return sweepInternal(now())
    },
    size() {
      return totalSize()
    },
    reset() {
      counters.clear()
      approve.clear()
      nextSweepAtMs = 0
    },
  }
}

/** `Retry-After` 的响应头名（单一定义；用例与路由都从这里取）。 */
export const RETRY_AFTER_HEADER = 'retry-after'

/** 取来源 IP（`trustProxy: false` ⇒ `request.ip` 不可被 `X-Forwarded-For` 伪造）。 */
export function clientIpOf(request: FastifyRequest): string {
  const ip = request.ip
  return typeof ip === 'string' && ip !== '' ? ip : 'unknown'
}

export interface EnforceRateLimitInput {
  bucket: RateLimitBucket
  keys: RateLimitKeys
  message?: string | undefined
}

/**
 * 计数并放行 / 抛 `429`（**路由里的一行接入点**）。
 *
 * `429` 的三件套都齐：状态码、`Retry-After` 头（秒）、统一错误信封
 * （`error.code = rate_limited`，`details` 带 `bucket` / 维度 / 阈值 / 等待秒数）。
 */
export function enforceRateLimit(
  reply: FastifyReply,
  limiter: RateLimiter,
  input: EnforceRateLimitInput,
): RateLimitDecision {
  const decision = limiter.consume(input.bucket, input.keys)
  if (decision.allowed) return decision

  reply.header(RETRY_AFTER_HEADER, String(decision.retryAfterSeconds))
  throw apiErrors.rateLimited(input.message ?? '请求过于频繁，请稍后重试', {
    bucket: decision.bucket,
    dimension: decision.dimension,
    limit: decision.limit,
    windowSeconds: decision.windowSeconds,
    retryAfterSeconds: decision.retryAfterSeconds,
  })
}

/**
 * 批准页的冷却闸门：冷却中 ⇒ `429` 且**调用方不得再查库**（返回值是 `allowed: false` 时已抛）。
 *
 * 用法（`/device/approve` 的 `preHandler`）：
 * ```ts
 * const guard = enforceApproveGuard(reply, limiter, { ip, sessionId, userCode })
 * // …查库、判定 decision …
 * if (wrong) { limiter.recordApproveFailure(keys); throw … }
 * limiter.recordApproveSuccess(keys)
 * ```
 */
export function enforceApproveGuard(
  reply: FastifyReply,
  limiter: RateLimiter,
  keys: ApproveGuardKeys,
  message = '尝试次数过多，该会话已进入冷却，请稍后再试',
): ApproveGuardDecision {
  const decision = limiter.checkApproveGuard(keys)
  if (decision.allowed) return decision
  reply.header(RETRY_AFTER_HEADER, String(decision.retryAfterSeconds))
  throw apiErrors.rateLimited(message, {
    bucket: 'device-approve',
    dimension: 'ip',
    guard: 'approve-cooldown',
    retryAfterSeconds: decision.retryAfterSeconds,
  })
}