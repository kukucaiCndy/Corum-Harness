/**
 * 经验沉淀的「什么不值得记」判据（确定性收口，2026-12-17 用户报障）。
 *
 * ## 为什么需要它
 *
 * 用户报障：一次手动沉淀（36 轮会话）在取片台产出 **122 条候选**，「沉淀了太多
 * 实时 但是未区分哪些值得记住 哪些不值得」。逐条归类：
 *
 * - 40 条过程流水：`PR #266 ... MERGED into main: merge commit 112d9c93`、
 *   `npm publish ... COMPLETED ... workflow run 49338520459 green`；
 * - 26 条任务动作日志：`README update COMPLETED and included in PR #266's diff`、
 *   `Branch cleanup EXECUTED per user-approved plan`；
 * - 14 条当时配置/状态事实（`distillModel is null`、`autoWriterReviewThreshold 70`）；
 * - 只有约 30 条是跨会话仍成立的规则/教训。
 *
 * 根因不在去重（122 条里近重复对为 0），而在**挑选标准**：提取提示词只写「要什么」
 * 没写「不要什么」、逐轮 carry 的指令是「仍成立就保留」（只增不减）、且候选数**没有
 * 上限**。本模块是最后一道确定性闸门：
 *
 * 1. {@link ephemeralReasonOf}：带过程流水/任务状态措辞且没有耐用判据词的事实一律剔除
 *    （提示词已经要求模型别产出；模型仍产出时这里兜底，不靠模型自觉）；
 * 2. {@link projectFactReasonOf}：**记忆是 Agent 的方法论，不是项目记忆**（2026-12-18
 *    用户澄清）——带项目锚点（包路径/文件名/PR 号/版本号/分支名/项目标识符）却没有任何
 *    方法论判据词的事实属于「项目事实」，剔除（同样由提示词先拦，这里兜底）；
 * 3. {@link refineDistilledFacts}：按 importance → retention → 原始顺序排序，只保留
 *    前 {@link DISTILL_CANDIDATE_LIMIT} 条，其余归入 `droppedOverflow`。
 *
 * **不静默丢**：调用方把 `droppedEphemeral.length` / `droppedProjectFacts.length` /
 * `droppedOverflow.length` 写进 `job.phase`，用户能看到收口发生在哪一步、少掉了多少。
 *
 * 本模块保持 cordis-free（纯函数 + 常量），便于单测与复用。
 *
 * @module @corum/corum-agent/memory-distill-quality
 */

/** 候选数硬上限（超过即按重要度只保留前 N 条）。 */
export const DISTILL_CANDIDATE_LIMIT = 30

/** 被 `refineDistilledFacts` 接受的最小事实形状（与 DistilledFact 结构兼容）。 */
export interface QualityFactLike {
  readonly fact: string
  readonly importance: number
  readonly retention: string
}

/** 过程流水的原因标签（写进 phase / 测试断言用）。 */
export type EphemeralReason = 'process-log' | 'session-action' | 'transient-status'

/** 过程流水/动作日志的确定性模式（命中且无耐用判据词 ⇒ 剔除）。 */
const EPHEMERAL_PATTERNS: readonly { readonly reason: EphemeralReason; readonly re: RegExp }[] = [
  // 过程流水：PR / commit / CI 运行号 / 发版 / 分支清理
  { reason: 'process-log', re: /\bPR ?#\d+/i },
  { reason: 'process-log', re: /\bmerge commit\b/i },
  { reason: 'process-log', re: /\b(MERGED into|was MERGED|merged in PR|merged as|CLOSED)\b/ },
  { reason: 'process-log', re: /\bworkflow run \d+/i },
  { reason: 'process-log', re: /\bCI (three|jobs?)? ?(green|passed|pass)\b/i },
  { reason: 'process-log', re: /\b(tag cut on main|github release|released on 20\d\d)/i },
  { reason: 'process-log', re: /\bincluded in PR #\d+/i },
  { reason: 'process-log', re: /\bbranch cleanup\b/i },
  // 任务动作日志：完成/执行/通过/验证过
  { reason: 'session-action', re: /\bCOMPLETED\b/ },
  { reason: 'session-action', re: /\bEXECUTED\b/ },
  { reason: 'session-action', re: /\b(verification|verification PASSED|live verification PASSED|E2E .{0,20}PASSED)\b/i },
  { reason: 'session-action', re: /\bPASSED (on|after|in) /i },
  { reason: 'session-action', re: /\b(deleted|updated) (and|rather than|per|in) .{0,40}\b(plan|diff|PR)\b/i },
  // 当时状态：仍开着 / 待办 / 未发布 / 尚未执行
  { reason: 'transient-status', re: /\b(still open|still pending|remains OPEN|NOT cut|not republished)\b/i },
  { reason: 'transient-status', re: /\b(bookkeeping|row|entry|台账|ledger).{0,40}\b(appended|recorded|updated|covers)\b/i },
]

/**
 * 耐用判据词：出现这些词说明句子承载的是一条可复用规则/教训而不是流水账，
 * 即使句中带 PR 号/日期（如「SOLVED: ... root cause ...」）也不剔除。
 */
const DURABLE_MARKERS = new RegExp(
  [
    '\\b(lesson|rule|convention|practice|principle|prefer(?:s|red)?|always|never|must|should)',
    '\\b(do not|don\'t|avoid|instead of|root cause|caused by|invariant|constraint|pitfall|trap)',
    '\\b(guideline|methodology|red line|warning|hard-won|verified by measurement)',
    '切记|务必|不要|必须|应当|禁止|根因|教训|规则|约定|规范|避免',
  ].join('|'),
  'i',
)

/**
 * 判一条事实是否是「只对当下成立的过程流水/任务状态」。
 *
 * @param fact - 事实文本。
 * @returns 命中的原因标签；不是流水返回 null。带耐用判据词的返回 null（不剔除）。
 */
export function ephemeralReasonOf(fact: string): EphemeralReason | null {
  if (typeof fact !== 'string' || fact.trim() === '') return null
  if (DURABLE_MARKERS.test(fact)) return null
  for (const p of EPHEMERAL_PATTERNS) {
    if (p.re.test(fact)) return p.reason
  }
  return null
}

/** 判一条事实是否应被确定性过滤掉（{@link ephemeralReasonOf} 非 null）。 */
export function isEphemeralFact(fact: string): boolean {
  return ephemeralReasonOf(fact) !== null
}

/**
 * 项目锚点：命中说明这条话是在说「某个具体项目/文件/包/版本/分支」的现状。
 *
 * 2026-12-18 用户澄清产品口径：**经验沉淀主要是方法论，记忆是 Agent 的记忆，
 * 不是项目记忆**。带项目锚点、又没有任何方法论判据词（{@link METHODOLOGY_CUES}）
 * 的事实属于「项目事实」——应由项目文档/代码承担，不进 Agent 记忆。
 */
const PROJECT_ANCHORS = new RegExp(
  [
    // 仓库内路径 / 包名 / 版本号 / 分支名 / PR 号
    'packages/|docs/|scripts/|src/|tests/|corum-task-[\\w-]+',
    '@corum/|@deepseek-ai/|\\bdsh-[\\w-]+\\b|\\bcorum-[\\w-]+\\b',
    '\\bPR ?#\\d+\\b|\\bmerge commit\\b',
    '\\b(?:feat|fix|release|backup|dev|verify)/[\\w-]+',
    '\\b\\d+\\.\\d+\\.\\d+(?:-[\\w.]+)?\\b',
    // 项目专属标识（本机路径 / 验证台账 / 设计稿 / 已知模块名）
    '~/\\\\.corum|verify-targets|win10-box|winx\\\\.sh|AI 会话\\\\.pen',
    '\\bLightTable\\b|\\bChatView\\b|\\bPROTOCOL_RECALL\\b|distill-jobs',
    'windows-latest|macos-latest',
    // 源文件名
    '[\\\\w-]+\\\\.(?:ts|tsx|mjs|js|json|ya?ml|md|sh|zsh|pen)\\\\b',
  ].join('|'),
  'i',
)

/**
 * 方法论判据词：出现说明这条话是在讲「怎么做 / 怎么判断 / 怎么验证」的可迁移方法，
 * 即使挂着具体项目锚点也属于 Agent 的方法论（如「跨平台路径语义硬教训 … 一律用
 * realpathSync.native」）。
 */
const METHODOLOGY_CUES = new RegExp(
  [
    '\\b(?:lesson|rule|principle|methodology|method|pattern|discipline|pitfall|trap|heuristic|practice|convention)',
    "\\b(?:prefer(?:s|red)?|always|never|must|should|avoid|instead of|rather than|do not|don't)",
    '\\b(?:verify|check|compare|distinguish|reproduce|confirm|ensure|when |before |after )',
    '\\b(?:because|caused by|in order to|so that|only if|unless)\\b',
    '切记|务必|不要|必须|应当|禁止|避免|优先|而不是|而非|根因|教训|原则|方法|规则|纪律|判据|规律|陷阱',
    '核对|验证|区分|检查|对比|一律|永远|始终|绝不|否则',
  ].join('|'),
  'i',
)

/**
 * 判一条事实是否是「项目事实」（2026-12-18 用户澄清：记忆是 Agent 的方法论，
 * 不是项目记忆）。
 *
 * 命中条件：带项目锚点（{@link PROJECT_ANCHORS}）**且**没有方法论判据词
 * （{@link METHODOLOGY_CUES}）。带方法论判据词的成果性教训不误伤。
 *
 * @param fact - 事实文本。
 * @returns 是项目事实返回 true。
 */
export function isProjectFact(fact: string): boolean {
  if (typeof fact !== 'string' || fact.trim() === '') return false
  if (!PROJECT_ANCHORS.test(fact)) return false
  return !METHODOLOGY_CUES.test(fact)
}

/** 收口结果。 */
export interface RefinedFacts<T extends QualityFactLike> {
  /** 保留的事实（按 LLM 原始顺序；最多 limit 条）。 */
  readonly kept: readonly T[]
  /** 被确定性判据剔除的流水/状态类事实（不静默丢，调用方写进 phase）。 */
  readonly droppedEphemeral: readonly { readonly fact: string; readonly importance: number; readonly retention: string; readonly reason: EphemeralReason }[]
  /** 被判定为「项目事实」剔除的条目（2026-12-18：Agent 记忆只收方法论）。 */
  readonly droppedProjectFacts: readonly T[]
  /** 超过上限被折叠的事实（按原始顺序排在 kept 之后）。 */
  readonly droppedOverflow: readonly T[]
}

/** 留存档排序权重（越大越优先）。 */
const RETENTION_RANK: Readonly<Record<string, number>> = {
  permanent: 3,
  long: 2,
  short: 1,
  temporary: 0,
}

/**
 * 对提炼结果做确定性收口：先剔除过程流水，再剔除项目事实（只留方法论），
 * 最后按重要度只保留前 `limit` 条。
 *
 * **保留原始顺序**：排序只用来「挑出哪 N 条该留下」（`importance` 降序 →
 * `retention` 权重降序 → 原始顺序），返回的 `kept` 仍按 LLM 原始顺序排列。
 * 这样不改变既有展示/测试对候选顺序的预期（取片台自己会按重要度/留存排序）。
 * 不修改入参。
 *
 * @param facts - LLM 提炼出的事实。
 * @param limit - 候选数上限（默认 {@link DISTILL_CANDIDATE_LIMIT}）。
 * @returns kept（原顺序）/ droppedEphemeral / droppedProjectFacts / droppedOverflow。
 */
export function refineDistilledFacts<T extends QualityFactLike>(
  facts: readonly T[],
  limit: number = DISTILL_CANDIDATE_LIMIT,
): RefinedFacts<T> {
  const droppedEphemeral: Array<{ fact: string; importance: number; retention: string; reason: EphemeralReason }> = []
  const droppedProjectFacts: T[] = []
  const reusable: Array<{ item: T; index: number }> = []
  for (let i = 0; i < facts.length; i += 1) {
    const item = facts[i]!
    const reason = ephemeralReasonOf(item.fact)
    if (reason !== null) {
      droppedEphemeral.push({ fact: item.fact, importance: item.importance, retention: item.retention, reason })
      continue
    }
    if (isProjectFact(item.fact)) {
      droppedProjectFacts.push(item)
      continue
    }
    reusable.push({ item, index: i })
  }
  const cap = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : DISTILL_CANDIDATE_LIMIT
  if (reusable.length <= cap) {
    return { kept: reusable.map(x => x.item), droppedEphemeral, droppedProjectFacts, droppedOverflow: [] }
  }
  // 选 top-N：按 importance/retention 优先级挑出索引，再回原序。
  const ranked = [...reusable].sort((a, b) => {
    const imp = b.item.importance - a.item.importance
    if (imp !== 0) return imp
    const ret = (RETENTION_RANK[b.item.retention] ?? 0) - (RETENTION_RANK[a.item.retention] ?? 0)
    if (ret !== 0) return ret
    return a.index - b.index
  })
  const keptIndexes = new Set(ranked.slice(0, cap).map(x => x.index))
  const kept: T[] = []
  const droppedOverflow: T[] = []
  for (const entry of reusable) {
    if (keptIndexes.has(entry.index)) kept.push(entry.item)
    else droppedOverflow.push(entry.item)
  }
  return { kept, droppedEphemeral, droppedProjectFacts, droppedOverflow }
}

/**
 * 拼「已产出 N 条候选」的 phase 文本；有过滤/折叠时如实带上数量（不静默）。
 *
 * @param count - 最终候选数。
 * @param droppedEphemeral - 被剔除的流水条数。
 * @param droppedOverflow - 超上限折叠条数。
 * @param droppedProjectFacts - 被剔除的项目事实条数（2026-12-18 新增口径）。
 * @returns phase 字符串。
 */
export function candidatePhaseText(
  count: number,
  droppedEphemeral: number,
  droppedOverflow: number,
  droppedProjectFacts = 0,
): string {
  const base = count > 0 ? `已产出 ${count} 条候选` : '无可沉淀内容'
  const notes: string[] = []
  if (droppedEphemeral > 0) notes.push(`${droppedEphemeral} 条过程型/流水已过滤`)
  if (droppedProjectFacts > 0) notes.push(`${droppedProjectFacts} 条项目事实已过滤`)
  if (droppedOverflow > 0) notes.push(`${droppedOverflow} 条超出上限已折叠`)
  return notes.length === 0 ? base : `${base}（另有 ${notes.join('，')}）`
}
