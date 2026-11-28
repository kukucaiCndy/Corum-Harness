import { ConfigError, bootstrapConfig } from '../config.js'
import { createAppDb } from '../db/client.js'
import { createStorage } from '../storage/index.js'
import {
  JOB_DEFINITIONS,
  findJob,
  listJobNames,
  runJobOnce,
  type JobDefinition,
  type JobLogger,
  type JobRunOutcome,
} from './index.js'

/**
 * `pnpm --filter @corum/corum-cloud job:run <name> [--dry-run]`（BE-7① / AUTH-9④ 的判据）。
 *
 * 约定：
 *   · **stdout 只放结果**（人读一行 + 一行机器可读 JSON），日志一律走 **stderr**——
 *     这样 `job:run … --dry-run | jq` 或者 CI 抓 stdout 都不会被日志污染；
 *   · `--dry-run` 只读探测，打印「将处理 N 行」，**绝不改数据**（job 主体按 dryRun 分叉）；
 *   · 与调度器**同一套锁**：手动触发时若线上实例正持有该 job 锁，本进程记 `lock-skip`
 *     并以 **0** 退出（不是失败 —— 意味着别人正在做，且不会有两次并发执行）；
 *   · 退出码：0 成功（含 lock-skip）/ 1 执行出错 / 2 用法错或未知 job 名。
 */

const USAGE = [
  '用法：pnpm --filter @corum/corum-cloud job:run <job-name> [--dry-run]',
  '      pnpm --filter @corum/corum-cloud job:run --list',
  '',
  '退出码：0 成功（含 lock-skip）｜1 执行出错｜2 用法错 / 未知 job',
].join('\n')

interface CliOptions {
  readonly jobName: string | null
  readonly dryRun: boolean
  readonly list: boolean
  readonly help: boolean
}

class UsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UsageError'
  }
}

function parseArgs(argv: readonly string[]): CliOptions {
  let jobName: string | null = null
  let dryRun = false
  let list = false
  let help = false

  for (const arg of argv) {
    if (arg === '--dry-run' || arg === '-n') {
      dryRun = true
      continue
    }
    if (arg === '--list') {
      list = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      help = true
      continue
    }
    if (arg.startsWith('-')) throw new UsageError(`未知选项：${arg}`)
    if (jobName !== null) throw new UsageError(`只接受一个 job 名（多余的参数：${arg}）`)
    jobName = arg
  }

  return { jobName, dryRun, list, help }
}

/**
 * 日志走 stderr：固定字段 + JSON 行。
 * 脱敏口径：只打 job 名 / 行数 / 锁指纹 / 后端 pid / 时间 —— **不打连接串、不打任何表内容**。
 */
function createCliLogger(): JobLogger {
  const write = (
    level: 'info' | 'warn' | 'error',
    fields: Record<string, unknown>,
    message: string,
  ): void => {
    process.stderr.write(
      `${JSON.stringify({ level, time: new Date().toISOString(), message, ...fields })}\n`,
    )
  }
  return {
    info: (fields, message) => write('info', fields, message),
    warn: (fields, message) => write('warn', fields, message),
    error: (fields, message) => write('error', fields, message),
  }
}

function printList(jobs: readonly JobDefinition[]): void {
  const lines = jobs.map((job) =>
    JSON.stringify({ job: job.name, description: job.description, idempotency: job.idempotency }),
  )
  process.stdout.write(`${lines.join('\n')}\n`)
}

function formatHumanLine(outcome: JobRunOutcome): string {
  switch (outcome.status) {
    case 'dry-run':
      return `将处理 ${outcome.rows} 行（dry-run，未改数据）`
    case 'executed':
      return `已处理 ${outcome.rows} 行`
    case 'lock-skip':
      return 'lock-skip：另一实例正持有该 job 锁，本次未执行'
    case 'error':
      return `执行失败：${outcome.error ?? '未知错误'}`
  }
}

async function main(argv: readonly string[]): Promise<number> {
  let options: CliOptions
  try {
    options = parseArgs(argv)
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`[job:run] ${error.message}\n${USAGE}\n`)
      return 2
    }
    throw error
  }

  if (options.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (options.list) {
    printList(JOB_DEFINITIONS)
    return 0
  }
  if (options.jobName === null) {
    process.stderr.write(`[job:run] 缺少 job 名\n${USAGE}\n`)
    return 2
  }

  const job = findJob(options.jobName)
  if (job === undefined) {
    process.stderr.write(
      `[job:run] 未知 job：${options.jobName}\n可选：${listJobNames().join(' / ')}\n`,
    )
    return 2
  }

  const logger = createCliLogger()
  const config = bootstrapConfig()
  const handle = createAppDb(config)
  // 手工跑与调度器走同一份装配：`auth/purge-due` 要删对象存储里的头像
  // （不接这块 ⇒ 手工 `job:run` 会留下线上调度不会留的对象）。驱动按 `STORAGE_DRIVER` 装。
  const storage = createStorage(config)

  try {
    const outcome = await runJobOnce({
      sql: handle.sql,
      job,
      config,
      storage,
      logger,
      dryRun: options.dryRun,
    })
    process.stdout.write(`${formatHumanLine(outcome)}\n`)
    process.stdout.write(`${JSON.stringify(outcome)}\n`)
    return outcome.status === 'error' ? 1 : 0
  } finally {
    await storage.close()
    await handle.close()
  }
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((error: unknown) => {
    if (error instanceof ConfigError) {
      // 只含键名与原因，不含值
      process.stderr.write(`[job:run] 配置错误：${error.message}\n`)
    } else {
      const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
      process.stderr.write(`[job:run] 执行失败：${detail}\n`)
    }
    process.exitCode = 1
  })