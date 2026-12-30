/**
 * UnsavedCloseDialog — 编辑器列「单个脏 tab 关闭」三键确认对话框（稿面 `CHvqi`）。
 *
 * 独立组件，不改共享 `ConfirmDialog`（避免影响设置中心 / 模型弹窗等全仓调用方）。
 * 规格对应 `CHvqi`：
 * - `yYUQN` scrim：`#0E0E1C99`（无 blur / r0）覆盖整窗 1600×1000
 * - `MsM5e` dialog：宽 460 / r0 / `0 16px 40px #00000080` / 1px `$glass-border` / pad 20 / gap 14
 *   （dark `#1B1B27`、light `#FFFFFF`；居中按裁决 1 与 `Q6OAi8` 一致取整窗水平垂直居中，不写死 x=421）
 * - 按钮 DOM 顺序按 `wBHeO` 画面：`sp` 左推 → 不保存 → 取消 → 保存并关闭（全 r0、h32、内容 hug 宽）
 * - 描述「3 处」为稿面摆拍数字，代码只有布尔脏判定，如实降级不带数字（裁决 3）。
 */

import type { ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { FilePen } from 'lucide-react'
import css from './UnsavedCloseDialog.module.css'

export interface UnsavedCloseDialogProps {
  /** tab 显示文件名（如 sidebar.tsx / 未命名-1）。 */
  readonly fileName: string
  /** 「保存并关闭」写盘进行中：禁用三按钮防止重复提交。 */
  readonly busy?: boolean
  /** 「不保存」直接丢弃修改并关闭。 */
  readonly onDiscard: () => void
  /** 「取消」只关对话框、保留 tab。 */
  readonly onCancel: () => void
  /** 「保存并关闭」写盘成功后再关闭。 */
  readonly onSaveAndClose: () => void
}

export function UnsavedCloseDialog({ fileName, busy = false, onDiscard, onCancel, onSaveAndClose }: UnsavedCloseDialogProps): ReactElement | null {
  if (typeof document === 'undefined') return null
  return createPortal(
    <div className={css.scrim} data-unsaved-close-scrim="">
      <div
        className={css.dialog}
        role="alertdialog"
        aria-modal="true"
        aria-label="保存修改确认"
        aria-labelledby="unsaved-close-dialog-title"
        aria-describedby="unsaved-close-dialog-desc"
        data-unsaved-close-dialog=""
        onClick={e => e.stopPropagation()}
      >
        <div className={css.header}>
          <FilePen className={css.icon} size={15} width={15} height={15} strokeWidth={2} aria-hidden="true" />
          <div id="unsaved-close-dialog-title" className={css.title} data-unsaved-close-title="">保存对 {fileName} 的修改？</div>
        </div>
        <div id="unsaved-close-dialog-desc" className={css.desc} data-unsaved-close-desc="">
          这个文件有未保存的修改；不保存会丢掉它们，且无法从历史恢复。
        </div>
        <div className={css.actions} data-unsaved-close-actions="">
          <span className={css.spacer} data-unsaved-close-spacer="" aria-hidden="true" />
          <button
            type="button"
            className={`${css.btn} ${css.btnDiscard}`}
            data-unsaved-close-discard=""
            disabled={busy}
            onClick={onDiscard}
          >
            不保存
          </button>
          <button
            type="button"
            className={`${css.btn} ${css.btnCancel}`}
            data-unsaved-close-cancel=""
            disabled={busy}
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className={`${css.btn} ${css.btnSave}`}
            data-unsaved-close-save=""
            disabled={busy}
            onClick={onSaveAndClose}
          >
            保存并关闭
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
