import { generateKeyPairSync, randomBytes } from 'node:crypto'

import postgres, { type Sql } from 'postgres'
import { afterAll, beforeAll, expect } from 'vitest'

import {
  MIGRATIONS_DIR,
  loadConfig,
  loadEnvFiles,
  type AppConfig,
} from '../../src/config.js'
import { createDb, redactDatabaseUrl, type CorumCloudDb } from '../../src/db/client.js'
import { renderRolesSql, runMigrations } from '../../src/db/migrate.js'
import { resetDatabase } from '../../src/db/reset.js'

/**
 * 隔离测试数据库（VF-1 ①②）。
 *
 * ## 隔离粒度 = **每 worker / 每次调用一个独立 database**（不是 schema）
 *
 * 这不是偏好，是现有迁移链的硬约束（实测，非推测）：
 *   · `drizzle/0001_init.sql:24-32` 的 9 个枚举是 `CREATE TYPE "public"."…"`，
 *   · 18 条外键是 `REFERENCES "public"."users"(…)`（如 `:214-216`）。
 * 于是「同一个库里换 search_path」的方案**不可能**成立：第二次迁移会撞
 * `type "user_role" already exists`，而且外键会把测试表指回 dev 的 `public.users`——
 * 比不隔离更危险（测试数据写进 dev 表）。所以隔离必须发生在**库**这一层：
 * 每个测试库有自己的 `public`、自己的扩展、自己的触发器，迁移链原文一字不改地跑一遍。
 *
 * 代价：每个测试文件一次「建库 + 跑迁移」（本机 ≈ 0.3–0.6 s）。收益：并行绝对安全、
 * 跑完整库 drop（连 schema 带数据一起消失，不需要 TRUNCATE 清单）。
 *
 * ## 三条不会污染 dev 的保证
 *  1. **不碰** `DATABASE_URL` 指向的那个库：建库走维护库（默认 `postgres`），
 *     所有 DDL/DML 只发生在 `corum_test_*` 上；名字里嵌 `pid` 便于收敛孤儿库。
 *  2. 建完库立刻断言 `current_database()` 等于新库名、且 `public.users` 为空 ——
 *     万一连错库（比如维护库被配成了 dev 库），这里**当场炸**，不会静默往 dev 里灌数据。
 *  3. `db:reset` 用的同一个 `resetDatabase()` 可把单个测试库清回空壳（`reset()`）。
 *
 * ## `corum_app`（cluster 级角色）怎么办
 *
 * `src/db/roles.sql` 里 `CREATE ROLE` / `ALTER ROLE` 是 **cluster 级**、`GRANT … ON SCHEMA public`
 * 与 `ALTER DEFAULT PRIVILEGES` 是 **per-database**，且它用 `current_database()` 发
 * `GRANT CONNECT`。所以在一个**新库**里执行 roles.sql 是安全的：只影响这个测试库，
 * 唯一跨库效果是把 cluster 角色口令「重新收敛到声明值」。
 *  - 因此**只有** `DATABASE_APP_PASSWORD` 存在时才跑 roles.sql（口令即声明值，收敛 = 幂等 no-op）；
 *  - **绝不**给测试库随机生成 `corum_app` 口令 —— 那会把 cluster 角色口令改掉，
 *    等于打断正在跑的 dev 服务（`DATABASE_URL_APP` 立刻失效）；
 *  - 没给 `DATABASE_APP_PASSWORD` 时不跑 roles.sql，`appUrl` 回落 owner
 *    （与 `src/config.ts:308` 的 `databaseUrlApp || databaseUrl` 口径一致），
 *    `appRoleEnabled === false` 可被用例断言。
 *
 * ## 审计表（`audit_logs` 只增不改）
 * 触发器与 `REVOKE` 都在**每个测试库内**各自一份（`drizzle/0001_init.sql` 底部手写段），
 * 不复用 dev 的对象、也不会互相冲突；以 owner 连接写 `audit_logs` 的 UPDATE 会被触发器拒，
 * 这正是 `test/base.spec.ts` 断言的结构。
 *
 * ## 失败姿态
 * 没 `DATABASE_URL` ⇒ **抛 `TestDatabaseConfigError`**（fail-loud，指名缺哪个键、怎么补），
 * 任何情况下都**不 skip**：静默跳过的测试基座等于没有测试。
 */

/** 测试库名前缀（`sweepOrphanTestDatabases` / 自测断言都依赖它）。 */
export const TEST_DB_PREFIX = 'corum_test'

/** 建/删库时连的维护库（`DATABASE_URL` 指向的库之外的那个）。 */
export const DEFAULT_MAINTENANCE_DB = 'postgres'

/** 缺 `DATABASE_URL` 等基座前置条件时的错误（**不是**测试失败，是基座配置失败）。 */
export class TestDatabaseConfigError extends Error {
  readonly missingKeys: readonly string[]

  constructor(message: string, missingKeys: readonly string[] = []) {
    super(message)
    this.name = 'TestDatabaseConfigError'
    this.missingKeys = missingKeys
  }
}

export interface TestEnv {
  /** owner 连接串（`DATABASE_URL`），**只**作为模板与「跑迁移的角色」使用。 */
  readonly databaseUrl: string
  /** `corum_app` 的口令；缺省 ⇒ 不跑 roles.sql、appUrl 回落 owner。 */
  readonly appRolePassword: string | undefined
  /** 建/删库连的维护库名。 */
  readonly maintenanceDatabase: string
}

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim() === ''
}

/**
 * 读测试环境（fail-loud）。
 *
 * `.env.local` / `.env` 会先加载（与 `pnpm dev` 同一份，幂等、不覆盖真实 env），
 * 于是本机只要 dev 栈起着就**零配置**可跑；CI 直接注入 `DATABASE_URL` 即可。
 */
export function loadTestEnv(env: NodeJS.ProcessEnv = process.env): TestEnv {
  loadEnvFiles()
  const databaseUrl = env.DATABASE_URL
  if (isBlank(databaseUrl)) {
    throw new TestDatabaseConfigError(
      [
        '测试基座缺少必需环境变量：DATABASE_URL',
        '（只报键名，不打印值。）测试库是被真实创建/迁移/删除的真 PostgreSQL 库，',
        '所以没有它**不能**跳过 —— 请在 .env.local 里补齐，或按 README 起本地栈',
        '（docker compose up -d ⇒ 127.0.0.1:5433），或直接注入 DATABASE_URL。',
      ].join('\n'),
      ['DATABASE_URL'],
    )
  }
  const maintenance = env.TEST_DATABASE_MAINTENANCE_DB
  return {
    databaseUrl: databaseUrl as string,
    appRolePassword: isBlank(env.DATABASE_APP_PASSWORD)
      ? undefined
      : (env.DATABASE_APP_PASSWORD as string),
    maintenanceDatabase: isBlank(maintenance)
      ? DEFAULT_MAINTENANCE_DB
      : (maintenance as string).trim(),
  }
}

/** `postgresql://u:p@h:port/db` ⇒ 同凭据、换库名（保持查询串）。 */
export function withDatabaseName(url: string, database: string): string {
  const parsed = new URL(url)
  parsed.pathname = `/${database}`
  return parsed.toString()
}

/** 标识符转义（库名由本文件生成，仍然一律引号化 —— 不拼裸串）。 */
function quoteIdent(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`
}

let databaseSequence = 0

/**
 * 新库名：`corum_test_p<pid>_<seq>_<rand>`。
 * 嵌 `pid` 是为了让 `sweepOrphanTestDatabases()` 能判定「这个库的主人还活着吗」。
 */
export function makeTestDatabaseName(): string {
  databaseSequence += 1
  const salt = randomBytes(4).toString('hex')
  return `${TEST_DB_PREFIX}_p${process.pid}_${databaseSequence}_${salt}`
}

/** 从库名解析出主人 pid（不是本基座造的库 ⇒ `null`）。 */
export function parseTestDatabaseOwnerPid(name: string): number | null {
  const matched = /^corum_test_p(\d+)_\d+_[0-9a-f]+$/.exec(name)
  if (matched === null) return null
  const pid = Number(matched[1])
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

/** 进程还活着吗（跨平台：`EPERM` 说明进程存在但没权限发信号）。 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function adminSql(url: string): Sql {
  return postgres(url, { max: 1, connect_timeout: 10, onnotice: () => {} })
}

async function createDatabase(env: TestEnv, name: string): Promise<void> {
  const admin = adminSql(withDatabaseName(env.databaseUrl, env.maintenanceDatabase))
  try {
    // `TEMPLATE template0`：不从可能被改过的 template1 继承任何东西，保证每次都是空壳
    await admin.unsafe(`CREATE DATABASE ${quoteIdent(name)} TEMPLATE template0`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new TestDatabaseConfigError(
      [
        `创建隔离测试库 ${name} 失败：${message}`,
        `维护库：${redactDatabaseUrl(withDatabaseName(env.databaseUrl, env.maintenanceDatabase))}`,
        '基座前提：DATABASE_URL 的角色需要 CREATEDB 权限（dev 的 `corum` 角色有），',
        '且维护库必须存在（可用 TEST_DATABASE_MAINTENANCE_DB 指定）。',
      ].join('\n'),
    )
  } finally {
    await admin.end({ timeout: 5 })
  }
}

/** advisory lock 的 key（维护库内的名字，跨进程共享；改名字 = 换锁）。 */
const APP_ROLE_LOCK_KEY = 'corum_cloud_test_roles'

/**
 * 在**一个测试库**里执行 `src/db/roles.sql`（corum_app 授权），并用维护库的
 * session 级 advisory lock 串行化 —— 因为 `ALTER ROLE corum_app … PASSWORD` 是
 * **cluster 级**写操作：两个 worker 并排跑会撞 `XX000 tuple concurrently updated`（实测）。
 *
 * 为什么 lock 挂在**维护库**上：PostgreSQL 的 advisory lock 是 per-database 的，
 * 挂在会频繁 drop 的测试库上等于没串行化；维护库（默认 `postgres`）稳定且被所有
 * worker 共用，才是真正共享的锁空间。
 */
async function applyAppRoleGrants(
  env: TestEnv,
  databaseUrl: string,
  appRolePassword: string,
  log?: ((message: string) => void) | undefined,
): Promise<void> {
  const admin = adminSql(withDatabaseName(env.databaseUrl, env.maintenanceDatabase))
  try {
    await admin.unsafe('select pg_advisory_lock(hashtext($1))', [APP_ROLE_LOCK_KEY])
    const target = postgres(databaseUrl, { max: 1, connect_timeout: 10, onnotice: () => {} })
    try {
      // 多语句脚本 ⇒ unsafe（无参数、simple query 协议），与 `pnpm db:migrate` 完全一致
      await target.unsafe(renderRolesSql(appRolePassword))
      log?.('[migrate] corum_app 授权已收敛（audit_logs 仅 SELECT/INSERT；advisory lock 串行）')
    } finally {
      await target.end({ timeout: 5 })
    }
  } finally {
    await admin
      .unsafe('select pg_advisory_unlock(hashtext($1))', [APP_ROLE_LOCK_KEY])
      .catch(() => {
        /* 连接已断也会自动释放锁，这里只是尽快归还 */
      })
    await admin.end({ timeout: 5 })
  }
}

async function dropDatabase(env: TestEnv, name: string): Promise<void> {
  const admin = adminSql(withDatabaseName(env.databaseUrl, env.maintenanceDatabase))
  try {
    // PG 13+ 的 FORCE：还有连接的库也能删（测试进程被 kill 时的残留连接不再挡路）
    await admin.unsafe(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`)
  } finally {
    await admin.end({ timeout: 5 })
  }
}

/** 列出集群里所有 `corum_test_*` 库（自测用：断言「跑完无残留」）。 */
export async function listTestDatabases(env: TestEnv = loadTestEnv()): Promise<string[]> {
  const admin = adminSql(withDatabaseName(env.databaseUrl, env.maintenanceDatabase))
  try {
    const rows = await admin.unsafe<Array<{ datname: string }>>(
      'select datname from pg_database where datname like $1 order by datname',
      [`${TEST_DB_PREFIX}%`],
    )
    return rows.map((row) => row.datname)
  } finally {
    await admin.end({ timeout: 5 })
  }
}

export interface SweepResult {
  readonly dropped: string[]
  readonly kept: string[]
}

/**
 * 收敛孤儿测试库：主人进程已经不在了的 `corum_test_p<pid>_*` 一律 drop。
 *
 * 并行安全：**只**动「pid 不存活」的库，所以不会误删别的 worker 正在用的库；
 * 本进程的库永远保留（`kept`）。进程被 Ctrl-C / OOM 打断后的残留用它清，
 * 不必手工 `dropdb`（也不需要记得库名）。
 */
export async function sweepOrphanTestDatabases(
  options: { env?: TestEnv; dryRun?: boolean } = {},
): Promise<SweepResult> {
  const env = options.env ?? loadTestEnv()
  const names = await listTestDatabases(env)
  const dropped: string[] = []
  const kept: string[] = []
  for (const name of names) {
    const pid = parseTestDatabaseOwnerPid(name)
    if (pid === null || pid === process.pid || isProcessAlive(pid)) {
      kept.push(name)
      continue
    }
    if (options.dryRun !== true) await dropDatabase(env, name)
    dropped.push(name)
  }
  return { dropped, kept }
}

export interface TestDatabaseOptions {
  /** 额外环境变量（只影响本测试库的 config，不影响 DATABASE_URL 的选取）。 */
  env?: NodeJS.ProcessEnv | undefined
  /**
   * 显式库名（**仅调试与基座自测用**：并行下切勿用固定名）。
   * 自测靠它造一个「名字里嵌着已死 pid」的孤儿库，验证 `sweepOrphanTestDatabases()` 真会删。
   */
  databaseName?: string | undefined
  /** 迁移目录覆盖（漂移守卫用；缺省 `<pkg>/drizzle`）。 */
  migrationsFolder?: string | undefined
  /** 迁移日志回调（默认丢弃；排查时传 `console.log`）。 */
  log?: ((message: string) => void) | undefined
  /** 建库后是否跑迁移（默认 true；纯连接用例可关）。 */
  migrate?: boolean | undefined
}

export interface TestDatabase {
  /** 本次独一无二的库名（`corum_test_p<pid>_<seq>_<rand>`）。 */
  readonly name: string
  /** owner 连接串（指向本测试库）。 */
  readonly ownerUrl: string
  /** 业务连接串：`corum_app` 或（无口令时）回落到 owner。 */
  readonly appUrl: string
  /** roles.sql 是否在这个库里执行过 ⇒ `appUrl` 是否真的是 `corum_app`。 */
  readonly appRoleEnabled: boolean
  /** 解析好的 `AppConfig`：`databaseUrl`/`databaseUrlApp` 都指向本测试库。 */
  readonly config: AppConfig
  readonly sql: Sql
  readonly db: CorumCloudDb
  /** 把本库清回「刚迁移完」的空壳（drop schema public+drizzle 后重跑迁移）。 */
  reset(): Promise<void>
  /** 关连接池 + drop database（幂等；`KEEP_TEST_DATABASES=1` 时只关连接）。 */
  dispose(): Promise<void>
}

/**
 * 组装测试用 `AppConfig`：真实 env + 测试库连接串；**JWT 密钥缺失时补一对临时 Ed25519**
 * （只有 `src/config.ts` 强制要求的那些键，值不落盘、不进日志）。
 * 这样「只要有 DATABASE_URL 就能跑」，CI 与本机同一套代码路径。
 */
function buildTestConfig(env: NodeJS.ProcessEnv, ownerUrl: string, appUrl: string): AppConfig {
  const base: NodeJS.ProcessEnv = { ...env, DATABASE_URL: ownerUrl, DATABASE_URL_APP: appUrl }
  base.NODE_ENV = 'test'
  // 测试默认静音（否则每个 inject 都往 stdout 打一条 pino JSON，把失败现场冲散）。
  // 要看日志：`TEST_LOG_LEVEL=info pnpm test`（不读 .env.local 的 LOG_LEVEL —— 那是 dev 的口径）。
  base.LOG_LEVEL = isBlank(base.TEST_LOG_LEVEL) ? 'silent' : (base.TEST_LOG_LEVEL as string)
  if (isBlank(base.JWT_PRIVATE_KEY) || isBlank(base.JWT_PUBLIC_KEY)) {
    const pair = generateKeyPairSync('ed25519')
    base.JWT_PRIVATE_KEY = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    base.JWT_PUBLIC_KEY = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  }
  if (isBlank(base.JWT_KEY_ID)) base.JWT_KEY_ID = 'corum-test-key'
  if (isBlank(base.JWT_ISSUER)) base.JWT_ISSUER = 'corum-test'
  if (isBlank(base.JWT_AUDIENCE)) base.JWT_AUDIENCE = 'corum-test'
  if (isBlank(base.IP_HASH_SALT)) base.IP_HASH_SALT = randomBytes(32).toString('hex')
  return loadConfig(base)
}

async function assertIsolated(database: TestDatabase): Promise<void> {
  const [info] = await database.sql.unsafe<Array<{ db: string; n: number }>>(
    'select current_database() as db, (select count(*)::int from public.users) as n',
  )
  if (info === undefined) {
    throw new TestDatabaseConfigError(`测试库 ${database.name} 建好后读不到自己的元信息`)
  }
  if (info.db !== database.name) {
    throw new TestDatabaseConfigError(
      `测试库连接串指向了 ${info.db}，而不是新建的 ${database.name} —— 拒绝继续（防止污染其它库）`,
    )
  }
  if (info.n !== 0) {
    throw new TestDatabaseConfigError(
      `新建的测试库 ${database.name} 里 public.users 已有 ${info.n} 行 —— 拒绝继续（应当是从 template0 建出的空库）`,
    )
  }
}

/**
 * 建一个隔离测试库并跑迁移（手动版，`useTestDatabase()` 是它的 vitest 包装）。
 *
 * 调用方负责 `dispose()`；忘记调用时会留下一个 `corum_test_p<pid>_*`，
 * 由 `sweepOrphanTestDatabases()` 在本进程退出后收敛。
 */
export async function createTestDatabase(
  options: TestDatabaseOptions = {},
): Promise<TestDatabase> {
  // 先加载 `.env.local`/`.env`，**再**快照 env —— 反过来的话快照里没有 DATABASE_URL
  // （dotenv 的写入发生在 loadTestEnv 内部，晚于参数求值）
  loadEnvFiles()
  const env = loadTestEnv({ ...(options.env ?? process.env) })
  const name = options.databaseName ?? makeTestDatabaseName()
  const ownerUrl = withDatabaseName(env.databaseUrl, name)
  const appRoleEnabled = env.appRolePassword !== undefined
  const appUrl = appRoleEnabled
    ? withDatabaseName(
        // 只换用户名与口令，其余（host/port/ssl）沿用 owner 串
        replaceCredentials(ownerUrl, 'corum_app', env.appRolePassword as string),
        name,
      )
    : ownerUrl

  await createDatabase(env, name)

  const log = options.log
  try {
    if (options.migrate !== false) {
      // ① 纯 schema 迁移：每个库各自跑 drizzle journal，天然并行安全（没有跨库共享对象）
      await runMigrations({
        databaseUrl: ownerUrl,
        // 刻意先不给口令：roles.sql 留到 ② 单独跑（它含 cluster 级 ALTER ROLE，见下）
        appRolePassword: undefined,
        migrationsFolder: options.migrationsFolder ?? MIGRATIONS_DIR,
        log,
      })
      // ② corum_app 授权：`GRANT` 是 per-database（安全），但 `ALTER ROLE corum_app`
      //    是 **cluster 级**且会写 pg_authid 行 —— 两个 worker 同时跑会直接
      //    `tuple concurrently updated`（XX000，实测）。所以这一步必须**串行**：
      //    用维护库上的 session 级 advisory lock 做跨进程互斥（advisory lock 是
      //    per-database 的，只有落在同一个共享库上才跨 worker 生效）。
      if (appRoleEnabled) {
        await applyAppRoleGrants(env, ownerUrl, env.appRolePassword as string, log)
      }
    }
  } catch (error) {
    await dropDatabase(env, name).catch(() => {})
    throw error
  }

  const handle = createDb(ownerUrl, { max: 4 })
  let disposed = false
  const database: TestDatabase = {
    name,
    ownerUrl,
    appUrl,
    appRoleEnabled,
    config: buildTestConfig(options.env ?? process.env, ownerUrl, appUrl),
    sql: handle.sql,
    db: handle.db,
    async reset(): Promise<void> {
      // 复用 `db:reset` 的同一实现，但 roles.sql 那段仍走串行化路径（同建库时的理由）
      await resetDatabase({
        databaseUrl: ownerUrl,
        appRolePassword: undefined,
        log,
      })
      if (appRoleEnabled) {
        await applyAppRoleGrants(env, ownerUrl, env.appRolePassword as string, log)
      }
    },
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      await handle.close().catch(() => {})
      if (process.env.KEEP_TEST_DATABASES === '1') return
      await dropDatabase(env, name).catch((error: unknown) => {
        // 清不掉不该让已经通过的用例变红；残留由 sweep 收敛
        const message = error instanceof Error ? error.message : String(error)
        process.stderr.write(`[test-db] 删除测试库 ${name} 失败：${message}\n`)
      })
    },
  }

  try {
    // 只有跑过迁移才断言「空库 + 连对库」；migrate:false 时 public.users 还不存在
    if (options.migrate !== false) await assertIsolated(database)
  } catch (error) {
    await database.dispose()
    throw error
  }
  return database
}

/** 把连接串里的 user/password 换掉（其余部分原样保留）。 */
function replaceCredentials(url: string, user: string, password: string): string {
  const parsed = new URL(url)
  parsed.username = user
  parsed.password = password
  return parsed.toString()
}

/**
 * vitest 包装：**自动**建库（`beforeAll`）+ **自动**清库（`afterAll`）。
 *
 * ```ts
 * const t = useTestDatabase()
 * it('...', async () => { await t.db.insert(users).values(...) })  // t.db 已就绪（同套件内）
 * ```
 *
 * 一个文件里调多次 = 多个互不相见的库（`test/base.spec.ts` 的并行不互见用例就靠它）。
 * `autoCleanup: false` 时由调用方 `await t.dispose()`（手动生命周期）。
 */
export interface TestDatabaseHookOptions extends TestDatabaseOptions {
  /** 是否注册 beforeAll/afterAll（默认 true）。 */
  autoCleanup?: boolean | undefined
}

export interface TestDatabaseHandle {
  /** 就绪后才有值；`beforeAll` 里 `await t.ready` 可提前拿到（幂等）。 */
  readonly ready: Promise<TestDatabase>
  readonly name: string
  readonly ownerUrl: string
  readonly appUrl: string
  readonly appRoleEnabled: boolean
  readonly config: AppConfig
  readonly sql: Sql
  readonly db: CorumCloudDb
  reset(): Promise<void>
  dispose(): Promise<void>
}

export function useTestDatabase(options: TestDatabaseHookOptions = {}): TestDatabaseHandle {
  const ready = createTestDatabase(options)
  const handle: TestDatabaseHandle = {
    ready,
    get name(): string {
      return assertReady(state).name
    },
    get ownerUrl(): string {
      return assertReady(state).ownerUrl
    },
    get appUrl(): string {
      return assertReady(state).appUrl
    },
    get appRoleEnabled(): boolean {
      return assertReady(state).appRoleEnabled
    },
    get config(): AppConfig {
      return assertReady(state).config
    },
    get sql(): Sql {
      return assertReady(state).sql
    },
    get db(): CorumCloudDb {
      return assertReady(state).db
    },
    async reset(): Promise<void> {
      await (await ready).reset()
    },
    async dispose(): Promise<void> {
      await (await ready.catch(() => null))?.dispose()
    },
  }
  // 立刻开始建库（与同文件的收集/其它 beforeAll 并行），失败时由 ready 抛出
  const state: { value: TestDatabase | null } = { value: null }
  void ready.then(
    (database) => {
      state.value = database
    },
    () => {
      /* 错误交给 ready 的消费方（beforeAll 或首个 getter） */
    },
  )
  function assertReady(current: { value: TestDatabase | null }): TestDatabase {
    if (current.value === null) {
      throw new TestDatabaseConfigError(
        '测试库尚未就绪：请在用例里 await t.ready，或先跑一次 beforeAll（useTestDatabase 默认已注册）',
      )
    }
    return current.value
  }

  if (options.autoCleanup !== false) {
    beforeAll(async () => {
      state.value = await ready
    })
    afterAll(async () => {
      await handle.dispose()
    })
  }

  return handle
}
/**
 * 断言一条 SQL 以指定 PostgreSQL **SQLSTATE** 失败（如 `23505` 唯一冲突 / `23514` CHECK /
 * `42501` 权限或触发器拒绝）。
 *
 * 为什么要有它：各域的关键不变量是**DB 级**的（CHECK / UNIQUE / FK / 审计触发器），
 * 用例必须证明「库真的会拒」，而不是只断言 Happy path。没炸 / 炸了别的码 ⇒ 当场红。
 */
export async function expectDbError(promise: Promise<unknown>, code: string): Promise<void> {
  let caught: unknown
  let succeeded = false
  try {
    await promise
    succeeded = true
  } catch (error) {
    caught = error
  }
  if (succeeded) {
    throw new Error(`期望 PostgreSQL 以 SQLSTATE ${code} 失败，但语句成功了（不变量没有生效）`)
  }
  expectSqlState(caught, code)
}

function expectSqlState(error: unknown, code: string): void {
  const actual = sqlStateOf(error)
  if (actual !== code) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`期望 SQLSTATE ${code}，实际是 ${String(actual)}：${message}`)
  }
  expect(actual).toBe(code)
}

/**
 * 从错误（含 `cause` 链）里找 PostgreSQL 的 SQLSTATE。
 *
 * 为什么要走 cause 链：drizzle 会把驱动错误包成 `DrizzleQueryError`（消息是
 * `Failed query: …`，`code` 在 `cause` 上）；只看最外层会一律读到 `undefined`。
 * 形态判据用「PostgreSQL SQLSTATE 恰好 5 位大写字母/数字」——`ENOENT` 这类
 * Node 错误码长度不符，不会被误认。
 */
function sqlStateOf(error: unknown): string | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 8 && current !== null && current !== undefined; depth += 1) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}
