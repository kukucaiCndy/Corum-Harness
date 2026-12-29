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
 * | ③ 关最后一个 → 空态 | `open` 为空时渲染空态 `vSKbj`（欢迎引导 + 快捷能力卡片），**不关右区** |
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
import { Code, Globe, Settings, Terminal } from 'lucide-react'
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

/** 空态开口环参数（56×56 水印三层环共用，设计稿 `ra6Jz`）。 */
const EMPTY_WATERMARK_START_ANGLE = 35.5
const EMPTY_WATERMARK_SWEEP_ANGLE = 289
const EMPTY_WATERMARK_BANDS = [
  { size: 56, innerRadius: 0.8527 },
  { size: 44.7104, innerRadius: 0.8155 },
  { size: 33.432, innerRadius: 0.7468 },
] as const

/**
 * 画一个开口圆环的 SVG `d`（0° 在右侧、顺时针为正；pen 的 ellipse innerRadius 用 stroke 环近似）。
 * @param cx - 圆心 x。
 * @param cy - 圆心 y。
 * @param r - 中线半径。
 * @param startDeg - 起始角（度）。
 * @param sweepDeg - 扫过角（度）。
 * @returns `d` 属性字符串。
 */
function ringArcPath(cx: number, cy: number, r: number, startDeg: number, sweepDeg: number): string {
  const rad = (deg: number): number => (deg * Math.PI) / 180
  const a0 = rad(startDeg)
  const a1 = rad(startDeg + sweepDeg)
  const x0 = cx + r * Math.cos(a0)
  const y0 = cy + r * Math.sin(a0)
  const x1 = cx + r * Math.cos(a1)
  const y1 = cy + r * Math.sin(a1)
  const largeArc = sweepDeg > 180 ? 1 : 0
  return `M ${x0} ${y0} A ${r} ${r} 0 ${largeArc} 1 ${x1} ${y1}`
}

/** 空态水印（设计稿 `ra6Jz`：56×56、opacity 0.22，三层 $mark-cream 开口环 + $mark-pink 粉点）。 */
function EmptyWatermark(): ReactElement {
  return (
    <svg
      className={css.watermark}
      width={56}
      height={56}
      viewBox="0 0 56 56"
      fill="none"
      aria-hidden="true"
      data-empty-watermark="true"
    >
      {EMPTY_WATERMARK_BANDS.map((band, index) => {
        const outer = band.size / 2
        const inner = outer * band.innerRadius
        const mid = (outer + inner) / 2
        return (
          <path
            key={index}
            d={ringArcPath(28, 28, mid, EMPTY_WATERMARK_START_ANGLE, EMPTY_WATERMARK_SWEEP_ANGLE)}
            stroke="var(--celer-mark-cream)"
            strokeWidth={outer - inner}
            strokeLinecap="butt"
          />
        )
      })}
      <rect x={28.532} y={26.124} width={4.6704} height={4.6704} rx={0.35} fill="var(--celer-mark-pink)" />
    </svg>
  )
}

/**
 * 快捷打开面板卡片清单（设计稿 `vSKbj` 的 4 张 card）。
 *
 * - 只有「编辑器」是强调态（`$brand-border-30` 描边 + `$accent-tint` icon-box + `$brand-accent` 图标），
 *   其余 3 张都是普通态（`$glass-border` + `$glass-2` + `$label-secondary`）。
 * - `panelId` 为 null 的是「终端」：本仓 `BUILTIN_PANELS` 没有 `terminal` 面板 ⇒ 降级 disabled + title。
 * - `shortcut` 按稿面原样展示（`⌘1` / `⌘2` / `⌘3` / `⌘,`）。不另接全局快捷键：
 *   稿面标注的键位与实际动作不一致（`⌘1` 标在编辑器而非工作区，`⌘3` 标在终端），
 *   且 `CelerFrame` 已把 `Cmd+1` / `Cmd+2` 占用为分栏主/副栏聚焦。
 */
const EMPTY_CARDS: readonly {
  readonly key: string
  readonly panelId: PanelId | null
  readonly title: string
  readonly desc: string
  readonly shortcut: string
  readonly emphasized?: boolean
  readonly disabledTitle?: string
}[] = [
  { key: 'editor', panelId: 'editor', title: '编辑器', desc: '代码、Diff 与文件浏览', shortcut: '⌘1', emphasized: true },
  { key: 'browser', panelId: 'browser', title: '浏览器', desc: '实时预览页面与抓取', shortcut: '⌘2' },
  { key: 'terminal', panelId: null, title: '终端', desc: '命令行、构建输出与问题', shortcut: '⌘3', disabledTitle: '终端面板尚未接入' },
  { key: 'settings', panelId: 'settings', title: '设置', desc: '模型、沙箱与外观配置', shortcut: '⌘,' },
]

/** 卡片图标（lucide：code / globe / terminal / settings，14×14）。 */
function CardIcon({ cardKey, color }: { cardKey: string; color: string }): ReactElement {
  const props = { size: 14, strokeWidth: 2, color }
  switch (cardKey) {
    case 'editor': return <Code {...props} data-card-icon="code" />
    case 'browser': return <Globe {...props} data-card-icon="globe" />
    case 'terminal': return <Terminal {...props} data-card-icon="terminal" />
    default: return <Settings {...props} data-card-icon="settings" />
  }
}

/** 底部快捷提示（设计稿 `vNfhs`：kbd 与 label 均为纯展示，不可点击）。 */
const EMPTY_TIPS: readonly { readonly kbd: string; readonly label: string }[] = [
  { kbd: '⌘K', label: '命令面板' },
  { kbd: '⌘O', label: '打开文件或目录' },
  { kbd: '⌘\\', label: '收起工作区' },
]

/**
 * 空态 · 工作区（设计稿 `design.lib.pen` `vSKbj`「空态 · 工作区」，祖先 `right ← body`）：
 * 工作区无打开面板（`panels.open.length === 0`）时整块展示欢迎引导 + 4 张快捷能力卡片 + 底部快捷提示。
 * ⑦-③：关掉最后一个 tab 进空态，**右区本身仍开着**（收起整列走标题栏右上角面板开关）。
 */
export function PanelEmpty({ onOpen }: {
  onOpen: (id: PanelId) => void
}): ReactElement {
  return (
    <div className={css.empty} data-panel-empty="true">
      <div className={css.emptyCol}>
        <div className={css.hero}>
          <EmptyWatermark />
          <div className={css.emptyTitle}>工作区已就绪</div>
          <div className={css.emptyDesc}>左侧对话涉及的文件、预览或面板会在此展开，也可以直接打开面板开始。</div>
        </div>

        <div className={css.grid}>
          <div className={css.secHead}>
            <span className={css.secLabel}>打开面板</span>
            <span className={css.secHint}>也可点顶栏 ＋ 添加扩展面板</span>
          </div>
          {[0, 1].map(rowIndex => (
            <div key={rowIndex} className={css.cardRow}>
              {EMPTY_CARDS.slice(rowIndex * 2, rowIndex * 2 + 2).map((card) => {
                const disabled = card.panelId === null
                return (
                  <button
                    key={card.key}
                    type="button"
                    className={card.emphasized === true ? `${css.card} ${css.cardEmphasis}` : css.card}
                    data-empty-card={card.key}
                    data-emphasis={card.emphasized === true ? 'true' : 'false'}
                    disabled={disabled}
                    title={card.disabledTitle ?? `打开${card.title}`}
                    onClick={() => {
                      if (card.panelId !== null) onOpen(card.panelId)
                    }}
                  >
                    <span className={css.cardTop}>
                      <span className={card.emphasized === true ? `${css.iconBox} ${css.iconBoxEmphasis}` : css.iconBox}>
                        <CardIcon
                          cardKey={card.key}
                          color={card.emphasized === true ? 'var(--celer-brand-accent)' : 'var(--celer-label-secondary)'}
                        />
                      </span>
                      <span className={css.shortcut}>{card.shortcut}</span>
                    </span>
                    <span className={css.cardText}>
                      <span className={css.cardTitle}>{card.title}</span>
                      <span className={css.cardDesc}>{card.desc}</span>
                    </span>
                  </button>
                )
              })}
            </div>
          ))}
        </div>

        <div className={css.footer}>
          <div className={css.sep} />
          <div className={css.tipsRow}>
            {EMPTY_TIPS.map(tip => (
              <div key={tip.kbd} className={css.tip} data-empty-tip={tip.kbd}>
                <span className={css.kbd}>
                  <span className={css.kbdKey}>{tip.kbd}</span>
                </span>
                <span className={css.tipLabel}>{tip.label}</span>
              </div>
            ))}
          </div>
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
          ? <PanelEmpty onOpen={onOpen} />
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
