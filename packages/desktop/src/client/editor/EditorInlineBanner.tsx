/**
 * 编辑器列通用「文档流内嵌横幅挂件」（`编辑器.pen` `a57If` 外部改动冲突 / `MYnDM` 只读大文件）。
 *
 * 稿面规则 `yySHe` / `hJVuh`：冲突与提示采用文档流内嵌横幅（将编辑区下推），不悬浮遮挡代码首行。
 * 两屏稿面规格完全一致（仅图标、文案、按钮文字与图标色调不同），故抽成同一组件供 S3 复用：
 * - 容器：fill `$menu-bg`（light `#FFFFFF` / dark `#1B1B27`）· bottom 1px `$glass-border` · pad [10,14] · gap 10 · r0 · 外阴影 `0 12px 32px #00000080`；
 * - 子节点顺序：icon 14×14 → col（标题 12.5/600 + 说明 11.5）→ 动作按钮（高 26）→ 关闭 `x` 13×13。
 */
import type { ReactNode } from 'react'
import { X, type LucideIcon } from 'lucide-react'
import css from './EditorColumn.module.css'

export interface EditorInlineBannerProps {
  /** 横幅标识（写入 `data-inline-banner`，便于测试与实机区分具体挂件，如 `external-conflict`）。 */
  bannerId: string
  /** 区域无障碍名（`role="region"` 的 aria-label）。 */
  ariaLabel: string
  /** 左侧 lucide 图标组件（14×14）。 */
  icon: LucideIcon
  /** 图标色调：`warn` = `$state-warn`（冲突 `a57If`）；`accent` = `$brand-accent`（只读大文件 `MYnDM`）。 */
  iconTone?: 'warn' | 'accent'
  /** 标题（稿面 `Bbvx4`：Inter 12.5 / 600 `$label-primary`）。 */
  title: string
  /** 说明（稿面 `pZ5iC`：Inter 11.5 / normal `$label-secondary`）。 */
  description: ReactNode
  /** 主按钮文案（稿面 `stMk8`：Inter 12 / 600）。 */
  actionLabel: string
  onAction: () => void
  onClose: () => void
  /** 关闭钮无障碍名（默认「关闭横幅」）。 */
  closeAriaLabel?: string
  /** 主按钮禁用态（可选；不传 = 可用，外部冲突 `a57If` 行为不变）。 */
  actionDisabled?: boolean
  /** 主按钮 title 说明（可选）。 */
  actionTitle?: string
}

export function EditorInlineBanner({
  bannerId,
  ariaLabel,
  icon: Icon,
  iconTone = 'warn',
  title,
  description,
  actionLabel,
  onAction,
  onClose,
  closeAriaLabel = '关闭横幅',
  actionDisabled = false,
  actionTitle,
}: EditorInlineBannerProps): React.ReactElement {
  return (
    <div className={css.inlineBanner} role="region" aria-label={ariaLabel} data-inline-banner={bannerId}>
      <Icon size={14} strokeWidth={1.8} className={iconTone === 'accent' ? css.inlineBannerIconAccent : css.inlineBannerIcon} data-inline-banner-icon="" />
      <div className={css.inlineBannerCol} data-inline-banner-col="">
        <div className={css.inlineBannerTitle} data-inline-banner-title="">{title}</div>
        <div className={css.inlineBannerDesc} data-inline-banner-desc="">{description}</div>
      </div>
      <button type="button" className={css.inlineBannerBtn} onClick={onAction} disabled={actionDisabled} title={actionTitle} data-inline-banner-action="">{actionLabel}</button>
      <button type="button" className={css.inlineBannerClose} aria-label={closeAriaLabel} title={closeAriaLabel} onClick={onClose} data-inline-banner-close="">
        <X size={13} strokeWidth={1.8} />
      </button>
    </div>
  )
}
