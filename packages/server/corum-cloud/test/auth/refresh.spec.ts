import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AUTH_ERROR_CODES } from '../../src/domains/auth/codes.js'
import {
  API,
  auditRows,
  deviceRow,
  liveRefreshCount,
  loginAccount,
  refreshRows,
  refreshTokens,
  registerAndVerify,
  resetRateLimits,
  useAuthHarness,
  type Account,
  type LoginBody,
} from './support.js'

/**
 * **AUTH‑4（refresh 轮换 + 重用检测 + 宽限期）** 的回归用例 —— 认证域唯一需要行级并发
 * 控制的地方，也是 F‑2 的核心判据。
 *
 * 四条路径各一条用例（step-02 AUTH‑4⑤ 的要求）：
 *  1. **正常链**：旧行 `revoked_reason='rotated'` + `grace_until=now+45s`，新行 `rotated_from_id=旧行id`；
 *  2. **宽限期内复现**（`< 45s`）：正常签发新对、`refresh.grace_used` 落审计、**整设备不退**，
 *     且**同一父行最多一条活 refresh**（连击不会把 token 数放大成无界链）；
 *  3. **超宽限期重用**：`401 refresh_reuse_detected` + 该设备**全部** refresh
 *     `revoked_reason='reuse_detected'` + 设备撤销 + `audit_logs(refresh_reuse_detected)`；
 *  4. **并发双刷新**：两个请求同持一枚 refresh 同时进来 ⇒ 靠 `SELECT … FOR UPDATE` 串行化，
 *     两个都能拿到新对，但只有一条活链、且只多一条 `grace_used` 审计。
 *
 * 时间全部走**注入时钟**（`clock.advance`），没有一处 `sleep(45_000)`：F‑2 的判据必须可
 * 在毫秒级复现，否则 CI 上必 flaky。
 */

interface ErrorBody {
  error: { code: string; message: string }
}

describe('AUTH-4 · refresh 轮换 / 宽限期 / 重用检测', () => {
  const harness = useAuthHarness()

  beforeEach(() => {
    resetRateLimits(harness)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function freshSession(deviceName = '刷新测试设备'): Promise<{ account: Account; login: LoginBody }> {
    const account = await registerAndVerify(harness)
    const login = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName,
      platform: 'darwin',
    })
    return { account, login }
  }

  it('① 正常轮换：旧行 rotated + grace_until=now+45s，新行 rotated_from_id=旧行id', async () => {
    const { login } = await freshSession()
    const before = await refreshRows(harness, login.deviceId)
    expect(before).toHaveLength(1)
    const parent = before[0]
    expect(parent?.revoked_at).toBeNull()

    const res = await refreshTokens(harness, login.refreshToken)
    expect(res.statusCode).toBe(200)
    expect(res.body.accessToken).toBeDefined()
    expect(res.body.refreshToken).toBeDefined()
    expect(res.body.refreshToken).not.toBe(login.refreshToken)

    const rows = await refreshRows(harness, login.deviceId)
    expect(rows).toHaveLength(2)
    const [rotatedParent, child] = rows
    expect(rotatedParent?.id).toBe(parent?.id)
    expect(rotatedParent?.revoked_reason).toBe('rotated')
    expect(rotatedParent?.revoked_at).toBeInstanceOf(Date)
    // 宽限期是 45s（`AuthLimits.graceWindowSeconds` 的缺省值，F‑2 的唯一落值）
    expect(rotatedParent?.grace_until?.getTime()).toBe(harness.clock.now() + 45_000)

    expect(child?.rotated_from_id).toBe(rotatedParent?.id)
    expect(child?.revoked_at).toBeNull()
    expect(child?.revoked_reason).toBeNull()
    expect(child?.grace_until).toBeNull()
    expect(child?.hash_bytes).toBe(32)

    expect(await liveRefreshCount(harness, { deviceId: login.deviceId })).toBe(1)
    // 正常轮换不写 grace 审计（收窄到本用例的设备：同文件的其它用例会写同动作的行）
    expect(
      await auditRows(harness, 'refresh.grace_used', { targetId: login.deviceId }),
    ).toHaveLength(0)
  })

  it('② 宽限期内复现 ⇒ 正常发新对 + grace 审计 + 整设备不退', async () => {
    const { login } = await freshSession()
    const rotated = await refreshTokens(harness, login.refreshToken)
    expect(rotated.statusCode).toBe(200)

    // 同一枚（已经被轮换掉的）refresh 在 45s 内再次出现：网络重试，不是泄露
    const grace = await refreshTokens(harness, login.refreshToken)
    expect(grace.statusCode).toBe(200)
    expect(grace.body.refreshToken).toBeDefined()
    expect(grace.body.refreshToken).not.toBe(rotated.body.refreshToken)

    const audits = await auditRows(harness, 'refresh.grace_used', { targetId: login.deviceId })
    expect(audits).toHaveLength(1)
    expect(audits[0]?.target_id).toBe(login.deviceId)
    expect(audits[0]?.metadata?.deviceId).toBe(login.deviceId)
    expect(audits[0]?.metadata?.graceWindowSeconds).toBe(45)
    // 审计只记「怎么判定的」，不记 token（明文或哈希都不行）
    const serialized = JSON.stringify(audits[0])
    expect(serialized).not.toContain(login.refreshToken)
    expect(serialized).not.toContain(rotated.body.refreshToken ?? '__missing__')

    // 整设备不退（F‑2 的核心：用户不该「莫名掉登录」）
    const device = await deviceRow(harness, login.deviceId)
    expect(device.revoked_at).toBeNull()
    expect(await liveRefreshCount(harness, { deviceId: login.deviceId })).toBe(1)
  })

  it('② 同一父行连击 5 次宽限重试 ⇒ 每次都是新串，但活 refresh 恒为 1（不发无界链）', async () => {
    const { login } = await freshSession()
    expect((await refreshTokens(harness, login.refreshToken)).statusCode).toBe(200)

    const issued: string[] = []
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res = await refreshTokens(harness, login.refreshToken)
      expect(res.statusCode, `第 ${attempt + 1} 次宽限重试`).toBe(200)
      issued.push(res.body.refreshToken as string)
    }

    // 每次真的换了新串（不是把同一枚还回来）
    expect(new Set(issued).size).toBe(5)
    // 但**同一父行下只有一条活链**：宽限期分支会先把同父的活子行撤掉再签发
    expect(await liveRefreshCount(harness, { deviceId: login.deviceId })).toBe(1)

    const rows = await refreshRows(harness, login.deviceId)
    // 1 个父行 + 1 次正常轮换的子行 + 5 次宽限重试的子行
    expect(rows).toHaveLength(7)
    expect(rows.filter((row) => row.revoked_at === null)).toHaveLength(1)
    // 所有子行都挂在同一个父行上（链可追溯，AUTH-4①）
    const parentId = rows[0]?.id
    for (const row of rows.slice(1)) expect(row.rotated_from_id).toBe(parentId)
    expect(
      await auditRows(harness, 'refresh.grace_used', { targetId: login.deviceId }),
    ).toHaveLength(5)
  })

  it('③ 超宽限期重用 ⇒ 401 + 该设备全部 refresh 吊销为 reuse_detected + 设备撤销 + 审计', async () => {
    const { account, login } = await freshSession()
    const rotated = await refreshTokens(harness, login.refreshToken)
    expect(rotated.statusCode).toBe(200)

    // 越过 45s 的宽限期（时钟推进，不 sleep）
    harness.clock.advance(46_000)

    const reuse = await refreshTokens(harness, login.refreshToken)
    expect(reuse.statusCode).toBe(401)
    expect(reuse.body.error?.code).toBe(AUTH_ERROR_CODES.refreshReuseDetected)

    const rows = await refreshRows(harness, login.deviceId)
    // 该设备下**一条活 refresh 都不剩**
    expect(rows.filter((row) => row.revoked_at === null)).toHaveLength(0)
    // 活的那条（rotated 出来的子行）被判 reuse_detected；父行仍是它原本的 rotated
    const reuseRows = rows.filter((row) => row.revoked_reason === 'reuse_detected')
    expect(reuseRows).toHaveLength(1)

    // 设备被撤销
    expect((await deviceRow(harness, login.deviceId)).revoked_at).toBeInstanceOf(Date)

    // 审计（只有一条，且 metadata 指向被重用的那枚 refresh + 吊销条数）
    const audits = await auditRows(harness, 'refresh_reuse_detected', { targetId: login.deviceId })
    expect(audits).toHaveLength(1)
    expect(audits[0]?.target_id).toBe(login.deviceId)
    expect(audits[0]?.actor_user_id).toBe(account.userId)
    expect(audits[0]?.metadata?.policy).toBe('device_scoped_revocation')
    expect(audits[0]?.metadata?.revokedRefreshCount).toBe(1)
    expect(JSON.stringify(audits[0])).not.toContain(login.refreshToken)

    // ④ 重用后「可续会话」全部失效：刚换出来的新对也刷不动了
    const afterReuse = await refreshTokens(harness, rotated.body.refreshToken as string)
    expect(afterReuse.statusCode).toBe(401)
    expect(afterReuse.body.error?.code).toBe(AUTH_ERROR_CODES.tokenInvalid)
    expect(await liveRefreshCount(harness, { userId: account.userId })).toBe(0)
  })

  it('④ 并发双刷新：两个请求都拿到新对，但只留一条活链 + 一条 grace 审计', async () => {
    const { login } = await freshSession()

    const [first, second] = await Promise.all([
      refreshTokens(harness, login.refreshToken),
      refreshTokens(harness, login.refreshToken),
    ])

    // 行锁把同一枚 refresh 的并发刷新串行化：两个都成功（客户端不该看到随机 401）
    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    expect(first.body.refreshToken).toBeDefined()
    expect(second.body.refreshToken).toBeDefined()
    // 两枚新串互不相同（不是同一行被返回两次）
    expect(first.body.refreshToken).not.toBe(second.body.refreshToken)

    // 关键判据：**同一父行只留下一条活 refresh**（否则就是「双发无界链」）
    expect(await liveRefreshCount(harness, { deviceId: login.deviceId })).toBe(1)
    const rows = await refreshRows(harness, login.deviceId)
    expect(rows.filter((row) => row.revoked_at === null)).toHaveLength(1)
    // 先到的那次走正常轮换，后到的在锁上等到已吊销 ⇒ 走宽限期（恰好一条审计）
    expect(
      await auditRows(harness, 'refresh.grace_used', { targetId: login.deviceId }),
    ).toHaveLength(1)
    // 设备没被误判成泄露
    expect((await deviceRow(harness, login.deviceId)).revoked_at).toBeNull()
  })

  it('未知 refresh ⇒ 401 token_invalid；过期 refresh ⇒ 401 token_expired', async () => {
    const unknown = await refreshTokens(harness, 'this-token-was-never-issued-anywhere')
    expect(unknown.statusCode).toBe(401)
    expect(unknown.body.error?.code).toBe(AUTH_ERROR_CODES.tokenInvalid)

    const { login } = await freshSession()
    // 30 天 TTL 之外
    harness.clock.advance(30 * 24 * 60 * 60 * 1000 + 1000)
    const expired = await refreshTokens(harness, login.refreshToken)
    expect(expired.statusCode).toBe(401)
    expect(expired.body.error?.code).toBe(AUTH_ERROR_CODES.tokenExpired)
  })

  it('登出后拿旧 refresh 来刷新 ⇒ 401 token_invalid（不是 reuse_detected：那不是泄露事件）', async () => {
    const { login } = await freshSession()
    const logout = await harness.api.post(
      `${API}/auth/logout`,
      { refreshToken: login.refreshToken },
      { headers: { authorization: `Bearer ${login.accessToken}` } },
    )
    expect(logout.statusCode).toBe(204)

    const res = await refreshTokens(harness, login.refreshToken)
    expect(res.statusCode).toBe(401)
    expect(res.body.error?.code).toBe(AUTH_ERROR_CODES.tokenInvalid)
    // 不走重用检测（否则每次登出后的重试都会把设备判成被攻破）
    expect(
      await auditRows(harness, 'refresh_reuse_detected', { targetId: login.deviceId }),
    ).toHaveLength(0)
  })

  it('banned 用户的 refresh ⇒ 403 account_banned（登录侧判据的会话侧对应）', async () => {
    const { account, login } = await freshSession()
    await harness.database.sql.unsafe(`update public.users set status = 'banned' where id = $1`, [
      account.userId,
    ])
    const res = await refreshTokens(harness, login.refreshToken)
    expect(res.statusCode).toBe(403)
    expect(res.body.error?.code).toBe(AUTH_ERROR_CODES.accountBanned)
  })
})