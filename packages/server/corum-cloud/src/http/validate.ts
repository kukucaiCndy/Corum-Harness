import type { FastifyRequest } from 'fastify'
import type { z } from 'zod'

import { apiErrors, validationDetailsFromZod, type ValidateTarget } from './errors.js'

/**
 * zod 入参校验（T-7：**所有入参走 zod**）。
 *
 * 为什么是「显式 parse」而不是 Fastify route schema：
 *  - Fastify 的 schema 校验器固定挂在 ajv 上，schema 用 JSON Schema 写，同一份契约就要
 *    翻译一次 ⇒ 双端字段口径会分叉（契约层 `@corum/corum-cloud-contract` 才是唯一事实源）；
 *  - zod 是契约层的原生格式，`z.infer` 直接在 handler 里给出出参类型，零翻译。
 *
 * 但本层**不封锁** Fastify schema：`errors.ts` 的 `toErrorEnvelope` 已经把 ajv 的
 * `error.validation` 折成与 zod **同一形状**的 400 信封 ⇒ 后续某域若确实需要
 * （例如 multipart 或性能敏感路径），两条路并存也不会给桌面侧多出一条分支。
 *
 * 失败一律 `throw apiErrors.validationFailed(...)` ⇒ `400 { error: { code, message,
 * details } }`，`details.path` 指到第一个出错字段、`details.issues` 给全量（BE-4①）。
 */

/** 读指定的入参段（`request.query` 等在 Fastify 里是 `unknown`，这里统一收口）。 */
function readTarget(request: FastifyRequest, target: ValidateTarget): unknown {
  switch (target) {
    case 'body':
      return request.body
    case 'query':
      return request.query
    case 'params':
      return request.params
    default: {
      const exhaustive: never = target
      return exhaustive
    }
  }
}

/**
 * 解析并校验；不合法就抛 400 信封（`details` 含 `target`/`path`/`issues`）。
 *
 * 出参类型是 `z.output<S>`：schema 里用了 `z.coerce` / `.transform()` 时，handler
 * 拿到的是**转换后**的值（`query.limit` 从字符串变数字），不是入参原文。
 */
export function parseInput<S extends z.ZodType>(
  schema: S,
  value: unknown,
  target: ValidateTarget,
): z.output<S> {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  throw apiErrors.validationFailed(validationDetailsFromZod(result.error, target))
}

/** 校验 `request.body`（POST/PATCH 的 JSON 入参）。 */
export function validateBody<S extends z.ZodType>(
  request: FastifyRequest,
  schema: S,
): z.output<S> {
  return parseInput(schema, request.body, 'body')
}

/** 校验 `request.query`（字符串来源，契约里的分页 schema 已用 `z.coerce`）。 */
export function validateQuery<S extends z.ZodType>(
  request: FastifyRequest,
  schema: S,
): z.output<S> {
  return parseInput(schema, request.query, 'query')
}

/** 校验 `request.params`（路径参数，如 `:deviceId` / `:publisherName`）。 */
export function validateParams<S extends z.ZodType>(
  request: FastifyRequest,
  schema: S,
): z.output<S> {
  return parseInput(schema, request.params, 'params')
}

/**
 * 预编译一个「请求 ⇒ 入参」的读取器，供**同一个 schema 在多个路由复用**
 * （典型：分页 query 出现在 7 个列表端点）。
 *
 *   const readPage = createValidator(pageQuerySchema, 'query')
 *   const { limit, offset } = readPage(request)
 */
export function createValidator<S extends z.ZodType>(
  schema: S,
  target: ValidateTarget,
): (request: FastifyRequest) => z.output<S> {
  return (request: FastifyRequest) => parseInput(schema, readTarget(request, target), target)
}

/**
 * 空体合法的 body 校验（SEC‑5① 的例外形态之一）。
 *
 * `POST /auth/logout`（`{refreshToken?, allDevices?}`）与 `DELETE /account`（`{password?,
 * reason?}`）**允许完全没有请求体**：两个 schema 的字段全是 optional，所以「没有 body」
 * 必须与「body 是 `{}`」走同一条判定（否则同一语义会因为客户端发不发 `{}` 分成两种结果）。
 *
 * 收进这里而不是在路由里 `request.body` 裸判，是为了让 SEC‑5① 的 grep 判据成立：
 * `request.*` 的裸读只允许出现在本文件。
 */
export function validateOptionalBody<S extends z.ZodType>(
  request: FastifyRequest,
  schema: S,
): z.output<S> {
  const raw: unknown = request.body
  const value = raw === undefined || raw === null || typeof raw !== 'object' ? {} : raw
  return parseInput(schema, value, 'body')
}

/**
 * 读 **multipart 原始 Buffer**（SEC‑5① 的例外形态之二）。
 *
 * `POST /me/avatar` 与 `POST /plugins` 的 tarball 上传是 `multipart/form-data`：编码层
 * （`http/multipart.ts`）手工切部件，zod 在这里没有可 parse 的结构，所以 body 只能是
 * 原始 `Buffer`。**这是「不走 zod」的唯一豁免**，因此把读点收在本文件，路由侧不再出现
 * `request.body`。
 *
 * `fieldHint` 只用于 400 文案（各端点的字段名不同），行为与状态码逐字保持原样。
 */
export function readMultipartBody(request: FastifyRequest, fieldHint: string): Buffer {
  const body: unknown = request.body
  if (!Buffer.isBuffer(body)) {
    throw apiErrors.badRequest(`需要 multipart/form-data 请求体（字段名 ${fieldHint}）`)
  }
  return body
}

/**
 * 读 `/*` 通配段的捕获值（SEC‑5① 的例外形态之三）。
 *
 * 三处用法（`GET /market/plugins/*`、`GET /avatars/*`、registry 的 `GET /*`）都是长尾
 * 路径，zod 的 params schema 对 `*` 没有有意义的约束 ⇒ 由调用方决定「空串折 404」还是
 * 「空串折 400」。返回 `undefined` 表示**没有通配段**（不是空串）。
 */
export function readWildcardSegment(request: FastifyRequest): string | undefined {
  const params: unknown = request.params
  if (params === null || typeof params !== 'object') return undefined
  const value = (params as Record<string, unknown>)['*']
  return typeof value === 'string' ? value : undefined
}

/**
 * 读**未经校验**的请求体原文（CSRF 令牌提取专用）。
 *
 * CSRF 必须在入参校验**之前**取 `_csrf` 字段（校验失败也要能返回同形的 400 带新令牌），
 * 所以这一处必然拿不到 zod 的输出。只此一个消费者。
 */
export function readRawBody(request: FastifyRequest): unknown {
  return request.body
}

/**
 * HTML 表单字段读取（web 面，`application/x-www-form-urlencoded`）。
 *
 * 只认字符串；数组/对象/数字一律当空 —— 表单不该出现这些形态，也不该因此 500。
 * 三个 web 路由文件原本各自复制了一份同样的 `formValue(body, key)`，收成一处后
 * 表单面也不再出现 `request.body` 裸读。
 */
export function readFormField(request: FastifyRequest, key: string): string {
  return readStringField(request.body, key)
}

/** HTML 面的 query 参数读取（同样只认字符串）。 */
export function readFormQuery(request: FastifyRequest, key: string): string {
  return readStringField(request.query, key)
}

/** HTML 面的路径参数读取（`/admin/plugins/:pluginId/:version`、`/error/:code` 等）。 */
export function readPathParam(request: FastifyRequest, key: string): string {
  return readStringField(request.params, key)
}

/** 从一个「可能是对象」的入参段里取字符串字段（取不到 ⇒ 空串）。 */
function readStringField(container: unknown, key: string): string {
  if (container === null || typeof container !== 'object') return ''
  const value = (container as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

/** 三段入参的组合读取器（一个 handler 里同时校 body + query 时省三行样板）。 */
export function createInputReader(schemas: {
  body?: z.ZodType
  query?: z.ZodType
  params?: z.ZodType
}): (request: FastifyRequest) => {
  body: unknown
  query: unknown
  params: unknown
} {
  return (request: FastifyRequest) => ({
    body: schemas.body === undefined ? request.body : parseInput(schemas.body, request.body, 'body'),
    query:
      schemas.query === undefined ? request.query : parseInput(schemas.query, request.query, 'query'),
    params:
      schemas.params === undefined
        ? request.params
        : parseInput(schemas.params, request.params, 'params'),
  })
}