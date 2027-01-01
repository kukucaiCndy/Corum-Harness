import { Fragment, memo, useMemo } from 'react'
import type { ReactNode } from 'react'
import { Bot } from 'lucide-react'
import { JsonBlock, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import type { MarkdownFileMentions } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ChatNodeOwnerProps, ChatViewSlotProps } from '../contract/slots.ts'
import type { AssistantBlock } from '../contract/snapshot.ts'
import { markdownLabels } from '../markdown-labels.ts'
import { ReasoningRow } from './ReasoningRow.tsx'
import { useSearchableHidden } from './searchable-hidden.ts'
import { useAgentName } from './agent-name-context.ts'
import { AssistantProse } from './AssistantProse.tsx'
import css from './AssistantMarkdown.module.css'

/** 设计稿 `J0yqo` `h6Wvk6` turn-head：avatar 28×28 渐变 + who 14/600 `$brand-text`
 *  + 「本轮」tag（pad[2,6] `$brand-bg` fs10）+ spacer + time 12 `$label-tertiary`。
 *  who 显示当前会话 Agent 的 nickname（2026-08-31 用户定调），缺失回退「Celer Agent」
 *  （设计稿 `q6zIMQ` 原文）。
 *  由 `ChatView` 作为每轮独立的顶层第一行渲染（不进 `ChatNodeSeat`，永不折叠）。 */
export function AgentHeader({ time }: { time?: string }) {
  const agentName = useAgentName()
  return (
    <div className={css.agentHeader} data-agent-turn-head="true">
      <span className={css.agentAvatar} aria-hidden>
        <Bot size={15} strokeWidth={2} />
      </span>
      <span className={css.agentWho}>{agentName ?? 'Celer Agent'}</span>
      <span className={css.agentTag}>本轮</span>
      <span className={css.agentSpacer} />
      <span className={css.agentDur}>{time ?? ''}</span>
    </div>
  )
}

export interface AssistantMarkdownProps {
  openFile?: ((path: string) => void) | undefined
  blocks: readonly AssistantBlock[]
  streaming: boolean
  /** Frozen partial of an aborted turn: rendered with a stopped marker. */
  interrupted?: boolean | undefined
  /** Render consecutive image blocks through the attachment slot. */
  renderMessageImages: ChatNodeOwnerProps['renderMessageImages']
  /** Hide reasoning that belongs to the Turn-level process disclosure. */
  reasoningHidden?: boolean | undefined
  /** Reveal the owning Turn-level process disclosure. */
  revealProcess?: (() => void) | undefined
  /** Resolved prose file mentions for this Assistant's closing turn. */
  mentions?: MarkdownFileMentions | undefined
  /** The owning view's locale seat, passed down as a plain prop. */
  t: ChatViewSlotProps['t']
}

/** Reasoning block as the Think variant summary row (figma 39:28304). */
export const AssistantMarkdown = memo(function AssistantMarkdown({
  blocks, streaming, interrupted, renderMessageImages, openFile,
  reasoningHidden = false, revealProcess, mentions, t,
}: AssistantMarkdownProps) {
  // Stable per locale revision (t identity changes on switch): a fresh object
  // per render would rebuild MarkdownText's component table every chunk.
  const labels = useMemo(() => markdownLabels(t), [t])
  const last = blocks.length - 1
  // Tool-call heads render as tool rows in the chat view's grouping pass, so
  // a node that is only those heads (or empty) would paint an empty root
  // between tool groups — skip the shell unless something visible remains.
  // 纯空白 text / reasoning 同样不画，避免留下空白行。
  const hasVisible = streaming
    || interrupted === true
    || blocks.some((block) => {
      if (block.kind === 'tool-call') return false
      if (block.kind === 'text' || block.kind === 'reasoning') return block.text.trim() !== ''
      return true
    })
  if (!hasVisible) return null
  const rendered: ReactNode[] = []
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]
    if (block === undefined) continue
    switch (block.kind) {
      case 'text':
        if (block.text.trim() === '') break
        rendered.push(
          <AssistantProse
            key={i}
            text={block.text}
            openFile={openFile}
            streaming={streaming}
            labels={labels}
            fileMentions={mentions}
            t={t}
          />,
        )
        break
      case 'reasoning':
        if (block.text.trim() === '') break
        rendered.push(
          <ProcessReasoning
            key={i}
            hidden={reasoningHidden}
            reveal={revealProcess}
          >
            <ReasoningRow text={block.text} running={streaming && i === last} t={t} />
          </ProcessReasoning>,
        )
        break
      case 'image': {
        // Consecutive image blocks share one gallery so several images tile
        // into rows instead of each opening a one-image group of its own.
        // Keyed by the group's FIRST block index: a streaming append that
        // extends the group then only grows `images` instead of remounting
        // the gallery under a shifted key.
        const start = i
        const group = [block]
        while (i + 1 < blocks.length) {
          const next = blocks[i + 1]
          if (next === undefined || next.kind !== 'image') break
          group.push(next)
          i += 1
        }
        rendered.push(
          <Fragment key={start}>
            {renderMessageImages({
              images: group.map(({ attachment }) => ({ attachment })),
              align: 'start',
            })}
          </Fragment>,
        )
        break
      }
      // Grouped into tool rows by ChatView; hasVisible above skips an empty shell.
      case 'tool-call':
        break
      default:
        rendered.push(
          <JsonBlock
            key={i}
            label={t('message.unknownBlock')}
            payload={block.block}
            truncatedLabel={total => t('json.truncated', { total })}
          />,
        )
    }
  }
  return (
    <div className={css.root} data-streaming={streaming || undefined}>
      <div className={css.body}>
        {rendered}
        {interrupted && <span className={css.stopped}>{t('message.stopped')}</span>}
      </div>
    </div>
  )
})

function ProcessReasoning({ hidden, reveal, children }: {
  hidden: boolean
  reveal?: (() => void) | undefined
  children: ReactNode
}) {
  const ref = useSearchableHidden(hidden, reveal ?? NOOP)
  return <div ref={ref} data-turn-process-inline={hidden || undefined}>{children}</div>
}

const NOOP = (): void => {}
