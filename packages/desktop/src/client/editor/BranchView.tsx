/**
 * S13「分支管理」视图（`编辑器.pen` `mVjgJ` / `AeuVr`，2026-12-31 稿面）。
 *
 * ## 规格（自 `.pen` `mVjgJ` 的 826 面板实读）
 *
 * - 826 全宽独占（与 S8/S14 同一套覆盖层口径），外层 `$glass-1`，vertical。
 * - 头 `VKOza`：h36 · bottom 1px `$glass-border` · gap 8 · pad[0,12]；
 *   首钮 `DVZDk` 26×26 `arrow-left` 14×14（返回源代码管理）；标题 `W06Qn`「分支管理」
 *   Inter 12.5 / 600 `$label-primary`；分支统计 chip `ZU3Dh` h22 · 1px `$glass-border` ·
 *   `$glass-2` · gap 5 · pad[0,8] · `git-branch` 11 + Inter 11 `$label-secondary`
 *   （稿面 r999，本项目按 r0 —— visual-tokens 守门只允许 2 处 999px）；
 *   右端刷新 `l87Xz` / 更多 `nzFtQ` 各 26×26。
 * - toolbar `nnixR`：h46 · gap 8 · pad[8,12]；搜索框 `SsLHi`（h28 · 1px 边框 ·
 *   `$bg-deep` · `search` 12 + 占位「搜索分支 / 远程 / 提交…」· Inter 11.5）；
 *   新建分支 `Xywkl`（h28 · `$brand-primary` · `plus` 12 + Inter 11/600 · 本阶段禁用）。
 * - body `a0MMc`：pad 12 · gap 18：
 *   - `当前分支` `F5qcc`（Inter 11/600 `$label-tertiary`）+ 卡片 `iJEZ5`
 *     （1px 边框 · `$glass-2` · pad 12 · gap 10）：`git-branch` 16 + 分支名
 *     Inter 13/700 + 「当前」徽标（`$accent-tint` · pad[0,6] · Inter 10.5/600
 *     `$brand-accent`）+ meta（「origin/main · 领先 1 个提交 · 落后 0」Inter 11
 *     `$label-tertiary`）；右端 获取 / 拉取 / 推送 三钮（h28 · pad[0,9]）。
 *   - `本地分支 · N`：容器 1px 边框 · `$glass-1`；每行 h48 · bottom 1px ·
 *     pad[0,12] · gap 10：`git-branch` 13 + 名称（JetBrains Mono 11.5/600 +
 *     meta「a91f3c2 · 3 分钟前」Inter 11 `$label-tertiary`）+ 当前徽标 / 「切换」按钮
 *     （h28 · 1px · `$glass-1` · pad[0,9] · `arrow-right-down` 12）。
 *   - `远程分支 · N`：同容器口径；远程行 meta「shortHash · 相对时间」+「检出」按钮
 *     （`arrow-left-to-line` 12）。
 *   - 底部提示 `BINl6`：「切换分支前会先处理未提交改动；新建分支默认从当前 HEAD 创建。」
 *
 * ## 本阶段范围与安全保护
 *
 * - 点分支行的「切换」⇒ `actions.onSwitch(branch, false)`（本地）/ 远程行「检出」⇒
 *   `actions.onSwitch(name, true)`；**写操作由 `EditorColumn` 注入**（组件不直接发请求）。
 * - **有未提交改动时拒绝切换**（host `switchBranchSafe` 的硬保护）：本组件只把 host
 *   的 `error` 原样展示（顶部 `data-scm-switch-error` 条 + 行内），**不自动 stash、
 *   不自动丢弃，也不提供任何跳过检查的开关**。
 * - 新建分支（`Xywkl`）与「更多」（`nzFtQ`）本阶段不做 ⇒ disabled + `title` 说明缺口。
 * - 获取 / 拉取 / 推送复用 S8 已验穿的 `onFetch` / `onPull` / `onPush`（不新造接口）。
 *
 * CSS 全部走 `EditorColumn.module.css` 的 `.branch*` 类，全部 `border-radius: 0`。
 * @module corum-desktop/client/editor/BranchView
 */

import { useMemo, useState } from 'react'
import { ArrowLeft, ArrowLeftToLine, ArrowDownRight, CircleAlert, Ellipsis, GitBranch, Plus, RefreshCw, Search } from 'lucide-react'
import css from './EditorColumn.module.css'
import type { BranchOverview } from './git-status.ts'

/** S13 屏的停用钮文案（与 S8 `SCM_DISABLED_TITLES` 同一约定）。 */
export const BRANCH_DISABLED_TITLES = {
  create: '新建分支尚未接入（缺 createBranch 接口）',
  more: '更多操作尚未接入（缺新建 / 删除 / 重命名分支接口）',
} as const

/** 分支屏的写操作回调（由 `EditorColumn` 注入，组件本身不直接发请求，便于单测）。 */
export interface BranchActions {
  /** 切换分支：`remote=true` = 按远程跟踪分支检出（`git switch --track`）。 */
  onSwitch: (branch: string, remote: boolean) => void
  /** 获取（`git fetch`）。 */
  onFetch: () => void
  /** 拉取（`git pull --no-rebase`）。 */
  onPull: () => void
  /** 推送（`git push`，不强推）。 */
  onPush: () => void
  /** 重新读取分支总览。 */
  onRefresh: () => void
}

export interface BranchViewProps {
  /** 仓库根（`null` = 没有打开的工作区）。 */
  projectRoot: string | null
  /** 分支总览（`null` = 还在加载；`isRepo=false` 时给空态）。 */
  overview: BranchOverview | null
  /** 写操作进行中（防重复点）。 */
  busy?: boolean
  /** 上一次切换失败的明确错误文案（`null` = 无错误）；成功切换后由 `EditorColumn` 清空。 */
  switchError: string | null
  /** 当前正在切的分支名（用于行内禁用 / 文案；`null` = 无进行中的切换）。 */
  switching: string | null
  actions: BranchActions
  /** 返回源代码管理（头部 `arrow-left`）。 */
  onBack: () => void
}

/**
 * 本地上游读数文案：`领先 N 个提交 · 落后 M`（与稿面 `k72N1d` 一致）。
 * 无上游时给「未配置上游分支」。
 * @param upstream - 上游短名（如 `origin/main`）。
 * @param ahead - 领先提交数。
 * @param behind - 落后提交数。
 */
function formatUpstreamMeta(upstream: string | null, ahead: number, behind: number): string {
  if (upstream === null) return '未配置上游分支'
  return `${upstream} · 领先 ${ahead} 个提交 · 落后 ${behind}`
}

/** 本地分支行的 meta：`shortHash · 相对时间` + 有上游时追加 `· ↑N ↓M`（稿面 `X4hrQ4`）。 */
function formatLocalMeta(branch: BranchOverview['local'][number]): string {
  const parts: string[] = []
  if (branch.shortHash !== '') parts.push(branch.shortHash)
  if (branch.lastCommitRelative !== '') parts.push(branch.lastCommitRelative)
  if (branch.upstream !== null) parts.push(`↑${branch.ahead} ↓${branch.behind}`)
  return parts.join(' · ')
}

/** 远程分支行的 meta：`shortHash · 相对时间`（稿面 `tVPEo`）。 */
function formatRemoteMeta(branch: BranchOverview['remote'][number]): string {
  const parts: string[] = []
  if (branch.shortHash !== '') parts.push(branch.shortHash)
  if (branch.lastCommitRelative !== '') parts.push(branch.lastCommitRelative)
  return parts.join(' · ')
}

/**
 * S13「分支管理」视图（826 全宽独占）。
 * @param props - 见 {@link BranchViewProps}。
 */
export function BranchView({
  projectRoot,
  overview,
  busy = false,
  switchError,
  switching,
  actions,
  onBack,
}: BranchViewProps): React.ReactElement {
  /** 搜索框受控值（本地过滤：名字 / 短 hash 子串）。 */
  const [query, setQuery] = useState('')
  const current = overview?.current ?? ''
  const local = overview?.local ?? []
  const remote = overview?.remote ?? []
  const currentBranch = useMemo(() => local.find(b => b.current === true) ?? null, [local])
  const currentUpstream = overview?.upstream ?? currentBranch?.upstream ?? null
  const currentAhead = overview?.ahead ?? currentBranch?.ahead ?? 0
  const currentBehind = overview?.behind ?? currentBranch?.behind ?? 0
  const needle = query.trim().toLowerCase()
  const matches = (name: string, hash: string): boolean =>
    needle === '' || name.toLowerCase().includes(needle) || hash.toLowerCase().includes(needle)
  // 当前分支永远排最上（稿面 `mVjgJ` 的 `KIdsd`：main 在当前标识下排第一），其余按下标序（`for-each-ref` 输出）。
  const sortCurrentFirst = (list: readonly BranchOverview['local'][number][]): BranchOverview['local'] =>
    [...list].sort((a, b) => Number(b.current) - Number(a.current))
  const localShown = sortCurrentFirst(local.filter(b => matches(b.name, b.shortHash)))
  const remoteShown = remote.filter(b => matches(b.name, b.shortHash))
  const repoMissing = projectRoot === null || overview?.isRepo === false
  const pending = overview === null && projectRoot !== null
  const headExists = overview?.headExists === true
  const canSwitch = !busy && switching === null && overview !== null && overview.isRepo && headExists
  const remoteOpDisabled = busy || overview === null || overview.isRepo !== true || !headExists

  return (
    <div className={css.branchView} data-branch-view="" data-branch-repo={repoMissing ? 'no' : overview === null ? 'pending' : 'yes'}>
      {/* 头 `VKOza`：h36 · bottom 1px `$glass-border` · gap 8 · pad[0,12]。 */}
      <div className={css.scmHead} data-branch-head="">
        <button
          type="button"
          className={css.scmHeadBtn}
          aria-label="返回源代码管理"
          title="返回源代码管理"
          data-branch-back=""
          onClick={onBack}
        >
          <ArrowLeft size={14} strokeWidth={1.8} />
        </button>
        <span className={css.scmHeadTitle}>分支管理</span>
        {/* 分支统计 chip `ZU3Dh`：h22 · 1px · `$glass-2` · gap 5 · pad[0,8]。 */}
        <span className={css.branchStatChip} data-branch-stat="" title="本地分支数 · 远程分支数">
          <GitBranch size={11} strokeWidth={1.8} className={css.scmChipIcon} />
          <span className={css.branchStatText} data-branch-stat-text="">{local.length} 个本地 · {remote.length} 个远程</span>
        </span>
        <div className={css.spacer} />
        <button
          type="button"
          className={css.scmHeadBtn}
          disabled={busy || overview === null || overview.isRepo !== true}
          title="刷新分支列表"
          aria-label="刷新"
          data-branch-action="refresh"
          onClick={() => { if (!busy && overview !== null && overview.isRepo) actions.onRefresh() }}
        >
          <RefreshCw size={14} strokeWidth={1.8} />
        </button>
        <button type="button" className={css.scmHeadBtn} disabled title={BRANCH_DISABLED_TITLES.more} aria-label="更多操作" data-branch-action="more">
          <Ellipsis size={14} strokeWidth={1.8} />
        </button>
      </div>

      {/* toolbar `nnixR`：h46 · gap 8 · pad[8,12]。 */}
      <div className={css.branchToolbar} data-branch-toolbar="">
        <div className={css.branchSearch}>
          <Search size={12} strokeWidth={1.8} className={css.branchSearchIcon} />
          <input
            type="text"
            className={css.branchSearchInput}
            placeholder="搜索分支 / 远程 / 提交…"
            aria-label="搜索分支"
            value={query}
            data-branch-search=""
            onChange={e => { setQuery(e.target.value) }}
          />
        </div>
        <button
          type="button"
          className={css.branchNewBtn}
          disabled
          title={BRANCH_DISABLED_TITLES.create}
          aria-label="新建分支"
          data-branch-action="create"
        >
          <Plus size={12} strokeWidth={1.8} />
          <span className={css.branchBtnLabel}>新建分支</span>
        </button>
      </div>

      {repoMissing ? (
        <div className={css.scmEmpty} data-branch-empty="no-repo">
          {projectRoot === null ? '当前没有打开的工作区' : '当前工作区不是 git 仓库'}
        </div>
      ) : pending ? (
        <div className={css.scmEmpty} data-branch-empty="pending">正在读取分支…</div>
      ) : (
        <div className={css.branchBody} data-branch-body="">
          {/* 切换失败 ⇒ 明确提示（不静默；成功切换时由 EditorColumn 清空）。 */}
          {switchError !== null && (
            <div className={css.branchError} data-branch-switch-error="" role="alert">
              <CircleAlert size={12} strokeWidth={1.8} className={css.branchErrorIcon} />
              <span className={css.branchErrorText}>{switchError}</span>
            </div>
          )}

          {/* 当前分支 `T2tiJn`：section `F5qcc` + 卡片 `iJEZ5`。 */}
          <div className={css.branchGroup} data-branch-group="current">
            <span className={css.branchSectionTitle}>当前分支</span>
            {current !== '' ? (
              <div className={css.branchCurrentCard} data-branch-current={current}>
                <GitBranch size={16} strokeWidth={1.8} className={css.branchIconImg} />
                <div className={css.branchCol}>
                  <div className={css.branchLine}>
                    <span className={css.branchNameStrong} data-branch-current-name="">{current}</span>
                    <span className={css.branchNowBadge} data-branch-current-badge="">当前</span>
                  </div>
                  <span className={css.branchMeta} data-branch-current-meta="">{formatUpstreamMeta(currentUpstream, currentAhead, currentBehind)}</span>
                </div>
                <div className={css.spacer} />
                <button
                  type="button"
                  className={css.branchGhostBtn}
                  disabled={remoteOpDisabled}
                  title="获取（git fetch）"
                  data-branch-action="fetch"
                  onClick={() => { if (!remoteOpDisabled) actions.onFetch() }}
                >
                  <RefreshCw size={12} strokeWidth={1.8} />
                  <span className={css.branchBtnLabel}>获取</span>
                </button>
                <button
                  type="button"
                  className={css.branchGhostBtn}
                  disabled={remoteOpDisabled}
                  title="拉取（git pull --no-rebase）"
                  data-branch-action="pull"
                  onClick={() => { if (!remoteOpDisabled) actions.onPull() }}
                >
                  <span className={css.branchBtnLabel}>拉取</span>
                </button>
                <button
                  type="button"
                  className={currentAhead > 0 ? css.branchPushBtn : css.branchGhostBtn}
                  disabled={remoteOpDisabled}
                  title="推送（git push，不强推）"
                  data-branch-action="push"
                  onClick={() => { if (!remoteOpDisabled) actions.onPush() }}
                >
                  <span className={css.branchBtnLabel}>{currentAhead > 0 ? `推送 ${currentAhead}` : '推送'}</span>
                </button>
              </div>
            ) : (
              <div className={css.branchEmptyCard} data-branch-current-empty="">还没有提交（空仓库），尚无当前分支</div>
            )}
          </div>

          {/* 本地分支 `lRlWK`：section `wtU2z` + 容器 `KIdsd`。 */}
          <div className={css.branchGroup} data-branch-group="local">
            <span className={css.branchSectionTitle} data-branch-local-count="">本地分支 · {local.length}</span>
            <div className={css.branchList} data-branch-list="local">
              {localShown.map(branch => (
                <div
                  key={`local:${branch.name}`}
                  className={css.branchRow}
                  data-branch-row={branch.name}
                  data-branch-side="local"
                  data-branch-is-current={branch.current ? 'true' : undefined}
                  title={branch.name}
                >
                  <GitBranch size={13} strokeWidth={1.8} className={branch.current ? css.branchIconImg : css.branchIconViolet} />
                  <div className={css.branchCol}>
                    <span className={css.branchNameMono}>{branch.name}</span>
                    <span className={css.branchMeta}>{formatLocalMeta(branch)}</span>
                  </div>
                  <div className={css.spacer} />
                  {branch.current ? (
                    <span className={css.branchNowBadge} data-branch-badge={branch.name}>当前</span>
                  ) : (
                    <button
                      type="button"
                      className={css.branchGhostBtn}
                      disabled={!canSwitch}
                      title={`切换到 ${branch.name}`}
                      aria-label={`切换到 ${branch.name}`}
                      data-branch-action="switch"
                      data-branch-target={branch.name}
                      onClick={() => { if (canSwitch) actions.onSwitch(branch.name, false) }}
                    >
                      <ArrowDownRight size={12} strokeWidth={1.8} className={css.branchBtnLabel} />
                      <span className={css.branchBtnLabel}>{switching === branch.name ? '切换中…' : '切换'}</span>
                    </button>
                  )}
                </div>
              ))}
              {localShown.length === 0 && (
                <div className={css.branchListEmpty} data-branch-empty="local">
                  {local.length === 0 ? '还没有本地分支' : '没有匹配的分支'}
                </div>
              )}
            </div>
          </div>

          {/* 远程分支 `f4GJL`：section `R59M1` + 容器 `Gg73x`。 */}
          <div className={css.branchGroup} data-branch-group="remote">
            <span className={css.branchSectionTitle} data-branch-remote-count="">远程分支 · {remote.length}</span>
            <div className={css.branchList} data-branch-list="remote">
              {remoteShown.map(branch => (
                <div
                  key={`remote:${branch.name}`}
                  className={css.branchRow}
                  data-branch-row={branch.name}
                  data-branch-side="remote"
                  title={branch.name}
                >
                  <GitBranch size={13} strokeWidth={1.8} className={css.branchIconTertiary} />
                  <div className={css.branchCol}>
                    <span className={css.branchNameMono}>{branch.name}</span>
                    <span className={css.branchMeta}>{formatRemoteMeta(branch)}</span>
                  </div>
                  <div className={css.spacer} />
                  <button
                    type="button"
                    className={css.branchGhostBtn}
                    disabled={!canSwitch}
                    title={`检出远程分支 ${branch.name}（git switch --track）`}
                    aria-label={`检出 ${branch.name}`}
                    data-branch-action="checkout"
                    data-branch-target={branch.name}
                    onClick={() => { if (canSwitch) actions.onSwitch(branch.name, true) }}
                  >
                    <ArrowLeftToLine size={12} strokeWidth={1.8} className={css.branchBtnLabel} />
                    <span className={css.branchBtnLabel}>{switching === branch.name ? '检出中…' : '检出'}</span>
                  </button>
                </div>
              ))}
              {remoteShown.length === 0 && (
                <div className={css.branchListEmpty} data-branch-empty="remote">
                  {remote.length === 0 ? '没有远程分支（未配置远程或尚未抓取）' : '没有匹配的分支'}
                </div>
              )}
            </div>
          </div>

          {/* 底部提示 `BINl6`：h30 · pad[0,12] · Inter 11 `$label-tertiary`。 */}
          <div className={css.branchHint} data-branch-hint="">
            切换分支前会先处理未提交改动；新建分支默认从当前 HEAD 创建。
          </div>
        </div>
      )}
    </div>
  )
}
