import type { FastifyPluginAsync, FastifyRequest } from 'fastify'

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
import { getActor, normalizeActor, setActor } from '../../http/context.js'
import { validateBody, validateParams, validateQuery } from '../../http/validate.js'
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
 *
 * 域层（`register/login/rotate/...`）不碰 Fastify：它们返回判别联合，本文件负责
 * 「结果 → 状态码 + 错误码」的映射。
 */

export interface RegisterAuthRoutesOptions {
  /** 认证域服务（`createAuthServices()` 的产物，由 `buildApp` 装配）。 */
  services: AuthServices
}

/** `x-refresh-token` 头（api.md A‑e：refresh 也可从 body 之外的 header 给）。 */
export const REFRESH_TOKEN_HEADER = 'x-refresh-token'

/** `x-corum-platform` 头（客户端自报平台；A‑d 的 `platform` 缺省兜底）。 */
export const PLATFORM_HEADER = 'x-corum-platform'

const DEVICE_NAME_MAX_LENGTH = 120

function readHeaderString(request: FastifyRequest, name: string): string | null {
  const raw = request.headers[name]
  const value = Array.isArray(raw) ? raw[0] : raw
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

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
   * Bearer 鉴权。失败分两档（AUTH‑3⑤）：
   *  · 过期 ⇒ `401 token_expired`（桌面静默刷新）
   *  · 非法 ⇒ `401 token_invalid`（桌面登出并提示重新登录）
   */
  const requireBearer = async (request: FastifyRequest): Promise<void> => {
    const header = request.headers.authorization
    if (typeof header !== 'string' || !header.toLowerCase().startsWith('bearer ')) {
      throw apiErrors.unauthorized('缺少访问令牌')
    }
    const token = header.slice('Bearer '.length).trim()
    if (token === '') throw apiErrors.unauthorized('缺少访问令牌')
    const verified = await services.tokens.verify(token)
    if (!verified.ok) {
      throw verified.reason === 'expired'
        ? createApiError(401, AUTH_ERROR_CODES.tokenExpired, '访问令牌已过期')
        : createApiError(401, AUTH_ERROR_CODES.tokenInvalid, '访问令牌无效')
    }
    const claims = verified.claims
    // **真实 actor 写入 http/context**：后续域只需 `requireActor()`
    setActor(
      request,
      normalizeActor({
        userId: claims.sub,
        role: claims.role,
        via: 'bearer',
        deviceId: claims.deviceId,
      }),
    )
  }

  // ── A‑a 注册 ────────────────────────────────────────────────────────────────
  app.post('/auth/register', async (request, reply) => {
    const body = validateBody(request, registerRequestSchema)
    const result = await registerUser(services, {
      email: body.email,
      password: body.password,
      displayName: body.displayName,
      ip: request.ip,
    })
    return reply.code(200).send(registerResponseSchema.parse({ userId: result.userId }))
  })

  // ── A‑b 邮箱验证（公开；单次消费）───────────────────────────────────────────
  app.post('/auth/email/verify', async (request) => {
    const body = validateBody(request, emailVerifyRequestSchema)
    await verifyEmailToken(services, body.token)
    return emailVerifyResponseSchema.parse({ ok: true })
  })

  // ── A‑c 重发验证信（公开；**202 且响应体逐字相同**，请求路径只入队）────────────
  app.post('/auth/email/resend', async (request, reply) => {
    const body = validateBody(request, emailResendRequestSchema)
    await resendEmailVerification(services, body.email.trim().toLowerCase(), request.ip)
    // 空体：存在/不存在邮箱两条分支的响应在字节层面完全一致（防枚举判据）
    return reply.code(202).send()
  })

  // ── A‑d 登录 ────────────────────────────────────────────────────────────────
  app.post('/auth/login', async (request) => {
    const body = validateBody(request, loginRequestSchema)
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
  app.post('/auth/refresh', async (request) => {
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
    const rawBody = request.body
    const body =
      rawBody === undefined || rawBody === null || typeof rawBody !== 'object'
        ? {}
        : validateBody(request, logoutRequestSchema)
    await logout(services, actor, body)
    return reply.code(204).send()
  })

  // ── A‑g 会话列表（Bearer）──────────────────────────────────────────────────
  app.get('/auth/sessions', { preHandler: requireBearer }, async (request) => {
    const actor = getActor(request)
    if (actor === null) throw apiErrors.unauthorized('缺少访问令牌')
    const sessions = await listSessions(services, actor.userId, actor.deviceId)
    return sessionsResponseSchema.parse(sessions)
  })

  // ── A‑h 撤销单设备（Bearer）────────────────────────────────────────────────
  app.delete('/auth/sessions/:deviceId', { preHandler: requireBearer }, async (request, reply) => {
    const actor = getActor(request)
    if (actor === null) throw apiErrors.unauthorized('缺少访问令牌')
    const params = validateParams(request, sessionDeviceParamSchema)
    await revokeDevice(services, { userId: actor.userId, deviceId: params.deviceId })
    return reply.code(204).send()
  })

  // ── A‑i 找回密码（公开；**202 且响应体逐字相同**）──────────────────────────
  app.post('/auth/password/forgot', async (request, reply) => {
    const body = validateBody(request, passwordForgotRequestSchema)
    await requestPasswordReset(services, body.email, request.ip)
    return reply.code(202).send()
  })

  // ── A‑j 重置密码（公开；204，吊销该用户全部 refresh）────────────────────────
  app.post('/auth/password/reset', async (request, reply) => {
    const body = validateBody(request, passwordResetRequestSchema)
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
