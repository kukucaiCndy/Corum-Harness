import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { marketSearchQuerySchema, pluginNameParamSchema } from '@corum/corum-cloud-contract'

import type { CorumCloudDb } from '../../db/client.js'
import { apiErrors } from '../../http/errors.js'
import { clientIpOf, enforceRateLimit, type RateLimiter } from '../../http/rate-limit.js'
import { parseInput, validateParams, validateQuery } from '../../http/validate.js'
import {
  StorageKeyError,
  StorageObjectNotFoundError,
  type ObjectStorage,
} from '../../storage/index.js'
import { listCategoriesWithCounts } from './categories.js'
import {
  findPluginIconKey,
  loadPluginDetail,
  pluginIconParamSchema,
  searchMarketPlugins,
} from './search.js'

/**
 * 市场域路由装配点（**公开读面**：M‑f 分类 / M‑e 检索 / M‑g 详情 + 图标）。
 *
 * 事实源：`reference/api.md` §5.4（M‑a ~ M‑j）。本文件只做 **wire 层**（限流 / 前缀 /
 * 入参校验 / 返回），一切判定都在域模块里（`categories.ts` / `search.ts`）——
 * 「路由层不许有自己的业务判据」是 Step 4 的分工线，否则同一判据会在两处各写一份。
 *
 * ## 接线（`src/app.ts` 一行）
 *
 * ```ts
 * void app.register(registerMarketRoutes, { prefix: CLOUD_API_PREFIX, db, storage, webBaseUrl, rateLimiter: auth.rateLimiter })
 * ```
 *
 * 前缀由**调用方**给（与 `registerAuthRoutes` / `registerProfileRoutes` 同形）：本插件只在
 * `CLOUD_API_PREFIX` 下声明相对路径，`app.register(…, { prefix })` 负责拼。
 *
 * ## 限流桶：`search`（按 IP），**不新开桶**
 *
 * api.md 的统一约定写明「**公开** = 无鉴权（但受限流桶约束）」；M‑e/M‑f/M‑g 的鉴权列只写
 * 「公开」，没有点名桶 —— 于是按「公开读面」的既有归属处理：`search` 桶（`120/1min`，按 IP）。
 * 先例是同为公开读面的 `/avatars/*`（`domains/profile/avatar-static.ts` 选项注释里的同一段
 * 理由），M‑e/M‑f/M‑g + 图标读面都在这一桶。**加新桶等于改契约**（桶名出现在 `429` 的
 * `details.bucket` 上），所以宁可共用 `search`，让「公开读面」有一个可解释的统一天花板。
 *
 * 不按账户计：这几条路由匿名可达，没有账户可计 —— `ip` 是这个桶唯一能给的那把锁
 * （`RateLimitKeys` 里 `account` 是可选维；声明了却没给会 `RateLimitKeysError`，但 `search`
 * 桶的 `dimensions` 只有 `ip`）。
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
 */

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
}