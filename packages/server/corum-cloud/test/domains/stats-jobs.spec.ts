import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  WEEKLY_WINDOW_DAYS,
  summarizeRollup,
  weeklyWindow,
} from '../../src/domains/stats/aggregate.js'
import type { AppConfig } from '../../src/config.js'
import { findJob, runJobOnce, type JobLogger } from '../../src/jobs/index.js'
import { LocalStorage } from '../../src/storage/local.js'
import { useTestDatabase } from '../helpers/db.js'
import { createFactory } from '../helpers/factory.js'

/**
 * **MK‑8 ③⑤⑦ 的 job 用例**（真 PostgreSQL；job 走生产同一套 `runJobOnce()`）。
 *
 * 判据来源：`docs/user-management/steps/step-04-market-core.md` MK‑8 ③⑤⑦、
 * `reference/api.md` §5.6 S‑b、`reference/data-model.md` §6.1（90 天明细清理）。
 *
 * 三组判据各自的可证形态：
 *
 * ③ **回灌 `plugins.weekly_downloads`**：跑一次 `stats/refresh-weekly` 后，列值 = 7 日窗口内
 *    `kind='tarball'` 的事件数；`kind='install'` **不**计入；窗口内 0 次的插件被**置 0**
 *    （不是保持旧值）。
 * ⑤ **第 8 天滚出窗口**：造 8 天、每天一条 tarball（-8d … -1d）⇒ 在 `now` 跑 ⇒ 7；
 *    在 `now + 1d` 跑 ⇒ 6（-7d 那条滚出）。这是「滚动」二字的唯一可证形态。
 * ⑦ **90 天清理**：造 100/95/89/1 天前的四行 ⇒ `stats/purge-events` 只删 >90 天那两行；
 *    连跑第二次 `rows=0`；dry-run 一行都不删。
 *
 * 时间全部**注入**（`runJobOnce({ now })`）：判据不依赖墙钟，也不需要 `sleep`。
 */

const FIXED_NOW = new Date('2026-05-20T12:00:00.000Z')
const MS_PER_DAY = 24 * 60 * 60 * 1000
const silentLogger: JobLogger = { info: () => undefined, warn: () => undefined, error: () => undefined }

/**
 * 这两个 job 都**不碰对象存储**，但 `runJobOnce` 的 `storage` 是必填的
 * （`auth/purge-due` 匿名化要删头像对象，见 `JobContext.storage`）。给一个指向临时目录的
 * 真实 local 驱动 ⇒ 装配口不因测试而放宽；本文件不写入任何对象。
 */
const storage = new LocalStorage(join(tmpdir(), 'corum-stats-jobs-storage'))

describe('MK‑8 · 聚合回灌（stats/refresh-weekly）与 90 天清理（stats/purge-events）', () => {
  const database = useTestDatabase()
  const factory = () => createFactory(database.db)

  /**
   * 测试用配置：保留期固定 90 天（不读 .env.local 的现值，判据不随环境漂移）。
   *
   * **必须惰性取**：`useTestDatabase()` 的库是 `beforeAll` 里才就绪的，而 describe 体在
   * `beforeAll` **之前**求值 —— 写成 describe 级的 `const config = { ...database.config }`
   * 会在收集阶段就撞 `assertReady()`，整条 suite 变成 `TestDatabaseConfigError`
   * （一条用例都跑不到，且报错位置离真因很远）。
   */
  function testConfig(): AppConfig {
    return {
      ...database.config,
      retention: { ...database.config.retention, downloadEventsRetentionDays: 90 },
    }
  }

  /** 直接插事件（`download_events` 没有 factory 实体：它是遥测行，不是业务实体）。 */
  async function insertEvent(options: {
    pluginId: string
    versionId?: string | null
    kind?: 'tarball' | 'install'
    installId?: string | null
    daysAgo: number
    base?: Date
  }): Promise<number> {
    const base = options.base ?? FIXED_NOW
    const createdAt = new Date(base.getTime() - options.daysAgo * MS_PER_DAY).toISOString()
    const rows = await database.sql.unsafe<Array<{ id: number }>>(
      `insert into public.download_events (plugin_id, version_id, kind, install_id, created_at)
       values ($1, $2, $3, $4, $5::timestamptz) returning id::int as id`,
      [
        options.pluginId,
        options.versionId ?? null,
        options.kind ?? 'tarball',
        options.installId ?? null,
        createdAt,
      ],
    )
    const row = rows[0]
    if (row === undefined) throw new Error('download_events 未返回行')
    return row.id
  }

  /** 读 `plugins.weekly_downloads` 的真值（不信 job 的返回值自证）。 */
  async function weeklyDownloadsOf(pluginId: string): Promise<number> {
    const rows = await database.sql.unsafe<Array<{ weekly_downloads: number }>>(
      'select weekly_downloads from public.plugins where id = $1',
      [pluginId],
    )
    return Number(rows[0]?.weekly_downloads ?? -1)
  }

  async function runRefresh(now: Date): Promise<{ rows: number; status: string }> {
    const job = findJob('stats/refresh-weekly')
    if (job === undefined) throw new Error('stats/refresh-weekly 未注册')
    const outcome = await runJobOnce({ sql: database.sql, job, config: testConfig(), storage, logger: silentLogger, now: () => now })
    return { rows: outcome.rows, status: outcome.status }
  }

  async function runPurge(now: Date, dryRun = false): Promise<{ rows: number; status: string }> {
    const job = findJob('stats/purge-events')
    if (job === undefined) throw new Error('stats/purge-events 未注册')
    const outcome = await runJobOnce({
      sql: database.sql,
      job,
      config: testConfig(),
      storage,
      logger: silentLogger,
      dryRun,
      now: () => now,
    })
    return { rows: outcome.rows, status: outcome.status }
  }

  // ───────────────────────── ③ 回灌口径 ─────────────────────────

  it('③ 回灌：窗口内 tarball 计数写进 plugins.weekly_downloads；install 不计入；0 次的插件置 0', async () => {
    const hot = await factory().publishedPlugin()
    const cold = await factory().publishedPlugin()
    const installOnly = await factory().publishedPlugin()

    // hot：窗口内 3 条 tarball + 2 条 install（install 不该进 weeklyDownloads）
    for (let i = 0; i < 3; i += 1) {
      await insertEvent({ pluginId: hot.plugin.id, versionId: hot.version.id, daysAgo: 1 + i })
    }
    for (let i = 0; i < 2; i += 1) {
      await insertEvent({
        pluginId: hot.plugin.id,
        versionId: hot.version.id,
        kind: 'install',
        installId: `inst-${i}`,
        daysAgo: 1 + i,
      })
    }
    // cold：窗口外（10 天前）2 条 ⇒ 窗口内 0 次
    for (let i = 0; i < 2; i += 1) {
      await insertEvent({ pluginId: cold.plugin.id, versionId: cold.version.id, daysAgo: 10 + i })
    }
    // 只有 install 的插件 ⇒ 永远 0
    await insertEvent({
      pluginId: installOnly.plugin.id,
      versionId: installOnly.version.id,
      kind: 'install',
      installId: 'inst-only',
      daysAgo: 1,
    })

    const outcome = await runRefresh(FIXED_NOW)
    expect(outcome.status).toBe('executed')

    expect(await weeklyDownloadsOf(hot.plugin.id)).toBe(3)
    expect(await weeklyDownloadsOf(cold.plugin.id)).toBe(0)
    expect(await weeklyDownloadsOf(installOnly.plugin.id)).toBe(0)
  })

  it('③ 「凉下来」的插件被置 0（不是保持旧值）：先热后冷两次刷新', async () => {
    const plugin = await factory().publishedPlugin()
    for (let i = 0; i < 2; i += 1) {
      await insertEvent({ pluginId: plugin.plugin.id, versionId: plugin.version.id, daysAgo: 3 + i })
    }

    await runRefresh(FIXED_NOW)
    expect(await weeklyDownloadsOf(plugin.plugin.id)).toBe(2)

    // 时间前进 10 天：那两条现在都出了窗口 ⇒ 必须回到 0
    const later = new Date(FIXED_NOW.getTime() + 10 * MS_PER_DAY)
    await runRefresh(later)
    expect(await weeklyDownloadsOf(plugin.plugin.id)).toBe(0)
  })

  it('③ 幂等：同一 now 连跑第二次 rows=0（只更新真的变了的行）', async () => {
    const plugin = await factory().publishedPlugin()
    await insertEvent({ pluginId: plugin.plugin.id, versionId: plugin.version.id, daysAgo: 1 })

    const first = await runRefresh(FIXED_NOW)
    const second = await runRefresh(FIXED_NOW)
    expect(first.status).toBe('executed')
    expect(second.status).toBe('executed')
    expect(first.rows).toBeGreaterThanOrEqual(1)
    expect(second.rows).toBe(0)
    expect(await weeklyDownloadsOf(plugin.plugin.id)).toBe(1)
  })

  it('③ dry-run：不改数据，且「将处理 N 行」与真跑的 rows 一致', async () => {
    const plugin = await factory().publishedPlugin()
    await insertEvent({ pluginId: plugin.plugin.id, versionId: plugin.version.id, daysAgo: 2 })

    const refreshJob = findJob('stats/refresh-weekly')
    if (refreshJob === undefined) throw new Error('stats/refresh-weekly 未注册')

    // 顺带证明 purge 的 dry-run 也不删（同一个 FIXED_NOW 下没有超期行 ⇒ 0）
    const dryPurge = await runPurge(FIXED_NOW, true)
    expect(dryPurge.status).toBe('dry-run')
    expect(dryPurge.rows).toBe(0)

    const dryRefresh = await runJobOnce({
      sql: database.sql,
      job: refreshJob,
      config: testConfig(),
      storage,
      logger: silentLogger,
      dryRun: true,
      now: () => FIXED_NOW,
    })
    expect(dryRefresh.status).toBe('dry-run')
    // dry-run 之后列值**没变**（仍是建表缺省的 0）
    expect(await weeklyDownloadsOf(plugin.plugin.id)).toBe(0)

    const real = await runRefresh(FIXED_NOW)
    expect(dryRefresh.rows).toBe(real.rows)
    expect(await weeklyDownloadsOf(plugin.plugin.id)).toBe(1)
  })

  // ───────────────────────── ⑤ 第 8 天滚出窗口 ─────────────────────────

  it('⑤ 造 8 天数据：now 跑 ⇒ 7；now+1d 跑 ⇒ 6（-7d 那条滚出窗口）', async () => {
    const plugin = await factory().publishedPlugin()
    // -8d … -1d，每天一条 tarball
    for (let daysAgo = 1; daysAgo <= 8; daysAgo += 1) {
      await insertEvent({ pluginId: plugin.plugin.id, versionId: plugin.version.id, daysAgo })
    }

    // 窗口 = [now-7d, now)：-7d … -1d 共 7 条（-8d 已在窗外）
    await runRefresh(FIXED_NOW)
    expect(await weeklyDownloadsOf(plugin.plugin.id)).toBe(WEEKLY_WINDOW_DAYS)

    // 窗口平移一天 ⇒ 下界变成 now-6d，-7d 那条滚出
    const next = new Date(FIXED_NOW.getTime() + MS_PER_DAY)
    await runRefresh(next)
    expect(await weeklyDownloadsOf(plugin.plugin.id)).toBe(WEEKLY_WINDOW_DAYS - 1)
  })

  // ───────────────────────── ⑦ 90 天清理 ─────────────────────────

  it('⑦ stats/purge-events：造 100/95/89/1 天数据 ⇒ 只删 >90 天那两行，连跑第二次 0 行', async () => {
    const plugin = await factory().publishedPlugin()
    const stale = [
      await insertEvent({ pluginId: plugin.plugin.id, daysAgo: 100 }),
      await insertEvent({ pluginId: plugin.plugin.id, daysAgo: 95 }),
    ]
    const kept = [
      await insertEvent({ pluginId: plugin.plugin.id, daysAgo: 89 }),
      await insertEvent({ pluginId: plugin.plugin.id, daysAgo: 1 }),
    ]

    const first = await runPurge(FIXED_NOW)
    expect(first.status).toBe('executed')
    // 同一库里的其它用例会留下自己的过期行（都建在自己的插件上），故只断言「本插件那两行被删」
    const survivors = await database.sql.unsafe<Array<{ id: number }>>(
      'select id::int as id from public.download_events where plugin_id = $1 order by id',
      [plugin.plugin.id],
    )
    const survivorIds = survivors.map((row) => row.id)
    expect(survivorIds).toEqual(kept)
    for (const id of stale) expect(survivorIds).not.toContain(id)
    expect(first.rows).toBeGreaterThanOrEqual(2)

    const second = await runPurge(FIXED_NOW)
    expect(second.rows).toBe(0)
  })

  it('⑦ dry-run 只数不删：过期行仍在，真跑才消失', async () => {
    const plugin = await factory().publishedPlugin()
    const staleId = await insertEvent({ pluginId: plugin.plugin.id, daysAgo: 120 })

    const dry = await runPurge(FIXED_NOW, true)
    expect(dry.status).toBe('dry-run')
    expect(dry.rows).toBeGreaterThanOrEqual(1)
    const still = await database.sql.unsafe<Array<{ id: number }>>(
      'select id::int as id from public.download_events where id = $1',
      [staleId],
    )
    expect(still).toHaveLength(1)

    const real = await runPurge(FIXED_NOW)
    expect(real.rows).toBeGreaterThanOrEqual(1)
    const gone = await database.sql.unsafe<Array<{ id: number }>>(
      'select id::int as id from public.download_events where id = $1',
      [staleId],
    )
    expect(gone).toHaveLength(0)
  })

  it('⑦ 保留天数非正整数 ⇒ 当场抛错（手滑写 0 不许退化成删全表）', async () => {
    const job = findJob('stats/purge-events')
    expect(job).toBeDefined()
    if (job === undefined) return
    const outcome = await runJobOnce({
      sql: database.sql,
      job,
      config: { ...testConfig(), retention: { ...testConfig().retention, downloadEventsRetentionDays: 0 } },
      storage,
      logger: silentLogger,
      now: () => FIXED_NOW,
    })
    expect(outcome.status).toBe('error')
    expect(outcome.rows).toBe(0)
    expect(outcome.error).toContain('DOWNLOAD_EVENTS_RETENTION_DAYS')
  })
})

// ───────────────────────── 纯函数面（不需要数据库） ─────────────────────────

describe('MK‑8 · 聚合的纯函数面（窗口 + 契约校验）', () => {
  it('weeklyWindow：窗口恒为 7 天、左闭右开（to = now、from = now - 7d）', () => {
    const { from, to } = weeklyWindow(FIXED_NOW)
    expect(to).toEqual(FIXED_NOW)
    expect(from.getTime()).toBe(FIXED_NOW.getTime() - WEEKLY_WINDOW_DAYS * MS_PER_DAY)
  })

  it('summarizeRollup：坏行只记账（invalidRows）不中断，好行计入 top/合计', () => {
    const summary = summarizeRollup([
      { plugin_id: '11111111-1111-4111-8111-111111111111', name: '@x/a', weekly_downloads: 5 },
      { plugin_id: 'not-a-uuid', name: '@x/b', weekly_downloads: 3 },
      { plugin_id: '22222222-2222-4222-8222-222222222222', name: '@x/c', weekly_downloads: '2' },
    ])
    expect(summary.plugins).toBe(3)
    expect(summary.validRows).toBe(2)
    expect(summary.invalidRows).toHaveLength(1)
    expect(summary.invalidRows[0]?.pluginId).toBe('not-a-uuid')
    // 坏行的计数仍进「合计」（它是一行真实事件，只是形状不合契约）
    expect(summary.totalWeeklyDownloads).toBe(10)
    expect(summary.top.map((row) => row.name)).toEqual(['@x/a', '@x/c'])
  })
})