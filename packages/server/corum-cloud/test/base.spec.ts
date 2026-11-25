import { randomBytes } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { ConfigError, REQUIRED_ENV_KEYS, loadConfig, loadEnvFiles } from '../src/config.js'
import {
  APP_ROLE_PASSWORD_PLACEHOLDER,
  INVALID_PASSWORD_SQLSTATE,
  ROLE_DEFINITION_END,
  ROLE_LOCK_STATEMENT_TIMEOUT_MS,
  RoleDefinitionLockError,
  applyAppRoleGrants,
  probeAppRolePassword,
  probeVerdictForSqlState,
  probeVerdictOfError,
  renderRolesSql,
  stripRoleDefinition,
  withRoleGrantsLock,
} from '../src/db/migrate.js'
import { TABLE_NAMES } from '../src/db/schema.js'
import { verifyPassword } from '../src/db/seed.js'
import { getActor, normalizeActor, setActor } from '../src/http/context.js'
import { FAKE_IP, createTestApp, useTestApp } from './helpers/app.js'
import {
  TestDatabaseConfigError,
  createTestDatabase,
  expectDbError,
  hasActiveConnections,
  isProcessAlive,
  listTestDatabases,
  loadTestEnv,
  sweepOrphanTestDatabases,
  useTestDatabase,
  withDatabaseName,
} from './helpers/db.js'
import { createFactory } from './helpers/factory.js'

/**
 * VF-1 基座的**自测**（不是某个业务域的用例）。
 *
 * 判据逐条对应 step-01 VF-1 与「基座自测」要求：
 *  ① 两个并行独立库**不互见**（同名邮箱两边都合法 ⇒ 不是同一个库）；
 *  ② 清库后**无残留**（`pg_database` 里查不到）；sweep 只删「主人已死 **且** 无活连接」的库；
 *  ③ `app` helper：`buildApp` + `inject` 的 `/healthz`、`x-request-id`、统一错误信封；
 *  ④ `factory` 四实体（user / device / plugin / review）真落库可读回；
 *  ⑤ 缺 `DATABASE_URL` **fail-loud**（抛 `TestDatabaseConfigError` / `ConfigError`，不 skip）；
 *  ⑥ 迁移链与 dev 同一份：15 张表、审计只增不改触发器、`audit_logs` 被 DB 拒改；
 *  ⑦ 新库不含 dev 三种子（不污染 dev）；
 *  ⑧ `corum_app` 授权只做 grants-only（口令探测证明一致时才不碰 cluster 口令）；
 *     探测只认 `28P01`，且「需要完整 role definition」的路径在无锁时必须 fail-loud。
 *
 * 它刻意**不**断言任何业务路由是否存在 —— 那些路由随 Step 2..5 落地，
 * 把「现在没有」写成断言等于给自己埋一颗必然变红的雷。
 */

/** 找一个**肯定不存在**的 pid（用于造「主人已死」的孤儿库名）。 */
function findDeadPid(): number {
  for (let candidate = 2_000_000; candidate < 2_000_100; candidate += 1) {
    if (!isProcessAlive(candidate)) return candidate
  }
  throw new Error('找不到一个已死的 pid：无法构造孤儿库名（进程表异常）')
}

/** 连不上的 PG 地址：用来强制「取不到 advisory lock」与「网络层错误」两种现场。 */
const UNREACHABLE_DATABASE_URL = 'postgresql://corum_app:unused@127.0.0.1:1/postgres'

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

  it('sweep 真删孤儿库（主人 pid 已不存在 + 库里没有活连接）：进程被 kill 后的残留能自动收敛', async () => {
    // 造一个「名字里嵌着已死 pid」的库：等同于上一个 worker 被 Ctrl-C / OOM 打断后的残留
    const orphanName = `corum_test_p${findDeadPid()}_1_${randomBytes(4).toString('hex')}`
    const orphan = await createTestDatabase({ databaseName: orphanName })
    expect(await listTestDatabases()).toContain(orphanName)
    // 残留形态的关键一环：**连接也随进程消失了**。本进程的池还开着，先关掉 ——
    // 否则这条用例测的是「有活连接」那条分支（下一条用例专测它，且要求 kept）。
    await orphan.sql.end({ timeout: 5 })

    const result = await sweepOrphanTestDatabases()
    expect(result.dropped).toContain(orphanName)
    expect(await listTestDatabases()).not.toContain(orphanName)

    // 连接被 `WITH (FORCE)` 断掉之后 dispose 仍应幂等（不抛、也不重复 drop）
    await expect(orphan.dispose()).resolves.toBeUndefined()
    expect(await listTestDatabases()).not.toContain(orphanName)
  }, 60_000)

  /**
   * PID 复用的护栏（2026-11-27 review 收紧）。
   *
   * 库名里的 pid 只说明「当初是谁建的」：pid 会被系统复用，于是「名字里嵌着已死 pid」
   * 完全可能是一个**正在被使用**的库。原先只按 pid 死活判定 ⇒ 会 `DROP … WITH (FORCE)`
   * 掉活库（连带掐断用户连接）。现在的判据是两条：**有活连接 ⇒ 一律保留**，
   * 只有「无活连接 **且** pid 已死」才是真孤儿。
   */
  it('库里还有活连接 ⇒ 绝不删（哪怕名字里的 pid 已经死了）：PID 复用不会误删正在用的库', async () => {
    const orphanName = `corum_test_p${findDeadPid()}_2_${randomBytes(4).toString('hex')}`
    const orphan = await createTestDatabase({ databaseName: orphanName })
    try {
      const [row] = await orphan.sql.unsafe<Array<{ db: string }>>('select current_database() as db')
      expect(row?.db).toBe(orphanName)
      // 维护库视角：这个库上确实有一条活会话（池里的那条）
      expect(await hasActiveConnections(orphanName)).toBe(true)

      const result = await sweepOrphanTestDatabases()
      expect(result.kept).toContain(orphanName)
      expect(result.dropped).not.toContain(orphanName)
      expect(await listTestDatabases()).toContain(orphanName)

      // dry-run 也不许把它列进「将删」：判定必须在 drop **之前**做
      const preview = await sweepOrphanTestDatabases({ dryRun: true })
      expect(preview.kept).toContain(orphanName)
      expect(preview.dropped).not.toContain(orphanName)
    } finally {
      await orphan.dispose()
    }
    expect(await listTestDatabases()).not.toContain(orphanName)
    // 连接断开后同一判定翻成 false：判据是「活连接」，不是「库存在」
    expect(await hasActiveConnections(orphanName)).toBe(false)
  }, 60_000)
})

describe('VF-1 ③ app helper：buildApp + inject', () => {
  const database = useTestDatabase()
  const api = useTestApp({ database })
  const probe = useTestApp({
    database,
    // 本组测的是「伪造 actor 这个接缝本身」，所以显式开 fakeAuth —— 而**不是**业务用例该有的
    // 默认口径：Step 2 起的真鉴权用例不传 fakeAuth，改用真 token 走 headers（见本组后面两条用例）。
    fakeAuth: true,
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

  /**
   * fakeAuth 的两半（2026-11-27 review 收紧后重写）。
   *
   * 事故形态是**静默假绿**：Step 2 的真鉴权用例挂上 `registerAuthRoutes` 后，若默认允许伪造
   * actor，这些用例会在完全没写 token 的情况下拿到身份 ⇒ 全部通过，而线上每个请求 401。
   *
   * 修正后的接缝口径（旧用例「routes 无 fakeAuth ⇒ 构造期抛」是**错的**，已删除）：
   *  · 挂真路由**不需要** `fakeAuth`，构造期一律不抛 —— 真鉴权用例的正确形态就是这个；
   *  · 拒绝发生在**真正伪造身份**的那一刻（`inject({ actor })`），而不是构造期；
   *  · `fakeAuth: true` 的夹具只在真鉴权**没写** actor 时兜底，绝不覆盖已存在的身份。
   */
  it('传了 routes 但没开 fakeAuth：构造期不抛、普通请求照常通、actor 注入仍被拒', async () => {
    // Step 2 的真鉴权用例就是这个形状：挂真路由 + 不传 fakeAuth + 自己签 token。
    // 这里用一条探针路由代替 registerAuthRoutes（Step 2 落地后换成真路由，接缝不变）。
    const realAuthApp = await createTestApp({
      config: database.config,
      routes: async (app) => {
        app.get('/__real__/whoami', async (request) => ({ actor: getActor(request) }))
      },
    })
    try {
      expect((await realAuthApp.get('/healthz')).statusCode).toBe(200)
      // 没写 token ⇒ 未认证。这正是真鉴权用例要断言的那一档，夹具不许替它填
      const anonymous = await realAuthApp.get('/__real__/whoami')
      expect(anonymous.statusCode).toBe(200)
      expect(anonymous.json<{ actor: unknown }>().actor).toBeNull()
      // 不许用夹具绕过鉴权：走到「伪造身份」这一步才拒绝（构造期已经放行）
      await expect(
        realAuthApp.get('/__real__/whoami', {
          actor: { userId: '44444444-4444-4444-8444-444444444444', role: 'admin' },
        }),
      ).rejects.toThrow(/fakeAuth/)
    } finally {
      await realAuthApp.close()
    }
  })

  it('fakeAuth: true 的夹具不覆盖已存在的 actor（真鉴权先写了就赢）', async () => {
    const REAL_USER_ID = '55555555-5555-4555-8555-555555555555'
    const FAKE_USER_ID = '66666666-6666-4666-8666-666666666666'
    const app = await createTestApp({
      config: database.config,
      fakeAuth: true,
      // 扮演「更早注册的真鉴权钩子」：只在 `/__pretend-auth__/**` 上写 actor。
      // `createTestApp` 先跑 routes、后挂夹具钩子，两者都在根实例上 ⇒ 顺序确定，
      // 于是这条用例真的能观察「夹具让位」，而不是只读代码相信它。
      routes: async (instance) => {
        instance.addHook('onRequest', async (request) => {
          if (!request.url.startsWith('/__pretend-auth__')) return
          setActor(request, normalizeActor({ userId: REAL_USER_ID, role: 'user', via: 'bearer' }))
        })
        instance.get('/__pretend-auth__/whoami', async (request) => ({ actor: getActor(request) }))
        instance.get('/__no-auth__/whoami', async (request) => ({ actor: getActor(request) }))
      },
    })
    try {
      // 真鉴权已经认出是谁 ⇒ 夹具不许把它改写成假用户（**连角色都不许被抬高成 admin**）
      const authed = await app.get('/__pretend-auth__/whoami', {
        actor: { userId: FAKE_USER_ID, role: 'admin' },
      })
      const authedActor = authed.json<{ actor: { userId: string; role: string } }>().actor
      expect(authedActor.userId).toBe(REAL_USER_ID)
      expect(authedActor.role).toBe('user')

      // 真鉴权没表态的请求上夹具照旧生效（否则夹具就退化成「什么都不做」）
      const fallback = await app.get('/__no-auth__/whoami', {
        actor: { userId: FAKE_USER_ID, role: 'admin' },
      })
      expect(fallback.json<{ actor: { userId: string; role: string } }>().actor).toMatchObject({
        userId: FAKE_USER_ID,
        role: 'admin',
      })
    } finally {
      await app.close()
    }
  })

  it('守卫：fakeAuth 未开时 actor 注入被拒（不伪造身份、也不静默忽略）', async () => {
    const plain = await createTestApp({ config: database.config })
    try {
      await expect(
        plain.get('/healthz', {
          actor: { userId: '33333333-3333-4333-8333-333333333333', role: 'admin' },
        }),
      ).rejects.toThrow(/fakeAuth/)
      // 关掉的是「伪造面」，不是 App 本身：普通请求照常
      expect((await plain.get('/healthz')).statusCode).toBe(200)
    } finally {
      await plain.close()
    }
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

/**
 * VF-1 ⑧ `corum_app` 授权：口令探测与 roles.sql 的两档（2026-11-27 review 修）
 *
 * 事故形态（review 指出，不是推测）：测试基座每建一个库就跑一遍 `roles.sql`，而它第 1 段是
 * `ALTER ROLE corum_app … PASSWORD` —— **cluster 级**写 `pg_authid`。并行 worker 撞同一行
 * 是 `XX000 tuple concurrently updated`；更糟的是「跑测试顺手把 dev 服务在用的口令轮换掉」。
 *
 * 修法不是「加锁就行」，而是**口令只在证明不一致时才动**：
 * 探到声明口令已生效 ⇒ 只做 per-database 授权（grants-only）；探不到结论 ⇒ 同样不动；
 * 只有明确 28P01 或角色不存在（42704）才执行完整 roles.sql。
 *
 * 2026-11-27 末轮 review 又收紧了两处（本组末尾四条用例逐条钉住）：
 *   A. 探测判定**只认 28P01** —— 28000（pg_hba 无匹配行 / NOLOGIN / connlimit / 库级
 *      CONNECT 被拒）、42501、网络错误都是「判不了」，当成口令不一致就会去 `ALTER ROLE`；
 *   B. `withRoleGrantsLock` 把 `locked` 交给回调 —— 上面那两条「需要完整 role definition」
 *      的路径在 `locked=false` 时必须 **fail-loud 抛错**（`RoleDefinitionLockError`），
 *      绝不无锁 ALTER；grants-only 丢锁仍可继续（per-database、幂等）。
 */
describe('VF-1 ⑧ corum_app 授权：grants-only 与口令探测', () => {
  // dotenv 幂等（只加载、不覆盖）：让下面的 skipIf 在**收集期**就能读到位；
  // CI 直接注入 env，本机靠 .env.local —— 两条路径都走同一个键。
  loadEnvFiles()
  const appRolePassword = process.env.DATABASE_APP_PASSWORD
  const database = useTestDatabase()
  const maintenanceUrl = (): string => {
    const env = loadTestEnv()
    return withDatabaseName(env.databaseUrl, env.maintenanceDatabase)
  }

  it('renderRolesSql：grants-only 变体不含 cluster 级 CREATE/ALTER ROLE，也不含口令', () => {
    const sentinel = 'sentinel-password-do-not-print'
    const full = renderRolesSql(sentinel)
    expect(full).toContain('ALTER ROLE corum_app')
    expect(full).toContain(sentinel)

    const grantsOnly = renderRolesSql(sentinel, { includeRoleDefinition: false })
    expect(grantsOnly).not.toContain('ALTER ROLE')
    expect(grantsOnly).not.toContain('CREATE ROLE')
    // 口令一个字符都不许留在 grants-only 变体里（它只在 role-definition 段出现）
    expect(grantsOnly).not.toContain(sentinel)
    expect(grantsOnly).not.toContain(APP_ROLE_PASSWORD_PLACEHOLDER)
    // 授权一条都不能少：grants-only 不是「什么都不做」
    expect(grantsOnly).toContain('GRANT CONNECT ON DATABASE')
    expect(grantsOnly).toContain('GRANT USAGE ON SCHEMA public TO corum_app')
    expect(grantsOnly).toContain('REVOKE ALL PRIVILEGES ON TABLE public.audit_logs FROM corum_app')
    expect(grantsOnly).toContain('GRANT SELECT, INSERT ON TABLE public.audit_logs TO corum_app')
  })

  it('stripRoleDefinition：标记段缺失 ⇒ 抛错（不静默降级成「那跑完整 roles.sql」）', () => {
    const full = renderRolesSql('x')
    expect(stripRoleDefinition(full)).not.toContain('ALTER ROLE')
    // 标记被删（有人改 roles.sql 时最容易发生的事）⇒ 必须抛错，而不是「原样执行」
    expect(() => stripRoleDefinition(full.replace(ROLE_DEFINITION_END, ''))).toThrow(
      /role-definition/,
    )
    expect(() => stripRoleDefinition('-- 空脚本')).toThrow(/role-definition/)
  })

  it('口令探测：错口令 ⇒ invalid-password（而不是 ok / unknown）', async () => {
    expect(await probeAppRolePassword([maintenanceUrl()], 'definitely-not-the-declared-pw')).toBe(
      'invalid-password',
    )
  })

  /**
   * 收紧密闭项 A：判定口径（纯函数，不连库）。
   *
   * 把 28000 读成「口令不一致」的具体代价是**去 ALTER ROLE**：新测试库上 `corum_app` 还没有
   * `GRANT CONNECT`（roles.sql 后半段才发）⇒ PG 回 28000 ⇒ 旧实现判定 invalid-password ⇒
   * 无锁改掉 cluster 口令。这就是 review 指出的越权面。
   */
  it('SQLSTATE 分类：只有 28P01 ⇒ invalid-password；28000 / 42501 / 网络一律 unknown', () => {
    expect(INVALID_PASSWORD_SQLSTATE).toBe('28P01')
    expect(probeVerdictForSqlState('28P01')).toBe('invalid-password')
    for (const code of ['28000', '42501', '3D000', '57014', '28P02', undefined]) {
      expect(probeVerdictForSqlState(code)).toBe('unknown')
    }

    // 合成错误形态：drizzle/驱动把 SQLSTATE 包在 cause 上，判据走同一条链
    expect(probeVerdictOfError({ code: '28P01', message: 'password authentication failed' })).toBe(
      'invalid-password',
    )
    expect(probeVerdictOfError({ message: 'Failed query', cause: { code: '28000' } })).toBe('unknown')
    expect(probeVerdictOfError({ code: '42501' })).toBe('unknown')
    // 非 SQLSTATE 的 Node 错误码（长度/字符集不符）绝不能被误认成 28P01
    expect(probeVerdictOfError({ code: 'ECONNREFUSED' })).toBe('unknown')
    expect(probeVerdictOfError(new Error('connect ECONNREFUSED 127.0.0.1:1'))).toBe('unknown')
    expect(probeVerdictOfError(undefined)).toBe('unknown')
  })

  it.skipIf(appRolePassword === undefined)(
    '口令探测：声明口令 ⇒ ok；收敛授权走 grants-only（不写 pg_authid）',
    async () => {
      expect(await probeAppRolePassword([maintenanceUrl()], appRolePassword as string)).toBe('ok')
      if (!database.appRoleEnabled) return
      await expect(
        applyAppRoleGrants({
          databaseUrl: database.ownerUrl,
          appRolePassword: appRolePassword as string,
          maintenanceDatabaseUrl: maintenanceUrl(),
          probeDatabaseUrls: [maintenanceUrl(), database.ownerUrl],
        }),
      ).resolves.toBe('grants-only')
    },
  )

  /**
   * 同一个判据的**真实错误形态**（不是合成对象）：认证通过、但连的库不存在 ⇒ PG 回
   * `3D000 invalid_catalog_name`。这类「连上了但连错/连不上」的错误绝不能被读成
   * 「口令不一致」—— 否则一次笔误的库名就会触发 `ALTER ROLE`。
   */
  it.skipIf(appRolePassword === undefined)(
    '真实非 28P01 错误（3D000 库不存在）⇒ unknown，不是 invalid-password',
    async () => {
      const bogusUrl = withDatabaseName(maintenanceUrl(), 'corum_cloud_no_such_database')
      expect(await probeAppRolePassword([bogusUrl], appRolePassword as string)).toBe('unknown')
    },
  )

  /**
   * `locked=false` 的另一半：**grants-only 允许继续**。
   *
   * 与前面的 fail-loud 用例成对，否则「无锁 ⇒ 一律拒绝」会把测试建库整体卡死
   * （grants 是 per-database、幂等的安全操作，不该因为丢锁就红）。
   */
  it.skipIf(appRolePassword === undefined)(
    '无锁 + 口令一致 ⇒ grants-only 继续（丢锁不影响幂等授权）',
    async () => {
      await expect(
        applyAppRoleGrants({
          databaseUrl: database.ownerUrl,
          appRolePassword: appRolePassword as string,
          maintenanceDatabaseUrl: maintenanceUrl(),
          probeDatabaseUrls: [maintenanceUrl()],
          lockDatabaseUrls: [UNREACHABLE_DATABASE_URL],
        }),
      ).resolves.toBe('grants-only')
    },
  )

  it('advisory lock 的等待上限是有界的（撞锁要报错，不许无限挂住）', () => {
    expect(ROLE_LOCK_STATEMENT_TIMEOUT_MS).toBeGreaterThan(0)
    expect(ROLE_LOCK_STATEMENT_TIMEOUT_MS).toBeLessThanOrEqual(120_000)
  })

  /**
   * 收紧密闭项 B（前半）：`locked` 是**回调收到的事实**，不是一条日志。
   *
   * 期望的语义只有两种，缺一不可：
   *  · 拿到锁 ⇒ `locked=true`（后面可以放行完整 roles.sql）；
   *  · 两处都取不到锁 ⇒ 回调**照常执行**但收到 `locked=false`，由回调自己决定继续/拒绝。
   */
  it('withRoleGrantsLock：把 locked 交给回调（取不到锁 ⇒ false，且回调照跑）', async () => {
    const seen: boolean[] = []
    const ran = await withRoleGrantsLock(
      // 唯一的锁候选指向连不上的地址 ⇒ 这就是「两处都取不到锁」的现场
      { databaseUrl: UNREACHABLE_DATABASE_URL, lockDatabaseUrls: [UNREACHABLE_DATABASE_URL] },
      async (locked) => {
        seen.push(locked)
        return 'ran'
      },
    )
    expect(ran).toBe('ran')
    expect(seen).toEqual([false])

    // 反向：维护库能连 ⇒ locked=true（同一个回调拿到真正的事实）
    const lockedValue = await withRoleGrantsLock(
      { databaseUrl: database.ownerUrl, maintenanceDatabaseUrl: maintenanceUrl() },
      async (locked) => locked,
    )
    expect(lockedValue).toBe(true)
  })

  /**
   * 收紧密闭项 B（后半）：**无锁 + 需要完整 role definition ⇒ fail-loud**。
   *
   * 这里用真 PG 造出 `invalid-password`（声明口令与 cluster 里的不一致），同时把锁候选指向
   * 连不上的地址强制 `locked=false`。期望：抛 `RoleDefinitionLockError`，
   * 并且**一句 `ALTER ROLE` 都没发出去** —— 所以下面再用同一个错口令探一次，
   * 结论必须仍是 invalid-password（若真跑过完整 roles.sql，cluster 口令会被改成它 ⇒ 变 ok）。
   */
  it('无锁 + 28P01 ⇒ RoleDefinitionLockError（绝不无锁 ALTER ROLE）', async () => {
    const logs: string[] = []
    const wrongPassword = 'definitely-not-the-declared-pw'
    await expect(
      applyAppRoleGrants({
        databaseUrl: database.ownerUrl,
        appRolePassword: wrongPassword,
        maintenanceDatabaseUrl: maintenanceUrl(),
        probeDatabaseUrls: [maintenanceUrl()],
        lockDatabaseUrls: [UNREACHABLE_DATABASE_URL],
        log: (message) => logs.push(message),
      }),
    ).rejects.toThrow(RoleDefinitionLockError)

    // 它拒绝了、并且是在执行前拒绝的（日志里没有「执行完整 roles.sql」那条）
    expect(logs.join('\n')).not.toContain('执行完整 roles.sql 收敛口令')
    expect(logs.join('\n')).toContain('locked=false')

    // 反面证明：cluster 口令没被改（否则这个错口令就成了声明值 ⇒ 探测变 ok）
    expect(await probeAppRolePassword([maintenanceUrl()], wrongPassword)).toBe('invalid-password')
  })
})
