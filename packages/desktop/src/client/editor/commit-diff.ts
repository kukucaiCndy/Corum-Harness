/**
 * S18「提交 Diff」纯数据层：把改前 / 改后文本算成 hunk 行（不碰 DOM / 不碰 RPC，便于单测）。
 *
 * 数据来源：host `gitCore/commitFileDiff` 返回 `before` / `after` 两个**原始文本**
 * （根提交 / 新增 ⇒ `before` 为空；删除 ⇒ `after` 为空；二进制由 `binary:true` 标记，
 * 文本为空）。这里只用 LCS 做行级比对并切成统一 diff 口径的 hunk（上下文 3 行），
 * 与 `.pen` `Pt1ua` 的 `hunk-head` `@@ -12,3 +12,5 @@` / `old` `new` `sign` `code`
 * 四列逐项对齐。
 *
 * 行号约定（与 git 一致）：增行按 new 侧、删行按 old 侧、上下文行两侧都有。
 * 超大文本（行数之积超过 {@link DIFF_DP_LIMIT}）降级成「全删 + 全增」，避免 DP 表拖垮
 * 主线程（正确性仍然是完整改动，只是不精细配对）。
 *
 * @module corum-desktop/client/editor/commit-diff
 */

/** 上下文行数（统一 diff 默认 3 行）。 */
export const COMMIT_DIFF_CONTEXT_LINES = 3

/** LCS DP 表的格子上限（`beforeLines.length * afterLines.length` 超过即降级）。 */
export const DIFF_DP_LIMIT = 4_000_000

/** 一条 diff 行的种类。 */
export type CommitDiffRowKind = 'context' | 'added' | 'removed'

/** diff 行（`oldNo` / `newNo` 缺省为 `null`，渲染成空白）。 */
export interface CommitDiffRow {
  kind: CommitDiffRowKind
  oldNo: number | null
  newNo: number | null
  /** 标记列：`+` / `−`（U+2212，稿面 `eSx8W`）/ 空格。 */
  sign: '+' | '\u2212' | ' '
  text: string
}

/** 一个 hunk（含标题与行号起止）。 */
export interface CommitDiffHunk {
  /** 统一 diff 标题：`@@ -<oldStart>,<oldCount> +<newStart>,<newCount> @@`。 */
  header: string
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  rows: CommitDiffRow[]
}

/** 某文件改前 / 改后文本算出的完整结果。 */
export interface ComputedCommitFileDiff {
  hunks: CommitDiffHunk[]
  added: number
  deleted: number
}

/** 原始 diff 操作（还没有行号）。 */
type RawOp = { kind: 'equal' | 'add' | 'remove'; text: string }

/** 带行号的 diff 操作。 */
interface LinedOp extends RawOp {
  oldNo: number | null
  newNo: number | null
}

/**
 * 把文本切成行（去掉末尾换行产生的空行，保留中间空行）。
 * @param text - 原始文本。
 */
export function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * LCS 行级比对（删行排在增行之前，符合统一 diff 习惯）。
 * @param a - 改前行。
 * @param b - 改后行。
 */
function computeRawOps(a: readonly string[], b: readonly string[]): RawOp[] {
  const n = a.length
  const m = b.length
  if (n === 0) return b.map(text => ({ kind: 'add' as const, text }))
  if (m === 0) return a.map(text => ({ kind: 'remove' as const, text }))
  if (n * m > DIFF_DP_LIMIT) {
    return [
      ...a.map(text => ({ kind: 'remove' as const, text })),
      ...b.map(text => ({ kind: 'add' as const, text })),
    ]
  }
  const w = m + 1
  const dp = new Uint32Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      const cur = i * w + j
      if (a[i] === b[j]) dp[cur] = (dp[(i + 1) * w + (j + 1)] ?? 0) + 1
      else dp[cur] = Math.max(dp[(i + 1) * w + j] ?? 0, dp[i * w + (j + 1)] ?? 0)
    }
  }
  const ops: RawOp[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: 'equal', text: a[i]! })
      i += 1
      j += 1
    } else if ((dp[(i + 1) * w + j] ?? 0) >= (dp[i * w + (j + 1)] ?? 0)) {
      ops.push({ kind: 'remove', text: a[i]! })
      i += 1
    } else {
      ops.push({ kind: 'add', text: b[j]! })
      j += 1
    }
  }
  while (i < n) {
    ops.push({ kind: 'remove', text: a[i]! })
    i += 1
  }
  while (j < m) {
    ops.push({ kind: 'add', text: b[j]! })
    j += 1
  }
  return ops
}

/**
 * 把改前 / 改后文本算成 hunk 列表（上下文 3 行）。
 * @param before - 改前文本（根提交 / 新增为空串）。
 * @param after - 改后文本（删除为空串）。
 */
export function computeCommitFileDiff(before: string, after: string): ComputedCommitFileDiff {
  const rawOps = computeRawOps(splitLines(before), splitLines(after))
  const lined: LinedOp[] = []
  let oldNo = 0
  let newNo = 0
  let added = 0
  let deleted = 0
  for (const op of rawOps) {
    if (op.kind === 'equal') {
      oldNo += 1
      newNo += 1
      lined.push({ ...op, oldNo, newNo })
    } else if (op.kind === 'remove') {
      oldNo += 1
      deleted += 1
      lined.push({ ...op, oldNo, newNo: null })
    } else {
      newNo += 1
      added += 1
      lined.push({ ...op, oldNo: null, newNo })
    }
  }
  // 无任何改动 ⇒ 0 个 hunk。
  const changes: number[] = []
  for (let idx = 0; idx < lined.length; idx += 1) {
    if (lined[idx]!.kind !== 'equal') changes.push(idx)
  }
  if (changes.length === 0) return { hunks: [], added: 0, deleted: 0 }
  // 每侧已消费的行数前缀（hunk 某侧无行时用它给起点行号，与 git 的 `-0,0` / `-12,0` 一致）。
  const oldPrefix = new Uint32Array(lined.length + 1)
  const newPrefix = new Uint32Array(lined.length + 1)
  for (let idx = 0; idx < lined.length; idx += 1) {
    oldPrefix[idx + 1] = (oldPrefix[idx] ?? 0) + (lined[idx]!.oldNo !== null ? 1 : 0)
    newPrefix[idx + 1] = (newPrefix[idx] ?? 0) + (lined[idx]!.newNo !== null ? 1 : 0)
  }
  // 相邻改动区间（含上下文）重叠或相邻就并成一个 hunk。
  const ranges: { start: number; end: number }[] = []
  for (const idx of changes) {
    const start = Math.max(0, idx - COMMIT_DIFF_CONTEXT_LINES)
    const end = Math.min(lined.length, idx + COMMIT_DIFF_CONTEXT_LINES + 1)
    const last = ranges[ranges.length - 1]
    if (last !== undefined && start <= last.end) {
      if (end > last.end) last.end = end
    } else {
      ranges.push({ start, end })
    }
  }
  const hunks: CommitDiffHunk[] = ranges.map((range) => {
    const slice = lined.slice(range.start, range.end)
    const rows: CommitDiffRow[] = slice.map(op => ({
      kind: op.kind === 'equal' ? 'context' : op.kind === 'add' ? 'added' : 'removed',
      oldNo: op.oldNo,
      newNo: op.newNo,
      sign: op.kind === 'equal' ? ' ' : op.kind === 'add' ? '+' : '\u2212',
      text: op.text,
    }))
    const firstOld = slice.find(op => op.oldNo !== null)?.oldNo ?? null
    const firstNew = slice.find(op => op.newNo !== null)?.newNo ?? null
    const oldCount = oldPrefix[range.end]! - oldPrefix[range.start]!
    const newCount = newPrefix[range.end]! - newPrefix[range.start]!
    const oldStart = firstOld !== null ? firstOld : (oldPrefix[range.start] ?? 0)
    const newStart = firstNew !== null ? firstNew : (newPrefix[range.start] ?? 0)
    return {
      header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
      oldStart,
      oldCount,
      newStart,
      newCount,
      rows,
    }
  })
  return { hunks, added, deleted }
}

/** 把 git 状态码映射成稿面中文（稿面只画了「已修改」；其余按 git 语义补齐）。 */
export function commitFileStatusLabel(status: string): string {
  const code = status.trim().charAt(0).toUpperCase()
  switch (code) {
    case 'A': return '新增'
    case 'D': return '已删除'
    case 'M': return '已修改'
    case 'R': return '已重命名'
    case 'C': return '已复制'
    case 'T': return '类型变更'
    default: return '已变更'
  }
}

/**
 * file-head 右侧 stat 文案（稿面 `RTARM`：`+2 −0 · 已修改`，减号是 U+2212）。
 * @param added - 新增行数。
 * @param deleted - 删除行数。
 * @param status - git 状态码。
 */
export function commitFileStatText(added: number, deleted: number, status: string): string {
  return `+${added} \u2212${deleted} · ${commitFileStatusLabel(status)}`
}
