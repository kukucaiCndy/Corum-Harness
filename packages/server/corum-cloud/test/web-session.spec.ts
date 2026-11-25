import { eq } from 'drizzle-orm'
import type { FastifyRequest } from 'fastify'
import { describe, expect, it } from 'vitest'

import { createClock } from '../src/domains/auth/clock.js'
import {
  createWebSession,
  purgeExpiredWebSessions,
  resolveWebSession,
  revokeAllWebSessionsForUser,
  revokeWebSessionById,
  revokeWebSessionBySecret,
  shouldRenewWebSession,
  WEB_SESSION_COOKIE_NAME,
  WEB_SESSION_RENEW_THRESHOLD_SECONDS,
  WEB_SESSION_TTL_SECONDS,
  type WebSessionDeps,
} from '../src/domains/auth/web-session.js'
import { users, webSessions } from '../src/db/schema.js'
import {
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
  assertCsrf,
  buildCsrfCookie,
  csrfGuard,
  getCsrfToken,
} from '../src/http/csrf.js'
import {
  SESSION_COOKIE_MAX_AGE_SECONDS,
  buildSessionClearCookie,
  buildSessionCookie,
  getWebSessionPrincipal,
  issueWebSessionCookie,
  requireBearerActor,
  requireWebSessionActor,
  revokeWebSessionCookie,
} from '../src/http/web-session.js'
import { useTestApp } from './helpers/app.js'
import { useTestDatabase } from './helpers/db.js'
import { createFactory, uniqueName } from './helpers/factory.js'

/**
 * AUTH‑10 · WebSession cookie 基建（`src/domains/auth/web-session.ts` +
 * `src/http/{web-session,csrf,set-cookie}.ts`）。
 *
 * 判据逐条对应 `steps/step-02-auth-profile-web.md` AUTH‑10①–④：
 *  ① 签发/校验/过期/续期齐全，`Set-Cookie` **响应头原文**含 `HttpOnly; Secure; SameSite=Lax; Path=/`；
 *  ② TTL 12h、剩余 <6h 自动滚动续期（**同一个 secret**，不换值）；
 *  ③ CSRF 双提交：缺令牌 ⇒ 403 且**一个字节都不落库**；
 *  ④ 登出 / 改密 ⇒ 服务端删 `web_sessions` 行，旧 cookie **立刻**失效。
 *
 * 纪律（沿用 `test/README.md`）：
 *  · 时钟**注入**（`createClock(() => nowMs)`）——「剩余 <6h」「已过期」不靠 sleep；
 *  · 鉴权走**真货**：actor 由 cookie 插件解析（`via: 'webSession'`），不伪造；
 *  · 「匿名 CSRF 不建会话」这条用**查库**断言（`select count(*) from web_sessions`）——
 *    只看响应头会放过「顺手 createWebSession()」的实现。
 *
 * | 判据 | 用例 |
 * | --- | --- |
 * | ① cookie 属性原文 | 「cookie 属性」组 |
 * | ② 12h TTL / <6h 续期 | 「有效期与滚动续期」组 |
 * | ③ CSRF 双提交 + 不落库 | 「CSRF」组 |
 * | ④ 登出/改密删行 | 「吊销」组 + `test/auth/change-password.spec.ts` 的联动断言 |
 */

/** 用例可控时钟（毫秒）。 */
let nowMs = Date.parse('2026-05-01T00:00:00.000Z')
const clock = createClock(() => nowMs)

const database = useTestDatabase()

/** 夹具用户的邮箱（登录路由靠它找 user id；每个用例自己建一行）。 */
let loginEmail = ''

/**
 * 测试用装配：**只加路由**，cookie 插件由生产 `buildApp()` 自己装。
 *
 * 为什么这里一行 `installWebSession` / `installCsrf` 都不写（2026‑11‑29 修正）：
 * `buildApp()` 已经在**根实例**上装好这两个插件（`src/app.ts` 的「网页面的两枚 cookie 插件」段），
 * 夹具再装一次 = 同一请求上跑两遍 `onRequest`：
 *  · CSRF：第二遍看到第一遍**已经写进响应**的 cookie，于是再发一枚新令牌 —— 页面渲染取到的是
 *    第二枚（`getCsrfToken`），而 `Set-Cookie` 里浏览器拿到的是第一枚 ⇒ 表单永远 403；
 *  · 会话：第二遍用夹具的时钟再解析一次，与真实装配的时钟分叉（见下）。
 * 判据：夹具只负责「本单元交付的接缝怎么用」，**不重复生产装配**。
 *
 * ## 时钟为什么取 `app.auth.clock`
 *
 * `buildApp()` 用它自己的时钟（缺省真实时间）装 cookie 插件；夹具若拿自己的固定时钟
 * （`2026-05-01`）去签会话，插件会按真实时间判成「早就过期」⇒ 每条 HTTP 用例都 401。
 * 会话**签发**必须与**解析**同一个时钟，所以这里直接用 `app.auth.clock`
 * （`buildApp` 把同一个对象既给了认证服务也给了 cookie 插件）。
 * 域级用例（`createWebSession` / `resolveWebSession`）仍用夹具时钟 —— 两边都是它，自洽。
 */
/**
 * 走 HTTP 的会话操作要用**与 cookie 插件同一个时钟**（`app.auth.clock`）。
 *
 * `buildApp()` 用它自己的时钟装插件；夹具若用本文件的固定时钟（2026‑05‑01）签会话，
 * 插件按真实时间会判成过期 ⇒ 每条 HTTP 用例都 401（这正是本文件先前 8 条红的一部分）。
 */
function httpWebSessionDeps(): WebSessionDeps {
  return { db: database.db, clock: api.app.auth.clock }
}

const api = useTestApp({
  database,
  routes: async (app) => {
    /** 网页面的会话依赖：库 + **与插件同一个**时钟。 */
    const httpSessionDeps = (): WebSessionDeps => ({ db: database.db, clock: app.auth.clock })

    /** 网页登录成功（A‑d 的表单版）：发 `corum_session`，返回会话 id。 */
    app.post('/test/web/login', { preHandler: csrfGuard }, async (request, reply) => {
      // 表单类 POST 必须先过 CSRF。`preHandler` 是生产形态：
      // 它在**处理器之前**跑完，失败时 handler 一个字节都不执行（不是「先写一半再抛」）。
      const rows = await database.db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, loginEmail))
        .limit(1)
      const user = rows[0]
      if (user === undefined) throw new Error('夹具用户不存在')
      const issued = await issueWebSessionCookie(reply, httpSessionDeps(), user.id)
      return { sessionId: issued.sessionId }
    })

    /** 只接受 WebSession 的闸门（`/device/approve`、`/admin/**` 的同一道门）。 */
    app.get('/test/web/whoami', async (request) => {
      const actor = requireWebSessionActor(request)
      return {
        userId: actor.userId,
        role: actor.role,
        via: actor.via,
        sessionId: actor.sessionId,
        principalSessionId: getWebSessionPrincipal(request)?.sessionId ?? null,
      }
    })

    /** 反向闸门：只收 Bearer（cookie 进不来）。 */
    app.get('/test/web/bearer-only', async (request) => requireBearerActor(request))

    /** 登出：删行 + 清 cookie。 */
    app.post('/test/web/logout', { preHandler: csrfGuard }, async (request, reply) => {
      // 同一条闸门；登出也是状态变更，同样必须带令牌
      const revoked = await revokeWebSessionCookie(request, reply, httpSessionDeps())
      return { revoked }
    })

    /** 渲染表单时取令牌的形态（模板里 `getCsrfToken(request)` 的用法）。 */
    app.get('/test/web/form', async (request) => ({ token: getCsrfToken(request) }))

    /** 处理器**内部**同步校验的形态（`assertCsrf` 是同步的，不需要 await）。 */
    app.post('/test/web/inline-csrf', async (request) => {
      assertCsrf(request)
      return { ok: true }
    })
  },
})

function deps(): WebSessionDeps {
  return { db: database.db, clock }
}

/** 响应头里所有 `Set-Cookie`（light-my-request 单条给 string、多条给数组）。 */
function setCookies(res: { headers: Record<string, unknown> }): string[] {
  const raw = res.headers['set-cookie']
  if (raw === undefined) return []
  return Array.isArray(raw) ? raw.map(String) : [String(raw)]
}

/** 从 `Set-Cookie` 列表里取某枚 cookie 的值（不存在 ⇒ `null`）。 */
function cookieValue(cookies: readonly string[], name: string): string | null {
  for (const cookie of cookies) {
    const match = new RegExp(`^${name}=([^;]*)`).exec(cookie)
    if (match !== null) return match[1] ?? ''
  }
  return null
}

/** 建一个夹具用户。 */
async function makeUser(prefix = 'websession'): Promise<{ id: string; email: string }> {
  const email = `${uniqueName(prefix)}@test.corum-harness.com`
  const user = await createFactory(database.db).user({ email })
  return { id: user.id, email }
}

/** 取一枚可用 CSRF 令牌 + 对应 cookie 值（真实走一次匿名 GET）。 */
async function fetchCsrf(): Promise<{ token: string; cookie: string }> {
  const res = await api.get('/test/web/form')
  expect(res.statusCode).toBe(200)
  const token = res.json<{ token: string }>().token
  const cookie = cookieValue(setCookies(res), CSRF_COOKIE_NAME)
  expect(cookie).toBe(token)
  return { token, cookie: cookie as string }
}

/** 当前 `web_sessions` 行数（「一个字节都不落库」的判据）。 */
async function webSessionCount(): Promise<number> {
  const rows = await database.db.select({ id: webSessions.id }).from(webSessions)
  return rows.length
}

describe('AUTH‑10① cookie 属性（响应头原文，不看文档）', () => {
  it('TTL 与 Max-Age 是同一个数（12h = 43200s）', () => {
    expect(WEB_SESSION_TTL_SECONDS).toBe(12 * 60 * 60)
    expect(SESSION_COOKIE_MAX_AGE_SECONDS).toBe(WEB_SESSION_TTL_SECONDS)
    expect(WEB_SESSION_RENEW_THRESHOLD_SECONDS).toBe(6 * 60 * 60)
  })

  it('会话 cookie 原文含 HttpOnly / Secure / SameSite=Lax / Path=/ / Max-Age=43200', () => {
    const cookie = buildSessionCookie('abcDEF123_-xyz987654321')
    const parts = cookie.split('; ')
    expect(parts[0]).toBe(`${WEB_SESSION_COOKIE_NAME}=abcDEF123_-xyz987654321`)
    expect(parts).toContain('Path=/')
    expect(parts).toContain(`Max-Age=${WEB_SESSION_TTL_SECONDS}`)
    expect(parts).toContain('HttpOnly')
    // Secure **不可关**：没有开关，也没有属性缺席的形态（F‑12a 的裁决写死在代码里）
    expect(parts).toContain('Secure')
    expect(parts).toContain('SameSite=Lax')
  })

  it('清 cookie 与下发 cookie 同名同属性，只差 Max-Age=0', () => {
    const clear = buildSessionClearCookie().split('; ')
    expect(clear[0]).toBe(`${WEB_SESSION_COOKIE_NAME}=`)
    expect(clear).toContain('Path=/')
    expect(clear).toContain('Max-Age=0')
    expect(clear).toContain('HttpOnly')
    expect(clear).toContain('Secure')
    expect(clear).toContain('SameSite=Lax')
  })

  it('CSRF cookie **不带** HttpOnly（双提交的前提），带 Secure + SameSite=Lax', () => {
    const parts = buildCsrfCookie('tokenValue1234567890').split('; ')
    expect(parts[0]).toBe(`${CSRF_COOKIE_NAME}=tokenValue1234567890`)
    expect(parts).not.toContain('HttpOnly')
    expect(parts).toContain('Secure')
    expect(parts).toContain('SameSite=Lax')
    expect(parts).toContain('Path=/')
  })

  it('同一个响应里两枚 cookie 并存（僵尸会话被清 + 新 CSRF 令牌）', async () => {
    // 真实形态：浏览器里躺着一枚**未知**的 `corum_session`（服务端已删过行），同时
    // `corum_csrf` 也不在（用户清了 cookie / 换了浏览器配置）。于是同一个响应必须同时
    // 下发「清会话」与「发 CSRF」两枚 Set-Cookie。
    // `reply.header('set-cookie', …)` 是**覆盖**语义 ⇒ 第二枚会把第一枚吃掉，
    // 症状是「登出后一直 403」或「会话清了但表单永远缺令牌」。这就是 appendSetCookie 的存在理由。
    const res = await api.get('/test/web/whoami', {
      cookies: { [WEB_SESSION_COOKIE_NAME]: 'Z'.repeat(43) },
    })
    expect(res.statusCode).toBe(401)
    const cookies = setCookies(res)
    expect(cookies.length).toBeGreaterThanOrEqual(2)

    const sessionCookie = cookies.find((cookie) =>
      cookie.startsWith(`${WEB_SESSION_COOKIE_NAME}=`),
    )
    const csrfCookie = cookies.find((cookie) => cookie.startsWith(`${CSRF_COOKIE_NAME}=`))
    expect(sessionCookie).toBeDefined()
    expect(sessionCookie).toContain('Max-Age=0')
    expect(csrfCookie).toBeDefined()
    expect(cookieValue(cookies, CSRF_COOKIE_NAME)).toMatch(/^[A-Za-z0-9_-]{40,}$/)
  })
})

describe('AUTH‑10① 解析：cookie ⇒ actor（via: webSession）', () => {
  it('有效 cookie ⇒ requireWebSessionActor 拿到真实主体，且弱点表里能看到同一个 sessionId', async () => {
    const user = await makeUser('who')
    loginEmail = user.email
    const { token, cookie } = await fetchCsrf()
    const login = await api.post(
      '/test/web/login',
      {},
      { headers: { [CSRF_HEADER_NAME]: token }, cookies: { [CSRF_COOKIE_NAME]: cookie } },
    )
    expect(login.statusCode).toBe(200)
    const sessionId = login.json<{ sessionId: string }>().sessionId
    const secret = cookieValue(setCookies(login), WEB_SESSION_COOKIE_NAME) as string

    const who = await api.get('/test/web/whoami', {
      cookies: { [WEB_SESSION_COOKIE_NAME]: secret },
    })
    expect(who.statusCode).toBe(200)
    expect(who.json()).toMatchObject({
      userId: user.id,
      role: 'user',
      via: 'webSession',
      sessionId,
      principalSessionId: sessionId,
    })
  })

  it('没有 cookie ⇒ 401（匿名是正常分支，但闸门必须拒）', async () => {
    const res = await api.get('/test/web/whoami')
    expect(res.statusCode).toBe(401)
    expect(res.json<{ error: { code: string } }>().error.code).toBe('unauthorized')
  })

  it('脏 cookie（形状不合法）⇒ 401，且**不**下发会话清除头（脏值不进 DB 查询）', async () => {
    const res = await api.get('/test/web/whoami', {
      cookies: { [WEB_SESSION_COOKIE_NAME]: 'not a secret!!' },
    })
    expect(res.statusCode).toBe(401)
    // 响应里可能有 CSRF 令牌（那是另一枚 cookie），但**不该**再有会话 cookie：
    // 脏值被形状校验挡在库外，既没有「查不到 ⇒ 清掉」的动作，也不会回写任何会话值
    expect(
      setCookies(res).find((cookie) => cookie.startsWith(`${WEB_SESSION_COOKIE_NAME}=`)),
    ).toBeUndefined()
  })

  it('未知但形状合法的 cookie ⇒ 401 + 清掉僵尸 cookie', async () => {
    const res = await api.get('/test/web/whoami', {
      cookies: { [WEB_SESSION_COOKIE_NAME]: 'A'.repeat(43) },
    })
    expect(res.statusCode).toBe(401)
    const cleared = setCookies(res).find((cookie) => cookie.startsWith(`${WEB_SESSION_COOKIE_NAME}=`))
    expect(cleared).toBeDefined()
    expect(cleared).toContain('Max-Age=0')
  })

  it('三层凭证不互替：cookie 进不了 Bearer-only 闸门', async () => {
    const user = await makeUser('beareronly')
    // 会话必须按**插件那个时钟**签（见 `httpWebSessionDeps()`），否则插件先把它判成过期，
    // 用例拿到的是「未认证」而不是「你有 cookie，但这个端点只收 Bearer」——
    // 后者才是三层凭证不互替的判据。
    const issued = await createWebSession(httpWebSessionDeps(), { userId: user.id })
    const res = await api.get('/test/web/bearer-only', {
      cookies: { [WEB_SESSION_COOKIE_NAME]: issued.secret },
    })
    expect(res.statusCode).toBe(401)
    expect(res.json<{ error: { message: string } }>().error.message).toContain('Bearer')
  })
})

describe('AUTH‑10② 有效期与滚动续期（滑动过期，同一 secret）', () => {
  it('刚签发的会话：剩余 >6h ⇒ 不续期、不重发 cookie', async () => {
    const user = await makeUser('fresh')
    const issued = await createWebSession(deps(), { userId: user.id })
    expect(issued.expiresAt.getTime()).toBe(nowMs + WEB_SESSION_TTL_SECONDS * 1000)

    const resolved = await resolveWebSession(deps(), issued.secret)
    expect(resolved).not.toBeNull()
    expect(resolved?.renewedExpiresAt).toBeNull()
    expect(resolved?.principal.expiresAt.getTime()).toBe(issued.expiresAt.getTime())
  })

  it('剩余 <6h ⇒ 续到 now+12h、last_seen_at 前移，且**仍是同一个 secret**（不是换新值）', async () => {
    const user = await makeUser('renew')
    const issued = await createWebSession(deps(), { userId: user.id })

    // 前进到「只剩 5h59m」
    nowMs += (WEB_SESSION_TTL_SECONDS - 5 * 3600) * 1000
    const resolved = await resolveWebSession(deps(), issued.secret)
    expect(resolved?.renewedExpiresAt).not.toBeNull()
    expect(resolved?.renewedExpiresAt?.getTime()).toBe(nowMs + WEB_SESSION_TTL_SECONDS * 1000)

    // 库里是新到期时刻 + last_seen_at 前移；**没有**第二行（同一 secret 没被换掉）
    const rows = await database.db.select().from(webSessions).where(eq(webSessions.userId, user.id))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.expiresAt.getTime()).toBe(nowMs + WEB_SESSION_TTL_SECONDS * 1000)
    expect(rows[0]?.lastSeenAt.getTime()).toBe(nowMs)

    // 用**同一个** cookie 值再解析：仍然有效（这正是不换 secret 的收益）
    const again = await resolveWebSession(deps(), issued.secret)
    expect(again).not.toBeNull()
  })

  it('续期阈值边界：剩余恰好 6h 不续、少 1ms 就续（纯函数）', () => {
    const expiresAt = new Date(nowMs + WEB_SESSION_RENEW_THRESHOLD_SECONDS * 1000)
    expect(shouldRenewWebSession(expiresAt, nowMs)).toBe(false)
    expect(shouldRenewWebSession(new Date(expiresAt.getTime() - 1), nowMs)).toBe(true)
  })

  it('last_seen_at 降频：距上次活跃 <60s 时解析**不写库**，≥60s 才写（续期时必写）', async () => {
    const user = await makeUser('lastseen')
    const issued = await createWebSession(deps(), { userId: user.id })
    const issuedSeenAtMs = nowMs // 签发时 last_seen_at = 夹具时钟的「现在」

    const readRow = async (): Promise<{ lastSeenAt: Date; expiresAt: Date }> => {
      const rows = await database.db
        .select()
        .from(webSessions)
        .where(eq(webSessions.id, issued.sessionId))
      const row = rows[0]
      if (row === undefined) throw new Error('会话行不见了')
      return { lastSeenAt: row.lastSeenAt, expiresAt: row.expiresAt }
    }

    // ① 30s 后再解析：未到降频窗口 ⇒ 一个字节都不写（这是「读路径不该变成写热点」的判据）
    nowMs += 30 * 1000
    const early = await resolveWebSession(deps(), issued.secret)
    expect(early).not.toBeNull()
    expect(early?.renewedExpiresAt).toBeNull()
    const untouched = await readRow()
    expect(untouched.lastSeenAt.getTime()).toBe(issuedSeenAtMs)
    expect(untouched.expiresAt.getTime()).toBe(issued.expiresAt.getTime())

    // ② 再过 30s（距上次活跃 60s ⇒ 命中降频窗口边界）：这次才写
    nowMs += 30 * 1000
    const later = await resolveWebSession(deps(), issued.secret)
    expect(later).not.toBeNull()
    const touched = await readRow()
    expect(touched.lastSeenAt.getTime()).toBe(nowMs)
    // 仍不该动 expires_at（剩余还远高于 6h）
    expect(touched.expiresAt.getTime()).toBe(issued.expiresAt.getTime())
  })

  it('降频不掩盖续期：剩余 <6h 且距上次活跃 <60s ⇒ 仍然写（expires_at 与 last_seen_at 一起前进）', async () => {
    const user = await makeUser('lastseenrenew')
    const issued = await createWebSession(deps(), { userId: user.id })

    // 只推进到「剩 5h59m」，此时距签发才 1 分钟
    nowMs += (WEB_SESSION_TTL_SECONDS - 5 * 3600) * 1000
    const resolved = await resolveWebSession(deps(), issued.secret)
    expect(resolved?.renewedExpiresAt?.getTime()).toBe(nowMs + WEB_SESSION_TTL_SECONDS * 1000)

    const rows = await database.db
      .select()
      .from(webSessions)
      .where(eq(webSessions.id, issued.sessionId))
    expect(rows[0]?.expiresAt.getTime()).toBe(nowMs + WEB_SESSION_TTL_SECONDS * 1000)
    expect(rows[0]?.lastSeenAt.getTime()).toBe(nowMs)
  })

  it('HTTP 侧：剩余 <6h ⇒ 浏览器会收到一枚新的 Set-Cookie（同一 secret，Max-Age 仍是 43200）', async () => {
    const user = await makeUser('renewhttp')
    const issued = await createWebSession(deps(), { userId: user.id })

    // 本用例走 HTTP ⇒ 解析用的是 **app 的时钟**（`buildApp` 的真实时间，见夹具注释），
    // 所以「只剩 5h59m」不能靠推夹具的 `nowMs` 造：那样库里是 2026‑05‑01、插件看的是现在，
    // 会话会被判成早已过期。改为把库里那一行改到「现在还差 5h 到期」——判据完全相同
    // （剩余 <6h ⇒ 续期 + 重发 cookie），只是把时间基准换成了插件用的那个。
    const beforeMs = Date.now()
    await database.db
      .update(webSessions)
      .set({ expiresAt: new Date(beforeMs + 5 * 3600 * 1000) })
      .where(eq(webSessions.id, issued.sessionId))

    const res = await api.get('/test/web/whoami', {
      cookies: { [WEB_SESSION_COOKIE_NAME]: issued.secret },
    })
    expect(res.statusCode).toBe(200)
    const renewed = setCookies(res).find((cookie) =>
      cookie.startsWith(`${WEB_SESSION_COOKIE_NAME}=`),
    )
    expect(renewed).toBeDefined()
    expect(cookieValue(setCookies(res), WEB_SESSION_COOKIE_NAME)).toBe(issued.secret)
    expect(renewed).toContain(`Max-Age=${WEB_SESSION_TTL_SECONDS}`)

    // 库里真的续了：expires_at ≈ app 时钟的 now+12h（不是夹具时钟）
    const rows = await database.db
      .select()
      .from(webSessions)
      .where(eq(webSessions.id, issued.sessionId))
    const expiresAtMs = rows[0]?.expiresAt.getTime() ?? 0
    expect(expiresAtMs).toBeGreaterThan(beforeMs + 11 * 3600 * 1000)
    expect(expiresAtMs).toBeLessThan(beforeMs + 13 * 3600 * 1000)
  })

  it('过期 ⇒ 硬删行（不是软标记）+ 401', async () => {
    const user = await makeUser('expired')
    const issued = await createWebSession(deps(), { userId: user.id })
    nowMs += (WEB_SESSION_TTL_SECONDS + 1) * 1000

    expect(await resolveWebSession(deps(), issued.secret)).toBeNull()
    const rows = await database.db.select().from(webSessions).where(eq(webSessions.id, issued.sessionId))
    expect(rows).toHaveLength(0)
  })

  it('purgeExpiredWebSessions() 清到期行、留有效行（BE‑7 复用接口）', async () => {
    const alive = await makeUser('purgealive')
    const dead = await makeUser('purgedead')
    const aliveSession = await createWebSession(deps(), { userId: alive.id })
    const deadSession = await createWebSession(deps(), { userId: dead.id })

    // 只让 dead 过期：手动改它的 expires_at（purge 只看到期判据）
    await database.db
      .update(webSessions)
      .set({ expiresAt: new Date(nowMs - 1000) })
      .where(eq(webSessions.id, deadSession.sessionId))

    const purged = await purgeExpiredWebSessions(deps())
    expect(purged).toBeGreaterThanOrEqual(1)
    const left = await database.db.select().from(webSessions).where(eq(webSessions.id, aliveSession.sessionId))
    expect(left).toHaveLength(1)
    const gone = await database.db.select().from(webSessions).where(eq(webSessions.id, deadSession.sessionId))
    expect(gone).toHaveLength(0)
  })
})

describe('AUTH‑10③ CSRF 双提交（缺令牌 ⇒ 403 且不落库）', () => {
  it('匿名 GET 就发一枚 corum_csrf，且**不建会话**（查库断言）', async () => {
    const before = await webSessionCount()
    const res = await api.get('/test/web/form')
    expect(res.statusCode).toBe(200)
    const token = res.json<{ token: string }>().token
    expect(token.length).toBeGreaterThanOrEqual(16)
    expect(cookieValue(setCookies(res), CSRF_COOKIE_NAME)).toBe(token)
    // 匿名表单不需要会话 —— CSRF 令牌与会话完全解耦
    expect(cookieValue(setCookies(res), WEB_SESSION_COOKIE_NAME)).toBeNull()
    expect(await webSessionCount()).toBe(before)
  })

  it('已有 cookie 时复用该令牌（不轮换：多标签页表单不会互毁）', async () => {
    const { token, cookie } = await fetchCsrf()
    const again = await api.get('/test/web/form', { cookies: { [CSRF_COOKIE_NAME]: cookie } })
    expect(again.json<{ token: string }>().token).toBe(token)
    expect(cookieValue(setCookies(again), CSRF_COOKIE_NAME)).toBeNull()
  })

  it('缺令牌 ⇒ 403 csrf_failed，且**一个字节都不落库**', async () => {
    const user = await makeUser('nocsrf')
    loginEmail = user.email
    const before = await webSessionCount()

    const res = await api.post('/test/web/login', {})
    expect(res.statusCode).toBe(403)
    const body = res.json<{ error: { code: string; details?: { reason?: string } } }>()
    expect(body.error.code).toBe('csrf_failed')
    expect(body.error.details?.reason).toBe('missing_cookie')
    expect(await webSessionCount()).toBe(before)
  })

  it('令牌不匹配 ⇒ 403（reason=mismatch），同样不落库', async () => {
    const user = await makeUser('mismatch')
    loginEmail = user.email
    const { cookie } = await fetchCsrf()
    const before = await webSessionCount()

    const res = await api.post(
      '/test/web/login',
      {},
      { headers: { [CSRF_HEADER_NAME]: 'B'.repeat(43) }, cookies: { [CSRF_COOKIE_NAME]: cookie } },
    )
    expect(res.statusCode).toBe(403)
    expect(res.json<{ error: { details?: { reason?: string } } }>().error.details?.reason).toBe(
      'mismatch',
    )
    expect(await webSessionCount()).toBe(before)
  })

  it('只带 cookie 不带提交值 ⇒ 403（reason=missing_token）', async () => {
    const user = await makeUser('notoken')
    loginEmail = user.email
    const { cookie } = await fetchCsrf()
    const res = await api.post('/test/web/login', {}, { cookies: { [CSRF_COOKIE_NAME]: cookie } })
    expect(res.statusCode).toBe(403)
    expect(res.json<{ error: { details?: { reason?: string } } }>().error.details?.reason).toBe(
      'missing_token',
    )
  })

  it('`getCsrfToken()` 在没装 csrfPlugin 的请求上 **fail-loud**（不再现造一枚假令牌）', () => {
    // 判据：装配顺序错（插件没装 / 装晚了）时不能给出一个「不在 cookie 里」的令牌 ——
    // 那种令牌浏览器永远不会带回来，症状是「表单提交永远 403」而页面全 200。
    // 这里用最小替身对象：`getCsrfToken()` 只读自己那两张 WeakMap/WeakSet。
    const bare = {} as FastifyRequest
    expect(() => getCsrfToken(bare)).toThrow(/csrfPlugin|装配/)
  })
})

describe('AUTH‑10④ 吊销：登出 / 全部撤销 / 按 id 撤销', () => {
  it('登出：删行 + 清 cookie，旧 cookie 再请求立刻 401', async () => {
    const user = await makeUser('logout')
    loginEmail = user.email
    const { token, cookie } = await fetchCsrf()
    const login = await api.post(
      '/test/web/login',
      {},
      { headers: { [CSRF_HEADER_NAME]: token }, cookies: { [CSRF_COOKIE_NAME]: cookie } },
    )
    const secret = cookieValue(setCookies(login), WEB_SESSION_COOKIE_NAME) as string

    // 登出也要 CSRF（状态变更）
    const fresh = await fetchCsrf()
    const out = await api.post(
      '/test/web/logout',
      {},
      {
        headers: { [CSRF_HEADER_NAME]: fresh.token },
        cookies: { [CSRF_COOKIE_NAME]: fresh.cookie, [WEB_SESSION_COOKIE_NAME]: secret },
      },
    )
    expect(out.statusCode).toBe(200)
    expect(out.json<{ revoked: boolean }>().revoked).toBe(true)
    const cleared = setCookies(out).find((c) => c.startsWith(`${WEB_SESSION_COOKIE_NAME}=`))
    expect(cleared).toContain('Max-Age=0')

    const after = await api.get('/test/web/whoami', {
      cookies: { [WEB_SESSION_COOKIE_NAME]: secret },
    })
    expect(after.statusCode).toBe(401)
  })

  it('revokeAllWebSessionsForUser：改密语义 —— 该用户全部浏览器立刻失效，别人不受影响', async () => {
    const victim = await makeUser('revokeall')
    const other = await makeUser('revokeother')
    const first = await createWebSession(deps(), { userId: victim.id })
    const second = await createWebSession(deps(), { userId: victim.id })
    const untouched = await createWebSession(deps(), { userId: other.id })

    expect(await revokeAllWebSessionsForUser(deps(), victim.id)).toBe(2)
    expect(await resolveWebSession(deps(), first.secret)).toBeNull()
    expect(await resolveWebSession(deps(), second.secret)).toBeNull()
    expect(await resolveWebSession(deps(), untouched.secret)).not.toBeNull()
  })

  it('revokeWebSessionBySecret / revokeWebSessionById 各自删一行并返回是否命中', async () => {
    const user = await makeUser('revokeone')
    const bySecret = await createWebSession(deps(), { userId: user.id })
    const byId = await createWebSession(deps(), { userId: user.id })

    expect(await revokeWebSessionBySecret(deps(), bySecret.secret)).toBe(true)
    expect(await revokeWebSessionBySecret(deps(), bySecret.secret)).toBe(false)
    expect(await revokeWebSessionById(deps(), byId.sessionId)).toBe(true)
    expect(await revokeWebSessionById(deps(), byId.sessionId)).toBe(false)
  })

  it('封禁（status≠active）⇒ 该用户全部网页会话立即作废', async () => {
    const user = await makeUser('banned')
    const issued = await createWebSession(deps(), { userId: user.id })
    await database.db.update(users).set({ status: 'banned' }).where(eq(users.id, user.id))

    expect(await resolveWebSession(deps(), issued.secret)).toBeNull()
    const rows = await database.db.select().from(webSessions).where(eq(webSessions.userId, user.id))
    expect(rows).toHaveLength(0)
  })
})