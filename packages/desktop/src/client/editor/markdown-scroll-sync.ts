/**
 * Markdown 双栏同步滚动（S23 `Ys91M`）纯逻辑与 DOM 桥接层。
 *
 * 设计要点：
 * - 预览侧块起始行：官方 `MarkdownText` 是自绘 mdast→React 直渲器，不向 DOM 输出 `data-pos`；
 *   这里用与官方 settled 分支同源的 `mdast-util-from-markdown` + GFM + math 语法扩展解析顶层块，
 *   取 `node.position.start.line` / `end.line`，再按官方 `renderBlocks` 的丢弃规则过滤
 *   （`definition` / `footnoteDefinition` / `html` 不产生块级 Element；尾部脚注 `<section data-footnotes>` 剔除），
 *   与预览宿主顶层 Element 子节点 1:1 对齐后标注 `data-md-line`。
 * - 滚动映射：只用 Monaco 公开 API（`getScrollTop` / `setScrollTop` / `getTopForLineNumber` /
 *   `getScrollHeight` / `getLayoutInfo` / `onDidScrollChange`），把「源码行顶 content offset」与
 *   「预览块顶 content offset」组成单调递增锚点表做分段线性插值；不使用 Monaco 未公开的
 *   viewLayout 内部行号反查方法（公开类型声明里不存在）。
 * - 防循环：方向锁 `activeSource` + `requestAnimationFrame` 合并滚动帧，锁跨到下一帧才释放，
 *   覆盖浏览器异步派发的 programmatic `scroll` 事件。
 *
 * @module corum-desktop/client/editor/markdown-scroll-sync
 */

import { useLayoutEffect, useMemo, useRef, type RefObject } from 'react'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-math'
import type { RootContent } from 'mdast'

/** 同步滚动提示文案（稿面 `iyCYE` 逐字）。 */
export const MARKDOWN_SYNC_SCROLL_HINT = '同步滚动已开启 · 滚动源码或预览自动对齐'

/** 顶层源码块描述（1-based 行号，与 Monaco 行号一致）。 */
export interface MarkdownTopLevelBlock {
  type: string
  startLine: number
  endLine: number
  /** 官方 `renderNode` 是否产出顶层块级 Element（`definition` / `footnoteDefinition` / `html` 不产出）。 */
  rendersElement: boolean
}

/** 官方 `renderNode` 顶层不产出 Element 节点的类型：`definition` / `footnoteDefinition` 返回 null，`html` 返回纯文本节点。 */
const NON_ELEMENT_BLOCK_TYPES = new Set(['definition', 'footnoteDefinition', 'html'])

/**
 * 解析 Markdown 顶层块起始/结束行（GFM + math 扩展，与官方 `MarkdownText` settled 分支的块边界一致）。
 * 解析异常（极端输入）返回空数组，调用方据此跳过标注与同步，绝不猜测行号。
 */
export function extractMarkdownTopLevelBlocks(text: string): MarkdownTopLevelBlock[] {
  try {
    const tree = fromMarkdown(text, {
      extensions: [gfm(), math()],
      mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
    })
    return tree.children.map((node: RootContent) => ({
      type: node.type,
      startLine: node.position?.start.line ?? 1,
      endLine: node.position?.end.line ?? (node.position?.start.line ?? 1),
      rendersElement: !NON_ELEMENT_BLOCK_TYPES.has(node.type),
    }))
  } catch {
    return []
  }
}

/**
 * 找到预览顶层块的宿主容器：官方 `MarkdownText` 渲染 `<div class="markdown…">` 作为 `.previewMarkdown` 的
 * 唯一元素子节点（其内部块与 `"\n"` 文本节点交错）；测试桩或直接渲染时回退为 `container` 本身。
 */
export function resolveMarkdownBlockHost(container: HTMLElement): HTMLElement {
  const first = container.firstElementChild
  // 官方 `MarkdownText` 输出 `<div class="…markdown…">` 作为唯一元素子节点；class 含 markdown 才视为块宿主，
  // 避免把单个顶层块（div.md-code-block / blockquote 等）误当容器。
  if (first instanceof HTMLElement && first.tagName === 'DIV' && String(first.className).includes('markdown')) return first
  return container
}

/** 非源码块对应的尾部/附加节点：官方脚注汇总 section 与 S23 同步提示行。 */
function isNonDocumentBlockElement(el: Element): boolean {
  return el.tagName === 'SECTION' && el.hasAttribute('data-footnotes')
    || el.hasAttribute('data-md-sync-hint')
}

export interface MarkdownAlignedBlock {
  element: HTMLElement
  startLine: number
  endLine: number
}

/**
 * 给预览顶层块标注 `data-md-line`（块起始源码行，1-based）并返回对齐结果。
 * 对齐规则：过滤 `"\n"` 文本节点（`.children` 只含 Element）与脚注 section / 提示行后，
 * 与可渲染顶层源码块数量严格相等才按序 1:1 配对；数量不等说明存在 Fragment 类非常规渲染
 * （如 ```math 围栏直出多个 span），此时清空 `data-md-line` 并返回空数组 —— 宁可不同步也不错位。
 */
export function annotateMarkdownBlockLines(
  container: HTMLElement | null,
  blocks: readonly MarkdownTopLevelBlock[],
): MarkdownAlignedBlock[] {
  if (container === null) return []
  const host = resolveMarkdownBlockHost(container)
  const allChildren = Array.from(host.children).filter(el => !isNonDocumentBlockElement(el))
  const renderedBlocks = blocks.filter(b => b.rendersElement)
  if (allChildren.length !== renderedBlocks.length || renderedBlocks.length === 0) {
    for (const el of allChildren) el.removeAttribute('data-md-line')
    return []
  }
  return renderedBlocks.map((block, i) => {
    const el = allChildren[i] as HTMLElement
    el.setAttribute('data-md-line', String(block.startLine))
    return { element: el, startLine: block.startLine, endLine: block.endLine }
  })
}

/** 单调锚点：x = 源坐标（content offset px），y = 目标坐标（content offset px）。 */
export type ScrollAnchorPair = readonly [number, number]

/** 追加锚点：仅当 x 严格递增时追加，避免重复/逆序点破坏二分查找。 */
export function pushMonotonicAnchor(out: ScrollAnchorPair[], x: number, y: number): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return
  const last = out[out.length - 1]
  if (last !== undefined && x <= last[0]) return
  out.push([x, y])
}

/**
 * 分段线性插值：输入有序锚点 `[[x, y], …]`（首点应为 `[0, 0]`），求 x 对应的 y。
 * 越界夹紧到首末锚点的 y；空表返回 0；单点表返回该点 y。
 */
export function interpolateScrollAnchor(anchors: readonly ScrollAnchorPair[], x: number): number {
  if (anchors.length === 0) return 0
  const first = anchors[0] as ScrollAnchorPair
  if (anchors.length === 1 || x <= first[0]) return first[1]
  const last = anchors[anchors.length - 1] as ScrollAnchorPair
  if (x >= last[0]) return last[1]
  let lo = 0
  let hi = anchors.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if ((anchors[mid] as ScrollAnchorPair)[0] <= x) lo = mid
    else hi = mid
  }
  const a = anchors[lo] as ScrollAnchorPair
  const b = anchors[hi] as ScrollAnchorPair
  const span = b[0] - a[0]
  if (span <= 0) return a[1]
  return a[1] + ((x - a[0]) / span) * (b[1] - a[1])
}

/** 夹紧滚动位置到 `[0, max(0, scrollHeight - viewportHeight)]`。 */
export function clampScrollTop(value: number, scrollHeight: number, viewportHeight: number): number {
  const maxTop = Math.max(0, scrollHeight - viewportHeight)
  return Math.min(maxTop, Math.max(0, value))
}

/** 同步桥消费的 Monaco 公开 API 最小子集（由 `MonacoEditor` 实例结构化满足；setScrollTop 已绑定 Immediate）。 */
export interface MarkdownSyncSourceEditor {
  getScrollTop(): number
  setScrollTop(top: number): void
  getTopForLineNumber(lineNumber: number): number
  getScrollHeight(): number
  getLayoutInfo(): { height: number }
  onDidScrollChange(listener: () => void): { dispose(): void }
}

export interface MarkdownScrollSyncOptions {
  editor: MarkdownSyncSourceEditor
  /** 预览滚动容器（`.previewMarkdown`，`overflow-y: auto`）。 */
  preview: HTMLElement
  /** 返回已标注 `data-md-line` 的对齐块列表（由外部标注器提供最新结果）。 */
  getAlignedBlocks: () => readonly MarkdownAlignedBlock[]
  /** rAF 注入（测试可换成手动队列）。 */
  requestFrame?: (cb: () => void) => number
  cancelFrame?: (handle: number) => void
}

/** 把块顶相对文档内容原点的像素位置（不依赖 offsetParent）算出来。 */
function previewContentTop(preview: HTMLElement, el: HTMLElement): number {
  return el.getBoundingClientRect().top - preview.getBoundingClientRect().top + preview.scrollTop
}

/**
 * 挂载双向同步滚动监听，返回清理函数。
 *
 * 坐标系（两侧统一为「内容原点 → 视口顶边」的 content offset）：
 * - 源码：`editor.getScrollTop()` 即 Monaco 内容坐标下当前视口顶位置；块起始行顶 = `getTopForLineNumber(startLine)`。
 * - 预览：`preview.scrollTop` 即预览内容坐标下当前视口顶位置；块顶 = `rect.top - containerRect.top + preview.scrollTop`。
 * - 锚点表：`[0,0]` 起点 + 每个对齐块 `(源码行顶, 预览块顶)` + 文档底 `[scrollHeight, previewScrollHeight]` 终点。
 *   源码→预览对锚点正查；预览→源码把每对 `(x, y)` 交换成 `(y, x)` 反查（两侧 y 均严格递增）。
 */
export function attachMarkdownScrollSync(options: MarkdownScrollSyncOptions): () => void {
  const { editor, preview, getAlignedBlocks } = options
  const schedule = options.requestFrame ?? ((cb: () => void): number => window.requestAnimationFrame(() => cb()))
  const cancel = options.cancelFrame ?? ((handle: number): void => window.cancelAnimationFrame(handle))

  let disposed = false
  let activeSource: 'source' | 'preview' | null = null
  let unlockHandle: number | null = null
  let pendingHandle: number | null = null
  let pendingDirection: 'source' | 'preview' | null = null

  const scheduleUnlock = (): void => {
    if (unlockHandle !== null) cancel(unlockHandle)
    // 再隔一帧释放锁：浏览器在样式重算后异步派发的 programmatic scroll 事件仍会落在锁内被忽略。
    unlockHandle = schedule(() => {
      unlockHandle = null
      activeSource = null
    })
  }

  const buildAnchors = (direction: 'source' | 'preview'): ScrollAnchorPair[] => {
    // 两端都以「最大可滚动偏移 = scrollHeight − viewportHeight」收口，避免把整块内容高误当可滚行程压扁末段。
    const sourceMax = Math.max(0, editor.getScrollHeight() - editor.getLayoutInfo().height)
    const previewMax = Math.max(0, preview.scrollHeight - preview.clientHeight)
    const forward: ScrollAnchorPair[] = []
    pushMonotonicAnchor(forward, 0, 0)
    for (const item of getAlignedBlocks()) {
      const sTop = editor.getTopForLineNumber(item.startLine)
      const pTop = previewContentTop(preview, item.element)
      pushMonotonicAnchor(forward, sTop, pTop)
    }
    pushMonotonicAnchor(forward, sourceMax, previewMax)
    if (direction === 'source') return forward
    const inverse: ScrollAnchorPair[] = []
    for (const [x, y] of forward) pushMonotonicAnchor(inverse, y, x)
    return inverse
  }

  const runSync = (direction: 'source' | 'preview'): void => {
    if (disposed) return
    activeSource = direction
    if (direction === 'source') {
      const target = interpolateScrollAnchor(buildAnchors('source'), editor.getScrollTop())
      const next = clampScrollTop(target, preview.scrollHeight, preview.clientHeight)
      if (Math.abs(preview.scrollTop - next) >= 0.5) preview.scrollTop = next
    } else {
      const target = interpolateScrollAnchor(buildAnchors('preview'), preview.scrollTop)
      editor.setScrollTop(clampScrollTop(target, editor.getScrollHeight(), editor.getLayoutInfo().height))
    }
    scheduleUnlock()
  }

  const requestSync = (direction: 'source' | 'preview'): void => {
    if (disposed) return
    if (activeSource !== null && activeSource !== direction) return
    pendingDirection = direction
    if (pendingHandle !== null) return
    pendingHandle = schedule(() => {
      pendingHandle = null
      const dir = pendingDirection
      pendingDirection = null
      if (dir !== null) runSync(dir)
    })
  }

  const onPreviewScroll = (): void => requestSync('preview')
  const sourceSub = editor.onDidScrollChange(() => requestSync('source'))
  preview.addEventListener('scroll', onPreviewScroll, { passive: true })

  return () => {
    disposed = true
    sourceSub.dispose()
    preview.removeEventListener('scroll', onPreviewScroll)
    if (pendingHandle !== null) cancel(pendingHandle)
    if (unlockHandle !== null) cancel(unlockHandle)
    pendingHandle = null
    unlockHandle = null
    activeSource = null
  }
}

/**
 * S23 双栏预览侧同步接线 hook（只在 `enabled === true` 时标注 `data-md-line`、渲染提示行并挂载滚动桥）。
 * 切回 S11 纯预览（`enabled === false`）时清理全部 `data-md-line` 属性，绝不残留影响整页预览。
 */
export function useMarkdownScrollSyncPreview(
  containerRef: RefObject<HTMLDivElement | null>,
  text: string,
  sourceEditor: MarkdownSyncSourceEditor | null | undefined,
  enabled: boolean,
): void {
  const blocks = useMemo(() => (enabled ? extractMarkdownTopLevelBlocks(text) : []), [text, enabled])
  const alignedRef = useRef<MarkdownAlignedBlock[]>([])
  alignedRef.current = []

  useLayoutEffect(() => {
    const root = containerRef.current
    alignedRef.current = enabled ? annotateMarkdownBlockLines(root, blocks) : []
    if (root === null || !enabled) return
    // 顶层子节点结构变化（如异常重排）时重算标注；忽略块内部 chrome/pre 变化。
    const host = resolveMarkdownBlockHost(root)
    let raf: number | null = null
    const observer = typeof MutationObserver !== 'undefined' ? new MutationObserver(() => {
      if (raf !== null) return
      raf = window.requestAnimationFrame(() => {
        raf = null
        alignedRef.current = annotateMarkdownBlockLines(root, blocks)
      })
    }) : null
    observer?.observe(host, { childList: true })
    return () => {
      observer?.disconnect()
      if (raf !== null) window.cancelAnimationFrame(raf)
      for (const el of Array.from(host.children)) el.removeAttribute('data-md-line')
    }
  }, [containerRef, blocks, enabled])

  useLayoutEffect(() => {
    const root = containerRef.current
    if (!enabled || root === null || sourceEditor === null || sourceEditor === undefined) return
    // 等浏览器完成一次布局再取 rect 偏移建立首帧同步。
    return attachMarkdownScrollSync({
      editor: sourceEditor,
      preview: root,
      getAlignedBlocks: () => alignedRef.current,
    })
  }, [containerRef, sourceEditor, enabled, text])
}
