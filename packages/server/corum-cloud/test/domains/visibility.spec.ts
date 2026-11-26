import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import {
  marketCategoriesResponseSchema,
  type MarketCategoriesResponse,
} from '@corum/corum-cloud-contract'

import { pluginVersions, plugins } from '../../src/db/schema.js'
import {
  PUBLICLY_VISIBLE_PLUGIN_STATUS,
  PUBLICLY_VISIBLE_VERSION_STATUS,
  isPluginActive,
  isVersionPubliclyVisible,
  publiclyVisibleJoinedFilter,
  publiclyVisiblePluginFilter,
} from '../../src/domains/market/visibility.js'
import { API } from '../auth/support.js'
import { useTestApp } from '../helpers/app.js'
import { useTestDatabase } from '../helpers/db.js'
import { createFactory, uniqueName } from '../helpers/factory.js'

/**
 * **MK‑4 用例（判据④）：可见性唯一判据 `isVersionPubliclyVisible()`**
 * （`steps/step-04-market-core.md` MK‑4④，`reference/api.md` §5.4 的 F‑6 红线）。
 *
 * MK‑4④ 的字面要求是「`yank` 后该版本从 `/market/search`、`/registry/:name`、
 * `/registry/:name/-/*.tgz` **三处同时消失**，同一判据、不允许两处口径不同」。
 * 三条读面分别属 MK‑6 / MK‑5，**能在此刻交付、并且必须在此刻钉死的**是那个判据本身：
 *  · 纯函数面：`(plugins.status, audit_status)` 的**真值表**（任一状态写错就有一条用例红）；
 *  · SQL 面：`publiclyVisibleJoinedFilter()`（join 形态，M‑h/M‑i 用）与
 *    `publiclyVisiblePluginFilter()`（EXISTS 形态，M‑e/M‑f 用）与纯函数**同义**；
 *  · 接缝面：**已被接上的那个消费点**（M‑f 分类计数）在 `yank` 之后**立刻**回落 ——
 *    这是「判据唯一 + 数据变了 ⇒ 读面自动消失」这条机制的端到端证据。M‑e/M‑h/M‑i 的
 *    接线由 MK‑5/MK‑6 复用同一个函数（`visibility.ts` 的文件头写了用法）。
 */

const database = useTestDatabase()
const api = useTestApp({ database })
const factory = () => createFactory(database.db)

/** M‑f 的六分类计数（过契约 schema，形状漂移即红）。 */
async function categoryCounts(): Promise<Record<string, number>> {
  const res = await api.get(`${API}/market/categories`)
  expect(res.statusCode).toBe(200)
  const list: MarketCategoriesResponse = marketCategoriesResponseSchema.parse(res.json())
  return Object.fromEntries(list.map((item) => [item.id, item.count]))
}

/** 直接读 `latest_approved_version`（不经过 HTTP）。 */
async function latestApprovedOf(pluginId: string): Promise<string | null> {
  const rows = await database.sql.unsafe<Array<{ latest_approved_version: string | null }>>(
    'select latest_approved_version from public.plugins where id = $1',
    [pluginId],
  )
  return rows[0]?.latest_approved_version ?? null
}

/** 作者 token（真签，`fakeAuth` 关闭）。 */
async function ownerToken(): Promise<{ userId: string; headers: Record<string, string> }> {
  const user = await factory().user()
  const signed = await api.app.auth.tokens.sign({
    userId: user.id,
    role: 'user',
    deviceId: '00000000-0000-4000-8000-000000000123',
  })
  return { userId: user.id, headers: { authorization: `Bearer ${signed.token}` } }
}

describe('MK‑4④ · isVersionPubliclyVisible：唯一可见性判据（真值表 + SQL 同义 + yank 接缝）', () => {
  // ─────────────────── 真值表（纯函数） ───────────────────

  it('纯函数真值表：只有 (active, approved) 为真，其余一律不可见（fail-closed）', () => {
    expect(PUBLICLY_VISIBLE_PLUGIN_STATUS).toBe('active')
    expect(PUBLICLY_VISIBLE_VERSION_STATUS).toBe('approved')

    // 唯一为真的一格
    expect(isVersionPubliclyVisible('active', 'approved')).toBe(true)

    // 版本级：非 approved 一律不可见（draft/submitted/reviewing/rejected/yanked）
    for (const status of ['draft', 'submitted', 'reviewing', 'rejected', 'yanked']) {
      expect(isVersionPubliclyVisible('active', status), status).toBe(false)
    }

    // 插件级：整插件下架 ⇒ 名下 approved 版本也不可见（合取的另一半）
    expect(isVersionPubliclyVisible('yanked', 'approved')).toBe(false)
    expect(isPluginActive('active')).toBe(true)
    expect(isPluginActive('yanked')).toBe(false)

    // fail-closed：没拿到值 / 脏值 ⇒ 不可见（可见性判据的错误方向只能是「少给看」）
    expect(isVersionPubliclyVisible(null, 'approved')).toBe(false)
    expect(isVersionPubliclyVisible('active', null)).toBe(false)
    expect(isVersionPubliclyVisible(undefined, undefined)).toBe(false)
    expect(isVersionPubliclyVisible('ACTIVE', 'approved')).toBe(false)
    expect(isVersionPubliclyVisible('active', 'Approved')).toBe(false)
  })

  // ─────────────────── SQL 面：join 形态（M‑h / M‑i 用） ───────────────────

  it('publiclyVisibleJoinedFilter：join 查询只回 approved 版本；插件 yanked 时一行都不回', async () => {
    const owner = await factory().publisher()
    const name = `@corum-test/${uniqueName('viz-join')}`
    const plugin = await factory().plugin({ ownerUserId: owner.id, name })
    await factory().pluginVersion(plugin, { version: '1.0.0', auditStatus: 'approved' })
    await factory().pluginVersion(plugin, { version: '2.0.0', auditStatus: 'approved' })
    await factory().pluginVersion(plugin, { version: '3.0.0', auditStatus: 'draft' })
    await factory().pluginVersion(plugin, { version: '4.0.0', auditStatus: 'yanked' })

    const joined = async (): Promise<Array<{ version: string }>> =>
      await database.db
        .select({ version: pluginVersions.version })
        .from(pluginVersions)
        .innerJoin(plugins, eq(plugins.id, pluginVersions.pluginId))
        .where(and(eq(plugins.name, name), publiclyVisibleJoinedFilter()))

    const visible = await joined()
    expect(visible.map((row) => row.version).sort()).toEqual(['1.0.0', '2.0.0'])

    // 插件级下架 ⇒ 即使版本行还是 approved，也一行都不可见
    await database.db.update(plugins).set({ status: 'yanked' }).where(eq(plugins.id, plugin.id))
    expect(await joined()).toEqual([])

    // 与纯函数逐行同义：同两份数据，纯函数对这 4 行给出同样的一组结论
    const rows = await database.db
      .select({ version: pluginVersions.version, auditStatus: pluginVersions.auditStatus })
      .from(pluginVersions)
      .where(eq(pluginVersions.pluginId, plugin.id))
    const viaPureFunction = rows
      .filter((row) => isVersionPubliclyVisible('yanked', row.auditStatus))
      .map((row) => row.version)
    expect(viaPureFunction).toEqual([])
  })

  // ─────────────────── SQL 面：EXISTS 形态（M‑e / M‑f 用） ───────────────────

  it('publiclyVisiblePluginFilter：多 approved 版本只算一次插件（EXISTS 不放大），无 approved 不算', async () => {
    const owner = await factory().publisher()
    const visibleName = `@corum-test/${uniqueName('viz-ext')}`
    const visiblePlugin = await factory().plugin({ ownerUserId: owner.id, name: visibleName })
    // 两个 approved 版本 ⇒ 若用 join 计数会得到 2（这是 chips 数字与列表对不上的经典缺陷）
    await factory().pluginVersion(visiblePlugin, { version: '1.0.0', auditStatus: 'approved' })
    await factory().pluginVersion(visiblePlugin, { version: '2.0.0', auditStatus: 'approved' })

    const draftName = `@corum-test/${uniqueName('viz-draft')}`
    const draftPlugin = await factory().plugin({ ownerUserId: owner.id, name: draftName })
    await factory().pluginVersion(draftPlugin, { version: '1.0.0', auditStatus: 'draft' })
    await factory().pluginVersion(draftPlugin, { version: '2.0.0', auditStatus: 'submitted' })

    const rowsFor = async (name: string): Promise<Array<{ id: string }>> =>
      await database.db
        .select({ id: plugins.id })
        .from(plugins)
        .where(and(eq(plugins.name, name), publiclyVisiblePluginFilter(database.db)))

    expect(await rowsFor(visibleName)).toHaveLength(1)
    expect(await rowsFor(draftName)).toHaveLength(0)
  })

  // ─────────────────── 接缝面：M‑f 已接到这个判据上（MK‑4④ 的可验部分） ───────────────────

  it('④ 接缝：作者 yank 之后 /market/categories 的 count 立刻回落（判据不变、数据变了）', async () => {
    api.app.auth.rateLimiter.reset()
    const before = await categoryCounts()
    const owner = await ownerToken()
    const name = `@corum-test/${uniqueName('viz-seam')}`
    // 放进真实的分类 'agent'（六条种子之一，M‑f 只认契约闭集）
    const plugin = await factory().plugin({
      ownerUserId: owner.userId,
      name,
      categoryId: 'agent',
    })
    await factory().pluginVersion(plugin, { version: '1.0.0', auditStatus: 'approved' })
    await database.db
      .update(plugins)
      .set({ latestApprovedVersion: '1.0.0' })
      .where(eq(plugins.id, plugin.id))

    // 上架状态：chips 的 agent 计数 +1
    const published = await categoryCounts()
    expect(published['agent']).toBe((before['agent'] ?? 0) + 1)

    // 作者 yank（走 M‑c 真端点，不是直接改库）⇒ 同一判据下它立刻不可见
    const yankUrl = `${API}/plugins/${encodeURIComponent(name)}/versions/1.0.0/status`
    const yanked = await api.patch(
      yankUrl,
      { action: 'yank' },
      { headers: owner.headers },
    )
    expect(yanked.statusCode).toBe(200)

    // 三处之一（M‑f 分类计数）已经接在本判据上 ⇒ 计数回到基线
    const afterYank = await categoryCounts()
    expect(afterYank['agent']).toBe(before['agent'] ?? 0)

    // 插件级冗余列也在同一次 yank 里被重算（M‑c 的同事务义务）
    expect(await latestApprovedOf(plugin.id)).toBeNull()
  })
})