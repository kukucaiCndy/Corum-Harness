import Fastify, { LogController, type FastifyInstance } from 'fastify'

import type { AppConfig } from './config.js'
import { installRequestContext, normalizeRequestId, REQUEST_ID_HEADER } from './http/context.js'
import { installErrorHandling } from './http/errors.js'
import { buildHttpLoggerOptions } from './http/logger.js'

/**
 * Fastify 实例装配（**HTTP 层接线点**）。
 *
 * 归属：本文件由后续 **HTTP worker**（BE-4 公共层 + 各域路由）继续填充；
 *      `src/index.ts` 由后续 **jobs worker**（BE-7）接线。
 *      两人改不同文件 —— 这是刻意的边界，避免并行 worker 抢同一个文件。
 *
 * 已接线（BE-1 + BE-4 HTTP 公共层）：
 *   `GET /healthz` → `{ ok: true, version, service, uptimeSeconds }`（形状与状态码冻结）
 *   请求上下文：`requestId`（响应头 `x-request-id`）+ `actor` + 请求级 logger（`src/http/context.ts`）
 *   统一错误层：4xx/5xx **一律** `{ error: { code, message, details? } }`，404 也是信封
 *     （`src/http/errors.ts`）；入参校验 `src/http/validate.ts`（zod）。
 * 不含任何业务路由（登录/上传/审核属 Step 2..5）。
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
  /** 供测试注入的时钟（毫秒）；缺省 `Date.now`。 */
  now?: () => number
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

  // ───────────────────────────────────────────────────────────────────────────
  // 扩展点（后续 worker 在这里接线，**不要**在 src/index.ts 里注册路由）
  //
  // BE-4（HTTP 公共层）**已接线**（见上方两次 install 调用）。业务路由只需：
  //   · 域内预期失败：`throw apiErrors.notFound(...)`（`src/http/errors.ts`）
  //   · 入参校验：`const body = validateBody(request, xxxRequestSchema)`（zod，
  //     `src/http/validate.ts`）；契约 schema 从 `@corum/corum-cloud-contract` 取
  //   · 当前登录者：`const actor = requireActor(request)`；admin 闸门 `requireAdmin`
  //   · 日志：`request.log.info(...)`（已绑定 requestId）
  //
  // 各域路由（domains → http，**domains 不得 import http/web/admin**）：
  //   await app.register(registerAuthRoutes,    { prefix: '/api/v1', config })
  //   await app.register(registerProfileRoutes, { prefix: '/api/v1', config })
  //   await app.register(registerMarketRoutes,  { prefix: '/api/v1', config })
  //   await app.register(registerReviewRoutes,  { prefix: '/api/v1', config })
  //   await app.register(registerStatsRoutes,   { prefix: '/api/v1', config })
  //   await app.register(registerRegistryRoutes, { prefix: '/registry', config })
  //   await app.register(registerAdminRoutes,   { prefix: '/admin', config })
  //
  // DB 句柄：用 `createAppDb(config)`（src/db/client.ts，走 corum_app 角色），
  //   由 app.decorate('db', db) 挂上去，不要在本文件里直接 new 连接池。
  //
  // readiness（带上 DB ping 的 /readyz）属 OPS-1，届时在 OPS 的 compose 健康检查里用。
  // ───────────────────────────────────────────────────────────────────────────

  return app
}