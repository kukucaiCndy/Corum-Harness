/**
 * S22「AI 修改审查」纯逻辑层（无 React / 无 DOM / 无 RPC）：
 *   - `computeReviewHunks(before, after)`：把「Agent 改前 pre-image」与「当前内容」做行级 LCS diff，
 *     切成若干互不重叠的改动块（hunk）。每个块的 `id` 由 **before 侧行区间** 决定
 *     （`${beforeStart}:${beforeEnd}`）—— before 文档永不变化，所以「接受 / 拒绝」某个块后
 *     其余块的 id 保持稳定，连续拒绝也不会错位。
 *   - `applyRejectHunks(current, before, ids)`：**按改动内容反向应用** —— 只把选中的块改回
 *     before 的对应行，同一个文档里的其它块原样保留。绝不回滚整个文件、绝不依赖快照。
 *
 * 设计决定（对齐 `doc/UXDesign/设计需求-2026-12-30-S22-AI修改审查.md` 需求 1/3/8）：
 * - 拒绝基线 = Agent 改前 pre-image（`corumReview/fileBefore`），不是 HEAD、不走 `git restore`；
 * - 只用「行级、按内容」的反向替换，不依赖 `corumReview/rollback`（它只在活轮次可用，
 *   轮次收尾后直接失效，见 `corum-review.ts:1850-1856`）；
 * - 自包含实现、不引入外部 diff 依赖（与 `corum-preset-modules/diff.ts` 同一纪律）。
 *
 * @module corum-desktop/client/editor/review-inline-diff
 */

/** 改动块里的一行（`del` = 改前有、改后没有；`add` = 改后新增）。 */
export interface ReviewLine {
  readonly kind: 'add' | 'del'
  /** 行内容（不含换行符）。 */
  readonly text: string
}

/**
 * 一个待审查改动块。
 *
 * 行号均为 1 起、**闭开区间** `[start, end)`：
 * - before 侧 `beforeStart`（1 起）/ `beforeEnd`（不含；纯新增时 `beforeStart === beforeEnd` = 插入点）；
 * - after 侧 `afterStart` / `afterEnd`（纯删除时 `afterStart === afterEnd` = 插入点）。
 */
export interface ReviewHunk {
  /** 稳定 id：`${beforeStart}:${beforeEnd}`（before 坐标永不漂移）。 */
  readonly id: string
  readonly beforeStart: number
  readonly beforeEnd: number
  readonly afterStart: number
  readonly afterEnd: number
  /** 块的逐行内容：先删行（`del`）后增行（`add`），与稿面 `inline-diff` 块内顺序一致。 */
  readonly lines: readonly ReviewLine[]
  readonly added: number
  readonly removed: number
}

/** LCS DP 的最大格数；超出时退化成一整块替换（仍保证「只动该块」的语义）。 */
const MAX_LCS_CELLS = 4_000_000

interface DiffOp {
  readonly kind: 'same' | 'del' | 'add'
  readonly text: string
}

/** 切行：保留尾部空段（末尾换行 → 末尾一个 `''`），保证 `join('\n')` 精确往返。 */
function splitLines(text: string): string[] {
  return text.split('\n')
}

/**
 * 行级 LCS diff（先剥公共前后缀缩小 DP 规模；空间 O(n*m) 用 Uint32Array）。
 */
function diffOps(a: readonly string[], b: readonly string[]): DiffOp[] {
  const ops: DiffOp[] = []
  const maxPrefix = Math.min(a.length, b.length)
  let prefix = 0
  while (prefix < maxPrefix && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (suffix < maxPrefix - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++
  const aMid = a.slice(prefix, a.length - suffix)
  const bMid = b.slice(prefix, b.length - suffix)
  for (let i = 0; i < prefix; i++) ops.push({ kind: 'same', text: a[i]! })
  if (aMid.length === 0) {
    for (const text of bMid) ops.push({ kind: 'add', text })
  } else if (bMid.length === 0) {
    for (const text of aMid) ops.push({ kind: 'del', text })
  } else if (aMid.length * bMid.length > MAX_LCS_CELLS) {
    // 超出预算：整段替换（仍然只是「这一块」的改动，不丢信息）。
    for (const text of aMid) ops.push({ kind: 'del', text })
    for (const text of bMid) ops.push({ kind: 'add', text })
  } else {
    const n = aMid.length
    const m = bMid.length
    const stride = m + 1
    const dp = new Uint32Array((n + 1) * stride)
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * stride + j] = aMid[i] === bMid[j]
          ? dp[(i + 1) * stride + j + 1]! + 1
          : Math.max(dp[(i + 1) * stride + j]!, dp[i * stride + j + 1]!)
      }
    }
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (aMid[i] === bMid[j]) {
        ops.push({ kind: 'same', text: aMid[i]! })
        i++
        j++
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        ops.push({ kind: 'del', text: aMid[i]! })
        i++
      } else {
        ops.push({ kind: 'add', text: bMid[j]! })
        j++
      }
    }
    while (i < n) ops.push({ kind: 'del', text: aMid[i++]! })
    while (j < m) ops.push({ kind: 'add', text: bMid[j++]! })
  }
  for (let k = a.length - suffix; k < a.length; k++) ops.push({ kind: 'same', text: a[k]! })
  return ops
}

/**
 * 把 `before` → `after` 的改动切成互不重叠的块（每个连续 del/add 段一块）。
 *
 * @param before - Agent 改前内容（`corumReview/fileBefore`）。
 * @param after - Agent 改后内容（审查开始时编辑器里的内容）。
 * @returns 改动块（无改动返回空数组）。
 */
export function computeReviewHunks(before: string, after: string): ReviewHunk[] {
  if (before === after) return []
  const a = splitLines(before)
  const b = splitLines(after)
  const ops = diffOps(a, b)
  const hunks: ReviewHunk[] = []
  let ai = 0
  let bi = 0
  let k = 0
  while (k < ops.length) {
    const op = ops[k]!
    if (op.kind === 'same') {
      ai++
      bi++
      k++
      continue
    }
    const beforeStart = ai + 1
    const afterStart = bi + 1
    let beforeCount = 0
    let afterCount = 0
    const del: string[] = []
    const add: string[] = []
    while (k < ops.length && ops[k]!.kind !== 'same') {
      const mid = ops[k]!
      if (mid.kind === 'del') {
        del.push(mid.text)
        beforeCount++
        ai++
      } else {
        add.push(mid.text)
        afterCount++
        bi++
      }
      k++
    }
    const lines: ReviewLine[] = [
      ...del.map(text => ({ kind: 'del' as const, text })),
      ...add.map(text => ({ kind: 'add' as const, text })),
    ]
    hunks.push({
      id: `${beforeStart}:${beforeStart + beforeCount}`,
      beforeStart,
      beforeEnd: beforeStart + beforeCount,
      afterStart,
      afterEnd: afterStart + afterCount,
      lines,
      added: afterCount,
      removed: beforeCount,
    })
  }
  return hunks
}

/** 把一个块的 before 区间与请求的 id 匹配（精确 id 优先，手改导致边界变化时按区间重叠兜底）。 */
function hunkMatchesRequested(hunk: ReviewHunk, ids: readonly string[]): boolean {
  for (const id of ids) {
    if (hunk.id === id) return true
    const [sRaw, eRaw] = id.split(':')
    const s = Number(sRaw)
    const e = Number(eRaw)
    if (!Number.isFinite(s) || !Number.isFinite(e)) continue
    if (hunk.beforeStart <= e && hunk.beforeEnd >= s) return true
  }
  return false
}

/**
 * 「按改动内容反向应用」—— 把 `ids` 指定的块改回 `before` 的对应行，**同文档其它改动原样保留**。
 *
 * 关键点：
 * - 每次都在**当前内容**上重新对 `before` 求 diff 再定位（连续拒绝多块时 after 侧行号自然偏移，
 *   不依赖调用方传旧行号；已拒绝的块在新 diff 里已不存在，不会重复替换）；
 * - 只在块的行区间上做「替换成 before 行」，不是整文件回滚；
 * - 纯新增块 → 删掉新增的行；纯删除块 → 把删掉的行按 before 原样插回。
 *
 * @param current - 当前文档内容（磁盘/编辑器缓冲）。
 * @param before - Agent 改前 pre-image。
 * @param ids - 要拒绝的块 id（来自 `computeReviewHunks`）。
 * @returns 反向应用后的内容（无可应用块时原样返回）。
 */
export function applyRejectHunks(current: string, before: string, ids: readonly string[]): string {
  if (ids.length === 0 || current === before) return current
  const hunks = computeReviewHunks(before, current)
  if (hunks.length === 0) return current
  const picked: ReviewHunk[] = []
  const seen = new Set<string>()
  for (const hunk of hunks) {
    if (!hunkMatchesRequested(hunk, ids) || seen.has(hunk.id)) continue
    seen.add(hunk.id)
    picked.push(hunk)
  }
  if (picked.length === 0) return current
  const beforeLines = splitLines(before)
  let currentLines = splitLines(current)
  // 从下往上替换：前面的替换不会影响后面块的 after 行号。
  for (const hunk of [...picked].sort((x, y) => y.afterStart - x.afterStart)) {
    const restored = beforeLines.slice(hunk.beforeStart - 1, hunk.beforeEnd - 1)
    currentLines = [
      ...currentLines.slice(0, hunk.afterStart - 1),
      ...restored,
      ...currentLines.slice(hunk.afterEnd - 1),
    ]
  }
  return currentLines.join('\n')
}

/** 横幅副文案计数口径：`{k} 处待审查 · +A −R`（`k` = 待审块数；`+A`/`−R` = 各块增删合计；减号为 U+2212）。 */
export function formatReviewBannerCount(pendingHunks: number, added: number, removed: number): string {
  return `${pendingHunks} 处待审查 · +${added} −${removed}`
}

/** 块头栏标题：`改动 {i} / {total} · +{a} −{r}`（不显示 AI 改动理由——无数据源，见需求 11）。 */
export function formatReviewHunkTitle(index: number, total: number, added: number, removed: number): string {
  return `改动 ${index} / ${total} · +${added} −${removed}`
}

/** 统计一组待审块的增删合计（与 `formatReviewBannerCount` 同口径）。 */
export function summarizeReviewHunks(hunks: readonly ReviewHunk[]): { pending: number; added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const hunk of hunks) {
    added += hunk.added
    removed += hunk.removed
  }
  return { pending: hunks.length, added, removed }
}

/** 过滤掉已「接受」的块（接受仅内存状态，不落盘；块在 diff 里仍存在但不再待审）。 */
export function pendingReviewHunks(hunks: readonly ReviewHunk[], acceptedIds: readonly string[]): ReviewHunk[] {
  if (acceptedIds.length === 0) return [...hunks]
  const accepted = new Set(acceptedIds)
  return hunks.filter(hunk => !accepted.has(hunk.id))
}

/**
 * 快捷键（⌥Y / ⌥N）作用的「当前块」：优先光标所在块，其次光标之后最近的块，最后取最后一块。
 *
 * @param hunks - 待审块（按 after 行号升序）。
 * @param cursorLine - 光标所在模型行（1 起）。
 * @returns 命中的块；无待审块返回 null。
 */
export function pickActiveReviewHunk(hunks: readonly ReviewHunk[], cursorLine: number): ReviewHunk | null {
  if (hunks.length === 0) return null
  const containing = hunks.find(hunk => cursorLine >= hunk.afterStart && cursorLine < hunk.afterEnd)
  if (containing !== undefined) return containing
  const after = hunks.find(hunk => hunk.afterStart > cursorLine)
  if (after !== undefined) return after
  return hunks[hunks.length - 1] ?? null
}
