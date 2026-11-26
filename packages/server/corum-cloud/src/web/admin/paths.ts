/**
 * 审核后台网页面的路径与 query 键（**唯一来源**，ADM‑2/ADM‑3）。
 *
 * 为什么要一个单独的文件：`src/web/admin/routes.ts`（路由）、`src/web/admin/pages.ts`
 * （页面里的链接/表单 action）与证据文档里的 `curl` 必须**逐字一致**。三处各写一份字面量
 * 不会报错，只会让「点了链接 404」在联调时才现形 —— 这正是 `src/web/paths.ts` 与
 * `src/web/device/paths.ts` 已经付过一次的学费。
 *
 * ## 路径形状 = `reference/api.md` §5.5 的字面
 *
 * ```
 * GET  /admin                                  首页（当前操作者 + 队列摘要）
 * GET  /admin/review/queue                     队列（?status=submitted|reviewing&cursor=…）
 * GET  /admin/review/:pluginId/:version        详情（manifest / gate_report / README 原文）
 * POST /admin/review/:pluginId/:version/decision   通过 / 驳回
 * POST /admin/review/:pluginId/:version/resubmit   重开审核（`yanked → submitted`，ADM‑4④）
 * ```
 *
 * 与 AD‑g（`POST /admin/reviews/:id/hide`）**不冲突**：那是 `/admin/reviews/...`（复数、评论），
 * 这里是 `/admin/review/...`（单数、**版本**审核）。这不是笔误，两个路径都由 api.md §5.5
 * 逐字给出。
 *
 * **本文件不 import 任何东西**（叶子模块）：域层与页面都能引用它而不造成环依赖。
 */

export const ADMIN_WEB_PATHS = {
  /** 后台首页（当前操作者 + 待审计数 + 入口）。 */
  home: '/admin',
  /** 审核队列（AD‑a）。 */
  reviewQueue: '/admin/review/queue',
  /** 队列的详情页前缀（`${reviewDetail}/${pluginId}/${version}`）。 */
  reviewDetail: '/admin/review',
} as const

/** 队列的 `status` query 键（只认 `submitted` / `reviewing`，其它值按「全部」处理）。 */
export const ADMIN_QUEUE_STATUS_PARAM = 'status'

/** 队列的 keyset 游标 query 键。 */
export const ADMIN_QUEUE_CURSOR_PARAM = 'cursor'

/** 决策后跳回详情页带的提示键（**只认枚举值**，query 的内容不参与回显）。 */
export const ADMIN_NOTICE_PARAM = 'notice'

/** 提示值枚举（模板据此选一条**固定文案**）。 */
export const ADMIN_NOTICES = {
  approved: 'approved',
  rejected: 'rejected',
  /** 重开审核成功（`yanked → submitted`）：版本已回到队列等审。 */
  resubmitted: 'resubmitted',
} as const

/** 决策表单的字段名（`decision` = approve|reject；`reason` 驳回理由）。 */
export const ADMIN_DECISION_FIELD = 'decision'
export const ADMIN_REASON_FIELD = 'reason'

/** 详情页地址。 */
export function adminReviewDetailPath(pluginId: string, version: string): string {
  return `${ADMIN_WEB_PATHS.reviewDetail}/${encodeURIComponent(pluginId)}/${encodeURIComponent(version)}`
}

/** 决策提交地址。 */
export function adminReviewDecisionPath(pluginId: string, version: string): string {
  return `${adminReviewDetailPath(pluginId, version)}/decision`
}

/**
 * 重开审核的提交地址（`yanked → submitted`）。
 *
 * **只在版本是 `yanked` 时由详情页渲染成表单**：矩阵里这条边只授予 `admin`/`system`，
 * 所以它既不是「作者的再提交」也不是决策的替代品（`rejected` 仍是终态）。
 */
export function adminReviewResubmitPath(pluginId: string, version: string): string {
  return `${adminReviewDetailPath(pluginId, version)}/resubmit`
}

/** 队列地址（可选 status / cursor）。 */
export function adminReviewQueuePath(options: { status?: string; cursor?: string } = {}): string {
  const query = new URLSearchParams()
  if (options.status !== undefined && options.status !== '') query.set(ADMIN_QUEUE_STATUS_PARAM, options.status)
  if (options.cursor !== undefined && options.cursor !== '') query.set(ADMIN_QUEUE_CURSOR_PARAM, options.cursor)
  const text = query.toString()
  return text === '' ? ADMIN_WEB_PATHS.reviewQueue : `${ADMIN_WEB_PATHS.reviewQueue}?${text}`
}