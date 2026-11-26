import { pluginStatus, pluginVersionAuditStatus } from '../../db/schema.js'
import type { AuditStatus } from './state-machine.js'

/**
 * 市场可见性判据（F‑6）——**唯一实现**，M‑e / M‑g / M‑h / M‑i 四个消费点共用。
 *
 * 事实源：`reference/api.md` §5.4 的「可见性唯一判据（F‑6，写进一个共享函数，四个消费点共用）」
 * 与 `steps/step-04-market-core.md` MK‑4④ / MK‑5②。
 *
 * 判据就一句：
 *
 * ```
 * plugins.status = 'active'  AND  plugin_versions.audit_status = 'approved'
 * ```
 *
 * 为什么必须是**一个函数**而不是四份 `if`：这四个面里任何一个取巧，都会产出「检索看不到
 * 但 tarball 能下」的越权组合，而这种组合**不报错**——它只是悄悄地把审核闸门绕过去了。
 * 所以 MK‑5 的 packument 与 tarball 两个端点都调这里，MK‑4/MK‑6 的检索也调这里。
 *
 * ## 用法（两种查法，同一个结论）
 *
 * ① **已拿到行**（drizzle 的投影用下面的列别名，即可直接喂进来）：
 *
 * ```ts
 * const rows = await db.select({
 *   pluginStatus: plugins.status,        // ← 别名就是本文件入参的字段名
 *   auditStatus: pluginVersions.auditStatus,
 * }).from(pluginVersions).innerJoin(plugins, eq(plugins.id, pluginVersions.pluginId))
 * ...
 * if (!isVersionPubliclyVisible(row)) continue
 * ```
 *
 * ② **要在 SQL 里过滤**（M‑e 的检索必须下推到 `WHERE`）：用下面两个**常量**，
 *    `where(and(eq(plugins.status, PLUGIN_VISIBLE_STATUS), eq(pluginVersions.auditStatus, VERSION_VISIBLE_AUDIT_STATUS)))`
 *    —— 常量与谓词同源，所以「SQL 口径」与「内存口径」不可能分叉。
 *
 * ## 为什么入参是 `string` 而不是窄类型
 *
 * 调用方常常拿的是 drizzle 之外的东西（`script/dev-approve.ts`、未来 admin 导出）。窄类型
 * 只会逼调用方 `as` 一次（`as` 之后就假装通过了校验）；这里用 `string` 收下、按字面量判定，
 * 非法值一律 `false` —— 「不认识的状态一律不可见」是安全侧默认。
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
 * 写成 `satisfies` 而不是裸字面量：枚举哪天加了状态，这里不会静默变成「一个不存在的值」。
 */
export const PLUGIN_VISIBLE_STATUS = 'active' satisfies PluginStatus

/** 判据的**右半**：单个版本可被公开读的唯一审核态。 */
export const VERSION_VISIBLE_AUDIT_STATUS = 'approved' satisfies AuditStatus

/** 判定所需的两条事实（字段名与 drizzle 投影别名一致，见文件头的用法①）。 */
export interface VersionVisibilityFacts {
  /** `plugins.status`（`active | yanked`）。 */
  readonly pluginStatus: string
  /** `plugin_versions.audit_status`（六态）。 */
  readonly auditStatus: string
}

/**
 * 这个版本此刻是否**公开可见**（packument / tarball / 检索 / 详情共用）。
 *
 * 纯函数：不碰 DB、不抛异常。`yanked` 的插件、以及 `draft | submitted | reviewing |
 * rejected | yanked` 的版本一律 `false`（F‑6：yank 之后三处同时消失）。
 */
export function isVersionPubliclyVisible(facts: VersionVisibilityFacts): boolean {
  return (
    facts.pluginStatus === PLUGIN_VISIBLE_STATUS &&
    facts.auditStatus === VERSION_VISIBLE_AUDIT_STATUS
  )
}

/** 插件整行是否在市场可见（M‑e 的插件级过滤；版本级仍需 {@link isVersionPubliclyVisible}）。 */
export function isPluginPubliclyVisible(status: string): boolean {
  return status === PLUGIN_VISIBLE_STATUS
}