import { randomUUID } from 'node:crypto'

import { beforeEach, describe, expect, it } from 'vitest'

import { versionStatusResponseSchema } from '@corum/corum-cloud-contract'

import { VERSION_STATUS_ERROR_CODES } from '../../src/domains/market/version-status.js'
import { STATE_MACHINE_ERROR_CODES } from '../../src/domains/market/state-machine.js'
import { DEFAULT_RATE_LIMITS } from '../../src/http/rate-limit.js'
import { API, bearer } from '../auth/support.js'
import { useTestApp } from '../helpers/app.js'
import { useTestDatabase } from '../helpers/db.js'
import { createFactory, uniqueName } from '../helpers/factory.js'

/**
 * **MK‑4 用例（HTTP 面）：M‑c `PATCH /plugins/:name/versions/:version/status`**
 * （`steps/step-04-market-core.md` MK‑4③④⑤，`reference/api.md` §5.4 M‑c）。
 *
 * 六组判据：
 *  ① **submit**：`draft → submitted` ⇒ `200 {auditStatus:'submitted'}`，`submitted_at` 落库，
 *     审计行写一条（`market.version_status_changed`，`metadata.actorKind='author'`）；
 *  ② **yank**：`approved → yanked` ⇒ `200 {auditStatus:'yanked'}`，**同事务**把
 *     `plugins.latest_approved_version` 重算成剩余 approved 版本里 semver 最大者，一个不剩 ⇒ `NULL`；
 *  ③ **非 owner ⇒ `403 not_owner`**，且状态列/审计**一行都没动**；
 *  ④ **非法迁移 ⇒ `409`**（`draft → yanked`、`rejected → submitted`、`yanked → yanked`），
 *     且状态列与审计行都没动 —— 判据由 ADM‑1a 的迁移表给出，端点不自己判；
 *  ⑤ `401`（无/坏 token）、`404`（插件不存在 / 版本不存在）、`400`（`action` 不在枚举里）；
 *  ⑥ 限流走 **`upload` 桶（ip + account）**：超限 ⇒ `429` + `details.bucket='upload'`。
 *
 * 全部实跑：真 PostgreSQL（隔离库）+ 真 Bearer 令牌（`app.auth.tokens.sign()`）+
 * **生产接线**（`buildApp()` 里注册的 M‑c，用例不再重复注册 —— 重复注册会撞
 * `Method 'PATCH' already declared for route …`，那条报错本身就是「接线在」的旁证）。
 */

const database = useTestDatabase()
const api = useTestApp({ database })

/** 造一个用户并签一枚**真** token（`fakeAuth` 全程关闭）。 */
async function userWithToken(role: 'user' | 'admin' = 'user'): Promise<{
  userId: string
  headers: Record<string, string>
}> {
  const user = await createFactory(database.db).user({ role })
  const signed = await api.app.auth.tokens.sign({
    userId: user.id,
    role,
    deviceId: randomUUID(),
  })
  return { userId: user.id, headers: bearer(signed.token) }
}

/** `@scope/name` 的路径段必须编码（`/` 会被当成路径分隔符）。 */
function statusUrl(name: string, version: string): string {
  return `${API}/plugins/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}/status`
}

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> | undefined }
}

/** 状态码 + 错误码断言（每个「被拒」用例都要同时看这两个）。 */
function expectError(
  res: { statusCode: number; json: <T>() => T },
  status: number,
  code: string,
): ErrorBody {
  expect(res.statusCode).toBe(status)
  const body = res.json<ErrorBody>()
  expect(body.error.code).toBe(code)
  return body
}

/**
 * 直接读物理行（断言用真值，不信接口回显）。
 *
 * 时间列在 `unsafe()` 里交回来是**字符串**（只有 drizzle 的列类型声明才解析成 `Date`，
 * 见 `state-machine.spec.ts` 的同一条注释）⇒ 这里的类型是 `unknown`，断言只判空/非空。
 */
async function versionRow(pluginId: string, version: string): Promise<{
  audit_status: string
  submitted_at: unknown
  reviewed_at: unknown
}> {
  const rows = await database.sql.unsafe<
    Array<{ audit_status: string; submitted_at: unknown; reviewed_at: unknown }>
  >(
    'select audit_status, submitted_at, reviewed_at from public.plugin_versions where plugin_id = $1 and version = $2',
    [pluginId, version],
  )
  const row = rows[0]
  if (row === undefined) throw new Error(`version row 不存在：${pluginId}@${version}`)
  return row
}

/** 读插件级的 `latest_approved_version`。 */
async function latestApprovedOf(pluginId: string): Promise<string | null> {
  const rows = await database.sql.unsafe<Array<{ latest_approved_version: string | null }>>(
    'select latest_approved_version from public.plugins where id = $1',
    [pluginId],
  )
  return rows[0]?.latest_approved_version ?? null
}

/** 该版本名下的审计行（`market.version_status_changed`）。 */
async function transitionsFor(versionId: string): Promise<
  Array<{ action: string; metadata: Record<string, unknown> | null; ip_hash: unknown }>
> {
  return database.sql.unsafe(
    "select action, metadata, ip_hash from public.audit_logs where target_type = 'plugin_version' and target_id = $1 order by id",
    [versionId],
  )
}

describe('MK‑4 · M‑c 版本状态迁移端点（真库 + 真 Bearer + 生产接线）', () => {
  // 限流桶是**进程内共享**的（`app.auth.rateLimiter`）：本文件用例密集打 `upload` 桶，
  // 不清零会把自己卡成 429。限流本身的判据由本文件最后一个用例单独负责。
  beforeEach(() => {
    api.app.auth.rateLimiter.reset()
  })

  // ─────────────────────── ① submit ───────────────────────

  it('① 作者 submit：draft → submitted ⇒ 200 {auditStatus}，submitted_at 落库、审计写一条', async () => {
    const owner = await userWithToken()
    const factory = createFactory(database.db)
    const name = `@corum-test/${uniqueName('submit')}`
    const plugin = await factory.plugin({ ownerUserId: owner.userId, name })
    const version = await factory.pluginVersion(plugin, { version: '1.0.0', auditStatus: 'draft' })

    const res = await api.patch(
      statusUrl(name, '1.0.0'),
      { action: 'submit' },
      { headers: owner.headers },
    )
    expect(res.statusCode).toBe(200)
    // 出参过契约 schema（形状漂移在这里就是红）
    expect(versionStatusResponseSchema.parse(res.json())).toEqual({ auditStatus: 'submitted' })

    const row = await versionRow(plugin.id, '1.0.0')
    expect(row.audit_status).toBe('submitted')
    expect(row.submitted_at).not.toBeNull()
    // submit 不该伪造审核时间/审核人
    expect(row.reviewed_at).toBeNull()

    const audits = await transitionsFor(version.id)
    expect(audits.length).toBe(1)
    expect(audits[0]?.action).toBe('market.version_status_changed')
    expect(audits[0]?.metadata).toMatchObject({
      from: 'draft',
      to: 'submitted',
      actorKind: 'author',
      pluginId: plugin.id,
    })
    // 审计里只有 HMAC（F‑12c），没有明文 IP
    expect(audits[0]?.ip_hash).not.toBeNull()

    // submit 不改变可见集合 ⇒ 插件级冗余列不该被动（本来就是 null）
    expect(await latestApprovedOf(plugin.id)).toBeNull()
  })

  // ─────────────────────── ② yank ───────────────────────

  it('② 作者 yank：approved → yanked ⇒ 200，latest_approved_version 重算为剩余 approved 的 semver 最大者', async () => {
    const owner = await userWithToken()
    const factory = createFactory(database.db)
    const name = `@corum-test/${uniqueName('yank')}`
    const plugin = await factory.plugin({
      ownerUserId: owner.userId,
      name,
      latestApprovedVersion: '2.0.0',
    })
    await factory.pluginVersion(plugin, { version: '1.0.0', auditStatus: 'approved' })
    await factory.pluginVersion(plugin, { version: '2.0.0', auditStatus: 'approved' })
    // 非 approved 的版本不参与重算（1.10.0 是 draft：它比 1.0.0 大但不可安装）
    await factory.pluginVersion(plugin, { version: '1.10.0', auditStatus: 'draft' })

    const res = await api.patch(
      statusUrl(name, '2.0.0'),
      { action: 'yank' },
      { headers: owner.headers },
    )
    expect(res.statusCode).toBe(200)
    expect(versionStatusResponseSchema.parse(res.json())).toEqual({ auditStatus: 'yanked' })
    expect((await versionRow(plugin.id, '2.0.0')).audit_status).toBe('yanked')

    // 重算：剩下 approved 的只有 1.0.0 ⇒ 冗余列跟着变（同事务）
    expect(await latestApprovedOf(plugin.id)).toBe('1.0.0')

    // 再 yank 掉最后一个 approved ⇒ 重算成 NULL（不是保留旧值）
    const second = await api.patch(
      statusUrl(name, '1.0.0'),
      { action: 'yank' },
      { headers: owner.headers },
    )
    expect(second.statusCode).toBe(200)
    expect(await latestApprovedOf(plugin.id)).toBeNull()
  })

  // ─────────────────────── ③ 非 owner ───────────────────────

  it('③ 非 owner yank/submit ⇒ 403 not_owner，且状态列与审计都没动', async () => {
    const owner = await userWithToken()
    const stranger = await userWithToken()
    const factory = createFactory(database.db)
    const name = `@corum-test/${uniqueName('notowner')}`
    const plugin = await factory.plugin({ ownerUserId: owner.userId, name })
    const version = await factory.pluginVersion(plugin, {
      version: '3.0.0',
      auditStatus: 'approved',
    })

    for (const action of ['yank', 'submit'] as const) {
      const res = await api.patch(statusUrl(name, '3.0.0'), { action }, { headers: stranger.headers })
      const body = expectError(res, 403, VERSION_STATUS_ERROR_CODES.notOwner)
      expect(body.error.details).toMatchObject({ name, pluginId: plugin.id })
    }

    expect((await versionRow(plugin.id, '3.0.0')).audit_status).toBe('approved')
    expect(await transitionsFor(version.id)).toEqual([])
  })

  // ─────────────────────── ④ 非法迁移 ───────────────────────

  it('④ 非法迁移 ⇒ 409 invalid_status_transition（判据来自 ADM‑1a 的迁移表，端点不自己判）', async () => {
    const owner = await userWithToken()
    const factory = createFactory(database.db)
    const name = `@corum-test/${uniqueName('illegal')}`
    const plugin = await factory.plugin({ ownerUserId: owner.userId, name })

    /** 造一个指定状态的版本 + 尝试一次迁移，返回错误信封。 */
    async function attempt(
      from: 'draft' | 'submitted' | 'reviewing' | 'approved' | 'rejected' | 'yanked',
      version: string,
      action: 'submit' | 'yank',
    ): Promise<ErrorBody> {
      await factory.pluginVersion(plugin, { version, auditStatus: from })
      const res = await api.patch(statusUrl(name, version), { action }, { headers: owner.headers })
      return expectError(res, 409, STATE_MACHINE_ERROR_CODES.invalidTransition)
    }

    // draft 不能直接下架（没有这条边）
    const draftYank = await attempt('draft', '1.0.0', 'yank')
    expect(draftYank.error.details).toMatchObject({ from: 'draft', to: 'yanked' })
    // rejected 是终点：再 submit 也不行（rejected → submitted 文档未定义，保守拒绝）
    const rejectedSubmit = await attempt('rejected', '1.0.1', 'submit')
    expect(rejectedSubmit.error.details).toMatchObject({ from: 'rejected', to: 'submitted' })
    // approved 不能被「再 submit」（没有 approved → submitted 这条边）
    await attempt('approved', '1.0.2', 'submit')
    // yanked 是终态：重复 yank 不是迁移（同状态 ⇒ same_status，也是 409）
    const yankedAgain = await attempt('yanked', '1.0.3', 'yank')
    expect(yankedAgain.error.details).toMatchObject({ reason: 'same_status' })
    // submitted 不能自己 yank（提交后要等审核 / 或走撤回 → rejected）
    await attempt('submitted', '1.0.4', 'yank')
    // reviewing 只能由审核员判通过/驳回
    await attempt('reviewing', '1.0.5', 'yank')

    // 一条都没被改写（每行仍是它原来的状态），且**没有审计行**（非法迁移是零写入路径）
    const expected: ReadonlyArray<[string, string]> = [
      ['1.0.0', 'draft'],
      ['1.0.1', 'rejected'],
      ['1.0.2', 'approved'],
      ['1.0.3', 'yanked'],
      ['1.0.4', 'submitted'],
      ['1.0.5', 'reviewing'],
    ]
    for (const [version, from] of expected) {
      expect((await versionRow(plugin.id, version)).audit_status, version).toBe(from)
    }
    const rows = await database.sql.unsafe<Array<{ n: number }>>(
      `select count(*)::int as n from public.audit_logs
         where target_type = 'plugin_version'
           and metadata->>'pluginId' = $1`,
      [plugin.id],
    )
    expect(rows[0]?.n).toBe(0)
  })

  // ─────────────────────── ⑤ 鉴权与入参 ───────────────────────

  it('⑤ 无 token ⇒ 401；未知 action ⇒ 400；未知插件/版本 ⇒ 404（owner 合格时）', async () => {
    const owner = await userWithToken()
    const factory = createFactory(database.db)
    const name = `@corum-test/${uniqueName('guards')}`
    const plugin = await factory.plugin({ ownerUserId: owner.userId, name })
    await factory.pluginVersion(plugin, { version: '1.0.0', auditStatus: 'draft' })

    // 无 Authorization：bearerGuard 直接 401（不落到业务层）
    expectError(
      await api.patch(statusUrl(name, '1.0.0'), { action: 'submit' }),
      401,
      'unauthorized',
    )

    // action 不在枚举里 ⇒ zod 校验 400（不是 409）
    const invalid = await api.patch(
      statusUrl(name, '1.0.0'),
      { action: 'approve' },
      { headers: owner.headers },
    )
    expect(invalid.statusCode).toBe(400)

    // 插件不存在 ⇒ 404（信封是统一的 not_found）
    expectError(
      await api.patch(statusUrl('@corum-test/ghost-never-exists', '1.0.0'), { action: 'submit' }, { headers: owner.headers }),
      404,
      'not_found',
    )

    // 版本不存在 ⇒ 404 version_not_found（与「插件不存在」用不同的域码，客户端能分开处理）
    expectError(
      await api.patch(statusUrl(name, '9.9.9'), { action: 'submit' }, { headers: owner.headers }),
      404,
      STATE_MACHINE_ERROR_CODES.versionNotFound,
    )
  })

  // ─────────────────────── ⑥ 限流 ───────────────────────

  it('⑥ 限流走 upload 桶（ip + account）：超限 ⇒ 429，details.bucket=upload', async () => {
    const owner = await userWithToken()
    const factory = createFactory(database.db)
    const name = `@corum-test/${uniqueName('ratelimit')}`
    const plugin = await factory.plugin({ ownerUserId: owner.userId, name })
    await factory.pluginVersion(plugin, { version: '1.0.0', auditStatus: 'draft' })

    const limit = DEFAULT_RATE_LIMITS.buckets.upload.limit
    // 阈值内的请求都过限流这一关（返回 409/200 都行 —— 这里只验「不是 429」）
    for (let index = 0; index < limit; index += 1) {
      const res = await api.patch(
        statusUrl(name, '1.0.0'),
        { action: 'submit' },
        { headers: owner.headers },
      )
      expect(res.statusCode).not.toBe(429)
    }
    const blocked = await api.patch(
      statusUrl(name, '1.0.0'),
      { action: 'submit' },
      { headers: owner.headers },
    )
    expect(blocked.statusCode).toBe(429)
    const body = blocked.json<ErrorBody>()
    expect(body.error.code).toBe('rate_limited')
    expect(body.error.details).toMatchObject({ bucket: 'upload' })
  })
})