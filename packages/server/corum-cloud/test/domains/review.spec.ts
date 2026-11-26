import { beforeEach, describe, expect, it } from 'vitest'

import { expectDbError, useTestDatabase } from '../helpers/db.js'
import { createFactory, uniqueName } from '../helpers/factory.js'
import type { InjectResponse } from '../helpers/app.js'
import {
  API,
  auditRows,
  bearer,
  loginAccount,
  registerAndVerify,
  resetRateLimits,
  useAuthHarness,
} from '../auth/support.js'

/**
 * **review 域骨架用例**（Step 5 的 MK-11 / R-a~R-d / AD-g）。
 *
 * 断言的是评论域**已在 DB 层生效**的不变量：
 *  · `rating` ∈ [1,5]（CHECK，0 与 6 都要被拒）；
 *  · `(plugin_id, user_id)` 唯一 ⇒ 一个用户对一个插件只能有一条评论（改评是 UPDATE）；
 *  · `status` 默认 `visible`，`hidden` 是审核下架（不删行）；
 *  · `user_id` 是 `ON DELETE RESTRICT`（有评论的账号不能直接删 ⇒ AUTH-9 必须先匿名化）；
 *  · `plugin_reviews(plugin_id) WHERE status='visible'` 部分索引存在（评分聚合的读路径）。
 *
 * Step 5 落地 `POST/PATCH/DELETE .../reviews` 后在其后追加 HTTP 用例。
 */

describe('review 域 · DB 契约（MK-11、AD-g、§6.6 部分索引）', () => {
  const database = useTestDatabase()
  const factory = () => createFactory(database.db)

  it('rating 必须在 1..5：0 / 6 / 负数都被 CHECK 拒（23514）', async () => {
    const plugin = await factory().publishedPlugin()
    await expectDbError(factory().review({ pluginId: plugin.plugin.id, rating: 0 }), '23514')
    await expectDbError(factory().review({ pluginId: plugin.plugin.id, rating: 6 }), '23514')
    await expectDbError(factory().review({ pluginId: plugin.plugin.id, rating: -1 }), '23514')

    for (const rating of [1, 2, 3, 4, 5]) {
      const review = await factory().review({ pluginId: plugin.plugin.id, rating })
      expect(review.rating).toBe(rating)
    }
  })

  it('(plugin_id, user_id) 唯一：同一人第二条评论被拒（23505），改评只能 UPDATE', async () => {
    const plugin = await factory().publishedPlugin()
    const reviewer = await factory().user()
    const first = await factory().review({
      pluginId: plugin.plugin.id,
      userId: reviewer.id,
      rating: 3,
      body: '还行',
    })

    await expectDbError(
      factory().review({ pluginId: plugin.plugin.id, userId: reviewer.id, rating: 5 }),
      '23505',
    )

    const [updated] = await database.sql.unsafe<Array<{ rating: number; body: string }>>(
      `update public.plugin_reviews set rating = $1, body = $2, updated_at = now()
        where id = $3 returning rating, body`,
      [5, '改成五星', first.id],
    )
    expect(updated).toMatchObject({ rating: 5, body: '改成五星' })
  })

  it('status 默认 visible；可以下架成 hidden 且行仍保留（AD-g）', async () => {
    const plugin = await factory().publishedPlugin()
    const visible = await factory().review({ pluginId: plugin.plugin.id })
    expect(visible.status).toBe('visible')

    await database.sql.unsafe(
      `update public.plugin_reviews set status = 'hidden' where id = $1`,
      [visible.id],
    )
    const [row] = await database.sql.unsafe<Array<{ status: string }>>(
      'select status from public.plugin_reviews where id = $1',
      [visible.id],
    )
    expect(row?.status).toBe('hidden')

    await expectDbError(
      database.sql.unsafe(
        `update public.plugin_reviews set status = 'removed' where id = $1`,
        [visible.id],
      ),
      '22P02',
    )
  })

  it('有评论的账号不能直接删：user FK 是 ON DELETE RESTRICT（定义层面断言）', async () => {
    // 与 market 的 owner FK 同一口径：`users` 的删除路径当前被审计 FK + 语句级只增触发器
    // 挡住（42501，见 auth.spec 的实测口径），所以这里断言 FK **定义**（r = RESTRICT）。
    const [row] = await database.sql.unsafe<Array<{ deltype: string }>>(
      `select confdeltype as deltype from pg_constraint
        where conname = 'plugin_reviews_user_id_users_id_fk'`,
    )
    expect(row?.deltype).toBe('r')
  })

  it('删插件时评论随插件 cascade（评论不脱离插件存在）', async () => {
    const { plugin } = await factory().publishedPlugin()
    const review = await factory().review({ pluginId: plugin.id })
    await database.sql.unsafe('delete from public.plugins where id = $1', [plugin.id])
    const [left] = await database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.plugin_reviews where id = $1',
      [review.id],
    )
    expect(left?.n).toBe(0)
  })

  it('聚合读路径：可见评论的平均分与条数（hidden 不参与）', async () => {
    const { plugin } = await factory().publishedPlugin()
    for (const rating of [5, 3]) {
      await factory().review({ pluginId: plugin.id, rating })
    }
    const hidden = await factory().review({ pluginId: plugin.id, rating: 1 })
    await database.sql.unsafe(
      `update public.plugin_reviews set status = 'hidden' where id = $1`,
      [hidden.id],
    )

    const [stats] = await database.sql.unsafe<Array<{ count: number; average: number }>>(
      `select count(*)::int as count, avg(rating)::float as average
         from public.plugin_reviews
        where plugin_id = $1 and status = 'visible'`,
      [plugin.id],
    )
    expect(stats?.count).toBe(2)
    expect(stats?.average).toBe(4)
  })

  it('§6.6 的可见评论部分索引存在（MK-12④ 的 EXPLAIN 判据对象）', async () => {
    const [row] = await database.sql.unsafe<Array<{ indexdef: string }>>(
      `select indexdef from pg_indexes
        where schemaname = 'public' and indexname = 'plugin_reviews_plugin_id_visible_idx'`,
    )
    expect(row?.indexdef).toContain("WHERE (status = 'visible'::plugin_review_status)")
  })
})

/**
 * MK‑11 · 评分评论 HTTP 面（**真 token**，不伪造 actor）。
 *
 * 判据逐条对应 `steps/step-04-market-core.md` MK‑11①–⑥，外加分页与聚合正确性：
 *  ① 二次 POST 覆盖同一行 + 推进 `updated_at`；
 *  ② `rating` 越界（0 / 6 / 小数 / 字符串）⇒ 400；
 *  ③ 只能改/删**自己的**评论（他人 403）；
 *  ④ 作者自评 ⇒ 403 `self_review`；
 *  ⑤ 未登录 POST/PATCH/DELETE ⇒ 401；
 *  ⑥ `email_verified_at IS NULL` ⇒ 403 `email_unverified`（F‑9）。
 *
 * 用 `useAuthHarness()`（真注册 → 真验证邮箱 → 真登录拿 access token）⇒ 「Bearer 守卫 →
 * actor → 领域调用」整条链是真的。限流桶按用例重置（`resetRateLimits`），否则前面用例
 * 注册/登录/评论累计的额度会把这些断言打成 429。
 */
describe('MK-11 · 评分评论 HTTP（真 token、真路由）', () => {
  const harness = useAuthHarness()
  const factory = () => createFactory(harness.database.db)

  beforeEach(() => {
    // review 桶是 10/h（ip+account）、register 桶 5/h（ip）⇒ 用例之间必须清计数
    resetRateLimits(harness)
  })

  /** 注册 + 验证邮箱 + 真登录，返回 `{ userId, headers }`。 */
  async function signedIn(): Promise<{ userId: string; headers: Record<string, string> }> {
    const account = await registerAndVerify(harness)
    const session = await loginAccount(harness, {
      email: account.email,
      password: account.password,
    })
    return { userId: account.userId, headers: bearer(session.accessToken) }
  }

  function reviewsPath(name: string): string {
    return `${API}/market/plugins/${name}/reviews`
  }

  function reviewPath(id: string): string {
    return `${API}/market/reviews/${id}`
  }

  /** 一个公开可见的插件（`status='active'` + 一个 approved 版本）。 */
  async function publicPlugin(): Promise<{ id: string; name: string; ownerUserId: string }> {
    const { plugin } = await factory().publishedPlugin({ name: uniqueName('reviewed-plugin') })
    return { id: plugin.id, name: plugin.name, ownerUserId: plugin.ownerUserId }
  }

  /** 统一错误信封（BE-4）的读取：只取 `error` 体，断言 `code`/`message`/`details`。 */
  function errorOf(res: InjectResponse): {
    code: string
    message: string
    details?: Record<string, unknown> | undefined
  } {
    return res.json<{
      error: { code: string; message: string; details?: Record<string, unknown> }
    }>().error
  }

  it('① 二次 POST 覆盖同一条评论（不新增行）并推进 updated_at', async () => {
    const plugin = await publicPlugin()
    const reviewer = await signedIn()

    const first = await harness.api.post(
      reviewsPath(plugin.name),
      { rating: 5, body: '很好用' },
      { headers: reviewer.headers },
    )
    expect(first.statusCode, first.body).toBe(201)
    const created = first.json<{ review: { id: string; rating: number; body: string } }>().review

    // 把这条的 updated_at 拨到一小时前：覆盖后必须被推回「现在」，这条判据才可断言
    await harness.database.sql.unsafe(
      `update public.plugin_reviews set updated_at = now() - interval '1 hour' where id = $1`,
      [created.id],
    )

    const second = await harness.api.post(
      reviewsPath(plugin.name),
      { rating: 4, body: '改成四星' },
      { headers: reviewer.headers },
    )
    expect(second.statusCode, second.body).toBe(201)
    const replaced = second.json<{ review: { id: string; rating: number; body: string } }>().review

    // 同一行（不新增）+ 内容被覆盖
    expect(replaced.id).toBe(created.id)
    expect(replaced).toMatchObject({ rating: 4, body: '改成四星' })

    const [row] = await harness.database.sql.unsafe<
      Array<{ n: number; rating: number; fresh: boolean }>
    >(
      `select count(*)::int as n,
              min(rating)::int as rating,
              bool_and(updated_at > now() - interval '5 minutes') as fresh
         from public.plugin_reviews
        where plugin_id = $1`,
      [plugin.id],
    )
    expect(row?.n, '二次 POST 不该新增行').toBe(1)
    expect(row?.rating).toBe(4)
    expect(row?.fresh, 'updated_at 必须被推进').toBe(true)
  })

  it('② rating 越界（0 / 6 / 小数 / 字符串）⇒ 400，且一行都没落库', async () => {
    const plugin = await publicPlugin()
    const reviewer = await signedIn()

    for (const rating of [0, 6, 4.5, '5']) {
      const res = await harness.api.post(
        reviewsPath(plugin.name),
        { rating, body: '越界' },
        { headers: reviewer.headers },
      )
      expect(res.statusCode, `rating=${String(rating)}: ${res.body}`).toBe(400)
      expect(errorOf(res).code).toBe('validation_failed')
    }

    const [left] = await harness.database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.plugin_reviews where plugin_id = $1',
      [plugin.id],
    )
    expect(left?.n).toBe(0)
  })

  it('③ 只能改/删自己的：他人 PATCH / DELETE ⇒ 403', async () => {
    const plugin = await publicPlugin()
    const author = await signedIn()
    const other = await signedIn()

    const created = await harness.api.post(
      reviewsPath(plugin.name),
      { rating: 3, body: '一般' },
      { headers: author.headers },
    )
    const reviewId = created.json<{ review: { id: string } }>().review.id

    const patch = await harness.api.patch(
      reviewPath(reviewId),
      { rating: 1 },
      { headers: other.headers },
    )
    expect(patch.statusCode, patch.body).toBe(403)
    expect(errorOf(patch).code).toBe('review_not_owned')

    const del = await harness.api.del(reviewPath(reviewId), { headers: other.headers })
    expect(del.statusCode, del.body).toBe(403)

    // 原作者的评论没被改、也没被隐藏
    const [row] = await harness.database.sql.unsafe<Array<{ rating: number; status: string }>>(
      'select rating, status from public.plugin_reviews where id = $1',
      [reviewId],
    )
    expect(row).toMatchObject({ rating: 3, status: 'visible' })
  })

  it('④ 作者不能评自己的插件 ⇒ 403 self_review', async () => {
    const owner = await signedIn()
    const { plugin } = await factory().publishedPlugin({
      name: uniqueName('owned-plugin'),
      ownerUserId: owner.userId,
    })

    const res = await harness.api.post(
      reviewsPath(plugin.name),
      { rating: 5, body: '自吹自擂' },
      { headers: owner.headers },
    )
    expect(res.statusCode, res.body).toBe(403)
    expect(errorOf(res).code).toBe('self_review')

    const [left] = await harness.database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.plugin_reviews where plugin_id = $1',
      [plugin.id],
    )
    expect(left?.n).toBe(0)
  })

  it('⑤ 未登录的 POST / PATCH / DELETE ⇒ 401（不带 token 与坏 token 都算）', async () => {
    const plugin = await publicPlugin()

    const post = await harness.api.post(reviewsPath(plugin.name), { rating: 5, body: '匿名' })
    expect(post.statusCode, post.body).toBe(401)
    expect(errorOf(post).code).toBe('unauthorized')

    const bogus = await harness.api.post(reviewsPath(plugin.name), {
      rating: 5,
      body: '坏 token',
    }, { headers: { authorization: 'Bearer not-a-jwt' } })
    expect(bogus.statusCode, bogus.body).toBe(401)
    expect(errorOf(bogus).code).toBe('token_invalid')

    const someUuid = '11111111-1111-4111-8111-111111111111'
    expect((await harness.api.patch(reviewPath(someUuid), { rating: 5 })).statusCode).toBe(401)
    expect((await harness.api.del(reviewPath(someUuid))).statusCode).toBe(401)
  })

  it('⑥ 邮箱未验证的用户 POST ⇒ 403 email_unverified（F-9）', async () => {
    const plugin = await publicPlugin()
    const reviewer = await signedIn()
    // Token 仍然有效（Bearer 不看 email_verified ⇒ 这是 F-9 在**业务层**的闸门，不是鉴权）
    await harness.database.sql.unsafe(
      'update public.users set email_verified_at = null where id = $1',
      [reviewer.userId],
    )

    const res = await harness.api.post(
      reviewsPath(plugin.name),
      { rating: 5, body: '没验邮箱' },
      { headers: reviewer.headers },
    )
    expect(res.statusCode, res.body).toBe(403)
    expect(errorOf(res).code).toBe('email_unverified')

    const [left] = await harness.database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.plugin_reviews where plugin_id = $1',
      [plugin.id],
    )
    expect(left?.n).toBe(0)
  })

  it('GET 列表公开可达：只含 visible、含作者展示名，注销用户显示「已注销用户」', async () => {
    const plugin = await publicPlugin()
    const visibleAuthor = await factory().user({ displayName: '可见作者' })
    await factory().review({ pluginId: plugin.id, userId: visibleAuthor.id, rating: 5, body: '好' })
    const hiddenAuthor = await factory().user()
    const hidden = await factory().review({
      pluginId: plugin.id,
      userId: hiddenAuthor.id,
      rating: 1,
      body: '被屏蔽',
      status: 'hidden',
    })
    const gone = await factory().user({ status: 'anonymized', displayName: '张三' })
    await factory().review({ pluginId: plugin.id, userId: gone.id, rating: 3, body: '注销前的评论' })

    const res = await harness.api.get(reviewsPath(plugin.name))
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json<{
      count: number
      reviews: Array<{ id: string; author: string; rating: number; body: string; createdAt: string }>
    }>()

    expect(body.count).toBe(2)
    expect(body.reviews.map((r) => r.id)).not.toContain(hidden.id)
    const authors = body.reviews.map((r) => r.author)
    // 顺序无关（`newest` 序在这一层不该被作者名绑架）⇒ 按集合比
    expect(new Set(authors)).toEqual(new Set(['已注销用户', '可见作者']))
    // `author` 是展示字符串，`createdAt` 是 ISO（契约 reviewSchema）
    for (const review of body.reviews) {
      expect(review.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/)
      expect(Object.keys(review).sort()).toEqual(['author', 'body', 'createdAt', 'id', 'rating'])
    }
  })

  it('分页：limit/offset 翻页不重不漏，聚合恒为全量口径', async () => {
    const plugin = await publicPlugin()
    for (const rating of [5, 4, 3]) {
      await factory().review({ pluginId: plugin.id, rating })
    }

    const firstPage = await harness.api.get(`${reviewsPath(plugin.name)}?limit=2`)
    expect(firstPage.statusCode, firstPage.body).toBe(200)
    const page1 = firstPage.json<{ count: number; reviews: Array<{ id: string }> }>()
    expect(page1.reviews).toHaveLength(2)
    // count 是全量（不是这一页的长度）
    expect(page1.count).toBe(3)

    const secondPage = await harness.api.get(`${reviewsPath(plugin.name)}?limit=2&offset=2`)
    const page2 = secondPage.json<{ count: number; reviews: Array<{ id: string }> }>()
    expect(page2.reviews).toHaveLength(1)
    expect(page2.count).toBe(3)

    const seen = [...page1.reviews, ...page2.reviews].map((r) => r.id)
    expect(new Set(seen).size, '翻页不该重复').toBe(3)

    // sort 两个枚举都收（helpful 暂无信号列，等价 newest，见 repo 注释）
    for (const sort of ['newest', 'helpful']) {
      const res = await harness.api.get(`${reviewsPath(plugin.name)}?sort=${sort}`)
      expect(res.statusCode, `${sort}: ${res.body}`).toBe(200)
    }
    // 越界页大小 ⇒ 400（契约 pageLimitSchema ≤ 50）
    expect((await harness.api.get(`${reviewsPath(plugin.name)}?limit=51`)).statusCode).toBe(400)
  })

  it('聚合正确：average / count / distribution 只算 visible，hidden 不参与', async () => {
    const plugin = await publicPlugin()
    for (const rating of [5, 3, 1]) {
      await factory().review({ pluginId: plugin.id, rating })
    }
    const hiddenAuthor = await factory().user()
    const hidden = await factory().review({
      pluginId: plugin.id,
      userId: hiddenAuthor.id,
      rating: 5,
      status: 'visible',
    })
    await harness.database.sql.unsafe(
      `update public.plugin_reviews set status = 'hidden' where id = $1`,
      [hidden.id],
    )

    const res = await harness.api.get(reviewsPath(plugin.name))
    const body = res.json<{
      average: number | null
      count: number
      distribution: Record<string, number>
    }>()
    expect(body.count).toBe(3)
    expect(body.average, '(5+3+1)/3 = 3').toBe(3)
    expect(body.distribution).toEqual({ '1': 1, '2': 0, '3': 1, '4': 0, '5': 1 })
    const total = Object.values(body.distribution).reduce((sum, n) => sum + n, 0)
    expect(total, 'distribution 合计必须等于 count').toBe(body.count)
  })

  it('0 条评论：average 为 null（不是 0）、count 0、distribution 五个键都在', async () => {
    const plugin = await publicPlugin()
    const res = await harness.api.get(reviewsPath(plugin.name))
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json<{
      average: number | null
      count: number
      distribution: Record<string, number>
      reviews: unknown[]
    }>()
    expect(body.average).toBeNull()
    expect(body.count).toBe(0)
    expect(body.distribution).toEqual({ '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 })
    expect(body.reviews).toEqual([])
  })

  it('插件不存在 / 被下架 / 无 approved 版本 ⇒ 同形 404（不泄露包名是否存在）', async () => {
    const yanked = await factory().publishedPlugin({
      name: uniqueName('yanked-plugin'),
      status: 'yanked',
    })
    const draftOnly = await factory().plugin({ name: uniqueName('draft-plugin') })
    await factory().pluginVersion(draftOnly, { auditStatus: 'draft' })

    const missing = await harness.api.get(reviewsPath(uniqueName('never-existed')))
    const yankedRes = await harness.api.get(reviewsPath(yanked.plugin.name))
    const draftRes = await harness.api.get(reviewsPath(draftOnly.name))

    for (const res of [missing, yankedRes, draftRes]) {
      expect(res.statusCode, res.body).toBe(404)
      expect(errorOf(res).code).toBe('not_found')
    }
    // 三个响应体**逐字相同**：任何差异都是一个「这个包名存在过」的信号
    expect(yankedRes.body).toBe(missing.body)
    expect(draftRes.body).toBe(missing.body)

    // POST 也走同一判据（否则可以用「提交是否 404」反查包名）
    const reviewer = await signedIn()
    const post = await harness.api.post(
      reviewsPath(yanked.plugin.name),
      { rating: 5, body: '下架了还能评？' },
      { headers: reviewer.headers },
    )
    expect(post.statusCode, post.body).toBe(404)
    expect(post.body).toBe(missing.body)
  })

  it('改/删自己的：PATCH 生效，DELETE 软删（204）后从列表与聚合里消失', async () => {
    const plugin = await publicPlugin()
    const author = await signedIn()
    const created = await harness.api.post(
      reviewsPath(plugin.name),
      { rating: 2, body: '先给两星' },
      { headers: author.headers },
    )
    const reviewId = created.json<{ review: { id: string } }>().review.id

    const patched = await harness.api.patch(
      reviewPath(reviewId),
      { rating: 5, body: '改成五星' },
      { headers: author.headers },
    )
    expect(patched.statusCode, patched.body).toBe(200)
    const afterPatch = patched.json<{ review: { id: string; rating: number; body: string } }>().review
    expect(afterPatch).toMatchObject({ id: reviewId, rating: 5, body: '改成五星' })

    const before = (await harness.api.get(reviewsPath(plugin.name))).json<{
      count: number
      average: number | null
    }>()
    expect(before.count).toBe(1)
    expect(before.average).toBe(5)

    const del = await harness.api.del(reviewPath(reviewId), { headers: author.headers })
    expect(del.statusCode, del.body).toBe(204)

    const after = (await harness.api.get(reviewsPath(plugin.name))).json<{
      count: number
      average: number | null
      reviews: unknown[]
    }>()
    expect(after.count).toBe(0)
    expect(after.average).toBeNull()
    expect(after.reviews).toEqual([])

    // 软删：行还在（审核域要看得到），status='hidden'
    const [row] = await harness.database.sql.unsafe<Array<{ status: string }>>(
      'select status from public.plugin_reviews where id = $1',
      [reviewId],
    )
    expect(row?.status).toBe('hidden')

    // 再删一次是幂等的（204），不写第二条审计
    expect((await harness.api.del(reviewPath(reviewId), { headers: author.headers })).statusCode).toBe(204)
  })

  it('PATCH 空 body / 越界 rating / 不存在的评论 ⇒ 400 / 400 / 404', async () => {
    const plugin = await publicPlugin()
    const author = await signedIn()
    const created = await harness.api.post(
      reviewsPath(plugin.name),
      { rating: 1, body: '一星' },
      { headers: author.headers },
    )
    const reviewId = created.json<{ review: { id: string } }>().review.id

    const empty = await harness.api.patch(reviewPath(reviewId), {}, { headers: author.headers })
    expect(empty.statusCode, empty.body).toBe(400)

    const bad = await harness.api.patch(
      reviewPath(reviewId),
      { rating: 9 },
      { headers: author.headers },
    )
    expect(bad.statusCode, bad.body).toBe(400)

    const missing = await harness.api.patch(
      reviewPath('22222222-2222-4222-8222-222222222222'),
      { rating: 5 },
      { headers: author.headers },
    )
    expect(missing.statusCode, missing.body).toBe(404)
  })

  it('审计：review.create / review.update / review.delete 各写一条（target 是评论 id）', async () => {
    const plugin = await publicPlugin()
    const author = await signedIn()
    const created = await harness.api.post(
      reviewsPath(plugin.name),
      { rating: 4, body: '审计用' },
      { headers: author.headers },
    )
    const reviewId = created.json<{ review: { id: string } }>().review.id
    await harness.api.patch(reviewPath(reviewId), { body: '改一下' }, { headers: author.headers })
    await harness.api.del(reviewPath(reviewId), { headers: author.headers })

    const createRows = await auditRows(harness, 'review.create', {
      userId: author.userId,
      targetId: reviewId,
    })
    expect(createRows).toHaveLength(1)
    expect(createRows[0]?.metadata).toMatchObject({ pluginId: plugin.id, rating: 4, replaced: false })

    expect(
      await auditRows(harness, 'review.update', { userId: author.userId, targetId: reviewId }),
    ).toHaveLength(1)
    expect(
      await auditRows(harness, 'review.delete', { userId: author.userId, targetId: reviewId }),
    ).toHaveLength(1)

    // 二次 POST 的审计能看出「是覆盖」（replaced=true），且仍是一条 review.create
    await harness.api.post(
      reviewsPath(plugin.name),
      { rating: 5, body: '再发一次' },
      { headers: author.headers },
    )
    const afterRepost = await auditRows(harness, 'review.create', {
      userId: author.userId,
      targetId: reviewId,
    })
    expect(afterRepost).toHaveLength(2)
    expect(afterRepost[1]?.metadata).toMatchObject({ replaced: true })
  })

  it('SEC-1 · 写端点走 review 桶（ip+account）：第 11 次 POST ⇒ 429 rate_limited', async () => {
    const plugin = await publicPlugin()
    const reviewer = await signedIn()
    const remoteAddress = '203.0.113.201'

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const res = await harness.api.post(
        reviewsPath(plugin.name),
        { rating: 5, body: `第 ${attempt} 次` },
        { headers: reviewer.headers, remoteAddress },
      )
      expect(res.statusCode, `第 ${attempt} 次：${res.body}`).toBe(201)
    }

    const blocked = await harness.api.post(
      reviewsPath(plugin.name),
      { rating: 5, body: '第 11 次' },
      { headers: reviewer.headers, remoteAddress },
    )
    expect(blocked.statusCode, blocked.body).toBe(429)
    const error = errorOf(blocked)
    expect(error.code).toBe('rate_limited')
    expect(error.details).toMatchObject({ bucket: 'review' })
    // 两维同时打满 ⇒ 报哪一维取决于判定顺序，两个都合法
    expect(['ip', 'account']).toContain(error.details?.dimension)
  })
})