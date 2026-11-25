import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  API,
  bearer,
  deviceRow,
  liveRefreshCount,
  loginAccount,
  refreshTokens,
  registerAndVerify,
  resetRateLimits,
  useAuthHarness,
} from './support.js'

/**
 * **AUTH‑8（登出 / 会话列表 / 撤销单设备）** 的回归用例。
 *
 * 判据逐条对应 step-02 AUTH‑8：
 *  · ① `logout` 传 refresh ⇒ **仅该设备**吊销；`allDevices:true` ⇒ 全部；
 *  · ② `GET /auth/sessions` 列出设备并标注 `current`（按 access 的 `deviceId` 比对）；
 *  · ③ 撤销某设备后其 refresh 立刻 401，另一设备不受影响。
 *
 * 隔离是这组用例的重点：每条都断言「另一台设备仍然可用」，否则「撤销」很容易
 * 悄悄退化成「全用户吊销」而没人发现。
 */

describe('AUTH-8 · 登出 / 设备会话 / 撤销', () => {
  const harness = useAuthHarness()

  beforeEach(() => {
    resetRateLimits(harness)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('① logout（传 refreshToken）⇒ 只吊销该设备；另一设备不受影响', async () => {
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

    const res = await harness.api.post(
      `${API}/auth/logout`,
      { refreshToken: mac.refreshToken },
      { headers: bearer(mac.accessToken) },
    )
    expect(res.statusCode).toBe(204)
    expect(res.body).toBe('')

    // Mac 的 refresh 立刻失效
    const macRefresh = await refreshTokens(harness, mac.refreshToken)
    expect(macRefresh.statusCode).toBe(401)
    // Win 的仍然能用（AUTH-8① 的「仅该设备」）
    expect((await refreshTokens(harness, win.refreshToken)).statusCode).toBe(200)

    // 吊销理由是 logout（不是 reuse_detected / password_reset）
    const rows = await harness.database.sql.unsafe<Array<{ revoked_reason: string | null }>>(
      'select revoked_reason from public.refresh_tokens where device_id = $1',
      [mac.deviceId],
    )
    expect(rows.map((row) => row.revoked_reason)).toEqual(['logout'])
    expect((await deviceRow(harness, mac.deviceId)).revoked_at).toBeInstanceOf(Date)
    expect((await deviceRow(harness, win.deviceId)).revoked_at).toBeNull()
  })

  it('① logout allDevices ⇒ 该用户全部 refresh + 全部设备吊销', async () => {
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
      `${API}/auth/logout`,
      { allDevices: true },
      { headers: bearer(mac.accessToken) },
    )
    expect(res.statusCode).toBe(204)

    expect(await liveRefreshCount(harness, { userId: account.userId })).toBe(0)
    expect((await refreshTokens(harness, mac.refreshToken)).statusCode).toBe(401)
    expect((await refreshTokens(harness, win.refreshToken)).statusCode).toBe(401)
    expect((await deviceRow(harness, mac.deviceId)).revoked_at).toBeInstanceOf(Date)
    expect((await deviceRow(harness, win.deviceId)).revoked_at).toBeInstanceOf(Date)
  })

  it('① logout 不带 body ⇒ 吊销当前 access 所属设备（另一设备留着）', async () => {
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

    const res = await harness.api.post(`${API}/auth/logout`, undefined, {
      headers: bearer(win.accessToken),
    })
    expect(res.statusCode).toBe(204)

    expect((await refreshTokens(harness, win.refreshToken)).statusCode).toBe(401)
    expect((await refreshTokens(harness, mac.refreshToken)).statusCode).toBe(200)
    expect((await deviceRow(harness, win.deviceId)).revoked_at).toBeInstanceOf(Date)
    expect((await deviceRow(harness, mac.deviceId)).revoked_at).toBeNull()
  })

  it('② GET /auth/sessions 列出未撤销设备并标注 current（两台设备各查一次，current 相反）', async () => {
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

    interface SessionBody {
      deviceId: string
      name: string
      platform: string
      firstSeenAt: string
      lastSeenAt: string
      current: boolean
    }

    const fromMac = await harness.api.get(`${API}/auth/sessions`, {
      headers: bearer(mac.accessToken),
    })
    expect(fromMac.statusCode).toBe(200)
    const macList = fromMac.json<SessionBody[]>()
    expect(macList).toHaveLength(2)
    expect(macList.filter((session) => session.current).map((session) => session.deviceId)).toEqual([
      mac.deviceId,
    ])
    // 形状是契约的裸数组 + 六个字段（不多不少）
    expect(Object.keys(macList[0] ?? {}).sort()).toEqual([
      'current',
      'deviceId',
      'firstSeenAt',
      'lastSeenAt',
      'name',
      'platform',
    ])
    const macSession = macList.find((session) => session.deviceId === mac.deviceId)
    expect(macSession?.name).toBe('Mac')
    expect(macSession?.platform).toBe('darwin')
    expect(macSession?.firstSeenAt).toBe(new Date(harness.clock.now()).toISOString())

    const fromWin = await harness.api.get(`${API}/auth/sessions`, {
      headers: bearer(win.accessToken),
    })
    const winList = fromWin.json<SessionBody[]>()
    expect(winList.filter((session) => session.current).map((session) => session.deviceId)).toEqual([
      win.deviceId,
    ])

    // 完全属于别的用户的设备不会出现在列表里（按 user_id 过滤）
    const stranger = await registerAndVerify(harness)
    const strangerLogin = await loginAccount(harness, {
      email: stranger.email,
      password: stranger.password,
      deviceName: 'Stranger',
    })
    const again = await harness.api.get(`${API}/auth/sessions`, {
      headers: bearer(mac.accessToken),
    })
    expect(again.json<SessionBody[]>().some((session) => session.deviceId === strangerLogin.deviceId)).toBe(
      false,
    )
  })

  it('③ DELETE /auth/sessions/:deviceId ⇒ 该设备立刻 401，另一设备不受影响，列表少一行', async () => {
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

    const revoke = await harness.api.del(`${API}/auth/sessions/${win.deviceId}`, {
      headers: bearer(mac.accessToken),
    })
    expect(revoke.statusCode).toBe(204)

    expect((await refreshTokens(harness, win.refreshToken)).statusCode).toBe(401)
    expect((await refreshTokens(harness, mac.refreshToken)).statusCode).toBe(200)

    const list = await harness.api.get(`${API}/auth/sessions`, { headers: bearer(mac.accessToken) })
    const sessions = list.json<Array<{ deviceId: string }>>()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]?.deviceId).toBe(mac.deviceId)
  })

  it('③ 撤销别人的设备 ⇒ 404（既不确认也不否认那台设备存在）', async () => {
    const mine = await registerAndVerify(harness)
    const mineLogin = await loginAccount(harness, {
      email: mine.email,
      password: mine.password,
      deviceName: 'Mine',
    })

    const other = await registerAndVerify(harness)
    const otherLogin = await loginAccount(harness, {
      email: other.email,
      password: other.password,
      deviceName: 'Other',
    })

    const res = await harness.api.del(`${API}/auth/sessions/${otherLogin.deviceId}`, {
      headers: bearer(mineLogin.accessToken),
    })
    expect(res.statusCode).toBe(404)

    // 别人的设备毫发无损
    expect((await refreshTokens(harness, otherLogin.refreshToken)).statusCode).toBe(200)
    expect((await deviceRow(harness, otherLogin.deviceId)).revoked_at).toBeNull()
  })

  it('用别人的 refresh 去 logout ⇒ 404，且不动那枚 token', async () => {
    const mine = await registerAndVerify(harness)
    const mineLogin = await loginAccount(harness, {
      email: mine.email,
      password: mine.password,
      deviceName: 'Mine',
    })
    const other = await registerAndVerify(harness)
    const otherLogin = await loginAccount(harness, {
      email: other.email,
      password: other.password,
      deviceName: 'Other',
    })

    const res = await harness.api.post(
      `${API}/auth/logout`,
      { refreshToken: otherLogin.refreshToken },
      { headers: bearer(mineLogin.accessToken) },
    )
    expect(res.statusCode).toBe(404)
    // 别人的 refresh 还能用（没有被"顺手"吊销）
    expect((await refreshTokens(harness, otherLogin.refreshToken)).statusCode).toBe(200)
  })

  it('未认证请求一律 401（logout / sessions / delete 三个都要真鉴权）', async () => {
    expect((await harness.api.post(`${API}/auth/logout`, { allDevices: true })).statusCode).toBe(401)
    expect((await harness.api.get(`${API}/auth/sessions`)).statusCode).toBe(401)
    expect(
      (await harness.api.del(`${API}/auth/sessions/00000000-0000-4000-8000-000000000000`)).statusCode,
    ).toBe(401)
  })
})