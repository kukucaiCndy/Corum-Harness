import type { AppConfig } from '../../config.js'

/**
 * 认证域的时间/容量参数（**单一落点**）。
 *
 * 默认值出处：
 *  - `accessTtlSeconds` 900（15min）—— reference/api.md §5.2，且 `AppConfig.jwt.accessTtlSeconds`
 *    已是同一个 900（`JWT_ACCESS_TTL_SECONDS` 可调）；这里以 config 为准，常量只作兜底说明。
 *  - `refreshTtlSeconds` 30 天 —— api.md 未写死，取「桌面客户端长期免登录」的常规口径；
 *    过期后必须重新登录（一次性重登是可接受的降级）。
 *  - `graceWindowSeconds` 45（可配 30–60）—— **F‑2 的唯一落值**，reference/api.md §5.2。
 *  - `emailVerificationTtlSeconds` 24h —— step-02 AUTH‑2④。
 *  - `passwordResetTtlSeconds` 30min —— step-02 AUTH‑6③。
 *
 * 可配置性（"45s 可配置宽限"）有两个注入口，都**不落第二份默认值**：
 *  1. 运行期：`buildApp({ authLimits })` / `createAuthServices({ limits })`；
 *  2. 测试：同上 + `auth.overrideClock(...)` 移动时间，不必等 45 秒。
 *
 * 注：env 级调参（如 `AUTH_GRACE_WINDOW_SECONDS`）刻意**不在本文件读 `process.env`** ——
 * `src/config.ts` 是运行期唯一 env 读点，且该文件当前由并行 worker（限流 SEC‑1 的阈值）
 * 持有；本域把值收在这里 + 提供注入口，避免两处各写一份「谁生效」的真值。
 */

export interface AuthLimits {
  /** access JWT 有效期（秒）。 */
  accessTtlSeconds: number
  /** 不透明 refresh 的有效期（秒）。 */
  refreshTtlSeconds: number
  /** F‑2 宽限期（秒）：`now <= grace_until` 内的旧 refresh 复现视为网络重试。 */
  graceWindowSeconds: number
  /** 邮箱验证 token 有效期（秒）。 */
  emailVerificationTtlSeconds: number
  /** 找回密码 token 有效期（秒）。 */
  passwordResetTtlSeconds: number
  /** 后台发信队列的有界上限（条）。 */
  mailQueueMaxSize: number
  /** 单封邮件的最大尝试次数（含首次）。 */
  mailMaxAttempts: number
  /** 重试退避基数（毫秒，指数退避）。 */
  mailRetryBaseDelayMs: number
}

export const DEFAULT_AUTH_LIMITS: AuthLimits = {
  accessTtlSeconds: 900,
  refreshTtlSeconds: 30 * 24 * 60 * 60,
  graceWindowSeconds: 45,
  emailVerificationTtlSeconds: 24 * 60 * 60,
  passwordResetTtlSeconds: 30 * 60,
  mailQueueMaxSize: 1000,
  mailMaxAttempts: 3,
  mailRetryBaseDelayMs: 250,
}

/** 宽限期的合法区间（api.md §5.2：30–60s；0 表示「立即判重用」，仅供测试与紧急关窗）。 */
export const GRACE_WINDOW_MIN_SECONDS = 0
export const GRACE_WINDOW_MAX_SECONDS = 600

function assertPositiveInt(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`AuthLimits.${name} 必须是正整数（收到 ${String(value)}）`)
  }
}

/**
 * 合成最终参数：`config` 提供 access TTL，其余取默认值，`overrides` 最后覆盖。
 * 越界值在这里**当场抛**（而不是等第一次刷新才发现宽限期是负的）。
 */
export function resolveAuthLimits(
  config: Pick<AppConfig, 'jwt'>,
  overrides: Partial<AuthLimits> = {},
): AuthLimits {
  const limits: AuthLimits = {
    ...DEFAULT_AUTH_LIMITS,
    accessTtlSeconds: config.jwt.accessTtlSeconds,
    ...overrides,
  }
  assertPositiveInt('accessTtlSeconds', limits.accessTtlSeconds)
  assertPositiveInt('refreshTtlSeconds', limits.refreshTtlSeconds)
  assertPositiveInt('emailVerificationTtlSeconds', limits.emailVerificationTtlSeconds)
  assertPositiveInt('passwordResetTtlSeconds', limits.passwordResetTtlSeconds)
  assertPositiveInt('mailQueueMaxSize', limits.mailQueueMaxSize)
  assertPositiveInt('mailMaxAttempts', limits.mailMaxAttempts)
  assertPositiveInt('mailRetryBaseDelayMs', limits.mailRetryBaseDelayMs)
  if (
    !Number.isInteger(limits.graceWindowSeconds) ||
    limits.graceWindowSeconds < GRACE_WINDOW_MIN_SECONDS ||
    limits.graceWindowSeconds > GRACE_WINDOW_MAX_SECONDS
  ) {
    throw new RangeError(
      `AuthLimits.graceWindowSeconds 必须是 ${GRACE_WINDOW_MIN_SECONDS}..${GRACE_WINDOW_MAX_SECONDS} 的整数（收到 ${String(limits.graceWindowSeconds)}）`,
    )
  }
  return limits
}