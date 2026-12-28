/**
 * 把 cordis 服务组装成设置中心的数据面 `SettingsFace`。
 *
 * ## 红线 3：本地能力接口收窄
 *
 * 本模块**不 import** 任何官方/desktop 实现包的类型（dsh 把 `@corum/*` 源码 inline
 * 进每个 bundle）。所有服务都以**本地窄接口**描述 + `ctx.get` 可选取——服务缺席
 * （公开构建没有账户包、celer 没挂 agent 插件）时字段为 undefined，组件按事实说明
 * 降级，**不让壳整棵 pending**。
 *
 * ## 为什么可选而不是 `inject`
 *
 * `inject` 是硬依赖：声明了 `notifications` / `fontPrefs` 之类在纯 web 或精简组合里
 * 缺席时整个 celer 壳会停在 pending（渲染端门禁要求零 pending ⇒ 壳挂不上）。
 * 故本模块只在 `apply` 里按**
 * `ctx.get('...')`**取，取不到就不给对应字段。
 *
 * @module @corum/corum-celer-ui/client/settings-face-assemble
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ArchivedRow, SessionsFace } from './settings-pages-d.tsx'
import type {
  MemoryFactFilter, MemoryFactView, ProjectOption,
  SettingsFace, SettingsOp, SettingsSnapshot, SettingsWriteResult,
  ShortcutCatalogRow, ShortcutConfigRow, ShortcutEditRow, ShortcutSaveRow,
} from './settings-face.ts'

/** 官方 `configForms.describe()` 的窄化面。 */
interface DescribeCapable {
  describe(): {
    getSnapshot(): SettingsSnapshot
    subscribe(listener: () => void): () => void
    ensure(): Promise<void>
    acceptView(view: unknown): void
  }
}

/** 官方 `remote.settings` 的窄化面。 */
interface RemoteSettingsCapable {
  settings?: {
    mutate?: (ns: string, ops: readonly SettingsOp[], revision?: number) => Promise<SettingsWriteResult & { value?: unknown }>
    openSettingsDocument?: () => Promise<{ opened: boolean }>
  }
}

/** desktop 的 `notifications` 服务窄化面。 */
interface NotificationsCapable {
  getPrefs(): { enabled: boolean; sound: boolean; dnd: boolean }
  setPrefs(patch: Partial<{ enabled: boolean; sound: boolean; dnd: boolean }>): void
  subscribePrefs(listener: () => void): () => void
}

/** desktop 的 `fontPrefs` 服务窄化面。 */
interface FontPrefsCapable {
  getPrefs(): {
    editor: { fontSize: number; fontFamily: string; lineHeight: number }
    terminal: { fontSize: number; fontFamily: string }
  }
  setPrefs(patch: {
    editor?: Partial<{ fontSize: number; fontFamily: string; lineHeight: number }>
    terminal?: Partial<{ fontSize: number; fontFamily: string }>
  }): void
  subscribe(listener: () => void): () => void
}

/** desktop 的 `editorDisplayPrefs` 服务窄化面。 */
interface EditorDisplayPrefsCapable {
  getPrefs(): {
    lineNumbers: 'on' | 'off' | 'relative'
    minimap: boolean
    renderWhitespace: 'none' | 'selection' | 'all'
    renderLineHighlight: 'none' | 'gutter' | 'line' | 'all'
    bracketPairColorization: boolean
    guides: boolean
    showFoldingControls: 'always' | 'mouseover'
    scrollBeyondLastLine: boolean
    smoothMotion: boolean
  }
  setPrefs(patch: Record<string, unknown>): void
  subscribe(listener: () => void): () => void
}

/** 官方 `shortcuts` 服务窄化面。 */
interface ShortcutsCapable {
  catalog: { getSnapshot(): readonly ShortcutCatalogRow[]; subscribe(l: () => void): () => void }
  config: { getSnapshot(): ShortcutConfigRow; subscribe(l: () => void): () => void }
  edit(edit: ShortcutEditRow, revision: string): Promise<ShortcutSaveRow>
}

/** 官方 `connection` 服务的窄化面（`rpc.call` 的信封）。 */
interface ConnectionCapable {
  rpc: {
    call(channel: string, endpoint: string, payload: { args: Record<string, unknown> }): Promise<
      | { ok: true; value: unknown }
      | { ok: false; error: { code: string; message: string } }
    >
  }
}

/** 官方 `remote.credentials` 的窄化面。 */
interface RemoteCredentialsCapable {
  credentials?: {
    describe?: (refs: readonly string[]) => Promise<{ ok: boolean; value?: Record<string, { configured: boolean; source?: string; writable: boolean }>; error?: { message: string } }>
    set?: (ref: string, value: string) => Promise<{ ok: boolean; error?: { message: string } }>
    unset?: (ref: string) => Promise<{ ok: boolean; error?: { message: string } }>
  }
}

/** `window.corumDesktop` 的窄化面（desktop preload）。 */
interface DesktopBridge {
  getPlatform?: () => string
  getBakedTargetPlatform?: () => string
  getAppVersion?: () => string
  getDshBaselineVersion?: () => string
  getBuildChannel?: () => string
  getBootDiagnostics?: () => Promise<unknown>
  showItemInFolder?: (path: string) => Promise<{ ok: boolean; error?: string }>
  saveSessionLog?: (sessionId: string) => Promise<{ path: string | null; error?: string }>
  exportSessionsZip?: (sessionIds: string[]) => Promise<{ path: string | null; failed?: string[]; error?: string }>
  importSessionLog?: () => Promise<{ imported: string[]; skipped: string[]; cancelled?: boolean; error?: string }>
  deleteSession?: (sessionId: string) => Promise<{ deleted: boolean; wasLive?: boolean; cancelled?: boolean; error?: string }>
}

/** 会话与工作区快照的窄化面（`sessions` / `workspaces` 服务）。 */
interface SessionsCapable {
  list?: { getSnapshot(): { byId?: Record<string, { title?: string; summary?: { updatedAt?: number; title?: string }; cwd?: string }> } }
  refresh?: () => void
  subscribe?: (listener: () => void) => () => void
}

/** 工作区服务窄化面。 */
interface WorkspacesCapable {
  list?: {
    getSnapshot(): {
      archivedSessionIds?: readonly string[]
      items?: readonly {
        workspaceId?: string
        title?: string
        path?: string
        cwd?: string
        sessionIds?: readonly string[]
      }[]
    }
    subscribe?: (listener: () => void) => () => void
  }
}

/** 工作区快照 → 项目列表（真实项目名；S4 列表行 / S5 标题取值）。 */
export function projectWorkspaceOptions(workspaces: WorkspacesCapable | undefined): ProjectOption[] {
  const items = workspaces?.list?.getSnapshot()?.items ?? []
  return items.map((item, index) => {
    const path = item.path ?? item.cwd ?? ''
    const seg = path.split(/[\\/]/).filter(x => x !== '')
    const fallback = seg[seg.length - 1] ?? `项目 ${String(index + 1)}`
    const name = item.title !== undefined && item.title !== '' ? item.title : fallback
    const id = item.workspaceId !== undefined && item.workspaceId !== '' ? item.workspaceId : (path !== '' ? path : name)
    return { id, name, path }
  })
}

/** 会话「归档行」的纯投影（`archivedSessionIds ∩ sessions.byId` → 行）。 */
export function projectArchivedRows(sessions: SessionsCapable | undefined, workspaces: WorkspacesCapable | undefined): ArchivedRow[] {
  const archived = workspaces?.list?.getSnapshot()?.archivedSessionIds ?? []
  const byId = sessions?.list?.getSnapshot()?.byId ?? {}
  const items = workspaces?.list?.getSnapshot()?.items ?? []
  const wsName = (cwd: string | undefined): string => {
    if (cwd === undefined || cwd === '') return '—'
    const hit = items.find(i => i.cwd === cwd)
    if (hit?.title !== undefined && hit.title !== '') return hit.title
    const seg = cwd.split(/[\\/]/).filter(x => x !== '')
    return seg[seg.length - 1] ?? '—'
  }
  return archived
    .map((id): ArchivedRow | null => {
      const row = byId[id]
      if (row === undefined) return null
      const updated = row.summary?.updatedAt
      const date = typeof updated === 'number' && Number.isFinite(updated)
        ? new Date(updated).toISOString().slice(0, 10)
        : null
      return {
        id,
        title: row.summary?.title ?? row.title ?? id,
        workspaceName: wsName(row.cwd),
        archivedAt: date,
      }
    })
    .filter((x): x is ArchivedRow => x !== null)
}

/**
 * 组装 `SettingsFace`（按 `ctx.get` 可选取各服务）。
 * @param ctx - client root context。
 * @returns 设置中心数据面（各字段可能缺席）。
 */
export function assembleSettingsFace(ctx: ClientContext): SettingsFace {
  // strict=false：服务尚未装配时返回 undefined 而不是抛错（apply 同步阶段会撞上）。
  const get = <T>(name: string): T | undefined => {
    try { return ctx.get(name, false) as T | undefined } catch { return undefined }
  }

  const configForms = get<DescribeCapable>('configForms')
  // `remote` 是 cordis 服务；其子命名空间（`remote.settings` 等）受 inject 名门禁
  // ——模块级 `inject` 已声明 `remote` / `remote.settings` / `remote.credentials`。
  const remote = get<RemoteSettingsCapable>('remote')
  /** 安全读一个可能挂在代理上的成员（读属性本身也可能抛）。 */
  const safeProp = <T>(read: () => T): T | undefined => {
    try { return read() } catch { return undefined }
  }
  const remoteSettings = safeProp(() => remote?.settings)
  const settingsMutate = safeProp(() => remoteSettings?.mutate)
  const openSettingsDocument = safeProp(() => remoteSettings?.openSettingsDocument)
  const credentials = safeProp(() => (remote as unknown as RemoteCredentialsCapable | undefined)?.credentials)
  const notifications = get<NotificationsCapable>('notifications')
  const fontPrefs = get<FontPrefsCapable>('fontPrefs')
  const editorDisplayPrefs = get<EditorDisplayPrefsCapable>('editorDisplayPrefs')
  const shortcuts = get<ShortcutsCapable>('shortcuts')
  const connection = get<ConnectionCapable>('connection')
  const workspaces = get<WorkspacesCapable>('workspaces')

  const bridge = typeof window === 'undefined'
    ? undefined
    : (window as unknown as { corumDesktop?: DesktopBridge }).corumDesktop

  /** 宿主 RPC 调用（`/api/<service>/<method>`）。 */
  const callRpc = connection === undefined
    ? undefined
    : async <T = unknown>(service: string, method: string, args: Record<string, unknown> = {}): Promise<T> => {
      const res = await connection.rpc.call('/api', `${service}/${method}`, { args })
      if (!res.ok) throw new Error(`${res.error.code}: ${res.error.message}`)
      return res.value as T
    }

  const face: SettingsFace = {
    ...(configForms === undefined ? {} : { describe: configForms.describe() }),
    ...(settingsMutate === undefined
      ? {}
      : { mutate: (ns, ops, revision) => settingsMutate(ns, ops, revision) }),
    ...(notifications === undefined ? {} : { notifications }),
    ...(fontPrefs === undefined ? {} : { fontPrefs }),
    ...(editorDisplayPrefs === undefined ? {} : { editorDisplayPrefs }),
    ...(shortcuts === undefined ? {} : { shortcuts }),
    ...(credentials === undefined
      ? {}
      : {
        credentials: {
          describe: async (refs) => await credentials.describe?.(refs) ?? { ok: false },
          set: async (ref, value) => await credentials.set?.(ref, value) ?? { ok: false },
          unset: async (ref) => await credentials.unset?.(ref) ?? { ok: false },
        },
      }),
    ...(openSettingsDocument === undefined
      ? {}
      : { openSettingsDocument: () => openSettingsDocument() }),
    ...(callRpc === undefined
      ? {}
      : {
        rpc: callRpc,
        memory: {
          // typert gateway 参数按形参名绑定（`listFacts(input)`）⇒ wire 是 `{ input: filter }`。
          listFacts: async (filter: MemoryFactFilter = {}) => {
            const rows = await callRpc<readonly MemoryFactView[]>('memory', 'listFacts', { input: { ...filter } })
            return Array.isArray(rows) ? rows : []
          },
        },
      }),
    ...(workspaces === undefined
      ? {}
      : {
        projects: {
          list: () => projectWorkspaceOptions(workspaces),
          subscribe: (listener: () => void) => workspaces.list?.subscribe?.(listener) ?? (() => {}),
        },
      }),
    ...(bridge === undefined
      ? {}
      : {
        desktop: {
          getPlatform: () => bridge.getPlatform?.() ?? 'unknown',
          getBakedTargetPlatform: () => bridge.getBakedTargetPlatform?.() ?? 'unknown',
          getAppVersion: () => bridge.getAppVersion?.() ?? '',
          getDshBaselineVersion: () => bridge.getDshBaselineVersion?.() ?? '',
          getBuildChannel: () => bridge.getBuildChannel?.() ?? '',
          getBootDiagnostics: async () => await bridge.getBootDiagnostics?.(),
          showItemInFolder: async path => await bridge.showItemInFolder?.(path) ?? { ok: false },
          saveSessionLog: async id => await bridge.saveSessionLog?.(id) ?? { path: null },
          exportSessionsZip: async ids => await bridge.exportSessionsZip?.(ids) ?? { path: null },
          importSessionLog: async () => await bridge.importSessionLog?.() ?? { imported: [], skipped: [] },
          deleteSession: async id => await bridge.deleteSession?.(id) ?? { deleted: false },
        },
      }),
    appInfo: () => ({
      version: bridge?.getAppVersion?.() ?? '',
      platform: bridge?.getPlatform?.() ?? 'unknown',
      electron: typeof navigator === 'undefined' ? '' : (navigator.userAgent.match(/Electron\/([\d.]+)/)?.[1] ?? ''),
    }),
    hasPlugin: (packageName: string) => {
      if (typeof window === 'undefined') return false
      const boot = (window as unknown as { __DSH_BOOT__?: { entries?: { id?: string; name?: string }[] } }).__DSH_BOOT__
      const entries = boot?.entries
      if (!Array.isArray(entries)) return false
      return entries.some(e => e.id === packageName || e.name === packageName)
    },
  }
  return face
}

/**
 * 组装会话管理页的读面（`sessions` / `workspaces` 服务）。
 * @param ctx - client root context。
 * @returns 归档会话读面（服务缺席返回 undefined）。
 */
export function assembleSessionsFace(ctx: ClientContext): SessionsFace | undefined {
  let sessions: SessionsCapable | undefined
  let workspaces: WorkspacesCapable | undefined
  try { sessions = ctx.get('sessions', false) as SessionsCapable | undefined } catch { sessions = undefined }
  try { workspaces = ctx.get('workspaces', false) as WorkspacesCapable | undefined } catch { workspaces = undefined }
  if (sessions === undefined && workspaces === undefined) return undefined
  return {
    archivedRows: () => projectArchivedRows(sessions, workspaces),
    subscribe: (listener: (() => void)) => {
      const a = sessions?.subscribe?.(listener)
      const b = workspaces?.list?.subscribe?.(listener)
      return () => { a?.(); b?.() }
    },
    refresh: () => { sessions?.refresh?.() },
  }
}
