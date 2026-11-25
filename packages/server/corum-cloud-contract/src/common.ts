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
 * ISO‑8601 时间戳字符串。**wire 统一口径 = `Date#toISOString()`**：UTC、带毫秒、
 * 以 `Z` 结尾（形如 `2026-01-01T00:00:00.000Z`）。
 *
 * 双端都不得自行拼时间字符串（不许本地时区、不许省毫秒）——`z.iso.datetime()` 按
 * RFC 3339 校验，发射端只要走 `toISOString()` 就恒等通过。
 */
export const cloudTimestampSchema = z.iso.datetime()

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

/**
 * 入参自由文本的单点上限。
 *
 * 为什么集中在这里：超长文本会在**三处**同时被放大（DB 行宽 / 结构化日志 / 渲染层），
 * 任何一处漏限另两处都无法补救 ⇒ 全部在契约层定死，双端自动同步。
 *
 * 这些上限**只作用于入参**：输出侧不复用同一上限——历史行与服务端生成的文案不保证落在
 * 新上限内，用入参上限校验出参会让老数据把 `GET /me` 打成 500。
 */
export const DISPLAY_NAME_MAX_LENGTH = 100
export const BIO_MAX_LENGTH = 2000
/**
 * 发布者名（B‑b `publisherName`）。与显示名同档 100：它会被 `citext` 唯一化并进 URL/页面。
 *
 * 必须**有限**：`publisher_name` 是 `citext` 唯一列，没有上限时一个 1MB 名字会同时撑爆
 * 唯一索引、`GET /users/:publisherName` 的路由段与网页面渲染（三处放大，见上）。
 */
export const PUBLISHER_NAME_MAX_LENGTH = 100
/**
 * 语言/地区标签（B‑b `locale`，形如 `zh-CN`）。50 足够 BCP‑47 的常见形态（含变体/扩展），
 * 又不至于让一个任意长串落进 `users.locale`。
 */
export const LOCALE_MAX_LENGTH = 50
export const DEVICE_NAME_MAX_LENGTH = 120
export const REVIEW_BODY_MAX_LENGTH = 5000
export const REASON_MAX_LENGTH = 500
export const INSTALL_ID_MAX_LENGTH = 200
export const OUTCOME_MAX_LENGTH = 100
/** 客户端自报标识（A‑m `clientId`）——同类「客户端字符串」与 installId 同档。 */
export const CLIENT_ID_MAX_LENGTH = 200

/** 显示名（A‑a 注册 / B‑b 改资料共用同一上限）。 */
export const displayNameSchema = z.string().min(1).max(DISPLAY_NAME_MAX_LENGTH)
/** 发布者名（B‑b 入参）。唯一性/保留名属服务端判据，长度上限在契约层钉住。 */
export const publisherNameSchema = z.string().min(1).max(PUBLISHER_NAME_MAX_LENGTH)
/** 语言/地区标签（B‑b 入参）。 */
export const localeSchema = z.string().min(1).max(LOCALE_MAX_LENGTH)
/** 个人简介（可清空为空串，故只设上限）。 */
export const bioSchema = z.string().max(BIO_MAX_LENGTH)
/** 设备名（A‑d 登录 / A‑m device‑code 共用）。 */
export const deviceNameSchema = z.string().min(1).max(DEVICE_NAME_MAX_LENGTH)
/** 评论正文（R‑b / R‑c 共用）。 */
export const reviewBodySchema = z.string().min(1).max(REVIEW_BODY_MAX_LENGTH)
/** 理由/拒因类文本（A‑p 注销原因、AD‑g 隐藏理由）。 */
export const reasonSchema = z.string().min(1).max(REASON_MAX_LENGTH)
/** 安装事件 id（M‑j，客户端生成、用于去重）。 */
export const installIdSchema = z.string().min(1).max(INSTALL_ID_MAX_LENGTH)
/** 安装结果（M‑j；取值 api.md 未枚举，故只限长度）。 */
export const outcomeSchema = z.string().min(1).max(OUTCOME_MAX_LENGTH)
/** 客户端自报标识（A‑m `clientId`）。 */
export const clientIdSchema = z.string().min(1).max(CLIENT_ID_MAX_LENGTH)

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