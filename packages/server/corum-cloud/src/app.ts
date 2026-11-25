import Fastify, { type FastifyInstance } from 'fastify'

import type { AppConfig } from './config.js'

/**
 * Fastify 实例装配（**HTTP 层接线点**）。
 *
 * 归属：本文件由后续 **HTTP worker**（BE-4 公共层 + 各域路由）继续填充；
 *      `src/index.ts` 由后续 **jobs worker**（BE-7）接线。
 *      两人改不同文件 —— 这是刻意的边界，避免并行 worker 抢同一个文件。
 *
 * 本阶段（BE-1）只提供最小可运行健康服务：
 *   `GET /healthz` → `{ ok: true, version, service, uptimeSeconds }`
 * 不含任何业务路由（登录/上传/审核一律不进本阶段）。
 */

export interface HealthPayload {
  ok: true
  version: string
  service: string
  uptimeSeconds: number
}

export interface BuildAppOptions {
  config: AppConfig
  /** 供测试注入的时钟（毫秒）；缺省 `Date.now`。 */
  now?: () => number
}

/** 日志脱敏名单：任何一条日志里出现这些字段都打码（不打印凭据/令牌/密码）。 */
const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-csrf-token"]',
  'res.headers["set-cookie"]',
  'password',
  'passwordHash',
  'password_hash',
  'token',
  'refreshToken',
  'accessToken',
  'privateKey',
  'secret',
]

export function buildApp(options: BuildAppOptions): FastifyInstance {
  const { config } = options
  const now = options.now ?? (() => Date.now())
  const startedAt = now()

  const app = Fastify({
    logger: {
      level: config.logLevel,
      redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    },
    // 反代在最外层（OPS-1：nginx 终止 TLS）之后再打开；dev 直连时保持 false，
    // 否则任何客户端都能伪造 X-Forwarded-For 绕过限流（SEC-1）。
    trustProxy: false,
    bodyLimit: 1024 * 1024,
  })

  app.get('/healthz', async (): Promise<HealthPayload> => ({
    ok: true,
    version: config.version,
    service: config.service,
    uptimeSeconds: Math.max(0, Math.round((now() - startedAt) / 1000)),
  }))

  // ───────────────────────────────────────────────────────────────────────────
  // 扩展点（后续 worker 在这里接线，**不要**在 src/index.ts 里注册路由）
  //
  // BE-4（HTTP 公共层）：错误信封 / requestId / 结构化日志 / zod 校验中间件
  //   await app.register(registerHttpLayer, { config })
  //   · 失败响应体统一 `{ error: { code, message, details? } }`
  //   · 每条日志带 requestId 并在响应头回显 `x-request-id`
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