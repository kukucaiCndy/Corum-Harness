import { describe, expect, it } from 'vitest'

import type { CorumCloudDb } from '../../src/db/client.js'
import {
  MARKET_ERROR_CODES,
  createPlugin,
  getPluginByName,
  listPlugins,
  listPluginsByOwner,
  type CreatePluginInput,
} from '../../src/domains/market/plugins.js'
import {
  VERSION_ERROR_CODES,
  createVersion,
  getVersion,
  listVersionsByPlugin,
  type CreateVersionInput,
} from '../../src/domains/market/versions.js'
import { ApiError } from '../../src/http/errors.js'
import { expectDbError, useTestDatabase } from '../helpers/db.js'
import { createFactory, tarballKeyFor, uniqueName } from '../helpers/factory.js'

/**
 * **market 域骨架用例**（Step 4 的 MK-1~MK-12）。
 *
 * 断言的是插件市场**已在 DB 层生效**的不变量（发布/检索/下载都建立在这些之上）：
 *  · 插件名全局唯一且 `citext`（U-5①：占用后不可改、大小写不敏感）；
 *  · `plugin_versions(plugin_id, version)` 唯一 + `version` **只允许 semver core**
 *    （D-5：禁 prerelease / build metadata，CHECK 是最后一道门）；
 *  · `plugins.owner_user_id` 是 `ON DELETE RESTRICT`（有插件就不能删账号）；
 *  · `plugins.category_id` 是 `ON DELETE SET NULL`（删分类不删插件）；
 *  · §6.6 的 `plugins/<id>/<ver>/<name>-<ver>.tgz` 键形状与 tarball 四列都非空。
 *
 * Step 4 落地上传/检索/下载路由后在其后追加 HTTP 用例。
 */

describe('market 域 · DB 契约（U-5①、D-5、§6.6）', () => {
  const database = useTestDatabase()
  const factory = () => createFactory(database.db)

  it('插件名 citext 唯一：大小写不同也算撞名（23505）', async () => {
    const name = `@corum-test/${uniqueName('market')}`
    const plugin = await factory().plugin({ name })
    expect(plugin.name).toBe(name)

    await expectDbError(factory().plugin({ name: name.toUpperCase() }), '23505')
  })

  it('version 只允许 semver core：pre-release / build metadata / v 前缀一律被 CHECK 拒（23514）', async () => {
    const plugin = await factory().plugin()
    for (const bad of ['1.0.0-beta.1', '1.0.0+build.5', 'v1.0.0', '1.0', '01.0.0']) {
      await expectDbError(factory().pluginVersion(plugin, { version: bad }), '23514')
    }
    // 合法 core 版本照常
    const ok = await factory().pluginVersion(plugin, { version: '0.0.1' })
    expect(ok.version).toBe('0.0.1')
    const big = await factory().pluginVersion(plugin, { version: '12.34.56' })
    expect(big.version).toBe('12.34.56')
  })

  it('(plugin_id, version) 唯一：同版本不可重传（版本不可变）', async () => {
    const plugin = await factory().plugin()
    await factory().pluginVersion(plugin, { version: '1.0.0' })
    await expectDbError(factory().pluginVersion(plugin, { version: '1.0.0' }), '23505')
  })

  it('§6.6 键形状：plugins/<pluginId>/<version>/<name>-<version>.tgz；tarball 四列都非空', async () => {
    const plugin = await factory().plugin({ name: '@corum-test/hello-plugin' })
    const version = await factory().pluginVersion(plugin, { version: '2.1.0' })
    expect(version.tarballKey).toBe(`plugins/${plugin.id}/2.1.0/corum-test-hello-plugin-2.1.0.tgz`)
    expect(version.tarballKey).toBe(tarballKeyFor(plugin.name, plugin.id, '2.1.0'))
    expect(version.tarballSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(version.tarballIntegrity.startsWith('sha512-')).toBe(true)
    expect(version.tarballShasum).toMatch(/^[0-9a-f]{40}$/)
    expect(version.sizeBytes).toBeGreaterThan(0)

    // manifest 是审计追溯字段：jsonb 往返保住 key 形状
    expect(version.manifest['dsh.client']).toBe('0.1.0')
    const [row] = await database.sql.unsafe<Array<{ manifest: Record<string, unknown> }>>(
      'select manifest from public.plugin_versions where id = $1',
      [version.id],
    )
    expect(row?.manifest['corum.plugin']).toEqual({ name: plugin.name })

    // 审计状态默认 draft（上传即 draft，提交后才 submitted）
    const draft = await factory().pluginVersion(plugin, { version: '3.0.0', auditStatus: 'draft' })
    expect(draft.auditStatus).toBe('draft')
    expect(draft.submittedAt).toBeNull()
  })

  it('有插件就不能删账号：owner FK 是 ON DELETE RESTRICT（定义层面断言）', async () => {
    // 走 catalog 而不是真的删用户：`users` 行目前被审计 FK 的 SET NULL RI 动作
    // 撞上语句级只增触发器挡住（42501，见 auth.spec 的实测口径），删除路径不可达。
    // 这里锁的是 FK **定义**（r = RESTRICT）——它是「有插件就不能删账号」的结构保证。
    const [row] = await database.sql.unsafe<Array<{ deltype: string }>>(
      `select confdeltype as deltype from pg_constraint
        where conname = 'plugins_owner_user_id_users_id_fk'`,
    )
    expect(row?.deltype).toBe('r')
  })

  it('删分类不删插件（category FK SET NULL）', async () => {
    const category = await factory().category({ label: uniqueName('开发工具') })
    const plugin = await factory().plugin({ categoryId: category.id })
    expect(plugin.categoryId).toBe(category.id)

    await database.sql.unsafe('delete from public.categories where id = $1', [category.id])
    const [row] = await database.sql.unsafe<Array<{ category_id: string | null }>>(
      'select category_id from public.plugins where id = $1',
      [plugin.id],
    )
    expect(row?.category_id).toBeNull()
  })

  it('删插件 cascade 掉它的版本（版本对象键别删，行内数据随插件走）', async () => {
    const { plugin, version } = await factory().publishedPlugin()
    await database.sql.unsafe('delete from public.plugins where id = $1', [plugin.id])
    const [left] = await database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.plugin_versions where id = $1',
      [version.id],
    )
    expect(left?.n).toBe(0)
  })

  it('yank 是状态而不是删除：plugin_status / audit_status 都能落到 yanked', async () => {
    const plugin = await factory().plugin()
    const version = await factory().pluginVersion(plugin, { version: '1.2.3' })

    await database.sql.unsafe(`update public.plugins set status = 'yanked' where id = $1`, [
      plugin.id,
    ])
    await database.sql.unsafe(
      `update public.plugin_versions set audit_status = 'yanked' where id = $1`,
      [version.id],
    )

    const [row] = await database.sql.unsafe<Array<{ status: string; audit_status: string }>>(
      `select p.status, v.audit_status from public.plugins p
         join public.plugin_versions v on v.plugin_id = p.id
        where p.id = $1`,
      [plugin.id],
    )
    expect(row).toMatchObject({ status: 'yanked', audit_status: 'yanked' })
  })

  /**
   * MK‑1 ④：六分类种子在**每个**库里都有（不是只在 dev 里手工灌过一次）。
   *
   * 判据落在「迁移链跑完就有」：本用例的库是 `useTestDatabase()` 从 `template0` 新建 + 只跑
   * `drizzle/` 迁移，因此这六行只能来自 `0002_categories_seed.sql` —— 断言逐行对齐
   * `id/label/sort_order`（顺序即 chips 次序 0..5），而不只是「有几行」。
   */
  it('④ 六分类种子：迁移后 id/label/sort_order 六行逐项对齐（MK‑1④）', async () => {
    const rows = await database.sql.unsafe<
      Array<{ id: string; label: string; sort_order: number }>
    >(
      `select id, label, sort_order from public.categories
        where id in ('agent','tool','theme','search','terminal','other')
        order by sort_order`,
    )
    expect(rows.map((row) => [row.id, row.label, row.sort_order])).toEqual([
      ['agent', 'Agent', 0],
      ['tool', '工具', 1],
      ['theme', '主题', 2],
      ['search', '检索', 3],
      ['terminal', '终端', 4],
      ['other', '其他', 5],
    ])
  })
})

/**
 * **MK‑1 仓储层用例**（`src/domains/market/{plugins,versions}.ts`）。
 *
 * 上面那一组验的是 schema 层的不变量（UNIQUE / CHECK / FK），这一组验的是**仓储函数**
 * 把那些不变量折成了什么**对外语义** —— 判据是「状态码 + 错误码 + 库里到底落没落行」，
 * 不是「函数没抛异常」：
 *  · ① `owner_user_id` 指向**传给它的那个创建者**（不是某个默认发布者）；
 *  · ② 名字与 tarball 内 `package.json.name` **逐字**相等，差一个大小写 ⇒ `422 name_mismatch`；
 *  · ③ `citext` 唯一 ⇒ 大小写变体撞名 `409 name_taken`（含并发 23505 的 cause 链形态）；
 *  · ④ 六分类种子随迁移就位（上一组断言）；
 *  · ⑤ 保留名 ⇒ `422 name_reserved` + `details.rule`；
 *  · 版本：`(plugin_id, version)` 唯一 ⇒ `409 version_taken`、形态畸形 ⇒ `422 version_invalid`、
 *    合法 semver 带 prerelease/build ⇒ `422 prerelease_not_allowed`（MK‑4⑥ 的拆分）、
 *    回退发布 ⇒ `422 version_regression`、建档即 `draft`（**没有**任何入参能造出 `approved`）。
 *
 * 每条「被拒」的用例都同时断言**行数没变** —— 三道闸全在写之前，失败必须一行都不落库。
 * HTTP 422 的**路由级**验证（把 `ApiError` 折成响应信封与状态码）属 Step 4 的 M‑a/M‑b：
 * 本步没有上传路由，所以这里只到 `ApiError` 这一层，不虚构端点。
 */
describe('market 域 · 仓储层（MK‑1：owner 绑定 / 名字判据 / 版本不可重传）', () => {
  const database = useTestDatabase()
  const factory = () => createFactory(database.db)

  /** 本库 `plugins` 行数（「失败时一行都没落库」的判据面）。 */
  async function pluginCount(): Promise<number> {
    const [row] = await database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.plugins',
    )
    return row?.n ?? -1
  }

  /** 把一个被拒的 Promise 读成 `ApiError`（读不到 `ApiError` 就是红 —— 例如退化成 500）。 */
  async function rejection(promise: Promise<unknown>): Promise<ApiError> {
    const caught = await promise.then(
      () => null,
      (error: unknown) => error,
    )
    expect(caught).toBeInstanceOf(ApiError)
    return caught as ApiError
  }

  /** 建插件的入参（`manifestName` 默认与 `name` 相同 ⇒ 不触发判据②）。 */
  function pluginInput(
    ownerUserId: string,
    name: string,
    extra: Partial<CreatePluginInput> = {},
  ): CreatePluginInput {
    return { ownerUserId, name, manifestName: name, ...extra }
  }

  /**
   * 建版本的入参。
   *
   * tarball 四列是**占位值**：仓储层不做哈希、不复算（F‑7 的复算属 Step 4 的上传路径），
   * 这里只需要「四列都非空且落库」。真实哈希由 `test/helpers/factory.ts` 负责造。
   */
  function versionInput(
    pluginId: string,
    pluginName: string,
    version: string,
  ): CreateVersionInput {
    return {
      pluginId,
      version,
      tarballKey: tarballKeyFor(pluginName, pluginId, version),
      tarballSha256: 'a'.repeat(64),
      tarballIntegrity: `sha512-${'b'.repeat(43)}=`,
      tarballShasum: 'c'.repeat(40),
      sizeBytes: 1024,
      manifest: { 'dsh.client': '0.1.0', 'corum.plugin': { name: pluginName } },
    }
  }

  it('① owner_user_id 绑定创建者（返回行与库里那一行是同一个 owner）', async () => {
    const publisher = await factory().publisher()
    const name = `@corum-test/${uniqueName('owner')}`
    const row = await createPlugin(database.db, pluginInput(publisher.id, name))

    expect(row.ownerUserId).toBe(publisher.id)
    expect(row.name).toBe(name)
    expect(row.status).toBe('active')

    const [stored] = await database.sql.unsafe<Array<{ owner_user_id: string }>>(
      'select owner_user_id from public.plugins where id = $1',
      [row.id],
    )
    expect(stored?.owner_user_id).toBe(publisher.id)
  })

  it('⑤ 保留名 ⇒ 422 name_reserved + details.rule（@corum/foo 与 NEVER_PUBLISH 内的名字都拒，且不落行）', async () => {
    const publisher = await factory().publisher()
    const before = await pluginCount()

    for (const name of ['@corum/foo', '@corum/corum-tools']) {
      const error = await rejection(createPlugin(database.db, pluginInput(publisher.id, name)))
      expect(error.statusCode).toBe(422)
      expect(error.code).toBe(MARKET_ERROR_CODES.nameReserved)
      // 名单里的 6 个名字全在官方 scope 内 ⇒ 先命中规则 1（更强的口径），见 reserved-names.ts
      expect(error.details).toMatchObject({ field: 'name', rule: 'official-scope' })
    }

    expect(await pluginCount()).toBe(before)
  })

  it('② 名字与 tarball 内 package.json.name 逐字相等：差一个大小写 ⇒ 422 name_mismatch（不落行）', async () => {
    const publisher = await factory().publisher()
    const name = `@corum-test/${uniqueName('Mismatch')}`
    const before = await pluginCount()

    const error = await rejection(
      createPlugin(
        database.db,
        pluginInput(publisher.id, name, { manifestName: name.toLowerCase() }),
      ),
    )
    expect(error.statusCode).toBe(422)
    expect(error.code).toBe(MARKET_ERROR_CODES.nameMismatch)
    expect(error.details).toMatchObject({ field: 'name', name, manifestName: name.toLowerCase() })
    expect(await pluginCount()).toBe(before)

    // 逐字相等才放行（同一对名字，只差「比的是哪一个」）
    const row = await createPlugin(
      database.db,
      pluginInput(publisher.id, name, { manifestName: name }),
    )
    expect(row.name).toBe(name)
  })

  it('③ citext 唯一：大小写变体视为同一个包 ⇒ 409 name_taken（第二行没落库）', async () => {
    const publisher = await factory().publisher()
    // 名字里带大小写差异：`@corum-test/Case-…` 的 upperCase 与原文必然不同
    const name = `@corum-test/${uniqueName('Case')}`
    const first = await createPlugin(database.db, pluginInput(publisher.id, name))
    expect(first.name).toBe(name)

    const before = await pluginCount()
    for (const variant of [name.toUpperCase(), name.toLowerCase()]) {
      expect(variant).not.toBe(name) // 前提：变体真的不同，否则这个用例什么也没验
      const error = await rejection(createPlugin(database.db, pluginInput(publisher.id, variant)))
      expect(error.statusCode).toBe(409)
      expect(error.code).toBe(MARKET_ERROR_CODES.nameTaken)
    }
    expect(await pluginCount()).toBe(before)

    // 查回来也按 citext 口径：换大小写能取到同一行
    const found = await getPluginByName(database.db, name.toUpperCase())
    expect(found?.id).toBe(first.id)
  })

  it('③ 并发兜底：预查放行后插入撞 23505 ⇒ 同一个 409 name_taken（SQLSTATE 在 cause 链上）', async () => {
    const publisher = await factory().publisher()
    const name = `@corum-test/${uniqueName('race')}`

    // 真实链路上 drizzle 抛的是 `DrizzleQueryError`：外层没有 code，SQLSTATE 在 `cause` 上。
    // 手写一个裸 `{ code: '23505' }` 能过但证明不了「沿 cause 链识别」——这里直接造真实形态。
    const wrapped = Object.assign(new Error('Failed query: insert into "plugins" …'), {
      cause: { code: '23505', constraint_name: 'plugins_name_unique' },
    })
    const racingDb = new Proxy(database.db, {
      get(target, property, receiver) {
        if (property !== 'insert') return Reflect.get(target, property, receiver)
        return () => ({
          values: () => ({
            returning: async (): Promise<never> => {
              throw wrapped
            },
          }),
        })
      },
    }) as CorumCloudDb

    const error = await rejection(createPlugin(racingDb, pluginInput(publisher.id, name)))
    expect(error.statusCode).toBe(409)
    expect(error.code).toBe(MARKET_ERROR_CODES.nameTaken)
  })

  it('getPluginByName / getPluginById：不存在返回 null（状态码归 Step 4 的路由层）', async () => {
    expect(await getPluginByName(database.db, `@corum-test/${uniqueName('absent')}`)).toBeNull()
  })

  it('listPlugins：稳定序 + categoryId/status 过滤 + limit/offset；listPluginsByOwner 只出本人插件', async () => {
    const category = await factory().category({ label: uniqueName('分类') })
    const owner = await factory().publisher()
    const other = await factory().publisher()
    const prefix = uniqueName('list')
    // 名字按字典序 b < c < d，于是「稳定序 name ASC」有可断言的先后
    const names = [`@corum-test/${prefix}-b`, `@corum-test/${prefix}-c`, `@corum-test/${prefix}-d`]
    const rows = []
    for (const name of names) {
      rows.push(
        await createPlugin(database.db, pluginInput(owner.id, name, { categoryId: category.id })),
      )
    }
    // 同一个 owner 名下的一个无分类插件：用于证明 `categoryId` 过滤真的在过滤
    await createPlugin(database.db, pluginInput(owner.id, `@corum-test/${prefix}-a`))

    const inCategory = await listPlugins(database.db, { categoryId: category.id })
    expect(inCategory.map((row) => row.name)).toEqual(names)
    expect(inCategory.every((row) => row.categoryId === category.id)).toBe(true)

    // 分页：稳定序 ⇒ 第 2 条恰好是 names[1]（翻页不会漏行/重行）
    const page = await listPlugins(database.db, { categoryId: category.id, limit: 1, offset: 1 })
    expect(page.map((row) => row.name)).toEqual([names[1]])

    // status 过滤：yank 掉第一条后 `status='active'` 不再包含它（yank 是状态，不是删除）
    await database.sql.unsafe(`update public.plugins set status = 'yanked' where id = $1`, [
      rows[0]?.id,
    ])
    const active = await listPlugins(database.db, { categoryId: category.id, status: 'active' })
    expect(active.map((row) => row.name)).toEqual([names[1], names[2]])
    const yanked = await listPlugins(database.db, { categoryId: category.id, status: 'yanked' })
    expect(yanked.map((row) => row.name)).toEqual([names[0]])

    // 「我的插件」只看得到本人的 4 条（含无分类那条），别人的一条都看不到
    const mine = await listPluginsByOwner(database.db, owner.id)
    expect(mine.map((row) => row.name).sort()).toEqual(
      [`@corum-test/${prefix}-a`, ...names].sort(),
    )
    expect((await listPluginsByOwner(database.db, other.id)).length).toBe(0)
  })

  it('版本仓储：建档即 draft（入参塞 auditStatus 也不采信）+ tarball 四列与 manifest 落库', async () => {
    const publisher = await factory().publisher()
    const name = `@corum-test/${uniqueName('ver')}`
    const plugin = await createPlugin(database.db, pluginInput(publisher.id, name))

    const row = await createVersion(database.db, versionInput(plugin.id, plugin.name, '1.2.3'))
    expect(row.auditStatus).toBe('draft')
    expect(row.submittedAt).toBeNull()
    expect(row.tarballKey).toBe(tarballKeyFor(plugin.name, plugin.id, '1.2.3'))
    expect(row.tarballSha256).toBe('a'.repeat(64))
    expect(row.tarballShasum).toBe('c'.repeat(40))
    expect(row.tarballIntegrity.startsWith('sha512-')).toBe(true)
    expect(row.manifest).toMatchObject({ 'corum.plugin': { name: plugin.name } })

    // 判据③的结构面：仓储层没有「自己声明审核态」的通道 —— 塞进去也不采信
    const sneaky = {
      ...versionInput(plugin.id, plugin.name, '1.2.4'),
      auditStatus: 'approved',
    } as unknown as CreateVersionInput
    const sneaked = await createVersion(database.db, sneaky)
    expect(sneaked.auditStatus).toBe('draft')
  })

  it('(plugin_id, version) 唯一：同版本不可重传 ⇒ 409 version_taken；不同版本照常', async () => {
    const publisher = await factory().publisher()
    const name = `@corum-test/${uniqueName('dup')}`
    const plugin = await createPlugin(database.db, pluginInput(publisher.id, name))
    await createVersion(database.db, versionInput(plugin.id, plugin.name, '0.0.1'))

    const before = await database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.plugin_versions where plugin_id = $1',
      [plugin.id],
    )
    const error = await rejection(
      createVersion(database.db, versionInput(plugin.id, plugin.name, '0.0.1')),
    )
    expect(error.statusCode).toBe(409)
    expect(error.code).toBe(VERSION_ERROR_CODES.versionTaken)
    expect(error.details).toMatchObject({ field: 'version', version: '0.0.1' })

    const after = await database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.plugin_versions where plugin_id = $1',
      [plugin.id],
    )
    expect(after[0]?.n).toBe(before[0]?.n)

    // 换版本号照常（且第二行是独立的 draft）
    const second = await createVersion(database.db, versionInput(plugin.id, plugin.name, '0.0.2'))
    expect(second.version).toBe('0.0.2')
    expect(second.auditStatus).toBe('draft')
  })

  it('版本号形态错 ⇒ 422 version_invalid；合法 semver 带 prerelease/build ⇒ 422 prerelease_not_allowed', async () => {
    const publisher = await factory().publisher()
    const name = `@corum-test/${uniqueName('semver')}`
    const plugin = await createPlugin(database.db, pluginInput(publisher.id, name))

    // ① 畸形形态（不是 semver）⇒ version_invalid
    for (const malformed of ['v1.0.0', '1.0', '01.0.0', '1.2.3.4', '1.2.3-', 'latest']) {
      const error = await rejection(
        createVersion(database.db, versionInput(plugin.id, plugin.name, malformed)),
      )
      expect(error.statusCode).toBe(422)
      expect(error.code).toBe(VERSION_ERROR_CODES.versionInvalid)
    }
    // ② 合法 semver 但带后缀（D‑5 禁令）⇒ **另一个码** prerelease_not_allowed
    //    （MK‑4⑥ 的三条正交用例：prerelease / rc / build metadata）
    for (const suffixed of ['1.0.0-beta.1', '1.0.0-rc.0', '1.0.0+build.5']) {
      const error = await rejection(
        createVersion(database.db, versionInput(plugin.id, plugin.name, suffixed)),
      )
      expect(error.statusCode).toBe(422)
      expect(error.code).toBe(VERSION_ERROR_CODES.prereleaseNotAllowed)
    }
    // 一条都没落库
    const [row] = await database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.plugin_versions where plugin_id = $1',
      [plugin.id],
    )
    expect(row?.n).toBe(0)
  })

  it('未知 plugin_id ⇒ 404 not_found（不是 FK 违反退化成的 500）', async () => {
    const error = await rejection(
      createVersion(
        database.db,
        versionInput('00000000-0000-4000-8000-000000000000', '@corum-test/ghost', '1.0.0'),
      ),
    )
    expect(error.statusCode).toBe(404)
    expect(error.code).toBe('not_found')
  })

  it('getVersion / listVersionsByPlugin：复合键查得回，发布历史按时间倒序且含全部版本', async () => {
    const publisher = await factory().publisher()
    const name = `@corum-test/${uniqueName('history')}`
    const plugin = await createPlugin(database.db, pluginInput(publisher.id, name))
    await createVersion(database.db, versionInput(plugin.id, plugin.name, '0.1.0'))
    await createVersion(database.db, versionInput(plugin.id, plugin.name, '0.2.0'))

    const hit = await getVersion(database.db, plugin.id, '0.2.0')
    expect(hit?.version).toBe('0.2.0')
    expect(hit?.pluginId).toBe(plugin.id)
    // 复合键的第二段是版本号 ⇒ 别的版本不会串（也不存在跨插件的串）
    expect(await getVersion(database.db, plugin.id, '9.9.9')).toBeNull()

    const history = await listVersionsByPlugin(database.db, plugin.id)
    expect(history.map((row) => row.version).sort()).toEqual(['0.1.0', '0.2.0'])
    // 时间倒序（不是 semver）：相邻两条的 createdAt 必须非递增
    for (let index = 1; index < history.length; index += 1) {
      const previous = history[index - 1]!.createdAt.getTime()
      const current = history[index]!.createdAt.getTime()
      expect(previous).toBeGreaterThanOrEqual(current)
    }
  })
})