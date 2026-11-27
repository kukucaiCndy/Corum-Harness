/**
 * `@corum/corum-ui-account` — **client 半**：提供 `accountState` 服务（DT‑3）。
 *
 * ## 装配顺序（cordis 按 inject 推导，不靠 patch 行序）
 *
 * 1. `@deepseek-ai/dsh-client-connection` 提供 `connection`；
 * 2. 本插件 `inject: ['connection']` ⇒ 激活 ⇒ 注册 `accountState`（`super(ctx, 'accountState')`）；
 * 3. `@corum/corum-ide-ui` `inject: ['accountState']` ⇒ 激活 ⇒ 活动栏用户菜单与设置中心
 *    账户页读同一份状态。
 *
 * ## 为什么 `apply` 里不做服务探活
 *
 * 红线 4：**不在未装配的服务上现取**。loader 的 entry 唯一性已经保证本插件只
 * apply 一次，再加一道「先查服务在不在」的探活只会把红线 4 的形态写进代码
 * （DT‑3② 的 grep 判据会把这类写法算违规）。
 *
 * @module @corum/corum-ui-account/client
 */

import type { Context } from '@deepseek-ai/cordis'
// 只取**类型**：官方 client connection 服务的句柄形状（运行期零依赖）。
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'

import { AccountStateServiceImpl } from './service.ts'

/** cordis 插件名（= loader entry 的包名）。 */
export const name = '@corum/corum-ui-account'

/** 必需服务：只有 RPC 载体 `connection`（凭据与出网都在 host 进程里）。 */
export const inject = ['connection']

/**
 * 取 client 侧 `connection` 服务的**类型窄面**（红线 3）。
 *
 * 为什么不直接写 `ctx.connection`：官方把 `connection` 的 Context 声明拆成了两半——
 * host 半在 `rpc-host.d.ts` 里声明成 `HostConnectionHandle`，而 client 半的
 * `lib/types/client/index.d.ts` **没有**声明这个服务属性（只声明了 `connection/reset`
 * 事件）。本插件只跑在渲染层，需要的是 `ConnectionHandle`。这与仓内既有写法一致
 * （`corum-ide-ui` 的 `ctx.get('connection') as ConnectionHandle`），区别只在于
 * 本插件仍然**先 inject 再取**（红线 4），把类型收窄成本地断言而不是现取服务。
 *
 * @param ctx - 已 inject `connection` 的 client context。
 * @returns 官方 client connection 服务句柄。
 */
function connectionOf(ctx: Context): ConnectionHandle {
  return (ctx as unknown as { connection: ConnectionHandle }).connection
}

/**
 * 注册 `accountState` 服务并**静默探测一次**登录态。
 *
 * 探测是 fire-and-forget：未登录（新装机器）与连不上云端（联调机没起后端）都是合法
 * 处境，`ensure()` 内部把两者都收敛成快照字段，**不抛、不写 console**。
 *
 * @param ctx - client root context（已 inject `connection`）。
 */
export function apply(ctx: Context): void {
  const service = new AccountStateServiceImpl(ctx, connectionOf(ctx))
  void service.ensure()
}

export { ACCOUNT_STATE_SERVICE, AccountStateServiceImpl, authorizedView, initialView, signedOutView, statusView } from './service.ts'
export type { AccountSource, AccountStateFace, AccountStatus, AccountView, CloudTier } from './service.ts'
export { createAccountClient } from './client.ts'
export type { AccountClient } from './client.ts'
export type {
  AccountProfile,
  AccountSession,
  AccountSessionsData,
  AuthPollData,
  AuthStartData,
  AuthStartRequest,
  AuthStatusData,
  ChangePasswordData,
  ChangePasswordRequest,
  DeleteAccountData,
  Envelope,
  GetProfileData,
  LoginRequest,
  MyPlugin,
  MyPluginVersion,
  MyPluginsData,
  ProfilePatch,
  RefreshData,
  RefreshRequest,
  SignOutData,
  SignOutRequest,
  UpdateProfileData,
} from './types.ts'