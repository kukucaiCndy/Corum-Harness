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
      if (!isNotFound(error)) throw error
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
      if (isNotFound(error)) throw new StorageObjectNotFoundError(key)
      throw error
    }
  }

  async getStream(key: string, options: GetStreamOptions = {}): Promise<ObjectStreamResult> {
    assertObjectKey(key)
    const range = options.range
    const rangeHeader =
      range === undefined
        ? undefined
        : `bytes=${Math.max(0, range.start)}-${range.end === undefined ? '' : Math.max(0, range.end)}`
    const contentLength =
      range === undefined || range.end === undefined
        ? undefined
        : Math.max(0, range.end - Math.max(0, range.start) + 1)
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
      const metadata = metadataOf(
        key,
        contentLength ?? result.ContentLength,
        result.ContentType,
        result.ETag,
        result.LastModified,
        result.Metadata,
      )
      return { metadata, body: toByteReadable(body) }
    } catch (error) {
      if (isNotFound(error)) throw new StorageObjectNotFoundError(key)
      if (isInvalidRange(error)) {
        // 起点超过末尾：与 local 驱动同语义 —— 空流，不抛（MK-5⑦「带 Range 不崩」）
        return {
          metadata: {
            key,
            size: 0,
            contentType: null,
            etag: null,
            lastModified: null,
            metadata: {},
          },
          body: Readable.from([]),
        }
      }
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
      if (isNotFound(error)) return null
      throw error
    }
  }

  async delete(key: string): Promise<boolean> {
    assertObjectKey(key)
    const existed = (await this.head(key)) !== null
    try {
      await this.#client.send(new DeleteObjectCommand({ Bucket: this.#bucket, Key: key }))
    } catch (error) {
      if (!isNotFound(error)) throw error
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

function isInvalidRange(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const typed = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } }
  return typed.name === 'InvalidRange' || typed.$metadata?.httpStatusCode === 416
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const typed = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } }
  return (
    typed.name === 'NotFound' ||
    typed.name === 'NoSuchKey' ||
    typed.name === 'NoSuchBucket' ||
    typed.$metadata?.httpStatusCode === 404
  )
}