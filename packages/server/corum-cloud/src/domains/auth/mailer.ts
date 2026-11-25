import { createHash } from 'node:crypto'

import nodemailer from 'nodemailer'

import type { AppConfig } from '../../config.js'

/**
 * 邮件抽象（AUTH‑2 的唯一出信口）。
 *
 * 口径（step-02 AUTH‑2、E‑8a / X‑7）：
 *  - **P0 不接任何真实邮件服务商**（SES 因个人主体不支持已随 Q‑2 暂缓）⇒ 驱动只有三档：
 *    `mailhog`（dev/test 唯一的真实驱动，SMTP 到 Mailhog `:1025`，可从 UI/`:8025` REST 取信）、
 *    `smtp`（同日形态的通用 SMTP，留给内测机与将来重裁后的服务商）、`log`（只写日志）；
 *  - 业务域**不得出现服务商专有调用**：审核通知、验证信、找回信一律 `mailer.send()`；
 *  - 模板是**代码内文本**（`templates.ts`），不依赖任何控制台模板送审流程（P0 无该判据）。
 *
 * 测试口径：自动化用例**必须显式**使用 `createMemoryMailer()`（`driver === 'memory'`），
 * 并在断言里读 `mailer.outbox` 取链接 —— 不联网、不依赖 Mailhog，也不可能把测试邮件
 * 投进 dev 的 Mailhog。真实 SMTP → Mailhog 的闭环由独立 e2e 脚本覆盖
 * （`scripts/auth-mailhog-e2e.mjs`）。
 */

/** 一封待发邮件（P0 只有纯文本；HTML 随 WEB‑1 的模板体系再评估）。 */
export interface MailMessage {
  to: string
  subject: string
  text: string
}

/** 邮件驱动名（`memory` 只给测试，不在 `MAIL_DRIVER` 的取值里）。 */
export type MailDriverName = 'mailhog' | 'smtp' | 'log' | 'memory'

export interface Mailer {
  readonly driver: MailDriverName
  /** 真正投递一封。**失败必须抛**（重试与日志由 `mail-queue.ts` 负责）。 */
  send(message: MailMessage): Promise<void>
  /** 释放底层连接（SMTP 连接池）。可重复调用。 */
  close(): Promise<void>
}

/** `mail-queue.ts` 依赖的最小日志面（不耦合 pino / Fastify 的类型）。 */
export interface MailLogger {
  info(obj: Record<string, unknown>, message: string): void
  warn(obj: Record<string, unknown>, message: string): void
  error(obj: Record<string, unknown>, message: string): void
}

const consoleLogger: MailLogger = {
  info: (obj, message) => console.info(message, obj),
  warn: (obj, message) => console.warn(message, obj),
  error: (obj, message) => console.error(message, obj),
}

export function resolveMailLogger(logger: MailLogger | undefined): MailLogger {
  return logger ?? consoleLogger
}

/** 内存驱动（**测试专用**）：把邮件收进 `outbox`，可注入失败以验证重试/有界丢弃。 */
export interface MemoryMailer extends Mailer {
  readonly driver: 'memory'
  readonly outbox: MailMessage[]
  /** 接下来 N 次 `send` 抛错（验证队列重试；0 = 恢复正常）。 */
  failNext(count: number): void
  /** 当前送信尝试次数（含失败），与 `outbox.length` 一起用于「只入队、不等待」判据。 */
  readonly attempts: number
  clear(): void
}

export function createMemoryMailer(): MemoryMailer {
  const outbox: MailMessage[] = []
  let failures = 0
  let attempts = 0
  return {
    driver: 'memory',
    outbox,
    get attempts(): number {
      return attempts
    },
    failNext(count: number): void {
      failures = Math.max(0, count)
    },
    clear(): void {
      outbox.length = 0
      failures = 0
      attempts = 0
    },
    async send(message: MailMessage): Promise<void> {
      attempts += 1
      if (failures > 0) {
        failures -= 1
        throw new Error('memory mailer: 注入的发送失败')
      }
      outbox.push({ ...message })
    },
    async close(): Promise<void> {
      /* 无资源 */
    },
  }
}

/**
 * 正文指纹（SHA‑256 前 16 位 hex）。
 *
 * 用途：日志里能串起「同一封信入队/重试/放弃」的多条记录，却**不含**正文 ——
 * 正文里的 `…/verify-email?token=…` 是一次性凭据，写进日志等于把验证/找回链接
 * 泄露给所有能读日志的人（F‑12c 的「PII 只进哈希」同族要求）。
 */
export function mailBodyFingerprint(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
}

/** 收件人**域**（日志只用域，不落完整邮箱；无法解析时给 `null`，不回落成明文）。 */
export function mailDomainOf(to: string): string | null {
  const at = to.lastIndexOf('@')
  if (at <= 0 || at === to.length - 1) return null
  return to.slice(at + 1)
}

/**
 * 日志驱动：dev/CI 想「看见有信发出」但不想起 SMTP 时用；**不产生投递**。
 *
 * 只记 `收件域 + 主题 + 正文指纹`，**绝不记正文**（正文含一次性链接与 token 明文）。
 * 因此它不能用来「从日志里取出验证链接」—— 读信请走 Mailhog（`MAIL_DRIVER=mailhog`，
 * UI `:8025` / REST `:8025/api/v2/messages`，见 step-02 AUTH‑2⑥）。
 */
export function createLogMailer(logger?: MailLogger): Mailer {
  const log = resolveMailLogger(logger)
  return {
    driver: 'log',
    async send(message: MailMessage): Promise<void> {
      log.info(
        {
          mailDomain: mailDomainOf(message.to),
          mailSubject: message.subject,
          mailBodyFingerprint: mailBodyFingerprint(message.text),
        },
        'mailer(log): 邮件未投递（仅日志；正文含一次性链接，不落文本）',
      )
    },
    async close(): Promise<void> {
      /* 无资源 */
    },
  }
}

export interface MailerOptions {
  config: Pick<AppConfig, 'mail'>
  logger?: MailLogger | undefined
  /**
   * 测试环境（`NODE_ENV=test`）的缺省驱动。
   *
   * 默认 `memory`：单测**绝不**应该把信真发出去（会写进 dev 的 Mailhog，属于可观测污染）。
   * 真实 SMTP 闭环由独立 e2e 脚本显式选 `mailhog` 覆盖。
   */
  testDriver?: 'memory' | 'log' | undefined
}

/**
 * 按配置造邮件驱动。`mailhog` / `smtp` 都走 nodemailer 的 SMTP 传输（Mailhog 是本机
 * 无认证的 SMTP 收信器）；两者的差别只在文档语义，实现共用一条路径 —— 这保证
 * 「dev 走通的代码」就是「将来换服务商走通的代码」。
 */
export function createMailer(options: MailerOptions, env: { nodeEnv: string }): Mailer {
  const { config } = options
  const driver = config.mail.driver
  if (env.nodeEnv === 'test') {
    const testDriver = options.testDriver ?? 'memory'
    return testDriver === 'log' ? createLogMailer(options.logger) : createMemoryMailer()
  }
  if (driver === 'log') return createLogMailer(options.logger)

  const transport = nodemailer.createTransport({
    host: config.mail.smtpHost,
    port: config.mail.smtpPort,
    // Mailhog 不接受 TLS 且无认证；内测机的 SMTP 升级 TLS 时在这里加 secure/auth
    secure: false,
    ignoreTLS: true,
    // 单封最多等 10s：队列是后台的，卡住只会拖住队列，不该拖住请求
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 10_000,
    pool: true,
    maxConnections: 2,
    maxMessages: 100,
  })

  return {
    driver,
    async send(message: MailMessage): Promise<void> {
      await transport.sendMail({
        from: config.mail.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
      })
    },
    async close(): Promise<void> {
      transport.close()
    },
  }
}