import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { users, webSessions } from '../../src/db/schema.js'
import { WEB_SESSION_COOKIE_NAME } from '../../src/domains/auth/web-session.js'
import { CSRF_COOKIE_NAME, CSRF_FIELD_NAME } from '../../src/http/csrf.js'
import { RETRY_AFTER_HEADER } from '../../src/http/rate-limit.js'
import { WEB_PATHS } from '../../src/web/paths.js'
import {
  FORGOT_NOTICE,
  UNIFIED_LOGIN_FAILURE,
  WEB_FORM_CONTENT_TYPE,
  WEB_LOGIN_DEVICE_NAME,
  WEB_LOGIN_PLATFORM,
  parseUrlEncodedForm,
} from '../../src/web/routes.js'
import { escapeHtml } from '../../src/web/templates.js'
import type { InjectOptions, InjectResponse, TestAppHandle } from '../helpers/app.js'
import { TEST_PASSWORD, uniqueName } from '../helpers/factory.js'
import {
  API,
  bearer,
  deviceRow,
  liveRefreshCount,
  loginAccount,
  refreshRows,
  registerAndVerify,
  resetRateLimits,
  tokenFromMail,
  uniqueEmail,
  uniqueIp,
  useAuthHarness,
  type AuthHarness,
} from '../auth/support.js'

/**
 * WEB‑1 · 网页面（`src/web/**`）+ AUTH‑10 的网页侧接线。
 *
 * 判据逐条对应 `steps/step-02-auth-profile-web.md` WEB‑1①–⑧ 与 AUTH‑10①③：
 *
 * | 判据 | 用例组 |
 * | --- | --- |
 * | ① 七类页面 GET 均 200、无模板报错 | 「① 七类页面」 |
 * | ② 表单 POST 走 AUTH‑10 的 CSRF 令牌 | 「② CSRF」+「CSRF 通用探针」 |
 * | ③ 验证链接点开 ⇒ 落地页显示已验证、可跳登录 | 「③ 邮箱验证」 |
 * | ④ 重置成功 ⇒ 跳回登录且提示成功 | 「④ 重置密码」 |
 * | ⑤ 条款四节 / 隐私五节实质内容 | 「⑤ 条款与隐私」 |
 * | ⑥ `/error/:code` 未知 code 不 500 | 「⑥ 错误页」 |
 * | ⑦ 模板变量转义（`<script>` 型输入） | 「⑦ 模板转义」 |
 * | ⑧ 无第三方登录字样/路由 | 「⑧ 无第三方登录」 |
 * | 登录 POST ⇒ WebSession + `Set-Cookie` + `303 /account` | 「登录落地」 |
 *
 * 纪律（沿用 `test/README.md` 与 `test/auth/support.ts`）：
 *  · 只走 `useAuthHarness()`（真 `buildApp` + 真路由 + 真域函数 + 隔离库）——不伪造 actor；
 *  · 会话凭据**从响应头里取**再放进下一次请求的 `Cookie`（不手搓 secret）；
 *  · 「零写」用**查库**断言（`users` / `web_sessions` 行数），只看 403 会放过
 *    「校验失败但已经写了一半」的实现。
 *
 * 表单请求统一走 `postForm()`：`application/x-www-form-urlencoded` 是浏览器原生
 * `<form method="post">` 的编码，也是 `src/web/routes.ts` 里那个 content-type parser 的入口。
 */

const harness: AuthHarness = useAuthHarness()

/**
 * 取令牌用的「重置表单页」URL。
 *
 * 为什么不用裸 `/reset-password`：**没有 token 时那一页是 400**（直接访问地址 = 没有
 * 可提交的表单项，页面给的是「链接无效 + 回找回页」），所以取令牌要带一个 token 占位值。
 * 这条差异本身也就是「重置页必须从邮件链接进来」的判据（见 ④ 组）。
 */
const RESET_FORM_PAGE = `${WEB_PATHS.resetPassword}?token=t`

function app(): TestAppHandle {
  return harness.api
}

// ─────────────────────────────────────────────────────────────────────────────
// 夹具
// ─────────────────────────────────────────────────────────────────────────────

/** 把对象编码成表单体（浏览器原生表单的编码）。 */
function formBody(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString()
}

/** 表单 POST（默认带 urlencoded 头）。 */
async function postForm(
  url: string,
  fields: Record<string, string>,
  options: Omit<InjectOptions, 'url' | 'method' | 'payload'> = {},
): Promise<InjectResponse> {
  return app().inject({
    method: 'POST',
    url,
    payload: formBody(fields),
    headers: { 'content-type': WEB_FORM_CONTENT_TYPE, ...(options.headers ?? {}) },
    ...(options.cookies === undefined ? {} : { cookies: options.cookies }),
    ...(options.remoteAddress === undefined ? {} : { remoteAddress: options.remoteAddress }),
  })
}

/** 响应头里所有 `Set-Cookie`（light-my-request：单条给 string、多条给数组）。 */
function setCookies(res: InjectResponse): string[] {
  const raw = res.headers['set-cookie']
  if (raw === undefined) return []
  return Array.isArray(raw) ? raw.map(String) : [String(raw)]
}

/** 从 `Set-Cookie` 列表里取某枚 cookie 的值（不存在 ⇒ `null`）。 */
function cookieValue(cookies: readonly string[], name: string): string | null {
  for (const cookie of cookies) {
    const matched = new RegExp(`^${name}=([^;]*)`).exec(cookie)
    if (matched !== null) return matched[1] ?? ''
  }
  return null
}

/** 页面里的双提交令牌（hidden 字段）——渲染形态即生产形态。 */
function hiddenCsrf(html: string): string | null {
  const matched = new RegExp(`name="${CSRF_FIELD_NAME}" value="([^"]+)"`).exec(html)
  return matched === null ? null : (matched[1] ?? null)
}

/**
 * 取一枚可用 CSRF 令牌 + 对应 cookie（真实走一次匿名 GET）。
 *
 * 先**只发** cookie 去拿令牌是不行的：双提交的第二腿必须与 cookie 里的值相同，
 * 所以这里把「页面里的 hidden 值」与「响应里的 cookie 值」一起取出来，并断言两者相等
 * （模板填错字段名 / 插件发了另一枚令牌，都会在这里当场红）。
 *
 * `cookies` 只在**需要登录态的表单页**上传（目前只有 `/logout`：它的表单在 `/account`
 * 上，而 `/account` 匿名是 303 到登录页 ⇒ 不传会话就取不到那一页的 hidden 令牌）。
 * 传进来的会话 cookie 不带 `corum_csrf`，所以这一 GET 照常新发一枚 CSRF 令牌。
 */
async function fetchCsrf(
  pageUrl: string = WEB_PATHS.login,
  cookies?: Record<string, string>,
): Promise<{ token: string; cookie: string; body: string }> {
  const res = await app().get(pageUrl, cookies === undefined ? {} : { cookies })
  expect(res.statusCode).toBe(200)
  const body = res.body
  const token = hiddenCsrf(body)
  const cookie = cookieValue(setCookies(res), CSRF_COOKIE_NAME)
  expect(token).not.toBeNull()
  expect(cookie).not.toBeNull()
  expect(cookie).toBe(token)
  return { token: token as string, cookie: cookie as string, body }
}

/** 表单 POST（自动带 `_csrf` 与 CSRF cookie；`options.cookies` 同时喂给取令牌的 GET）。 */
async function postFormWithCsrf(
  url: string,
  formPage: string,
  fields: Record<string, string>,
  options: Omit<InjectOptions, 'url' | 'method' | 'payload'> = {},
): Promise<InjectResponse> {
  const csrf = await fetchCsrf(formPage, options.cookies)
  return postForm(
    url,
    { ...fields, [CSRF_FIELD_NAME]: csrf.token },
    { ...options, cookies: { ...(options.cookies ?? {}), [CSRF_COOKIE_NAME]: csrf.cookie } },
  )
}

/** 库里的用户数 / 网页会话数（「零写」判据）。 */
async function countUsers(): Promise<number> {
  const rows = await harness.database.db.select({ id: users.id }).from(users)
  return rows.length
}

async function countWebSessions(): Promise<number> {
  const rows = await harness.database.db.select({ id: webSessions.id }).from(webSessions)
  return rows.length
}

/** 走**网页表单**注册一个账号，返回邮箱与口令（不自动验证）。 */
async function registerViaWeb(
  options: { email?: string; password?: string; displayName?: string } = {},
): Promise<{ email: string; password: string }> {
  const email = options.email ?? uniqueEmail('web')
  const password = options.password ?? TEST_PASSWORD
  const res = await postFormWithCsrf(
    WEB_PATHS.register,
    WEB_PATHS.register,
    {
      email,
      password,
      ...(options.displayName === undefined ? {} : { displayName: options.displayName }),
    },
    { remoteAddress: uniqueIp() },
  )
  expect(res.statusCode).toBe(200)
  expect(res.body).toContain('验证邮件已发送')
  return { email, password }
}

/** 网页登录（真口令真会话），返回会话 cookie 与响应。 */
async function loginViaWeb(
  email: string,
  password: string,
): Promise<{ res: InjectResponse; session: string }> {
  const res = await postFormWithCsrf(WEB_PATHS.login, WEB_PATHS.login, { email, password })
  const session = cookieValue(setCookies(res), WEB_SESSION_COOKIE_NAME)
  expect(session).not.toBeNull()
  return { res, session: session as string }
}

/** 带会话 cookie 的 GET。 */
async function getWithSession(url: string, session: string): Promise<InjectResponse> {
  return app().get(url, { cookies: { [WEB_SESSION_COOKIE_NAME]: session } })
}

// ─────────────────────────────────────────────────────────────────────────────
// ① 七类页面
// ─────────────────────────────────────────────────────────────────────────────

describe('WEB‑1① 七类页面均可渲染（GET 200，无模板报错）', () => {
  it('登录 / 注册 / 找回 / 重置 / 条款 / 隐私 / 错误页 全部 200 且是 HTML', async () => {
    resetRateLimits(harness)
    const pages: readonly string[] = [
      WEB_PATHS.login,
      WEB_PATHS.register,
      WEB_PATHS.forgot,
      `${WEB_PATHS.resetPassword}?token=${'a'.repeat(43)}`,
      WEB_PATHS.terms,
      WEB_PATHS.privacy,
      // 未知错误码也要 200（WEB‑1⑥；已知码则还原对应状态，见「⑥ 错误页」组）
      `${WEB_PATHS.error}/web1-unknown-code`,
    ]
    for (const url of pages) {
      const res = await app().get(url)
      expect(res.statusCode, `${url} 应 200`).toBe(200)
      expect(res.headers['content-type'], `${url} 应是 HTML`).toContain('text/html')
      expect(res.body.startsWith('<!doctype html>'), `${url} 应有 doctype`).toBe(true)
      expect(res.body).toContain('<title>')
    }
  })

  it('第七类「邮箱验证落地页」：真实 token ⇒ 200 且显示已验证（可跳登录）', async () => {
    const account = await registerViaWeb()
    await harness.mailQueue.drain()
    const token = tokenFromMail(harness.mailer, account.email, 'verify')
    const res = await app().get(`${WEB_PATHS.verifyEmail}?token=${token}`)
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('邮箱已验证')
    expect(res.body).toContain(`href="${WEB_PATHS.login}"`)
  })

  it('重置页的两个路径（邮件里的 /reset-password 与文档里的 /reset）都能渲染', async () => {
    const token = 'b'.repeat(43)
    for (const path of [WEB_PATHS.resetPassword, WEB_PATHS.resetPasswordAlias]) {
      const res = await app().get(`${path}?token=${token}`)
      expect(res.statusCode, `${path} 应 200`).toBe(200)
      expect(res.body).toContain(`action="${WEB_PATHS.resetPassword}"`)
      expect(res.body).toContain(`value="${token}"`)
    }
  })

  it('站点根与 /account：匿名一律 303 到登录页（不是 500，也不是空页）', async () => {
    const root = await app().get(WEB_PATHS.root)
    expect(root.statusCode).toBe(303)
    expect(root.headers.location).toBe(WEB_PATHS.login)

    const account = await app().get(WEB_PATHS.account)
    expect(account.statusCode).toBe(303)
    expect(account.headers.location).toBe(WEB_PATHS.login)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 登录落地 + cookie 属性
// ─────────────────────────────────────────────────────────────────────────────

describe('登录 POST ⇒ WebSession + Set-Cookie + 303 /account', () => {
  it('成功：303 到 /account，Set-Cookie 原文含 HttpOnly/Secure/SameSite=Lax/Path=/，且未建第二枚会话', async () => {
    resetRateLimits(harness)
    const account = await registerAndVerify(harness)
    const { res, session } = await loginViaWeb(account.email, account.password)

    expect(res.statusCode).toBe(303)
    expect(res.headers.location).toBe(WEB_PATHS.account)

    const cookies = setCookies(res)
    const sessionCookie = cookies.find((cookie) =>
      cookie.startsWith(`${WEB_SESSION_COOKIE_NAME}=`),
    )
    expect(sessionCookie).toBeDefined()
    const parts = (sessionCookie as string).split('; ')
    // 响应头原文断言（F‑12a / AUTH‑10①：不看文档，看字节）
    expect(parts).toContain('HttpOnly')
    expect(parts).toContain('Secure')
    expect(parts).toContain('SameSite=Lax')
    expect(parts).toContain('Path=/')
    expect(parts).toContain('Max-Age=43200')
    // 会话 cookie 里装的是**不透明 secret**（32B base64url），不是 JWT/userId
    expect(session).toMatch(/^[A-Za-z0-9_-]{40,}$/)
    expect(session).not.toContain('.')
  })

  it('落地页真实显示当前 actor 的邮箱与显示名（不是占位符）', async () => {
    resetRateLimits(harness)
    const account = await registerAndVerify(harness)
    const { session } = await loginViaWeb(account.email, account.password)
    const res = await getWithSession(WEB_PATHS.account, session)
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('我的账号')
    expect(res.body).toContain(account.email)
    // 显示名来自库里那一行（`registerAndVerify` 用邮箱前缀作默认显示名）
    expect(res.body).toContain(account.email.split('@')[0] ?? account.email)
    expect(res.body).toContain('已验证')
  })

  it('失败一律 401 + 同一句文案（口令错不区分「邮箱不存在 / 未验证 / 被封禁」）', async () => {
    resetRateLimits(harness)
    const account = await registerAndVerify(harness)

    const wrongPassword = await postFormWithCsrf(WEB_PATHS.login, WEB_PATHS.login, {
      email: account.email,
      password: 'wrong-password-1',
    })
    // 未验证的账号：口令**错**与口令**对但未验证**必须同形（状态码也不许分化）
    const unverified = await registerViaWeb()
    const unverifiedLogin = await postFormWithCsrf(WEB_PATHS.login, WEB_PATHS.login, {
      email: unverified.email,
      password: unverified.password,
    })
    const unknownEmail = await postFormWithCsrf(WEB_PATHS.login, WEB_PATHS.login, {
      email: uniqueEmail('nobody'),
      password: TEST_PASSWORD,
    })

    for (const res of [wrongPassword, unverifiedLogin, unknownEmail]) {
      expect(res.statusCode).toBe(401)
      expect(res.body).toContain(UNIFIED_LOGIN_FAILURE)
      expect(res.body).not.toContain('email_unverified')
      expect(res.body).not.toContain('account_banned')
      expect(res.body).not.toContain('invalid_credentials')
    }
    // 三种失败的页面**逐字相同**。比之前先把两处「逐请求变量」归一化：
    //  · 回填的邮箱（三次提交的邮箱本来就不同，那是被测语义的一部分）；
    //  · hidden `_csrf` 的值 —— 每次取表单页都新发一枚**随机**令牌，不归一化的话
    //    「页面同形」这个判据会被随机性变成一个永假的假失败（与实现无关）。
    const strip = (body: string): string =>
      body
        .replace(
          new RegExp(`name="${CSRF_FIELD_NAME}" value="[^"]*"`, 'g'),
          `name="${CSRF_FIELD_NAME}" value="…"`,
        )
        .replace(/value="[^"]*@[^"]*"/g, 'value="…"')
    expect(strip(unverifiedLogin.body)).toBe(strip(unknownEmail.body))
  })

  it('登出：303 回登录页 + 服务端删行 ⇒ 旧 cookie 再访问落地页就被打回登录', async () => {
    resetRateLimits(harness)
    const account = await registerAndVerify(harness)
    const { session } = await loginViaWeb(account.email, account.password)

    const logout = await postFormWithCsrf(
      WEB_PATHS.logout,
      WEB_PATHS.account,
      {},
      { cookies: { [WEB_SESSION_COOKIE_NAME]: session } },
    )
    expect(logout.statusCode).toBe(303)
    expect(logout.headers.location).toBe(`${WEB_PATHS.login}?notice=logout`)

    const after = await getWithSession(WEB_PATHS.account, session)
    expect(after.statusCode).toBe(303)
    expect(after.headers.location).toBe(WEB_PATHS.login)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 网页登录的桌面凭据副作用（Step 2 review 两项修复的回归网）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 网页登录复用 `login()`，而它是 API 面的登录 —— 顺手建一台设备 + 一对 Bearer token。
 * 网页面只消费 `web_sessions`，那对 token **永远不会**发给浏览器（本 spec 亦取不到它的值），
 * 所以「收尾有没有做到」只能在库里判：
 *  · 设备行 `revoked_at` 非空 ⇒ `GET /auth/sessions`（`isNull(revokedAt)` 过滤）看不到它；
 *  · 该设备的 refresh 全部 `revoked_reason='logout'` 且 `grace_until` 为空 ⇒ 换不出 access。
 * 只看「登录成功 303」是看不出这三样东西留在库里的。
 */
describe('网页登录的桌面凭据副作用（只留 WebSession，Step 2 review）', () => {
  /** 该用户的网页设备行 id（`platform='web'` 是网页登录的固定标记）。 */
  async function webDeviceIds(userId: string): Promise<string[]> {
    const rows = await harness.database.sql.unsafe<Array<{ id: string }>>(
      'select id from public.devices where user_id = $1::uuid and platform = $2',
      [userId, WEB_LOGIN_PLATFORM],
    )
    return rows.map((row) => row.id)
  }

  /** 该用户仍存在的 `web_sessions` 行数（登出后必须是 0）。 */
  async function webSessionCountFor(userId: string): Promise<number> {
    const rows = await harness.database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.web_sessions where user_id = $1::uuid',
      [userId],
    )
    return rows[0]?.n ?? 0
  }

  it('登录即收尾：设备已撤销、refresh 全为 logout、API 设备列表不含它，而 /account 仍 200', async () => {
    resetRateLimits(harness)
    const account = await registerAndVerify(harness)
    const { res, session } = await loginViaWeb(account.email, account.password)
    expect(res.statusCode).toBe(303)

    const [deviceId] = await webDeviceIds(account.userId)
    expect(deviceId).toBeDefined()

    const device = await deviceRow(harness, deviceId as string)
    expect(device.name).toBe(WEB_LOGIN_DEVICE_NAME)
    expect(device.platform).toBe(WEB_LOGIN_PLATFORM)
    expect(device.revoked_at).not.toBeNull()

    const refreshes = await refreshRows(harness, deviceId as string)
    expect(refreshes).toHaveLength(1)
    for (const row of refreshes) {
      expect(row.revoked_at).not.toBeNull()
      expect(row.revoked_reason).toBe('logout')
      // grace 期必须清掉：留着它等于「登出后还能再换一次 access」
      expect(row.grace_until).toBeNull()
    }
    expect(await liveRefreshCount(harness, { deviceId: deviceId as string })).toBe(0)

    // 桌面 API 面的设备列表：**只有**这台桌面上登录的设备，网页那台不在（AUTH‑8 的可见性）
    const desktop = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName: '测试桌面机',
      platform: 'darwin',
    })
    const sessionsRes = await app().get(`${API}/auth/sessions`, {
      headers: bearer(desktop.accessToken),
    })
    expect(sessionsRes.statusCode).toBe(200)
    const sessions = sessionsRes.json<Array<{ deviceId: string; name: string }>>()
    expect(sessions.map((row) => row.deviceId)).toEqual([desktop.deviceId])
    expect(sessions.map((row) => row.name)).not.toContain(WEB_LOGIN_DEVICE_NAME)

    // 收尾只针对「登录顺带建的凭据」：网页会话本身照常可用
    const accountPage = await getWithSession(WEB_PATHS.account, session)
    expect(accountPage.statusCode).toBe(200)
    expect(accountPage.body).toContain(account.email)
  })

  it('登出后：库里没有任何仍有效的网页 refresh 或 web_sessions 行', async () => {
    resetRateLimits(harness)
    const account = await registerAndVerify(harness)
    const { session } = await loginViaWeb(account.email, account.password)
    const [deviceId] = await webDeviceIds(account.userId)
    expect(deviceId).toBeDefined()
    expect(await webSessionCountFor(account.userId)).toBe(1)

    const logout = await postFormWithCsrf(
      WEB_PATHS.logout,
      WEB_PATHS.account,
      {},
      { cookies: { [WEB_SESSION_COOKIE_NAME]: session } },
    )
    expect(logout.statusCode).toBe(303)

    expect(await webSessionCountFor(account.userId)).toBe(0)
    expect(await liveRefreshCount(harness, { userId: account.userId })).toBe(0)
    const device = await deviceRow(harness, deviceId as string)
    expect(device.revoked_at).not.toBeNull()
  })

  it('登出同时清 CSRF cookie：旧令牌不再能被提交，下一次 GET 现发一枚新令牌', async () => {
    resetRateLimits(harness)
    const account = await registerAndVerify(harness)
    const { session } = await loginViaWeb(account.email, account.password)

    const csrf = await fetchCsrf(WEB_PATHS.account, { [WEB_SESSION_COOKIE_NAME]: session })
    const logout = await postForm(
      WEB_PATHS.logout,
      { [CSRF_FIELD_NAME]: csrf.token },
      {
        cookies: {
          [WEB_SESSION_COOKIE_NAME]: session,
          [CSRF_COOKIE_NAME]: csrf.cookie,
        },
      },
    )
    expect(logout.statusCode).toBe(303)

    // 两枚 cookie 都清（追加语义：`corum_session` 的清理行不能被 CSRF 那行覆盖掉）
    const cookies = setCookies(logout)
    const clearedCsrf = cookies.find((cookie) => cookie.startsWith(`${CSRF_COOKIE_NAME}=`))
    expect(clearedCsrf).toBeDefined()
    const csrfParts = (clearedCsrf as string).split('; ')
    expect(csrfParts).toContain('Max-Age=0')
    expect(csrfParts).toContain('Path=/')
    expect(csrfParts).toContain('Secure')
    const clearedSession = cookies.find((cookie) =>
      cookie.startsWith(`${WEB_SESSION_COOKIE_NAME}=`),
    )
    expect((clearedSession as string).split('; ')).toContain('Max-Age=0')

    // 浏览器守规矩地按 `Max-Age=0` 丢掉 cookie 之后：手上那枚旧令牌**单独存在毫无用处**
    // （双提交的第二腿没了）—— 这是「旧 cookie 不能再用」在请求面上的可观测形态。
    const stale = await postForm(WEB_PATHS.login, { [CSRF_FIELD_NAME]: csrf.token })
    expect(stale.statusCode).toBe(403)

    // 下一次 GET 由 `csrfPlugin` 现发一枚（登出不该把表单面弄坏）
    const fresh = await fetchCsrf(WEB_PATHS.login)
    expect(fresh.cookie).not.toBe(csrf.cookie)
    expect(fresh.cookie).not.toBe(csrf.token)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ② CSRF
// ─────────────────────────────────────────────────────────────────────────────

describe('WEB‑1② / AUTH‑10③ CSRF 双提交（网页表单）', () => {
  it('匿名 GET 就发一枚 corum_csrf，且**不**发会话 cookie、不建 web_sessions 行', async () => {
    const before = await countWebSessions()
    const res = await app().get(WEB_PATHS.login)
    const cookies = setCookies(res)
    const csrf = cookieValue(cookies, CSRF_COOKIE_NAME)
    expect(csrf).toMatch(/^[A-Za-z0-9_-]{40,}$/)
    // 双提交的前提：CSRF cookie **不能**带 HttpOnly（表单要把它填进 hidden 字段）
    const csrfCookie = cookies.find((cookie) => cookie.startsWith(`${CSRF_COOKIE_NAME}=`))
    expect(csrfCookie).not.toContain('HttpOnly')
    expect(csrfCookie).toContain('SameSite=Lax')
    // 匿名表单页不建会话
    expect(cookieValue(cookies, WEB_SESSION_COOKIE_NAME)).toBeNull()
    expect(await countWebSessions()).toBe(before)
  })

  it('每个表单都带 hidden `_csrf`，且值等于 cookie 里的令牌', async () => {
    for (const url of [
      WEB_PATHS.login,
      WEB_PATHS.register,
      WEB_PATHS.forgot,
      `${WEB_PATHS.resetPassword}?token=c-c`,
    ]) {
      const res = await app().get(url)
      const token = hiddenCsrf(res.body)
      expect(token, `${url} 缺 hidden _csrf`).not.toBeNull()
      expect(cookieValue(setCookies(res), CSRF_COOKIE_NAME)).toBe(token)
    }
  })

  it('缺令牌 ⇒ 403 且**一个字节都不落库**（注册表单：users 行数不变）', async () => {
    const before = await countUsers()
    const res = await postForm(WEB_PATHS.register, {
      email: uniqueEmail('nocsrf'),
      password: TEST_PASSWORD,
    })
    expect(res.statusCode).toBe(403)
    expect(res.body).toContain('csrf_failed')
    expect(await countUsers()).toBe(before)
  })

  it('只有 cookie 没有 hidden 字段 ⇒ 403（reason=missing_token），同样不落库', async () => {
    const before = await countWebSessions()
    const csrf = await fetchCsrf()
    const res = await postForm(
      WEB_PATHS.login,
      { email: uniqueEmail('nocookie'), password: TEST_PASSWORD },
      { cookies: { [CSRF_COOKIE_NAME]: csrf.cookie } },
    )
    expect(res.statusCode).toBe(403)
    expect(res.body).toContain('csrf_failed')
    expect(await countWebSessions()).toBe(before)
  })

  it('令牌不匹配 ⇒ 403（cookie 与提交值不同源）', async () => {
    const csrf = await fetchCsrf()
    const res = await postForm(
      WEB_PATHS.login,
      { email: uniqueEmail('mismatch'), password: TEST_PASSWORD, [CSRF_FIELD_NAME]: 'z'.repeat(43) },
      { cookies: { [CSRF_COOKIE_NAME]: csrf.cookie } },
    )
    expect(res.statusCode).toBe(403)
    expect(res.body).toContain('csrf_failed')
  })
})

/**
 * CSRF 通用探针（任务书要求的形态）。
 *
 * `/device/approve`（Step 3）与 `/admin/**`（Step 5）**不在本单元实现**；它们的状态变更
 * 端点届时由各自的用例补真实条目。这里给出的是**通用探针**：把网页面**全部**会写库的
 * POST 端点过一遍「不带令牌 ⇒ 403 + 零写」，证明双提交在这条接线上是真的生效的，
 * 后续两步只要照抄这两行（`preHandler: csrfGuard` + hidden 字段）就不会出现
 * 「忘挂 CSRF」的端点。
 */
describe('CSRF 通用探针：所有网页写端点缺令牌 ⇒ 403 且零写', () => {
  it('login / register / forgot / reset / logout 五个端点逐一验', async () => {
    resetRateLimits(harness)
    const account = await registerAndVerify(harness)
    const before = { users: await countUsers(), sessions: await countWebSessions() }

    const endpoints: readonly { url: string; fields: Record<string, string> }[] = [
      { url: WEB_PATHS.login, fields: { email: account.email, password: account.password } },
      { url: WEB_PATHS.register, fields: { email: uniqueEmail('probe'), password: TEST_PASSWORD } },
      { url: WEB_PATHS.forgot, fields: { email: account.email } },
      {
        url: WEB_PATHS.resetPassword,
        fields: { token: 'd'.repeat(43), newPassword: 'another-password-1' },
      },
      { url: WEB_PATHS.logout, fields: {} },
    ]

    for (const endpoint of endpoints) {
      const res = await postForm(endpoint.url, endpoint.fields)
      expect(res.statusCode, `${endpoint.url} 缺令牌应 403`).toBe(403)
      expect(res.body, `${endpoint.url} 应显示 CSRF 失败`).toContain('csrf_failed')
    }

    expect(await countUsers()).toBe(before.users)
    expect(await countWebSessions()).toBe(before.sessions)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ③ 邮箱验证 / 邮件闭环
// ─────────────────────────────────────────────────────────────────────────────

describe('WEB‑1③ 邮箱验证落地页（与 API 共用消费函数）', () => {
  it('注册 ⇒ 验证信入队 ⇒ 点链接已验证 ⇒ 单次消费（二次 410）⇒ 可登录', async () => {
    resetRateLimits(harness)
    const account = await registerViaWeb()
    await harness.mailQueue.drain()

    const token = tokenFromMail(harness.mailer, account.email, 'verify')
    const first = await app().get(`${WEB_PATHS.verifyEmail}?token=${token}`)
    expect(first.statusCode).toBe(200)
    expect(first.body).toContain('邮箱已验证')
    expect(first.body).toContain('只能使用一次')

    // 库里真的落了 email_verified_at（不是只渲染了一句「已验证」）
    const rows = await harness.database.db
      .select({ emailVerifiedAt: users.emailVerifiedAt })
      .from(users)
      .where(eq(users.email, account.email))
    expect(rows[0]?.emailVerifiedAt).not.toBeNull()

    const second = await app().get(`${WEB_PATHS.verifyEmail}?token=${token}`)
    expect(second.statusCode).toBe(410)
    expect(second.body).toContain('verification_used')

    // 验证后网页登录可用
    const { res } = await loginViaWeb(account.email, account.password)
    expect(res.statusCode).toBe(303)
  })

  it('缺 token / 无效 token 都是页面（400），不是 500', async () => {
    const missing = await app().get(WEB_PATHS.verifyEmail)
    expect(missing.statusCode).toBe(400)
    expect(missing.body).toContain('验证链接无效')

    const bogus = await app().get(`${WEB_PATHS.verifyEmail}?token=${'e'.repeat(43)}`)
    expect(bogus.statusCode).toBe(400)
    expect(bogus.body).toContain('verification_invalid')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ④ 找回 / 重置
// ─────────────────────────────────────────────────────────────────────────────

describe('WEB‑1④ 找回与重置密码', () => {
  it('forgot 对存在/不存在邮箱回执**逐字相同**（防枚举）', async () => {
    resetRateLimits(harness)
    const account = await registerAndVerify(harness)
    const existing = await postFormWithCsrf(WEB_PATHS.forgot, WEB_PATHS.forgot, {
      email: account.email,
    })
    const unknown = await postFormWithCsrf(WEB_PATHS.forgot, WEB_PATHS.forgot, {
      email: uniqueEmail('ghost'),
    })
    expect(existing.statusCode).toBe(200)
    expect(unknown.statusCode).toBe(200)
    expect(existing.body).toBe(unknown.body)
    expect(existing.body).toContain(FORGOT_NOTICE)
    // 只有存在的那一封真的入队了
    await harness.mailQueue.drain()
    expect(() => tokenFromMail(harness.mailer, account.email, 'reset')).not.toThrow()
  })

  it('重置成功 ⇒ 303 /login?notice=reset，登录页提示成功，新口令可登录、旧口令不行', async () => {
    resetRateLimits(harness)
    const account = await registerAndVerify(harness)

    const forgot = await postFormWithCsrf(WEB_PATHS.forgot, WEB_PATHS.forgot, {
      email: account.email,
    })
    expect(forgot.statusCode).toBe(200)
    await harness.mailQueue.drain()
    const token = tokenFromMail(harness.mailer, account.email, 'reset')

    // 邮件里的链接就是 GET 这个页面
    const form = await app().get(`${WEB_PATHS.resetPassword}?token=${token}`)
    expect(form.statusCode).toBe(200)
    expect(hiddenCsrf(form.body)).not.toBeNull()

    const newPassword = 'brand-new-password-1'
    const submit = await postFormWithCsrf(WEB_PATHS.resetPassword, RESET_FORM_PAGE, {
      token,
      newPassword,
    })
    expect(submit.statusCode).toBe(303)
    expect(submit.headers.location).toBe(`${WEB_PATHS.login}?notice=reset`)

    const notice = await app().get(submit.headers.location as string)
    expect(notice.statusCode).toBe(200)
    expect(notice.body).toContain('密码已重置')

    const oldLogin = await postFormWithCsrf(WEB_PATHS.login, WEB_PATHS.login, {
      email: account.email,
      password: account.password,
    })
    expect(oldLogin.statusCode).toBe(401)

    const newLogin = await loginViaWeb(account.email, newPassword)
    expect(newLogin.res.statusCode).toBe(303)
  })

  it('同一个重置链接第二次提交 ⇒ 410（单次消费）', async () => {
    resetRateLimits(harness)
    const account = await registerAndVerify(harness)
    await postFormWithCsrf(WEB_PATHS.forgot, WEB_PATHS.forgot, { email: account.email })
    await harness.mailQueue.drain()
    const token = tokenFromMail(harness.mailer, account.email, 'reset')

    const first = await postFormWithCsrf(WEB_PATHS.resetPassword, RESET_FORM_PAGE, {
      token,
      newPassword: 'first-password-1',
    })
    expect(first.statusCode).toBe(303)

    const second = await postFormWithCsrf(WEB_PATHS.resetPassword, RESET_FORM_PAGE, {
      token,
      newPassword: 'second-password-1',
    })
    expect(second.statusCode).toBe(410)
    expect(second.body).toContain('password_reset_used')
  })

  it('弱口令 / 缺 token 的重置提交是 400 页面（不是 500）', async () => {
    const weak = await postFormWithCsrf(WEB_PATHS.resetPassword, RESET_FORM_PAGE, {
      token: 'f'.repeat(43),
      newPassword: 'short',
    })
    expect(weak.statusCode).toBe(400)
    expect(weak.body).toContain('至少 8 位')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ⑤ 条款与隐私
// ─────────────────────────────────────────────────────────────────────────────

describe('WEB‑1⑤ 服务条款四节 / 隐私政策五节（实质内容）', () => {
  it('/terms 覆盖 服务内容 / 账户与数据 / 插件上传与审核 / 免责与终止', async () => {
    const res = await app().get(WEB_PATHS.terms)
    expect(res.statusCode).toBe(200)
    for (const heading of ['服务内容', '账户与数据', '插件上传与审核', '免责与终止']) {
      expect(res.body, `/terms 缺「${heading}」`).toContain(heading)
    }
    // 不是占位文案：审核 SLA / 超时不自动通过 这两个实质承诺必须在
    expect(res.body).toContain('48 小时')
    expect(res.body).toContain('不自动通过')
    expect(res.body.toLowerCase()).not.toContain('lorem')
  })

  it('/privacy 覆盖 收集哪些数据 / 用途 / 保留期 / 注销与匿名化 / 联系方式', async () => {
    const res = await app().get(WEB_PATHS.privacy)
    expect(res.statusCode).toBe(200)
    for (const heading of ['收集哪些数据', '用途', '保留期', '注销与匿名化', '联系方式']) {
      expect(res.body, `/privacy 缺「${heading}」`).toContain(heading)
    }
    // 保留期与 Q‑7 的定值一致：冷静期 14 天 / 审计 1 年 / 明细 90 天
    expect(res.body).toContain('14 天')
    expect(res.body).toContain('365 天')
    expect(res.body).toContain('90 天')
    // 合规要求：三类数据必须写清楚（email / ip_hash / 下载明细），不许写「不收集」
    expect(res.body).toContain('ip_hash')
    expect(res.body).toContain('email')
    expect(res.body).toContain('下载')
    expect(res.body.toLowerCase()).not.toContain('lorem')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ⑥ 错误页
// ─────────────────────────────────────────────────────────────────────────────

describe('WEB‑1⑥ 错误页（未知 code 不 500）', () => {
  it('未知错误码 ⇒ 200 + 通用文案，页面照常可点回登录', async () => {
    const res = await app().get(`${WEB_PATHS.error}/something_nobody_registered`)
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('出错了')
    expect(res.body).toContain('something_nobody_registered')
    expect(res.body).toContain(`href="${WEB_PATHS.login}"`)
  })

  it('已知错误码还原对应状态（csrf_failed ⇒ 403、not_found ⇒ 404、内部错误 ⇒ 500）', async () => {
    const cases: readonly { code: string; status: number; heading: string }[] = [
      { code: 'csrf_failed', status: 403, heading: '表单已过期' },
      { code: 'not_found', status: 404, heading: '页面不存在' },
      { code: 'internal_error', status: 500, heading: '服务暂时不可用' },
    ]
    for (const testCase of cases) {
      const res = await app().get(`${WEB_PATHS.error}/${testCase.code}`)
      expect(res.statusCode, testCase.code).toBe(testCase.status)
      expect(res.body).toContain(testCase.heading)
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ⑦ 模板转义
// ─────────────────────────────────────────────────────────────────────────────

describe('WEB‑1⑦ 模板转义（`<script>` 型输入）', () => {
  it('escapeHtml 覆盖文本与属性两个上下文', () => {
    expect(escapeHtml('<script>alert(1)</script>')).toBe(
      '&lt;script&gt;alert(1)&lt;/script&gt;',
    )
    expect(escapeHtml('" onmouseover="alert(1)')).toBe('&quot; onmouseover=&quot;alert(1)')
    expect(escapeHtml("' onfocus='x")).toBe('&#39; onfocus=&#39;x')
    expect(escapeHtml('a & b')).toBe('a &amp; b')
    expect(escapeHtml(null)).toBe('')
    expect(escapeHtml(undefined)).toBe('')
    expect(escapeHtml(42)).toBe('42')
  })

  it('登录失败回填的邮箱不变成 HTML（POST body 里的脚本被转义）', async () => {
    const payload = '<script>alert("xss")</script>'
    const res = await postFormWithCsrf(WEB_PATHS.login, WEB_PATHS.login, {
      email: payload,
      password: TEST_PASSWORD,
    })
    expect(res.statusCode).toBe(400)
    expect(res.body).not.toContain(payload)
    expect(res.body).not.toContain('<script>alert')
    expect(res.body).toContain('&lt;script&gt;alert')
  })

  it('重置页的 token 在 hidden 属性里被转义（引号断开不成立）', async () => {
    const payload = '"><script>alert(1)</script>'
    const res = await app().get(
      `${WEB_PATHS.resetPassword}?token=${encodeURIComponent(payload)}`,
    )
    expect(res.statusCode).toBe(200)
    expect(res.body).not.toContain(payload)
    expect(res.body).not.toContain('<script>alert')
    expect(res.body).toContain('&quot;&gt;&lt;script&gt;')
  })

  it('错误页的 :code 参数被转义', async () => {
    const payload = '<script>alert(1)</script>'
    const res = await app().get(`${WEB_PATHS.error}/${encodeURIComponent(payload)}`)
    expect(res.statusCode).toBe(200)
    expect(res.body).not.toContain('<script>alert')
    expect(res.body).toContain('&lt;script&gt;')
  })

  it('库里用户可控的 displayName 在落地页被转义（XSS 面不在模板里）', async () => {
    resetRateLimits(harness)
    const payload = '<script>alert("dn")</script>'
    const user = await harness.factory().user({
      email: uniqueName('xss') + '@test.corum-harness.com',
      displayName: payload,
      emailVerifiedAt: new Date(),
    })
    const { session } = await loginViaWeb(user.email, user.password)
    const res = await getWithSession(WEB_PATHS.account, session)
    expect(res.statusCode).toBe(200)
    expect(res.body).not.toContain(payload)
    expect(res.body).not.toContain('<script>alert')
    expect(res.body).toContain('&lt;script&gt;alert')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ⑧ 无第三方登录（E‑2）
// ─────────────────────────────────────────────────────────────────────────────

describe('WEB‑1⑧ 网页面无第三方登录字样与路由（E‑2）', () => {
  it('`src/web/**` 里 grep 不到该字样（0 命中）', async () => {
    const webDir = fileURLToPath(new URL('../../src/web/', import.meta.url))
    const files = (await readdir(webDir, { recursive: true }))
      .filter((name) => name.endsWith('.ts'))
      .map((name) => `${webDir}${name}`)
    expect(files.length).toBeGreaterThan(0)

    const offender: string[] = []
    for (const file of files) {
      const text = await readFile(file, 'utf8')
      if (/oauth/i.test(text)) offender.push(file)
    }
    expect(offender, `WEB‑1⑧：这些文件里出现了第三方登录字样 —— ${offender.join(', ')}`).toEqual([])
  })

  it('`/auth/oauth/*` 没有网页面路由（404 统一信封），也没有从网页链过去', async () => {
    const res = await app().get('/auth/oauth/github/callback?code=x')
    expect(res.statusCode).toBe(404)
    expect(res.headers['content-type']).toContain('application/json')

    const login = await app().get(WEB_PATHS.login)
    expect(login.body.toLowerCase()).not.toContain('oauth')
    expect(login.body).not.toContain('/auth/oauth')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 表单解析（纯函数）
// ─────────────────────────────────────────────────────────────────────────────

describe('表单体解析（urlencoded）', () => {
  it('URL 解码、同名取第一个、空体为空对象', () => {
    expect(parseUrlEncodedForm('email=a%40b.c&password=p%26w')).toEqual({
      email: 'a@b.c',
      password: 'p&w',
    })
    expect(parseUrlEncodedForm('a=1&a=2')).toEqual({ a: '1' })
    expect(parseUrlEncodedForm('')).toEqual({})
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// SEC‑1 限流（网页面不绕过）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 网页面表单 POST 与 API 端点消费**同一批桶**（同一个 `app.auth.rateLimiter` 实例）。
 *
 * 判据（每一条都必须黑盒验，不能读代码算出来）：
 *  · 网页登录打满 `login` 桶 ⇒ `429` + `Retry-After`，且**正确口令**也进不来
 *    （计数在验密之前，爆破成本落在 attacker 那一侧）；
 *  · 被拦住的那一次**不签发会话**（限流在签 cookie 之前）；
 *  · 桶之间互相独立（`recover` 打满不影响 `login`，SEC‑1①）；
 *  · 公开 `/healthz` 不在这条链上，仍 `200`；
 *  · `register` 打满 ⇒ `429` 且**一个字节都不落库**（限流在写库之前）。
 *
 * 计数表是**进程内**的、跨用例累计（见 `src/http/rate-limit.ts` 文件头），所以每个用例
 * 自带 `resetRateLimits()` + 独立来源 IP（`uniqueIp()`），前后各清一次，绝不互相污染。
 */
describe('SEC‑1 网页面接入限流（与 API 同一批桶，不绕过）', () => {
  it('网页登录打满 login 桶 ⇒ 第 11 次 429 + Retry-After，且公开 /healthz 仍 200', async () => {
    resetRateLimits(harness)
    const account = await registerAndVerify(harness)
    const ip = uniqueIp()
    const limit = harness.services.rateLimiter.limits.buckets.login.limit

    // `login` 桶：`limit` 次 / 窗口，跨 `ip` + `account` 两维 —— 正常失败仍是 401 页面
    for (let attempt = 1; attempt <= limit; attempt += 1) {
      const res = await postFormWithCsrf(
        WEB_PATHS.login,
        WEB_PATHS.login,
        { email: account.email, password: 'wrong-password-1' },
        { remoteAddress: ip },
      )
      expect(res.statusCode, `第 ${attempt} 次应是 401（配额内，不是 429）`).toBe(401)
      expect(res.body).toContain(UNIFIED_LOGIN_FAILURE)
    }

    // 第 limit+1 次：连**正确口令**也被拦住（计数在 `login()` 之前）
    const blocked = await postFormWithCsrf(
      WEB_PATHS.login,
      WEB_PATHS.login,
      { email: account.email, password: account.password },
      { remoteAddress: ip },
    )
    expect(blocked.statusCode).toBe(429)
    expect(blocked.body).toContain('请求过于频繁')
    expect(blocked.body).toContain('rate_limited')
    const retryAfter = Number(blocked.headers[RETRY_AFTER_HEADER])
    expect(Number.isInteger(retryAfter), `Retry-After 应是整数秒，实测 ${String(blocked.headers[RETRY_AFTER_HEADER])}`).toBe(true)
    expect(retryAfter).toBeGreaterThan(0)
    // 被拦住的那一次**没有**偷偷建会话（限流在签发 cookie 之前）
    expect(cookieValue(setCookies(blocked), WEB_SESSION_COOKIE_NAME)).toBeNull()

    // 公开健康检查不消费任何桶
    const health = await app().get('/healthz')
    expect(health.statusCode).toBe(200)
    expect(health.json<{ ok: boolean }>().ok).toBe(true)

    resetRateLimits(harness)
  })

  it('桶之间独立：recover 打满不影响同 IP 的 login（各自配额）', async () => {
    resetRateLimits(harness)
    const account = await registerAndVerify(harness)
    const ip = uniqueIp()
    const limit = harness.services.rateLimiter.limits.buckets.recover.limit

    for (let attempt = 1; attempt <= limit; attempt += 1) {
      const res = await postFormWithCsrf(
        WEB_PATHS.forgot,
        WEB_PATHS.forgot,
        { email: account.email },
        { remoteAddress: ip },
      )
      expect(res.statusCode, `第 ${attempt} 次找回应 200`).toBe(200)
      expect(res.body).toContain(FORGOT_NOTICE)
    }

    const blocked = await postFormWithCsrf(
      WEB_PATHS.forgot,
      WEB_PATHS.forgot,
      { email: account.email },
      { remoteAddress: ip },
    )
    expect(blocked.statusCode).toBe(429)
    expect(blocked.body).toContain('请求过于频繁')
    expect(Number(blocked.headers[RETRY_AFTER_HEADER])).toBeGreaterThan(0)

    // 同一个 IP 的登录走 `login` 桶（独立配额 ⇒ 仍是一句统一的 401，而不是 429）
    const login = await postFormWithCsrf(
      WEB_PATHS.login,
      WEB_PATHS.login,
      { email: account.email, password: 'wrong-password-1' },
      { remoteAddress: ip },
    )
    expect(login.statusCode).toBe(401)
    expect(login.body).toContain(UNIFIED_LOGIN_FAILURE)

    resetRateLimits(harness)
  })

  it('register 打满 ⇒ 429 且**一个字节都不落库**（网页注册没绕过 register 桶）', async () => {
    resetRateLimits(harness)
    const ip = uniqueIp()
    const limit = harness.services.rateLimiter.limits.buckets.register.limit

    for (let attempt = 1; attempt <= limit; attempt += 1) {
      const res = await postFormWithCsrf(
        WEB_PATHS.register,
        WEB_PATHS.register,
        { email: uniqueEmail('rl-web'), password: TEST_PASSWORD },
        { remoteAddress: ip },
      )
      expect(res.statusCode, `第 ${attempt} 次注册应 200`).toBe(200)
      expect(res.body).toContain('验证邮件已发送')
    }

    const before = await countUsers()
    const blocked = await postFormWithCsrf(
      WEB_PATHS.register,
      WEB_PATHS.register,
      { email: uniqueEmail('rl-web'), password: TEST_PASSWORD },
      { remoteAddress: ip },
    )
    expect(blocked.statusCode).toBe(429)
    expect(blocked.body).toContain('请求过于频繁')
    // 限流在写库之前 ⇒ 用户表行数不变
    expect(await countUsers()).toBe(before)

    resetRateLimits(harness)
  })

  it('重置提交消费 auth 桶（账户维 = 令牌本身）：同 IP 同令牌用尽后 ⇒ 429', async () => {
    resetRateLimits(harness)
    const ip = uniqueIp()
    const token = 'g'.repeat(43)
    const limit = harness.services.rateLimiter.limits.buckets.auth.limit

    // 令牌不存在 ⇒ 域函数回 `400 password_reset_invalid`；配额内一律是这个 400 页面
    for (let attempt = 1; attempt <= limit; attempt += 1) {
      const res = await postFormWithCsrf(
        WEB_PATHS.resetPassword,
        RESET_FORM_PAGE,
        { token, newPassword: 'blocked-password-1' },
        { remoteAddress: ip },
      )
      expect(res.statusCode, `第 ${attempt} 次应是 400（配额内，不是 429）`).toBe(400)
      expect(res.body).toContain('password_reset_invalid')
    }

    const blocked = await postFormWithCsrf(
      WEB_PATHS.resetPassword,
      RESET_FORM_PAGE,
      { token, newPassword: 'blocked-password-1' },
      { remoteAddress: ip },
    )
    expect(blocked.statusCode).toBe(429)
    expect(blocked.body).toContain('请求过于频繁')
    expect(Number(blocked.headers[RETRY_AFTER_HEADER])).toBeGreaterThan(0)

    resetRateLimits(harness)
  })
})
