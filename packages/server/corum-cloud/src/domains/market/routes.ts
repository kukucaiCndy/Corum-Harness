import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify'

import {
  installEventRequestSchema,
  pluginNameParamSchema,
  pluginStatsQuerySchema,
} from '@corum/corum-cloud-contract'

import type { CorumCloudDb } from '../../db/client.js'
import { createBearerGuard } from '../auth/bearer.js'
import type { TokenService } from '../auth/jwt.js'
import { apiErrors, createApiError } from '../../http/errors.js'
import { clientIpOf, enforceRateLimit, type RateLimiter } from '../../http/rate-limit.js'
import { validateBody, validateParams, validateQuery } from '../../http/validate.js'
import { requireBearerActor } from '../../http/web-session.js'
import { recordInstallEvent } from '../stats/events.js'
import { queryPluginStats } from '../stats/query.js'
import { listCategoriesWithCounts } from './categories.js'
import { getPluginByName } from './plugins.js'

/**
 * 市场域路由装配点（MK‑7 的 M‑f + **MK‑8 的 M‑j** + **MK‑10 的 S‑a**）。
 *
 * 事实源：`reference/api.md` §5.4（M‑a ~ M‑j）/ §5.6（S‑a）、
 * `steps/step-04-market-core.md` MK‑8 ②⑥、MK‑10 ①②③。本文件只做 **wire 层**
 * （限流 / 前缀 / 参数校验 / 状态码），一切判定都在域模块里 ——
 * 「路由层不许有自己的业务判据」是 Step 4 的分工线，否则同一判据会在两处各写一份：
 *
 * | 端点 | 判定在哪 |
 * |---|---|
 * | M‑f `GET /market/categories` | `categories.ts` 的 `listCategoriesWithCounts()` |
 * | M‑j `POST /market/install-events` | `stats/events.ts` 的 `recordInstallEvent()`（去重键 + `ip_hash` 口径） |
 * | S‑a `GET /plugins/:name/stats` | `stats/query.ts` 的 `queryPluginStats()`（三个数字的数法） |
 *
 * ## 接线（`src/app.ts` 一行）
 *
 * ```ts
 * void app.register(registerMarketRoutes, {
 *   prefix: CLOUD_API_PREFIX, db, rateLimiter: auth.rateLimiter,
 *   tokens: auth.tokens, ipHashSalt: config.ipHashSalt,
 * })
 * ```
 *
 * 前缀由**调用方**给（与 `registerAuthRoutes` / `registerProfileRoutes` 同形）：本插件只在
 * `CLOUD_API_PREFIX` 下声明相对路径，`app.register(…, { prefix })` 负责拼。
 *
 * ## 限流桶（**不新开桶**；加新桶等于改契约，桶名出现在 `429` 的 `details.bucket` 上）
 *
 * · M‑f（公开读面）⇒ `search`（`120/1min`，按 IP）。理由：api.md 的「公开 = 无鉴权（但受限流
 *   桶约束）」，先例是 `/avatars/*` 与 M‑e；
 * · M‑j（公开写面，M‑j 的鉴权列写「公开（轻限流）」）⇒ `download`（`120/1min`，按 IP）。
 *   它写的就是 `kind='install'` 的下载事件，与 M‑i 归同一个「下载侧」桶；不选 `search`
 *   是为了让「安装上报打满」与「检索打满」不互相牵连；
 * · S‑a（Bearer 面）⇒ `auth`（`20/5min`，ip + account）。它是一块**看板**（作者/管理员拉
 *   一个插件的统计），与其它认证面同档；**必须排在 bearer 守卫之后**才能按账户计 ——
 *   顺序是判据，理由见 `requireBearerActor()` 的注释。
 *
 * ## 三条鉴权/不可枚举口径（别重排状态码）
 *
 * S‑a：`401`（无/坏 token）⇒ `403 not_owner`（不是 owner 且不是 admin）⇒ `404`（插件不存在）。
 * owner 判在「插件存在性」**之后**是必须的（先按名字取行才知道 owner），而 403 与 404 的
 * 差异本身不构成枚举口子：包名是**公开**信息（packument 就摆在 `/registry/:name`），
 * 「这个包存在吗」不是秘密，「谁能看它的统计」才是。
 *
 * M‑j：**公开**（匿名可达）。它不返回任何插件信息，只回 `202`；`404` 只用于「包名/版本
 * 根本不存在」这种客户端 bug（静默吞掉会让「桌面装完却统计不到」变成查不出的黑洞）。
 */

/** 统计域在本文件夹登记的错误码（域码在域内登记一处；与 MK‑4 的 `not_owner` 同一字符串）。 */
export const STATS_ERROR_CODES = {
  notOwner: 'not_owner',
} as const

export interface MarketRouteOptions {
  /** 业务 DB 句柄（`buildApp` 的同一个实例，**不要**再建池）。 */
  readonly db: CorumCloudDb
  /**
   * 分桶限流器：**必须**是 `app.auth.rateLimiter` 那一个实例（与认证域、资料域共享计数）。
   * 各域各建一份会让「桶之间独立、端点之间共享」（SEC‑1①）无从断言。
   */
  readonly rateLimiter: RateLimiter
  /**
   * 令牌服务（S‑a 自己挂 `createBearerGuard()` —— auth 域的 preHandler 不继承到这个封装上下文）。
   * 缺省 `undefined` ⇒ S‑a 与 M‑j 都不注册（只挂 M‑f），于是老的「只给 db + rateLimiter」的
   * 调用点（若有）不会被一个装配期异常打断。
   */
  readonly tokens?: TokenService | undefined
  /** IP 哈希盐（F‑12c；M‑j 的 `ip_hash` 走 HMAC，库里没有明文 IP）。缺省空串。 */
  readonly ipHashSalt?: string | undefined
}

/** 装市场域路由（Fastify 插件形态：**导出、不自己挂 app**）。 */
export async function registerMarketRoutes(
  app: FastifyInstance,
  options: MarketRouteOptions,
): Promise<void> {
  const { db, rateLimiter } = options
  const ipHashSalt = options.ipHashSalt ?? ''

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

  /**
   * M‑j `POST /market/install-events`（MK‑8 ②⑥）。
   *
   * 公开写面、**轻限流**（`download` 桶，按 IP）。入参过契约 `installEventRequestSchema`
   * （`name` / `version` / `installId` / `outcome`），去重键 `installId + plugin + version`
   * 由 `download_events_install_dedupe_unique` 这条部分唯一索引兜住。
   *
   * **重复上报 ⇒ 还是 `202`**（`recorded: false`）：桌面侧的重试/补报是正常行为，用 4xx
   * 表达「你已经报过了」只会让 best-effort 上报变成噪声。`outcome` 收到但**不落库**
   * （api.md 没枚举它，落库需要新列 + 新口径，属 P1；见 `stats/events.ts` 的同名注释）。
   *
   * ## `installId` 自报可刷量 = **已接受的权衡**（MK‑8 ⑥ / F‑10，low）
   *
   * `installId` 是客户端生成的，服务端不校验可信度 ⇒ 有人可以用脚本刷安装数。P0 接受它，
   * 理由与缓解路径写在 `README.md`「installId 自报可刷量」一节（P1 加服务端异常检测）。
   * 本端点**不做**任何「看起来像在防刷」的假动作（比如按 IP 去重）—— 那只会让正常用户
   * （同一 NAT/公司网络）少计，而攻击者换个 IP 就绕过。
   */
  app.post('/market/install-events', async (request, reply) => {
    enforceRateLimit(reply, rateLimiter, { bucket: 'download', keys: { ip: clientIpOf(request) } })
    const body = validateBody(request, installEventRequestSchema)
    const result = await recordInstallEvent(db, {
      name: body.name,
      version: body.version,
      installId: body.installId,
      outcome: body.outcome,
      ip: clientIpOf(request),
      ipHashSalt,
    })
    // 202 = 已接收（不承诺「新增了一行」）：`recorded` 只作观测，客户端可忽略。
    return reply.code(202).send({ accepted: true, recorded: result.recorded })
  })

  // 没有 tokens 就只挂得出 M‑f（S‑a 需要真验签，缺它注册出来也只会恒 401）
  const tokens = options.tokens
  if (tokens === undefined) return

  const bearerGuard = createBearerGuard(tokens)

  /**
   * S‑a 的限流闸门（`auth` 桶：ip + account）。必须排在 `bearerGuard` **之后** ——
   * 该桶声明了 `account` 维，而 account 就是 `actor.userId`。
   */
  const statsRateLimitGuard = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> => {
    const actor = requireBearerActor(request)
    enforceRateLimit(reply, rateLimiter, {
      bucket: 'auth',
      keys: { ip: clientIpOf(request), account: actor.userId },
    })
  }

  /**
   * S‑a `GET /plugins/:name/stats`（MK‑10 ①②③）。
   *
   * Bearer + **owner 或 admin**。出参 `{downloads, installs, byVersion[], series[]}` 由
   * `queryPluginStats()` 产出并已过契约 `pluginStatsResponseSchema`（本文件不再投影一次）。
   *
   * `?window=7d|30d`：缺省 `7d` 是**服务端策略**（契约层不给默认值，见
   * `pluginStatsQuerySchema` 的注释），默认值落在 `stats/query.ts` 的
   * `DEFAULT_STATS_WINDOW`，不在本文件里写第二份。
   */
  app.get(
    '/plugins/:name/stats',
    { preHandler: [bearerGuard, statsRateLimitGuard] as preHandlerHookHandler[] },
    async (request) => {
      const actor = requireBearerActor(request)
      const params = validateParams(request, pluginNameParamSchema)
      const query = validateQuery(request, pluginStatsQuerySchema)

      const plugin = await getPluginByName(db, params.name)
      if (plugin === null) throw apiErrors.notFound('插件不存在')

      // 403 在「读到插件之后、查统计之前」：非 owner 连一次聚合查询都不该发生
      if (plugin.ownerUserId !== actor.userId && actor.role !== 'admin') {
        throw createApiError(
          403,
          STATS_ERROR_CODES.notOwner,
          '只有插件所有者或管理员可以查看该插件的统计',
          { pluginId: plugin.id },
        )
      }

      return queryPluginStats(db, {
        pluginId: plugin.id,
        ...(query.window === undefined ? {} : { window: query.window }),
      })
    },
  )
}