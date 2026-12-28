/**
 * 设置中心的**可复用控件**（逐值取自 `设置中心.pen` v4，**全部经 MCP `execute` 读叶子节点**）。
 *
 * ## 数值对账（MCP 读到的原始值）
 *
 * | 控件 | 规格 |
 * |---|---|
 * | `Sec` 分类 | gap 5（B 组 4）；标题 fs 11 / 600 `$label-tertiary` |
 * | `Card` 卡片 | padding 12 / gap 6 / `$glass-1` / 1px `$glass-border`（可选 pad：memory 8 / loose 10 / wide 12·14 / pad14 14 / h10 10·14） |
 * | `Row` 行 | A 组：高 40 · gap 10 · gap2（文案内）· 标题 11/600 · 说明 9/1.2；B 组：标题 13/600 · 说明 11 · gap1；D/E/F 组：标题 12/600 · 说明 10.5/1.35 · padding 10 0；紧凑行 32 |
 * | `Select` | 130×24 · pad 0/8 · 11×11 chevron · fs10；E 组 156×26 / 112×26 / 96×26 / 256×26 |
 * | `Switch` | 36×20 · r0（设计 `k:CDs9f` 无 cornerRadius）· knob 16×16 圆点 · 关=`$label-dimmed` · 开=`$brand-primary` |
 * | `Slider` | 150 宽 · 轨道 4 高 r999 · knob 12 · 刻度 8 |
 * | `Radio` | 18×18 · stroke 1.5 · 选中 `$brand-primary` 描边 + dot 8（E 组 16×16·dot 6 / 15×15·dot 5.5） |
 * | `Checkbox` | 15×15 · 描边 `$glass-border-active` · 选中 `$brand-primary` |
 * | 按钮 | `btn` 26 高 pad 0/10；`primary` `$brand-primary`；`danger` FF5C5C 10%/40%；`chip` 28 高 |
 * | `Pill` | 页头状态 pill：24 高 r999 pad 0/10 gap 6 dot 6 + 10.5 |
 * | `Avatar` | 30 / 40 / 44 / 88 |
 *
 * @module @corum/corum-celer-ui/client/settings-controls
 */
import type { CSSProperties, ReactElement, ReactNode } from 'react'
import { Check, ChevronRight } from 'lucide-react'
import css from './SettingsCenter.module.css'

/** 密度（逐字取自设计稿节点：a / b / d）。 */
export type ControlDensity = 'a' | 'b' | 'd'

/** 分类区（`分类 · <name>`）。 */
export function Sec({ title, sub, right, children }: {
  title: string
  /** 设计稿里部分分类标题是 13/normal 而非 11/600（如 B/D 组的「自动放行」「诊断信息」）。 */
  sub?: boolean
  right?: ReactNode
  children: ReactNode
}): ReactElement {
  return (
    <div className={css.sec}>
      {right === undefined
        ? <div className={sub === true ? css.secTitleSub : css.secTitle}>{title}</div>
        : (
          <div className={css.secHead}>
            <div className={css.secHeadLeft}>
              <span className={sub === true ? css.secTitleSub : css.secTitle}>{title}</span>
            </div>
            {right}
          </div>
        )}
      {children}
    </div>
  )
}

/** 卡片（`卡片 · <name>`）。 */
export function Card({ pad, danger, children }: {
  pad?: 'memory' | 'loose' | 'wide' | 'pad14' | 'h10' | 'w11' | 'p14g8' | 't10g6' | 'm12g6' | 'm12g10'
  danger?: boolean
  children: ReactNode
}): ReactElement {
  return (
    <div className={css.card} data-pad={pad} data-danger={danger === true ? 'true' : undefined}>
      {children}
    </div>
  )
}

/** 一行设置：文案（标题 + 说明）↔ 控件。 */
export function Row({
  label, desc, meta, children, dense, pad, last, style,
}: {
  label: string
  desc?: string
  meta?: ReactNode
  children?: ReactNode
  /** 记忆页那种 padding 2/0 · min-height 0 的紧凑行。 */
  dense?: boolean
  /** D/E 组那种 padding 10/0 + 下边框的行。 */
  pad?: boolean
  /** pad 行的最后一行去边框。 */
  last?: boolean
  style?: CSSProperties
}): ReactElement {
  return (
    <div
      className={pad === true ? css.rowPad : (dense === true ? `${css.row} ${css.rowDense}` : css.row)}
      data-last={last === true ? 'true' : undefined}
      style={style}
    >
      <div className={css.rowText}>
        <span className={css.rowLabel}>{label}</span>
        {desc !== undefined && desc !== '' && <span className={css.rowDesc}>{desc}</span>}
      </div>
      {meta !== undefined && <span className={css.rowMeta}>{meta}</span>}
      {children}
    </div>
  )
}

/** 紧凑行（编辑器「排版细节 / 显示细节」：32 高 · 只有标题 · 无说明）。 */
export function CompactRow({ label, children }: { label: string; children?: ReactNode }): ReactElement {
  return (
    <div className={css.compactRow}>
      <span className={css.rowLabel}>{label}</span>
      {children}
    </div>
  )
}

/** 下拉选项。 */
export interface SelectOption {
  readonly id: string
  readonly label: string
}

/**
 * 下拉控件（视觉 130×24；E 组用 size 变体）。
 * @param props - 值 / 选项 / 回调 / 禁用 / 尺寸 / aria。
 * @returns 选择控件。
 */
export function Select({
  value, options, onChange, disabled, ariaLabel, size,
}: {
  value: string
  options: readonly SelectOption[]
  onChange: (id: string) => void
  disabled?: boolean
  ariaLabel?: string
  /** `lg` 156×26（浏览器内核）/ `sm` 96×26（超时）/ `md` 112×26（保留周期）/ `wide` 填充宽 24（路由表）。 */
  size?: 'lg' | 'sm' | 'md' | 'wide'
}): ReactElement {
  return (
    <select
      className={css.selectNative}
      data-size={size}
      value={value}
      disabled={disabled === true}
      aria-label={ariaLabel}
      onChange={(e) => { onChange(e.target.value) }}
    >
      {options.map(o => (
        <option key={o.id} value={o.id}>{o.label}</option>
      ))}
      {!options.some(o => o.id === value) && <option value={value}>{value}</option>}
    </select>
  )
}

/**
 * 开关（36×20 · r0 · knob 16×16）。开=`$brand-primary`、关=`$label-dimmed`。
 * @param props - 开 / 切换 / 禁用 / aria。
 * @returns 开关按钮。
 */
export function Switch({
  on, onToggle, disabled, ariaLabel,
}: {
  on: boolean
  onToggle: (next: boolean) => void
  disabled?: boolean
  ariaLabel?: string
}): ReactElement {
  return (
    <button
      type="button"
      role="switch"
      className={css.switch}
      aria-checked={on}
      aria-label={ariaLabel}
      data-on={on ? 'true' : 'false'}
      disabled={disabled === true}
      onClick={() => { onToggle(!on) }}
    >
      <span className={css.switchKnob} />
    </button>
  )
}

/** 滑块档位。 */
export interface SliderStep {
  readonly id: string
  readonly label: string
  readonly px: number
}

/**
 * 滑块（界面字号；轨道 4 高 r999、knob 12、刻字 8）。
 * @param props - 当前档 id / 档位 / 回调 / 禁用 / aria。
 * @returns 滑块。
 */
export function Slider({
  value, steps, onChange, disabled, ariaLabel,
}: {
  value: string
  steps: readonly SliderStep[]
  onChange: (id: string) => void
  disabled?: boolean
  ariaLabel?: string
}): ReactElement {
  const index = Math.max(0, steps.findIndex(s => s.id === value))
  const ratio = steps.length <= 1 ? 0 : index / (steps.length - 1)
  return (
    <div className={css.slider}>
      <div className={css.sliderTrack}>
        <span className={css.sliderLine} />
        <span className={css.sliderKnob} style={{ left: `calc(${String(ratio * 100)}% - 6px)` }} />
        <input
          type="range"
          className={css.sliderInput}
          min={0}
          max={Math.max(0, steps.length - 1)}
          step={1}
          value={index}
          disabled={disabled === true}
          aria-label={ariaLabel}
          onChange={(e) => {
            const step = steps[Number(e.target.value)]
            if (step !== undefined) onChange(step.id)
          }}
        />
      </div>
      <div className={css.sliderScale}>
        {steps.map(s => <span key={s.id}>{s.label}</span>)}
      </div>
    </div>
  )
}

/**
 * 单选框（18×18 · stroke 1.5 · 选中 dot 8；`small` = 16×16 dot 6）。
 * @param props - 选中 / 回调 / 禁用 / aria / 小尺寸。
 * @returns 单选按钮。
 */
export function Radio({
  on, onSelect, disabled, ariaLabel, small,
}: {
  on: boolean
  onSelect: () => void
  disabled?: boolean
  ariaLabel?: string
  small?: boolean
}): ReactElement {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      aria-label={ariaLabel}
      className={small === true ? `${css.radio} ${css.radioSm}` : css.radio}
      data-on={on ? 'true' : 'false'}
      disabled={disabled === true}
      onClick={onSelect}
    >
      {on && <span className={css.radioDot} />}
    </button>
  )
}

/**
 * 勾选框（15×15）。
 * @param props - 选中 / 回调 / 禁用 / aria。
 * @returns 勾选框。
 */
export function Checkbox({
  on, onToggle, disabled, ariaLabel,
}: { on: boolean; onToggle: () => void; disabled?: boolean; ariaLabel?: string }): ReactElement {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={on}
      aria-label={ariaLabel}
      className={css.checkbox}
      data-on={on ? 'true' : 'false'}
      disabled={disabled === true}
      onClick={onToggle}
    >
      {on && <Check size={10} strokeWidth={3} color="var(--celer-label-on-brand)" />}
    </button>
  )
}

/**
 * 行内文本按钮 / 按钮（`style` 决定外观：纯文本 / 玻璃 btn 26 高 / primary / danger / chip 28 高）。
 * @param props - style / 文案 / 回调 / 禁用 / aria。
 * @returns 按钮。
 */
export function LinkButton({
  children, onClick, disabled, ariaLabel, style: styleName, on: onState, chevron,
}: {
  children: ReactNode
  onClick?: () => void
  disabled?: boolean
  ariaLabel?: string
  style?: 'btn' | 'primary' | 'danger' | 'chip'
  /** chip 的选中态。 */
  on?: boolean
  /** 尾随 `chevron-right` 12×12 `$label-tertiary`（设计 `VUltp`「去开启」）。 */
  chevron?: boolean
}): ReactElement {
  return (
    <button
      type="button"
      className={css.linkBtn}
      data-style={styleName}
      data-on={onState === true ? 'true' : undefined}
      disabled={disabled === true}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      {children}
      {chevron === true && <ChevronRight size={12} strokeWidth={2} color="var(--celer-label-tertiary)" aria-hidden />}
    </button>
  )
}

/**
 * 玻璃动作按钮（26 高 · pad 0/10 · gap 5）。
 * @param props - 文案 / 回调 / 禁用 / aria。
 * @returns 动作按钮。
 */
export function ActionButton({
  children, onClick, disabled, ariaLabel, primary,
}: {
  children: ReactNode
  onClick?: () => void
  disabled?: boolean
  ariaLabel?: string
  primary?: boolean
}): ReactElement {
  return (
    <button
      type="button"
      className={css.actionBtn}
      style={primary === true ? { background: 'var(--celer-brand-primary)', borderColor: 'var(--celer-brand-primary)', color: 'var(--celer-label-on-brand)', fontWeight: 600 } : undefined}
      disabled={disabled === true}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

/**
 * 页头状态 pill（24 高 r999 · dot 6 · 10.5）。
 * @param props - 文案 / 点色 / aria。
 * @returns pill。
 */
export function Pill({ children, tone, dot = true }: {
  children: ReactNode
  tone?: 'success' | 'dim' | 'warn' | 'error'
  dot?: boolean
}): ReactElement {
  return (
    <span className={css.pill}>
      {dot && <span className={css.pillDot} data-tone={tone ?? 'success'} />}
      {children}
    </span>
  )
}

/**
 * 页头控件（month-picker / filter / 按钮：28 高 或 26 高）。
 * @param props - 文案 / 回调 / 小尺寸 / aria。
 * @returns 控件。
 */
export function HeaderControl({
  children, size, onClick, ariaLabel, disabled,
}: {
  children: ReactNode
  size?: 'sm'
  onClick?: () => void
  ariaLabel?: string
  disabled?: boolean
}): ReactElement {
  if (onClick === undefined) {
    return <span className={css.headerControl} data-size={size}>{children}</span>
  }
  return (
    <button type="button" className={css.headerBtn} aria-label={ariaLabel} disabled={disabled === true} onClick={onClick}>
      {children}
    </button>
  )
}

/**
 * 头像（圆 / 方、按尺寸）。
 * @param props - 尺寸 / 文案 / 颜色。
 * @returns 头像。
 */
export function Avatar({ size = 'md', text, color }: {
  size?: 'sm' | 'md' | 'lg' | 'xl'
  text: string
  color?: string
}): ReactElement {
  return (
    <span className={css.avatar} data-size={size} style={color === undefined ? undefined : { background: color, color: '#FFFFFF', borderColor: 'transparent' }}>
      {text}
    </span>
  )
}

/** 页脚注记（fs 9 `$label-dimmed`；B 组 10.5）。 */
export function FootNote({ children }: { children: ReactNode }): ReactElement {
  return <div className={css.footNote}>{children}</div>
}

/** 信息块（终端「两类回执说明」：padding 10 · gap 4 · `$orch-panel`）。 */
export function InfoBox({ children }: { children: ReactNode }): ReactElement {
  return <div className={css.infoBox}>{children}</div>
}

/** 错误行（写入失败 / 服务未就绪时的如实说明）。 */
export function ErrorLine({ children }: { children: ReactNode }): ReactElement {
  return <div className={css.errorLine} role="alert">{children}</div>
}

/** 空态说明（列表无内容时）。 */
export function EmptyNote({ children }: { children: ReactNode }): ReactElement {
  return <div className={css.emptyNote}>{children}</div>
}

/** 工具卡（联网搜索 tool / 浏览器模式卡）。 */
export function ToolCard({
  on, onSelect, disabled, ariaLabel, children,
}: {
  on?: boolean
  onSelect?: () => void
  disabled?: boolean
  ariaLabel?: string
  children: ReactNode
}): ReactElement {
  if (onSelect === undefined) {
    return <div className={css.toolCard} data-on={on === true ? 'true' : 'false'}>{children}</div>
  }
  return (
    <button
      type="button"
      className={css.toolCard}
      data-on={on === true ? 'true' : 'false'}
      aria-label={ariaLabel}
      disabled={disabled === true}
      onClick={onSelect}
    >
      {children}
    </button>
  )
}
