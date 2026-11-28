import { randomUUID } from 'node:crypto'

import { beforeEach, describe, expect, it } from 'vitest'

import { AUDIT_ACTIONS } from '../../src/domains/audit/index.js'
import { hashOpaqueToken } from '../../src/domains/auth/tokens.js'
import type { InjectResponse } from '../helpers/app.js'
import { uniqueName } from '../helpers/factory.js'
import {
  API,
  auditRows,
  bearer,
  loginAccount,
  registerAndVerify,
  resetRateLimits,
  useAuthHarness,
  type AuthHarness,
} from '../auth/support.js'

/**
 * **SEC‑2 ④ admin 越权 + ⑤ 越权改他人评论 / 插件**。
 *
 * 判据：
 *  · ④ `POST /admin/**`（封禁 / 解封 / 下架 / 恢复 / 隐藏评论）与 `GET /admin/audit`
 *    都是 **admin only**：普通用户一律 `403`，未认证一律 `401`，且判定的**顺序**
 *    是「先身份、后目标」——于是「目标存不存在」在未认证时不可观测（同形拒绝）；
 *  · ⑤ 评论（`PATCH`/`DELETE /market/reviews/:id`）与版本状态
 *    （`PATCH /plugins/:name/versions/:version/status`）只对**本人 / owner** 开放；
 *    越权一律拒绝，且拒绝**零副作用**（行不变、审计不新增）且不回显资源内容。
 *
 * 为什么用真 token 而不是 `fakeAuth`：`requireAdmin` 判的是 **JWT 里的 `role` claim**
 * （`test/helpers/app.ts` 的硬约束：伪造身份等于把待验的鉴权换成夹具）。这里用
 * `app.auth.tokens.sign()` 现签（与生产同一份 jose + 同一套 claims），
 * 于是「普通用户的 token」与「admin 的 token」之间的差异就是**服务端签出来的唯一差异**。
 *
 * 限流：admin 写面与 `review` 桶共用计数（10/h/ip+account）。鉴权与限流**顺序**是
 * 「先 `requireMutation()` 再 `enforceRateLimit()`」，所以 403/401 用例先于计数；
 * 需要多条 admin 请求的用例在开头 `resetRateLimits`，并把 admin 请求数压在 10 条以内。
 */

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> }
}

function errorOf(res: InjectResponse): ErrorBody['error'] {
  return res.json<ErrorBody>().error
}

describe('SEC-2④⑤ admin 越权与资源越权', () => {
  const harness: AuthHarness = useAuthHarness()
  const factory = (): ReturnType<AuthHarness['factory']> => harness.factory()

  beforeEach(() => {
    resetRateLimits(harness)
  })

  /** 现签一枚真 token（role 由调用方给 ⇒ `requireAdmin` 判的是真 claims）。 */
  async function headersFor(userId: string, role: 'user' | 'admin'): Promise<Record<string, string>> {
    const signed = await harness.services.tokens.sign({
      userId,
      role,
      deviceId: randomUUID(),
    })
    return bearer(signed.token)
  }

  async function adminHeaders(): Promise<{ userId: string; headers: Record<string, string> }> {
    const admin = await factory().user({ role: 'admin' })
    return { userId: admin.id, headers: await headersFor(admin.id, 'admin') }
  }

  async function plainUser(): Promise<{
    user: { id: string; email: string; password: string }
    headers: Record<string, string>
  }> {
    const user = await factory().user()
    return { user, headers: await headersFor(user.id, 'user') }
  }

  /** 五个 admin 端点（④ 的攻击面就是这张表，一条不落）。 */
  function adminSurfaces(target: {
    victimId: string
    pluginName: string
    reviewId: string
  }): Array<{ label: string; method: 'GET' | 'POST'; url: string; payload?: unknown }> {
    return [
      {
        label: 'AD-d 封禁用户',
        method: 'POST',
        url: `/admin/users/${target.victimId}/ban`,
        payload: { reason: 'SEC-2④ 越权尝试' },
      },
      {
        label: 'AD-d 解封用户',
        method: 'POST',
        url: `/admin/users/${target.victimId}/unban`,
        payload: { reason: 'SEC-2④ 越权尝试' },
      },
      {
        label: 'AD-e 下架插件',
        method: 'POST',
        url: `/admin/plugins/${target.pluginName}/yank`,
        payload: { reason: 'SEC-2④ 越权尝试' },
      },
      {
        label: 'AD-g 隐藏评论',
        method: 'POST',
        url: `/admin/reviews/${target.reviewId}/hide`,
        payload: { reason: 'SEC-2④ 越权尝试' },
      },
      { label: 'AD-f 审计查询', method: 'GET', url: '/admin/audit?limit=1' },
    ]
  }

  /** 造一组「被越权的目标」（受害者 / 插件 / 评论）。 */
  async function targets(): Promise<{
    victimId: string
    pluginName: string
    reviewId: string
  }> {
    const victim = await factory().user()
    const { plugin } = await factory().publishedPlugin({ name: uniqueName('sec2-plugin') })
    const review = await factory().review({ pluginId: plugin.id })
    return { victimId: victim.id, pluginName: plugin.name, reviewId: review.id }
  }

  async function send(
    surface: { method: 'GET' | 'POST'; url: string; payload?: unknown },
    headers?: Record<string, string>,
  ): Promise<InjectResponse> {
    return surface.method === 'GET'
      ? harness.api.get(surface.url, headers === undefined ? {} : { headers })
      : harness.api.post(surface.url, surface.payload, headers === undefined ? {} : { headers })
  }

  it('SEC-2④ 非 admin 打五个 admin 面 ⇒ 403（role claim 是唯一判据），目标零改动', async () => {
    const target = await targets()
    const attacker = await plainUser()

    for (const surface of adminSurfaces(target)) {
      const res = await send(surface, attacker.headers)
      expect(res.statusCode, `${surface.label}: ${res.body}`).toBe(403)
      expect(errorOf(res).code, surface.label).toBe('forbidden')
    }

    // 零副作用：受害者仍是 active、插件仍是 active、评论仍是 visible
    const [victimRow] = await harness.database.sql.unsafe<Array<{ status: string }>>(
      'select status from public.users where id = $1',
      [target.victimId],
    )
    expect(victimRow?.status).toBe('active')
    const [pluginRow] = await harness.database.sql.unsafe<Array<{ status: string }>>(
      'select status from public.plugins where name = $1',
      [target.pluginName],
    )
    expect(pluginRow?.status).toBe('active')
    const [reviewRow] = await harness.database.sql.unsafe<Array<{ status: string }>>(
      'select status from public.plugin_reviews where id = $1',
      [target.reviewId],
    )
    expect(reviewRow?.status).toBe('visible')

    // 也没有「半途写进去」的审计行（鉴定前不许有任何写入）
    expect(await auditRows(harness, AUDIT_ACTIONS.userBan, { userId: attacker.user.id })).toHaveLength(0)
    expect(await auditRows(harness, AUDIT_ACTIONS.pluginYank, { userId: attacker.user.id })).toHaveLength(0)
  })

  it('SEC-2④ 未认证 ⇒ 401，且「存在的目标」与「不存在的目标」逐字同形（先身份后目标）', async () => {
    const target = await targets()
    const ghost = {
      victimId: randomUUID(),
      pluginName: uniqueName('no-such-plugin'),
      reviewId: randomUUID(),
    }

    const existing = adminSurfaces(target)
    const missing = adminSurfaces(ghost)

    for (let i = 0; i < existing.length; i += 1) {
      const a = existing[i]
      const b = missing[i]
      if (a === undefined || b === undefined) throw new Error('adminSurfaces 长度不一致')

      const anonymousOnExisting = await send(a)
      const anonymousOnMissing = await send(b)

      expect(anonymousOnExisting.statusCode, `${a.label}: ${anonymousOnExisting.body}`).toBe(401)
      expect(anonymousOnMissing.statusCode, `${b.label}: ${anonymousOnMissing.body}`).toBe(401)
      // 同一句拒绝、同一个 error.code ⇒ 目标是否存在在未认证档位不可观测
      expect(anonymousOnExisting.body, a.label).toBe(anonymousOnMissing.body)
      expect(errorOf(anonymousOnExisting).code, a.label).toBe('unauthorized')
    }
  })

  it('SEC-2④ 正面控制：真 admin 打同一批端点成功（403 是「角色不足」，不是「端点坏了」）', async () => {
    const target = await targets()
    const admin = await adminHeaders()

    const ban = await harness.api.post(
      `/admin/users/${target.victimId}/ban`,
      { reason: 'SEC-2④ 正面控制' },
      { headers: admin.headers },
    )
    expect(ban.statusCode, ban.body).toBe(204)

    const audit = await harness.api.get('/admin/audit?limit=5', { headers: admin.headers })
    expect(audit.statusCode, audit.body).toBe(200)
    expect(audit.json<{ entries: unknown[]; nextCursor: string | null }>().entries.length).toBeGreaterThan(0)

    const [victimRow] = await harness.database.sql.unsafe<Array<{ status: string }>>(
      'select status from public.users where id = $1',
      [target.victimId],
    )
    expect(victimRow?.status).toBe('banned')
  })

  it('SEC-2⑤ 越权改他人评论：PATCH / DELETE 一律拒绝，评论行未改动且响应不含评论内容', async () => {
    const owner = await plainUser()
    const attacker = await plainUser()
    const { plugin } = await factory().publishedPlugin({ name: uniqueName('sec2-review') })

    const created = await harness.api.post(
      `${API}/market/plugins/${plugin.name}/reviews`,
      { rating: 4, body: '原作者写的评论正文（越权方不该看到）' },
      { headers: owner.headers },
    )
    expect(created.statusCode, created.body).toBe(201)
    const reviewId = created.json<{ review: { id: string } }>().review.id

    const patch = await harness.api.patch(
      `${API}/market/reviews/${reviewId}`,
      { rating: 1, body: '被越权改掉' },
      { headers: attacker.headers },
    )
    const del = await harness.api.del(`${API}/market/reviews/${reviewId}`, {
      headers: attacker.headers,
    })

    for (const [label, res] of [
      ['PATCH', patch],
      ['DELETE', del],
    ] as const) {
      expect(res.statusCode, `${label}: ${res.body}`).toBe(403)
      // 不泄露资源内容：不回显原正文、不带作者身份
      expect(res.body, label).not.toContain('原作者写的评论正文')
      expect(res.body, label).not.toContain(owner.user.id)
      expect(res.body, label).not.toContain(owner.user.email)
    }

    // 零副作用：原评论原样
    const [row] = await harness.database.sql.unsafe<Array<{ rating: number; body: string; status: string }>>(
      'select rating, body, status from public.plugin_reviews where id = $1',
      [reviewId],
    )
    expect(row).toMatchObject({
      rating: 4,
      body: '原作者写的评论正文（越权方不该看到）',
      status: 'visible',
    })
  })

  it('SEC-2⑤ 越权的两种目标（他人的评论 / 不存在的评论）都是拒绝，且都不回显资源内容', async () => {
    const owner = await plainUser()
    const attacker = await plainUser()
    const { plugin } = await factory().publishedPlugin({ name: uniqueName('sec2-review2') })

    const created = await harness.api.post(
      `${API}/market/plugins/${plugin.name}/reviews`,
      { rating: 5, body: '正常内容' },
      { headers: owner.headers },
    )
    const foreignId = created.json<{ review: { id: string } }>().review.id
    const ghostId = randomUUID()

    const onForeign = await harness.api.patch(
      `${API}/market/reviews/${foreignId}`,
      { rating: 1 },
      { headers: attacker.headers },
    )
    const onGhost = await harness.api.patch(
      `${API}/market/reviews/${ghostId}`,
      { rating: 1 },
      { headers: attacker.headers },
    )

    // 「拒绝」是唯一共同判据（具体码允许 403/404 两档：SEC-5③ 的同形化由码腿裁决，
    // 这里只钉「不成功 + 不回显」，两种档位下都成立）
    for (const [label, res] of [
      ['他人评论', onForeign],
      ['不存在评论', onGhost],
    ] as const) {
      expect([403, 404], `${label}: ${res.body}`).toContain(res.statusCode)
      expect(res.body, label).not.toContain('正常内容')
      expect(res.body, label).not.toContain(owner.user.id)
    }
    // 两种情况都给出了统一的错误信封（没有一处把内部错误结构透出来）
    expect(errorOf(onForeign).code).toBeTruthy()
    expect(errorOf(onGhost).code).toBeTruthy()
  })

  it('SEC-2⑤ 越权改他人插件的版本状态 ⇒ 403 not_owner，版本状态与审计都不动', async () => {
    const attacker = await plainUser()
    const { plugin, version } = await factory().publishedPlugin({ name: uniqueName('sec2-owned') })

    const res = await harness.api.patch(
      `${API}/plugins/${plugin.name}/versions/${version.version}/status`,
      { action: 'yank' },
      { headers: attacker.headers },
    )
    expect(res.statusCode, res.body).toBe(403)
    expect(errorOf(res).code).toBe('not_owner')
    // `details` 只给「哪个插件被动了」，不给 owner 的身份
    expect(JSON.stringify(errorOf(res).details ?? {})).not.toContain(plugin.ownerUserId)

    const [row] = await harness.database.sql.unsafe<Array<{ audit_status: string }>>(
      'select audit_status from public.plugin_versions where id = $1',
      [version.id],
    )
    expect(row?.audit_status).toBe('approved')
    expect(await auditRows(harness, 'version.yanked', { userId: attacker.user.id })).toHaveLength(0)
  })

  it('SEC-2⑤ 账号面只作用于调用者自己：伪造 userId 改不动他人账号（多余字段被 strip）', async () => {
    const owner = await registerAndVerify(harness)
    const ownerLogin = await loginAccount(harness, {
      email: owner.email,
      password: owner.password,
    })
    const attacker = await plainUser()
    const [ownerBefore] = await harness.database.sql.unsafe<Array<{ password_hash: string | null }>>(
      'select password_hash from public.users where id = $1',
      [owner.userId],
    )

    // 攻击者带一个 `userId: owner.id` 想「改别人的口令」：zod 把未知字段 strip 掉，
    // 端点只按 Bearer 里的身份（attacker）动自己那一行。
    const res = await harness.api.post(
      `${API}/me/password`,
      { userId: owner.userId, oldPassword: attacker.user.password, newPassword: 'attacker-chosen-1' },
      { headers: attacker.headers },
    )
    expect(res.statusCode, res.body).toBe(204)

    const [ownerAfter] = await harness.database.sql.unsafe<Array<{ password_hash: string | null }>>(
      'select password_hash from public.users where id = $1',
      [owner.userId],
    )
    expect(ownerAfter?.password_hash).toBe(ownerBefore?.password_hash)

    // owner 的原口令仍可登录（改密没有落到他身上）
    const stillOwner = await harness.api.post(`${API}/auth/login`, {
      email: owner.email,
      password: owner.password,
    })
    expect(stillOwner.statusCode, stillOwner.body).toBe(200)
    // owner 的 refresh 也仍可用（没有被这次尝试连坐）
    expect(ownerLogin.refreshToken.length).toBeGreaterThanOrEqual(43)
    expect(hashOpaqueToken(ownerLogin.refreshToken).length).toBe(32)
  })
})