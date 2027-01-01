/** Assistant reasoning disclosure, independent of Tool-call presentation.
 *  设计源 `AI 会话.pen` 2026-12-28 新稿 → `J0yqo` `H9V9M4` / `cKKC4`「reasoning-row」无壳版：
 *  背景透明 · 无描边 · pad [2,0] · min-height 24 · gap 6 · r0 ·
 *  `chevron-right` 12 `#969188`（`$label-tertiary`）· 摘要 fs 13 normal `#969188` lh18
 *  （展开时 chevron 旋转 90°）；展开正文 `.thinkBody` pad `4px 0 6px 18px`、fs12、`$label-tertiary`。 */
import { useEffect, useRef, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import { useThrottledVisualUpdate } from './use-throttled-visual-update.ts'
import a11yCss from './accessibility.module.css'
import css from './ReasoningRow.module.css'

/** 收起态摘要：取第一条非空行（跳过前导空行），带设计稿 `rsum`「思考过程：」前缀。 */
export function reasoningFirstLine(text: string): string {
  const line = text.split(/\r?\n/).map(s => s.trim()).find(s => s.length > 0) ?? ''
  if (line === '') return ''
  return line.startsWith('思考过程') ? line : `思考过程：${line}`
}

/** 运行态摘要：取最后一条非空行（跳过尾部空行）。 */
export function reasoningLatestLine(text: string): string {
  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(s => s.length > 0)
  return lines.at(-1) ?? ''
}

/**
 * Render one assistant reasoning block as the Think disclosure row.
 * @param props.text - complete or streaming reasoning text.
 * @param props.running - whether this block is the streaming tail.
 * @param props.t - conversation locale seat for the running status.
 * @returns the reasoning disclosure; 纯空白文本不渲染（返回 null）。
 * 思考正文始终默认折叠，只有用户亲手点击该思考行才展开。
 */
export function ReasoningRow({ text, running, t }: {
  text: string
  running: boolean
  t: ChatViewSlotProps['t']
}) {
  const [expanded, setExpanded] = useState(false)
  const summaryRef = useRef<HTMLSpanElement>(null)
  const line = running ? reasoningLatestLine(text) : reasoningFirstLine(text)
  const summary = running ? (line === '' ? '思考中' : `思考中 · ${line}`) : line
  const scheduleSummaryScroll = useThrottledVisualUpdate(() => {
    const element = summaryRef.current
    if (element === null) return
    element.scrollLeft = running ? element.scrollWidth - element.clientWidth : 0
  })
  useEffect(() => {
    scheduleSummaryScroll()
  }, [running, scheduleSummaryScroll, summary])

  if (text.trim() === '') return null

  return (
    <div className={css.root} data-variant="think" data-state={running ? 'running' : 'ok'}>
      {running && <span className={a11yCss.visuallyHidden}>{t('row.running')}</span>}
      <button
        type="button"
        className={css.row}
        aria-expanded={expanded}
        aria-label={t('message.think')}
        data-disclosure-row=""
        onClick={() => { setExpanded(value => !value) }}
      >
        <ChevronRight
          className={expanded ? `${css.chevron} ${css.chevronOpen}` : css.chevron}
          size={12}
          strokeWidth={2}
          aria-hidden
        />
        <span ref={summaryRef} className={css.summary} data-follow-end={running || undefined}>{summary}</span>
      </button>
      {expanded && <div className={css.thinkBody}>{text}</div>}
    </div>
  )
}
