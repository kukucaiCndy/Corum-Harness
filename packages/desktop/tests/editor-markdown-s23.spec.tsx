// @vitest-environment jsdom
/**
 * S23「Markdown 双栏同步预览」（`编辑器.pen` `Ys91M` · 预览区 `iZ8XS` · 提示 `iyCYE` · 说明 `FkQSZ`）守卫：
 * 1. 826 独占：进入 `viewMode === 'split'` 自动收起资源管理器；退出 split 按 `explorerBeforeAutoCollapseRef` 恢复
 *    （含原宽度）；用户原已收起 → 退出仍收起；用户在 split 期间手动唤出资源管理器 → 退出不强行回滚；写盘仍记用户原收起态；
 *    S6 `splitEditor` 与 Markdown `split` 共存/切换互不干扰。
 * 2. 1:1 双栏与 1px sash：独立 1px `$glass-border` sash track、grid `minmax(0, 1fr) 1px minmax(0, 1fr)`、
 *    `.markdownRendered` 无 `border-left` 与 `padding-left`；`@container (max-width: 560px)` 基准容器为 `.code`
 *    （826 独占下 `.code` 宽 826 > 560，不会误触发上下堆叠）。
 * 3. 双向同步滚动（真算法，非桩）：
 *    - `extractMarkdownTopLevelBlocks` 解析 GFM 顶层块起始行；`annotateMarkdownBlockLines` 忽略 `"\n"` 文本节点、
 *      `definition` / `html` 零 DOM 节点、尾部 `[data-footnotes]` section，给顶层块标 `data-md-line`，数量不匹配时拒绝标注（防错位）。
 *    - 源码滚动 → 预览对齐；预览滚动 → 源码对齐；同步锁 + rAF 防循环（同一帧互拉不会震荡）。
 * 4. 同步滚动提示 `iyCYE`：文案逐字「同步滚动已开启 · 滚动源码或预览自动对齐」、11px `$label-dimmed`、
 *    文档流内（`position: static`，无 absolute/fixed）、无卡片底/边框/图标/按钮、无关闭开关；仅 split 态渲染。
 * 5. 预览 CSS 分档：split 态 `padding: 20px 24px` / p `line-height: 1.6` / H1 `700 22px` / H2 `600 16px` / quote `12px italic` /
 *    代码块 `10px 12px` + `$orch-code`（dark `#101018` / light `#F1EDE2`）；S11 `.previewMarkdown` 原值全部不变；
 *    H3 / 表格 / 列表 / hr 不加 split 覆盖（沿用现有样式）。
 * 6. 状态栏：split 态显示 `Ln x, Col y` 而非「N 行」。
 * 7. seg 源码守卫（用户裁决 2）：`.mdSplitBtn` 文案「分栏」、`aria-label="Markdown 分栏预览"`、在 `mdViewSeg` 之外一字未改。
 * 8. Monaco 公开 API 守卫：`markdown-scroll-sync.ts` 不含未公开 API `getLineNumberAtVerticalOffset`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act, useEffect, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FindSession, FIND_CONTROLLER_ID } from '../src/client/editor/find-session.ts'
import {
  MARKDOWN_SYNC_SCROLL_HINT,
  annotateMarkdownBlockLines,
  attachMarkdownScrollSync,
  extractMarkdownTopLevelBlocks,
  interpolateScrollAnchor,
  type MarkdownSyncSourceEditor,
} from '../src/client/editor/markdown-scroll-sync.ts'

const fakeMonaco = vi.hoisted(() => ({
  scrollTop: 0,
  setScrollTopCalls: [] as number[],
  listeners: new Set<() => void>(),
  lineHeight: 21,
}))

function makeFakeSourceEditor(): MarkdownSyncSourceEditor {
  return {
    getScrollTop: () => fakeMonaco.scrollTop,
    setScrollTop: (top: number) => {
      fakeMonaco.setScrollTopCalls.push(top)
      if (fakeMonaco.scrollTop !== top) {
        fakeMonaco.scrollTop = top
        for (const cb of [...fakeMonaco.listeners]) cb()
      }
    },
    getTopForLineNumber: (line: number) => (line - 1) * fakeMonaco.lineHeight,
    getScrollHeight: () => 4000,
    getLayoutInfo: () => ({ height: 600 }),
    onDidScrollChange: (cb: () => void) => {
      fakeMonaco.listeners.add(cb)
      return { dispose: () => { fakeMonaco.listeners.delete(cb) } }
    },
  }
}

const uiMock = vi.hoisted(() => ({ mountCount: 0 }))

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const React = await import('react')
  return {
    MarkdownDelegateProvider: ({ children }: { children: React.ReactNode }) => React.createElement(React.Fragment, null, children),
    MarkdownText: ({ text }: { text: string }) => {
      // 忠实模拟官方 `renderBlocks` + `wrapBlockChildren` 结构：
      // 每个渲染块之间插入 `"\n"` 文本节点，`definition` / `html` 不产出 Element，尾部脚注输出 `<section data-footnotes>`。
      const blocks = extractMarkdownTopLevelBlocks(text)
      const children: Array<string | React.ReactElement> = []
      for (const b of blocks) {
        if (!b.rendersElement) continue
        if (children.length > 0) children.push('\n')
        const tag = b.type === 'heading' ? 'h1' : b.type === 'code' ? 'div' : b.type === 'thematicBreak' ? 'hr' : b.type === 'blockquote' ? 'blockquote' : b.type === 'list' ? 'ul' : 'p'
        const props: Record<string, unknown> = { key: `${b.startLine}`, className: b.type === 'code' ? 'md-code-block' : undefined }
        if (b.type === 'code') props.children = React.createElement('pre', null, React.createElement('code', null, 'code'))
        else if (b.type === 'thematicBreak') props.children = undefined
        else props.children = `line ${b.startLine}`
        children.push(React.createElement(tag, props))
      }
      if (text.includes('[^1]:')) {
        children.push('\n', React.createElement('section', { key: 'fn', 'data-footnotes': true, className: 'footnotes' }, '脚注'))
      }
      return React.createElement('div', { className: 'markdown-body markdown' }, ...children)
    },
    writeClipboard: async () => true,
  }
})

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: (p: string) => (p.endsWith('.md') ? 'markdown' : 'typescript'),
  MonacoEditor: (props: {
    file: { path: string; value: string }
    onFindSessionChange?: (s: unknown) => void
    onEditorInstance?: (inst: MarkdownSyncSourceEditor | null) => void
  }) => {
    const cbRef = useRef({ onFindSessionChange: props.onFindSessionChange, onEditorInstance: props.onEditorInstance })
    cbRef.current = { onFindSessionChange: props.onFindSessionChange, onEditorInstance: props.onEditorInstance }
    const instRef = useRef<MarkdownSyncSourceEditor | null>(null)
    if (instRef.current === null) instRef.current = makeFakeSourceEditor()
    useEffect(() => {
      const { onFindSessionChange, onEditorInstance } = cbRef.current
      const listeners = new Set<() => void>()
      const state = { searchString: '', replaceString: '', matchCase: true, isRegex: false, wholeWord: false, matchesPosition: 0, matchesCount: 0, isRevealed: false,
        onFindReplaceStateChange: (cb: () => void) => { listeners.add(cb); return { dispose: () => listeners.delete(cb) } } }
      const controller = { getState: () => state, start: async () => {}, closeFindWidget: () => {}, moveToNextMatch: () => true }
      const editorInstance = {
        getModel: () => ({ getValue: () => props.file.value, getEOL: () => '\n' }),
        getContribution: (id: string) => (id === FIND_CONTROLLER_ID ? controller : null),
        onDidChangeModel: () => ({ dispose: () => {} }),
        addAction: () => ({ dispose: () => {} }),
      }
      const session = new FindSession(editorInstance as never)
      onFindSessionChange?.(session)
      uiMock.mountCount++
      onEditorInstance?.(instRef.current)
      return () => {
        onFindSessionChange?.(null)
        onEditorInstance?.(null)
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])
    return createElement('div', { 'data-mock-monaco': props.file.path })
  },
}))
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({ DiffViewer: () => null }))
vi.mock('../src/client/editor/BrowserPanel.tsx', () => ({ BrowserPanel: () => null }))
vi.mock('../src/client/editor/ExplorerPane.tsx', () => ({ ExplorerPane: () => null, FileTypeIcon: () => null }))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')
const { MarkdownPreview } = await import('../src/client/editor/PreviewView.tsx')

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
let editorApi: { openFile: null | ((p: string) => Promise<void>); toggleExplorer: null | ((forceOpen?: boolean) => void) }
let rafQueue: Array<() => void>

function flushRaf(): void {
  // 连续冲刷 4 帧足以暴露未受保护的同步循环。
  for (let i = 0; i < 4; i++) {
    const batch = rafQueue.splice(0)
    act(() => { for (const cb of batch) cb() })
  }
}

const S23_MD = [
  '# Celer',            // 1
  '',                   // 2
  '> 引用一句',          // 3
  '',                   // 4
  '```bash',            // 5
  'pnpm install',       // 6
  '```',                // 7
  '',                   // 8
  '正文段落',            // 9
  '',                   // 10
  '[ref]: https://example.com', // 11 definition（不产 DOM）
  '',                   // 12
  '---',                // 13
  '',                   // 14
  '末段[^1]',           // 15
  '',                   // 16
  '[^1]: 脚注定义',       // 17 footnoteDefinition（不产 DOM，尾部汇总 section）
].join('\n')

beforeEach(() => {
  localStorage.clear()
  document.body.setAttribute('data-ds-dark-theme', '')
  fakeMonaco.scrollTop = 0
  fakeMonaco.setScrollTopCalls = []
  fakeMonaco.listeners = new Set()
  rafQueue = []
  vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => { rafQueue.push(() => cb(0)); return rafQueue.length })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const cls = String(this.className)
    const width = cls.includes('editorMain') || cls.includes('code ') || cls === 'code' ? 545 : 0
    return { width, height: 900, left: 0, top: 0, right: width, bottom: 900 } as DOMRect
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  editorApi = { openFile: null, toggleExplorer: null }
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  delete document.body.dataset.dsDarkTheme
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function mountEditor(overrides: Record<string, unknown> = {}): Promise<void> {
  const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
  const projectStates = new Map()
  projectStates.set('/proj', {
    tabs: ['/README.md'],
    activePath: '/README.md',
    openTabs: [{ path: '/README.md', title: 'README.md', content: S23_MD, savedContent: S23_MD, language: 'markdown', kind: 'markdown', viewMode: 'source', error: null, externalChanged: false, preview: false }],
    explorerWidth: 280,
    explorerCollapsed: false,
    expandedDirs: [],
    splitEditor: false,
    focusedGroup: 'A',
    ...overrides,
  })
  const injected = {
    workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
    projectStates,
    closeRegion: () => {},
    editorApi,
    showEditor: () => {},
    explorer: {
      listDir: async () => ({ ok: true, value: { entries: [] } }),
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: { get: () => workspaceSnapshot },
    },
    readFile: async () => ({ ok: true, value: { content: S23_MD, language: 'markdown' } }),
    readBinary: async () => ({ ok: false }),
    writeFile: async () => ({ ok: true }),
    mkdirp: async () => ({ ok: true }),
    deletePath: async () => ({ ok: true }),
    renamePath: async () => ({ ok: true }),
    absolutePath: async (p: string) => ({ ok: true, value: { absolutePath: `/abs/proj${p}` } }),
    revealPath: async () => ({ ok: true }),
    addToConversation: () => ({ ok: true }),
    addSelectionToConversation: async () => ({ ok: true }),
    releaseExternalPreview: async () => {},
    startWatch: async () => ({ ok: true }),
    onFileChanged: () => () => {},
  }
  await act(async () => { root.render(createElement(EditorColumn as never, injected)) })
}

const cssText = (): string => readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8')
function rulesMatching(source: string, pattern: RegExp): string[] {
  const clean = source.replace(/\/\*[\s\S]*?\*\//g, '')
  const out: string[] = []
  const re = /([^{}]+)\{([^}]*)\}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(clean)) !== null) if (pattern.test(m[1].trim())) out.push(m[2])
  return out
}

describe('S23 · 826 独占：Markdown viewMode=split 自动收起资源管理器', () => {
  it('进入 split 收起资源管理器、写盘仍记用户原 false；退出 split 恢复原宽度 320 与原收起态', async () => {
    await mountEditor({ explorerWidth: 320, explorerCollapsed: false })
    expect(container.querySelector('[data-explorer-right-pane]')).not.toBeNull()

    const splitBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === '分栏')!
    act(() => { splitBtn.click() })
    expect(container.querySelector('[data-markdown-mode]')?.getAttribute('data-markdown-mode')).toBe('split')
    expect(container.querySelector('[data-explorer-right-pane]')).toBeNull()
    // 临时收起不得覆盖用户原偏好
    expect(JSON.parse(localStorage.getItem('corum.ide.editor.v1:/proj')!).explorerCollapsed).toBe(false)

    const sourceBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-md-view-seg] button')).find(b => b.textContent === '源码')!
    act(() => { sourceBtn.click() })
    expect(container.querySelector('[data-markdown-mode]')?.getAttribute('data-markdown-mode')).toBe('source')
    expect(container.querySelector('[data-explorer-right-pane]')).not.toBeNull()
    expect(container.querySelector<HTMLElement>('[data-explorer-right-pane]')!.style.width).toBe('320px')
  })

  it('用户手动收起资源管理器后进入 split：不覆盖用户原状（退出仍保持收起）', async () => {
    await mountEditor({ explorerCollapsed: true })
    expect(container.querySelector('[data-explorer-right-pane]')).toBeNull()
    const splitBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === '分栏')!
    act(() => { splitBtn.click() })
    const sourceBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-md-view-seg] button')).find(b => b.textContent === '源码')!
    act(() => { sourceBtn.click() })
    expect(container.querySelector('[data-explorer-right-pane]')).toBeNull()
  })

  it('split 期间用户手动唤出资源管理器（⌘B）→ 退出 split 不强行收起（尊重最新手动选择）', async () => {
    await mountEditor({ explorerCollapsed: false })
    const splitBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === '分栏')!
    act(() => { splitBtn.click() })
    expect(container.querySelector('[data-explorer-right-pane]')).toBeNull()

    // 用户在 split 态按 ⌘B 手动唤出
    act(() => { editorApi.toggleExplorer?.() })
    expect(container.querySelector('[data-explorer-right-pane]')).not.toBeNull()

    const sourceBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-md-view-seg] button')).find(b => b.textContent === '源码')!
    act(() => { sourceBtn.click() })
    expect(container.querySelector('[data-explorer-right-pane]')).not.toBeNull()
  })

  it('S6 `splitEditor` 与 Markdown `split` 互不干扰：两者并存时退出其中一个仍保持收起，全部退出后才恢复', async () => {
    await mountEditor({ explorerCollapsed: false, splitEditor: true })
    // S6 splitEditor=true 且 545 < 760 已自动收起
    expect(container.querySelector('[data-explorer-right-pane]')).toBeNull()
    const splitBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === '分栏')!
    act(() => { splitBtn.click() })
    expect(container.querySelector('[data-markdown-mode]')?.getAttribute('data-markdown-mode')).toBe('split')

    // 先退出 Markdown split（点源码）：S6 splitEditor 仍开 ⇒ 不恢复资源管理器
    const sourceBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-md-view-seg] button')).find(b => b.textContent === '源码')!
    act(() => { sourceBtn.click() })
    expect(container.querySelector('[data-explorer-right-pane]')).toBeNull()

    // 关闭 S6 分栏（取消左右分栏按钮）→ 恢复原展开态
    const closeSplit = container.querySelector<HTMLButtonElement>('button[aria-label="取消左右分栏"]')!
    act(() => { closeSplit.click() })
    expect(container.querySelector('[data-explorer-right-pane]')).not.toBeNull()
  })
})

describe('S23 · 1:1 双栏 + 1px sash + @container 基准', () => {
  it('split 渲染独立 1px sash 节点，grid 三轨 minmax(0,1fr) 1px minmax(0,1fr)，.markdownRendered 无 border-left / padding-left', async () => {
    await mountEditor()
    const splitBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === '分栏')!
    act(() => { splitBtn.click() })
    expect(container.querySelector('[data-markdown-sash]')).not.toBeNull()

    const css = cssText()
    const gridRule = rulesMatching(css, /^\.markdownLayout\[data-markdown-mode='split'\]$/)[0]
    expect(gridRule).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\) 1px minmax\(0, 1fr\)/)
    const sashRule = rulesMatching(css, /^\.markdownLayout\[data-markdown-mode='split'\]\s+\.markdownSash$/)[0]
    expect(sashRule).toMatch(/width:\s*1px/)
    expect(sashRule).toMatch(/background:\s*var\(--corum-glass-border\)/)
    // `.markdownRendered` 定义块中绝不再出现 padding-left: 12px 或 border-left
    const renderedRules = rulesMatching(css, /\.markdownRendered/)
    for (const rule of renderedRules) {
      expect(rule).not.toMatch(/padding-left:\s*12px/)
      expect(rule).not.toMatch(/border-left:/)
    }
    // `@container (max-width: 560px)` 基准容器为 `.code`（container-type: inline-size 挂在 `.code` 上）：
    // 826 独占时 `.code` 宽 = 826 > 560 ⇒ 不触发上下堆叠。
    const codeBlock = rulesMatching(css, /^\.code$/)[0]
    expect(codeBlock).toMatch(/container-type:\s*inline-size/)
    const editorMainBlock = rulesMatching(css, /^\.editorMain\b/)[0]
    expect(editorMainBlock ?? '').not.toContain('container-type')
  })
})

describe('S23 · 双向同步滚动算法', () => {
  it('extractMarkdownTopLevelBlocks + annotateMarkdownBlockLines：跳过 definition/html 与 "\\n" 文本节点和尾部 footnote section', () => {
    const rootEl = document.createElement('div')
    const host = document.createElement('div')
    host.className = 'markdown'
    rootEl.appendChild(host)
    const blocks = extractMarkdownTopLevelBlocks(S23_MD)
    // 可渲染块：h1(1), blockquote(3), code(5), paragraph(9), thematicBreak(13), paragraph(15) 共 6 个
    const renderable = blocks.filter(b => b.rendersElement)
    expect(renderable.map(b => b.startLine)).toEqual([1, 3, 5, 9, 13, 15])
    expect(renderable[2]!.endLine).toBe(7)
    // definition(11) / footnoteDefinition(17) 不产出 Element
    expect(blocks.find(b => b.startLine === 11)?.rendersElement).toBe(false)
    expect(blocks.find(b => b.startLine === 17)?.rendersElement).toBe(false)

    // 构造官方形态 DOM：`"\n"` 文本节点交错 + 尾部 `<section data-footnotes>`
    const expectedTags = ['H1', 'BLOCKQUOTE', 'DIV', 'P', 'HR', 'P']
    renderable.forEach((_b, i) => {
      if (i > 0) host.appendChild(document.createTextNode('\n'))
      const el = document.createElement(['h1', 'blockquote', 'div', 'p', 'hr', 'p'][i]!)
      expect(el.tagName).toBe(expectedTags[i])
      host.appendChild(el)
    })
    host.appendChild(document.createTextNode('\n'))
    const foot = document.createElement('section')
    foot.setAttribute('data-footnotes', '')
    host.appendChild(foot)

    const aligned = annotateMarkdownBlockLines(rootEl, blocks)
    expect(aligned).toHaveLength(6)
    expect(aligned.map(a => a.element.getAttribute('data-md-line'))).toEqual(['1', '3', '5', '9', '13', '15'])
    expect(foot.hasAttribute('data-md-line')).toBe(false)

    // 容错：顶层 Element 数量与 mdast 可渲染块不一致（例如 math Fragment 多节点）→ 不标 data-md-line，宁可不同步也不错位
    host.insertBefore(document.createElement('span'), host.firstChild)
    expect(annotateMarkdownBlockLines(rootEl, blocks)).toEqual([])
    for (const child of Array.from(host.children)) expect(child.hasAttribute('data-md-line')).toBe(false)
  })

  it('分段线性插值 + 双向同步 + 防循环（源码 → 预览、预览 → 源码、回环不震荡）', () => {
    expect(interpolateScrollAnchor([[0, 0], [100, 50], [200, 200]], 50)).toBe(25)
    expect(interpolateScrollAnchor([[0, 0], [100, 50], [200, 200]], 150)).toBe(125)

    const preview = document.createElement('div')
    document.body.appendChild(preview)
    const el1 = document.createElement('p')
    const el2 = document.createElement('p')
    preview.append(el1, el2)
    preview.style.height = '600px'
    Object.defineProperty(preview, 'clientHeight', { configurable: true, value: 600 })
    Object.defineProperty(preview, 'scrollHeight', { configurable: true, value: 2000 })
    preview.getBoundingClientRect = () => ({ top: 0, left: 0, right: 400, bottom: 600, width: 400, height: 600 } as DOMRect)
    // 预览块顶在内容坐标 y=100 与 y=800（对应源码行 11 → top 210、行 31 → top 630）
    el1.getBoundingClientRect = () => ({ top: 100 - preview.scrollTop, left: 0, right: 400, bottom: 160 - preview.scrollTop, width: 400, height: 60 } as DOMRect)
    el2.getBoundingClientRect = () => ({ top: 800 - preview.scrollTop, left: 0, right: 400, bottom: 860 - preview.scrollTop, width: 400, height: 60 } as DOMRect)

    const editor = makeFakeSourceEditor()
    const dispose = attachMarkdownScrollSync({
      editor,
      preview,
      getAlignedBlocks: () => [
        { element: el1, startLine: 11, endLine: 12 },
        { element: el2, startLine: 31, endLine: 32 },
      ],
      requestFrame: (cb) => { rafQueue.push(cb); return rafQueue.length },
      cancelFrame: () => {},
    })

    // 源码 scrollTop = 210（第 11 行顶）→ 预览应滚到 100
    act(() => { editor.setScrollTop(210) })
    flushRaf()
    expect(preview.scrollTop).toBe(100)

    // 源码 scrollTop = 420（210 与 630 中点）→ 预览应在 100 与 800 中点 = 450
    fakeMonaco.scrollTop = 420
    for (const cb of [...fakeMonaco.listeners]) cb()
    flushRaf()
    expect(preview.scrollTop).toBe(450)

    // 预览手动滚到 800（el2 顶）→ 源码应滚到 630（第 31 行顶）；且不产生反向回环写入
    fakeMonaco.setScrollTopCalls = []
    preview.scrollTop = 800
    preview.dispatchEvent(new Event('scroll'))
    flushRaf()
    expect(fakeMonaco.scrollTop).toBe(630)
    expect(fakeMonaco.setScrollTopCalls).toEqual([630])
    // 再冲刷多帧确认锁未引发乒乓震荡
    flushRaf()
    expect(preview.scrollTop).toBe(800)
    expect(fakeMonaco.scrollTop).toBe(630)

    dispose()
    preview.remove()
  })

  it('源码守卫：markdown-scroll-sync.ts 只用 Monaco 公开 API，不含未公开的 getLineNumberAtVerticalOffset', () => {
    const src = readFileSync(join(process.cwd(), 'src/client/editor/markdown-scroll-sync.ts'), 'utf8')
    expect(src).not.toContain('getLineNumberAtVerticalOffset')
    expect(src).toContain('getTopForLineNumber')
    expect(src).toContain('setScrollTop')
  })
})

describe('S23 · 同步滚动提示与预览 CSS 分档', () => {
  it('MarkdownPreview variant="split" 渲染末尾提示行与 data-md-line；variant="page"（默认）不渲染提示、不标 data-md-line', () => {
    act(() => { root.render(createElement(MarkdownPreview, { text: S23_MD })) })
    expect(container.querySelector('[data-md-sync-hint]')).toBeNull()
    expect(container.querySelector('[data-md-line]')).toBeNull()

    act(() => {
      root.render(createElement(MarkdownPreview, { text: S23_MD, variant: 'split', syncSourceEditor: makeFakeSourceEditor() }))
    })
    const hint = container.querySelector('[data-md-sync-hint]')
    expect(hint).not.toBeNull()
    expect(hint!.textContent).toBe('同步滚动已开启 · 滚动源码或预览自动对齐')
    expect(hint!.tagName).toBe('DIV')
    expect(hint!.querySelector('button, svg, a')).toBeNull()
    // 提示是 `.previewMarkdown` 的最后一个元素子节点（文档流末尾）
    const pm = container.querySelector('.previewMarkdown') ?? container.firstElementChild!
    expect(pm.lastElementChild).toBe(hint)
    // 顶层块已标 data-md-line
    const marked = Array.from(pm.querySelectorAll('[data-md-line]')).map(el => el.getAttribute('data-md-line'))
    expect(marked).toEqual(['1', '3', '5', '9', '13', '15'])
  })

  it('CSS 分档：split 态数值精确命中 S23；S11 `.previewMarkdown` 基线原值全部未变；未画元素（H3/表格/ul/hr）不被覆盖', () => {
    expect(MARKDOWN_SYNC_SCROLL_HINT).toBe('同步滚动已开启 · 滚动源码或预览自动对齐')
    const css = cssText()
    const s11Root = rulesMatching(css, /^\.previewMarkdown$/)[0]
    expect(s11Root).toMatch(/padding:\s*18px 28px/)
    expect(s11Root).toMatch(/--dsw-font-markdown-base:\s*13px\/1\.7/)
    expect(s11Root).toMatch(/--dsw-font-markdown-h1:\s*700 26px\/34px/)
    expect(s11Root).toMatch(/--dsw-font-markdown-h2:\s*700 18px\/26px/)
    const s11Code = rulesMatching(css, /^\.previewMarkdown\.previewMarkdown :global\(\.md-code-block\)$/)[0]
    expect(s11Code).toMatch(/padding:\s*12px/)
    expect(s11Code).toMatch(/background:\s*var\(--dsw-alias-bg-base\)/)

    const splitRoot = rulesMatching(css, /^\.markdownLayout\[data-markdown-mode='split'\]\s+\.previewMarkdown$/).find(r => r.includes('padding: 20px 24px'))!
    expect(splitRoot).toBeDefined()
    expect(splitRoot).toMatch(/padding:\s*20px 24px/)
    expect(splitRoot).toMatch(/line-height:\s*1\.6/)
    const splitP = rulesMatching(css, /^\.markdownLayout\[data-markdown-mode='split'\]\s+\.previewMarkdown\.previewMarkdown p$/)[0]
    expect(splitP).toMatch(/line-height:\s*1\.6/)
    const splitH1 = rulesMatching(css, /^\.markdownLayout\[data-markdown-mode='split'\]\s+\.previewMarkdown\.previewMarkdown h1$/)[0]
    expect(splitH1).toMatch(/700 22px/)
    expect(splitH1).toMatch(/font-weight:\s*700/)
    const splitH2 = rulesMatching(css, /^\.markdownLayout\[data-markdown-mode='split'\]\s+\.previewMarkdown\.previewMarkdown h2$/)[0]
    expect(splitH2).toMatch(/600 16px/)
    expect(splitH2).toMatch(/font-weight:\s*600/)
    const splitQuote = rulesMatching(css, /^\.markdownLayout\[data-markdown-mode='split'\]\s+\.previewMarkdown\.previewMarkdown blockquote p/)[0]
    expect(splitQuote).toMatch(/font-size:\s*12px/)
    expect(splitQuote).toMatch(/font-style:\s*italic/)
    const splitCode = rulesMatching(css, /^\.markdownLayout\[data-markdown-mode='split'\]\s+\.previewMarkdown\.previewMarkdown :global\(\.md-code-block\)$/)[0]
    expect(splitCode).toMatch(/padding:\s*10px 12px/)
    expect(splitCode).toMatch(/gap:\s*4px/)
    expect(splitCode).toMatch(/background:\s*var\(--corum-orch-code\)/)
    expect(splitCode).toMatch(/border:\s*1px solid var\(--corum-glass-border\)/)
    expect(css).toMatch(/:global\(body\[data-ds-dark-theme\]\)\s+\.markdownLayout\[data-markdown-mode='split'\]\s+\.previewMarkdown\s*\{\s*--corum-orch-code:\s*#101018/)
    expect(splitRoot).toMatch(/--corum-orch-code:\s*#F1EDE2/)

    // 提示样式：11px `$label-dimmed`、position: static（非 absolute 浮层）、无边框无卡片底
    const hintCss = rulesMatching(css, /^\.mdSyncHint$/)[0]
    expect(hintCss).toMatch(/font-size:\s*11px/)
    expect(hintCss).toMatch(/color:\s*var\(--dsw-alias-label-dimmed\)/)
    expect(hintCss).toMatch(/position:\s*static/)
    expect(hintCss).toMatch(/border:\s*none/)
    expect(hintCss).toMatch(/background:\s*transparent/)

    // 稿面未画的元素不加 split 覆盖
    const splitSelectors = Array.from(css.matchAll(/\.markdownLayout\[data-markdown-mode='split'\]\s+([^{]+)\{/g)).map(m => m[1]!)
    for (const sel of splitSelectors) {
      expect(sel).not.toContain('h3')
      expect(sel).not.toContain('table')
      expect(sel).not.toContain('ul')
      expect(sel).not.toContain('ol')
      expect(sel).not.toContain('hr')
    }
  })
})

describe('S23 · 状态栏与 seg 源码守卫', () => {
  it('split 态状态栏显示 `Ln x, Col y` 而非「N 行」', async () => {
    await mountEditor()
    const splitBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === '分栏')!
    act(() => { splitBtn.click() })
    const statusRight = container.querySelector('[data-editor-statusbar]')!.lastElementChild as HTMLElement
    expect(statusRight.textContent).toContain('Ln 1, Col 1')
    expect(statusRight.textContent).not.toMatch(/\d+ 行/)
  })

  it('seg 结构与 `.mdSplitBtn` 一字未改（文案「分栏」/ aria-label / 在 seg 外框之外）', () => {
    const tsx = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.tsx'), 'utf8')
    const btnStart = tsx.indexOf('className={css.mdSplitBtn}')
    expect(btnStart).toBeGreaterThan(-1)
    const btnBlock = tsx.slice(btnStart, tsx.indexOf('</button>', btnStart) + 9)
    expect(btnBlock).toContain('aria-label="Markdown 分栏预览"')
    expect(btnBlock).toContain('>分栏</button>')
    const segStart = tsx.indexOf('data-md-view-seg=""')
    expect(btnStart).toBeLessThan(segStart)
  })
})
