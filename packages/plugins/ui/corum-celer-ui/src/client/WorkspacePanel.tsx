/**
 * 工作区面板内容（`design.lib.pen` → `C · 框架 区域` ⑦ `slot · 面板内容` 内的
 * `slot · 工作区 · 编辑器` FIVh8 + `slot · 资源管理器（工作区常驻列 210）` ufMLA）。
 *
 * ## 默认空态（编辑器面板内两处空态：已迁至 `编辑器.pen`）
 *
 * `design.lib.pen` 旧稿 `F8drI` / `KCmdi` 已移除（见 `B02CP`：「编辑器空态已迁至 编辑器.pen」），
 * 最新右区整体空态是 `vSKbj`（在 `PanelContainer.tsx` 的 `PanelEmpty` 实现，**不是本文件**）。
 *
 * 本组件内的「未打开文件 / 未打开文件夹」按 `编辑器.pen` §06（`Kfhv2` / `bnElO`）取规格；
 * 未传入 `tabs` / `nodes`（或传空数组）时仍渲染这两处面板内空态，绝不显示设计稿示例数据
 * （示例 tab / 示例节点）与说明性文字（`K7XbLa`）：
 *
 * ```
 * 编辑器列                    │1│ 资源管理器（$glass-1，宽可拖 160–360）
 * ├─ 文件 tab 条 36（pad [0,8] gap 4）
 * │   ├─ [传入 tabs 非空时渲染 file-tab]
 * │   └─ btn · 打开文件（26×26）
 * ├─ separator 1px
 * └─ 内容区（未打开文件 ⇒ 编辑器.pen `Kfhv2` 空态）
 *     └─ 空态 · 未打开文件（fill × fill · $bg-deep · pad 24 · 居中）
 *         └─ empty-col（vertical · gap 18 · 居中）
 *             ├─ watermark Celer 标识 64×64（opacity 0.16，三层环 + 粉点）
 *             ├─ shortcuts（vertical · gap 9）：4 行 shortcut（gap 12）
 *             └─ tip「也可以把文件拖进窗口」（$label-tertiary）
 *
 * 资源管理器未打开文件夹 ⇒ 编辑器.pen `bnElO` 空态（pad 16 · gap 6）：
 * ├─ head（folder 13×13 + 「未打开文件夹」）
 * ├─ d「打开后在这里浏览项目文件。」
 * └─ link「打开文件夹…」（接桌面桥 pickDirectory；桥缺席 disabled 降级）
 * ```
 *
 * @module @corum/corum-celer-ui/client/WorkspacePanel
 */
import { useCallback, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { FileCode, FileDiff, FileImage, Folder, FolderOpen, Plus, X } from 'lucide-react'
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

/**
 * 设计稿示例数据（仅作设计稿参考保留导出，**不再作为默认 props**）。
 * @deprecated 唤起工作区默认渲染空态；测试或后续接线请显式传 `tabs`。
 */
export const DESIGN_FILE_TABS: readonly FileTab[] = [
  { id: 'f1', name: 'session.ts', kind: 'code', active: true },
  { id: 'f2', name: 'diff · 3', kind: 'diff', badge: '3' },
  { id: 'f3', name: 'avatar.png', kind: 'image' },
]

/**
 * 资源管理器示例数据（仅作设计稿参考保留导出，**不再作为默认 props**）。
 * @deprecated 唤起工作区默认渲染空态；测试或后续接线请显式传 `nodes`。
 */
export const DESIGN_EXPLORER_NODES: readonly ExplorerNode[] = [
  { id: 'n1', name: 'src', depth: 0, kind: 'folder', expanded: true },
  { id: 'n2', name: 'client', depth: 1, kind: 'folder', expanded: true },
  { id: 'n3', name: 'session.ts', depth: 2, kind: 'file' },
  { id: 'n4', name: 'avatar.png', depth: 2, kind: 'file' },
  { id: 'n5', name: 'host', depth: 1, kind: 'folder' },
  { id: 'n6', name: 'package.json', depth: 0, kind: 'file' },
]

/** 空态快捷键 4 行（`编辑器.pen` `Kfhv2` 逐字照抄，纯展示不可点击）。 */
const EMPTY_SHORTCUTS: readonly { readonly key: string; readonly label: string }[] = [
  { key: '⇧⌘P', label: '命令面板' },
  { key: '⌘P', label: '快速打开' },
  { key: '⌘O', label: '打开文件' },
  { key: '⌘N', label: '新建文件' },
]

/** `编辑器.pen` `wbeqc` 开口环参数（64×64 水印三层环共用）。 */
const WATERMARK_START_ANGLE = 35.5
const WATERMARK_SWEEP_ANGLE = 289
const WATERMARK_BANDS = [
  { size: 64, innerRadius: 0.8527 },
  { size: 51.0976, innerRadius: 0.8155 },
  { size: 38.208, innerRadius: 0.7468 },
] as const

/**
 * 画一个开口圆环的 SVG `d`（与 `CelerMark` 同一弧线算法：0° 在右侧、顺时针为正）。
 * @param cx - 圆心 x。
 * @param cy - 圆心 y。
 * @param r - 中线半径。
 * @param startDeg - 起始角（度）。
 * @param sweepDeg - 扫过角（度）。
 * @returns `d` 属性字符串。
 */
function ringArcPath(cx: number, cy: number, r: number, startDeg: number, sweepDeg: number): string {
  const rad = (deg: number): number => (deg * Math.PI) / 180
  const a0 = rad(startDeg)
  const a1 = rad(startDeg + sweepDeg)
  const x0 = cx + r * Math.cos(a0)
  const y0 = cy + r * Math.sin(a0)
  const x1 = cx + r * Math.cos(a1)
  const y1 = cy + r * Math.sin(a1)
  const largeArc = sweepDeg > 180 ? 1 : 0
  return `M ${x0} ${y0} A ${r} ${r} 0 ${largeArc} 1 ${x1} ${y1}`
}

/** 空态水印（`编辑器.pen` `Kfhv2` 下 `wbeqc`：64×64、opacity 0.16，三层开口环 + 粉点）。 */
function WorkspaceWatermark(): ReactElement {
  return (
    <svg
      className={css.watermark}
      width={64}
      height={64}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      data-empty-watermark="true"
    >
      {WATERMARK_BANDS.map((band, index) => {
        const outer = band.size / 2
        const inner = outer * band.innerRadius
        const mid = (outer + inner) / 2
        return (
          <path
            key={index}
            d={ringArcPath(32, 32, mid, WATERMARK_START_ANGLE, WATERMARK_SWEEP_ANGLE)}
            stroke="var(--celer-mark-cream)"
            strokeWidth={outer - inner}
            strokeLinecap="butt"
          />
        )
      })}
      <rect x={32.608} y={29.856} width={5.3376} height={5.3376} rx={0.3738} fill="var(--celer-mark-pink)" />
    </svg>
  )
}

/** 空态 · 未打开文件（`编辑器.pen` `Kfhv2`）。 */
function EmptyEditor(): ReactElement {
  return (
    <div className={css.emptyFileState} data-workspace-empty="editor">
      <div className={css.emptyCol}>
        <WorkspaceWatermark />
        <div className={css.shortcuts} data-empty-shortcuts="true">
          {EMPTY_SHORTCUTS.map((item) => (
            <div key={item.key} className={css.shortcut} data-shortcut={item.key}>
              <span className={css.shortcutKey} data-shortcut-key="true">{item.key}</span>
              <span className={css.shortcutLabel} data-shortcut-label="true">{item.label}</span>
            </div>
          ))}
        </div>
        <span className={css.emptyTip}>也可以把文件拖进窗口</span>
      </div>
    </div>
  )
}

/** 桌面桥 `window.corumDesktop.pickDirectory` 的窄化面（红线 3：不耦合实现包）。 */
interface PickDirectoryBridge {
  readonly pickDirectory?: (options?: { title?: string; defaultPath?: string }) =>
    Promise<{ path: string | null; cancelled?: boolean; error?: string }>
}

/** 读取目录选择桥；SSR / 测试无 window 时返回 undefined。 */
function getPickDirectory(): NonNullable<PickDirectoryBridge['pickDirectory']> | undefined {
  if (typeof window === 'undefined') return undefined
  const bridge = (window as unknown as { corumDesktop?: PickDirectoryBridge }).corumDesktop
  return typeof bridge?.pickDirectory === 'function' ? bridge.pickDirectory : undefined
}

/** 空态 · 未打开文件夹（`编辑器.pen` `bnElO`）。 */
function EmptyExplorer(): ReactElement {
  const pickDirectory = getPickDirectory()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const onPick = useCallback(() => {
    if (pickDirectory === undefined || busy) return
    setBusy(true)
    setError(null)
    pickDirectory({ title: '打开文件夹' })
      .then((result) => {
        if (result.error !== undefined) setError(result.error)
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => { setBusy(false) })
  }, [pickDirectory, busy])

  return (
    <div className={css.explorerEmpty} data-workspace-empty="explorer">
      <div className={css.explorerEmptyHead}>
        <Folder size={13} strokeWidth={2} color="var(--celer-label-tertiary)" />
        <span className={css.explorerEmptyTitle}>未打开文件夹</span>
      </div>
      <div className={css.explorerEmptyDesc}>打开后在这里浏览项目文件。</div>
      {pickDirectory === undefined ? (
        <button
          type="button"
          className={css.explorerLink}
          disabled
          title="当前环境未提供选择文件夹能力（缺少 window.corumDesktop.pickDirectory）"
        >
          打开文件夹…
        </button>
      ) : (
        <button
          type="button"
          className={css.explorerLink}
          data-open-folder="true"
          disabled={busy}
          onClick={onPick}
          title={error ?? undefined}
        >
          打开文件夹…
        </button>
      )}
      {error !== null && <div className={css.explorerError} role="alert">{error}</div>}
    </div>
  )
}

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
 * @param props.tabs - 文件 tab（未传或空数组时文件 tab 条只留 `+`，内容区走空态）。
 * @param props.nodes - 资源管理器节点（未传或空数组时按 `编辑器.pen` `bnElO` 渲染「未打开文件夹」空态）。
 * @returns 面板内容元素树。
 */
export function WorkspacePanel({
  tabs, nodes,
}: {
  tabs?: readonly FileTab[]
  nodes?: readonly ExplorerNode[]
}): ReactElement {
  const fileTabs = tabs ?? []
  const explorerNodes = nodes ?? []
  const hasTabs = fileTabs.length > 0
  const hasNodes = explorerNodes.length > 0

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
          {fileTabs.map((tab) => (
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

        {/* 内容区（编辑器 / 预览）：未打开文件时渲染 编辑器.pen `Kfhv2` 空态 */}
        <div className={css.editorContent} data-editor-empty={hasTabs ? 'false' : 'true'}>
          {!hasTabs && <EmptyEditor />}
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
        {hasNodes ? (
          <>
            <div className={css.explorerHead}>资源管理器</div>
            {explorerNodes.map((node) => (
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
          </>
        ) : (
          <EmptyExplorer />
        )}
      </div>
    </div>
  )
}
