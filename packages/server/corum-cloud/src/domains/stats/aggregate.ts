import { weeklyDownloadsRollupSchema, type WeeklyDownloadsRollup } from '@corum/corum-cloud-contract'
import { getTableName } from 'drizzle-orm'

import { downloadEvents, plugins } from '../../db/schema.js'

/**
 * 统计域的**7 日滚动聚合**（MK‑8 ③ / api.md S‑b）。
 *
 * 事实源：`docs/user-management/steps/step-04-market-core.md` MK‑8 ③⑤、
 * `reference/api.md` §5.6 S‑b、`reference/data-model.md` §6.1。
 *
 * ## 口径（三句话，别在第二个文件里改写出第四句）
 *
 * 1. **窗口** = `[now - 7d, now)`（左闭右开；不是「最近 7 个自然日」—— 滚动窗口的意义就是
 *    随 tick 平移，第 8 天的事件在下一 tick 自然滚出，判据见 `test/domains/stats-jobs.spec.ts`）；
 * 2. **只数 `kind='tarball'`**：`install` 是另一档（S‑a 的 `installs`），它不进
 *    `weeklyDownloads`，否则一次安装会既算下载又算安装、把检索排序刷两遍；
 * 3. **按 `plugin_id` 汇总**，并把结果**全量回灌** `plugins.weekly_downloads` —— 包括本次窗口
 *    内 0 次下载的插件（否则「上周很热、这周凉了」的插件会永远挂着旧值）。
 *
 * ## 为什么是「全量 desired + 只更新真的变了的行」
 *
 * desired 集合 = `plugins LEFT JOIN 窗口内计数`。写回时加 `is distinct from` 谓词 ⇒
 * · 窗口内计数为 0 的插件被**置 0**（不是跳过）；
 * · 值没变的行**不写**（PG 不产生死元组，也不会让「连跑第二次」在 `rows` 上装成有变化）。
 * 后者是 BE‑7 的幂等判据：同一 `now` 连跑两次，第二次 `rows === 0`。
 *
 * ## 契约校验收在 `summarizeRollup()`
 *
 * 每一行都要过 `weeklyDownloadsRollupSchema`（S‑b 的唯一载体），不合契约的行**计入
 * `invalidRows`** 但不让整条 job 停摆（一行坏数据不该让所有人失去本周计数）。写回 SQL 本身
 * 不信 JS 侧的那份校验 —— 它直接从 `download_events` 重算，因为 SQL 与 JS 两份数据源
 * 一旦分叉，「校验通过」就完全不代表「落库的值是对的」。
 *
 * @module src/domains/stats/aggregate
 */

/** 滚动窗口长度（天）—— api.md S‑b 的「7 日滚动」。 */
export const WEEKLY_WINDOW_DAYS = 7

const MS_PER_DAY = 24 * 60 * 60 * 1000

/** 一次聚合的窗口（左闭右开）。 */
export interface WeeklyWindow {
  readonly from: Date
  readonly to: Date
}

/** 由 `now` 推出滚动窗口：`[now - 7d, now)`。 */
export function weeklyWindow(now: Date): WeeklyWindow {
  return { from: new Date(now.getTime() - WEEKLY_WINDOW_DAYS * MS_PER_DAY), to: now }
}

const EVENTS = `"${getTableName(downloadEvents)}"`
const EVENTS_PLUGIN_ID = `"${downloadEvents.pluginId.name}"`
const EVENTS_KIND = `"${downloadEvents.kind.name}"`
const EVENTS_CREATED_AT = `"${downloadEvents.createdAt.name}"`
const PLUGINS = `"${getTableName(plugins)}"`
const PLUGINS_ID = `"${plugins.id.name}"`
const PLUGINS_NAME = `"${plugins.name.name}"`
const PLUGINS_WEEKLY = `"${plugins.weeklyDownloads.name}"`

/**
 * 聚合读（job 的观测面 + 契约校验的输入）：窗口内每个**有 tarball 下载**的插件一行。
 *
 * 参数：`$1 = from`、`$2 = to`（`timestamptz`）。
 */
export const WEEKLY_ROLLUP_SQL = [
  `select p.${PLUGINS_ID}::text as plugin_id, p.${PLUGINS_NAME}::text as name, count(*)::int as weekly_downloads`,
  `from ${EVENTS} e join ${PLUGINS} p on p.${PLUGINS_ID} = e.${EVENTS_PLUGIN_ID}`,
  `where e.${EVENTS_KIND} = 'tarball'`,
  `and e.${EVENTS_CREATED_AT} >= $1::timestamptz`,
  `and e.${EVENTS_CREATED_AT} < $2::timestamptz`,
  `group by p.${PLUGINS_ID}, p.${PLUGINS_NAME}`,
  'order by weekly_downloads desc, plugin_id',
].join(' ')

/** desired 集合的公共前半段（`agg` → `desired`）；读、写、dry-run 三条语句共用。 */
const DESIRED_CTE = [
  'with agg as (',
  `  select e.${EVENTS_PLUGIN_ID} as plugin_id, count(*)::int as n`,
  `  from ${EVENTS} e`,
  `  where e.${EVENTS_KIND} = 'tarball'`,
  `    and e.${EVENTS_CREATED_AT} >= $1::timestamptz`,
  `    and e.${EVENTS_CREATED_AT} < $2::timestamptz`,
  `  group by e.${EVENTS_PLUGIN_ID}`,
  '), desired as (',
  `  select p.${PLUGINS_ID} as plugin_id, coalesce(a.n, 0)::int as n`,
  `  from ${PLUGINS} p left join agg a on a.plugin_id = p.${PLUGINS_ID}`,
  ')',
].join(' ')

/**
 * 回灌（MK‑8 ③）：把 desired 写进 `plugins.weekly_downloads`。
 *
 * 只更新 `is distinct from` 的行 ⇒ 幂等判据是 **第二次 `rows === 0`**。
 * 参数：`$1 = from`、`$2 = to`。
 */
export const WEEKLY_ROLLUP_WRITE_SQL = [
  DESIRED_CTE,
  ', updated as (',
  `  update ${PLUGINS} p set ${PLUGINS_WEEKLY} = d.n`,
  `  from desired d`,
  `  where p.${PLUGINS_ID} = d.plugin_id`,
  `    and p.${PLUGINS_WEEKLY} is distinct from d.n`,
  '  returning 1',
  ')',
  'select count(*)::int as updated from updated',
].join('\n')

/** dry-run 的只读探测：这次会改多少行（口径与 `WEEKLY_ROLLUP_WRITE_SQL` 的 `rows` 逐字一致）。 */
export const WEEKLY_ROLLUP_PENDING_SQL = [
  DESIRED_CTE,
  `select count(*)::int as pending`,
  `from desired d join ${PLUGINS} p on p.${PLUGINS_ID} = d.plugin_id`,
  `where p.${PLUGINS_WEEKLY} is distinct from d.n`,
].join('\n')

/** 聚合行（`sql<Row>` 要求 Row 可被当 Record 处理 ⇒ 用 type 交叉，别用 interface）。 */
export type RollupRow = Record<string, unknown> & {
  plugin_id: string
  name: string
  weekly_downloads: number | string
}

/** 一行聚合的契约校验结论。 */
export interface RollupSummary {
  /** 窗口内至少有一次 tarball 下载的插件数（= `WEEKLY_ROLLUP_SQL` 的行数）。 */
  readonly plugins: number
  readonly validRows: number
  readonly invalidRows: readonly { pluginId: string; reason: string }[]
  readonly totalWeeklyDownloads: number
  /** 前 3 名（日志/证据用；不参与任何落库判据）。 */
  readonly top: readonly WeeklyDownloadsRollup[]
}

/** 逐行过契约 `weeklyDownloadsRollupSchema`（坏行只记账，不中断聚合）。 */
export function summarizeRollup(rows: readonly RollupRow[]): RollupSummary {
  let totalWeeklyDownloads = 0
  let validRows = 0
  const invalidRows: { pluginId: string; reason: string }[] = []
  const top: WeeklyDownloadsRollup[] = []

  for (const row of rows) {
    const weeklyDownloads = Number(row.weekly_downloads ?? 0)
    totalWeeklyDownloads += Number.isFinite(weeklyDownloads) ? weeklyDownloads : 0
    const parsed = weeklyDownloadsRollupSchema.safeParse({
      pluginId: row.plugin_id,
      name: row.name,
      weeklyDownloads,
    })
    if (!parsed.success) {
      invalidRows.push({
        pluginId: String(row.plugin_id),
        reason: parsed.error.issues.map((issue) => issue.path.join('.') || '(root)').join(','),
      })
      continue
    }
    validRows += 1
    if (top.length < 3) top.push(parsed.data)
  }

  return { plugins: rows.length, validRows, invalidRows, totalWeeklyDownloads, top }
}