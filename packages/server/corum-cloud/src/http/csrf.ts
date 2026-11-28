import { randomBytes, timingSafeEqual } from 'node:crypto'

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'

import { createApiError } from './errors.js'
import { appendSetCookie } from './set-cookie.js'
import { readRawBody } from './validate.js'

/**
 * CSRF 双提交令牌（AUTH‑10③ / api.md §5.5 的「WebSession + CSRF」约定）。
 *
 * ## 形状
 *
 * · cookie `corum_csrf`：**非 HttpOnly**（表单要把它读出来填进 hidden 字段 —— 这正是
 *   双提交方案成立的前提）、`Secure`、`SameSite=Lax`、`Path=/`、32 字节 CSPRNG；
 * · 表单 hidden 字段 `_csrf`（也可用 `X-CSRF-Token` 头）与 cookie 值**常量时间相等**；
 * · 不等 / 缺失 ⇒ `403 { error: { code: 'csrf_failed' } }`，且**一个字节都不落库**
 *   —— 校验点在所有写操作之前（路由的 `preHandler` 里调 `assertCsrf()`），异常直接穿到
 *   统一错误层，「校验失败 ⇒ 仍然写了一半」这种形态在结构上不可能出现。
 *
 * ## 为什么非 HttpOnly 不削弱安全性
 *
 * 双提交的威胁模型是**跨站请求伪造**，不是 XSS：攻击者的页面读不到受害者域的 cookie
 * （同源策略），因此无法把正确令牌塞进表单。若攻击者已经能在本域执行 JS（XSS），
 * 会话 cookie 虽被 `HttpOnly` 保住，但**任何**同源读取都能拿 CSRF 令牌——这也正是我们
 * 不让 CSRF 令牌承担会话职责的原因：它只是一个「同源可见性」证明。
 *
 * ## 匿名 GET 也发令牌
 *
 * 登录 / 注册 / 找回密码三个表单是**匿名**的，必须先拿到令牌才能提交。于是：
 * · 任何 `GET` 在没有 cookie 时**就发一枚**（`csrfPlugin` 的 `onRequest`）；
 * · **不为匿名表单创建 `web_session`** —— CSRF 令牌与会话完全解耦（两枚 cookie 各自独立，
 *   一枚是「你在本域内」的证明，一枚是「你是谁」的证明）。
 */

/** CSRF cookie 名（与会话 cookie `corum_session` 并列、互不替代）。 */
export const CSRF_COOKIE_NAME = 'corum_csrf'

/** 表单 hidden 字段名（api.md §5.5 约定）。 */
export const CSRF_FIELD_NAME = '_csrf'

/** 非表单场景（fetch/XHR）的请求头名。 */
export const CSRF_HEADER_NAME = 'x-csrf-token'

/** 校验失败的错误码（`403`；桌面侧/模板按码分支）。 */
export const CSRF_ERROR_CODE = 'csrf_failed'

/** 令牌随机字节数（32B ⇒ base64url 43 字符，与 refresh/session 同档熵）。 */
export const CSRF_TOKEN_BYTES = 32

/** cookie 寿命（秒）：与网页会话同档 12h，但**不随会话续期**（令牌可独立轮换）。 */
export const CSRF_COOKIE_MAX_AGE_SECONDS = 12 * 60 * 60

/** 令牌形状（我们自己签发的 base64url；脏值不拿去比较也不拿去回写）。 */
const CSRF_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/

/** 造一枚新令牌（32B CSPRNG → base64url）。 */
export function createCsrfToken(): string {
  return randomBytes(CSRF_TOKEN_BYTES).toString('base64url')
}

/**
 * `Set-Cookie` 原文（**唯一构造点**；与 `src/http/web-session.ts` 的会话 cookie 刻意不共用
 * 构造器 —— 那里的 `HttpOnly` 是硬要求，这里的「不能带 HttpOnly」同样是硬要求）。
 */
export function buildCsrfCookie(token: string): string {
  return [
    `${CSRF_COOKIE_NAME}=${token}`,
    'Path=/',
    `Max-Age=${CSRF_COOKIE_MAX_AGE_SECONDS}`,
    'Secure',
    'SameSite=Lax',
  ].join('; ')
}

/** 清 CSRF cookie（登出时一并清，避免登出后旧令牌还能用一个窗口）。 */
export function buildCsrfClearCookie(): string {
  return [
    `${CSRF_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'Secure',
    'SameSite=Lax',
  ].join('; ')
}

/**
 * 常量时间比较（长度不同 ⇒ 直接 `false`；长度是公开信息，不构成泄露面）。
 *
 * 为什么不用 `a === b`：字符串比较在第一个不同字节返回，攻击者可以用响应时间逐字节
 * 探出令牌（一次几万次请求的统计攻击）。`timingSafeEqual` 要求等长参数，故先比长度。
 */
export function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** 本请求的 CSRF 令牌（`WeakMap`：请求结束即回收）。 */
const requestTokens = new WeakMap<FastifyRequest, string>()

/**
 * 本请求是否已经过 `csrfPlugin`（装配顺序的可执行判据）。
 *
 * 不用「`requestTokens` 里有没有值」判断：那会把「装配错了」与「值恰好是空串」混在一起。
 */
const preparedRequests = new WeakSet<FastifyRequest>()

/**
 * 当前请求的令牌（路由渲染表单时填进 hidden 字段）。
 *
 * ## 没有令牌 ⇒ **抛**（装配错误，fail-loud）
 *
 * 上一版在缺失时**现造一枚**返回，注释写着「下一次 `assertCsrf()` 会因为 cookie 里没有它
 * 而失败」。那是一个**假可用值**：令牌没有进 `Set-Cookie`，浏览器不会带着它回来，于是
 * 用户看到的是一条「表单提交总是 403」的幽灵故障 —— 而日志里一切正常（页面 200）。
 *
 * 现在的判据：模板渲染要求 `csrfPlugin` 已经在本请求上跑过。没跑过就说明**装配顺序错了**
 * （插件没有装在根实例、或装在了路由之后），那是启动期就该炸的错，不是请求期的正常分支。
 * 抛普通 `Error`（不是 `ApiError`）：这是服务端 bug，不是客户端能修的 4xx，
 * 统一错误层会把它记成 500 并把原因写进日志。
 */
export function getCsrfToken(request: FastifyRequest): string {
  const token = requestTokens.get(request)
  if (token === undefined || !preparedRequests.has(request)) {
    throw new Error(
      [
        'getCsrfToken(): 本请求上没有 CSRF 令牌 —— 装配顺序错了。',
        '`csrfPlugin`（`installCsrf(app)`）必须装在**根实例**上、且在业务路由注册**之前**：',
        '根实例的 onRequest 钩子只继承给它之后注册的上下文。',
        '现造一枚令牌回填是错的：它不在 cookie 里，浏览器永远不会带回来（症状是表单永远 403）。',
      ].join(' '),
    )
  }
  return token
}

/** 读取 cookie 里的令牌（不走 `src/http/web-session.ts` 的读取器：两枚 cookie 各自独立）。 */
function readCsrfCookie(request: FastifyRequest): string | undefined {
  const header = request.headers.cookie
  if (typeof header !== 'string' || header.trim() === '') return undefined
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    if (part.slice(0, index).trim() !== CSRF_COOKIE_NAME) continue
    const value = part.slice(index + 1).trim()
    return CSRF_TOKEN_PATTERN.test(value) ? value : undefined
  }
  return undefined
}

/**
 * 从请求里取**被提交**的令牌：优先 `X-CSRF-Token` 头，其次 body 的 `_csrf` 字段
 * （表单）或 `csrfToken`（JSON 便捷形态）。
 *
 * 只认这三位（不再看 query：令牌进 URL 会进访问日志与 Referer，等于自己泄露攻击面）。
 */
export function readSubmittedCsrf(request: FastifyRequest): string | undefined {
  const header = request.headers[CSRF_HEADER_NAME]
  if (typeof header === 'string' && header.trim() !== '') return header.trim()
  const body = readRawBody(request)
  if (body !== null && typeof body === 'object') {
    const record = body as Record<string, unknown>
    const fromField = record[CSRF_FIELD_NAME] ?? record.csrfToken
    if (typeof fromField === 'string' && fromField !== '') return fromField
    // multipart 解析出的部件也带字段（avatar 上传即属「状态变更」）
    const parts = record.parts
    if (parts !== null && typeof parts === 'object') {
      const nested = (parts as Record<string, unknown>)[CSRF_FIELD_NAME]
      if (typeof nested === 'string' && nested !== '') return nested
    }
  }
  return undefined
}

/**
 * 校验（**所有状态变更的网页表单/form-POST 必须调**；建议放在 `preHandler`）。
 *
 * 失败一律 `403 csrf_failed`。`details.reason` 区分「没带令牌」与「令牌不匹配」，
 * 便于模板提示；**不回显任何一方的值**（不回显 cookie，也不回显提交值）。
 */
export function assertCsrf(request: FastifyRequest): void {
  const cookieToken = readCsrfCookie(request)
  const submitted = readSubmittedCsrf(request)
  if (cookieToken === undefined) {
    throw createApiError(403, CSRF_ERROR_CODE, '缺少 CSRF 令牌 cookie，请刷新页面后重试', { reason: 'missing_cookie' })
  }
  if (submitted === undefined) {
    throw createApiError(403, CSRF_ERROR_CODE, '缺少 CSRF 令牌（表单字段 _csrf 或请求头 X-CSRF-Token）', { reason: 'missing_token' })
  }
  if (!constantTimeEquals(cookieToken, submitted)) {
    throw createApiError(403, CSRF_ERROR_CODE, 'CSRF 令牌不匹配，请刷新页面后重试', { reason: 'mismatch' })
  }
}

/**
 * 装 CSRF 令牌下发（Fastify 插件形态：**导出、不自己挂 app**）。
 *
 * 接线（网页面 / `/admin` / device 批准页 worker 负责）：
 * ```ts
 * await app.register(csrfPlugin)
 * // 渲染表单：<input type="hidden" name="_csrf" value="${getCsrfToken(request)}">
 * // 处理 POST：app.post('/login', { preHandler: async (req) => assertCsrf(req) }, handler)
 * ```
 *
 * 行为：`onRequest` 读 cookie；有则复用（**不轮换** —— 每请求换令牌会让多标签页表单互毁），
 * 无则新造一枚并**在响应里下发**。注意这里**不创建 `web_session`**（匿名表单不需要会话）。
 */
export function csrfPlugin(
  app: FastifyInstance,
  _options: unknown,
  done: (error?: Error) => void,
): void {
  void _options
  app.addHook('onRequest', async (request, reply) => {
    preparedRequests.add(request)
    const existing = readCsrfCookie(request)
    if (existing !== undefined) {
      requestTokens.set(request, existing)
      return
    }
    const fresh = createCsrfToken()
    requestTokens.set(request, fresh)
    // 追加（不是覆盖）：同一个响应上可能还有 `corum_session`（登录/续期/登出）
    appendSetCookie(reply, buildCsrfCookie(fresh))
  })
  done()
}

/**
 * 把 CSRF 令牌下发装到**根实例**（不加封装）——生产装配用这个，理由与
 * `installWebSession()` 完全相同（见 `src/http/web-session.ts`）：网页面 / `/admin` /
 * device 批准页分属不同 `app.register` 作用域，用 `register()` 装只会覆盖一个域。
 *
 * 顺序要求：在业务路由注册**之前**调用（根钩子只继承给它**之后**注册的上下文）。
 */
export function installCsrf(app: FastifyInstance): void {
  csrfPlugin(app, undefined, (error?: Error) => {
    if (error !== undefined) throw error
  })
}

/**
 * 便捷形态：把校验挂成一个可复用的 `preHandler`（路由声明处一行接入）。
 *
 * ```ts
 * app.post('/device/approve', { preHandler: csrfGuard }, handler)
 * ```
 */
export async function csrfGuard(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  void _reply
  assertCsrf(request)
}