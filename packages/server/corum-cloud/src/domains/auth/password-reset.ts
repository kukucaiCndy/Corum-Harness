import { eq } from 'drizzle-orm'

import { passwordResets, users } from '../../db/schema.js'
import { createApiError } from '../../http/errors.js'
import { writeAudit } from './audit.js'
import { AUTH_AUDIT_ACTIONS, AUTH_ERROR_CODES } from './codes.js'
import { ipHashOf } from './email-verify.js'
import { hashPassword } from './password.js'
import { normalizeEmail } from './register.js'
import { revokeAllRefreshForUser } from './sessions.js'
import type { AuthDeps } from './services.js'
import { buildPasswordResetLink, passwordResetMessage } from './templates.js'
import { generateOpaqueToken, hashOpaqueToken } from './tokens.js'
import { revokeAllWebSessionsForUser } from './web-session.js'

/**
 * 找回密码（A‑i / A‑j，AUTH‑6）。
 *
 * 判据（step-02 AUTH‑6）：
 *  ① `forgot` 对存在/不存在邮箱都 `202` 且**响应体逐字一致**（路由层无条件 202 空体，
 *     本函数对不存在的邮箱**完全不做事**）；
 *  ② 重置成功 ⇒ 该用户**全部** refresh `revoked_reason='password_reset'`（含当前设备）；
 *  ③ token 单次消费 + 30min 过期；
 *  ④ 重置后旧密码失败、新密码成功。
 *
 * 为什么不吊销会话之外还要 `devices` 标记：refresh 全废之后，设备行本身没有独立价值
 * （列表页要显示「这台设备已登出」还是「已消失」是 UI 口径问题，Step 2 取后者：
 * `GET /auth/sessions` 只列未撤销设备）。改密后重新登录会建新设备行 —— 这是可接受的语义。
 */

/** 请求找回：**不区分邮箱是否存在**，也不回显任何东西。 */
export async function requestPasswordReset(
  deps: AuthDeps,
  rawEmail: string,
  ip?: string | undefined,
): Promise<void> {
  const email = normalizeEmail(rawEmail)
  const rows = await deps.db
    .select({
      id: users.id,
      email: users.email,
      status: users.status,
      passwordHash: users.passwordHash,
    })
    .from(users)
    .where(eq(users.email, email))
    .limit(1)
  const user = rows[0]
  if (user === undefined) return
  // 封禁/匿名化账号不发找回信（域内静默，对外仍 202）
  if (user.status !== 'active' && user.status !== 'deleted_pending') return
  // OAuth-only 账号没有密码可重置（P0 无 OAuth ⇒ 这类账号实际不存在）
  if (user.passwordHash === null) return

  const token = generateOpaqueToken()
  const nowMs = deps.clock.nowMs()
  await deps.db.insert(passwordResets).values({
    userId: user.id,
    tokenHash: hashOpaqueToken(token),
    expiresAt: new Date(nowMs + deps.limits.passwordResetTtlSeconds * 1000),
  })

  const link = buildPasswordResetLink(deps.webBaseUrl, token)
  const accepted = deps.mailQueue.enqueue(
    passwordResetMessage({
      to: user.email,
      link,
      ttlMinutes: Math.round(deps.limits.passwordResetTtlSeconds / 60),
    }),
  )
  if (!accepted) {
    // 有界队列拒收（队满 / 已关闭）：投递没了但请求照旧 202（防枚举），所以必须留痕，
    // 否则「用户说没收到找回信」会变成无法定位的沉默失败。只记收件域，不记邮箱。
    deps.logger.warn(
      { userId: user.id, mailDomain: user.email.split('@')[1] ?? null },
      '找回密码信入队被拒（发信队列已满或已关闭），本次未投递',
    )
  }
  deps.logger.info(
    { userId: user.id, mailDomain: user.email.split('@')[1] ?? null },
    '找回密码信已入队',
  )
}

export interface ResetPasswordInput {
  token: string
  newPassword: string
  ip?: string | undefined
}

/**
 * 消费找回 token 并设置新密码（A‑j）。
 *
 * 单次消费靠「事务 + 行锁 + `consumed_at` 条件」：并发两次提交只有一次能改到密码，
 * 另一次读到已消费 ⇒ `410`。
 */
export async function resetPassword(deps: AuthDeps, input: ResetPasswordInput): Promise<void> {
  const tokenHash = hashOpaqueToken(input.token)
  const nowDate = deps.clock.nowDate()
  const ipHash = ipHashOf(deps, input.ip)

  const outcome = await deps.db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: passwordResets.id,
        userId: passwordResets.userId,
        expiresAt: passwordResets.expiresAt,
        consumedAt: passwordResets.consumedAt,
      })
      .from(passwordResets)
      .where(eq(passwordResets.tokenHash, tokenHash))
      .limit(1)
      .for('update')
    const row = rows[0]
    if (row === undefined) return { kind: 'invalid' as const }
    if (row.consumedAt !== null) return { kind: 'used' as const }
    if (row.expiresAt.getTime() <= nowDate.getTime()) return { kind: 'expired' as const }

    const passwordHash = await hashPassword(input.newPassword)
    await tx
      .update(passwordResets)
      .set({ consumedAt: nowDate })
      .where(eq(passwordResets.id, row.id))
    await tx
      .update(users)
      .set({ passwordHash, updatedAt: nowDate })
      .where(eq(users.id, row.userId))
    // ② 全部 refresh 吊销（含当前设备）：改密后所有设备都必须重新登录
    const revoked = await revokeAllRefreshForUser(tx, row.userId, 'password_reset', nowDate)
    // ③ **同一事务内删掉该用户全部 `web_sessions`**（AUTH‑10④ 的第二腿）：
    //    找回密码与已登录改密在会话层面的后果必须一致 —— 否则「浏览器里的旧 cookie 还能
    //    用 12h」就是一条绕过「所有设备重新登录」的旁路。放在同一事务里是为了不出现
    //    「密码已换、网页会话还在」的中间态。
    const revokedWebSessions = await revokeAllWebSessionsForUser(
      { db: tx, clock: deps.clock, log: deps.logger },
      row.userId,
    )
    await writeAudit(tx, {
      action: AUTH_AUDIT_ACTIONS.passwordReset,
      actorUserId: row.userId,
      targetType: 'user',
      targetId: row.userId,
      ipHash,
      metadata: {
        revokedRefreshCount: revoked,
        revokedWebSessionCount: revokedWebSessions,
        flow: 'password_reset',
      },
    })
    return { kind: 'ok' as const, userId: row.userId }
  })

  switch (outcome.kind) {
    case 'ok':
      return
    case 'used':
      throw createApiError(410, AUTH_ERROR_CODES.resetUsed, '该重置链接已被使用')
    case 'expired':
      throw createApiError(410, AUTH_ERROR_CODES.resetExpired, '该重置链接已过期')
    case 'invalid':
      throw createApiError(400, AUTH_ERROR_CODES.resetInvalid, '重置链接无效')
    default: {
      const exhaustive: never = outcome
      throw new Error(`resetPassword: 未知结果 ${String(exhaustive)}`)
    }
  }
}