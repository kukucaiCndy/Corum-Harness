import { eq } from 'drizzle-orm'

import { users } from '../../db/schema.js'
import { createApiError } from '../../http/errors.js'
import { writeAudit } from './audit.js'
import { AUTH_AUDIT_ACTIONS, AUTH_ERROR_CODES } from './codes.js'
import { ipHashOf } from './email-verify.js'
import { hashPassword, verifyPassword } from './password.js'
import { revokeAllRefreshForUser } from './sessions.js'
import { revokeAllWebSessionsForUser } from './web-session.js'
import type { AuthDeps } from './services.js'

/**
 * `POST /me/password`（A‑r，AUTH‑11）—— 已登录改密。
 *
 * 判据（step-02 AUTH‑11，SEC‑6② 的落点就是本端点）：
 *  ① 验旧密码：错 ⇒ `401 invalid_password`（**不泄露账号细节**：不说「你没有密码」
 *     以外的任何东西，也不回显邮箱/用户名）；
 *  ② 成功后吊销该用户**全部** refresh（含当前设备）并返回 `204` —— 调用方下一次刷新
 *     必须重新登录；**旧 access 仍然 15min 有效**（无状态 JWT 的既定行为，不是 bug：
 *     Step 8 的 deviceId 黑名单是它的收口项）；
 *  ③ `audit_logs(password.changed)` 有行；
 *  ④ **OAuth-only 账户（`password_hash IS NULL`）**：P0 **不实现** `?reauth=1` 的 provider
 *     挑战（AUTH‑5 随 E‑2 移 P1‑16，P0 没有任何 provider 端点）。因此这里**明确拒绝**并
 *     返回契约里已有的 `409 last_login_method`，而不是伪造一个走不通的挑战流程。
 *     判据留痕：`--` 见 `docs/user-management/server/EVIDENCE/step2-auth-core.md`
 *     的「AUTH‑11④ 的 P0 口径」一节。
 */

export interface ChangePasswordInput {
  userId: string
  oldPassword: string
  newPassword: string
  ip?: string | undefined
}

export const OAUTH_ONLY_CHANGE_PASSWORD_MESSAGE =
  '该账户没有密码（仅第三方登录），P0 未开放第三方登录与改密挑战，暂不能在此设置密码'

export async function changePassword(
  deps: AuthDeps,
  input: ChangePasswordInput,
): Promise<void> {
  const rows = await deps.db
    .select({
      id: users.id,
      passwordHash: users.passwordHash,
      status: users.status,
    })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1)
  const user = rows[0]
  if (user === undefined) throw createApiError(401, 'unauthorized', '未认证或凭证已失效')

  if (user.passwordHash === null) {
    throw createApiError(409, AUTH_ERROR_CODES.lastLoginMethod, OAUTH_ONLY_CHANGE_PASSWORD_MESSAGE)
  }

  if (!(await verifyPassword(user.passwordHash, input.oldPassword))) {
    throw createApiError(401, AUTH_ERROR_CODES.invalidPassword, '旧密码不正确')
  }

  const nowDate = deps.clock.nowDate()
  const ipHash = ipHashOf(deps, input.ip)
  const passwordHash = await hashPassword(input.newPassword)

  await deps.db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ passwordHash, updatedAt: nowDate })
      .where(eq(users.id, user.id))
    const revoked = await revokeAllRefreshForUser(tx, user.id, 'password_reset', nowDate)
    // AUTH-10④ 的第二腿：改密时**连带删掉该用户全部 `web_sessions` 行**
    // ⇒ 浏览器里的旧 `corum_session` cookie 立刻失效（不是等 12h TTL 到期）。
    // 与 refresh 同一个事务：不允许出现「密码已换、网页会话还在」的中间态。
    const revokedWebSessions = await revokeAllWebSessionsForUser(
      { db: tx, clock: deps.clock },
      user.id,
    )
    await writeAudit(tx, {
      action: AUTH_AUDIT_ACTIONS.passwordChanged,
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      ipHash,
      metadata: { revokedRefreshCount: revoked, revokedWebSessionCount: revokedWebSessions, flow: 'authenticated_change' },
    })
  })
}