import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { apiErrors } from '../../http/errors.js'
import { clientIpOf, enforceRateLimit, type RateLimiter } from '../../http/rate-limit.js'
import {
  assertObjectKey,
  StorageKeyError,
  StorageObjectNotFoundError,
  type ObjectStorage,
} from '../../storage/index.js'
import { AVATAR_OBJECT_PREFIX, AVATAR_STATIC_PREFIX } from './avatar.js'

/**
 * 头像的**静态读面**（PROF‑2④ 的落地：`avatarUrl` 由服务自身提供，不依赖 S3 预签名）。
 *
 * ## 为什么读的是 `ObjectStorage` 而不是本地盘的某个目录
 *
 * `avatarUrlForKey()` 产出的键是**驱动中立**的（`avatars/<userId>/<sha256>.<ext>`）：
 * 同一套键在 `local` 驱动下落盘、在 `s3` 驱动下落桶。如果这里直接 `createReadStream` 拼
 * 本地路径，S3 部署下这条路由就是死的（`avatarUrl` 404，而上传接口仍然 200 —— 那种
 * 「一半能用」比整块不可用更难查）。所以这里只调 `storage.get(key)`：**两个驱动同形**。
 *
 * 头像 ≤2MiB（`AVATAR_MAX_BYTES`），用 `get()` 直读 Buffer 而不是 `getStream()`：
 * 流式对大对象才有意义，而一个 2MiB 的 Buffer 比「流 + 错误在流中途才冒出来」更好判错。
 *
 * ## 安全性：键只来自 URL，且必须是 `avatars/` 下的合法键
 *
 * - `assertObjectKey()` 是**唯一**的键校验点（绝对路径、盘符、`..` 段、反斜杠、NUL、
 *   win32 非法字符一律拒）⇒ 目录穿越在键这一层就没法成立；
 * - 前缀必须是 `avatars/`：这条路由**不**能变成「读任意对象」的通用出口（插件 tarball、
 *   README 等对象不该由此暴露）；
 * - `X-Content-Type-Options: nosniff` + 只按**扩展名**给三个图片 MIME：扩展名由我们自己的
 *   `sniffImageType()` 判定后写入键（内容寻址），所以它可信；给 `text/html` 之类的类型
 *   会让一张「改名成 .png 的 HTML」在同源下变成脚本面。
 *
 * ## 缓存
 *
 * 键里含内容的 SHA‑256 ⇒ 同一个 URL 的内容**永不变化**，可以 `immutable` 长缓存。
 * 换头像只会换键（旧键被 `avatar.ts` 删掉），于是「页面缓存住旧头像」不成立。
 *
 * @module src/domains/profile/avatar-static
 */

/** 扩展名 ⇒ MIME（**只认这三种**：`avatar.ts` 的白名单就是这三个）。 */
const AVATAR_MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
}

/** 内容寻址 ⇒ 同一个键的内容不可变，长缓存安全（一年）。 */
export const AVATAR_CACHE_CONTROL = 'public, max-age=31536000, immutable'

export interface AvatarStaticRouteOptions {
  /** 对象存储（与 `POST /me/avatar` 用的是**同一个实例**，见 `app.ts`）。 */
  storage: ObjectStorage
  /**
   * 分桶限流器（**`search` 桶，只按 IP 计**）。
   *
   * 为什么要给一条「静态图片」路由限流：这条路由是**匿名可达**的（`<img src>` 直接命中，
   * 没有 Bearer、没有会话），而且每次命中都是一次对象存储读。它按 api.md 的公开读面口径
   * 归到 `search`（公开、成本低、但要有天花板）——**不新开桶**：新桶名是线上判据
   * （`429` 的 `details.bucket`），加桶等于改契约。
   *
   * 不按账户计：读面匿名，没有账户可计；`ip` 是这个桶唯一能给的那把锁。
   */
  rateLimiter: RateLimiter
}

/**
 * URL 尾段 ⇒ 对象键（**纯函数**，可单测）。
 *
 * 输入是 `/avatars/<userId>/<sha256>.<ext>` 里 `*` 匹配到的部分（如 `<userId>/<hash>.png`），
 * 输出是存储键 `avatars/<userId>/<hash>.png`；不合法 ⇒ `null`（调用方给 404，
 * **不**给 400：对外不必区分「你拼错了键」与「没这个对象」）。
 */
export function avatarKeyFromPath(wildcard: string | undefined): string | null {
  if (typeof wildcard !== 'string') return null
  const trimmed = wildcard.trim()
  if (trimmed === '') return null
  // 挡住 `..` / 绝对路径 / 反斜杠 / 双重斜杠等形态（`assertObjectKey` 才是权威判据，
  // 这里只是把明显非法的先筛掉，避免把垃圾带进异常路径）
  if (trimmed.includes('\\') || trimmed.includes('\u0000') || trimmed.includes('//')) return null
  const segments = trimmed.split('/')
  if (segments.length !== 2) return null
  const [userId, filename] = segments
  if (userId === undefined || filename === undefined) return null
  if (userId === '' || userId === '.' || userId === '..') return null
  const dotIndex = filename.lastIndexOf('.')
  if (dotIndex <= 0) return null
  const ext = filename.slice(dotIndex + 1).toLowerCase()
  if (AVATAR_MIME_BY_EXT[ext] === undefined) return null
  try {
    return assertObjectKey(`${AVATAR_OBJECT_PREFIX}/${trimmed}`)
  } catch {
    return null
  }
}

/** 扩展名 ⇒ MIME（未知 ⇒ `null`）。 */
export function avatarMimeFromKey(key: string): string | null {
  const dotIndex = key.lastIndexOf('.')
  if (dotIndex < 0) return null
  const ext = key.slice(dotIndex + 1).toLowerCase()
  return AVATAR_MIME_BY_EXT[ext] ?? null
}

async function sendAvatar(
  request: FastifyRequest,
  reply: FastifyReply,
  storage: ObjectStorage,
): Promise<FastifyReply> {
  const params = request.params as Record<string, unknown> | undefined
  const wildcard = params === undefined ? undefined : params['*']
  const key = avatarKeyFromPath(typeof wildcard === 'string' ? wildcard : undefined)
  if (key === null) throw apiErrors.notFound('头像不存在')

  const mime = avatarMimeFromKey(key)
  if (mime === null) throw apiErrors.notFound('头像不存在')

  let body: Buffer
  try {
    const result = await storage.get(key)
    body = result.body
  } catch (error) {
    // 缺对象是正常分支（用户改了名、旧键已删）；非法键同样按 404 对外
    if (error instanceof StorageObjectNotFoundError) throw apiErrors.notFound('头像不存在')
    if (error instanceof StorageKeyError) throw apiErrors.notFound('头像不存在')
    throw error
  }

  return reply
    .header('content-type', mime)
    .header('content-length', String(body.byteLength))
    .header('cache-control', AVATAR_CACHE_CONTROL)
    .header('x-content-type-options', 'nosniff')
    .send(body)
}

/**
 * 装头像静态读面（Fastify 插件形态：**导出、不自己挂 app**）。
 *
 * ```ts
 * await app.register(registerAvatarStaticRoutes, { storage, rateLimiter })   // 根前缀，不带 /api/v1
 * ```
 *
 * 限流在**处理器里**计数（而不是 `preHandler`）：`sendAvatar()` 也是这个路由的 handler，
 * 把闸门放进同一处可以让「按 IP 计 + 拿不到对象就 404」两条判据在同一个函数里读得出来。
 * 超限时 `enforceRateLimit()` 抛 `429`，一个字节的对象存储读都不会发生。
 */
export async function registerAvatarStaticRoutes(
  app: FastifyInstance,
  options: AvatarStaticRouteOptions,
): Promise<void> {
  const { storage, rateLimiter } = options
  // 通配路由：`/avatars/*`（前缀来自 `AVATAR_STATIC_PREFIX`，与 `avatarUrlForKey()` 同源）
  app.get(`${AVATAR_STATIC_PREFIX}/*`, async (request, reply) => {
    enforceRateLimit(reply, rateLimiter, { bucket: 'search', keys: { ip: clientIpOf(request) } })
    return sendAvatar(request, reply, storage)
  })
}