/**
 * 评分与评论线协议（api.md §5.6 R‑a ~ R‑d，含 AD‑g 的评论隐藏入参）。
 *
 * 口径要点：一用户一插件**一条**评论（重复提交 = 覆盖 + 更新 `updated_at`，
 * `UNIQUE(plugin_id, user_id)`）；作者不能评自己的插件；注销用户的评论行保留、
 * 作者显示「已注销用户」（F‑4 / data-model §6.3）⇒ `author` 是**展示字符串**，
 * 不是用户 id，客户端不要拿它去反查。
 *
 * @module @corum/corum-cloud-contract/review
 */

import { z } from 'zod'
import {
  cloudIdSchema,
  cloudTimestampSchema,
  pageLimitSchema,
  pageOffsetSchema,
  reasonSchema,
  reviewBodySchema,
} from './common.ts'

/** 星级 1–5（data-model §6.1 `plugin_reviews.rating smallint CHECK 1..5`）。 */
export const reviewRatingSchema = z.number().int().min(1).max(5)

/** 一条评论（R‑a 列表元素 / R‑b、R‑c 出参的 `review`）。 */
export const reviewSchema = z.object({
  id: cloudIdSchema,
  /** 作者展示名（注销用户为「已注销用户」）。 */
  author: z.string(),
  rating: reviewRatingSchema,
  body: z.string(),
  createdAt: cloudTimestampSchema,
})
export type Review = z.infer<typeof reviewSchema>

/** R‑a 排序（api.md：`newest|helpful`）。 */
export const reviewSortSchema = z.enum(['newest', 'helpful'])
export type ReviewSort = z.infer<typeof reviewSortSchema>

/** R‑a 查询参数。 */
export const reviewListQuerySchema = z.object({
  limit: pageLimitSchema.optional(),
  offset: pageOffsetSchema.optional(),
  sort: reviewSortSchema.optional(),
})
export type ReviewListQuery = z.infer<typeof reviewListQuerySchema>

/**
 * 星级分布（R‑a 出参的 `distribution:{1..5}`）。
 *
 * 键是**字符串化的星级**（JSON 对象键），不是数组下标；隐藏的评论（AD‑g）不计入。
 */
export const ratingDistributionSchema = z.object({
  '1': z.number().int().nonnegative(),
  '2': z.number().int().nonnegative(),
  '3': z.number().int().nonnegative(),
  '4': z.number().int().nonnegative(),
  '5': z.number().int().nonnegative(),
})
export type RatingDistribution = z.infer<typeof ratingDistributionSchema>

/**
 * R‑a `GET /market/plugins/:name/reviews` 出参。`average`/`count` 只算 `status='visible'`。
 *
 * `average` 是 0–5 的均值，且**可为 `null`**：`count === 0` 时必须给 `null` 而不是 `0`
 * （MK‑12① 的判据原文）。两者在渲染层是两件事 —— `0` 会读成「大家都打了 0 星」，
 * `null` 才是「还没有人评价」；写成 `0` 会让新插件在桌面端显示成「评分 0.0」。
 * 与 `searchResultSchema.rating`（无评价时为 0）刻意不同：那是检索排序用的数值分量，
 * 缺省必须可比较。
 */
export const reviewsResponseSchema = z.object({
  average: z.number().min(0).max(5).nullable(),
  count: z.number().int().nonnegative(),
  distribution: ratingDistributionSchema,
  reviews: z.array(reviewSchema),
})
export type ReviewsResponse = z.infer<typeof reviewsResponseSchema>

/**
 * R‑b `POST /market/plugins/:name/reviews` 入参。
 *
 * 前置条件（服务端判）：`users.email_verified_at IS NOT NULL`，否则
 * `403 email_unverified`（F‑9）；重复提交 = 覆盖既有评论。
 */
export const reviewCreateRequestSchema = z.object({
  rating: reviewRatingSchema,
  body: reviewBodySchema,
})
export type ReviewCreateRequest = z.infer<typeof reviewCreateRequestSchema>

/** R‑b 出参（`201`）。 */
export const reviewCreateResponseSchema = z.object({ review: reviewSchema })
export type ReviewCreateResponse = z.infer<typeof reviewCreateResponseSchema>

/** R‑c `PATCH /market/reviews/:id` 入参（仅本人；两个字段都可单独改）。 */
export const reviewUpdateRequestSchema = z.object({
  rating: reviewRatingSchema.optional(),
  body: reviewBodySchema.optional(),
})
export type ReviewUpdateRequest = z.infer<typeof reviewUpdateRequestSchema>

/** R‑c 出参。 */
export const reviewUpdateResponseSchema = z.object({ review: reviewSchema })
export type ReviewUpdateResponse = z.infer<typeof reviewUpdateResponseSchema>

/** R‑d `DELETE /market/reviews/:id` 的路径参数（`204`；软删 `status='hidden'`，本人或 Admin）。 */
export const reviewIdParamSchema = z.object({ id: cloudIdSchema })

/**
 * AD‑g `POST /admin/reviews/:id/hide` 入参（F‑11 / MK‑13）。
 *
 * 放在 review 域是因为它改的是评论可见性；`hide:false` 即撤销隐藏（api.md AD‑g
 * 「带 `{hide:false}` 可撤销」），缺省 = 隐藏。
 */
export const reviewHideRequestSchema = z.object({
  reason: reasonSchema,
  hide: z.boolean().optional(),
})
export type ReviewHideRequest = z.infer<typeof reviewHideRequestSchema>

/**
 * MK‑13⑤ 的**举报**入参（最小化：`reference/api.md` 没有举报端点，本契约是该口的唯一形状）。
 *
 * 事实源缺位的处理口径写在 `corum-cloud/src/domains/review/moderation.ts` 的文件头⑤：
 * `reference/data-model.md` 的 15 张表里没有举报表，因此 P0 **不建表**，举报事件写进
 * `audit_logs(action='review.report')`。于是这里只需要「理由」一个字段 —— 不加
 * `target`/`severity`/`anonymous` 之类没有落点的字段（契约里多一个字段就多一个
 * 「客户端会发、服务端不读」的谎言）。
 *
 * `reason` 与 AD‑g 的审核理由同一个 schema（`reasonSchema`：1..REASON_MAX_LENGTH）。
 */
export const reviewReportRequestSchema = z.object({
  reason: reasonSchema,
})
export type ReviewReportRequest = z.infer<typeof reviewReportRequestSchema>

/**
 * 举报的出参（`202`）。
 *
 * `reported` 恒 `true` 而不是 `{ok}`：语义是「这条事件已经进了审计流水」，
 * 而 `202` 本身说明它是**受理**而非「已处理」（是否屏蔽属 AD‑g）。
 */
export const reviewReportResponseSchema = z.object({ reported: z.literal(true) })
export type ReviewReportResponse = z.infer<typeof reviewReportResponseSchema>
