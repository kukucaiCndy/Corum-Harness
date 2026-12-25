/**
 * 会话顶栏「信息流密度」三档 seg（设计源 `AI 会话.pen` → `LnRWd` 三块板的
 * `session-topbar`：`标题 | sp | seg 紧凑 | seg 标准 | seg 完整 | 轨迹按钮`）。
 *
 * ## 设计稿实测几何（三块板逐条一致）
 *
 * | 项 | 值 |
 * |---|---|
 * | 容器 | `gap: 8`（与 sp / 轨迹按钮同排），每个 seg `pad: [3, 9]` |
 * | 文案 | `fs 10.5`，选中 `fw 600` + `$brand-accent`，未选 `fw normal` + `$label-tertiary` |
 * | 选中底 | `$brand-bg`（其余两枚 `fill: undefined` = 透明） |
 * | 顺序 | 紧凑 → 标准 → 完整（三块板固定，不随档位重排） |
 *
 * ## 无障碍（`T6gd1` R3 三通道等价 / R10 读屏）
 *
 * 三枚都是真 `<button>`（进 Tab 序、回车/空格可切），容器 `role="group"` +
 * `aria-label`，当前档 `aria-pressed="true"`。
 *
 * ## 归属
 *
 * 注册在 `conversation.session.header.utilities`（list 槽，order -1 ⇒ 在 celer
 * 壳的轨迹按钮左侧）。密度是 chat 的概念，故 occupant 归本包（`corum-ui-chat`）。
 *
 * @module @corum/corum-ui-chat/client/settings/DensitySeg
 */
import type { ReactElement } from 'react'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { DENSITY_MODES, type DensityTier } from '../../chat-settings.ts'
import css from './DensitySeg.module.css'

/** `conversation.session.header.utilities` occupant 的业务注入面。 */
export interface DensitySegInjected {
  /** 持久化的密度档（uSES 源，绑成 `useDensity`）。 */
  readonly hooks: { readonly density: SnapshotStore<DensityTier> }
  /** 切档（写回 Host 设置）。 */
  readonly setDensity: (tier: DensityTier) => void
}

/** 密度 seg 的完整 props。 */
export type DensitySegProps = InjectFace<DensitySegInjected> & PropsLocale<'chat'>

/** 档位 → i18n 键（三枚固定顺序，见 `DENSITY_MODES`）。 */
const TIER_LABEL_KEY = {
  compact: 'density.compact',
  standard: 'density.standard',
  full: 'density.full',
} as const satisfies Record<DensityTier, string>

/**
 * 会话顶栏的密度三档 seg。
 * @param props - 见 {@link DensitySegProps}。
 * @returns seg 组。
 */
export function DensitySeg({ useDensity, setDensity, t }: DensitySegProps): ReactElement {
  const tier = useDensity(value => value)
  return (
    <div className={css.root} role="group" aria-label={t('density.groupLabel')} data-density-seg="true">
      {DENSITY_MODES.map(mode => (
        <button
          key={mode}
          type="button"
          className={css.seg}
          data-tier={mode}
          data-active={mode === tier ? 'true' : 'false'}
          aria-pressed={mode === tier}
          onClick={() => { setDensity(mode) }}
        >
          {t(TIER_LABEL_KEY[mode] as never)}
        </button>
      ))}
    </div>
  )
}
