/**
 * S5 · 编辑器 · 查找替换（`编辑器.pen` `L3bafp` 屏 · 横幅 `C7DXv`）。
 *
 * 文档流内嵌横幅：渲染在面包屑之后、代码区 `.code` 之前（由 `EditorColumn` 挂载，`flex: none`，
 * 非 absolute/fixed），把编辑区下推，不悬浮遮挡代码首行（原则 `hJVuh`）。
 *
 * 三行严格对应稿面（三行自身 `padding: [0, 10]` 为稿面实读值）：
 * - `c8cKN` row1 高 34 · gap 8：search 13×13 → 查找输入框（JetBrains Mono 12.5 `$label-primary`）
 *   → 计数 `{i} / {总}`（Inter 11 `$label-tertiary`）→ sp → prev `chevron-up` → next `chevron-down` → close `x`（13×13 `$label-tertiary`）；
 * - `y0x7Xr` row2 高 32 · top 1px `$glass-border` · gap 8：replace 13×13 → 替换输入框（JetBrains Mono 12.5 `$label-secondary`）
 *   → sp → 「替换」/「全部替换」（高 22 · `$glass-2` · Inter 11.5 / 600 `$label-primary`）；
 * - `BTQtI` row3 高 30 · top 1px `$glass-border` · gap 6：`Aa` / `.*` / `整词` toggle（高 22；激活 `$brand-primary` + `$label-on-brand`，
 *   未激活透明底 + 1px `$glass-border` + `$label-secondary`）→ sp → 「Esc」（Inter 10.5 `$label-tertiary`）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Replace, Search, X } from 'lucide-react'
import css from './EditorColumn.module.css'
import type { FindBannerSnapshot, FindSession } from './find-session.ts'

export interface FindReplaceBannerProps {
  session: FindSession
  /** 关闭横幅（组件内部先调 `session.close()`，再回调本 prop 让外层卸载）。 */
  onClose: () => void
}

export function FindReplaceBanner({ session, onClose }: FindReplaceBannerProps): React.ReactElement {
  const [snapshot, setSnapshot] = useState<FindBannerSnapshot>(() => session.getSnapshot())
  const findInputRef = useRef<HTMLInputElement | null>(null)
  const replaceInputRef = useRef<HTMLInputElement | null>(null)
  const closeNotifiedRef = useRef(false)
  const notifyClose = useCallback(() => {
    if (closeNotifiedRef.current) return
    closeNotifiedRef.current = true
    onClose()
  }, [onClose])

  useEffect(() => {
    const sync = (): void => {
      const next = session.getSnapshot()
      if (!next.open) {
        // Esc（编辑器焦点走 Monaco 原生 closeFindWidget）或外部关闭 → 通知外层卸载横幅。
        notifyClose()
        return
      }
      setSnapshot(next)
    }
    const unsubscribe = session.subscribe(sync)
    sync()
    return unsubscribe
  }, [session, notifyClose])

  const handledFocusRequestRef = useRef(false)
  useEffect(() => session.onRequestFocus((target) => {
    handledFocusRequestRef.current = true
    const input = target === 'replace' ? replaceInputRef.current : findInputRef.current
    input?.focus()
    input?.select()
  }), [session])

  // 挂载后默认聚焦查找输入框（⌘F）；若 session.open 已指定目标框（如 ⌘⌥F 打开时聚焦替换框）则尊重该请求。
  useEffect(() => {
    if (handledFocusRequestRef.current) return
    findInputRef.current?.focus()
    findInputRef.current?.select()
  }, [])

  const closeBanner = useCallback(() => {
    session.close()
    notifyClose()
  }, [session, notifyClose])

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>, kind: 'find' | 'replace'): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeBanner()
    } else if (event.key === 'Enter' && kind === 'find') {
      // 查找输入框 Enter 下一个 / Shift+Enter 上一个（Monaco 内置惯例，输入框不在 Monaco keybinding 上下文内故在此接管）。
      event.preventDefault()
      event.stopPropagation()
      if (event.shiftKey) session.movePrev()
      else session.moveNext()
    } else if (event.key === 'Enter' && kind === 'replace' && !event.shiftKey) {
      event.preventDefault()
      event.stopPropagation()
      session.replaceOne()
    }
  }

  const countText = `${snapshot.currentMatch} / ${snapshot.totalMatches}`

  return (
    <div className={css.findBanner} role="region" aria-label="查找替换" data-find-banner="">
      {/* row1 `c8cKN` */}
      <div className={css.findRow1} data-find-row="1">
        <Search size={13} strokeWidth={1.8} className={css.findRowIcon} aria-hidden="true" data-find-icon="search" />
        <input
          ref={findInputRef}
          type="text"
          className={`${css.findInput} ${css.findInputPrimary}`}
          value={snapshot.searchString}
          placeholder="查找"
          aria-label="查找"
          spellCheck={false}
          data-find-input=""
          onChange={event => session.setSearchString(event.target.value)}
          onKeyDown={event => handleKeyDown(event, 'find')}
        />
        <span className={css.findCount} data-find-count="">{countText}</span>
        <div className={css.findSpacer} />
        <button type="button" className={css.findIconBtn} aria-label="上一个匹配" title="上一个匹配（Shift+Enter）" onClick={() => session.movePrev()} data-find-prev="">
          <ChevronUp size={13} strokeWidth={1.8} />
        </button>
        <button type="button" className={css.findIconBtn} aria-label="下一个匹配" title="下一个匹配（Enter）" onClick={() => session.moveNext()} data-find-next="">
          <ChevronDown size={13} strokeWidth={1.8} />
        </button>
        <button type="button" className={css.findIconBtn} aria-label="关闭查找替换" title="关闭（Esc）" onClick={closeBanner} data-find-close="">
          <X size={13} strokeWidth={1.8} />
        </button>
      </div>

      {/* row2 `y0x7Xr` */}
      <div className={css.findRow2} data-find-row="2">
        <Replace size={13} strokeWidth={1.8} className={css.findRowIcon} aria-hidden="true" data-find-icon="replace" />
        <input
          ref={replaceInputRef}
          type="text"
          className={`${css.findInput} ${css.findInputSecondary}`}
          value={snapshot.replaceString}
          placeholder="替换为"
          aria-label="替换为"
          spellCheck={false}
          data-replace-input=""
          onChange={event => session.setReplaceString(event.target.value)}
          onKeyDown={event => handleKeyDown(event, 'replace')}
        />
        <div className={css.findSpacer} />
        <button type="button" className={css.findActionBtn} onClick={() => session.replaceOne()} data-replace-one="">替换</button>
        <button type="button" className={css.findActionBtn} onClick={() => session.replaceAll()} data-replace-all="">全部替换</button>
      </div>

      {/* row3 `BTQtI` */}
      <div className={css.findRow3} data-find-row="3">
        <button
          type="button"
          className={`${css.findToggle} ${snapshot.matchCase ? css.findToggleOn : ''}`}
          aria-pressed={snapshot.matchCase}
          title="区分大小写"
          onClick={() => session.toggleMatchCase()}
          data-find-toggle="case"
        >Aa</button>
        <button
          type="button"
          className={`${css.findToggle} ${snapshot.isRegex ? css.findToggleOn : ''}`}
          aria-pressed={snapshot.isRegex}
          title="使用正则表达式"
          onClick={() => session.toggleRegex()}
          data-find-toggle="regex"
        >.*</button>
        <button
          type="button"
          className={`${css.findToggle} ${snapshot.wholeWord ? css.findToggleOn : ''}`}
          aria-pressed={snapshot.wholeWord}
          title="全字匹配"
          onClick={() => session.toggleWholeWord()}
          data-find-toggle="word"
        >整词</button>
        <div className={css.findSpacer} />
        <span className={css.findEscHint} data-find-esc="">Esc</span>
      </div>
    </div>
  )
}
