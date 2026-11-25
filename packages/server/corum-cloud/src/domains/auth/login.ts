import { eq } from 'drizzle-orm'

import type { Me } from '@corum/corum-cloud-contract'

import { users } from '../../db/schema.js'
import { createApiError } from '../../http/errors.js'
import { writeAudit } from './audit.js'
import { AUTH_AUDIT_ACTIONS, AUTH_ERROR_CODES } from './codes.js'
import { ipHashOf } from './email-verify.js'
import { hashPassword, verifyPassword } from './password.js'
import { normalizeEmail } from './register.js'
import { createDevice, issueSession, toMeRow } from './sessions.js'
import type { AuthDeps } from './services.js'

/**
 * `POST /auth/login`（A‑d，AUTH‑3）。
 *
 * 顺序是判据的一部分（**先验密码、再谈账号状态**）：
 *  1. 邮箱不存在 / 口令错 / OAuth‑only（`password_hash IS NULL`）⇒ 统一 `401 invalid_credentials`。
 *     三者共用一句文案，避免「这个邮箱存在但没设密码」变成枚举通道；
 *  2. 口令**对**之后才判状态：`banned` ⇒ `403 account_banned`（F‑11 的登录侧判据）、
 *     `deleted_pending` ⇒ `403 account_deleted_pending`、`anonymized` ⇒ 401；
 *     顺序反了的话，「封禁状态」就变成**不需要口令**就能探到的信息；
 *  3. 最后判邮箱验证：`403 email_unverified`（AUTH‑2②）。同样在口令之后 ——
 *     否则又是一条「无需口令的账号存在性」通道；
 *  4. 通过后建**一台新设备** + 一对 token。两台设备登录 ⇒ 两条 `devices` + 两条互相独立
 *     的 refresh 链（AUTH‑3④）。
 *
 * 时序口径：邮箱不存在时也做一次 argon2 校验（对着一个固定 dummy 哈希），让「不存在」
 * 与「密码错」的耗时同档。这不是主要防线（限流桶才是），但成本只有一次哈希缓存。
 */

export interface LoginInput {
  email: string
  password: string
  deviceName?: string | undefined
  platform?: string | undefined
  ip?: string | undefined
}

export interface LoginResult {
  accessToken: string
  refreshToken: string
  accessExpiresIn: number
  user: Me
  deviceId: string
}

let dummyHash: Promise<string> | null = null

/** 邮箱不存在时消耗掉与真实校验相近的时间（dummy 哈希按进程缓存）。 */
async function consumePasswordTime(password: string): Promise<void> {
  dummyHash ??= hashPassword('corum-login-dummy-password-for-timing-parity')
  await verifyPassword(await dummyHash, password)
}

export async function login(deps: AuthDeps, input: LoginInput): Promise<LoginResult> {
  const email = normalizeEmail(input.email)
  const rows = await deps.db.select().from(users).where(eq(users.email, email)).limit(1)
  const user = rows[0]
  const ipHash = ipHashOf(deps, input.ip)

  if (user === undefined) {
    await consumePasswordTime(input.password)
    await writeAudit(deps.db, {
      action: AUTH_AUDIT_ACTIONS.loginFailed,
      targetType: 'user',
      targetId: null,
      ipHash,
      metadata: { reason: 'unknown_email', emailDomain: email.split('@')[1] ?? null },
    })
    throw createApiError(401, AUTH_ERROR_CODES.invalidCredentials, '邮箱或密码不正确')
  }

  if (user.passwordHash === null) {
    // OAuth-only 账户（P0 无 OAuth ⇒ 无可用登录方式）；语义与「密码错」一致，不外泄形态
    await consumePasswordTime(input.password)
    await writeAudit(deps.db, {
      action: AUTH_AUDIT_ACTIONS.loginFailed,
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      ipHash,
      metadata: { reason: 'password_not_set' },
    })
    throw createApiError(401, AUTH_ERROR_CODES.invalidCredentials, '邮箱或密码不正确')
  }

  if (!(await verifyPassword(user.passwordHash, input.password))) {
    await writeAudit(deps.db, {
      action: AUTH_AUDIT_ACTIONS.loginFailed,
      actorUserId: user.id,
      targetType: 'user',
      targetId: user.id,
      ipHash,
      metadata: { reason: 'bad_password' },
    })
    throw createApiError(401, AUTH_ERROR_CODES.invalidCredentials, '邮箱或密码不正确')
  }

  if (user.status === 'banned') {
    throw createApiError(403, AUTH_ERROR_CODES.accountBanned, '该账号已被封禁')
  }
  if (user.status === 'deleted_pending') {
    throw createApiError(
      403,
      AUTH_ERROR_CODES.accountDeletedPending,
      '该账号正在注销冷静期内，可撤销注销后重新登录',
    )
  }
  if (user.status === 'anonymized') {
    throw createApiError(401, AUTH_ERROR_CODES.invalidCredentials, '邮箱或密码不正确')
  }
  if (user.emailVerifiedAt === null) {
    throw createApiError(
      403,
      AUTH_ERROR_CODES.emailUnverified,
      '邮箱尚未验证，请先点击验证邮件里的链接',
    )
  }

  const device = await createDevice(deps, {
    userId: user.id,
    name: input.deviceName ?? '未命名设备',
    platform: input.platform ?? 'unknown',
  })
  const session = await issueSession(deps, {
    userId: user.id,
    role: user.role,
    deviceId: device.id,
  })

  return {
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    accessExpiresIn: session.accessExpiresIn,
    user: toMeRow(user),
    deviceId: device.id,
  }
}