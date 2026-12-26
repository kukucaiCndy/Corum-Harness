/** Chat transcript preferences stored in the Host user-settings document. */

import z from '@deepseek-ai/schemastery'

/** Settings namespace owned by the Chat target.
 *
 * rc3: ns = entry id. The IDE overlay (cordis.ide.patch.yml) inserts
 * `corum-chat` (id, name `@corum/corum-ui-chat`). The old value `'ui-chat'`
 * pointed at the official entry which is disabled in IDE mode → reads
 * returned empty, writes threw. Minimal mode is unaffected (official
 * `ui-chat` row remains active).
 */
export const CHAT_SETTINGS_NAMESPACE = 'corum-chat'

/** Field carrying the completed-Turn transcript presentation mode. */
export const TRANSCRIPT_VIEW_FIELD = 'transcriptView'

/** Transcript presentation modes accepted at settings boundaries. */
export const TRANSCRIPT_VIEW_MODES = ['normal', 'compact'] as const

/** Completed-Turn transcript presentation. */
export type TranscriptViewMode = typeof TRANSCRIPT_VIEW_MODES[number]

/** Default preserves the compact process disclosure introduced by Chat. */
export const DEFAULT_TRANSCRIPT_VIEW_MODE: TranscriptViewMode = 'compact'

/**
 * Field carrying the information-flow density tier（设计源 `AI 会话.pen` → `LnRWd`
 * 「信息流密度 · 三档会话（紧凑 / 标准 / 完整）」）。
 *
 * 用户 2026-12-25 决策 7：密度是**独立字段**，不复用 `transcriptView`
 * （后者是官方两档开关，保留原样以免破坏既有设置面）。
 */
export const DENSITY_FIELD = 'density'

/** Density tiers accepted at settings boundaries（紧凑 / 标准 / 完整）。 */
export const DENSITY_MODES = ['compact', 'standard', 'full'] as const

/** One information-flow density tier. */
export type DensityTier = typeof DENSITY_MODES[number]

/**
 * Default tier = 标准（设计稿 B 板）。
 *
 * 语义（`LnRWd` 三块 chip 的简写）：`compact` 步骤全并成一行；`standard` 保留关键
 * 步骤、其余就地折叠；`full` 全展开（思考仍默认折叠）。
 */
export const DEFAULT_DENSITY: DensityTier = 'standard'

/** Durable Chat section shared by the Host schema and browser scope. */
export interface ChatSettings {
  /** Presentation mode for completed Turn process content. */
  transcriptView: TranscriptViewMode
  /** Information-flow density tier（独立于 transcriptView，决策 7）。 */
  density: DensityTier
}

/** Durable Chat schema; also the wire envelope the browser scope validates against. */
export const ChatSettingsSchema: z<ChatSettings> = z.object({
  [TRANSCRIPT_VIEW_FIELD]: z.union([...TRANSCRIPT_VIEW_MODES]).default(DEFAULT_TRANSCRIPT_VIEW_MODE),
  [DENSITY_FIELD]: z.union([...DENSITY_MODES]).default(DEFAULT_DENSITY),
})

/** Durable Chat field schemas (rc3: replaces the old `settings.register` schema). */
export const ChatSettingsFields = {
  [TRANSCRIPT_VIEW_FIELD]: z.union([...TRANSCRIPT_VIEW_MODES]).default(DEFAULT_TRANSCRIPT_VIEW_MODE),
  [DENSITY_FIELD]: z.union([...DENSITY_MODES]).default(DEFAULT_DENSITY),
}
