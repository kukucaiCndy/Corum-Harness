import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify'

import {
  installEventRequestSchema,
  marketSearchQuerySchema,
  myPluginsQuerySchema,
  pluginNameParamSchema,
  pluginStatsQuerySchema,
} from '@corum/corum-cloud-contract'

import type { CorumCloudDb } from '../../db/client.js'
import { apiErrors, createApiError } from '../../http/errors.js'
import { clientIpOf, enforceRateLimit, type RateLimiter } from '../../http/rate-limit.js'
import { parseInput, validateBody, validateParams, validateQuery } from '../../http/validate.js'
import { requireBearerActor } from '../../http/web-session.js'
import {
  StorageKeyError,
  StorageObjectNotFoundError,
  type ObjectStorage,
} from '../../storage/index.js'
import { createBearerGuard } from '../auth/bearer.js'
import type { TokenService } from '../auth/jwt.js'
import { recordInstallEvent } from '../stats/events.js'
import { queryPluginStats } from '../stats/query.js'
import { listCategoriesWithCounts } from './categories.js'
import { listMyPlugins } from './mine.js'
import { getPluginByName } from './plugins.js'
import {
  findPluginIconKey,
  loadPluginDetail,
  pluginIconParamSchema,
  searchMarketPlugins,
} from './search.js'

/**
 * 市场域路由装配点（**公开读面** M‑e/M‑f/M‑g + **公开写面** M‑j + **看板** S‑a）。
 *
 * 事实源：`reference/api.md` §5.4（M‑a ~ M‑j）/ §5.6（S‑a）、
 * `steps/step-04-market-core.md` MK‑6、MK‑8 ②⑥、MK‑10 ①②③。本文件只做 **wire 层**
 * （限流 / 前缀 / 入参校验 / 状态码 / 返回），一切判定都在域模块里 ——
 * 「路由层不许有自己的业务判据」是 Step 4 的分工线，否则同一判据会在两处各写一份：
 *
 * | 端点 | 判定在哪 |
 * |---|---|
 * | M‑e `GET /market/search` | `search.ts` 的 `searchMarketPlugins()` |
 * | M‑f `GET /market/categories` | `categories.ts` 的 `listCategoriesWithCounts()` |
 * | M‑g `GET /market/plugins/*` | `search.ts` 的 `loadPluginDetail()` |
 * | M‑g 图标 `GET /market/icons/:pluginId` | `search.ts` 的 `findPluginIconKey()`（先过可见性再取键） |
 * | M‑j `POST /market/install-events` | `stats/events.ts` 的 `recordInstallEvent()`（去重键 + `ip_hash` 口径） |
 * | M‑d `GET /plugins/mine` | `mine.ts` 的 `listMyPlugins()`（我的插件 + 各版本审核态/拒因原文） |
 * | S‑a `GET /plugins/:name/stats` | `stats/query.ts` 的 `queryPluginStats()`（三个数字的数法） |
 *
 * ## 接线（`src/app.ts` 一行）
 *
 * ```ts
 * void app.register(registerMarketRoutes, {
 *   prefix: CLOUD_API_PREFIX, db, storage, webBaseUrl, rateLimiter: auth.rateLimiter,
 *   tokens: auth.tokens, ipHashSalt: config.ipHashSalt,
 * })
 * ```
 *
 * 前缀由**调用方**给（与 `registerAuthRoutes` / `registerProfileRoutes` 同形）：本插件只在
 * `CLOUD_API_PREFIX` 下声明相对路径，`app.register(…, { prefix })` 负责拼。
 *
 * ## 限流桶（**不新开桶**；加新桶等于改契约，桶名出现在 `429` 的 `details.bucket` 上）
 *
 * · M‑e / M‑f / M‑g + 图标读面（**公开读面**）⇒ `search`（`120/1min`，按 IP）。理由：api.md
 *   的统一约定写明「**公开** = 无鉴权（但受限流桶约束）」，而这几个端点的鉴权列只写「公开」、
 *   没有点名桶 —— 于是按「公开读面」的既有归属处理。先例是同为公开读面的 `/avatars/*`
 *   （`domains/profile/avatar-static.ts` 选项注释里的同一段理由）。
 *   不按账户计：这几条路由匿名可达，没有账户可计 —— `ip` 是这个桶唯一能给的那把锁
 *   （`RateLimitKeys` 里 `account` 是可选维；声明了却没给会 `RateLimitKeysError`，但 `search`
 *   桶的 `dimensions` 只有 `ip`）。
 * · M‑j（公开写面，M‑j 的鉴权列写「公开（轻限流）」）⇒ `download`（`120/1min`，按 IP）。
 *   它写的就是 `kind='install'` 的下载事件，与 M‑i 归同一个「下载侧」桶；不选 `search`
 *   是为了让「安装上报打满」与「检索打满」不互相牵连；
 * · S‑a（Bearer 面）⇒ `auth`（`20/5min`，ip + account）。它是一块**看板**（作者/管理员拉
 *   一个插件的统计），与其它认证面同档；**必须排在 bearer 守卫之后**才能按账户计 ——
 *   顺序是判据，理由见 `requireBearerActor()` 的注释。
 * · M‑d（Bearer 面）⇒ **同一个 `auth` 桶**（ip + account），同样排在 bearer 守卫之后。
 *   它读的是「我自己名下插件的审核态与驳回理由原文」，与 S‑a 同一档敏感度；
 *   `auth` 桶的 `dimensions` 声明了 `ip + account`，而这两条路由都先验签再计数 ⇒ 两维都给得出。
 *
 * 三个桶都挂在 `auth.rateLimiter` 那**一个**实例上（SEC‑1①：桶之间独立、端点之间共享），
 * 本文件不新建限流器。
 *
 * ## 图标读面为什么在这里（`GET /market/icons/:pluginId`）
 *
 * M‑g 的 `iconUrl` 必须是**能直接进 `<img src>` 的 URL**，而插件图标落在对象存储的
 * `plugins/<id>/<ver>/icon.<ext>`（MK‑2 写入）。仓库里唯一的静态读面先例是 `/avatars/*`，
 * 且它的键前缀被钉死成 `avatars/`（那条路由**不能**变成「读任意对象」的通用出口）。
 * 于是图标读面按同一形态落在市场域内，只服务 `plugins.icon_key` 这一个键：
 *  · URL 里只带**插件 id**（不暴露对象键；先过可见性判据再取列里的键）；
 *  · 键仍然过 `storage.get()`（两个驱动同形），缺失/非法一律 404，不区分「没图标」与
 *    「看不见这个插件」（不泄露包名是否存在过）；
 *  · MIME 只认 png/jpg/jpeg/webp（SEC‑4 的 `ICON_EXTENSIONS` 白名单，**没有 svg**：
 *    `image/svg+xml` 在同源下是脚本面）+ `nosniff`；
 *  · 版本不可变 ⇒ 键的内容不可变，`immutable` 长缓存安全。
 *
 * ## 各端点的鉴权/不可枚举口径（别重排状态码）
 *
 * S‑a：`401`（无/坏 token）⇒ `403 not_owner`（不是 owner 且不是 admin）⇒ `404`（插件不存在）。
 * owner 判在「插件存在性」**之后**是必须的（先按名字取行才知道 owner），而 403 与 404 的
 * 差异本身不构成枚举口子：包名是**公开**信息（packument 就摆在 `/registry/:name`），
 * 「这个包存在吗」不是秘密，「谁能看它的统计」才是。
 *
 * M‑g：`404` 同时覆盖「不存在」与「不可见」（不泄露包名是否存在过，与 M‑h/M‑i 同一口径）。
 *
 * M‑d：只有 `401`（无/坏 token）与 `400`（`?status=` 非枚举值）。它**没有** 403/404 分支 ——
 * 查询条件里只有 `actor.userId` 一个 owner，不存在「别人的插件」这种可枚举形态。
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
  /** 对象存储（M‑g 的 `readme` 原文 + 图标读面；与上传/头像**同一个实例**）。 */
  readonly storage: ObjectStorage
  /** 对外基址（M‑g 的 `iconUrl` 由它拼；不读请求头，与 `avatarUrl()` 同一口径）。 */
  readonly webBaseUrl: string
  /**
   * 令牌服务（S‑a 自己挂 `createBearerGuard()` —— auth 域的 preHandler 不继承到这个封装上下文）。
   * 缺省 `undefined` ⇒ S‑a 不注册（它需要真验签，缺 tokens 注册出来也只会恒 401）；
   * M‑f / M‑e / M‑g / M‑j 都是公开面，不受影响。
   */
  readonly tokens?: TokenService | undefined
  /** IP 哈希盐（F‑12c；M‑j 的 `ip_hash` 走 HMAC，库里没有明文 IP）。缺省空串。 */
  readonly ipHashSalt?: string | undefined
}

/** 图标扩展名 ⇒ MIME（与 `upload.ts` 的 `ICON_MIME` 同一白名单；**没有 svg**）。 */
const ICON_MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
}

/** 图标缓存口径：键随版本不可变（版本不可重传）⇒ 同 URL 内容恒定。 */
const ICON_CACHE_CONTROL = 'public, max-age=31536000, immutable'

/** 单段的百分号解码（非法转义**原样保留**，不抛 —— 畸形 URL 应当 404 而不是 500）。 */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/**
 * `GET /market/plugins/*` 的包名还原（与 `http/registry.ts` 的 `parseRegistryPath` 同一手法）。
 *
 * 先按字面 `/` 切、再逐段解码：`@scope/pkg` 与 `pkg` 都得到「库里的那一个名字」。
 * 捕获为空串 ⇒ `null`（路由折 404；不把空名字送进 zod 换一个 400 —— 资产类 URL
 * 的「不存在」应当是 404）。
 */
function pluginNameOf(request: FastifyRequest): string | null {
  const params = request.params as Record<string, string | undefined>
  const raw = params['*'] ?? ''
  const name = raw
    .split('/')
    .filter((segment) => segment !== '')
    .map(decodeSegment)
    .join('/')
  return name === '' ? null : name
}

/** 从对象键取 MIME（未知扩展名 ⇒ `null`，路由折 404 而不是猜一个类型）。 */
function iconMimeFromKey(key: string): string | null {
  const dotIndex = key.lastIndexOf('.')
  if (dotIndex < 0) return null
  return ICON_MIME_BY_EXT[key.slice(dotIndex + 1).toLowerCase()] ?? null
}

/** 装市场域路由（Fastify 插件形态：**导出、不自己挂 app**）。 */
export async function registerMarketRoutes(
  app: FastifyInstance,
  options: MarketRouteOptions,
): Promise<void> {
  const { db, rateLimiter, storage, webBaseUrl } = options
  const ipHashSalt = options.ipHashSalt ?? ''

  /**
   * 公开读面的统一入口：按 IP 记 `search` 桶。
   *
   * 限流在 handler 里计数（与 `avatar-static` 同形）：超限时 `enforceRateLimit()` 抛 `429`，
   * 一次 DB 查询 / 一个字节的对象读都不会发生。
   */
  const publicRead = (request: FastifyRequest, reply: FastifyReply): void => {
    enforceRateLimit(reply, rateLimiter, { bucket: 'search', keys: { ip: clientIpOf(request) } })
  }

  /**
   * M‑f `GET /market/categories`（MK‑7）。
   *
   * 公开端点：**不挂** bearer 守卫、不读 actor（`authorization` / `cookie` 一律忽略）。
   */
  app.get('/market/categories', async (request, reply) => {
    publicRead(request, reply)
    return listCategoriesWithCounts(db)
  })

  /**
   * M‑e `GET /market/search`（MK‑6）。
   *
   * 入参过契约 `marketSearchQuerySchema`（`limit≤50` / `offset≥0` / `sort` 枚举 / 分类枚举），
   * 出参在域模块里过 `marketSearchResponseSchema`（服务端**出参**也 parse，见 `search.ts` ①）。
   * 非法入参 ⇒ `400` 统一信封（`validateQuery` 的 `apiErrors.validationFailed`），不是 500。
   */
  app.get('/market/search', async (request, reply) => {
    publicRead(request, reply)
    const query = validateQuery(request, marketSearchQuerySchema)
    return searchMarketPlugins(db, query)
  })

  /**
   * M‑g `GET /market/plugins/*`（详情；`/*` 是为了装下 `@scope/pkg`，见 `pluginNameOf()`）。
   *
   * 「不存在」与「不可见」折成同一个 `404`（不泄露包名是否存在过，与 M‑h/M‑i 同一口径）。
   * 出参在域模块里过契约 `marketPluginDetailSchema`。
   */
  app.get('/market/plugins/*', async (request, reply) => {
    publicRead(request, reply)
    const name = pluginNameOf(request)
    if (name === null) throw apiErrors.notFound('插件不存在')
    // `:name` 单段路由**装不下** npm scope 包名（`@scope/pkg` 里有 `/`）：
    // `GET /market/plugins/@scope/pkg` 在单段路由下会被切成两段，于是库里明明有这条记录，
    // 端点却一路 404（实测：用例里所有 `@corum-test/…` 的详情都 404）。
    // 与 `http/registry.ts` 的 packument 路由同一形态：`/*` 捕获 + 逐段解码后拼回包名。
    const { name: validated } = parseInput(pluginNameParamSchema, { name }, 'params')
    const detail = await loadPluginDetail(db, validated, { storage, webBaseUrl })
    if (detail === null) throw apiErrors.notFound('插件不存在')
    return detail
  })

  /**
   * M‑g 的图标读面（`iconUrl` 的落地；见文件头「图标读面为什么在这里」）。
   *
   * 与 M‑g 同一限流桶（都是公开读面），且**先查可见性再读对象**：不可见插件连键都拿不到。
   */
  app.get('/market/icons/:pluginId', async (request, reply) => {
    publicRead(request, reply)
    const { pluginId } = validateParams(request, pluginIconParamSchema)
    const key = await findPluginIconKey(db, pluginId)
    if (key === null) throw apiErrors.notFound('插件图标不存在')
    const mime = iconMimeFromKey(key)
    if (mime === null) throw apiErrors.notFound('插件图标不存在')

    let body: Buffer
    try {
      const result = await storage.get(key)
      body = result.body
    } catch (error) {
      // 缺对象是正常分支（历史版本没带 icon）；非法键同样按 404 对外
      if (error instanceof StorageObjectNotFoundError) throw apiErrors.notFound('插件图标不存在')
      if (error instanceof StorageKeyError) throw apiErrors.notFound('插件图标不存在')
      throw error
    }

    return reply
      .header('content-type', mime)
      .header('content-length', String(body.byteLength))
      .header('cache-control', ICON_CACHE_CONTROL)
      .header('x-content-type-options', 'nosniff')
      .send(body)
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

  // 没有 tokens 就只挂得出公开面（S‑a 需要真验签，缺它注册出来也只会恒 401）
  const tokens = options.tokens
  if (tokens === undefined) return

  const bearerGuard = createBearerGuard(tokens)

  /**
   * Bearer 面的限流闸门（`auth` 桶：ip + account）。必须排在 `bearerGuard` **之后** ——
   * 该桶声明了 `account` 维，而 account 就是 `actor.userId`。S‑a / M‑d 共用这一份。
   */
  const authRateLimitGuard = async (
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
   * M‑d `GET /plugins/mine`（「我的发布」）。
   *
   * Bearer，**只看自己**：`ownerUserId` 直接取 `actor.userId`，路由与查询都**没有**「按别人
   * 的 id 查」的入口（不接受 `?owner=` 之类的入参）⇒ owner 隔离是结构性的，不靠一次 if。
   *
   * `?status=` 按**版本**审核态过滤（`myPluginsQuerySchema`；返回含该态版本的插件，见
   * `mine.ts` 的模块注释），非法值 ⇒ `400` 统一信封。出参是裸数组
   * （api.md M‑d：与 A‑g / B‑d 同形态），已在 `listMyPlugins()` 里过契约。
   *
   * 它是桌面 DT‑10「我的发布」与 MK‑14⑤（驳回理由**原文**可见）的 P0 数据源：
   * `versions[].rejectReason` 就是 `plugin_versions.reject_reason` 的原文。
   */
  app.get(
    '/plugins/mine',
    { preHandler: [bearerGuard, authRateLimitGuard] as preHandlerHookHandler[] },
    async (request) => {
      const actor = requireBearerActor(request)
      const query = validateQuery(request, myPluginsQuerySchema)
      return listMyPlugins(db, {
        ownerUserId: actor.userId,
        ...(query.status === undefined ? {} : { status: query.status }),
      })
    },
  )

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
    { preHandler: [bearerGuard, authRateLimitGuard] as preHandlerHookHandler[] },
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