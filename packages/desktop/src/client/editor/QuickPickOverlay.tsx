/**
 * S21 · 快速打开（⌘P）与命令面板（⇧⌘P）浮层（稿面 `SfhTW` / `hJ8wD` / `NP1Xd` / `WUK0F` / `ogIHa`）。
 *
 * 视觉规格（2026-12-31 逐字段读取 `doc/UXDesign/编辑器.pen` 核对）：
 * - `hJ8wD` 容器：宽 520 · 高内容自适应 · 底 `$menu-bg`（light #FFFFFF / dark #1B1B27）·
 *   1px `$glass-border-active`（inner）· 阴影 `0 12px 32px #00000080` · r0 · 无 padding / gap ·
 *   竖向；相对 826 工作区水平居中（x = (826 − 520) / 2 = 153）、y = 52（详见 `quick-pick.ts` 常量）。
 * - `NP1Xd` 输入行 h40 · 底 `$bg-deep` · bottom 1px `$glass-border` · gap 8 · pad [0,12]：
 *   search 14×14 `$brand-accent` → 输入框（JetBrains Mono 13 `$label-primary`）→ hint
 *   `输入 > 切到命令面板 · : 跳行`（Inter 11 `$label-tertiary`，节点 `AkC6S`）。
 * - `WUK0F` 列表：竖向 · pad [4,0]；每项 `qp-item` h32 · gap 8 · pad [0,12] · 高亮项底 `$accent-tint`：
 *   文件项 = file-code 13×13 → 文件名（Inter 12.5，高亮 600 `$label-primary`）→ 相对路径
 *   （Inter 11.5 `$label-tertiary`）→ sp → 右标签（JetBrains Mono 11 `$label-dimmed`）；
 *   命令项 = 图标 13×13 `$brand-accent` → 文案 → 分组（`命令 · 布局` / `命令 · Celer 上下文`）→ sp → 快捷键。
 * - `ogIHa` 底栏 h26 · top 1px `$glass-border` · 底 `$glass-1` · gap 12 · pad [0,12]：
 *   左 `↑↓ 选择 · ⏎ 打开 · ⌘⏎ 右侧分栏打开`（Inter 11 `$label-tertiary`）→ sp → 右 `Esc 关闭`
 *   （JetBrains Mono 11 `$label-dimmed`）。
 *
 * 交互（用户 2026-12-31 裁决 + 常规补充）：
 * - 无前缀 → 只列文件（空输入 = 最近打开；有输入 = 文件名过滤）；`>` → 只列命令；`:` → 跳行；
 * - `↑`/`↓` 移动高亮、`Enter` 执行、`⌘Enter` 右侧分栏打开（仅文件）、`Esc` 关闭、点击外部关闭；
 * - 浮层打开时输入框自动聚焦（焦点归还编辑器由外层 `onClose` 负责）。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { GitBranch, MessageSquarePlus, Search, Terminal } from 'lucide-react'
import css from './EditorColumn.module.css'
import { FileTypeIcon } from './ExplorerPane.tsx'
import {
  QUICK_PICK_MAX_ROWS,
  filterQuickPickCommands,
  filterQuickPickFiles,
  parseQuickPickLine,
  quickPickBasename,
  resolveQuickPickQuery,
  type QuickPickCommand,
  type QuickPickMode,
} from './quick-pick.ts'

/** 浮层输入行 hint 文案（稿面 `AkC6S`）。 */
export const QUICK_PICK_HINT_TEXT = '输入 > 切到命令面板 · : 跳行'
/** 底栏左提示（稿面 `qZoB4`）。 */
export const QUICK_PICK_FOOT_HINT = '↑↓ 选择 · ⏎ 打开 · ⌘⏎ 右侧分栏打开'
/** 底栏右提示（稿面 `AcDrO`）。 */
export const QUICK_PICK_FOOT_ESC = 'Esc 关闭'

export interface QuickPickOverlayProps {
  /** 打开时的初始输入（`⌘P` 为 ''；`⇧⌘P` 为 '>'）。 */
  initialQuery: string
  /** 文件扫描是否进行中（进行中且当前无可显示候选时展示「加载中…」）。 */
  scanning: boolean
  /** 扫描到的全部候选文件（工作区相对路径）。 */
  files: readonly string[]
  /** 最近打开（回溯栈倒序、按 path 去重、已剔除合成路径）。 */
  recent: readonly string[]
  /** 已打开的 tab 路径集合（用于「已打开」标签）。 */
  openedPaths: ReadonlySet<string>
  onClose: () => void
  onOpenFile: (path: string, opts?: { right?: boolean }) => void
  onRunCommand: (id: QuickPickCommand['id']) => void
  onJumpLine: (line: number) => void
}

type OverlayRow =
  | { kind: 'file'; path: string; meta: string }
  | { kind: 'command'; command: QuickPickCommand }
  | { kind: 'line'; line: number }

/** 浮层内一行状态（加载中 / 无匹配 / 跳行非法输入）。 */
type RowState = { kind: 'loading' } | { kind: 'empty' } | { kind: 'line-hint' } | null

export function QuickPickOverlay({
  initialQuery,
  scanning,
  files,
  recent,
  openedPaths,
  onClose,
  onOpenFile,
  onRunCommand,
  onJumpLine,
}: QuickPickOverlayProps): React.ReactElement {
  const [raw, setRaw] = useState(initialQuery)
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const { mode, term } = resolveQuickPickQuery(raw)

  // 打开即聚焦输入框（稿面未画焦点态，按常规命令面板行为）。
  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  // 模式或匹配词变化 → 高亮回到第一项。
  useEffect(() => {
    setActiveIndex(0)
  }, [mode, term])

  // Esc 在窗口捕获阶段收口（无论焦点是否仍在输入框内）。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onCloseRef.current()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  // 无遮罩：点击浮层外部关闭（mousedown 捕获，不吞掉外部元素的点击行为）。
  useEffect(() => {
    const onMouseDown = (event: MouseEvent): void => {
      const root = rootRef.current
      if (root === null) return
      const target = event.target
      if (target instanceof Node && root.contains(target)) return
      onCloseRef.current()
    }
    window.addEventListener('mousedown', onMouseDown, true)
    return () => window.removeEventListener('mousedown', onMouseDown, true)
  }, [])

  // 文件模式：空输入先显示最近打开（`recent` 已由外层按回溯栈序去重），无历史则回退扫描到的全部文件；
  // 有输入按文件匹配过滤。`meta` 标签：已打开的 tab 标「已打开」，空输入下的其余项标「最近打开」。
  const fileRows = useMemo<OverlayRow[]>(() => {
    const mapPath = (path: string, recentMeta: boolean): OverlayRow => ({
      kind: 'file',
      path,
      meta: openedPaths.has(path) ? '已打开' : recentMeta ? '最近打开' : '',
    })
    if (term === '') {
      if (recent.length > 0) return recent.slice(0, QUICK_PICK_MAX_ROWS).map(path => mapPath(path, true))
      return files.slice(0, QUICK_PICK_MAX_ROWS).map(path => mapPath(path, false))
    }
    return filterQuickPickFiles(files, term).map(path => mapPath(path, false))
  }, [term, recent, files, openedPaths])

  /** 当前列表行与占位行状态（纯由模式/匹配词/扫描态决定）。 */
  const { rows, state } = useMemo<{ rows: OverlayRow[]; state: RowState }>(() => {
    if (mode === 'commands') {
      const list = filterQuickPickCommands(term)
      if (list.length === 0) return { rows: [], state: { kind: 'empty' } }
      return { rows: list.map(command => ({ kind: 'command', command })), state: null }
    }
    if (mode === 'line') {
      const line = parseQuickPickLine(term)
      if (line === null) return { rows: [], state: { kind: 'line-hint' } }
      return { rows: [{ kind: 'line', line }], state: null }
    }
    if (fileRows.length > 0) return { rows: fileRows, state: null }
    if (scanning && (term !== '' || recent.length === 0)) return { rows: [], state: { kind: 'loading' } }
    return { rows: [], state: { kind: 'empty' } }
  }, [mode, term, fileRows, scanning, recent.length])

  const activeRow = rows.length === 0 ? -1 : Math.min(Math.max(activeIndex, 0), rows.length - 1)

  const activate = (row: OverlayRow, opts?: { right?: boolean }): void => {
    if (row.kind === 'file') onOpenFile(row.path, opts)
    else if (row.kind === 'command') onRunCommand(row.command.id)
    else onJumpLine(row.line)
  }

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing === true) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (rows.length > 0) setActiveIndex(prev => (Math.min(Math.max(prev, 0), rows.length - 1) + 1) % rows.length)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (rows.length > 0) setActiveIndex(prev => (Math.min(Math.max(prev, 0), rows.length - 1) - 1 + rows.length) % rows.length)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (activeRow < 0) return
      const row = rows[activeRow]!
      const right = (event.metaKey && !event.ctrlKey) || (event.ctrlKey && !event.metaKey)
      activate(row, { right })
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
  }

  const renderRow = (row: OverlayRow, index: number): React.ReactElement => {
    const active = index === activeRow
    const activeProps = {
      className: `${css.qpItem}${active ? ` ${css.qpItemActive}` : ''}`,
      'data-qp-item': '',
      'data-qp-active': active ? 'true' : undefined,
      onMouseMove: () => { if (!active) setActiveIndex(index) },
      onMouseDown: (event: React.MouseEvent) => { event.preventDefault() },
    }
    if (row.kind === 'file') {
      const base = quickPickBasename(row.path)
      return (
        <button
          key={`file:${row.path}`}
          type="button"
          {...activeProps}
          data-qp-kind="file"
          data-qp-path={row.path}
          onClick={() => { onOpenFile(row.path) }}
        >
          <span className={css.qpItemIcon}><FileTypeIcon name={base} size={13} /></span>
          <span className={css.qpItemLabel}>{base}</span>
          <span className={css.qpItemPath}>{row.path}</span>
          <span className={css.qpItemSpacer} />
          {row.meta !== '' && <span className={css.qpItemMeta}>{row.meta}</span>}
        </button>
      )
    }
    if (row.kind === 'command') {
      const command = row.command
      return (
        <button
          key={`command:${command.id}`}
          type="button"
          {...activeProps}
          data-qp-kind="command"
          data-qp-command={command.id}
          onClick={() => { onRunCommand(command.id) }}
        >
          <span className={css.qpItemIcon}>
            {command.icon === 'terminal'
              ? <Terminal size={13} strokeWidth={1.8} />
              : command.icon === 'git-branch'
                ? <GitBranch size={13} strokeWidth={1.8} />
                : <MessageSquarePlus size={13} strokeWidth={1.8} />}
          </span>
          <span className={css.qpItemLabel}>{command.label}</span>
          <span className={css.qpItemPath}>{command.group}</span>
          <span className={css.qpItemSpacer} />
          <span className={css.qpItemMeta}>{command.shortcut}</span>
        </button>
      )
    }
    return (
      <button
        key={`line:${row.line}`}
        type="button"
        {...activeProps}
        data-qp-kind="line"
        data-qp-line={String(row.line)}
        onClick={() => { onJumpLine(row.line) }}
      >
        <span className={css.qpItemIcon}><Terminal size={13} strokeWidth={1.8} /></span>
        <span className={css.qpItemLabel}>跳转到第 {row.line} 行</span>
      </button>
    )
  }

  const stateText = state === null
    ? ''
    : state.kind === 'loading'
      ? '加载中…'
      : state.kind === 'empty'
        ? '无匹配'
        : '输入行号后回车跳转'

  return (
    <div
      ref={rootRef}
      className={css.qpOverlay}
      role="dialog"
      aria-label="快速打开与命令面板"
      data-quick-pick=""
      data-quick-pick-mode={mode}
    >
      <div className={css.qpInputRow}>
        <span className={css.qpSearchIcon}><Search size={14} strokeWidth={1.8} /></span>
        <input
          ref={inputRef}
          className={css.qpInput}
          type="text"
          value={raw}
          onChange={(event) => { setRaw(event.target.value) }}
          onKeyDown={onInputKeyDown}
          aria-label="快速打开输入框"
          data-quick-pick-input=""
          autoComplete="off"
          spellCheck={false}
        />
        <span className={css.qpHint}>{QUICK_PICK_HINT_TEXT}</span>
      </div>
      <div className={css.qpList}>
        {rows.map(renderRow)}
        {state !== null && (
          <div className={css.qpState} data-qp-state={state.kind}>{stateText}</div>
        )}
      </div>
      <div className={css.qpFoot}>
        <span className={css.qpFootHint}>{QUICK_PICK_FOOT_HINT}</span>
        <span className={css.qpItemSpacer} />
        <span className={css.qpFootEsc}>{QUICK_PICK_FOOT_ESC}</span>
      </div>
    </div>
  )
}

/** 当前模式（供外层测试/调试引用；与 `resolveQuickPickQuery` 同源，避免重复实现）。 */
export function quickPickModeOf(raw: string): QuickPickMode {
  return resolveQuickPickQuery(raw).mode
}
