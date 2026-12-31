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
 * @param method - gitCore 方法名。
 * @param args - 方法参数。
 */
async function callGitCoreWrite(method: string, args: Record<string, unknown>): Promise<GitWriteResult> {
  try {
    const rpcId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
    const endpoint = `gitCore/${method}`
    const res = await fetch(`/api/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } }),
    })
    if (!res.ok) return { success: false, error: `请求失败（HTTP ${res.status}）` }
    const body = (await res.json()) as { result?: { ok?: boolean; value?: GitWriteResult; error?: { message?: string } | string } }
    const result = body.result
    if (result === undefined) return { success: false, error: '响应缺少 result' }
    if (result.ok !== true) {
      const err = result.error
      return { success: false, error: typeof err === 'string' ? err : (err?.message ?? '操作失败') }
    }
    const value = result.value
    if (value === undefined) return { success: false, error: '响应缺少 value' }
    return value
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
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
