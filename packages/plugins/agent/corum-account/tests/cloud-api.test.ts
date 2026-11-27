/**
 * 出网面（`cloud-api.ts`）的验收测试：**基址可配置**、15s 超时、网络不可达信封、正文尽力解析。
 *
 * 其中「网络不可达 ⇒ `{ok:false, error:'network'}` 而不抛」是 DT‑1③ 的判据；
 * 「超时」必须与「被取消」区分开——前者可重试（宽限期语义），后者是用户动作。
 *
 * @module tests/cloud-api.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_CLOUD_BASE_URL, ENDPOINTS, REQUEST_TIMEOUT_MS, CloudApi, resolveCloudBaseUrl } from '../src/cloud-api.ts'
import { jsonResponse } from './fixtures.ts'

test('基址：env 优先、去尾斜杠、空串回落默认（现取，不冻结在模块加载时）', () => {
  assert.equal(resolveCloudBaseUrl({}), DEFAULT_CLOUD_BASE_URL)
  assert.equal(DEFAULT_CLOUD_BASE_URL, 'http://127.0.0.1:8787')
  assert.equal(resolveCloudBaseUrl({ CORUM_CLOUD_BASE_URL: 'https://cloud.example/' }), 'https://cloud.example')
  assert.equal(resolveCloudBaseUrl({ CORUM_CLOUD_BASE_URL: '   ' }), DEFAULT_CLOUD_BASE_URL)

  const saved = process.env.CORUM_CLOUD_BASE_URL
  try {
    process.env.CORUM_CLOUD_BASE_URL = 'http://127.0.0.1:9999'
    assert.equal(resolveCloudBaseUrl(), 'http://127.0.0.1:9999', '必须现取 process.env')
  } finally {
    if (saved === undefined) delete process.env.CORUM_CLOUD_BASE_URL
    else process.env.CORUM_CLOUD_BASE_URL = saved
  }
})

test('URL 拼装与端点表与 api.md 一致（含 /api/v1 前缀）', () => {
  const api = new CloudApi({ baseUrlOf: () => 'https://cloud.example' })
  assert.equal(api.url(ENDPOINTS.deviceCode), 'https://cloud.example/api/v1/auth/device/code')
  assert.equal(ENDPOINTS.deviceToken, '/api/v1/auth/device/token')
  assert.equal(ENDPOINTS.refresh, '/api/v1/auth/refresh')
  assert.equal(ENDPOINTS.logout, '/api/v1/auth/logout')
  assert.equal(ENDPOINTS.me, '/api/v1/me')
  assert.equal(ENDPOINTS.changePassword, '/api/v1/me/password')
  // DT‑6 追加的五个端点（A‑d / A‑g / A‑p / A‑q / M‑d）
  assert.equal(ENDPOINTS.login, '/api/v1/auth/login')
  assert.equal(ENDPOINTS.sessions, '/api/v1/auth/sessions')
  assert.equal(ENDPOINTS.account, '/api/v1/account')
  assert.equal(ENDPOINTS.cancelDeletion, '/api/v1/account/cancel-deletion')
  assert.equal(ENDPOINTS.myPlugins, '/api/v1/plugins/mine')
})

test('网络不可达 ⇒ {ok:false,error:"network"}（DT-1③：不抛）', async () => {
  const api = new CloudApi({
    baseUrlOf: () => 'http://127.0.0.1:1',
    fetch: async () => {
      const error = new TypeError('fetch failed')
      Object.assign(error, { cause: { code: 'ECONNREFUSED' } })
      throw error
    },
  })
  const outcome = await api.request(ENDPOINTS.me, { method: 'GET' })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.ok === false && outcome.error, 'network')
  assert.match(outcome.ok === false ? outcome.message : '', /ECONNREFUSED/)
})

test('超时（15s 预算到点）⇒ 分类为 timeout 而不是 aborted', async () => {
  const api = new CloudApi({
    baseUrlOf: () => 'https://cloud.example',
    fetch: (_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        const error = new Error('aborted')
        error.name = 'AbortError'
        reject(error)
      })
    }),
  })
  const outcome = await api.request(ENDPOINTS.refresh, { method: 'POST', body: { refreshToken: 'r' }, timeoutMs: 5 })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.ok === false && outcome.error, 'timeout')
  assert.equal(REQUEST_TIMEOUT_MS, 15_000)
})

test('调用方取消 ⇒ 分类为 aborted（不是 timeout：它不该被当成可重试的意外）', async () => {
  const api = new CloudApi({
    baseUrlOf: () => 'https://cloud.example',
    fetch: (_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        const error = new Error('aborted')
        error.name = 'AbortError'
        reject(error)
      })
    }),
  })
  const controller = new AbortController()
  const pending = api.request(ENDPOINTS.me, { method: 'GET', signal: controller.signal })
  controller.abort()
  const outcome = await pending
  assert.equal(outcome.ok, false)
  assert.equal(outcome.ok === false && outcome.error, 'aborted')
})

test('正常响应：状态码 + JSON + 原文都在；4xx 也照常返回（由调用方分类）', async () => {
  const api = new CloudApi({
    baseUrlOf: () => 'https://cloud.example',
    fetch: async () => jsonResponse(400, { error: { code: 'slow_down', message: '慢了' } }),
  })
  const outcome = await api.request(ENDPOINTS.deviceToken, { method: 'POST', body: { deviceCode: 'd' } })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.ok && outcome.response.status, 400)
  assert.deepEqual(outcome.ok ? outcome.response.json : undefined, { error: { code: 'slow_down', message: '慢了' } })
})

test('空体与非 JSON 体：json 为 undefined，原文保留（错误分支可能是 HTML/空）', async () => {
  const empty = new CloudApi({
    baseUrlOf: () => 'https://cloud.example',
    fetch: async () => jsonResponse(204, undefined),
  })
  const first = await empty.request(ENDPOINTS.logout, { method: 'POST' })
  assert.equal(first.ok, true)
  assert.equal(first.ok && first.response.json, undefined)
  assert.equal(first.ok && first.response.text, '')

  const html = new CloudApi({
    baseUrlOf: () => 'https://cloud.example',
    fetch: async () => ({ status: 502, text: async () => '<html>bad gateway</html>' }) as unknown as Response,
  })
  const second = await html.request(ENDPOINTS.me, { method: 'GET' })
  assert.equal(second.ok, true)
  assert.equal(second.ok && second.response.json, undefined)
  assert.match(second.ok ? second.response.text : '', /bad gateway/)
})

test('鉴权头与请求体：Bearer 只在头上出现，无体请求不带 Content-Type', async () => {
  const seen: { headers: Record<string, string>; body: string | undefined }[] = []
  const api = new CloudApi({
    baseUrlOf: () => 'https://cloud.example',
    fetch: async (_url, init) => {
      seen.push({ headers: (init.headers ?? {}) as Record<string, string>, body: init.body as string | undefined })
      return jsonResponse(200, {})
    },
  })
  await api.request(ENDPOINTS.me, { method: 'GET', bearer: 'at-1' })
  await api.request(ENDPOINTS.refresh, { method: 'POST', body: { refreshToken: 'rt-1' } })
  assert.equal(seen[0]?.headers.Authorization, 'Bearer at-1')
  assert.equal(seen[0]?.headers['Content-Type'], undefined)
  assert.equal(seen[0]?.body, undefined)
  assert.equal(seen[1]?.headers['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(seen[1]?.body ?? '{}'), { refreshToken: 'rt-1' })
})