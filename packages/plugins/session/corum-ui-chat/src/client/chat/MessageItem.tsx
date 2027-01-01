import { Fragment, memo, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { Undo2, UserRound } from 'lucide-react'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { MessageImageSource } from '@corum/corum-ui-conversation/client'
import { FileTypeIcon, fileSizeText, JsonBlock, StateDot, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { projectUserText } from '../user-text-projection.tsx'
import type { ChatNodeOwnerProps, ChatNodeViewProps, ChatViewSlotProps } from '../contract/slots.ts'
import type { ModelRetryNode, TurnErrorNode, UserMessageNode } from '../contract/snapshot.ts'
import { CompactionItem } from './CompactionItem.tsx'
import { ContextInjectionRow } from './ContextInjectionRow.tsx'
import { MessageIconActions } from './MessageIconActions.tsx'
import iconActionsCss from './MessageIconActions.module.css'
import css from './MessageItem.module.css'
import { TurnTriggerCard, triggerSourceOf } from './TurnTriggerCard.tsx'
import { failureKind } from './failure-kind.ts'
import {
  errorCardActionKind, errorCardActionLabelKey, errorCardActionTitleKey,
} from './error-card-action.ts'

type UserImage = Extract<UserMessageNode['content'][number], { type: 'image' }>
type UserFile = Extract<UserMessageNode['content'][number], { type: 'file' }>
type PresentedAttachment =
  | { readonly type: 'image'; readonly image: MessageImageSource }
  | { readonly type: 'file'; readonly file: UserFile['attachment'] }

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return ''
  return name.slice(dot + 1).toUpperCase().slice(0, 8)
}

function contentParts(content: readonly unknown[]): {
  text: string
  attachments: PresentedAttachment[]
  rest: unknown[]
} {
  const texts: string[] = []
  const attachments: PresentedAttachment[] = []
  const rest: unknown[] = []
  for (const block of content) {
    const b = block as { type?: string; text?: string; attachment?: unknown }
    if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text)
    else if (b.type === 'image' && b.attachment !== undefined) {
      attachments.push({ type: 'image', image: { attachment: (b as UserImage).attachment } })
    }
    else if (b.type === 'file' && b.attachment !== undefined) {
      attachments.push({ type: 'file', file: (b as UserFile).attachment })
    }
    else rest.push(block)
  }
  return { text: texts.join(''), attachments, rest }
}

function retrySeconds(milliseconds: number): number {
  return Math.max(1, Math.ceil(milliseconds / 1_000))
}

interface RetryCountdown {
  deadline: number
  seconds: number
}

/**
 * fork（corum）：网关返回 4xx 且正文读不出时，openai SDK 只给
 * 「400 status code (no body)」——用户既看不懂也不知道改什么。
 * 识别这一形状并补上可操作提示（自建网关最常见的成因是拒绝 developer role）。
 */
const GATEWAY_NO_BODY = /^\d{3}\s*status code\s*\(no body\)/i

function failureMessage(
  message: string,
  code: unknown,
  t: ChatViewSlotProps['t'],
): string {
  if (code === 'AUTH') return t('message.failure.auth')
  if (GATEWAY_NO_BODY.test(message)) return `${message} · ${t('message.failure.gatewayNoBody')}`
  return message
}

function ModelRetryItem({ node, active, t }: {
  node: ModelRetryNode
  active: boolean
  t: ChatViewSlotProps['t']
}) {
  // Anchor the host-scheduled delay to this browser's first render of the
  // retry node. Host event time and Date.now() may belong to different clocks.
  const deadline = useMemo(() => Date.now() + node.delayMs, [node.delayMs, node.seq])
  const scheduledSeconds = retrySeconds(node.delayMs)
  const maximum = node.mode === 'normal' ? node.maxRetries : '∞'
  const [countdown, setCountdown] = useState<RetryCountdown>(() => ({
    deadline,
    seconds: retrySeconds(deadline - Date.now()),
  }))
  const remainingSeconds = countdown.deadline === deadline
    ? countdown.seconds
    : retrySeconds(deadline - Date.now())

  useEffect(() => {
    if (!active) return
    const updateCountdown = (): number => {
      const next = retrySeconds(deadline - Date.now())
      setCountdown(current => (
        current.deadline === deadline && current.seconds === next
          ? current
          : { deadline, seconds: next }
      ))
      return next
    }
    if (updateCountdown() === 1) return
    const timer = window.setInterval(() => {
      if (updateCountdown() === 1) window.clearInterval(timer)
    }, 250)
    return () => { window.clearInterval(timer) }
  }, [active, deadline])

  const label = active
    ? t('message.retry.active')
    : node.retryState === 'cancelled'
      ? t('message.retry.cancelled')
      : node.retryState === 'started'
        ? t('message.retry.started')
        : t('message.retry.scheduled')
  const seconds = active ? remainingSeconds : scheduledSeconds

  return (
    <details className={css.retryRow} data-active={active || undefined}>
      <summary className={css.retrySummary}>
        <span className={css.retryText} role="status">
          {t('message.retry.status', { label, retry: node.retry, maximum, seconds })}
        </span>
      </summary>
      <div className={css.retryDetails}>
        <div>
          <span className={css.retryDetailLabel}>{t('message.retry.delay')}</span>
          {t('duration.milliseconds', { milliseconds: Math.round(node.delayMs) })}
        </div>
        <div>
          <span className={css.retryDetailLabel}>{t('message.retry.failure')}</span>
          {failureMessage(node.failure.message, node.failure.code, t)}
        </div>
      </div>
    </details>
  )
}

/**
 * Persistent, turn-positioned feedback for a terminal failure.
 *
 * 设计源 `AI 会话.pen` → `pg00400` 错误卡定稿（UAewJ · 520 宽 · 两形态 重试 / 继续）：
 * ```
 * ● 本轮运行失败                                  E_GATEWAY_TIMEOUT
 *   模型请求失败：网关 504（上游超时）。这条提问没有任何输出，可直接重试。
 *   [重试]  [复制错误]                        0.8s 后失败 · 0 条输出
 * ```
 * - **本轮 0 条输出 → 「重试」**（原样重发这条提问；原错误行留档不删）；
 * - **已有输出 / 工具结果 → 「继续」**（从断点续跑，不重跑已完成步骤）；
 * - 机制侧 `SessionFace.prompt` 只有 queue / steer、**没有 resume** ⇒ 「继续」按
 *   设计稿降级规则**降级成「重试」**，tooltip 说明原因
 *   （`continuationAvailable` 由 apply 传 false）。
 *
 * 动作能力来自 `ChatNodeOwnerProps.retryLastTurn`（apply 注入的 `session.prompt` 桥）；
 * 缺席（apply 失败 / 无 session 绑定）时动作行不渲染。
 */
function TurnErrorItem({ node, t, retryLastTurn, continuationAvailable, hasOutput }: {
  node: TurnErrorNode
  t: ChatViewSlotProps['t']
  retryLastTurn?: (() => Promise<boolean>) | undefined
  continuationAvailable?: boolean | undefined
  /** 本轮是否已有输出（有 → 设计稿的「继续」形态；无 → 「重试」）。 */
  hasOutput?: boolean | undefined
}) {
  // fork（corum，issue #230）：配额/限流失败多为暂时性限流，裸 JSON 易被误读为「输入过长」——
  // 换成可操作提示；原始错误折叠保留（诊断信息不丢，分类码徽章照常显示）。
  const kind = failureKind(node.code, node.message)
  const hint = kind === 'quota'
    ? t('message.failure.quota')
    : kind === 'rateLimit' ? t('message.failure.rateLimit') : undefined
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  // 设计稿判据：有输出 → 「继续」；但机制无 resume ⇒ 降级成「重试」+ tooltip 说明。
  // 设计稿判据：0 条输出 → 重试；已有输出 → 继续；机制不支持续跑 → 「继续」降级（重发）。
  const actionKind = errorCardActionKind(hasOutput === true, continuationAvailable === true)
  const label = t(errorCardActionLabelKey(actionKind))
  const title = ((): string | undefined => {
    const key = errorCardActionTitleKey(actionKind)
    return key === undefined ? undefined : t(key)
  })()
  const copyError = (): void => {
    const text = [node.code ?? '', node.message].filter(s => s !== '').join(' ')
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true)
      window.setTimeout(() => { setCopied(false) }, 1500)
    }).catch(() => { /* 剪贴板被拒：不改 UI */ })
  }
  return (
    <div className={`${css.turnErrorRow} ${css.turnErrorCard}`} role="status" data-turn-error-card="true">
      <div className={css.turnErrorHead}>
        <StateDot state="error" className={css.turnErrorDot} />
        <span className={css.turnErrorTitle}>{t('message.turnError')}</span>
        {node.code !== undefined && <code className={css.turnErrorCode}>{node.code}</code>}
      </div>
      <div className={css.turnErrorCopy}>
        <span className={css.turnErrorMessage}>{hint ?? failureMessage(node.message, node.code, t)}</span>
        {hint !== undefined && node.message !== '' && (
          <details className={css.turnErrorRaw}>
            <summary>{t('message.failure.raw')}</summary>
            <div>{node.message}</div>
          </details>
        )}
      </div>
      {retryLastTurn !== undefined && (
        <div className={css.turnErrorActions}>
          <button
            type="button"
            className={css.turnErrorPrimary}
            disabled={busy}
            title={title}
            onClick={() => {
              setBusy(true)
              void retryLastTurn().finally(() => { setBusy(false) })
            }}
          >
            {label}
          </button>
          <button type="button" className={css.turnErrorSecondary} onClick={copyError}>
            {copied ? t('message.turnError.copied') : t('message.turnError.copy')}
          </button>
        </div>
      )}
    </div>
  )
}

/** Persistent, turn-positioned notice for a turn ended at the output-token cap. */
function TurnMaxTokensItem({ t }: {
  t: ChatViewSlotProps['t']
}) {
  return (
    <div className={css.turnErrorRow} role="status">
      <StateDot state="warning" className={css.turnErrorDot} />
      <div className={css.turnErrorCopy}>
        <span className={css.maxTokensTitle}>{t('message.maxTokens')}</span>
        <span className={css.turnErrorMessage}>{t('message.maxTokens.hint')}</span>
      </div>
    </div>
  )
}

/** Right-aligned bubble shared by user and steering rows. */
function UserStyleBubble({
  content, renderMessageImages, actions, pending = false, echo = false, referenceLabels = [], skillNames = [], previewAttachments, t, time,
}: {
  content: readonly unknown[]
  renderMessageImages: ChatNodeOwnerProps['renderMessageImages']
  /** Optional IconActions (or similar) below the bubble; receives the joined text. */
  actions?: (text: string) => ReactNode
  /** Whether this is the Host-authoritative pre-admission steering projection. */
  pending?: boolean
  /** Whether this is a local submission echo (invisible marker; the echo renders exactly like its durable replacement). */
  echo?: boolean
  /** Exact session mention labels associated by the adjacent recall node. */
  referenceLabels?: readonly string[]
  /** Skill names the step's `skill-invocation` injections loaded for this message. */
  skillNames?: readonly string[]
  /** Local submission-echo attachments replacing the content-derived attachment sequence. */
  previewAttachments?: readonly PresentedAttachment[]
  t: ChatViewSlotProps['t']
  /** Optional timestamp for the user header (You + time). */
  time?: number
}): ReactNode {
  const { text, attachments: contentAttachments, rest } = contentParts(content)
  const attachments = previewAttachments ?? contentAttachments
  const compactImages = attachments.length > 1
  const truncated = (total: number): string => t('json.truncated', { total })
  const showBubble = text !== '' || rest.length > 0
  return (
    <div
      className={css.userRow}
      data-pending-steering={pending || undefined}
      data-submission-echo={echo || undefined}
      data-time-hover-root
    >
      <div className={css.userStack}>
        {/* 设计稿 `J0yqo` `nqbnK`：单行「你 · 14:32」fs 11 normal `$label-tertiary`。 */}
        <div className={css.userHeader}>
          <span className={css.userHeaderText}>
            {`${t('message.you')}${time === undefined ? '' : ` · ${new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`}`}
          </span>
        </div>
        {attachments.length > 0 && (
          <div className={css.attachmentRow} data-message-attachments>
            {attachments.map((attachment, index) => attachment.type === 'image'
              ? (
                <Fragment key={`image:${index}`}>
                  {renderMessageImages({
                    images: [attachment.image],
                    align: 'end',
                    compact: compactImages,
                  })}
                </Fragment>
              )
              : (
                <span key={`file:${index}`} className={css.fileCard} title={attachment.file.name}>
                  <FileTypeIcon path={attachment.file.name} className={css.fileIcon} />
                  <span className={css.fileContent}>
                    <span className={css.fileName}>{attachment.file.name}</span>
                    <span className={css.fileMeta}>
                      {[extensionOf(attachment.file.name), fileSizeText(attachment.file.bytes)]
                        .filter(Boolean).join(' ')}
                    </span>
                  </span>
                </span>
              ))}
          </div>
        )}
        {showBubble && <div className={css.bubble}>
          {projectUserText(text, referenceLabels, skillNames)}
          {rest.map((block, i) => <JsonBlock key={i} label={t('message.extraBlock')} payload={block} truncatedLabel={truncated} />)}
        </div>}
        {referenceLabels.length > 0 && (
          <div className={css.referenceSummary}>
            {t('message.referenceSummary', { labels: referenceLabels.join(t('message.referenceSeparator')) })}
          </div>
        )}
        {/* 设计稿 `QBBrM` `user-actions`：气泡下方（栈内）右对齐 · gap 2 · opacity .6。 */}
        {actions?.(text)}
      </div>
      {/* 设计稿 `u6yvHL` 用户头像框：28×28 `$glass-3`+border · `user-round` 15。 */}
      <span className={css.userAvatar} aria-hidden>
        <UserRound size={15} strokeWidth={2} />
      </span>
    </div>
  )
}

/**
 * Render one Host-authoritative pending steering item with the same visual
 * language as its eventual durable transcript node. The revert action exists
 * ONLY here: the row lives in the pre-claim window (before
 * `agent/inbox/claimed`), so withdrawing it back to the pending queue is
 * still possible; a claimed steering message is already in the running
 * turn's context and its durable card deliberately offers no revert.
 * @param props - Pending message content, its persisted `source`, revert wiring, and conversation translator.
 * @returns the pending steering bubble (or a turn-trigger card for wake-up messages).
 */
export function PendingSteeringBubble({ content, source, renderMessageImages, onRevert, t }: {
  content: readonly unknown[]
  /**
   * 该条待发送插话的持久化 `source`（next-step inbox 投影项自带）。
   *
   * 唤醒消息（子 Agent 结算 / Agent 间消息 / 目标推进…）走的是**同一条投递通道**：
   * 父 Agent 活跃或阻塞时 `notifySettlement` 用 steer 塞进 next-step inbox，等阻塞解除
   * 投递后才被 durable 投影成通知节点。若这里不看 `source`，同一份运行时通知在
   * pending 阶段会显示成「You 说的话」，结算后才变成通知行 —— 同一件事两种身份。
   */
  source?: unknown
  renderMessageImages: ChatNodeOwnerProps['renderMessageImages']
  /** Withdraw this occurrence back to the pending queue (host updateQueue remove). */
  onRevert: () => Promise<void>
  t: ChatViewSlotProps['t']
}): ReactNode {
  const [busy, setBusy] = useState(false)
  const trigger = triggerSourceOf(source)
  if (trigger !== undefined) {
    // 运行时通知不是用户草稿：**不给撤回按钮**（通知撤不回去，给了就是个假手势），
    // 也绝不能出现 "You"。
    return <TurnTriggerCard source={trigger} content={content as readonly ContentBlock[]} t={t} />
  }
  return (
    <UserStyleBubble
      content={content}
      renderMessageImages={renderMessageImages}
      pending
      t={t}
      actions={text => (
        <MessageIconActions
          text={text}
          clock="start"
          className={css.actions}
          extraActions={(
            <Tooltip label={t('message.revertToQueue')} side="bottom">
              {/* fork（corum）：撤回按钮必须沿用 MessageIconActions 的 .action
                  图标按钮皮肤（28px 幽灵键、tertiary 墨、glass-2 hover），
                  而不是本模块的 css.action —— 后者在本文件里并不存在，
                  className 落成 undefined，按钮退化成浏览器默认按钮
                  （截图里的深色实心方块，issue #124）。
                  图标用 lucide Undo2（撤回/撤销），替代原先语义为「排队」
                  的 ic_queue_outline_14；size 与同排 16px 图标一致。 */}
              <button
                type="button"
                className={iconActionsCss.action}
                aria-label={t('message.revertToQueue')}
                disabled={busy}
                onClick={() => {
                  setBusy(true)
                  void onRevert().catch(() => { /* apply.ts 已 toast 失败原因 */ }).finally(() => { setBusy(false) })
                }}
              >
                <Undo2 size={16} strokeWidth={2} />
              </button>
            </Tooltip>
          )}
          t={t}
        />
      )}
    />
  )
}

/**
 * Render one local transcript or steering submission echo with the same
 * visual language and surface marker as the Host occurrence that replaces
 * it: draft text plus object-URL previews, visible from the submit click
 * until the durable `user/message` or steering occurrence renders.
 * @param props - the session snapshot's pending submission and render seats.
 * @returns the echoed user bubble.
 */
export function PendingSubmissionBubble({ submission, renderMessageImages, t }: {
  submission: PendingSubmission
  renderMessageImages: ChatNodeOwnerProps['renderMessageImages']
  t: ChatViewSlotProps['t']
}): ReactNode {
  const content = useMemo(
    () => (submission.text === '' ? [] : [{ type: 'text', text: submission.text }]),
    [submission.text],
  )
  const previewAttachments = useMemo<readonly PresentedAttachment[]>(
    () => submission.attachments.map(attachment => attachment.type === 'image'
      ? {
        type: 'image',
        image: {
          preview: {
            url: attachment.value.previewUrl,
            ...(attachment.value.name === undefined ? {} : { name: attachment.value.name }),
            ...(attachment.value.width === undefined ? {} : { width: attachment.value.width }),
            ...(attachment.value.height === undefined ? {} : { height: attachment.value.height }),
          },
        },
      }
      : { type: 'file', file: attachment.value }),
    [submission.attachments],
  )
  return (
    <UserStyleBubble
      content={content}
      previewAttachments={previewAttachments}
      renderMessageImages={renderMessageImages}
      pending={submission.placement === 'steering'}
      echo
      t={t}
      time={submission.time}
      actions={text => (
        <MessageIconActions
          text={text}
          clock="start"
          className={css.actions}
          t={t}
        />
      )}
    />
  )
}

/** User and admitted-steering keyed Chat renderer. */
export const UserMessageNodeView = memo(function UserMessageNodeView({
  node, renderMessageImages, t,
}: ChatNodeViewProps<'user' | 'steering'>) {
  const data = node.data
  // 唤醒消息不是用户输入（子 Agent 消息 / 子 Agent 结束 / 目标 / 定时 / 外部事件…）：
  // 渲染成独立卡片，**绝不**套成 "You" 气泡。判据是持久化 `source`，不是文案前缀
  //（理由见 TurnTriggerCard 模块头注）。
  const trigger = triggerSourceOf(data.source)
  if (trigger !== undefined) {
    return <TurnTriggerCard source={trigger} content={data.content} time={data.time} t={t} />
  }
  return (
    <UserStyleBubble
      content={data.content}
      renderMessageImages={renderMessageImages}
      {...data.referenceLabels === undefined ? {} : { referenceLabels: data.referenceLabels }}
      {...data.skillNames === undefined ? {} : { skillNames: data.skillNames }}
      t={t}
      time={data.time}
      actions={text => (
        <MessageIconActions
          text={text}
          clock="start"
          className={css.actions}
          t={t}
        />
      )}
    />
  )
})

/** Injected-context keyed Chat renderer. */
export const ContextMessageNodeView = memo(function ContextMessageNodeView({ node, t }: ChatNodeViewProps<'context'>) {
  const data = node.data
  return (
    <ContextInjectionRow
      content={data.content}
      source={data.source}
      provenance={data.provenance}
      form={data.form}
      t={t}
    />
  )
})

/** Automatic compaction keyed Chat renderer. */
export const CompactionNodeView = memo(function CompactionNodeView({ node, t }: ChatNodeViewProps<'compaction'>) {
  return <CompactionItem node={node.data} t={t} />
})

/** Correlated retry-chain keyed Chat renderer. */
export const RetryNodeView = memo(function RetryNodeView({ node, t }: ChatNodeViewProps<'model-retry'>) {
  const data = node.data
  return <ModelRetryItem node={data.current} active={data.current.retryState === 'scheduled'} t={t} />
})

/**
 * Terminal turn-error keyed Chat renderer.
 *
 * `hasOutput` 判据（设计稿 UAewJ「重试 vs 继续」）：本轮是否已有 assistant 输出
 * （`assistant-step` / `tool-call` 节点）。没有 → 「重试」；有 → 「继续」。
 */
export const TurnErrorNodeView = memo(function TurnErrorNodeView({
  node, t, retryLastTurn, continuationAvailable, useChat,
}: ChatNodeViewProps<'turn-error'>) {
  const hasOutput = useChat((snapshot) => {
    for (const n of snapshot.nodes.values()) {
      if (n.kind === 'assistant-step' || n.kind === 'tool-call') {
        const loc = (n as { location?: { kind?: string; turn?: { turn?: number } } }).location
        if (loc !== undefined && (loc.kind === 'turn' || loc.kind === 'step') && loc.turn?.turn === node.data.turn) return true
      }
    }
    return false
  })
  return (
    <TurnErrorItem
      node={node.data}
      t={t}
      retryLastTurn={retryLastTurn}
      continuationAvailable={continuationAvailable}
      hasOutput={hasOutput}
    />
  )
})

/** Max-tokens turn-end notice keyed Chat renderer. */
export const TurnMaxTokensNodeView = memo(function TurnMaxTokensNodeView({ t }: ChatNodeViewProps<'turn-max-tokens'>) {
  return <TurnMaxTokensItem t={t} />
})

/** Explicit unknown-surface keyed Chat renderer. */
export const UnknownNodeView = memo(function UnknownNodeView({ node, t }: ChatNodeViewProps<'unknown'>) {
  const data = node.data
  return (
    <div className={css.contextRow}>
      <JsonBlock
        label={t('message.unknownSurface', { type: data.type })}
        payload={data.data}
        truncatedLabel={total => t('json.truncated', { total })}
      />
    </div>
  )
})
