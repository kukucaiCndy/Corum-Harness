import { and, eq, ne } from 'drizzle-orm'

import type { CorumCloudDb } from '../../db/client.js'
import { pluginVersions, plugins, users } from '../../db/schema.js'
import { createApiError } from '../../http/errors.js'
import { AUDIT_ACTIONS, AUDIT_TARGET_TYPE, writeAudit } from '../audit/index.js'
import type { Clock } from '../auth/clock.js'
import { markAllDevicesRevoked, revokeAllRefreshForUser } from '../auth/sessions.js'
import { revokeAllWebSessionsForUser } from '../auth/web-session.js'
import { applyVersionTransition, type AuditActor } from '../market/state-machine.js'
import { recomputeLatestApprovedVersion } from '../market/version-status.js'

/**
 * **封禁 / 解封用户**（ADM‑4，`steps/step-05-review-admin.md` ADM‑4①–⑤，api.md **AD‑d**）。
 *
 * 事实源：`reference/api.md` §5.5 AD‑d（`POST /admin/users/:userId/ban`，`{reason}` ⇒ `204`，
 * 「级联：其全部插件的 approved 版本转 `yanked`」）+ `reference/data-model.md` §6.1 的两级状态
 * + `steps/step-05-review-admin.md` 执行记录的**硬前置 1**（`plugins.status` 与
 * `plugin_versions.audit_status` 是两个独立轴）。
 *
 * ## 级联为什么必须动**两个轴**（这是本文件存在的全部理由）
 *
 * 封禁只把 `plugins.status` 置 `yanked` 是不够的 —— `cancel-deletion`（A‑q）会把该用户的
 * 全部插件恢复 `active`，那时版本若还是 `approved`，`/market/search`、`/registry`、tarball
 * 三处会**重新可见**（`domains/auth/deletion.ts` 文件头已把这条登记为 ADM‑4 落地前必须
 * 收口的硬前置）。所以封禁必须：
 *
 *  ① **版本轴**：该用户名下**所有 `approved` 版本** → `yanked`（经
 *     `applyVersionTransition(actor='admin')`，矩阵里 `approved→yanked` 已授予 admin）；
 *  ② **插件轴**：`plugins.status` → `yanked`（整插件不可见，含尚未被审的版本）；
 *  ③ 两条轴各自留下审计（版本轴由状态机逐版本写 `plugin.yank`，插件轴一条 `user.ban`）。
 *
 * 于是「解封」即使只恢复插件轴，版本轴仍是 `yanked` ⇒ **不自动回 approved**（ADM‑4④：
 * 防封禁期偷偷发布）。要重新上架必须由管理员把版本重新推进审核（`yanked→submitted`，
 * 状态机矩阵里只授予 `admin`/`system`）。
 *
 * ## 解封为什么**不回退**版本审核态
 *
 * 版本的审核结论是**审核动作**的产物，不是所有者状态的函数（与 `deletion.ts` 不变量 3 同一条
 * 口径）。回退等于「封禁解除 ⇒ 上次审核的结论自动恢复」，那正好把封禁期变成一条
 * 「悄悄改内容、等解封自动上架」的通道。
 *
 * ## 会话吊销（ADM‑4②：被封禁用户登录 ⇒ `403 account_banned`）
 *
 * 登录侧判据（`login.ts` / `rotate.ts` 的 `status === 'banned'`）本来就在；但**已经发出的**
 * 凭证必须立刻失效，否则 15min 的 access 与在用的 WebSession 还能继续操作。因此本函数在同一
 * 个事务里吊销该用户全部 refresh（`revoked_reason='admin'` —— 枚举里正是为管理动作留的那一格）、
 * 标记全部设备撤销、**删掉**全部 `web_sessions`（cookie 面绝不续命）。
 *
 * ## 幂等
 *
 * 已经是 `banned` ⇒ 直接返回 `changed:false`，**不写库也不写审计**（与 MK‑13 屏蔽的幂等口径
 * 一致：审计流水是「每一次真实状态变更一条」，重试不该变成第二条痕）。
 *
 * @module src/domains/admin/ban
 */

/** 本域错误码（admin 管理面的域码在域内登记一处）。 */
export const ADMIN_BAN_ERROR_CODES = {
  /** AD‑d：`userId` 不存在（404）。 */
  userNotFound: 'user_not_found',
  /** AD‑d：该行已匿名化（`status='anonymized'`），封禁一个不存在的账户没有语义（409）。 */
  accountAnonymized: 'account_anonymized',
  /** 解封：当前不处于 `banned`（409，不静默成功）。 */
  notBanned: 'not_banned',
} as const

/** 封禁的装配依赖（与其它域一致：`db` + `clock` 都是**装配方给的那一个**实例）。 */
export interface AdminBanDeps {
  readonly db: CorumCloudDb
  readonly clock: Clock
}

/** 封禁入参。 */
export interface BanUserInput {
  /** 被封禁的用户 id（AD‑d 的路径参数）。 */
  readonly userId: string
  /** 操作者（admin 的 `users.id`）—— 写进 `audit_logs.actor_user_id`。 */
  readonly actorUserId: string
  /** 封禁理由（契约 `reasonSchema` 已保证 1..500；进审计 `metadata.reason`）。 */
  readonly reason: string
  /** 已哈希的来源 IP（`hashIp()`；未配盐为 `null`）。 */
  readonly ipHash: Buffer | null
}

/** 封禁的结果（路由层折 `204`，这些计数只进审计与日志）。 */
export interface BanUserOutcome {
  /** `false` = 幂等命中（本来就 banned，零写入）。 */
  readonly changed: boolean
  readonly yankedVersionCount: number
  readonly yankedPluginCount: number
  readonly revokedRefreshCount: number
  readonly revokedWebSessionCount: number
}

/** 解封的结果。 */
export interface UnbanUserOutcome {
  readonly changed: boolean
  /** 被恢复为 `active` 的插件行数（版本审核态**不动**）。 */
  readonly restoredPluginCount: number
}

/** 封禁级联里「逐版本下架」共用的 actor（管理面入口，见状态机的 actor 维度）。 */
function adminActor(actorUserId: string): AuditActor {
  return { kind: 'admin', userId: actorUserId }
}

/**
 * `POST /admin/users/:userId/ban`（AD‑d）：封禁 + 级联下架 + 全会话吊销 + 审计。
 *
 * 顺序是判据的一部分：**先认人（404/409）、再一个事务做完状态与级联、最后一条审计**。
 * 任何一步失败都整体回滚 —— 「用户被封了但插件还在架上」是最不能接受的部分成功。
 */
export async function banUser(deps: AdminBanDeps, input: BanUserInput): Promise<BanUserOutcome> {
  const existing = await deps.db
    .select({ id: users.id, status: users.status })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1)
  const target = existing[0]
  if (target === undefined) {
    throw createApiError(
      404,
      ADMIN_BAN_ERROR_CODES.userNotFound,
      '用户不存在',
      { userId: input.userId },
    )
  }
  if (target.status === 'anonymized') {
    throw createApiError(
      409,
      ADMIN_BAN_ERROR_CODES.accountAnonymized,
      '该账户已完成注销（数据已匿名化），无法封禁',
      { userId: input.userId },
    )
  }
  // 幂等：已经 banned ⇒ 零写入、零审计（见文件头「幂等」）
  if (target.status === 'banned') {
    return {
      changed: false,
      yankedVersionCount: 0,
      yankedPluginCount: 0,
      revokedRefreshCount: 0,
      revokedWebSessionCount: 0,
    }
  }

  const now = deps.clock.nowDate()
  const actor = adminActor(input.actorUserId)

  return deps.db.transaction(async (tx) => {
    // ① 用户轴：条件更新（`status <> 'anonymized'`）—— 与「读」之间的并发由它兜住
    const banned = await tx
      .update(users)
      .set({ status: 'banned', updatedAt: now })
      .where(and(eq(users.id, input.userId), ne(users.status, 'anonymized')))
      .returning({ id: users.id })
    if (banned.length === 0) {
      // 并发：读与写之间被 purge 匿名化了（否则上面的 404/409 已经拦下）
      throw createApiError(
        409,
        ADMIN_BAN_ERROR_CODES.accountAnonymized,
        '该账户在本次请求期间已完成注销（数据已匿名化）',
        { userId: input.userId },
      )
    }

    // ② 版本轴：全部 approved 版本 → yanked（**唯一写入口**是状态机）
    const approved = await tx
      .select({ id: pluginVersions.id, pluginId: pluginVersions.pluginId })
      .from(pluginVersions)
      .innerJoin(plugins, eq(plugins.id, pluginVersions.pluginId))
      .where(and(eq(plugins.ownerUserId, input.userId), eq(pluginVersions.auditStatus, 'approved')))

    for (const row of approved) {
      await applyVersionTransition(tx, row.id, 'yanked', actor, now, {
        ipHash: input.ipHash,
        // 与 AD‑e 同一个动作名：AD‑f 按 `action=plugin.yank` 一查就能看到「谁在什么时候把
        // 什么下架了」，封禁级联与否由同一事务里的 `user.ban` 行界定。
        auditAction: AUDIT_ACTIONS.pluginYank,
      })
    }

    // ③ 插件轴：整插件不可见（活动版本已全 yanked，这一条兜住「档里还有 draft/submitted」）
    const yankedPlugins = await tx
      .update(plugins)
      .set({ status: 'yanked' })
      .where(and(eq(plugins.ownerUserId, input.userId), ne(plugins.status, 'yanked')))
      .returning({ id: plugins.id })

    // ④ 反范式冗余列：`latest_approved_version` 不得指向一个已 yank 的号
    //    （M‑h 的 `dist-tags.latest` 与 M‑d 的 `latestApprovedVersion` 都读它）
    for (const pluginId of new Set(approved.map((row) => row.pluginId))) {
      await recomputeLatestApprovedVersion(tx, pluginId)
    }

    // ⑤ 会话轴：refresh 全吊销（`admin` 是枚举里为管理动作留的那一格）+ 设备标记 + 网页会话真删
    const revokedRefreshCount = await revokeAllRefreshForUser(tx, input.userId, 'admin', now)
    await markAllDevicesRevoked(tx, input.userId, now)
    const revokedWebSessionCount = await revokeAllWebSessionsForUser(
      { db: tx, clock: deps.clock },
      input.userId,
    )

    // ⑥ 审计（与状态同生同灭：写失败 ⇒ 整个封禁回滚，绝不出现「封了但没人知道」）
    await writeAudit(tx, {
      action: AUDIT_ACTIONS.userBan,
      actorUserId: input.actorUserId,
      targetType: AUDIT_TARGET_TYPE.user,
      targetId: input.userId,
      ipHash: input.ipHash,
      metadata: {
        reason: input.reason,
        yankedVersionCount: approved.length,
        yankedPluginCount: yankedPlugins.length,
        revokedRefreshCount,
        revokedWebSessionCount,
        // 口径写进审计：解封后版本仍需重审（ADM‑4④），后人不必再猜
        versionAuditStatusRequiresReReview: true,
      },
    })

    return {
      changed: true,
      yankedVersionCount: approved.length,
      yankedPluginCount: yankedPlugins.length,
      revokedRefreshCount,
      revokedWebSessionCount,
    }
  })
}

/**
 * 解封（AD‑d 的反向，同一路径族的 `POST /admin/users/:userId/unban`）。
 *
 * 只恢复 `users.status='active'` 与 `plugins.status='active'`，**版本 `audit_status` 一律
 * 保持 `yanked`**（ADM‑4④）。因此解封之后：
 *  · 该用户的插件在 `/market/search` 仍然**看不到**（版本轴不动 ⇒ 可见性判据不满足）；
 *  · 要重新上架必须由管理员把版本从 `yanked` 推回 `submitted` 重审
 *    （`AUDIT_STATUS_TRANSITIONS.yanked.submitted = ['admin','system']`）。
 *
 * ## 已知边界（与 A‑q 同一条）
 *
 * `plugins.status` 只有 `active | yanked`、没有「因谁 yank」的列 ⇒ 这里会把该用户**全部**
 * `yanked` 插件恢复 `active`，包括封禁期间被 AD‑e 单独下架的那些。containment 靠的不是
 * 插件轴，而是**版本轴不回退**：那些插件的 approved 版本早已被 AD‑e 转成 `yanked`，
 * 恢复 `active` 之后仍然不可见。这条推理成立的前提是 AD‑e 与 AD‑d 都改版本轴 ——
 * 两个入口都在本单元，`test/domains/admin-ban-yank.spec.ts` 逐条钉住。
 */
export async function unbanUser(
  deps: AdminBanDeps,
  input: { userId: string; actorUserId: string; reason: string; ipHash: Buffer | null },
): Promise<UnbanUserOutcome> {
  const existing = await deps.db
    .select({ id: users.id, status: users.status })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1)
  const target = existing[0]
  if (target === undefined) {
    throw createApiError(
      404,
      ADMIN_BAN_ERROR_CODES.userNotFound,
      '用户不存在',
      { userId: input.userId },
    )
  }
  if (target.status !== 'banned') {
    throw createApiError(
      409,
      ADMIN_BAN_ERROR_CODES.notBanned,
      `当前不处于封禁状态（status=${target.status}）`,
      { userId: input.userId },
    )
  }

  const now = deps.clock.nowDate()

  return deps.db.transaction(async (tx) => {
    // 条件更新：并发两次解封只有一个真的生效（第二个 0 行 ⇒ 409，而不是谎报成功）
    const restored = await tx
      .update(users)
      .set({ status: 'active', updatedAt: now })
      .where(and(eq(users.id, input.userId), eq(users.status, 'banned')))
      .returning({ id: users.id })
    if (restored.length === 0) {
      throw createApiError(
        409,
        ADMIN_BAN_ERROR_CODES.notBanned,
        '封禁状态已被其它请求修改，请刷新后重试',
        { userId: input.userId },
      )
    }

    const restoredPlugins = await tx
      .update(plugins)
      .set({ status: 'active' })
      .where(and(eq(plugins.ownerUserId, input.userId), eq(plugins.status, 'yanked')))
      .returning({ id: plugins.id })

    await writeAudit(tx, {
      action: AUDIT_ACTIONS.userUnban,
      actorUserId: input.actorUserId,
      targetType: AUDIT_TARGET_TYPE.user,
      targetId: input.userId,
      ipHash: input.ipHash,
      metadata: {
        reason: input.reason,
        restoredPluginCount: restoredPlugins.length,
        // 版本审核态**不回退**：写进审计让「为什么解封后仍然搜不到」可查（ADM‑4④）
        versionAuditStatusUntouched: true,
      },
    })

    return { changed: true, restoredPluginCount: restoredPlugins.length }
  })
}