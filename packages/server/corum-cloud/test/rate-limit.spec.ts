import { generateKeyPairSync } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { ConfigError, describeConfigSafely, loadConfig } from '../src/config.js'
import {
  DEFAULT_RATE_LIMITS,
  RATE_LIMIT_BUCKETS,
  RateLimitKeysError,
  clientIpOf,
  createRateLimiter,
  enforceRateLimit,
  rateLimitEnvKey,
  resolveRateLimits,
  RETRY_AFTER_HEADER,
} from '../src/http/rate-limit.js'
import { API } from './auth/support.js'
import { useTestApp } from './helpers/app.js'
import { useTestDatabase } from './helpers/db.js'
import { createFactory, uniqueName } from './helpers/factory.js'

/**
 * SEC‑1 · 分桶限流（`src/http/rate-limit.ts` + `config.rateLimits` + 认证路由的接线）。
 *
 * 判据逐条对应 `steps/step-02-auth-profile-web.md` SEC‑1①–⑦：
 *  ① 每类端点独立配额、**互不影响**（打满登录桶不禁检索）← 本文件的「桶隔离」组
 *  ② 超限 ⇒ `429` + `Retry-After` ← 纯函数组 + 路由组都断言
 *  ③ 双维（IP / 账户）← 「双维」组
 *  ④ `/device/approve` 的失败冷却 ← 「批准页冷却」组（路由接入归 Step 3）
 *  ⑤ `device-poll` 硬上限与 `slow_down` 互不替代 ← 「两件事分开」组（协议侧归 Step 3）
 *  ⑥ 阈值全部 env 可调 ← 「配置」组（`resolveRateLimits(env)` 单点）
 *  ⑦ 后端 = 进程内内存（P0 单实例已接受；多实例需 Redis P1）← 文件头与 README 写明，
 *     本文件用「有界性」与「重启即清零」两条可执行断言把这条权衡钉住
 *
 * ## 为什么「打满 login」用**真路由**而不是桩
 *
 * 桩只能证明限流器本身；判据要的是「**登录端点**真的被这个桶保护」——那只能打真端点。
 * 10 次错误密码（`login` 桶默认 10/5min）→ 第 11 次必须 429，而同 IP 的
 * `GET /healthz`（无桶）与一个走 `search` 桶的桩仍 200：「互不影响」在**同一个 IP** 上被证明。
 * 真正 `/market/search` 的限流属 Step 4（那时把桩换成真路由即可，判据形状不变）。
 */

// ───────────────────────── 纯函数面（不需要 DB） ─────────────────────────

describe('SEC-1⑥ 配置：阈值只在 resolveRateLimits(env) 一处解析', () => {
  it('12 个桶齐全（step-02 标题写「9 个」是计数笔误，正文列了 12 个名字）', () => {
    expect(RATE_LIMIT_BUCKETS).toHaveLength(12)
    expect([...RATE_LIMIT_BUCKETS]).toEqual([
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
    ])
    // 每个桶都有一份默认策略，且都至少声明一维
    for (const bucket of RATE_LIMIT_BUCKETS) {
      const policy = DEFAULT_RATE_LIMITS.buckets[bucket]
      expect(policy.limit).toBeGreaterThan(0)
      expect(policy.windowSeconds).toBeGreaterThan(0)
      expect(policy.dimensions.length).toBeGreaterThan(0)
    }
  })

  it('env 键名口径：RATE_LIMIT_<BUCKET>_{LIMIT,WINDOW_SECONDS}', () => {
    expect(rateLimitEnvKey('login', 'LIMIT')).toBe('RATE_LIMIT_LOGIN_LIMIT')
    expect(rateLimitEnvKey('device-approve', 'WINDOW_SECONDS')).toBe(
      'RATE_LIMIT_DEVICE_APPROVE_WINDOW_SECONDS',
    )
  })

  it('逐桶覆盖生效，未覆盖的桶保持默认（不影响其它桶）', () => {
    const limits = resolveRateLimits({
      RATE_LIMIT_LOGIN_LIMIT: '3',
      RATE_LIMIT_LOGIN_WINDOW_SECONDS: '60',
    })
    expect(limits.buckets.login).toMatchObject({ limit: 3, windowSeconds: 60 })
    expect(limits.buckets.search).toEqual(DEFAULT_RATE_LIMITS.buckets.search)
    expect(limits.buckets.refresh).toEqual(DEFAULT_RATE_LIMITS.buckets.refresh)
  })

  it('非法值 ⇒ ConfigError（只报键名与原因，不打印值）', () => {
    expect(() => resolveRateLimits({ RATE_LIMIT_LOGIN_LIMIT: '0' })).toThrow(ConfigError)
    expect(() => resolveRateLimits({ RATE_LIMIT_LOGIN_LIMIT: 'abc' })).toThrow(ConfigError)
    try {
      resolveRateLimits({ RATE_LIMIT_LOGIN_LIMIT: '-1' })
      throw new Error('应当抛错')
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError)
      const message = (error as Error).message
      expect(message).toContain('RATE_LIMIT_LOGIN_LIMIT')
      expect(message).not.toContain('-1')
    }
  })

  it('AppConfig.rateLimits 来自同一解析点（改 env ⇒ 改配置 ⇒ 改安全摘要，无第二份真值）', () => {
    // `loadConfig` 需要的必需键：本组用例只关心 rateLimits，其余给最小合法值
    const base: NodeJS.ProcessEnv = {
      DATABASE_URL: 'postgresql://test@127.0.0.1:5432/test',
      JWT_KEY_ID: 'kid',
      JWT_PRIVATE_KEY: 'unused',
      JWT_PUBLIC_KEY: 'unused',
      JWT_ISSUER: 'iss',
      JWT_AUDIENCE: 'aud',
      IP_HASH_SALT: 's'.repeat(32),
      RATE_LIMIT_LOGIN_LIMIT: '7',
    }
    // 密钥用一个真 Ed25519 对（config 会硬校验），但本用例不关心它们
    const pair = generateKeyPairSync('ed25519')
    base.JWT_PRIVATE_KEY = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    base.JWT_PUBLIC_KEY = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()

    const config = loadConfig(base)
    expect(config.rateLimits.buckets.login.limit).toBe(7)
    const summary = describeConfigSafely(config)
    expect(summary.rateLimits).toMatchObject({ login: '7/300s' })
  })
})

describe('SEC-1②③ 计数与双维（注入时钟，不靠 sleep）', () => {
  /** 可注入时钟的限流器（窗口边界断言必须确定）。 */
  function makeLimiter(limits = resolveRateLimits({})) {
    let nowMs = 1_000_000
    const limiter = createRateLimiter({ limits, now: () => nowMs })
    return {
      limiter,
      advance(seconds: number) {
        nowMs += seconds * 1000
      },
    }
  }

  it('阈值内放行、超限拒绝；`Retry-After` = 窗口剩余秒数（≥1）', () => {
    const { limiter, advance } = makeLimiter()
    const keys = { ip: '203.0.113.7', account: 'a@example.com' }
    for (let i = 0; i < DEFAULT_RATE_LIMITS.buckets.login.limit; i += 1) {
      expect(limiter.consume('login', keys).allowed).toBe(true)
    }
    const blocked = limiter.consume('login', keys)
    expect(blocked.allowed).toBe(false)
    expect(blocked.dimension).toBe('ip')
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0)
    expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(DEFAULT_RATE_LIMITS.buckets.login.windowSeconds)

    // 窗口滚过 ⇒ 重新放行（同一 IP、同一账户）
    advance(DEFAULT_RATE_LIMITS.buckets.login.windowSeconds)
    expect(limiter.consume('login', keys).allowed).toBe(true)
  })

  it('同 IP 换账户 ⇒ 被 IP 维拦住（爆破的 IP 锁）', () => {
    const { limiter } = makeLimiter()
    const limit = DEFAULT_RATE_LIMITS.buckets.login.limit
    for (let i = 0; i < limit; i += 1) {
      limiter.consume('login', { ip: '198.51.100.9', account: `user${i}@example.com` })
    }
    const decision = limiter.consume('login', { ip: '198.51.100.9', account: 'new@example.com' })
    expect(decision.allowed).toBe(false)
    expect(decision.dimension).toBe('ip')
  })

  it('同账户换 IP ⇒ 被账户维拦住（肉鸡的账户锁）', () => {
    const { limiter } = makeLimiter()
    const limit = DEFAULT_RATE_LIMITS.buckets.login.limit
    for (let i = 0; i < limit; i += 1) {
      limiter.consume('login', { ip: `198.51.100.${i + 1}`, account: 'victim@example.com' })
    }
    const decision = limiter.consume('login', {
      ip: '198.51.100.200',
      account: 'victim@example.com',
    })
    expect(decision.allowed).toBe(false)
    expect(decision.dimension).toBe('account')
  })

  it('声明了账户维却没给账户 ⇒ RateLimitKeysError（静默跳过一维等于拆锁）', () => {
    const { limiter } = makeLimiter()
    expect(() => limiter.consume('login', { ip: '203.0.113.1' })).toThrow(RateLimitKeysError)
    // 只按 IP 计的桶不需要账户维
    expect(limiter.consume('refresh', { ip: '203.0.113.1' }).allowed).toBe(true)
  })

  it('桶之间完全独立：打满 login 不影响 search / download', () => {
    const { limiter } = makeLimiter()
    const ip = '203.0.113.55'
    for (let i = 0; i <= DEFAULT_RATE_LIMITS.buckets.login.limit; i += 1) {
      limiter.consume('login', { ip, account: 'x@example.com' })
    }
    expect(limiter.consume('login', { ip, account: 'x@example.com' }).allowed).toBe(false)
    expect(limiter.consume('search', { ip }).allowed).toBe(true)
    expect(limiter.consume('download', { ip }).allowed).toBe(true)
    expect(limiter.consume('refresh', { ip }).allowed).toBe(true)
  })

  it('peek 只看不计数（连续 peek 不消耗配额）', () => {
    const { limiter } = makeLimiter()
    const keys = { ip: '203.0.113.99', account: 'peek@example.com' }
    for (let i = 0; i < 20; i += 1) expect(limiter.peek('login', keys).allowed).toBe(true)
    expect(limiter.peek('login', keys).remaining).toBe(DEFAULT_RATE_LIMITS.buckets.login.limit)
  })

  it('SEC-1⑦ 有界性：随机 IP 洪水不会把内存打爆（≤ maxEntries）', () => {
    const { limiter } = makeLimiter()
    const cap = DEFAULT_RATE_LIMITS.maxEntries
    for (let i = 0; i < cap + 500; i += 1) {
      limiter.consume('search', { ip: `198.18.${(i >> 8) & 0xff}.${i & 0xff}` })
    }
    expect(limiter.size()).toBeLessThanOrEqual(cap)
  })

  it('SEC-1⑦ 后端是进程内内存：新建一个限流器即清零（多实例下 = N 倍配额）', () => {
    const { limiter } = makeLimiter()
    const keys = { ip: '203.0.113.44', account: 'mem@example.com' }
    for (let i = 0; i <= DEFAULT_RATE_LIMITS.buckets.login.limit; i += 1) {
      limiter.consume('login', keys)
    }
    expect(limiter.peek('login', keys).allowed).toBe(false)
    // 「第二个实例」= 新进程的一个新 Map ⇒ 计数归零（这正是 P1 换 Redis 要修的那件事）
    const another = createRateLimiter({ limits: resolveRateLimits({}) })
    expect(another.peek('login', keys).allowed).toBe(true)
  })
})

describe('SEC-1④ 批准页失败冷却（F‑3；路由接入归 Step 3）', () => {
  it('失败达上限 ⇒ 冷却期内直接拒（不查库），成功一次即清空', () => {
    let nowMs = 5_000_000
    const limiter = createRateLimiter({ now: () => nowMs })
    const keys = { ip: '203.0.113.20', sessionId: 'sess-1', userCode: 'abcd-efgh' }

    expect(limiter.checkApproveGuard(keys).allowed).toBe(true)
    const max = DEFAULT_RATE_LIMITS.deviceApproveGuard.maxFailures
    for (let i = 0; i < max; i += 1) limiter.recordApproveFailure(keys)
    const cooling = limiter.checkApproveGuard(keys)
    expect(cooling.allowed).toBe(false)
    expect(cooling.retryAfterSeconds).toBeGreaterThan(0)

    // 冷却结束后恢复
    nowMs += DEFAULT_RATE_LIMITS.deviceApproveGuard.cooldownSeconds * 1000
    expect(limiter.checkApproveGuard(keys).allowed).toBe(true)

    // 成功一次 ⇒ 失败计数归零（不留「差一次就冷却」的残留）
    limiter.recordApproveFailure(keys)
    limiter.recordApproveSuccess(keys)
    expect(limiter.checkApproveGuard(keys).failuresLeft).toBe(max)
  })

  it('userCode 归一化：大小写不同算同一个键', () => {
    let nowMs = 6_000_000
    const limiter = createRateLimiter({ now: () => nowMs })
    const base = { ip: '203.0.113.21', sessionId: 'sess-2' }
    const max = DEFAULT_RATE_LIMITS.deviceApproveGuard.maxFailures
    for (let i = 0; i < max; i += 1) {
      limiter.recordApproveFailure({ ...base, userCode: i % 2 === 0 ? 'ABCD-EFGH' : 'abcd-efgh' })
    }
    expect(limiter.checkApproveGuard({ ...base, userCode: 'AbCd-EfGh' }).allowed).toBe(false)
  })
})

describe('SEC-1⑤ device-poll 硬上限与 slow_down 是两件事', () => {
  it('硬上限只按 IP 计；它不读 device_codes 的 interval（协议退避归 Step 3）', () => {
    const limiter = createRateLimiter({ now: () => 7_000_000 })
    const policy = DEFAULT_RATE_LIMITS.buckets['device-poll']
    expect(policy.dimensions).toEqual(['ip'])
    // 正常轮询（interval=5s ⇒ 60 次/5min）在一倍余量内
    for (let i = 0; i < 60; i += 1) {
      expect(limiter.consume('device-poll', { ip: '203.0.113.30' }).allowed).toBe(true)
    }
    expect(limiter.peek('device-poll', { ip: '203.0.113.30' }).limit).toBe(policy.limit)
  })
})

// ───────────────────────── 路由面（真端点） ─────────────────────────

/**
 * 真 app + 三条探针：
 *  · `/healthz` —— **无桶**的公开探针（buildApp 自带）；
 *  · `/test/search` —— 走 `search` 桶的桩（Step 4 的 `/market/search` 的占位）；
 *  · `/test/refresh` —— 走 `refresh` 桶的桩。
 *
 * 这三个探针与 `/api/v1/auth/login` 共用**同一个** `app.auth.rateLimiter` 实例，
 * 于是「打满登录桶，检索桶仍然放行」是同一个进程内的真实判据，不是两份配置的巧合。
 */
const database = useTestDatabase()
const api = useTestApp({
  database,
  routes: async (app) => {
    app.get('/test/search', async (request, reply) => {
      const decision = enforceRateLimit(reply, app.auth.rateLimiter, {
        bucket: 'search',
        keys: { ip: clientIpOf(request) },
      })
      return { ok: true, remaining: decision.remaining }
    })
    app.get('/test/refresh', async (request, reply) => {
      const decision = enforceRateLimit(reply, app.auth.rateLimiter, {
        bucket: 'refresh',
        keys: { ip: clientIpOf(request) },
      })
      return { ok: true, remaining: decision.remaining }
    })
  },
})

/** 建账号（**写本 app 的那个库**：不走别的基座，否则账号在另一个库里）。 */
async function makeVerifiedUser(prefix: string): Promise<string> {
  const email = `${uniqueName(prefix)}@test.corum-harness.com`
  await createFactory(database.db).user({ email, emailVerifiedAt: new Date() })
  return email
}

describe('SEC-1①② 真端点：打满 login 桶 ⇒ 429 + Retry-After，而公开探针与其它桶照常', () => {
  it('第 11 次错误密码 ⇒ 429 rate_limited（含 Retry-After），healthz / search / refresh 仍 200', async () => {
    // 用 factory 直接建账号（不消耗 `register` 桶；本用例要打的是 login）
    const email = await makeVerifiedUser('ratelimit')

    const ip = '198.51.100.250'
    const limit = DEFAULT_RATE_LIMITS.buckets.login.limit
    const failures: number[] = []
    for (let i = 0; i < limit; i += 1) {
      const res = await api.post(
        `${API}/auth/login`,
        { email, password: 'wrong-password-1' },
        { remoteAddress: ip },
      )
      failures.push(res.statusCode)
    }
    // 前 10 次都在配额内 ⇒ 全部走到密码校验（401，而不是 429）
    expect(failures.every((status) => status === 401)).toBe(true)

    const blocked = await api.post(
      `${API}/auth/login`,
      { email, password: 'wrong-password-1' },
      { remoteAddress: ip },
    )
    expect(blocked.statusCode).toBe(429)
    const body = blocked.json<{
      error: { code: string; details?: Record<string, unknown> }
    }>()
    expect(body.error.code).toBe('rate_limited')
    expect(body.error.details?.bucket).toBe('login')
    expect(body.error.details?.dimension).toBe('ip')
    // ② `Retry-After` 必须在响应头里（秒，正整数）
    const retryAfter = blocked.headers[RETRY_AFTER_HEADER]
    expect(retryAfter).toBeDefined()
    expect(Number(retryAfter)).toBeGreaterThan(0)

    // ① 互不影响：同一个 IP、同一个进程里，无桶探针与**其它桶**都还放行
    const health = await api.get('/healthz', { remoteAddress: ip })
    expect(health.statusCode).toBe(200)

    const search = await api.get('/test/search', { remoteAddress: ip })
    expect(search.statusCode).toBe(200)
    expect(search.json<{ remaining: number }>().remaining).toBe(
      DEFAULT_RATE_LIMITS.buckets.search.limit - 1,
    )

    const refresh = await api.get('/test/refresh', { remoteAddress: ip })
    expect(refresh.statusCode).toBe(200)
  })

  it('同一账户换 IP 仍被账户维拦住（真端点，SEC-1③）', async () => {
    const email = await makeVerifiedUser('ratelimit-acct')
    const limit = DEFAULT_RATE_LIMITS.buckets.login.limit
    // 每请求换一个 IP ⇒ IP 维各自独立，账户维累积
    for (let i = 0; i < limit; i += 1) {
      await api.post(
        `${API}/auth/login`,
        { email, password: 'wrong-password-1' },
        { remoteAddress: `198.18.7.${i + 1}` },
      )
    }
    const blocked = await api.post(
      `${API}/auth/login`,
      { email, password: 'wrong-password-1' },
      { remoteAddress: '198.18.7.200' },
    )
    expect(blocked.statusCode).toBe(429)
    const body = blocked.json<{ error: { details?: Record<string, unknown> } }>()
    expect(body.error.details?.dimension).toBe('account')
  })
})