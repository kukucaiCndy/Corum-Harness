/**
 * 矩道 Celer Harness 的设计盘（`design.lib.pen` → `A · 设计系统` 权威值）：
 * **一个壳无关的 token 源**，`--dsw-alias-*` 覆盖层 + `--corum-*` 变量两套命名。
 *
 * ## 为什么抽到 ui-base
 *
 * 2026-12-25 起 celer 壳要挂会话渲染层（`corum-ui-chat` / `corum-ui-conversation`），
 * 它们的 CSS 消费 `--corum-*`（17 个）与 `--dsw-alias-*`（31 个）两类变量。此前只有
 * `corum-ide-ui` 在自己 bundle 里 `import './theme.css'` + `ctx.theme.overrideTokens`
 * 把它们写进文档；celer combo 禁用 `ide-shell` ⇒ 这些变量**全部未定义**（实测：
 * `--corum-glass-1` 空、`--dsw-alias-label-primary` 是官方蓝灰 `#f9fafb`）。
 *
 * 若两个壳各写一份值，必然漂移（同一份设计盘两处维护）。故把权威值收在
 * `corum-ui-base`（两个壳都依赖它、它不依赖任何壳）：`corum-ide-ui` 与
 * `corum-celer-ui` 各自 import 并投影同一份。
 *
 * ## 两张表
 *
 * | 表 | 消费者 | 写入通道 |
 * |---|---|---|
 * | {@link GLASS_TOKENS} | 官方组件 + corum 组件（`--dsw-alias-*`） | `ctx.theme.overrideTokens('corum-glass', …)` |
 * | {@link CORUM_VAR_VALUES} | corum 组件（`--corum-*`） | `document.documentElement.style.setProperty` |
 *
 * `--corum-*` 的值与 `GLASS_TOKENS` 是**同一色板的不同命名**（`--corum-glass-1` ≡
 * `--dsw-alias-bg-layer-1` 的设计库 glass-1），此处显式对照，避免两处硬写。
 *
 * @module @corum/corum-ui-base/client/corum-tokens
 */

import type { ThemeTokenOverrides } from '@deepseek-ai/dsh-client-ui-theme/client'

/**
 * 官方 alias token 覆盖层（`--dsw-alias-*`，深浅双值）。
 *
 * 逐字取自设计库 `A · 设计系统`。**改动必须同时在设计稿里找到依据**（不得脑补）。
 */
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
  // 输入框 / 卡片描边（InputBar 用，官方基线给 `border-l2` 同值）：
  '--dsw-alias-border-secondary': { light: '#0E0E1C1F', dark: '#F2EFE533' },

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

/** 一个 `--corum-*` 变量的深浅双值。 */
export interface CorumVarPair {
  readonly light: string
  readonly dark: string
}

/**
 * corum 自有变量（`--corum-*`，深浅双值）——会话渲染层（`corum-ui-chat` /
 * `corum-ui-conversation`）CSS 消费的那批。
 *
 * 与 {@link GLASS_TOKENS} 是**同一色板**：`--corum-glass-1` 的值 ≡
 * `--dsw-alias-bg-layer-1` 的值（设计库 glass-1），此处照抄同一组字面色值。
 * 只收被真实 `var(--corum-*)` 引用的名字 + 它们的语义近亲（blur / 字体轴），
 * 不收无人消费的变量。
 */
export const CORUM_VAR_VALUES: Readonly<Record<string, CorumVarPair>> = {
  // 玻璃层（= GLASS_TOKENS 的 bg-layer-1..3 / glass）
  '--corum-glass-1': { light: '#FFFFFFA8', dark: '#1919249E' },
  '--corum-glass-2': { light: '#FFFFFF95', dark: '#2121319E' },
  '--corum-glass-3': { light: '#FFFFFF82', dark: '#2A2A3A95' },
  '--corum-glass': { light: '#FFFFFF95', dark: '#212131D9' },
  '--corum-glass-border': { light: '#0E0E1C1A', dark: '#F2EFE52E' },
  '--corum-glass-border-active': { light: '#0E0E1C', dark: '#F2EFE5' },
  '--corum-glass-blur': { light: 'blur(20px) saturate(140%)', dark: 'blur(28px) saturate(150%)' },
  // 品牌 / 强调（= GLASS_TOKENS 的 brand-* / accent 一族）
  '--corum-brand-accent': { light: '#3A3EA8', dark: '#A9ACFF' },
  '--corum-accent-tint': { light: '#3A3EA81F', dark: '#A9ACFF24' },
  '--corum-label-on-brand': { light: '#F2EFE5', dark: '#0E0E1CB3' },
  '--corum-on-brand-muted': { light: '#F2EFE5B3', dark: '#0E0E1CB3' },
  '--corum-brand-border-30': { light: '#0E0E1C4D', dark: '#F2EFE54D' },
  // 壳 chrome
  '--corum-popup-bg': { light: '#FFFFFF', dark: '#212131' },
  '--corum-bg-deep': { light: '#E6E0D0', dark: '#08080F' },
  '--corum-state-running': { light: '#0E0E1C', dark: '#F2EFE5' },
  '--corum-state-idle': { light: '#9A948A', dark: '#6E6960' },
  '--corum-text-primary': { light: '#0E0E1C', dark: '#F2EFE5' },
  // 品牌标识三色（不随主题变；设计稿 `design.lib.pen` A 段 STATIC——浅/深同值）。
  // 角封（Chat Input seal）的币 / 标识 / 粉点用它。
  '--corum-mark-cream': { light: '#F2EFE5', dark: '#F2EFE5' },
  '--corum-mark-ink': { light: '#0E0E1C', dark: '#0E0E1C' },
  '--corum-mark-pink': { light: '#F5276C', dark: '#F5276C' },
}

/**
 * 把 {@link CORUM_VAR_VALUES} 写进目标元素的 inline style（`--corum-*` 变量）。
 * @param target - 写入目标（缺省 `document.documentElement`）。
 * @param dark - 是否深色主题。
 */
export function applyCorumVars(target: HTMLElement | undefined, dark: boolean): void {
  const el = target ?? (typeof document === 'undefined' ? undefined : document.documentElement)
  if (el === undefined || el === null) return
  for (const [name, pair] of Object.entries(CORUM_VAR_VALUES)) {
    el.style.setProperty(name, dark ? pair.dark : pair.light)
  }
}
