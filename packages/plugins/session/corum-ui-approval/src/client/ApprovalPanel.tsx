/** 会话流内的一张待审批卡（设计源 `AI 会话.pen` → `pg00400` 定稿 vP9D1）。 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ShieldAlert } from 'lucide-react'
import { revealApproval } from './approval-visibility.ts'
import type { ApprovalComposerProps, PendingApproval } from './contract/slots.ts'
import css from './ApprovalPanel.module.css'

/**
 * Render one pending approval and its optional Tool-owned detail.
 * @param props - selector-matched request and standard Slot props.
 * @returns The approval stream card.
 */
export function ApprovalPanel(props: ApprovalComposerProps) {
  const approval = props.matched
  const detail = approval.callId === undefined
    ? null
    : props.renderSlot('conversation.approval.detail', { callId: approval.callId })
  return <ApprovalFlow key={approval.key} pending={approval} detail={detail} t={props.t} />
}

/**
 * 审批卡的定稿形态（`pg00400`「会话区 · 审批卡（流内 · 三选项）」vP9D1 · 定稿）：
 *
 * ```
 * [adv_icon 14 warn] bash · 请求授权（越权写入工作区之外）      [等待审批 chip]
 * 这一步会写入工作区之外的 shell 配置，按当前「Workspace Write」档位需要你点头。
 * ┌ code（$bg-deep pad[7,9]） ────────────────────────────────┐
 * │ printf 'export PATH=…' >> ~/.zshrc                         │
 * └───────────────────────────────────────────────────────────┘
 * [允许一次] [允许这类] [拒绝]
 * ```
 *
 * - **三选项平铺**（不是旧的「拆分按钮 + 允许方式浮层」）：允许一次（`$brand-primary`，
 *   默认最小授权）/ 允许这类（`$brand-bg`，本会话这类命令不再问）/ 拒绝（`$state-error`）。
 * - head 是**工具名 + 为什么越权 + 等待审批 chip**，不是「avatar + 名 + 等待审批」。
 * - 正文 = 一句人话（`reason`）+ 代码块原文命令（`detail` occupant）。
 * - 卡底一行提示：**Agent 在这里暂停，等你决定（不超时、不自动放行）**。
 *
 * @param props.pending - 待审批请求（toolName / reason / 三档能力）。
 * @param props.detail - Tool 归属的详情 occupant（命令原文，可空）。
 * @param props.t - 审批 locale 座位。
 * @returns 会话流内审批卡。
 */
function ApprovalFlow({ pending, detail, t }: {
  pending: PendingApproval
  detail: ReactNode
  t: ApprovalComposerProps['t']
}) {
  const [answered, setAnswered] = useState(false)
  /** 审批卡容器（click-outside 判定边界；当前只用于卡内 click 关闭的收口，保留 ref）。 */
  const cardRef = useRef<HTMLDivElement | null>(null)
  const answer = (outcome: 'allowed-once' | 'always-allow' | 'rejected'): void => {
    setAnswered(true)
    const settled = outcome === 'always-allow' ? pending.answerAlwaysAllow() : pending.answer(outcome)
    void settled.catch(() => { setAnswered(false) })
  }

  // 等待态：卡在视觉上要「收」住（已答后按钮置灰），并把焦点留给 answered 态。
  // 用 useEffect 而非 useLayoutEffect：SSR（单测 renderToStaticMarkup）下
  // useLayoutEffect 会打 React warning；这里只是滚动可见性，无首帧闪烁风险。
  useEffect(() => {
    if (answered) revealApproval(cardRef.current)
  }, [answered])

  return (
    <div className={css.root} data-approval-key={pending.key}>
      <div className={css.card} ref={cardRef} data-approval-card="true">
        <div className={css.head}>
          <ShieldAlert size={14} strokeWidth={2} className={css.headIcon} aria-hidden="true" />
          <span className={css.tool}>{pending.toolName}</span>
          <span className={css.why}>{t('headline.why')}</span>
          <span className={css.spacer} />
          <span className={css.waitChip}>{t('waiting')}</span>
        </div>
        {pending.reason !== undefined && pending.reason !== '' && (
          <p className={css.reason}>{pending.reason}</p>
        )}
        {detail !== null && (
          <div className={css.code} data-approval-detail="true">{detail}</div>
        )}
        <div className={css.actions}>
          <button
            type="button"
            className={css.allow}
            disabled={answered}
            onClick={() => { answer('allowed-once') }}
          >
            {t('allowOnce')}
          </button>
          <button
            type="button"
            className={css.allowClass}
            disabled={answered || !pending.allowsAlwaysAllow}
            title={t(pending.alwaysAllowScope === 'request' ? 'allowSessionRequest' : 'allowSessionEscalation')}
            onClick={() => { answer('always-allow') }}
          >
            {t('allowSession')}
          </button>
          <button
            type="button"
            className={css.deny}
            disabled={answered}
            onClick={() => { answer('rejected') }}
          >
            {t('reject')}
          </button>
        </div>
      </div>
      <div className={css.waitNote}>
        <span className={css.waitDot} aria-hidden="true" />
        <span>{t('waitNote')}</span>
      </div>
    </div>
  )
}
