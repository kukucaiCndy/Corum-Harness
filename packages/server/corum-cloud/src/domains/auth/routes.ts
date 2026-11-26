import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'

import {
  CLOUD_API_PREFIX,
  cancelDeletionResponseSchema,
  changePasswordQuerySchema,
  changePasswordRequestSchema,
  deleteAccountRequestSchema,
  deleteAccountResponseSchema,
  deviceCodeRequestSchema,
  deviceCodeResponseSchema,
  deviceTokenRequestSchema,
  deviceTokenResponseSchema,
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
import {
  cancelAccountDeletion,
  requestAccountDeletion,
  toDeleteAccountResponse,
} from './deletion.js'
import { DEVICE_TOKEN_ERROR_CODES, pollDeviceToken, requestDeviceCode } from './device-code.js'
import { resendEmailVerification, verifyEmailToken } from './email-verify.js'
import { login } from './login.js'
import { requestPasswordReset, resetPassword } from './password-reset.js'
import { registerUser } from './register.js'
import { rotateRefreshToken } from './rotate.js'
import { listSessions, logout, revokeDevice } from './sessions.js'
import type { AuthServices } from './services.js'

/**
 * `/api/v1/auth/**` + `/api/v1/me/password` 的路由装配（A‑a..A‑j、A‑m/A‑n、A‑p、A‑r）。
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
 * | `POST /auth/device/code`（A‑m） | `device-code` | —（只按 IP） |
 * | `POST /auth/device/token`（A‑n） | `device-poll` | —（只按 IP；`slow_down` 是另一层，见 `device-code.ts`） |
 *
 * `/device/approve`（A‑o，网页面）的 `device-approve` 桶由 `src/web/device/routes.ts` 消费 ——
 * 它同时还要过 IP + 会话 + userCode 的**失败冷却**（F‑3）。
 *
 * 未接的桶（`upload` / `search` / `download` / `review`）留给 Step 4/5 的端点各自声明 ——
 * 限流器的 API 已备齐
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

  // ── A‑m 申请设备码（公开；IP `device-code` 桶）──────────────────────────────
  //
  // 公开但**不免费**：`device-code` 桶按 IP 计（10/600s）。理由是这条端点每调用一次就
  // 会在 `device_codes` 里多一行，并且它给出一个人读短码 —— 没有桶的话「刷满票表」与
  // 「提高猜码命中率」是同一个动作。
  app.post('/auth/device/code', async (request, reply) => {
    const body = validateBody(request, deviceCodeRequestSchema)
    limitOrThrow(request, reply, 'device-code')
    const issued = await requestDeviceCode(services, {
      clientId: body.clientId,
      deviceName: body.deviceName,
      platform: body.platform,
    })
    return deviceCodeResponseSchema.parse({
      deviceCode: issued.deviceCode,
      userCode: issued.userCode,
      verificationUri: issued.verificationUri,
      verificationUriComplete: issued.verificationUriComplete,
      expiresIn: issued.expiresIn,
      interval: issued.interval,
    })
  })

  // ── A‑n 轮询兑换（公开；**独立** `device-poll` 桶）───────────────────────────
  //
  // 四种非致命失败落在**统一信封的 `error.code`** 上（api.md A‑n 注：不采用 RFC 8628 的
  // 顶层 `error` 字符串 —— 两种形状并存会让桌面侧出现双分支）。
  //
  // `device-poll`（120/5min/IP 的硬上限）与 `slow_down`（协议退避）是两件事：前者在本
  // 函数外由桶挡住「炸库」，后者由域层的 `interval_s` / `last_polled_at` 判定（AUTH‑7③）。
  app.post('/auth/device/token', async (request, reply) => {
    const body = validateBody(request, deviceTokenRequestSchema)
    // `device-poll` 桶只按 IP 计（dimensions: ['ip']）：票本身不是「账户」，且这一端点
    // 唯一的滥用形态就是同一个出口 IP 高频轮询。
    limitOrThrow(request, reply, 'device-poll')
    const result = await pollDeviceToken(services, { deviceCode: body.deviceCode })
    switch (result.kind) {
      case 'ok':
        return deviceTokenResponseSchema.parse({
          accessToken: result.accessToken,
          refreshToken: result.refreshToken,
          user: result.user,
        })
      case 'authorization_pending':
        throw createApiError(
          400,
          DEVICE_TOKEN_ERROR_CODES.authorizationPending,
          '授权尚未完成，请继续按 interval 轮询',
        )
      case 'slow_down':
        // `interval` 放 `details`：信封形状不变（失败永远只有一种形状），而客户端读得到
        // 「服务端记下的新间隔」（基准 +5、上限 60，且已持久到 `device_codes.interval_s`）。
        throw createApiError(
          400,
          DEVICE_TOKEN_ERROR_CODES.slowDown,
          '轮询过快，请按返回的 interval 降低频率',
          { interval: result.interval },
        )
      case 'expired_token':
        throw createApiError(
          400,
          DEVICE_TOKEN_ERROR_CODES.expiredToken,
          '设备码无效、已过期或已兑换，请重新发起设备登录',
        )
      case 'access_denied':
        throw createApiError(400, DEVICE_TOKEN_ERROR_CODES.accessDenied, '这次设备登录已被拒绝')
      default: {
        const exhaustive: never = result
        throw new Error(`device/token: 未知结果 ${String(exhaustive)}`)
      }
    }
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

  // ── A‑p 注销（Bearer；202，冷静期 + 到期匿名化）──────────────────────────────
  //
  // 请求体是 `{password?, reason?}`。**`DELETE` 也允许空体**：契约里 `password` 是 optional
  // （给 OAuth-only 账户），所以「没有 body」必须与「body 里没有 password」走同一条判定，
  // 否则同一个请求会因为客户端有没有发 `{}` 而分成 400 与 401 两种结果。
  app.delete('/account', { preHandler: requireBearer }, async (request, reply) => {
    const actor = getActor(request)
    if (actor === null) throw apiErrors.unauthorized('缺少访问令牌')
    limitOrThrow(request, reply, 'auth', actor.userId)
    const rawBody = request.body
    const body =
      rawBody === undefined || rawBody === null || typeof rawBody !== 'object'
        ? {}
        : validateBody(request, deleteAccountRequestSchema)
    const result = await requestAccountDeletion(services, {
      userId: actor.userId,
      password: body.password,
      reason: body.reason,
      ip: request.ip,
    })
    // 202（不是 200）：注销**受理**了，但用户在冷静期结束前仍可撤销，数据尚未匿名化
    return reply.code(202).send(deleteAccountResponseSchema.parse(toDeleteAccountResponse(result)))
  })

  // ── A‑q 撤销注销（Bearer；200，冷静期内可撤销）────────────────────────────────
  app.post('/account/cancel-deletion', { preHandler: requireBearer }, async (request, reply) => {
    const actor = getActor(request)
    if (actor === null) throw apiErrors.unauthorized('缺少访问令牌')
    limitOrThrow(request, reply, 'auth', actor.userId)
    // 无入参：撤销的**主体**就是 token 所属账户，让它接受 body 只会多出一个可被曲解的字段
    await cancelAccountDeletion(services, { userId: actor.userId, ip: request.ip })
    return cancelDeletionResponseSchema.parse({ status: 'active', deletionScheduledAt: null })
  })
}

/** 路由前缀（与 `CLOUD_API_PREFIX` 同一常量；导出便于测试与文档对账）。 */
export const AUTH_ROUTES_PREFIX = CLOUD_API_PREFIX
