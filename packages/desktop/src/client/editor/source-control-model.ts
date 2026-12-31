/**
 * 编辑器 S8「源代码管理」只读骨架的纯数据模型（`w61It` 稿面 · 2026-12-31）。
 *
 * ## 为什么把「已暂存 / 未暂存」分区放在这里而不是组件里
 *
 * git status 的 `XY` 两列分别是「暂存区相对 HEAD」与「工作区相对 index」：
 * `MM` / `AM` 这类文件**两个分区都要列出来**，不能只按一个字符串归一边。
 * host 侧 `gitCore/listChanges` 现在逐条返回 `staged` / `unstaged` 两列；
 * 本模块只做无损分区与徽标映射，组件只负责画，便于单测直接覆盖四种组合。
 *
 * 本文件不碰网络、不碰 DOM（纯函数）。
 */

/** `gitCore/listChanges` 单条文件记录（host 新口径；`staged`/`unstaged` 可缺省以兼容旧宿主/夹具）。 */
export interface RawChangeFile {
  path: string
  status: string
  staged?: string
  unstaged?: string
  added?: number
  deleted?: number
}

/** 归一后的变更条目（两列状态都补齐成字符串，缺省为 `''`）。 */
export interface ScmChangeEntry {
  /** 相对路径（posix `/` 分隔）。 */
  path: string
  /** 原两字符状态码 trim 值（兼容旧徽标映射）。 */
  status: string
  /** 暂存区（index）相对 HEAD 的状态；`''` = 无暂存改动。 */
  staged: string
  /** 工作区相对 index 的状态；`''` = 无未暂存改动；未跟踪为 `'?'`。 */
  unstaged: string
  added: number
  deleted: number
}

/** 两个分区（同一文件两列都有改动时会同时出现在两侧）。 */
export interface ScmPartition {
  staged: ScmChangeEntry[]
  unstaged: ScmChangeEntry[]
}

/** 最近提交条目（与 `gitCore/recentLog` 同形）。 */
export interface ScmCommitEntry {
  hash: string
  subject: string
  author: string
  relativeDate: string
}

/** 徽标视觉分档：A/未跟踪 = 新增加（绿）、M = 修改（琥珀）、D/R/C = 删除类（红）、U = 冲突（红）。 */
export type ScmBadgeTone = 'add' | 'modify' | 'delete' | 'conflict'

/** 徽标：字母 + 分档。 */
export interface ScmBadge {
  letter: string
  tone: ScmBadgeTone
}

/** unmerged（合并冲突）两字状态码（与 host `porcelain.ts` 同口径）。 */
const UNMERGED_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])

/**
 * 取一条记录的两列状态。
 *
 * host 已返回 `staged` / `unstaged` 时原样使用；否则按旧 `status` 字段降级：
 * - `??` → 未跟踪，只在未暂存侧记 `'?'`；
 * - 两字符（`MM` / `AM` / ` M` / `M ` …）→ 按 `XY` 两列拆（unmerged 归未暂存 `'U'`）；
 * - 单字符（旧宿主 trim 后的 `'M'` / `'A'` …）→ 归未暂存侧（旧 UI 把所有改动列一起展示）。
 * @param file - `listChanges` 的一条文件记录。
 */
export function splitXY(file: RawChangeFile): { staged: string; unstaged: string } {
  if (typeof file.staged === 'string' && typeof file.unstaged === 'string') {
    return { staged: file.staged, unstaged: file.unstaged }
  }
  const status = file.status ?? ''
  if (status === '') return { staged: '', unstaged: '' }
  if (status === '??') return { staged: '', unstaged: '?' }
  if (status.length === 2) {
    if (UNMERGED_CODES.has(status)) return { staged: '', unstaged: 'U' }
    const x = status[0] ?? ' '
    const y = status[1] ?? ' '
    return { staged: x === ' ' || x === '?' ? '' : x, unstaged: y === ' ' ? '' : y }
  }
  const trimmed = status.trim()
  if (trimmed === '') return { staged: '', unstaged: '' }
  if (trimmed === '??') return { staged: '', unstaged: '?' }
  return { staged: '', unstaged: trimmed }
}

/**
 * 把 `listChanges` 的文件列表分到「已暂存」与「未暂存」两个分区。
 * @param files - host 返回的文件列表。
 */
export function partitionChanges(files: readonly RawChangeFile[]): ScmPartition {
  const staged: ScmChangeEntry[] = []
  const unstaged: ScmChangeEntry[] = []
  for (const file of files) {
    const { staged: stagedCode, unstaged: unstagedCode } = splitXY(file)
    const entry: ScmChangeEntry = {
      path: file.path,
      status: file.status ?? '',
      staged: stagedCode,
      unstaged: unstagedCode,
      added: Number(file.added) || 0,
      deleted: Number(file.deleted) || 0,
    }
    if (stagedCode !== '') staged.push(entry)
    if (unstagedCode !== '') unstaged.push(entry)
  }
  return { staged, unstaged }
}

/**
 * 把单列状态码映射成徽标（字母 + 颜色档）。
 * @param code - 该分区自己的那个状态字符（`A` / `M` / `D` / `R` / `C` / `?` / `U`）。
 */
export function badgeForCode(code: string): ScmBadge {
  switch (code) {
    case 'A':
    case '?':
      return { letter: 'A', tone: 'add' }
    case 'D':
      return { letter: 'D', tone: 'delete' }
    case 'R':
      return { letter: 'R', tone: 'modify' }
    case 'C':
      return { letter: 'C', tone: 'add' }
    case 'U':
      return { letter: 'U', tone: 'conflict' }
    case 'M':
    default:
      return { letter: 'M', tone: 'modify' }
  }
}

/** 把 posix 相对路径拆成「目录前缀（含尾 `/`）」与「文件名」。 */
export function splitPathParts(path: string): { dir: string; name: string } {
  const normalized = path.replace(/\\/g, '/')
  const index = normalized.lastIndexOf('/')
  if (index === -1) return { dir: '', name: normalized }
  return { dir: normalized.slice(0, index + 1), name: normalized.slice(index + 1) }
}

/** 逐行暂存的行选区键（与 host `line-stage.ts` 的 `lineKey` 同口径：`add:N` / `del:N`）。 */
export function lineKeyOf(selection: { kind: 'add' | 'del'; line: number }): string {
  return `${selection.kind}:${selection.line}`
}
