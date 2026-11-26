import { eq } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import type { CorumCloudDb } from '../../db/client.js'
import { users } from '../../db/schema.js'
import type { Clock } from '../../domains/auth/clock.js'
import type { MailQueue } from '../../domains/auth/mail-queue.js'
import { notifyReviewDecision } from '../../domains/market/review-notify.js'
import {
  countReviewQueue,
  decideReviewVersion,
  decodeReviewCursor,
  getReviewDetail,
  invalidReviewDecision,
  isReviewDecision,
  isReviewQueueStatus,
  listReviewQueue,
  resubmitReviewVersion,
  REVIEW_ADMIN_ERROR_CODES,
  REVIEW_QUEUE_PAGE_SIZE,
} from '../../domains/admin/review.js'
import { STATE_MACHINE_ERROR_CODES, transitionAuditStatus } from '../../domains/market/state-machine.js'
import { assertAdminMutation, createAdminGuard } from '../../http/admin-guard.js'
import { getActor } from '../../http/context.js'
import { getCsrfToken } from '../../http/csrf.js'
import { createApiError, toErrorEnvelope } from '../../http/errors.js'
import { hashIp } from '../../domains/auth/tokens.js'
import { clientIpOf } from '../../http/rate-limit.js'
import type { ObjectStorage } from '../../storage/index.js'
import { WEB_FORM_BODY_LIMIT_BYTES, WEB_FORM_CONTENT_TYPE, parseUrlEncodedForm } from '../routes.js'
import { errorCopyFor, errorPage, markup, type NavActor, type Page } from '../templates.js'
import {
  adminHomePage,
  formatAdminTime,
  formatBytes,
  formatWaiting,
  jsonText,
  manifestKeyViews,
  reviewDetailPage,
  reviewQueuePage,
  type AdminOperator,
  type GateIssueView,
  type ReviewDetailView,
} from './pages.js'
import {
  ADMIN_DECISION_FIELD,
  ADMIN_NOTICES,
  ADMIN_NOTICE_PARAM,
  ADMIN_QUEUE_CURSOR_PARAM,
  ADMIN_QUEUE_STATUS_PARAM,
  ADMIN_REASON_FIELD,
  ADMIN_WEB_PATHS,
  adminReviewDecisionPath,
  adminReviewDetailPath,
  adminReviewQueuePath,
  adminReviewResubmitPath,
} from './paths.js'

/**
 * **审核后台的网页面路由**（ADM‑2 / ADM‑3；`src/app.ts` 直接按绝对路径注册，无 `prefix`）。
 *
 * | 路由 | 鉴权 | 对应 |
 * |---|---|---|
 * | `GET  /admin` | admin（401 / 403 → HTML 错误页） | ADM‑2①④ |
 * | `GET  /admin/review/queue` | admin | AD‑a（ADM‑3①） |
 * | `GET  /admin/review/:pluginId/:version` | admin | AD‑b（ADM‑3②） |
 * | `POST /admin/review/:pluginId/:version/decision` | admin + **CSRF** | AD‑c（ADM‑3③④⑤⑥） |
 * | `POST /admin/review/:pluginId/:version/resubmit` | admin + **CSRF** | ADM‑4④ 的可用面（`yanked → submitted` 重审） |
 *
 * ## 为什么注册成**独立封装上下文**（而不是塞进 `registerAdminRoutes` / `registerWebRoutes`）
 *
 * 三件事互不理睬的两个邻居：
 *  · `registerAdminRoutes`（`/admin` 前缀，MK‑13 的 AD‑g）是 **JSON 面**：它的错误形状是
 *    BE‑4 统一信封，**没有** urlencoded 解析器；
 *  · `registerWebRoutes`（网页面）是**登录/注册/device** 的上下文，它自己的 `setErrorHandler`
 *    渲染 HTML 错误页 —— 但它的路由表里不该出现 `/admin/**`（Step 5 的边界）。
 *
 * 本面两者都要：**表单 POST 要 urlencoded 解析器**，**错误要渲染成 HTML 页**（审核员看到 JSON
 * 信封等于把后台做成半成品），同时**保留** JSON 请求的能力（运维脚本 `curl -H 'content-type:
 * application/json'` 打决策端点时拿 `{auditStatus}`，与 api.md AD‑c 的出参一致）。
 * 于是本文件自建一个封装上下文：`addContentTypeParser` 只影响这里（不放松 `/api/v1/**` 的
 * 415 判据），`setErrorHandler` 也只影响这里。
 *
 * ## 非 admin 一律 `403`（ADM‑2①），而且是**页面**
 *
 * `requireAdmin()`（`http/context.ts`）对「已登录但不是 admin」抛 `403 forbidden`；本上下文的
 * 错误出口把它渲染成 `templates.ts` 的 `forbidden` 错误页（「无权访问」+ 错误码），状态码 403。
 * 这满足判据的两半：**不是 404**（路由存在、权限不足是两件事）、**不是白屏**（有可读页面）。
 * 匿名访问是 `401 unauthorized` —— 与「登录了但不是 admin」严格分开：把两者折成同一个码会让
 * 「去登录」这条正确的下一步消失。两者都是 HTML 页面，都不是白屏。
 *
 * ## 表单 POST 的 CSRF（ADM‑2③）
 *
 * 每个表单都带 `_csrf` hidden（`getCsrfToken()`），`POST` 走 `assertAdminMutation()`
 * （= `requireAdmin` + WebSession 才 `assertCsrf`）。**缺令牌 ⇒ `403 csrf_failed` 且一个字节
 * 都不落库** —— 校验点在所有写操作之前（`assertCsrf()` 的既有纪律）。
 *
 * ## 为什么审核决策**不消费限流桶**
 *
 * 12 个桶是固定清单（`http/rate-limit.ts`），本面不新开桶；但**也不**复用 `review` 桶
 * （10 次/小时/账户）：审核员一小时处理几十条是正常量，复用它会把自己的后台打成 429。
 * 审核面的闸门是「admin + CSRF + 状态机 CAS」，不是频率。
 *
 * ## 没有的东西（判据要求它们不存在）
 *
 * 队列页**没有**多选/一键通过的控件，详情页**没有**「与上一已上架版本比较」的区块（F‑8）。
 * 决策永远是「一条一条点」。
 */

export interface RegisterAdminWebRoutesOptions {
  readonly db: CorumCloudDb
  /** 对象存储（详情页读 README 原文）。与上传/头像**同一个实例**，不新建驱动。 */
  readonly storage: ObjectStorage
  /** 时钟（等待时长、首页计数的时间基准；测试可注入）。 */
  readonly clock: Clock
  /** 发信队列（MK‑14；**只入队**，请求路径不进 SMTP）。 */
  readonly mailQueue: Pick<MailQueue, 'enqueue'>
  /** `IP_HASH_SALT`：缺省 ⇒ 审计不带 `ip_hash`（不编造摘要）。 */
  readonly ipHashSalt?: string | undefined
}

/** 表单字段读取（只认字符串；数组/对象一律当空 —— 表单不该出现这些形态）。 */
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

/** 发一页 HTML（本上下文唯一的页面出站口，与 `web/routes.ts` 同形）。 */
function sendPage(reply: FastifyReply, status: number, page: Page): FastifyReply {
  return reply.code(status).type('text/html; charset=utf-8').send(markup(page))
}

/** `303` 跳转（POST → GET：刷新不会重复提交决定）。 */
function redirectTo(reply: FastifyReply, location: string): FastifyReply {
  return reply.code(303).header('location', location).send()
}

/**
 * 请求是不是 JSON（决定「出错渲染页面」还是「出错回统一信封」）。
 *
 * 判据只看 `Content-Type`，不猜 `Accept`：GET 页面请求没有 `Content-Type` ⇒ 走页面分支
 * （审核员看到的是 HTML 错误页）；`curl -H 'content-type: application/json'` ⇒ 走信封分支
 * （运维脚本拿到 `{ error: { code, message } }`）。两条分支都不看 query/UA 之类的软信号。
 */
function isJsonRequest(request: FastifyRequest): boolean {
  const contentType = request.headers['content-type']
  return typeof contentType === 'string' && contentType.includes('application/json')
}

/** 路径参数：`pluginId` 必须是 uuid（不是就 400，不拿去查库）。 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function readParams(request: FastifyRequest): { pluginId: string; version: string } {
  const params: unknown = request.params
  const record = params !== null && typeof params === 'object' ? (params as Record<string, unknown>) : {}
  const pluginId = typeof record['pluginId'] === 'string' ? record['pluginId'].trim() : ''
  const version = typeof record['version'] === 'string' ? record['version'].trim() : ''
  if (!UUID_PATTERN.test(pluginId)) {
    throw createApiError(400, 'validation_failed', '插件 id 不是合法的 uuid', { field: 'pluginId' })
  }
  if (version === '') {
    throw createApiError(400, 'validation_failed', '版本号不能为空', { field: 'version' })
  }
  return { pluginId, version }
}

/**
 * 当前操作者（ADM‑2④：页面上必须有明确的操作者标识）。
 *
 * 两档凭证都能走到这里，`admin-guard` 已经放行过（浏览器 = WebSession，运维脚本 = Bearer）：
 * 身份**只**来自 `getActor()`（`installWebSession` / `createBearerGuard` 写入的同一个状态机），
 * 本函数不做第二套鉴权 —— 它只负责「把人名读出来」这一件事。
 *
 * 页面要展示的是**库里的当前值**：名字走 `users`（注销匿名化后自然变成「已注销用户」，
 * 不复制旧名），邮箱是后台面唯一可靠的账号标识。
 */
async function loadOperator(
  db: CorumCloudDb,
  request: FastifyRequest,
): Promise<{ operator: AdminOperator; actor: NavActor | null }> {
  const actor = getActor(request)
  if (actor === null) {
    throw createApiError(401, 'unauthorized', '审核后台需要网页登录会话')
  }
  const rows = await db
    .select({ email: users.email, displayName: users.displayName })
    .from(users)
    .where(eq(users.id, actor.userId))
    .limit(1)
  const row = rows[0]
  const email = row?.email ?? ''
  const displayName = row?.displayName ?? (email === '' ? '（未知账号）' : (email.split('@')[0] ?? email))
  return {
    operator: {
      email,
      displayName,
      role: actor.role,
      via: actor.via,
      // 会话 id 的尾号足够「同一个人开两个标签页」时区分，且不足以被拿去复用
      sessionIdTail: actor.sessionId === null ? null : actor.sessionId.slice(-6),
    },
    actor: row === undefined ? null : { email: row.email, displayName },
  }
}

/** 门禁条目收窄（契约 `gateIssueSchema` 的 `{pkg, rule, message}`；脏值折空串）。 */
function gateIssuesOf(report: Record<string, unknown> | null, key: 'errors' | 'warnings'): GateIssueView[] {
  if (report === null) return []
  const raw = report[key]
  if (!Array.isArray(raw)) return []
  const out: GateIssueView[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    out.push({
      pkg: typeof record['pkg'] === 'string' ? record['pkg'] : '',
      rule: typeof record['rule'] === 'string' ? record['rule'] : '',
      message: typeof record['message'] === 'string' ? record['message'] : '',
    })
  }
  return out
}

/** 读 README 原文（「没有 / 读不到」折成 `null`，理由与 `search.ts` 的同名逻辑一致）。 */
async function readReadme(
  storage: RegisterAdminWebRoutesOptions['storage'],
  readmeKey: string | null,
): Promise<string | null> {
  if (readmeKey === null) return null
  try {
    const { body } = await storage.get(readmeKey)
    return body.toString('utf8')
  } catch {
    return null
  }
}

/** 提示回显的取值范围（`?notice=` 只认这三个枚举值，query 的内容不参与回显）。 */
const REVIEW_NOTICES = [
  ADMIN_NOTICES.approved,
  ADMIN_NOTICES.rejected,
  ADMIN_NOTICES.resubmitted,
] as const

type ReviewNotice = (typeof REVIEW_NOTICES)[number]

function noticeOf(raw: string): ReviewNotice | undefined {
  return (REVIEW_NOTICES as readonly string[]).includes(raw) ? (raw as ReviewNotice) : undefined
}

export async function registerAdminWebRoutes(
  app: FastifyInstance,
  options: RegisterAdminWebRoutesOptions,
): Promise<void> {
  const { db, clock } = options
  const guard = createAdminGuard()
  const ipHashOf = (request: FastifyRequest): Buffer | null =>
    options.ipHashSalt === undefined ? null : hashIp(options.ipHashSalt, clientIpOf(request))

  // ── 表单体解析（浏览器原生表单 POST）────────────────────────────────────────
  // 与 `web/routes.ts` 用的是同一个编码与同一个上限；解析器只在本上下文生效。
  app.addContentTypeParser(
    WEB_FORM_CONTENT_TYPE,
    { parseAs: 'string', bodyLimit: WEB_FORM_BODY_LIMIT_BYTES },
    (_request, body, done) => {
      if (typeof body !== 'string') {
        done(new Error('表单请求体必须是字符串'))
        return
      }
      done(null, parseUrlEncodedForm(body))
    },
  )

  // ── 错误出口：页面请求 ⇒ HTML 错误页；JSON 请求 ⇒ 统一信封 ────────────────────
  app.setErrorHandler((error, request, reply) => {
    const { status, envelope } = toErrorEnvelope(error)
    if (status >= 500) request.log.error({ err: error }, '审核后台未捕获异常')
    else request.log.warn({ statusCode: status, errorCode: envelope.error.code }, '审核后台请求被拒绝')
    if (reply.sent) return

    reply.code(status)
    reply.header('x-request-id', request.id)
    if (isJsonRequest(request)) {
      reply.type('application/json; charset=utf-8')
      reply.send(envelope)
      return
    }
    const copy = errorCopyFor(envelope.error.code)
    reply.type('text/html; charset=utf-8')
    reply.send(
      markup(
        // `csrf_failed` 的提示语已说明「回表单页刷新重试」；403 forbidden 的文案是
        // 「这个操作不属于当前账号的权限范围」—— 两个码都不复述内部细节，也不是白屏。
        errorPage({
          csrfToken: getCsrfToken(request),
          actor: null,
          code: envelope.error.code,
          heading: copy.heading,
          message: copy.message,
        }),
      ),
    )
  })

  // ── GET /admin：首页（当前操作者 + 队列摘要）────────────────────────────────
  app.get(ADMIN_WEB_PATHS.home, async (request, reply) => {
    guard.require(request)
    const { operator, actor } = await loadOperator(db, request)
    const counts = await countReviewQueue(db)
    return sendPage(
      reply,
      200,
      adminHomePage({ csrfToken: getCsrfToken(request), actor, operator, counts }),
    )
  })

  // ── GET /admin/review/queue：队列（AD‑a / ADM‑3①）────────────────────────────
  app.get(ADMIN_WEB_PATHS.reviewQueue, async (request, reply) => {
    guard.require(request)
    const { operator, actor } = await loadOperator(db, request)

    const statusRaw = queryValue(request, ADMIN_QUEUE_STATUS_PARAM)
    const statusFilter = isReviewQueueStatus(statusRaw) ? statusRaw : null
    const cursorRaw = queryValue(request, ADMIN_QUEUE_CURSOR_PARAM)
    const cursor = cursorRaw === '' ? null : decodeReviewCursor(cursorRaw)
    const now = clock.nowDate()

    const [page, counts] = await Promise.all([
      listReviewQueue(db, {
        statuses: statusFilter === null ? undefined : [statusFilter],
        cursor,
        limit: REVIEW_QUEUE_PAGE_SIZE,
        now,
      }),
      countReviewQueue(db),
    ])

    return sendPage(
      reply,
      200,
      reviewQueuePage({
        csrfToken: getCsrfToken(request),
        actor,
        operator,
        statusFilter,
        counts,
        nextHref:
          page.nextCursor === null
            ? null
            : adminReviewQueuePath({
                ...(statusFilter === null ? {} : { status: statusFilter }),
                cursor: page.nextCursor,
              }),
        items: page.rows.map((row) => ({
          pluginName: row.pluginName,
          pluginDisplayName: row.pluginDisplayName,
          version: row.version,
          auditStatus: row.auditStatus,
          submittedAtText: formatAdminTime(row.submittedAt),
          waitingText: formatWaiting(row.waitingMs),
          ownerDisplayName: row.ownerDisplayName,
          ownerEmail: row.ownerEmail,
          publisherName: row.publisherName,
          href: adminReviewDetailPath(row.pluginId, row.version),
        })),
      }),
    )
  })

  // ── GET /admin/review/:pluginId/:version：详情（AD‑b / ADM‑3②）───────────────
  app.get(`${ADMIN_WEB_PATHS.reviewDetail}/:pluginId/:version`, async (request, reply) => {
    guard.require(request)
    const { operator, actor } = await loadOperator(db, request)
    const { pluginId, version } = readParams(request)
    const detail = await getReviewDetail(db, { pluginId, version })
    if (detail === null) {
      throw createApiError(404, REVIEW_ADMIN_ERROR_CODES.notFound, '这个版本不存在（可能已被删除）', {
        pluginId,
        version,
      })
    }
    const readmeText = await readReadme(options.storage, detail.version.readmeKey)
    const notice = noticeOf(queryValue(request, ADMIN_NOTICE_PARAM))

    return sendPage(
      reply,
      200,
      reviewDetailPage({
        csrfToken: getCsrfToken(request),
        actor,
        operator,
        detail: toDetailView(detail, readmeText),
        decisionHref: adminReviewDecisionPath(detail.plugin.id, detail.version.version),
        resubmitHref: adminReviewResubmitPath(detail.plugin.id, detail.version.version),
        notice,
      }),
    )
  })

  // ── POST /admin/review/:pluginId/:version/decision：通过 / 驳回（AD‑c）────────
  app.post(`${ADMIN_WEB_PATHS.reviewDetail}/:pluginId/:version/decision`, async (request, reply) => {
    // ① 身份 + CSRF（WebSession 面必须过；缺令牌 ⇒ 403 且零写入）
    const adminActor = assertAdminMutation(request)
    const { pluginId, version } = readParams(request)
    const isForm = !isJsonRequest(request)
    const detail = await getReviewDetail(db, { pluginId, version })
    if (detail === null) {
      throw createApiError(404, REVIEW_ADMIN_ERROR_CODES.notFound, '这个版本不存在（可能已被删除）', {
        pluginId,
        version,
      })
    }

    const rawDecision = formValue(request.body, ADMIN_DECISION_FIELD).trim()
    const rawReason = formValue(request.body, ADMIN_REASON_FIELD)
    const { operator, actor } = await loadOperator(db, request)
    const detailHref = adminReviewDetailPath(detail.plugin.id, detail.version.version)
    const readmeText = await readReadme(options.storage, detail.version.readmeKey)

    const rerender = (status: number, error: string, reasonDraft?: string): FastifyReply =>
      sendPage(
        reply,
        status,
        reviewDetailPage({
          csrfToken: getCsrfToken(request),
          actor,
          operator,
          detail: toDetailView(detail, readmeText),
          decisionHref: adminReviewDecisionPath(detail.plugin.id, detail.version.version),
          resubmitHref: adminReviewResubmitPath(detail.plugin.id, detail.version.version),
          error,
          ...(reasonDraft === undefined ? {} : { reasonDraft }),
        }),
      )

    // ② 决策字段（两种形态都先判；JSON 面抛码，表单面回页面）
    if (!isReviewDecision(rawDecision)) {
      if (isForm) return rerender(400, '决策字段不合法：只能是 approve 或 reject。', rawReason)
      throw invalidReviewDecision()
    }

    // ③ 驳回必须填理由（判据 ADM‑3③「空 ⇒ 表单拒」；状态机另有 422 兜底）
    const reason = rawReason.trim()
    if (rawDecision === 'reject' && reason === '') {
      if (isForm) return rerender(400, '驳回必须填写理由：请写清楚哪一条不满足、作者该怎么改。', '')
      throw createApiError(
        422,
        REVIEW_ADMIN_ERROR_CODES.rejectReasonRequired,
        '驳回必须给出理由（AD-c：reject 时 reason 必填）',
        { field: 'reason' },
      )
    }

    // ④ 状态迁移 + （approve 时）同事务回填 latest_approved_version
    const outcome = await decideReviewVersion({
      db,
      versionId: detail.version.id,
      decision: rawDecision,
      rejectReason: rawDecision === 'reject' ? reason : null,
      reviewerUserId: adminActor.userId,
      ipHash: ipHashOf(request),
      now: clock.nowDate(),
    })

    // ⑤ MK‑14：审核结果通知（**只入队**；任何失败都不影响上面已提交的审核）
    const notified = await notifyReviewDecision(
      { db, mailQueue: options.mailQueue },
      {
        versionId: detail.version.id,
        pluginId: detail.plugin.id,
        pluginName: detail.plugin.name,
        pluginDisplayName: detail.plugin.displayName,
        version: detail.version.version,
        ownerUserId: detail.author.userId,
        decision: rawDecision,
        // 驳回理由的**原文**（审核员这次填写的那一段；不是库里上一次的值）
        rejectReason: rawDecision === 'reject' ? reason : null,
      },
    )
    request.log.info(
      {
        decision: rawDecision,
        pluginId: detail.plugin.id,
        pluginVersionId: detail.version.id,
        auditStatus: outcome.auditStatus,
        claimed: outcome.claimed,
        latestApprovedVersion: outcome.latestApprovedVersion,
        notifyStatus: notified.status,
      },
      '审核决策已生效',
    )

    if (isForm) {
      return redirectTo(
        reply,
        `${detailHref}?${ADMIN_NOTICE_PARAM}=${
          rawDecision === 'approve' ? ADMIN_NOTICES.approved : ADMIN_NOTICES.rejected
        }`,
      )
    }
    // JSON 面：与 api.md AD‑c 的出参一致（`{auditStatus}` + 插件级冗余列的新值）
    return reply.code(200).send({
      auditStatus: outcome.auditStatus,
      latestApprovedVersion: outcome.latestApprovedVersion,
    })
  })

  // ── POST /admin/review/:pluginId/:version/resubmit：重开审核（ADM‑4④ 的可用面）──
  /**
   * `yanked → submitted`（**只有管理员走得通**，见状态机矩阵）。
   *
   * 判据链与决策端点同形，顺序也一样 —— 每一道闸门都在写之前：
   *   ① `assertAdminMutation()`：admin + （WebSession 面）CSRF，缺令牌 ⇒ `403 csrf_failed` 零写入；
   *   ② 路径参数 + 详情查询（不存在 ⇒ `404 review_target_not_found`）；
   *   ③ 状态预判：`transitionAuditStatus(from, 'submitted', admin)` 不成立 ⇒ 表单回页面提示（409）、
   *      JSON 回统一信封。**这一步只是文案**：真正的拒绝仍由状态机在事务里给出
   *      （`409 invalid_status_transition` / `403 transition_forbidden` / `409 status_conflict`）；
   *   ④ `resubmitReviewVersion()`（内部 = `applyVersionTransition(actor='admin')` + 审计 `review.resubmit`）；
   *   ⑤ 表单 ⇒ `303` 回详情（`?notice=resubmitted`）；JSON ⇒ `200 {auditStatus}`。
   *
   * **不发邮件**：MK‑14 只覆盖审核决策结果；「管理员重开了一个旧版本」不打扰作者。
   */
  app.post(`${ADMIN_WEB_PATHS.reviewDetail}/:pluginId/:version/resubmit`, async (request, reply) => {
    // ① 身份 + CSRF（缺令牌 ⇒ 403 且零写入）
    const adminActor = assertAdminMutation(request)
    const { pluginId, version } = readParams(request)
    const isForm = !isJsonRequest(request)
    const detail = await getReviewDetail(db, { pluginId, version })
    if (detail === null) {
      throw createApiError(404, REVIEW_ADMIN_ERROR_CODES.notFound, '这个版本不存在（可能已被删除）', {
        pluginId,
        version,
      })
    }
    const { operator, actor } = await loadOperator(db, request)
    const detailHref = adminReviewDetailPath(detail.plugin.id, detail.version.version)

    // ③ 状态预判（文案层；判定仍以状态机为准）
    const allowed = transitionAuditStatus(detail.version.auditStatus, 'submitted', {
      kind: 'admin',
      userId: adminActor.userId,
    })
    if (!allowed.ok) {
      const message =
        detail.version.auditStatus === 'rejected'
          ? '被驳回的版本是终态（作者要上架只能发新版本号），不能重开审核。'
          : `只有 yanked 版本能重开审核，当前状态是 ${detail.version.auditStatus}。`
      if (isForm) {
        const readmeText = await readReadme(options.storage, detail.version.readmeKey)
        return sendPage(
          reply,
          409,
          reviewDetailPage({
            csrfToken: getCsrfToken(request),
            actor,
            operator,
            detail: toDetailView(detail, readmeText),
            decisionHref: adminReviewDecisionPath(detail.plugin.id, detail.version.version),
            resubmitHref: adminReviewResubmitPath(detail.plugin.id, detail.version.version),
            error: message,
          }),
        )
      }
      throw createApiError(409, STATE_MACHINE_ERROR_CODES.invalidTransition, message, {
        from: detail.version.auditStatus,
        to: 'submitted',
        field: 'auditStatus',
      })
    }

    // ④ 迁移 + 审计（状态机是 `audit_status` 的唯一写入口）
    const outcome = await resubmitReviewVersion({
      db,
      versionId: detail.version.id,
      adminUserId: adminActor.userId,
      ipHash: ipHashOf(request),
      now: clock.nowDate(),
    })
    request.log.info(
      {
        pluginId: outcome.pluginId,
        pluginVersionId: detail.version.id,
        from: outcome.from,
        auditStatus: outcome.auditStatus,
      },
      '管理员重开了审核（yanked → submitted）',
    )

    if (isForm) {
      return redirectTo(reply, `${detailHref}?${ADMIN_NOTICE_PARAM}=${ADMIN_NOTICES.resubmitted}`)
    }
    return reply.code(200).send({ auditStatus: outcome.auditStatus })
  })
}

/** 详情行 ⇒ 视图（页面只吃视图；域层不 import 模板）。 */
function toDetailView(
  detail: Awaited<ReturnType<typeof getReviewDetail>>,
  readmeText: string | null,
): ReviewDetailView {
  if (detail === null) throw createApiError(404, REVIEW_ADMIN_ERROR_CODES.notFound, '这个版本不存在')
  const manifest = detail.version.manifest
  return {
    pluginName: detail.plugin.name,
    pluginDisplayName: detail.plugin.displayName,
    pluginStatus: detail.plugin.status,
    latestApprovedVersion: detail.plugin.latestApprovedVersion,
    version: detail.version.version,
    auditStatus: detail.version.auditStatus,
    submittedAtText: formatAdminTime(detail.version.submittedAt),
    reviewedAtText: formatAdminTime(detail.version.reviewedAt),
    rejectReason: detail.version.rejectReason,
    authorDisplayName: detail.author.displayName,
    authorEmail: detail.author.email,
    authorPublisherName: detail.author.publisherName,
    authorEmailVerified: detail.author.emailVerified,
    sizeText: formatBytes(detail.version.sizeBytes),
    tarballSha256: detail.version.tarballSha256,
    dshEngineRange: detail.version.dshEngineRange,
    manifestKeys: manifestKeyViews(manifest),
    manifestText: jsonText(manifest),
    gateErrors: gateIssuesOf(detail.version.gateReport, 'errors'),
    gateWarnings: gateIssuesOf(detail.version.gateReport, 'warnings'),
    gateReportText: detail.version.gateReport === null ? null : jsonText(detail.version.gateReport),
    readmeText,
  }
}
