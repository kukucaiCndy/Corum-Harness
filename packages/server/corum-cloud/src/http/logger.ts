import type { FastifyServerOptions } from 'fastify'

/**
 * 结构化日志：脱敏名单 + 序列化器 + 与 `AppConfig` 的接线。
 *
 * 三条硬约束（BE-4②③、SEC 线）：
 *  1. **脱敏名单只增不减**：凭据 / 令牌 / cookie / 私钥出现即打码，永不落日志；
 *  2. **`err` 序列化器必须带 `stack`**：500 的判据是「响应里没有堆栈、logger 里有」——
 *     堆栈唯一的合法落点就在这里；
 *  3. **请求日志不整颗打印**：序列化器只留 method/url/ip/id，不碰 body 与 headers
 *     （`redact` 是兜底，不是唯一防线）。
 *
 * `requestId` 的注入**不在这里**：那由 `context.ts` 在 `onRequest` 里给每个请求的 logger
 * 绑定 `{ requestId }`（本模块只管「日志怎么序列化、什么要打码」）。
 */

/** 打码后的占位值（保持响应可读、不泄露长度信息）。 */
export const REDACT_CENSOR = '[redacted]'

/**
 * 脱敏路径（pino `redact.paths` 口径）。
 *
 * 前 4 条随 BE-1 一起落地（`x-csrf-token` 是 WebSession 的 CSRF 双提交头）；
 * 其余是凭据类字段名——按**字段名**兜底，覆盖 `{ password }` / `{ refreshToken }`
 * 这类直接落在日志对象根上的写法。
 */
export const REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-csrf-token"]',
  'res.headers["set-cookie"]',
  'password',
  'passwordHash',
  'password_hash',
  'token',
  'refreshToken',
  'accessToken',
  'privateKey',
  'secret',
  // BE-4 追加：OAuth / S3 / 会话侧同类凭据（字段名兜底，形状与上面一致）
  'authorization',
  'cookie',
  'clientSecret',
  'access_token',
  'refresh_token',
  'sessionHash',
  'ipHashSalt',
]

/** pino `err` 序列化器的产物（`stack` 是必带项——见文件头约束 2）。 */
export type SerializedError = {
  type: string
  message: string
  stack: string
  [key: string]: unknown
}

/**
 * `cause` 链的最大记录深度。
 *
 * 为什么要有上限：`ApiError` 用 `new Error(msg, { cause })` 包住底层异常，而底层异常
 * 自己可能还包着下一个（`fetch` → `undici` → `ECONNRESET`）。① 无上限时一条
 * 循环引用 / 自引用 cause 会让序列化**无限递归**（pino 只会给出一个被截断的
 * `[Circular]`，真实原因全丢）；② 纯链式深度 3~4 已足够定位，再深只是噪音。
 */
const MAX_CAUSE_DEPTH = 5

/** 错误对象上可能携带的、**稳定可枚举**的补充字段（不含自定义结构，避免带出原始入参）。 */
type ErrorWithCode = {
  code?: unknown
  name?: unknown
  message?: unknown
  stack?: unknown
  cause?: unknown
}

/** 单个错误节点的标准字段（`type` 保持 `code` 优先，便于按 `FST_ERR_*` / `ENOENT` 聚合）。 */
function serializeErrorNode(error: unknown): SerializedError {
  if (error instanceof Error) {
    const code = (error as ErrorWithCode).code
    return {
      type: typeof code === 'string' ? code : error.name,
      message: error.message,
      stack: error.stack ?? `${error.name}: ${error.message}`,
      /** 原始 `code` 单列（`type` 会把非字符串 code 忽略掉，这里保住数值 code）。 */
      ...(code === undefined ? {} : { code }),
    }
  }
  return { type: 'unknown', message: String(error), stack: '' }
}

/**
 * 错误序列化：记录**整条 `cause` 链**（限深 `MAX_CAUSE_DEPTH`）的标准字段
 * （`name` / `message` / `stack` / `code`）。
 *
 * 为什么必须沿 cause 走：`apiErrors.internal(cause)` 的**对外文案恒为固定值**，
 * 真实原因只存在于 `cause` 里 —— 序列化器不在 cause 上走，等于「5xx 不泄露」变成
 * 「5xx 完全不可诊断」。
 *
 * 三条约束：
 *  1. **不遍历自定义字段**：异常上挂的结构化数据可能是入参原文（口令、token）；
 *  2. 链上的每个节点都是**扁平的标准字段**（`cause` 换成 `cause` 数组之外的兄弟键
 *     `cause: {...}`，深度最多 5 层）；
 *  3. 循环引用就地截断（`seen` 集合按对象身份判）。
 */
export function serializeError(error: unknown): SerializedError {
  const root = serializeErrorNode(error)
  const seen = new Set<unknown>([error])
  let cursor = typeof error === 'object' && error !== null ? (error as ErrorWithCode).cause : undefined
  let node: SerializedError = root
  let depth = 0
  while (cursor !== undefined && cursor !== null && depth < MAX_CAUSE_DEPTH) {
    // 循环引用（`a.cause = a`，或 a→b→a）：停在这里，不留悬空引用
    if (typeof cursor === 'object' && seen.has(cursor)) {
      node.cause = '[circular]'
      break
    }
    if (typeof cursor === 'object') seen.add(cursor)
    const child = serializeErrorNode(cursor)
    node.cause = child
    node = child
    cursor = typeof cursor === 'object' ? (cursor as ErrorWithCode).cause : undefined
    depth += 1
  }
  if (cursor !== undefined && cursor !== null && depth >= MAX_CAUSE_DEPTH) {
    // 明确记录「真实原因没记全」，而不是静默截断
    node.cause = '[truncated: cause chain deeper than 5]'
  }
  return root
}

/** 序列化器看到的请求（只声明真的要用到的字段；`http.IncomingMessage` 结构上满足它）。 */
type RequestLogView = {
  id?: string
  method?: string
  url?: string
  ip?: string
}

/** 请求日志行（**不含** body / headers / query）。 */
type RequestLogLine = {
  id: string
  method?: string
  url?: string
  ip?: string
}

/** 序列化器看到的响应。 */
type ResponseLogView = {
  statusCode?: number | string
}

/** 响应日志行（只留状态码）。 */
type ResponseLogLine = {
  statusCode: number | string
}

/** 日志的 `base` 绑定（每行都带：多服务聚合时用来分组、发版后能区分版本）。 */
type LoggerBase = {
  service: string
  version: string
}

function serializeRequest(request: RequestLogView): RequestLogLine {
  // `exactOptionalPropertyTypes` 下不能把 `undefined` 赋给可选字段 ⇒ 逐个只在有时才写
  const line: RequestLogLine = { id: typeof request.id === 'string' ? request.id : '' }
  if (request.method !== undefined) line.method = request.method
  if (request.url !== undefined) line.url = request.url
  if (request.ip !== undefined) line.ip = request.ip
  return line
}

function serializeResponse(reply: ResponseLogView): ResponseLogLine {
  return { statusCode: reply.statusCode ?? 0 }
}

/**
 * `Fastify({ logger })` 的选项形状（**结构等价于** fastify 的
 * `FastifyLoggerOptions & PinoLoggerOptions`，但不 import pino）。
 *
 * 为什么不 import pino 的类型：`pino` 不是本包的直接依赖（fastify 传递依赖），
 * 而 fastify 根导出**没有** `PinoLoggerOptions`（它只在内部 import 后用于交集）。
 * 于是这里声明结构，由 `buildApp` 处的赋值做类型校验。
 */
export interface HttpLoggerOptions {
  level: string
  base: LoggerBase
  redact: { paths: string[]; censor: string }
  serializers: {
    req: (request: RequestLogView) => RequestLogLine
    res: (reply: ResponseLogView) => ResponseLogLine
    err: (error: unknown) => SerializedError
  }
}

/** 编译期确认上面的结构确实能交给 `Fastify({ logger })`（结构变更会在这里报错）。 */
type FastifyLoggerOptionSlot = NonNullable<FastifyServerOptions['logger']>
const _loggerOptionsAreAssignable = (_value: HttpLoggerOptions): FastifyLoggerOptionSlot => _value
void _loggerOptionsAreAssignable

export interface HttpLoggerInput {
  /** `config.logLevel`（pino level 名：trace/debug/info/warn/error/fatal/silent）。 */
  level: string
  /** `config.service`（进每条日志的 `base`）。 */
  service: string
  /** `config.version`（同上）。 */
  version: string
}

/**
 * 构造 `Fastify({ logger })` 的选项对象。
 *
 * 不引 `pino-pretty`：dev 态要好看就用 `| pino-pretty` 管道（YAGNI，且它是额外依赖）。
 */
export function buildHttpLoggerOptions(input: HttpLoggerInput): HttpLoggerOptions {
  return {
    level: input.level,
    base: { service: input.service, version: input.version },
    redact: { paths: [...REDACT_PATHS], censor: REDACT_CENSOR },
    serializers: {
      req: serializeRequest,
      res: serializeResponse,
      err: serializeError,
    },
  }
}