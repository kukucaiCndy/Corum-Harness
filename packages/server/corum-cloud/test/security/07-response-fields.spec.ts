import { randomUUID } from 'node:crypto'

import { beforeEach, describe, expect, it } from 'vitest'

import type { InjectResponse } from '../helpers/app.js'
import { uniqueName } from '../helpers/factory.js'
import {
  API,
  bearer,
  loginAccount,
  registerAndVerify,
  resetRateLimits,
  uniqueEmail,
  uniqueIp,
  useAuthHarness,
  type AuthHarness,
} from '../auth/support.js'

/**
 * **SEC‑5 ④ 测试腿：响应字段扫描**（`steps/step-08-security-closeout.md` SEC‑5④）。
 *
 * 判据原文：「出参序列化白名单：`password_hash` / `token_hash` / `inner` 键**永不出现**在任何
 * 响应（用「响应字段扫描」单测兜底）」。
 *
 * 为什么是「扫描」而不是逐端点白名单：出参白名单是**逐端点的正向清单**，新增端点时很容易忘；
 * 这一条是**反向兜底**——把所有主要端点的 JSON 响应收集起来递归遍历**键路径**，
 * 一旦哪天某个端点把 drizzle 行直接 `return row`（或把内部错误对象塞进 `details.inner`），
 * 这里会立刻红，且失败信息直接给出「哪个端点、哪个键路径」。
 *
 * 三条防「空转」的自证：
 *  1. 扫描的响应数有下限（否则端点全 500 也能「全绿」）；
 *  2. 每条探针都断言了**预期状态码**（不是「拿到什么都行」）；
 *  3. 另一个用例直接查库证明 `users.password_hash` 真的是 `$argon2…`、
 *     `refresh_tokens.token_hash` 真的是 32 字节 bytea —— 库里有东西，扫描才有意义。
 */

/** 被禁的键名（大小写/下划线/驼峰都算命中）。 */
const FORBIDDEN_KEYS = ['password_hash', 'token_hash', 'inner'] as const

/** 归一化键名：`passwordHash` / `Password_Hash` ⇒ `password_hash`。 */
function normalizeKey(key: string): string {
  return key
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '_')
    .replaceAll(/^_+|_+$/g, '')
}

/** 递归收集 `path` ⇒ 值 的键路径（数组下标写成 `[]`）。 */
function collectKeys(value: unknown, path: string, out: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, `${path}[]`, out)
    return
  }
  if (value === null || typeof value !== 'object') return
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const childPath = path === '' ? key : `${path}.${key}`
    out.push(childPath)
    collectKeys(child, childPath, out)
  }
}

interface Probe {
  label: string
  res: InjectResponse
  /** 期望状态码（探针本身的判据：不是「拿到什么都行」）。 */
  status: number
  /** 该响应是否是 JSON（HTML 页 / 空体不参与扫描）。 */
  isJson: boolean
}

describe('SEC-5④ 响应字段扫描', () => {
  const harness: AuthHarness = useAuthHarness()

  beforeEach(() => {
    resetRateLimits(harness)
  })

  async function tokenFor(userId: string, role: 'user' | 'admin' = 'user'): Promise<string> {
    const signed = await harness.services.tokens.sign({ userId, role, deviceId: randomUUID() })
    return signed.token
  }

  it('SEC-5④ 主要端点响应 JSON 里永不出现 password_hash / token_hash / inner', async () => {
    const probes: Probe[] = []
    const record = (label: string, res: InjectResponse, status: number, isJson = true): void => {
      probes.push({ label, res, status, isJson })
    }

    // ── 基座 ────────────────────────────────────────────────────────────────
    record('GET /healthz', await harness.api.get('/healthz'), 200)

    // 注册（raw：不点验证链接，只为拿到这条出参）
    const freshEmail = uniqueEmail('scan')
    record(
      'POST /auth/register',
      await harness.api.post(
        `${API}/auth/register`,
        { email: freshEmail, password: 'scan-password-1', displayName: '扫描用户' },
        { remoteAddress: uniqueIp() },
      ),
      200,
    )

    // ── 认证面（真登录） ────────────────────────────────────────────────────
    const account = await registerAndVerify(harness)
    const login = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName: '扫描设备',
    })
    const auth = bearer(login.accessToken)
    record('POST /auth/login', await harness.api.post(`${API}/auth/login`, {
      email: account.email,
      password: account.password,
    }), 200)
    record(
      'POST /auth/refresh',
      await harness.api.post(`${API}/auth/refresh`, { refreshToken: login.refreshToken }),
      200,
    )
    record('GET /auth/sessions', await harness.api.get(`${API}/auth/sessions`, { headers: auth }), 200)
    record('GET /me', await harness.api.get(`${API}/me`, { headers: auth }), 200)
    record(
      'PATCH /me',
      await harness.api.patch(`${API}/me`, { displayName: '扫描后的显示名' }, { headers: auth }),
      200,
    )
    record('GET /me/identities', await harness.api.get(`${API}/me/identities`, { headers: auth }), 200)

    // 设备码两条（成功 + 错误信封）
    record(
      'POST /auth/device/code',
      await harness.api.post(
        `${API}/auth/device/code`,
        { clientId: 'corum-desktop', deviceName: '扫描设备', platform: 'darwin' },
        { remoteAddress: uniqueIp() },
      ),
      200,
    )
    record(
      'POST /auth/device/token（未知码）',
      await harness.api.post(
        `${API}/auth/device/token`,
        { deviceCode: 'n'.repeat(43) },
        { remoteAddress: uniqueIp() },
      ),
      400,
    )

    // ── 市场面（公开读 + 作者写） ───────────────────────────────────────────
    const publisher = await harness.factory().publisher()
    const { plugin, version } = await harness.factory().publishedPlugin({
      name: uniqueName('scan-plugin'),
      ownerUserId: publisher.id,
    })
    const publisherHeaders = bearer(await tokenFor(publisher.id))

    record(
      'GET /market/categories',
      await harness.api.get(`${API}/market/categories`, { remoteAddress: uniqueIp() }),
      200,
    )
    record(
      'GET /market/search',
      await harness.api.get(`${API}/market/search?q=scan`, { remoteAddress: uniqueIp() }),
      200,
    )
    record(
      'GET /market/plugins/:name',
      await harness.api.get(`${API}/market/plugins/${plugin.name}`, { remoteAddress: uniqueIp() }),
      200,
    )
    record(
      'GET /market/plugins/:name/reviews',
      await harness.api.get(`${API}/market/plugins/${plugin.name}/reviews`, {
        remoteAddress: uniqueIp(),
      }),
      200,
    )
    record(
      'GET /plugins/mine',
      await harness.api.get(`${API}/plugins/mine`, { headers: publisherHeaders }),
      200,
    )
    record(
      'GET /plugins/:name/stats',
      await harness.api.get(`${API}/plugins/${plugin.name}/stats`, { headers: publisherHeaders }),
      200,
    )
    record(
      'POST /market/install-events',
      await harness.api.post(
        `${API}/market/install-events`,
        {
          name: plugin.name,
          version: version.version,
          installId: randomUUID(),
          outcome: 'installed',
        },
        { remoteAddress: uniqueIp() },
      ),
      202,
    )

    const reviewer = await harness.factory().user()
    const reviewerHeaders = bearer(await tokenFor(reviewer.id))
    const created = await harness.api.post(
      `${API}/market/plugins/${plugin.name}/reviews`,
      { rating: 4, body: '扫描用的评论正文' },
      { headers: reviewerHeaders },
    )
    record('POST /market/plugins/:name/reviews', created, 201)
    const reviewId = created.json<{ review: { id: string } }>().review.id
    record(
      'PATCH /market/reviews/:id',
      await harness.api.patch(
        `${API}/market/reviews/${reviewId}`,
        { rating: 5, body: '扫描用的改评正文' },
        { headers: reviewerHeaders },
      ),
      200,
    )

    // ── 管理面（真 admin token） ────────────────────────────────────────────
    const admin = await harness.factory().user({ role: 'admin' })
    const adminHeaders = bearer(await tokenFor(admin.id, 'admin'))
    record(
      'GET /admin/audit',
      await harness.api.get('/admin/audit?limit=5', { headers: adminHeaders }),
      200,
    )
    const victim = await harness.factory().user()
    record(
      'POST /admin/users/:id/ban（204 空体）',
      await harness.api.post(
        `/admin/users/${victim.id}/ban`,
        { reason: 'SEC-5④ 扫描' },
        { headers: adminHeaders },
      ),
      204,
      false,
    )

    // ── 错误信封（4xx 面同样是出参面） ──────────────────────────────────────
    record('GET /me（未认证）', await harness.api.get(`${API}/me`), 401)
    record(
      'POST /auth/login（错口令）',
      await harness.api.post(
        `${API}/auth/login`,
        { email: account.email, password: 'wrong-password-1' },
        { remoteAddress: uniqueIp() },
      ),
      401,
    )
    record(
      'GET /market/plugins/:name（不存在）',
      await harness.api.get(`${API}/market/plugins/${uniqueName('no-such')}`, {
        remoteAddress: uniqueIp(),
      }),
      404,
    )
    record(
      'POST /plugins（未认证）',
      await harness.api.post(`${API}/plugins`, { name: 'x' }, { remoteAddress: uniqueIp() }),
      401,
    )
    record(
      'POST /market/plugins/:name/reviews（rating 越界）',
      await harness.api.post(
        `${API}/market/plugins/${plugin.name}/reviews`,
        { rating: 9, body: '越界' },
        { headers: reviewerHeaders },
      ),
      400,
    )

    // ── 逐条断言期望状态（探针本身不能空转） ────────────────────────────────
    for (const probe of probes) {
      expect(probe.res.statusCode, `${probe.label}: ${probe.res.body.slice(0, 300)}`).toBe(
        probe.status,
      )
    }

    // ── 扫描 ────────────────────────────────────────────────────────────────
    const scanned: Array<{ label: string; keys: string[] }> = []
    for (const probe of probes) {
      if (!probe.isJson) {
        expect(probe.res.body, `${probe.label} 的空体应真的是空`).toBe('')
        continue
      }
      const parsed = probe.res.json<unknown>()
      const keys: string[] = []
      collectKeys(parsed, '', keys)
      scanned.push({ label: probe.label, keys })
    }

    expect(scanned.length, '扫描面太窄（防「端点全 500 也全绿」）').toBeGreaterThanOrEqual(15)
    const totalKeys = scanned.reduce((sum, entry) => sum + entry.keys.length, 0)
    expect(totalKeys, 'JSON 键总数太少 ⇒ 扫描没有真的遍历到结构').toBeGreaterThan(80)

    const violations: string[] = []
    for (const entry of scanned) {
      for (const keyPath of entry.keys) {
        const last = keyPath.split('.').pop() ?? keyPath
        const normalized = normalizeKey(last.replaceAll('[]', ''))
        if ((FORBIDDEN_KEYS as readonly string[]).includes(normalized)) {
          violations.push(`${entry.label} → ${keyPath}`)
        }
      }
    }
    expect(violations, `响应里出现了禁列：\n${violations.join('\n')}`).toEqual([])

    // 值级兜底：任何响应体都不得包含口令哈希原文（键名变了也不能漏）
    for (const probe of probes) {
      expect(probe.res.body, probe.label).not.toContain('$argon2')
    }
  })

  it('SEC-5④ 扫描器自证：库里确实存在 password_hash（$argon2…）与 32 字节 token_hash', async () => {
    const account = await registerAndVerify(harness)
    const login = await loginAccount(harness, {
      email: account.email,
      password: account.password,
    })

    const [userRow] = await harness.database.sql.unsafe<
      Array<{ password_hash: string | null }>
    >('select password_hash from public.users where id = $1', [account.userId])
    expect(userRow?.password_hash).toMatch(/^\$argon2/)

    const [tokenRow] = await harness.database.sql.unsafe<
      Array<{ bytes: number; hex: string }>
    >(
      `select octet_length(token_hash) as bytes, encode(token_hash, 'hex') as hex
         from public.refresh_tokens where device_id = $1`,
      [login.deviceId],
    )
    expect(tokenRow?.bytes).toBe(32)

    // 反证：这两个敏感列**确实**不在任何 HTTP 出参里 —— 把它们的原值拿去比对响应体
    const loginRes = await harness.api.post(`${API}/auth/login`, {
      email: account.email,
      password: account.password,
    })
    expect(loginRes.statusCode).toBe(200)
    expect(loginRes.body).not.toContain('$argon2')
    expect(loginRes.body).not.toContain(tokenRow?.hex ?? '__missing__')
    expect(loginRes.body).not.toContain(login.refreshToken.slice(0, 20))
  })

  it('SEC-5④ 错误信封形状收敛：4xx 只有 error.code / error.message（+ 可选 details），无内部字段', async () => {
    const account = await registerAndVerify(harness)

    const cases: Array<{ label: string; res: InjectResponse; status: number }> = [
      { label: '401 未认证', res: await harness.api.get(`${API}/me`), status: 401 },
      {
        label: '401 坏 token',
        res: await harness.api.get(`${API}/auth/sessions`, { headers: bearer('not-a-jwt') }),
        status: 401,
      },
      {
        label: '400 入参',
        res: await harness.api.post(
          `${API}/auth/login`,
          { email: 'not-an-email', password: 'x' },
          { remoteAddress: uniqueIp() },
        ),
        status: 400,
      },
      {
        label: '404 不存在',
        res: await harness.api.get(`${API}/market/plugins/${uniqueName('ghost')}`, {
          remoteAddress: uniqueIp(),
        }),
        status: 404,
      },
      {
        label: '409 邮箱已占用',
        res: await harness.api.post(
          `${API}/auth/register`,
          { email: account.email, password: 'another-password-1' },
          { remoteAddress: uniqueIp() },
        ),
        status: 409,
      },
    ]

    for (const testCase of cases) {
      expect(testCase.res.statusCode, `${testCase.label}: ${testCase.res.body}`).toBe(
        testCase.status,
      )
      const body = testCase.res.json<{ error: Record<string, unknown> }>()
      expect(Object.keys(body), testCase.label).toEqual(['error'])
      // 顶层 error 的允许键（没有 `inner` / `stack` / `cause` / `query`）
      expect(Object.keys(body.error).sort(), testCase.label).toEqual(
        expect.arrayContaining(['code', 'message']),
      )
      for (const forbidden of ['inner', 'stack', 'cause', 'query', 'detail', 'hint']) {
        expect(Object.keys(body.error), `${testCase.label} 不得有 ${forbidden}`).not.toContain(
          forbidden,
        )
      }
      expect(testCase.res.body, testCase.label).not.toContain('at Object.')
    }
  })
})