import { and, asc, eq, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'

import {
  CLOUD_API_PREFIX,
  cloudIdSchema,
  marketPluginDetailSchema,
  marketSearchResponseSchema,
  type MarketPluginDetail,
  type MarketSearchQuery,
  type MarketSearchResponse,
  type MarketSearchSort,
  type SearchResult,
} from '@corum/corum-cloud-contract'

import type { CorumCloudDb } from '../../db/client.js'
import { pluginVersions, plugins, users } from '../../db/schema.js'
import { StorageKeyError, StorageObjectNotFoundError, type ObjectStorage } from '../../storage/index.js'
import { countVisibleRatingsByValue } from '../review/repo.js'
import {
  isPluginActive,
  isVersionPubliclyVisible,
  publiclyVisiblePluginFilter,
  VERSION_VISIBLE_AUDIT_STATUS,
} from './visibility.js'

/**
 * 市场域 · **检索（M‑e）与详情（M‑g）**（`steps/step-04-market-core.md` MK‑6 / M‑g）。
 *
 * 事实源：`reference/api.md` §5.4 的 M‑e `GET /market/search` 与 M‑g
 * `GET /market/plugins/:name`；契约符号是 `corum-cloud-contract` 的
 * `searchResultSchema` / `marketSearchResponseSchema` / `marketPluginDetailSchema` ——
 * **本文件不另写一份形状**（T‑4：wire 形状不变是硬要求，桌面 `pluginManager.search`
 * 与 `PluginsPage.tsx` 的 `SearchResult` 都 import 同一个符号）。
 *
 * 分工线（与 `categories.ts` / `registry.ts` / `upload.ts` 一致）：本文件只做**判据与形状**，
 * 不装路由、不读 `request`、不限流（那是 `routes.ts` 的 wire 层）。
 *
 * ## 六条判据（对应 MK‑6 ①–⑤ 与 M‑g）
 *
 * ① **字段集严格等于契约**：出参由 `marketSearchResponseSchema.parse()` 生成，
 *    `pluginId` / `auditStatus` / `tarballKey` 这类内部字段**根本没进投影**
 *    （不是「拼完再删」——删字段的写法会在下一次加列时漏掉）。`installed` 服务端恒 `false`
 *    （云端不知道本机装了什么，host 按 loader entries 覆盖，见契约注释）。
 * ② **可见性只有一个判据**：WHERE 里是 `publiclyVisiblePluginFilter(db)`（F‑6 的 EXISTS 形态，
 *    与 M‑f 分类计数同一个函数）。`plugins.status='active'` ∧ 存在 `audit_status='approved'`
 *    的版本 —— yank 之后三处（检索 / packument / tarball）同时消失靠的就是这句话。
 * ③ **`q` 走 pg_trgm**：name 与 description 各有一个 GIN trigram 索引
 *    （`plugins_name_trgm_idx` / `plugins_description_trgm_idx`，`0001_init.sql` 底部手写段）。
 *    命中条件是 `(name)::text ILIKE '%q%' OR description ILIKE '%q%'` —— **不是** `%` 算子。
 *    实测：`gin_trgm_ops` 服务的是 `LIKE/ILIKE/正则`这一组，`%` 不在其可索引算子集里，
 *    带 `%` 分支时整条 OR 退化成 `Filter`（规划器连 trgm 索引都不看）。`similarity()`
 *    只出现在**排序**里（对已命中集合打分，不需要索引）。详见证据文档 §2③。
 * ④ **分页与总数**：`limit ≤ 50`（契约 `pageLimitSchema` 已封顶，路由层再过一次
 *    `validateQuery`）、`offset` 从 0 起；`total` = **同一 WHERE** 的插件总数（不是本页行数）。
 * ⑤ **类型口径**：`date` 是 `toISOString()`（UTC 带毫秒，`cloudTimestampSchema` 口径）、
 *    `score` ∈ [0,1]、`weeklyDownloads` 是整数（列 `NOT NULL DEFAULT 0`）。
 * ⑥ **评分与评论数**：`rating` = 可见评论的星级均值（`status='visible'`，两位小数），
 *    **0 条评论时 `rating=0`**；`reviewCount` 是可见评论数。这里与 R‑a 的
 *    `average=null` **刻意不同**（MK‑11 已声明：检索条目是无评价的**排序输入**，
 *    0 与 null 在 `sort=rating` 里必须能比较；而详情页 `rating.average` 也按契约取 0）。
 */

/** 一页检索的默认条数（api.md 只钉 `limit≤50`；默认值属服务端策略）。 */
export const DEFAULT_SEARCH_LIMIT = 20

/** `score` 里评分分量的权重（其余给下载分量）。 */
export const SCORE_RATING_WEIGHT = 0.7

/**
 * 下载分量归一化的**上限**（`weeklyDownloads` 到这个数即满分）。
 *
 * 为什么是常数而不是「本页最大下载量」：后者会让同一条插件在不同查询里拿到不同的 `score`
 * （还随分页漂移），而 `score` 是 wire 上给人看的排序依据 —— 它必须是**数据本身的函数**。
 */
export const SCORE_DOWNLOADS_FULL_MARK = 1000

/**
 * 综合分 **0..1**（契约 `searchResultSchema.score` 的 `min(0).max(1)`）。
 *
 * 口径：`0.7 × (rating / 5) + 0.3 × min(weeklyDownloads, 1000) / 1000`。
 *  · rating 分量是**主**信号（MK‑12 的口径），下载分量封顶 1000（一个刷量包不该把分数顶死）；
 *  · 结果恒落在 [0,1]：两项各自归一化后加权，最大正好 1（rating=5 且下载 ≥1000）；
 *  · `round4` 是为了让「同一批数据的序列化稳定」（浮点尾差会让 `expect(...).toBe(1)` 红灯）。
 *
 * ⚠️ MK‑12 会在这个函数里补/调整分量（评分聚合已就位，下载回灌由 MK‑8 提供）。
 * **不要**在别处再算一次综合分 —— 检索排序与 wire 的 `score` 必须是同一个数字。
 */
export function searchScore(rating: number, weeklyDownloads: number): number {
  const ratingPart = SCORE_RATING_WEIGHT * (clamp(rating, 0, 5) / 5)
  const downloadsPart = (1 - SCORE_RATING_WEIGHT) *
    (Math.min(Math.max(weeklyDownloads, 0), SCORE_DOWNLOADS_FULL_MARK) / SCORE_DOWNLOADS_FULL_MARK)
  return round4(ratingPart + downloadsPart)
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(Math.max(value, min), max)
}

/** 四位小数（均值/综合分都走它；见 `searchScore` 的「序列化稳定」理由）。 */
function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

/** 两位小数（与 R‑a 的 `average` 同一档精度，见 `review/service.ts` 的 `round2`）。 */
function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/** `q` 进 ILIKE 前的转义（`%`/`_`/`\` 是 LIKE 的元字符，用户输入不该当通配符）。 */
export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (char) => `\\${char}`)
}

/**
 * **检索的 WHERE 片段**（MK‑6 ②③ 的唯一构造点：可见性 / 分类 / `q`）。
 *
 * 单独导出的理由有两条，都是判据性质的：
 *  ① 一页结果与 `total` 必须用**同一份**过滤 —— 两处各拼一次是「列表与总数对不上」的经典来源；
 *  ② EXPLAIN 证据要打的是**生产这句 WHERE**，而不是用例里另写一句「看起来差不多」的 SQL
 *     （测试另写一份时，生产语句被改坏而 EXPLAIN 仍然绿）。
 *
 * 「公开可见」不在本函数里重新表述：它调 `visibility.ts` 的 `publiclyVisiblePluginFilter(db)`
 * （F‑6 的唯一实现，M‑f 分类计数 / M‑h packument / M‑i tarball 共用同一份）。
 */
export function buildSearchFilter(
  db: CorumCloudDb,
  query: Pick<MarketSearchQuery, 'q' | 'category'>,
): SQL {
  const filters: SQL[] = [publiclyVisiblePluginFilter(db)]
  if (query.category !== undefined) {
    filters.push(eq(plugins.categoryId, query.category))
  }
  const matchFilter = buildQueryMatchFilter(query.q ?? '')
  if (matchFilter !== undefined) filters.push(matchFilter)
  return sql.join(filters, sql` and `)
}

/**
 * **`q` 那一支**（name / description 的 pg_trgm 命中条件），单独导出两个用途：
 *  · `buildSearchFilter()` 用它拼生产 WHERE（一份实现）；
 *  · EXPLAIN 证据要证明「这一支真的走 trigram 索引」—— 与可见性 EXISTS 拼在一起时，
 *    规划器在小表上会选 `plugins_status_idx` + Filter（全表 active 时它更便宜），
 *    于是「索引可用」这件事必须单独打这一支才看得出来（证据文档里有完整计划）。
 */
export function buildQueryMatchFilter(rawQ: string): SQL | undefined {
  const q = rawQ.trim()
  if (q === '') return undefined
  // **ILIKE 而不是 `%`**（实测口径，见文件头③与证据文档）：
  //  · `gin_trgm_ops` 索引支持的是 `LIKE`/`ILIKE`/正则这一组，`%`（相似度算子）**不在**
  //    GIN 的可索引算子集里 —— 写 `%` 会让整条 OR 变成不可索引的 Filter（EXPLAIN 实测：
  //    带 `%` 分支时规划器连 trgm 索引都不看，只在 status 索引上做 Filter）；
  //  · 而 `col ILIKE '%q%'` 正是 `plugins_name_trgm_idx` / `plugins_description_trgm_idx`
  //    的正面用例（两个索引 → BitmapOr，见证据文档的计划摘录）。
  // 相似度（`similarity()`）只出现在**排序**里：那是对已命中集合的打分，不需要索引。
  // 直接对 `description` 做 ILIKE 而不是 `coalesce(description,'')`：后者包了函数，
  // 表达式索引就匹配不上了；NULL 在 OR 里等价于 false，语义不变。
  const like = `%${escapeLikePattern(q)}%`
  return sql`(
    ${plugins.name}::text ilike ${like}
    or ${plugins.description} ilike ${like}
  )`
}

/**
 * 一页检索的原始行（`db.execute` 的投影；**不是** wire 形状）。
 *
 * 列名与类型都在 SQL 里钉死（`count(*)::int` / `avg(...)::float8`）：
 * postgres.js 把 `bigint` 交成字符串、把 `numeric` 交成字符串，而契约要的是 number ——
 * 在 SQL 侧收敛比在 JS 侧 `Number()` 少一条「忘了转」的路径（与 `categories.ts` 同一理由）。
 */
interface SearchRow extends Record<string, unknown> {
  readonly name: string
  readonly version: string
  readonly description: string | null
  readonly license: string | null
  readonly publisher: string | null
  /** postgres.js 在 `db.execute` 下可能给 `Date`，也可能给 ISO 字符串（两种都接）。 */
  readonly version_created_at: Date | string
  readonly weekly_downloads: number
  readonly rating: number
  readonly review_count: number
  readonly relevance: number
}

/** M‑e 的排序 ⇒ ORDER BY 片段（默认 `relevance`，见 `marketSearchSortSchema`）。 */
function orderByFor(sort: MarketSearchSort, hasQuery: boolean): SQL {
  const tieBreak = sql`plugins.name asc`
  switch (sort) {
    case 'downloads':
      return sql.join([sql`plugins.weekly_downloads desc`, sql`latest.created_at desc`, tieBreak], sql`, `)
    case 'rating':
      // 判据（MK‑12③）：0 条评论的插件**排在最后** —— 不依赖「平均分恰好是 0」这种巧合
      // （将来评分为 0 的合法数据若出现，也不会因为它而冒到顶部）。
      return sql.join(
        [
          sql`(coalesce(stat_reviews.total, 0) = 0) asc`,
          sql`coalesce(stat_reviews.average, 0) desc`,
          sql`coalesce(stat_reviews.total, 0) desc`,
          tieBreak,
        ],
        sql`, `,
      )
    case 'recent':
      return sql.join([sql`latest.created_at desc`, tieBreak], sql`, `)
    case 'relevance':
    default:
      // 无 `q` 时「相关度」没有信号 ⇒ 退化成「最新」（不是「数据库返回顺序」，那不可复现）
      return hasQuery
        ? sql.join([sql`relevance desc`, sql`latest.created_at desc`, tieBreak], sql`, `)
        : sql.join([sql`latest.created_at desc`, tieBreak], sql`, `)
  }
}

/**
 * `Date | ISO 字符串` ⇒ `toISOString()` 口径（`cloudTimestampSchema`）。
 *
 * 为什么两种都接：`drizzle` 的类型化查询会把 `timestamptz` 交成 `Date`，而 `db.execute`
 * 的裸查询走驱动默认解析（postgres.js 在这里给的是字符串）。两者都可能是「今天」，
 * 但只有一种能 `.toISOString()` —— 在边界上收敛一次，而不是让 wire 上的 `date`
 * 随查询写法漂移（实测：漏这一步 ⇒ `row.version_created_at.toISOString is not a function` ⇒ 500）。
 */
function isoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

/** 把一行原始投影投影成契约的 `SearchResult`（字段集在这一处定死）。 */
function toSearchResult(row: SearchRow): SearchResult {
  const rating = round2(row.rating)
  const weeklyDownloads = Math.trunc(row.weekly_downloads)
  return {
    name: row.name,
    version: row.version,
    // 空值与「没有这个字段」在 wire 上等价（契约里都是 optional）；统一 **省略** 而不是给 null，
    // 否则桌面侧 `SearchResult` 的 `description?: string` 会拿到 null（类型对不上）。
    ...(row.description === null ? {} : { description: row.description }),
    installed: false,
    date: isoTimestamp(row.version_created_at),
    weeklyDownloads,
    score: searchScore(rating, weeklyDownloads),
    ...(row.publisher === null ? {} : { publisher: row.publisher }),
    ...(row.license === null ? {} : { license: row.license }),
    rating,
    reviewCount: Math.trunc(row.review_count),
  }
}

/**
 * M‑e `GET /market/search` 的**唯一**实现（路由层只做限流 + 校验 + 返回）。
 *
 * 两条查询（一页结果 + 总数）而不是 `count(*) over ()`：窗口函数在 `offset` 越过末尾时
 * 一行都返回不了 ⇒ `total` 会静默变 0，而「翻到最后一页之后 total 仍是真实总数」是分页的基本
 * 正确性。两条查询共享**同一份 WHERE**（`visibility` / `q` / `category` 全是插件级条件），
 * 所以不会出现「列表与总数各用一套过滤」的经典缺陷。
 *
 * `sort=relevance` 且**没有** `q` 时退化成 `recent`（最新）：相关度没有信号时，返回顺序必须
 * 仍然可复现（否则同一个请求两次给不同结果）。
 */
export async function searchMarketPlugins(
  db: CorumCloudDb,
  query: MarketSearchQuery,
): Promise<MarketSearchResponse> {
  const q = (query.q ?? '').trim()
  const hasQuery = q !== ''
  const limit = query.limit ?? DEFAULT_SEARCH_LIMIT
  const offset = query.offset ?? 0
  const sort: MarketSearchSort = query.sort ?? 'relevance'

  // ── WHERE（插件级条件，两条查询共用同一份；构造点在 buildSearchFilter）──────────
  const where = buildSearchFilter(db, query)

  // 相关度：name 与 description 取大者（name 命中比描述命中更相关）
  const relevance = hasQuery
    ? sql`greatest(
        similarity(${plugins.name}::text, ${q}),
        coalesce(similarity(${plugins.description}, ${q}), 0)
      )`
    : sql`0::float8`

  // ── 一页结果 ────────────────────────────────────────────────────────────────
  // 最新 approved 版本用 LATERAL 取一行：`version` 是 semver **core**（DB CHECK 已禁 prerelease），
  // 但文本序不等于版本序（`0.10.0` < `0.9.0`）⇒ 按 `created_at desc` 取「最近被批准的」，
  // 版本号升序本身就意味着最新版本最后被批准；`version desc` 只作同毫秒的兜底。
  // 不用 `plugins.latest_approved_version`（反范式列可能滞后于版本表），也不用 `max(version)`。
  const rows = await db.execute<SearchRow>(sql`
    select
      plugins.name as name,
      latest.version as version,
      plugins.description as description,
      plugins.license as license,
      owners.publisher_name as publisher,
      latest.created_at as version_created_at,
      plugins.weekly_downloads as weekly_downloads,
      coalesce(stat_reviews.average, 0)::float8 as rating,
      coalesce(stat_reviews.total, 0)::int as review_count,
      ${relevance} as relevance
    from plugins
    inner join lateral (
      select plugin_versions.version as version, plugin_versions.created_at as created_at
      from plugin_versions
      where plugin_versions.plugin_id = plugins.id
        and plugin_versions.audit_status = ${VERSION_VISIBLE_AUDIT_STATUS}
      order by plugin_versions.created_at desc, plugin_versions.version desc
      limit 1
    ) latest on true
    left join users as owners on owners.id = plugins.owner_user_id
    left join lateral (
      select avg(plugin_reviews.rating) as average, count(*) as total
      from plugin_reviews
      where plugin_reviews.plugin_id = plugins.id and plugin_reviews.status = 'visible'
    ) stat_reviews on true
    where ${where}
    order by ${orderByFor(sort, hasQuery)}
    limit ${limit} offset ${offset}
  `)

  // ── 总数（同一 WHERE；不 join 版本表，可见性判据本身已是插件级 EXISTS）──────────
  const countRows = await db.execute<{ total: number }>(sql`
    select count(*)::int as total from plugins where ${where}
  `)
  const total = Math.trunc(countRows[0]?.total ?? 0)

  return marketSearchResponseSchema.parse({
    results: rows.map((row) => toSearchResult(row)),
    total,
  })
}

/** M‑g 的装配期依赖：DB + 对象存储 + 对外基址（`iconUrl` 用它拼）。 */
export interface PluginDetailOptions {
  readonly storage: ObjectStorage
  /**
   * 对外基址（`BuildAppOptions.webBaseUrl`）。`iconUrl` 由它拼，**不读请求头**
   * （与 `avatarUrl()` / packument 的 `dist.tarball` 同一口径）。
   */
  readonly webBaseUrl: string
}

/**
 * 图标读面的路径参数：**插件 uuid**（不是包名）。
 *
 * 为什么用 uuid 而不是 `/:name`：npm 包名里有 `/`（`@scope/pkg`），塞进单个路径段必须
 * `encodeURIComponent` 成 `%2F`，而 `%2F` 在多数 HTTP 栈里会被**先**当分隔符解码
 * （fastify/find-my-way 只保证「不解码成路径分隔」这一条，跨层行为不值得赌）。uuid 没有
 * 这个歧义，且它本来就在库里、不是秘密（`/market/plugins/:name` 的详情响应也在用 id 的世界）。
 */
export const pluginIconParamSchema = z.object({ pluginId: cloudIdSchema })

/** 插件图标的静态读面路径（唯一构造点：路由注册与 `iconUrl` 拼装共用）。 */
export function pluginIconPath(pluginId: string): string {
  return `/market/icons/${pluginId}`
}

/** 图标 URL（绝对地址；键由路由再查库，URL 里只带插件 id ⇒ 不泄露对象键）。 */
export function pluginIconUrl(webBaseUrl: string, pluginId: string): string {
  return `${webBaseUrl.replace(/\/+$/, '')}${CLOUD_API_PREFIX}${pluginIconPath(pluginId)}`
}

/**
 * M‑g `GET /market/plugins/:name` 的**唯一**实现。不可见（或不存在）⇒ `null`（路由折 404）。
 *
 * 可见性判据与 M‑e/M‑h/M‑i **同一个**（`isVersionPubliclyVisible()` / `isPluginActive()`）：
 *  · 插件不存在 ⇒ `null`；
 *  · `plugins.status !== 'active'` ⇒ `null`（整插件事下架）;
 *  · 没有任何 `approved` 版本 ⇒ `null`（细节页的所有内容都挂在版本上，空壳没有意义）。
 *
 * `readme` **从对象存储读**（`plugin_versions.readme_key`，MK‑2 落库的 `plugins/<id>/<v>/README.md`）：
 * 取**最新可见 approved 版本**那份。键为空 / 对象缺失 / 键非法一律折成空串 —— 详情页的 README
 * 是**可缺省的展示内容**，不该让一次 404 或缺文件把整个详情打成 5xx。
 *
 * ⚠️ **P0 交出的是 README 原文（markdown），不是渲染后的 HTML**：api.md 的 M‑g 注释提到
 * 「渲染后（AD‑b 同一渲染栈）」，而 AD‑b 的渲染器尚未立项（Step 5）。这里**不**自造一个
 * 半成品 HTML 渲染器（HTML 注入面 + 两处渲染口径分叉），而是原样透出正文，由消费方按
 * `text/markdown` 渲染；渲染栈落地后改这一个函数的出参即可（wire 字段名不变）。
 */
export async function loadPluginDetail(
  db: CorumCloudDb,
  name: string,
  options: PluginDetailOptions,
): Promise<MarketPluginDetail | null> {
  const rows = await db
    .select({
      id: plugins.id,
      name: plugins.name,
      description: plugins.description,
      license: plugins.license,
      iconKey: plugins.iconKey,
      status: plugins.status,
      weeklyDownloads: plugins.weeklyDownloads,
      publisher: users.publisherName,
    })
    .from(plugins)
    .leftJoin(users, eq(users.id, plugins.ownerUserId))
    .where(eq(plugins.name, name))
    .limit(1)
  const plugin = rows[0]
  if (plugin === undefined) return null
  if (!isPluginActive(plugin.status)) return null

  const versionRows = await db
    .select({
      version: pluginVersions.version,
      auditStatus: pluginVersions.auditStatus,
      dshEngineRange: pluginVersions.dshEngineRange,
      readmeKey: pluginVersions.readmeKey,
      createdAt: pluginVersions.createdAt,
    })
    .from(pluginVersions)
    .where(
      and(
        eq(pluginVersions.pluginId, plugin.id),
        eq(pluginVersions.auditStatus, VERSION_VISIBLE_AUDIT_STATUS),
      ),
    )
    .orderBy(asc(pluginVersions.createdAt), asc(pluginVersions.version))

  // WHERE 已经把 approved 过滤掉了，这里仍走**同一个**判据函数（与 registry.ts 同一纪律：
  // SQL 过滤只是性能手段，判据本身只有一处实现）。
  const visibleVersions = versionRows.filter((row) =>
    isVersionPubliclyVisible(plugin.status, row.auditStatus),
  )
  if (visibleVersions.length === 0) return null

  const latest = visibleVersions[visibleVersions.length - 1]
  const ratingCounts = await countVisibleRatingsByValue(db, plugin.id)
  let reviewCount = 0
  let ratingSum = 0
  for (const [value, total] of ratingCounts) {
    if (value >= 1 && value <= 5) {
      reviewCount += total
      ratingSum += value * total
    }
  }

  return marketPluginDetailSchema.parse({
    name: plugin.name,
    publisher: plugin.publisher ?? '',
    license: plugin.license ?? '',
    description: plugin.description ?? '',
    readme: await readReadme(options.storage, latest.readmeKey),
    iconUrl: plugin.iconKey === null ? null : pluginIconUrl(options.webBaseUrl, plugin.id),
    versions: visibleVersions.map((row) => ({
      version: row.version,
      publishTimestamp: row.createdAt.toISOString(),
      dshEngine: row.dshEngineRange ?? '',
      // `auditStatus` **不**下发：只有管理员/owner 视角才带（契约注释），公开详情一律省略
    })),
    // 无评价 ⇒ 0（不是 null）：契约 `pluginRatingSchema.average` 是 0–5 的 number
    rating: { average: reviewCount === 0 ? 0 : round2(ratingSum / reviewCount), count: reviewCount },
    weeklyDownloads: Math.trunc(plugin.weeklyDownloads),
  })
}

/** 读 README 原文；任何「没有/读不到」都折成空串（见 `loadPluginDetail` 的说明）。 */
async function readReadme(storage: ObjectStorage, readmeKey: string | null): Promise<string> {
  if (readmeKey === null) return ''
  try {
    const { body } = await storage.get(readmeKey)
    return body.toString('utf8')
  } catch (error) {
    if (error instanceof StorageObjectNotFoundError || error instanceof StorageKeyError) return ''
    throw error
  }
}

/**
 * M‑g 的图标解析：插件 id ⇒ 对象键（`plugins.icon_key`）。
 *
 * 返回 `null` 覆盖「插件不存在 / 不可见 / 没声明图标」三种情形 —— 路由一律折 404，
 * 于是「没图标」与「看不见这个插件」对外不可区分（不泄露某个 id 是否存在过）。
 */
export async function findPluginIconKey(
  db: CorumCloudDb,
  pluginId: string,
): Promise<string | null> {
  const rows = await db
    .select({ id: plugins.id, status: plugins.status, iconKey: plugins.iconKey })
    .from(plugins)
    .where(eq(plugins.id, pluginId))
    .limit(1)
  const plugin = rows[0]
  if (plugin === undefined || plugin.iconKey === null) return null
  if (!isPluginActive(plugin.status)) return null

  // 与 M‑e/M‑g 同一可见性判据的另一半（存在 approved 版本）
  const approved = await db
    .select({ one: sql<number>`1` })
    .from(pluginVersions)
    .where(
      and(
        eq(pluginVersions.pluginId, plugin.id),
        eq(pluginVersions.auditStatus, VERSION_VISIBLE_AUDIT_STATUS),
      ),
    )
    .limit(1)
  return approved[0] === undefined ? null : plugin.iconKey
}