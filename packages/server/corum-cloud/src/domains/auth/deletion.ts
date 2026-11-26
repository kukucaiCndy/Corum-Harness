import { and, eq, ne } from 'drizzle-orm'

import {
  CLOUD_ERROR_LAST_LOGIN_METHOD,
  type DeleteAccountResponse,
} from '@corum/corum-cloud-contract'

import { plugins, users } from '../../db/schema.js'
import { createApiError } from '../../http/errors.js'
import { writeAudit } from './audit.js'
import { ipHashOf } from './email-verify.js'
import { verifyPassword } from './password.js'
import { markAllDevicesRevoked, revokeAllRefreshForUser } from './sessions.js'
import { revokeAllWebSessionsForUser } from './web-session.js'
import type { AuthDeps } from './services.js'

/**
 * 账户注销（A‑p / A‑q，AUTH‑9）：软删 + 冷静期 + 冷静期内可撤销。
 *
 * 事实源：`reference/api.md` §5.1 A‑p / A‑q + `reference/data-model.md` §6.3（到期匿名化）
 * + `steps/step-03-device-code-deletion.md` AUTH‑9①–③。
 *
 * ## 四条不变量（改动前先读）
 *
 * 1. **注销不是删行**：本模块只把 `users.status` 推到 `deleted_pending` 并排期；
 *    到期匿名化是 `src/jobs/auth-purge-due.ts` 的事，**永不在请求路径里删用户行**
 *    （`audit_logs.actor_user_id` 的 `ON DELETE SET NULL` + 只增不改三腿会让它当场失败，
 *    见 step-03 已登记的前置不变式）。
 * 2. **吊销是立刻的、全量的**：refresh 全部吊销（`revoked_reason='logout'`，见下）、
 *    `devices` 全部标记撤销、`web_sessions` **真删** —— 注销后任何一条老会话都不能再续命，
 *    否则「冷静期内可撤销」就会变成「冷静期内还能用」。
 * 3. **只有插件级可逆**：请求注销时 `plugins.status` 一律置 `yanked`（检索与 tarball 立刻
 *    不可见），**不动 `plugin_versions.audit_status`**（版本的审核结论是审核动作的产物，
 *    不是所有者状态的函数）；撤销注销只把 `plugins.status` 恢复 `active`。
 * 4. **状态幂等**：重复 `DELETE /account` 不新建排期、不重复写审计，返回**同一个**
 *    `deletionScheduledAt`；`cancel-deletion` 在没有待撤销申请时是**明确的 409**，
 *    而不是静默成功。
 *
 * ## `revoked_reason` 为什么是 `'logout'`
 *
 * `refresh_tokens.revoked_reason` 的取值是 data-model §6.1 **定稿**的五值枚举
 * （`logout | rotated | reuse_detected | admin | password_reset`），里面没有
 * `account_deletion`。销毁全部会话的语义与 `logout {allDevices:true}` 完全同构，
 * 因此复用 `'logout'`，**不为这一个场景改 schema + 加迁移**（那会让枚举与文档分叉）。
 * 该口径已登记在 `docs/user-management/server/EVIDENCE/step3-deletion.md`。
 */

/** 本域错误码（契约层只钉 `last_login_method`，其余为服务端具名口径）。 */
export const DELETION_ERROR_CODES = {
  /** A‑p：账户已过冷静期并被匿名化，无法再发起/撤销注销。 */
  accountAnonymized: 'account_anonymized',
  /** A‑p：有密码的账户必须带 `password` 做二次确认（契约里 optional 是给 OAuth-only 的）。 */
  passwordRequired: 'password_required',
  /** A‑p：密码不对（与 A‑r 同码，不泄露账号细节）。 */
  invalidPassword: 'invalid_password',
  /**
   * A‑p：账户**没有任何可用登录方式**（`password_hash IS NULL` 且 P0 无 OAuth 身份）。
   *
   * 复用契约常量 `last_login_method`：语义同一条（没有可用来确认身份的方式），
   * 与 `change-password.ts` 的 OAuth-only 口径一致，避免出现第二个「同义不同码」。
   */
  lastLoginMethod: CLOUD_ERROR_LAST_LOGIN_METHOD,
  /** A‑q：当前没有待撤销的注销申请（`status <> 'deleted_pending'`）。 */
  noPendingDeletion: 'no_pending_deletion',
} as const

/** 审计动作名（`audit_logs.action`）。 */
export const DELETION_AUDIT_ACTIONS = {
  requested: 'account.deletion_requested',
  cancelled: 'account.deletion_cancelled',
} as const

/** `reason` 进审计的长度上限（`reasonSchema` 已限长；这里再收一道，防把长文本灌进 metadata）。 */
const AUDIT_REASON_MAX_LENGTH = 200

export interface RequestDeletionInput {
  userId: string
  /** 契约里 optional：**有密码的账户必填**，OAuth-only 账户免填。 */
  password?: string | undefined
  reason?: string | undefined
  ip?: string | undefined
}

export interface RequestDeletionResult {
  /** 排期截止时刻（已有排期时是**原值**，不是重算值）。 */
  deletionScheduledAt: Date
  /** 本次是否真的新排期（`false` = 幂等命中，一行都没改）。 */
  scheduled: boolean
}

export interface CancelDeletionResult {
  /** 被恢复为 `active` 的插件行数（其它所有者/其它原因的 yank 不受影响）。 */
  restoredPluginCount: number
}

function graceMs(deps: AuthDeps): number {
  return deps.config.retention.deletionGraceDays * 24 * 60 * 60 * 1000
}

/**
 * `DELETE /account`（A‑p）。
 *
 * 顺序是判据的一部分：**先确认身份（密码），再看状态**。反过来「这个账户已经在注销中」
 * 就成了一条不需要密码就能探到的信息。
 */
export async function requestAccountDeletion(
  deps: AuthDeps,
  input: RequestDeletionInput,
): Promise<RequestDeletionResult> {
  const rows = await deps.db
    .select({
      id: users.id,
      passwordHash: users.passwordHash,
      status: users.status,
      deletionScheduledAt: users.deletionScheduledAt,
    })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1)
  const user = rows[0]
  if (user === undefined) {
    // Bearer 有效但用户行已不在（理论不可达：匿名化不删行）：按未认证处理
    throw createApiError(401, 'unauthorized', '未认证或凭证已失效')
  }

  // ① 身份确认。OAuth-only（`password_hash IS NULL`）在 P0 **没有任何** provider 挑战可用
  //（AUTH-5 随 E-2 移 P1-16）⇒ 明确拒绝，而不是「免确认就注销」。
  if (user.passwordHash === null) {
    throw createApiError(
      409,
      DELETION_ERROR_CODES.lastLoginMethod,
      '该账户没有密码（仅第三方登录），P0 未开放第三方登录，无法在此确认注销意图',
    )
  }
  if (input.password === undefined) {
    throw createApiError(400, DELETION_ERROR_CODES.passwordRequired, '注销需要提供当前密码做二次确认', {
      field: 'password',
    })
  }
  if (!(await verifyPassword(user.passwordHash, input.password))) {
    throw createApiError(401, DELETION_ERROR_CODES.invalidPassword, '密码不正确')
  }

  // ② 已经匿名化（冷静期已过 + purge 跑过）：明确告知，不要伪装成「再次受理」
  if (user.status === 'anonymized') {
    throw createApiError(
      409,
      DELETION_ERROR_CODES.accountAnonymized,
      '该账户已完成注销（数据已匿名化），无法再次发起',
    )
  }

  // ③ 状态幂等：冷静期内重复请求 ⇒ 原样返回既有排期，**不改任何一行**
  if (user.status === 'deleted_pending' && user.deletionScheduledAt !== null) {
    return { deletionScheduledAt: user.deletionScheduledAt, scheduled: false }
  }

  const nowDate = deps.clock.nowDate()
  const deletionScheduledAt = new Date(nowDate.getTime() + graceMs(deps))
  const ipHash = ipHashOf(deps, input.ip)
  let didSchedule = false

  await deps.db.transaction(async (tx) => {
    // 条件更新（`status <> 'deleted_pending'`）让并发两次 DELETE 只有一个真的排期：
    // 否则两个事务都会把 `deletion_scheduled_at` 往后推，用户看到的日期就取决于谁后到。
    const updated = await tx
      .update(users)
      .set({ status: 'deleted_pending', deletionScheduledAt, updatedAt: nowDate })
      .where(and(eq(users.id, user.id), ne(users.status, 'deleted_pending')))
      .returning({ id: users.id })
    if (updated.length === 0) {
      // 并发分支：另一条请求已排期 ⇒ 本次什么都不写（审计也不写），由调用方补读排期
      return
    }
    didSchedule = true

    const revokedRefresh = await revokeAllRefreshForUser(tx, user.id, 'logout', nowDate)
    await markAllDevicesRevoked(tx, user.id, nowDate)
    const revokedWebSessions = await revokeAllWebSessionsForUser({ db: tx, clock: deps.clock }, user.id)
    // 插件级停机（只 yank 插件，不动版本审核态 —— 见文件头不变量 3）
    const yankedPlugins = await tx
      .update(plugins)
      .set({ status: 'yanked' })
      .where(and(eq(plugins.ownerUserId, user.id), ne(plugins.status, 'yanked')))
      .returning({ id: plugins.id })

    await writeAudit(tx, {
      action: DELETION_AUDIT_ACTIONS.requested,
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      ipHash,
      metadata: {
        graceDays: deps.config.retention.deletionGraceDays,
        deletionScheduledAt: deletionScheduledAt.toISOString(),
        revokedRefreshCount: revokedRefresh,
        revokedWebSessionCount: revokedWebSessions,
        yankedPluginCount: yankedPlugins.length,
        // 用户自述的注销原因：**原样进审计**但截断（不放邮箱/口令等派生 PII）
        reason: input.reason === undefined ? null : input.reason.slice(0, AUDIT_REASON_MAX_LENGTH),
      },
    })
  })

  // 并发分支可能走的是「别人已排期」那条：回读库里真实排期，保证出参与库一致
  const after = await deps.db
    .select({ deletionScheduledAt: users.deletionScheduledAt })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1)
  const effective = after[0]?.deletionScheduledAt ?? deletionScheduledAt
  return { deletionScheduledAt: effective, scheduled: didSchedule }
}

/**
 * `POST /account/cancel-deletion`（A‑q）。
 *
 * 恢复 `active` + 清排期 + 插件级恢复 `active`。**不**恢复 refresh/web_sessions
 * （它们已被真删/吊销 —— 撤销注销不等于收回一次会话销毁，用户需要重新登录），
 * **不**回退版本审核态（`yanked` 版本需要重审才能重新上架，AUTH-9②）。
 *
 * 插件恢复的口径与已知局限：`plugins.status` 只有 `active | yanked` 两个值、没有
 * 「因谁 yank」的列 ⇒ 本次会把该用户**全部**插件置回 `active`。若某插件此前被 admin
 * 单独 yank（AD‑e），撤销注销也会把它一起放开 —— 登记在
 * `docs/user-management/server/EVIDENCE/step3-deletion.md`（P1 加 `yank_reason` 列后收口）。
 */
export async function cancelAccountDeletion(
  deps: AuthDeps,
  input: { userId: string; ip?: string | undefined },
): Promise<CancelDeletionResult> {
  const rows = await deps.db
    .select({ id: users.id, status: users.status, deletionScheduledAt: users.deletionScheduledAt })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1)
  const user = rows[0]
  if (user === undefined) throw createApiError(401, 'unauthorized', '未认证或凭证已失效')

  if (user.status !== 'deleted_pending') {
    throw createApiError(
      409,
      DELETION_ERROR_CODES.noPendingDeletion,
      `当前没有待撤销的注销申请（status=${user.status}）`,
    )
  }

  const nowDate = deps.clock.nowDate()
  const ipHash = ipHashOf(deps, input.ip)
  let restoredPluginCount = 0

  await deps.db.transaction(async (tx) => {
    const updated = await tx
      .update(users)
      .set({ status: 'active', deletionScheduledAt: null, updatedAt: nowDate })
      .where(and(eq(users.id, user.id), eq(users.status, 'deleted_pending')))
      .returning({ id: users.id })
    if (updated.length === 0) return

    const restored = await tx
      .update(plugins)
      .set({ status: 'active' })
      .where(and(eq(plugins.ownerUserId, user.id), eq(plugins.status, 'yanked')))
      .returning({ id: plugins.id })
    restoredPluginCount = restored.length

    await writeAudit(tx, {
      action: DELETION_AUDIT_ACTIONS.cancelled,
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      ipHash,
      metadata: {
        restoredPluginCount,
        // 版本审核态**不回退**：写进审计让「为什么版本还是 yanked」可查
        versionAuditStatusUntouched: true,
      },
    })
  })

  return { restoredPluginCount }
}

/** A‑p 的出参投影（路由层直接用，避免两处各拼一次 ISO 字符串）。 */
export function toDeleteAccountResponse(result: RequestDeletionResult): DeleteAccountResponse {
  return {
    status: 'deleted_pending',
    deletionScheduledAt: result.deletionScheduledAt.toISOString(),
  }
}