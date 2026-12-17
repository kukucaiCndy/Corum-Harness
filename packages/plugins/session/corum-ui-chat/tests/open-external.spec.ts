/**
 * 助手正文外链打开的契约（回归网）。
 *
 * 用户报障（2026-11）：「Agent 最终总结的内容，如文档等会有链接可点击，原则上是可以
 * 点击后自动打开右侧编辑器预览的，但是目前是不行的，点击无作用」。
 *
 * 根因：`conversation.view`（chat fork）从来没有包 `MarkdownDelegateProvider`。
 * 官方 `MarkdownText` 的 `MarkdownAnchor` 只在 delegate 提供 `openExternalLink` 时
 * `preventDefault + open(href)`；否则走原生锚点，而本壳 webContents 没挂
 * `setWindowOpenHandler` ⇒ `target="_blank"` 的原生导航被静默丢弃。
 *
 * 本测试钉住通道与拒绝面：http/https 走壳桥；非 http(s) 一律不交出去；
 * 桥缺席（纯浏览器）才是 `window.open`。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  anchorHrefForExternalOpen, isExternalHttpAnchor, openExternalUrl, requestBuiltinBrowserPanelUrl,
  OPEN_BUILTIN_BROWSER_PANEL_EVENT, OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT,
} from '../src/client/open-external.ts'

afterEach(() => { vi.restoreAllMocks() })

describe('openExternalUrl', () => {
  it('http/https 交给壳桥（系统默认浏览器）', async () => {
    const openExternal = vi.fn().mockResolvedValue({ ok: true })
    const openWindow = vi.fn()
    const handled = openExternalUrl('https://example.com/a', { bridge: { openExternal }, openWindow })

    expect(handled).toBe(true)
    expect(openExternal).toHaveBeenCalledWith('https://example.com/a')
    expect(openWindow).not.toHaveBeenCalled()
    await Promise.resolve()
  })

  it('桥缺席时才回落 window.open（纯浏览器运行时）', () => {
    const openWindow = vi.fn()
    const handled = openExternalUrl('https://example.com/b', { openWindow })

    expect(handled).toBe(true)
    expect(openWindow).toHaveBeenCalledWith('https://example.com/b')
  })

  it('非 http(s) scheme 不交给任何通道', () => {
    const openExternal = vi.fn().mockResolvedValue({ ok: true })
    const openWindow = vi.fn()
    const warn = vi.fn()

    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'corumapp://app/x', 'mailto:a@b.c']) {
      expect(openExternalUrl(url, { bridge: { openExternal }, openWindow, warn })).toBe(false)
    }
    expect(openExternal).not.toHaveBeenCalled()
    expect(openWindow).not.toHaveBeenCalled()
  })

  it('桥返回 ok=false 时如实告知用户（不静默）', async () => {
    const openExternal = vi.fn().mockResolvedValue({ ok: false, error: 'invalid url' })
    const report = vi.fn()

    openExternalUrl('https://example.com/c', { bridge: { openExternal }, report })
    for (let i = 0; i < 8; i++) await Promise.resolve()

    expect(report).toHaveBeenCalledWith('无法打开链接', 'invalid url')
  })

  it('桥抛错时同样如实告知，不把异常吞成静默失败', async () => {
    const openExternal = vi.fn().mockRejectedValue(new Error('bridge gone'))
    const report = vi.fn()

    openExternalUrl('https://example.com/d', { bridge: { openExternal }, report })
    for (let i = 0; i < 8; i++) await Promise.resolve()

    expect(report).toHaveBeenCalledWith('无法打开链接', 'bridge gone')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 2026-12-17：用户报障「点击会话流中的页面不会进入侧边栏浏览器，而是打开弹窗」
//   - 桌面壳里有内置浏览器能力时，http(s) 链接先请求编辑器区内置浏览器面板；
//   - 面板没接（拒绝 / 超时）才回落系统浏览器（壳桥 openExternal），没有壳才 window.open；
//   - 会话流里的原生锚点也要能被拦下来（工具卡的裸 `<a target="_blank">`）。
// ─────────────────────────────────────────────────────────────────────────────

describe('openExternalUrl — 优先请求内置浏览器面板', () => {
  it('面板接住（ok:true）⇒ 不再动用系统浏览器 / window.open', async () => {
    const openExternal = vi.fn().mockResolvedValue({ ok: true })
    const openWindow = vi.fn()
    const openInBuiltinBrowser = vi.fn().mockResolvedValue({ ok: true })

    const handled = openExternalUrl('https://example.com/builtin', {
      bridge: { openExternal, openBuiltinBrowser: vi.fn() },
      openInBuiltinBrowser,
      openWindow,
    })
    expect(handled).toBe(true)
    expect(openInBuiltinBrowser).toHaveBeenCalledWith('https://example.com/builtin')
    for (let i = 0; i < 8; i++) await Promise.resolve()
    expect(openExternal).not.toHaveBeenCalled()
    expect(openWindow).not.toHaveBeenCalled()
  })

  it('面板没接（ok:false，如浮窗被拒 / 超时）⇒ 回落系统浏览器', async () => {
    const openExternal = vi.fn().mockResolvedValue({ ok: true })
    const openWindow = vi.fn()
    const openInBuiltinBrowser = vi.fn().mockResolvedValue({ ok: false, reason: '浮窗不接' })

    openExternalUrl('https://example.com/fallback', {
      bridge: { openExternal },
      openInBuiltinBrowser,
      openWindow,
    })
    for (let i = 0; i < 8; i++) await Promise.resolve()
    for (let i = 0; i < 8; i++) await Promise.resolve()

    expect(openExternal).toHaveBeenCalledWith('https://example.com/fallback')
    expect(openWindow).not.toHaveBeenCalled()
  })

  it('面板请求抛错 ⇒ 同样回落，不静默', async () => {
    const openExternal = vi.fn().mockResolvedValue({ ok: true })
    const openInBuiltinBrowser = vi.fn().mockRejectedValue(new Error('panel boom'))

    openExternalUrl('https://example.com/throw', { bridge: { openExternal }, openInBuiltinBrowser })
    for (let i = 0; i < 8; i++) await Promise.resolve()
    for (let i = 0; i < 8; i++) await Promise.resolve()

    expect(openExternal).toHaveBeenCalledWith('https://example.com/throw')
  })

  it('非 http(s) 仍不交任何通道（先于面板请求）', () => {
    const openInBuiltinBrowser = vi.fn().mockResolvedValue({ ok: true })
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x']) {
      expect(openExternalUrl(url, { bridge: { openExternal: vi.fn() }, openInBuiltinBrowser })).toBe(false)
    }
    expect(openInBuiltinBrowser).not.toHaveBeenCalled()
  })
})

describe('会话流原生锚点拦截判据', () => {
  it('isExternalHttpAnchor 只认 http/https', () => {
    expect(isExternalHttpAnchor('https://example.com')).toBe(true)
    expect(isExternalHttpAnchor('http://example.com/x')).toBe(true)
    expect(isExternalHttpAnchor('file:///a')).toBe(false)
    expect(isExternalHttpAnchor('javascript:alert(1)')).toBe(false)
    expect(isExternalHttpAnchor('/relative')).toBe(false)
    expect(isExternalHttpAnchor(null)).toBe(false)
  })

  it('主键 + 无修饰键 + http(s) ⇒ 要拦截并返回 url', () => {
    expect(anchorHrefForExternalOpen({ button: 0 }, ' https://example.com/x ')).toBe('https://example.com/x')
  })

  it('非主键 / 带修饰键 / 已被别处 preventDefault ⇒ 不拦截（保留原生行为）', () => {
    expect(anchorHrefForExternalOpen({ button: 1 }, 'https://example.com')).toBeNull()
    expect(anchorHrefForExternalOpen({ button: 0, metaKey: true }, 'https://example.com')).toBeNull()
    expect(anchorHrefForExternalOpen({ button: 0, ctrlKey: true }, 'https://example.com')).toBeNull()
    expect(anchorHrefForExternalOpen({ button: 0, shiftKey: true }, 'https://example.com')).toBeNull()
    expect(anchorHrefForExternalOpen({ button: 0, altKey: true }, 'https://example.com')).toBeNull()
    expect(anchorHrefForExternalOpen({ button: 0, defaultPrevented: true }, 'https://example.com')).toBeNull()
  })
})

/** 极简 window 事件面（node 环境无 DOM；只实现用到的三个方法）。 */
function fakeWindow() {
  const listeners = new Map<string, Set<(e: Event) => void>>()
  return {
    addEventListener(type: string, fn: (e: Event) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener(type: string, fn: (e: Event) => void) { listeners.get(type)?.delete(fn) },
    dispatchEvent(event: Event) {
      for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event)
      return true
    },
  }
}

describe('requestBuiltinBrowserPanelUrl', () => {
  it('派发带 requestId+url 的请求事件，收到匹配回执 ⇒ ok:true', async () => {
    const win = fakeWindow()
    const seen: { requestId?: string; url?: string }[] = []
    win.addEventListener(OPEN_BUILTIN_BROWSER_PANEL_EVENT, (e) => {
      const detail = (e as CustomEvent<{ requestId?: string; url?: string }>).detail
      seen.push(detail)
      win.dispatchEvent(new CustomEvent(OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT, {
        detail: { requestId: detail.requestId, ok: true },
      }) as unknown as Event)
    })

    const result = await requestBuiltinBrowserPanelUrl('https://example.com/panel', { window: win as never })
    expect(result).toEqual({ ok: true })
    expect(seen).toHaveLength(1)
    expect(seen[0].url).toBe('https://example.com/panel')
    expect(typeof seen[0].requestId).toBe('string')
  })

  it('壳回执失败 ⇒ 带回原因', async () => {
    const win = fakeWindow()
    win.addEventListener(OPEN_BUILTIN_BROWSER_PANEL_EVENT, (e) => {
      const detail = (e as CustomEvent<{ requestId?: string }>).detail
      win.dispatchEvent(new CustomEvent(OPEN_BUILTIN_BROWSER_PANEL_ACK_EVENT, {
        detail: { requestId: detail.requestId, ok: false, reason: '编辑器区没有应答' },
      }) as unknown as Event)
    })

    const result = await requestBuiltinBrowserPanelUrl('https://example.com/x', { window: win as never })
    expect(result).toEqual({ ok: false, reason: '编辑器区没有应答' })
  })

  it('没人应答 ⇒ 超时返回 ok:false + 可读原因（不无限等）', async () => {
    const win = fakeWindow()
    const result = await requestBuiltinBrowserPanelUrl('https://example.com/x', { window: win as never, timeoutMs: 20 })
    expect(result.ok).toBe(false)
    expect(result.reason).toBeTruthy()
  })
})
