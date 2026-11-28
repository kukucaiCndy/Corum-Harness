import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { ConfigError } from '../config.js'

/**
 * 传输与浏览器面安全头（SEC‑3）。
 *
 * 四件事，一个装配点（`installSecurityHeaders()`，在 `src/app.ts` 里早于所有路由注册）：
 *
 *  ① **http → https 308**（SEC‑3①）。判据只吃 `x-forwarded-proto`：
 *     - 该头**存在**且值为 `http`（或 `ws`）⇒ 308 到 `https://<Host><原 url>`；
 *     - 该头**不存在** ⇒ 视为**直连**（dev / 内网 / 测试注入），**不重定向**——
 *       服务端无法凭空知道「客户端看到的是 https」，靠猜会把 dev 与自己打成重定向循环；
 *     - 该头是 `https`/`wss` ⇒ 不重定向。
 *
 *     为什么读这个头**不违反** SEC‑1 的 `trustProxy: false`：那个开关管的是
 *     **`request.ip` 的来源**（X‑Forwarded‑For 可伪造 ⇒ 伪造限流维度），而本函数只把
 *     「协议」这一个信息用于**跳转决策**，不参与身份/限流/审计的任何判定。`trustProxy`
 *     保持 `false`，`request.ip` 仍是 TCP 对端地址。部署侧的口径写在 README
 *     「传输与浏览器面安全头」一节：**反代必须用 `$scheme` 覆盖（不是追加）该头**，
 *     否则 http 请求到不了 308 分支（漏注入 / 追加多值都会让判定失真，见下方
 *     `firstHeaderValue` 的取左值理由）。
 *
 *  ② **HSTS**（SEC‑3②）：`max-age` 默认 31536000（1 年），可由 `HSTS_MAX_AGE_SECONDS`
 *     覆盖。**只在 https 有效的响应上下发**：按 RFC 6797 §8.1，UA 对非安全传输上的
 *     HSTS 头一律忽略，明文响应上带它只是噪音 —— 更重要的是「只在 https 上下发」本身
 *     就是一条可断言的判据（`curl -I` 对比 http/https 两条）。
 *
 *  ③ **CORS**（SEC‑3③）：桌面客户端的出网在 **host 进程**（Node 侧 fetch，无浏览器
 *     同源策略），所以**默认不放行任何浏览器 origin** —— 我们不设
 *     `Access-Control-Allow-Origin`（"没有头" 就是 "全拒"，比放行 `*` 安全一个量级）。
 *     真要给某个浏览器面（例如运维用的 admin 页跨域调 API）开口子，用
 *     `CORS_ALLOWED_ORIGINS` 列**完整白名单**；`*` 在配置解析期**直接拒绝**
 *     （见 `resolveSecurityHeadersConfig`），不可能被写成通配。
 *
 *  ④ **admin / 网页面的 CSP**（SEC‑3④）：所有 `text/html` 响应下发
 *     `Content-Security-Policy`（`default-src 'self'` 起头）。**下发的判据是响应的
 *     content-type**，不是"路由在哪个文件"—— 于是页面、页面里的 HTML 错误页、
 *     以及将来任何新页面都自动带上，不会出现"新加一页忘了加头"。
 *     `style-src` 必须带 `'unsafe-inline'`：D‑1 定稿「无前端构建链」，样式内联在
 *     `<style>` 里（`src/web/templates.ts`）；`script-src` **不带** `'unsafe-inline'`
 *     且页面里**零 `<script>`**（WEB‑1 / 审核后台的口径，`test/security-headers.spec.ts`
 *     扫页面原文证）。
 *
 * 本文件**不引 helmet / @fastify/cors**：要的就是这四个语义，第三方插件会把
 * 「哪些头开了、开成什么值」藏进选项树，而这里每一条都要能被判据逐行读到。
 */

/** 反代协议头（唯一读取点）。 */
export const FORWARDED_PROTO_HEADER = 'x-forwarded-proto'

/** https 跳转的状态码：308 = 保留方法与请求体（307 的永久版，RFC 7538）。 */
export const HTTPS_REDIRECT_STATUS_CODE = 308

/** HSTS 的默认 `max-age`（1 年；SEC‑3② 的「合理 max-age」）。 */
export const DEFAULT_HSTS_MAX_AGE_SECONDS = 31_536_000

/** 安全头名（断言与路由侧只认这些常量，不手抄字符串）。 */
export const HSTS_HEADER = 'strict-transport-security'
export const CSP_HEADER = 'content-security-policy'
export const CONTENT_TYPE_OPTIONS_HEADER = 'x-content-type-options'
export const REFERRER_POLICY_HEADER = 'referrer-policy'
export const CORS_ALLOW_ORIGIN_HEADER = 'access-control-allow-origin'
export const CORS_ALLOW_CREDENTIALS_HEADER = 'access-control-allow-credentials'
export const CORS_ALLOW_METHODS_HEADER = 'access-control-allow-methods'
export const CORS_ALLOW_HEADERS_HEADER = 'access-control-allow-headers'
export const CORS_MAX_AGE_HEADER = 'access-control-max-age'

/**
 * 页面 CSP（**唯一一份**）。顺序无关，但保持「default-src 打头」便于人工对照判据。
 *
 * 逐条理由：
 *  · `default-src 'self'` —— 兜底只许同源（SEC‑3④ 的原文口径）；
 *  · `script-src 'self'` —— **没有** `'unsafe-inline'` / `'unsafe-eval'`：页面零 `<script>`；
 *  · `style-src 'self' 'unsafe-inline'` —— 样式内联在 `<style>`（D‑1 无构建链）；
 *  · `img-src 'self' data:` —— 头像读面是同源 `/avatars/*`；`data:` 留给内联占位图；
 *  · `form-action 'self'` / `base-uri 'none'` —— 表单不许被改写指向外部（钓鱼面收口）；
 *  · `frame-ancestors 'none'` —— 不许被任何页 frame（点按劫持）；
 *  · `object-src 'none'` —— 禁插件/嵌入对象。
 */
export const HTML_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "object-src 'none'",
].join('; ')

/** 传输与浏览器面的运行期配置（env → `AppConfig.security`，解析点唯一：`resolveSecurityHeadersConfig`）。 */
export interface SecurityHeadersConfig {
  /** 是否按 `x-forwarded-proto` 发 308（`SECURITY_ENFORCE_HTTPS`，默认 `true`）。 */
  enforceHttps: boolean
  /** HSTS 的 `max-age`（秒；`HSTS_MAX_AGE_SECONDS`）。 */
  hstsMaxAgeSeconds: number
  /** HSTS 是否带 `includeSubDomains`（`HSTS_INCLUDE_SUBDOMAINS`，默认 `false`）。 */
  hstsIncludeSubDomains: boolean
  /** 浏览器面 CORS 白名单（`CORS_ALLOWED_ORIGINS`，逗号分隔；默认空 = 全拒；禁 `*`）。 */
  corsAllowedOrigins: readonly string[]
}

/** 默认值（= 生产口径；dev/测试零配置即按这一份）。 */
export const DEFAULT_SECURITY_HEADERS: SecurityHeadersConfig = {
  enforceHttps: true,
  hstsMaxAgeSeconds: DEFAULT_HSTS_MAX_AGE_SECONDS,
  hstsIncludeSubDomains: false,
  corsAllowedOrigins: [],
}

/**
 * origin 白名单的形状：`scheme://host[:port]`，**不带 path**、不带尾斜杠、无通配。
 * 刻意比规范窄：白名单条目由人写死，写宽了就是一个静默的放行面。
 */
const CORS_ORIGIN_PATTERN = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/

/** Host 头形状（拼跳转地址前必须过它，否则就是响应头/头注入面）。 */
const HOST_PATTERN = /^[A-Za-z0-9.-]+(?::\d{1,5})?$|^\[[0-9A-Fa-f:.]+\](?::\d{1,5})?$/

function readBool(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key]
  if (raw === undefined || raw.trim() === '') return fallback
  const normalized = raw.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  throw new ConfigError(`${key} 必须是布尔值（true/false；值不打印）`)
}

function readPositiveInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]
  if (raw === undefined || raw.trim() === '') return fallback
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new ConfigError(`${key} 必须是非负整数（当前值不合法；值不打印）`)
  }
  return parsed
}

/**
 * `CORS_ALLOWED_ORIGINS` 的唯一解析点。
 *
 * `*` 在这里**直接拒绝**（不是过滤掉）：用户写了通配说明意图是"全放行"，
 * 静默改成"全拒"会让运维以为开好了；而按字面放行就违反 SEC‑3③「禁 `*`」。
 * 唯一的正确姿态是启动期炸并说清怎么写。
 */
export function resolveSecurityHeadersConfig(env: NodeJS.ProcessEnv = {}): SecurityHeadersConfig {
  const rawOrigins = env.CORS_ALLOWED_ORIGINS
  const corsAllowedOrigins: string[] = []
  if (rawOrigins !== undefined && rawOrigins.trim() !== '') {
    for (const piece of rawOrigins.split(',')) {
      const origin = piece.trim()
      if (origin === '') continue
      if (origin === '*') {
        throw new ConfigError(
          'CORS_ALLOWED_ORIGINS 不接受 *（桌面出网在 host 进程，浏览器面默认不放行任何 origin；' +
            '确需放行请逐个列 scheme://host[:port]；值不打印）',
        )
      }
      if (!CORS_ORIGIN_PATTERN.test(origin)) {
        throw new ConfigError(
          `CORS_ALLOWED_ORIGINS 的条目 ${origin} 形状不合法（必须是 scheme://host[:port]，不带路径与通配）`,
        )
      }
      const normalized = origin.toLowerCase()
      if (!corsAllowedOrigins.includes(normalized)) corsAllowedOrigins.push(normalized)
    }
  }

  return {
    enforceHttps: readBool(env, 'SECURITY_ENFORCE_HTTPS', DEFAULT_SECURITY_HEADERS.enforceHttps),
    hstsMaxAgeSeconds: readPositiveInt(
      env,
      'HSTS_MAX_AGE_SECONDS',
      DEFAULT_SECURITY_HEADERS.hstsMaxAgeSeconds,
    ),
    hstsIncludeSubDomains: readBool(
      env,
      'HSTS_INCLUDE_SUBDOMAINS',
      DEFAULT_SECURITY_HEADERS.hstsIncludeSubDomains,
    ),
    corsAllowedOrigins,
  }
}

/**
 * 取首部头值（数组取第一个，逗号多值取左段）。
 *
 * 为什么取**左**值：`X-Forwarded-*` 的约定是"最左 = 最靠近客户端"，反代追加时左值才是
 * 客户端真实看到的协议。部署口径仍要求反代**覆盖**该头（`proxy_set_header
 * X-Forwarded-Proto $scheme;`）—— 覆盖后只有一个值，取左取右都一样；取左只是让
 * "被错误地追加成 `https, http`"这种配置不至于把 https 请求判成 http（那会打成死循环）。
 */
function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  if (typeof raw !== 'string') return undefined
  const first = raw.split(',')[0]
  const trimmed = first?.trim().toLowerCase()
  return trimmed === '' ? undefined : trimmed
}

/** 客户端侧协议：**只**由 `x-forwarded-proto` 判定（存在即权威，缺省视为直连 http）。 */
export function forwardedProtoOf(request: FastifyRequest): 'http' | 'https' | null {
  const value = firstHeaderValue(request.headers[FORWARDED_PROTO_HEADER])
  if (value === undefined) return null
  if (value === 'https' || value === 'wss') return 'https'
  if (value === 'http' || value === 'ws') return 'http'
  // 未知值（如 `ftp`）：当作没给 —— 不猜、不跳转
  return null
}

/**
 * 本次请求是否**在 https 上**（决定 HSTS 下不下发）。
 *  · 反代给了 `x-forwarded-proto: https` ⇒ 是；
 *  · 没有该头 ⇒ 看真实传输（`request.protocol`，`trustProxy: false` 下不可伪造）。
 */
export function isHttpsEffective(request: FastifyRequest): boolean {
  const forwarded = forwardedProtoOf(request)
  if (forwarded !== null) return forwarded === 'https'
  return request.protocol === 'https'
}

/** 响应里的 HSTS 值。 */
export function buildHstsHeaderValue(config: SecurityHeadersConfig): string {
  const parts = [`max-age=${config.hstsMaxAgeSeconds}`]
  if (config.hstsIncludeSubDomains) parts.push('includeSubDomains')
  return parts.join('; ')
}

/**
 * 308 的目标地址；不需要跳转时返回 `null`。
 *
 * 组成 = `https://` + **原 Host 头** + **原 request.url**（path + query 原样保号，
 * 含百分号编码）。Host 不过形状校验就不跳（宁可不跳也不拼出一个可注入的 `location`）。
 */
export function httpsRedirectTarget(request: FastifyRequest): string | null {
  if (forwardedProtoOf(request) !== 'http') return null
  const host = request.headers.host
  if (typeof host !== 'string' || !HOST_PATTERN.test(host)) return null
  // `:80` 是 http 的默认端口，到了 https 上要丢掉；其它端口原样保留（内网端口部署的
  // 口径由 README 写清：反代应把 Host 改写成对外 authority）。
  const authority = host.endsWith(':80') ? host.slice(0, -3) : host
  return `https://${authority}${request.url}`
}

/** 命中的白名单 origin（大小写不敏感）；未命中返回 `null`（= 不加任何 CORS 头）。 */
function allowedOriginOf(config: SecurityHeadersConfig, rawOrigin: unknown): string | null {
  if (typeof rawOrigin !== 'string') return null
  const origin = rawOrigin.trim().toLowerCase()
  if (origin === '' || origin === 'null') return null
  return config.corsAllowedOrigins.includes(origin) ? origin : null
}

function isHtmlResponse(reply: FastifyReply): boolean {
  const contentType = reply.getHeader('content-type')
  if (contentType === undefined) return false
  return String(contentType).toLowerCase().startsWith('text/html')
}

/**
 * 装安全头（**根实例**，必须在任何 `app.register(…, { prefix })` 之前调用 ——
 * 根实例的钩子只继承给之后注册的封装上下文，与 `installCsrf` / `installWebSession` 同理）。
 */
export function installSecurityHeaders(
  app: FastifyInstance,
  config: SecurityHeadersConfig = DEFAULT_SECURITY_HEADERS,
): void {
  // ① http → https 308（onRequest 最短路径：还没进路由、没进限流，不消耗任何计数）
  app.addHook('onRequest', async (request, reply) => {
    // ③ 预检：只有命中白名单才应答（白名单为空时什么都不做 ⇒ OPTIONS 仍走 404）
    if (request.method === 'OPTIONS') {
      const origin = allowedOriginOf(config, request.headers.origin)
      if (origin !== null) {
        reply
          .code(204)
          .header(CORS_ALLOW_ORIGIN_HEADER, origin)
          .header(CORS_ALLOW_CREDENTIALS_HEADER, 'true')
          .header(CORS_ALLOW_METHODS_HEADER, 'GET,HEAD,POST,PUT,PATCH,DELETE')
          .header(CORS_ALLOW_HEADERS_HEADER, 'authorization,content-type,x-request-id,x-csrf-token')
          .header(CORS_MAX_AGE_HEADER, '600')
          .header('vary', 'origin')
        await reply.send()
        return reply
      }
    }

    if (!config.enforceHttps) return
    const target = httpsRedirectTarget(request)
    if (target === null) return
    request.log.info(
      { from: request.headers[FORWARDED_PROTO_HEADER], to: target },
      '非 https 请求 308 到 https（SEC-3①）',
    )
    reply.code(HTTPS_REDIRECT_STATUS_CODE).header('location', target)
    await reply.send()
    return reply
  })

  // ②④ 与 CORS 的响应头：放在 onSend，**所有**响应（含错误信封、303、304、静态面）都覆盖，
  //     不需要每个 handler 各写一遍（也就没有"某条路径漏了头"这种缺口）。
  app.addHook('onSend', async (request, reply, payload) => {
    if (isHttpsEffective(request)) {
      reply.header(HSTS_HEADER, buildHstsHeaderValue(config))
    }
    reply.header(CONTENT_TYPE_OPTIONS_HEADER, 'nosniff')
    reply.header(REFERRER_POLICY_HEADER, 'no-referrer')

    const origin = allowedOriginOf(config, request.headers.origin)
    if (origin !== null) {
      reply.header(CORS_ALLOW_ORIGIN_HEADER, origin)
      reply.header(CORS_ALLOW_CREDENTIALS_HEADER, 'true')
      reply.header('vary', 'origin')
    }

    if (isHtmlResponse(reply)) {
      reply.header(CSP_HEADER, HTML_CONTENT_SECURITY_POLICY)
    }
    return payload
  })
}