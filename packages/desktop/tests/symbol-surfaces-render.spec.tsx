// @vitest-environment jsdom
/**
 * 参考浏览器 `xxVBF`、底部上下文窗 `d6Vs9F` 与资源管理器收起钮的真实 DOM 结构守卫。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ReferenceBrowser, ContextWindow } from '../src/client/editor/SymbolSurfaces.tsx'
import { ExplorerPane } from '../src/client/editor/ExplorerPane.tsx'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  vi.unstubAllGlobals()
})

describe('参考浏览器 ReferenceBrowser', () => {
  it('DOM 顺序 head → symbol（N 处）→ references（当前文件一组 + loc 行 5×5 圆点）→ sp，不伪造其它文件', () => {
    const revealed: number[] = []
    act(() => {
      root.render(createElement(ReferenceBrowser, {
        activePath: '/src/service.ts',
        symbolName: 'createService',
        occurrences: [
          { line: 11, column: 10, snippet: 'export function createService(' },
          { line: 42, column: 3, snippet: 'createService()' },
        ],
        refCount: { count: 2, truncated: false },
        onRevealLine: (line) => { revealed.push(line) },
        onClose: () => {},
      }))
    })
    const rootEl = container.querySelector('[data-reference-browser]') as HTMLElement
    expect(rootEl).not.toBeNull()
    const kids = Array.from(rootEl.children)
    expect(kids.length).toBe(4)
    expect(kids[0].className).toContain('refHead')
    expect(kids[0].textContent).toBe('参考引用')
    expect(kids[1].className).toContain('refSymbol')
    expect(kids[1].textContent).toContain('createService()')
    expect(kids[1].textContent).toContain('2 处')
    expect(kids[2]).toBe(rootEl.querySelector('[data-ref-groups]'))

    // 只有当前文件一组（跨文件拿不到，不伪造 sidebar.tsx / main.ts）
    const groups = rootEl.querySelectorAll('[data-ref-file]')
    expect(groups.length).toBe(1)
    expect(groups[0].getAttribute('data-ref-file')).toBe('/src/service.ts')
    expect(groups[0].children[0].textContent).toContain('src/')
    expect(groups[0].children[0].textContent).toContain('service.ts')

    const locs = rootEl.querySelectorAll<HTMLButtonElement>('[data-ref-loc]')
    expect(locs.length).toBe(2)
    expect(locs[0].children[0].className).toContain('refDot')
    expect(locs[0].textContent).toBe('export function createService(11')
    act(() => { locs[1].click() })
    expect(revealed).toEqual([42])
    expect(kids[3].className).toContain('refBodySpacer')
  })

  it('计数与面包屑同源：truncated=true 显示 999+ 处', () => {
    act(() => {
      root.render(createElement(ReferenceBrowser, {
        activePath: 'main.ts',
        symbolName: 'main',
        occurrences: [{ line: 1, column: 1, snippet: 'main()' }],
        refCount: { count: 999, truncated: true },
        onRevealLine: () => {},
        onClose: () => {},
      }))
    })
    expect(container.querySelector('[data-reference-browser]')!.textContent).toContain('999+ 处')
  })

  it('head `d0GDnl`（S19）：高 36、标题「参考引用」Inter 12/500、最左返回资源管理器钮 24×24 + arrow-left 13×13 可点击', () => {
    const backCalls: string[] = []
    act(() => {
      root.render(createElement(ReferenceBrowser, {
        activePath: '/src/service.ts',
        symbolName: 'createService',
        occurrences: [{ line: 11, column: 17, snippet: 'export function createService(' }],
        refCount: { count: 1, truncated: false },
        onRevealLine: () => {},
        onClose: () => {},
        onBackToExplorer: () => { backCalls.push('back') },
      }))
    })
    const head = container.querySelector<HTMLElement>('.refHead, [class*="refHead"]')!
    expect(head).not.toBeNull()
    expect(head.children.length).toBe(6)
    const backBtn = head.querySelector<HTMLButtonElement>('button[aria-label="返回资源管理器"]')!
    expect(backBtn).not.toBeNull()
    expect(backBtn.disabled).toBe(false)
    expect(backBtn.className).toContain('refBackBtn')
    expect(backBtn.children.length).toBe(1)
    const backIcon = backBtn.firstElementChild as SVGElement
    expect(backIcon.tagName.toLowerCase()).toBe('svg')
    expect(backIcon.getAttribute('width')).toBe('13')
    expect(backIcon.getAttribute('height')).toBe('13')
    expect(backIcon.getAttribute('class') ?? '').toContain('refIconSecondary')

    const title = head.querySelector<HTMLElement>('[class*="refTitle"]')!
    expect(title.textContent).toBe('参考引用')
    expect(head.firstElementChild).toBe(backBtn)
    expect(backBtn.nextElementSibling?.tagName.toLowerCase()).toBe('svg')
    expect(backBtn.nextElementSibling?.nextElementSibling).toBe(title)
    const iconBtns = head.querySelectorAll<HTMLButtonElement>('button')
    expect(iconBtns.length).toBe(3)
    expect(iconBtns[1].getAttribute('aria-label')).toBe('收起参考浏览器')
    expect(iconBtns[2].getAttribute('aria-label')).toBe('在参考中搜索')
    act(() => { backBtn.click() })
    expect(backCalls).toEqual(['back'])
  })
})

describe('底部上下文窗 ContextWindow', () => {
  it('DOM 顺序 head（上下文 + 符号 + 声明行 + 仅关闭钮，无回溯 UI）→ code-scroll（完整函数体逐行）', () => {
    const closed: string[] = []
    act(() => {
      root.render(createElement(ContextWindow, {
        symbolName: 'createService',
        declLine: 11,
        bodyLines: ['export function createService() {', '  return {}', '}'],
        onClose: () => { closed.push('x') },
      }))
    })
    const win = container.querySelector('[data-context-window]') as HTMLElement
    expect(win.children.length).toBe(2)
    const head = win.children[0]
    const code = win.children[1]
    expect(head.className).toContain('ctxHead')
    expect(head.textContent).toContain('上下文')
    expect(head.textContent).toContain('createService')
    expect(head.textContent).toContain('声明 11')
    // 原则 `PPw9H` + 稿面 `JXNL1` / `a9C5Z` / `s7vVk` / `iSKqG` enabled:false：不渲染回溯文案、两枚回溯钮与分隔线。
    expect(head.textContent).not.toContain('回溯')
    expect(head.querySelector('[class*="ctxNavText"]')).toBeNull()
    expect(head.querySelector('[class*="ctxNavBtn"]')).toBeNull()
    expect(head.querySelector('[class*="ctxSep"]')).toBeNull()
    expect(head.querySelector('[aria-label="回溯上一条"]')).toBeNull()
    expect(head.querySelector('[aria-label="回溯下一条"]')).toBeNull()
    const btns = head.querySelectorAll<HTMLButtonElement>('button')
    expect(btns.length).toBe(1)
    expect(btns[0].getAttribute('aria-label')).toBe('收起上下文')
    expect(btns[0].className).toContain('ctxCloseBtn')
    act(() => { btns[0].click() })
    expect(closed).toEqual(['x'])

    expect(code.getAttribute('data-ctx-code')).toBe('')
    expect(code.children.length).toBe(3)
    expect(code.children[0].getAttribute('data-ctx-line')).toBe('11')
    expect(code.children[0].textContent).toBe('export function createService() {')
  })

  it('高度拖拽：默认 200，向上拖增高、向下拖降低，clamp 到 [120, 480]，双击复位 200', () => {
    act(() => {
      root.render(createElement(ContextWindow, {
        symbolName: 'createService',
        declLine: 11,
        bodyLines: ['export function createService() {', '  return {}', '}'],
        onClose: () => {},
      }))
    })
    const win = container.querySelector('[data-context-window]') as HTMLElement
    const handle = container.querySelector('[data-ctx-resize-handle]') as HTMLElement
    expect(handle).not.toBeNull()
    // 命中区是 .ctxWindow 外的透明兄弟分隔条（0 高度）：win 内部 DOM 仍严格是 head → code 两个子节点。
    expect(handle.parentElement).toBe(container)
    expect(win.parentElement).toBe(container)
    expect(handle.nextElementSibling).toBe(win)
    expect(win.children.length).toBe(2)
    expect(win.style.height).toBe('200px')

    // 从 y=400 拖到 y=250（向上 150px）→ 200 + 150 = 350。
    act(() => { handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientY: 400 })) })
    act(() => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientY: 250 })) })
    expect(win.style.height).toBe('350px')
    act(() => { window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })) })
    expect(document.body.style.cursor).toBe('')

    // 在拖拽未松手（或下一次拖拽）时大幅下拖 → clamp 下限 120。
    act(() => { handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientY: 100 })) })
    act(() => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientY: 500 })) })
    expect(win.style.height).toBe('120px')
    act(() => { window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })) })

    // 大幅上拖（起点 y=100 拖到 y=-500，向上 600px）→ clamp 上限 480。
    act(() => { handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientY: 100 })) })
    act(() => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientY: -500 })) })
    expect(win.style.height).toBe('480px')
    act(() => { window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })) })

    // 双击命中区复位 200。
    act(() => { handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(win.style.height).toBe('200px')
  })
})

describe('资源管理器头内收起按钮', () => {
  it('头内按钮顺序 git → 刷新 → 搜索 → 更多 → 收起（末位 26×26 tb），点击触发收起', async () => {
    const calls: string[] = []
    const workspace = {
      get: () => ({ root: '/proj', rootName: 'proj', status: 'ready' as const }),
      subscribe: () => () => {},
    }
    await act(async () => {
      root.render(createElement(ExplorerPane, {
        listDir: async () => ({ ok: true, value: { entries: [] } }),
        generation: { getSnapshot: () => 0, subscribe: () => () => {} },
        workspaceRoot: workspace,
        onToggleCollapsed: () => { calls.push('collapse') },
        onOpenFile: () => {},
        activeFilePath: null,
        expandedPaths: [],
        onExpandedChange: () => {},
        refreshGen: 0,
        onCreateFile: () => {},
        onCreateFolder: () => {},
        onDeletePath: () => {},
        onRenamePath: () => {},
        onMovePath: () => {},
        onCopyPath: () => {},
        getAbsolutePath: async () => null,
        revealInFinder: () => {},
        onAddToChat: () => {},
        workspacePath: '/proj',
      }))
      await new Promise<void>(r => { setTimeout(r, 0) })
    })
    const actions = container.querySelector('[data-explorer-actions]')!
    const btns = Array.from(actions.querySelectorAll('button'))
    expect(btns.map(b => b.getAttribute('aria-label'))).toEqual(['源代码管理', '刷新资源管理器', '搜索文件', '更多操作', '收起资源管理器'])
    const collapseBtn = btns[btns.length - 1]
    expect(collapseBtn.className).toContain('tb')
    act(() => { collapseBtn.click() })
    expect(calls).toEqual(['collapse'])
  })
})
