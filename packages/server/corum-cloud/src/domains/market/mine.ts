import { asc, desc, eq } from 'drizzle-orm'

import {
  myPluginsResponseSchema,
  type AuditStatus,
  type MyPluginsResponse,
} from '@corum/corum-cloud-contract'

import type { CorumCloudDb } from '../../db/client.js'
import { pluginVersions, plugins } from '../../db/schema.js'
import type { PluginRow } from './plugins.js'
import type { PluginVersionRow } from './versions.js'

/**
 * 市场域 · **M‑d `GET /plugins/mine`（我的发布）** 的读模型。
 *
 * 事实源：`reference/api.md` §5.4 M‑d（含「两级状态层级」那一节）、
 * `reference/data-model.md` §6.1（`plugins` / `plugin_versions` 列）、契约
 * `@corum/corum-cloud-contract` 的 `myPluginSchema` / `myPluginVersionSchema` /
 * `myPluginsResponseSchema`。
 *
 * ## 为什么这个端点必须存在（D‑2）
 *
 * 它是桌面 **DT‑10**（「我的发布」页）与 **MK‑14⑤**（驳回理由必须**原文**可见）唯一的
 * P0 数据源。少这一条，作者提交完就再也看不到自己版本的去向，被驳回时连理由都拿不到 ——
 * 邮箱通知在 dev/test 走 Mailhog（Q‑2 暂缓真实送达），所以「必须有一个能读到
 * `reject_reason` 原文的 API」不是可选优化。
 *
 * ## 两级状态**不许压成一个字段**
 *
 * · 插件级 `status`（`plugins.status`：`active | yanked`）= 整插件是否在市场可见；
 * · 版本级 `auditStatus`（`plugin_versions.audit_status`：`draft | submitted | reviewing |
 *   approved | rejected | yanked`）= 某个具体版本的审核/生命周期态，**只出现在 `versions[]`**。
 *
 * 压成一级就表达不出「已上架的插件下挂着一个 draft 版本」这种真实状态（api.md M‑d 注）。
 * `rejectReason` 同理是**版本级**列：真值在 `versions[]` 每项里，本文件不给插件一级造
 * 冗余字段（契约 `myPluginSchema` 也没有那个字段 —— api.md 说它「只作便捷冗余、**不得**
 * 作为判据」，既然判据只能看 `versions[]`，少一个必与 `versions[]` 失同步的字段）。
 *
 * ## `?status=` 过滤的是**插件集合**
 *
 * 按 api.md 原文：「按**版本**审核态过滤（**返回含该态版本的那些插件**）」。所以
 * `versions[]` 仍是该插件的**全部版本**（真值全集，消费方自己挑那个 rejected 的），
 * 过滤只决定「这个插件要不要出现」。过滤 **不是** 插件级 `status` —— 那是另一根轴。
 *
 * @module src/domains/market/mine
 */

/** `listMyPlugins()` 的入参。 */
export interface ListMyPluginsInput {
  /** 只看这个用户（`users.id`）名下的插件 —— **owner 隔离的唯一入口**，不接受「全部」。 */
  readonly ownerUserId: string
  /** 只保留「含该审核态版本」的插件（api.md M‑d 的 `?status=`）。 */
  readonly status?: AuditStatus | undefined
}

/** 一次查询的一行：`plugins` × `plugin_versions`（`leftJoin`，见下方 `listMyPlugins()`）。 */
interface MyPluginRow {
  readonly pluginId: string
  readonly name: string
  readonly displayName: string | null
  readonly categoryId: string | null
  readonly status: PluginRow['status']
  readonly latestApprovedVersion: string | null
  readonly version: string | null
  readonly auditStatus: PluginVersionRow['auditStatus'] | null
  readonly rejectReason: string | null
  readonly submittedAt: Date | null
}

/**
 * 分组过程中的中间形状（**故意比 wire 宽**：库里是 `text` / `pgEnum`，wire 是契约枚举）。
 *
 * 收窄一律交给最后那一次 `myPluginsResponseSchema.parse()` —— 与 `categories.ts` 的
 * 处理同一手法：`categories.id` / `plugins.category_id` 是 `text`，库里理论上能出现
 * 契约枚举之外的值，此时**响应该炸在 parse 上**（一处可观测的失败），而不是在域里写
 * `as` 把它悄悄放过 wire。
 */
interface MyPluginDraft {
  pluginId: string
  name: string
  displayName: string
  categoryId: string | null
  status: string
  latestApprovedVersion: string | null
  versions: Array<{
    version: string
    auditStatus: string
    rejectReason: string | null
    submittedAt: string | null
  }>
}

/**
 * 列「我的发布」：我的插件 + 各自名下的**全部版本**（含每版的审核态与拒因原文）。
 *
 * 排序与两处既有仓储同一口径：插件按 `name ASC`（`listPluginsByOwner()` 的稳定序），
 * 版本按 `created_at DESC` 再 `version ASC`（`listVersionsByPlugin()` 的「发布历史」序）。
 *
 * **`leftJoin` 而不是 `innerJoin`**：一个刚建好、还没传版本的插件行也必须出现在「我的发布」
 * 里（作者要能看到它并去上传），`innerJoin` 会把它静默吃掉。代价是可能出现
 * `version === null` 的空行，下面按空行跳过。
 *
 * 出参在域内过一遍契约 `myPluginsResponseSchema`（与 `search.ts` 同一纪律：服务端**出参**
 * 也 parse，wire 形状与契约同源；缺字段/越界在这里就炸，而不是等桌面侧渲染出空白）。
 */
export async function listMyPlugins(
  db: CorumCloudDb,
  input: ListMyPluginsInput,
): Promise<MyPluginsResponse> {
  const rows: MyPluginRow[] = await db
    .select({
      pluginId: plugins.id,
      name: plugins.name,
      displayName: plugins.displayName,
      categoryId: plugins.categoryId,
      status: plugins.status,
      latestApprovedVersion: plugins.latestApprovedVersion,
      version: pluginVersions.version,
      auditStatus: pluginVersions.auditStatus,
      rejectReason: pluginVersions.rejectReason,
      submittedAt: pluginVersions.submittedAt,
    })
    .from(plugins)
    .leftJoin(pluginVersions, eq(pluginVersions.pluginId, plugins.id))
    .where(eq(plugins.ownerUserId, input.ownerUserId))
    // `DESC` 在 Postgres 里默认 NULLS FIRST ⇒ 无版本的行排在自己的唯一一行上，不影响分组
    .orderBy(asc(plugins.name), desc(pluginVersions.createdAt), asc(pluginVersions.version))

  const grouped = new Map<string, MyPluginDraft>()
  for (const row of rows) {
    let plugin = grouped.get(row.pluginId)
    if (plugin === undefined) {
      plugin = {
        pluginId: row.pluginId,
        name: row.name,
        // `plugins.display_name` 可空、契约是 `z.string()` ⇒ 空串而不是 null
        // （与 `search.ts` 的 `publisher: plugin.publisher ?? ''` 同一手法：wire 上不出现 null 字符串）
        displayName: row.displayName ?? '',
        categoryId: row.categoryId,
        status: row.status,
        latestApprovedVersion: row.latestApprovedVersion,
        versions: [],
      }
      grouped.set(row.pluginId, plugin)
    }

    // `leftJoin` 的空行（这个插件一个版本都还没有）
    if (row.version === null || row.auditStatus === null) continue
    plugin.versions.push({
      version: row.version,
      auditStatus: row.auditStatus,
      // **原文**透出（MK‑14⑤ 的 P0 判据）：库里是 `text NULL`，没驳回就是 null，
      // 不许折成空串 —— 「没有被驳回」与「驳回了但理由为空」是两件事（后者不该发生）。
      rejectReason: row.rejectReason,
      submittedAt: row.submittedAt === null ? null : row.submittedAt.toISOString(),
    })
  }

  const result = [...grouped.values()]
  if (input.status !== undefined) {
    const wanted = input.status
    return myPluginsResponseSchema.parse(
      result.filter((plugin) =>
        plugin.versions.some((version) => version.auditStatus === wanted),
      ),
    )
  }
  return myPluginsResponseSchema.parse(result)
}