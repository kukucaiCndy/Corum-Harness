/**
 * S14「行级暂存」视图（`编辑器.pen` `MG9kv` / `YFGmV`，2026-12-31 稿面）。
 *
 * ## 规格（自 `.pen` `MG9kv` 核对）
 *
 * - 826 全宽独占（与 S8 同一套覆盖层口径）；外层 `fill $bg-deep`，vertical。
 * - 头 `duIWl`：h36 · bottom 1px `$glass-border` · `$glass-1` · gap 8 · pad[0,12]；
 *   首钮 `FOmfE` 26×26 `arrow-left` 14×14（返回源代码管理）；标题 `ERySY`「行级暂存」
 *   Inter 12.5 / 600 `$label-primary`；文件 chip `XPr04` h22 · 1px `$glass-border` ·
 *   `$glass-2` · gap 5 · pad[0,8] · 文件类型图标 11×11 + `sidebar.tsx · M` Inter 11
 *   `$label-secondary`（⚠️ 稿面 `cornerRadius: 999`，但 `editor-visual-tokens.test.mjs`
 *   只允许 `EditorColumn.module.css` 两处 999px ⇒ 本项目按 r0，与 S8 chip 一致）；
 *   右端刷新 `RgcD7` / 更多 `L8qZxz` 各 26×26。
 * - file-bar `OzmA5`：h44 · bottom 1px `$glass-border` · `$glass-1` · gap 8 · pad[0,12]；
 *   文件图标 14×14；目录前缀 Inter 11.5 `$label-tertiary`；文件名 Inter 12 / 600
 *   `$label-primary`；`+N` JetBrains Mono 11 `$state-success`；`−M` 同字体 `$state-error`；
 *   右侧「全部暂存」`Bvkcp` h26 · 1px `$brand-border-30` · `$accent-tint` · pad[0,9] ·
 *   Inter 11 / 600 `$brand-accent`；「全部放弃」`i3NaY3` h26 · 1px `$glass-border` ·
 *   `$glass-1` · pad[0,9] · Inter 11 `$label-secondary`。
 * - stage-body `h94s2Z`：pad 10px 0 · gap 12；hunk `ePZyD`：1px `$glass-border`；
 *   hunk-head `z1iF6h`：h32 · bottom 1px `$glass-border` · `$glass-2` · gap 8 ·
 *   pad[0,12]：chevron 11 `$label-tertiary`；标题 JetBrains Mono 10.5 `$label-tertiary`；
 *   右端「暂存此块」`aXpbY` h22 · 1px `$brand-border-30` · `$accent-tint` · gap 4 ·
 *   pad[0,8] · Inter 11 / 600 `$brand-accent`；「放弃此块」`wknlK` h22 · gap 4 ·
 *   pad[0,8] · Inter 11 `$state-error`。
 * - diff 行：h26 · gap 8 · pad[0,12]；行首方框 12×12（`checkbox-slot` 占位 / 可勾选
 *   `checkbox` / 已选 `checkbox · 已选` 实心 `$brand-accent` + check 9×9
 *   `$label-on-brand`）；`ln-old` / `ln-new` 各宽 22 · 右对齐 JetBrains Mono 10.5
 *   `$label-dimmed`；`sign` 宽 10 · JetBrains Mono 11（`+` `$state-success` / `−`
 *   `$state-error` / 空格 `$label-tertiary`）；`code` JetBrains Mono 11.5
 *   `$label-primary`。
 *   增行底 `#5FD3A624`（已选）/ `#5FD3A60F`（未选）；删行底 `#FF7B6E14` / `#FF7B6E0F`。
 * - 底部 stage-hint `c2oGx`：h30 · pad[0,12] · Inter 11 `$label-tertiary`：
 *   「点击行首方框按行暂存 / 取消暂存；hunk 标题右侧可整块暂存或放弃。」
 *
 * ## 交互（两步：勾选 → 应用）
 *
 * - 行首方框**勾选**要暂存 / 取消暂存的行（`+` 行按 new 行号、`-` 行按 old 行号，
 *   与 host `lineDiff` 的 `oldNo` / `newNo` 一致）；同一 hunk 内「含无尾换行标记」的
 *   改动块（`chunkAtomic`）整块勾选（host 也会强制展开）。
 * - 「hunk 标题右侧」按钮 = 应用：有勾选 ⇒ 只应用勾选的行；无勾选 ⇒ 整块（该 hunk 全部
 *   变更行）。文案随侧别与勾选数变：`暂存此块` / `暂存选中 N 行` /
 *   `取消暂存此块` / `取消暂存选中 N 行`。
 * - file-bar 右端 `全部暂存` / `全部取消暂存` = 该文件全部变更行。
 * - 底部「放弃此块」/「全部放弃」**本阶段不做**（逐行放弃未纳入范围）⇒ disabled +
 *   `title` 说明（与 S8 停用钮同一约定）。
 * - 写入成功后由 `EditorColumn` bump `treeRefreshGen` 重拉 diff（本组件只清空本地勾选）。
 *
 * CSS 全部走 `EditorColumn.module.css` 的 `.lineStage*` 类，全部 `border-radius: 0`。
 * @module corum-desktop/client/editor/LineStageView
 */

import { useEffect, useMemo, useState } from 'react'
import { ArrowLeft, Check, ChevronDown, Ellipsis, RefreshCw } from 'lucide-react'
import css from './EditorColumn.module.css'
import { FileTypeIcon } from './ExplorerPane.tsx'
import type { LineDiffHunk, LineDiffLine, LineDiffResult, LineSelection } from './git-status.ts'
import { lineKeyOf, splitPathParts } from './source-control-model.ts'

/** 逐行暂存界面的停用钮文案（与 S8 的 `SCM_DISABLED_TITLES` 同一约定）。 */
export const LINE_STAGE_DISABLED_TITLES = {
  discardHunk: '逐行放弃改动尚未接入（缺逐行放弃接口）',
  discardAll: '逐行放弃改动尚未接入（缺逐行放弃接口）',
  refresh: '刷新能力尚未接入（缺 refresh 联动）',
  more: '更多操作尚未接入（缺 stage / push / stash / blame / 冲突解决接口）',
  binary: '二进制文件不支持逐行暂存',
} as const

/** 逐行暂存视图的写操作回调（由 `EditorColumn` 注入，组件不直接发请求，便于单测）。 */
export interface LineStageActions {
  /** 暂存选中的行（`file` = 仓库内相对路径）。 */
  onStageLines: (file: string, selection: LineSelection[]) => void
  /** 取消暂存选中的行。 */
  onUnstageLines: (file: string, selection: LineSelection[]) => void
}

export interface LineStageViewProps {
  /** 当前文件（仓库内相对路径）。 */
  file: string
  /** 哪一侧：`staged=false` 未暂存（index→工作区，勾选=暂存）；`true` 已暂存（HEAD→index，勾选=取消暂存）。 */
  staged: boolean
  /** `gitCore/lineDiff` 的结果（`null` = 仍在加载）。 */
  diff: LineDiffResult | null
  /** 写操作进行中。 */
  busy?: boolean
  actions: LineStageActions
  /** 返回源代码管理（头部 `arrow-left`）。 */
  onBack: () => void
}

/** 一条 diff 行的选区键（`add:newNo` / `del:oldNo`）；context 行返回 `null`。 */
function selectionForLine(line: LineDiffLine): LineSelection | null {
  if (line.type === '+' && line.newNo !== null) return { kind: 'add', line: line.newNo }
  if (line.type === '-' && line.oldNo !== null) return { kind: 'del', line: line.oldNo }
  return null
}

/** 一个 hunk 内全部变更行（`+` / `-`）的选区。 */
function hunkChangeLines(hunk: LineDiffHunk): LineSelection[] {
  const out: LineSelection[] = []
  for (const line of hunk.lines) {
    const sel = selectionForLine(line)
    if (sel !== null) out.push(sel)
  }
  return out
}

/** 整个 diff 的全部变更行选区。 */
function allChangeLines(hunks: readonly LineDiffHunk[]): LineSelection[] {
  const out: LineSelection[] = []
  for (const hunk of hunks) out.push(...hunkChangeLines(hunk))
  return out
}

/** 一个 hunk 内「同一原子改动块」的全部变更行（`chunkAtomic` 时整块勾选）。 */
function chunkLines(hunk: LineDiffHunk, chunk: number): LineSelection[] {
  const out: LineSelection[] = []
  for (const line of hunk.lines) {
    if (line.chunk !== chunk) continue
    const sel = selectionForLine(line)
    if (sel !== null) out.push(sel)
  }
  return out
}

/**
 * S14「行级暂存」视图（826 全宽独占）。
 * @param props - 见 {@link LineStageViewProps}。
 */
export function LineStageView({
  file,
  staged,
  diff,
  busy = false,
  actions,
  onBack,
}: LineStageViewProps): React.ReactElement {
  /** 本地勾选集合（键 = `add:N` / `del:N`）。文件或侧别切换时清空。 */
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  useEffect(() => { setSelected(new Set()) }, [file, staged, diff])

  const { dir, name } = splitPathParts(file)
  const hunks = diff?.hunks ?? []
  const changed = useMemo(() => allChangeLines(hunks), [hunks])
  const pending = busy || diff === null || !diff.success
  const error = diff !== null && !diff.success ? (diff.error ?? '读取 diff 失败') : null
  const badgeLetter = staged ? 'M' : (diff?.untracked === true ? 'A' : 'M')
  const added = diff?.added ?? 0
  const deleted = diff?.deleted ?? 0
  const hasChange = changed.length > 0

  const selectedLines = useMemo(() => {
    const out: LineSelection[] = []
    for (const sel of changed) {
      if (selected.has(lineKeyOf(sel))) out.push(sel)
    }
    return out
  }, [changed, selected])

  /** 勾选/取消勾选一行（原子改动块整块联动）。 */
  const toggleLine = (hunk: LineDiffHunk, line: LineDiffLine): void => {
    const sel = selectionForLine(line)
    if (sel === null) return
    const targets = line.chunkAtomic ? chunkLines(hunk, line.chunk) : [sel]
    setSelected(prev => {
      const next = new Set(prev)
      const allOn = targets.every(item => next.has(lineKeyOf(item)))
      for (const item of targets) {
        if (allOn) next.delete(lineKeyOf(item))
        else next.add(lineKeyOf(item))
      }
      return next
    })
  }

  /** 应用（暂存 / 取消暂存）一组选区：按侧别决定方向。 */
  const apply = (selection: LineSelection[]): void => {
    if (pending || selection.length === 0) return
    if (staged) actions.onUnstageLines(file, selection)
    else actions.onStageLines(file, selection)
  }

  /** hunk 按钮的文案与要应用的选区：有勾选 ⇒ 勾选的行；否则 ⇒ 整块全部变更行。 */
  const hunkAction = (hunk: LineDiffHunk): { label: string; selection: LineSelection[]; disabled: boolean } => {
    const inHunk = hunkChangeLines(hunk)
    const picked = inHunk.filter(item => selected.has(lineKeyOf(item)))
    const usePicked = picked.length > 0
    const selection = usePicked ? picked : inHunk
    const count = selection.length
    const label = staged
      ? (usePicked ? `取消暂存选中 ${count} 行` : '取消暂存此块')
      : (usePicked ? `暂存选中 ${count} 行` : '暂存此块')
    return { label, selection, disabled: pending || count === 0 }
  }

  const allLabel = staged ? '全部取消暂存' : '全部暂存'
  const allDisabled = pending || !hasChange

  return (
    <div
      className={css.lineStageView}
      data-line-stage-view=""
      data-line-stage-file={file}
      data-line-stage-side={staged ? 'staged' : 'unstaged'}
    >
      {/* 头 `duIWl`：h36 · bottom 1px · `$glass-1` · gap 8 · pad[0,12]。 */}
      <div className={css.scmHead} data-line-stage-head="">
        <button
          type="button"
          className={css.scmHeadBtn}
          aria-label="返回源代码管理"
          title="返回源代码管理"
          data-line-stage-back=""
          onClick={onBack}
        >
          <ArrowLeft size={14} strokeWidth={1.8} />
        </button>
        <span className={css.scmHeadTitle}>行级暂存</span>
        {/* 文件 chip `XPr04`：h22 · 1px `$glass-border` · `$glass-2` · gap 5 · pad[0,8]。 */}
        <span className={css.lineStageFileChip} data-line-stage-chip="" title={file}>
          <FileTypeIcon name={file} size={11} />
          <span className={css.lineStageChipText}>{name} · {badgeLetter}</span>
        </span>
        <div className={css.spacer} />
        <button type="button" className={css.scmHeadBtn} disabled title={LINE_STAGE_DISABLED_TITLES.refresh} aria-label="刷新" data-line-stage-action="refresh">
          <RefreshCw size={14} strokeWidth={1.8} />
        </button>
        <button type="button" className={css.scmHeadBtn} disabled title={LINE_STAGE_DISABLED_TITLES.more} aria-label="更多操作" data-line-stage-action="more">
          <Ellipsis size={14} strokeWidth={1.8} />
        </button>
      </div>

      {/* file-bar `OzmA5`：h44 · bottom 1px · `$glass-1` · gap 8 · pad[0,12]。 */}
      <div className={css.lineStageFileBar} data-line-stage-filebar="">
        <FileTypeIcon name={file} size={14} />
        {dir !== '' && <span className={css.scmFileDir} data-line-stage-dir="">{dir}</span>}
        <span className={css.lineStageFileName} data-line-stage-name="">{name}</span>
        <span className={css.lineStageStatAdd} data-line-stage-added="">+{added}</span>
        <span className={css.lineStageStatDel} data-line-stage-deleted="">−{deleted}</span>
        <div className={css.spacer} />
        <button
          type="button"
          className={css.lineStagePrimaryBtn}
          disabled={allDisabled}
          title={allLabel}
          data-line-stage-action="all"
          onClick={() => { apply(changed) }}
        >
          <span className={css.lineStageBtnLabel}>{allLabel}</span>
        </button>
        <button
          type="button"
          className={css.lineStageGhostBtn}
          disabled
          title={LINE_STAGE_DISABLED_TITLES.discardAll}
          data-line-stage-action="discard-all"
        >
          <span className={css.lineStageBtnLabel}>全部放弃</span>
        </button>
      </div>

      {/* stage-body `h94s2Z`：pad 10px 0 · gap 12。 */}
      <div className={css.lineStageBody} data-line-stage-body="">
        {error !== null && (
          <div className={css.lineStageError} data-line-stage-error="">{error}</div>
        )}
        {error === null && diff === null && (
          <div className={css.lineStageError} data-line-stage-loading="">正在读取 diff…</div>
        )}
        {error === null && diff !== null && diff.success && hunks.length === 0 && (
          <div className={css.lineStageError} data-line-stage-empty="">
            {staged ? '该文件没有已暂存的改动' : '该文件没有未暂存的改动'}
          </div>
        )}
        {error === null && hunks.map((hunk, hunkIndex) => {
          const action = hunkAction(hunk)
          return (
            <div key={`${hunk.oldStart}:${hunk.newStart}:${hunkIndex}`} className={css.lineStageHunk} data-line-stage-hunk={hunkIndex}>
              <div className={css.lineStageHunkHead} data-line-stage-hunk-head="">
                <ChevronDown size={11} strokeWidth={1.8} className={css.scmChevron} />
                <span className={css.lineStageHunkTitle} data-line-stage-hunk-title="">
                  {`@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@${hunk.suffix}`}
                </span>
                <button
                  type="button"
                  className={css.lineStageHunkBtn}
                  disabled={action.disabled}
                  title={action.label}
                  data-line-stage-action="hunk"
                  onClick={() => { apply(action.selection) }}
                >
                  <span className={css.lineStageBtnLabel}>{action.label}</span>
                </button>
                <button
                  type="button"
                  className={css.lineStageDiscardHunkBtn}
                  disabled
                  title={LINE_STAGE_DISABLED_TITLES.discardHunk}
                  data-line-stage-action="discard-hunk"
                >
                  <span className={css.lineStageBtnLabel}>放弃此块</span>
                </button>
              </div>
              {hunk.lines.map((line, lineIndex) => {
                const sel = selectionForLine(line)
                const isChange = sel !== null
                const isPicked = isChange && selected.has(lineKeyOf(sel))
                const tone = line.type === '+' ? css.lineStageLineAdd : line.type === '-' ? css.lineStageLineDel : ''
                const toneSelected = line.type === '+' ? css.lineStageLineAddSelected : line.type === '-' ? css.lineStageLineDelSelected : ''
                return (
                  <div
                    key={`${line.type}:${lineIndex}`}
                    className={`${css.lineStageLine} ${tone} ${isPicked ? toneSelected : ''}`}
                    data-line-stage-line={line.type === ' ' ? 'ctx' : line.type === '+' ? 'add' : 'del'}
                    data-line-stage-picked={isPicked ? 'true' : undefined}
                    data-line-stage-old={line.oldNo ?? undefined}
                    data-line-stage-new={line.newNo ?? undefined}
                  >
                    {isChange ? (
                      <button
                        type="button"
                        className={isPicked ? `${css.lineStageCheckbox} ${css.lineStageCheckboxChecked}` : css.lineStageCheckbox}
                        aria-pressed={isPicked}
                        aria-label={`${staged ? '取消暂存' : '暂存'}第 ${String((line.oldNo ?? line.newNo) ?? 0)} 行`}
                        data-line-stage-checkbox=""
                        onClick={() => { toggleLine(hunk, line) }}
                      >
                        {isPicked && <Check size={9} strokeWidth={2.4} />}
                      </button>
                    ) : (
                      <span className={css.lineStageCheckboxSlot} />
                    )}
                    <span className={css.lineStageLn} data-line-stage-old-no="">{line.oldNo ?? ''}</span>
                    <span className={css.lineStageLn} data-line-stage-new-no="">{line.newNo ?? ''}</span>
                    <span
                      className={`${css.lineStageSign} ${line.type === '+' ? css.lineStageSignAdd : line.type === '-' ? css.lineStageSignDel : ''}`}
                      data-line-stage-sign=""
                    >
                      {line.type === '+' ? '+' : line.type === '-' ? '−' : ' '}
                    </span>
                    <span className={css.lineStageCode} data-line-stage-code="">{line.text}</span>
                  </div>
                )
              })}
            </div>
          )
        })}
        {/* stage-hint `c2oGx`：h30 · pad[0,12] · Inter 11 `$label-tertiary`。 */}
        <div className={css.lineStageHint} data-line-stage-hint="">
          点击行首方框按行暂存 / 取消暂存；hunk 标题右侧可整块暂存或放弃。
        </div>
      </div>
    </div>
  )
}
