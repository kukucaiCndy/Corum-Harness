/**
 * 新建对话页 —— **两个空态共用的同一个页面**（2026-12-14 用户定调）。
 *
 * 「工作区新建对话」（blank 会话）与「非工作区新建对话」（无会话）不是两套界面，
 * 而是同一个页面传入不同状态；唯一可见差异是**工作区是否已选择**：
 *
 * | 调用方 | 工作区段 | 输入区 |
 * |---|---|---|
 * | 无会话（EmptyStateHero） | 可交互选择器（无工作区 ⌄ / 已选工作区） | 草稿 composer（发送时建会话） |
 * | blank 会话（ConversationRoot） | 纯文本（会话已绑定，不可改） | 真 composer（会话作用域） |
 *
 * 页面本身不知道会话是否存在——输入区由调用方传入（`composer` 槽）。
 *
 * ⚠️ 样式约束同原 NewSessionHero：**不得**引用会话宽度轴变量
 * （`--dsh-chat-user-width` / `--dsh-chat-content-width` / `--dsh-composer-card-max-width`）。
 */
import type { ReactNode } from 'react'
import css from './NewChatPage.module.css'

export interface NewChatPageProps {
  /** 工作区段：可交互选择器（优先）或纯文本 `workspace`；两者都缺省则不渲染。 */
  workspaceSlot?: ReactNode
  /** 工作区段的纯文本形态（如「已在 kkc-desktop 工作区」）。 */
  workspace?: string | null
  /** 执行 Agent 的显示名；缺省/空串不渲染「· 由 X 执行」。 */
  agent?: string | undefined
  /** 输入区（会话内真 composer / 无会话草稿 composer）。 */
  composer: ReactNode
  /** 建议 chip 行。 */
  suggestions?: ReactNode
  /** 根节点上附加的 data 属性（调试/测试标记，如 `data-empty-hero`）。 */
  dataAttrs?: Record<string, string>
}

export function NewChatPage({ workspaceSlot, workspace, agent, composer, suggestions, dataAttrs }: NewChatPageProps) {
  const hasWorkspaceText = workspace !== undefined && workspace !== null && workspace !== ''
  return (
    <div className={css.page} data-new-chat-page="" {...dataAttrs}>
      <h1 className={css.title}>今天想做点什么？</h1>
      <div className={css.subRow}>
        {workspaceSlot ?? (hasWorkspaceText ? <span className={css.wsText}>{workspace}</span> : null)}
        {agent !== undefined && agent !== '' && <span className={css.subText}>· 由 {agent} 执行</span>}
      </div>
      <div className={css.composerSlot}>{composer}</div>
      {suggestions}
    </div>
  )
}
