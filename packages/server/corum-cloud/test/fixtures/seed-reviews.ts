import { randomUUID } from 'node:crypto'

import type { CorumCloudDb } from '../../src/db/client.js'
import { pluginReviews, pluginVersions, plugins, users } from '../../src/db/schema.js'

/**
 * **MK‑12④ 性能夹具**：造 1 万条评论（+ 噪声行）而不碰 argon2。
 *
 * 事实源：`steps/step-04-market-core.md` MK‑12④ —— 「夹具 `test/fixtures/seed-reviews.ts`
 * 造 **1 万条评论**（固定随机种子、可复跑），`GET …/reviews` 的 **p95 < 300ms**，且
 * `EXPLAIN (ANALYZE)` 命中 `(plugin_id) WHERE status='visible'` 部分索引（不得是 Seq Scan）」。
 *
 * ## 为什么直插库、不走 HTTP / 工厂
 *
 * · **绕开 argon2**：`test/helpers/factory.ts` 的 `user()` 走真 `hashPassword()`（argon2id，
 *   m=64MiB、t=3）≈ 100ms/次 —— 1 万个作者 = 17 分钟的纯哈希时间。本夹具的账号**不是
 *   登录主体**（性能用例不登录），因此按 schema 允许的形状直插：`password_hash = NULL`
 *   （`users.password_hash` 本来就允许 NULL，OAuth‑only 账户就是这个形态），
 *   `email_verified_at` 有值（评论表不读它，但让行看起来像真账号）。
 * · **1 万次 `INSERT` 也不走 HTTP**：R‑b 是「一用户一插件一条」，走 HTTP 还要 1 万个 token、
 *   1 万次限流计数。夹具的目的只有一个：**让 `plugin_reviews` 长到真实的形状**。
 *
 * ## 固定随机种子（可复跑）
 *
 * 星级与时间戳全部来自 `createSeededRandom(seed)`（mulberry32，32 位状态、纯函数、不引依赖）。
 * 同一个 `seed` ⇒ 同一个分布 ⇒ 同一批 `average`/`count`，于是「跑了两次数字不一样」
 * 这种不可复现的失败不会出现在性能用例里。**不用 `Math.random()`**：那让失败无法重放。
 *
 * ## 为什么要噪声行（10k 摊在一个插件上会让判据测不到东西）
 *
 * 若 1 万条全在一个插件上（表里只有它），`WHERE plugin_id = $1` 会命中**整张表** ⇒
 * 规划器合理地选 `Seq Scan`（实测：10k 行 / 单插件时确实是 Seq Scan，cost 更低）。那时
 * 「命中部分索引」这条判据测的是规划器的常识，而不是我们的查询写对没写对。
 * 因此夹具按真实市场的形状分两块：
 *  · **重点插件**：`SEED_FOCUS_REVIEWS = 10_000` 条（被测对象，判据就在这里）；
 *  · **噪声**：`SEED_NOISE_PLUGINS = 40` 个插件 × `SEED_NOISE_REVIEWS_PER_PLUGIN = 250` 条
 *    = 1 万条（让表总量到 2 万行、重点插件占 50%）。实测该形状下规划器选
 *    `Bitmap Index Scan on plugin_reviews_plugin_id_visible_idx`（证据摘录见
 *    `docs/user-management/server/EVIDENCE/step4-review-moderation.md`）。
 *
 * ## 不做的事（刻意的）
 *
 * · 不写 `audit_logs`（审计表有「只增不改」触发器，性能用例不需要它，也不该拖慢插入）；
 * · 不建对象存储里的 tarball（重点插件只被读评论，`tarball_key` 是假值但还是合法字符串）；
 * · 不 `ANALYZE`（调用方若要 EXPLAIN，自己 `analyze` —— 见 perf 用例：插完先 analyze，
 *   否则规划器拿的是空表的统计）。
 */

/** 重点插件的评论条数（判据 ①：一万条）。 */
export const SEED_FOCUS_REVIEWS = 10_000

/** 噪声插件个数。 */
export const SEED_NOISE_PLUGINS = 40

/** 每个噪声插件的评论条数（40 × 250 = 1 万）。 */
export const SEED_NOISE_REVIEWS_PER_PLUGIN = 250

/** 缺省随机种子（改成别的值就换一批分布，判据不变）。 */
export const SEED_REVIEWS_RANDOM_SEED = 0x5eed_1234

/** 评论正文的最小长度档（贴近真实：短评也有，长评也有；影响行宽/页数，见文件头）。 */
const BODY_TEMPLATE =
  '在真机上跑了一周才来评：安装顺利、检索命中正常、插件面板与设置项都在位。' +
  '扣分的地方是文档里的示例偏少，遇到 dsh 版本差异时要自己翻源码。'

/**
 * **固定种子 PRNG**（mulberry32）：32 位状态、周期 2^32、同 seed 同序列。
 *
 * 选它而不是 `seedrandom` 之类：本仓不带「只为测试造随机」的依赖，而 mulberry32 十行就能
 * 写完，且它的分布对「1..5 星」「时间抖动」这种用途完全够（不是密码学用途）。
 */
export function createSeededRandom(seed: number = SEED_REVIEWS_RANDOM_SEED): () => number {
  let state = seed >>> 0
  return function next(): number {
    state = (state + 0x6d2b_79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

/** 夹具的产物：调用方拿 id/name 发请求或回查。 */
export interface SeededReviews {
  readonly focusPluginId: string
  readonly focusPluginName: string
  readonly noisePluginIds: readonly string[]
  /** `plugin_reviews` 里本次插入的总行数（重点 + 噪声）。 */
  readonly totalReviews: number
  /** 本次新建的作者数（`users` 行）。 */
  readonly reviewerCount: number
  /** 插入耗时（毫秒；证据里要能写出「造数多久」）。 */
  readonly elapsedMs: number
}

export interface SeedReviewsOptions {
  /** 重点插件的包名（缺省带随机后缀；同一库内多次调用请自己给不同的名字）。 */
  readonly focusPluginName?: string | undefined
  /** 覆盖：重点插件的评论条数（缺省 `SEED_FOCUS_REVIEWS`）。 */
  readonly focusReviews?: number | undefined
  /** 覆盖：噪声插件个数（缺省 `SEED_NOISE_PLUGINS`）。 */
  readonly noisePlugins?: number | undefined
  /** 覆盖：每个噪声插件的评论条数（缺省 `SEED_NOISE_REVIEWS_PER_PLUGIN`）。 */
  readonly noiseReviewsPerPlugin?: number | undefined
  /** 覆盖：PRNG 种子（缺省 `SEED_REVIEWS_RANDOM_SEED`）。 */
  readonly seed?: number | undefined
  /** 插入时间基准（缺省 `2026-01-01T00:00:00Z`；固定值 ⇒ 可复跑）。 */
  readonly baseTime?: Date | undefined
}

/** 单条 `INSERT` 的行数（1000 行 × 8 列 = 8000 个参数，远低于 PG 的 32767 上限）。 */
const INSERT_BATCH = 1_000

/**
 * 造「一万条评论 + 真实市场形状」的夹具。**调用方负责用隔离测试库**（`useTestDatabase()`），
 * 本函数不做任何隔离判断 —— 但它只往 `users` / `plugins` / `plugin_versions` /
 * `plugin_reviews` 插**新**行，不改不删既有数据。
 */
export async function seedReviewPerfFixture(
  db: CorumCloudDb,
  options: SeedReviewsOptions = {},
): Promise<SeededReviews> {
  const startedAt = Date.now()
  const focusReviews = options.focusReviews ?? SEED_FOCUS_REVIEWS
  const noisePlugins = options.noisePlugins ?? SEED_NOISE_PLUGINS
  const noisePerPlugin = options.noiseReviewsPerPlugin ?? SEED_NOISE_REVIEWS_PER_PLUGIN
  const random = createSeededRandom(options.seed ?? SEED_REVIEWS_RANDOM_SEED)
  const baseTime = options.baseTime ?? new Date('2026-01-01T00:00:00.000Z')

  const suffix = randomUUID().slice(0, 8)
  const focusPluginName = options.focusPluginName ?? `perf-reviewed-${suffix}`

  // ── 账号：1 个发布者 + N 个评论作者（password_hash = NULL，见文件头）──────────
  // 发布者单独一个（`plugins.owner_user_id` NOT NULL ⇒ 必须有主）。
  const publisherRows = await db
    .insert(users)
    .values({
      email: `perf-publisher-${suffix}@test.corum-harness.com`,
      displayName: `perf-publisher-${suffix}`,
      publisherName: `perf-pub-${suffix}`,
      emailVerifiedAt: baseTime,
      // passwordHash 不写 ⇒ NULL（本夹具的账号不登录，见文件头）
    })
    .returning({ id: users.id })
  const publisherId = publisherRows[0]?.id
  if (publisherId === undefined) throw new Error('seedReviewPerfFixture: 发布者插入未返回行')

  // 作者数量取 max(重点插件的条数, 每个噪声插件的条数)：
  // (plugin_id, user_id) 唯一 ⇒ 同一插件内不能复用作者，跨插件可以。
  const reviewerCount = Math.max(focusReviews, noisePerPlugin)
  const reviewerIds = await insertReviewers(db, reviewerCount, suffix, baseTime)

  // ── 插件：重点插件 + 噪声插件（status='active'、都有 approved 版本）─────────
  const pluginRows = await db
    .insert(plugins)
    .values([
      { ownerUserId: publisherId, name: focusPluginName, displayName: '性能夹具 · 重点插件' },
      ...Array.from({ length: noisePlugins }, (_, index) => ({
        ownerUserId: publisherId,
        name: `perf-noise-${suffix}-${index + 1}`,
        displayName: `性能夹具 · 噪声插件 ${index + 1}`,
      })),
    ])
    .returning({ id: plugins.id, name: plugins.name })

  const focusPlugin = pluginRows[0]
  if (focusPlugin === undefined) throw new Error('seedReviewPerfFixture: 重点插件插入未返回行')
  const noisePluginIds = pluginRows.slice(1).map((row) => row.id)

  // 可见性判据要求「存在 approved 版本」（`publiclyVisiblePluginFilter`）⇒ 每个插件给一个。
  // 版本行只填 schema 里 NOT NULL 的列（tarball 对象并不存在：本夹具只读评论面）。
  await db.insert(pluginVersions).values(
    pluginRows.map((row) => ({
      pluginId: row.id,
      version: '1.0.0',
      tarballKey: `plugins/${row.id}/1.0.0/${row.name}-1.0.0.tgz`,
      tarballSha256: '0'.repeat(64),
      tarballIntegrity: `sha512-${Buffer.alloc(64).toString('base64')}`,
      tarballShasum: '0'.repeat(40),
      sizeBytes: 1024,
      manifest: { name: row.name, version: '1.0.0' },
      auditStatus: 'approved' as const,
      createdAt: baseTime,
      reviewedAt: baseTime,
    })),
  )

  // ── 评论：重点插件 1 万条 + 噪声（同一条 `INSERT` 通道，见文件头「不走 HTTP」）──
  // created_at 用「基准时间 + 递增秒」而不是 now()：同一 seed 的两次运行得到**同一批时间戳**，
  // 于是 `ORDER BY created_at DESC, id` 的分页序也逐字可复跑。
  const rows: Array<typeof pluginReviews.$inferInsert> = []
  for (let index = 0; index < focusReviews; index += 1) {
    const rating = 1 + Math.floor(random() * 5)
    const createdAt = new Date(baseTime.getTime() + index * 1_000)
    rows.push({
      pluginId: focusPlugin.id,
      userId: reviewerIds[index % reviewerIds.length] as string,
      rating,
      body: `${BODY_TEMPLATE}（重点 ${index + 1}）`,
      createdAt,
      updatedAt: createdAt,
    })
  }
  for (const pluginId of noisePluginIds) {
    for (let index = 0; index < noisePerPlugin; index += 1) {
      const rating = 1 + Math.floor(random() * 5)
      const createdAt = new Date(baseTime.getTime() + index * 1_000 + 500)
      rows.push({
        pluginId,
        userId: reviewerIds[index % reviewerIds.length] as string,
        rating,
        body: `${BODY_TEMPLATE}（噪声 ${index + 1}）`,
        createdAt,
        updatedAt: createdAt,
      })
    }
  }

  for (let offset = 0; offset < rows.length; offset += INSERT_BATCH) {
    await db.insert(pluginReviews).values(rows.slice(offset, offset + INSERT_BATCH))
  }

  return {
    focusPluginId: focusPlugin.id,
    focusPluginName,
    noisePluginIds,
    totalReviews: rows.length,
    reviewerCount,
    elapsedMs: Date.now() - startedAt,
  }
}

/** 批量插作者（`users`；`password_hash` 保持 NULL）。返回 id 数组，顺序与邮箱序号一致。 */
async function insertReviewers(
  db: CorumCloudDb,
  count: number,
  suffix: string,
  verifiedAt: Date,
): Promise<string[]> {
  const ids: string[] = []
  for (let offset = 0; offset < count; offset += INSERT_BATCH) {
    const batch = Array.from(
      { length: Math.min(INSERT_BATCH, count - offset) },
      (_, index) => {
        const serial = offset + index + 1
        return {
          email: `perf-reviewer-${suffix}-${serial}@test.corum-harness.com`,
          displayName: `性能作者 ${serial}`,
          emailVerifiedAt: verifiedAt,
        }
      },
    )
    const inserted = await db.insert(users).values(batch).returning({ id: users.id })
    for (const row of inserted) ids.push(row.id)
  }
  return ids
}