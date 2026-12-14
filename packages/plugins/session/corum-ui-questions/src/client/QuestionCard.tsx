/**
 * QuestionCard —— 提问卡片（corum 重设计，design.pen K2M4e9 提取表）。
 *
 * 渲染在输入框正上方（conversation.input.dock），**不遮盖对话与输入框**——
 * 用户可边看清上下文边作答，正在编辑的指令不被打断（区别于官方
 * ui-user-questions 接管整个 composer 的遮盖式模态框）。
 *
 * 结构（提取表）：q-head（题型图标 + 组名 + 标题 + 收起/放弃）→ 作答区
 * （单选 radio / 多选 checkbox / 直接回答多行文本）→ q-foot（左下角翻页
 * ◀ x/n ▶ + 右侧跳过本题 + 提交）。全部走 --corum-* 与 --dsw-alias-* 变量，零硬编码。
 *
 * 交互：**单选选中即自动翻到下一题**（官方 `QuestionComposer.choose()` 的
 * `index + 1` 语义；多选/自由文本/最后一题不翻）。翻页器仍可手动来回改答案。
 */
import { useMemo, useState } from 'react'
import { Check, ChevronLeft, ChevronRight, ChevronUp, MessageCircle, PenLine, X } from 'lucide-react'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import type { PendingQuestion } from './contract.ts'
import css from './QuestionCard.module.css'

/** 一题的作答状态（单选 selected / 多选 multi / 自由文本 text）。 */
interface Draft {
  /** 单选：选中的 option label。 */
  single?: string | undefined
  /** 多选：选中的 option label 集合。 */
  multi: readonly string[]
  /** 自由文本 / 自定义补充。 */
  text: string
  /** 已跳过本题（官方逐题 skip 语义：selected 为空、计入「已答」，不取消整组）。 */
  skipped?: boolean
}

const EMPTY_DRAFT: Draft = { multi: [], text: '' }

/** 题型判定：有 options → 单选/多选；无 → 直接回答。 */
function kindOf(q: AskUserQuestionItem): 'single' | 'multi' | 'free' {
  const opts = q.options ?? []
  if (opts.length === 0) return 'free'
  return q.multiSelect === true ? 'multi' : 'single'
}

export interface QuestionCardProps {
  pending: PendingQuestion
}

/** 单个选项行（radio 或 checkbox，提取表：选中 var(--corum-accent-tint) + active 描边）。 */
function OptionRow({ kind, label, description, checked, onToggle }: {
  kind: 'single' | 'multi'
  label: string
  description?: string | undefined
  checked: boolean
  onToggle: () => void
}) {
  return (
    <button type="button" className={css.option} data-active={checked || undefined} onClick={onToggle}>
      {kind === 'single'
        ? <span className={css.radio} data-on={checked || undefined}>{checked && <span className={css.radioDot} />}</span>
        : <span className={css.checkbox} data-on={checked || undefined}>{checked && <Check size={12} />}</span>}
      <span className={css.optionTx}>
        <span className={css.optionLabel} data-on={checked || undefined}>{label}</span>
        {description !== undefined && <span className={css.optionDesc}>{description}</span>}
      </span>
    </button>
  )
}

export function QuestionCard({ pending }: QuestionCardProps) {
  const questions = pending.questions
  const [index, setIndex] = useState(0)
  const [collapsed, setCollapsed] = useState(false)
  const [drafts, setDrafts] = useState<readonly Draft[]>(() => questions.map(() => EMPTY_DRAFT))
  const [busy, setBusy] = useState(false)

  const total = questions.length
  const current = questions[index]
  const draft = drafts[index] ?? EMPTY_DRAFT

  const setDraft = (patch: Partial<Draft>): void => {
    setDrafts(prev => prev.map((d, i) => (i === index ? { ...d, ...patch } : d)))
  }

  /** 当前题是否可提交：单选需选中或有自定义文本；多选至少一项；直接回答需非空文本。 */
  const canSubmit = useMemo(() => {
    if (current === undefined) return false
    const kind = kindOf(current)
    if (kind === 'single') return draft.single !== undefined || draft.text.trim() !== ''
    if (kind === 'multi') return draft.multi.length > 0 || draft.text.trim() !== ''
    return draft.text.trim() !== ''
  }, [current, draft])

  /** 是否全部题都已作答或跳过（决定可发送整组；官方：answered || skipped）。 */
  const allAnswered = useMemo(() => questions.every((q, i) => {
    const d = drafts[i] ?? EMPTY_DRAFT
    if (d.skipped === true) return true
    const kind = kindOf(q)
    if (kind === 'single') return d.single !== undefined || d.text.trim() !== ''
    if (kind === 'multi') return d.multi.length > 0 || d.text.trim() !== ''
    return d.text.trim() !== ''
  }), [questions, drafts])

  const submitAll = async (): Promise<void> => {
    if (busy || !allAnswered) return
    setBusy(true)
    try {
      // 答案批（AskUserQuestionAnswer 契约）：每题 { id, selected: string[], custom? }。
      // 单选 selected 一个 label；多选 selected 多个；自由文本/自定义补充进 custom。
      const answers = questions.map((q, i) => {
        const d = drafts[i] ?? EMPTY_DRAFT
        // 已跳过的题 selected 为空（官方 skip 语义：该题不计答案、不取消整组）。
        if (d.skipped === true) return { id: q.id, selected: [] }
        const kind = kindOf(q)
        const selected = kind === 'multi' ? [...d.multi] : (d.single === undefined ? [] : [d.single])
        const custom = d.text.trim()
        return {
          id: q.id,
          selected,
          ...(custom === '' ? {} : { custom }),
        }
      })
      await pending.answer({ answers })
    } finally {
      setBusy(false)
    }
  }

  const cancel = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    try { await pending.cancel() } finally { setBusy(false) }
  }

  /**
   * 跳过本题（官方逐题 skip 语义，todo.questions.skip-wired-to-cancel）：
   * 把当前题草稿标 skipped（提交时 selected 为空、计入「已答」）并前进到下一题；
   * **不取消整组**——原先错连到 cancel()（放弃全部问题），与官方逐题 skip 不符。
   */
  const skipCurrent = (): void => {
    setDrafts(prev => prev.map((d, i) => (i === index ? { ...d, skipped: true } : d)))
    if (index < total - 1) setIndex(index + 1)
  }

  if (current === undefined) return null
  const kind = kindOf(current)
  const options = current.options ?? []
  /**
   * 多选选项缺失告警（multi_select 参数被写坏 ⇒ 上游丢 options ⇒ kindOf 降级成
   * 自由文本）。模型把 options 数组写坏时用户会「莫名看到一个文本框」——
   * 静默降级等于隐瞒「模型没给出选项」这个事实。给一行可见告警，但**不拦截**：
   * 保留自由文本输入作为兜底（用户仍可用文字回答，而不是被卡住）。
   * 判定：`multiSelect === true` 且 options 为空（kind 必然已是 'free'）。
   */
  const multiWithoutOptions = kind === 'free' && current.multiSelect === true && options.length === 0

  return (
    <div className={css.card} data-collapsed={collapsed || undefined}>
      {/* q-head：题型图标 + 组名/标题 + 收起/放弃 */}
      <div className={css.head}>
        <span className={css.qIcon}><MessageCircle size={17} /></span>
        <span className={css.headTx}>
          <span className={css.qGroup}>提问</span>
          <span className={css.qTitle}>{current.question}</span>
        </span>
        <button
          type="button"
          className={css.iconBtn}
          aria-label={collapsed ? '展开问题' : '收起问题'}
          onClick={() => setCollapsed(c => !c)}
        >
          <ChevronUp size={16} style={{ transform: collapsed ? 'rotate(180deg)' : undefined }} />
        </button>
        <button type="button" className={css.iconBtn} aria-label="放弃整组问题" onClick={() => { void cancel() }}>
          <X size={15} />
        </button>
      </div>

      {!collapsed && (
        <>
          {/* 作答区：单选 radio / 多选 checkbox / 直接回答多行文本 */}
          {kind !== 'free' && (
            <div className={css.options}>
              {options.map((opt) => {
                const checked = kind === 'single' ? draft.single === opt.label : draft.multi.includes(opt.label)
                return (
                  <OptionRow
                    key={opt.label}
                    kind={kind}
                    label={opt.label}
                    description={opt.description}
                    checked={checked}
                    onToggle={() => {
                      if (kind === 'single') {
                        const next = draft.single === opt.label ? undefined : opt.label
                        setDraft({ single: next })
                        // 单选「选中」即自动翻到下一题（对齐官方 QuestionComposer.choose 的
                        // `index + 1` 语义）：取消选中、最后一题、多选都不翻页。
                        if (next !== undefined && index < total - 1) setIndex(index + 1)
                      } else setDraft({ multi: checked ? draft.multi.filter(l => l !== opt.label) : [...draft.multi, opt.label] })
                    }}
                  />
                )
              })}
            </div>
          )}
          {multiWithoutOptions && (
            <span className={css.multiWarn}>该题应为多选，但模型未提供选项。可直接用下方文本补充回答。</span>
          )}
          <div className={css.custom} data-free={kind === 'free' || undefined}>
            <PenLine size={14} className={css.customIcon} />
            <textarea
              className={css.customInput}
              placeholder={kind === 'free' ? '输入你的回答…' : '补充说明（可选）…'}
              value={draft.text}
              rows={kind === 'free' ? 3 : 1}
              onChange={(e) => setDraft({ text: e.target.value })}
            />
          </div>

          {/* q-foot：左下角翻页 + 右侧跳过/提交 */}
          <div className={css.foot}>
            {total > 1 && (
              <div className={css.pager}>
                <button type="button" className={css.pageBtn} aria-label="上一题" disabled={index === 0} onClick={() => setIndex(i => Math.max(0, i - 1))}>
                  <ChevronLeft size={16} />
                </button>
                <span className={css.pageNum}>{index + 1} / {total}</span>
                <button type="button" className={css.pageBtn} aria-label="下一题" disabled={index === total - 1} onClick={() => setIndex(i => Math.min(total - 1, i + 1))}>
                  <ChevronRight size={16} />
                </button>
              </div>
            )}
            <span className={css.sp} />
            <button type="button" className={css.skipBtn} disabled={busy} onClick={skipCurrent}>跳过本题</button>
            {/* 主按钮按「是否最后一题」分流语义：
                非最后一题 = 「下一题」，当前题可答（canSubmit）即可点，点击前进一题——
                多选/自由题不会自动翻页，这里的按钮就是它们的唯一前进入口；
                最后一题 = 「提交」，语义与原先一致，需全部题作答或跳过（allAnswered）才可点。 */}
            {index === total - 1 ? (
              <button type="button" className={css.submitBtn} disabled={busy || !allAnswered} onClick={() => { void submitAll() }}>
                {busy ? '提交中…' : '提交'}
              </button>
            ) : (
              <button type="button" className={css.submitBtn} disabled={busy || !canSubmit} onClick={() => setIndex(index + 1)}>
                下一题
              </button>
            )}
          </div>
        </>
      )}
    </div>
  )
}
