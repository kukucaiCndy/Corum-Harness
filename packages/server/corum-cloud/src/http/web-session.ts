import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'

import type { CorumCloudDb } from '../db/client.js'
import {
  createWebSession,
  resolveWebSession,
  revokeWebSessionBySecret,
  WEB_SESSION_COOKIE_NAME,
  WEB_SESSION_TTL_SECONDS,
  type IssuedWebSession,
  type WebSessionDeps,
  type WebSessionLog,
  type WebSessionPrincipal,
} from '../domains/auth/web-session.js'
import { createClock, type Clock } from '../domains/auth/clock.js'
import { apiErrors } from './errors.js'
import { normalizeActor, requireActor, setActor, type ActorContext } from './context.js'
import { appendSetCookie } from './set-cookie.js'

/**
 * WebSession 的 **HTTP 面**（AUTH‑10 的 ①③④ 与 cookie 属性 F‑12a）。
 *
 * 分工：`src/domains/auth/web-session.ts` 只管库（签发/解析/过期/续期/删行），
 * 本文件管 cookie 的**字节**（属性、`Set-Cookie` 原文）与**把主体挂进请求上下文**。
 * 这样 WEB‑1（网页模板）与 `/admin` / `/device/approve` 的 worker 只需调这里的插件和
 * 两个 `requireXxxActor()` 闸门，**不需要改认证核心的文件**。
 *
 * ## cookie 属性写死在代码里（F‑12a）
 *
 * `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200`
 *
 *  · `HttpOnly` —— 网页 JS 拿不到（XSS 也偷不走）；
 *  · `Secure`   —— 只走 HTTPS。**没有 `COOKIE_SECURE=false` 之类的开关**（写死的裁决）：
 *    一个「测试时关掉」的开关必然在某次上线时被留在关掉的位置，而它的失效方式是静默的
 *    （cookie 明文过网）。dev/test 走 `http://127.0.0.1` 时浏览器也接受带 `Secure` 的
 *    cookie（localhost 属「可信来源」），所以不关也不影响本地联调；
 *  · `SameSite=Lax`（不是 `Strict`）—— OAuth 回跳与「点邮件链接直达批准页」是顶层导航，
 *    `Strict` 会把 cookie 掐掉（api.md §5.2 已裁决）；
 *  · `Path=/`；`Max-Age=43200`（12h，与 `WEB_SESSION_TTL_SECONDS` 同源）。
 *
 * 属性**原文断言**在 `test/web-session.spec.ts`（AUTH‑10①：看响应头，不看文档）。
 *
 * ## 三层凭证互不替代（architecture.md §4.2）
 *
 * 本模块**不读** `Authorization` 头，Bearer 的解析属认证核心；反过来 cookie 值也**永不**
 * 拼进 `Authorization`。`requireBearerActor()` / `requireWebSessionActor()` 两个闸门把这条
 * 边界变成可断言的运行时判据（`via` 字段），而不是注释里的君子协定。
 */

export { WEB_SESSION_COOKIE_NAME, WEB_SESSION_TTL_SECONDS }

/** `Max-Age`（秒）= TTL（秒）：cookie 与 DB 行的寿命必须同一个数，不各写一份。 */
export const SESSION_COOKIE_MAX_AGE_SECONDS = WEB_SESSION_TTL_SECONDS

/** cookie 的值只允许可见 ASCII（base64url）；其它字符一律视为脏值丢弃（防头注入）。 */
const COOKIE_VALUE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/

/**
 * 极简 cookie 头解析（不引 `@fastify/cookie`：本单元只用两个 cookie，且属性要写死到字面量）。
 *
 * 语义对齐 RFC 6265 的**够用子集**：`name=value` 以 `;` 分隔、名字与值都可带空白、
 * 同名取**第一个**（浏览器按 path 深度的优先级我们不需要 —— 本服务两个 cookie 都是
 * `Path=/`）。值**不做 URL 解码**：我们是 base64url 的生产者，解码只会引入歧义。
 */
export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (typeof header !== 'string' || header.trim() === '') return out
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    if (name === '' || name in out) continue
    out[name] = part.slice(index + 1).trim()
  }
  return out
}

/** 读某个 cookie 的原始值（不存在 ⇒ `undefined`；空串也是 `undefined`）。 */
export function readCookie(request: FastifyRequest, name: string): string | undefined {
  const value = parseCookieHeader(request.headers.cookie)[name]
  return value === undefined || value === '' ? undefined : value
}

/** 形状校验：只有像我们签发的 secret 才拿去查库（脏值不进 DB 查询，省一次 IO）。 */
export function isWellFormedSessionSecret(value: string | undefined): value is string {
  return typeof value === 'string' && COOKIE_VALUE_PATTERN.test(value)
}

/**
 * 构造 `Set-Cookie` 原文（**唯一构造点**：属性顺序固定，便于响应头原文断言与 review）。
 *
 * 只给会话 cookie 用；CSRF cookie 的属性不同（`HttpOnly` 必须**不**带），
 * 那份在 `src/http/csrf.ts` 里另有构造点 —— 两者刻意不共用一个「可选属性」构造器：
 * 一处 `httpOnly: false` 的笔误就是 XSS 可读会话的秘密泄漏面。
 */
export function buildSessionCookie(secret: string): string {
  return [
    `${WEB_SESSION_COOKIE_NAME}=${secret}`,
    'Path=/',
    `Max-Age=${SESSION_COOKIE_MAX_AGE_SECONDS}`,
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
  ].join('; ')
}

/** 清 cookie（登出 / 会话失效）：同一个名字与属性，`Max-Age=0`。 */
export function buildSessionClearCookie(): string {
  return [
    `${WEB_SESSION_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
  ].join('; ')
}

/** 本请求解析出的网页会话主体（`WeakMap` ⇒ 请求结束即回收，不进全局表）。 */
const principals = new WeakMap<FastifyRequest, WebSessionPrincipal>()

/** 当前请求的网页会话主体（未认证 / 不是 WebSession ⇒ `null`）。 */
export function getWebSessionPrincipal(request: FastifyRequest): WebSessionPrincipal | null {
  return principals.get(request) ?? null
}

export interface WebSessionPluginOptions {
  /** 业务库句柄（由 `buildApp` 或测试注入，本模块不自己建连接池）。 */
  db: CorumCloudDb
  /** 可注入时钟（测试用固定时钟验「剩余 <6h 才续期」）。 */
  clock?: Clock | undefined
  /** 只用于「会话过期/失效」这类**不含秘密**的日志。 */
  log?: WebSessionLog | undefined
}

/**
 * 装 WebSession 解析（Fastify 插件形态：**导出、不自己挂 app**）。
 *
 * 接线（认证核心 / 网页面 worker 负责）：
 * ```ts
 * // 生产：装在根实例上（钩子对之后注册的**所有**域生效）
 * installWebSession(app, { db, clock: authServices.clock })
 * // 只覆盖某个封装域时：
 * await app.register(webSessionPlugin, { db, clock: authServices.clock })
 * ```
 * 注册后：任何带 `corum_session` cookie 的请求，只要会话有效，`getActor(request)` 就是
 * `{ via: 'webSession', sessionId, userId, role }`；无效/过期则 actor 仍为 `null`
 * （匿名请求**不会**被这里拦下 —— 网页面的 `/login`、`/device` 匿名也要能渲染）。
 *
 * 钩子用 `onRequest`：它与 `installRequestContext()` 同一个阶段（后者在根实例更早注册），
 * 于是 `request.log` 已绑定 `requestId`，且后续 `preHandler`/handler 都能看到 actor。
 */
export function webSessionPlugin(
  app: FastifyInstance,
  options: WebSessionPluginOptions,
  done: (error?: Error) => void,
): void {
  const clock = options.clock ?? createClock()
  const deps: WebSessionDeps = { db: options.db, clock, log: options.log }

  app.addHook('onRequest', async (request, reply) => {
    const secret = readCookie(request, WEB_SESSION_COOKIE_NAME)
    if (!isWellFormedSessionSecret(secret)) {
      // 脏值/无 cookie：不清也不报错（匿名是正常分支）
      return
    }

    const resolved = await resolveWebSession(deps, secret)
    if (resolved === null) {
      // 过期或被撤销 ⇒ 清掉浏览器里那枚僵尸 cookie（否则它每次请求都被送来）
      appendSetCookie(reply, buildSessionClearCookie())
      return
    }

    principals.set(request, resolved.principal)
    setActor(
      request,
      normalizeActor({
        userId: resolved.principal.userId,
        role: resolved.principal.role,
        via: 'webSession',
        sessionId: resolved.principal.sessionId,
      }),
    )

    // 只剩 <6h ⇒ 滚动续期（AUTH-10②）：同一 secret 重发一次 Set-Cookie
    if (resolved.renewedExpiresAt !== null) {
      appendSetCookie(reply, buildSessionCookie(secret))
    }
  })

  done()
}

/**
 * 把 WebSession 解析装到**根实例**（不加 Fastify 封装）——生产装配用这个。
 *
 * ## 为什么需要它（而不是只用 `app.register(webSessionPlugin, …)`）
 *
 * `register()` 会建一个**封装上下文**：插件里的 `addHook('onRequest')` 只作用于该上下文内的
 * 路由。而本服务的路由**分散**注册（认证域 `/api/v1/auth/**`、资料域 `/api/v1/me`、将来的
 * `/admin/**` 与网页面各自 `app.register`）—— 用 `register()` 装这个插件，等于只给「插件自己
 * 那个作用域」解析 cookie，**其它域永远看不到 actor**（症状：网页登录后 `requireActor` 仍 401）。
 *
 * 直接调用（不经 `register`）把钩子挂在根实例：根钩子自动继承给**之后**注册的所有子上下文
 * （与 `installRequestContext()` 同一手法）。代价是**顺序** —— 必须在业务路由注册之前调用。
 *
 * 两种形态共用同一份实现，行为不会分叉；`app.register(webSessionPlugin, …)` 留给
 * 「只想要 cookie 解析的独立子应用」（例如 `/admin` 单独一个封装域）。
 */
export function installWebSession(
  app: FastifyInstance,
  options: WebSessionPluginOptions,
): void {
  webSessionPlugin(app, options, (error?: Error) => {
    if (error !== undefined) throw error
  })
}
 /**
 * 签发并下发会话 cookie（登录成功后调用；WEB‑1 的登录表单 POST 与将来 OAuth 落地页共用）。
 *
 * 返回签发结果（`sessionId` / `expiresAt`），**不含**任何日志 —— secret 只出现在响应头里。
 */
export async function issueWebSessionCookie(
  reply: FastifyReply,
  deps: WebSessionDeps,
  userId: string,
): Promise<IssuedWebSession> {
  const issued = await createWebSession(deps, { userId })
  appendSetCookie(reply, buildSessionCookie(issued.secret))
  return issued
}

/**
 * 登出：删库里的行 + 清浏览器 cookie。返回「是否真的删了一行」。
 *
 * 调用点在 WEB‑1 的登出路由（`POST /logout`，须先过 CSRF 校验）。
 */
export async function revokeWebSessionCookie(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: WebSessionDeps,
): Promise<boolean> {
  const secret = readCookie(request, WEB_SESSION_COOKIE_NAME)
  appendSetCookie(reply, buildSessionClearCookie())
  if (!isWellFormedSessionSecret(secret)) return false
  return revokeWebSessionBySecret(deps, secret)
}

/**
 * 闸门①：**只接受 WebSession**（`/device/approve`、`/admin/**`、网页表单）。
 *
 * 拒绝 Bearer 的理由不是「不方便」，而是三层凭证不得互替（architecture.md §4.2）：
 * `/admin` 是浏览器面，它的会话必须能被「删 `web_sessions` 行」这一次动作整体失效；
 * 若 Bearer 也能进来，封禁/登出的失效语义就漏了一条腿。
 */
export function requireWebSessionActor(request: FastifyRequest): ActorContext {
  const actor = requireActor(request)
  if (actor.via !== 'webSession' || actor.sessionId === null) {
    throw apiErrors.unauthorized('该端点只接受网页会话（WebSession cookie），不接受 Bearer')
  }
  return actor
}

/**
 * 闸门②：**只接受 Bearer**（`/api/v1/**` 的桌面客户端面，如 B‑a/B‑b/B‑c）。
 *
 * 反向理由同上：云端 token 不得进任何 cookie，cookie 也不得参与云端 Bearer 请求头。
 */
export function requireBearerActor(request: FastifyRequest): ActorContext {
  const actor = requireActor(request)
  if (actor.via !== 'bearer') {
    throw apiErrors.unauthorized('该端点只接受 Bearer access token，不接受网页会话 cookie')
  }
  return actor
}