/**
 * `@corum/corum-account` —— **host 半**：云端账户 RPC 面 + token 落盘/刷新。
 *
 * 用户管理系统 Step 6 的 DT‑1 + DT‑2（`docs/user-management/steps/step-06-desktop-account.md`）。
 * 出网**只在 host 进程发出**（渲染层拿不到 token，也就没有 CORS 与 token 泄漏面），
 * 渲染层通过 `connection.rpc.call('/api', 'corumAccount/<method>', { args })` 消费
 * （形态与 `issueReporter/*`、`localLlm/*` 逐字相同）。
 *
 * ## 服务面（{@link ACCOUNT_SERVICE} = `corumAccount`）
 *
 * 十三个方法（DT‑1 的八个 + DT‑6 追加的五个）：`authStart` / `authPoll` / `authStatus` /
 * `signOut` / `refresh` / `getProfile` / `updateProfile` / `changePassword` /
 * `login` / `listSessions` / `deleteAccount` / `cancelDeletion` / `listMyPlugins`。
 * 逐个方法的 wire 形状见 `account-service.ts` 的文件头表；返回一律是统一信封
 * `{ok:true,data}` / `{ok:false,error,message}`（**不抛**）。
 *
 * ## 三块职责的边界
 *
 * | 模块 | 职责 | 依赖 |
 * |---|---|---|
 * | `account-service.ts` | RPC 面 + 端点编排 + 401 重试 | `dsh-typert-protocol` + 全局 `fetch` |
 * | `token-store.ts` | 两条 ref 的读写、**锁内刷新**、宽限期语义、R‑9 写即抛 | 只依赖凭据 provider 的结构面 |
 * | `device-flow.ts` | device‑code 轮询状态机（`slow_down` 基准 +5 / 瞬时失败不废码 / 10min 过期 / 拒绝可重试） | **零依赖纯函数**（UI 侧 DT‑6 共用语义） |
 *
 * ## 服务名为什么是 `corumAccount`（而不是 `account`）
 *
 * `reference/architecture.md` §4.2 的鉴权分层图里，渲染层 → host → 云的那条边逻辑上叫
 * 「账户面」；但 **wire 命名空间不能用 `account`**：官方 `dsh-api-account-controller` 已占用
 * `/api` 的 `account` 命名空间，同名方法（如 `signOut`）会争用描述符导致登出静默失效
 * （Step 6 真机终验抓到的安全缺陷）。只查 cordis 服务名不冲突不够，**RPC 命名空间**也要独立。
 * 故用 `corumAccount`（不需要 `disabled: true` 压制行，红线 5 的 filter 陷阱不涉及）。
 *
 * @module @corum/corum-account
 */

import type { Context } from '@deepseek-ai/cordis'

import { ACCOUNT_SERVICE, AccountService } from './account-service.ts'

export { ACCOUNT_SERVICE, AccountService } from './account-service.ts'
export type { AccountServiceOptions } from './account-service.ts'
export { AccountCore, CLOUD_CLIENT_ID } from './account-core.ts'
export type { AccountCoreOptions } from './account-core.ts'
export { CloudApi, DEFAULT_CLOUD_BASE_URL, ENDPOINTS, REQUEST_TIMEOUT_MS, resolveCloudBaseUrl } from './cloud-api.ts'
export type { CloudMethod, CloudOutcome, CloudRequest, CloudResponse, FetchLike } from './cloud-api.ts'
export {
  ACCESS_TOKEN_REF,
  ACCOUNT_RECORD_KEY,
  EXPIRY_SKEW_MS,
  REFRESH_TOKEN_REF,
  TokenStore,
  accessTokenExpiry,
  asCredentialKey,
  asCredentialRef,
  isMasterKeyUnavailable,
} from './token-store.ts'
export type { AccessGrant, CredentialSeam, RefreshOutcome, SessionPair, SessionSnapshot, TokenStoreOptions } from './token-store.ts'
export {
  MAX_POLL_INTERVAL_SECONDS,
  POLL_BACKOFF_MAX_SECONDS,
  SLOW_DOWN_STEP_SECONDS,
  TRANSIENT_POLL_ERRORS,
  advanceDeviceFlow,
  cancelDeviceFlow,
  deviceFlowRemainingSeconds,
  failDeviceFlow,
  idleDeviceFlow,
  pollBackoffSeconds,
  startDeviceFlow,
  tickDeviceFlow,
} from './device-flow.ts'
export type { DeviceFlowPhase, DeviceFlowPrompt, DeviceFlowState } from './device-flow.ts'
export { fail, isFailure, ok } from './envelope.ts'
export type { AccountErrorCode, AccountFailure, AccountSuccess, Envelope } from './envelope.ts'
export type {
  AuthPollData,
  AuthStartData,
  AuthStartRequest,
  AuthStatusData,
  ChangePasswordData,
  ChangePasswordRequest,
  GetProfileData,
  Me,
  ProfileUpdateRequest,
  RefreshData,
  RefreshRequest,
  SignOutData,
  SignOutRequest,
  UpdateProfileData,
} from './types.ts'

/** Cordis 插件名。 */
export const name = 'corum-account'

/**
 * 运行时依赖的服务：**没有必需项**。
 *
 * `credentials` 是**可选 seam**（`credentialsOf()` 刻意现取，缺席时相关方法返回
 * `no-credentials` 信封）——理由与 `corum-issue-reporter-ui/src/index.ts:665-676` 同构：
 * 凭据插件可能在本插件之后装配，「账户面先起来、凭据后到」是合法组合，放进 `inject`
 * 会让整块能力因一个可选依赖而拒绝装配。
 */
export const inject: string[] = []

/**
 * 挂载 `corumAccount` 服务（**幂等**：重复 apply 不再注册，避免 cordis
 * `service "corumAccount" has been registered` 硬错——同 corum-ollama / corum-issue-reporter 做法）。
 * @param ctx - host cordis context。
 */
export function apply(ctx: Context): void {
  if (ctx.get(ACCOUNT_SERVICE) === undefined) {
    new AccountService(ctx)
  }
}