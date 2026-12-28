import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_DISPLAY_PREFS, normalizeDisplayPrefs, type DisplayPrefs } from '../shared/editor-display-prefs.ts'

export function settingsHome(): string {
  return process.env.CORUM_HOME?.trim() || join(homedir(), '.corum')
}

function readPreferences(home: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(join(home, 'desktop-settings.json'), 'utf8'))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('桌面设置格式无效')
    return value as Record<string, unknown>
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
}

/** 桌面壳提前读取；旧配置缺失字段时默认开启。 */
export function readStartupAnimationEnabled(home = settingsHome()): boolean {
  try {
    return readPreferences(home).startupAnimationEnabled !== false
  } catch (error) {
    console.warn('[corum-startup] 无法读取启动设置，使用默认值', String(error))
    return true
  }
}

export function writeStartupAnimationEnabled(enabled: boolean, home = settingsHome()): void {
  writePreference('startupAnimationEnabled', enabled, home)
}

export function readStartupThemeId(home = settingsHome()): string {
  try {
    const id = readPreferences(home).startupThemeId
    return typeof id === 'string' ? id : 'corum-terminal'
  } catch { return 'corum-terminal' }
}

export function writeStartupThemeId(id: string, home = settingsHome()): void {
  writePreference('startupThemeId', id, home)
}

function writePreference(key: string, value: unknown, home: string): void {
  const preferences = readPreferences(home)
  mkdirSync(home, { recursive: true })
  const path = join(home, 'desktop-settings.json')
  writeFileSync(`${path}.tmp`, JSON.stringify({ ...preferences, [key]: value }, null, 2), { mode: 0o600 })
  renameSync(`${path}.tmp`, path)
}

/** 显示偏好属于桌面用户配置，不随 host 端口改变。 */
export function readEditorDisplayPrefs(home = settingsHome()): DisplayPrefs | null {
  try {
    const value = readPreferences(home).editorDisplayPrefs
    return value === undefined ? null : normalizeDisplayPrefs(value, DEFAULT_DISPLAY_PREFS)
  } catch { return null }
}

export function writeEditorDisplayPrefs(value: unknown, home = settingsHome()): void {
  writePreference('editorDisplayPrefs', normalizeDisplayPrefs(value, DEFAULT_DISPLAY_PREFS), home)
}

/* ── 外观本地偏好（界面字体 / 界面字号 / 界面密度）────────────────────── */

/**
 * 外观本地偏好的缺省值（三平台同一套）。
 *
 * ⚠️ **为什么必须落 home 而不是渲染层 `localStorage`**：host 的 webserver 绑临时端口
 * （`cordis.patch.yml` 的 `port: 0`），同源判定含端口 ⇒ 每次 host 重启都是全新 origin，
 * `localStorage` 天然为空（docs/LESSONS.md §10.31 的实测；2026-12-21 在 Windows 真机上
 * 再次复现：端口 55971 写的三者，重启后 64244 读回全 null）。
 */
export const DEFAULT_APPEARANCE_PREFS = { fontPx: 14, density: 'standard', fontFamily: 'default' } as const

/** 界面字号合法区间（px）。 */
const APPEARANCE_FONT_PX_MIN = 10
const APPEARANCE_FONT_PX_MAX = 20
/** 合法密度档。 */
const APPEARANCE_DENSITIES = new Set(['compact', 'standard', 'relaxed'])
/** 合法字族档。 */
const APPEARANCE_FONT_FAMILIES = new Set(['default', 'system', 'pingfang', 'yahei'])

/** 外观本地偏好的规范化形态。 */
export interface AppearancePrefs {
  readonly fontPx: number
  readonly density: string
  readonly fontFamily: string
}

/**
 * 规范化任意来源的偏好值（缺省/越界一律回落默认，绝不抛错）。
 * @param value - 待规范化的对象（可来自磁盘 / 渲染层）。
 * @returns 规范化后的偏好。
 */
export function normalizeAppearancePrefs(value: unknown): AppearancePrefs {
  const src = (typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value
    : {}) as Record<string, unknown>
  const rawPx = Number(src.fontPx)
  const fontPx = Number.isFinite(rawPx) && rawPx >= APPEARANCE_FONT_PX_MIN && rawPx <= APPEARANCE_FONT_PX_MAX
    ? Math.round(rawPx)
    : DEFAULT_APPEARANCE_PREFS.fontPx
  const density = typeof src.density === 'string' && APPEARANCE_DENSITIES.has(src.density)
    ? src.density
    : DEFAULT_APPEARANCE_PREFS.density
  const fontFamily = typeof src.fontFamily === 'string' && APPEARANCE_FONT_FAMILIES.has(src.fontFamily)
    ? src.fontFamily
    : DEFAULT_APPEARANCE_PREFS.fontFamily
  return { fontPx, density, fontFamily }
}

/** 读外观本地偏好（缺失/损坏给默认值）。 */
export function readAppearancePrefs(home = settingsHome()): AppearancePrefs {
  try {
    return normalizeAppearancePrefs(readPreferences(home).appearancePrefs)
  } catch { return normalizeAppearancePrefs(null) }
}

/** 写外观本地偏好（部分字段也接受：未给的字段保留当前值）。 */
export function writeAppearancePrefs(value: unknown, home = settingsHome()): AppearancePrefs {
  const current = readAppearancePrefs(home)
  const src = (typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value
    : {}) as Record<string, unknown>
  const next = normalizeAppearancePrefs({ ...current, ...src })
  writePreference('appearancePrefs', next, home)
  return next
}

/* ── 工作区手动排序持久化 ──────────────────────────────────────────── */

/**
 * 工作区手动排序的持久化形态：`workspaceId → sessionId[]`。
 *
 * 与外观偏好同一套模式（落 `desktop-settings.json`，`isOwnShellFrame` 守卫）。
 * 排序只是观感，数据损坏时回落空记录，绝不抛错拖垮壳。
 */

/** 规范化一个工作区的手动顺序（只保留字符串数组，否则返回空数组）。 */
function normalizeOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((id): id is string => typeof id === 'string')
}

/**
 * 规范化全部工作区手动顺序（逐工作区校验，坏数据不影响好的）。
 * @param value - 待规范化的对象（可来自磁盘）。
 * @returns `workspaceId → sessionId[]` 映射。
 */
export function normalizeWorkspaceManualOrders(value: unknown): Record<string, string[]> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const src = value as Record<string, unknown>
  const out: Record<string, string[]> = {}
  for (const [wid, order] of Object.entries(src)) {
    if (typeof wid !== 'string' || wid === '') continue
    const normalized = normalizeOrder(order)
    if (normalized.length > 0) out[wid] = normalized
  }
  return out
}

/** 读全部工作区手动顺序（缺失/损坏给空对象，不抛错）。 */
export function readWorkspaceManualOrders(home = settingsHome()): Record<string, string[]> {
  try {
    return normalizeWorkspaceManualOrders(readPreferences(home).workspaceManualOrders)
  } catch { return {} }
}

/**
 * 写单个工作区的手动顺序（合并写：只改这一个工作区，其它保留）。
 * @param workspaceId - 工作区 id。
 * @param order - 会话 id 数组。
 * @param home - CORUM_HOME。
 */
export function writeWorkspaceManualOrder(
  workspaceId: string, order: string[], home = settingsHome(),
): Record<string, string[]> {
  const current = readWorkspaceManualOrders(home)
  const next = { ...current, [workspaceId]: normalizeOrder(order) }
  writePreference('workspaceManualOrders', next, home)
  return next
}

/* ── 工作区列表的排序与置顶（2026-12-24 用户要求）──────────────────────── */

/**
 * 工作区列表的排序模式与置顶顺序（`desktop-settings.json`）。
 *
 * - `sortMode`：工作区**列表本身**的排序（`recency` = host 顺序 / `manual` =
 *   用户拖拽后的 `manualOrder`）。
 * - `pinned`：置顶的工作区 id，**最新置顶的在最前**（置顶时 unshift）。
 * - `pinnedSessions`：置顶的**任务列表散会话** id，**最新置顶的在最前**（置顶时 unshift）。
 *
 * 与 `workspaceManualOrders`（工作区**内**会话顺序）分开存，互不干扰。
 */
export interface WorkspaceListPrefs {
  readonly sortMode: 'recency' | 'manual'
  /** 工作区列表的手动顺序（workspaceId 数组）。 */
  readonly manualOrder: readonly string[]
  /** 置顶的工作区 id（最新置顶在最前）。 */
  readonly pinned: readonly string[]
  /** 任务列表（散会话）的置顶会话 id（最新置顶在最前）。 */
  readonly pinnedSessions: readonly string[]
}

/** 工作区列表偏好的缺省值。 */
export const DEFAULT_WORKSPACE_LIST_PREFS: WorkspaceListPrefs = {
  sortMode: 'recency', manualOrder: [], pinned: [], pinnedSessions: [],
}

/**
 * 字符串数组规范化（只留非空字符串、去重、保序）。
 * @param value - 待规范化的值。
 * @returns 规范化后的数组。
 */
function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item === 'string' && item !== '' && !out.includes(item)) out.push(item)
  }
  return out
}

/**
 * 规范化工作区列表偏好（坏数据逐项回落默认，绝不抛错）。
 * @param value - 待规范化的对象（可来自磁盘 / 渲染层）。
 * @returns 规范化后的偏好。
 */
export function normalizeWorkspaceListPrefs(value: unknown): WorkspaceListPrefs {
  const src = (typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value
    : {}) as Record<string, unknown>
  return {
    sortMode: src.sortMode === 'manual' ? 'manual' : 'recency',
    manualOrder: normalizeStringList(src.manualOrder),
    pinned: normalizeStringList(src.pinned),
    pinnedSessions: normalizeStringList(src.pinnedSessions),
  }
}

/** 读工作区列表偏好（缺失/损坏给默认值）。 */
export function readWorkspaceListPrefs(home = settingsHome()): WorkspaceListPrefs {
  try {
    return normalizeWorkspaceListPrefs(readPreferences(home).workspaceListPrefs)
  } catch { return normalizeWorkspaceListPrefs(null) }
}

/**
 * 写工作区列表偏好（部分字段也接受：未给的字段保留当前值）。
 * @param value - 要改的字段（`sortMode` / `manualOrder` / `pinned`）。
 * @param home - CORUM_HOME。
 * @returns 规范化后的完整偏好。
 */
export function writeWorkspaceListPrefs(
  value: unknown, home = settingsHome(),
): WorkspaceListPrefs {
  const current = readWorkspaceListPrefs(home)
  const src = (typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value
    : {}) as Record<string, unknown>
  const next = normalizeWorkspaceListPrefs({ ...current, ...src })
  writePreference('workspaceListPrefs', next, home)
  return next
}
