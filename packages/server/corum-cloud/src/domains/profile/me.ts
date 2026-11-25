import { and, eq, ne } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'

import {
  AVATAR_MAX_BYTES,
  profileUpdateRequestSchema,
  type Me,
} from '@corum/corum-cloud-contract'

import type { AppConfig } from '../../config.js'
import type { CorumCloudDb } from '../../db/client.js'
import { pluginVersions, plugins, users } from '../../db/schema.js'
import { createBearerGuard } from '../auth/bearer.js'
import { createClock, type Clock } from '../auth/clock.js'
import type { TokenService } from '../auth/jwt.js'
import { defaultWebBaseUrl } from '../auth/services.js'
import { checkPublisherName } from '../shared/reserved-names.js'
import type { ObjectStorage } from '../../storage/index.js'
import { createApiError, apiErrors } from '../../http/errors.js'
import { requireBearerActor } from '../../http/web-session.js'
import { validateBody } from '../../http/validate.js'
import {
  AVATAR_STATIC_PREFIX,
  avatarUrlForKey,
  registerAvatarUploadRoutes,
  type AvatarRouteOptions,
} from './avatar.js'

/**
 * B‑a `GET /me` / B‑b `PATCH /me`（PROF‑1）。
 *
 * 事实源：`reference/api.md` §5.3 B‑a/B‑b + `reference/data-model.md` §6.4（名字保留规则）
 * + `steps/step-02-auth-profile-web.md` PROF‑1①–⑤。
 *
 * ## 五条判据（就是这里的五段代码）
 *
 * ① `GET /me` 返回 B‑a 的**全字段**且**不含** `password_hash`（`toMe()` 只投影白名单列 ——
 *    `select()` 不写 `select()` 全表，所以哈希从查询那一步就不在内存里）；
 * ② `PATCH` 只接受白名单字段：入参先过 `profileUpdateRequestSchema`（zod `object` 默认
 *    **strip** 未知键）⇒ 多余字段既不会报 400，也**不会透传**进 `set`（用例查库断言「没落库」）；
 * ③ `publisherName` 撞名 ⇒ `409 publisher_taken`；
 * ④ 命中保留规则 ⇒ `422 name_reserved` + `details.rule`（规则 id，§6.4 规则 4）；
 * ⑤ **已上架插件后改名需二次确认**：必须显式带 `confirmPublisherRename: true`，否则
 *    `409 publisher_rename_confirmation_required`（插件名一旦绑定发布者，改名会切断
 *    「已装用户看到的是谁发的」这条链，所以是显式确认而不是静默允许）。
 *
 * ## `confirmPublisherRename` 已进契约（2026‑11‑28 收口）
 *
 * `reference/api.md` §5.3 的 B‑b 行原本没写这个字段，`profileUpdateRequestSchema` 也没有
 * ⇒ 上一版只能在本文件 `.extend()` 出一个**服务端独有**的入参（于是桌面侧永远不会传它，
 * 「改发布者名」在双端合成不出一条能成功的请求）。现在它落在
 * `@corum/corum-cloud-contract` 的 `profileUpdateRequestSchema` 上 —— 它是 **wire 字段**，
 * 服务端因此**不再扩展 schema**，只用契约那一份（契约是入参的唯一事实源）。
 *
 * 仍然只在服务端点名的两个错误码：`publisher_taken`（撞名 409）与
 * `publisher_rename_confirmation_required`（缺确认 409）。契约的错误码枚举尚未逐条收编，
 * 它们以 `PROFILE_ERROR_CODES` 本域常量对外发（形状仍是统一信封的 `error.code`）。
 */

/** 本域新增的错误码（契约层暂未登记，见文件头「契约缺口」）。 */
export const PROFILE_ERROR_CODES = {
  /** B‑b `publisherName` 撞名（PROF‑1③）。 */
  publisherTaken: 'publisher_taken',
  /**
   * B‑b 命中保留名规则（PROF‑1④）。
   *
   * 不能用通用的 `unprocessable_entity`：`src/domains/shared/reserved-names.ts` 的规则 4、
   * 本文件头部判据④、以及 `test/domains/profile.spec.ts` 的断言三处都写明这个码 ——
   * 桌面侧要据此把「名字不合规」提示成可操作的文案，而不是一条泛化的 422。
   */
  nameReserved: 'name_reserved',
  /** B‑b 已上架插件后改名缺二次确认（PROF‑1⑤）。 */
  publisherRenameConfirmationRequired: 'publisher_rename_confirmation_required',
} as const

/**
 * `PATCH /me` 的入参 schema —— **就是契约那一份**（`confirmPublisherRename` 已进契约）。
 *
 * 保留这个别名只为让调用点读起来是本域的入参；它**不是**一个扩展点：以后 B‑b 新增字段
 * 改契约即可（`z.object()` 默认 strip 未知键 ⇒ 白名单机制不是手写清单，而是「契约里有什么」）。
 */
export const meUpdateSchema = profileUpdateRequestSchema

export type MeUpdateInput = z.infer<typeof meUpdateSchema>

/**
 * 头像 URL 的构造与路径前缀**定义在 `./avatar.js`**（一个域只有一个定义点），
 * 这里转出便于 `GET /me` 的调用点只 import 一处。
 */
export { AVATAR_STATIC_PREFIX, avatarUrlForKey }

/** 投影出一行 `users` ⇒ B‑a 的 `Me`（**唯一投影点**；不含 `password_hash`）。 */
export function toMe(row: typeof users.$inferSelect, webBaseUrl: string): Me {
  // `display_name` 是 `text NULL`，但 B‑a 的 wire 字段非 nullable ⇒ 用邮箱域前缀兜底
  const displayName =
    row.displayName !== null && row.displayName.trim() !== ''
      ? row.displayName
      : (row.email.split('@')[0] ?? row.email)
  return {
    id: row.id,
    email: row.email,
    emailVerified: row.emailVerifiedAt !== null,
    displayName,
    avatarUrl: row.avatarKey === null ? null : avatarUrlForKey(row.avatarKey, webBaseUrl),
    bio: row.bio,
    locale: row.locale ?? 'zh-CN',
    role: row.role,
    publisherName: row.publisherName,
    createdAt: row.createdAt.toISOString(),
  }
}

export interface ProfileDeps {
  readonly db: CorumCloudDb
  readonly webBaseUrl: string
  readonly clock: Clock
}

/** 读本人资料（`GET /me` 与 PATCH 的出参共用）。 */
export async function getMe(deps: ProfileDeps, userId: string): Promise<Me> {
  const rows = await deps.db.select().from(users).where(eq(users.id, userId)).limit(1)
  const row = rows[0]
  if (row === undefined) throw apiErrors.notFound('用户不存在')
  return toMe(row, deps.webBaseUrl)
}

/** 该用户是否有**公开可见**的已上架插件（PROF‑1⑤ 的「已上架」判据）。 */
export async function hasPublishedPlugin(db: CorumCloudDb, userId: string): Promise<boolean> {
  const rows = await db
    .select({ pluginId: plugins.id })
    .from(plugins)
    .innerJoin(pluginVersions, eq(pluginVersions.pluginId, plugins.id))
    .where(
      and(
        eq(plugins.ownerUserId, userId),
        eq(plugins.status, 'active'),
        eq(pluginVersions.auditStatus, 'approved'),
      ),
    )
    .limit(1)
  return rows.length > 0
}

/** Postgres 唯一约束冲突（`citext` 撞名会落到这里，见 `users_publisher_name_unique`）。 */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '23505'
  )
}

/**
 * 改本人资料（`PATCH /me`）。
 *
 * 顺序：先算「这次到底改了什么」（未提供 / 与现值相同 ⇒ 不算改），再对**真的要改**的
 * `publisherName` 依次过保留名 → 二次确认 → 撞名三道闸，最后才写库。
 * 三闸全在写之前 ⇒ 失败时**一个字段都没动**（PROF‑1 的判据是 DB 里看出来的）。
 */
export async function updateMe(
  deps: ProfileDeps,
  userId: string,
  patch: MeUpdateInput,
): Promise<Me> {
  const rows = await deps.db.select().from(users).where(eq(users.id, userId)).limit(1)
  const current = rows[0]
  if (current === undefined) throw apiErrors.notFound('用户不存在')

  const nextPublisherName = patch.publisherName
  const renamesPublisher =
    nextPublisherName !== undefined &&
    (current.publisherName === null ||
      current.publisherName.toLowerCase() !== nextPublisherName.toLowerCase())

  if (nextPublisherName !== undefined && renamesPublisher) {
    const verdict = checkPublisherName(nextPublisherName)
    if (verdict.reserved) {
      // 422 而不是 400：名字本身格式合法，是**规则**不允许（§6.4 规则 4）。
      // 码必须是本域具名的 `name_reserved`（判据④ + reserved-names.ts 规则 4 都这么写）：
      // 泛化的 `unprocessable_entity` 会让调用方分不出「保留名」与别的 422。
      throw createApiError(
        422,
        PROFILE_ERROR_CODES.nameReserved,
        '该名字属保留名，不可用作发布者名',
        { field: 'publisherName', rule: verdict.ruleId },
      )
    }
    if (patch.confirmPublisherRename !== true && (await hasPublishedPlugin(deps.db, userId))) {
      throw createApiError(
        409,
        PROFILE_ERROR_CODES.publisherRenameConfirmationRequired,
        '你已有上架插件，改发布者名会影响已发布插件的归属展示；确认请带 confirmPublisherRename: true',
        { field: 'publisherName' },
      )
    }
    const taken = await deps.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.publisherName, nextPublisherName), ne(users.id, userId)))
      .limit(1)
    if (taken.length > 0) {
      throw createApiError(409, PROFILE_ERROR_CODES.publisherTaken, '该发布者名已被占用', {
        field: 'publisherName',
      })
    }
  }

  const set: Partial<typeof users.$inferInsert> = { updatedAt: deps.clock.nowDate() }
  if (patch.displayName !== undefined) set.displayName = patch.displayName
  if (patch.bio !== undefined) set.bio = patch.bio
  if (patch.locale !== undefined) set.locale = patch.locale
  if (nextPublisherName !== undefined) set.publisherName = nextPublisherName

  try {
    const updated = await deps.db.update(users).set(set).where(eq(users.id, userId)).returning()
    const row = updated[0]
    if (row === undefined) throw apiErrors.notFound('用户不存在')
    return toMe(row, deps.webBaseUrl)
  } catch (error) {
    // 并发下「先查没撞、再写撞了」还是可能发生：把唯一约束冲突折成同一个 409
    if (isUniqueViolation(error)) {
      throw createApiError(409, PROFILE_ERROR_CODES.publisherTaken, '该发布者名已被占用', {
        field: 'publisherName',
      })
    }
    throw error
  }
}

/** 路由装配需要的全部依赖（**由接线方注入**：本模块不自建连接池、不自建存储驱动）。 */
export interface ProfileRouteOptions {
  db: CorumCloudDb
  config: AppConfig
  /**
   * 令牌服务（`app.auth.tokens`）—— 用来装 Bearer 守卫。
   *
   * **必填**：本插件自己挂 `preHandler`（`createBearerGuard()`），因为 `auth/**` 的
   * `requireBearer` 是本插件作用域之外的 `preHandler`，不会继承到这里。不传它的话
   * `requireBearerActor()` 只会看到 `actor === null` ⇒ 每条 `/me` 请求都 401。
   */
  tokens: TokenService
  /** 对象存储（PROF‑2 头像；缺它就不能装头像路由，故必填）。 */
  storage: ObjectStorage
  /** 对外的网页 base URL（头像 URL 用它拼）。缺省 `http://<host>:<port>`。 */
  webBaseUrl?: string | undefined
  /** 可注入时钟。 */
  clock?: Clock | undefined
}

/**
 * 装 B‑a / B‑b / B‑c 三条路由（Fastify 插件形态：**导出、不自己挂 app**）。
 *
 * 接线（HTTP worker 负责，一行）：
 * ```ts
 * await app.register(registerProfileRoutes, { prefix: '/api/v1', db, config, storage })
 * ```
 *
 * 鉴权：B‑a/B‑b/B‑c 在 api.md 里都是 **Bearer** ⇒ 用 `requireBearerActor()` 闸门
 * （网页会话 cookie 进不来，见 `src/http/web-session.ts` 的三层分离）。Bearer 的**解密与
 * 验签**属认证核心（另一单元）：它负责在请求上写 actor，本插件只消费 `via === 'bearer'`。
 */
export async function registerProfileRoutes(
  app: FastifyInstance,
  options: ProfileRouteOptions,
): Promise<void> {
  const webBaseUrl = options.webBaseUrl ?? defaultWebBaseUrl(options.config)
  const deps: ProfileDeps = {
    db: options.db,
    webBaseUrl,
    clock: options.clock ?? createClock(),
  }

  // 三条路由都挂同一个守卫（真验签 + 分档错误码），handler 里再取 `requireBearerActor()`
  const bearerGuard = createBearerGuard(options.tokens)

  app.get('/me', { preHandler: bearerGuard }, async (request) => {
    const actor = requireBearerActor(request)
    return getMe(deps, actor.userId)
  })

  app.patch('/me', { preHandler: bearerGuard }, async (request) => {
    const actor = requireBearerActor(request)
    const patch = validateBody(request, meUpdateSchema)
    return updateMe(deps, actor.userId, patch)
  })

  const avatarOptions: AvatarRouteOptions = {
    db: options.db,
    storage: options.storage,
    webBaseUrl,
    maxBytes: AVATAR_MAX_BYTES,
    clock: deps.clock,
    bearerGuard,
  }
  await registerAvatarUploadRoutes(app, avatarOptions)
}