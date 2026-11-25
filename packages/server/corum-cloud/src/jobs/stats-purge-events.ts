import { getTableName } from 'drizzle-orm'

import { downloadEvents } from '../db/schema.js'
import type { JobDefinition, JobResult } from './index.js'

/**
 * `stats/purge-events` —— `download_events` 明细过保留期后删行（architecture.md §4.5
 * job №2 / F-12e；保留天数 = `DOWNLOAD_EVENTS_RETENTION_DAYS`，缺省 90，由 `config.ts` 读）。
 *
 * 这条 job **真的删**（不是骨架空转）：它删的只有本表自己超过保留期的明细，
 * 聚合口径（7 日滚动、S-a 统计窗口）不依赖 90 天以上的原始行；这也是三条 job 里
 * 唯一能让「连跑两次第二次 0 行」被实测判据抓住的一条。
 *
 * 三道自保：
 *   ① 保留天数必须正整数 —— `0` 会退化成「删全表」，当场抛错交给异常隔离（不删）；
 *   ② 只删 `created_at < cutoff` 的**单表**行，不动父表（`plugins` / `plugin_versions`）；
 *   ③ dry-run 只 count，绝不 DELETE（BE-7①）。
 *
 * 幂等：`DELETE … WHERE created_at < cutoff` 天然幂等 —— 第二次同一 cutoff 命中 0 行。
 */

const TABLE = `"${getTableName(downloadEvents)}"`
const CREATED_AT = `"${downloadEvents.createdAt.name}"`

const COUNT_SQL = `select count(*)::int as expired from ${TABLE} where ${CREATED_AT} < $1::timestamptz`
const DELETE_SQL = [
  'with deleted as (',
  `  delete from ${TABLE} where ${CREATED_AT} < $1::timestamptz returning 1`,
  ')',
  'select count(*)::int as expired from deleted',
].join(' ')

const MS_PER_DAY = 24 * 60 * 60 * 1000

export const statsPurgeEventsJob: JobDefinition = {
  name: 'stats/purge-events',
  description:
    'download_events 明细超过 DOWNLOAD_EVENTS_RETENTION_DAYS（缺省 90）天则删行，聚合口径不受影响',
  idempotency:
    '按 created_at < cutoff 删行：第二次同一 cutoff 命中 0 行（游标即数据本身，无需额外状态）',
  async run(context): Promise<JobResult> {
    const retentionDays = context.config.retention.downloadEventsRetentionDays
    if (!Number.isInteger(retentionDays) || retentionDays <= 0) {
      // 兜底：0/负数会退化成「删全表」；宁可抛错让隔离层记日志，也不静默清库
      throw new Error(
        `DOWNLOAD_EVENTS_RETENTION_DAYS 必须是正整数（当前值：${String(retentionDays)}）`,
      )
    }

    const cutoff = new Date(context.now.getTime() - retentionDays * MS_PER_DAY)
    const details = {
      table: getTableName(downloadEvents),
      retentionDays,
      cutoff: cutoff.toISOString(),
    } as const

    if (context.dryRun) {
      const rows = await context.sql<{ expired: number | string }>(COUNT_SQL, [cutoff.toISOString()])
      return { rows: Number(rows[0]?.expired ?? 0), details }
    }

    const rows = await context.sql<{ expired: number | string }>(DELETE_SQL, [cutoff.toISOString()])
    return { rows: Number(rows[0]?.expired ?? 0), details }
  },
}