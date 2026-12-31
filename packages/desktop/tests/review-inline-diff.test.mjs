/**
 * S22「AI 修改审查」纯逻辑单测（`lib/types/client/editor/review-inline-diff.js`）：
 * - 块切分（k = 块数，+A / −R 口径）；
 * - 横幅 / 块头文案精确字符（减号 U+2212）；
 * - **「拒绝 = 只撤销选中的那几行」**：反向应用只改选中块，同文件其它块原样保留；
 * - 连续拒绝两块后第三块仍可按原 id 拒绝（before 坐标稳定）；
 * - 纯新增 / 纯删除 / 无尾换行往返；
 * - ⌥Y / ⌥N 的「当前块」选取（光标所在 → 之后最近 → 最后一块）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'

const mod = await import(resolve(import.meta.dirname, '../lib/types/client/editor/review-inline-diff.js'))
const {
  computeReviewHunks,
  applyRejectHunks,
  formatReviewBannerCount,
  formatReviewHunkTitle,
  summarizeReviewHunks,
  pendingReviewHunks,
  pickActiveReviewHunk,
} = mod

const BEFORE = [
  'export interface SidebarState {',
  "  mode: 'pinned' | 'drawer';",
  '  width: 264 | 210;',
  '  explorerOpen: boolean;',
  '}',
  '',
  'export function resize(next: number) {',
  '  if (next < 160 || next > 360) return',
  '  state.width = next as 264 | 210',
  '}',
  '',
].join('\n')

const AFTER = [
  'export interface SidebarState {',
  "  mode: 'pinned' | 'drawer';",
  '  width: number; // 160–360，小于 160 自动收起',
  '  autoCollapseOnSplit: boolean;',
  '  explorerOpen: boolean;',
  '}',
  '',
  'export function resize(next: number) {',
  '  if (next < 160 || next > 360) return',
  '  state.width = next;',
  '  state.explorerOpen = next >= 160;',
  '}',
  '',
].join('\n')

test('块切分：2 处改动，+4 −2（k = 块数，+A/−R = 各块增删合计）', () => {
  const hunks = computeReviewHunks(BEFORE, AFTER)
  assert.equal(hunks.length, 2)
  assert.equal(hunks[0].added, 2)
  assert.equal(hunks[0].removed, 1)
  assert.equal(hunks[1].added, 2)
  assert.equal(hunks[1].removed, 1)
  const summary = summarizeReviewHunks(hunks)
  assert.deepEqual(summary, { pending: 2, added: 4, removed: 2 })
  // 横幅副文案与块头标题精确字符（减号 U+2212，不是 ASCII '-'）。
  assert.equal(formatReviewBannerCount(summary.pending, summary.added, summary.removed), '2 处待审查 · +4 −2')
  assert.equal(formatReviewBannerCount(2, 4, 2).includes('−'), true)
  assert.equal(formatReviewBannerCount(2, 4, 2).includes('\u2212'), true)
  assert.equal(formatReviewBannerCount(2, 4, 2).includes('-'), false)
  assert.equal(formatReviewHunkTitle(1, 2, 2, 1), '改动 1 / 2 · +2 −1')
  assert.equal(formatReviewHunkTitle(2, 2, 2, 1), '改动 2 / 2 · +2 −1')
})

test('块内行序：先删行（del）后增行（add），与稿面 dline 顺序一致', () => {
  const hunks = computeReviewHunks(BEFORE, AFTER)
  assert.deepEqual(hunks[0].lines.map(l => l.kind), ['del', 'add', 'add'])
  assert.equal(hunks[0].lines[0].text, '  width: 264 | 210;')
  assert.equal(hunks[0].lines[1].text, '  width: number; // 160–360，小于 160 自动收起')
  assert.equal(hunks[0].lines[2].text, '  autoCollapseOnSplit: boolean;')
  // before/after 闭开区间：块 1 在 before 第 3 行起（1 起），after 第 3 行起。
  assert.equal(hunks[0].beforeStart, 3)
  assert.equal(hunks[0].beforeEnd, 4)
  assert.equal(hunks[0].afterStart, 3)
  assert.equal(hunks[0].afterEnd, 5)
  assert.equal(hunks[0].id, '3:4')
  assert.equal(hunks[1].id, '9:10')
})

test('🔴 核心：拒绝只撤销选中的那一块，同文件其它改动原样保留', () => {
  const hunks = computeReviewHunks(BEFORE, AFTER)
  const target = hunks[0]
  const rejected = applyRejectHunks(AFTER, BEFORE, [target.id])
  // 选中的块（width 那处）恢复成 before 的 1 行；
  const lines = rejected.split('\n')
  assert.equal(lines[2], '  width: 264 | 210;')
  assert.equal(lines.includes('  width: number; // 160–360，小于 160 自动收起'), false)
  assert.equal(lines.includes('  autoCollapseOnSplit: boolean;'), false)
  // 另一块（aSmZB 那处）仍保留 —— 只撤销选中的那几行，不是整文件回滚。
  assert.equal(lines.includes('  state.width = next;'), true)
  assert.equal(lines.includes('  state.explorerOpen = next >= 160;'), true)
  assert.notEqual(rejected, BEFORE)
  const lost = applyRejectHunks(rejected, BEFORE, [hunks[0].id])
  assert.equal(lost, rejected, '重复拒绝同一块是幂等的（该块已不存在于 diff）')
})

test('连续拒绝：先拒第二块再拒第一块，都按 before 坐标 id 稳定命中', () => {
  const hunks = computeReviewHunks(BEFORE, AFTER)
  const step1 = applyRejectHunks(AFTER, BEFORE, [hunks[1].id])
  assert.equal(step1.includes('  state.width = next;'), false)
  assert.equal(step1.includes('  state.explorerOpen = next >= 160;'), false)
  assert.equal(step1.includes('  state.width = next as 264 | 210'), true)
  // 第一块仍在（id 不变，因为 before 侧坐标永不漂移）→ 继续拒绝第一块。
  const remaining = computeReviewHunks(BEFORE, step1)
  assert.equal(remaining.length, 1)
  assert.equal(remaining[0].id, hunks[0].id)
  const step2 = applyRejectHunks(step1, BEFORE, [hunks[0].id])
  assert.equal(step2, BEFORE, '两块都拒绝后应精确保留 before 内容（不含尾换行差异）')
})

test('只拒绝第二块：第一块的内容原样保留', () => {
  const before2 = 'a\nb\nc\nd\ne\n'
  const after2 = 'a\nB\nc\nd\nE\n'
  const hunks = computeReviewHunks(before2, after2)
  assert.equal(hunks.length, 2)
  const out = applyRejectHunks(after2, before2, [hunks[1].id])
  assert.equal(out, 'a\nB\nc\nd\ne\n')
})

test('纯新增块：拒绝 = 删掉新增行；纯删除块：拒绝 = 按 before 原样插回', () => {
  const insertAfter = 'a\nX\nb\n'
  const h1 = computeReviewHunks('a\nb\n', insertAfter)
  assert.equal(h1.length, 1)
  assert.equal(h1[0].removed, 0)
  assert.equal(h1[0].added, 1)
  assert.equal(applyRejectHunks(insertAfter, 'a\nb\n', [h1[0].id]), 'a\nb\n')

  const deleteAfter = 'a\nc\n'
  const h2 = computeReviewHunks('a\nb\nc\n', deleteAfter)
  assert.equal(h2.length, 1)
  assert.equal(h2[0].added, 0)
  assert.equal(h2[0].removed, 1)
  assert.equal(applyRejectHunks(deleteAfter, 'a\nb\nc\n', [h2[0].id]), 'a\nb\nc\n')
})

test('无尾换行往返：join("\\n") 精确保持（不偷加换行）', () => {
  const before = 'one\ntwo'
  const after = 'one\nTWO'
  const hunks = computeReviewHunks(before, after)
  assert.equal(hunks.length, 1)
  assert.equal(applyRejectHunks(after, before, [hunks[0].id]), before)
})

test('无改动 / 空选 / 未知 id：原样返回', () => {
  assert.deepEqual(computeReviewHunks(BEFORE, BEFORE), [])
  assert.equal(applyRejectHunks(AFTER, BEFORE, []), AFTER)
  assert.equal(applyRejectHunks(AFTER, BEFORE, ['999:1000']), AFTER)
})

test('pendingReviewHunks：接受的块从待审列表消失（仅内存状态）', () => {
  const hunks = computeReviewHunks(BEFORE, AFTER)
  assert.equal(pendingReviewHunks(hunks, []).length, 2)
  assert.equal(pendingReviewHunks(hunks, [hunks[0].id]).length, 1)
  assert.equal(pendingReviewHunks(hunks, [hunks[0].id])[0].id, hunks[1].id)
})

test('⌥Y / ⌥N 的当前块：光标所在 → 光标之后最近 → 最后一块', () => {
  const before = 'a\nb\nc\nd\ne\nf\n'
  const after = 'a\nB\nc\nd\nE\nf\n'
  const hunks = computeReviewHunks(before, after)
  assert.equal(hunks.length, 2)
  // 光标在块 1（after 第 2 行）
  assert.equal(pickActiveReviewHunk(hunks, 2).id, hunks[0].id)
  // 光标在块 1 与块 2 之间 → 选后面最近的一块
  assert.equal(pickActiveReviewHunk(hunks, 3).id, hunks[1].id)
  // 光标在所有块之后 → 最后一块
  assert.equal(pickActiveReviewHunk(hunks, 6).id, hunks[1].id)
  // 无待审块
  assert.equal(pickActiveReviewHunk([], 1), null)
})
