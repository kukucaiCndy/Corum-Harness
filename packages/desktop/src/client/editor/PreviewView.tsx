/**
 * PreviewView — 编辑区文件预览渲染层（HANDOFF §七.6，2026-09-05 第三十一轮）。
 *
 * 四类预览（EditorColumn 按 tab 类型分流）：
 *   - **Markdown**：复用官方 `MarkdownText` 原语（dsh-client-ui-primitives，
 *     与 chat 包 AssistantMarkdown 同一渲染管线：GFM/代码块/表格/KaTeX）。
 *     文本内容直接走 tab.content（corumFs/read），源码 ⟷ 预览可切换。
 *   - **SVG**：文本内联 `<svg>` 渲染（本地文件无 XSS 顾虑），源码可切换。
 *   - **图片**（jpg/jpeg/png/bmp/gif/webp）：corumFs/readBinary（base64）→
 *     `<img src={data:...}>`；二进制不进 Monaco（host read 端有防御）。
 *   - **视频**（mp4/webm/mov…）：`/corumfs/<path>` 同源 URL（host webserver
 *     流式 + Range），`<video controls>` 原生播放。
 *
 * @module corum-desktop/client/editor/PreviewView
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MarkdownDelegateProvider, MarkdownText, type MarkdownLabels, type MarkdownPathImages } from '@deepseek-ai/dsh-client-ui-primitives'
import { FileWarning, FlipHorizontal, Grid2x2, Minus, Plus, RotateCw } from 'lucide-react'
import css from './EditorColumn.module.css'
import {
  corumFsImageUrl,
  isHttpOrigin,
  openMarkdownExternalLink,
  resolveMarkdownExternalAbsolute,
  resolveMarkdownLocalPath,
  useMarkdownCodeChrome,
} from './markdown-preview-runtime.tsx'
import { MARKDOWN_SYNC_SCROLL_HINT, useMarkdownScrollSyncPreview, type MarkdownSyncSourceEditor } from './markdown-scroll-sync.ts'

/** Markdown chrome 文案（无 locale 服务可用——中文环境硬编码，与 chat 包同形）。
 *  code 块 chrome 由本文件自绘（官方 banner 在 CSS 隐藏），这里保留 labels 以满足 `MarkdownLabels` 必填类型。 */
const MD_LABELS: MarkdownLabels = {
  code: { copyLabel: '复制', copiedLabel: '已复制' },
  footnotes: '脚注',
}

/** Markdown 预览的打开面（由 EditorColumn 传入分组打开与外部只读预览能力）。 */
export interface MarkdownPreviewProps {
  text: string
  /** 当前 Markdown 文件的编辑器内路径（如 `/docs/README.md`），用于解析相对图片与链接。 */
  path?: string | undefined
  /** 工作区根绝对路径（判断绝对路径目标是否在工作区内）。 */
  workspaceRoot?: string | null | undefined
  /** 打开工作区内相对路径（以 `/` 开头，走 `openFileInGroup` 固定打开）。 */
  onOpenFile?: ((relPath: string) => void | Promise<unknown>) | undefined
  /** 打开工作区外绝对路径（`openExternalPreview` 登记只读预览后打开）。 */
  onOpenAbsoluteFile?: ((absolutePath: string) => void) | undefined
  /** 本地链接带 `#L<n>` 行号时，文件打开后的行跳转（由 EditorColumn 注入 monaco-bridge revealLine）。 */
  onRevealLine?: ((line: number) => void) | undefined
  /** 读图片二进制（corumFs/readBinary），用于非 http(s) 运行 origin 时的 `data:` URL 兜底。 */
  readBinary?: ((relPath: string) => Promise<{ ok: boolean; value?: { mime: string; base64: string } }>) | undefined
  /** 测试注入：覆盖运行期 window.location.protocol（`corumapp:` 触发 data: URL 分支）。 */
  imageOriginProtocol?: string | undefined
  /** 预览形态：`page`（S11 整页预览，默认）/ `split`（S23 双栏预览，窄栏密度 + 同步滚动 + 提示行）。 */
  variant?: 'page' | 'split' | undefined
  /** S23 双栏态左侧 Monaco 实例（用于双向同步滚动；`null` / 未就绪时不挂载同步桥）。 */
  syncSourceEditor?: MarkdownSyncSourceEditor | null | undefined
}

/**
 * Markdown 预览（S11 `svLC9` / `A6Oau`）：
 * - 官方 `MarkdownText`（settled 渲染）+ `MarkdownDelegateProvider`（外链、本地链接）+ `pathImages`（本地图片）；
 * - 本地图片双路径：`window.location.protocol` 为 http(s) 时映射同源 `/corumfs/<相对路径>`（`vocabularyImageUrl` 放行 http/https）；
 *   自定义 scheme（`corumapp:` 等）下改用 `readBinary` 预热 `data:` URL（`vocabularyImageUrl` 同样放行 data:）；
 * - 代码块保留官方 `CodeBlock` 的 Shiki `<pre>`（着色完整保留），自绘 header + 11×11 copy 图标钮，官方 banner 由 CSS 隐藏。
 */
export function MarkdownPreview({
  text,
  path = '',
  workspaceRoot = null,
  onOpenFile,
  onOpenAbsoluteFile,
  onRevealLine,
  readBinary,
  imageOriginProtocol,
  variant = 'page',
  syncSourceEditor = null,
}: MarkdownPreviewProps): React.ReactElement {
  const [dataUrls, setDataUrls] = useState<Record<string, string>>({})
  const containerRef = useRef<HTMLDivElement | null>(null)

  // 非 http(s) origin（例如 `corumapp://…`）下 `/corumfs` 与页面不同源，改用 readBinary → data: URL。
  // `imageOriginProtocol` 仅供测试注入覆盖（默认读运行期 `window.location.protocol`）。
  const preferDataUrl = !isHttpOrigin(imageOriginProtocol)

  const pathImages = useMemo<MarkdownPathImages>(() => ({
    resolve(value: string): string | undefined {
      if (/^https?:\/\//i.test(value)) return value
      const rel = resolveMarkdownLocalPath(value, path, workspaceRoot)
      if (rel !== null && !preferDataUrl) {
        return corumFsImageUrl(rel, window.location.origin)
      }
      return dataUrls[rel ?? value] ?? dataUrls[value]
    },
  }), [path, workspaceRoot, preferDataUrl, dataUrls])

  // 自定义 scheme 模式下扫描正文的本地图片目标并预热 data: URL（仅图片扩展名，readBinary 服务端也只放行图片）。
  useEffect(() => {
    if (!preferDataUrl || readBinary === undefined) return
    let alive = true
    const candidates = new Set<string>()
    const re = /!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      const dest = m[1] ?? ''
      if (/^https?:\/\//i.test(dest)) continue
      const rel = resolveMarkdownLocalPath(dest, path, workspaceRoot)
      candidates.add(rel ?? dest)
    }
    const pendingList = [...candidates].filter(p => !(p in dataUrls) && /\.(?:png|jpe?g|gif|bmp|webp|ico)$/i.test(p))
    if (pendingList.length === 0) return
    void Promise.all(pendingList.map(async (p) => {
      try {
        const r = await readBinary(p)
        return r.ok && r.value !== undefined ? [p, `data:${r.value.mime};base64,${r.value.base64}`] as const : null
      } catch {
        return null
      }
    })).then((entries) => {
      if (!alive) return
      const next: Record<string, string> = {}
      for (const item of entries) {
        if (item !== null) next[item[0]] = item[1]
      }
      if (Object.keys(next).length > 0) setDataUrls(prev => ({ ...prev, ...next }))
    })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, path, workspaceRoot, preferDataUrl, readBinary])

  const handleOpenFile = useCallback((target: string, options?: { line?: number }) => {
    const resolved = resolveMarkdownLocalPath(target, path, workspaceRoot)
    if (resolved !== null) {
      if (onOpenFile !== undefined) {
        const opened = onOpenFile(resolved)
        const targetLine = options?.line
        if (targetLine !== undefined) {
          void Promise.resolve(opened).then(() => { onRevealLine?.(targetLine) })
        }
      }
      return
    }
    const abs = resolveMarkdownExternalAbsolute(target, workspaceRoot)
    if (abs !== null) onOpenAbsoluteFile?.(abs)
  }, [path, workspaceRoot, onOpenFile, onOpenAbsoluteFile, onRevealLine])

  useMarkdownCodeChrome(containerRef, text, {
    header: css.mdCodeHeader,
    lang: css.mdCodeLang,
    copyBtn: css.mdCodeCopyBtn,
  })
  useMarkdownScrollSyncPreview(containerRef, text, syncSourceEditor, variant === 'split')

  return (
    <div className={css.previewMarkdown} ref={containerRef}>
      <MarkdownDelegateProvider
        openExternalLink={openMarkdownExternalLink}
        openFile={handleOpenFile}
      >
        <MarkdownText text={text} labels={MD_LABELS} pathImages={pathImages} />
      </MarkdownDelegateProvider>
      {/* S23 `iyCYE`：预览内容末尾文档流内的一行 11px `$label-dimmed` 状态字（非浮层、无开关、无卡片底）。 */}
      {variant === 'split' && <div className={css.mdSyncHint} data-md-sync-hint="">{MARKDOWN_SYNC_SCROLL_HINT}</div>}
    </div>
  )
}

/** SVG 预览：文本内联渲染（本地工作区文件，与 VS Code 内联预览同语义）。 */
export function SvgPreview({ text, title }: { text: string; title: string }): React.ReactElement {
  return (
    <div className={css.previewMedia}>
      <div
        className={css.previewSvg}
        role="img"
        aria-label={title}
        // eslint-disable-next-line react/no-danger -- 本地工作区 SVG 文本内联预览（VS Code 同语义）
        dangerouslySetInnerHTML={{ __html: text }}
      />
    </div>
  )
}

/** 素材预览状态栏摘要（回传给 EditorColumn 切换状态栏右侧四项；null = 无有效摘要）。 */
export interface AssetPreviewSummary {
  /** 原始像素宽（img.naturalWidth）；未解码完成时缺省。 */
  width?: number
  /** 原始像素高（img.naturalHeight）；未解码完成时缺省。 */
  height?: number
  /** 文件字节数（由 base64 精确解码长度换算）。 */
  sizeBytes?: number
  /** 当前缩放百分比整数（如 64 表示 64%）。 */
  zoomPercent?: number
  /** 格式短名（PNG / JPEG / SVG…），由 mime 优先、扩展名兜底推导。 */
  format?: string
}

const MIN_ZOOM = 0.1
const MAX_ZOOM = 8
/** 按钮步进 10%（绝对百分点步进）：稿面未标步长，10% 细于 25% 便于对齐稿面 64% 档，粗调配合滚轮。 */
const ZOOM_STEP = 0.1

function clampZoom(zoom: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(zoom * 1000) / 1000))
}

/** 由 base64 串精确计算原始字节数（扣除 `=` 填充，忽略空白字符）；非合法 base64 返回 undefined（不编造大小）。 */
function byteLengthFromBase64(base64: string): number | undefined {
  const clean = base64.replace(/\s+/g, '')
  if (clean.length === 0) return 0
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return undefined
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  return (clean.length * 3) / 4 - padding
}

/** 字节数格式化为稿面「96 KB」样式：KB 四舍五入到整数，≥1MB 用 MB 一位小数，≥1GB 用 GB 一位小数。 */
export function formatAssetByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.round(bytes / 1024)} KB`
}

const FORMAT_BY_MIME: Record<string, string> = {
  'image/png': 'PNG',
  'image/jpeg': 'JPEG',
  'image/jpg': 'JPEG',
  'image/svg+xml': 'SVG',
  'image/gif': 'GIF',
  'image/webp': 'WEBP',
  'image/bmp': 'BMP',
  'image/avif': 'AVIF',
  'image/x-icon': 'ICO',
  'video/mp4': 'MP4',
  'video/webm': 'WEBM',
  'video/quicktime': 'MOV',
}

/** 格式名：优先按真实 mime 映射，缺失时回退文件扩展名大写（不显示 Plain Text）。 */
export function formatAssetFormat(mime: string | undefined, path: string): string | undefined {
  if (mime !== undefined) {
    const key = mime.split(';')[0]?.trim().toLowerCase() ?? ''
    if (FORMAT_BY_MIME[key] !== undefined) return FORMAT_BY_MIME[key]
    if (key.startsWith('image/') || key.startsWith('video/')) {
      const sub = key.slice(key.indexOf('/') + 1).replace(/^x-/, '').toUpperCase()
      if (sub !== '') return sub === 'JPEG' ? 'JPEG' : sub
    }
  }
  const name = path.split('/').pop() ?? ''
  const dot = name.lastIndexOf('.')
  if (dot >= 0 && dot < name.length - 1) return name.slice(dot + 1).toUpperCase()
  return undefined
}

/** 预览信息条左侧交互提示文案（稿面 `A5Uuzs` 逐字）。 */
const ASSET_INFO_HINT = '素材预览 · 拖动平移 · 滚轮缩放 · 双击适应（棋盘格 = 透明区）'

/**
 * 图片预览（S3 `qxpxR`）：
 * 工具条 `dn8VE`（36 高）+ 画布 `a01Xdk`（#0B0B13 底 + 独立棋盘格层 + 图片）+ info 条 `TpcAp`（22 高）。
 * 缩放 / 旋转 / 翻转 / 平移 / 透明底全部只改本地视图 state 与 CSS transform，绝不写回文件。
 */
export function ImagePreview({
  path,
  title,
  readBinary,
  onSummaryChange,
}: {
  path: string
  title: string
  readBinary: (path: string) => Promise<{ ok: boolean; error?: { message?: string }; value?: { mime: string; base64: string; size?: number } }>
  onSummaryChange?: (summary: AssetPreviewSummary | null) => void
}): React.ReactElement {
  const [src, setSrc] = useState<string | null>(null)
  const [mime, setMime] = useState<string | undefined>(undefined)
  const [sizeBytes, setSizeBytes] = useState<number | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null)
  const [zoom, setZoom] = useState(1)
  const [rotation, setRotation] = useState(0)
  const [flipH, setFlipH] = useState(false)
  const [checkerOn, setCheckerOn] = useState(true)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [isPanning, setIsPanning] = useState(false)

  const canvasRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number } | null>(null)
  // 卸载兜底清理：组件卸载时若正在拖拽，确保 window 监听与 pointer capture 释放。
  const dragCleanupRef = useRef<(() => void) | null>(null)

  // 重置与拉取二进制（切图时不串旧尺寸与视图变换）
  useEffect(() => {
    let alive = true
    setSrc(null)
    setMime(undefined)
    setSizeBytes(undefined)
    setError(null)
    setNaturalSize(null)
    setZoom(1)
    setRotation(0)
    setFlipH(false)
    setCheckerOn(true)
    setOffset({ x: 0, y: 0 })
    readBinary(path).then((result) => {
      if (!alive) return
      if (result.ok && result.value !== undefined) {
        setSrc(`data:${result.value.mime};base64,${result.value.base64}`)
        setMime(result.value.mime)
        setSizeBytes(typeof result.value.size === 'number' ? result.value.size : byteLengthFromBase64(result.value.base64))
      } else {
        setError(result.error?.message ?? '读取失败')
      }
    }).catch((err: unknown) => {
      if (alive) setError(String(err))
    })
    return () => { alive = false }
  }, [path, readBinary])

  // 适应缩放：按容器可用宽高与原图像素宽高比求最大容纳缩放（不放大超过 100% 由 clamp 下限/上限约束）。
  const computeFitZoom = useCallback((): number => {
    const canvas = canvasRef.current
    if (canvas === null || naturalSize === null || naturalSize.width <= 0 || naturalSize.height <= 0) return 1
    // 90°/270° 旋转后显示包围盒宽高互换，适应需按交换后的宽高求缩放，避免旋转后超框。
    const quarterTurn = ((rotation % 180) + 180) % 180 === 90
    const effW = quarterTurn ? naturalSize.height : naturalSize.width
    const effH = quarterTurn ? naturalSize.width : naturalSize.height
    const availW = Math.max(1, canvas.clientWidth - 32)
    const availH = Math.max(1, canvas.clientHeight - 32)
    return clampZoom(Math.min(availW / effW, availH / effH))
  }, [naturalSize, rotation])

  const fitView = useCallback(() => {
    setZoom(computeFitZoom())
    setOffset({ x: 0, y: 0 })
  }, [computeFitZoom])

  // 图片尺寸就绪或窗口尺寸变化时若处于适应模式，保持合适视图；初次加载默认「适应」。
  const modeRef = useRef<'fit' | '1:1' | 'custom'>('fit')
  useEffect(() => {
    if (naturalSize !== null && modeRef.current === 'fit') {
      setZoom(computeFitZoom())
    }
  }, [naturalSize, computeFitZoom])

  useEffect(() => {
    const onResize = (): void => {
      if (modeRef.current === 'fit') fitView()
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [fitView])

  // 卸载时释放拖拽监听（防组件卸载后 window 监听悬挂）。
  useEffect(() => {
    return () => { dragCleanupRef.current?.() }
  }, [])

  // 回传状态栏摘要（ref 持最新回调，避免父级内联闭包身份变化触发重复回传）。
  const onSummaryChangeRef = useRef(onSummaryChange)
  onSummaryChangeRef.current = onSummaryChange
  const zoomPercent = Math.round(zoom * 100)
  useEffect(() => {
    const cb = onSummaryChangeRef.current
    if (cb === undefined) return
    if (src === null || error !== null) {
      cb(null)
      return
    }
    const format = formatAssetFormat(mime, path)
    cb({
      ...(naturalSize !== null ? { width: naturalSize.width, height: naturalSize.height } : {}),
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      zoomPercent,
      ...(format !== undefined ? { format } : {}),
    })
  }, [src, error, naturalSize, sizeBytes, zoomPercent, mime, path])

  const stepZoom = (delta: number): void => {
    modeRef.current = 'custom'
    setZoom(prev => clampZoom(prev + delta))
  }

  const handleFit = (): void => {
    modeRef.current = 'fit'
    fitView()
  }

  const handleOneToOne = (): void => {
    modeRef.current = '1:1'
    setZoom(1)
    setOffset({ x: 0, y: 0 })
  }

  // 非 passive 原生 wheel 监听：React onWheel 在根节点常被注册为 passive，preventDefault 会失效并触发页面滚动。
  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const factor = event.deltaY < 0 ? 1 + ZOOM_STEP : 1 - ZOOM_STEP
      modeRef.current = 'custom'
      setZoom(prev => clampZoom(prev * factor))
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [src])

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    const origin = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, originX: offset.x, originY: offset.y }
    dragRef.current = origin
    setIsPanning(true)
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // jsdom / 合成指针事件无活跃 pointerId 时 setPointerCapture 会抛 NotFoundError，由 window 级兜底接管。
    }

    const onMove = (ev: PointerEvent): void => {
      const drag = dragRef.current
      if (drag === null || ev.pointerId !== drag.pointerId) return
      setOffset({ x: drag.originX + (ev.clientX - drag.startX), y: drag.originY + (ev.clientY - drag.startY) })
    }
    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      dragRef.current = null
      setIsPanning(false)
      try {
        if (canvasRef.current?.hasPointerCapture(origin.pointerId)) {
          canvasRef.current.releasePointerCapture(origin.pointerId)
        }
      } catch {
        // 忽略无 capture 释放异常
      }
      dragCleanupRef.current = null
    }
    const onUp = (ev: PointerEvent): void => {
      if (ev.pointerId !== origin.pointerId) return
      cleanup()
    }
    dragCleanupRef.current = cleanup
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  // 双击：「适应 ↔ 1:1」来回切换（OJByZ 动作表）。
  const handleDoubleClick = (): void => {
    if (modeRef.current === '1:1') handleFit()
    else handleOneToOne()
  }

  const transform = `translate(${offset.x}px, ${offset.y}px) rotate(${rotation}deg) scale(${flipH ? -zoom : zoom}, ${zoom})`

  const infoRight = naturalSize !== null
    ? `${naturalSize.width} × ${naturalSize.height}${sizeBytes !== undefined ? ` · ${formatAssetByteSize(sizeBytes)}` : ''}`
    : (sizeBytes !== undefined ? formatAssetByteSize(sizeBytes) : '')

  return (
    <div className={css.assetPreviewRoot} data-asset-preview="">
      <div className={css.assetPreviewToolbar} role="group" aria-label="图片预览工具条" data-asset-preview-toolbar="">
        <span className={css.assetPreviewFileName} title={title}>{title}</span>
        <span className={css.assetPreviewDims} data-asset-dims="">
          {naturalSize !== null ? `${naturalSize.width} × ${naturalSize.height}` : ''}
        </span>
        <div className={css.assetPreviewSpacer} />
        <button type="button" className={css.assetPreviewBtn} aria-label="缩小" title="缩小" onClick={() => stepZoom(-ZOOM_STEP)}>
          <Minus size={13} strokeWidth={1.8} className={css.assetPreviewIcon} data-asset-icon="minus" />
        </button>
        <span className={css.assetPreviewZoom} data-asset-zoom="">{zoomPercent}%</span>
        <button type="button" className={css.assetPreviewBtn} aria-label="放大" title="放大" onClick={() => stepZoom(ZOOM_STEP)}>
          <Plus size={13} strokeWidth={1.8} className={css.assetPreviewIcon} data-asset-icon="plus" />
        </button>
        <div className={css.assetPreviewSep} />
        <button type="button" className={`${css.assetPreviewBtn} ${css.assetPreviewTextBtn}`} onClick={handleFit}>适应</button>
        <button type="button" className={`${css.assetPreviewBtn} ${css.assetPreviewTextBtn}`} onClick={handleOneToOne}>1:1</button>
        <div className={css.assetPreviewSep} />
        <button
          type="button"
          className={css.assetPreviewBtn}
          aria-label="顺时针旋转 90°"
          title="顺时针旋转 90°"
          onClick={() => setRotation(prev => (prev + 90) % 360)}
        >
          <RotateCw size={13} strokeWidth={1.8} className={css.assetPreviewIcon} data-asset-icon="rotate-cw" />
        </button>
        <button
          type="button"
          className={css.assetPreviewBtn}
          aria-label="水平翻转"
          title="水平翻转"
          aria-pressed={flipH}
          onClick={() => setFlipH(prev => !prev)}
        >
          <FlipHorizontal size={13} strokeWidth={1.8} className={css.assetPreviewIcon} data-asset-icon="flip-horizontal" />
        </button>
        <button
          type="button"
          className={`${css.assetPreviewBtn} ${css.assetPreviewCheckerBtn} ${checkerOn ? css.assetPreviewBtnActive : ''}`}
          aria-pressed={checkerOn}
          onClick={() => setCheckerOn(prev => !prev)}
        >
          <Grid2x2 size={12} strokeWidth={1.8} className={css.assetPreviewCheckerIcon} data-asset-icon="checkerboard" />
          <span className={css.assetPreviewCheckerLabel}>透明底</span>
        </button>
      </div>
      <div className={css.assetPreviewBody}>
        {error !== null ? (
          <div className={css.previewPlaceholder}>
            <FileWarning size={20} strokeWidth={1.6} />
            <span>图片加载失败：{error}</span>
          </div>
        ) : src === null ? (
          <div className={css.previewPlaceholder}><span>加载中…</span></div>
        ) : (
          <div
            ref={canvasRef}
            className={`${css.assetPreviewCanvas} ${isPanning ? css.assetPreviewCanvasPanning : ''}`}
            data-asset-canvas=""
            onPointerDown={handlePointerDown}
            onDoubleClick={handleDoubleClick}
          >
            {/* 居中定位 + transform 平移/旋转/缩放：stage 承载原始像素尺寸，棋盘格层与图片同层同变换同步 */}
            <div
              className={css.assetPreviewStage}
              data-asset-stage=""
              style={{
                width: naturalSize !== null ? `${naturalSize.width}px` : undefined,
                height: naturalSize !== null ? `${naturalSize.height}px` : undefined,
                transform,
              }}
            >
              {checkerOn && <div className={css.assetPreviewCheckerboard} data-asset-checkerboard="" aria-hidden="true" />}
              <img
                className={css.previewImg}
                src={src}
                alt={title}
                draggable={false}
                onLoad={(e) => {
                  const img = e.currentTarget
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight })
                  }
                }}
              />
            </div>
          </div>
        )}
      </div>
      <div className={css.assetPreviewInfo} data-asset-preview-info="">
        <span className={css.assetPreviewInfoLeft}>{ASSET_INFO_HINT}</span>
        <div className={css.assetPreviewSpacer} />
        <span className={css.assetPreviewInfoRight} data-asset-info-right="">{infoRight}</span>
      </div>
    </div>
  )
}

/** 视频预览：`/corumfs/<path>` 同源流式 URL（host webserver 路由，支持 Range）。 */
export function VideoPreview({ path, title }: { path: string; title: string }): React.ReactElement {
  const src = useMemo(() => `/corumfs${path.split('/').map(encodeURIComponent).join('/')}`, [path])
  return (
    <div className={css.previewMedia}>
      {/* eslint-disable-next-line jsx-a11y/media-has-caption -- 本地文件预览无字幕轨 */}
      <video className={css.previewVideo} src={src} title={title} controls preload="metadata" />
    </div>
  )
}
