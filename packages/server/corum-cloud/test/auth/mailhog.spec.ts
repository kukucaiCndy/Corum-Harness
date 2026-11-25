import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { buildApp } from '../../src/app.js'
import { createMailer, type Mailer } from '../../src/domains/auth/mailer.js'
import { useTestDatabase } from '../helpers/db.js'
import { API, uniqueEmail } from './support.js'

/**
 * **AUTH‑2⑥ 的真实闭环**：注册 → 信真的走 SMTP 投进 Mailhog → 从 `:8025` REST 取回
 * → 链接里的 token 直接可用 → `users.email_verified_at` 落值。
 *
 * 与其它 auth 用例的分工（刻意分开，别合并）：
 *  · `test/auth/*.spec.ts` 用 **memory 邮件驱动**（不联网、不污染 dev 的 Mailhog）；
 *  · 本文件**显式**用 SMTP 驱动（`nodeEnv: 'development'` ⇒ `createMailer` 走 nodemailer），
 *    证明「dev 的 Mailhog 里能查到这封信」这条 E‑8a 判据，而不是「我以为发了」。
 *
 * 等待方式是**条件轮询**（每 100ms 查一次 REST，最多 15s），不是 `sleep(2s)`：
 * 固定睡眠在共享 CI 上要么白等要么 flaky，而条件轮询既快又稳。
 *
 * 可达性：Mailhog 是 dev 栈（`docker-compose.yml`）的一部分，但**不是**每个 CI runner
 * 都有 ⇒ 不可达时本组用例 `skip`（skip ≠ pass：证据文件里会写明本机是真跑通的）。
 */

const MAILHOG_BASE = (process.env.MAILHOG_UI_URL ?? 'http://127.0.0.1:8025').replace(/\/+$/u, '')

interface MailhogAddress {
  Mailbox: string
  Domain: string
}

interface MailhogMessage {
  ID: string
  To: MailhogAddress[]
  Content: {
    Headers: Record<string, string[]>
    Body: string
  }
}

async function mailhogReachable(): Promise<boolean> {
  try {
    const res = await fetch(`${MAILHOG_BASE}/api/v2/messages?limit=1`, {
      signal: AbortSignal.timeout(2000),
    })
    return res.ok
  } catch {
    return false
  }
}

async function findMailTo(email: string): Promise<MailhogMessage | null> {
  const res = await fetch(`${MAILHOG_BASE}/api/v2/messages?limit=200`, {
    signal: AbortSignal.timeout(5000),
  })
  if (!res.ok) throw new Error(`Mailhog REST 返回 ${res.status}（${MAILHOG_BASE}）`)
  const payload = (await res.json()) as { items?: MailhogMessage[] }
  const wanted = email.toLowerCase()
  for (const item of payload.items ?? []) {
    const recipients = (item.To ?? []).map((address) =>
      `${address.Mailbox}@${address.Domain}`.toLowerCase(),
    )
    if (recipients.includes(wanted)) return item
  }
  return null
}

/** 条件轮询：直到 Mailhog 里出现该收件人的信，或超时。 */
async function pollForMail(email: string, timeoutMs = 15_000): Promise<MailhogMessage> {
  const deadline = Date.now() + timeoutMs
  let attempts = 0
  while (Date.now() < deadline) {
    attempts += 1
    const found = await findMailTo(email)
    if (found !== null) return found
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`Mailhog 在 ${timeoutMs}ms（${attempts} 次轮询）内没有收到 ${email} 的信`)
}

/**
 * `quoted-printable` → 原文。
 *
 * nodemailer 对含中文的正文可能选 quoted-printable：软换行（`=\r\n`）会把一行从中间折断，
 * 且非 ASCII 字符写成 `=XX` 字节序列。**必须先解编码**再找链接/断言 —— 直接在原始串上
 * 正则，等于假设「传输编码恰好是 7bit」。
 */
function decodeQuotedPrintable(raw: string): string {
  const withoutSoftBreaks = raw.replace(/=\r?\n/gu, '')
  const bytes: number[] = []
  for (let index = 0; index < withoutSoftBreaks.length; index += 1) {
    const char = withoutSoftBreaks[index] as string
    const hex = withoutSoftBreaks.slice(index + 1, index + 3)
    if (char === '=' && /^[0-9A-Fa-f]{2}$/u.test(hex)) {
      bytes.push(Number.parseInt(hex, 16))
      index += 2
      continue
    }
    // 多字节 UTF-8 字符按**字节**累积，最后由 Buffer 统解（逐字符 fromCharCode 会把中文弄坏）
    for (const byte of Buffer.from(char, 'utf8')) bytes.push(byte)
  }
  return Buffer.from(bytes).toString('utf8')
}

/** RFC 2047 encoded-word（`=?UTF-8?B?…?=` / `=?UTF-8?Q?…?=`）→ 原文。 */
function decodeRfc2047(value: string): string {
  return value.replace(
    /=\?[^?]+\?([BbQq])\?([^?]*)\?=/gu,
    (_match, encoding: string, text: string) =>
      encoding.toUpperCase() === 'B'
        ? Buffer.from(text, 'base64').toString('utf8')
        : decodeQuotedPrintable(text.replace(/_/gu, ' ')),
  )
}

/**
 * 正文按 `Content-Transfer-Encoding` 解码。
 *
 * Mailhog 的 REST 交回的是**原始 MIME 部件**（不替你解 transfer-encoding）：中文正文会被
 * nodemailer 编成 base64 或 quoted-printable。实测在 dev 栈上就是 base64 —— 不解码而直接
 * `toContain('/verify-email?token=')`，读到的是一整段 base64，红得与实现无关。
 */
function messageBody(message: MailhogMessage): string {
  const transferEncoding = (message.Content.Headers['Content-Transfer-Encoding']?.[0] ?? '')
    .trim()
    .toLowerCase()
  const raw = message.Content.Body ?? ''
  if (transferEncoding === 'base64') {
    return Buffer.from(raw.replace(/\s+/gu, ''), 'base64').toString('utf8')
  }
  if (transferEncoding === 'quoted-printable') return decodeQuotedPrintable(raw)
  return raw
}

/** 主题同理：中文主题一定被折成 encoded-word（`=?UTF-8?B?…?=`）。 */
function messageSubject(message: MailhogMessage): string {
  return decodeRfc2047((message.Content.Headers.Subject ?? []).join(' '))
}

/** 正文 → token（入参是**已解码**的正文，见 `messageBody`）。 */
function tokenFromBody(body: string): string {
  const matched = /verify-email\?token=([A-Za-z0-9_-]+)/u.exec(body)
  if (matched === null || matched[1] === undefined) {
    throw new Error(`信里没有可用的验证链接（正文前 300 字）：${body.slice(0, 300)}`)
  }
  return matched[1]
}

describe('AUTH-2⑥ · Mailhog 真闭环（SMTP 驱动）', () => {
  const database = useTestDatabase()
  let available = false
  let app: FastifyInstance | null = null
  let mailer: Mailer | null = null

  beforeAll(async () => {
    available = await mailhogReachable()
    if (!available) return
    const db = await database.ready
    // `nodeEnv: 'development'` ⇒ createMailer 不走 memory 分支，按 config.mail 造 SMTP transport
    mailer = createMailer({ config: db.config }, { nodeEnv: 'development' })
    app = buildApp({
      config: db.config,
      db: db.db,
      mailer,
      webBaseUrl: 'http://127.0.0.1:8787',
    })
    await app.ready()
  })

  afterAll(async () => {
    // app.close() ⇒ auth.close() ⇒ 队列排空 + **nodemailer transport 关闭**（同一件事的两面）
    if (app !== null) await app.close()
  })

  it('注册的验证信能在 Mailhog 里查到，且链接里的 token 直接可用（email_verified_at 落值）', async (ctx) => {
    if (!available || app === null) {
      ctx.skip()
      return
    }

    const email = uniqueEmail('mailhog')
    const registered = await app.inject({
      method: 'POST',
      url: `${API}/auth/register`,
      payload: { email, password: 'mailhog-password-1', displayName: 'Mailhog 用例' },
    })
    expect(registered.statusCode).toBe(200)
    const userId = registered.json<{ userId: string }>().userId

    // 注册时 `users.email_verified_at` 必须还是 NULL
    const beforeRows = await database.sql.unsafe<Array<{ verified: boolean }>>(
      'select (email_verified_at is not null) as verified from public.users where id = $1',
      [userId],
    )
    expect(beforeRows[0]?.verified).toBe(false)

    const message = await pollForMail(email)
    // 信确实是我们的模板（不是 Mailhog 里别人的残留）
    expect(messageSubject(message)).toContain('验证')
    expect(messageBody(message)).toContain('/verify-email?token=')

    const token = tokenFromBody(messageBody(message))
    const verified = await app.inject({
      method: 'POST',
      url: `${API}/auth/email/verify`,
      payload: { token },
    })
    expect(verified.statusCode).toBe(200)
    expect(verified.json()).toEqual({ ok: true })

    const afterRows = await database.sql.unsafe<Array<{ verified: boolean }>>(
      'select (email_verified_at is not null) as verified from public.users where id = $1',
      [userId],
    )
    expect(afterRows[0]?.verified).toBe(true)

    // 单次消费的链路在真信上也成立（第二次点同一链接 ⇒ 410）
    const replay = await app.inject({
      method: 'POST',
      url: `${API}/auth/email/verify`,
      payload: { token },
    })
    expect(replay.statusCode).toBe(410)
  })

  it('resend 的信同样能查到（存在/不存在邮箱的两份响应仍逐字相同）', async (ctx) => {
    if (!available || app === null) {
      ctx.skip()
      return
    }

    const email = uniqueEmail('mailhog-resend')
    const registered = await app.inject({
      method: 'POST',
      url: `${API}/auth/register`,
      payload: { email, password: 'mailhog-password-2' },
    })
    expect(registered.statusCode).toBe(200)

    const existing = await app.inject({
      method: 'POST',
      url: `${API}/auth/email/resend`,
      payload: { email },
    })
    const missing = await app.inject({
      method: 'POST',
      url: `${API}/auth/email/resend`,
      payload: { email: uniqueEmail('mailhog-ghost') },
    })
    expect(existing.statusCode).toBe(202)
    expect(missing.statusCode).toBe(202)
    expect(existing.body).toBe(missing.body)

    // 重发的那封（收件人相同 ⇒ Mailhog 里有 ≥2 封，取最新一封即可——判据只是「能查到」）
    const message = await pollForMail(email)
    expect(messageBody(message)).toContain('/verify-email?token=')
  })
})