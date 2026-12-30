import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CONTEXT_WINDOW_DEFAULT_HEIGHT,
  CONTEXT_WINDOW_MIN_HEIGHT,
  CONTEXT_WINDOW_MAX_HEIGHT,
  EXPLORER_FIXED_DEFAULT_HEIGHT,
  EXPLORER_FIXED_MIN_HEIGHT,
  EXPLORER_FIXED_MAX_HEIGHT,
  REFERENCE_KIND_LABEL,
  buildReferenceViewModel,
  clampContextWindowHeight,
  clampExplorerPinnedHeight,
  deriveReferenceBrowserView,
  deriveWordHighlightHudView,
  pinReferenceBrowser,
  referenceItemWorkspacePath,
  resolveWordHighlightIndex,
  sliceContextAroundLine,
  stepWordHighlightIndex,
  uriToWorkspacePath,
} from '../lib/types/client/editor/symbol-surfaces-state.js'

const occA = [
  { line: 11, column: 17, snippet: 'export function createService() {' },
  { line: 42, column: 1, snippet: 'createService()' },
]
const infoA = { word: 'createService', occurrences: occA, refCount: { count: 2, truncated: false } }

test('未 Pin 时跟随 symbolInfo；无引用时仍返回空引用模型供常驻 28px 手风琴使用（不返回 null）', () => {
  const follow = deriveReferenceBrowserView({ refPanelOpen: true, isPlainCodeTab: true, activePath: '/src/service.ts', symbolInfo: infoA, pinnedSnapshot: null })
  assert.equal(follow?.pinned, false)
  assert.equal(follow?.symbolName, 'createService')
  assert.equal(follow?.totalCount, 2)
  assert.equal(follow?.fileCount, 1)
  const blank = deriveReferenceBrowserView({ refPanelOpen: true, isPlainCodeTab: true, activePath: '/src/service.ts', symbolInfo: { word: null, occurrences: [], refCount: null }, pinnedSnapshot: null })
  assert.notEqual(blank, null)
  assert.equal(blank?.symbolName, '')
  assert.equal(blank?.groups.length, 0)
  assert.equal(blank?.totalCount, 0)
})

test('显式 Pin 后：symbolInfo 变空或换成别的词，参考面板内容用 pinned 分组快照', () => {
  const cross = buildReferenceViewModel({ pinned: false, activePath: '/src/service.ts', symbolInfo: infoA })
  const pinned = pinReferenceBrowser(cross)
  assert.deepEqual(pinned, { activePath: '/src/service.ts', symbolName: 'createService', groups: [{ uri: '/src/service.ts', path: '/src/service.ts', languageId: 'typescript', isCurrentFile: true, items: occA.map(o => ({ ...o, kind: 'unknown' })) }], totalCount: 2 })
  assert.notEqual(pinned.groups[0].items, cross.groups[0].items)

  for (const nextSymbolInfo of [
    null,
    { word: null, occurrences: [], refCount: null },
    { word: 'otherFn', occurrences: [{ line: 99, column: 1, snippet: 'otherFn()' }], refCount: { count: 1, truncated: false } },
  ]) {
    const view = deriveReferenceBrowserView({ refPanelOpen: true, isPlainCodeTab: true, activePath: '/src/service.ts', symbolInfo: nextSymbolInfo, pinnedSnapshot: pinned })
    assert.equal(view?.pinned, true)
    assert.equal(view?.symbolName, 'createService')
    assert.equal(view?.totalCount, 2)
    assert.equal(view?.symbolName === 'otherFn', false)
  }
})

test('手风琴折叠（`refExpanded=false`）时视图派生返回 null，但存在性常驻由容器承接；切文件不画旧 pinned', () => {
  const pinned = pinReferenceBrowser({ pinned: false, activePath: '/src/service.ts', symbolName: 'createService', groups: [{ uri: '/src/service.ts', path: '/src/service.ts', languageId: 'typescript', isCurrentFile: true, items: occA.map(o => ({ ...o, kind: 'unknown' })) }], totalCount: 2, fileCount: 1 })
  assert.equal(deriveReferenceBrowserView({ refPanelOpen: false, isPlainCodeTab: true, activePath: '/src/service.ts', symbolInfo: infoA, pinnedSnapshot: pinned }), null)
  assert.equal(deriveReferenceBrowserView({ refExpanded: false, isPlainCodeTab: true, activePath: '/src/service.ts', symbolInfo: infoA, pinnedSnapshot: pinned }), null)
  assert.equal(deriveReferenceBrowserView({ refExpanded: true, isPlainCodeTab: true, activePath: '/src/other.ts', symbolInfo: null, pinnedSnapshot: pinned }), null)
  // 快照属于旧文件：无论新文件 symbolInfo 是否已回传，都不画旧 pinned 分组。
  assert.equal(deriveReferenceBrowserView({ refExpanded: true, isPlainCodeTab: true, activePath: '/src/other.ts', symbolInfo: infoA, pinnedSnapshot: pinned }), null)
})

test('上下文窗高度 clamp：默认 210、范围 120–480（100→120、600→480、210→210、NaN→210）', () => {
  assert.equal(CONTEXT_WINDOW_DEFAULT_HEIGHT, 210)
  assert.equal(CONTEXT_WINDOW_MIN_HEIGHT, 120)
  assert.equal(CONTEXT_WINDOW_MAX_HEIGHT, 480)
  assert.equal(clampContextWindowHeight(100), 120)
  assert.equal(clampContextWindowHeight(600), 480)
  assert.equal(clampContextWindowHeight(210), 210)
  assert.equal(clampContextWindowHeight(Number.NaN), 210)
})

test('资源管理器拖分界高度：默认 null（上区 fill 自适应），拖后 clamp 到 [120, 900]，双击复位 null', () => {
  assert.equal(EXPLORER_FIXED_DEFAULT_HEIGHT, null)
  assert.equal(EXPLORER_FIXED_MIN_HEIGHT, 120)
  assert.equal(EXPLORER_FIXED_MAX_HEIGHT, 900)
  assert.equal(clampExplorerPinnedHeight(100), 120)
  assert.equal(clampExplorerPinnedHeight(1200), 900)
  assert.equal(clampExplorerPinnedHeight(353), 353)
  assert.equal(clampExplorerPinnedHeight(400.4), 400)
})

test('定义预览上下文切片 `sliceContextAroundLine`：取前后各 6 行（共 13 行），文件首尾边界夹紧', () => {
  const text = Array.from({ length: 100 }, (_, i) => `L${i + 1}`).join('\n')
  const mid = sliceContextAroundLine(text, 42)
  assert.equal(mid.startLine, 36)
  assert.equal(mid.endLine, 48)
  assert.equal(mid.bodyLines.length, 13)
  assert.equal(mid.bodyLines[6], 'L42')
  const top = sliceContextAroundLine(text, 2)
  assert.equal(top.startLine, 1)
  assert.equal(top.endLine, 8)
  const bottom = sliceContextAroundLine(text, 99)
  assert.equal(bottom.startLine, 93)
  assert.equal(bottom.endLine, 100)
  assert.equal(bottom.bodyLines.length, 8)
})

test('file:// URI → 工作区相对路径换算（跨文件分组定位与 `readFile` 路径）', () => {
  assert.equal(uriToWorkspacePath('file:///proj/src/service.ts', '/proj'), '/src/service.ts')
  assert.equal(referenceItemWorkspacePath('file:///proj/src/service.ts', '/proj'), '/src/service.ts')
  assert.equal(referenceItemWorkspacePath('/proj/src/a.ts', '/proj'), '/src/a.ts')
  assert.equal(referenceItemWorkspacePath('src/a.ts', '/proj'), '/src/a.ts')
})

test('类型标签映射：`definition / import / call / unknown` 四值齐全且互不相同（unknown 不伪造为 import）', () => {
  assert.equal(REFERENCE_KIND_LABEL.definition, '定义')
  assert.equal(REFERENCE_KIND_LABEL.import, '导入')
  assert.equal(REFERENCE_KIND_LABEL.call, '调用')
  assert.notEqual(REFERENCE_KIND_LABEL.unknown, REFERENCE_KIND_LABEL.import)
  assert.equal(new Set(Object.values(REFERENCE_KIND_LABEL)).size, 4)
})

test('F8 HUD 显隐与序号：仅高亮开启 + 普通代码 tab + 有命中时显示；序号 1 起、循环步进', () => {
  const occ = [
    { line: 1, column: 10, snippet: 'import { createService }' },
    { line: 11, column: 14, snippet: 'const s = createService()' },
    { line: 20, column: 3, snippet: 'createService()' },
  ]
  const base = { enabled: true, isPlainCodeTab: true, word: 'createService', occurrences: occ }
  const view = deriveWordHighlightHudView({ ...base, cursorLine: 11, cursorColumn: 16 })
  assert.deepEqual({ ...view, occurrences: undefined }, { word: 'createService', occurrences: undefined, total: 3, currentIndex: 2 })
  assert.deepEqual(view?.occurrences, occ)
  assert.equal(deriveWordHighlightHudView({ ...base, occurrences: [], cursorLine: 1, cursorColumn: 1 }), null)
  assert.equal(deriveWordHighlightHudView({ ...base, enabled: false, cursorLine: 1, cursorColumn: 1 }), null)
  assert.equal(deriveWordHighlightHudView({ ...base, isPlainCodeTab: false, cursorLine: 1, cursorColumn: 1 }), null)
  assert.equal(deriveWordHighlightHudView({ ...base, cursorLine: 11, cursorColumn: 16, overrideIndex: 3 })?.currentIndex, 3)
  assert.equal(stepWordHighlightIndex(3, 3, 1), 1)
  assert.equal(stepWordHighlightIndex(1, 3, -1), 3)
  assert.equal(stepWordHighlightIndex(0, 0, 1), 0)
  assert.equal(resolveWordHighlightIndex(occ, 5, 1, 13), 2)
  assert.equal(resolveWordHighlightIndex(occ, 30, 1, 13), 1)
})
