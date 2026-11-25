/**
 * 统计线协议（api.md §5.6 S‑a / S‑b）。
 *
 * S‑a 是 owner/admin 视角的下载/安装统计（Bearer）；S‑b 是**服务内部**的 7 日滚动聚合
 * （BE‑7 的 `stats/refresh-weekly` job 定时刷新），它不出 HTTP 面，但它的产出形状必须与
 * M‑e 的 `weeklyDownloads` / `score` 的下载分量对齐 ⇒ `weeklyDownloadsRollupSchema`
 * 留在本包里当**唯一载体**，job 与 M‑e 的检索侧都 import 它。
 *
 * @module @corum/corum-cloud-contract/stats
 */

import { z } from 'zod'
import { cloudDateSchema, cloudIdSchema } from './common.ts'

/** S‑a 统计窗口（api.md：`?window=7d|30d`）。 */
export const statsWindowSchema = z.enum(['7d', '30d'])
export type StatsWindow = z.infer<typeof statsWindowSchema>

/** S‑a 查询参数。缺省窗口属服务端策略，契约层不给默认值。 */
export const pluginStatsQuerySchema = z.object({ window: statsWindowSchema.optional() })
export type PluginStatsQuery = z.infer<typeof pluginStatsQuerySchema>

/** S‑a 按版本的下载量（`download_events.kind='tarball'`）。 */
export const versionDownloadsSchema = z.object({
  version: z.string().min(1),
  downloads: z.number().int().nonnegative(),
})
export type VersionDownloads = z.infer<typeof versionDownloadsSchema>

/** S‑a 时间序列的一个点（按日聚合）。 */
export const downloadSeriesPointSchema = z.object({
  date: cloudDateSchema,
  count: z.number().int().nonnegative(),
})
export type DownloadSeriesPoint = z.infer<typeof downloadSeriesPointSchema>

/**
 * S‑a `GET /plugins/:name/stats` 出参（owner 或 admin）。
 *
 * `downloads` = tarball 下载总数、`installs` = 安装事件数（`download_events.kind` 的
 * 两档：`tarball` / `install`，data-model §6.1）。
 */
export const pluginStatsResponseSchema = z.object({
  downloads: z.number().int().nonnegative(),
  installs: z.number().int().nonnegative(),
  byVersion: z.array(versionDownloadsSchema),
  series: z.array(downloadSeriesPointSchema),
})
export type PluginStatsResponse = z.infer<typeof pluginStatsResponseSchema>

/**
 * S‑b 内部聚合的一行：7 日滚动窗口内按 `plugin_id` 汇总 `download_events`。
 *
 * `name` 是插件 npm 名（M‑e 检索结果的键）；`pluginId` 是内部主键（job 回写时用）。
 * 回灌点（api.md S‑b）：M‑e 的 `weeklyDownloads` 与 `score` 的下载分量。
 */
export const weeklyDownloadsRollupSchema = z.object({
  pluginId: cloudIdSchema,
  name: z.string().min(1),
  weeklyDownloads: z.number().int().nonnegative(),
})
export type WeeklyDownloadsRollup = z.infer<typeof weeklyDownloadsRollupSchema>