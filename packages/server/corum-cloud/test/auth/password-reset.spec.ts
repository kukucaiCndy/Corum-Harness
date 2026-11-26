import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AUTH_ERROR_CODES } from '../../src/domains/auth/codes.js'
import {
  API,
  auditRows,
  liveRefreshCount,
  loginAccount,
  refreshRevokedReasons,
  refreshRows,
  refreshTokens,
  registerAndVerify,
  resetRateLimits,
  tokenFromMail,
  uniqueEmail,
  useAuthHarness,
  userSecretRow,
} from './support.js'
import { verifyPassword } from '../../src/domains/auth/password.js'

/**
 * **AUTH‑6（找回密码）** 的回归用例。
 *
 * 判据逐条对应 step-02 AUTH‑6：
 *  · ① `forgot` 对存在/不存在邮箱都 `202` 且**响应体逐字一致**（防枚举）；
 *  · ② 重置成功 ⇒ 该用户**全部** refresh `revoked_reason='password_reset'`（含当前设备）；
 *  · ③ token **单次消费**、`30min` 过期；
 *  · ④ 重置后旧口令失败、新口令成功。
 */

interface ErrorBody {
  error: { code: string; message: string }
}

const NEW_PASSWORD = 'brand-new-password-2'

describe('AUTH-6 · 找回密码', () => {
  const harness = useAuthHarness()

  beforeEach(() => {
    resetRateLimits(harness)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  /** 请求找回 → 排空队列 → 从邮件正文取 token（链接 → token 这一段也一并证明）。 */
  async function requestResetToken(email: string): Promise<string> {
    const res = await harness.api.post(`${API}/auth/password/forgot`, { email })
    expect(res.statusCode).toBe(202)
    await harness.mailQueue.drain()
    return tokenFromMail(harness.mailer, email, 'reset')
  }

  it('① forgot 对存在/不存在邮箱都 202 且响应体逐字相同，只对存在的账号入队', async () => {
    const account = await registerAndVerify(harness)
    const enqueue = vi.spyOn(harness.mailQueue, 'enqueue')

    const existing = await harness.api.post(`${API}/auth/password/forgot`, { email: account.email })
    const missing = await harness.api.post(`${API}/auth/password/forgot`, {
      email: uniqueEmail('ghost'),
    })

    expect(existing.statusCode).toBe(202)
    expect(missing.statusCode).toBe(202)
    expect(existing.body).toBe(missing.body)
    expect(existing.body).toBe('')
    expect(enqueue).toHaveBeenCalledTimes(1)

    // 密码没有被「顺手」改掉
    expect(
      await verifyPassword((await userSecretRow(harness, account.userId)).password_hash ?? '', account.password),
    ).toBe(true)
  })

  it('① banned 账号不发找回信（对外仍 202，零入队）', async () => {
    const banned = await harness.factory().user({ email: uniqueEmail('banned'), status: 'banned' })
    const enqueue = vi.spyOn(harness.mailQueue, 'enqueue')

    const res = await harness.api.post(`${API}/auth/password/forgot`, { email: banned.email })
    expect(res.statusCode).toBe(202)
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('② 重置成功 ⇒ 全部 refresh 变 password_reset（含当前设备）+ 204 + 审计一行', async () => {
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
    expect(await liveRefreshCount(harness, { userId: account.userId })).toBe(2)

    const token = await requestResetToken(account.email)
    const reset = await harness.api.post(`${API}/auth/password/reset`, {
      token,
      newPassword: NEW_PASSWORD,
    })
    expect(reset.statusCode).toBe(204)
    expect(reset.body).toBe('')

    // 该用户**全部** refresh 吊销，理由统一是 password_reset
    const reasons = await refreshRevokedReasons(harness, account.userId)
    expect(reasons).toHaveLength(2)
    expect(reasons.every((reason) => reason === 'password_reset')).toBe(true)
    expect(await liveRefreshCount(harness, { userId: account.userId })).toBe(0)

    // 两台设备的旧 refresh 都刷不动了
    expect((await refreshTokens(harness, mac.refreshToken)).statusCode).toBe(401)
    expect((await refreshTokens(harness, win.refreshToken)).statusCode).toBe(401)

    // 审计：一条 password.reset，metadata 记吊销条数（不放任何 token/口令）
    const audits = await auditRows(harness, 'password.reset')
    expect(audits).toHaveLength(1)
    expect(audits[0]?.actor_user_id).toBe(account.userId)
    expect(audits[0]?.metadata?.revokedRefreshCount).toBe(2)
    expect(audits[0]?.metadata?.flow).toBe('password_reset')
    const serialized = JSON.stringify(audits[0])
    expect(serialized).not.toContain(account.password)
    expect(serialized).not.toContain(NEW_PASSWORD)
    expect(serialized).not.toContain(token)
  })

  it('③ token 单次消费：二次提交 ⇒ 410 password_reset_used', async () => {
    const account = await registerAndVerify(harness)
    const token = await requestResetToken(account.email)

    const first = await harness.api.post(`${API}/auth/password/reset`, {
      token,
      newPassword: NEW_PASSWORD,
    })
    expect(first.statusCode).toBe(204)

    const second = await harness.api.post(`${API}/auth/password/reset`, {
      token,
      newPassword: 'yet-another-password-3',
    })
    expect(second.statusCode).toBe(410)
    expect(second.json<ErrorBody>().error.code).toBe(AUTH_ERROR_CODES.resetUsed)

    // 二次提交没有覆盖第一次设置的口令
    const hash = (await userSecretRow(harness, account.userId)).password_hash ?? ''
    expect(await verifyPassword(hash, NEW_PASSWORD)).toBe(true)
    expect(await verifyPassword(hash, 'yet-another-password-3')).toBe(false)
  })

  it('③ 30min 过期 ⇒ 410 password_reset_expired，口令不变', async () => {
    const account = await registerAndVerify(harness)
    const token = await requestResetToken(account.email)

    harness.clock.advance(30 * 60 * 1000 + 1000)

    const res = await harness.api.post(`${API}/auth/password/reset`, {
      token,
      newPassword: NEW_PASSWORD,
    })
    expect(res.statusCode).toBe(410)
    expect(res.json<ErrorBody>().error.code).toBe(AUTH_ERROR_CODES.resetExpired)

    const hash = (await userSecretRow(harness, account.userId)).password_hash ?? ''
    expect(await verifyPassword(hash, account.password)).toBe(true)
    expect(await verifyPassword(hash, NEW_PASSWORD)).toBe(false)
  })

  it('③ 库里没有的 token ⇒ 400 password_reset_invalid', async () => {
    const res = await harness.api.post(`${API}/auth/password/reset`, {
      token: 'never-issued-token-value',
      newPassword: NEW_PASSWORD,
    })
    expect(res.statusCode).toBe(400)
    expect(res.json<ErrorBody>().error.code).toBe(AUTH_ERROR_CODES.resetInvalid)
  })

  it('④ 重置后旧口令失败、新口令成功（并拿到一对可用的新会话）', async () => {
    const account = await registerAndVerify(harness)
    // 先确认旧口令本来是对的
    await loginAccount(harness, { email: account.email, password: account.password })

    const token = await requestResetToken(account.email)
    const reset = await harness.api.post(`${API}/auth/password/reset`, {
      token,
      newPassword: NEW_PASSWORD,
    })
    expect(reset.statusCode).toBe(204)

    const oldPassword = await harness.api.post(`${API}/auth/login`, {
      email: account.email,
      password: account.password,
      remoteAddress: '203.0.113.240',
    })
    expect(oldPassword.statusCode).toBe(401)
    expect(oldPassword.json<ErrorBody>().error.code).toBe(AUTH_ERROR_CODES.invalidCredentials)

    const newPassword = await loginAccount(harness, {
      email: account.email,
      password: NEW_PASSWORD,
    })
    expect(newPassword.refreshToken.length).toBeGreaterThanOrEqual(43)
    // 新会话真能用
    expect((await refreshTokens(harness, newPassword.refreshToken)).statusCode).toBe(200)
  })

  it('重置信里只放链接与有效期，不放任何凭据摘要（正文形态口径）', async () => {
    const account = await registerAndVerify(harness)
    const token = await requestResetToken(account.email)

    const message = harness.mailer.outbox.find(
      (candidate) => candidate.to === account.email && candidate.text.includes('/reset-password'),
    )
    expect(message).toBeDefined()
    expect(message?.text).toContain(token) // 链接里带着 token（这是它的唯一用途）
    expect(message?.text).toContain('30')
    expect(message?.text).not.toContain(account.password)
    expect(message?.subject).toContain('corum')
  })

  /**
   * **F1 回归（终验 `step2.md` §6.1）**：找回密码走的是同一个 `revokeAllRefreshForUser()`，
   * 所以「重置后所有会话失效」同样不能被 F‑2 的 45s 宽限窗口绕过。
   *
   * 缺陷形态与改密侧一致：`login → refresh（父行 rotated + grace）→ reset → 重放父 refresh`
   * 原先拿到 200（`revokeAllRefreshForUser` 只碰活行，历史 rotated 父行的 `grace_until` 还在）。
   */
  it('② F1 回归：重置后重放「宽限期内的旧 rotated refresh」⇒ 401（换不出新会话）', async () => {
    const account = await registerAndVerify(harness)
    const login = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName: 'Mac',
      platform: 'darwin',
    })

    const rotated = await refreshTokens(harness, login.refreshToken)
    expect(rotated.statusCode).toBe(200)
    const [parent] = await refreshRows(harness, login.deviceId)
    expect(parent?.revoked_reason).toBe('rotated')
    expect(parent?.grace_until?.getTime()).toBe(harness.clock.now() + 45_000)

    const token = await requestResetToken(account.email)
    const reset = await harness.api.post(`${API}/auth/password/reset`, {
      token,
      newPassword: NEW_PASSWORD,
    })
    expect(reset.statusCode).toBe(204)

    // 判据：重放宽限期内的父 refresh ⇒ 401，不发新对、不产生活行
    const replay = await refreshTokens(harness, login.refreshToken)
    expect(replay.statusCode).toBe(401)
    expect(replay.body.accessToken).toBeUndefined()
    expect(replay.body.refreshToken).toBeUndefined()
    expect([AUTH_ERROR_CODES.refreshReuseDetected, AUTH_ERROR_CODES.tokenInvalid]).toContain(
      replay.body.error?.code,
    )

    // 机制判据：历史 rotated 行的宽限窗口已关，reason 与吊销时间原样保留（不删行）
    const rows = await refreshRows(harness, login.deviceId)
    expect(rows[0]?.revoked_reason).toBe('rotated')
    expect(rows[0]?.revoked_at).toBeInstanceOf(Date)
    for (const row of rows) expect(row.grace_until).toBeNull()
    expect(await liveRefreshCount(harness, { userId: account.userId })).toBe(0)

    // 审计不丢：`password.reset` 仍在（宽限清理一行审计都没动）
    const audits = await auditRows(harness, 'password.reset', { userId: account.userId })
    expect(audits).toHaveLength(1)
    expect(audits[0]?.metadata?.flow).toBe('password_reset')
  })
})