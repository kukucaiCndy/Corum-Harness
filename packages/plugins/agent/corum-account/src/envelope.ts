/**
 * 统一信封（DT‑1 的「错误收敛成信封」契约）。
 *
 * 每个 `@Remote` 方法的返回值**只有两种形状**：
 *
 * ```
 * { ok: true,  data: T }
 * { ok: false, error: <code>, message: string, status?: number, details?: unknown }
 * ```
 *
 * 调用方因此只需要判 `ok`，不需要 `try/catch`——出网失败、超时、后端 4xx/5xx、
 * 凭据服务缺席、主密钥不可用，全部被压成失败信封（`error` 是可分支的**码**，
 * 不是一句人话）。`message` 只给人看，**永不携带 token**。
 *
 * ## 为什么信封在 host 侧收敛，而不是让异常穿过网关
 *
 * `dsh-api-gateway` 会把逃逸的异常压成 `rpc-error`，于是「网络不可达」与
 * 「后端 400 + 一个业务错误码」在渲染层完全不可区分——而 device‑code 轮询恰恰
 * 必须区分它们（瞬时失败不废码，终结码才停）。所以分类在这里做。
 *
 * @module @corum/corum-account/envelope
 */

/** 本插件产生的失败码。前四个是传输层分类，其余是协议/本地状态分类。 */
export type AccountErrorCode =
  /** 连不上（ECONNREFUSED / DNS / TLS / fetch failed）。**DT‑1③ 的判据就是它。** */
  | 'network'
  /** 15s 内没回来（AbortController 触发）。宽限期语义要求它**可重试**。 */
  | 'timeout'
  /** 调用方主动取消（面板关闭 / 切走）。 */
  | 'aborted'
  /** 后端给了非 2xx 且不是可分支的错误码。 */
  | 'http'
  /** 响应不是预期的 JSON 形状。 */
  | 'parse-error'
  /** 入参不合法（本插件在出网前就拒绝）。 */
  | 'bad-request'
  /** access token 无效且刷新也没救回来。 */
  | 'unauthorized'
  /** refresh token 失效（超出 `grace_until`）。**触发「状态切未登录 + 清两条 ref」**。 */
  | 'invalid-grant'
  /** device‑code 票过期（A‑n 终结态）。 */
  | 'expired_token'
  /** 用户在浏览器点「拒绝」（A‑n 终结态，可重试：重新 authStart）。 */
  | 'access_denied'
  /** 还没有 token（未登录）。 */
  | 'not-signed-in'
  /** credentials 服务缺席（合法组合：账户插件可以先于凭据插件装配）。 */
  | 'no-credentials'
  /** R‑9：无主密钥时写即抛，这里如实上报，不静默降级成明文。 */
  | 'master-key-unavailable'
  /** 凭据库读写本身失败。 */
  | 'credentials-error'

/** 失败信封。`error` 是码，`message` 是人话。 */
export interface AccountFailure {
  readonly ok: false
  readonly error: AccountErrorCode | (string & {})
  readonly message: string
  /** 后端状态码（只有 `http` / `unauthorized` 等 HTTP 分支带）。 */
  readonly status?: number
  /** 后端错误信封里的 `details`（字段级拒因，BE‑4）。 */
  readonly details?: unknown
}

/** 成功信封。 */
export interface AccountSuccess<T> {
  readonly ok: true
  readonly data: T
}

/** 每个 `@Remote` 方法的返回值（一等公民）。 */
export type Envelope<T> = AccountSuccess<T> | AccountFailure

/**
 * 造一个成功信封。
 * @param data - 方法的结果载荷。
 * @returns 成功信封。
 */
export function ok<T>(data: T): AccountSuccess<T> {
  return { ok: true, data }
}

/**
 * 造一个失败信封（`exactOptionalPropertyTypes` 下可选字段按需存在，不写 `undefined`）。
 * @param error - 可分支的失败码。
 * @param message - 人话（**不得含 token**）。
 * @param extra - 可选的 `status` / `details`。
 * @returns 失败信封。
 */
export function fail(
  error: AccountErrorCode | (string & {}),
  message: string,
  extra: { status?: number; details?: unknown } = {},
): AccountFailure {
  return {
    ok: false,
    error,
    message,
    ...(extra.status === undefined ? {} : { status: extra.status }),
    ...(extra.details === undefined ? {} : { details: extra.details }),
  }
}

/** 失败信封的窄化（给 `if (x.ok) … else …` 之后的消费方用）。 */
export function isFailure(value: unknown): value is AccountFailure {
  return typeof value === 'object'
    && value !== null
    && (value as { ok?: unknown }).ok === false
    && typeof (value as { error?: unknown }).error === 'string'
}