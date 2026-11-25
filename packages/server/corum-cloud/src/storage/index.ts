import {
  isAbsolute as isAbsolutePath,
  join as joinPath,
  relative as relativePath,
  resolve as resolvePath,
  sep as pathSep,
} from 'node:path'
import type * as nodePath from 'node:path'
import { Readable } from 'node:stream'

import { PKG_ROOT, type AppConfig, type StorageDriver } from '../config.js'
import { LocalStorage } from './local.js'
import { S3Storage } from './s3.js'

/**
 * 对象存储抽象层（BE-5：S3 兼容 + 本地盘 fallback）。
 *
 * 定稿依据：`docs/user-management/steps/step-01-backend-foundation.md` BE-5、
 * `docs/user-management/reference/data-model.md` §6.6（「对象键统一 `/`，落本地盘时经
 * `path.join`」）。
 *
 * 两条不变式（**对两个驱动都成立**，也是本模块存在的理由）：
 *   ① **对象键永远是 `/` 分隔的相对键**（如 `plugins/<id>/<ver>/<name>-<ver>.tgz`）；
 *      驱动层**只接受**通过 `objectKeyToSegments()` 校验的键 —— 绝对路径、盘符、
 *      反斜杠、NUL、空段、`.`/`..` 段、win32 非法字符一律 `StorageKeyError`（fail-loud，
 *      绝不「清洗后继续」：静默改写键会让对象键与 DB 列不一致）。
 *   ② **key → 文件系统路径只经 `path.join`/`path.resolve`，一个段一个参数**
 *      （`objectKeyToLocalPath()`）：不在字符串上拼 `/`，因此 win32 上自然得到 `\`，
 *      且解析后必须仍在存储根目录内（防逃逸的第二道腿）。
 *
 * 平台的判据不用「mock `process.platform`」来验：路径规则是**纯函数**，注入
 * `path.win32` 就能在 darwin/linux 上断言 win32 行为（BE-5④，见 test/storage.spec.ts）。
 */

// ───────────────────────────── 错误 ─────────────────────────────

/** 对象键不合法（键是**调用方契约**，错了就该当场炸，不是 404）。 */
export class StorageKeyError extends Error {
  readonly code = 'STORAGE_INVALID_KEY'
  readonly key: string
  readonly reason: string

  constructor(key: string, reason: string) {
    super(`非法的对象键（${reason}）：${JSON.stringify(key)}`)
    this.name = 'StorageKeyError'
    this.key = key
    this.reason = reason
  }
}

/** 对象不存在（`get`/`getStream` 抛；`head` 返回 `null`、`delete` 返回 `false`）。 */
export class StorageObjectNotFoundError extends Error {
  readonly code = 'STORAGE_NOT_FOUND'
  readonly key: string

  constructor(key: string) {
    super(`对象不存在：${JSON.stringify(key)}`)
    this.name = 'StorageObjectNotFoundError'
    this.key = key
  }
}

// ─────────────────────────── 对象键规则 ───────────────────────────

/**
 * `path` 模块的最小能力面（`node:path` 与 `node:path.win32` 都满足）。
 * 注入它是为了让 win32 行为能在任何宿主上被**真实断言**，而不是 mock 平台后自欺。
 *
 * `relative` / `isAbsolute` 是「根目录包含断言」用的（见 `objectKeyToLocalPath`）：
 * 用前缀比较判定包含关系在**根目录本身**上会失真（`resolve('/')` = `/`，而
 * `'/' + sep` = `'//'` ⇒ 根下的任何键都被误判为逃逸），换成相对路径判定就没有这个坑。
 */
export type PathOps = Pick<typeof nodePath, 'join' | 'resolve' | 'sep' | 'relative' | 'isAbsolute'>

/** 键长上限（对齐 S3 的 1024 字节键上限）。 */
const MAX_KEY_LENGTH = 1024

/**
 * win32 非法文件名字符（`< > : " | ? *`）与控制字符（`\u0000-\u001f`、`\u007f`）。
 * 在 POSIX 上这些字符合法 ⇒ **不拦就会静默分叉**（同一对象键在 mac 上落盘成功、
 * 在 win 上失败，且键与磁盘名不再一一对应）。
 */
// eslint-disable-next-line no-control-regex -- 控制字符就是要拦的对象
const ILLEGAL_KEY_CHAR = /[<>:"|?*\u0000-\u001f\u007f]/

/**
 * Windows 保留设备名（**大小写不敏感，且带扩展名也算**：`nul.txt` 在 Windows 上
 * 仍然等于 NUL 设备）。
 *
 * 为什么要拦：这些名字在 POSIX 上是普通文件名，落盘成功；到了 Windows 上则指向
 * 字符设备 —— `put` 会「成功」但字节消失在设备里，`head` 永远 `ENOENT`，`delete`
 * 删不掉。同一个对象键在两个平台上行为完全不同（三平台红线 7 的典型静默分叉），
 * 所以当成**非法键**当场拒绝，而不是让它在 Windows 上悄悄坏掉。
 */
const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  ...Array.from({ length: 9 }, (_, index) => `COM${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `LPT${index + 1}`),
])

/** 段的「设备名主干」是否命中 Windows 保留名（`NUL`、`nul.tar.gz` 都命中）。 */
function isWindowsReservedName(segment: string): boolean {
  const stem = segment.split('.')[0] ?? ''
  return WINDOWS_RESERVED_NAMES.has(stem.toUpperCase())
}

/**
 * 键 → 段数组（**唯一的校验入口**，返回的段里不含任何分隔符）。
 * 拒绝：空键 / 超长 / NUL / 反斜杠 / 以 `/` 开头 / 盘符开头 / 空段（含 `//`、结尾 `/`）/
 * `.` 与 `..` 段 / win32 非法字符 / win32 保留设备名（`CON`/`PRN`/`AUX`/`NUL`/`COM1..9`/
 * `LPT1..9`，含带扩展名的形态）/ 段尾的 `.` 或空格（Windows 会静默吃掉它们）。
 */
export function objectKeyToSegments(key: string): string[] {
  if (typeof key !== 'string') throw new StorageKeyError(String(key), '不是字符串')
  if (key.length === 0) throw new StorageKeyError(key, '空键')
  if (key.length > MAX_KEY_LENGTH) {
    throw new StorageKeyError(key, `超过 ${MAX_KEY_LENGTH} 字符上限`)
  }
  if (key.includes('\0')) throw new StorageKeyError(key, '含 NUL 字符')
  if (key.includes('\\')) throw new StorageKeyError(key, '含反斜杠（对象键恒以 `/` 分隔）')
  if (key.startsWith('/')) throw new StorageKeyError(key, '是绝对路径（不得以 `/` 开头）')
  if (/^[A-Za-z]:/.test(key)) throw new StorageKeyError(key, '以盘符开头（绝对路径）')

  const segments = key.split('/')
  for (const segment of segments) {
    if (segment === '') throw new StorageKeyError(key, '含空段（`//`、结尾 `/` 或空键）')
    if (segment === '.' || segment === '..') {
      throw new StorageKeyError(key, '含 `.`/`..` 段（路径逃逸）')
    }
    if (ILLEGAL_KEY_CHAR.test(segment)) {
      throw new StorageKeyError(key, '含 win32 非法字符或控制字符')
    }
    if (isWindowsReservedName(segment)) {
      throw new StorageKeyError(key, `段 "${segment}" 是 Windows 保留设备名`)
    }
    if (/[ .]$/.test(segment)) {
      throw new StorageKeyError(key, '段尾是 `.` 或空格（Windows 会静默改写文件名）')
    }
  }
  return segments
}

/** 校验并返回键本身（键原样保留，不做任何归一化）。 */
export function assertObjectKey(key: string): string {
  objectKeyToSegments(key)
  return key
}

/**
 * 默认的 path 能力面 = 运行期平台（`node:path` 的默认导出）。
 * 分隔符不写死：由运行期 path 自己回答（平台硬编码是红线）。
 */
const defaultPathOps: PathOps = {
  join: joinPath,
  resolve: resolvePath,
  sep: pathSep,
  relative: relativePath,
  isAbsolute: isAbsolutePath,
}

/**
 * 键 → 本地盘绝对路径。
 *
 * 逐段传给 `path.resolve`/`path.join`（**不在字符串上拼分隔符**），并断言结果仍在
 * `root` 之内 —— 即便校验被绕过，逃逸也会在这里被拦下（防逃逸的独立第二道腿）。
 *
 * 包含断言用**相对路径**判，不用字符串前缀：前缀写法在「根目录本身」上必错
 * （`resolve('/')` = `/`，`'/' + sep` = `'//'` ⇒ 根下的键全被误判逃逸；win32 的
 * `C:\` 同理得到 `C:\\`）。相对路径判定对这两者天然成立，且跨盘符时
 * `relative()` 返回绝对路径 ⇒ 由 `isAbsolute` 兜住。
 *
 * @param root 存储根目录（可相对；相对路径按进程 cwd 解析）
 * @param key 已校验或未校验的对象键（本函数自己会校验）
 * @param pathOps 默认 `node:path`；测试传 `path.win32` 断言 win32 行为
 */
export function objectKeyToLocalPath(
  root: string,
  key: string,
  pathOps: PathOps = defaultPathOps,
): string {
  const segments = objectKeyToSegments(key)
  const rootAbs = pathOps.resolve(root)
  const target = pathOps.resolve(rootAbs, ...segments)
  const contained = isContainedInPath(rootAbs, target, pathOps)
  if (!contained) {
    throw new StorageKeyError(key, '解析后的文件系统路径逃出存储根目录')
  }
  return pathOps.join(rootAbs, ...segments)
}

/**
 * `target` 是否**严格落在** `rootAbs` 之内（等于根目录本身不算，键至少是一段文件）。
 *
 * 三个平台判据一致：`relative()` 的结果为空 ⇒ 就是根目录本身；以 `..` 段起头 ⇒ 向上
 * 逃逸；是绝对路径 ⇒ 换了盘符/根（win32 的 `C:` ↔ `D:`）。大小写不敏感由 `relative()`
 * 自己处理（win32 实现内建大小写折叠），不需要再手工 `toLowerCase()`。
 */
function isContainedInPath(rootAbs: string, target: string, pathOps: PathOps): boolean {
  const rel = pathOps.relative(rootAbs, target)
  if (rel === '') return false
  if (pathOps.isAbsolute(rel)) return false
  const segments = rel.split(pathOps.sep)
  return segments[0] !== '..'
}

// ─────────────────────────── 驱动接口 ───────────────────────────

/** 可写入对象存储的字节来源。流会被**聚合成 Buffer**（插件包量级为数十 MB）。 */
export type StorageBody = Buffer | Uint8Array | Readable

/** `put` 的可选参数。 */
export interface PutOptions {
  /** 内容的 MIME 类型（S3 落 `Content-Type`；local 驱动不持久化 —— 见 `ObjectMetadata.contentType`）。 */
  contentType?: string
  /** 自定义元数据（S3 user metadata；键会被规范化为小写）。 */
  metadata?: Record<string, string>
}

/**
 * `getStream` 的可选参数（MK-5⑦ 的 `Range` 请求就走这里）。
 *
 * **Range 语义的唯一定义在 `normalizeByteRange()`**（本文件）：两个驱动都先 `head()`
 * 拿到**真实对象大小**再调用它，因此「越界 / `end<start` / 空对象 / 缺 `end`」四种情形
 * 在两个驱动上给出**逐字节相同**的结果 —— 下载端点不需要按驱动分支。
 *
 * 语义摘要：
 *   · `range` 缺省 ⇒ 整对象；
 *   · `start` 为负 ⇒ 夹到 0；`end` 超过末尾 ⇒ 夹到 `size-1`；
 *   · `start >= size`（起点越界）或 `end < start` ⇒ **空流**（不抛；本地与 S3 同语义）；
 *   · 对象大小为 0 ⇒ 空流。
 */
export interface GetStreamOptions {
  /** 字节闭区间；`end` 缺省表示到末尾。 */
  range?: { start: number; end?: number }
}

/** `normalizeByteRange()` 的结论（驱动按 `kind` 分派，不再各自夹区间）。 */
export type ByteRangePlan =
  /** 整个对象（不发 Range 头）。 */
  | { kind: 'whole' }
  /** 空流（附原因，便于日志/证据区分是「对象空」还是「Range 越界」）。 */
  | { kind: 'empty'; reason: 'zero-size' | 'start-past-end' | 'end-before-start' }
  /** 闭区间 `[start, end]`，两端都已夹进 `[0, size-1]`。 */
  | { kind: 'slice'; start: number; end: number }

/**
 * `Range` 归一（**两驱动共用的唯一实现**，纯函数、可单测）。
 *
 * 为什么必须共用：此前 local 与 s3 各写一份夹区间逻辑，且 S3 还把自己的
 * `metadata.size` 改成「本次响应体长度」⇒ 同一个键在两个驱动上 `metadata.size` 不同、
 * 越界行为也不同（S3 靠翻译 416 才发现，local 是本地夹）。这类分叉不会报错，
 * 只会让下载端点在换驱动那天开始给出错误的 `Content-Length`。
 *
 * @param size 对象的**真实字节数**（调用方必须先 `head()`，不得传区间长度）
 * @param range 调用方给的闭区间
 */
export function normalizeByteRange(
  size: number,
  range: { start: number; end?: number } | undefined,
): ByteRangePlan {
  if (!Number.isInteger(size) || size < 0) {
    throw new RangeError(`normalizeByteRange: size 必须是非负整数（收到 ${String(size)}）`)
  }
  if (range === undefined) return { kind: 'whole' }
  if (size === 0) return { kind: 'empty', reason: 'zero-size' }
  if (!Number.isFinite(range.start)) {
    throw new RangeError(`normalizeByteRange: start 必须是有限数字（收到 ${String(range.start)}）`)
  }
  if (range.end !== undefined && !Number.isFinite(range.end)) {
    throw new RangeError(`normalizeByteRange: end 必须是有限数字（收到 ${String(range.end)}）`)
  }

  const lastByte = size - 1
  // 起点按字节计，负数没有意义 ⇒ 夹到 0（不实现 RFC 的「负值 = 从末尾数」：
  // 那是整条 `Range` 头解析层（Step 4 下载端点）的职责，驱动层只认已解析的闭区间）
  const start = Math.max(0, Math.floor(range.start))
  if (start > lastByte) return { kind: 'empty', reason: 'start-past-end' }

  const rawEnd = range.end === undefined ? lastByte : Math.floor(range.end)
  const end = Math.min(rawEnd, lastByte)
  if (end < start) return { kind: 'empty', reason: 'end-before-start' }
  return { kind: 'slice', start, end }
}

/** 对象元数据（`head` 的返回值；`get`/`put` 也带同一形状）。 */
export interface ObjectMetadata {
  /** 对象键（原样，恒 `/` 分隔）。 */
  key: string
  /** 字节数。 */
  size: number
  /**
   * MIME 类型。**local 驱动恒为 `null`**：本地驱动不落 sidecar（否则对象目录里会多出
   * 用户看不见的 `.meta.json`，MK-2 的「`ls` 行数」判据就失真），调用方按扩展名自己判。
   */
  contentType: string | null
  /** 强 ETag（S3 去引号）；**local 驱动恒为 `null`**（不读全量内容就算不出，宁缺勿造）。 */
  etag: string | null
  /** 最后修改时间；驱动拿不到时 `null`。 */
  lastModified: Date | null
  /** 自定义元数据（local 驱动恒为空对象）。 */
  metadata: Record<string, string>
}

/** `get` 的结果：小对象（README/icon）直读 Buffer。 */
export interface ObjectBufferResult {
  metadata: ObjectMetadata
  body: Buffer
}

/** `getStream` 的结果：大对象（tarball）走 Node 可读流。 */
export interface ObjectStreamResult {
  metadata: ObjectMetadata
  body: Readable
}

/**
 * 统一的对象存储接口（BE-5：两驱动同形，键语义完全相同）。
 *
 * | 方法 | 对象不存在时 | 键非法时 |
 * | --- | --- | --- |
 * | `put` / `get` / `getStream` | `StorageObjectNotFoundError`（`put` 不会缺对象） | `StorageKeyError` |
 * | `head` | `null`（不抛 —— 「有没有」是正常分支） | `StorageKeyError` |
 * | `delete` | `false`（幂等，不抛） | `StorageKeyError` |
 *
 * `get`/`getStream` **不返回**「可能抛也可能不抛 404」的模糊形态：缺对象是明确的
 * `StorageObjectNotFoundError`，HTTP 层据此映射 404；`head` 则用 `null` 表达同一件事，
 * 因为「先看一眼」不算错误。
 */
export interface ObjectStorage {
  /** 当前驱动（`local` | `s3`）。 */
  readonly driver: StorageDriver
  /** 准备底层存储（local：建根目录；s3：必要时建桶）。幂等。 */
  ensureReady(): Promise<void>
  put(key: string, body: StorageBody, options?: PutOptions): Promise<ObjectMetadata>
  /** 读成 Buffer（建议只用于小对象；大对象用 `getStream`）。 */
  get(key: string): Promise<ObjectBufferResult>
  /** 读成 Node 可读流（支持 `Range`）。 */
  getStream(key: string, options?: GetStreamOptions): Promise<ObjectStreamResult>
  /** 元数据；不存在返回 `null`。 */
  head(key: string): Promise<ObjectMetadata | null>
  /** 删除；返回「删之前是否存在」（幂等，不抛缺对象）。 */
  delete(key: string): Promise<boolean>
  /** 释放底层资源（S3 连接池）。 */
  close(): Promise<void>
}

// ─────────────────────────── 键构造（§6.6） ───────────────────────────

/** §6.6 定稿的对象键前缀。 */
export const PLUGIN_OBJECT_PREFIX = 'plugins'

/**
 * 动态段的安全编码：`/` 会被编码掉（npm scope 名 `@scope/pkg` 含 `/`，
 * 直接拼进键会多出一层目录、破坏 `<pluginId>/<version>/` 的层级）。
 */
function keySegment(value: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new StorageKeyError(String(value), '键的动态段为空')
  }
  return value.replace(/\//g, '%2F')
}

/** `plugins/<pluginId>/<version>/<name>-<version>.tgz`（不可变；yank 只改状态不删对象）。 */
export function pluginTarballKey(pluginId: string, version: string, name: string): string {
  const key = `${PLUGIN_OBJECT_PREFIX}/${keySegment(pluginId)}/${keySegment(version)}/${keySegment(name)}-${keySegment(version)}.tgz`
  return assertObjectKey(key)
}

/** `plugins/<pluginId>/<version>/README.md`（MK-2 解包时提取）。 */
export function pluginReadmeKey(pluginId: string, version: string): string {
  const key = `${PLUGIN_OBJECT_PREFIX}/${keySegment(pluginId)}/${keySegment(version)}/README.md`
  return assertObjectKey(key)
}

/** `plugins/<pluginId>/<version>/icon.<ext>`（MK-2 解包时提取；`ext` 不含点）。 */
export function pluginIconKey(pluginId: string, version: string, ext: string): string {
  const key = `${PLUGIN_OBJECT_PREFIX}/${keySegment(pluginId)}/${keySegment(version)}/icon.${keySegment(ext)}`
  return assertObjectKey(key)
}

// ─────────────────────────── 工厂 ───────────────────────────

export interface CreateStorageOptions {
  /** 覆盖 path 能力面（只给测试用：传 `path.win32` 断言 win32 落盘路径）。 */
  pathOps?: PathOps
}

/**
 * 本地存储根目录的解析：`STORAGE_LOCAL_ROOT` 若为相对路径（默认 `var/storage`），
 * 一律按**本包根目录**解析 —— 与进程 cwd 解耦（`tsx` 在哪个目录被启动都落在同一处）。
 */
export function resolveLocalStorageRoot(localRoot: string): string {
  return isAbsolutePath(localRoot) ? localRoot : resolvePath(PKG_ROOT, localRoot)
}

/**
 * 按配置造存储驱动（`STORAGE_DRIVER=local|s3`）。
 *
 * 两驱动**同一套键规则**；`local` 的落盘根由 `STORAGE_LOCAL_ROOT` 决定，键的层级
 * 与 S3 完全一致（`plugins/...`）。
 */
export function createStorage(config: AppConfig, options: CreateStorageOptions = {}): ObjectStorage {
  const { storage } = config
  if (storage.driver === 's3') {
    if (storage.s3 === null) {
      throw new Error('STORAGE_DRIVER=s3 但配置里没有 S3 段（config.ts 应当已 fail-loud）')
    }
    return new S3Storage(storage.s3)
  }
  const root = resolveLocalStorageRoot(storage.localRoot)
  return options.pathOps === undefined
    ? new LocalStorage(root)
    : new LocalStorage(root, { pathOps: options.pathOps })
}

// ─────────────────────────── 共用工具 ───────────────────────────

/** 把任意 `StorageBody` 收成 Buffer（流会被聚合；两驱动共用，保证字节完全一致）。 */
export async function readStorageBody(body: StorageBody): Promise<Buffer> {
  if (Buffer.isBuffer(body)) return body
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (body instanceof Readable) {
    const chunks: Buffer[] = []
    for await (const chunk of body) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
    }
    return Buffer.concat(chunks)
  }
  throw new TypeError('对象体只接受 Buffer / Uint8Array / Readable')
}

export { LocalStorage } from './local.js'
export { S3Storage } from './s3.js'