/**
 * Settings shell contract — the types of the `sidebar.settings` occupant this
 * plugin renders. Self-contained fork of the official
 * ui-settings-general/src/client/shell-contract.ts: the same shapes, but with
 * no import of the official settings packages (that package is disabled in IDE
 * mode; cross-plugin collaboration goes through the slot ledger, never a value
 * import).
 */
import type {
  HostObservable, InjectFace, PropsRenderSlots, PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots'
import type { AccountFace } from './account-face.ts'

/** One nav row projected from a settings.section registration's options. */
export interface SettingsSectionRow {
  id: string
  order: number
  label: string
}

/** One ordered onboarding step projected from a slot registration. */
export interface SettingsOnboardingStep {
  id: string
  order: number
}

/**
 * Registrant-private injected share of the settings shell (assembled in
 * apply): the ledger's nav-row projection as a hooks-compartment source —
 * the shell reads no locale state and subscribes through the bound hook.
 * The `t` binding is the settings-namespace locale binder (search/scope labels).
 */
export type SettingsRootInjected = {
  hooks: {
    /** settings.section ledger projected into ordered nav rows. */
    sections: HostObservable<readonly SettingsSectionRow[]>
    /** settings.onboarding ledger projected into coordinator order. */
    onboardingSteps: HostObservable<readonly SettingsOnboardingStep[]>
    /**
     * 账户服务**可选源**（`account-source.ts` 的 face 面）：快照为服务实例或
     * `null`（未装配）。壳据此把当前 face 下发给账户与用量分区，并决定
     * 「'account' 页回跳」是否打开设置面板——公开独立版没有该服务时恒 `null`。
     */
    accountFace: HostObservable<AccountFace | null>
    /**
     * 插件中心「有没有 occupant 认领」的能力源（`LayoutController
     * .pluginManagerAvailability`）：`false` ⇒ 设置壳把「插件中心」导航行整项
     * 过滤掉（公开发行组合里没有插件中心包 ⇒ 不出现入口，不是禁用按钮）。
     */
    pluginManagerAvailable: HostObservable<boolean>
  }
  /** Locale binder for the settings namespace (search/scope/close labels). */
  t: (key: string) => string
  /**
   * 打开插件中心市场浮层（直通 LayoutController.openPluginManager → grid
   * actions 订阅面；「发现更多插件」入口经 SectionNavContext 下发到 section
   * 组件——统一事件中心三-2 服务化，原 CustomEvent 广播已退役）。
   */
  openPluginManager: () => void
}

/**
 * Full component props of the settings shell root: the sidebar owner share
 * (wide/rail state) plus the declared render shares and the injected face
 * (hooks compartment bound to useSections). No store is registered — modal
 * open state and active section id are component-local viewing state.
 */
export type SettingsRootComponentProps =
  PropsRuntime<'sidebar.settings'>
  & PropsRenderSlots<
    | 'settings.trigger'
    | 'settings.header'
    | 'settings.action'
    | 'settings.close'
    | 'settings.section'
    | 'settings.onboarding'
  >
  & InjectFace<SettingsRootInjected>
