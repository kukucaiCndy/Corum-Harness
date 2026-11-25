import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { z } from 'zod'

import type { CloudError, CloudErrorEnvelope } from '@corum/corum-cloud-contract'

/**
 * 统一错误层：错误码登记表 + `ApiError` + `{ error: { code, message, details? } }` 信封
 * + Fastify 的 `setErrorHandler` / `setNotFoundHandler`。
 *
 * 口径来源：`docs/user-management/reference/api.md` 统一约定（**成功裸 JSON、失败一律信封**）
 * 与 `docs/user-management/steps/step-01-backend-foundation.md` BE-4 验收判据：
 *   ① 非法入参 ⇒ `400 {error:{code,message,details}}`，`details` 指到字段路径；
 *   ③ 未捕获异常 ⇒ 500 且**响应里没有堆栈**（堆栈只进 logger）。
 *
 * 设计约束（给后续业务路由的约定，别绕开）：
 *  - 域内一切「预期内的失败」抛 `ApiError`（或 `apiErrors.*` 工厂），**不要**手写
 *    `reply.code(4xx).send(...)`——绕过本层就等于绕过信封与日志；
 *  - `details` 的 open-record 形状由契约层开放（`cloudErrorDetailsSchema`），但校验类
 *    拒因**必须**含 `path` 与 `issues`（见 `ValidationDetails`），桌面侧按它定位字段；
 *  - 5xx 的 `message` 一律替换为固定文案：本层永不复述内部异常文本（防堆栈/SQL 片段外泄）。
 */

/** 通用错误码登记表（api.md 未逐个点名的通用码统一在这里）。 */
export const ERROR_CODES = {
  badRequest: 'bad_request',
  validationFailed: 'validation_failed',
  unauthorized: 'unauthorized',
  forbidden: 'forbidden',
  notFound: 'not_found',
  methodNotAllowed: 'method_not_allowed',
  conflict: 'conflict',
  payloadTooLarge: 'payload_too_large',
  unsupportedMediaType: 'unsupported_media_type',
  unprocessableEntity: 'unprocessable_entity',
  rateLimited: 'rate_limited',
  internal: 'internal_error',
  serviceUnavailable: 'service_unavailable',
} as const

export type HttpErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES]

/** 5xx 的对外固定文案（内部异常文本只进日志）。 */
const INTERNAL_MESSAGE = '服务器内部错误，请稍后重试'

/** 校验目标（`details.path` 的前缀；zod 校验与 Fastify schema 校验共用同一套命名）。 */
export type ValidateTarget = 'body' | 'query' | 'params'

/** 单条字段级拒因。 */
export interface FieldIssue {
  /** 点号路径，含目标前缀：`body.email` / `query.limit` / `params.deviceId`。 */
  path: string
  message: string
  /** zod 的 issue code（`invalid_type` / `too_small` …）或 Fastify 的 keyword。 */
  code: string
}

/**
 * 校验类 400 的 `details`。
 *
 * `path` = 第一条 issue 的字段路径（桌面侧「滚到第一个错字段」用它），`issues` = 全量，
 * `target` = 出错的那一段入参（同一个 400 里可能同时有 body 与 query 的错）。
 */
export type ValidationDetails = {
  target: ValidateTarget
  path: string
  issues: FieldIssue[]
}

/** 统一信封里 `error.details` 的开放形状（与契约 `cloudErrorDetailsSchema` 同口径）。 */
export type ErrorDetails = Record<string, unknown>

export interface ApiErrorInput {
  /** HTTP 状态码（**必须是 400..599**；越界在构造期就炸，见 `ApiError`）。 */
  status: number
  /** `error.code`（取自 `ERROR_CODES` 或契约里点名的域码）。 */
  code: string
  /** `error.message`（4xx 直接外发；5xx 由本层替换为固定文案）。 */
  message: string
  details?: ErrorDetails
  cause?: unknown
}

/**
 * 预期内的失败：抛它，由 `installErrorHandling` 折成统一信封。
 *
 * 带 `statusCode` 是刻意为之——Fastify 的错误处理与 `@fastify/*` 错误都按这个字段分流；
 * 同时 `name` 保持 `ApiError`，日志里能一眼区分「业务拒绝」与「真崩了」。
 *
 * **状态码必须是 400..599，构造期硬校验**：`status: 200` 会让错误层走
 * 「status < 500 ⇒ 原样外发业务文案」的分支，于是 `throw apiErrors.…(200)` 这类笔误
 * 会把一次失败**伪装成成功**（响应码 200 但 body 是错误信封，桌面侧按 JSON 解析骗过
 * 类型检查）；`status: 0` / `999` 则会落到 `reply.code()` 抛 `FST_ERR_INVALID_STATUS`，
 * 把一个域错误变成 500。两种都必须在写错的那一行当场炸，而不是请求期才现形。
 */
export class ApiError extends Error {
  readonly statusCode: number
  readonly code: string
  readonly details: ErrorDetails | undefined

  constructor(input: ApiErrorInput) {
    super(input.message, input.cause === undefined ? undefined : { cause: input.cause })
    this.name = 'ApiError'
    if (!Number.isInteger(input.status) || input.status < 400 || input.status > 599) {
      throw new RangeError(
        `ApiError 的 status 必须是 400..599 的整数（收到 ${String(input.status)}，code=${input.code}）`,
      )
    }
    this.statusCode = input.status
    this.code = input.code
    this.details = input.details
  }
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError
}

function makeError(
  status: number,
  code: string,
  message: string,
  details?: ErrorDetails,
): ApiError {
  return details === undefined
    ? new ApiError({ status, code, message })
    : new ApiError({ status, code, message, details })
}

/**
 * 通用工厂：状态码与错误码都自己给的场合（域码如 `name_reserved` / `gate_failed`）。
 * 域内绝大多数情况用下面的 `apiErrors.*` 快捷工厂即可。
 */
export function createApiError(
  status: number,
  code: string,
  message: string,
  details?: ErrorDetails,
): ApiError {
  return makeError(status, code, message, details)
}

/** `ApiError` 工厂：域内直接用，避免各写一份状态码/错误码。 */
export const apiErrors = {
  badRequest(message: string, details?: ErrorDetails): ApiError {
    return makeError(400, ERROR_CODES.badRequest, message, details)
  },
  validationFailed(details: ValidationDetails, message = '入参校验失败'): ApiError {
    return makeError(400, ERROR_CODES.validationFailed, message, details)
  },
  unauthorized(message = '未认证或凭证已失效'): ApiError {
    return makeError(401, ERROR_CODES.unauthorized, message)
  },
  forbidden(message = '无权访问该资源'): ApiError {
    return makeError(403, ERROR_CODES.forbidden, message)
  },
  notFound(message = '资源不存在'): ApiError {
    return makeError(404, ERROR_CODES.notFound, message)
  },
  methodNotAllowed(message = '不支持该请求方法'): ApiError {
    return makeError(405, ERROR_CODES.methodNotAllowed, message)
  },
  conflict(message = '与现有状态冲突', details?: ErrorDetails): ApiError {
    return makeError(409, ERROR_CODES.conflict, message, details)
  },
  payloadTooLarge(message = '请求体超过大小上限'): ApiError {
    return makeError(413, ERROR_CODES.payloadTooLarge, message)
  },
  unsupportedMediaType(message = '不支持的 Content-Type'): ApiError {
    return makeError(415, ERROR_CODES.unsupportedMediaType, message)
  },
  unprocessable(message = '内容未通过校验', details?: ErrorDetails): ApiError {
    return makeError(422, ERROR_CODES.unprocessableEntity, message, details)
  },
  rateLimited(message = '请求过于频繁，请稍后重试', details?: ErrorDetails): ApiError {
    return makeError(429, ERROR_CODES.rateLimited, message, details)
  },
  /**
   * 500。**不接受自定义对外文案**：5xx 的 `message` 恒为固定文案（防内部细节外泄），
   * 原始异常放进 `cause` 只进日志。
   */
  internal(cause?: unknown): ApiError {
    return cause === undefined
      ? makeError(500, ERROR_CODES.internal, INTERNAL_MESSAGE)
      : new ApiError({ status: 500, code: ERROR_CODES.internal, message: INTERNAL_MESSAGE, cause })
  },
} as const

/**
 * 组装统一信封。`details` 缺席时不写这个键（省得线上出现 `details: undefined` 与
 * `details: {}` 两种"空"让桌面侧多一条分支）。
 */
export function errorEnvelope(error: CloudError): CloudErrorEnvelope {
  const body: CloudError =
    error.details === undefined
      ? { code: error.code, message: error.message }
      : { code: error.code, message: error.message, details: error.details }
  return { error: body }
}

/** 由状态码兜底出通用错误码（Fastify / 插件抛出的、没带 code 的错误走这里）。 */
export function statusToErrorCode(status: number): string {
  switch (status) {
    case 400:
      return ERROR_CODES.badRequest
    case 401:
      return ERROR_CODES.unauthorized
    case 403:
      return ERROR_CODES.forbidden
    case 404:
      return ERROR_CODES.notFound
    case 405:
      return ERROR_CODES.methodNotAllowed
    case 409:
      return ERROR_CODES.conflict
    case 413:
      return ERROR_CODES.payloadTooLarge
    case 415:
      return ERROR_CODES.unsupportedMediaType
    case 422:
      return ERROR_CODES.unprocessableEntity
    case 429:
      return ERROR_CODES.rateLimited
    case 503:
      return ERROR_CODES.serviceUnavailable
    default:
      return status >= 500 ? ERROR_CODES.internal : ERROR_CODES.badRequest
  }
}

function joinPath(segments: readonly PropertyKey[]): string {
  return segments.map((segment) => String(segment)).join('.')
}

/** zod 拒因 ⇒ `ValidationDetails`（`path` 带目标前缀，如 `body.email`）。 */
export function validationDetailsFromZod(
  error: z.ZodError,
  target: ValidateTarget,
): ValidationDetails {
  const issues: FieldIssue[] = error.issues.map((issue) => {
    const fieldPath = joinPath(issue.path)
    return {
      path: fieldPath === '' ? target : `${target}.${fieldPath}`,
      message: issue.message,
      code: issue.code,
    }
  })
  if (issues.length === 0) {
    return { target, path: target, issues: [] }
  }
  return { target, path: firstFieldPath(issues, target), issues }
}

/** Fastify 内建 schema 校验的 `error.validation` 条目（ajv 形状，只列本层用到的字段）。 */
export interface FastifyValidationItem {
  instancePath?: string
  schemaPath?: string
  keyword?: string
  message?: string
  /** ajv 的附加参数：`required` 的 `missingProperty` / `additionalProperties` 的 `additionalProperty`。 */
  params?: {
    missingProperty?: unknown
    additionalProperty?: unknown
    [key: string]: unknown
  }
}

/**
 * 第一条**指向具体字段**的 issue 路径；全都只指到目标段时退回 `target`。
 *
 * 存在理由：ajv 的 `required` 拒因 `instancePath` 是空串（错的是整个对象），直接取
 * 第一条会让桌面侧失去定位能力——所以优先挑带字段段的，挑不到才用目标段兜底。
 */
function firstFieldPath(issues: readonly FieldIssue[], target: ValidateTarget): string {
  const fieldIssue = issues.find((issue) => issue.path !== target && issue.path !== '')
  return fieldIssue?.path ?? (issues[0]?.path ?? target)
}

/** ajv issue ⇒ 字段路径（补上 `required` / `additionalProperties` 藏在 `params` 里的字段名）。 */
function fastifyItemFieldPath(item: FastifyValidationItem): string {
  const base = pointerToFieldPath(item.instancePath)
  const missing = item.params?.missingProperty
  const additional = item.params?.additionalProperty
  if (item.keyword === 'required' && typeof missing === 'string') {
    return base === '' ? missing : `${base}.${missing}`
  }
  if (item.keyword === 'additionalProperties' && typeof additional === 'string') {
    return base === '' ? additional : `${base}.${additional}`
  }
  return base
}

/** Fastify/ajv 的 `instancePath`（JSON Pointer）⇒ 点号路径。 */
function pointerToFieldPath(instancePath: string | undefined): string {
  if (instancePath === undefined || instancePath === '') return ''
  return instancePath
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => segment.replaceAll('~1', '/').replaceAll('~0', '~'))
    .join('.')
}

/**
 * 从 Fastify 的错误文本里认出校验目标（`body/email must be string` ⇒ `body`）。
 *
 * 存在理由：Fastify/ajv 的 `instancePath` **不含**目标段，而后续业务路由若用 Fastify
 * schema（而不是 zod）声明入参，桌面侧仍要拿到 `body.` 前缀才能定位字段 ⇒ 这里补齐。
 */
function inferValidateTarget(message: string | undefined): ValidateTarget {
  if (message === undefined) return 'body'
  const head = message.split('/')[0]?.trim()
  if (head === 'query' || head === 'querystring') return 'query'
  if (head === 'params') return 'params'
  return 'body'
}

/**
 * Fastify 内建校验的拒因 ⇒ `ValidationDetails`。
 *
 * 保留它是因为「**避免与后续业务 Fastify schema 冲突**」：本层不逼业务二选一——
 * zod 校验（`src/http/validate.ts`）与 Fastify 的 route schema 两条路都必须折成同一个信封。
 */
export function validationDetailsFromFastify(
  validation: readonly FastifyValidationItem[] | undefined,
  target: ValidateTarget,
): ValidationDetails {
  const issues: FieldIssue[] = (validation ?? []).map((item) => {
    const fieldPath = fastifyItemFieldPath(item)
    return {
      path: fieldPath === '' ? target : `${target}.${fieldPath}`,
      message: item.message ?? '入参不合法',
      code: item.keyword ?? 'invalid',
    }
  })
  if (issues.length === 0) {
    return { target, path: target, issues: [] }
  }
  return { target, path: firstFieldPath(issues, target), issues }
}

/** Fastify 侧错误的最小结构（不引 `@fastify/error`，避免多一个耦合面）。 */
interface ErrorLike {
  statusCode?: unknown
  code?: unknown
  message?: unknown
  validation?: readonly FastifyValidationItem[]
}

function asErrorLike(value: unknown): ErrorLike | null {
  return typeof value === 'object' && value !== null ? (value as ErrorLike) : null
}

function readStatus(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599
    ? value
    : null
}

/**
 * 任意抛出物 ⇒ `{ status, envelope }`。**这是响应体的唯一出口**：
 * 5xx 一律丢掉原始 message（不泄露内部细节），堆栈只留给 logger。
 */
export function toErrorEnvelope(error: unknown): { status: number; envelope: CloudErrorEnvelope } {
  if (error instanceof ApiError) {
    const status = error.statusCode
    if (status >= 500) {
      return { status, envelope: errorEnvelope({ code: error.code, message: INTERNAL_MESSAGE }) }
    }
    return {
      status,
      envelope:
        error.details === undefined
          ? errorEnvelope({ code: error.code, message: error.message })
          : errorEnvelope({ code: error.code, message: error.message, details: error.details }),
    }
  }

  const like = asErrorLike(error)
  const status = readStatus(like?.statusCode)

  if (like !== null && status !== null && status < 500) {
    const message = typeof like.message === 'string' && like.message !== '' ? like.message : '请求不合法'
    // Fastify / ajv 的入参校验错误：折成与 zod 同一形状（details 带 path + issues）
    if (status === 400 && Array.isArray(like.validation) && like.validation.length > 0) {
      const target = inferValidateTarget(typeof like.message === 'string' ? like.message : undefined)
      return {
        status,
        envelope: errorEnvelope({
          code: ERROR_CODES.validationFailed,
          message,
          details: validationDetailsFromFastify(like.validation, target),
        }),
      }
    }
    const code =
      typeof like.code === 'string' && like.code !== '' && !like.code.startsWith('FST_')
        ? like.code
        : statusToErrorCode(status)
    return { status, envelope: errorEnvelope({ code, message }) }
  }

  const fallbackStatus = status ?? 500
  return {
    status: fallbackStatus,
    envelope: errorEnvelope({ code: statusToErrorCode(fallbackStatus), message: INTERNAL_MESSAGE }),
  }
}

/** 请求 id 的响应头名（与 `context.ts` 同一常量；此处内联避免两模块循环依赖）。 */
export const REQUEST_ID_HEADER = 'x-request-id'

/**
 * 直接发信封（healthz 之外的**所有**失败出口都走这里或错误钩子）。
 *
 * 这里只用 `request.id`：它就是 context 层的 `requestId`（`app` 的 `genReqId` 定死），
 * 因此本模块**不依赖** `context.ts`（两模块互相 import 会被 ESM 循环初始化咬到）。
 */
export function sendError(request: FastifyRequest, reply: FastifyReply, error: unknown): void {
  const { status, envelope } = toErrorEnvelope(error)
  reply.header(REQUEST_ID_HEADER, request.id)
  reply.code(status)
  reply.send(envelope)
}

/**
 * 装配错误层：404 与未捕获异常都返回统一信封。
 *
 * 顺序无关（`setErrorHandler` / `setNotFoundHandler` 都是实例级注册），但必须在
 * **业务路由注册之前**调用，供后者直接 `throw apiErrors.*`。
 */
export function installErrorHandling(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => {
    // 404 也走信封；文案不复述 URL（避免把查询串里的敏感值回显到响应体）
    reply.header(REQUEST_ID_HEADER, request.id)
    reply.code(404)
    reply.send(
      errorEnvelope({
        code: ERROR_CODES.notFound,
        message: `路由不存在：${request.method}`,
      }),
    )
  })

  app.setErrorHandler((error, request, reply) => {
    const { status, envelope } = toErrorEnvelope(error)

    if (status >= 500) {
      // 堆栈只进这里（`err` 序列化器会带上 stack），响应体里没有
      request.log.error({ err: error }, '未捕获异常')
    } else {
      request.log.warn(
        { statusCode: status, errorCode: envelope.error.code, details: envelope.error.details },
        '请求被拒绝',
      )
    }

    if (reply.sent) return
    reply.header(REQUEST_ID_HEADER, request.id)
    reply.code(status)
    reply.send(envelope)
  })
}