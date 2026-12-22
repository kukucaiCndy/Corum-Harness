/**
 * 右区 **TAB 面板容器**（设计稿 `design.lib.pen` → `C · 框架 区域` ⑦ 面板容器 6 条）。
 *
 * ## 这是什么
 *
 * ⑦-① 定死「右侧只有一种容器：TAB 面板」。本组件就是那个容器：
 * tab 条（可关可加）＋ 面板内容渲染区 ＋ 空态。状态在 `panel-registry.ts`
 * （cordis 服务 `panelRegistry`），本组件只做渲染投影——**不改状态**，
 * 一切写操作回服务。
 *
 * ## 槽位关系（面板 ≠ 槽位）
 *
 * 面板按 id `renderSlot` 那个槽：occupant 继续经 `ctx.slots.inject` 挂进各自的槽
 * （`corum.editor` / `corum.testsuite` / …），**occupant 包零改动**。槽的声明权仍归壳
 * （`kind:'single'` 排他不变），「禁止新增区域」由本容器兑现——右区只有它一个叶子。
 *
 * ## 六条规则里本组件负责的部分
 *
 * | 规则 | 本组件的实现 |
 * |---|---|
 * | ① 唯一容器 | 右区只此一叶；面板清单由服务给，不新增区域/列 |
 * | ② 「+」= 面板选择器 | `+` 打开清单：内建 + 扩展 + 插件；已开的聚焦、没开的就开；扩展带「扩展」标识 |
 * | ③ 关最后一个 → 空态 | `open` 为空时渲染空态（居中提示 + 「打开面板」），**不关右区** |
 * | ④ 底部面板只属工作区 | 面板满高时底部面板不出现（由 AppFrame 按 `active` 的 `fullHeight` 决定挂载） |
 * | ⑥ 高度契约 | 工作区 = 上部 fill + 1px + 底部 150；其它 = 满高 |
 *
 * ⑤（设置 = 面板）本轮不做：设置仍是 modal。
 *
 * ## 边界
 *
 * - **不 import 任何实现包**（红线 3）：状态经 props 注入，组件是纯展示。
 * - **不做 app-region**（窗口拖拽命中区一律由标题栏产生，见 corum-ui-titlebar 的
 *   拖拽不变式）；tab 条落在标题栏右块内时由壳负责定位。
 * - 面板不可用（插件卸载）时 tab 置灰、点击不动。
 *
 * @module @corum/corum-ide-ui/client/PanelContainer
 */
import type { ReactElement, ReactNode } from 'react'
import { Plus, X } from 'lucide-react'
import {
  isExtensionPanel, isFullHeightPanel,
  type PanelDescriptor, type PanelId, type PanelRegistryState,
} from './panel-registry.ts'
import css from './PanelContainer.module.css'

/** 面板容器注入面（壳把服务投影成 props 下发；组件是纯展示，不碰 cordis）。 */
export interface PanelContainerProps {
  /** 注册表状态快照。 */
  readonly state: PanelRegistryState
  /**
   * 按面板 id 渲染它的槽内容（壳传 `renderDynamicSlot` 的结果）。
   * @param id - 面板 id（= 槽名）。
   * @returns 槽内容；未注册 occupant 时为 null（由调用方兜底空态）。
   */
  readonly renderPanel: (id: PanelId) => ReactNode
  /** 打开 / 聚焦一个面板。 */
  readonly onOpen: (id: PanelId) => void
  /** 关掉一个面板。 */
  readonly onClose: (id: PanelId) => void
  /** 面板选择器当前是否展开（受控：壳持有，便于 Esc / 点外部收口）。 */
  readonly pickerOpen: boolean
  /** 切换面板选择器的开合。 */
  readonly onTogglePicker: () => void
  /** 关闭面板选择器（Esc / 选中后 / 点外部）。 */
  readonly onClosePicker: () => void
}

/** tab 的可访问名（`+` 选择器里的项也用它）。 */
function tabLabel(panel: PanelDescriptor): string {
  return panel.title
}

/**
 * 面板选择器（设计稿 ⑦-②：「+」= 面板选择器）。
 *
 * 列出全部已注册面板；已打开的标「已打开」并点击聚焦，没开的点击打开；
 * 非内建面板带「扩展」标识。
 */
function PanelPicker({ state, onPick, onClose }: {
  state: PanelRegistryState
  onPick: (id: PanelId) => void
  onClose: () => void
}): ReactElement {
  return (
    <div className={css.picker} role="menu" aria-label="打开面板">
      {state.registered.length === 0
        ? <div className={css.pickerEmpty}>暂无已注册面板</div>
        : state.registered.map((panel) => {
          const opened = state.open.includes(panel.id)
          const disabled = panel.available === false
          return (
            <button
              key={panel.id}
              type="button"
              role="menuitem"
              className={css.pickerItem}
              data-panel-id={panel.id}
              data-opened={opened ? 'true' : 'false'}
              disabled={disabled}
              onClick={() => { onPick(panel.id); onClose() }}
            >
              <span className={css.pickerLabel}>{tabLabel(panel)}</span>
              {isExtensionPanel(panel) && <span className={css.pickerBadge}>扩展</span>}
              {opened && <span className={css.pickerHint}>已打开</span>}
            </button>
          )
        })}
    </div>
  )
}

/**
 * 右区 TAB 面板容器。
 * @param props - 见 {@link PanelContainerProps}。
 * @returns 面板容器元素树。
 */
export function PanelContainer({
  state, renderPanel, onOpen, onClose, pickerOpen, onTogglePicker, onClosePicker,
}: PanelContainerProps): ReactElement {
  const byId = new Map(state.registered.map(p => [p.id, p]))
  const openPanels = state.open
    .map(id => byId.get(id))
    .filter((p): p is PanelDescriptor => p !== undefined)
  const activePanel = state.active === null ? null : byId.get(state.active) ?? null

  return (
    <div
      className={css.container}
      data-active-panel={state.active ?? ''}
      data-active-full-height={activePanel !== null && isFullHeightPanel(activePanel) ? 'true' : 'false'}
    >
      {/* tab 条：设计稿 panel-tab（74×28 · r6 · gap 6 · pad [0,10] · name fs12 · x 11×11）。 */}
      <div className={css.tabStrip} role="tablist" aria-label="面板">
        {openPanels.map((panel) => {
          const selected = panel.id === state.active
          const disabled = panel.available === false
          return (
            <div
              key={panel.id}
              className={css.tab}
              role="tab"
              aria-selected={selected}
              aria-controls={`panel-body-${panel.id}`}
              data-panel-id={panel.id}
              data-extension={isExtensionPanel(panel) ? 'true' : 'false'}
            >
              <button
                type="button"
                className={css.tabName}
                disabled={disabled}
                onClick={() => { onOpen(panel.id) }}
              >
                {tabLabel(panel)}
              </button>
              <button
                type="button"
                className={css.tabClose}
                aria-label={`关闭 ${tabLabel(panel)}`}
                onClick={() => { onClose(panel.id) }}
              >
                <X size={11} strokeWidth={2} />
              </button>
            </div>
          )
        })}
        <span className={css.spacer} />
        {/* 「+」= 面板选择器入口（设计稿 ⑦-②）。 */}
        <div className={css.pickerAnchor}>
          <button
            type="button"
            className={css.pickerTrigger}
            aria-label="打开面板"
            aria-haspopup="menu"
            aria-expanded={pickerOpen}
            onClick={onTogglePicker}
          >
            <Plus size={15} strokeWidth={2} />
          </button>
          {pickerOpen && (
            <PanelPicker state={state} onPick={onOpen} onClose={onClosePicker} />
          )}
        </div>
      </div>

      {/* 内容区：全部已开面板都挂载、只显示 active（关掉面板只隐藏、不卸载）。 */}
      <div className={css.body}>
        {openPanels.length === 0
          ? (
            // ⑦-③：关掉最后一个 tab → 面板容器进空态（居中提示 + 「打开面板」），不是把右区整个关掉。
            <div className={css.empty} data-panel-empty="true">
              <div className={css.emptyHint}>右侧面板已全部关闭</div>
              <button type="button" className={css.emptyAction} onClick={onTogglePicker}>
                打开面板
              </button>
            </div>
          )
          : openPanels.map((panel) => (
            <div
              key={panel.id}
              id={`panel-body-${panel.id}`}
              role="tabpanel"
              className={css.panelBody}
              data-panel-id={panel.id}
              data-active={panel.id === state.active ? 'true' : 'false'}
              hidden={panel.id !== state.active}
            >
              {renderPanel(panel.id)}
            </div>
          ))}
      </div>
    </div>
  )
}
