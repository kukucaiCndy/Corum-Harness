import { randomUUID } from 'node:crypto'

import { beforeEach, describe, expect, it } from 'vitest'

import { AUTH_ERROR_CODES } from '../../src/domains/auth/codes.js'
import type { InjectResponse } from '../helpers/app.js'
import {
  API,
  bearer,
  deviceRow,
  loginAccount,
  refreshTokens,
  registerAndVerify,
  resetRateLimits,
  useAuthHarness,
  type AuthHarness,
  type LoginBody,
} from '../auth/support.js'

/**
 * **SEC‑2 ③ 跨设备 token 混用**（含 step‑08 明确要求补的显式用例：
 * **「A 设备的 access token 打 B 设备的设备面」**）。
 *
 * 判据：
 *  · 设备面（`DELETE /auth/sessions/:deviceId`、`POST /auth/logout`）的作用域是
 *    **调用者自己**。A 账号的设备令牌打到 B 账号的设备上 ⇒ 拒绝，且拒绝形状与
 *    「这个设备 id 根本不存在」**逐字相同**（否则 404/403 的差异就是一个
 *    「这台设备存在吗」的查询接口）；
 *  · `deviceId` 是 **access token 里的签名 claim**：把 A 设备的 token 改成 B 设备的
 *    `deviceId` 而保持原签名 ⇒ 验签失败（跨设备混用没有「改字段」这条捷径）；
 *  · 会话列表只能看到自己的设备（A 的 token 看不见 B 的设备行）。
 *
 * 「混用」在这里取**跨账号**口径（A 账号的设备令牌 → B 账号的设备面）：同账号的两台设备
 * 之间互相撤销是**正规能力**（AUTH‑8 的「会话管理」），不属本攻击面。
 */

interface ErrorBody {
  error: { code: string; message: string }
}

function errorOf(res: InjectResponse): ErrorBody['error'] {
  return res.json<ErrorBody>().error
}

/** 取 JWS 的 payload 段并换成另一份 claims（签名段保持原样 ⇒ 必然是篡改）。 */
function tamperPayload(token: string, patch: Record<string, unknown>): string {
  const [header, payload, signature] = token.split('.')
  if (header === undefined || payload === undefined || signature === undefined) {
    throw new Error(`不是三段式 JWS：${token.slice(0, 24)}…`)
  }
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >
  const tampered = Buffer.from(JSON.stringify({ ...claims, ...patch }), 'utf8').toString('base64url')
  return `${header}.${tampered}.${signature}`
}

describe('SEC-2③ 跨设备 token 混用', () => {
  const harness: AuthHarness = useAuthHarness()

  beforeEach(() => {
    resetRateLimits(harness)
  })

  async function session(deviceName: string): Promise<{
    userId: string
    login: LoginBody
  }> {
    const account = await registerAndVerify(harness)
    const login = await loginAccount(harness, {
      email: account.email,
      password: account.password,
      deviceName,
    })
    return { userId: account.userId, login }
  }

  it('SEC-2③ 显式：A 设备的 access token 打 B 设备的设备面 ⇒ 404，且与「设备 id 不存在」逐字同形', async () => {
    const alice = await session('Alice 的 Mac')
    const bob = await session('Bob 的 Win')

    // A（Alice 的设备令牌）→ B（Bob 的设备面）
    const crossDevice = await harness.api.del(`${API}/auth/sessions/${bob.login.deviceId}`, {
      headers: bearer(alice.login.accessToken),
    })
    // 对照：同一个调用者，打一个**不存在**的设备 id
    const nonexistent = await harness.api.del(`${API}/auth/sessions/${randomUUID()}`, {
      headers: bearer(alice.login.accessToken),
    })

    expect(crossDevice.statusCode).toBe(404)
    expect(nonexistent.statusCode).toBe(404)
    // **字节级同形**：不泄露「Bob 的这台设备存在」这一位信息
    expect(crossDevice.body).toBe(nonexistent.body)
    expect(String(crossDevice.headers['content-type'])).toBe(
      String(nonexistent.headers['content-type']),
    )
    expect(errorOf(crossDevice).code).toBe(errorOf(nonexistent).code)

    // Bob 的设备毫发无损：refresh 仍然能用、设备行未被标记撤销
    expect((await refreshTokens(harness, bob.login.refreshToken)).statusCode).toBe(200)
    expect((await deviceRow(harness, bob.login.deviceId)).revoked_at).toBeNull()
  })

  it('SEC-2③ A 设备的 access token + B 设备的 refresh 去 logout ⇒ 404，且 B 的 refresh 不被动过', async () => {
    const alice = await session('Alice')
    const bob = await session('Bob')

    const res = await harness.api.post(
      `${API}/auth/logout`,
      { refreshToken: bob.login.refreshToken },
      { headers: bearer(alice.login.accessToken) },
    )
    expect(res.statusCode).toBe(404)
    expect(res.body).not.toContain(bob.login.refreshToken)

    // B 的 refresh 照常可用（拒绝不能带副作用）
    expect((await refreshTokens(harness, bob.login.refreshToken)).statusCode).toBe(200)
    expect((await refreshTokens(harness, alice.login.refreshToken)).statusCode).toBe(200)
  })

  it('SEC-2③ 会话列表只列自己的设备：A 的 token 看不到 B 的设备行', async () => {
    const alice = await session('Alice')
    const bob = await session('Bob')

    const list = await harness.api.get(`${API}/auth/sessions`, {
      headers: bearer(alice.login.accessToken),
    })
    expect(list.statusCode).toBe(200)
    const sessions = list.json<Array<{ deviceId: string; name: string }>>()
    expect(sessions.map((row) => row.deviceId)).toEqual([alice.login.deviceId])
    expect(list.body).not.toContain(bob.login.deviceId)
    expect(list.body).not.toContain(bob.userId)
  })

  it('SEC-2③ 改 deviceId claim（A 设备 token → B 设备 id，不重签）⇒ 401 token_invalid', async () => {
    const alice = await session('Alice')
    const bob = await session('Bob')

    const forged = tamperPayload(alice.login.accessToken, { deviceId: bob.login.deviceId })
    const res = await harness.api.get(`${API}/auth/sessions`, { headers: bearer(forged) })
    expect(res.statusCode).toBe(401)
    expect(errorOf(res).code).toBe(AUTH_ERROR_CODES.tokenInvalid)

    // 对照：原 token 同一端点 200（证明上面的 401 来自签名，不是端点/环境的偶发）
    const ok = await harness.api.get(`${API}/auth/sessions`, {
      headers: bearer(alice.login.accessToken),
    })
    expect(ok.statusCode).toBe(200)
  })

  it('SEC-2③ 换 sub（把 A 的 token 冒充成 B）⇒ 401，且响应不透露 B 是否存在', async () => {
    const alice = await session('Alice')
    const bob = await session('Bob')

    const forged = tamperPayload(alice.login.accessToken, { sub: bob.userId })
    const res = await harness.api.get(`${API}/me`, { headers: bearer(forged) })
    expect(res.statusCode).toBe(401)
    expect(errorOf(res).code).toBe(AUTH_ERROR_CODES.tokenInvalid)
    // 不泄露身份面：body 里既没有 B 的 id，也没有「该用户存在/不存在」这类差异文案
    expect(res.body).not.toContain(bob.userId)
    expect(res.body).not.toContain(alice.userId)
  })
})