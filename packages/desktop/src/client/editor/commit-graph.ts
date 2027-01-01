/**
 * S12「变更图谱」纯数据层：提交拓扑 → 泳道布局（不碰 DOM / 不碰 RPC，便于单测）。
 *
 * ## 泳道算法（指挥 2026-12-31 定稿，逐条照此实现）
 *
 * 维护 `activeLanes: (string | null)[]` —— 每条泳道在等哪个 commit hash；`null` = 空闲。
 * 对每个 commit（新 → 旧）：
 *   1. 找所有 `activeLanes[i] === commit.hash`：
 *      有 ⇒ `commit.lane` = 最小下标那条；无 ⇒ 取最小下标的 `null`（空闲），没有就 append；
 *   2. 记录**入边**：所有等待它的泳道 → `commit.lane`；
 *   3. 把所有 `activeLanes[i] === commit.hash` 置 `null`（合并点）；
 *   4. 处理 parents：
 *      - 第 1 个 ⇒ `activeLanes[commit.lane] = parents[0]`；
 *      - 第 2+ 个（合并）⇒ 已有泳道在等它（该 parent）就复用，否则取空闲，没有再 append；
 *      - 记录**出边**：`commit.lane` → 各 parent 的泳道；
 *   5. 记录 `{ lane, inLanes, outLanes, parentLanes, isMerge, isMergePoint }`。
 *
 * 另记 `throughLanes`（本行顶部已被占用、但不等待本提交的泳道）：这些泳道画贯穿
 * 整行（0→40）的竖线。算法本身不依赖它，只供渲染层画线。
 *
 * 几何（54px 图谱列）：节点普通 8×8（**半径 4**）、合并节点 9×9 描边 1.5
 * （`.pen` `Frmwy`）；线宽 2px；**泳道间距按指挥要求取窄口径 10px**（`.pen` 是 30px，
 * 但 54px 列要放得下最多 5 条泳道 ⇒ 10px/条）。超出 5 条压缩到第 5 条位置（截断）。
 *
 * @module corum-desktop/client/editor/commit-graph
 */

/** 一条提交的引用标记（与 host `gitCore/commitGraph` 同形）。 */
export interface GraphCommitRefs {
  branches: string[]
  remoteBranches: string[]
  tags: string[]
  isHead: boolean
}

/** `gitCore/commitGraph` 的提交条目。 */
export interface GraphCommit {
  hash: string
  shortHash: string
  parents: string[]
  subject: string
  author: string
  relativeDate: string
  refs: GraphCommitRefs
}

/** `gitCore/commitGraph` 的返回。 */
export interface CommitGraphData {
  isRepo: boolean
  headExists: boolean
  commits: GraphCommit[]
}

/** `gitCore/commitDetail` 的返回（S12 底部 detail 面板）。 */
export interface CommitDetail {
  success: boolean
  error?: string
  hash: string
  shortHash: string
  parents: string[]
  author: string
  date: string
  subject: string
  files: { status: string; path: string }[]
}

/** 泳道布局几何常量（54px 图谱列内）。 */
export const GRAPH_CELL_WIDTH = 54
export const GRAPH_ROW_HEIGHT = 40
/** 泳道间距（指挥口径 8–10px；取 10px，最多 5 条刚好放满 54px 列）。 */
export const LANE_SPACING = 10
/** 首条泳道节点中心 X（`.pen` 主线中心 12：x=8 + 宽 8 / 2）。 */
export const LANE_FIRST_CENTER_X = 12
/** 最多同时绘制 5 条泳道（超出压缩 / 截断到最后一格）。 */
export const MAX_LANES = 5
/** 普通节点半径（`.pen` 8×8）。 */
export const NODE_RADIUS = 4
/** 合并节点半径（`.pen` 9×9 描边 1.5）。 */
export const MERGE_NODE_RADIUS = 4.5

/** 某条泳道在 54px 列内的节点中心 X（超上限压到最后一格）。 */
export function laneCenterX(lane: number): number {
  const clamped = Math.max(0, Math.min(lane, MAX_LANES - 1))
  return LANE_FIRST_CENTER_X + clamped * LANE_SPACING
}

/** 一行提交的泳道布局记录（`{ lane, 入边, 出边, 是否合并点 }`）。 */
export interface GraphLaneRow {
  hash: string
  /** 本提交所在泳道（最小等待下标 / 最小空闲）。 */
  lane: number
  /** 完整父提交 hash（与 host 一致）。 */
  parents: string[]
  /** 入边：所有等待本提交的泳道（含本泳道）。 */
  inLanes: number[]
  /** 出边：各 parent 落到的泳道（与 `parents` 同下标）。 */
  outLanes: number[]
  /** 本行顶部被占用、但不等待本提交的泳道（贯穿整行的竖线）。 */
  throughLanes: number[]
  /** 是否合并提交（parents > 1）⇒ 节点用 `%` 那种可区分样式。 */
  isMerge: boolean
  /** 是否合并点（≥2 条泳道在本提交汇合）。 */
  isMergePoint: boolean
}

/** 整个图谱的泳道布局。 */
export interface CommitLaneLayout {
  rows: GraphLaneRow[]
  /** 历史里同时活跃过的最大泳道数（渲染上限取 `MAX_LANES`）。 */
  maxActiveLanes: number
}

/**
 * 按指挥规格计算泳道布局。
 * @param commits - 新 → 旧的提交列表（host `commitGraph` 已按 `--date-order` 保证子先于父）。
 */
export function computeCommitLanes(commits: readonly GraphCommit[]): CommitLaneLayout {
  const activeLanes: (string | null)[] = []
  const rows: GraphLaneRow[] = []
  let maxActiveLanes = 0
  for (const commit of commits) {
    // 步骤 1：找所有等待它的泳道；没有 ⇒ 最小下标空闲，没有空闲就 append。
    const waiting: number[] = []
    for (let i = 0; i < activeLanes.length; i++) {
      if (activeLanes[i] === commit.hash) waiting.push(i)
    }
    const throughLanes: number[] = []
    for (let i = 0; i < activeLanes.length; i++) {
      if (activeLanes[i] !== null && activeLanes[i] !== commit.hash) throughLanes.push(i)
    }
    let lane: number
    if (waiting.length > 0) {
      lane = waiting[0]!
    } else {
      const free = activeLanes.indexOf(null)
      if (free >= 0) {
        lane = free
      } else {
        lane = activeLanes.length
        activeLanes.push(null)
      }
    }
    // 步骤 2：入边 = 所有等待它的泳道（快照，后面会被清空）。
    const inLanes = [...waiting]
    // 步骤 3：所有等待它的泳道置 null（合并点）。
    for (const i of waiting) activeLanes[i] = null
    // 步骤 4：处理 parents（第 1 个必落本泳道；第 2+ 复用已有等待泳道，否则空闲，否则 append）。
    const outLanes: number[] = []
    for (let p = 0; p < commit.parents.length; p++) {
      const parent = commit.parents[p]!
      if (p === 0) {
        activeLanes[lane] = parent
        outLanes.push(lane)
        continue
      }
      const existing = activeLanes.indexOf(parent)
      if (existing >= 0) {
        outLanes.push(existing)
        continue
      }
      const free = activeLanes.indexOf(null)
      if (free >= 0) {
        activeLanes[free] = parent
        outLanes.push(free)
      } else {
        const appended = activeLanes.length
        activeLanes.push(parent)
        outLanes.push(appended)
      }
    }
    maxActiveLanes = Math.max(maxActiveLanes, activeLanes.length)
    // 步骤 5：记录一行布局。
    rows.push({
      hash: commit.hash,
      lane,
      parents: [...commit.parents],
      inLanes,
      outLanes,
      throughLanes,
      isMerge: commit.parents.length > 1,
      isMergePoint: inLanes.length > 1,
    })
  }
  return { rows, maxActiveLanes }
}

/** 过滤模式（filter-bar 三枚 chip）。 */
export type GraphFilterMode = 'all' | 'current' | 'tagged'

/**
 * 当前分支可达集合：从 `refs.isHead` 的提交起沿 parents 回溯全部祖先。
 * @param commits - 全量提交（新→旧）。
 */
export function reachableFromHead(commits: readonly GraphCommit[]): Set<string> {
  const byHash = new Map(commits.map(c => [c.hash, c]))
  const out = new Set<string>()
  const stack: string[] = []
  for (const commit of commits) {
    if (commit.refs.isHead) stack.push(commit.hash)
  }
  while (stack.length > 0) {
    const hash = stack.pop()!
    if (out.has(hash)) continue
    out.add(hash)
    const commit = byHash.get(hash)
    if (commit === undefined) continue
    for (const parent of commit.parents) {
      if (!out.has(parent)) stack.push(parent)
    }
  }
  return out
}

/**
 * 过滤提交（搜索 + 三枚 chip）：搜索匹配提交说明 / 作者 / hash（不区分大小写）。
 * @param commits - 全量提交。
 * @param mode - `all` 全部 / `current` 当前分支可达 / `tagged` 含标签。
 * @param term - 搜索词。
 */
export function filterGraphCommits(
  commits: readonly GraphCommit[],
  mode: GraphFilterMode,
  term: string,
): GraphCommit[] {
  const needle = term.trim().toLowerCase()
  const reachable = mode === 'current' ? reachableFromHead(commits) : null
  return commits.filter((commit) => {
    if (mode === 'tagged' && commit.refs.tags.length === 0) return false
    if (reachable !== null && !reachable.has(commit.hash)) return false
    if (needle === '') return true
    return commit.subject.toLowerCase().includes(needle)
      || commit.author.toLowerCase().includes(needle)
      || commit.hash.toLowerCase().includes(needle)
      || commit.shortHash.toLowerCase().includes(needle)
  })
}

/**
 * 当前分支排最前（`for-each-ref` 字母序会把当前分支排后面）。
 * @param branches - 分支名列表。
 * @param currentBranch - 当前分支名（`null` / 空串表示未知，仅按字典序）。
 */
export function sortCurrentFirst(branches: readonly string[], currentBranch: string | null): string[] {
  if (currentBranch === null || currentBranch === '') return [...branches].sort((a, b) => a.localeCompare(b))
  return [...branches].sort((a, b) => {
    const diff = Number(b === currentBranch) - Number(a === currentBranch)
    return diff !== 0 ? diff : a.localeCompare(b)
  })
}

/**
 * 一行提交里要显示的引用标签顺序（当前分支 → 其他本地分支 → 远程分支 → 标签）。
 * @param refs - 提交引用标记。
 * @param currentBranch - 当前分支名（用于 `sortCurrentFirst`）。
 */
export function orderedRefChips(
  refs: GraphCommitRefs,
  currentBranch: string | null,
): { kind: 'branch' | 'remote' | 'tag'; name: string; isCurrent: boolean }[] {
  const chips: { kind: 'branch' | 'remote' | 'tag'; name: string; isCurrent: boolean }[] = []
  for (const name of sortCurrentFirst(refs.branches, currentBranch)) {
    chips.push({ kind: 'branch', name, isCurrent: currentBranch !== null && name === currentBranch })
  }
  for (const name of [...refs.remoteBranches].sort((a, b) => a.localeCompare(b))) {
    chips.push({ kind: 'remote', name, isCurrent: false })
  }
  for (const name of [...refs.tags].sort((a, b) => a.localeCompare(b))) {
    chips.push({ kind: 'tag', name, isCurrent: false })
  }
  return chips
}

/** 标签名过长时的截断（`.pen` `archive/closed-plugins-…` 口径：保留前 20 字符 + …）。 */
export function truncateRefName(name: string, max = 20): string {
  return name.length > max ? `${name.slice(0, max)}…` : name
}
