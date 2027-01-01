// @vitest-environment jsdom
/**
 * S3 图片素材预览（`PreviewView.tsx` 的 `ImagePreview`）交互与 DOM 守卫：
 * 1. 工具条 `dn8VE` 13 个子节点顺序与类名独立于 Markdown `.previewToolbar`；
 * 2. 按钮：plus/minus 步进缩放、适应、1:1、rotate-cw 旋转 90°、flip-horizontal 翻转、透明底开关；
 * 3. 画布交互：滚轮（preventDefault）、双击适应↔1:1、拖动平移（含无 pointer capture 环境）；
 * 4. 独立棋盘格层与 info 条尺寸/大小真实数据（含拿不到大小不编造、不出现 undefined/NaN）；
 * 5. 「只改视图不改文件」：所有交互只读 readBinary，不写文件、不改 content。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// PreviewView 同时导出 MarkdownPreview（依赖 dsh-client-ui-primitives 内部 CSS），单测图片预览时桩掉该原语避免外部包 CSS 加载。
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({ MarkdownText: () => null }))

const { ImagePreview } = await import('../src/client/editor/PreviewView.tsx')
const cssMod = (await import('../src/client/editor/EditorColumn.module.css')).default

let container: HTMLDivElement
let root: Root

// 1×1 PNG base64（仅作 data URL 字符串，尺寸由测试手动在 img 上定义 naturalWidth/Height 后触发 load）
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII='

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  vi.restoreAllMocks()
})

async function mountPreview(opts?: {
  base64?: string
  onSummaryChange?: (s: unknown) => void
  writeFile?: (...args: unknown[]) => Promise<unknown>
}) {
  const rawBase64 = opts?.base64 ?? PNG_B64
  const readBinary = vi.fn(async () => ({
    ok: true,
    value: { mime: 'image/png', base64: rawBase64 },
  }))
  await act(async () => {
    root.render(createElement(ImagePreview, {
      path: '/proj/assets/celer-mark-1024.png',
      title: 'celer-mark-1024.png',
      readBinary,
      onSummaryChange: opts?.onSummaryChange,
    }))
  })
  const img = container.querySelector('img') as HTMLImageElement
  // 模拟浏览器图片解码完成
  Object.defineProperty(img, 'naturalWidth', { value: 1024, configurable: true })
  Object.defineProperty(img, 'naturalHeight', { value: 1024, configurable: true })
  const canvas = container.querySelector('[data-asset-canvas]') as HTMLDivElement
  // jsdom clientWidth/clientHeight 恒 0，给画布 464×464 使适应缩放 = 432/1024 ≈ 42%
  Object.defineProperty(canvas, 'clientWidth', { value: 464, configurable: true })
  Object.defineProperty(canvas, 'clientHeight', { value: 464, configurable: true })
  await act(async () => {
    img.dispatchEvent(new Event('load'))
  })
  return { readBinary, img, canvas }
}

function findButton(labelOrText: string): HTMLButtonElement {
  const buttons = Array.from(container.querySelectorAll('button'))
  const byAria = buttons.find(b => b.getAttribute('aria-label') === labelOrText)
  if (byAria !== undefined) return byAria
  const byText = buttons.find(b => b.textContent === labelOrText)
  if (byText === undefined) throw new Error(`按钮不存在: ${labelOrText}`)
  return byText
}

describe('S3 图片预览工具条 / 交互 / 棋盘格 / info 条', () => {
  it('工具条 13 子节点顺序严格对齐 dn8VE，类名独立于 .previewToolbar，info 文案逐字照稿', async () => {
    await mountPreview()
    const toolbar = container.querySelector('[data-asset-preview-toolbar]') as HTMLElement
    expect(toolbar).not.toBeNull()
    expect(toolbar.className).toBe(cssMod.assetPreviewToolbar)
    expect(toolbar.className).not.toBe(cssMod.previewToolbar)
    const kids = Array.from(toolbar.children) as HTMLElement[]
    expect(kids).toHaveLength(13)
    expect(kids.map(el => el.tagName === 'BUTTON'
      ? (el.getAttribute('aria-label') ?? el.textContent)
      : el.className)).toEqual([
      cssMod.assetPreviewFileName,
      cssMod.assetPreviewDims,
      cssMod.assetPreviewSpacer,
      '缩小',
      cssMod.assetPreviewZoom,
      '放大',
      cssMod.assetPreviewSep,
      '适应',
      '1:1',
      cssMod.assetPreviewSep,
      '顺时针旋转 90°',
      '水平翻转',
      '透明底',
    ])
    expect(kids[0]?.textContent).toBe('celer-mark-1024.png')
    expect(kids[1]?.textContent).toBe('1024 × 1024')
    expect(kids[4]?.textContent).not.toBe('64%') // 不硬编码稿面 64%，显示真实缩放值

    const icons = toolbar.querySelectorAll('svg')
    expect(icons[0]?.getAttribute('class')).toContain('lucide-minus')
    expect(icons[1]?.getAttribute('class')).toContain('lucide-plus')
    expect(icons[2]?.getAttribute('class')).toContain('lucide-rotate-cw')
    expect(icons[3]?.getAttribute('class')).toContain('lucide-flip-horizontal')
    expect(toolbar.querySelector('[data-asset-icon="checkerboard"]')).not.toBeNull()

    const info = container.querySelector('[data-asset-preview-info]') as HTMLElement
    expect(info).not.toBeNull()
    const infoLeft = info.querySelector(`.${cssMod.assetPreviewInfoLeft}`) as HTMLElement
    expect(infoLeft.textContent).toBe('素材预览 · 拖动平移 · 滚轮缩放 · 双击适应（棋盘格 = 透明区）')
  })

  it('独立棋盘格层默认开启（透明底激活），图片自身无棋盘格 background；切换透明底控制显隐', async () => {
    await mountPreview()
    const checker = container.querySelector('[data-asset-checkerboard]') as HTMLElement
    const img = container.querySelector('img') as HTMLElement
    expect(checker).not.toBeNull()
    expect(img.querySelector('[data-asset-checkerboard]')).toBeNull()
    expect(checker.nextElementSibling).toBe(img)
    expect(checker.className).toBe(cssMod.assetPreviewCheckerboard)
    expect(img.className).toBe(cssMod.previewImg)
    const checkerBtn = findButton('透明底')
    expect(checkerBtn.getAttribute('aria-pressed')).toBe('true')

    act(() => { checkerBtn.click() })
    expect(container.querySelector('[data-asset-checkerboard]')).toBeNull()
    expect(findButton('透明底').getAttribute('aria-pressed')).toBe('false')
    expect(findButton('透明底').className).not.toContain(cssMod.assetPreviewBtnActive)

    act(() => { findButton('透明底').click() })
    expect(container.querySelector('[data-asset-checkerboard]')).not.toBeNull()
    expect(findButton('透明底').getAttribute('aria-pressed')).toBe('true')
  })

  it('plus/minus 步进与 clamp（10%–800%）、适应、1:1、旋转累积、水平翻转切换', async () => {
    await mountPreview()
    // jsdom 未 load 前或自然尺寸设置后触发一次 resize 适应（464-32=432 ⇒ 432/1024 = 42%）
    act(() => { window.dispatchEvent(new Event('resize')) })
    expect(container.querySelector('[data-asset-zoom]')?.textContent).toBe('42%')

    act(() => { findButton('放大').click() })
    expect(container.querySelector('[data-asset-zoom]')?.textContent).toBe('52%')
    act(() => { findButton('缩小').click() })
    act(() => { findButton('缩小').click() })
    expect(container.querySelector('[data-asset-zoom]')?.textContent).toBe('32%')

    // 点 1:1 → 100%
    act(() => { findButton('1:1').click() })
    expect(container.querySelector('[data-asset-zoom]')?.textContent).toBe('100%')

    // 连续放大 100 次仍被 MAX_ZOOM 800% 截断
    for (let i = 0; i < 100; i++) {
      act(() => { findButton('放大').click() })
    }
    expect(container.querySelector('[data-asset-zoom]')?.textContent).toBe('800%')
    // 连续缩小到 MIN_ZOOM 10% 截断
    for (let i = 0; i < 120; i++) {
      act(() => { findButton('缩小').click() })
    }
    expect(container.querySelector('[data-asset-zoom]')?.textContent).toBe('10%')

    // 点「适应」恢复适应缩放
    act(() => { findButton('适应').click() })
    expect(container.querySelector('[data-asset-zoom]')?.textContent).toBe('42%')

    // rotate-cw 每次 +90° 累积
    const stage = container.querySelector('[data-asset-stage]') as HTMLElement
    act(() => { findButton('顺时针旋转 90°').click() })
    expect(stage.style.transform).toContain('rotate(90deg)')
    act(() => { findButton('顺时针旋转 90°').click() })
    act(() => { findButton('顺时针旋转 90°').click() })
    act(() => { findButton('顺时针旋转 90°').click() })
    expect(stage.style.transform).toContain('rotate(0deg)')

    // flip-horizontal 在 scaleX 上取负，再点恢复正
    act(() => { findButton('水平翻转').click() })
    expect(findButton('水平翻转').getAttribute('aria-pressed')).toBe('true')
    expect(stage.style.transform).toMatch(/scale\(-[\d.]+, [\d.]+\)/)
    act(() => { findButton('水平翻转').click() })
    expect(findButton('水平翻转').getAttribute('aria-pressed')).toBe('false')
    expect(stage.style.transform).toMatch(/scale\([\d.]+, [\d.]+\)/)
  })

  it('双击在「适应 ↔ 1:1」间来回切换；滚轮改缩放且 preventDefault 生效', async () => {
    await mountPreview()
    const canvas = container.querySelector('[data-asset-canvas]') as HTMLDivElement
    act(() => { window.dispatchEvent(new Event('resize')) })
    const fitZoomText = container.querySelector('[data-asset-zoom]')?.textContent
    expect(fitZoomText).not.toBe('100%')

    await act(async () => {
      canvas.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    expect(container.querySelector('[data-asset-zoom]')?.textContent).toBe('100%')

    await act(async () => {
      canvas.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    expect(container.querySelector('[data-asset-zoom]')?.textContent).toBe(fitZoomText)

    // 原生非 passive wheel 监听（React onWheel 之外挂的 { passive: false }）
    const wheelDown = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 })
    act(() => { canvas.dispatchEvent(wheelDown) })
    expect(wheelDown.defaultPrevented).toBe(true)
    expect(container.querySelector('[data-asset-zoom]')?.textContent).not.toBe(fitZoomText)

    const wheelUp = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 })
    act(() => { canvas.dispatchEvent(wheelUp) })
    expect(wheelUp.defaultPrevented).toBe(true)
  })

  it('拖动平移修改 translate（window 级 pointermove/pointerup 兜底，无 capture 也不抛）', async () => {
    await mountPreview()
    const canvas = container.querySelector('[data-asset-canvas]') as HTMLDivElement
    const stage = container.querySelector('[data-asset-stage]') as HTMLElement
    // jsdom 默认无 setPointerCapture（或抛 NotFoundError）时也不得抛出未捕获异常
    const originalCapture = HTMLElement.prototype.setPointerCapture
    const originalHasCapture = HTMLElement.prototype.hasPointerCapture
    HTMLElement.prototype.setPointerCapture = () => { throw new DOMException('no active pointer', 'NotFoundError') }
    HTMLElement.prototype.hasPointerCapture = () => false

    try {
      act(() => {
        canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 7, button: 0, clientX: 100, clientY: 100 }))
      })
      act(() => {
        window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 7, clientX: 145, clientY: 80 }))
      })
      expect(stage.style.transform).toContain('translate(45px, -20px)')

      // pointerup 后停止跟随移动
      act(() => {
        window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7, clientX: 145, clientY: 80 }))
      })
    } finally {
      HTMLElement.prototype.setPointerCapture = originalCapture
      HTMLElement.prototype.hasPointerCapture = originalHasCapture
    }
    act(() => {
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 7, clientX: 300, clientY: 300 }))
    })
    expect(stage.style.transform).toContain('translate(45px, -20px)')
  })

  it('info 右侧显示真实尺寸与大小（base64 换算字节），拿不到大小时只显示尺寸且无 undefined/NaN', async () => {
    // 98304 字节（96 KB）→ base64 长 131072 字符
    const fullB64 = 'A'.repeat(131072)
    await mountPreview({ base64: fullB64 })
    const right = container.querySelector('[data-asset-info-right]') as HTMLElement
    expect(right.textContent).toBe('1024 × 1024 · 96 KB')
    expect(right.textContent).not.toMatch(/undefined|NaN/)

    // 非合法 base64（大小无法换算）：只显示尺寸，不编造 KB、不含 undefined/NaN
    act(() => { root.unmount() })
    container.remove()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await mountPreview({ base64: '???' })
    const fallbackRight = container.querySelector('[data-asset-info-right]') as HTMLElement
    expect(fallbackRight.textContent).toBe('1024 × 1024')
    expect(fallbackRight.textContent).not.toMatch(/undefined|NaN|KB/)
  })

  it('回调 onSummaryChange 回传尺寸/大小/缩放/格式，且全程不调用任何写文件接口', async () => {
    const summaries: Array<Record<string, unknown> | null> = []
    const writeFile = vi.fn()
    const { readBinary } = await mountPreview({
      onSummaryChange: s => summaries.push(s as Record<string, unknown> | null),
      writeFile,
    })
    // 触发交互
    act(() => { findButton('放大').click() })
    act(() => { findButton('顺时针旋转 90°').click() })
    act(() => { findButton('水平翻转').click() })
    act(() => { findButton('透明底').click() })

    const last = summaries[summaries.length - 1]
    expect(last).toBeTruthy()
    expect(last?.width).toBe(1024)
    expect(last?.height).toBe(1024)
    expect(last?.format).toBe('PNG')
    expect(typeof last?.sizeBytes).toBe('number')
    expect(typeof last?.zoomPercent).toBe('number')
    expect(readBinary).toHaveBeenCalledTimes(1)
    expect(readBinary).toHaveBeenCalledWith('/proj/assets/celer-mark-1024.png')
    expect(writeFile).not.toHaveBeenCalled()
  })
})
