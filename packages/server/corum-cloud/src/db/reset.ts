import { pathToFileURL } from 'node:url'

import postgres from 'postgres'

import { bootstrapConfig } from '../config.js'
import { redactDatabaseUrl } from './client.js'
import { runMigrations } from './migrate.js'

/**
 * 空库重建（`pnpm db:reset`）——**只允许对 dev 库用**。
 *
 * 做三件事：drop schema public + drizzle（迁移台账）→ 重建 public → 重跑迁移与 roles.sql。
 * 这是 BE-2① 「reset 后 \dt 恰好 15 张表」的起点，也是 VF-1 隔离测试库的复位手段。
 *
 * 安全阀：拒绝在 `NODE_ENV=production` 下执行（生产回滚走 RUNBOOK，不是 reset）。
 */

export interface ResetDatabaseOptions {
  databaseUrl: string
  appRolePassword?: string | undefined
  log?: ((message: string) => void) | undefined
}

export async function resetDatabase(options: ResetDatabaseOptions): Promise<void> {
  const log = options.log ?? ((): void => {})
  const sql = postgres(options.databaseUrl, { max: 1, onnotice: () => {} })
  try {
    log(`[reset] 目标库：${redactDatabaseUrl(options.databaseUrl)}`)
    await sql.unsafe('DROP SCHEMA IF EXISTS public CASCADE')
    await sql.unsafe('DROP SCHEMA IF EXISTS drizzle CASCADE')
    await sql.unsafe('CREATE SCHEMA public')
    // PG 15+ 起 public schema 默认不再对 PUBLIC 授予 CREATE；owner 自己要用，显式给
    await sql.unsafe('GRANT ALL ON SCHEMA public TO CURRENT_USER')
    // ⚠️ 这里**刻意不** `GRANT USAGE ON SCHEMA public TO PUBLIC`（2026-11-26 删除）：
    // 那会把 corum_app 的显式授权模型绕开 —— 任何新角色一建出来就能看见全部表名与列名，
    // 「最小权限」只剩一句口号。corum_app 的 USAGE 由 roles.sql 第 2 段显式给；
    // 其它角色（含未来只读/审计角色）一律按需单独授权，没授权就看不见。
    log('[reset] 已清空 public / drizzle')
  } finally {
    await sql.end({ timeout: 5 })
  }

  const result = await runMigrations({
    databaseUrl: options.databaseUrl,
    appRolePassword: options.appRolePassword,
    log,
  })
  log(`[reset] 迁移完成：${result.total} 条，角色授权=${result.roleEnsured ? '已收敛' : '未执行'}`)
}

function isMain(importMetaUrl: string): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return pathToFileURL(entry).href === importMetaUrl
  } catch {
    return false
  }
}

if (isMain(import.meta.url)) {
  const config = bootstrapConfig()
  if (config.nodeEnv === 'production') {
    process.stderr.write('[reset] 拒绝执行：NODE_ENV=production（生产回滚见 README「迁移回滚」）\n')
    process.exit(1)
  }
  resetDatabase({
    databaseUrl: config.databaseUrl,
    appRolePassword: process.env.DATABASE_APP_PASSWORD,
    log: (message) => process.stdout.write(`${message}\n`),
  }).catch((error: unknown) => {
    const message = error instanceof Error ? (error.message ?? String(error)) : String(error)
    process.stderr.write(`[reset] 失败：${message}\n`)
    process.exitCode = 1
  })
}