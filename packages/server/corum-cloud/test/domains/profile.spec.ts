import { describe, expect, it } from 'vitest'

import { expectDbError, useTestDatabase } from '../helpers/db.js'
import { createFactory, TEST_EMAIL_DOMAIN, uniqueName } from '../helpers/factory.js'

/**
 * **profile 域骨架用例**（Step 2 的 B-a ~ B-f / AUTH-9 匿名化）。
 *
 * 断言的是 profile 域**已在 DB 层生效**的不变量：
 *  · `publisher_name` 是 `citext` 且唯一（MK 域「发布者名占用后不可改」的根）；
 *  · `status='anonymized'` ⇒ `email LIKE 'deleted-%@invalid'`（data-model §6.3 / F-4 三态落地）；
 *  · `devices` 随用户 cascade 消失，`revoked_at` 是「保留行 + 标记」而不是删除；
 *  · 文本列可存中文/emoji（显示名、bio 的 UTF-8 往返）。
 *
 * Step 2 落地 `GET/PATCH /api/v1/me` 后在其后追加 HTTP 用例。
 */

describe('profile 域 · DB 契约（B-a~B-f、F-4 匿名化的实现前提）', () => {
  const database = useTestDatabase()
  const factory = () => createFactory(database.db)

  it('publisher_name 是 citext 且唯一：大小写不同也算撞名（23505）', async () => {
    const publisherName = uniqueName('Publisher')
    const first = await factory().publisher({ publisherName })
    expect(first.publisherName).toBe(publisherName)

    await expectDbError(
      factory().publisher({ publisherName: publisherName.toUpperCase() }),
      '23505',
    )

    // 不带 publisherName 的普通用户不受这条唯一约束影响（NULL 不参与唯一）
    await factory().user()
    await factory().user()
  })

  it('anonymized 必须有 deleted-*@invalid 邮箱：正常邮箱会被 CHECK 拒（23514）', async () => {
    await expectDbError(
      database.sql.unsafe(
        `insert into public.users (email, status) values ($1, 'anonymized')`,
        [`normal@${TEST_EMAIL_DOMAIN}`],
      ),
      '23514',
    )

    const anonymized = await factory().user({ status: 'anonymized' })
    expect(anonymized.email).toMatch(/^deleted-.*@invalid$/)

    // 反向：把已有用户改成 anonymized 而不改邮箱，同样被拒
    const active = await factory().user()
    await expectDbError(
      database.sql.unsafe(`update public.users set status = 'anonymized' where id = $1`, [
        active.id,
      ]),
      '23514',
    )
  })

  it('users.status 四态都可落库（active / deleted_pending / banned / anonymized）', async () => {
    const statuses = ['active', 'deleted_pending', 'banned', 'anonymized'] as const
    const created: string[] = []
    for (const status of statuses) {
      const user = await factory().user({ status })
      expect(user.status).toBe(status)
      created.push(user.id)
    }
    const [counted] = await database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.users where id = any($1::uuid[])',
      [created],
    )
    expect(counted?.n).toBe(statuses.length)

    await expectDbError(
      database.sql.unsafe(
        `insert into public.users (email, status) values ($1, 'ghost')`,
        [`ghost@${TEST_EMAIL_DOMAIN}`],
      ),
      '22P02',
    )
  })

  it('devices：撤销是「保留行 + revoked_at」；删设备行才是真删', async () => {
    const user = await factory().user()
    const device = await factory().device({ userId: user.id, name: uniqueName('MacBook') })
    expect(device.revokedAt).toBeNull()

    await database.sql.unsafe('update public.devices set revoked_at = now() where id = $1', [
      device.id,
    ])
    const [revoked] = await database.sql.unsafe<Array<{ revoked: boolean }>>(
      'select (revoked_at is not null) as revoked from public.devices where id = $1',
      [device.id],
    )
    expect(revoked?.revoked).toBe(true)

    await database.sql.unsafe('delete from public.devices where id = $1', [device.id])
    const [left] = await database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.devices where id = $1',
      [device.id],
    )
    expect(left?.n).toBe(0)
  })

  it('devices.user_id 的 FK 口径是 ON DELETE CASCADE（注销清设备的结构约定）', async () => {
    // 注：`users` 行当前删不掉（审计 FK 的 SET NULL 撞语句级只增触发器，见 auth.spec 的实测口径），
    // 故这里断言 FK **定义**而不是走一遍删用户。
    const [row] = await database.sql.unsafe<Array<{ deltype: string }>>(
      `select confdeltype as deltype from pg_constraint
        where conname = 'devices_user_id_users_id_fk'`,
    )
    expect(row?.deltype).toBe('c')
  })

  it('文本列 UTF-8 往返：displayName / bio 存中文与 emoji 不被截断', async () => {
    const displayName = `测试用户 🚀 ${uniqueName('n')}`
    const bio = '多行简介\n第二行 —— 含全角标点，以及 emoji 🧪'
    const user = await factory().user({ displayName, bio })

    const [row] = await database.sql.unsafe<Array<{ display_name: string; bio: string }>>(
      'select display_name, bio from public.users where id = $1',
      [user.id],
    )
    expect(row?.display_name).toBe(displayName)
    expect(row?.bio).toBe(bio)
  })

  it('displayName 可空（未设置的档案不该被塞占位串）', async () => {
    const user = await factory().user({ displayName: null })
    expect(user.displayName).toBeNull()
  })
})