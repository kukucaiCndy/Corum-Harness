/**
 * `account/*` RPC 面的线上形状（DT‑1 的 API 面）。
 *
 * 与云端契约**不复制第二份**：用户面 `Me`、改资料入参、改密入参直接 `import type`
 * 自 `@corum/corum-cloud-contract`（X‑1 唯一例外，见 `reference/risks-redlines.md`）。
 * 只**类型**引用 ⇒ 运行期不引入 zod，也不把服务端依赖拖进桌面闭包。
 *
 * 信封是 {@link Envelope}：`{ok:true,data}` / `{ok:false,error,message}`。
 *
 * @module @corum/corum-account/types
 */

import type {
  ChangePasswordRequest,
  CloudSession,
  DeleteAccountRequest,
  LoginRequest,
  Me,
  MarketCategory,
  MyPlugin,
  ProfileUpdateRequest,
} from '@corum/corum-cloud-contract'

export type {
  ChangePasswordRequest,
  CloudSession,
  DeleteAccountRequest,
  LoginRequest,
  MarketCategory,
  Me,
  MyPlugin,
  ProfileUpdateRequest,
}

/**
 * `authStart` 入参（A‑m）。
 *
 * 两个字段都可选：缺省由 host 自己补（`deviceName` = 本机名，`platform` = `process.platform`），
 * 于是 UI 只需 `authStart({})`。
 */
export interface AuthStartRequest {
  readonly deviceName?: string
  readonly platform?: string
}

/** `authStart` 结果（A‑m 的六字段 + 服务端下发的轮询间隔基准）。 */
export interface AuthStartData {
  readonly deviceCode: string
  readonly userCode: string
  readonly verificationUri: string
  readonly verificationUriComplete: string
  /** 票有效期（秒，10 分钟口径）。 */
  readonly expiresIn: number
  /** 轮询间隔**基准**（秒）。`slow_down` 在这个值上 +5，不写死 5。 */
  readonly interval: number
}

/**
 * `authPoll` 结果（A‑n）。
 *
 * 三种成功态 + 终结失败码（`expired_token` / `access_denied` 走失败信封，
 * `network` / `timeout` 也走失败信封但**可重试**）。
 */
export type AuthPollData =
  | { readonly status: 'pending' }
  | { readonly status: 'slow_down'; readonly interval: number }
  | { readonly status: 'authorized'; readonly user: Me; readonly accessExpiresAt: number | null }

/** `authStatus` 结果：`authorized:false` 是正常态，不是错误。 */
export interface AuthStatusData {
  readonly authorized: boolean
  /** 已登录时的用户面。 */
  readonly user?: Me
  /** 为什么判未登录（`not-signed-in` / `invalid-token`）。 */
  readonly reason?: string
}

/** `signOut` 入参：`allDevices` 为真时吊销该用户全部 refresh（A‑f）。 */
export interface SignOutRequest {
  readonly allDevices?: boolean
}

/** `signOut` 结果。 */
export interface SignOutData {
  /** 本地两条 ref 是否确实被清掉（凭据服务缺席时为 false）。 */
  readonly cleared: boolean
  /** 账号面登出请求是否被后端接受（网络失败不影响本地登出）。 */
  readonly remote: 'revoked' | 'skipped' | 'unreachable'
}

/** `refresh` 入参：`force` 为真时不等过期也换一对（手动「刷新登录」）。 */
export interface RefreshRequest {
  readonly force?: boolean
}

/** `refresh` 结果（**不回 token**：token 只在内存与凭据库之间流动）。 */
export interface RefreshData {
  /** 本次是否真的走了一次刷新（未过期且未 force 时为 false）。 */
  readonly refreshed: boolean
  /** 新 access token 的到期时刻（epoch ms；JWT 无 `exp` 时为 null）。 */
  readonly accessExpiresAt: number | null
}

/** `getProfile` 结果（B‑a 的 `Me` + 本地到期时刻）。 */
export interface GetProfileData {
  readonly user: Me
  readonly accessExpiresAt: number | null
}

/** `updateProfile` 结果（B‑b 回更新后的 `Me`，本插件同时刷新本地快照）。 */
export interface UpdateProfileData {
  readonly user: Me
  /** 这次改动是否已写进本地 profile 快照（凭据服务缺席时 false）。 */
  readonly snapshotSaved: boolean
}

/** `changePassword` 结果（A‑r 服务端会吊销全部 refresh ⇒ 本地随即视为未登录）。 */
export interface ChangePasswordData {
  readonly signedOut: boolean
}

/**
 * `login` 结果（A‑d 邮箱密码登录）。
 *
 * 与 {@link GetProfileData} **同形**（用户面 + 本地到期时刻）：登录成功后本地已经落盘，
 * 对调用方来说「刚登录」与「再拉一次资料」是同一个视图 ⇒ 不发明第二种形状。
 */
export type LoginData = GetProfileData

/** `listSessions` 结果（A‑g 出参是**裸数组**，这里包一层命名键，便于以后加分页字段）。 */
export interface ListSessionsData {
  readonly sessions: readonly CloudSession[]
}

/**
 * `deleteAccount` 结果（A‑p）。
 *
 * 只回**冷静期截止时刻**（后端是唯一真值）：客户端不能按「现在 + 14 天」自己算——
 * 算出来的日期一旦与真实排期不一致，用户看到的就是一条假承诺。
 */
export interface DeleteAccountData {
  /** 到期执行时刻（ISO‑8601 UTC 毫秒字符串）；后端没给时为 null。 */
  readonly scheduledAt: string | null
}

/** `cancelDeletion` 结果（A‑q）：撤销成功即回到可登录态，排期清空。 */
export interface CancelDeletionData {
  readonly status: 'active'
  readonly deletionScheduledAt: null
}

/** `listMyPlugins` 结果（M‑d 出参是裸数组，这里同样包一层命名键）。 */
export interface ListMyPluginsData {
  readonly plugins: readonly MyPlugin[]
}

/**
 * `marketCategories` 结果（M‑f 出参是裸数组，这里同样包一层命名键）。
 *
 * `count` 是**插件数**（不是版本数），后端口径：空分类返回 0、按 `sort_order` 稳定排序。
 * 渲染层只负责按 `id/label/count` 画 chips，不自己数。
 */
export interface MarketCategoriesData {
  readonly categories: readonly MarketCategory[]
}
