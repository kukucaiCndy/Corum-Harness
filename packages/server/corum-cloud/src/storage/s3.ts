import { Readable } from 'node:stream'

import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'

import type { S3Config } from '../config.js'
import {
  type GetStreamOptions,
  type ObjectBufferResult,
  type ObjectMetadata,
  type ObjectStorage,
  type ObjectStreamResult,
  type PutOptions,
  type StorageBody,
  StorageObjectNotFoundError,
  assertObjectKey,
  normalizeByteRange,
  readStorageBody,
} from './index.js'

/**
 * S3 兼容驱动（`STORAGE_DRIVER=s3`；dev/生产均对 **MinIO** 跑，接口不变可平移到云 S3）。
 *
 * 定稿依据：BE-5②「`STORAGE_DRIVER=s3` 时同一接口对 MinIO 跑通 put/get/head/delete」；
 * reference/resources.md Q-1 = 自建 MinIO（S3 兼容接口不变，故这里**不写任何 MinIO 专属
 * 逻辑**，只有 `forcePathStyle` 这个标准开关，由 `S3_FORCE_PATH_STYLE` 决定）。
 *
 * 与 local 驱动**同接口、同键规则、同语义**：
 *  - 键同样过 `assertObjectKey`（两驱动对「什么是合法键」只有一个答案）；
 *  - `get`/`getStream` 缺对象 ⇒ `StorageObjectNotFoundError`（S3 的 `NoSuchKey`/404 被翻译）；
 *  - `head` 缺对象 ⇒ `null`；`delete` 幂等，返回「删之前是否存在」（先 HEAD，多一次往返）。
 */

export class S3Storage implements ObjectStorage {
  readonly driver = 's3' as const

  readonly #client: S3Client
  readonly #bucket: string

  constructor(config: S3Config) {
    if (config.bucket.trim() === '') throw new Error('S3_BUCKET 不能为空')
    this.#bucket = config.bucket
    this.#client = new S3Client({
      region: config.region,
      endpoint: config.endpoint,
      forcePathStyle: config.forcePathStyle,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    })
  }

  /** 桶名（诊断/测试用）。 */
  get bucket(): string {
    return this.#bucket
  }

  /** 桶不存在就建（幂等；dev/测试用；生产由 OPS-1 的 compose/初始化建）。 */
  async ensureReady(): Promise<void> {
    try {
      await this.#client.send(new HeadBucketCommand({ Bucket: this.#bucket }))
    } catch (error) {
      // 这里要认 `NoSuchBucket`/404（**桶**级 404）；业务路径上的「对象不存在」不认，
      // 见 `isObjectNotFound` 的注释
      if (!isBucketMissing(error)) throw error
      await this.#client.send(new CreateBucketCommand({ Bucket: this.#bucket }))
    }
  }

  async put(key: string, body: StorageBody, options: PutOptions = {}): Promise<ObjectMetadata> {
    assertObjectKey(key)
    const bytes = await readStorageBody(body)
    const metadata = options.metadata ?? {}
    const result = await this.#client.send(
      new PutObjectCommand({
        Bucket: this.#bucket,
        Key: key,
        Body: bytes,
        ContentLength: bytes.byteLength,
        ...(options.contentType === undefined ? {} : { ContentType: options.contentType }),
        ...(Object.keys(metadata).length === 0 ? {} : { Metadata: metadata }),
      }),
    )
    return {
      key,
      size: bytes.byteLength,
      contentType: options.contentType ?? null,
      etag: stripQuotes(result.ETag),
      lastModified: null,
      metadata,
    }
  }

  async get(key: string): Promise<ObjectBufferResult> {
    assertObjectKey(key)
    try {
      const result = await this.#client.send(
        new GetObjectCommand({ Bucket: this.#bucket, Key: key }),
      )
      const bytes = await result.Body?.transformToByteArray()
      return {
        metadata: metadataOf(key, result.ContentLength, result.ContentType, result.ETag, result.LastModified, result.Metadata),
        body: Buffer.from(bytes ?? new Uint8Array()),
      }
    } catch (error) {
      if (isObjectNotFound(error)) throw new StorageObjectNotFoundError(key)
      throw error
    }
  }

  /**
   * 读成流（支持 `Range`）。
   *
   * 与 local 驱动**同一套 Range 语义**：先 `head()` 拿**真实对象大小**，再交给
   * `normalizeByteRange()` 定案，最后按结论发（或不发）`Range` 头。
   * 代价是带 `Range` 的读多一次 HEAD 往返 —— 换来三件事：
   *   ① `metadata.size` 恒为**对象真实大小**（此前 S3 把区间长度写进 `size`，与 local 分叉）；
   *   ② 越界 / `end<start` / 空对象在**本地就判空流**，不依赖服务端返回 416（MinIO 与
   *      云 S3 对 416 的报错形状并不一致）；
   *   ③ 两端夹出来的区间逐字节相同，下载端点不必按驱动分支。
   */
  async getStream(key: string, options: GetStreamOptions = {}): Promise<ObjectStreamResult> {
    assertObjectKey(key)
    const metadata = await this.head(key)
    if (metadata === null) throw new StorageObjectNotFoundError(key)

    const plan = normalizeByteRange(metadata.size, options.range)
    if (plan.kind === 'empty') {
      return { metadata, body: Readable.from([]) }
    }
    const rangeHeader =
      plan.kind === 'slice' ? `bytes=${plan.start}-${plan.end}` : undefined
    try {
      const result = await this.#client.send(
        new GetObjectCommand({
          Bucket: this.#bucket,
          Key: key,
          ...(rangeHeader === undefined ? {} : { Range: rangeHeader }),
        }),
      )
      const body = result.Body
      if (body === undefined) {
        // 理论上不会发生（GET 必有 Body）；按缺对象处理而不是返回空流
        throw new StorageObjectNotFoundError(key)
      }
      // metadata 用 head() 的那一份（size 是真实大小，不是本次响应体长度）
      return { metadata, body: toByteReadable(body) }
    } catch (error) {
      if (isObjectNotFound(error)) throw new StorageObjectNotFoundError(key)
      throw error
    }
  }

  async head(key: string): Promise<ObjectMetadata | null> {
    assertObjectKey(key)
    try {
      const result = await this.#client.send(
        new HeadObjectCommand({ Bucket: this.#bucket, Key: key }),
      )
      return metadataOf(
        key,
        result.ContentLength,
        result.ContentType,
        result.ETag,
        result.LastModified,
        result.Metadata,
      )
    } catch (error) {
      if (isObjectNotFound(error)) return null
      throw error
    }
  }

  async delete(key: string): Promise<boolean> {
    assertObjectKey(key)
    const existed = (await this.head(key)) !== null
    try {
      await this.#client.send(new DeleteObjectCommand({ Bucket: this.#bucket, Key: key }))
    } catch (error) {
      if (!isObjectNotFound(error)) throw error
    }
    return existed
  }

  async close(): Promise<void> {
    this.#client.destroy()
  }
}

function metadataOf(
  key: string,
  size: number | undefined,
  contentType: string | undefined,
  etag: string | undefined,
  lastModified: Date | undefined,
  metadata: Record<string, string> | undefined,
): ObjectMetadata {
  return {
    key,
    size: size ?? 0,
    contentType: contentType ?? null,
    etag: stripQuotes(etag) ?? null,
    lastModified: lastModified ?? null,
    metadata: { ...(metadata ?? {}) },
  }
}

/** S3 的 ETag 带引号（`"abc"`），统一去掉（HTTP 层自己决定要不要再加）。 */
function stripQuotes(etag: string | undefined): string | null {
  if (etag === undefined || etag === '') return null
  return etag.replace(/^"|"$/g, '')
}

/** SDK 在 Node 上给 `Readable`，在 web 运行时给 `ReadableStream` —— 两种都收。 */
function toByteReadable(body: unknown): Readable {
  if (body instanceof Readable) return body
  const maybeNode = body as { pipe?: unknown }
  if (typeof maybeNode.pipe === 'function') return body as Readable
  return Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0])
}

/** 从 SDK 错误里取稳定判据（`name` / `Code` 都可能承载 XML 里的错误码）。 */
function sdkErrorCode(error: unknown): { code: string; status: number | undefined } | null {
  if (typeof error !== 'object' || error === null) return null
  const typed = error as {
    name?: unknown
    Code?: unknown
    code?: unknown
    $metadata?: { httpStatusCode?: unknown }
  }
  // 优先级：`name`（SDK 从响应 Code 映射而来）→ `Code`（部分实现原样保留）→ `code`
  const raw =
    typeof typed.name === 'string' && typed.name !== 'Error' && typed.name !== ''
      ? typed.name
      : typeof typed.Code === 'string'
        ? typed.Code
        : typeof typed.code === 'string'
          ? typed.code
          : ''
  const status =
    typeof typed.$metadata?.httpStatusCode === 'number' ? typed.$metadata.httpStatusCode : undefined
  return { code: raw, status }
}

/**
 * 「**桶**不存在」：只给 `ensureReady()` 用（要建桶）。
 *
 * 桶级判定可以放心吃 404：`HeadBucket` 是**桶级**操作，404 除了「桶不在」没有别的含义。
 */
function isBucketMissing(error: unknown): boolean {
  const info = sdkErrorCode(error)
  if (info === null) return false
  return info.code === 'NoSuchBucket' || info.code === 'NotFound' || info.status === 404
}

/**
 * 「**对象**不存在」：`get`/`getStream`/`head`/`delete` 只认这个。
 *
 * 判据按错误码/名字**精确区分**，不靠「404 就等于对象不在」：
 *   · `NoSuchKey` —— GET 命中缺对象（响应 XML 里有 Code，SDK 映射到 `name`）；
 *   · `NotFound`  —— HEAD 的形态（HEAD 无 body，SDK 只能给通用名）；
 *   · `NoSuchBucket` —— **桶级**错误，**原样上抛**（2026-11-26 修）。MinIO 与云 S3 在
 *     「桶不存在」时同样回 404，旧实现把 404 一律当对象不存在 ⇒「桶没建 / `S3_BUCKET`
 *     写错」在业务层表现成 404「插件包不存在」，运维看不出是部署问题；而
 *     `ensureReady()` 又把同一事实当「桶不存在」去建桶 —— 同一事实两处相反处置。
 *
 * 兜底那条裸 404（`code` 为空）保留：HEAD 之外仍可能出现不带 Code 的 404，此时按
 * 对象不存在处理是历史行为；但**只要带了 `NoSuchBucket` 就绝不会走到兜底**。
 */
function isObjectNotFound(error: unknown): boolean {
  const info = sdkErrorCode(error)
  if (info === null) return false
  if (info.code === 'NoSuchBucket') return false
  if (info.code === 'NoSuchKey' || info.code === 'NotFound') return true
  return info.status === 404
}