import { eq } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import {
  loginRequestSchema,
  passwordForgotRequestSchema,
  passwordResetRequestSchema,
  registerRequestSchema,
  type Me,
} from '@corum/corum-cloud-contract'

import type { CorumCloudDb } from '../db/client.js'
import { users } from '../db/schema.js'
import type { Clock } from '../domains/auth/clock.js'
import { verifyEmailToken } from '../domains/auth/email-verify.js'
import { login } from '../domains/auth/login.js'
import { requestPasswordReset, resetPassword } from '../domains/auth/password-reset.js'
import { registerUser } from '../domains/auth/register.js'
import type { AuthServices } from '../domains/auth/services.js'
import { markDeviceRevoked, revokeAllRefreshForDevice } from '../domains/auth/sessions.js'
import { AUTH_TOKEN_QUERY_PARAM } from '../domains/auth/templates.js'
import { revokeWebSessionBySecret, type WebSessionLog } from '../domains/auth/web-session.js'
import { getMe } from '../domains/profile/me.js'
import { getActor } from '../http/context.js'
import { buildCsrfClearCookie, csrfGuard, getCsrfToken } from '../http/csrf.js'
import { isApiError, toErrorEnvelope } from '../http/errors.js'
import {
  clientIpOf,
  enforceRateLimit,
  type RateLimitBucket,
  type RateLimitKeys,
} from '../http/rate-limit.js'
import { appendSetCookie } from '../http/set-cookie.js'
import {
  buildSessionClearCookie,
  issueWebSessionCookie,
  revokeWebSessionCookie,
} from '../http/web-session.js'

import { registerDeviceWebRoutes } from './device/routes.js'
import { NEXT_QUERY_PARAM, safeNextPath } from './device/paths.js'

import {
  AFTER_LOGIN_PATH,
  AFTER_LOGOUT_PATH,
  AFTER_RESET_PATH,
  LOGIN_NOTICES,
  LOGIN_NOTICE_PARAM,
  WEB_PATHS,
} from './paths.js'
import {
  accountPage,
  errorCopyFor,
  errorPage,
  errorStatusFor,
  forgotPage,
  loginPage,
  markup,
  noticePage,
  privacyPage,
  registerPage,
  resetPasswordPage,
  termsPage,
  type NavActor,
  type Page,
} from './templates.js'

/**
 * 网页面路由装配（WEB‑1）。
 *
 * ## 三层边界（不要在这里越界）
 *
 * | 层 | 职责 | 文件 |
 * | --- | --- | --- |
 * | 域 | 注册/登录/验证/找回/重置的**唯一业务实现** | `src/domains/auth/*.ts` |
 * | HTTP 接缝 | cookie 字节 + CSRF 双提交 + actor | `src/http/{web-session,csrf,set-cookie}.ts` |
 * | 本文件 | 表单入参 ↔ 域函数，结果 → 状态码 / `303` / 页面 | `src/web/routes.ts` |
 *
 * 所以这里**没有**第二套密码校验、**没有**自己签会话 cookie、**没有**自己算 token。
 * 表单 POST 调的就是 API 用的那几个函数（`login()` / `registerUser()` /
 * `requestPasswordReset()` / `resetPassword()` / `verifyEmailToken()`）——「网页能注册、
 * 桌面上登录不了」这种两条路径分叉的缺陷在结构上不可能出现。
 *
 * ## CSRF（AUTH‑10③）
 *
 * 每个表单都有 hidden `_csrf`（值来自 `getCsrfToken(request)`），每个 `POST` 都挂
 * `preHandler: csrfGuard`。`preHandler` 在**处理器之前**跑完并抛错 ⇒ 缺令牌时 handler
 * 一个字节都不执行，「403 但仍落了一半写入」不是需要小心避免的形态，而是不可达的。
 *
 * ## 为什么登录失败只有一句话（防枚举）
 *
 * `login()` 内部按「先验口令、再判状态」的顺序区分 `invalid_credentials` /
 * `account_banned` / `email_unverified` 等码（那是对的：桌面侧要能按码分支）。但**网页**
 * 上把差异渲染出来，会让任何人不带口令就能探到「这个邮箱存在 / 已注册但未验证」。
 * 于是网页层把它们统一成一句固定文案 + 统一 `401`（**状态码也不许分化**，否则码就
 * 从 body 漏到了 status）。需要区分码的是 API 面，不是这里。
 *
 * 「未验证邮箱的用户看到统一失败文案却不知道下一步」这个体验问题由**登录页本身**的
 * 常驻提示解决（"注册后需先点击验证邮件里的链接"）——常驻文案不是差异化渲染，没有泄露面。
 *
 * ## 限流（SEC‑1：网页面**不绕过**）
 *
 * 网页表单 POST 与 API 端点**消费同一批桶**（同一个 `services.rateLimiter` 实例、同一套
 * 阈值与双维语义）：`/login` → `login`、`/register` → `register`、`/forgot` → `recover`、
 * `/reset-password` → `auth`（账户维 = 重置令牌原样，`forgot` 的账户维 = 归一化邮箱）。
 * 计数点固定在**入参校验通过之后、域函数之前**：校验之后计（空账户不会把
 * `RateLimitKeysError` 变成 500），域函数之前计（argon2id 的验证成本落在 attacker 那一侧）。
 *
 * 超限由 `enforceRateLimit()` 抛 `429 rate_limited` 并带上 `Retry-After` 头；本上下文的
 * `setErrorHandler` 把它渲染成 **HTML 错误页**（`errorCopyFor('rate_limited')`），
 * 因此用户看到的是「请求过于频繁 + 稍后再试」而不是 JSON 信封 —— 形状是网页的，
 * 判据（桶名 / 阈值 / 维度 / 等待秒数）与 API 面逐字相同。
 *
 * ## 已知的边界（如实登记，不在本单元扩权）
 *
 * · 邮箱验证落地页（`GET /verify-email?token=`）**不消费** `auth` 桶：它只做一次单次消费，
 *   且 token 本身就是不可猜的 32B 随机量（爆破面 = 猜中令牌）。API 面对应的
 *   `POST /auth/email/verify` 仍按 SEC‑1 的端点清单计数，接线在 `src/domains/auth/routes.ts`。
 * · 未匹配的路径仍由根实例的 `setNotFoundHandler` 回**统一错误信封**（不是 HTML 错误页）：
 *   本插件不覆盖 `setNotFoundHandler`，否则会把 `/api/v1/**` 的 404 也抢成 HTML。
 */

/** 表单的 `Content-Type`（浏览器原生 `<form method="post">` 的默认编码）。 */
export const WEB_FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded'

/** 表单体上限（比全局 1MiB 更紧：网页表单只有几个短字段）。 */
export const WEB_FORM_BODY_LIMIT_BYTES = 64 * 1024

/**
 * 网页登录创建的设备名/平台（`devices` 表的两列）。
 *
 * 固定值而不是 UA：`GET /auth/sessions` 的桌面端会把设备列表展示给用户，而网页会话与
 * 桌面设备是两套东西（浏览器会话走 `web_sessions`，这里只是 `login()` 顺带建的设备行）。
 * 一个稳定的名字比一长串 UA 更容易让人在列表里认出来。
 */
export const WEB_LOGIN_DEVICE_NAME = '网页浏览器'
export const WEB_LOGIN_PLATFORM = 'web'

/** 网页登录失败的**统一**文案（状态码也统一 401，见文件头）。 */
export const UNIFIED_LOGIN_FAILURE = '邮箱或密码不正确，或该账号当前无法登录。'

/** 找回密码的统一回执（存在/不存在邮箱**逐字相同**，防枚举）。 */
export const FORGOT_NOTICE =
  '如果这个邮箱已注册，我们已发送一封重置邮件（30 分钟内有效）。请检查收件箱与垃圾邮件目录。'

/** 解析 `application/x-www-form-urlencoded`（不引 `@fastify/formbody`：本服务只用这一种表单）。 */
export function parseUrlEncodedForm(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of new URLSearchParams(raw)) {
    // 同名取**第一个**（与 `URLSearchParams#get` 一致），避免后者覆盖前者的歧义
    if (!(key in out)) out[key] = value
  }
  return out
}

/** 表单字段读取（只认字符串；数组/对象/数字一律当空 —— 表单不该出现这些形态）。 */
function formValue(body: unknown, key: string): string {
  if (body === null || typeof body !== 'object') return ''
  const value = (body as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

/** query 参数读取（同上：只认字符串）。 */
function queryValue(request: FastifyRequest, key: string): string {
  const query: unknown = request.query
  if (query === null || typeof query !== 'object') return ''
  const value = (query as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

/** 发一页 HTML（**唯一的页面出站口**）。 */
function sendPage(reply: FastifyReply, status: number, page: Page): FastifyReply {
  return reply.code(status).type('text/html; charset=utf-8').send(markup(page))
}

/** `303` 跳转（POST → GET 的语义：刷新页面不会重复提交）。 */
function redirectTo(reply: FastifyReply, location: string): FastifyReply {
  return reply.code(303).header('location', location).send()
}

/** 顶栏身份（已登录才查库；查不到就当匿名 —— 顶栏是装饰，不该让整页 500）。 */
async function loadNavActor(
  db: CorumCloudDb,
  request: FastifyRequest,
): Promise<NavActor | null> {
  const actor = getActor(request)
  if (actor === null) return null
  const rows = await db
    .select({ email: users.email, displayName: users.displayName })
    .from(users)
    .where(eq(users.id, actor.userId))
    .limit(1)
  const row = rows[0]
  if (row === undefined) return null
  return {
    email: row.email,
    displayName: row.displayName ?? (row.email.split('@')[0] ?? row.email),
  }
}

/** 登录页上的固定提示（只认枚举值，query 的内容**不**参与回显）。 */
function loginNotice(query: string): string | undefined {
  if (query === LOGIN_NOTICES.reset) return '密码已重置，请用新密码登录。'
  if (query === LOGIN_NOTICES.logout) return '你已登出。'
  return undefined
}

/**
 * 计数一次网页表单所属的桶；超限 ⇒ `429 rate_limited` + `Retry-After`（统一出口）。
 *
 * 与 `src/domains/auth/routes.ts` 的 `limitOrThrow()` **同口径**：同一个
 * `services.rateLimiter`、同一批桶名、`account` 传**已归一化**的账户标识
 * （邮箱小写；重置令牌原样）。所以「网页版能无限爆破、桌面版不能」在结构上不成立。
 *
 * `account` 省略只对**只按 IP 计**的桶（`register`）成立；对声明了账户维的桶
 * （`login` / `recover` / `auth`）省略会让 `RateLimitKeysError` 当场抛出 ——
 * 静默跳过一维等于把那把锁拆掉。因此调用点一律在**入参校验通过之后**：
 * 那时账户标识必然非空，而验证成本（argon2id）还没花在 attacker 那一侧。
 */
function limitFormOrThrow(
  request: FastifyRequest,
  reply: FastifyReply,
  services: AuthServices,
  bucket: RateLimitBucket,
  account?: string | null,
): void {
  const keys: RateLimitKeys =
    account === undefined || account === null || account.trim() === ''
      ? { ip: clientIpOf(request) }
      : { ip: clientIpOf(request), account: account.trim() }
  enforceRateLimit(reply, services.rateLimiter, { bucket, keys })
}

/**
 * 吊销**网页登录**顺带创建的那台设备的全部 refresh，并把设备行标记为已撤销。
 *
 * ## 为什么需要这一步（Step 2 review 的裁决）
 *
 * 网页登录调的是**同一个** `login()`（这条复用是刻意的，见文件头：两条路径分叉的缺陷
 * 因此结构上不可能出现）。但 `login()` 是 **API 面**的登录 —— 它必然建一台 `devices`
 * 行、签发一对 access/refresh，并把 refresh 落库。而网页面只消费 `web_sessions`：
 * 它既不读 `accessToken`，也不会把 `refreshToken` 发给浏览器（拼进页面 = 把长期凭据
 * 暴露给 XSS）。于是**不吊销**的话会留下三样东西：
 *
 *  1. 一条**有效但没人持有**的 refresh（谁拿到它谁就能长期冒充这台设备）；
 *  2. 一台在 `GET /auth/sessions`（桌面端设备列表）里**永不下线**的「网页浏览器」设备；
 *  3. 一个和网页会话寿命无关的凭据面 —— 网页登出只删 `web_sessions` 行，动不了它。
 *
 * 第一次真的出问题时不会有人看得出这三样是同一个原因，所以在这里**当场收尾**：
 * 建完 WebSession 立刻吊销（`revoked_reason='logout'`，与 `logout()`/`revokeDevice()`
 * 同一语义），设备行 `revoked_at` 非空 ⇒ 不进设备列表、refresh 也再也换不出 access。
 *
 * ## 为什么放在**这里**而不是改 `login()`
 *
 * `login()` 的产出是 API 面的契约（`LoginResult.accessToken/refreshToken`），改它等于
 * 让桌面登录少一对 token。一个只服务网页面、却会削弱 API 面的「登录取参开关」，日后
 * 必然被某处传错。所以 API 保持原样，网页面在自己的边界内收尾。
 *
 * ## 两个更新放在**一个事务**里
 *
 * 顺序固定为「先 refresh 再设备行」：中途被打断时，**已经废掉的 refresh** 是安全相关的
 * 那一半（设备行是否标记只影响列表显示）；反过来则会出现「设备显示已撤销、refresh 仍能用」
 * 的最坏形态。事务把「一半一半」整体排除，调用方只需要处理「全成 / 全不成」。
 */
async function discardWebLoginDeviceCredentials(
  db: CorumCloudDb,
  clock: Clock,
  deviceId: string,
): Promise<void> {
  const nowDate = clock.nowDate()
  await db.transaction(async (tx) => {
    await revokeAllRefreshForDevice(tx, deviceId, 'logout', nowDate)
    await markDeviceRevoked(tx, deviceId, nowDate)
  })
}

export interface RegisterWebRoutesOptions {
  /** 认证域服务（与 API 路由**同一个对象**）。 */
  readonly services: AuthServices
  /** 业务库句柄（页面顶栏与账号页读身份用）。 */
  readonly db: CorumCloudDb
  /** 可注入时钟（会话签发与资料读取共用）。 */
  readonly clock: Clock
  /** 对外基址（`avatarUrl` 等资料字段拼 URL 用）。 */
  readonly webBaseUrl: string
  /** 会话日志（只记会话过期/失效这类不含秘密的事件）。 */
  readonly log?: WebSessionLog | undefined
}

/**
 * 装网页面（`src/app.ts` 在 `installCsrf` + `installWebSession` **之后**注册它）。
 *
 * 之所以用 `app.register(registerWebRoutes, …)`（一个封装上下文）而不是挂在根实例上：
 *  · 表单的 `application/x-www-form-urlencoded` 解析器只该影响网页面，
 *    不能把 API 面的 `Content-Type` 面也放宽（BE‑4 的 415 判据）；
 *  · 本上下文的 `setErrorHandler` 把 4xx/5xx 渲染成 **HTML 错误页**（浏览器里看到 JSON
 *    信封等于把网页做成半成品），而 `/api/v1/**` 仍走根实例的统一信封 ——
 *    两个面各自正确的形状，靠封装边界分开，而不是靠 handler 里的 if。
 */
export async function registerWebRoutes(
  app: FastifyInstance,
  options: RegisterWebRoutesOptions,
): Promise<void> {
  const { services, db, clock, webBaseUrl } = options
  const sessionDeps = { db, clock, ...(options.log === undefined ? {} : { log: options.log }) }

  // 表单体解析（浏览器原生表单 POST 的编码）
  app.addContentTypeParser(
    WEB_FORM_CONTENT_TYPE,
    { parseAs: 'string', bodyLimit: WEB_FORM_BODY_LIMIT_BYTES },
    (_request, body, done) => {
      if (typeof body !== 'string') {
        done(new Error('表单请求体必须是字符串'))
        return
      }
      done(null, parseUrlEncodedForm(body))
    },
  )

  // 本上下文（网页面）的错误出口：HTML 错误页 + 与根实例一致的日志口径。
  // 5xx 的文案仍是固定文案（不复述内部异常），与 `src/http/errors.ts` 同口径。
  app.setErrorHandler((error, request, reply) => {
    const { status, envelope } = toErrorEnvelope(error)
    if (status >= 500) {
      request.log.error({ err: error }, '网页面未捕获异常')
    } else {
      request.log.warn(
        { statusCode: status, errorCode: envelope.error.code },
        '网页面请求被拒绝',
      )
    }
    if (reply.sent) return
    const copy = errorCopyFor(envelope.error.code)
    reply.code(status)
    reply.header('x-request-id', request.id)
    reply.type('text/html; charset=utf-8')
    reply.send(
      markup(
        errorPage({
          csrfToken: getCsrfToken(request),
          actor: null,
          code: envelope.error.code,
          heading: copy.heading,
          message: copy.message,
        }),
      ),
    )
  })

  // ── 站点根：匿名 → 登录页，已登录 → 落地页 ────────────────────────────────
  app.get(WEB_PATHS.root, async (request, reply) =>
    redirectTo(reply, getActor(request) === null ? WEB_PATHS.login : WEB_PATHS.account),
  )

  // ── 1. 登录 ────────────────────────────────────────────────────────────────
  app.get(WEB_PATHS.login, async (request, reply) => {
    const notice = loginNotice(queryValue(request, LOGIN_NOTICE_PARAM))
    // `?next=` 只回填**已校验的站内路径**（`safeNextPath`）：`//evil.com` / `https://…` /
    // `javascript:` 一律变成「没有回跳目标」，回落到默认落地页（防 open redirect）
    const next = safeNextPath(queryValue(request, NEXT_QUERY_PARAM))
    return sendPage(
      reply,
      200,
      loginPage({
        csrfToken: getCsrfToken(request),
        actor: await loadNavActor(db, request),
        ...(notice === undefined ? {} : { notice }),
        ...(next === null ? {} : { next }),
      }),
    )
  })

  app.post(WEB_PATHS.login, { preHandler: csrfGuard }, async (request, reply) => {
    const email = formValue(request.body, 'email').trim()
    const password = formValue(request.body, 'password')
    const parsed = loginRequestSchema.safeParse({ email, password })
    if (!parsed.success) {
      return sendPage(
        reply,
        400,
        loginPage({
          csrfToken: getCsrfToken(request),
          actor: await loadNavActor(db, request),
          email,
          error: '请填写有效的邮箱，密码至少 8 位。',
        }),
      )
    }

    // 先计数再验密（SEC‑1，与 API 同口径：爆破成本落在 attacker 那一侧）。
    // **必须在下面的 try 之外**：try 里的 catch 把「任何 ApiError」折成统一 401 失败页，
    // 放在里面会把 429 也折成 401 —— 限流就从响应上消失了（锁还在计数，但没人看得见）。
    limitFormOrThrow(request, reply, services, 'login', parsed.data.email.trim().toLowerCase())

    let userId: string | null = null
    let deviceId: string | null = null
    try {
      // **同一个**域函数（与 `POST /api/v1/auth/login` 完全一致的口令/状态/验证判定）
      const result = await login(services, {
        email: parsed.data.email,
        password: parsed.data.password,
        deviceName: WEB_LOGIN_DEVICE_NAME,
        platform: WEB_LOGIN_PLATFORM,
        ip: request.ip,
      })
      userId = result.user.id
      // 只记 `deviceId`：`accessToken` / `refreshToken` 在本文件里**一个字节都不落地**
      // （不进页面、不进 cookie、不进日志），它们存在的唯一理由是被下面的收尾吊销。
      deviceId = result.deviceId
    } catch (error) {
      if (!isApiError(error)) throw error
      // 统一 401 + 统一文案（不把 403/401 的差异从状态码漏出去）
      return sendPage(
        reply,
        401,
        loginPage({
          csrfToken: getCsrfToken(request),
          actor: null,
          email,
          error: UNIFIED_LOGIN_FAILURE,
        }),
      )
    }

    // 网页只该拿到 WebSession：`login()` 顺带建的设备 + refresh 在这里立刻吊销
    // （理由与顺序见 `discardWebLoginDeviceCredentials()` 的注释）。
    const issued = await issueWebSessionCookie(reply, sessionDeps, userId)
    try {
      await discardWebLoginDeviceCredentials(db, clock, deviceId)
    } catch (error) {
      // 收尾失败 ⇒ 网页会话**也不留**。宁可让用户重登一次，也不要留一条
      // 「cookie 有效、而那台设备的 refresh 仍然活着」的半态 —— 那正是本单元要消掉的东西。
      // 顺序：先把**已下发**的会话 cookie 清掉（它在 `reply` 里，浏览器已收到），
      // 再删刚建的 `web_sessions` 行（`revokeWebSessionCookie()` 读的是**请求**里的 cookie，
      // 登录请求上并没有，所以这里必须按 `issued.secret` 删）。
      appendSetCookie(reply, buildSessionClearCookie())
      try {
        await revokeWebSessionBySecret(sessionDeps, issued.secret)
      } catch {
        /* 保底清理失败不能盖住原始错误：它才是真因（会由本上下文的错误出口记 500） */
      }
      throw error
    }
    // 有合法 `next`（例如 `/device` 的批准页）就回到那里；否则走默认落地页。
    // 校验发生在**这里**（而不是信 hidden 字段）：hidden 字段是客户端可以改的，
    // 唯一可信的判据是每次都重新过白名单。
    return redirectTo(reply, safeNextPath(formValue(request.body, NEXT_QUERY_PARAM)) ?? AFTER_LOGIN_PATH)
  })

  // ── 2. 注册 ────────────────────────────────────────────────────────────────
  app.get(WEB_PATHS.register, async (request, reply) =>
    sendPage(
      reply,
      200,
      registerPage({
        csrfToken: getCsrfToken(request),
        actor: await loadNavActor(db, request),
      }),
    ),
  )

  app.post(WEB_PATHS.register, { preHandler: csrfGuard }, async (request, reply) => {
    const email = formValue(request.body, 'email').trim()
    const password = formValue(request.body, 'password')
    const displayName = formValue(request.body, 'displayName').trim()
    const parsed = registerRequestSchema.safeParse({
      email,
      password,
      ...(displayName === '' ? {} : { displayName }),
    })
    if (!parsed.success) {
      return sendPage(
        reply,
        400,
        registerPage({
          csrfToken: getCsrfToken(request),
          actor: await loadNavActor(db, request),
          email,
          displayName,
          error: '请填写有效的邮箱，密码至少 8 位，显示名不超过 100 字。',
        }),
      )
    }

    // 计数一次 `register` 桶（只按 IP 计；账户维传归一化邮箱，与 API 同口径）。
    // 同样在 try 之外：catch 把 ApiError 折成注册页，放在里面会让 429 变成「注册失败」的
    // 文案 + 429 状态，形状不可读。
    limitFormOrThrow(request, reply, services, 'register', parsed.data.email.trim().toLowerCase())

    try {
      await registerUser(services, {
        email: parsed.data.email,
        password: parsed.data.password,
        ...(parsed.data.displayName === undefined ? {} : { displayName: parsed.data.displayName }),
        ip: request.ip,
      })
    } catch (error) {
      if (!isApiError(error)) throw error
      // 域内文案本身就是防枚举的（`email_taken` 不携带任何差异信息），原样展示
      return sendPage(
        reply,
        error.statusCode,
        registerPage({
          csrfToken: getCsrfToken(request),
          actor: null,
          email,
          displayName,
          error: error.message,
        }),
      )
    }

    // 不自动登录（A‑a：必须先验邮箱）。落地页 = 「请查收验证邮件」
    return sendPage(
      reply,
      200,
      noticePage({
        csrfToken: getCsrfToken(request),
        actor: null,
        title: '请验证邮箱',
        heading: '验证邮件已发送',
        message:
          '我们已向该邮箱发送一封验证邮件（24 小时内有效）。点开里面的链接即可激活账号，之后就能登录。',
        tone: 'ok',
        links: [
          { href: WEB_PATHS.login, label: '去登录' },
          { href: WEB_PATHS.forgot, label: '没收到邮件？找回密码' },
        ],
      }),
    )
  })

  // ── 3. 邮箱验证落地（GET：邮件里的链接**就是**这个页面）─────────────────────
  app.get(WEB_PATHS.verifyEmail, async (request, reply) => {
    const token = queryValue(request, AUTH_TOKEN_QUERY_PARAM)
    const csrfToken = getCsrfToken(request)
    if (token === '') {
      return sendPage(
        reply,
        400,
        errorPage({
          csrfToken,
          actor: await loadNavActor(db, request),
          code: 'verification_invalid',
          ...errorCopyFor('verification_invalid'),
        }),
      )
    }

    try {
      // **同一个**消费函数（`POST /api/v1/auth/email/verify` 也走它；单次消费靠行锁）
      await verifyEmailToken(services, token)
    } catch (error) {
      if (!isApiError(error)) throw error
      return sendPage(
        reply,
        error.statusCode,
        errorPage({
          csrfToken,
          actor: await loadNavActor(db, request),
          code: error.code,
          ...errorCopyFor(error.code),
        }),
      )
    }

    return sendPage(
      reply,
      200,
      noticePage({
        csrfToken,
        actor: await loadNavActor(db, request),
        title: '邮箱已验证',
        heading: '邮箱已验证',
        message: '账号已激活，现在可以登录了。这个链接只能使用一次。',
        tone: 'ok',
        links: [{ href: WEB_PATHS.login, label: '去登录' }],
      }),
    )
  })

  // ── 4. 找回密码（请求发信；对存在/不存在邮箱回执逐字相同）───────────────────
  app.get(WEB_PATHS.forgot, async (request, reply) =>
    sendPage(
      reply,
      200,
      forgotPage({
        csrfToken: getCsrfToken(request),
        actor: await loadNavActor(db, request),
      }),
    ),
  )

  app.post(WEB_PATHS.forgot, { preHandler: csrfGuard }, async (request, reply) => {
    const email = formValue(request.body, 'email').trim()
    const parsed = passwordForgotRequestSchema.safeParse({ email })
    if (!parsed.success) {
      return sendPage(
        reply,
        400,
        forgotPage({
          csrfToken: getCsrfToken(request),
          actor: await loadNavActor(db, request),
          email,
          error: '请填写有效的邮箱地址。',
        }),
      )
    }
    // 计数一次 `recover` 桶（账户维 = 归一化邮箱，与 API 的找回端点同口径）
    limitFormOrThrow(request, reply, services, 'recover', parsed.data.email.trim().toLowerCase())
    // 域函数对不存在的邮箱**完全不做事**，两个分支的页面因此逐字相同（防枚举）
    await requestPasswordReset(services, parsed.data.email, request.ip)
    return sendPage(reply, 200, forgotNotice(request))
  })

  // ── 5. 重置密码（主路径 = 邮件里的链接；`/reset` 是文档路径的别名）──────────
  const sendResetForm = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
    const token = queryValue(request, AUTH_TOKEN_QUERY_PARAM)
    const csrfToken = getCsrfToken(request)
    if (token === '') {
      // 没有 token 就是「直接打开了这个地址」：给一条出路（回找回页），不要 500
      return sendPage(
        reply,
        400,
        errorPage({
          csrfToken,
          actor: await loadNavActor(db, request),
          code: 'password_reset_invalid',
          ...errorCopyFor('password_reset_invalid'),
        }),
      )
    }
    return sendPage(
      reply,
      200,
      resetPasswordPage({ csrfToken, actor: await loadNavActor(db, request), token }),
    )
  }

  const submitReset = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
    const token = formValue(request.body, 'token')
    const newPassword = formValue(request.body, 'newPassword')
    const parsed = passwordResetRequestSchema.safeParse({ token, newPassword })
    if (!parsed.success) {
      return sendPage(
        reply,
        400,
        resetPasswordPage({
          csrfToken: getCsrfToken(request),
          actor: await loadNavActor(db, request),
          token,
          error: '新密码至少 8 位、不超过 200 位。',
        }),
      )
    }

    // 计数一次 `auth` 桶（账户维 = 重置换密码令牌原样 —— 与 API 验/重发信同桶同口径）。
    // 在 try 之外：catch 会把 ApiError 折成 `errorPage(error.code)`，放在里面虽然也能出 429，
    // 但四条路径的形状就不一致了（其余三处都走本上下文的 `setErrorHandler`）。
    limitFormOrThrow(request, reply, services, 'auth', parsed.data.token)

    try {
      // **同一个**域函数：成功后吊销该用户全部 refresh 与全部 web_sessions（AUTH‑10④）
      await resetPassword(services, {
        token: parsed.data.token,
        newPassword: parsed.data.newPassword,
        ip: request.ip,
      })
    } catch (error) {
      if (!isApiError(error)) throw error
      return sendPage(
        reply,
        error.statusCode,
        errorPage({
          csrfToken: getCsrfToken(request),
          actor: await loadNavActor(db, request),
          code: error.code,
          ...errorCopyFor(error.code),
        }),
      )
    }

    return redirectTo(reply, AFTER_RESET_PATH)
  }

  app.get(WEB_PATHS.resetPassword, sendResetForm)
  app.get(WEB_PATHS.resetPasswordAlias, sendResetForm)
  app.post(WEB_PATHS.resetPassword, { preHandler: csrfGuard }, submitReset)
  app.post(WEB_PATHS.resetPasswordAlias, { preHandler: csrfGuard }, submitReset)

  // ── 6. 错误页（未知 code 也 200，绝不 500）─────────────────────────────────
  app.get(`${WEB_PATHS.error}/:code`, async (request, reply) => {
    const params: unknown = request.params
    const raw =
      params !== null && typeof params === 'object'
        ? (params as Record<string, unknown>).code
        : undefined
    const code = typeof raw === 'string' ? raw : ''
    const copy = errorCopyFor(code)
    return sendPage(
      reply,
      errorStatusFor(code),
      errorPage({
        csrfToken: getCsrfToken(request),
        actor: await loadNavActor(db, request),
        code,
        heading: copy.heading,
        message: copy.message,
      }),
    )
  })

  // ── 7. 条款 / 隐私 ─────────────────────────────────────────────────────────
  app.get(WEB_PATHS.terms, async (request, reply) =>
    sendPage(
      reply,
      200,
      termsPage({ csrfToken: getCsrfToken(request), actor: await loadNavActor(db, request) }),
    ),
  )
  app.get(WEB_PATHS.privacy, async (request, reply) =>
    sendPage(
      reply,
      200,
      privacyPage({ csrfToken: getCsrfToken(request), actor: await loadNavActor(db, request) }),
    ),
  )

  // ── 落地页 / 登出 ─────────────────────────────────────────────────────────
  app.get(WEB_PATHS.account, async (request, reply) => {
    const actor = getActor(request)
    // 三层凭证不互替（architecture §4.2）：落地页只认浏览器会话
    if (actor === null || actor.via !== 'webSession') return redirectTo(reply, WEB_PATHS.login)
    const csrfToken = getCsrfToken(request)
    let me: Me | null = null
    try {
      me = await getMe({ db, webBaseUrl, clock }, actor.userId)
    } catch (error) {
      if (!isApiError(error) || error.statusCode !== 404) throw error
      // 会话指向的用户已不存在（例如注销后被清理）：清掉僵尸 cookie 再回登录页
      await revokeWebSessionCookie(request, reply, sessionDeps)
      return redirectTo(reply, WEB_PATHS.login)
    }
    if (me === null) return redirectTo(reply, WEB_PATHS.login)
    return sendPage(
      reply,
      200,
      accountPage({
        csrfToken,
        actor: { email: me.email, displayName: me.displayName },
        email: me.email,
        displayName: me.displayName,
        role: me.role,
        emailVerified: me.emailVerified,
        createdAt: me.createdAt,
      }),
    )
  })

  app.post(WEB_PATHS.logout, { preHandler: csrfGuard }, async (request, reply) => {
    // 删库里的行 + 清会话 cookie（`src/http/web-session.ts` 的 `revokeWebSessionCookie`）
    await revokeWebSessionCookie(request, reply, sessionDeps)
    // CSRF cookie 一并清掉（AUTH‑10③ 的收尾）：会话没了却把上一段会话的令牌留在浏览器里，
    // 等于给「登出后旧页面上的表单还能提交一个窗口」留门 —— 双提交在服务端不记账，
    // 唯一能作废那枚令牌的地方就是它自己的 cookie。下一次 GET 会由 `csrfPlugin` 现发一枚
    // （`appendSetCookie` 是追加语义，`corum_session` 的清理行不会被覆盖）。
    appendSetCookie(reply, buildCsrfClearCookie())
    return redirectTo(reply, AFTER_LOGOUT_PATH)
  })

  // ── device 批准页（Step 3 AUTH‑7 / A‑o）─────────────────────────────────────
  //
  // 注册在**本封装上下文里**（不是兄弟上下文）：`GET /device`、`POST /device/approve`、
  // `GET /device/done` 必须共用同一份 `application/x-www-form-urlencoded` 解析器与同一个
  // `setErrorHandler`（429 要渲染成 HTML 错误页，而不是 JSON 信封）。理由与 `register()`
  // 的封装边界见本文件头部与 `src/app.ts` 的网页面段。
  //
  // `loadNavActor` 以参数形式传进去（不复制实现、也不造成模块环依赖）：顶栏身份只有一份。
  await registerDeviceWebRoutes(app, {
    services,
    clock,
    loadNavActor: (request) => loadNavActor(db, request),
    ...(options.log === undefined ? {} : { log: options.log }),
  })
}

/** 找回密码的统一回执页（存在/不存在邮箱两条分支共用这一个函数，页面逐字相同）。 */
function forgotNotice(request: FastifyRequest): Page {
  return noticePage({
    csrfToken: getCsrfToken(request),
    actor: null,
    title: '邮件已发送',
    heading: '邮件已发送',
    message: FORGOT_NOTICE,
    tone: 'info',
    links: [
      { href: WEB_PATHS.login, label: '返回登录' },
      { href: WEB_PATHS.forgot, label: '再发一次' },
    ],
  })
}
