/**
 * 账户面的**本地能力接口**（红线 3：跨 bundle 窄化，不耦合实现包）+ `edition` 判定（DT‑5②）。
 *
 * ## 为什么是本地声明而不是 import 实现包的类型
 *
 * `accountState` 服务的实现在 `@corum/corum-ui-account`。本壳只消费其中一部分
 * （活动栏两行文案 + 账户页的表单/设备/资料动作），把整份实现类型搬进来等于把
 * 「谁改实现」和「谁要跟着改类型」绑在一起。这里只声明**消费方真正用到的字段**：
 * 实现侧多给字段（例如 `accessExpiresAt`）在结构类型下被自动忽略；实现侧**少**一个
 * 本文件要求的字段则运行期失败会立刻可见（服务用法由 `@corum/corum-ui-account`
 * 自己的单测 + 账户页的实机验证兜底）。
 *
 * 为什么用**本地声明合并**而不是 `import type {} from '@corum/corum-ui-account/client'`：
 * 后者要求该包先 `tsc -b` 出 `lib/types/**` 才能解析，于是「壳能不能 typecheck」被
 * 绑到「账户包的构建顺序」上；而壳只需知道**它用到的那几个方法**。声明合并把这份
 * 类型面关在壳里（红线 3 的同一手法，参见 `sidebarMode` 的 `SidebarModeCapableLayout`）。
 *
 * ## edition 的两源合一（DT‑5② / R‑5）
 *
 * 旧语义只有一个源：`projectAvailable`（`corum.sidebar.project` 槽有 occupant = 扩展包
 * 提供的 PRO 能力）。接上云端后**不能留两套并存的静默歧义**，所以：
 *
 * | 云端态 | 档位 | 出处（tooltip 文案的来源） |
 * |---|---|---|
 * | 已登录 + 云端 PRO entitlement | `pro` | `cloud` |
 * | 已登录 + 未查询档位（**P0 恒此格**：无 entitlement 端点） | 回落本地语义 | `account-unknown` |
 * | 未登录 / 未知 | 回落本地语义 | `extension`（有 occupant）或 `local`（社区版） |
 *
 * 「有登录态但没查档位」**不许伪造成 PRO**：用户会以为订阅生效了。所以那条分支照样显示
 * 本地算出来的档位，只在 tooltip 里如实写「云端账户（未查询档位）」。
 *
 * @module corum-ide-ui/client/account-face
 */

/* ── 窄化的 wire 形状（只列消费方读的字段）────────────────────────────── */

/** 失败/成功信封（与 host 侧 `account/*` 同形）。 */
export type AccountResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string; readonly message: string }

/** 用户面（账户页展示 + 活动栏文案用到的字段）。 */
export interface AccountProfileFace {
  readonly id: string
  readonly email: string
  readonly emailVerified: boolean
  readonly displayName: string
  readonly avatarUrl: string | null
  readonly bio: string | null
  readonly locale: string
  readonly role: string
  readonly publisherName: string | null
  readonly createdAt: string
}

/** 登录态。 */
export type AccountStatusFace = 'unknown' | 'signedOut' | 'refreshing' | 'signedIn'

/** 云端档位（`unknown` = 没查过，不是「免费」）。 */
export type CloudTierFace = 'unknown' | 'community' | 'pro'

/** 账户状态快照（uSES 源的元素）。 */
export interface AccountViewFace {
  readonly status: AccountStatusFace
  readonly profile: AccountProfileFace | null
  readonly cloudTier: CloudTierFace
  readonly error: string | null
  readonly message: string | null
}

/** 已授权设备（A‑g 一项）。 */
export interface AccountSessionFace {
  readonly deviceId: string
  readonly name: string
  readonly platform: string
  readonly firstSeenAt: string
  readonly lastSeenAt: string
  readonly current: boolean
}

/** 「我的发布」的一个版本。 */
export interface MyPluginVersionFace {
  readonly version: string
  readonly auditStatus: string
  readonly rejectReason?: string | null
}

/** 「我的发布」的一个插件。 */
export interface MyPluginFace {
  readonly name: string
  readonly displayName: string
  readonly status: string
  readonly latestApprovedVersion?: string | null
  readonly versions: readonly MyPluginVersionFace[]
}

/** `authStart` 的结果（device‑code 票 + 轮询基准）。 */
export interface AuthStartFace {
  readonly deviceCode: string
  readonly userCode: string
  readonly verificationUri: string
  readonly verificationUriComplete: string
  readonly expiresIn: number
  readonly interval: number
}

/** `authPoll` 的结果。 */
export type AuthPollFace =
  | { readonly status: 'pending' }
  | { readonly status: 'slow_down'; readonly interval: number }
  | { readonly status: 'authorized'; readonly user: AccountProfileFace; readonly accessExpiresAt: number | null }

/** 账户面：活动栏 + 账户设置页用到的全部动作。 */
export interface AccountFace {
  /** 状态源（`useSyncExternalStore` 契约）。 */
  readonly view: {
    getSnapshot(): AccountViewFace
    subscribe(listener: () => void): () => void
  }
  /** 首次探测登录态（幂等）。 */
  ensure(): Promise<void>
  /** 重新拉一次用户面。 */
  reload(): Promise<AccountResult<{ readonly user: AccountProfileFace }>>
  authStart(): Promise<AccountResult<AuthStartFace>>
  /** 轮询一次；`authorized` 时全局状态翻成已登录。 */
  pollDevice(deviceCode: string): Promise<AccountResult<AuthPollFace>>
  signOut(allDevices?: boolean): Promise<AccountResult<{ readonly cleared: boolean; readonly remote: string }>>
  updateProfile(patch: { readonly displayName?: string; readonly bio?: string }): Promise<AccountResult<{ readonly user: AccountProfileFace }>>
  changePassword(request: { readonly oldPassword: string; readonly newPassword: string }): Promise<AccountResult<{ readonly signedOut: boolean }>>
  login(email: string, password: string): Promise<AccountResult<{ readonly user: AccountProfileFace }>>
  listSessions(): Promise<AccountResult<{ readonly sessions: readonly AccountSessionFace[] }>>
  listMyPlugins(): Promise<AccountResult<{ readonly plugins: readonly MyPluginFace[] }>>
  deleteAccount(password?: string, reason?: string): Promise<AccountResult<{ readonly scheduledAt: string | null }>>
  /** 用系统浏览器打开授权页（不可用时返回 false，调用方要如实降级）。 */
  openBrowser(url: string): Promise<boolean>
}

/* ── edition（DT‑5②）────────────────────────────────────────────────── */

/** 档位出处（tooltip 里如实标注的那一句）。 */
export type EditionSource = 'cloud' | 'account-unknown' | 'extension' | 'local'

/** 一处档位判定结果。 */
export interface EditionInfo {
  /** 展示的档位。 */
  readonly edition: 'community' | 'pro'
  /** 徽标文案。 */
  readonly label: 'PRO' | '社区版'
  /** 出处（结构化，便于断言 / 埋点）。 */
  readonly source: EditionSource
  /** 徽标 tooltip：**两个来源在这里必须可区分**（R‑5）。 */
  readonly title: string
}

/**
 * 判定档位与出处（纯函数，无 React / 无 cordis）。
 *
 * @param view - 账户状态快照（`null` = 服务未装配）。
 * @param projectAvailable - 旧语义：`corum.sidebar.project` 槽有 occupant（本机扩展包给了 PRO）。
 * @returns 档位 + 出处 + tooltip。
 */
export function editionOf(view: AccountViewFace | null, projectAvailable: boolean): EditionInfo {
  const local: EditionInfo = projectAvailable
    ? { edition: 'pro', label: 'PRO', source: 'extension', title: 'PRO · 档位来源：本机扩展包' }
    : { edition: 'community', label: '社区版', source: 'local', title: '社区版 · 档位来源：本机' }
  if (view === null || view.status !== 'signedIn') return local
  if (view.cloudTier === 'pro') {
    return { edition: 'pro', label: 'PRO', source: 'cloud', title: 'PRO · 档位来源：云端账户订阅' }
  }
  if (view.cloudTier === 'community') {
    return { edition: 'community', label: '社区版', source: 'cloud', title: '社区版 · 档位来源：云端账户订阅' }
  }
  // 已登录 + 未查询档位（P0 恒此格）：**不伪造 PRO**，档位仍按本机语义算，出处如实标注。
  return {
    ...local,
    source: 'account-unknown',
    title: `${local.title}（云端账户已登录，但未查询订阅档位：P0 无 entitlement 端点）`,
  }
}

/**
 * 活动栏用户菜单第二行的文案（DT‑5①）。
 *
 * @param view - 账户状态快照。
 * @returns 已登录给 `displayName`，其余一律「未登录」（登出后立刻回落，无残影）。
 */
export function accountLabelOf(view: AccountViewFace | null): string {
  if (view === null || view.status !== 'signedIn') return '未登录'
  const name = view.profile?.displayName.trim() ?? ''
  return name === '' ? (view.profile?.email ?? '已登录') : name
}

/**
 * 活动栏菜单头第一行的文案。
 * @param view - 账户状态快照。
 * @returns 已登录显示「云端账户」，否则「本机使用」。
 */
export function accountHeadlineOf(view: AccountViewFace | null): string {
  return view !== null && view.status === 'signedIn' ? '云端账户' : '本机使用'
}

/**
 * 活动栏菜单头**第二行**该显示什么（`null` = 这一行整行不渲染）。
 *
 * ## 为什么不能直接用 `accountLabelOf`
 *
 * `accountLabelOf(null)` 返回「未登录」——那是「服务在、但没登录」的文案。而
 * `view === null` 有两种来源：服务**在场**但快照为空（极少见）与服务**根本没装配**
 * （公开独立版恒此格）。后者不存在「登录态」这回事：留一行「未登录」等于向用户宣告
 * 一个本构建没有的账户系统（用户口径：菜单头只显示「本机使用」+ 社区版徽标）。
 *
 * 故判据必须带上「服务是否在场」，两者不可互相顶替（同 `AppFrame` 里
 * `accountAvailable` 与 `account` 的区分）。
 *
 * @param view - 账户状态快照（服务在场但快照为空时为 `null`）。
 * @param servicePresent - `accountState` 服务是否装配（`hooks.accountFace` 派生）。
 * @returns 服务缺席时 `null`（调用方不渲染该行）；服务在场时与 `accountLabelOf` 同文案。
 */
export function accountSublineOf(view: AccountViewFace | null, servicePresent: boolean): string | null {
  if (!servicePresent) return null
  return accountLabelOf(view)
}

/* ── 取服务：见 `account-source.ts`（可选源）──────────────────────────── */

// 本文件**刻意不提供**「直接读 `ctx.<服务属性>`」的 helper（历史上曾有一个，已随公
// 开发行降级删除）：那种写法按「服务已在顶层 inject 里」的前提直接读属性，而顶层
// inject 已不再声明账户服务（声明即硬依赖，缺 `@corum/corum-ui-account` 的发行组合
// 整个壳不激活）。服务缺席时它返回 `undefined` 却把返回类型写成 `AccountFace`，
// 是典型的假非空签名。
// 唯一通路 = `createOptionalAccountSource(ctx)`：严格 `reflect.get` + `internal/service`
// 事件重读，缺席即 null（两个面都如实降级）。
