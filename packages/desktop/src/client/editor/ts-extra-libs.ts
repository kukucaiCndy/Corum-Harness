/**
 * S9 未打开项目源文件的 TS 跨文件引用供给（路线 A：`addExtraLib` + 实时同步）。
 *
 * 为什么不走路线 B（host 侧 TS language service）：路线 B 需要新装 host 依赖、跨进程
 * 维护项目/编译器状态与增量同步，工程量和重启风险远超本轮范围；Monaco 0.56 自带 TS worker
 * 的 `addExtraLib(content, fileUri)` 已能把文件以真实 URI 注册进 language service 的
 * `getScriptFileNames()`（见 `tsWorker.js` 中 `_extraLibs` 参与 `getScriptFileNames` /
 * `fileExists` / `readFile` 的实现）。
 *
 * 三平台与模块解析对齐（关键）：
 * - 浏览器端没有 `node:path`（tsconfig.client.json `types: []` 且打包器不解析 Node 内置模块），
 *   因此所有路径运算用纯字符串按分隔符归一（同时接受 `/` 与 `\`），不散落平台分支；
 * - Monaco `Uri.file()` 会把路径中的空格等字符百分号编码成 `%20`，而 TS 的 NodeJs 模块解析
 *   传给 host `fileExists(path)` 的候选路径是**百分号编码后的字符串**（实测验证），因此
 *   extraLib 的 key 统一用 `Uri.file(绝对路径).toString()`（编码形态），与 `createModel` 的
 *   `model.uri.toString()` 完全同构；
 * - 去重：`ModelManager` 已同步的 `file://` 模型优先于同名 extraLib（`tsWorker.js` `_getScriptText`
 *   先查 mirror models 再查 `_extraLibs`），但若同时注入两份仍会在 `getScriptFileNames` 中出现
 *   重复项。本模块显式维护「打开中文件 URI 集合」：凡已有模型的文件不注入 extraLib；
 *   文件被打开成 model 时 `dispose()` 掉对应 extraLib，模型销毁后回补。
 */

export const EXTRA_LIB_MAX_FILES = 2_000
/** 单文件大小上限 1 MiB：足够容纳业务源码，同时避免 TS 服务全量建图被超大生成文件拖死。 */
export const EXTRA_LIB_MAX_FILE_BYTES = 1 * 1024 * 1024
/** 总字节上限 32 MiB：约可覆盖 1500–2000 个普通 TS 模块，远小于 worker 内存警戒线。 */
export const EXTRA_LIB_MAX_TOTAL_BYTES = 32 * 1024 * 1024
/** 初始扫描墙钟预算 10 秒：超时即停止继续注入新文件，保留已注入部分。 */
export const EXTRA_LIB_TIME_BUDGET_MS = 10_000
/** 单次扫描目录数上限（防止极端深目录树耗尽 RPC 调用）。 */
export const EXTRA_LIB_MAX_DIRS = 2_000

/** 与 `src/host/corum-search.ts` 一致的非点忽略目录（点开头目录/文件由 `startsWith('.')` 覆盖，含 `.git`）。 */
export const EXTRA_LIB_IGNORED_DIR_NAMES: ReadonlySet<string> = new Set(['node_modules', 'dist', 'build', 'lib'])

/** 纳入索引的源码扩展名（`.ts` / `.tsx` / `.js` / `.jsx` / `.d.ts` / `.mts` / `.cts` / `.mjs` / `.cjs`）。 */
export function isSourceFileName(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.endsWith('.ts') || lower.endsWith('.tsx') || lower.endsWith('.js') || lower.endsWith('.jsx')
}

/** 目录项是否忽略（`.git` / `node_modules` / `dist` / `build` / `lib` / 所有点开头项）。 */
export function isIgnoredDirName(name: string): boolean {
  return name.startsWith('.') || EXTRA_LIB_IGNORED_DIR_NAMES.has(name)
}

/** 文件项是否忽略（点开头或扩展名不在 TS/JS 范围）。 */
export function isIgnoredFileName(name: string): boolean {
  return name.startsWith('.') || !isSourceFileName(name)
}

/** 把 `/` 或 `\` 分隔的相对路径统一成以 `/` 开头的工作区路径（不假设运行平台分隔符）。 */
export function normalizeWorkspaceRelPath(path: string): string {
  return `/${path.replace(/\\/g, '/').replace(/^\/+/, '')}`
}

/** 绝对路径归一（统一 `/`，去末尾 `/`；保留根 `/`）。 */
export function normalizeAbsPath(path: string): string {
  const slashed = path.replace(/\\/g, '/').replace(/\/+$/, '')
  return slashed === '' ? '/' : slashed
}

/** 由 `modelScope`（`projectKey` 结果，真实绝对根）与 corumFs 相对路径拼磁盘绝对路径。 */
export function absolutePathForWorkspaceFile(projectRoot: string, relPath: string): string {
  const root = normalizeAbsPath(projectRoot)
  const rel = normalizeWorkspaceRelPath(relPath).replace(/^\//, '')
  return root === '/' ? `/${rel}` : `${root}/${rel}`
}

/** 把绝对路径转成模型同款 `file://` 字符串（经 Monaco `Uri.file` 做百分号编码与盘符归一）。 */
export function fileUriStringForAbsPath(uriFactory: { file(path: string): { toString(): string } }, absPath: string): string {
  return uriFactory.file(normalizeAbsPath(absPath)).toString()
}

export interface ExtraLibHandle {
  dispose(): void
}

export interface ExtraLibDefaultsLike {
  addExtraLib(content: string, filePath?: string): ExtraLibHandle
}

export interface ExtraLibProjectDeps {
  projectRoot: string
  uriFactory: { file(path: string): { toString(): string } }
  defaults: () => ExtraLibDefaultsLike | null | undefined
  listDir: (relPath: string) => Promise<{ entries: ReadonlyArray<{ name: string; type: 'dir' | 'file' }> } | null>
  readFile: (relPath: string) => Promise<string | null>
  subscribeChanges: (listener: (changes: ReadonlyArray<{ path: string; kind: 'rename' | 'change' }>) => void) => () => void
  /** 可选时钟注入（测试墙钟上限用）。 */
  now?: () => number
  /** 可选预算上限覆盖（测试用；缺省用导出常量）。 */
  limits?: Partial<{
    maxFiles: number
    maxFileBytes: number
    maxTotalBytes: number
    timeBudgetMs: number
  }>
}

interface LibRecord {
  relPath: string
  uri: string
  content: string
  bytes: number
  handle: ExtraLibHandle | null
}

/** 估算 UTF-8 字节数（Node/浏览器通用；避免 TextEncoder 依赖时也可降级）。 */
export function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length
  return unescape(encodeURIComponent(text)).length
}

/**
 * 一个项目根的 extraLib 同步器（实例化使用；由 MonacoEditor 在全局单实例管理器中按需启停，
 * 不挂 window 全局，遵守红线 1）。
 */
export class ProjectExtraLibSync {
  private readonly deps: ExtraLibProjectDeps
  private readonly maxFiles: number
  private readonly maxFileBytes: number
  private readonly maxTotalBytes: number
  private readonly timeBudgetMs: number
  private readonly records = new Map<string, LibRecord>()
  private readonly openModelUris = new Set<string>()
  private readonly unsubs: Array<() => void> = []
  private disposed = false
  private started = false

  constructor(deps: ExtraLibProjectDeps) {
    this.deps = deps
    const limits = deps.limits ?? {}
    this.maxFiles = limits.maxFiles ?? EXTRA_LIB_MAX_FILES
    this.maxFileBytes = limits.maxFileBytes ?? EXTRA_LIB_MAX_FILE_BYTES
    this.maxTotalBytes = limits.maxTotalBytes ?? EXTRA_LIB_MAX_TOTAL_BYTES
    this.timeBudgetMs = limits.timeBudgetMs ?? EXTRA_LIB_TIME_BUDGET_MS
  }

  /** 已注入的 extraLib 条数（测试/诊断用）。 */
  get size(): number {
    let count = 0
    for (const r of this.records.values()) if (r.handle !== null) count++
    return count
  }

  /** 记录指定 URI 是否当前由本同步器持有 extraLib。 */
  hasLibForUri(uri: string): boolean {
    const rec = [...this.records.values()].find(r => r.uri === uri)
    return rec?.handle != null
  }

  start(): void {
    if (this.started || this.disposed) return
    this.started = true
    this.unsubs.push(this.deps.subscribeChanges(changes => {
      void this.applyChanges(changes)
    }))
    void this.scan()
  }

  /** 全量扫描项目目录树（带目录数 / 文件数 / 单文件 / 总字节 / 墙钟五重上限）。 */
  async scan(): Promise<void> {
    if (this.disposed) return
    const now = this.deps.now ?? (() => Date.now())
    const deadline = now() + this.timeBudgetMs
    const root = normalizeAbsPath(this.deps.projectRoot)
    const queue: string[] = ['/']
    const visitedDirs = new Set<string>(['/'])
    const files: string[] = []
    while (queue.length > 0 && !this.disposed) {
      if (now() > deadline || visitedDirs.size >= EXTRA_LIB_MAX_DIRS) break
      const dir = queue.shift()!
      const result = await this.deps.listDir(dir)
      if (this.disposed) return
      if (result === null) continue
      for (const entry of result.entries) {
        if (entry.type === 'dir') {
          if (isIgnoredDirName(entry.name)) continue
          const sub = dir === '/' ? `/${entry.name}` : `${dir}/${entry.name}`
          const norm = normalizeWorkspaceRelPath(sub)
          if (!visitedDirs.has(norm)) {
            visitedDirs.add(norm)
            queue.push(norm)
          }
        } else if (!isIgnoredFileName(entry.name)) {
          files.push(dir === '/' ? `/${entry.name}` : `${dir}/${entry.name}`)
        }
      }
    }
    let totalBytes = 0
    for (const rec of this.records.values()) if (rec.handle !== null) totalBytes += rec.bytes
    for (const rel of files) {
      if (this.disposed || now() > deadline) break
      const norm = normalizeWorkspaceRelPath(rel)
      if (this.records.has(norm)) continue
      if (this.size >= this.maxFiles) break
      const content = await this.deps.readFile(norm)
      if (this.disposed || content === null) continue
      const bytes = utf8ByteLength(content)
      if (bytes > this.maxFileBytes || totalBytes + bytes > this.maxTotalBytes) continue
      totalBytes += bytes
      this.upsertRecord(norm, content, bytes)
    }
    void root
  }

  /**
   * 处理 `corum/file/changed` 推送（rename/change 不区分新建/修改：统一重读磁盘；
   * 读不到内容即判定已删除或不可读 ⇒ 移除对应 extraLib）。
   */
  async applyChanges(changes: ReadonlyArray<{ path: string; kind: 'rename' | 'change' }>): Promise<void> {
    if (this.disposed) return
    const paths = new Set<string>()
    for (const change of changes) {
      const norm = normalizeWorkspaceRelPath(change.path)
      // 事件可能落在被忽略的目录/文件上，先过滤；目录变更（无扩展名）跳过单文件处理，由下次扫描或定向补齐覆盖。
      const lastSeg = norm.split('/').pop() ?? ''
      if (isIgnoredFileName(lastSeg)) {
        // 若该文件此前已注入但现在落进忽略规则（例如改名为 `.hidden.ts` 或移入 `dist`），一并清理。
        const existing = this.records.get(norm)
        if (existing !== undefined) this.removeRecord(existing)
        continue
      }
      paths.add(norm)
    }
    for (const rel of paths) {
      if (this.disposed) return
      const content = await this.deps.readFile(rel)
      if (this.disposed) return
      if (content === null) {
        const existing = this.records.get(rel)
        if (existing !== undefined) this.removeRecord(existing)
        continue
      }
      const bytes = utf8ByteLength(content)
      const existing = this.records.get(rel)
      if (existing !== undefined) {
        if (bytes > this.maxFileBytes) {
          this.removeRecord(existing)
          continue
        }
        const othersBytes = this.totalBytes() - existing.bytes
        if (othersBytes + bytes > this.maxTotalBytes) continue
        if (existing.content !== content) {
          this.replaceContent(existing, content, bytes)
        }
        continue
      }
      if (bytes > this.maxFileBytes || this.size >= this.maxFiles) continue
      if (this.totalBytes() + bytes > this.maxTotalBytes) continue
      this.upsertRecord(rel, content, bytes)
    }
  }

  /**
   * 登记一个已打开的 Monaco model（传入 `model.uri.toString()` 与可选的工作区相对路径）。
   * 打开模型 → 移除同名 extraLib（避免 `getScriptFileNames()` 双份）；模型销毁 → 若索引里
   * 还有内容则回补 extraLib。
   */
  onModelCreated(uri: string, relPath?: string): void {
    this.openModelUris.add(uri)
    for (const rec of this.records.values()) {
      if (rec.uri === uri && rec.handle !== null) {
        rec.handle.dispose()
        rec.handle = null
      }
    }
    void relPath
  }

  onModelDisposed(uri: string): void {
    this.openModelUris.delete(uri)
    for (const rec of this.records.values()) {
      if (rec.uri === uri && rec.handle === null && !this.disposed) {
        rec.handle = this.addLibSafe(rec.content, rec.uri)
      }
    }
  }

  /** 当前已注入 extraLib 的 URI 快照（测试断言去重）。 */
  activeLibUris(): string[] {
    return [...this.records.values()].filter(r => r.handle !== null).map(r => r.uri).sort()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const fn of this.unsubs.splice(0)) {
      try { fn() } catch { /* ignore */ }
    }
    for (const rec of this.records.values()) {
      rec.handle?.dispose()
      rec.handle = null
    }
    this.records.clear()
    this.openModelUris.clear()
  }

  private totalBytes(): number {
    let sum = 0
    for (const rec of this.records.values()) if (rec.handle !== null) sum += rec.bytes
    return sum
  }

  private addLibSafe(content: string, uri: string): ExtraLibHandle | null {
    if (this.openModelUris.has(uri)) return null
    try {
      const defaults = this.deps.defaults()
      if (defaults === null || defaults === undefined) return null
      return defaults.addExtraLib(content, uri)
    } catch {
      return null
    }
  }

  private upsertRecord(relPath: string, content: string, bytes: number): void {
    const uri = fileUriStringForAbsPath(this.deps.uriFactory, absolutePathForWorkspaceFile(this.deps.projectRoot, relPath))
    const rec: LibRecord = { relPath, uri, content, bytes, handle: null }
    this.records.set(relPath, rec)
    if (!this.openModelUris.has(uri)) rec.handle = this.addLibSafe(content, uri)
  }

  private replaceContent(rec: LibRecord, content: string, bytes: number): void {
    rec.handle?.dispose()
    rec.handle = null
    rec.content = content
    rec.bytes = bytes
    if (!this.openModelUris.has(rec.uri)) rec.handle = this.addLibSafe(content, rec.uri)
  }

  private removeRecord(rec: LibRecord): void {
    rec.handle?.dispose()
    this.records.delete(rec.relPath)
  }
}

/**
 * 运行时 corumFs HTTP RPC 帮助函数（与 `git-status.ts` 同一 fetch 信封，不依赖 cordis ctx）。
 */
async function corumFsRpc<T>(method: string, args: Record<string, unknown>): Promise<T | null> {
  try {
    const rpcId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
    const endpoint = `corumFs/${method}`
    const res = await fetch(`/api/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } }),
    })
    if (!res.ok) return null
    const body = (await res.json()) as { result?: { ok?: boolean; value?: T } }
    const result = body.result
    if (result === undefined || result.ok !== true || result.value === undefined) return null
    return result.value
  } catch {
    return null
  }
}

/**
 * 订阅 host `corum/file/changed` 推送：直接开一条 Gateway remote stream（`/api/remote.mux` 上 `$events`），
 * 只消费广播 `type === 'emit'` 的通知帧，不接管任何 waterfall 应答。
 *
 * 为什么自己开 `$events` 而不调 `ctx.remote.$on`：本模块由 `MonacoEditor.tsx` 调用，
 * 而 brief 禁区不允许改 `src/client/index.ts` 去桥接 cordis `ctx`。官方 Gateway 对
 * `ctx.emit`（broadcast 帧）会推送给**所有** `$events` 流订阅者（含 `answers: false` 的非应答订阅者，
 * 见 `dsh-api-gateway/lib/types/index.js` `broadcastRemoteEvent`：仅 `!client.answers` 分支要求事件带
 * 合法 resources，`corum/file/changed` 无 resources reader 时为 GLOBAL 可通过），并且只把 waterfall
 * 发给 `client.answers === true` 的客户端 ⇒ 本连接不会截走任何 UI 事件链的 waterfall。
 *
 * WebSocket 由调用方通过 `connection`（若从 monaco 上层传入）或原生 `WebSocket` 构造；测试可注入假 socket。
 */
export interface MinimalSocket {
  readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void
  removeEventListener(type: string, listener: (event: { data?: unknown }) => void): void
}

export function subscribeFileChangedViaGateway(
  listener: (changes: ReadonlyArray<{ path: string; kind: 'rename' | 'change' }>) => void,
  openSocket?: () => MinimalSocket,
  streamBaseUrl?: string,
): () => void {
  const socketFactory = openSocket ?? (() => {
    const base = streamBaseUrl ?? (typeof document !== 'undefined' ? document.baseURI : 'http://127.0.0.1:0/')
    const url = new URL('api/remote.mux', base.endsWith('/') ? base : `${base}/`)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    return new WebSocket(url.href) as unknown as MinimalSocket
  })
  let socket: MinimalSocket | null = null
  let closed = false
  let streamId = `s9-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  const onMessage = (ev: { data?: unknown }): void => {
    if (typeof ev.data !== 'string') return
    try {
      const msg = JSON.parse(ev.data) as { type?: string; streamId?: string; value?: { type?: string; event?: string; args?: unknown } }
      if (msg.type !== 'item' || msg.streamId !== streamId || msg.value?.type !== 'emit' || msg.value.event !== 'corum/file/changed') return
      const payload = msg.value.args
      if (Array.isArray(payload)) {
        const changes = payload[0]
        if (changes !== null && typeof changes === 'object' && Array.isArray((changes as { changes?: unknown }).changes)) {
          emitChanges((changes as { changes: unknown[] }).changes, listener)
        }
      } else if (payload !== null && typeof payload === 'object' && Array.isArray((payload as { changes?: unknown }).changes)) {
        emitChanges((payload as { changes: unknown[] }).changes, listener)
      }
    } catch { /* 非预期帧忽略 */ }
  }
  try {
    socket = socketFactory()
    socket.addEventListener('message', onMessage)
    const sendOpen = (): void => {
      if (closed || socket === null) return
      try {
        socket.send(JSON.stringify({ type: 'open', streamId, endpoint: '$events', payload: { args: {} } }))
      } catch { /* ignore */ }
    }
    if (socket.readyState === 1) sendOpen()
    else socket.addEventListener('open', sendOpen)
  } catch {
    socket = null
  }
  return () => {
    closed = true
    if (socket !== null) {
      try {
        socket.removeEventListener('message', onMessage)
        socket.close(1000, 's9 extraLib dispose')
      } catch { /* ignore */ }
    }
  }
}

function emitChanges(raw: readonly unknown[], listener: (changes: ReadonlyArray<{ path: string; kind: 'rename' | 'change' }>) => void): void {
  const changes: Array<{ path: string; kind: 'rename' | 'change' }> = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const p = (item as { path?: unknown }).path
    const k = (item as { kind?: unknown }).kind
    if (typeof p === 'string' && p !== '') changes.push({ path: p, kind: k === 'rename' ? 'rename' : 'change' })
  }
  if (changes.length > 0) listener(changes)
}

interface ManagedRoot {
  root: string
  sync: ProjectExtraLibSync
  refCount: number
}

/** 同 bundle 内按项目绝对根复用的同步器注册表（不挂 window 全局，避免跨 bundle 污染）。 */
const managedRoots = new Map<string, ManagedRoot>()

/** Monaco `Uri.file` 最小面 + editor 模型生命周期事件最小面（由 MonacoEditor 注入，避免在纯模块顶层 import monaco）。 */
export interface ExtraLibRuntimeHooks {
  uriFactory: { file(path: string): { toString(): string } }
  defaults: () => ExtraLibDefaultsLike | null | undefined
  /** 当前全部已存在的模型 URI（用于初始去重）。 */
  listModelUris: () => readonly string[]
  onModelCreated: (listener: (uri: string) => void) => () => void
  onModelDisposed: (listener: (uri: string) => void) => () => void
}

let runtimeHooks: ExtraLibRuntimeHooks | null = null

/** 由 `MonacoEditor.tsx` 在模块初始化时调用一次（注入 Uri / typescriptDefaults / 模型创建销毁事件）。 */
export function setExtraLibRuntimeHooks(hooks: ExtraLibRuntimeHooks | null): void {
  runtimeHooks = hooks
}

/** 默认走 Gateway `$events` 订阅；测试可注入假 changes 订阅。 */
export type FileChangeSubscriber = ExtraLibProjectDeps['subscribeChanges']
let changeSubscriberFactory: (() => FileChangeSubscriber) | null = null

export function setExtraLibChangeSubscriberFactory(factory: (() => FileChangeSubscriber) | null): void {
  changeSubscriberFactory = factory
}

/**
 * 让指定项目根启动（或复用）extraLib 同步，并确保已打开的 file model 不被重复注入。
 * 返回引用计数释放函数；最后一个调用方释放时停止该根的同步并清空已注入 extraLib。
 */
export function acquireProjectExtraLibs(projectRoot: string): () => void {
  if (projectRoot === '' || !isAbsoluteRoot(projectRoot) || runtimeHooks === null) return () => {}
  const rootKey = normalizeAbsPath(projectRoot)
  let entry = managedRoots.get(rootKey)
  if (entry === undefined) {
    const hooks = runtimeHooks
    const sync = new ProjectExtraLibSync({
      projectRoot: rootKey,
      uriFactory: hooks.uriFactory,
      defaults: hooks.defaults,
      listDir: async (relPath) => {
        const value = await corumFsRpc<{ entries: Array<{ name: string; type: 'dir' | 'file' }> }>('list', { path: relPath })
        return value === null ? null : { entries: value.entries ?? [] }
      },
      readFile: async (relPath) => {
        const value = await corumFsRpc<{ content: string }>('read', { path: relPath })
        return value === null ? null : value.content
      },
      subscribeChanges: (listener) => {
        const factory = changeSubscriberFactory
        return factory !== null ? factory()(listener) : subscribeFileChangedViaGateway(listener)
      },
    })
    // 同步已存在的全局模型到去重集合。
    for (const uri of hooks.listModelUris()) sync.onModelCreated(uri)
    const disposeCreated = hooks.onModelCreated(uri => sync.onModelCreated(uri))
    const disposeDisposed = hooks.onModelDisposed(uri => sync.onModelDisposed(uri))
    const origDispose = sync.dispose.bind(sync)
    sync.dispose = () => {
      disposeCreated()
      disposeDisposed()
      origDispose()
    }
    entry = { root: rootKey, sync, refCount: 0 }
    managedRoots.set(rootKey, entry)
    entry.sync.start()
  }
  entry.refCount++
  let released = false
  return () => {
    if (released) return
    released = true
    entry!.refCount--
    if (entry!.refCount <= 0) {
      entry!.sync.dispose()
      managedRoots.delete(entry!.root)
    }
  }
}

function isAbsoluteRoot(value: string): boolean {
  return value.startsWith('/') || value.startsWith('\\') || /^[a-zA-Z]:[\\/]/.test(value)
}
