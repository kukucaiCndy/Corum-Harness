import { eq } from 'drizzle-orm'

import type { CorumCloudDb } from '../../db/client.js'
import { pluginVersions, plugins } from '../../db/schema.js'
import { createApiError } from '../../http/errors.js'
import { AUDIT_ACTIONS, AUDIT_TARGET_TYPE, writeAudit } from '../audit/index.js'
import type { Clock } from '../auth/clock.js'
import { getPluginByName } from '../market/plugins.js'
import { applyVersionTransition, type AuditActor } from '../market/state-machine.js'
import { recomputeLatestApprovedVersion } from '../market/version-status.js'

/**
 * **下架 / 恢复单个插件**（ADM‑4③，`steps/step-05-review-admin.md` ADM‑4 行，api.md **AD‑e**）。
 *
 * 事实源：`reference/api.md` §5.5 AD‑e（`POST /admin/plugins/:name/yank`，`{reason}` ⇒ `204`，
 * 「检索即时剔除」）+ `reference/data-model.md` §6.1 的两级状态 + ADM‑4③「**不影响同 owner
 * 其他插件**」+ ADM‑4④「恢复后插件不自动回 approved」。
 *
 * ## 与 AD‑d（封禁）是同一套动作，只是**作用域**不同
 *
 * | | AD‑d 封禁用户 | AD‑e 下架插件 |
 * |---|---|---|
 * | 版本轴 | 该用户**全部**插件的 `approved` → `yanked` | **仅本插件**的 `approved` → `yanked` |
 * | 插件轴 | 该用户**全部**插件 `status='yanked'` | **仅本插件** `status='yanked'` |
 * | 用户轴 | `users.status='banned'` + 全会话吊销 | **不碰用户**（作者仍可登录、仍可发别的插件） |
 *
 * 两条路径共用「版本轴走状态机 + 插件轴置 yanked + 重算 `latest_approved_version` + 一条审计」
 * 这套动作，但**不共用一个函数**：作用域的差异（owner 全部 vs 单个插件）如果做成参数，
 * 一次传错就是把一个人的整个账号下架或把别人的插件漏掉 —— 那种错误的代价远高于二十行重复。
 *
 * ## 为什么「检索即时剔除」不需要任何缓存失效
 *
 * 可见性判据只有一个（`domains/market/visibility.ts`：`plugins.status='active'` **且**
 * `pv.audit_status='approved'`），M‑e / M‑g / M‑h / M‑i 四处共用。本函数把两半都改掉
 * ⇒ 下一次查询三处**都**自动看不到（判据不变、数据变了）。反过来说：本函数若只改插件轴，
 * tarball 仍可下（M‑i 判的是版本行里那一对值）—— 那正是 F‑6 要拦的缺陷。
 *
 * ## 恢复（`POST /admin/plugins/:name/restore`）
 *
 * 只把 `plugins.status` 置回 `active`，**版本 `audit_status` 一律保持 `yanked`**（ADM‑4④：
 * 恢复 ≠ 重新上架）。要重新可见必须重审（`yanked → submitted`，只授予 `admin`/`system`）。
 * 因此「恢复」之后 `/market/search` 仍然查不到这个插件 —— 这是**正确**行为，不是缺陷。
 *
 * @module src/domains/admin/yank
 */

/** 本域错误码。 */
export const ADMIN_YANK_ERROR_CODES = {
  /** AD‑e：`name` 不存在（404）。 */
  pluginNotFound: 'plugin_not_found',
  /** 恢复：当前插件本来就 `active`（409，不静默成功）。 */
  notYanked: 'not_yanked',
} as const

/** 装配依赖（与其它域同一批实例）。 */
export interface AdminYankDeps {
  readonly db: CorumCloudDb
  readonly clock: Clock
}

/** 下架入参。 */
export interface YankPluginInput {
  /** AD‑e 的路径参数（npm 包名，`plugins.name` 全局唯一）。 */
  readonly name: string
  /** 操作者（admin 的 `users.id`）。 */
  readonly actorUserId: string
  /** 下架理由（进审计 `metadata.reason`）。 */
  readonly reason: string
  /** 已哈希的来源 IP（未配盐为 `null`）。 */
  readonly ipHash: Buffer | null
}

/** 下架结果。 */
export interface YankPluginOutcome {
  /** `false` = 幂等命中（本来就没有可见版本且插件已 yanked，零写入）。 */
  readonly changed: boolean
  readonly pluginId: string
  readonly yankedVersionCount: number
}

/** 恢复结果。 */
export interface RestorePluginOutcome {
  readonly pluginId: string
}

function adminActor(actorUserId: string): AuditActor {
  return { kind: 'admin', userId: actorUserId }
}

/**
 * `POST /admin/plugins/:name/yank`（AD‑e）。
 *
 * 事务内顺序：① 逐 `approved` 版本走状态机（`approved→yanked`，matrix 已授予 admin）
 * ⇒ ② 插件轴置 `yanked` ⇒ ③ 重算 `latest_approved_version`（必然 `NULL`）⇒ ④ 审计。
 */
export async function yankPlugin(
  deps: AdminYankDeps,
  input: YankPluginInput,
): Promise<YankPluginOutcome> {
  const plugin = await getPluginByName(deps.db, input.name)
  if (plugin === null) {
    throw createApiError(
      404,
      ADMIN_YANK_ERROR_CODES.pluginNotFound,
      '插件不存在',
      { name: input.name },
    )
  }

  // 「哪些版本现在是可见态」= 本函数要迁的那一批（其余状态一律不动：draft/submitted/rejected
  // 本来就不在可见集合里，替它们写一条 yank 反而会伪造一条不存在的审核结论）
  const approved = (
    await deps.db
      .select({ id: pluginVersions.id, auditStatus: pluginVersions.auditStatus })
      .from(pluginVersions)
      .where(eq(pluginVersions.pluginId, plugin.id))
  ).filter((row) => row.auditStatus === 'approved')

  // 幂等：插件已下架且没有可见版本 ⇒ 不重复写审计（幂等不写审计，与 MK‑13 同口径）
  if (plugin.status === 'yanked' && approved.length === 0) {
    return { changed: false, pluginId: plugin.id, yankedVersionCount: 0 }
  }

  const now = deps.clock.nowDate()
  const actor = adminActor(input.actorUserId)

  return deps.db.transaction(async (tx) => {
    let yankedVersionCount = 0
    for (const row of approved) {
      await applyVersionTransition(tx, row.id, 'yanked', actor, now, {
        ipHash: input.ipHash,
        auditAction: AUDIT_ACTIONS.pluginYank,
      })
      yankedVersionCount += 1
    }

    await tx.update(plugins).set({ status: 'yanked' }).where(eq(plugins.id, plugin.id))
    // `latest_approved_version` 必须与版本轴一致（否则 packument 的 `dist-tags.latest`
    // 会指向一个已 yank 的号 —— 下游 `pnpm add` 拿它去请求 tarball 必然 404）
    await recomputeLatestApprovedVersion(tx, plugin.id)

    await writeAudit(tx, {
      action: AUDIT_ACTIONS.pluginYank,
      actorUserId: input.actorUserId,
      targetType: AUDIT_TARGET_TYPE.plugin,
      targetId: plugin.id,
      ipHash: input.ipHash,
      metadata: {
        name: plugin.name,
        reason: input.reason,
        yankedVersionCount,
        // 入口标记：封禁级联（AD‑d）也写 `plugin.yank`，靠这张字段与 `user.ban` 行区分
        via: 'admin_yank',
        versionAuditStatusRequiresReReview: true,
      },
    })

    return { changed: true, pluginId: plugin.id, yankedVersionCount }
  })
}

/**
 * 恢复插件可见性（AD‑e 的反向）。
 *
 * **不动版本审核态**：这是 ADM‑4④ 的落点 —— 恢复之后插件仍是「无可见版本」，
 * 必须重审（`yanked → submitted`）才会重新出现在 `/market/search`、`/registry`、
 * tarball 三处。审计里显式记 `versionAuditStatusUntouched: true`，省得后人把它当 bug。
 */
export async function restorePlugin(
  deps: AdminYankDeps,
  input: { name: string; actorUserId: string; reason: string; ipHash: Buffer | null },
): Promise<RestorePluginOutcome> {
  const plugin = await getPluginByName(deps.db, input.name)
  if (plugin === null) {
    throw createApiError(
      404,
      ADMIN_YANK_ERROR_CODES.pluginNotFound,
      '插件不存在',
      { name: input.name },
    )
  }
  if (plugin.status !== 'yanked') {
    throw createApiError(
      409,
      ADMIN_YANK_ERROR_CODES.notYanked,
      `插件当前不处于下架状态（status=${plugin.status}）`,
      { name: input.name, pluginId: plugin.id },
    )
  }

  const now = deps.clock.nowDate()

  return deps.db.transaction(async (tx) => {
    const restored = await tx
      .update(plugins)
      .set({ status: 'active' })
      .where(eq(plugins.id, plugin.id))
      .returning({ id: plugins.id })
    if (restored.length === 0) {
      throw createApiError(
        409,
        ADMIN_YANK_ERROR_CODES.notYanked,
        '插件状态已被其它请求修改，请刷新后重试',
        { name: input.name, pluginId: plugin.id },
      )
    }

    await writeAudit(tx, {
      action: AUDIT_ACTIONS.pluginRestore,
      actorUserId: input.actorUserId,
      targetType: AUDIT_TARGET_TYPE.plugin,
      targetId: plugin.id,
      ipHash: input.ipHash,
      metadata: {
        name: plugin.name,
        reason: input.reason,
        // 版本审核态不回退：恢复可见性 ≠ 重新上架（ADM‑4④）
        versionAuditStatusUntouched: true,
        restoredAt: now.toISOString(),
      },
    })

    return { pluginId: plugin.id }
  })
}