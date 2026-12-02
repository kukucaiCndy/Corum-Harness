/**
 * 测试夹具：假 JWT、假用户面、假 `fetch`。
 *
 * 「假 JWT」只是把 `{"exp": …}` 用 base64url 拼进第三段以外的地方——`accessTokenExpiry()`
 * **不验签**（签名是服务端的判据，客户端只用它排刷新时机），所以这里不需要真密钥。
 *
 * @module tests/fixtures
 */

import type { Me } from '../src/types.ts'

/**
 * 造一枚带 `exp` 的假 JWT。
 * @param exp - 到期时刻（epoch **秒**）；`undefined` 表示不放到期（形状仍合法）。
 * @param tag - 便于在断言里区分的载荷标记。
 * @returns `header.payload.sig` 三段串。
 */
export function fakeJwt(exp: number | undefined, tag = 'at'): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' }), 'utf8').toString('base64url')
  const payload = Buffer.from(JSON.stringify({ sub: 'usr_1', tag, ...(exp === undefined ? {} : { exp }) }), 'utf8')
    .toString('base64url')
  return `${header}.${payload}.sig`
}

/** 当前时刻（测试用的固定基准，便于算 `exp`）。 */
export const NOW = Date.parse('2026-11-27T00:00:00.000Z')

/** 已过期（相对 {@link NOW}）的 `exp`（秒）。 */
export const EXPIRED_AT = Math.floor((NOW - 120_000) / 1000)

/** 未过期（相对 {@link NOW}）的 `exp`（秒）。 */
export const FRESH_AT = Math.floor((NOW + 900_000) / 1000)

/** 一个形状完整的用户面（`meSchema` 的字段集）。 */
export const USER: Me = {
  id: 'usr_1',
  email: 'tester@corum.example',
  emailVerified: true,
  displayName: '测试者',
  avatarUrl: null,
  bio: null,
  locale: 'zh-CN',
  role: 'user',
  publisherName: null,
  createdAt: '2026-01-01T00:00:00.000Z',
}

/** 一次被记录下来的出网请求。 */
export interface RecordedRequest {
  readonly url: string
  readonly method: string
  readonly body: unknown
  readonly bearer: string | undefined
}

/** 造一条 `Response` 的最小实现（只用 `status` / `text()`）。 */
export function jsonResponse(status: number, body: unknown): Response {
  const text = body === undefined ? '' : JSON.stringify(body)
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => text,
  } as unknown as Response
}

/**
 * 造一个按脚本回答的 `fetch`，并记录每次请求。
 * @param handler - 收到请求返回响应；抛错即模拟网络不可达。
 * @returns `fetch` 实现 + 请求记录。
 */
export function scriptedFetch(
  handler: (request: RecordedRequest) => Response | Promise<Response>,
): { fetch: (input: string, init: RequestInit) => Promise<Response>; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = []
  const impl = async (input: string, init: RequestInit): Promise<Response> => {
    const headers = (init.headers ?? {}) as Record<string, string>
    const raw = init.body
    const request: RecordedRequest = {
      url: input,
      method: init.method ?? 'GET',
      body: typeof raw === 'string' ? JSON.parse(raw) as unknown : undefined,
      bearer: headers.Authorization?.replace(/^Bearer\s+/i, ''),
    }
    requests.push(request)
    return handler(request)
  }
  return { fetch: impl, requests }
}