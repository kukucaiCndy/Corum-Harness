// @vitest-environment jsdom
/**
 * 面包屑真实 DOM 结构守卫（`编辑器.pen` 面包屑）：
 * ① `nav-history` 恒为 `.crumb` 的最后一个子节点（在 spacer 与「N 处引用」之后）；
 * ② 完整形态（545 / 826 宽）`nav-history` 有 4 个子节点：「回溯」+ 两枚箭头钮 + 纯数字栈长计数（稿面 `EcFGL` `"12"`）；
 * ③ 窄形态（≤340px，如分栏 272）`nav-history` 只有 2 个 button，无「回溯」文字、无计数；
 * ④ 引用达到 999 上限时显示「999+ 处引用」而非「999 处引用」/ 假数字。
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { EditorBreadcrumb, BREADCRUMB_NARROW_MAX_WIDTH } from '../src/client/editor/Breadcrumb.tsx'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let mockWidth = 545
let observers: Array<(entries: Array<{ contentRect: { width: number } }>) => void> = []

beforeEach(() => {
  mockWidth = 545
  observers = []
  vi.stubGlobal('ResizeObserver', class {
    private readonly cb: (entries: Array<{ contentRect: { width: number } }>) => void
    constructor(cb: (entries: Array<{ contentRect: { width: number } }>) => void) {
      this.cb = cb
      observers.push(cb)
    }
    observe(): void {
      this.cb([{ contentRect: { width: mockWidth } }])
    }
    unobserve(): void {}
    disconnect(): void {}
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function renderBreadCrumb(
  refCount: { count: number; truncated: boolean } | null = { count: 12, truncated: false },
  navHistory?: { entries: Array<{ path: string; line: number; column: number }>; index: number },
  diffCountLabel?: string | null,
  externalChangeLabel?: string | null,
  onExternalChangeClick?: () => void,
  readonlyLabel?: string | null,
  onReadonlyClick?: () => void,
): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  act(() => {
    root.render(createElement(EditorBreadcrumb, {
      projectRoot: '/proj',
      activePath: '/src/service.ts',
      activeTitle: 'service.ts',
      symbol: { name: 'createService', line: 12 },
      refCount,
      ...(diffCountLabel !== undefined ? { diffCountLabel } : {}),
      ...(externalChangeLabel !== undefined ? { externalChangeLabel } : {}),
      ...(onExternalChangeClick !== undefined ? { onExternalChangeClick } : {}),
      ...(readonlyLabel !== undefined ? { readonlyLabel } : {}),
      ...(onReadonlyClick !== undefined ? { onReadonlyClick } : {}),
      navHistory: navHistory ?? { entries: [{ path: '/src/service.ts', line: 12, column: 1 }], index: 0 },
      onJumpNavHistory: () => {},
    }))
  })
  return container.querySelector('[data-editor-breadcrumb]') as HTMLElement
}

function resizeTo(width: number): void {
  mockWidth = width
  act(() => {
    for (const cb of observers) cb([{ contentRect: { width } }])
  })
}

describe('面包屑 nav-history 位置与窄栏形态', () => {
  it('DOM 顺序：sp → N 处引用 → nav-history，且 nav-history 是最后一个子节点', () => {
    const crumb = renderBreadCrumb({ count: 12, truncated: false })
    const children = Array.from(crumb.children)
    const nav = crumb.querySelector('[data-nav-history]') as HTMLElement
    expect(nav).not.toBeNull()
    expect(children[children.length - 1]).toBe(nav)
    // 顺序：… › spacer → crumbRef → nav-history
    const spacer = crumb.querySelector('[data-crumb-spacer]') as HTMLElement
    const ref = crumb.querySelector('[data-crumb-ref]') as HTMLElement
    expect(children.indexOf(spacer)).toBeLessThan(children.indexOf(ref))
    expect(children.indexOf(ref)).toBeLessThan(children.indexOf(nav))
    expect(ref.textContent).toBe('12 处引用')

    // 完整形态 nav-history 4 个子节点：回溯文字 + 2 button + 计数
    expect(Array.from(nav.children).map(el => el.tagName)).toEqual(['SPAN', 'BUTTON', 'BUTTON', 'SPAN'])
    // A6 稿面 EcFGL：计数为纯数字回溯栈长度（1 条即 "1"），不是 `1/1`
    expect(nav.textContent).toBe('回溯1')
    expect(nav.lastElementChild?.textContent).toBe('1')
    expect(nav.lastElementChild?.textContent).not.toContain('/')
    expect(nav.textContent).toContain('回溯')
  })

  it('A6 回溯计数：12 条历史栈显示纯数字「12」（不含 `1/12` 形态），空栈显示「0」', () => {
    const entries = Array.from({ length: 12 }, (_, i) => ({ path: `/src/f${i}.ts`, line: i + 1, column: 1 }))
    const crumb12 = renderBreadCrumb(null, { entries, index: 3 })
    const nav12 = crumb12.querySelector('[data-nav-history]') as HTMLElement
    expect(nav12.lastElementChild?.textContent).toBe('12')
    expect(nav12.textContent).toBe('回溯12')
    expect(nav12.textContent).not.toContain('4/12')
    expect(nav12.textContent).not.toMatch(/\d+\/\d+/)

    const crumb0 = renderBreadCrumb(null, { entries: [], index: -1 })
    const nav0 = crumb0.querySelector('[data-nav-history]') as HTMLElement
    expect(nav0.lastElementChild?.textContent).toBe('0')
  })

  it('窄栏 ≤340px：nav-history 只含 2 个 button，无「回溯」文字、无计数，且仍是最后子节点', () => {
    const crumb = renderBreadCrumb({ count: 12, truncated: false })
    expect(BREADCRUMB_NARROW_MAX_WIDTH).toBe(340)

    for (const width of [272, 340]) {
      resizeTo(width)
      const nav = crumb.querySelector('[data-nav-history]') as HTMLElement
      expect(crumb.getAttribute('data-narrow')).toBe('true')
      expect(nav.lastElementChild?.tagName).toBe('BUTTON')
      expect(crumb.lastElementChild).toBe(nav)
      expect(nav.children.length).toBe(2)
      expect(nav.querySelectorAll('button').length).toBe(2)
      expect(nav.textContent).toBe('')
      expect(nav.textContent).not.toContain('回溯')
      expect(nav.querySelectorAll('button')[0].getAttribute('aria-label')).toBe('回溯上一条')
      expect(nav.querySelectorAll('button')[1].getAttribute('aria-label')).toBe('回溯下一条')
      // 窄栏稿面只有 folder-open | d | › | f | sp | nav-history（窄），不渲染处引用段
      expect(crumb.querySelector('[data-crumb-ref]')).toBeNull()
      expect(crumb.textContent).not.toContain('处引用')
    }

    // 回到宽栏 545：恢复完整形态（含「回溯」、计数与「N 处引用」）
    resizeTo(545)
    const nav = crumb.querySelector('[data-nav-history]') as HTMLElement
    expect(crumb.getAttribute('data-narrow')).toBe('false')
    expect(nav.children.length).toBe(4)
    expect(nav.textContent).toContain('回溯')
    expect(crumb.querySelector('[data-crumb-ref]')?.textContent).toBe('12 处引用')
  })

  it('回溯箭头分态：栈底时上一条 disabled、下一条可用；两枚 class 一致走 CSS 分态', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root: Root = createRoot(container)
    act(() => {
      root.render(createElement(EditorBreadcrumb, {
        projectRoot: '/proj',
        activePath: '/src/service.ts',
        activeTitle: 'service.ts',
        symbol: { name: 'createService', line: 12 },
        refCount: null,
        navHistory: { entries: [{ path: '/src/service.ts', line: 3, column: 1 }, { path: '/src/service.ts', line: 12, column: 1 }], index: 0 },
        onJumpNavHistory: () => {},
      }))
    })
    const buttons = container.querySelectorAll('[data-nav-history] button')
    expect(buttons[0].getAttribute('aria-label')).toBe('回溯上一条')
    expect((buttons[0] as HTMLButtonElement).disabled).toBe(true)
    expect((buttons[1] as HTMLButtonElement).disabled).toBe(false)
    act(() => root.unmount())
  })

  it('引用计数截断：宽栏 truncated=true 时显示「999+ 处引用」（窄栏隐藏）；无符号/无光标词时省略处引用段', () => {
    const crumb = renderBreadCrumb({ count: 999, truncated: true })
    expect(crumb.getAttribute('data-narrow')).toBe('false')
    expect((crumb.querySelector('[data-crumb-ref]') as HTMLElement).textContent).toBe('999+ 处引用')
    resizeTo(272)
    // 窄栏稿面不含处引用段：不渲染 [data-crumb-ref]，nav-history 仍只有 2 个按钮
    const nav = crumb.querySelector('[data-nav-history]') as HTMLElement
    expect(nav.textContent).toBe('')
    expect(nav.querySelectorAll('button').length).toBe(2)
    expect(crumb.querySelector('[data-crumb-ref]')).toBeNull()
    expect(crumb.textContent).not.toContain('处引用')
    resizeTo(545)
    expect(crumb.querySelector('[data-crumb-ref]')?.textContent).toBe('999+ 处引用')

    const noSymbol = renderBreadCrumb(null)
    expect(noSymbol.querySelector('[data-crumb-ref]')).toBeNull()
    expect(noSymbol.lastElementChild).toBe(noSymbol.querySelector('[data-nav-history]'))
  })

  it('S2 f1ez7 diff 计数段：显示 `diff · +5 −2`（U+2212），位置在 spacer 之后、nav-history 之前；不传则不显示', () => {
    const crumb = renderBreadCrumb(null, undefined, 'diff · +5 −2')
    const children = Array.from(crumb.children)
    const spacer = crumb.querySelector('[data-crumb-spacer]') as HTMLElement
    const diffNode = crumb.querySelector('[data-crumb-diff-count]') as HTMLElement
    const nav = crumb.querySelector('[data-nav-history]') as HTMLElement
    expect(diffNode).not.toBeNull()
    expect(diffNode.textContent).toBe('diff · +5 −2')
    // 校验减号字符码是 U+2212（8722），不是 ASCII '-'（45）
    expect(diffNode.textContent!.codePointAt(diffNode.textContent!.length - 2)).toBe(0x2212)
    expect(children.indexOf(spacer)).toBeLessThan(children.indexOf(diffNode))
    expect(children.indexOf(diffNode)).toBeLessThan(children.indexOf(nav))
    expect(children[children.length - 1]).toBe(nav)
    // diff 模式下不混出「处引用」
    expect(crumb.querySelector('[data-crumb-ref]')).toBeNull()

    // 未传 / null（普通代码 tab）不显示 diff 计数段
    expect(renderBreadCrumb(null).querySelector('[data-crumb-diff-count]')).toBeNull()
    expect(renderBreadCrumb(null, undefined, null).querySelector('[data-crumb-diff-count]')).toBeNull()
  })

  it('外部改动段 `eWP61`：位于 spacer 之后、nav-history 之前；与 diffCountLabel / refCount 互斥（diff > external > ref），可点击', () => {
    let clicked = 0
    // 同时给 refCount 与 externalChangeLabel：外部改动优先于引用计数
    const crumb = renderBreadCrumb({ count: 12, truncated: false }, undefined, null, '磁盘已更改', () => { clicked += 1 })
    const children = Array.from(crumb.children)
    const spacer = crumb.querySelector('[data-crumb-spacer]') as HTMLElement
    const ext = crumb.querySelector('[data-crumb-external-change]') as HTMLElement
    const nav = crumb.querySelector('[data-nav-history]') as HTMLElement
    expect(ext).not.toBeNull()
    expect(ext.textContent).toBe('磁盘已更改')
    // 无行数差数据源时不编造数字
    expect(ext.textContent).not.toMatch(/\d/)
    expect(children.indexOf(spacer)).toBeLessThan(children.indexOf(ext))
    expect(children.indexOf(ext)).toBeLessThan(children.indexOf(nav))
    expect(children[children.length - 1]).toBe(nav)
    expect(crumb.querySelector('[data-crumb-ref]')).toBeNull()
    act(() => { ext.click() })
    expect(clicked).toBe(1)

    // 若调用方传入真实行数差文案「磁盘 +6 行」也照实渲染（组件本身不编造）
    expect(renderBreadCrumb(null, undefined, null, '磁盘 +6 行').querySelector('[data-crumb-external-change]')?.textContent).toBe('磁盘 +6 行')

    // diffCountLabel 优先于 externalChangeLabel
    const both = renderBreadCrumb({ count: 3, truncated: false }, undefined, 'diff · +5 −2', '磁盘已更改')
    expect(both.querySelector('[data-crumb-diff-count]')?.textContent).toBe('diff · +5 −2')
    expect(both.querySelector('[data-crumb-external-change]')).toBeNull()
    expect(both.querySelector('[data-crumb-ref]')).toBeNull()

    // 不传 / 空串时不显示外部改动段
    expect(renderBreadCrumb(null).querySelector('[data-crumb-external-change]')).toBeNull()
    expect(renderBreadCrumb(null, undefined, null, '').querySelector('[data-crumb-external-change]')).toBeNull()
  })

  it('只读大文件段 `pfrRj`：文案 `只读 · {大小}`（拿不到只显示「只读」），位置在 spacer 之后、nav-history 之前，窄栏保留', () => {
    const crumb = renderBreadCrumb({ count: 12, truncated: false }, undefined, null, null, undefined, '只读 · 6.4 MB')
    const children = Array.from(crumb.children)
    const spacer = crumb.querySelector('[data-crumb-spacer]') as HTMLElement
    const node = crumb.querySelector('[data-crumb-readonly]') as HTMLElement
    const nav = crumb.querySelector('[data-nav-history]') as HTMLElement
    expect(node).not.toBeNull()
    expect(node.textContent).toBe('只读 · 6.4 MB')
    expect(node.className).toContain('crumbExternal')
    expect(children.indexOf(spacer)).toBeLessThan(children.indexOf(node))
    expect(children.indexOf(node)).toBeLessThan(children.indexOf(nav))
    expect(children[children.length - 1]).toBe(nav)

    // 拿不到真实大小：调用方传「只读」→ 只显示「只读」（不含 `·` / `undefined` / `NaN`）
    const noSize = renderBreadCrumb(null, undefined, undefined, undefined, undefined, '只读').querySelector('[data-crumb-readonly]') as HTMLElement
    expect(noSize.textContent).toBe('只读')
    expect(noSize.textContent).not.toMatch(/undefined|NaN|·/)

    // 窄栏（≤340px）：「处引用」隐藏但只读段保留，nav-history 仍最后且紧凑
    resizeTo(272)
    expect(crumb.getAttribute('data-narrow')).toBe('true')
    expect(crumb.querySelector('[data-crumb-ref]')).toBeNull()
    expect((crumb.querySelector('[data-crumb-readonly]') as HTMLElement).textContent).toBe('只读 · 6.4 MB')
    expect(crumb.lastElementChild?.getAttribute('data-nav-history')).not.toBeNull()
    expect(crumb.querySelector('[data-nav-history]')?.children.length).toBe(2)
    resizeTo(545)

    // 不传 / null / 空串 → 不显示
    expect(renderBreadCrumb(null).querySelector('[data-crumb-readonly]')).toBeNull()
    expect(renderBreadCrumb(null, undefined, undefined, undefined, undefined, null).querySelector('[data-crumb-readonly]')).toBeNull()
    expect(renderBreadCrumb(null, undefined, undefined, undefined, undefined, '').querySelector('[data-crumb-readonly]')).toBeNull()
  })

  it('只读大文件段 `pfrRj` 与 diff / external / ref 并存（不同维度独立显示，不参与三选一互斥），点击触发再唤出回调', () => {
    let clicked = 0
    // 与 refCount 并存（稿面 r23edE 本身就有符号 + 行号，只读段不挤掉其它信息）
    const withRef = renderBreadCrumb({ count: 12, truncated: false }, undefined, null, null, undefined, '只读 · 6.4 MB')
    expect(withRef.querySelector('[data-crumb-ref]')?.textContent).toBe('12 处引用')
    expect(withRef.querySelector('[data-crumb-readonly]')?.textContent).toBe('只读 · 6.4 MB')

    // 与 diffCountLabel / externalChangeLabel 并存（组件层独立渲染；集成层因状态互斥不会同现）
    const withDiff = renderBreadCrumb(null, undefined, 'diff · +5 −2', null, undefined, '只读 · 6.4 MB')
    expect(withDiff.querySelector('[data-crumb-diff-count]')?.textContent).toBe('diff · +5 −2')
    expect(withDiff.querySelector('[data-crumb-readonly]')?.textContent).toBe('只读 · 6.4 MB')

    const withExternal = renderBreadCrumb(null, undefined, null, '磁盘已更改', undefined, '只读 · 6.4 MB')
    expect(withExternal.querySelector('[data-crumb-external-change]')?.textContent).toBe('磁盘已更改')
    expect(withExternal.querySelector('[data-crumb-readonly]')?.textContent).toBe('只读 · 6.4 MB')

    // 点击只读段触发再唤出回调
    const clickable = renderBreadCrumb(null, undefined, undefined, undefined, undefined, '只读', () => { clicked += 1 })
    act(() => { (clickable.querySelector('[data-crumb-readonly]') as HTMLButtonElement).click() })
    expect(clicked).toBe(1)
  })
})
