/**
 * 编辑器 / 资源管理器的 git 状态只读投影（`gitCore` host Remote RPC）。
 *
 * 端点（`@corum/corum-git-core` `gitCore` 服务）：
 * - `gitCore/panelStatus { path }` → `{ branch, ahead, behind, upstream, isRepo }`
 * - `gitCore/listChanges { path }` → `{ files: [{ path, status, added, deleted }] }`
 *
 * 调用方式：页面自身在 authenticatedUrl origin 上，`fetch('/api/gitCore/<method>')`
 * 自动携带 cookie/token（与官方 `connection.rpc.call` 底层同一 HTTP 通道、同一
 * `client-request` 信封）。不用 module-level 可变缓存——每次调用直接发请求，
 * 由各消费组件自己的 effect 拉取（红线 1）。
 */

import type { CommitGraphData, CommitDetail, GraphCommit } from './commit-graph.ts'
import type { BlameLine, FileBlame } from './blame.ts'
import { EMPTY_STASH_LIST, type StashEntry, type StashFileStat, type StashListData, type StashWriteResult } from './stash.ts'
import {
  EMPTY_CONFLICT_STATUS,
  type ConflictAbortResult,
  type ConflictFileEntry,
  type ConflictFinishResult,
  type ConflictResolveKind,
  type ConflictResolveResult,
  type ConflictSideContent,
  type ConflictStatusData,
  type ConflictMarkerBlock,
} from './merge-conflict.ts'

export interface GitStatusSummary {
  branch: string | null
  /** 全部未提交变更文件数（含未跟踪）。 */
  changeCount: number
  /** 状态含 `?`（未跟踪新增）的文件数。 */
  addedFileCount: number
  /** 相对路径（posix `/` 分隔、无前导 `/`）→ 徽标字母（`'M'` / `'A'` 等）。 */
  badgesByPath: Readonly<Record<string, string>>
}

interface RpcEnvelope<T> {
  ok?: boolean
  value?: T
}

interface PanelStatusValue {
  branch?: string
  isRepo?: boolean
  ahead?: number
  behind?: number
  upstream?: string | null
  stagedCount?: number
  unstagedCount?: number
  headExists?: boolean
}

interface ChangeFileEntry {
  path?: string
  status?: string
  staged?: string
  unstaged?: string
  added?: number
  deleted?: number
}

interface ListChangesValue {
  files?: ChangeFileEntry[]
}

interface RecentLogValue {
  commits?: { hash?: string; subject?: string; author?: string; relativeDate?: string }[]
}

async function callGitCore<T>(method: string, args: Record<string, unknown>): Promise<T | null> {
  try {
    const rpcId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
    const endpoint = `gitCore/${method}`
    const res = await fetch(`/api/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } }),
    })
    if (!res.ok) return null
    const body = (await res.json()) as { result?: RpcEnvelope<T> }
    const result = body.result
    if (result === undefined || result.ok !== true || result.value === undefined) return null
    return result.value
  } catch {
    return null
  }
}

/** 拉取工作区 git 摘要；非 git 仓库或 RPC 不可达返回 null（调用方如实降级，不显示假分支）。 */
export async function fetchGitStatusSummary(projectRoot: string): Promise<GitStatusSummary | null> {
  const status = await callGitCore<PanelStatusValue>('panelStatus', { path: projectRoot })
  if (status === null || status.isRepo !== true) return null
  const changes = await callGitCore<ListChangesValue>('listChanges', { path: projectRoot })
  const files = changes?.files ?? []
  const badgesByPath: Record<string, string> = {}
  let addedFileCount = 0
  for (const f of files) {
    const raw = (f.status ?? '').trim()
    const code = raw.startsWith('?') ? 'A' : raw.startsWith('A') ? 'A' : raw.startsWith('D') ? 'D' : 'M'
    if (code === 'A') addedFileCount += 1
    if (typeof f.path === 'string' && f.path !== '') {
      badgesByPath[f.path.replace(/\\/g, '/').replace(/^\/+/, '')] = code
    }
  }
  const branch = typeof status.branch === 'string' && status.branch.trim() !== '' ? status.branch.trim() : null
  return { branch, changeCount: files.length, addedFileCount, badgesByPath }
}

/** 把 gitCore 的相对路径（无前导斜杠）与编辑器树内相对路径（带前导 `/`）对齐查徽标。 */
export function gitBadgeForTreePath(summary: GitStatusSummary | null, treePath: string): string | null {
  if (summary === null) return null
  return summary.badgesByPath[treePath.replace(/^\/+/, '')] ?? null
}

// ── S8 源代码管理只读骨架的数据门面（`gitCore` 只读 RPC 投影）─────────────────

/** S8 屏需要的只读数据（与 `SourceControlViewProps` 对应，不含 `onBack` 回调）。 */
export interface SourceControlData {
  isRepo: boolean | null
  branch: string | null
  ahead: number
  behind: number
  stagedCount: number
  unstagedCount: number
  /** HEAD 是否已诞生（空仓库 = false；此时 `unstageFiles` / `discardChanges` 在 host 侧会失败）。 */
  headExists: boolean
  /** `listChanges` 原始文件列表（已按 `XY` 两列带出 `staged` / `unstaged`，由 `partitionChanges` 分区）。 */
  files: import('./source-control-model.ts').RawChangeFile[]
  commits: import('./source-control-model.ts').ScmCommitEntry[]
}

/**
 * 拉取 S8 屏的只读数据：`panelStatus` + `listChanges` + `recentLog(20)`。
 *
 * 三条 RPC 并行发（同 prefetch 一次往返）；任一条失败按空值降级（不画假数据）。
 * 非仓库时只返回 `{ isRepo: false, …空 }`，不追加 listChanges/recentLog。
 * @param projectRoot - 工作区根。
 */
export async function fetchSourceControlData(projectRoot: string): Promise<SourceControlData> {
  const empty: SourceControlData = { isRepo: null, branch: null, ahead: 0, behind: 0, stagedCount: 0, unstagedCount: 0, headExists: false, files: [], commits: [] }
  const status = await callGitCore<PanelStatusValue>('panelStatus', { path: projectRoot })
  if (status === null) return empty
  const isRepo = status.isRepo === true
  const branch = typeof status.branch === 'string' && status.branch.trim() !== '' ? status.branch.trim() : null
  if (!isRepo) return { ...empty, isRepo: false, branch }
  // 旧宿主（没有 headExists 字段）按「有 HEAD」处理，避免把正常仓库的按钮全禁掉。
  const headExists = status.headExists !== false
  const [changes, log] = await Promise.all([
    callGitCore<ListChangesValue>('listChanges', { path: projectRoot }),
    callGitCore<RecentLogValue>('recentLog', { path: projectRoot, count: 20 }),
  ])
  const files = (changes?.files ?? [])
    .filter((f): f is ChangeFileEntry & { path: string } => typeof f.path === 'string' && f.path !== '')
    .map(f => ({ path: f.path, status: f.status ?? '', ...(f.staged === undefined ? {} : { staged: f.staged }), ...(f.unstaged === undefined ? {} : { unstaged: f.unstaged }), added: f.added ?? 0, deleted: f.deleted ?? 0 }))
  const commits = (log?.commits ?? [])
    .filter(c => typeof c.hash === 'string')
    .map(c => ({ hash: c.hash ?? '', subject: c.subject ?? '', author: c.author ?? '', relativeDate: c.relativeDate ?? '' }))
  return {
    isRepo: true,
    branch,
    ahead: typeof status.ahead === 'number' ? status.ahead : 0,
    behind: typeof status.behind === 'number' ? status.behind : 0,
    stagedCount: typeof status.stagedCount === 'number' ? status.stagedCount : 0,
    unstagedCount: typeof status.unstagedCount === 'number' ? status.unstagedCount : 0,
    headExists,
    files,
    commits,
  }
}

// ── 源代码管理写接口 RPC（`gitCore` 的 stageFiles / unstageFiles / commitStaged / discardChanges）──

/** 写 RPC 的统一返回：失败带 `error`（host 侧 `{ success:false, error }` 或传输层失败都给文案）。 */
export interface GitWriteResult {
  success: boolean
  error?: string
  commitHash?: string
}

/**
 * 调一个 `gitCore` 写方法，并把 host 的 `{ success:false, error }` 与传输层失败
 * 统一成 `{ success:false, error }`（不抛错，调用方一律走 `if (!result.success)`）。
 *
 * 注意：callGitCore 把「非 ok 信封」「value undefined」都降级成 null，会把
 * `{ success:false, error }` 这一**正常返回的结果**吃掉 —— 写接口必须能拿到它，
 * 故单独走这条带错误直读的通道。
 *
 * 第四阶段（fetch / pull / push）的返回形状多了 `conflict` / `pushed` 等字段：
 * 那条通道共用本函数，传 `empty` 作传输层失败时的兜底形状、`errorFallback` 作
 * host 给不出错误文案时的兜底文案（不传则保持原 `{ success:false, error }` 行为）。
 * @param method - gitCore 方法名。
 * @param args - 方法参数。
 * @param empty - 传输层失败 / 响应缺字段时的返回值（含 `success:false`）；缺省仅 `{ success:false }`。
 * @param errorFallback - host 给不出错误文案时的兜底；缺省 `'操作失败'`。
 */
async function callGitCoreWrite<T extends { success: boolean; error?: string } = GitWriteResult>(
  method: string,
  args: Record<string, unknown>,
  empty?: T,
  errorFallback = '操作失败',
): Promise<T | GitWriteResult> {
  const failed = (error: string): T | GitWriteResult =>
    empty !== undefined ? { ...empty, success: false, error } : { success: false, error }
  try {
    const rpcId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
    const endpoint = `gitCore/${method}`
    const res = await fetch(`/api/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } }),
    })
    if (!res.ok) return failed(`请求失败（HTTP ${res.status}）`)
    const body = (await res.json()) as { result?: { ok?: boolean; value?: T; error?: { message?: string } | string } }
    const result = body.result
    if (result === undefined) return failed('响应缺少 result')
    if (result.ok !== true) {
      const err = result.error
      return failed(typeof err === 'string' ? err : (err?.message ?? errorFallback))
    }
    const value = result.value
    if (value === undefined) return failed('响应缺少 value')
    return value
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error))
  }
}

/** 文件级暂存（`git add <paths>`）。 */
export async function stageGitFiles(projectRoot: string, files: string[]): Promise<GitWriteResult> {
  return await callGitCoreWrite('stageFiles', { path: projectRoot, files })
}

/** 文件级取消暂存（`git restore --staged`；空仓库走 `git rm --cached`）。 */
export async function unstageGitFiles(projectRoot: string, files: string[]): Promise<GitWriteResult> {
  return await callGitCoreWrite('unstageFiles', { path: projectRoot, files })
}

/** 提交已暂存内容（`git commit -m`，不带 `--only`、不自动 add）。 */
export async function commitStagedChanges(projectRoot: string, message: string): Promise<GitWriteResult> {
  return await callGitCoreWrite('commitStaged', { path: projectRoot, message })
}

/** 放弃工作区改动（仅已跟踪文件；未跟踪/空仓库会被 host 拒绝）。 */
export async function discardGitChanges(projectRoot: string, files: string[]): Promise<GitWriteResult> {
  return await callGitCoreWrite('discardChanges', { path: projectRoot, files })
}

// ── 逐行暂存（S14 `MG9kv`）RPC（`gitCore` 的 lineDiff / stageLines / unstageLines）──

/** 逐行暂存的一行（与 host `line-stage.ts` 的 `LineDiffLine` 同形）。 */
export interface LineDiffLine {
  type: ' ' | '-' | '+'
  text: string
  oldNo: number | null
  newNo: number | null
  noNewline: boolean
  /** 所属改动块 id（同块同行高亮 / 整块勾选用）。 */
  chunk: number
  /** 该块必须整块（含「文件末尾无换行」的改行块）。 */
  chunkAtomic: boolean
}

/** 一个 hunk（与 host `LineDiffHunk` 同形）。 */
export interface LineDiffHunk {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  suffix: string
  lines: LineDiffLine[]
}

/** `gitCore/lineDiff` 的返回（`success:false` 时带 `error`）。 */
export interface LineDiffResult {
  success: boolean
  error?: string
  hunks: LineDiffHunk[]
  untracked: boolean
  added: number
  deleted: number
}

/** 逐行暂存/取消暂存的行选区（与 host `LineSelection` 同形）。 */
export interface LineSelection {
  kind: 'add' | 'del'
  line: number
}

/**
 * 取单文件 diff 的结构化 hunk 列表（S14 用）。
 *
 * 收 `{ success:false, error }` 这一**正常返回**（同写接口）：`callGitCore` 会把
 * 非 ok 信封/缺 value 降级成 null，拿不到错误文案。
 * @param projectRoot - 工作区根。
 * @param file - 仓库内相对路径。
 * @param staged - `true` = 已暂存侧（HEAD→index）；`false` = 未暂存侧（index→工作区）。
 */
export async function fetchLineDiff(projectRoot: string, file: string, staged: boolean): Promise<LineDiffResult> {
  const empty: LineDiffResult = { success: false, error: '读取 diff 失败', hunks: [], untracked: false, added: 0, deleted: 0 }
  try {
    const rpcId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
    const endpoint = 'gitCore/lineDiff'
    const res = await fetch(`/api/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args: { path: projectRoot, file, staged } } }),
    })
    if (!res.ok) return { ...empty, error: `请求失败（HTTP ${res.status}）` }
    const body = (await res.json()) as { result?: { ok?: boolean; value?: LineDiffResult; error?: { message?: string } | string } }
    const result = body.result
    if (result === undefined) return { ...empty, error: '响应缺少 result' }
    if (result.ok !== true) {
      const err = result.error
      return { ...empty, error: typeof err === 'string' ? err : (err?.message ?? '读取 diff 失败') }
    }
    const value = result.value
    if (value === undefined) return { ...empty, error: '响应缺少 value' }
    return value
  } catch (error) {
    return { ...empty, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 逐行暂存（把选中的行加进 index）。 */
export async function stageGitLines(projectRoot: string, file: string, selection: LineSelection[]): Promise<GitWriteResult> {
  return await callGitCoreWrite('stageLines', { path: projectRoot, file, selection })
}

/** 逐行取消暂存（把选中的行从 index 撤掉）。 */
export async function unstageGitLines(projectRoot: string, file: string, selection: LineSelection[]): Promise<GitWriteResult> {
  return await callGitCoreWrite('unstageLines', { path: projectRoot, file, selection })
}

// ── 推送 / 拉取 / 抓取（第四阶段）RPC（`gitCore` 的 fetch / pull / push / aheadBehind）──

/** `gitCore/aheadBehind` 的返回（分支 chip 的 `↑N ↓M` 与是否有远程）。 */
export interface AheadBehindResult {
  isRepo: boolean
  branch: string
  ahead: number
  behind: number
  upstream: string | null
  headExists: boolean
  hasRemote: boolean
}

/** `gitCore/fetch` 的返回。 */
export interface FetchResult {
  success: boolean
  error?: string
  reason?: string
  hasRemote: boolean
  summary: string
}

/** `gitCore/pull` 的返回（冲突时 `conflict:true` + `conflictFiles`，**冲突现场保留**待合并冲突屏处理）。 */
export interface PullResult {
  success: boolean
  error?: string
  reason?: string
  conflict: boolean
  /** ⚠️ 第十阶段起恒为 `false`（不再自动中止合并）；保留字段以兼容既有调用方。 */
  aborted: boolean
  /** 冲突文件列表（`git ls-files --unmerged`）。 */
  conflictFiles?: string[]
  /** 冲突后仓库是否处于合并中（`MERGE_HEAD` 存在）。 */
  mergeInProgress?: boolean
  previousHead: string
  head: string
}

/** `gitCore/push` 的返回（永不强推；非快进 / 无上游 / 无凭据都给明确错误）。 */
export interface PushResult {
  success: boolean
  error?: string
  reason?: string
  pushed: boolean
}

/**
 * 读当前分支相对上游的 `↑N ↓M`（分支 chip 显示用；只读，无副作用）。
 * @param projectRoot - 工作区根。
 */
export async function fetchAheadBehind(projectRoot: string): Promise<AheadBehindResult> {
  const empty: AheadBehindResult = { isRepo: false, branch: '', ahead: 0, behind: 0, upstream: null, headExists: false, hasRemote: false }
  try {
    const rpcId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
    const endpoint = 'gitCore/aheadBehind'
    const res = await fetch(`/api/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args: { path: projectRoot } } }),
    })
    if (!res.ok) return empty
    const body = (await res.json()) as { result?: { ok?: boolean; value?: AheadBehindResult } }
    const result = body.result
    if (result === undefined || result.ok !== true || result.value === undefined) return empty
    const value = result.value
    // 旧宿主 / 桩若没有 isRepo 字段（形状不对）⇒ 按空值降级，不产出 NaN/undefined 读数。
    if (typeof value.isRepo !== 'boolean') return empty
    return {
      isRepo: value.isRepo,
      branch: typeof value.branch === 'string' ? value.branch : '',
      ahead: typeof value.ahead === 'number' && Number.isFinite(value.ahead) ? value.ahead : 0,
      behind: typeof value.behind === 'number' && Number.isFinite(value.behind) ? value.behind : 0,
      upstream: typeof value.upstream === 'string' && value.upstream !== '' ? value.upstream : null,
      headExists: value.headExists === true,
      hasRemote: value.hasRemote === true,
    }
  } catch {
    return empty
  }
}

/** `git fetch`（只拉远程引用，不动工作树）。 */
export async function fetchGitRemote(projectRoot: string): Promise<FetchResult> {
  return await callGitCoreWrite<FetchResult>(
    'fetch',
    { path: projectRoot },
    { success: false, hasRemote: false, summary: '' },
    '抓取失败',
  ) as FetchResult
}

/** `git pull --no-rebase`（冲突时**保留冲突现场**并返回 `conflict:true` + `conflictFiles`，由合并冲突屏接管）。 */
export async function pullGitRemote(projectRoot: string): Promise<PullResult> {
  return await callGitCoreWrite<PullResult>(
    'pull',
    { path: projectRoot },
    { success: false, conflict: false, aborted: false, conflictFiles: [], mergeInProgress: false, previousHead: '', head: '' },
    '拉取失败',
  ) as PullResult
}

/** `git push`（永不强推）。 */
export async function pushGitRemote(projectRoot: string): Promise<PushResult> {
  return await callGitCoreWrite<PushResult>(
    'push',
    { path: projectRoot },
    { success: false, pushed: false },
    '推送失败',
  ) as PushResult
}

// ── 分支管理（第五阶段）RPC（`gitCore` 的 branchOverview / switchBranchSafe）──

/** `gitCore/branchOverview` 的本地分支条目。 */
export interface BranchOverviewLocal {
  name: string
  current: boolean
  shortHash: string
  lastCommitRelative: string
  upstream: string | null
  ahead: number
  behind: number
}

/** `gitCore/branchOverview` 的远程分支条目（`name` 形如 `origin/main`）。 */
export interface BranchOverviewRemote {
  name: string
  shortHash: string
  lastCommitRelative: string
}

/** `gitCore/branchOverview` 的返回（S13 分支屏只读数据面）。 */
export interface BranchOverview {
  isRepo: boolean
  headExists: boolean
  current: string
  upstream: string | null
  ahead: number
  behind: number
  local: BranchOverviewLocal[]
  remote: BranchOverviewRemote[]
}

/** `gitCore/switchBranchSafe` 的返回（`switched` 表示真的切过去了）。 */
export interface SwitchBranchResult {
  success: boolean
  error?: string
  reason?: string
  dirty?: { staged: string[]; unstaged: string[] }
  switched: boolean
}

/** 空的总览（非仓库 / 读失败时的降级形状，不画假分支）。 */
const EMPTY_BRANCH_OVERVIEW: BranchOverview = {
  isRepo: false,
  headExists: false,
  current: '',
  upstream: null,
  ahead: 0,
  behind: 0,
  local: [],
  remote: [],
}

/**
 * 拉分支总览（S13 分支屏）：当前分支 / 上游 / ↑↓ / 本地分支（含上游与增减）/ 远程分支。
 *
 * 只读、无副作用；非仓库或读不到 ⇒ 空形状（`isRepo:false`，不画假分支）。
 * @param projectRoot - 工作区根。
 */
export async function fetchBranchOverview(projectRoot: string): Promise<BranchOverview> {
  try {
    const rpcId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
    const endpoint = 'gitCore/branchOverview'
    const res = await fetch(`/api/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args: { path: projectRoot } } }),
    })
    if (!res.ok) return EMPTY_BRANCH_OVERVIEW
    const body = (await res.json()) as { result?: { ok?: boolean; value?: BranchOverview } }
    const result = body.result
    if (result === undefined || result.ok !== true || result.value === undefined) return EMPTY_BRANCH_OVERVIEW
    const value = result.value
    if (typeof value.isRepo !== 'boolean') return EMPTY_BRANCH_OVERVIEW
    const num = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) ? n : 0)
    return {
      isRepo: value.isRepo,
      headExists: value.headExists === true,
      current: typeof value.current === 'string' ? value.current : '',
      upstream: typeof value.upstream === 'string' && value.upstream !== '' ? value.upstream : null,
      ahead: num(value.ahead),
      behind: num(value.behind),
      local: Array.isArray(value.local)
        ? value.local.map(b => ({
          name: typeof b?.name === 'string' ? b.name : '',
          current: b?.current === true,
          shortHash: typeof b?.shortHash === 'string' ? b.shortHash : '',
          lastCommitRelative: typeof b?.lastCommitRelative === 'string' ? b.lastCommitRelative : '',
          upstream: typeof b?.upstream === 'string' && b.upstream !== '' ? b.upstream : null,
          ahead: num(b?.ahead),
          behind: num(b?.behind),
        })).filter(b => b.name !== '')
        : [],
      remote: Array.isArray(value.remote)
        ? value.remote.map(b => ({
          name: typeof b?.name === 'string' ? b.name : '',
          shortHash: typeof b?.shortHash === 'string' ? b.shortHash : '',
          lastCommitRelative: typeof b?.lastCommitRelative === 'string' ? b.lastCommitRelative : '',
        })).filter(b => b.name !== '')
        : [],
    }
  } catch {
    return EMPTY_BRANCH_OVERVIEW
  }
}

/**
 * 切换分支（S13 分支屏）：走 host 的 `switchBranchSafe`（带**未提交改动保护** +
 * idle 门禁 + 分支名护栏；不自动 stash / 不丢弃 / 不强切）。
 *
 * 传输层失败也统一成 `{ success:false, switched:false, error }`（不静默）。
 * @param projectRoot - 工作区根。
 * @param branch - 目标分支名（远程分支为 `origin/main` 形状的短名）。
 * @param remote - `true` = 按远程跟踪分支检出（host 走 `git switch --track`）。
 */
export async function switchGitBranch(projectRoot: string, branch: string, remote: boolean): Promise<SwitchBranchResult> {
  const failed: SwitchBranchResult = { success: false, switched: false }
  const result = await callGitCoreWrite<SwitchBranchResult>(
    'switchBranchSafe',
    { path: projectRoot, branch, remote },
    failed,
    '切换分支失败',
  ) as SwitchBranchResult
  return {
    success: result.success === true,
    switched: result.switched === true,
    ...(result.error === undefined ? {} : { error: result.error }),
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    ...(result.dirty === undefined ? {} : { dirty: result.dirty }),
  }
}

// ── 变更图谱（S12 `Frmwy`）RPC（`gitCore` 的 commitGraph / commitDetail，只读）──

/** 空图谱（非仓库 / 读失败时的降级形状，不画假图）。 */
const EMPTY_COMMIT_GRAPH: CommitGraphData = { isRepo: false, headExists: false, commits: [] }

/**
 * 拉变更图谱（S12）：全部提交拓扑（完整 parents）+ 引用标记。
 *
 * 只读、无副作用；非仓库或读不到 ⇒ 空形状（`isRepo:false`，不画假图）。
 * 返回前对字段逐项归一（缺字段的旧宿主 / 桩不会产出 undefined / NaN）。
 * @param projectRoot - 工作区根。
 */
export async function fetchCommitGraph(projectRoot: string): Promise<CommitGraphData> {
  try {
    const rpcId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
    const endpoint = 'gitCore/commitGraph'
    const res = await fetch(`/api/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args: { path: projectRoot } } }),
    })
    if (!res.ok) return EMPTY_COMMIT_GRAPH
    const body = (await res.json()) as { result?: { ok?: boolean; value?: CommitGraphData } }
    const result = body.result
    if (result === undefined || result.ok !== true || result.value === undefined) return EMPTY_COMMIT_GRAPH
    const value = result.value
    if (typeof value.isRepo !== 'boolean') return EMPTY_COMMIT_GRAPH
    const strList = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : []
    const commits: GraphCommit[] = Array.isArray(value.commits)
      ? value.commits
        .filter((c): c is GraphCommit => c !== null && typeof c === 'object' && typeof c.hash === 'string' && c.hash !== '')
        .map(c => ({
          hash: c.hash,
          shortHash: typeof c.shortHash === 'string' ? c.shortHash : '',
          parents: strList(c.parents),
          subject: typeof c.subject === 'string' ? c.subject : '',
          author: typeof c.author === 'string' ? c.author : '',
          relativeDate: typeof c.relativeDate === 'string' ? c.relativeDate : '',
          refs: {
            branches: strList(c.refs?.branches),
            remoteBranches: strList(c.refs?.remoteBranches),
            tags: strList(c.refs?.tags),
            isHead: c.refs?.isHead === true,
          },
        }))
      : []
    return { isRepo: value.isRepo, headExists: value.headExists === true, commits }
  } catch {
    return EMPTY_COMMIT_GRAPH
  }
}

/** 空提交详情（读失败 / 非法 hash 时的降级形状）。 */
const EMPTY_COMMIT_DETAIL: CommitDetail = {
  success: false,
  hash: '',
  shortHash: '',
  parents: [],
  author: '',
  date: '',
  subject: '',
  files: [],
}

/**
 * 拉单条提交详情（S12 底部 detail 面板）：元信息 + 文件列表。
 *
 * 收 `{ success:false, error }` 这一正常返回（同写接口通道），失败带明确错误文案。
 * @param projectRoot - 工作区根。
 * @param hash - 提交 hash（完整或前缀）。
 */
export async function fetchCommitDetail(projectRoot: string, hash: string): Promise<CommitDetail> {
  try {
    const rpcId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
    const endpoint = 'gitCore/commitDetail'
    const res = await fetch(`/api/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args: { path: projectRoot, hash } } }),
    })
    if (!res.ok) return { ...EMPTY_COMMIT_DETAIL, error: `请求失败（HTTP ${res.status}）` }
    const body = (await res.json()) as { result?: { ok?: boolean; value?: CommitDetail; error?: { message?: string } | string } }
    const result = body.result
    if (result === undefined) return { ...EMPTY_COMMIT_DETAIL, error: '响应缺少 result' }
    if (result.ok !== true) {
      const err = result.error
      return { ...EMPTY_COMMIT_DETAIL, error: typeof err === 'string' ? err : (err?.message ?? '读取提交详情失败') }
    }
    const value = result.value
    if (value === undefined) return { ...EMPTY_COMMIT_DETAIL, error: '响应缺少 value' }
    return {
      success: value.success === true,
      ...(value.error === undefined ? {} : { error: value.error }),
      hash: typeof value.hash === 'string' ? value.hash : '',
      shortHash: typeof value.shortHash === 'string' ? value.shortHash : '',
      parents: Array.isArray(value.parents) ? value.parents.filter((p): p is string => typeof p === 'string' && p !== '') : [],
      author: typeof value.author === 'string' ? value.author : '',
      date: typeof value.date === 'string' ? value.date : '',
      subject: typeof value.subject === 'string' ? value.subject : '',
      files: Array.isArray(value.files)
        ? value.files
          .filter((f): f is { status: string; path: string } => f !== null && typeof f === 'object' && typeof f.path === 'string' && f.path !== '')
          .map(f => ({ status: typeof f.status === 'string' ? f.status : '', path: f.path }))
        : [],
    }
  } catch (error) {
    return { ...EMPTY_COMMIT_DETAIL, error: error instanceof Error ? error.message : String(error) }
  }
}

// ── 提交 Diff（S18 `Pt1ua` / `LUR7X`）RPC（`gitCore/commitFileDiff`，只读）──

/** `gitCore/commitFileDiff` 的返回：某提交某文件的改动前后内容。 */
export interface CommitFileDiff {
  success: boolean
  error?: string
  /** 提交完整 hash（host 归一后）。 */
  hash: string
  /** 仓库内相对路径（与入参一致）。 */
  file: string
  /** git 状态码（`M` / `A` / `D` / `R100` / `C100` …；与 `commitDetail.files[].status` 同口径）。 */
  status: string
  /** 改前内容（根提交 / 新增 ⇒ 空串；二进制 ⇒ 空串）。 */
  before: string
  /** 改后内容（删除 ⇒ 空串；二进制 ⇒ 空串）。 */
  after: string
  /** 二进制文件标记（`true` 时不给文本，前端只显示「二进制文件」）。 */
  binary: boolean
}

/** 空提交文件 diff（读失败 / 非法参数时的降级形状）。 */
const EMPTY_COMMIT_FILE_DIFF: CommitFileDiff = {
  success: false,
  hash: '',
  file: '',
  status: '',
  before: '',
  after: '',
  binary: false,
}

/**
 * 拉某提交某文件的改动前后内容（S18 提交 Diff 屏，只读）。
 *
 * 收 `{ success:false, error }` 这一正常返回（同写接口通道），失败带明确错误文案。
 * `before` / `after` 原样透传，**绝不 trim**（缩进与尾换行是 diff 的语义）。
 * @param projectRoot - 工作区根。
 * @param hash - 提交 hash（完整或前缀）。
 * @param file - 仓库内相对路径。
 */
export async function fetchCommitFileDiff(projectRoot: string, hash: string, file: string): Promise<CommitFileDiff> {
  try {
    const rpcId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
    const endpoint = 'gitCore/commitFileDiff'
    const res = await fetch(`/api/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args: { path: projectRoot, hash, file } } }),
    })
    if (!res.ok) return { ...EMPTY_COMMIT_FILE_DIFF, error: `请求失败（HTTP ${res.status}）` }
    const body = (await res.json()) as { result?: { ok?: boolean; value?: CommitFileDiff; error?: { message?: string } | string } }
    const result = body.result
    if (result === undefined) return { ...EMPTY_COMMIT_FILE_DIFF, error: '响应缺少 result' }
    if (result.ok !== true) {
      const err = result.error
      return { ...EMPTY_COMMIT_FILE_DIFF, file, error: typeof err === 'string' ? err : (err?.message ?? '读取提交 diff 失败') }
    }
    const value = result.value
    if (value === undefined) return { ...EMPTY_COMMIT_FILE_DIFF, file, error: '响应缺少 value' }
    return {
      success: value.success === true,
      ...(value.error === undefined ? {} : { error: value.error }),
      hash: typeof value.hash === 'string' ? value.hash : '',
      file: typeof value.file === 'string' && value.file !== '' ? value.file : file,
      status: typeof value.status === 'string' ? value.status : '',
      before: typeof value.before === 'string' ? value.before : '',
      after: typeof value.after === 'string' ? value.after : '',
      binary: value.binary === true,
    }
  } catch (error) {
    return { ...EMPTY_COMMIT_FILE_DIFF, file, error: error instanceof Error ? error.message : String(error) }
  }
}

// ── Blame（S16 `q0n0a`）RPC（`gitCore/fileBlame`，只读）────────────────────

/** 空 Blame（读失败 / 非法参数时的降级形状）。 */
const EMPTY_FILE_BLAME: FileBlame = {
  success: false,
  file: '',
  rev: '',
  binary: false,
  empty: false,
  lines: [],
}

/**
 * 拉某文件的逐行 Blame 归因（S16 Blame 屏，只读）。
 *
 * 收 `{ success:false, error }` 这一正常返回（同写接口通道），失败带明确错误文案
 * （二进制 / 文件不存在 / 未跟踪 / 超行数上限 / path 与 rev 护栏）。`rev` 缺省 =
 * 归因工作区（未提交行 `isUncommitted:true`）。
 * @param projectRoot - 工作区根。
 * @param file - 仓库内相对路径。
 * @param rev - 可选修订（`HEAD` / 4–64 位十六进制；缺省 = 工作区）。
 */
export async function fetchFileBlame(projectRoot: string, file: string, rev?: string): Promise<FileBlame> {
  try {
    const rpcId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
    const endpoint = 'gitCore/fileBlame'
    const args: Record<string, unknown> = rev === undefined
      ? { path: projectRoot, file }
      : { path: projectRoot, file, rev }
    const res = await fetch(`/api/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } }),
    })
    if (!res.ok) return { ...EMPTY_FILE_BLAME, file, error: `请求失败（HTTP ${res.status}）` }
    const body = (await res.json()) as { result?: { ok?: boolean; value?: FileBlame; error?: { message?: string } | string } }
    const result = body.result
    if (result === undefined) return { ...EMPTY_FILE_BLAME, file, error: '响应缺少 result' }
    if (result.ok !== true) {
      const err = result.error
      return { ...EMPTY_FILE_BLAME, file, error: typeof err === 'string' ? err : (err?.message ?? '读取 Blame 失败') }
    }
    const value = result.value
    if (value === undefined) return { ...EMPTY_FILE_BLAME, file, error: '响应缺少 value' }
    const rawLines = Array.isArray(value.lines) ? value.lines : []
    const lines: BlameLine[] = rawLines
      .filter((line): line is BlameLine => line !== null && typeof line === 'object' && typeof line.content === 'string')
      .map(line => ({
        lineNumber: typeof line.lineNumber === 'number' ? line.lineNumber : 0,
        hash: typeof line.hash === 'string' ? line.hash : '',
        shortHash: typeof line.shortHash === 'string' ? line.shortHash : '',
        author: typeof line.author === 'string' ? line.author : '',
        relativeDate: typeof line.relativeDate === 'string' ? line.relativeDate : '',
        timestamp: typeof line.timestamp === 'number' ? line.timestamp : 0,
        subject: typeof line.subject === 'string' ? line.subject : '',
        content: line.content,
        isUncommitted: line.isUncommitted === true,
      }))
    return {
      success: value.success === true,
      ...(value.error === undefined ? {} : { error: value.error }),
      file: typeof value.file === 'string' && value.file !== '' ? value.file : file,
      rev: typeof value.rev === 'string' ? value.rev : '',
      binary: value.binary === true,
      empty: value.empty === true,
      lines,
    }
  } catch (error) {
    return { ...EMPTY_FILE_BLAME, file, error: error instanceof Error ? error.message : String(error) }
  }
}

// ── Stash（S15 `eQukx`）RPC（`gitCore` 的 stashList / stashPush / stashApply / stashPop / stashDrop）──
//
// 只读的 `stashList` 与三个写接口同属第九阶段新增；stash ref 只接受 `stash@{N}`
// （host 侧 `isSafeStashRef` 二次校验，前端不拼任何危险参数）。`stashPop` 冲突时
// host **保留**条目并把冲突现场留在工作区（不自动丢弃），错误文案原样透传给视图。

/** 把 host 的 Stash 写返回归一化（缺字段的旧宿主 / 桩不会产出 undefined）。 */
function normalizeStashWrite(value: Partial<StashWriteResult>, ref?: string): StashWriteResult {
  const strList = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : []
  return {
    success: value.success === true,
    ...(typeof value.error === 'string' && value.error !== '' ? { error: value.error } : {}),
    ...(typeof value.reason === 'string' && value.reason !== '' ? { reason: value.reason } : {}),
    created: value.created === true,
    ref: typeof value.ref === 'string' && value.ref !== '' ? value.ref : (ref ?? ''),
    dropped: value.dropped === true,
    conflict: value.conflict === true,
    applied: value.applied === true,
    retained: value.retained === true,
    removed: value.removed === true,
    conflictFiles: strList(value.conflictFiles),
  }
}

/**
 * 拉取 Stash 列表（S15，只读）。
 *
 * 非仓库 / RPC 不可达 ⇒ 空形状（`isRepo:false`、`stashes:[]`，不画假条目）；
 * 字段逐项归一（旧宿主 / 桩缺字段不会产出 undefined / NaN）。
 * @param projectRoot - 工作区根。
 */
export async function fetchStashList(projectRoot: string): Promise<StashListData> {
  const value = await callGitCore<Partial<StashListData>>('stashList', { path: projectRoot })
  if (value === null || typeof value !== 'object') {
    return { ...EMPTY_STASH_LIST, error: '读取 Stash 列表失败' }
  }
  const num = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) ? n : 0)
  const stashes: StashEntry[] = Array.isArray(value.stashes)
    ? value.stashes
      .filter((s): s is StashEntry => s !== null && typeof s === 'object' && typeof s.ref === 'string' && s.ref !== '')
      .map(s => ({
        index: num(s.index),
        ref: s.ref,
        message: typeof s.message === 'string' ? s.message : '',
        branch: typeof s.branch === 'string' ? s.branch : '',
        relativeDate: typeof s.relativeDate === 'string' ? s.relativeDate : '',
        timestamp: num(s.timestamp),
        files: Array.isArray(s.files)
          ? s.files
            .filter((f): f is StashFileStat => f !== null && typeof f === 'object' && typeof f.path === 'string' && f.path !== '')
            .map(f => ({
              path: f.path,
              added: num(f.added),
              deleted: num(f.deleted),
              binary: f.binary === true,
            }))
          : [],
      }))
    : []
  return {
    success: value.success === true,
    ...(typeof value.error === 'string' && value.error !== '' ? { error: value.error } : {}),
    isRepo: value.isRepo === true,
    headExists: value.headExists === true,
    stashes,
  }
}

/**
 * 创建 Stash（`git stash push --message=<message>`；**不含未跟踪文件**）。
 * @param projectRoot - 工作区根。
 * @param message - 说明（空串 ⇒ host 用 git 默认 WIP 说明）。
 */
export async function pushGitStash(projectRoot: string, message: string): Promise<StashWriteResult> {
  const raw = await callGitCoreWrite<StashWriteResult>(
    'stashPush',
    { path: projectRoot, message },
    undefined,
    '创建 Stash 失败',
  )
  return normalizeStashWrite(raw as Partial<StashWriteResult>)
}

/** 应用 Stash（`git stash apply <ref>`；**条目保留**）。 */
export async function applyGitStash(projectRoot: string, ref: string): Promise<StashWriteResult> {
  const raw = await callGitCoreWrite<StashWriteResult>(
    'stashApply',
    { path: projectRoot, ref },
    { success: false, conflict: false, applied: false, retained: false, removed: false, ref, conflictFiles: [] },
    '应用 Stash 失败',
  )
  return normalizeStashWrite(raw as Partial<StashWriteResult>, ref)
}

/** 弹出 Stash（`git stash pop <ref>`；应用 + 删除条目；冲突时条目保留）。 */
export async function popGitStash(projectRoot: string, ref: string): Promise<StashWriteResult> {
  const raw = await callGitCoreWrite<StashWriteResult>(
    'stashPop',
    { path: projectRoot, ref },
    { success: false, conflict: false, applied: false, retained: false, removed: false, ref, conflictFiles: [] },
    '弹出 Stash 失败',
  )
  return normalizeStashWrite(raw as Partial<StashWriteResult>, ref)
}

/** 删除 Stash（`git stash drop <ref>`；**仅由 UI 二次确认后调用**，永久删除不可恢复）。 */
export async function dropGitStash(projectRoot: string, ref: string): Promise<StashWriteResult> {
  const raw = await callGitCoreWrite<StashWriteResult>(
    'stashDrop',
    { path: projectRoot, ref },
    { success: false, dropped: false, ref },
    '删除 Stash 失败',
  )
  return normalizeStashWrite(raw as Partial<StashWriteResult>, ref)
}

// ── 合并冲突（S17 `ndlfb`）RPC（`gitCore` 的 conflictStatus / resolveConflictFile / finishMerge / abortMerge）──
//
// 只读的 `conflictStatus` 与三个写接口（resolveConflictFile / finishMerge / abortMerge）
// 同属第十阶段（2026-12-31）。**前端不自动解决任何冲突**：`ours` / `theirs` / `manual`
// 三个解决方式都只在用户显式点选并二次确认后才发请求（二次确认在 `EditorColumn` 的
// 统一 `ConfirmDialog` 里）；`abortMerge` 同理必须二次确认。

/** 归一化冲突文件条目（旧宿主 / 桩缺字段不会产出 undefined）。 */
function normalizeConflictFile(value: unknown): ConflictFileEntry | null {
  if (value === null || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const path = typeof raw.path === 'string' ? raw.path : ''
  if (path === '') return null
  const num = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) ? n : 0)
  const side = (s: unknown): ConflictSideContent => {
    const obj = s !== null && typeof s === 'object' ? s as Record<string, unknown> : {}
    return { exists: obj.exists === true, text: typeof obj.text === 'string' ? obj.text : '' }
  }
  const markers: ConflictMarkerBlock[] = Array.isArray(raw.markers)
    ? raw.markers
      .filter((m): m is Record<string, unknown> => m !== null && typeof m === 'object')
      .map(m => ({ startLine: num(m.startLine), separatorLine: num(m.separatorLine), endLine: num(m.endLine) }))
    : []
  return {
    path,
    conflictCount: num(raw.conflictCount),
    binary: raw.binary === true,
    base: side(raw.base),
    ours: side(raw.ours),
    theirs: side(raw.theirs),
    worktree: typeof raw.worktree === 'string' ? raw.worktree : '',
    markers,
  }
}

/**
 * 读取合并冲突状态（S17，只读）。
 *
 * 非仓库 / RPC 不可达 / 旧宿主缺字段 ⇒ `mergeInProgress:false`、`files:[]` 的降级形状
 * （绝不因此自动打开冲突屏或画假冲突）；字段逐项归一。
 * @param projectRoot - 工作区根。
 */
export async function fetchConflictStatus(projectRoot: string): Promise<ConflictStatusData> {
  const value = await callGitCore<Partial<ConflictStatusData>>('conflictStatus', { path: projectRoot })
  if (value === null || typeof value !== 'object') {
    return { ...EMPTY_CONFLICT_STATUS, error: '读取冲突状态失败' }
  }
  const files = Array.isArray(value.files)
    ? value.files.map(normalizeConflictFile).filter((f): f is ConflictFileEntry => f !== null)
    : []
  return {
    success: value.success === true,
    ...(typeof value.error === 'string' && value.error !== '' ? { error: value.error } : {}),
    isRepo: value.isRepo === true,
    mergeInProgress: value.mergeInProgress === true,
    operation: typeof value.operation === 'string' && value.operation !== '' ? value.operation : null,
    branch: typeof value.branch === 'string' ? value.branch : '',
    upstream: typeof value.upstream === 'string' && value.upstream !== '' ? value.upstream : null,
    incoming: typeof value.incoming === 'string' ? value.incoming : '',
    mergeHead: typeof value.mergeHead === 'string' ? value.mergeHead : '',
    files,
  }
}

/**
 * 解决**单个**冲突文件（`ours` / `theirs` / `manual`）并 `git add` 标记已解决。
 *
 * ⚠️ **必须由 UI 二次确认后调用**（采用当前 / 采用传入会覆盖另一侧；手动编辑会覆盖两侧
 * 冲突标记）；host 侧逐文件处理、只动该文件，并把被覆盖的另一侧内容回传在 `discarded`。
 * @param projectRoot - 工作区根。
 * @param file - 冲突文件（仓库内相对路径）。
 * @param kind - `ours` / `theirs` / `manual`。
 * @param content - `manual` 时写入的内容（其余方式不传）。
 */
export async function resolveGitConflict(
  projectRoot: string,
  file: string,
  kind: ConflictResolveKind,
  content?: string,
): Promise<ConflictResolveResult> {
  const empty = { success: false, file, kind, resolved: false, deleted: false, remaining: 0, discarded: { side: null, text: '' } }
  const resolution: { kind: ConflictResolveKind; content?: string } = kind === 'manual' && typeof content === 'string'
    ? { kind, content }
    : { kind }
  const raw = await callGitCoreWrite<ConflictResolveResult>(
    'resolveConflictFile',
    { path: projectRoot, file, resolution },
    empty,
    '解决冲突失败',
  )
  const value = raw as Partial<ConflictResolveResult>
  return {
    success: value.success === true,
    ...(typeof value.error === 'string' && value.error !== '' ? { error: value.error } : {}),
    ...(typeof value.reason === 'string' && value.reason !== '' ? { reason: value.reason } : {}),
    file: typeof value.file === 'string' && value.file !== '' ? value.file : file,
    kind: typeof value.kind === 'string' && value.kind !== '' ? value.kind : kind,
    resolved: value.resolved === true,
    deleted: value.deleted === true,
    remaining: typeof value.remaining === 'number' && Number.isFinite(value.remaining) ? value.remaining : 0,
    discarded: value.discarded !== undefined && value.discarded !== null && typeof value.discarded === 'object'
      ? {
        side: value.discarded.side === 'ours' || value.discarded.side === 'theirs' ? value.discarded.side : null,
        text: typeof value.discarded.text === 'string' ? value.discarded.text : '',
      }
      : { side: null, text: '' },
  }
}

/**
 * 完成合并（所有冲突解决后 `git commit` 生成合并提交）。
 *
 * 有未解决的冲突文件时 host 会**提前拒绝**（`reason:'unresolved'` + `conflictFiles`），
 * 前端据此禁用按钮并给出原因，不靠 git commit 的报错。
 * @param projectRoot - 工作区根。
 * @param message - 可选合并提交信息（空 ⇒ 用 git 准备好的合并说明）。
 */
export async function finishGitMerge(projectRoot: string, message?: string): Promise<ConflictFinishResult> {
  const args: Record<string, unknown> = { path: projectRoot }
  if (typeof message === 'string' && message.trim() !== '') args.message = message.trim()
  const raw = await callGitCoreWrite<ConflictFinishResult>(
    'finishMerge',
    args,
    { success: false, conflictFiles: [] },
    '完成合并失败',
  )
  const value = raw as Partial<ConflictFinishResult>
  return {
    success: value.success === true,
    ...(typeof value.error === 'string' && value.error !== '' ? { error: value.error } : {}),
    ...(typeof value.reason === 'string' && value.reason !== '' ? { reason: value.reason } : {}),
    ...(typeof value.commitHash === 'string' && value.commitHash !== '' ? { commitHash: value.commitHash } : {}),
    conflictFiles: Array.isArray(value.conflictFiles) ? value.conflictFiles.filter((f): f is string => typeof f === 'string' && f !== '') : [],
  }
}

/**
 * 放弃合并（`git merge --abort`；**危险**：会丢弃已做的冲突解决工作）。
 *
 * ⚠️ **必须由 UI 二次确认后调用**（与 `dropGitStash` 同一形态）；host 侧固定
 * `git merge --abort`（无 `--force` / `-f` / `reset --hard`），并做「回到合并前」校验。
 * @param projectRoot - 工作区根。
 */
export async function abortGitMerge(projectRoot: string): Promise<ConflictAbortResult> {
  const raw = await callGitCoreWrite<ConflictAbortResult>(
    'abortMerge',
    { path: projectRoot },
    { success: false, aborted: false, restored: false, previousHead: '', head: '' },
    '放弃合并失败',
  )
  const value = raw as Partial<ConflictAbortResult>
  return {
    success: value.success === true,
    ...(typeof value.error === 'string' && value.error !== '' ? { error: value.error } : {}),
    ...(typeof value.reason === 'string' && value.reason !== '' ? { reason: value.reason } : {}),
    aborted: value.aborted === true,
    restored: value.restored === true,
    previousHead: typeof value.previousHead === 'string' ? value.previousHead : '',
    head: typeof value.head === 'string' ? value.head : '',
  }
}

