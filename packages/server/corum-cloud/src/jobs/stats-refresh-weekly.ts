import {
  WEEKLY_WINDOW_DAYS,
  WEEKLY_ROLLUP_PENDING_SQL,
  WEEKLY_ROLLUP_SQL,
  WEEKLY_ROLLUP_WRITE_SQL,
  summarizeRollup,
  weeklyWindow,
  type RollupRow,
} from '../domains/stats/aggregate.js'
import type { JobDefinition, JobResult } from './index.js'

/**
 * `stats/refresh-weekly` —— 7 日滚动下载聚合刷新（MK‑8 ③ / api.md S‑b / BE‑7 job №3）。
 *
 * 事实源：`steps/step-04-market-core.md` MK‑8 ③⑤、`reference/api.md` §5.6 S‑b。
 *
 * ## 从「骨架只算不写」变成「真回灌」（本单元的唯一行为变化）
 *
 * 骨架阶段（step-01 BE‑7）刻意不写库：那时 `plugins` 还没有承载 `weeklyDownloads` 的列。
 * MK‑8 起 schema 有了 `plugins.weekly_downloads`（迁移 `0003_weekly_downloads.sql`），
 * 于是本 job 的 `rows` 从「恒为 0」变成**真正被更新的插件行数**：
 *
 * | 阶段 | `rows` 的含义 |
 * |---|---|
 * | dry-run | **将**被更新的行数（`WEEKLY_ROLLUP_PENDING_SQL`，与执行路径同一谓词） |
 * | execute | **实际**被更新的行数（`WEEKLY_ROLLUP_WRITE_SQL` 的 `updated` 计数） |
 *
 * ## 幂等判据（BE‑7① 的硬要求）
 *
 * 写回语句带 `is distinct from` 谓词 ⇒ **同一 `now` 连跑第二次 `rows === 0`**。这不是
 * 「凑出来」的：窗口是纯函数（`weeklyWindow(now)`），desired 集合由 `download_events`
 * 重算，值没变就不写行。时间前进一天后再跑，第 8 天的事件自然滚出窗口、计数下降 ——
 * 判据在 `test/domains/stats-jobs.spec.ts`（造 8 天数据）。
 *
 * ## 为什么 job 自己不写 SQL 字面量
 *
 * 聚合口径（窗口 / kind / 全量 desired / 只更新变化行）全部在
 * `src/domains/stats/aggregate.ts` —— 那里也是 S‑a 读面与用例的共同参照点。job 只负责
 * 「取上下文里的 now / sql / dryRun，跑，记账」。
 *
 * ## dry-run 的纪律
 *
 * `--dry-run` **绝不**改数据（BE‑7①）：只跑只读的 `PENDING` 查询。它与执行路径共享同一段
 * `DESIRED_CTE`，因此「dry-run 说会改 3 行、真跑改了 3 行」是同一谓词的两个入口，不是两份
 * 各自演化、迟早分叉的判断。
 */
export const statsRefreshWeeklyJob: JobDefinition = {
  name: 'stats/refresh-weekly',
  description:
    '刷新 7 日窗口下载聚合（weeklyDownloads）并回灌 plugins.weekly_downloads；每行按契约 schema 校验',
  idempotency:
    '回灌语句带 is distinct from 谓词 ⇒ 同一 now 连跑第二次 rows 为 0；窗口与 desired 都是纯计算',
  async run(context): Promise<JobResult> {
    const { from, to } = weeklyWindow(context.now)
    const params = [from.toISOString(), to.toISOString()]

    // ① 聚合读（每一步都要观测到：「窗口内有多少插件、校验通过多少、合计多少」）
    const rows = await context.sql<RollupRow>(WEEKLY_ROLLUP_SQL, params)
    const summary = summarizeRollup(rows)

    const details = {
      windowDays: WEEKLY_WINDOW_DAYS,
      windowFrom: from.toISOString(),
      windowTo: to.toISOString(),
      kind: 'tarball',
      target: 'plugins.weekly_downloads',
      plugins: summary.plugins,
      validRows: summary.validRows,
      invalidRows: summary.invalidRows.slice(0, 5),
      totalWeeklyDownloads: summary.totalWeeklyDownloads,
      top: summary.top,
    } as const

    // ② dry-run：只读探测「将更新 N 行」，一个字节都不写
    if (context.dryRun) {
      const pending = await context.sql<{ pending: number | string }>(
        WEEKLY_ROLLUP_PENDING_SQL,
        params,
      )
      return { rows: Number(pending[0]?.pending ?? 0), details }
    }

    // ③ 回灌：全量 desired（含窗口内 0 次的插件置 0），只更新真的变了的行
    const written = await context.sql<{ updated: number | string }>(
      WEEKLY_ROLLUP_WRITE_SQL,
      params,
    )
    return { rows: Number(written[0]?.updated ?? 0), details }
  },
}