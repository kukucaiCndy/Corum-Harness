/**
 * S8「源代码管理」视图（`编辑器.pen` `w61It` / `F4y62W`，2026-12-31 稿面）。
 *
 * ## 本阶段能做什么 / 不能做什么
 *
 * 用户 2026-12-31 裁决：Git 线**组合分期** —— ① 修「已暂存 / 未暂存」区分 + 只读骨架
 * （上一阶段 `ddb48b14` 已落地）；② 本阶段把**文件级写接口**接上：
 *   - 暂存全部 / 行内暂存 → `gitCore/stageFiles`
 *   - 取消暂存全部 / 行内取消暂存 → `gitCore/unstageFiles`
 *   - 提交 → `gitCore/commitStaged`（**只提交已暂存内容**，标准 git 语义）
 *   - 放弃改动（**仅已跟踪文件**）→ `gitCore/discardChanges`（二次确认后才写盘）
 * 其余写按钮（提交并推送 / 刷新）已接入；变更图谱入口（头部「变更图谱」钮与最近提交区
 * history 钮，S12 第六阶段）已放出；头部「更多」菜单（`w66wGx`，第九阶段接上）当前项
 * = Stash（进入 S15 `eQukx` 屏）；行内查看变更仍保持 `disabled` + `title` 说明缺什么能力。
 *
 * ## 两个保守默认（需求单待裁决，本阶段按此做）
 *
 * 1. **未跟踪文件（`??`）的「放弃改动」不包含** —— `git clean` 会删掉用户从未提交过的
 *    文件，风险太大 ⇒ 该行「放弃改动」**禁用** + `title` 说明（`SCM_DISABLED_TITLES.discardUntracked`）。
 * 2. **空仓库（HEAD 未诞生）时**「放弃改动」与「取消暂存」会失败 ⇒ 对应按钮**禁用** +
 *    `title` 说明（`SCM_DISABLED_TITLES.emptyRepoUnstage` / `discardEmptyRepo`），
 *    不做「清空文件内容」兜底（避免误删）。
 *
 * ## 危险操作二次确认
 *
 * 「放弃改动」会丢掉未保存的工作区修改 ⇒ **必须弹 `kind: 'confirm'` 弹窗**（由
 * `EditorColumn` 用既有统一 ConfirmDialog 承接，本组件只发 `onDiscard` 请求）。
 * 取消不写盘。
 *
 * 数据来自 `gitCore` RPC：`panelStatus` / `listChanges` / `recentLog`（只读，
 * `git-status.ts` 的 `fetchSourceControlData`）+ 上列 4 个写接口（`git-status.ts`）。
 *
 * CSS 全部走 `EditorColumn.module.css` 的 `.scm*` 类；非零圆角仅分支 chip 的
 * `999px`（不新增 token 之外的非零圆角会被 visual-tokens 守门拦下 —— 本组件不产生
 * 任何 `border-radius` 非 0 值）。
 * @module corum-desktop/client/editor/SourceControlView
 */

import { useState } from 'react'
import { Archive, ArrowLeft, ChevronDown, Ellipsis, Eye, FileCode, FileUser, GitBranch, History, Minus, Plus, RefreshCw, TriangleAlert, Undo2 } from 'lucide-react'
import css from './EditorColumn.module.css'
import { badgeForCode, splitPathParts, type ScmBadgeTone, type ScmCommitEntry, type ScmPartition } from './source-control-model.ts'

/** 写操作按钮的能力说明（`title` 文案 · 与需求单 12 项缺口一致）。 */
export const SCM_DISABLED_TITLES = {
  commit: '提交已暂存内容',
  commitAndPush: '提交并推送（先提交已暂存内容，再推送）',
  stageAll: '暂存能力尚未接入（缺 stage 接口）',
  unstageAll: '取消暂存能力尚未接入（缺 unstage 接口）',
  stageFile: '暂存能力尚未接入（缺 stage 接口）',
  discardFile: '放弃改动能力尚未接入（缺 discard 接口）',
  openDiff: 'Git diff 读取能力尚未接入（缺 git blob / diff 接口）',
  refresh: '刷新（抓取远程引用 + 重新读取状态）',
  more: '更多操作',
  history: '打开变更图谱',
  branch: '分支管理',
  /** 分支 chip 上的「同步」（↑N ↓M）按钮：先拉后推。 */
  sync: '同步（先拉取再推送，不静默 rebase）',
  /** 保守默认 ①：未跟踪文件不提供「放弃改动」（不做 `git clean`，避免删掉未提交过的文件）。 */
  discardUntracked: '未跟踪文件不支持放弃改动（不做 git clean，避免删除未提交过的文件）',
  /** 保守默认 ②：空仓库（HEAD 未诞生）时取消暂存会失败。 */
  emptyRepoUnstage: '空仓库（尚无提交）暂不支持取消暂存',
  /** 保守默认 ②：空仓库（HEAD 未诞生）时放弃改动会失败。 */
  discardEmptyRepo: '空仓库（尚无提交）暂不支持放弃改动',
} as const

/** 视图内的写操作回调（由 `EditorColumn` 注入，组件本身不直接发请求，便于单测注入假实现）。 */
export interface SourceControlActions {
  /** 暂存指定文件（文件级）。 */
  onStage: (files: string[]) => void
  /** 取消暂存指定文件（文件级）。 */
  onUnstage: (files: string[]) => void
  /** 提交已暂存内容（提交信息由 `EditorColumn` 的输入框持有，此处传 message）。 */
  onCommit: (message: string) => void
  /** 提交已暂存内容并推送（先 `commitStaged` 再 `push`；只提交已暂存内容）。 */
  onCommitAndPush: (message: string) => void
  /** 同步（分支 chip 的 ↑N ↓M 按钮）：先拉后推（`pull --no-rebase` → `push`）。 */
  onSync: () => void
  /** 刷新：`fetch` + 重新读取状态。 */
  onRefresh: () => void
  /** 放弃指定文件的改动（**已由调用方弹过二次确认**；未跟踪文件不会被传进来）。 */
  onDiscard: (files: string[]) => void
  /** 进入逐行暂存（S14 `MG9kv`）：点文件行触发（已暂存分区 `staged=true` / 未暂存分区 `false`）。 */
  onOpenLines: (file: string, staged: boolean) => void
  /** 进入分支管理（S13 `mVjgJ`）：点头部分支 chip 触发。 */
  onOpenBranches: () => void
  /** 进入变更图谱（S12 `Frmwy`）：点头部「变更图谱」钮 / 最近提交区的 history 钮触发。 */
  onOpenGraph: () => void
  /** 进入逐行 Blame（S16 `q0n0a`）：文件行内的 Blame 钮触发（只读）。 */
  onOpenBlame: (file: string) => void
  /** 进入 Stash（S15 `eQukx`）：头部「更多」菜单里的 Stash 项触发。 */
  onOpenStash: () => void
  /** 进入合并冲突（S17 `ndlfb`）：冲突入口行触发（`conflictCount > 0` 才渲染该入口）。 */
  onOpenConflict: () => void
}

export interface SourceControlViewProps {
  /** 工作区根（非 git 仓库时仍渲染屏面，内容区给空态提示）。 */
  projectRoot: string | null
  /** 是否 git 仓库（`panelStatus.isRepo`；null = 还在加载/不可达）。 */
  isRepo: boolean | null
  /** HEAD 是否已诞生（空仓库 = false；此时取消暂存/放弃改动禁用）。 */
  headExists: boolean
  branch: string | null
  ahead: number
  behind: number
  stagedCount: number
  unstagedCount: number
  changes: ScmPartition
  commits: ScmCommitEntry[]
  /** 提交信息输入框受控值（由 `EditorColumn` 持有）。 */
  commitMessage: string
  /** 提交信息变化回调。 */
  onCommitMessageChange: (message: string) => void
  /** 写操作回调（暂存 / 取消暂存 / 提交 / 提交并推送 / 同步 / 刷新 / 放弃改动）。 */
  actions: SourceControlActions
  /** 写操作进行中（防重复点；可选）。 */
  busy?: boolean
  /** 合并冲突未解决文件数（`conflictStatus`；`> 0` 才渲染冲突入口行，可选）。 */
  conflictCount?: number
  /** 返回编辑器（头部 `arrow-left`；用户 2026-12-31 裁决用 `arrow-left`，与 S12–S17 统一）。 */
  onBack: () => void
}

/** 文件行：目录前缀浅色 + 文件名次级色 + 状态徽标；本阶段接上暂存/取消暂存/放弃改动三个行内钮。 */
function ScmFileRow({
  path,
  code,
  kind,
  headExists,
  actions,
  busy,
}: {
  path: string
  code: string
  kind: 'staged' | 'unstaged'
  headExists: boolean
  actions: SourceControlActions
  busy: boolean
}): React.ReactElement {
  const { dir, name } = splitPathParts(path)
  const badge = badgeForCode(code)
  const toneClass = ({
    add: css.scmBadgeAdd,
    modify: css.scmBadgeModify,
    delete: css.scmBadgeDelete,
    conflict: css.scmBadgeConflict,
  } as Record<ScmBadgeTone, string>)[badge.tone]
  const untracked = kind === 'unstaged' && code === '?'
  // 未跟踪文件不做「放弃改动」（保守默认 ①）；空仓库不做「取消暂存 / 放弃改动」（保守默认 ②）。
  const discardDisabled = busy || untracked || !headExists
  const discardTitle = untracked
    ? SCM_DISABLED_TITLES.discardUntracked
    : !headExists
      ? SCM_DISABLED_TITLES.discardEmptyRepo
      : '放弃改动'
  const toggleDisabled = busy || (kind === 'staged' && !headExists)
  const toggleTitle = kind === 'staged'
    ? (headExists ? '取消暂存' : SCM_DISABLED_TITLES.emptyRepoUnstage)
    : '暂存'
  return (
    <div
      className={css.scmFileRow}
      data-scm-row=""
      data-scm-file={path}
      title={path}
      onClick={(e) => {
        // 行内按钮自己处理点击，不触发行级暂存入口（防冒泡误触）。
        if ((e.target as HTMLElement).closest('button') !== null) return
        actions.onOpenLines(path, kind === 'staged')
      }}
    >
      <FileCode size={12} strokeWidth={1.8} className={css.scmFileIcon} />
      {dir !== '' && <span className={css.scmFileDir}>{dir}</span>}
      <span className={css.scmFileBase}>{name}</span>
      <div className={css.spacer} />
      {/* 行内操作钮：放弃改动（仅已跟踪、空仓库禁用）/ 暂存·取消暂存 / 逐行 Blame（S16 只读入口）/ 查看变更（仍 disabled，缺 diff 接口）。 */}
      <button
        type="button"
        className={css.scmRowBtn}
        disabled={discardDisabled}
        title={discardTitle}
        aria-label="放弃改动"
        data-scm-action="discard"
        onClick={() => { if (!discardDisabled) actions.onDiscard([path]) }}
      >
        <Undo2 size={12} strokeWidth={1.8} />
      </button>
      <button
        type="button"
        className={css.scmRowBtn}
        disabled={toggleDisabled}
        title={toggleTitle}
        aria-label={kind === 'staged' ? '取消暂存' : '暂存'}
        data-scm-action="toggle-stage"
        onClick={() => {
          if (toggleDisabled) return
          if (kind === 'staged') actions.onUnstage([path])
          else actions.onStage([path])
        }}
      >
        {kind === 'staged' ? <Minus size={12} strokeWidth={1.8} /> : <Plus size={12} strokeWidth={1.8} />}
      </button>
      <button
        type="button"
        className={css.scmRowBtn}
        title={`查看 Blame（逐行归因）：${path}`}
        aria-label="查看 Blame"
        data-scm-action="blame"
        onClick={() => { actions.onOpenBlame(path) }}
      >
        <FileUser size={12} strokeWidth={1.8} />
      </button>
      <button type="button" className={css.scmRowBtn} disabled title={SCM_DISABLED_TITLES.openDiff} aria-label="查看变更" data-scm-action="open-diff">
        <Eye size={12} strokeWidth={1.8} />
      </button>
      <span className={`${css.scmBadge} ${toneClass}`} data-scm-badge={badge.letter}>{badge.letter}</span>
    </div>
  )
}

/** 分区头：chevron + 标题 + 计数 + 右侧动作（已暂存 = minus 取消暂存全部；未暂存 = plus 暂存全部 / undo-2 放弃全部）。 */
function ScmSection({
  kind,
  title,
  count,
  headExists,
  sectionFiles,
  discardFiles,
  actions,
  busy,
  children,
}: {
  kind: 'staged' | 'unstaged'
  title: string
  count: number
  headExists: boolean
  /** 本分区全部文件路径（暂存全部 / 取消暂存全部用；未暂存区含未跟踪文件）。 */
  sectionFiles: readonly string[]
  /** 「放弃全部改动」可操作的文件路径（**排除未跟踪文件** —— 保守默认 ①）。 */
  discardFiles: readonly string[]
  actions: SourceControlActions
  busy: boolean
  children: React.ReactNode
}): React.ReactElement {
  const [open, setOpen] = useState(true)
  const unstageAllDisabled = busy || !headExists || sectionFiles.length === 0
  const stageAllDisabled = busy || sectionFiles.length === 0
  const discardAllDisabled = busy || !headExists || discardFiles.length === 0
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
          <button
            type="button"
            className={css.scmSectionAction}
            disabled={unstageAllDisabled}
            title={!headExists ? SCM_DISABLED_TITLES.emptyRepoUnstage : '取消暂存全部'}
            aria-label="取消暂存全部"
            data-scm-action="unstage-all"
            onClick={() => {
              if (unstageAllDisabled) return
              actions.onUnstage([...sectionFiles])
            }}
          >
            <Minus size={12} strokeWidth={1.8} />
          </button>
        ) : (
          <>
            <button
              type="button"
              className={css.scmSectionAction}
              disabled={stageAllDisabled}
              title="暂存全部"
              aria-label="暂存全部"
              data-scm-action="stage-all"
              onClick={() => {
                if (stageAllDisabled) return
                actions.onStage([...sectionFiles])
              }}
            >
              <Plus size={12} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className={css.scmSectionAction}
              disabled={discardAllDisabled}
              title={!headExists ? SCM_DISABLED_TITLES.discardEmptyRepo : '放弃全部改动（仅已跟踪文件）'}
              aria-label="放弃全部改动"
              data-scm-action="discard-all"
              onClick={() => {
                if (discardAllDisabled) return
                actions.onDiscard([...discardFiles])
              }}
            >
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
 * S8 源代码管理视图（826 全宽独占）。
 *
 * @param props - 见 {@link SourceControlViewProps}。
 */
export function SourceControlView({
  projectRoot,
  isRepo,
  headExists,
  branch,
  ahead,
  behind,
  stagedCount,
  unstagedCount,
  changes,
  commits,
  commitMessage,
  onCommitMessageChange,
  actions,
  busy = false,
  conflictCount = 0,
  onBack,
}: SourceControlViewProps): React.ReactElement {
  const repoMissing = projectRoot === null || isRepo === false
  const repoPending = !repoMissing && isRepo === null
  const commitDisabled = busy || commitMessage.trim() === ''
  const emptyMessage = commitMessage.trim() === ''
  const commitTitle = emptyMessage
    ? '请输入提交信息'
    : stagedCount === 0
      ? '暂存区为空（点提交会失败并提示）'
      : '提交已暂存内容'
  const commitPushTitle = emptyMessage
    ? '请输入提交信息'
    : stagedCount === 0
      ? '暂存区为空（点提交会失败并提示）'
      : SCM_DISABLED_TITLES.commitAndPush
  // 同步钮（分支 chip 的 ↑N ↓M）：无 HEAD（空仓库）或非仓库时无意义 ⇒ 禁用。
  const syncDisabled = busy || isRepo !== true || !headExists
  // 头部「更多」菜单展开态（S15 第九阶段接上：菜单项目前只有 Stash，后续阶段再补）。
  const [moreOpen, setMoreOpen] = useState(false)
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
        {/* 分支 chip `MRtpr`（h22 · 1px 描边 · `$glass-2` · r999 圆点口径）：分支名 + ↑N ↓M；
            分支名区是**进入 S13 分支管理**的入口（`MRtpr` = chip · 分支管理，需求单矛盾 #5），
            ↑N ↓M 是独立的同步按钮（先拉后推，`zAIgV`）—— 两个按钮并列不嵌套（避免嵌套点击歧义）。 */}
        <span className={css.scmBranchChip} data-scm-branch-chip="" title={SCM_DISABLED_TITLES.branch}>
          <button
            type="button"
            className={css.scmChipBranchBtn}
            disabled={branch === null || busy}
            title={branch === null ? '当前工作区不是 git 仓库' : '分支管理'}
            aria-label="分支管理"
            data-scm-action="branches"
            onClick={() => { if (branch !== null && !busy) actions.onOpenBranches() }}
          >
            <GitBranch size={11} strokeWidth={1.8} className={css.scmChipIcon} />
            <span className={css.scmChipName}>{branch ?? '未打开仓库'}</span>
          </button>
          {branch !== null && (
            <button
              type="button"
              className={css.scmChipSync}
              disabled={syncDisabled}
              title={SCM_DISABLED_TITLES.sync}
              aria-label="同步（先拉取再推送）"
              data-scm-action="sync"
              onClick={() => { if (!syncDisabled) actions.onSync() }}
            >
              <span className={css.scmChipArrow}><span aria-hidden>↑</span><span className={css.scmChipNum} data-scm-ahead="">{ahead}</span></span>
              <span className={css.scmChipArrow}><span aria-hidden>↓</span><span className={css.scmChipNum} data-scm-behind="">{behind}</span></span>
            </button>
          )}
        </span>
        <div className={css.spacer} />
        {/* 变更图谱 `m1tn8`（S12 屏，2026-12-31 第六阶段接入）：可点，进入 826 全宽变更图谱视图 */}
        <button
          type="button"
          className={css.scmGraphBtn}
          title={SCM_DISABLED_TITLES.history}
          data-scm-action="graph"
          onClick={actions.onOpenGraph}
        >
          <GitBranch size={12} strokeWidth={1.8} className={css.scmGraphIcon} />
          <span>变更图谱</span>
        </button>
        {/* 刷新 `NMd8P`：`fetch` + 重新读状态（fetch 只拉引用不动工作树） */}
        <button
          type="button"
          className={css.scmHeadBtn}
          disabled={busy || isRepo !== true}
          title={SCM_DISABLED_TITLES.refresh}
          aria-label="刷新"
          data-scm-action="refresh"
          onClick={() => { if (!busy && isRepo === true) actions.onRefresh() }}
        >
          <RefreshCw size={14} strokeWidth={1.8} />
        </button>
        {/* 更多 `w66wGx`（S15 第九阶段接上）：展开菜单，当前项 = Stash（进入 S15 屏） */}
        <span className={css.scmMoreWrap} data-scm-more-wrap="">
          <button
            type="button"
            className={css.scmHeadBtn}
            disabled={busy || isRepo !== true}
            title={SCM_DISABLED_TITLES.more}
            aria-label="更多操作"
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            data-scm-action="more"
            onClick={() => { if (!busy && isRepo === true) setMoreOpen(v => !v) }}
          >
            <Ellipsis size={14} strokeWidth={1.8} />
          </button>
          {moreOpen && (
            <div className={css.scmMoreMenu} role="menu" data-scm-more-menu="">
              <button
                type="button"
                role="menuitem"
                className={css.scmMoreItem}
                data-scm-more-action="stash"
                title="Stash 暂存区（列表 / 新建 / 应用 / 弹出 / 删除）"
                onClick={() => { setMoreOpen(false); actions.onOpenStash() }}
              >
                <Archive size={12} strokeWidth={1.8} />
                <span>Stash…</span>
              </button>
            </div>
          )}
        </span>
      </div>

      {repoMissing ? (
        <div className={css.scmEmpty} data-scm-empty="no-repo">
          {projectRoot === null ? '当前没有打开的工作区' : '当前工作区不是 git 仓库'}
        </div>
      ) : repoPending ? (
        <div className={css.scmEmpty} data-scm-empty="pending">正在读取 git 状态…</div>
      ) : (
        <div className={css.scmBody} data-scm-body="">
          {/* S17 合并冲突入口行（第十阶段 2026-12-31）：合并中有未解决冲突（`conflictCount > 0`）
              才渲染；点它进入 826 全宽合并冲突屏（返回后本行仍在 ⇒ 仍可再进，冲突现场不动）。 */}
          {conflictCount > 0 && (
            <button
              type="button"
              className={css.scmConflictEntry}
              data-scm-conflict-entry=""
              title="进入合并冲突屏（逐文件解决冲突 / 完成合并 / 放弃合并）"
              onClick={() => { actions.onOpenConflict() }}
            >
              <TriangleAlert size={12} strokeWidth={1.8} />
              <span>合并冲突 · {conflictCount} 个文件未解决</span>
              <span className={css.spacer} />
              <span className={css.scmConflictEntryGo}>解决冲突</span>
            </button>
          )}
          {/* 提交区 `NjFVd`：提交信息输入框 + 两个按钮 + 计数。提交 = `commitStaged`（只提交已暂存内容）；
              提交并推送 = `commitStaged` + `push`（同样只提交已暂存内容）。 */}
          <div className={css.scmCommitBox} data-scm-commit="">
            <div className={css.scmCommitMsg}>
              <input
                type="text"
                className={css.scmCommitInput}
                placeholder="输入提交信息"
                value={commitMessage}
                aria-label="提交信息"
                data-scm-commit-input=""
                onChange={e => { onCommitMessageChange(e.target.value) }}
              />
              <div className={css.scmCommitHint}>⌘↵ 提交 · ⇧⌘↵ 提交并推送</div>
            </div>
            <div className={css.scmCommitBtns}>
              <button
                type="button"
                className={css.scmCommitBtn}
                disabled={commitDisabled}
                title={commitTitle}
                data-scm-action="commit"
                onClick={() => { if (!commitDisabled) actions.onCommit(commitMessage) }}
              >
                <span className={css.scmCommitBtnLabel}>提交</span>
              </button>
              <button
                type="button"
                className={css.scmCommitPushBtn}
                disabled={commitDisabled}
                title={commitPushTitle}
                data-scm-action="commit-push"
                onClick={() => { if (!commitDisabled) actions.onCommitAndPush(commitMessage) }}
              >
                <span className={css.scmCommitBtnLabel}>提交并推送</span>
              </button>
              <div className={css.spacer} />
              <span className={css.scmCommitCount} data-scm-count="">已暂存 {stagedCount} · 未暂存 {unstagedCount}</span>
            </div>
          </div>

          {/* 已暂存 `KMTVG`（`yzM7Z` + 行） */}
          <ScmSection
            kind="staged"
            title="已暂存"
            count={stagedCount}
            headExists={headExists}
            sectionFiles={changes.staged.map(entry => entry.path)}
            discardFiles={[]}
            actions={actions}
            busy={busy}
          >
            {changes.staged.map(entry => (
              <ScmFileRow
                key={`staged:${entry.path}`}
                path={entry.path}
                code={entry.staged}
                kind="staged"
                headExists={headExists}
                actions={actions}
                busy={busy}
              />
            ))}
            {changes.staged.length === 0 && <div className={css.scmSectionEmpty} data-scm-section-empty="staged">已暂存区为空</div>}
          </ScmSection>

          {/* 未暂存 `B3Tn9`（`sj11Z` + 行） */}
          <ScmSection
            kind="unstaged"
            title="未暂存"
            count={unstagedCount}
            headExists={headExists}
            sectionFiles={changes.unstaged.map(entry => entry.path)}
            discardFiles={changes.unstaged.filter(entry => entry.unstaged !== '?').map(entry => entry.path)}
            actions={actions}
            busy={busy}
          >
            {changes.unstaged.map(entry => (
              <ScmFileRow
                key={`unstaged:${entry.path}`}
                path={entry.path}
                code={entry.unstaged}
                kind="unstaged"
                headExists={headExists}
                actions={actions}
                busy={busy}
              />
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
              <button
                type="button"
                className={css.scmSectionAction}
                title={SCM_DISABLED_TITLES.history}
                aria-label="变更图谱"
                data-scm-action="history"
                onClick={actions.onOpenGraph}
              >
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
