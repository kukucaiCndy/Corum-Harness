import { memo } from 'react'
import { ChevronRight } from 'lucide-react'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import css from './ToolRunMergeRow.module.css'

export interface ToolRunMergeRowProps {
  /** 合并的工具条数（≥ 2）。 */
  readonly count: number
  /** 成功解析出的文件名列表；为空时整体省略副文案（不留空 span）。 */
  readonly fileNames: readonly string[]
  /** 首成员 nodeKey，供滚动锚点查找仍能命中这一行。 */
  readonly anchorKey: string
  readonly t: ChatViewSlotProps['t']
}

/**
 * 连续 read 合并行（设计源 `AI 会话.pen` → `O1XavJ`）：
 * chevron-right 12 + 「读取 N 个文件」+ 文件名列表 + 「×N」。
 * 节点上没有 duration / diff 计数，一律不显示。
 */
export const ToolRunMergeRow = memo(function ToolRunMergeRow({ count, fileNames, anchorKey, t }: ToolRunMergeRowProps) {
  return (
    <div className={css.root} data-tool-merge={count} data-chat-anchor-key={anchorKey}>
      <ChevronRight className={css.icon} size={12} strokeWidth={2} aria-hidden />
      <span className={css.label}>{t('message.toolMerge.readFiles', { count })}</span>
      {fileNames.length > 0 && <span className={css.files}>{fileNames.join(' · ')}</span>}
      <span className={css.count}>×{count}</span>
    </div>
  )
})
