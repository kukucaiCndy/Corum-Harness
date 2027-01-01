/**
 * S17「合并冲突」视图（`编辑器.pen` `ndlfb` → `V9VXkT`，2026-12-31 稿面）。
 *
 * ## 规格（自 `.pen` `ndlfb` 逐节点核对）
 *
 * - 826 全宽独占覆盖层（与 S8 / S12–S16 / S18 同一套绝对定位口径）；外层 `$bg-deep`、
 *   vertical、clip。
 * - 头 `YQWAK`：h36 · bottom 1px `$glass-border` · `$glass-1` · gap 8 · pad[0,12]：
 *   `arrow-left` 返回源代码管理 26×26（14×14）；标题「合并冲突」Inter 12.5/600
 *   `$label-primary`；芯片 `VtcQ5` h22 · 1px `$glass-border` · `$glass-2` · gap 5 ·
 *   pad[0,8]（稿面 r999 → 本项目一律 r0）：`git-merge` 11 `$state-warn` +
 *   `main ← origin/main` Inter 11 `$label-secondary`；右端刷新 / 更多 各 26×26。
 * - 横幅 `P45IC`：h44 · bottom 1px `$glass-border` · `#F0B25C1F` · gap 8 · pad[0,12]：
 *   `triangle-alert` 14 `$state-warn` + 文案 Inter 11.5 `$label-secondary`
 *   （`合并 origin/main 到 main 时有 2 个冲突文件，解决后才能提交。`）+ 「全部用当前」/
 *   「全部用传入」两钮 h28（⚠️ 本实现**禁用**这两个批量按钮：安全硬要求「逐文件、显式
 *   选择」，不做任何批量覆盖）。
 * - 文件列表 `qwXMK`：行 h36 · bottom 1px `$glass-border` · gap 8 · pad[0,12]；选中行
 *   `$glass-3`、未选中透明；`atom`（tsx）/ `palette`（css）/ `file-code`（其它）13 +
 *   目录前缀 Inter 11 `$label-tertiary` + 文件名 Inter 12（选中 600 `$label-primary`）
 *   + 徽标 `1 个冲突`（h20 · pad[0,7] · Inter 10.5/600）+ `chevron-right` 11。
 * - 对比标题 `dzNx1`：h30 · bottom 1px `$glass-border` · `$glass-2` · gap 8 · pad[0,12]：
 *   `冲突 1 / 1 · 行 12`（Inter 11/600 `$label-primary`）+ 右端 `当前 ↔ 传入`（10.5）。
 * - 对比区 `KgS7e`：gap 12 · pad[10,12]；两栏（当前 / 传入）各 fill · 1px `$glass-border` ·
 *   `$glass-1`：side-head h28（当前 `#FF7B6E1F` 底 / `$state-error` 文字；传入
 *   `#5FD3A61F` 底 / `$state-success` 文字）+ 逐行 h22 · gap 8 · pad[0,8]：行号 18 宽
 *   JetBrains Mono 10.5 `$label-dimmed` 右对齐 + 代码 Mono 11 `$label-primary`；
 *   **差异行**按稿面 `#FF7B6E1F` 高亮（`changedLineFlags` 的 LCS 结果，不用假数据）。
 * - 动作条 `LcLD9`：h48 · top 1px `$glass-border` · `$glass-1` · gap 10 · pad[0,12]：
 *   采用当前（h28 · 1px `$glass-border` · `$glass-1`）／采用传入（h28 · 1px
 *   `$brand-border-30` · `$accent-tint` · 600 `$brand-accent`）／两者保留（h28）／
 *   spacer／手动编辑（H28）／标记已解决（h28 · `$brand-primary` · `check` 12 +
 *   11/600 `$label-on-brand`）。
 * - 提示 `LpJgf`：pad[10,12] · Inter 11 `$label-tertiary`（稿面原文）+ 合并级两钮
 *   （放弃合并 = 危险 · 完成合并 = 主按钮；未全部解决时 disabled）。
 * - 全部 CSS `border-radius: 0`（visual-tokens 守门只允许全文件 2 处 999px，已用在别处）。
 *
 * ## 安全（硬要求）
 *
 * 本组件**不自动解决任何冲突**，也不直接发请求（数据与回调由 `EditorColumn` 注入，便于
 * 单测）：采用当前 / 采用传入 / 两者保留 / 标记已解决 四个钮都只调 `actions.onRequestResolve`，
 * 由 `EditorColumn` 弹统一 `ConfirmDialog`（danger，明确写「将丢弃另一侧的改动」）后才
 * 调 host `gitCore/resolveConflictFile`；「放弃合并」调 `actions.onRequestAbort`（同样二次
 * 确认）；取消一律不发请求。批量「全部用当前 / 全部用传入」**禁用**（逐文件显式选择）。
 *
 * @module corum-desktop/client/editor/MergeConflictView
 */

import { useEffect, useMemo, useState } from 'react'
import { ArrowLeft, ArrowRight, Atom, Check, ChevronRight, Ellipsis, FileCode, GitBranch, GitMerge, Palette, RefreshCw, TriangleAlert } from 'lucide-react'
import css from './EditorColumn.module.css'
import { splitPathParts } from './source-control-model.ts'
import {
  canFinishMerge,
  changedLineFlags,
  conflictBannerText,
  conflictChipText,
  conflictFileBadge,
  conflictFileIconKind,
  conflictHeadText,
  finishMergeDisabledReason,
  mergeBothContent,
  sideLines,
  type ConflictFileEntry,
  type ConflictResolveKind,
  type ConflictStatusData,
} from './merge-conflict.ts'

/** 合并冲突屏的钮 title（停用原因 / 危险动作说明）。 */
export const MERGE_CONFLICT_DISABLED_TITLES = {
  more: '更多操作尚未接入（合并冲突本屏只做逐文件解决 / 完成合并 / 放弃合并）',
  bulkOurs: '批量覆盖已禁用：请逐文件选择「采用当前」（安全要求：逐文件、显式选择，不批量覆盖）',
  bulkTheirs: '批量覆盖已禁用：请逐文件选择「采用传入」（安全要求：逐文件、显式选择，不批量覆盖）',
  refresh: '刷新冲突状态',
  back: '返回源代码管理',
  ours: '采用当前（HEAD）版本：将丢弃另一侧（传入）的改动',
  theirs: '采用传入版本：将丢弃另一侧（当前）的改动',
  both: '两者保留：把当前与传入内容都写入该文件（将丢弃冲突标记）',
  manual: '手动编辑：在下方编辑框里写解决结果',
  resolved: '标记已解决：把编辑框里的内容写入该文件并标记已解决（将丢弃两侧的冲突标记）',
  abort: '放弃合并：会丢弃已做的冲突解决工作，工作区回到合并前',
  finish: '完成合并（所有冲突解决后生成合并提交）',
  base: '查看共同祖先（base）内容',
} as const

/** 视图内的回调集合（由 `EditorColumn` 注入；组件本身不直接发请求，便于单测注入假实现）。 */
export interface MergeConflictActions {
  /** 请求解决单个文件（**由 `EditorColumn` 弹二次确认**；取消不发请求）。 */
  onRequestResolve: (file: string, kind: ConflictResolveKind, content?: string) => void
  /** 完成合并（所有冲突已解决时可用）。 */
  onFinish: () => void
  /** 请求放弃合并（**由 `EditorColumn` 弹二次确认**；取消不发请求）。 */
  onRequestAbort: () => void
  /** 只读刷新冲突状态。 */
  onRefresh: () => void
}

export interface MergeConflictViewProps {
  /** 冲突状态（`null` = 尚未拉到）。 */
  data: ConflictStatusData | null
  /** 正在加载（首次 / 刷新）。 */
  loading?: boolean
  /** 上一次写操作的明确错误文案（解决失败 / 完成合并被拒 / 放弃合并失败）。 */
  error: string | null
  /** 写操作进行中（防重复点）。 */
  busy?: boolean
  /** 视图内回调。 */
  actions: MergeConflictActions
  /** 返回源代码管理（头部 `arrow-left`；不丢冲突现场，返回后仍可再进本屏）。 */
  onBack: () => void
}

/** 文件行图标（稿面 `atom` / `palette` / 其它 `file-code`）。 */
function ConflictFileIcon({ path }: { path: string }): React.ReactElement {
  const kind = conflictFileIconKind(path)
  if (kind === 'react') return <Atom size={13} strokeWidth={1.8} className={css.mConflictFileIconReact} />
  if (kind === 'style') return <Palette size={13} strokeWidth={1.8} className={css.mConflictFileIconStyle} />
  return <FileCode size={13} strokeWidth={1.8} className={css.mConflictFileIconPlain} />
}

/** 单侧代码行（行号 18 宽右对齐 + 代码；差异行高亮）。 */
function ConflictSideLines({
  lines,
  flags,
}: {
  lines: readonly string[]
  flags: readonly boolean[]
}): React.ReactElement {
  if (lines.length === 0) {
    return <div className={css.mConflictLineEmpty} data-conflict-side-empty="">（该侧没有这个文件）</div>
  }
  return (
    <>
      {lines.map((line, i) => (
        <div
          key={i}
          className={css.mConflictLine}
          data-conflict-line={i + 1}
          data-conflict-line-diff={flags[i] === true ? 'true' : undefined}
        >
          <span className={css.mConflictLineNo}>{i + 1}</span>
          <span className={css.mConflictLineCode}>{line === '' ? ' ' : line}</span>
        </div>
      ))}
    </>
  )
}

/** S17 合并冲突视图。 */
export function MergeConflictView({
  data,
  loading = false,
  error,
  busy = false,
  actions,
  onBack,
}: MergeConflictViewProps): React.ReactElement {
  const files = data?.files ?? []
  const mergeInProgress = data?.mergeInProgress === true
  const branch = data?.branch ?? ''
  const incoming = data?.incoming ?? ''
  const mergeHead = data?.mergeHead ?? ''
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [showBase, setShowBase] = useState(false)
  const [manualOpen, setManualOpen] = useState(false)
  const [manualText, setManualText] = useState('')
  const selected: ConflictFileEntry | undefined = files.find(f => f.path === selectedPath) ?? files[0]
  const selectedIndex = selected === undefined ? 0 : files.findIndex(f => f.path === selected.path) + 1
  // 列表变了（解决掉一个 / 刷新）后把选中项收敛到第一个冲突文件（没有则 null）。
  useEffect(() => {
    if (files.length === 0) {
      if (selectedPath !== null) setSelectedPath(null)
      return
    }
    if (selectedPath === null || !files.some(f => f.path === selectedPath)) {
      setSelectedPath(files[0]!.path)
    }
  }, [files, selectedPath])
  // 切换选中文件时，手动编辑框重置为该文件当前工作区内容（含冲突标记，由用户自己改）。
  useEffect(() => {
    if (!manualOpen || selected === undefined) return
    setManualText(selected.worktree)
    // 只在「选中文件变化」时重置；手动打字不应被覆盖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [manualOpen, selected?.path])
  const oursLines = useMemo(() => sideLines(selected?.ours.text ?? ''), [selected?.ours.text])
  const theirsLines = useMemo(() => sideLines(selected?.theirs.text ?? ''), [selected?.theirs.text])
  const baseLines = useMemo(() => sideLines(selected?.base.text ?? ''), [selected?.base.text])
  const diffFlags = useMemo(() => changedLineFlags(oursLines, theirsLines), [oursLines, theirsLines])
  const dataError = data !== null && data.success === false
    ? (data.error ?? '读取冲突状态失败')
    : null
  const errorText = error ?? dataError
  const bannerCount = files.length
  const finishDisabled = busy || !canFinishMerge(data)
  const finishReason = finishMergeDisabledReason(data, busy) || MERGE_CONFLICT_DISABLED_TITLES.finish
  const abortDisabled = busy || data === null || !mergeInProgress
  const resolveDisabled = busy || selected === undefined
  // 「标记已解决」= 把手动编辑框的内容写入该文件并 `git add`（必须先在「手动编辑」里打开编辑框）。
  const markResolvedDisabled = resolveDisabled || !manualOpen

  return (
    <div className={css.mConflictView} data-conflict-view="">
      {/* 头 `YQWAK`：arrow-left 返回源代码管理 + 标题 合并冲突 + 芯片 main ← origin/main + 刷新 / 更多 */}
      <div className={css.mConflictHead} data-conflict-head="">
        <button
          type="button"
          className={`${css.mConflictHeadBtn} ${css.mConflictHeadBack}`}
          aria-label="返回源代码管理"
          title={MERGE_CONFLICT_DISABLED_TITLES.back}
          data-conflict-back=""
          onClick={onBack}
        >
          <ArrowLeft size={14} strokeWidth={1.8} />
        </button>
        <span className={css.mConflictTitle}>合并冲突</span>
        <span className={css.mConflictChip} data-conflict-chip="" title={conflictChipText(branch, incoming, mergeHead)}>
          <span className={css.mConflictChipIcon}><GitMerge size={11} strokeWidth={1.8} /></span>
          <span className={css.mConflictChipText} data-conflict-chip-text="">{conflictChipText(branch, incoming, mergeHead)}</span>
        </span>
        <span className={css.spacer} />
        <button
          type="button"
          className={css.mConflictHeadBtn}
          aria-label="刷新冲突状态"
          title={MERGE_CONFLICT_DISABLED_TITLES.refresh}
          data-conflict-refresh=""
          onClick={actions.onRefresh}
        >
          <RefreshCw size={14} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className={css.mConflictHeadBtn}
          disabled
          title={MERGE_CONFLICT_DISABLED_TITLES.more}
          aria-label="更多"
          data-conflict-more=""
        >
          <Ellipsis size={14} strokeWidth={1.8} />
        </button>
      </div>
      {/* 横幅 `P45IC`：冲突提示 + 批量钮（**禁用**：安全要求逐文件显式选择） */}
      {mergeInProgress && bannerCount > 0 && (
        <div className={css.mConflictBanner} data-conflict-banner="">
          <span className={css.mConflictBannerIcon}><TriangleAlert size={14} strokeWidth={1.8} /></span>
          <span className={css.mConflictBannerText} data-conflict-banner-text="">
            {conflictBannerText(branch, incoming, mergeHead, bannerCount)}
          </span>
          <button
            type="button"
            className={css.mConflictBannerBtn}
            disabled
            title={MERGE_CONFLICT_DISABLED_TITLES.bulkOurs}
            data-conflict-bulk="ours"
          >全部用当前</button>
          <button
            type="button"
            className={css.mConflictBannerBtn}
            disabled
            title={MERGE_CONFLICT_DISABLED_TITLES.bulkTheirs}
            data-conflict-bulk="theirs"
          >全部用传入</button>
        </div>
      )}
      {/* 错误条（解决失败 / 完成合并被拒 / 放弃合并失败；文案来自 host，不静默） */}
      {errorText !== null && (
        <div className={css.mConflictError} data-conflict-error="" role="alert">{errorText}</div>
      )}
      {/* 冲突文件列表 `qwXMK` */}
      {files.length > 0 && (
        <div className={css.mConflictFiles} data-conflict-files="">
          {files.map((file) => {
            const { dir, name } = splitPathParts(file.path)
            const isSelected = selected !== undefined && selected.path === file.path
            return (
              <button
                key={file.path}
                type="button"
                className={isSelected ? `${css.mConflictFileRow} ${css.mConflictFileRowSelected}` : css.mConflictFileRow}
                data-conflict-file={file.path}
                data-conflict-file-selected={isSelected ? 'true' : undefined}
                title={file.path}
                onClick={() => { setSelectedPath(file.path); setManualOpen(false) }}
              >
                <ConflictFileIcon path={file.path} />
                {dir !== '' && <span className={css.mConflictFileDir}>{dir}</span>}
                <span className={css.mConflictFileName}>{name}</span>
                <span className={css.spacer} />
                <span className={css.mConflictFileBadge} data-conflict-file-badge={file.path}>
                  {conflictFileBadge(file.conflictCount)}
                </span>
                <ChevronRight size={11} strokeWidth={1.8} className={css.mConflictFileChev} />
              </button>
            )
          })}
        </div>
      )}
      {/* 内容区：无冲突 / 读取中 / 非仓库 / 或选中文件的对比 */}
      {data === null && (
        <div className={css.mConflictEmpty} data-conflict-empty="loading">
          {loading ? '正在读取冲突状态…' : '尚未读取冲突状态'}
        </div>
      )}
      {data !== null && data.isRepo === false && (
        <div className={css.mConflictEmpty} data-conflict-empty="no-repo">当前工作区不是 git 仓库</div>
      )}
      {data !== null && data.isRepo === true && !mergeInProgress && (
        <div className={css.mConflictEmpty} data-conflict-empty="no-merge">当前没有进行中的合并</div>
      )}
      {data !== null && data.isRepo === true && mergeInProgress && files.length === 0 && (
        <div className={css.mConflictEmpty} data-conflict-empty="all-resolved">
          所有冲突已解决 · 可以完成合并
        </div>
      )}
      {selected !== undefined && (
        <>
          {/* 对比标题 `dzNx1`：冲突 1 / 1 · 行 12 + 当前 ↔ 传入（+ 共同祖先开关） */}
          <div className={css.mConflictCompareHead} data-conflict-compare-head="">
            <span className={css.mConflictCompareTitle} data-conflict-head-text="">
              {conflictHeadText(selectedIndex, files.length, selected.markers[0]?.startLine ?? 0)}
            </span>
            <span className={css.spacer} />
            <button
              type="button"
              className={css.mConflictBaseToggle}
              title={MERGE_CONFLICT_DISABLED_TITLES.base}
              data-conflict-base-toggle=""
              aria-pressed={showBase}
              onClick={() => { setShowBase(v => !v) }}
            >共同祖先</button>
            <span className={css.mConflictCompareHint}>当前 ↔ 传入</span>
          </div>
          {/* 对比区 `KgS7e`：base（按需）+ 当前 + 传入 */}
          <div className={css.mConflictCompare} data-conflict-compare="">
            {showBase && (
              <div className={css.mConflictSide} data-conflict-side="base">
                <div className={`${css.mConflictSideHead} ${css.mConflictSideHeadBase}`}>
                  <GitBranch size={11} strokeWidth={1.8} className={css.mConflictSideIcon} />
                  <span className={css.mConflictSideTitle}>共同祖先 · base</span>
                  <span className={css.mConflictSideMeta}>{selected.base.exists ? '' : '无'}</span>
                </div>
                <div className={css.mConflictSideBody}>
                  <ConflictSideLines lines={baseLines} flags={baseLines.map(() => false)} />
                </div>
              </div>
            )}
            <div className={css.mConflictSide} data-conflict-side="ours">
              <div className={`${css.mConflictSideHead} ${css.mConflictSideHeadOurs}`}>
                <GitBranch size={11} strokeWidth={1.8} className={css.mConflictSideIcon} />
                <span className={css.mConflictSideTitle} data-conflict-side-title="ours">
                  当前 · HEAD{branch === '' ? '' : ` (${branch})`}
                </span>
                <span className={css.mConflictSideMeta}>HEAD</span>
              </div>
              <div className={css.mConflictSideBody}>
                <ConflictSideLines lines={oursLines} flags={diffFlags.a} />
              </div>
            </div>
            <div className={css.mConflictSide} data-conflict-side="theirs">
              <div className={`${css.mConflictSideHead} ${css.mConflictSideHeadTheirs}`}>
                <GitBranch size={11} strokeWidth={1.8} className={css.mConflictSideIcon} />
                <span className={css.mConflictSideTitle} data-conflict-side-title="theirs">
                  传入 · {incoming !== '' ? incoming : (mergeHead !== '' ? mergeHead : '传入')}
                </span>
                <span className={css.mConflictSideMeta}>{mergeHead}</span>
              </div>
              <div className={css.mConflictSideBody}>
                <ConflictSideLines lines={theirsLines} flags={diffFlags.b} />
              </div>
            </div>
          </div>
          {/* 手动编辑框（点「手动编辑」展开；「标记已解决」提交这里的内容） */}
          {manualOpen && (
            <div className={css.mConflictManual} data-conflict-manual="">
              <textarea
                className={css.mConflictManualInput}
                aria-label="手动编辑解决结果"
                data-conflict-manual-input=""
                value={manualText}
                spellCheck={false}
                onChange={(e) => { setManualText(e.target.value) }}
              />
            </div>
          )}
          {/* 动作条 `LcLD9`：采用当前 / 采用传入 / 两者保留 / 手动编辑 / 标记已解决 */}
          <div className={css.mConflictActions} data-conflict-actions="">
            <button
              type="button"
              className={css.mConflictBtn}
              disabled={resolveDisabled}
              title={MERGE_CONFLICT_DISABLED_TITLES.ours}
              data-conflict-action="ours"
              onClick={() => { if (!resolveDisabled) actions.onRequestResolve(selected.path, 'ours') }}
            >
              <ArrowLeft size={12} strokeWidth={1.8} />
              <span>采用当前</span>
            </button>
            <button
              type="button"
              className={`${css.mConflictBtn} ${css.mConflictBtnAccent}`}
              disabled={resolveDisabled}
              title={MERGE_CONFLICT_DISABLED_TITLES.theirs}
              data-conflict-action="theirs"
              onClick={() => { if (!resolveDisabled) actions.onRequestResolve(selected.path, 'theirs') }}
            >
              <ArrowRight size={12} strokeWidth={1.8} />
              <span>采用传入</span>
            </button>
            <button
              type="button"
              className={css.mConflictBtn}
              disabled={resolveDisabled}
              title={MERGE_CONFLICT_DISABLED_TITLES.both}
              data-conflict-action="both"
              onClick={() => {
                if (resolveDisabled) return
                // 「两者保留」= 显式把两侧内容都写进文件（作为 manual 内容；仍要二次确认）。
                actions.onRequestResolve(selected.path, 'manual', mergeBothContent(selected.ours.text, selected.theirs.text))
              }}
            >
              <FileCode size={12} strokeWidth={1.8} />
              <span>两者保留</span>
            </button>
            <span className={css.spacer} />
            <button
              type="button"
              className={css.mConflictBtn}
              disabled={resolveDisabled}
              title={MERGE_CONFLICT_DISABLED_TITLES.manual}
              data-conflict-action="manual"
              aria-pressed={manualOpen}
              onClick={() => {
                if (resolveDisabled) return
                setManualOpen(v => !v)
              }}
            >
              <FileCode size={12} strokeWidth={1.8} />
              <span>手动编辑</span>
            </button>
            <button
              type="button"
              className={css.mConflictResolveBtn}
              disabled={markResolvedDisabled}
              title={manualOpen ? MERGE_CONFLICT_DISABLED_TITLES.resolved : '先在「手动编辑」里打开编辑框，再把手写内容标记为已解决'}
              data-conflict-action="resolved"
              onClick={() => {
                if (markResolvedDisabled) return
                actions.onRequestResolve(selected.path, 'manual', manualText)
              }}
            >
              <Check size={12} strokeWidth={1.8} />
              <span>标记已解决</span>
            </button>
          </div>
        </>
      )}
      {/* 提示 `LpJgf` + 合并级两钮（放弃合并须二次确认；完成合并须全部解决） */}
      <div className={css.mConflictHint} data-conflict-hint="">
        <span className={css.mConflictHintText}>
          点击上方按钮生成解决结果；所有冲突标记为已解决后，源代码管理里的提交按钮才可用。
        </span>
        <span className={css.spacer} />
        <button
          type="button"
          className={`${css.mConflictBtn} ${css.mConflictDangerBtn}`}
          disabled={abortDisabled}
          title={MERGE_CONFLICT_DISABLED_TITLES.abort}
          data-conflict-action="abort"
          data-conflict-danger="true"
          onClick={() => { if (!abortDisabled) actions.onRequestAbort() }}
        >放弃合并</button>
        <button
          type="button"
          className={css.mConflictFinishBtn}
          disabled={finishDisabled}
          title={finishReason}
          data-conflict-action="finish"
          onClick={() => { if (!finishDisabled) actions.onFinish() }}
        >{files.length > 0 ? `完成合并（还有 ${files.length} 个未解决）` : '完成合并'}</button>
      </div>
    </div>
  )
}
