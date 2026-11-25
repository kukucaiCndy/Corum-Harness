#!/usr/bin/env tsx
/**
 * `pnpm test:sweep` / `pnpm posttest` 的入口：收敛集群里的**孤儿测试库**。
 *
 * ## 为什么需要一条独立命令（而不是只靠 afterAll）
 *
 * `useTestDatabase()` 的 `afterAll` 会 `DROP DATABASE … WITH (FORCE)`，但以下三种情形下它
 * **不会**执行，库就留在集群里：
 *   ① 测试进程被 Ctrl-C / OOM / CI job 超时打断（SIGKILL 时没有任何收尾）；
 *   ② 某个用例断言失败后 vitest 直接退出，`afterAll` 里的 drop 也失败（连接被 FORCE 断掉时常见）；
 *   ③ 有人按 `KEEP_TEST_DATABASES=1` 排查现场，之后忘了清。
 * 残留库不会让测试变红（名字带随机后缀，下次不会撞），但会持续占用磁盘与连接名额，
 * 最终表现为「CI 忽然报数据库太多」——所以必须有一条**可人工/CI 调用**的命令。
 *
 * ## 三条纪律
 *
 *  1. **只删「主人进程已死 且 库里没有活连接」的库**：`corum_test_p<pid>_…` 里的 pid 还活着
 *     ⇒ 一律保留（那是别的 worker 正在用的库）；pid 已死但 `pg_stat_activity` 里还有该库的
 *     会话 ⇒ 也保留（pid 会被复用，那可能是别人正在用的库）。判定实现与基座同一份
 *     （`sweepOrphanTestDatabases`），所以这里**不会**出现「脚本按另一套规则误删」。
 *  2. `KEEP_TEST_DATABASES=1` ⇒ 整步跳过（那个变量就是「故意保留现场」的意思，
 *     posttest 更不该偷偷把它清掉）。
 *  3. 两种模式：默认 **strict**（拿不到 `DATABASE_URL` 等基座前置条件就 exit 1，人工/CI 调用
 *     时需要这条真实反馈）；`--posttest` **best-effort**（清不掉不把已经绿的测试改红，
 *     只打 warn）——`posttest` 是善后步骤，不是判据。
 *
 * 用法：
 *   pnpm test:sweep              # strict：真删孤儿库，失败 exit 1
 *   pnpm test:sweep --dry-run    # 只列出会删哪些
 *   pnpm test:sweep --posttest   # 由 `pnpm test` 的 posttest 钩子自动调用（best-effort）
 */
import {
  TestDatabaseConfigError,
  loadTestEnv,
  sweepOrphanTestDatabases,
  withDatabaseName,
} from '../test/helpers/db.js'
import { redactDatabaseUrl } from '../src/db/client.js'

const args = new Set(process.argv.slice(2))

if (args.has('--help') || args.has('-h')) {
  process.stdout.write(
    [
      '用法：tsx scripts/test-sweep.ts [--dry-run] [--posttest]',
      '',
      '  （无参数）      删掉「主人进程已死」的 corum_test_* 库；失败 exit 1',
      '  --dry-run       只列出会删哪些库，不动集群',
      '  --posttest      由 `pnpm test` 的 posttest 钩子调用：best-effort，失败只 warn',
      '  KEEP_TEST_DATABASES=1  跳过（保留现场）',
      '',
    ].join('\n'),
  )
  process.exit(0)
}

const dryRun = args.has('--dry-run')
const posttest = args.has('--posttest')
const prefix = '[test-sweep]'

/** posttest 的失败姿态：打 warn、不改退出码（善后步骤不是判据）。 */
function warnAndExit(message: string): never {
  process.stderr.write(`${prefix} warn: ${message}\n`)
  if (posttest) process.exit(0)
  process.exit(1)
}

if (process.env.KEEP_TEST_DATABASES === '1') {
  process.stdout.write(
    `${prefix} 跳过：KEEP_TEST_DATABASES=1（保留测试库现场；清现场请 unset 后跑 \`pnpm test:sweep\`）\n`,
  )
  process.exit(0)
}

try {
  const env = loadTestEnv()
  const maintenanceUrl = withDatabaseName(env.databaseUrl, env.maintenanceDatabase)
  process.stdout.write(
    `${prefix} 集群维护库：${redactDatabaseUrl(maintenanceUrl)}（前缀 corum_test_；${
      dryRun ? 'dry-run' : '真删'
    }）\n`,
  )
  const result = await sweepOrphanTestDatabases({ env, dryRun })
  process.stdout.write(
    `${prefix} 完成：${dryRun ? '将删' : '已删'} ${result.dropped.length} 个，保留 ${result.kept.length} 个` +
      `（保留 = 主人进程还在 / 库上还有活连接 / 不是本基座造的库 / 本进程自己的库）\n`,
  )
  for (const name of result.dropped) process.stdout.write(`${prefix}   ${dryRun ? '-' : '✗'} ${name}\n`)
  for (const name of result.kept) process.stdout.write(`${prefix}   = ${name}\n`)
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  if (error instanceof TestDatabaseConfigError) {
    warnAndExit(`测试基座前置条件缺失，无法收敛孤儿库：${message}`)
  }
  warnAndExit(`收敛孤儿库失败：${message}`)
}

// 显式退出：基座的连接池已在 sweepOrphanTestDatabases 内部关闭，但保守起见不让事件循环
// 因为任何残留句柄把 posttest 挂住（CI 上表现为「测试跑完了 job 不退」）。
process.exit(0)