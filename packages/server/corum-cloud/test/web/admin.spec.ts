import { describe, expect, it } from 'vitest'

import { seedUsers } from '../../src/db/seed.js'
import { WEB_SESSION_COOKIE_NAME } from '../../src/domains/auth/web-session.js'
import { CSRF_COOKIE_NAME, CSRF_FIELD_NAME } from '../../src/http/csrf.js'
import { ADMIN_WEB_PATHS, adminReviewDecisionPath } from '../../src/web/admin/paths.js'
import { WEB_PATHS } from '../../src/web/paths.js'
import { TEST_PASSWORD, uniqueName } from '../helpers/factory.js'
import { registerAndVerify, uniqueEmail } from '../auth/support.js'
import {
  createAdminAccount,
  fetchCsrf,
  getWithSession,
  postAdminForm,
  postForm,
  useAdminHarness,
  webLogin,
  type AdminHarness,
} from './admin-support.js'

/**
 * **ADM‑2 · `/admin` 面骨架 + admin 鉴权 + 首个 admin 引导**（`steps/step-05-review-admin.md`）。
 *
 * | 判据 | 用例组 |
 * |---|---|
 * | ① 非 admin 访问 `/admin/*` ⇒ **403**（不是 404、不是白屏） | 「① 权限矩阵」 |
 * | ② admin 复用网页登录与 WebSession，**不新增密码体系** | 「② 复用登录」 |
 * | ③ `/admin` 所有 POST 带 CSRF 校验（无令牌 ⇒ 403 且零写入） | 「③ CSRF」 |
 * | ④ 页面有明确「当前操作者」标识 | 「④ 操作者」 |
 * | ⑤ 引导闭环：首启 → `seed --roles=admin` → 登录 → `/admin` → 见面 | 「⑤ 五步引导」 |
 *
 * 全部走**真路由 + 真网页会话 + 真 CSRF**（`test/web/admin-support.ts` 的口径）：
 * 判据本身是「鉴权」，用 `fakeAuth` 伪造 actor 等于把待验的鉴权替换成夹具。
 */

const harness: AdminHarness = useAdminHarness()

/** 一个普通用户（真注册 + 真验证 + 真网页登录，`role` 保持 `user`）。 */
async function memberSession(): Promise<{ userId: string; email: string; session: string }> {
  const account = await registerAndVerify(harness, { email: uniqueEmail('admin-nonadmin') })
  const session = await webLogin(harness, account.email, account.password)
  return { userId: account.userId, email: account.email, session }
}

/** 一个 `submitted` 版本（决策端点用；走工厂 + 作者真 submit，见 ADM‑3 用例）。 */
async function submittedVersion(): Promise<{ pluginId: string; version: string }> {
  const author = await harness.factory().publisher({ displayName: uniqueName('作者') })
  const plugin = await harness.factory().plugin({
    ownerUserId: author.id,
    name: `@corum-test/${uniqueName('adm2')}`,
  })
  const version = await harness.factory().pluginVersion(plugin, {
    version: '1.0.0',
    auditStatus: 'submitted',
  })
  return { pluginId: plugin.id, version: version.version }
}

async function versionAuditStatus(pluginId: string, version: string): Promise<string> {
  const rows = await harness.database.sql.unsafe<Array<{ audit_status: string }>>(
    'select audit_status from public.plugin_versions where plugin_id = $1 and version = $2',
    [pluginId, version],
  )
  return rows[0]?.audit_status ?? '（缺行）'
}

async function auditCount(action: string): Promise<number> {
  const rows = await harness.database.sql.unsafe<Array<{ n: number }>>(
    'select count(*)::int as n from public.audit_logs where action = $1',
    [action],
  )
  return rows[0]?.n ?? 0
}

/** 断言「这是一页 HTML 错误页」而不是空体/JSON 信封。 */
function expectHtmlErrorPage(res: { statusCode: number; body: string; headers: Record<string, unknown> }): void {
  expect(String(res.headers['content-type'] ?? '')).toContain('text/html')
  // 白屏判据：页面里有可读的标题与错误码（`templates.ts` 的 errorPage 形态）
  expect(res.body).toContain('<h1>')
  expect(res.body).toContain('错误码')
}

describe('ADM‑2① 权限矩阵：非 admin 一律 403（页面形态）', () => {
  it('普通用户 GET /admin、队列、详情 ⇒ 403 + HTML 错误页（不是 404、不是白屏）', async () => {
    const member = await memberSession()
    const { pluginId, version } = await submittedVersion()

    const urls = [
      ADMIN_WEB_PATHS.home,
      ADMIN_WEB_PATHS.reviewQueue,
      `${ADMIN_WEB_PATHS.reviewDetail}/${pluginId}/${version}`,
    ]
    for (const url of urls) {
      const res = await getWithSession(harness, url, member.session)
      // 判据本体：403（不是 404 —— 路由存在、只是这个账号没权限）
      expect(res.statusCode, `${url} 应 403，实际 ${res.statusCode}：${res.body.slice(0, 200)}`).toBe(403)
      expectHtmlErrorPage(res)
      expect(res.body).toContain('无权访问')
      expect(res.body).toContain('forbidden')
      // 非 admin 也不该看到任何插件信息（页面在鉴权后才有内容）
      expect(res.body).not.toContain(pluginId)
    }
  })

  it('匿名 GET /admin ⇒ 401（与「已登录但非 admin」严格分开：下一步是去登录）', async () => {
    for (const url of [ADMIN_WEB_PATHS.home, ADMIN_WEB_PATHS.reviewQueue]) {
      const res = await getWithSession(harness, url, null)
      expect(res.statusCode, res.body.slice(0, 200)).toBe(401)
      expectHtmlErrorPage(res)
      expect(res.body).toContain('需要登录')
    }
  })

  it('普通用户 POST 决策 ⇒ 403 且**一行都不落库**（状态与审计都没动）', async () => {
    const member = await memberSession()
    const { pluginId, version } = await submittedVersion()

    // 令牌取自**这一位普通用户自己能打开**的页面（`/login` 由共享骨架渲染，也有 hidden `_csrf`）。
    // 为什么不取 `/admin`：那一页对他就是 403，取不到令牌 —— 这本身就是判据①的旁证。
    const res = await postAdminForm(
      harness,
      adminReviewDecisionPath(pluginId, version),
      { decision: 'approve' },
      member,
      WEB_PATHS.login,
    )
    // 表格单 POST 的 403 也渲染成页面（不是 JSON 信封）
    expect(res.statusCode, res.body.slice(0, 300)).toBe(403)
    expectHtmlErrorPage(res)

    expect(await versionAuditStatus(pluginId, version)).toBe('submitted')
    expect(await auditCount('review.approve')).toBe(0)
    expect(await auditCount('review.claim')).toBe(0)
  })

  it('路由确实存在：admin 打开同一批 URL 是 200（否则上面的 403 可能只是「路由不存在」）', async () => {
    const admin = await createAdminAccount(harness)
    const { pluginId, version } = await submittedVersion()

    for (const url of [
      ADMIN_WEB_PATHS.home,
      ADMIN_WEB_PATHS.reviewQueue,
      `${ADMIN_WEB_PATHS.reviewDetail}/${pluginId}/${version}`,
    ]) {
      const res = await getWithSession(harness, url, admin.session)
      expect(res.statusCode, `${url} ⇒ ${res.statusCode}：${res.body.slice(0, 200)}`).toBe(200)
      expect(String(res.headers['content-type'] ?? '')).toContain('text/html')
    }
  })
})

describe('ADM‑2② 复用网页登录与 WebSession（不新增密码体系）', () => {
  it('admin 用**同一个** /login 表单登录后即可进入 /admin（没有第二个登录入口/第二套口令）', async () => {
    const account = await createAdminAccount(harness)
    const res = await getWithSession(harness, ADMIN_WEB_PATHS.home, account.session)
    expect(res.statusCode).toBe(200)
    // 会话是**网页会话**（登录用的是 WEB_PATHS.login，凭据是同一个 users.password_hash）
    expect(res.body).toContain(account.email)

    // 没有 /admin/login 之类的第二条登录路径（不新增密码体系）
    const bogus = await getWithSession(harness, '/admin/login', null)
    expect(bogus.statusCode).toBe(404)
  })

  it('登出后同一枚会话 cookie 立刻失效（WebSession 的核销语义在 admin 面同样成立）', async () => {
    const admin = await createAdminAccount(harness)
    const before = await getWithSession(harness, ADMIN_WEB_PATHS.home, admin.session)
    expect(before.statusCode).toBe(200)

    const csrf = await fetchCsrf(harness, ADMIN_WEB_PATHS.home, admin.session)
    const logout = await postForm(
      harness,
      WEB_PATHS.logout,
      { [CSRF_FIELD_NAME]: csrf.token },
      {
        cookies: {
          [WEB_SESSION_COOKIE_NAME]: admin.session,
          [CSRF_COOKIE_NAME]: csrf.cookie,
        },
      },
    )
    expect(logout.statusCode).toBe(303)

    const after = await getWithSession(harness, ADMIN_WEB_PATHS.home, admin.session)
    expect(after.statusCode).toBe(401)
  })
})

describe('ADM‑2③ 所有 admin POST 必须带 CSRF（无令牌 ⇒ 403 且零写入）', () => {
  it('不带 _csrf 的决策 POST ⇒ 403 csrf_failed，版本状态与审计行都没变', async () => {
    const admin = await createAdminAccount(harness)
    const { pluginId, version } = await submittedVersion()

    // 只有会话 cookie、没有 CSRF 令牌（既没有 cookie、也没有表单字段）
    const res = await postForm(
      harness,
      adminReviewDecisionPath(pluginId, version),
      { decision: 'approve' },
      { cookies: { [WEB_SESSION_COOKIE_NAME]: admin.session } },
    )
    expect(res.statusCode, res.body.slice(0, 300)).toBe(403)
    expectHtmlErrorPage(res)
    expect(res.body).toContain('csrf_failed')

    expect(await versionAuditStatus(pluginId, version)).toBe('submitted')
    expect(await auditCount('review.approve')).toBe(0)
  })

  it('cookie 有令牌但表单字段不匹配 ⇒ 403（双提交的两半都必须对上）', async () => {
    const admin = await createAdminAccount(harness)
    const { pluginId, version } = await submittedVersion()
    const csrf = await fetchCsrf(harness, ADMIN_WEB_PATHS.home, admin.session)

    const res = await postForm(
      harness,
      adminReviewDecisionPath(pluginId, version),
      { decision: 'approve', [CSRF_FIELD_NAME]: `${csrf.token}-tampered` },
      {
        cookies: {
          [WEB_SESSION_COOKIE_NAME]: admin.session,
          [CSRF_COOKIE_NAME]: csrf.cookie,
        },
      },
    )
    expect(res.statusCode).toBe(403)
    expect(res.body).toContain('csrf_failed')
    expect(await versionAuditStatus(pluginId, version)).toBe('submitted')
  })

  it('详情页的每个表单都带 hidden `_csrf`（渲染形态即生产形态）', async () => {
    const admin = await createAdminAccount(harness)
    const { pluginId, version } = await submittedVersion()
    const res = await getWithSession(
      harness,
      `${ADMIN_WEB_PATHS.reviewDetail}/${pluginId}/${version}`,
      admin.session,
    )
    expect(res.statusCode).toBe(200)
    // 两个决策表单（通过 / 驳回）+ 顶栏登出表单 ⇒ 至少 3 个 hidden 字段
    const count = res.body.split(`name="${CSRF_FIELD_NAME}"`).length - 1
    expect(count).toBeGreaterThanOrEqual(3)
    // 且每个 POST 表单都有对应的 action
    expect(res.body).toContain('type="hidden" name="decision" value="approve"')
    expect(res.body).toContain('type="hidden" name="decision" value="reject"')
  })
})

describe('ADM‑2④ 页面有明确的「当前操作者」标识', () => {
  it('首页显示当前 admin 的邮箱、显示名、角色与凭证来源', async () => {
    const account = await createAdminAccount(harness, { displayName: `审核员-${uniqueName('op')}` })
    const res = await getWithSession(harness, ADMIN_WEB_PATHS.home, account.session)
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('当前操作者')
    expect(res.body).toContain(account.email)
    expect(res.body).toContain('<code>admin</code>')
    expect(res.body).toContain('<code>webSession</code>')
    // 队列页与详情页也带同一个操作者区块（不是只有首页有）
    const queue = await getWithSession(harness, ADMIN_WEB_PATHS.reviewQueue, account.session)
    expect(queue.body).toContain('当前操作者')
    expect(queue.body).toContain(account.email)
  })
})

describe('ADM‑2⑤ 引导闭环：首启 → seed --roles=admin → 登录 → /admin → 见面', () => {
  it('一个全新部署按五步走通（seed 只造 admin、同一登录流、admin 面可用）', async () => {
    // ① 首启：`buildApp()` 已经在一个隔离库里跑起来（本基座的 useAdminHarness 就是这个）
    // ② seed --roles=admin：走**真**的 seedUsers（CLI `scripts/seed.ts` 的内核），只造 admin
    const adminEmail = uniqueEmail('seed-admin')
    const seeded = await seedUsers({
      db: harness.database.db,
      roles: ['admin'],
      adminPassword: TEST_PASSWORD,
      adminEmail,
      passwordSource: 'env:SEED_ADMIN_PASSWORD',
      now: () => new Date(harness.clock.now()),
    })
    expect(seeded.users).toHaveLength(1)
    expect(seeded.users[0]?.role).toBe('admin')
    expect(seeded.users[0]?.email).toBe(adminEmail)
    // 「生产只造 admin」（E‑8b）：publisher/consumer 一个都不该出现
    expect(seeded.users.map((row) => row.role)).toEqual(['admin'])

    // ③ 登录：同一个网页登录表单（不需要任何第二个凭据体系）
    const session = await webLogin(harness, adminEmail, TEST_PASSWORD)

    // ④ /admin：进得去，而且知道「我是谁」
    const home = await getWithSession(harness, ADMIN_WEB_PATHS.home, session)
    expect(home.statusCode, home.body.slice(0, 300)).toBe(200)
    expect(home.body).toContain('审核后台')
    expect(home.body).toContain(adminEmail)
    // ⑤ 见面：队列入口可见（队列本身可以为空，但页面必须可达、参数正确）
    expect(home.body).toContain(ADMIN_WEB_PATHS.reviewQueue)
    const queue = await getWithSession(harness, ADMIN_WEB_PATHS.reviewQueue, session)
    expect(queue.statusCode).toBe(200)
    expect(queue.body).toContain('审核队列')
  })
})