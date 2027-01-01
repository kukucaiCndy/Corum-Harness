/**
 * S17「合并冲突」的数据形状与纯函数（`编辑器.pen` `ndlfb`）。
 *
 * 与 `stash.ts` / `blame.ts` / `commit-diff.ts` 同一分工：本文件只放类型与纯函数（可单测、
 * 不发请求）；host 侧对应 `gitCore/conflictStatus`（只读）/ `resolveConflictFile` /
 * `finishMerge` / `abortMerge`（写，第十阶段 2026-12-31）；前端 RPC 封装在 `git-status.ts`。
 *
 * 形状与 host 同口径：
 *   · 状态：`isRepo` / `mergeInProgress` / `branch` / `incoming` / `mergeHead` / `files[]`；
 *   · 每个冲突文件：`base`（stage 1）/ `ours`（stage 2）/ `theirs`（stage 3）三方内容 +
 *     工作区 `worktree` 原文 + 冲突标记块 `markers[]`（行号 1 起）；
 *   · 解决方式：`ours`（采用当前）/ `theirs`（采用传入）/ `manual`（手动编辑或两者保留）。
 *
 * 🔴 本模块**不**做任何自动决策：`mergeBothContent` 只在用户显式点「两者保留」并二次
 * 确认后才作为 `manual` 内容提交；`ours` / `theirs` 直接取 host 给的三方内容。
 *
 * @module corum-desktop/client/editor/merge-conflict
 */

/** 冲突文件某一侧（base / ours / theirs）的内容。 */
export interface ConflictSideContent {
  /** 该侧是否存在（新增/删除冲突时某一侧没有这个文件）。 */
  exists: boolean
  /** 文本内容（二进制时为 `''`）。 */
  text: string
}

/** 工作区文件里一个冲突标记块的位置（行号 1 起）。 */
export interface ConflictMarkerBlock {
  startLine: number
  separatorLine: number
  endLine: number
}

/** 单个冲突文件（与 host `ConflictFileResult` 同形）。 */
export interface ConflictFileEntry {
  path: string
  /** 冲突块数量（`<<<<<<<` … `>>>>>>>` 的组数）。 */
  conflictCount: number
  /** 任一侧或工作区为二进制（含 NUL 字节）。 */
  binary: boolean
  base: ConflictSideContent
  ours: ConflictSideContent
  theirs: ConflictSideContent
  /** 工作区当前内容（含冲突标记）。 */
  worktree: string
  markers: ConflictMarkerBlock[]
}

/** `gitCore/conflictStatus` 的返回（只读）。 */
export interface ConflictStatusData {
  success: boolean
  error?: string
  isRepo: boolean
  mergeInProgress: boolean
  operation: string | null
  branch: string
  upstream: string | null
  incoming: string
  mergeHead: string
  files: ConflictFileEntry[]
}

/** 空状态（读失败 / 非仓库时的降级形状，不画假冲突）。 */
export const EMPTY_CONFLICT_STATUS: ConflictStatusData = {
  success: false,
  isRepo: false,
  mergeInProgress: false,
  operation: null,
  branch: '',
  upstream: null,
  incoming: '',
  mergeHead: '',
  files: [],
}

/** 用户显式选择：采用当前 / 采用传入 / 手动编辑（写入自定义内容）。 */
export type ConflictResolveKind = 'ours' | 'theirs' | 'manual'

/** `gitCore/resolveConflictFile` 的返回。 */
export interface ConflictResolveResult {
  success: boolean
  error?: string
  reason?: string
  file: string
  kind: string
  /** 该文件是否已标记已解决（`git add` 后不再出现在 unmerged 列表）。 */
  resolved: boolean
  /** 所选一侧没有该文件（新增/删除冲突）⇒ 已删除工作区文件并暂存删除。 */
  deleted: boolean
  /** 剩余未解决的冲突文件数。 */
  remaining: number
  /** 被覆盖的另一侧内容（`side:null` = 手动编辑，两侧内容在写盘前已展示过）。 */
  discarded: { side: 'ours' | 'theirs' | null; text: string }
}

/** `gitCore/finishMerge` 的返回。 */
export interface ConflictFinishResult {
  success: boolean
  error?: string
  reason?: string
  commitHash?: string
  /** 仍未解决的冲突文件（非空即拒绝完成合并）。 */
  conflictFiles: string[]
}

/** `gitCore/abortMerge` 的返回（危险动作，前端二次确认后才发）。 */
export interface ConflictAbortResult {
  success: boolean
  error?: string
  reason?: string
  aborted: boolean
  /** 是否真的回到合并前（HEAD 未动 + 无 MERGE_HEAD + 无 unmerged 条目）。 */
  restored: boolean
  previousHead: string
  head: string
}

/**
 * 头部 chip 文案（稿面 `VtcQ5`：`main ← origin/main`）。
 *
 * 传入侧标签优先用 `incoming`（`MERGE_MSG` 解析 / upstream），没有则退回 `mergeHead`
 * 短 hash，再没有写「传入」。分支缺失写「当前分支」（不编造分支名）。
 * @param branch - 当前分支名。
 * @param incoming - 合并进来的来源（`origin/main` 之类）。
 * @param mergeHead - `MERGE_HEAD` 短 hash。
 */
export function conflictChipText(branch: string, incoming: string, mergeHead: string): string {
  const from = branch === '' ? '当前分支' : branch
  const to = incoming !== '' ? incoming : (mergeHead !== '' ? mergeHead : '传入')
  return `${from} ← ${to}`
}

/**
 * 合并冲突横幅文案（稿面 `lhPpW`：`合并 origin/main 到 main 时有 2 个冲突文件，解决后才能提交。`）。
 * @param branch - 当前分支名。
 * @param incoming - 合并进来的来源。
 * @param mergeHead - `MERGE_HEAD` 短 hash（`incoming` 为空时的兜底标签）。
 * @param conflictCount - 当前未解决的冲突文件数。
 */
export function conflictBannerText(branch: string, incoming: string, mergeHead: string, conflictCount: number): string {
  const from = branch === '' ? '当前分支' : branch
  const label = incoming !== '' ? incoming : (mergeHead !== '' ? mergeHead : '传入')
  return `合并 ${label} 到 ${from} 时有 ${conflictCount} 个冲突文件，解决后才能提交。`
}

/** 文件行右侧徽标文案（稿面 `i64fn`：`1 个冲突`）。 */
export function conflictFileBadge(conflictCount: number): string {
  return `${conflictCount} 个冲突`
}

/**
 * 对比区标题文案（稿面 `PvihS`：`冲突 1 / 1 · 行 12`）。
 *
 * 行号取第一个冲突标记块的起始行；没有标记（二进制 / 无标记文本）写「无冲突标记」。
 * @param index - 当前文件在列表里的序号（1 起）。
 * @param total - 冲突文件总数。
 * @param line - 第一个冲突块起始行（`0` = 无）。
 */
export function conflictHeadText(index: number, total: number, line: number): string {
  return line > 0 ? `冲突 ${index} / ${total} · 行 ${line}` : `冲突 ${index} / ${total} · 无冲突标记`
}

/** 状态栏右段文案（稿面 `CBIfB`：`合并冲突 · 2 处未解决`）。 */
export function conflictStatusBarText(conflictCount: number): string {
  return `合并冲突 · ${conflictCount} 处未解决`
}

/**
 * 把文本按行切开（末尾换行不产生多余空行）。
 * @param text - 文本内容。
 */
export function sideLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * 逐行差异标记（用于两侧对比里高亮「当前 ↔ 传入」不同的行）。
 *
 * 用经典 LCS：两侧都出现且顺序一致的行不算差异，其余行标 `true`。为防超大文件把界面
 * 拖住，行数乘积超过 `MAX_DIFF_CELLS`（400000）时**整段都标差异**（保守：不假装相同）。
 * @param a - 左侧行数组。
 * @param b - 右侧行数组。
 */
export function changedLineFlags(
  a: readonly string[],
  b: readonly string[],
): { a: boolean[]; b: boolean[] } {
  const aFlags = a.map(() => false)
  const bFlags = b.map(() => false)
  const n = a.length
  const m = b.length
  if (n === 0 || m === 0) {
    aFlags.fill(true)
    bFlags.fill(true)
    return { a: aFlags, b: bFlags }
  }
  if (n * m > 400000) {
    aFlags.fill(true)
    bFlags.fill(true)
    return { a: aFlags, b: bFlags }
  }
  // dp[i][j] = a[i..] 与 b[j..] 的 LCS 长度
  const width = m + 1
  const dp = new Int32Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] = a[i] === b[j]
        ? dp[(i + 1) * width + (j + 1)]! + 1
        : Math.max(dp[(i + 1) * width + j]!, dp[i * width + (j + 1)]!)
    }
  }
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) { i += 1; j += 1; continue }
    if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
      aFlags[i] = true
      i += 1
    } else {
      bFlags[j] = true
      j += 1
    }
  }
  while (i < n) { aFlags[i] = true; i += 1 }
  while (j < m) { bFlags[j] = true; j += 1 }
  return { a: aFlags, b: bFlags }
}

/**
 * 「两者保留」生成的合并内容（**只在用户显式点该按钮并二次确认后**作为 `manual` 内容提交）：
 * 两侧内容按「当前在前、传入在后」全部保留；两侧完全相同则原样返回（不重复一遍）。
 *
 * 两侧都保证以换行收尾，避免两段粘成一行（不丢字符）。
 * @param ours - 当前分支内容。
 * @param theirs - 传入侧内容。
 */
export function mergeBothContent(ours: string, theirs: string): string {
  if (ours === theirs) return ours
  const o = ours === '' || ours.endsWith('\n') ? ours : `${ours}\n`
  const t = theirs === '' || theirs.endsWith('\n') ? theirs : `${theirs}\n`
  return `${o}${t}`
}

/**
 * 冲突文件行的图标分档（稿面 `J9Ycxq` = `atom` / `RnBXY` = `palette`）。
 * @param path - 文件路径。
 */
export function conflictFileIconKind(path: string): 'react' | 'style' | 'file' {
  const lower = path.toLowerCase()
  if (lower.endsWith('.tsx') || lower.endsWith('.jsx')) return 'react'
  if (lower.endsWith('.css') || lower.endsWith('.scss') || lower.endsWith('.less')) return 'style'
  return 'file'
}

/**
 * 「完成合并」钮是否可用：必须**所有**冲突都已解决（`files.length === 0`）且在合并中。
 * @param data - 冲突状态。
 */
export function canFinishMerge(data: ConflictStatusData | null): boolean {
  return data !== null && data.success && data.isRepo && data.mergeInProgress && data.files.length === 0
}

/**
 * 「完成合并」不可用的原因文案（enabled 时返回空串；用于按钮 title）。
 * @param data - 冲突状态。
 * @param busy - 是否正在写操作。
 */
export function finishMergeDisabledReason(data: ConflictStatusData | null, busy: boolean): string {
  if (busy) return '操作进行中…'
  if (data === null) return '正在读取冲突状态…'
  if (!data.isRepo) return '当前工作区不是 git 仓库'
  if (!data.mergeInProgress) return '当前没有进行中的合并'
  if (data.files.length > 0) return `还有 ${data.files.length} 个冲突文件未解决，全部解决后才能完成合并`
  return ''
}
