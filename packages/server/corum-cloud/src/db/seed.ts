import { randomBytes } from 'node:crypto'

import argon2 from 'argon2'
import { sql } from 'drizzle-orm'

import type { CorumCloudDb } from './client.js'
import { users } from './schema.js'

/**
 * 三角色开发种子（E-8b）。`--roles=admin` ⇒ 只造 admin（**生产种子只造 admin**）。
 *
 * 判据（step-01 BE-2⑤）：
 *   · 默认在 dev 造出**恰好 3 个用户**：admin / publisher / consumer；
 *   · 三者 `email_verified_at` **预置非空**（dev 阶段不读 Mailhog 也能直接登录联调）；
 *   · 密码只经 `--password` / `SEED_PASSWORD` / `SEED_ADMIN_PASSWORD` 注入；
 *     未注入 ⇒ 现场生成强随机密码并**只回显一次**（不写盘、不入库、不进日志、不入证据）；
 *   · 重跑**幂等**：按 `email` upsert，不新增行。
 *
 * 哈希参数与 AUTH-1 定稿一致（argon2id, m=64MiB, t=3, p=1）——**集中在这里一处**，
 * Step 2 的 `src/domains/auth/password.ts` 必须复用本文件的 `hashPassword()`，
 * 不要抄第二份参数。
 */

export const ARGON2ID_PARAMS = {
  type: argon2.argon2id,
  memoryCost: 65536, // 64 MiB
  timeCost: 3,
  parallelism: 1,
} as const

/** `users.role` 枚举只有 user/admin；「三角色」是**功能人格**，不是新的枚举值。 */
export type SeedRole = 'admin' | 'publisher' | 'consumer'

export const SEED_ROLES: readonly SeedRole[] = ['admin', 'publisher', 'consumer']

/** E-7 落值：admin 默认邮箱（`--email` 可覆盖）。 */
export const DEFAULT_ADMIN_EMAIL = '4561091@qq.com'
export const DEFAULT_PUBLISHER_EMAIL = 'publisher@test.corum-harness.com'
export const DEFAULT_CONSUMER_EMAIL = 'consumer@test.corum-harness.com'
export const DEFAULT_PUBLISHER_NAME = 'test-publisher'

export interface SeedRoleSpec {
  role: SeedRole
  email: string
  userRole: 'user' | 'admin'
  publisherName: string | null
  displayName: string
}

/** 三角色的默认字段口径（step-01 BE-2⑤ / E-8b）。 */
export function defaultSeedSpecs(adminEmail: string = DEFAULT_ADMIN_EMAIL): SeedRoleSpec[] {
  return [
    {
      role: 'admin',
      email: adminEmail,
      userRole: 'admin',
      publisherName: null,
      displayName: 'corum admin',
    },
    {
      role: 'publisher',
      email: DEFAULT_PUBLISHER_EMAIL,
      userRole: 'user',
      publisherName: DEFAULT_PUBLISHER_NAME,
      displayName: 'test publisher',
    },
    {
      role: 'consumer',
      email: DEFAULT_CONSUMER_EMAIL,
      userRole: 'user',
      publisherName: null,
      displayName: 'test consumer',
    },
  ]
}

/** 现场生成强密码（32 字符 base64url ≈ 192 bit 熵）。 */
export function generateStrongPassword(): string {
  return randomBytes(24).toString('base64url')
}

/** argon2id 哈希（参数即 `ARGON2ID_PARAMS`，AUTH-1 定稿）。 */
export async function hashPassword(plain: string): Promise<string> {
  return argon2.hash(plain, ARGON2ID_PARAMS)
}

/** 校验哈希（seed 自检与 AUTH-3 登录复用）。 */
export async function verifyPassword(hash: string, plain: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, plain)
  } catch {
    return false
  }
}

/**
 * 本次写入的密码来源。
 *
 * `'kept:existing'` = **重跑且未注入密码** ⇒ 保留库里已有的 `password_hash`（不轮换）：
 * 未注入 ≠ 想改口令，静默轮换会把开发者的登录口令换掉（而新口令可能根本没人记下来）。
 */
export type PasswordSource =
  | 'cli'
  | 'env:SEED_PASSWORD'
  | 'env:SEED_ADMIN_PASSWORD'
  | 'random'
  | 'kept:existing'

export interface SeededUser {
  role: SeedRole
  email: string
  publisherName: string | null
  userId: string
  action: 'created' | 'updated'
  passwordSource: PasswordSource
  /** **仅当** `passwordSource==='random'` 时存在：调用方负责「只回显一次」。 */
  generatedPassword?: string
}

export interface SeedOptions {
  db: CorumCloudDb
  /** 限制要造的角色；缺省三角色全造。 */
  roles?: readonly SeedRole[]
  /** 统一注入的密码（`--password` 或 `SEED_PASSWORD`）。 */
  password?: string | undefined
  /** 只作用于 admin 的密码（`SEED_ADMIN_PASSWORD`）；未注入则 admin 走随机。 */
  adminPassword?: string | undefined
  /** admin 邮箱覆盖（`--email`）。 */
  adminEmail?: string | undefined
  /** 注入源标记，仅用于回显「密码来自哪里」（不参与取值）。 */
  passwordSource?: PasswordSource | undefined
  now?: () => Date
}

export interface SeedResult {
  users: SeededUser[]
  createdCount: number
  updatedCount: number
}

/**
 * 造种子用户（幂等：按 email upsert）。
 *
 * 密码解析优先级：`options.password`（`SEED_PASSWORD` / `--password`）> admin 专属
 * `options.adminPassword`（`SEED_ADMIN_PASSWORD`）> 现场随机生成（只回显一次）。
 *
 * **重跑不轮换口令**（2026-11-26 修正）：未注入密码而该邮箱已存在时，`password_hash`
 * **不进 UPDATE 的 set 列表** ⇒ 库里旧 hash 原样保留，`passwordSource='kept:existing'`，
 * 也不回显任何口令。只有**显式注入**（env 或 CLI）才会更新哈希。
 * 旧行为是「重跑即静默换一个新随机口令并回显一次」—— 那会把联调中的口令换掉，
 * 而没人记得住新口令（尤其 CI / 非交互跑 seed 的场合）。
 */
export async function seedUsers(options: SeedOptions): Promise<SeedResult> {
  const { db } = options
  const now = (options.now ?? (() => new Date()))()
  const wanted = options.roles ?? SEED_ROLES
  const specs = defaultSeedSpecs(options.adminEmail).filter((spec) => wanted.includes(spec.role))

  const seeded: SeededUser[] = []
  for (const spec of specs) {
    const injected =
      options.password ?? (spec.role === 'admin' ? options.adminPassword : undefined) ?? undefined
    const generated = injected === undefined ? generateStrongPassword() : undefined
    const plain = injected ?? (generated as string)
    const passwordHash = await hashPassword(plain)

    const values = {
      email: spec.email,
      emailVerifiedAt: now,
      passwordHash,
      displayName: spec.displayName,
      role: spec.userRole,
      publisherName: spec.publisherName,
      status: 'active' as const,
      updatedAt: now,
    }

    const rows = await db
      .insert(users)
      .values(values)
      .onConflictDoUpdate({
        target: users.email,
        set: {
          emailVerifiedAt: values.emailVerifiedAt,
          // 未注入密码 ⇒ **不带 passwordHash**：库里旧 hash 原样保留（不静默轮换）
          ...(injected === undefined ? {} : { passwordHash: values.passwordHash }),
          displayName: values.displayName,
          role: values.role,
          publisherName: values.publisherName,
          status: values.status,
          updatedAt: values.updatedAt,
        },
      })
      // `xmax = 0` 只在真插入时为真 ⇒ 区分 created / updated，不额外查一次
      .returning({ id: users.id, inserted: sql<boolean>`(xmax = 0)` })

    const row = rows[0]
    if (row === undefined) {
      throw new Error(`seed 失败：${spec.email} 未返回行`)
    }

    // 只有「真的写进了新口令」才算注入/随机；重跑保留旧 hash 时不能声称给了新口令
    const applied = injected !== undefined || row.inserted
    const passwordSource: PasswordSource = !applied
      ? 'kept:existing'
      : injected === undefined
        ? 'random'
        : options.password !== undefined
          ? (options.passwordSource ?? 'cli')
          : (options.passwordSource ?? 'env:SEED_ADMIN_PASSWORD')

    const entry: SeededUser = {
      role: spec.role,
      email: spec.email,
      publisherName: spec.publisherName,
      userId: row.id,
      action: row.inserted ? 'created' : 'updated',
      passwordSource,
    }
    // 随机口令只在**本次真写入了它**时回显（保留旧 hash 时绝不回显一个不生效的口令）
    if (generated !== undefined && row.inserted) entry.generatedPassword = generated
    seeded.push(entry)
  }

  return {
    users: seeded,
    createdCount: seeded.filter((entry) => entry.action === 'created').length,
    updatedCount: seeded.filter((entry) => entry.action === 'updated').length,
  }
}