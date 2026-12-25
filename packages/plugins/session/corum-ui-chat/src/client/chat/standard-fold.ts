/**
 * 标准档（信息流密度 `standard`）的**部分折叠**判定（设计源 `AI 会话.pen` →
 * `ndYun`「按步骤类型定策略」表的「完成后 · 标准」列 + 交互规则）。
 *
 * ## 为什么需要它
 *
 * 紧凑档（`compact`）是「整轮过程并进一行」—— 官方 `turn-process` 的二元折叠够用。
 * 标准档（`standard`）要的是**部分折叠**：保留关键步骤（读 → 改 → 跑），其余就地
 * 折叠成一行。这需要知道一轮里「哪些步骤要被留下」，跨节点判断，所以收成一个纯函数，
 * 由 `ChatView` 用 `nodeStore` 算出 `keep` 集合与折叠摘要，再交给座位消费。
 *
 * ## 规则（逐条来自 `ndYun` 策略表的「完成后 · 标准」列）
 *
 * | 步骤类型 | 标准档终态 | 本函数 |
 * |---|---|---|
 * | 思考（assistant-step 的思考消息） | 折叠成一行摘要 | 折 |
 * | 读文件（read / glob / grep） | 保留首尾各 1 条，中间合并 | 只留首尾 |
 * | 编辑文件（edit / write） | 全部保留（关键产物，可回溯改动） | 全留 |
 * | 运行命令（bash / shell / terminal_send） | 保留最后一条 | 只留最后一条 |
 * | 子 Agent | 保留（保持折叠态） | 全留 |
 * | 审查 / 审批 / 提交卡 | 常驻（不被任何折叠吞掉） | 不在过程成员内 |
 * | 结论 | 常驻，永远最后一块 | 不在过程成员内 |
 * | 任何失败步骤 | 错误不折叠（`T6gd1` R1「错误步骤不能被静默吞掉」） | 全留 |
 * | 提问（ask_user_question）等交互工具 | 交互不能被藏 | 全留（`other` 不折） |
 *
 * @module @corum/corum-ui-chat/client/chat/standard-fold
 */
import { toolCategoryOf } from '../conversation-nodes/turn-process.ts'

/** 一个参与折叠判定的步骤（过程成员，按会话顺序）。 */
export interface FoldStep {
  readonly key: string
  /** 折叠摘要里的类别（读 / 改 / 跑 / 思考 / 子 Agent / 其他工具）。 */
  readonly part: FoldPart
  /** 是否失败（失败步骤永不折叠 —— `T6gd1` R1）。 */
  readonly failed?: boolean
}

/** 摘要分项类别（与 `TurnProcessNodeView` 的分项文案一一对应）。 */
export type FoldPart = 'read' | 'edit' | 'run' | 'tool' | 'thinking' | 'subagent' | 'message'

/** 一轮标准档折叠的判决：留下哪些 key + 折叠了多少 + 分项。 */
export interface StandardFold {
  /** 仍然可见的步骤 key（标准档）。 */
  readonly keep: ReadonlySet<string>
  /** 被折叠的步骤数。 */
  readonly foldedCount: number
  /**
   * **被折叠**的步骤里失败了几条（`T6gd1` R1：角标说的是「折叠组里含 N 步失败」）。
   * 失败步骤按规则永不折叠 ⇒ 恒 0；保留该字段是为了让角标读的是「折叠组内」而不是
   * 「整轮」的失败数（标准档下失败步骤是可见的，不该在组行上报它）。
   */
  readonly foldedFailed: number
  /** 被折叠步骤的分项计数（只含 > 0 的类别，按固定顺序）。 */
  readonly parts: readonly { readonly part: FoldPart; readonly count: number }[]
}

/** 工具名 → 折叠分项类别（`other` 归 `tool`，交互类工具按 `tool` 保留）。 */
export function foldPartOfTool(name: string, subagent: boolean): FoldPart {
  if (subagent) return 'subagent'
  switch (toolCategoryOf(name)) {
    case 'read': return 'read'
    case 'edit': return 'edit'
    case 'run': return 'run'
    /* v8 ignore next -- 只有 other 一条分支会落到这里 */
    default: return 'tool'
  }
}

/** 分项固定顺序（设计稿 B 板：读 → 改 → 跑；思考在最前）。 */
const PART_ORDER: readonly FoldPart[] = ['thinking', 'read', 'edit', 'run', 'tool', 'subagent', 'message']

/**
 * 判定一轮在标准档下保留哪些步骤、折叠多少。
 *
 * @param steps - 该轮过程成员（按会话顺序）。
 * @returns 保留集合 + 折叠摘要。
 */
export function standardFoldOf(steps: readonly FoldStep[]): StandardFold {
  const keep = new Set<string>()
  // 每类只保留「首」与「尾」的组：读文件留首尾各一条；运行命令留最后一条。
  const firstOf = new Map<FoldPart, string>()
  const lastOf = new Map<FoldPart, string>()
  for (const step of steps) {
    // 读文件：留首尾各一条；运行命令：只留最后一条（`ndYun` 策略表两行不同口径）。
    if (step.part === 'read' && !firstOf.has('read')) firstOf.set('read', step.key)
    if (step.part === 'read' || step.part === 'run') lastOf.set(step.part, step.key)
  }
  for (const step of steps) {
    // 1. 错误不折叠（R1）：失败步骤永远留下。
    if (step.failed === true) { keep.add(step.key); continue }
    switch (step.part) {
      // 2. 关键产物（改动）与子 Agent、交互工具：全部留下。
      case 'edit':
      case 'subagent':
      case 'tool':
      // 5. 中途的助手正文（设计稿 B 板的 agent-say）也是产品内容，不折。
      case 'message':
        keep.add(step.key)
        break
      // 3. 读文件 / 运行命令：只留首尾各一条（读）与最后一条（跑）。
      case 'read':
        if (firstOf.get('read') === step.key || lastOf.get('read') === step.key) keep.add(step.key)
        break
      case 'run':
        if (lastOf.get('run') === step.key) keep.add(step.key)
        break
      // 4. 思考：折进组行。
      case 'thinking':
        break
    }
  }
  const folded = steps.filter(step => !keep.has(step.key))
  const counts = new Map<FoldPart, number>()
  for (const step of folded) counts.set(step.part, (counts.get(step.part) ?? 0) + 1)
  return {
    keep,
    foldedCount: folded.length,
    foldedFailed: folded.filter(step => step.failed === true).length,
    parts: PART_ORDER
      .filter(part => (counts.get(part) ?? 0) > 0)
      .map(part => ({ part, count: counts.get(part) ?? 0 })),
  }
}
