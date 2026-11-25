import Fastify, { LogController, type FastifyInstance } from 'fastify'

import { CLOUD_API_PREFIX } from '@corum/corum-cloud-contract'

import type { AppConfig } from './config.js'
import { createAppDb, type CorumCloudDb } from './db/client.js'
import { createClock, type Clock } from './domains/auth/clock.js'
import type { AuthLimits } from './domains/auth/limits.js'
import type { Mailer } from './domains/auth/mailer.js'
import { registerAuthRoutes } from './domains/auth/routes.js'
import { createAuthServices, type AuthServices } from './domains/auth/services.js'
import { installRequestContext, normalizeRequestId, REQUEST_ID_HEADER } from './http/context.js'
import { installErrorHandling } from './http/errors.js'
import { buildHttpLoggerOptions } from './http/logger.js'

/**
 * Fastify 实例装配（**HTTP 层接线点**）。
 *
 * 归属：本文件由 **HTTP worker**（BE-4 公共层 + 各域路由）继续填充；
 *      `src/index.ts` 由 **jobs worker**（BE-7）接线。
 *      两人改不同文件 —— 这是刻意的边界，避免并行 worker 抢同一个文件。
 *
 * 已接线：
 *   `GET /healthz` → `{ ok: true, version, service, uptimeSeconds }`（形状与状态码冻结）
 *   请求上下文：`requestId`（响应头 `x-request-id`）+ `actor` + 请求级 logger（`src/http/context.ts`）
 *   统一错误层：4xx/5xx **一律** `{ error: { code, message, details? } }`，404 也是信封
 *     （`src/http/errors.ts`）；入参校验 `src/http/validate.ts`（zod）。
 *   **认证域（Step 2）**：`/api/v1/auth/**` + `/api/v1/me/password`
 *     （`registerAuthRoutes`，挂 `CLOUD_API_PREFIX` 前缀）。
 *
 * ## DB 句柄的生命周期（Step 2 定稿）
 *
 * 认证路由需要 DB，而 Fastify 实例是**进程级**的 ⇒ 连接池必须挂在实例上，**绝不能**在
 * handler 里 `createAppDb()`（那等于每个请求新建一个池，几秒内打满 PostgreSQL 的连接上限）。
 * 因此：
 *  - `buildApp` 只在**调用方没给** `options.db` 时才自己建池，并在 `onClose` 里关掉它
 *    （谁建谁关）；
 *  - 测试/上层注入了 `db`（`test/helpers/app.ts` 就是这么做的）⇒ 本文件**不重复建池、
 *    不 decorate `db`**，生命周期留在调用方手里；
 *  - 认证域服务（时钟 / 令牌 / 邮件队列）装配后 `decorate('auth', …)`，
 *    测试通过 `app.auth` 取那组接缝（`overrideClock` / `mailQueue` / `mailer`）。
 */

export interface HealthPayload {
  ok: true
  version: string
  service: string
  uptimeSeconds: number
}

/**
 * 框架请求日志里 requestId 的字段名（**单一定义**，测试与 `buildApp` 共用）。
 *
 * 默认值 `reqId` 会让同一行日志同时出现 `reqId`（Fastify 写）与 `requestId`
 * （`src/http/context.ts` 的 child 绑定）两个恒等的 id。设成同名后两者合并成一个字段。
 */
export const REQUEST_ID_LOG_LABEL = 'requestId'

export interface BuildAppOptions {
  config: AppConfig
  /** 供测试注入的时钟（毫秒）；缺省 `Date.now`。健康检查与认证域共用这一个时间源。 */
  now?: () => number
  /** 注入的时钟对象（优先级高于 `now`；认证域的一切时间判定走它）。 */
  clock?: Clock
  /**
   * 业务 DB 句柄。缺省 ⇒ `buildApp` 用 `createAppDb(config)` 自建并在 `onClose` 关闭；
   * 注入 ⇒ 生命周期归调用方（测试库）。
   */
  db?: CorumCloudDb
  /** 邮件驱动（测试传 `createMemoryMailer()`）。缺省按 `config.mail.driver` 装配。 */
  mailer?: Mailer
  /** 认证域参数覆盖（宽限期等；见 `domains/auth/limits.ts`）。 */
  authLimits?: Partial<AuthLimits>
  /** 邮件里链接的 base URL（缺省 `http://HOST:PORT`，与 HTTP 服务同源）。 */
  webBaseUrl?: string
}

export function buildApp(options: BuildAppOptions): FastifyInstance {
  const { config } = options
  const now = options.now ?? (() => Date.now())
  const startedAt = now()

  const app = Fastify({
    // 脱敏名单 + `err` 序列化（带 stack）+ 请求/响应精简序列化：见 src/http/logger.ts
    logger: buildHttpLoggerOptions({
      level: config.logLevel,
      service: config.service,
      version: config.version,
    }),
    // requestId 的唯一来源：合法的入站 `x-request-id` 沿用（跨服务串联），否则新 UUID。
    // 于是 `request.id === requestId`，logger 的 reqId / 响应头 / 上下文三处恒等。
    genReqId: (raw) => normalizeRequestId(raw.headers[REQUEST_ID_HEADER]),
    // 让框架自己的请求日志用 **`requestId`** 作字段名（默认是 `reqId`）。否则同一行日志里
    // 会同时出现 `reqId`（Fastify 写）与 `requestId`（`context.ts` 的 child 绑定）两个
    // 恒等的 id —— 域日志看起来「重复」，聚合侧还要猜哪个是权威。设成同名后 child 绑定
    // 与框架标签合并成**一个**字段（同名覆盖、值恒等），见 `http/context.ts`。
    //
    // 形态用 `logController`（Fastify 5.12 起顶层 `requestIdLogLabel` 已标 deprecated，
    // 且会在 boot 时每次打一条 FSTDEP024 警告；`fastify@6` 将移除该顶层键）。
    logController: new LogController({ requestIdLogLabel: REQUEST_ID_LOG_LABEL }),
    // 反代在最外层（OPS-1：nginx 终止 TLS）之后再打开；dev 直连时保持 false，
    // 否则任何客户端都能伪造 X-Forwarded-For 绕过限流（SEC-1）。
    trustProxy: false,
    bodyLimit: 1024 * 1024,
  })

  // ── HTTP 公共层（BE-4）：必须早于业务路由注册 ──────────────────────────────
  // onRequest 建上下文（响应头 x-request-id + 请求级 logger 绑定 requestId）；
  // 错误钩子把 404 / 未捕获异常折成统一信封。钩子挂在根实例上 ⇒ 后续所有
  // `app.register(routes, { prefix })` 的子上下文自动继承。
  installRequestContext(app)
  installErrorHandling(app)

  app.get('/healthz', async (): Promise<HealthPayload> => ({
    ok: true,
    version: config.version,
    service: config.service,
    uptimeSeconds: Math.max(0, Math.round((now() - startedAt) / 1000)),
  }))

  // ── 业务 DB 句柄（进程级，绝不 per-request）────────────────────────────────
  const ownDb = options.db === undefined ? createAppDb(config) : null
  const db = options.db ?? (ownDb as NonNullable<typeof ownDb>).db
  if (ownDb !== null) {
    // 测试 helper（`test/helpers/app.ts`）在建好实例后自己还会 `decorate('db', …)`
    // （它注入测试库，而这里并不认识那个库）。同一个键二次 decorate 会被 Fastify 判成
    // `FST_ERR_DEC_ALREADY_PRESENT` 直接抛错，所以只在**本实例还没有**这个装饰时安装；
    // 池的生命周期照旧由 `onClose` 负责（谁建谁关）。
    if (!app.hasDecorator('db')) {
      app.decorate('db', db)
    }
    app.addHook('onClose', async () => {
      await ownDb.close()
    })
  }

  // ── 认证域（Step 2）────────────────────────────────────────────────────────
  const clock = options.clock ?? createClock(now)
  const auth: AuthServices = createAuthServices({
    config,
    db,
    clock,
    mailer: options.mailer,
    limits: options.authLimits,
    webBaseUrl: options.webBaseUrl,
    logger: app.log,
  })
  app.decorate('auth', auth)
  app.addHook('onClose', async () => {
    await auth.close()
  })

  // 路由挂在 `/api/v1` 前缀下；`register()` 是排队注册，`ready()` 时完成。
  void app.register(registerAuthRoutes, { prefix: CLOUD_API_PREFIX, services: auth })

  // ───────────────────────────────────────────────────────────────────────────
  // 后续 worker 的扩展点（**不要**在 src/index.ts 里注册路由）
  //
  // 域内预期失败：`throw apiErrors.notFound(...)` / `createApiError(status, 'domain_code', msg)`
  // 入参校验：`const body = validateBody(request, xxxRequestSchema)`（契约 schema）
  // 当前登录者：`requireActor(request)`；admin 闸门 `requireAdmin`
  // DB：`app.auth.db`（或注入的 `options.db`）—— **不要**再建连接池
  //
  // 待接线（各域 worker 在此追加一行）：
  //   await app.register(registerProfileRoutes, { prefix: '/api/v1', config })
  //   await app.register(registerMarketRoutes,  { prefix: '/api/v1', config })
  //   await app.register(registerReviewRoutes,  { prefix: '/api/v1', config })
  //   await app.register(registerStatsRoutes,   { prefix: '/api/v1', config })
  //   await app.register(registerRegistryRoutes,{ prefix: '/registry', config })
  //   await app.register(registerAdminRoutes,   { prefix: '/admin', config })
  //
  // readiness（带上 DB ping 的 /readyz）属 OPS-1，届时在 OPS 的 compose 健康检查里用。
  // ───────────────────────────────────────────────────────────────────────────

  return app
}

/** 认证路由的装配点（测试可直接 `app.register(registerAuthRoutes, { prefix, services })`）。 */
export { registerAuthRoutes }