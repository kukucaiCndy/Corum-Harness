import { and, asc, eq, gt, inArray, isNull, or, type SQL } from 'drizzle-orm'

import type { CorumCloudDb } from '../../db/client.js'
import { pluginVersions, plugins, users } from '../../db/schema.js'
import { createApiError } from '../../http/errors.js'
import {
  STATE_MACHINE_ERROR_CODES,
  applyVersionTransition,
  type AuditActor,
  type AuditStatus,
} from '../market/state-machine.js'
import { recomputeLatestApprovedVersion } from '../market/version-status.js'

/**
 * **审核面读/写内核**（ADM‑3：AD‑a 队列 / AD‑b 详情 / AD‑c 决策，`reference/api.md` §5.5）。
 *
 * 本文件只放「查询与状态迁移」这两件事，**不碰 HTTP、不碰模板**：
 * 页面在 `src/web/admin/**`，邮件在 `src/domains/market/review-notify.ts`。
 *
 * ## 三条判据落点
 *
 * | 判据 | 落点 |
 * |---|---|
 * | ① 作者 `submit` 后条目**立即**出现在队列 | `listReviewQueue()` 只按 `audit_status IN ('submitted','reviewing')` 读，**不建索引、不缓存** —— `state-machine.ts` 把 `submitted_at` 写进去的那一刻它就进了队列 |
 * | ④ 通过后该版本**立刻**出现在 `/market/search` | 决策走 `applyVersionTransition()`，**同事务**里 `recomputeLatestApprovedVersion()`；可见性是**读时判定**（`visibility.ts`：`audit_status='approved'` 且 `plugins.status='active'`）⇒ 无需重启、无需重建索引 |
 * | 作者名/发布者名一律**读侧 join `users`** | 本文件的每个查询都 `innerJoin(users, users.id = plugins.ownerUserId)`，**不**在任何写路径上复制名字（step-05 硬前置 2） |
 *
 * ## 为什么排队序是 `(submitted_at, id)` 而不是 `created_at`
 *
 * 队列的语义是「谁先提交谁先审」（48h SLA，E‑6：超时**不**自动过）。`created_at` 是上传
 * 建行的时刻，`submitted_at` 才是**进队列**的时刻（`state-machine.ts` 在
 * `* → submitted` 时写入），两者在「先上传、后提交」的正常流程里差得远。按 `created_at`
 * 排会把「上周上传、今天提交」的版本排到队伍最前面，等于 SLA 从提交时刻倒算不成立。
 *
 * ## 分页：keyset（不用 `OFFSET`）
 *
 * `OFFSET n` 在「审核员每处理一条，后面的行就前移一位」的面上是**会漏行**的：
 * 翻到第 2 页时第 1 页的最后一条已经被审掉 ⇒ 偏移错位，一条正在等的版本被跳过。
 * 这里用 `(submitted_at, id) > cursor` 的 keyset，翻页与「处理速度」无关。
 *
 * 游标形态 = `base64url(JSON.stringify({ at: ISO|null, id: uuid }))`，只带排序键本身
 * （不带筛选条件、不带页号）。**`at=null`** 是「这行没有 `submitted_at`」的分支：
 * 那种行按 PG 的 `ASC` 默认序（`NULLS LAST`）排在最后，游标里编成 `null`，下一页
 * 用 `submitted_at IS NULL AND id > cursor.id` 续读。这样「数据有缺陷的行」也不会被
 * 分页悄悄吃掉（`state-machine.ts` 保证 `submitted` 行必有 `submitted_at`，所以正常
 * 部署里这条分支不会出现 —— 留着它是因为「看不到的版本」比「多一条异常行」危险得多）。
 *
 * ## 决策：`submitted` 先领单再判
 *
 * 状态机矩阵（`AUDIT_STATUS_TRANSITIONS`）里 `submitted → approved` **不是一条边**：
 * 通过必须发生在 `reviewing` 态（`submitted → reviewing` 是审核员领单，`reviewing →
 * approved` 才是判定）。审核员在队列页直接点「通过」时，本文件在**同一个事务**里先做
 * `submitted → reviewing`（审计动作 `review.claim`）再做 `reviewing → approved`
 * （审计动作 `review.approve`）。两条迁移各自过状态机的表与 CAS 条件更新，
 * 于是「双击通过」「两个人同时审同一条」都会撞 `409 status_conflict` 而不是写出
 * 两条互相矛盾的审计。
 *
 * `submitted → rejected` 是矩阵里**已有**的边（作者撤回 / 审核员直接拒），所以驳回
 * 不需要先领单 —— 直接一步到位，理由必填由状态机自己兜 `422 reject_reason_required`。
 *
 * @module src/domains/admin/review
 */

/** 队列覆盖的两种状态（`reference/api.md` AD‑a：`?status=submitted|reviewing`）。 */
export const REVIEW_QUEUE_STATUSES = ['submitted', 'reviewing'] as const

export type ReviewQueueStatus = (typeof REVIEW_QUEUE_STATUSES)[number]

export function isReviewQueueStatus(value: unknown): value is ReviewQueueStatus {
  return typeof value === 'string' && (REVIEW_QUEUE_STATUSES as readonly string[]).includes(value)
}

/** 决策取值（AD‑c）。 */
export const REVIEW_DECISIONS = ['approve', 'reject'] as const

export type ReviewDecision = (typeof REVIEW_DECISIONS)[number]

export function isReviewDecision(value: unknown): value is ReviewDecision {
  return typeof value === 'string' && (REVIEW_DECISIONS as readonly string[]).includes(value)
}

/** 本域新增的错误码（域码在域内登记一处；与状态机的码不冲突）。 */
export const REVIEW_ADMIN_ERROR_CODES = {
  /** 插件或版本不存在（404）。 */
  notFound: 'review_target_not_found',
  /** 决策字段不是 approve/reject（400）。 */
  invalidDecision: 'invalid_review_decision',
  /** 游标不可解析（400；脏游标不静默退回第一页 —— 那会让「翻页」变成静默重放）。 */
  invalidCursor: 'invalid_review_cursor',
  /** 驳回但理由为空（422，与状态机的同一码）。 */
  rejectReasonRequired: STATE_MACHINE_ERROR_CODES.rejectReasonRequired,
} as const

/** 一页最多多少条（页面不提供「改每页条数」，上限写死；AD‑a 的 `limit` 属 P1）。 */
export const REVIEW_QUEUE_PAGE_SIZE = 20

/** 队列里的一行（作者名 / 发布者名都是 join 出来的**当前值**，不落副本）。 */
export interface ReviewQueueRow {
  readonly versionId: string
  readonly pluginId: string
  readonly pluginName: string
  readonly pluginDisplayName: string | null
  readonly version: string
  readonly auditStatus: AuditStatus
  readonly submittedAt: Date | null
  /** `now − submitted_at`；`submitted_at` 缺失 ⇒ `null`（页面显示「—」，不编造 0）。 */
  readonly waitingMs: number | null
  /** 作者（`plugins.owner_user_id` → `users`）：显示名与邮箱。 */
  readonly ownerUserId: string
  readonly ownerDisplayName: string | null
  readonly ownerEmail: string
  /** 发布者名（`users.publisher_name`，注销后会带 `-deleted-<6hex>` 后缀）。 */
  readonly publisherName: string | null
}

/** 队列游标。 */
export interface ReviewQueueCursor {
  /** 上一页最后一行的 `submitted_at`（`null` = 那行没有提交时刻）。 */
  readonly at: Date | null
  readonly id: string
}

export interface ReviewQueuePage {
  readonly rows: readonly ReviewQueueRow[]
  /** 还有下一页 ⇒ 非 `null`（直接拼进 `?cursor=`）。 */
  readonly nextCursor: string | null
}

/**
 * 编游标：`base64url(<ISO>|<uuid>)`，`at` 缺失时 ISO 位写成空串。
 *
 * 用 `|` 分隔而不是 JSON：游标会出现在 URL 里，JSON 的引号/花括号在
 * `encodeURIComponent` 之后变得很长，而这里只有两个字段、且都不含 `|`。
 */
export function encodeReviewCursor(cursor: ReviewQueueCursor): string {
  const raw = `${cursor.at === null ? '' : cursor.at.toISOString()}|${cursor.id}`
  return Buffer.from(raw, 'utf8').toString('base64url')
}

/** 解游标（脏值 ⇒ `400 invalid_review_cursor`，不静默退回第一页）。 */
export function decodeReviewCursor(raw: string): ReviewQueueCursor {
  const fail = (): never => {
    throw createApiError(
      400,
      REVIEW_ADMIN_ERROR_CODES.invalidCursor,
      '分页游标无法解析，请回到队列首页重新开始',
      { field: 'cursor' },
    )
  }
  let decoded: string
  try {
    decoded = Buffer.from(raw, 'base64url').toString('utf8')
  } catch {
    return fail()
  }
  const index = decoded.indexOf('|')
  if (index < 0) return fail()
  const atRaw = decoded.slice(0, index)
  const id = decoded.slice(index + 1).trim()
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return fail()
  if (atRaw === '') return { at: null, id }
  const at = new Date(atRaw)
  if (Number.isNaN(at.getTime())) return fail()
  return { at, id }
}

export interface ListReviewQueueInput {
  readonly statuses?: readonly ReviewQueueStatus[] | undefined
  readonly cursor?: ReviewQueueCursor | null | undefined
  readonly limit?: number | undefined
  /** 「现在」（等待时长与时间显示都走它；不读系统时钟）。 */
  readonly now: Date
}

function keysetFilter(cursor: ReviewQueueCursor): SQL | undefined {
  if (cursor.at === null) {
    // `NULLS LAST` 段的续读：同段内按 id 递增
    return and(isNull(pluginVersions.submittedAt), gt(pluginVersions.id, cursor.id))
  }
  // 非空段内 `(submitted_at, id) > (at, id)`；游标之后的所有 NULL 行也在「后面」
  return or(
    gt(pluginVersions.submittedAt, cursor.at),
    and(eq(pluginVersions.submittedAt, cursor.at), gt(pluginVersions.id, cursor.id)),
    isNull(pluginVersions.submittedAt),
  )
}

/**
 * AD‑a：读一页队列（`submitted` / `reviewing`，按 `submitted_at ASC, id ASC`）。
 *
 * 索引：`plugin_versions_audit_status_submitted_at_idx (audit_status, submitted_at)` —— 现成的，
 * 不新增索引。`id` 只是同秒并列时的稳定次序（PG 的 `ASC` 对时间列不会给出确定顺序，
 * 而 keyset 必须有确定顺序，否则同一时间戳的两行可能被跳过或读两次）。
 */
export async function listReviewQueue(
  db: CorumCloudDb,
  input: ListReviewQueueInput,
): Promise<ReviewQueuePage> {
  const statuses = input.statuses ?? REVIEW_QUEUE_STATUSES
  const limit = Math.min(Math.max(input.limit ?? REVIEW_QUEUE_PAGE_SIZE, 1), 100)
  const keyset = input.cursor == null ? undefined : keysetFilter(input.cursor)

  const rows = await db
    .select({
      versionId: pluginVersions.id,
      pluginId: pluginVersions.pluginId,
      pluginName: plugins.name,
      pluginDisplayName: plugins.displayName,
      version: pluginVersions.version,
      auditStatus: pluginVersions.auditStatus,
      submittedAt: pluginVersions.submittedAt,
      ownerUserId: users.id,
      ownerDisplayName: users.displayName,
      ownerEmail: users.email,
      publisherName: users.publisherName,
    })
    .from(pluginVersions)
    .innerJoin(plugins, eq(plugins.id, pluginVersions.pluginId))
    .innerJoin(users, eq(users.id, plugins.ownerUserId))
    .where(
      and(
        inArray(pluginVersions.auditStatus, [...statuses]),
        ...(keyset === undefined ? [] : [keyset]),
      ),
    )
    // `ASC` + PG 默认 `NULLS LAST`：没有 submitted_at 的行排在最后（它们不是「等得最久」）
    .orderBy(asc(pluginVersions.submittedAt), asc(pluginVersions.id))
    .limit(limit + 1)

  const pageRows = rows.slice(0, limit)
  const last = pageRows[pageRows.length - 1]
  const hasMore = rows.length > limit
  const nextCursor =
    hasMore && last !== undefined ? encodeReviewCursor({ at: last.submittedAt, id: last.versionId }) : null

  return {
    rows: pageRows.map((row) => ({
      ...row,
      waitingMs:
        row.submittedAt === null ? null : Math.max(0, input.now.getTime() - row.submittedAt.getTime()),
    })),
    nextCursor,
  }
}

/** 队列的计数（首页摘要用；同一份状态集合，避免两处各写一份 `IN (...)`）。 */
export interface ReviewQueueCounts {
  readonly submitted: number
  readonly reviewing: number
}

export async function countReviewQueue(db: CorumCloudDb): Promise<ReviewQueueCounts> {
  const rows = await db
    .select({ auditStatus: pluginVersions.auditStatus })
    .from(pluginVersions)
    .where(inArray(pluginVersions.auditStatus, [...REVIEW_QUEUE_STATUSES]))
  let submitted = 0
  let reviewing = 0
  for (const row of rows) {
    if (row.auditStatus === 'submitted') submitted += 1
    else if (row.auditStatus === 'reviewing') reviewing += 1
  }
  return { submitted, reviewing }
}

/** 详情（AD‑b）：插件行 + 作者行 + 版本行，一次查询取齐。 */
export interface ReviewDetail {
  readonly plugin: {
    readonly id: string
    readonly name: string
    readonly displayName: string | null
    readonly description: string | null
    readonly status: string
    readonly latestApprovedVersion: string | null
  }
  /** 作者（join `users`；注销后这里自然是「已注销用户」/`-deleted-` 后缀，不复制旧名）。 */
  readonly author: {
    readonly userId: string
    readonly displayName: string | null
    readonly email: string
    readonly publisherName: string | null
    readonly emailVerified: boolean
  }
  readonly version: {
    readonly id: string
    readonly version: string
    readonly auditStatus: AuditStatus
    readonly submittedAt: Date | null
    readonly reviewedAt: Date | null
    readonly rejectReason: string | null
    readonly manifest: Record<string, unknown>
    readonly gateReport: Record<string, unknown> | null
    readonly readmeKey: string | null
    readonly sizeBytes: number
    readonly dshEngineRange: string | null
    readonly tarballSha256: string
  }
}

/**
 * AD‑b：按 `(pluginId, version)` 读详情；不存在 ⇒ `null`（路由折 404 页面/信封）。
 *
 * `pluginId` 是 uuid（不是包名）：AD‑a 队列给的每条链接都带 uuid，用它做键可以避免
 * 「包里改名后旧链接指向另一个插件」。`version` 是 semver 文本（与 `plugin_versions.version`
 * 逐字比较 —— 版本不可变，不存在「规范化后相等」的需要）。
 */
export async function getReviewDetail(
  db: CorumCloudDb,
  input: { readonly pluginId: string; readonly version: string },
): Promise<ReviewDetail | null> {
  const rows = await db
    .select({
      pluginId: plugins.id,
      pluginName: plugins.name,
      pluginDisplayName: plugins.displayName,
      pluginDescription: plugins.description,
      pluginStatus: plugins.status,
      latestApprovedVersion: plugins.latestApprovedVersion,
      ownerUserId: users.id,
      ownerDisplayName: users.displayName,
      ownerEmail: users.email,
      publisherName: users.publisherName,
      ownerEmailVerifiedAt: users.emailVerifiedAt,
      versionId: pluginVersions.id,
      version: pluginVersions.version,
      auditStatus: pluginVersions.auditStatus,
      submittedAt: pluginVersions.submittedAt,
      reviewedAt: pluginVersions.reviewedAt,
      rejectReason: pluginVersions.rejectReason,
      manifest: pluginVersions.manifest,
      gateReport: pluginVersions.gateReport,
      readmeKey: pluginVersions.readmeKey,
      sizeBytes: pluginVersions.sizeBytes,
      dshEngineRange: pluginVersions.dshEngineRange,
      tarballSha256: pluginVersions.tarballSha256,
    })
    .from(pluginVersions)
    .innerJoin(plugins, eq(plugins.id, pluginVersions.pluginId))
    .innerJoin(users, eq(users.id, plugins.ownerUserId))
    .where(and(eq(pluginVersions.pluginId, input.pluginId), eq(pluginVersions.version, input.version)))
    .limit(1)

  const row = rows[0]
  if (row === undefined) return null
  return {
    plugin: {
      id: row.pluginId,
      name: row.pluginName,
      displayName: row.pluginDisplayName,
      description: row.pluginDescription,
      status: row.pluginStatus,
      latestApprovedVersion: row.latestApprovedVersion,
    },
    author: {
      userId: row.ownerUserId,
      displayName: row.ownerDisplayName,
      email: row.ownerEmail,
      publisherName: row.publisherName,
      emailVerified: row.ownerEmailVerifiedAt !== null,
    },
    version: {
      id: row.versionId,
      version: row.version,
      auditStatus: row.auditStatus,
      submittedAt: row.submittedAt,
      reviewedAt: row.reviewedAt,
      rejectReason: row.rejectReason,
      manifest: row.manifest,
      gateReport: row.gateReport,
      readmeKey: row.readmeKey,
      sizeBytes: row.sizeBytes,
      dshEngineRange: row.dshEngineRange,
      tarballSha256: row.tarballSha256,
    },
  }
}

/** 决策的审计动作名（ADM‑3 的判据：approve / reject 各自一个可查的行）。 */
export const REVIEW_DECISION_AUDIT_ACTIONS: Readonly<Record<ReviewDecision, string>> = {
  approve: 'review.approve',
  reject: 'review.reject',
}

/** 「领单」的审计动作名（`submitted → reviewing`；与决策分开，追溯链才看得出谁领了哪一条）。 */
export const REVIEW_CLAIM_AUDIT_ACTION = 'review.claim'

/**
 * 「重开审核」的审计动作名（`yanked → submitted`，ADM‑4④ 的落地入口）。
 *
 * 与 `review.claim` / `review.approve` 并列登记在 `domains/audit/index.ts` 的
 * `AUDIT_ACTIONS`（那一张是动作名的唯一登记处）。**不复用** `market.version_status_changed`：
 * 重开审核是「谁把这条被下架的版本放回队列」的追溯点，混在通用动作里就查不出来了。
 */
export const REVIEW_RESUBMIT_AUDIT_ACTION = 'review.resubmit'

export interface ResubmitReviewInput {
  readonly db: CorumCloudDb
  /** `plugin_versions.id`（不是 `(pluginId, version)`：路由已经用详情查询换成了行 id）。 */
  readonly versionId: string
  /** 管理员（`users.id`，从 `role='admin'` 的 WebSession 来；写进审计与 `reviewer_id`）。 */
  readonly adminUserId: string
  readonly ipHash?: Buffer | null | undefined
  readonly now: Date
}

export interface ResubmitReviewOutcome {
  /** 迁移后的状态（恒为 `submitted`，与库里的值同源）。 */
  readonly auditStatus: AuditStatus
  readonly pluginId: string
  readonly from: AuditStatus
}

/**
 * ADM‑4④ 的可用面：把 **`yanked`** 版本重开审核（`yanked → submitted`）。
 *
 * ## 为什么必须有这条入口
 *
 * 「封禁/下架/注销」这三条路径只把版本推到 `yanked`，**恢复时不自动回 approved**
 * （`admin/ban.ts`、`admin/yank.ts`、`auth/deletion.ts` 的文件头都写着这一条）。
 * 于是「解封」「恢复插件可见性」「撤销注销」之后，插件可见但**没有任何可上架的版本** ——
 * 流程在恢复那一步就断了。唯一能接上的是把版本重新推进审核队列，而状态机把这条边
 * **只授予 `admin` / `system`**（`AUDIT_STATUS_TRANSITIONS.yanked.submitted`，见该表的歧义②裁决）。
 * 本函数就是那个 `admin` 入口：路由层 `POST /admin/review/:pluginId/:version/resubmit`。
 *
 * ## 只做一件事
 *
 * 状态迁移（含 `submitted_at = now`、清 `reject_reason`）与审计都由
 * `applyVersionTransition()` 完成 —— 本文件不拼 `update`（ADM‑1b③：状态机是唯一写入口）。
 * 这里**不**重算 `plugins.latest_approved_version`：`submitted` 不是「已上架」，
 * 可见性判据（`visibility.ts`）读的是 `approved` + `plugins.status='active'`，重开审核不该动它。
 * 也**不**发通知：作者不会收到「管理员重开了你的旧版本」的邮件（MK‑14 只覆盖决策结果）。
 *
 * 非法来源状态（`draft` / `submitted` / `reviewing` / `approved` / `rejected`）由状态机的表拒绝：
 * `409 invalid_status_transition`（没有这条边）或 `403 transition_forbidden`（有边但入口没授予）。
 * 路由层会先做一次同样的判定以便给出可读的页面提示，**但判定本身仍以状态机为准**
 * （路由的预判只是文案，不是第二套规则）。
 */
export async function resubmitReviewVersion(
  input: ResubmitReviewInput,
): Promise<ResubmitReviewOutcome> {
  const admin: AuditActor = { kind: 'admin', userId: input.adminUserId }
  const result = await applyVersionTransition(input.db, input.versionId, 'submitted', admin, input.now, {
    ipHash: input.ipHash ?? null,
    auditAction: REVIEW_RESUBMIT_AUDIT_ACTION,
  })
  return { auditStatus: result.to, pluginId: result.pluginId, from: result.from }
}

export interface DecideReviewInput {
  readonly db: CorumCloudDb
  readonly versionId: string
  readonly decision: ReviewDecision
  /** 驳回理由（approve 时忽略；reject 时空 ⇒ 状态机 `422 reject_reason_required`）。 */
  readonly rejectReason?: string | null | undefined
  /** 审核员（`users.id`，从 `role='admin'` 的 WebSession 来）。 */
  readonly reviewerUserId: string
  readonly ipHash?: Buffer | null | undefined
  readonly now: Date
}

export interface DecideReviewOutcome {
  readonly auditStatus: AuditStatus
  readonly pluginId: string
  readonly from: AuditStatus
  /** 是否顺带做了「领单」（`submitted → reviewing`）。 */
  readonly claimed: boolean
  /** approve 后重算出的 `plugins.latest_approved_version`（reject ⇒ 未重算，`null`）。 */
  readonly latestApprovedVersion: string | null
}

/**
 * AD‑c：通过 / 驳回一个版本（**一个事务**）。
 *
 * 顺序（每一步都在写之前校验，所以非法请求一行都不落）：
 *   ① 读版本行（不存在 ⇒ `404 review_target_not_found`）；
 *   ② 若当前是 `submitted`：先 `submitted → reviewing`（领单，审计 `review.claim`）；
 *   ③ `reviewing → approved` 或 `→ rejected`（审计 `review.approve` / `review.reject`）；
 *   ④ 仅 approve：同事务 `recomputeLatestApprovedVersion()` 回填 `plugins.latest_approved_version`。
 *
 * 为什么 ④ 必须在**同事务**里：AD‑c 的判据是「通过后该版本**立刻**出现在
 * `/market/search`」。检索读的是 `plugins.latest_approved_version`（`dist-tags.latest` 与
 * 卡片上的版本号也用它），它若晚一拍，就会出现「版本 approved 了但详情页说最新版还是旧的」
 * 这种只在时间窗里成立的错 —— 事务边界是唯一能消除它的地方。
 *
 * **不**在这里发通知：邮件的 `enqueue` 与失败审计都属 MK‑14（`review-notify.ts`），
 * 由路由在提交成功后调用 —— 邮件失败不该回滚一次正确的人工审核。
 */
export async function decideReviewVersion(
  input: DecideReviewInput,
): Promise<DecideReviewOutcome> {
  const { db, versionId, decision, now } = input
  const reviewer: AuditActor = { kind: 'reviewer', userId: input.reviewerUserId }
  const rejectReason = input.rejectReason?.trim() ?? ''

  return db.transaction(async (tx): Promise<DecideReviewOutcome> => {
    const rows = await tx
      .select({
        id: pluginVersions.id,
        pluginId: pluginVersions.pluginId,
        auditStatus: pluginVersions.auditStatus,
      })
      .from(pluginVersions)
      .where(eq(pluginVersions.id, versionId))
      .limit(1)
    const current = rows[0]
    if (current === undefined) {
      throw createApiError(
        404,
        REVIEW_ADMIN_ERROR_CODES.notFound,
        '这个版本不存在（可能已被删除）',
        { pluginVersionId: versionId },
      )
    }

    let claimed = false
    const from = current.auditStatus
    if (from === 'submitted') {
      // ② 领单：矩阵里 `submitted → approved` 不是一条边，通过必然经过 reviewing
      await applyVersionTransition(tx, versionId, 'reviewing', reviewer, now, {
        ipHash: input.ipHash ?? null,
        auditAction: REVIEW_CLAIM_AUDIT_ACTION,
      })
      claimed = true
    }

    const target: AuditStatus = decision === 'approve' ? 'approved' : 'rejected'
    const transitioned = await applyVersionTransition(tx, versionId, target, reviewer, now, {
      rejectReason: decision === 'reject' ? rejectReason : null,
      ipHash: input.ipHash ?? null,
      auditAction: REVIEW_DECISION_AUDIT_ACTIONS[decision],
    })

    // ④ 仅 approve：回填「当前该给谁」，与状态列同事务
    const latestApprovedVersion =
      target === 'approved' ? await recomputeLatestApprovedVersion(tx, current.pluginId) : null

    return {
      auditStatus: transitioned.to,
      pluginId: current.pluginId,
      from,
      claimed,
      latestApprovedVersion,
    }
  })
}

/** 供路由把「决策字段非法」折成同一个码。 */
export function invalidReviewDecision(): Error {
  return createApiError(
    400,
    REVIEW_ADMIN_ERROR_CODES.invalidDecision,
    '决策只能是 approve 或 reject',
    { field: 'decision' },
  )
}