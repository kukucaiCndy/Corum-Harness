import { test } from 'node:test'
import assert from 'node:assert/strict'
import { collectDiffChangeLineRanges, collectModelTextInRanges, formatDiffBreadcrumbCount, summarizeLineChanges } from '../lib/types/client/editor/diff-summary.js'

test('尚未完成比较和无差异时不虚报增删行数', () => {
  assert.deepEqual(summarizeLineChanges(null), { added: 0, removed: 0, count: 0 })
  assert.deepEqual(summarizeLineChanges([]), { added: 0, removed: 0, count: 0 })
})

test('纯插入的 originalEndLineNumber=0 不计作删除', () => {
  assert.deepEqual(summarizeLineChanges([
    { originalStartLineNumber: 4, originalEndLineNumber: 0, modifiedStartLineNumber: 5, modifiedEndLineNumber: 7 },
  ]), { added: 3, removed: 0, count: 1 })
})

test('纯删除的 modifiedEndLineNumber=0 不计作新增', () => {
  assert.deepEqual(summarizeLineChanges([
    { originalStartLineNumber: 1, originalEndLineNumber: 2, modifiedStartLineNumber: 0, modifiedEndLineNumber: 0 },
  ]), { added: 0, removed: 2, count: 1 })
})

test('多处替换累加实际行数，而非字符差异数量', () => {
  assert.deepEqual(summarizeLineChanges([
    { originalStartLineNumber: 2, originalEndLineNumber: 3, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 },
    { originalStartLineNumber: 10, originalEndLineNumber: 10, modifiedStartLineNumber: 9, modifiedEndLineNumber: 12 },
  ]), { added: 5, removed: 3, count: 2 })
})

test('formatDiffBreadcrumbCount：输出稿面 `diff · +5 −2`（U+2212 减号，不是 ASCII 连字符）', () => {
  const label = formatDiffBreadcrumbCount({ added: 5, removed: 2 })
  assert.equal(label, 'diff · +5 −2')
  assert.ok(label.includes('−'), '必须使用 U+2212 减号')
  assert.ok(!label.includes(' -'), '不得使用 ASCII 减号')
  assert.equal(formatDiffBreadcrumbCount({ added: 0, removed: 0 }), 'diff · +0 −0')
})

test('collectDiffChangeLineRanges + collectModelTextInRanges：按纯插入/纯删除/替换区间取变更行文本', () => {
  const changes = [
    { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 0, modifiedEndLineNumber: 0 }, // 纯删除 1 行
    { originalStartLineNumber: 4, originalEndLineNumber: 0, modifiedStartLineNumber: 4, modifiedEndLineNumber: 5 }, // 纯插入 2 行
    { originalStartLineNumber: 8, originalEndLineNumber: 9, modifiedStartLineNumber: 10, modifiedEndLineNumber: 10 }, // 替换 2→1
  ]
  const ranges = collectDiffChangeLineRanges(changes)
  assert.deepEqual(ranges.added, [[4, 5], [10, 10]])
  assert.deepEqual(ranges.removed, [[2, 2], [8, 9]])
  assert.deepEqual(collectDiffChangeLineRanges(null), { added: [], removed: [] })

  const makeModel = lines => ({ getLineCount: () => lines.length, getLineContent: n => lines[n - 1] })
  const orig = makeModel(['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9'])
  const mod = makeModel(['l1', 'm3', 'm4', 'n4', 'n5', 'l6', 'l7', 'l8', 'l9', 'm10'])
  assert.equal(collectModelTextInRanges(orig, ranges.removed), 'l2\nl8\nl9')
  assert.equal(collectModelTextInRanges(mod, ranges.added), 'n4\nn5\nm10')
})
