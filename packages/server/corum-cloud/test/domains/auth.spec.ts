import { describe, expect, it } from 'vitest'

import { verifyPassword } from '../../src/db/seed.js'
import { expectDbError, useTestDatabase } from '../helpers/db.js'
import { createFactory, TEST_EMAIL_DOMAIN } from '../helpers/factory.js'

/**
 * **auth 域骨架用例**（Step 2 填充 HTTP 面）。
 *
 * 这里断言的不是「占位通过」，而是 auth 域**已经落地在 DB 层的不变量** ——
 * 它们是登录/注册/验证邮箱/RBAC 的实现前提，改坏了任何一条，Step 2 的路由都必然是错的：
 *  · `users.email` 是 `citext`（大小写不敏感）**且唯一** ⇒ 注册的唯一性口径；
 *  · `password_hash` 是 AUTH-1 定稿的 argon2id（m=65536,t=3,p=1）⇒ 登录校验的唯一来源；
 *  · `role` 默认 `user`、枚举只有 `user|admin` ⇒ RBAC 的两档（T-8）；
 *  · `email_verified_at` 可为 NULL ⇒ F-9「未验证」闸门的载体列。
 *
 * Step 2 落地后，在「HTTP 面」小节追加 `/api/v1/auth/**` 的用例（用 `useTestApp`），
 * **不要**替换这些 DB 契约用例。
 */

describe('auth 域 · DB 契约（AUTH-1/2、F-9、T-8 的实现前提）', () => {
  const database = useTestDatabase()
  const factory = () => createFactory(database.db)

  it('email 是 citext：大小写不同 = 同一个账号', async () => {
    const user = await factory().user({ email: `MixedCase@${TEST_EMAIL_DOMAIN}` })
    const rows = await database.sql.unsafe<Array<{ id: string }>>(
      'select id from public.users where email = $1',
      [`mixedcase@${TEST_EMAIL_DOMAIN}`],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe(user.id)
  })

  it('email 唯一：同邮箱第二次注册被 DB 拒（23505）', async () => {
    const email = `unique-${Date.now()}@${TEST_EMAIL_DOMAIN}`
    await factory().user({ email })
    await expectDbError(factory().user({ email: email.toUpperCase() }), '23505')
  })

  it('password_hash 是真 argon2id，参数与 AUTH-1 定稿一致；错口令校验失败', async () => {
    const user = await factory().user({ password: 'correct-horse-battery' })
    const [row] = await database.sql.unsafe<Array<{ password_hash: string }>>(
      'select password_hash from public.users where id = $1',
      [user.id],
    )
    const hash = row?.password_hash ?? ''
    expect(hash.startsWith('$argon2id$')).toBe(true)
    expect(hash).toContain('m=65536,t=3,p=1')
    expect(await verifyPassword(hash, 'correct-horse-battery')).toBe(true)
    expect(await verifyPassword(hash, 'correct-horse-batterY')).toBe(false)
  })

  it('role 默认 user，枚举只有 user | admin（写别的值直接炸）', async () => {
    const user = await factory().user()
    expect(user.role).toBe('user')

    const admin = await factory().user({ role: 'admin' })
    expect(admin.role).toBe('admin')

    await expectDbError(
      database.sql.unsafe(
        `insert into public.users (email, role) values ($1, 'superadmin')`,
        [`escalate@${TEST_EMAIL_DOMAIN}`],
      ),
      '22P02',
    )
  })

  it('email_verified_at 可为 NULL（F-9 的未验证态确实存在）', async () => {
    const unverified = await factory().user({ emailVerifiedAt: null })
    expect(unverified.emailVerifiedAt).toBeNull()

    const verified = await factory().user()
    expect(verified.emailVerifiedAt).toBeInstanceOf(Date)

    const [row] = await database.sql.unsafe<Array<{ verified: boolean }>>(
      'select (email_verified_at is not null) as verified from public.users where id = $1',
      [unverified.id],
    )
    expect(row?.verified).toBe(false)
  })

  it('deleted_pending / banned 只是 status 取值，不删行（AUTH-9 的落点）', async () => {
    const now = new Date()
    const pending = await factory().user({
      status: 'deleted_pending',
      deletionScheduledAt: new Date(now.getTime() + 14 * 24 * 3600 * 1000),
    })
    expect(pending.status).toBe('deleted_pending')
    expect(pending.deletionScheduledAt).toBeInstanceOf(Date)

    const banned = await factory().user({ status: 'banned' })
    expect(banned.status).toBe('banned')

    const [counted] = await database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.users where id = any($1::uuid[])',
      [[pending.id, banned.id]],
    )
    expect(counted?.n).toBe(2)
  })

  it('注销路径的 FK 口径：refresh_tokens / web_sessions / devices 都是 ON DELETE CASCADE', async () => {
    // 用 catalog 断言（`confdeltype`：c=cascade / r=restrict / n=set null / a=no action）：
    // 这是 FK 的**定义**契约，不依赖「删用户」这条路径当前是否可达 —— 见下一条用例。
    const rows = await database.sql.unsafe<Array<{ conname: string; deltype: string }>>(
      `select conname, confdeltype as deltype from pg_constraint
        where conname = any($1::text[]) order by conname`,
      [
        [
          'refresh_tokens_user_id_users_id_fk',
          'web_sessions_user_id_users_id_fk',
          'devices_user_id_users_id_fk',
        ],
      ],
    )
    expect(rows).toEqual([
      { conname: 'devices_user_id_users_id_fk', deltype: 'c' },
      { conname: 'refresh_tokens_user_id_users_id_fk', deltype: 'c' },
      { conname: 'web_sessions_user_id_users_id_fk', deltype: 'c' },
    ])
  })

  it('**实测口径**：`users` 行目前删不掉（42501）—— 审计 FK 的 SET NULL RI 动作撞上语句级只增触发器', async () => {
    // 这不是「测试写错了」，是 2026-11-25 在隔离库里的实测结果（base.spec 亦有覆盖）：
    //   audit_logs.actor_user_id → users.id 是 ON DELETE SET NULL，删用户时 PostgreSQL 会发
    //   `UPDATE ONLY audit_logs SET actor_user_id = NULL WHERE …`；而 0001_init.sql 底部的
    //   `audit_logs_append_only` 是**语句级** BEFORE UPDATE 触发器 ⇒ 即使 0 行匹配也炸 42501。
    // 结论：只要 audit_logs 上有这条 SET NULL FK，「删用户」在任何角色下都不可达
    //      （与 data-model §6.3「不删行、只匿名化」的**结果**一致，但拒绝原因不是业务规则）。
    // 若哪天这条红了 ⇒ 冲突已被修好，请同步更新本条说明与 Step 3 的注销用例。
    const user = await factory().user()
    await expectDbError(
      database.sql.unsafe('delete from public.users where id = $1', [user.id]),
      '42501',
    )
    // 行还在（拒绝是原子的）
    const [row] = await database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.users where id = $1',
      [user.id],
    )
    expect(row?.n).toBe(1)
  })
})