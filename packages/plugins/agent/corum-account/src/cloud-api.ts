/**
 * 云端出网面（DT‑1 的 fetch 范式）——**只在 host 进程发出**，因此没有 CORS。
 *
 * 形状照 `corum-issue-reporter-ui/src/index.ts:315-330` 的三条纪律：
 *   1. `AbortController` + 固定超时（本插件 15s，见 {@link REQUEST_TIMEOUT_MS}）；
 *   2. 响应体先 `text()` 再**尽力** `JSON.parse`（错误分支可能是空体或 HTML）；
 *   3. 一切失败收敛成信封返回，**不抛**。
 *
 * 与模板的差异只有一处：基址可配置（{@link resolveCloudBaseUrl}），因为账户面既能打
 * 本机联调后端（`http://127.0.0.1:8787`），也能打打包态指向的真实云端。
 *
 * @module @corum/corum-account/cloud-api
 */

import { fail, type AccountFailure } from './envelope.ts'

/** 单次出网超时（毫秒）。刷新请求也走它——超时**不等于** refresh token 失效（宽限期语义）。 */
export const REQUEST_TIMEOUT_MS = 15_000

/** 联调默认基址（`CORUM_CLOUD_BASE_URL` 未设时）。 */
export const DEFAULT_CLOUD_BASE_URL = 'http://127.0.0.1:8787'

/** api.md 的统一前缀。 */
export const API_PREFIX = '/api/v1'

/**
 * 本插件会打的端点（全部来自 `reference/api.md` §5.1 / §5.3 / §5.4 / §5.6）。
 *
 * 带路径参数的四个端点（R‑a/R‑c/R‑d）**不在这张表里**，见 {@link reviewsPath} / {@link reviewPath}。
 */
export const ENDPOINTS = {
  deviceCode: `${API_PREFIX}/auth/device/code`,
  deviceToken: `${API_PREFIX}/auth/device/token`,
  login: `${API_PREFIX}/auth/login`,
  sessions: `${API_PREFIX}/auth/sessions`,
  refresh: `${API_PREFIX}/auth/refresh`,
  logout: `${API_PREFIX}/auth/logout`,
  me: `${API_PREFIX}/me`,
  changePassword: `${API_PREFIX}/me/password`,
  /** A‑p `DELETE /account`（进冷静期，**不是**立即删行）。 */
  account: `${API_PREFIX}/account`,
  /** A‑q `POST /account/cancel-deletion`（撤回注销；无待撤销申请时后端明确 409）。 */
  cancelDeletion: `${API_PREFIX}/account/cancel-deletion`,
  /** M‑d `GET /plugins/mine`（「我的发布」+ 各版本审核态）。 */
  myPlugins: `${API_PREFIX}/plugins/mine`,
  /**
   * M‑f `GET /market/categories`（**公开**端点：分类 chips 的数据源）。
   *
   * 为什么非要经 host 转发：后端 `app.ts` **没有注册任何 CORS 头**，而渲染层拿不到
   * token、也不能直连云端 ⇒ 市场页/插件中心的分类 chips 自己 fetch 必被浏览器拦。
   * host 侧出网没有 CORS 约束（同 {@link ENDPOINTS.myPlugins} 的那条通路）。
   */
  marketCategories: `${API_PREFIX}/market/categories`,
} as const

/**
 * R‑a 的评论列表路径（`GET /market/plugins/:name/reviews`，api.md §5.6）。
 *
 * 参数化的路径写成函数而不是往 {@link ENDPOINTS} 里塞模板串：`ENDPOINTS` 是**常量表**，
 * 一半是模板一半是常量会让「某处忘了 encodeURIComponent」这种事无声发生。
 * 包名允许 `@scope/name`，斜杠保留（后端路由是单段参数 + Fastify 的 decode），
 * 因此这里只编码**会破坏 URL 结构或路径语义**的字符，不整体编码。
 *
 * @param pluginName - 市场包名（如 `corum-market-probe` / `@corum/x`）。
 * @returns 以 `/api/v1` 开头的绝对路径。
 */
export function reviewsPath(pluginName: string): string {
  return `${API_PREFIX}/market/plugins/${pluginName.split('/').map(encodeURIComponent).join('/')}/reviews`
}

/**
 * R‑c / R‑d 的单条评论路径（`PATCH|DELETE /market/reviews/:id`）。
 * @param reviewId - 评论 id（UUID）。
 * @returns 以 `/api/v1` 开头的绝对路径。
 */
export function reviewPath(reviewId: string): string {
  return `${API_PREFIX}/market/reviews/${encodeURIComponent(reviewId)}`
}

/**
 * 解析出站基址：`CORUM_CLOUD_BASE_URL` 优先，其次 {@link DEFAULT_CLOUD_BASE_URL}。
 *
 * 每次调用**现取** env（不在模块加载时冻结）：dev 态可以用 `CORUM_CLOUD_BASE_URL=…` 起进程后
 * 换指向，且测试能直接改 `process.env` 断言（不需要重建模块）。
 *
 * @param env - 取 env 的来源；默认 `process.env`。
 * @returns 去掉尾部 `/` 的基址（空串回落默认值）。
 */
export function resolveCloudBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.CORUM_CLOUD_BASE_URL?.trim() ?? ''
  const base = raw === '' ? DEFAULT_CLOUD_BASE_URL : raw
  return base.replace(/\/+$/, '')
}

/** 一次已解码的响应。 */
export interface CloudResponse {
  readonly status: number
  /** 尽力解析出的 JSON（解析不了则是 `undefined`）。 */
  readonly json: unknown
  /** 原始文本（错误分支的排障证据；**不含 token**）。 */
  readonly text: string
}

/** 出网结果：要么拿到响应（含 4xx/5xx），要么拿到失败信封。 */
export type CloudOutcome = { readonly ok: true; readonly response: CloudResponse } | AccountFailure

/** 请求方式。 */
export type CloudMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE'

/** 一次出网的入参。 */
export interface CloudRequest {
  readonly method: CloudMethod
  /** 请求体（有则按 JSON 发；`undefined` 表示无体）。 */
  readonly body?: unknown
  /** Bearer token（**只出现在这一层**，不进日志/返回值）。 */
  readonly bearer?: string
  /** 覆盖超时（测试用；生产一律默认）。 */
  readonly timeoutMs?: number
  /** 外部取消（面板关闭）；与超时计时器叠加。 */
  readonly signal?: AbortSignal
}

/** `fetch` 的最小结构面（测试注入假实现，避免打桩全局）。 */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

/**
 * 判一个异常是不是「超时」而不是「被外部取消」。
 * @param error - `fetch` 抛出的异常。
 * @param timedOut - 本模块的超时计时器是否已触发。
 * @returns 失败码。
 */
function classifyFetchError(error: unknown, timedOut: boolean): AccountFailure {
  const name = error instanceof Error ? error.name : ''
  if (name === 'AbortError' || name === 'TimeoutError') {
    return timedOut
      ? fail('timeout', `请求在 ${REQUEST_TIMEOUT_MS}ms 内未返回（可重试：服务端宽限期内旧 refresh 仍可用）`)
      : fail('aborted', '请求已取消')
  }
  // 连不上（ECONNREFUSED / ENOTFOUND / TLS / undici 的 "fetch failed"）统一为 network。
  const code = (error as { cause?: { code?: string } } | undefined)?.cause?.code
  const suffix = code === undefined ? '' : `（${code}）`
  return fail('network', `无法连接云端${suffix}`)
}

/**
 * 云端出网客户端（一个实例一个 fetch 实现；host 侧默认全局 `fetch`）。
 *
 * 无状态：不缓存响应、不持有 token；token 由调用方经 {@link CloudRequest.bearer} 传入。
 */
export class CloudApi {
  private readonly fetchImpl: FetchLike
  private readonly baseUrlOf: () => string

  /**
   * @param options.fetch - `fetch` 实现（测试注入）。
   * @param options.baseUrlOf - 基址解析函数（默认 {@link resolveCloudBaseUrl}，每次现取）。
   */
  constructor(options: { fetch?: FetchLike; baseUrlOf?: () => string } = {}) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init))
    this.baseUrlOf = options.baseUrlOf ?? (() => resolveCloudBaseUrl())
  }

  /** 拼绝对 URL（`path` 以 `/` 开头）。 */
  url(path: string): string {
    return `${this.baseUrlOf()}${path}`
  }

  /**
   * 发一次请求并把一切失败压成信封。
   * @param path - 以 `/` 开头的端点路径（用 {@link ENDPOINTS}）。
   * @param request - 方式/体/鉴权/超时。
   * @returns 响应或失败信封——**不抛**。
   */
  async request(path: string, request: CloudRequest): Promise<CloudOutcome> {
    const controller = new AbortController()
    let timedOut = false
    const timeoutMs = request.timeoutMs ?? REQUEST_TIMEOUT_MS
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    const onExternalAbort = (): void => { controller.abort() }
    request.signal?.addEventListener('abort', onExternalAbort, { once: true })
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (request.body !== undefined) headers['Content-Type'] = 'application/json'
    if (request.bearer !== undefined) headers.Authorization = `Bearer ${request.bearer}`
    try {
      const response = await this.fetchImpl(this.url(path), {
        method: request.method,
        headers,
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
        signal: controller.signal,
      })
      const text = await response.text()
      let json: unknown
      if (text !== '') {
        try {
          json = JSON.parse(text) as unknown
        } catch {
          json = undefined
        }
      }
      return { ok: true, response: { status: response.status, json, text } }
    } catch (error) {
      return classifyFetchError(error, timedOut)
    } finally {
      clearTimeout(timer)
      request.signal?.removeEventListener('abort', onExternalAbort)
    }
  }
}