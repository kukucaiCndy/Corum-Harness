import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import type { CorumCloudDb } from '../db/client.js'
import { buildPackument, findPublicTarball, type PublicTarball } from '../domains/market/registry.js'
import { recordTarballDownload } from '../domains/stats/events.js'
import { clientIpOf, enforceRateLimit, type RateLimiter } from './rate-limit.js'
import { rewritePackumentForSelf, type UpstreamRegistry } from './registry-upstream.js'
import { readWildcardSegment } from './validate.js'
import {
  normalizeByteRange,
  StorageObjectNotFoundError,
  type ObjectStorage,
} from '../storage/index.js'

/**
 * npm 兼容 registry 子集的 **wire 层**（MK‑5：M‑h packument + M‑i tarball）。
 *
 * 事实源：`reference/api.md` §5.4（M‑h / M‑i）、`steps/step-04-market-core.md` MK‑5 ①–⑦。
 * 判据全在 `domains/market/registry.ts`（packument 形状 / 可见性 / 文件名反解）与
 * `storage/index.ts`（`Range` 语义的唯一实现 `normalizeByteRange()`）；本文件只负责
 * **URL 形态、HTTP 头、状态码、限流**四件事。
 *
 * ## ① 为什么是通配符 `/*` 而不是 `/:name`
 *
 * npm 的包名可以含 `/`（scope：`@scope/pkg`）。Fastify 的路径参数 `:name` **匹配不了**
 * 含 `/` 的路径（它只匹配一个 path 段）⇒ `GET /registry/@scope/pkg` 会 404。
 * 于是这里注册 `'/*'` 拿到整段原始路径，再自己切分（`parseRegistryPath()`）。
 *
 * 两种客户端形态都必须支持，且**同一个包名**：
 *   · `/registry/@scope/pkg`             —— 字面斜杠（npm 对 scope 包默认发这个）
 *   · `/registry/@scope%2fpkg`           —— 百分号编码的斜杠（`%2F` 大小写都吃）
 * 切分口径：**先按字面 `/` 切段，再逐段 `decodeURIComponent`**。于是编码形态切完仍是一段，
 * 解码后得到 `@scope/pkg`；字面形态切完是两段，拼回去还是 `@scope/pkg`。反过来（先解码
 * 再切）会把编码形态错误地切成两段，两者就不再等价了。
 *
 * ## ② 错误形状：**npm 兼容** `{"error":"not_found"}`（MK‑5⑥），不是 BE‑4 信封
 *
 * 这是本文件**故意**偏离 `src/http/errors.ts` 的统一信封（`{error:{code,message,details}}`）
 * 的唯一一处，理由是**协议由客户端定**：
 *   · registry 面的消费者是 npm / pnpm / yarn，它们按 npm registry 的线上形态解析错误
 *     （`{"error":"not_found"}`），并对 404 有专门分支（「这个版本的依赖不存在」→ 换版本/
 *     报 `404 Not Found - GET …`）。套上信封后 `error` 是个对象，客户端的 `error === 'not_found'`
 *     判定失败，错误被降级成一条无法理解的 404；
 *   · 这也不是「我方契约」的一部分：M‑h/M‑i 面向的是 npm 协议，不是桌面端的 `/api/v1` 面
 *     （`corum-cloud-contract` 的 schema 不覆盖 registry —— 见 `reference/api.md` 对 M‑h 的
 *     「出参」列，写的是 npm packument 形态本身）。
 * 因此 registry 面的**所有**错误响应都用手写的 npm 形状（`npmError()`），并**不抛**
 * `ApiError`（抛出去就会被 `installErrorHandling` 折成信封）。**其它端点一概沿用信封**，
 * 团队内不要把这条当先例 —— 它只为第三方客户端协议让路。
 *
 * ## ③ 限流：packument 走 `search` 桶、tarball 走 `download` 桶（都按 IP）
 *
 * api.md 对 M‑h 写的是「公开（registry 桶）」，但**桶清单是 12 个且是线上判据**
 * （桶名出现在 `429` 的 `details.bucket` 上，见 `http/rate-limit.ts` 的文件头）—— 为
 * registry 新开第 13 个桶等于改契约。取现有归属：packument 是**公开元数据读面**（与
 * `/market/categories`、`/avatars/*`、M‑e 同一个 `search` 桶天花板），tarball 是**下载**
 * （M‑i 明写 `download` 桶）。限流器是 `app.auth.rateLimiter` 那**一个**实例（SEC‑1①：
 * 桶之间独立、端点之间共享），不新建。
 *
 * ## ④ `Range`（MK‑5⑦）：单区间 + 越界 416，**绝不崩**
 *
 * 语义只有一份实现：`normalizeByteRange()`（`storage/index.ts`，local 与 s3 两驱动共用）。
 * 本文件只做「HTTP `Range` 头 → 闭区间」的解析，然后**照它的结论分派**：
 *   · 非 `bytes=` 单位 / 多区间（`bytes=0-1,5-9`）/ 语法不合法 ⇒ **忽略**该头，回 200 整包
 *     （RFC 9110：不认识的 range 单位必须忽略；multipart/byteranges 我们没实现，也不该
 *     假装实现 —— 回整包是合法的降级）；
 *   · 起点越界（`start > size-1`）、`end < start`、对象为 0 字节 ⇒ **416** +
 *     `Content-Range: bytes *／<size>`（npm/pnpm 的重试逻辑按这个头修正自己的区间）；
 *   · 其余 ⇒ **206** + `Content-Range: bytes <start>-<end>/<size>` + 精确 `Content-Length`。
 * `Content-Length` 必须自己算：流式响应 Fastify 无从得知长度，而少了它客户端会一直等
 * 「还没结束」（`pnpm add` 的表现是挂住而不是报错，最难查）。
 *
 * ## ⑤ `Content-Type` 恒为 `application/octet-stream`（MK‑5② 的判据之一）
 *
 * 不是 `application/gzip`：npm 客户端不看这个头（它按 `dist.integrity` 校验字节），而
 * `octet-stream` 是最不会诱导中间层（CDN/反代）对 gzip 二次编码的选择。
 *
 * ## ⑥ M‑i 成功路径落 `download_events(kind='tarball')`（MK‑8 ①）
 *
 * 判据在 `domains/stats/events.ts`（唯一的写入口，含 `ip_hash` 的 HMAC 口径）；本文件只决定
 * **在哪一刻记一次**：三道判据（版本可见 / 对象存在 / `Range` 可满足）都过了、真正取流之前。
 * 404 与 416 **不计数** —— 它们不是「下载」；而「取流时对象被删」的竞态会留下一条事件，
 * 这是遥测级的近似（`downloads` 的语义是「被服务的请求次数」，客户端是否写盘我们观测不到）。
 * 写失败只记一条 warn：遥测失败绝不能把一次合法下载变成 500。
 *
 * ## ⑦ 本地未命中 ⇒ **透传上游**（MK‑UP；Step 7/8 转来的缺口）
 *
 * 背景：桌面侧把 `pnpm add` 指向本源 registry 后，profile 里带着 marketplace 依赖时
 * `pnpm remove/update` 会因为「本源 registry 里没有那个上游包」而整体失败
 * （`steps/step-07-desktop-market.md:68,109` ⇒ `step-08:77` 转 Step 9）。
 *
 * 本文件只做**分派**，全部判据在 `http/registry-upstream.ts`（读面保留名 / 形状准入 /
 * `dist.tarball` 重写 / 缓存 TTL / 失败姿态）。这里的三条接线纪律：
 *  · **本地命中绝不回源**（判据⑤）：先查本地，命中就直接返回 —— 「审核 approve 后本源包
 *    立刻可见」由此成立，不需要任何缓存失效逻辑；
 *  · 上游命中**不**落 `download_events`（判据⑦）：那张表记的是「本源被服务的次数」，
 *    只有本地分支调 `recordTarballDownload()`；
 *  · 限流**沿用现两桶**（判据⑧）：packument 记 `search`、tarball 记 `download`，
 *    不新开第 13 个桶（桶名是出现在 `429.details.bucket` 上的线上契约）。
 *
 * 失败姿态：上游 404 ⇒ npm 的 `not_found`（与本地未命中同形）；上游不可达/5xx ⇒ **503**
 * （`upstream_unavailable`）—— 折成 404 会被 pnpm 缓存成「这个包不存在」，而真因是
 * 「上游此刻不可达」，两者的客户端行动建议相反。
 *
 * @module src/http/registry
 */

export interface RegistryRouteOptions {
  /** 业务 DB 句柄（`buildApp` 的同一个实例，**不要**再建池）。 */
  readonly db: CorumCloudDb
  /** 对象存储（local / s3 同一接口；`getStream` 已支持 `Range`）。 */
  readonly storage: ObjectStorage
  /** 分桶限流器：**必须**是 `app.auth.rateLimiter` 那一个实例。 */
  readonly rateLimiter: RateLimiter
  /** 对外基址（`packument.dist.tarball` 的绝对 URL 由它拼出，不读请求头）。 */
  readonly webBaseUrl: string
  /**
   * IP 哈希盐（F‑12c；`config.ipHashSalt` 是唯一来源）。
   *
   * 只用于 MK‑8 ① 的 `download_events.ip_hash = HMAC-SHA256(key=salt, msg=ip)`。缺省空串
   * ⇒ 仍然落**哈希**（不是明文），但与别的部署不可比；生产由 `config.ts` 强制 ≥32 字符。
   */
  readonly ipHashSalt?: string | undefined
  /**
   * npm 上游透传客户端（MK‑UP；`http/registry-upstream.ts`）。
   *
   * `null` / 缺省 ⇒ **纯本地读**（未命中即 404，与加 uplink 之前逐字一致）。装配口径：
   * `config.upstream` → `createUpstreamRegistry()`，由 `app.ts` 注入**一个**进程级实例
   * （缓存挂在它身上）。
   */
  readonly upstream?: UpstreamRegistry | null | undefined
}

/** registry 面的 npm 兼容错误体（见文件头②）。 */
interface NpmErrorBody {
  readonly error: string
}

/** `Range` 头的解析结论（解析 ≠ 语义；语义归 `normalizeByteRange()`，见文件头④）。 */
export type ByteRangeRequest =
  /** 忽略该头 ⇒ 200 整包。 */
  | { readonly kind: 'ignore' }
  /** 无法满足 ⇒ 416。 */
  | { readonly kind: 'unsatisfiable' }
  /** 闭区间（已按对象大小夹过；`end` 缺省 = 到末尾）。 */
  | { readonly kind: 'range'; readonly start: number; readonly end: number }

/**
 * 解析 HTTP `Range` 头（**只解析，不判语义**）。
 *
 * @param header `request.headers.range` 原值
 * @param size 对象真实字节数（调用方必须先 `head()` —— 否则后缀区间 `bytes=-500` 无从换算）
 */
export function parseRangeHeader(header: string | undefined, size: number): ByteRangeRequest {
  if (header === undefined) return { kind: 'ignore' }
  const unit = /^\s*bytes\s*=\s*(.+)$/i.exec(header)
  if (unit === null) return { kind: 'ignore' }

  const spec = (unit[1] ?? '').trim()
  // 多区间（`bytes=0-1,5-9`）需要 multipart/byteranges 响应体；我们不实现 ⇒ 忽略头（回整包）
  if (spec.includes(',')) return { kind: 'ignore' }

  const parsed = /^(\d*)-(\d*)$/.exec(spec)
  if (parsed === null) return { kind: 'ignore' }
  const rawStart = parsed[1] ?? ''
  const rawEnd = parsed[2] ?? ''
  if (rawStart === '' && rawEnd === '') return { kind: 'ignore' }

  const lastByte = size - 1
  if (size === 0) return { kind: 'unsatisfiable' }

  if (rawStart === '') {
    // 后缀区间 `bytes=-N`：最后 N 字节（N 超过对象大小 ⇒ 整包，RFC 9110 §14.1.2）
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' }
    return { kind: 'range', start: Math.max(0, size - suffix), end: lastByte }
  }

  const start = Number(rawStart)
  if (!Number.isSafeInteger(start)) return { kind: 'ignore' }
  if (start > lastByte) return { kind: 'unsatisfiable' }

  if (rawEnd === '') return { kind: 'range', start, end: lastByte }
  const end = Number(rawEnd)
  if (!Number.isSafeInteger(end)) return { kind: 'ignore' }
  if (end < start) return { kind: 'unsatisfiable' }
  return { kind: 'range', start, end: Math.min(end, lastByte) }
}

/** registry 面的错误响应（npm 形状；见文件头②）。 */
function npmError(reply: FastifyReply, status: number, code: string): FastifyReply {
  const body: NpmErrorBody = { error: code }
  return reply.code(status).type('application/json').send(body)
}

/** 未上架 / 版本不存在 / 非 approved —— **统一**是 npm 的 `not_found`（不泄漏是哪种）。 */
function notFound(reply: FastifyReply): FastifyReply {
  return npmError(reply, 404, 'not_found')
}

/** 一个 registry 请求的解析结果。 */
type RegistryPath =
  | { readonly kind: 'packument'; readonly name: string }
  | { readonly kind: 'tarball'; readonly name: string; readonly fileName: string }
  | { readonly kind: 'unknown' }

/** 单段的百分号解码（非法转义**原样保留**，不抛 —— 畸形 URL 应当 404 而不是 500）。 */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/**
 * 把 `/*` 通配符捕获到的原始路径切成「packument」或「tarball」两种诉求。
 *
 * 切分规则见文件头①：先按字面 `/` 切、再逐段解码。tarball 的判据是
 * 「有 `/-/` 分隔段，且末段是 `.tgz`」—— `-` 不是合法包名段（npm 包名不允许以 `-` 起头，
 * 且 `/-/` 是 registry 的保留分隔符），所以不会与包名混淆。
 */
export function parseRegistryPath(rawWildcard: string): RegistryPath {
  const segments = rawWildcard
    .split('/')
    .filter((segment) => segment !== '')
    .map(decodeSegment)
  if (segments.length === 0) return { kind: 'unknown' }

  const last = segments[segments.length - 1] ?? ''
  const separator = segments[segments.length - 2]
  if (segments.length >= 3 && separator === '-' && last.endsWith('.tgz')) {
    const name = segments.slice(0, -2).join('/')
    return name === '' ? { kind: 'unknown' } : { kind: 'tarball', name, fileName: last }
  }
  return { kind: 'packument', name: segments.join('/') }
}

/** 取 `/*` 的捕获值（Fastify 把它放在 params 的 `*` 键上；读点收在 `validate.ts`）。 */
function wildcardOf(request: FastifyRequest): string {
  return readWildcardSegment(request) ?? ''
}

/** 装 registry 路由（Fastify 插件形态：**导出、不自己挂 app**）。 */
export async function registerRegistryRoutes(
  app: FastifyInstance,
  options: RegistryRouteOptions,
): Promise<void> {
  const { db, storage, rateLimiter, webBaseUrl } = options
  const ipHashSalt = options.ipHashSalt ?? ''
  const upstream = options.upstream ?? null

  app.get('/*', async (request, reply) => {
    const target = parseRegistryPath(wildcardOf(request))
    if (target.kind === 'unknown') return notFound(reply)

    if (target.kind === 'packument') {
      // M‑h：公开元数据读面 ⇒ `search` 桶（理由见文件头③）。超限在查库之前就 429。
      enforceRateLimit(reply, rateLimiter, {
        bucket: 'search',
        keys: { ip: clientIpOf(request) },
      })
      // **本地优先且绝不回源**（MK‑UP 判据⑤）：本地命中就直接返回本源的 packument，
      // 连上游缓存都不看 —— 于是「审核 approve 后本源包立刻可见」不依赖任何缓存失效逻辑。
      const packument = await buildPackument(db, target.name, { webBaseUrl })
      if (packument !== null) return packument
      return proxyPackument(request, reply, target.name)
    }

    // M‑i：tarball 下载 ⇒ `download` 桶（按 IP）
    enforceRateLimit(reply, rateLimiter, {
      bucket: 'download',
      keys: { ip: clientIpOf(request) },
    })
    // **本地优先**（同上）：本地有可下载的版本就绝不问上游。上游分支**不**落
    // `download_events`（MK‑UP 判据⑦：那张表记的是「本源被服务的次数」）。
    const found = await findPublicTarball(db, target.name, target.fileName)
    if (found !== null) return sendTarball(request, reply, { storage, found })
    return sendUpstreamTarball(request, reply, target.name, target.fileName)
  })

  /**
   * packument 的上游分支（MK‑UP 判据①：回包 + 缓存 + `dist.tarball` 重写指回本源）。
   *
   * 三种结论分开（`http/registry-upstream.ts` 文件头⑦）：`miss` ⇒ npm 的 404；
   * `error` ⇒ **503**（不能折成 404 —— 那会被 pnpm 缓存成「这个包不存在」，
   * 而真实情况是「上游此刻不可达」，两者的行动建议相反）。
   */
  async function proxyPackument(
    request: FastifyRequest,
    reply: FastifyReply,
    name: string,
  ): Promise<FastifyReply | Record<string, unknown>> {
    if (upstream === null) return notFound(reply)

    const result = await upstream.fetchPackument(name)
    if (result.kind === 'miss') return notFound(reply)
    if (result.kind === 'error') {
      request.log.warn(
        { name, reason: result.reason },
        'registry uplink: 上游 packument 获取失败（503，不折成 404）',
      )
      return npmError(reply, 503, 'upstream_unavailable')
    }

    // 只改 `dist.tarball`（判据①），`time` 等字段原样透传（判据⑥：年龄策略在客户端侧）
    return rewritePackumentForSelf(result.packument, name, webBaseUrl)
  }

  /**
   * tarball 的上游分支（MK‑UP 判据②：按重写后的 URL 从上游取流透传，`Range` 透传）。
   *
   * 文件名用的是**上游那一个**（`pkg-1.0.0-beta.1.tgz` 形态也在内），所以
   * `{UPSTREAM}/<name>/-/<fileName>` 就是重写前那个地址 —— 反解是纯函数，不需要任何缓存
   * （理由见 `http/registry-upstream.ts` 文件头③）。
   */
  async function sendUpstreamTarball(
    request: FastifyRequest,
    reply: FastifyReply,
    name: string,
    fileName: string,
  ): Promise<FastifyReply> {
    if (upstream === null) return notFound(reply)

    const rangeHeader = request.headers.range
    const result = await upstream.fetchTarball(
      name,
      fileName,
      typeof rangeHeader === 'string' && rangeHeader !== '' ? rangeHeader : undefined,
    )

    switch (result.kind) {
      case 'miss':
        return notFound(reply)
      case 'range_not_satisfiable':
        // 上游对区间回 416 ⇒ 原样透传（客户端按 `content-range` 修正自己的区间）
        return npmError(reply, 416, 'range_not_satisfiable')
      case 'error':
        request.log.warn(
          { name, fileName, reason: result.reason },
          'registry uplink: 上游 tarball 获取失败（503，不折成 404）',
        )
        return npmError(reply, 503, 'upstream_unavailable')
      case 'ok': {
        // `content-type` 恒为 octet-stream（与本地分支同一个口径，见文件头⑤）
        reply.header('content-type', 'application/octet-stream')
        reply.header('accept-ranges', 'bytes')
        if (result.contentLength !== null) reply.header('content-length', result.contentLength)
        if (result.contentRange !== null) reply.header('content-range', result.contentRange)
        return reply.code(result.status).send(result.body)
      }
    }
  }

  /**
   * 流式回包（M‑i）。
   *
   * 顺序：定位版本（可见性判据已在域层做过）⇒ `head()` 拿真实大小（`Range`/`Content-Length`
   * 的**唯一**依据）⇒ 解析 `Range` ⇒ 用 `normalizeByteRange()` 得出结论 ⇒ 取流 + 写头。
   * 任何一步「没有这个对象」都折成 npm 的 404（DB 有行、对象缺失 = 数据不一致，但对客户端
   * 而言仍然是「这个包不存在」；服务端留一条 warn 便于排查）。
   */
  async function sendTarball(
    request: FastifyRequest,
    reply: FastifyReply,
    input: { storage: ObjectStorage; found: PublicTarball | null },
  ): Promise<FastifyReply> {
    const { found } = input
    if (found === null) return notFound(reply)

    const metadata = await storage.head(found.tarballKey)
    if (metadata === null) {
      request.log.warn(
        { tarballKey: found.tarballKey, name: found.name, version: found.version },
        'registry: 版本行存在但对象存储里没有 tarball（数据不一致）',
      )
      return notFound(reply)
    }

    const size = metadata.size
    reply.header('content-type', 'application/octet-stream')
    reply.header('accept-ranges', 'bytes')

    const parsed = parseRangeHeader(request.headers.range, size)
    if (parsed.kind === 'unsatisfiable') {
      reply.header('content-range', `bytes */${size}`)
      return npmError(reply, 416, 'range_not_satisfiable')
    }

    // 语义只认 normalizeByteRange() 的结论（与两个存储驱动同一实现，见文件头④）
    const plan = normalizeByteRange(
      size,
      parsed.kind === 'range' ? { start: parsed.start, end: parsed.end } : undefined,
    )
    if (plan.kind === 'empty') {
      reply.header('content-range', `bytes */${size}`)
      return npmError(reply, 416, 'range_not_satisfiable')
    }

    // MK‑8 ①：这次 tarball 真的要被发出去了 ⇒ 落一条 `kind='tarball'` 事件。
    //
    // 位置：在「版本可见 + 对象存在 + Range 可满足」三道判据都通过之后、真正取流之前。
    //   · 放在这里而不是最前面：404 / 416 不该计数（那是「没下载到」）；
    //   · 取流之后记不现实（流式回包已经 `send` 出去了），因此「取流时对象被删」这种竞态
    //     会留下一条事件 —— 这是**遥测级**的近似（S‑a 的数字含义是「被服务的请求次数」，
    //     不是「客户端成功写盘次数」，客户端写盘我们本来就观测不到）。
    //   · `recordTarballDownload()` 内部**不抛**是本函数的前提，故这里只兜它自己的意外
    //     （写失败绝不能把一次合法下载变成 500）。
    try {
      await recordTarballDownload(db, {
        name: found.name,
        version: found.version,
        ip: clientIpOf(request),
        ipHashSalt,
      })
    } catch (error) {
      request.log.warn(
        {
          name: found.name,
          version: found.version,
          err: error instanceof Error ? error.message : String(error),
        },
        'registry: download_events 写入失败（本次下载继续，不因遥测失败变成 500）',
      )
    }

    try {
      if (plan.kind === 'whole') {
        reply.header('content-length', String(size))
        const stream = await storage.getStream(found.tarballKey)
        return reply.code(200).send(stream.body)
      }

      reply.header('content-range', `bytes ${plan.start}-${plan.end}/${size}`)
      reply.header('content-length', String(plan.end - plan.start + 1))
      const stream = await storage.getStream(found.tarballKey, {
        range: { start: plan.start, end: plan.end },
      })
      return reply.code(206).send(stream.body)
    } catch (error) {
      // 竞态：head 之后对象被删（or 驱动器瞬时报缺）⇒ 与「版本不存在」同一个 404 语义
      if (error instanceof StorageObjectNotFoundError) return notFound(reply)
      throw error
    }
  }
}