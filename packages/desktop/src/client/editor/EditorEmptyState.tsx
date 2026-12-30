/**
 * EditorEmptyState — `编辑器.pen` 行 15 两屏空态主区与未打开文件夹提示。
 *
 * - `EditorEmptyState` 对应 `Kfhv2`（`I2gYz` 有根 0 tab）/ `Xz3qe`（`emUDg` 无根）：
 *   容器 fill `$bg-deep`、pad 24、居中；empty-col `gap 18` 放 64×64 opacity 0.16
 *   Celer 水印、4 行纯文本快捷键（无 kbd 框）与 tip；仅无根态多挂 `FHLi4` 描边按钮。
 * - 水印复用 `corum-celer-ui/WorkspacePanel.tsx` 的开口环弧线算法（band 尺寸、
 *   innerRadius、startAngle 35.5、sweepAngle 289、粉点矩形坐标完全一致）。
 * - `⇧⌘P` / `⌘P` 提示文字照稿面画，**本组件不接这两个键的监听**（浮层属 S21 屏）。
 */
import { FolderOpen } from 'lucide-react'
import css from './EditorEmptyState.module.css'

/** `Kfhv2` `ZCfY1` 的 4 行纯文本快捷键（顺序照稿面）。 */
const EMPTY_SHORTCUTS: readonly { key: string; label: string }[] = [
  { key: '⇧⌘P', label: '命令面板' },
  { key: '⌘P', label: '快速打开' },
  { key: '⌘O', label: '打开文件' },
  { key: '⌘N', label: '新建文件' },
]

/** 64×64 水印开口环参数（`wbeqc` 三个 ellipse 子图形）。 */
const WATERMARK_START_ANGLE = 35.5
const WATERMARK_SWEEP_ANGLE = 289
const WATERMARK_BANDS = [
  { size: 64, innerRadius: 0.8527 },
  { size: 51.0976, innerRadius: 0.8155 },
  { size: 38.208, innerRadius: 0.7468 },
] as const

/** 画开口圆环的 SVG `d`（0° 在右侧、顺时针为正，与 WorkspacePanel.tsx:111 同款算法）。 */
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

/** `wbeqc` 水印：64×64、opacity 0.16，三层 `$mark-cream` 开口环 + `$mark-pink` 圆角点。 */
export function EditorEmptyWatermark(): React.ReactElement {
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
            stroke="var(--corum-mark-cream, #F2EFE5)"
            strokeWidth={outer - inner}
            strokeLinecap="butt"
          />
        )
      })}
      <rect x={32.608} y={29.856} width={5.3376} height={5.3376} rx={0.3738} fill="var(--corum-mark-pink, #F5276C)" />
    </svg>
  )
}

export interface EditorEmptyStateProps {
  /** 是否已打开文件夹；false（`emUDg`）时多渲染 `FHLi4` 主按钮并给 `⌘N` 挂降级 title。 */
  hasRoot: boolean
  /** 点击「打开文件夹…」（`FHLi4`）。 */
  onOpenFolder: () => void
  /** `FHLi4` 是否繁忙（对话框打开期间防连点）。 */
  openFolderBusy?: boolean
}

/** `Kfhv2` / `Xz3qe` 主区空态（有根 0 tab 与无根共用，仅无根多 `FHLi4`）。 */
export function EditorEmptyState({ hasRoot, onOpenFolder, openFolderBusy = false }: EditorEmptyStateProps): React.ReactElement {
  return (
    <div className={css.emptyState} data-editor-empty-state={hasRoot ? 'root' : 'no-root'}>
      <div className={css.emptyCol}>
        <EditorEmptyWatermark />
        <div className={css.shortcuts} data-empty-shortcuts="true">
          {EMPTY_SHORTCUTS.map(item => (
            <div
              key={item.key}
              className={css.shortcut}
              data-empty-shortcut={item.key}
              title={item.key === '⌘N' && !hasRoot ? '请先打开文件夹后再新建文件' : undefined}
            >
              <span className={css.shortcutKey}>{item.key}</span>
              <span className={css.shortcutLabel}>{item.label}</span>
            </div>
          ))}
        </div>
        <span className={css.emptyTip}>也可以把文件拖进窗口</span>
        {!hasRoot && (
          <button
            type="button"
            className={css.openFolderBtn}
            disabled={openFolderBusy}
            data-empty-open-folder="true"
            onClick={onOpenFolder}
          >
            <FolderOpen size={12} strokeWidth={1.8} />
            <span>打开文件夹…</span>
          </button>
        )}
      </div>
    </div>
  )
}
