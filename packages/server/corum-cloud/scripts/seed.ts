import { bootstrapConfig } from '../src/config.js'
import { createOwnerDb, redactDatabaseUrl } from '../src/db/client.js'
import {
  DEFAULT_ADMIN_EMAIL,
  SEED_ROLES,
  seedUsers,
  type PasswordSource,
  type SeedRole,
} from '../src/db/seed.js'

/**
 * `pnpm seed` —— 三角色种子 CLI（E-8b）。
 *
 *   pnpm seed                                # admin + publisher + consumer（dev）
 *   pnpm seed --roles=admin                  # 只造 admin（**生产种子用这一条**）
 *   pnpm seed --roles=admin --email=x@y.z    # 覆盖 admin 邮箱
 *   SEED_PASSWORD=<注入值> pnpm seed          # 三个账号统一密码（**不进 shell 历史/ps**）
 *
 * 密码优先级（2026-11-26 改为 **env 优先**）：`SEED_PASSWORD` > `--password` >
 * `SEED_ADMIN_PASSWORD`（仅 admin）> 现场随机。
 * 为什么 env 优先于命令行：`--password=…` 会进 shell 历史、也会出现在
 * `ps` / 进程列表（同一台机器的其他用户可见），env 至少不落 shell 历史。
 * 随机生成的密码**只回显一次**到 stdout；注入的密码**从不回显**（输出里 grep 不到）。
 * **重跑且未注入密码 ⇒ 保留库里已有口令**（不静默轮换），只有显式注入才更新。
 */

interface ParsedArgs {
  roles: SeedRole[]
  password?: string
  adminEmail?: string
  help: boolean
}

const USAGE = `用法：pnpm --filter @corum/corum-cloud seed [选项]

  --roles=<a[,b]>   要创建的角色（admin|publisher|consumer），缺省三个全造
                    生产种子请用 --roles=admin
  --email=<邮箱>    覆盖 admin 默认邮箱（默认 ${DEFAULT_ADMIN_EMAIL}）
  -h, --help        显示本帮助

注入密码请用环境变量（**优先于命令行**，因为 --password=… 会进 shell 历史与 ps 列表）：
  SEED_PASSWORD        三个账号统一密码
  SEED_ADMIN_PASSWORD  只给 admin（其余角色走随机）

密码来源优先级：SEED_PASSWORD > --password > SEED_ADMIN_PASSWORD（仅 admin）> 现场随机生成。
未注入时随机密码只回显一次，不写盘、不入库、不进日志。
**重跑且未注入密码时会保留库里已有的口令**（不会静默换掉），只有显式注入才更新哈希。`

function parseRoles(raw: string): SeedRole[] {
  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
  if (parts.length === 0) throw new Error('--roles= 不能为空')
  const out: SeedRole[] = []
  for (const part of parts) {
    if (!SEED_ROLES.includes(part as SeedRole)) {
      throw new Error(`未知角色：${part}（可选：${SEED_ROLES.join('|')}）`)
    }
    if (!out.includes(part as SeedRole)) out.push(part as SeedRole)
  }
  return out
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = { roles: [...SEED_ROLES], help: false }
  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      parsed.help = true
    } else if (arg.startsWith('--roles=')) {
      parsed.roles = parseRoles(arg.slice('--roles='.length))
    } else if (arg.startsWith('--password=')) {
      parsed.password = arg.slice('--password='.length)
    } else if (arg.startsWith('--email=')) {
      parsed.adminEmail = arg.slice('--email='.length)
    } else {
      throw new Error(`无法识别的参数：${arg}（见 --help）`)
    }
  }
  return parsed
}

function describePasswordSource(source: PasswordSource): string {
  switch (source) {
    case 'cli':
      return '已注入(--password)'
    case 'env:SEED_PASSWORD':
      return '已注入(SEED_PASSWORD)'
    case 'env:SEED_ADMIN_PASSWORD':
      return '已注入(SEED_ADMIN_PASSWORD)'
    case 'random':
      return '随机生成(仅回显一次)'
    case 'kept:existing':
      return '保留库中已有口令(未注入，不轮换)'
  }
}

/**
 * 失败输出的**安全摘要**（SEC 线：stderr 也不许带出秘密）。
 *
 * 为什么不能直接 `error.message`：drizzle 的查询错误是
 * `Failed query: insert into "users" (…) values (…)\nparams: <argon2id hash>,<email>,…`
 * —— **params 里就有 `password_hash` 与邮箱明文**。CLI 的 stderr 会进 CI 日志、工单粘贴、
 * 截图，等于把口令的派生串外发。于是这里只保留：
 *   ① 错误类型名；② 首行摘要（砍掉 `params:` 之后的一切）；③ 底层 cause 的首行摘要
 *      （PostgreSQL 的 SQLSTATE 文案；23505 / 54000 这类根因才不会丢）；④ 兜底把任何
 *      argon2 串打码。整段还限长 200 字符，避免把 SQL 文本整条搬出来。
 */
export function safeErrorMessage(error: unknown): string {
  const name = error instanceof Error ? error.name : 'Error'

  const summarize = (raw: string): string => {
    // ① `\nparams: …` 之后是参数值（哈希/邮箱/明文口令），一律截掉
    const beforeParams = raw.split('\nparams:')[0] ?? ''
    // ② 只取首行（SQL 原文不整段外发）
    const firstLine = (beforeParams.split('\n')[0] ?? '').trim()
    // ③ 兜底：任何 argon2 派生串打码（万一它出现在首行）
    return firstLine.replace(/\$argon2[a-z0-9]*\$[^\s]*/giu, '[redacted-hash]').slice(0, 200)
  }

  const head = summarize(error instanceof Error ? error.message : String(error))
  // 底层根因（drizzle 只把它塞在 cause 里）：逐层取**最后一层**的首行摘要
  let causeHead = ''
  let cursor: unknown = error instanceof Error ? error.cause : undefined
  for (let depth = 0; depth < 4 && cursor !== undefined && cursor !== null; depth += 1) {
    if (typeof cursor === 'object' && 'message' in cursor) {
      causeHead = summarize(String((cursor as { message: unknown }).message))
    }
    cursor = typeof cursor === 'object' ? (cursor as { cause?: unknown }).cause : undefined
  }
  if (causeHead === '' || causeHead === head) return `${name}：${head}`
  return `${name}：${head}（原因：${causeHead}）`
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write(`${USAGE}\n`)
    return
  }

  const config = bootstrapConfig()
  const envPassword = process.env.SEED_PASSWORD
  const envAdminPassword = process.env.SEED_ADMIN_PASSWORD
  // **env 优先于命令行**：`--password=…` 会进 shell 历史与 ps 列表，env 不落 shell 历史
  const injectedPassword =
    envPassword !== undefined && envPassword !== ''
      ? envPassword
      : (args.password as string | undefined)
  const injectedAdminPassword =
    envAdminPassword !== undefined && envAdminPassword !== '' ? envAdminPassword : undefined
  let passwordSource: PasswordSource | undefined
  if (envPassword !== undefined && envPassword !== '') passwordSource = 'env:SEED_PASSWORD'
  else if (args.password !== undefined) passwordSource = 'cli'

  const handle = createOwnerDb(config, { max: 1 })
  try {
    process.stdout.write(`[seed] 目标库：${redactDatabaseUrl(config.databaseUrl)}\n`)
    process.stdout.write(`[seed] 角色：${args.roles.join(', ')}\n`)

    const result = await seedUsers({
      db: handle.db,
      roles: args.roles,
      password: injectedPassword,
      adminPassword: injectedPassword === undefined ? injectedAdminPassword : undefined,
      ...(args.adminEmail === undefined ? {} : { adminEmail: args.adminEmail }),
      ...(passwordSource === undefined ? {} : { passwordSource }),
    })

    for (const entry of result.users) {
      const publisher = entry.publisherName ?? '(none)'
      process.stdout.write(
        `[seed] ${entry.action} ${entry.role} email=${entry.email} role=${
          entry.role === 'admin' ? 'admin' : 'user'
        } publisherName=${publisher} emailVerifiedAt=已预置 password=${describePasswordSource(entry.passwordSource)}\n`,
      )
    }

    const randomOnes = result.users.filter((entry) => entry.generatedPassword !== undefined)
    if (randomOnes.length > 0) {
      process.stdout.write(
        '[seed] ⚠ 以下密码为本次随机生成，只回显一次（不写盘、不入库、不进日志）：\n',
      )
      for (const entry of randomOnes) {
        process.stdout.write(`[seed]   ${entry.role}: ${entry.generatedPassword ?? ''}\n`)
      }
    }

    process.stdout.write(
      `[seed] 完成：created=${result.createdCount} updated=${result.updatedCount} total=${result.users.length}\n`,
    )
  } finally {
    await handle.close()
  }
}

main().catch((error: unknown) => {
  // **安全摘要**：不打印 `error.message` 原文（drizzle 的 message 里带 `params:`，
  // 而 params 含 password_hash 与邮箱明文）。见 `safeErrorMessage()`。
  process.stderr.write(`[seed] 失败：${safeErrorMessage(error)}\n`)
  process.exitCode = 1
})