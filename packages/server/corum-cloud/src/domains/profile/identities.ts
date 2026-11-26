import { and, asc, eq, isNotNull } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import {
  CLOUD_ERROR_LAST_LOGIN_METHOD,
  identityProviderParamSchema,
  identitiesResponseSchema,
  type UserIdentity,
} from '@corum/corum-cloud-contract'

import type { CorumCloudDb } from '../../db/client.js'
import { userIdentities, users } from '../../db/schema.js'
import { apiErrors, createApiError } from '../../http/errors.js'
import { clientIpOf, enforceRateLimit, type RateLimiter } from '../../http/rate-limit.js'
import { requireBearerActor } from '../../http/web-session.js'
import { validateParams } from '../../http/validate.js'
import { writeAudit } from '../auth/audit.js'
import type { Clock } from '../auth/clock.js'

/**
 * B‑d `GET /me/identities` / B‑e `DELETE /me/identities/:provider`（PROF‑3）。
 *
 * 事实源：`reference/api.md` §5.3 B‑d / B‑e + `steps/step-03-device-code-deletion.md`
 * PROF‑3①–⑤ + `reference/data-model.md` §6.1 `user_identities`。
 *
 * ## P0 的真实能力面（先读，别把空态当 bug）
 *
 * P0 的登录方式只有邮箱密码（AUTH‑2）与 device-code（AUTH‑7）——**没有 OAuth**
 * （AUTH‑5 随 E‑2 移 P1‑16）。因此 `user_identities` 在 P0 里**恒为空**：
 * B‑d 返回 `[]`、B‑e 永远走「该账户未绑定该 provider ⇒ 404」。本模块的作用是让
 * **端点形态、错误码、审计**先落地并被用例钉住，P1‑16 接上真实 provider 时只换数据源。
 *
 * ## 三条判据（就是下面的代码）
 *
 * ① **列出自有身份**：只按 `user_id` 过滤（跨账户不可见），按 `linked_at` 升序稳定排序；
 * ② **最后一个可用登录方式不可解绑** ⇒ `409 last_login_method`。判据不是「身份数 = 1」，
 *    而是「解绑后是否还剩**任何**可用登录方式」：`password_hash IS NOT NULL` 的账户
 *    解绑任何身份都安全（邮箱密码还在）；无密码账户解绑最后一个身份才 409。
 *    P0 的落点是「无密码 + 无身份」，但判据写成通式，P1‑16 不需要改这一行；
 * ③ **只有真实解绑才写审计**：404 / 409 两条拒绝分支**一行审计都不写** —— 审计里出现
 *    `identity.unlinked` 就必须对应一次真实删除（否则审计链会说谎）。
 *
 * ## 为什么 `ip_hash` 这里是 `null`
 *
 * `user_identities` 动作的审计主体是「哪个账户动了哪个身份」，而本模块的依赖面刻意
 * **不收 `ipHashSalt`**：只为一个字段把盐灌进资料域，会让「资料域不需要隐私盐」这条边界
 * 消失（那是认证域的能力）。需要 IP 维时由 P1‑16 与认证域一并接线。
 */

/** 本域错误码（`last_login_method` 复用契约常量，不写字面量副本）。 */
export const IDENTITY_ERROR_CODES = {
  /** B‑e：该账户未绑定该 provider。 */
  identityNotFound: 'identity_not_found',
  /** B‑e：这是最后一个可用登录方式（契约常量，与 `change-password.ts` 同码）。 */
  lastLoginMethod: CLOUD_ERROR_LAST_LOGIN_METHOD,
} as const

/** 审计动作名（`audit_logs.action`；step-03 PROF‑3④ 的写法）。 */
export const IDENTITY_AUDIT_ACTIONS = {
  unlinked: 'identity.unlinked',
} as const

export interface IdentityDeps {
  readonly db: CorumCloudDb
  readonly clock: Clock
}

/**
 * B‑d：列出本人已绑定的第三方身份。
 *
 * `provider_email` 是 `text NULL`，而 wire 的 `providerEmail` **非 nullable**（契约）
 * ⇒ 没有邮箱的行不进列表（它们无法表达成契约形状）。P0 无行，此分支只在 P1‑16 会命中；
 * 到那时要么补一条「provider 未提供邮箱」的口径，要么让契约允许 null —— 已登记在
 * `docs/user-management/server/EVIDENCE/step3-deletion.md`。
 */
export async function listIdentities(
  deps: IdentityDeps,
  userId: string,
): Promise<UserIdentity[]> {
  const rows = await deps.db
    .select({
      provider: userIdentities.provider,
      providerEmail: userIdentities.providerEmail,
      linkedAt: userIdentities.linkedAt,
    })
    .from(userIdentities)
    .where(and(eq(userIdentities.userId, userId), isNotNull(userIdentities.providerEmail)))
    .orderBy(asc(userIdentities.linkedAt))

  return rows.map((row) => ({
    provider: row.provider,
    // `isNotNull` 已在 SQL 层过滤；这里再收窄一次是为了让类型与运行期一致
    providerEmail: row.providerEmail as string,
    linkedAt: row.linkedAt.toISOString(),
  }))
}

export interface UnlinkIdentityInput {
  userId: string
  provider: 'github' | 'google'
}

/**
 * B‑e：解绑一个第三方身份。
 *
 * 顺序（与 A‑p 同款纪律：先定位，再判约束，最后才写）：
 *  1. 身份不存在 ⇒ `404 identity_not_found`（**不区分**「这个 provider 从没绑过」与
 *     「绑在别人名下」—— 后者由 `user_id` 过滤天然不命中，不需要额外分支）；
 *  2. 解绑后无任何可用登录方式 ⇒ `409 last_login_method`（不删行、不写审计）；
 *  3. 真删 + `audit_logs(identity.unlinked)`。
 */
export async function unlinkIdentity(
  deps: IdentityDeps,
  input: UnlinkIdentityInput,
): Promise<{ identityId: string }> {
  const userRows = await deps.db
    .select({ id: users.id, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1)
  const user = userRows[0]
  if (user === undefined) throw apiErrors.unauthorized('未认证或凭证已失效')

  const identities = await deps.db
    .select({ id: userIdentities.id, provider: userIdentities.provider })
    .from(userIdentities)
    .where(eq(userIdentities.userId, user.id))
  const target = identities.find((row) => row.provider === input.provider)
  if (target === undefined) {
    throw createApiError(
      404,
      IDENTITY_ERROR_CODES.identityNotFound,
      `该账户未绑定 ${input.provider} 账号`,
      { provider: input.provider },
    )
  }

  // 「解绑后还剩几种可用登录方式」：邮箱密码（有则算一种）+ 其它身份
  const remaining = identities.length - 1 + (user.passwordHash === null ? 0 : 1)
  if (remaining === 0) {
    throw createApiError(
      409,
      IDENTITY_ERROR_CODES.lastLoginMethod,
      '这是最后一个可用登录方式，解绑后将无法登录该账户',
      { provider: input.provider },
    )
  }

  await deps.db.transaction(async (tx) => {
    const deleted = await tx
      .delete(userIdentities)
      .where(and(eq(userIdentities.id, target.id), eq(userIdentities.userId, user.id)))
      .returning({ id: userIdentities.id })
    // 并发下另一个请求已经删掉这一行 ⇒ 什么都没发生 ⇒ 不写审计（判据③）
    if (deleted.length === 0) return

    await writeAudit(tx, {
      action: IDENTITY_AUDIT_ACTIONS.unlinked,
      actorUserId: user.id,
      targetType: 'user_identity',
      targetId: target.id,
      // `provider_user_id` / `provider_email` 是 PII ⇒ 只记 provider 名
      metadata: { provider: target.provider },
    })
  })

  return { identityId: target.id }
}

/** 路由装配依赖（由 `registerProfileRoutes` 注入，与资料域共用同一个守卫与限流器）。 */
export interface IdentityRouteOptions {
  db: CorumCloudDb
  clock: Clock
  /** `createBearerGuard(tokens)` 的产物（与 `/me` 同一个实例）。 */
  bearerGuard: (request: FastifyRequest) => Promise<void>
  /** 分桶限流器（`auth` 桶，账户维 = `actor.userId`；与 A‑g/A‑h/A‑r 同一个桶）。 */
  rateLimiter: RateLimiter
}

/**
 * 装 B‑d / B‑e 两条路由（Fastify 插件形态：**导出、不自己挂 app**）。
 *
 * 由 `src/domains/profile/me.ts` 的 `registerProfileRoutes` 调用 —— 不单独进 `src/app.ts`，
 * 因为两条端点与 `/me` 是同一个前缀、同一个 Bearer 守卫、同一个限流器实例，
 * 分两处接线只会多出一个「守卫不是同一个实例」的漂移点。
 */
export async function registerIdentityRoutes(
  app: FastifyInstance,
  options: IdentityRouteOptions,
): Promise<void> {
  const deps: IdentityDeps = { db: options.db, clock: options.clock }

  function limitOrThrow(request: FastifyRequest, reply: FastifyReply, userId: string): void {
    enforceRateLimit(reply, options.rateLimiter, {
      bucket: 'auth',
      keys: { ip: clientIpOf(request), account: userId },
    })
  }

  app.get('/me/identities', { preHandler: options.bearerGuard }, async (request) => {
    const actor = requireBearerActor(request)
    // 只读端点不消费桶：与 `GET /me` 同口径（读路径的守卫是 Bearer + 账户维过滤，
    // 而「按账户打满 auth 桶」会让正常翻页把自己的写操作一起锁掉）。
    return identitiesResponseSchema.parse(await listIdentities(deps, actor.userId))
  })

  app.delete(
    '/me/identities/:provider',
    { preHandler: options.bearerGuard },
    async (request, reply) => {
      const actor = requireBearerActor(request)
      limitOrThrow(request, reply, actor.userId)
      const params = validateParams(request, identityProviderParamSchema)
      await unlinkIdentity(deps, { userId: actor.userId, provider: params.provider })
      return reply.code(204).send()
    },
  )
}