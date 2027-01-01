/** 项目身份用于编辑现场和 Monaco model，Windows 路径不区分大小写。 */
export function projectKey(root: string): string {
  const path = root.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
  return /^[a-z]:/i.test(path) || path.startsWith('//') ? path.toLowerCase() : path
}

export interface WorkspaceSnapshot {
  root: string | null
  rootName: string | null
  status: 'empty' | 'loading' | 'ready' | 'error'
  error?: string
  /** 是否为用户手动「打开文件夹…」覆盖会话根（true 时 syncRoot 不随会话事件冲掉）。 */
  manualOverride: boolean
}

export interface WorkspaceSource {
  get(): WorkspaceSnapshot
  subscribe(listener: () => void): () => void
  select(root: string | null, force?: boolean): void
  whenReady(): Promise<void>
}

/**
 * 带「手动选目录覆盖会话根」能力的编辑器根源（desktop client index.ts 的 syncRoot 使用）：
 * - 外部（用户点「打开文件夹…」）调 `select(path)` = 手动选择，记录覆盖根；
 * - `index.ts` 的 `syncRoot` 只调 `syncSessionRoot(sessionRoot)` = 会话根同步，有覆盖时忽略；
 * - 清除覆盖用 `clearManualOverride()`（配合 index.ts 注入的 `clearManualWorkspaceOverride` 立即重同步）。
 */
export interface ManualWorkspaceSource extends WorkspaceSource {
  /** 清除手动覆盖标记（下一次 syncSessionRoot 立即恢复跟随会话）。 */
  clearManualOverride(): void
  /** 会话根同步入口：存在手动覆盖时忽略会话根；无覆盖时按会话根 select 并返回实际目标根。 */
  syncSessionRoot(sessionRoot: string | null, force?: boolean): string | null
}

/** setRoot 必须串行：较早的慢请求不能在用户切换后把 host 根目录改回去。 */
function createWorkspaceSourceImpl(
  setRoot: (root: string) => Promise<{ ok: boolean; error?: { message?: string } }>,
  trackManual: boolean,
): ManualWorkspaceSource {
  let manualRoot: string | null = null
  let snapshot: WorkspaceSnapshot = { root: null, rootName: null, status: 'empty', manualOverride: false }
  let revision = 0
  let pending = Promise.resolve()
  const listeners = new Set<() => void>()
  const publish = (next: Omit<WorkspaceSnapshot, 'manualOverride'>): void => {
    snapshot = { ...next, manualOverride: trackManual && manualRoot !== null }
    for (const listener of listeners) listener()
  }
  const selectImpl = (root: string | null, force = false): void => {
    if (!force && (root === null ? snapshot.root === null : snapshot.root !== null && projectKey(root) === projectKey(snapshot.root))
      && snapshot.status !== 'error') return
    const current = ++revision
    const next = { root, rootName: root?.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? null }
    if (root === null) { publish({ ...next, status: 'empty' }); return }
    publish({ ...next, status: 'loading' })
    pending = pending.then(async () => {
      if (current !== revision) return
      try {
        const result = await setRoot(root)
        if (!result.ok) throw new Error(result.error?.message ?? '无法切换项目')
        if (current === revision) publish({ ...next, status: 'ready' })
      } catch (error) {
        if (current === revision) publish({ ...next, status: 'error', error: String(error instanceof Error ? error.message : error) })
      }
    })
  }
  return {
    get: () => snapshot,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    select: (root, force = false) => {
      if (trackManual) manualRoot = root
      // 手动选定与当前相同的根：selectImpl 可能因无 force 早退，仍需确保 manualOverride 已发布。
      if (trackManual && root !== null && snapshot.root !== null && projectKey(root) === projectKey(snapshot.root) && !force) {
        publish(snapshot)
        return
      }
      selectImpl(root, force)
    },
    clearManualOverride: () => {
      if (manualRoot === null) return
      manualRoot = null
      publish(snapshot)
    },
    syncSessionRoot: (sessionRoot, force = false) => {
      if (trackManual && manualRoot !== null) return manualRoot
      selectImpl(sessionRoot, force)
      return sessionRoot
    },
    whenReady: async () => {
      const task = pending
      await task
      if (task !== pending) throw new Error('项目已切换，请重新打开文件')
      if (snapshot.status !== 'ready') throw new Error(snapshot.error ?? '当前没有就绪的项目')
    },
  }
}

export function createWorkspaceSource(
  setRoot: (root: string) => Promise<{ ok: boolean; error?: { message?: string } }>,
): WorkspaceSource {
  return createWorkspaceSourceImpl(setRoot, false)
}

export function createManualWorkspaceSource(
  setRoot: (root: string) => Promise<{ ok: boolean; error?: { message?: string } }>,
): ManualWorkspaceSource {
  return createWorkspaceSourceImpl(setRoot, true)
}
