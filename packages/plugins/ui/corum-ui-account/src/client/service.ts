/**
 * `accountState` —— 账户状态的**跨 bundle 单例**（DT‑3 / 红线 1）。
 *
 * ## 为什么必须是 cordis 服务
 *
 * 活动栏用户菜单（`AppFrame.tsx`）、设置中心账户页（`SettingsAccountSection.tsx`）和
 * 以后的「我的发布」要读**同一份**登录态。dsh 把 `@corum/*` 源码内联进每个消费 bundle，
 * 模块级 / `window` 挂载的状态会被切成几份、永不互相收敛（`__corumSidebarMode` 事故
 * 同类）。cordis 服务实例的唯一性由根 context 的 `reflect.store` 保证 ⇒ 天然跨 bundle
 * 单例（`.dbg/cordis-singleton-probe.md`）。
 *
 * **红线 1 的执行判据**：本包 `src/**` 里没有任何 window 级的账户状态挂载（判据 =
 * 在 `packages/plugins/ui` 跑账户相关的 window 全局 grep，命中数为 0）。唯一读的 window
 * 属性是 `corumDesktop`——那是 preload 写一次、渲染侧只读的 IPC 桥（AGENTS.md 红线 1
 * 的例外清单）。
 *
 * ## uSES 源
 *
 * `view` 是 `{getSnapshot, subscribe}` 形状的不可变快照源：状态每变一次换一个新对象
 * 引用，订阅者（`useSyncExternalStore`）据此重渲染。**没有外部 store 依赖**——这台源
 * 只需要两个方法，为此引一个外部包不值（见 `tsdown.config.ts` 的说明）。
 *
 * ## 谁改状态
 *
 * 只有本服务改：`ensure()`（首次探测）、`pollDevice()`（批准成功）、`signOut()`（乐观
 * 回落）、`getProfile()` / `updateProfile()`（刷新用户面）。组件只读 `view`。
 *
 * @module @corum/corum-ui-account/service
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'

import { createAccountClient, type AccountClient } from './client.ts'
import type {
  AccountProfile,
  AccountSessionsData,
  AuthPollData,
  AuthStartData,
  ChangePasswordData,
  DeleteAccountData,
  DeleteReviewData,
  EditReviewRequest,
  Envelope,
  GetProfileData,
  MarketCategoriesData,
  MyPluginsData,
  ProfilePatch,
  RefreshData,
  ReviewData,
  ReviewsData,
  SignOutData,
  SubmitReviewRequest,
  UpdateProfileData,
} from './types.ts'

/** cordis 服务键（**全局唯一**：`grep -rn "accountState" packages/` 只应命中本包与消费方的 inject 声明）。 */
export const ACCOUNT_STATE_SERVICE = 'accountState'

/** 登录态。`unknown` = 还没探测过（首帧，不显示「未登录」以外的任何断言）。 */
export type AccountStatus = 'unknown' | 'signedOut' | 'refreshing' | 'signedIn'

/**
 * 云端档位的**出处**（DT‑5②）。
 *
 * P0 **没有** entitlement 端点 ⇒ 登录后也只能是 `unknown`：界面按「社区版」呈现，
 * 但 tooltip 必须如实写明「云端账户（未查询档位）」，不许伪造 PRO。等云端开了
 * `/me/entitlements`，只需在这里填值，消费方零改动。
 */
export type CloudTier = 'unknown' | 'community' | 'pro'

/** 账户状态快照（不可变；每次变化换引用）。 */
export interface AccountView {
  readonly status: AccountStatus
  /** 已登录时的用户面；未登录 / 未知时为 null（**不留上一次的残影**）。 */
  readonly profile: AccountProfile | null
  /** access token 到期时刻（epoch ms）；未知时 null。 */
  readonly accessExpiresAt: number | null
  readonly cloudTier: CloudTier
  /** 最近一次失败的码（`network` / `unauthorized` / …）；成功一次就清空。 */
  readonly error: string | null
  /** 最近一次失败的人话（可直接展示）。 */
  readonly message: string | null
}

/** 订阅源（uSES 契约；`HostObservable` 结构同形）。 */
export interface AccountSource {
  getSnapshot(): AccountView
  subscribe(listener: () => void): () => void
}

/** 账户状态服务面（消费方 inject 到的就是它）。 */
export interface AccountStateFace {
  /** 状态源（uSES）。 */
  readonly view: AccountSource
  /** 首次探测登录态（幂等；并发调用共享同一趟）。 */
  ensure(): Promise<void>
  /** 重新拉一次用户面（已登录时的「刷新」）。 */
  reload(): Promise<Envelope<GetProfileData>>
  authStart(request?: { readonly deviceName?: string; readonly platform?: string }): Promise<Envelope<AuthStartData>>
  /** 轮询一次；`authorized` 时把用户面采纳进状态（状态由此翻成已登录）。 */
  pollDevice(deviceCode: string): Promise<Envelope<AuthPollData>>
  refresh(force?: boolean): Promise<Envelope<RefreshData>>
  /** 登出：**先本地回落**（无残影），再尽力通知后端。 */
  signOut(allDevices?: boolean): Promise<Envelope<SignOutData>>
  updateProfile(patch: ProfilePatch): Promise<Envelope<UpdateProfileData>>
  changePassword(request: { readonly oldPassword: string; readonly newPassword: string }): Promise<Envelope<ChangePasswordData>>
  /** 邮箱密码登录（A‑d）：host `corumAccount/login` 已提供。 */
  login(email: string, password: string): Promise<Envelope<GetProfileData>>
  /** 已授权设备（A‑g）：host `corumAccount/listSessions` 已提供。 */
  listSessions(): Promise<Envelope<AccountSessionsData>>
  /** 「我的发布」（M‑d）：host `corumAccount/listMyPlugins` 已提供。 */
  listMyPlugins(): Promise<Envelope<MyPluginsData>>
  /** 市场分类 chips 的数据源（M‑f）：host `corumAccount/marketCategories`（公开端点）。 */
  marketCategories(): Promise<Envelope<MarketCategoriesData>>
  /**
   * 某插件的评分与评论（R‑a，**公开**：未登录也能看）。
   *
   * 为什么必须经 host：后端没有 CORS 头 + 写端点要 Bearer（token 只在 host）⇒
   * 渲染层一条云端请求都发不出去。`average` 在 0 条时是 `null` 而不是 0。
   */
  listReviews(pluginName: string): Promise<Envelope<ReviewsData>>
  /**
   * 提交/覆盖自己的评论（R‑b）。
   *
   * 两条**按码分支**的拒因（不要按 message 文案判）：
   * `self_review` = 作者评自己的插件；`email_unverified` = 邮箱未验证（F‑9）。
   */
  submitReview(request: SubmitReviewRequest): Promise<Envelope<ReviewData>>
  /** 改自己的评论（R‑c；`review_not_owned` = 不是本人）。 */
  editReview(request: EditReviewRequest): Promise<Envelope<ReviewData>>
  /** 删自己的评论（R‑d；服务端软删，列表里随即消失）。 */
  deleteReview(reviewId: string): Promise<Envelope<DeleteReviewData>>
  /** 注销（A‑p，进冷静期）：host `corumAccount/deleteAccount` 已提供。 */
  deleteAccount(password?: string, reason?: string): Promise<Envelope<DeleteAccountData>>
  /** 用系统浏览器打开授权页（走 `window.corumDesktop.openExternal`；不可用时返回 false）。 */
  openBrowser(url: string): Promise<boolean>
}

/** 初始快照：**什么都不知道**（首帧不假定已登录、也不假定已登出）。 */
export function initialView(): AccountView {
  return {
    status: 'unknown',
    profile: null,
    accessExpiresAt: null,
    cloudTier: 'unknown',
    error: null,
    message: null,
  }
}

/**
 * 已登出快照。
 *
 * 刻意把 `profile` / `accessExpiresAt` 一起清空：登出后活动栏与账户页必须**立刻**
 * 回到「未登录」，不许留下上一秒的 displayName（DT‑5②「无残影」）。
 *
 * @param notice - 失败码与人话（登出后仍要告诉用户「后端没收到通知」时用）。
 * @returns 未登录快照。
 */
export function signedOutView(notice?: { readonly code: string; readonly message: string }): AccountView {
  return {
    status: 'signedOut',
    profile: null,
    accessExpiresAt: null,
    cloudTier: 'unknown',
    error: notice?.code ?? null,
    message: notice?.message ?? null,
  }
}

/**
 * 由 `authStatus` 的结果得到快照。
 * @param authorized - 是否已登录。
 * @param profile - 已登录时的用户面。
 * @returns 新快照（`authorized:false` ⇒ 未登录，不是错误）。
 */
export function statusView(authorized: boolean, profile: AccountProfile | undefined): AccountView {
  if (!authorized || profile === undefined) return signedOutView()
  return {
    status: 'signedIn',
    profile,
    accessExpiresAt: null,
    cloudTier: 'unknown',
    error: null,
    message: null,
  }
}

/**
 * 由一次批准成功得到快照（device‑code 与邮箱密码两条路的终点都走它）。
 * @param profile - 用户面。
 * @param accessExpiresAt - access 到期时刻（epoch ms）。
 * @returns 已登录快照。
 */
export function authorizedView(profile: AccountProfile, accessExpiresAt: number | null): AccountView {
  return {
    status: 'signedIn',
    profile,
    accessExpiresAt,
    cloudTier: 'unknown',
    error: null,
    message: null,
  }
}

/** 一个极小的快照源（同步 flush；只有 getSnapshot / subscribe / set 三个动作）。 */
class ViewStore implements AccountSource {
  #view: AccountView
  #listeners = new Set<() => void>()

  constructor(initial: AccountView) {
    this.#view = initial
  }

  getSnapshot(): AccountView {
    return this.#view
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  /**
   * 提交新快照（**引用相同则不通知**，避免无谓重渲染）。
   * @param next - 新快照。
   */
  set(next: AccountView): void {
    if (next === this.#view) return
    this.#view = next
    // 先拷贝再遍历：订阅者在回调里退订不能让遍历漏掉其它订阅者。
    for (const listener of [...this.#listeners]) listener()
  }
}

/**
 * `accountState` 的实现。
 *
 * 装配面：`ctx.plugin(AccountStateServiceImpl, ctx.connection)`（见 `./index.ts`）。
 * 服务名 `accountState` 由 `super(ctx, ACCOUNT_STATE_SERVICE)` 注册；同名重复注册是
 * cordis 的硬错，所以本插件**只在自己的 apply 里注册一次**（幂等由 loader 的 entry
 * 唯一性保证，不再写 `ctx.get(...)` 探活——那正是红线 4 要消灭的形态）。
 */
export class AccountStateServiceImpl extends Service implements AccountStateFace {
  /** 需要 `connection`（RPC 载体）。**没有其它必需服务**：凭据在 host 进程里。 */
  static inject: string[] = ['connection']

  // 注意：这里**不能用 JS `#private` 字段**。cordis 把服务实例包成代理，消费方经
  // `ctx.accountState.<method>()` 调用时 getter/方法的 `this` 是**代理**而非声明私有
  // 字段的类实例 ⇒ `#` 的 brand 校验抛「Cannot read private member …」（Step 6 真机
  // 终验抓到的启动崩溃 P0）。TS `private` 只在编译期收窄、运行时擦除，无 brand 问题。
  private readonly store = new ViewStore(initialView())
  private readonly client: AccountClient
  private ensured = false
  private ensuring: Promise<void> | null = null

  /**
   * @param ctx - client root context。
   * @param connection - 官方 connection 服务（`ctx.connection`）。
   */
  constructor(ctx: Context, connection: ConnectionHandle) {
    super(ctx, ACCOUNT_STATE_SERVICE)
    this.client = createAccountClient(connection)
  }

  get view(): AccountSource {
    return this.store
  }

  async ensure(): Promise<void> {
    if (this.ensured) return
    if (this.ensuring !== null) return await this.ensuring
    this.ensuring = this.runEnsure()
    try {
      await this.ensuring
    } finally {
      this.ensuring = null
      this.ensured = true
    }
  }

  /**
   * 首次探测。
   *
   * 失败**不算异常**：新装机器没有凭据（host 回 `not-signed-in`）、联调机连不上云端
   * （回 `network`）都是合法处境。此时按未登录呈现并记下原因，绝不写 console
   * （DT‑5⑤ / DT‑6⑧ 的「零 console error」判据）。
   * @returns 完成即 resolve。
   */
  private async runEnsure(): Promise<void> {
    const result = await this.client.authStatus()
    if (!result.ok) {
      this.store.set(signedOutView({ code: result.error, message: result.message }))
      return
    }
    this.store.set(statusView(result.data.authorized, result.data.user))
  }

  async reload(): Promise<Envelope<GetProfileData>> {
    const result = await this.client.getProfile()
    if (result.ok) {
      this.store.set(authorizedView(result.data.user, result.data.accessExpiresAt))
    } else if (result.error === 'not-signed-in' || result.error === 'unauthorized' || result.error === 'invalid-grant') {
      // 身份已失效 ⇒ 回落未登录（否则界面会停在「已登录但每个动作都失败」）。
      this.store.set(signedOutView({ code: result.error, message: result.message }))
    } else {
      this.store.set({ ...this.store.getSnapshot(), error: result.error, message: result.message })
    }
    return result
  }

  async authStart(request: { readonly deviceName?: string; readonly platform?: string } = {}): Promise<Envelope<AuthStartData>> {
    return await this.client.authStart(request)
  }

  async pollDevice(deviceCode: string): Promise<Envelope<AuthPollData>> {
    const result = await this.client.authPoll(deviceCode)
    if (result.ok && result.data.status === 'authorized') {
      this.store.set(authorizedView(result.data.user, result.data.accessExpiresAt))
    }
    return result
  }

  async refresh(force = false): Promise<Envelope<RefreshData>> {
    const before = this.store.getSnapshot()
    if (before.status === 'signedIn') this.store.set({ ...before, status: 'refreshing' })
    const result = await this.client.refresh(force ? { force: true } : {})
    const current = this.store.getSnapshot()
    if (result.ok) {
      this.store.set({ ...current, status: current.profile === null ? 'signedOut' : 'signedIn', accessExpiresAt: result.data.accessExpiresAt, error: null, message: null })
    } else if (result.error === 'invalid-grant' || result.error === 'not-signed-in') {
      this.store.set(signedOutView({ code: result.error, message: result.message }))
    } else {
      this.store.set({ ...current, status: current.profile === null ? 'signedOut' : 'signedIn', error: result.error, message: result.message })
    }
    return result
  }

  async signOut(allDevices = false): Promise<Envelope<SignOutData>> {
    // 乐观回落：本机凭据的清理由 host 在 RPC 里完成，但界面的「已登出」不等后端往返
    // （DT‑5②：登出后立刻回落，无残影）。
    this.store.set(signedOutView())
    const result = await this.client.signOut(allDevices ? { allDevices: true } : {})
    if (!result.ok) this.store.set(signedOutView({ code: result.error, message: result.message }))
    return result
  }

  async updateProfile(patch: ProfilePatch): Promise<Envelope<UpdateProfileData>> {
    const result = await this.client.updateProfile(patch)
    if (result.ok) {
      const current = this.store.getSnapshot()
      this.store.set({ ...authorizedView(result.data.user, current.accessExpiresAt), status: 'signedIn' })
    }
    return result
  }

  async changePassword(request: { readonly oldPassword: string; readonly newPassword: string }): Promise<Envelope<ChangePasswordData>> {
    const result = await this.client.changePassword(request)
    // A‑r 成功后服务端吊销全部 refresh（含本机）⇒ 界面必须立刻按未登录处理。
    if (result.ok && result.data.signedOut) this.store.set(signedOutView())
    return result
  }

  async login(email: string, password: string): Promise<Envelope<GetProfileData>> {
    const result = await this.client.login({ email, password })
    if (result.ok) this.store.set(authorizedView(result.data.user, result.data.accessExpiresAt))
    return result
  }

  async listSessions(): Promise<Envelope<AccountSessionsData>> {
    return await this.client.listSessions()
  }

  async listMyPlugins(): Promise<Envelope<MyPluginsData>> {
    return await this.client.listMyPlugins()
  }

  async marketCategories(): Promise<Envelope<MarketCategoriesData>> {
    return await this.client.marketCategories()
  }

  // DT‑9：评分评论。四个方法都**不改本服务的快照**（`view` 只描述登录态；评论是市场侧
  // 数据，不属于账户状态）——所以这里不做乐观更新，由调用方在拿到结果后自己重拉列表。
  async listReviews(pluginName: string): Promise<Envelope<ReviewsData>> {
    return await this.client.listReviews(pluginName)
  }

  async submitReview(request: SubmitReviewRequest): Promise<Envelope<ReviewData>> {
    return await this.client.submitReview(request)
  }

  async editReview(request: EditReviewRequest): Promise<Envelope<ReviewData>> {
    return await this.client.editReview(request)
  }

  async deleteReview(reviewId: string): Promise<Envelope<DeleteReviewData>> {
    return await this.client.deleteReview(reviewId)
  }

  async deleteAccount(password?: string, reason?: string): Promise<Envelope<DeleteAccountData>> {
    const result = await this.client.deleteAccount({
      ...(password === undefined ? {} : { password }),
      ...(reason === undefined ? {} : { reason }),
    })
    // 注销进冷静期：服务端已把账号标 deleted_pending，token 也可能被吊销 ⇒ 未登录。
    if (result.ok) this.store.set(signedOutView())
    return result
  }

  async openBrowser(url: string): Promise<boolean> {
    const bridge = readDesktopBridge()
    if (bridge?.openExternal === undefined) return false
    try {
      const opened = await bridge.openExternal(url)
      return opened.ok === true
    } catch {
      return false
    }
  }
}

/** 本包用到的桌面桥能力（**只用 `openExternal` 一个方法**，缺席即降级）。 */
interface DesktopBridge {
  openExternal?: (url: string) => Promise<{ ok: boolean; error?: string }>
}

/**
 * 读 `window.corumDesktop`（**不做全局 `Window` 声明合并**）。
 *
 * 为什么用结构断言而不是 `declare global`：仓内已有好几份 `window.corumDesktop?: …`
 * 的声明合并（`corum-ui-base/client/platform-paths`、`corum-session-archive/client/bridge`、
 * `corum-issue-reporter-ui/client/bridge`），每份只声明自己用到的方法。同一个 TypeScript
 * 程序里看到两份不同形状的合并会报 2717「Subsequent property declarations must have the
 * same type」——而任何同时消费其中两包的 bundle 都会撞上。结构断言把这份类型面**关在
 * 本文件里**，不与任何人合并。
 *
 * @returns 桥对象或 undefined（纯 web 构建 / 老 preload）。
 */
function readDesktopBridge(): DesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { corumDesktop?: DesktopBridge }).corumDesktop
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 云端账户状态（跨 bundle 单例；消费方经 `inject: ['accountState']` 取）。 */
    accountState: AccountStateFace
  }
}