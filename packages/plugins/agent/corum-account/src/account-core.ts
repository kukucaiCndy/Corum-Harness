/**
 * 账户面**逻辑层**（八个方法的本体）——不依赖 `dsh-typert-protocol`，也不碰 `ctx`。
 *
 * 拆出来的理由有三个，都是硬的：
 *   1. **可测**：RPC 网关的形参约束（`Function.prototype.toString` 解析）让 `@Remote` 方法
 *      的签名必须是最朴素的标识符形参，而业务逻辑需要一堆注入点（凭据 seam、`fetch`、时钟）。
 *      混在一个类里，测试就只能连着 cordis + 网关一起装；
 *   2. **职责单一**：`account-service.ts` 只声明「wire 面是什么」（名字、形参、信封），
 *      这里只回答「每个方法做什么」；
 *   3. **DT‑3 的窄口**：UI 半只需要信封类型与语义，不需要把整个 host 服务类拖进渲染层。
 *
 * 调用关系：`AccountService`（Typert 面）→ 本类 →（`TokenStore` → 凭据 provider）/`CloudApi`（出网）。
 *
 * @module @corum/corum-account/account-core
 */

import { hostname } from 'node:os'

import type { CloudDeviceTokenErrorCode, CloudErrorEnvelope } from '@corum/corum-cloud-contract'

import { CloudApi, ENDPOINTS, reviewPath, reviewsPath, type CloudResponse, type FetchLike } from './cloud-api.ts'
import { MAX_POLL_INTERVAL_SECONDS, SLOW_DOWN_STEP_SECONDS } from './device-flow.ts'
import { fail, ok, type AccountFailure, type Envelope } from './envelope.ts'
import { TokenStore, type CredentialSeam, type RefreshOutcome } from './token-store.ts'
import type {
  AuthPollData,
  AuthStartData,
  AuthStartRequest,
  AuthStatusData,
  CancelDeletionData,
  ChangePasswordData,
  ChangePasswordRequest,
  CloudSession,
  DeleteAccountData,
  DeleteAccountRequest,
  DeleteReviewData,
  DeleteReviewRequest,
  EditReviewRequest,
  GetProfileData,
  ListMyPluginsData,
  ListSessionsData,
  MarketCategoriesData,
  LoginData,
  LoginRequest,
  MarketCategory,
  Me,
  MyPlugin,
  ProfileUpdateRequest,
  RatingDistribution,
  RefreshData,
  RefreshRequest,
  Review,
  ReviewData,
  ReviewsData,
  SignOutData,
  SignOutRequest,
  SubmitReviewRequest,
  UpdateProfileData,
} from './types.ts'

/** 自报客户端标识（A‑m 的 `clientId`）。 */
export const CLOUD_CLIENT_ID = 'corum-desktop'

/** `deviceName` 的契约上限（`common.ts` 的 `DEVICE_NAME_MAX_LENGTH`）。 */
const DEVICE_NAME_MAX_LENGTH = 120

/** `authPoll` 的四种非致命码（A‑n 裁决：落在统一信封的 `error.code` 上）。 */
const DEVICE_TOKEN_ERROR_CODES: readonly CloudDeviceTokenErrorCode[] = [
  'authorization_pending',
  'slow_down',
  'expired_token',
  'access_denied',
]

/** 逻辑层构造参数（全部可注入，测试不给真的 `fetch`/`ctx`）。 */
export interface AccountCoreOptions {
  /** 现取凭据服务（缺席是合法组合：账户插件先起来、凭据插件后到）。 */
  readonly credentials: () => CredentialSeam | undefined
  /** `fetch` 实现（默认全局 `fetch`）。 */
  readonly fetch?: FetchLike
  /** 出站基址解析（默认 `CORUM_CLOUD_BASE_URL` → `http://127.0.0.1:8787`）。 */
  readonly baseUrlOf?: () => string
  /** 时钟（测试注入）。 */
  readonly now?: () => number
  /** 注入现成的 {@link TokenStore}（测试用；不给则按本类注入点现造）。 */
  readonly tokenStore?: TokenStore
}

/**
 * 八个方法的本体。
 *
 * 无持久状态：`pollIntervalBase` 是唯一的内存表（`deviceCode` → 轮询间隔基准），
 * token 与用户面都在凭据库里。
 */
export class AccountCore {
  private readonly api: CloudApi
  private readonly tokenStore: TokenStore
  private readonly now: () => number
  /** `deviceCode` → 轮询间隔**基准**（秒）。`slow_down` 更新它，不写死 5。 */
  private readonly pollIntervalBase = new Map<string, number>()
  /**
   * 本 host 进程内「包名 → 我的评论 id」（DT‑9 的 own-review 记忆）。
   *
   * 为什么需要它：R‑a 的 `author` 是**展示字符串**（契约明确不回 user id），渲染层无法
   * 自己判断「哪一条是我的」。本机提交成功后在这里记一笔，`listReviews` 优先用它；
   * 换机器 / 重启进程后回落到「作者展示名与本地快照 `displayName` 相同」的启发式。
   * 启发式可能误判（两个同名用户）时**不会造成越权**：改/删仍由服务端
   * `assertReviewOwner()` 判（`403 review_not_owned`），UI 只是多显示了一个按钮。
   */
  private readonly ownReviewByPlugin = new Map<string, string>()

  constructor(options: AccountCoreOptions) {
    this.now = options.now ?? Date.now
    this.api = new CloudApi({
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.baseUrlOf === undefined ? {} : { baseUrlOf: options.baseUrlOf }),
    })
    this.tokenStore = options.tokenStore ?? new TokenStore({
      credentials: options.credentials,
      refresh: (refreshToken) => this.refreshPair(refreshToken),
      now: this.now,
    })
  }

  // ── 内部：响应 → 信封 ────────────────────────────────────────────

  /**
   * 把一次非 2xx 响应映射成失败信封（后端统一错误信封 ⇒ 可分支的码）。
   * @param response - 非 2xx 响应。
   * @returns 失败信封。
   */
  private httpFailure(response: CloudResponse): AccountFailure {
    const envelope = response.json as CloudErrorEnvelope | undefined
    const code = envelope?.error?.code
    const message = envelope?.error?.message
    const details = envelope?.error?.details
    return fail(
      typeof code === 'string' && code !== '' ? code : response.status === 401 ? 'unauthorized' : 'http',
      typeof message === 'string' && message !== '' ? message : `云端返回 ${response.status}`,
      { status: response.status, ...(details === undefined ? {} : { details }) },
    )
  }

  /**
   * 发一次带 Bearer 的请求；401 时**强制刷新一次再重试**（access 过期最常见的形态）。
   * @param path - 端点。
   * @param method - 方式。
   * @param body - 请求体（无则不发体）。
   * @returns 响应或失败信封。
   */
  private async send(
    path: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    body?: unknown,
  ): Promise<Envelope<CloudResponse>> {
    const grant = await this.tokenStore.ensureAccessToken()
    if (!grant.ok) return grant
    const first = await this.api.request(path, {
      method,
      bearer: grant.data.token,
      ...(body === undefined ? {} : { body }),
    })
    if (!first.ok) return first
    if (first.response.status !== 401) return ok(first.response)
    const forced = await this.tokenStore.ensureAccessToken({ force: true })
    if (!forced.ok) return forced
    const retry = await this.api.request(path, {
      method,
      bearer: forced.data.token,
      ...(body === undefined ? {} : { body }),
    })
    if (!retry.ok) return retry
    return ok(retry.response)
  }

  /**
   * 刷新网络调用（注入给 {@link TokenStore}）：`POST /auth/refresh`。
   *
   * 分类决定「要不要留 ref」：`network`/`timeout` ⇒ `retryable: true`（宽限期语义，保留）；
   * 后端明确回 `invalid_grant`/`401` ⇒ `retryable: false`（TokenStore 随即清两条 ref）。
   * @param refreshToken - 当前 refresh token。
   * @returns 新的一对，或失败分类。
   */
  private async refreshPair(refreshToken: string): Promise<RefreshOutcome> {
    const outcome = await this.api.request(ENDPOINTS.refresh, { method: 'POST', body: { refreshToken } })
    if (!outcome.ok) {
      return { ok: false, error: outcome.error, message: outcome.message, retryable: true }
    }
    const { status, json } = outcome.response
    if (status === 200) {
      const pair = json as { accessToken?: unknown; refreshToken?: unknown } | undefined
      if (typeof pair?.accessToken === 'string' && typeof pair.refreshToken === 'string') {
        return { ok: true, pair: { accessToken: pair.accessToken, refreshToken: pair.refreshToken } }
      }
      return { ok: false, error: 'parse-error', message: '刷新成功但响应缺少 token 对', retryable: false }
    }
    const failure = this.httpFailure(outcome.response)
    const rejected = status === 401 || failure.error === 'invalid_grant'
    return { ok: false, error: failure.error, message: failure.message, retryable: !rejected }
  }

  /** 把响应体当 `Me` 取（形状不对就报 parse-error，绝不把半个对象当真值）。 */
  private meOf(response: CloudResponse): Envelope<Me> {
    const user = response.json as Partial<Me> | undefined
    if (typeof user?.id !== 'string' || typeof user.email !== 'string' || typeof user.displayName !== 'string') {
      return fail('parse-error', `GET ${ENDPOINTS.me} 成功但响应不像用户面`)
    }
    return ok(user as Me)
  }

  // ── 八个方法的本体 ──────────────────────────────────────────────

  /**
   * 申请 device code（A‑m）。`slow_down` 的基准在这里落定（`interval`），**不写死**。
   * @param request - 可选的 `deviceName` / `platform`（缺省由 host 补）。
   * @returns `userCode` + 倒计时所需的一切。
   */
  async authStart(request: AuthStartRequest): Promise<Envelope<AuthStartData>> {
    const requestedName = request?.deviceName?.trim() ?? ''
    const deviceName = (requestedName === '' ? hostname() : requestedName).slice(0, DEVICE_NAME_MAX_LENGTH)
    const requestedPlatform = request?.platform?.trim() ?? ''
    const platform = requestedPlatform === '' ? process.platform : requestedPlatform
    const outcome = await this.api.request(ENDPOINTS.deviceCode, {
      method: 'POST',
      body: { clientId: CLOUD_CLIENT_ID, deviceName, platform },
    })
    if (!outcome.ok) return outcome
    if (outcome.response.status !== 200) return this.httpFailure(outcome.response)
    const payload = outcome.response.json as Partial<AuthStartData> | undefined
    if (
      typeof payload?.deviceCode !== 'string'
      || typeof payload.userCode !== 'string'
      || typeof payload.verificationUri !== 'string'
      || typeof payload.verificationUriComplete !== 'string'
      || typeof payload.expiresIn !== 'number'
      || typeof payload.interval !== 'number'
    ) {
      return fail('parse-error', 'device code 响应缺少 deviceCode/userCode/verificationUri/expiresIn/interval')
    }
    this.pollIntervalBase.set(payload.deviceCode, payload.interval)
    return ok({
      deviceCode: payload.deviceCode,
      userCode: payload.userCode,
      verificationUri: payload.verificationUri,
      verificationUriComplete: payload.verificationUriComplete,
      expiresIn: payload.expiresIn,
      interval: payload.interval,
    })
  }

  /**
   * 轮询授权结果（A‑n）。`authorization_pending` / `slow_down` 都是**正常态**（`ok:true`）；
   * `slow_down` 返回 `基准 + 5`（就地更新基准，上限 60），**不写死 5**。
   *
   * 成功即落盘（token → 两条 ref、用户面 → profile 快照），于是「浏览器批准 → 桌面自动已登录」
   * 只差一次轮询往返。
   * @param deviceCode - `authStart` 给的票。
   * @returns 三种成功态或失败信封（`network` 可重试、`expired_token`/`access_denied` 终结）。
   */
  async authPoll(deviceCode: string): Promise<Envelope<AuthPollData>> {
    if (typeof deviceCode !== 'string' || deviceCode.trim() === '') {
      return fail('bad-request', 'deviceCode 不能为空')
    }
    const ticket = deviceCode.trim()
    const outcome = await this.api.request(ENDPOINTS.deviceToken, { method: 'POST', body: { deviceCode: ticket } })
    if (!outcome.ok) return outcome
    const { status, json } = outcome.response
    if (status === 200) {
      const payload = json as { accessToken?: unknown; refreshToken?: unknown; user?: unknown } | undefined
      if (typeof payload?.accessToken !== 'string' || typeof payload.refreshToken !== 'string') {
        return fail('parse-error', 'device token 响应缺少 accessToken/refreshToken')
      }
      const user = payload.user as Partial<Me> | undefined
      if (typeof user?.id !== 'string' || typeof user.email !== 'string' || typeof user.displayName !== 'string') {
        return fail('parse-error', 'device token 响应缺少用户面')
      }
      const persisted = await this.tokenStore.persistSession({
        accessToken: payload.accessToken,
        refreshToken: payload.refreshToken,
        user: user as Me,
      })
      if (!persisted.ok) return persisted
      this.pollIntervalBase.delete(ticket)
      return ok({ status: 'authorized', user: user as Me, accessExpiresAt: persisted.data.accessExpiresAt })
    }
    const failure = this.httpFailure(outcome.response)
    const code = String(failure.error)
    // 四码之内才按 device‑code 语义分支；`expired_token` / `access_denied` 与其它错误
    // 都原样透出，由 `device-flow.ts` 的状态机决定是终结、拒绝还是失败。
    if (DEVICE_TOKEN_ERROR_CODES.includes(code as CloudDeviceTokenErrorCode)) {
      if (code === 'authorization_pending') return ok({ status: 'pending' })
      if (code === 'slow_down') {
        const base = this.pollIntervalBase.get(ticket) ?? SLOW_DOWN_STEP_SECONDS
        const next = Math.min(MAX_POLL_INTERVAL_SECONDS, base + SLOW_DOWN_STEP_SECONDS)
        this.pollIntervalBase.set(ticket, next)
        return ok({ status: 'slow_down', interval: next })
      }
    }
    return failure
  }

  /**
   * 授权状态：`authorized:false` 是**正常态**，不是错误。
   *
   * 没有 refresh token ⇒ 直接判未登录（不发请求）；有 ⇒ 先 `ensureAccessToken`（必要时锁内刷新），
   * 再 `GET /me` 验活。刷新凭据失效 ⇒ 判未登录，且两条 ref 已被 TokenStore 清掉（DT‑2③）。
   * @returns 授权状态。
   */
  async authStatus(): Promise<Envelope<AuthStatusData>> {
    if (!await this.tokenStore.hasRefreshToken()) {
      return ok({ authorized: false, reason: 'not-signed-in' })
    }
    const sent = await this.send(ENDPOINTS.me, 'GET')
    if (!sent.ok) {
      if (sent.error === 'not-signed-in' || sent.error === 'invalid-grant' || sent.error === 'unauthorized') {
        return ok({ authorized: false, reason: 'invalid-token' })
      }
      return sent
    }
    const response = sent.data
    if (response.status === 401) return ok({ authorized: false, reason: 'invalid-token' })
    if (response.status !== 200) return this.httpFailure(response)
    const user = this.meOf(response)
    if (!user.ok) return user
    return ok({ authorized: true, user: user.data })
  }

  /**
   * 登出：先尽力让服务端吊销（A‑f），**无论后端是否可达**都清掉本地两条 ref。
   *
   * 顺序刻意是「先远端后本地」：反过来会先丢掉 refresh token，吊销请求就没料可带。
   * @param request - `allDevices` 为真时吊销该用户全部 refresh。
   * @returns 本地是否清干净 + 远端结果。
   */
  async signOut(request: SignOutRequest): Promise<Envelope<SignOutData>> {
    const grant = await this.tokenStore.ensureAccessToken()
    let remote: SignOutData['remote'] = 'skipped'
    if (grant.ok) {
      const outcome = await this.api.request(ENDPOINTS.logout, {
        method: 'POST',
        bearer: grant.data.token,
        body: { ...(request?.allDevices === true ? { allDevices: true } : {}) },
      })
      if (!outcome.ok) remote = 'unreachable'
      else if (outcome.response.status === 204 || outcome.response.status === 200) remote = 'revoked'
    }
    const cleared = await this.tokenStore.clearSession()
    if (!cleared.ok) return fail(cleared.error, cleared.message)
    return ok({ cleared: cleared.data.cleared, remote })
  }

  /**
   * 手动刷新（未过期时什么都不做，除非 `force`）。
   *
   * 刷新在 `modifyRecord` 的锁内完成（见 `token-store.ts` 文件头）；超时/断网**不**清 ref
   * （宽限期语义：旧 refresh 在 `grace_until` 内仍能换到新对，重试即可）。
   * @param request - `force: true` 时无条件换票。
   * @returns 是否真的刷了 + 新的到期时刻。
   */
  async refresh(request: RefreshRequest): Promise<Envelope<RefreshData>> {
    const grant = await this.tokenStore.ensureAccessToken({ force: request?.force === true })
    if (!grant.ok) return grant
    return ok({ refreshed: grant.data.refreshed, accessExpiresAt: grant.data.expiresAt })
  }

  /**
   * 拉当前用户面（B‑a），并顺手把快照写进 profile record。
   * @returns 用户面 + 本地 access 到期时刻。
   */
  async getProfile(): Promise<Envelope<GetProfileData>> {
    const sent = await this.send(ENDPOINTS.me, 'GET')
    if (!sent.ok) return sent
    if (sent.data.status !== 200) return this.httpFailure(sent.data)
    const user = this.meOf(sent.data)
    if (!user.ok) return user
    const snapshot = await this.tokenStore.writeSnapshot(user.data)
    if (!snapshot.ok && snapshot.error !== 'no-credentials') return fail(snapshot.error, snapshot.message)
    const record = await this.tokenStore.readSnapshot()
    return ok({ user: user.data, accessExpiresAt: record?.accessExpiresAt ?? null })
  }

  /**
   * 改资料（B‑b）：`PATCH /me`，回更新后的用户面并刷新本地快照。
   * @param request - 契约的 `ProfileUpdateRequest`（单对象入参）。
   * @returns 更新后的用户面。
   */
  async updateProfile(request: ProfileUpdateRequest): Promise<Envelope<UpdateProfileData>> {
    if (request === null || typeof request !== 'object') {
      return fail('bad-request', 'updateProfile 需要一个对象入参（displayName/bio/locale/publisherName）')
    }
    const sent = await this.send(ENDPOINTS.me, 'PATCH', request)
    if (!sent.ok) return sent
    if (sent.data.status !== 200) return this.httpFailure(sent.data)
    const user = this.meOf(sent.data)
    if (!user.ok) return user
    const snapshot = await this.tokenStore.writeSnapshot(user.data)
    return ok({ user: user.data, snapshotSaved: snapshot.ok })
  }

  /**
   * 改密码（A‑r）：服务端会**吊销该用户全部 refresh（含当前设备）**并写审计，所以成功后
   * 本地立刻按未登录处理（清两条 ref）——否则界面会显示「已改密但仍已登录」，
   * 而下一次调用才突然 401。
   * @param request - `{oldPassword, newPassword}`。
   * @returns `signedOut` 反映本地是否已切未登录。
   */
  async changePassword(request: ChangePasswordRequest): Promise<Envelope<ChangePasswordData>> {
    if (typeof request?.oldPassword !== 'string' || typeof request.newPassword !== 'string') {
      return fail('bad-request', 'changePassword 需要 {oldPassword, newPassword}')
    }
    const sent = await this.send(ENDPOINTS.changePassword, 'POST', {
      oldPassword: request.oldPassword,
      newPassword: request.newPassword,
    })
    if (!sent.ok) return sent
    if (sent.data.status !== 204 && sent.data.status !== 200) return this.httpFailure(sent.data)
    const cleared = await this.tokenStore.clearSession()
    return ok({ signedOut: cleared.ok })
  }

  // ── DT‑6 追加的五个方法（A‑d / A‑g / A‑p / A‑q / M‑d）───────────────

  /**
   * 邮箱密码登录（A‑d）：`POST /auth/login`。
   *
   * 与 device‑code 登录走**同一条落盘路径**（`persistSession`：两条 ref 进密文区、用户面进
   * profile 快照），于是「登录成功后重启仍是已登录」不依赖调用方补一次 `getProfile`。
   *
   * `deviceName` / `platform` 缺省由 host 补（与 `authStart` 同口径：本机名 + `process.platform`）
   * ——后端虽然能按请求头兜底，但 A‑g 的设备列表是**给人看的**，用兜底值会出现一串 "unknown"。
   * @param request - `{email, password, deviceName?, platform?}`。
   * @returns 用户面 + 本地 access 到期时刻（与 `getProfile` 同形）。
   */
  async login(request: LoginRequest): Promise<Envelope<LoginData>> {
    if (request === null || typeof request !== 'object') {
      return fail('bad-request', 'login 需要一个对象入参（email/password）')
    }
    const email = typeof request.email === 'string' ? request.email.trim() : ''
    const password = typeof request.password === 'string' ? request.password : ''
    if (email === '' || password === '') return fail('bad-request', 'login 需要 email 与 password')
    const requestedName = request.deviceName?.trim() ?? ''
    const deviceName = (requestedName === '' ? hostname() : requestedName).slice(0, DEVICE_NAME_MAX_LENGTH)
    const requestedPlatform = request.platform?.trim() ?? ''
    const platform = requestedPlatform === '' ? process.platform : requestedPlatform
    const outcome = await this.api.request(ENDPOINTS.login, {
      method: 'POST',
      body: { email, password, deviceName, platform },
    })
    if (!outcome.ok) return outcome
    if (outcome.response.status !== 200) return this.httpFailure(outcome.response)
    const payload = outcome.response.json as
      | { accessToken?: unknown; refreshToken?: unknown; user?: unknown }
      | undefined
    if (typeof payload?.accessToken !== 'string' || typeof payload.refreshToken !== 'string') {
      return fail('parse-error', 'login 响应缺少 accessToken/refreshToken')
    }
    const user = payload.user as Partial<Me> | undefined
    if (typeof user?.id !== 'string' || typeof user.email !== 'string' || typeof user.displayName !== 'string') {
      return fail('parse-error', 'login 响应缺少用户面')
    }
    const persisted = await this.tokenStore.persistSession({
      accessToken: payload.accessToken,
      refreshToken: payload.refreshToken,
      user: user as Me,
    })
    if (!persisted.ok) return persisted
    return ok({ user: user as Me, accessExpiresAt: persisted.data.accessExpiresAt })
  }

  /**
   * 已授权设备列表（A‑g）：`GET /auth/sessions`（出参是**裸数组**）。
   *
   * 逐项校验再返回：`current` 是服务端按 access token 的 `deviceId` 算出来的，UI 只用它加
   * 「本机」标——半个对象当真值会让列表里出现一条没有名字的设备。
   * @returns 设备会话数组（包一层命名键，便于以后加分页字段）。
   */
  async listSessions(): Promise<Envelope<ListSessionsData>> {
    const sent = await this.send(ENDPOINTS.sessions, 'GET')
    if (!sent.ok) return sent
    if (sent.data.status !== 200) return this.httpFailure(sent.data)
    const raw = sent.data.json
    if (!Array.isArray(raw)) return fail('parse-error', 'GET /auth/sessions 成功但响应不是数组')
    const sessions: CloudSession[] = []
    for (const item of raw) {
      const row = item as Partial<CloudSession> | undefined
      if (
        typeof row?.deviceId !== 'string'
        || typeof row.name !== 'string'
        || typeof row.platform !== 'string'
        || typeof row.firstSeenAt !== 'string'
        || typeof row.lastSeenAt !== 'string'
        || typeof row.current !== 'boolean'
      ) {
        return fail('parse-error', '设备会话项缺少 deviceId/name/platform/firstSeenAt/lastSeenAt/current')
      }
      sessions.push(row as CloudSession)
    }
    return ok({ sessions })
  }

  /**
   * 注销账号（A‑p）：`DELETE /account` ⇒ `202`，**进冷静期而不是立即删**。
   *
   * `password` 对 OAuth‑only 账户是免填的（`password_hash IS NULL`），所以这里不强制：
   * 空串按「没填」处理（服务端按账户形态决定必填），真的填了错密码就由后端的 4xx 透出。
   * **不动本地会话**：冷静期内可以用同一账号登录并撤回（A‑q），清掉 ref 会让撤回无票可用。
   * @param request - `{password?, reason?}`（契约的 `DeleteAccountRequest`）。
   * @returns 冷静期截止时刻（后端是唯一真值，客户端不自己算）。
   */
  async deleteAccount(request: DeleteAccountRequest): Promise<Envelope<DeleteAccountData>> {
    const password = typeof request?.password === 'string' && request.password !== '' ? request.password : undefined
    const reason = typeof request?.reason === 'string' && request.reason.trim() !== '' ? request.reason.trim() : undefined
    const sent = await this.send(ENDPOINTS.account, 'DELETE', {
      ...(password === undefined ? {} : { password }),
      ...(reason === undefined ? {} : { reason }),
    })
    if (!sent.ok) return sent
    if (sent.data.status !== 202 && sent.data.status !== 200) return this.httpFailure(sent.data)
    const payload = sent.data.json as { deletionScheduledAt?: unknown } | undefined
    return ok({ scheduledAt: typeof payload?.deletionScheduledAt === 'string' ? payload.deletionScheduledAt : null })
  }

  /**
   * 撤回注销（A‑q）：`POST /account/cancel-deletion` ⇒ `200`，账号回到 `active`、排期清空。
   *
   * 没有待撤销申请时后端明确回 `409`（**不**伪装成功）：那会在界面上造出「已撤回」的假象。
   * @returns 恢复结果（`status` 恒为 `active`、`deletionScheduledAt` 恒为 null）。
   */
  async cancelDeletion(): Promise<Envelope<CancelDeletionData>> {
    const sent = await this.send(ENDPOINTS.cancelDeletion, 'POST')
    if (!sent.ok) return sent
    if (sent.data.status !== 200) return this.httpFailure(sent.data)
    const payload = sent.data.json as { status?: unknown } | undefined
    if (payload?.status !== 'active') return fail('parse-error', 'cancel-deletion 成功但状态不是 active')
    return ok({ status: 'active', deletionScheduledAt: null })
  }

  /**
   * 「我的发布」（M‑d）：`GET /plugins/mine`（出参是**裸数组**）。
   *
   * 逐项校验：`versions[].rejectReason` 是 UI 要显示的**驳回理由原文**，缺字段就当 parse-error，
   * 不要在渲染层出现一片「—」。
   * @returns 插件数组（含各版本审核态）。
   */
  async listMyPlugins(): Promise<Envelope<ListMyPluginsData>> {
    const sent = await this.send(ENDPOINTS.myPlugins, 'GET')
    if (!sent.ok) return sent
    if (sent.data.status !== 200) return this.httpFailure(sent.data)
    const raw = sent.data.json
    if (!Array.isArray(raw)) return fail('parse-error', 'GET /plugins/mine 成功但响应不是数组')
    const plugins: MyPlugin[] = []
    for (const item of raw) {
      const row = item as Partial<MyPlugin> | undefined
      if (
        typeof row?.pluginId !== 'string'
        || typeof row.name !== 'string'
        || typeof row.displayName !== 'string'
        || typeof row.status !== 'string'
        || !Array.isArray(row.versions)
      ) {
        return fail('parse-error', '我的插件项缺少 pluginId/name/displayName/status/versions')
      }
      plugins.push(row as MyPlugin)
    }
    return ok({ plugins })
  }

  /**
   * 市场分类（M‑f `GET /market/categories`）——**公开端点，不带 Bearer**。
   *
   * ## 为什么不走 `send()`
   *
   * `send()` 会先 `ensureAccessToken()`（未登录直接返回 `not-signed-in`）。而分类 chips
   * 是**未登录用户也要看到**的东西（市场检索本身不需要登录）⇒ 这里直接用
   * {@link CloudApi.request}，鉴权缺席不影响调用。
   *
   * ## 出参校验
   *
   * 后端出的是裸数组（`marketCategoriesResponseSchema`）。逐项收窄到 `{id,label,count}`：
   * 缺字段的行直接丢弃而不是编零值——一个 id 为空的 chip 点了也没法检索，留着只会误导。
   *
   * @returns 分类数组（失败时是失败信封，不抛）。
   */
  async marketCategories(): Promise<Envelope<MarketCategoriesData>> {
    const sent = await this.api.request(ENDPOINTS.marketCategories, { method: 'GET' })
    if (!sent.ok) return sent
    if (sent.response.status !== 200) return this.httpFailure(sent.response)
    const raw = sent.response.json
    if (!Array.isArray(raw)) return fail('parse-error', 'GET /market/categories 成功但响应不是数组')
    const categories: MarketCategory[] = []
    for (const item of raw) {
      const row = item as Partial<MarketCategory> | undefined
      if (
        typeof row?.id !== 'string'
        || typeof row.label !== 'string'
        || typeof row.count !== 'number'
      ) {
        continue
      }
      // `id` 是契约里的枚举（`categoryIdSchema`），但本层**不做穷举校验**：后端新增一个
      // 分类时，host 该把它透出去让 UI 画 chip，而不是在这里静默丢掉（丢掉的 chip
      // 不会报错，只会「市场里少一类」——那是最难查的失真形态）。
      categories.push({ id: row.id as MarketCategory['id'], label: row.label, count: row.count })
    }
    return ok({ categories })
  }

  // ── DT‑9：评分评论转发（api.md §5.6 R‑a ~ R‑d）─────────────────────
  //
  // 为什么四个方法都在 host：后端 `app.ts` **没有注册任何 CORS 头**，渲染层从应用页源
  // 直连云端必被浏览器拦；R‑b/R‑c/R‑d 还要 Bearer（token 只存在 host 的密文 ref 里）。
  // 于是「公开端点」四个字不改变通路结论——一律经这里转发。
  //
  // 错误码**原样透传**：云端 403 的 `self_review` / `email_unverified` /
  // `review_not_owned` 落在信封的 `error` 上（{@link httpFailure} 取的是
  // `body.error.code`），DT‑9④⑤ 的分支判据直接依赖这三个码。

  /**
   * R‑a：某插件的评分与评论（**公开端点**，未登录也能看）。
   *
   * 不走 {@link send}：`send` 会先 `ensureAccessToken()`，未登录直接
   * `not-signed-in`——而评论区在未登录时也必须能看到（只有写才需要登录）。
   * 登录态只影响**两个判定位**（`mineReviewId` / `viewerIsAuthor`）的精度。
   *
   * @param pluginName - 市场包名。
   * @returns 聚合 + 一页评论 + 两个判定位；失败时是失败信封（不抛）。
   */
  async listReviews(pluginName: string): Promise<Envelope<ReviewsData>> {
    const name = typeof pluginName === 'string' ? pluginName.trim() : ''
    if (name === '') return fail('bad-request', 'listReviews 需要插件名')
    const outcome = await this.api.request(reviewsPath(name), { method: 'GET' })
    if (!outcome.ok) return outcome
    if (outcome.response.status !== 200) return this.httpFailure(outcome.response)
    const parsed = parseReviewsResponse(outcome.response.json)
    if (!parsed.ok) return parsed
    const viewer = await this.viewerOf()
    return ok({
      ...parsed.data,
      mineReviewId: this.mineReviewIdOf(name, parsed.data.reviews, viewer?.displayName ?? ''),
      viewerIsAuthor: viewer?.ownsPlugin.has(name) === true,
    })
  }

  /**
   * R‑b：提交（或**覆盖**）自己的评论——一用户一插件一条。
   *
   * 两条服务端前置拒因按码透传，UI 据此渲染人话（而不是把 403 直接甩给用户）：
   * `self_review`（作者评自己）、`email_unverified`（邮箱未验证，F‑9）。
   *
   * @param request - `{pluginName, rating, body}`。
   * @returns 落库后的 `review`（含 id，供随后的改/删使用）。
   */
  async submitReview(request: SubmitReviewRequest): Promise<Envelope<ReviewData>> {
    if (request === null || typeof request !== 'object') {
      return fail('bad-request', 'submitReview 需要一个对象入参（pluginName/rating/body）')
    }
    const pluginName = typeof request.pluginName === 'string' ? request.pluginName.trim() : ''
    if (pluginName === '') return fail('bad-request', 'submitReview 需要 pluginName')
    if (!Number.isInteger(request.rating) || request.rating < 1 || request.rating > 5) {
      return fail('bad-request', 'rating 必须是 1–5 的整数')
    }
    if (typeof request.body !== 'string' || request.body.trim() === '') {
      return fail('bad-request', '评论正文不能为空')
    }
    const sent = await this.send(reviewsPath(pluginName), 'POST', {
      rating: request.rating,
      body: request.body,
    })
    if (!sent.ok) return sent
    if (sent.data.status !== 201 && sent.data.status !== 200) return this.httpFailure(sent.data)
    const review = reviewOf(sent.data.json)
    if (!review.ok) return review
    // 记住「这条是我的」：覆盖提交时 id 不变，所以直接覆盖映射即可。
    this.ownReviewByPlugin.set(pluginName, review.data.review.id)
    return ok({ review: review.data.review })
  }

  /**
   * R‑c：改自己的评论（`PATCH /market/reviews/:id`）。
   *
   * 服务端要求「至少改一个字段」（否则 400）；这里先挡一次，省一次往返，
   * 也让「点了保存但什么都没改」在本地就是明确失败而不是静默成功。
   *
   * @param request - `{reviewId, rating?, body?}`。
   * @returns 更新后的 `review`。
   */
  async editReview(request: EditReviewRequest): Promise<Envelope<ReviewData>> {
    if (request === null || typeof request !== 'object') {
      return fail('bad-request', 'editReview 需要一个对象入参（reviewId/rating/body）')
    }
    const reviewId = typeof request.reviewId === 'string' ? request.reviewId.trim() : ''
    if (reviewId === '') return fail('bad-request', 'editReview 需要 reviewId')
    const rating = request.rating
    const body = typeof request.body === 'string' ? request.body : undefined
    const hasRating = rating !== undefined
    const hasBody = body !== undefined
    if (!hasRating && !hasBody) return fail('bad-request', '至少提供一个字段：rating / body')
    if (hasRating && (!Number.isInteger(rating) || rating < 1 || rating > 5)) {
      return fail('bad-request', 'rating 必须是 1–5 的整数')
    }
    if (hasBody && body.trim() === '') return fail('bad-request', '评论正文不能为空')
    const sent = await this.send(reviewPath(reviewId), 'PATCH', {
      ...(hasRating ? { rating } : {}),
      ...(hasBody ? { body } : {}),
    })
    if (!sent.ok) return sent
    if (sent.data.status !== 200) return this.httpFailure(sent.data)
    const review = reviewOf(sent.data.json)
    if (!review.ok) return review
    return ok({ review: review.data.review })
  }

  /**
   * R‑d：删自己的评论（`DELETE /market/reviews/:id` ⇒ `204`，服务端软删 `status='hidden'`）。
   *
   * 删成功后清掉本地「这条是我的」记忆：否则 UI 会继续把已隐藏的评论当成可编辑的自己的。
   *
   * @param request - `{reviewId}`。
   * @returns `deleted: true`（表示服务端接受了删除）。
   */
  async deleteReview(request: DeleteReviewRequest): Promise<Envelope<DeleteReviewData>> {
    if (request === null || typeof request !== 'object') {
      return fail('bad-request', 'deleteReview 需要一个对象入参（reviewId）')
    }
    const reviewId = typeof request.reviewId === 'string' ? request.reviewId.trim() : ''
    if (reviewId === '') return fail('bad-request', 'deleteReview 需要 reviewId')
    const sent = await this.send(reviewPath(reviewId), 'DELETE')
    if (!sent.ok) return sent
    if (sent.data.status !== 204 && sent.data.status !== 200) return this.httpFailure(sent.data)
    for (const [pluginName, id] of this.ownReviewByPlugin) {
      if (id === reviewId) this.ownReviewByPlugin.delete(pluginName)
    }
    return ok({ deleted: true })
  }

  /**
   * 当前登录者的**渲染判定位**（只给 `listReviews` 用）。
   *
   * 两件事都要，来源不同：
   * - `displayName`：本地 profile 快照（**不发请求**）——「哪条评论是我的」的启发式依据；
   * - `ownsPlugin`：`GET /plugins/mine`（Bearer）——R‑a 出参没有发布者，只能这么判
   *   作者身份。该请求**失败即当空集**（结果只是「多显示一个评分入口」，
   *   真按下去由服务端 `403 self_review` 兜住），不因为判定位拿不到就让整个评论区报错。
   *
   * @returns 未登录时 `null`。
   */
  private async viewerOf(): Promise<{ displayName: string; ownsPlugin: ReadonlySet<string> } | null> {
    if (!await this.tokenStore.hasRefreshToken()) return null
    const snapshot = await this.tokenStore.readSnapshot()
    const displayName = snapshot?.user?.displayName?.trim() ?? ''
    const ownsPlugin = new Set<string>()
    const sent = await this.send(ENDPOINTS.myPlugins, 'GET')
    if (sent.ok && sent.data.status === 200 && Array.isArray(sent.data.json)) {
      for (const item of sent.data.json) {
        const row = item as { name?: unknown } | undefined
        if (typeof row?.name === 'string') ownsPlugin.add(row.name)
      }
    }
    return { displayName, ownsPlugin }
  }

  /**
   * 这一页里「我的评论」是哪条。
   *
   * 顺序：本进程记忆（精确，来自本机的提交）→ 作者展示名与本地 `displayName` 相同
   * （启发式，跨机器/重启后仍能编辑）→ `null`。
   * @param pluginName - 包名（记忆的键）。
   * @param reviews - 这一页评论。
   * @param displayName - 本地快照里的显示名（空串表示没有可用身份）。
   * @returns 评论 id 或 null。
   */
  private mineReviewIdOf(
    pluginName: string,
    reviews: readonly Review[],
    displayName: string,
  ): string | null {
    const remembered = this.ownReviewByPlugin.get(pluginName)
    if (remembered !== undefined && reviews.some(review => review.id === remembered)) return remembered
    const label = displayName.trim()
    if (label === '') return null
    return reviews.find(review => review.author === label)?.id ?? null
  }
}

/**
 * 校验 R‑a 的响应体（云端契约 `reviewsResponseSchema`）。
 *
 * 逐字段收窄而不是 `as ReviewsData`：`average` 允许 `null`、`count` 必须与分布**相容**
 * 这件事在类型上就只能靠校验保证。任何一项不对就 `parse-error`，绝不把半个对象当真值
 * （半个 `distribution` 会让分布条画出 5 根长度乱跳的柱子，比报错难查得多）。
 *
 * @param json - 已解析的响应体。
 * @returns 收窄后的四字段，或失败信封。
 */
function parseReviewsResponse(json: unknown): Envelope<Omit<ReviewsData, 'mineReviewId' | 'viewerIsAuthor'>> {
  const payload = json as
    | { average?: unknown; count?: unknown; distribution?: unknown; reviews?: unknown }
    | undefined
  const average = payload?.average
  if (average !== null && (typeof average !== 'number' || average < 0 || average > 5)) {
    return fail('parse-error', 'R‑a 出参的 average 必须是 0–5 的数字或 null')
  }
  if (typeof payload?.count !== 'number' || !Number.isInteger(payload.count) || payload.count < 0) {
    return fail('parse-error', 'R‑a 出参的 count 必须是非负整数')
  }
  const distribution = payload.distribution as Partial<RatingDistribution> | undefined
  const stars = ['1', '2', '3', '4', '5'] as const
  if (distribution === null || typeof distribution !== 'object') {
    return fail('parse-error', 'R‑a 出参的 distribution 缺失')
  }
  for (const star of stars) {
    const value = distribution[star]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      return fail('parse-error', `R‑a 出参的 distribution["${star}"] 必须是非负整数`)
    }
  }
  if (!Array.isArray(payload.reviews)) return fail('parse-error', 'R‑a 出参的 reviews 不是数组')
  const reviews: Review[] = []
  for (const item of payload.reviews) {
    const row = item as Partial<Review> | undefined
    if (
      typeof row?.id !== 'string'
      || typeof row.author !== 'string'
      || typeof row.rating !== 'number'
      || typeof row.body !== 'string'
      || typeof row.createdAt !== 'string'
    ) {
      return fail('parse-error', 'R‑a 出参的评论项缺少 id/author/rating/body/createdAt')
    }
    reviews.push({
      id: row.id,
      author: row.author,
      rating: row.rating,
      body: row.body,
      createdAt: row.createdAt,
    })
  }
  return ok({
    average: average as number | null,
    count: payload.count,
    distribution: distribution as RatingDistribution,
    reviews,
  })
}

/**
 * 校验 R‑b / R‑c 的 `{review}` 出参。
 * @param json - 已解析的响应体。
 * @returns 收窄后的 `review`，或失败信封。
 */
function reviewOf(json: unknown): Envelope<ReviewData> {
  const payload = json as { review?: Partial<Review> } | undefined
  const row = payload?.review
  if (
    typeof row?.id !== 'string'
    || typeof row.author !== 'string'
    || typeof row.rating !== 'number'
    || typeof row.body !== 'string'
    || typeof row.createdAt !== 'string'
  ) {
    return fail('parse-error', 'R‑b/R‑c 出参缺少 review.id/author/rating/body/createdAt')
  }
  return ok({
    review: {
      id: row.id,
      author: row.author,
      rating: row.rating,
      body: row.body,
      createdAt: row.createdAt,
    },
  })
}
