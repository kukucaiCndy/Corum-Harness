/**
 * 折叠组行（设计源 `AI 会话.pen` → `LnRWd`「collapsed-group」+ `ndYun` 策略表；
 * 交叉评审 `T6gd1` 的 R1 / R3 / R10 规则落点）。
 *
 * ## 设计稿实测几何（`LnRWd` A/B 板 `collapsed-group`）
 *
 * | 项 | 值 |
 * |---|---|
 * | 高度 | `32`（B 板「另有 7 个步骤已折叠」同款） |
 * | 内边距 / gap | `pad: [0, 10]` / `gap: 6` |
 * | 图标 | 12×12，`$label-tertiary` |
 * | 文案 | `fs 11`、`fw normal`、`$label-tertiary`，形如「12 个步骤已折叠（思考 4 步 · 读文件 5 步 · 改动 3 步 · 运行 2 步）」 |
 * | 右侧 | `sp`（弹性空隙）+「展开全部」`fs 10.5` / `fw 600` / `$brand-accent` |
 * | 底 / 描边 | 无（`fill: undefined`，继承所在列底色） |
 *
 * ## 交叉评审的三条规则（`T6gd1`）
 *
 * - **R1 错误角标**：组里只要有失败步骤，组行带红点 +「含 N 步失败」并强制可展开；
 *   紧凑档同样生效（不许静默吞错）。
 * - **R3 三通道等价**：组行本身是真 `<button>`（进 Tab 序、回车/空格可展开），
 *   hover 只是快捷预览 —— 触屏点按 / 键盘回车行为一致。
 * - **R10 读屏**：`aria-expanded` 标明状态，`aria-label` 带组内条数（折叠时把
 *   「N 个步骤已折叠」读出来）。
 *
 * @module @corum/corum-ui-chat/client/chat/TurnProcessNodeView
 */
import { memo } from 'react'
import { IconChevronDownOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ChatNodeViewProps } from '../contract/slots.ts'
import css from './TurnProcessNodeView.module.css'
import type { FoldPart } from './standard-fold.ts'
import type { ChatKey } from '../locale.ts'

/** 分项 → i18n 键（标准档部分折叠的分项文案与紧凑档同词表）。 */
const PART_LABEL_KEY: Partial<Record<FoldPart, ChatKey>> = {
  thinking: 'message.turnProcess.part.reasoning',
  read: 'message.turnProcess.part.read',
  edit: 'message.turnProcess.part.edit',
  run: 'message.turnProcess.part.run',
  tool: 'message.turnProcess.part.tool',
  subagent: 'message.turnProcess.part.subagent',
}

/** Turn-level process disclosure controller（折叠组行）。 */
export const TurnProcessNodeView = memo(function TurnProcessNodeView({
  node, turnProcess, t,
}: ChatNodeViewProps<'turn-process'>) {
  if (turnProcess === undefined) throw new Error('turn-process node requires Turn process owner state')
  if (!turnProcess.foldable) return null
  const open = turnProcess.open

  // 分项计数（设计稿的「思考 X 步 · 读文件 Y 步 · 改动 Z 步 · 运行 W 步」四类，
  // 只列非零项；subagent 单列）。合计 = 折叠组里的步骤总数。
  const parts: string[] = []
  if (node.data.reasoningCount > 0) parts.push(t('message.turnProcess.part.reasoning', { count: node.data.reasoningCount }))
  if (node.data.readCount > 0) parts.push(t('message.turnProcess.part.read', { count: node.data.readCount }))
  if (node.data.editCount > 0) parts.push(t('message.turnProcess.part.edit', { count: node.data.editCount }))
  if (node.data.runCount > 0) parts.push(t('message.turnProcess.part.run', { count: node.data.runCount }))
  if (node.data.subagentCount > 0) parts.push(t('message.turnProcess.part.subagent', { count: node.data.subagentCount }))
  const otherTools = node.data.toolCallCount - node.data.readCount - node.data.editCount - node.data.runCount
  if (otherTools > 0) parts.push(t('message.turnProcess.part.tool', { count: otherTools }))
  const breakdown = parts.join(t('message.turnProcess.separator'))
  // 合计 = 官方三路计数（工具调用 + 子 Agent + 消息）：每条被折掉的步骤恰好落进
  // 其中一路，不与分项重复计数（分项是「这批步骤里各类各有多少」的补充信息）。
  const foldedTotal = node.data.toolCallCount + node.data.subagentCount + node.data.messageCount
  const label = foldedTotal === 0
    ? t('message.turnProcess.thoughtForAWhile')
    : breakdown === ''
      ? t('message.turnProcess.collapsed', { count: foldedTotal })
      : t('message.turnProcess.collapsedWithParts', { count: foldedTotal, parts: breakdown })

  // 标准档（默认档）：只折了「其余」步骤，文案按设计稿 B 板写「另有 N 个步骤已折叠（…）」。
  const partial = turnProcess.partial
  const partialParts = partial === undefined
    ? ''
    : partial.parts
      .map((item) => {
        const key = PART_LABEL_KEY[item.part as FoldPart]
        return key === undefined
          ? t('message.turnProcess.part.tool', { count: item.count })
          : t(key, { count: item.count })
      })
      .join(t('message.turnProcess.separator'))
  const partialLabel = partial === undefined
    ? undefined
    : partialParts === ''
      ? t('message.turnProcess.moreCollapsed', { count: partial.foldedCount })
      : t('message.turnProcess.moreCollapsedWithParts', { count: partial.foldedCount, parts: partialParts })
  const shownLabel = partialLabel ?? label

  // R1 角标：紧凑档 = 整轮（全部折进去了）；标准档 = **折叠组内**的失败数
  // （失败步骤在标准档下是可见的，不该在组行上再报它）。
  const failed = partial === undefined ? node.data.failedCount : partial.foldedFailed
  return (
    <button
      type="button"
      className={css.root}
      data-open={open || undefined}
      data-turn-process={node.data.turn}
      data-turn-process-messages={node.data.messageCount}
      data-turn-process-tool-calls={node.data.toolCallCount}
      data-turn-process-subagents={node.data.subagentCount}
      data-turn-process-failed={failed}
      aria-expanded={open}
      aria-label={shownLabel}
      onClick={(event) => {
        event.currentTarget.focus()
        turnProcess.setOpen(!open)
      }}
    >
      <IconChevronDownOutlineMedium className={css.chevron} />
      <span className={css.label}>{shownLabel}</span>
      {failed > 0 && (
        <span className={css.failBadge} data-turn-process-fail-badge="true">
          <span className={css.failDot} aria-hidden />
          {t('message.turnProcess.failed', { count: failed })}
        </span>
      )}
      <span className={css.spacer} />
      <span className={css.action}>{open ? t('message.turnProcess.collapse') : t('message.turnProcess.expandAll')}</span>
    </button>
  )
})
