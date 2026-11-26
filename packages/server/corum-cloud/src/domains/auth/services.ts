import type { AppConfig } from '../../config.js'
import type { CorumCloudDb } from '../../db/client.js'
import { createRateLimiter, type RateLimiter } from '../../http/rate-limit.js'
import { createClock, type Clock } from './clock.js'
import { resolveDeviceVerificationBaseUrl } from './device-code.js'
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
  /**
   * 分桶限流器（SEC‑1）。**进程内单实例**语义，后端替换边界就是 `RateLimiter` 接口
   * （多实例化换 Redis 时只改 `src/http/rate-limit.ts` 的工厂，路由侧一行不动）。
   *
   * 放在认证服务里而不是 `app` 上：`registerAuthRoutes` 已经拿 `services`，
   * 于是「路由要限流器」不需要再多一条注入通道；测试也顺手能
   * `app.auth.rateLimiter.reset()`（同一文件内用例之间不复用计数）。
   */
  readonly rateLimiter: RateLimiter
  /** 网页面的 base URL（邮件里的链接指向它）。 */
  readonly webBaseUrl: string
  /**
   * device-code 的 `verificationUri` 基址（AUTH‑7⑦）。
   *
   * **单独一个字段，不直接复用 `webBaseUrl`**：生产部署对外是 https（nginx 终止 TLS，
   * OPS‑1），而 `webBaseUrl` 由 `HOST:PORT` 推出来、协议恒为 `http`。两者混用会静默
   * 把 `user_code` 放进明文 URL（F‑3 的门槛就没了）。解析与「生产必须 https」的判死
   * 都在 `resolveDeviceVerificationBaseUrl()` 一处（`device-code.ts`）。
   */
  readonly deviceVerificationBaseUrl: string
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
  /**
   * device-code 的 `verificationUri` 基址覆盖（缺省 = `webBaseUrl`；生产必须是 https，
   * 否则装配期抛 `ConfigError`，见 `resolveDeviceVerificationBaseUrl()`）。
   */
  deviceVerificationBaseUrl?: string | undefined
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
  /**
   * 时钟是**可替换**的（`overrideClock()`），所以令牌服务拿的是**转发时钟**，而不是把
   * 入参里的那个 `clock` 对象捕获进闭包。
   *
   * 为什么必须转一手（实测的红，不是假想）：`createTokenService({ config, clock })` 会把
   * **替换前**的时钟固化进闭包 ⇒ `overrideClock()` 只换掉了 `deps.clock`，令牌那一层还是
   * 真实时间，于是
   *  ① `tokens.sign()` 的 `iat` 取真实时间（用例固定的「现在」对不上）；
   *  ② `tokens.verify()` 的 `currentDate` 是真实时间 ⇒ 用可控时钟签出的合法 token 一验就
   *     过期（`GET /auth/sessions` 该 200 的对照用例 401）；
   *  ③ 改密后 `clock.advance(900s)` 推不动 access 的过期判据（该 401 的仍 200）。
   * 三条都是「接缝只替换了一半」——转发之后 `clock.ts` 头部那条「同一时间源」口径在令牌
   * 这一层也成立。
   */
  let activeClock: Clock = clock
  const tokens = createTokenService({
    config,
    clock: {
      nowMs: () => activeClock.nowMs(),
      nowSeconds: () => activeClock.nowSeconds(),
      nowDate: () => activeClock.nowDate(),
    },
  })
  // 阈值来自 `config.rateLimits`（唯一解析点是 `resolveRateLimits(env)`，见 src/config.ts）
  const rateLimiter = createRateLimiter({ limits: config.rateLimits })

  /**
   * `verificationUri` 基址在**装配期**解析一次（不在每个请求里现算）。
   *
   * 两个理由：① 生产用明文 http 是配置错误，应该在 boot 阶段炸，而不是等某个用户点了
   * 链接才发现 `user_code` 走了一条明文链路（`resolveDeviceVerificationBaseUrl` 会抛
   * `ConfigError`）；② 值只解析一次 ⇒ 「谁生效」只有一处答案。
   */
  const webBaseUrl = options.webBaseUrl ?? defaultWebBaseUrl(config)
  const deviceVerificationBaseUrl = resolveDeviceVerificationBaseUrl({
    configured: options.deviceVerificationBaseUrl,
    fallback: webBaseUrl,
    nodeEnv: config.nodeEnv,
  })

  /**
   * 关闭过程只跑一次（`close()` 幂等）。
   *
   * 为什么这一层要**显式**兜一次 `mailer.close()`：`MailQueue.close()` 的顺序是
   * 「停止收信 → 排空 → 关驱动」，排空阶段若抛错（drain 的等待者被中断 / 注入的
   * 驱动抛错），它就**不会**走到 `mailer.close()`；而 SMTP 驱动的 `close()` 背后是
   * nodemailer 的 transport（`pool: true` 持有连接池）⇒ 不关就是连接泄漏，且连接池
   * 会撑住事件循环让进程退不干净。`Mailer.close()` 的契约写明「可重复调用」
   * （`mailer.ts` 的 `Mailer#close`），所以这里再关一次是安全的。
   */
  let closing: Promise<void> | null = null

  // 日志面的局部绑定：`close()` 的兜底分支也要用它（对象字面量里的 `logger` 属性在
  // 闭包里不可见），且缺省实现必须是「什么都不做」而不是 console —— 测试注入的
  // logger 决定可观测性，认证域不自己往 stdout 打东西。
  const logger: MailLogger = options.logger ?? {
    info: () => {},
    warn: () => {},
    error: () => {},
  }

  return {
    db,
    config,
    clock,
    limits,
    mailer,
    mailQueue,
    tokens,
    rateLimiter,
    webBaseUrl,
    deviceVerificationBaseUrl,
    ipHashSalt: config.ipHashSalt,
    logger,
    overrideClock(next: Clock): Clock {
      const previous = this.clock
      this.clock = next
      // 令牌服务读的是这个引用（见 `createTokenService` 上方的转发时钟）——
      // 漏掉这一行就是「换了时钟但签发/验签还用旧的」。
      activeClock = next
      return previous
    },
    async close(): Promise<void> {
      closing ??= (async () => {
        try {
          await mailQueue.close()
        } finally {
          try {
            await mailer.close()
          } catch (error) {
            // 关驱动失败不把「关闭」整体判失败（连接池最终随进程退出回收），但必须留痕：
            // 静默的 SMTP 泄漏在现场完全不可见。
            // 只记驱动名与错误类型 —— 错误对象可能带出 transport 配置（含认证信息）。
            logger.error(
              { driver: mailer.driver, reason: error instanceof Error ? error.name : 'unknown' },
              '邮件驱动关闭失败（SMTP transport 可能未释放）',
            )
          }
        }
      })()
      await closing
    },
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    /** 认证域服务（`buildApp` 装配后可用；测试通过它拿 mailer / mailQueue / 时钟接缝）。 */
    auth: AuthServices
  }
}