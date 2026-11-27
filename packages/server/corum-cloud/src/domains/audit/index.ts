import { and, desc, eq, gte, lt, lte, sql, type SQL } from 'drizzle-orm'

import type { CorumCloudDb } from '../../db/client.js'
import { auditLogs } from '../../db/schema.js'
import { AUTH_AUDIT_ACTIONS } from '../auth/codes.js'
import { DELETION_AUDIT_ACTIONS } from '../auth/deletion.js'
import { IDENTITY_AUDIT_ACTIONS } from '../profile/identities.js'
import { REVIEW_MODERATION_AUDIT_ACTIONS } from '../review/moderation.js'

/**
 * **审计域**（ADM‑5，`steps/step-05-review-admin.md` ADM‑5①–④ + `reference/data-model.md` §6.5）。
 *
 * 事实源：`reference/api.md` §5.5 **AD‑f** `GET /admin/audit`（`?actor=&action=&targetType=&from=&to=&cursor=`）
 * + data-model §6.1 的 `audit_logs` 列语义 + §6.5 的「只增不改三腿」。
 *
 * ## 本文件只做三件事（**不**复制第二份写入逻辑）
 *
 * | 职责 | 落点 |
 * |---|---|
 * | ① **动作名单一登记处**：10 类必达动作 + 各域已有名字，任何一个名字只在这里拼一次 | `AUDIT_ACTIONS` |
 * | ② **写入接缝**：转出 `writeAudit()`（`domains/auth/audit.ts` 的实现是唯一写入点） | `writeAudit` re‑export + `AUDIT_TARGET_TYPE` |
 * | ③ **读面**：AD‑f 的筛选/分页查询（只读，绝不 UPDATE/DELETE） | `queryAuditLogs()` |
 *
 * ## 为什么动作名要集中登记（而不是各域各自拼字符串）
 *
 * ADM‑5① 的判据是「10 类动作**每一类**都在 `audit_logs` 有行」，②是「行含
 * `actor_user_id`/`action`/`target_type`/`target_id`/`metadata`」。这两条只有在
 * **名字唯一**时才可验：`plugin.approve` 与 `plugin.approved` 各行其是时，AD‑f 按
 * `action=plugin.approve` 查出来的永远是半个故事，而两条都「有行」、都不报错。
 * 因此本表与既有域常量**同一个字符串**（`AUTH_AUDIT_ACTIONS` / `DELETION_AUDIT_ACTIONS`
 * / `IDENTITY_AUDIT_ACTIONS` / `REVIEW_MODERATION_AUDIT_ACTIONS` 直接引用，不重打一遍）——
 * 域内改名时这里跟着编译报错，而不是静默分叉。
 *
 * ## 只增不改的三条腿（本文件是第 3 条腿的一半：**没有**改/删的代码路径）
 *
 * 1. `corum_app` 角色对 `audit_logs` 只有 `SELECT, INSERT`（`src/db/roles.sql` §4）；
 * 2. `BEFORE UPDATE OR DELETE OR TRUNCATE` 触发器一律 `RAISE EXCEPTION`（`drizzle/0001_init.sql`）；
 * 3. 服务内无写点：本文件只有 `insert`（经 `writeAudit`）与 `select`（`queryAuditLogs`），
 *    并由 `test/audit-log-append-only.spec.ts` 的静态扫描钉住 —— 那条判据是**第三腿**，
 *    不是唯一一腿（data-model §6.5 明文）。
 *
 * @module src/domains/audit
 */

/**
 * 审计动作名（`audit_logs.action`）的**唯一登记处**。
 *
 * 分组只是给人读的；`ADM5_REQUIRED_ACTIONS` 才是机器判据（10 类各一行）。
 */
export const AUDIT_ACTIONS = {
  // ── 审核（AD‑c；状态机经 `auditAction` 覆盖默认值写入）────────────────────
  /**
   * 审核通过（AD‑c `decision:'approve'`）。
   *
   * 审核面的路由把它传给 `applyVersionTransition(…, { auditAction: AUDIT_ACTIONS.pluginApprove })`
   * —— 状态机是 `audit_status` 的唯一写入口（ADM‑1b③），**不**在别处补一条 UPDATE。
   *
   * **名字跟写点（ADM‑3 的 `domains/admin/review.ts`）：`review.approve`。**
   * `reference/data-model.md` §6.1 的 `plugin.approve` 只是那一列的举例，而真实写点早在
   * MK‑13/ADM‑3 就定成了 `review.*`（main 的 `test/domains/state-machine.spec.ts` 的
   * 「审计动作名可覆盖」用例也以 `review.approve` 为准）。本表若另立一个名字，
   * AD‑f 按 `action=plugin.approve` 查就永远查不到那批行 —— 正是本文件头警告的
   * 「两条都『有行』、都不报错」的形态，所以这里**跟随写点**而不是跟随举例。
   */
  pluginApprove: 'review.approve',
  /** 审核驳回（AD‑c `decision:'reject'`，`metadata.rejectReason` 带原文）。 */
  pluginReject: 'review.reject',

  // ── 审核流水里的另两个写点（ADM‑3 / MK‑14；不在 10 类必达清单里，但名字要登记）──
  /** 审核员领单（AD‑c 的 `submitted → reviewing`；与决策分开，追溯链才看得出谁领了哪条）。 */
  reviewClaim: 'review.claim',
  /**
   * 管理员把**已下架**版本重开审核（`yanked → submitted`，ADM‑4④ 的可用面；
   * 写点 = `domains/admin/review.ts` 的 `REVIEW_RESUBMIT_AUDIT_ACTION`，
   * 入口 = `POST /admin/review/:pluginId/:version/resubmit`）。
   *
   * 与「作者撤回/审核员驳回」区分开：这条边上**只有管理员**走得通（矩阵只授予
   * `admin`/`system`），所以它追的是「谁把被下架的内容放回了队列」，而不是作者行为。
   */
  reviewResubmit: 'review.resubmit',
  /** MK‑14 审核结果通知投递失败（`market/review-notify.ts`；不被抛出，只留痕）。 */
  reviewNotifyFailed: 'review.notify_failed',

  // ── 管理面（AD‑d / AD‑e，本单元新增）──────────────────────────────────────
  /** 封禁用户（AD‑d）。`metadata` = 级联计数（yank 版本数 / 插件数 / 吊销会话数）。 */
  userBan: 'user.ban',
  /** 解封用户（AD‑d 的反向；版本审核态**不回退**，见 `admin/ban.ts` 文件头）。 */
  userUnban: 'user.unban',
  /** 下架插件（AD‑e；封禁级联也用它，`metadata.via` 区分入口）。 */
  pluginYank: 'plugin.yank',
  /** 恢复插件可见性（AD‑e 的反向；版本审核态**不回退**）。 */
  pluginRestore: 'plugin.restore',

  // ── 内容（MK‑2 上传；data-model §6.1 未点名，名字在此登记一次）────────────
  /** 作者上传（M‑a 建档 / M‑b 加版本）。目标 = 新建的 `plugin_versions` 行。 */
  pluginUpload: 'plugin.upload',

  // ── 已有写点（**引用，不重打**）────────────────────────────────────────────
  /** A‑d 登录失败（邮箱不存在 / 口令错 / 账号不可用）。 */
  loginFailed: AUTH_AUDIT_ACTIONS.loginFailed,
  /** F‑2 宽限期外用 refresh 重用 ⇒ 整设备吊销。 */
  refreshReuseDetected: AUTH_AUDIT_ACTIONS.refreshReuseDetected,
  /** A‑r / A‑j 改密。 */
  passwordChanged: AUTH_AUDIT_ACTIONS.passwordChanged,
  /** A‑p 发起注销（软删 + 冷静期）。 */
  accountDeletionRequested: DELETION_AUDIT_ACTIONS.requested,
  /** AUTH‑9 到期匿名化（`jobs/auth-purge-due.ts` 的裸 SQL 写点）。 */
  accountAnonymized: 'account.anonymized',
  /** B‑e 解绑第三方身份。 */
  identityUnlinked: IDENTITY_AUDIT_ACTIONS.unlinked,
  /** AD‑g 评论屏蔽 / 撤销屏蔽（同一 action，`metadata.hide` 区分方向）。 */
  reviewHide: REVIEW_MODERATION_AUDIT_ACTIONS.hide,
} as const

export type AuditActionName = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS]

/**
 * ADM‑5① 的 **10 类必达动作**（逐条对应任务表的措辞）。
 *
 * 顺序与任务表一致，便于把「逐类核查」的表格直接对照证据文档。每一条都必须有**真实写点**
 * （`test/domains/admin-ban-audit.spec.ts` 的「10 类落点」用例逐类触发一次并查表）。
 */
export const ADM5_REQUIRED_ACTIONS = [
  /** ① 审核通过 */
  AUDIT_ACTIONS.pluginApprove,
  /** ① 审核驳回 */
  AUDIT_ACTIONS.pluginReject,
  /** ② 封禁用户 */
  AUDIT_ACTIONS.userBan,
  /** ③ 下架插件 */
  AUDIT_ACTIONS.pluginYank,
  /** ④ 上传 */
  AUDIT_ACTIONS.pluginUpload,
  /** ⑤ 登录失败 */
  AUDIT_ACTIONS.loginFailed,
  /** ⑥ refresh 重用 */
  AUDIT_ACTIONS.refreshReuseDetected,
  /** ⑦ 账号注销 */
  AUDIT_ACTIONS.accountDeletionRequested,
  /** ⑧ 解绑身份 */
  AUDIT_ACTIONS.identityUnlinked,
  /** ⑨ 改密 */
  AUDIT_ACTIONS.passwordChanged,
  /** ⑩ 评论屏蔽 */
  AUDIT_ACTIONS.reviewHide,
] as const

/**
 * `audit_logs.target_type` 的取值（同一份登记，别在各域各拼一遍）。
 *
 * `plugin_version` 与 `plugin` 是两个目标类型：审核/上传动作的**目标**是版本行
 * （`target_id = plugin_versions.id`），下架动作的目标是插件行 —— 混用会让
 * 「这个插件被下架过几次」与「这个版本被审过几次」变成同一条查询。
 */
export const AUDIT_TARGET_TYPE = {
  user: 'user',
  plugin: 'plugin',
  pluginVersion: 'plugin_version',
  pluginReview: 'plugin_review',
  device: 'device',
  identity: 'identity',
} as const

export type AuditTargetType = (typeof AUDIT_TARGET_TYPE)[keyof typeof AUDIT_TARGET_TYPE]

/** 写审计的转出（**唯一实现**在 `domains/auth/audit.ts`，本文件不复制一份）。 */
export { writeAudit, type AuditEntry, type AuditWriter, type DbWriter } from '../auth/audit.js'

/** AD‑f 的一行（wire 形状；`metadata` 原样下发，它是 JSONB 里已有的对象）。 */
export interface AuditLogEntry {
  readonly id: number
  readonly actorUserId: string | null
  readonly action: string
  readonly targetType: string | null
  readonly targetId: string | null
  readonly metadata: Record<string, unknown> | null
  /** ISO‑8601（**wire 统一口径**，`reference/api.md` 的 `wire 统一口径 = toISOString()`）。 */
  readonly createdAt: string
}

/** AD‑f 的筛选条件（全部可选，缺省 = 最近 `limit` 条）。 */
export interface AuditQueryFilter {
  /** 谁做的（`audit_logs.actor_user_id`；系统动作为 `null`，**不能**用它筛「系统动作」）。 */
  readonly actor?: string | undefined
  /** 动作名（`audit_logs.action`，等值；用 `ADM5_REQUIRED_ACTIONS` 里的名字）。 */
  readonly action?: string | undefined
  /** 目标类型（`audit_logs.target_type`）。 */
  readonly targetType?: string | undefined
  /** 起始时刻（含）。 */
  readonly from?: Date | undefined
  /** 结束时刻（含）。 */
  readonly to?: Date | undefined
  /** 分页游标：上一页最后一行的 `id`（**倒序**分页：新 → 旧）。 */
  readonly cursor?: number | undefined
  /** 每页上限（契约层已钳到 1..100；内部再兜一次）。 */
  readonly limit: number
}

/** 一页结果（`nextCursor` 为 `null` = 没有下一页）。 */
export interface AuditQueryPage {
  readonly entries: AuditLogEntry[]
  readonly nextCursor: number | null
}

/** AD‑f 的每页上限（与 `pageLimitSchema` 的口径一致：≤100）。 */
export const AUDIT_QUERY_MAX_LIMIT = 100

/**
 * AD‑f 的查询（**只读**）。
 *
 * ## 分页为什么是「id 倒序 + cursor = 上一页最后一行的 id」
 *
 * `id` 是 `bigserial`，天然单调 ⇒ `id < cursor` 就是「比这一行更早的行」，
 * 不需要 `created_at` 的唯一性假设（同一事务里两行审计的 `created_at` 可以完全相同，
 * 用时间戳做游标会漏行或重复行）。`created_at` 只作筛选区间。
 *
 * ## 为什么 `from`/`to` 用 `Date` 而不是字符串
 *
 * 路由层用契约的 `cloudTimestampSchema` 校验过形状，再 `new Date()` 一次：时区偏移在
 * **一个地方**折掉（`validate.ts` 之后本文件不再解析字符串），于是「按时间筛」不会
 * 因为调用方发 `+08:00` 而少查 8 小时。
 *
 * 排序固定 `id desc`（审计流水的最新在前）：AD‑f 的用途是「刚才那次封禁写了什么」，
 * 正序会让人翻到最后一页才看见。
 */
export async function queryAuditLogs(
  db: Pick<CorumCloudDb, 'select'>,
  filter: AuditQueryFilter,
): Promise<AuditQueryPage> {
  const conditions: SQL[] = []
  if (filter.actor !== undefined) conditions.push(eq(auditLogs.actorUserId, filter.actor))
  if (filter.action !== undefined) conditions.push(eq(auditLogs.action, filter.action))
  if (filter.targetType !== undefined) conditions.push(eq(auditLogs.targetType, filter.targetType))
  if (filter.from !== undefined) conditions.push(gte(auditLogs.createdAt, filter.from))
  if (filter.to !== undefined) conditions.push(lte(auditLogs.createdAt, filter.to))
  if (filter.cursor !== undefined) conditions.push(lt(auditLogs.id, filter.cursor))

  const limit = Math.min(Math.max(Math.trunc(filter.limit), 1), AUDIT_QUERY_MAX_LIMIT)
  // 多取一行判「还有没有下一页」：`limit+1` 命中 ⇒ 有下一页，回给调用方的那一页仍是 `limit` 条
  const rows = await db
    .select({
      id: auditLogs.id,
      actorUserId: auditLogs.actorUserId,
      action: auditLogs.action,
      targetType: auditLogs.targetType,
      targetId: auditLogs.targetId,
      metadata: auditLogs.metadata,
      createdAt: auditLogs.createdAt,
    })
    .from(auditLogs)
    .where(conditions.length === 0 ? sql`true` : and(...conditions))
    .orderBy(desc(auditLogs.id))
    .limit(limit + 1)

  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  const entries = page.map((row) => ({
    id: row.id,
    actorUserId: row.actorUserId,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    metadata: row.metadata,
    createdAt: row.createdAt.toISOString(),
  }))
  const last = entries[entries.length - 1]
  return { entries, nextCursor: hasMore && last !== undefined ? last.id : null }
}