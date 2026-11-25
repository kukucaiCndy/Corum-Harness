import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  checkPluginName,
  checkReservedName,
  NEVER_PUBLISH,
  OFFICIAL_SCOPE,
} from '../../src/domains/shared/reserved-names.js'
import {
  API,
  bearer,
  loginAccount,
  registerAndVerify,
  useAuthHarness,
} from '../auth/support.js'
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
/**
 * PROF‑1 · `GET/PATCH /api/v1/me`（**真 token**，不伪造 actor）。
 *
 * 这一组用 `useAuthHarness()`（真注册 → 真验证邮箱 → 真登录拿 access token），
 * 于是「Bearer 守卫 → actor → 领域调用」整条链都是真的；`fakeAuth` 一条都没用。
 *
 * 判据逐条对应 `steps/step-02-auth-profile-web.md` PROF‑1①–⑤：
 *  ① `GET /me` 返回 B‑a 全字段且不含 `password_hash`；
 *  ② `PATCH` 只接受白名单字段（多余字段被 strip，不报 400、也不落库）；
 *  ③ `publisherName` 撞名 ⇒ `409 publisher_taken`；
 *  ④ 命中保留规则 ⇒ `422 name_reserved` + `details.rule`；
 *  ⑤ 已上架插件后改名必须显式带 `confirmPublisherRename: true`。
 */
describe('PROF‑1 · GET/PATCH /api/v1/me（真 token）', () => {
  const harness = useAuthHarness()

  /** 注册 + 验证 + 登录，返回 `{ userId, headers }`。 */
  async function signUp(): Promise<{ userId: string; email: string; headers: Record<string, string> }> {
    const account = await registerAndVerify(harness)
    const session = await loginAccount(harness, {
      email: account.email,
      password: account.password,
    })
    return { userId: account.userId, email: account.email, headers: bearer(session.accessToken) }
  }

  it('① GET /me 返回 B-a 全字段且**不含** password_hash', async () => {
    const user = await signUp()
    const res = await harness.api.get(`${API}/me`, { headers: user.headers })
    expect(res.statusCode).toBe(200)

    const me = res.json<Record<string, unknown>>()
    // B-a 的字段集合（api.md §5.3）—— 多一个字段（尤其 passwordHash）就是判据破了
    expect(Object.keys(me).sort()).toEqual(
      [
        'avatarUrl',
        'bio',
        'createdAt',
        'displayName',
        'email',
        'emailVerified',
        'id',
        'locale',
        'publisherName',
        'role',
      ].sort(),
    )
    expect(me.id).toBe(user.userId)
    expect(me.email).toBe(user.email)
    expect(me.emailVerified).toBe(true)
    expect(me.role).toBe('user')
    expect(me.avatarUrl).toBeNull()
    expect(me.publisherName).toBeNull()
    expect(JSON.stringify(me)).not.toContain('argon2')
    expect(res.body).not.toContain('passwordHash')
    expect(res.body).not.toContain('password_hash')
  })

  it('② PATCH 只接受白名单字段：多余字段被 strip（不 400）且**不落库**', async () => {
    const user = await signUp()
    const res = await harness.api.patch(
      `${API}/me`,
      {
        displayName: '新显示名',
        bio: '新的简介',
        // 下面三个都必须被忽略：
        email: 'attacker@example.com',
        role: 'admin',
        passwordHash: 'injected',
      },
      { headers: user.headers },
    )
    expect(res.statusCode).toBe(200)
    expect(res.json<{ displayName: string }>().displayName).toBe('新显示名')

    const [row] = await harness.database.sql.unsafe<
      Array<{ email: string; role: string; password_hash: string }>
    >('select email, role, password_hash from public.users where id = $1', [user.userId])
    expect(row?.email).toBe(user.email) // 邮箱没被改
    expect(row?.role).toBe('user') // 角色没被提权
    expect(row?.password_hash).toContain('$argon2id$') // 哈希没被覆盖
  })

  it('③ publisherName 撞名 ⇒ 409 publisher_taken（大小写不同也算撞）', async () => {
    const owner = await signUp()
    const taken = uniqueName('SavedPublisher')
    // 另一个人先占住这个名字（citext ⇒ 大小写不敏感）
    await harness.factory().publisher({ publisherName: taken })

    const res = await harness.api.patch(
      `${API}/me`,
      { publisherName: taken.toUpperCase() },
      { headers: owner.headers },
    )
    expect(res.statusCode).toBe(409)
    const body = res.json<{ error: { code: string; details?: { field?: string } } }>()
    expect(body.error.code).toBe('publisher_taken')
    expect(body.error.details?.field).toBe('publisherName')
  })

  it('④ 保留名 ⇒ 422 name_reserved + details.rule（且原名保持不变）', async () => {
    const user = await signUp()
    const before = await harness.factory().user({ email: `keep-${uniqueName('x')}@${TEST_EMAIL_DOMAIN}` })
    expect(before.publisherName).toBeNull()

    const res = await harness.api.patch(
      `${API}/me`,
      { publisherName: `${OFFICIAL_SCOPE}/evil-publisher` },
      { headers: user.headers },
    )
    expect(res.statusCode).toBe(422)
    const body = res.json<{ error: { code: string; details?: { rule?: string } } }>()
    expect(body.error.code).toBe('name_reserved')
    expect(body.error.details?.rule).toBe('official-scope')

    const [row] = await harness.database.sql.unsafe<Array<{ publisher_name: string | null }>>(
      'select publisher_name from public.users where id = $1',
      [user.userId],
    )
    expect(row?.publisher_name).toBeNull()
  })

  it('⑤ 已上架插件后改名：不带确认 ⇒ 409；带 confirmPublisherRename:true ⇒ 200', async () => {
    const user = await signUp()
    // 造成「已上架」：自己的 active 插件 + 一条 approved 版本
    const plugin = await harness.factory().plugin({ ownerUserId: user.userId, status: 'active' })
    await harness.factory().pluginVersion(plugin, {
      auditStatus: 'approved',
      reviewedAt: new Date(),
    })

    const target = uniqueName('RenamedPublisher')
    const blocked = await harness.api.patch(
      `${API}/me`,
      { publisherName: target },
      { headers: user.headers },
    )
    expect(blocked.statusCode).toBe(409)
    expect(
      blocked.json<{ error: { code: string } }>().error.code,
    ).toBe('publisher_rename_confirmation_required')

    const ok = await harness.api.patch(
      `${API}/me`,
      { publisherName: target, confirmPublisherRename: true },
      { headers: user.headers },
    )
    expect(ok.statusCode).toBe(200)
    expect(ok.json<{ publisherName: string }>().publisherName).toBe(target)
  })

  it('未带 token / token 非法 ⇒ 401（错误码分档是 token_expired / token_invalid）', async () => {
    const anonymous = await harness.api.get(`${API}/me`)
    expect(anonymous.statusCode).toBe(401)
    expect(anonymous.json<{ error: { code: string } }>().error.code).toBe('unauthorized')

    const invalid = await harness.api.get(`${API}/me`, { headers: bearer('not-a-jwt') })
    expect(invalid.statusCode).toBe(401)
    expect(invalid.json<{ error: { code: string } }>().error.code).toBe('token_invalid')

    // PATCH 同样被守（守卫挂在路由上，不是只挂在 GET 上）
    const patch = await harness.api.patch(`${API}/me`, { displayName: 'x' })
    expect(patch.statusCode).toBe(401)
  })
})

/**
 * 保留名单的**唯一性**（§6.4 根因：名单两份必然漂移）。
 *
 * 判据不是「代码里有这个常量」，而是「与真正的发布脚本**逐字一致**」：
 * 解析 `scripts/publish.mjs` 源码里的 `NEVER_PUBLISH` 集合，与本模块的常量逐项比对。
 * **不能** `import` 那个脚本（它是顶层立即执行的发布流水线，import 等于跑一次发布）。
 */
describe('保守名单与 scripts/publish.mjs 不漂移（§6.4；只读源码，不 import）', () => {
  /** 包根（`test/domains` → `../..`）。 */
  const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const repoRoot = join(pkgRoot, '..', '..', '..')

  it('NEVER_PUBLISH 与 scripts/publish.mjs 的集合逐字相同', () => {
    const source = readFileSync(join(repoRoot, 'scripts', 'publish.mjs'), 'utf8')
    const block = /const NEVER_PUBLISH = new Set\(\[([\s\S]*?)\]\)/.exec(source)
    expect(block).not.toBeNull()
    const fromScript = [...(block as RegExpExecArray)[1]!.matchAll(/'([^']+)'/g)].map(
      (match) => match[1] as string,
    )
    expect(fromScript.length).toBeGreaterThan(0)
    expect([...NEVER_PUBLISH].sort()).toEqual([...fromScript].sort())
  })

  it('判定口径：官方 scope 整体保留；never-publish 名单命中也能被认出', () => {
    expect(checkPluginName(OFFICIAL_SCOPE)).toMatchObject({ reserved: true, ruleId: 'official-scope' })
    expect(checkPluginName(`${OFFICIAL_SCOPE}/anything`)).toMatchObject({
      reserved: true,
      ruleId: 'official-scope',
    })
    const first = [...NEVER_PUBLISH][0] as string
    // 名单里的名字都带官方 scope ⇒ 命中规则 1（更强的口径：整个 scope 归官方）
    expect(checkReservedName(first)).toMatchObject({ reserved: true })
    expect(checkPluginName(uniqueName('my-plugin'))).toMatchObject({
      reserved: false,
      ruleId: null,
    })
  })
})
