/**
 * 只读副栏（设计源 `AI 会话.pen` → `Ey88X` B/F 板「副栏 566 · 只读」）。
 *
 * ## 结构（设计稿实测）
 *
 * | 部件 | 设计值 |
 * |---|---|
 * | 栏头 | 56×44，gap 8，pad `[0,14]`；状态点 6×6 · 名称 fs12.5/700 · 元信息 fs11 · sp · 关闭 20×20 |
 * | 流 | `fill`，gap 12，pad 16；**首行是只读提示** fs11 `$orch-hint` |
 * | 输入框 | **无**（子 Agent 独立上下文，不给人插话） |
 *
 * 流的内容是**子会话自己的对话视图**：用 `SessionScopeOverride` 把会话作用域钉到
 * 子会话 id，再 `SlotView('conversation.view', { only: 'chat' })` 渲它的 ChatView
 * （不带 composer / 不带父会话顶栏 —— 那两样在 `conversation.session` 与
 * `conversation.session.header.*` 上，不在 view 槽里）。
 *
 * @module @corum/corum-celer-ui/client/SplitSecondaryPane
 */
import type { ReactElement, ReactNode } from 'react'

/**
 * `uiRenderer` 服务的窄化能力面（红线 3：不 import 实现包类型）。
 * 形状取自 `corum-ui-renderer` 的 `ScopedSlotComponents` 里副栏用到的两颗组件。
 */
export interface ScopedSlotRenderer {
  readonly SessionScopeOverride: (props: { sessionId: string; children: ReactNode }) => ReactNode
  readonly SlotView: (props: { slotKey: string; ownerProps?: object; opts?: object | undefined }) => ReactNode
}
import css from './SplitSecondaryPane.module.css'

/** ConvViewOwnerProps 的最小面（红线 3：不 import conversation 实现包）。 */
interface ConversationViewOwnerProps {
  viewRequest: null
  openView: (view: string, focus: string) => void
  completeViewRequest: () => void
}

const NO_VIEW_OPEN = (): void => {}
const CONVERSATION_VIEW_OWNER: ConversationViewOwnerProps = {
  viewRequest: null,
  openView: NO_VIEW_OPEN,
  completeViewRequest: NO_VIEW_OPEN,
}

/** 副栏 props。 */
export interface SplitSecondaryPaneProps {
  /** 子会话 id。 */
  readonly sessionId: string
  /** 栏头标题（子 Agent 名）。 */
  readonly title: string
  /** 合栏。 */
  readonly onClose: () => void
  /** renderer 提供的跨 bundle 槽渲染面（`SessionScopeOverride` + `SlotView`）。 */
  readonly renderer: ScopedSlotRenderer | undefined
  /** 只读提示文案。 */
  readonly readonlyNote: string
  /** 关闭按钮 aria-label。 */
  readonly closeLabel: string
}

/**
 * 只读副栏。
 * @param props - 见 {@link SplitSecondaryPaneProps}。
 * @returns 副栏元素树。
 */
export function SplitSecondaryPane({
  sessionId, title, onClose, renderer, readonlyNote, closeLabel,
}: SplitSecondaryPaneProps): ReactElement {
  let flow: ReactNode = null
  if (renderer !== undefined) {
    const Scope = renderer.SessionScopeOverride
    const View = renderer.SlotView
    flow = (
      <Scope sessionId={sessionId}>
        <View slotKey="conversation.view" ownerProps={CONVERSATION_VIEW_OWNER} opts={{ only: 'chat' }} />
      </Scope>
    )
  }
  return (
    <aside className={css.root} data-celer-split-pane="true" aria-label={title}>
      <header className={css.head} data-celer-split-head="true">
        <span className={css.dot} aria-hidden />
        <span className={css.name}>{title}</span>
        <span className={css.spacer} />
        <button type="button" className={css.close} aria-label={closeLabel} onClick={onClose}>×</button>
      </header>
      <div className={css.body} data-celer-split-body="true">
        <p className={css.readonly} data-celer-split-readonly="true">{readonlyNote}</p>
        <div className={css.flow} data-celer-split-flow="true">{flow}</div>
      </div>
    </aside>
  )
}
