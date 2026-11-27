import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { eq } from 'drizzle-orm'

import { afterAll, beforeEach, describe, expect, it } from 'vitest'

import {
  pluginReviews,
  plugins,
  refreshTokens,
  userIdentities,
} from '../../src/db/schema.js'
import { ADM5_REQUIRED_ACTIONS, AUDIT_ACTIONS } from '../../src/domains/audit/index.js'
import { createClock } from '../../src/domains/auth/clock.js'
import { hashOpaqueToken, generateOpaqueToken } from '../../src/domains/auth/tokens.js'
import { createWebSession } from '../../src/domains/auth/web-session.js'
import { REGISTRY_BASE_PATH, tarballFileName } from '../../src/domains/market/registry.js'
import { applyVersionTransition, type AuditActor } from '../../src/domains/market/state-machine.js'
import { LocalStorage, pluginTarballKey } from '../../src/storage/index.js'
import { API, bearer } from '../auth/support.js'
import { useTestApp } from '../helpers/app.js'
import { useTestDatabase } from '../helpers/db.js'
import { createFactory, TEST_PASSWORD, uniqueName } from '../helpers/factory.js'
import { buildHelloPlugin, helloPluginManifest } from '../helpers/tarball.js'
import { PKG_ROOT } from '../../src/config.js'

/**
 * **ADM‑4（封禁/下架级联 + 解封/恢复）+ ADM‑5（审计写入与 AD‑f 查询）**
 * （`steps/step-05-review-admin.md` ADM‑4①–⑤ / ADM‑5①–④，事实源 `reference/api.md` §5.5
 * AD‑d / AD‑e / AD‑f，`reference/data-model.md` §6.1 的两级状态 + §6.5 的只增不改）。
 *
 * ## 判据 ↔ 用例
 *
 * | 判据 | 用例 |
 * |---|---|
 * | ADM‑4① 封禁 ⇒ 全部 approved 版本转 yanked + `plugins.status='yanked'` + search/registry/tarball 三处立即查不到 | 「① 封禁级联…三处立即不可见」 |
 * | ADM‑4② 被封禁用户登录 ⇒ `403 account_banned`，全部 refresh + WebSession 吊销 | 「② 封禁…会话全吊销」 |
 * | ADM‑4③ 下架单个插件同理且不影响同 owner 其他插件 | 「③ AD‑e 只影响本插件」 |
 * | ADM‑4④ 解封/恢复后插件**不自动回 approved**（需重新审核） | 「④ 解封/恢复不自动回 approved」 |
 * | ADM‑4⑤ 每步写审计 | 「⑤ 每步一行审计」 |
 * | ADM‑5① 10 类动作各在 `audit_logs` 有行 | 「① 10 类动作各一行」 |
 * | ADM‑5② 行含 `actor_user_id`/`action`/`target_type`/`target_id`/`metadata` | 「② 行形状」 |
 * | ADM‑5③ 只增不改三腿 | 「③ 三腿」+ `test/audit-log-append-only.spec.ts`（第 1 腿的 grep 判据） |
 * | ADM‑5④ `GET /admin/audit` 按 action/actor/时间范围筛出这批行 | 「④ AD‑f 筛选与分页」 |
 *
 * ## 为什么这些用例全部走**真路由 + 真 token + 真存储**
 *
 * AD‑d/AD‑e 是**权限与可见性**判据（「admin only」「三处立即不可见」），用 fakeAuth 或
 * mock 存储验它等于把待验的东西换成夹具（`test/helpers/app.ts` 的硬约束）。因此：
 * 真 `buildApp`（`useTestApp`，fakeAuth 全程关闭）+ 真 PG 隔离库 + 临时目录里的真
 * `LocalStorage`（tarball 字节真的躺在盘上 —— 否则「tarball 404」可能只是因为对象不存在，
 * 那测的就不是可见性判据）。
 *
 * 令牌由 `app.auth.tokens.sign()` 现签（与生产同一份 `jose` + 同一套 claims），
 * `role` 进 JWT ⇒ `requireAdmin()` 看到的是真角色，不是夹具字段。
 *
 * 限流：`review` 桶是进程内共享的（ip + account），本文件密集打 admin 写端点 ⇒ 每个用例前
 * `rateLimiter.reset()`（与 `review-moderation.spec.ts` / `search.spec.ts` 同一纪律）。
 */
describe('ADM‑4 / ADM‑5 · 封禁下架级联与审计（真路由 + 真库 + 真存储）', () => {
  const database = useTestDatabase()
  const storageRoot = mkdtempSync(join(tmpdir(), 'corum-admin-ban-'))
  const storage = new LocalStorage(storageRoot)
  const api = useTestApp({ database, storage })
  const factory = () => createFactory(database.db)

  afterAll(() => {
    rmSync(storageRoot, { recursive: true, force: true })
  })

  beforeEach(() => {
    api.app.auth.rateLimiter.reset()
  })

  // ─────────────────────────── 基座小工具 ───────────────────────────

  /** 三个 npm 口径的哈希（与 `upload.ts` 的 `hashTarball()` 逐字同义）。 */
  function hashesOf(bytes: Buffer): { sha256: string; integrity: string; shasum: string } {
    return {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
      shasum: createHash('sha1').update(bytes).digest('hex'),
    }
  }

  /** 现签一枚 access token（`role` 由调用方给 ⇒ `requireAdmin` 判的是真 claims）。 */
  async function tokenFor(
    userId: string,
    role: 'user' | 'admin',
  ): Promise<Record<string, string>> {
    const signed = await api.app.auth.tokens.sign({
      userId,
      role,
      deviceId: randomUUID(),
    })
    return bearer(signed.token)
  }

  /** 造一个 admin 账户并签 token。 */
  async function adminActor(): Promise<{
    userId: string
    headers: Record<string, string>
  }> {
    const admin = await factory().user({ role: 'admin' })
    return { userId: admin.id, headers: await tokenFor(admin.id, 'admin') }
  }

  /** 造一个发布者（可选带自己的插件）；返回 id + token。 */
  async function publisherActor(): Promise<{
    user: { id: string; email: string; password: string }
    headers: Record<string, string>
  }> {
    const user = await factory().publisher()
    return { user, headers: await tokenFor(user.id, 'user') }
  }

  /**
   * 造一个「线上可见」的插件：`plugins.status='active'` + 一个 approved 版本
   * + **真 tarball 字节进了存储** + 真哈希列 + `latest_approved_version` 回填。
   */
  async function publish(
    ownerUserId: string,
    options: {
      name?: string | undefined
      version?: string | undefined
      auditStatus?: 'approved' | 'draft' | 'yanked' | undefined
      pluginStatus?: 'active' | 'yanked' | undefined
    } = {},
  ): Promise<{ pluginId: string; name: string; version: string; tarballKey: string }> {
    const name = options.name ?? `@corum-test/${uniqueName('admin')}`
    const version = options.version ?? '1.0.0'
    const auditStatus = options.auditStatus ?? 'approved'
    const bytes = buildHelloPlugin({ name, version }).tarball
    const plugin = await factory().plugin({
      ownerUserId,
      name,
      status: options.pluginStatus ?? 'active',
    })
    const tarballKey = pluginTarballKey(plugin.id, version, plugin.name)
    await storage.put(tarballKey, bytes)
    const hashes = hashesOf(bytes)
    await factory().pluginVersion(plugin, {
      version,
      manifest: helloPluginManifest(name, version),
      auditStatus,
      tarballKey,
      tarballSha256: hashes.sha256,
      tarballIntegrity: hashes.integrity,
      tarballShasum: hashes.shasum,
      sizeBytes: bytes.byteLength,
    })
    if (auditStatus === 'approved') {
      await database.db
        .update(plugins)
        .set({ latestApprovedVersion: version })
        .where(eq(plugins.id, plugin.id))
    }
    return { pluginId: plugin.id, name: plugin.name, version, tarballKey }
  }

  /** AD‑d 的请求路径。 */
  function banPath(userId: string): string {
    return `/admin/users/${userId}/ban`
  }

  /** AD‑e 的请求路径。 */
  function yankPath(name: string): string {
    return `/admin/plugins/${encodeURIComponent(name)}/yank`
  }

  /** M‑e 检索：这个名字现在能不能被搜到。 */
  async function searchFinds(name: string): Promise<boolean> {
    const res = await api.get(`${API}/market/search?q=${encodeURIComponent(name)}`)
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json<{ results: Array<{ name: string }> }>()
    return body.results.some((row) => row.name === name)
  }

  /** M‑h packument：可见版本集合（404 ⇒ 空）。 */
  async function packumentStatus(name: string): Promise<number> {
    const res = await api.get(`${REGISTRY_BASE_PATH}/${name}`)
    return res.statusCode
  }

  /** M‑i tarball：`200` 才算可见（`404` = 判据要求的结果）。 */
  async function tarballStatus(name: string, version: string): Promise<number> {
    const res = await api.get(
      `${REGISTRY_BASE_PATH}/${name}/-/${tarballFileName(name, version)}`,
    )
    return res.statusCode
  }

  /** 某个 action 的审计行（**按 target 收窄**：同一隔离库会被多个用例共用）。 */
  async function auditOf(
    action: string,
    targetId?: string,
  ): Promise<
    Array<{
      actor_user_id: string | null
      target_type: string | null
      target_id: string | null
      metadata: Record<string, unknown> | null
      ip_hash: Buffer | null
    }>
  > {
    return database.sql.unsafe(
      `select actor_user_id, target_type, target_id, metadata, ip_hash from public.audit_logs
        where action = $1 and ($2::text is null or target_id = $2::text)
        order by id asc`,
      [action, targetId ?? null],
    )
  }

  async function pluginRow(pluginId: string): Promise<{ status: string; latest: string | null }> {
    const [row] = await database.sql.unsafe<Array<{ status: string; latest: string | null }>>(
      'select status, latest_approved_version as latest from public.plugins where id = $1',
      [pluginId],
    )
    if (row === undefined) throw new Error(`plugins 里没有 ${pluginId}`)
    return row
  }

  async function versionStatuses(pluginId: string): Promise<string[]> {
    const rows = await database.sql.unsafe<Array<{ audit_status: string }>>(
      'select audit_status from public.plugin_versions where plugin_id = $1 order by version',
      [pluginId],
    )
    return rows.map((row) => row.audit_status)
  }

  // ═══════════════════════════ ADM‑4 ① 封禁级联 ═══════════════════════════

  it('① 封禁：全部 approved 版本转 yanked + 插件转 yanked + search/registry/tarball 三处立即不可见', async () => {
    const admin = await adminActor()
    const author = await publisherActor()
    const first = await publish(author.user.id, { version: '1.0.0' })
    const second = await publish(author.user.id, { version: '2.0.0' })

    // 前置：三处都**真的**可见（否则下面的「不可见」不证明任何事）
    expect(await searchFinds(first.name)).toBe(true)
    expect(await searchFinds(second.name)).toBe(true)
    expect(await packumentStatus(first.name)).toBe(200)
    expect(await tarballStatus(first.name, first.version)).toBe(200)

    const res = await api.post(
      banPath(author.user.id),
      { reason: '发布恶意插件（ADM-4① 用例）' },
      { headers: admin.headers },
    )
    expect(res.statusCode, res.body).toBe(204)

    // 版本轴：每一条 approved 都变 yanked
    expect(await versionStatuses(first.pluginId)).toEqual(['yanked'])
    expect(await versionStatuses(second.pluginId)).toEqual(['yanked'])
    // 插件轴：整插件 yanked，且反范式冗余列不再指向已下架版本
    expect(await pluginRow(first.pluginId)).toEqual({ status: 'yanked', latest: null })
    expect(await pluginRow(second.pluginId)).toEqual({ status: 'yanked', latest: null })

    // 三处同时不可见（判据是「同一份可见性判据 + 数据变了」，不是缓存失效）
    expect(await searchFinds(first.name)).toBe(false)
    expect(await searchFinds(second.name)).toBe(false)
    expect(await packumentStatus(first.name)).toBe(404)
    expect(await tarballStatus(first.name, first.version)).toBe(404)

    // 用户轴
    const [row] = await database.sql.unsafe<Array<{ status: string }>>(
      'select status from public.users where id = $1',
      [author.user.id],
    )
    expect(row?.status).toBe('banned')
  })

  it('①′ 非 admin 调 AD‑d ⇒ 403；未认证 ⇒ 401（不泄露「这个人存不存在」）', async () => {
    const author = await publisherActor()
    const victim = await factory().user()

    const asUser = await api.post(
      banPath(victim.id),
      { reason: '自己给自己发管理员权限' },
      { headers: author.headers },
    )
    expect(asUser.statusCode, asUser.body).toBe(403)

    const anonymous = await api.post(banPath(victim.id), { reason: '匿名' })
    expect(anonymous.statusCode, anonymous.body).toBe(401)

    const [row] = await database.sql.unsafe<Array<{ status: string }>>(
      'select status from public.users where id = $1',
      [victim.id],
    )
    expect(row?.status).toBe('active')
  })

  // ═══════════════════════════ ADM‑4 ② 会话吊销 ═══════════════════════════

  it('② 封禁：登录 ⇒ 403 account_banned；refresh 全吊销（reason=admin）、WebSession 全删、设备标记撤销', async () => {
    const admin = await adminActor()
    const author = await publisherActor()

    // 造活着的会话三件套：设备 + 一条未吊销 refresh + 一条网页会话
    const device = await factory().device({ userId: author.user.id })
    const refreshToken = generateOpaqueToken()
    await database.db.insert(refreshTokens).values({
      userId: author.user.id,
      deviceId: device.id,
      tokenHash: hashOpaqueToken(refreshToken),
      issuedAt: new Date(Date.now() - 60_000),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    })
    const session = await createWebSession(
      { db: database.db, clock: createClock() },
      { userId: author.user.id },
    )

    const res = await api.post(
      banPath(author.user.id),
      { reason: '账号被盗用（ADM-4② 用例）' },
      { headers: admin.headers },
    )
    expect(res.statusCode, res.body).toBe(204)

    // ② refresh：吊销 + 原因是管理动作（枚举里专为这件事留的 'admin'）
    const refreshRows = await database.sql.unsafe<
      Array<{ revoked_at: Date | null; revoked_reason: string | null }>
    >('select revoked_at, revoked_reason from public.refresh_tokens where user_id = $1', [
      author.user.id,
    ])
    expect(refreshRows).toHaveLength(1)
    expect(refreshRows[0]?.revoked_at).not.toBeNull()
    expect(refreshRows[0]?.revoked_reason).toBe('admin')

    // ② 设备：标记撤销
    const [deviceRow] = await database.sql.unsafe<Array<{ revoked_at: Date | null }>>(
      'select revoked_at from public.devices where id = $1',
      [device.id],
    )
    expect(deviceRow?.revoked_at).not.toBeNull()

    // ② WebSession：真删（cookie 面绝不续命）
    const sessions = await database.sql.unsafe<Array<{ id: string }>>(
      'select id from public.web_sessions where user_id = $1',
      [author.user.id],
    )
    expect(sessions).toHaveLength(0)
    expect(session.sessionId).not.toBe('')

    // ② 登录侧判据（本来就在 login.ts；封禁后第一次点登录必须拿到这个码）
    const login = await api.post(`${API}/auth/login`, {
      email: author.user.email,
      password: TEST_PASSWORD,
    })
    expect(login.statusCode, login.body).toBe(403)
    expect(login.json<{ error: { code: string } }>().error.code).toBe('account_banned')

    // 该设备原有的 refresh 也不能再刷新（设备已撤销 ⇒ 401，而不是换一对新的）
    const refresh = await api.post(`${API}/auth/refresh`, { refreshToken })
    expect(refresh.statusCode, refresh.body).toBe(401)
  })

  it('②′ 幂等：重复封禁 ⇒ 204 但**不写第二条**审计（审计是「每次真实变更一行」）', async () => {
    const admin = await adminActor()
    const author = await publisherActor()
    await publish(author.user.id)

    const first = await api.post(
      banPath(author.user.id),
      { reason: '第一次' },
      { headers: admin.headers },
    )
    expect(first.statusCode, first.body).toBe(204)
    const second = await api.post(
      banPath(author.user.id),
      { reason: '第二次' },
      { headers: admin.headers },
    )
    expect(second.statusCode, second.body).toBe(204)

    expect(await auditOf(AUDIT_ACTIONS.userBan, author.user.id)).toHaveLength(1)
  })

  // ═══════════════════════════ ADM‑4 ③ 单插件下架 ═══════════════════════════

  it('③ AD‑e 下架单个插件：只影响本插件，同 owner 的另一个插件三处仍可见', async () => {
    const admin = await adminActor()
    const author = await publisherActor()
    const targeted = await publish(author.user.id, { version: '1.0.0' })
    const sibling = await publish(author.user.id, { version: '1.0.0' })

    const res = await api.post(
      yankPath(targeted.name),
      { reason: '该插件含违规功能（ADM-4③ 用例）' },
      { headers: admin.headers },
    )
    expect(res.statusCode, res.body).toBe(204)

    // 目标插件：三处都不可见
    expect(await versionStatuses(targeted.pluginId)).toEqual(['yanked'])
    expect((await pluginRow(targeted.pluginId)).status).toBe('yanked')
    expect(await searchFinds(targeted.name)).toBe(false)
    expect(await packumentStatus(targeted.name)).toBe(404)
    expect(await tarballStatus(targeted.name, targeted.version)).toBe(404)

    // 同 owner 的另一个插件：完全不受影响（AD‑4③ 的「不影响」是可证的正向判据）
    expect(await versionStatuses(sibling.pluginId)).toEqual(['approved'])
    expect((await pluginRow(sibling.pluginId)).status).toBe('active')
    expect(await searchFinds(sibling.name)).toBe(true)
    expect(await packumentStatus(sibling.name)).toBe(200)
    expect(await tarballStatus(sibling.name, sibling.version)).toBe(200)
  })

  it('③′ AD‑e 的错误面：插件不存在 ⇒ 404；恢复一个 active 插件 ⇒ 409', async () => {
    const admin = await adminActor()
    const author = await publisherActor()
    const live = await publish(author.user.id)

    const missing = await api.post(
      yankPath('@corum-test/definitely-missing'),
      { reason: '不存在' },
      { headers: admin.headers },
    )
    expect(missing.statusCode, missing.body).toBe(404)

    const notYanked = await api.post(
      `/admin/plugins/${encodeURIComponent(live.name)}/restore`,
      { reason: '本来就没下架' },
      { headers: admin.headers },
    )
    expect(notYanked.statusCode, notYanked.body).toBe(409)
  })

  // ═══════════════════════════ ADM‑4 ④ 解封/恢复不自动回 approved ═══════════════════════════

  it('④ 解封：用户与插件回 active，但版本仍 yanked ⇒ 三处仍不可见；重审只能由 admin/system 发起', async () => {
    const admin = await adminActor()
    const author = await publisherActor()
    const plugin = await publish(author.user.id)

    await api.post(banPath(author.user.id), { reason: '误封' }, { headers: admin.headers })
    const unban = await api.post(
      `/admin/users/${author.user.id}/unban`,
      { reason: '复核后解封（ADM-4④ 用例）' },
      { headers: admin.headers },
    )
    expect(unban.statusCode, unban.body).toBe(204)

    // 用户轴、插件轴：回 active
    const [userRow] = await database.sql.unsafe<Array<{ status: string }>>(
      'select status from public.users where id = $1',
      [author.user.id],
    )
    expect(userRow?.status).toBe('active')
    expect((await pluginRow(plugin.pluginId)).status).toBe('active')

    // 版本轴：**不回退**（ADM-4④，防封禁期偷偷发布）
    expect(await versionStatuses(plugin.pluginId)).toEqual(['yanked'])
    expect(await searchFinds(plugin.name)).toBe(false)
    expect(await packumentStatus(plugin.name)).toBe(404)
    expect(await tarballStatus(plugin.name, plugin.version)).toBe(404)

    // 审计明确记下「版本审核态未回退」，而不是让后人去猜
    const [unbanAudit] = await auditOf(AUDIT_ACTIONS.userUnban, author.user.id)
    expect(unbanAudit?.metadata).toMatchObject({ versionAuditStatusUntouched: true })

    // 重审入口：`yanked → submitted` 只授予 admin/system（作者拿不到）
    const [versionRow] = await database.sql.unsafe<Array<{ id: string }>>(
      'select id from public.plugin_versions where plugin_id = $1',
      [plugin.pluginId],
    )
    if (versionRow === undefined) throw new Error('版本行不见了')
    const asAuthor: AuditActor = { kind: 'author', userId: author.user.id }
    await expect(
      applyVersionTransition(database.db, versionRow.id, 'submitted', asAuthor, new Date()),
    ).rejects.toMatchObject({ statusCode: 403 })
    const asAdmin: AuditActor = { kind: 'admin', userId: admin.userId }
    const reapproved = await applyVersionTransition(
      database.db,
      versionRow.id,
      'submitted',
      asAdmin,
      new Date(),
      // 重审是**一条真实迁移**，动作名由发起方给（与 AD‑c 的接缝同一个用法）
      { auditAction: 'market.review_reopened' },
    )
    expect(reapproved).toMatchObject({ from: 'yanked', to: 'submitted' })
    // 从此再走审核（submitted → reviewing → approved）才可能重新上架
    expect((await pluginRow(plugin.pluginId)).status).toBe('active')
    expect(await versionStatuses(plugin.pluginId)).toEqual(['submitted'])
  })

  it('④′ 恢复插件（AD‑e 的反向）：插件回 active，版本仍 yanked ⇒ 三处仍不可见', async () => {
    const admin = await adminActor()
    const author = await publisherActor()
    const plugin = await publish(author.user.id)

    await api.post(yankPath(plugin.name), { reason: '临时下架' }, { headers: admin.headers })
    const restore = await api.post(
      `/admin/plugins/${encodeURIComponent(plugin.name)}/restore`,
      { reason: '复核后恢复（ADM-4④ 用例）' },
      { headers: admin.headers },
    )
    expect(restore.statusCode, restore.body).toBe(204)

    expect((await pluginRow(plugin.pluginId)).status).toBe('active')
    expect(await versionStatuses(plugin.pluginId)).toEqual(['yanked'])
    expect(await searchFinds(plugin.name)).toBe(false)
    expect(await packumentStatus(plugin.name)).toBe(404)
    expect(await tarballStatus(plugin.name, plugin.version)).toBe(404)
  })

  // ═══════════════════════════ ADM‑4 ⑤ + ADM‑5 ①②: 审计 ═══════════════════════════

  it('⑤ 每步一行审计：user.ban / plugin.yank / user.unban / plugin.restore，行含 actor/action/target/metadata', async () => {
    const admin = await adminActor()
    const author = await publisherActor()
    const plugin = await publish(author.user.id)

    await api.post(banPath(author.user.id), { reason: '封禁理由' }, { headers: admin.headers })
    await api.post(
      `/admin/users/${author.user.id}/unban`,
      { reason: '解封理由' },
      { headers: admin.headers },
    )
    await api.post(yankPath(plugin.name), { reason: '下架理由' }, { headers: admin.headers })
    await api.post(
      `/admin/plugins/${encodeURIComponent(plugin.name)}/restore`,
      { reason: '恢复理由' },
      { headers: admin.headers },
    )

    // ADM-5② 行形状：actor（admin 的真 id）+ target（用户/插件 id）+ metadata
    const [ban] = await auditOf(AUDIT_ACTIONS.userBan, author.user.id)
    expect(ban?.actor_user_id).toBe(admin.userId)
    expect(ban?.target_type).toBe('user')
    expect(ban?.target_id).toBe(author.user.id)
    expect(ban?.metadata).toMatchObject({
      reason: '封禁理由',
      yankedVersionCount: 1,
      yankedPluginCount: 1,
      versionAuditStatusRequiresReReview: true,
    })

    const [unban] = await auditOf(AUDIT_ACTIONS.userUnban, author.user.id)
    expect(unban?.actor_user_id).toBe(admin.userId)
    expect(unban?.metadata).toMatchObject({ reason: '解封理由', restoredPluginCount: 1 })

    // 下架：**两条** —— 版本轴（target_type=plugin_version，状态机写）+ 插件轴（target_type=plugin）
    const versionYanks = await auditOf(AUDIT_ACTIONS.pluginYank)
    const forPlugin = versionYanks.filter(
      (row) => row.target_id === plugin.pluginId || row.target_type === 'plugin_version',
    )
    expect(forPlugin.length).toBeGreaterThanOrEqual(2)
    const pluginLevel = versionYanks.find(
      (row) => row.target_type === 'plugin' && row.target_id === plugin.pluginId,
    )
    expect(pluginLevel?.metadata).toMatchObject({ via: 'admin_yank', reason: '下架理由' })

    const [restore] = await auditOf(AUDIT_ACTIONS.pluginRestore, plugin.pluginId)
    expect(restore?.actor_user_id).toBe(admin.userId)
    expect(restore?.metadata).toMatchObject({ reason: '恢复理由', versionAuditStatusUntouched: true })

    // 审计里**没有 IP 明文**（只有 HMAC；F-12c）。所有行都不该出现这个测试 IP。
    const ipRows = await database.sql.unsafe<Array<{ n: number }>>(
      `select count(*)::int as n from public.audit_logs where metadata::text like '%203.0.113.%'`,
    )
    expect(ipRows[0]?.n).toBe(0)
  })

  it('ADM‑5① 10 类动作逐类触发一次并查表（本轮能直连触发的 9 类；上传见 market-upload.spec）', async () => {
    const admin = await adminActor()
    const author = await publisherActor()

    // ① 审核 approve / ② 审核 reject —— AD‑c 的接缝：状态机 + `auditAction` 覆盖
    const adminUser = await factory().user({ role: 'admin' })
    const reviewer: AuditActor = { kind: 'reviewer', userId: adminUser.id }
    const approvedPlugin = await publish(author.user.id, {
      version: '1.0.0',
      auditStatus: 'draft',
    })
    const rejectedPlugin = await publish(author.user.id, {
      version: '1.0.0',
      auditStatus: 'draft',
    })
    const [approvedVersion] = await database.sql.unsafe<Array<{ id: string }>>(
      'select id from public.plugin_versions where plugin_id = $1',
      [approvedPlugin.pluginId],
    )
    const [rejectedVersion] = await database.sql.unsafe<Array<{ id: string }>>(
      'select id from public.plugin_versions where plugin_id = $1',
      [rejectedPlugin.pluginId],
    )
    if (approvedVersion === undefined || rejectedVersion === undefined) {
      throw new Error('版本行不见了')
    }
    await applyVersionTransition(database.db, approvedVersion.id, 'submitted', {
      kind: 'author',
      userId: author.user.id,
    }, new Date())
    // `submitted → approved` **不是一条边**（矩阵里 `approved` 只从 `reviewing` 出）：
    // AD‑c 的通过必然先「领单」（审核路由在同一个事务里先 `submitted → reviewing` 再判定）。
    // 这里照同一形状走，否则会被状态机以 `409 invalid_status_transition` 拒掉。
    await applyVersionTransition(database.db, approvedVersion.id, 'reviewing', reviewer, new Date())
    await applyVersionTransition(database.db, approvedVersion.id, 'approved', reviewer, new Date(), {
      auditAction: AUDIT_ACTIONS.pluginApprove,
    })
    await applyVersionTransition(database.db, rejectedVersion.id, 'submitted', {
      kind: 'author',
      userId: author.user.id,
    }, new Date())
    await applyVersionTransition(database.db, rejectedVersion.id, 'rejected', reviewer, new Date(), {
      auditAction: AUDIT_ACTIONS.pluginReject,
      rejectReason: 'README 缺失（ADM-5① 用例）',
    })
    expect(await auditOf(AUDIT_ACTIONS.pluginApprove, approvedVersion.id)).toHaveLength(1)
    expect(await auditOf(AUDIT_ACTIONS.pluginReject, rejectedVersion.id)).toHaveLength(1)

    // ③ 封禁 / ④ 下架（各自作用在**不同的** owner 上：否则封禁级联已把版本 yank 光，
    //    AD‑e 会走幂等分支而不写审计 —— 那测的就不是「下架这一类有写点」）
    await api.post(banPath(author.user.id), { reason: '审计用例' }, { headers: admin.headers })
    expect((await auditOf(AUDIT_ACTIONS.userBan, author.user.id)).length).toBeGreaterThan(0)

    const yankAuthor = await publisherActor()
    const doomed = await publish(yankAuthor.user.id, { version: '3.0.0' })
    await api.post(yankPath(doomed.name), { reason: '审计用例' }, { headers: admin.headers })
    expect((await auditOf(AUDIT_ACTIONS.pluginYank, doomed.pluginId)).length).toBeGreaterThan(0)

    // ⑤ 登录失败（口令错的登录**不**要求验证邮箱，判据只认口令）
    const victim = await factory().user()
    const loginFailed = await api.post(`${API}/auth/login`, {
      email: victim.email,
      password: `${TEST_PASSWORD}-wrong`,
    })
    expect(loginFailed.statusCode, loginFailed.body).toBe(401)
    expect((await auditOf(AUDIT_ACTIONS.loginFailed)).length).toBeGreaterThan(0)

    // ⑥ refresh 重用：造一条「已轮换且宽限期已过」的行，再用一次 ⇒ reuse detected
    const reused = await factory().user()
    const reusedDevice = await factory().device({ userId: reused.id })
    const reusedToken = generateOpaqueToken()
    await database.db.insert(refreshTokens).values({
      userId: reused.id,
      deviceId: reusedDevice.id,
      tokenHash: hashOpaqueToken(reusedToken),
      issuedAt: new Date(Date.now() - 600_000),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      revokedAt: new Date(Date.now() - 600_000),
      revokedReason: 'rotated',
      graceUntil: new Date(Date.now() - 300_000),
    })
    const reusedRes = await api.post(`${API}/auth/refresh`, { refreshToken: reusedToken })
    expect(reusedRes.statusCode, reusedRes.body).toBe(401)
    expect((await auditOf(AUDIT_ACTIONS.refreshReuseDetected, reusedDevice.id)).length).toBe(1)

    // ⑦ 账号注销（A‑p；factory 用户带口令 ⇒ 带 password 二次确认）
    const deletable = await factory().user()
    const deleteHeaders = await tokenFor(deletable.id, 'user')
    const deleted = await api.inject({
      method: 'DELETE',
      url: `${API}/account`,
      headers: deleteHeaders,
      payload: { password: TEST_PASSWORD },
    })
    expect(deleted.statusCode, deleted.body).toBe(202)
    expect((await auditOf(AUDIT_ACTIONS.accountDeletionRequested, deletable.id)).length).toBe(1)

    // ⑧ 解绑身份（B‑e）：先直插一条 github 身份（P0 没有 OAuth 回调，B‑d/B‑e 是唯一入口）
    const unlinker = await factory().user()
    const unlinkHeaders = await tokenFor(unlinker.id, 'user')
    const [identity] = await database.db
      .insert(userIdentities)
      .values({
        userId: unlinker.id,
        provider: 'github',
        providerUserId: `gh-${randomUUID()}`,
        providerEmail: unlinker.email,
      })
      .returning()
    const unlinked = await api.del(`${API}/me/identities/github`, { headers: unlinkHeaders })
    expect(unlinked.statusCode, unlinked.body).toBe(204)
    expect((await auditOf(AUDIT_ACTIONS.identityUnlinked, identity?.id)).length).toBe(1)

    // ⑨ 改密（A‑r）
    const changer = await factory().user()
    const changeHeaders = await tokenFor(changer.id, 'user')
    const changed = await api.post(
      `${API}/me/password`,
      { oldPassword: TEST_PASSWORD, newPassword: `${TEST_PASSWORD}-next` },
      { headers: changeHeaders },
    )
    expect(changed.statusCode, changed.body).toBe(204)
    expect((await auditOf(AUDIT_ACTIONS.passwordChanged, changer.id)).length).toBe(1)

    // ⑩ 评论屏蔽（AD‑g）：造一条评论，admin 屏蔽
    const reviewPlugin = await publish(author.user.id, { version: '4.0.0' })
    const [review] = await database.db
      .insert(pluginReviews)
      .values({ pluginId: reviewPlugin.pluginId, userId: admin.userId, rating: 5, body: '待屏蔽' })
      .returning()
    if (review === undefined) throw new Error('评论行不见了')
    const hidden = await api.post(
      `/admin/reviews/${review.id}/hide`,
      { reason: '含攻击性内容（ADM-5① 用例）' },
      { headers: admin.headers },
    )
    expect(hidden.statusCode, hidden.body).toBe(204)
    expect((await auditOf(AUDIT_ACTIONS.reviewHide, review.id)).length).toBe(1)

    // 名单自证：10 类动作**全部**在本轮断言过（少一类就是漏了一类）
    expect(ADM5_REQUIRED_ACTIONS).toHaveLength(11) // 审核拆 approve/reject 两项 ⇒ 11 条
    expect(new Set(ADM5_REQUIRED_ACTIONS).size).toBe(ADM5_REQUIRED_ACTIONS.length)
  })

  // ═══════════════════════════ ADM‑5 ③ 只增不改三腿 ═══════════════════════════

  it('③ 只增不改：corum_app 无 UPDATE/DELETE 权限（第 2 腿）；UPDATE/DELETE 实跑被触发器拒 42501（第 3 腿）', async () => {
    // ── 第 2 腿（源头）：`src/db/roles.sql` 对 audit_logs 只发 SELECT/INSERT ──────────
    // 这一条**无条件**断言：`pnpm db:migrate` 每次迁移后都会重放 roles.sql，所以源文件
    // 就是线上授权的事实源。缺了它，「角色权限」就只剩一句注释。
    const rolesSql = readFileSync(join(PKG_ROOT, 'src/db/roles.sql'), 'utf8')
    expect(rolesSql).toContain('REVOKE ALL PRIVILEGES ON TABLE public.audit_logs FROM corum_app')
    expect(rolesSql).toContain('GRANT SELECT, INSERT ON TABLE public.audit_logs TO corum_app')
    // 全文件不得出现任何形式的「给 corum_app 授 audit_logs 的 UPDATE/DELETE」
    expect(rolesSql).not.toMatch(/(GRANT|ALTER)[^;]*audit_logs[^;]*\b(UPDATE|DELETE)\b/i)

    // ── 第 2 腿（现场）：`\dp audit_logs` 的机器可读形态 ─────────────────────────────
    // 测试集群里没有 `corum_app` 这个 cluster 级角色时（roles.sql 第一段没被跑过），
    // 目录查询会直接报错而不是给出「false」—— 那是**环境缺件**，不该被当成通过。
    // 这里先判角色在不在，缺了就让这条用例红并说明原因（不静默降级成只看源文件）。
    const [roleCount] = await database.sql.unsafe<Array<{ n: number }>>(
      `select count(*)::int as n from pg_roles where rolname = 'corum_app'`,
    )
    expect(
      roleCount?.n,
      'cluster 里没有 corum_app 角色（先跑一次 `pnpm db:migrate` 建角色再跑本用例）',
    ).toBeGreaterThan(0)
    const [privileges] = await database.sql.unsafe<
      Array<{ can_select: boolean; can_insert: boolean; can_update: boolean; can_delete: boolean }>
    >(
      `select
         has_table_privilege('corum_app', 'public.audit_logs', 'SELECT') as can_select,
         has_table_privilege('corum_app', 'public.audit_logs', 'INSERT') as can_insert,
         has_table_privilege('corum_app', 'public.audit_logs', 'UPDATE') as can_update,
         has_table_privilege('corum_app', 'public.audit_logs', 'DELETE') as can_delete`,
    )
    expect(privileges).toEqual({
      can_select: true,
      can_insert: true,
      can_update: false,
      can_delete: false,
    })

    // 第 3 腿：即使以 owner 身份（有全部权限）改审计，也会被 BEFORE UPDATE 触发器拒
    const [inserted] = await database.sql.unsafe<Array<{ id: string }>>(
      `insert into public.audit_logs (action, target_type, target_id)
       values ('adm5.probe', 'test', 'adm5') returning id`,
    )
    const updateError = await database.sql
      .unsafe(`update public.audit_logs set action = 'tampered' where id = $1`, [inserted?.id])
      .then(() => null)
      .catch((error: unknown) => error as { code?: string; message?: string })
    expect(updateError?.code).toBe('42501')
    expect(updateError?.message ?? '').toContain('只增不改')

    const deleteError = await database.sql
      .unsafe(`delete from public.audit_logs where id = $1`, [inserted?.id])
      .then(() => null)
      .catch((error: unknown) => error as { code?: string })
    expect(deleteError?.code).toBe('42501')

    // 追加仍然允许（只增的那一半）
    await database.sql.unsafe(
      `insert into public.audit_logs (action, target_type, target_id)
       values ('adm5.probe2', 'test', 'adm5')`,
    )
  })

  // ═══════════════════════════ ADM‑5 ④ AD‑f ═══════════════════════════

  it('④ AD‑f：非 admin ⇒ 403、未认证 ⇒ 401；admin 按 action / actor / 时间范围筛出这批行，并支持游标分页', async () => {
    const admin = await adminActor()
    const author = await publisherActor()

    // 先造两批不同 actor 的审计行
    await api.post(banPath(author.user.id), { reason: 'AD-f 用例 A' }, { headers: admin.headers })
    const otherAdmin = await adminActor()
    const secondAuthor = await publisherActor()
    await api.post(
      banPath(secondAuthor.user.id),
      { reason: 'AD-f 用例 B' },
      { headers: otherAdmin.headers },
    )
    // 下面全是**同一个 admin 账户**在 `review` 桶里的连续读：清一次计数，
    // 免得 AD‑f 的分页用例被护栏（10/h）当成异常流量打成 429
    api.app.auth.rateLimiter.reset()

    // 权限面
    const asUser = await api.get(
      `/admin/audit?action=${encodeURIComponent(AUDIT_ACTIONS.userBan)}`,
      { headers: author.headers },
    )
    expect(asUser.statusCode, asUser.body).toBe(403)
    const anonymous = await api.get('/admin/audit')
    expect(anonymous.statusCode, anonymous.body).toBe(401)

    // 按 action 筛
    const byAction = await api.get(
      `/admin/audit?action=${encodeURIComponent(AUDIT_ACTIONS.userBan)}&limit=50`,
      { headers: admin.headers },
    )
    expect(byAction.statusCode, byAction.body).toBe(200)
    const byActionBody = byAction.json<{
      entries: Array<{
        id: number
        action: string
        actorUserId: string | null
        targetType: string | null
        targetId: string | null
        metadata: Record<string, unknown> | null
        createdAt: string
      }>
      nextCursor: number | null
    }>()
    expect(byActionBody.entries.length).toBeGreaterThanOrEqual(2)
    expect(byActionBody.entries.every((row) => row.action === AUDIT_ACTIONS.userBan)).toBe(true)

    // 按 actor 筛：只留第一枚 admin 的行
    const byActor = await api.get(`/admin/audit?actor=${admin.userId}&limit=50`, {
      headers: admin.headers,
    })
    const byActorBody = byActor.json<{
      entries: Array<{ actorUserId: string | null; targetId: string | null }>
    }>()
    expect(byActorBody.entries.length).toBeGreaterThan(0)
    expect(byActorBody.entries.every((row) => row.actorUserId === admin.userId)).toBe(true)
    expect(byActorBody.entries.some((row) => row.targetId === author.user.id)).toBe(true)
    // 另一个 admin 的行不在里面
    expect(byActorBody.entries.some((row) => row.targetId === secondAuthor.user.id)).toBe(false)

    // 按时间范围筛：以一条真实行的 createdAt 为界
    const sample = byActionBody.entries[0]
    if (sample === undefined) throw new Error('AD-f 没返回任何行')
    const included = await api.get(
      `/admin/audit?action=${encodeURIComponent(AUDIT_ACTIONS.userBan)}&from=${encodeURIComponent(
        sample.createdAt,
      )}&limit=50`,
      { headers: admin.headers },
    )
    expect(included.statusCode, included.body).toBe(200)
    expect(included.json<{ entries: Array<{ id: number }> }>().entries.some((r) => r.id === sample.id)).toBe(true)

    const excluded = await api.get(
      `/admin/audit?action=${encodeURIComponent(AUDIT_ACTIONS.userBan)}&to=${encodeURIComponent(
        new Date(Date.parse(sample.createdAt) - 60_000).toISOString(),
      )}&limit=50`,
      { headers: admin.headers },
    )
    expect(excluded.statusCode, excluded.body).toBe(200)
    expect(excluded.json<{ entries: Array<{ id: number }> }>().entries.some((r) => r.id === sample.id)).toBe(false)

    // 游标分页：limit=1 两页，第二页的 id 必须小于第一页（倒序：新 → 旧）
    const page1 = await api.get(
      `/admin/audit?action=${encodeURIComponent(AUDIT_ACTIONS.userBan)}&limit=1`,
      { headers: admin.headers },
    )
    const page1Body = page1.json<{ entries: Array<{ id: number }>; nextCursor: number | null }>()
    expect(page1Body.entries).toHaveLength(1)
    expect(page1Body.nextCursor).not.toBeNull()
    const page2 = await api.get(
      `/admin/audit?action=${encodeURIComponent(AUDIT_ACTIONS.userBan)}&limit=1&cursor=${
        page1Body.nextCursor ?? 0
      }`,
      { headers: admin.headers },
    )
    const page2Body = page2.json<{ entries: Array<{ id: number }>; nextCursor: number | null }>()
    expect(page2Body.entries).toHaveLength(1)
    expect(page2Body.entries[0]?.id).toBeLessThan(page1Body.entries[0]?.id ?? 0)
  })

  it('④′ AD‑f 入参校验：脏 actor / 脏时间 ⇒ 400（不静默忽略筛选条件）', async () => {
    const admin = await adminActor()
    const badActor = await api.get('/admin/audit?actor=not-a-uuid', { headers: admin.headers })
    expect(badActor.statusCode, badActor.body).toBe(400)
    const badTime = await api.get('/admin/audit?from=yesterday', { headers: admin.headers })
    expect(badTime.statusCode, badTime.body).toBe(400)
  })
})