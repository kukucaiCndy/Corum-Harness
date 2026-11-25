import { beforeAll } from 'vitest'

import { createClock } from '../../src/domains/auth/clock.js'
import type { MailQueue } from '../../src/domains/auth/mail-queue.js'
import type { MailMessage, MemoryMailer } from '../../src/domains/auth/mailer.js'
import { AUTH_WEB_PATHS, readTokenFromLink } from '../../src/domains/auth/templates.js'
import type { AuthServices } from '../../src/domains/auth/services.js'
import { useTestApp, type InjectOptions, type TestAppHandle } from '../helpers/app.js'
import { useTestDatabase, type TestDatabaseHandle } from '../helpers/db.js'
import {
  createFactory,
  TEST_EMAIL_DOMAIN,
  TEST_PASSWORD,
  uniqueName,
  type TestFactory,
} from '../helpers/factory.js'

/**
 * 认证域用例基座（Step 2）。
 *
 * 三条硬纪律（照 test/helpers/* 的口径，别绕开）：
 *  1. **复用 test/helpers**：`useTestDatabase()` 给隔离库，`useTestApp()` 走**真** `buildApp`
 *     ⇒ 真钩子、真错误信封、真路由。用例**不**自建 Fastify、**不**用 fakeAuth 代替认证链路
 *     （`fakeAuth` 在本基座里保持缺省关闭；需要身份的用例自己登录拿真 JWT）；
 *  2. **memory mailer 是显式选择**：`beforeAll` 里断言 `app.auth.mailer.driver === 'memory'`，
 *     不是「以为是内存其实连了 SMTP」。真实 SMTP → Mailhog 的闭环在独立 e2e 脚本里；
 *  3. **时钟可注入**：`clock.advance()` 移动 `app.auth` 的时钟（F‑2 的 45s 宽限期**绝不**
 *     靠 `sleep(45_000)` 测）；一切时间断言都以 `clock.now()` 为基准。
 */

/** 云端 API 前缀（api.md 统一约定）。 */
export const API = '/api/v1'

/** 用例的「现在」（固定值：时间断言不依赖真实时钟）。 */
export const START_MS = Date.parse('2026-03-01T00:00:00.000Z')

export interface TestClockControl {
  now(): number
  iso(): string
  /** 前进（毫秒）。 */
  advance(ms: number): void
  /** 跳到绝对时刻（毫秒）。 */
  set(ms: number): void
}

export interface AuthHarness {
  readonly database: TestDatabaseHandle
  readonly api: TestAppHandle
  readonly services: AuthServices
  readonly clock: TestClockControl
  readonly mailer: MemoryMailer
  readonly mailQueue: MailQueue
  factory(): TestFactory
}

export function useAuthHarness(options: { startMs?: number } = {}): AuthHarness {
  const database = useTestDatabase()
  const api = useTestApp({ database })

  let current = options.startMs ?? START_MS
  const clock: TestClockControl = {
    now: () => current,
    iso: () => new Date(current).toISOString(),
    advance: (ms) => {
      current += ms
    },
    set: (ms) => {
      current = ms
    },
  }

  let memoryMailer: MemoryMailer | null = null

  beforeAll(() => {
    // 这里 getter 会等 `useTestApp` 的 beforeAll 完成（注册顺序：db → app → 本钩子）
    const services = api.app.auth
    if (services.mailer.driver !== 'memory') {
      throw new Error(
        `认证用例必须用 memory mailer（当前 driver=${services.mailer.driver}）：` +
          '单测不该真发信（会写进 dev 的 Mailhog）。真实 SMTP 闭环见 scripts/auth-mailhog-e2e.mjs。',
      )
    }
    memoryMailer = services.mailer as MemoryMailer
    // 时钟接缝：之后所有请求/域调用都用这个可控时钟
    services.overrideClock(createClock(() => current))
  })

  const requireMailer = (): MemoryMailer => {
    if (memoryMailer === null) {
      throw new Error('mailer 尚未就绪：请在用例里调用（beforeAll 已注册，先跑一次）')
    }
    return memoryMailer
  }

  return {
    database,
    api,
    get services(): AuthServices {
      return api.app.auth
    },
    clock,
    get mailer(): MemoryMailer {
      return requireMailer()
    },
    get mailQueue(): MailQueue {
      return api.app.auth.mailQueue
    },
    factory: () => createFactory(database.db),
  }
}

/** `Authorization: Bearer` 头。 */
export function bearer(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${token}`, ...extra }
}

export interface Account {
  userId: string
  email: string
  password: string
}

export function uniqueEmail(prefix = 'auth'): string {
  return `${uniqueName(prefix)}@${TEST_EMAIL_DOMAIN}`
}

/** 注册一个账号（真实路由）。 */
export async function registerAccount(
  harness: AuthHarness,
  options: { email?: string; password?: string; displayName?: string } = {},
): Promise<Account> {
  const email = options.email ?? uniqueEmail()
  const password = options.password ?? TEST_PASSWORD
  const res = await harness.api.post(`${API}/auth/register`, {
    email,
    password,
    ...(options.displayName === undefined ? {} : { displayName: options.displayName }),
  })
  if (res.statusCode !== 200) {
    throw new Error(`注册失败（${res.statusCode}）：${res.body}`)
  }
  const body = res.json<{ userId: string }>()
  return { userId: body.userId, email, password }
}

/** 该邮箱收到的**最新**一封邮件。 */
export function newestMailTo(mailer: MemoryMailer, email: string): MailMessage | undefined {
  for (let i = mailer.outbox.length - 1; i >= 0; i -= 1) {
    const message = mailer.outbox[i]
    if (message !== undefined && message.to === email) return message
  }
  return undefined
}

/** 从邮件正文里取链接（正文里只有一个 `http(s)` URL 时最简单可靠）。 */
export function linkFromMail(message: MailMessage): string {
  const matched = /(https?:\/\/\S+)/.exec(message.text)
  if (matched === null || matched[1] === undefined) {
    throw new Error(`邮件正文里没有链接：${message.text}`)
  }
  return matched[1]
}

const PATH_BY_KIND = {
  verify: AUTH_WEB_PATHS.emailVerify,
  reset: AUTH_WEB_PATHS.passwordReset,
} as const

/** 取该邮箱最新一封对应类型邮件里的 token（**链接 → token** 这一段也一并证明）。 */
export function tokenFromMail(
  mailer: MemoryMailer,
  email: string,
  kind: 'verify' | 'reset',
): string {
  const wantedPath = PATH_BY_KIND[kind]
  for (let i = mailer.outbox.length - 1; i >= 0; i -= 1) {
    const message = mailer.outbox[i]
    if (message === undefined || message.to !== email) continue
    const link = linkFromMail(message)
    if (!link.includes(wantedPath)) continue
    const token = readTokenFromLink(link)
    if (token !== null) return token
  }
  throw new Error(`没有找到 ${email} 的 ${kind} 邮件（outbox=${mailer.outbox.length}）`)
}

/** 注册 + 点验证链接（AUTH-1 + AUTH-2 的常用前置）。 */
export async function registerAndVerify(
  harness: AuthHarness,
  options: { email?: string; password?: string } = {},
): Promise<Account> {
  const account = await registerAccount(harness, options)
  // 后台队列是异步的：等它把信投进 outbox（memory mailer 的投递是即时的）
  await harness.mailQueue.drain()
  const token = tokenFromMail(harness.mailer, account.email, 'verify')
  const res = await harness.api.post(`${API}/auth/email/verify`, { token })
  if (res.statusCode !== 200) {
    throw new Error(`邮箱验证失败（${res.statusCode}）：${res.body}`)
  }
  return account
}

export interface LoginBody {
  accessToken: string
  refreshToken: string
  accessExpiresIn: number
  deviceId: string
  user: { id: string; email: string; emailVerified: boolean }
}

/** 真登录（真实路由），返回 body。 */
export async function loginAccount(
  harness: AuthHarness,
  options: {
    email: string
    password: string
    deviceName?: string
    platform?: string
  },
): Promise<LoginBody> {
  const res = await harness.api.post(
    `${API}/auth/login`,
    {
      email: options.email,
      password: options.password,
      ...(options.deviceName === undefined ? {} : { deviceName: options.deviceName }),
      ...(options.platform === undefined ? {} : { platform: options.platform }),
    },
  )
  if (res.statusCode !== 200) {
    throw new Error(`登录失败（${res.statusCode}）：${res.body}`)
  }
  return res.json<LoginBody>()
}

/** 用 refresh 换新一对（真实路由）。 */
export async function refreshTokens(
  harness: AuthHarness,
  refreshToken: string,
  options: Omit<InjectOptions, 'url' | 'method' | 'payload'> = {},
): Promise<{ statusCode: number; body: { accessToken?: string; refreshToken?: string; error?: { code: string } } }> {
  const res = await harness.api.post(`${API}/auth/refresh`, { refreshToken }, options)
  return { statusCode: res.statusCode, body: res.json() }
}

/** 某设备下仍有效的 refresh 条数（AUTH-4「不能双发无界链」的判据）。 */
export async function liveRefreshCount(
  harness: AuthHarness,
  filter: { userId?: string; deviceId?: string },
): Promise<number> {
  const rows = await harness.database.sql.unsafe<Array<{ n: number }>>(
    `select count(*)::int as n from public.refresh_tokens
      where revoked_at is null
        and ($1::uuid is null or user_id = $1::uuid)
        and ($2::uuid is null or device_id = $2::uuid)`,
    [filter.userId ?? null, filter.deviceId ?? null],
  )
  return rows[0]?.n ?? 0
}

/** `refresh_tokens` 里某设备的行（按签发时间升序）。 */
export async function refreshRows(
  harness: AuthHarness,
  deviceId: string,
): Promise<
  Array<{
    id: string
    revoked_reason: string | null
    revoked_at: Date | null
    grace_until: Date | null
    rotated_from_id: string | null
    hash_bytes: number
  }>
> {
  return harness.database.sql.unsafe(
    `select id, revoked_reason, revoked_at, grace_until, rotated_from_id,
            octet_length(token_hash) as hash_bytes
       from public.refresh_tokens where device_id = $1::uuid order by issued_at asc`,
    [deviceId],
  )
}

/** 审计行（按动作）。 */
export async function auditRows(
  harness: AuthHarness,
  action: string,
): Promise<Array<{ action: string; actor_user_id: string | null; target_id: string | null; metadata: Record<string, unknown> | null }>> {
  return harness.database.sql.unsafe(
    `select action, actor_user_id, target_id, metadata from public.audit_logs
      where action = $1 order by id asc`,
    [action],
  )
}