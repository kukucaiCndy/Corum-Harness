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
