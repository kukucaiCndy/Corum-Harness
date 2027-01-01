/**
 * S15「Stash」视图（`编辑器.pen` `eQukx` → `iNlwT`，2026-12-31 稿面）。
 *
 * ## 规格（自 `.pen` `eQukx` 逐节点核对）
 *
 * - 826 全宽独占覆盖层（与 S8 / S12 / S13 / S14 / S16 / S18 同一套 `.stashView` 绝对定位
 *   口径）；外层 `$glass-1`、vertical、clip。
 * - 头 `ijWYw`：h36 · bottom 1px `$glass-border` · gap 8 · pad[0,12]：
 *   `arrow-left` 返回源代码管理 26×26（14×14）；标题「Stash」Inter 12.5/600
 *   `$label-primary`；数量 chip `Taqyd` h22 · 1px `$glass-border` · `$glass-2` ·
 *   gap 5 · pad[0,8]（稿面 r999 → 本项目一律 r0）：`archive` 11 `$file-json` +
 *   `N 条 stash` Inter 11 `$label-secondary`；右端刷新 / 更多 各 26×26（14×14）。
 * - toolbar `wI2vw`：h46 · gap 10 · pad[8,12] · center：info Inter 11.5
 *   `$label-tertiary`（`工作区有 N 个未暂存改动`）+ 新建 Stash（h28 · `$brand-primary` ·
 *   gap 5 · pad[0,10] · `plus` 12 + 文案 11.5/600 `$label-on-brand`）。
 * - body `bCdF5`：fill · vertical · gap 12 · pad[6,12] · clip（本实现纵向滚动）：
 *   · stash 卡：1px `$glass-border` · `$glass-1` · vertical · gap 8 · pad 12：
 *     row gap 10 center：`archive` 15 `$file-json` + col（gap 2：标题 Inter 12.5/600
 *     `$label-primary`；meta Inter 11 `$label-tertiary` = `分支 · stash@{N} · N 个改动 ·
 *     时间`）+ 弹出（h26 · 1px `$brand-border-30` · `$accent-tint` · 11/600 `$brand-accent`）
 *     + 应用（h26 · 1px `$glass-border` · `$glass-1` · 11 `$label-secondary`）
 *     + 删除（h26 · pad[0,9] · 11 `$state-error`，本实现加 hover 危险底以明确危险动作）；
 *     files：`$bg-deep` · gap 16 · pad[6,8] · center：逐文件 `file-code` 11 + 路径 JetBrains
 *     Mono 10.5 `$label-secondary` + 统计 Mono 10.5 `$label-tertiary`（`+14 −3`）；
 *   · hint `XDAO0`：Inter 11 `$label-tertiary`（稿面原文）。
 * - 危险动作：删除必须经 `EditorColumn` 的统一 `ConfirmDialog`（`danger:true`）二次确认，
 *   取消不发任何请求；弹出钮 title 明确「应用后该条目会从列表移除」。
 * - 全部 CSS `border-radius: 0`（visual-tokens 守门只允许全文件 2 处 999px，已用在别处）。
 *
 * ## 只读与数据来源
 *
 * 本组件不直接发请求（数据与回调由 `EditorColumn` 注入，便于单测）：列表来自 host
 * 只读接口 `gitCore/stashList`；新建 / 应用 / 弹出 / 删除分别对应 `gitCore/stashPush` /
 * `stashApply` / `stashPop` / `stashDrop`。写失败（含冲突）由 `error` prop 显示为明确
 * 错误条，不静默。
 *
 * @module corum-desktop/client/editor/StashView
 */

import { useState } from 'react'
import { Archive, ArrowLeft, Ellipsis, FileCode, Plus, RefreshCw } from 'lucide-react'
import css from './EditorColumn.module.css'
import { stashCountText, stashFileStatText, stashMetaText, stashToolbarInfo, type StashListData } from './stash.ts'

/** Stash 屏的停用钮 / 危险动作文案（与 S8 / S12 / S13 / S14 / S16 / S18 同一约定）。 */
export const STASH_DISABLED_TITLES = {
  more: '更多操作尚未接入（Stash 本阶段只做列表 / 新建 / 应用 / 弹出 / 删除）',
  pop: '弹出（应用并删除该条 stash：应用后该条目会从列表移除）',
  apply: '应用（应用但保留该条 stash）',
  drop: '删除（永久删除该条 stash，不可恢复）',
  refresh: '刷新 Stash 列表',
} as const

/** 视图内的写操作回调（由 `EditorColumn` 注入；组件本身不直接发请求，便于单测注入假实现）。 */
export interface StashActions {
  /** 新建 Stash（说明可为空 ⇒ git 默认 WIP 说明；默认不含未跟踪文件）。 */
  onPush: (message: string) => void
  /** 应用（保留条目）。 */
  onApply: (ref: string) => void
  /** 弹出（应用并删除条目）。 */
  onPop: (ref: string) => void
  /** 请求删除（**由 `EditorColumn` 弹二次确认**；取消不发请求）。 */
  onRequestDrop: (ref: string) => void
  /** 只读刷新列表。 */
  onRefresh: () => void
}

export interface StashViewProps {
  /** 列表数据（`null` = 尚未拉到）。 */
  data: StashListData | null
  /** 正在加载（首次 / 刷新）。 */
  loading?: boolean
  /** 上一次写操作的明确错误文案（含 pop 冲突：条目已保留、请手动处理）。 */
  error: string | null
  /** 当前工作区未暂存改动数（工具栏 info）。 */
  unstagedCount: number
  /** 写操作进行中（防重复点）。 */
  busy?: boolean
  /** 写操作回调。 */
  actions: StashActions
  /** 返回源代码管理（头部 `arrow-left`）。 */
  onBack: () => void
}

/** S15 Stash 视图。 */
export function StashView({
  data,
  loading = false,
  error,
  unstagedCount,
  busy = false,
  actions,
  onBack,
}: StashViewProps): React.ReactElement {
  const [pushOpen, setPushOpen] = useState(false)
  const [message, setMessage] = useState('')
  const stashes = data?.stashes ?? []
  const isRepo = data?.isRepo ?? null
  const headExists = data?.headExists !== false
  const dataError = data !== null && data.success === false
    ? (data.error ?? '读取 Stash 列表失败')
    : null
  const errorText = error ?? dataError
  const newDisabled = busy || data === null || isRepo !== true || !headExists
  const newTitle = data === null
    ? '正在读取 Stash 列表…'
    : isRepo !== true
      ? '当前工作区不是 git 仓库'
      : !headExists
        ? '空仓库（尚无提交），无法创建 Stash'
        : '新建 Stash（只保存已跟踪文件的改动，未跟踪文件不会被 Stash）'
  const submitPush = (): void => {
    if (busy || newDisabled) return
    // 说明留空交给 host 走 git 默认 WIP 说明；副本保留在本地状态里只用于输入框。
    const text = message.trim()
    setPushOpen(false)
    setMessage('')
    actions.onPush(text)
  }
  return (
    <div className={css.stashView} data-stash-view="">
      {/* 头 `ijWYw`：arrow-left 返回源代码管理 + 标题 Stash + 数量 chip + 刷新 / 更多 */}
      <div className={css.stashHead} data-stash-head="">
        <button
          type="button"
          className={`${css.stashHeadBtn} ${css.stashHeadBack}`}
          aria-label="返回源代码管理"
          title="返回源代码管理"
          data-stash-back=""
          onClick={onBack}
        >
          <ArrowLeft size={14} strokeWidth={1.8} />
        </button>
        <span className={css.stashTitle}>Stash</span>
        <span className={css.stashChip} data-stash-count-chip="">
          <span className={css.stashChipIcon}><Archive size={11} strokeWidth={1.8} /></span>
          <span className={css.stashChipText} data-stash-count="">{stashCountText(stashes.length)}</span>
        </span>
        <span className={css.spacer} />
        <button
          type="button"
          className={css.stashHeadBtn}
          aria-label="刷新 Stash 列表"
          title={STASH_DISABLED_TITLES.refresh}
          data-stash-refresh=""
          onClick={actions.onRefresh}
        >
          <RefreshCw size={14} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className={css.stashHeadBtn}
          disabled
          title={STASH_DISABLED_TITLES.more}
          aria-label="更多"
          data-stash-more=""
        >
          <Ellipsis size={14} strokeWidth={1.8} />
        </button>
      </div>
      {/* toolbar `wI2vw`：工作区改动 info + 新建 Stash */}
      <div className={css.stashToolbar} data-stash-toolbar="">
        <span className={css.stashToolbarInfo} data-stash-info="">{stashToolbarInfo(unstagedCount)}</span>
        <span className={css.spacer} />
        <button
          type="button"
          className={css.stashNewBtn}
          disabled={newDisabled}
          title={newTitle}
          aria-label="新建 Stash"
          data-stash-new=""
          onClick={() => { if (!newDisabled) setPushOpen(v => !v) }}
        >
          <Plus size={12} strokeWidth={1.8} />
          <span>新建 Stash</span>
        </button>
      </div>
      {/* 新建说明输入（稿面无展开态；点「新建 Stash」后就地展开一行，回车确认 / Esc 取消） */}
      {pushOpen && (
        <div className={css.stashPushForm} data-stash-push-form="">
          <input
            type="text"
            className={css.stashPushInput}
            placeholder="Stash 说明（可选，留空用默认 WIP 说明）"
            aria-label="Stash 说明"
            data-stash-message-input=""
            value={message}
            onChange={e => { setMessage(e.target.value) }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { submitPush() }
              if (e.key === 'Escape') { setPushOpen(false); setMessage('') }
            }}
          />
          <button
            type="button"
            className={css.stashPushBtn}
            disabled={busy}
            data-stash-push-confirm=""
            onClick={submitPush}
          >创建</button>
          <button
            type="button"
            className={css.stashPushCancel}
            data-stash-push-cancel=""
            onClick={() => { setPushOpen(false); setMessage('') }}
          >取消</button>
        </div>
      )}
      {/* 写失败 / 冲突的错误条（明确文案；冲突时说明条目已保留、请手动处理） */}
      {errorText !== null && (
        <div className={css.stashError} data-stash-error="" role="alert">{errorText}</div>
      )}
      {/* stash-body `bCdF5`：卡片列表 / 加载态 / 空态 / hint */}
      <div className={css.stashBody} data-stash-body="">
        {data === null && (
          <div className={css.stashState} data-stash-loading="">
            {loading ? '正在读取 Stash 列表…' : '尚未读取 Stash 列表'}
          </div>
        )}
        {data !== null && data.isRepo === false && (
          <div className={css.stashState} data-stash-empty="no-repo">当前工作区不是 git 仓库</div>
        )}
        {data !== null && data.isRepo === true && data.success === true && stashes.length === 0 && (
          <div className={css.stashState} data-stash-empty="none">还没有 Stash 条目</div>
        )}
        {stashes.map(entry => (
          <div
            key={entry.ref}
            className={css.stashCard}
            data-stash-card={entry.ref}
            data-stash-index={entry.index}
          >
            <div className={css.stashCardRow} data-stash-row="">
              <span className={css.stashCardIcon}><Archive size={15} strokeWidth={1.8} /></span>
              <div className={css.stashCardCol}>
                <span className={css.stashCardTitle} data-stash-message={entry.ref}>{entry.message}</span>
                <span className={css.stashCardMeta} data-stash-meta={entry.ref}>{stashMetaText(entry)}</span>
              </div>
              <button
                type="button"
                className={css.stashPopBtn}
                disabled={busy}
                title={STASH_DISABLED_TITLES.pop}
                data-stash-action="pop"
                data-stash-ref={entry.ref}
                onClick={() => { if (!busy) actions.onPop(entry.ref) }}
              >弹出</button>
              <button
                type="button"
                className={css.stashApplyBtn}
                disabled={busy}
                title={STASH_DISABLED_TITLES.apply}
                data-stash-action="apply"
                data-stash-ref={entry.ref}
                onClick={() => { if (!busy) actions.onApply(entry.ref) }}
              >应用</button>
              <button
                type="button"
                className={css.stashDangerBtn}
                disabled={busy}
                title={STASH_DISABLED_TITLES.drop}
                data-stash-action="drop"
                data-stash-danger="true"
                data-stash-ref={entry.ref}
                onClick={() => { if (!busy) actions.onRequestDrop(entry.ref) }}
              >删除</button>
            </div>
            <div className={css.stashFiles} data-stash-files="">
              {entry.files.map(file => (
                <div className={css.stashFileRow} key={file.path} data-stash-file={file.path} title={file.path}>
                  <FileCode size={11} strokeWidth={1.8} className={css.stashFileIcon} />
                  <span className={css.stashFileName}>{file.path}</span>
                  <span className={css.stashFileStat} data-stash-file-stat={file.path}>{stashFileStatText(file)}</span>
                </div>
              ))}
              {entry.files.length === 0 && (
                <div className={css.stashFileEmpty} data-stash-file-empty="">没有改动文件</div>
              )}
            </div>
          </div>
        ))}
        {/* hint `XDAO0`：稿面原文 */}
        <div className={css.stashHint} data-stash-hint="">
          弹出 = 应用并删除该条 stash；应用 = 应用但保留。Stash 只保存已跟踪文件的改动。
        </div>
      </div>
    </div>
  )
}
