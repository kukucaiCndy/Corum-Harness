/**
 * `createAccountClient(connection)` —— `corumAccount/*` RPC 的**薄包装**（DT‑3）。
 *
 * ## 职责边界
 *
 * 只做三件事：**组 wire 载荷**、**拆双层信封**、**把异常收敛成失败信封**。
 * 不持状态、不排队、不重试（退避属于调用方的状态机，见 `device-flow.ts`）。
 *
 * ## 双层信封
 *
 * 传输层给一层（`ConnectionRpcResult`：`{ok,value}` / `{ok,error:{code,message}}`），
 * host 侧再给一层（`Envelope`：`{ok,data}` / `{ok,error,message}`）。本模块把传输层
 * 折成 host 层同形的失败（`error = result.error.code`），于是调用方只需认一种形状。
 *
 * ## 为什么 `args` 永远是对象
 *
 * 网关按形参名解析 `@Remote` 方法（`gateway/signature-invalid` 的另一半），wire 上
 * 形参一律包在 `{ args: {...} }` 里；零形参方法发 `{ args: {} }`
 * （与 `makeCorumRpcCall` 的既有形态逐字相同）。
 *
 * @module @corum/corum-ui-account/client
 */

import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'

import type {
  AccountSessionsData,
  AuthPollData,
  AuthStartData,
  AuthStatusData,
  ChangePasswordData,
  ChangePasswordRequest,
  DeleteAccountData,
  DeleteReviewData,
  EditReviewRequest,
  Envelope,
  GetProfileData,
  LoginRequest,
  MarketCategoriesData,
  MyPluginsData,
  ProfilePatch,
  RefreshData,
  RefreshRequest,
  ReviewData,
  ReviewsData,
  SignOutData,
  SignOutRequest,
  SubmitReviewRequest,
  UpdateProfileData,
} from './types.ts'

/**
 * 账户 RPC 面（client 侧）。
 *
 * 十七个方法与 host `@Remote` 面**一一对应**（DT‑1 八个 + DT‑6 五个 + DT‑8 的
 * `marketCategories` + DT‑9 的 `listReviews` / `submitReview` / `editReview` / `deleteReview`）。
 * DT‑6 期间这里曾有「host 面尚未提供，先写死客户端形状」的注释，host 侧早在 `de2b867e`
 * 就补齐了 —— 那段陈旧描述已在 Step 7 清除，避免后来的人以为这些方法是空壳。
 */
export interface AccountClient {
  authStart(request?: AuthStartRequestLike): Promise<Envelope<AuthStartData>>
  authPoll(deviceCode: string): Promise<Envelope<AuthPollData>>
  authStatus(): Promise<Envelope<AuthStatusData>>
  signOut(request?: SignOutRequest): Promise<Envelope<SignOutData>>
  refresh(request?: RefreshRequest): Promise<Envelope<RefreshData>>
  getProfile(): Promise<Envelope<GetProfileData>>
  updateProfile(request: ProfilePatch): Promise<Envelope<UpdateProfileData>>
  changePassword(request: ChangePasswordRequest): Promise<Envelope<ChangePasswordData>>
  login(request: LoginRequest): Promise<Envelope<GetProfileData>>
  listSessions(): Promise<Envelope<AccountSessionsData>>
  listMyPlugins(): Promise<Envelope<MyPluginsData>>
  /** 市场分类（M‑f，零形参 ⇒ wire 上 `{args:{}}`）。 */
  marketCategories(): Promise<Envelope<MarketCategoriesData>>
  /** 某插件的评分与评论（R‑a，**单标量**形参 ⇒ wire 上 `{args:{pluginName}}`）。 */
  listReviews(pluginName: string): Promise<Envelope<ReviewsData>>
  /** 提交/覆盖自己的评论（R‑b，单对象形参 ⇒ `{args:{request:…}}`）。 */
  submitReview(request: SubmitReviewRequest): Promise<Envelope<ReviewData>>
  /** 改自己的评论（R‑c）。 */
  editReview(request: EditReviewRequest): Promise<Envelope<ReviewData>>
  /** 删自己的评论（R‑d，服务端软删）。 */
  deleteReview(reviewId: string): Promise<Envelope<DeleteReviewData>>
  deleteAccount(request?: { readonly password?: string; readonly reason?: string }): Promise<Envelope<DeleteAccountData>>
}

/** `authStart` 的可选入参（未提供时 host 自己补设备名/平台）。 */
type AuthStartRequestLike = {
  readonly deviceName?: string
  readonly platform?: string
}

/**
 * 把传输层结果折成 host 层信封。
 *
 * @param result - `connection.rpc.call` 的返回值。
 * @param method - 方法名（只进错误文案，便于定位是哪一侧缺方法）。
 * @returns host 形信封。
 */
function unwrap(result: unknown, method: string): Envelope<unknown> {
  const transport = result as
    | { readonly ok: true; readonly value?: unknown }
    | { readonly ok: false; readonly error?: { readonly code?: unknown; readonly message?: unknown } }
    | undefined
  if (transport === undefined || typeof transport !== 'object') {
    return { ok: false, error: 'bad-envelope', message: `corumAccount/${method} 没有返回结果` }
  }
  if (!transport.ok) {
    const code = typeof transport.error?.code === 'string' ? transport.error.code : 'transport'
    const message = typeof transport.error?.message === 'string' ? transport.error.message : '传输层失败'
    return { ok: false, error: code, message }
  }
  const value = transport.value
  if (value === null || typeof value !== 'object' || typeof (value as { ok?: unknown }).ok !== 'boolean') {
    return { ok: false, error: 'bad-envelope', message: `corumAccount/${method} 的返回不是信封` }
  }
  return value as Envelope<unknown>
}

/**
 * 构造账户 RPC 客户端。
 *
 * @param connection - 官方 client connection 服务（`ctx.connection`）。
 * @returns 十七个方法的薄包装（**永不抛**：一切失败都是失败信封）。
 */
export function createAccountClient(connection: ConnectionHandle): AccountClient {
  /**
   * 一次 `corumAccount/<method>` 调用。
   * @param method - RPC 方法名（wire 上是 `corumAccount/<method>`）。
   * @param args - 形参对象（零形参传 `{}`）。
   * @returns host 形信封；**不抛**。
   */
  async function call<T>(method: string, args: object): Promise<Envelope<T>> {
    try {
      const result = await connection.rpc.call('/api', `corumAccount/${method}`, { args })
      return unwrap(result, method) as Envelope<T>
    } catch (error) {
      // `connection.rpc.call` 极少 reject（传输层内部已折成 !ok），但一旦 reject
      // （例如连接世代切换时），也不能让它冒成未捕获的 promise 拒绝 —— 那会变成
      // 控制台里的红字，而「零 console error」是 DT‑5⑤ / DT‑6⑧ 的硬判据。
      return { ok: false, error: 'transport', message: error instanceof Error ? error.message : String(error) }
    }
  }

  // 单对象形参的方法（host 侧形参名都是 `request`）必须把载荷**包在形参名下**：
  // typert 描述符按形参名生成（`updateProfile(request)` ⇒ 期望顶层键 `request`），
  // 扁平塞载荷会报 `args fields do not match the descriptor: unexpected …`
  // （Step 6 真机终验的 A/B 缺陷）。零形参发 `{}`，单标量形参按名（`authPoll` 的 deviceCode）。
  return {
    authStart: async (request = {}) => await call<AuthStartData>('authStart', { request }),
    authPoll: async (deviceCode) => await call<AuthPollData>('authPoll', { deviceCode }),
    authStatus: async () => await call<AuthStatusData>('authStatus', {}),
    signOut: async (request = {}) => await call<SignOutData>('signOut', { request }),
    refresh: async (request = {}) => await call<RefreshData>('refresh', { request }),
    getProfile: async () => await call<GetProfileData>('getProfile', {}),
    updateProfile: async (request) => await call<UpdateProfileData>('updateProfile', { request }),
    changePassword: async (request) => await call<ChangePasswordData>('changePassword', { request }),
    login: async (request) => await call<GetProfileData>('login', { request }),
    listSessions: async () => await call<AccountSessionsData>('listSessions', {}),
    listMyPlugins: async () => await call<MyPluginsData>('listMyPlugins', {}),
    marketCategories: async () => await call<MarketCategoriesData>('marketCategories', {}),
    // DT‑9：`listReviews` 是**单标量**形参（host 声明 `listReviews(pluginName)`）⇒ 按名发；
    // 其余三个是单对象形参 `request` ⇒ 必须把载荷包在 `request` 下（见上面那段注释）。
    listReviews: async (pluginName) => await call<ReviewsData>('listReviews', { pluginName }),
    submitReview: async (request) => await call<ReviewData>('submitReview', { request }),
    editReview: async (request) => await call<ReviewData>('editReview', { request }),
    deleteReview: async (reviewId) => await call<DeleteReviewData>('deleteReview', { request: { reviewId } }),
    deleteAccount: async (request = {}) => await call<DeleteAccountData>('deleteAccount', { request }),
  }
}