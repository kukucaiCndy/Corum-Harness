import { eq } from 'drizzle-orm'

import { users } from '../../db/schema.js'
import { createApiError } from '../../http/errors.js'
import { AUTH_ERROR_CODES } from './codes.js'
import { issueEmailVerification } from './email-verify.js'
import { hashPassword } from './password.js'
import type { AuthDeps } from './services.js'

/**
 * `POST /auth/register`（A‑a，AUTH‑1）。
 *
 * 判据（step-02 AUTH‑1）：
 *  - 写入 `users`，`password_hash` 是 argon2id（参数来自 `db/seed.ts`，**不复制**）；
 *  - 重复邮箱 ⇒ `409 email_taken`，文案**不带**任何可枚举差异（不说「已注册」以外的细节、
 *    不回显 displayName、不暗示该邮箱是否存在第三方登录）；
 *  - 弱密码/超长密码由契约 `cloudPasswordSchema`（8–200）在路由层拦成 400；
 *  - 不自动签发 token（必须先验邮箱，A‑a 出参只有 `{userId}`）。
 *
 * 唯一性靠 **DB 唯一索引**（`users_email_unique`，`citext` ⇒ 大小写不敏感），不是「先查
 * 再插」：后者在并发注册同一邮箱时两条都能查到「不存在」，只有约束能真正兜住。预查询
 * 只是把常见路径的错误提前，`23505` 分支才是判据。
 */

export interface RegisterInput {
  email: string
  password: string
  displayName?: string | undefined
  /** 请求来源 IP（写审计用；只经 `hashIp()` 落库）。 */
  ip?: string | undefined
}

export interface RegisterResult {
  userId: string
}

/** 邮箱归一：`trim` + 小写（`citext` 已大小写不敏感，但入参与日志要统一形态）。 */
export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase()
}

/** 从邮箱前缀取默认显示名（`Cloud User <a@b>` 之类不做，直接前缀，超长截断）。 */
export function defaultDisplayName(email: string): string {
  const prefix = email.split('@')[0] ?? email
  return prefix.slice(0, 100)
}

/** 唯一冲突（SQLSTATE 23505，可能被 drizzle 包在 `cause` 链里）。 */
export function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 8 && current !== null && current !== undefined; depth += 1) {
    const code = (current as { code?: unknown }).code
    if (code === '23505') return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

/** `email_taken`（409）。抽成函数是为了让「不发散文案」只有一处。 */
export function emailTakenError(): Error {
  return createApiError(
    409,
    AUTH_ERROR_CODES.emailTaken,
    '该邮箱不可用（如果这是你的邮箱，请尝试登录或找回密码）',
  )
}

export async function registerUser(
  deps: AuthDeps,
  input: RegisterInput,
): Promise<RegisterResult> {
  const email = normalizeEmail(input.email)

  const existing = await deps.db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email))
    .limit(1)
  if (existing.length > 0) throw emailTakenError()

  const passwordHash = await hashPassword(input.password)
  const now = deps.clock.nowDate()

  let userId: string
  try {
    const rows = await deps.db
      .insert(users)
      .values({
        email,
        passwordHash,
        displayName: input.displayName ?? defaultDisplayName(email),
        // 注册即 active；email_verified_at 保持 NULL（AUTH‑2①：未验邮箱是显式状态）
        status: 'active',
        updatedAt: now,
      })
      .returning({ id: users.id })
    const row = rows[0]
    if (row === undefined) throw new Error('registerUser: users 未返回行')
    userId = row.id
  } catch (error) {
    if (isUniqueViolation(error)) throw emailTakenError()
    throw error
  }

  // 验证信：落一行 email_verifications（只存哈希）+ 入队（**不等 SMTP**）
  await issueEmailVerification(deps, {
    userId,
    email,
    ...(input.ip === undefined ? {} : { ip: input.ip }),
  })

  return { userId }
}