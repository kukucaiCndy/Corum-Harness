/**
 * S15「Stash」的数据形状与纯函数（`编辑器.pen` `eQukx`）。
 *
 * 与 `blame.ts` / `commit-graph.ts` 同一分工：本文件只放类型与纯函数（可单测、不发请求）；
 * host 侧对应 `gitCore/stashList` / `stashPush` / `stashApply` / `stashPop` / `stashDrop`
 * （`@corum/corum-git-core` 第九阶段），前端 RPC 封装在 `git-status.ts`。
 *
 * 形状与 host `StashEntryResult` / `StashRestoreResult` 同口径：
 *   - 列表条目：`index`（0 起）/ `ref`（`stash@{N}`）/ `message` / `branch` /
 *     `relativeDate`（中文相对时间）/ `timestamp` / `files`（逐文件增删行数）；
 *   - 写结果：`success` + `error?` + `reason?` + 各动作标志位（`created` / `applied` /
 *     `conflict` / `retained` / `removed` / `dropped`）+ `conflictFiles[]`。
 *
 * @module corum-desktop/client/editor/stash
 */

/** 某条 Stash 里单个改动文件的增删行数（与 host `StashFileStat` 同形）。 */
export interface StashFileStat {
  path: string
  added: number
  deleted: number
  /** 二进制文件（numstat 为 `-`）⇒ `added` / `deleted` 为 0。 */
  binary: boolean
}

/** 一条 Stash（结构化）。 */
export interface StashEntry {
  index: number
  /** `stash@{N}`（列表顺序与 index 一致：0 最新）。 */
  ref: string
  /** 自定义说明（默认 WIP 保留原文）。 */
  message: string
  /** 做这条 stash 时的分支名（解析自 reflog subject；认不出为空串）。 */
  branch: string
  /** 中文相对时间（`刚刚` / `10 分钟前` / `昨天` …）。 */
  relativeDate: string
  /** 创建时间（epoch 秒）。 */
  timestamp: number
  /** 改动文件（`git stash show --numstat`；二进制 `binary:true`）。 */
  files: StashFileStat[]
}

/** `gitCore/stashList` 的返回（只读）。 */
export interface StashListData {
  success: boolean
  error?: string
  isRepo: boolean
  headExists: boolean
  stashes: StashEntry[]
}

/** `gitCore/stashPush|stashApply|stashPop|stashDrop` 的统一返回形状。 */
export interface StashWriteResult {
  success: boolean
  error?: string
  reason?: string
  /** push：是否真的新建了条目（`no-changes` 时 false）。 */
  created?: boolean
  /** 目标 ref（apply / pop / drop）。 */
  ref?: string
  /** drop：条目是否已删除（删后校验通过才 true）。 */
  dropped?: boolean
  /** apply / pop：是否发生冲突（冲突现场留在工作区，条目保留）。 */
  conflict?: boolean
  /** apply / pop：是否成功应用到工作区（冲突时 false）。 */
  applied?: boolean
  /** apply / pop：条目是否仍在列表（冲突后 pop 仍保留 ⇒ true）。 */
  retained?: boolean
  /** pop：条目是否已从列表移除。 */
  removed?: boolean
  /** 冲突文件（`git ls-files --unmerged` 的路径）。 */
  conflictFiles?: string[]
}

/** 空列表（读失败 / 非仓库时的降级形状，不画假条目）。 */
export const EMPTY_STASH_LIST: StashListData = {
  success: false,
  isRepo: false,
  headExists: false,
  stashes: [],
}

/**
 * 一条 Stash 的 meta 文案（稿面 `IjkEh` 口径：`main · stash@{0} · 2 个改动 · 10 分钟前`）。
 *
 * 分支缺失写「未知分支」；相对时间缺失省略该段（不出现多余分隔符）。
 * @param entry - Stash 条目。
 */
export function stashMetaText(entry: StashEntry): string {
  const branch = entry.branch === '' ? '未知分支' : entry.branch
  const parts: string[] = [branch, entry.ref, `${entry.files.length} 个改动`]
  if (entry.relativeDate !== '') parts.push(entry.relativeDate)
  return parts.join(' · ')
}

/**
 * 头部 chip 的数量文案（稿面 `ZjJT8`：`2 条 stash`）。
 * @param count - 条目数。
 */
export function stashCountText(count: number): string {
  return `${count} 条 stash`
}

/**
 * 单个改动文件的统计文案（稿面 `EI48G`：`+14 −3`；二进制文件给「二进制」而不是假 `+0 −0`）。
 * @param file - 文件增删行数。
 */
export function stashFileStatText(file: StashFileStat): string {
  if (file.binary) return '二进制'
  return `+${file.added} −${file.deleted}`
}

/**
 * 工具栏 info 文案（稿面 `heXtN`：`工作区有 2 个未暂存改动`）。
 * @param unstagedCount - 当前工作区未暂存改动数（来自 `panelStatus.unstagedCount`）。
 */
export function stashToolbarInfo(unstagedCount: number): string {
  return `工作区有 ${unstagedCount} 个未暂存改动`
}
