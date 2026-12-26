/**
 * 右区 **TAB 面板内容区**（设计稿 `design.lib.pen` → `C · 框架 区域` ⑦ 面板容器 6 条）。
 *
 * ## 这是什么
 *
 * ⑦-① 定死「右侧只有一种容器：TAB 面板」。本组件是那个容器的**内容区**：
 * 面板渲染区 ＋ 空态 ＋ 「+」面板选择器。
 *
 * **tab 条不在这里** —— 设计稿把 tab 条放在**标题栏右块内**（`MLDq4`「面板 TAB 条」，
 * 从右区左缘 +8 起，⑨-⑤「tab 永远与编辑器左边缘对齐」）。tab 条由 `CelerFrame` 渲染，
 * 本组件只负责内容区，避免两处各画一份 tab 条。
 *
 * ## 六条规则里本组件负责的部分
 *
 * | 规则 | 本组件的实现 |
 * |---|---|
 * | ① 唯一容器 | 右区只此一叶；面板清单由服务给，不新增区域/列 |
 * | ② 「+」= 面板选择器 | 清单：内建 + 扩展 + 插件；已开的聚焦、没开的就开；扩展带「扩展」标识 |
 * | ③ 关最后一个 → 空态 | `open` 为空时渲染空态（居中提示 + 「打开面板」），**不关右区** |
 * | ④ 底部面板只属工作区 | 面板满高时底部面板不出现（由 CelerFrame 按 `active` 决定挂载） |
 * | ⑥ 高度契约 | 工作区 = 上部 fill + 1px + 底部面板 150；其它 = 满高 |
 *
 * ⑤（设置 = 面板）本轮不做。
 *
 * ## 边界
 *
 * - **不 import 任何实现包**（红线 3）：状态经 props 注入，组件是纯展示。
 * - **不做 app-region**（窗口拖拽命中区一律由标题栏产生）。
 * - 已开面板**全部挂载、只显示 active**（关掉面板只隐藏、不卸载 —— 保住终端会话等运行态）。
 *
 * @module @corum/corum-celer-ui/client/PanelContainer
 */
import { useEffect } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { Globe, LayoutPanelLeft, Plus, Settings } from 'lucide-react'
import { CelerMark } from './CelerMark.tsx'
import {
  isExtensionPanel, isFullHeightPanel,
  type PanelDescriptor, type PanelId, type PanelRegistryState,
} from './panel-registry.ts'
import css from './PanelContainer.module.css'

/** 面板容器的注入面。 */
export interface PanelContainerProps {
  /** 注册表状态快照。 */
  readonly state: PanelRegistryState
  /**
   * 按面板 id 渲染它的内容。
   * @param id - 面板 id。
   * @returns 面板内容。
   */
  readonly renderPanel: (id: PanelId) => ReactNode
  /** 打开 / 聚焦一个面板。 */
  readonly onOpen: (id: PanelId) => void
  /** 面板选择器当前是否展开（受控）。 */
  readonly pickerOpen: boolean
  /** 关闭面板选择器（Esc / 选中后 / 点外部）。 */
  readonly onClosePicker: () => void
  /** 打开面板选择器（空态「新建面板」用）。 */
  readonly onOpenPicker?: (() => void) | undefined
}

/**
 * 面板选择器（设计稿 ⑦-②）。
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
    <div className={css.picker} role="menu" aria-label="打开面板" data-panel-picker="true">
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
              <span className={css.pickerLabel}>{panel.title}</span>
              {isExtensionPanel(panel) && <span className={css.pickerBadge}>扩展</span>}
              {opened && <span className={css.pickerHint}>已打开</span>}
            </button>
          )
        })}
    </div>
  )
}

/**
 * 空态 · 右侧面板全部关闭（设计稿 `vSKbj 空态 · 右侧面板全部关闭`）：
 * 居中 96×96 水印（opacity 0.14）+ 标题 14/600 + 说明 11.5 + 264 宽的 4 个入口
 * （打开工作区 ⌘1 / 打开设置 ⌘, / 打开浏览器 ⌘3 / 新建面板 ＋）。
 * ⑦-③：关掉最后一个 tab 进空态，**右区本身仍开着**。
 */
function PanelEmpty({ onOpen, onOpenPicker }: {
  onOpen: (id: PanelId) => void
  onOpenPicker?: (() => void) | undefined
}): ReactElement {
  return (
    <div className={css.empty} data-panel-empty="true">
      <div className={css.emptyCol}>
        <div className={css.emptyMark} aria-hidden="true">
          <CelerMark size={96} color="var(--celer-mark-cream)" />
        </div>
        <div className={css.emptyTitle}>右侧面板已全部关闭</div>
        <div className={css.emptyDesc}>打开一个面板，或从左侧会话直接进入工作区。</div>
        <div className={css.emptyActions}>
          <button
            type="button"
            className={css.emptyAction}
            data-empty-action="打开工作区"
            onClick={() => { onOpen('workspace') }}
          >
            <LayoutPanelLeft size={15} strokeWidth={2} color="var(--celer-brand-accent)" />
            <span className={css.emptyActionLabel} data-primary="true">打开工作区</span>
            <span className={css.emptyActionSpacer} />
            <span className={css.emptyActionKbd}>⌘1</span>
          </button>
          <button
            type="button"
            className={css.emptyAction}
            data-empty-action="打开设置"
            onClick={() => { onOpen('settings') }}
          >
            <Settings size={15} strokeWidth={2} color="var(--celer-label-secondary)" />
            <span className={css.emptyActionLabel}>打开设置</span>
            <span className={css.emptyActionSpacer} />
            <span className={css.emptyActionKbd}>⌘,</span>
          </button>
          <button
            type="button"
            className={css.emptyAction}
            data-empty-action="打开浏览器"
            onClick={() => { onOpen('browser') }}
          >
            <Globe size={15} strokeWidth={2} color="var(--celer-label-secondary)" />
            <span className={css.emptyActionLabel}>打开浏览器</span>
            <span className={css.emptyActionSpacer} />
            <span className={css.emptyActionKbd}>⌘3</span>
          </button>
          <button
            type="button"
            className={css.emptyAction}
            data-empty-action="新建面板"
            onClick={() => { onOpenPicker?.() }}
          >
            <Plus size={15} strokeWidth={2} color="var(--celer-label-secondary)" />
            <span className={css.emptyActionLabel}>新建面板</span>
            <span className={css.emptyActionSpacer} />
            <span className={css.emptyActionKbd}>＋</span>
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * 右区 TAB 面板内容区。
 * @param props - 见 {@link PanelContainerProps}。
 * @returns 容器元素树。
 */
export function PanelContainer({
  state, renderPanel, onOpen, pickerOpen, onClosePicker, onOpenPicker,
}: PanelContainerProps): ReactElement {
  // ⑦-② 选择器的关闭路径：选中 / **Esc** / **点外部**。前两条原先只有 JSDoc 写了，
  // 实际只实现了「选中」⇒ 点 `+` 之外任何地方 picker 都关不掉（2026-12-19 审查发现）。
  // 点标题栏那个「+」不算外部（它自己 onClick 会 toggle，这里再关一次会「关了又开」）。
  useEffect(() => {
    if (!pickerOpen) return undefined
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClosePicker() }
    const onDown = (e: PointerEvent): void => {
      const target = e.target
      if (!(target instanceof Element)) return
      if (target.closest('[data-panel-picker]') !== null) return
      if (target.closest('[data-panel-tab-add]') !== null) return
      onClosePicker()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onDown, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onDown, true)
    }
  }, [pickerOpen, onClosePicker])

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
      {pickerOpen && (
        <PanelPicker state={state} onPick={onOpen} onClose={onClosePicker} />
      )}

      {/* 内容区：全部已开面板都挂载、只显示 active（关掉面板只隐藏、不卸载）。 */}
      <div className={css.body}>
        {openPanels.length === 0
          ? <PanelEmpty onOpen={onOpen} onOpenPicker={onOpenPicker} />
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
