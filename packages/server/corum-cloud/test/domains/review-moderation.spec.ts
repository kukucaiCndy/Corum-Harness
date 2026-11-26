import { beforeEach, describe, expect, it } from 'vitest'

import { createWebSession, WEB_SESSION_COOKIE_NAME } from '../../src/domains/auth/web-session.js'
import { createClock } from '../../src/domains/auth/clock.js'
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, createCsrfToken } from '../../src/http/csrf.js'
import { createFactory, uniqueName } from '../helpers/factory.js'
import type { InjectResponse } from '../helpers/app.js'
import {
  API,
  auditRows,
  bearer,
  loginAccount,
  registerAndVerify,
  resetRateLimits,
  useAuthHarness,
} from '../auth/support.js'

/**
 * **MK‑13 · 评论审核态与屏蔽 + AD‑g 端点 + 举报最小化**
 * （`steps/step-04-market-core.md` MK‑13①–⑤，事实源 `reference/api.md` §5.5 AD‑g）。
 *
 * | 判据 | 用例 |
 * |---|---|
 * | ① 被屏蔽评论不出现在公开列表、不计入 `average`/`count`/`distribution` | 「① 屏蔽后…」 |
 * | ② 屏蔽动作写 `audit_logs(review.hide)` | 「② 审计…」 |
 * | ③ `POST /admin/reviews/:id/hide` 存在且可用（admin only，非 admin 403） | 「③ 权限矩阵」 |
 * | ④ `{hide:false}` 恢复并**重新计数** | 「④ 撤销…」 |
 * | ⑤ 举报最小化（`audit_logs(review.report)`，不建表） | 「⑤ 举报…」 |
 *
 * ## 为什么全部走真路由 + 真 token
 *
 * AD‑g 是**权限判据**本身（「admin only」），用 `fakeAuth` 伪造 actor 验它等于把待验的鉴权
 * 换成夹具（`test/helpers/app.ts` 的硬约束）。因此：真注册 → 真验证邮箱 → 把 `users.role`
 * 改成 `admin` → 真登录拿 access token（`role` 进 JWT claims，`login.ts:129`）。
 *
 * **WebSession 面**（浏览器）同样真：`createWebSession()` 建真会话行、`corum_session`
 * cookie 带着真 secret 进来；CSRF 用真的 `corum_csrf` cookie + `X-CSRF-Token` 头
 * （双提交的两半都是生产机制，没有一条断言靠注释成立）。
 *
 * 限流：`review` 桶是 10/小时（ip+account），本文件的用例会连续打多次写端点 ⇒
 * 每个用例前 `resetRateLimits()`（与 `review.spec.ts` / `search.spec.ts` 同一纪律）。
 */
describe('MK-13 · 评论审核态与 AD-g 屏蔽（真 token、真路由）', () => {
  const harness = useAuthHarness()
  const factory = () => createFactory(harness.database.db)

  beforeEach(() => {
    resetRateLimits(harness)
  })

  /** 一个公开可见的插件（`status='active'` + 一个 approved 版本）。 */
  async function publicPlugin(): Promise<{ id: string; name: string; ownerUserId: string }> {
    const { plugin } = await factory().publishedPlugin({ name: uniqueName('moderated-plugin') })
    return { id: plugin.id, name: plugin.name, ownerUserId: plugin.ownerUserId }
  }

  /** 真注册 + 真验证 + 真登录；`role: 'admin'` 时先把库里的 `users.role` 改成 admin 再登录。 */
  async function signedIn(
    role: 'user' | 'admin' = 'user',
  ): Promise<{ userId: string; headers: Record<string, string> }> {
    const account = await registerAndVerify(harness)
    if (role === 'admin') {
      await harness.database.sql.unsafe(`update public.users set role = 'admin' where id = $1`, [
        account.userId,
      ])
    }
    const session = await loginAccount(harness, { email: account.email, password: account.password })
    return { userId: account.userId, headers: bearer(session.accessToken) }
  }

  function reviewsPath(name: string): string {
    return `${API}/market/plugins/${name}/reviews`
  }

  function hidePath(reviewId: string): string {
    return `/admin/reviews/${reviewId}/hide`
  }

  function reportPath(reviewId: string): string {
    return `${API}/market/reviews/${reviewId}/report`
  }

  function errorOf(res: InjectResponse): { code: string; message: string } {
    return res.json<{ error: { code: string; message: string } }>().error
  }

  /** 评论的聚合读面（R‑a）。 */
  async function aggregateOf(
    name: string,
  ): Promise<{
    average: number | null
    count: number
    distribution: Record<string, number>
    ids: string[]
  }> {
    const res = await harness.api.get(reviewsPath(name))
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json<{
      average: number | null
      count: number
      distribution: Record<string, number>
      reviews: Array<{ id: string }>
    }>()
    return {
      average: body.average,
      count: body.count,
      distribution: body.distribution,
      ids: body.reviews.map((review) => review.id),
    }
  }

  /** 造一条评论（直插库：本文件测的是审核，不是 R‑b 的提交面）。 */
  async function seedReview(
    pluginId: string,
    rating: number,
    body = '待审核的评论',
  ): Promise<string> {
    const review = await factory().review({ pluginId, rating, body })
    return review.id
  }

  it('① 屏蔽后：公开列表不含它，average / count / distribution 都不再计入', async () => {
    const plugin = await publicPlugin()
    const admin = await signedIn('admin')
    // 5 / 3 / 1 三条可见评论 ⇒ average=3、count=3，分布各一；再屏蔽那条 5 星
    const hidden = await seedReview(plugin.id, 5, '这条会被屏蔽')
    await seedReview(plugin.id, 3)
    await seedReview(plugin.id, 1)

    const before = await aggregateOf(plugin.name)
    expect(before.count).toBe(3)
    expect(before.average).toBe(3)
    expect(before.ids).toContain(hidden)

    const res = await harness.api.post(
      hidePath(hidden),
      { reason: '含攻击性内容（MK-13① 用例）' },
      { headers: admin.headers },
    )
    expect(res.statusCode, res.body).toBe(204)

    const after = await aggregateOf(plugin.name)
    // ① 列表：被屏蔽的那条不见了
    expect(after.ids).not.toContain(hidden)
    // ① 聚合：count 从 3 变 2、(3+1)/2 = 2、5 星那一格归零
    expect(after.count).toBe(2)
    expect(after.average).toBe(2)
    expect(after.distribution).toEqual({ '1': 1, '2': 0, '3': 1, '4': 0, '5': 0 })
    expect(Object.values(after.distribution).reduce((sum, n) => sum + n, 0)).toBe(after.count)

    // 行没被删（审核要能复核），只是 status 变了
    const [row] = await harness.database.sql.unsafe<Array<{ status: string }>>(
      'select status from public.plugin_reviews where id = $1',
      [hidden],
    )
    expect(row?.status).toBe('hidden')
  })

  it('② 屏蔽写 audit_logs(review.hide)：target 是评论 id、metadata 带 hide/reason 且**不含正文**', async () => {
    const plugin = await publicPlugin()
    const admin = await signedIn('admin')
    const reviewId = await seedReview(plugin.id, 4, '正文绝不该进审计表')

    await harness.api.post(
      hidePath(reviewId),
      { reason: '垃圾广告' },
      { headers: admin.headers },
    )

    const rows = await auditRows(harness, 'review.hide', {
      userId: admin.userId,
      targetId: reviewId,
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.metadata).toMatchObject({
      hide: true,
      reason: '垃圾广告',
      pluginId: plugin.id,
      rating: 4,
      previousStatus: 'visible',
    })
    // 审计只增不改 ⇒ 用户正文（PII/长文）绝不进 metadata
    expect(JSON.stringify(rows[0]?.metadata)).not.toContain('正文绝不该进审计表')
  })

  it('③ AD-g 存在且 admin only：无凭证 401、非 admin 403、坏 token 401、非 uuid 400、不存在 404', async () => {
    const plugin = await publicPlugin()
    const reviewId = await seedReview(plugin.id, 2)
    const member = await signedIn('user')
    const admin = await signedIn('admin')

    // 端点存在：admin 真的能改状态（204 而不是 404 路由不存在）
    const ok = await harness.api.post(
      hidePath(reviewId),
      { reason: '先证明端点存在' },
      { headers: admin.headers },
    )
    expect(ok.statusCode, ok.body).toBe(204)

    // 无凭证 ⇒ 401（不是 404：路由在，缺身份）
    const anonymous = await harness.api.post(hidePath(reviewId), { reason: '匿名' })
    expect(anonymous.statusCode, anonymous.body).toBe(401)
    expect(errorOf(anonymous).code).toBe('unauthorized')

    // 普通用户 ⇒ 403 forbidden（**权限判据本体**：非 admin 一律 403）
    const other = await seedReview(plugin.id, 3)
    const forbidden = await harness.api.post(
      hidePath(other),
      { reason: '普通用户想屏蔽' },
      { headers: member.headers },
    )
    expect(forbidden.statusCode, forbidden.body).toBe(403)
    expect(errorOf(forbidden).code).toBe('forbidden')
    // 403 的那次**一个字节都没落库**：评论仍是 visible，也没有审计
    const [untouched] = await harness.database.sql.unsafe<Array<{ status: string }>>(
      'select status from public.plugin_reviews where id = $1',
      [other],
    )
    expect(untouched?.status).toBe('visible')
    expect(await auditRows(harness, 'review.hide', { targetId: other })).toHaveLength(0)

    // 坏 token ⇒ 401 token_invalid（与 /api/v1/** 同一套分档）
    const bogus = await harness.api.post(
      hidePath(other),
      { reason: '坏 token' },
      { headers: { authorization: 'Bearer not-a-jwt' } },
    )
    expect(bogus.statusCode, bogus.body).toBe(401)
    expect(errorOf(bogus).code).toBe('token_invalid')

    // 路径不是 uuid ⇒ 400；uuid 但评论不存在 ⇒ 404
    const badId = await harness.api.post(
      '/admin/reviews/not-a-uuid/hide',
      { reason: '坏 id' },
      { headers: admin.headers },
    )
    expect(badId.statusCode, badId.body).toBe(400)
    expect(errorOf(badId).code).toBe('validation_failed')

    const missing = await harness.api.post(
      hidePath('33333333-3333-4333-8333-333333333333'),
      { reason: '这条不存在' },
      { headers: admin.headers },
    )
    expect(missing.statusCode, missing.body).toBe(404)
    expect(errorOf(missing).code).toBe('not_found')

    // reason 是必填（契约 reviewHideRequestSchema）⇒ 缺它 400，不能「静默无理由屏蔽」
    const noReason = await harness.api.post(hidePath(other), { hide: true }, { headers: admin.headers })
    expect(noReason.statusCode, noReason.body).toBe(400)
    expect(errorOf(noReason).code).toBe('validation_failed')
  })

  it('② 幂等：重复屏蔽同一个评论 ⇒ 仍 204，但**不再**多写一条审计', async () => {
    const plugin = await publicPlugin()
    const admin = await signedIn('admin')
    const reviewId = await seedReview(plugin.id, 5)

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const res = await harness.api.post(
        hidePath(reviewId),
        { reason: '重复屏蔽' },
        { headers: admin.headers },
      )
      expect(res.statusCode, `第 ${attempt + 1} 次：${res.body}`).toBe(204)
    }

    const rows = await auditRows(harness, 'review.hide', {
      userId: admin.userId,
      targetId: reviewId,
    })
    expect(rows, '「状态只变了一次」必须只有一条审计').toHaveLength(1)
  })

  it('④ {hide:false} 撤销：重新出现在列表并重新计入 average/count/distribution', async () => {
    const plugin = await publicPlugin()
    const admin = await signedIn('admin')
    const reviewId = await seedReview(plugin.id, 4)
    await seedReview(plugin.id, 2)

    await harness.api.post(hidePath(reviewId), { reason: '先屏蔽' }, { headers: admin.headers })
    const hidden = await aggregateOf(plugin.name)
    expect(hidden.count).toBe(1)
    expect(hidden.average).toBe(2)
    expect(hidden.ids).not.toContain(reviewId)

    const restored = await harness.api.post(
      hidePath(reviewId),
      { hide: false, reason: '复核后恢复（申诉成立）' },
      { headers: admin.headers },
    )
    expect(restored.statusCode, restored.body).toBe(204)

    const after = await aggregateOf(plugin.name)
    // ④ 「恢复**并重新计数**」：count 回到 2、(4+2)/2 = 3、4 星那格回到 1
    expect(after.count).toBe(2)
    expect(after.average).toBe(3)
    expect(after.distribution).toEqual({ '1': 0, '2': 1, '3': 0, '4': 1, '5': 0 })
    expect(after.ids).toContain(reviewId)

    // 同一 action、两个方向（AD-g 只登记了 review.hide 一个名字）⇒ 用 metadata.hide 区分
    const rows = await auditRows(harness, 'review.hide', {
      userId: admin.userId,
      targetId: reviewId,
    })
    expect(rows.map((row) => row.metadata?.['hide'])).toEqual([true, false])
    expect(rows[1]?.metadata).toMatchObject({ reason: '复核后恢复（申诉成立）', previousStatus: 'hidden' })

    // 再撤一次是幂等的（本来就是 visible）⇒ 不写第三条审计
    expect(
      (
        await harness.api.post(
          hidePath(reviewId),
          { hide: false, reason: '重复撤销' },
          { headers: admin.headers },
        )
      ).statusCode,
    ).toBe(204)
    expect(
      await auditRows(harness, 'review.hide', { userId: admin.userId, targetId: reviewId }),
    ).toHaveLength(2)
  })

  it('④ 撤销后作者自己的 DELETE 仍按本人语义工作（审核态与归属不互相污染）', async () => {
    const plugin = await publicPlugin()
    const admin = await signedIn('admin')
    const author = await signedIn('user')
    // 作者自己发一条（真 POST），admin 屏蔽，再撤销 ⇒ 作者仍能删自己这条
    const created = await harness.api.post(
      reviewsPath(plugin.name),
      { rating: 2, body: '作者视角' },
      { headers: author.headers },
    )
    const reviewId = created.json<{ review: { id: string } }>().review.id

    await harness.api.post(hidePath(reviewId), { reason: '屏蔽' }, { headers: admin.headers })
    await harness.api.post(
      hidePath(reviewId),
      { hide: false, reason: '撤销' },
      { headers: admin.headers },
    )
    const del = await harness.api.del(`${API}/market/reviews/${reviewId}`, {
      headers: author.headers,
    })
    expect(del.statusCode, del.body).toBe(204)
    expect((await aggregateOf(plugin.name)).count).toBe(0)
  })

  it('③ WebSession + CSRF：缺 CSRF ⇒ 403 csrf_failed（一个字节都不落库），带 CSRF ⇒ 204', async () => {
    const plugin = await publicPlugin()
    const admin = await signedIn('admin')
    const reviewId = await seedReview(plugin.id, 5)

    // 真会话行（`web_sessions`），cookie 里放它的 secret
    const session = await createWebSession(
      { db: harness.database.db, clock: createClock() },
      { userId: admin.userId },
    )
    const sessionCookie = { [WEB_SESSION_COOKIE_NAME]: session.secret }

    const withoutCsrf = await harness.api.post(
      hidePath(reviewId),
      { reason: '浏览器面没带 CSRF' },
      { cookies: sessionCookie },
    )
    expect(withoutCsrf.statusCode, withoutCsrf.body).toBe(403)
    expect(errorOf(withoutCsrf).code).toBe('csrf_failed')
    const [stillVisible] = await harness.database.sql.unsafe<Array<{ status: string }>>(
      'select status from public.plugin_reviews where id = $1',
      [reviewId],
    )
    expect(stillVisible?.status, 'CSRF 失败不得产生任何写入').toBe('visible')
    expect(await auditRows(harness, 'review.hide', { targetId: reviewId })).toHaveLength(0)

    // 双提交：cookie 与请求头两半都带上（令牌不匹配也要拒）
    const token = createCsrfToken()
    const csrfCookie = { ...sessionCookie, [CSRF_COOKIE_NAME]: token }
    const mismatched = await harness.api.post(
      hidePath(reviewId),
      { reason: '令牌不匹配' },
      { cookies: csrfCookie, headers: { [CSRF_HEADER_NAME]: createCsrfToken() } },
    )
    expect(mismatched.statusCode, mismatched.body).toBe(403)
    expect(errorOf(mismatched).code).toBe('csrf_failed')

    const accepted = await harness.api.post(
      hidePath(reviewId),
      { reason: '浏览器面带对了 CSRF' },
      { cookies: csrfCookie, headers: { [CSRF_HEADER_NAME]: token } },
    )
    expect(accepted.statusCode, accepted.body).toBe(204)
    const [hidden] = await harness.database.sql.unsafe<Array<{ status: string }>>(
      'select status from public.plugin_reviews where id = $1',
      [reviewId],
    )
    expect(hidden?.status).toBe('hidden')
  })

  it('③ WebSession 的非 admin ⇒ 403（不能因为「是 cookie 面」就绕过 RBAC）', async () => {
    const plugin = await publicPlugin()
    const member = await signedIn('user')
    const reviewId = await seedReview(plugin.id, 5)

    const session = await createWebSession(
      { db: harness.database.db, clock: createClock() },
      { userId: member.userId },
    )
    const token = createCsrfToken()
    const res = await harness.api.post(
      hidePath(reviewId),
      { reason: '普通用户走 cookie 面' },
      {
        cookies: { [WEB_SESSION_COOKIE_NAME]: session.secret, [CSRF_COOKIE_NAME]: token },
        headers: { [CSRF_HEADER_NAME]: token },
      },
    )
    expect(res.statusCode, res.body).toBe(403)
    expect(errorOf(res).code).toBe('forbidden')
  })

  it('⑤ 举报最小化：只写 audit_logs(review.report)，**不改**评论状态与聚合', async () => {
    const plugin = await publicPlugin()
    const reporter = await signedIn('user')
    const reviewId = await seedReview(plugin.id, 1, '被举报的那条')

    const res = await harness.api.post(
      reportPath(reviewId),
      { reason: '疑似刷分/广告' },
      { headers: reporter.headers },
    )
    expect(res.statusCode, res.body).toBe(202)
    expect(res.json<{ reported: boolean }>().reported).toBe(true)

    // ⑤ 落在审计流水里（AD-f 的审计查询能按 action 查到它）——不建新表
    const rows = await auditRows(harness, 'review.report', {
      userId: reporter.userId,
      targetId: reviewId,
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.metadata).toMatchObject({
      pluginId: plugin.id,
      reason: '疑似刷分/广告',
      reviewStatus: 'visible',
    })

    // 举报 ≠ 屏蔽：状态与聚合都不动（屏蔽只有 AD-g 能做）
    const [row] = await harness.database.sql.unsafe<Array<{ status: string }>>(
      'select status from public.plugin_reviews where id = $1',
      [reviewId],
    )
    expect(row?.status).toBe('visible')
    expect((await aggregateOf(plugin.name)).count).toBe(1)
  })

  it('⑤ 举报的边界：未登录 401、空理由 400、不存在 404、已隐藏的仍可举报（记 reviewStatus）', async () => {
    const plugin = await publicPlugin()
    const admin = await signedIn('admin')
    const reporter = await signedIn('user')
    const reviewId = await seedReview(plugin.id, 3)

    expect((await harness.api.post(reportPath(reviewId), { reason: '匿名举报' })).statusCode).toBe(401)

    const empty = await harness.api.post(
      reportPath(reviewId),
      { reason: '' },
      { headers: reporter.headers },
    )
    expect(empty.statusCode, empty.body).toBe(400)
    expect(errorOf(empty).code).toBe('validation_failed')

    const missing = await harness.api.post(
      reportPath('44444444-4444-4444-8444-444444444444'),
      { reason: '不存在' },
      { headers: reporter.headers },
    )
    expect(missing.statusCode, missing.body).toBe(404)

    // 先屏蔽再举报：仍受理，审计里 `reviewStatus='hidden'` 让审核方能区分
    await harness.api.post(hidePath(reviewId), { reason: '先屏蔽' }, { headers: admin.headers })
    const again = await harness.api.post(
      reportPath(reviewId),
      { reason: '屏蔽后仍有人举报（申诉信号）' },
      { headers: reporter.headers },
    )
    expect(again.statusCode, again.body).toBe(202)

    const rows = await auditRows(harness, 'review.report', {
      userId: reporter.userId,
      targetId: reviewId,
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.metadata).toMatchObject({ reviewStatus: 'hidden' })
  })
})