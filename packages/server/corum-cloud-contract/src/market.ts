/**
 * 插件市场线协议（api.md §5.4 M‑a ~ M‑j）。
 *
 * **`searchResultSchema` 是本包最关键的共享符号**：`GET /market/search` 的出参元素就是它，
 * 而桌面 `pluginManager.search` 的结果形状（`plugin-manager.ts` 的 `PluginSearchResult`）
 * 与 UI 侧声明（`PluginsPage.tsx` 的 `SearchResult`）今天是同一批字段 ⇒ Step 6/7 接线时
 * 三处都 import 这一个符号，杜绝「后端加了字段、桌面 interface 没跟上」的静默失真。
 *
 * 字段口径：`name/version/description/installed/date/weeklyDownloads/score` 是桌面**既有**
 * 七字段（形状不变是硬要求，T‑4）；`publisher/license/changelog/rating/reviewCount` 是
 * M‑e 追加的规划字段（`publisher/license/changelog` 是 UI 已声明未填的真值位）。
 *
 * @module @corum/corum-cloud-contract/market
 */

import { z } from 'zod'
import {
  cloudIdSchema,
  cloudTimestampSchema,
  installIdSchema,
  outcomeSchema,
  pageLimitSchema,
  pageOffsetSchema,
} from './common.ts'

/** 分类 id（data-model §6.1 `categories.id` 枚举；取代 `PluginManagerPanel.tsx` 的写死 chips，DT‑8）。 */
export const categoryIdSchema = z.enum(['agent', 'tool', 'theme', 'search', 'terminal', 'other'])

/** 版本审核态（data-model §6.1 `plugin_versions.audit_status`，状态机见 architecture §4.3 / T‑6）。 */
export const auditStatusSchema = z.enum([
  'draft',
  'submitted',
  'reviewing',
  'approved',
  'rejected',
  'yanked',
])
export type AuditStatus = z.infer<typeof auditStatusSchema>

/** 插件级状态（data-model §6.1 `plugins.status`）。 */
export const pluginStatusSchema = z.enum(['active', 'yanked'])
export type PluginStatus = z.infer<typeof pluginStatusSchema>

/** 更新日志的一行（详情面板「日志」区）。形状与桌面 `PluginsPage.tsx` 的 `ChangelogEntry` 一致。 */
export const changelogEntrySchema = z.object({
  version: z.string().min(1),
  date: z.string().min(1),
  note: z.string(),
})
export type ChangelogEntry = z.infer<typeof changelogEntrySchema>

/**
 * M‑e `SearchResult`。
 *
 * `installed` 在**服务端恒为 `false`**（云端不知道本机装了什么），由 host 按 loader
 * entries 覆盖（desktop-wiring G‑9 / `plugin-manager.ts:492-502`）⇒ 类型必须是
 * `boolean` 而不是 `z.literal(false)`，否则 host 覆写那一步类型对不上。
 */
export const searchResultSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().optional(),
  installed: z.boolean(),
  /** 最后更新日期（ISO 字符串）。 */
  date: z.string().optional(),
  weeklyDownloads: z.number().int().nonnegative().optional(),
  /** 综合评分 **0–1**（沿用桌面既有 npm search `score.final` 语义，出界即非法）。 */
  score: z.number().min(0).max(1).optional(),
  /** 发布者（`users.publisher_name`）；注销用户已加后缀，仍是真值。 */
  publisher: z.string().optional(),
  license: z.string().optional(),
  changelog: z.array(changelogEntrySchema).optional(),
  /** 星级均值 **0–5**（与 M‑g `rating.average`、R‑a `average` 同一语义；无评价时为 0）。 */
  rating: z.number().min(0).max(5).optional(),
  reviewCount: z.number().int().nonnegative().optional(),
})
export type SearchResult = z.infer<typeof searchResultSchema>

/** M‑e 排序（api.md：`relevance|downloads|rating|recent`）。 */
export const marketSearchSortSchema = z.enum(['relevance', 'downloads', 'rating', 'recent'])
export type MarketSearchSort = z.infer<typeof marketSearchSortSchema>

/** M‑e 查询参数。 */
export const marketSearchQuerySchema = z.object({
  q: z.string().optional(),
  category: categoryIdSchema.optional(),
  sort: marketSearchSortSchema.optional(),
  limit: pageLimitSchema.optional(),
  offset: pageOffsetSchema.optional(),
})
export type MarketSearchQuery = z.infer<typeof marketSearchQuerySchema>

/** M‑e 出参。 */
export const marketSearchResponseSchema = z.object({
  results: z.array(searchResultSchema),
  total: z.number().int().nonnegative(),
})
export type MarketSearchResponse = z.infer<typeof marketSearchResponseSchema>

/** M‑f 一个分类（`count` = 该分类下公开可见的插件数）；`id` 与 `categories.id` 同一枚举。 */
export const marketCategorySchema = z.object({
  id: categoryIdSchema,
  label: z.string(),
  count: z.number().int().nonnegative(),
})
export type MarketCategory = z.infer<typeof marketCategorySchema>

/** M‑f 出参：裸数组。 */
export const marketCategoriesResponseSchema = z.array(marketCategorySchema)
export type MarketCategoriesResponse = z.infer<typeof marketCategoriesResponseSchema>

/** M‑g 详情里的版本摘要（`auditStatus` 只有管理员/owner 视角才带，故 optional）。 */
export const pluginVersionSummarySchema = z.object({
  version: z.string().min(1),
  publishTimestamp: cloudTimestampSchema,
  dshEngine: z.string(),
  auditStatus: auditStatusSchema.optional(),
})
export type PluginVersionSummary = z.infer<typeof pluginVersionSummarySchema>

/** 评分聚合（`plugin_reviews` 中 `status='visible'` 的行）；`average` 与 `SearchResult.rating` 同为 0–5。 */
export const pluginRatingSchema = z.object({
  average: z.number().min(0).max(5),
  count: z.number().int().nonnegative(),
})
export type PluginRating = z.infer<typeof pluginRatingSchema>

/**
 * M‑g `GET /market/plugins/:name` 详情。
 *
 * `readme` 是**渲染后**的 HTML（AD‑b 同一渲染栈）；`iconUrl` 为 null 表示该版本没声明
 * 图标（`icon_key text NULL`）。
 */
export const marketPluginDetailSchema = z.object({
  name: z.string().min(1),
  publisher: z.string(),
  license: z.string(),
  description: z.string(),
  readme: z.string(),
  iconUrl: z.string().min(1).nullable(),
  versions: z.array(pluginVersionSummarySchema),
  rating: pluginRatingSchema,
  weeklyDownloads: z.number().int().nonnegative(),
})
export type MarketPluginDetail = z.infer<typeof marketPluginDetailSchema>

/** `dist` 三件套（F‑7：服务端**复算**，不信客户端；口径 = npm `dist.*`）。 */
export const packumentDistSchema = z.object({
  tarball: z.string().min(1),
  /** sha1（npm `dist.shasum`）。 */
  shasum: z.string().min(1),
  /** sha512‑base64（npm `dist.integrity`）。 */
  integrity: z.string().min(1),
})
export type PackumentDist = z.infer<typeof packumentDistSchema>

/**
 * packument 里的一个版本（`dsh`/`corum` 是包 `package.json` 原样透出的开放对象）。
 *
 * ## 为什么必须透出依赖表（`dependencies` / `optionalDependencies` / `peerDependencies`）
 *
 * npm 客户端（pnpm）**只从 packument 解析传递依赖**，装 tarball 时不会读包内
 * `package.json` 的依赖段来做解析。缺这三段的后果不是「少一个字段」，而是
 * **第三方插件的运行时依赖被静默丢掉**：实测（2026-11，P0）一个
 * `dependencies: {"@corum/plugin-sdk": "^0.7.0"}` 的插件从本市场装成功后，
 * `node_modules/@corum/` 根本不存在 —— 插件装上了，一加载就缺模块。
 * 透传这三段之后，本地包与上游透传包（`http/registry-upstream.ts` 原样转发上游
 * packument 的依赖表）在解析面上才**同形**。
 *
 * 值一律字符串（semver 范围 / `link:` / `file:` / `npm:` 别名都合法）；非字符串项由
 * `buildPackument()` **丢弃**（宁可少发一个依赖声明，也不发非法形状）。
 */
export const packumentVersionSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  dist: packumentDistSchema,
  dsh: z.record(z.string(), z.unknown()).optional(),
  corum: z.record(z.string(), z.unknown()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
})
export type PackumentVersion = z.infer<typeof packumentVersionSchema>

/**
 * M‑h npm packument 形态（**只含 approved 版本**）。
 *
 * 可见性唯一判据（F‑6）：`plugins.status='active' AND pv.audit_status='approved'`，
 * M‑e / M‑g / M‑h / M‑i 四处必须调同一个 `isVersionPubliclyVisible()`。
 *
 * `time` 是 npm 客户端的常用段（`npm view` / `npm outdated` 读它；`pnpm add` 不读），
 * api.md M‑h 一直在发它，`test/domains/registry.spec.ts` ① 也逐键断言过它 —— 但契约此前
 * **没有**声明（Step 10 的遗留缺口②）。缺声明的后果不是「少一个类型」：`src/domains/market/registry.ts`
 * 只能自带第二套 `Packument*` 本地 interface 才能表达 `time`，于是同一形状有了两处事实源，
 * 且 `packumentSchema.parse()` 会在**不知情的情况下把 `time` 从出参里抹掉**（`z.object` 默认 strip）。
 * 所以这里必须补上，它才是 registry 读面唯一的那份形状。
 */
export const packumentSchema = z.object({
  name: z.string().min(1),
  'dist-tags': z.object({ latest: z.string().min(1) }),
  versions: z.record(z.string(), packumentVersionSchema),
  /**
   * `{ created, modified, <version>: <ISO8601> }`（键是版本号或这两个保留名）。
   * 值一律 ISO8601 字符串；保留名的两条在有任何 approved 版本时必在（见 `buildPackument`）。
   */
  time: z.record(z.string(), z.string()),
})
export type Packument = z.infer<typeof packumentSchema>

/** M‑i tarball 下载的响应类型（`200` 二进制流）。 */
export const TARBALL_CONTENT_TYPE = 'application/octet-stream' as const

/**
 * M‑j `POST /market/install-events` 入参。
 *
 * 去重键 = `installId + name + version`（api.md M‑j）。`outcome` 的取值 api.md **没有枚举**
 * ⇒ 这里保持开放字符串，由 Step 7 的桌面侧落值后收紧，避免契约层先发明一套枚举。
 */
export const installEventRequestSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  /** 客户端生成的安装事件 id（幂等去重用）。 */
  installId: installIdSchema,
  outcome: outcomeSchema,
})
export type InstallEventRequest = z.infer<typeof installEventRequestSchema>

/**
 * 门禁报告的一条（MK‑3 / MK‑4）。
 *
 * 形状照 `scripts/verify-plugin-spec.mjs` 的真实产出（`{pkg, rule, message}`）——
 * 门禁适配层只是把这套记录搬进 wire，**不另造第二套字段名**。
 */
export const gateIssueSchema = z.object({
  pkg: z.string(),
  rule: z.string(),
  message: z.string(),
})
export type GateIssue = z.infer<typeof gateIssueSchema>

/** 门禁报告（api.md M‑a：`gate:{errors[],warnings[]}`；error 非空 ⇒ `422` 且不落包）。 */
export const gateReportSchema = z.object({
  errors: z.array(gateIssueSchema),
  warnings: z.array(gateIssueSchema),
})
export type GateReport = z.infer<typeof gateReportSchema>

/** M‑a / M‑b 的 multipart 附带元数据（tarball 本身是二进制流，不走 zod 对象）。 */
export const pluginUploadMetaSchema = z.object({ category: categoryIdSchema.optional() })
export type PluginUploadMeta = z.infer<typeof pluginUploadMetaSchema>

/** M‑a / M‑b 出参：新版本一律落在 `draft`（作者显式 submit 才进审核队列）。 */
export const pluginUploadResponseSchema = z.object({
  pluginId: cloudIdSchema,
  versionId: cloudIdSchema,
  auditStatus: z.literal('draft'),
  gate: gateReportSchema,
})
export type PluginUploadResponse = z.infer<typeof pluginUploadResponseSchema>

/** M‑c 状态迁移动作（非法迁移 ⇒ `409`）。 */
export const versionStatusActionSchema = z.enum(['submit', 'yank'])
export type VersionStatusAction = z.infer<typeof versionStatusActionSchema>

/** M‑c `PATCH /plugins/:name/versions/:version/status` 入参（仅 owner）。 */
export const versionStatusPatchRequestSchema = z.object({ action: versionStatusActionSchema })
export type VersionStatusPatchRequest = z.infer<typeof versionStatusPatchRequestSchema>

/** M‑c 出参。 */
export const versionStatusResponseSchema = z.object({ auditStatus: auditStatusSchema })
export type VersionStatusResponse = z.infer<typeof versionStatusResponseSchema>

/**
 * M‑d「我的插件」里的一个版本。
 *
 * `rejectReason` 显式建模为 `nullable + optional`：`plugin_versions.reject_reason` 是
 * `text NULL`，wire 上既可能缺键也可能显式 null，两种空都要能读。
 */
export const myPluginVersionSchema = z.object({
  version: z.string().min(1),
  auditStatus: auditStatusSchema,
  rejectReason: z.string().nullable().optional(),
  submittedAt: cloudTimestampSchema.nullable().optional(),
})
export type MyPluginVersion = z.infer<typeof myPluginVersionSchema>

/** M‑d 一个插件（字段取 data-model §6.1 的 `plugins` / `plugin_versions` 列）。 */
export const myPluginSchema = z.object({
  pluginId: cloudIdSchema,
  name: z.string().min(1),
  displayName: z.string(),
  categoryId: categoryIdSchema.nullable().optional(),
  status: pluginStatusSchema,
  latestApprovedVersion: z.string().nullable().optional(),
  versions: z.array(myPluginVersionSchema),
})
export type MyPlugin = z.infer<typeof myPluginSchema>

/** M‑d `?status=` 过滤（按版本审核态）。 */
export const myPluginsQuerySchema = z.object({ status: auditStatusSchema.optional() })
export type MyPluginsQuery = z.infer<typeof myPluginsQuerySchema>

/** M‑d 出参：裸数组（与 A‑g / B‑d 同形态）。 */
export const myPluginsResponseSchema = z.array(myPluginSchema)
export type MyPluginsResponse = z.infer<typeof myPluginsResponseSchema>

/** 插件名路径参数（M‑b/M‑c/M‑g/R‑a/R‑b 共用；npm 包名，与 tarball 内 `package.json.name` 逐字相等）。 */
export const pluginNameParamSchema = z.object({ name: z.string().min(1) })

/** M‑i `GET /registry/:name/-/:filename.tgz` 的路径参数。 */
export const registryTarballParamSchema = z.object({
  name: z.string().min(1),
  filename: z.string().min(1),
})