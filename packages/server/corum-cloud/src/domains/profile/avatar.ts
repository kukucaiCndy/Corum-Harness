import { createHash } from 'node:crypto'

import { eq } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify'

import { AVATAR_MAX_BYTES, avatarUploadResponseSchema } from '@corum/corum-cloud-contract'

import type { CorumCloudDb } from '../../db/client.js'
import { users } from '../../db/schema.js'
import { createClock, type Clock } from '../auth/clock.js'
import { assertObjectKey, type ObjectStorage } from '../../storage/index.js'
import { apiErrors } from '../../http/errors.js'
import { clientIpOf, enforceRateLimit, type RateLimiter } from '../../http/rate-limit.js'
import { requireBearerActor } from '../../http/web-session.js'

/**
 * B‑c `POST /me/avatar`（PROF‑2）：头像上传 + 替换。
 *
 * 判据（steps/step-02 PROF‑2①–④）：
 * ① `≤2MiB` 的 `png/jpeg/webp` 上传成功并返回**可访问**的 `avatarUrl`；
 * ② 超限 ⇒ `413`，错类型 ⇒ `415`，且**不信 `Content-Type`，按 magic bytes 判**；
 * ③ 旧头像被替换（存储不无限增长）；
 * ④ dev 本地驱动下 `avatarUrl` 由服务自身静态路由提供（`src/web/avatar-static.ts`）。
 *
 * ## 为什么不引 `@fastify/multipart`
 *
 * 本单元不改 `package.json`（依赖统一由主 Agent 加），且这里只需要「一个文件部件」。
 * 于是自带一个**有界**的 `multipart/form-data` 解析器（`parseMultipart()`）：
 *  · 只认 `Buffer` 体（`parseAs: 'buffer'`），部件数上限 8、头部上限 8KiB、单体上限由
 *    `maxBytes` 卡住 ⇒ 不存在「先收进内存再判断」的放大面；
 *  · 只做我们需要的子集（不用 `Content-Transfer-Encoding`、不解析嵌套 multipart）；
 *  · 任何结构异常 ⇒ `400 multipart_invalid`，**不猜**。
 * 若后续要接大文件（插件 tarball，Step 4）再统一换成流式解析器 —— 那是另一个量级的需求。
 *
 * ## magic bytes 判定的意义
 *
 * 客户端声明的 `Content-Type` 是**不可信输入**：把 `.svg`（可含脚本）或 `.php` 改名成
 * `.png` 也是合法的 multipart。判据只看前 12 字节：
 *  · PNG  `89 50 4E 47 0D 0A 1A 0A`
 *  · JPEG `FF D8 FF`
 *  · WebP `52 49 46 46 ("RIFF") … 57 45 42 50 ("WEBP")`
 * 三者都对不上 ⇒ `415`（不是 400：请求格式合法，是**媒体类型**不在白名单）。
 */

/** 头像对象键前缀（`avatars/<userId>/<sha256>.<ext>`；S3 与本地盘同一套键，§6.6）。 */
export const AVATAR_OBJECT_PREFIX = 'avatars'

/**
 * 静态路由的**挂载**前缀（`src/domains/profile/avatar-static.ts` 取它注册 `GET /avatars/*`）。
 *
 * 注意它不是 `avatarUrlForKey()` 的拼接前缀：对象键本身就是 `avatars/<userId>/<file>`，
 * URL 由「base + 键」构成（见该函数）。两处共用 `AVATAR_OBJECT_PREFIX` 这个名字，
 * 是为了让「键从哪开始」与「路由挂在哪」不可能各自漂移。
 */
export const AVATAR_STATIC_PREFIX = '/avatars'

/** 接受的文件部件名（表单里叫 `avatar` 或 `file` 都行；不限定时取第一个带 filename 的部件）。 */
export const AVATAR_FIELD_NAMES = ['avatar', 'file'] as const

/** multipart 的协议开销上限（边界串 + 部件头）。用于把 `bodyLimit` 设在「文件上限 + 这点余量」。 */
export const MULTIPART_OVERHEAD_BYTES = 16 * 1024

/** 部件数上限（正常请求 1 个文件部件；留余量给可能出现的 `_csrf` 等普通字段）。 */
const MAX_MULTIPART_PARTS = 8

/** 单个部件头部的长度上限（防「无限长的头」把解析器拖住）。 */
const MAX_PART_HEADER_BYTES = 8 * 1024

/** 识别出的图片类别。 */
export interface ImageKind {
  mime: 'image/png' | 'image/jpeg' | 'image/webp'
  /** 落对象键用的扩展名（不含点）。 */
  ext: 'png' | 'jpg' | 'webp'
}

/**
 * 按文件头识别图片（**唯一判定点**；`Content-Type` 完全不参与）。
 *
 * 返回 `null` 表示「不在白名单」⇒ 调用方给 `415`。
 */
export function sniffImageType(data: Buffer): ImageKind | null {
  if (data.byteLength < 12) return null

  // PNG: 8 字节签名
  const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (data.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { mime: 'image/png', ext: 'png' }
  }

  // JPEG: SOI + 第一个 marker 的前缀
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' }
  }

  // WebP: "RIFF" + 4 字节长度 + "WEBP"
  if (
    data.subarray(0, 4).toString('latin1') === 'RIFF' &&
    data.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: 'webp' }
  }

  return null
}

/** 对象键：内容寻址 ⇒ 同一张图重复上传只占一个对象（也不会撞键）。 */
export function avatarObjectKey(userId: string, data: Buffer, ext: string): string {
  const hash = createHash('sha256').update(data).digest('hex')
  return assertObjectKey(`${AVATAR_OBJECT_PREFIX}/${userId}/${hash}.${ext}`)
}

/**
 * 对象键 ⇒ 对外 URL（**唯一定义**；`src/web/avatar-static.ts` 提供该路径的服务）。
 *
 * ## 键里已经带了 `avatars/` 前缀 —— 不要再拼 `AVATAR_STATIC_PREFIX`
 *
 * 对象键的形态是 `avatars/<userId>/<sha256>.<ext>`（`avatarObjectKey()` 的唯一产物），
 * 而静态读面挂在 `/avatars/*` 上、把 `*`（`<userId>/<hash>.<ext>`）反解回同一个键
 * （`avatarKeyFromPath()`）。两处算的是**同一个** `avatars/` 段，于是 URL 只能是
 * `<base>/<key>`。
 *
 * 上一版写成 `${base}${AVATAR_STATIC_PREFIX}/${key}`，实际产出
 * `http://host/avatars/avatars/<userId>/<hash>.png` ⇒ 每条上传接口都 200 返回一个
 * **404 的链接**（`avatarKeyFromPath()` 拿到三段 `avatars/<userId>/<hash>` 直接判非法）。
 * 这个 bug 的形态值得记住：上传侧断言「返回了字符串」是通的，只有**跟着这个 URL 走一遍
 * 静态读面**才会红（`test/domains/profile.spec.ts` 的 PROF‑2 组就是那么测的）。
 *
 * 不为 S3 生成预签名 URL：头像要能直接进 `<img src>` 并被页面缓存（预签名有有效期，
 * 页面缓存后会烂掉）。
 */
export function avatarUrlForKey(key: string, webBaseUrl: string): string {
  const base = webBaseUrl.endsWith('/') ? webBaseUrl.slice(0, -1) : webBaseUrl
  // 归一化而不是「再拼一次前缀」：键**本来**就带 `avatars/`，缺了才补（补完仍是同一条
  // 静态路由的入参形状）。前缀只出现一次是这个函数唯一要保证的事。
  const objectKey = key.replace(/^\/+/, '')
  const urlPath = objectKey.startsWith(`${AVATAR_OBJECT_PREFIX}/`)
    ? objectKey
    : `${AVATAR_OBJECT_PREFIX}/${objectKey}`
  return `${base}/${urlPath}`
}

/** multipart 的一个部件（本单元只关心文件部件的这几项）。 */
export interface MultipartPart {
  fieldName: string | null
  filename: string | null
  contentType: string | null
  data: Buffer
}

/** multipart 结构异常（⇒ `400 multipart_invalid`）。 */
export class MultipartFormatError extends Error {
  readonly code = 'multipart_invalid'

  constructor(reason: string) {
    super(`multipart 请求体不合法：${reason}`)
    this.name = 'MultipartFormatError'
  }
}

/** 从 `Content-Type` 里取 boundary（缺失/空 ⇒ `null`）。 */
export function extractBoundary(contentType: string | undefined): string | null {
  if (typeof contentType !== 'string') return null
  const match = /;\s*boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType)
  if (match === null) return null
  const boundary = (match[1] ?? match[2] ?? '').trim()
  return boundary === '' ? null : boundary
}

/** 解析 `content-disposition` 里的 `name` / `filename`（不认识的形态返回 null）。 */
function readDisposition(header: string): { name: string | null; filename: string | null } {
  const nameMatch = /(?:^|;)\s*name="([^"]*)"/i.exec(header)
  const fileMatch = /(?:^|;)\s*filename="([^"]*)"/i.exec(header)
  return {
    name: nameMatch === null ? null : (nameMatch[1] ?? ''),
    filename: fileMatch === null ? null : (fileMatch[1] ?? ''),
  }
}

/**
 * 有界的 `multipart/form-data` 解析（**只做够用的子集**）。
 *
 * 行为：按 `--boundary` 切部件，逐件读 `content-disposition` / `content-type`，
 * 部件体是**原始字节**（不做 base64 等传输编码解码）。超限/结构错 ⇒ `MultipartFormatError`。
 */
export function parseMultipart(body: Buffer, boundary: string): MultipartPart[] {
  if (body.byteLength === 0) throw new MultipartFormatError('空请求体')
  const delimiter = Buffer.from(`--${boundary}`, 'latin1')
  const crlfDelimiter = Buffer.from(`\r\n--${boundary}`, 'latin1')
  const headerSeparator = Buffer.from('\r\n\r\n', 'latin1')

  const parts: MultipartPart[] = []
  let cursor = body.indexOf(delimiter)
  if (cursor < 0) throw new MultipartFormatError('找不到起始边界')
  cursor += delimiter.byteLength

  while (parts.length < MAX_MULTIPART_PARTS) {
    if (body[cursor] === 0x2d && body[cursor + 1] === 0x2d) break // `--` = 结束
    if (body[cursor] === 0x0d && body[cursor + 1] === 0x0a) cursor += 2

    const headerEnd = body.indexOf(headerSeparator, cursor)
    if (headerEnd < 0) throw new MultipartFormatError('部件头未闭合')
    if (headerEnd - cursor > MAX_PART_HEADER_BYTES) {
      throw new MultipartFormatError('部件头过长')
    }
    const headerText = body.subarray(cursor, headerEnd).toString('latin1')
    const dataStart = headerEnd + headerSeparator.byteLength

    const nextDelimiter = body.indexOf(crlfDelimiter, dataStart)
    const dataEnd = nextDelimiter < 0 ? body.byteLength : nextDelimiter

    let fieldName: string | null = null
    let filename: string | null = null
    let contentType: string | null = null
    for (const rawLine of headerText.split('\r\n')) {
      const line = rawLine.trim()
      if (line === '') continue
      const colon = line.indexOf(':')
      if (colon <= 0) continue
      const name = line.slice(0, colon).trim().toLowerCase()
      const value = line.slice(colon + 1).trim()
      if (name === 'content-disposition') {
        const disposition = readDisposition(value)
        fieldName = disposition.name
        filename = disposition.filename
      } else if (name === 'content-type') {
        contentType = value
      }
    }

    parts.push({ fieldName, filename, contentType, data: body.subarray(dataStart, dataEnd) })
    if (nextDelimiter < 0) break
    cursor = nextDelimiter + crlfDelimiter.byteLength
  }

  if (parts.length >= MAX_MULTIPART_PARTS) {
    throw new MultipartFormatError(`部件数超过上限 ${MAX_MULTIPART_PARTS}`)
  }
  return parts
}

/** 从部件数组里挑出头像文件（`avatar`/`file` 优先，否则第一个带 filename 的部件）。 */
export function pickAvatarPart(parts: readonly MultipartPart[]): MultipartPart | null {
  const named = parts.find(
    (part) =>
      part.filename !== null &&
      part.fieldName !== null &&
      (AVATAR_FIELD_NAMES as readonly string[]).includes(part.fieldName),
  )
  if (named !== undefined) return named
  return parts.find((part) => part.filename !== null && part.filename !== '') ?? null
}

export interface AvatarRouteOptions {
  db: CorumCloudDb
  /**
   * Bearer 守卫（`createBearerGuard()` 的产物；**必填**）。
   *
   * 头像上传是**状态变更**：没有它，handler 里的 `requireBearerActor()` 永远拿不到 actor
   * （`actor` 由守卫写进 `http/context`，而 profile 路由与 `auth/**` 不是同一个 Fastify
   * 作用域 ⇒ 不会继承 auth 插件的 `preHandler`）⇒ 每条上传都 401。
   */
  bearerGuard: preHandlerHookHandler
  storage: ObjectStorage
  /**
   * 分桶限流器（SEC‑1 的 `upload` 桶：**ip + account 双维**）。
   *
   * 必填：上传是「最贵的匿名可放大操作」（2MiB 体 + 一次对象写 + 一次 DB 写），
   * 漏掉这道闸时接口看起来完全正常 —— 只有配额被打爆的现场才会暴露。
   * 装配方（`registerProfileRoutes` ← `app.ts`）传的是 `app.auth.rateLimiter`
   * （**同一个进程内实例**，与认证路由共享计数），不新建。
   */
  rateLimiter: RateLimiter
  /** 对外 base URL（拼 `avatarUrl`）。 */
  webBaseUrl: string
  /** 文件字节上限（缺省契约的 2MiB）。 */
  maxBytes?: number | undefined
  clock?: Clock | undefined
}

/**
 * 装 `POST /me/avatar`（Fastify 插件片段：**导出、不自己挂 app**）。
 *
 * `addContentTypeParser` 注册在**本插件作用域**内 ⇒ 不影响其它路由的解析器，
 * 也不会把全局 `bodyLimit`（1MiB）抬高（头像有自己的一档上限）。
 */
export async function registerAvatarUploadRoutes(
  app: FastifyInstance,
  options: AvatarRouteOptions,
): Promise<void> {
  const maxBytes = options.maxBytes ?? AVATAR_MAX_BYTES
  const bodyLimit = maxBytes + MULTIPART_OVERHEAD_BYTES
  const clock = options.clock ?? createClock()

  app.addContentTypeParser(
    'multipart/form-data',
    { parseAs: 'buffer', bodyLimit },
    (_request, body, done) => {
      done(null, body)
    },
  )

  /**
   * 上传的分桶闸门（`upload` 桶：ip + account 双维）。
   *
   * 顺序是判据：**先认人**（`bearerGuard` 已先跑，这里再取一次 actor）**再记桶** ——
   * `upload` 桶声明了 `account` 维，而 account 就是 actor.userId；反过来的话要么拿不到
   * 账户（`RateLimitKeysError`），要么只能按 IP 计（等于把「同一账户换 IP 刷」这把锁拆掉）。
   */
  const uploadRateLimitGuard = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> => {
    const actor = requireBearerActor(request)
    enforceRateLimit(reply, options.rateLimiter, {
      bucket: 'upload',
      keys: { ip: clientIpOf(request), account: actor.userId },
    })
  }

  app.post(
    '/me/avatar',
    { bodyLimit, preHandler: [options.bearerGuard, uploadRateLimitGuard] },
    async (request) => {
      const actor = requireBearerActor(request)

      const body = request.body
      if (!Buffer.isBuffer(body)) {
        throw apiErrors.badRequest('需要 multipart/form-data 请求体（字段名 avatar 或 file）')
      }
      const boundary = extractBoundary(request.headers['content-type'])
      if (boundary === null) {
        throw apiErrors.badRequest('multipart/form-data 缺少 boundary')
      }

      let parts: MultipartPart[]
      try {
        parts = parseMultipart(body, boundary)
      } catch (error) {
        if (error instanceof MultipartFormatError) throw apiErrors.badRequest(error.message)
        throw error
      }

      const part = pickAvatarPart(parts)
      if (part === null) {
        throw apiErrors.badRequest('multipart 里没有文件部件（字段名 avatar 或 file）')
      }
      // 超限判据放在解析之后但**在落盘之前**：路由级 bodyLimit 已经挡掉大部分，
      // 这里再按**文件字节**判一次（协议开销不算进配额）。
      if (part.data.byteLength > maxBytes) {
        throw apiErrors.payloadTooLarge(`头像不得超过 ${maxBytes} 字节`)
      }
      if (part.data.byteLength === 0) {
        throw apiErrors.badRequest('文件部件为空')
      }

      const kind = sniffImageType(part.data)
      if (kind === null) {
        throw apiErrors.unsupportedMediaType(
          '只接受 png / jpeg / webp 图片（按文件头判别，不看请求声明的 Content-Type）',
        )
      }

      const key = avatarObjectKey(actor.userId, part.data, kind.ext)

      const currentRows = await options.db
        .select({ avatarKey: users.avatarKey })
        .from(users)
        .where(eq(users.id, actor.userId))
        .limit(1)
      const current = currentRows[0]
      if (current === undefined) throw apiErrors.notFound('用户不存在')

      await options.storage.put(key, part.data, { contentType: kind.mime })
      try {
        await options.db
          .update(users)
          .set({ avatarKey: key, updatedAt: clock.nowDate() })
          .where(eq(users.id, actor.userId))
      } catch (error) {
        // DB 写失败 ⇒ 把刚放进去的对象收回去（不留孤儿对象；旧头像仍有效）
        await options.storage.delete(key).catch(() => false)
        throw error
      }

      // 替换旧头像（PROF-2③）：先更新 DB 再删对象 —— 顺序反了会出现「DB 指向一个已删对象」
      const previousKey = current.avatarKey
      if (previousKey !== null && previousKey !== key) {
        await options.storage.delete(previousKey).catch(() => false)
      }

      return avatarUploadResponseSchema.parse({
        avatarUrl: avatarUrlForKey(key, options.webBaseUrl),
      })
    },
  )
}