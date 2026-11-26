/**
 * `multipart/form-data` 的**有界**解析（PROF‑2 头像与 MK‑2 插件上传共用一份实现）。
 *
 * ## 为什么自己写而不引 `@fastify/multipart`
 *
 * 我们只需要「一到两个文件部件 + 几个普通字段」这个子集，且**两个使用点的上限完全不同**
 * （头像 2MiB / 插件 20MiB），用 `@fastify/multipart` 要么多一个依赖、要么在两个作用域里
 * 各配一套流式处理。这里保持「Buffer 体 + 显式上限」：
 *  · 只认 `Buffer` 体（`parseAs: 'buffer'` 的 content-type parser 产出）；
 *  · 部件数、部件头长度、整体字节数**三个上限都是入参**（`MultipartLimits`）；
 *  · 只做我们需要的子集（不处理 `Content-Transfer-Encoding`、不解析嵌套 multipart）；
 *  · 任何结构异常 ⇒ `MultipartFormatError`（HTTP 层折成 `400 multipart_invalid`），**不猜**。
 *
 * ## 为什么抽出来（2026‑12 的 MK‑2）
 *
 * 这段逻辑此前长在 `src/domains/profile/avatar.ts` 里，并**同时**被 MK‑2 需要。复制一份的
 * 代价不是几十行代码，而是**两份边界语义**：部件数到上限时到底「允许」还是「拒绝」、
 * 头部超长时算错误还是截断 —— 两处一旦分叉，只有畸形请求的现场才会暴露。
 * 于是把它挪到这里并**参数化上限**，`avatar.ts` 只保留头像专属的判定（magic bytes / 对象键）。
 *
 * @module src/http/multipart
 */

/**
 * multipart 的协议开销上限（边界串 + 各部件头尾的 `CRLF`）。
 *
 * 用途：把 Fastify 的 `bodyLimit` 设在「文件字节上限 + 这点余量」，于是「文件超限」由业务
 * 判据给出**可操作**的 413 文案，而不是让框架在收包阶段就把请求掐掉（那时连部件名都不知道）。
 */
export const MULTIPART_OVERHEAD_BYTES = 16 * 1024

/** 解析上限（都可覆盖，默认见 `DEFAULT_MULTIPART_LIMITS`）。 */
export interface MultipartLimits {
  /** 部件数上限。**语义是「达到即拒」**（见 `parseMultipart` 的末尾断言）。 */
  maxParts: number
  /** 单个部件头部的字节上限（防「无限长的头」把解析器拖住）。 */
  maxPartHeaderBytes: number
}

/** 默认上限：8 个部件、单个部件头 8KiB（与抽离前的头像解析器逐项一致）。 */
export const DEFAULT_MULTIPART_LIMITS: Readonly<MultipartLimits> = {
  maxParts: 8,
  maxPartHeaderBytes: 8 * 1024,
}

/** multipart 结构异常（HTTP 层 ⇒ `400 multipart_invalid`）。 */
export class MultipartFormatError extends Error {
  readonly code = 'multipart_invalid'

  constructor(reason: string) {
    super(`multipart 请求体不合法：${reason}`)
    this.name = 'MultipartFormatError'
  }
}

/** multipart 的一个部件（本仓只关心这几项：字段名、文件名、声明的类型、原始字节）。 */
export interface MultipartPart {
  fieldName: string | null
  filename: string | null
  contentType: string | null
  data: Buffer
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
 * 解析上限的**唯一合并点**（与 `src/gate/unpack.ts` 的 `resolveLimits()` 同一口径）。
 *
 * 上限本身写错（0 / 负数 / 非整数）是**调用方的编程错误**，当场 `RangeError`，
 * 绝不静默当成 0 用 —— 那会让「上限」变成「一律拒收」，而症状离真因很远。
 */
function resolveLimits(partial: Partial<MultipartLimits> | undefined): MultipartLimits {
  const merged: MultipartLimits = {
    maxParts: partial?.maxParts ?? DEFAULT_MULTIPART_LIMITS.maxParts,
    maxPartHeaderBytes:
      partial?.maxPartHeaderBytes ?? DEFAULT_MULTIPART_LIMITS.maxPartHeaderBytes,
  }
  for (const [key, value] of Object.entries(merged)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`multipart 上限 ${key} 必须是正整数（收到 ${String(value)}）`)
    }
  }
  return merged
}

/**
 * 有界解析（**只做够用的子集**）。
 *
 * 行为：按 `--boundary` 切部件，逐件读 `content-disposition` / `content-type`，
 * 部件体是**原始字节**（不做 base64 等传输编码解码）。
 *
 * @param body 已按 `parseAs: 'buffer'` 收到的完整请求体
 * @param boundary `extractBoundary()` 的产物（**必填**，缺失由调用方给 400）
 * @param limits 覆盖任意上限项（部件数 / 部件头长度）
 */
export function parseMultipart(
  body: Buffer,
  boundary: string,
  limits: Partial<MultipartLimits> = {},
): MultipartPart[] {
  const resolved = resolveLimits(limits)
  if (body.byteLength === 0) throw new MultipartFormatError('空请求体')
  if (boundary === '') throw new MultipartFormatError('boundary 为空')

  const delimiter = Buffer.from(`--${boundary}`, 'latin1')
  const crlfDelimiter = Buffer.from(`\r\n--${boundary}`, 'latin1')
  const headerSeparator = Buffer.from('\r\n\r\n', 'latin1')

  const parts: MultipartPart[] = []
  let cursor = body.indexOf(delimiter)
  if (cursor < 0) throw new MultipartFormatError('找不到起始边界')
  cursor += delimiter.byteLength

  while (parts.length < resolved.maxParts) {
    if (body[cursor] === 0x2d && body[cursor + 1] === 0x2d) break // `--` = 结束
    if (body[cursor] === 0x0d && body[cursor + 1] === 0x0a) cursor += 2

    const headerEnd = body.indexOf(headerSeparator, cursor)
    if (headerEnd < 0) throw new MultipartFormatError('部件头未闭合')
    if (headerEnd - cursor > resolved.maxPartHeaderBytes) {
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

  // 「达到上限即拒」而不是「允许恰好 maxParts 个」：越界的请求必须**可区分**，
  // 否则「第 9 个部件被静默丢弃」会让调用方以为字段缺失是客户端没传。
  if (parts.length >= resolved.maxParts) {
    throw new MultipartFormatError(`部件数超过上限 ${resolved.maxParts}`)
  }
  return parts
}

/**
 * 挑出**指定字段名**的文件部件（表单字段名是调用方契约：头像 `avatar|file`、插件 `tarball`）。
 *
 * 找不到就**不猜**（不退回「第一个带 filename 的部件」）：字段名错了是客户端 bug，
 * 静默接受会让「传错字段」看起来成功。
 */
export function pickNamedFilePart(
  parts: readonly MultipartPart[],
  fieldNames: readonly string[],
): MultipartPart | null {
  const named = parts.find(
    (part) =>
      part.filename !== null &&
      part.fieldName !== null &&
      fieldNames.includes(part.fieldName),
  )
  return named ?? null
}

/** 挑出**第一个**带非空 `filename` 的部件（头像的历史口径：不限字段名）。 */
export function pickFirstFilePart(parts: readonly MultipartPart[]): MultipartPart | null {
  return parts.find((part) => part.filename !== null && part.filename !== '') ?? null
}

/** 读一个普通文本字段（无 filename 的部件；缺失 ⇒ `null`）。 */
export function readTextField(
  parts: readonly MultipartPart[],
  fieldName: string,
): string | null {
  const part = parts.find(
    (candidate) =>
      candidate.fieldName === fieldName &&
      (candidate.filename === null || candidate.filename === ''),
  )
  if (part === undefined) return null
  const text = part.data.toString('utf8').trim()
  return text === '' ? null : text
}

/**
 * 把「文件字节上限」折成 Fastify 路由的 `bodyLimit`（协议开销另计的**唯一**算法）。
 *
 * 两个使用点（头像 / 插件上传）都调它：各写一份 `max + 16KiB` 迟早出现一处忘了加
 * 开销，于是「刚好卡在上限的文件」被框架先掐掉，业务判据永远看不到它。
 */
export function multipartBodyLimit(
  fileMaxBytes: number,
  overheadBytes: number = MULTIPART_OVERHEAD_BYTES,
): number {
  if (!Number.isSafeInteger(fileMaxBytes) || fileMaxBytes <= 0) {
    throw new RangeError(`文件字节上限必须是正整数（收到 ${String(fileMaxBytes)}）`)
  }
  return fileMaxBytes + overheadBytes
}