/**
 * A 写入方 —— **会话沉淀器**（2026-12-12）。
 *
 * ## 它是什么
 *
 * 监听会话 `turn/end`，把刚结束的那一轮提炼成记忆，**按重要度分档**落库：
 *
 * - `importance < 阈值` ⇒ **直写** `putFact`（不进复核，用户事后从常驻条得知）；
 * - `importance >= 阈值` ⇒ **进候选**，走取片台由用户复核。
 *
 * ## 定位与边界
 *
 * - **不是** Agent 行为：它在 Agent 循环之外（宿主直调 LLM），**不产生 `tool/call`
 *   事件**。所以直写在瀑布流里**不可见**，只以常驻条（`conversation.input.dock`）
 *   告知用户 —— 这是刻意的：伪造工具调用会让官方 repair 把未配对的调用补成
 *   「outcome is unknown」（正是 #259 那段文案），本仓无此先例。
 * - **默认关闭**：自动写库要花 LLM 成本且会污染记忆库，必须用户显式开启；
 *   开启的前提是配了记忆专用模型（见 `autoWriterBlockReason`）。
 * - 与既有 `autoDistillOnCompress`（压缩时提炼，产出候选）**互不干扰**：那个开关
 *   管压缩场景、全部走复核；这个管每轮结束、按分档处理。
 *
 * @module @corum/corum-agent/memory-auto-writer
 */

import type { DistilledFact } from './memory-distill.ts'

/** 分档结果：直写项与待复核项。 */
export interface AutoWriterSplit {
  /** 直接写入记忆库的事实。 */
  readonly direct: readonly DistilledFact[]
  /** 进候选、等用户在取片台复核的事实。 */
  readonly review: readonly DistilledFact[]
}

/**
 * 按重要度分档（**纯函数**）。
 *
 * 判据：`importance < threshold` ⇒ 直写；`importance >= threshold` ⇒ 复核。
 *
 * 边界为什么是「大于等于走复核」：阈值语义是「多重要才算重要」。等于阈值的那条
 * 属于「重要」，该让人看；放过去会让「阈值 70」实际等于「阈值 71」。
 *
 * 阈值越界（负数 / >100）由调用方用 `resolveMemoryConfig` 夹好；这里**只做分档**，
 * 不夹 —— 夹是配置层的事，两处都夹会让判据来源不明。
 *
 * @param facts - 提炼出的事实（已归一，importance 必为 0-100 整数）。
 * @param threshold - 分档阈值（0-100）。
 * @returns 直写项与待复核项（各自保持原顺序）。
 */
export function splitByImportance(facts: readonly DistilledFact[], threshold: number): AutoWriterSplit {
  const direct: DistilledFact[] = []
  const review: DistilledFact[] = []
  for (const f of facts) {
    if (f.importance >= threshold) review.push(f)
    else direct.push(f)
  }
  return { direct, review }
}

/** A 写入方的一次运行结果（供常驻条与日志用）。 */
export interface AutoWriterOutcome {
  /** 直写成功条数。 */
  readonly written: number
  /** 直写被记忆库拒绝的条数（`putFact` 返回 `rejected`）。 */
  readonly rejected: number
  /** 进候选待复核的条数。 */
  readonly reviewCount: number
  /** 本次提炼出的总条数（= written + rejected + reviewCount）。 */
  readonly total: number
}

/** 由分档结果与写入情况合成 outcome（**纯函数**）。 */
export function buildOutcome(split: AutoWriterSplit, written: number, rejected: number): AutoWriterOutcome {
  return {
    written,
    rejected,
    reviewCount: split.review.length,
    total: split.direct.length + split.review.length,
  }
}

/** 判断这次运行是否「什么都没发生」（不需要打扰用户）。 */
export function isNoopOutcome(outcome: AutoWriterOutcome): boolean {
  return outcome.written === 0 && outcome.rejected === 0 && outcome.reviewCount === 0
}

/**
 * A 写入方是否应当运行（**纯判据**）。
 *
 * 三个条件全满足才跑：
 * 1. 用户显式开启（`autoWriterEnabled`）；
 * 2. 配了记忆专用模型（否则会静默回落全局默认模型 —— 用户以为在用自己的）；
 * 3. 有可提炼内容（非空串）。
 *
 * 任何一条不满足都返回 `false` ⇒ **静默不跑**（不报错、不通知）。自动写入是
 * 后台动作，用户没开就不该有任何动静。
 *
 * @param config - 相关配置位。
 * @param content - 待提炼的会话文本。
 */
export function shouldRunAutoWriter(
  config: { readonly autoWriterEnabled: boolean; readonly distillModel: unknown },
  content: string,
): boolean {
  if (!config.autoWriterEnabled) return false
  if (config.distillModel === null || config.distillModel === undefined) return false
  return content.trim() !== ''
}
