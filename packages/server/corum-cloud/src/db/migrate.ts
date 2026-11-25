import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate as drizzleMigrate } from 'drizzle-orm/postgres-js/migrator'
import postgres, { type Sql } from 'postgres'

import { bootstrapConfig, MIGRATIONS_DIR, PKG_ROOT } from '../config.js'
import { redactDatabaseUrl } from './client.js'

/**
 * 迁移执行器（`pnpm db:migrate`）。
 *
 * 顺序：① drizzle-kit 产物（`drizzle/*.sql`，由 journal 驱动、跑过的跳过 ⇒ 二次幂等）
 *      ② `src/db/roles.sql`（corum_app 角色与授权，幂等）
 *
 * 边界：迁移用 **owner** 连接（`DATABASE_URL`）；业务运行期用 `DATABASE_URL_APP`。
 * 导出 `runMigrations()` 供 VF-1 的测试基座与 reset / CI 复用。
 */

export const ROLES_SQL_PATH = join(PKG_ROOT, 'src', 'db', 'roles.sql')

export const APP_ROLE_PASSWORD_PLACEHOLDER = '{{CORUM_APP_PASSWORD}}'

export interface RunMigrationsOptions {
  /** owner 连接串（必填，脚本里来自 config.databaseUrl）。 */
  databaseUrl: string
  /** corum_app 的口令；缺省则不跑 roles.sql（纯 schema 迁移，CI 的漂移守卫可用）。 */
  appRolePassword?: string | undefined
  /** 迁移目录，缺省 `drizzle/`。 */
  migrationsFolder?: string | undefined
  /** 日志回调（缺省丢弃；脚本传 console.log，测试可断言）。 */
  log?: ((message: string) => void) | undefined
}

export interface RunMigrationsResult {
  /** 本次新应用的迁移条数（drizzle journal 计数差）。 */
  newlyApplied: number
  /** 迁移目录里总迁移条数。 */
  total: number
  /** roles.sql 是否执行。 */
  roleEnsured: boolean
}

const silent = (): void => {
  /* noop */
}

/** 读取并替换 roles.sql 的口令占位符（单引号已转义）。 */
export function renderRolesSql(appRolePassword: string): string {
  const template = readFileSync(ROLES_SQL_PATH, 'utf8')
  const escaped = appRolePassword.replaceAll("'", "''")
  return template.replaceAll(APP_ROLE_PASSWORD_PLACEHOLDER, escaped)
}

async function countAppliedMigrations(sql: Sql): Promise<number> {
  const [row] = await sql.unsafe<Array<{ n: number }>>(
    'select count(*)::int as n from drizzle."__drizzle_migrations"',
  )
  return row?.n ?? 0
}

export async function runMigrations(options: RunMigrationsOptions): Promise<RunMigrationsResult> {
  const log = options.log ?? silent
  const folder = options.migrationsFolder ?? MIGRATIONS_DIR
  const sql = postgres(options.databaseUrl, { max: 1, onnotice: () => {} })

  try {
    log(`[migrate] 目标库：${redactDatabaseUrl(options.databaseUrl)}`)
    log(`[migrate] 迁移目录：${folder}`)

    const before = await countAppliedMigrations(sql).catch(() => 0)
    await drizzleMigrate(drizzle(sql), { migrationsFolder: folder })
    const after = await countAppliedMigrations(sql)
    log(`[migrate] journal 已应用 ${after} 条（本次新增 ${Math.max(0, after - before)} 条）`)

    let roleEnsured = false
    if (options.appRolePassword !== undefined && options.appRolePassword !== '') {
      // roles.sql 是多语句脚本：unsafe（无参数）走 simple query 协议，允许一次执行多条
      await sql.unsafe(renderRolesSql(options.appRolePassword))
      roleEnsured = true
      log('[migrate] corum_app 角色与授权已收敛（audit_logs 仅 SELECT/INSERT）')
    } else {
      log('[migrate] 跳过 roles.sql（未提供 DATABASE_APP_PASSWORD）')
    }

    return { newlyApplied: Math.max(0, after - before), total: after, roleEnsured }
  } finally {
    await sql.end({ timeout: 5 })
  }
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
  runMigrations({
    databaseUrl: config.databaseUrl,
    appRolePassword: process.env.DATABASE_APP_PASSWORD,
    log: (message) => process.stdout.write(`${message}\n`),
  })
    .then((result) => {
      process.stdout.write(
        `[migrate] 完成：总计 ${result.total} 条迁移，角色授权=${result.roleEnsured ? '已收敛' : '未执行'}\n`,
      )
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? (error.message ?? String(error)) : String(error)
      process.stderr.write(`[migrate] 失败：${message}\n`)
      process.exitCode = 1
    })
}