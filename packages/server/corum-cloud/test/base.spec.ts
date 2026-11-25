import { randomBytes } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { ConfigError, REQUIRED_ENV_KEYS, loadConfig, loadEnvFiles } from '../src/config.js'
import { TABLE_NAMES } from '../src/db/schema.js'
import { verifyPassword } from '../src/db/seed.js'
import { getActor } from '../src/http/context.js'
import { FAKE_IP, useTestApp } from './helpers/app.js'
import {
  TestDatabaseConfigError,
  createTestDatabase,
  expectDbError,
  isProcessAlive,
  listTestDatabases,
  loadTestEnv,
  sweepOrphanTestDatabases,
  useTestDatabase,
} from './helpers/db.js'
import { createFactory } from './helpers/factory.js'

/**
 * VF-1 基座的**自测**（不是某个业务域的用例）。
 *
 * 判据逐条对应 step-01 VF-1 与「基座自测」要求：
 *  ① 两个并行独立库**不互见**（同名邮箱两边都合法 ⇒ 不是同一个库）；
 *  ② 清库后**无残留**（`pg_database` 里查不到）；
 *  ③ `app` helper：`buildApp` + `inject` 的 `/healthz`、`x-request-id`、统一错误信封；
 *  ④ `factory` 四实体（user / device / plugin / review）真落库可读回；
 *  ⑤ 缺 `DATABASE_URL` **fail-loud**（抛 `TestDatabaseConfigError` / `ConfigError`，不 skip）；
 *  ⑥ 迁移链与 dev 同一份：15 张表、审计只增不改触发器、`audit_logs` 被 DB 拒改；
 *  ⑦ 新库不含 dev 三种子（不污染 dev）。
 *
 * 它刻意**不**断言任何业务路由是否存在 —— 那些路由随 Step 2..5 落地，
 * 把「现在没有」写成断言等于给自己埋一颗必然变红的雷。
 */

describe('VF-1 ① 两个并行独立库不互见', () => {
  it('并发建两个库：各自只有自己的行，`current_database()` 各不相同', async () => {
    const [left, right] = await Promise.all([createTestDatabase(), createTestDatabase()])
    try {
      expect(left.name).not.toBe(right.name)
      expect(left.ownerUrl).not.toBe(right.ownerUrl)

      const sharedEmail = 'shared@test.corum-harness.com'
      const leftUser = await createFactory(left.db).user({ email: sharedEmail })
      // 同一个邮箱在另一个库里**合法** ⇒ 两个库确实互不可见（同一库必撞 UNIQUE）
      const rightUser = await createFactory(right.db).user({ email: sharedEmail })
      expect(rightUser.id).not.toBe(leftUser.id)

      const [leftDb] = await left.sql.unsafe<Array<{ db: string; users: number }>>(
        'select current_database() as db, count(*)::int as users from public.users',
      )
      const [rightDb] = await right.sql.unsafe<Array<{ db: string; users: number }>>(
        'select current_database() as db, count(*)::int as users from public.users',
      )
      expect(leftDb?.db).toBe(left.name)
      expect(rightDb?.db).toBe(right.name)
      expect(leftDb?.users).toBe(1)
      expect(rightDb?.users).toBe(1)

      // 左库看得见的只有自己那个人
      const leftEmails = await left.sql.unsafe<Array<{ email: string }>>('select email from users')
      expect(leftEmails).toHaveLength(1)
    } finally {
      await left.dispose()
      await right.dispose()
    }
  }, 60_000)

  it('两个并行库可以同时跑 DDL/迁移链各自的角色授权，不互相干扰', async () => {
    const [first, second] = await Promise.all([createTestDatabase(), createTestDatabase()])
    try {
      // 各自都跑过完整迁移链（roles.sql 的 GRANT 是 per-database，口令收敛是幂等 no-op）
      for (const database of [first, second]) {
        const tables = await database.sql.unsafe<Array<{ n: number }>>(
          `select count(*)::int as n from information_schema.tables
            where table_schema = 'public' and table_name = any($1::text[])`,
          [[...TABLE_NAMES]],
        )
        expect(tables[0]?.n).toBe(TABLE_NAMES.length)
      }
      expect(first.config.databaseUrl).toBe(first.ownerUrl)
      expect(first.config.nodeEnv).toBe('test')
    } finally {
      await first.dispose()
      await second.dispose()
    }
  }, 60_000)
})

describe('VF-1 ② 清库后无残留', () => {
  it('dispose() 之后 pg_database 里不再有该库', async () => {
    const database = await createTestDatabase()
    const name = database.name
    expect(await listTestDatabases()).toContain(name)

    await database.dispose()

    const remaining = await listTestDatabases()
    expect(remaining).not.toContain(name)
  }, 60_000)

  it('dispose() 幂等：再调一次不抛', async () => {
    const database = await createTestDatabase()
    await database.dispose()
    await expect(database.dispose()).resolves.toBeUndefined()
  }, 60_000)

  it('sweep 只收敛「主人进程已死」的库：本进程的库永远进 kept', async () => {
    const database = await createTestDatabase()
    try {
      const result = await sweepOrphanTestDatabases({ dryRun: true })
      expect(result.kept).toContain(database.name)
      expect(result.dropped).not.toContain(database.name)
      // 名字里嵌 pid 是 sweep 唯一的判据来源；解析不出 pid 的库一律不动
      expect(database.name).toMatch(/^corum_test_p\d+_\d+_[0-9a-f]+$/)
    } finally {
      await database.dispose()
    }
    expect(await listTestDatabases()).not.toContain(database.name)
  }, 60_000)

  it('sweep 真删孤儿库（主人 pid 已不存在）：进程被 kill 后的残留能自动收敛', async () => {
    // 造一个「名字里嵌着已死 pid」的库：等同于上一个 worker 被 Ctrl-C / OOM 打断后的残留
    let deadPid = 0
    for (let candidate = 2_000_000; candidate < 2_000_100; candidate += 1) {
      if (!isProcessAlive(candidate)) {
        deadPid = candidate
        break
      }
    }
    expect(deadPid).toBeGreaterThan(0)

    const orphanName = `corum_test_p${deadPid}_1_${randomBytes(4).toString('hex')}`
    const orphan = await createTestDatabase({ databaseName: orphanName })
    expect(await listTestDatabases()).toContain(orphanName)

    const result = await sweepOrphanTestDatabases()
    expect(result.dropped).toContain(orphanName)
    expect(await listTestDatabases()).not.toContain(orphanName)

    // 连接被 `WITH (FORCE)` 断掉之后 dispose 仍应幂等（不抛、也不重复 drop）
    await expect(orphan.dispose()).resolves.toBeUndefined()
    expect(await listTestDatabases()).not.toContain(orphanName)
  }, 60_000)
})

describe('VF-1 ③ app helper：buildApp + inject', () => {
  const database = useTestDatabase()
  const api = useTestApp({ database })
  const probe = useTestApp({
    database,
    // 接缝自检：用**正式的** routes 接缝挂一个探针路由，只为看清 actor/IP 是否真的注入到了
    // `src/http/context.ts` 的同一个入口（业务域用例用的是同一接缝，挂的是真实 register 函数）
    routes: async (app) => {
      app.get('/__probe__/whoami', async (request) => ({
        ip: request.ip,
        actor: getActor(request),
      }))
    },
  })

  it('GET /healthz ⇒ 200 且形状与源码冻结口径一致', async () => {
    const response = await api.get('/healthz')
    expect(response.statusCode).toBe(200)
    const body = response.json<{
      ok: boolean
      version: string
      service: string
      uptimeSeconds: number
    }>()
    expect(body.ok).toBe(true)
    expect(body.service).toBe('corum-cloud')
    expect(body.version).toBe(api.config.version)
    expect(typeof body.uptimeSeconds).toBe('number')
  })

  it('响应头回显 x-request-id；合法的入站 id 被沿用', async () => {
    const generated = await api.get('/healthz')
    expect(generated.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/)

    const inbound = 'test-request-id-0001'
    const reused = await api.get('/healthz', { headers: { 'x-request-id': inbound } })
    expect(reused.headers['x-request-id']).toBe(inbound)

    // 非法形态（含空格）被换掉，绝不原样回显（响应头注入面）
    const rejected = await api.get('/healthz', { headers: { 'x-request-id': 'bad id with spaces' } })
    expect(rejected.headers['x-request-id']).not.toBe('bad id with spaces')
  })

  it('未注册路由返回统一错误信封（404 不是裸文本）', async () => {
    const response = await api.get('/definitely-not-a-route')
    expect(response.statusCode).toBe(404)
    const body = response.json<{ error: { code: string; message: string } }>()
    expect(typeof body.error.code).toBe('string')
    expect(typeof body.error.message).toBe('string')
    expect(response.headers['x-request-id']).toBeDefined()
  })

  it('伪造 IP：远程地址就是 request.ip（trustProxy=false，不会被 XFF 覆盖）', async () => {
    const response = await probe.get('/__probe__/whoami', {
      remoteAddress: '198.51.100.7',
      headers: { 'x-forwarded-for': '10.0.0.1' },
    })
    const body = response.json<{ ip: string }>()
    expect(body.ip).toBe('198.51.100.7')

    const defaults = await probe.get('/__probe__/whoami')
    expect(defaults.json<{ ip: string }>().ip).toBe(FAKE_IP)
  })

  it('伪造 actor：给了 sessionId 就是 webSession，没给 actor 就是未认证（null）', async () => {
    const authed = await probe.get('/__probe__/whoami', {
      actor: { userId: '11111111-1111-4111-8111-111111111111', sessionId: 'sess-1' },
    })
    const actor = authed.json<{ actor: { userId: string; via: string; sessionId: string | null; role: string } }>()
      .actor
    expect(actor.userId).toBe('11111111-1111-4111-8111-111111111111')
    expect(actor.via).toBe('webSession')
    expect(actor.sessionId).toBe('sess-1')
    expect(actor.role).toBe('user')

    const bearer = await probe.get('/__probe__/whoami', {
      actor: { userId: '22222222-2222-4222-8222-222222222222', role: 'admin', deviceId: 'dev-1' },
    })
    expect(bearer.json<{ actor: { via: string; role: string } }>().actor).toMatchObject({
      via: 'bearer',
      role: 'admin',
    })

    // 默认未认证：上一个用例的 actor 不会泄漏到这个请求（注入后立刻复位）
    expect((await probe.get('/__probe__/whoami')).json<{ actor: unknown }>().actor).toBeNull()
  })

  it('Cookie 便捷注入（WebSession 用例的传递形态）', async () => {
    const response = await probe.get('/__probe__/whoami', {
      cookies: { corum_session: 'abc123', other: 'x' },
    })
    expect(response.statusCode).toBe(200)
    // 探针路由不回显 header，这里只断言管线接受该形态且不 500
    expect(response.headers['x-request-id']).toBeDefined()
  })
})

describe('VF-1 ④ factory 四实体', () => {
  const database = useTestDatabase()
  const factory = () => createFactory(database.db)

  it('user：安全实体不含 passwordHash，且口令是真 argon2id（AUTH-1 参数）', async () => {
    const user = await factory().user()
    expect(user.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(user.password).toBeTruthy()
    expect(Object.keys(user)).not.toContain('passwordHash')
    expect(user.role).toBe('user')
    expect(user.emailVerifiedAt).toBeInstanceOf(Date)

    const [row] = await database.sql.unsafe<Array<{ password_hash: string }>>(
      'select password_hash from public.users where id = $1',
      [user.id],
    )
    const hash = row?.password_hash ?? ''
    expect(hash.startsWith('$argon2id$')).toBe(true)
    // 参数与 ARGON2ID_PARAMS 一致（m=65536,t=3,p=1）——不是第二份参数
    expect(hash).toContain('m=65536,t=3,p=1')
    expect(await verifyPassword(hash, user.password)).toBe(true)
    expect(await verifyPassword(hash, 'not-the-password')).toBe(false)
  })

  it('user：邮箱唯一（citext 忽略大小写）+ anonymized 自动改成 deleted-*@invalid', async () => {
    const first = await factory().user({ email: 'Dup@Test.corum-harness.com' })
    await expectDbError(factory().user({ email: 'dup@test.corum-harness.com' }), '23505')
    expect(first.email).toBe('Dup@Test.corum-harness.com')

    const anonymized = await factory().user({ status: 'anonymized' })
    expect(anonymized.status).toBe('anonymized')
    expect(anonymized.email).toMatch(/^deleted-.*@invalid$/)
  })

  it('device：挂到用户下，FK 生效且能读回', async () => {
    const user = await factory().user()
    const device = await factory().device({ userId: user.id, platform: 'win32' })
    expect(device.userId).toBe(user.id)
    expect(device.platform).toBe('win32')
    expect(device.revokedAt).toBeNull()

    const [counted] = await database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.devices where user_id = $1',
      [user.id],
    )
    expect(counted?.n).toBe(1)
    await expectDbError(factory().device({ userId: 'not-a-uuid' }), '22P02')
  })

  it('plugin + publishedPlugin：名称唯一、版本 semver core、latestApprovedVersion 回填', async () => {
    const publisher = await factory().publisher()
    expect(publisher.publisherName).toMatch(/^test-publisher/)

    const plugin = await factory().plugin({ ownerUserId: publisher.id })
    await expectDbError(
      factory().plugin({ name: plugin.name }),
      '23505',
    )

    const { plugin: published, version } = await factory().publishedPlugin({
      ownerUserId: publisher.id,
      version: '2.3.4',
    })
    expect(version.version).toBe('2.3.4')
    expect(version.auditStatus).toBe('approved')
    expect(version.tarballKey).toBe(`plugins/${published.id}/2.3.4/${published.name.replace(/^@/, '').replaceAll('/', '-')}-2.3.4.tgz`)
    expect(published.latestApprovedVersion).toBe('2.3.4')
    // 真哈希（64 hex / sha512-base64 / sha1 hex），不是占位串
    expect(version.tarballSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(version.tarballIntegrity).toMatch(/^sha512-[A-Za-z0-9+/]+=*$/)
    expect(version.tarballShasum).toMatch(/^[0-9a-f]{40}$/)
  })

  it('review：rating ∈ [1,5]、(plugin_id, user_id) 唯一', async () => {
    const { plugin } = await factory().publishedPlugin()
    const reviewer = await factory().user()
    const review = await factory().review({ pluginId: plugin.id, userId: reviewer.id, rating: 4 })
    expect(review.rating).toBe(4)
    expect(review.status).toBe('visible')

    await expectDbError(
      factory().review({ pluginId: plugin.id, userId: reviewer.id, rating: 3 }),
      '23505',
    )
    await expectDbError(factory().review({ rating: 0 }), '23514')
    await expectDbError(factory().review({ rating: 6 }), '23514')
  })
})

describe('VF-1 ⑤ 缺 DATABASE_URL ⇒ fail-loud（不 skip）', () => {
  const database = useTestDatabase()

  it('loadTestEnv() 缺 DATABASE_URL 抛 TestDatabaseConfigError 并指名该键', () => {
    loadEnvFiles()
    expect(() => loadTestEnv({ DATABASE_URL: '' })).toThrow(TestDatabaseConfigError)
    expect(() => loadTestEnv({})).toThrow(/DATABASE_URL/)
  })

  it('loadConfig() 缺 DATABASE_URL 抛 ConfigError(missingKeys=[DATABASE_URL])，且不打印任何值', () => {
    const { privateKey, publicKey } = database.config.jwt
    const env: NodeJS.ProcessEnv = {
      JWT_KEY_ID: 'test-key-1',
      JWT_PRIVATE_KEY: privateKey,
      JWT_PUBLIC_KEY: publicKey,
      JWT_ISSUER: 'corum-test',
      JWT_AUDIENCE: 'corum-test',
      IP_HASH_SALT: database.config.ipHashSalt,
    }
    let caught: unknown
    try {
      loadConfig(env)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ConfigError)
    const configError = caught as ConfigError
    expect(configError.missingKeys).toEqual(['DATABASE_URL'])
    // 只报键名：私钥/盐一个字符都不许出现在消息里
    expect(configError.message).toContain('DATABASE_URL')
    expect(configError.message).not.toContain(privateKey)
    expect(configError.message).not.toContain(database.config.ipHashSalt)
    // 必需键清单本身不含被漏掉的键
    expect(REQUIRED_ENV_KEYS).toContain('DATABASE_URL')
  })
})

describe('VF-1 ⑥⑦ 迁移链同一份 + 不污染 dev', () => {
  const database = useTestDatabase()

  it('15 张表齐全（与 TABLE_NAMES 逐字对账）', async () => {
    const rows = await database.sql.unsafe<Array<{ table_name: string }>>(
      `select table_name from information_schema.tables
        where table_schema = 'public' and table_name = any($1::text[])
        order by table_name`,
      [[...TABLE_NAMES]],
    )
    expect(rows.map((row) => row.table_name).sort()).toEqual([...TABLE_NAMES].sort())
  })

  it('新库里没有 dev 的三角色种子（admin/publisher/consumer 一个都不在）', async () => {
    const rows = await database.sql.unsafe<Array<{ email: string }>>(
      'select email from public.users',
    )
    expect(rows).toHaveLength(0)
  })

  it('audit_logs 只增不改：owner 的 UPDATE/DELETE 都被触发器拒（42501）', async () => {
    const [inserted] = await database.sql.unsafe<Array<{ id: string }>>(
      `insert into public.audit_logs (action, target_type, target_id)
       values ('vf1.probe', 'test', 'base') returning id`,
    )
    // bigserial 经 postgres.js 回来是 string（bigint），不是 number —— 别用 toBeGreaterThan
    expect(Number(inserted?.id)).toBeGreaterThan(0)

    await expectDbError(
      database.sql.unsafe(`update public.audit_logs set action = 'tampered' where id = $1`, [
        inserted?.id,
      ]),
      '42501',
    )
    await expectDbError(database.sql.unsafe('delete from public.audit_logs'), '42501')

    // 追加仍然允许（只增的那一半）
    await database.sql.unsafe(
      `insert into public.audit_logs (action, target_type, target_id) values ('vf1.probe2', 'test', 'base')`,
    )
    const [counted] = await database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.audit_logs',
    )
    expect(counted?.n).toBe(2)
  })

  it('§6.6 的三个手写索引存在（trgm GIN ×2 + reviews 部分索引）', async () => {
    const rows = await database.sql.unsafe<Array<{ indexname: string }>>(
      `select indexname from pg_indexes
        where schemaname = 'public'
          and indexname = any($1::text[])
        order by indexname`,
      [['plugins_name_trgm_idx', 'plugins_description_trgm_idx', 'plugin_reviews_plugin_id_visible_idx']],
    )
    expect(rows.map((row) => row.indexname)).toEqual([
      'plugin_reviews_plugin_id_visible_idx',
      'plugins_description_trgm_idx',
      'plugins_name_trgm_idx',
    ])
  })

  it('reset() 把库清回空壳（迁移链重跑后仍是 15 张表、0 用户）', async () => {
    const database2 = await createTestDatabase()
    try {
      await createFactory(database2.db).user()
      await database2.reset()
      const [users] = await database2.sql.unsafe<Array<{ n: number }>>(
        'select count(*)::int as n from public.users',
      )
      expect(users?.n).toBe(0)
      const [tables] = await database2.sql.unsafe<Array<{ n: number }>>(
        `select count(*)::int as n from information_schema.tables
          where table_schema = 'public' and table_name = any($1::text[])`,
        [[...TABLE_NAMES]],
      )
      expect(tables?.n).toBe(TABLE_NAMES.length)
    } finally {
      await database2.dispose()
    }
  }, 60_000)
})