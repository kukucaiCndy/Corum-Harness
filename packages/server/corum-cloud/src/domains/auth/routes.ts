import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'

import {
  CLOUD_API_PREFIX,
  changePasswordQuerySchema,
  changePasswordRequestSchema,
  emailResendRequestSchema,
  emailVerifyRequestSchema,
  emailVerifyResponseSchema,
  loginRequestSchema,
  loginResponseSchema,
  logoutRequestSchema,
  passwordForgotRequestSchema,
  passwordResetRequestSchema,
  refreshRequestSchema,
  registerRequestSchema,
  registerResponseSchema,
  sessionDeviceParamSchema,
  sessionsResponseSchema,
  tokenPairSchema,
  type Me,
} from '@corum/corum-cloud-contract'

import { apiErrors, createApiError } from '../../http/errors.js'
import { getActor } from '../../http/context.js'
import { clientIpOf, enforceRateLimit, type RateLimitBucket, type RateLimitKeys } from '../../http/rate-limit.js'
import { validateBody, validateParams, validateQuery } from '../../http/validate.js'
import { PLATFORM_HEADER, REFRESH_TOKEN_HEADER, createBearerGuard, readHeaderString } from './bearer.js'
import { changePassword } from './change-password.js'
import { AUTH_ERROR_CODES } from './codes.js'
import { resendEmailVerification, verifyEmailToken } from './email-verify.js'
import { login } from './login.js'
import { requestPasswordReset, resetPassword } from './password-reset.js'
import { registerUser } from './register.js'
import { rotateRefreshToken } from './rotate.js'
import { listSessions, logout, revokeDevice } from './sessions.js'
import type { AuthServices } from './services.js'

/**
 * `/api/v1/auth/**` + `/api/v1/me/password` 的路由装配（A‑a..A‑j、A‑r）。
 *
 * 三条纪律：
 *  1. **入参一律 zod（契约 schema）**：`validateBody/validateQuery/validateParams`
 *     （BE‑4 的统一 400 信封，`details.path` 指到字段）；
 *  2. **出参用契约 schema 复核后外发**（`parse()` 一次）：契约是双端唯一事实源，
 *     但「代码写对了」不该靠人眼 —— 形状漂移在这里当场 500（只在开发期可见），
 *     而不是让桌面侧按 `undefined` 分支；
 *  3. **鉴权是真货**：`requireBearer` 验签后把**真实 actor** 写进 `src/http/context.ts`。
 *     它注册在**路由插件内**，因此对根实例上的测试 fakeAuth 钩子是**后写者** ⇒
 *     「真鉴权赢」（test/helpers/app.ts 的夹具只兜底，见该文件头注释）。
 *  4. **每个端点都要过自己的桶**（SEC‑1）：`enforceRateLimit()` 在**业务写库之前**调用
 *     （放在入参 zod 之后：拿得到归一化后的 email 作账户维，又不让脏请求避开计数）。
 *     超限一律 `429 rate_limited` + `Retry-After`（由 `enforceRateLimit` 统一发）。
 *
 * ## 桶的分配（SEC‑1；桶名是**线上判据**，出现在 `error.details.bucket` 上）
 *
 * | 端点 | 桶 | 账户维取值 |
 * | --- | --- | --- |
 * | `POST /auth/login` | `login` | `body.email` |
 * | `POST /auth/register` | `register` | `body.email`（该桶只按 IP 计，账户维仅留痕） |
 * | `POST /auth/password/forgot` | `recover` | `body.email` |
 * | `POST /auth/password/reset` | `auth` | `body.token`（无邮箱可用；令牌是这次动作的主体） |
 * | `POST /auth/email/{verify,resend}` | `auth` | `body.token` / `body.email` |
 * | `POST /auth/refresh` | `refresh` | —（只按 IP） |
 * | `POST /auth/logout`、`GET/DELETE /auth/sessions*`、`POST /me/password` | `auth` | `actor.userId` |
 *
 * 未接的桶（`upload` / `device-code` / `device-poll` / `device-approve` / `search` /
 * `download` / `review`）留给 Step 3/4/5 的端点各自声明 —— 限流器的 API 已备齐
 * （`consume` / `peek` / `checkApproveGuard` / `recordApproveFailure/Success`），
 * 加上这里就是 12 个桶全部可用。
 *
 * 域层（`register/login/rotate/...`）不碰 Fastify：它们返回判别联合，本文件负责
 * 「结果 → 状态码 + 错误码」的映射。
 */

export interface RegisterAuthRoutesOptions {
  /** 认证域服务（`createAuthServices()` 的产物，由 `buildApp` 装配）。 */
  services: AuthServices
}

// `x-refresh-token` / `x-corum-platform` 两个头名与 `readHeaderString` 的定义搬到了
// `./bearer.ts`（与 Bearer 守卫同一处，避免「头名两份」）；这里转出保持既有 import 面。
export { PLATFORM_HEADER, REFRESH_TOKEN_HEADER }

const DEVICE_NAME_MAX_LENGTH = 120

/** 缺省设备名：取 `User-Agent` 前 120 字符（A‑d 的 `deviceName` 兜底，不编造型号）。 */
function deriveDeviceName(request: FastifyRequest): string {
  const ua = readHeaderString(request, 'user-agent')
  if (ua === null) return '未命名设备'
  return ua.slice(0, DEVICE_NAME_MAX_LENGTH)
}

/** 缺省平台：客户端自报头优先，否则 `unknown`（**不猜**，猜错的平台会误导 F‑3 的批准页）。 */
function derivePlatform(request: FastifyRequest): string {
  return readHeaderString(request, PLATFORM_HEADER) ?? 'unknown'
}

export const registerAuthRoutes: FastifyPluginAsync<RegisterAuthRoutesOptions> = async (
  app,
  options,
) => {
  const { services } = options

  // 启动期把密钥导入跑通：PEM 坏了在 boot 阶段炸，而不是第一枚 token 签发时才炸
  app.addHook('onReady', async () => {
    await services.tokens.ready()
  })

  /**
   * Bearer 鉴权（**实现在 `./bearer.ts` 的唯一一份**；失败分两档 AUTH‑3⑤：
   * 过期 ⇒ `401 token_expired`、非法 ⇒ `401 token_invalid`）。
   *
   * 其它域（资料 / 市场 / 审核 / admin）用的是**同一个** `createBearerGuard()` ——
   * 这些路由插件与 `auth/**` 不是同一个作用域，`preHandler` 不会互相继承，
   * 所以每条 Bearer 路由各自挂一次，但校验逻辑与错误码口径只有一份。
   */
  const requireBearer = createBearerGuard(services.tokens)

  /**
   * 计数一次本请求所属的桶；超限 ⇒ `429 rate_limited` + `Retry-After`（统一出口）。
   *
   * `account` 传**已归一化**的账户标识（邮箱小写、令牌原样、或 `actor.userId`）。
   * 省略它只对**只按 IP 计**的桶（`register` / `refresh`）成立；对声明了账户维的桶
   * 省略会让 `RateLimitKeysError` 当场抛出 —— 这是刻意的：静默跳过一维等于把锁拆掉。
   */
  function limitOrThrow(
    request: FastifyRequest,
    reply: FastifyReply,
    bucket: RateLimitBucket,
    account?: string | null,
  ): void {
    const keys: RateLimitKeys =
      account === undefined || account === null || account.trim() === ''
        ? { ip: clientIpOf(request) }
        : { ip: clientIpOf(request), account: account.trim() }
    enforceRateLimit(reply, services.rateLimiter, { bucket, keys })
  }

  // ── A‑a 注册 ────────────────────────────────────────────────────────────────
  app.post('/auth/register', async (request, reply) => {
    const body = validateBody(request, registerRequestSchema)
    limitOrThrow(request, reply, 'register', body.email.trim().toLowerCase())
    const result = await registerUser(services, {
      email: body.email,
      password: body.password,
      displayName: body.displayName,
      ip: request.ip,
    })
    return reply.code(200).send(registerResponseSchema.parse({ userId: result.userId }))
  })

  // ── A‑b 邮箱验证（公开；单次消费）───────────────────────────────────────────
  app.post('/auth/email/verify', async (request, reply) => {
    const body = validateBody(request, emailVerifyRequestSchema)
    limitOrThrow(request, reply, 'auth', body.token)
    await verifyEmailToken(services, body.token)
    return emailVerifyResponseSchema.parse({ ok: true })
  })

  // ── A‑c 重发验证信（公开；**202 且响应体逐字相同**，请求路径只入队）────────────
  app.post('/auth/email/resend', async (request, reply) => {
    const body = validateBody(request, emailResendRequestSchema)
    limitOrThrow(request, reply, 'auth', body.email.trim().toLowerCase())
    await resendEmailVerification(services, body.email.trim().toLowerCase(), request.ip)
    // 空体：存在/不存在邮箱两条分支的响应在字节层面完全一致（防枚举判据）
    return reply.code(202).send()
  })

  // ── A‑d 登录 ────────────────────────────────────────────────────────────────
  app.post('/auth/login', async (request, reply) => {
    const body = validateBody(request, loginRequestSchema)
    // **在验密之前计数**：爆破的成本必须落在 attacker 那一侧（放到 login() 之后等于
    // 每次尝试都先跑一次 argon2id 校验，反而把 DoS 面留给了自己）。
    limitOrThrow(request, reply, 'login', body.email.trim().toLowerCase())
    const result = await login(services, {
      email: body.email,
      password: body.password,
      deviceName: body.deviceName ?? deriveDeviceName(request),
      platform: body.platform ?? derivePlatform(request),
      ip: request.ip,
    })
    return loginResponseSchema.parse({
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      accessExpiresIn: result.accessExpiresIn,
      user: result.user as Me,
      deviceId: result.deviceId,
    })
  })

  // ── A‑e 刷新（无需 Bearer；body 或 `x-refresh-token` 头）────────────────────
  app.post('/auth/refresh', async (request, reply) => {
    // `refresh` 桶只按 IP 计（dimensions: ['ip']）：账户维在这里没有稳定取值
    // （令牌本身就是待判定的东西），且轮换风暴的形态一律是「同一个出口 IP」。
    limitOrThrow(request, reply, 'refresh')
    const headerToken = readHeaderString(request, REFRESH_TOKEN_HEADER)
    const refreshToken = headerToken ?? validateBody(request, refreshRequestSchema).refreshToken
    const result = await rotateRefreshToken(services, refreshToken, request.ip)
    switch (result.kind) {
      case 'ok':
        return tokenPairSchema.parse({
          accessToken: result.accessToken,
          refreshToken: result.refreshToken,
        })
      case 'reuse_detected':
        // 该设备全部 refresh 已吊销 + 已审计（域层在事务内做完，这里只映射状态码）
        throw createApiError(
          401,
          AUTH_ERROR_CODES.refreshReuseDetected,
          '该会话已被判定为凭据泄露并全部吊销，请重新登录',
        )
      case 'expired':
        throw createApiError(401, AUTH_ERROR_CODES.tokenExpired, '刷新令牌已过期')
      case 'device_revoked':
        throw createApiError(401, AUTH_ERROR_CODES.tokenInvalid, '该设备的会话已被撤销，请重新登录')
      case 'account_banned':
        throw createApiError(403, AUTH_ERROR_CODES.accountBanned, '该账号已被封禁')
      case 'invalid':
        throw createApiError(401, AUTH_ERROR_CODES.tokenInvalid, '刷新令牌无效')
      default: {
        const exhaustive: never = result
        throw new Error(`refresh: 未知结果 ${String(exhaustive)}`)
      }
    }
  })

  // ── A‑f 登出（Bearer；单设备或全部设备）────────────────────────────────────
  app.post('/auth/logout', { preHandler: requireBearer }, async (request, reply) => {
    const actor = getActor(request)
    if (actor === null) throw apiErrors.unauthorized('缺少访问令牌')
    limitOrThrow(request, reply, 'auth', actor.userId)
    const rawBody = request.body
    const body =
      rawBody === undefined || rawBody === null || typeof rawBody !== 'object'
        ? {}
        : validateBody(request, logoutRequestSchema)
    await logout(services, actor, body)
    return reply.code(204).send()
  })

  // ── A‑g 会话列表（Bearer）──────────────────────────────────────────────────
  app.get('/auth/sessions', { preHandler: requireBearer }, async (request, reply) => {
    const actor = getActor(request)
    if (actor === null) throw apiErrors.unauthorized('缺少访问令牌')
    limitOrThrow(request, reply, 'auth', actor.userId)
    const sessions = await listSessions(services, actor.userId, actor.deviceId)
    return sessionsResponseSchema.parse(sessions)
  })

  // ── A‑h 撤销单设备（Bearer）────────────────────────────────────────────────
  app.delete('/auth/sessions/:deviceId', { preHandler: requireBearer }, async (request, reply) => {
    const actor = getActor(request)
    if (actor === null) throw apiErrors.unauthorized('缺少访问令牌')
    limitOrThrow(request, reply, 'auth', actor.userId)
    const params = validateParams(request, sessionDeviceParamSchema)
    await revokeDevice(services, { userId: actor.userId, deviceId: params.deviceId })
    return reply.code(204).send()
  })

  // ── A‑i 找回密码（公开；**202 且响应体逐字相同**）──────────────────────────
  app.post('/auth/password/forgot', async (request, reply) => {
    const body = validateBody(request, passwordForgotRequestSchema)
    limitOrThrow(request, reply, 'recover', body.email.trim().toLowerCase())
    await requestPasswordReset(services, body.email, request.ip)
    return reply.code(202).send()
  })

  // ── A‑j 重置密码（公开；204，吊销该用户全部 refresh）────────────────────────
  app.post('/auth/password/reset', async (request, reply) => {
    const body = validateBody(request, passwordResetRequestSchema)
    limitOrThrow(request, reply, 'auth', body.token)
    await resetPassword(services, {
      token: body.token,
      newPassword: body.newPassword,
      ip: request.ip,
    })
    return reply.code(204).send()
  })

  // ── A‑r 已登录改密（Bearer；204，吊销全部 refresh + audit password.changed）──
  app.post('/me/password', { preHandler: requireBearer }, async (request, reply) => {
    const actor = getActor(request)
    if (actor === null) throw apiErrors.unauthorized('缺少访问令牌')
    limitOrThrow(request, reply, 'auth', actor.userId)
    // `?reauth=1` 的入参形状先校验（P0 不实现 provider 挑战，见 change-password.ts）
    validateQuery(request, changePasswordQuerySchema)
    const body = validateBody(request, changePasswordRequestSchema)
    await changePassword(services, {
      userId: actor.userId,
      oldPassword: body.oldPassword,
      newPassword: body.newPassword,
      ip: request.ip,
    })
    return reply.code(204).send()
  })
}

/** 路由前缀（与 `CLOUD_API_PREFIX` 同一常量；导出便于测试与文档对账）。 */
export const AUTH_ROUTES_PREFIX = CLOUD_API_PREFIX
