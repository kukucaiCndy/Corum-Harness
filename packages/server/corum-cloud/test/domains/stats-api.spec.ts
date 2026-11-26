import { randomUUID } from 'node:crypto'

import { beforeEach, describe, expect, it } from 'vitest'

import { pluginStatsResponseSchema } from '@corum/corum-cloud-contract'

import { STATS_ERROR_CODES } from '../../src/domains/market/routes.js'
import { DEFAULT_STATS_WINDOW, STATS_WINDOW_DAYS } from '../../src/domains/stats/query.js'
import { API, bearer } from '../auth/support.js'
import { useTestApp } from '../helpers/app.js'
import { useTestDatabase } from '../helpers/db.js'
import { createFactory, uniqueName, type TestPlugin, type TestPluginVersion } from '../helpers/factory.js'

/**
 * **MK‑10 用例（HTTP 面）：S‑a `GET /plugins/:name/stats`**
 * （`steps/step-04-market-core.md` MK‑10 ①②③、`reference/api.md` §5.6 S‑a）。
 *
 * 四组判据各自的可证形态：
 *
 * ① 出参 `{downloads, installs, byVersion[], series[]}` —— 每个字段都用**独立**算出来的
 *    期望值断言（不是「schema 通过了就算对」），并且整份响应再过一遍契约
 *    `pluginStatsResponseSchema`（wire 形状与契约同源）。
 * ② 非 owner ⇒ `403 not_owner`；admin 可看；无/坏 token ⇒ `401`；包不存在 ⇒ `404`。
 * ③ `window=7d|30d` 两种粒度都出图：`series` 的**点数 = 窗口天数**、日期**连续无空洞**
 *    （逐点 +1 天，末点 = 今天的 UTC 日期），且 `sum(series) === downloads`（图与数同一口径）。
 *
 * 全部实跑：真 PostgreSQL（隔离库）+ 真 Bearer 令牌 + **生产接线**（`buildApp()` 里注册的
 * S‑a，用例不重复注册 —— 重复注册会撞 `Method 'GET' already declared for route …`，
 * 那条报错本身就是「接线在」的旁证）。
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> | undefined }
}

describe('MK‑10 · S‑a 统计看板（owner/admin）', () => {
  const database = useTestDatabase()
  const api = useTestApp({ database })
  const factory = () => createFactory(database.db)

  // `auth` 桶按 (ip, account) 计（20/5min）：每个用例重置，限流判据不属于本文件
  beforeEach(() => {
    api.app.auth.rateLimiter.reset()
  })

  async function userWithToken(role: 'user' | 'admin' = 'user'): Promise<{
    userId: string
    headers: Record<string, string>
  }> {
    const user = await factory().user({ role })
    const signed = await api.app.auth.tokens.sign({ userId: user.id, role, deviceId: randomUUID() })
    return { userId: user.id, headers: bearer(signed.token) }
  }

  /** 造一个「有 owner + approved 版本」的插件。 */
  async function publishedPlugin(options: {
    ownerUserId?: string | undefined
    version?: string | undefined
  } = {}): Promise<{ plugin: TestPlugin; version: TestPluginVersion }> {
    return factory().publishedPlugin({
      ownerUserId: options.ownerUserId ?? undefined,
      version: options.version ?? '1.0.0',
    })
  }

  /** 直接插事件（`download_events` 是遥测行，没有 factory 实体）。 */
  async function insertEvents(options: {
    pluginId: string
    versionId?: string | null
    kind?: 'tarball' | 'install'
    daysAgo: number
    count?: number
  }): Promise<void> {
    const count = options.count ?? 1
    const createdAt = new Date(Date.now() - options.daysAgo * MS_PER_DAY).toISOString()
    for (let i = 0; i < count; i += 1) {
      await database.sql.unsafe(
        `insert into public.download_events (plugin_id, version_id, kind, install_id, created_at)
         values ($1, $2, $3, $4, $5::timestamptz)`,
        [
          options.pluginId,
          options.versionId ?? null,
          options.kind ?? 'tarball',
          options.kind === 'install' ? `inst-${randomUUID()}` : null,
          createdAt,
        ],
      )
    }
  }

  function statsUrl(name: string, window?: '7d' | '30d'): string {
    const base = `${API}/plugins/${encodeURIComponent(name)}/stats`
    return window === undefined ? base : `${base}?window=${window}`
  }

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

  /** 独立的日期序列断言：N 个点、逐点 +1 天、末点 = 今天（UTC）。 */
  function expectContinuousSeries(series: readonly { date: string; count: number }[], days: number): void {
    expect(series).toHaveLength(days)
    const today = new Date()
    const todayUtc = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()))
    for (let i = 0; i < series.length; i += 1) {
      const point = series[i]
      expect(point).toBeDefined()
      if (point === undefined) return
      // 末点是今天，往前每点一天
      const expected = new Date(todayUtc.getTime() - (series.length - 1 - i) * MS_PER_DAY)
      expect(point.date).toBe(expected.toISOString().slice(0, 10))
      expect(Number.isInteger(point.count)).toBe(true)
      expect(point.count).toBeGreaterThanOrEqual(0)
    }
  }

  it('① owner 请求 ⇒ 200，四个字段与独立算出的期望值一致，且过契约 schema', async () => {
    const owner = await userWithToken()
    const { plugin, version } = await publishedPlugin({ ownerUserId: owner.userId })
    // `factory().pluginVersion()` 直接返回版本行（不是 `{ version }` 包装；`publishedPlugin()`
    // 才返回 `{ plugin, version }`）—— 解构 `{ version }` 拿到的是 semver 字符串，`.id` 就没了。
    const second = await factory().pluginVersion(plugin, { version: '2.0.0' })

    await insertEvents({ pluginId: plugin.id, versionId: version.id, daysAgo: 1, count: 3 })
    await insertEvents({ pluginId: plugin.id, versionId: second.id, daysAgo: 2, count: 1 })
    await insertEvents({ pluginId: plugin.id, versionId: version.id, kind: 'install', daysAgo: 1, count: 2 })

    const res = await api.get(statsUrl(plugin.name), { headers: owner.headers })
    expect(res.statusCode).toBe(200)

    const body = res.json<{
      downloads: number
      installs: number
      byVersion: { version: string; downloads: number }[]
      series: { date: string; count: number }[]
    }>()

    expect(body.downloads).toBe(4)
    expect(body.installs).toBe(2)
    // 按版本：下载多的在前；相等时按版本号升序（确定性）
    expect(body.byVersion).toEqual([
      { version: '1.0.0', downloads: 3 },
      { version: '2.0.0', downloads: 1 },
    ])
    // 缺省窗口 = 7d（服务端策略）
    expectContinuousSeries(body.series, STATS_WINDOW_DAYS[DEFAULT_STATS_WINDOW])
    expect(body.series.reduce((sum, point) => sum + point.count, 0)).toBe(body.downloads)

    // 契约：整份响应能被 `pluginStatsResponseSchema` 解析（= wire 形状与契约同源）
    expect(pluginStatsResponseSchema.safeParse(body).success).toBe(true)
  })

  it('③ series 连续日无空洞：只在今天与 3 天前有事件 ⇒ 中间的日子是 0 而不是缺项', async () => {
    const owner = await userWithToken()
    const { plugin, version } = await publishedPlugin({ ownerUserId: owner.userId })

    await insertEvents({ pluginId: plugin.id, versionId: version.id, daysAgo: 0, count: 2 })
    await insertEvents({ pluginId: plugin.id, versionId: version.id, daysAgo: 3, count: 1 })

    const res = await api.get(statsUrl(plugin.name, '7d'), { headers: owner.headers })
    expect(res.statusCode).toBe(200)
    const body = res.json<{ series: { date: string; count: number }[]; downloads: number }>()

    expectContinuousSeries(body.series, 7)
    // 末点是今天（2 次）、倒数第 4 个点是 3 天前（1 次），其余一律 0
    expect(body.series[6]?.count).toBe(2)
    expect(body.series[3]?.count).toBe(1)
    expect(body.series.filter((point) => point.count === 0)).toHaveLength(5)
    expect(body.downloads).toBe(3)
  })

  it('③ 7d 与 30d 两种粒度：20 天前的事件只进 30d；点数分别是 7 / 30，且各自 sum == downloads', async () => {
    const owner = await userWithToken()
    const { plugin, version } = await publishedPlugin({ ownerUserId: owner.userId })

    await insertEvents({ pluginId: plugin.id, versionId: version.id, daysAgo: 1, count: 2 })
    await insertEvents({ pluginId: plugin.id, versionId: version.id, daysAgo: 20, count: 5 })

    const seven = await api.get(statsUrl(plugin.name, '7d'), { headers: owner.headers })
    expect(seven.statusCode).toBe(200)
    const sevenBody = seven.json<{ downloads: number; series: { date: string; count: number }[] }>()
    expectContinuousSeries(sevenBody.series, 7)
    expect(sevenBody.downloads).toBe(2)
    expect(sevenBody.series.reduce((sum, point) => sum + point.count, 0)).toBe(2)

    const thirty = await api.get(statsUrl(plugin.name, '30d'), { headers: owner.headers })
    expect(thirty.statusCode).toBe(200)
    const thirtyBody = thirty.json<{ downloads: number; series: { date: string; count: number }[] }>()
    expectContinuousSeries(thirtyBody.series, 30)
    expect(thirtyBody.downloads).toBe(7)
    expect(thirtyBody.series.reduce((sum, point) => sum + point.count, 0)).toBe(7)
  })

  it('③ 窗口外的旧事件不进任何数字（31 天前的一条 tarball 在 30d 里也是 0）', async () => {
    const owner = await userWithToken()
    const { plugin, version } = await publishedPlugin({ ownerUserId: owner.userId })
    await insertEvents({ pluginId: plugin.id, versionId: version.id, daysAgo: 31, count: 4 })

    const res = await api.get(statsUrl(plugin.name, '30d'), { headers: owner.headers })
    expect(res.statusCode).toBe(200)
    const body = res.json<{ downloads: number; byVersion: unknown[]; series: { count: number }[] }>()
    expect(body.downloads).toBe(0)
    // 没有下载的版本不出现在 `byVersion`（它回答「下载来自哪几个版本」）
    expect(body.byVersion).toEqual([])
    expect(body.series.every((point) => point.count === 0)).toBe(true)
  })

  it('① 版本被删后事件保留在总数里（version_id 置 NULL），但进不了 byVersion', async () => {
    const owner = await userWithToken()
    const { plugin, version } = await publishedPlugin({ ownerUserId: owner.userId })
    await insertEvents({ pluginId: plugin.id, versionId: version.id, daysAgo: 1, count: 2 })
    // 手工造一条「版本已删」的孤儿事件（data-model §6.1：删版本只把 version_id 置 NULL）
    await insertEvents({ pluginId: plugin.id, versionId: null, daysAgo: 1, count: 3 })

    const res = await api.get(statsUrl(plugin.name), { headers: owner.headers })
    expect(res.statusCode).toBe(200)
    const body = res.json<{ downloads: number; byVersion: { version: string; downloads: number }[] }>()
    expect(body.downloads).toBe(5)
    expect(body.byVersion).toEqual([{ version: '1.0.0', downloads: 2 }])
  })

  it('① install 只进 installs（不进 downloads / series），去重后的行数才是 installs', async () => {
    const owner = await userWithToken()
    const { plugin, version } = await publishedPlugin({ ownerUserId: owner.userId })

    // 两次同一 installId（去重 ⇒ 1 行）+ 一次不同 installId（⇒ 2 行）
    for (const installId of ['i-1', 'i-1', 'i-2']) {
      const res = await api.post(`${API}/market/install-events`, {
        name: plugin.name,
        version: version.version,
        installId,
        outcome: 'installed',
      })
      expect(res.statusCode).toBe(202)
    }

    const res = await api.get(statsUrl(plugin.name), { headers: owner.headers })
    expect(res.statusCode).toBe(200)
    const body = res.json<{ downloads: number; installs: number; series: { count: number }[] }>()
    expect(body.downloads).toBe(0)
    expect(body.installs).toBe(2)
    expect(body.series.every((point) => point.count === 0)).toBe(true)
  })

  it('② 非 owner ⇒ 403 not_owner（且不是 404 —— 包名是公开信息）', async () => {
    const owner = await userWithToken()
    const outsider = await userWithToken()
    const { plugin } = await publishedPlugin({ ownerUserId: owner.userId })

    const res = await api.get(statsUrl(plugin.name), { headers: outsider.headers })
    const body = expectError(res, 403, STATS_ERROR_CODES.notOwner)
    expect(body.error.details?.pluginId).toBe(plugin.id)
  })

  it('② admin 可看别人的插件（200）', async () => {
    const owner = await userWithToken()
    const admin = await userWithToken('admin')
    const { plugin, version } = await publishedPlugin({ ownerUserId: owner.userId })
    await insertEvents({ pluginId: plugin.id, versionId: version.id, daysAgo: 1 })

    const res = await api.get(statsUrl(plugin.name), { headers: admin.headers })
    expect(res.statusCode).toBe(200)
    expect(res.json<{ downloads: number }>().downloads).toBe(1)
  })

  it('② 401（无 token / 坏 token）与 404（包不存在）', async () => {
    const { plugin } = await publishedPlugin()

    const anonymous = await api.get(statsUrl(plugin.name))
    expectError(anonymous, 401, 'unauthorized')

    // `token_invalid` 而不是 `unauthorized`：AUTH‑3⑤ 的分档里「没带 token」才是
    // `unauthorized`，「带了但验签不过」是 `token_invalid`（桌面据此登出而不是静默刷新）。
    // 口径只在 `domains/auth/bearer.ts` 一处，本文件不另立一套。
    const bad = await api.get(statsUrl(plugin.name), { headers: bearer('not-a-token') })
    expectError(bad, 401, 'token_invalid')

    const owner = await userWithToken()
    const missing = await api.get(statsUrl(`@corum-test/${uniqueName('nope')}`), {
      headers: owner.headers,
    })
    expectError(missing, 404, 'not_found')
  })

  it('③ 非法窗口（?window=14d）⇒ 400（契约枚举是闭集）', async () => {
    const owner = await userWithToken()
    const { plugin } = await publishedPlugin({ ownerUserId: owner.userId })

    const res = await api.get(`${statsUrl(plugin.name)}?window=14d`, { headers: owner.headers })
    expect(res.statusCode).toBe(400)
  })
})