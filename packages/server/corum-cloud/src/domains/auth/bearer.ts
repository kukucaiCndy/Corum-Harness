import type { FastifyRequest } from 'fastify'

import { normalizeActor, setActor } from '../../http/context.js'
import { apiErrors, createApiError } from '../../http/errors.js'
import { AUTH_ERROR_CODES } from './codes.js'
import type { TokenService } from './jwt.js'

/**
 * Bearer 鉴权的**唯一实现**（access token ⇒ actor）。
 *
 * ## 为什么抽成独立模块
 *
 * Step 2 之前 `<域>/**` 与 `auth/**` 是两套路由插件，而 Bearer 校验只写在 auth 那个插件里
 * （作为 `preHandler: requireBearer`）。于是 `/api/v1/me`（PROF‑1/2）与将来的
 * `/api/v1/plugins/**`、`/api/v1/admin/**` 里 `requireBearerActor(request)` 拿到的
 * `actor` 恒为 `null` ⇒ **永远是 401**，而错误码还是 `unauthorized`（不是 `token_expired`），
 * 桌面侧据此会直接登出而不是静默刷新。
 *
 * 把「验签 + 写 actor + 分档错误码」收成这一处，各域只需要：
 * ```ts
 * const bearerGuard = createBearerGuard(services.tokens)     // 装配期一次
 * app.get('/me', { preHandler: bearerGuard }, handler)        // 每条 Bearer 路由挂一次
 * ```
 * 好处是**错误码口径**只有一份（AUTH‑3⑤ 的 `token_expired` / `token_invalid` 分档）：
 * 复制粘贴的第二份实现迟早会把 `expired` 折成 `invalid`，而那一改会让桌面每次都弹登录。
 *
 * ## 分档（AUTH‑3⑤）
 *
 * · 没带 / 空 token ⇒ `401 unauthorized`（这是「未认证」，不是「令牌坏了」）；
 * · 过期 ⇒ `401 token_expired`（桌面**静默刷新**）；
 * · 其它非法（签名/iss/aud/kid）⇒ `401 token_invalid`（桌面登出并提示重新登录）。
 *
 * 只在**验签成功**时写 actor（`via: 'bearer'`）；失败一律抛，不留下半认证状态。
 */
export function createBearerGuard(
  tokens: TokenService,
): (request: FastifyRequest) => Promise<void> {
  return async function bearerGuard(request: FastifyRequest): Promise<void> {
    const header = request.headers.authorization
    if (typeof header !== 'string' || !header.toLowerCase().startsWith('bearer ')) {
      throw apiErrors.unauthorized('缺少访问令牌')
    }
    const token = header.slice('Bearer '.length).trim()
    if (token === '') throw apiErrors.unauthorized('缺少访问令牌')

    const verified = await tokens.verify(token)
    if (!verified.ok) {
      throw verified.reason === 'expired'
        ? createApiError(401, AUTH_ERROR_CODES.tokenExpired, '访问令牌已过期')
        : createApiError(401, AUTH_ERROR_CODES.tokenInvalid, '访问令牌无效')
    }
    const claims = verified.claims
    // **真实 actor 写入 http/context**：后续域只需 `requireActor()` / `requireBearerActor()`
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
}

/** `x-corum-platform` 头（客户端自报平台）。 */
export const PLATFORM_HEADER = 'x-corum-platform'

/** `x-refresh-token` 头（api.md A‑e：refresh 也可从 body 之外的 header 给）。 */
export const REFRESH_TOKEN_HEADER = 'x-refresh-token'

/** 读一个请求头成去空白字符串（数组取第一个；空 ⇒ `null`）。 */
export function readHeaderString(request: FastifyRequest, name: string): string | null {
  const raw = request.headers[name]
  const value = Array.isArray(raw) ? raw[0] : raw
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}