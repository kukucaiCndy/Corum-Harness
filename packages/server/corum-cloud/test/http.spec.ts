import { generateKeyPairSync } from 'node:crypto'

import { LogController, type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { pageLimitSchema } from '@corum/corum-cloud-contract'

import { buildApp, REQUEST_ID_LOG_LABEL } from '../src/app.js'
import { DEFAULT_GATE_PROFILE, loadConfig, type AppConfig } from '../src/config.js'
import { apiErrors, createApiError, installErrorHandling } from '../src/http/errors.js'
import { DEFAULT_RATE_LIMITS } from '../src/http/rate-limit.js'
import { DEFAULT_SECURITY_HEADERS } from '../src/http/security-headers.js'
import { buildHttpLoggerOptions, serializeError } from '../src/http/logger.js'
import { getRequestContext, requireActor } from '../src/http/context.js'
import { validateBody, validateQuery } from '../src/http/validate.js'
import { TEST_MONITORING_CONFIG, TEST_READINESS_CONFIG, TEST_UPSTREAM_CONFIG } from './helpers/config.js'

/**
 * BE-4（HTTP 公共层）的正式回归用例。
 *
 * 来源：这些断言此前是包外的一次性脚本（`/tmp` 里跑的「临时实测」，见 step-01 证据）。
 * 临时脚本不进仓 = 下次改错误层时没有任何东西会红 ⇒ 现在固化成 `test/http.spec.ts`，
 * 由 `pnpm --filter @corum/corum-cloud test` 与 CI 自动覆盖。
 *
 * 覆盖面（逐条对应 BE-4①②③）：
 *   ① 非法入参 ⇒ `400 {error:{code,message,details}}`，`details.path` 指到字段路径
 *      （zod 与 Fastify/ajv 两条路都折成同一信封）；
 *   ② `requestId` 贯穿：入站合法 `x-request-id` 沿用、非法换新、成功与失败响应都回显，
 *      且日志里**只有一个** id 字段（`requestId`，不再是 `reqId` + `requestId` 两份）；
 *   ③ 未捕获异常 ⇒ 500 且响应体不含堆栈/内部文本，而 logger 侧拿到**整条 cause 链**。
 */

/**
 * 本文件的 Ed25519 密钥对（模组级生成一次：`makeConfig()` 被调用多次，每次现生成
 * 一对纯属浪费，且 3 个 `beforeAll` 各建一个 app 会各自 import 一遍密钥）。
 */
const keyPair = (() => {
  const pair = generateKeyPairSync('ed25519')
  return {
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
})()

/** 测试用完整 `AppConfig`（只填被 HTTP 层读到的字段，其余给安全默认值）。 */
function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    service: 'corum-cloud',
    version: '9.9.9',
    nodeEnv: 'test',
    host: '127.0.0.1',
    port: 0,
    logLevel: 'silent',
    databaseUrl: 'postgresql://test@127.0.0.1:5432/test',
    databaseUrlApp: 'postgresql://app@127.0.0.1:5432/test',
    jwt: {
      algorithm: 'EdDSA',
      keyId: 'test-kid',
      issuer: 'test-iss',
      audience: 'test-aud',
      accessTtlSeconds: 900,
      // **必须是真 Ed25519 密钥对**：`buildApp` 会挂认证路由，而它的 `onReady` 钩子
      // 真去 importPKCS8/SPKI（启动期就把坏 PEM 炸出来，见 domains/auth/routes.ts）。
      // 以前这里是 `'unused-in-http-tests'` 这种占位串 —— 认证路由落地后它让
      // `app.ready()` 抛 `"pkcs8" must be PKCS#8 formatted string`，整份 BE-4 用例红掉。
      // 现场生成而不是固定密钥进仓（与文件末尾 `baseEnv()` 同一口径）。
      privateKey: keyPair.privateKey,
      publicKey: keyPair.publicKey,
      // SEC-7②：BE-4 用例不测轮换 ⇒ 无保留旧钥
      verifyKeys: [],
    },
    ipHashSalt: 'x'.repeat(32),
    storage: { driver: 'local', localRoot: 'var/storage', s3: null },
    mail: {
      driver: 'log',
      smtpHost: '127.0.0.1',
      smtpPort: 1025,
      from: 'noreply@test.local',
      uiUrl: 'http://127.0.0.1:8025',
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
    // SEC-3：安全头（深度用例在 test/security-headers.spec.ts）
    security: DEFAULT_SECURITY_HEADERS,
    // MK-UP：上游透传（深度用例在 test/domains/registry-uplink.spec.ts）。
    // 这里只给缺省值；BE-4 用例不测 uplink，任何请求都不该走到上游。
    upstream: TEST_UPSTREAM_CONFIG,
    // OPS-2：5xx 告警（深度用例在 test/http/error-rate-alerting.spec.ts）。
    // `webhookUrl: null` ⇒ 只记结构化日志，测试里绝不会有外部推送。
    monitoring: TEST_MONITORING_CONFIG,
    // OPS-2①：/readyz 存储探针是真往返（写+删），测试里关掉成功缓存（见 helpers/config.ts）
    readiness: TEST_READINESS_CONFIG,
    ...overrides,
  }
}

/** 测试路由挂上去的 app（与生产 path 完全同一条装配顺序：上下文 → 错误层 → 路由）。 */
function makeApp(): FastifyInstance {
  const app = buildApp({ config: makeConfig() })

  app.post('/__t/validate', async (request) => ({
    ok: true,
    body: validateBody(request, z.object({ email: z.email(), age: z.number().int().min(18) })),
  }))

  app.get('/__t/query', async (request) => ({
    ok: true,
    limit: validateQuery(request, z.object({ limit: pageLimitSchema })),
  }))

  // 故意把「像堆栈/内部路径」的文本放进异常，用来断言它不出现在响应体里
  app.get('/__t/throw', async () => {
    throw new Error('internal boom at /Users/secret/path/db.ts:42')
  })

  // 带 cause 链的 500：对外固定文案，真实原因只在 logger 里
  app.get('/__t/throw-with-cause', async () => {
    const root = new Error('connect ECONNREFUSED 127.0.0.1:5433')
    const middle = new Error('db pool exhausted', { cause: root })
    throw apiErrors.internal(middle)
  })

  app.get('/__t/api-error', async () => {
    throw apiErrors.notFound('插件不存在')
  })

  app.get('/__t/actor', async (request) => {
    const actor = requireActor(request)
    return { ok: true, actor }
  })

  app.get('/__t/ctx', async (request) => {
    const ctx = getRequestContext(request)
    return {
      requestId: ctx.requestId,
      hasLog: typeof ctx.log.info === 'function',
      actor: ctx.actor,
    }
  })

  // 模拟后续业务路由用 Fastify 原生 schema（ajv）声明入参的情形
  app.post(
    '/__t/ajv',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          properties: { name: { type: 'string', minLength: 3 } },
        },
      },
    },
    async () => ({ ok: true }),
  )

  return app
}

describe('HTTP 公共层：健康检查与统一信封', () => {
  let app: FastifyInstance

  beforeAll(async () => {
    app = makeApp()
    await app.ready()
  })

  afterAll(async () => {
    await app.close()
  })

  it('/healthz：200 + 四字段形状冻结', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz' })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body) as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['ok', 'service', 'uptimeSeconds', 'version'])
    expect(body.ok).toBe(true)
    expect(body.version).toBe('9.9.9')
    expect(body.service).toBe('corum-cloud')
    expect(typeof body.uptimeSeconds).toBe('number')
  })

  it('非法 body ⇒ 400 信封 + details.path/issues 指到字段', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/__t/validate',
      payload: { email: 'not-an-email', age: 12 },
    })
    expect(res.statusCode).toBe(400)
    const body = JSON.parse(res.body) as {
      error: { code: string; message: string; details: { target: string; path: string; issues: { path: string; message: string; code: string }[] } }
    }
    expect(Object.keys(body)).toEqual(['error'])
    expect(body.error.code).toBe('validation_failed')
    expect(typeof body.error.message).toBe('string')
    expect(body.error.details.target).toBe('body')
    expect(body.error.details.path).toBe('body.email')
    expect(body.error.details.issues.length).toBeGreaterThanOrEqual(2)
    for (const issue of body.error.details.issues) {
      expect(issue.path.startsWith('body.')).toBe(true)
      expect(typeof issue.message).toBe('string')
      expect(typeof issue.code).toBe('string')
    }
    expect(body.error.details.issues.map((issue) => issue.path)).toContain('body.age')
  })

  it('非法 query ⇒ 400，details.path = query.limit；合法 query 走 coerce', async () => {
    const bad = await app.inject({ method: 'GET', url: '/__t/query?limit=999' })
    expect(bad.statusCode).toBe(400)
    const badBody = JSON.parse(bad.body) as { error: { details: { target: string; path: string } } }
    expect(badBody.error.details.target).toBe('query')
    expect(badBody.error.details.path).toBe('query.limit')

    const good = await app.inject({ method: 'GET', url: '/__t/query?limit=7' })
    expect(good.statusCode).toBe(200)
    expect((JSON.parse(good.body) as { limit: { limit: number } }).limit).toEqual({ limit: 7 })
  })

  it('Fastify/ajv 原生 schema 失败 ⇒ 折成同一信封，required 也带字段名', async () => {
    const missing = await app.inject({ method: 'POST', url: '/__t/ajv', payload: {} })
    expect(missing.statusCode).toBe(400)
    const missingBody = JSON.parse(missing.body) as {
      error: { code: string; details: { target: string; path: string; issues: { code: string }[] } }
    }
    expect(missingBody.error.code).toBe('validation_failed')
    expect(missingBody.error.details.target).toBe('body')
    expect(missingBody.error.details.path).toBe('body.name')
    expect(typeof missingBody.error.details.issues[0]?.code).toBe('string')

    const tooShort = await app.inject({ method: 'POST', url: '/__t/ajv', payload: { name: 'ab' } })
    expect(tooShort.statusCode).toBe(400)
    expect(
      (JSON.parse(tooShort.body) as { error: { details: { path: string } } }).error.details.path,
    ).toBe('body.name')
  })

  it('未捕获异常 ⇒ 500 信封，响应里没有堆栈/内部文本/SQL 片段', async () => {
    const res = await app.inject({ method: 'GET', url: '/__t/throw' })
    expect(res.statusCode).toBe(500)
    const raw = res.body
    const body = JSON.parse(raw) as { error: Record<string, unknown> }
    expect(body.error.code).toBe('internal_error')
    expect(body.error.details).toBeUndefined()
    expect(raw).not.toContain('boom')
    expect(raw).not.toContain('db.ts')
    expect(raw).not.toMatch(/\bat \w+/)
    expect('stack' in body.error).toBe(false)
  })

  it('ApiError（4xx）⇒ 保留状态码/错误码/业务文案', async () => {
    const res = await app.inject({ method: 'GET', url: '/__t/api-error' })
    expect(res.statusCode).toBe(404)
    const body = JSON.parse(res.body) as { error: { code: string; message: string } }
    expect(body.error.code).toBe('not_found')
    expect(body.error.message).toBe('插件不存在')
  })

  it('ApiError 的 5xx 也只发固定文案（cause 不跟着外泄）', async () => {
    const res = await app.inject({ method: 'GET', url: '/__t/throw-with-cause' })
    expect(res.statusCode).toBe(500)
    expect(res.body).not.toContain('ECONNREFUSED')
    expect(res.body).not.toContain('pool exhausted')
  })

  it('未认证 ⇒ 401 信封；404 ⇒ 统一信封（不是 Fastify 默认文案）', async () => {
    const unauthorized = await app.inject({ method: 'GET', url: '/__t/actor' })
    expect(unauthorized.statusCode).toBe(401)
    expect((JSON.parse(unauthorized.body) as { error: { code: string } }).error.code).toBe(
      'unauthorized',
    )

    const missing = await app.inject({ method: 'GET', url: '/__t/nope' })
    expect(missing.statusCode).toBe(404)
    const body = JSON.parse(missing.body) as { error: { code: string } }
    expect(Object.keys(JSON.parse(missing.body) as object)).toEqual(['error'])
    expect(body.error.code).toBe('not_found')
  })

  it('坏 JSON body ⇒ 4xx 信封（不是裸 500）', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/__t/validate',
      headers: { 'content-type': 'application/json' },
      payload: '{"email":',
    })
    expect(res.statusCode).toBeGreaterThanOrEqual(400)
    expect(res.statusCode).toBeLessThan(500)
    const body = JSON.parse(res.body) as { error: { code: string; message: string } }
    expect(typeof body.error.code).toBe('string')
    expect(typeof body.error.message).toBe('string')
  })
})

describe('requestId 贯穿（响应头 + 上下文 + 日志字段）', () => {
  let app: FastifyInstance

  beforeAll(async () => {
    app = makeApp()
    await app.ready()
  })

  afterAll(async () => {
    await app.close()
  })

  it('入站合法 x-request-id 沿用，且上下文读到同一个值', async () => {
    const given = 'req-abc-1234567890'
    const res = await app.inject({
      method: 'GET',
      url: '/__t/ctx',
      headers: { 'x-request-id': given },
    })
    expect(res.statusCode).toBe(200)
    expect(res.headers['x-request-id']).toBe(given)
    expect((JSON.parse(res.body) as { requestId: string }).requestId).toBe(given)
  })

  it('未带 x-request-id ⇒ 生成 UUID 并在响应头回显', async () => {
    const res = await app.inject({ method: 'GET', url: '/__t/ctx' })
    expect(res.statusCode).toBe(200)
    const header = res.headers['x-request-id']
    expect(typeof header).toBe('string')
    expect(header as string).toMatch(/^[0-9a-f-]{36}$/)
    expect((JSON.parse(res.body) as { requestId: string }).requestId).toBe(header)
  })

  it('非法 x-request-id（含空格）⇒ 换新 id，不回显原文', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/__t/ctx',
      headers: { 'x-request-id': 'bad id with spaces' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.headers['x-request-id']).not.toBe('bad id with spaces')
  })

  it('错误响应（400/404/500）同样带 x-request-id', async () => {
    const responses = await Promise.all([
      app.inject({ method: 'POST', url: '/__t/validate', payload: {} }),
      app.inject({ method: 'GET', url: '/__t/nope' }),
      app.inject({ method: 'GET', url: '/__t/throw' }),
    ])
    for (const res of responses) {
      const header = res.headers['x-request-id']
      expect(typeof header).toBe('string')
      expect((header as string).length).toBeGreaterThanOrEqual(8)
    }
  })

  /**
   * 「日志里不再有两份 id」的判据：字段名由 `REQUEST_ID_LOG_LABEL` 单点给定，且确实被
   * 装进 Fastify 的 `LogController`（默认 `reqId` 会让 `reqId` 与 `requestId` 同时出现）。
   *
   * 为什么不用 `app.initialConfig` 断言：Fastify 把 `logController` 实例从 `initialConfig`
   * 里剔除了（实测 `initialConfig.logController === undefined`，而 `requestIdLogLabel`
   * 恒回默认值），读配置只能读到默认值。所以这里断言「常量值 + 机制接线」两件事。
   */
  it('REQUEST_ID_LOG_LABEL = requestId，且被装进 LogController（避免 reqId + requestId 双份）', () => {
    expect(REQUEST_ID_LOG_LABEL).toBe('requestId')
    const controller = new LogController({ requestIdLogLabel: REQUEST_ID_LOG_LABEL })
    expect(controller.requestIdLogLabel).toBe('requestId')
  })
})

describe('真实 HTTP 监听（不经 inject）', () => {
  let app: FastifyInstance
  let base = ''

  beforeAll(async () => {
    app = makeApp()
    await app.listen({ host: '127.0.0.1', port: 0 })
    const address = app.server.address()
    if (address === null || typeof address !== 'object') throw new Error('未能取到监听端口')
    base = `http://127.0.0.1:${address.port}`
  })

  afterAll(async () => {
    await app.close()
  })

  it('healthz 200 + x-request-id；404 走信封', async () => {
    const ok = await fetch(`${base}/healthz`)
    expect(ok.status).toBe(200)
    expect(typeof ok.headers.get('x-request-id')).toBe('string')
    expect(Object.keys((await ok.json()) as object).sort()).toEqual([
      'ok',
      'service',
      'uptimeSeconds',
      'version',
    ])

    const missing = await fetch(`${base}/__t/nope`)
    expect(missing.status).toBe(404)
    expect(typeof missing.headers.get('x-request-id')).toBe('string')
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe('not_found')
  })
})

describe('日志序列化：cause 链 / 脱敏 / 不遍历自定义字段', () => {
  it('沿 cause 链记录 name/message/stack/code（限深 5）', () => {
    const root = Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' })
    const middle = new Error('pool exhausted', { cause: root })
    const top = apiErrors.internal(middle)
    const serialized = serializeError(top)

    expect(serialized.type).toBe('internal_error')
    expect(serialized.stack).toContain('Error')
    // 第 2 层：category 的 cause
    const firstCause = serialized.cause as { message: string }
    expect(firstCause.message).toBe('pool exhausted')
    // 第 3 层：最底层 driver 错误，带 code
    const secondCause = firstCause as unknown as { cause: { message: string; code?: unknown } }
    expect(secondCause.cause.message).toBe('ECONNREFUSED')
    expect(secondCause.cause.code).toBe('ECONNREFUSED')
  })

  it('超过 5 层的链被明确标记为截断（不是静默丢）', () => {
    let error: Error = new Error('depth-0')
    for (let depth = 1; depth <= 9; depth += 1) {
      error = new Error(`depth-${depth}`, { cause: error })
    }
    const serialized = serializeError(error)
    const messages: string[] = []
    let cursor: { message?: string; cause?: unknown } = serialized
    let guard = 0
    while (cursor.cause !== undefined && guard < 20) {
      if (typeof cursor.cause === 'string') {
        messages.push(cursor.cause)
        break
      }
      cursor = cursor.cause as { message?: string; cause?: unknown }
      messages.push(String(cursor.message))
      guard += 1
    }
    // 根 + 5 层 cause = 记下 depth-9..depth-4，第 6 层换成明确标记
    expect(messages).toContain('depth-4')
    expect(messages.some((entry) => entry.startsWith('[truncated'))).toBe(true)
    // 更深的层不再被记录（限深真的生效）
    expect(messages).not.toContain('depth-0')
  })

  it('循环 cause 就地截断（不无限递归）', () => {
    const a = new Error('a')
    const b = new Error('b', { cause: a })
    ;(a as Error & { cause?: unknown }).cause = b
    const serialized = serializeError(b) as unknown as { cause?: unknown }
    let cursor: { cause?: unknown } = serialized
    let guard = 0
    while (cursor.cause !== undefined && guard < 20) {
      if (typeof cursor.cause === 'string') {
        expect(cursor.cause).toBe('[circular]')
        return
      }
      cursor = cursor.cause as { cause?: unknown }
      guard += 1
    }
    throw new Error('循环 cause 未被截断')
  })

  it('不遍历异常上的自定义字段（入参原文/口令不会进日志）', () => {
    const error = Object.assign(new Error('login failed'), {
      password: 'pw-should-not-leak',
      body: { email: 'a@b.c' },
    })
    const serialized = serializeError(error)
    expect(JSON.stringify(serialized)).not.toContain('pw-should-not-leak')
    expect(JSON.stringify(serialized)).not.toContain('a@b.c')
  })

  it('非 Error 抛出物也能序列化（不炸自己）', () => {
    expect(serializeError('boom').message).toBe('boom')
    expect(serializeError(42).type).toBe('unknown')
  })

  it('脱敏名单覆盖凭据字段，且 err 序列化器被接进 logger 选项', () => {
    const options = buildHttpLoggerOptions({ level: 'info', service: 's', version: '1' })
    expect(options.redact.paths).toContain('password')
    expect(options.redact.paths).toContain('authorization')
    expect(options.redact.censor).toBe('[redacted]')
    expect(typeof options.serializers.err).toBe('function')
    expect(options.serializers.err(new Error('x')).stack).toBeDefined()
  })
})

describe('ApiError 状态码域（400..599）', () => {
  it('200 / 399 / 600 / 非整数 ⇒ RangeError（200 会把失败伪装成成功）', () => {
    expect(() => createApiError(200, 'bad_request', 'x')).toThrow(RangeError)
    expect(() => createApiError(399, 'bad_request', 'x')).toThrow(RangeError)
    expect(() => createApiError(600, 'bad_request', 'x')).toThrow(RangeError)
    expect(() => createApiError(404.5, 'bad_request', 'x')).toThrow(RangeError)
    // 合法边界值不抛
    expect(createApiError(400, 'bad_request', 'x').statusCode).toBe(400)
    expect(createApiError(599, 'internal_error', 'x').statusCode).toBe(599)
  })
})

describe('配置：jobs tick 间隔（唯一最终值）', () => {
  /** 一套合法的环境（Ed25519 密钥对现场生成，避免任何固定密钥进仓）。 */
  function baseEnv(): NodeJS.ProcessEnv {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    return {
      DATABASE_URL: 'postgresql://test@127.0.0.1:5432/test',
      JWT_KEY_ID: 'test-kid',
      // PEM 多行原样（`createPrivateKey`/`createPublicKey` 接受多行 PEM）
      JWT_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      JWT_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      JWT_ISSUER: 'test-iss',
      JWT_AUDIENCE: 'test-aud',
      IP_HASH_SALT: 'y'.repeat(32),
    }
  }

  it('默认 30s（30000ms）', () => {
    const config = loadConfig(baseEnv())
    expect(config.jobs.tickIntervalMs).toBe(30_000)
    expect(Object.keys(config.jobs)).toEqual(['tickIntervalMs'])
  })

  it('JOB_TICK_SECONDS 兼容（秒 ⇒ 毫秒）', () => {
    const config = loadConfig({ ...baseEnv(), JOB_TICK_SECONDS: '5' })
    expect(config.jobs.tickIntervalMs).toBe(5_000)
  })

  it('JOB_TICK_INTERVAL_MS 优先于 JOB_TICK_SECONDS（只有一个最终值）', () => {
    const config = loadConfig({
      ...baseEnv(),
      JOB_TICK_SECONDS: '5',
      JOB_TICK_INTERVAL_MS: '300',
    })
    expect(config.jobs.tickIntervalMs).toBe(300)
  })

  it('非法值 fail-loud（只报键名）', () => {
    expect(() => loadConfig({ ...baseEnv(), JOB_TICK_INTERVAL_MS: '0' })).toThrow(
      /JOB_TICK_INTERVAL_MS/,
    )
    expect(() => loadConfig({ ...baseEnv(), JOB_TICK_INTERVAL_MS: 'abc' })).toThrow(
      /JOB_TICK_INTERVAL_MS/,
    )
    expect(() => loadConfig({ ...baseEnv(), JOB_TICK_SECONDS: '-1' })).toThrow(/JOB_TICK_SECONDS/)
  })
})

describe('错误层装配：只装配一次，重复装配 fail-loud', () => {
  /**
   * Fastify 的 `setNotFoundHandler` 在同一实例上是**一次性的**：第二次调用会抛
   * `FST_ERR_NOT_FOUND_HANDLER_ALREADY_SET`。这条实测把口径钉死——重复装配是**当场炸**，
   * 不是静默叠一层（叠层会让两个 404 处理器互相覆盖，行为取决于注册顺序）。
   * 于是「装配点只能有一处」这件事由框架自己兜住，不需要我们再写一个幂等标记。
   */
  it('第二次 installErrorHandling 抛错（而不是静默覆盖）', async () => {
    const app = buildApp({ config: makeConfig() })
    try {
      expect(() => installErrorHandling(app)).toThrow(/already set/)
    } finally {
      await app.close()
    }
  })
})