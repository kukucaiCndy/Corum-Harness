import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AUTH_ERROR_CODES } from '../../src/domains/auth/codes.js'
import { OAUTH_ONLY_CHANGE_PASSWORD_MESSAGE } from '../../src/domains/auth/change-password.js'
import { verifyPassword } from '../../src/domains/auth/password.js'
import {
  API,
  auditRows,
  bearer,
  liveRefreshCount,
  loginAccount,
  refreshRevokedReasons,
  refreshRows,
  refreshTokens,
  registerAndVerify,
  resetRateLimits,
  useAuthHarness,
  userSecretRow,
} from './support.js'

/**
 * **AUTH‑11（`POST /me/password` 已登录改密）** 的回归用例。
 *
 * 判据逐条对应 step-02 AUTH‑11：
 *  · ① 验旧口令（错 ⇒ `401 invalid_password`，不泄露账号细节）；
 *  · ② 成功后吊销该用户**全部** refresh（含当前设备）+ `204`；下一次**刷新**必须重新登录，
 *    而**旧 access 仍可用**（无状态 JWT 的既定行为，15min 窗口内 —— 这条也一起钉住）；
 *  · ③ `audit_logs(password.changed)` 有行；
 *  · ④ OAuth‑only（`password_hash IS NULL`）**明确拒绝**为 `409 last_login_method`，
 *    P0 **不伪造** `?reauth=1` 的 provider 挑战（AUTH‑5 随 E‑2 移 P1‑16）。
 */

interface ErrorBody {
  error: { code: string; message: string }
}

const NEW_PASSWORD = 'changed-password-2026'

describe('AUTH-11 · 已登录改密', () => {
  const harness = useAuthHarness()

  beforeEach(() => {
    resetRateLimits(harness)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('① 旧密码错 ⇒ 401 invalid_password，且不改口令、不回显账号细节', async () => {
    const account = await registerAndVerify(harness)
    const login = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName: 'Mac',
    })

    const res = await harness.api.post(
      `${API}/me/password`,
      { oldPassword: 'wrong-old-password-1', newPassword: NEW_PASSWORD },
      { headers: bearer(login.accessToken) },
    )
    expect(res.statusCode).toBe(401)
    const body = res.json<ErrorBody>()
    expect(body.error.code).toBe(AUTH_ERROR_CODES.invalidPassword)
    // 不泄露账号细节（不回显邮箱、不说「这个账号没有密码」）
    const serialized = JSON.stringify(body)
    expect(serialized).not.toContain(account.email)
    expect(serialized).not.toContain(account.password)
    expect(serialized).not.toContain(NEW_PASSWORD)

    // 口令没变
    const hash = (await userSecretRow(harness, account.userId)).password_hash ?? ''
    expect(await verifyPassword(hash, account.password)).toBe(true)
    expect(await verifyPassword(hash, NEW_PASSWORD)).toBe(false)
    // 也没写审计（失败的改密不算 password.changed）——收窄到本用例的账号：
    // 同文件的其它用例会写同动作的行，全库口径会让「恰好 0 条」变成对用例顺序的隐式依赖
    expect(
      await auditRows(harness, 'password.changed', { userId: account.userId }),
    ).toHaveLength(0)
  })

  it('② 改密成功 ⇒ 204 + 全部 refresh 吊销（含当前设备）+ 旧 access 仍可用 + 旧 refresh 失效', async () => {
    const account = await registerAndVerify(harness)
    const mac = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName: 'Mac',
    })
    const win = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName: 'Win',
    })

    const res = await harness.api.post(
      `${API}/me/password`,
      { oldPassword: account.password, newPassword: NEW_PASSWORD },
      { headers: bearer(mac.accessToken) },
    )
    expect(res.statusCode).toBe(204)
    expect(res.body).toBe('')

    // ② 全部 refresh 吊销（含当前设备），理由统一
    expect(await liveRefreshCount(harness, { userId: account.userId })).toBe(0)
    const reasons = await refreshRevokedReasons(harness, account.userId)
    expect(reasons).toHaveLength(2)
    expect(reasons.every((reason) => reason === 'password_reset')).toBe(true)
    expect((await refreshTokens(harness, mac.refreshToken)).statusCode).toBe(401)
    expect((await refreshTokens(harness, win.refreshToken)).statusCode).toBe(401)

    // **旧 access 仍然可用**（无状态 JWT 的既定行为；15min 窗口内的判据）
    const stillAuthed = await harness.api.get(`${API}/auth/sessions`, {
      headers: bearer(mac.accessToken),
    })
    expect(stillAuthed.statusCode).toBe(200)

    // 口令真的换了
    const hash = (await userSecretRow(harness, account.userId)).password_hash ?? ''
    expect(await verifyPassword(hash, NEW_PASSWORD)).toBe(true)
    expect(await verifyPassword(hash, account.password)).toBe(false)

    // ③ 审计一行，metadata 记吊销条数与流程（不含口令/token）
    const audits = await auditRows(harness, 'password.changed')
    expect(audits).toHaveLength(1)
    expect(audits[0]?.actor_user_id).toBe(account.userId)
    expect(audits[0]?.target_id).toBe(account.userId)
    expect(audits[0]?.metadata?.flow).toBe('authenticated_change')
    expect(audits[0]?.metadata?.revokedRefreshCount).toBe(2)
    const serialized = JSON.stringify(audits[0])
    expect(serialized).not.toContain(account.password)
    expect(serialized).not.toContain(NEW_PASSWORD)
    expect(serialized).not.toContain('argon2')
  })

  it('② 旧 access 的可用窗口是 15min：越过 900s ⇒ 401 token_expired', async () => {
    const account = await registerAndVerify(harness)
    const login = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName: 'Mac',
    })

    const changed = await harness.api.post(
      `${API}/me/password`,
      { oldPassword: account.password, newPassword: NEW_PASSWORD },
      { headers: bearer(login.accessToken) },
    )
    expect(changed.statusCode).toBe(204)

    harness.clock.advance(900 * 1000 + 1000)
    const later = await harness.api.get(`${API}/auth/sessions`, {
      headers: bearer(login.accessToken),
    })
    expect(later.statusCode).toBe(401)
    expect(later.json<ErrorBody>().error.code).toBe(AUTH_ERROR_CODES.tokenExpired)
  })

  it('② 改密后必须重新登录：新口令可登录（拿到新会话），旧口令 401', async () => {
    const account = await registerAndVerify(harness)
    const login = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName: 'Mac',
    })
    await harness.api.post(
      `${API}/me/password`,
      { oldPassword: account.password, newPassword: NEW_PASSWORD },
      { headers: bearer(login.accessToken) },
    )

    const oldPassword = await harness.api.post(`${API}/auth/login`, {
      email: account.email,
      password: account.password,
      remoteAddress: '198.51.100.240',
    })
    expect(oldPassword.statusCode).toBe(401)
    expect(oldPassword.json<ErrorBody>().error.code).toBe(AUTH_ERROR_CODES.invalidCredentials)

    const fresh = await loginAccount(harness, { email: account.email, password: NEW_PASSWORD })
    expect((await refreshTokens(harness, fresh.refreshToken)).statusCode).toBe(200)
  })

  it('④ OAuth-only（password_hash IS NULL）⇒ 409 last_login_method，且**不伪造** provider 挑战', async () => {
    const oauthUser = await harness.factory().user()
    await harness.database.sql.unsafe('update public.users set password_hash = null where id = $1', [
      oauthUser.id,
    ])
    const device = await harness.factory().device({ userId: oauthUser.id })
    // 直接签一枚 access（这类账号在 P0 没有可用登录方式，走不到 /auth/login）
    const access = await harness.services.tokens.sign({
      userId: oauthUser.id,
      role: 'user',
      deviceId: device.id,
    })

    const res = await harness.api.post(
      `${API}/me/password?reauth=1`,
      { oldPassword: 'any-old-password-1', newPassword: NEW_PASSWORD },
      { headers: bearer(access.token) },
    )

    expect(res.statusCode).toBe(409)
    const body = res.json<ErrorBody>()
    expect(body.error.code).toBe(AUTH_ERROR_CODES.lastLoginMethod)
    expect(body.error.message).toBe(OAUTH_ONLY_CHANGE_PASSWORD_MESSAGE)
    // P0 的落点判据：**明确拒绝**，不假装有 reauth 流程
    expect(body.error.message).toContain('P0')
    expect(body.error.message).not.toMatch(/https?:\/\//) // 没有任何挑战/重定向地址
    expect(body.error.message).not.toContain('state=') // 没有 OAuth 参数
    expect(res.headers['location']).toBeUndefined() // 不是 302 到 provider

    // 没有"首设密码"的后门：password_hash 仍是 NULL
    expect((await userSecretRow(harness, oauthUser.id)).password_hash).toBeNull()
    expect(
      await auditRows(harness, 'password.changed', { userId: oauthUser.id }),
    ).toHaveLength(0)
  })

  it('?reauth=1 之外的非法查询参数 ⇒ 400（形状先校验，再谈业务）', async () => {
    const account = await registerAndVerify(harness)
    const login = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName: 'Mac',
    })
    const res = await harness.api.post(
      `${API}/me/password?reauth=2`,
      { oldPassword: account.password, newPassword: NEW_PASSWORD },
      { headers: bearer(login.accessToken) },
    )
    expect(res.statusCode).toBe(400)
  })

  it('新口令弱于契约下限 ⇒ 400，且口令不变', async () => {
    const account = await registerAndVerify(harness)
    const login = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName: 'Mac',
    })
    const res = await harness.api.post(
      `${API}/me/password`,
      { oldPassword: account.password, newPassword: 'short1' },
      { headers: bearer(login.accessToken) },
    )
    expect(res.statusCode).toBe(400)
    const hash = (await userSecretRow(harness, account.userId)).password_hash ?? ''
    expect(await verifyPassword(hash, account.password)).toBe(true)
  })

  it('未认证 ⇒ 401（真鉴权，不走假的 actor）', async () => {
    const res = await harness.api.post(`${API}/me/password`, {
      oldPassword: 'whatever-1',
      newPassword: NEW_PASSWORD,
    })
    expect(res.statusCode).toBe(401)
  })

  /**
   * **F1 回归（终验 `step2.md` §6.1，2026‑12 修复）**：改密的「所有会话立刻失效」不得被
   * F‑2 的 45s 宽限窗口绕过。
   *
   * 缺陷形态：`login → refresh（父行 rotated + grace_until=now+45s）→ 改密 → 重放父 refresh`
   * 原先拿到 **200** 并换出一对新 token（库内重新出现一条活 refresh），因为
   * `revokeAllRefreshForUser()` 只吊销 `revoked_at IS NULL` 的活行，已 rotated 的父行仍带
   * 未来的 `grace_until`，`rotate.ts` 的宽限分支先于「`password_reset` ⇒ invalid」命中。
   *
   * 修法（`sessions.ts#revokeAllRefreshForUser`）：同事务内把该用户全部历史 rotated 行的
   * `grace_until` 清成 `NULL`。**不动** `revoked_reason`、不删行、不碰审计。
   */
  it('② F1 回归：改密后重放「宽限期内的旧 rotated refresh」⇒ 401（换不出新会话）', async () => {
    const account = await registerAndVerify(harness)
    const login = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName: 'Mac',
    })

    // 前置：先正常轮换一次 ⇒ 父行 rotated 且带 45s 宽限期（F‑2 的容错窗口就在这儿）
    const rotated = await refreshTokens(harness, login.refreshToken)
    expect(rotated.statusCode).toBe(200)
    const [parent] = await refreshRows(harness, login.deviceId)
    expect(parent?.revoked_reason).toBe('rotated')
    expect(parent?.grace_until?.getTime()).toBe(harness.clock.now() + 45_000)

    const changed = await harness.api.post(
      `${API}/me/password`,
      { oldPassword: account.password, newPassword: NEW_PASSWORD },
      { headers: bearer(login.accessToken) },
    )
    expect(changed.statusCode).toBe(204)

    // ① 真正的判据：重放那枚「45s 内本来会被当成网络重试」的父 refresh ⇒ 401，不发新对
    const replay = await refreshTokens(harness, login.refreshToken)
    expect(replay.statusCode).toBe(401)
    expect(replay.body.accessToken).toBeUndefined()
    expect(replay.body.refreshToken).toBeUndefined()
    // 两种合法的 401 理由（本次落 `refresh_reuse_detected`：宽限不再命中 ⇒ 走重用检测）；
    // 写成集合是因为判据是「绝不 200」，将来把这个分支改判 `token_invalid` 不该让用例变红
    expect([AUTH_ERROR_CODES.refreshReuseDetected, AUTH_ERROR_CODES.tokenInvalid]).toContain(
      replay.body.error?.code,
    )

    // ② 机制判据：历史 rotated 行的宽限窗口已关，但**轮换链的 reason 原样保留**（AUTH-4①）
    const rows = await refreshRows(harness, login.deviceId)
    expect(rows[0]?.revoked_reason).toBe('rotated')
    expect(rows[0]?.revoked_at).toBeInstanceOf(Date)
    for (const row of rows) expect(row.grace_until).toBeNull()
    expect(await liveRefreshCount(harness, { userId: account.userId })).toBe(0)

    // 审计不丢：`password.changed` 仍在（宽限清理只清 `grace_until`，一行审计都没动）
    const audits = await auditRows(harness, 'password.changed', { userId: account.userId })
    expect(audits).toHaveLength(1)
    expect(audits[0]?.metadata?.flow).toBe('authenticated_change')
  })
})