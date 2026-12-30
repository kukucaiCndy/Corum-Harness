/**
 * 编辑器面包屑（`编辑器.pen` v1 `AwxGU`）。
 *
 * 子节点顺序严格对齐稿面：
 * `folder-open` → 目录 → `chevron-right` → 文件名（→ `chevron-right` → 符号 → `corner-down-right` → 行 N）
 * → `sp`（弹性占位）→「diff · +N −M」（diff tab，`f1ez7`）或外部改动段 `eWP61`（`externalChangeLabel`）或「N 处引用」（普通代码 tab，光标在词上时）
 * → 只读段 `pfrRj`（`readonlyLabel`，独立并存、窄栏保留）
 * → 查找计数段 `gMeNc`（`findCountLabel`「{i} / {总} 匹配」，查找横幅打开时显示，插在只读段之后、`nav-history` 之前）
 * → `nav-history`（最后一个子节点，钉在最右缘）。
 *
 * 回溯 `nav-history` 两态（稿面完整形态 4 子节点 vs 窄形态 `nav-history（窄）` 2 子节点）：
 * 用 `ResizeObserver` 观察 `.crumb` 自身容器宽度，≤ `BREADCRUMB_NARROW_MAX_WIDTH` 时切换为窄形态
 * （只渲染两枚 22×22 箭头钮，不渲染「回溯」文字与计数，并给前面的文字段启用收缩 + ellipsis，
 * 防止 `.crumb` 的 `overflow: hidden` 裁掉右侧按钮）。
 */
import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, ChevronRight, CornerDownRight, FolderOpen } from 'lucide-react'
import css from './EditorColumn.module.css'
import { isExternalPreviewPath } from '../../shared/preview-path.ts'
import type { NavHistoryState, WordOccurrenceCount } from './breadcrumb-nav.ts'

/**
 * 窄形态阈值：稿面窄栏为「分栏 272｜272」（编辑区约 272px 宽），完整形态在 545 与 826。
 * 取 340px：高于 272 且留有余量（窄栏拖宽到 ~340 仍不会挤掉右侧两钮），又远低于 545（两栏差 >200px）。
 */
export const BREADCRUMB_NARROW_MAX_WIDTH = 340

export interface EditorBreadcrumbProps {
  projectRoot: string
  activePath: string
  activeTitle: string
  symbol: { name: string; line: number } | null
  refCount: WordOccurrenceCount | null
  /** diff tab 的计数文案（`diff · +N −M`，稿面 `f1ez7`）；非 diff tab 或不传时不显示。 */
  diffCountLabel?: string | null | undefined
  /** 外部改动段文案（稿面 `eWP61` 位置：spacer 之后、nav-history 之前）；传入字符串即显示为按钮，不传/空串不显示。 */
  externalChangeLabel?: string | null | undefined
  /** 点击外部改动段的回调（用于重新展开已关闭的冲突横幅）。 */
  onExternalChangeClick?: (() => void) | undefined
  /** 只读大文件段文案（稿面 `pfrRj`：`只读 · {大小}` 或 `只读`）；spacer 之后、nav-history 之前独立显示，窄栏保留。 */
  readonlyLabel?: string | null | undefined
  /** 点击只读段的回调（用于重新展开已关闭的只读横幅）。 */
  onReadonlyClick?: (() => void) | undefined
  /** 查找计数文案（稿面 `gMeNc`「{i} / {总} 匹配」，查找横幅打开时传值；关闭/不传时不显示）。 */
  findCountLabel?: string | null | undefined
  navHistory: NavHistoryState
  onJumpNavHistory: (delta: -1 | 1) => void
  /** F5 / 点击符号切换参考浏览器（稿面动作表 `切换参考浏览器`：F5 / 面包屑符号）。 */
  onToggleReferences?: (() => void) | undefined
}

export function EditorBreadcrumb({ projectRoot, activePath, activeTitle, symbol, refCount, diffCountLabel, externalChangeLabel, onExternalChangeClick, readonlyLabel, onReadonlyClick, findCountLabel, navHistory, onJumpNavHistory, onToggleReferences }: EditorBreadcrumbProps): React.ReactElement {
  const crumbRef = useRef<HTMLDivElement | null>(null)
  const [narrow, setNarrow] = useState(false)

  useEffect(() => {
    const el = crumbRef.current
    if (el === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? el.getBoundingClientRect().width
      if (width > 0) setNarrow(width <= BREADCRUMB_NARROW_MAX_WIDTH)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const external = isExternalPreviewPath(activePath)
  const parts = activePath.split('/').filter(Boolean)
  const dirs = parts.slice(0, -1)
  const filePart = parts[parts.length - 1] ?? activeTitle
  const backDisabled = navHistory.index <= 0
  const forwardDisabled = navHistory.index < 0 || navHistory.index >= navHistory.entries.length - 1

  return (
    <div ref={crumbRef} className={css.crumb} data-editor-breadcrumb="" data-narrow={narrow ? 'true' : 'false'}>
      <span className={css.crumbIcon}><FolderOpen size={11} strokeWidth={1.8} /></span>
      {external ? (
        <span className={css.crumbCurrent}>{activeTitle}</span>
      ) : (
        <>
          <span className={css.crumbDir} title={projectRoot}>
            {dirs.length > 0 ? `${dirs.join('/')}/` : './'}
          </span>
          <span className={css.crumbSep}><ChevronRight size={11} strokeWidth={1.8} /></span>
          <span className={css.crumbCurrent}>{filePart}</span>
          {symbol != null && (
            <>
              <span className={css.crumbSep}><ChevronRight size={11} strokeWidth={1.8} /></span>
              {onToggleReferences !== undefined ? (
                <button type="button" className={css.crumbSymbolLink} title="切换参考浏览器（F5）" onClick={onToggleReferences}>{symbol.name}</button>
              ) : (
                <span className={css.crumbSymbol}>{symbol.name}</span>
              )}
              <span className={css.crumbIcon}><CornerDownRight size={11} strokeWidth={1.8} /></span>
              <span className={css.crumbLine}>行 {symbol.line}</span>
            </>
          )}
        </>
      )}
      <div className={css.spacer} data-crumb-spacer="" />
      {/* spacer 之后三选一互斥：diff 计数（`f1ez7`）→ 外部改动段（`eWP61`）→ 引用计数；外部改动是数据冲突状态，优先级高于符号引用计数。 */}
      {diffCountLabel != null ? (
        <span className={css.crumbDiffCount} data-crumb-diff-count="">{diffCountLabel}</span>
      ) : externalChangeLabel != null && externalChangeLabel !== '' ? (
        <button
          type="button"
          className={css.crumbExternal}
          data-crumb-external-change=""
          title="查看外部改动提示"
          onClick={onExternalChangeClick}
        >{externalChangeLabel}</button>
      ) : refCount !== null && !narrow ? (
        <span className={css.crumbRef} data-crumb-ref="">{refCount.truncated ? `${refCount.count}+` : refCount.count} 处引用</span>
      ) : null}
      {/* 只读段 `pfrRj`：只读是文件固有属性，与 diff / 外部冲突 / 引用计数不同维度，故在互斥槽之后独立并存；
          窄栏（`narrow`）也保留（只读状态比「N 处引用」更重要，且短文案不占多少宽度），点击可再唤出横幅。 */}
      {readonlyLabel != null && readonlyLabel !== '' ? (
        <button
          type="button"
          className={css.crumbExternal}
          data-crumb-readonly=""
          title="查看只读提示"
          onClick={onReadonlyClick}
        >{readonlyLabel}</button>
      ) : null}
      {/* 查找计数段 `gMeNc`（`{i} / {总} 匹配`）：查找是临时操作态，不挤掉数据安全/只读等固有状态——
          与互斥槽（diff > external > ref）及只读段并存，位于只读段之后、`nav-history` 之前（稿面 `o2uaI` sp 之后、`FwntL` 之前），关闭即隐藏。 */}
      {findCountLabel != null && findCountLabel !== '' ? (
        <span className={css.crumbFindCount} data-crumb-find-count="">{findCountLabel}</span>
      ) : null}
      <span className={css.crumbNav} data-nav-history="" data-compact={narrow ? 'true' : 'false'}>
        {!narrow && <span>回溯</span>}
        <button
          type="button"
          className={`${css.navBtn} ${css.navBtnBack}`}
          aria-label="回溯上一条"
          title="回溯上一条"
          disabled={backDisabled}
          onClick={() => onJumpNavHistory(-1)}
        >
          <ArrowLeft size={12} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className={css.navBtn}
          aria-label="回溯下一条"
          title="回溯下一条"
          disabled={forwardDisabled}
          onClick={() => onJumpNavHistory(1)}
        >
          <ArrowRight size={12} strokeWidth={1.8} />
        </button>
        {/* 稿面 `EcFGL`：纯数字回溯栈长度（`12`），非 `当前序号/总数`。 */}
        {!narrow && (
          <span className={css.crumbCount}>{String(navHistory.entries.length)}</span>
        )}
      </span>
    </div>
  )
}
