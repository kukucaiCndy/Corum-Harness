import { randomUUID } from 'node:crypto'

import { importPKCS8, importSPKI, jwtVerify, SignJWT } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AUTH_ERROR_CODES } from '../../src/domains/auth/codes.js'
import { hashOpaqueToken } from '../../src/domains/auth/tokens.js'
import {
  API,
  auditRows,
  bearer,
  deviceRow,
  loginAccount,
  refreshTokens,
  registerAndVerify,
  resetRateLimits,
  uniqueEmail,
  useAuthHarness,
  userSecretRow,
  type Account,
  type LoginBody,
} from './support.js'

/**
 * **AUTH‑3（登录 + 会话签发）** 的回归用例。
 *
 * 判据逐条对应 step-02 AUTH‑3：
 *  · ① `/auth/login` 返回 `{accessToken, refreshToken, accessExpiresIn:900, deviceId}`；
 *  · ② access 能用**公钥**验签、`exp-iat=900`、`iss`/`aud` 都等于配置值
 *    （改任一个 ⇒ 服务端就 401，不只是本地验签失败）；
 *  · ③ `refresh_tokens` 只有 `token_hash`（SELECT 复核无明文列）；
 *  · ④ 同一用户两设备 ⇒ 两条独立 `devices` 行、两条 refresh、互不影响；
 *  · ⑤ 非法 / 过期 access ⇒ `401 token_invalid` / `401 token_expired`（**两者必须可区分**）；
 *  · ⑥ `banned` ⇒ `403 account_banned`；未验邮箱 ⇒ `403 email_unverified`。
 *
 * 还额外钉住「先验密码、再谈状态」的顺序口径（否则账号状态会变成不需要口令的枚举通道）。
 */

interface ErrorBody {
  error: { code: string; message: string }
}

describe('AUTH-3 · 登录与会话签发', () => {
  const harness = useAuthHarness()

  beforeEach(() => {
    resetRateLimits(harness)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function freshSession(deviceName = '测试设备', platform = 'darwin'): Promise<{
    account: Account
    login: LoginBody
  }> {
    const account = await registerAndVerify(harness)
    const login = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName,
      platform,
    })
    return { account, login }
  }

  it('① 登录出参形状：accessExpiresIn=900 + deviceId；设备行按入参落库', async () => {
    const { account, login } = await freshSession('MacBook Pro', 'darwin')

    expect(login.accessExpiresIn).toBe(900)
    expect(login.accessToken.split('.').length).toBe(3) // JWS compact 三段
    expect(login.refreshToken.length).toBeGreaterThanOrEqual(43) // 32B base64url
    expect(login.deviceId).toMatch(/^[0-9a-f-]{36}$/)
    expect(login.user.id).toBe(account.userId)
    expect(login.user.email).toBe(account.email)
    expect(login.user.emailVerified).toBe(true)
    // `Me` 不含口令哈希（契约 meSchema 之外的字段不会外流）
    expect(JSON.stringify(login.user)).not.toContain('argon2')

    const device = await deviceRow(harness, login.deviceId)
    expect(device.name).toBe('MacBook Pro')
    expect(device.platform).toBe('darwin')
    expect(device.revoked_at).toBeNull()
    expect(device.last_seen_at.getTime()).toBe(harness.clock.now())
  })

  it('② 公钥验签：EdDSA + kid + exp-iat=900 + iss/aud 等于配置值', async () => {
    const { account, login } = await freshSession()
    const { jwt } = harness.api.config

    const publicKey = await importSPKI(jwt.publicKey, 'EdDSA')
    const { payload, protectedHeader } = await jwtVerify(login.accessToken, publicKey, {
      algorithms: ['EdDSA'],
      issuer: jwt.issuer,
      audience: jwt.audience,
      // **验签也必须用可控时钟**：token 的 iat/exp 是 harness 冻结的「现在」（2026-03-01）
      // 算出来的，jose 缺省拿真实时间去比 `exp` ⇒ 这里必然 JWTExpired（与服务端行为无关，
      // 服务端自己的 verify 走的是注入时钟）。判据要测的是「claim 对不对」，不是「真实时间」。
      currentDate: new Date(harness.clock.now()),
    })

    expect(protectedHeader.alg).toBe('EdDSA')
    expect(protectedHeader.kid).toBe(jwt.keyId)
    expect(protectedHeader.typ).toBe('JWT')
    expect(payload.iss).toBe(jwt.issuer)
    expect(payload.aud).toBe(jwt.audience)
    expect(payload.sub).toBe(account.userId)
    expect(payload.deviceId).toBe(login.deviceId)
    expect(payload.role).toBe('user')
    expect(Number(payload.exp) - Number(payload.iat)).toBe(900)
    expect(payload.iat).toBe(harness.clock.now() / 1000)
  })

  it('② 改 iss / aud 的 token 一律被服务端拒为 401 token_invalid（不只是本地验签失败）', async () => {
    const { account, login } = await freshSession()
    const { jwt } = harness.api.config
    const signingKey = await importPKCS8(jwt.privateKey, 'EdDSA')
    const now = Math.floor(harness.clock.now() / 1000)

    const signWith = async (issuer: string, audience: string): Promise<string> =>
      new SignJWT({ deviceId: login.deviceId, role: 'user' })
        .setProtectedHeader({ alg: 'EdDSA', kid: jwt.keyId, typ: 'JWT' })
        .setIssuer(issuer)
        .setAudience(audience)
        .setSubject(account.userId)
        .setJti(randomUUID())
        .setIssuedAt(now)
        .setExpirationTime(now + 900)
        .sign(signingKey)

    const cases: Array<{ label: string; token: string }> = [
      { label: 'iss 不符', token: await signWith('https://evil.example', jwt.audience) },
      { label: 'aud 不符', token: await signWith(jwt.issuer, 'evil-audience') },
    ]

    for (const testCase of cases) {
      const res = await harness.api.get(`${API}/auth/sessions`, {
        headers: bearer(testCase.token),
      })
      expect(res.statusCode, testCase.label).toBe(401)
      expect(res.json<ErrorBody>().error.code, testCase.label).toBe(AUTH_ERROR_CODES.tokenInvalid)
    }

    // 对照：用同一把私钥、正确的 iss/aud ⇒ 同一端点 200（证明上面两条失败是 claim 判据，不是别的原因）
    const good = await signWith(jwt.issuer, jwt.audience)
    const ok = await harness.api.get(`${API}/auth/sessions`, { headers: bearer(good) })
    expect(ok.statusCode).toBe(200)
  })

  it('③ refresh_tokens 只存 token_hash（32 字节 SHA-256），库里没有明文列', async () => {
    const { login } = await freshSession()

    const columns = await harness.database.sql.unsafe<Array<{ column_name: string; data_type: string }>>(
      `select column_name, data_type from information_schema.columns
        where table_schema = 'public' and table_name = 'refresh_tokens' order by ordinal_position`,
    )
    const names = columns.map((column) => column.column_name)
    expect(names).toContain('token_hash')
    // 「明文列」的三种常见误写都必须不存在
    expect(names).not.toContain('token')
    expect(names).not.toContain('refresh_token')
    expect(names).not.toContain('plaintext')

    const rows = await harness.database.sql.unsafe<Array<{ id: string }>>(
      'select id from public.refresh_tokens where device_id = $1',
      [login.deviceId],
    )
    const row = rows[0]
    expect(row).toBeDefined()

    // 落在库里的就是 SHA-256(明文) 的原始 32 字节
    const hashes = await harness.database.sql.unsafe<Array<{ hex: string; bytes: number }>>(
      'select encode(token_hash, \'hex\') as hex, octet_length(token_hash) as bytes from public.refresh_tokens where id = $1',
      [row?.id],
    )
    expect(hashes[0]?.bytes).toBe(32)
    expect(hashes[0]?.hex).toBe(hashOpaqueToken(login.refreshToken).toString('hex'))

    // 整行 dump 成 JSON 也不出现明文 token（这是「库里只有哈希」最直接的判据）
    const dumped = await harness.database.sql.unsafe<Array<{ json: string }>>(
      'select row_to_json(t)::text as json from public.refresh_tokens t where t.id = $1',
      [row?.id],
    )
    expect(dumped[0]?.json).toBeDefined()
    expect(dumped[0]?.json).not.toContain(login.refreshToken)
    expect(dumped[0]?.json).toContain(hashes[0]?.hex ?? '__missing__')
  })

  it('④ 同用户两设备 ⇒ 两条 devices + 两条 refresh，互不影响', async () => {
    const account = await registerAndVerify(harness)
    const mac = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName: 'Mac',
      platform: 'darwin',
    })
    const win = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName: 'Win',
      platform: 'win32',
    })

    expect(mac.deviceId).not.toBe(win.deviceId)
    expect(mac.refreshToken).not.toBe(win.refreshToken)

    const devices = await harness.database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.devices where user_id = $1 and revoked_at is null',
      [account.userId],
    )
    expect(devices[0]?.n).toBe(2)

    // 刷新 A 不影响 B（AUTH-3④ 的「互不影响」）
    const refreshedMac = await refreshTokens(harness, mac.refreshToken)
    expect(refreshedMac.statusCode).toBe(200)
    const refreshedWin = await refreshTokens(harness, win.refreshToken)
    expect(refreshedWin.statusCode).toBe(200)

    // 两条链各自只有一条活 refresh
    const live = await harness.database.sql.unsafe<Array<{ device_id: string; n: number }>>(
      `select device_id, count(*)::int as n from public.refresh_tokens
        where user_id = $1 and revoked_at is null group by device_id order by n desc`,
      [account.userId],
    )
    expect(live.map((row) => row.n)).toEqual([1, 1])
  })

  it('⑤ 非法 access ⇒ 401 token_invalid；过期 access ⇒ 401 token_expired（两者可区分）', async () => {
    const { account, login } = await freshSession()

    const garbage = await harness.api.get(`${API}/auth/sessions`, { headers: bearer('not-a-jwt') })
    expect(garbage.statusCode).toBe(401)
    expect(garbage.json<ErrorBody>().error.code).toBe(AUTH_ERROR_CODES.tokenInvalid)

    // 用注入时钟签一枚「已经过期」的 access（**不 sleep**：时钟是唯一时间源）
    const expired = await harness.services.tokens.sign({
      userId: account.userId,
      role: 'user',
      deviceId: login.deviceId,
      issuedAtSeconds: Math.floor(harness.clock.now() / 1000) - 2000,
    })
    const expiredRes = await harness.api.get(`${API}/auth/sessions`, {
      headers: bearer(expired.token),
    })
    expect(expiredRes.statusCode).toBe(401)
    expect(expiredRes.json<ErrorBody>().error.code).toBe(AUTH_ERROR_CODES.tokenExpired)

    // 缺 Bearer ⇒ 401 unauthorized（不是 token_invalid：这不是「给了坏 token」）
    const missing = await harness.api.get(`${API}/auth/sessions`)
    expect(missing.statusCode).toBe(401)
    expect(missing.json<ErrorBody>().error.code).toBe('unauthorized')
  })

  it('⑥ banned ⇒ 403 account_banned；deleted_pending ⇒ 403 account_deleted_pending', async () => {
    const banned = await harness.factory().user({
      email: uniqueEmail('banned'),
      status: 'banned',
    })
    const bannedRes = await harness.api.post(`${API}/auth/login`, {
      email: banned.email,
      password: banned.password,
    })
    expect(bannedRes.statusCode).toBe(403)
    expect(bannedRes.json<ErrorBody>().error.code).toBe(AUTH_ERROR_CODES.accountBanned)

    const pending = await harness.factory().user({
      email: uniqueEmail('pending'),
      status: 'deleted_pending',
      deletionScheduledAt: new Date(harness.clock.now() + 7 * 24 * 3600 * 1000),
    })
    const pendingRes = await harness.api.post(`${API}/auth/login`, {
      email: pending.email,
      password: pending.password,
    })
    expect(pendingRes.statusCode).toBe(403)
    expect(pendingRes.json<ErrorBody>().error.code).toBe(AUTH_ERROR_CODES.accountDeletedPending)
  })

  it('⑥ 未验邮箱 ⇒ 403 email_unverified（口令对了才判状态）', async () => {
    const account = await registerAccountUnverified()
    const res = await harness.api.post(`${API}/auth/login`, {
      email: account.email,
      password: account.password,
    })
    expect(res.statusCode).toBe(403)
    expect(res.json<ErrorBody>().error.code).toBe(AUTH_ERROR_CODES.emailUnverified)

    // 口令错时**先**报 invalid_credentials（否则账号状态变成不需要口令的枚举通道）
    const wrong = await harness.api.post(`${API}/auth/login`, {
      email: account.email,
      password: 'definitely-wrong-1',
    })
    expect(wrong.statusCode).toBe(401)
    expect(wrong.json<ErrorBody>().error.code).toBe(AUTH_ERROR_CODES.invalidCredentials)
  })

  it('密码错 / 邮箱不存在 / OAuth-only（无口令哈希）⇒ 同一个 401 invalid_credentials 与同一句文案', async () => {
    const { account } = await freshSession()

    const badPassword = await harness.api.post(`${API}/auth/login`, {
      email: account.email,
      password: 'wrong-password-1',
    })
    const unknownEmail = await harness.api.post(`${API}/auth/login`, {
      email: uniqueEmail('nobody'),
      password: account.password,
    })

    // OAuth-only：库里 password_hash 为 NULL（P0 无 OAuth ⇒ 这类账号没有可用登录方式）
    const oauthOnly = await harness.factory().user({ email: uniqueEmail('oauth') })
    await harness.database.sql.unsafe('update public.users set password_hash = null where id = $1', [
      oauthOnly.id,
    ])
    const oauthRes = await harness.api.post(`${API}/auth/login`, {
      email: oauthOnly.email,
      password: 'whatever-password-1',
    })

    for (const [label, res] of [
      ['密码错', badPassword],
      ['邮箱不存在', unknownEmail],
      ['OAuth-only', oauthRes],
    ] as const) {
      expect(res.statusCode, label).toBe(401)
      expect(res.json<ErrorBody>().error.code, label).toBe(AUTH_ERROR_CODES.invalidCredentials)
    }
    // 三者的对外文案逐字相同（没有「这个邮箱存在但没设密码」这种枚举通道）
    const messages = new Set(
      [badPassword, unknownEmail, oauthRes].map((res) => res.json<ErrorBody>().error.message),
    )
    expect(messages.size).toBe(1)

    // 失败都落了审计，且**不含**口令/邮箱明文
    const audits = await auditRows(harness, 'login.failed')
    expect(audits.length).toBeGreaterThanOrEqual(3)
    const serialized = JSON.stringify(audits)
    expect(serialized).not.toContain(account.password)
    expect(serialized).not.toContain(account.email)
    expect(serialized).not.toContain('argon2')
    expect(audits.some((row) => row.metadata?.reason === 'bad_password')).toBe(true)
    expect(audits.some((row) => row.metadata?.reason === 'unknown_email')).toBe(true)
    expect(audits.some((row) => row.metadata?.reason === 'password_not_set')).toBe(true)

    // OAuth-only 账号的哈希仍是 NULL（登录失败不会顺手写一个）
    expect((await userSecretRow(harness, oauthOnly.id)).password_hash).toBeNull()
  })

  /** 注册后不点验证链接（AUTH-2② 的前置状态）。 */
  async function registerAccountUnverified(): Promise<Account> {
    const email = uniqueEmail('unverified')
    const res = await harness.api.post(`${API}/auth/register`, {
      email,
      password: 'unverified-password-1',
    })
    expect(res.statusCode).toBe(200)
    return { userId: res.json<{ userId: string }>().userId, email, password: 'unverified-password-1' }
  }
})