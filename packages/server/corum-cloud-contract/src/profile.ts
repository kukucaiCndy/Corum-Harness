/**
 * B 用户资料线协议（api.md §5.3 B‑a ~ B‑f）。
 *
 * `meSchema` 是**双端共享的核心对象**：A‑d/A‑n 的 `user` 字段就是它（见 `auth.ts`），
 * 桌面 `corum-account` 的用户快照也落在它上面（desktop-wiring：用户快照走 `grant` record）。
 *
 * @module @corum/corum-cloud-contract/profile
 */

import { z } from 'zod'
import {
  bioSchema,
  cloudEmailSchema,
  cloudIdSchema,
  cloudTimestampSchema,
  displayNameSchema,
  localeSchema,
  publisherNameSchema,
  userRoleSchema,
} from './common.ts'

/**
 * B‑a `GET /me` 的用户面（B‑b 返回「更新后的 `Me`」，同一形状）。
 *
 * 可空列按 data-model §6.1 落值：`avatar_key` / `bio` / `publisher_name` 是 `text NULL`
 * ⇒ 对应 wire 字段 nullable（不用 optional，避免「缺键」与「显式 null」两种空在双端分叉）；
 * `display_name` / `locale` / `email` 非空列 ⇒ 非 nullable。`emailVerified` 是
 * `email_verified_at IS NOT NULL` 的布尔投影（API 不暴露时间戳）。
 */
export const meSchema = z.object({
  id: cloudIdSchema,
  email: cloudEmailSchema,
  emailVerified: z.boolean(),
  displayName: z.string(),
  avatarUrl: z.string().min(1).nullable(),
  bio: z.string().nullable(),
  locale: z.string(),
  role: userRoleSchema,
  publisherName: z.string().nullable(),
  createdAt: cloudTimestampSchema,
})
export type Me = z.infer<typeof meSchema>

/**
 * B‑b `PATCH /me` 入参。
 *
 * `publisherName` 的规则不在这里表达（唯一、非保留名、占用后不可改）——那是服务端判据，
 * 违规返回 `422 name_reserved`（data-model §6.4）或 `409`。
 */
export const profileUpdateRequestSchema = z.object({
  displayName: displayNameSchema.optional(),
  bio: bioSchema.optional(),
  /**
   * 语言/地区标签。上限 50（`LOCALE_MAX_LENGTH`）—— 没有上限时任意长串会原样落进
   * `users.locale`，而它是 `NOT NULL` 且进出参投影，等于让入参决定行宽。
   */
  locale: localeSchema.optional(),
  /**
   * 发布者名。上限 100（`PUBLISHER_NAME_MAX_LENGTH`）—— `publisher_name` 是 `citext`
   * 唯一列，且要进 `GET /users/:publisherName` 的路由段与页面渲染：无上限就在三处放大。
   */
  publisherName: publisherNameSchema.optional(),
  /**
   * 已上架插件后改 `publisherName` 的**二次确认位**（PROF‑1⑤）。
   *
   * 它属于 **wire**（B‑b 的请求体字段），不是服务端私有开关：桌面侧的「改发布者名」
   * 对话框必须在用户点确认后把它一起发上来，否则同一个请求在双端会有两种语义。
   * 契约里缺这个字段时服务端只能 `.extend()` 出一个只在云端存在的入参 —— 于是
   * 「客户端永远不传 ⇒ 永远 409」看起来像服务端 bug。
   *
   * 缺省 `false` 的语义：**不传就当没确认**（「忘了传」必须落到拒绝侧，不能默认同意）。
   */
  confirmPublisherRename: z.boolean().optional(),
})
export type ProfileUpdateRequest = z.infer<typeof profileUpdateRequestSchema>

/** B‑c 头像上限（api.md B‑c：≤2MiB）。 */
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024

/**
 * B‑c 允许的图片类型（api.md B‑c 白名单）。服务端**按 magic bytes 判**，不信
 * multipart 的 `Content-Type`——这里的声明是给客户端做前置提示用的同一份名单。
 */
export const AVATAR_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const
/**
 * 注意：`z.enum()` 的形参约束是**可变** `string[]`（zod 4.4.3 `_enum<const T extends string[]>`）
 * ⇒ 传 readonly 元组会 typecheck 失败，必须展开一次。
 */
export const avatarMimeTypeSchema = z.enum([...AVATAR_MIME_TYPES])

/** B‑c `POST /me/avatar` 出参。 */
export const avatarUploadResponseSchema = z.object({ avatarUrl: z.string().min(1) })
export type AvatarUploadResponse = z.infer<typeof avatarUploadResponseSchema>

/** 第三方身份提供方（data-model §6.1 `user_identities.provider`）。P0 无 OAuth 路由（E‑2），类型保留供账户面展示已绑定身份。 */
export const identityProviderSchema = z.enum(['github', 'google'])

/** B‑d `GET /me/identities` 的一条。 */
export const userIdentitySchema = z.object({
  provider: identityProviderSchema,
  providerEmail: cloudEmailSchema,
  linkedAt: cloudTimestampSchema,
})
export type UserIdentity = z.infer<typeof userIdentitySchema>

/** B‑d 出参（裸数组，同 A‑g 的形态）。 */
export const identitiesResponseSchema = z.array(userIdentitySchema)
export type IdentitiesResponse = z.infer<typeof identitiesResponseSchema>

/** B‑e `DELETE /me/identities/:provider` 的路径参数。解绑最后一个可用登录方式 ⇒ `409 last_login_method`。 */
export const identityProviderParamSchema = z.object({ provider: identityProviderSchema })

/** B‑f `GET /users/:publisherName` 的路径参数。 */
export const publisherNameParamSchema = z.object({ publisherName: z.string().min(1) })

/**
 * B‑f 公开主页（P0 最小口径：名字 + 头像 + 已上架插件数）。
 *
 * `pluginCount` = 该 publisher 名下**公开可见**的插件数（可见性判据见 api.md F‑6）；
 * 计数在服务端算，客户端不要自己从别的接口凑。
 */
export const publicProfileSchema = z.object({
  publisherName: z.string().min(1),
  displayName: z.string(),
  avatarUrl: z.string().min(1).nullable(),
  pluginCount: z.number().int().nonnegative(),
})
export type PublicProfile = z.infer<typeof publicProfileSchema>