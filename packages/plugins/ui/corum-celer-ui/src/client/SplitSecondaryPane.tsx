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
import { useState, type ReactElement, type ReactNode } from 'react'
import { Activity } from 'lucide-react'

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
  /**
   * 并行子 Agent 名单（切换器；设计稿 `Ey88X` C 板）。**最多两栏，并行靠换人**：
   * 点名单里的项 = 副栏内容整体替换，主栏与栏宽都不动。
   */
  readonly peers?: readonly { readonly id: string; readonly title: string; readonly running: boolean }[] | undefined
  /** 当前在副栏里的子会话 id（名单里标「当前」）。 */
  readonly currentId?: string | undefined
  /** 切到另一个子会话（替换副栏内容）。 */
  readonly onSwitch?: ((id: string, title: string) => void) | undefined
  /**
   * 副栏「流 / 轨迹」二态（设计稿 `Ey88X` B 板栏头 btn-回放 26×24 `#A9ACFF1F`）：
   * 点它 = 副栏切到「轨迹」模式，再点回到实时流（同容器内切换，不开新窗口）。
   * 未给该能力（renderer 缺面）时不渲染这颗按钮。
   */
  readonly canReplay?: boolean | undefined
  /** 副栏二态（受控；缺省时用组件内部状态）。 */
  readonly mode?: 'stream' | 'trajectory' | undefined
  /** 切二态（栏头「回放」按钮）。 */
  readonly onModeChange?: ((mode: 'stream' | 'trajectory') => void) | undefined
  /**
   * 窄窗单栏降级（D5 G 板）：副栏自身的 44 栏头让位给壳的 44 面包屑顶栏
   * （`data-celer-split-narrow-head`）⇒ 这里隐藏 `.head`，只留只读说明行 + 子会话流。
   */
  readonly narrow?: boolean | undefined
}

/**
 * 只读副栏。
 * @param props - 见 {@link SplitSecondaryPaneProps}。
 * @returns 副栏元素树。
 */
export function SplitSecondaryPane({
  sessionId, title, onClose, renderer, readonlyNote, closeLabel, peers, currentId, onSwitch, canReplay,
  mode, onModeChange, narrow,
}: SplitSecondaryPaneProps): ReactElement {
  const [pickerOpen, setPickerOpen] = useState(false)
  /** 副栏二态：实时流 / 轨迹回放（同容器切换）。受控优先（壳给了 mode 就用壳的）。 */
  const [localMode, setLocalMode] = useState<'stream' | 'trajectory'>('stream')
  const activeMode = mode ?? localMode
  const changeMode = (next: 'stream' | 'trajectory'): void => {
    if (onModeChange !== undefined) onModeChange(next)
    else setLocalMode(next)
  }
  const switcher = peers !== undefined && peers.length > 1 && onSwitch !== undefined
  let flow: ReactNode = null
  if (renderer !== undefined) {
    const Scope = renderer.SessionScopeOverride
    const View = renderer.SlotView
    flow = (
      <Scope sessionId={sessionId}>
        {activeMode === 'stream'
          ? <View slotKey="conversation.view" ownerProps={CONVERSATION_VIEW_OWNER} opts={{ only: 'chat' }} />
          : <View slotKey="corum.trajectory" ownerProps={{}} />}
      </Scope>
    )
  }
  return (
    <aside
      className={css.root}
      data-celer-split-pane="true"
      data-narrow={narrow === true ? 'true' : undefined}
      aria-label={title}
      tabIndex={-1}
    >
      <header className={css.head} data-celer-split-head="true">
        <span className={css.dot} aria-hidden />
        <span className={css.name}>{title}</span>
        <span className={css.spacer} />
        {canReplay === true && renderer !== undefined && (
          <button
            type="button"
            className={css.replay}
            data-celer-split-replay="true"
            data-mode={activeMode}
            aria-pressed={activeMode === 'trajectory'}
            aria-label={activeMode === 'trajectory' ? '回到实时流' : '回放'}
            title={activeMode === 'trajectory' ? '回到实时流' : '回放'}
            onClick={() => { changeMode(activeMode === 'stream' ? 'trajectory' : 'stream') }}
          >
            <Activity size={14} strokeWidth={2} aria-hidden />
          </button>
        )}
        {switcher && (
          <div className={css.switcherWrap}>
            <button
              type="button"
              className={css.switcher}
              aria-haspopup="listbox"
              aria-expanded={pickerOpen}
              data-celer-split-switcher="true"
              onClick={() => { setPickerOpen(open => !open) }}
            >
              {`${String(peers.length)} 个并行`}
            </button>
            {pickerOpen && (
              <div className={css.picker} role="listbox" data-celer-split-picker="true">
                {peers.map(peer => (
                  <button
                    key={peer.id}
                    type="button"
                    role="option"
                    aria-selected={peer.id === currentId}
                    className={css.pickerItem}
                    data-current={peer.id === currentId ? 'true' : undefined}
                    onClick={() => {
                      setPickerOpen(false)
                      if (peer.id !== currentId) onSwitch(peer.id, peer.title)
                    }}
                  >
                    <span className={css.dot} data-running={peer.running ? 'true' : 'false'} aria-hidden />
                    <span className={css.pickerName}>{peer.title}</span>
                    {peer.id === currentId && <span className={css.pickerNow}>当前</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <button type="button" className={css.close} aria-label={closeLabel} onClick={onClose}>×</button>
      </header>
      <div className={css.body} data-celer-split-body="true">
        <p className={css.readonly} data-celer-split-readonly="true">{readonlyNote}</p>
        <div className={css.flow} data-celer-split-flow="true">{flow}</div>
      </div>
    </aside>
  )
}
