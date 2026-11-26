import { eq } from 'drizzle-orm'

import type { CorumCloudDb } from '../../db/client.js'
import { users } from '../../db/schema.js'
import { writeAudit } from '../auth/audit.js'
import type { MailQueue } from '../auth/mail-queue.js'
import type { MailMessage } from '../auth/mailer.js'

/**
 * **审核结果通知作者**（MK‑14，`steps/step-05-review-admin.md` MK‑14①–⑥）。
 *
 * 事实源：`reference/api.md` §5.5 AD‑c 的末句（「MK‑14 经 `mailer` 抽象发审核结果通知」）、
 * `reference/decisions.md` E‑8a（dev/test 在 Mailhog 查；真实送达随 Q‑2 暂缓）、
 * `steps/step-03-...` 的硬前置 2（**作者名/发布者名一律读侧 `join users`**）。
 *
 * ## 三条纪律（每一条都有对应判据）
 *
 * 1. **只入队，不入 SMTP**（MK‑14③）：本文件的「发信」= `mailQueue.enqueue()`，它是**同步**的，
 *    投递发生在响应之后（`mail-queue.ts` 的 `setImmediate`）。所以审核请求的耗时与「作者邮箱
 *    能不能收信」无关 —— 单测直接断言「响应返回时 `mailer.attempts === 0`」。
 * 2. **绝不阻塞审核动作**（MK‑14④）：邮箱不可用/未验证/队列已满/入队抛错，一律**不抛给调用方**
 *    —— 一次正确的人工审核不该因为一封通知发不出去而被回滚。这类情形只写一行
 *    `audit_logs(review.notify_failed)`（`actor_user_id = null`：它是系统动作，不是审核员做的）。
 * 3. **作者名/发布者名不落副本**（硬前置 2）：名字在**入队时从 `users` 现读**（`display_name` /
 *    `publisher_name`），**不**进 `audit_logs.metadata`、也不在 `plugin_versions` 上快照。
 *    注销后匿名化只改 `users` 一张表，因此「历史通知里的名字」与「现在的名字」不会分叉成两份
 *    事实 —— 已发出的邮件本身是既成事实（不追改），但**不再发出**旧名的新通知。
 *
 * ## P0 的必达通道不是邮件
 *
 * E‑8a 把「驳回理由」的**必达**通道定为桌面端 DT‑10「我的发布」（`reject_reason` 在桌面展示），
 * 邮件只是附加通道（真实送达随 Q‑2 暂缓）。因此本文件**没有**重试/持久化队列/送达回执这一层
 * —— 那些是「邮件送达率」的问题，不是 P0 的判据。
 *
 * ## 正文里写什么
 *
 * · approve 主题含**插件名 + 版本**，正文含「已上架」（MK‑14①）；
 * · reject 正文含**驳回理由原文**（MK‑14②）—— 逐字插入，不做摘要、不改写、不省略；
 * · 两封都带「这条通知是怎么来的」一行（审核后台路径），让作者知道下一步去哪看。
 *
 * @module src/domains/market/review-notify
 */

/** 本文件依赖的最小发信面（`MailQueue` 满足它；测试可以传一个只记账的假队列）。 */
export type ReviewNotifyQueue = Pick<MailQueue, 'enqueue'>

/** 审核结论（与 AD‑c 的 `decision` 同词；本模块**不** import 审核域，避免方向反转）。 */
export type ReviewNotifyDecision = 'approve' | 'reject'

/** 通知失败的审计动作名（MK‑14④：一类动作一个可查的行）。 */
export const REVIEW_NOTIFY_FAILED_AUDIT_ACTION = 'review.notify_failed'

export interface ReviewNotifyInput {
  readonly versionId: string
  readonly pluginId: string
  readonly pluginName: string
  readonly pluginDisplayName: string | null
  readonly version: string
  readonly ownerUserId: string
  readonly decision: ReviewNotifyDecision
  /** 驳回理由原文（approve 时忽略）。 */
  readonly rejectReason?: string | null | undefined
}

export interface ReviewNotifyDeps {
  readonly db: CorumCloudDb
  readonly mailQueue: ReviewNotifyQueue
}

/** 通知结果（调用方可以记日志，但**不得**据此改变审核结果）。 */
export type ReviewNotifyOutcome =
  /** 已入队（`to` 只在这个分支里出现，便于用例断言收件人）。 */
  | { readonly status: 'enqueued'; readonly to: string; readonly subject: string }
  /** 有意不发（作者不存在 / 邮箱不可用 / 未验证）—— 已写 `review.notify_failed`。 */
  | { readonly status: 'skipped'; readonly reason: ReviewNotifySkipReason }
  /** 入队失败（队列已满 / 抛错）—— 同样已写审计，审核动作不受影响。 */
  | { readonly status: 'failed'; readonly reason: string }

export type ReviewNotifySkipReason =
  /** `users` 里没有这个作者（理论上 FK 兜住了，防御性分支）。 */
  | 'author_missing'
  /** 作者已被匿名化 / 邮箱是注销占位（`deleted-…@invalid`）⇒ 发出去也收不到。 */
  | 'email_unavailable'
  /** 邮箱存在但 `email_verified_at IS NULL`（F‑9 的口径：未验证 = 不可达）。 */
  | 'email_unverified'

/**
 * approve 的通知正文（纯函数：用例逐字断言，不必跑 DB/SMTP）。
 *
 * 名字在**调用时**传入（由 `notifyReviewDecision()` 现读 `users`），这里只做组装。
 */
export function approveMail(input: ReviewNotifyInput, author: ReviewNotifyAuthor): MailMessage {
  const subject = `【corum 插件市场】${mailPluginLabel(input)} 已通过审核并已上架`
  const text = [
    `${authorLine(author)}：`,
    '',
    `你在 corum 插件市场提交的插件 ${mailPluginLabel(input)} 已通过审核，并已上架。`,
    '',
    '作者与用户现在就能在桌面客户端的「插件市场」里检索并安装它：',
    `  · 包名：${input.pluginName}`,
    `  · 版本：${input.version}`,
    '',
    '之后如需更新，提交新版本即可重新进入审核队列。',
    '如需下架，可在桌面端的「我的发布」里自行下架。',
    '',
    '—— corum 插件市场（审核后台：/admin/review/queue）',
  ].join('\n')
  return { to: author.email, subject, text }
}

/**
 * reject 的通知正文：**驳回理由原文逐字插入**（MK‑14②），不摘要、不转义、不改写。
 */
export function rejectMail(input: ReviewNotifyInput, author: ReviewNotifyAuthor): MailMessage {
  const reason = (input.rejectReason ?? '').trim()
  const subject = `【corum 插件市场】${mailPluginLabel(input)} 未通过审核`
  const text = [
    `${authorLine(author)}：`,
    '',
    `你在 corum 插件市场提交的插件 ${mailPluginLabel(input)} 未通过审核。`,
    '',
    '驳回理由（审核员原文）：',
    reason === '' ? '（审核员未填写理由）' : reason,
    '',
    '这条理由同时显示在桌面客户端的「我的发布」里（审核结果是必达信息，不依赖邮件送达）。',
    '按理由修改后，请发布一个新版本号重新提交（同一版本号不能重传，rejected 是终态）。',
    '',
    '—— corum 插件市场（审核后台：/admin/review/queue）',
  ].join('\n')
  return { to: author.email, subject, text }
}

/** 作者信息（**入队时从 `users` 现读**，不落副本；见文件头纪律 3）。 */
export interface ReviewNotifyAuthor {
  readonly email: string
  readonly displayName: string | null
  readonly publisherName: string | null
}

function mailPluginLabel(input: ReviewNotifyInput): string {
  const display = input.pluginDisplayName?.trim()
  const base = `${input.pluginName} ${input.version}`
  return display === undefined || display === '' || display === input.pluginName
    ? base
    : `${display}（${base}）`
}

/**
 * 称呼行：优先「显示名（发布者名）」，退到邮箱前缀。
 *
 * 注销匿名化后 `display_name` 就是「已注销用户」、`publisher_name` 带 `-deleted-` 后缀 ——
 * 这里**原样**使用库里的当前值，正是硬前置 2 要求的口径（不复制旧名）。
 */
function authorLine(author: ReviewNotifyAuthor): string {
  const display = author.displayName?.trim()
  const publisher = author.publisherName?.trim()
  const name = display === undefined || display === '' ? author.email : display
  return publisher === undefined || publisher === '' ? name : `${name}（发布者：${publisher}）`
}

/** 注销匿名化后的邮箱占位形态（`users_anonymized_email_reset` CHECK 的同一形状）。 */
function isAnonymizedEmail(email: string): boolean {
  return email.endsWith('@invalid') || email.startsWith('deleted-')
}

/**
 * 发审核结果通知（**只入队**；任何失败都不抛 —— 见文件头纪律 2）。
 *
 * 调用点：AD‑c 的 `POST /admin/review/:pluginId/:version/decision` 在**事务提交之后**调它。
 * 顺序不能反：通知基于「审核已经生效」这个事实，反过来（先入队再提交）会在事务回滚时
 * 留下「告诉作者已上架、其实没上架」的错消息。
 */
export async function notifyReviewDecision(
  deps: ReviewNotifyDeps,
  input: ReviewNotifyInput,
): Promise<ReviewNotifyOutcome> {
  let author: ReviewNotifyAuthor | null = null
  try {
    const rows = await deps.db
      .select({
        email: users.email,
        displayName: users.displayName,
        publisherName: users.publisherName,
        emailVerifiedAt: users.emailVerifiedAt,
        status: users.status,
      })
      .from(users)
      .where(eq(users.id, input.ownerUserId))
      .limit(1)
    const row = rows[0]
    if (row === undefined) {
      await recordFailure(deps, input, 'author_missing')
      return { status: 'skipped', reason: 'author_missing' }
    }
    if (row.status === 'anonymized' || row.email.trim() === '' || isAnonymizedEmail(row.email)) {
      await recordFailure(deps, input, 'email_unavailable')
      return { status: 'skipped', reason: 'email_unavailable' }
    }
    if (row.emailVerifiedAt === null) {
      await recordFailure(deps, input, 'email_unverified')
      return { status: 'skipped', reason: 'email_unverified' }
    }
    author = {
      email: row.email,
      displayName: row.displayName,
      publisherName: row.publisherName,
    }
  } catch (error) {
    // 连作者都读不出来（DB 抖动）：不改审核结果，也不假装发过信
    return { status: 'failed', reason: errorMessage(error) }
  }

  if (author === null) {
    // 上面每个分支都已返回；这一行只是把「作者一定存在」写进类型（不放宽成可选）
    return { status: 'failed', reason: 'author_unavailable' }
  }

  const message =
    input.decision === 'approve' ? approveMail(input, author) : rejectMail(input, author)

  try {
    const accepted = deps.mailQueue.enqueue(message)
    if (!accepted) {
      await recordFailure(deps, input, 'queue_full')
      return { status: 'failed', reason: 'queue_full' }
    }
    return { status: 'enqueued', to: message.to, subject: message.subject }
  } catch (error) {
    const reason = errorMessage(error)
    await recordFailure(deps, input, reason)
    return { status: 'failed', reason }
  }
}

/**
 * 写 `audit_logs(review.notify_failed)`。
 *
 * **自身失败只吞掉**：这一行是「通知没发出去」的第二条证据，它写不进去也不能反过来
 * 让审核动作变失败（`audit_logs` 只增不改，写失败通常意味着 DB 有问题 —— 那时审核事务
 * 早就提交了，回滚也来不及）。
 *
 * `metadata` 里**只有机器可读的事实**：决策、失败原因、包名与版本号。
 * **不写**作者邮箱、显示名、发布者名（PII 只进哈希那条纪律的同族要求）。
 */
async function recordFailure(
  deps: ReviewNotifyDeps,
  input: ReviewNotifyInput,
  reason: string,
): Promise<void> {
  try {
    await writeAudit(deps.db, {
      action: REVIEW_NOTIFY_FAILED_AUDIT_ACTION,
      actorUserId: null,
      targetType: 'plugin_version',
      targetId: input.versionId,
      metadata: {
        reason,
        decision: input.decision,
        pluginId: input.pluginId,
        pluginName: input.pluginName,
        version: input.version,
      },
    })
  } catch {
    /* 见上：审计写失败不能改写审核结果 */
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}