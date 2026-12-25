/** Host registration for browser Chat preferences. */

import type {} from '@deepseek-ai/dsh-settings'
import type { Volatile, Context } from '@deepseek-ai/cordis'
import type { ChatSettings } from './chat-settings.ts'
import z from '@deepseek-ai/schemastery'
import { DENSITY_FIELD, TRANSCRIPT_VIEW_FIELD, ChatSettingsFields } from './chat-settings.ts'

export {
  CHAT_SETTINGS_NAMESPACE, DEFAULT_DENSITY, DEFAULT_TRANSCRIPT_VIEW_MODE, DENSITY_FIELD,
  DENSITY_MODES, TRANSCRIPT_VIEW_FIELD, TRANSCRIPT_VIEW_MODES,
  type ChatSettings, type DensityTier, type TranscriptViewMode,
} from './chat-settings.ts'

/** Runtime preferences projected to the browser. */
export interface Config {
  /** Completed turn transcript presentation. */
  transcriptView: Volatile<ChatSettings['transcriptView']>
  /**
   * 信息流密度三档（设计源 AI 会话.pen → LnRWd；决策 7 = 独立字段）。
   *
   * ⚠️ 必须与 `ChatSettingsFields` 一起出现在本 schema 里 —— Host 的配置表单
   * 投影只暴露这里声明的字段：漏了它，浏览器侧 `set('density', …)` 会被 Host
   * 拒（2026-12-25 实测：客户端内存值改了、持久化没有落地）。
   */
  density: Volatile<ChatSettings['density']>
}

/** Live preferences projected to the browser. */
export const Config = z.object({
  [TRANSCRIPT_VIEW_FIELD]: ChatSettingsFields[TRANSCRIPT_VIEW_FIELD].volatile(),
  [DENSITY_FIELD]: ChatSettingsFields[DENSITY_FIELD].volatile(),
})

/**
 * Host preferences are consumed through the configuration form projection.
 * rc3: `settings.register(namespace, schema)` was removed — the `static Config`
 * schemastery schema + `settings.configure({auto: false})` replaces it.
 * @param ctx Plugin context used for optional settings presentation.
 */
export function apply(ctx: Context): void {
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
}
