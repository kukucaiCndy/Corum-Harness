/**
 * S18「提交 Diff」视图（`编辑器.pen` `Pt1ua` → `LUR7X`，2026-12-31 稿面）。
 *
 * ## 规格（自 `.pen` `Pt1ua` 逐节点核对）
 *
 * - 826 全宽独占（与 S8 / S12 / S13 / S14 同一套 `.commitDiffView` 绝对定位覆盖层口径）；
 *   外层 `$bg-deep`、vertical、clip。
 * - 头 `p91qOL`：h36 · bottom 1px `$glass-border` · `$glass-1` · gap 8 · pad[0,12]：
 *   `arrow-left` 返回变更图谱 26×26（14×14）；标题「提交 Diff」Inter 12.5/600
 *   `$label-primary`；提交 chip `btCPA` h22 · 1px `$glass-border` · `$glass-2` ·
 *   gap 5 · pad[0,8]（稿面 r999 → 本项目一律 r0）；`git-commit-horizontal` 11
 *   `$file-teal` + JetBrains Mono 11 `$label-secondary`（短 hash）；
 *   右端上一提交 / 下一提交 / 更多 各 26×26（14×14）。
 * - commit-summary `A1WwQ`：fill · bottom 1px `$glass-border` · `$glass-1` · gap 10 ·
 *   padding 12 · center：左列标题 Inter 12.5/600 `$label-primary` + meta（作者 Inter 11
 *   `$label-secondary` / 时间 Inter 11 `$label-tertiary` / `父提交 xxxxxxx` JetBrains Mono
 *   10.5 `$label-tertiary` / copy 11）；右列动作 `btn · Cherry-pick` / `btn · Revert`
 *   各 h26 · 1px `$glass-border` · `$glass-1` · gap 5 · pad[0,9]（**本阶段禁用 + title**）。
 * - diff-body `FKk3t`：fill · vertical · gap 12 · padding [10,0] · clip（本实现可纵向滚动）：
 *   · file-head `oNEwn`：h34 · top/bottom 1px `$glass-border` · `$glass-2` · gap 8 ·
 *     pad[0,12]：文件类型图标 13 + 目录前缀 Inter 11 `$label-tertiary`（宽 56）+ 文件名
 *     Inter 12/600 `$label-primary` + spacer + stat JetBrains Mono 10.5 `$label-tertiary`
 *     （`+2 −0 · 已修改`）+ chevron-down 11；
 *   · hunk-head `L677p`：h28 · `$glass-1` · gap 6 · pad[0,12]：chevron-down 11 +
 *     `@@ -12,3 +12,5 @@` JetBrains Mono 10.5 `$label-tertiary`；
 *   · row：h24 · gap 8 · pad[0,12]：old / new 行号各宽 22 右对齐 JetBrains Mono 10.5
 *     `$label-dimmed`；sign 宽 10 JetBrains Mono 11（`+` `$state-success` / `−`
 *     `$state-error` / 空格 `$label-tertiary`）；code JetBrains Mono 11.5 `$label-primary`；
 *     增行底 `#5FD3A614`、删行底 `#FF7B6E14`（稿面逐值）。
 *   · diff-hint `fbRhD`：h30 · pad[0,12] · Inter 11 `$label-tertiary`（稿面原文）。
 * - 返回钮回变更图谱；Cherry-pick / Revert / 更多**本阶段不做** ⇒ disabled + title。
 * - 全部 CSS `border-radius: 0`（visual-tokens 守门只允许全文件 2 处 999px，已用在别处）。
 *
 * ## 只读
 *
 * 本组件不直接发请求（数据由 `EditorColumn` 注入，便于单测）：文件内容来自 host 只读
 * 接口 `gitCore/commitFileDiff`（改前 / 改后原始文本），行级比对在纯函数
 * `commit-diff.ts` 里算。**不提供任何写入操作**。
 *
 * @module corum-desktop/client/editor/CommitDiffView
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Copy,
  Ellipsis,
  GitBranch,
  GitCommitHorizontal,
  Undo2,
} from 'lucide-react'
import css from './EditorColumn.module.css'
import { FileTypeIcon } from './ExplorerPane.tsx'
import { splitPathParts } from './source-control-model.ts'
import {
  computeCommitFileDiff,
  commitFileStatText,
  type CommitDiffHunk,
  type CommitDiffRow,
} from './commit-diff.ts'
import type { CommitDetail } from './commit-graph.ts'
import type { CommitFileDiff } from './git-status.ts'

/** 提交 Diff 屏的停用钮文案（与 S8 / S12 / S13 / S14 同一约定）。 */
export const COMMIT_DIFF_DISABLED_TITLES = {
  prev: '已经是变更图谱里的最新提交',
  next: '已经是变更图谱里的最早提交',
  more: '更多操作尚未接入（后续阶段）',
  cherryPick: 'Cherry-pick 尚未接入（后续阶段）',
  revert: 'Revert 尚未接入（后续阶段）',
} as const

export interface CommitDiffViewProps {
  /** 提交完整 hash（或前缀）。 */
  hash: string
  /** 提交详情（`null` = 还在加载）。 */
  detail: CommitDetail | null
  /** 逐文件改前 / 改后内容（与 `detail.files` 同序；`null` = 还在加载）。 */
  files: CommitFileDiff[] | null
  /** 正在加载（详情或文件内容）。 */
  loading?: boolean
  /** 从文件行进入时聚焦的文件（滚动到该文件块；`null` = 无）。 */
  focusFile?: string | null
  /** 图谱里是否存在更新 / 更旧的提交（上一提交 / 下一提交）。 */
  hasPrev: boolean
  hasNext: boolean
  onPrev: () => void
  onNext: () => void
  /** 返回钮文案（默认「返回变更图谱」；从 S16 提交头进入时传「返回 Blame」）。 */
  backLabel?: string
  /** 返回上一屏（头部 `arrow-left`；默认回变更图谱，从 S16 进入时回 Blame）。 */
  onBack: () => void
}

/** 日期 `YYYY-MM-DD HH:mm` → 稿面 `MM-DD HH:mm`（非该形状原样返回）。 */
function shortDateTime(date: string): string {
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(date) ? date.slice(5) : date
}

/** 复制文本到剪贴板（navigator.clipboard → execCommand 兜底；失败静默不打扰）。 */
function copyText(text: string): void {
  if (text === '') return
  const write = globalThis.navigator?.clipboard?.writeText
  if (typeof write === 'function') {
    void write.call(globalThis.navigator.clipboard, text).catch(() => { tryExecCommandCopy(text) })
    return
  }
  tryExecCommandCopy(text)
}

/** `document.execCommand('copy')` 兜底（jsdom / 非安全上下文）。 */
function tryExecCommandCopy(text: string): void {
  try {
    if (typeof document === 'undefined') return
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    ta.remove()
  } catch {
    // 剪贴板不可用时什么都不做（只读展示不依赖它）。
  }
}

/** 渲染一个 hunk（hunk-head h28 + 若干 h24 行）。 */
function HunkBlock({ hunk, filePath }: { hunk: CommitDiffHunk; filePath: string }): React.ReactElement {
  return (
    <div className={css.commitDiffHunk} data-commit-diff-hunk={filePath}>
      <div className={css.commitDiffHunkHead} data-commit-diff-hunk-head="">
        <ChevronDown size={11} strokeWidth={1.8} className={css.commitDiffHunkChevron} />
        <span className={css.commitDiffHunkTitle} data-commit-diff-hunk-title="">{hunk.header}</span>
      </div>
      {hunk.rows.map((row: CommitDiffRow, index: number) => (
        <div
          key={`${row.kind}:${String(row.oldNo ?? '')}:${String(row.newNo ?? '')}:${String(index)}`}
          className={row.kind === 'added'
            ? `${css.commitDiffRow} ${css.commitDiffRowAdd}`
            : row.kind === 'removed'
              ? `${css.commitDiffRow} ${css.commitDiffRowDel}`
              : css.commitDiffRow}
          data-commit-diff-row={row.kind}
          data-commit-diff-old={row.oldNo === null ? '' : String(row.oldNo)}
          data-commit-diff-new={row.newNo === null ? '' : String(row.newNo)}
        >
          <span className={css.commitDiffLn} data-commit-diff-old-no="">{row.oldNo ?? ''}</span>
          <span className={css.commitDiffLn} data-commit-diff-new-no="">{row.newNo ?? ''}</span>
          <span
            className={row.kind === 'added'
              ? `${css.commitDiffSign} ${css.commitDiffSignAdd}`
              : row.kind === 'removed'
                ? `${css.commitDiffSign} ${css.commitDiffSignDel}`
                : css.commitDiffSign}
            data-commit-diff-sign=""
          >
            {row.sign}
          </span>
          <span className={css.commitDiffCode} data-commit-diff-code="">{row.text}</span>
        </div>
      ))}
    </div>
  )
}

/** 单个文件的 diff 块（file-head h34 + 若干 hunk / 二进制标记）。 */
function CommitFileBlock({
  file,
  diff,
  loading,
}: {
  file: { status: string; path: string }
  diff: CommitFileDiff | undefined
  loading: boolean
}): React.ReactElement {
  const [collapsed, setCollapsed] = useState(false)
  const { dir, name } = splitPathParts(file.path)
  const binary = diff?.binary === true
  const computed = useMemo(
    () => (diff === undefined || !diff.success || diff.binary ? null : computeCommitFileDiff(diff.before, diff.after)),
    [diff],
  )
  const status = diff?.status !== undefined && diff.status !== '' ? diff.status : file.status
  const stat = binary
    ? '二进制文件'
    : computed === null
      ? ''
      : commitFileStatText(computed.added, computed.deleted, status)
  return (
    <div className={css.commitDiffFile} data-commit-diff-file={file.path}>
      <button
        type="button"
        className={css.commitDiffFileHead}
        aria-expanded={!collapsed}
        title={collapsed ? '展开该文件 diff' : '折叠该文件 diff'}
        data-commit-diff-file-head={file.path}
        onClick={() => { setCollapsed(prev => !prev) }}
      >
        <span className={css.commitDiffFileIcon}><FileTypeIcon name={file.path} size={13} /></span>
        <span className={css.commitDiffFileDir} title={dir === '' ? '.' : dir}>{dir === '' ? '.' : dir}</span>
        <span className={css.commitDiffFileName} title={file.path}>{name}</span>
        <div className={css.spacer} />
        <span className={css.commitDiffStat} data-commit-diff-stat={file.path}>{stat}</span>
        <ChevronDown
          size={11}
          strokeWidth={1.8}
          className={collapsed ? `${css.commitDiffChevron} ${css.commitDiffChevronCollapsed}` : css.commitDiffChevron}
        />
      </button>
      {!collapsed && (
        <div className={css.commitDiffFileBody}>
          {loading && diff === undefined && (
            <div className={css.commitDiffNotice} data-commit-diff-loading={file.path}>正在读取 diff…</div>
          )}
          {diff !== undefined && !diff.success && (
            <div className={css.commitDiffNotice} data-commit-diff-file-error={file.path}>{diff.error ?? '读取 diff 失败'}</div>
          )}
          {binary && (
            <div className={css.commitDiffNotice} data-commit-diff-binary={file.path}>二进制文件不支持文本 diff</div>
          )}
          {computed !== null && computed.hunks.length === 0 && (
            <div className={css.commitDiffNotice} data-commit-diff-nohunks={file.path}>（没有文本改动）</div>
          )}
          {computed !== null && computed.hunks.map((hunk, index) => (
            <HunkBlock key={`${file.path}:${String(index)}`} hunk={hunk} filePath={file.path} />
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * S18「提交 Diff」视图（826 全宽独占，只读）。
 * @param props - 见 {@link CommitDiffViewProps}。
 */
export function CommitDiffView({
  hash,
  detail,
  files,
  loading = false,
  focusFile = null,
  hasPrev,
  hasNext,
  onPrev,
  onNext,
  backLabel = '返回变更图谱',
  onBack,
}: CommitDiffViewProps): React.ReactElement {
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const detailOk = detail !== null && detail.success
  const fileList = detailOk ? detail!.files : []
  const diffByPath = useMemo(() => {
    const map = new Map<string, CommitFileDiff>()
    for (const item of files ?? []) {
      if (item.file !== '') map.set(item.file, item)
    }
    return map
  }, [files])
  const shortHash = detail?.shortHash !== undefined && detail.shortHash !== '' ? detail.shortHash : hash.slice(0, 7)
  const author = detail?.author ?? ''
  const date = detail?.date ?? ''
  const subject = detail?.subject ?? ''
  const parents = detail?.parents ?? []
  const parentText = parents.length === 0
    ? '父提交 （根提交）'
    : `父提交 ${parents[0]!.slice(0, 7)}`
  const loadingFiles = loading || (detailOk && files === null)
  // 返回钮文案由入口决定（图谱「返回变更图谱」/ Blame「返回 Blame」）；hint 跟着走。
  // 英文/标识符结尾的 backLabel 后补一个空格（中英混排读起来自然），中文结尾保持原文不变。
  const hintText = `按提交查看完整 diff；可 Cherry-pick / Revert，或${backLabel}${/[A-Za-z0-9]$/.test(backLabel) ? ' ' : ''}继续浏览。`

  // 从文件行进入时滚动到该文件块（jsdom 无 scrollIntoView 时跳过）。
  useEffect(() => {
    if (focusFile === null || focusFile === '') return
    const host = bodyRef.current
    if (host === null) return
    const match = Array.from(host.querySelectorAll<HTMLElement>('[data-commit-diff-file]'))
      .find(el => el.getAttribute('data-commit-diff-file') === focusFile)
    if (match !== undefined && typeof match.scrollIntoView === 'function') {
      match.scrollIntoView({ block: 'start' })
    }
  }, [focusFile, files, detail])

  return (
    <div
      className={css.commitDiffView}
      data-commit-diff-view=""
      data-commit-diff-hash={detail?.hash !== undefined && detail.hash !== '' ? detail.hash : hash}
    >
      {/* 头 `p91qOL`：h36 · bottom 1px `$glass-border` · `$glass-1` · gap 8 · pad[0,12]。 */}
      <div className={css.commitDiffHead} data-commit-diff-head="">
        <button
          type="button"
          className={css.scmHeadBtn}
          aria-label={backLabel}
          title={backLabel}
          data-commit-diff-back=""
          onClick={onBack}
        >
          <ArrowLeft size={14} strokeWidth={1.8} />
        </button>
        <span className={css.scmHeadTitle}>提交 Diff</span>
        <span className={css.commitDiffChip} data-commit-diff-chip="" title="当前查看的提交">
          <GitCommitHorizontal size={11} strokeWidth={1.8} className={css.commitDiffChipIcon} />
          <span className={css.commitDiffChipText}>{shortHash}</span>
        </span>
        <div className={css.spacer} />
        <button
          type="button"
          className={css.scmHeadBtn}
          disabled={!hasPrev}
          title={hasPrev ? '上一提交' : COMMIT_DIFF_DISABLED_TITLES.prev}
          aria-label="上一提交"
          data-commit-diff-action="prev"
          onClick={() => { if (hasPrev) onPrev() }}
        >
          <ChevronUp size={14} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className={css.scmHeadBtn}
          disabled={!hasNext}
          title={hasNext ? '下一提交' : COMMIT_DIFF_DISABLED_TITLES.next}
          aria-label="下一提交"
          data-commit-diff-action="next"
          onClick={() => { if (hasNext) onNext() }}
        >
          <ChevronDown size={14} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className={css.scmHeadBtn}
          disabled
          title={COMMIT_DIFF_DISABLED_TITLES.more}
          aria-label="更多操作"
          data-commit-diff-action="more"
        >
          <Ellipsis size={14} strokeWidth={1.8} />
        </button>
      </div>

      {/* commit-summary `A1WwQ`：fill · bottom 1px · `$glass-1` · gap 10 · padding 12。 */}
      <div className={css.commitDiffSummary} data-commit-diff-summary="">
        <div className={css.commitDiffSummaryCol}>
          <span className={css.commitDiffTitle} data-commit-diff-title="" title={subject}>{subject}</span>
          <div className={css.commitDiffMeta}>
            <span className={css.commitDiffAuthor} data-commit-diff-author="">{author}</span>
            <span className={css.commitDiffTime} data-commit-diff-time="">{shortDateTime(date)}</span>
            <span className={css.commitDiffParent} data-commit-diff-parent="" title={parents.join(' ')}>{parentText}</span>
            {parents.length > 0 && (
              <button
                type="button"
                className={css.commitDiffCopyBtn}
                title="复制父提交 hash"
                aria-label="复制父提交 hash"
                data-commit-diff-copy="parent"
                onClick={() => { copyText(parents.join(' ')) }}
              >
                <Copy size={11} strokeWidth={1.8} />
              </button>
            )}
          </div>
        </div>
        <div className={css.commitDiffActs}>
          <button
            type="button"
            className={css.commitDiffActBtn}
            disabled
            title={COMMIT_DIFF_DISABLED_TITLES.cherryPick}
            data-commit-diff-action="cherry-pick"
          >
            <GitBranch size={12} strokeWidth={1.8} />
            <span>Cherry-pick</span>
          </button>
          <button
            type="button"
            className={css.commitDiffActBtn}
            disabled
            title={COMMIT_DIFF_DISABLED_TITLES.revert}
            data-commit-diff-action="revert"
          >
            <Undo2 size={12} strokeWidth={1.8} />
            <span>Revert</span>
          </button>
        </div>
      </div>

      {/* diff-body `FKk3t`：fill · vertical · gap 12 · padding [10,0]。 */}
      <div className={css.commitDiffBody} data-commit-diff-body="" ref={bodyRef}>
        {detail !== null && !detail.success && (
          <div className={css.commitDiffError} data-commit-diff-error="">{detail.error ?? '读取提交详情失败'}</div>
        )}
        {detail === null && loading && (
          <div className={css.commitDiffNotice} data-commit-diff-detail-loading="">正在读取提交详情…</div>
        )}
        {detailOk && fileList.length === 0 && (
          <div className={css.commitDiffNotice} data-commit-diff-empty="">（没有文件改动）</div>
        )}
        {detailOk && fileList.map(file => (
          <CommitFileBlock
            key={`${file.status}:${file.path}`}
            file={file}
            diff={diffByPath.get(file.path)}
            loading={loadingFiles}
          />
        ))}
      </div>

      {/* diff-hint `fbRhD`：h30 · pad[0,12] · Inter 11 `$label-tertiary`（稿面原文）。 */}
      <div className={css.commitDiffHint} data-commit-diff-hint="">
        {hintText}
      </div>
    </div>
  )
}
