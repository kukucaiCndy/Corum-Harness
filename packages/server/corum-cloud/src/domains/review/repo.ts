import { and, asc, desc, eq, sql } from 'drizzle-orm'

import type { CorumCloudDb } from '../../db/client.js'
import { pluginReviews, plugins, users } from '../../db/schema.js'
import { publiclyVisiblePluginFilter } from '../market/visibility.js'

/**
 * 市场域 · 评分评论**仓储层**（MK‑11，`steps/step-04-market-core.md` MK‑11①–⑥）。
 *
 * 事实源：`reference/data-model.md` §6.1 `plugin_reviews`、§6.6（部分索引）、
 * `reference/api.md` §5.6 R‑a ~ R‑d。
 *
 * ## 本文件只到仓储层（与 `market/plugins.ts` 同一条纪律）
 *
 * 不装路由、不做 zod 校验、不判「作者不能自评」/「邮箱未验证」这类**策略**，也不写审计。
 * 策略与审计在 `service.ts`；这里只负责「把库里的真行读出来 / 写进去」。
 *
 * ## 四条在本层就能定死的口径
 *
 * ① **只读写 `status='visible'` 的行**做聚合与列表：`plugin_reviews_plugin_id_visible_idx`
 *    就是这个口径的部分索引（§6.6），MK‑12 的 EXPLAIN 判据打的也是它 ⇒ 查询必须写成
 *    `plugin_id = $1 AND status = 'visible'`，不能把 `status` 过滤挪到应用层（那会退化成
 *    Seq Scan + 全量回表）。
 * ② **一用户一插件一条**：唯一约束是 `plugin_reviews_plugin_id_user_id_unique`，
 *    所以「二次提交」只能是 `ON CONFLICT (plugin_id, user_id) DO UPDATE`（MK‑11①）。
 *    这里**没有**先查后写的第二条路径 —— 并发下先查后写会撞 23505，退化成 500。
 * ③ **`updated_at` 由调用方给**（`now` 入参，来自 `Clock`）：`DEFAULT now()` 只在 INSERT
 *    生效，DO UPDATE 必须显式赋值；用注入的时钟而不是 `now()` 才能让「覆盖会推进
 *    `updated_at`」变成一条可断言的判据（否则两次提交可能落在同一毫秒）。
 * ④ **`body` 落库前已是非空字符串**（契约 `reviewBodySchema` min(1)）⇒ 读侧不必区分
 *    `NULL` 与 `''`；仍保留 `?? ''` 兜底，因为库里允许 `NULL`（历史行 / 未来 P1 的「只打分」）。
 *
 * ## 可见性判据：**本文件不再自己拼条件**（MK‑12 收编）
 *
 * MK‑11 落地时本文件自拼过一份「`plugins.status='active'` ∧ 存在 `approved` 版本」的 WHERE，
 * 那是 F‑6「可见性唯一判据」的第二份实现。本单元把它收编到
 * `domains/market/visibility.ts` 的 `publiclyVisiblePluginFilter(db)`（EXISTS 形态，与 M‑e
 * 检索 / M‑f 分类计数**同一个函数**）：`findPublicPluginByName()` 今天只剩
 * `eq(plugins.name, $1)` 一个自有条件，可见性判据一行都不是自己的。
 *
 * 于是「评论读面看到的插件」与「检索看到的插件」永远是同一集合 —— 插件被 yank 时评论面
 * 同时消失，不需要第二处同步。
 *
 * @module src/domains/review/repo
 */

/** 一行 `plugin_reviews`。 */
export type ReviewRow = typeof pluginReviews.$inferSelect

/** 一行 `plugins`（可见性判据的入参/出参）。 */
export type PluginRow = typeof plugins.$inferSelect

/**
 * 读侧的一行：评论 + 作者**展示信息**（`users.display_name` / `users.status`）。
 *
 * 为什么不直接暴露 `user_id`：`reviewSchema.author` 是**展示字符串**（契约 `review.ts` 文件头），
 * 客户端不拿它反查用户；注销用户的评论行保留、作者显示「已注销用户」（F‑4 / data-model §6.3）。
 */
export interface ReviewWithAuthor {
  readonly id: string
  /**
   * 评论所属插件 `plugins.id`——**只给审核与审计元数据用**（AD‑g 的 `metadata.pluginId`）。
   *
   * 它**不进 wire**：`toWireReview()` 只投影 `id/author/rating/body/createdAt`。
   */
  readonly pluginId: string
  /**
   * 作者 `users.id`——**只给归属判定用**（MK‑11③ 的「只能改/删自己的」）。
   *
   * 它**不进 wire**：`toWireReview()` 只投影 `id/author/rating/body/createdAt`，
   * 契约里也没有这个字段（作者对外是展示字符串，客户端不得反查用户）。
   */
  readonly userId: string
  readonly rating: number
  readonly body: string | null
  /**
   * 可见性（`visible` / `hidden`）——**审核域要读它**（MK‑13：屏蔽/撤销必须能分辨
   * 「本来就不可见」与「刚刚才被屏蔽」，否则审计会把一次幂等调用记成一次审核动作）。
   *
   * 同样**不进 wire**：公开列表的每一条都必然是 `visible`，下发这个字段只会给客户端
   * 一个「这里有隐藏评论」的探针。
   */
  readonly status: ReviewRow['status']
  readonly createdAt: Date
  readonly authorName: string | null
  readonly authorStatus: string
}

/** R‑a 的排序（`helpful` 目前没有信号列，见 `findVisibleReviewsPage`）。 */
export type ReviewSortInput = 'newest' | 'helpful'

export interface ListVisibleReviewsQuery {
  readonly limit: number
  readonly offset: number
  readonly sort?: ReviewSortInput | undefined
}

/**
 * 按名字取**公开可见**的插件（MK‑11 的入口判据）。
 *
 * 判据**一行都不是本文件自己的**：`publiclyVisiblePluginFilter(db)` 是 F‑6 的唯一实现
 * （`plugins.status='active'` ∧ 存在 `audit_status='approved'` 的版本，EXISTS 形态；
 * `domains/market/visibility.ts`），M‑e 检索 / M‑f 分类计数 / 本函数共用它。
 * 返回 `null` 表示「不存在**或**不可见」—— 路由层把两者折成**同一个 404 信封**
 * （不泄露「这个包名存在过」，`steps/step-04-market-core.md` 的 MK‑11 口径）。
 *
 * 为什么是一条查询而不是「先查插件、再查版本」（MK‑11 的旧形态）：两次往返换来的只是
 * 「条件写在两个地方」的可能性；EXISTS 由 `plugin_versions_plugin_id_audit_status_idx`
 * 承担，一次索引命中即可，且语义更不可能被改坏。
 */
export async function findPublicPluginByName(
  db: CorumCloudDb,
  name: string,
): Promise<PluginRow | null> {
  const rows = await db
    .select()
    .from(plugins)
    .where(and(eq(plugins.name, name), publiclyVisiblePluginFilter(db)))
    .limit(1)
  return rows[0] ?? null
}

/** 按主键取一条评论（含作者展示信息）；不存在 ⇒ `null`。 */
export async function findReviewById(
  db: CorumCloudDb,
  reviewId: string,
): Promise<ReviewWithAuthor | null> {
  const rows = await selectReviews(db).where(eq(pluginReviews.id, reviewId)).limit(1)
  return rows[0] ?? null
}

/** 取某人某插件的那一条评论（判「二次提交是覆盖」与可见性用；不存在 ⇒ `null`）。 */
export async function findReviewByPluginAndUser(
  db: CorumCloudDb,
  pluginId: string,
  userId: string,
): Promise<ReviewRow | null> {
  const rows = await db
    .select()
    .from(pluginReviews)
    .where(and(eq(pluginReviews.pluginId, pluginId), eq(pluginReviews.userId, userId)))
    .limit(1)
  return rows[0] ?? null
}

/**
 * R‑a 的一页可见评论（`status='visible'`，含作者展示信息）。
 *
 * **排序有两个键**：`created_at DESC` + `id ASC`。前者是 `newest` 的语义，后者是**分页稳定性**
 * 的保险 —— 工厂/批量造数时多条评论可能落在同一毫秒，只按时间排会让 `limit/offset`
 * 翻页出现「同一行出现两次、另一行永远看不到」。
 *
 * `sort='helpful'` **当前等价于 `newest`**：`plugin_reviews` 没有（也没有计划在 P0 加）
 * 有用性计数列，契约里保留这个枚举是为了 M‑h（桌面详情页）不因缺信号而报错。真要做
 * 有用性排序时，先加列/加表，再在这里分支 —— 不要用「点赞数默认 0」造一个假序。
 *
 * ## 为什么查询构造单独导出（`buildVisibleReviewsPageQuery`）
 *
 * MK‑12④ 的 EXPLAIN 判据必须打**生产那一句**。若用例里另写一句「看起来差不多」的 SQL，
 * 生产语句被改坏（例如把 `status` 过滤挪到应用层、或换成 `status <> 'hidden'`）时
 * EXPLAIN 仍然会绿 —— 那是「证据没测被测对象」。因此 WHERE/ORDER BY/LIMIT 的构造只有
 * 这一处，`findVisibleReviewsPage()` 与证据用例都消费它（`toSQL()` 拿原文 + 参数）。
 */
export function buildVisibleReviewsPageQuery(
  db: CorumCloudDb,
  pluginId: string,
  query: ListVisibleReviewsQuery,
) {
  // `sort === 'helpful'` 也走同一序（见上）
  return selectReviews(db)
    .where(and(eq(pluginReviews.pluginId, pluginId), eq(pluginReviews.status, 'visible')))
    .orderBy(desc(pluginReviews.createdAt), asc(pluginReviews.id))
    .limit(query.limit)
    .offset(query.offset)
}

/** 执行 `buildVisibleReviewsPageQuery()` 的结果（R‑a 的一页）。 */
export async function findVisibleReviewsPage(
  db: CorumCloudDb,
  pluginId: string,
  query: ListVisibleReviewsQuery,
): Promise<ReviewWithAuthor[]> {
  return buildVisibleReviewsPageQuery(db, pluginId, query)
}

/**
 * 可见评论的星级分布（`GROUP BY rating`；聚合与 `average`/`count` 同一口径）。
 *
 * 一条查询出全部分布，`average`/`count` 在 service 里由它推出（不另发两条 COUNT/AVG）：
 * 三个数字来自**同一个快照**，否则并发提交会让 `count` 与 `distribution` 加起来对不上
 * （MK‑12① 的「同一聚合值」判据从这里起就是一致的）。
 *
 * 只统计 `status='visible'`：被隐藏的评论不计分（AD‑g / MK‑13①），过滤写在 WHERE 里
 * 以命中部分索引（§6.6）。
 *
 * 查询构造同样单独导出（理由见 `buildVisibleReviewsPageQuery`）：MK‑12④ 的 EXPLAIN
 * 要证明聚合读路径也打在那张部分索引上。
 */
export function buildVisibleRatingsQuery(db: CorumCloudDb, pluginId: string) {
  return db
    .select({ rating: pluginReviews.rating, total: sql<number>`count(*)::int` })
    .from(pluginReviews)
    .where(and(eq(pluginReviews.pluginId, pluginId), eq(pluginReviews.status, 'visible')))
    .groupBy(pluginReviews.rating)
}

/** 执行 `buildVisibleRatingsQuery()` 并折成 `rating ⇒ 条数` 的 Map。 */
export async function countVisibleRatingsByValue(
  db: CorumCloudDb,
  pluginId: string,
): Promise<Map<number, number>> {
  const rows = await buildVisibleRatingsQuery(db, pluginId)

  const counts = new Map<number, number>()
  for (const row of rows) counts.set(row.rating, row.total)
  return counts
}

export interface UpsertReviewInput {
  readonly pluginId: string
  readonly userId: string
  readonly rating: number
  readonly body: string
  /** 写进 `updated_at`（也用于首次 INSERT 的 `updated_at`）；来自 `Clock`。 */
  readonly now: Date
}

/**
 * MK‑11①：**一用户一插件一条**。存在则覆盖 `rating`/`body` 并推进 `updated_at`，不新增行。
 *
 * `ON CONFLICT (plugin_id, user_id) DO UPDATE` 是本函数的全部意义：
 *  - 判据要求「二次 POST ⇒ 覆盖并更新 `updated_at`，不新增行」，而唯一约束是
 *    `plugin_reviews_plugin_id_user_id_unique` ⇒ 冲突目标必须逐字写那两列（写 `id` 会
 *    落到主键上，永远不冲突，于是变成两条行 + 23505）；
 *  - **不动 `status`**：被 AD‑g 屏蔽（或本人软删）的行重发评论**不会**自动复活 —— 谁把它
 *    改回 `visible` 是审核域的决定（MK‑13 要区分「本人删」与「管理员隐藏」时，得加列；
 *    在那之前宁可让重发保持隐藏，也不要让一次重发绕过审核）。
 */
export async function upsertReviewForUser(
  db: CorumCloudDb,
  input: UpsertReviewInput,
): Promise<ReviewWithAuthor> {
  const rows = await db
    .insert(pluginReviews)
    .values({
      pluginId: input.pluginId,
      userId: input.userId,
      rating: input.rating,
      body: input.body,
      updatedAt: input.now,
    })
    .onConflictDoUpdate({
      target: [pluginReviews.pluginId, pluginReviews.userId],
      set: { rating: input.rating, body: input.body, updatedAt: input.now },
    })
    .returning({ id: pluginReviews.id })
  const row = rows[0]
  if (row === undefined) throw new Error('upsertReviewForUser: upsert 未返回行')
  const review = await findReviewById(db, row.id)
  if (review === null) throw new Error('upsertReviewForUser: 写入后读不到该行')
  return review
}

export interface UpdateReviewFieldsInput {
  readonly rating?: number | undefined
  readonly body?: string | undefined
  readonly now: Date
}

/**
 * 改自己的评论（MK‑11③ 的写侧）。**只改白名单列**：`rating` / `body` / `updated_at`。
 *
 * 不碰 `plugin_id` / `user_id` / `status` —— 评论的归属与可见性不是「改评论」的一部分。
 * `undefined` 的字段不进 `set`（`PATCH {body}` 不该把 `rating` 抹掉）。
 */
export async function updateReviewFields(
  db: CorumCloudDb,
  reviewId: string,
  input: UpdateReviewFieldsInput,
): Promise<ReviewWithAuthor> {
  const patch: { rating?: number; body?: string; updatedAt: Date } = { updatedAt: input.now }
  if (input.rating !== undefined) patch.rating = input.rating
  if (input.body !== undefined) patch.body = input.body

  const rows = await db
    .update(pluginReviews)
    .set(patch)
    .where(eq(pluginReviews.id, reviewId))
    .returning({ id: pluginReviews.id })
  const row = rows[0]
  if (row === undefined) throw new Error('updateReviewFields: update 未返回行')
  const review = await findReviewById(db, row.id)
  if (review === null) throw new Error('updateReviewFields: 写入后读不到该行')
  return review
}

/**
 * R‑d：**软删**（`status='hidden'`，行保留）。返回 `false` 表示本来就不可见（幂等）。
 *
 * 为什么不是 DELETE：`plugin_reviews` 的 `user_id` 是 `ON DELETE RESTRICT`、
 * 且审核域（MK‑13）要能看到「被隐藏的评论」用于申诉/复核 —— 删行等于把审核证据也删了。
 * 幂等（已在 `hidden` 时不再写）：`updated_at` 只反映**内容**变更，不该被重复删改刷新。
 */
export async function hideReviewById(
  db: CorumCloudDb,
  reviewId: string,
  now: Date,
): Promise<boolean> {
  const rows = await db
    .update(pluginReviews)
    .set({ status: 'hidden', updatedAt: now })
    .where(and(eq(pluginReviews.id, reviewId), eq(pluginReviews.status, 'visible')))
    .returning({ id: pluginReviews.id })
  return rows.length > 0
}

/**
 * AD‑g 的**撤销**（`{hide:false}`）：`status='hidden' → 'visible'`。返回 `false` 表示本来
 * 就可见（幂等，与 `hideReviewById` 对称）。
 *
 * 与 `hideReviewById` 成对存在的理由：`{hide:false}` 是 MK‑13④ 的判据（撤销后必须重新
 * 计入 `average`/`count`），而「恢复」只能写回 `visible` —— 若允许调用方直接写
 * `status`，审核域就又多了一条能造出非法枚举值的路径。两个函数各只允许一个方向，
 * 调用方（`review/moderation.ts`）也只是二选一。
 */
export async function restoreReviewById(
  db: CorumCloudDb,
  reviewId: string,
  now: Date,
): Promise<boolean> {
  const rows = await db
    .update(pluginReviews)
    .set({ status: 'visible', updatedAt: now })
    .where(and(eq(pluginReviews.id, reviewId), eq(pluginReviews.status, 'hidden')))
    .returning({ id: pluginReviews.id })
  return rows.length > 0
}

/**
 * 列表与单条的**同一个投影**（同一个 `select` + `join`，避免两处字段集分叉）。
 *
 * 用 `innerJoin`：`plugin_reviews.user_id` 是 `NOT NULL` + `ON DELETE RESTRICT` ⇒ 作者行
 * 必然存在（注销是匿名化而不是删行），所以 `innerJoin` 不会悄悄吃掉评论；
 * 若哪天真出现孤儿行，`leftJoin` 会把它变成一条 `author=null` 的幽灵评论 —— 那更难查。
 *
 * `pluginId` / `status` 也在投影里（审核域与审计元数据要读），但**都不进 wire**：
 * `toWireReview()` 只投影契约 `reviewSchema` 的五个字段。
 */
function selectReviews(db: CorumCloudDb) {
  return db
    .select({
      id: pluginReviews.id,
      pluginId: pluginReviews.pluginId,
      userId: pluginReviews.userId,
      rating: pluginReviews.rating,
      body: pluginReviews.body,
      status: pluginReviews.status,
      createdAt: pluginReviews.createdAt,
      authorName: users.displayName,
      authorStatus: users.status,
    })
    .from(pluginReviews)
    .innerJoin(users, eq(users.id, pluginReviews.userId))
}