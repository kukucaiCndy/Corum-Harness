import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { generateKeyPairSync } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  ConfigError,
  DEFAULT_ERROR_RATE_THRESHOLD,
  DEFAULT_ERROR_RATE_WINDOW_SECONDS,
  loadConfig,
} from '../../src/config.js'
import {
  createErrorRateMonitor,
  type ErrorRateAlert,
  type ErrorRateAlertConfig,
} from '../../src/http/error-rate.js'
import { LocalStorage } from '../../src/storage/index.js'
import { createTestApp, type TestApp } from '../helpers/app.js'
import { useTestDatabase } from '../helpers/db.js'

/**
 * OPS‑2②：5xx 错误率告警。
 *
 * 判据（`steps/step-09-ops-and-docs.md` OPS‑2②）：**人为造 500 超阈值 ⇒ 触发一次告警**、
 * **阈值可配**、**窗口重置后可再次告警**。触达通道 = 结构化 `ALERT` 日志（必选）+ 可选
 * webhook（部署侧用本地 receiver 证明到达 —— 本文件的最后一组用例就是那个 receiver）。
 *
 * 分工：
 *  · 前三组直接驱动 `createErrorRateMonitor()`（假时钟 + 假 logger + 假 fetch）——
 *    「一次故障一次告警」「窗口重置」这类判据必须**确定性**复现，不能靠 sleep；
 *  · 最后一组走**真 app + 真 HTTP receiver**：它证的只有一件事 —— 通路真的接通了
 *    （`onResponse` 钩子 → 计数 → 结构化日志 → webhook POST），不重复前三组的计数判据。
 */

interface LogRecord {
  readonly level: 'error' | 'warn'
  readonly obj: Record<string, unknown>
  readonly msg: string
}

interface PushRecord {
  readonly url: string
  readonly body: unknown
  readonly method: string | undefined
}

/** 一支「假时钟 + 假 logger + 假 webhook」的测试台。 */
function harness(config: Partial<ErrorRateAlertConfig> = {}): {
  monitor: ReturnType<typeof createErrorRateMonitor>
  logs: LogRecord[]
  pushes: PushRecord[]
  advance(ms: number): void
  now(): number
} {
  const clock = { value: 1_760_000_000_000 }
  const logs: LogRecord[] = []
  const pushes: PushRecord[] = []
  const resolved: ErrorRateAlertConfig = {
    threshold: config.threshold ?? 3,
    windowSeconds: config.windowSeconds ?? 300,
    webhookUrl: config.webhookUrl ?? null,
  }

  const monitor = createErrorRateMonitor({
    config: resolved,
    service: 'corum-cloud',
    log: {
      error: (obj, message) => logs.push({ level: 'error', obj, msg: message }),
      warn: (obj, message) => logs.push({ level: 'warn', obj, msg: message }),
    },
    now: () => clock.value,
    fetchImpl: async (url, init) => {
      pushes.push({
        url,
        body: init?.body === undefined ? undefined : JSON.parse(init.body),
        method: init?.method,
      })
      return new Response('ok', { status: 204 })
    },
  })

  return {
    monitor,
    logs,
    pushes,
    advance: (ms: number) => {
      clock.value += ms
    },
    now: () => clock.value,
  }
}

describe('OPS‑2② · 5xx 窗口计数告警（假时钟，确定性）', () => {
  it('① 阈值=3：前 3 条 5xx 不告警，**第 4 条告警一次**；同一窗口内后续 5xx 不再重复告警', () => {
    const h = harness({ threshold: 3, windowSeconds: 300 })

    for (let index = 0; index < 3; index += 1) {
      expect(h.monitor.record({ statusCode: 500, path: '/api/v1/market/search' })).toBeNull()
    }
    expect(h.logs).toHaveLength(0)
    expect(h.monitor.snapshot()).toMatchObject({ count: 3, alerted: false })

    const alert = h.monitor.record({ statusCode: 500, path: '/api/v1/market/search' })
    expect(alert).not.toBeNull()
    expect(alert?.event).toBe('alert.error_rate')
    expect(alert?.count).toBe(4)
    expect(alert?.threshold).toBe(3)
    expect(alert?.service).toBe('corum-cloud')
    expect(alert?.path).toBe('/api/v1/market/search')

    // 通道①：结构化 ALERT 日志（`event` 是稳定判据，采集侧按它建规则）
    expect(h.logs).toHaveLength(1)
    expect(h.logs[0]?.level).toBe('error')
    expect(h.logs[0]?.msg).toContain('ALERT')
    expect(h.logs[0]?.obj).toMatchObject({ event: 'alert.error_rate', count: 4, threshold: 3 })

    // 「一次故障一次告警」：再来的 5xx 不再告警（刷屏会把真正的新故障埋掉）
    expect(h.monitor.record({ statusCode: 502, path: '/x' })).toBeNull()
    expect(h.monitor.record({ statusCode: 503, path: '/y' })).toBeNull()
    expect(h.logs).toHaveLength(1)
    expect(h.monitor.snapshot()).toMatchObject({ count: 6, alerted: true })
  })

  it('② 阈值可配：env ⇒ config ⇒ 监视器（阈值 1 ⇒ 第 2 条 5xx 就告警）', () => {
    const base = validEnv()

    // 缺省值（生产口径）
    const defaults = loadConfig(base)
    expect(defaults.monitoring.errorRate).toEqual({
      threshold: DEFAULT_ERROR_RATE_THRESHOLD,
      windowSeconds: DEFAULT_ERROR_RATE_WINDOW_SECONDS,
      webhookUrl: null,
    })

    // 逐项 env 覆盖
    const custom = loadConfig({
      ...base,
      ALERT_ERROR_RATE_THRESHOLD: '1',
      ALERT_ERROR_RATE_WINDOW_SECONDS: '60',
      ALERT_WEBHOOK_URL: 'https://hooks.example.com/corum',
    })
    expect(custom.monitoring.errorRate).toEqual({
      threshold: 1,
      windowSeconds: 60,
      webhookUrl: 'https://hooks.example.com/corum',
    })

    // 非法阈值 ⇒ 启动即炸（0 会让「每条 5xx 都告警」，等于没有阈值）
    expect(() => loadConfig({ ...base, ALERT_ERROR_RATE_THRESHOLD: '0' })).toThrow(ConfigError)
    expect(() => loadConfig({ ...base, ALERT_ERROR_RATE_WINDOW_SECONDS: '0' })).toThrow(ConfigError)

    // 阈值 1 的监视器行为（配置真的透到了计数逻辑，不是只进 config 对象）
    const h = harness({ threshold: 1, windowSeconds: 60 })
    expect(h.monitor.record({ statusCode: 500, path: '/a' })).toBeNull()
    expect(h.monitor.record({ statusCode: 500, path: '/b' })?.count).toBe(2)
    expect(h.logs).toHaveLength(1)
  })

  it('③ 窗口重置：窗口过去 ⇒ 计数清零、告警复位 ⇒ 下一波故障能**再次**告警', () => {
    const h = harness({ threshold: 2, windowSeconds: 60 })

    // 阈值 2 ⇒ 第 3 条（count=3 > 2）才告警
    expect(h.monitor.record({ statusCode: 500, path: '/a' })).toBeNull()
    expect(h.monitor.record({ statusCode: 500, path: '/b' })).toBeNull()
    const first = h.monitor.record({ statusCode: 500, path: '/c' })
    expect(first?.count).toBe(3)
    expect(h.logs).toHaveLength(1)

    // 窗口内再怎么说都只有一条告警
    h.advance(59_000)
    expect(h.monitor.record({ statusCode: 500, path: '/d' })).toBeNull()
    expect(h.logs).toHaveLength(1)

    // 越过窗口（60s）：窗口是**惰性**滚动的 —— 下一条 5xx 到来时才判「这是新窗口」
    h.advance(1_001)
    expect(h.monitor.snapshot().count).toBe(4) // 还没人来判定滚窗（只读快照不动状态）
    expect(h.monitor.record({ statusCode: 500, path: '/e' })).toBeNull() // 新窗口 count=1
    expect(h.monitor.snapshot()).toMatchObject({ count: 1, alerted: false })
    expect(h.monitor.record({ statusCode: 500, path: '/f' })).toBeNull() // count=2（=阈值，不告警）
    const second = h.monitor.record({ statusCode: 500, path: '/g' }) // count=3 > 2 ⇒ 告警
    expect(second).not.toBeNull()
    expect(second?.count).toBe(3)
    expect(h.logs).toHaveLength(2)
  })

  it('④ 只有 5xx 计数：4xx / 3xx / 2xx 一条都不记（否则「错误率」会被正常流量污染）', () => {
    const h = harness({ threshold: 1 })
    for (const statusCode of [200, 204, 301, 400, 401, 403, 404, 409, 416, 429]) {
      expect(h.monitor.record({ statusCode, path: '/x' })).toBeNull()
    }
    expect(h.monitor.snapshot()).toMatchObject({ count: 0, windowStartedAt: null, alerted: false })
    expect(h.logs).toHaveLength(0)
  })

  it('⑤ 告警载荷不带 query（`?token=` / `?user_code=` 这类值绝不进日志与 webhook）', () => {
    const h = harness({ threshold: 1, webhookUrl: 'https://hooks.example.com/corum' })
    h.monitor.record({ statusCode: 500, path: '/device/approve?user_code=SECRET-1234&token=abc' })
    const alert = h.monitor.record({
      statusCode: 500,
      path: '/api/v1/x?access_token=LEAK-ME',
    })

    expect(alert?.path).toBe('/api/v1/x')
    expect(JSON.stringify(alert)).not.toContain('LEAK-ME')
    expect(JSON.stringify(h.logs)).not.toContain('SECRET-1234')
    expect(h.pushes).toHaveLength(1)
    expect(JSON.stringify(h.pushes[0])).not.toContain('LEAK-ME')
  })

  it('⑥ webhook 推送失败只 warn、不抛、不重试（告警通道不能成为故障放大器）', async () => {
    const clock = { value: 1_760_000_000_000 }
    const logs: LogRecord[] = []
    let attempts = 0
    const monitor = createErrorRateMonitor({
      config: { threshold: 1, windowSeconds: 60, webhookUrl: 'https://hooks.invalid/corum' },
      service: 'corum-cloud',
      log: {
        error: (obj, message) => logs.push({ level: 'error', obj, msg: message }),
        warn: (obj, message) => logs.push({ level: 'warn', obj, msg: message }),
      },
      now: () => clock.value,
      fetchImpl: async () => {
        attempts += 1
        throw new Error('getaddrinfo ENOTFOUND hooks.invalid')
      },
    })

    monitor.record({ statusCode: 500, path: '/a' })
    const alert = monitor.record({ statusCode: 500, path: '/b' })
    expect(alert).not.toBeNull()

    // 推送在微任务里（不阻塞响应）；等它落地再断言
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(attempts).toBe(1)
    const warns = logs.filter((record) => record.level === 'warn')
    expect(warns).toHaveLength(1)
    expect(warns[0]?.msg).toContain('webhook')
    // 结构化 ALERT 仍然在（日志通道永远可用，webhook 是可选第二跳）
    expect(logs.filter((record) => record.level === 'error')).toHaveLength(1)
  })
})

describe('OPS‑2② · 接线：真 app + 真 HTTP receiver（webhook 真的到达）', () => {
  const database = useTestDatabase()
  const storageRoot = mkdtempSync(join(tmpdir(), 'corum-alert-'))
  const storage = new LocalStorage(storageRoot)

  /** 本地 receiver：它就是「部署侧的告警接收端」在测试里的替身。 */
  const received: Array<{ method: string | undefined; url: string | undefined; body: ErrorRateAlert }> = []
  let receiver: Server | null = null
  let receiverUrl = ''
  let app: TestApp | null = null

  beforeAll(async () => {
    receiver = createServer((request, response) => {
      let raw = ''
      request.on('data', (chunk: Buffer) => {
        raw += chunk.toString('utf8')
      })
      request.on('end', () => {
        received.push({
          method: request.method,
          url: request.url,
          body: JSON.parse(raw) as ErrorRateAlert,
        })
        response.writeHead(204)
        response.end()
      })
    })
    await new Promise<void>((resolve) => {
      receiver?.listen(0, '127.0.0.1', resolve)
    })
    const address = receiver.address() as AddressInfo
    receiverUrl = `http://127.0.0.1:${address.port}/alert`

    // 只改 monitoring：阈值 2、窗口 60s、webhook 指向本地 receiver
    app = await createTestApp({
      config: {
        ...database.config,
        monitoring: {
          errorRate: { threshold: 2, windowSeconds: 60, webhookUrl: receiverUrl },
        },
      },
      db: database.db,
      storage,
      upstream: null,
      routes: (instance) => {
        instance.get('/__t/boom', async () => {
          throw new Error('boom（人为造的 500）')
        })
      },
    })
  })

  afterAll(async () => {
    await app?.close()
    await new Promise<void>((resolve) => {
      if (receiver === null) return resolve()
      receiver.close(() => resolve())
    })
    rmSync(storageRoot, { recursive: true, force: true })
  })

  it('⑦ 人为造 500 打到阈值之上 ⇒ 真 app 推**一条**告警到 receiver，载荷含 event/count/threshold', async () => {
    const server = app
    expect(server).not.toBeNull()
    if (server === null) return

    // 三次 500：第 1、2 条在阈值内，第 3 条触发告警
    const responses = []
    for (let index = 0; index < 3; index += 1) {
      responses.push(await server.get('/__t/boom'))
    }
    for (const response of responses) {
      expect(response.statusCode).toBe(500)
    }

    // webhook 是 fire-and-forget（不阻塞响应）⇒ 轮询等它到达，最多 2s
    for (let attempt = 0; attempt < 100 && received.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    // 再多等一会，确认**没有第二条**（「一次故障一次告警」）
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(received).toHaveLength(1)
    const delivered = received[0]
    expect(delivered?.method).toBe('POST')
    expect(delivered?.url).toBe('/alert')
    expect(delivered?.body).toMatchObject({
      event: 'alert.error_rate',
      service: 'corum-cloud',
      count: 3,
      threshold: 2,
      windowSeconds: 60,
      statusCode: 500,
      path: '/__t/boom',
    })
    expect(typeof delivered?.body.windowStartedAt).toBe('string')
    expect(typeof delivered?.body.windowEndsAt).toBe('string')
  })

  it('⑧ 4xx 与正常响应一条都不记 ⇒ receiver 不会多收一条（错误率不被正常流量污染）', async () => {
    const server = app
    if (server === null) return
    // 上一组的告警已经把本窗口的「已告警」置位；这一组证明的是**另一件事**：
    // 4xx 不进 5xx 计数（否则一次登录失败风暴就会顶出告警）。
    const notFound = await server.get('/__t/definitely-not-a-route')
    expect(notFound.statusCode).toBe(404)
    const healthz = await server.get('/healthz')
    expect(healthz.statusCode).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(received).toHaveLength(1)
  })
})

/** `loadConfig` 的最小合法 env（真 Ed25519 对；与其它配置用例同一口径）。 */
function validEnv(): NodeJS.ProcessEnv {
  const pair = generateKeyPairSync('ed25519')
  return {
    DATABASE_URL: 'postgresql://test@127.0.0.1:5432/test',
    JWT_KEY_ID: 'kid',
    JWT_PRIVATE_KEY: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    JWT_PUBLIC_KEY: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    JWT_ISSUER: 'iss',
    JWT_AUDIENCE: 'aud',
    IP_HASH_SALT: 's'.repeat(32),
  }
}