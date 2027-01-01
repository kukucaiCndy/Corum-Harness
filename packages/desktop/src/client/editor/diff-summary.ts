export interface LineChange {
  originalStartLineNumber: number
  originalEndLineNumber: number
  modifiedStartLineNumber: number
  modifiedEndLineNumber: number
}

export function summarizeLineChanges(changes: readonly LineChange[] | null): { added: number; removed: number; count: number } {
  let added = 0
  let removed = 0
  for (const change of changes ?? []) {
    if (change.modifiedEndLineNumber !== 0) added += change.modifiedEndLineNumber - change.modifiedStartLineNumber + 1
    if (change.originalEndLineNumber !== 0) removed += change.originalEndLineNumber - change.originalStartLineNumber + 1
  }
  return { added, removed, count: changes?.length ?? 0 }
}

/** 面包屑 `f1ez7` 的 diff 计数文案：`diff · +N −M`（减号为 U+2212）。 */
export function formatDiffBreadcrumbCount(summary: { added: number; removed: number }): string {
  return `diff · +${summary.added} −${summary.removed}`
}

export interface DiffChangeLineRanges {
  /** 右侧（modified）侧有改动的行区间（含整行新增与替换后的新行）。 */
  added: Array<[number, number]>
  /** 左侧（original）侧有改动的行区间（含整行删除与替换前的旧行）。 */
  removed: Array<[number, number]>
}

/**
 * 把 `getLineChanges()` 映射成左右两侧的增/删行范围（与 `summarizeLineChanges` 同一套
 * `start/end !== 0` 判据，排除 Monaco 给纯插入/纯删除生成的 0 行哨兵）。
 * 供「引用到上下文」取变更行文本；也供 CSS 前景色对齐核对行区间语义。
 */
export function collectDiffChangeLineRanges(changes: readonly LineChange[] | null): DiffChangeLineRanges {
  const added: Array<[number, number]> = []
  const removed: Array<[number, number]> = []
  for (const change of changes ?? []) {
    if (change.modifiedEndLineNumber !== 0) {
      added.push([change.modifiedStartLineNumber, change.modifiedEndLineNumber])
    }
    if (change.originalEndLineNumber !== 0) {
      removed.push([change.originalStartLineNumber, change.originalEndLineNumber])
    }
  }
  return { added, removed }
}

/** 按行号区间拼接模型文本（1-based 闭区间；越界截断；全空返回空串）。 */
export function collectModelTextInRanges(model: { getLineCount(): number; getLineContent(line: number): string }, ranges: readonly (readonly [number, number])[]): string {
  const lineCount = model.getLineCount()
  const lines: string[] = []
  for (const [start, end] of ranges) {
    const from = Math.max(1, start)
    const to = Math.min(lineCount, end)
    for (let line = from; line <= to; line++) lines.push(model.getLineContent(line))
  }
  return lines.join('\n')
}
