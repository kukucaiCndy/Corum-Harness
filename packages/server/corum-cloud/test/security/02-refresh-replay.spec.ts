import { beforeEach, describe, expect, it } from 'vitest'

import { AUTH_ERROR_CODES } from '../../src/domains/auth/codes.js'
import {
  API,
  auditRows,
  bearer,
  deviceRow,
  liveRefreshCount,
  loginAccount,
  refreshTokens,
  refreshRows,
  registerAndVerify,
  resetRateLimits,
  useAuthHarness,
  type Account,
  type AuthHarness,
  type LoginBody,
} from '../auth/support.js'

/**
 * **SEC‑2 ② refresh 重放 / 超期重用 / 被吊销**（F‑2 + F1 的回归面）。
 *
 * 判据（`steps/step-08-security-closeout.md` SEC‑2①）：
 *  · **重放**：同一枚已经被轮换掉的 refresh 再次出现 —— 45s 宽限期内视为网络重试
 *    （`200` + 换新串，且活链恒为 1，旧串本身绝不能被当作交付物再用第二次）；
 *    越过宽限期则判泄露（`401 refresh_reuse_detected` + 该设备**全部** refresh 吊销）。
 *  · **被吊销**：设备被撤销 / 改密 / 登出之后，旧 refresh 一律 `401`，且不换出新对。
 *  · **不泄露**：拒绝响应不回显提交的 refresh 明文、不出现 `token_hash`/`argon2`。
 *
 * 本文件自成一套（隔离库 + 真路由），既不 import `test/auth/refresh.spec.ts` 的私有夹具，
 * 也不与它共享进程内的限流计数（每个用例前 `resetRateLimits`）。
 */

interface ErrorBody {
  error: { code: string; message: string }
}

/** `refreshTokens()` 交回来的是 `{statusCode, body}`（不是 InjectResponse）。 */
function errorCode(body: { error?: { code: string } | undefined }): string | undefined {
  return body.error?.code
}

describe('SEC-2② refresh 重放与吊销', () => {
  const harness: AuthHarness = useAuthHarness()

  beforeEach(() => {
    resetRateLimits(harness)
  })

  async function freshSession(): Promise<{ account: Account; login: LoginBody }> {
    const account = await registerAndVerify(harness)
    const login = await loginAccount(harness, {
      email: account.email,
      password: account.password,
    })
    return { account, login }
  }

  it('SEC-2② 重放（宽限期内）：旧串再出现 ⇒ 200 换新串，活链恒为 1，旧串不被二次交付', async () => {
    const { login } = await freshSession()

    const first = await refreshTokens(harness, login.refreshToken)
    expect(first.statusCode).toBe(200)
    const firstChild = first.body.refreshToken as string
    expect(firstChild).not.toBe(login.refreshToken)

    // 45s 宽限期内的重放（同父行、同设备）：按「网络重试」处理
    const replay = await refreshTokens(harness, login.refreshToken)
    expect(replay.statusCode).toBe(200)
    const replayChild = replay.body.refreshToken as string

    // 两个关键否定：新串不等于旧串、也不等于上一次交付的串（没有「同一枚发两次」）
    expect(replayChild).not.toBe(login.refreshToken)
    expect(replayChild).not.toBe(firstChild)
    expect(replay.body.accessToken).toBeDefined()

    // 同一父行下只有一条活链（不发无界链）
    expect(await liveRefreshCount(harness, { deviceId: login.deviceId })).toBe(1)
  })

  it('SEC-2② 重放（超出宽限期）：旧串 ⇒ 401 refresh_reuse_detected + 整设备吊销 + 零活 refresh', async () => {
    const { login } = await freshSession()
    const rotated = await refreshTokens(harness, login.refreshToken)
    expect(rotated.statusCode).toBe(200)

    // 越过 45s 宽限窗口（推进注入时钟，**不 sleep**）
    harness.clock.advance(46_000)

    const replay = await refreshTokens(harness, login.refreshToken)
    expect(replay.statusCode).toBe(401)
    expect(errorCode(replay.body)).toBe(AUTH_ERROR_CODES.refreshReuseDetected)

    // 不换出新对（拒绝必须是拒绝，不能「顺手给一枚」）
    expect(replay.body.accessToken).toBeUndefined()
    expect(replay.body.refreshToken).toBeUndefined()

    // 该设备下一条活 refresh 都不剩，设备被撤销
    const rows = await refreshRows(harness, login.deviceId)
    expect(rows.filter((row) => row.revoked_at === null)).toHaveLength(0)
    expect(rows.filter((row) => row.revoked_reason === 'reuse_detected')).toHaveLength(1)
    expect((await deviceRow(harness, login.deviceId)).revoked_at).toBeInstanceOf(Date)
    expect(await liveRefreshCount(harness, { deviceId: login.deviceId })).toBe(0)

    // 审计一条，且**只记判定**（不落 token 明文/哈希）
    const audits = await auditRows(harness, 'refresh_reuse_detected', {
      targetId: login.deviceId,
    })
    expect(audits).toHaveLength(1)
    const serialized = JSON.stringify(audits[0])
    expect(serialized).not.toContain(login.refreshToken)
    expect(serialized).not.toContain(rotated.body.refreshToken ?? '__missing__')
    expect(serialized).not.toContain('token_hash')

    // 响应体也不回显被重放的那枚明文
    expect(JSON.stringify(replay.body)).not.toContain(login.refreshToken)
  })

  it('SEC-2② 被吊销的 refresh：设备被撤销之后旧串 ⇒ 401，且换不出新对', async () => {
    const { account, login } = await freshSession()
    const other = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName: '另一台',
      platform: 'win32',
    })

    const revoked = await harness.api.del(`${API}/auth/sessions/${login.deviceId}`, {
      headers: bearer(other.accessToken),
    })
    expect(revoked.statusCode).toBe(204)

    const res = await refreshTokens(harness, login.refreshToken)
    expect(res.statusCode).toBe(401)
    expect(res.body.accessToken).toBeUndefined()
    expect(res.body.refreshToken).toBeUndefined()

    // 另一台设备不受影响（吊销是设备作用域，不扩散成整用户）
    expect((await refreshTokens(harness, other.refreshToken)).statusCode).toBe(200)
    expect(await liveRefreshCount(harness, { userId: account.userId })).toBe(1)
  })

  it('SEC-2② 被吊销的 refresh：改密之后全部设备的旧串 ⇒ 401（含发起改密的那台）', async () => {
    const { account, login } = await freshSession()
    const win = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName: 'Win',
      platform: 'win32',
    })

    const changed = await harness.api.post(
      `${API}/me/password`,
      { oldPassword: account.password, newPassword: 'sec2-new-password-3' },
      { headers: bearer(login.accessToken) },
    )
    expect(changed.statusCode, changed.body).toBe(204)

    for (const [label, token] of [
      ['发起改密的设备', login.refreshToken],
      ['另一台设备', win.refreshToken],
    ] as const) {
      const res = await refreshTokens(harness, token)
      expect(res.statusCode, label).toBe(401)
      expect(res.body.refreshToken, label).toBeUndefined()
    }
    expect(await liveRefreshCount(harness, { userId: account.userId })).toBe(0)

    // 旧 access 在 15min 无状态窗口内仍然可用 —— 这是**已声明**的权衡，本用例把它写明，
    // 免得后续把「改密即吊销 access」当成回归问题来修。
    const stillOk = await harness.api.get(`${API}/auth/sessions`, {
      headers: bearer(login.accessToken),
    })
    expect(stillOk.statusCode).toBe(200)
  })

  it('SEC-2② 伪造/不存在的 refresh ⇒ 401 且不回显提交值（不给「这个串曾经存在」的探针）', async () => {
    const bogus = 'x'.repeat(43)
    const res = await refreshTokens(harness, bogus)
    expect(res.statusCode).toBe(401)
    expect(errorCode(res.body)).toBe(AUTH_ERROR_CODES.tokenInvalid)
    expect(res.body.accessToken).toBeUndefined()
    expect(JSON.stringify(res.body)).not.toContain(bogus)
  })
})