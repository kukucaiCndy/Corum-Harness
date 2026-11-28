import { describe, expect, it } from 'vitest'

import type { ZodType } from 'zod'

import {
  marketPluginDetailSchema,
  marketSearchResponseSchema,
  meSchema,
  packumentSchema,
} from '@corum/corum-cloud-contract'

import { REGISTRY_BASE_PATH } from '../../src/domains/market/registry.js'
import {
  API,
  bearer,
  loginAccount,
  registerAndVerify,
  resetRateLimits,
  useAuthHarness,
} from '../auth/support.js'
import { uniqueName } from '../helpers/factory.js'

/**
 * **VF‑2① 契约 parse 收口：四个端点的响应逐条过 `@corum/corum-cloud-contract` 的 zod schema。**
 *
 * 与域用例的分工（别把两件事混成一件）：
 *  · 域用例（`test/domains/*.spec.ts`）证明**判据**（可见性、排序、分页、字节一致…）；
 *  · 本文件只证**形状**：wire 上的 JSON 能不能被契约 schema 接受。于是「契约改了字段、
 *    后端没跟上」在**这一处**集中变红，而不是散落在若干域用例的逐字段断言里各红一条。
 *
 * 四个端点各至少一条端到端：
 *
 * | 端点 | schema | 生产侧 |
 * |---|---|---|
 * | `GET /api/v1/market/search`（M‑e） | `marketSearchResponseSchema` | `src/domains/market/search.ts` |
 * | `GET /api/v1/me`（B‑a） | `meSchema` | `src/domains/profile/me.ts`（**无运行时 parse**，缺口 ①） |
 * | `GET /api/v1/market/plugins/:name`（M‑g） | `marketPluginDetailSchema` | `search.ts` |
 * | `GET /api/v1/registry/:name`（M‑h） | `packumentSchema` | `src/domains/market/registry.ts`（**无 parse**，缺口 ②） |
 *
 * 装置纪律（照 `test/helpers/app.ts` 的口径）：
 *  · `useAuthHarness()` ⇒ `useTestApp({ database })` ⇒ **生产** `buildApp()` + 隔离真库；
 *    不手写 `AppConfig` 字面量（`upstream`/`monitoring` 的测试缺省由
 *    `test/helpers/config.ts` 一处维护，`buildTestConfig` 已经带上）。
 *  · `/me` 用**真 token**（真注册 → 真验证邮箱 → 真登录），`fakeAuth` 一条都没用。
 *  · M‑i tarball 是二进制流、契约只有 `TARBALL_CONTENT_TYPE` 常量 ⇒ **不在**本文件里硬套
 *    zod parse（那是 `test/domains/registry.spec.ts` 的「status + content-type + 字节复算」）。
 */
const harness = useAuthHarness()
const factory = () => harness.factory()

/**
 * 过一个契约 schema。
 *
 * 失败时把 zod 的 issues 原文抛出来 —— 红在现场（「哪个字段漂了」），而不是一句
 * `expect(false).toBe(true)`；反之成功时返回**解析后的值**，让后续断言读的是契约视图。
 */
function parseContract<T>(schema: ZodType<T>, body: unknown, label: string): T {
  const parsed = schema.safeParse(body)
  if (!parsed.success) {
    throw new Error(`${label} 响应未过契约 schema：${JSON.stringify(parsed.error.issues, null, 2)}`)
  }
  return parsed.data
}

/** 每个用例前清限流桶（`registry` 走 `search` 桶、注册走 `register` 桶，跨用例累计）。 */
function resetBuckets(): void {
  resetRateLimits(harness)
}

describe('VF‑2① 契约 parse · M‑e GET /market/search', () => {
  it('响应过 marketSearchResponseSchema（字段集 = searchResultSchema，installed 是 boolean）', async () => {
    resetBuckets()
    const mark = uniqueName('c').replace(/[^a-z0-9]/gi, '').toLowerCase()
    await factory().publishedPlugin({
      name: `@corum-test/${mark}`,
      description: `${mark} 的说明文本`,
      license: 'Apache-2.0',
    })

    const res = await harness.api.get(`${API}/market/search?q=${mark}`)
    expect(res.statusCode).toBe(200)

    const parsed = parseContract(marketSearchResponseSchema, res.json(), 'M‑e /market/search')
    expect(parsed.total).toBe(1)
    expect(parsed.results).toHaveLength(1)
    const row = parsed.results[0]
    if (row === undefined) throw new Error('M‑e 没有返回条目')
    expect(row.name).toBe(`@corum-test/${mark}`)
    expect(row.version).toBe('1.0.0')
    // 服务端恒 false（host 侧的覆盖逻辑见 desktop 的 VF‑2④ 回归）
    expect(row.installed).toBe(false)
  })
})

describe('VF‑2① 契约 parse · M‑g GET /market/plugins/:name', () => {
  it('响应过 marketPluginDetailSchema（readme/iconUrl/versions/rating 全字段）', async () => {
    resetBuckets()
    const name = `@corum-test/${uniqueName('d')}`
    await factory().publishedPlugin({ name, description: '详情页用例', license: 'MIT' })

    const res = await harness.api.get(`${API}/market/plugins/${name}`)
    expect(res.statusCode).toBe(200)

    const detail = parseContract(marketPluginDetailSchema, res.json(), 'M‑g /market/plugins/:name')
    expect(detail.name).toBe(name)
    expect(detail.versions.map((version) => version.version)).toEqual(['1.0.0'])
    expect(detail.rating.count).toBe(0)
    expect(detail.rating.average).toBe(0)
  })
})

describe('VF‑2① 契约 parse · B‑a GET /me（真 token）', () => {
  it('响应过 meSchema（10 字段；可空列是 null 而不是缺键）', async () => {
    resetBuckets()
    const account = await registerAndVerify(harness)
    const session = await loginAccount(harness, {
      email: account.email,
      password: account.password,
    })

    const res = await harness.api.get(`${API}/me`, { headers: bearer(session.accessToken) })
    expect(res.statusCode).toBe(200)

    const me = parseContract(meSchema, res.json(), 'B‑a /me')
    expect(me.id).toBe(account.userId)
    expect(me.email).toBe(account.email)
    expect(me.emailVerified).toBe(true)
    // 可空列按契约是 `nullable`（不是 optional）：未设置时必须是显式 null
    expect(me.avatarUrl).toBeNull()
    expect(me.publisherName).toBeNull()
  })
})

describe('VF‑2① 契约 parse · M‑h GET /registry/:name', () => {
  it('响应过 packumentSchema（name / dist-tags.latest / versions[*].dist）', async () => {
    resetBuckets()
    const name = `@corum-test/${uniqueName('p')}`
    await factory().publishedPlugin({ name, version: '2.1.0' })

    const res = await harness.api.get(`${REGISTRY_BASE_PATH}/${name}`)
    expect(res.statusCode).toBe(200)

    const packument = parseContract(packumentSchema, res.json(), 'M‑h /registry/:name')
    expect(packument.name).toBe(name)
    expect(packument['dist-tags'].latest).toBe('2.1.0')
    const version = packument.versions['2.1.0']
    if (version === undefined) throw new Error('packument 里没有 2.1.0')
    expect(version.dist.tarball).toContain(`${REGISTRY_BASE_PATH}/${name}/-/`)
    expect(version.dist.integrity.startsWith('sha512-')).toBe(true)
    expect(version.dist.shasum).toMatch(/^[0-9a-f]{40}$/)
  })
})
