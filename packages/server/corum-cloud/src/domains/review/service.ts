import { eq } from 'drizzle-orm'
import type { FastifyInstance, FastifyRequest } from 'fastify'

import {
  pluginNameParamSchema,
  reviewCreateRequestSchema,
  reviewIdParamSchema,
  reviewListQuerySchema,
  reviewReportRequestSchema,
  reviewUpdateRequestSchema,
  type RatingDistribution,
  type Review,
  type ReviewListQuery,
  type ReviewsResponse,
} from '@corum/corum-cloud-contract'

import type { CorumCloudDb } from '../../db/client.js'
import { users } from '../../db/schema.js'
import { writeAudit } from '../auth/audit.js'
import { createBearerGuard } from '../auth/bearer.js'
import { createClock, type Clock } from '../auth/clock.js'
import type { TokenService } from '../auth/jwt.js'
import { hashIp } from '../auth/tokens.js'
import { createApiError, apiErrors } from '../../http/errors.js'
import {
  clientIpOf,
  enforceRateLimit,
  type RateLimiter,
} from '../../http/rate-limit.js'
import { requireBearerActor } from '../../http/web-session.js'
import { validateBody, validateParams, validateQuery } from '../../http/validate.js'
import { reportReview } from './moderation.js'
import {
  countVisibleRatingsByValue,
  findPublicPluginByName,
  findReviewById,
  findReviewByPluginAndUser,
  findVisibleReviewsPage,
  hideReviewById,
  updateReviewFields,
  upsertReviewForUser,
  type ReviewWithAuthor,
} from './repo.js'

/**
 * 市场域 · 评分评论**服务层 + 路由**（MK‑11，`steps/step-04-market-core.md`）。
 *
 * 事实源：`reference/api.md` §5.6 R‑a ~ R‑d + `reference/risks-redlines.md` F‑9 +
 * `reference/data-model.md` §6.1 `plugin_reviews` / §6.3（评论随匿名化保留）。
 *
 * ## 六条判据 ↔ 六段代码（MK‑11①–⑥）
 *
 * | 判据 | 落点 |
 * |---|---|
 * | ① 一用户一插件一条，二次 POST 覆盖 + 推 `updated_at`，不新增行 | `repo.upsertReviewForUser` 的 `ON CONFLICT (plugin_id, user_id) DO UPDATE` |
 * | ② `rating` 越界（0 / 6 / 字符串）⇒ 400 | 契约 `reviewRatingSchema`(int 1..5) 经 `validateBody` ⇒ `400 validation_failed` |
 * | ③ 只能改/删**自己的**评论（他人 ⇒ 403） | `assertReviewOwner()` |
 * | ④ 作者不能评自己的插件 ⇒ `403 self_review` | `submitReview()` |
 * | ⑤ 未登录 POST ⇒ 401 | 路由 `preHandler: bearerGuard`（真验签，`requireBearerActor()` 再挡一次非 Bearer 凭证） |
 * | ⑥ `email_verified_at IS NULL` ⇒ `403 email_unverified`（F‑9） | `assertEmailVerified()` |
 *
 * ## 本文件独有的三条口径（不做就会被写成「两处口径」）
 *
 * 1. **可见性**：评论列表/提交都要求「插件存在**且**公开可见」，不存在与不可见折成
 *    **同一个 404 信封**（`not_found`，文案也不区分）—— 否则就是一个「包名是否被占用」
 *    的枚举接口。判据实现收在 `repo.findPublicPluginByName`（MK‑6 的
 *    `isVersionPubliclyVisible()` 落地后由它收编，见那里的注释）。
 * 2. **聚合的三个数同源**：`average`/`count`/`distribution` 全部由
 *    `repo.countVisibleRatingsByValue()` 的**一条** `GROUP BY` 推出（不是三条独立查询）。
 *    口径：只算 `status='visible'`；`count=0` 时 `average=null`（不是 0 —— 0 分与「没人评」
 *    在桌面侧是两种渲染，MK‑12① 明确要 `null`）。
 * 3. **`author` 是展示字符串**：注销用户（`users.status='anonymized'`）恒显示「已注销用户」，
 *    即使匿名化时 `display_name` 恰好没被改写；`display_name` 为空时回落「匿名用户」。
 *    绝不返回 `user_id`（契约 `review.ts` 文件头：客户端不拿 author 反查）。
 *
 * ## 限流（SEC‑1）
 *
 * 写端点（POST/PATCH/DELETE）走 **`review` 桶（ip + account）**：`account` 用
 * `actor.userId`，`ip` 用 `clientIpOf(request)`（`trustProxy: false` ⇒ 不可伪造）。
 * 读端点 R‑a 是**公开**的、没有 account 维 ⇒ 走 `search` 桶（`ip` 一维，与
 * `avatar-static.ts` 的公开读面同一档）。声明 `review` 桶却对匿名请求传一个假的 account
 * 会让「按账户计」退化成「全体共用一个 10 次/小时的额度」，那比不限流更糟。
 *
 * ## 审计（`audit_logs`，只增不改）
 *
 * `review.create` / `review.update` / `review.delete` 三条，`target_type='plugin_review'`。
 * `metadata` 只放**非 PII**：`pluginId`、`rating`、`replaced`（POST 是否为覆盖）。
 * 评论正文**不进审计**（它是用户内容，审计表是只增不改的，写进去就永远删不掉）。
 * `ip_hash` 走 `hashIp(IP_HASH_SALT, ip)`（F‑12c），库里没有 IP 明文。
 *
 * **MK‑13（审核态）的两条动作不在本文件**：`review.hide`（AD‑g 屏蔽/撤销）与
 * `review.report`（举报）都由 `./moderation.ts` 写，路由分别在 `domains/admin/routes.ts`
 * （AD‑g，`/admin/reviews/:id/hide`）与本文件末尾的 R‑e（`POST /market/reviews/:id/report`）。
 * 分家的理由：屏蔽是**管理面**、举报是**用户面**，两者的鉴权与限流门槛不同（前者
 * `requireAdmin`，后者 Bearer + review 桶），把两套闸门塞进同一个函数只会让「谁有权限」
 * 更难读。
 *
 * @module src/domains/review/service
 */

/** 本域新增的错误码（契约的错误码枚举尚未逐条收编，域码在此登记一处）。 */
export const REVIEW_ERROR_CODES = {
  /** 作者评自己的插件（MK‑11④，`403`）。 */
  selfReview: 'self_review',
  /** 邮箱未验证（MK‑11⑥ / F‑9，`403`）。 */
  emailUnverified: 'email_unverified',
  /** 改/删别人的评论（MK‑11③，`403`）。 */
  notOwner: 'review_not_owned',
} as const

export type ReviewErrorCode = (typeof REVIEW_ERROR_CODES)[keyof typeof REVIEW_ERROR_CODES]

/** 审计动作名（`audit_logs.action`；只增不改，改名等于让历史对不上）。 */
export const REVIEW_AUDIT_ACTIONS = {
  create: 'review.create',
  update: 'review.update',
  delete: 'review.delete',
} as const

/** R‑a 的缺省页大小（契约上限 50；评论比插件多，缺省给小一点）。 */
export const REVIEW_LIST_DEFAULT_LIMIT = 20

/** 匿名化用户的评论作者展示名（与 `jobs/auth-purge-due.ts` 的 `ANONYMIZED_DISPLAY_NAME` 同字）。 */
const ANONYMIZED_AUTHOR_LABEL = '已注销用户'

/** `display_name` 为空的作者展示名（注册未设显示名的用户）。 */
const UNNAMED_AUTHOR_LABEL = '匿名用户'

export interface ReviewDeps {
  readonly db: CorumCloudDb
  readonly clock: Clock
}

/** R‑a：公开列表（插件不可见 ⇒ 404，与「不存在」同形）。 */
export async function listPluginReviews(
  deps: ReviewDeps,
  pluginName: string,
  query: ReviewListQuery,
): Promise<ReviewsResponse> {
  const plugin = await findPublicPluginByName(deps.db, pluginName)
  if (plugin === null) throw pluginNotVisibleError()

  const [rows, ratingCounts] = await Promise.all([
    findVisibleReviewsPage(deps.db, plugin.id, {
      limit: query.limit ?? REVIEW_LIST_DEFAULT_LIMIT,
      offset: query.offset ?? 0,
      sort: query.sort,
    }),
    countVisibleRatingsByValue(deps.db, plugin.id),
  ])

  return toReviewsResponse(rows, ratingCounts)
}

export interface SubmitReviewInput {
  readonly pluginName: string
  readonly actorUserId: string
  readonly rating: number
  readonly body: string
  /** 已哈希的来源 IP（`hashIp()`；未配盐时为 `null`）。 */
  readonly ipHash: Buffer | null
}

/** R‑b：提交/覆盖一条评论（201），返回 wire 形状的 `review`。 */
export async function submitReview(
  deps: ReviewDeps,
  input: SubmitReviewInput,
): Promise<Review> {
  await assertEmailVerified(deps.db, input.actorUserId)

  const plugin = await findPublicPluginByName(deps.db, input.pluginName)
  if (plugin === null) throw pluginNotVisibleError()

  // MK‑11④：作者不能评自己的插件（与「不能给自己的包刷分」同一个理由）
  if (plugin.ownerUserId === input.actorUserId) {
    throw createApiError(403, REVIEW_ERROR_CODES.selfReview, '不能评价自己发布的插件', {
      plugin: plugin.name,
    })
  }

  const existing = await findReviewByPluginAndUser(deps.db, plugin.id, input.actorUserId)
  const row = await upsertReviewForUser(deps.db, {
    pluginId: plugin.id,
    userId: input.actorUserId,
    rating: input.rating,
    body: input.body,
    now: deps.clock.nowDate(),
  })

  await writeAudit(deps.db, {
    action: REVIEW_AUDIT_ACTIONS.create,
    actorUserId: input.actorUserId,
    targetType: 'plugin_review',
    targetId: row.id,
    ipHash: input.ipHash,
    metadata: {
      pluginId: plugin.id,
      pluginName: plugin.name,
      rating: input.rating,
      // 二次提交是**覆盖**而不是新增行（MK‑11①），审计要能看出这一点
      replaced: existing !== null,
    },
  })

  return toWireReview(row)
}

export interface EditReviewInput {
  readonly reviewId: string
  readonly actorUserId: string
  readonly rating?: number | undefined
  readonly body?: string | undefined
  readonly ipHash: Buffer | null
}

/** R‑c：改自己的评论，返回 wire 形状的 `review`。 */
export async function editReview(deps: ReviewDeps, input: EditReviewInput): Promise<Review> {
  const existing = await findReviewById(deps.db, input.reviewId)
  if (existing === null) throw apiErrors.notFound('评论不存在')
  assertReviewOwner(existing, input.actorUserId)

  const row = await updateReviewFields(deps.db, input.reviewId, {
    rating: input.rating,
    body: input.body,
    now: deps.clock.nowDate(),
  })

  await writeAudit(deps.db, {
    action: REVIEW_AUDIT_ACTIONS.update,
    actorUserId: input.actorUserId,
    targetType: 'plugin_review',
    targetId: row.id,
    ipHash: input.ipHash,
    metadata: {
      rating: row.rating,
      ratingChanged: input.rating !== undefined && input.rating !== existing.rating,
      bodyChanged: input.body !== undefined,
    },
  })

  return toWireReview(row)
}

export interface DeleteReviewInput {
  readonly reviewId: string
  readonly actorUserId: string
  readonly ipHash: Buffer | null
}

/** R‑d：软删自己的评论（`204`，无出参）。 */
export async function removeReview(
  deps: ReviewDeps,
  input: DeleteReviewInput,
): Promise<void> {
  const existing = await findReviewById(deps.db, input.reviewId)
  if (existing === null) throw apiErrors.notFound('评论不存在')
  assertReviewOwner(existing, input.actorUserId)

  const changed = await hideReviewById(deps.db, input.reviewId, deps.clock.nowDate())
  // 幂等：已经隐藏过就不再写第二条审计（重复删不是一次新的删除动作）
  if (!changed) return

  await writeAudit(deps.db, {
    action: REVIEW_AUDIT_ACTIONS.delete,
    actorUserId: input.actorUserId,
    targetType: 'plugin_review',
    targetId: input.reviewId,
    ipHash: input.ipHash,
    metadata: { rating: existing.rating },
  })
}

// ── 路由 ────────────────────────────────────────────────────────────────────

export interface ReviewRouteOptions {
  readonly db: CorumCloudDb
  /** 令牌服务（`app.auth.tokens`）—— 三写端点挂真 Bearer 守卫。**必填**。 */
  readonly tokens: TokenService
  /**
   * 分桶限流器（SEC‑1）。**必须是装配方给的那一个实例**（`app.ts` 传 `auth.rateLimiter`）：
   * 缺省成 `createRateLimiter()` 会让评论桶与其它端点各算一份计数。
   */
  readonly rateLimiter: RateLimiter
  /** 时钟（`updated_at` 用它）。缺省 `createClock()`；`app.ts` 传认证域那一个。 */
  readonly clock?: Clock | undefined
  /** `IP_HASH_SALT`（审计 `ip_hash`）。缺省 ⇒ 审计不带 `ip_hash`，不编造摘要。 */
  readonly ipHashSalt?: string | undefined
}

/**
 * 挂五个端点（前缀由调用方给：`/api/v1`）。
 *
 * 路径逐字对应 api.md §5.6：
 *  · `GET    /market/plugins/:name/reviews`（公开）
 *  · `POST   /market/plugins/:name/reviews`（Bearer，`review` 桶）
 *  · `PATCH  /market/reviews/:id`（Bearer，仅本人）
 *  · `DELETE /market/reviews/:id`（Bearer，仅本人；`204`）
 *  · `POST   /market/reviews/:id/report`（Bearer，`review` 桶；`202`）——**MK‑13⑤**，
 *    api.md 没有这个端点，口径与理由写在 `./moderation.ts` 的文件头⑤（只落审计不建表）
 *
 * 守卫与根实例的关系：本插件**自己**挂 `createBearerGuard()`（`auth/**` 的 `preHandler`
 * 是另一个封装上下文里的，不会继承过来）；`requireBearerActor()` 在 handler 里再挡一次
 * 非 Bearer 凭证（cookie 面不得进 `/api/v1/**`）。
 */
export async function registerReviewRoutes(
  app: FastifyInstance,
  options: ReviewRouteOptions,
): Promise<void> {
  const deps: ReviewDeps = { db: options.db, clock: options.clock ?? createClock() }
  const bearerGuard = createBearerGuard(options.tokens)
  const ipHashOf = (request: FastifyRequest): Buffer | null =>
    options.ipHashSalt === undefined ? null : hashIp(options.ipHashSalt, clientIpOf(request))

  // R‑a 公开列表：没有身份 ⇒ `search` 桶（ip 一维，见文件头「限流」）
  app.get('/market/plugins/:name/reviews', async (request, reply) => {
    enforceRateLimit(reply, options.rateLimiter, {
      bucket: 'search',
      keys: { ip: clientIpOf(request) },
    })
    const { name } = validateParams(request, pluginNameParamSchema)
    const query = validateQuery(request, reviewListQuerySchema)
    return listPluginReviews(deps, name, query)
  })

  // R‑b 提交/覆盖
  app.post(
    '/market/plugins/:name/reviews',
    { preHandler: bearerGuard },
    async (request, reply) => {
      const actor = requireBearerActor(request)
      enforceRateLimit(reply, options.rateLimiter, {
        bucket: 'review',
        keys: { ip: clientIpOf(request), account: actor.userId },
      })
      const { name } = validateParams(request, pluginNameParamSchema)
      const body = validateBody(request, reviewCreateRequestSchema)
      const review = await submitReview(deps, {
        pluginName: name,
        actorUserId: actor.userId,
        rating: body.rating,
        body: body.body,
        ipHash: ipHashOf(request),
      })
      reply.code(201)
      return { review }
    },
  )

  // R‑c 改自己的
  app.patch('/market/reviews/:id', { preHandler: bearerGuard }, async (request, reply) => {
    const actor = requireBearerActor(request)
    enforceRateLimit(reply, options.rateLimiter, {
      bucket: 'review',
      keys: { ip: clientIpOf(request), account: actor.userId },
    })
    const { id } = validateParams(request, reviewIdParamSchema)
    const patch = validateBody(request, reviewUpdateRequestSchema)
    if (patch.rating === undefined && patch.body === undefined) {
      throw apiErrors.badRequest('至少提供一个字段：rating / body', {
        target: 'body',
        fields: ['rating', 'body'],
      })
    }
    const review = await editReview(deps, {
      reviewId: id,
      actorUserId: actor.userId,
      rating: patch.rating,
      body: patch.body,
      ipHash: ipHashOf(request),
    })
    return { review }
  })

  // R‑d 软删自己的
  app.delete('/market/reviews/:id', { preHandler: bearerGuard }, async (request, reply) => {
    const actor = requireBearerActor(request)
    enforceRateLimit(reply, options.rateLimiter, {
      bucket: 'review',
      keys: { ip: clientIpOf(request), account: actor.userId },
    })
    const { id } = validateParams(request, reviewIdParamSchema)
    await removeReview(deps, {
      reviewId: id,
      actorUserId: actor.userId,
      ipHash: ipHashOf(request),
    })
    return reply.code(204).send()
  })

  // R‑e 举报（MK‑13⑤，**最小化**：只写 audit_logs(review.report)，不建表、不改状态、不建 UI）
  //
  // 为什么在 `/market/**` 而不是 `/admin/**`：举报是**普通登录用户**的动作（F‑11 的另一半：
  // admin 才有屏蔽权，用户只有「标记」权）。因此走 Bearer + `review` 桶（ip+account），
  // 与三个写端点同一档限流 —— 举报刷屏与评论刷屏是同一类滥用。
  //
  // 202 + `{reported:true}` 而不是 204：举报是**受理**（进了审计流水），是否屏蔽属 AD‑g；
  // 202 让「已受理、未处理」这件事在状态码上就成立。
  app.post(
    '/market/reviews/:id/report',
    { preHandler: bearerGuard },
    async (request, reply) => {
      const actor = requireBearerActor(request)
      enforceRateLimit(reply, options.rateLimiter, {
        bucket: 'review',
        keys: { ip: clientIpOf(request), account: actor.userId },
      })
      const { id } = validateParams(request, reviewIdParamSchema)
      const body = validateBody(request, reviewReportRequestSchema)
      await reportReview(deps, {
        reviewId: id,
        reporterUserId: actor.userId,
        reason: body.reason,
        ipHash: ipHashOf(request),
      })
      return reply.code(202).send({ reported: true })
    },
  )
}

// ── 内部：判据与投影 ────────────────────────────────────────────────────────

/** 「插件不存在」与「插件不可见」的**同一个** 404（不泄露包名是否被占用）。 */
function pluginNotVisibleError(): Error {
  return apiErrors.notFound('插件不存在或未公开')
}

/**
 * MK‑11⑥ / F‑9：`users.email_verified_at IS NOT NULL` 才允许发评论。
 *
 * 只查这一列（不是整行）：`password_hash` 之类的敏感列**不进内存**是认证域的既有纪律。
 * 行不存在（token 指向已删用户）⇒ 401 而不是 403：那是凭证失效，不是权限不足。
 */
async function assertEmailVerified(db: CorumCloudDb, userId: string): Promise<void> {
  const rows = await db
    .select({ emailVerifiedAt: users.emailVerifiedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  const row = rows[0]
  if (row === undefined) throw apiErrors.unauthorized('该账号不存在或已被删除')
  if (row.emailVerifiedAt === null) {
    throw createApiError(403, REVIEW_ERROR_CODES.emailUnverified, '请先验证邮箱后再发表评论')
  }
}

/** MK‑11③：只能改/删**自己的**评论。 */
function assertReviewOwner(review: ReviewWithAuthor, actorUserId: string): void {
  if (review.userId === actorUserId) return
  throw createApiError(403, REVIEW_ERROR_CODES.notOwner, '只能修改或删除自己的评论', {
    reviewId: review.id,
  })
}

/** 库里的行 ⇒ wire 形状（契约 `reviewSchema`）。 */
function toWireReview(row: ReviewWithAuthor): Review {
  return {
    id: row.id,
    author: authorLabel(row),
    rating: row.rating,
    body: row.body ?? '',
    createdAt: row.createdAt.toISOString(),
  }
}

/** 作者展示名（注销用户恒为「已注销用户」，见文件头口径 3）。 */
function authorLabel(row: ReviewWithAuthor): string {
  if (row.authorStatus === 'anonymized') return ANONYMIZED_AUTHOR_LABEL
  const name = row.authorName?.trim() ?? ''
  return name === '' ? UNNAMED_AUTHOR_LABEL : name
}

/** 空分布（`0` 评论时的唯一合法形状：五个键都在，值全 0）。 */
function emptyDistribution(): RatingDistribution {
  return { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 }
}

/** 两位小数（`average` 是给人看的均值；保留浮点噪声会让同一批数据的序列化不稳定）。 */
function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/**
 * 由「一页可见评论」+「星级分布」组装 R‑a 的响应。
 *
 * `average`/`count` **从分布推出**（不是从这一页推出）：分页只截断 `reviews`，
 * 聚合恒是全量可见评论的口径 —— 把 `count` 写成 `reviews.length` 是最容易发生、
 * 也最难发现的一种错（第一页看起来完全正确）。
 */
function toReviewsResponse(
  rows: readonly ReviewWithAuthor[],
  ratingCounts: ReadonlyMap<number, number>,
): ReviewsResponse {
  const distribution = emptyDistribution()
  let count = 0
  let sum = 0
  for (const [rating, total] of ratingCounts) {
    if (rating >= 1 && rating <= 5) {
      const key = String(rating) as keyof RatingDistribution
      distribution[key] = total
      count += total
      sum += rating * total
    }
  }
  return {
    average: count === 0 ? null : round2(sum / count),
    count,
    distribution,
    reviews: rows.map(toWireReview),
  }
}