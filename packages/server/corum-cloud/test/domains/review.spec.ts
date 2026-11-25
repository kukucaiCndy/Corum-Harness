import { describe, expect, it } from 'vitest'

import { expectDbError, useTestDatabase } from '../helpers/db.js'
import { createFactory } from '../helpers/factory.js'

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