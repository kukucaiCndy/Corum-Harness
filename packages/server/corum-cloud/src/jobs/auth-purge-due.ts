import { getTableName } from 'drizzle-orm'

import { users } from '../db/schema.js'
import type { JobDefinition, JobResult } from './index.js'

/**
 * `auth/purge-due` —— 冷静期到期的注销账户（architecture.md §4.5 job №1 / AUTH-9）。
 *
 * **本阶段是骨架**（step-01 BE-7「空实现可跑」）：只做**到期候选的只读清点**，
 * 真正的匿名化（email 重写成 `deleted-…@invalid`、清 displayName/bio/avatar、
 * status → `anonymized`、撤销会话与 token、写审计）归 **AUTH-9（step-03）**。
 *
 * 为什么骨架不擅自写：匿名化是**不可逆**的跨表操作（schema 的
 * `users_anonymized_email_reset` CHECK 会当场拒绝半吊子写法），半实现比不实现更危险。
 *
 * 口径：候选 = `status='deleted_pending'` 且 `deletion_scheduled_at <= now`
 * （冷静期在申请注销时按 `DELETION_GRACE_DAYS` 写进 `deletion_scheduled_at`，
 * job 只比对时间，不自己算天数 —— 这样改配置不会让已排期的账户跑偏）。
 *
 * 幂等：本骨架**不写数据** ⇒ 实际处理行数恒为 0，连跑两次第二次必是 no-op；
 * 候选数放在 `details.due` 里（AUTH-9 接管后 `rows` 才会变成真实处理数）。
 */

const TABLE = `"${getTableName(users)}"`
const STATUS = `"${users.status.name}"`
const DELETION_SCHEDULED_AT = `"${users.deletionScheduledAt.name}"`

const COUNT_DUE_SQL = [
  'select count(*)::int as due',
  `from ${TABLE}`,
  `where ${STATUS} = 'deleted_pending'`,
  `and ${DELETION_SCHEDULED_AT} is not null`,
  `and ${DELETION_SCHEDULED_AT} <= $1::timestamptz`,
].join(' ')

export const authPurgeDueJob: JobDefinition = {
  name: 'auth/purge-due',
  description:
    '冷静期到期注销账户的匿名化（AUTH-9）；本阶段骨架 = 到期候选只读清点，不写数据',
  idempotency:
    '骨架不改数据 ⇒ rows 恒为 0；匿名化接线后以 status/deletion_scheduled_at 为游标，已处理账户不再满足候选条件',
  async run(context): Promise<JobResult> {
    const rows = await context.sql<{ due: number | string }>(COUNT_DUE_SQL, [context.now.toISOString()])
    const due = Number(rows[0]?.due ?? 0)
    const graceDays = context.config.retention.deletionGraceDays

    return {
      // 骨架：真正写入 0 行（dry-run 也报 0 —— 报 N 会让「将处理」与实际行为不符）
      rows: 0,
      details: {
        due,
        graceDays,
        deferredTo: 'AUTH-9（step-03）：匿名化 + 会话/token 撤销 + 审计',
        candidateRule: "status='deleted_pending' and deletion_scheduled_at <= now",
      },
    }
  },
}