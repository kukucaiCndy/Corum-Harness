/**
 * 外观「界面字体 / 界面字号 / 界面密度」三个本地偏好的**读写与根变量投影**。
 *
 * ## 存放位置：`CORUM_HOME/desktop-settings.json`（经主进程 IPC），**不是 localStorage**
 *
 * host 的 webserver 绑**临时端口**（`cordis.patch.yml` 的 `port: 0`），同源判定 =
 * `scheme + host + port` ⇒ **每次 host 重启都是全新 origin**，`localStorage` 读回 null
 * （docs/LESSONS.md §10.31 在 mac 记过；2026-12-21 在 Windows 真机再次复现：端口
 * 55971 写的三个键，重启后端口 64244 全 null）。
 *
 * 所以真源在主进程（`preload` 的 `getAppearancePrefs` / `setAppearancePrefs` →
 * `corum:appearance-get/set` → `startup-settings.ts`）。本模块是渲染层的**内存缓存 +
 * 变量投影**：
 * - `loadAppearancePrefs()`：启动时从桥读一次 → 更新缓存 → 投影变量 → 通知订阅者；
 * - `setUiFontPx` / `setUiDensity` / `setUiFontFamily`：先更新缓存并投影（即时生效），
 *   再写回桥（落盘）；
 * - 没有桥时（非桌面上下文 / 单测）回落 `localStorage`，行为与旧壳一致。
 *
 * ## 变量协议（与旧壳一致）
 * - `--corum-ui-font-scale`：乘数 = px / 14（缺省 1）
 * - `--corum-density-scale`：compact 0.875 / standard 1 / relaxed 1.125（缺省 1）
 * - `--corum-ui-font-family`：完整字族栈（缺省不设，回落 CSS 里的官方栈）
 *
 * @module @corum/corum-celer-ui/client/appearance-prefs
 */

/** 界面字号键（无桥时的 localStorage 兜底；命名沿用旧壳，两壳互认）。 */
const KEY_FONT_PX = 'corum.appearance.uiFontBase'
/** 界面密度键。 */
const KEY_DENSITY = 'corum.appearance.uiDensity'
/** 界面字族键。 */
const KEY_FONT_FAMILY = 'corum.appearance.uiFontFamily'

/** 界面字号根变量。 */
export const FONT_SCALE_VAR = '--corum-ui-font-scale'
/** 界面密度根变量。 */
export const DENSITY_VAR = '--corum-density-scale'
/** 界面字族根变量。 */
export const FONT_FAMILY_VAR = '--corum-ui-font-family'

/** 界面字号默认值（px，与设计稿 / 旧壳一致）。 */
export const UI_FONT_PX_DEFAULT = 14

/** 界面字号可选档（px）。 */
export const UI_FONT_PX_OPTIONS: readonly number[] = [12, 13, 14, 15, 16, 17]

/** 密度档（id → 展示名 + 乘数）。 */
export const UI_DENSITY_OPTIONS: readonly { id: string; label: string; scale: number }[] = [
  { id: 'compact', label: '紧凑', scale: 0.875 },
  { id: 'standard', label: '标准', scale: 1 },
  { id: 'relaxed', label: '宽松', scale: 1.125 },
]

/** 字族档（id → 展示名 + 完整字族栈；`default` 栈 = 与官方一致）。 */
export const UI_FONT_FAMILY_OPTIONS: readonly { id: string; label: string; stack: string }[] = [
  { id: 'default', label: 'Inter', stack: "'Inter', -apple-system, 'PingFang SC', 'SF Pro Text', system-ui, sans-serif" },
  { id: 'system', label: '系统默认', stack: "-apple-system, 'SF Pro Text', 'PingFang SC', system-ui, sans-serif" },
  { id: 'pingfang', label: '苹方', stack: "'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', system-ui, sans-serif" },
  { id: 'yahei', label: '微软雅黑', stack: "'Microsoft YaHei', 'PingFang SC', system-ui, sans-serif" },
]

/** 当前外观本地偏好快照。 */
export interface AppearancePrefs {
  /** 界面基准字号（px）。 */
  readonly fontPx: number
  /** 密度档 id。 */
  readonly density: string
  /** 字族档 id。 */
  readonly fontFamily: string
}

/**
 * 桌面桥里本模块用到的那两个方法（红线 3：本地能力接口，不 import desktop 的
 * preload 类型 —— 那会让 celer-ui 耦合到实现包）。
 */
interface AppearanceBridge {
  getAppearancePrefs?: () => Promise<unknown>
  setAppearancePrefs?: (prefs: unknown) => Promise<unknown>
}

const listeners = new Set<(prefs: AppearancePrefs) => void>()

/** 缺省偏好（三平台同一套）。 */
const DEFAULT_PREFS: AppearancePrefs = { fontPx: UI_FONT_PX_DEFAULT, density: 'standard', fontFamily: 'default' }

/** 内存缓存（同 bundle 内共享；celer-ui 的 index 与设置页都在这一份 bundle 里）。 */
let cache: AppearancePrefs = DEFAULT_PREFS

/** 取桌面桥（不在 Electron 里时为 undefined）。 */
function bridge(): AppearanceBridge | undefined {
  if (typeof window === 'undefined') return undefined
  const b = (window as unknown as { corumDesktop?: AppearanceBridge }).corumDesktop
  return b !== undefined && typeof b.getAppearancePrefs === 'function' ? b : undefined
}

/** 规范化任意来源的偏好（缺省/越界回落默认，绝不抛错）。 */
function normalize(value: unknown): AppearancePrefs {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return DEFAULT_PREFS
  const src = value as Record<string, unknown>
  const rawPx = Number(src.fontPx)
  const fontPx = Number.isFinite(rawPx) && rawPx >= 10 && rawPx <= 20 ? Math.round(rawPx) : UI_FONT_PX_DEFAULT
  const density = typeof src.density === 'string' && UI_DENSITY_OPTIONS.some(o => o.id === src.density)
    ? src.density
    : 'standard'
  const fontFamily = typeof src.fontFamily === 'string' && UI_FONT_FAMILY_OPTIONS.some(o => o.id === src.fontFamily)
    ? src.fontFamily
    : 'default'
  return { fontPx, density, fontFamily }
}

/** 读 localStorage 兜底（无桥时）。 */
function readLocalFallback(): AppearancePrefs {
  if (typeof localStorage === 'undefined') return DEFAULT_PREFS
  const read = (key: string): string | null => {
    try { return localStorage.getItem(key) } catch { return null }
  }
  const rawPx = read(KEY_FONT_PX)
  return normalize({
    fontPx: rawPx === null ? undefined : Number(rawPx),
    density: read(KEY_DENSITY) ?? undefined,
    fontFamily: read(KEY_FONT_FAMILY) ?? undefined,
  })
}

/** 写 localStorage 兜底（无桥时）。 */
function writeLocalFallback(prefs: AppearancePrefs): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(KEY_FONT_PX, String(prefs.fontPx))
    localStorage.setItem(KEY_DENSITY, prefs.density)
    localStorage.setItem(KEY_FONT_FAMILY, prefs.fontFamily)
  } catch { /* 偏好只是观感 */ }
}

/**
 * 当前外观偏好的快照（同步，读内存缓存）。
 * @returns 三个偏好的当前值。
 */
export function readAppearancePrefs(): AppearancePrefs {
  return cache
}

/**
 * 把外观偏好投影到根元素的三个 CSS 变量（幂等，可反复调用）。
 * @param prefs - 偏好快照（缺省用缓存）。
 */
export function applyAppearanceVars(prefs: AppearancePrefs = cache): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.style.setProperty(FONT_SCALE_VAR, String(prefs.fontPx / UI_FONT_PX_DEFAULT))
  const scale = UI_DENSITY_OPTIONS.find(o => o.id === prefs.density)?.scale ?? 1
  root.style.setProperty(DENSITY_VAR, String(scale))
  const stack = UI_FONT_FAMILY_OPTIONS.find(o => o.id === prefs.fontFamily)?.stack
  if (stack === undefined || prefs.fontFamily === 'default') root.style.removeProperty(FONT_FAMILY_VAR)
  else root.style.setProperty(FONT_FAMILY_VAR, stack)
}

/** 通知所有订阅者（并把缓存投影到根变量）。 */
function emit(): void {
  applyAppearanceVars(cache)
  for (const l of [...listeners]) l(cache)
}

/**
 * 启动时从主进程读一次偏好并投影。
 *
 * 无桥（非桌面上下文）时读 `localStorage` 兜底。**读失败不影响启动**：保持默认值。
 * @returns 读到的偏好（已投影、已通知）。
 */
export async function loadAppearancePrefs(): Promise<AppearancePrefs> {
  const b = bridge()
  if (b?.getAppearancePrefs === undefined) {
    cache = readLocalFallback()
    applyAppearanceVars(cache)
    return cache
  }
  try {
    cache = normalize(await b.getAppearancePrefs())
  } catch {
    cache = readLocalFallback()
  }
  applyAppearanceVars(cache)
  for (const l of [...listeners]) l(cache)
  return cache
}

/**
 * 订阅外观偏好变更。
 * @param listener - 收到新快照。
 * @returns 退订函数。
 */
export function subscribeAppearancePrefs(listener: (prefs: AppearancePrefs) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** 写回持久层（有桥走桥，没桥走 localStorage）。 */
function persist(): void {
  const b = bridge()
  if (b?.setAppearancePrefs !== undefined) {
    void b.setAppearancePrefs(cache).catch(() => { /* 偏好只是观感，写失败不打断操作 */ })
    return
  }
  writeLocalFallback(cache)
}

/**
 * 设置界面字号（px）。
 * @param px - 基准字号。
 */
export function setUiFontPx(px: number): void {
  cache = normalize({ ...cache, fontPx: px })
  emit()
  persist()
}

/**
 * 设置界面密度档。
 * @param id - compact / standard / relaxed。
 */
export function setUiDensity(id: string): void {
  cache = normalize({ ...cache, density: id })
  emit()
  persist()
}

/**
 * 设置界面字体（字族档 id）。
 * @param id - default / system / pingfang / yahei。
 */
export function setUiFontFamily(id: string): void {
  cache = normalize({ ...cache, fontFamily: id })
  emit()
  persist()
}
