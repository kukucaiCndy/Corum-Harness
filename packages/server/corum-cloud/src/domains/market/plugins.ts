import { and, asc, eq } from 'drizzle-orm'

import type { CorumCloudDb } from '../../db/client.js'
import { plugins } from '../../db/schema.js'
import { createApiError } from '../../http/errors.js'
import { isUniqueViolation } from '../auth/register.js'
import { checkPluginName } from '../shared/reserved-names.js'

/**
 * 市场域 · 插件仓储（MK‑1，`steps/step-03-device-code-deletion.md` MK‑1 ①③⑤）。
 *
 * 事实源：`reference/data-model.md` §6.1（`plugins` 列）、§6.4（名字保留规则）、
 * `reference/api.md` M‑a/M‑b/M‑g。**本文件只到仓储层**：不装路由、不碰 multipart /
 * tarball / 门禁（那些属 Step 4 的 M‑a/M‑b）。Step 4 的路由层直接 import 这里的
 * `createPlugin` / `getPluginByName` / `listPlugins`，**不许**再写第二套插入逻辑。
 *
 * ## MK‑1 的五条判据就是这里的五段代码
 *
 * ① **`owner_user_id` 指向创建者**：`createPlugin()` 的 `ownerUserId` 是必填入参，由调用方
 *    （Step 4 的 Bearer actor）传入；仓储层不提供「省略 owner」的默认路径 —— 一个没有
 *    所有者的插件行在市场里是幽灵（谁都不能 yank、注销也带不走）。
 * ② **`plugins.name` 与 tarball 内 `package.json.name` 逐字相等**，不等 ⇒ `422 name_mismatch`
 *    （`assertManifestNameMatches()`）。**逐字 = case‑sensitive、不 trim、不做 npm 归一化**：
 *    判据原文是「逐字相等」，而 `Foo` 与 `foo` 在 `citext` 下是**同一个包名**（判据③）⇒
 *    若这里宽松处理，就会出现「库里叫 `Foo`、包里叫 `foo`」的错配，桌面装包时按包内名找回
 *    市场条目会 404。所以两边都必须**原样**一致。
 * ③ **包名经 `citext` 唯一**（`plugins_name_unique`）：大小写不同视为同一包，防 `Foo` vs `foo`
 *    的供应链混淆 ⇒ 撞名一律 `409 name_taken`。两处都要接：写前查（给出干净的 409）与
 *    `23505` 兜底（并发下「先查没撞、再写撞了」，见下）。
 * ④ `categories` 六条种子 —— **不在本文件**，它是迁移 `drizzle/0002_categories_seed.sql` 的
 *    职责（数据种子不该藏在仓储层，否则 `pnpm db:migrate` 之后仍要靠某次请求才补齐）。
 * ⑤ **名字保留规则**（§6.4）：走 `src/domains/shared/reserved-names.ts` 的
 *    `checkPluginName()` —— **唯一实现**，B‑b 的 `publisherName` 也调它。命中即
 *    `422 name_reserved` + `details.rule`（规则 id，§6.4 规则 4）。
 *
 * ## 为什么用 409 而不是 422 表示撞名
 *
 * 同一个名字被两个主体占用是**状态冲突**（先到者已占位），不是「名字本身不合规」——
 * 后者才是 422（`name_reserved` / `name_mismatch`）。这与 B‑b 的 `publisher_taken`（409）
 * 同一口径：桌面侧据此把「换个名字」与「名字不能用」提示成两种不同文案。
 *
 * ## 23505 为什么必须沿 `cause` 链看
 *
 * drizzle 把驱动的 `PostgresError` 包在 `DrizzleQueryError` 的 `cause` 上 ⇒ 只看最外层
 * `error.code` 的写法在真实链路上**永远命中不了**，并发分支会退化成 500，而手写裸错误
 * 对象的用例仍能假绿。判据复用认证域那一份 `isUniqueViolation()`（沿 cause 链看 8 层）。
 *
 * @module src/domains/market/plugins
 */

/** 本域新增的错误码（契约层的 `CloudError` 是开放 code ⇒ 域码在此登记一处）。 */
export const MARKET_ERROR_CODES = {
  /** 名字命中 §6.4 保留规则（MK‑1⑤）。`details.rule` 带规则 id。 */
  nameReserved: 'name_reserved',
  /** `plugins.name` 与 tarball 内 `package.json.name` 不逐字相等（MK‑1②）。 */
  nameMismatch: 'name_mismatch',
  /** 包名已被占用（`citext` 唯一，大小写不敏感）（MK‑1③）。 */
  nameTaken: 'name_taken',
} as const

export type MarketErrorCode = (typeof MARKET_ERROR_CODES)[keyof typeof MARKET_ERROR_CODES]

/** 一行 `plugins`（仓储层的出参就是库里的真行，不做投影 —— 投影属 Step 4 的 wire 层）。 */
export type PluginRow = typeof plugins.$inferSelect

/**
 * 建插件的入参。
 *
 * `manifestName` **不是** `package.json.name` 的别名：它是「从 tarball 里读出来的那个名字」，
 * 与 `name`（要写进库的名字）分开传，才能把判据②变成一条可证的断言 —— 合成一个字段就永远
 * 相等，断言退化成恒真。
 */
export interface CreatePluginInput {
  /** 创建者（`users.id`）；Step 4 由 Bearer actor 提供（MK‑1①）。 */
  readonly ownerUserId: string
  /** 要占用的 npm 包名（写进 `plugins.name`，`citext`）。 */
  readonly name: string
  /** tarball 内 `package.json.name`（只用于判据②的比对，不落库）。 */
  readonly manifestName: string
  readonly displayName?: string | null | undefined
  readonly description?: string | null | undefined
  /** `categories.id` 之一；省略 ⇒ `NULL`（插件可以没有分类）。 */
  readonly categoryId?: string | null | undefined
  readonly license?: string | null | undefined
  readonly homepage?: string | null | undefined
  readonly repositoryUrl?: string | null | undefined
  readonly iconKey?: string | null | undefined
}

/** `listPlugins()` 的筛选（Step 4 的 M‑e 检索在此之上加排序/评分分量）。 */
export interface ListPluginsQuery {
  readonly categoryId?: string | null | undefined
  readonly status?: PluginRow['status'] | undefined
  /** 缺省 50（与契约 `pageLimitSchema` 的上限一致）。 */
  readonly limit?: number | undefined
  readonly offset?: number | undefined
}

/** 列表缺省页大小（契约 `pageLimitSchema` 的 max 值 ⇒ 仓储层不会超出 wire 允许的范围）。 */
export const DEFAULT_LIST_LIMIT = 50

/** `name_taken`（409）的唯一构造点：三处撞名分支（写前查 / 23505 / 大小写变体）共用。 */
function nameTakenError(name: string): Error {
  return createApiError(409, MARKET_ERROR_CODES.nameTaken, '该包名已被占用（包名大小写不敏感，且占用后不可改）', {
    field: 'name',
    name,
  })
}

/**
 * 判据②：`plugins.name` 与 tarball 内 `package.json.name` **逐字相等**（case‑sensitive）。
 *
 * 导出是为了让 Step 4 的上传路径**复用同一个判据**：它拿到 tarball 后要能单独校验一次
 * （例如「已存在的插件名 + 新版本 tarball」这条路径不经 `createPlugin`，但同样必须比）。
 */
export function assertManifestNameMatches(name: string, manifestName: string): void {
  if (name === manifestName) return
  throw createApiError(
    422,
    MARKET_ERROR_CODES.nameMismatch,
    '插件名与 tarball 内 package.json 的 name 不一致（必须逐字相等，含大小写）',
    { field: 'name', name, manifestName },
  )
}

/** 判据⑤：名字保留规则（§6.4）。命中 ⇒ `422 name_reserved` + `details.rule`。 */
export function assertPluginNameAllowed(name: string): void {
  const verdict = checkPluginName(name)
  if (!verdict.reserved) return
  // 422 而不是 400：名字格式合法，是**规则**不允许（§6.4 规则 4）。
  // 码必须是具名的 `name_reserved`：桌面侧要据此把「名字不合规」提示成可操作文案。
  throw createApiError(422, MARKET_ERROR_CODES.nameReserved, '该名字属保留名，不可用作插件名', {
    field: 'name',
    rule: verdict.ruleId,
  })
}

/**
 * 建一个插件行（MK‑1 ①③⑤ + ②）。
 *
 * 顺序：保留名（422）⇒ manifest 名逐字相等（422）⇒ 撞名预查（409）⇒ 插入（23505 再兜一次）。
 * 三道闸全在写之前 ⇒ 失败时**一行都没落库**（用例查 `count(*)` 能看出来）。
 */
export async function createPlugin(
  db: CorumCloudDb,
  input: CreatePluginInput,
): Promise<PluginRow> {
  assertPluginNameAllowed(input.name)
  assertManifestNameMatches(input.name, input.manifestName)

  // `citext` 的比较本来就是大小写不敏感 ⇒ 这一句同时覆盖「同名」与「仅大小写不同」
  const existing = await db
    .select({ id: plugins.id })
    .from(plugins)
    .where(eq(plugins.name, input.name))
    .limit(1)
  if (existing.length > 0) throw nameTakenError(input.name)

  try {
    const rows = await db
      .insert(plugins)
      .values({
        ownerUserId: input.ownerUserId,
        name: input.name,
        displayName: input.displayName ?? null,
        description: input.description ?? null,
        categoryId: input.categoryId ?? null,
        license: input.license ?? null,
        homepage: input.homepage ?? null,
        repositoryUrl: input.repositoryUrl ?? null,
        iconKey: input.iconKey ?? null,
      })
      .returning()
    const row = rows[0]
    if (row === undefined) throw new Error('createPlugin: insert 未返回行')
    return row
  } catch (error) {
    // 并发：两个请求同时通过预查 ⇒ 后到的撞 `plugins_name_unique`（23505），折成同一个 409
    if (isUniqueViolation(error)) throw nameTakenError(input.name)
    throw error
  }
}

/**
 * 按包名取插件（`citext` ⇒ 传 `Foo` 也能取到库里叫 `foo` 的那一行）。
 *
 * 返回 `null` 而不抛 404：仓储层不知道调用方要不要 404（M‑a 是「存在则加版本」，
 * M‑g 才是「不存在 ⇒ 404」）。Step 4 的路由层按 `null` 自己折状态码。
 */
export async function getPluginByName(
  db: CorumCloudDb,
  name: string,
): Promise<PluginRow | null> {
  const rows = await db.select().from(plugins).where(eq(plugins.name, name)).limit(1)
  return rows[0] ?? null
}

/** 按主键取插件（Step 4 的版本路由 / yank 路径按 `plugin.id` 走）。 */
export async function getPluginById(db: CorumCloudDb, id: string): Promise<PluginRow | null> {
  const rows = await db.select().from(plugins).where(eq(plugins.id, id)).limit(1)
  return rows[0] ?? null
}

/**
 * 列插件（MK‑1 的「基础 list」；M‑e 检索的排序/评分分量属 Step 4）。
 *
 * 排序固定 `name ASC`：分页要有**稳定序**，否则 `limit/offset` 翻页会漏行/重行。
 * 检索排序（`relevance|downloads|rating|recent`）在 Step 4 另写一条带 JOIN 的查询，不改这里。
 */
export async function listPlugins(
  db: CorumCloudDb,
  query: ListPluginsQuery = {},
): Promise<PluginRow[]> {
  const conditions = []
  if (query.categoryId !== undefined && query.categoryId !== null) {
    conditions.push(eq(plugins.categoryId, query.categoryId))
  }
  if (query.status !== undefined) conditions.push(eq(plugins.status, query.status))
  const where = conditions.length === 0 ? undefined : and(...conditions)

  return db
    .select()
    .from(plugins)
    .where(where)
    .orderBy(asc(plugins.name))
    .limit(query.limit ?? DEFAULT_LIST_LIMIT)
    .offset(query.offset ?? 0)
}

/** 某发布者名下的插件（M‑d「我的插件」的仓储底座）。 */
export async function listPluginsByOwner(
  db: CorumCloudDb,
  ownerUserId: string,
): Promise<PluginRow[]> {
  return db
    .select()
    .from(plugins)
    .where(eq(plugins.ownerUserId, ownerUserId))
    .orderBy(asc(plugins.name))
}