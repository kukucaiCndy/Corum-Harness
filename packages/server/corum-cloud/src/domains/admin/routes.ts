import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'

import {
  cloudIdSchema,
  cloudTimestampSchema,
  pageLimitSchema,
  pluginNameParamSchema,
  reasonSchema,
  reviewHideRequestSchema,
  reviewIdParamSchema,
} from '@corum/corum-cloud-contract'

import type { CorumCloudDb } from '../../db/client.js'
import { createBearerGuard } from '../auth/bearer.js'
import { createClock, type Clock } from '../auth/clock.js'
import type { TokenService } from '../auth/jwt.js'
import { hashIp } from '../auth/tokens.js'
import { queryAuditLogs } from '../audit/index.js'
import { requireAdmin } from '../../http/context.js'
import { assertCsrf } from '../../http/csrf.js'
import { clientIpOf, enforceRateLimit, type RateLimiter } from '../../http/rate-limit.js'
import { validateBody, validateParams, validateQuery } from '../../http/validate.js'
import {
  defaultModerationDeps,
  setReviewHidden,
  type ModerationDeps,
} from '../review/moderation.js'
import { banUser, unbanUser, type AdminBanDeps } from './ban.js'
import { restorePlugin, yankPlugin, type AdminYankDeps } from './yank.js'

/**
 * **最小管理后台**（`reference/api.md` §5.5，`/admin/**`）。
 *
 * 已接线的端点（本文件只做 HTTP 接线，业务在各自的域模块里）：
 *
 * | # | 端点 | 落点 |
 * |---|---|---|
 * | AD‑g | `POST /admin/reviews/:id/hide` | `../review/moderation.ts`（MK‑13③，F‑11） |
 * | AD‑d | `POST /admin/users/:userId/ban` | `./ban.ts`（ADM‑4：级联下架 + 全会话吊销） |
 * | AD‑d′ | `POST /admin/users/:userId/unban` | `./ban.ts`（解封：**版本不回 approved**） |
 * | AD‑e | `POST /admin/plugins/:name/yank` | `./yank.ts`（ADM‑4：只影响本插件） |
 * | AD‑e′ | `POST /admin/plugins/:name/restore` | `./yank.ts`（恢复可见性 ≠ 重新上架） |
 * | AD‑f | `GET /admin/audit` | `../audit/index.ts`（ADM‑5：按 action/actor/时间筛） |
 *
 * AD‑a/AD‑b/AD‑c（审核队列与决策）与 `/admin` 网页面由 ADM‑2/ADM‑3 在同一插件里追加
 * —— 本文件是**多个 worker 共享**的接线点，追加端点时只在末尾加段，不要重排既有段。
 *
 * ## 鉴权：三条判定，缺一不可
 *
 * 1. **身份**：`requireAdmin(request)` —— 未认证 ⇒ `401 unauthorized`，非 admin ⇒ `403 forbidden`
 *    （`http/context.ts` 的唯一实现；RBAC 走 `users.role`，T‑8）。
 * 2. **两档凭证**（api.md §5.5「WebSession + CSRF」与 AD 组的「Admin」口径）：
 *    · **Bearer**（桌面/运维脚本）：带 `Authorization: Bearer …` 时走 `createBearerGuard()`
 *      —— 与 `/api/v1/**` 同一份验签与同一套错误码（`token_expired` / `token_invalid`）。
 *      **不需要 CSRF**：跨站页面无法给 `fetch` 加自定义 `Authorization` 头（也不带 cookie 凭证）；
 *    · **WebSession**（浏览器）：`installWebSession()` 已在根实例解析 `corum_session`，
 *      所以 `requireAdmin` 直接看得到 actor。但**必须**过 CSRF 双提交校验 ——
 *      一个 cookie 面（`SameSite=Lax` 只挡住跨站子资源，挡不住顶层表单 POST）上的
 *      状态变更端点若不校验 CSRF，就是 F‑12 那类漏洞的教科书形态。
 * 3. **顺序**：先认人、再认 CSRF、再取参数、最后限流计数。理由：CSRF 失败必须
 *    **一个字节都不落库**（`assertCsrf()` 的既有纪律），而限流若排在鉴权之前，匿名请求
 *    会消耗别人账户维度的计数（`review` 桶是 ip+account 两维）。
 *
 * `via === 'webSession'` 才校验 CSRF 的写法是刻意的：它把「这个端点能不能被 cookie 面调用」
 * 变成一行可读的判据，而不是靠两条互不相关的注释各自声称安全。
 *
 * ## 前缀与路径
 *
 * 生产装配在 `src/app.ts` 里以 `prefix: '/admin'` 注册（**不带** `/api/v1`：AD 组是网页/运维面，
 * api.md §5.5 的路径就是 `/admin/...`），因此这里写相对路径 `/reviews/:id/hide`。
 *
 * ## 出参
 *
 * `204` + 空体（api.md AD‑g）。**不**回显评论内容或 `average`：审核面不该复制用户正文，
 * 而「剔除效果」由公开面（`GET …/reviews`）自己体现 —— 那才是可被外部验证的口径。
 *
 * @module src/domains/admin/routes
 */

/**
 * AD‑d / AD‑e 的路径参数：`userId` 是 uuid（与 `reviewIdParamSchema` 同一个
 * `cloudIdSchema` —— 脏 uuid 在**路由层**就折成 400/422，不让它走到 DB 的 uuid 转换错）。
 */
const adminUserParamSchema = z.object({ userId: cloudIdSchema })

/**
 * AD‑d / AD‑e 的入参：`{reason}` 必填。
 *
 * 复用契约的 `reasonSchema`（1..500）而不是另写一条：审核理由、注销原因、下架理由在
 * 「长度上限」上必须是同一个数，否则同一段文本在三个入口一处能过一处 422。
 */
const adminReasonRequestSchema = z.object({ reason: reasonSchema })

/**
 * AD‑f 的查询参数（api.md §5.5：`?actor=&action=&targetType=&from=&to=&cursor=`）。
 *
 * **为什么这几个 schema 写在这里而不是契约包**：`/admin/**` 是服务端渲染的网页面
 * （`reference/architecture.md` §4.4），桌面客户端**不调**它 —— 契约包是「双端要分支的
 * wire 形状」的登记处，把只有服务端自己用的入参塞进去会给客户端一个不存在的承诺。
 * 其中 `actor`/`action`/`targetType` 直接复用契约的 uuid/时间/分页口径（`cloudIdSchema`
 * 等），所以「同一语义同一上限」这条纪律仍然成立。
 *
 * `cursor` 是 `audit_logs.id`（bigserial）⇒ 收**正整数**并 `coerce`（query 永远是字符串）。
 */
const adminAuditQuerySchema = z.object({
  actor: cloudIdSchema.optional(),
  action: z.string().min(1).max(100).optional(),
  targetType: z.string().min(1).max(100).optional(),
  from: cloudTimestampSchema.optional(),
  to: cloudTimestampSchema.optional(),
  cursor: z.coerce.number().int().positive().optional(),
  limit: pageLimitSchema.default(20),
})

/** AD‑g 的装配期依赖（四件装配物都是认证域的**同一批实例**，不新建）。 */
export interface AdminRouteOptions {
  readonly db: CorumCloudDb
  /** 令牌服务（Bearer 面）。与其它域一样：本插件自己挂 guard，不继承 auth 那个封装上下文。 */
  readonly tokens: TokenService
  /**
   * 分桶限流器（SEC‑1）。**必须是装配方给的那一个实例**（`app.ts` 传 `auth.rateLimiter`）。
   *
   * 用哪个桶：`review`（ip + account）—— 本端点改的是评论状态，与 R‑b/R‑c/R‑d 写面同域；
   * 桶清单是 12 个固定名字（`http/rate-limit.ts`），**不新开** `admin` 桶（那会让
   * 「桶名是线上判据」这条纪律失效：`429` 的 `details.bucket` 要能对上一份固定清单）。
   */
  readonly rateLimiter: RateLimiter
  /** 时钟（`updated_at`）；缺省 `createClock()`。 */
  readonly clock?: Clock | undefined
  /** `IP_HASH_SALT`：缺省 ⇒ 审计不带 `ip_hash`，不编造摘要。 */
  readonly ipHashSalt?: string | undefined
}

/**
 * 挂 AD‑g（一个端点；后续 AD‑a..AD‑f 由各自 worker 在同一插件里追加，互不覆盖）。
 */
export async function registerAdminRoutes(
  app: FastifyInstance,
  options: AdminRouteOptions,
): Promise<void> {
  const deps: ModerationDeps = defaultModerationDeps(options.db, options.clock ?? createClock())
  const bearerGuard = createBearerGuard(options.tokens)
  const ipHashOf = (request: FastifyRequest): Buffer | null =>
    options.ipHashSalt === undefined ? null : hashIp(options.ipHashSalt, clientIpOf(request))

  /**
   * **可选** Bearer：带 `Authorization: Bearer …` 就按 Bearer 验签（坏 token ⇒ 401，
   * 不静默降级成匿名），不带就把身份留给 WebSession 那条路径。
   *
   * 为什么不直接 `preHandler: bearerGuard`：那个 guard 在**没有** Authorization 头时抛
   * `401 缺少访问令牌` —— 于是浏览器面（cookie）永远进不来。这里把「有没有 Bearer」
   * 这一位显式判掉，两种凭证才能共存于同一端点。
   */
  const optionalBearer = async (request: FastifyRequest): Promise<void> => {
    const header = request.headers.authorization
    if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
      await bearerGuard(request)
    }
  }

  app.post(
    '/reviews/:id/hide',
    { preHandler: optionalBearer },
    async (request, reply) => {
      // ① 身份：401 / 403 在这里定死（非 admin 一律 403，不泄露「这条评论存不存在」）
      const actor = requireAdmin(request)
      // ② cookie 面必须过 CSRF（Bearer 面不需要，理由见文件头）
      if (actor.via === 'webSession') assertCsrf(request)
      // ③ 限流：用 actor 作 account 维（匿名请求走不到这里）
      enforceRateLimit(reply, options.rateLimiter, {
        bucket: 'review',
        keys: { ip: clientIpOf(request), account: actor.userId },
      })
      // ④ 入参：路径 uuid + `{reason, hide?}`（缺省 hide=true，即屏蔽）
      const { id } = validateParams(request, reviewIdParamSchema)
      const body = validateBody(request, reviewHideRequestSchema)

      await setReviewHidden(deps, {
        reviewId: id,
        actorUserId: actor.userId,
        hide: body.hide ?? true,
        reason: body.reason,
        ipHash: ipHashOf(request),
      })

      return reply.code(204).send()
    },
  )

  // ═══════════════════════════════════════════════════════════════════════════
  // ADM‑4：封禁用户 / 下架插件 + 解封/恢复（AD‑d / AD‑e）
  // ═══════════════════════════════════════════════════════════════════════════
  //
  // 四条写端点共用同一套前置（**顺序即判据**，与 AD‑g 逐字一致）：
  //   ① `requireAdmin()`：未认证 401 / 非 admin 403（`http/context.ts` 的唯一实现）；
  //   ② `assertCsrf()`：只有 cookie 面校验（Bearer 面加不了自定义头，见文件头）；
  //   ③ `enforceRateLimit()`：`review` 桶（ip+account），**不新开** `admin` 桶；
  //   ④ 入参（路径 + body）在鉴权与限流之后 —— CSRF 失败必须一个字节都不落库。
  //
  // 业务动作全部在 `./ban.ts` / `./yank.ts` 里（本文件只做 HTTP 接线）：两个模块各自
  // 用一个事务完成「版本轴 + 插件轴 + 审计」，HTTP 层不做部分成功。
  const adminDeps: AdminBanDeps & AdminYankDeps = {
    db: options.db,
    clock: options.clock ?? createClock(),
  }

  /** 四条写端点共用的 admin 闸门（抽出来是为了让「四条端点一条不落」可读）。 */
  const adminWriteGuard = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<{ actorUserId: string }> => {
    const actor = requireAdmin(request)
    if (actor.via === 'webSession') assertCsrf(request)
    enforceRateLimit(reply, options.rateLimiter, {
      bucket: 'review',
      keys: { ip: clientIpOf(request), account: actor.userId },
    })
    return { actorUserId: actor.userId }
  }

  /** AD‑d：封禁用户（级联下架 + 全会话吊销 + 审计）。 */
  app.post('/users/:userId/ban', { preHandler: optionalBearer }, async (request, reply) => {
    const { actorUserId } = await adminWriteGuard(request, reply)
    const { userId } = validateParams(request, adminUserParamSchema)
    const body = validateBody(request, adminReasonRequestSchema)
    await banUser(adminDeps, {
      userId,
      actorUserId,
      reason: body.reason,
      ipHash: ipHashOf(request),
    })
    return reply.code(204).send()
  })

  /**
   * AD‑d 的反向：解封（`users.status` 与 `plugins.status` 回 `active`，
   * **版本 `audit_status` 保持 `yanked`** —— 恢复不等于重新上架，需重审，见 `ban.ts`）。
   */
  app.post('/users/:userId/unban', { preHandler: optionalBearer }, async (request, reply) => {
    const { actorUserId } = await adminWriteGuard(request, reply)
    const { userId } = validateParams(request, adminUserParamSchema)
    const body = validateBody(request, adminReasonRequestSchema)
    await unbanUser(adminDeps, { userId, actorUserId, reason: body.reason, ipHash: ipHashOf(request) })
    return reply.code(204).send()
  })

  /** AD‑e：下架单个插件（只影响本插件，同 owner 的其它插件不受影响）。 */
  app.post('/plugins/:name/yank', { preHandler: optionalBearer }, async (request, reply) => {
    const { actorUserId } = await adminWriteGuard(request, reply)
    const { name } = validateParams(request, pluginNameParamSchema)
    const body = validateBody(request, adminReasonRequestSchema)
    await yankPlugin(adminDeps, { name, actorUserId, reason: body.reason, ipHash: ipHashOf(request) })
    return reply.code(204).send()
  })

  /** AD‑e 的反向：恢复插件可见性（版本仍需重审，ADM‑4④）。 */
  app.post('/plugins/:name/restore', { preHandler: optionalBearer }, async (request, reply) => {
    const { actorUserId } = await adminWriteGuard(request, reply)
    const { name } = validateParams(request, pluginNameParamSchema)
    const body = validateBody(request, adminReasonRequestSchema)
    await restorePlugin(adminDeps, {
      name,
      actorUserId,
      reason: body.reason,
      ipHash: ipHashOf(request),
    })
    return reply.code(204).send()
  })

  // ═══════════════════════════════════════════════════════════════════════════
  // ADM‑5：审计查询（AD‑f `GET /admin/audit`）
  // ═══════════════════════════════════════════════════════════════════════════
  //
  // 只读端点：**不**过 CSRF（`GET` 不改状态，api.md 的 CSRF 要求针对写端点），
  // 但**仍**要 `requireAdmin()` —— 审计流水里有 actor、目标与元数据，非 admin 一条都不该看到。
  // 限流沿用 `review` 桶（同一个实例、同一张计数表）：匿名与非 admin 都走不到计数这一行。
  app.get('/audit', { preHandler: optionalBearer }, async (request, reply) => {
    const actor = requireAdmin(request)
    enforceRateLimit(reply, options.rateLimiter, {
      bucket: 'review',
      keys: { ip: clientIpOf(request), account: actor.userId },
    })
    const query = validateQuery(request, adminAuditQuerySchema)
    const page = await queryAuditLogs(options.db, {
      actor: query.actor,
      action: query.action,
      targetType: query.targetType,
      from: query.from === undefined ? undefined : new Date(query.from),
      to: query.to === undefined ? undefined : new Date(query.to),
      cursor: query.cursor,
      limit: query.limit,
    })
    return { entries: page.entries, nextCursor: page.nextCursor }
  })
}