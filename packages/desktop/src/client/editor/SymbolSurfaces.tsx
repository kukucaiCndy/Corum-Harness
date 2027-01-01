/**
 * 参考引用手风琴（S9 `WmQHA` 展开态）+ 底部「定义预览」（S9 `d6Vs9F` / `w8VGj` / `E2Xg2F`）。
 *
 * 20:20 版稿面对账口径：
 * - 手风琴：常驻资源管理器底部，默认折叠 28px（`ckJ3N`），展开头 28（`GvhvB`）+ symbol 条 36（`IOj86`）+
 *   按文件分组列表 `V10imT`（file-head 24 + loc 行 24 类型标签 + 底部交互提示 `OQJbv`）。
 * - 数据来源：`cross-file-references.ts` 的 `groups`（跨文件 `definition/import/call/unknown` 分组），
 *   数据层不可用时由 `EditorColumn` 回落单文件整词匹配（`kind: 'unknown'`）。`unknown` 行不丢弃（与 `totalCount` 对账），
 *   标签给中性灰样式 `其它`（详见交付说明：不伪造「导入」分类、不留无标签缩进歧义）。
 * - 定义预览：默认收起，F6 或单击引用行按需打开；展示被点处前后各 6 行（`sliceContextAroundLine`）而非整段函数体，
 *   语法色用 Monaco `editor.tokenize` 真 token 分类映射到 corum 三色 token，词高亮 `#F0B25C40` 与 F8 联动。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronsDownUp, ChevronRight, Code, MessageSquarePlus, Pin, SlidersHorizontal, X } from 'lucide-react'
import css from './SymbolSurfaces.module.css'
import type { ReferenceKind } from './cross-file-references.ts'
import {
  CONTEXT_WINDOW_DEFAULT_HEIGHT,
  REFERENCE_KIND_LABEL,
  clampContextWindowHeight,
  type ReferenceGroupWithPath,
} from './symbol-surfaces-state.ts'

export interface ReferenceTargetLocation {
  /** corumFs 工作区相对路径（形如 `/src/service.ts`）。 */
  path: string
  /** 原始文件 URI（`file://...` 或相对路径字符串）。 */
  uri: string
  line: number
  column: number
}

export interface ReferenceBrowserProps {
  /** 当前主文件路径（`data-ref-file` 当前文件标记用）。 */
  activePath: string
  symbolName: string
  /** 多文件分组引用（来自 `cross-file-references.ts` 或单文件回落）。 */
  groups: readonly ReferenceGroupWithPath[]
  /** 是否已锁定（钉住当前符号引用快照）。 */
  pinned: boolean
  onTogglePin: () => void
  /** 头部 chevron 点击 → 折叠回常驻 28px（统一调 `setRefExpanded` 切换）。 */
  onToggleExpanded: () => void
  /** 单击 loc：在底部「定义预览」看前后文（不跳主编辑器）。 */
  onPreviewItem: (target: ReferenceTargetLocation) => void
  /** 双击 loc：主编辑器 `openFile` + `revealWordOccurrence` 跳行。 */
  onJumpItem: (target: ReferenceTargetLocation) => void
}

/** 把引用行按过滤词筛选（匹配 snippet 或文件名，大小写不敏感；空词全保留）。 */
function filterGroups(groups: readonly ReferenceGroupWithPath[], query: string): ReferenceGroupWithPath[] {
  const q = query.trim().toLowerCase()
  if (q === '') return groups.map(g => g)
  return groups
    .map(g => ({
      ...g,
      items: g.items.filter(it => it.snippet.toLowerCase().includes(q) || g.path.toLowerCase().includes(q)),
    }))
    .filter(g => g.items.length > 0)
}

/** 路径拆为目录前缀（含末尾 `/`，无首 `/`）与文件名（对齐稿面 `src/services/` + `service.ts`）。 */
export function splitReferencePath(path: string): { dir: string; fileName: string } {
  const normalized = path.replace(/\\/g, '/')
  const slash = normalized.lastIndexOf('/')
  const dir = slash >= 0 ? normalized.slice(0, slash + 1).replace(/^\/+/, '') : ''
  const fileName = slash >= 0 ? normalized.slice(slash + 1) : normalized
  return { dir, fileName }
}

export function ReferenceBrowser({ activePath, symbolName, groups, pinned, onTogglePin, onToggleExpanded, onPreviewItem, onJumpItem }: ReferenceBrowserProps): React.ReactElement {
  const [collapsedUris, setCollapsedUris] = useState<Record<string, boolean>>({})
  const [filterOpen, setFilterOpen] = useState(false)
  const [filterQuery, setFilterQuery] = useState('')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)

  const visibleGroups = useMemo(() => filterGroups(groups, filterQuery), [groups, filterQuery])
  const totalCount = useMemo(() => visibleGroups.reduce((sum, g) => sum + g.items.length, 0), [visibleGroups])
  const fileCount = visibleGroups.length
  const countLabel = filterQuery.trim() !== ''
    ? `${totalCount} / ${groups.reduce((s, g) => s + g.items.length, 0)} 处 · ${fileCount} 文件`
    : `${totalCount} 处 · ${fileCount} 文件`
  const allCollapsed = visibleGroups.length > 0 && visibleGroups.every(g => collapsedUris[g.uri] === true)

  const toggleGroup = useCallback((uri: string): void => {
    setCollapsedUris(prev => ({ ...prev, [uri]: !prev[uri] }))
  }, [])
  const toggleCollapseAll = useCallback((): void => {
    setCollapsedUris(prev => {
      const next = { ...prev }
      const collapse = !allCollapsed
      for (const g of visibleGroups) next[g.uri] = collapse
      return next
    })
  }, [allCollapsed, visibleGroups])

  const symbolDisplay = symbolName === '' ? '—' : symbolName

  return (
    <section className={css.refBrowser} data-reference-browser="" aria-label="参考引用">
      {/* head `GvhvB`：h28 · pad[0,8,0,10] · gap 6 · bottom 1px `$glass-border` · chevron-down 12 + 标题 11.5/600 + Pin/过滤/全部折叠 24×24。 */}
      <div className={css.refHead} data-ref-head="">
        <button type="button" className={css.refChevronBtn} aria-label="收起参考手风琴" title="收起参考手风琴（F5）" onClick={onToggleExpanded}>
          <ChevronDown size={12} strokeWidth={1.8} className={css.refIconSecondary} />
        </button>
        <button type="button" className={css.refTitleBtn} title="切换参考手风琴（F5）" onClick={onToggleExpanded}>
          <span className={css.refTitle}>参考引用</span>
        </button>
        <div className={css.refSpacer} />
        <button
          type="button"
          className={`${css.refHeadBtn} ${pinned ? css.refHeadBtnOn : ''}`}
          aria-label={pinned ? '解除锁定符号' : '锁定符号'}
          aria-pressed={pinned}
          title={pinned ? '解除锁定符号（当前已 Pin）' : 'Pin 锁定当前符号引用'}
          onClick={onTogglePin}
        >
          <Pin size={12} strokeWidth={1.8} className={pinned ? css.refIconAccent : css.refIconSecondary} />
        </button>
        <button
          type="button"
          className={`${css.refHeadBtn} ${filterOpen ? css.refHeadBtnOn : ''}`}
          aria-label="过滤参考结果"
          aria-pressed={filterOpen}
          title="按代码片段或文件名过滤引用"
          onClick={() => { if (filterOpen) setFilterQuery(''); setFilterOpen(v => !v) }}
        >
          <SlidersHorizontal size={12} strokeWidth={1.8} className={filterOpen ? css.refIconAccent : css.refIconSecondary} />
        </button>
        <button
          type="button"
          className={css.refHeadBtn}
          aria-label="全部折叠"
          title={allCollapsed ? '展开全部文件分组' : '全部折叠文件分组'}
          disabled={visibleGroups.length === 0}
          onClick={toggleCollapseAll}
        >
          <ChevronsDownUp size={12} strokeWidth={1.8} className={css.refIconSecondary} />
        </button>
      </div>
      {/* symbol 条 `IOj86`：h36 · fill `$glass-2` · pad[0,10] · Mono 12/600 accent + 「已锁定」tag + 「N 处 · M 文件」。 */}
      <div className={css.refSymbol} data-ref-symbol="">
        <span className={css.refSymbolName}>{symbolDisplay}</span>
        {pinned && (
          <span className={css.refPinTag} data-ref-pin-tag="">已锁定</span>
        )}
        <div className={css.refSpacer} />
        <span className={css.refCount} data-ref-count="">{countLabel}</span>
      </div>
      {filterOpen && (
        <div className={css.refFilterBar} data-ref-filter-bar="">
          <input
            type="text"
            className={css.refFilterInput}
            value={filterQuery}
            placeholder="过滤引用片段 / 文件名…"
            aria-label="参考引用过滤词"
            onChange={e => setFilterQuery(e.target.value)}
          />
        </div>
      )}
      {/* references `V10imT`：gap 2 · pad[4,0] · 按文件分组 + 底部交互说明 `OQJbv`（`V10imT` 第 5 个子节点）。 */}
      <div className={css.refGroups} data-ref-groups="">
        {visibleGroups.length === 0 && (
          <div className={css.refEmpty} data-ref-empty="">
            {groups.length === 0 ? (symbolName === '' ? '光标移到符号上查看参考引用' : '当前符号暂无引用') : '无匹配过滤条件的引用'}
          </div>
        )}
        {visibleGroups.map((group) => {
          const { dir, fileName } = splitReferencePath(group.path)
          const collapsed = collapsedUris[group.uri] === true
          return (
            <div key={group.uri} className={css.refGroup} data-ref-file={group.path}>
              <button
                type="button"
                className={css.refFile}
                aria-expanded={!collapsed}
                aria-label={`${collapsed ? '展开' : '折叠'}文件分组 ${fileName}`}
                onClick={() => toggleGroup(group.uri)}
              >
                {collapsed
                  ? <ChevronRight size={10} strokeWidth={1.8} className={css.refFileChevron} />
                  : <ChevronDown size={10} strokeWidth={1.8} className={css.refFileChevron} />}
                {/* 稿面 `Y01ee`（4 个 file-head 全部）只有 5 个子节点：chevron → 目录名 → 文件名 →
                    spacer → 计数，**没有 Folder 图标**（多渲染会把目录名右推 15px）。 */}
                {dir !== '' && <span className={css.refDir}>{dir}</span>}
                <span className={css.refFileName}>{fileName}</span>
                <span className={css.refFileSpacer} />
                <span className={css.refFileCount} data-ref-file-count="">{group.items.length}</span>
              </button>
              {!collapsed && group.items.map((item, idx) => {
                const rowKey = `${group.uri}:${item.line}:${item.column}:${item.kind}:${idx}`
                const selected = selectedKey === rowKey
                const target: ReferenceTargetLocation = {
                  path: group.path || activePath,
                  uri: group.uri,
                  line: item.line,
                  column: item.column,
                }
                return (
                  <button
                    key={rowKey}
                    type="button"
                    className={`${css.refLoc} ${selected ? css.refLocSelected : ''}`}
                    data-ref-loc=""
                    data-ref-kind={item.kind}
                    data-ref-selected={selected ? 'true' : undefined}
                    aria-selected={selected}
                    title={`${fileName}:${item.line}:${item.column}（单击预览前后文，双击跳行）`}
                    onClick={() => {
                      setSelectedKey(rowKey)
                      onPreviewItem(target)
                    }}
                    onDoubleClick={() => onJumpItem(target)}
                  >
                    <span className={`${css.refTag} ${kindTagClass(item.kind, css)}`} data-ref-tag={item.kind}>{REFERENCE_KIND_LABEL[item.kind] ?? '其它'}</span>
                    <span className={css.refSnippet}>{item.snippet}</span>
                    <span className={css.refLine}>{item.line}</span>
                  </button>
                )
              })}
            </div>
          )
        })}
        <div className={css.refHint} data-ref-hint="">
          <span className={css.refHintText}>单击在底部「定义预览」查看上下文；双击在编辑器打开并跳行。</span>
        </div>
      </div>
    </section>
  )
}

function kindTagClass(kind: ReferenceKind, styles: Record<string, string>): string {
  if (kind === 'definition') return styles.refTagDefinition ?? ''
  if (kind === 'import') return styles.refTagImport ?? ''
  if (kind === 'call') return styles.refTagCall ?? ''
  return styles.refTagUnknown ?? ''
}

/** 语法 token 三档语义色（对齐 `monaco-theme.ts`：keyword → accent / string → success / comment → tertiary / 其余 primary）。 */
export type TokenTone = 'keyword' | 'string' | 'comment' | 'plain'

export function tokenTypeToTone(type: string): TokenTone {
  const head = type.split('.')[0] ?? ''
  if (head === 'keyword' || head === 'storage' || head.startsWith('keyword')) return 'keyword'
  if (head === 'string' || type.startsWith('string')) return 'string'
  if (head === 'comment' || type.startsWith('comment')) return 'comment'
  return 'plain'
}

interface RenderSegment {
  text: string
  tone: TokenTone
  highlighted: boolean
}

/** 对整段代码做 Monaco `tokenize` 再按行切片并叠加词高亮（纯函数，注入 tokenize 便于单测）。 */
export function buildHighlightedSegments(
  lines: readonly string[],
  tokenizeLineByLine: (text: string) => Array<{ offset: number; type: string }>,
  highlightWord: string | null,
): RenderSegment[][] {
  return lines.map((line) => {
    const rawTokens = tokenizeLineByLine(line)
    const base: Array<{ text: string; tone: TokenTone }> = []
    for (let i = 0; i < rawTokens.length; i++) {
      const start = rawTokens[i]!.offset
      const end = i + 1 < rawTokens.length ? rawTokens[i + 1]!.offset : line.length
      if (end > start) base.push({ text: line.slice(start, end), tone: tokenTypeToTone(rawTokens[i]!.type) })
    }
    if (base.length === 0 && line.length > 0) base.push({ text: line, tone: 'plain' })
    const word = highlightWord !== null && highlightWord !== '' ? highlightWord : null
    const out: RenderSegment[] = []
    for (const seg of base) {
      if (word === null) {
        out.push({ ...seg, highlighted: false })
        continue
      }
      const lower = seg.text.toLowerCase()
      const needle = word.toLowerCase()
      let cursor = 0
      let found = lower.indexOf(needle, cursor)
      while (found !== -1) {
        if (found > cursor) out.push({ text: seg.text.slice(cursor, found), tone: seg.tone, highlighted: false })
        out.push({ text: seg.text.slice(found, found + word.length), tone: seg.tone, highlighted: true })
        cursor = found + word.length
        found = lower.indexOf(needle, cursor)
      }
      if (cursor < seg.text.length) out.push({ text: seg.text.slice(cursor), tone: seg.tone, highlighted: false })
    }
    return out
  })
}

export interface ContextWindowProps {
  symbolName: string
  /** 来源路径（工作区相对 `/src/...` 或绝对路径）。 */
  sourcePath: string
  /** 当前定位行（预览高亮 `$accent-tint` 行）。 */
  focusLine: number
  /** `bodyLines[0]` 对应的文件行号。 */
  startLine: number
  /** 前后 5–8 行上下文行文本（非完整函数体）。 */
  bodyLines: readonly string[]
  languageId?: string
  /** F8 / 右键「全局高亮」当前词（开启时传入，否则 null）。 */
  highlightWord?: string | null
  pinned?: boolean
  onTogglePin?: () => void
  onReferenceToContext?: () => void
  onClose: () => void
}

export function ContextWindow({ symbolName, sourcePath, focusLine, startLine, bodyLines, languageId = 'typescript', highlightWord = null, pinned = false, onTogglePin, onReferenceToContext, onClose }: ContextWindowProps): React.ReactElement {
  // 定义预览高度：默认 210（稿面 `d6Vs9F` `height: 210`），顶边透明命中区上下拖拽，双击复位 210。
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

  // Monaco 真 token 着色（异步动态 import 主入口 seed；未就绪或异常时退化为无色纯文本，不伪造 token 色）。
  // 词高亮用 useMemo 同步叠加到 token 分段上：首帧即出现 `#F0B25C40` 高亮，不依赖异步 tokenize 完成时机。
  const [tokensByLine, setTokensByLine] = useState<Array<Array<{ offset: number; type: string }>> | null>(null)
  useEffect(() => {
    let cancelled = false
    setTokensByLine(null)
    const load = async (): Promise<void> => {
      try {
        const monaco = await import('monaco-editor')
        const lang = languageId || 'typescript'
        const lines = bodyLines.map(line => monaco.editor.tokenize(line, lang)[0]?.map(t => ({ offset: t.offset, type: t.type })) ?? [{ offset: 0, type: '' }])
        if (!cancelled) setTokensByLine(lines)
      } catch {
        if (!cancelled) setTokensByLine(null)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [bodyLines, languageId])

  const segments = useMemo<RenderSegment[][]>(() => {
    const base = bodyLines.map((line, i) => {
      const tokens = tokensByLine?.[i]
      if (tokens === undefined || tokens.length === 0) return line === '' ? [] : [{ text: line, tone: 'plain' as TokenTone }]
      const segs: Array<{ text: string; tone: TokenTone }> = []
      for (let k = 0; k < tokens.length; k++) {
        const start = tokens[k]!.offset
        const end = k + 1 < tokens.length ? tokens[k + 1]!.offset : line.length
        if (end > start) segs.push({ text: line.slice(start, end), tone: tokenTypeToTone(tokens[k]!.type) })
      }
      return segs.length > 0 ? segs : (line === '' ? [] : [{ text: line, tone: 'plain' as TokenTone }])
    })
    return applyWordHighlightToSegments(base, highlightWord)
  }, [bodyLines, tokensByLine, highlightWord])

  const displayPath = sourcePath.replace(/\\/g, '/').replace(/^\/+/, '')
  const locationLabel = `${displayPath} : ${focusLine}`

  return (
    <>
      <div
        className={css.ctxResizeHandle}
        data-ctx-resize-handle=""
        role="separator"
        aria-orientation="horizontal"
        aria-label="调节定义预览高度（双击复位）"
        title="拖拽调节定义预览高度，双击复位 210"
        onMouseDown={onResizeMouseDown}
        onDoubleClick={onResizeDoubleClick}
      />
      <section className={css.ctxWindow} data-context-window="" data-definition-preview="" aria-label="定义预览" style={{ height }}>
      <div className={css.ctxHead} data-ctx-head="">
        <Code size={12} strokeWidth={1.8} className={css.ctxCodeIcon} data-ctx-code-icon="code" />
        <span className={css.ctxTitle}>定义预览</span>
        <span className={css.ctxSymbol}>{symbolName}</span>
        <span className={css.ctxLoc} data-ctx-loc="">{locationLabel}</span>
        <div className={css.refSpacer} />
        <button type="button" className={css.ctxQuoteBtn} aria-label="引用到上下文" title="引用到上下文" onClick={onReferenceToContext}>
          <MessageSquarePlus size={11} strokeWidth={1.8} className={css.ctxQuoteIcon} />
          <span className={css.ctxQuoteLabel}>引用到上下文</span>
        </button>
        <button
          type="button"
          className={`${css.ctxPinBtn} ${pinned ? css.ctxPinBtnActive : ''}`}
          aria-label={pinned ? '取消锁定预览' : '锁定预览'}
          aria-pressed={pinned}
          title={pinned ? '取消锁定预览' : 'Pin 锁定当前定义预览'}
          onClick={onTogglePin}
        >
          <Pin size={11} strokeWidth={1.8} className={pinned ? css.refIconAccent : css.ctxPinIcon} />
        </button>
        <button type="button" className={css.ctxCloseBtn} aria-label="收起定义预览" title="收起定义预览（F6）" onClick={onClose}>
          <X size={12} strokeWidth={1.8} />
        </button>
      </div>
      <div className={css.ctxCode} data-ctx-code="">
        {bodyLines.map((line, idx) => {
          const lineNo = startLine + idx
          const isCurrent = lineNo === focusLine
          const segs = segments[idx] ?? [{ text: line, tone: 'plain' as TokenTone, highlighted: false }]
          return (
            <div key={lineNo} className={`${css.ctxLine} ${isCurrent ? css.ctxLineCurrent : ''}`} data-ctx-line={lineNo} data-ctx-current={isCurrent ? 'true' : undefined}>
              <span className={`${css.ctxLineNo} ${isCurrent ? css.ctxLineNoCurrent : ''}`} data-ctx-ln="">{lineNo}</span>
              <span className={css.ctxLineCode}>
                {segs.map((seg, sIdx) => seg.highlighted ? (
                  <mark key={sIdx} className={css.ctxWordHl} data-ctx-word-hl="">{seg.text}</mark>
                ) : (
                  <span key={sIdx} className={`${css.ctxTokPlain} ${toneClass(seg.tone, css)}`}>{seg.text}</span>
                ))}
              </span>
            </div>
          )
        })}
      </div>
      </section>
    </>
  )
}

function applyWordHighlightToSegments(base: Array<Array<{ text: string; tone: TokenTone }>>, word: string | null): RenderSegment[][] {
  if (word === null || word === '') return base.map(line => line.map(s => ({ ...s, highlighted: false })))
  const needle = word.toLowerCase()
  return base.map((lineSegs) => {
    const out: RenderSegment[] = []
    for (const seg of lineSegs) {
      const lower = seg.text.toLowerCase()
      let cursor = 0
      let found = lower.indexOf(needle, cursor)
      while (found !== -1) {
        if (found > cursor) out.push({ text: seg.text.slice(cursor, found), tone: seg.tone, highlighted: false })
        out.push({ text: seg.text.slice(found, found + word.length), tone: seg.tone, highlighted: true })
        cursor = found + word.length
        found = lower.indexOf(needle, cursor)
      }
      if (cursor < seg.text.length) out.push({ text: seg.text.slice(cursor), tone: seg.tone, highlighted: false })
    }
    return out
  })
}

function toneClass(tone: TokenTone, styles: Record<string, string>): string {
  if (tone === 'keyword') return styles.ctxTokKeyword ?? ''
  if (tone === 'string') return styles.ctxTokString ?? ''
  if (tone === 'comment') return styles.ctxTokComment ?? ''
  return ''
}
