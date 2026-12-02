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
  RatingDistribution,
  Review,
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
  RatingDistribution,
  Review,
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

// ── DT‑9（Step 7）：评分评论的 host 转发面（api.md §5.6 R‑a ~ R‑d）───────────

/**
 * `listReviews` 结果（R‑a 的四个聚合/列表字段 + 两个**渲染必需的判定位**）。
 *
 * 前四个字段逐字来自云端（`reviewsResponseSchema`）：`average` 在 0 条评论时是
 * **`null` 而不是 0**（契约 `review.ts` 写死：0 会读成「大家都打了 0 星」）。
 *
 * 后两个字段是 host 侧算的，渲染层无法自己算：
 * - `mineReviewId`：R‑a 的 `author` 是**展示字符串**（契约明确不给 user id），
 *   所以「哪一条是我的」只能由 host 结合本地身份判定（详见 `account-core` 的口径）；
 * - `viewerIsAuthor`：作者不能评自己的插件（R‑b `403 self_review`），
 *   而 R‑a 出参里没有任何「谁发布的」字段 ⇒ 由 host 拿 `GET /plugins/mine` 对包名判定。
 */
export interface ReviewsData {
  /** 星级均值 0–5；**0 条评论时为 `null`**。 */
  readonly average: number | null
  /** 可见评论数（全量口径，不是这一页的长度）。 */
  readonly count: number
  /** 星级分布（键是字符串化的星级）。 */
  readonly distribution: RatingDistribution
  /** 这一页的评论。 */
  readonly reviews: readonly Review[]
  /** 当前登录用户在本插件下的评论 id（未登录 / 没评过时为 `null`）。 */
  readonly mineReviewId: string | null
  /** 当前登录用户**是不是本插件的发布者**（是 ⇒ 不显示评分入口）。 */
  readonly viewerIsAuthor: boolean
}

/**
 * `submitReview` 入参（R‑b）。一用户一插件一条：重复提交 = **覆盖** + 推 `updated_at`。
 *
 * 服务端两条前置拒因（都以 `error` 码透传，渲染层据此分支，不解析文案）：
 * `self_review`（作者评自己，`403`）/ `email_unverified`（邮箱未验证，`403`）。
 */
export interface SubmitReviewRequest {
  /** 要评的市场包名。 */
  readonly pluginName: string
  /** 星级 1–5。 */
  readonly rating: number
  /** 评论正文（1–5000 字）。 */
  readonly body: string
}

/** `submitReview` / `editReview` 的共同结果（两端点都回 `{review}`）。 */
export interface ReviewData {
  readonly review: Review
}

/** `editReview` 入参（R‑c，仅本人；两个字段都可单独改，但至少要给一个）。 */
export interface EditReviewRequest {
  readonly reviewId: string
  readonly rating?: number
  readonly body?: string
}

/** `deleteReview` 入参（R‑d，仅本人）。 */
export interface DeleteReviewRequest {
  readonly reviewId: string
}

/**
 * `deleteReview` 结果。
 *
 * 云端回 `204` 无体（软删 `status='hidden'`），host 只能自报语义 ⇒ `deleted: true`
 * 表示「服务端接受了这次删除」，不是说行被物理删掉了。
 */
export interface DeleteReviewData {
  readonly deleted: true
}
