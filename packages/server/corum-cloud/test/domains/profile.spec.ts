import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { eq } from 'drizzle-orm'

import { afterAll, describe, expect, it } from 'vitest'

import {
  CLOUD_ERROR_LAST_LOGIN_METHOD,
  LOCALE_MAX_LENGTH,
  PUBLISHER_NAME_MAX_LENGTH,
} from '@corum/corum-cloud-contract'

import type { CorumCloudDb } from '../../src/db/client.js'
import { users, userIdentities } from '../../src/db/schema.js'
import { updateMe } from '../../src/domains/profile/me.js'
import {
  IDENTITY_AUDIT_ACTIONS,
  IDENTITY_ERROR_CODES,
} from '../../src/domains/profile/identities.js'
import {
  checkPluginName,
  checkReservedName,
  NEVER_PUBLISH,
  OFFICIAL_SCOPE,
} from '../../src/domains/shared/reserved-names.js'
import { ApiError } from '../../src/http/errors.js'
import { LocalStorage } from '../../src/storage/index.js'
import {
  API,
  auditRows,
  bearer,
  loginAccount,
  registerAndVerify,
  useAuthHarness,
} from '../auth/support.js'
import { FAKE_IP, useTestApp } from '../helpers/app.js'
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

  it('⑥ 契约上限：publisherName >100 / locale >50 ⇒ 400（契约层拦下）；边界值放行', async () => {
    const user = await signUp()

    const tooLongPublisher = await harness.api.patch(
      `${API}/me`,
      { publisherName: 'p'.repeat(PUBLISHER_NAME_MAX_LENGTH + 1) },
      { headers: user.headers },
    )
    expect(tooLongPublisher.statusCode).toBe(400)
    expect(tooLongPublisher.json<{ error: { code: string } }>().error.code).toBe('validation_failed')

    const tooLongLocale = await harness.api.patch(
      `${API}/me`,
      { locale: 'l'.repeat(LOCALE_MAX_LENGTH + 1) },
      { headers: user.headers },
    )
    expect(tooLongLocale.statusCode).toBe(400)

    // 边界值本身必须放行（上限不是「小于」）
    const atLimit = await harness.api.patch(
      `${API}/me`,
      { publisherName: 'a'.repeat(PUBLISHER_NAME_MAX_LENGTH), locale: 'x'.repeat(LOCALE_MAX_LENGTH) },
      { headers: user.headers },
    )
    expect(atLimit.statusCode).toBe(200)
    const body = atLimit.json<{ publisherName: string; locale: string }>()
    expect(body.publisherName).toHaveLength(PUBLISHER_NAME_MAX_LENGTH)
    expect(body.locale).toHaveLength(LOCALE_MAX_LENGTH)
  })

  it('⑦ 唯一约束冲突沿 cause 链识别（drizzle 把 23505 包在 cause 里的真实形态）⇒ 409 publisher_taken', async () => {
    const user = await signUp()

    // 判据不是「手写一个带 code 的裸对象能过」（那是假绿：真实链路上 drizzle 抛的是
    // `DrizzleQueryError`，SQLSTATE 在 `cause` 里）。这里直接造那个形态：
    // 外层错误没有 `code`，`cause.code === '23505'`。
    const wrapped = Object.assign(new Error('Failed query: update "users" …'), {
      cause: { code: '23505', constraint_name: 'users_publisher_name_unique' },
    })

    // 只在 `update().set().where().returning()` 那一跳抛错，其余（select 等）照常用真库
    const racingDb = new Proxy(harness.database.db, {
      get(target, property, receiver) {
        if (property !== 'update') return Reflect.get(target, property, receiver)
        return () => ({
          set: () => ({
            where: () => ({
              returning: async (): Promise<never> => {
                throw wrapped
              },
            }),
          }),
        })
      },
    }) as CorumCloudDb

    const error = await updateMe(
      {
        db: racingDb,
        webBaseUrl: 'http://profile.test',
        clock: harness.services.clock,
      },
      user.userId,
      { publisherName: uniqueName('RacePublisher') },
    ).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).statusCode).toBe(409)
    expect((error as ApiError).code).toBe('publisher_taken')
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
 * PROF‑2 · `POST /api/v1/me/avatar`（B‑c）+ 头像静态读面（`GET /avatars/*`）。
 *
 * 这一组的**判据是「跟着 URL 走一遍」**，不是「返回了一个字符串」：
 *  · ① 上传 ≤2MiB 的 png ⇒ 200 + `avatarUrl`；
 *  · ② **拿这个 `avatarUrl` 去 GET** ⇒ 200、字节与上传的完全一致、`Cache-Control: immutable`
 *       （上一版 URL 里多了一段 `/avatars/avatars/…`，上传 200 而这条 GET 是 404 —— 只有
 *       真的走一遍才会红）；
 *  · ③ 非白名单媒体类型（按 magic bytes 判）⇒ 415；
 *  · ④ 换头像 ⇒ 旧键被删（旧 URL 404）；
 *  · ⑤ 限流接线：上传走 `upload` 桶（ip + account 双维），静态读面走 `search` 桶（按 IP）。
 *
 * 存储注入**临时目录**的 `LocalStorage`（`useTestApp({ storage })`，`buildApp` 的唯一注入口）：
 * 不写进包的 `var/storage`（那是 dev 的落盘点，用例不该在那里留残渣）。
 */
describe('PROF‑2 · 头像上传与静态读面（B‑c，真存储 + 真 URL）', () => {
  const database = useTestDatabase()
  const avatarRoot = mkdtempSync(join(tmpdir(), 'corum-avatar-'))
  const storage = new LocalStorage(avatarRoot)
  const api = useTestApp({ database, storage })

  afterAll(() => {
    rmSync(avatarRoot, { recursive: true, force: true })
  })

  /** PNG 签名 + 一段可辨认的负载（≥12 字节才会被 `sniffImageType` 判定）。 */
  function pngBytes(tag: string): Buffer {
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from(`corum-avatar-${tag}`, 'utf8'),
      Buffer.alloc(32, 0x01),
    ])
  }

  const BOUNDARY = 'corumAvatarTestBoundary'

  /** 单文件 `multipart/form-data` 体（与 `parseMultipart()` 的子集对齐）。 */
  function multipartPayload(data: Buffer, contentType = 'image/png'): Buffer {
    return Buffer.concat([
      Buffer.from(
        `--${BOUNDARY}\r\n` +
          `Content-Disposition: form-data; name="avatar"; filename="avatar.png"\r\n` +
          `Content-Type: ${contentType}\r\n\r\n`,
        'latin1',
      ),
      data,
      Buffer.from(`\r\n--${BOUNDARY}--\r\n`, 'latin1'),
    ])
  }

  /** 建一个用户并签一枚真 Bearer token（Bearer 链路本身由 PROF‑1 用真登录覆盖）。 */
  async function makeUserWithToken(): Promise<{ userId: string; headers: Record<string, string> }> {
    const user = await createFactory(database.db).user()
    // 真 token 走生产装配的 token 服务（不是伪造 actor）——`fakeAuth` 全程关闭
    const signed = await api.app.auth.tokens.sign({
      userId: user.id,
      role: 'user',
      deviceId: randomUUID(),
    })
    return { userId: user.id, headers: bearer(signed.token) }
  }

  async function upload(
    headers: Record<string, string>,
    data: Buffer,
    options: { contentType?: string; remoteAddress?: string } = {},
  ): Promise<Awaited<ReturnType<typeof api.post>>> {
    return api.post(`${API}/me/avatar`, multipartPayload(data, options.contentType), {
      headers: { ...headers, 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      ...(options.remoteAddress === undefined ? {} : { remoteAddress: options.remoteAddress }),
    })
  }

  /** `avatarUrl` ⇒ 可以喂给 `inject` 的路径（只取 pathname，主机名与端口不参与判据）。 */
  function pathOf(avatarUrl: string): string {
    return new URL(avatarUrl).pathname
  }

  it('① 上传 ⇒ 200 + avatarUrl；② 跟着这个 URL GET ⇒ 200 且字节完全一致', async () => {
    const { userId, headers } = await makeUserWithToken()
    const bytes = pngBytes('roundtrip')

    const res = await upload(headers, bytes)
    expect(res.statusCode).toBe(200)
    const { avatarUrl } = res.json<{ avatarUrl: string }>()

    // 旧 bug 的判据：键本身已含 `avatars/`，URL 里不许再出现第二段
    expect(avatarUrl).not.toContain('/avatars/avatars/')
    // 形状：`<base>/avatars/<userId>/<sha256>.png`
    expect(pathOf(avatarUrl)).toMatch(
      new RegExp(`^/avatars/${userId}/[0-9a-f]{64}\\.png$`),
    )

    const got = await api.get(pathOf(avatarUrl))
    expect(got.statusCode).toBe(200)
    expect(got.headers['content-type']).toBe('image/png')
    expect(got.headers['x-content-type-options']).toBe('nosniff')
    expect(String(got.headers['cache-control'])).toContain('immutable')
    // 关键判据：**逐字节一致**（不是「有个 200」）
    expect(Buffer.from(got.rawPayload).equals(bytes)).toBe(true)

    // `GET /me` 的 avatarUrl 必须是同一份投影（同一个键、同一个 URL）
    const me = await api.get(`${API}/me`, { headers })
    expect(me.statusCode).toBe(200)
    expect(me.json<{ avatarUrl: string }>().avatarUrl).toBe(avatarUrl)
  })

  it('③ 非白名单媒体类型（按 magic bytes 判，不看声明的 Content-Type）⇒ 415', async () => {
    const { headers } = await makeUserWithToken()
    // 内容是 SVG/HTML 之类，但**声明**成 image/png：判据只看前 12 字节
    const disguised = Buffer.from('<svg onload="alert(1)"></svg>'.padEnd(64, ' '), 'utf8')

    const res = await upload(headers, disguised, { contentType: 'image/png' })
    expect(res.statusCode).toBe(415)
    expect(res.json<{ error: { code: string } }>().error.code).toBe('unsupported_media_type')
  })

  it('④ 换头像 ⇒ 旧键被删（旧 URL 404），新 URL 仍逐字节一致', async () => {
    const { headers } = await makeUserWithToken()
    const first = pngBytes('first')
    const second = pngBytes('second')

    const firstRes = await upload(headers, first)
    expect(firstRes.statusCode).toBe(200)
    const firstUrl = firstRes.json<{ avatarUrl: string }>().avatarUrl

    const secondRes = await upload(headers, second)
    expect(secondRes.statusCode).toBe(200)
    const secondUrl = secondRes.json<{ avatarUrl: string }>().avatarUrl
    expect(secondUrl).not.toBe(firstUrl)

    expect((await api.get(pathOf(firstUrl))).statusCode).toBe(404)
    const stillThere = await api.get(pathOf(secondUrl))
    expect(stillThere.statusCode).toBe(200)
    expect(Buffer.from(stillThere.rawPayload).equals(second)).toBe(true)
  })

  it('⑤ 限流接线：上传按 `upload` 桶（ip + account 双维）计数，超限 ⇒ 429 + Retry-After', async () => {
    const { userId, headers } = await makeUserWithToken()
    const limiter = api.app.auth.rateLimiter
    limiter.reset()

    // 用同一把键把配额预先打满（判据是「路由真的接了这个桶」，不必真发 20 个请求）
    const limit = limiter.limits.buckets.upload.limit
    for (let i = 0; i < limit; i += 1) {
      limiter.consume('upload', { ip: FAKE_IP, account: userId })
    }

    const blocked = await upload(headers, pngBytes('limited'))
    expect(blocked.statusCode).toBe(429)
    const body = blocked.json<{ error: { code: string; details?: Record<string, unknown> } }>()
    expect(body.error.code).toBe('rate_limited')
    expect(body.error.details?.bucket).toBe('upload')
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0)

    // 换一个账户、同一个 IP ⇒ 仍被 **IP 维**拦（双维里那把更粗的锁）
    const other = await makeUserWithToken()
    const otherBlocked = await upload(other.headers, pngBytes('limited-other'))
    expect(otherBlocked.statusCode).toBe(429)

    limiter.reset()
  })

  it('⑥ 静态读面按 IP 走 `search` 桶（匿名可达的读面也要有天花板）⇒ 超限 429', async () => {
    const { headers } = await makeUserWithToken()
    const limiter = api.app.auth.rateLimiter
    limiter.reset()

    const uploaded = await upload(headers, pngBytes('searchbucket'))
    expect(uploaded.statusCode).toBe(200)
    const avatarPath = pathOf(uploaded.json<{ avatarUrl: string }>().avatarUrl)

    // 先确认这条 URL 本身是通的（否则 429 会是「路都不通」的假象）
    expect((await api.get(avatarPath, { remoteAddress: FAKE_IP })).statusCode).toBe(200)

    const limit = limiter.limits.buckets.search.limit
    for (let i = 0; i < limit; i += 1) limiter.consume('search', { ip: FAKE_IP })

    const blocked = await api.get(avatarPath, { remoteAddress: FAKE_IP })
    expect(blocked.statusCode).toBe(429)
    expect(
      blocked.json<{ error: { details?: Record<string, unknown> } }>().error.details?.bucket,
    ).toBe('search')

    // 另一个 IP 不受影响（IP 维的语义）
    expect((await api.get(avatarPath, { remoteAddress: '198.51.100.77' })).statusCode).toBe(200)

    limiter.reset()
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

/**
 * **PROF‑3 · 已绑身份与解绑约束（B‑d / B‑e）** 的回归用例。
 *
 * P0 的真实能力面：登录方式只有邮箱密码与 device-code，**没有 OAuth**（AUTH‑5 随 E‑2 移
 * P1‑16）⇒ `user_identities` 恒为空。因此本组钉的是**端点存在性 + 空态 + 约束判定 + 审计**
 * 这四件事（step-03 PROF‑3⑤ 的口径）：
 *  · `GET /me/identities` ⇒ `200` + `[]`（裸数组，与 A‑g 同形态）；
 *  · 未绑定的 provider ⇒ `404 identity_not_found`（**不写审计**）；
 *  · 解绑后无任何可用登录方式 ⇒ `409 last_login_method`（**不删行、不写审计**）；
 *  · 有密码时的真实解绑 ⇒ `204` + 行已删 + `audit_logs(identity.unlinked)` 恰好一条。
 *
 * 「解绑后该 provider 不能再登录」属 P1‑16（P0 没有 provider 登录面），不在本组伪造。
 */
describe('PROF‑3 · B‑d/B‑e 已绑身份与解绑约束', () => {
  const harness = useAuthHarness()

  /** 注册 + 验证 + 登录（真 token）；返回账户与 header。 */
  async function signUp(): Promise<{
    userId: string
    email: string
    headers: Record<string, string>
  }> {
    const account = await registerAndVerify(harness)
    const session = await loginAccount(harness, {
      email: account.email,
      password: account.password,
    })
    return { userId: account.userId, email: account.email, headers: bearer(session.accessToken) }
  }

  /** 直接造一条身份行（P0 没有绑定端点；P1‑16 接上真实 provider 后这段变成历史）。 */
  async function linkIdentity(userId: string, provider: 'github' | 'google'): Promise<string> {
    const rows = await harness.database.db
      .insert(userIdentities)
      .values({
        userId,
        provider,
        providerUserId: uniqueName(`provider-user`),
        providerEmail: `${uniqueName('provider')}@${TEST_EMAIL_DOMAIN}`,
      })
      .returning({ id: userIdentities.id })
    const id = rows[0]?.id
    if (id === undefined) throw new Error('造 user_identities 失败')
    return id
  }

  async function identityCount(userId: string): Promise<number> {
    const rows = await harness.database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.user_identities where user_id = $1::uuid',
      [userId],
    )
    return rows[0]?.n ?? 0
  }

  it('① GET /me/identities 在 P0 空态下是 200 + []（端点存在，形状是裸数组）', async () => {
    const user = await signUp()
    const res = await harness.api.get(`${API}/me/identities`, { headers: user.headers })
    expect(res.statusCode).toBe(200)
    // 裸数组（不是 `{identities:[…]}`）—— 与 A‑g 同形态，客户端不需要两层解包
    expect(res.json<unknown>()).toEqual([])
  })

  it('① 有身份时按 provider/邮箱/时间出参（B‑d 全字段）', async () => {
    const user = await signUp()
    await linkIdentity(user.userId, 'github')
    const res = await harness.api.get(`${API}/me/identities`, { headers: user.headers })
    expect(res.statusCode).toBe(200)
    const list = res.json<Array<{ provider: string; providerEmail: string; linkedAt: string }>>()
    expect(list).toHaveLength(1)
    expect(list[0]?.provider).toBe('github')
    expect(list[0]?.providerEmail).toMatch(new RegExp(`@${TEST_EMAIL_DOMAIN}$`))
    // ISO‑8601 UTC 毫秒（wire 时间戳唯一写法）
    expect(new Date(String(list[0]?.linkedAt)).toISOString()).toBe(list[0]?.linkedAt)
  })

  it('② 未绑定的 provider ⇒ 404 identity_not_found，且不写审计', async () => {
    const user = await signUp()
    const res = await harness.api.del(`${API}/me/identities/github`, { headers: user.headers })
    expect(res.statusCode).toBe(404)
    expect(res.json<{ error: { code: string } }>().error.code).toBe(
      IDENTITY_ERROR_CODES.identityNotFound,
    )
    expect(await auditRows(harness, IDENTITY_AUDIT_ACTIONS.unlinked, { userId: user.userId })).toHaveLength(0)
  })

  it('② 无密码账户解绑唯一身份 ⇒ 409 last_login_method（不删行、不写审计）', async () => {
    const user = await signUp()
    await linkIdentity(user.userId, 'github')
    // 模拟 OAuth-only 账户：把口令清空（access token 仍然有效 —— Bearer 守卫不看 password_hash）
    await harness.database.db
      .update(users)
      .set({ passwordHash: null })
      .where(eq(users.id, user.userId))

    const res = await harness.api.del(`${API}/me/identities/github`, { headers: user.headers })
    expect(res.statusCode).toBe(409)
    expect(res.json<{ error: { code: string } }>().error.code).toBe(
      CLOUD_ERROR_LAST_LOGIN_METHOD,
    )
    // 拒绝分支：一行都没删、一条审计都没写
    expect(await identityCount(user.userId)).toBe(1)
    expect(await auditRows(harness, IDENTITY_AUDIT_ACTIONS.unlinked, { userId: user.userId })).toHaveLength(0)
  })

  it('④ 有密码账户解绑 ⇒ 204 + 行已删 + 审计恰好一条（只记 provider，不记 provider 用户 id）', async () => {
    const user = await signUp()
    await linkIdentity(user.userId, 'github')
    await linkIdentity(user.userId, 'google')

    const res = await harness.api.del(`${API}/me/identities/github`, { headers: user.headers })
    expect(res.statusCode).toBe(204)
    expect(await identityCount(user.userId)).toBe(1)

    const audit = await auditRows(harness, IDENTITY_AUDIT_ACTIONS.unlinked, { userId: user.userId })
    expect(audit).toHaveLength(1)
    expect(audit[0]?.metadata?.provider).toBe('github')
    // provider 侧标识是 PII ⇒ 审计里不能出现
    expect(JSON.stringify(audit[0]?.metadata)).not.toContain('providerUserId')

    // 剩下的那个身份不受影响（解绑是单条的，不是「清空全部」）
    const list = (
      await harness.api.get(`${API}/me/identities`, { headers: user.headers })
    ).json<Array<{ provider: string }>>()
    expect(list.map((row) => row.provider)).toEqual(['google'])
  })

  it('鉴权与入参：无 token ⇒ 401；未知 provider ⇒ 400（契约枚举挡在前面）', async () => {
    const user = await signUp()
    expect((await harness.api.get(`${API}/me/identities`)).statusCode).toBe(401)
    expect((await harness.api.del(`${API}/me/identities/github`)).statusCode).toBe(401)

    const unknown = await harness.api.del(`${API}/me/identities/facebook`, {
      headers: user.headers,
    })
    expect(unknown.statusCode).toBe(400)
    expect(unknown.json<{ error: { code: string } }>().error.code).toBe('validation_failed')
  })
})
