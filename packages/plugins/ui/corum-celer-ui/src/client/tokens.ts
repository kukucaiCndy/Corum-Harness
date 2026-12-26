/**
 * Celer 壳的**设计 token 层**（`design.lib.pen` 的 variables，深浅双主题）。
 *
 * ## 单一事实源
 *
 * 数值逐字取自设计稿的 `GetVariables()`——**不是**转写、**不是**近似。变量名在 CSS
 * 侧以 `--celer-<name>` 暴露（`CelerFrame.module.css` 只消费这些，不写字面色值）。
 *
 * ## 为什么自带一套 token
 *
 * 旧壳用 `--corum-glass-*` / `--dsw-alias-*`（dsh 官方 alias + corum 覆盖层）。
 * Celer 壳是**新 combo**，不继承旧壳的 `ThemePresenter` / `GLASS_TOKENS` 覆盖链
 * —— 那些由 `ide-shell` 行提供，celer overlay 里那行是 disabled。故本壳自带 token，
 * 由 `client/index.tsx` 在 root effect 里写进 `document.documentElement`。
 *
 * ## 主题
 *
 * 设计稿 `themes = { mode: [light, dark] }`。本壳按 `prefers-color-scheme` 取值，
 * 并支持 `body[data-ds-dark-theme]` 覆盖（与旧壳同一判据，主题切换器可复用）。
 *
 * @module @corum/corum-celer-ui/client/tokens
 */

/** 一个 token 的深浅两值（设计稿 `{value, theme:{mode}}` 的形状）。 */
export interface ThemedColor {
  readonly light: string
  readonly dark: string
}

/**
 * 设计稿全部主题化颜色 token（**逐字取自 `GetVariables()`**）。
 *
 * 顺序与设计稿变量表一致；未列出的 `mark-*` / `brand-*` 单值 token 见
 * {@link STATIC_COLORS}。
 */
export const THEMED_COLORS: Readonly<Record<string, ThemedColor>> = {
  'bg-base': { light: '#F2EFE5', dark: '#0E0E1C' },
  'bg-deep': { light: '#E6E0D0', dark: '#08080F' },
  'bg-grad-1': { light: '#F6F2E8', dark: '#0A0A12' },
  'bg-grad-2': { light: '#DAD7CF', dark: '#2C2C33' },
  'bg-grad-3': { light: '#DDE0E7', dark: '#1C1F29' },
  'bg-grad-4': { light: '#F1EDE0', dark: '#0B0B13' },
  'label-primary': { light: '#0E0E1C', dark: '#F2EFE5' },
  'label-secondary': { light: '#565149', dark: '#A7A299' },
  'label-tertiary': { light: '#676257', dark: '#969188' },
  'label-dimmed': { light: '#989182', dark: '#6E6960' },
  'label-on-brand': { light: '#F2EFE5', dark: '#0E0E1CB3' },
  'on-brand-muted': { light: '#F2EFE5B3', dark: '#0E0E1CB3' },
  'brand-primary': { light: '#0E0E1C', dark: '#F2EFE5' },
  'brand-text': { light: '#0E0E1C', dark: '#F2EFE5' },
  'brand-accent': { light: '#3A3EA8', dark: '#A9ACFF' },
  'brand-bg': { light: '#3A3EA81F', dark: '#A9ACFF24' },
  'brand-border-30': { light: '#0E0E1C4D', dark: '#F2EFE54D' },
  'accent-tint': { light: '#3A3EA81F', dark: '#A9ACFF24' },
  'glass-1': { light: '#FFFFFFA8', dark: '#1919249E' },
  'glass-2': { light: '#FFFFFF95', dark: '#2121319E' },
  'glass-3': { light: '#FFFFFF82', dark: '#2A2A3A95' },
  'glass-4': { light: '#FFFFFFA8', dark: '#191924D9' },
  'glass': { light: '#FFFFFF95', dark: '#212131D9' },
  'glass-border': { light: '#0E0E1C1A', dark: '#F2EFE52E' },
  'glass-border-active': { light: '#0E0E1C', dark: '#F2EFE5' },
  'state-error': { light: '#B3261E', dark: '#FF7B6E' },
  'state-error-tint': { light: '#B3261E14', dark: '#FF7B6E1F' },
  'state-success': { light: '#1F6B4F', dark: '#5FD3A6' },
  'state-success-tint': { light: '#0BA57C14', dark: '#3EE6B01F' },
  'state-warn': { light: '#8A5A12', dark: '#F0B25C' },
  'state-warn-tint': { light: '#E07A0014', dark: '#FFB45C1F' },
  'state-idle': { light: '#9A948A', dark: '#6E6960' },
  'state-diff': { light: '#0F5E73', dark: '#67CCE3' },
  'state-diff-tint': { light: '#0F5E7314', dark: '#67CCE31F' },
  'state-business': { light: '#3A3EA8', dark: '#A9ACFF' },
  'add-text': { light: '#1F6B4F', dark: '#5FD3A6' },
  'del-text': { light: '#B3261E', dark: '#FF7B6E' },
  'mark-band': { light: '#0E0E1C', dark: '#F2EFE5' },
  'glow-1': { light: '#E8DFCC', dark: '#25252F' },
  'glow-2': { light: '#DDE0E7', dark: '#23252F' },
  'glow-3': { light: '#DCD6C6', dark: '#2C2C38' },
  'glow-hi-1': { light: '#E8DFCC8C', dark: '#F2EFE580' },
  'glow-lo-1': { light: '#E8DFCC00', dark: '#F2EFE500' },
  'glow-hi-2': { light: '#DFE2E999', dark: '#4E546799' },
  'glow-lo-2': { light: '#DFE2E900', dark: '#4E546700' },
  'glow-hi-3': { light: '#DCD6C680', dark: '#F2EFE540' },
  'glow-lo-3': { light: '#DCD6C600', dark: '#4E546700' },
  'mode-bg-bg': { light: '#3A3EA81F', dark: '#A9ACFF24' },
  'mode-bg-text': { light: '#3A3EA8', dark: '#A9ACFF' },
  'orch-card': { light: '#FFFFFFE6', dark: '#1A1A26D9' },
  'orch-branch': { light: '#0E0E1C0F', dark: '#2C2C3A66' },
  'orch-chip': { light: '#FFFFFFCC', dark: '#222230D9' },
  'orch-close': { light: '#0E0E1C08', dark: '#2C2C3A33' },
  'orch-panel': { light: '#0E0E1C07', dark: '#2C2C3A22' },
  'orch-panel-border': { light: '#0E0E1C1F', dark: '#F2EFE51F' },
  'orch-code': { light: '#F1EDE2', dark: '#101018' },
  'orch-text': { light: '#4A463F', dark: '#BDB8AC' },
  'orch-hint': { light: '#8A8478', dark: '#7C776E' },
  'orch-icon': { light: '#0E0E1CB3', dark: '#F2EFE599' },
  'orch-hover': { light: '#0E0E1C1A', dark: '#F2EFE51F' },
  'orch-divider': { light: '#0E0E1C1A', dark: '#F2EFE533' },
  'orch-row-hover': { light: '#0E0E1C0D', dark: '#F2EFE51A' },
}

/** 不随主题变化的单值 token（设计稿里没有 theme 轴的）。 */
export const STATIC_COLORS: Readonly<Record<string, string>> = {
  'mark-violet': '#5B21F5',
  'mark-cyan': '#01CDFE',
  'mark-pink': '#F5276C',
  'mark-ink': '#0E0E1C',
  'mark-cream': '#F2EFE5',
  'brand-paper': '#F5F5FA',
  'brand-tile': '#EDECF6',
  'brand-hair': '#0E0E1C14',
  // 设计稿 ⑥b 的 4 个例外色值（不随主题变，建 token 不写死 hex）：
  // rail（集合内会话行左侧竖线）：米白 22%
  'ws-rail': '#F2EFE538',
  // 菜单 / 浮层 / toast 底色
  'overlay-bg': '#12121EFA',
  // 用量统计弹窗月历热力图的 **5 档固定色阶**（设计稿 e9oWVn 字面色值，不在
  // GetVariables 的变量表里 —— 逐字取自设计稿 caption「色阶 5 档固定阈值
  // （0 / 1–29 / 30–54 / 55–74 / 75+ 次）」，建 token 不写死在 CSS 里）：
  'usage-heat-1': '#232331',
  'usage-heat-2': '#34365C',
  'usage-heat-3': '#4F53A8',
  'usage-heat-4': '#7F84EA',
  'usage-heat-5': '#C4C7FF',
}

/**
 * 整窗背景渐变（设计稿 `bg · 渐变（主题色 + 辅助色）`，组件 `tjGl7`）。
 *
 * 设计稿「背景 · 默认渐变」①：**linear 225°（左上 → 右下），四段 stop** ——
 * bg-grad-1（底 0%）→ bg-grad-2（暖 tint 42%）→ bg-grad-3（冷 tint 72%）→ bg-grad-4（回底 100%）。
 * ④：7 个整窗骨架的 bg 都是这个组件的实例（ref `vq1yt` 等，absolute 铺满整窗，压在 app-frame
 * 自身的 fill 之上 —— 所以**渲染出来看到的是这四段**；早先按 app-frame 自己的 135°/3 停
 * 写死颜色是错的，实测设计稿像素：左上 #0A0A12、中段 #2C2C33、右下 #0B0B13）。
 *
 * ## pen → CSS 的 t 映射（像素对账实测，2026-12-22）
 *
 * pen 的 rotation 225 是**按 1.4×（= √2 倍）归一化盒投影**：
 * `t_pen = 0.5 + (1/√2)·[(x/W − 0.5) + (y/H − 0.5)]`（x 与 y 权重相等 ⇒ 方向是对角，
 * 与 CSS `to bottom right` 同向；旧实现写 `135deg` 是「角到角」1× 盒投影，峰值位置偏 ~350px）。
 * CSS 的角到角关键字/角度给的是 `t_css = 0.5 + 0.5·(x/W − 0.5) + 0.5·(y/H − 0.5)` —— 权重
 * 相等、但跨度只有 pen 的 1/√2（CSS 的 t 在 t_pen ∈ [0.5±0.5/√2] 之外就被截断）。
 * 因此：**方向用 `to bottom right`**（随盒宽高比自适应，任意窗口比例 x/y 权重恒相等），
 * **stop 位置按 `p_css = 0.5 + (p_pen − 0.5)/√2` 重映射到 CSS 的 t 轴**（{@link cssStopPosition}）。
 * 归一化误差：pen 系数按 1/√2 取值时 0/通道；按实测拟合 0.7 取值时最坏 0.40/通道。
 * {@link BG_GRADIENT} 里保留设计稿原文 `position`（0 / 0.42 / 0.72 / 1）—— 设计值是事实源，
 * 重映射只发生在生成 CSS 时。
 *
 * 值走 `--celer-bg-grad-*`（THEMED_COLORS 里带浅/深两套），换主题自动跟随。
 */
export const BG_GRADIENT = {
  /** CSS 方向关键字（等价 pen 的归一化盒投影：x/y 权重相等，随盒宽高比自适应）。 */
  direction: 'to bottom right',
  stops: [
    { color: 'var(--celer-bg-grad-1)', position: 0 },
    { color: 'var(--celer-bg-grad-2)', position: 0.42 },
    { color: 'var(--celer-bg-grad-3)', position: 0.72 },
    { color: 'var(--celer-bg-grad-4)', position: 1 },
  ],
} as const

/**
 * pen 的 t 轴 → CSS 的 t 轴（线性缩放：`p_css = 0.5 + (p_pen − 0.5)·(1/√2)`）。
 *
 * 推导：`t_css = 0.5 + 0.5·(u − 0.5) + 0.5·(v − 0.5)`，`t_pen = 0.5 + (1/√2)·[(u − 0.5) + (v − 0.5)]`
 * ⇒ `t_pen = 0.5 + √2·(t_css − 0.5)` ⇒ 与 `t_pen = p` 等价的 CSS 位置是 `0.5 + (p − 0.5)/√2`。
 * @param position - 设计稿的 stop 位置（0..1，pen 的 t 轴）。
 * @returns CSS 侧的 stop 位置（0..1，CSS 的 t 轴）。
 */
export function cssStopPosition(position: number): number {
  return 0.5 + (position - 0.5) / Math.SQRT2
}

/** CSS 变量名（token 名 → `--celer-<name>`）。 */
export function cssVarName(token: string): string {
  return `--celer-${token}`
}

/**
 * 当前是否深色主题。
 *
 * 判据（与官方 / corum-ui-base `ThemePresenter` 一致）：
 * 1. **`body[data-ds-dark-theme]` 属性的存在即深色**（`body.setAttribute(DARK_ATTRIBUTE, '')`
 *    ——值是**空字符串**，不是 `'true'`）。此前按 `=== 'true'` 判 ⇒ 永远走不到这条，
 *    主题切换（light）不生效。
 * 2. 没有该属性时看 `html[data-ds-theme-source]`（官方 ui-theme 写的）——`dark` / `light`
 *    ——比 `prefers-color-scheme` 优先。
 * 3. 最后回落 `prefers-color-scheme`。
 * @returns 深色为 true。
 */
export function isDarkTheme(): boolean {
  if (typeof document !== 'undefined') {
    const body = document.body
    if (body !== null && body.hasAttribute('data-ds-dark-theme')) return true
    const source = document.documentElement?.getAttribute('data-ds-theme-source')
    if (source === 'dark') return true
    if (source === 'light') return false
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  }
  return true
}

/**
 * 把全部 token 写进根元素（`--celer-*`）。
 *
 * 幂等：同一主题重复调用只是重写同一批值。
 * @param root - 目标元素（缺省 `document.documentElement`）。
 * @param dark - 是否深色（缺省按 {@link isDarkTheme}）。
 */
export function applyTokens(root?: HTMLElement, dark?: boolean): void {
  const target = root ?? (typeof document === 'undefined' ? null : document.documentElement)
  if (target === null) return
  const useDark = dark ?? isDarkTheme()
  for (const [name, pair] of Object.entries(THEMED_COLORS)) {
    target.style.setProperty(cssVarName(name), useDark ? pair.dark : pair.light)
  }
  for (const [name, value] of Object.entries(STATIC_COLORS)) {
    target.style.setProperty(cssVarName(name), value)
  }
}

/**
 * 背景渐变的 CSS 值。
 *
 * 方向用 `to bottom right`（归一化盒对角，x/y 权重相等、随盒宽高比自适应），stop 位置经
 * {@link cssStopPosition} 从 pen 的 t 轴重映射到 CSS 的 t 轴 —— 见 {@link BG_GRADIENT} 注释。
 * @returns `linear-gradient(to bottom right, var(--celer-bg-grad-1) 14.64%, ... )` 字符串。
 */
export function bgGradientCss(): string {
  const stops = BG_GRADIENT.stops
    .map(s => `${s.color} ${String(cssStopPosition(s.position) * 100)}%`)
    .join(', ')
  return `linear-gradient(${BG_GRADIENT.direction}, ${stops})`
}
