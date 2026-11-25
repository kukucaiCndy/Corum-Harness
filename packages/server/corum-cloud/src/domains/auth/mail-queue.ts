import type { MailLogger, MailMessage, Mailer } from './mailer.js'
import { mailDomainOf, resolveMailLogger } from './mailer.js'

/**
 * 进程内后台发信队列（AUTH‑2⑤「请求路径只入队」）。
 *
 * 为什么必须有它，而不是在 handler 里 `await mailer.send()`：
 *  - **防枚举的形状一致性**（AUTH‑2⑤）：`resend` / `forgot` 对「邮箱存在」与「不存在」
 *    必须给出逐字相同的 202。若在请求路径里真发信，两类请求的**耗时差异**就是一条
 *    可测的枚举通道（共享 CI 上还会 flaky，risks‑redlines 附表已把「耗时差 <50ms」
 *    的判据改掉）；只入队 ⇒ 两条分支的请求路径等价，慢活全部发生在响应之后；
 *  - **可用性**：SMTP 卡住（dev 的 Mailhog 没起、内测机网络抖动）不该把注册/找回
 *    打成超时。队列失败只影响「这封信没送到」，不回滚业务事务。
 *
 * 三条边界（都写死在这里，避免后人放宽）：
 *  1. **有界**（`maxSize`，默认 1000）：满了**丢新信并记 error 日志**，绝不无限增长
 *     （内存是 P0 的硬约束，X‑10）；
 *  2. **异步**：`enqueue()` 同步返回，绝不 `await` 投递；
 *  3. **失败重试 + 日志**：指数退避 `base * 2^(n-1)`，`maxAttempts` 次后放弃并记 error。
 *
 * 单进程单实例是**已接受的权衡**（P0 单实例部署）：进程重启会丢队列里未投递的信 ——
 * 丢的是「验证/找回邮件」，用户可点重发，不构成数据不一致。要跨进程可靠投递需持久化
 * 队列（P1 登记项），本文件不假装具备该能力。
 */

export interface MailQueueOptions {
  mailer: Mailer
  /** 队列上限（条）。 */
  maxSize?: number
  /** 单封最大尝试次数（含首次）。 */
  maxAttempts?: number
  /** 重试退避基数（毫秒）。 */
  retryBaseDelayMs?: number
  logger?: MailLogger | undefined
}

export interface MailQueueStats {
  /** 累计入队成功条数。 */
  enqueued: number
  /** 累计投递成功条数。 */
  sent: number
  /** 累计放弃条数（尝试用尽）。 */
  failed: number
  /** 累计因队满被拒条数。 */
  dropped: number
  /** 当前待投递条数。 */
  pending: number
  /** 累计投递尝试次数（含失败与重试）。 */
  attempts: number
}

interface QueueEntry {
  message: MailMessage
  attempts: number
}

/** `setTimeout` 的 promise 化（`unref()`：等待中的重试不该把进程撑住不退出）。 */
function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export class MailQueue {
  readonly #mailer: Mailer
  readonly #maxSize: number
  readonly #maxAttempts: number
  readonly #retryBaseDelayMs: number
  readonly #log: MailLogger

  #entries: QueueEntry[] = []
  #pumping = false
  #closed = false
  #idleWaiters: Array<() => void> = []

  #enqueued = 0
  #sent = 0
  #failed = 0
  #dropped = 0
  #attempts = 0

  constructor(options: MailQueueOptions) {
    this.#mailer = options.mailer
    this.#maxSize = options.maxSize ?? 1000
    this.#maxAttempts = options.maxAttempts ?? 3
    this.#retryBaseDelayMs = options.retryBaseDelayMs ?? 250
    this.#log = resolveMailLogger(options.logger)
  }

  /** 底层驱动名（用例断言「测试用的是 memory」用）。 */
  get driver(): string {
    return this.#mailer.driver
  }

  /** 入队（**同步**）。返回是否被接受（队满或已关闭 ⇒ `false`，并记日志）。 */
  enqueue(message: MailMessage): boolean {
    if (this.#closed) {
      this.#log.error({ mailDomain: mailDomainOf(message.to) }, 'mail queue 已关闭，邮件被拒')
      return false
    }
    if (this.#entries.length >= this.#maxSize) {
      this.#dropped += 1
      this.#log.error(
        { mailDomain: mailDomainOf(message.to), pending: this.#entries.length, maxSize: this.#maxSize },
        'mail queue 已满，邮件被丢弃（有界队列：P0 单实例的内存约束，X-10）',
      )
      return false
    }
    this.#entries.push({ message, attempts: 0 })
    this.#enqueued += 1
    this.#schedule()
    return true
  }

  get pending(): number {
    return this.#entries.length
  }

  get stats(): MailQueueStats {
    return {
      enqueued: this.#enqueued,
      sent: this.#sent,
      failed: this.#failed,
      dropped: this.#dropped,
      pending: this.#entries.length,
      attempts: this.#attempts,
    }
  }

  /** 等队列排空（测试 / e2e / 优雅关闭用；**业务请求路径绝不 await 它**）。 */
  async drain(): Promise<void> {
    while (this.#pumping || this.#entries.length > 0) {
      await new Promise<void>((resolve) => {
        this.#idleWaiters.push(resolve)
      })
    }
  }

  /** 停止收信 → 排空 → 关驱动。可重复调用。 */
  async close(): Promise<void> {
    this.#closed = true
    await this.drain()
    await this.#mailer.close()
  }

  #schedule(): void {
    if (this.#pumping || this.#closed) return
    this.#pumping = true
    // 让出当前 tick：`enqueue()` 返回后请求路径立刻继续，投递发生在响应之后
    setImmediate(() => {
      void this.#pump()
    })
  }

  async #pump(): Promise<void> {
    try {
      while (this.#entries.length > 0) {
        const entry = this.#entries[0] as QueueEntry
        entry.attempts += 1
        this.#attempts += 1
        try {
          await this.#mailer.send(entry.message)
          this.#entries.shift()
          this.#sent += 1
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          if (entry.attempts >= this.#maxAttempts) {
            this.#entries.shift()
            this.#failed += 1
            this.#log.error(
              { mailDomain: mailDomainOf(entry.message.to), attempts: entry.attempts, reason },
              '邮件投递失败，已达最大尝试次数，放弃',
            )
          } else {
            const delay = this.#retryBaseDelayMs * 2 ** (entry.attempts - 1)
            this.#log.warn(
              { mailDomain: mailDomainOf(entry.message.to), attempts: entry.attempts, delayMs: delay, reason },
              '邮件投递失败，将重试',
            )
            await sleep(delay)
          }
        }
      }
    } finally {
      this.#pumping = false
      const waiters = this.#idleWaiters
      this.#idleWaiters = []
      for (const resolve of waiters) resolve()
      // 排空与 drain 之间可能有新入队（等待者已被唤醒）⇒ 仍有条目就再来一轮
      if (this.#entries.length > 0 && !this.#closed) this.#schedule()
    }
  }
}

/** 造一个队列（`limits` 里的三个容量/重试参数由调用方给）。 */
export function createMailQueue(options: MailQueueOptions): MailQueue {
  return new MailQueue(options)
}