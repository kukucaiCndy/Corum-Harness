import { and, eq, exists, sql, type SQL } from 'drizzle-orm'

import type { CorumCloudDb } from '../../db/client.js'
import { pluginVersionAuditStatus, pluginStatus, pluginVersions, plugins } from '../../db/schema.js'

/**
 * 市场域 · **公开可见性唯一判据**（F‑6，`steps/step-04-market-core.md` MK‑4④ / MK‑5② / MK‑6②）。
 *
 * 事实源：`reference/api.md` §5.4 的「**可见性唯一判据（F‑6，写进一个共享函数，四个消费点共用）**」：
 * `plugins.status='active'` **且** `plugin_versions.audit_status='approved'`。M‑e（检索）、
 * M‑g（详情）、M‑h（packument）、M‑i（tarball 下载）**四处必须调同一个判据** ——
 * 任一取巧都会造成「检索看不到但 tarball 能下」的越权（yank 之后最容易露头的那类缺陷）。
 *
 * ## 本文件为什么存在（MK‑4④ 的交付物）
 *
 * MK‑4 的判据④是「`yank` 后该版本从 `/market/search`、`/registry/:name`、
 * `/registry/:name/-/*.tgz` **三处同时消失**」，而三处由不同 worker（MK‑5/MK‑6）实现。
 * 「三处同时消失」唯一可交付的形态就是**一个函数 + 一张用法说明**：谁都不许自己拼条件。
 * 本文件因此只放**判据本身**（纯函数 + 两条 SQL 片段），不放任何业务查询。
 *
 * ## 合并记录（MK‑4 × MK‑5 并行落地的收口点，2026‑11‑26）
 *
 * MK‑4 与 MK‑5 两个隔离分支**各自新建了本文件**（同一判据的两种形态），集成时按「一份实现」
 * 合并为下面这一份，**没有**任何一处保留第二份同义条件：
 *
 *  · **常量名**取 MK‑5 侧的 `PLUGIN_VISIBLE_STATUS` / `VERSION_VISIBLE_AUDIT_STATUS`，
 *    并保留 MK‑4 侧的类型收紧（`satisfies` 对着 `schema.ts` 的两个 PG 枚举 ⇒ 枚举增删会编译报错，
 *    不会静默变成一个不存在的字面量）；
 *  · **纯函数签名**取 MK‑4 侧的位置入参 `isVersionPubliclyVisible(pluginStatus, auditStatus)`
 *    （MK‑5 的 `domains/market/registry.ts` 两个调用点已按此收口）；
 *  · **SQL 片段**（`publiclyVisibleJoinedFilter` / `publiclyVisiblePluginFilter`）只有 MK‑4 侧有 ——
 *    MK‑7 的分类计数已经改成本文件的消费者（原先是 `categories.ts` 里的一份私有同义实现）。
 *
 * ⚠️ 两个入参**都是** `string`：把 `pluginStatus` 与 `auditStatus` 写反了**不会**编译报错。
 * 因此所有调用点一律按 `(插件级, 版本级)` 的顺序书写；跨层传值时优先传整行命名字段。
 *
 * ## 三个导出面（按消费形态选，不要自己拼第四种）
 *
 * | 导出 | 形态 | 谁用 |
 * |---|---|---|
 * | `isVersionPubliclyVisible(pluginStatus, auditStatus)` | **纯函数**（一行一对值） | 已在内存里拿到 plugin + version 行的路径（M‑g 详情、M‑h/M‑i 取到版本行之后、评审/下载前的二次判定） |
 * | `publiclyVisibleJoinedFilter()` | SQL 片段（`plugins` **join** `pluginVersions`） | M‑h packument（要按版本列全表）、M‑i（按版本行取 tarball 键） |
 * | `publiclyVisiblePluginFilter(db)` | SQL 片段（`EXISTS`，只查 `plugins`） | 「插件级」计数/列表：M‑f 分类计数（已接）、M‑e 的 `total` |
 *
 * ### 用法（照抄即可，MK‑5 / MK‑6 worker 请勿另写条件）
 *
 * ```ts
 * // M‑h packument：只列 approved 版本（join 形态）
 * import { publiclyVisibleJoinedFilter } from './visibility.js'
 * const rows = await db
 *   .select({ version: pluginVersions.version, shasum: pluginVersions.tarballShasum })
 *   .from(pluginVersions)
 *   .innerJoin(plugins, eq(plugins.id, pluginVersions.pluginId))
 *   .where(and(eq(plugins.name, name), publiclyVisibleJoinedFilter()))
 *
 * // M‑i tarball：拿到版本行之后再判一次（同一判据，行级形态）
 * import { isVersionPubliclyVisible } from './visibility.js'
 * if (!isVersionPubliclyVisible(pluginRow.status, versionRow.auditStatus)) throw notFound()
 *
 * // M‑e 检索：插件级过滤（EXISTS 形态，与 M‑f 分类计数同一口径）
 * import { publiclyVisiblePluginFilter } from './visibility.js'
 * .where(and(publiclyVisiblePluginFilter(db), searchConditions))
 * ```
 *
 * **`yank` 为什么天然三处同时消失**：本判据只看 `audit_status`，而 `yank` 是
 * `approved → yanked` 的状态迁移（`state-machine.ts` 的唯一写入口）。于是「判据不变、
 * 数据变了」⇒ 下一次查询三处**都**自动看不到，不需要任何「通知缓存失效」的机制。
 * 反过来说：任何一处把 `approved` 写成别的值（例如自己判 `audit_status !== 'draft'`），
 * 就会在 yank 之后继续可见 —— 那正是 F‑6 要拦的缺陷。
 *
 * ### 与 `plugins.status` 的关系（两级状态，别压成一级）
 *
 * 插件级 `status` 是整插件的开关（`active | yanked`），版本级 `audit_status` 是单个版本的
 * 生命周期。本判据是**合取**：插件被下架（`plugins.status='yanked'`）时它名下**所有**
 * `approved` 版本同时不可见，即使版本行的 `audit_status` 还是 `approved`。
 *
 * ### 尚未收编的消费点（**故意留白，不是忘了**）
 *
 * · `plugins.ts` 的 `listPlugins({status})` 是**后台**列表（M‑d「我的插件」），不该套可见性判据。
 *
 * 收编进度：`domains/review/repo.ts` 的 `findPublicPluginByName()` 原来自拼同义条件，
 * 已在 **MK‑13** 改成调本文件，于是市场域的三个公开面（M‑e 检索 `search.ts` /
 * M‑f 分类计数 `categories.ts` / 评论 R‑a 的 `review/repo.ts`）共用同一个判据，
 * 本文件是它的**唯一实现** —— 之后新增公开读面也只许调它，不许再拼条件。
 *
 * @module src/domains/market/visibility
 */

/** 插件级状态（与 `plugins.status` 的 PG 枚举逐字同源）。 */
export type PluginStatus = (typeof pluginStatus.enumValues)[number]

/** 版本级审核状态（与 `plugin_versions.audit_status` 的 PG 枚举逐字同源）。 */
export type VersionAuditStatus = (typeof pluginVersionAuditStatus.enumValues)[number]

/**
 * 判据的**左半**：整插件在市场可见的唯一状态。
 *
 * 写成 `satisfies` 而不是裸字面量：枚举哪天加了状态（或改了名），这里会**编译报错**，
 * 而不是静默变成一个数据库里不存在的值。
 */
export const PLUGIN_VISIBLE_STATUS = 'active' satisfies PluginStatus

/** 判据的**右半**：单个版本可被公开读的唯一审核态。 */
export const VERSION_VISIBLE_AUDIT_STATUS = 'approved' satisfies VersionAuditStatus

/**
 * **判据本体**（F‑6）：这一对 `(plugins.status, plugin_versions.audit_status)` 对公众可见吗？
 *
 * 收 `string | null | undefined` 而不是收窄后的枚举：调用方手里的值来自 DB 行
 * （drizzle 给的是枚举，但 `unsafe()` / 原始 SQL / 未来的视图会给 `string`），
 * 而「没拿到值」必须判**不可见**（fail‑closed）而不是崩 —— 可见性判据的错误方向只能是
 * 「少给看」，不能是「多看」。
 *
 * 入参顺序固定为 `(插件级, 版本级)`（两者同类型，写反不会报错，见文件头的 ⚠️）。
 */
export function isVersionPubliclyVisible(
  pluginStatusValue: string | null | undefined,
  auditStatusValue: string | null | undefined,
): boolean {
  return (
    pluginStatusValue === PLUGIN_VISIBLE_STATUS && auditStatusValue === VERSION_VISIBLE_AUDIT_STATUS
  )
}

/**
 * 只判插件那一半（`plugins.status='active'`）。
 *
 * 单独导出是为了让 `publiclyVisibleJoinedFilter()` 与 `publiclyVisiblePluginFilter()` 共用
 * 同一个常量 —— 「插件可见」这个词在域内只允许有一种写法。
 */
export function isPluginActive(pluginStatusValue: string | null | undefined): boolean {
  return pluginStatusValue === PLUGIN_VISIBLE_STATUS
}

/**
 * **join 形态**的 SQL 片段：`plugins` 与 `pluginVersions` 两张**规范表**都在查询作用域里时用它。
 *
 * 返回值保证非 `undefined`（用 `sql` 拼而不是 `and()`）：`and()` 的返回类型是 `SQL | undefined`，
 * 而这里两个条件都非空 —— 让它返回 `undefined` 会让调用点要么加断言、要么留一条
 * 「漏传就变成全量返回」的路径（后者更糟：可见性判据静默失效）。
 *
 * 需要别名（`alias(pluginVersions, 'pv')`）的查询请拆成两半自己 `and()`：
 * `eq(plugins.status, PLUGIN_VISIBLE_STATUS)` + `eq(pv.auditStatus, VERSION_VISIBLE_AUDIT_STATUS)`
 * —— 常量仍取自本文件，判据不会分叉。
 */
export function publiclyVisibleJoinedFilter(): SQL<unknown> {
  return sql`${eq(plugins.status, PLUGIN_VISIBLE_STATUS)} and ${eq(
    pluginVersions.auditStatus,
    VERSION_VISIBLE_AUDIT_STATUS,
  )}`
}

/**
 * **插件级**（`EXISTS`）形态的 SQL 片段：`plugins.status='active'` **且**名下至少一个
 * `plugin_versions.audit_status='approved'`。
 *
 * 为什么 `EXISTS` 而不是 `join plugin_versions`：`EXISTS` 天然「至多命中一次」，
 * 一个插件有 3 个 approved 版本时不会把计数/列表放大成 3 倍。判据走
 * `plugin_versions_plugin_id_audit_status_idx`（`schema.ts`）。
 *
 * 语义与 `isVersionPubliclyVisible()` **逐字同义**：本片段 = 「存在一对
 * (active, approved) 使得可见」。MK‑7 的 `GET /market/categories` 计数、M‑e 的
 * `total` 都用它；单行判定用上面那个纯函数。
 */
export function publiclyVisiblePluginFilter(db: CorumCloudDb): SQL<unknown> {
  return sql`${eq(plugins.status, PLUGIN_VISIBLE_STATUS)} and ${exists(
    db
      .select({ one: sql`1` })
      .from(pluginVersions)
      .where(
        and(
          eq(pluginVersions.pluginId, plugins.id),
          eq(pluginVersions.auditStatus, VERSION_VISIBLE_AUDIT_STATUS),
        ),
      ),
  )}`
}