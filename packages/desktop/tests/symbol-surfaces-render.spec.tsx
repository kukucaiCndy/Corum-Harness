// @vitest-environment jsdom
/**
 * S9 参考引用手风琴（`WmQHA` / `GvhvB` / `IOj86` / `V10imT`）与底部定义预览（`d6Vs9F` / `w8VGj` / `E2Xg2F`）
 * 的真实 DOM 结构守卫（`编辑器.pen` 2026-12-30 20:20 版）+ 资源管理器收起钮既有断言保留。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ReferenceBrowser, ContextWindow, buildHighlightedSegments } from '../src/client/editor/SymbolSurfaces.tsx'
import type { ReferenceTargetLocation } from '../src/client/editor/SymbolSurfaces.tsx'
import type { ReferenceGroupWithPath } from '../src/client/editor/symbol-surfaces-state.ts'
import { ExplorerPane } from '../src/client/editor/ExplorerPane.tsx'

vi.mock('monaco-editor', () => ({
  editor: {
    tokenize: (line: string) => [[
      { offset: 0, type: 'keyword' },
      { offset: 7, type: '' },
    ]],
  },
}))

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

const FOUR_GROUPS: ReferenceGroupWithPath[] = [
  {
    uri: 'file:///proj/src/services/service.ts',
    path: '/src/services/service.ts',
    languageId: 'typescript',
    isCurrentFile: true,
    items: [{ line: 14, column: 17, snippet: 'export function createService(', kind: 'definition' }],
  },
  {
    uri: 'file:///proj/src/components/sidebar.tsx',
    path: '/src/components/sidebar.tsx',
    languageId: 'typescript',
    isCurrentFile: false,
    items: [
      { line: 1, column: 10, snippet: 'import { createService }', kind: 'import' },
      { line: 11, column: 19, snippet: 'const sidebar = createService(', kind: 'call' },
    ],
  },
  {
    uri: 'file:///proj/src/services/sidebar-service.ts',
    path: '/src/services/sidebar-service.ts',
    languageId: 'typescript',
    isCurrentFile: false,
    items: [{ line: 6, column: 12, snippet: 'store = createService(', kind: 'call' }],
  },
  {
    uri: 'file:///proj/src/main.ts',
    path: '/src/main.ts',
    languageId: 'typescript',
    isCurrentFile: false,
    items: [{ line: 8, column: 1, snippet: "createService('panel', init)", kind: 'unknown' }],
  },
]

describe('S9 参考引用手风琴展开态 ReferenceBrowser（`WmQHA` 20:20 版）', () => {
  it('DOM 顺序 head `GvhvB` → symbol `IOj86` → references `V10imT`；4 个文件组 / 5 处 · 4 文件；类型标签取代圆点', () => {
    act(() => {
      root.render(createElement(ReferenceBrowser, {
        activePath: '/src/services/service.ts',
        symbolName: 'createService',
        groups: FOUR_GROUPS,
        pinned: false,
        onTogglePin: () => {},
        onToggleExpanded: () => {},
        onPreviewItem: () => {},
        onJumpItem: () => {},
      }))
    })
    const rootEl = container.querySelector('[data-reference-browser]') as HTMLElement
    expect(rootEl).not.toBeNull()
    const kids = Array.from(rootEl.children)
    expect(kids.length).toBe(3)
    expect(kids[0].className).toContain('refHead')
    expect(kids[1].className).toContain('refSymbol')
    expect(kids[2]).toBe(rootEl.querySelector('[data-ref-groups]'))

    // symbol 条 `IOj86`：符号名（不强行拼 `()`）+ 未 Pin 时无「已锁定」tag + 「5 处 · 4 文件」。
    expect(kids[1].querySelector('[class*="refSymbolName"]')?.textContent).toBe('createService')
    expect(rootEl.querySelector('[data-ref-pin-tag]')).toBeNull()
    expect(kids[1].querySelector('[data-ref-count]')?.textContent).toBe('5 处 · 4 文件')

    // 4 个文件分组。
    const groups = rootEl.querySelectorAll('[data-ref-file]')
    expect(groups.length).toBe(4)
    expect(groups[0].getAttribute('data-ref-file')).toBe('/src/services/service.ts')
    // file-head：chevron-down 10 + dir `src/services/` + fileName `service.ts` 11.5/500 + 右侧计数 1。
    // 缺陷 6：稿面 `Y01ee` 只有 5 个子节点，**没有 Folder 图标**（多了会把目录名右推 15px）；
    // 故 svg 从 2 个收成 1 个（只剩 10×10 chevron）—— 按设计值收紧，不是放宽。
    const fileHead = groups[0].querySelector<HTMLElement>('button[class*="refFile"]')!
    expect(fileHead).not.toBeNull()
    expect(fileHead.className).toContain('refFile')
    const icons = fileHead.querySelectorAll('svg')
    expect(icons.length).toBe(1)
    expect(icons[0].getAttribute('width')).toBe('10')
    expect(icons[0].getAttribute('height')).toBe('10')
    expect(fileHead.querySelector('[class*="refFileFolder"]')).toBeNull()
    for (const g of groups) {
      expect(g.querySelector('button[class*="refFile"] svg.lucide-folder')?.textContent ?? null).toBeNull()
      expect(g.querySelectorAll('button[class*="refFile"] svg').length).toBe(1)
    }
    expect(groups[0].querySelector('[class*="refDir"]')?.textContent).toBe('src/services/')
    expect(groups[0].querySelector('[class*="refFileName"]')?.textContent).toBe('service.ts')
    expect(groups[0].querySelector('[data-ref-file-count]')?.textContent).toBe('1')
    expect(groups[1].querySelector('[data-ref-file-count]')?.textContent).toBe('2')

    // loc 行：类型标签（定义 / 导入 / 调用 / 其它）取代圆点，无 `refDot`。
    const locs = rootEl.querySelectorAll<HTMLButtonElement>('[data-ref-loc]')
    expect(locs.length).toBe(5)
    expect(rootEl.querySelector('[class*="refDot"]')).toBeNull()
    expect(Array.from(rootEl.querySelectorAll('[data-ref-tag]')).map(t => t.textContent)).toEqual(['定义', '导入', '调用', '调用', '其它'])
    expect(Array.from(rootEl.querySelectorAll('[data-ref-kind]')).map(t => t.getAttribute('data-ref-kind'))).toEqual(['definition', 'import', 'call', 'call', 'unknown'])
    expect(locs[0].textContent).toBe('定义export function createService(14')
  })

  it('Pin 激活时 symbol 条显示「已锁定」tag + 头部 Pin 钮 `$accent-tint` 激活类；点击 Pin 回调 `onTogglePin`', () => {
    const calls: string[] = []
    act(() => {
      root.render(createElement(ReferenceBrowser, {
        activePath: '/src/services/service.ts',
        symbolName: 'createService',
        groups: FOUR_GROUPS,
        pinned: true,
        onTogglePin: () => { calls.push('pin') },
        onToggleExpanded: () => {},
        onPreviewItem: () => {},
        onJumpItem: () => {},
      }))
    })
    expect(container.querySelector('[data-ref-pin-tag]')?.textContent).toBe('已锁定')
    const pinBtn = container.querySelector<HTMLButtonElement>('button[aria-label="解除锁定符号"]')!
    expect(pinBtn.className).toContain('refHeadBtnOn')
    expect(pinBtn.getAttribute('aria-pressed')).toBe('true')
    act(() => { pinBtn.click() })
    expect(calls).toEqual(['pin'])
  })

  it('展开头 `GvhvB`：chevron-down 12 在左 + 标题 11.5/600 + Pin / 过滤 / 全部折叠 24×24（图标 12）；无「返回」钮、无搜索死钮', () => {
    const expandedCalls: string[] = []
    act(() => {
      root.render(createElement(ReferenceBrowser, {
        activePath: '/src/service.ts',
        symbolName: 'createService',
        groups: [FOUR_GROUPS[0]!],
        pinned: false,
        onTogglePin: () => {},
        onToggleExpanded: () => { expandedCalls.push('toggle') },
        onPreviewItem: () => {},
        onJumpItem: () => {},
      }))
    })
    const head = container.querySelector<HTMLElement>('[data-ref-head]')!
    expect(head.querySelector('button[aria-label="返回资源管理器"]')).toBeNull()
    expect(head.querySelector('button[aria-label="在参考中搜索"]')).toBeNull()
    expect(head.textContent).toBe('参考引用')

    const chevronBtn = head.querySelector<HTMLButtonElement>('button[aria-label="收起参考手风琴"]')!
    expect(chevronBtn.firstElementChild?.getAttribute('width')).toBe('12')
    expect(chevronBtn.firstElementChild?.getAttribute('height')).toBe('12')

    const iconBtns = head.querySelectorAll<HTMLButtonElement>('button[aria-label="锁定符号"], button[aria-label="过滤参考结果"], button[aria-label="全部折叠"]')
    expect(iconBtns.length).toBe(3)
    for (const btn of iconBtns) {
      expect(btn.firstElementChild?.getAttribute('width')).toBe('12')
      expect(btn.firstElementChild?.getAttribute('height')).toBe('12')
    }

    act(() => { chevronBtn.click() })
    expect(expandedCalls).toEqual(['toggle'])

    // CSS 规格守卫：head h28 / pad[0,8,0,10] / 标题 11.5/600 / refHeadBtn 24×24 / symbol h36 / loc h24 pad[0,10,0,18] 选中 $glass-3 / snippet Mono 11 / groups gap 2 pad[4,0]。
    const cssText = readFileSync(join(process.cwd(), 'src/client/editor/SymbolSurfaces.module.css'), 'utf8')
    const rule = (sel: string): string => cssText.match(new RegExp(`${sel.replace(/[.]/g, '\\.')}(?:,\\s*[^\\{]*)?\\s*\\{([^}]*)\\}`))?.[1] ?? ''
    expect(rule('.refHead')).toMatch(/height:\s*28px/)
    expect(rule('.refHead')).toMatch(/padding:\s*0 8px 0 10px/)
    expect(rule('.refTitle')).toMatch(/font-size:\s*calc\(11\.5px/)
    expect(rule('.refTitle')).toMatch(/font-weight:\s*600/)
    expect(rule('.refHeadBtn')).toMatch(/width:\s*24px/)
    expect(rule('.refHeadBtn')).toMatch(/height:\s*24px/)
    expect(rule('.refHeadBtnOn')).toMatch(/background:\s*var\(--corum-accent-tint\)/)
    expect(rule('.refSymbol')).toMatch(/height:\s*36px/)
    expect(rule('.refSymbolName')).toMatch(/font-weight:\s*600/)
    expect(rule('.refSymbolName')).toMatch(/color:\s*var\(--corum-brand-accent\)/)
    expect(rule('.refFile')).toMatch(/gap:\s*4px/)
    expect(rule('.refFileName')).toMatch(/font-size:\s*calc\(11\.5px/)
    expect(rule('.refFileName')).toMatch(/font-weight:\s*500/)
    expect(rule('.refLoc')).toMatch(/height:\s*24px/)
    expect(rule('.refLoc')).toMatch(/padding:\s*0 10px 0 18px/)
    expect(rule('.refLocSelected')).toMatch(/background:\s*var\(--corum-glass-3\)/)
    expect(rule('.refSnippet')).toMatch(/font-family:\s*'JetBrains Mono'/)
    expect(rule('.refGroups')).toMatch(/gap:\s*2px/)
    expect(rule('.refGroups')).toMatch(/padding:\s*4px 0/)
  })

  it('单击 loc → `onPreviewItem`（不跳行不触发双击回调）并进入选中态 `$glass-3`；双击 loc → `onJumpItem`（path/line/column 精确）且不折叠手风琴', () => {
    const previewed: ReferenceTargetLocation[] = []
    const jumped: ReferenceTargetLocation[] = []
    let expandedToggles = 0
    act(() => {
      root.render(createElement(ReferenceBrowser, {
        activePath: '/src/services/service.ts',
        symbolName: 'createService',
        groups: FOUR_GROUPS,
        pinned: false,
        onTogglePin: () => {},
        onToggleExpanded: () => { expandedToggles++ },
        onPreviewItem: t => previewed.push(t),
        onJumpItem: t => jumped.push(t),
      }))
    })
    const locs = container.querySelectorAll<HTMLButtonElement>('[data-ref-loc]')
    act(() => { locs[2].click() })
    expect(previewed).toEqual([{ path: '/src/components/sidebar.tsx', uri: 'file:///proj/src/components/sidebar.tsx', line: 11, column: 19 }])
    expect(jumped).toEqual([])
    expect(locs[2].getAttribute('data-ref-selected')).toBe('true')
    expect(locs[2].className).toContain('refLocSelected')

    act(() => {
      locs[2].dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    expect(jumped).toEqual([{ path: '/src/components/sidebar.tsx', uri: 'file:///proj/src/components/sidebar.tsx', line: 11, column: 19 }])
    expect(jumped[0]!.column).toBe(19)
    expect(expandedToggles).toBe(0)
    expect(container.querySelectorAll('[data-ref-loc]').length).toBe(5)
  })

  it('file-head 点击折叠/展开该文件组；头部「全部折叠」与「过滤参考结果」可用', () => {
    act(() => {
      root.render(createElement(ReferenceBrowser, {
        activePath: '/src/services/service.ts',
        symbolName: 'createService',
        groups: FOUR_GROUPS,
        pinned: false,
        onTogglePin: () => {},
        onToggleExpanded: () => {},
        onPreviewItem: () => {},
        onJumpItem: () => {},
      }))
    })
    // 折叠 sidebar.tsx 组 → 该组 2 个 loc 隐藏，总数变 3。
    const heads = container.querySelectorAll<HTMLButtonElement>('button[class*="refFile"]')
    act(() => { heads[1].click() })
    expect(container.querySelectorAll('[data-ref-loc]').length).toBe(3)
    act(() => { heads[1].click() })
    expect(container.querySelectorAll('[data-ref-loc]').length).toBe(5)

    // 全部折叠 → 0 个 loc 可见（组头仍在）。
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="全部折叠"]')!.click() })
    expect(container.querySelectorAll('[data-ref-loc]').length).toBe(0)
    expect(container.querySelectorAll('[data-ref-file]').length).toBe(4)
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="全部折叠"]')!.click() })
    expect(container.querySelectorAll('[data-ref-loc]').length).toBe(5)

    // 过滤：输入 `sidebar` 只剩 sidebar.tsx / sidebar-service.ts 两组 3 处。
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-label="过滤参考结果"]')!.click() })
    const input = container.querySelector<HTMLInputElement>('input[aria-label="参考引用过滤词"]')!
    expect(input).not.toBeNull()
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'sidebar')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelectorAll('[data-ref-file]').length).toBe(2)
    expect(container.querySelector('[data-ref-count]')?.textContent).toBe('3 / 5 处 · 2 文件')
  })
})

describe('底部定义预览 ContextWindow（`d6Vs9F` / `w8VGj` / `E2Xg2F`）', () => {
  it('DOM：head（code 12 accent + 「定义预览」+ 符号 + 来源路径:行号 + 引用到上下文 + Pin + 关闭，无回溯 UI）→ code-scroll（行号 + 当前行 + 词高亮）', () => {
    const closed: string[] = []
    act(() => {
      root.render(createElement(ContextWindow, {
        symbolName: 'createService',
        sourcePath: '/src/services/service.ts',
        focusLine: 14,
        startLine: 12,
        bodyLines: ['// 12', 'const a = 1', 'export function createService() {'],
        highlightWord: 'createService',
        onClose: () => { closed.push('x') },
      }))
    })
    const win = container.querySelector('[data-context-window]') as HTMLElement
    expect(win.children.length).toBe(2)
    const head = win.children[0] as HTMLElement
    const code = win.children[1] as HTMLElement
    expect(head.className).toContain('ctxHead')
    expect(head.textContent).toContain('定义预览')
    expect(head.textContent).not.toContain('回溯')
    expect(head.textContent).not.toContain('声明')
    expect(head.querySelector('[aria-label="回溯上一条"]')).toBeNull()
    expect(head.querySelector('[aria-label="回溯下一条"]')).toBeNull()
    expect(head.textContent).toContain('src/services/service.ts : 14')
    const btns = head.querySelectorAll<HTMLButtonElement>('button')
    expect(btns.length).toBe(3)
    expect(Array.from(btns).map(b => b.getAttribute('aria-label'))).toEqual(['引用到上下文', '锁定预览', '收起定义预览'])
    expect(btns[1].className).toContain('ctxPinBtn')
    expect(btns[2].className).toContain('ctxCloseBtn')
    act(() => { btns[2].click() })
    expect(closed).toEqual(['x'])

    expect(code.getAttribute('data-ctx-code')).toBe('')
    expect(code.children.length).toBe(3)
    expect(code.children[0].getAttribute('data-ctx-line')).toBe('12')
    expect(code.children[0].getAttribute('data-ctx-current')).toBeNull()
    const current = code.children[2] as HTMLElement
    expect(current.getAttribute('data-ctx-line')).toBe('14')
    expect(current.getAttribute('data-ctx-current')).toBe('true')
    expect(current.className).toContain('ctxLineCurrent')
    expect(current.querySelector('[data-ctx-ln]')?.textContent).toBe('14')
    expect(current.querySelectorAll('[data-ctx-word-hl]').length).toBe(1)
  })

  it('高度拖拽：默认 210，向上拖增高、向下拖降低，clamp 到 [120, 480]，双击复位 210', () => {
    act(() => {
      root.render(createElement(ContextWindow, {
        symbolName: 'createService',
        sourcePath: '/src/service.ts',
        focusLine: 11,
        startLine: 11,
        bodyLines: ['export function createService() {', '  return {}', '}'],
        onClose: () => {},
      }))
    })
    const win = container.querySelector('[data-context-window]') as HTMLElement
    const handle = container.querySelector('[data-ctx-resize-handle]') as HTMLElement
    expect(handle.parentElement).toBe(container)
    expect(win.parentElement).toBe(container)
    expect(handle.nextElementSibling).toBe(win)
    expect(win.children.length).toBe(2)
    expect(win.style.height).toBe('210px')

    act(() => { handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientY: 400 })) })
    act(() => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientY: 250 })) })
    expect(win.style.height).toBe('360px')
    act(() => { window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })) })
    expect(document.body.style.cursor).toBe('')

    act(() => { handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientY: 100 })) })
    act(() => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientY: 500 })) })
    expect(win.style.height).toBe('120px')
    act(() => { window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })) })

    act(() => { handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientY: 100 })) })
    act(() => { window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientY: -500 })) })
    expect(win.style.height).toBe('480px')
    act(() => { window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })) })

    act(() => { handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(win.style.height).toBe('210px')
  })

  it('词高亮切词/跨 token 合并由 `buildHighlightedSegments` 正确分段', () => {
    const lines = ['export function createService() {', '  const x = 1']
    const segs = buildHighlightedSegments(lines, line => [
      { offset: 0, type: 'keyword' },
      { offset: 7, type: '' },
    ], 'createService')
    const highlighted = segs.flat().filter(s => s.highlighted)
    expect(highlighted).toHaveLength(1)
    expect(highlighted[0].text).toBe('createService')
  })
})

describe('资源管理器头内收起按钮（既有断言原样保留）', () => {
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

describe('S9 file-head / 选中行代码色 / emUDg 头钮禁用态（源码守卫）', () => {
  const src = (rel: string): string => readFileSync(join(process.cwd(), rel), 'utf8')

  it('缺陷 6：file-head 渲染里不含 refFileFolder / Folder 图标；CSS 里 .refFileFolder 已删净', () => {
    const tsx = src('src/client/editor/SymbolSurfaces.tsx')
    const css = src('src/client/editor/SymbolSurfaces.module.css')
    expect(tsx).not.toMatch(/refFileFolder/)
    expect(css).not.toMatch(/refFileFolder/)
    // 文件分组头部那段渲染里不得出现 `<Folder`（`FileCode`/`Code` 等其它图标不在稿面 file-head 内）
    const headStart = tsx.indexOf('className={css.refFile}')
    expect(headStart).toBeGreaterThan(0)
    const headSrc = tsx.slice(headStart, tsx.indexOf('</button>', headStart))
    expect(headSrc).not.toMatch(/<Folder\b/)
    expect(headSrc).not.toMatch(/<FileCode\b/)
    // import 里 `Folder` 已随之摘掉（否则 lint 报未使用）
    const importLine = tsx.split('\n').find(l => l.includes("from 'lucide-react'"))!
    expect(importLine).not.toMatch(/\bFolder\b/)
  })

  it('缺陷 7：`.refLocSelected .refSnippet` 规则存在且为 `$label-primary`（未选中仍 secondary）', () => {
    const css = src('src/client/editor/SymbolSurfaces.module.css')
    const m = css.match(/\.refLocSelected\s+\.refSnippet\s*\{([^}]*)\}/)
    expect(m, '缺 `.refLocSelected .refSnippet` 规则').not.toBeNull()
    expect(m![1]).toMatch(/color:\s*var\(--dsw-alias-label-primary\)/)
    // 未选中行的基线仍是 `$label-secondary`（不得被顺手改掉）
    const base = css.match(/\.refSnippet\s*\{([^}]*)\}/)
    expect(base).not.toBeNull()
    expect(base![1]).toMatch(/color:\s*var\(--dsw-alias-label-secondary\)/)
    // 选中态背景仍是 `$glass-3`（缺陷 7 的现场证据里背景已切对，不得回退）
    const selBg = css.match(/\.refLocSelected,\s*\.refLocSelected:hover\s*\{([^}]*)\}/)
    expect(selBg).not.toBeNull()
    expect(selBg![1]).toMatch(/background:\s*var\(--corum-glass-3\)/)
  })

  it('缺陷 8：emUDg 刷新 / 搜索两钮不再用 `disabled={noWorkspace}`，改 `aria-disabled` + onClick no-op', () => {
    const tsx = src('src/client/editor/ExplorerPane.tsx')
    // 负向断言：不得再有裸 `disabled={noWorkspace}`（`aria-disabled={…}` 里含同名片段，需排除）
    expect(tsx).not.toMatch(/(?<!aria-)disabled=\{noWorkspace\}/)
    const refresh = tsx.slice(tsx.indexOf('aria-label="刷新资源管理器"'), tsx.indexOf('aria-label="搜索文件"'))
    expect(refresh).toMatch(/aria-disabled=\{noWorkspace\}/)
    expect(refresh).toMatch(/if \(noWorkspace\) return; loadRoot\(\); loadGitSummary\(\)/)
    const search = tsx.slice(tsx.indexOf('aria-label="搜索文件"'), tsx.indexOf('aria-label="更多操作"'))
    expect(search).toMatch(/aria-disabled=\{noWorkspace\}/)
    expect(search).toMatch(/if \(noWorkspace\) return; setShowFilter/)
    // `.tb:disabled` 的置灰样式仍在（其它态仍可用），但已不会被这两个钮命中
    const css = src('src/client/editor/ExplorerPane.module.css')
    expect(css).toMatch(/\.tb:disabled\s*\{[^}]*opacity:\s*0\.35/)
  })

  it('缺陷 4：树缩进两处 paddingLeft 都是 `10 + depth * 14`（行渲染 + 行内重命名输入行）', () => {
    const tsx = src('src/client/editor/ExplorerPane.tsx')
    // 两处：`:949` 附近是行内「重命名」输入行的 paddingLeft prop，`:960` 附近是树行按钮的 inline style
    const hits = [...tsx.matchAll(/paddingLeft:\s*(\d+)\s*\+\s*depth\s*\*\s*(\d+)/g)]
    expect(hits.length, '缩进表达式必须恰好两处').toBe(2)
    for (const h of hits) {
      expect(h[1], `缩进基准必须是 10（稿面 gap 4 计入），实为 ${h[1]}`).toBe('10')
      expect(h[2], '每级 indent 必须是 14').toBe('14')
    }
    expect(tsx).not.toMatch(/paddingLeft:\s*6\s*\+\s*depth/)
    // 行内输入行那处确实在 renderInlineInputRow 调用里（不是漏改了另一处）
    const renameCall = tsx.slice(tsx.indexOf("kind: 'rename'"), tsx.indexOf('onCommit: commitRename'))
    expect(renameCall).toMatch(/paddingLeft:\s*10\s*\+\s*depth\s*\*\s*14/)
    const rowStart = tsx.indexOf('style={{ paddingLeft:')
    expect(rowStart, '树行 inline style 未找到').toBeGreaterThan(0)
    const rowStyle = tsx.slice(rowStart, tsx.indexOf('data-tree-path={path}', rowStart))
    expect(rowStyle).toMatch(/paddingLeft:\s*10\s*\+\s*depth\s*\*\s*14/)
  })

  it('缺陷 5：cmvPu 文件分支源码顺序 = 稿面 9 项 → SEP → 稿面外新增项（两条分支各自成立）', () => {
    const tsx = src('src/client/editor/ExplorerPane.tsx')
    // 用两条分支的注释作锚点切片（分支体本身以 `在编辑器中打开` 开头，切在那里会丢掉首个 label 的前缀）
    const dirAnchor = tsx.indexOf('目录右键：稿面')
    const fileAnchor = tsx.indexOf('文件右键 = 稿面')
    expect(dirAnchor, '目录分支注释锚点丢失').toBeGreaterThan(0)
    expect(fileAnchor, '文件分支注释锚点丢失').toBeGreaterThan(fileAnchor === -1 ? 0 : dirAnchor)
    const dirBranch = tsx.slice(dirAnchor, fileAnchor)
    const fileBranch = tsx.slice(fileAnchor, tsx.indexOf('function ContextMenuView'))
    const labelsOf = (s: string): string[] => {
      const out: string[] = []
      // JSX 里是 `className={css.contextMenuLabel}>文案</span>`（无引号）；
      // 「引用到上下文」的 label 内还嵌了一个 `<MessageSquarePlus … />`，剥掉标签再取文案。
      const re = /contextMenuLabel\}?>([\s\S]*?)<\/span>/g
      let m: RegExpExecArray | null
      while ((m = re.exec(s)) !== null) out.push(m[1].replace(/<[^>]*>/g, '').trim())
      return out.filter(l => l !== '')
    }
    // 文件分支：稿面 9 项按原序在前，新增项在后
    const fileLabels = labelsOf(fileBranch)
    const design = ['在编辑器中打开', '复制路径', '复制相对路径', '引用到上下文', '在文件管理器中显示', '重命名', '删除']
    let cursor = -1
    for (const label of design) {
      const idx = fileLabels.indexOf(label, cursor + 1)
      expect(idx, `文件菜单缺「${label}」或顺序错`).toBeGreaterThan(cursor)
      cursor = idx
    }
    expect(fileLabels.indexOf('在右侧打开')).toBeLessThan(fileLabels.indexOf('复制路径'))
    expect(fileLabels.indexOf('固定打开')).toBeGreaterThan(fileLabels.indexOf('删除'))
    // 源码切片里稿面外新增项按固定顺序收尾（`与已选项目比较` 是条件项，源码里恒在、运行时按
    // `compareSource` 显隐；它的**运行时缺席**由 explorer-context-menu 的 DOM 断言覆盖）
    expect(fileLabels.slice(-7)).toEqual([
      '固定打开', '新建文件', '新建文件夹', '复制', '剪切', '选择以进行比较', '与已选项目比较',
    ])
    // 目录分支：共有子序列同样对齐（复制路径/相对 → 引用 → 显示 → 重命名 → 删除），刷新挪到最后
    const dirLabels = labelsOf(dirBranch)
    let dcursor = -1
    for (const label of ['复制路径', '复制相对路径', '引用到上下文', '在文件管理器中显示', '重命名', '删除']) {
      const idx = dirLabels.indexOf(label, dcursor + 1)
      expect(idx, `目录菜单缺「${label}」或顺序错`).toBeGreaterThan(dcursor)
      dcursor = idx
    }
    expect(dirLabels[dirLabels.length - 1]).toBe('刷新')
  })
})
