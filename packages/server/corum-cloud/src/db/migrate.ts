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
 * 导出 `runMigrations()` / `applyAppRoleGrants()` 供 VF-1 的测试基座与 reset / CI 复用。
 *
 * ## roles.sql 的两档执行（2026-11-27 收紧）
 *
 * `roles.sql` 混了两种作用域完全不同的东西：
 *   · 第 1 段的 `CREATE ROLE` / `ALTER ROLE corum_app … PASSWORD` 是 **cluster 级**写 `pg_authid`；
 *   · 其余 `GRANT` / `ALTER DEFAULT PRIVILEGES` 是 **per-database**。
 * 对测试基座（每个 worker 建一个新库）来说，第一段是**纯风险**：它会把 cluster 角色的口令
 * 重新收敛到声明值，而两个 worker 同时写同一行 `pg_authid` 会撞 `XX000 tuple concurrently
 * updated`（实测），更糟的是「测试为了自己跑得起来而改掉正在跑的 dev 服务的口令」。
 *
 * 所以口令只在**证明不一致**时才动：
 *   1. 先用 `DATABASE_APP_PASSWORD`（声明值）以 `corum_app` 身份真连一次（维护库 → 目标库）；
 *   2. 认证**成功** ⇒ 只执行 grants-only（`roles.sql` 去掉 role-definition 段）；
 *      探不出结论（网络/权限不明）⇒ 同样只做 grants，**不 ALTER**（宁可留一条 warn，
 *      也不在不确知的情况下改 cluster 口令）；
 *   3. 认证**失败**（SQLSTATE 28P01/28000，口令或角色不匹配）⇒ 才执行完整 roles.sql，
 *      并打一条**不含口令**的 warn。
 *
 * 两档都挂在**维护库的 session 级 advisory lock** 上：advisory lock 是 per-database 的，
 * 只有所有 worker（以及 `pnpm db:migrate`）共用的那个库才能当锁空间；锁内再加
 * `statement_timeout`，于是并发撞锁是**报错**而不是「测试挂住」。
 */

export const ROLES_SQL_PATH = join(PKG_ROOT, 'src', 'db', 'roles.sql')

export const APP_ROLE_PASSWORD_PLACEHOLDER = '{{CORUM_APP_PASSWORD}}'

/** `roles.sql` 里 cluster 级 role-definition 段的机器可读标记（机器读的，删/改即 fail-loud）。 */
export const ROLE_DEFINITION_BEGIN = '-- >>> BEGIN role-definition'
export const ROLE_DEFINITION_END = '-- <<< END role-definition'

/** 维护库默认名（锁空间；测试基座与 `db:migrate` 共用）。 */
export const DEFAULT_MAINTENANCE_DB = 'postgres'

/** advisory lock 的 key（维护库内的名字，跨进程/跨角色共享；改名字 = 换锁）。 */
export const APP_ROLE_LOCK_KEY = 'corum_cloud_app_role_grants'

/** 等锁上限（毫秒）。撞锁要**报错**，不能无限等 —— 否则现场是「测试挂住」而不是「红了」。 */
export const ROLE_LOCK_STATEMENT_TIMEOUT_MS = 60_000

/** `corum_app` 角色名（`roles.sql` 与配置里同一份口径）。 */
export const APP_ROLE_NAME = 'corum_app'

export interface RunMigrationsOptions {
  /** owner 连接串（必填，脚本里来自 config.databaseUrl）。 */
  databaseUrl: string
  /** corum_app 的口令；缺省则不跑 roles.sql（纯 schema 迁移，CI 的漂移守卫可用）。 */
  appRolePassword?: string | undefined
  /** 迁移目录，缺省 `drizzle/`。 */
  migrationsFolder?: string | undefined
  /** 维护库名（advisory lock 的落点），缺省 `postgres`。 */
  maintenanceDatabase?: string | undefined
  /** 日志回调（缺省丢弃；脚本传 console.log，测试可断言）。 */
  log?: ((message: string) => void) | undefined
}

/** roles.sql 的实际执行档位（`null` = 没跑）。 */
export type AppRoleGrantMode = 'grants-only' | 'roles-sql'

export interface RunMigrationsResult {
  /** 本次新应用的迁移条数（drizzle journal 计数差）。 */
  newlyApplied: number
  /** 迁移目录里总迁移条数。 */
  total: number
  /** roles.sql 是否执行。 */
  roleEnsured: boolean
  /** roles.sql 走的是哪一档（没跑则为 `null`）。 */
  appRoleMode: AppRoleGrantMode | null
}

const silent = (): void => {
  /* noop */
}

/**
 * 从 roles.sql 全文里删掉 cluster 级 role-definition 段（grants-only 变体）。
 *
 * 抽成纯函数是为了**可被用例直接证伪**：标记被删/被改时必须抛错，绝不能静默降级成
 * 「那就跑完整 roles.sql 吧」—— 那条路会改 cluster 口令，正是本文件要防的事。
 */
export function stripRoleDefinition(renderedSql: string): string {
  const begin = renderedSql.indexOf(ROLE_DEFINITION_BEGIN)
  const end = renderedSql.indexOf(ROLE_DEFINITION_END)
  if (begin < 0 || end < begin) {
    throw new Error(
      `roles.sql 缺少 role-definition 标记（${ROLE_DEFINITION_BEGIN} / ${ROLE_DEFINITION_END}）：` +
        '无法渲染 grants-only 变体。这是基座级的硬约束（标记被改会让「不改 cluster 口令」失效），拒绝继续。',
    )
  }
  return `${renderedSql.slice(0, begin)}${renderedSql.slice(end + ROLE_DEFINITION_END.length)}`
}

/**
 * 读取并替换 roles.sql 的口令占位符（单引号已转义）。
 *
 * `includeRoleDefinition: false` ⇒ 删掉标记段内的 cluster 级 `CREATE/ALTER ROLE`
 * （**grants-only**：只做 per-database 授权，绝不碰 `pg_authid`）。
 */
export function renderRolesSql(
  appRolePassword: string,
  options: { includeRoleDefinition?: boolean | undefined } = {},
): string {
  const template = readFileSync(ROLES_SQL_PATH, 'utf8')
  const escaped = appRolePassword.replaceAll("'", "''")
  const rendered = template.replaceAll(APP_ROLE_PASSWORD_PLACEHOLDER, escaped)
  if (options.includeRoleDefinition !== false) return rendered
  return stripRoleDefinition(rendered)
}

/** `postgresql://u:p@h:port/db` ⇒ 同凭据、换库名（保持查询串）。 */
export function withDatabaseName(url: string, database: string): string {
  const parsed = new URL(url)
  parsed.pathname = `/${database}`
  return parsed.toString()
}

/** 维护库连接串（锁的落点）：同凭据、库名换成维护库。 */
export function maintenanceDatabaseUrl(
  databaseUrl: string,
  database: string = DEFAULT_MAINTENANCE_DB,
): string {
  return withDatabaseName(databaseUrl, database)
}

/** 把连接串里的 user/password 换掉（其余部分原样保留；口令只在此处进内存）。 */
export function withCredentials(url: string, user: string, password: string): string {
  const parsed = new URL(url)
  parsed.username = user
  parsed.password = password
  return parsed.toString()
}

/** 从错误（含 `cause` 链）里找 PostgreSQL 的 SQLSTATE（drizzle/驱动包装层都在 cause 上）。 */
export function sqlStateOf(error: unknown): string | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 8 && current !== null && current !== undefined; depth += 1) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}

async function countAppliedMigrations(sql: Sql): Promise<number> {
  const [row] = await sql.unsafe<Array<{ n: number }>>(
    'select count(*)::int as n from drizzle."__drizzle_migrations"',
  )
  return row?.n ?? 0
}

// ───────────────────── 维护库 advisory lock（跨进程串行化）─────────────────────

/**
 * 试在一个库上取 session 级 advisory lock（成功返回连接，失败返回 `null`）。
 *
 * `statement_timeout` 必须在**取锁之前**设：拿到锁之后的语句才需要长跑，
 * 而等锁本身不该长跑。
 */
async function tryAcquireRoleLock(url: string): Promise<Sql | null> {
  const sql = postgres(url, { max: 1, connect_timeout: 10, onnotice: () => {} })
  try {
    await sql.unsafe('select set_config($1, $2, false)', [
      'statement_timeout',
      String(ROLE_LOCK_STATEMENT_TIMEOUT_MS),
    ])
    await sql.unsafe('select pg_advisory_lock(hashtext($1))', [APP_ROLE_LOCK_KEY])
    return sql
  } catch {
    await sql.end({ timeout: 5 }).catch(() => {})
    return null
  }
}

export interface RoleGrantsLockOptions {
  /** 目标库（owner 凭据）。维护库连不上时的退路锁空间。 */
  databaseUrl: string
  /** 维护库连接串（缺省由 `databaseUrl` 换库名推导）。 */
  maintenanceDatabaseUrl?: string | undefined
  log?: ((message: string) => void) | undefined
}

/**
 * 在**维护库**的 session 级 advisory lock 里跑一段（roles.sql 的两档都必须走它）。
 *
 * 为什么锁必须挂在维护库：advisory lock 是 per-database 的，挂在会被频繁 drop 的
 * 测试库上等于没串行化。维护库（默认 `postgres`）稳定且被所有 worker 与 `db:migrate`
 * 共用，才是真正共享的锁空间 —— 于是「测试建库」与「生产/本地 `db:migrate`」不会在同一
 * 时刻写同一行 `pg_authid`（历史上的 `XX000 tuple concurrently updated`）。
 *
 * 维护库连不上时退化为「在目标库上加锁」并 warn：仍能串行化同一个库上的多个进程，
 * 只是不与测试共享锁空间。两处都取不到锁时**照常执行**（grants-only 是 per-database 的
 * 安全操作，不该因为拿不到锁就让迁移整体失败），但会留下一条明显的 warn。
 */
export async function withRoleGrantsLock<T>(
  options: RoleGrantsLockOptions,
  run: () => Promise<T>,
): Promise<T> {
  const log = options.log ?? silent
  const candidates = [
    options.maintenanceDatabaseUrl ?? maintenanceDatabaseUrl(options.databaseUrl),
    options.databaseUrl,
  ]
  let lock: Sql | null = null
  let lockedOn: string | null = null
  for (const url of candidates) {
    lock = await tryAcquireRoleLock(url)
    if (lock !== null) {
      lockedOn = url
      break
    }
  }
  if (lock === null) {
    log(
      '[migrate] warn: 维护库与目标库都取不到 advisory lock（' +
        `${ROLE_LOCK_STATEMENT_TIMEOUT_MS}ms 内未拿到）⇒ 继续执行但**未串行化**，` +
        '并发 worker 可能撞 XX000（不影响正确性，影响可诊断性）',
    )
    return run()
  }
  log(`[migrate] 已取维护库 advisory lock（${redactDatabaseUrl(lockedOn as string)}）`)
  try {
    return await run()
  } finally {
    await lock.unsafe('select pg_advisory_unlock(hashtext($1))', [APP_ROLE_LOCK_KEY]).catch(() => {
      /* 连接已断也会自动释放锁，这里只是尽快归还 */
    })
    await lock.end({ timeout: 5 })
  }
}

// ───────────────────── corum_app 口令探测与授权 ─────────────────────

/** 口令探测结论：`ok` 认证通过 / `invalid-password` 明确不匹配 / `unknown` 探不出结论。 */
export type AppRolePasswordProbe = 'ok' | 'invalid-password' | 'unknown'

/**
 * 用声明口令以 `corum_app` 身份真连一次，判断「cluster 里现有口令」是否已经是声明值。
 *
 * 为什么连**维护库**再连目标库：`GRANT CONNECT ON DATABASE` 是 roles.sql 在后半段才发的，
 * 所以**新测试库**上 `corum_app` 可能还没 CONNECT 权（SQLSTATE 42501/28000），那与
 * 「口令不对」是两件事。先探维护库（早就有 CONNECT 权）就能把两者分开。
 */
export async function probeAppRolePassword(
  probeDatabaseUrls: readonly string[],
  appRolePassword: string,
): Promise<AppRolePasswordProbe> {
  let sawInvalidPassword = false
  for (const url of probeDatabaseUrls) {
    const appUrl = withCredentials(url, APP_ROLE_NAME, appRolePassword)
    const sql = postgres(appUrl, {
      max: 1,
      connect_timeout: 10,
      idle_timeout: 1,
      onnotice: () => {},
    })
    try {
      await sql`select 1 as ok`
      return 'ok'
    } catch (error) {
      const code = sqlStateOf(error)
      // 28P01 invalid_password / 28000 invalid_authorization_specification
      // = 口令或角色不匹配（角色不存在时 PG 回的就是 28P01）
      if (code === '28P01' || code === '28000') sawInvalidPassword = true
    } finally {
      await sql.end({ timeout: 2 }).catch(() => {})
    }
  }
  return sawInvalidPassword ? 'invalid-password' : 'unknown'
}

async function execRolesSql(
  databaseUrl: string,
  appRolePassword: string,
  includeRoleDefinition: boolean,
): Promise<void> {
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => {} })
  try {
    // 多语句脚本 ⇒ unsafe（无参数、simple query 协议），与 `pnpm db:migrate` 完全一致
    await sql.unsafe(renderRolesSql(appRolePassword, { includeRoleDefinition }))
  } finally {
    await sql.end({ timeout: 5 })
  }
}

export interface ApplyAppRoleGrantsOptions {
  /** 目标库（owner 凭据）。 */
  databaseUrl: string
  /** corum_app 的声明口令（`DATABASE_APP_PASSWORD`）。 */
  appRolePassword: string
  /** 维护库连接串（锁空间；缺省由 `databaseUrl` 推导）。 */
  maintenanceDatabaseUrl?: string | undefined
  /** 认证探测目标（缺省 `[维护库, 目标库]`；按顺序试，任一成功即算认证通过）。 */
  probeDatabaseUrls?: readonly string[] | undefined
  log?: ((message: string) => void) | undefined
}

/**
 * 把 `corum_app` 的授权收敛到目标库（roles.sql 的可选两档 —— 见文件头）。
 *
 * 返回实际执行的档位：`grants-only`（没碰 cluster 口令）或 `roles-sql`（完整执行，
 * 含 `ALTER/CREATE ROLE … PASSWORD`）。
 */
export async function applyAppRoleGrants(
  options: ApplyAppRoleGrantsOptions,
): Promise<AppRoleGrantMode> {
  const log = options.log ?? silent
  const maintenanceUrl =
    options.maintenanceDatabaseUrl ?? maintenanceDatabaseUrl(options.databaseUrl)
  const probeUrls = options.probeDatabaseUrls ?? [maintenanceUrl, options.databaseUrl]

  return withRoleGrantsLock(
    {
      databaseUrl: options.databaseUrl,
      maintenanceDatabaseUrl: maintenanceUrl,
      log,
    },
    async (): Promise<AppRoleGrantMode> => {
      const probe = await probeAppRolePassword(probeUrls, options.appRolePassword)
      if (probe === 'invalid-password') {
        log(
          '[migrate] warn: 用 DATABASE_APP_PASSWORD 以 corum_app 连接失败（口令与 cluster 角色不一致）' +
            ' ⇒ 执行完整 roles.sql 收敛口令（**口令值不打印**）',
        )
        await execRolesSql(options.databaseUrl, options.appRolePassword, true)
        return 'roles-sql'
      }
      if (probe === 'unknown') {
        log(
          '[migrate] warn: 无法验证 corum_app 口令（连通性/权限不明）⇒ 不执行 ALTER/CREATE ROLE，' +
            '只做 per-database 授权（避免误改 cluster 口令）',
        )
      }
      try {
        await execRolesSql(options.databaseUrl, options.appRolePassword, false)
        return 'grants-only'
      } catch (error) {
        // 42704 undefined_object = 角色不存在：这时只有完整 roles.sql 能救
        if (sqlStateOf(error) === '42704') {
          log('[migrate] warn: corum_app 角色不存在（42704）⇒ 执行完整 roles.sql 建角色')
          await execRolesSql(options.databaseUrl, options.appRolePassword, true)
          return 'roles-sql'
        }
        throw error
      }
    },
  )
}

// ───────────────────────── 迁移主流程 ─────────────────────────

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
    let appRoleMode: AppRoleGrantMode | null = null
    if (options.appRolePassword !== undefined && options.appRolePassword !== '') {
      appRoleMode = await applyAppRoleGrants({
        databaseUrl: options.databaseUrl,
        appRolePassword: options.appRolePassword,
        maintenanceDatabaseUrl: maintenanceDatabaseUrl(
          options.databaseUrl,
          options.maintenanceDatabase ?? DEFAULT_MAINTENANCE_DB,
        ),
        log,
      })
      roleEnsured = true
      log(
        `[migrate] corum_app 角色与授权已收敛（模式=${appRoleMode}；audit_logs 仅 SELECT/INSERT）`,
      )
    } else {
      log('[migrate] 跳过 roles.sql（未提供 DATABASE_APP_PASSWORD）')
    }

    return { newlyApplied: Math.max(0, after - before), total: after, roleEnsured, appRoleMode }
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
    maintenanceDatabase: process.env.DATABASE_MAINTENANCE_DB ?? DEFAULT_MAINTENANCE_DB,
    log: (message) => process.stdout.write(`${message}\n`),
  })
    .then((result) => {
      process.stdout.write(
        `[migrate] 完成：总计 ${result.total} 条迁移，角色授权=${
          result.roleEnsured ? `已收敛（${String(result.appRoleMode)}）` : '未执行'
        }\n`,
      )
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? (error.message ?? String(error)) : String(error)
      process.stderr.write(`[migrate] 失败：${message}\n`)
      process.exitCode = 1
    })
}