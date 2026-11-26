import type { FastifyRequest, preHandlerHookHandler } from 'fastify'

import { createBearerGuard } from '../domains/auth/bearer.js'
import type { TokenService } from '../domains/auth/jwt.js'
import { requireAdmin, type ActorContext } from './context.js'
import { assertCsrf } from './csrf.js'

/**
 * **`/admin/**` 的统一鉴权闸门**（ADM‑2，`steps/step-05-review-admin.md`）。
 *
 * 本文件把「最小管理后台」的两档凭证规则收成**一份可复用实现**：Step 4 的 AD‑g
 * （`POST /admin/reviews/:id/hide`）原先在 `domains/admin/routes.ts` 里内联了这三段判定，
 * ADM‑2/ADM‑3 的网页审核面（`src/web/admin/**`）需要**逐字相同**的判定 —— 复制一份
 * 必然分叉（一处改了「WebSession 才要 CSRF」，另一处没改就是一条真实的 CSRF 漏洞）。
 * 于是抽出本文件，`domains/admin/routes.ts` 改为调用它，**行为零变化**
 * （`test/domains/review-moderation.spec.ts` 的 401/403/CSRF 断言原样通过）。
 *
 * ## 三条判定，缺一不可
 *
 * 1. **身份**：`requireAdmin(request)` —— 未认证 ⇒ `401 unauthorized`，已认证但非 admin
 *    ⇒ `403 forbidden`（`http/context.ts` 的唯一实现；RBAC 走 `users.role`，T‑8）。
 * 2. **两档凭证**：
 *    · **Bearer**（桌面/运维脚本）：带 `Authorization: Bearer …` 时走 `createBearerGuard()`
 *      —— 与 `/api/v1/**` 同一份验签与同一套错误码。
 *    · **WebSession**（浏览器）：`installWebSession()` 在根实例解析 `corum_session`，
 *      所以 `requireAdmin` 直接看得到 actor；但**必须**过 CSRF 双提交校验。
 * 3. **顺序**：先认人、再认 CSRF。CSRF 失败必须**一个字节都不落库**，而「认人」比
 *    「认 CSRF」更便宜（无 DB 写）且更基础 —— 匿名请求先得到 401 而不是 403 才是正确的
 *    信息量。
 *
 * ## 为什么 `via === 'webSession'` 才校验 CSRF（这行是判据，不是优化）
 *
 * Bearer 面**不需要** CSRF：跨站页面无法给 `fetch` 加自定义 `Authorization` 头（也不带
 * cookie 凭证），所以 CSRF 对它没有威胁模型。反过来 cookie 面（`SameSite=Lax` 只挡住跨站
 * 子资源，挡不住顶层表单 POST）上任何状态变更端点若不校验 CSRF，就是 F‑12 那类漏洞的
 * 教科书形态。把这行写成一个可读的判据，比靠两条互不相关的注释各自声称安全要好。
 *
 * ## 两个消费面（各取所需，不要混用）
 *
 * | 导出 | 用在 | 做了什么 |
 * |---|---|---|
 * | `assertAdmin(request)` | **读面**（GET 页面/列表） | `requireAdmin`（401/403） |
 * | `assertAdminMutation(request)` | **写面**（任何改状态的请求） | `requireAdmin` + WebSession 才 `assertCsrf` |
 * | `createAdminGuard({ tokens })` | 需要 **Bearer 共存**的端点（AD‑g、将来的 AD‑d/AD‑e） | 上面两者 + `optionalBearer` preHandler |
 *
 * GET 页面**不能**用 `assertAdminMutation()`：GET 没有表单体，`assertCsrf()` 必然因
 * 「没提交令牌」而 403 —— 那会把「看队列」变成「必须先 POST 一次」，是一个纯粹的自伤。
 *
 * ## `optionalBearer` 为什么不是直接 `preHandler: bearerGuard`
 *
 * 那个 guard 在**没有** `Authorization` 头时抛 `401 缺少访问令牌` —— 于是浏览器面（cookie）
 * 永远进不来。这里把「有没有 Bearer」这一位显式判掉，两种凭证才能共存于同一端点。
 * 坏 token 仍然 401（不静默降级成匿名）：静默降级会让「令牌过期」变成「静默变成别人/匿名」。
 *
 * @module src/http/admin-guard
 */

/** 本模块的入口类别名（只用于注释与日志，不构成新的 DB 角色）。 */
export type AdminEntry = 'api' | 'web'

/** 只认 admin（401 / 403）—— **读面**用这个。 */
export function assertAdmin(request: FastifyRequest): ActorContext {
  return requireAdmin(request)
}

/**
 * admin + 「cookie 面必须过 CSRF」—— **写面**用这个。
 *
 * 返回的 actor 供调用方取 `userId` 写审计（本函数不写任何东西）。
 */
export function assertAdminMutation(request: FastifyRequest): ActorContext {
  const actor = requireAdmin(request)
  // Bearer 面不需要 CSRF（见文件头）；WebSession 面必须过
  if (actor.via === 'webSession') assertCsrf(request)
  return actor
}

export interface AdminGuardOptions {
  /**
   * 令牌服务（Bearer 面）。给了 ⇒ 挂 `optionalBearer`；不给 ⇒ 只有 WebSession 面
   * （网页审核面就是这种：浏览器没有 Bearer，少挂一个 guard 就少一条可被误用的入口）。
   */
  readonly tokens?: TokenService | undefined
}

/**
 * `/admin/**` 的请求闸门（一个实例挂在一个 Fastify 插件里，端点各自取用）。
 *
 * ```ts
 * const guard = createAdminGuard({ tokens: options.tokens })
 * app.post('/x', { preHandler: guard.optionalBearer }, async (request) => {
 *   const actor = guard.requireMutation(request)  // 401 / 403 / CSRF 403 都在这里定死
 *   …
 * })
 * ```
 */
export interface AdminGuard {
  /** 有 `Authorization: Bearer …` 就验签（坏 token ⇒ 401）；没有则把身份留给 WebSession。 */
  readonly optionalBearer: preHandlerHookHandler
  /** 读面闸门（`assertAdmin`）。 */
  require: (request: FastifyRequest) => ActorContext
  /** 写面闸门（`assertAdminMutation`）。 */
  requireMutation: (request: FastifyRequest) => ActorContext
}

export function createAdminGuard(options: AdminGuardOptions = {}): AdminGuard {
  const tokens = options.tokens
  const bearerGuard = tokens === undefined ? null : createBearerGuard(tokens)

  const optionalBearer: preHandlerHookHandler = async (request) => {
    if (bearerGuard === null) return
    const header = request.headers.authorization
    if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
      await bearerGuard(request)
    }
  }

  return {
    optionalBearer,
    require: assertAdmin,
    requireMutation: assertAdminMutation,
  }
}