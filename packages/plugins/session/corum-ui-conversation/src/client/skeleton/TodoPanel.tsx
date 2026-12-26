/**
 * 任务控件（`TodoPanel`）—— 设计源 `AI 会话.pen` → `hJpKX`「BUG-3 任务卡片 · 设计稿」
 * （候选 07，五条规格 + A/B/C 三态板，2026-12-25 按用户拍板「统一按设计稿」落地）。
 *
 * ## 为什么重写（旧形 → 新形）
 *
 * 旧展开形「把全部条目一次铺开」：高度 = 条目数 × 行高（3 条 126px / 12 条 360px /
 * 30 条 828px），条目一多就把输入框一路顶上去、会话区被压扁。新形**拆成两层**：
 *
 * | 层 | 尺寸 | 内容 |
 * |---|---|---|
 * | 折叠（默认） | 40px 胶囊 | list-checks 14 + 「任务」13/500 + 计数「3 / 12」13 + 圆点进度线（右对齐）+ chevron 10 |
 * | 展开 | **恒 96px** = 表头 40 + 焦点行 56 | 焦点行只讲「现在做哪条、下一条是什么」+「全部 N 项」chip |
 * | 浮层 | 484×285 absolute（贴胶囊上方 8px） | 全量清单：分组（已完成 / 进行中 / 待处理）+ 内滚 + 底渐隐 + footer |
 *
 * 条目多少，对输入框的挤压完全一样（设计稿规格 1）。
 *
 * ## 五条规格（逐条落位）
 *
 * 1. **展开高恒 96**（表头 40 + 焦点行 56），与条目数无关；
 * 2. **只讲「现在 + 接下来」**：焦点行 = 当前项（7×7 warn 点 + 13/500 primary）+
 *    下一项（corner-down-right 10 + 11.5/400 tertiary），其余只给数量（「全部 N 项」）；
 * 3. **全量另开一层**：浮层 484×285 `#0E0E1CF7`，absolute 贴胶囊上方 8px、带外阴影、
 *    盖住会话但不参与布局（点触发器 / Esc / 点浮层外 = 关）；
 * 4. **三处同源**：胶囊 10 点滑窗、计数、浮层分组标题与行序，全部由同一份 todo 数组派生；
 * 5. **收放不位移**：浮层先收、再回到 40px 胶囊，位置逐像素不变；浮层关闭不改变下方元素位置。
 *
 * 其余沿用上一版已对稿的规则：>10 项只显示 10 个点的滑动窗口（完成的前缀滚出）；
 * 圆点语义（绿=已完成 / 黄=进行中 + 双层 halo / 白紫=待办 60%）；连接虚线（已完成段
 * 绿 55%、其后 glass-border 70%，3×2 虚线段流动）；hover 浮出当前任务名（纯 CSS 浮层）。
 *
 * @module @corum/corum-ui-conversation/client/skeleton/TodoPanel
 */
import { Fragment, useEffect, useRef, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// The domain's client-namespace pure-type outlet: one import edge delivers
// the `todos` projection-key merge and the payload type (type-only).
import type { TodoItem } from '@deepseek-ai/dsh-tool-todo/client'
import {
  IconChecklistOutlineMedium, IconChevronDownOutlineMedium, IconChevronUpOutlineMedium,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { NS } from '../locales.ts'
import type { ConversationKey } from '../locales.ts'
import css from './TodoPanel.module.css'

export interface TodoPanelProps {
  /** The session's current plan (empty renders nothing) — selected by the dock adapter. */
  todos: readonly TodoItem[]
  /** The dock entry's locale seat, passed down as a plain prop. */
  t: TodoDockProps['t']
}

/** 进度线一个圆点的语义色（设计稿 hJpKX A 板：绿 / 黄 + halo / 白紫）。 */
type TodoDotTone = 'done' | 'active' | 'pending'

/** 单个任务的圆点色调（status → tone，闭合联合穷尽）。 */
function dotTone(status: TodoItem['status']): TodoDotTone {
  switch (status) {
    case 'completed': return 'done'
    case 'in_progress': return 'active'
    case 'pending': return 'pending'
    /* v8 ignore next -- closed TodoItem status union */
    default: return 'pending'
  }
}

/** 连接虚线（节点 i 与 i+1 之间）的色调：进行中之前的绿、其后 neutral。 */
function connectorTone(index: number, activeIndex: number): 'done' | 'idle' {
  if (activeIndex < 0) return 'idle'
  return index < activeIndex ? 'done' : 'idle'
}

/** 进度线最多显示的圆点数（设计稿 hJpKX A 板：12 项 → 滑窗 10 点）。 */
const MAX_DOTS = 10

/**
 * 进度线（10 点滑窗）：扁平序列 dot / connector / dot / connector …
 * @param props.todos - 全部任务。
 * @returns 线元素。
 */
function ProgressLine({ todos }: { todos: readonly TodoItem[] }) {
  const activeIndex = todos.findIndex(item => item.status === 'in_progress')
  const startIndex = todos.length <= MAX_DOTS
    ? 0
    : Math.max(0, (activeIndex === -1 ? todos.length - MAX_DOTS : Math.min(activeIndex, todos.length - MAX_DOTS)))
  const windowTodos = todos.slice(startIndex, startIndex + MAX_DOTS)
  return (
    <div className={css.line} aria-hidden="true">
      {windowTodos.map((item, windowIndex) => {
        const index = startIndex + windowIndex
        const tone = dotTone(item.status)
        return (
          <Fragment key={`${index}:${item.content}`}>
            {windowIndex > 0 && (
              <span className={css.connector} data-tone={connectorTone(index - 1, activeIndex)} />
            )}
            <span className={css.dot} data-tone={tone}>
              {tone === 'active' && (
                <>
                  <span className={css.haloOuter} />
                  <span className={css.haloInner} />
                </>
              )}
            </span>
          </Fragment>
        )
      })}
    </div>
  )
}

/** 当前焦点项（进行中优先 → 最后一条 → 第一条）。 */
function focusOf(todos: readonly TodoItem[]): TodoItem | undefined {
  return todos.find(item => item.status === 'in_progress') ?? todos[todos.length - 1] ?? todos[0]
}

/** 焦点项的下一条（「接下来」；无则 undefined）。 */
function nextOf(todos: readonly TodoItem[], focus: TodoItem | undefined): TodoItem | undefined {
  if (focus === undefined) return undefined
  const index = todos.indexOf(focus)
  if (index < 0) return undefined
  for (let i = index + 1; i < todos.length; i += 1) {
    const candidate = todos[i]
    if (candidate !== undefined && candidate.status !== 'completed') return candidate
  }
  return undefined
}

/** 浮层的三组顺序（设计稿 C 板：已完成 → 进行中 → 待处理）。 */
const POPOVER_GROUPS: readonly { status: TodoItem['status']; key: ConversationKey }[] = [
  { status: 'completed', key: 'todo.group.done' },
  { status: 'in_progress', key: 'todo.group.active' },
  { status: 'pending', key: 'todo.group.pending' },
]

export function TodoPanel({ todos, t }: TodoPanelProps) {
  const [expanded, setExpanded] = useState(false)
  const [popoverOpen, setPopoverOpen] = useState(false)
  const rootRef = useRef<HTMLElement | null>(null)

  // 浮层关闭：Esc + 点浮层/胶囊外（设计稿规格 5「点触发器 / Esc / 点浮层外」）。
  useEffect(() => {
    if (!popoverOpen) return undefined
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setPopoverOpen(false)
    }
    const onPointerDown = (e: PointerEvent): void => {
      const el = rootRef.current
      if (el !== null && e.target instanceof Node && !el.contains(e.target)) setPopoverOpen(false)
    }
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [popoverOpen])

  if (todos.length === 0) return null

  const done = todos.filter(item => item.status === 'completed').length
  const active = todos.filter(item => item.status === 'in_progress').length
  const pending = todos.length - done - active
  // 设计稿 hJpKX A 板：计数是「3 / 12」（已完成 / 总数）两段式，不是旧的
  // 「2 已完成 · 1 进行中 · 3 待处理」三段。
  const countText = `${done} / ${todos.length}`
  const focus = focusOf(todos)
  const next = nextOf(todos, focus)
  const allLabel = t('todo.all', { total: todos.length })
  const summary = `${t('todo.title')} ${countText}`

  return (
    <section
      ref={rootRef}
      className={css.root}
      data-testid="todo-panel"
      data-expanded={expanded}
      data-popover-open={popoverOpen}
    >
      <button
        type="button"
        className={css.trigger}
        aria-expanded={expanded}
        aria-label={`${summary}；${expanded ? t('todo.collapse') : t('todo.expand')}`}
        onClick={() => {
          // 收放不位移（规格 5）：收起时先关浮层（浮层先收）再回胶囊。
          setExpanded((prev) => {
            if (prev) setPopoverOpen(false)
            return !prev
          })
        }}
      >
        <span className={css.lead} aria-hidden><IconChecklistOutlineMedium size={14} /></span>
        <span className={css.title}>{t('todo.title')}</span>
        <span className={css.progress}>{countText}</span>
        <ProgressLine todos={todos} />
        <span className={css.chevron} data-expanded={expanded}>
          {/* 设计稿 VVoDi ④ / hJpKX：折叠 chevron-up（点它展开），展开 chevron-down（点它收起）。
              issue #125 的「折叠向下」与本设计稿相反 —— 用户 2026-12-25 拍板按设计稿。 */}
          {expanded ? <IconChevronDownOutlineMedium size={10} /> : <IconChevronUpOutlineMedium size={10} />}
        </span>
      </button>

      {/* hover 任务名浮层（纯 CSS，设计稿交互④）：只在折叠态出现（展开后焦点行已显示）。 */}
      {!expanded && (
        <div className={css.tooltip} role="tooltip">
          {focus !== undefined ? focus.content : ''}
        </div>
      )}

      {/* 展开态（定稿 hJpKX B 板 · 定高 96 = 表头 40 + 焦点行 56）：
          只讲「现在做哪条、下一条是什么」，其余只给数量。 */}
      {expanded && (
        <div className={css.body} data-todo-body="true">
          <div className={css.focus}>
            <div className={css.now}>
              <span className={css.pulse} aria-hidden />
              <span className={css.nowText}>{focus !== undefined ? focus.content : ''}</span>
            </div>
            {next !== undefined && (
              <div className={css.next}>
                <span className={css.nextIcon} aria-hidden>↳</span>
                <span className={css.nextText}>{next.content}</span>
              </div>
            )}
          </div>
          <button
            type="button"
            className={css.allChip}
            aria-haspopup="dialog"
            aria-expanded={popoverOpen}
            onClick={() => { setPopoverOpen(v => !v) }}
          >
            <span>{allLabel}</span>
            <span className={css.allChev} aria-hidden>›</span>
          </button>
        </div>
      )}

      {/* 全量浮层（定稿 hJpKX C 板）：484×285，absolute 贴胶囊上方 8px，
          盖住会话但不推动它（规格 3）。三组（已完成 → 进行中 → 待处理）+ 内滚 + 底渐隐。 */}
      {expanded && popoverOpen && (
        <div className={css.popover} role="dialog" aria-label={t('todo.popover.title')} data-todo-popover="true">
          <div className={css.popHead}>
            <span className={css.popLead} aria-hidden><IconChecklistOutlineMedium size={14} /></span>
            <span className={css.popTitle}>{t('todo.popover.title')}</span>
            <span className={css.popCount}>{todos.length}</span>
            <span className={css.popSpacer} />
            <button
              type="button"
              className={css.popClose}
              aria-label={t('todo.popover.close')}
              onClick={() => { setPopoverOpen(false) }}
            >
              ×
            </button>
          </div>
          <div className={css.popViewport} data-todo-popover-viewport="true">
            {POPOVER_GROUPS.map((group) => {
              const items = todos.filter(item => item.status === group.status)
              if (items.length === 0) return null
              return (
                <Fragment key={group.status}>
                  <div className={css.popGroup}>
                    {t(group.key, { count: items.length })}
                  </div>
                  {items.map(item => (
                    <div key={item.content} className={css.popItem} data-tone={dotTone(item.status)}>
                      <span className={css.popMark} data-tone={dotTone(item.status)} aria-hidden>
                        {group.status === 'completed' ? '✓' : ''}
                      </span>
                      <span className={css.popItemText}>{item.content}</span>
                      {group.status === 'in_progress' && (
                        <span className={css.popTag}>{t('todo.group.activeTag')}</span>
                      )}
                    </div>
                  ))}
                </Fragment>
              )
            })}
          </div>
          <div className={css.popFade} aria-hidden />
          <div className={css.popDivider} aria-hidden />
          <div className={css.popFoot}>
            <span>{t('todo.popover.footer', { total: todos.length, done, pending: pending + active })}</span>
            <span className={css.popSpacer} />
            <span>{t('todo.popover.esc')}</span>
          </div>
        </div>
      )}
    </section>
  )
}

/** Props for the projected todo dock. */
export type TodoDockProps = PropsRuntime<'conversation.input.dock'> & PropsLocale<'conversation'>

/** Renders the current todo projection, or nothing when it is absent. */
export function TodoDock({ useProjection, t }: TodoDockProps) {
  const todos = useProjection('todos')
  return <TodoPanel todos={todos ?? []} t={t} />
}

/** Registers the projected todo dock. */
export const todoDockEntry = {
  name: 'conversation-todo-dock',
  inject: ['slots'],
  apply(ctx: Context): void {
    ctx.slots.inject('conversation.input.dock', () =>
      ctx.slots.register({ name: 'conversation.input.dock', id: 'todo', order: 0, locale: NS }, TodoDock))
  },
}
