/**
 * S16「Blame」纯数据层：把逐行归因（`gitCore/fileBlame` 的 `lines`）按**连续同一提交**
 * 分组（与 `.pen` `q0n0a` 的 `blame · <hash>` 块结构一致：块与块之间是连续行段，不把
 * 同一提交的分散行合并成一个块）。
 *
 * 数据来源：host `gitCore/fileBlame` 返回的 `lines[]`（每行带 hash / author / timestamp
 * / relativeDate / subject / content / isUncommitted）。本模块不碰 DOM / 不碰 RPC，便于单测。
 *
 * @module corum-desktop/client/editor/blame
 */

/** 单行归因（与 host `fileBlame` 的 `lines[]` 同形）。 */
export interface BlameLine {
  lineNumber: number
  /** 该行最后修改的提交 hash；工作区未提交行是 40 个 0。 */
  hash: string
  shortHash: string
  author: string
  /** 中文相对时间（`3 分钟前` / `昨天` / `10-21`）。 */
  relativeDate: string
  /** 作者时间（epoch 秒）。 */
  timestamp: number
  /** 该提交的提交说明（`summary`）。 */
  subject: string
  content: string
  /** 工作区未提交的改动（git blame 标 40 个 0）。 */
  isUncommitted: boolean
}

/** `gitCore/fileBlame` 的返回（`success:false` 时带明确 `error`）。 */
export interface FileBlame {
  success: boolean
  error?: string
  /** 仓库内相对路径。 */
  file: string
  /** 归因修订（空串 = 工作区；`HEAD` / hash 前缀）。 */
  rev: string
  /** 二进制文件标记（`true` 时不给逐行内容）。 */
  binary: boolean
  /** 空文件标记（0 行）。 */
  empty: boolean
  lines: BlameLine[]
}

/** 一个连续行的提交块（`.pen` 的 `blame · <hash>` / `blame · 未提交`）。 */
export interface BlameCommitGroup {
  /** 提交 hash；未提交组的 hash 是 40 个 0（由 `isUncommitted` 区分）。 */
  hash: string
  shortHash: string
  author: string
  relativeDate: string
  subject: string
  isUncommitted: boolean
  /** 该块起始行号（1-based）。 */
  startLine: number
  /** 该块结束行号（1-based）。 */
  endLine: number
  lines: BlameLine[]
}

/**
 * 连续同提交的行聚合成分组块（相邻两行属于同一提交就并进同一块；提交切换就开新块）。
 *
 * 未提交行（40 个 0）之间也相邻合并成一个「未提交」块。块内字段取块首行（同一提交的
 * author / relativeDate / subject 本来就相同）。
 * @param lines - 逐行归因（按行号升序）。
 */
export function groupBlameLines(lines: readonly BlameLine[]): BlameCommitGroup[] {
  const groups: BlameCommitGroup[] = []
  for (const line of lines) {
    const last = groups[groups.length - 1]
    const sameCommit = last !== undefined
      && last.isUncommitted === line.isUncommitted
      && (line.isUncommitted || last.hash === line.hash)
    if (sameCommit && last !== undefined) {
      last.lines.push(line)
      last.endLine = line.lineNumber
      continue
    }
    groups.push({
      hash: line.hash,
      shortHash: line.shortHash,
      author: line.author,
      relativeDate: line.relativeDate,
      subject: line.subject,
      isUncommitted: line.isUncommitted,
      startLine: line.lineNumber,
      endLine: line.lineNumber,
      lines: [line],
    })
  }
  return groups
}

/**
 * 文件条右侧读数：`25 行 · 4 个提交`（与稿面 `svowk` 的 `meta` 同口径）。
 *
 * 提交数按**去重的已提交 hash** 计（未提交的工作区行不算「提交」）。
 * @param lines - 逐行归因。
 */
export function blameMetaText(lines: readonly BlameLine[]): string {
  const commits = new Set<string>()
  for (const line of lines) {
    if (!line.isUncommitted) commits.add(line.hash)
  }
  return `${String(lines.length)} 行 · ${String(commits.size)} 个提交`
}
