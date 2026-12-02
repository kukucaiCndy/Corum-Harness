/**
 * `account/*` 的**客户端类型面**（DT‑3 / 红线 3）。
 *
 * ## 为什么这些类型是「本地复制」而不是从实现包 import
 *
 * 渲染层与 host 之间只有 wire（`connection.rpc.call('/api','account/<m>',{args})`），
 * 没有共享模块：从 `@corum/corum-account`（host 包）或 `@corum/corum-cloud-contract`
 * 拉类型会把「实现包」写进 UI 包的依赖面，下次任一侧改形状时两边一起编译、一起绿，
 * 而这正是红线 3 要避免的耦合。
 *
 * 所以这里按**消费方真正用到的字段**声明一遍窄接口：多出来的 wire 字段（例如服务端
 * 以后追加的列）在结构类型下会被自动忽略，少一个字段则在本包内立刻红——这正是我们想
 * 要的失败方向。
 *
 * ## 信封
 *
 * 一律 `{ok:true,data}` / `{ok:false,error,message}`（host 侧 `envelope.ts` 的唯一形状）。
 * **`error` 是字符串码**（`network` / `timeout` / `authorization_pending` / `access_denied`
 * / `expired_token` / `not-signed-in` / `no-credentials` / `bad-request` …），UI 按码分支，
 * 不解析 message 文案。
 *
 * @module @corum/corum-ui-account/types
 */

/** 用户面（B‑a `GET /me`；DT‑1 的 `Me` 在 UI 侧的窄化视图）。 */
export interface AccountProfile {
  readonly id: string
  readonly email: string
  readonly emailVerified: boolean
  readonly displayName: string
  readonly avatarUrl: string | null
  /** 个人简介（可空列 ⇒ nullable，不用 optional）。 */
  readonly bio: string | null
  readonly locale: string
  /** `user` / `admin`（P0 只有两种；UI 只用来判「是否可进审核台」，此处不枚举死）。 */
  readonly role: string
  readonly publisherName: string | null
  readonly createdAt: string
}

/** 统一信封：成功带 `data`，失败带码与人话。 */
export type Envelope<T> =
  | {
    readonly ok: true
    readonly data: T
  }
  | {
    readonly ok: false
    /** 失败码（见模块注释）。 */
    readonly error: string
    /** 人话（可以直接展示；**不含 token**）。 */
    readonly message: string
    /** 后端状态码（HTTP 分支才有）。 */
    readonly status?: number
    /** 后端字段级拒因。 */
    readonly details?: unknown
  }

/** `authStart` 入参：两项都可省，host 自己补（本机名 / `process.platform`）。 */
export interface AuthStartRequest {
  readonly deviceName?: string
  readonly platform?: string
}

/** `authStart` 结果（A‑m 六字段 + 轮询间隔**基准**）。 */
export interface AuthStartData {
  readonly deviceCode: string
  readonly userCode: string
  readonly verificationUri: string
  readonly verificationUriComplete: string
  /** 票有效期（秒，10 分钟口径）。 */
  readonly expiresIn: number
  /** 轮询间隔**基准**（秒）：`slow_down` 在这个值上 +5，不写死。 */
  readonly interval: number
}

/** `authPoll` 结果（A‑n）：三成功态 + 终结失败走 `Envelope` 的 err 分支。 */
export type AuthPollData =
  | { readonly status: 'pending' }
  | { readonly status: 'slow_down'; readonly interval: number }
  | {
    readonly status: 'authorized'
    readonly user: AccountProfile
    readonly accessExpiresAt: number | null
  }

/** `authStatus` 结果：`authorized:false` 是正常态，不是错误。 */
export interface AuthStatusData {
  readonly authorized: boolean
  readonly user?: AccountProfile
  /** 为什么判未登录（`not-signed-in` / `invalid-token`）。 */
  readonly reason?: string
}

/** `signOut` 入参。 */
export interface SignOutRequest {
  readonly allDevices?: boolean
}

/** `signOut` 结果。 */
export interface SignOutData {
  /** 本地两条凭据 ref 是否确实被清掉。 */
  readonly cleared: boolean
  /** 账号面登出请求是否被后端接受。 */
  readonly remote: 'revoked' | 'skipped' | 'unreachable'
}

/** `refresh` 入参。 */
export interface RefreshRequest {
  readonly force?: boolean
}

/** `refresh` 结果（**不回 token**）。 */
export interface RefreshData {
  readonly refreshed: boolean
  readonly accessExpiresAt: number | null
}

/** `getProfile` 结果。 */
export interface GetProfileData {
  readonly user: AccountProfile
  readonly accessExpiresAt: number | null
}

/** `updateProfile` 结果。 */
export interface UpdateProfileData {
  readonly user: AccountProfile
  readonly snapshotSaved: boolean
}

/** `changePassword` 结果。 */
export interface ChangePasswordData {
  readonly signedOut: boolean
}

/** `updateProfile` 入参（B‑b `PATCH /me`，只列 P0 用到的字段）。 */
export interface ProfilePatch {
  readonly displayName?: string
  readonly bio?: string
  readonly locale?: string
  readonly publisherName?: string
  /** 已上架插件后改发布者名必须带上它，否则服务端 409。 */
  readonly confirmPublisherRename?: boolean
}

/** `changePassword` 入参（A‑r）。 */
export interface ChangePasswordRequest {
  readonly oldPassword: string
  readonly newPassword: string
}

/** `login` 入参（A‑d 邮箱密码登录）。 */
export interface LoginRequest {
  readonly email: string
  readonly password: string
  readonly deviceName?: string
  readonly platform?: string
}

/**
 * 已授权设备（A‑g `GET /auth/sessions` 的一项）。
 *
 * `current` 由服务端判定「是不是这一台」，UI 只用它加「本机」标。
 */
export interface AccountSession {
  readonly deviceId: string
  readonly name: string
  readonly platform: string
  readonly firstSeenAt: string
  readonly lastSeenAt: string
  readonly current: boolean
}

/** `listSessions` 结果。 */
export interface AccountSessionsData {
  readonly sessions: readonly AccountSession[]
}

/** 「我的发布」的一个版本（M‑d 的 `versions[]` 项）。 */
export interface MyPluginVersion {
  readonly version: string
  readonly auditStatus: string
  /** 驳回理由**原文**（MK‑14⑤）；非 rejected 时缺席或 null。 */
  readonly rejectReason?: string | null
  readonly submittedAt?: string | null
}

/** 「我的发布」的一个插件（M‑d 的一项）。 */
export interface MyPlugin {
  readonly pluginId: string
  readonly name: string
  readonly displayName: string
  readonly categoryId?: string | null
  readonly status: string
  readonly latestApprovedVersion?: string | null
  readonly versions: readonly MyPluginVersion[]
}

/** `listMyPlugins` 结果。 */
export interface MyPluginsData {
  readonly plugins: readonly MyPlugin[]
}

/** `deleteAccount` 结果（A‑p：进冷静期，不是立即删）。 */
export interface DeleteAccountData {
  /** 到期执行时刻（ISO‑8601 UTC 毫秒字符串）；取不到时 null。 */
  readonly scheduledAt: string | null
}

/**
 * 市场分类的一项（M‑f `GET /market/categories` 的元素）。
 *
 * `id` 不写成联合字面量（`'agent' | 'tool' | …`）：那会把服务端分类枚举冻在 UI 包里，
 * 后端加一个分类就得改三处 UI（X‑3 的漂移面）。chips 只按 `id` 做「选中比较」，
 * 不做穷举分支。
 */
export interface MarketCategoryEntry {
  readonly id: string
  readonly label: string
  /** 该分类下**公开可见的插件数**（不是版本数）。 */
  readonly count: number
}

/** `marketCategories` 结果（M‑f 出参是裸数组，host 包一层命名键）。 */
export interface MarketCategoriesData {
  readonly categories: readonly MarketCategoryEntry[]
}

// ── DT‑9（Step 7）：评分评论（host 转发面 `corumAccount/{list,submit,edit,delete}Review`）──

/**
 * 一条评论（R‑a 的 `reviews[]` 项；契约 `reviewSchema`）。
 *
 * `author` 是**展示字符串**（注销用户为「已注销用户」），不是用户 id ——
 * 客户端不拿它反查任何人（契约文件头写死的口径）。
 */
export interface MarketReview {
  readonly id: string
  readonly author: string
  /** 星级 1–5。 */
  readonly rating: number
  /** 正文（可能是空串：只打分不写字也是合法评论）。 */
  readonly body: string
  readonly createdAt: string
}

/** 星级分布（键是字符串化的星级）。 */
export interface MarketReviewDistribution {
  readonly '1': number
  readonly '2': number
  readonly '3': number
  readonly '4': number
  readonly '5': number
}

/**
 * `listReviews` 结果（R‑a 的四个字段 + host 算的两个判定位）。
 *
 * `average` 在 0 条评论时是 **`null` 而不是 0**（0 会被渲染成「大家都打了 0 星」）。
 * `mineReviewId` / `viewerIsAuthor` 由 host 结合本地身份判定，渲染层无法自己算。
 */
export interface ReviewsData {
  readonly average: number | null
  readonly count: number
  readonly distribution: MarketReviewDistribution
  readonly reviews: readonly MarketReview[]
  /** 我在本插件下的评论 id（未登录 / 没评过 ⇒ null）。 */
  readonly mineReviewId: string | null
  /** 我是不是本插件的发布者（是 ⇒ 不显示评分入口，与 R‑b `self_review` 一致）。 */
  readonly viewerIsAuthor: boolean
}

/** `submitReview` 入参（R‑b；重复提交 = 覆盖）。 */
export interface SubmitReviewRequest {
  readonly pluginName: string
  readonly rating: number
  readonly body: string
}

/** `submitReview` / `editReview` 结果。 */
export interface ReviewData {
  readonly review: MarketReview
}

/** `editReview` 入参（R‑c，仅本人；至少给一个字段）。 */
export interface EditReviewRequest {
  readonly reviewId: string
  readonly rating?: number
  readonly body?: string
}

/** `deleteReview` 结果（软删；`deleted` 表示服务端接受了删除）。 */
export interface DeleteReviewData {
  readonly deleted: boolean
}
