import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'

import {
  type GetStreamOptions,
  type ObjectBufferResult,
  type ObjectMetadata,
  type ObjectStorage,
  type ObjectStreamResult,
  type PathOps,
  type PutOptions,
  type StorageBody,
  StorageObjectNotFoundError,
  objectKeyToLocalPath,
  readStorageBody,
} from './index.js'

/**
 * 本地盘驱动（`STORAGE_DRIVER=local`；dev / 单测不依赖 S3）。
 *
 * 定稿依据：BE-5①「`STORAGE_DRIVER=local` 时文件落 `var/storage/plugins/…`，key 结构与
 * S3 完全一致」+ data-model §6.6「对象键统一 `/`，落本地盘时经 `path.join`」。
 *
 * 四条实现约束：
 *  ① **键 → 路径只经 `objectKeyToLocalPath`**（逐段 `path.join` + 根目录包含断言），
 *     绝不在字符串上拼分隔符 ⇒ win32 上自然得到 `\`，且逃逸在写盘前就被拒。
 *  ② **原子落盘**：先写同目录下的临时文件再 `rename` —— 半截 tarball 不会以正式键存在
 *     （MK-2 的「坏包不落对象存储」判据靠这条才可靠）。失败路径会清掉临时文件。
 *  ③ **不落 sidecar 元数据**：对象目录里的文件数 == 对象数（MK-2 的 `ls` 行数判据）。
 *     代价是 `head` 的 `contentType`/`etag` 恒为 `null`（接口注释已写明）。
 *  ④ 平台无关：模块里不出现 `/` 或 `\` 的字面量拼接；`pathOps` 可注入，测试用
 *     `path.win32` 断言 win32 落盘路径（不 mock `process.platform`）。
 */

/** local 驱动可选参数。 */
export interface LocalStorageOptions {
  /** 覆盖 path 能力面（测试注入 `path.win32`）。 */
  pathOps?: PathOps
}

/** 运行期平台的 path 能力面（分隔符由 node:path 自己回答，不写死）。 */
const RUNTIME_PATH_OPS: PathOps = { join, resolve, sep }

export class LocalStorage implements ObjectStorage {
  readonly driver = 'local' as const

  readonly #root: string
  readonly #pathOps: PathOps

  constructor(root: string, options: LocalStorageOptions = {}) {
    this.#pathOps = options.pathOps ?? RUNTIME_PATH_OPS
    this.#root = this.#pathOps.resolve(root)
  }

  /** 存储根目录的绝对路径（诊断/测试用）。 */
  get root(): string {
    return this.#root
  }

  async ensureReady(): Promise<void> {
    await mkdir(this.#root, { recursive: true })
  }

  async put(key: string, body: StorageBody, _options?: PutOptions): Promise<ObjectMetadata> {
    // 先解析键：路径逃逸在 mkdir/写盘之前就被拒（不会留下任何目录）
    const target = this.#resolve(key)
    const bytes = await readStorageBody(body)

    await mkdir(dirname(target), { recursive: true })
    const temp = `${target}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
    try {
      const handle = await open(temp, 'w')
      try {
        await handle.writeFile(bytes)
      } finally {
        await handle.close()
      }
      await rename(temp, target)
    } catch (error) {
      await unlink(temp).catch(() => undefined)
      throw error
    }

    const info = await stat(target).catch(() => null)
    return {
      key,
      size: info?.size ?? bytes.byteLength,
      contentType: null,
      etag: null,
      lastModified: info?.mtime ?? null,
      metadata: {},
    }
  }

  async get(key: string): Promise<ObjectBufferResult> {
    const target = this.#resolve(key)
    // 先探一下：缺对象要抛 StorageObjectNotFoundError（而不是裸 ENOENT）
    const metadata = await this.head(key)
    if (metadata === null) throw new StorageObjectNotFoundError(key)
    try {
      const body = await readFile(target)
      return { metadata, body }
    } catch (error) {
      throw translateFsError(error, key)
    }
  }

  async getStream(key: string, options: GetStreamOptions = {}): Promise<ObjectStreamResult> {
    const target = this.#resolve(key)
    const metadata = await this.head(key)
    if (metadata === null) throw new StorageObjectNotFoundError(key)

    // MK-5⑦：`Range` 请求不能崩 —— 越界/负值在这里夹到合法区间（与 s3 驱动同语义）
    const range = options.range
    if (range === undefined) {
      return { metadata, body: createReadStream(target) }
    }
    const start = Math.max(0, range.start)
    if (metadata.size === 0 || start >= metadata.size) {
      // 起点超过末尾 ⇒ 空流（s3 驱动对同一情形也是空流，不是抛错）
      return { metadata, body: Readable.from([]) }
    }
    const lastByte = metadata.size - 1
    const body =
      range.end === undefined
        ? createReadStream(target, { start })
        : createReadStream(target, { start, end: Math.max(start, Math.min(range.end, lastByte)) })
    return { metadata, body }
  }

  async head(key: string): Promise<ObjectMetadata | null> {
    const target = this.#resolve(key)
    try {
      const info = await stat(target)
      if (!info.isFile()) return null
      return {
        key,
        size: info.size,
        contentType: null,
        etag: null,
        lastModified: info.mtime,
        metadata: {},
      }
    } catch (error) {
      if (isEnoent(error) || isNotDirectory(error)) return null
      throw error
    }
  }

  async delete(key: string): Promise<boolean> {
    const target = this.#resolve(key)
    const metadata = await this.head(key)
    if (metadata === null) return false
    try {
      await unlink(target)
      return true
    } catch (error) {
      if (isEnoent(error)) return false
      throw error
    }
  }

  async close(): Promise<void> {
    /* local 驱动不持有资源（无连接池） */
  }

  #resolve(key: string): string {
    return objectKeyToLocalPath(this.#root, key, this.#pathOps)
  }
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
}

function isEnoent(error: unknown): boolean {
  return errorCode(error) === 'ENOENT'
}

function isNotDirectory(error: unknown): boolean {
  return errorCode(error) === 'ENOTDIR'
}

function translateFsError(error: unknown, key: string): unknown {
  if (isEnoent(error) || isNotDirectory(error)) return new StorageObjectNotFoundError(key)
  return error
}