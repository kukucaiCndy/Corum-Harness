import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CONTEXT_WINDOW_DEFAULT_HEIGHT,
  CONTEXT_WINDOW_MIN_HEIGHT,
  CONTEXT_WINDOW_MAX_HEIGHT,
  EXPLORER_FIXED_DEFAULT_HEIGHT,
  EXPLORER_FIXED_MIN_HEIGHT,
  EXPLORER_FIXED_MAX_HEIGHT,
  clampContextWindowHeight,
  clampExplorerFixedHeight,
  deriveReferenceBrowserView,
  deriveWordHighlightHudView,
  pinReferenceBrowser,
  resolveWordHighlightIndex,
  stepWordHighlightIndex,
} from '../lib/types/client/editor/symbol-surfaces-state.js'

const occA = [
  { line: 11, column: 17, snippet: 'export function createService() {' },
  { line: 42, column: 1, snippet: 'createService()' },
]
const infoA = { word: 'createService', occurrences: occA, refCount: { count: 2, truncated: false } }

test('参考面板未钉住时跟随 symbolInfo；光标不在词上时隐藏', () => {
  const follow = deriveReferenceBrowserView({ refPanelOpen: true, isPlainCodeTab: true, activePath: '/src/service.ts', symbolInfo: infoA, pinnedSnapshot: null })
  assert.equal(follow?.pinned, false)
  assert.equal(follow?.symbolName, 'createService')
  const blank = deriveReferenceBrowserView({ refPanelOpen: true, isPlainCodeTab: true, activePath: '/src/service.ts', symbolInfo: { word: null, occurrences: [], refCount: null }, pinnedSnapshot: null })
  assert.equal(blank, null)
})

test('点 loc 行钉住后：symbolInfo 变空或换成别的词，参考面板内容与显隐都用 pinned 快照', () => {
  const initialView = deriveReferenceBrowserView({ refPanelOpen: true, isPlainCodeTab: true, activePath: '/src/service.ts', symbolInfo: infoA, pinnedSnapshot: null })
  const pinned = pinReferenceBrowser(initialView)
  assert.deepEqual(pinned, { activePath: '/src/service.ts', symbolName: 'createService', occurrences: occA, refCount: { count: 2, truncated: false } })
  // occurrences 拷一份快照，不被外部原地修改污染。
  assert.notEqual(pinned.occurrences, initialView.occurrences)

  for (const nextSymbolInfo of [
    null,
    { word: null, occurrences: [], refCount: null },
    { word: 'otherFn', occurrences: [{ line: 99, column: 1, snippet: 'otherFn()' }], refCount: { count: 1, truncated: false } },
  ]) {
    const view = deriveReferenceBrowserView({ refPanelOpen: true, isPlainCodeTab: true, activePath: '/src/service.ts', symbolInfo: nextSymbolInfo, pinnedSnapshot: pinned })
    assert.equal(view?.pinned, true)
    assert.equal(view?.symbolName, 'createService')
    assert.deepEqual(view?.occurrences, occA)
    assert.equal(view?.refCount?.count, 2)
  }
})

test('解除钉住的关闭态/切文件防线：refPanelOpen=false 或快照不属于 activePath 时不画旧引用', () => {
  const pinned = pinReferenceBrowser({ pinned: false, activePath: '/src/service.ts', symbolName: 'createService', occurrences: occA, refCount: null })
  // F5 / 点符号 / chevron-close 关闭 refPanelOpen 时返回 null（清 pinned 由 EditorColumn 同步执行）。
  assert.equal(deriveReferenceBrowserView({ refPanelOpen: false, isPlainCodeTab: true, activePath: '/src/service.ts', symbolInfo: infoA, pinnedSnapshot: pinned }), null)
  // 切文件后即使清理 effect 尚未跑，也不能拿旧文件 pinned 画在新文件上。
  assert.equal(deriveReferenceBrowserView({ refPanelOpen: true, isPlainCodeTab: true, activePath: '/src/other.ts', symbolInfo: null, pinnedSnapshot: pinned }), null)
})

test('上下文窗高度 clamp：默认 200、范围 120–480（100→120、600→480、200→200、NaN→200）', () => {
  assert.equal(CONTEXT_WINDOW_DEFAULT_HEIGHT, 200)
  assert.equal(CONTEXT_WINDOW_MIN_HEIGHT, 120)
  assert.equal(CONTEXT_WINDOW_MAX_HEIGHT, 480)
  assert.equal(clampContextWindowHeight(100), 120)
  assert.equal(clampContextWindowHeight(600), 480)
  assert.equal(clampContextWindowHeight(200), 200)
  assert.equal(clampContextWindowHeight(Number.NaN), 200)
})

test('资源管理器固定高度 clamp：默认 353、范围 120–600（100→120、700→600、NaN→353、小数取整）', () => {
  assert.equal(EXPLORER_FIXED_DEFAULT_HEIGHT, 353)
  assert.equal(EXPLORER_FIXED_MIN_HEIGHT, 120)
  assert.equal(EXPLORER_FIXED_MAX_HEIGHT, 600)
  assert.equal(clampExplorerFixedHeight(100), 120)
  assert.equal(clampExplorerFixedHeight(700), 600)
  assert.equal(clampExplorerFixedHeight(353), 353)
  assert.equal(clampExplorerFixedHeight(Number.NaN), 353)
  assert.equal(clampExplorerFixedHeight(Number.POSITIVE_INFINITY), 353)
  assert.equal(clampExplorerFixedHeight(400.4), 400)
})

test('F8 HUD 显隐与序号：仅高亮开启 + 普通代码 tab + 有命中时显示；序号 1 起、循环步进', () => {
  const occ = [
    { line: 1, column: 10, snippet: 'import { createService }' },
    { line: 11, column: 14, snippet: 'const s = createService()' },
    { line: 20, column: 3, snippet: 'createService()' },
  ]
  const base = { enabled: true, isPlainCodeTab: true, word: 'createService', occurrences: occ }
  // 光标在第 11 行第 2 处词内 → 当前序号 2
  const view = deriveWordHighlightHudView({ ...base, cursorLine: 11, cursorColumn: 16 })
  assert.deepEqual({ ...view, occurrences: undefined }, { word: 'createService', occurrences: undefined, total: 3, currentIndex: 2 })
  assert.deepEqual(view?.occurrences, occ)
  // 无命中 / 关闭高亮 / 非代码 tab → null（不渲染 HUD）
  assert.equal(deriveWordHighlightHudView({ ...base, occurrences: [], cursorLine: 1, cursorColumn: 1 }), null)
  assert.equal(deriveWordHighlightHudView({ ...base, enabled: false, cursorLine: 1, cursorColumn: 1 }), null)
  assert.equal(deriveWordHighlightHudView({ ...base, isPlainCodeTab: false, cursorLine: 1, cursorColumn: 1 }), null)
  // 显式步进序号覆盖光标推导；步进循环首尾相接
  assert.equal(deriveWordHighlightHudView({ ...base, cursorLine: 11, cursorColumn: 16, overrideIndex: 3 })?.currentIndex, 3)
  assert.equal(stepWordHighlightIndex(3, 3, 1), 1)
  assert.equal(stepWordHighlightIndex(1, 3, -1), 3)
  assert.equal(stepWordHighlightIndex(0, 0, 1), 0)
  // 光标不在词内时取其后最近一处，末尾之后回到 1
  assert.equal(resolveWordHighlightIndex(occ, 5, 1, 13), 2)
  assert.equal(resolveWordHighlightIndex(occ, 30, 1, 13), 1)
})
