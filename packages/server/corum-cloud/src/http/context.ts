import { randomUUID } from 'node:crypto'

import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify'
import type { z } from 'zod'

import { userRoleSchema } from '@corum/corum-cloud-contract'

import { apiErrors, REQUEST_ID_HEADER } from './errors.js'

/**
 * 请求上下文：`requestId` + `actor`（当前登录者）+ 请求级结构化 logger。
 *
 * 为什么是「能力接口 + 模块级访问器」而不是往 `FastifyRequest` 上 decorate 一堆字段：
 *  - 后续域路由只该看到自己需要的**能力**（谁在调、这次请求的 id 是什么、日志往哪写），
 *    不该耦合到「谁把这些字段挂上去的」；
 *  - 认证（A-d / A-f / WebSession）尚未落地，`actor` 由各域用 `setActor()` 填入；
 *    没填时 `getActor()` 返回 `null`，`requireActor()` 抛 401 —— 三态分明，不会出现
 *    「读到一个空对象才发现没登录」。
 *
 * `requestId` 的贯穿口径（BE-4②）：`app` 的 `genReqId` 把入站 `x-request-id`（合法时）
 * 或新 UUID 作为 Fastify 的 `request.id` ⇒ **`request.id` 就是 `requestId`**，
 * 于是 logger 的 `reqId`、`request.log` 的 `requestId` 绑定、响应头 `x-request-id`
 * 三处恒等，不需要第三条 id 通道。
 */

/** 请求 id 的响应头名（单一定义在 `errors.ts`，这里转出便于路由侧只 import 一处）。 */
export { REQUEST_ID_HEADER }

/**
 * 可接受的外来 requestId 形状：字母数字开头、允许 `. _ : -`、8–128 字符。
 *
 * 不直接回显任意字符串的理由：响应头会原样发回去，入参必须可打印且无换行
 * （否则是响应头注入面）。不合法就换成新 UUID——**永远有 id**。
 */
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/

/** 新请求 id（UUID v4，`node:crypto`，不引第三方）。 */
export function newRequestId(): string {
  return randomUUID()
}

/** 入站 `x-request-id` ⇒ 可用 id：合法则沿用（便于跨服务/反代串联），否则新生成。 */
export function normalizeRequestId(raw: string | readonly string[] | undefined): string {
  const value = Array.isArray(raw) ? raw[0] : (raw as string | undefined)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (REQUEST_ID_PATTERN.test(trimmed)) return trimmed
  }
  return newRequestId()
}

/** 调用方角色（取值与契约 `userRoleSchema` 同一份，改契约这里跟着报错）。 */
export type ActorRole = z.infer<typeof userRoleSchema>

/** 身份来源：Bearer access token / 网页会话 cookie（api.md 鉴权列的两档）。 */
export type AuthVia = 'bearer' | 'webSession'

/**
 * 已认证的调用方。**只有认证层能构造它**（`normalizeActor` 做运行时校验）。
 *
 * `deviceId` / `sessionId` 允许为 `null`：WebSession 没有设备，Bearer 没有网页会话；
 * 用 `null` 而不是可选字段，是为了让「有没有」在类型层面必须显式判断。
 */
export interface ActorContext {
  readonly userId: string
  readonly role: ActorRole
  readonly via: AuthVia
  readonly deviceId: string | null
  readonly sessionId: string | null
}

/** 一次请求的上下文（在 `onRequest` 建立，存活到响应结束）。 */
export interface RequestContext {
  readonly requestId: string
  /** 请求进入时刻（毫秒）；域内计时用，不要 `Date.now()` 现取。 */
  readonly startedAt: number
  /** 请求级 logger：已绑定 `requestId`（结构化日志注入点）。 */
  readonly log: FastifyBaseLogger
  /** 当前调用方；未认证为 `null`。认证层用 `setActor()` 写入。 */
  actor: ActorContext | null
}

/** 以 request 为键存上下文：请求结束即被 GC，不进全局表、不跨请求泄漏。 */
const contexts = new WeakMap<FastifyRequest, RequestContext>()

/**
 * 取上下文（幂等）。**兜底会现建一份**而不是抛错：
 * 极少数路径（如错误钩子里的非标准请求对象）仍能拿到 id 与 logger，不会因为
 * "钩子没跑到"把本来的业务错误二次变成 500。
 */
export function getRequestContext(request: FastifyRequest): RequestContext {
  const existing = contexts.get(request)
  if (existing !== undefined) return existing
  return createRequestContext(request)
}

function createRequestContext(request: FastifyRequest): RequestContext {
  const requestId =
    typeof request.id === 'string' && request.id !== '' ? request.id : newRequestId()
  // 结构化日志注入点：把 requestId 作为绑定字段挂到**本请求的 logger** 上。
  // `app` 侧已把 Fastify 的 `requestIdLogLabel` 设成 `requestId` ⇒ 框架写的字段与这里
  // child 绑定的字段**同名同值**，合并成一个（不会出现 `reqId` + `requestId` 两份）。
  // 保留 child 绑定的理由：兜底路径（`request.id` 为空 ⇒ 现生成 id）需要能覆盖标签值。
  request.log = request.log.child({ requestId })
  const log = request.log
  const context: RequestContext = { requestId, startedAt: Date.now(), log, actor: null }
  contexts.set(request, context)
  return context
}

/**
 * 运行时校验并构造 actor。`role` 用契约的枚举校验（`'superadmin'` 这类拼写错
 * 在第一次请求就炸，而不是在 RBAC 判断里静默放行）。
 */
export function normalizeActor(input: {
  userId: string
  role: ActorRole
  via: AuthVia
  deviceId?: string | null
  sessionId?: string | null
}): ActorContext {
  const userId = input.userId.trim()
  if (userId === '') {
    throw new Error('normalizeActor: userId 不能为空')
  }
  const role = userRoleSchema.safeParse(input.role)
  if (!role.success) {
    throw new Error(`normalizeActor: 未知角色 ${String(input.role)}（只允许 user | admin）`)
  }
  return {
    userId,
    role: role.data,
    via: input.via,
    deviceId: input.deviceId ?? null,
    sessionId: input.sessionId ?? null,
  }
}

/** 认证层在验签成功后调用；重复调用覆盖（同一请求只会有一个主体）。 */
export function setActor(request: FastifyRequest, actor: ActorContext): void {
  getRequestContext(request).actor = actor
}

/** 当前调用方（未认证 ⇒ `null`）。 */
export function getActor(request: FastifyRequest): ActorContext | null {
  return getRequestContext(request).actor
}

/** 必须是已认证用户，否则 401（统一信封）。 */
export function requireActor(request: FastifyRequest): ActorContext {
  const actor = getActor(request)
  if (actor === null) throw apiErrors.unauthorized()
  return actor
}

/** 必须是 admin，否则 401 / 403（`/admin/**` 的入口闸门）。 */
export function requireAdmin(request: FastifyRequest): ActorContext {
  const actor = requireActor(request)
  if (actor.role !== 'admin') throw apiErrors.forbidden()
  return actor
}

/**
 * 装配请求上下文钩子。
 *
 * - `onRequest`：建上下文（含请求级 logger 绑定）、把 `x-request-id` 写进响应头。
 *   放在 `onRequest` 而**不是** `preHandler`：后面的 `preValidation`/`preHandler`/handler
 *   以及错误钩子都拿得到同一个上下文。
 * - 不再额外挂 `onResponse` 打「请求完成」：框架自带的 `incoming request` /
 *   `request completed` 两条日志用的是同一个 `request.log` ⇒ 已带 `requestId` 与
 *   `responseTime`，再打一条只是把日志体积翻倍。
 *
 * 不加密封装（不经 `app.register`）：钩子要作用于**根实例及其后注册的全部子上下文**，
 * 封装一层反而会漏掉兄弟插件里的路由。
 */
export function installRequestContext(app: FastifyInstance): void {
  app.addHook('onRequest', async (request, reply) => {
    const context = createRequestContext(request)
    // 404 也会走到这里（Fastify 的 404 路由同样执行根实例的 onRequest 钩子）；
    // 保险起见 `installErrorHandling` 里的 404 分支也写一次同一个头（幂等）。
    reply.header(REQUEST_ID_HEADER, context.requestId)
  })
}