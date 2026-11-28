import { describe, expect, it } from 'vitest'

import type { ZodType } from 'zod'

import {
  marketPluginDetailSchema,
  marketSearchResponseSchema,
  searchResultSchema,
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
 * | `GET /api/v1/me`（B‑a） | `meSchema` | `src/domains/profile/me.ts` 的 `toMe()`（**出参 parse**，缺口① 已收口） |
 * | `GET /api/v1/market/plugins/:name`（M‑g） | `marketPluginDetailSchema` | `search.ts` |
 * | `GET /api/v1/registry/:name`（M‑h） | `packumentSchema` | `src/domains/market/registry.ts` 的 `buildPackument()`（**出参 parse**，缺口② 已收口） |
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

/**
 * 冻结一层对象的**键集**：不许有多余键、必需键必须齐（`.optional()` 的可以缺）。
 *
 * ## 它守的是什么（**不是**「zod 会放过多余字段」）
 *
 * 我先写下「响应多出契约没有的字段不会被发现，因为 zod 默认 strip」——**那是错的**：
 * 这三个端点在**生产侧自己 parse 出参**（`me.ts:117` / `search.ts:324` / `registry.ts` 的
 * `buildPackument()`），未知键在到达 wire 之前就被 strip 掉了。所以「后端多字段而契约没跟上」
 * **结构上不可能出现在响应里**。
 *
 * 这组断言因此**今天一条都不会抓到**。它真正的价值是**冻结不变式**：
 * 如果将来有人把生产侧的 `schema.parse()` 换成 `safeParse`、或者干脆删掉那一步
 * （那才会真的把漂移放过来），这里会红。低成本的回归网，不是补救措施。
 *
 * 语义（第一版写错过、当场被 `changelog` 等可选字段打红）：
 *  · 实际键 ⊆ 契约声明键（**多一个就红**）
 *  · 契约里**非 optional** 的键必须全部出现（少一个就红）
 *  · `.optional()` 的键缺席**合法**（市场行的 publisher/license/changelog/rating/reviewCount
 *    都是「已声明未填」的可选规划字段）
 */
function expectKeySet(
  value: unknown,
  schema: { shape?: Record<string, { isOptional?: () => boolean }> },
  label: string,
): void {
  if (schema.shape === undefined) throw new Error(`${label}：schema 不是 object，无法冻结键集`)
  const actual = Object.keys(value as Record<string, unknown>)
  const declared = Object.keys(schema.shape)
  // ① **不许有多余键**：这一条才是本守卫的目的（zod 默认 strip，parse 不会报）
  const extra = actual.filter(k => !declared.includes(k)).sort()
  expect(extra, `${label} 出现契约里没有的键（后端/桌面漂移，zod 默认 strip 不会报）`).toEqual([])
  // ② **必需键必须齐**（`.optional()` 的可以缺 —— 市场行的 publisher/license/changelog/
  //    rating/reviewCount 都是可选的规划字段，缺了是合法状态，不算漂移）
  const missing = declared.filter(k => {
    const field = schema.shape?.[k]
    const optional = typeof field?.isOptional === 'function' && field.isOptional()
    return !optional && !actual.includes(k)
  }).sort()
  expect(missing, `${label} 缺少契约要求的必需键`).toEqual([])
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
    // 键集冻结：顶层 + 每行一层（拦「后端多出契约没有的字段」——zod 默认 strip，parse 不会报）
    expectKeySet(res.json(), marketSearchResponseSchema, 'M‑e 响应顶层')
    for (const row of (res.json() as { results: unknown[] }).results) {
      expectKeySet(row, searchResultSchema, 'M‑e 结果行')
    }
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
    expectKeySet(res.json(), marketPluginDetailSchema, 'M‑g 响应顶层')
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
    expectKeySet(res.json(), meSchema, 'B‑a 响应顶层')
    expect(me.id).toBe(account.userId)
    expect(me.email).toBe(account.email)
    expect(me.emailVerified).toBe(true)
    // 可空列按契约是 `nullable`（不是 optional）：未设置时必须是显式 null
    expect(me.avatarUrl).toBeNull()
    expect(me.publisherName).toBeNull()
    // **出参收窄**（缺口①：「防 password_hash 等泄露」的机器判据）：wire 上的键集**逐字等于**
    // 契约视图的键集。生产侧 `toMe()` 现在自己做 `meSchema.parse()` ⇒ 任何多余字段（含
    // 误改成全表 `select()` 后带出来的哈希列）都在出边被 strip，本断言会红在「多了哪个键」。
    // 拿 `me`（parse 后的契约视图）当期望值，而不是手抄一份键名清单：契约加字段时这份期望
    // 自动跟着变，红点只剩「生产侧多发了什么」这一种。
    expect(Object.keys(res.json() as Record<string, unknown>).sort()).toEqual(
      Object.keys(me).sort(),
    )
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
    expectKeySet(res.json(), packumentSchema, 'M‑h 响应顶层')
    expect(packument.name).toBe(name)
    expect(packument['dist-tags'].latest).toBe('2.1.0')
    const version = packument.versions['2.1.0']
    if (version === undefined) throw new Error('packument 里没有 2.1.0')
    expect(version.dist.tarball).toContain(`${REGISTRY_BASE_PATH}/${name}/-/`)
    expect(version.dist.integrity.startsWith('sha512-')).toBe(true)
    expect(version.dist.shasum).toMatch(/^[0-9a-f]{40}$/)
    // `time` 段（缺口② 的根因就在它身上：契约此前没声明，域里只能自带第二套 interface）。
    // 现在它进了 `packumentSchema` ⇒ 出参 `buildPackument()` 的 parse 既不会把它抹掉，
    // 也保证键集逐字等于契约视图（多了就 strip、少了就 parse 失败）。
    expect(packument.time['2.1.0']).toBeDefined()
    expect(Object.keys(res.json() as Record<string, unknown>).sort()).toEqual(
      Object.keys(packument).sort(),
    )
  })
})
