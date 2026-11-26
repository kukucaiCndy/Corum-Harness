import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import type { Clock } from '../../domains/auth/clock.js'
import {
  decideDeviceCode,
  findPendingDeviceCode,
  type DeviceCodeDecision,
  type DeviceCodeDecisionResult,
} from '../../domains/auth/device-code.js'
import type { AuthServices } from '../../domains/auth/services.js'
import { getActor } from '../../http/context.js'
import { csrfGuard, getCsrfToken } from '../../http/csrf.js'
import { apiErrors } from '../../http/errors.js'
import { clientIpOf, enforceRateLimit, RETRY_AFTER_HEADER } from '../../http/rate-limit.js'
import type { WebSessionLog } from '../../domains/auth/web-session.js'
import { markup, type NavActor, type Page } from '../templates.js'
import {
  deviceApprovalPage,
  deviceDecisionPage,
  deviceEntryPage,
  formatDeviceCreatedAt,
} from './pages.js'
import {
  DECISION_FIELD,
  DEVICE_STATE_QUERY_PARAM,
  DEVICE_STATES,
  DEVICE_WEB_PATHS,
  USER_CODE_FIELD,
  USER_CODE_QUERY_PARAM,
  safeNextPath,
} from './paths.js'

/**
 * device 批准页的路由（A‑o / AUTH‑7⑨⑩；F‑3 的浏览器侧）。
 *
 * | 路由 | 鉴权 | 桶 | 说明 |
 * | --- | --- | --- | --- |
 * | `GET /device` | 匿名可看（输码表单） | 未带码不计数 | 带 `user_code` 时**要登录**，且计数 + 冷却 |
 * | `POST /device/approve` | **WebSession + CSRF** | `device-approve` + 失败冷却 | approve/deny 同一个 action |
 * | `GET /device/done` | 已登录 | — | 结果确认页（`?state=approved\|denied`） |
 *
 * ## 为什么不是 Bearer
 *
 * 批准发生在**浏览器**里（api.md A‑o 的鉴权列写的是 WebSession）：浏览器没有 Bearer，
 * 而把 Bearer 塞进 URL/cookie 会让「删一行 `web_sessions` 就整体失效」这条语义漏一条腿
 * （`src/http/web-session.ts` 的 `requireWebSessionActor` 文件头讲的是同一件事）。
 * 所以这里用 `getActor()` 判断 `via === 'webSession'`，**不接受** Bearer 会话。
 *
 * ## 三道闸门，缺一不可（F‑3）
 *
 * 1. **CSRF**：`preHandler: csrfGuard` —— 在处理器之前跑完并抛错，缺令牌时 handler
 *    一个字节都不执行（「403 但仍落了一半」不是要小心避免，而是不可达）。
 * 2. **独立粗粒度桶**（`device-approve`，10/600s/IP）：挡「一个 IP 刷码空间」。
 * 3. **失败冷却**（`checkApproveGuard` / `recordApproveFailure`，键 = IP + 会话 + userCode）：
 *    同 `IP+会话+码` 失败达上限 ⇒ 冷却期内**连库都不查**直接 429。这一层才是防枚举的关键
 *    —— 粗粒度桶挡不住「换着码猜、每个码只猜几次」的形态。
 *
 * **限流必须在 try 之外**（本文件的写法与 `web/routes.ts` 的登录/注册 POST 一致）：
 * 处理器里若包了 `try/catch` 把 `ApiError` 折成页面，放在里面的 429 会被折成别的形状，
 * 限流就从响应上消失了（锁还在计数，但没人看得见）。
 *
 * ## 为什么注册在**网页面的封装上下文里**（由 `registerWebRoutes` 调用）
 *
 * 表单 POST 走 `application/x-www-form-urlencoded`，而那个 content-type parser 注册在
 * 网页面上（`web/routes.ts`）；本文件若作为**兄弟**上下文注册，就收不到它（症状：415）。
 * 顺带也复用同一个 `setErrorHandler`：429 在这里渲染成**HTML 错误页**，而不是 JSON 信封。
 */

const APPROVE_BUCKET = 'device-approve'

/** 批准/拒绝的失败统一文案（**不区分**「码不存在 / 已过期 / 已处理」，见域层注释）。 */
export const DEVICE_CODE_INVALID_NOTICE = '这个验证码无效、已过期，或已经被处理过了。请回到客户端重新发起登录。'

/** 输码形状非法时的页内提示（区别于「码不存在」：这条不消耗数据库查询）。 */
export const DEVICE_CODE_FORMAT_NOTICE = '验证码是 8 位字符（形如 XXXX-XXXX），请照客户端显示的内容填写。'

/** 冷却/超限时的对外文案（与 `apiErrors.rateLimited` 的缺省一致，便于统一断言）。 */
const DEVICE_RATE_LIMIT_NOTICE = '请求过于频繁，请稍后重试'

export interface RegisterDeviceWebRoutesOptions {
  /** 认证域服务（与 API 路由**同一个对象**，限流器因此是同一份计数）。 */
  readonly services: AuthServices
  /** 可注入时钟（票的过期与「x 分钟前」都走它，页面不调 `Date.now()`）。 */
  readonly clock: Clock
  /** 顶栏身份：由 `registerWebRoutes` 传入它自己的 `loadNavActor`（同一份实现，不复制）。 */
  readonly loadNavActor: (request: FastifyRequest) => Promise<NavActor | null>
  readonly log?: WebSessionLog | undefined
}

/** 表单字段读取（只认字符串；数组/对象/数字一律当空 —— 表单不该出现这些形态）。 */
function formValue(body: unknown, key: string): string {
  if (body === null || typeof body !== 'object') return ''
  const value = (body as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

/** query 参数读取（同上：只认字符串）。 */
function queryValue(request: FastifyRequest, key: string): string {
  const query: unknown = request.query
  if (query === null || typeof query !== 'object') return ''
  const value = (query as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

/** 发一页 HTML（本文件唯一的页面出站口，与 `web/routes.ts` 同形）。 */
function sendPage(reply: FastifyReply, status: number, page: Page): FastifyReply {
  return reply.code(status).type('text/html; charset=utf-8').send(markup(page))
}

/** `303` 跳转（POST → GET：刷新不会重复提交决定）。 */
function redirectTo(reply: FastifyReply, location: string): FastifyReply {
  return reply.code(303).header('location', location).send()
}

/**
 * 当前请求的**网页会话**主体（`null` = 匿名或 Bearer）。
 *
 * 只接受 `via === 'webSession'`：Bearer 进来时按匿名处理（跳登录），而不是 401 ——
 * 浏览器手里永远不会有一枚 Bearer，把「带错凭证」与「没登录」区分开只会让页面出现
 * 一条用户无法理解的分支。
 */
function webSessionActor(request: FastifyRequest): { userId: string; sessionId: string } | null {
  const actor = getActor(request)
  if (actor === null || actor.via !== 'webSession' || actor.sessionId === null) return null
  return { userId: actor.userId, sessionId: actor.sessionId }
}

/** 匿名时跳登录，并把**校验过的**回跳目标带上（`safeNextPath`，防 open redirect）。 */
function redirectToLogin(request: FastifyRequest, reply: FastifyReply, intended: string): FastifyReply {
  const next = safeNextPath(intended) ?? DEVICE_WEB_PATHS.approve
  return redirectTo(reply, `/login?next=${encodeURIComponent(next)}`)
}

export async function registerDeviceWebRoutes(
  app: FastifyInstance,
  options: RegisterDeviceWebRoutesOptions,
): Promise<void> {
  const { services, clock, loadNavActor } = options

  /**
   * 消费一次 `device-approve` 粗粒度桶；超限 ⇒ `429` + `Retry-After`（统一出口）。
   *
   * 这一层只按 IP 计（桶的 `dimensions` 就是这个），细粒度在下面的冷却里。
   */
  function limitApprove(request: FastifyRequest, reply: FastifyReply): void {
    enforceRateLimit(reply, services.rateLimiter, {
      bucket: APPROVE_BUCKET,
      keys: { ip: clientIpOf(request) },
      message: DEVICE_RATE_LIMIT_NOTICE,
    })
  }

  /** 当前请求的冷却键（IP + 网页会话 + 提交的码；码原样传入，限流器自己大写归一）。 */
  function guardKeys(
    request: FastifyRequest,
    sessionId: string,
    userCode: string,
  ): { ip: string; sessionId: string; userCode: string } {
    return { ip: clientIpOf(request), sessionId, userCode }
  }

  /** 冷却中 ⇒ `429`（**不查库**：这是 F‑3 防枚举的关键，见文件头第 3 条）。 */
  function assertNotCooling(
    request: FastifyRequest,
    reply: FastifyReply,
    keys: { ip: string; sessionId: string; userCode: string },
  ): void {
    const decision = services.rateLimiter.checkApproveGuard(keys)
    if (decision.allowed) return
    reply.header(RETRY_AFTER_HEADER, String(decision.retryAfterSeconds))
    throw apiErrors.rateLimited(DEVICE_RATE_LIMIT_NOTICE, {
      bucket: APPROVE_BUCKET,
      reason: 'approve_cooldown',
      retryAfterSeconds: decision.retryAfterSeconds,
    })
  }

  // ── GET /device：输码表单 / 待批票展示 ────────────────────────────────────
  app.get(DEVICE_WEB_PATHS.approve, async (request, reply) => {
    const rawCode = queryValue(request, USER_CODE_QUERY_PARAM)
    const csrfToken = getCsrfToken(request)
    const actor = await loadNavActor(request)

    // 没带码 ⇒ 只渲染输码表单（纯 GET、无状态变更、不计数）
    if (rawCode.trim() === '') {
      return sendPage(reply, 200, deviceEntryPage({ csrfToken, actor }))
    }

    const session = webSessionActor(request)
    // 匿名带码 ⇒ 跳登录并带回原目标（`safeNextPath` 只交出站内路径）
    if (session === null) {
      return redirectToLogin(
        request,
        reply,
        `${DEVICE_WEB_PATHS.approve}?${USER_CODE_QUERY_PARAM}=${encodeURIComponent(rawCode)}`,
      )
    }

    // 查码本身也是「猜码」的一条通道 ⇒ 同样计数 + 冷却
    limitApprove(request, reply)
    const keys = guardKeys(request, session.sessionId, rawCode)
    assertNotCooling(request, reply, keys)

    const view = await findPendingDeviceCode(services, rawCode)
    if (view === null) {
      const guard = services.rateLimiter.recordApproveFailure(keys)
      if (!guard.allowed) {
        // 这次失败把键打进冷却 ⇒ 直接按冷却回应（下一次请求才会走到 429，这里先给出提示）
        reply.header(RETRY_AFTER_HEADER, String(guard.retryAfterSeconds))
      }
      return sendPage(
        reply,
        400,
        deviceEntryPage({
          csrfToken,
          actor,
          userCode: rawCode.slice(0, 16),
          error: DEVICE_CODE_INVALID_NOTICE,
        }),
      )
    }

    // 猜中一次 ⇒ 清空失败计数（「差一次就冷却」的残留不该留在下一张票上）
    services.rateLimiter.recordApproveSuccess(keys)
    const now = clock.nowDate()
    return sendPage(
      reply,
      200,
      deviceApprovalPage({
        csrfToken,
        actor,
        view: {
          userCode: view.userCode,
          deviceName: view.deviceName,
          platform: view.platform,
          createdAtText: formatDeviceCreatedAt(view.createdAt, now),
          coarseLocation: view.coarseLocation,
        },
      }),
    )
  })

  // ── POST /device/approve：批准 / 拒绝（同一 action，靠 `decision` 字段分流）──
  app.post(DEVICE_WEB_PATHS.decisionSubmit, { preHandler: csrfGuard }, async (request, reply) => {
    const rawCode = formValue(request.body, USER_CODE_FIELD)
    const rawDecision = formValue(request.body, DECISION_FIELD)

    const session = webSessionActor(request)
    if (session === null) {
      // 匿名提交（CSRF 已通过）⇒ 跳登录；**零写**：下面的所有分支都在登录之后
      return redirectToLogin(request, reply, DEVICE_WEB_PATHS.approve)
    }

    const actor = await loadNavActor(request)
    const csrfToken = getCsrfToken(request)

    // **限流在 try 之外**（见文件头）：这两行一旦进 try，429 就会被折成页面
    limitApprove(request, reply)
    const keys = guardKeys(request, session.sessionId, rawCode)
    assertNotCooling(request, reply, keys)

    const decision: DeviceCodeDecision | null =
      rawDecision === 'approve' ? 'approve' : rawDecision === 'deny' ? 'deny' : null

    // 形状非法 / decision 非法 ⇒ 记一次失败再给页内提示（不查库）
    if (decision === null || rawCode.trim() === '') {
      services.rateLimiter.recordApproveFailure(keys)
      return sendPage(
        reply,
        400,
        deviceEntryPage({
          csrfToken,
          actor,
          userCode: rawCode.slice(0, 16),
          error: DEVICE_CODE_FORMAT_NOTICE,
        }),
      )
    }

    const result: DeviceCodeDecisionResult = await decideDeviceCode(services, {
      userCode: rawCode,
      userId: session.userId,
      decision,
    })

    if (result === 'not_found') {
      services.rateLimiter.recordApproveFailure(keys)
      return sendPage(
        reply,
        400,
        deviceEntryPage({
          csrfToken,
          actor,
          userCode: rawCode.slice(0, 16),
          error: DEVICE_CODE_INVALID_NOTICE,
        }),
      )
    }

    services.rateLimiter.recordApproveSuccess(keys)
    return redirectTo(
      reply,
      `${DEVICE_WEB_PATHS.done}?${DEVICE_STATE_QUERY_PARAM}=${result === 'approved' ? DEVICE_STATES.approved : DEVICE_STATES.denied}`,
    )
  })

  // ── GET /device/done：结果确认页 ──────────────────────────────────────────
  app.get(DEVICE_WEB_PATHS.done, async (request, reply) => {
    const session = webSessionActor(request)
    if (session === null) return redirectToLogin(request, reply, DEVICE_WEB_PATHS.approve)
    const raw = queryValue(request, DEVICE_STATE_QUERY_PARAM)
    // 只认两个已知值；其它值（含手改的）一律按「未完成/已拒绝」之外的缺省形态展示
    const state = raw === DEVICE_STATES.approved ? DEVICE_STATES.approved : DEVICE_STATES.denied
    return sendPage(
      reply,
      200,
      deviceDecisionPage({
        csrfToken: getCsrfToken(request),
        actor: await loadNavActor(request),
        state,
      }),
    )
  })
}