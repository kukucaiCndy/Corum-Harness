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

/**
 * 错误序列化：保留 `type`（Fastify 的 `code` 优先，便于按 `FST_ERR_*` 聚合）、
 * `message`、`stack`。**不遍历自定义字段**——异常上挂的结构化数据可能是入参原文。
 */
function serializeError(error: unknown): SerializedError {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return {
      type: typeof code === 'string' ? code : error.name,
      message: error.message,
      stack: error.stack ?? `${error.name}: ${error.message}`,
    }
  }
  return { type: 'unknown', message: String(error), stack: '' }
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