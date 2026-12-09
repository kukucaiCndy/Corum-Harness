/**
 * 内置浏览器 Agent 工具面的判据（`cdp_open_builtin_browser` / `_state` / `_navigate`
 * / `_close` / `cdp_list_pages`）。
 *
 * ## 为什么这些工具是「经 CDP 在目标实例主页面里调桥」
 *
 * 内置浏览器是主进程的 `WebContentsView`，host 进程够不到 electron（bridge 协议也没有
 * browser 帧）。所以工具的实现是**连到目标实例的 CDP 端口、在它的主页面里执行 JS 调
 * `window.corumDesktop.*`** —— 这让它天然支持「驱动别的实例」，与本插件的 targetId
 * 模型一致。执行面**排除内置浏览器页**（那页没有 preload、没有桥）。
 *
 * ## 本文件钉什么
 *
 * 1. **页内表达式的形状**（纯函数，可直接断言）：探桥三态（`hasBridge` / `hasMethod` /
 *    `result`）必须可分——「目标不是 Corum」「壳太旧没这个方法」「壳拒绝了这次动作」是
 *    三种不同答案，混成一种会让模型与用户都读不出原因。
 * 2. **发信号的表达式**必须真的 dispatch `corum:open-builtin-browser`（编辑器区靠它点亮
 *    面板；只建 view 不发信号 ⇒ view 无 bounds ⇒ 用户看不见）。
 * 3. **白名单不在这里放宽**：表达式只是转发，导航白名单仍在主进程（工具描述里写明）。
 * 4. 导出常量与输出形状：超时预算、NOT_CORUM 措辞、输出字段。
 */
import { describe, expect, it } from 'vitest'

import {
  BUILTIN_BROWSER_OPEN_TIMEOUT_MS,
  NOT_CORUM_DESKTOP_MESSAGE,
  OPEN_BUILTIN_BROWSER_PANEL_EVENT,
  buildBuiltinBridgeExpression,
  buildOpenBuiltinBrowserExpression,
} from '../src/index.ts'

describe('内置浏览器工具面 —— 页内表达式', () => {
  it('桥调用表达式按方法名分发，且只在桥与该方法都在时才调用', () => {
    for (const method of ['builtinBrowserState', 'navigateBuiltinBrowser', 'closeBuiltinBrowser'] as const) {
      const expr = buildBuiltinBridgeExpression(method, method === 'navigateBuiltinBrowser' ? ['https://example.com'] : [])
      // 三态判据：桥在不在 / 方法在不在 / 调用结果。
      expect(expr).toContain('hasBridge')
      expect(expr).toContain('hasMethod')
      expect(expr).toContain('result')
      expect(expr).toContain(method)
      // 必须是「typeof 探测」而不是直接调（否则桥缺席时抛 TypeError，页内表达式整体失败）。
      expect(expr).toContain('typeof')
    }
  })

  it('navigate 的参数被 JSON 序列化进表达式（不拼字符串，避免注入）', () => {
    const expr = buildBuiltinBridgeExpression('navigateBuiltinBrowser', ['https://example.com/?a=1&b=2'])
    expect(expr).toContain('https://example.com/?a=1&b=2')
    // 传参必须走 JSON.stringify 整体序列化（引号/反斜杠/换行都安全），不是裸拼。
    expect(expr).toContain('const args = ["https://example.com/?a=1&b=2"]')
    // 且以展开参数调用（不是把数组当单参传进去）。
    expect(expr).toContain('(...args)')
  })

  it('含引号/换行的危险参数不会破坏表达式结构（整体 JSON 序列化）', () => {
    const nasty = 'https://example.com/"); alert(1); //'
    const expr = buildBuiltinBridgeExpression('navigateBuiltinBrowser', [nasty])
    // 危险串必须只作为**一个 JSON 字符串字面量**出现，表达式仍能被解析。
    expect(expr).toContain(JSON.stringify([nasty]))
    expect(() => new Function(`return ${expr.slice(expr.indexOf('(async'), expr.lastIndexOf(')()') + 3)}`)).not.toThrow()
  })

  it('发信号表达式真的 dispatch 编辑器区的事件（否则 view 建了也没有 bounds、用户看不见）', () => {
    const expr = buildOpenBuiltinBrowserExpression('req-1')
    expect(expr).toContain(OPEN_BUILTIN_BROWSER_PANEL_EVENT)
    expect(expr).toContain('dispatchEvent')
    expect(expr).toContain('CustomEvent')
    // 同样要先探桥：目标不是 Corum 桌面实例时必须 fail loud，不能静默 dispatch。
    expect(expr).toContain('hasBridge')
    expect(expr).toContain('dispatched')
  })

  it('事件名与桌面壳侧的事件常量同字面量（跨 bundle 契约，漂了就静默失效）', () => {
    expect(OPEN_BUILTIN_BROWSER_PANEL_EVENT).toBe('corum:open-builtin-browser')
  })
})

describe('内置浏览器工具面 —— 契约常量与措辞', () => {
  it('打开超时预算存在且是有限正数（不轮询就会假成功，不设上限就会挂死）', () => {
    expect(Number.isFinite(BUILTIN_BROWSER_OPEN_TIMEOUT_MS)).toBe(true)
    expect(BUILTIN_BROWSER_OPEN_TIMEOUT_MS).toBeGreaterThan(0)
  })

  it('「目标不是 Corum 桌面实例」有专用可读措辞（与「壳拒绝动作」区分）', () => {
    expect(NOT_CORUM_DESKTOP_MESSAGE).toContain('不是 Corum 桌面实例')
    expect(NOT_CORUM_DESKTOP_MESSAGE).toContain('无内置浏览器能力')
  })
})
