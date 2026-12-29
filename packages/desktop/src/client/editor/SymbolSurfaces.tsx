/**
 * 参考浏览器 + 底部上下文窗（`编辑器.pen` v1 `xxVBF` / `WmQHA` 与 `d6Vs9F` / `FH94G` / `hnH6p` 对账）。
 *
 * 数据来源与降级（绝不编造跨文件引用或函数体）：
 * - 参考浏览器：当前 Monaco 模型（`inmemory://`）内的整词匹配（`readWordOccurrencesInModel`，
 *   与面包屑「N 处引用」的 `countWordOccurrencesInModel` 同一 `findMatches` 参数，计数同源）。
 *   跨文件引用拿不到（模型未传 uri、未开 `setEagerModelSync`、未配 moduleResolution）⇒ 只列当前文件一组，
 *   不伪造其它文件；光标不在词上（引用集为空）⇒ 不显示参考浏览器。
 * - 底部上下文窗：TS worker `getNavigationTree` 拿当前最深符号范围（`readSymbolWithBodyAtCursor`）
 *   截取完整函数体行；拿不到符号范围 ⇒ 不显示上下文窗。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { AlignLeft, ArrowLeft, ArrowRight, ChevronDown, CornerDownRight, FolderOpen, Search, X } from 'lucide-react'
import css from './SymbolSurfaces.module.css'
import type { NavHistoryState, WordOccurrenceCount, WordOccurrenceItem } from './breadcrumb-nav.ts'
import { CONTEXT_WINDOW_DEFAULT_HEIGHT, clampContextWindowHeight } from './symbol-surfaces-state.ts'

export interface ReferenceBrowserProps {
  /** 当前文件路径（相对项目根，如 `/src/service.ts`）。 */
  activePath: string
  symbolName: string
  occurrences: readonly WordOccurrenceItem[]
  /** 与面包屑同源的引用计数（达到上限时 `truncated: true` ⇒ `999+`）。 */
  refCount: WordOccurrenceCount | null
  onRevealLine: (line: number) => void
  onClose: () => void
  onSearch?: () => void
}

export function ReferenceBrowser({ activePath, symbolName, occurrences, refCount, onRevealLine, onClose, onSearch }: ReferenceBrowserProps): React.ReactElement {
  const normalized = activePath.replace(/\\/g, '/')
  const slash = normalized.lastIndexOf('/')
  const dir = slash >= 0 ? `${normalized.slice(0, slash + 1).replace(/^\/+/, '')}` : ''
  const fileName = slash >= 0 ? normalized.slice(slash + 1) : normalized
  const countLabel = refCount !== null
    ? `${refCount.truncated ? `${refCount.count}+` : refCount.count} 处`
    : `${occurrences.length} 处`

  return (
    <section className={css.refBrowser} data-reference-browser="" aria-label="参考">
      <div className={css.refHead}>
        <CornerDownRight size={11} strokeWidth={1.8} className={css.refIconTertiary} />
        <span className={css.refTitle}>参考</span>
        <div className={css.refSpacer} />
        <button type="button" className={css.refIconBtn} aria-label="收起参考浏览器" title="收起参考浏览器" onClick={onClose}>
          <ChevronDown size={11} strokeWidth={1.8} className={css.refIconTertiary} />
        </button>
        <button type="button" className={css.refIconBtn} aria-label="在参考中搜索" title="在参考中搜索" onClick={onSearch}>
          <Search size={11} strokeWidth={1.8} className={css.refIconTertiary} />
        </button>
      </div>
      <div className={css.refSymbol}>
        <span className={css.refSymbolName}>{symbolName}()</span>
        <ChevronDown size={11} strokeWidth={1.8} className={css.refIconTertiary} />
        <div className={css.refSpacer} />
        <span className={css.refCount}>{countLabel}</span>
      </div>
      <div className={css.refGroups} data-ref-groups="">
        <div className={css.refGroup} data-ref-file={activePath}>
          <div className={css.refFile}>
            <FolderOpen size={11} strokeWidth={1.8} className={css.refIconTertiary} />
            {dir !== '' && <span className={css.refDir}>{dir}</span>}
            <span className={css.refFileName}>{fileName}</span>
          </div>
          {occurrences.map((item, idx) => (
            <button
              key={`${item.line}:${item.column}:${idx}`}
              type="button"
              className={css.refLoc}
              data-ref-loc=""
              title={`第 ${item.line} 行`}
              onClick={() => onRevealLine(item.line)}
            >
              <span className={css.refDot} />
              <span className={css.refSnippet}>{item.snippet}</span>
              <span className={css.refLine}>{item.line}</span>
            </button>
          ))}
        </div>
      </div>
      <div className={css.refBodySpacer} />
    </section>
  )
}

/** 把回溯时间差格式化为中文相对时间（不伪造「2 分钟前」）。 */
export function formatRelativeMinutes(deltaMs: number): string {
  if (!Number.isFinite(deltaMs) || deltaMs < 60_000) return '刚刚'
  const minutes = Math.floor(deltaMs / 60_000)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  return `${hours} 小时前`
}

export interface ContextWindowProps {
  symbolName: string
  /** 声明行号（符号起始行）。 */
  declLine: number
  /** 完整函数体代码行（按行切分，不删行）。 */
  bodyLines: readonly string[]
  navHistory: NavHistoryState
  /** 最近一次入栈时间戳（ms）；无则省略「N 分钟前」段。 */
  navLatestAt: number | null
  onJumpNavHistory: (delta: -1 | 1) => void
  onClose: () => void
}

export function ContextWindow({ symbolName, declLine, bodyLines, navHistory, navLatestAt, onJumpNavHistory, onClose }: ContextWindowProps): React.ReactElement {
  // 30s 刷新一次相对时间显示（避免停留页面后时间文案一直停在「刚刚」）。
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])
  // 上下文窗高度：默认 225，顶边透明命中区上下拖拽（只改自身高度，不重排其它节点），双击复位 225。
  const [height, setHeight] = useState(CONTEXT_WINDOW_DEFAULT_HEIGHT)
  const heightRef = useRef(height)
  heightRef.current = height
  useEffect(() => () => {
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
  }, [])
  const onResizeMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    const handle = e.currentTarget
    const startY = e.clientY
    const startHeight = heightRef.current
    // setPointerCapture 在合成事件 / 指针已释放时可能抛 NotFoundError，必须 try/catch；另有 window 级监听兜底。
    const pointerId = (e.nativeEvent as Partial<PointerEvent>).pointerId
    try { if (pointerId !== undefined) handle.setPointerCapture(pointerId) } catch { /* 忽略捕获失败，走 window 监听 */ }
    const prevCursor = document.body.style.cursor
    const prevUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'ns-resize'
    document.body.style.userSelect = 'none'
    const onMove = (ev: MouseEvent): void => {
      ev.preventDefault()
      setHeight(clampContextWindowHeight(startHeight + (startY - ev.clientY)))
    }
    const onUp = (): void => {
      window.removeEventListener('mousemove', onMove, true)
      window.removeEventListener('mouseup', onUp, true)
      try { if (pointerId !== undefined) handle.releasePointerCapture(pointerId) } catch { /* 已释放时忽略 */ }
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevUserSelect
    }
    window.addEventListener('mousemove', onMove, true)
    window.addEventListener('mouseup', onUp, true)
  }, [])
  const onResizeDoubleClick = useCallback((): void => {
    setHeight(CONTEXT_WINDOW_DEFAULT_HEIGHT)
  }, [])
  const backDisabled = navHistory.index <= 0
  const forwardDisabled = navHistory.index < 0 || navHistory.index >= navHistory.entries.length - 1
  // 「最近」指回溯可回到的上一处浏览位置（栈 index-1；栈底时退回当前栈项）。
  const latest = navHistory.entries[navHistory.index > 0 ? navHistory.index - 1 : navHistory.index]
  const navText = latest !== undefined
    ? `回溯 · 最近：${latest.path.split('/').pop() ?? latest.path} ↵${navLatestAt !== null ? ` · ${formatRelativeMinutes(now - navLatestAt)}` : ''}`
    : '回溯 · 暂无记录'

  return (
    <>
      <div
        className={css.ctxResizeHandle}
        data-ctx-resize-handle=""
        role="separator"
        aria-orientation="horizontal"
        aria-label="调节上下文窗高度（双击复位）"
        title="拖拽调节上下文窗高度，双击复位"
        onMouseDown={onResizeMouseDown}
        onDoubleClick={onResizeDoubleClick}
      />
      <section className={css.ctxWindow} data-context-window="" aria-label="上下文" style={{ height }}>
      <div className={css.ctxHead}>
        <AlignLeft size={12} strokeWidth={1.8} className={css.ctxIconTertiary} />
        <span className={css.ctxTitle}>上下文</span>
        <CornerDownRight size={11} strokeWidth={1.8} className={css.ctxAccentIcon} />
        <span className={css.ctxSymbol}>{symbolName}</span>
        <span className={css.ctxDecl}>声明 {declLine}</span>
        <div className={css.refSpacer} />
        <span className={css.ctxNavText} title={navText}>{navText}</span>
        <button
          type="button"
          className={css.ctxNavBtn}
          aria-label="回溯上一条"
          title="回溯上一条"
          disabled={backDisabled}
          onClick={() => onJumpNavHistory(-1)}
        >
          <ArrowLeft size={13} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className={`${css.ctxNavBtn} ${css.ctxNavBtnTransparent}`}
          aria-label="回溯下一条"
          title="回溯下一条"
          disabled={forwardDisabled}
          onClick={() => onJumpNavHistory(1)}
        >
          <ArrowRight size={13} strokeWidth={1.8} />
        </button>
        <div className={css.ctxSep} />
        <button type="button" className={`${css.ctxNavBtn} ${css.ctxNavBtnTransparent} ${css.ctxCloseBtn}`} aria-label="收起上下文" title="收起上下文" onClick={onClose}>
          <X size={13} strokeWidth={1.8} />
        </button>
      </div>
      <div className={css.ctxCode} data-ctx-code="">
        {bodyLines.map((line, idx) => (
          <div key={idx} className={css.ctxLine} data-ctx-line={declLine + idx}>{line || ' '}</div>
        ))}
      </div>
      </section>
    </>
  )
}
