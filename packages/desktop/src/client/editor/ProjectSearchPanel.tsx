/**
 * ProjectSearchPanel —— S20 Source Insight 项目级搜索面板（`编辑器.pen` `AG1Aa` / `t0O4T` 屏）。
 *
 * 稿面位置（已实读 `.pen` 核实，不是内嵌在编辑器列里上下切换）：
 * - `AG1Aa` 是 `odKpg`「row · 编辑器 + 资源管理器」的**第 3 个子节点**，排在 `dAHPu`（编辑器列 545）**之后**；
 * - `odKpg` 未写 `layout`（pen 默认横向 row，与 S5 `F9fGL` 相同），`AG1Aa` 宽 `fill_container` 在 826 面板里
 *   恰为 826 - 545 - 1 = **280px**；因此面板与代码区是**左右并排**的右栏视图，与代码区并存，不挤占面包屑/代码区。
 *
 * 数据源：host `corumFs/search`（项目级纯文本/整词/正则搜索，非 TS 语义引用）。
 * 「符号」seg（`Q0k27e`）如实 `disabled` + `title`：当前 Monaco 模型是 `inmemory://`，无跨文件符号索引。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ChevronDown, ChevronRight, RefreshCw, Search, X } from 'lucide-react'
import { FileTypeIcon } from './ExplorerPane.tsx'
import type { ProjectSearchOptions, ProjectSearchResult } from './corum-fs-client.ts'
import { getCorumMonacoInstance } from './monaco-bridge.ts'
import css from './ProjectSearchPanel.module.css'

/** 输入防抖时长（毫秒）：兼顾连续打字体验与 host 全盘遍历开销；chip 切换 / Enter / 刷新立即触发。 */
export const PROJECT_SEARCH_DEBOUNCE_MS = 250

export interface ProjectSearchPanelProps {
  /** corumFs/search RPC 封装（返回统一 `{ ok, value?, error? }` 信封）。 */
  search: (query: string, options: ProjectSearchOptions) => Promise<{ ok: boolean; error?: { message?: string }; value?: ProjectSearchResult }>
  /** 鼠标点击命中行跳转（外层接 `editorApi.openFile` + Monaco reveal，跳转后焦点进代码区方便直接编辑）。 */
  onOpenMatch: (path: string, line: number, column: number) => void | Promise<void>
  /**
   * 面板内 F3 键盘步进跳转（焦点留在面板内，保证能连续按 F3）：跳转完成后调用 `restoreFocus()` 把焦点收回面板。
   * 未提供时回退调 `onOpenMatch(path, line, column)`（3 参既有契约）。
   */
  onStepMatch?: (path: string, line: number, column: number, opts?: { restoreFocus?: () => void }) => void | Promise<void>
  /** `arrow-left` 关闭面板（再唤出：⇧⌘F / Ctrl+Shift+F）。 */
  onClose: () => void
  /** F8 触发既有词高亮（外层接 Monaco `corum.toggle-word-highlight`）。 */
  onTriggerWordHighlight?: (() => void) | undefined
  /** 当前编辑器激活文件路径（变化后重刷一次当前模型代码区命中装饰）。 */
  activePath?: string | null
  /** 测试可覆写防抖时长。 */
  debounceMs?: number
}

/** 扁平化命中项（供 F3 循环步进与选中行 `$glass-3` 高亮）。 */
interface FlatHit {
  path: string
  line: number
  column: number
  text: string
  matchStart: number
  matchEnd: number
}

/** 把项目相对路径拆成 `dirPrefix`（带末尾 `/`）与 `fileName`（兼容正反斜杠分隔符）。 */
export function splitSearchFilePath(path: string): { dirPrefix: string; fileName: string } {
  const normalized = path.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  if (idx < 0) return { dirPrefix: '', fileName: normalized }
  return { dirPrefix: normalized.slice(0, idx + 1), fileName: normalized.slice(idx + 1) }
}

export function ProjectSearchPanel({
  search,
  onOpenMatch,
  onStepMatch,
  onClose,
  onTriggerWordHighlight,
  activePath = null,
  debounceMs = PROJECT_SEARCH_DEBOUNCE_MS,
}: ProjectSearchPanelProps): React.ReactElement {
  const [query, setQuery] = useState('')
  // 稿面默认状态：`Ijn9l`「整词」选中（`$accent-tint`），`l3r5p2` Aa 与 `oFMlH` `.*` 未激活。
  const [matchCase, setMatchCase] = useState(false)
  const [wholeWord, setWholeWord] = useState(true)
  const [regexMode, setRegexMode] = useState(false)

  const [result, setResult] = useState<ProjectSearchResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  /** 手动收起的文件组 path 集合（file-head chevron 折叠真实生效）。 */
  const [collapsedPaths, setCollapsedPaths] = useState<Record<string, boolean>>({})
  /** F3 / 点选命中的扁平下标（对应稿面 `V8LF3R` `$glass-3` 行底色）。 */
  const [selectedFlatIndex, setSelectedFlatIndex] = useState<number | null>(null)

  const inputRef = useRef<HTMLInputElement | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** chip 切换 / Enter / 刷新时置位：下一次 effect 立即搜索，不等防抖窗口。 */
  const immediateSearchRef = useRef(false)
  /** 递增请求序号：防止慢的旧响应覆盖快的新响应（防抖 + refresh + chip 切换并发安全）。 */
  const requestSeqRef = useRef(0)

  const runSearch = useCallback(async (q: string, opts: ProjectSearchOptions) => {
    const seq = ++requestSeqRef.current
    if (q.length === 0) {
      setResult(null)
      setErrorMessage(null)
      setLoading(false)
      setSelectedFlatIndex(null)
      return
    }
    setLoading(true)
    try {
      const res = await search(q, { ...opts, scope: 'project' })
      if (seq !== requestSeqRef.current) return
      if (res.ok && res.value !== undefined) {
        setResult(res.value)
        setErrorMessage(null)
        // 新结果若当前选中项越界则清回 null（下一次 F3 从第 1 条开始）。
        const total = res.value.totalMatches
        setSelectedFlatIndex(prev => prev !== null && prev < total ? prev : null)
      } else {
        // 错误显式展示（如非法正则、root 不存在），不静默吞成「0 处」。
        setResult(null)
        setErrorMessage(res.error?.message ?? '项目搜索失败')
        setSelectedFlatIndex(null)
      }
    } catch (err) {
      if (seq !== requestSeqRef.current) return
      setResult(null)
      setErrorMessage(err instanceof Error ? err.message : String(err))
      setSelectedFlatIndex(null)
    } finally {
      if (seq === requestSeqRef.current) setLoading(false)
    }
  }, [search])

  // 输入防抖搜索；切 chip 立即重搜（下方 handler 直接调 flush 清掉待触发的防抖）。
  useEffect(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    if (query.length === 0) {
      void runSearch('', { matchCase, wholeWord, regex: regexMode })
      return
    }
    if (immediateSearchRef.current) {
      immediateSearchRef.current = false
      void runSearch(query, { matchCase, wholeWord, regex: regexMode })
      return
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      void runSearch(query, { matchCase, wholeWord, regex: regexMode })
    }, debounceMs)
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [query, matchCase, wholeWord, regexMode, debounceMs, runSearch])

  // 卸载：取消未完成结果采纳并清掉代码区项目搜索高亮装饰。
  useEffect(() => {
    return () => {
      requestSeqRef.current++
      if (timerRef.current !== null) clearTimeout(timerRef.current)
      getCorumMonacoInstance()?.setSearchHighlight?.(null)
    }
  }, [])

  // 代码区命中词高亮（稿面 `sw36c` `VvgCi` / `PvC0J` `hl` = `$accent-tint`，与 S19 `.corum-word-highlight` 同色）。
  useEffect(() => {
    getCorumMonacoInstance()?.setSearchHighlight?.(query.length > 0 ? query : null, { matchCase, wholeWord, regex: regexMode })
  }, [query, matchCase, wholeWord, regexMode, activePath])

  const flatHits = useMemo<FlatHit[]>(() => {
    if (result === null) return []
    return result.files.flatMap(group => group.matches.map(m => ({
      path: group.path,
      line: m.line,
      column: m.column,
      text: m.text,
      matchStart: m.matchStart,
      matchEnd: m.matchEnd,
    })))
  }, [result])

  const panelRef = useRef<HTMLElement | null>(null)

  /**
   * 把键盘焦点收回面板：优先留在原聚焦的面板内控件（如搜索输入框）；
   * 若原焦点已不在面板内（例如被跳转带进 Monaco），聚焦当前选中命中行（若可见）或面板根节点。
   */
  const restorePanelFocus = useCallback((previousActive: HTMLElement | null) => {
    const root = panelRef.current
    if (root === null) return
    if (previousActive !== null && previousActive.isConnected && root.contains(previousActive)) {
      previousActive.focus({ preventScroll: true })
      return
    }
    const selectedRow = root.querySelector<HTMLElement>('[data-search-result][data-selected="true"]')
    const target = selectedRow ?? root
    if (target === root && !root.hasAttribute('tabindex')) root.setAttribute('tabindex', '-1')
    target.focus({ preventScroll: true })
  }, [])

  /** 跳到指定扁平命中并记录选中态。`viaKeyboard: true`（F3）→ 焦点留在面板内；鼠标点击 → 焦点进代码区。 */
  const jumpToFlat = useCallback((index: number, viaKeyboard = false) => {
    const item = flatHits[index]
    if (item === undefined) return
    const previousActive = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setSelectedFlatIndex(index)
    // 若目标文件处于折叠态则自动展开，保证选中行可见。
    setCollapsedPaths(prev => prev[item.path] ? { ...prev, [item.path]: false } : prev)
    if (viaKeyboard && onStepMatch !== undefined) {
      void onStepMatch(item.path, item.line, item.column, { restoreFocus: () => restorePanelFocus(previousActive) })
    } else {
      void onOpenMatch(item.path, item.line, item.column)
    }
  }, [flatHits, onOpenMatch, onStepMatch, restorePanelFocus])

  const stepNextMatch = useCallback(() => {
    if (flatHits.length === 0) return
    const next = selectedFlatIndex === null || selectedFlatIndex + 1 >= flatHits.length ? 0 : selectedFlatIndex + 1
    jumpToFlat(next, true)
  }, [flatHits, selectedFlatIndex, jumpToFlat])

  const flushNow = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    immediateSearchRef.current = false
    void runSearch(query, { matchCase, wholeWord, regex: regexMode })
  }, [query, matchCase, wholeWord, regexMode, runSearch])

  const toggleOption = useCallback((kind: 'case' | 'word' | 'regex') => {
    // chip 切换立即重搜（不等防抖），并清掉旧防抖避免重复请求。
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    immediateSearchRef.current = true
    if (kind === 'case') setMatchCase(v => !v)
    else if (kind === 'word') setWholeWord(v => !v)
    else setRegexMode(v => !v)
  }, [])

  const clearQuery = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    setQuery('')
    inputRef.current?.focus()
  }, [])

  const toggleGroupCollapsed = useCallback((path: string) => {
    setCollapsedPaths(prev => ({ ...prev, [path]: !prev[path] }))
  }, [])

  // 面板级 F3（跳下一个项目搜索命中）与 F8（触发 S19 既有词高亮开关）：
  // 绑在面板根节点 onKeyDown，只在焦点位于面板内（搜索输入框 / 命中行按钮 / 工具按钮）时响应，
  // 不劫持 Monaco 文本区自身的 F3/F8 键绑（MonacoEditor 已有 `corum.word-highlight-next` / `corum.toggle-word-highlight`）。
  const onPanelKeyDown = (e: React.KeyboardEvent<HTMLElement>): void => {
    if (e.key === 'F3' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault()
      e.stopPropagation()
      if (flatHits.length > 0) stepNextMatch()
      else flushNow()
    } else if (e.key === 'F8' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (onTriggerWordHighlight !== undefined) {
        e.preventDefault()
        e.stopPropagation()
        onTriggerWordHighlight()
      }
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }
  }

  const totalMatches = result?.totalMatches ?? 0
  const fileCount = result?.fileCount ?? result?.files.length ?? 0
  const countLabel = `${totalMatches}${result?.truncated ? '+' : ''} 处 · ${fileCount} 个文件`

  let flatOffset = 0
  return (
    <section
      ref={panelRef}
      className={css.searchPanel}
      role="region"
      aria-label="项目搜索"
      data-project-search-panel=""
      onKeyDown={onPanelKeyDown}
    >
      {/* `RpUXK` head · 36（搜索） */}
      <div className={css.searchHead} data-search-part="head">
        <button type="button" className={css.headIconBtn} aria-label="关闭搜索" title="关闭搜索（⇧⌘F / Ctrl+Shift+F 重新打开）" data-search-close="" onClick={onClose}>
          <ArrowLeft size={14} strokeWidth={1.8} className={css.closeIcon} />
        </button>
        <span className={css.headTitle} data-search-title="">搜索</span>
        {/* `OYBqI` chip·结果统计：稿面显式 `cornerRadius: 999`（pill 例外，其余容器/按钮 r0）。 */}
        <span
          className={css.resultStatChip}
          data-search-stats=""
          title={result?.truncated ? `结果已达上限（已扫描 ${result.scannedFiles} 个文件），请细化搜索词` : `共扫描 ${result?.scannedFiles ?? 0} 个文件`}
        >
          <Search size={11} strokeWidth={1.8} className={css.statChipIcon} />
          <span className={css.statChipText}>{countLabel}</span>
        </span>
        <div className={css.spacer} />
        <button type="button" className={css.headIconBtn} aria-label="刷新搜索结果" title="重新搜索" data-search-refresh="" onClick={flushNow}>
          <RefreshCw size={14} strokeWidth={1.8} className={css.refreshIcon} />
        </button>
      </div>

      {/* `WBxqn` search-form */}
      <div className={css.searchForm} data-search-part="form">
        {/* `jQBQr` search-input 30 */}
        <div className={css.searchInputBox} data-search-input-box="">
          <Search size={12} strokeWidth={1.8} className={css.searchInputIcon} data-search-input-icon="" />
          <input
            ref={inputRef}
            type="text"
            className={css.searchInput}
            placeholder="搜索项目文件"
            value={query}
            aria-label="项目搜索关键词"
            data-search-input=""
            // 打开面板即聚焦输入框（键盘 ⇧⌘F / 点击入口唤出后可直接输入）。
            autoFocus
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                e.preventDefault()
                flushNow()
              }
            }}
          />
          <div className={css.spacer} />
          {query.length > 0 && (
            <button type="button" className={css.clearBtn} aria-label="清空搜索词" title="清空" data-search-clear="" onClick={clearQuery}>
              <X size={11} strokeWidth={1.8} />
            </button>
          )}
        </div>

        {/* `CLI4t` options：Aa / 整词（默认激活）/ .* + 「项目 · 全部文件」 */}
        <div className={css.optionsRow} data-search-part="options">
          <button
            type="button"
            className={`${css.searchChip}${matchCase ? ` ${css.searchChipOn}` : ''}`}
            aria-pressed={matchCase}
            title="区分大小写（Aa）"
            data-search-toggle="case"
            onClick={() => toggleOption('case')}
          >
            <span className={css.chipLabel}>Aa</span>
          </button>
          <button
            type="button"
            className={`${css.searchChip}${wholeWord ? ` ${css.searchChipOn}` : ''}`}
            aria-pressed={wholeWord}
            title="整词匹配"
            data-search-toggle="word"
            onClick={() => toggleOption('word')}
          >
            <span className={css.chipLabel}>整词</span>
          </button>
          <button
            type="button"
            className={`${css.searchChip}${regexMode ? ` ${css.searchChipOn}` : ''}`}
            aria-pressed={regexMode}
            title="使用正则表达式"
            data-search-toggle="regex"
            onClick={() => toggleOption('regex')}
          >
            <span className={css.chipLabel}>.*</span>
          </button>
          <div className={css.spacer} />
          <span className={css.scopeLabel} data-search-scope="">项目 · 全部文件</span>
        </div>

        {/* `u33yi` mode-row：seg 文件/符号（26） + 「F3 下一个 · F8 高亮」 */}
        <div className={css.modeRow} data-search-part="mode-row">
          <div className={css.modeSeg} role="group" aria-label="搜索模式">
            <button type="button" className={`${css.modeSegItem} ${css.modeSegItemOn}`} aria-pressed="true" data-search-mode="file">文件</button>
            <button
              type="button"
              className={css.modeSegItem}
              aria-pressed="false"
              disabled
              title="跨文件符号搜索依赖 TS language service（当前模型未传 uri、未开跨文件索引），暂不可用；请使用文件文本搜索"
              data-search-mode="symbol"
            >
              <span className={css.modeSegSymbolLabel}>符号</span>
            </button>
          </div>
          <div className={css.spacer} />
          <span className={css.keyHint} data-search-key-hint="" title="F3 跳到下一个项目搜索命中（焦点在搜索面板内）；F8 切换光标处词的当前文件高亮">F3 下一个 · F8 高亮</span>
        </div>
      </div>

      {/* `CBNTN` search-results */}
      <div className={css.searchResults} data-search-part="results">
        <div className={css.resultsScroll} data-search-scroll="">
          {errorMessage !== null && (
            <div className={css.searchMessageError} role="alert" data-search-error="">{errorMessage}</div>
          )}
          {errorMessage === null && query.length === 0 && (
            <div className={css.searchMessage} data-search-empty-hint="">输入关键词搜索项目内全部文件</div>
          )}
          {errorMessage === null && query.length > 0 && !loading && result !== null && result.files.length === 0 && (
            <div className={css.searchMessage} data-search-no-results="">未找到匹配「{query}」的结果</div>
          )}
          {loading && <div className={css.searchLoading} role="status" data-search-loading="">正在搜索…</div>}

          {result !== null && result.files.map(group => {
            const { dirPrefix, fileName } = splitSearchFilePath(group.path)
            const isCollapsed = collapsedPaths[group.path] === true
            const groupStart = flatOffset
            flatOffset += group.matches.length
            return (
              <div key={group.path} className={css.fileGroup} data-search-file-group={group.path}>
                {/* `yIgsO` file-head · 28 */}
                <div
                  className={css.fileHead}
                  role="button"
                  tabIndex={0}
                  aria-expanded={!isCollapsed}
                  title={group.path}
                  data-search-file-head={group.path}
                  onClick={() => toggleGroupCollapsed(group.path)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      e.stopPropagation()
                      toggleGroupCollapsed(group.path)
                    }
                  }}
                >
                  {isCollapsed
                    ? <ChevronRight size={11} strokeWidth={1.8} className={css.fileHeadChevron} />
                    : <ChevronDown size={11} strokeWidth={1.8} className={css.fileHeadChevron} />}
                  <span className={css.fileHeadIcon}><FileTypeIcon name={fileName} size={12} /></span>
                  {dirPrefix !== '' && <span className={css.fileHeadDir}>{dirPrefix}</span>}
                  <span className={css.fileHeadName}>{fileName}</span>
                  <div className={css.spacer} />
                  <span className={css.fileHeadCount}>{group.truncated ? `${group.matches.length}+` : group.matches.length}</span>
                </div>
                {/* 命中行：稿面 `bqy2T` 无固定 height（hug 内容：gap 2 + padding 6px 12px），`V8LF3R` `$glass-3` = 当前选中行。 */}
                {!isCollapsed && group.matches.map((m, mi) => {
                  const flatIdx = groupStart + mi
                  const isSelected = selectedFlatIndex === flatIdx
                  const safeStart = Math.max(0, Math.min(m.matchStart, m.text.length))
                  const safeEnd = Math.max(safeStart, Math.min(m.matchEnd, m.text.length))
                  return (
                    <button
                      key={`${group.path}:${m.line}:${m.column}:${mi}`}
                      type="button"
                      className={`${css.resultItem}${isSelected ? ` ${css.resultItemSelected}` : ''}`}
                      data-search-result={group.path}
                      data-search-line={m.line}
                      data-search-column={m.column}
                      data-selected={isSelected || undefined}
                      onClick={() => jumpToFlat(flatIdx)}
                    >
                      <span className={css.resultLineNo}>L{m.line}</span>
                      <span className={css.snippet}>
                        <span className={css.snippetPre}>{m.text.slice(0, safeStart)}</span>
                        <span className={css.searchHl}>{m.text.slice(safeStart, safeEnd)}</span>
                        <span className={css.snippetSuf}>{m.text.slice(safeEnd)}</span>
                      </span>
                    </button>
                  )
                })}
              </div>
            )
          })}
        </div>
        {/* `BSRCL` search-foot · 28 */}
        <div className={css.searchFoot} data-search-foot="">
          <span className={css.searchFootText}>点击结果跳转 · 结果按文件分组</span>
        </div>
      </div>
    </section>
  )
}
