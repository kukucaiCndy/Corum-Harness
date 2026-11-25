import { describe, expect, it } from 'vitest'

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
})