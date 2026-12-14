/**
 * ide-shell theme layer: 矩道 Celer Harness 的设计盘（设计库 `A · 设计系统` 权威值）。
 *
 * 2026-12-13 **全量换盘**：墨 `#0E0E1C` / 米白 `#F2EFE5` + 唯一彩色靖蓝 accent；霓虹紫 /
 * 霓虹青 / 淡紫文字族全部退场。此前本层只覆盖约 20 个官方 alias token，其余（描边 l2–l4、
 * 交互面、状态次级、代码/diff、浮层、滚动条…）仍落官方默认的蓝灰盘，与新盘混在一起会
 * 露出蓝调；现按设计库把**全部 101 个 alias + 设置卡 / 引导**一起映射。
 *
 * 映射原则（DESIGN §1）：主按钮与选中靠**明度翻转**（brand-primary = 墨/米白），不做彩色
 * 大底；accent 只用于「需要你注意」的东西；状态色只有 error / success / warn / idle / diff。
 *
 * 不注册新 theme id：mode 轴（minimal/IDE）与 theme 轴（light/dark/system）正交，IDE 模式
 * 只是给**同一对**内置 light/dark 换皮。故这里叠一层 token 覆盖（`corum-glass`）到当前
 * 主题上，经 `ctx.theme.overrideTokens` 把设计语义映射到官方 `--dsw-alias-*`。
 * @module ide-shell/client/theme-layer
 */

import type { ThemeTokenOverrides } from '@deepseek-ai/dsh-client-ui-theme/client'

/** The alias-token override layer. Every value is a `{ light, dark }` pair. */
export const GLASS_TOKENS: ThemeTokenOverrides = {
  // ── 背景层（窗口底 = 纯色 bg-base；玻璃层 = 设计库 glass-1..3 / glass）──
  '--dsw-alias-bg-base': { light: '#F2EFE5', dark: '#0E0E1C' },
  '--dsw-alias-bg-document-preview': { light: '#F6F2E8', dark: '#0A0A12' },
  '--dsw-alias-bg-document-selection': { light: '#3A3EA81F', dark: '#A9ACFF24' },
  '--dsw-alias-bg-layer-1': { light: '#FFFFFFA8', dark: '#1919249E' },
  '--dsw-alias-bg-layer-2': { light: '#FFFFFF95', dark: '#2121319E' },
  '--dsw-alias-bg-layer-3': { light: '#FFFFFF82', dark: '#2A2A3A95' },
  '--dsw-alias-bg-mask-1': { light: '#0000003D', dark: '#00000080' },
  '--dsw-alias-bg-mask-2': { light: '#0000001F', dark: '#00000033' },
  '--dsw-alias-bg-mask-3': { light: '#0000007A', dark: '#0000007A' },
  '--dsw-alias-bg-mask-drop': { light: '#FFFFFFB3', dark: '#191924B3' },
  '--dsw-alias-bg-mask-photo': { light: '#000000E0', dark: '#000000E0' },
  '--dsw-alias-bg-module-platform': { light: '#0E0E1C07', dark: '#2C2C3A22' },
  '--dsw-alias-bg-multi-select': { light: '#0E0E1C0D', dark: '#F2EFE51A' },
  '--dsw-alias-bg-overlay': { light: '#FFFFFF95', dark: '#212131D9' },
  '--dsw-alias-bg-skeleton': { light: '#0E0E1C0A', dark: '#F2EFE514' },

  // ── 描边（设计库 glass-border / orch-divider / orch-panel-border 的阶梯）──
  '--dsw-alias-border-inverted': { light: '#00000000', dark: '#F2EFE50F' },
  '--dsw-alias-border-inverted2': { light: '#00000000', dark: '#F2EFE514' },
  '--dsw-alias-border-l1': { light: '#0E0E1C1A', dark: '#F2EFE52E' },
  '--dsw-alias-border-l2': { light: '#0E0E1C1F', dark: '#F2EFE533' },
  '--dsw-alias-border-l2-darkmode-thin': { light: '#0E0E1C1F', dark: '#F2EFE51F' },
  '--dsw-alias-border-l3': { light: '#0E0E1C29', dark: '#F2EFE54D' },
  '--dsw-alias-border-l4': { light: '#0E0E1C38', dark: '#F2EFE566' },

  // ── 品牌（明度翻转：墨 / 米白；不是彩色）──
  '--dsw-alias-brand-primary': { light: '#0E0E1C', dark: '#F2EFE5' },
  '--dsw-alias-brand-primary-invert': { light: '#0E0E1C', dark: '#F2EFE5' },
  '--dsw-alias-brand-primary-new-colorprimary-new-color': { light: '#3A3EA8', dark: '#A9ACFF' },
  '--dsw-alias-brand-text': { light: '#0E0E1C', dark: '#F2EFE5' },

  // ── 按钮 ──
  '--dsw-alias-button-contrast-fill': { light: '#565149', dark: '#F2EFE5' },
  '--dsw-alias-button-elevated-fill': { light: '#FFFFFF95', dark: '#2121319E' },
  '--dsw-alias-button-floating-fill': { light: '#FFFFFF', dark: '#191924' },
  '--dsw-alias-button-floating-hover': { light: '#F6F2E8', dark: '#2A2A3A' },
  '--dsw-alias-button-ghost-active-border': { light: '#0E0E1C4D', dark: '#F2EFE54D' },
  '--dsw-alias-button-ghost-active-fill': { light: '#E6E0D0', dark: '#212131' },
  '--dsw-alias-button-ghost-active-hover': { light: '#DAD7CF', dark: '#2A2A3A' },
  '--dsw-alias-button-info-fill': { light: '#3A3EA8', dark: '#A9ACFF' },
  '--dsw-alias-button-info-hover': { light: '#3A3EA8', dark: '#A9ACFF' },
  '--dsw-alias-button-primary-dimmed': { light: '#E6E0D0', dark: '#212131' },
  '--dsw-alias-button-primary-fill': { light: '#0E0E1C', dark: '#F2EFE5' },
  '--dsw-alias-button-primary-hover': { light: '#2C2C3A', dark: '#DAD7CF' },
  '--dsw-alias-button-tool-bar-fill': { light: '#0E0E1C14', dark: '#F2EFE51F' },
  '--dsw-alias-button-tool-bar-fill-invisible': { light: '#0E0E1C0F', dark: '#F2EFE514' },
  '--dsw-alias-button-tool-bar-hover': { light: '#0E0E1C26', dark: '#F2EFE52E' },

  // ── 代码 / diff（add-text / del-text 一族）──
  '--dsw-alias-code-diff-added': { light: '#1F6B4F14', dark: '#5FD3A61F' },
  '--dsw-alias-code-diff-deleted': { light: '#B3261E14', dark: '#FF7B6E1F' },
  '--dsw-alias-file-diff-added-bg': { light: '#1F6B4F14', dark: '#5FD3A61F' },
  '--dsw-alias-file-diff-added-gutter': { light: '#1F6B4F0F', dark: '#5FD3A614' },
  '--dsw-alias-file-diff-added-marker': { light: '#1F6B4F', dark: '#5FD3A6' },
  '--dsw-alias-file-diff-deleted-bg': { light: '#B3261E14', dark: '#FF7B6E1F' },
  '--dsw-alias-file-diff-deleted-gutter': { light: '#B3261E0F', dark: '#FF7B6E14' },
  '--dsw-alias-file-diff-deleted-marker': { light: '#B3261E', dark: '#FF7B6E' },

  // ── 交互面（orch-row-hover / orch-hover / accent-tint）──
  '--dsw-alias-interactive-bg-active': { light: '#0E0E1C1A', dark: '#F2EFE524' },
  '--dsw-alias-interactive-bg-hover': { light: '#0E0E1C0D', dark: '#F2EFE51A' },
  '--dsw-alias-interactive-bg-hover-accent': { light: '#3A3EA824', dark: '#A9ACFF33' },
  '--dsw-alias-interactive-bg-hover-danger': { light: '#B3261E0D', dark: '#FF7B6E26' },
  '--dsw-alias-interactive-bg-hover-solid': { light: '#F6F2E8', dark: '#2A2A3A' },

  // ── 文字层级（label-primary / secondary / tertiary / dimmed；≥5:1 已按 DESIGN §1.3 校过）──
  '--dsw-alias-label-caption': { light: '#8A8478', dark: '#7C776E' },
  '--dsw-alias-label-deep-diving': { light: '#3A3EA8', dark: '#A9ACFF' },
  '--dsw-alias-label-deep-diving-shimmer': { light: '#3A3EA866', dark: '#A9ACFF66' },
  '--dsw-alias-label-dimmed': { light: '#989182', dark: '#6E6960' },
  '--dsw-alias-label-document-preview': { light: '#565149', dark: '#A7A299' },
  '--dsw-alias-label-primary': { light: '#0E0E1C', dark: '#F2EFE5' },
  '--dsw-alias-label-primary-bluish': { light: '#0E0E1C', dark: '#F2EFE5' },
  '--dsw-alias-label-primary-dimmed': { light: '#0E0E1C', dark: '#F2EFE5' },
  '--dsw-alias-label-primary-foreground': { light: '#F2EFE5', dark: '#0E0E1C' },
  '--dsw-alias-label-primary-inverted': { light: '#F2EFE5', dark: '#2A2A3A' },
  '--dsw-alias-label-secondary': { light: '#565149', dark: '#A7A299' },
  '--dsw-alias-label-shimmer': { light: '#0E0E1C4D', dark: '#F2EFE573' },
  '--dsw-alias-label-tertiary': { light: '#676257', dark: '#969188' },
  '--dsw-alias-link': { light: '#3A3EA8', dark: '#A9ACFF' },

  // ── Markdown / 代码块（orch-code 一族）──
  '--dsw-alias-markdown-citation': { light: '#E6E0D0', dark: '#2A2A3A' },
  '--dsw-alias-markdown-code-block': { light: '#F1EDE2', dark: '#101018' },
  '--dsw-alias-markdown-code-block-banner': { light: '#EDE8DA', dark: '#191924' },
  '--dsw-alias-markdown-code-segment-selected': { light: '#FFFFFF', dark: '#2A2A3A' },
  '--dsw-alias-markdown-code-segment-unselected': { light: '#F6F2E8', dark: '#101018' },
  '--dsw-alias-markdown-inline-code': { light: '#F1EDE2', dark: '#1A1A26' },
  '--dsw-alias-markdown-placeholder': { light: '#0E0E1C0F', dark: '#F2EFE514' },
  '--dsw-alias-markdown-tag': { light: '#F6F2E8', dark: '#191924' },

  // ── 菜单 / 滚动条 ──
  '--dsw-alias-menu-group-header-fill': { light: '#F6F2E8F0', dark: '#191924F0' },
  '--dsw-alias-menu-icon': { light: '#565149', dark: '#A7A299' },
  '--dsw-alias-scrollbar-bg-l1': { light: '#0E0E1C1A', dark: '#F2EFE51F' },
  '--dsw-alias-scrollbar-bg-l2': { light: '#0E0E1C1A', dark: '#F2EFE529' },
  '--dsw-alias-scrollbar-hover-l1': { light: '#0E0E1C33', dark: '#F2EFE529' },
  '--dsw-alias-scrollbar-hover-l2': { light: '#0E0E1C33', dark: '#F2EFE53D' },

  // ── 状态（error / success / warn / idle；business = accent）──
  '--dsw-alias-state-business-primary': { light: '#3A3EA8', dark: '#A9ACFF' },
  '--dsw-alias-state-business-tertiary': { light: '#3A3EA81F', dark: '#A9ACFF24' },
  '--dsw-alias-state-error-primary': { light: '#B3261E', dark: '#FF7B6E' },
  '--dsw-alias-state-error-secondary': { light: '#B3261E', dark: '#FF7B6E' },
  '--dsw-alias-state-idle-primary': { light: '#9A948A', dark: '#6E6960' },
  '--dsw-alias-state-success-primary': { light: '#1F6B4F', dark: '#5FD3A6' },
  '--dsw-alias-state-success-secondary': { light: '#1F6B4F', dark: '#5FD3A6' },
  '--dsw-alias-state-success-tertiary': { light: '#1F6B4F14', dark: '#5FD3A61F' },
  '--dsw-alias-state-warn-label': { light: '#8A5A12', dark: '#F0B25C' },
  '--dsw-alias-state-warn-primary': { light: '#8A5A12', dark: '#F0B25C' },
  '--dsw-alias-state-warn-secondary': { light: '#8A5A12', dark: '#F0B25C' },
  '--dsw-alias-state-warn-tertiary': { light: '#8A5A1214', dark: '#F0B25C1F' },

  // ── 开关 / 提示 / 浮层 ──
  '--dsw-alias-switch-thumb': { light: '#FFFFFF', dark: '#F2EFE5' },
  '--dsw-alias-toast-bg': { light: '#0E0E1C', dark: '#212131' },
  '--dsw-alias-toast-label': { light: '#F2EFE5', dark: '#F2EFE5' },
  '--dsw-alias-tooltip-bg': { light: '#0E0E1C', dark: '#212131' },
  '--dsw-alias-tooltip-key-bg': { light: 'color-mix(in srgb, #0E0E1C, #F2EFE5 18%)', dark: 'color-mix(in srgb, #212131, #F2EFE5 18%)' },
  '--dsw-alias-turn-trigger-bg': { light: '#F1EDE2', dark: '#F2EFE514' },
  '--dsw-alias-turn-trigger-bg-hover': { light: '#0E0E1C0D', dark: '#F2EFE524' },

  // ── 设置卡 / 引导 ──
  '--dsw-alias-settings-card-fill': { light: '#FFFFFF95', dark: '#2121319E' },
  '--dsw-alias-settings-card-stroke': { light: '#0E0E1C38', dark: '#F2EFE566' },
  '--dsw-alias-onboarding-accent': { light: '#3A3EA8', dark: '#A9ACFF' },
  '--dsw-alias-onboarding-card-fill': { light: '#FFFFFFCC', dark: '#191924CC' },
  '--dsw-alias-onboarding-checkbox-border': { light: '#0E0E1C33', dark: '#F2EFE533' },
  '--dsw-alias-onboarding-secondary-fill': { light: '#FFFFFF', dark: '#2A2A3A' },

  // ── 壳 chrome：侧栏填充 ──
  '--dsw-specific-sidebar-fill': { light: '#FFFFFFA8', dark: '#1919249E' },
  // 官方菜单（指令 / 模型 / 权限等所有 dsh Menu）底色：**不透明**（2026-12-14 用户定调）。
  '--dsw-specific-menu': { light: '#FFFFFF', dark: '#212131' },
  // dsh Menu 的表面层（`_material_*`：inset:0 的背景层）——同样不透明，且不再需要背景模糊。
  '--dsw-menu-surface-fill': { light: '#FFFFFF', dark: '#212131' },
  '--dsw-menu-backdrop-filter': { light: 'none', dark: 'none' },
}
