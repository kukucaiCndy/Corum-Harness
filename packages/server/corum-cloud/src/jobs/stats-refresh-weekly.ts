import { weeklyDownloadsRollupSchema } from '@corum/corum-cloud-contract'
import { getTableName } from 'drizzle-orm'

import { downloadEvents, plugins } from '../db/schema.js'
import type { JobDefinition, JobResult } from './index.js'

/**
 * `stats/refresh-weekly` —— 7 日滚动下载聚合刷新（architecture.md §4.5 job №3 / MK-8 供数）。
 *
 * **本阶段是骨架**（step-01 BE-7「空实现可跑」）：聚合**真的跑**并把每一行按共享契约
 * `weeklyDownloadsRollupSchema`（`corum-cloud-contract/stats`，S-b 的唯一载体）**逐行校验**，
 * 但**不回写** —— schema 里还没有承载 `weeklyDownloads` 的列/表，落库点归 **MK-8 / M-e**
 * （检索侧回灌）与 step-04。骨架先把「形状对不对、口径能不能算出来」钉死，
 * 回灌接线时只剩一个 UPDATE/UPSERT，不必再改聚合逻辑。
 *
 * 窗口：`[now - 7d, now)` 内的 `kind='tarball'` 事件（api.md §5.6：`downloads` = tarball；
 * `install` 是另一档，不进 `weeklyDownloads`）。
 *
 * 幂等：骨架不写数据 ⇒ rows 恒为 0；聚合本身是幂等的纯计算（同一窗口同一时刻算同一结果），
 * 回灌接线后由 `plugin_id` 作 upsert 键，连跑两次第二次同样收敛到同一批值。
 */

const WINDOW_DAYS = 7
const MS_PER_DAY = 24 * 60 * 60 * 1000

const EVENTS = `"${getTableName(downloadEvents)}"`
const EVENTS_PLUGIN_ID = `"${downloadEvents.pluginId.name}"`
const EVENTS_KIND = `"${downloadEvents.kind.name}"`
const EVENTS_CREATED_AT = `"${downloadEvents.createdAt.name}"`
const PLUGINS = `"${getTableName(plugins)}"`
const PLUGINS_ID = `"${plugins.id.name}"`
const PLUGINS_NAME = `"${plugins.name.name}"`

const ROLLUP_SQL = [
  'select p.id::text as plugin_id, p.name::text as name, count(*)::int as weekly_downloads',
  `from ${EVENTS} e join ${PLUGINS} p on p.${PLUGINS_ID} = e.${EVENTS_PLUGIN_ID}`,
  `where e.${EVENTS_KIND} = 'tarball'`,
  `and e.${EVENTS_CREATED_AT} >= $1::timestamptz`,
  `and e.${EVENTS_CREATED_AT} < $2::timestamptz`,
  `group by p.${PLUGINS_ID}, p.${PLUGINS_NAME}`,
  'order by weekly_downloads desc, plugin_id',
].join(' ')

/** 聚合行（`sql<Row>` 要求 Row 可被当 Record 处理 ⇒ 用 type 交叉，别用 interface）。 */
type RollupRow = Record<string, unknown> & {
  plugin_id: string
  name: string
  weekly_downloads: number | string
}

export const statsRefreshWeeklyJob: JobDefinition = {
  name: 'stats/refresh-weekly',
  description:
    '刷新 7 日窗口下载聚合（weeklyDownloads，S-b 形状按契约逐行校验）；本阶段骨架 = 只算不写（回灌点 MK-8/M-e）',
  idempotency:
    '骨架不写数据 ⇒ rows 恒为 0；聚合是窗口内纯计算，回灌接线后按 plugin_id upsert 收敛到同一批值',
  async run(context): Promise<JobResult> {
    const now = context.now
    const from = new Date(now.getTime() - WINDOW_DAYS * MS_PER_DAY)
    const rows = await context.sql<RollupRow>(ROLLUP_SQL, [from.toISOString(), now.toISOString()])

    let totalWeeklyDownloads = 0
    let valid = 0
    const invalid: { pluginId: string; reason: string }[] = []
    const top: { name: string; weeklyDownloads: number }[] = []

    for (const row of rows) {
      const weeklyDownloads = Number(row.weekly_downloads ?? 0)
      totalWeeklyDownloads += Number.isFinite(weeklyDownloads) ? weeklyDownloads : 0
      const parsed = weeklyDownloadsRollupSchema.safeParse({
        pluginId: row.plugin_id,
        name: row.name,
        weeklyDownloads,
      })
      if (!parsed.success) {
        // 契约不符 ⇒ 记下来但仍继续（一行坏数据不该让整条 job 停摆）
        invalid.push({
          pluginId: String(row.plugin_id),
          reason: parsed.error.issues.map((issue) => issue.path.join('.') || '(root)').join(','),
        })
        continue
      }
      valid += 1
      if (top.length < 3) top.push({ name: parsed.data.name, weeklyDownloads: parsed.data.weeklyDownloads })
    }

    return {
      // 骨架：没有落库目标 ⇒ 实际写入 0 行
      rows: 0,
      details: {
        windowDays: WINDOW_DAYS,
        windowFrom: from.toISOString(),
        windowTo: now.toISOString(),
        kind: 'tarball',
        plugins: rows.length,
        validRows: valid,
        invalidRows: invalid.slice(0, 5),
        totalWeeklyDownloads,
        top,
        deferredTo: 'MK-8 / M-e：weeklyDownloads 落库 + 检索侧回灌（schema 尚无承载列）',
      },
    }
  },
}