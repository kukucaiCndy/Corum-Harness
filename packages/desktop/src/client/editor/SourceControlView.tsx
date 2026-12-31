/**
 * S8「源代码管理」只读骨架（`编辑器.pen` `w61It` / `F4y62W`，2026-12-31 稿面）。
 *
 * ## 本阶段能做什么 / 不能做什么
 *
 * 用户 2026-12-31 裁决：Git 线**组合分期** —— 先修「已暂存 / 未暂存」区分 + 做只读骨架，
 * 写能力（stage / unstage / commit / push / pull / fetch / stash / blame / 冲突解决 …
 * 共 12 项后端缺口）随后再补。故本组件：
 * - **只读**：头部（含 `arrow-left` 返回钮）、提交区、已暂存 / 未暂存两分区、最近提交列表；
 * - 所有写操作按钮**永久 `disabled` + `title` 说明缺什么能力**（与 `DiffViewer.tsx`
 *   的「暂存变更」同一套模式），绝不渲染成可点的假按钮；
 * - 826 全宽独占视图（盖住编辑器列），由 `EditorColumn` 在 `scmOpen` 时替换整个工作区行渲染。
 *
 * 数据来自既有 `gitCore` 只读 RPC：`panelStatus` / `listChanges` / `recentLog`
 * （见 `git-status.ts` 的 `fetchSourceControlData`）。
 *
 * CSS 全部走 `EditorColumn.module.css` 的 `.scm*` 类；非零圆角仅分支 chip 的
 * `999px`（不新增 token 之外的非零圆角会被 visual-tokens 守门拦下 —— 分支 chip 未在
 * 本阶段渲染，故本组件不产生任何 `border-radius` 非 0 值）。
 * @module corum-desktop/client/editor/SourceControlView
 */

import { useState } from 'react'
import { ArrowLeft, ChevronDown, Ellipsis, Eye, FileCode, GitBranch, History, Minus, Plus, RefreshCw, Undo2 } from 'lucide-react'
import css from './EditorColumn.module.css'
import { badgeForCode, splitPathParts, type ScmBadgeTone, type ScmCommitEntry, type ScmPartition } from './source-control-model.ts'

/** 写操作按钮的能力说明（`title` 文案 · 与需求单 12 项缺口一致）。 */
export const SCM_DISABLED_TITLES = {
  commit: '提交能力尚未接入（缺 commitStaged 接口）',
  commitAndPush: '提交并推送能力尚未接入（缺 commitStaged / push 接口）',
  stageAll: '暂存能力尚未接入（缺 stage 接口）',
  unstageAll: '取消暂存能力尚未接入（缺 unstage 接口）',
  stageFile: '暂存能力尚未接入（缺 stage 接口）',
  discardFile: '放弃改动能力尚未接入（缺 discard 接口）',
  openDiff: 'Git diff 读取能力尚未接入（缺 git blob / diff 接口）',
  refresh: '刷新能力尚未接入（缺 refresh 联动）',
  more: '更多操作尚未接入（缺 stage / push / stash / blame / 冲突解决接口）',
  history: '变更图谱尚未接入（缺 log 拓扑接口）',
  branch: '分支管理尚未接入（缺 listBranches 接线）',
} as const

export interface SourceControlViewProps {
  /** 工作区根（非 git 仓库时仍渲染屏面，内容区给空态提示）。 */
  projectRoot: string | null
  /** 是否 git 仓库（`panelStatus.isRepo`；null = 还在加载/不可达）。 */
  isRepo: boolean | null
  branch: string | null
  ahead: number
  behind: number
  stagedCount: number
  unstagedCount: number
  changes: ScmPartition
  commits: ScmCommitEntry[]
  /** 返回编辑器（头部 `arrow-left`；用户 2026-12-31 裁决用 `arrow-left`，与 S12–S17 统一）。 */
  onBack: () => void
}

/** 文件行：目录前缀浅色 + 文件名次级色 + 状态徽标；写操作钮全部 disabled + title。 */
function ScmFileRow({ path, code }: { path: string; code: string }): React.ReactElement {
  const { dir, name } = splitPathParts(path)
  const badge = badgeForCode(code)
  const toneClass = ({
    add: css.scmBadgeAdd,
    modify: css.scmBadgeModify,
    delete: css.scmBadgeDelete,
    conflict: css.scmBadgeConflict,
  } as Record<ScmBadgeTone, string>)[badge.tone]
  return (
    <div className={css.scmFileRow} data-scm-row="" data-scm-file={path} title={path}>
      <FileCode size={12} strokeWidth={1.8} className={css.scmFileIcon} />
      {dir !== '' && <span className={css.scmFileDir}>{dir}</span>}
      <span className={css.scmFileBase}>{name}</span>
      <div className={css.spacer} />
      {/* 行内三个写操作钮只在有改动槽位时渲染；本阶段全部 disabled（见 SCM_DISABLED_TITLES）。 */}
      <button type="button" className={css.scmRowBtn} disabled title={SCM_DISABLED_TITLES.discardFile} aria-label="放弃改动" data-scm-action="discard">
        <Undo2 size={12} strokeWidth={1.8} />
      </button>
      <button type="button" className={css.scmRowBtn} disabled title={code === '?' ? SCM_DISABLED_TITLES.stageFile : SCM_DISABLED_TITLES.unstageAll} aria-label="暂存/取消暂存" data-scm-action="toggle-stage">
        <Plus size={12} strokeWidth={1.8} />
      </button>
      <button type="button" className={css.scmRowBtn} disabled title={SCM_DISABLED_TITLES.openDiff} aria-label="查看变更" data-scm-action="open-diff">
        <Eye size={12} strokeWidth={1.8} />
      </button>
      <span className={`${css.scmBadge} ${toneClass}`} data-scm-badge={badge.letter}>{badge.letter}</span>
    </div>
  )
}

/** 分区头：chevron + 标题 + 计数 + 右侧动作（已暂存 = minus 取消暂存全部；未暂存 = plus / undo-2）；全 disabled。 */
function ScmSection({
  kind,
  title,
  count,
  children,
}: {
  kind: 'staged' | 'unstaged'
  title: string
  count: number
  children: React.ReactNode
}): React.ReactElement {
  const [open, setOpen] = useState(true)
  return (
    <div className={css.scmGroup} data-scm-section={kind}>
      <div className={css.scmSectionHead} data-scm-section-head="">
        <button
          type="button"
          className={css.scmSectionToggle}
          aria-expanded={open}
          aria-label={`${open ? '折叠' : '展开'}${title}`}
          onClick={() => setOpen(v => !v)}
        >
          <ChevronDown size={11} strokeWidth={1.8} className={open ? css.scmChevron : `${css.scmChevron} ${css.scmChevronCollapsed}`} />
        </button>
        <span className={css.scmSectionTitle}>{title}</span>
        <span className={css.scmSectionCount}>{count}</span>
        <div className={css.spacer} />
        {kind === 'staged' ? (
          <button type="button" className={css.scmSectionAction} disabled title={SCM_DISABLED_TITLES.unstageAll} aria-label="取消暂存全部" data-scm-action="unstage-all">
            <Minus size={12} strokeWidth={1.8} />
          </button>
        ) : (
          <>
            <button type="button" className={css.scmSectionAction} disabled title={SCM_DISABLED_TITLES.stageAll} aria-label="暂存全部" data-scm-action="stage-all">
              <Plus size={12} strokeWidth={1.8} />
            </button>
            <button type="button" className={css.scmSectionAction} disabled title={SCM_DISABLED_TITLES.discardFile} aria-label="放弃全部改动" data-scm-action="discard-all">
              <Undo2 size={12} strokeWidth={1.8} />
            </button>
          </>
        )}
      </div>
      {open && children}
    </div>
  )
}

/**
 * S8 源代码管理只读骨架屏（826 全宽独占）。
 * @param props - 见 {@link SourceControlViewProps}。
 */
export function SourceControlView({
  projectRoot,
  isRepo,
  branch,
  ahead,
  behind,
  stagedCount,
  unstagedCount,
  changes,
  commits,
  onBack,
}: SourceControlViewProps): React.ReactElement {
  const repoMissing = projectRoot === null || isRepo === false
  const repoPending = !repoMissing && isRepo === null
  return (
    <div className={css.scmView} data-source-control-view="" data-scm-repo={isRepo === null ? 'pending' : isRepo ? 'yes' : 'no'}>
      {/* 头 `v5Qrk4`：h36 · bottom 1px `$glass-border` · pad[0,12] · gap 8。
          首钮用 `arrow-left`（`btn · 返回编辑器`）—— 用户 2026-12-31 裁决，与 S12–S17 统一（需求 2）。 */}
      <div className={css.scmHead} data-scm-head="">
        <button
          type="button"
          className={css.scmHeadBtn}
          aria-label="返回编辑器"
          title="返回编辑器"
          data-scm-back=""
          onClick={onBack}
        >
          <ArrowLeft size={14} strokeWidth={1.8} />
        </button>
        <span className={css.scmHeadTitle}>源代码管理</span>
        {/* 分支 chip `MRtpr`（h22 · 1px 描边 · `$glass-2` · r999 圆点口径）：本阶段不接行级/分支屏，chip 只展示 */}
        <span className={css.scmBranchChip} data-scm-branch-chip="" title={SCM_DISABLED_TITLES.branch}>
          <GitBranch size={11} strokeWidth={1.8} className={css.scmChipIcon} />
          <span className={css.scmChipName}>{branch ?? '未打开仓库'}</span>
          {branch !== null && (
            <>
              <span className={css.scmChipArrow}><span aria-hidden>↑</span><span className={css.scmChipNum}>{ahead}</span></span>
              <span className={css.scmChipArrow}><span aria-hidden>↓</span><span className={css.scmChipNum}>{behind}</span></span>
            </>
          )}
        </span>
        <div className={css.spacer} />
        {/* 变更图谱 `m1tn8`（S12 屏 · 本阶段不做）→ disabled + title 说明缺口 */}
        <button type="button" className={css.scmGraphBtn} disabled title={SCM_DISABLED_TITLES.history} data-scm-action="graph">
          <GitBranch size={12} strokeWidth={1.8} className={css.scmGraphIcon} />
          <span>变更图谱</span>
        </button>
        {/* 刷新 `NMd8P` / 更多 `w66wGx`：本阶段无后端与菜单态 ⇒ disabled + title */}
        <button type="button" className={css.scmHeadBtn} disabled title={SCM_DISABLED_TITLES.refresh} aria-label="刷新" data-scm-action="refresh">
          <RefreshCw size={14} strokeWidth={1.8} />
        </button>
        <button type="button" className={css.scmHeadBtn} disabled title={SCM_DISABLED_TITLES.more} aria-label="更多操作" data-scm-action="more">
          <Ellipsis size={14} strokeWidth={1.8} />
        </button>
      </div>

      {repoMissing ? (
        <div className={css.scmEmpty} data-scm-empty="no-repo">
          {projectRoot === null ? '当前没有打开的工作区' : '当前工作区不是 git 仓库'}
        </div>
      ) : repoPending ? (
        <div className={css.scmEmpty} data-scm-empty="pending">正在读取 git 状态…</div>
      ) : (
        <div className={css.scmBody} data-scm-body="">
          {/* 提交区 `NjFVd`：提交信息输入框 + 两个按钮 + 计数。本阶段写能力全缺 ⇒ 按钮 disabled，
              输入框也不可编辑（提交语义要求「只提交已暂存内容」，需 commitStaged 后端）。 */}
          <div className={css.scmCommitBox} data-scm-commit="">
            <div className={css.scmCommitMsg}>
              <div className={css.scmCommitPlaceholder}>输入提交信息</div>
              <div className={css.scmCommitHint}>⌘↵ 提交 · ⇧⌘↵ 提交并推送</div>
            </div>
            <div className={css.scmCommitBtns}>
              <button type="button" className={css.scmCommitBtn} disabled title={SCM_DISABLED_TITLES.commit} data-scm-action="commit">
                <span className={css.scmCommitBtnLabel}>提交</span>
              </button>
              <button type="button" className={css.scmCommitPushBtn} disabled title={SCM_DISABLED_TITLES.commitAndPush} data-scm-action="commit-push">
                <span className={css.scmCommitBtnLabel}>提交并推送</span>
              </button>
              <div className={css.spacer} />
              <span className={css.scmCommitCount} data-scm-count="">已暂存 {stagedCount} · 未暂存 {unstagedCount}</span>
            </div>
          </div>

          {/* 已暂存 `KMTVG`（`yzM7Z` + 行） */}
          <ScmSection kind="staged" title="已暂存" count={stagedCount}>
            {changes.staged.map(entry => (
              <ScmFileRow key={`staged:${entry.path}`} path={entry.path} code={entry.staged} />
            ))}
            {changes.staged.length === 0 && <div className={css.scmSectionEmpty} data-scm-section-empty="staged">已暂存区为空</div>}
          </ScmSection>

          {/* 未暂存 `B3Tn9`（`sj11Z` + 行） */}
          <ScmSection kind="unstaged" title="未暂存" count={unstagedCount}>
            {changes.unstaged.map(entry => (
              <ScmFileRow key={`unstaged:${entry.path}`} path={entry.path} code={entry.unstaged} />
            ))}
            {changes.unstaged.length === 0 && <div className={css.scmSectionEmpty} data-scm-section-empty="unstaged">没有未暂存改动</div>}
          </ScmSection>

          {/* 最近提交 `O6J9Ss`（`JSxz1` + `hist` 行） */}
          <div className={css.scmGroup} data-scm-section="recent">
            <div className={css.scmSectionHead}>
              <ChevronDown size={11} strokeWidth={1.8} className={css.scmChevron} />
              <span className={css.scmSectionTitle}>最近提交</span>
              <span className={css.scmSectionCount}>{commits.length}</span>
              <div className={css.spacer} />
              <button type="button" className={css.scmSectionAction} disabled title={SCM_DISABLED_TITLES.history} aria-label="变更图谱" data-scm-action="history">
                <History size={12} strokeWidth={1.8} />
              </button>
            </div>
            {commits.map(commit => (
              <div key={commit.hash} className={css.scmCommitRow} data-scm-commit-row="" title={commit.subject}>
                <span className={css.scmCommitHash}>{commit.hash}</span>
                <span className={css.scmCommitSubject}>{commit.subject}</span>
                <span className={css.scmCommitDate}>{commit.relativeDate}</span>
              </div>
            ))}
            {commits.length === 0 && <div className={css.scmSectionEmpty} data-scm-section-empty="recent">还没有提交</div>}
          </div>
        </div>
      )}
    </div>
  )
}
