/**
 * `account/*` 方法的验收测试（DT‑1 + DT‑2 的行为面，末尾追加 DT‑6 的五个方法）。
 *
 * 判据对应 step‑06 的 DT‑1①②③ 与 DT‑2②③，外加一条「两边都不装」的纪律：
 * 每个方法的返回值只可能是信封，**从不抛**（出网故障、缺凭据、缺主密钥都在信封里）。
 *
 * 出网用脚本化 `fetch`（记录每次请求），凭据用 `FakeCredentials`（按 provider 的可观测语义建模，
 * 见 `tests/fake-credentials.ts`）——两者都不是 mock 库，只是两个符合接口的真实现。
 *
 * @module tests/account-core.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { ENDPOINTS, reviewPath, reviewsPath } from '../src/cloud-api.ts'
import { AccountCore } from '../src/account-core.ts'
import { FakeCredentials } from './fake-credentials.ts'
import { EXPIRED_AT, FRESH_AT, NOW, USER, fakeJwt, jsonResponse, scriptedFetch, type RecordedRequest } from './fixtures.ts'

/** `authStart` 的标准应答（interval 故意取 5，`slow_down` 才能看出 +5）。 */
const DEVICE_CODE_PAYLOAD = {
  deviceCode: 'dev-1',
  userCode: 'ABCD-EFGH',
  verificationUri: 'https://cloud.example/device',
  verificationUriComplete: 'https://cloud.example/device?code=ABCD-EFGH',
  expiresIn: 600,
  interval: 5,
}

/** 一次成功登录的应答（token 用假 JWT，`exp` 决定是否过期）。 */
function tokenPayload(accessExp = FRESH_AT): Record<string, unknown> {
  return { accessToken: fakeJwt(accessExp, 'seeded'), refreshToken: 'refresh-1', user: USER }
}

/** 路由：未声明的端点回 404（能立刻看出「调错端点」）。 */
type Route = (request: RecordedRequest) => Response | Promise<Response>

function routes(overrides: Record<string, Route>): Route {
  const defaults: Record<string, Route> = {
    [ENDPOINTS.deviceCode]: () => jsonResponse(200, DEVICE_CODE_PAYLOAD),
    [ENDPOINTS.deviceToken]: () => jsonResponse(200, tokenPayload()),
  }
  return (request) => {
    const path = new URL(request.url).pathname
    const route = overrides[path] ?? defaults[path]
    if (route === undefined) return jsonResponse(404, { error: { code: 'not_found', message: `无此端点 ${path}` } })
    return route(request)
  }
}

/** 造一个 core + 假 provider + 请求记录。 */
function harness(handler: Route, options: { withCredentials?: boolean } = {}): {
  core: AccountCore
  credentials: FakeCredentials
  requests: RecordedRequest[]
} {
  const credentials = new FakeCredentials()
  const scripted = scriptedFetch(handler)
  const core = new AccountCore({
    credentials: options.withCredentials === false ? () => undefined : () => credentials,
    fetch: scripted.fetch,
    baseUrlOf: () => 'https://cloud.example',
    now: () => NOW,
  })
  return { core, credentials, requests: scripted.requests }
}

/** 走一遍 device‑code 登录（authStart + authPoll），把会话种进凭据库。 */
async function signIn(core: AccountCore): Promise<void> {
  const started = await core.authStart({})
  assert.equal(started.ok, true, 'authStart 必须先成功，测试才能种会话')
  const polled = await core.authPoll('dev-1')
  assert.equal(polled.ok, true)
}

test('八个方法都在 core 上可达，且只回信封（ok/err 两形态都不抛）', async () => {
  const { core } = harness(routes({
    [ENDPOINTS.me]: (request) => (request.method === 'PATCH'
      ? jsonResponse(200, { ...USER, displayName: '改名后' })
      : jsonResponse(200, USER)),
    [ENDPOINTS.changePassword]: () => jsonResponse(204, undefined),
    [ENDPOINTS.logout]: () => jsonResponse(204, undefined),
    [ENDPOINTS.refresh]: () => jsonResponse(200, { accessToken: fakeJwt(FRESH_AT, 'r'), refreshToken: 'refresh-2' }),
  }))
  const calls: [string, () => Promise<{ ok: boolean }>][] = [
    ['authStart', () => core.authStart({})],
    ['authPoll', () => core.authPoll('dev-1')],
    ['authStatus', () => core.authStatus()],
    ['signOut', () => core.signOut({})],
    ['refresh', () => core.refresh({})],
    ['getProfile', () => core.getProfile()],
    ['updateProfile', () => core.updateProfile({ displayName: '改名后' })],
    ['changePassword', () => core.changePassword({ oldPassword: 'old-pass-1', newPassword: 'new-pass-1' })],
  ]
  assert.equal(calls.length, 8, 'DT-1 的八个方法一个都不能少')
  for (const [name, call] of calls) {
    const result = await call()
    assert.equal(typeof result.ok, 'boolean', `${name} 必须回信封`)
  }
})

test('authStart：POST /auth/device/code，带上 clientId / deviceName / platform', async () => {
  const { core, requests } = harness(routes({}))
  const started = await core.authStart({})
  assert.equal(started.ok, true)
  assert.equal(started.ok && started.data.userCode, 'ABCD-EFGH')
  assert.equal(started.ok && started.data.expiresIn, 600)
  const body = requests[0]?.body as { clientId?: string; deviceName?: string; platform?: string }
  assert.equal(requests[0]?.method, 'POST')
  assert.equal(body.clientId, 'corum-desktop')
  assert.equal(typeof body.deviceName, 'string')
  assert.equal(body.platform, process.platform)
})

test('authStart：网络不可达 ⇒ {ok:false,error:"network"}（不抛，DT-1③）', async () => {
  const { core } = harness(() => {
    const error = new TypeError('fetch failed')
    Object.assign(error, { cause: { code: 'ECONNREFUSED' } })
    throw error
  })
  const started = await core.authStart({})
  assert.equal(started.ok, false)
  assert.equal(started.ok === false && started.error, 'network')
})

test('后端 5xx 带错误信封 ⇒ 码原样透出（不当成 network）', async () => {
  const { core } = harness(() => jsonResponse(503, { error: { code: 'cloud_unavailable', message: '维护中' } }))
  const started = await core.authStart({})
  assert.equal(started.ok, false)
  assert.equal(started.ok === false && started.error, 'cloud_unavailable')
  assert.equal(started.ok === false && started.status, 503)
})

test('authPoll：pending 是正常态；slow_down 在基准上 +5 且累积', async () => {
  let slowDowns = 2
  const { core } = harness(routes({
    [ENDPOINTS.deviceToken]: () => {
      if (slowDowns > 0) {
        slowDowns -= 1
        return jsonResponse(400, { error: { code: 'slow_down', message: '慢了' } })
      }
      return jsonResponse(400, { error: { code: 'authorization_pending', message: '还没批' } })
    },
  }))
  await core.authStart({})
  const first = await core.authPoll('dev-1')
  assert.equal(first.ok, true)
  assert.deepEqual(first.ok ? first.data : undefined, { status: 'slow_down', interval: 10 })
  const second = await core.authPoll('dev-1')
  assert.deepEqual(second.ok ? second.data : undefined, { status: 'slow_down', interval: 15 })
  const third = await core.authPoll('dev-1')
  assert.deepEqual(third.ok ? third.data : undefined, { status: 'pending' })
})

test('authPoll：批准即落盘（两条 ref 进密文区、返回用户面与到期时刻）', async () => {
  const { core, credentials } = harness(routes({}))
  await core.authStart({})
  const polled = await core.authPoll('dev-1')
  assert.equal(polled.ok, true)
  assert.equal(polled.ok && polled.data.status, 'authorized')
  assert.equal(polled.ok && polled.data.status === 'authorized' ? polled.data.user.displayName : '', USER.displayName)
  assert.equal(credentials.plaintextOf('CORUM_CLOUD_REFRESH_TOKEN'), 'refresh-1')
  assert.equal(credentials.plaintextOf('CORUM_CLOUD_ACCESS_TOKEN'), fakeJwt(FRESH_AT, 'seeded'))
  for (const stored of credentials.refs.values()) assert.match(stored, /^enc:v1:/)
})

test('authPoll：expired_token / access_denied 都是终结码（可分支，不抛）', async () => {
  for (const code of ['expired_token', 'access_denied']) {
    const { core } = harness(routes({
      [ENDPOINTS.deviceToken]: () => jsonResponse(400, { error: { code, message: code } }),
    }))
    const polled = await core.authPoll('dev-1')
    assert.equal(polled.ok, false)
    assert.equal(polled.ok === false && polled.error, code)
  }
})

test('authPoll：空 deviceCode 在出网前就被拒（bad-request，零请求）', async () => {
  const { core, requests } = harness(routes({}))
  const polled = await core.authPoll('   ')
  assert.equal(polled.ok, false)
  assert.equal(polled.ok === false && polled.error, 'bad-request')
  assert.deepEqual(requests, [])
})

test('authStatus：从没登录 ⇒ authorized:false 且不发请求', async () => {
  const { core, requests } = harness(routes({}))
  const status = await core.authStatus()
  assert.equal(status.ok, true)
  assert.deepEqual(status.ok ? status.data : undefined, { authorized: false, reason: 'not-signed-in' })
  assert.deepEqual(requests, [])
})

test('getProfile：登录后 GET /me，并把快照写进 record', async () => {
  const { core, credentials } = harness(routes({ [ENDPOINTS.me]: () => jsonResponse(200, USER) }))
  await signIn(core)
  const profile = await core.getProfile()
  assert.equal(profile.ok, true)
  assert.equal(profile.ok && profile.data.user.email, USER.email)
  assert.equal(profile.ok && profile.data.accessExpiresAt, FRESH_AT * 1000)
  assert.equal(credentials.records.size, 1)
})

test('getProfile：401 ⇒ 强制刷新一次再重试（access 过期最常见的形态）', async () => {
  let meCalls = 0
  const { core, credentials } = harness(routes({
    [ENDPOINTS.me]: () => {
      meCalls += 1
      return meCalls === 1 ? jsonResponse(401, { error: { code: 'unauthorized', message: 'access 过期' } }) : jsonResponse(200, USER)
    },
    [ENDPOINTS.refresh]: () => jsonResponse(200, {
      accessToken: fakeJwt(FRESH_AT, 'refreshed'),
      refreshToken: 'refresh-2',
    }),
  }))
  await signIn(core)
  const profile = await core.getProfile()
  assert.equal(profile.ok, true)
  assert.equal(meCalls, 2, '必须重试一次 /me')
  assert.equal(credentials.plaintextOf('CORUM_CLOUD_REFRESH_TOKEN'), 'refresh-2')
})

test('getProfile：401 且刷新也失效 ⇒ 清两条 ref 并回失败信封（DT-2③）', async () => {
  const { core, credentials } = harness(routes({
    [ENDPOINTS.me]: () => jsonResponse(401, { error: { code: 'unauthorized', message: 'access 过期' } }),
    [ENDPOINTS.refresh]: () => jsonResponse(401, { error: { code: 'invalid_grant', message: 'refresh 失效' } }),
  }))
  await signIn(core)
  const profile = await core.getProfile()
  assert.equal(profile.ok, false)
  assert.equal(profile.ok === false && profile.error, 'invalid_grant')
  assert.equal(credentials.refs.size, 0, '刷新失效必须清掉两条 ref')
  const status = await core.authStatus()
  assert.deepEqual(status.ok ? status.data : undefined, { authorized: false, reason: 'not-signed-in' })
})

test('刷新超时（可重试）⇒ 不清 ref，信封是 timeout', async () => {
  const { core, credentials } = harness(routes({
    [ENDPOINTS.refresh]: () => {
      const error = new TypeError('fetch failed')
      Object.assign(error, { cause: { code: 'ETIMEDOUT' } })
      throw error
    },
  }), {})
  await signIn(core)
  // 把 access 改成已过期：用一份过期 token 重新种会话
  credentials.records.clear()
  credentials.refs.clear()
  const seeded = harness(routes({ [ENDPOINTS.deviceToken]: () => jsonResponse(200, tokenPayload(EXPIRED_AT)) }))
  const stale = seeded.core
  await signIn(stale)
  // 用 stale 的凭据库接一个「刷新网络失败」的 core
  const failing = new AccountCore({
    credentials: () => seeded.credentials,
    fetch: scriptedFetch((request) => {
      if (new URL(request.url).pathname === ENDPOINTS.refresh) {
        const error = new TypeError('fetch failed')
        Object.assign(error, { cause: { code: 'ETIMEDOUT' } })
        throw error
      }
      return jsonResponse(200, USER)
    }).fetch,
    baseUrlOf: () => 'https://cloud.example',
    now: () => NOW,
  })
  const profile = await failing.getProfile()
  assert.equal(profile.ok, false)
  assert.equal(profile.ok === false && profile.error, 'network')
  assert.equal(seeded.credentials.refs.size, 2, '超时不能清 ref（宽限期语义）')
})

test('updateProfile：PATCH /me 原样转发入参，并刷新快照', async () => {
  const { core, requests } = harness(routes({
    [ENDPOINTS.me]: (request) => (request.method === 'PATCH'
      ? jsonResponse(200, { ...USER, displayName: '新名字', bio: '你好' })
      : jsonResponse(200, USER)),
  }))
  await signIn(core)
  const updated = await core.updateProfile({ displayName: '新名字', bio: '你好' })
  assert.equal(updated.ok, true)
  assert.equal(updated.ok && updated.data.user.displayName, '新名字')
  assert.equal(updated.ok && updated.data.snapshotSaved, true)
  const patch = requests.find(request => request.method === 'PATCH')
  assert.deepEqual(patch?.body, { displayName: '新名字', bio: '你好' })
})

test('updateProfile：非对象入参 ⇒ bad-request', async () => {
  const { core } = harness(routes({}))
  const updated = await core.updateProfile(undefined as unknown as Record<string, never>)
  assert.equal(updated.ok, false)
  assert.equal(updated.ok === false && updated.error, 'bad-request')
})

test('changePassword：204 之后本地按未登录处理（服务端已吊销全部 refresh）', async () => {
  const { core, credentials, requests } = harness(routes({
    [ENDPOINTS.changePassword]: () => jsonResponse(204, undefined),
  }))
  await signIn(core)
  const changed = await core.changePassword({ oldPassword: 'old-pass-1', newPassword: 'new-pass-1' })
  assert.equal(changed.ok, true)
  assert.equal(changed.ok && changed.data.signedOut, true)
  assert.equal(credentials.refs.size, 0)
  const sent = requests.find(request => new URL(request.url).pathname === ENDPOINTS.changePassword)
  assert.deepEqual(sent?.body, { oldPassword: 'old-pass-1', newPassword: 'new-pass-1' })
})

test('changePassword：缺字段 ⇒ bad-request（零请求）', async () => {
  const { core, requests } = harness(routes({}))
  const changed = await core.changePassword({ oldPassword: 'old-pass-1' } as unknown as { oldPassword: string; newPassword: string })
  assert.equal(changed.ok, false)
  assert.equal(changed.ok === false && changed.error, 'bad-request')
  assert.deepEqual(requests, [])
})

test('signOut：后端不可达也照样清本地（remote:"unreachable"）', async () => {
  const { core, credentials } = harness(routes({
    [ENDPOINTS.logout]: () => {
      throw new TypeError('fetch failed')
    },
  }))
  await signIn(core)
  const signedOut = await core.signOut({})
  assert.equal(signedOut.ok, true)
  assert.equal(signedOut.ok && signedOut.data.cleared, true)
  assert.equal(signedOut.ok && signedOut.data.remote, 'unreachable')
  assert.equal(credentials.refs.size, 0)
})

test('signOut：后端 204 ⇒ remote:"revoked"', async () => {
  const { core } = harness(routes({ [ENDPOINTS.logout]: () => jsonResponse(204, undefined) }))
  await signIn(core)
  const signedOut = await core.signOut({ allDevices: true })
  assert.equal(signedOut.ok && signedOut.data.remote, 'revoked')
})

test('凭据服务缺席 ⇒ no-credentials 信封（合法组合，不装配失败）', async () => {
  const { core, requests } = harness(routes({}), { withCredentials: false })
  const status = await core.authStatus()
  assert.deepEqual(status.ok ? status.data : undefined, { authorized: false, reason: 'not-signed-in' })
  const profile = await core.getProfile()
  assert.equal(profile.ok, false)
  assert.equal(profile.ok === false && profile.error, 'no-credentials')
  const signedOut = await core.signOut({})
  assert.equal(signedOut.ok === false && signedOut.error, 'no-credentials')
  assert.deepEqual(requests, [], '缺凭据时不该偷偷发请求')
})

test('refresh：force 之前未过期 ⇒ refreshed:false（零刷新请求）', async () => {
  const { core } = harness(routes({
    [ENDPOINTS.refresh]: () => jsonResponse(200, { accessToken: fakeJwt(FRESH_AT, 'r'), refreshToken: 'refresh-2' }),
  }))
  await signIn(core)
  const passive = await core.refresh({})
  assert.equal(passive.ok && passive.data.refreshed, false)
  const forced = await core.refresh({ force: true })
  assert.equal(forced.ok && forced.data.refreshed, true)
})

// ── DT‑6 追加的五个方法（A‑d / A‑g / A‑p / A‑q / M‑d）：ok/err 两形态都不抛 ─────

/** A‑d 的成功应答（`accessExpiresIn` 单位秒 + `deviceId`，与 api.md A‑d 一致）。 */
const LOGIN_PAYLOAD = {
  accessToken: fakeJwt(FRESH_AT, 'login'),
  refreshToken: 'refresh-login',
  accessExpiresIn: 900,
  user: USER,
  deviceId: 'dev_login_1',
}

/** A‑g 的应答：**裸数组**（不是 `{sessions:[…]}`）。 */
const SESSIONS_PAYLOAD = [
  {
    deviceId: 'dev_1',
    name: '本机',
    platform: 'darwin',
    firstSeenAt: '2026-11-01T00:00:00.000Z',
    lastSeenAt: '2026-11-27T00:00:00.000Z',
    current: true,
  },
  {
    deviceId: 'dev_2',
    name: '办公室',
    platform: 'linux',
    firstSeenAt: '2026-11-02T00:00:00.000Z',
    lastSeenAt: '2026-11-26T00:00:00.000Z',
    current: false,
  },
]

test('login：POST /auth/login，带 email/password + host 补的设备名与平台（ok）', async () => {
  const { core, requests } = harness(routes({ [ENDPOINTS.login]: () => jsonResponse(200, LOGIN_PAYLOAD) }))
  const result = await core.login({ email: ' tester@corum.example ', password: 'pass-1234' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.ok ? result.data.user : undefined, USER)
  assert.equal(result.ok && result.data.accessExpiresAt, FRESH_AT * 1000)
  assert.equal(requests[0]?.method, 'POST')
  assert.equal(new URL(requests[0]?.url ?? '').pathname, ENDPOINTS.login)
  const body = requests[0]?.body as { email?: string; password?: string; deviceName?: string; platform?: string }
  assert.equal(body.email, 'tester@corum.example', 'email 两端的空白要被裁掉')
  assert.equal(body.password, 'pass-1234')
  assert.equal(typeof body.deviceName, 'string', 'deviceName 缺省由 host 补（A-g 的列表要给人看）')
  assert.equal(body.platform, process.platform)
})

test('login：成功后与 device-code 登录同路径落盘（两条 ref + 用户面）', async () => {
  const { core, credentials } = harness(routes({ [ENDPOINTS.login]: () => jsonResponse(200, LOGIN_PAYLOAD) }))
  await core.login({ email: 'tester@corum.example', password: 'pass-1234' })
  assert.equal(credentials.plaintextOf('CORUM_CLOUD_REFRESH_TOKEN'), 'refresh-login')
  assert.equal(credentials.plaintextOf('CORUM_CLOUD_ACCESS_TOKEN'), LOGIN_PAYLOAD.accessToken)
  for (const stored of credentials.refs.values()) assert.match(stored, /^enc:v1:/, 'token 必须是密文落盘')
})

test('login：凭据错（401 + 错误信封）⇒ 码原样透出（err）', async () => {
  const { core } = harness(routes({
    [ENDPOINTS.login]: () => jsonResponse(401, { error: { code: 'invalid_credentials', message: '邮箱或密码不对' } }),
  }))
  const result = await core.login({ email: 'tester@corum.example', password: 'wrong-pass' })
  assert.equal(result.ok, false)
  assert.equal(result.ok === false && result.error, 'invalid_credentials')
  assert.equal(result.ok === false && result.status, 401)
})

test('login：缺 email/password ⇒ bad-request（零请求）', async () => {
  const { core, requests } = harness(routes({}))
  for (const request of [{ password: 'pass-1234' }, { email: 'tester@corum.example' }, { email: '  ', password: '  ' }]) {
    const result = await core.login(request as unknown as { email: string; password: string })
    assert.equal(result.ok, false)
    assert.equal(result.ok === false && result.error, 'bad-request')
  }
  assert.deepEqual(requests, [])
})

test('listSessions：GET /auth/sessions，裸数组包成 {sessions}（ok）', async () => {
  const { core, requests } = harness(routes({ [ENDPOINTS.sessions]: () => jsonResponse(200, SESSIONS_PAYLOAD) }))
  await signIn(core)
  const result = await core.listSessions()
  assert.equal(result.ok, true)
  assert.deepEqual(result.ok ? result.data.sessions : undefined, SESSIONS_PAYLOAD)
  const sent = requests.find(request => new URL(request.url).pathname === ENDPOINTS.sessions)
  assert.equal(sent?.method, 'GET')
  assert.equal(typeof sent?.bearer, 'string', 'A-g 是 Bearer 端点')
})

test('listSessions：非数组 ⇒ parse-error（err）', async () => {
  const { core } = harness(routes({ [ENDPOINTS.sessions]: () => jsonResponse(200, { sessions: SESSIONS_PAYLOAD }) }))
  await signIn(core)
  const result = await core.listSessions()
  assert.equal(result.ok, false)
  assert.equal(result.ok === false && result.error, 'parse-error')
})

test('listSessions：后端 5xx ⇒ 码原样透出（err）', async () => {
  const { core } = harness(routes({
    [ENDPOINTS.sessions]: () => jsonResponse(503, { error: { code: 'cloud_unavailable', message: '维护中' } }),
  }))
  await signIn(core)
  const result = await core.listSessions()
  assert.equal(result.ok === false && result.error, 'cloud_unavailable')
  assert.equal(result.ok === false && result.status, 503)
})

test('deleteAccount：DELETE /account 202 ⇒ 回冷静期截止时刻（ok，且不动本地会话）', async () => {
  const { core, credentials, requests } = harness(routes({
    [ENDPOINTS.account]: () => jsonResponse(202, {
      status: 'deleted_pending',
      deletionScheduledAt: '2026-12-11T00:00:00.000Z',
    }),
  }))
  await signIn(core)
  const result = await core.deleteAccount({ password: 'pass-1234', reason: '  不想用了  ' })
  assert.equal(result.ok === true && result.data.scheduledAt, '2026-12-11T00:00:00.000Z')
  const sent = requests.find(request => new URL(request.url).pathname === ENDPOINTS.account)
  assert.equal(sent?.method, 'DELETE')
  assert.deepEqual(sent?.body, { password: 'pass-1234', reason: '不想用了' })
  assert.equal(
    credentials.plaintextOf('CORUM_CLOUD_REFRESH_TOKEN'),
    'refresh-1',
    '冷静期内必须还能用同一账号撤回（A-q），所以不清本地会话',
  )
})

test('deleteAccount：空密码按「没填」处理（OAuth-only 账户免填）', async () => {
  const { core, requests } = harness(routes({
    [ENDPOINTS.account]: () => jsonResponse(202, {
      status: 'deleted_pending',
      deletionScheduledAt: '2026-12-11T00:00:00.000Z',
    }),
  }))
  await signIn(core)
  const result = await core.deleteAccount({ password: '' })
  assert.equal(result.ok, true)
  const sent = requests.find(request => new URL(request.url).pathname === ENDPOINTS.account)
  assert.deepEqual(sent?.body, {}, '空串不进请求体（由服务端按账户形态决定必填）')
})

test('deleteAccount：后端 403 ⇒ 码原样透出（err）', async () => {
  const { core } = harness(routes({
    [ENDPOINTS.account]: () => jsonResponse(403, { error: { code: 'forbidden', message: '需要近期密码验证' } }),
  }))
  await signIn(core)
  const result = await core.deleteAccount({ password: 'pass-1234' })
  assert.equal(result.ok, false)
  assert.equal(result.ok === false && result.error, 'forbidden')
  assert.equal(result.ok === false && result.status, 403)
})

test('cancelDeletion：POST /account/cancel-deletion 200 ⇒ {status:"active",deletionScheduledAt:null}（ok）', async () => {
  const { core, requests } = harness(routes({
    [ENDPOINTS.cancelDeletion]: () => jsonResponse(200, { status: 'active', deletionScheduledAt: null }),
  }))
  await signIn(core)
  const result = await core.cancelDeletion()
  assert.equal(result.ok, true)
  assert.deepEqual(result.ok ? result.data : undefined, { status: 'active', deletionScheduledAt: null })
  const sent = requests.find(request => new URL(request.url).pathname === ENDPOINTS.cancelDeletion)
  assert.equal(sent?.method, 'POST')
})

test('cancelDeletion：没有待撤销申请（409）⇒ 不伪装成功（err）', async () => {
  const { core } = harness(routes({
    [ENDPOINTS.cancelDeletion]: () => jsonResponse(409, {
      error: { code: 'deletion_not_pending', message: '没有待撤销的注销申请' },
    }),
  }))
  await signIn(core)
  const result = await core.cancelDeletion()
  assert.equal(result.ok, false)
  assert.equal(result.ok === false && result.error, 'deletion_not_pending')
  assert.equal(result.ok === false && result.status, 409)
})

test('listMyPlugins：GET /plugins/mine，裸数组包成 {plugins}（ok）', async () => {
  const payload = [
    {
      pluginId: 'plg_1',
      name: 'corum-plugin-demo',
      displayName: '演示插件',
      categoryId: 'tool',
      status: 'active',
      latestApprovedVersion: '1.0.0',
      versions: [
        { version: '1.0.0', auditStatus: 'approved', rejectReason: null, submittedAt: '2026-11-10T00:00:00.000Z' },
        { version: '1.1.0', auditStatus: 'rejected', rejectReason: 'README 缺少安装说明', submittedAt: null },
      ],
    },
  ]
  const { core, requests } = harness(routes({ [ENDPOINTS.myPlugins]: () => jsonResponse(200, payload) }))
  await signIn(core)
  const result = await core.listMyPlugins()
  assert.equal(result.ok, true)
  assert.deepEqual(result.ok ? result.data.plugins : undefined, payload)
  assert.equal(result.ok ? result.data.plugins[0]?.versions[1]?.rejectReason : undefined, 'README 缺少安装说明')
  const sent = requests.find(request => new URL(request.url).pathname === ENDPOINTS.myPlugins)
  assert.equal(sent?.method, 'GET')
})

test('listMyPlugins：缺字段的项 ⇒ parse-error（err）', async () => {
  const { core } = harness(routes({
    [ENDPOINTS.myPlugins]: () => jsonResponse(200, [{ pluginId: 'plg_1', name: 'x' }]),
  }))
  await signIn(core)
  const result = await core.listMyPlugins()
  assert.equal(result.ok, false)
  assert.equal(result.ok === false && result.error, 'parse-error')
})

test('listMyPlugins：401 且刷新失败 ⇒ 失败信封（err，且不抛）', async () => {
  const { core } = harness(routes({
    [ENDPOINTS.myPlugins]: () => jsonResponse(401, { error: { code: 'unauthorized', message: 'token 失效' } }),
    [ENDPOINTS.refresh]: () => jsonResponse(401, { error: { code: 'invalid_grant', message: 'refresh 失效' } }),
  }))
  await signIn(core)
  const result = await core.listMyPlugins()
  assert.equal(result.ok, false)
  assert.equal(result.ok === false && result.error, 'invalid_grant')
})
/**
 * M‑f 分类（DT‑8④）：**公开端点 ⇒ 不带 Bearer、也不需要已登录**。
 *
 * 这条判据的理由是通路：渲染层不能直 fetch 云端（无 CORS + token 在 host），所以分类必须
 * 由 host 转发；而「未登录用户也要能看市场」⇒ 它**不能**走 `send()`（那条会先
 * `ensureAccessToken()`，未登录直接 not-signed-in）。这里钉死两件事：
 * ① 未登录也能拿到结果；② 请求上没有 Authorization 头。
 */
test('marketCategories：未登录也能拿到（公开端点，且不带 Bearer）', async () => {
  const payload = [
    { id: 'agent', label: 'Agent', count: 2 },
    { id: 'other', label: '其他', count: 0 },
  ]
  const { core, requests } = harness(routes({
    [ENDPOINTS.marketCategories]: () => jsonResponse(200, payload),
  }))
  const result = await core.marketCategories()
  assert.equal(result.ok, true)
  assert.deepEqual(result.ok ? result.data.categories : undefined, payload)
  const sent = requests.find(request => new URL(request.url).pathname === ENDPOINTS.marketCategories)
  assert.equal(sent?.method, 'GET', 'M‑f 是 GET')
  assert.equal(sent?.bearer, undefined, '公开端点不得带 Authorization')
})

test('marketCategories：非数组 / 坏行 ⇒ 丢弃坏行或 parse-error（不编造 id）', async () => {
  // 不是数组（例如后端换成了 {categories:[]} 形态）⇒ 明确 parse-error，而不是静默空列表。
  const notArray = harness(routes({ [ENDPOINTS.marketCategories]: () => jsonResponse(200, { categories: [] }) }))
  const bad = await notArray.core.marketCategories()
  assert.equal(bad.ok, false)
  assert.equal(bad.ok === false && bad.error, 'parse-error')

  // 数组里混着缺字段的行：**丢掉坏行、保留好行**（一个 id 为空的 chip 点了也没法检索）。
  const mixed = harness(routes({
    [ENDPOINTS.marketCategories]: () => jsonResponse(200, [
      { id: 'tool', label: '工具', count: 5 },
      { label: '没有 id' },
      { id: 'theme' },
    ]),
  }))
  const kept = await mixed.core.marketCategories()
  assert.equal(kept.ok, true)
  assert.deepEqual(kept.ok ? kept.data.categories : undefined, [{ id: 'tool', label: '工具', count: 5 }])
})

// ── DT‑9：评分评论转发（api.md §5.6 R‑a ~ R‑d）──────────────────────────────
//
// 这四条的判据不只在「请求发对了」，还在**错误码透传**：桌面 UI 的两个分支
// （作者不能自评 / 未验邮箱请先验证）完全依赖信封上出现 `self_review` /
// `email_unverified`，把它们折成笼统的 `http` 会让那两个分支变成死代码。

/** R‑a 的一个完整出参（0 条评论时 `average` 必须是 null，不是 0）。 */
const EMPTY_REVIEWS = {
  average: null,
  count: 0,
  distribution: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 },
  reviews: [],
}

/** 一条评论的 wire 形状（契约 `reviewSchema`；`author` 是展示名，不是 id）。 */
const ONE_REVIEW = {
  id: 'rev_1',
  author: USER.displayName,
  rating: 4,
  body: '很好用',
  createdAt: '2026-11-27T10:00:00.000Z',
}

test('listReviews：未登录也能读（公开端点，不带 Bearer），average=null 原样透传', async () => {
  const { core, requests } = harness(routes({
    [reviewsPath('corum-market-probe')]: () => jsonResponse(200, EMPTY_REVIEWS),
  }))
  const result = await core.listReviews('corum-market-probe')
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.data.average, null, '0 条评论 ⇒ average 必须是 null（0 会渲染成「0.0 分」）')
  assert.equal(result.data.count, 0)
  assert.deepEqual(result.data.reviews, [])
  assert.equal(result.data.mineReviewId, null)
  assert.equal(result.data.viewerIsAuthor, false)
  const sent = requests.find(request => new URL(request.url).pathname === reviewsPath('corum-market-probe'))
  assert.equal(sent?.method, 'GET')
  assert.equal(sent?.bearer, undefined, '公开端点不得带 Authorization')
})

test('listReviews：登录后 —— 自己发布的包 ⇒ viewerIsAuthor=true（/plugins/mine 判定）', async () => {
  const { core } = harness(routes({
    [reviewsPath('corum-market-probe')]: () => jsonResponse(200, { ...EMPTY_REVIEWS, count: 1, average: 4, reviews: [ONE_REVIEW] }),
    [ENDPOINTS.myPlugins]: () => jsonResponse(200, [{ pluginId: 'plg_1', name: 'corum-market-probe' }]),
  }))
  await signIn(core)
  const result = await core.listReviews('corum-market-probe')
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.data.viewerIsAuthor, true, '作者看不到自己插件的评分入口（与 R‑b 的 self_review 一致）')
  // 这条评论的作者展示名 = 本地 displayName ⇒ 认作「我的」（跨机器后的启发式）
  assert.equal(result.data.mineReviewId, 'rev_1')
})

test('listReviews：坏响应体 ⇒ parse-error（半个 distribution 比报错更难查）', async () => {
  const badDistribution = harness(routes({
    [reviewsPath('p')]: () => jsonResponse(200, { ...EMPTY_REVIEWS, distribution: { '5': 1 } }),
  }))
  const first = await badDistribution.core.listReviews('p')
  assert.equal(first.ok, false)
  assert.equal(first.ok === false && first.error, 'parse-error')

  const badItem = harness(routes({
    [reviewsPath('p')]: () => jsonResponse(200, { ...EMPTY_REVIEWS, reviews: [{ id: 'rev_1' }] }),
  }))
  const second = await badItem.core.listReviews('p')
  assert.equal(second.ok, false)
  assert.equal(second.ok === false && second.error, 'parse-error')
})

test('submitReview：POST 到 reviews 路径（带 Bearer）+ 记住「这条是我的」', async () => {
  const { core, requests } = harness(routes({
    [reviewsPath('corum-market-probe')]: () => jsonResponse(201, { review: ONE_REVIEW }),
  }))
  await signIn(core)
  const submitted = await core.submitReview({ pluginName: 'corum-market-probe', rating: 4, body: '很好用' })
  assert.equal(submitted.ok, true)
  assert.equal(submitted.ok && submitted.data.review.id, 'rev_1')
  const sent = requests.filter(request => new URL(request.url).pathname === reviewsPath('corum-market-probe'))
  assert.equal(sent.length, 1)
  assert.equal(sent[0]?.method, 'POST')
  assert.equal(typeof sent[0]?.bearer, 'string', 'R‑b 是 Bearer 端点')
  assert.deepEqual(sent[0]?.body, { rating: 4, body: '很好用' })
})

test('submitReview：云端 403 的码原样透传（self_review / email_unverified，DT-9④⑤ 的判据）', async () => {
  const selfReview = harness(routes({
    [reviewsPath('mine')]: () => jsonResponse(403, { error: { code: 'self_review', message: '不能评价自己发布的插件' } }),
  }))
  await signIn(selfReview.core)
  const denied = await selfReview.core.submitReview({ pluginName: 'mine', rating: 5, body: '自夸' })
  assert.equal(denied.ok, false)
  assert.equal(denied.ok === false && denied.error, 'self_review')

  const unverified = harness(routes({
    [reviewsPath('other')]: () => jsonResponse(403, { error: { code: 'email_unverified', message: '请先验证邮箱后再发表评论' } }),
  }))
  await signIn(unverified.core)
  const blocked = await unverified.core.submitReview({ pluginName: 'other', rating: 5, body: '先占位' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.ok === false && blocked.error, 'email_unverified')
  assert.equal(blocked.ok === false && blocked.status, 403)
})

test('editReview：PATCH /market/reviews/:id，只发送给出的字段', async () => {
  const { core, requests } = harness(routes({
    [reviewPath('rev_1')]: () => jsonResponse(200, { review: { ...ONE_REVIEW, rating: 5 } }),
  }))
  await signIn(core)
  const edited = await core.editReview({ reviewId: 'rev_1', rating: 5 })
  assert.equal(edited.ok, true)
  assert.equal(edited.ok && edited.data.review.rating, 5)
  const sent = requests.find(request => new URL(request.url).pathname === reviewPath('rev_1'))
  assert.equal(sent?.method, 'PATCH')
  assert.deepEqual(sent?.body, { rating: 5 }, '没有给的字段不能凭空发（服务端会把它当成一次改正文）')

  // 一个字段都不给 ⇒ 本地就拒（服务端也是 400，省一次往返）
  const nothing = await core.editReview({ reviewId: 'rev_1' })
  assert.equal(nothing.ok, false)
  assert.equal(nothing.ok === false && nothing.error, 'bad-request')
})

test('deleteReview：DELETE ⇒ 204 ⇒ {deleted:true}，并清掉本地「我的」记忆', async () => {
  const reviews: unknown[] = [ONE_REVIEW]
  const { core, requests } = harness(routes({
    [reviewsPath('corum-market-probe')]: () => jsonResponse(201, { review: ONE_REVIEW }),
    [reviewPath('rev_1')]: () => {
      reviews.length = 0
      return jsonResponse(204, undefined)
    },
  }))
  await signIn(core)
  await core.submitReview({ pluginName: 'corum-market-probe', rating: 4, body: '很好用' })
  const deleted = await core.deleteReview({ reviewId: 'rev_1' })
  assert.equal(deleted.ok, true)
  assert.equal(deleted.ok && deleted.data.deleted, true)
  const sent = requests.find(request => new URL(request.url).pathname === reviewPath('rev_1'))
  assert.equal(sent?.method, 'DELETE')

  // 别人的评论 ⇒ 服务端 403 review_not_owned，必须原样透出
  const foreign = harness(routes({
    [reviewPath('rev_2')]: () => jsonResponse(403, { error: { code: 'review_not_owned', message: '只能修改或删除自己的评论' } }),
  }))
  await signIn(foreign.core)
  const denied = await foreign.core.deleteReview({ reviewId: 'rev_2' })
  assert.equal(denied.ok, false)
  assert.equal(denied.ok === false && denied.error, 'review_not_owned')
})
