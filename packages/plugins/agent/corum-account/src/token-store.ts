/**
 * token 落盘与刷新（DT‑2）。
 *
 * ## 落盘位置（`corum-credentials-local` 的既有语义，未扩接口）
 *
 * | 事实 | 存在哪 | 形态 |
 * |---|---|---|
 * | access / refresh token | 两条 **ref**（`CORUM_CLOUD_ACCESS_TOKEN` / `CORUM_CLOUD_REFRESH_TOKEN`） | `enc:v1:<iv>:<tag>:<ct>` 密文（AES‑256‑GCM，主密钥由 Electron main 注入） |
 * | 用户 profile 快照 + access 到期时刻 | 一条 **`grant` record**（`corum-account/profile`） | 明文 JSON（**不含 token**） |
 *
 * grant record 的 `payload` 是明文（`corum-credentials-local/src/index.ts:478-490` 的
 * `encryptRecordSecrets` 只加密 api‑key 的 `key`/`env`）⇒ **token 绝不能进 record**，
 * 否则 `.credentials.yaml` 里就有了明文 token（DT‑2① 的判据是「`grep` 不到 token 原文」）。
 * 这条约束决定了下面所有设计的走向。
 *
 * ## 刷新为什么在 `modifyRecord` 的锁内做
 *
 * `modifyRecord(key, mutate)` 的 `mutate` 在**文件写锁内**执行（`withFileLock`，等待预算
 * `DOCUMENT_LOCK_WAIT_MS = 30s`，注释明写这个长度就是「owner 刷新过期 token 的网络往返」
 * 定的），且可以 `await`。于是：
 *
 *   ① 决策（还需不需要刷）与网络往返都在锁内 ⇒ 同一时刻只有一个写者能发起刷新；
 *   ② 锁内先 `POST /auth/refresh`、拿到新对再提交 record ⇒ 「换票」与「记录里写 '已刷到
 *      T 时刻'」是同一次原子提交，另一个进程醒来看到 marker 就知道不必再刷；
 *   ③ 读 refresh token 用 `resolve()`（纯内存读，**不进** `enqueue`），所以在锁内调用安全。
 *
 * ### 与规格字面的一处偏差（必须有证据地记下来）
 *
 * 规格 DT‑2② 的字面要求是「`modifyRecord` 内先 `POST /auth/refresh` 再写新 token，**全程只拿一次锁**」。
 * 后半句**在当前 provider API 下不可能实现**，两条硬证据：
 *
 *   1. `corum-credentials-local/src/index.ts` 的 `set/unset/modifyRecord/deleteRecord` **全部**
 *      经过 `private enqueue()`（进程内串行链：`const task = this.operations.then(operation)`）。
 *      在 `modifyRecord` 的 `mutate` 里调 `set()` ⇒ 新任务排在**正在跑的这个任务**之后 ⇒
 *      永久死锁（不是超时，是永远等）；
 *   2. `withFileLock` 不可重入（`wx` 创建 `<file>.lock`，同 PID 的持有者只会被**等待**，
 *      不会让位）⇒ 即便绕过 `enqueue`，嵌套取锁也要等满 30s 再抛。
 *
 * 因此本实现取「**刷新决策 + 网络往返 + record 提交**在锁内一次完成，两条 ref 紧随其后各自
 * 走一次短锁」。三条不变式因此仍然成立：
 *
 *   - **不损坏**：每次写都是 `writeFileAtomic`（临时文件 + rename）在文档锁内完成；
 *   - **崩溃可恢复**：两条 ref 按「**先 refresh 后 access**」写，任一时刻崩溃都留下
 *     「access 旧、refresh 新」的组合 ⇒ 下一次调用再刷一次即可，不会把用户锁死在未登录；
 *   - **并发单飞**：进程内 {@link TokenStore} 用 inflight promise 单飞；进程间用 record 里的
 *     `accessExpiresAt` marker 做「别人刚刷过」的判定。
 *
 * ## 宽限期语义（AUTH‑4② / F‑2）——客户端不许吃亏
 *
 * `POST /auth/refresh` 的**超时**不等于 refresh token 失效：服务端可能已经轮换、只是响应没回来。
 * 服务端在 `grace_until` 内对旧 token 复现**仍给新对**，所以本模块对 `timeout` / `network`
 * **只返回可重试的失败信封，绝不删 ref**——删了就等于把一次网络抖动升级成一次强制重新登录。
 * 只有后端**明确**回 `invalid_grant` / `401` 才清 ref（{@link TokenStore.clearSession}）。
 *
 * ## R‑9：无主密钥时**写即抛**
 *
 * `encryptValue` 在拿不到主密钥时 `throw new MasterKeyUnavailableError`（写路径不接受降级策略）。
 * 本模块**不吞**它：`set()` 抛出的主密钥错误原样向调用方传播（`persistSession` / 刷新写 ref 都会
 * 抛），于是「dev/headless 无主密钥」是一条响亮失败，而不是「看似登录成功、重启就没了」。
 * 唯一被吞的是「错误分类」层的细节——错误对象按 `name` 判（见 {@link isMasterKeyUnavailable}
 * 的注释：不 import 具体实现的类，避免与 fork 包耦合，红线 3）。
 *
 * @module @corum/corum-account/token-store
 */

import type { CredentialKey, CredentialRecord, CredentialRef } from '@deepseek-ai/dsh-credentials'
import { fail, ok, type AccountFailure, type Envelope } from './envelope.ts'
import type { Me } from './types.ts'

/** access token 的 ref 名（wire 上就是环境变量名；`CredentialRef` 是 brand 过的字符串）。 */
export const ACCESS_TOKEN_REF = 'CORUM_CLOUD_ACCESS_TOKEN'

/** refresh token 的 ref 名。 */
export const REFRESH_TOKEN_REF = 'CORUM_CLOUD_REFRESH_TOKEN'

/** profile 快照的 record 键（`<scope>/<id>` 形态：scope = 插件名）。 */
export const ACCOUNT_RECORD_KEY = 'corum-account/profile'

/** 提前多久视为「已过期」（网络抖动 + 服务端时钟偏差的余量）。 */
export const EXPIRY_SKEW_MS = 60_000

/**
 * 凭据服务的最小结构面——只取本模块真正用到的六个方法。
 *
 * 声明成结构类型（而不是 `import type { CredentialProvider }` 再要求实现类）是红线 3 的落地：
 * 官方 `dsh-credentials-local` 与 fork 版都能满足它，账户插件不绑定任何一方的实现类。
 */
export interface CredentialSeam {
  resolve(ref: CredentialRef): Promise<{ value?: string } | undefined>
  set(ref: CredentialRef, value: string): Promise<void>
  unset(ref: CredentialRef): Promise<void>
  readRecord(key: CredentialKey): Promise<CredentialRecord | undefined>
  modifyRecord(
    key: CredentialKey,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined>
  deleteRecord(key: CredentialKey): Promise<void>
}

/** 一次登录拿到的 token 对 + 用户面（A‑d / A‑n 的出参）。 */
export interface SessionPair {
  readonly accessToken: string
  readonly refreshToken: string
  readonly user: Me
}

/** record 里的 profile 快照（**明文区**：只放非机密事实）。 */
export interface SessionSnapshot {
  readonly user: Me | null
  /** access token 的到期时刻（epoch ms）；JWT 无 `exp` 时为 null。 */
  readonly accessExpiresAt: number | null
  /** 最近一次写入时刻（ISO‑8601）。 */
  readonly savedAt: string
}

/** 刷新结果：成功给一对新 token，失败分「可重试」与「已失效」两档。 */
export type RefreshOutcome =
  | { readonly ok: true; readonly pair: { readonly accessToken: string; readonly refreshToken: string } }
  | {
    readonly ok: false
    readonly error: string
    readonly message: string
    /** `true` ⇒ 网络/超时等瞬时失败，**保留 ref**（宽限期语义）；`false` ⇒ 刷新凭据已失效。 */
    readonly retryable: boolean
  }

/** `ensureAccessToken` 的结果（**不回 token 给渲染层**，只在 host 内部用）。 */
export interface AccessGrant {
  readonly token: string
  readonly expiresAt: number | null
  /** 本次是否真的走了一次刷新。 */
  readonly refreshed: boolean
}

/** 构造参数。 */
export interface TokenStoreOptions {
  /** 现取凭据服务（缺席是合法组合，见文件头）。 */
  readonly credentials: () => CredentialSeam | undefined
  /** 刷新网络调用（注入点：生产走 {@link import('./cloud-api.ts').CloudApi}，测试换假实现）。 */
  readonly refresh: (refreshToken: string) => Promise<RefreshOutcome>
  /** 时钟（测试注入）。 */
  readonly now?: () => number
  /** 覆盖两条 ref 名（测试用；生产用默认常量）。 */
  readonly refs?: { readonly access: CredentialRef; readonly refresh: CredentialRef }
  /** 覆盖 record 键（测试用）。 */
  readonly recordKey?: CredentialKey
}

/** 一次刷新在锁内做出的判定。 */
type RefreshDecision =
  | { readonly kind: 'rotated'; readonly pair: { accessToken: string; refreshToken: string }; readonly expiresAt: number | null }
  | { readonly kind: 'failed'; readonly failure: AccountFailure; readonly retryable: boolean }
  | { readonly kind: 'refreshed-elsewhere' }
  | { readonly kind: 'noop' }

/**
 * 把 ref 名转成 brand 类型。
 *
 * `CredentialRef` / `CredentialKey` 都是 `Branded<'…'>`（运行期就是普通字符串，
 * 见 `@deepseek-ai/dsh-credentials/lib/types/types.d.ts:11-23`），所以这里是**零成本**的
 * 类型断言；写成一个命名函数是为了让「我知道自己在破 brand」这件事在代码里可见一次。
 * @param name - ref 名（POSIX 环境变量形态）。
 * @returns 带 brand 的 ref。
 */
export function asCredentialRef(name: string): CredentialRef {
  return name as unknown as CredentialRef
}

/**
 * 把 record 键转成 brand 类型（同上，运行期是普通字符串）。
 * @param key - `<scope>/<id>` 形态的键。
 * @returns 带 brand 的 record 键。
 */
export function asCredentialKey(key: string): CredentialKey {
  return key as unknown as CredentialKey
}

/**
 * 读 JWT 的 `exp` 声明（**不验签**：签名是服务端的事，客户端只用来排刷新时机）。
 *
 * 不从响应体取 `accessExpiresIn`：A‑n（device‑token）的出参里**没有**这个字段
 * （`corum-cloud-contract/src/auth.ts` 的 A‑n 注），只有 JWT 自己的 `exp` 是两路共用的事实源。
 *
 * @param token - access token（JWT）。
 * @returns 到期时刻（epoch ms），形状不认识时 null。
 */
export function accessTokenExpiry(token: string): number | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const encoded = parts[1]
  if (encoded === undefined || encoded === '') return null
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as { exp?: unknown }
    const exp = payload.exp
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null
  } catch {
    return null
  }
}

/**
 * 判一个异常是不是「主密钥不可用」（R‑9）。
 *
 * **按 `name` 判而不是 `instanceof`**：`MasterKeyUnavailableError` 定义在
 * `corum-credentials-local/src/value-crypto.ts`，它不是本包的依赖（也**不该**是——红线 3：
 * 账户插件只认 provider 接口，不认某一份实现）。按名字判的代价是理论上会被同名异常骗过，
 * 但那条路径只会让报错更早出现，不会让写操作变成功。
 *
 * @param error - 任意异常。
 * @returns 是否是主密钥不可用。
 */
export function isMasterKeyUnavailable(error: unknown): boolean {
  return error instanceof Error && error.name === 'MasterKeyUnavailableError'
}

/** record → 快照（形状不认识就当没有，绝不把半个对象当快照用）。 */
function snapshotOf(record: CredentialRecord | undefined): SessionSnapshot | undefined {
  if (record === undefined || record.kind !== 'grant') return undefined
  const payload = record.payload as { user?: unknown; accessExpiresAt?: unknown; savedAt?: unknown } | null
  if (payload === null || typeof payload !== 'object') return undefined
  const user = payload.user === undefined || payload.user === null ? null : (payload.user as Me)
  const accessExpiresAt = typeof payload.accessExpiresAt === 'number' ? payload.accessExpiresAt : null
  const savedAt = typeof payload.savedAt === 'string' ? payload.savedAt : ''
  return { user, accessExpiresAt, savedAt }
}

/**
 * token 落盘 + 刷新。
 *
 * 一个实例服务一个 host 进程：`inflight` 单飞只在本进程内生效，跨进程靠 record marker。
 */
export class TokenStore {
  private readonly options: TokenStoreOptions
  private readonly accessRef: CredentialRef
  private readonly refreshRef: CredentialRef
  private readonly recordKey: CredentialKey
  private inflight: Promise<Envelope<{ accessToken: string; accessExpiresAt: number | null }>> | undefined

  constructor(options: TokenStoreOptions) {
    this.options = options
    this.accessRef = options.refs?.access ?? asCredentialRef(ACCESS_TOKEN_REF)
    this.refreshRef = options.refs?.refresh ?? asCredentialRef(REFRESH_TOKEN_REF)
    this.recordKey = options.recordKey ?? asCredentialKey(ACCOUNT_RECORD_KEY)
  }

  /** 现取凭据服务（缺席返回 undefined）。 */
  private seam(): CredentialSeam | undefined {
    return this.options.credentials()
  }

  private now(): number {
    return (this.options.now ?? Date.now)()
  }

  /** 到期判定（带 {@link EXPIRY_SKEW_MS} 余量；`null` = 不知道，不当过期）。 */
  private isExpired(expiresAt: number | null): boolean {
    if (expiresAt === null) return false
    return expiresAt - EXPIRY_SKEW_MS <= this.now()
  }

  /** 读一条 ref 的明文值（**只在本进程内用**，不进日志/返回值）。 */
  private async readRef(seam: CredentialSeam, ref: CredentialRef, what: string): Promise<Envelope<string>> {
    try {
      const resolved = await seam.resolve(ref)
      const value = resolved?.value
      if (value === undefined || value === '') return fail('not-signed-in', `尚未登录：缺少 ${what}`)
      return ok(value)
    } catch (error) {
      if (isMasterKeyUnavailable(error)) throw error
      return fail('credentials-error', `读取 ${what} 失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** 读当前 access token 与它的到期时刻。 */
  private async readAccess(seam: CredentialSeam): Promise<{ token?: string; expiresAt: number | null }> {
    const access = await this.readRef(seam, this.accessRef, 'access token')
    if (!access.ok) return { expiresAt: null }
    return { token: access.data, expiresAt: accessTokenExpiry(access.data) }
  }

  /**
   * 登录成功后落盘（**唯一**写 token 的地方之一）。
   *
   * 顺序是刻意选的：**先 refresh 后 access**——任一时刻崩溃都留下「access 旧、refresh 新」，
   * 下一次调用再刷一次即可恢复；反过来则会把唯一的 refresh token 覆盖成陈旧值。
   *
   * 主密钥不可用时 `set()` 抛错，本方法**原样向上抛**（R‑9，绝不吞）。
   *
   * @param session - 登录拿到的 token 对 + 用户面。
   * @returns 到期时刻与快照是否写入成功。
   */
  async persistSession(session: SessionPair): Promise<Envelope<{ accessExpiresAt: number | null; snapshotSaved: boolean }>> {
    const seam = this.seam()
    if (seam === undefined) return fail('no-credentials', '凭据服务不可用（credentials 未装配）')
    const expiresAt = accessTokenExpiry(session.accessToken)
    try {
      await seam.set(this.refreshRef, session.refreshToken)
      await seam.set(this.accessRef, session.accessToken)
    } catch (error) {
      if (isMasterKeyUnavailable(error)) throw error
      return fail('credentials-error', `写入 token 失败：${error instanceof Error ? error.message : String(error)}`)
    }
    const saved = await this.writeSnapshot(session.user, expiresAt)
    return ok({ accessExpiresAt: expiresAt, snapshotSaved: saved.ok })
  }

  /**
   * 清掉两条 ref 与 profile 快照（登出 / 刷新凭据失效 / 改密后的服务端吊销）。
   *
   * `unset` 走的是「删键」而不是「写空串」（provider 明确拒绝空值），因此无主密钥也能成功——
   * 这正是「无主密钥时也必须能登出」的语义。
   *
   * @returns 是否确实清掉了。
   */
  async clearSession(): Promise<Envelope<{ cleared: boolean }>> {
    const seam = this.seam()
    if (seam === undefined) return fail('no-credentials', '凭据服务不可用（credentials 未装配）')
    try {
      await seam.unset(this.accessRef)
      await seam.unset(this.refreshRef)
    } catch (error) {
      if (isMasterKeyUnavailable(error)) throw error
      return fail('credentials-error', `清除 token 失败：${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      await seam.deleteRecord(this.recordKey)
    } catch {
      // 快照删不掉不影响「已登出」这件事实：两条 ref 已经没了，读路径拿不到 token。
    }
    return ok({ cleared: true })
  }

  /** 是否还有 refresh token（`authStatus` 用来区分「从没登录」与「登录过但 access 过期」）。 */
  async hasRefreshToken(): Promise<boolean> {
    const seam = this.seam()
    if (seam === undefined) return false
    const token = await this.readRef(seam, this.refreshRef, 'refresh token')
    return token.ok
  }

  /** 读 profile 快照（未登录/没有快照时 undefined）。 */
  async readSnapshot(): Promise<SessionSnapshot | undefined> {
    const seam = this.seam()
    if (seam === undefined) return undefined
    try {
      return snapshotOf(await seam.readRecord(this.recordKey))
    } catch (error) {
      if (isMasterKeyUnavailable(error)) throw error
      return undefined
    }
  }

  /**
   * 写 profile 快照（record 是明文区，**只放非机密事实**）。
   * @param user - 后端回的用户面。
   * @param expiresAt - access 到期时刻（缺省沿用 record 里已有的）。
   * @returns 是否写入。
   */
  async writeSnapshot(user: Me, expiresAt?: number | null): Promise<Envelope<{ saved: boolean }>> {
    const seam = this.seam()
    if (seam === undefined) return fail('no-credentials', '凭据服务不可用（credentials 未装配）')
    let saved = false
    try {
      await seam.modifyRecord(this.recordKey, async (current) => {
        const previous = snapshotOf(current)
        const nextExpiry = expiresAt === undefined ? previous?.accessExpiresAt ?? null : expiresAt
        saved = true
        return {
          kind: 'grant',
          payload: { user, accessExpiresAt: nextExpiry, savedAt: new Date(this.now()).toISOString() },
        }
      })
    } catch (error) {
      if (isMasterKeyUnavailable(error)) throw error
      return fail('credentials-error', `写入 profile 快照失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return ok({ saved })
  }

  /**
   * 拿到一个可用的 access token（过期则**在锁内**刷新一次）。
   *
   * @param request.force - 为真时不等过期也刷（手动「刷新登录」）。
   * @returns 可用 token 或失败信封（token 只在 host 内部流转，不进 RPC 返回值）。
   */
  async ensureAccessToken(request: { force?: boolean } = {}): Promise<Envelope<AccessGrant>> {
    const seam = this.seam()
    if (seam === undefined) return fail('no-credentials', '凭据服务不可用（credentials 未装配）')
    const observed = await this.readAccess(seam)
    if (request.force !== true && observed.token !== undefined && !this.isExpired(observed.expiresAt)) {
      return ok({ token: observed.token, expiresAt: observed.expiresAt, refreshed: false })
    }
    const rotated = await this.refreshOnce(observed)
    if (!rotated.ok) return rotated
    return ok({
      token: rotated.data.accessToken,
      expiresAt: rotated.data.accessExpiresAt,
      refreshed: true,
    })
  }

  /**
   * 进程内单飞：并发的刷新请求共用一个 promise（避免一次 UI 刷新 + 一次 getProfile 同时换票）。
   * @param observed - 调用方观察到的（可能是过期的）access token。
   * @returns 刷新结果。
   */
  private refreshOnce(
    observed: { token?: string; expiresAt: number | null },
  ): Promise<Envelope<{ accessToken: string; accessExpiresAt: number | null }>> {
    if (this.inflight !== undefined) return this.inflight
    const run = this.runRefresh(observed).finally(() => { this.inflight = undefined })
    this.inflight = run
    return run
  }

  /**
   * 真正走一轮刷新。最多两轮：第一轮信 record marker（「别人刚刷过」就复用）；
   * 第二轮忽略 marker（marker 可能来自一次「写 ref 失败」的提交）。
   * @param observed - 调用方观察到的 access token。
   * @returns 新 access token（或失败信封）。
   */
  private async runRefresh(
    observed: { token?: string; expiresAt: number | null },
  ): Promise<Envelope<{ accessToken: string; accessExpiresAt: number | null }>> {
    const seam = this.seam()
    if (seam === undefined) return fail('no-credentials', '凭据服务不可用（credentials 未装配）')
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const decision = await this.refreshUnderLock(seam, observed, attempt === 0)
      if (decision.kind === 'rotated') {
        const written = await this.writePair(seam, decision.pair)
        if (!written.ok) return written
        return ok({ accessToken: decision.pair.accessToken, accessExpiresAt: decision.expiresAt })
      }
      if (decision.kind === 'failed') {
        // 只有「刷新凭据已失效」才清 ref（**出锁之后**清，锁内调 provider 写方法会死锁）；
        // 瞬时失败（network / timeout）保留两条 ref——服务端宽限期内旧 refresh 仍可用。
        if (!decision.retryable) await this.clearSession()
        return decision.failure
      }
      // 'refreshed-elsewhere' / 'noop'：重读 ref，别人刚写完的票可能直接可用。
      const reread = await this.readAccess(seam)
      if (reread.token !== undefined && !this.isExpired(reread.expiresAt)) {
        return ok({ accessToken: reread.token, accessExpiresAt: reread.expiresAt })
      }
    }
    return fail('invalid-grant', '刷新未完成：另一个写者已提交新票，但本地仍拿不到有效 access token')
  }

  /**
   * 在 `modifyRecord` 的**文件锁内**完成「判断 → `POST /auth/refresh` → 提交 record」。
   *
   * 锁内**不允许**再调 `set/unset/deleteRecord`（会死锁，见文件头）：ref 的写在
   * {@link writePair} 里，出锁之后。
   *
   * @param seam - 凭据服务。
   * @param observed - 调用方观察到的 access token 与到期时刻。
   * @param trustMarker - 是否信任 record 里的 `accessExpiresAt`（第二轮为 false）。
   * @returns 锁内做出的判定。
   */
  private async refreshUnderLock(
    seam: CredentialSeam,
    observed: { token?: string; expiresAt: number | null },
    trustMarker: boolean,
  ): Promise<RefreshDecision> {
    let decision: RefreshDecision = { kind: 'noop' }
    try {
      await seam.modifyRecord(this.recordKey, async (current) => {
        const snapshot = snapshotOf(current)
        // 「别人刚刷过」：磁盘上的到期时刻严格晚于我们观察到的那个 ⇒ 不必再换票。
        if (
          trustMarker
          && observed.expiresAt !== null
          && snapshot?.accessExpiresAt != null
          && snapshot.accessExpiresAt > observed.expiresAt
        ) {
          decision = { kind: 'refreshed-elsewhere' }
          return undefined
        }
        const refreshToken = await this.readRef(seam, this.refreshRef, 'refresh token')
        if (!refreshToken.ok) {
          decision = { kind: 'failed', failure: refreshToken, retryable: false }
          return undefined
        }
        // ── 网络往返发生在**文档锁内**（provider 的 30s 等待预算就是为它定的） ──
        const outcome = await this.options.refresh(refreshToken.data)
        if (!outcome.ok) {
          decision = {
            kind: 'failed',
            failure: fail(outcome.error, outcome.message),
            retryable: outcome.retryable,
          }
          // 放弃写 record：失败不是新事实（尤其瞬时失败，写 marker 会误导另一个进程）。
          return undefined
        }
        const expiresAt = accessTokenExpiry(outcome.pair.accessToken)
        decision = { kind: 'rotated', pair: outcome.pair, expiresAt }
        return {
          kind: 'grant',
          payload: {
            user: snapshot?.user ?? null,
            accessExpiresAt: expiresAt,
            savedAt: new Date(this.now()).toISOString(),
          },
        }
      })
    } catch (error) {
      if (isMasterKeyUnavailable(error)) throw error
      return {
        kind: 'failed',
        failure: fail('credentials-error', `刷新时读写凭据失败：${error instanceof Error ? error.message : String(error)}`),
        retryable: true,
      }
    }
    return decision
  }

  /**
   * 写一对新 token（refresh 先、access 后；崩溃可恢复）。
   * @param seam - 凭据服务。
   * @param pair - 新 token 对。
   * @returns 是否写入成功（主密钥不可用时**抛**，不返回信封）。
   */
  private async writePair(
    seam: CredentialSeam,
    pair: { accessToken: string; refreshToken: string },
  ): Promise<Envelope<{ written: true }>> {
    try {
      await seam.set(this.refreshRef, pair.refreshToken)
      await seam.set(this.accessRef, pair.accessToken)
      return ok({ written: true })
    } catch (error) {
      if (isMasterKeyUnavailable(error)) throw error
      return fail('credentials-error', `写入新 token 失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}