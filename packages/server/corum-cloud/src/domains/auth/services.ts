import type { AppConfig } from '../../config.js'
import type { CorumCloudDb } from '../../db/client.js'
import { createClock, type Clock } from './clock.js'
import { createMailQueue, type MailQueue } from './mail-queue.js'
import { createMailer, type Mailer, type MailLogger } from './mailer.js'
import { createTokenService, type TokenService } from './jwt.js'
import { resolveAuthLimits, type AuthLimits } from './limits.js'

/**
 * 认证域的服务装配（**唯一装配点**，`src/app.ts` 与测试都从这里拿同一个对象）。
 *
 * 为什么把依赖收进一个对象：
 *  - 各域模块（register / login / rotate / sessions / password-reset / change-password）
 *    需要的是**同一组**能力（db、时钟、令牌、邮件队列、参数），逐个传参会退化成十几次
 *    位置参数；收成 `AuthDeps` 后新增依赖只改这一个 interface；
 *  - 时钟必须**可替换**：`overrideClock()` 是写明的测试接缝（F‑2 的 45s 宽限期不能靠
 *    `sleep` 测），生产代码不会调用它。它是唯一能被测试改写的字段，其余依赖只读。
 *
 * 生命周期：`close()` 关后台发信队列与 SMTP 连接；DB 连接池**不**在这里关
 * （谁建谁关：`buildApp` 建的句柄由 `buildApp` 的 `onClose` 关，测试注入的由测试库关）。
 */

export interface AuthDeps {
  readonly db: CorumCloudDb
  readonly config: AppConfig
  /** 可替换时钟（测试接缝见 `AuthServices.overrideClock`）。 */
  clock: Clock
  readonly limits: AuthLimits
  readonly mailer: Mailer
  readonly mailQueue: MailQueue
  readonly tokens: TokenService
  /** 网页面的 base URL（邮件里的链接指向它）。 */
  readonly webBaseUrl: string
  /** `ip_hash` 的 HMAC 盐（F‑12c）。 */
  readonly ipHashSalt: string
  readonly logger: MailLogger
}

export interface AuthServices extends AuthDeps {
  /** **测试接缝**：换掉时钟（不改其它依赖）。返回旧时钟便于还原。 */
  overrideClock(clock: Clock): Clock
  close(): Promise<void>
}

export interface CreateAuthServicesOptions {
  config: AppConfig
  db: CorumCloudDb
  clock?: Clock | undefined
  mailer?: Mailer | undefined
  limits?: Partial<AuthLimits> | undefined
  webBaseUrl?: string | undefined
  logger?: MailLogger | undefined
  /** 测试环境下强制选邮件驱动（缺省 memory）。 */
  testDriver?: 'memory' | 'log' | undefined
}

/** 网页 base URL 的缺省值：与 HTTP 服务同源（`http://<HOST>:<PORT>`）。 */
export function defaultWebBaseUrl(config: Pick<AppConfig, 'host' | 'port'>): string {
  const host = config.host === '0.0.0.0' ? '127.0.0.1' : config.host
  return `http://${host}:${config.port}`
}

export function createAuthServices(options: CreateAuthServicesOptions): AuthServices {
  const { config, db } = options
  const clock = options.clock ?? createClock()
  const limits = resolveAuthLimits(config, options.limits ?? {})
  const mailer = options.mailer ?? createMailer({ config, logger: options.logger, testDriver: options.testDriver }, config)
  const mailQueue = createMailQueue({
    mailer,
    maxSize: limits.mailQueueMaxSize,
    maxAttempts: limits.mailMaxAttempts,
    retryBaseDelayMs: limits.mailRetryBaseDelayMs,
    logger: options.logger,
  })
  const tokens = createTokenService({ config, clock })

  return {
    db,
    config,
    clock,
    limits,
    mailer,
    mailQueue,
    tokens,
    webBaseUrl: options.webBaseUrl ?? defaultWebBaseUrl(config),
    ipHashSalt: config.ipHashSalt,
    logger: options.logger ?? {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    overrideClock(next: Clock): Clock {
      const previous = this.clock
      this.clock = next
      return previous
    },
    async close(): Promise<void> {
      await mailQueue.close()
    },
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    /** 认证域服务（`buildApp` 装配后可用；测试通过它拿 mailer / mailQueue / 时钟接缝）。 */
    auth: AuthServices
  }
}