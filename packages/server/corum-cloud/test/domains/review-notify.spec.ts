import { describe, expect, it } from 'vitest'

import {
  REVIEW_NOTIFY_FAILED_AUDIT_ACTION,
  approveMail,
  notifyReviewDecision,
  rejectMail,
  type ReviewNotifyInput,
  type ReviewNotifyQueue,
} from '../../src/domains/market/review-notify.js'
import type { MailMessage } from '../../src/domains/auth/mailer.js'
import { uniqueName } from '../helpers/factory.js'
import { useAuthHarness, type AuthHarness } from '../auth/support.js'

/**
 * **MK‑14 · 审核结果通知作者**（`steps/step-05-review-admin.md` MK‑14①–⑥）。
 *
 * | 判据 | 用例 |
 * |---|---|
 * | ① approve：经 `mailer` 抽象发出；主题含**插件名 + 版本**；正文含「已上架」 | 「① 两封信的内容」 |
 * | ② reject：正文含**驳回理由原文** | 「① 两封信的内容」 |
 * | ③ 走后台队列：**请求路径只调 enqueue**（不入 SMTP） | 「② 只入队」 |
 * | ④ 作者邮箱不可用/未验证 ⇒ 不阻塞审核动作，记 `audit_logs(review.notify_failed)` | 「③ 不可达」 |
 * | ⑥ dev 下 Mailhog 能查到两类各一封 | 本文件用 memory mailer 断言「两封都能查到」；真实 SMTP → Mailhog 的闭环见 `test/auth/mailhog.spec.ts` 同款姿势（`scripts/auth-mailhog-e2e.mjs`） |
 *
 * 另外一条**硬前置**（step-05 §执行记录 硬前置 2）：作者名/发布者名一律读侧 `join users`
 * ⇒ 编辑用例里把 `display_name` / `publisher_name` 改掉之后，**新**通知正文立刻用新名字，
 * 而 `audit_logs.metadata` 里**没有**任何名字（不复制、不落副本）。
 */

const harness: AuthHarness = useAuthHarness()

interface NotifyFixture {
  readonly versionId: string
  readonly pluginId: string
  readonly pluginName: string
  readonly version: string
  readonly ownerUserId: string
  readonly ownerEmail: string
}

async function fixture(
  options: {
    displayName?: string | null
    publisherName?: string | null
    emailVerified?: boolean
    status?: 'active' | 'anonymized' | 'banned'
  } = {},
): Promise<NotifyFixture> {
  const factory = harness.factory()
  const owner = await factory.publisher({
    ...(options.displayName === undefined ? {} : { displayName: options.displayName }),
    ...(options.publisherName === undefined ? {} : { publisherName: options.publisherName }),
    ...(options.emailVerified === undefined
      ? {}
      : { emailVerifiedAt: options.emailVerified ? new Date('2026-03-01T00:00:00.000Z') : null }),
    ...(options.status === undefined ? {} : { status: options.status }),
  })
  const plugin = await factory.plugin({ ownerUserId: owner.id, name: `@corum-test/${uniqueName('mkt')}` })
  const version = await factory.pluginVersion(plugin, { version: '2.3.4', auditStatus: 'reviewing' })
  return {
    versionId: version.id,
    pluginId: plugin.id,
    pluginName: plugin.name,
    version: version.version,
    ownerUserId: owner.id,
    ownerEmail: owner.email,
  }
}

function input(fx: NotifyFixture, extra: Partial<ReviewNotifyInput> = {}): ReviewNotifyInput {
  return {
    versionId: fx.versionId,
    pluginId: fx.pluginId,
    pluginName: fx.pluginName,
    pluginDisplayName: '测试插件显示名',
    version: fx.version,
    ownerUserId: fx.ownerUserId,
    decision: 'approve',
    ...extra,
  }
}

/** 假队列：只记账（`enqueue` 的返回值可控）。 */
function spyQueue(accepts = true): { queue: ReviewNotifyQueue; calls: MailMessage[] } {
  const calls: MailMessage[] = []
  const queue: ReviewNotifyQueue = {
    enqueue(message: MailMessage): boolean {
      calls.push(message)
      return accepts
    },
  }
  return { queue, calls }
}

async function notifyAudits(versionId: string): Promise<
  Array<{ action: string; actor_user_id: string | null; metadata: Record<string, unknown> | null }>
> {
  return harness.database.sql.unsafe<
    Array<{ action: string; actor_user_id: string | null; metadata: Record<string, unknown> | null }>
  >(
    'select action, actor_user_id, metadata from public.audit_logs where action = $1 and target_id = $2 order by id',
    [REVIEW_NOTIFY_FAILED_AUDIT_ACTION, versionId],
  )
}

describe('MK‑14①② 两封信的内容（主题含插件名+版本、approve 正文含已上架、reject 含理由原文）', () => {
  it('approve：主题含插件名与版本、正文含「已上架」', async () => {
    const fx = await fixture({ displayName: '作者·甲', publisherName: 'publisher-a' })
    const { queue, calls } = spyQueue()
    const outcome = await notifyReviewDecision({ db: harness.database.db, mailQueue: queue }, input(fx))

    expect(outcome.status).toBe('enqueued')
    expect(calls).toHaveLength(1)
    const message = calls[0] as MailMessage
    expect(message.to).toBe(fx.ownerEmail)
    expect(message.subject).toContain(fx.pluginName)
    expect(message.subject).toContain(fx.version)
    expect(message.text).toContain('已上架')
    // 作者名来自 `users`（显示名 + 发布者名）
    expect(message.text).toContain('作者·甲')
    expect(message.text).toContain('publisher-a')
  })

  it('reject：正文含驳回理由**原文**（不摘要、不改写）', async () => {
    const fx = await fixture()
    const reason = '第 3 条元数据字段不合法：`kind` 必须是 bundle|client。请修正后发新版本号。'
    const { queue, calls } = spyQueue()
    const outcome = await notifyReviewDecision(
      { db: harness.database.db, mailQueue: queue },
      input(fx, { decision: 'reject', rejectReason: reason }),
    )

    expect(outcome.status).toBe('enqueued')
    const message = calls[0] as MailMessage
    expect(message.subject).toContain(fx.pluginName)
    expect(message.subject).toContain(fx.version)
    expect(message.text).toContain(reason)
  })

  it('纯函数形态（approveMail / rejectMail）不需要 DB：名字由调用方给', () => {
    const base: ReviewNotifyInput = {
      versionId: 'v',
      pluginId: 'p',
      pluginName: '@corum-test/x',
      pluginDisplayName: null,
      version: '1.0.0',
      ownerUserId: 'u',
      decision: 'approve',
    }
    const author = { email: 'a@test.corum-harness.com', displayName: '某人', publisherName: null }
    expect(approveMail(base, author).subject).toContain('@corum-test/x 1.0.0')
    expect(rejectMail({ ...base, decision: 'reject', rejectReason: '理由原文' }, author).text).toContain('理由原文')
  })
})

describe('MK‑14③ 只入队：请求路径不碰 SMTP', () => {
  it('真实 mailQueue：调用返回时投递尝试为 0，drain 之后才有信', async () => {
    const fx = await fixture()
    await harness.mailQueue.drain()
    const attemptsBefore = harness.mailer.attempts
    const outboxBefore = harness.mailer.outbox.length

    const outcome = await notifyReviewDecision(
      { db: harness.database.db, mailQueue: harness.mailQueue },
      input(fx),
    )
    expect(outcome.status).toBe('enqueued')
    // 关键判据：**调用返回时**一封都没投出去（只入队）
    expect(harness.mailer.attempts).toBe(attemptsBefore)
    expect(harness.mailer.outbox.length).toBe(outboxBefore)

    await harness.mailQueue.drain()
    expect(harness.mailer.outbox.length).toBe(outboxBefore + 1)
    expect(harness.mailer.outbox[outboxBefore]?.to).toBe(fx.ownerEmail)
  })
})

describe('MK‑14④ 作者邮箱不可用/未验证 ⇒ 不阻塞、记 audit_logs(review.notify_failed)', () => {
  it('邮箱未验证 ⇒ skipped(email_unverified) + 一行审计，且**不抛**、不发信', async () => {
    const fx = await fixture({ emailVerified: false })
    const { queue, calls } = spyQueue()
    const outcome = await notifyReviewDecision({ db: harness.database.db, mailQueue: queue }, input(fx))

    expect(outcome).toEqual({ status: 'skipped', reason: 'email_unverified' })
    expect(calls).toHaveLength(0)

    const audits = await notifyAudits(fx.versionId)
    expect(audits).toHaveLength(1)
    expect(audits[0]?.actor_user_id).toBeNull() // 系统动作（不是审核员做的）
    expect(audits[0]?.metadata).toMatchObject({
      reason: 'email_unverified',
      decision: 'approve',
      pluginName: fx.pluginName,
      version: fx.version,
    })
    // PII 纪律：审计里没有邮箱、没有作者名
    expect(JSON.stringify(audits[0]?.metadata)).not.toContain(fx.ownerEmail)
  })

  it('账号已匿名化（邮箱是注销占位）⇒ skipped(email_unavailable) + 审计', async () => {
    const fx = await fixture({ status: 'anonymized' })
    const { queue, calls } = spyQueue()
    const outcome = await notifyReviewDecision({ db: harness.database.db, mailQueue: queue }, input(fx))
    expect(outcome).toEqual({ status: 'skipped', reason: 'email_unavailable' })
    expect(calls).toHaveLength(0)
    expect(await notifyAudits(fx.versionId)).toHaveLength(1)
  })

  it('队列满（enqueue 返回 false）⇒ failed(queue_full) + 审计，不抛', async () => {
    const fx = await fixture()
    const { queue } = spyQueue(false)
    const outcome = await notifyReviewDecision({ db: harness.database.db, mailQueue: queue }, input(fx))
    expect(outcome).toEqual({ status: 'failed', reason: 'queue_full' })
    expect(await notifyAudits(fx.versionId)).toHaveLength(1)
  })

  it('队列抛错 ⇒ failed(原因) + 审计，不抛', async () => {
    const fx = await fixture()
    const queue: ReviewNotifyQueue = {
      enqueue(): boolean {
        throw new Error('队列炸了（用例注入）')
      },
    }
    const outcome = await notifyReviewDecision({ db: harness.database.db, mailQueue: queue }, input(fx))
    expect(outcome.status).toBe('failed')
    expect(await notifyAudits(fx.versionId)).toHaveLength(1)
  })
})

describe('硬前置 2：名字读侧 join（改库即生效，不复制旧名）', () => {
  it('改掉 display_name / publisher_name 后的**新**通知用新名字；审计里不出现任何名字', async () => {
    const fx = await fixture({ displayName: '旧的名字', publisherName: 'old-publisher' })

    const first = spyQueue()
    await notifyReviewDecision({ db: harness.database.db, mailQueue: first.queue }, input(fx))
    expect((first.calls[0] as MailMessage).text).toContain('旧的名字')

    await harness.database.sql.unsafe(
      `update public.users set display_name = '已注销用户', publisher_name = 'old-publisher-deleted-abc123' where id = $1`,
      [fx.ownerUserId],
    )

    const second = spyQueue()
    await notifyReviewDecision({ db: harness.database.db, mailQueue: second.queue }, input(fx))
    const message = second.calls[0] as MailMessage
    expect(message.text).toContain('已注销用户')
    expect(message.text).toContain('old-publisher-deleted-abc123')
    expect(message.text).not.toContain('旧的名字')
  })

  it('作者不存在（人为删行不可行时用假 id）⇒ skipped(author_missing) + 审计，不抛', async () => {
    const queue = spyQueue()
    const outcome = await notifyReviewDecision(
      { db: harness.database.db, mailQueue: queue.queue },
      {
        versionId: '11111111-1111-4111-8111-111111111111',
        pluginId: '22222222-2222-4222-8222-222222222222',
        pluginName: '@corum-test/missing',
        pluginDisplayName: null,
        version: '1.0.0',
        ownerUserId: '33333333-3333-4333-8333-333333333333',
        decision: 'approve',
      },
    )
    expect(outcome).toEqual({ status: 'skipped', reason: 'author_missing' })
    expect(queue.calls).toHaveLength(0)
    expect(await notifyAudits('11111111-1111-4111-8111-111111111111')).toHaveLength(1)
  })
})
