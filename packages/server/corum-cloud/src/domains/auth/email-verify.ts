import { and, eq, isNull } from 'drizzle-orm'

import { emailVerifications, users } from '../../db/schema.js'
import { createApiError } from '../../http/errors.js'
import { AUTH_ERROR_CODES } from './codes.js'
import type { AuthDeps } from './services.js'
import { buildEmailVerificationLink, emailVerificationMessage } from './templates.js'
import { generateOpaqueToken, hashIp, hashOpaqueToken } from './tokens.js'

/**
 * 邮箱验证（A‑b / A‑c，AUTH‑2）。
 *
 * 判据（step-02 AUTH‑2）：
 *  ① 注册后 `email_verifications` 一行、`users.email_verified_at IS NULL`；
 *  ② 未验邮箱登录 ⇒ `403 email_unverified`（在 `login.ts`）；
 *  ③ **单次消费**：二次点链接 ⇒ `410`（`verification_used`）；
 *  ④ 24h 过期 ⇒ 失效（`verification_expired`）；
 *  ⑤ 防枚举用「形状一致 + 后台队列」：`resend` 对存在/不存在邮箱都 `202` 且**响应体逐字相同**，
 *     且**请求路径只入队**（不等待 SMTP）—— 这里 `enqueue()` 同步返回，`await` 它是不可能的；
 *  ⑥ dev/test 的闭环 = Mailhog（SMTP `:1025`，`:8025` REST 取信），由 e2e 脚本覆盖；
 *  ⑦ 正文是代码内文本模板（`templates.ts`），链接指向 config 的 web base URL。
 *
 * 落库口径：`token_hash bytea`（SHA‑256 原始 32 字节）+ `expires_at` + `consumed_at`。
 * 明文 token 只在内存与邮件正文里活一次。
 */

export interface IssueEmailVerificationInput {
  userId: string
  email: string
  ip?: string | undefined
}

/**
 * 造一行验证 token 并**入队**一封验证邮件。
 *
 * 不吊销旧的未消费 token：用户可以连点几次「重发」，每一封里的链接都应短期可用
 * （旧链接在 24h 内依然有效是**有意的** —— 用户可能先收到第二封、再从第一封点进去）。
 * 单次消费的语义是「一行只能被消费一次」，不是「一个用户只能有一个活 token」。
 */
export async function issueEmailVerification(
  deps: AuthDeps,
  input: IssueEmailVerificationInput,
): Promise<void> {
  const token = generateOpaqueToken()
  const nowMs = deps.clock.nowMs()
  const nowDate = new Date(nowMs)
  await deps.db.insert(emailVerifications).values({
    userId: input.userId,
    tokenHash: hashOpaqueToken(token),
    expiresAt: new Date(nowMs + deps.limits.emailVerificationTtlSeconds * 1000),
  })

  const link = buildEmailVerificationLink(deps.webBaseUrl, token)
  const message = emailVerificationMessage({
    to: input.email,
    link,
    ttlHours: Math.round(deps.limits.emailVerificationTtlSeconds / 3600),
  })
  // **只入队**：`enqueue()` 是同步的（有界队列），投递发生在响应之后
  const accepted = deps.mailQueue.enqueue(message)
  if (!accepted) {
    // 队满 / 已关闭 ⇒ 这封信不会发出，但接口仍回 202（防枚举的形状一致）。
    // 必须留痕（warn），否则「用户说没收到验证信」是一条查不出来的沉默失败。
    // 只记收件域：完整邮箱是 PII（data-model §6.5 同口径）。
    deps.logger.warn(
      {
        userId: input.userId,
        mailDomain: input.email.split('@')[1] ?? null,
        pending: deps.mailQueue.pending,
      },
      '邮箱验证信入队被拒（发信队列已满或已关闭），本次未投递',
    )
  }

  deps.logger.info(
    {
      userId: input.userId,
      // 只记「入队了」与目标域，不记 token、不记完整邮箱
      mailDomain: input.email.split('@')[1] ?? null,
      issuedAt: nowDate.toISOString(),
    },
    '邮箱验证信已入队',
  )
}

export type VerifyEmailOutcome = { kind: 'verified'; userId: string }

/**
 * 消费验证 token（A‑b）。
 *
 * 事务 + 行锁：同一条链接被并发点两次时，只有一次能把 `consumed_at` 写上，另一次读到
 * 已消费 ⇒ `410`（单次消费的判据不能建立在「先查后写」的竞态上）。
 */
export async function verifyEmailToken(
  deps: AuthDeps,
  token: string,
): Promise<VerifyEmailOutcome> {
  const tokenHash = hashOpaqueToken(token)
  const nowDate = deps.clock.nowDate()

  const outcome = await deps.db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: emailVerifications.id,
        userId: emailVerifications.userId,
        expiresAt: emailVerifications.expiresAt,
        consumedAt: emailVerifications.consumedAt,
      })
      .from(emailVerifications)
      .where(eq(emailVerifications.tokenHash, tokenHash))
      .limit(1)
      .for('update')
    const row = rows[0]
    if (row === undefined) return { kind: 'invalid' as const }
    if (row.consumedAt !== null) return { kind: 'used' as const }
    if (row.expiresAt.getTime() <= nowDate.getTime()) return { kind: 'expired' as const }

    await tx
      .update(emailVerifications)
      .set({ consumedAt: nowDate })
      .where(eq(emailVerifications.id, row.id))
    await tx
      .update(users)
      .set({ emailVerifiedAt: nowDate, updatedAt: nowDate })
      .where(eq(users.id, row.userId))
    return { kind: 'verified' as const, userId: row.userId }
  })

  switch (outcome.kind) {
    case 'verified':
      return { kind: 'verified', userId: outcome.userId }
    case 'used':
      throw createApiError(410, AUTH_ERROR_CODES.verificationUsed, '该验证链接已被使用')
    case 'expired':
      throw createApiError(410, AUTH_ERROR_CODES.verificationExpired, '该验证链接已过期')
    case 'invalid':
      throw createApiError(400, AUTH_ERROR_CODES.verificationInvalid, '验证链接无效')
    default: {
      const exhaustive: never = outcome
      throw new Error(`verifyEmailToken: 未知结果 ${String(exhaustive)}`)
    }
  }
}

/**
 * 重发验证信（A‑c）。
 *
 * **返回 `void` 且不区分邮箱是否存在**：路由层无条件回 `202` + 空体，于是两条分支的
 * 响应**逐字相同**（`resend` 的防枚举判据就是拿两份 body 做 diff）。
 * 已存在的账号若**已验证**，同样什么都不做（不重发，但也不报错）。
 */
export async function resendEmailVerification(
  deps: AuthDeps,
  email: string,
  ip?: string | undefined,
): Promise<void> {
  const rows = await deps.db
    .select({
      id: users.id,
      email: users.email,
      emailVerifiedAt: users.emailVerifiedAt,
      status: users.status,
    })
    .from(users)
    .where(eq(users.email, email))
    .limit(1)
  const user = rows[0]
  if (user === undefined) return
  if (user.emailVerifiedAt !== null) return
  if (user.status !== 'active' && user.status !== 'deleted_pending') return
  await issueEmailVerification(deps, {
    userId: user.id,
    email: user.email,
    ...(ip === undefined ? {} : { ip }),
  })
}

/**
 * 清掉某用户所有未消费的验证 token（改密/注销类路径用；当前仅由用例与清理 job 调用）。
 *
 * 单独存在的理由：验证 token 的**消费**只有 `verifyEmailToken()` 一个出口，清理是另一件事
 * （不是消费），两者混成一个函数会让审计日志分不清「用户点了链接」与「系统作废了它」。
 */
export async function invalidateEmailVerifications(
  deps: AuthDeps,
  userId: string,
): Promise<number> {
  const nowDate = deps.clock.nowDate()
  const rows = await deps.db
    .update(emailVerifications)
    .set({ consumedAt: nowDate })
    .where(and(eq(emailVerifications.userId, userId), isNull(emailVerifications.consumedAt)))
    .returning({ id: emailVerifications.id })
  return rows.length
}

/** 审计用：把 IP 换成哈希（F‑12c）。域内不传 IP 时为 `null`。 */
export function ipHashOf(deps: AuthDeps, ip: string | undefined): Buffer | null {
  if (ip === undefined || ip === '') return null
  return hashIp(deps.ipHashSalt, ip)
}