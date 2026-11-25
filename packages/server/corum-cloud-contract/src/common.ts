/**
 * 云端线协议（wire）公共基元：API 前缀、统一错误信封、跨域复用的标量 schema。
 *
 * 口径来源：`docs/user-management/reference/api.md` 统一约定（前缀 `/api/v1`；成功裸
 * JSON、失败 `{ error: { code, message, details? } }`）与
 * `docs/user-management/reference/data-model.md` §6.1 的列类型。
 *
 * @module @corum/corum-cloud-contract/common
 */

import { z } from 'zod'

/** 云端 API 前缀（api.md 统一约定）。`/registry/**` 与网页面 `/admin/**` 不在前缀内。 */
export const CLOUD_API_PREFIX = '/api/v1' as const

/** uuid 主键（`users` / `plugins` / `plugin_versions` / `plugin_reviews` / `devices` 的 `id`，data-model §6.1）。 */
export const cloudIdSchema = z.uuid()

/**
 * ISO‑8601 时间戳字符串（服务端 `Date#toISOString()` 口径）。
 *
 * 故意不锁死「Z 结尾 / 带 offset」的形态：BE‑2 的 timestamptz 序列化方式尚未落定，
 * 用格式校验器会在双端联调时把合法时间戳判成 400。
 */
export const cloudTimestampSchema = z.string().min(1)

/** 仅日期 `YYYY-MM-DD`（S‑a `series[].date`）。 */
export const cloudDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

/** 邮箱地址（注册 / 登录 / 找回等入口）。 */
export const cloudEmailSchema = z.email()

/** 用户角色（data-model §6.1 `users.role` 枚举；rbac 走 `role` 列而非独立 admins 表，T‑8）。 */
export const userRoleSchema = z.enum(['user', 'admin'])

/**
 * 客户端自报平台（`devices.platform` / A‑d / A‑m 入参）。
 *
 * 按**开放字符串**建模而非枚举：平台值是 Node `process.platform` 口径，桌面只跑
 * darwin / win32 / linux，但把未知平台判成非法会让新平台无从接入（写 `other` 反而
 * 丢掉真实信息）。
 */
export const cloudPlatformSchema = z.string().min(1)

/**
 * 分页入参上界/下界（api.md：`limit≤50`、`offset` 从 0 起）。
 *
 * 查询串是字符串 ⇒ 用 `z.coerce`。**不给默认值**：缺省值属服务端策略（BE‑4/BE‑2 定），
 * 契约层写死默认值会让双端对「未传时到底取多少」各持一说。
 */
export const pageLimitSchema = z.coerce.number().int().min(1).max(50)
export const pageOffsetSchema = z.coerce.number().int().min(0)

/** 错误信封的 `details`（BE‑4：字段级拒因；形状由各域自定，故按开放对象建模）。 */
export const cloudErrorDetailsSchema = z.record(z.string(), z.unknown())

/** 统一错误信封的 `error` 体。 */
export const cloudErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string(),
  details: cloudErrorDetailsSchema.optional(),
})
export type CloudError = z.infer<typeof cloudErrorSchema>

/** 统一错误信封：失败响应一律是这个形状（api.md 统一约定）。 */
export const cloudErrorEnvelopeSchema = z.object({ error: cloudErrorSchema })
export type CloudErrorEnvelope = z.infer<typeof cloudErrorEnvelopeSchema>

/**
 * 文档点名过的错误码。**不是错误码全集**——通用码（校验失败 / 未授权 / 限流 /
 * 内部错误）由 BE‑4 的 `src/http/errors.ts` 统一登记，契约层只钉住「双端要按码分支」
 * 的那几个，避免两处各写一份字符串。
 */
/** B‑b `publisherName` 命中保留名（data-model §6.4；M‑a/M‑b 同名规则同样返回它）。 */
export const CLOUD_ERROR_NAME_RESERVED = 'name_reserved' as const
/** R‑b 评论要求邮箱已验证（api.md R‑b / F‑9）。 */
export const CLOUD_ERROR_EMAIL_UNVERIFIED = 'email_unverified' as const
/** B‑e 最后一个可用登录方式不可解绑（api.md B‑e，`409`）。 */
export const CLOUD_ERROR_LAST_LOGIN_METHOD = 'last_login_method' as const

/**
 * device‑code 轮询的四种「非致命」失败码（api.md A‑n）。
 *
 * 写法说明：api.md 的 A‑n 行用 RFC 8628 简写 `400 {error:'authorization_pending'}`，
 * 但同一份文档的统一约定要求失败走 `{ error: { code, message } }` ⇒ 这四值落在
 * `error.code` 上（不是顶层的 `error` 字符串）。桌面侧按 `error.code` 分支。
 */
export const cloudDeviceTokenErrorCodeSchema = z.enum([
  'authorization_pending',
  'slow_down',
  'expired_token',
  'access_denied',
])
export type CloudDeviceTokenErrorCode = z.infer<typeof cloudDeviceTokenErrorCodeSchema>