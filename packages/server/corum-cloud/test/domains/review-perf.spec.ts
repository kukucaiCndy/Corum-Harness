import { describe, expect, it } from 'vitest'

import {
  buildVisibleRatingsQuery,
  buildVisibleReviewsPageQuery,
} from '../../src/domains/review/repo.js'
import { createFactory, uniqueName } from '../helpers/factory.js'
import { useTestApp } from '../helpers/app.js'
import { useTestDatabase } from '../helpers/db.js'
import {
  createSeededRandom,
  seedReviewPerfFixture,
  SEED_FOCUS_REVIEWS,
  SEED_NOISE_PLUGINS,
  SEED_NOISE_REVIEWS_PER_PLUGIN,
  SEED_REVIEWS_RANDOM_SEED,
} from '../fixtures/seed-reviews.js'

/**
 * **MK‑12 · 评分聚合进检索 + 性能门**（`steps/step-04-market-core.md` MK‑12①–④）。
 *
 * | 判据 | 断言 |
 * |---|---|
 * | ① `GET …/reviews` 的 `average`/`count`/`distribution` 正确（0 评论 `average=null`、`count=0`） | 第一组 |
 * | ② 检索响应的 `rating`/`reviewCount` 是**同一聚合值** | 第二组（同一条评论集合，两个端点对着比） |
 * | ③ `sort=rating` 生效且 0 评论的插件排在**最后** | 第三组 |
 * | ④ 1 万条评论下 `GET …/reviews` 的 p95 < 300ms **且** `EXPLAIN (ANALYZE)` 命中
 *      `plugin_reviews_plugin_id_visible_idx`（非 Seq Scan） | 第四组 |
 *
 * ## 为什么 ④ 的 EXPLAIN 打的是 `repo.buildVisibleReviewsPageQuery()`
 *
 * 判据要证明的是「**生产那句**查询命中部分索引」。若用例里另写一句「看起来差不多」的 SQL，
 * 生产语句被改坏时（例如把 `status` 过滤挪到应用层、或改写成 `status <> 'hidden'`）这条
 * 断言仍然会绿 —— 那是「证据没测被测对象」。因此查询构造在 `repo.ts` 里只有一个出口，
 * 用例拿它的 `toSQL()`（原文 + 参数）去 EXPLAIN。
 *
 * ## 隔离与「不污染 dev 库」
 *
 * `useTestDatabase()` 每个文件建一个一次性库（`corum_test_*`），落库 2 万行评论都在它里面，
 * 跑完 `DROP DATABASE … WITH (FORCE)`。本文件**不读** `DATABASE_URL` 指向的 dev 库。
 *
 * ## 夹具规模（`SEED_FOCUS_REVIEWS` / 噪声）
 *
 * 重点插件 1 万条 + 40 个噪声插件 × 250 条 = 2 万行。噪声不是为了「更好看」：若 1 万条全在
 * 一个插件上，`WHERE plugin_id = $1` 会命中整张表，规划器会（正确地）选 Seq Scan，
 * 判据就测不到查询写法。2 万行的形状下实测走 `Bitmap Index Scan on
 * plugin_reviews_plugin_id_visible_idx`（证据摘录见
 * `docs/user-management/server/EVIDENCE/step4-review-moderation.md`）。
 */
describe('MK-12 · 评分聚合进检索与性能门', () => {
  const database = useTestDatabase()
  const api = useTestApp({ database })
  const factory = () => createFactory(database.db)

  // ── ① 聚合三数正确（含 0 评论的 null 口径）──────────────────────────────────
  it('① GET reviews：average / count / distribution 正确；0 评论时 average=null、count=0', async () => {
    const { plugin } = await factory().publishedPlugin({ name: uniqueName('agg-plugin') })

    const empty = await api.get(`/api/v1/market/plugins/${plugin.name}/reviews`)
    expect(empty.statusCode, empty.body).toBe(200)
    const emptyBody = empty.json<{
      average: number | null
      count: number
      distribution: Record<string, number>
      reviews: unknown[]
    }>()
    // 「没有评价」与「大家都打了 0 星」在桌面侧是两种渲染 ⇒ 必须是 null（契约 reviewsResponseSchema）
    expect(emptyBody.average).toBeNull()
    expect(emptyBody.count).toBe(0)
    expect(emptyBody.distribution).toEqual({ '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 })
    expect(emptyBody.reviews).toEqual([])

    for (const rating of [5, 5, 4, 3, 1]) {
      await factory().review({ pluginId: plugin.id, rating })
    }
    const res = await api.get(`/api/v1/market/plugins/${plugin.name}/reviews`)
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json<{
      average: number | null
      count: number
      distribution: Record<string, number>
    }>()
    expect(body.count).toBe(5)
    // (5+5+4+3+1)/5 = 3.6
    expect(body.average).toBe(3.6)
    expect(body.distribution).toEqual({ '1': 1, '2': 0, '3': 1, '4': 1, '5': 2 })
    expect(Object.values(body.distribution).reduce((sum, n) => sum + n, 0)).toBe(body.count)
  })

  // ── ② 检索与评论列表是同一聚合值 ───────────────────────────────────────────
  it('② 检索的 rating / reviewCount 与 GET reviews 的 average / count 同源（hidden 两边都不算）', async () => {
    const mark = uniqueName('same-agg')
    const { plugin } = await factory().publishedPlugin({ name: mark })
    for (const rating of [5, 4, 2]) {
      await factory().review({ pluginId: plugin.id, rating })
    }
    // 一条 hidden：检索与评论列表都必须当它不存在（MK-13① 的读侧同一口径）
    const hidden = await factory().review({ pluginId: plugin.id, rating: 1 })
    await database.sql.unsafe(`update public.plugin_reviews set status = 'hidden' where id = $1`, [
      hidden.id,
    ])

    const search = await api.get(`/api/v1/market/search?q=${mark}`)
    expect(search.statusCode, search.body).toBe(200)
    const hit = search
      .json<{ results: Array<{ name: string; rating: number; reviewCount: number }> }>()
      .results.find((row) => row.name === plugin.name)
    expect(hit, '检索必须命中同一个插件').toBeDefined()

    const reviews = await api.get(`/api/v1/market/plugins/${plugin.name}/reviews`)
    const aggregate = reviews.json<{ average: number | null; count: number }>()

    expect(aggregate.count).toBe(3)
    expect(aggregate.average).toBe(3.67) // (5+4+2)/3 两位小数
    expect(hit?.reviewCount).toBe(aggregate.count)
    expect(hit?.rating).toBe(aggregate.average)
  })

  // ── ③ sort=rating：0 评论排最后 ─────────────────────────────────────────────
  it('③ sort=rating 生效：均值降序，且 0 评论的插件排在最后（不因 NULL/0 冒到顶）', async () => {
    const mark = uniqueName('sort-rating')
    const high = await factory().publishedPlugin({ name: `${mark}-high` })
    const low = await factory().publishedPlugin({ name: `${mark}-low` })
    const none = await factory().publishedPlugin({ name: `${mark}-none` })
    await factory().review({ pluginId: high.plugin.id, rating: 5 })
    await factory().review({ pluginId: low.plugin.id, rating: 2 })
    // 一条 hidden 也不该把 `none` 抬起来（它仍然是 0 条可见评论）
    const hiddenReview = await factory().review({ pluginId: none.plugin.id, rating: 5 })
    await database.sql.unsafe(`update public.plugin_reviews set status = 'hidden' where id = $1`, [
      hiddenReview.id,
    ])

    const res = await api.get(`/api/v1/market/search?q=${mark}&sort=rating`)
    expect(res.statusCode, res.body).toBe(200)
    const rows = res
      .json<{ results: Array<{ name: string; rating: number; reviewCount: number }> }>()
      .results.filter((row) => row.name.startsWith(mark))

    expect(rows.map((row) => row.name)).toEqual([
      `${mark}-high`,
      `${mark}-low`,
      `${mark}-none`,
    ])
    expect(rows.map((row) => row.rating)).toEqual([5, 2, 0])
    expect(rows[2]?.reviewCount).toBe(0)
  })

  // ── ④ 性能门：1 万条评论 / p95 < 300ms / EXPLAIN 命中部分索引 ────────────────
  it(
    '④ 性能门：1 万条评论下 GET reviews p95 < 300ms，且 EXPLAIN 命中 plugin_reviews_plugin_id_visible_idx',
    async () => {
      const seeded = await seedReviewPerfFixture(database.db, {
        focusPluginName: uniqueName('perf-focus'),
      })
      expect(seeded.totalReviews).toBe(
        SEED_FOCUS_REVIEWS + SEED_NOISE_PLUGINS * SEED_NOISE_REVIEWS_PER_PLUGIN,
      )

      // 规划器若没有统计，会拿空表估（可能选 Seq Scan / 估错行数）⇒ 先 ANALYZE，再跑判据。
      await database.sql.unsafe('analyze public.plugin_reviews')
      await database.sql.unsafe('analyze public.users')
      await database.sql.unsafe('analyze public.plugins')

      // ── p95：真 HTTP（真路由、真 SQL、真 JSON 序列化），跑 20 次 ─────────────
      const runs = 20
      const durations: number[] = []
      let lastCount = -1
      for (let index = 0; index < runs; index += 1) {
        const startedAt = performance.now()
        const res = await api.get(`/api/v1/market/plugins/${seeded.focusPluginName}/reviews`)
        durations.push(performance.now() - startedAt)
        expect(res.statusCode, res.body).toBe(200)
        // 聚合确实是 1 万条（不是空跑一个 0 评论的插件）
        lastCount = res.json<{ count: number }>().count
      }
      expect(lastCount).toBe(SEED_FOCUS_REVIEWS)

      const sorted = [...durations].sort((left, right) => left - right)
      // nearest-rank：n=20 ⇒ 第 19 个（0-based 18）就是 p95
      const p95 = sorted[Math.ceil(0.95 * runs) - 1] as number
      const max = sorted[sorted.length - 1] as number

      // ── EXPLAIN (ANALYZE)：打生产那句 SQL（同一个构造出口）──────────────────
      const listPlan = await explain(database, buildVisibleReviewsPageQuery(
        database.db,
        seeded.focusPluginId,
        { limit: 20, offset: 0 },
      ))
      const aggregatePlan = await explain(
        database,
        buildVisibleRatingsQuery(database.db, seeded.focusPluginId),
      )

      // 证据：p95 数字与两条计划摘录（父 agent / CI 日志里要能直接读到）
      console.log(
        [
          '',
          '── MK-12④ 性能门（1 万条评论）──────────────────────────────',
          `评论总数：${seeded.totalReviews}（重点 ${SEED_FOCUS_REVIEWS} + 噪声 ${SEED_NOISE_PLUGINS}×${SEED_NOISE_REVIEWS_PER_PLUGIN}）`,
          `造数耗时：${seeded.elapsedMs}ms；随机种子：${SEED_REVIEWS_RANDOM_SEED}`,
          `GET reviews × ${runs}：p50=${sorted[Math.ceil(0.5 * runs) - 1]?.toFixed(1)}ms ` +
            `p95=${p95.toFixed(1)}ms max=${max.toFixed(1)}ms`,
          '── EXPLAIN (ANALYZE) · 列表 ────────────────────────────────',
          excerpt(listPlan),
          '── EXPLAIN (ANALYZE) · 聚合（average/count/distribution）────',
          excerpt(aggregatePlan),
        ].join('\n'),
      )

      // 两者必须**同时**满足（MK-12④ 的原文：「两者同时满足」）
      expect(p95, `p95=${p95.toFixed(1)}ms 必须 < 300ms`).toBeLessThan(300)

      for (const [label, plan] of [
        ['列表', listPlan],
        ['聚合', aggregatePlan],
      ] as const) {
        expect(plan, `${label}查询必须用上部分索引`).toContain(
          'plugin_reviews_plugin_id_visible_idx',
        )
        expect(plan, `${label}查询不得退化成 plugin_reviews 的 Seq Scan`).not.toMatch(
          /Seq Scan on (public\.)?plugin_reviews\b/,
        )
      }

      // 夹具自证：噪声行确实在库里（否则「索引命中」可能只是因为表太小）。
      //
      // **只统计本次夹具造的插件**（`focus + noise`），不是整张表：本文件与 ①②③ 共用一个
      // 一次性库，那三条用例各自也往 `plugin_reviews` 插了行（5 + 4 + 3 = 12 条 / 5 个插件）。
      // 整表 count 会让这条自证变成「依赖用例执行顺序」——实测首次全量跑就因此红在
      // `expected 20012 to be 20000`，而当时代码与夹具都正确（2 万条一条不少）。
      // 判据要的是「本次夹具的行都在」，所以按 plugin_id 收窄：
      const seededIds: string[] = [seeded.focusPluginId, ...seeded.noisePluginIds]
      const placeholders = seededIds.map((_, index) => `$${index + 1}`).join(', ')
      const [totals] = await database.sql.unsafe<Array<{ total: number; plugins: number }>>(
        `select count(*)::int as total, count(distinct plugin_id)::int as plugins
           from public.plugin_reviews
          where plugin_id in (${placeholders})`,
        seededIds,
      )
      expect(totals?.total).toBe(seeded.totalReviews)
      expect(totals?.plugins).toBe(SEED_NOISE_PLUGINS + 1)
    },
    // 建 2 万行 + 20 次请求：给足预算（vitest 配置的缺省 20s 对夹具偏紧）
    120_000,
  )

  // 夹具自身的可复跑性：同一个种子必须给出同一个序列（「重跑数字变了」不该出现在性能用例里）
  it('夹具：固定种子 ⇒ 固定随机序列（同一 seed 两次一致，不同 seed 不同）', () => {
    const first = createSeededRandom(SEED_REVIEWS_RANDOM_SEED)
    const second = createSeededRandom(SEED_REVIEWS_RANDOM_SEED)
    const other = createSeededRandom(SEED_REVIEWS_RANDOM_SEED + 1)
    const firstSeries = Array.from({ length: 8 }, () => Math.floor(first() * 5) + 1)
    const secondSeries = Array.from({ length: 8 }, () => Math.floor(second() * 5) + 1)
    const otherSeries = Array.from({ length: 8 }, () => Math.floor(other() * 5) + 1)
    expect(secondSeries).toEqual(firstSeries)
    expect(otherSeries).not.toEqual(firstSeries)
    // 星级全部落在 1..5（夹具只造合法数据；CHECK 也在库里兜着）
    for (const rating of firstSeries) expect(rating).toBeGreaterThanOrEqual(1)
    for (const rating of firstSeries) expect(rating).toBeLessThanOrEqual(5)
  })
})

/** drizzle 查询对象（`toSQL()` 的产物）⇒ `EXPLAIN (ANALYZE, BUFFERS)` 的计划文本。 */
async function explain(
  database: ReturnType<typeof useTestDatabase>,
  query: { toSQL(): { sql: string; params: unknown[] } },
): Promise<string> {
  const built = query.toSQL()
  // `unsafe(query, params)` 用的是 `$1` 占位符，与 drizzle `toSQL()` 的输出逐字对齐。
  const rows = await database.sql.unsafe<Array<Record<string, string>>>(
    `explain (analyze, buffers) ${built.sql}`,
    built.params as never,
  )
  return rows.map((row) => String(row['QUERY PLAN'] ?? '')).join('\n')
}

/** 计划摘录（证据用：前 18 行足够看出扫了哪个索引/表）。 */
function excerpt(plan: string): string {
  return plan.split('\n').slice(0, 18).join('\n')
}