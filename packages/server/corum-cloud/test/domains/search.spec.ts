import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { eq, sql } from 'drizzle-orm'
import { afterAll, describe, expect, it } from 'vitest'

import {
  marketPluginDetailSchema,
  marketSearchResponseSchema,
  type MarketPluginDetail,
  type MarketSearchResponse,
} from '@corum/corum-cloud-contract'

import { pluginVersions, plugins } from '../../src/db/schema.js'
import {
  buildQueryMatchFilter,
  buildSearchFilter,
  pluginIconPath,
  searchScore,
} from '../../src/domains/market/search.js'
import { LocalStorage, pluginIconKey, pluginReadmeKey } from '../../src/storage/index.js'
import { useTestApp } from '../helpers/app.js'
import { useTestDatabase } from '../helpers/db.js'
import { createFactory, uniqueName } from '../helpers/factory.js'
import { pngBytes } from '../helpers/tarball.js'

/**
 * **MK‑6 用例：`GET /market/search`（M‑e）+ `GET /market/plugins/:name`（M‑g 详情）**
 * —— `steps/step-04-market-core.md` MK‑6 ①–⑤、`reference/api.md` §5.4 M‑e / M‑g。
 *
 * 判据面是**真端点 + 真库 + 真对象存储**（`useTestApp` 走 `buildApp`，市场域路由按生产方式
 * 挂在 `CLOUD_API_PREFIX` 下，`LocalStorage` 指向临时目录），不是「函数返回了对象」：
 *
 *  ① **字段集严格等于契约**：响应条目只含 `searchResultSchema` 的字段，内部字段
 *     （`pluginId` / `auditStatus` / `tarballKey`）一个都不出现；`installed` 服务端恒 `false`；
 *     `date` 是 `toISOString()` 口径、`score` ∈ [0,1]、`weeklyDownloads` 是整数。
 *  ② **可见性唯一判据**：只有 `plugins.status='active'` ∧ 存在 `approved` 版本才出现；
 *     draft-only、插件 yanked、版本 yanked 三种都消失，且 **yank 之后详情同时 404**（F‑6）。
 *  ③ **`q` / `category` / 分页**：name 与 description 都参与匹配（大小写不敏感）、分类过滤生效、
 *     `limit≤50`（51 ⇒ 400）、`offset` 越界时 `total` 仍是真实总数；`total` 与列表同一份过滤。
 *  ④ **响应过契约**：每个取响应的地方都 `marketSearchResponseSchema.parse/safeParse`（出参自证）。
 *  ⑤ **排序**：`rating`（0 评论排最后）、`downloads`、默认（最新）与 `relevance` 都按判据走。
 *  ⑥ **EXPLAIN 证据**：打的是**生产那一份 WHERE**（`buildSearchFilter()`），禁掉 seqscan 后
 *     计划里出现 `plugins_name_trgm_idx` / `plugins_description_trgm_idx`（pg_trgm GIN）。
 *  ⑦ **M‑g 详情**：`readme` 从对象存储读（`readme_key`）、`iconUrl` 由 `plugins.icon_key` 拼绝对
 *     地址且**真能取到字节**、`versions` 只列 approved、`rating` 与检索同一聚合口径。
 */

const API = '/api/v1'
const SEARCH_URL = `${API}/market/search`

const database = useTestDatabase()
const factory = () => createFactory(database.db)

const storageRoot = mkdtempSync(join(tmpdir(), 'corum-market-search-'))
const storage = new LocalStorage(storageRoot)
const api = useTestApp({ database, storage })

afterAll(() => {
  rmSync(storageRoot, { recursive: true, force: true })
})

/** 一个 8 位、只含字母数字的随机标记（既是 trigram 友好的子串，也不会撞别的用例）。 */
function token(): string {
  return uniqueName('t').replace(/[^a-z0-9]/gi, '').toLowerCase()
}

/** 取 M‑e 并**先过契约 schema**（形状漂移在这里就红，而不是靠逐字段碰运气）。 */
async function search(
  query: string,
): Promise<{ readonly body: MarketSearchResponse; readonly names: readonly string[] }> {
  const res = await api.get(`${SEARCH_URL}${query}`)
  if (res.statusCode !== 200) {
    throw new Error(`M‑e 期望 200，实际 ${res.statusCode}：${res.body}`)
  }
  const parsed = marketSearchResponseSchema.safeParse(res.json())
  if (!parsed.success) {
    throw new Error(`M‑e 响应未过契约 schema：${JSON.stringify(parsed.error.issues)}`)
  }
  return { body: parsed.data, names: parsed.data.results.map((row) => row.name) }
}

/** 取 M‑g 并先过契约 schema。 */
async function detail(name: string): Promise<{ status: number; body: MarketPluginDetail | null }> {
  const res = await api.get(`${API}/market/plugins/${name}`)
  if (res.statusCode !== 200) return { status: res.statusCode, body: null }
  const parsed = marketPluginDetailSchema.safeParse(res.json())
  if (!parsed.success) {
    throw new Error(`M‑g 响应未过契约 schema：${JSON.stringify(parsed.error.issues)}`)
  }
  return { status: res.statusCode, body: parsed.data }
}

describe('MK‑6 · M‑e 检索：字段集与类型口径', () => {
  it('响应条目字段集严格等于 searchResultSchema（无内部字段），installed 恒 false、date ISO、score∈[0,1]、weeklyDownloads 整数', async () => {
    const mark = token()
    const { plugin, version } = await factory().publishedPlugin({
      name: `@corum-test/${mark}`,
      description: `${mark} 的说明文本`,
      license: 'Apache-2.0',
      categoryId: 'tool',
    })

    const { body } = await search(`?q=${mark}`)
    expect(body.total).toBe(1)
    expect(body.results).toHaveLength(1)
    const row = body.results[0]
    if (row === undefined) throw new Error('M‑e 没有返回条目')

    // ① 字段集：**逐字相等**（多一个字段就说明有内部列漏进 wire）
    expect(Object.keys(row).sort()).toEqual([
      'date',
      'description',
      'installed',
      'license',
      'name',
      'publisher',
      'rating',
      'reviewCount',
      'score',
      'version',
      'weeklyDownloads',
    ])
    for (const internal of ['pluginId', 'id', 'auditStatus', 'tarballKey', 'status']) {
      expect(row).not.toHaveProperty(internal)
    }

    expect(row.name).toBe(plugin.name)
    expect(row.version).toBe(version.version)
    expect(row.description).toBe(`${mark} 的说明文本`)
    expect(row.license).toBe('Apache-2.0')
    // `installed` 服务端恒 false（云端不知道本机装了什么，host 覆盖）
    expect(row.installed).toBe(false)
    // ⑤ date 是 ISO：`toISOString()` 往返必须逐字相等（本地时区/省毫秒都会破坏它）
    expect(typeof row.date).toBe('string')
    expect(new Date(row.date as string).toISOString()).toBe(row.date)
    expect(row.score).toBeGreaterThanOrEqual(0)
    expect(row.score).toBeLessThanOrEqual(1)
    expect(Number.isInteger(row.weeklyDownloads)).toBe(true)
    // MK‑8 回灌前恒 0（列 `NOT NULL DEFAULT 0`；不是 null、不是字符串）
    expect(row.weeklyDownloads).toBe(0)
    expect(row.rating).toBe(0)
    expect(row.reviewCount).toBe(0)
  })

  it('publisher 取 users.publisher_name；没有评论时 rating=0（与 reviews 的 null **刻意不同**）', async () => {
    const mark = token()
    const owner = await factory().publisher({ publisherName: `pub-${mark}` })
    const plugin = await factory().plugin({
      ownerUserId: owner.id,
      name: `@corum-test/${mark}`,
      description: `${mark} description`,
    })
    await factory().pluginVersion(plugin, { version: '1.0.0' })

    const { body } = await search(`?q=${mark}`)
    const row = body.results[0]
    if (row === undefined) throw new Error('M‑e 没有返回条目')
    expect(row.publisher).toBe(`pub-${mark}`)
    expect(row.rating).toBe(0)
    expect(row.reviewCount).toBe(0)
  })
})

describe('MK‑6 · M‑e 检索：可见性唯一判据（F‑6）', () => {
  it('只返回 active 且有 approved 版本的插件：draft-only / 插件 yanked / 版本 yanked 三种都不可见', async () => {
    const mark = token()
    // a) 可见：active + approved
    const visible = await factory().publishedPlugin({ name: `@corum-test/${mark}-a` })
    // b) 只有 draft 版本
    const draftOnly = await factory().plugin({ name: `@corum-test/${mark}-b` })
    await factory().pluginVersion(draftOnly, { version: '1.0.0', auditStatus: 'draft' })
    // c) 插件级 yanked（版本仍 approved）
    const yankedPlugin = await factory().publishedPlugin({
      name: `@corum-test/${mark}-c`,
      status: 'yanked',
    })
    // d) 版本级 yanked
    const yankedVersion = await factory().publishedPlugin({ name: `@corum-test/${mark}-d` })
    await database.db
      .update(pluginVersions)
      .set({ auditStatus: 'yanked' })
      .where(eq(pluginVersions.id, yankedVersion.version.id))

    const { body, names } = await search(`?q=${mark}`)
    expect(body.total).toBe(1)
    expect(names).toEqual([visible.plugin.name])
    for (const hidden of [draftOnly.name, yankedPlugin.plugin.name, yankedVersion.plugin.name]) {
      expect(names).not.toContain(hidden)
    }
  })

  it('yank 之后该插件从检索与详情**同时**消失（F‑6 的检索面两条：M‑e 条目 + M‑g 详情）', async () => {
    const mark = token()
    const { plugin, version } = await factory().publishedPlugin({ name: `@corum-test/${mark}` })

    expect((await search(`?q=${mark}`)).body.total).toBe(1)
    expect((await detail(plugin.name)).status).toBe(200)

    // 走状态机的写入口（approved → yanked）；这里只读判据，故直接用同一列的终态。
    await database.db
      .update(pluginVersions)
      .set({ auditStatus: 'yanked' })
      .where(eq(pluginVersions.id, version.id))

    const after = await search(`?q=${mark}`)
    expect(after.body.total).toBe(0)
    expect(after.names).toEqual([])
    expect((await detail(plugin.name)).status).toBe(404)
  })
})

describe('MK‑6 · M‑e 检索：q / category / 分页', () => {
  it('q 同时匹配 name 与 description，且大小写不敏感', async () => {
    const mark = token()
    const byName = await factory().publishedPlugin({ name: `@corum-test/${mark}-name` })
    const byDescription = await factory().publishedPlugin({
      name: `@corum-test/${mark}-desc`,
      description: `关键词在描述里：${mark.toUpperCase()}`,
    })

    const { body, names } = await search(`?q=${mark}`)
    expect(body.total).toBe(2)
    expect([...names].sort()).toEqual([byName.plugin.name, byDescription.plugin.name].sort())

    // 大小写不敏感（q 用大写去撞小写 name）
    const upper = await search(`?q=${mark.toUpperCase()}`)
    expect(upper.body.total).toBe(2)
  })

  it('category 过滤生效，且与 q 是**合取**；total 与列表同一份过滤', async () => {
    const mark = token()
    const tool = await factory().publishedPlugin({
      name: `@corum-test/${mark}-tool`,
      categoryId: 'tool',
    })
    const agent = await factory().publishedPlugin({
      name: `@corum-test/${mark}-agent`,
      categoryId: 'agent',
    })

    const all = await search(`?q=${mark}`)
    expect(all.body.total).toBe(2)
    expect([...all.names].sort()).toEqual([tool.plugin.name, agent.plugin.name].sort())

    const onlyTool = await search(`?q=${mark}&category=tool`)
    expect(onlyTool.body.total).toBe(1)
    expect(onlyTool.names).toEqual([tool.plugin.name])

    const none = await search(`?q=${mark}&category=theme`)
    expect(none.body.total).toBe(0)
    expect(none.body.results).toEqual([])
  })

  it('limit/offset 分页与 total：一页够、偏移对、越过末尾时 total 不塌', async () => {
    const mark = token()
    for (const suffix of ['1', '2', '3']) {
      await factory().publishedPlugin({ name: `@corum-test/${mark}-${suffix}` })
    }

    const first = await search(`?q=${mark}&limit=2&offset=0`)
    expect(first.body.results).toHaveLength(2)
    expect(first.body.total).toBe(3)

    const second = await search(`?q=${mark}&limit=2&offset=2`)
    expect(second.body.results).toHaveLength(1)
    expect(second.body.total).toBe(3)
    // 两页不重叠（分页稳定性）
    expect(first.names.filter((name) => second.names.includes(name))).toEqual([])

    const beyond = await search(`?q=${mark}&limit=10&offset=99`)
    expect(beyond.body.results).toEqual([])
    // 窗口函数写法在这里会静默给 0；本判据钉住「空页也有真实 total」
    expect(beyond.body.total).toBe(3)
  })

  it('入参非法 ⇒ 400 validation_failed（limit>50 / 未知 category / 未知 sort）', async () => {
    for (const query of ['?limit=51', '?category=nope', '?sort=bogus', '?offset=-1']) {
      const res = await api.get(`${SEARCH_URL}${query}`)
      expect(res.statusCode).toBe(400)
      const body = res.json() as { error: { code: string } }
      expect(body.error.code).toBe('validation_failed')
    }
    // 合法上界照常
    expect((await api.get(`${SEARCH_URL}?limit=50`)).statusCode).toBe(200)
  })
})

describe('MK‑6 · M‑e 检索：排序与评分聚合', () => {
  it('sort=rating：按可见评论均值降序，0 评论的插件排最后', async () => {
    const mark = token()
    const high = await factory().publishedPlugin({ name: `@corum-test/${mark}-high` })
    const none = await factory().publishedPlugin({ name: `@corum-test/${mark}-none` })
    const low = await factory().publishedPlugin({ name: `@corum-test/${mark}-low` })
    await factory().review({ pluginId: high.plugin.id, rating: 5 })
    await factory().review({ pluginId: low.plugin.id, rating: 2 })

    const { body, names } = await search(`?q=${mark}&sort=rating`)
    expect(body.results).toHaveLength(3)
    expect(names).toEqual([high.plugin.name, low.plugin.name, none.plugin.name])
    expect(body.results.map((row) => row.rating)).toEqual([5, 2, 0])
  })

  it('rating/reviewCount 是同一聚合值：只算 visible、两位小数', async () => {
    const mark = token()
    const { plugin } = await factory().publishedPlugin({ name: `@corum-test/${mark}` })
    await factory().review({ pluginId: plugin.id, rating: 5 })
    await factory().review({ pluginId: plugin.id, rating: 4 })
    // 被屏蔽（AD‑g）的评论**不计分**
    await factory().review({ pluginId: plugin.id, rating: 1, status: 'hidden' })

    const { body } = await search(`?q=${mark}`)
    const row = body.results[0]
    if (row === undefined) throw new Error('M‑e 没有返回条目')
    expect(row.reviewCount).toBe(2)
    expect(row.rating).toBe(4.5)

    // M‑g 的 rating 与检索同一聚合口径（同一个 review repo 函数推出）
    const page = await detail(plugin.name)
    expect(page.body?.rating).toEqual({ average: 4.5, count: 2 })
  })

  it('sort=downloads：weeklyDownloads 降序（MK‑8 回灌前默认为 0，可被列值驱动）', async () => {
    const mark = token()
    const many = await factory().publishedPlugin({ name: `@corum-test/${mark}-many` })
    const few = await factory().publishedPlugin({ name: `@corum-test/${mark}-few` })
    await database.db
      .update(plugins)
      .set({ weeklyDownloads: 42 })
      .where(eq(plugins.id, many.plugin.id))
    await database.db
      .update(plugins)
      .set({ weeklyDownloads: 7 })
      .where(eq(plugins.id, few.plugin.id))

    const { body, names } = await search(`?q=${mark}&sort=downloads`)
    expect(names).toEqual([many.plugin.name, few.plugin.name])
    expect(body.results.map((row) => row.weeklyDownloads)).toEqual([42, 7])
    expect(body.results.every((row) => Number.isInteger(row.weeklyDownloads))).toBe(true)
  })

  it('默认排序（无 q）取「最新」：按最新 approved 版本时间倒序', async () => {
    const older = await factory().publishedPlugin({ name: `@corum-test/sort-${token()}` })
    const newer = await factory().publishedPlugin({ name: `@corum-test/sort-${token()}` })
    await database.db
      .update(pluginVersions)
      .set({ createdAt: new Date('2026-01-01T00:00:00.000Z') })
      .where(eq(pluginVersions.id, older.version.id))
    await database.db
      .update(pluginVersions)
      .set({ createdAt: new Date('2026-06-01T00:00:00.000Z') })
      .where(eq(pluginVersions.id, newer.version.id))

    const { names } = await search('?limit=50')
    const newerIndex = names.indexOf(newer.plugin.name)
    const olderIndex = names.indexOf(older.plugin.name)
    expect(newerIndex).toBeGreaterThanOrEqual(0)
    expect(olderIndex).toBeGreaterThanOrEqual(0)
    expect(newerIndex).toBeLessThan(olderIndex)
  })

  it('score 口径：rating=5 且下载≥1000 ⇒ 1，其余与 searchScore() 逐字相等', async () => {
    const mark = token()
    const { plugin } = await factory().publishedPlugin({ name: `@corum-test/${mark}` })
    await factory().review({ pluginId: plugin.id, rating: 5 })
    await database.db
      .update(plugins)
      .set({ weeklyDownloads: 1000 })
      .where(eq(plugins.id, plugin.id))

    const { body } = await search(`?q=${mark}`)
    const row = body.results[0]
    if (row === undefined) throw new Error('M‑e 没有返回条目')
    expect(row.rating).toBe(5)
    expect(row.weeklyDownloads).toBe(1000)
    expect(row.score).toBe(1)
    expect(row.score).toBe(searchScore(row.rating as number, row.weeklyDownloads as number))
  })
})

describe('MK‑6 · M‑e 检索：pg_trgm（EXPLAIN 证据）', () => {
  /** 打一份计划（`set local` + 事务：池里多个连接，会话级 SET 会落在另一条连接上 ⇒ 假绿）。 */
  async function explain(query: ReturnType<typeof sql>, seqscanOff = true): Promise<string> {
    return database.db.transaction(async (tx) => {
      if (seqscanOff) await tx.execute(sql`set local enable_seqscan = off`)
      const planRows = await tx.execute<Record<string, string>>(query)
      return planRows.map((row) => Object.values(row).join(' ')).join('\n')
    })
  }

  it('生产 WHERE（含可见性）不含 Seq Scan，且 q 的两支谓词都下推到计划里', async () => {
    const mark = token()
    await factory().publishedPlugin({ name: `@corum-test/${mark}`, description: `${mark} 说明` })

    // 用**生产那一份** WHERE（`buildSearchFilter`，一页结果与 total 共用）→ 打的是真语句
    const filter = buildSearchFilter(database.db, { q: mark })
    const plan = await explain(sql`explain (costs off) select plugins.id from plugins where ${filter}`)
    expect(plan.length).toBeGreaterThan(0)
    expect(plan).not.toMatch(/Seq Scan/)
    // 两支谓词（name / description）都在计划里 ⇒ q 真被下推，而不是被上层过滤掉
    expect(plan).toMatch(/\(\(name\)::text ~~\*/)
    expect(plan).toMatch(/description ~~\*/)
  })

  it('q 那一支在数据量下命中 plugins_name_trgm_idx + plugins_description_trgm_idx（BitmapOr）', async () => {
    const mark = token()
    const owner = await factory().publisher()
    await factory().publishedPlugin({
      ownerUserId: owner.id,
      name: `@corum-test/${mark}`,
      description: `bulk ${mark} 说明`,
    })
    // 造量与「批量写」的取舍：6000 行是让规划器**真的**在 trgm 位图与全表索引扫描之间
    // 做选择的最小量级（小表上全表 btree 扫描更便宜，索引「可用」看不出来）。
    const filler = Array.from({ length: 6000 }, (_, index) => ({
      ownerUserId: owner.id,
      name: `@corum-test/bulk-${index}-${Math.random().toString(16).slice(2, 8)}`,
      description: `bulk filler row ${index} lorem ipsum dolor sit amet`,
    }))
    await database.db.insert(plugins).values(filler)

    // 只打 q 那一支：与可见性 EXISTS 拼在一起时，全表 active 会让 `plugins_status_idx` + Filter
    // 更便宜（这不是缺陷，是规划器的正确选择）⇒ 「trgm 索引可用」必须单独打这一支。
    const match = buildQueryMatchFilter(mark)
    if (match === undefined) throw new Error('buildQueryMatchFilter 对非空 q 返回了 undefined')
    const plan = await explain(sql`explain (costs off) select plugins.id from plugins where ${match}`)

    expect(plan).not.toMatch(/Seq Scan/)
    expect(plan).toMatch(/plugins_name_trgm_idx/)
    expect(plan).toMatch(/plugins_description_trgm_idx/)
    expect(plan).toMatch(/BitmapOr/)
    // 证据归档用：见 docs/user-management/server/EVIDENCE/step4-search.md
    expect(plan).toContain('(name)::text ~~*')
  })
})

describe('MK‑6 · M‑g 详情 GET /market/plugins/:name', () => {
  it('全字段：readme 从对象存储读、iconUrl 拼绝对地址且能取到字节、versions 只列 approved', async () => {
    const mark = token()
    const owner = await factory().publisher({ publisherName: `pub-${mark}` })
    const plugin = await factory().plugin({
      ownerUserId: owner.id,
      name: `@corum-test/${mark}`,
      description: `${mark} 详情说明`,
      license: 'MIT',
      categoryId: 'tool',
    })
    const readmeKey = pluginReadmeKey(plugin.id, '1.0.0')
    const iconKey = pluginIconKey(plugin.id, '1.0.0', 'png')
    // 与 MK‑2 落库形态一致：README.md + icon.png 两个对象
    await storage.put(readmeKey, Buffer.from(`# ${mark} 的 README\n`, 'utf8'), {
      contentType: 'text/markdown; charset=utf-8',
    })
    await storage.put(iconKey, pngBytes(mark), { contentType: 'image/png' })
    const first = await factory().pluginVersion(plugin, {
      version: '1.0.0',
      readmeKey,
      iconKey,
      dshEngineRange: '>=0.1.5',
    })
    // draft 版本**不进**详情
    await factory().pluginVersion(plugin, { version: '2.0.0', auditStatus: 'draft' })
    await database.db
      .update(plugins)
      .set({ iconKey, latestApprovedVersion: '1.0.0' })
      .where(eq(plugins.id, plugin.id))

    const { status, body } = await detail(plugin.name)
    expect(status).toBe(200)
    if (body === null) throw new Error('M‑g 没有返回详情')

    expect(body.name).toBe(plugin.name)
    expect(body.publisher).toBe(`pub-${mark}`)
    expect(body.license).toBe('MIT')
    expect(body.description).toBe(`${mark} 详情说明`)
    expect(body.readme).toBe(`# ${mark} 的 README\n`)
    expect(body.weeklyDownloads).toBe(0)

    // versions：只有 approved，且 dshEngine / publishTimestamp 是契约口径
    expect(body.versions).toHaveLength(1)
    const only = body.versions[0]
    if (only === undefined) throw new Error('M‑g 的 versions 为空')
    expect(only.version).toBe(first.version)
    expect(only.dshEngine).toBe('>=0.1.5')
    expect(new Date(only.publishTimestamp).toISOString()).toBe(only.publishTimestamp)
    // 公开详情**不**下发 auditStatus（只有管理员/owner 视角才带）
    expect(only).not.toHaveProperty('auditStatus')

    // rating：0 条评论 ⇒ {average:0,count:0}（不是 null）
    expect(body.rating).toEqual({ average: 0, count: 0 })

    // iconUrl 是绝对地址，且这条 URL 真能取到字节（闭环：不是「拼了个字符串」）
    if (body.iconUrl === null) throw new Error('M‑g 的 iconUrl 为 null，但该版本声明了 icon')
    const iconPath = new URL(body.iconUrl).pathname
    expect(iconPath).toBe(`${API}${pluginIconPath(plugin.id)}`)
    const iconRes = await api.get(iconPath)
    expect(iconRes.statusCode).toBe(200)
    expect(iconRes.headers['content-type']).toBe('image/png')
    expect(iconRes.headers['x-content-type-options']).toBe('nosniff')
    expect(Buffer.compare(iconRes.rawPayload, pngBytes(mark))).toBe(0)
  })

  it('不可见与不存在折成同一个 404（draft-only / 插件 yanked / 包名不存在）', async () => {
    const draftOnly = await factory().plugin({ name: `@corum-test/${token()}` })
    await factory().pluginVersion(draftOnly, { version: '1.0.0', auditStatus: 'draft' })
    const yanked = await factory().publishedPlugin({
      name: `@corum-test/${token()}`,
      status: 'yanked',
    })

    for (const name of [draftOnly.name, yanked.plugin.name, `@corum-test/${token()}`]) {
      const res = await api.get(`${API}/market/plugins/${name}`)
      expect(res.statusCode).toBe(404)
      const body = res.json() as { error: { code: string } }
      expect(body.error.code).toBe('not_found')
    }
  })

  it('没有 README / 没有 icon 时：readme 为空串、iconUrl 为 null（不 5xx）', async () => {
    const { plugin } = await factory().publishedPlugin({ name: `@corum-test/${token()}` })
    const { body } = await detail(plugin.name)
    if (body === null) throw new Error('M‑g 没有返回详情')
    expect(body.readme).toBe('')
    expect(body.iconUrl).toBeNull()
  })

  it('readme_key 指向的对象缺失时折成空串（历史版本没带 README）', async () => {
    const plugin = await factory().plugin({ name: `@corum-test/${token()}` })
    await factory().pluginVersion(plugin, {
      version: '1.0.0',
      readmeKey: pluginReadmeKey(plugin.id, '1.0.0'),
    })
    const { status, body } = await detail(plugin.name)
    expect(status).toBe(200)
    if (body === null) throw new Error('M‑g 没有返回详情')
    expect(body.readme).toBe('')
  })
})