import { describe, expect, it } from 'vitest'

import { expectDbError, useTestDatabase } from '../helpers/db.js'
import { createFactory } from '../helpers/factory.js'

/**
 * **stats 域骨架用例**（Step 4/5 的 S-a / S-b + BE-7 的 `stats/purge-events`）。
 *
 * 断言的是统计域**已在 DB 层生效**的不变量：
 *  · `download_events.kind` 只有 `tarball | install`（写错值直接炸）；
 *  · `id` 是 `bigserial`（单调递增，删除/重建不影响后续值）；
 *  · `ip_hash` 是 32 字节 `bytea`（F-12c：HMAC 摘要，不存明文 IP）；
 *  · 事件随插件 cascade，`version_id` 在版本被删时置 NULL（保留历史事件）；
 *  · 读路径 `(plugin_id, kind, created_at)` 能查到刚写入的行（下载计数的基础查询）。
 *
 * 定时聚合（`stats/refresh-weekly`）与保留期清理（`DOWNLOAD_EVENTS_RETENTION_DAYS`）
 * 属 BE-7 的 job 骨架，其行为用例随 Step 5 追加。
 */

describe('stats 域 · DB 契约（S-a/S-b、F-12c、BE-7 清理对象的形状）', () => {
  const database = useTestDatabase()
  const factory = () => createFactory(database.db)

  /** 直接插事件（download_events 没有 factory 实体：它是遥测行，不是业务实体）。 */
  async function insertEvent(options: {
    pluginId: string
    versionId?: string | null
    kind?: string
    ipHash?: Buffer | null
    installId?: string | null
  }): Promise<{ id: number }> {
    const [row] = await database.sql.unsafe<Array<{ id: number }>>(
      `insert into public.download_events (plugin_id, version_id, kind, install_id, ip_hash)
       values ($1, $2, $3, $4, $5) returning id::int as id`,
      [
        options.pluginId,
        options.versionId ?? null,
        options.kind ?? 'tarball',
        options.installId ?? null,
        options.ipHash ?? null,
      ],
    )
    if (row === undefined) throw new Error('download_events 未返回行')
    return row
  }

  it('kind 只有 tarball | install（写别的值 22P02）；缺省时插入被拒（无默认）', async () => {
    const { plugin, version } = await factory().publishedPlugin()
    const tarball = await insertEvent({ pluginId: plugin.id, versionId: version.id, kind: 'tarball' })
    const install = await insertEvent({ pluginId: plugin.id, kind: 'install' })
    expect(install.id).toBeGreaterThan(tarball.id)

    await expectDbError(
      insertEvent({ pluginId: plugin.id, kind: 'download' }),
      '22P02',
    )
    await expectDbError(
      database.sql.unsafe('insert into public.download_events (plugin_id) values ($1)', [plugin.id]),
      '23502',
    )
  })

  it('id 是 bigserial：单调递增，不受删除影响', async () => {
    const { plugin } = await factory().publishedPlugin()
    const first = await insertEvent({ pluginId: plugin.id })
    const second = await insertEvent({ pluginId: plugin.id })
    expect(second.id).toBeGreaterThan(first.id)

    await database.sql.unsafe('delete from public.download_events where id = $1', [second.id])
    const third = await insertEvent({ pluginId: plugin.id })
    expect(third.id).toBeGreaterThan(second.id)
  })

  it('ip_hash 存 32 字节摘要（bytea 往返），不是明文 IP', async () => {
    const { plugin } = await factory().publishedPlugin()
    const digest = Buffer.alloc(32, 7)
    const event = await insertEvent({ pluginId: plugin.id, ipHash: digest })

    const [row] = await database.sql.unsafe<Array<{ bytes: number; hex: string }>>(
      'select octet_length(ip_hash) as bytes, encode(ip_hash, $1) as hex from public.download_events where id = $2',
      ['hex', event.id],
    )
    expect(row?.bytes).toBe(32)
    expect(row?.hex).toBe(digest.toString('hex'))
  })

  it('读路径：按 (plugin_id, kind, created_at) 计数刚写入的事件', async () => {
    const { plugin } = await factory().publishedPlugin()
    for (let i = 0; i < 3; i += 1) await insertEvent({ pluginId: plugin.id, kind: 'tarball' })
    await insertEvent({ pluginId: plugin.id, kind: 'install' })
    // 另一个插件的噪声行不参与本插件计数
    const other = await factory().publishedPlugin()
    await insertEvent({ pluginId: other.plugin.id, kind: 'tarball' })

    const [counted] = await database.sql.unsafe<Array<{ n: number }>>(
      `select count(*)::int as n from public.download_events
        where plugin_id = $1 and kind = 'tarball' and created_at > now() - interval '1 hour'`,
      [plugin.id],
    )
    expect(counted?.n).toBe(3)
  })

  it('删插件 cascade 掉事件；删版本只把 version_id 置 NULL（历史事件保留）', async () => {
    const { plugin, version } = await factory().publishedPlugin()
    const byVersion = await insertEvent({ pluginId: plugin.id, versionId: version.id })

    await database.sql.unsafe('delete from public.plugin_versions where id = $1', [version.id])
    const [kept] = await database.sql.unsafe<Array<{ version_id: string | null }>>(
      'select version_id from public.download_events where id = $1',
      [byVersion.id],
    )
    expect(kept?.version_id).toBeNull()

    await database.sql.unsafe('delete from public.plugins where id = $1', [plugin.id])
    const [left] = await database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.download_events where plugin_id = $1',
      [plugin.id],
    )
    expect(left?.n).toBe(0)
  })

  it('保留期清理的候选集形状：老行可被 `created_at < cutoff` 选中并删除', async () => {
    const { plugin } = await factory().publishedPlugin()
    const fresh = await insertEvent({ pluginId: plugin.id })
    const [stale] = await database.sql.unsafe<Array<{ id: number }>>(
      `insert into public.download_events (plugin_id, kind, created_at)
       values ($1, 'tarball', now() - interval '200 days') returning id::int as id`,
      [plugin.id],
    )

    const [candidates] = await database.sql.unsafe<Array<{ n: number }>>(
      `select count(*)::int as n from public.download_events
        where created_at < now() - interval '90 days' and plugin_id = $1`,
      [plugin.id],
    )
    expect(candidates?.n).toBe(1)

    const removed = await database.sql.unsafe(
      `delete from public.download_events
        where created_at < now() - interval '90 days' and plugin_id = $1`,
      [plugin.id],
    )
    expect(removed.count).toBe(1)

    const [remaining] = await database.sql.unsafe<Array<{ id: number }>>(
      'select id::int as id from public.download_events where plugin_id = $1',
      [plugin.id],
    )
    expect(remaining?.id).toBe(fresh.id)
    expect(stale?.id).not.toBe(fresh.id)
  })

  it('`(plugin_id, kind, created_at)` 与 `created_at` 两条读路径的索引存在（§6.6）', async () => {
    const rows = await database.sql.unsafe<Array<{ indexname: string }>>(
      `select indexname from pg_indexes
        where schemaname = 'public' and tablename = 'download_events'
          and indexname = any($1::text[]) order by indexname`,
      [['download_events_plugin_id_kind_created_at_idx', 'download_events_created_at_idx']],
    )
    expect(rows.map((row) => row.indexname)).toEqual([
      'download_events_created_at_idx',
      'download_events_plugin_id_kind_created_at_idx',
    ])
  })
})