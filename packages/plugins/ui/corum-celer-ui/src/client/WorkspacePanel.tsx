/**
 * 工作区面板内容（`design.lib.pen` → `C · 框架 区域` ⑦ `slot · 面板内容` 内的
 * `slot · 工作区 · 编辑器` FIVh8 + `slot · 资源管理器（工作区常驻列 210）` ufMLA）。
 *
 * ## 1:1 还原
 *
 * 面板内容区 826×809 内部（设计稿 l3ZmF 的 NwIFI）：
 *
 * ```
 * 编辑器 615                    │1│ 资源管理器常驻列 210（$bg-deep）
 * ├─ 文件 tab 条 36（pad [0,8] gap 4）
 * │   ├─ file-tab session.ts（选中 107×30 $glass-2 + $glass-border）
 * │   ├─ file-tab diff · 3（85×30）
 * │   ├─ file-tab avatar.png（108×30）
 * │   └─ btn · 打开文件（26×26）
 * ├─ separator 1px
 * └─ 内容区 772（pad [0,24] gap 6）
 * ```
 *
 * file-tab 组件（kX64i）：r6 · pad `[0,8]` · gap 6 · ftype 图标 12×12 `$label-tertiary` ·
 * name fs 11.5 `$label-secondary` · x 图标 10×10 `$label-tertiary`。
 *
 * 资源管理器列：`$bg-deep` 底 · pad `[0,12]` · 常驻（不是独立 tab）。
 * 设计稿 ⑨ 注明「可拖 160–360」。
 *
 * @module @corum/corum-celer-ui/client/WorkspacePanel
 */
import { useCallback, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { FileCode, FileDiff, FileImage, FolderOpen, Plus, X } from 'lucide-react'
import { INITIAL_LAYOUT_SIZES, RESIZE_LIMITS } from './layout-resize.ts'
import { ResizeHandle } from './ResizeHandle.tsx'
import css from './WorkspacePanel.module.css'

/** 文件 tab（设计稿 zZpVG 的 file-tab）。 */
export interface FileTab {
  readonly id: string
  readonly name: string
  /** 文件类型图标（设计稿 ftype）。 */
  readonly kind: 'code' | 'diff' | 'image'
  readonly active?: boolean
  /** diff 的 +/- 计数（设计稿 `diff · 3`）。 */
  readonly badge?: string
}

/** 资源管理器节点（本阶段照设计稿占位；后续接真文件树）。 */
export interface ExplorerNode {
  readonly id: string
  readonly name: string
  readonly depth: number
  readonly kind: 'folder' | 'file'
  readonly expanded?: boolean
}

/** 设计稿 ⑦ 的示例数据（逐字照抄）。 */
export const DESIGN_FILE_TABS: readonly FileTab[] = [
  { id: 'f1', name: 'session.ts', kind: 'code', active: true },
  { id: 'f2', name: 'diff · 3', kind: 'diff', badge: '3' },
  { id: 'f3', name: 'avatar.png', kind: 'image' },
]

/** 资源管理器示例（设计稿 ufMLA 只给了 slot-hint，本列内容按设计稿口径占位）。 */
export const DESIGN_EXPLORER_NODES: readonly ExplorerNode[] = [
  { id: 'n1', name: 'src', depth: 0, kind: 'folder', expanded: true },
  { id: 'n2', name: 'client', depth: 1, kind: 'folder', expanded: true },
  { id: 'n3', name: 'session.ts', depth: 2, kind: 'file' },
  { id: 'n4', name: 'avatar.png', depth: 2, kind: 'file' },
  { id: 'n5', name: 'host', depth: 1, kind: 'folder' },
  { id: 'n6', name: 'package.json', depth: 0, kind: 'file' },
]

/** 文件类型图标（设计稿 ftype：file-code / diff / image）。 */
function FileTypeIcon({ kind }: { kind: FileTab['kind'] }): ReactElement {
  const props = { size: 12, strokeWidth: 2, color: 'var(--celer-label-tertiary)' }
  switch (kind) {
    case 'code': return <FileCode {...props} />
    case 'diff': return <FileDiff {...props} />
    case 'image': return <FileImage {...props} />
  }
}

/**
 * 工作区面板内容（编辑器 615 + 资源管理器 210）。
 * @param props.tabs - 文件 tab（缺省用设计稿示例）。
 * @param props.nodes - 资源管理器节点（缺省用设计稿示例）。
 * @returns 面板内容元素树。
 */
export function WorkspacePanel({
  tabs = DESIGN_FILE_TABS, nodes = DESIGN_EXPLORER_NODES,
}: {
  tabs?: readonly FileTab[]
  nodes?: readonly ExplorerNode[]
}): ReactElement {
  // 资源管理器列宽可拖（设计稿 ufMLA「可拖 160–360」）。拖拽状态属于面板内部
  // （该列只存在于工作区面板内，不属于跨面板骨架）。
  const [explorerW, setExplorerW] = useState(INITIAL_LAYOUT_SIZES.explorer)
  const dragStart = useRef<{ size: number } | null>(null)
  const begin = useCallback(() => { dragStart.current = { size: explorerW } }, [explorerW])
  const apply = useCallback((offset: number) => {
    const s = dragStart.current
    if (s === null) return
    // 资源管理器在右区右侧：指针向左拖（offset 负）→ 列变宽，所以取 -offset。
    const [min, max] = RESIZE_LIMITS.explorer
    const next = Math.min(max, Math.max(min, Math.round(s.size - offset)))
    setExplorerW(next)
  }, [])
  const end = useCallback(() => { dragStart.current = null }, [])
  return (
    <div className={css.workspace}>
      {/* slot · 工作区 · 编辑器（615） */}
      <div className={css.editor}>
        {/* 文件 tab 条 36：pad [0,8] gap 4 */}
        <div className={css.fileTabStrip} role="tablist" aria-label="文件">
          {tabs.map((tab) => (
            <div
              key={tab.id}
              className={css.fileTab}
              role="tab"
              aria-selected={tab.active === true}
              data-file-tab-id={tab.id}
              data-active={tab.active === true ? 'true' : 'false'}
            >
              <FileTypeIcon kind={tab.kind} />
              <span className={css.fileTabName}>{tab.name}</span>
              <X size={10} strokeWidth={2} color="var(--celer-label-tertiary)" />
            </div>
          ))}
          <button type="button" className={css.openFileButton} aria-label="打开文件">
            <Plus size={14} strokeWidth={2} color="var(--celer-label-secondary)" />
          </button>
        </div>

        <div className={css.separator} />

        {/* 内容区（编辑器 / 预览）：pad [0,24] gap 6 */}
        <div className={css.editorContent}>
          <span className={css.contentHint}>
            编辑器内容：代码 / diff / 图片预览 / 素材预览（缩放 · 旋转 · 透明底）
          </span>
        </div>
      </div>

      <ResizeHandle
        axis="vertical"
        label="调整资源管理器列宽"
        testId="resize-explorer"
        onResizeStart={begin}
        onResize={apply}
        onResizeEnd={end}
      />

      {/* slot · 资源管理器（工作区常驻列 210 · 可拖 160–360）：$bg-deep · pad [0,12] */}
      <div className={css.explorer} style={{ width: explorerW }}>
        <div className={css.explorerHead}>资源管理器</div>
        {nodes.map((node) => (
          <div
            key={node.id}
            className={css.explorerNode}
            data-node-id={node.id}
            data-kind={node.kind}
            style={{ paddingLeft: `${12 + node.depth * 12}px` }}
          >
            {node.kind === 'folder'
              ? <FolderOpen size={13} strokeWidth={2} color="var(--celer-label-tertiary)" />
              : <FileCode size={13} strokeWidth={2} color="var(--celer-label-tertiary)" />}
            <span className={css.explorerName}>{node.name}</span>
          </div>
        ))}
        <div className={css.explorerHint}>工作区常驻列 210 · 可拖 160–360</div>
      </div>
    </div>
  )
}
