import { and, asc, eq, exists, inArray, sql, type SQL } from 'drizzle-orm'

import {
  categoryIdSchema,
  marketCategoriesResponseSchema,
  type MarketCategoriesResponse,
} from '@corum/corum-cloud-contract'

import type { CorumCloudDb } from '../../db/client.js'
import { categories, pluginVersions, plugins } from '../../db/schema.js'

/**
 * 市场域 · 分类目录（`steps/step-04-market-core.md` **MK‑7**）。
 *
 * 事实源：`reference/api.md` §5.4 **M‑f** `GET /market/categories` →
 * 裸数组 `[{id,label,count}]`、公开（无鉴权）；`reference/data-model.md` §6.1 `categories`
 * （`id/label/sort_order`，六条种子由迁移 `drizzle/0002_categories_seed.sql` 落库，MK‑1④）。
 *
 * 契约符号：`@corum/corum-cloud-contract` 的 `marketCategorySchema` /
 * `marketCategoriesResponseSchema` / `categoryIdSchema` —— **本文件不另写一份形状**
 * （UI 侧的 chips 与这里同一个枚举，DT‑8「取代 `PluginManagerPanel.tsx` 的写死 chips」）。
 *
 * ## 三条判据（就是下面的三段代码）
 *
 * ① **`count` = 该分类下「公开可见」的插件数**，口径与 F‑6 的
 *    `isVersionPubliclyVisible()` **逐字同义**：`plugins.status='active'` **且**存在至少一个
 *    `plugin_versions.audit_status='approved'`（`publiclyVisiblePluginFilter()` 是这个判据的
 *    **唯一**定义点，本文件与后续 M‑e/M‑g 共用）。为什么数**插件**而不是版本：chips 上的
 *    数字是「点进去能看到几个条目」，M‑e 的 `total` 也是插件数 —— 一个插件有 3 个 approved
 *    版本时，`join plugin_versions` 再 `count(*)` 会得到 3，点进去却只有 1 条（数字与列表
 *    对不上是最难查的那类缺陷）。所以是「先按分类 `GROUP BY` 聚合插件，`EXISTS` 判可见性」。
 * ② **空分类照常返回（`count: 0`）**，不消失：UI 需要**稳定的 chips 条数**（MK‑7②），
 *    「没插件就少一个 chip」会让用户以为分类被删了；而 `count:0` 让空态文案有据可依。
 *    实现上这是 `countByCategory.get(id) ?? 0` 那一行 —— 计数聚合**只返回有插件的分类**，
 *    0 由合并时补，不从 SQL 里「凑」。
 * ③ **按 `sort_order` 稳定排序**（MK‑7③）：`sort_order` 相同再按 `id` 兜底 —— 只按
 *    `sort_order` 排序时，同值的两行在 PostgreSQL 里的先后是**未定义**的（并发/计划变化都会
 *    让它变），而 JSON 数组的顺序是**线上判据**（UI 直接渲染），所以必须有确定性兜底。
 *
 * ## 为什么是两条查询而不是一条相关子查询
 *
 * 一条 SQL 也能写（`select c.id, (select count(*) from plugins p where p.category_id = c.id …)`），
 * 但 drizzle 对**选择列表里的 `sql` 片段**会做列名去限定化（选择代理：把已知列渲染成裸列名，
 * 实测得到 `where "category_id" = "id"` ⇒ `text = uuid` 的 42883），相关子查询的外层引用因此
 * 会绑错作用域、而且错得**不报语法错**（这里是被类型检查挡住的运气）。所以计数走独立的
 * `GROUP BY` 聚合（`EXISTS` 在 `where` 里 —— 那里 drizzle 正常限定列名），分类列表另取一次，
 * 在 JS 里按 `id` 合并。六行的目录接口，两条查询的成本可以忽略；换来的是「SQL 读得懂、
 * 判据不会被渲染层悄悄改写」。
 *
 * ## 为什么结果再 `parse()` 一遍契约 schema
 *
 * `categories.id` 是 `text` 主键（data-model §6.1，**没有 CHECK 限定那六个值**），而 wire 上
 * `id` 是 `categoryIdSchema` 的**枚举**。因此本查询按契约枚举取**闭集**（`inArray`）：库里若
 * 真出现第七行（手工灌数据 / 将来的新分类没先改契约），它不该静默出现在 chips 里 ——
 * 那会让桌面侧 `categoryIdSchema` 的消费方拿到非法值。闭集过滤 + `parse()` 两道一起保证
 * 「M‑f 的响应永远能被契约 schema 解析」（用例里两条都断言）。
 *
 * @module src/domains/market/categories
 */

/**
 * 契约枚举里的六个分类 id —— **wire 的合法闭集**（顺序即 `categoryIdSchema.options` 的顺序，
 * 但**不是** chips 的展示顺序：展示顺序由库里的 `sort_order` 决定，见判据③）。
 */
export const CATEGORY_IDS: readonly string[] = categoryIdSchema.options

/**
 * 「插件是否公开可见」的**插件级**判据（F‑6 的一半：`status='active'` ∧ 存在 approved 版本）。
 *
 * 导出是为了让后续 M‑e（`/market/search` 的 `total`）与 M‑g 复用同一个条件：四个消费点同一
 * 判据是 F‑6 的硬要求，复制一份 SQL 就等于留一条会分叉的路（「检索看不到但 tarball 能下」）。
 *
 * `EXISTS` 而不是 `join plugin_versions`：`EXISTS` 天然「至多命中一次」，一个插件多个 approved
 * 版本不会把计数与列表放大。判据走 `plugin_versions_plugin_id_audit_status_idx`（schema.ts）。
 */
export function publiclyVisiblePluginFilter(db: CorumCloudDb): SQL<unknown> {
  // 两个条件用 `sql` 拼而不是 `and(...)`：`and()` 的返回类型是 `SQL | undefined`，
  // 而这里两个条件都非空 ⇒ 让它返回 `undefined` 会让调用点要么加断言、要么留一条
  // 「漏传就变成全量计数」的路径。
  return sql`${eq(plugins.status, 'active')} and ${exists(
    db
      .select({ one: sql`1` })
      .from(pluginVersions)
      .where(
        and(eq(pluginVersions.pluginId, plugins.id), eq(pluginVersions.auditStatus, 'approved')),
      ),
  )}`
}

/**
 * MK‑7 的读取点：`GET /market/categories` 的**唯一**实现（路由只负责限流 + 返回）。
 *
 * 出参已过 `marketCategoriesResponseSchema`（含 `id` 枚举与 `count ≥ 0` 的整数断言）⇒
 * 调用方拿到的就是契约类型 `MarketCategoriesResponse`，不需要再投影一次。
 */
export async function listCategoriesWithCounts(
  db: CorumCloudDb,
): Promise<MarketCategoriesResponse> {
  // ① 每个分类下公开可见插件数。`count(*)` 没有列引用 ⇒ 不会踩选择代理的裸列名问题；
  //    `::int` 是刻意的：`count(*)` 是 bigint，postgres.js 会交成字符串（`'3'`），而契约的
  //    `count` 是 number —— 在 SQL 侧收敛比在 JS 侧 `Number()` 少一条「忘了转」的路径。
  const countRows = await db
    .select({
      categoryId: plugins.categoryId,
      count: sql<number>`count(*)::int`.mapWith(Number),
    })
    .from(plugins)
    .where(publiclyVisiblePluginFilter(db))
    .groupBy(plugins.categoryId)

  // 判据②：聚合只覆盖「有插件的分类」⇒ 空分类在合并时补 0（而不是靠 LEFT JOIN 兜）
  const countByCategory = new Map<string, number>()
  for (const row of countRows) {
    if (row.categoryId !== null) countByCategory.set(row.categoryId, row.count)
  }

  // ③ 六条分类 + 稳定排序。`id` 兜底保证 `sort_order` 打平时顺序也是确定的。
  const rows = await db
    .select({ id: categories.id, label: categories.label })
    .from(categories)
    .where(inArray(categories.id, [...CATEGORY_IDS]))
    .orderBy(asc(categories.sortOrder), asc(categories.id))

  return marketCategoriesResponseSchema.parse(
    rows.map((row) => ({
      id: row.id,
      label: row.label,
      count: countByCategory.get(row.id) ?? 0,
    })),
  )
}