import { randomUUID } from 'node:crypto'

import { beforeEach, describe, expect, it } from 'vitest'

import { myPluginsResponseSchema, type MyPluginsResponse } from '@corum/corum-cloud-contract'

import { API, bearer } from '../auth/support.js'
import { useTestApp } from '../helpers/app.js'
import { useTestDatabase } from '../helpers/db.js'
import {
  createFactory,
  uniqueName,
  type TestFactory,
  type TestPlugin,
  type TestUser,
} from '../helpers/factory.js'

/**
 * **D‑2 · M‑d `GET /plugins/mine`（我的发布）** —— `reference/api.md` §5.4 M‑d。
 *
 * 这个端点是桌面 **DT‑10**（「我的发布」页）与 **MK‑14⑤**（驳回理由必须**原文**可见）的
 * 唯一 P0 数据源：Step 5 终验时它在 api.md 里有、在本仓**不存在**（`GET /plugins/mine`
 * 一路 404），于是「我提交的版本现在到哪一步了」「为什么被驳回」在客户端无从读取。
 *
 * 判据分四组，全部实跑（真 PostgreSQL 隔离库 + 真 Bearer 签名 + `buildApp()` 的**生产接线**
 * —— 用例不自己注册路由，所以「路由没挂」会直接表现成 404 而不是被夹具掩盖）：
 *
 * | 判据 | 用例 |
 * |---|---|
 * | ① 三态（`draft` / `submitted` / `rejected`）与两级状态都在，`submittedAt` 是 ISO | 「① 三态」 |
 * | ② `rejected` 版本的 `rejectReason` 是**原文**（MK‑14⑤ 的 P0 判据） | 「② 拒因原文」 |
 * | ③ 只能看自己（owner 隔离），且**没有**「按别人 id 查」的入参 | 「③ owner」 |
 * | ④ `401`（无/坏 token）/ `400`（`?status=` 非枚举值） | 「④ 鉴权与入参」 |
 *
 * 另外两条容易做错的形态也钉住：**没有版本的插件仍要出现**（`versions: []`，`leftJoin`
 * 的判据）与 **`?status=` 过滤的是插件集合而不是 `versions[]`**（api.md M‑d 原文：
 * 「返回含该态版本的那些插件」）。
 */

describe('D‑2 · M‑d GET /plugins/mine（我的发布）', () => {
  const database = useTestDatabase()
  const api = useTestApp({ database })
  const factory = (): TestFactory => createFactory(database.db)

  // `auth` 桶按 (ip, account) 计（20/5min）：本文件的用例都远低于阈值，重置只为隔离
  beforeEach(() => {
    api.app.auth.rateLimiter.reset()
  })

  const MINE = `${API}/plugins/mine`

  interface Owner {
    readonly user: TestUser
    readonly headers: Record<string, string>
  }

  async function owner(): Promise<Owner> {
    const user = await factory().publisher({ displayName: uniqueName('作者') })
    const signed = await api.app.auth.tokens.sign({ userId: user.id, role: 'user', deviceId: randomUUID() })
    return { user, headers: bearer(signed.token) }
  }

  /** `owner` 名下的一个插件（名字随机，避免与同库其它用例撞 `plugins_name_unique`）。 */
  async function pluginOf(holder: Owner, label: string): Promise<TestPlugin> {
    return factory().plugin({ ownerUserId: holder.user.id, name: `@corum-test/${uniqueName(label)}` })
  }

  it('① 三态：draft / submitted / rejected 各一版都在，两级状态分明，submittedAt 是 ISO', async () => {
    const me = await owner()
    const plugin = await pluginOf(me, 'mine3')
    const submittedAt = new Date('2026-05-01T08:30:00.000Z')

    await factory().pluginVersion(plugin, { version: '1.0.0', auditStatus: 'draft' })
    await factory().pluginVersion(plugin, {
      version: '1.1.0',
      auditStatus: 'submitted',
      submittedAt,
    })
    await factory().pluginVersion(plugin, {
      version: '1.2.0',
      auditStatus: 'rejected',
      submittedAt,
      reviewedAt: new Date('2026-05-02T08:30:00.000Z'),
      rejectReason: 'README 缺少「用法」一节（驳回理由原文）',
    })

    const res = await api.get(MINE, { headers: me.headers })
    expect(res.statusCode, res.body.slice(0, 300)).toBe(200)
    const body = res.json<MyPluginsResponse>()

    // wire 形状与契约同源（出参已在域内 parse 过一次，这里再从测试侧独立 parse 一次）
    expect(myPluginsResponseSchema.safeParse(body).success).toBe(true)
    expect(Array.isArray(body), 'M‑d 是裸数组（与 A‑g / B‑d 同形态）').toBe(true)

    const mine = body.find((row) => row.pluginId === plugin.id)
    expect(mine, '刚建的那个插件必须出现在「我的发布」里').toBeDefined()
    if (mine === undefined) return

    // 插件级：`status` 是 active/yanked 那一轴，与版本审核态无关
    expect(mine.name).toBe(plugin.name)
    expect(mine.status).toBe('active')
    expect(mine.latestApprovedVersion).toBeNull()
    expect(mine.categoryId).toBeNull()
    expect(mine.displayName).toBe(plugin.displayName)

    // 版本级：三态齐全（**不锚定次序** —— 三次插入的 `created_at` 可能落在同一微秒，
    // 那时次序由 `version ASC` 兜底，与插入顺序相反；这里要验的是「三态都在」）
    const versions = [...mine.versions].sort((left, right) => left.version.localeCompare(right.version))
    expect(versions.map((row) => row.version)).toEqual(['1.0.0', '1.1.0', '1.2.0'])
    expect(versions.map((row) => row.auditStatus)).toEqual(['draft', 'submitted', 'rejected'])
    const submitted = mine.versions.find((row) => row.version === '1.1.0')
    expect(submitted?.submittedAt).toBe(submittedAt.toISOString())
    // 没提交过的版本没有提交时间（`null` 而不是缺键/空串）
    expect(mine.versions.find((row) => row.version === '1.0.0')?.submittedAt).toBeNull()
  })

  it('② 拒因原文：rejected 版本的 rejectReason 逐字透出，未被驳回的版本是 null', async () => {
    const me = await owner()
    const plugin = await pluginOf(me, 'minereject')
    const REASON = '门禁 2 条 error：plugin-spec/kind 与 plugin-spec/desc；另 README 需补用法（原文，含标点）'

    await factory().pluginVersion(plugin, {
      version: '2.0.0',
      auditStatus: 'rejected',
      rejectReason: REASON,
      submittedAt: new Date('2026-06-01T00:00:00.000Z'),
    })
    await factory().pluginVersion(plugin, { version: '2.1.0', auditStatus: 'draft' })

    const res = await api.get(MINE, { headers: me.headers })
    expect(res.statusCode).toBe(200)
    const row = res
      .json<MyPluginsResponse>()
      .find((item) => item.pluginId === plugin.id)
    expect(row).toBeDefined()

    const rejected = row?.versions.find((version) => version.version === '2.0.0')
    // **逐字相等**：剥了标点/截断了都算不合格 —— 作者要照原文改包
    expect(rejected?.auditStatus).toBe('rejected')
    expect(rejected?.rejectReason).toBe(REASON)
    // 没被驳回的版本不伪造拒因
    expect(row?.versions.find((version) => version.version === '2.1.0')?.rejectReason).toBeNull()
  })

  it('③ owner 隔离：自己的列表只含自己的插件，别人的插件一条都不出现', async () => {
    const alice = await owner()
    const bob = await owner()
    const whiteRabbit = await pluginOf(alice, 'alice')
    const blackRabbit = await pluginOf(bob, 'bob')
    await factory().pluginVersion(whiteRabbit, { version: '1.0.0', auditStatus: 'draft' })
    await factory().pluginVersion(blackRabbit, { version: '9.9.9', auditStatus: 'rejected', rejectReason: '别人的拒因' })

    const aliceRes = await api.get(MINE, { headers: alice.headers })
    expect(aliceRes.statusCode).toBe(200)
    const aliceBody = aliceRes.json<MyPluginsResponse>()
    expect(aliceBody.map((row) => row.pluginId)).toEqual([whiteRabbit.id])
    expect(aliceBody.some((row) => row.pluginId === blackRabbit.id)).toBe(false)
    // 别人的**拒因**也不能顺着这个端点漏出来
    expect(aliceRes.body).not.toContain('别人的拒因')

    const bobRes = await api.get(MINE, { headers: bob.headers })
    expect(bobRes.statusCode).toBe(200)
    expect(bobRes.json<MyPluginsResponse>().map((row) => row.pluginId)).toEqual([blackRabbit.id])

    // 隔离是**结构性**的：端点没有「按别人的 id 查」的入口，带上 `owner` 入参也只返回自己的
    const spoofed = await api.get(`${MINE}?owner=${bob.user.id}&ownerUserId=${bob.user.id}`, {
      headers: alice.headers,
    })
    expect(spoofed.statusCode).toBe(200)
    expect(spoofed.json<MyPluginsResponse>().map((row) => row.pluginId)).toEqual([whiteRabbit.id])
  })

  it('④ 鉴权：无 token / 坏 token ⇒ 401；`?status=` 非枚举值 ⇒ 400', async () => {
    const anonymous = await api.get(MINE)
    expect(anonymous.statusCode).toBe(401)

    const broken = await api.get(MINE, { headers: bearer('not-a-real-token') })
    expect(broken.statusCode).toBe(401)

    const me = await owner()
    const invalid = await api.get(`${MINE}?status=published`, { headers: me.headers })
    expect(invalid.statusCode).toBe(400)
    expect(invalid.json<{ error: { code: string } }>().error.code).toBe('validation_failed')
  })

  it('没有版本的插件仍要出现（versions: []）—— leftJoin 的判据', async () => {
    const me = await owner()
    const bare = await pluginOf(me, 'nover')

    const res = await api.get(MINE, { headers: me.headers })
    expect(res.statusCode).toBe(200)
    const row = res.json<MyPluginsResponse>().find((item) => item.pluginId === bare.id)
    expect(row, '还没传版本的插件也要能被作者看到（他要去上传）').toBeDefined()
    expect(row?.versions).toEqual([])
  })

  it('`?status=` 过滤**插件集合**：只留含该态版本的插件；versions[] 仍是全集', async () => {
    const me = await owner()
    const onlyDraft = await pluginOf(me, 'onlydraft')
    const mixed = await pluginOf(me, 'mixed')
    const onlyRejected = await pluginOf(me, 'onlyrejected')

    await factory().pluginVersion(onlyDraft, { version: '1.0.0', auditStatus: 'draft' })
    await factory().pluginVersion(mixed, { version: '1.0.0', auditStatus: 'draft' })
    await factory().pluginVersion(mixed, { version: '1.1.0', auditStatus: 'rejected', rejectReason: '混合插件的拒因' })
    await factory().pluginVersion(onlyRejected, {
      version: '3.0.0',
      auditStatus: 'rejected',
      rejectReason: '只有 rejected 的插件的拒因',
    })

    const rejectedOnly = await api.get(`${MINE}?status=rejected`, { headers: me.headers })
    expect(rejectedOnly.statusCode).toBe(200)
    const rejectedBody = rejectedOnly.json<MyPluginsResponse>()
    expect(rejectedBody.map((row) => row.pluginId).sort()).toEqual([onlyRejected.id, mixed.id].sort())

    // api.md 原文：「返回含该态版本的那些**插件**」⇒ 过滤只决定插件去留，
    // `versions[]` 仍是该插件的全部版本（`rejected` 的真值就在里面，消费方自己挑）
    const mixedRow = rejectedBody.find((row) => row.pluginId === mixed.id)
    expect(
      [...(mixedRow?.versions ?? [])]
        .sort((left, right) => left.version.localeCompare(right.version))
        .map((row) => row.auditStatus),
    ).toEqual(['draft', 'rejected'])

    const draftOnly = await api.get(`${MINE}?status=draft`, { headers: me.headers })
    expect(draftOnly.statusCode).toBe(200)
    expect(draftOnly.json<MyPluginsResponse>().map((row) => row.pluginId).sort()).toEqual(
      [onlyDraft.id, mixed.id].sort(),
    )
  })

  it('排序稳定：插件按 name ASC（翻页/多次请求的次序恒定）', async () => {
    const me = await owner()
    const first = await factory().plugin({ ownerUserId: me.user.id, name: '@corum-test/aaa-plain' })
    const second = await factory().plugin({ ownerUserId: me.user.id, name: '@corum-test/zzz-plain' })
    await factory().pluginVersion(first, { version: '1.0.0', auditStatus: 'draft' })
    await factory().pluginVersion(second, { version: '1.0.0', auditStatus: 'draft' })

    const res = await api.get(MINE, { headers: me.headers })
    expect(res.statusCode).toBe(200)
    const names = res.json<MyPluginsResponse>().map((row) => row.name)
    expect(names.indexOf(first.name)).toBeLessThan(names.indexOf(second.name))
    // 同一个请求重复两次结果一致（无随机序）
    const again = await api.get(MINE, { headers: me.headers })
    expect(again.json<MyPluginsResponse>().map((row) => row.name)).toEqual(names)
  })
})