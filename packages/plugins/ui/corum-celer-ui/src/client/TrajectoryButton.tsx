/**
 * 会话顶栏右端「轨迹」按钮 occupant（设计源 `AI 会话.pen` → `vfglL`「A · 规则」）：
 *
 * - **入口**：会话顶栏右端一颗 · lucide `activity` 18px，按钮 28×28 直角；
 *   普通标题栏、子 Agent 面包屑态、浮窗位置恒定；
 * - **门禁**：**仅在**「设置 → 高级 → 开发者模式」开启时渲染（关闭时按钮消失、
 *   区域自动收起 —— 默认外观回到「只有会话标题」）；
 * - **动作**：toggle 右侧轨迹区域（开 ⇄ 收）；展开态按钮转激活态
 *   （底 `$brand-accent 20%` = `$brand-bg`、图标转强调色）。
 *
 * celer 无网格 ⇒ 轨迹区域 = 右区 TAB 面板的 `trajectory` 面板（与编辑器 / 终端
 * 同列同构的最接近落位；参数 minWidth 320 / 默认 471 在面板容器里由右区宽度承担）。
 *
 * 本组件注册在 `conversation.session.header.utilities` 槽（conversation fork 的
 * `ConversationSessionHeader` 渲染它，见 `ConversationSession.tsx:135`）。
 *
 * ⚠️ 与旧壳 `corum-ide-ui/session-bar.tsx:SessionTrajectoryButton` 的差别：
 * 旧壳直接调 `ctx.layout.toggleTrajectory()`（网格）；celer 走面板注册表
 * （`panelRegistry.open('trajectory')` / `close('trajectory')`）——
 * 两者都是壳内实现，这里用 celer 的面板注册表才是正确的那一个。
 *
 * @module @corum/corum-celer-ui/client/TrajectoryButton
 */
import { Activity } from 'lucide-react'
import type { ReactElement } from 'react'
import { useDeveloperMode } from './developer-mode.ts'
import css from './TrajectoryButton.module.css'

/** 轨迹按钮 props（由 occupant 注入：切换开合 + 当前是否展开）。 */
export interface TrajectoryButtonProps {
  /** 切换轨迹区域显隐（toggle）。 */
  readonly onToggle: () => void
  /** 轨迹区域当前是否展开（按钮激活态依据）。 */
  readonly active: boolean
  /** 是否有当前会话（`session-maybe` 槽：无会话时不渲染按钮 —— 设计稿「空态」规则）。 */
  readonly hasSession?: boolean | undefined
}

/**
 * 会话顶栏轨迹按钮。
 * @param props - 见 {@link TrajectoryButtonProps}。
 * @returns 按钮，或开发者模式关闭时的 null。
 */
export function TrajectoryButton({ onToggle, active, hasSession = true }: TrajectoryButtonProps): ReactElement | null {
  const developerMode = useDeveloperMode()
  // 门禁：开发者模式关闭 ⇒ 按钮消失（vfglL「门禁」规则）。
  if (!developerMode) return null
  // 空态（无会话）：不渲染按钮（设计稿「空态」规则：无当前会话时区域只给一行空态）。
  if (!hasSession) return null
  return (
    <button
      type="button"
      className={css.btn}
      data-trajectory-button="true"
      data-active={active ? 'true' : 'false'}
      aria-label="打开轨迹视图"
      aria-pressed={active}
      title={active ? '收起轨迹' : '轨迹'}
      onClick={onToggle}
    >
      <Activity size={18} strokeWidth={2} />
    </button>
  )
}
