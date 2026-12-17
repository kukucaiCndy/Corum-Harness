/**
 * DistillCard —— 经验沉淀完成 dock 卡片（完成态；可缩小为单行、可关闭）。
 *
 * 卡片展示「经验沉淀完成」标题 + 「N 条候选待取舍」副标题 + 「查看归档」按钮。
 * 按钮调 `layout.openDistillArchive({jobId, sessionId})`（能力探测），不具备回落
 * `openSettingsSection('memory-agent')`。
 *
 * 二期改造（2026-11-19）：卡片不再锚定 durable 会话事件，改为 dock 区 host 状态
 * 投影——数据由上层 DistillDock 经 RPC distillListPending 查得，卡片只负责渲染。
 *
 * 2026-12-16（用户报障「无法缩小或者关闭」）：新增两个控件——
 * - 缩小/展开（ChevronUp/Down 图标）：收起成单行紧凑条（与 AutoWrittenBar 同高），
 *   状态由 DistillDock 持久化（localStorage，跨会话记住）；
 * - 关闭（X）：隐藏这张候选卡（只关提示，候选仍保存在取片台等待取舍），
 *   DistillDock 记住被关闭的 jobId，轮询/重挂载不再弹出。
 *
 * 样式照 commit-card token 惯例（glass-1 底 + glass-border + 圆角 + CSS 变量）。
 */
import { BookMarked, ChevronDown, ChevronRight, ChevronUp, X } from 'lucide-react'
import type { DistillArchiveCapableLayout } from './contract.ts'
import css from './DistillCard.module.css'

export interface DistillCardProps {
  /** 归档任务 id。 */
  jobId: string
  /** 会话 id。 */
  sessionId: string
  /** 候选经验条数。 */
  factCount: number
  /** layout 能力面（能力探测用；运行时可能不具备）。 */
  layout: DistillArchiveCapableLayout | undefined
  /** 是否已缩小为单行紧凑条。 */
  collapsed?: boolean
  /** 切换缩小/展开。 */
  onToggleCollapse?: () => void
  /** 关闭这张卡片（仅隐藏提示；候选仍保留在取片台）。 */
  onDismiss?: () => void
}

/**
 * 经验沉淀完成卡片组件。
 * @param props - jobId / sessionId / factCount + layout 能力面 + 缩小/关闭回调。
 */
export function DistillCard({
  jobId, sessionId, factCount, layout, collapsed = false, onToggleCollapse, onDismiss,
}: DistillCardProps) {
  const handleViewArchive = (): void => {
    if (layout === undefined) return
    // 能力探测：layout 具备 openDistillArchive 时打开归档面板，
    // 否则回落 openSettingsSection('memory-agent')。
    if (typeof layout.openDistillArchive === 'function') {
      layout.openDistillArchive({ jobId, sessionId })
    } else if (typeof layout.openSettingsSection === 'function') {
      layout.openSettingsSection('memory-agent')
    }
  }

  // 缩小态：单行紧凑条（与 AutoWrittenBar 同形态——图标 + 标题 + 条数 + 操作按钮）。
  if (collapsed) {
    return (
      <div className={css.shell}>
        <div className={css.compactBar} role="status" data-distill-collapsed="">
          <span className={css.avatarSmall}>
            <BookMarked size={11} aria-hidden="true" />
          </span>
          <span className={css.compactText}>
            <span className={css.compactTitle}>经验沉淀完成</span>
            <span className={css.compactSub}>{factCount} 条候选待取舍</span>
          </span>
          <button
            type="button"
            className={css.linkBtn}
            onClick={handleViewArchive}
            disabled={layout === undefined}
          >
            <span>查看归档</span>
            <ChevronRight size={12} aria-hidden="true" />
          </button>
          {onToggleCollapse !== undefined && (
            <button
              type="button"
              className={css.iconBtn}
              onClick={onToggleCollapse}
              aria-label="展开经验沉淀卡片"
              title="展开"
            >
              <ChevronDown size={13} aria-hidden="true" />
            </button>
          )}
          {onDismiss !== undefined && (
            <button
              type="button"
              className={css.iconBtn}
              onClick={onDismiss}
              aria-label="关闭经验沉淀卡片"
              title="关闭（候选仍保留在取片台）"
            >
              <X size={13} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className={css.shell}>
      <div className={css.card} role="status">
        {/* 头部：avatar + 标题 + 副标题 + 缩小/关闭控件 */}
        <div className={css.header}>
          <span className={css.avatar}>
            <BookMarked size={12} />
          </span>
          <span className={css.headerTx}>
            <span className={css.title}>经验沉淀完成</span>
            <span className={css.subtitle}>
              {factCount} 条候选待取舍
            </span>
          </span>
          {onToggleCollapse !== undefined && (
            <button
              type="button"
              className={css.iconBtn}
              onClick={onToggleCollapse}
              aria-label="缩小经验沉淀卡片"
              title="缩小为单行"
            >
              <ChevronUp size={14} aria-hidden="true" />
            </button>
          )}
          {onDismiss !== undefined && (
            <button
              type="button"
              className={css.iconBtn}
              onClick={onDismiss}
              aria-label="关闭经验沉淀卡片"
              title="关闭（候选仍保留在取片台）"
            >
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>
        {/* 操作区：查看归档按钮 */}
        <button
          type="button"
          className={css.actionBtn}
          onClick={handleViewArchive}
          disabled={layout === undefined}
        >
          <span>查看归档</span>
          <ChevronRight size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
