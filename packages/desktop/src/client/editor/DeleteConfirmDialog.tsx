/**
 * DeleteConfirmDialog — 资源管理器删除确认弹窗（稿面 `编辑器.pen` `dHgst`）。
 *
 * 独立本屏组件，不改共享 `ConfirmDialog`（避免影响设置中心 / 另存覆盖确认等调用方）。
 * 文案说明：host `corumFs/delete`（corum-fs.ts）执行的是 `rm(..., { recursive: true, force: true })`
 * 永久删除，因此正文与按钮如实写「永久删除，无法恢复」「删除」，不做任何可恢复承诺。
 */
import { useEffect, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { Trash2 } from 'lucide-react'
import css from './DeleteConfirmDialog.module.css'

export interface DeleteConfirmDialogProps {
  /** 待删除文件 / 文件夹名（basename）。 */
  readonly fileName: string
  /** 是否目录（目录额外提示内部全部内容一并删除）。 */
  readonly isDir?: boolean
  /** 删除执行中：禁用两个按钮防重复提交。 */
  readonly busy?: boolean
  /** 点击「删除」。 */
  readonly onConfirm: () => void
  /** 点击「取消」或按 Escape。 */
  readonly onCancel: () => void
}

export function DeleteConfirmDialog({ fileName, isDir = false, busy = false, onConfirm, onCancel }: DeleteConfirmDialogProps): ReactElement | null {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      if (!busy) onCancel()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [busy, onCancel])

  if (typeof document === 'undefined') return null
  return createPortal(
    <div className={css.scrim} data-delete-confirm-scrim="">
      <div
        className={css.dialog}
        role="alertdialog"
        aria-modal="true"
        aria-label="删除确认"
        aria-labelledby="delete-confirm-dialog-title"
        aria-describedby="delete-confirm-dialog-desc"
        data-delete-confirm-dialog=""
        onClick={e => e.stopPropagation()}
      >
        <div className={css.header}>
          <Trash2 className={css.icon} size={14} width={14} height={14} strokeWidth={2} aria-hidden="true" />
          <div id="delete-confirm-dialog-title" className={css.title} data-delete-confirm-title="">删除 {fileName}？</div>
        </div>
        <div id="delete-confirm-dialog-desc" className={css.desc} data-delete-confirm-desc="">
          {isDir ? '文件夹及内部所有内容将被永久删除，无法恢复。' : '文件将被永久删除，无法恢复。'}
        </div>
        <div className={css.actions} data-delete-confirm-actions="">
          <button
            type="button"
            className={`${css.btn} ${css.btnCancel}`}
            data-delete-confirm-cancel=""
            disabled={busy}
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className={`${css.btn} ${css.btnDanger}`}
            data-delete-confirm-ok=""
            disabled={busy}
            onClick={onConfirm}
          >
            删除
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
