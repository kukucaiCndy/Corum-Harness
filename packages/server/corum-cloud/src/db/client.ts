import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import postgres, { type Sql } from 'postgres'

import type { AppConfig } from '../config.js'
import * as schema from './schema.js'

/**
 * 数据库连接（postgres.js 连接池 + Drizzle ORM）。
 *
 * 这是**唯一**建连接的入口，jobs / test / HTTP / 脚本一律复用本文件（不要自己 new 连接池）：
 *   · 迁移 / seed / 运维 → `createOwnerDb(config)`   （`DATABASE_URL`，owner 角色）
 *   · 业务运行期        → `createAppDb(config)`     （`DATABASE_URL_APP`，corum_app 角色）
 *
 * 为什么两条串（data-model §6.5 / F-12d 第一腿）：`corum_app` 对 `audit_logs` 只有
 * `SELECT, INSERT`，`UPDATE`/`DELETE` 被 REVOKE ⇒ 业务代码即使写错也不可能改审计历史。
 * 只有 owner 能跑迁移；owner 想改审计也会被触发器（第二腿）当场拒绝。
 */

export type CorumCloudDb = PostgresJsDatabase<typeof schema>

export interface DbHandle {
  /** 实际使用的连接串（打日志前请脱敏 —— 含口令，**不要**直接打）。 */
  readonly url: string
  readonly sql: Sql
  readonly db: CorumCloudDb
  close(): Promise<void>
}

export interface CreateDbOptions {
  /** 连接池上限（默认 10；迁移脚本用 1）。 */
  max?: number
  /** 建连超时（秒，默认 10）。 */
  connectTimeoutSeconds?: number
  /** 空闲回收（秒，默认 30）。 */
  idleTimeoutSeconds?: number
}

export function createDb(url: string, options: CreateDbOptions = {}): DbHandle {
  const sql = postgres(url, {
    max: options.max ?? 10,
    connect_timeout: options.connectTimeoutSeconds ?? 10,
    idle_timeout: options.idleTimeoutSeconds ?? 30,
    onnotice: () => {
      /* notices（如 "already exists, skipping"）不进日志噪音 */
    },
  })
  const db = drizzle(sql, { schema })
  return {
    url,
    sql,
    db,
    async close(): Promise<void> {
      await sql.end({ timeout: 5 })
    },
  }
}

/** owner 连接（迁移 / seed / 运维）。 */
export function createOwnerDb(config: AppConfig, options: CreateDbOptions = {}): DbHandle {
  return createDb(config.databaseUrl, options)
}

/** 业务连接（corum_app）；缺 `DATABASE_URL_APP` 时回落 owner —— 生产必须显式给。 */
export function createAppDb(config: AppConfig, options: CreateDbOptions = {}): DbHandle {
  return createDb(config.databaseUrlApp, options)
}

/** 连接串脱敏（日志/证据用）：只保留 `user@host:port/db`，口令替换为 `***`。 */
export function redactDatabaseUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.password !== '') parsed.password = '***'
    return parsed.toString()
  } catch {
    return '<unparseable database url>'
  }
}