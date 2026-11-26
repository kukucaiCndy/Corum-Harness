import type { FastifyInstance } from 'fastify'

import type { CorumCloudDb } from '../../db/client.js'
import { clientIpOf, enforceRateLimit, type RateLimiter } from '../../http/rate-limit.js'
import { listCategoriesWithCounts } from './categories.js'

/**
 * 市场域路由装配点（**MK‑7 先落 M‑f**；M‑a/M‑b/M‑d 之后并进本文件）。
 *
 * 事实源：`reference/api.md` §5.4（M‑a ~ M‑j）。本文件只做 **wire 层**（限流 / 前缀 /
 * 返回），一切判定都在域模块里（`categories.ts` 的 `listCategoriesWithCounts()`）——
 * 「路由层不许有自己的业务判据」是 Step 4 的分工线，否则同一判据会在两处各写一份。
 *
 * ## 接线（`src/app.ts` 一行）
 *
 * ```ts
 * void app.register(registerMarketRoutes, { prefix: CLOUD_API_PREFIX, db, rateLimiter: auth.rateLimiter })
 * ```
 *
 * 前缀由**调用方**给（与 `registerAuthRoutes` / `registerProfileRoutes` 同形）：本插件只在
 * `CLOUD_API_PREFIX` 下声明相对路径，`app.register(…, { prefix })` 负责拼。
 *
 * ## 限流桶：`search`（按 IP），**不新开桶**
 *
 * api.md 的统一约定写明「**公开** = 无鉴权（但受限流桶约束）」；M‑f 的鉴权列只写「公开」，
 * 没有点名桶 —— 于是按「公开读面」的既有归属处理：`search` 桶（`120/1min`，按 IP）。
 * 先例是同为公开读面的 `/avatars/*`（`domains/profile/avatar-static.ts` 选项注释里的同一段
 * 理由），M‑e 检索也在这一桶。**加新桶等于改契约**（桶名出现在 `429` 的 `details.bucket`
 * 上），所以宁可共用 `search`，让「公开读面」有一个可解释的统一天花板。
 *
 * 不按账户计：这条路由匿名可达，没有账户可计 —— `ip` 是这个桶唯一能给的那把锁
 * （`RateLimitKeys` 里 `account` 是可选维；声明了却没给会 `RateLimitKeysError`，但 `search`
 * 桶的 `dimensions` 只有 `ip`）。
 */

export interface MarketRouteOptions {
  /** 业务 DB 句柄（`buildApp` 的同一个实例，**不要**再建池）。 */
  readonly db: CorumCloudDb
  /**
   * 分桶限流器：**必须**是 `app.auth.rateLimiter` 那一个实例（与认证域、资料域共享计数）。
   * 各域各建一份会让「桶之间独立、端点之间共享」（SEC‑1①）无从断言。
   */
  readonly rateLimiter: RateLimiter
}

/** 装市场域路由（Fastify 插件形态：**导出、不自己挂 app**）。 */
export async function registerMarketRoutes(
  app: FastifyInstance,
  options: MarketRouteOptions,
): Promise<void> {
  const { db, rateLimiter } = options

  /**
   * M‑f `GET /market/categories`（MK‑7）。
   *
   * 公开端点：**不挂** bearer 守卫、不读 actor（`authorization` / `cookie` 一律忽略）。
   * 限流在 handler 里计数（与 `avatar-static` 同形）：超限时 `enforceRateLimit()` 抛 `429`，
   * 一次 DB 查询都不会发生。
   */
  app.get('/market/categories', async (request, reply) => {
    enforceRateLimit(reply, rateLimiter, { bucket: 'search', keys: { ip: clientIpOf(request) } })
    return listCategoriesWithCounts(db)
  })
}