/**
 * S16「Blame」视图（`编辑器.pen` `q0n0a` → `aL2YC`，2026-12-31 稿面）。
 *
 * ## 规格（自 `.pen` `q0n0a` / `aL2YC` 逐节点核对）
 *
 * - 826 全宽独占覆盖层（与 S8 / S12 / S13 / S14 / S18 同一套 `.blameView` 绝对定位口径）；
 *   外层 `$bg-deep`、vertical、clip。
 * - 头 `ZqeLb`：h36 · bottom 1px `$glass-border` · `$glass-1` · gap 8 · pad[0,12]：
 *   `arrow-left` 返回源代码管理 26×26（14×14）；标题「Blame」Inter 12.5/600
 *   `$label-primary`；文件 chip `YJRS4` h22 · 1px `$glass-border` · `$glass-2` ·
 *   gap 5 · pad[0,8]（稿面 r999 → 本项目一律 r0）；文件类型图标 11（稿面 `atom`）
 *   + 文件名 Inter 11 `$label-secondary`；右端刷新 / 更多 各 26×26（14×14）。
 * - filebar `svowk`：h36 · bottom 1px `$glass-border` · `$glass-1` · gap 8 · pad[0,12]：
 *   文件类型图标 13 + 目录前缀 Inter 11 `$label-tertiary` + 文件名 Inter 11.5/600
 *   `$label-primary` + spacer + meta `25 行 · 4 个提交` Inter 11 `$label-tertiary`。
 * - blame-body `alaD4`：fill · vertical · gap 10 · padding [10,0] · clip（本实现纵向滚动）：
 *   · `blame · <hash>` 块：`commit-head` h32 · top/bottom 1px `$glass-border` ·
 *     `$glass-2` · gap 8 · pad[0,10] · center：泳道竖条 2×14（`$file-img` / `$file-jsx` /
 *     `$file-violet` 循环）+ hash 宽 54 JetBrains Mono 11/600 `$brand-accent` + author
 *     宽 78 Inter 11 `$label-secondary` + time 宽 58 Inter 10.5 `$label-tertiary` +
 *     msg fill Inter 11 `$label-primary` + `chevron-right` 11 `$label-tertiary`；
 *   · 行：h22 · gap 10 · pad[0,10] · center：行号宽 18 右对齐 JetBrains Mono 10.5
 *     `$label-dimmed` + code JetBrains Mono 11.5 `$label-primary`（空行 `$label-dimmed`）。
 * - `blame-hint` `G6f773`：h28 · pad[0,12] · Inter 11 `$label-tertiary`（稿面原文）。
 * - 返回钮回源代码管理；点提交头 ⇒ 打开提交 Diff（查看详情 / 打开 diff，`onOpenCommitDiff`，
 *   不跳变更图谱）；工作区未提交块没有提交可跳转（禁用 + title）。
 * - 全部 CSS `border-radius: 0`（visual-tokens 守门只允许全文件 2 处 999px，已用在别处）。
 *
 * ## 只读
 *
 * 本组件不直接发请求（数据由 `EditorColumn` 注入，便于单测）：逐行归因来自 host
 * 只读接口 `gitCore/fileBlame`。**不提供任何写入操作**（没有「在此行做操作」）。
 *
 * @module corum-desktop/client/editor/BlameView
 */

import {
  ArrowLeft,
  ChevronRight,
  Ellipsis,
  RefreshCw,
} from 'lucide-react'
import css from './EditorColumn.module.css'
import { FileTypeIcon } from './ExplorerPane.tsx'
import { splitPathParts } from './source-control-model.ts'
import { blameMetaText, groupBlameLines, type BlameCommitGroup, type FileBlame } from './blame.ts'

/** Blame 屏的停用钮文案（与 S8 / S12 / S13 / S14 / S18 同一约定）。 */
export const BLAME_DISABLED_TITLES = {
  more: '更多操作尚未接入（Blame 只读，后续阶段）',
  uncommitted: '工作区未提交的改动没有提交可跳转',
} as const

/** 泳道竖条颜色档 class（5 档，循环取色；与变更图谱同一套 `$file-*` 色 token）。 */
const BAR_CLASSES = [
  css.blameBar0,
  css.blameBar1,
  css.blameBar2,
  css.blameBar3,
  css.blameBar4,
] as const

/** 取某块提交头的竖条颜色 class（按块序循环；未提交单独一档 warn 色）。 */
function barClass(group: BlameCommitGroup, index: number): string {
  if (group.isUncommitted) return css.blameBarUncommitted
  return BAR_CLASSES[index % BAR_CLASSES.length]!
}

export interface BlameViewProps {
  /** 仓库内相对路径（当前归因的文件）。 */
  file: string
  /** 逐行归因（`null` = 还在加载 / 读取失败降级为空形状）。 */
  blame: FileBlame | null
  /** 正在加载（首次拉取 / 刷新中）。 */
  loading?: boolean
  /** 重新拉取 Blame（头部刷新钮，只读）。 */
  onRefresh: () => void
  /** 点击某块提交头 ⇒ 打开该提交的提交 Diff（查看详情 / 打开 diff；未提交块不触发）。 */
  onOpenCommitDiff: (hash: string) => void
  /** 返回源代码管理（头部 `arrow-left`）。 */
  onBack: () => void
}

/** 单个连续提交块（commit-head h32 + 若干行 h22）。 */
function BlameGroup({
  group,
  index,
  onOpenCommitDiff,
}: {
  group: BlameCommitGroup
  index: number
  onOpenCommitDiff: (hash: string) => void
}): React.ReactElement {
  const bar = barClass(group, index)
  const canJump = !group.isUncommitted && group.hash !== ''
  const hashText = group.isUncommitted ? '未提交' : group.shortHash
  const authorText = group.isUncommitted ? '工作区' : group.author
  const msgText = group.isUncommitted ? '工作区未提交的改动' : group.subject
  return (
    <div className={css.blameGroup} data-blame-group={group.isUncommitted ? 'uncommitted' : group.hash}>
      <button
        type="button"
        className={css.blameCommitHead}
        disabled={!canJump}
        title={canJump ? `查看提交 ${group.shortHash} 的详情与 diff` : BLAME_DISABLED_TITLES.uncommitted}
        data-blame-commit-head={group.isUncommitted ? 'uncommitted' : group.hash}
        data-blame-commit={group.hash}
        onClick={() => { if (canJump) onOpenCommitDiff(group.hash) }}
      >
        <span className={`${css.blameCommitBar} ${bar}`} data-blame-bar="" />
        <span className={css.blameCommitHash} data-blame-hash="">{hashText}</span>
        <span className={css.blameCommitAuthor} data-blame-author="">{authorText}</span>
        <span className={css.blameCommitTime} data-blame-time="">{group.relativeDate}</span>
        <span className={css.blameCommitMsg} data-blame-msg="">{msgText}</span>
        <ChevronRight size={11} strokeWidth={1.8} className={css.blameCommitChevron} />
      </button>
      {group.lines.map(line => (
        <div
          key={line.lineNumber}
          className={css.blameLine}
          data-blame-line={line.lineNumber}
          data-blame-line-uncommitted={line.isUncommitted ? 'true' : undefined}
        >
          <span className={css.blameLn} data-blame-ln="">{line.lineNumber}</span>
          <span
            className={line.content.trim() === '' ? `${css.blameCode} ${css.blameCodeBlank}` : css.blameCode}
            data-blame-code=""
          >
            {line.content.trim() === '' ? ' ' : line.content}
          </span>
        </div>
      ))}
    </div>
  )
}

/** S16 Blame 视图。 */
export function BlameView({
  file,
  blame,
  loading = false,
  onRefresh,
  onOpenCommitDiff,
  onBack,
}: BlameViewProps): React.ReactElement {
  const { dir, name } = splitPathParts(file)
  const lines = blame?.lines ?? []
  const groups = groupBlameLines(lines)
  const meta = blameMetaText(lines)
  const failed = blame !== null && !blame.success
  const empty = !failed && (blame?.empty === true || (blame?.success === true && lines.length === 0))
  return (
    <div className={css.blameView} data-blame-view="">
      {/* 头 `ZqeLb`：arrow-left 返回源代码管理 + 标题 Blame + 文件 chip + 刷新 / 更多 */}
      <div className={css.blameHead} data-blame-head="">
        <button
          type="button"
          className={`${css.blameHeadBtn} ${css.blameHeadBack}`}
          aria-label="返回源代码管理"
          title="返回源代码管理"
          data-blame-back=""
          onClick={onBack}
        >
          <ArrowLeft size={14} strokeWidth={1.8} />
        </button>
        <span className={css.blameTitle}>Blame</span>
        <span className={css.blameChip} data-blame-file-chip="">
          <span className={css.blameChipIcon}><FileTypeIcon name={file} size={11} /></span>
          <span className={css.blameChipText}>{name}</span>
        </span>
        <span className={css.spacer} />
        <button
          type="button"
          className={css.blameHeadBtn}
          aria-label="刷新 Blame"
          title="刷新 Blame"
          data-blame-refresh=""
          onClick={onRefresh}
        >
          <RefreshCw size={14} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className={css.blameHeadBtn}
          disabled
          title={BLAME_DISABLED_TITLES.more}
          aria-label="更多"
          data-blame-more=""
        >
          <Ellipsis size={14} strokeWidth={1.8} />
        </button>
      </div>
      {/* filebar `svowk`：文件图标 + 目录前缀 + 文件名 + meta（`25 行 · 4 个提交`） */}
      <div className={css.blameFileBar} data-blame-filebar="">
        <span className={css.blameFileIcon}><FileTypeIcon name={file} size={13} /></span>
        {dir !== '' && <span className={css.blameFilePath} data-blame-path="">{dir}</span>}
        <span className={css.blameFileName} data-blame-file="">{name}</span>
        <span className={css.spacer} />
        <span className={css.blameMeta} data-blame-meta="">{meta}</span>
      </div>
      {/* blame-body `alaD4`：按提交分组的块 / 加载态 / 错误态 / 空文件态 */}
      <div className={css.blameBody} data-blame-body="">
        {loading && blame === null && (
          <div className={css.blameState} data-blame-loading="">正在读取 Blame…</div>
        )}
        {failed && (
          <div className={css.blameError} data-blame-error="" data-blame-binary={blame.binary ? 'true' : undefined}>
            {blame.error ?? '读取 Blame 失败'}
          </div>
        )}
        {empty && (
          <div className={css.blameState} data-blame-empty="">空文件（没有可归因的行）</div>
        )}
        {!failed && !empty && groups.map((group, index) => (
          <BlameGroup
            key={`${group.isUncommitted ? 'uncommitted' : group.hash}:${String(group.startLine)}`}
            group={group}
            index={index}
            onOpenCommitDiff={onOpenCommitDiff}
          />
        ))}
        {/* blame-hint `G6f773`：稿面原文 */}
        <div className={css.blameHint} data-blame-hint="">
          按提交分组的行内注解；点击提交头可查看详情或打开 diff。
        </div>
      </div>
    </div>
  )
}
