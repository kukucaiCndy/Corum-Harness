import { describe, expect, it } from 'vitest'

import {
  marketCategoriesResponseSchema,
  type MarketCategory,
} from '@corum/corum-cloud-contract'

import { DEFAULT_RATE_LIMITS, RETRY_AFTER_HEADER } from '../../src/http/rate-limit.js'
import { useTestApp, type InjectOptions } from '../helpers/app.js'
import { useTestDatabase } from '../helpers/db.js'
import { createFactory, uniqueName } from '../helpers/factory.js'

/**
 * **MK‑7 用例：`GET /market/categories`**（`steps/step-04-market-core.md` MK‑7，
 * `reference/api.md` §5.4 M‑f）。
 *
 * 判据面是**真端点 + 真库**（`useTestApp` 走 `buildApp`，市场域路由按生产方式挂在
 * `CLOUD_API_PREFIX` 下），不是「函数返回了数组」：
 *  ① 六分类**全返回**、顺序 = `sort_order`、`label` 逐项对齐 `0002_categories_seed.sql`；
 *  ② `count` = 该分类下**公开可见**插件数（`status='active'` ∧ 存在 `approved` 版本，
 *     与 F‑6 `isVersionPubliclyVisible()` 同口径），一个插件多个 approved 版本**只算一次**；
 *  ③ `draft` / `submitted` / `rejected` 版本**不计**；插件级 `status='yanked'` 也**不计**
 *     （合取条件的两半都要，任一缺半就等于「下架了还能在 chips 上数到」）；
 *  ④ 空分类**照常返回 `count: 0`**（UI 的 chips 条数必须稳定）；
 *  ⑤ 排序**稳定**：`sort_order` 打平时按 `id` 兜底，两次请求逐字相等（不是「看起来有序」）；
 *  ⑥ 公开端点**无鉴权**（不带任何 token / cookie 就 200），限流走 `search` 桶**按 IP**；
 *  ⑦ 契约闭集：库里出现第七个分类 id 时它**不外泄**（wire 的 `id` 是枚举，见 `categories.ts`）。
 *
 * 计数一律用**增量**断言（先读基线再读变化），不假设「这个文件是第一个跑用例的」——
 * 但六分类基线为 0 的那一条确实依赖本文件独占一个隔离库（`useTestDatabase()` 每文件一库），
 * 这一条由本文件首个 `it` 承担，并在断言前先确认基线。
 */

const API = '/api/v1'
const CATEGORIES_URL = `${API}/market/categories`

const database = useTestDatabase()
/**
 * **不传 `routes`**：M‑f 已经由 `buildApp()`（`src/app.ts` 的市场域段）挂在
 * `CLOUD_API_PREFIX` 下 —— 用例验的就是**生产接线**，再注册一次会撞
 * `Method 'GET' already declared for route '/api/v1/market/categories'`
 * （这条报错本身就是「接线在 = 路由真的装上了」的旁证）。限流器同样是生产那一个
 * `app.auth.rateLimiter` 实例（与认证域/资料域共享计数，SEC‑1①）。
 */
const api = useTestApp({ database })
const factory = () => createFactory(database.db)

/** 调一次 M‑f 并**先过契约 schema**（任何形状漂移在这里就是红，而不是靠逐字段断言碰运气）。 */
async function fetchCategories(options?: Omit<InjectOptions, 'url' | 'method' | 'payload'>) {
  const res = await api.get(CATEGORIES_URL, options)
  const body: unknown = res.json()
  const parsed = marketCategoriesResponseSchema.safeParse(body)
  if (!parsed.success) {
    throw new Error(`M‑f 响应未过契约 schema：${JSON.stringify(parsed.error.issues)}`)
  }
  return { res, categories: parsed.data }
}

/** 单分类计数（不存在该条目 ⇒ 抛错：六分类必须全在，`undefined` 不是合法结果）。 */
function countOf(list: readonly MarketCategory[], id: string): number {
  const row = list.find((item) => item.id === id)
  if (row === undefined) throw new Error(`响应里缺分类 ${id}（MK‑7②：空分类也必须返回）`)
  return row.count
}

describe('MK‑7 · M‑f `GET /market/categories`（六分类目录 + 公开可见计数）', () => {
  it('① 六分类全返回：顺序 = sort_order、label 对齐种子、公开端点无鉴权、全部过契约 schema', async () => {
    // 本文件的隔离库此刻还没有任何插件 ⇒ 基线全是 0（下面的增量断言都以它为起点）
    const { res, categories } = await fetchCategories()

    expect(res.statusCode).toBe(200)
    // ⑥ 公开端点：随便带一个**无效** Bearer 也照样 200（说明这条路由根本不挂守卫，
    // 不是「守卫恰好放行」）
    const withBogusToken = await api.get(CATEGORIES_URL, {
      headers: { authorization: 'Bearer not-a-real-token' },
    })
    expect(withBogusToken.statusCode).toBe(200)
    expect(res.headers['www-authenticate']).toBeUndefined()

    // ① 顺序 = 库里 sort_order（种子 0..5），不是字母序、也不是 label 序
    expect(categories.map((item) => item.id)).toEqual([
      'agent',
      'tool',
      'theme',
      'search',
      'terminal',
      'other',
    ])
    expect(categories.map((item) => item.label)).toEqual([
      'Agent',
      '工具',
      '主题',
      '检索',
      '终端',
      '其他',
    ])
    // ④ 空库 ⇒ 六条全在、count 全 0（没有一条「因为没插件而消失」）
    expect(categories.map((item) => item.count)).toEqual([0, 0, 0, 0, 0, 0])
  })

  it('② count = 公开可见插件数：建插件 + approved 版本才计数；多 approved 版本只算一个插件', async () => {
    const baseline = await fetchCategories()
    expect(countOf(baseline.categories, 'tool')).toBe(0)
    expect(countOf(baseline.categories, 'agent')).toBe(0)

    // 一个插件 + 一个 approved 版本 ⇒ tool 的 count 从 0 变 1（其它分类不动）
    const { plugin } = await factory().publishedPlugin({
      categoryId: 'tool',
      name: `@corum-test/${uniqueName('mk7')}`,
    })
    const afterFirst = await fetchCategories()
    expect(countOf(afterFirst.categories, 'tool')).toBe(1)
    expect(countOf(afterFirst.categories, 'agent')).toBe(0)
    expect(countOf(afterFirst.categories, 'theme')).toBe(0)

    // 同一插件再加一个 approved 版本 ⇒ **仍是 1**（chips 数的是插件，不是版本 ——
    // 用 join+count(*) 写会变成 2，而点进去 M‑e 只有 1 条）
    await factory().pluginVersion(plugin, { version: '1.1.0', auditStatus: 'approved' })
    const afterSecondVersion = await fetchCategories()
    expect(countOf(afterSecondVersion.categories, 'tool')).toBe(1)

    // 另一个分类的插件进来只动自己那一条
    await factory().publishedPlugin({ categoryId: 'agent', name: `@corum-test/${uniqueName('mk7')}` })
    const afterAgent = await fetchCategories()
    expect(countOf(afterAgent.categories, 'tool')).toBe(1)
    expect(countOf(afterAgent.categories, 'agent')).toBe(1)
    expect(countOf(afterAgent.categories, 'theme')).toBe(0)
  })

  it('③ 非 approved 版本不计：draft / submitted / rejected 都让该分类保持 0，转为 approved 才 +1', async () => {
    const baseline = countOf((await fetchCategories()).categories, 'theme')

    const plugin = await factory().plugin({
      categoryId: 'theme',
      name: `@corum-test/${uniqueName('mk7-draft')}`,
      status: 'active',
    })
    // 三种「不公开」的版本态各来一个（版本号只允许 semver core，故用互不相同的号）
    for (const [version, auditStatus] of [
      ['1.0.0', 'draft'],
      ['1.0.1', 'submitted'],
      ['1.0.2', 'rejected'],
    ] as const) {
      await factory().pluginVersion(plugin, { version, auditStatus })
    }

    const afterDrafts = await fetchCategories()
    // 插件是 active、但没有 approved 版本 ⇒ 仍未公开可见（F‑6 的合取条件）
    expect(countOf(afterDrafts.categories, 'theme')).toBe(baseline)

    // 同一个插件补一个 approved 版本 ⇒ 立刻计 1（同一行插件，不是新增插件）
    await factory().pluginVersion(plugin, { version: '1.0.3', auditStatus: 'approved' })
    const afterApproved = await fetchCategories()
    expect(countOf(afterApproved.categories, 'theme')).toBe(baseline + 1)
  })

  it('③b 插件级 status=yanked 不计：approved 版本也救不回已下架插件（合取条件的另一半）', async () => {
    const baseline = countOf((await fetchCategories()).categories, 'search')

    await factory().publishedPlugin({
      categoryId: 'search',
      status: 'yanked',
      name: `@corum-test/${uniqueName('mk7-yanked')}`,
    })

    const after = await fetchCategories()
    expect(countOf(after.categories, 'search')).toBe(baseline)
  })

  it('⑤ 排序稳定：sort_order 打平时按 id 兜底，两次请求逐字相等', async () => {
    // 把 tool / theme 的 sort_order 都改成 0（与种子里 agent 的 0 打平）⇒ 三条同值，
    // 顺序必须由 id 兜底：agent < theme < tool。只按 sort_order 排序时同值行的先后
    // 在 PostgreSQL 里是未定义的 —— 这条用例正是锁那个「未定义」。
    await database.sql.unsafe(`update public.categories set sort_order = 0 where id = 'tool'`)
    await database.sql.unsafe(`update public.categories set sort_order = 0 where id = 'theme'`)

    const first = await fetchCategories()
    const second = await fetchCategories()

    expect(first.categories.map((item) => item.id)).toEqual([
      'agent',
      'theme',
      'tool',
      'search',
      'terminal',
      'other',
    ])
    // 稳定性判据：两次调用的 JSON 逐字相等（连 count 与顺序一起）
    expect(second.categories).toEqual(first.categories)
    expect(JSON.stringify(second.categories)).toBe(JSON.stringify(first.categories))
  })

  it('⑥ 限流走 `search` 桶、按 IP 计：一次请求消耗一次配额，打满 ⇒ 429 且 details.bucket=search', async () => {
    const limiter = api.app.auth.rateLimiter
    const bucket = DEFAULT_RATE_LIMITS.buckets.search
    const blockedIp = '198.51.100.77'
    const otherIp = '198.51.100.78'

    // 归属判据：这条路由消耗的是 `search` 桶（而不是新开的桶，也不是不计数的公开面）
    const before = limiter.peek('search', { ip: blockedIp })
    expect(before.limit).toBe(bucket.limit)
    const ok = await api.get(CATEGORIES_URL, { remoteAddress: blockedIp })
    expect(ok.statusCode).toBe(200)
    const after = limiter.peek('search', { ip: blockedIp })
    expect(after.remaining).toBe(before.remaining - 1)

    // 打满同一 IP 的配额（用 limiter 直接计数：省掉 120 次 HTTP，判据相同）
    while (limiter.consume('search', { ip: blockedIp }).allowed) {
      /* 消耗到超限为止 */
    }
    const blocked = await api.get(CATEGORIES_URL, { remoteAddress: blockedIp })
    expect(blocked.statusCode).toBe(429)
    expect(Number(blocked.headers[RETRY_AFTER_HEADER])).toBeGreaterThan(0)
    const errorBody = blocked.json() as {
      error: { code: string; details?: { bucket?: string; dimension?: string } }
    }
    expect(errorBody.error.code).toBe('rate_limited')
    expect(errorBody.error.details?.bucket).toBe('search')
    expect(errorBody.error.details?.dimension).toBe('ip')

    // 按 IP 计 ⇒ 另一个 IP 不受影响（这条锁不是全局限流）
    const otherOk = await api.get(CATEGORIES_URL, { remoteAddress: otherIp })
    expect(otherOk.statusCode).toBe(200)
  })

  it('⑦ 契约闭集：库里多出来的分类 id 不外泄（wire 的 id 是六值枚举）', async () => {
    // 手工灌一行不在枚举里的分类（data-model 的 `categories.id` 是 text，没有 CHECK 兜底）
    const stray = uniqueName('stray-category')
    await factory().category({ id: stray, label: '第七类', sortOrder: 99 })
    // 连它的插件一起造（若查询没做闭集过滤，这一行会带着 count:1 出现在 chips 里）
    await factory().publishedPlugin({
      categoryId: stray,
      name: `@corum-test/${uniqueName('mk7-stray')}`,
    })

    const { categories } = await fetchCategories()
    // 顺序归 ⑤ 管，这里只锁「集合仍是那六个、多出来的那个不在里面」
    expect([...categories.map((item) => item.id)].sort()).toEqual([
      'agent',
      'other',
      'search',
      'terminal',
      'theme',
      'tool',
    ])
    expect(categories.some((item) => item.id === stray)).toBe(false)
  })
})