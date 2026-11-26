/**
 * A 身份认证线协议（api.md §5.1 A‑a ~ A‑r，**不含** OAuth 端点 A‑k/A‑l —— 那是 P1‑16）。
 *
 * P0 登录方式 = 邮箱密码 + device‑code（api.md §5.2）。所有入参都是这里的 schema，
 * 后端的 zod 校验中间件（BE‑4）与桌面 `corum-account` 的请求体**必须 import 同一符号**。
 *
 * `A‑g` 出参是**裸数组**（不是 `{sessions:[…]}`）；`202`/`204` 端点没有响应体，
 * 因此不为其发明 schema。
 *
 * @module @corum/corum-cloud-contract/auth
 */

import { z } from 'zod'
import {
  clientIdSchema,
  cloudEmailSchema,
  cloudIdSchema,
  cloudPlatformSchema,
  cloudTimestampSchema,
  deviceNameSchema,
  displayNameSchema,
  reasonSchema,
  userRoleSchema,
} from './common.ts'
import { meSchema } from './profile.ts'

/**
 * 密码入参基线（A‑a / A‑j / A‑r 共用）。
 *
 * api.md 只写「密码 zod 强度规则」而未给数字，这里是**唯一一处自行落值的阈值**：
 * 长度 8–200（8 = OWASP 下限、200 防超长密码拖垮 argon2id）。加严/放宽只改这一处，
 * 双端自动同步。
 */
export const cloudPasswordSchema = z.string().min(8).max(200)

/** A‑a `POST /auth/register` 入参。`displayName` 缺省时由服务端取邮箱前缀。 */
export const registerRequestSchema = z.object({
  email: cloudEmailSchema,
  password: cloudPasswordSchema,
  displayName: displayNameSchema.optional(),
})
export type RegisterRequest = z.infer<typeof registerRequestSchema>

/** A‑a 出参：**不自动签发 token**（须先验邮箱，P0 无邮件通道 ⇒ 由 DT‑10 的桌面通道回传）。 */
export const registerResponseSchema = z.object({ userId: cloudIdSchema })
export type RegisterResponse = z.infer<typeof registerResponseSchema>

/** A‑b `POST /auth/email/verify` 入参。 */
export const emailVerifyRequestSchema = z.object({ token: z.string().min(1) })
export type EmailVerifyRequest = z.infer<typeof emailVerifyRequestSchema>

/** A‑b 出参。 */
export const emailVerifyResponseSchema = z.object({ ok: z.boolean() })
export type EmailVerifyResponse = z.infer<typeof emailVerifyResponseSchema>

/** A‑c `POST /auth/email/resend` 入参（出参 `202` 无体；**不泄露邮箱是否存在**）。 */
export const emailResendRequestSchema = z.object({ email: cloudEmailSchema })
export type EmailResendRequest = z.infer<typeof emailResendRequestSchema>

/** A‑d `POST /auth/login` 入参。`deviceName`/`platform` 缺省时服务端取请求头兜底。 */
export const loginRequestSchema = z.object({
  email: cloudEmailSchema,
  password: cloudPasswordSchema,
  deviceName: deviceNameSchema.optional(),
  platform: cloudPlatformSchema.optional(),
})
export type LoginRequest = z.infer<typeof loginRequestSchema>

/**
 * A‑d 出参。`accessExpiresIn` 单位 **秒**（JWT access 15min ⇒ 900，api.md §5.2），
 * `user` 与 B‑a 的 `Me` 同形（同一符号，见 `profile.ts`）。
 */
export const loginResponseSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  accessExpiresIn: z.number().int().positive(),
  user: meSchema,
  deviceId: cloudIdSchema,
})
export type LoginResponse = z.infer<typeof loginResponseSchema>

/** 一次轮换得到的 token 对（A‑e 的「新的 token 对」）。 */
export const tokenPairSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
})
export type TokenPair = z.infer<typeof tokenPairSchema>

/**
 * A‑e `POST /auth/refresh` 入参。api.md 允许 refresh token 也从 body 之外的 header 取
 * ⇒ 请求体里 `refreshToken` 的**必填性由路由层按来源决定**，schema 保持必填（body 来源）。
 */
export const refreshRequestSchema = z.object({ refreshToken: z.string().min(1) })
export type RefreshRequest = z.infer<typeof refreshRequestSchema>

/**
 * A‑e 出参 = 新的 token 对。
 *
 * 宽限期（F‑2）：`grace_until` 内旧 token 复现 ⇒ **仍给新对**、只标记不吊销；
 * 客户端在 `grace_until` 之后复用旧 token 才会被判定泄露并整设备吊销。
 */
export const refreshResponseSchema = tokenPairSchema
export type RefreshResponse = z.infer<typeof refreshResponseSchema>

/** A‑f `POST /auth/logout` 入参（`204` 无体）。`allDevices` 为真时吊销该用户全部 refresh。 */
export const logoutRequestSchema = z.object({
  refreshToken: z.string().min(1).optional(),
  allDevices: z.boolean().optional(),
})
export type LogoutRequest = z.infer<typeof logoutRequestSchema>

/** A‑g 一条设备会话（`devices` + 计算列 `current`）。 */
export const cloudSessionSchema = z.object({
  deviceId: cloudIdSchema,
  name: z.string(),
  platform: cloudPlatformSchema,
  firstSeenAt: cloudTimestampSchema,
  lastSeenAt: cloudTimestampSchema,
  /** 是否是**当前**这次请求所用的设备（服务端按 access token 的 `deviceId` 比对）。 */
  current: z.boolean(),
})
export type CloudSession = z.infer<typeof cloudSessionSchema>

/** A‑g 出参：裸数组。 */
export const sessionsResponseSchema = z.array(cloudSessionSchema)
export type SessionsResponse = z.infer<typeof sessionsResponseSchema>

/** A‑h `DELETE /auth/sessions/:deviceId` 的路径参数（`204`；该设备 refresh 全吊销）。 */
export const sessionDeviceParamSchema = z.object({ deviceId: cloudIdSchema })

/** A‑i `POST /auth/password/forgot` 入参（`202` 无体）。 */
export const passwordForgotRequestSchema = z.object({ email: cloudEmailSchema })
export type PasswordForgotRequest = z.infer<typeof passwordForgotRequestSchema>

/** A‑j `POST /auth/password/reset` 入参（`204`；**吊销该用户全部 refresh**）。 */
export const passwordResetRequestSchema = z.object({
  token: z.string().min(1),
  newPassword: cloudPasswordSchema,
})
export type PasswordResetRequest = z.infer<typeof passwordResetRequestSchema>

/** A‑m `POST /auth/device/code` 入参。`clientId` = 客户端自报标识（corum-desktop）。 */
export const deviceCodeRequestSchema = z.object({
  clientId: clientIdSchema,
  deviceName: deviceNameSchema,
  platform: cloudPlatformSchema,
})
export type DeviceCodeRequest = z.infer<typeof deviceCodeRequestSchema>

/**
 * A‑m 出参。
 *
 * `userCode` 规格（api.md §5.2）：**≥8 字符高熵**，Crocksford base32 去混淆字符的
 * `XXXX-XXXX` 形态 ⇒ 这里只钉长度下限，不钉字符集（字符集由服务端生成器负责）。
 * `verificationUriComplete` 是带 `user_code` 的完整 URL（桌面用 `openExternal` 打开，
 * 只放行 http/https）。
 */
export const deviceCodeResponseSchema = z.object({
  deviceCode: z.string().min(1),
  userCode: z.string().min(8),
  verificationUri: z.string().min(1),
  verificationUriComplete: z.string().min(1),
  /** 票的有效期（秒，10 分钟口径）。 */
  expiresIn: z.number().int().positive(),
  /** 轮询间隔（秒）；收到 `slow_down` 时客户端基准 +5、上限 60。 */
  interval: z.number().int().positive(),
})
export type DeviceCodeResponse = z.infer<typeof deviceCodeResponseSchema>

/** A‑n `POST /auth/device/token` 入参。 */
export const deviceTokenRequestSchema = z.object({ deviceCode: z.string().min(1) })
export type DeviceTokenRequest = z.infer<typeof deviceTokenRequestSchema>

/**
 * A‑n 成功出参（`200`）。**不含 `accessExpiresIn`**——api.md A‑n 行只列
 * `{accessToken, refreshToken, user}`，桌面按 JWT 自身 `exp` 处理即可。
 */
export const deviceTokenResponseSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  user: meSchema,
})
export type DeviceTokenResponse = z.infer<typeof deviceTokenResponseSchema>

/**
 * A‑o `POST /device/approve`（**网页面**，WebSession + CSRF，不是 `/api/v1` 下的 Bearer 端点）。
 *
 * 批准前的信息要求（设备名 / 平台 / 发起时间 / IP 粗粒度归属 / 固定警示文案）是
 * 页面渲染判据（F‑3），不在 wire 入参里：入参只有 userCode 与决定。
 */
export const deviceApproveDecisionSchema = z.enum(['approve', 'deny'])
export const deviceApproveRequestSchema = z.object({
  userCode: z.string().min(8),
  decision: deviceApproveDecisionSchema,
})
export type DeviceApproveRequest = z.infer<typeof deviceApproveRequestSchema>
export type DeviceApproveDecision = z.infer<typeof deviceApproveDecisionSchema>

/**
 * A‑p `DELETE /account` 入参（`202`）。
 *
 * `password` 对 **OAuth‑only 账户是免填**的（`password_hash IS NULL`，data-model §6.1）
 * ⇒ 这里 optional；服务端按账户形态决定是否必填。删除是**冷静期 + 到期匿名化**
 * （data-model §6.3），不是立即删行。
 */
export const deleteAccountRequestSchema = z.object({
  password: cloudPasswordSchema.optional(),
  reason: reasonSchema.optional(),
})
export type DeleteAccountRequest = z.infer<typeof deleteAccountRequestSchema>

/**
 * A‑p `DELETE /account` 的出参（`202`）。
 *
 * api.md 的 A‑p 行只钉了状态码 `202` 与「`status='deleted_pending'` +
 * `deletion_scheduled_at`」，没写响应体。这里补一个**最小**出参，因为两件事只能靠它成立：
 *  1. **冷静期截止时刻**是产品要显示的信息（「账户将在 x 日被匿名化」）——客户端不能自己
 *     按「现在 + 14 天」算：服务端配置（`DELETION_GRACE_DAYS`）才是唯一真值，客户端算出来
 *     的日期一旦与真实排期不一致，用户看到的就是一条假承诺；
 *  2. **状态幂等要可观测**：重复 `DELETE` 返回**同一个** `deletionScheduledAt`（不会把排期
 *     往后推），客户端据此不重复展示「已提交」。
 */
export const deleteAccountResponseSchema = z.object({
  status: z.literal('deleted_pending'),
  /** 冷静期截止时刻（ISO‑8601 UTC 毫秒）；到期后由 `auth/purge-due` job 匿名化。 */
  deletionScheduledAt: cloudTimestampSchema,
})
export type DeleteAccountResponse = z.infer<typeof deleteAccountResponseSchema>

/**
 * A‑q `POST /account/cancel-deletion` 的出参（`200`）。
 *
 * 两个字段都是**可观测的恢复结果**：`status` 恒为 `active`（撤销成功即回到可登录态）、
 * `deletionScheduledAt` 恒为 `null`（排期已清空）。刻意**不**回 `Me`：撤销注销不签发新
 * token，也不需要复用 B‑a 的全字段投影 —— 做成 `Me` 会让「撤销」看起来像一次登录。
 *
 * 插件侧只能恢复到 `plugins.status='active'`（插件级可逆），**版本审核态不回退**：取消注销
 * 不会让 `yanked` 版本变回 `approved`（那需要重审，data-model §6.3 / AUTH‑9②）。因此本出参
 * 不返回插件恢复数量 —— 那是服务端内部计数，进审计，不进 wire。
 */
export const cancelDeletionResponseSchema = z.object({
  status: z.literal('active'),
  deletionScheduledAt: z.null(),
})
export type CancelDeletionResponse = z.infer<typeof cancelDeletionResponseSchema>

/**
 * A‑r `POST /me/password` 入参（`204`；吊销该用户全部 refresh + 写
 * `audit_logs(password.changed)`）。
 */
export const changePasswordRequestSchema = z.object({
  oldPassword: cloudPasswordSchema,
  newPassword: cloudPasswordSchema,
})
export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>

/** A‑r 的 `?reauth=1` 查询参数（OAuth‑only 账户须先走一遍 provider 的近期挑战）。 */
export const changePasswordQuerySchema = z.object({ reauth: z.literal('1').optional() })
export type ChangePasswordQuery = z.infer<typeof changePasswordQuerySchema>

/**
 * access JWT 的 claims（api.md §5.2 写死）：验签时 **`iss`/`aud` 都要校验**（F‑12b，
 * 防跨服务重放）。`iat`/`exp` 是 epoch 秒（JWT 规范口径），不是毫秒。
 */
export const accessTokenClaimsSchema = z.object({
  iss: z.string().min(1),
  aud: z.string().min(1),
  sub: cloudIdSchema,
  deviceId: cloudIdSchema,
  role: userRoleSchema,
  iat: z.number().int().nonnegative(),
  exp: z.number().int().nonnegative(),
  jti: z.string().min(1),
})
export type AccessTokenClaims = z.infer<typeof accessTokenClaimsSchema>