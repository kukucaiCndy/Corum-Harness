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
  const empty: SourceControlData = { isRepo: null, branch: null, ahead: 0, behind: 0, stagedCount: 0, unstagedCount: 0, files: [], commits: [] }
  const status = await callGitCore<PanelStatusValue>('panelStatus', { path: projectRoot })
  if (status === null) return empty
  const isRepo = status.isRepo === true
  const branch = typeof status.branch === 'string' && status.branch.trim() !== '' ? status.branch.trim() : null
  if (!isRepo) return { ...empty, isRepo: false, branch }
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
    files,
    commits,
  }
}
