import { and, asc, eq, gte, lt, sql } from 'drizzle-orm'

import {
  pluginStatsResponseSchema,
  statsWindowSchema,
  type PluginStatsResponse,
  type StatsWindow,
} from '@corum/corum-cloud-contract'

import type { CorumCloudDb } from '../../db/client.js'
import { downloadEvents, pluginVersions } from '../../db/schema.js'
import { countEventsByKind } from './events.js'

/**
 * 统计域的**读面**（MK‑10 = api.md S‑a `GET /plugins/:name/stats`）。
 *
 * 事实源：`docs/user-management/steps/step-04-market-core.md` MK‑10 ①–③、
 * `reference/api.md` §5.6 S‑a、`corum-cloud-contract` 的 `pluginStatsResponseSchema`。
 *
 * ## 窗口的唯一定义（`window=7d|30d`，MK‑10 ③）
 *
 * 窗口 = **最近 N 个 UTC 自然日**，左闭右开：`from = UTC 00:00 of (今天 - (N-1) 天)`，
 * `to = now`。于是：
 * · `series` 恰好 N 个点、**日期连续无空洞**（今天的点只统计到今天此刻为止）；
 * · `sum(series[].count) === downloads` —— 两个数字由同一个窗口产生，不会出现
 *   「图表加起来 10 次、总数写 12 次」那种要用户猜口径的分叉。
 *
 * 为什么不是「now - N×24h 的滚动窗口」：滚动窗口会切掉今天凌晨那几个小时、又带上 N 天前
 * 同一时刻之后的事件，图上却要画成 N 根柱子 —— 图与数是两份口径。S‑b 的
 * `weeklyDownloads` 是滚动窗口（它给检索排序用，不需要按日切开），**两者刻意不同**，
 * 各自的文件里都写明了。
 *
 * ## 三个数字的数法
 *
 * | 字段 | 数什么 |
 * |---|---|
 * | `downloads` | 窗口内 `kind='tarball'` 的事件数（与 `series` 同源） |
 * | `installs` | 窗口内 `kind='install'` 的事件数（去重后的行数，见 `events.ts`） |
 * | `byVersion[]` | 窗口内 `kind='tarball'` 按 `plugin_versions.version` 分组，**只列有下载的版本** |
 *
 * `byVersion` 不含 0 下载的版本：它回答的是「这些下载来自哪几个版本」，把没下载过的版本也
 * 列出来只会让表格里堆满 0。版本被删后事件的 `version_id` 置 NULL（data-model §6.1 的 FK
 * 处置）⇒ 那些历史下载只进 `downloads`/`series`，进不了 `byVersion`（没有版本号可标）。
 *
 * ## 出参再 `parse()` 一遍契约
 *
 * 与 `domains/market/categories.ts` 同一纪律：`count(*)` 是 bigint（postgres.js 会交成字符串），
 * 日期是 `to_char` 出来的字符串 —— 在边界上收敛（`.mapWith(Number)` + 契约 `parse()`）比在
 * 每个消费方各转一次可靠。契约一旦改动，这里**编不过**而不是悄悄漂移。
 *
 * @module src/domains/stats/query
 */

/** 缺省窗口（契约层不给默认值 —— 服务端策略在这里；见 `pluginStatsQuerySchema` 的注释）。 */
export const DEFAULT_STATS_WINDOW: StatsWindow = '7d'

/** `window` → 天数。**唯一**映射点（新增粒度只改这张表 + 契约枚举）。 */
export const STATS_WINDOW_DAYS: Readonly<Record<StatsWindow, number>> = {
  '7d': 7,
  '30d': 30,
}

const MS_PER_DAY = 24 * 60 * 60 * 1000

/** 契约枚举里的两种窗口（顺序即契约顺序；`?window=` 的默认值不在这里）。 */
export const STATS_WINDOWS: readonly StatsWindow[] = statsWindowSchema.options

/** `window` → 天数（非法值当场抛；调用方应先用契约 schema 校验过入参）。 */
export function statsWindowDays(window: StatsWindow): number {
  return STATS_WINDOW_DAYS[window]
}

/** 某时刻所属 UTC 自然日的 00:00（`series` 的分桶基准）。 */
export function utcMidnight(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0),
  )
}

/**
 * 窗口起点：`days` 个 UTC 自然日里的**第一天** 00:00（含今天 ⇒ 起点是 `今天 - (days-1)` 天）。
 */
export function statsWindowStart(now: Date, days: number): Date {
  return new Date(utcMidnight(now).getTime() - (days - 1) * MS_PER_DAY)
}

/** `series` 的日期序列（`YYYY-MM-DD`，UTC，连续无空洞；末项 = 今天）。 */
export function statsSeriesDates(now: Date, days: number): string[] {
  const start = statsWindowStart(now, days)
  const dates: string[] = []
  for (let i = 0; i < days; i += 1) {
    dates.push(new Date(start.getTime() + i * MS_PER_DAY).toISOString().slice(0, 10))
  }
  return dates
}

/** S‑a 的查询入参（`pluginId` 由路由层按包名解析后传入 —— 包名唯一性判据不在这里）。 */
export interface PluginStatsInput {
  readonly pluginId: string
  /** 缺省 `7d`（`DEFAULT_STATS_WINDOW`）。 */
  readonly window?: StatsWindow | undefined
  /** 「现在」；缺省系统时钟（测试可注入，窗口边界断言不依赖墙钟）。 */
  readonly now?: Date | undefined
}

/**
 * MK‑10 的**唯一**读取点：S‑a 出参 `{downloads, installs, byVersion[], series[]}`。
 *
 * 三条查询（总数 / 按版本 / 按日）都限定在同一个 `[from, to)` 与同一个 `plugin_id` 上；
 * 任一改动只改这里，路由层只管鉴权与 wire 形状。
 */
export async function queryPluginStats(
  db: CorumCloudDb,
  input: PluginStatsInput,
): Promise<PluginStatsResponse> {
  const window = input.window ?? DEFAULT_STATS_WINDOW
  const days = statsWindowDays(window)
  const now = input.now ?? new Date()
  const from = statsWindowStart(now, days)
  const to = now

  // ① 两个总数：按 kind 分组一次拿到（`downloads` = tarball、`installs` = install）
  const totals = await countEventsByKind(db, { pluginId: input.pluginId, from, to })

  // ② 按版本：只数 tarball；`version_id` 为 NULL 的历史行天然被 INNER JOIN 排除（见文件头）
  const byVersionRows = await db
    .select({
      version: pluginVersions.version,
      downloads: sql<number>`count(*)::int`.mapWith(Number),
    })
    .from(downloadEvents)
    .innerJoin(pluginVersions, eq(pluginVersions.id, downloadEvents.versionId))
    .where(
      and(
        eq(downloadEvents.pluginId, input.pluginId),
        eq(downloadEvents.kind, 'tarball'),
        gte(downloadEvents.createdAt, from),
        lt(downloadEvents.createdAt, to),
      ),
    )
    .groupBy(pluginVersions.version)
    // 下载多的版本在前；下载数相同时按版本号升序（确定性：同值的先后在 PG 里是未定义的）
    .orderBy(sql`count(*) desc`, asc(pluginVersions.version))

  // ③ 按日：一条 GROUP BY 拿「有事件的日」，再在 JS 里补齐空洞（`series` 必须 N 个点）
  const dayExpression = sql<string>`to_char(date_trunc('day', ${downloadEvents.createdAt} at time zone 'UTC'), 'YYYY-MM-DD')`
  const seriesRows = await db
    .select({
      date: dayExpression,
      count: sql<number>`count(*)::int`.mapWith(Number),
    })
    .from(downloadEvents)
    .where(
      and(
        eq(downloadEvents.pluginId, input.pluginId),
        eq(downloadEvents.kind, 'tarball'),
        gte(downloadEvents.createdAt, from),
        lt(downloadEvents.createdAt, to),
      ),
    )
    .groupBy(dayExpression)

  const countByDate = new Map<string, number>()
  for (const row of seriesRows) countByDate.set(row.date, row.count)

  // 空洞补 0：契约要「连续日」是给图表的判据，缺一天不是「那天没有数据」而是「那天是 0 次」。
  const series = statsSeriesDates(now, days).map((date) => ({
    date,
    count: countByDate.get(date) ?? 0,
  }))

  return pluginStatsResponseSchema.parse({
    downloads: totals.downloads,
    installs: totals.installs,
    byVersion: byVersionRows.map((row) => ({ version: row.version, downloads: row.downloads })),
    series,
  })
}