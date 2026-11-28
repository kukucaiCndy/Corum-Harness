import { eq } from 'drizzle-orm'

import { beforeEach, describe, expect, it } from 'vitest'

import { users, userIdentities } from '../../src/db/schema.js'
import {
  DELETION_AUDIT_ACTIONS,
  DELETION_ERROR_CODES,
} from '../../src/domains/auth/deletion.js'
import { createWebSession } from '../../src/domains/auth/web-session.js'
import { findJob, runJobOnce, type JobLogger, type JobRunOutcome } from '../../src/jobs/index.js'
import {
  ANONYMIZED_DISPLAY_NAME,
  PURGE_AUDIT_ACTION,
} from '../../src/jobs/auth-purge-due.js'
import {
  API,
  asDate,
  auditRows,
  bearer,
  liveRefreshCount,
  loginAccount,
  registerAndVerify,
  resetRateLimits,
  useAuthHarness,
  userSecretRow,
  type AuthHarness,
} from './support.js'
import { createFactory, uniqueName } from '../helpers/factory.js'

/**
 * **AUTH‑9（账户注销：软删 + 冷静期 + 撤销 + 到期匿名化）** 的端到端回归用例。
 *
 * 判据逐条对应 step-03 AUTH‑9①–⑦ 与 `reference/data-model.md` §6.3：
 *  · ① `DELETE /account` ⇒ `deleted_pending` + `deletion_scheduled_at=now+graceDays`、
 *    **全部 refresh 吊销**、`web_sessions` 已删、**所有插件即时 yank**、审计一条；
 *  · ② 冷静期内登录 ⇒ `403 account_deleted_pending`（提示可撤销）；`cancel-deletion` ⇒ `active`
 *    + 清排期 + 插件回 `active`，**版本审核态不回退**（不自动回 approved，需重审）；
 *  · ③ 冷静期后（手工把排期改到过去 + 跑 job）不再能登录 ⇒ `401 invalid_credentials`
 *    （**不是** `403 account_deleted`：计划文档那句与「匿名化后 password_hash 为空」自相矛盾，
 *    登记在 `docs/user-management/server/EVIDENCE/step3-deletion.md`，不为对齐文档而泄露账户状态）；
 *  · ④ job = **匿名化不是删行**：`status='anonymized'`、email 重置、`display_name='已注销用户'`、
 *    `avatar_key/bio/password_hash` 为空；`devices`/`refresh_tokens`/`web_sessions`/
 *    `user_identities` 行已删；`plugins` 行在且**全部版本** `yanked`；`plugin_reviews` 行在
 *    （作者名靠 join 得到「已注销用户」）；**`audit_logs` 行数不减**（只增一条匿名化审计）；
 *  · ⑤ 真实邮箱被释放 ⇒ 同一邮箱可重新注册成功；
 *  · ⑥ `--dry-run` = 报「将处理 N 行」且**零写入**；execute 后重跑第二次 `rows=0`（幂等）。
 *
 * 口径纪律：本文件的断言全部**查库**（不回读接口自己吐出来的字段），因为注销的判据是
 * 「库里发生了什么」而不是「接口说了什么」。
 */

const silentLogger: JobLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

const DAY_MS = 24 * 60 * 60 * 1000

/** 直查一张表的行数（按用户维；表名/列名是字面量，测试里手写可接受）。 */
async function countRows(
  harness: AuthHarness,
  table: string,
  column: string,
  userId: string,
): Promise<number> {
  const rows = await harness.database.sql.unsafe<Array<{ n: number }>>(
    `select count(*)::int as n from public.${table} where ${column} = $1::uuid`,
    [userId],
  )
  return rows[0]?.n ?? 0
}

/** `audit_logs` 里本账户的**全部**行数（判据④的「一行不少」）。 */
async function auditCountFor(harness: AuthHarness, userId: string): Promise<number> {
  const rows = await harness.database.sql.unsafe<Array<{ n: number }>>(
    'select count(*)::int as n from public.audit_logs where actor_user_id = $1::uuid',
    [userId],
  )
  return rows[0]?.n ?? 0
}

/** 直接跑一次 `auth/purge-due`（真实 job，真实 advisory lock，真实事务）。 */
async function runPurge(
  harness: AuthHarness,
  options: { dryRun?: boolean } = {},
): Promise<JobRunOutcome> {
  const job = findJob('auth/purge-due')
  if (job === undefined) throw new Error('auth/purge-due 未注册（jobs/index.ts 的注册表被改坏了）')
  return runJobOnce({
    sql: harness.database.sql,
    job,
    config: harness.services.config,
    // 与 app 同一个驱动：`auth/purge-due` 匿名化时要删掉头像对象（`JobContext.storage` 必填）。
    // 头像文件「真的没了」的判据在 `test/auth/deletion-avatar.spec.ts`（那边往存储里放了真对象）。
    storage: harness.storage,
    logger: silentLogger,
    dryRun: options.dryRun ?? false,
    // 时钟与 app 同一个 ⇒ 「排期到了」这件事在用例里是确定的，不靠真实时间流逝
    now: () => new Date(harness.clock.now()),
  })
}

/** 按 job 的同一口径数一遍到期候选（用例独立复算，不复用 job 的实现）。 */
async function countDueCandidates(harness: AuthHarness): Promise<number> {
  const rows = await harness.database.sql.unsafe<Array<{ n: number }>>(
    `select count(*)::int as n from public.users
      where status = 'deleted_pending'
        and deletion_scheduled_at is not null
        and deletion_scheduled_at <= $1::timestamptz`,
    [new Date(harness.clock.now()).toISOString()],
  )
  return rows[0]?.n ?? 0
}

interface DeletionFixture {
  userId: string
  email: string
  password: string
  accessToken: string
  deviceId: string
  pluginId: string
  approvedVersionId: string
  draftVersionId: string
  reviewId: string
  identityId: string
}

describe('AUTH-9 · 账户注销与到期匿名化', () => {
  const harness = useAuthHarness()

  beforeEach(() => {
    resetRateLimits(harness)
  })

  /**
   * 造一个「什么都有」的账户：一只真实登录的设备（device + refresh）、一条真实网页会话、
   * 一个带 approved + draft 两版本的插件、一条评论、一条第三方身份。
   *
   * 为什么要「什么都有」：§6.3 的判据是**逐表**的，账户上没有某张表的行时「行已删」这条
   * 断言会变成 0 = 0 的假绿。
   */
  async function setup(): Promise<DeletionFixture> {
    const account = await registerAndVerify(harness)
    const factory = createFactory(harness.database.db)
    // 给同一个账户补一个发布者名（否则 plugins.owner_user_id 指过去但没有发布者主页）
    await harness.database.db
      .update(users)
      .set({ publisherName: uniqueName('pub') })
      .where(eq(users.id, account.userId))

    const plugin = await factory.plugin({ ownerUserId: account.userId })
    const approved = await factory.pluginVersion(plugin, { version: '1.0.0', auditStatus: 'approved' })
    const draft = await factory.pluginVersion(plugin, { version: '1.1.0', auditStatus: 'draft' })
    const review = await factory.review({ pluginId: plugin.id, userId: account.userId })

    // 第三方身份：P0 没有绑定端点（AUTH-5 → P1-16），直接造行来钉住「到期真删」这条判据
    const identityRows = await harness.database.db
      .insert(userIdentities)
      .values({
        userId: account.userId,
        provider: 'github',
        providerUserId: uniqueName('gh'),
        providerEmail: account.email,
      })
      .returning({ id: userIdentities.id })
    const identityId = identityRows[0]?.id
    if (identityId === undefined) throw new Error('造 user_identities 失败')

    const login = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName: 'MacBook',
    })

    // 网页会话（AUTH-10）：注销时**真删**，不是等 12h TTL
    await createWebSession(
      { db: harness.database.db, clock: harness.services.clock },
      { userId: account.userId },
    )

    return {
      userId: account.userId,
      email: account.email,
      password: account.password,
      accessToken: login.accessToken,
      deviceId: login.deviceId,
      pluginId: plugin.id,
      approvedVersionId: approved.id,
      draftVersionId: draft.id,
      reviewId: review.id,
      identityId,
    }
  }

  async function deleteAccount(
    fixture: DeletionFixture,
    payload: unknown = { password: fixture.password },
  ): Promise<{ statusCode: number; body: { status?: string; deletionScheduledAt?: string; error?: { code: string; message: string } } }> {
    const res = await harness.api.inject({
      method: 'DELETE',
      url: `${API}/account`,
      payload,
      headers: bearer(fixture.accessToken),
    })
    return { statusCode: res.statusCode, body: res.json() }
  }

  it('① DELETE /account ⇒ 202 + deleted_pending + 排期 now+graceDays + 会话全吊销 + 插件即时 yank + 审计', async () => {
    const fixture = await setup()
    const graceDays = harness.services.config.retention.deletionGraceDays

    const res = await deleteAccount(fixture)
    expect(res.statusCode).toBe(202)
    expect(res.body.status).toBe('deleted_pending')

    // 排期 = now + graceDays（出参与库都必须一致，不能一个是 14 天一个别的）
    const scheduled = new Date(String(res.body.deletionScheduledAt))
    expect(scheduled.getTime()).toBe(harness.clock.now() + graceDays * DAY_MS)

    const secret = await userSecretRow(harness, fixture.userId)
    expect(secret.status).toBe('deleted_pending')

    const rows = await harness.database.sql.unsafe<Array<{ scheduled: unknown }>>(
      'select deletion_scheduled_at as scheduled from public.users where id = $1::uuid',
      [fixture.userId],
    )
    expect(asDate(rows[0]?.scheduled)?.getTime()).toBe(scheduled.getTime())

    // ① 全部 refresh 吊销（冷静期内无法续命）
    expect(await liveRefreshCount(harness, { userId: fixture.userId })).toBe(0)
    // 设备行仍在但已标记撤销（A-9 的「会话销毁」不是删设备行：那是 purge 的事）
    const devices = await harness.database.sql.unsafe<Array<{ revoked_at: unknown }>>(
      'select revoked_at from public.devices where user_id = $1::uuid',
      [fixture.userId],
    )
    expect(devices.length).toBeGreaterThan(0)
    expect(asDate(devices[0]?.revoked_at)).not.toBeNull()
    // 网页会话**真删**
    expect(await countRows(harness, 'web_sessions', 'user_id', fixture.userId)).toBe(0)

    // 插件即时 yank（检索与 tarball 立刻不可见），**版本审核态不动**
    const pluginRows = await harness.database.sql.unsafe<Array<{ status: string }>>(
      'select status from public.plugins where id = $1::uuid',
      [fixture.pluginId],
    )
    expect(pluginRows[0]?.status).toBe('yanked')
    const versionRows = await harness.database.sql.unsafe<
      Array<{ version: string; audit_status: string }>
    >('select version, audit_status from public.plugin_versions where plugin_id = $1::uuid order by version', [
      fixture.pluginId,
    ])
    expect(versionRows.map((row) => row.audit_status)).toEqual(['approved', 'draft'])

    // 审计一条（含冷静期天数与排期）
    const audit = await auditRows(harness, DELETION_AUDIT_ACTIONS.requested, {
      userId: fixture.userId,
    })
    expect(audit).toHaveLength(1)
    expect(audit[0]?.metadata?.graceDays).toBe(graceDays)
    expect(audit[0]?.metadata?.yankedPluginCount).toBe(1)
  })

  it('① 状态幂等：冷静期内重复 DELETE ⇒ 同一个排期、不再写审计（不往后推）', async () => {
    const fixture = await setup()
    const first = await deleteAccount(fixture)
    expect(first.statusCode).toBe(202)

    // 时间往前走一分钟（**不能走一天**：access token 只有 15min，走一天会 401 token_expired，
    // 那条红与本用例的判据无关）。若实现是「重新排期」，这一分钟就会体现在第二次的日期上。
    harness.clock.advance(60_000)
    const second = await deleteAccount(fixture)
    expect(second.statusCode).toBe(202)
    expect(second.body.deletionScheduledAt).toBe(first.body.deletionScheduledAt)

    expect(
      await auditRows(harness, DELETION_AUDIT_ACTIONS.requested, { userId: fixture.userId }),
    ).toHaveLength(1)
  })

  it('① 密码二次确认：错密码 ⇒ 401 invalid_password（零改动），缺密码 ⇒ 400 password_required', async () => {
    const fixture = await setup()

    const wrong = await deleteAccount(fixture, { password: 'definitely-not-the-password' })
    expect(wrong.statusCode).toBe(401)
    expect(wrong.body.error?.code).toBe(DELETION_ERROR_CODES.invalidPassword)
    // 不泄露账号细节
    expect(JSON.stringify(wrong.body)).not.toContain(fixture.email)
    expect((await userSecretRow(harness, fixture.userId)).status).toBe('active')

    const missing = await deleteAccount(fixture, {})
    expect(missing.statusCode).toBe(400)
    expect(missing.body.error?.code).toBe(DELETION_ERROR_CODES.passwordRequired)
    expect((await userSecretRow(harness, fixture.userId)).status).toBe('active')
    // 拒绝分支一条审计都不写（审计里出现 deletion_requested 就必须对应一次真实排期）
    expect(
      await auditRows(harness, DELETION_AUDIT_ACTIONS.requested, { userId: fixture.userId }),
    ).toHaveLength(0)
  })

  it('② 冷静期内登录 ⇒ 403 account_deleted_pending；cancel-deletion ⇒ active + 清排期 + 插件恢复，版本审核态不变', async () => {
    const fixture = await setup()
    expect((await deleteAccount(fixture)).statusCode).toBe(202)

    // 冷静期内的登录：明确告知「可撤销注销后重新登录」（不是笼统的 invalid_credentials）
    const loginRes = await harness.api.post(`${API}/auth/login`, {
      email: fixture.email,
      password: fixture.password,
      deviceName: 'MacBook',
    })
    expect(loginRes.statusCode).toBe(403)
    const loginBody = loginRes.json<{ error: { code: string; message: string } }>()
    expect(loginBody.error.code).toBe('account_deleted_pending')
    expect(loginBody.error.message).toContain('撤销')

    // 撤销（冷静期内仍持有 access token：refresh 已吊销但 access 15min 内有效）
    const cancelRes = await harness.api.post(
      `${API}/account/cancel-deletion`,
      undefined,
      { headers: bearer(fixture.accessToken) },
    )
    expect(cancelRes.statusCode).toBe(200)
    expect(cancelRes.json<{ status: string }>().status).toBe('active')

    const secret = await userSecretRow(harness, fixture.userId)
    expect(secret.status).toBe('active')
    const afterCancel = await harness.database.sql.unsafe<Array<{ scheduled: unknown }>>(
      'select deletion_scheduled_at as scheduled from public.users where id = $1::uuid',
      [fixture.userId],
    )
    expect(asDate(afterCancel[0]?.scheduled)).toBeNull()

    // 插件级恢复 active —— 但**版本审核态不回退**（取消注销不等于通过审核）
    const pluginRows = await harness.database.sql.unsafe<Array<{ status: string }>>(
      'select status from public.plugins where id = $1::uuid',
      [fixture.pluginId],
    )
    expect(pluginRows[0]?.status).toBe('active')
    const versionRows = await harness.database.sql.unsafe<
      Array<{ version: string; audit_status: string }>
    >('select version, audit_status from public.plugin_versions where plugin_id = $1::uuid order by version', [
      fixture.pluginId,
    ])
    expect(versionRows.map((row) => row.audit_status)).toEqual(['approved', 'draft'])

    // 撤销后可以重新登录（恢复是真的）
    const relogin = await loginAccount(harness, {
      email: fixture.email,
      password: fixture.password,
      deviceName: 'MacBook',
    })
    expect(relogin.accessToken.length).toBeGreaterThan(0)

    const audit = await auditRows(harness, DELETION_AUDIT_ACTIONS.cancelled, {
      userId: fixture.userId,
    })
    expect(audit).toHaveLength(1)
    expect(audit[0]?.metadata?.versionAuditStatusUntouched).toBe(true)
  })

  it('② 没有待撤销申请时 cancel-deletion ⇒ 409 no_pending_deletion（不静默成功）', async () => {
    const fixture = await setup()
    const res = await harness.api.post(
      `${API}/account/cancel-deletion`,
      undefined,
      { headers: bearer(fixture.accessToken) },
    )
    expect(res.statusCode).toBe(409)
    expect(res.json<{ error: { code: string } }>().error.code).toBe(
      DELETION_ERROR_CODES.noPendingDeletion,
    )
  })

  it('⑥ dry-run 报「将处理 N 行」且零写入；execute 逐表匿名化；重跑第二次 rows=0', async () => {
    const fixture = await setup()
    expect((await deleteAccount(fixture)).statusCode).toBe(202)

    // 手工把排期改到过去（step-03 出口验收 4 的「手工」那一步）
    await harness.database.sql.unsafe(
      'update public.users set deletion_scheduled_at = $2::timestamptz where id = $1::uuid',
      [fixture.userId, new Date(harness.clock.now() - DAY_MS).toISOString()],
    )

    const expectedDue = await countDueCandidates(harness)
    expect(expectedDue).toBeGreaterThanOrEqual(1)

    // ── dry-run：报 N，零写 ────────────────────────────────────────────────
    const auditBeforeDryRun = await auditCountFor(harness, fixture.userId)
    const dry = await runPurge(harness, { dryRun: true })
    expect(dry.status).toBe('dry-run')
    expect(dry.rows).toBe(expectedDue)
    expect(dry.details?.due).toBe(expectedDue)
    // 零写入的判据：状态没变、四张表行数没变、审计没多
    expect((await userSecretRow(harness, fixture.userId)).status).toBe('deleted_pending')
    expect(await countRows(harness, 'devices', 'user_id', fixture.userId)).toBeGreaterThan(0)
    expect(await countRows(harness, 'refresh_tokens', 'user_id', fixture.userId)).toBeGreaterThan(0)
    expect(await countRows(harness, 'user_identities', 'user_id', fixture.userId)).toBe(1)
    expect(await auditCountFor(harness, fixture.userId)).toBe(auditBeforeDryRun)

    // ── execute ───────────────────────────────────────────────────────────
    const auditBefore = await auditCountFor(harness, fixture.userId)
    const run = await runPurge(harness)
    expect(run.status).toBe('executed')
    expect(run.rows).toBe(expectedDue)

    // users 行**在**且已匿名化（§6.3 第一行）
    const userRows = await harness.database.sql.unsafe<
      Array<{
        status: string
        email: string
        display_name: string | null
        bio: string | null
        avatar: string | null
        password_hash: string | null
        publisher_name: string | null
      }>
    >(
      `select status, email::text as email, display_name, bio,
              avatar_key as avatar, password_hash, publisher_name::text as publisher_name
         from public.users where id = $1::uuid`,
      [fixture.userId],
    )
    const user = userRows[0]
    expect(user).toBeDefined()
    expect(user?.status).toBe('anonymized')
    expect(user?.email).toBe(`deleted-${fixture.userId}@invalid`)
    expect(user?.email.endsWith('@invalid')).toBe(true)
    expect(user?.display_name).toBe(ANONYMIZED_DISPLAY_NAME)
    expect(user?.password_hash).toBeNull()
    expect(user?.bio).toBeNull()
    expect(user?.avatar).toBeNull()
    // publisher_name 释放原名（加 -deleted-<6> 后缀），否则该名字永远被匿名行占着
    expect(user?.publisher_name).toMatch(/-deleted-[0-9a-f]{6}$/)
    expect(user?.publisher_name).not.toBe('')

    // 四张含 PII 的表**真删**
    expect(await countRows(harness, 'devices', 'user_id', fixture.userId)).toBe(0)
    expect(await countRows(harness, 'refresh_tokens', 'user_id', fixture.userId)).toBe(0)
    expect(await countRows(harness, 'web_sessions', 'user_id', fixture.userId)).toBe(0)
    expect(await countRows(harness, 'user_identities', 'user_id', fixture.userId)).toBe(0)

    // 插件行在，**全部版本** yanked（含原本 approved 的那个）
    const pluginRows = await harness.database.sql.unsafe<Array<{ status: string }>>(
      'select status from public.plugins where id = $1::uuid',
      [fixture.pluginId],
    )
    expect(pluginRows).toHaveLength(1)
    const versionRows = await harness.database.sql.unsafe<
      Array<{ version: string; audit_status: string }>
    >('select version, audit_status from public.plugin_versions where plugin_id = $1::uuid order by version', [
      fixture.pluginId,
    ])
    expect(versionRows.map((row) => row.audit_status)).toEqual(['yanked', 'yanked'])

    // 评论行在，作者名靠 join 得到「已注销用户」（不在评论行里复制一份）
    const reviewRows = await harness.database.sql.unsafe<
      Array<{ body: string | null; author: string | null }>
    >(
      `select r.body, u.display_name as author
         from public.plugin_reviews r join public.users u on u.id = r.user_id
        where r.id = $1::uuid`,
      [fixture.reviewId],
    )
    expect(reviewRows).toHaveLength(1)
    expect(reviewRows[0]?.author).toBe(ANONYMIZED_DISPLAY_NAME)

    // 审计：历史一行不少，且**只多一条** account.anonymized
    expect(await auditCountFor(harness, fixture.userId)).toBe(auditBefore + 1)
    const purgeAudit = await auditRows(harness, PURGE_AUDIT_ACTION, { userId: fixture.userId })
    expect(purgeAudit).toHaveLength(1)
    expect(purgeAudit[0]?.target_id).toBe(fixture.userId)
    expect(purgeAudit[0]?.metadata?.versionsYanked).toBe(2)

    // ── 幂等：第二次 rows=0 ───────────────────────────────────────────────
    const again = await runPurge(harness)
    expect(again.status).toBe('executed')
    expect(again.rows).toBe(0)
    // 匿名化审计也不会重复写
    expect(await auditRows(harness, PURGE_AUDIT_ACTION, { userId: fixture.userId })).toHaveLength(1)
  })

  it('③⑤ 匿名化后：旧密码登录 ⇒ 401 invalid_credentials（不泄露账户状态）；同一邮箱可重新注册', async () => {
    const fixture = await setup()
    expect((await deleteAccount(fixture)).statusCode).toBe(202)
    await harness.database.sql.unsafe(
      'update public.users set deletion_scheduled_at = $2::timestamptz where id = $1::uuid',
      [fixture.userId, new Date(harness.clock.now() - DAY_MS).toISOString()],
    )
    expect((await runPurge(harness)).rows).toBeGreaterThanOrEqual(1)

    // ③ 旧邮箱 + 旧密码：匿名化后 password_hash 为空、邮箱已重置 ⇒ 与「密码错」同一条回话，
    // **不是** 403 account_deleted（那条会让「这个邮箱曾经有账户」变成免费信息）
    const loginRes = await harness.api.post(`${API}/auth/login`, {
      email: fixture.email,
      password: fixture.password,
      deviceName: 'MacBook',
    })
    expect(loginRes.statusCode).toBe(401)
    expect(loginRes.json<{ error: { code: string } }>().error.code).toBe('invalid_credentials')

    // ⑤ 真实邮箱已释放：同一邮箱可以重新注册
    const reborn = await registerAndVerify(harness, {
      email: fixture.email,
      password: fixture.password,
    })
    expect(reborn.userId).not.toBe(fixture.userId)
    // 两条 users 行并存（一条 anonymized、一条 active），且邮箱唯一性没被匿名行挡住
    const rows = await harness.database.sql.unsafe<Array<{ status: string }>>(
      "select status from public.users where email = $1::citext order by status",
      [fixture.email],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]?.status).toBe('active')
  })
})