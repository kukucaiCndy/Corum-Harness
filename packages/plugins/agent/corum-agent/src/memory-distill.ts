/**
 * fork（corum）：**经验沉淀**——把会话内容提炼成记忆。
 *
 * ## 为什么独立成文件
 *
 * 沉淀是耗时操作（LLM 调用 + 会话树枚举 + 回放拉取），与 agent 生命周期/权限/泳道
 * 编排**零耦合**。照 `polish-service.ts` 的拆分理由：独立成文件方便维护。
 *
 * ## 两种触发模式
 *
 * - **自动沉淀**：压缩完成时（`compaction/end` 无 error），自动提炼被压缩内容写记忆。
 *   fire-and-forget 到独立队列，不阻塞压缩。
 * - **手动沉淀**：侧栏「提炼经验」菜单触发，对整棵会话树回放做沉淀。
 *
 * ## 模块边界
 *
 * - **进**：`Context`（`ctx.get('llm')` / `ctx.memory` / `ctx.sessionPersistence`）、
 *   `PolishConfig`（模型路由）。
 * - **出**：提炼出的事实写入记忆底座（`ctx.memory.putFact`）。
 * - **不碰**：会话创建、Agent、沙箱、权限、profile 编译。
 *
 * @module @corum/corum-agent/memory-distill
 */

import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, ReasoningEffortId, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loadPolishConfig } from './profile-store.ts'
import { loadProfile } from './profile-store.ts'
import { findSession } from './session-index.ts'
import { corumHome } from './home.ts'
import type { ProfileModel } from './profile.ts'
import { buildOutcome, shouldRunAutoWriter, splitByImportance } from './memory-auto-writer.ts'
import {
  candidatePhaseText, DISTILL_CANDIDATE_LIMIT, refineDistilledFacts,
} from './memory-distill-quality.ts'
import { LOCALE_SETTINGS_NAMESPACE, languageNameOf, localeIdFromSection } from './output-language.ts'

// ── 类型 ──────────────────────────────────────────────────────────────────────

/**
 * 分批提炼的批大小（轮次数）。
 *
 * 用户 2026-12-15 定调：「100 轮压缩了 5 次，可以按 15~20 轮提取一次，最终提取完毕后进行整合」。
 * 取 15：实测 882 个会话里 **879 个**按 15 轮/批后单批 < 12 万字符（安全）。
 *
 * 为什么不更大：单批太大就退回了「整树一次性喂」的撑爆问题（实测 31.4 万 tokens ⇒ 0 候选）。
 * 为什么不更小：每批一次 LLM 调用，太小则调用次数与成本线性上升。
 *
 * ⚠️ **轮数不是唯一约束**：实测有 3 个会话单轮就有 14~32 万字符（`corum-task-2925d04c`
 * 单轮最大 324376），只按轮数分批仍会撑爆 ⇒ 必须同时受 {@link DISTILL_BATCH_CHAR_BUDGET}
 * 约束（见 {@link groupTurnsIntoBatches}）。
 */
const DISTILL_TURNS_PER_BATCH = 15

/**
 * 单批输入的字符预算（**与轮数并列的第二道约束**）。
 *
 * 2026-12-15 实测：只按「15 轮」分批时，`corum-task-32caa03b`（11 轮）单批就有
 * **66139 字符 / prompt 34143 tokens**，模型 reasoning 吃掉 2853 tokens 后输出被截断
 * ⇒ 整批作废。882 个会话里 3 个按轮数分批后仍 >12 万字符。
 *
 * 取 60000 字符（≈ 15000 tokens）：与实测「7347 tokens 输入 → 41 条候选完整解析」
 * 的成功档同量级，且给 reasoning 留足空间。**单轮就超预算时该轮独占一批**（不能再切，
 * 切开会丢上下文）——这种异常会话由 max-tokens 守卫兜住（抛错 ⇒ 单批作废，其余批次照常）。
 */
const DISTILL_BATCH_CHAR_BUDGET = 60_000

/**
 * 整合阶段的输入上限（字符）。
 *
 * 各批产出的候选汇总后要再过一次 LLM 做去重与合并；这个上限保证整合调用本身不会撑爆。
 * 超限时保留**靠后**的批次（近期经验更有价值），并在日志里记一条。
 */
const DISTILL_MERGE_INPUT_LIMIT = 120_000

/**
 * 单批提炼的输出上限（tokens）。
 *
 * 2026-12-15 实测（本地 `local-llm`，context 524288）：原值 `2048` **不够** ——
 * 一个 15 轮批次（≈ 7347 tokens 输入）产出 14+ 条候选时，模型的 reasoning 先吃掉
 * 1264 tokens，剩下的 JSON 被截断成**不完整 JSON**（`finish_reason: length`）⇒
 * 源码的 max-tokens 守卫抛错 ⇒ **整批作废**。同输入实测 `4096`（41 条）与 `8192`
 * （31 条）都能完整解析。
 *
 * 取 4096：实测够用且留余量；上下文侧无压力（实测 prompt 13214 + 4096 ≪ 524288）。
 */
const DISTILL_MAX_OUTPUT_TOKENS = 4096

/** 提炼过程里随 job 附带的事实文本预览上限（避免 status 载荷过大）。 */
const DISTILL_FACTS_PREVIEW_LIMIT = 60

/** 自动沉淀的入参：压缩完成后从 compaction 事件提取。 */
export interface AutoDistillInput {
  /** 发生压缩的会话 id。 */
  sessionId: string
  /** 被压缩遮蔽的 seq 列表（compaction/summary 事件的 `shadowedSeqs`）。 */
  shadowedSeqs: readonly number[]
  /** 压缩摘要文本（compaction/summary 事件的 summary blocks 文本）。 */
  summary: string
}

/** 手动沉淀的入参：对一棵会话树回放做沉淀。 */
export interface ManualDistillInput {
  /** 会话树的根 sessionId（手动触发的那条会话）。 */
  sessionId: string
}

/** distill 任务状态。 */
export type DistillJobStatus = 'running' | 'done' | 'error' | 'cancelled'

/**
 * 候选事实：LLM 提炼产出但**未经用户确认**的经验条目（与 contract/agent.ts 同步）。
 *
 * - `state='pending'`：等待用户取舍。
 * - `state='committed'`：已 `distillCommit` 写入记忆（幂等：重复 commit 不重写）。
 * - `state='discarded'`：已 `distillDiscard` 标记为丢弃。
 */
export interface DistillCandidate {
  id: string
  fact: string
  importance: number
  retention: 'temporary' | 'short' | 'long' | 'permanent'
  state: 'pending' | 'committed' | 'discarded'
}

/** distill 任务进度/结果。 */
export interface DistillJob {
  jobId: string
  status: DistillJobStatus
  /** 产出的候选条数（完成时为最终值；候选经 commit 确认后才落记忆）。 */
  factCount: number
  /** 当前阶段描述（running 时给 UI 显示）。 */
  phase: string
  /** 失败原因（status='error' 时）。 */
  error?: string
  /** 关联的会话 id（通知跳转/记忆页用）。 */
  sessionId: string
  /** 候选事实列表（status='done' 时填充；含 pending/committed/discarded 全状态）。 */
  candidates?: DistillCandidate[]
  /** 来源：`'auto'` 自动沉淀 / `'manual'` 手动触发。 */
  /** 来源：`'auto'` 自动沉淀 / `'manual'` 手动触发 / `'agent-proposal'` Agent 主动提案（C）。 */
  origin?: 'auto' | 'manual' | 'agent-proposal'
  /** 本次提炼使用的模型（展示串 `provider · model`；手动提炼解析后填充）。 */
  model?: string
  /** 提炼过程轮次进度：当前正在处理的轮（1-based）。 */
  round?: number
  /** 提炼过程轮次总数。 */
  totalRounds?: number
  /** 已沉淀事实条数（逐轮累加）。 */
  factsSoFar?: number
  /** 已沉淀事实的文本预览（逐轮覆盖；供提炼会话展示过程）。 */
  facts?: string[]
  /** 取消请求已受理但本轮 LLM 尚未收尾（true = 仍在停止中，false/缺省 = 已收尾）。 */
  stopping?: boolean
  /** 本次提炼的「提炼会话」id（新建会话，过程展示 + 停止入口）。 */
  distillSessionId?: string
}

/**
 * 提炼会话 id 前缀。
 *
 * 手动提炼会在 host 侧新建一个 live Session 来展示提炼过程（模型/轮次/已沉淀
 * 事实 + 停止按钮），会话 id = `corum-distill-<jobId 后缀>`（jobId 形如
 * `distill-<ts>-<rand>`），故 jobId 可由会话 id 反推：`distill-${suffix}`。
 * 客户端（corum-ui-distill-card）只读这个前缀做路由，不 import host 代码。
 */
export const DISTILL_SESSION_PREFIX = 'corum-distill-'

/** 由 jobId 得提炼会话 id（`distill-<x>` → `corum-distill-<x>`）。 */
export function distillSessionIdOf(jobId: string): string {
  const suffix = jobId.startsWith('distill-') ? jobId.slice('distill-'.length) : jobId
  return `${DISTILL_SESSION_PREFIX}${suffix}`
}

/** 提炼会话 id → jobId（不是提炼会话返回 undefined）。 */
export function distillJobIdOfSession(sessionId: string): string | undefined {
  return sessionId.startsWith(DISTILL_SESSION_PREFIX) ? `distill-${sessionId.slice(DISTILL_SESSION_PREFIX.length)}` : undefined
}

/** putFact 入参的最小面（与 MemoryService.putFact 同形，窄化避免耦合实现包）。 */
interface MemoryPutFactFace {
  putFact: (input: {
    fact: string
    importance?: number
    source?: string
    agentId?: string
    author: string
    retention?: 'temporary' | 'short' | 'long' | 'permanent'
    evidence?: string[]
  }) => Promise<{ rejected: readonly string[] }>
}

/** memory 服务的能力面。 */
interface MemoryFace extends MemoryPutFactFace {
  deleteBySource: (source: string, agentId?: string) => Promise<number>
}

/** 线上 LLM 服务的能力面。 */
interface LlmFace {
  stream: (request: unknown) => AsyncIterable<unknown>
}

/** sessionPersistence 的能力面（枚举 + 读历史）。 */
interface PersistenceFace {
  list: () => Promise<readonly SessionPersistenceSnapshot[]>
  open: (id: SessionId, mode: 'read') => Promise<{
    read: (offset: number) => Promise<{ events: readonly SessionEvent[] }>
    close: () => Promise<void>
  }>
}

// ── 任务表（照 artgen txt2imgJobs 模式）────────────────────────────────────────

/**
 * 进行中的 distill 任务表（distillStart 创建，distillStatus 轮询，distillCancel 取消）。
 *
 * 完成的任务在 5 分钟后自动清理（与 artgen 同款）。
 */
const distillJobs = new Map<string, DistillJob & PersistExtras>()

/**
 * 每个内存热缓存条目**已知与磁盘一致的时点**（磁盘文件 mtimeMs）。
 *
 * 用于 BUG-6 修复（2026-11-19）：`getDistillJob` 命中内存即返回，从不校验磁盘
 * 是否更新 ⇒ 磁盘上被外部改写（另一进程 / 手写 fixture）后，
 * `distillStatus({jobId})` 仍返回旧快照，而同 jobId 的 `distillListPending()`
 * （纯扫盘）返回新快照——同一 job 两个 RPC 不一致。
 *
 * 语义：条目值 = 最近一次「内存与磁盘对齐」时磁盘文件的 mtimeMs；读时若磁盘
 * mtime 更新则磁盘胜出并回填内存。
 * - 新建 job 尚无磁盘文件 ⇒ 记 `Date.now()`（此后任何写盘 mtime 都更大）。
 * - `persistJob` 写盘后记**写后 stat 的 mtimeMs**（亚毫秒精度，避免同一毫秒内
 *   写盘被误判为「不比 stamp 新」）。
 * - 只改内存不改盘的路径（`cancelDistillJob`）不动 stamp ⇒ 磁盘不会被误判更新，
 *   内存里的 cancelled 状态保留。
 */
const distillJobStamps = new Map<string, number>()

/**
 * 手动提炼的取消控制器（jobId → AbortController）。
 *
 * `cancelDistillJob` 立即 abort 在飞的 LLM 流（`llm.stream` 的 `signal` 选项），
 * 否则「随时能够停止」要等当前轮模型跑完才生效。收尾后从表里删除。
 */
const distillAbortControllers = new Map<string, AbortController>()

/** 提炼会话的能力面（只用到 append；避免耦合官方 Session 实现包）。 */
interface DistillSessionFace {
  append?: (type: string, data: unknown) => unknown
}

/** sessions 服务的最小面（只用到 create）。 */
interface SessionsCreateFace {
  create?: (id: SessionId, options?: { meta?: { cwd?: string } }) => DistillSessionFace
}

/** 生成 jobId。 */
function newJobId(): string {
  return `distill-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * 校验 sessionId 是**非空字符串**，否则抛可读错误（fail-loud，不建 job）。
 *
 * 动因（2026-11-19）：wire 双层包装（`{input:{sessionId}}`）曾让服务端解出
 * `sessionId === undefined`，旧实现照样建 job 并异步跑，跑到
 * `emitDistillCompleted` 才被 lossless 序列化校验炸掉——错误现场离根因很远。
 * 现在入口即拦：调用方拿到明确报错，无 job/无落盘/无 emit。
 *
 * 导出供 `agent-service.ts` 的 `distillStart` RPC 入口复用（单一判据）。
 *
 * @param sessionId - 待校验的会话 id。
 * @param where - 出错位置（拼进错误消息，便于定位调用点）。
 * @throws Error sessionId 不是非空字符串。
 */
export function assertSessionId(sessionId: unknown, where: string): asserts sessionId is string {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw new Error(
      `${where}: sessionId 必须是非空字符串（收到 ${describeWireValue(sessionId)}）`,
    )
  }
}

/** 把非法 wire 值描述成可读短串（不 dump 整个对象，避免日志噪音）。 */
function describeWireValue(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (value === null) return 'null'
  if (typeof value === 'string') return '空字符串'
  if (typeof value === 'object') return `对象(${Object.keys(value as object).join(',') || '无键'})`
  return `${typeof value}:${String(value)}`
}

/** 自动清理已完成的任务（5 分钟后）。只清内存热缓存，不删磁盘记录。 */
function scheduleCleanup(jobId: string): void {
  setTimeout(() => {
    distillJobs.delete(jobId)
    distillJobStamps.delete(jobId)
  }, 5 * 60_000)
}

// ── 磁盘持久化 ─────────────────────────────────────────────────────────────────

/**
 * job 记录落盘目录：`<corumHome>/distill-jobs/`。
 *
 * 照仓内 corum-agent 现有磁盘状态先例（skill-catalog 的 `<home>/skills/`、
 * session-index 的 `<home>/sessions.json`），用 `corumHome()` 解析 home，
 * `node:path` join 拼路径、`node:fs/promises` 读写——三平台无隐式假设。
 */
function distillJobsDir(): string {
  return join(corumHome(), 'distill-jobs')
}

/** 单个 job 的磁盘文件路径。 */
function distillJobPath(jobId: string): string {
  return join(distillJobsDir(), `${jobId}.json`)
}

/**
 * 把 job 记录（含 candidates、source、author、agentId、origin）落盘。
 * 写盘失败不阻断提炼（console.warn 后继续）。
 */
async function persistJob(job: DistillJob & PersistExtras): Promise<void> {
  try {
    const dir = distillJobsDir()
    await mkdir(dir, { recursive: true })
    const record: PersistedJobRecord = {
      jobId: job.jobId,
      status: job.status,
      factCount: job.factCount,
      phase: job.phase,
      ...(job.error === undefined ? {} : { error: job.error }),
      sessionId: job.sessionId,
      ...(job.candidates === undefined ? {} : { candidates: job.candidates }),
      ...(job.origin === undefined ? {} : { origin: job.origin }),
      ...(job.model === undefined ? {} : { model: job.model }),
      ...(job.round === undefined ? {} : { round: job.round }),
      ...(job.totalRounds === undefined ? {} : { totalRounds: job.totalRounds }),
      ...(job.factsSoFar === undefined ? {} : { factsSoFar: job.factsSoFar }),
      ...(job.facts === undefined ? {} : { facts: job.facts }),
      ...(job.distillSessionId === undefined ? {} : { distillSessionId: job.distillSessionId }),
      source: job.source,
      author: job.author,
      ...(job.agentId === undefined ? {} : { agentId: job.agentId }),
    }
    const text = JSON.stringify(record, null, 2)
    await writeFile(distillJobPath(job.jobId), text, 'utf8')
    // BUG-6：记录写后真实 mtime，作为「内存与磁盘对齐」的时点（见 distillJobStamps）。
    // 用 stat 而非 Date.now()：同一毫秒内写盘时 Date.now() 可能不比文件 mtime 小，
    // 会让后续 checkDiskNewer 误判「磁盘没比内存新」。
    //
    // ⚠️ writeFile 与 stat 是两次独立调用，中间可能被**外部改写**插入（BUG-6 用例正是
    //    这种：写外部记录 + utimes 未来时间）。旧实现 stat 会把**对方的** mtime 记成
    //    「内存与磁盘对齐时点」⇒ resolveJob 见 `fromDisk.mtimeMs > stamp` 恒假 ⇒ 永久
    //    返回陈旧的内存快照（CI 偶发红：expected '已产出 1 条候选' to be '一致性命中'）。
    //    故：**先 stat 再回读比对内容**，只有盘上仍是**我们刚写的那份**才记 stamp ——
    //    被改写就跳过（留着旧 stamp，下次 resolveJob 会因磁盘 mtime 更新而重新读盘）。
    try {
      const st = await stat(distillJobPath(job.jobId))
      const back = await readFile(distillJobPath(job.jobId), 'utf8')
      if (back === text) distillJobStamps.set(job.jobId, st.mtimeMs)
    } catch {
      distillJobStamps.set(job.jobId, Date.now())
    }
  } catch (e) {
    console.warn(`[corum-agent] distill job 落盘失败（不阻断提炼）: ${job.jobId}`, e)
  }
}

/**
 * 从磁盘读单个 job（含 persist 时存的 source/author/agentId/origin 等扩展字段）。
 * 读不到返回 null（不抛错）。
 */
async function loadJobFromDisk(jobId: string): Promise<(DistillJob & PersistExtras) | null> {
  try {
    const raw = await readFile(distillJobPath(jobId), 'utf8')
    const parsed = JSON.parse(raw) as PersistedJobRecord
    return {
      jobId: parsed.jobId,
      status: parsed.status,
      factCount: parsed.factCount,
      phase: parsed.phase,
      ...(parsed.error === undefined ? {} : { error: parsed.error }),
      sessionId: parsed.sessionId,
      ...(parsed.candidates === undefined ? {} : { candidates: parsed.candidates }),
      ...(parsed.origin === undefined ? {} : { origin: parsed.origin }),
      ...(parsed.model === undefined ? {} : { model: parsed.model }),
      ...(parsed.round === undefined ? {} : { round: parsed.round }),
      ...(parsed.totalRounds === undefined ? {} : { totalRounds: parsed.totalRounds }),
      ...(parsed.factsSoFar === undefined ? {} : { factsSoFar: parsed.factsSoFar }),
      ...(parsed.facts === undefined ? {} : { facts: parsed.facts }),
      ...(parsed.distillSessionId === undefined ? {} : { distillSessionId: parsed.distillSessionId }),
      source: parsed.source,
      author: parsed.author,
      ...(parsed.agentId === undefined ? {} : { agentId: parsed.agentId }),
    }
  } catch {
    return null
  }
}

/**
 * 读磁盘 job + 该文件的 mtimeMs（一次 stat + 一次 read）。
 *
 * 与 {@link loadJobFromDisk} 分开的理由：`getDistillJob` 需要 mtime 判断
 * 「磁盘是否比内存新」（BUG-6），而 `listAllJobsFromDisk` 只要内容。
 *
 * @param jobId - 任务 id。
 * @returns job + mtimeMs；文件不存在/读不动返回 null。
 */
async function loadJobFromDiskWithStat(
  jobId: string,
): Promise<{ job: DistillJob & PersistExtras; mtimeMs: number } | null> {
  let mtimeMs: number
  try {
    mtimeMs = (await stat(distillJobPath(jobId))).mtimeMs
  } catch {
    return null
  }
  const job = await loadJobFromDisk(jobId)
  if (job === null) return null
  return { job, mtimeMs }
}

/**
 * 内存/磁盘取 job 的**唯一入口**（BUG-6 修复点）。
 *
 * 旧实现命中内存即返回、从不看磁盘 ⇒ 磁盘被外部改写后同一 jobId 在
 * `distillStatus`（走内存）与 `distillListPending`（纯扫盘）得到两份不同快照。
 * 现在：内存命中也要 stat 一次磁盘，磁盘更新则**磁盘胜出并回填内存**。
 *
 * 三条边界：
 * - 磁盘没有该文件（job 刚建、尚未落盘）⇒ 内存为准。
 * - 内存无 stamp（老实现留下的条目）⇒ 一律以磁盘为准（保守：磁盘是持久事实）。
 * - 只有内存变、磁盘没变（`cancelDistillJob`）⇒ mtime 不新 ⇒ 内存保留。
 *
 * @param jobId - 任务 id。
 * @returns 内存里的活对象（调用方需自行 `{...}` 拷贝以避免外部改内部状态）；
 *   内存与磁盘都找不到返回 null。
 */
async function resolveJob(jobId: string): Promise<(DistillJob & PersistExtras) | null> {
  const cached = distillJobs.get(jobId)
  const fromDisk = await loadJobFromDiskWithStat(jobId)
  if (cached === undefined) {
    if (fromDisk === null) return null
    distillJobs.set(jobId, fromDisk.job)
    distillJobStamps.set(jobId, fromDisk.mtimeMs)
    return fromDisk.job
  }
  if (fromDisk === null) return cached
  const stamp = distillJobStamps.get(jobId)
  if (stamp === undefined || fromDisk.mtimeMs > stamp) {
    distillJobs.set(jobId, fromDisk.job)
    distillJobStamps.set(jobId, fromDisk.mtimeMs)
    return fromDisk.job
  }
  return cached
}

/**
 * 扫描磁盘 job 目录，返回所有 job 记录（含扩展字段），按 mtime 新→旧排序。
 * 读不到任何文件返回空数组（不抛错）。
 */
async function listAllJobsFromDisk(): Promise<(DistillJob & PersistExtras)[]> {
  try {
    const dir = distillJobsDir()
    const files = await readdir(dir)
    const jobs: (DistillJob & PersistExtras)[] = []
    for (const file of files) {
      if (!file.endsWith('.json')) continue
      const jobId = file.slice(0, -5)
      const job = await loadJobFromDisk(jobId)
      if (job !== null) jobs.push(job)
    }
    return jobs
  } catch {
    return []
  }
}

// ── persist 时附加的扩展字段（不入 DistillJob wire 类型，只在磁盘存） ────────

/** job 落盘时除 DistillJob 字段外额外存的 source/author/agentId。 */
interface PersistExtras {
  source: string
  author: string
  agentId?: string
}

/** 磁盘上的完整 job 记录形状。 */
interface PersistedJobRecord extends DistillJob {
  source: string
  author: string
  agentId?: string
}

// ── 会话树枚举 ─────────────────────────────────────────────────────────────────

/**
 * 枚举一棵会话树：从根 sessionId 出发，找到它和它所有子孙会话（通过 `parentSession` 关联）。
 *
 * 用 `sessionPersistence.list()` 拿全部 header（只 stat 文件元数据、不读事件日志），
 * 然后按 `parentSession` 字段建父子索引，BFS 遍历。
 *
 * @param persistence - 会话持久化服务。
 * @param rootSessionId - 根会话 id。
 * @returns 该会话树的所有 sessionId 列表（含根）。
 */
async function enumerateSessionTree(
  persistence: PersistenceFace,
  rootSessionId: string,
): Promise<readonly string[]> {
  let snapshots: readonly SessionPersistenceSnapshot[]
  try {
    snapshots = await persistence.list()
  } catch {
    return [rootSessionId]
  }
  // parentSession → children 索引。
  const childrenOf = new Map<string, string[]>()
  for (const { header } of snapshots) {
    const id = String(header.id)
    // header.parentSession 可能是 SessionId 类型（有 .id 属性）或 string。
    const parent = header.parentSession
    const parentId = parent === undefined ? undefined : String(parent)
    if (parentId === undefined) continue
    const list = childrenOf.get(parentId)
    if (list === undefined) {
      childrenOf.set(parentId, [id])
    } else {
      list.push(id)
    }
  }
  // BFS：从根出发收集整棵树。
  const result: string[] = [rootSessionId]
  const queue: string[] = [rootSessionId]
  const seen = new Set<string>([rootSessionId])
  while (queue.length > 0) {
    const current = queue.shift()!
    const children = childrenOf.get(current)
    if (children === undefined) continue
    for (const child of children) {
      if (seen.has(child)) continue
      seen.add(child)
      result.push(child)
      queue.push(child)
    }
  }
  return result
}

/**
 * 读取一个会话的持久化事件（照 agent-service.ts 的 readPersistedEvents helper）。
 */
async function readPersistedEvents(
  persistence: PersistenceFace,
  sessionId: string,
): Promise<readonly SessionEvent[]> {
  const handle = await persistence.open(SessionId(sessionId), 'read')
  try {
    const result = await handle.read(0)
    return result.events
  } finally {
    await handle.close()
  }
}

// ── LLM 调用（照 polish-service.ts 的 generateOnline 范式 + assembler.finish 检查）──────

/**
 * LLM 提炼出的一条事实（**已解析**，含模型给的重要度与留存档）。
 *
 * 2026-12-12：旧契约只让模型输出裸字符串数组，importance 被硬编码成 5
 * （见旧 `factsToCandidates`），导致「按重要度分档」没有任何依据——A 写入方
 * 无法判断哪条该直写、哪条该进取片台复核。现在让模型显式给出这两个字段。
 */
export interface DistilledFact {
  readonly fact: string
  /** 0-100；模型未给或越界时由 {@link parseFactsEnvelope} 兜底为 {@link DEFAULT_IMPORTANCE}。 */
  readonly importance: number
  readonly retention: MemoryRetention
}

/** 留存四档（与 memory-entities 的 `memoryRetentionSchema` 同值）。 */
export type MemoryRetention = 'temporary' | 'short' | 'long' | 'permanent'

/** 模型未给 importance 时的兜底值（沿用旧硬编码值，保持向后行为）。 */
export const DEFAULT_IMPORTANCE = 5

/** 模型未给 retention 时的兜底档（沿用旧硬编码值）。 */
export const DEFAULT_RETENTION: MemoryRetention = 'short'

/**
 * 取用户配置的界面语言名（官方 locale 设置 `locale.preference`，与界面语言同源）。
 *
 * 提炼结果（fact 文本）跟随用户所选语言：设置中文就产出中文经验，不再一律英文
 * （用户 2026-12-16 报障：取片台里经验全是英文，而 UI 语言是中文）。
 * 读不到设置 / 未设偏好 → undefined（由调用方回退「跟随会话原文语言」规则）。
 */
export function configuredOutputLanguageName(ctx: Context): string | undefined {
  try {
    const settings = ctx.get('settings' as never) as unknown as { get?: (ns: string) => unknown } | undefined
    const localeId = localeIdFromSection(settings?.get?.(LOCALE_SETTINGS_NAMESPACE))
    return localeId === undefined ? undefined : languageNameOf(localeId)
  } catch {
    return undefined
  }
}

/**
 * 调用 LLM 提炼经验（**逐轮递进**）。
 *
 * 照 `polish-service.ts` 的 `generateOnline` 范式（ctx.llm.stream + BlockAssembler），
 * 但补上 `assembler.finish` 检查：如果 finish 原因是 `max-tokens`，说明输出被截断，
 * 抛错让调用方知道提炼不完整。
 *
 * ## 逐轮递进（用户 2026-12-15 定调）
 *
 * 「应该是每一轮进行一次深度提炼，获取事实后，带着事实+下一轮继续提炼，因为下一轮可能
 * **推翻**上一轮的事实，只有这样一轮一轮提炼过来，才能沉淀出真正的经验。」
 *
 * `carry` 传入上一轮为止的**已沉淀事实**（纯文本列表，无历史原文）：
 * - 模型据此判断本轮内容**推翻 / 修正 / 强化**了哪些已有事实；
 * - 输出是**完整的新事实集**（不是增量）—— 推翻了就删掉、修正了就改写、还成立就保留；
 * - 所以调用方每轮都用返回值**整体替换** carry，不做合并（合并会丢掉「推翻」语义）。
 *
 * 不传 `carry` = 无状态提取（压缩摘要提炼等一次性场景沿用该形态）。
 *
 * @param ctx - 承载 `llm` 服务的上下文。
 * @param model - 模型路由（provider / model / reasoningEffort）。
 * @param content - 待提炼的**本轮**会话内容文本。
 * @param carry - 上一轮为止已沉淀的事实（模型据此推翻/修正）；无则首次提炼。
 * @returns 提炼出的事实列表（含模型给的重要度与留存档）。
 */
async function distillViaLlm(
  ctx: Context,
  model: ProfileModel,
  content: string,
  carry?: readonly DistilledFact[],
  signal?: AbortSignal,
): Promise<readonly DistilledFact[]> {
  const llm = ctx.get('llm' as never) as unknown as LlmFace | undefined
  if (llm === undefined) throw new Error('llm 服务不可用（无法调用线上模型）')
  const outputLanguageName = configuredOutputLanguageName(ctx)
  const factLanguageRule = outputLanguageName === undefined
    ? 'Output language: write every "fact" value in the same language as the conversation transcript — do not translate it into English unless the transcript is English.'
    : `Output language: write every "fact" value in ${outputLanguageName} (the user's selected UI language), even if the transcript is in another language.`
  const system = [
    'You are a methodology distillation assistant. You are given a conversation transcript (or a compaction summary).',
    'Your memory is THIS AGENT\'S personal memory of METHODOLOGY — how to work. It is NOT project memory: what the project is, its files, its versions, its current state do NOT belong here (they live in project docs/code).',
    'Your job is NOT to summarize what happened. Your job is to extract only transferable METHODOLOGY — reusable lessons, rules, working preferences, diagnostic/verification approaches — that will still be useful in FUTURE, unrelated sessions.',
    'Durable test — keep an item only if ALL of these hold:',
    '  (1) It teaches HOW to work: a method, principle, criterion, pitfall, or working preference — not merely a fact about a project;',
    '  (2) It is still true after this task ends;',
    '  (3) A future session in a DIFFERENT project would also benefit from knowing it.',
    'DROP (never output) anything that fails the test. In particular DROP:',
    '  - Process logs: PR numbers, commits, merge commits, CI runs, workflow runs, releases, tags, "was merged", "COMPLETED", "PASSED", "EXECUTED", branch cleanups;',
    '  - Task status / action logs: what you did this session, what got deleted or updated, what is still open or pending;',
    '  - Project facts: repository/package/file paths, file names, version numbers, branch names, project-specific identifiers, current model/provider names, settings values, test counts, line numbers, file lists that change every task — these are project memory, not agent methodology;',
    '  - Restatements of the transcript, rhetorical narrative, or anything only meaningful inside this one session.',
    'A project artifact may be mentioned ONLY when it is essential evidence for a general method, and the sentence must teach the transferable method (e.g. "When a sync and async path canonicalization disagree, unify on the platform-native realpath call"). A pure project fact (e.g. "file X currently uses function Y") is dropped.',
    'Most conversations contain few or no durable methodology items. Outputting an empty array is the normal, expected result — do not pad the list.',
    'Each fact should be a concise, self-contained statement of the method that would be useful in future sessions.',
    'Output a JSON array of objects. Each object has exactly these keys:',
    '"fact" (string, the fact itself),',
    '"importance" (integer 0-100: 80-100 = a core method, discipline, or hard-won lesson that must never be forgotten; 50-70 = a useful working preference or criterion; below 40 = situational detail — omit it instead of emitting it),',
    '"retention" (one of "permanent", "long", "short", "temporary": permanent = a discipline or permanent method; long = stable working preferences; short = a phase-level method; temporary = immediate context).',
    'No markdown code fence, no extra text.',
    factLanguageRule,
    'Localize only the natural-language "fact" text; keep code identifiers, commands, file paths and the JSON keys verbatim.',
    'Example output: [{"fact":"Before declaring a test fix done, break the implementation on purpose and confirm the new assertion fails (negative control).","importance":85,"retention":"permanent"},{"fact":"User prefers concise reports that lead with the conclusion.","importance":70,"retention":"long"}]',
    'If there is nothing worth remembering, output an empty array: []',
    // —— 以下两段只在逐轮递进（carry 非空）时追加 ——
    ...(carry === undefined || carry.length === 0 ? [] : [
      '',
      'IMPORTANT — this is one turn of a long conversation, and you are also given the facts distilled from ALL PREVIOUS turns.',
      'Your output must be the COMPLETE updated fact set after this turn, not an increment:',
      '  - If this turn CONTRADICTS or INVALIDATES an existing fact (a later turn disproved it, a hypothesis was wrong, a decision was reversed), DROP it. Do not keep it "just in case".',
      '  - If this turn CORRECTS or REFINES an existing fact, rewrite it so the corrected version replaces the old one.',
      '  - Re-apply the durable test to every existing fact: if it no longer passes (it was only a past event, a stale status, situational detail, or a project fact rather than methodology), DROP it even if this turn did not mention it.',
      '  - Keep an existing fact only if it still passes the durable test and this turn does not invalidate it.',
      '  - Add any new durable methodology item this turn establishes.',
      `  - Keep the set COMPACT: at most ${DISTILL_CANDIDATE_LIMIT} facts. If there are more, keep the most important and merge related ones. A short list of real methodology is strictly better than a long list.`,
      'A fact that survived several turns is more trustworthy than one from a single turn; prefer the version that the later evidence supports.',
    ]),
  ].join(' ')
  const assembler = new BlockAssembler()
  const effort = model.reasoningEffort
  // carry 走 user message（与本轮内容并列），不是塞进 system：system 只说规则，
  // 数据一律在 user 侧，且 carry 用**压缩形式**（只带 fact 文本 + importance）——
  // 逐轮累积可能到几十条，不带 retention 等冗余字段以省预算。
  const carryBlock = carry === undefined || carry.length === 0
    ? ''
    : `\n\n=== FACTS DISTILLED FROM PREVIOUS TURNS (${carry.length}) ===\n`
      + carry.map((f, i) => `${i + 1}. ${f.fact}`).join('\n')
      + '\n=== END OF PREVIOUS FACTS ===\n'
      + '\nUpdate that set using the turn below. Output the COMPLETE updated set.'
  for await (const chunk of llm.stream({
    provider: model.provider,
    model: model.model,
    ...(effort === undefined ? {} : { reasoningEffort: ReasoningEffortId(effort) }),
    system,
    messages: [createUserMessage({ content: [{ type: 'text', text: `${content}${carryBlock}` }], source: { kind: 'system-prompt' } })],
    temperature: 0.2,
    maxTokens: DISTILL_MAX_OUTPUT_TOKENS,
    ...(signal === undefined ? {} : { signal }),
  })) {
    assembler.push(chunk as never)
  }
  // 补上 assembler.finish 检查（polish-service 缺这层）：max-tokens 说明输出被截断。
  const finish = assembler.finish
  if (finish.kind === 'max-tokens') {
    throw new Error('LLM 输出被 max-tokens 截断，提炼结果可能不完整')
  }
  const raw = assembler.blocks()
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
  return parseFactsEnvelope(raw)
}

/**
 * 整合多批提炼出的候选：去重、合并同义项、剔除只对单次会话有意义的琐碎条目。
 *
 * ## 为什么需要整合（用户 2026-12-15 定调）
 *
 * 分批提炼（「按 15~20 轮提取一次」）解决了整树一次性喂爆上下文的问题，但**同一件事会在
 * 多个批次里各被提炼一次**（例如「本项目用 pnpm」在每批都可能出现）⇒ 直接汇总会得到
 * 大量重复。故最后一步必须再过一次 LLM 做去重与合并。
 *
 * ## 硬约束
 *
 * - **不许丢经验**：整合只做「去重 / 合并 / 剔除琐碎」，调用方在整合失败时退回未整合候选。
 * - **输入有上限**（{@link DISTILL_MERGE_INPUT_LIMIT}）：整合调用本身也不能撑爆；超限时
 *   保留**靠后**的批次（近期经验更有价值）。
 * - 输出走同一个 {@link parseFactsEnvelope}（宽容解析，模型不听话也不丢整条）。
 *
 * @param ctx - 宿主 context（取 llm 服务与模型路由）。
 * @param facts - 各批汇总的候选（可能含重复）。
 * @returns 去重合并后的事实列表。
 */
async function mergeBatchedFacts(
  ctx: Context,
  facts: readonly DistilledFact[],
): Promise<readonly DistilledFact[]> {
  const llm = ctx.get('llm' as never) as unknown as LlmFace | undefined
  if (llm === undefined) throw new Error('llm 服务不可用（无法调用线上模型）')
  const model = loadPolishConfig() ?? globalDefaultModelOf(ctx)
  // 超限时保留靠后的条目（列表按批次顺序追加 ⇒ 尾部 = 近期）。
  let input = facts
  const encoded = facts.map(f => JSON.stringify(f)).join('\n')
  if (encoded.length > DISTILL_MERGE_INPUT_LIMIT) {
    const kept: DistilledFact[] = []
    let size = 0
    for (let i = facts.length - 1; i >= 0; i -= 1) {
      const line = JSON.stringify(facts[i])
      if (size + line.length > DISTILL_MERGE_INPUT_LIMIT) break
      kept.unshift(facts[i]!)
      size += line.length
    }
    input = kept
    ctx.logger?.warn?.(`memory-distill: 整合输入超限，保留靠后的 ${kept.length}/${facts.length} 条`)
  }
  const system = [
    'You are merging methodology items distilled from several consecutive segments of one long conversation.',
    'The input is a JSON array of facts; the same lesson may appear more than once because segments overlap.',
    'This is an AGENT\'s personal memory of METHODOLOGY (how to work), not project memory.',
    'Your job: deduplicate, merge near-duplicates into one better statement, drop items that are only meaningful inside one session, and drop pure project facts (paths, file names, versions, branches, statuses) that do not teach a transferable method.',
    'Keep every distinct reusable method, lesson, and working preference. Never invent facts that are not in the input.',
    'Output a JSON array of objects with exactly these keys: "fact" (string), "importance" (integer 0-100), "retention" (one of "permanent","long","short","temporary").',
    'When merging duplicates keep the highest importance and the longest retention.',
    'No markdown code fence, no extra text.',
  ].join(' ')
  const assembler = new BlockAssembler()
  const effort = model.reasoningEffort
  for await (const chunk of llm.stream({
    provider: model.provider,
    model: model.model,
    ...(effort === undefined ? {} : { reasoningEffort: ReasoningEffortId(effort) }),
    system,
    messages: [createUserMessage({
      content: [{ type: 'text', text: input.map(f => JSON.stringify(f)).join('\n') }],
      source: { kind: 'system-prompt' },
    })],
    temperature: 0.2,
    maxTokens: 4096,
  })) {
    assembler.push(chunk as never)
  }
  const finish = assembler.finish
  if (finish.kind === 'max-tokens') {
    throw new Error('LLM 整合输出被 max-tokens 截断，结果可能不完整')
  }
  const raw = assembler.blocks()
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
  const merged = parseFactsEnvelope(raw)
  // 整合返回空 = 模型没按要求输出；宁可保留未整合候选也不丢经验。
  if (merged.length === 0) throw new Error('整合返回空（模型未按契约输出），保留未整合候选')
  return merged
}

/**
 * 解析 LLM 返回的事实 JSON 数组。
 *
 * 模型可能把 JSON 包在代码块或前后加解释文字，先抓第一个平衡的 `[...]`。
 *
 * **宽容解析**（2026-12-12）：新契约要对象 `{fact, importance, retention}`，但模型
 * 可能仍回裸字符串（旧格式 / 小模型不听话）。两种都收：
 * - 裸字符串 ⇒ importance/retention 用兜底值（等同旧行为）；
 * - 对象 ⇒ 字段缺失或非法（越界 / 非整数 / 未知档位）**逐字段**回落兜底，
 *   **不丢整条** —— 一条事实的 importance 写坏了不值得丢掉它。
 *
 * @param raw - 模型原始输出。
 * @returns 事实列表；解析失败返回空数组。
 */
function parseFactsEnvelope(raw: string): readonly DistilledFact[] {
  const start = raw.indexOf('[')
  const end = raw.lastIndexOf(']')
  if (start < 0 || end <= start) return []
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as unknown
    if (!Array.isArray(parsed)) return []
    const out: DistilledFact[] = []
    for (const item of parsed) {
      if (typeof item === 'string') {
        const fact = item.trim()
        if (fact !== '') out.push({ fact, importance: DEFAULT_IMPORTANCE, retention: DEFAULT_RETENTION })
        continue
      }
      if (typeof item !== 'object' || item === null) continue
      const rec = item as { fact?: unknown; importance?: unknown; retention?: unknown }
      if (typeof rec.fact !== 'string' || rec.fact.trim() === '') continue
      out.push({
        fact: rec.fact.trim(),
        importance: normalizeImportance(rec.importance),
        retention: normalizeRetention(rec.retention),
      })
    }
    return out
  } catch {
    return []
  }
}

/** importance 归一：非有限数 / 越界 / 非整数 ⇒ 兜底值；小数四舍五入到整数。 */
function normalizeImportance(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_IMPORTANCE
  const n = Math.round(value)
  if (n < 0 || n > 100) return DEFAULT_IMPORTANCE
  return n
}

/** retention 归一：未知档位 ⇒ 兜底档。 */
function normalizeRetention(value: unknown): MemoryRetention {
  if (value === 'temporary' || value === 'short' || value === 'long' || value === 'permanent') return value
  return DEFAULT_RETENTION
}

// ── 候选生成 ───────────────────────────────────────────────────────────────────

/**
 * 把 LLM 产出的事实列表转成候选对象。
 *
 * 每条候选 id = `${jobId}:${index}`，state 固定 'pending'（等用户取舍）。
 * importance / retention **取模型给的值**（经 {@link parseFactsEnvelope} 归一）。
 */
function factsToCandidates(jobId: string, facts: readonly DistilledFact[]): DistillCandidate[] {
  return facts.map((f, index) => ({
    id: `${jobId}:${index}`,
    fact: f.fact,
    importance: f.importance,
    retention: f.retention,
    state: 'pending' as const,
  }))
}

/**
 * 提炼结果 → 候选（**确定性收口**：先剔过程流水，再截断到上限）。
 *
 * 提取提示词已经要求模型只产出跨会话仍成立的经验；这里兜住模型不听话的
 * 情况（2026-12-17 用户报障：一次手动沉淀产出 122 条候选，其中约 66 条是
 * PR/commit/CI/发版/任务流水）。被过滤/折叠的条数经 `phase` 告知用户，不静默。
 *
 * @param jobId - 任务 id。
 * @param facts - LLM 产出的全部事实（按原顺序）。
 * @returns 候选 + phase 文本。
 */
function refineFactsToCandidates(
  jobId: string,
  facts: readonly DistilledFact[],
): { candidates: DistillCandidate[]; phase: string } {
  const refined = refineDistilledFacts(facts)
  const candidates = factsToCandidates(jobId, refined.kept)
  return {
    candidates,
    phase: candidatePhaseText(
      candidates.length,
      refined.droppedEphemeral.length,
      refined.droppedOverflow.length,
      refined.droppedProjectFacts.length,
    ),
  }
}

// ── A 写入方（会话沉淀器，2026-12-12）─────────────────────────────────────────

/** A 写入方一次运行的入参。 */
export interface AutoWriterInput {
  /** 刚结束一轮的会话 id。 */
  readonly sessionId: string
  /** 那一轮的轮次号（`turn/end` 事件的 `turn`）。 */
  readonly turn: number
  /** 已解析的记忆配置（由调用方从 settings scope 读出）。 */
  readonly config: {
    readonly autoWriterEnabled: boolean
    readonly autoWriterReviewThreshold: number
    readonly autoWriterNotify: boolean
    readonly distillModel: { provider: string; model: string; reasoningEffort?: string } | null
  }
}

/** A 写入方需要的能力面（窄化，避免耦合实现包）。 */
interface AutoWriterFaces {
  readonly memory: MemoryFace | undefined
  readonly persistence: PersistenceFace | undefined
}

/**
 * A 写入方：会话一轮结束时提炼记忆，**按重要度分档**落库。
 *
 * - `importance < 阈值` ⇒ **直写** `putFact`；
 * - `importance >= 阈值` ⇒ **进候选**，由用户在取片台复核。
 *
 * **fire-and-forget**：调用方不 await（`session/event` 的返回值被 void 丢弃，
 * 无法阻塞），内部异步执行。任何失败都**静默降级** —— 自动写入是后台动作，
 * 不该因为它失败而打扰用户或影响会话。
 *
 * **只在 `turn/end` 的 `reason.kind === 'completed'` 时由调用方触发**：
 * aborted / error / interrupted 的轮次不该沉淀（那是失败现场，不是经验）。
 *
 * @param ctx - 承载 `llm` / `memory` / `sessionPersistence` 的上下文。
 * @param input - 会话 id + 轮次 + 已解析配置。
 */
export function runAutoWriterOnTurnEnd(ctx: Context, input: AutoWriterInput): void {
  const { sessionId, turn, config } = input
  // 配置闸门（enabled + 配了模型）：不满足 ⇒ 静默不跑，连会话都不读。
  if (!shouldRunAutoWriter(config, 'gate')) return
  const memory = ctx.get('memory' as never) as unknown as MemoryFace | undefined
  if (memory === undefined) return
  const persistence = ctx.get('sessionPersistence' as never) as unknown as PersistenceFace | undefined
  if (persistence === undefined) return
  // 记忆策略 scope==='none' 的 profile 跳过（chat 模式不产沉淀，同 autoDistillOnCompaction）。
  const sessionEntry = findSession(sessionId)
  if (sessionEntry !== undefined) {
    const profile = loadProfile(sessionEntry.profileId)
    if (profile?.memoryPolicy?.scope === 'none') return
  }
  void (async () => {
    try {
      // 1. 只读这一轮的内容（不是整棵树 —— 每轮都跑，读全树会越来越贵）。
      const events = await readPersistedEvents(persistence, sessionId)
      const content = eventsToTextForTurn(events, turn)
      // 内容闸门（空内容 ⇒ 不跑）：配置闸门已过，这里再判一次内容。
      if (!shouldRunAutoWriter(config, content)) return
      // 2. LLM 提炼（用**记忆专用模型**，不再回落全局默认）。
      const facts = await distillViaLlmSafe(ctx, content, config.distillModel ?? undefined)
      if (facts.length === 0) return
      // 2b. 确定性收口（2026-12-17）：过程流水/任务状态不进直写、不进取片台。
      //     A 写入方没有 carry，提示词已经要求模型只产出耐用经验；这里兜住不听话的情况。
      const refined = refineDistilledFacts(facts)
      const reusable = refined.kept
      if (reusable.length === 0) return
      // 3. 分档。
      const split = splitByImportance(reusable, config.autoWriterReviewThreshold)
      // 4. 直写（逐条 putFact；单条失败不中断后续）。
      const source = `auto-writer:${sessionId}`
      const author = `agent:${sessionId}`
      let written = 0
      let rejected = 0
      for (const f of split.direct) {
        try {
          const result = await memory.putFact({
            fact: f.fact,
            importance: f.importance,
            source,
            author,
            retention: f.retention,
          })
          if (result.rejected.length === 0) written += 1
          else rejected += 1
        } catch {
          // 单条写入失败不中断后续（逐条 putFact 语义）。
          rejected += 1
        }
      }
      // 5. 待复核的建 job（走既有候选流程，用户在取片台取舍）。
      if (split.review.length > 0) {
        const jobId = newJobId()
        const candidates = factsToCandidates(jobId, split.review)
        const job: DistillJob & PersistExtras = {
          jobId,
          status: 'done',
          factCount: candidates.length,
          phase: candidatePhaseText(
            candidates.length,
            refined.droppedEphemeral.length,
            refined.droppedOverflow.length,
            refined.droppedProjectFacts.length,
          ),
          sessionId,
          candidates,
          origin: 'auto',
          source,
          author,
        }
        distillJobs.set(jobId, job)
        distillJobStamps.set(jobId, Date.now())
        emitDistillCompleted(ctx, { jobId, sessionId, factCount: candidates.length })
        await persistJob(job)
      }
      // 6. 直写完成事件（渲染层挂常驻条）。只在真写了东西时发。
      const outcome = buildOutcome(split, written, rejected)
      if (outcome.written > 0 && config.autoWriterNotify) {
        emitAutoWritten(ctx, { sessionId, written: outcome.written, rejected: outcome.rejected, reviewCount: outcome.reviewCount })
      }
    } catch (e) {
      // 自动写入失败：**不弹错、不阻塞会话**（用户没主动触发）—— 但**必须留日志**。
      // 完全静默会让「A 没跑」无法诊断（2026-12-12 实机：一轮 turn/end 没产出候选，
      // 日志里什么都没有，只能靠排除法猜是 LLM 调用失败）。
      console.warn(
        `[corum-agent] A 写入方失败（已静默降级，不影响会话）: session=${sessionId} turn=${turn}`,
        e instanceof Error ? e.message : String(e),
      )
    }
  })()
}

/**
 * 取某一轮的内容文本（只 user/assistant 的文本，工具调用不提取）。
 *
 * **按事件区间精确取**，不靠字段猜：`turn/start{turn}` 与下一个 `turn/start`
 * （或 `turn/end{turn}`）之间的事件就是那一轮。
 *
 * 为什么不用 `user/message` 上的 turn 字段：它的 data 是 `UserMessage` 本身，
 * **不带 turn**（见 dsh-session types:295），所以区间法是唯一可靠口径。
 *
 * 与 {@link eventsToText} 同口径（只取消息文本、工具调用不提取），区别是限定轮次：
 * A 每轮都跑，读全量会随会话增长越来越贵。
 */
function eventsToTextForTurn(events: readonly SessionEvent[], turn: number): string {
  const lines: string[] = []
  let inTurn = false
  for (const event of events) {
    if (event.type === 'turn/start') {
      // 进入目标轮次；遇到更大的轮次即结束。
      inTurn = event.data.turn === turn
      continue
    }
    if (!inTurn) continue
    if (event.type === 'turn/end') {
      if (event.data.turn === turn) break
      continue
    }
    if (event.type === 'user/message') {
      const text = extractMessageText(event.data)
      if (text !== '') lines.push(`用户: ${text}`)
    } else if (event.type === 'assistant/message') {
      const text = extractMessageText(event.data)
      if (text !== '') lines.push(`助手: ${text}`)
    }
  }
  return lines.join('\n')
}

/**
 * 把事件按**轮次**分组成批次（供分批提炼）。
 *
 * ## 为什么必须分批（2026-12-15 用户定调 + 实测）
 *
 * 整棵会话树一次性喂给 LLM 会**撑爆上下文**：实测 `corum-task-28f61f1e` 的
 * `eventsToText` 输出 **1,255,759 字符 ≈ 31.4 万 tokens**，而 `distillViaLlm` 的输出
 * 上限只有 `maxTokens: 2048` ⇒ 模型对超大输入判「无可值得记的」，10 次手动沉淀
 * **全部 0 候选**（而这些会话实际有 1702 条助手文本、30 万字符可见内容）。
 *
 * 按轮次分批后同样一个会话：238 轮 ÷ 15 轮/批 ≈ 16 批，每批约 3.6 万字符（≈ 9000 tokens），
 * 远低于上下文窗口。
 *
 * ## 口径
 *
 * - 只收 `turn/start` 出现过的轮次（有内容的轮次才进批，空轮次不占批次）。
 * - 批次大小由 {@link DISTILL_TURNS_PER_BATCH} 定；**最后一批可以更小**（不足一批也发）。
 * - 轮次号升序，保证批次顺序 = 会话时间顺序（整合时依赖这个顺序）。
 * - **没有 `turn/start` 的消息不能丢**（2026-12-15 实测）：单测夹具与旧格式会话只有
 *   `user/assistant message`、没有任何 turn 事件 ⇒ 若严格按 turn 分组会**静默丢掉全部内容**。
 *   故未归属任何轮次的消息收进一个兜底批次（turn 号 `Number.MAX_SAFE_INTEGER`，排在最后）。
 *
 * @param events - 单个会话的事件列表。
 * @returns 批次数组，每批是「轮次号 → 该轮文本」的有序列表。
 */
/**
 * 把事件按**轮次**分组，返回扁平的「轮次号 → 该轮文本」列表（时间升序）。
 *
 * 逐轮递进提炼的输入源：{@link runManualDistill} 逐个喂给 LLM（每轮带上一轮的 carry）。
 * 无 `turn/start` 的消息（旧格式/夹具）收进一个兜底轮次排在最后 —— **不静默丢内容**。
 *
 * @param events - 单个会话的事件列表。
 * @returns 轮次列表（按轮次号升序；空轮次已过滤）。
 */
function groupTurns(events: readonly SessionEvent[]): { turn: number; text: string }[] {
  // 轮次号 → 该轮的行（保序）。用 Map 而非数组下标：轮次号不保证连续。
  const byTurn = new Map<number, string[]>()
  /** 未归属任何轮次的消息（无 turn/start 的旧格式/夹具）收进兜底轮次。 */
  const orphan: string[] = []
  let current: number | null = null
  for (const event of events) {
    if (event.type === 'turn/start') {
      current = event.data.turn
      if (!byTurn.has(current)) byTurn.set(current, [])
      continue
    }
    if (event.type === 'turn/end') {
      current = null
      continue
    }
    const lines = current === null ? orphan : byTurn.get(current)
    if (lines === undefined) continue
    if (event.type === 'user/message') {
      const text = extractMessageText(event.data)
      if (text !== '') lines.push(`用户: ${text}`)
    } else if (event.type === 'assistant/message') {
      const text = extractMessageText(event.data)
      if (text !== '') lines.push(`助手: ${text}`)
    }
  }
  const turns = [...byTurn.entries()]
    .map(([turn, lines]) => ({ turn, text: lines.join('\n') }))
    .filter(entry => entry.text.trim() !== '')
    .sort((a, b) => a.turn - b.turn)
  if (orphan.length > 0) turns.push({ turn: Number.MAX_SAFE_INTEGER, text: orphan.join('\n') })
  return turns
}

/**
 * 把事件按**轮次**分组成批次（供分批提炼）。
 */
function groupTurnsIntoBatches(events: readonly SessionEvent[]): { turn: number; text: string }[][] {
  const turns = groupTurns(events)

  const batches: { turn: number; text: string }[][] = []
  // **双约束**分批：轮数上限 ∩ 字符预算（实测只按轮数会让 3/882 个会话单批仍 >12 万字符）。
  // 单轮就超预算时该轮独占一批（不能再切——切开会丢上下文；由 max-tokens 守卫兜住）。
  let batch: { turn: number; text: string }[] = []
  let size = 0
  for (const entry of turns) {
    if (batch.length > 0 && (batch.length >= DISTILL_TURNS_PER_BATCH || size + entry.text.length > DISTILL_BATCH_CHAR_BUDGET)) {
      batches.push(batch)
      batch = []
      size = 0
    }
    batch.push(entry)
    size += entry.text.length
  }
  if (batch.length > 0) batches.push(batch)
  return batches
}

/**
 * 发射 `corum/memory/auto-written` 事件（载荷非法时跳过 + warn，不让 lossless 校验炸掉异步体）。
 */
function emitAutoWritten(
  ctx: Context,
  payload: { readonly sessionId: string; readonly written: number; readonly rejected: number; readonly reviewCount: number },
): void {
  if (
    typeof payload.sessionId !== 'string' || payload.sessionId.trim() === ''
    || !Number.isFinite(payload.written) || !Number.isFinite(payload.rejected) || !Number.isFinite(payload.reviewCount)
  ) {
    console.warn('[corum-agent] 跳过 corum/memory/auto-written emit（载荷非法）:', payload)
    return
  }
  (ctx.emit as never as (event: string, data: unknown) => void)('corum/memory/auto-written', payload)
}

// ── 公开 API ───────────────────────────────────────────────────────────────────

/**
 * 自动沉淀：压缩完成时提炼被压缩内容生成候选（不直接写记忆）。
 *
 * fire-and-forget：调用方不 await，内部异步执行，完成后 emit `corum/distill/completed`。
 * 不阻塞压缩流程。候选落盘持久化，用户可经 `distillListPending` / `distillCommit` 取舍。
 *
 * **跳过条件**（2026-11 新增）：`profile.memoryPolicy?.scope === 'none'` 时跳过
 * （chat 模式不产沉淀；判据同 {@link shouldSkipMemory}）。
 *
 * @param ctx - 承载 `llm` / `memory` / `sessionPersistence` 的上下文。
 * @param input - 压缩完成信息（sessionId / shadowedSeqs / summary）。
 */
export function autoDistillOnCompaction(ctx: Context, input: AutoDistillInput): void {
  const { sessionId, summary } = input
  if (summary.trim() === '') return
  // 记忆策略 scope==='none' 的 profile 跳过自动沉淀（chat 模式不产沉淀）。
  // 照 memory-recall.ts shouldSkipMemory 的同款判据读 profile.memoryPolicy?.scope。
  // 通过 sessionId → findSession → profileId → loadProfile 解析 profile
  // （与 isAutoDistillEnabled 读 settings scope 同属「创建前读配置决定是否跳过」的路径）。
  const sessionEntry = findSession(sessionId)
  if (sessionEntry !== undefined) {
    const profile = loadProfile(sessionEntry.profileId)
    if (profile?.memoryPolicy?.scope === 'none') return
  }
  const memory = ctx.get('memory' as never) as unknown as MemoryFace | undefined
  if (memory === undefined) return
  const jobId = newJobId()
  const source = `auto-compress:${sessionId}`
  const author = `agent:${sessionId}`
  // fire-and-forget：不 await，不阻塞压缩。
  void (async () => {
    try {
      // 先清除同来源的旧记忆（避免重复沉淀堆积）。
      await memory.deleteBySource(source)
      // 用压缩摘要作为提炼输入（比读 shadowedSeqs 对应的事件更高效）。
      const facts = await distillViaLlmSafe(ctx, summary)
      const { candidates, phase } = refineFactsToCandidates(jobId, facts)
      const job: DistillJob & PersistExtras = {
        jobId,
        status: 'done',
        factCount: candidates.length,
        phase,
        sessionId,
        ...(candidates.length === 0 ? {} : { candidates }),
        origin: 'auto',
        source,
        author,
      }
      distillJobs.set(jobId, job)
      distillJobStamps.set(jobId, Date.now())
      emitDistillCompleted(ctx, { jobId, sessionId, factCount: candidates.length })
      await persistJob(job)
    } catch {
      // 自动沉淀失败静默降级（不阻塞压缩、不弹错——用户没主动触发）。
    }
  })()
}

/**
 * 手动沉淀：对整棵会话树回放做沉淀。
 *
 * 异步 jobId 模式（照 artgen/ollama 的 start/status 拆分）：
 * - `distillStart` 调本函数，立即返回 `{ jobId }`。
 * - `distillStatus({ jobId })` 轮询进度/结果。
 * - `distillCancel({ jobId })` 取消。
 *
 * @param ctx - 承载 `llm` / `memory` / `sessionPersistence` 的上下文。
 * @param input - 手动沉淀入参（sessionId）。
 * @returns jobId。
 */
export function startManualDistill(ctx: Context, input: ManualDistillInput): { jobId: string; distillSessionId?: string } {
  // 防御校验（2026-11-19 BUG-5 同批）：RPC 层若把 sessionId 传成 undefined
  // （典型成因：wire 双层包装 `{input:{sessionId}}` → 服务端解出 undefined），
  // 旧实现在这里静默建 job、跑到 emit 才由 lossless 校验炸掉整个 job。
  // 现在入口即 fail-loud：抛可读错误，不建 job、不落盘、不 emit。
  assertSessionId(input?.sessionId, 'distillStart')
  const jobId = newJobId()
  const distillSessionId = createDistillSessionForJob(ctx, jobId, input.sessionId)
  const job: DistillJob & PersistExtras = {
    jobId,
    status: 'running',
    factCount: 0,
    phase: '初始化',
    sessionId: input.sessionId,
    origin: 'manual',
    source: `manual-distill:${input.sessionId}`,
    author: 'user',
    ...(distillSessionId === undefined ? {} : { distillSessionId }),
  }
  distillJobs.set(jobId, job)
  // 新 job 尚无磁盘文件 ⇒ 用当前时刻作 stamp（此后 persistJob 写盘的 mtime
  // 一定更大，不会被误判为「磁盘没更新」）。见 distillJobStamps。
  distillJobStamps.set(jobId, Date.now())
  distillAbortControllers.set(jobId, new AbortController())
  void runManualDistill(ctx, job, input)
  return { jobId, ...(distillSessionId === undefined ? {} : { distillSessionId }) }
}

/**
 * 为一次手动提炼新建「提炼会话」（live Session，占侧栏一条会话 + 中间区域展示过程）。
 *
 * - 会话 id = `corum-distill-<jobId 后缀>`（侧栏可见性靠该前缀 + 非 blank）。
 * - 首条事件 append `turn/start`：官方 sessionListMetadata 投影只在 turn/start 上把
 *   blank 翻 false（否则侧栏会把它当空会话滤掉、对话区也只显示新建页）。
 * - 标题走 sessionTitle 服务（可选；缺席/失败不阻断，回落会话 id）。
 * - 任何失败返回 undefined（提炼本身不受影响，UI 回落旧取片台打开方式）。
 */
function createDistillSessionForJob(ctx: Context, jobId: string, sourceSessionId: string): string | undefined {
  const sessions = ctx.get('sessions' as never) as unknown as SessionsCreateFace | undefined
  if (sessions === undefined || typeof sessions.create !== 'function') return undefined
  const id = distillSessionIdOf(jobId)
  try {
    const cwd = findSession(sourceSessionId)?.cwd ?? corumHome()
    const session = sessions.create(SessionId(id), { meta: { cwd } })
    session.append?.('turn/start', { turn: 1 })
    try {
      const titles = ctx.get('sessionTitle' as never) as unknown as {
        rename?: (session: unknown, title: string) => unknown
      } | undefined
      titles?.rename?.(session, '经验提炼')
    } catch {
      /* 标题失败不阻断（回落会话 id 展示） */
    }
    return id
  } catch (e) {
    ctx.logger?.warn?.(`memory-distill: 创建提炼会话失败（不阻断提炼）：${e instanceof Error ? e.message : String(e)}`)
    return undefined
  }
}

/**
 * 取消收尾：把**已提炼的 carry 事实**转成候选留在 job 里（供取片台取舍）。
 *
 * 取消不再丢进度：停止后已提炼的经验仍进候选（状态 pending），落盘由外层
 * finally 的 persistJob 统一完成。
 */
function finalizeCancelledJob(job: DistillJob & PersistExtras, carry: readonly DistilledFact[]): void {
  const refined = refineDistilledFacts(carry)
  const candidates = refined.kept.length > 0 ? factsToCandidates(job.jobId, refined.kept) : []
  job.stopping = false
  job.factCount = candidates.length
  job.factsSoFar = candidates.length
  if (candidates.length > 0) {
    job.candidates = candidates
    const droppedProjectNotes = refined.droppedProjectFacts.length > 0
      ? `（另有 ${refined.droppedProjectFacts.length} 条项目事实已过滤）`
      : ''
    job.phase = `已停止 · 已提炼 ${candidates.length} 条候选${droppedProjectNotes}`
  } else {
    job.phase = '已停止（尚未提炼出经验）'
  }
}

/** 手动沉淀的异步执行体。 */
async function runManualDistill(ctx: Context, job: DistillJob & PersistExtras, input: ManualDistillInput): Promise<void> {
  const { sessionId } = input
  const memory = ctx.get('memory' as never) as unknown as MemoryFace | undefined
  if (memory === undefined) {
    job.status = 'error'
    job.error = '记忆服务不可用'
    job.phase = '失败'
    scheduleCleanup(job.jobId)
    await persistJob(job)
    return
  }
  try {
    const persistence = ctx.get('sessionPersistence' as never) as unknown as PersistenceFace | undefined
    if (persistence === undefined) {
      job.status = 'error'
      job.error = '会话持久化服务不可用'
      job.phase = '失败'
      scheduleCleanup(job.jobId)
      await persistJob(job)
      return
    }
    // 0. 解析本次使用的模型：展示在提炼会话里，并固定给每一轮（多轮解析结果一致）。
    const model = loadPolishConfig() ?? globalDefaultModelOf(ctx)
    job.model = `${model.provider} · ${model.model}`
    // 1. 枚举会话树。
    job.phase = '枚举会话树'
    // 2. 拉取所有 session 回放，按**轮次分批**（不整树合并——那会撑爆上下文，见
    //    {@link groupTurnsIntoBatches} 的实测数据）。
    job.phase = `回放会话树`
    const turns: { turn: number; text: string }[] = []
    for (const sid of await enumerateSessionTree(persistence, sessionId)) {
      if (job.status === 'cancelled') {
        finalizeCancelledJob(job, [])
        return
      }
      try {
        const events = await readPersistedEvents(persistence, sid)
        for (const entry of groupTurns(events)) turns.push(entry)
      } catch {
        // 单个会话读失败不中断（照 readPersistedEvents 容错）。
      }
    }
    if (turns.length === 0) {
      job.status = 'done'
      job.factCount = 0
      job.factsSoFar = 0
      job.totalRounds = 0
      job.phase = '无可提炼内容'
      emitDistillCompleted(ctx, { jobId: job.jobId, sessionId, factCount: 0 })
      scheduleCleanup(job.jobId)
      await persistJob(job)
      return
    }
    job.totalRounds = turns.length
    // 3. 合并已自动沉淀内容（同来源旧记忆先清除，避免重复）。
    job.phase = '清除旧沉淀'
    await memory.deleteBySource(job.source)
    // 4. **逐轮递进**提炼（用户 2026-12-15 定调：「每一轮进行一次深度提炼，获取事实后，
    //    带着事实+下一轮继续提炼，因为下一轮可能**推翻**上一轮的事实」）。
    //
    //    第 N 轮把「上一轮为止的已沉淀事实」当 carry 一起喂进去，模型输出**完整的
    //    新事实集**（推翻的删掉 / 修正的改写 / 仍成立的保留 / 新增的加上），本轮返回值
    //    **整体替换** carry —— 不做合并，合并会丢掉「推翻」语义。
    //
    //    ⚠️ 单轮失败：carry **保持上一轮的值**（不能清空——后续轮次仍需它做推翻依据）。
    //    返回空但已有 carry ⇒ 疑解析失败，同样保留上一轮。
    let carry: readonly DistilledFact[] = []
    const signal = distillAbortControllers.get(job.jobId)?.signal
    for (const [index, turn] of turns.entries()) {
      if (job.status === 'cancelled') {
        finalizeCancelledJob(job, carry)
        return
      }
      job.round = index + 1
      job.totalRounds = turns.length
      job.factsSoFar = carry.length
      job.phase = `逐轮提炼中（${index + 1}/${turns.length} 轮，已沉淀 ${carry.length} 条）`
      try {
        const next = await distillViaLlmSafe(ctx, turn.text, model, carry, signal)
        if (next.length === 0 && carry.length > 0) {
          ctx.logger?.warn?.(`memory-distill: 第 ${index + 1}/${turns.length} 轮返回空但已有 ${carry.length} 条 carry，疑解析失败 ⇒ 保留上一轮事实`)
        } else {
          carry = next
        }
      } catch (e) {
        ctx.logger?.warn?.(`memory-distill: 第 ${index + 1}/${turns.length} 轮提炼失败（保留已有 ${carry.length} 条）：${e instanceof Error ? e.message : String(e)}`)
      }
      job.factsSoFar = carry.length
      job.facts = carry.slice(0, DISTILL_FACTS_PREVIEW_LIMIT).map(f => f.fact)
    }
    if (job.status === 'cancelled') {
      finalizeCancelledJob(job, carry)
      return
    }
    // 5. 逐轮递进的结果本身就是「按时间推进已收敛」的事实集 —— **不再做整合**
    //    （整合的职责是跨批去重；逐轮模式下推翻/合并已在每轮内完成，再整合反而会
    //    丢掉「后来被推翻」的时间语义）。
    //    ⚠️ 中途**不** persistJob：本函数只在 finally 落盘一次（进度靠内存 job.phase +
    //    `getDistillJob` 的内存热缓存读）。中途落盘会在 `scheduleCleanup` 已删目录的场景
    //    抛 ENOENT 炸掉整个 job（2026-12-15 实测：单测夹具正是这种形态）。
    const facts: readonly DistilledFact[] = carry
    // 6. 生成候选（不直接写记忆——用户经 distillCommit 确认）。
    //    确定性收口：剔除过程流水 + 按重要度截断到上限（2026-12-17 用户报障：
    //    一次手动沉淀产出 122 条，其中大量是 PR/commit/CI/发版/任务流水）。
    const { candidates, phase } = refineFactsToCandidates(job.jobId, facts)
    job.status = 'done'
    job.factCount = candidates.length
    job.factsSoFar = candidates.length
    job.facts = candidates.slice(0, DISTILL_FACTS_PREVIEW_LIMIT).map(c => c.fact)
    job.phase = phase
    if (candidates.length > 0) job.candidates = candidates
    emitDistillCompleted(ctx, { jobId: job.jobId, sessionId, factCount: candidates.length })
  } catch (e) {
    job.status = 'error'
    job.error = e instanceof Error ? e.message : String(e)
    job.phase = '失败'
  } finally {
    distillAbortControllers.delete(job.jobId)
    scheduleCleanup(job.jobId)
    await persistJob(job)
  }
}

/**
 * 安全的 LLM 提炼调用：取模型路由（记忆专用 > polish 配置 > 全局默认），失败抛错。
 *
 * @param modelOverride - 记忆专用模型（用户在记忆设置里显式配的）；给了就**优先**，
 *   不再回落 —— 用户配了专用模型就是要它，别让 polish 配置盖掉。
 * @param carry - 逐轮递进已沉淀事实（整组喂给模型，让它输出完整更新集）。
 * @param signal - 取消信号（`cancelDistillJob` abort 在飞 LLM 流）。
 */
async function distillViaLlmSafe(
  ctx: Context,
  content: string,
  modelOverride?: ProfileModel,
  carry?: readonly DistilledFact[],
  signal?: AbortSignal,
): Promise<readonly DistilledFact[]> {
  const model: ProfileModel = modelOverride ?? loadPolishConfig() ?? globalDefaultModelOf(ctx)
  return distillViaLlm(ctx, model, content, carry, signal)
}

/**
 * 取全局默认模型路由（照 polish-service 的回落口径）。
 */
function globalDefaultModelOf(ctx: Context): ProfileModel {
  const sel = (ctx as unknown as { agentDefaultModel?: { currentSelection: () => ProfileModel } }).agentDefaultModel?.currentSelection()
  if (sel !== undefined) return sel
  throw new Error('未配置 AI 模型：请在「设置 → 扩展 → AI 润色」选择模型，或配置全局默认模型')
}

/**
 * 查询 distill 任务状态。
 *
 * 内存 Map 是热缓存；miss 时回读磁盘（getDistillJob miss → loadJobFromDisk）。
 * @param jobId - distillStart 返回的 jobId。
 * @returns 任务快照；内存和磁盘都找不到返回 null。
 */
export async function getDistillJob(jobId: string): Promise<DistillJob | null> {
  // BUG-6 修复：内存命中也要校验磁盘 mtime（resolveJob），否则磁盘被外部改写后
  // 本 RPC 与纯扫盘的 distillListPending 会对同一 job 给出两份不同快照。
  const job = await resolveJob(jobId)
  return job === null ? null : { ...job }
}

/**
 * 取消 distill 任务。
 * @param jobId - 要取消的任务 id。
 * @returns 是否成功标记为取消（任务不存在或已结束返回 false）。
 */
export function cancelDistillJob(jobId: string): boolean {
  const job = distillJobs.get(jobId)
  if (job === undefined) return false
  if (job.status !== 'running') return false
  job.status = 'cancelled'
  // stopping=true：取消已受理、本轮 LLM 还没收尾（提炼会话视图据此显示「正在停止…」，
  // 等 runManualDistill 走到收尾点把已提炼的 carry 事实落成候选后翻回 false）。
  job.stopping = true
  job.phase = '正在停止…'
  // abort 在飞的 LLM 流（随时能停，不等当前轮模型跑完）。
  distillAbortControllers.get(jobId)?.abort()
  return true
}

// ── 候选取舍：commit / discard / replay / listPending ─────────────────────────

/** distillCommit 入参的单条编辑项（与 contract 同步）。 */
interface DistillCommitItem {
  id: string
  fact: string
  importance: number
  retention: 'temporary' | 'short' | 'long' | 'permanent'
}

/**
 * 确认写入候选经验：把用户确认（可编辑）的候选写入记忆底座。
 *
 * - 只写 `state==='pending'` 且 id 在 items 里的候选。
 * - 幂等：重复 commit 不重写（state 已是 committed 的跳过）。
 * - 用 items 里的编辑后值调 `memory.putFact`，source/agentId 用 job 存的，author 统一 'user'。
 * - 成功后候选 state='committed' 并落盘。
 * - 单条失败不中断（逐条 putFact 语义）。
 *
 * @param ctx - 承载 `memory` 服务的上下文。
 * @param input - jobId + 确认的 items。
 * @returns `{ written, failed }`。
 */
export async function distillCommit(
  ctx: Context,
  input: { jobId: string; items: readonly DistillCommitItem[] },
): Promise<{ written: number; failed: number }> {
  const job = await getDistillJobWithExtras(input.jobId)
  if (job === null || job.candidates === undefined) return { written: 0, failed: 0 }
  const memory = ctx.get('memory' as never) as unknown as MemoryFace | undefined
  if (memory === undefined) return { written: 0, failed: input.items.length }
  // 按 id 索引 items（用户编辑后的值）。
  const itemsById = new Map<string, DistillCommitItem>()
  for (const item of input.items) itemsById.set(item.id, item)
  let written = 0
  let failed = 0
  for (const candidate of job.candidates) {
    // 只处理 pending 且 id 在 items 里的。
    if (candidate.state !== 'pending') continue
    const item = itemsById.get(candidate.id)
    if (item === undefined) continue
    try {
      const result = await memory.putFact({
        fact: item.fact,
        importance: item.importance,
        source: job.source,
        ...(job.agentId === undefined ? {} : { agentId: job.agentId }),
        author: 'user',
        retention: item.retention,
      })
      if (result.rejected.length === 0) {
        candidate.state = 'committed'
        // 同步用户编辑后的值（fact/importance/retention 可能在确认时被改）。
        candidate.fact = item.fact
        candidate.importance = item.importance
        candidate.retention = item.retention
        written += 1
      } else {
        failed += 1
      }
    } catch {
      // 单条写入失败不中断后续（逐条 putFact 语义）。
      failed += 1
    }
  }
  await persistJob(job)
  return { written, failed }
}

/**
 * 丢弃候选经验：把候选标记为 discarded（不写入记忆）。
 *
 * - 不传 candidateIds = 全部 pending 候选。
 * - 置 state='discarded' 并落盘。
 *
 * @param input - jobId + 可选的 candidateIds。
 * @returns `{ discarded }` 被标记为 discarded 的条数。
 */
export async function distillDiscard(
  input: { jobId: string; candidateIds?: readonly string[] },
): Promise<{ discarded: number }> {
  const job = await getDistillJobWithExtras(input.jobId)
  if (job === null || job.candidates === undefined) return { discarded: 0 }
  const ids = input.candidateIds === undefined ? undefined : new Set(input.candidateIds)
  let discarded = 0
  for (const candidate of job.candidates) {
    if (candidate.state !== 'pending') continue
    if (ids !== undefined && !ids.has(candidate.id)) continue
    candidate.state = 'discarded'
    discarded += 1
  }
  if (discarded > 0) await persistJob(job)
  return { discarded }
}

/**
 * 回放会话消息：复用 readPersistedEvents + extractMessageText。
 *
 * 只取 user/assistant 非空文本，最多返回最近 500 条。读不到返回空数组不抛错。
 *
 * @param ctx - 承载 `sessionPersistence` 服务的上下文。
 * @param input - sessionId。
 * @returns `{ messages }`。
 */
export async function distillReplay(
  ctx: Context,
  input: { sessionId: string },
): Promise<{ messages: readonly { role: 'user' | 'assistant'; text: string; seq: number }[] }> {
  const persistence = ctx.get('sessionPersistence' as never) as unknown as PersistenceFace | undefined
  if (persistence === undefined) return { messages: [] }
  let events: readonly SessionEvent[]
  try {
    events = await readPersistedEvents(persistence, input.sessionId)
  } catch {
    return { messages: [] }
  }
  const messages: { role: 'user' | 'assistant'; text: string; seq: number }[] = []
  for (const event of events) {
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
    const text = extractMessageText(event.data)
    if (text.trim() === '') continue
    const role = event.type === 'user/message' ? 'user' as const : 'assistant' as const
    const seq = typeof event.seq === 'number' ? event.seq : 0
    messages.push({ role, text, seq })
  }
  // 最近 500 条（按 seq 降序取后反转回升序——保留最后 500 条）。
  const recent = messages.length > 500 ? messages.slice(-500) : messages
  return { messages: recent }
}

/**
 * 列出含 pending 候选的沉淀任务（从磁盘恢复）。
 *
 * 扫磁盘 job 文件，返回含至少一条 pending 候选的 job（新→旧，上限 20）。
 * 注意：此函数扫磁盘，调用方应缓存结果而非高频调用。
 *
 * @returns `{ jobs }`。
 */
export async function distillListPending(): Promise<{ jobs: readonly DistillJob[] }> {
  const all = await listAllJobsFromDisk()
  const withPending = all.filter(
    job => job.candidates !== undefined && job.candidates.some(c => c.state === 'pending'),
  )
  // 新→旧：按 jobId 里的时间戳降序（jobId 形如 `distill-<ts>-<rand>`）。
  withPending.sort((a, b) => b.jobId.localeCompare(a.jobId))
  return { jobs: withPending.slice(0, 20) }
}

/**
 * 内部：取 job（含 source/author/agentId 扩展字段）——内存优先，miss 回读磁盘。
 * commit/discard 需要扩展字段，故不能只用返回 DistillJob 的 getDistillJob。
 */
async function getDistillJobWithExtras(jobId: string): Promise<(DistillJob & PersistExtras) | null> {
  // 与 getDistillJob 同一入口（resolveJob），commit/discard 不得看到与
  // distillStatus 不同的快照（BUG-6：同 job 多 RPC 口径必须一致）。
  return resolveJob(jobId)
}

// ── C 写入方：Agent 主动提案（2026-12-12）──────────────────────────────────────

/** 模型提案的一条候选（工具入参的窄化面）。 */
export interface MemoryProposalInput {
  readonly fact: string
  readonly importance?: number
  readonly retention?: MemoryRetention
}

/**
 * C 写入方：Agent 在对话中主动调 `memory` 工具的 `write` action，**产出候选**
 * （**不直接写库**）。
 *
 * ## 为什么不直接写
 *
 * 模型自主写入有滥用面：可能把临时推测当事实写进去，且会被 `readCount` 促销
 * 固化（方案文档 §3.1 列的风险）。所以 C 的产物与 B/A 的高重要度项一样
 * **进取片台由用户复核**。
 *
 * ## 与 B / A 的关系
 *
 * 三者共用同一个候选池与同一个 `distillCommit` 落库路径 —— 用户只在**一个**
 * 地方取舍，不会看到三套并行的待办。
 *
 * - `origin: 'agent-proposal'`（区别于 B 的 `'manual'` 与 A 的 `'auto'`）；
 * - `source` 形如 `agent-proposal:<sessionId>`（`deleteBySource` 按它撤销）。
 *
 * @param ctx - 承载 `memory` 服务的上下文（只用于探测服务在不在，本函数不写库）。
 * @param input - 会话 id + 归属 agentId + 提案列表。
 * @returns 提案结果：建了几个候选、被拒了几条。
 */
export function proposeMemoryCandidates(
  ctx: Context,
  input: {
    readonly sessionId: string
    readonly agentId?: string
    readonly proposals: readonly MemoryProposalInput[]
  },
): { readonly jobId: string | null; readonly accepted: number; readonly rejected: number } {
  assertSessionId(input?.sessionId, 'proposeMemoryCandidates')
  // memory 服务不在 ⇒ 如实拒收（不建空 job 假装成功）。
  const memory = ctx.get('memory' as never) as unknown as MemoryFace | undefined
  if (memory === undefined) return { jobId: null, accepted: 0, rejected: input.proposals.length }

  // 逐条归一 + 过滤：空 fact 丢弃（不算 rejected，因为它本来就没内容）。
  const facts: DistilledFact[] = []
  let rejected = 0
  for (const p of input.proposals) {
    if (typeof p?.fact !== 'string' || p.fact.trim() === '') continue
    facts.push({
      fact: p.fact.trim(),
      importance: normalizeImportance(p.importance),
      retention: normalizeRetention(p.retention),
    })
  }
  if (facts.length === 0) return { jobId: null, accepted: 0, rejected }

  const jobId = newJobId()
  const candidates = factsToCandidates(jobId, facts)
  const job: DistillJob & PersistExtras = {
    jobId,
    status: 'done',
    factCount: candidates.length,
    phase: `Agent 提议 ${candidates.length} 条候选`,
    sessionId: input.sessionId,
    candidates,
    origin: 'agent-proposal',
    source: `agent-proposal:${input.sessionId}`,
    author: `agent:${input.sessionId}`,
    ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
  }
  distillJobs.set(jobId, job)
  distillJobStamps.set(jobId, Date.now())
  emitDistillCompleted(ctx, { jobId, sessionId: input.sessionId, factCount: candidates.length })
  // 落盘失败不阻断（与其它路径同款：persistJob 内部已 warn）。
  void persistJob(job)
  return { jobId, accepted: candidates.length, rejected }
}

// ── 辅助：事件 → 文本 ─────────────────────────────────────────────────────────

/**
 * 把会话事件列表转成可读文本（供 LLM 提炼）。
 *
 * 只取 user/message 和 assistant/message 的文本内容（工具调用/系统事件不提取）。
 *
 * ⚠️ **助手消息的文本在 `data.message.content`，不在 `data.content`**（2026-12-15 修）：
 * 原实现取 `extractMessageText(event.data)`，而 `event.data` 上只有
 * `{turn, step, message, usage, stream}` ⇒ **每一条助手消息都读成空串** ⇒ 喂给 LLM 的
 * 只剩用户消息（且其中大量是 system-reminder / AGENTS.md 注入）⇒ 提炼恒判「无可沉淀内容」。
 * 实测（corum-task-28f61f1e，3142 条助手消息）：旧写法读到 0 条、`data.message` 写法读到
 * 1702 条。与 {@link eventsToTextForTurn} 的正确写法对齐。
 */
function eventsToText(events: readonly SessionEvent[]): string {
  const lines: string[] = []
  for (const event of events) {
    if (event.type === 'user/message') {
      const text = extractMessageText(event.data)
      if (text !== '') lines.push(`用户: ${text}`)
    } else if (event.type === 'assistant/message') {
      const text = extractMessageText(event.data)
      if (text !== '') lines.push(`助手: ${text}`)
    }
  }
  return lines.join('\n')
}

/**
 * 从消息事件 data 里提取文本内容。
 */
function extractMessageText(data: unknown): string {
  if (data === null || typeof data !== 'object') return ''
  const holder = data as { content?: unknown; message?: unknown }
  // 两种形态都收（2026-12-15）：
  //   嵌套 `data.message.content` —— 真实会话的 assistant/message（实测 3142 条全是这种）；
  //   扁平 `data.content`         —— 测试夹具与旧格式。
  // 只认扁平会让真实会话的助手消息**全部读成空串**（这正是「无可沉淀内容」的直接原因之一）。
  const content = holder.content ?? (holder.message !== null && typeof holder.message === 'object'
    ? (holder.message as { content?: unknown }).content
    : undefined)
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((block): block is { type: string; text: string } =>
        typeof block === 'object' && block !== null
        && (block as { type?: string }).type === 'text'
        && typeof (block as { text?: string }).text === 'string')
      .map(block => block.text)
      .join('')
  }
  return ''
}

// ── 事件发射 ───────────────────────────────────────────────────────────────────

/** distill 完成事件的载荷（emit 通道，通知桥用）。 */
export interface DistillCompletedEvent {
  readonly jobId: string
  readonly sessionId: string
  readonly factCount: number
}

/**
 * 校验事件载荷：三字段必须都是合法 JSON 值（jobId / sessionId 非空字符串，
 * factCount 有限数字）。
 *
 * 动因（2026-11-19）：旧实现直接 emit，非法值（典型成因：wire 双层包装让
 * sessionId 成 undefined）会一路穿到 remote 层的 lossless 序列化校验才抛错，
 * 抛在以 `void runManualDistill(...)` 启动的异步体里 ⇒ 连 finally 都过不去，
 * job 永久 running。现在 emit 前就地拦下，跳过 emit + console.warn，job 本身
 * 照常落盘（状态可为 done/error），不让一条通知把任务炸掉。
 *
 * @param payload - 待发的事件载荷。
 * @returns 合法返回 true；非法返回 false（调用方跳过 emit）。
 */
export function isDistillCompletedPayloadValid(payload: unknown): payload is DistillCompletedEvent {
  if (payload === null || typeof payload !== 'object') return false
  const p = payload as Record<string, unknown>
  if (typeof p.jobId !== 'string' || p.jobId.trim() === '') return false
  if (typeof p.sessionId !== 'string' || p.sessionId.trim() === '') return false
  if (typeof p.factCount !== 'number' || !Number.isFinite(p.factCount)) return false
  return true
}

/**
 * 发射 `corum/distill/completed` 事件。
 *
 * 走 `as never` 收窄：`corum/distill/completed` 的 Events 声明在 fork 包
 * `@corum/corum-api-remotes`，本插件不 import 它的运行时声明面（避免「两份模块
 * 实例」红线，与 corum/subagent/progress 同款手法）。
 *
 * 载荷非法时**跳过 emit** 并 console.warn（不把 lossless 校验当兜底——它抛在
 * 异步体里会炸掉整个 job，见 {@link isDistillCompletedPayloadValid}）。
 */
function emitDistillCompleted(ctx: Context, payload: DistillCompletedEvent): void {
  if (!isDistillCompletedPayloadValid(payload)) {
    console.warn(
      '[corum-agent] 跳过 corum/distill/completed emit（载荷非法，避免 lossless 校验炸掉 job）:',
      payload,
    )
    return
  }
  (ctx.emit as never as (event: string, data: unknown) => void)('corum/distill/completed', payload)
}
