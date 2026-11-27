/**
 * `account/*` RPC 面（DT‑1）——**只声明 wire 形状**，本体在 `account-core.ts`。
 *
 * ## 线上形状（客户端 `connection.rpc.call('/api', 'corumAccount/<m>', { args })`）
 *
 * | method | 形参（wire 字段名 = 形参名） | 端点 | 成功 `data` |
 * |---|---|---|---|
 * | `authStart` | `request`（`{deviceName?, platform?}`） | `POST /api/v1/auth/device/code` | `AuthStartData` |
 * | `authPoll` | `deviceCode`（字符串） | `POST /api/v1/auth/device/token` | `AuthPollData` |
 * | `authStatus` | —（无参） | `GET /api/v1/me`（有 token 时） | `AuthStatusData` |
 * | `signOut` | `request`（`{allDevices?}`） | `POST /api/v1/auth/logout` + 清 ref | `SignOutData` |
 * | `refresh` | `request`（`{force?}`） | `POST /api/v1/auth/refresh`（锁内） | `RefreshData` |
 * | `getProfile` | —（无参） | `GET /api/v1/me` | `GetProfileData` |
 * | `updateProfile` | `request`（`ProfileUpdateRequest`） | `PATCH /api/v1/me` | `UpdateProfileData` |
 * | `changePassword` | `request`（`{oldPassword,newPassword}`） | `POST /api/v1/me/password` | `ChangePasswordData` |
 * | `login` | `request`（`{email,password,deviceName?,platform?}`） | `POST /api/v1/auth/login` | `LoginData` |
 * | `listSessions` | —（无参） | `GET /api/v1/auth/sessions` | `ListSessionsData` |
 * | `deleteAccount` | `request`（`{password?,reason?}`） | `DELETE /api/v1/account`（`202` 冷静期） | `DeleteAccountData` |
 * | `cancelDeletion` | —（无参） | `POST /api/v1/account/cancel-deletion` | `CancelDeletionData` |
 * | `listMyPlugins` | —（无参） | `GET /api/v1/plugins/mine` | `ListMyPluginsData` |
 * | `marketCategories` | —（无参） | `GET /api/v1/market/categories` | `MarketCategoriesData` |
 * | `listReviews` | `pluginName`（字符串） | `GET /api/v1/market/plugins/:name/reviews` | `ReviewsData` |
 * | `submitReview` | `request`（`{pluginName,rating,body}`） | `POST /api/v1/market/plugins/:name/reviews` | `ReviewData` |
 * | `editReview` | `request`（`{reviewId,rating?,body?}`） | `PATCH /api/v1/market/reviews/:id` | `ReviewData` |
 * | `deleteReview` | `request`（`{reviewId}`） | `DELETE /api/v1/market/reviews/:id` | `DeleteReviewData` |
 *
 * 前八个是 DT‑1 的冻结面；后五个是 DT‑6 追加的（`login` 解锁设置面①的邮箱密码登录，
 * `listSessions` / `deleteAccount` / `cancelDeletion` 解锁⑥的会话与注销区，
 * `listMyPlugins` 解锁「我的发布」）；`marketCategories` 属 DT‑8；末尾四个属 DT‑9
 * （评分评论的 host 转发面，api.md §5.6 R‑a ~ R‑d）。
 *
 * ## 形参的硬约束（照抄网关实现，不是风格偏好）
 *
 * `@Remote` 方法的形参**只能**是普通标识符：网关用 `Function.prototype.toString` 解析形参名
 * （`dsh-api-gateway/lib/index.js:1010-1039`），**解构 / 默认值 / rest 一律 `gateway/signature-invalid`**。
 * 所以「一个方法一个对象入参」落成 `updateProfile(request)` 而**不是** `updateProfile({ patch })`；
 * 无入参的方法是零形参（`authStatus()`），wire 上是 `{ args: {} }`。
 *
 * 这一层刻意薄到只剩「一行转发」：换掉它是纯 transport 动作，语义改动一律落在 core。
 *
 * @module @corum/corum-account/account-service
 */

import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

import { AccountCore } from './account-core.ts'
import type { FetchLike } from './cloud-api.ts'
import type { Envelope } from './envelope.ts'
import type { CredentialSeam, TokenStore } from './token-store.ts'
import type {
  AuthPollData,
  AuthStartData,
  AuthStartRequest,
  AuthStatusData,
  CancelDeletionData,
  ChangePasswordData,
  ChangePasswordRequest,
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
  ProfileUpdateRequest,
  RefreshData,
  RefreshRequest,
  ReviewsData,
  ReviewData,
  SignOutData,
  SignOutRequest,
  SubmitReviewRequest,
  UpdateProfileData,
} from './types.ts'

/**
 * cordis 服务键 / RPC 命名空间（`corumAccount/<method>`）。
 *
 * **为什么不是 `account`**：官方 `@deepseek-ai/dsh-api-account-controller` 已占用 `/api`
 * 的 `account` wire 命名空间（`super(ctx,'accountController',{namespace:'account'})`），
 * 其 `signOut(client)` 等方法会与本 fork 的同名方法**争用描述符**——Step 6 真机终验抓到
 * `account/signOut` 被官方描述符抢走（报 `missing "client"`），登出实际不生效（安全相关）。
 * 只校验 cordis 服务名不冲突是不够的，**wire 命名空间**也必须独立。故用 `corumAccount`。
 */
export const ACCOUNT_SERVICE = 'corumAccount'

/** 构造参数（测试注入点：`fetch` / 时钟 / 现成 store；生产不传）。 */
export interface AccountServiceOptions {
  /** `fetch` 实现（测试注入；默认全局 `fetch`）。 */
  readonly fetch?: FetchLike
  /** 出站基址解析（默认 `CORUM_CLOUD_BASE_URL` → `http://127.0.0.1:8787`）。 */
  readonly baseUrlOf?: () => string
  /** 时钟。 */
  readonly now?: () => number
  /** 注入现成的 {@link TokenStore}（测试用）。 */
  readonly tokenStore?: TokenStore
}

/**
 * 云端账户服务（host 半）。
 *
 * 无持久状态：device‑code 的轮询间隔基准在 core 里（`slow_down` 要在它上面 +5），
 * token / 用户面都在凭据库里（见 `token-store.ts`）。
 */
export class AccountService extends TypertRemoteService {
  /** 依赖由插件层声明（见 `index.ts`）；credentials 是**可选** seam，刻意不进 inject。 */
  static inject: string[] = []

  private readonly core: AccountCore

  constructor(ctx: Context, options: AccountServiceOptions = {}) {
    super(ctx, ACCOUNT_SERVICE)
    this.core = new AccountCore({ credentials: () => this.credentialsOf(), ...options })
  }

  /**
   * 现取凭据服务（**刻意不进 inject**）。
   *
   * 理由与 `corum-issue-reporter-ui/src/index.ts:277-281` 同构：credentials 可能在本插件**之后**
   * 装配，而「账户插件先起来、凭据插件后到」是合法组合——放进 `inject` 会让整块账户面因为
   * 一个可选 seam 而拒绝装配。缺席时相关方法返回 `no-credentials` 信封，而不是让插件不出现。
   * @returns 凭据服务的最小结构面，或 undefined。
   */
  private credentialsOf(): CredentialSeam | undefined {
    // cordis 的服务查询返回宽类型；这是**唯一**一处收窄点（结构面见 CredentialSeam）。
    return this.ctx.get('credentials') as CredentialSeam | undefined
  }

  /** 申请 device code（A‑m）。 @param request - 设备名/平台（缺省由 host 补）。 */
  @Remote('authStart')
  async authStart(request: AuthStartRequest): Promise<Envelope<AuthStartData>> {
    return this.core.authStart(request)
  }

  /** 轮询授权结果（A‑n）。 @param deviceCode - `authStart` 给的票。 */
  @Remote('authPoll')
  async authPoll(deviceCode: string): Promise<Envelope<AuthPollData>> {
    return this.core.authPoll(deviceCode)
  }

  /** 授权状态（`authorized:false` 是正常态）。 */
  @Remote('authStatus')
  async authStatus(): Promise<Envelope<AuthStatusData>> {
    return this.core.authStatus()
  }

  /** 登出（先远端吊销、再清本地两条 ref）。 @param request - `{allDevices?}`。 */
  @Remote('signOut')
  async signOut(request: SignOutRequest): Promise<Envelope<SignOutData>> {
    return this.core.signOut(request)
  }

  /** 手动刷新（`force` 才强制换票）。 @param request - `{force?}`。 */
  @Remote('refresh')
  async refresh(request: RefreshRequest): Promise<Envelope<RefreshData>> {
    return this.core.refresh(request)
  }

  /** 拉当前用户面（B‑a）。 */
  @Remote('getProfile')
  async getProfile(): Promise<Envelope<GetProfileData>> {
    return this.core.getProfile()
  }

  /** 改资料（B‑b）。 @param request - 契约的 `ProfileUpdateRequest`。 */
  @Remote('updateProfile')
  async updateProfile(request: ProfileUpdateRequest): Promise<Envelope<UpdateProfileData>> {
    return this.core.updateProfile(request)
  }

  /** 改密码（A‑r，成功后本地切未登录）。 @param request - `{oldPassword,newPassword}`。 */
  @Remote('changePassword')
  async changePassword(request: ChangePasswordRequest): Promise<Envelope<ChangePasswordData>> {
    return this.core.changePassword(request)
  }

  /** 邮箱密码登录（A‑d，成功后与 device‑code 登录同路径落盘）。 @param request - `{email,password,deviceName?,platform?}`。 */
  @Remote('login')
  async login(request: LoginRequest): Promise<Envelope<LoginData>> {
    return this.core.login(request)
  }

  /** 已授权设备列表（A‑g）。 */
  @Remote('listSessions')
  async listSessions(): Promise<Envelope<ListSessionsData>> {
    return this.core.listSessions()
  }

  /** 注销账号（A‑p，进冷静期）。 @param request - `{password?,reason?}`（OAuth‑only 账户免填密码）。 */
  @Remote('deleteAccount')
  async deleteAccount(request: DeleteAccountRequest): Promise<Envelope<DeleteAccountData>> {
    return this.core.deleteAccount(request)
  }

  /** 撤回注销（A‑q）。 */
  @Remote('cancelDeletion')
  async cancelDeletion(): Promise<Envelope<CancelDeletionData>> {
    return this.core.cancelDeletion()
  }

  /** 「我的发布」（M‑d `GET /plugins/mine`）。 */
  @Remote('listMyPlugins')
  async listMyPlugins(): Promise<Envelope<ListMyPluginsData>> {
    return this.core.listMyPlugins()
  }

  /**
   * 市场分类（M‑f）——**分类 chips 的唯一数据源**（DT‑8④）。
   *
   * 零形参 ⇒ wire 上是 `{args:{}}`（网关按形参名解析，无参就是空对象）。
   * 为什么放在 `corumAccount` 而不是 plugin-manager：云基址解析（`CORUM_CLOUD_BASE_URL`
   * → 默认 `127.0.0.1:8787`）与出网客户端都在本插件里，另起一份等于多一个云端配置口。
   */
  @Remote('marketCategories')
  async marketCategories(): Promise<Envelope<MarketCategoriesData>> {
    return this.core.marketCategories()
  }

  // ── DT‑9：评分评论转发（api.md §5.6 R‑a ~ R‑d）────────────────────────
  //
  // 形参形状（网关按形参名解析，写成什么样 wire 就是什么样）：
  //  · `listReviews(pluginName)`  —— **单标量**形参 ⇒ 客户端发 `{args:{pluginName}}`
  //  · 其余三个都是**单对象**形参 `request` ⇒ 客户端必须发 `{args:{request:payload}}`
  //    （Step 6 真机抓到的 A/B 缺陷：扁平塞载荷会 `args fields do not match the descriptor`）
  //
  // 为什么四个方法都在 host 而不是渲染层直连云端：后端 `app.ts` 没有任何 CORS 头，
  // 且 R‑b/R‑c/R‑d 需要 Bearer（token 只在 host 的 `enc:v1` ref 里）⇒ 渲染层一条都发不出去。

  /**
   * R‑a 某插件的评分与评论（公开端点，未登录也能看）。
   * @param pluginName - 市场包名（单标量形参）。
   */
  @Remote('listReviews')
  async listReviews(pluginName: string): Promise<Envelope<ReviewsData>> {
    return this.core.listReviews(pluginName)
  }

  /**
   * R‑b 提交/覆盖自己的评论。拒因按码透传：`self_review` / `email_unverified`。
   * @param request - `{pluginName, rating, body}`。
   */
  @Remote('submitReview')
  async submitReview(request: SubmitReviewRequest): Promise<Envelope<ReviewData>> {
    return this.core.submitReview(request)
  }

  /**
   * R‑c 改自己的评论（服务端 `403 review_not_owned` 表示不是本人）。
   * @param request - `{reviewId, rating?, body?}`。
   */
  @Remote('editReview')
  async editReview(request: EditReviewRequest): Promise<Envelope<ReviewData>> {
    return this.core.editReview(request)
  }

  /**
   * R‑d 删自己的评论（服务端软删，`204`）。
   * @param request - `{reviewId}`。
   */
  @Remote('deleteReview')
  async deleteReview(request: DeleteReviewRequest): Promise<Envelope<DeleteReviewData>> {
    return this.core.deleteReview(request)
  }
}