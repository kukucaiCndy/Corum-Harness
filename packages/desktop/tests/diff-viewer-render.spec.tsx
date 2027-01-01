// @vitest-environment jsdom
/**
 * S2 diff 视图真实渲染守卫（Monaco `editor.createDiffEditor` 用可控内存桩替换）：
 * ① 「暂存变更」「引用到上下文」两个按钮存在、24 高 / r0 / 对应底色与边框类；
 * ② 「暂存变更」降级为 `disabled` + `title="暂存能力尚未接入"`；
 * ③ 「引用到上下文」点击触发回调并携带当前 diff 的增删变更文本；
 * ④ diff 增删行前景色通过 `inlineClassName` 装饰挂到左右两侧编辑器模型；
 * ⑤ `onSummaryChange` 与 `+N 行 · −N 行` 同源。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let lineChanges: Array<{ originalStartLineNumber: number; originalEndLineNumber: number; modifiedStartLineNumber: number; modifiedEndLineNumber: number }> | null = [
  { originalStartLineNumber: 2, originalEndLineNumber: 3, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 },
  { originalStartLineNumber: 6, originalEndLineNumber: 0, modifiedStartLineNumber: 6, modifiedEndLineNumber: 8 },
]

vi.mock('monaco-editor', () => {
  const makeModel = (content: string) => {
    const lines = content.split('\n')
    return {
      getLineCount: () => lines.length,
      getLineContent: (line: number) => lines[line - 1] ?? '',
      dispose: vi.fn(),
    }
  }
  const makeCodeEditor = () => ({
    collections: [] as Array<{ set: ReturnType<typeof vi.fn>; clear: ReturnType<typeof vi.fn> }>,
    createDecorationsCollection() {
      const entry = { set: vi.fn(), clear: vi.fn() }
      this.collections.push(entry)
      return entry
    },
    updateOptions: vi.fn(),
    getDomNode: () => null,
    getLayoutInfo: () => ({ contentLeft: 0, minimap: { renderMinimap: 0, minimapLeft: 0 } }),
    getScrollLeft: () => 0,
    onDidLayoutChange: () => ({ dispose: () => {} }),
    onDidScrollChange: () => ({ dispose: () => {} }),
    onDidChangeModel: () => ({ dispose: () => {} }),
  })
  const orig = makeCodeEditor()
  const mod = makeCodeEditor()
  let currentModel: { original: ReturnType<typeof makeModel>; modified: ReturnType<typeof makeModel> } | null = null
  const fakeDiff = {
    getOriginalEditor: () => orig,
    getModifiedEditor: () => mod,
    getLineChanges: () => lineChanges,
    getModel: () => currentModel,
    setModel: (m: { original: ReturnType<typeof makeModel>; modified: ReturnType<typeof makeModel> }) => { currentModel = m },
    onDidUpdateDiff: () => ({ dispose: () => {} }),
    dispose: vi.fn(),
    goToDiff: vi.fn(),
  }
  return {
    __orig: orig,
    __mod: mod,
    editor: {
      defineTheme: vi.fn(),
      setTheme: vi.fn(),
      createModel: (content: string) => makeModel(content),
      createDiffEditor: () => fakeDiff,
    },
    Uri: { from: (u: unknown) => u },
  }
})

vi.mock('../src/client/editor/monaco-theme.ts', () => ({
  applyCorumTheme: vi.fn(),
  defineCorumThemes: vi.fn(),
}))

const { DiffViewer } = await import('../src/client/editor/DiffViewer.tsx')
const monacoMock = await import('monaco-editor') as unknown as {
  __orig: { collections: Array<{ set: ReturnType<typeof vi.fn> }> }
  __mod: { collections: Array<{ set: ReturnType<typeof vi.fn> }> }
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  lineChanges = [
    { originalStartLineNumber: 2, originalEndLineNumber: 3, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 },
    { originalStartLineNumber: 6, originalEndLineNumber: 0, modifiedStartLineNumber: 6, modifiedEndLineNumber: 8 },
  ]
  monacoMock.__orig.collections.length = 0
  monacoMock.__mod.collections.length = 0
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
})

describe('S2 DiffViewer 按钮与增删前景色装饰', () => {
  it('两个按钮存在且规格正确；暂存按钮 disabled + title 降级；引用按钮点击携带 diff 变更文本触发回调', async () => {
    const onReferenceToContext = vi.fn()
    const onSummaryChange = vi.fn()
    await act(async () => {
      root.render(createElement(DiffViewer, {
        original: '/src/sidebar.tsx',
        modified: '/src/sidebar.tsx',
        language: 'typescript',
        readFile: async () => ({ ok: true, value: { content: 'a\nold1\nold2\nd\ne\nf\n', language: 'typescript' } }),
        dark: false,
        originalContent: 'a\nold1\nold2\nd\ne\nf\n',
        modifiedContent: 'a\nnew1\nd\nl4\nl5\nadd1\nadd2\nadd3\n',
        sideBySide: true,
        onSideBySideChange: () => {},
        onReferenceToContext,
        onSummaryChange,
      }))
    })

    const stageBtn = container.querySelector<HTMLButtonElement>('[data-diff-stage-btn]')!
    const refBtn = container.querySelector<HTMLButtonElement>('[data-diff-reference-btn]')!
    expect(stageBtn).not.toBeNull()
    expect(refBtn).not.toBeNull()
    expect(stageBtn.textContent).toBe('暂存变更')
    expect(stageBtn.disabled).toBe(true)
    expect(stageBtn.getAttribute('title')).toBe('暂存能力尚未接入')
    expect(stageBtn.className).toContain('diffStageBtn')

    expect(refBtn.textContent).toBe('引用到上下文')
    expect(refBtn.className).toContain('diffReferenceBtn')
    expect(refBtn.querySelector('svg')?.classList.contains('lucide-message-square-plus')).toBe(true)
    expect(refBtn.querySelector('svg')?.getAttribute('width')).toBe('11')
    expect(refBtn.querySelector('svg')?.getAttribute('height')).toBe('11')

    // diff-head 顺序：spacer → 暂存变更 → 引用到上下文 → 视图动作
    const bar = container.querySelector('.diffBar') ?? stageBtn.parentElement!
    const kids = Array.from(bar.children)
    expect(kids.indexOf(stageBtn)).toBeLessThan(kids.indexOf(refBtn))
    const refNext = kids[kids.indexOf(refBtn) + 1]
    expect(refNext?.querySelector('[aria-label="切换为内联单栏"]')).not.toBeNull()

    // 同一数据源的计数摘要：2..2 替换 modified 1 行 + 6..8 新增 3 行 = added 4；original 2..3 删除 2 行 = removed 2
    const summaryEl = bar.querySelector('[role="status"]') as HTMLElement
    expect(summaryEl.textContent).toBe(`+${onSummaryChange.mock.calls.at(-1)?.[0]?.added ?? ''} 行 · −${onSummaryChange.mock.calls.at(-1)?.[0]?.removed ?? ''} 行`)
    expect(onSummaryChange).toHaveBeenCalledWith({ added: 4, removed: 2 })

    // 增删前景色装饰：右侧 added 区间 + 左侧 removed 区间各 set 一次，带 inlineClassName
    expect(monacoMock.__mod.collections[0]?.set).toHaveBeenCalledWith([
      expect.objectContaining({ range: { startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 1 }, options: expect.objectContaining({ inlineClassName: 'diff-fg-added' }) }),
      expect.objectContaining({ range: { startLineNumber: 6, startColumn: 1, endLineNumber: 8, endColumn: 1 }, options: expect.objectContaining({ inlineClassName: 'diff-fg-added' }) }),
    ])
    expect(monacoMock.__orig.collections[0]?.set).toHaveBeenCalledWith([
      expect.objectContaining({ range: { startLineNumber: 2, startColumn: 1, endLineNumber: 3, endColumn: 1 }, options: expect.objectContaining({ inlineClassName: 'diff-fg-removed' }) }),
    ])

    act(() => { refBtn.click() })
    expect(onReferenceToContext).toHaveBeenCalledTimes(1)
    const payload = onReferenceToContext.mock.calls[0]?.[0] as { text: string; startLine: number; endLine: number }
    expect(payload.text).toContain('--- 删除（/src/sidebar.tsx）\nold1\nold2')
    expect(payload.text).toContain('+++ 新增（/src/sidebar.tsx）\nnew1\nadd1\nadd2\nadd3')
    expect(payload.startLine).toBe(2)
    expect(payload.endLine).toBe(8)
  })
})
