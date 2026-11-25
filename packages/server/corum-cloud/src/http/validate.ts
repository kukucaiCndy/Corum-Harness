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