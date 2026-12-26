/**
 * 消息中心面板（`design.lib.pen` → `C · 框架 区域` ③ `app-frame · 消息中心` w11IIl）。
 *
 * ## 1:1 还原
 *
 * 826×960 满高（设计稿 ⑦-⑥：非工作区面板满高、底部面板不出现）：
 *
 * | 区 | 规格 |
 * |---|---|
 * | head · 48 | pad `[0,16]` gap 10：图标 16×16 `$brand-text` + 标题 + 未读角标（`$brand-accent` r999 pad `[0,6]`）+ sp + 「全部标为已读」+ 关闭 15×15 |
 * | sep | 826×1 |
 * | filters · 40 | pad `[0,16]` gap 18：tab 全部（12）/ 未读（3）/ 需要处理（1）+ sp + 搜索 14×14 |
 * | sep2 | 826×1 |
 * | list | 7 条消息，每条 64 高：未读条 2px `$brand-primary` + 类型图标 28×28（`$glass-3` r999 + 9×9 色点）+ col（标题 fs16 + 描述 fs13 `$label-tertiary`）+ tag（需处理，`$glass-2` r999 pad `[0,8]`）+ 时间 fs12 |
 *
 * 未读消息底色 `#F2EFE50E`，已读 `#00000000`（设计稿逐条给出）。
 *
 * @module @corum/corum-celer-ui/client/MessagesPanel
 */
import type { ReactElement } from 'react'
import { Bell, Search, X } from 'lucide-react'
import css from './MessagesPanel.module.css'

/** 消息类型（决定色点颜色）。 */
export type MessageKind = 'error' | 'success' | 'warn' | 'info' | 'idle'

/** 一条消息（设计稿 XmJ65 的 msg · *）。 */
export interface MessageRow {
  readonly id: string
  readonly title: string
  readonly desc: string
  readonly time: string
  readonly kind: MessageKind
  readonly unread: boolean
  /** 「需处理」标签（设计稿 tag）。 */
  readonly needsAction?: boolean
}

/** 过滤器（设计稿 TEICM 的三个 tab）。 */
export interface MessageFilters {
  readonly all: number
  readonly unread: number
  readonly action: number
}

/** 设计稿 ③ 的示例数据（逐字照抄，7 条）。 */
export const DESIGN_MESSAGES: readonly MessageRow[] = [
  {
    id: 'm1', title: '构建失败 · 双 Host 残留', desc: 'exit code 1 · 查看日志定位问题',
    time: '2 分钟前', kind: 'error', unread: true, needsAction: true,
  },
  {
    id: 'm2', title: '任务完成 · 浮动终端改造', desc: 'Agent 已完成 3/5 步，等待你验收',
    time: '5 分钟前', kind: 'success', unread: true,
  },
  {
    id: 'm3', title: '需求 #12 等待结束裁决', desc: 'readyToFinish 校验通过，功能完成率 100%',
    time: '1 小时前', kind: 'warn', unread: true, needsAction: true,
  },
  {
    id: 'm4', title: '子 Agent 返回结果 · 平台特化 P0–P2', desc: '34 个文件变更，已合并到工作区',
    time: '2 小时前', kind: 'info', unread: false,
  },
  {
    id: 'm5', title: '更新可用 · v0.2.0', desc: '重启后生效，含 3 项修复',
    time: '昨天', kind: 'idle', unread: false,
  },
  {
    id: 'm6', title: '插件已启用 · 终端 SSH', desc: '来自集成中心 · 需重启一次',
    time: '昨天', kind: 'idle', unread: false,
  },
  {
    id: 'm7', title: '技能导入完成 · 代码审查 4 项', desc: '技能已加入技能库',
    time: '3 天前', kind: 'idle', unread: false,
  },
]

/** 设计稿 filters 的计数（全部 12 / 未读 3 / 需要处理 1）。 */
export const DESIGN_FILTERS: MessageFilters = { all: 12, unread: 3, action: 1 }

/** 消息类型点颜色（设计稿逐条给出）。 */
function kindColor(kind: MessageKind): string {
  switch (kind) {
    case 'error': return 'var(--celer-state-error)'
    case 'success': return 'var(--celer-state-success)'
    case 'warn': return 'var(--celer-state-warn)'
    case 'info': return 'var(--celer-brand-primary)'
    case 'idle': return 'var(--celer-label-dimmed)'
  }
}

/**
 * 消息中心面板。
 * @param props.messages - 消息列表（缺省用设计稿示例）。
 * @param props.filters - 过滤器计数（缺省用设计稿示例）。
 * @param props.activeFilter - 当前过滤器。
 * @param props.onFilterChange - 切换过滤器。
 * @returns 面板元素树。
 */
export function MessagesPanel({
  messages = DESIGN_MESSAGES, filters = DESIGN_FILTERS, activeFilter = 'all', onFilterChange,
}: {
  messages?: readonly MessageRow[]
  filters?: MessageFilters
  activeFilter?: 'all' | 'unread' | 'action'
  onFilterChange?: (filter: 'all' | 'unread' | 'action') => void
}): ReactElement {
  const filterTabs: readonly { id: 'all' | 'unread' | 'action'; label: string; count: number }[] = [
    { id: 'all', label: '全部', count: filters.all },
    { id: 'unread', label: '未读', count: filters.unread },
    { id: 'action', label: '需要处理', count: filters.action },
  ]
  const visible = messages.filter((m) => {
    if (activeFilter === 'unread') return m.unread
    if (activeFilter === 'action') return m.needsAction === true
    return true
  })

  return (
    <div className={css.panel}>
      {/* head · 48 */}
      <div className={css.head}>
        <Bell size={16} strokeWidth={2} color="var(--celer-brand-text)" />
        <span className={css.headTitle}>消息中心</span>
        <span className={css.headBadge}>{filters.unread}</span>
        <span className={css.spacer} />
        <button type="button" className={css.readAll}>全部标为已读</button>
        <button type="button" className={css.headClose} aria-label="关闭消息中心">
          <X size={15} strokeWidth={2} color="var(--celer-label-tertiary)" />
        </button>
      </div>

      <div className={css.separator} />

      {/* filters · 40 */}
      <div className={css.filters} role="tablist" aria-label="消息过滤">
        {filterTabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeFilter === tab.id}
            className={css.filterTab}
            data-filter-id={tab.id}
            data-active={activeFilter === tab.id ? 'true' : 'false'}
            onClick={() => { onFilterChange?.(tab.id) }}
          >
            <span className={css.filterLabel}>{tab.label}</span>
            <span className={css.filterCount}>{tab.count}</span>
          </button>
        ))}
        <span className={css.spacer} />
        <Search size={14} strokeWidth={2} color="var(--celer-label-tertiary)" />
      </div>

      <div className={css.separator} />

      {/* list */}
      <div className={css.list}>
        {visible.map((msg, index) => (
          <div key={msg.id}>
            <div
              className={css.msg}
              data-message-id={msg.id}
              data-unread={msg.unread ? 'true' : 'false'}
            >
              {msg.unread && <span className={css.unreadBar} />}
              <span className={css.typeIcon}>
                <span className={css.typeDot} style={{ background: kindColor(msg.kind) }} />
              </span>
              <span className={css.col}>
                <span className={css.msgTitle}>{msg.title}</span>
                <span className={css.msgDesc}>{msg.desc}</span>
              </span>
              {msg.needsAction === true && (
                <span className={css.tag}>需处理</span>
              )}
              <span className={css.msgTime}>{msg.time}</span>
            </div>
            {index < visible.length - 1 && <div className={css.separator} />}
          </div>
        ))}
      </div>
    </div>
  )
}
