import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createAuthServices } from '../../src/domains/auth/services.js'
import {
  createLogMailer,
  mailBodyFingerprint,
  mailDomainOf,
  type MailLogger,
  type MailMessage,
  type Mailer,
  type MemoryMailer,
} from '../../src/domains/auth/mailer.js'
import { createMailQueue } from '../../src/domains/auth/mail-queue.js'
import { issueEmailVerification } from '../../src/domains/auth/email-verify.js'
import { requestPasswordReset } from '../../src/domains/auth/password-reset.js'
import {
  buildEmailVerificationLink,
  emailVerificationMessage,
  readTokenFromLink,
} from '../../src/domains/auth/templates.js'
import { generateOpaqueToken } from '../../src/domains/auth/tokens.js'
import {
  linkFromMail,
  newestMailTo,
  registerAndVerify,
  resetRateLimits,
  useAuthHarness,
} from './support.js'

/**
 * **认证域的「秘密不外泄」回归网**（SEC 线，配合 step-02 AUTH‑2⑤ / AUTH‑4③ / AUTH‑11②）。
 *
 * 四条判据：
 *  ① `log` 邮件驱动**绝不**把正文写日志 —— 正文里是 `…/verify-email?token=…`，
 *    写进日志等于把一次性凭据发给所有能读日志的人（只记 `收件域 + 主题 + 正文指纹`）；
 *  ② 发信队列的日志也**不落完整邮箱**（只落域）；
 *  ③ 认证域自己的日志面（`deps.logger`）里没有口令、口令哈希、token 明文；
 *  ④ `auth.close()` 把邮件驱动（nodemailer transport）纳入关闭链，且幂等。
 */

interface CapturedLine {
  level: 'info' | 'warn' | 'error'
  fields: Record<string, unknown>
  message: string
}

/** 捕获式 logger（不往 stdout 打任何东西）。 */
function createCaptureLogger(): { logger: MailLogger; lines: CapturedLine[] } {
  const lines: CapturedLine[] = []
  const logger: MailLogger = {
    info: (fields, message) => lines.push({ level: 'info', fields, message }),
    warn: (fields, message) => lines.push({ level: 'warn', fields, message }),
    error: (fields, message) => lines.push({ level: 'error', fields, message }),
  }
  return { logger, lines }
}

describe('认证域 · 秘密不外泄（日志 / 审计 / 邮件驱动）', () => {
  const harness = useAuthHarness()

  beforeEach(() => {
    resetRateLimits(harness)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('① log 驱动只记「收件域 + 主题 + 正文指纹」，绝不记含 token 链接的正文', async () => {
    const { logger, lines } = createCaptureLogger()
    const mailer = createLogMailer(logger)
    expect(mailer.driver).toBe('log')

    const token = generateOpaqueToken()
    const link = buildEmailVerificationLink('http://127.0.0.1:8787', token)
    const message = emailVerificationMessage({ to: 'someone@test.corum-harness.com', link })
    await mailer.send(message)

    expect(lines).toHaveLength(1)
    const line = lines[0]
    expect(line).toBeDefined()
    const serialized = JSON.stringify(line?.fields)
    // 正文与 token 一个字节都不许进日志
    expect(serialized).not.toContain(token)
    expect(serialized).not.toContain('token=')
    expect(serialized).not.toContain('/verify-email')
    // 完整邮箱是 PII ⇒ 只留域
    expect(serialized).not.toContain('someone@')
    expect(line?.fields.mailDomain).toBe('test.corum-harness.com')
    // 指纹可复算（能串起同一封信的重试日志，但不可反推正文）
    expect(line?.fields.mailBodyFingerprint).toBe(mailBodyFingerprint(message.text))
    expect(line?.fields.mailText).toBeUndefined()
    expect(line?.fields.mailTo).toBeUndefined()

    // 同一封信用不同收件人 ⇒ 指纹相同（指纹是正文的函数，不是收件人的）
    const second = createCaptureLogger()
    await createLogMailer(second.logger).send({ ...message, to: 'other@elsewhere.example' })
    expect(second.lines[0]?.fields.mailBodyFingerprint).toBe(line?.fields.mailBodyFingerprint)
    expect(second.lines[0]?.fields.mailDomain).toBe('elsewhere.example')
  })

  it('② 发信队列的失败/队满日志也只落收件域（不落完整邮箱）', async () => {
    const { logger, lines } = createCaptureLogger()
    const failing: Mailer = {
      driver: 'memory',
      send: async () => {
        throw new Error('SMTP 不可达（注入的失败）')
      },
      close: async () => undefined,
    }
    const queue = createMailQueue({ mailer: failing, maxAttempts: 1, logger })

    queue.enqueue({ to: 'someone@test.corum-harness.com', subject: 's', text: '正文' })
    queue.enqueue({ to: 'second@test.corum-harness.com', subject: 's', text: '正文' })
    await queue.drain()
    await queue.close()

    expect(lines.length).toBeGreaterThanOrEqual(2)
    const serialized = JSON.stringify(lines)
    expect(serialized).not.toContain('someone@')
    expect(serialized).not.toContain('second@')
    expect(serialized).toContain('test.corum-harness.com')
    // 失败原因可以进日志（诊断需要），但正文/链接不行
    expect(serialized).not.toContain('正文')
  })

  it('③ 认证域日志面（deps.logger）不含口令、口令哈希与 token 明文', async () => {
    const { logger, lines } = createCaptureLogger()
    const services = createAuthServices({
      config: harness.api.config,
      db: harness.database.db,
      logger,
      testDriver: 'memory',
    })
    services.overrideClock(harness.services.clock)

    const account = await registerAndVerify(harness)
    // 真流程：注册信 + 找回信都各入队一封（走 issueEmailVerification / requestPasswordReset）
    await issueEmailVerification(services, { userId: account.userId, email: account.email })
    await requestPasswordReset(services, account.email)
    await services.mailQueue.drain()

    const memoryMailer = services.mailer as MemoryMailer
    expect(memoryMailer.driver).toBe('memory')

    const resetMessage = newestMailTo(memoryMailer, account.email)
    expect(resetMessage).toBeDefined()
    const resetToken = readTokenFromLink(linkFromMail(resetMessage as MailMessage))
    expect(resetToken).not.toBeNull()

    const serialized = JSON.stringify(lines)
    expect(lines.length).toBeGreaterThanOrEqual(2)
    expect(serialized).not.toContain(account.password)
    expect(serialized).not.toContain('$argon2')
    expect(serialized).not.toContain(resetToken as string)
    // 只留 userId + 收件域（这是有意的可观测面）
    expect(serialized).toContain(account.userId)
    expect(serialized).toContain('test.corum-harness.com')

    await services.close()
  })

  it('③ email_verifications / password_resets 也只存 token_hash（与 refresh_tokens 同口径）', async () => {
    for (const table of ['email_verifications', 'password_resets'] as const) {
      const columns = await harness.database.sql.unsafe<
        Array<{ column_name: string; data_type: string }>
      >(
        `select column_name, data_type from information_schema.columns
          where table_schema = 'public' and table_name = $1 order by ordinal_position`,
        [table],
      )
      const names = columns.map((column) => column.column_name)
      expect(names, table).toContain('token_hash')
      expect(names, table).not.toContain('token')
      const tokenHash = columns.find((column) => column.column_name === 'token_hash')
      expect(tokenHash?.data_type, table).toBe('bytea')
    }
  })

  it('④ auth.close() 把邮件驱动纳入关闭链，且可重复调用（幂等）', async () => {
    let closed = 0
    const mailer: Mailer = {
      driver: 'memory',
      send: async () => undefined,
      close: async () => {
        closed += 1
      },
    }
    const services = createAuthServices({
      config: harness.api.config,
      db: harness.database.db,
      mailer,
      logger: createCaptureLogger().logger,
    })

    await services.close()
    /**
     * 驱动被关**至少一次**，且 `close()` 再调一次不叠加。
     *
     * 为什么不是 `toBe(1)`：`services.close()` 的顺序是「队列 close（它会把驱动关掉）→
     * 兜底的 `mailer.close()`」。兜底那一腿是**刻意**的 —— 队列在排空阶段抛错时不会走到
     * 驱动关闭，而 SMTP transport 是 `pool: true`（不关就是连接泄漏、并撑住事件循环），
     * 所以认证层再关一次；`Mailer.close()` 的契约写明可重复调用（见 `mailer.ts`）。
     * 钉具体次数会把「两层都关」这个有意设计判成红，真正该钉的是「纳入关闭链」+「幂等」。
     */
    const afterFirstClose = closed
    expect(afterFirstClose).toBeGreaterThanOrEqual(1)
    await services.close()
    expect(closed).toBe(afterFirstClose) // 幂等：第二次不再关

    // 关闭后不再收信（有界队列的既有语义，顺带钉住）
    expect(
      services.mailQueue.enqueue({ to: 'a@b.example', subject: 's', text: 't' }),
    ).toBe(false)
  })

  it('④ nodemailer 驱动（非 test 环境）的 close 会真正释放 transport', async () => {
    // 不连真 SMTP：只断言 `close()` 能在「已创建 transport 但没发过信」时安全返回，
    // 并且可重复调用（auth.close 的兜底分支依赖「close 可重复」这条契约）。
    const { createMailer } = await import('../../src/domains/auth/mailer.js')
    const mailer = createMailer(
      { config: harness.api.config },
      { nodeEnv: 'development' }, // 非 test ⇒ 按 config.mail.driver 选 SMTP 驱动
    )
    expect(['mailhog', 'smtp']).toContain(mailer.driver)
    await mailer.close()
    await mailer.close()
  })

  it('mailDomainOf 对小写/畸形输入都安全（不回落成明文）', () => {
    expect(mailDomainOf('a@b.example')).toBe('b.example')
    expect(mailDomainOf('no-at-sign')).toBeNull()
    expect(mailDomainOf('trailing@')).toBeNull()
    expect(mailDomainOf('@leading.example')).toBeNull()
  })
})