import type { CorumCloudDb } from '../../db/client.js'
import { auditLogs } from '../../db/schema.js'
import type { AuthAuditAction } from './codes.js'

/**
 * 审计写入（`audit_logs`）。
 *
 * 三条硬约束：
 *  1. **只增不改**：本模块只有 `insert`，没有 update/delete —— DB 侧还有第二、三腿
 *     （专用 role 无 UPDATE/DELETE + BEFORE UPDATE/DELETE 触发器，data-model §6.5）；
 *  2. **PII 只进哈希**：`ip_hash` 是 `HMAC-SHA256(IP_HASH_SALT, ip)`（F‑12c），
 *     `metadata` 里**不放**邮箱明文、token 明文、口令哈希；
 *  3. **可空外键**：`actor_user_id` 对「登录失败（邮箱不存在）」这类场景自然是 `null`。
 */

/** 域内写能力：`db` 与事务 `tx` 都满足（审计常与吊销同事务，必须两处都能写）。 */
export type AuditWriter = Pick<CorumCloudDb, 'insert'>

/** 事务内的写能力（`db.transaction(async (tx) => …)` 的 `tx`）。 */
export type DbWriter = Pick<CorumCloudDb, 'insert' | 'update' | 'select'>

export interface AuditEntry {
  action: AuthAuditAction | string
  /** 谁触发的；系统动作（如过期清理）为 `null`。 */
  actorUserId?: string | null
  targetType?: string | null
  targetId?: string | null
  /** `hashIp()` 的产物（原始 32 字节），**不是** IP 明文。 */
  ipHash?: Buffer | null
  metadata?: Record<string, unknown> | null
}

/** 写一行审计。失败不吞（审计缺失必须可见，不能静默降级成「日志里有」）。 */
export async function writeAudit(writer: AuditWriter, entry: AuditEntry): Promise<void> {
  await writer
    .insert(auditLogs)
    .values({
      action: entry.action,
      actorUserId: entry.actorUserId ?? null,
      targetType: entry.targetType ?? null,
      targetId: entry.targetId ?? null,
      ipHash: entry.ipHash ?? null,
      metadata: entry.metadata ?? null,
    })
    .execute()
}