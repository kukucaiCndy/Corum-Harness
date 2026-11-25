import { CLOUD_ERROR_EMAIL_UNVERIFIED, CLOUD_ERROR_LAST_LOGIN_METHOD } from '@corum/corum-cloud-contract'

/**
 * 认证域的错误码（**单一落点**）。
 *
 * 契约层（`@corum/corum-cloud-contract`）只钉住「双端要按码分支」的两个：
 * `email_unverified` / `last_login_method` ⇒ 这里直接复用同一常量，不写字面量副本。
 * 其余码是服务端内部口径（桌面侧只需显示 message），但仍集中在这里，避免同一含义
 * 在两个文件里漂成 `invalid_password` / `bad_password` 两种拼写。
 *
 * 每条都写明**为什么是这个状态码**，因为审核只看得见响应码与 body。
 */
export const AUTH_ERROR_CODES = {
  /** A‑a：邮箱已占用（**不带**任何可枚举的差异提示）。 */
  emailTaken: 'email_taken',
  /** A‑d / R‑b：邮箱未验证（契约常量 F‑9）。 */
  emailUnverified: CLOUD_ERROR_EMAIL_UNVERIFIED,
  /** A‑d：账号被封禁（F‑11 的登录侧判据，P0 保留）。 */
  accountBanned: 'account_banned',
  /** A‑d：注销冷静期内的账号（status='deleted_pending'）。 */
  accountDeletedPending: 'account_deleted_pending',
  /** A‑d：邮箱或密码不正确（**合并口径**：不区分「没这个邮箱」与「密码错」）。 */
  invalidCredentials: 'invalid_credentials',
  /** A‑r：旧密码不正确（不泄露账号细节）。 */
  invalidPassword: 'invalid_password',
  /** access JWT 已过期（与 `token_invalid` **必须区分**，AUTH‑3⑤）。 */
  tokenExpired: 'token_expired',
  /** access JWT 非法（验签失败 / claims 不符 / 结构不合法）。 */
  tokenInvalid: 'token_invalid',
  /** A‑e：refresh 在宽限期外被重用（泄露判定），该设备已整段吊销。 */
  refreshReuseDetected: 'refresh_reuse_detected',
  /** A‑b：验证 token 已被消费过（二次点链接 ⇒ 410）。 */
  verificationUsed: 'verification_used',
  /** A‑b：验证 token 已过期（24h）。 */
  verificationExpired: 'verification_expired',
  /** A‑b：验证 token 不存在（形状合法但库里没有）。 */
  verificationInvalid: 'verification_invalid',
  /** A‑j：找回 token 已被消费过（二次提交 ⇒ 410）。 */
  resetUsed: 'password_reset_used',
  /** A‑j：找回 token 已过期（30min）。 */
  resetExpired: 'password_reset_expired',
  /** A‑j：找回 token 不存在。 */
  resetInvalid: 'password_reset_invalid',
  /**
   * A‑r：`password_hash IS NULL` 的 OAuth‑only 账户。
   *
   * P0 无 OAuth（AUTH‑5 随 E‑2 移 P1‑16）⇒ **没有任何 provider 挑战可发起**，因此明确
   * 拒绝而不是伪造一个 `?reauth=1` 的 provider 流程。契约里本码的既有语义就是
   * 「最后一个可用登录方式不可动」（B‑e，409），这里复用同一码 + 同一状态码。
   */
  lastLoginMethod: CLOUD_ERROR_LAST_LOGIN_METHOD,
} as const

export type AuthErrorCode = (typeof AUTH_ERROR_CODES)[keyof typeof AUTH_ERROR_CODES]

/** 审计动作名（`audit_logs.action`；data-model §6.1 列出的写法，逐字对齐）。 */
export const AUTH_AUDIT_ACTIONS = {
  /** F‑2：宽限期内旧 refresh 复现（只标记、不吊销）。 */
  refreshGraceUsed: 'refresh.grace_used',
  /** 宽限期外重用 ⇒ 整设备吊销（data-model §6.1 的动作名是下划线形态）。 */
  refreshReuseDetected: 'refresh_reuse_detected',
  /** A‑r / A‑j：密码变更（契约判据里的写法是点号形态）。 */
  passwordChanged: 'password.changed',
  /** A‑j：通过找回流程重置密码。 */
  passwordReset: 'password.reset',
  /** A‑d：登录失败（邮箱不存在 / 密码错 / 账号不可用）。 */
  loginFailed: 'login.failed',
} as const

export type AuthAuditAction = (typeof AUTH_AUDIT_ACTIONS)[keyof typeof AUTH_AUDIT_ACTIONS]