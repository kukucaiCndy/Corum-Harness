import type { FastifyInstance, FastifyRequest } from 'fastify'

import {
  reviewHideRequestSchema,
  reviewIdParamSchema,
} from '@corum/corum-cloud-contract'

import type { CorumCloudDb } from '../../db/client.js'
import { createBearerGuard } from '../auth/bearer.js'
import { createClock, type Clock } from '../auth/clock.js'
import type { TokenService } from '../auth/jwt.js'
import { hashIp } from '../auth/tokens.js'
import { requireAdmin } from '../../http/context.js'
import { assertCsrf } from '../../http/csrf.js'
import { clientIpOf, enforceRateLimit, type RateLimiter } from '../../http/rate-limit.js'
import { validateBody, validateParams } from '../../http/validate.js'
import {
  defaultModerationDeps,
  setReviewHidden,
  type ModerationDeps,
} from '../review/moderation.js'

/**
 * **最小管理后台**（`reference/api.md` §5.5，`/admin/**`）：本单元只落 **AD‑g**
 * `POST /admin/reviews/:id/hide`（F‑11 / MK‑13③）。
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
}