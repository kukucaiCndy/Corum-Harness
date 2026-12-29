/**
 * 代码区右键菜单（`编辑器.pen` 节点 `X1Djho`「menu · 编辑器右键（Source Insight 式）」）。
 *
 * 与 tab 右键菜单 `tyrTp`（240 宽 / item 28 / 全 Mono 快捷键）是两套规格，互不复用：
 * - 容器 200 宽 · 1px `$glass-border` · `$menu-bg`（light #FFFFFF / dark #1B1B27）· gap 2 · padding 6；
 * - item 高 26 · gap 8 · 12×1 `pad` 占位 · Inter 12 `$label-primary` 文字；
 * - 「高亮」项 `$brand-accent` + 12×12 check + Inter 10.5 `F8` 快捷键；`⌘F` / `⌘⌥F` 用 JetBrains Mono 10.5。
 *
 * Monaco 0.56 action id 说明（已在真实 monaco-editor@0.56.0 实例上探测验证）：
 * brief 表给出的 `editor.action.find` / `editor.action.findWithSelection` / `editor.action.replace`
 * 在 Monaco 0.56 并不存在（`trigger` 会异步 reject `command '<id>' not found`），0.56 真实注册的
 * command id 分别为 `actions.find` / `actions.findWithSelection` / `editor.action.startFindReplaceAction`
 * （见 `vs/editor/contrib/find/browser/findModel.js` 的 `FIND_IDS`）。本菜单按真实 id 执行，确保每项可用。
 * 「转到定义」「转到引用」经 `instance.trigger('corum', actionId, null)` 触发（`registerAction2` 注册的命令）。
 */
import { Check } from 'lucide-react'
import { createPortal } from 'react-dom'
import { useEffect, useRef, useState } from 'react'
import css from './EditorColumn.module.css'

export const EDITOR_CONTEXT_MENU_WIDTH = 200
/** 「添加选中代码到对话」复用的既有 Monaco action id（`MonacoEditor.tsx` 中 addAction 注册）。 */
export const ADD_SELECTION_TO_CHAT_ACTION = 'corum.add-selection-to-chat'

export type EditorMenuShortcutStyle = 'inter' | 'mono'

export type EditorContextMenuEntry =
  | {
      readonly kind: 'item'
      readonly id: string
      readonly label: string
      readonly shortcut?: string
      readonly shortcutStyle?: EditorMenuShortcutStyle
      readonly highlight?: boolean
      readonly actionId: string
      readonly title: string
    }
  | { readonly kind: 'sep'; readonly id: string }

/** 菜单项严格顺序：7 item + 2 sep（用户拍板移除「书签」「断点」，末项为「添加选中代码到对话」）。 */
export const EDITOR_CONTEXT_MENU_ENTRIES: readonly EditorContextMenuEntry[] = [
  { kind: 'item', id: 'definition', label: '转到定义', actionId: 'editor.action.revealDefinition', title: '转到定义' },
  { kind: 'item', id: 'references', label: '转到引用', actionId: 'editor.action.goToReferences', title: '转到引用' },
  { kind: 'item', id: 'highlight', label: '高亮', shortcut: 'F8', shortcutStyle: 'inter', highlight: true, actionId: 'corum.toggleWordHighlight', title: '高亮光标处词的当前文件引用（F8 切换）' },
  { kind: 'sep', id: 'sep-after-highlight' },
  { kind: 'item', id: 'find', label: '查找…', shortcut: '⌘F', shortcutStyle: 'mono', actionId: 'actions.find', title: '查找…（⌘F）' },
  { kind: 'item', id: 'find-selection', label: '查找选中', actionId: 'actions.findWithSelection', title: '查找选中内容' },
  { kind: 'item', id: 'replace', label: '替换…', shortcut: '⌘⌥F', shortcutStyle: 'mono', actionId: 'editor.action.startFindReplaceAction', title: '替换…（⌘⌥F）' },
  { kind: 'sep', id: 'sep-before-add-chat' },
  { kind: 'item', id: 'add-to-chat', label: '添加选中代码到对话', actionId: ADD_SELECTION_TO_CHAT_ACTION, title: '添加选中代码到对话（需先选中代码）' },
]

/** 菜单项最小执行面（真实实例为 `IStandaloneCodeEditor`）。 */
export interface EditorContextMenuHost {
  getModel: () => {
    getValueInRange: (selection: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }) => string
  } | null
  getSelection: () => { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number; isEmpty: () => boolean } | null
  trigger: (source: string, handlerId: string, payload: unknown) => void
}

/** 「添加选中代码到对话」要求非空选区（既有 action precondition 为 `editorHasSelection`）。 */
export function hasNonEmptySelection(host: EditorContextMenuHost): boolean {
  const selection = host.getSelection()
  return selection !== null && !selection.isEmpty()
}

/** 计算单项是否 disabled 及原因（无原因返回 null）。 */
export function editorMenuItemDisabledReason(entry: Extract<EditorContextMenuEntry, { kind: 'item' }>, host: EditorContextMenuHost | null): string | null {
  if (host === null || host.getModel() === null) return '编辑器或当前文件模型尚未就绪'
  if (entry.id === 'add-to-chat' && !hasNonEmptySelection(host)) return '请先选中一段非空代码再添加到对话'
  return null
}

/** 执行菜单项对应的动作（统一走 Monaco 实例 `trigger`，复用 `corum.add-selection-to-chat` 既有实现）。 */
export function runEditorContextMenuAction(host: EditorContextMenuHost, actionId: string): void {
  host.trigger('corum', actionId, null)
}

export interface EditorContextMenuState {
  readonly x: number
  readonly y: number
}

export interface EditorContextMenuProps {
  state: EditorContextMenuState
  host: EditorContextMenuHost | null
  highlightEnabled: boolean
  onToggleHighlight: () => void
  onClose: () => void
}

/** 代码区自建右键菜单（portal 到 body，点外部 / Esc 关闭）。 */
export function EditorContextMenu({ state, host, highlightEnabled, onToggleHighlight, onClose }: EditorContextMenuProps): React.ReactElement {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [position] = useState(() => {
    const width = typeof window === 'undefined' ? 1024 : window.innerWidth
    const height = typeof window === 'undefined' ? 768 : window.innerHeight
    // 菜单总高 ≈ 7*26 + 2*1 + 8*2 + 12 + 2 ≈ 228，防底部/右侧越界。
    const x = Math.max(0, Math.min(state.x, width - EDITOR_CONTEXT_MENU_WIDTH - 4))
    const y = Math.max(0, Math.min(state.y, height - 236))
    return { x, y }
  })

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (target !== null && menuRef.current?.contains(target) === true) return
      onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('mousedown', onPointerDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('mousedown', onPointerDown, true)
    }
  }, [onClose])

  return createPortal(
    <div
      ref={menuRef}
      className={css.editorContextMenu}
      style={{ left: position.x, top: position.y }}
      role="menu"
      aria-label="代码区右键菜单"
      data-editor-context-menu=""
      data-highlight-enabled={highlightEnabled ? 'true' : 'false'}
      onContextMenu={event => event.preventDefault()}
    >
      {EDITOR_CONTEXT_MENU_ENTRIES.map((entry) => {
        if (entry.kind === 'sep') {
          return <div key={entry.id} className={css.editorContextMenuSep} role="separator" data-menu-sep="" />
        }
        const disabledReason = editorMenuItemDisabledReason(entry, host)
        return (
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            className={`${css.editorContextMenuItem}${entry.highlight === true ? ` ${css.editorContextMenuItemHighlight}` : ''}`}
            disabled={disabledReason !== null}
            title={disabledReason ?? entry.title}
            data-menu-item={entry.id}
            onClick={() => {
              if (entry.highlight === true) onToggleHighlight()
              else if (host !== null) runEditorContextMenuAction(host, entry.actionId)
              onClose()
            }}
          >
            {entry.highlight === true ? (
              <span className={`${css.editorContextMenuCheck}${highlightEnabled ? ` ${css.editorContextMenuCheckOn}` : ''}`} data-menu-check="">
                <Check size={12} strokeWidth={2.2} />
              </span>
            ) : (
              <span className={css.editorContextMenuPad} aria-hidden="true" />
            )}
            <span className={css.editorContextMenuLabel}>{entry.label}</span>
            {entry.shortcut !== undefined && (
              <span className={`${css.editorContextMenuShortcut}${entry.shortcutStyle === 'inter' ? ` ${css.editorContextMenuShortcutInter}` : ''}`}>
                {entry.shortcut}
              </span>
            )}
          </button>
        )
      })}
    </div>,
    document.body,
  )
}
