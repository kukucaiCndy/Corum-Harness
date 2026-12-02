/**
 * SettingsPluginCenterSection —— 「插件中心」设置页（设置 → 扩展 → 插件中心）。
 *
 * **只做入口，不做内容**（2026-11 补入口）：`corum-ide-plugin-manager-ui` 的插件中心
 * 是 body 级单例 modal 浮层（市场检索 + 后端分类 chips + 视图管理），壳从不渲染它，
 * 只持触发面 `layout.openPluginManager()`。壳把该触发面经 `SectionNavContext`
 * 下发给 section（`SettingsShell.tsx` 的 `onOpenPluginManager`），但 2026-10-03 移除
 * 原「插件管理」分区后**没有任何 section 消费它** ⇒ 浮层在本构建里点不开
 * （Step 7 预审登记为既存 UI 缺口，见 docs/user-management/desktop/EVIDENCE/step7-market.md §7 缺口 2）。
 *
 * ⚠️ 本页**不消费任何 pluginManager RPC**（已装插件清单/启停/卸载一律归集成中心
 * 「插件」页 `corum.integrations.plugins`，见 `SettingsSections.tsx` 里 ➖ extensions
 * 的注释）——所以补本入口不会造出「第二份插件管理 RPC 面」，只补触发面。
 */
import { GlassButton, useSectionNav } from '../shared.tsx'
import css from '../SettingsSections.module.css'

export function PluginCenterSection() {
  // SectionNavContext 由 SettingsShell 下发；缺席（壳太旧）时按钮降级为禁用，
  // 不渲染假控件（同 useSectionNav 的既有约定）。
  const nav = useSectionNav()

  const open = (): void => {
    if (nav === null) return
    // 先关设置再开浮层（浮层是 body 级 modal，留着设置面板会被压在下面看不见）。
    nav.close()
    nav.openPluginManager()
  }

  return (
    <>
      <div className={css.topRow}>
        <span className={css.topHint}>
          「插件中心」是浮层面板：市场检索（自建市场源）、后端分类筛选、以及各区域的
          显示/隐藏（视图管理）。
        </span>
        <GlassButton variant="primary" disabled={nav === null} onClick={open}>
          打开插件中心
        </GlassButton>
      </div>
      <p className={css.hintText}>
        已安装插件与系统插件（启停 / 卸载 / 详情）在「集成中心 → 插件」页管理。
        {nav === null ? '当前宿主未下发插件中心触发面（壳版本过旧），入口不可用。' : ''}
      </p>
    </>
  )
}