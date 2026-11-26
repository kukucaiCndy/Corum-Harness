import { writeAudit } from '../auth/audit.js'
import { createClock, type Clock } from '../auth/clock.js'
import { apiErrors } from '../../http/errors.js'
import type { CorumCloudDb } from '../../db/client.js'
import { findReviewById, hideReviewById, restoreReviewById } from './repo.js'

/**
 * 市场域 · 评论**审核态**（MK‑13，`steps/step-04-market-core.md` MK‑13①–⑤）。
 *
 * 事实源：`reference/api.md` §5.5 **AD‑g** `POST /admin/reviews/:id/hide`
 * （入参 `{reason}`，`204`；带 `{hide:false}` 可撤销）+ `reference/risks-redlines.md` F‑11。
 *
 * ## 三件事，本文件只做前两件（第三件在 `domains/admin/routes.ts`）
 *
 * | 判据 | 落点 |
 * |---|---|
 * | ① 被屏蔽评论不出现在公开列表、不计入 `average`/`count`/`distribution` | **不在本文件**：`repo.ts` 的读路径（列表/聚合）本来就是 `WHERE status='visible'`，`hide` 只是把 `status` 改掉 ⇒ 读面自动同口径。本文件的用例断言这一点 |
 * | ② 屏蔽动作写 `audit_logs(review.hide)` | `setReviewHidden()` 末尾那条 `writeAudit` |
 * | ③ AD‑g 端点存在且可用（admin only） | `domains/admin/routes.ts`（本文件只导出它调用的函数） |
 * | ④ `{hide:false}` 恢复并重新计数 | `setReviewHidden({ hide: false })` → `repo.restoreReviewById` |
 * | ⑤ 举报最小化 | `reportReview()` —— **只落审计、不建表、不建 UI** |
 *
 * ## ① 为什么「屏蔽」不做任何缓存/聚合失效
 *
 * 三个聚合数字（`average`/`count`/`distribution`）在 R‑a 里是**每次请求现算**的
 * `GROUP BY rating`（`repo.countVisibleRatingsByValue`），没有物化缓存；检索侧的
 * `rating`/`reviewCount` 也是同一个 `WHERE status='visible'` 的 lateral 聚合。
 * 于是「清缓存」这件事结构上不存在：写 `status` 就是唯一的状态变更，下一次查询自然换值。
 * 反过来说，一旦哪天引入了评分缓存，本文件的 ② 必须同时失效它 —— 这条注释就是那个提醒。
 *
 * ## ② 审计口径：**一个 action、两种操作**（`metadata.hide` 区分）
 *
 * AD‑g 明文规定「写 `audit_logs(review.hide)`；带 `{hide:false}` 可撤销」。撤销**不是**
 * 另一种动作，而是同一条审核动作的反向操作，因此两次都写 `review.hide`，用
 * `metadata.hide = true|false` 区分：
 *  · 只查「这个评论被审核过几次」 ⇒ `action = 'review.hide'` 一条语句；
 *  · 只看屏蔽 ⇒ 再收一个 `metadata->>'hide' = 'true'`。
 * 若拆成 `review.hide` / `review.unhide` 两个 action，任何「按动作统计审核量」的查询都会
 * 少一半 —— 而 api.md 只登记了 `review.hide` 一个名字。
 *
 * **幂等不写审计**：已经在目标状态时直接返回（与 MK‑11 的 `DELETE` 幂等口径一致）。
 * 否则一次重试会变成两条审核记录，审计流水就不再是「每一次真实状态变更一条」。
 *
 * ## ⑤ 举报口径（**为什么不是一张 `review_reports` 表**）
 *
 * `reference/data-model.md` 的 15 张表里**没有**举报表，`reference/api.md` 也**没有**举报
 * 端点 —— MK‑13⑤ 的原文是「举报只落表不建 UI（P1 再做举报面板），保证能力不缺口」。
 * 在事实源里没有这张表的前提下，自建一张表就是给自己发明一个数据模型（列名/唯一性/
 * 保留期全都要猜，而且 MK‑14 的审核通知、AD‑f 的审计查询都不会读它）。
 * 因此 P0 的口径是：**举报事件写进 `audit_logs(action='review.report')`**，
 * `metadata` 只放非 PII 的 `{pluginId, reason, reviewStatus}`，举报人就是 `actor_user_id`。
 *  · 它立刻可用：AD‑f 的审计流水能按 `action=review.report` 查出来；
 *  · 它不改评论状态：举报 ≠ 屏蔽，只有 AD‑g 能改 `status`（F‑11 的权限边界）；
 *  · P1 若真做举报面板，再从 `audit_logs` 回放/迁进专表 —— 事件已经在了，不会丢。
 *
 * @module src/domains/review/moderation
 */

/** 审核域的两条审计动作（`audit_logs.action`；**只增不改**，改名等于让历史对不上）。 */
export const REVIEW_MODERATION_AUDIT_ACTIONS = {
  /** AD‑g：屏蔽 / 撤销屏蔽（同一 action，`metadata.hide` 区分方向，见文件头②）。 */
  hide: 'review.hide',
  /** MK‑13⑤：举报（只落审计，不改状态，见文件头⑤）。 */
  report: 'review.report',
} as const

/** 审核域的审计 `target_type`（与 MK‑11 的三条审计同一个值）。 */
export const REVIEW_AUDIT_TARGET_TYPE = 'plugin_review'

export interface ModerationDeps {
  readonly db: CorumCloudDb
  /** 时钟：只在**真的发生**状态变更时才推进 `updated_at`（幂等分支不写）。 */
  readonly clock: Clock
}

/** AD‑g 的一次调用（`hide=true` 屏蔽 / `hide=false` 撤销）。 */
export interface SetReviewHiddenInput {
  readonly reviewId: string
  /** 执行者（admin 的 `users.id`）——写进 `audit_logs.actor_user_id`。 */
  readonly actorUserId: string
  /** 缺省 = 隐藏（api.md AD‑g：「带 `{hide:false}` 可撤销」⇒ 缺省是屏蔽）。 */
  readonly hide: boolean
  /** 审核理由（契约 `reasonSchema` 已保证非空；写进审计 `metadata.reason`）。 */
  readonly reason: string
  /** 已哈希的来源 IP（`hashIp()`；未配盐为 `null`）。 */
  readonly ipHash: Buffer | null
}

/** AD‑g 的结果（路由层折 204，**不**下发评论内容 —— 审核面不复制用户正文）。 */
export interface SetReviewHiddenOutcome {
  readonly reviewId: string
  /** 本次调用之后的状态。 */
  readonly status: 'visible' | 'hidden'
  /** `false` = 幂等命中（本来就是目标状态，没有写库也没有写审计）。 */
  readonly changed: boolean
}

/**
 * 屏蔽 / 撤销屏蔽一条评论（AD‑g 的全部业务逻辑）。
 *
 * 顺序是判据的一部分：
 *  1. **先读**：不存在 ⇒ `404 not_found`（不区分「没这条」与「已经删了」，评论是软删）；
 *  2. **再判幂等**：目标状态已达成 ⇒ 直接返回 `changed:false`（不写库、不写审计）；
 *  3. **才写**：`hide ? hideReviewById : restoreReviewById`（各只允许一个方向）；
 *  4. **最后写审计**：动作与状态变更同生同灭（写审计失败会抛 ⇒ 调用方看到 500，
 *     而不是「状态变了但没人知道是谁改的」）。
 *
 * 评论正文**不进审计**（与 MK‑11 同一条纪律：`audit_logs` 只增不改，写进去就永远删不掉）。
 */
export async function setReviewHidden(
  deps: ModerationDeps,
  input: SetReviewHiddenInput,
): Promise<SetReviewHiddenOutcome> {
  const existing = await findReviewById(deps.db, input.reviewId)
  if (existing === null) throw apiErrors.notFound('评论不存在')

  const target: 'visible' | 'hidden' = input.hide ? 'hidden' : 'visible'
  if (existing.status === target) {
    return { reviewId: existing.id, status: target, changed: false }
  }

  const now = deps.clock.nowDate()
  const changed = input.hide
    ? await hideReviewById(deps.db, existing.id, now)
    : await restoreReviewById(deps.db, existing.id, now)

  // 读到的状态与目标不同，却一行都没更新 ⇒ 并发下别人抢先改成了目标态（例如两个 admin
  // 同时屏蔽）。这不是错误，但**不能**写第二条审计：状态只变了一次。
  if (!changed) return { reviewId: existing.id, status: target, changed: false }

  await writeAudit(deps.db, {
    action: REVIEW_MODERATION_AUDIT_ACTIONS.hide,
    actorUserId: input.actorUserId,
    targetType: REVIEW_AUDIT_TARGET_TYPE,
    targetId: existing.id,
    ipHash: input.ipHash,
    metadata: {
      // 判据② 的可断言形态：action 是 review.hide，方向在 metadata.hide 上
      hide: input.hide,
      reason: input.reason,
      pluginId: existing.pluginId,
      rating: existing.rating,
      previousStatus: existing.status,
    },
  })

  return { reviewId: existing.id, status: target, changed: true }
}

/** 举报一条评论（MK‑13⑤，最小化：只落审计）。 */
export interface ReportReviewInput {
  readonly reviewId: string
  /** 举报人（`users.id`）——写进 `audit_logs.actor_user_id`。 */
  readonly reporterUserId: string
  /** 举报理由（契约 `reasonSchema`）。 */
  readonly reason: string
  readonly ipHash: Buffer | null
}

/** 举报的结果（`reported` 恒 `true`：这条事件已经进了审计流水）。 */
export interface ReportReviewOutcome {
  readonly reviewId: string
  readonly reported: true
}

/**
 * 举报（MK‑13⑤）。**不改评论状态、不改聚合**：举报只是「有人标记了这条」的事实记录，
 * 是否屏蔽属 AD‑g（admin 的权限，F‑11）。
 *
 * 评论不存在 ⇒ `404`（不泄露「这条 id 曾经存在过」）；已被屏蔽的评论**仍可被举报**
 * （记录是有用的：隐藏后仍有人申诉/继续举报，是审核复核的信号），但审计里带
 * `reviewStatus` 让消费方能区分。
 *
 * 举报正文（`reason`）属于用户输入，写进 `audit_logs.metadata` 是**刻意**的：
 * 它正是审核要读的东西；评论正文不写，是因为那是被举报的内容、可能是 PII 或无意义长文。
 */
export async function reportReview(
  deps: ModerationDeps,
  input: ReportReviewInput,
): Promise<ReportReviewOutcome> {
  const existing = await findReviewById(deps.db, input.reviewId)
  if (existing === null) throw apiErrors.notFound('评论不存在')

  await writeAudit(deps.db, {
    action: REVIEW_MODERATION_AUDIT_ACTIONS.report,
    actorUserId: input.reporterUserId,
    targetType: REVIEW_AUDIT_TARGET_TYPE,
    targetId: existing.id,
    ipHash: input.ipHash,
    metadata: {
      pluginId: existing.pluginId,
      reason: input.reason,
      reviewStatus: existing.status,
    },
  })

  return { reviewId: existing.id, reported: true }
}

/** 审核域的缺省依赖（路由层在没注入时钟时用真实时钟）。 */
export function defaultModerationDeps(db: CorumCloudDb, clock?: Clock): ModerationDeps {
  return { db, clock: clock ?? createClock() }
}