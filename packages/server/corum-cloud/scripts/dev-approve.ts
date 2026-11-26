#!/usr/bin/env tsx
import { pathToFileURL } from 'node:url'

import { bootstrapConfig, loadEnvFiles } from '../src/config.js'
import { createOwnerDb, redactDatabaseUrl, type CorumCloudDb } from '../src/db/client.js'
import { getPluginByName } from '../src/domains/market/plugins.js'
import {
  STATE_MACHINE_ERROR_CODES,
  SYSTEM_ACTOR,
  applyVersionTransition,
  type AuditStatus,
} from '../src/domains/market/state-machine.js'
import { SEMVER_CORE_PATTERN, getVersion } from '../src/domains/market/versions.js'
import { isApiError } from '../src/http/errors.js'

/**
 * `pnpm --filter @corum/corum-cloud dev-approve -- --plugin <name> --version <x.y.z>`
 *
 * **dev-only 脚本**：把一个已经上传（`draft` 里被作者提交过）的版本经**审核状态机**
 * 推到 `approved`，让本地/联调环境不必先走完「审核员登录 → 领单 → 决策」整套界面流程
 * 就能测作者侧 yank（M‑c）、市场检索（MK‑14）、桌面安装（I 线）等下游行为。
 * 它是 `steps/step-04-market-core.md` **出口门 ‑4** 的前置装置。
 *
 * ## 为什么这条路径必须存在（而不是在测试里直接 `update … set audit_status`）
 *
 * 审核状态机（`src/domains/market/state-machine.ts`，ADM‑1a）是 `plugin_versions.audit_status`
 * 的**唯一写入口**。测试夹具（`test/helpers/factory.ts`）可以直接造 `approved` 行——那是在
 * **制造前置条件**；而「把一条真版本推成 approved」是**业务动作**，它必须留下与线上完全相同的
 * 痕迹：`reviewed_at` / `reviewer_id` 两个列 + 一条 `audit_logs`（`actor_kind='system'`）。
 * 于是本脚本**只**调 `applyVersionTransition()`，一次迁移一行审计 —— 它跑出来的库和审核面
 * 跑出来的库在数据形状上不可区分，下游用例才敢拿它当「真的通过了」来测。
 * 反过来说：任何想「先直接 UPDATE 一下省事」的念头都要在这里刹住，因为绕过状态机等于
 * 让门 ‑4 测试的是一个生产里不存在的数据形状。`test/audit-status-write-surface.spec.ts`
 * 是这条纪律的机器判据（扫全仓，不允许第二处写入口）。
 *
 * ## 迁移路径（逐条对齐 T‑6，不是本脚本自己发明的边）
 *
 * | 当前状态    | 本脚本的动作                            | 依据 |
 * | ----------- | --------------------------------------- | ---- |
 * | `draft`     | **拒绝**（应离开 5）                     | `draft→submitted` 在矩阵里只授予 `author`，`system` 无权代作者提交 |
 * | `submitted` | `submitted→reviewing→approved`（两步）   | 两条边都授予 `system`（`AUDIT_STATUS_TRANSITIONS`） |
 * | `reviewing` | `reviewing→approved`（一步）             | 同上；也支持「上次跑到一半断了」后重跑 |
 * | `approved`  | **幂等报告**（应离开 0，零写入）          | 重跑不该报错，也不该再写一条审计 |
 * | `rejected`  | **拒绝**（应离开 5）                     | 终态；文档没写 `rejected→submitted`（见状态机文件头歧义①） |
 * | `yanked`    | **拒绝**（应离开 5）                     | 终态（见状态机文件头歧义②，该缺口已登记，不在此处擅自补边） |
 *
 * **两步不是一个事务**：每一步各自是 `applyVersionTransition()` 的一次原子事务（状态列 + 审计
 * 一起落）。第二步若因并发冲突失败，版本会停在 `reviewing`——**重跑本脚本即可续上**（上表第
 * 三行就是为此存在）。这比「两步包一个大事务」更贴近线上：审核面同样是两次独立的决策。
 *
 * ## 环境闸门（fail-loud，先于任何配置/连库动作）
 *
 * 只允许 `NODE_ENV` 为 `development` / `test`：
 *   · `NODE_ENV=production` ⇒ **拒绝**（退出码 3）；
 *   · **完全没有 `NODE_ENV`** ⇒ 同样**拒绝**（退出码 3，不做「默认 development」的宽容）。
 * 判据读 `process.env.NODE_ENV`，**在 `loadEnvFiles()` 之后**求值：本包 dev 态的
 * `.env.local`（已在根 `.gitignore` 里，mode 600，不进仓、不进发布产物）就带
 * `NODE_ENV=development`，于是「本地 `pnpm dev-approve` 不带前缀」与「生产不许跑」两件事
 * 同时成立；反过来，一个既没有环境变量、也没有 env 文件的进程 ⇒ 缺值 ⇒ 拒绝。
 * **不做默认值兜底**是刻意的：默认值会让「谁在生产上误跑了一次」变成静默放行。
 *
 * ## 退出码语义
 *
 * ```
 * 0  成功（含「已经是 approved」的幂等路径——本次零写入）
 * 1  执行失败：连库/事务/意外异常，或迁移期间状态被并发改走（可重试）
 * 2  用法错：缺 `--plugin`/`--version`、未知参数、版本号不是 semver core（`1.2.3`）
 * 3  环境闸门拒绝：`NODE_ENV` 缺失或不是 development/test
 * 4  目标不存在：插件名查不到，或该插件下没有这个版本号
 * 5  状态拒绝：当前状态（draft/rejected/yanked）无法经状态机到 approved（说明见 stderr）
 * ```
 *
 * ## 本脚本**故意不做**的两件事（各归其主，别在这里补）
 *
 * ① **不回填 `plugins.latest_approved_version`**：该反范式列属 ADM‑1b/ADM‑3（「通过后立刻
 *    出现在 `/market/search`」），谁写谁负责；本脚本只推动版本行的审核链。
 *    （今天全仓没有它的读点，所以不回填不影响门 ‑4；见状态机文件头「未来的扩展点」。）
 * ② **不发自审通知**（MK‑14 的审核结果通知）：那要 join `plugins` 并走 `mailer` 队列。
 *
 * @module scripts/dev-approve
 */

/** 退出码表（见文件头「退出码语义」；测试直接按它断言，不写字面量）。 */
export const DEV_APPROVE_EXIT = {
  ok: 0,
  failure: 1,
  usage: 2,
  envRefused: 3,
  notFound: 4,
  stateRefused: 5,
} as const

export type DevApproveExitCode = (typeof DEV_APPROVE_EXIT)[keyof typeof DEV_APPROVE_EXIT]

/** 拒绝的机器可读分类（决定退出码；`conflict` 归到可重试的 1）。 */
export type DevApproveErrorCode =
  | 'usage'
  | 'env_refused'
  | 'not_found'
  | 'state_refused'
  | 'conflict'

const EXIT_BY_CODE: Readonly<Record<DevApproveErrorCode, DevApproveExitCode>> = {
  usage: DEV_APPROVE_EXIT.usage,
  env_refused: DEV_APPROVE_EXIT.envRefused,
  not_found: DEV_APPROVE_EXIT.notFound,
  state_refused: DEV_APPROVE_EXIT.stateRefused,
  conflict: DEV_APPROVE_EXIT.failure,
}

/** 预期内的拒绝（**不抛裸 Error**：退出码与文案都要能被人和 CI 读懂）。 */
export class DevApproveError extends Error {
  readonly code: DevApproveErrorCode
  readonly exitCode: DevApproveExitCode
  /** 给人看的「那该怎么办」；与 `message`（发生了什么）分开，避免混成一段。 */
  readonly hint: string | undefined

  constructor(code: DevApproveErrorCode, message: string, hint?: string) {
    super(message)
    this.name = 'DevApproveError'
    this.code = code
    this.exitCode = EXIT_BY_CODE[code]
    this.hint = hint
  }
}

/** 允许运行本脚本的环境（见文件头「环境闸门」）。 */
export const DEV_APPROVE_ALLOWED_ENVS = ['development', 'test'] as const

export type DevApproveEnv = (typeof DEV_APPROVE_ALLOWED_ENVS)[number]

/**
 * 环境闸门的判定结果。
 *
 * `missing`（没设）与 `forbidden`（设了但不允许）**分开**：两者的修法不同
 * （前者是「你忘了显式声明」，后者是「这里就是生产」），错误文案据此分叉。
 */
export type DevApproveEnvGate =
  | { readonly ok: true; readonly env: DevApproveEnv }
  | { readonly ok: false; readonly reason: 'missing' | 'forbidden'; readonly value: string | null }

/**
 * 纯函数：这个 `NODE_ENV` 允许跑 dev-approve 吗？
 *
 * 空串与纯空白按**缺失**处理（`NODE_ENV= pnpm …` 在 shell 里就等于没设）。
 * 大小写不做归一：`Production` 与 `production` 都不在白名单里 ⇒ 一样拒绝（宁可误拒）。
 */
export function checkDevApproveEnv(raw: string | undefined): DevApproveEnvGate {
  const value = (raw ?? '').trim()
  if (value === '') return { ok: false, reason: 'missing', value: null }
  if (!(DEV_APPROVE_ALLOWED_ENVS as readonly string[]).includes(value)) {
    return { ok: false, reason: 'forbidden', value }
  }
  return { ok: true, env: value as DevApproveEnv }
}

/** 命令行参数（`--plugin` / `--version` 是必填，`--help` 单独一条路径）。 */
export interface DevApproveArgs {
  readonly plugin: string
  readonly version: string
  readonly help: boolean
}

export const DEV_APPROVE_USAGE = [
  '用法：pnpm --filter @corum/corum-cloud dev-approve -- --plugin <name> --version <x.y.z>',
  '',
  '  把一个**已提交**的版本经审核状态机推到 approved（actor=system），供本地/联调测下游。',
  '  仅 dev/test：NODE_ENV 必须**显式**为 development 或 test（生产/缺失一律拒绝）。',
  '',
  '  --plugin <name>   插件名（citext，大小写不敏感），如 @corum/hello-plugin',
  '  --version <x.y.z> semver core（禁 prerelease / build metadata / v 前缀）',
  '  -h, --help        显示本帮助',
  '',
  '迁移路径：submitted → reviewing → approved（两步）｜reviewing → approved（一步，可续跑）',
  '         已是 approved ⇒ 幂等报告、零写入｜draft / rejected / yanked ⇒ 拒绝并说明原因',
  '',
  '退出码：0 成功（含幂等）｜1 执行失败（可重试）｜2 用法错｜3 环境闸门拒绝',
  '        4 插件或版本不存在｜5 当前状态无法经状态机到 approved',
].join('\n')

/** 取一个选项的值：同时支持 `--plugin x` 与 `--plugin=x` 两种写法。 */
function readOption(argv: readonly string[], name: string): string | null {
  const inline = `--${name}=`
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    if (arg === `--${name}`) {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('-')) return null
      return next
    }
    if (arg.startsWith(inline)) return arg.slice(inline.length)
  }
  return null
}

/**
 * 解析参数（纯函数，抛 `DevApproveError('usage')` 而不是 `Error`）。
 *
 * 版本号在**这里**就按 `SEMVER_CORE_PATTERN` 拦一次（与 DB 的 CHECK 同一条正则）：
 * 让 `1.0` / `1.0.0-beta.1` 拿到可操作的退出码 2，而不是等到查库时变成一条 not_found。
 */
export function parseDevApproveArgs(argv: readonly string[]): DevApproveArgs {
  if (argv.includes('-h') || argv.includes('--help')) {
    return { plugin: '', version: '', help: true }
  }

  for (const arg of argv) {
    if (!arg.startsWith('-')) continue
    if (arg === '--plugin' || arg === '--version') continue
    if (arg.startsWith('--plugin=') || arg.startsWith('--version=')) continue
    throw new DevApproveError('usage', `无法识别的参数：${arg}`, '见 --help')
  }

  const plugin = readOption(argv, 'plugin')
  if (plugin === null || plugin.trim() === '') {
    throw new DevApproveError('usage', '缺少 --plugin <name>', '用法见 --help')
  }
  const version = readOption(argv, 'version')
  if (version === null || version.trim() === '') {
    throw new DevApproveError('usage', '缺少 --version <x.y.z>', '用法见 --help')
  }
  const trimmedVersion = version.trim()
  if (!SEMVER_CORE_PATTERN.test(trimmedVersion)) {
    throw new DevApproveError(
      'usage',
      `版本号不是 semver core：${trimmedVersion}`,
      '只接受 `1.2.3` 形态（禁 prerelease / build metadata / `v` 前缀，D‑5）',
    )
  }
  return { plugin: plugin.trim(), version: trimmedVersion, help: false }
}

/**
 * 一次审批的动作计划（**纯函数**：只读状态，不碰 DB）。
 *
 * 返回的 `steps` 是「按顺序过状态机的目标状态」，每一条都由
 * `applyVersionTransition()` 真跑一遍校验（本函数不替代那张表，只决定**先做什么**）。
 */
export type DevApprovePlan =
  | { readonly kind: 'approve'; readonly steps: readonly AuditStatus[] }
  | { readonly kind: 'already-approved' }
  | { readonly kind: 'refuse'; readonly reason: 'draft' | 'rejected' | 'yanked' }

export function planDevApproval(from: AuditStatus): DevApprovePlan {
  switch (from) {
    case 'submitted':
      return { kind: 'approve', steps: ['reviewing', 'approved'] }
    case 'reviewing':
      return { kind: 'approve', steps: ['approved'] }
    case 'approved':
      return { kind: 'already-approved' }
    case 'draft':
    case 'rejected':
    case 'yanked':
      return { kind: 'refuse', reason: from }
  }
}

/** 「状态拒绝」的人话说明（每种状态给的是**下一步动作**，不是复述状态名）。 */
function refusalHint(reason: 'draft' | 'rejected' | 'yanked'): string {
  switch (reason) {
    case 'draft':
      return '版本还没进审核队列：状态机里 draft→submitted 只授予 author，system 无权代作者提交。请先以作者身份 submit（M‑c），再跑本脚本。'
    case 'rejected':
      return 'rejected 是终态（T‑6 没有出边，见 state-machine.ts 文件头歧义①）：改完之后由作者发**新版本号**，不要指望重开审核。'
    case 'yanked':
      return 'yanked 不是「待审」状态：重审边 yanked→submitted 已在矩阵里（ADM‑4 裁决，只授予 admin/system，见 state-machine.ts 文件头歧义②），但本脚本不走那条边 —— 重开审核要由管理面（AD‑b/AD‑c）或另一次显式的 `system` 动作发起；作者侧请发新版本号。'
  }
}

/** 执行体的依赖（显式注入 DB 与时间 ⇒ 用例能钉死断言，不读系统时钟）。 */
export interface DevApproveRunnerDeps {
  readonly db: CorumCloudDb
  readonly pluginName: string
  readonly version: string
  /** 迁移时刻（默认 now）；用例传固定值以便断言 `reviewed_at`。 */
  readonly now?: Date | undefined
  /** 进度日志（CLI 接到 stderr；用例可省略）。 */
  readonly log?: ((line: string) => void) | undefined
}

/**
 * 一次执行的结果。
 *
 * `steps` 是**实际执行**的迁移目标（幂等路径为空数组）—— 测试与 CI 靠它区分
 * 「推了两步」「推了一步」「本来就是 approved」。
 */
export interface DevApproveResult {
  readonly kind: 'approved' | 'already-approved'
  readonly pluginName: string
  readonly pluginId: string
  readonly version: string
  readonly versionId: string
  readonly from: AuditStatus
  readonly to: AuditStatus
  readonly steps: readonly AuditStatus[]
}

/**
 * 真正的执行体（**不读 env / 不建连接**：那些是 `main()` 的职责）。
 *
 * 顺序：查插件（404）→ 查版本（404）→ 定计划 → 逐条过状态机。
 * 每一步都调 `applyVersionTransition(db, …)`（它自己开事务：状态列 + 审计原子落库），
 * **本文件内不出现任何 `plugin_versions` 的 update / 字面量状态写入**。
 */
export async function runDevApprove(deps: DevApproveRunnerDeps): Promise<DevApproveResult> {
  const log = deps.log ?? ((): void => {})
  const plugin = await getPluginByName(deps.db, deps.pluginName)
  if (plugin === null) {
    throw new DevApproveError(
      'not_found',
      `插件不存在：${deps.pluginName}`,
      '先造插件与版本（`pnpm seed` / M‑a 上传 / 测试夹具），再跑本脚本。',
    )
  }

  const row = await getVersion(deps.db, plugin.id, deps.version)
  if (row === null) {
    throw new DevApproveError(
      'not_found',
      `版本不存在：${deps.pluginName}@${deps.version}`,
      '版本号区分大小写且不含 `v` 前缀；`listVersionsByPlugin()` 可查该插件现有版本。',
    )
  }

  const from = row.auditStatus
  const plan = planDevApproval(from)

  if (plan.kind === 'already-approved') {
    log(`[dev-approve] 版本已是 approved：${deps.pluginName}@${deps.version}（幂等，零写入）`)
    return {
      kind: 'already-approved',
      pluginName: deps.pluginName,
      pluginId: plugin.id,
      version: deps.version,
      versionId: row.id,
      from,
      to: from,
      steps: [],
    }
  }

  if (plan.kind === 'refuse') {
    throw new DevApproveError(
      'state_refused',
      `当前状态 ${from} 无法经状态机到 approved：${deps.pluginName}@${deps.version}`,
      refusalHint(plan.reason),
    )
  }

  const now = deps.now ?? new Date()
  let current: AuditStatus = from
  for (const [index, to] of plan.steps.entries()) {
    log(
      `[dev-approve] 迁移 ${index + 1}/${plan.steps.length}：${current} → ${to}（actor=system）`,
    )
    try {
      await applyVersionTransition(deps.db, row.id, to, SYSTEM_ACTOR, now)
    } catch (error) {
      // 并发判据（409 status_conflict）：别人把状态改走了 ⇒ 可重试，不是数据损坏
      if (isApiError(error) && error.code === STATE_MACHINE_ERROR_CODES.statusConflict) {
        throw new DevApproveError(
          'conflict',
          `迁移 ${current} → ${to} 时状态被并发修改：${deps.pluginName}@${deps.version}`,
          '重跑本脚本即可（它会从读到的新状态重新规划路径）。',
        )
      }
      throw error
    }
    current = to
  }

  return {
    kind: 'approved',
    pluginName: deps.pluginName,
    pluginId: plugin.id,
    version: deps.version,
    versionId: row.id,
    from,
    to: 'approved',
    steps: plan.steps,
  }
}

/** 输出口（CLI 用 stdout/stderr；用例可注入一个收集器）。 */
export interface DevApproveIO {
  readonly stdout: (line: string) => void
  readonly stderr: (line: string) => void
}

const defaultIo: DevApproveIO = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
}

/**
 * 错误摘要（**不打印 `error.message` 原文**）。
 *
 * 与 `scripts/seed.ts` 的 `safeErrorMessage()` 同一口径、更短：drizzle 的查询错误是
 * `Failed query: …\nparams: …`，`params` 里可能有插件名之外的整行数据；CLI 的 stderr 会进
 * CI 日志与工单粘贴，所以只留「类型名 + 首行（砍掉 params 后）+ 底层 cause 首行」。
 */
export function safeDevApproveMessage(error: unknown): string {
  const name = error instanceof Error ? error.name : 'Error'
  const summarize = (raw: string): string =>
    (raw.split('\nparams:')[0] ?? '').split('\n')[0]?.trim().slice(0, 200) ?? ''
  const head = summarize(error instanceof Error ? error.message : String(error))
  const cause = error instanceof Error ? error.cause : undefined
  const causeHead =
    typeof cause === 'object' && cause !== null && 'message' in cause
      ? summarize(String((cause as { message: unknown }).message))
      : ''
  if (causeHead === '' || causeHead === head) return `${name}：${head}`
  return `${name}：${head}（原因：${causeHead}）`
}

async function runCli(argv: readonly string[], io: DevApproveIO): Promise<DevApproveExitCode> {
  const args = parseDevApproveArgs(argv)
  if (args.help) {
    io.stdout(DEV_APPROVE_USAGE)
    return DEV_APPROVE_EXIT.ok
  }

  // ① 环境闸门：**先于**任何配置读取与连库（生产上连都被挡住，而不是「连上了再拒绝」）
  //    先 loadEnvFiles() 让 `NODE_ENV` 有机会来自 `.env.local` / `.env`（dev 态的正常来源）；
  //    两者都没有 ⇒ 仍然缺值 ⇒ 拒绝（见文件头「环境闸门」）。
  loadEnvFiles()
  const gate = checkDevApproveEnv(process.env.NODE_ENV)
  if (!gate.ok) {
    const why =
      gate.reason === 'missing'
        ? 'NODE_ENV 缺失（本脚本不接受默认值：必须**显式**声明运行环境）'
        : `NODE_ENV=${gate.value ?? ''} 不在白名单内`
    throw new DevApproveError(
      'env_refused',
      `拒绝执行：${why}`,
      '只允许 development / test。例：`NODE_ENV=development pnpm --filter @corum/corum-cloud dev-approve -- --plugin <name> --version <x.y.z>`',
    )
  }

  const config = bootstrapConfig()
  const handle = createOwnerDb(config, { max: 1 })
  try {
    io.stderr(`[dev-approve] 环境：${gate.env}`)
    io.stderr(`[dev-approve] 目标库：${redactDatabaseUrl(config.databaseUrl)}`)
    const result = await runDevApprove({
      db: handle.db,
      pluginName: args.plugin,
      version: args.version,
      log: io.stderr,
    })

    const human =
      result.kind === 'approved'
        ? `[dev-approve] 完成：${result.pluginName}@${result.version} ${result.from} → approved（${result.steps.length} 步，actor=system）`
        : `[dev-approve] 无需动作：${result.pluginName}@${result.version} 已是 approved（幂等）`
    io.stdout(human)
    io.stdout(
      JSON.stringify({
        ok: true,
        kind: result.kind,
        plugin: result.pluginName,
        pluginId: result.pluginId,
        version: result.version,
        versionId: result.versionId,
        from: result.from,
        to: result.to,
        steps: result.steps,
      }),
    )
    return DEV_APPROVE_EXIT.ok
  } finally {
    await handle.close()
  }
}

/** CLI 入口（返回退出码，不调用 `process.exit`：便于用例直接断言）。 */
export async function main(
  argv: readonly string[],
  io: DevApproveIO = defaultIo,
): Promise<DevApproveExitCode> {
  try {
    return await runCli(argv, io)
  } catch (error) {
    if (error instanceof DevApproveError) {
      io.stderr(`[dev-approve] 拒绝（${error.code}）：${error.message}`)
      if (error.hint !== undefined) io.stderr(`[dev-approve] 说明：${error.hint}`)
      return error.exitCode
    }
    io.stderr(`[dev-approve] 执行失败：${safeDevApproveMessage(error)}`)
    return DEV_APPROVE_EXIT.failure
  }
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((error: unknown) => {
      process.stderr.write(`[dev-approve] 执行失败：${safeDevApproveMessage(error)}\n`)
      process.exitCode = DEV_APPROVE_EXIT.failure
    })
}

/** 是否被当作入口脚本直接执行（与 `src/db/migrate.ts` 的 `isMain()` 同一实现）。 */
function isMain(importMetaUrl: string): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return pathToFileURL(entry).href === importMetaUrl
  } catch {
    return false
  }
}