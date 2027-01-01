/**
 * 逐行暂存（S14 `MG9kv`）的 patch 内核 —— cordis-free 纯函数层。
 *
 * ## 为什么自己构造 patch（而不是把选中的行写临时文件再 `git apply`）
 *
 * 「把某几行写进临时文件」只能处理**整文件替换**场景，拿不到「同一 hunk 里只留一行 /
 * 只删一行」的语义；而 `git add -p` 的非交互等价物本质就是**给 `git apply` 喂一份
 * 手写 unified diff**。本模块把 `git diff` 的输出解析成结构化 hunk，再按「选中的行」
 * 剪出一份**自洽**的小 patch，最后由 host 侧 `git apply --cached` 写 index。
 *
 * ## 两个方向（本阶段最容易写错的地方）
 *
 * 两个方向都**只对 index 写入**，且都用 `git apply --cached`（正向，**不用 `-R`**）：
 *
 * - **暂存（stage）**：源 = `git diff -U3`（index → 工作区）。old 侧 = index、
 *   new 侧 = 工作区。剪法：选中的 `+` 保留、未选中的 `+` 丢弃、未选中的 `-` **降级为
 *   context**、选中的 `-` 保留。
 * - **取消暂存（unstage）**：源 = `git diff --cached -R -U3`（index → HEAD；old 侧 =
 *   index、new 侧 = HEAD），并把前端选区**换向**（`add:N` ↔ `del:N`，行号不变 ——
 *   `-R` 后同一个 index 行在 old 侧、同一个 HEAD 行在 new 侧），剪法用**同一套规则**。
 *
 * ⚠️ 为什么不用「正向 cached diff + `git apply -R`」：正向 diff（HEAD → index）里
 * 未选中的 `-`（HEAD 有、index 已删）若降级为 context，`-R` 要求该行在 index 里存在，
 * 而它早已不在 index ⇒ `patch does not apply`（实测）。反向 diff 让 old 侧恒为
 * index，问题消失。
 *
 * ## ⚠️ 「改行块」的逐行选择与「无尾换行」耦合
 *
 * unified diff 里一个「改动块」= 一段 `-` 紧跟一段 `+`。逐行选择时按**行**独立
 * （与设计稿 `MG9kv` 的「行首方框逐行勾选」一致：`+` 行与 `-` 行的方框各自独立）：
 * 只选 `+X` 会把 `-old` 降级成 context（index 里 `old` 与 `X` 都在）；只选 `-old`
 * 会把 `X` 丢弃（index 里只剩 `old` 被删）。两者都是合法且可 `git apply` 的 index 状态
 * （所以**不**把普通改行块视为原子 —— 设计稿明确画了 `+` 已选 / `-` 未选）。
 *
 * **唯一必须原子**的是**含「文件末尾无换行」标记的块**：`\ No newline at end of file`
 * 是 EOL 变更，git 会把它写成 `-b(无尾换行)` / `+b` 的改动块。此时把那块拆开会产生
 * **语义错但 git 不报错**的 patch —— 实测：`-b` 降级成 context（仍带 `\ No newline`）
 * 再跟 `+c`，`git apply --cached` 得到的 index 是 `bc`（`b` 与 `c` 被拼在一起）而不是
 * `b\nc`。所以**含 noNewline 的块整体视为原子**（任一行被选中 ⇒ 整块），保证 EOL 变更
 * 不被拆散。
 *
 * ## ⚠️ 行号偏移：patch 的 `@@` 头必须连算
 *
 * 一次操作多块时，前面块在 index 造成的行数增减会推动后面块的新行号。这里按 hunk
 * 顺序维护 `delta`（= 已写入 patch 的 `newCount - oldCount` 累计），每个 hunk 的
 * `newStart = oldStart + delta` —— 与 `git apply` 的语义一致。hunk 的起始 old 行号
 * 也要按「第一条被保留的行」重算（前面的改动行可能整段被丢掉 ⇒ 仍用旧坐标会
 * `patch does not apply`，实测过）。
 *
 * ## 行号（`add:N` / `del:N`）的编号约定
 *
 * - `del:N` 的 `N` 是 **old 侧（index / HEAD）行号**（diff 里 `-` 行的行号列）；
 * - `add:N` 的 `N` 是 **new 侧（工作区 / index）行号**（diff 里 `+` 行的行号列）。
 * 前端的行号取自 diff 渲染的左右两列，与这里一致。
 *
 * ## 空仓库 / 纯新增 / 纯删除 / 无尾换行
 *
 * - **纯新增行**：新文件（`--- /dev/null`）的 hunk 头必须是 `@@ -0,0 +1,K @@`
 *   （oldStart=0 → newStart=1），由 {@link buildLinePatch} 特判。
 * - **纯删除行**：整文件删除时 newCount=0，hunk 头 `@@ -1,N +0,0 @@`（newStart=0）—— 特判。
 * - **文件末尾无换行**：`\ No newline at end of file` 不是一行，是上一行的属性；
 *   {@link parseDiff} 把它收进 `noNewline`，重建时原样吐回。
 *
 * 本文件不碰文件系统与网络（纯函数），便于用真实 git 输出直接单测。
 */

/** 选中的一行（前端从 diff 行号列取号）。 */
export interface LineSelection {
  /** `add` = 新增行（按 new 行号）；`del` = 删除行（按 old 行号）。 */
  kind: 'add' | 'del'
  /** 行号（1 起）。 */
  line: number
}

/** 解析后的 diff 一行。 */
export interface DiffLine {
  /** `' '` context / `'-'` 删除（old 侧有）/ `'+'` 新增（new 侧有）。 */
  type: ' ' | '-' | '+'
  /** 不含行首标记符的正文（保留行尾空白 —— 那是文件内容的一部分）。 */
  text: string
  /** 该行后面紧跟 `\ No newline at end of file`（文件末尾无换行）。 */
  noNewline: boolean
  /** old 侧行号（`+` 行为 `null`）。 */
  oldNo: number | null
  /** new 侧行号（`-` 行为 `null`）。 */
  newNo: number | null
  /** 该行在 hunk 内之前已出现的 old 侧行数（重算 hunk 头用）。 */
  oldBefore: number
  /** 该行在 hunk 内之前已出现的 new 侧行数（重算 hunk 头用）。 */
  newBefore: number
  /** 所属改动块 id（hunk 内递增；同块同行高亮 / 整块勾选用）。 */
  chunk: number
  /** 所属改动块是否「必须原子」（含 `\ No newline at end of file` 的改动块）。 */
  chunkAtomic: boolean
}

/** 解析后的 hunk。 */
export interface DiffHunk {
  /** old 侧起点（新增文件的 `-0,0` 为 0）。 */
  oldStart: number
  /** old 侧行数。 */
  oldCount: number
  /** new 侧起点。 */
  newStart: number
  /** new 侧行数。 */
  newCount: number
  /** `@@ ... @@` 之后的可选上下文（函数名等）。 */
  suffix: string
  /** hunk 内的行。 */
  lines: DiffLine[]
}

/** 解析后的 diff 文档。 */
export interface ParsedDiff {
  /** `@@` 之前的头部行（`diff --git` / `new file mode` / `---` / `+++` …）。 */
  header: string[]
  hunks: DiffHunk[]
}

/** 解析后的 `@@` 头。 */
export interface HunkHeader {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  suffix: string
}

/**
 * 解析 `@@ -a[,b] +c[,d] @@suffix`。
 *
 * `git diff` 在行数为 1 时会**省略** `,1`（`@@ -5 +5 @@`）⇒ 缺省按 1；
 * 行数为 0 时**不省略**（`@@ -0,0 +1,3 @@`）⇒ 必须区分「缺省 (=1)」与「显式 0」。
 * @param line - 原始 `@@` 行。
 */
export function parseHunkHeader(line: string): HunkHeader {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line)
  if (match === null) throw new Error(`无法解析 hunk 头：${line}`)
  return {
    oldStart: Number(match[1]),
    oldCount: match[2] === undefined ? 1 : Number(match[2]),
    newStart: Number(match[3]),
    newCount: match[4] === undefined ? 1 : Number(match[4]),
    suffix: match[5] ?? '',
  }
}

/**
 * 解析 `git diff` 输出（单文件；可含多个 hunk）。
 *
 * 两个踩过的坑：
 * - `git diff` 输出以 `\n` 收尾，split 出来的最后一个空串**不是**「一行空内容」；
 * - `\ No newline at end of file` 是上一行的属性，不是独立一行。
 * @param raw - `git diff --no-color` 的 stdout。
 */
export function parseDiff(raw: string): ParsedDiff {
  const lines = raw.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const header: string[] = []
  const hunks: DiffHunk[] = []
  let current: DiffHunk | null = null
  for (const line of lines) {
    if (line.startsWith('@@ ')) {
      const head = parseHunkHeader(line)
      current = { ...head, lines: [] }
      hunks.push(current)
      continue
    }
    if (current === null) { header.push(line); continue }
    if (line.startsWith('\\')) {
      const previous = current.lines[current.lines.length - 1]
      if (previous !== undefined) previous.noNewline = true
      continue
    }
    const type = line[0]
    if (type !== ' ' && type !== '-' && type !== '+') continue
    current.lines.push({
      type,
      text: line.slice(1),
      noNewline: false,
      oldNo: null,
      newNo: null,
      oldBefore: 0,
      newBefore: 0,
      chunk: -1,
      chunkAtomic: false,
    })
  }
  for (const hunk of hunks) {
    let oldNo = hunk.oldStart
    let newNo = hunk.newStart
    let oldBefore = 0
    let newBefore = 0
    // 改动块：一段 `-` 紧跟一段 `+`。context 行也会占 chunk id（前端用它分块）。
    let nextChunk = 0
    let index = 0
    while (index < hunk.lines.length) {
      const line = hunk.lines[index]!
      const chunkId = nextChunk++
      if (line.type === ' ') {
        line.chunk = chunkId
        line.oldNo = oldNo++
        line.newNo = newNo++
        line.oldBefore = oldBefore++
        line.newBefore = newBefore++
        index += 1
        continue
      }
      // 收集一段连续的 `-` 与紧随的一段 `+`
      const start = index
      while (index < hunk.lines.length && hunk.lines[index]!.type === '-') index += 1
      const minusEnd = index
      while (index < hunk.lines.length && hunk.lines[index]!.type === '+') index += 1
      const hasMinus = minusEnd > start
      const hasPlus = index > minusEnd
      // 只有「含无尾换行标记」的改行块必须原子（否则会拼错内容，见模块头）。
      const atomic = hasMinus && hasPlus && hunk.lines.slice(start, index).some(item => item.noNewline)
      for (let i = start; i < index; i += 1) {
        const item = hunk.lines[i]!
        item.chunk = chunkId
        item.chunkAtomic = atomic
        if (item.type === '-') {
          item.oldNo = oldNo++
          item.oldBefore = oldBefore++
        } else {
          item.newNo = newNo++
          item.newBefore = newBefore++
        }
      }
    }
  }
  return { header, hunks }
}

/** 一条 diff 行的「选区键」。 */
export function lineKey(kind: LineSelection['kind'], line: number): string {
  return `${kind}:${line}`
}

/**
 * 把选区按「原子改动块」展开：块内任一行被选中 ⇒ 块内**所有改动行**都算选中。
 *
 * context 行不参与（它们本来就不在选区里）。幂等。
 * @param parsed - `parseDiff` 的结果。
 * @param selection - 选区。
 */
export function expandLineSelection(parsed: ParsedDiff, selection: readonly LineSelection[]): LineSelection[] {
  const selected = new Set(selection.map(item => lineKey(item.kind, item.line)))
  const expanded: LineSelection[] = []
  const seen = new Set<string>()
  const push = (kind: LineSelection['kind'], line: number): void => {
    const key = lineKey(kind, line)
    if (seen.has(key)) return
    seen.add(key)
    expanded.push({ kind, line })
  }
  for (const hunk of parsed.hunks) {
    const touchedChunks = new Set<number>()
    for (const line of hunk.lines) {
      const key = line.type === '+' ? lineKey('add', line.newNo!) : line.type === '-' ? lineKey('del', line.oldNo!) : null
      if (key === null) continue
      if (!selected.has(key)) continue
      if (line.chunkAtomic) {
        touchedChunks.add(line.chunk)
        push(line.type === '+' ? 'add' : 'del', (line.type === '+' ? line.newNo : line.oldNo)!)
      } else {
        push(line.type === '+' ? 'add' : 'del', (line.type === '+' ? line.newNo : line.oldNo)!)
      }
    }
    for (const chunk of touchedChunks) {
      for (const line of hunk.lines) {
        if (line.chunk !== chunk) continue
        if (line.type === '+') push('add', line.newNo!)
        else if (line.type === '-') push('del', line.oldNo!)
      }
    }
  }
  return expanded
}

/**
 * 取消暂存时把选区换向（`add:N` ↔ `del:N`，行号不变）。
 *
 * 因为取消暂存用的是 `git diff --cached -R`：同一个 index 行在 old 侧（`del`），
 * 同一个 HEAD 行在 new 侧（`add`）；而前端看的 `git diff --cached` 是 HEAD → index，
 * 两侧恰好对调（行号不变：index 行号在两侧都是同一个数）。
 * @param selection - 前端给的选区（按 `git diff --cached` 的行号）。
 */
export function flipSelection(selection: readonly LineSelection[]): LineSelection[] {
  return selection.map(item => ({ kind: item.kind === 'add' ? 'del' : 'add', line: item.line }))
}

/** 把头部行拆成「文件模式 / 旧侧不存在 / 新侧不存在」。 */
export interface PatchHeaderInfo {
  newFileMode: string | null
  deletedFileMode: string | null
  oldAbsent: boolean
  newAbsent: boolean
}

/**
 * 读原 diff 头部里的关键信息（新/删文件、`/dev/null` 侧）。
 * @param header - `parseDiff` 的 `header`。
 */
export function readPatchHeader(header: readonly string[]): PatchHeaderInfo {
  let newFileMode: string | null = null
  let deletedFileMode: string | null = null
  let oldAbsent = false
  let newAbsent = false
  for (const line of header) {
    if (line.startsWith('new file mode ')) newFileMode = line.slice('new file mode '.length).trim()
    else if (line.startsWith('deleted file mode ')) deletedFileMode = line.slice('deleted file mode '.length).trim()
    else if (line === '--- /dev/null') oldAbsent = true
    else if (line === '+++ /dev/null') newAbsent = true
  }
  return { newFileMode, deletedFileMode, oldAbsent, newAbsent }
}

/** 重建后的 patch 一行。 */
interface KeptLine {
  type: ' ' | '-' | '+'
  text: string
  noNewline: boolean
  /** 源行（用于算 hunk 起始坐标）。 */
  source: DiffLine
}

/**
 * 按选区剪出 patch；没选中任何变化时返回 `null`。
 *
 * 统一剪法（见模块头）：选中的 `+`/`-` 保留；未选中的 `+` 丢弃；未选中的 `-`
 * 降级为 context；原有 context 原样保留。**原子改动块先经 {@link expandLineSelection}
 * 展开**，避免「只取改行的一半」。剪完 hunk 里没有任何 `+`/`-` 时整块丢弃。
 *
 * 头部会被**重建**：`diff --git a/<path> b/<path>` + （按保留后是否还有 old/new
 * 侧行来决定）`new file mode` / `deleted file mode` + `--- a/<path>|/dev/null` +
 * `+++ b/<path>|/dev/null`。不抄原 `index` 行（hash 会过时，`git apply --cached` 不需要）。
 * @param parsed - `parseDiff` 的结果。
 * @param selection - 选中的行（`add:N` / `del:N`）。
 * @param path - 仓库相对路径（posix，用于重建头）。
 */
export function buildLinePatch(parsed: ParsedDiff, selection: readonly LineSelection[], path: string): string | null {
  const selected = new Set(expandLineSelection(parsed, selection).map(item => lineKey(item.kind, item.line)))
  const info = readPatchHeader(parsed.header)
  const hunkTexts: { oldCount: number; newCount: number; lines: KeptLine[]; oldStart: number }[] = []
  for (const hunk of parsed.hunks) {
    const kept: KeptLine[] = []
    for (const line of hunk.lines) {
      const key = line.type === '+' ? lineKey('add', line.newNo!) : line.type === '-' ? lineKey('del', line.oldNo!) : null
      const chosen = key !== null && selected.has(key)
      let outType: ' ' | '-' | '+' | null
      if (line.type === ' ') outType = ' '
      else if (line.type === '+') outType = chosen ? '+' : null
      else outType = chosen ? '-' : ' '
      if (outType === null) continue
      kept.push({ type: outType, text: line.text, noNewline: line.noNewline, source: line })
    }
    if (!kept.some(line => line.type === '-' || line.type === '+')) continue
    const first = kept[0]!
    const oldStart = first.source.oldNo ?? (hunk.oldStart + first.source.oldBefore)
    let oldCount = 0
    let newCount = 0
    for (const line of kept) {
      if (line.type !== '+') oldCount += 1
      if (line.type !== '-') newCount += 1
    }
    hunkTexts.push({ oldCount, newCount, lines: kept, oldStart })
  }
  if (hunkTexts.length === 0) return null
  // 头：按「保留后还剩下哪一侧」决定
  const totalOld = hunkTexts.reduce((sum, item) => sum + item.oldCount, 0)
  const totalNew = hunkTexts.reduce((sum, item) => sum + item.newCount, 0)
  const oldAbsent = totalOld === 0 && (info.oldAbsent || info.newFileMode !== null)
  const newAbsent = totalNew === 0 && (info.newAbsent || info.deletedFileMode !== null)
  const body: string[] = [`diff --git a/${path} b/${path}`]
  if (oldAbsent) body.push(`new file mode ${info.newFileMode ?? '100644'}`)
  if (newAbsent) body.push(`deleted file mode ${info.deletedFileMode ?? '100644'}`)
  body.push(oldAbsent ? '--- /dev/null' : `--- a/${path}`)
  body.push(newAbsent ? '+++ /dev/null' : `+++ b/${path}`)
  let delta = 0
  for (const item of hunkTexts) {
    let oldStart = item.oldStart
    let newStart: number
    if (oldAbsent) {
      // 整份新文件：hunk 头 `@@ -0,0 +1,N @@`
      oldStart = 0
      newStart = 1 + delta
    } else if (newAbsent) {
      // 整份删除：hunk 头 `@@ -1,N +0,0 @@`
      newStart = 0
    } else {
      newStart = oldStart + delta
    }
    body.push(`@@ -${oldStart},${item.oldCount} +${newStart},${item.newCount} @@`)
    for (const line of item.lines) {
      body.push(line.type + line.text)
      if (line.noNewline) body.push('\\ No newline at end of file')
    }
    delta += item.newCount - item.oldCount
  }
  return `${body.join('\n')}\n`
}

/**
 * 把选区换成「human 可读的统计」（前端/日志用；不参与写 index）。
 * 先按原子块展开。
 * @param parsed - `parseDiff` 的结果。
 * @param selection - 选中的行。
 */
export function countSelectedChanges(parsed: ParsedDiff, selection: readonly LineSelection[]): { added: number; deleted: number } {
  const selected = new Set(expandLineSelection(parsed, selection).map(item => lineKey(item.kind, item.line)))
  let added = 0
  let deleted = 0
  for (const hunk of parsed.hunks) {
    for (const line of hunk.lines) {
      if (line.type === '+' && selected.has(lineKey('add', line.newNo!))) added += 1
      else if (line.type === '-' && selected.has(lineKey('del', line.oldNo!))) deleted += 1
    }
  }
  return { added, deleted }
}

/** 一行 diff 的展示态（`lineDiff` 返回给前端的形状）。 */
export interface LineDiffLine {
  type: ' ' | '-' | '+'
  text: string
  oldNo: number | null
  newNo: number | null
  noNewline: boolean
  /** 所属改动块 id（同块同行高亮 / 整块勾选用）。 */
  chunk: number
  /** 该块是否原子（含 `-` 与 `+`；勾任一行 ⇒ 整块）。 */
  chunkAtomic: boolean
}

/** 一个 hunk 的展示态。 */
export interface LineDiffHunk {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  suffix: string
  lines: LineDiffLine[]
}

/** `parseDiff` → 前端 JSON 形状（去掉内部坐标字段）。 */
export function toLineDiffHunks(parsed: ParsedDiff): LineDiffHunk[] {
  return parsed.hunks.map(hunk => ({
    oldStart: hunk.oldStart,
    oldCount: hunk.oldCount,
    newStart: hunk.newStart,
    newCount: hunk.newCount,
    suffix: hunk.suffix,
    lines: hunk.lines.map(line => ({
      type: line.type,
      text: line.text,
      oldNo: line.oldNo,
      newNo: line.newNo,
      noNewline: line.noNewline,
      chunk: line.chunk,
      chunkAtomic: line.chunkAtomic,
    })),
  }))
}
