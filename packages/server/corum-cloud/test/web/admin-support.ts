import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll } from 'vitest'

import { createClock } from '../../src/domains/auth/clock.js'
import type { MailQueue } from '../../src/domains/auth/mail-queue.js'
import type { MemoryMailer } from '../../src/domains/auth/mailer.js'
import type { AuthServices } from '../../src/domains/auth/services.js'
import { WEB_SESSION_COOKIE_NAME } from '../../src/domains/auth/web-session.js'
import { CSRF_COOKIE_NAME, CSRF_FIELD_NAME } from '../../src/http/csrf.js'
import { LocalStorage } from '../../src/storage/local.js'
import { WEB_PATHS } from '../../src/web/paths.js'
import { ADMIN_WEB_PATHS } from '../../src/web/admin/paths.js'
import { WEB_FORM_CONTENT_TYPE } from '../../src/web/routes.js'
import type { InjectOptions, InjectResponse, TestAppHandle } from '../helpers/app.js'
import { useTestApp } from '../helpers/app.js'
import { useTestDatabase, type TestDatabaseHandle } from '../helpers/db.js'
import { createFactory, TEST_PASSWORD, type TestFactory } from '../helpers/factory.js'
import {
  registerAndVerify,
  resetRateLimits,
  uniqueIp,
  type AuthHarness,
  type TestClockControl,
} from '../auth/support.js'

/**
 * **审核后台用例基座**（Step 5 ADM‑2 / ADM‑3 / MK‑14 共用）。
 *
 * 与 `test/auth/support.ts` 的 `useAuthHarness()` 是同一套纪律（真 `buildApp`、真路由、
 * 真会话、真 CSRF），额外多两件本单元需要的东西：
 *
 * 1. **对象存储注入**：详情页要读 README 原文，而 README 落在对象存储里。不给的话
 *    `buildApp` 会按 `config.storage` 落到包的 `var/storage` —— 测试写生产目录等于污染。
 *    这里给一个 `mkdtemp` 的 `LocalStorage`，`afterAll` 清掉。
 * 2. **memory mailer 的显式断言**：MK‑14 判据是「只入队、不入 SMTP」，所以用例必须
 *    确认驱动真的是 `memory`（否则「没发信」的断言毫无意义）。
 *
 * ## 三条不变式（照抄 `test/README.md` 与 `test/auth/support.ts`，别绕开）
 *
 * · **不伪造 actor**：`fakeAuth` 保持缺省关闭，管理员的身份由**真登录**产生
 *   （`POST /login` 网页表单 → `corum_session` cookie），CSRF 由**真页面**里的 hidden 令牌
 *   产生（`GET /admin` 的响应）。判据「非 admin ⇒ 403」「缺令牌 ⇒ 403」如果靠夹具伪造，
 *   测的就是夹具；
 * · **`users.role` 真改库**：`registerAndVerify()` 造出来的账号默认 `role='user'`，升 admin
 *   这一步也必须落在库里（`update public.users set role='admin'`）—— 与 Step 3 的做法一致；
 * · **限流每个用例前清一次**：`login` 桶按 ip+account 计，同一个文件里反复登录会把
 *   重新登录打成 429（`resetRateLimits()`）。
 */

/** 用例的「现在」（固定值：等待时长/时间戳断言不依赖真实时钟）。 */
export const ADMIN_START_MS = Date.parse('2026-03-01T00:00:00.000Z')

export interface AdminHarness extends AuthHarness {
  /** 详情页读 README 用的对象存储（临时目录，`afterAll` 删）。 */
  readonly storage: LocalStorage
}

/** 装配审核后台用例基座（须在 `describe` 顶层调用，内部注册 beforeAll/afterAll）。 */
export function useAdminHarness(options: { startMs?: number } = {}): AdminHarness {
  const database: TestDatabaseHandle = useTestDatabase()
  const storageRoot = mkdtempSync(join(tmpdir(), 'corum-admin-review-'))
  const storage = new LocalStorage(storageRoot)
  const api: TestAppHandle = useTestApp({ database, storage })

  let current = options.startMs ?? ADMIN_START_MS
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
    const services = api.app.auth
    if (services.mailer.driver !== 'memory') {
      throw new Error(
        `审核后台用例必须用 memory mailer（当前 driver=${services.mailer.driver}）：` +
          'MK‑14 的判据是「只入队、不入 SMTP」，真发信会让断言失去意义。',
      )
    }
    memoryMailer = services.mailer as MemoryMailer
    services.overrideClock(createClock(() => current))
  })

  afterAll(() => {
    rmSync(storageRoot, { recursive: true, force: true })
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
    factory: (): TestFactory => createFactory(database.db),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP 夹具（表单 / cookie / CSRF）
// ─────────────────────────────────────────────────────────────────────────────

/** 把对象编码成表单体（浏览器原生表单的编码）。 */
export function formBody(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString()
}

/** 表单 POST（默认带 urlencoded 头）。 */
export async function postForm(
  harness: AdminHarness,
  url: string,
  fields: Record<string, string>,
  options: Omit<InjectOptions, 'url' | 'method' | 'payload'> = {},
): Promise<InjectResponse> {
  return harness.api.inject({
    method: 'POST',
    url,
    payload: formBody(fields),
    headers: { 'content-type': WEB_FORM_CONTENT_TYPE, ...(options.headers ?? {}) },
    ...(options.cookies === undefined ? {} : { cookies: options.cookies }),
    ...(options.remoteAddress === undefined ? {} : { remoteAddress: options.remoteAddress }),
  })
}

/** 响应头里所有 `Set-Cookie`（单条给 string、多条给数组）。 */
export function setCookies(res: InjectResponse): string[] {
  const raw = res.headers['set-cookie']
  if (raw === undefined) return []
  return Array.isArray(raw) ? raw.map(String) : [String(raw)]
}

/** 从 `Set-Cookie` 列表里取某枚 cookie 的值（不存在 ⇒ `null`）。 */
export function cookieValue(cookies: readonly string[], name: string): string | null {
  for (const cookie of cookies) {
    const matched = new RegExp(`^${name}=([^;]*)`).exec(cookie)
    if (matched !== null) return matched[1] ?? ''
  }
  return null
}

/** 页面里的双提交令牌（hidden 字段）——渲染形态即生产形态。 */
export function hiddenCsrf(html: string): string | null {
  const matched = new RegExp(`name="${CSRF_FIELD_NAME}" value="([^"]+)"`).exec(html)
  return matched === null ? null : (matched[1] ?? null)
}

/** 带会话的 GET。 */
export async function getWithSession(
  harness: AdminHarness,
  url: string,
  session: string | null,
  options: Omit<InjectOptions, 'url' | 'method'> = {},
): Promise<InjectResponse> {
  return harness.api.inject({
    method: 'GET',
    url,
    ...(session === null ? {} : { cookies: { [WEB_SESSION_COOKIE_NAME]: session } }),
    ...(options.remoteAddress === undefined ? {} : { remoteAddress: options.remoteAddress }),
    ...(options.headers === undefined ? {} : { headers: options.headers }),
  })
}

export interface AdminAccount {
  readonly userId: string
  readonly email: string
  readonly password: string
  /** 网页会话（`corum_session` 的 secret）。 */
  readonly session: string
}

/**
 * 造一个**真登录的 admin**（注册 → 验证邮箱 → 库里升 role → 网页表单登录）。
 *
 * 三步都不能省：不验证邮箱登录会 403 `email_unverified`；不改库 role 登录后一切 admin
 * 面都是 403（那条正是 ADM‑2① 的判据本体）；不走网页登录就拿不到 `corum_session`。
 */
export async function createAdminAccount(
  harness: AdminHarness,
  options: { email?: string; displayName?: string } = {},
): Promise<AdminAccount> {
  resetRateLimits(harness)
  const account = await registerAndVerify(harness, {
    ...(options.email === undefined ? {} : { email: options.email }),
    password: TEST_PASSWORD,
  })
  await harness.database.sql.unsafe(`update public.users set role = 'admin' where id = $1`, [
    account.userId,
  ])
  const session = await webLogin(harness, account.email, account.password)
  return { userId: account.userId, email: account.email, password: account.password, session }
}

/** 网页表单登录（真口令），返回会话 cookie 的值。 */
export async function webLogin(
  harness: AdminHarness,
  email: string,
  password: string,
): Promise<string> {
  const csrf = await fetchCsrf(harness, WEB_PATHS.login, null)
  const res = await postForm(
    harness,
    WEB_PATHS.login,
    { email, password, [CSRF_FIELD_NAME]: csrf.token },
    {
      cookies: { [CSRF_COOKIE_NAME]: csrf.cookie },
      remoteAddress: uniqueIp(),
    },
  )
  if (res.statusCode !== 303) {
    throw new Error(`网页登录失败（${res.statusCode}）：${res.body}`)
  }
  const session = cookieValue(setCookies(res), WEB_SESSION_COOKIE_NAME)
  if (session === null) throw new Error('网页登录没有下发 corum_session')
  return session
}

/**
 * 取一枚可用 CSRF 令牌 + 对应 cookie（真实走一次 GET）。
 *
 * 默认在 `/admin` 首页取：那一页由共享骨架 `layout()` 渲染，**带登出表单**，
 * 因此必然有 hidden `_csrf`（匿名页也一样）—— 也就是说「令牌从页面里来」这条链路
 * 在每个后台页面上都成立，不是专门为用例留的口子。
 */
export async function fetchCsrf(
  harness: AdminHarness,
  pageUrl: string = ADMIN_WEB_PATHS.home,
  session: string | null,
): Promise<{ token: string; cookie: string; body: string; status: number }> {
  const res = await getWithSession(harness, pageUrl, session)
  const body = res.body
  const token = hiddenCsrf(body)
  const cookie = cookieValue(setCookies(res), CSRF_COOKIE_NAME)
  return {
    token: token ?? '',
    cookie: cookie ?? '',
    body,
    status: res.statusCode,
  }
}

/**
 * 带 CSRF 的后台表单 POST（自动取令牌 + 自动带会话 cookie）。
 *
 * `formPage` 必须是同一会话能打开的后台页面（默认 `/admin`）。
 */
export async function postAdminForm(
  harness: AdminHarness,
  url: string,
  fields: Record<string, string>,
  account: { session: string },
  formPage: string = ADMIN_WEB_PATHS.home,
): Promise<InjectResponse> {
  const csrf = await fetchCsrf(harness, formPage, account.session)
  if (csrf.token === '' || csrf.cookie === '') {
    throw new Error(`没有从 ${formPage} 取到 CSRF 令牌（status=${csrf.status}）`)
  }
  return postForm(
    harness,
    url,
    { ...fields, [CSRF_FIELD_NAME]: csrf.token },
    {
      cookies: {
        [WEB_SESSION_COOKIE_NAME]: account.session,
        [CSRF_COOKIE_NAME]: csrf.cookie,
      },
    },
  )
}
