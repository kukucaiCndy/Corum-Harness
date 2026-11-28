import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll } from 'vitest'

import { createClock } from '../../src/domains/auth/clock.js'
import type { MailQueue } from '../../src/domains/auth/mail-queue.js'
import type { MailMessage, MemoryMailer } from '../../src/domains/auth/mailer.js'
import { AUTH_WEB_PATHS, readTokenFromLink } from '../../src/domains/auth/templates.js'
import type { AuthServices } from '../../src/domains/auth/services.js'
import type { ObjectStorage } from '../../src/storage/index.js'
import { LocalStorage } from '../../src/storage/local.js'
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
 *     不是「以为是内存其实连了 SMTP」。真实 SMTP → Mailhog 的闭环在 `test/auth/mailhog.spec.ts`
 *     （它自建 `buildApp` + SMTP 驱动，条件轮询 `:8025/api/v2/messages`）；
 *  3. **时钟可注入**：`clock.advance()` 移动 `app.auth` 的时钟（F‑2 的 45s 宽限期**绝不**
 *     靠 `sleep(45_000)` 测）；一切时间断言都以 `clock.now()` 为基准。
 *
 * 第四条（SEC‑1 落地后新增）：**限流桶跨用例会累计**（`register` 5/h/IP 等），所以
 * `resetRateLimits()` 在每个用例前清一次；真去验限流的用例自己别清（它们归 SEC‑1 的
 * 用例面，不在认证链路用例里互相干扰）。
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
  /**
   * 本基座的对象存储实例 —— **就是 `buildApp` 拿到的那个**（`useTestApp({ storage })`）。
   *
   * 为什么会出现在这里：`auth/purge-due` 现在要删掉注销账户的头像对象，而 `runJobOnce`
   * 的 `storage` 是必填的（见 `src/jobs/index.ts` 的 `JobContext.storage`）。缺省是临时目录里的
   * `LocalStorage`（用例之间互不干扰、也不往包的 `var/storage` 里留残渣），
   * 需要断言「盘上文件真的没了」的用例直接拿它查 `head(key)` / 落盘路径。
   */
  readonly storage: ObjectStorage
  factory(): TestFactory
}

export interface AuthHarnessOptions {
  startMs?: number
  /**
   * 覆盖对象存储（缺省 = 临时目录里的 `LocalStorage`）。
   * 现有用例都不需要它；留给「删失败也不阻断匿名化」这类要包一层假驱动的用例。
   */
  storage?: ObjectStorage
}

export function useAuthHarness(options: AuthHarnessOptions = {}): AuthHarness {
  const database = useTestDatabase()
  // 存储**缺省注临时目录**：用例不该往包的 `var/storage` 里写（那是 dev 的落盘点）。
  // 自己建的自己清（`afterAll` 删目录）；调用方注入的归调用方。
  let storage: ObjectStorage
  if (options.storage === undefined) {
    const root = mkdtempSync(join(tmpdir(), 'corum-auth-storage-'))
    storage = new LocalStorage(root)
    afterAll(() => {
      rmSync(root, { recursive: true, force: true })
    })
  } else {
    storage = options.storage
  }
  const api = useTestApp({ database, storage })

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
    storage,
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

/**
 * 清空限流计数（SEC‑1 的桶是**进程内**、跨用例累计的）。
 *
 * 为什么这是基座职责：认证链路用例关心的是「注册/登录/刷新/找回」的语义，而不是
 * 桶容量；同一个文件里连注册十几个账号会撞 `register`（5/h/IP）⇒ 一条 429 把真断言的
 * 现场盖掉。限流本身的判据由 SEC‑1 的用例面负责（它们**不**调本函数）。
 */
export function resetRateLimits(harness: AuthHarness): void {
  harness.services.rateLimiter.reset()
}

let ipSequence = 0

/**
 * 每次注册/登录换一个来源 IP（RFC 5737 的两段文档网段轮换）。
 *
 * 用途：`register` 桶按 IP 计（5/h）⇒ 同一 IP 连注册会把本域用例打成 429；
 * 每个账号一个独立来源同时让「按 IP 的桶」与「按账户的桶」都不互相污染。
 */
export function uniqueIp(): string {
  ipSequence += 1
  const block = ipSequence % 2 === 0 ? '198.51.100' : '203.0.113'
  const host = (Math.floor(ipSequence / 2) % 250) + 1
  return `${block}.${host}`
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
  options: {
    email?: string
    password?: string
    displayName?: string
    remoteAddress?: string
  } = {},
): Promise<Account> {
  const email = options.email ?? uniqueEmail()
  const password = options.password ?? TEST_PASSWORD
  const res = await harness.api.post(
    `${API}/auth/register`,
    {
      email,
      password,
      ...(options.displayName === undefined ? {} : { displayName: options.displayName }),
    },
    { remoteAddress: options.remoteAddress ?? uniqueIp() },
  )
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
    remoteAddress?: string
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
    { remoteAddress: options.remoteAddress ?? uniqueIp() },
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

/**
 * `postgres` 的 `unsafe()` 查询把 `timestamptz` 交回来是**字符串**（只有 drizzle 的
 * 列类型声明才会解析成 `Date`）。用例要比较时间就一定先归一 —— 否则断言里会拿到
 * `'2026-03-01 00:00:00+00'` 这种字符串，且 `.getTime()` 直接炸。
 */
export function asDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value
  const parsed = new Date(String(value))
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function requireDate(value: unknown, label: string): Date {
  const parsed = asDate(value)
  if (parsed === null) throw new Error(`${label} 不是合法时间：${String(value)}`)
  return parsed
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
  const rows = await harness.database.sql.unsafe<
    Array<{
      id: string
      revoked_reason: string | null
      revoked_at: unknown
      grace_until: unknown
      rotated_from_id: string | null
      hash_bytes: number
    }>
  >(
    `select id, revoked_reason, revoked_at, grace_until, rotated_from_id,
            octet_length(token_hash) as hash_bytes
       from public.refresh_tokens where device_id = $1::uuid order by issued_at asc`,
    [deviceId],
  )
  return rows.map((row) => ({
    id: row.id,
    revoked_reason: row.revoked_reason,
    revoked_at: asDate(row.revoked_at),
    grace_until: asDate(row.grace_until),
    rotated_from_id: row.rotated_from_id,
    hash_bytes: row.hash_bytes,
  }))
}

/**
 * 审计行（按动作，可选按主体/目标收窄）。
 *
 * **为什么必须能收窄**（实测的红）：一个 spec 文件里的所有用例共用**同一个隔离库**，
 * 而「按动作取行」是**全库**口径 ⇒ 前面用例写下的同动作审计行会累计到后面用例的
 * `toHaveLength(n)` 上（`refresh.grace_used` 期望 5 实得 6、`password.changed` 期望 0
 * 实得 3）。判据本身没错（「恰好一条审计」是安全语义），错的是取样面：给 `userId` /
 * `deviceId` 就把它收回到**本用例的**主体上，别让用例顺序变成隐式输入。
 */
export interface AuditRowFilter {
  /** `audit_logs.actor_user_id`（谁做的）。 */
  userId?: string | undefined
  /** `audit_logs.target_id`（设备/用户/插件 id，`text` 列）。 */
  targetId?: string | undefined
}

export async function auditRows(
  harness: AuthHarness,
  action: string,
  filter: AuditRowFilter = {},
): Promise<Array<{ action: string; actor_user_id: string | null; target_id: string | null; metadata: Record<string, unknown> | null }>> {
  return harness.database.sql.unsafe(
    `select action, actor_user_id, target_id, metadata from public.audit_logs
      where action = $1
        and ($2::uuid is null or actor_user_id = $2::uuid)
        and ($3::text is null or target_id = $3::text)
      order by id asc`,
    [action, filter.userId ?? null, filter.targetId ?? null],
  )
}

/** `users` 行里的安全相关列（口令哈希、验证时间、状态）。 */
export async function userSecretRow(
  harness: AuthHarness,
  userId: string,
): Promise<{ password_hash: string | null; email_verified_at: Date | null; status: string }> {
  const rows = await harness.database.sql.unsafe<
    Array<{ password_hash: string | null; email_verified_at: unknown; status: string }>
  >('select password_hash, email_verified_at, status from public.users where id = $1', [userId])
  const row = rows[0]
  if (row === undefined) throw new Error(`users 里没有 ${userId}`)
  return {
    password_hash: row.password_hash,
    email_verified_at: asDate(row.email_verified_at),
    status: row.status,
  }
}

/** 设备行（撤销标记 / 名字 / 平台 / 最近使用时间）。 */
export async function deviceRow(
  harness: AuthHarness,
  deviceId: string,
): Promise<{
  name: string
  platform: string
  revoked_at: Date | null
  last_seen_at: Date
}> {
  const rows = await harness.database.sql.unsafe<
    Array<{ name: string; platform: string; revoked_at: unknown; last_seen_at: unknown }>
  >('select name, platform, revoked_at, last_seen_at from public.devices where id = $1', [deviceId])
  const row = rows[0]
  if (row === undefined) throw new Error(`devices 里没有 ${deviceId}`)
  return {
    name: row.name,
    platform: row.platform,
    revoked_at: asDate(row.revoked_at),
    last_seen_at: requireDate(row.last_seen_at, 'devices.last_seen_at'),
  }
}

/** 该用户全部 refresh 行的吊销理由（含未吊销的 `null`）。 */
export async function refreshRevokedReasons(
  harness: AuthHarness,
  userId: string,
): Promise<Array<string | null>> {
  const rows = await harness.database.sql.unsafe<Array<{ revoked_reason: string | null }>>(
    'select revoked_reason from public.refresh_tokens where user_id = $1 order by issued_at asc',
    [userId],
  )
  return rows.map((row) => row.revoked_reason)
}