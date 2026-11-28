import { randomUUID } from 'node:crypto'

import { SignJWT, importPKCS8 } from 'jose'
import { beforeEach, describe, expect, it } from 'vitest'

import { AUTH_ERROR_CODES } from '../../src/domains/auth/codes.js'
import type { InjectResponse } from '../helpers/app.js'
import {
  API,
  bearer,
  loginAccount,
  registerAndVerify,
  resetRateLimits,
  useAuthHarness,
  type AuthHarness,
  type LoginBody,
} from '../auth/support.js'

/**
 * **SEC‑2 ⑥ 伪造 JWT**（F‑12b 的正面 + 全算法面）。
 *
 * 攻击面清单（step‑08 SEC‑2①，逐条一个用例）：
 *  · **`alg: none`**：JWT 最老的一招（「无签名即有效」）。验签算法白名单是唯一堵法
 *    （`src/domains/auth/jwt.ts` 的 `algorithms: ['EdDSA']` + 显式 alg 复核）；
 *  · **`alg: HS256`**：把服务端**公钥**当 HMAC 密钥签（经典算法混淆）。公钥是公开的，
 *    所以「能签出」不代表「被接受」；
 *  · **改 `sub`**：把别人的用户 id 塞进自己的 token（不重签 ⇒ 签名不再匹配）；
 *  · **改 `exp`**：把**未过期** token 的 exp 往后推（续命；同样不重签）；
 *  · **改 `iss` / `aud`**：同一把私钥签出、但索赔不符（跨服务重放）；
 *  · **改 `kid`**：签名有效但密钥标识不在受信集合里（SEC‑7 多 kid 并存后仍必须拒）；
 *  · **结构性破坏**：两段 / 空签名 / 非 base64 payload。
 *
 * 每条都配一条**对照**（原 token 打同一端点 200）：否则「401」可能来自端点坏了、
 * 限流、或别的原因，而不是验签判据。
 *
 * 全部走真路由 + 真 token（`useAuthHarness()`，`fakeAuth` 关闭），不 mock 验签。
 */

interface ErrorBody {
  error: { code: string; message: string }
}

function errorOf(res: InjectResponse): ErrorBody['error'] {
  return res.json<ErrorBody>().error
}

/** JWS 三段拆解（签名段保留原样 ⇒ 任何改 claim 都是篡改）。 */
function parts(token: string): { header: string; payload: string; signature: string } {
  const [header, payload, signature] = token.split('.')
  if (header === undefined || payload === undefined || signature === undefined) {
    throw new Error(`不是三段式 JWS：${token.slice(0, 24)}…`)
  }
  return { header, payload, signature }
}

function decodeJson(segment: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as Record<string, unknown>
}

function encodeJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

/** 改 claims 但**保留原签名**（= 「没有私钥的伪造者」能做的全部） 。 */
function tamperClaims(token: string, patch: Record<string, unknown>): string {
  const { header, payload, signature } = parts(token)
  return `${header}.${encodeJson({ ...decodeJson(payload), ...patch })}.${signature}`
}

describe('SEC-2⑥ 伪造 JWT', () => {
  const harness: AuthHarness = useAuthHarness()

  beforeEach(() => {
    resetRateLimits(harness)
  })

  async function session(): Promise<{ userId: string; login: LoginBody }> {
    const account = await registerAndVerify(harness)
    const login = await loginAccount(harness, {
      email: account.email,
      password: account.password,
    })
    return { userId: account.userId, login }
  }

  /** 探针端点：Bearer 面（`GET /auth/sessions`）。 */
  async function probe(token: string): Promise<InjectResponse> {
    return harness.api.get(`${API}/auth/sessions`, { headers: bearer(token) })
  }

  async function expectRejected(token: string, label: string): Promise<InjectResponse> {
    const res = await probe(token)
    expect(res.statusCode, `${label}: ${res.body}`).toBe(401)
    expect(errorOf(res).code, label).toBe(AUTH_ERROR_CODES.tokenInvalid)
    // 拒绝响应不回显被提交的 token（日志/回显里都不该出现伪造物）
    expect(res.body, label).not.toContain(token)
    return res
  }

  it('SEC-2⑥ 对照：原 token 在同一端点 200（下面所有 401 都是验签判据）', async () => {
    const { login } = await session()
    const ok = await probe(login.accessToken)
    expect(ok.statusCode, ok.body).toBe(200)
  })

  it('SEC-2⑥ alg:none（无签名）⇒ 401 token_invalid', async () => {
    const { userId, login } = await session()
    const claims = decodeJson(parts(login.accessToken).payload)
    const forged = [
      encodeJson({ alg: 'none', typ: 'JWT' }),
      encodeJson({ ...claims, sub: userId, jti: randomUUID() }),
      '',
    ].join('.')

    await expectRejected(forged, 'alg:none')
    // 也试「alg:none 但带一个假签名段」的变体
    const forgedWithSignature = `${forged}x`
    await expectRejected(forgedWithSignature, 'alg:none + 假签名段')
  })

  it('SEC-2⑥ alg:HS256（把公钥当 HMAC 密钥）⇒ 401 token_invalid', async () => {
    const { userId, login } = await session()
    const { jwt } = harness.api.config
    const now = Math.floor(harness.clock.now() / 1000)
    // 攻击者手上只有**公开**的公钥：算法混淆的前提是「服务端愿意用同一把公钥验 HS256」
    const publicPemAsSecret = new TextEncoder().encode(jwt.publicKey)

    const forged = await new SignJWT({ deviceId: login.deviceId, role: 'user' })
      .setProtectedHeader({ alg: 'HS256', kid: jwt.keyId, typ: 'JWT' })
      .setIssuer(jwt.issuer)
      .setAudience(jwt.audience)
      .setSubject(userId)
      .setJti(randomUUID())
      .setIssuedAt(now)
      .setExpirationTime(now + 900)
      .sign(publicPemAsSecret)

    await expectRejected(forged, 'HS256（公钥当 HMAC 密钥）')
  })

  it('SEC-2⑥ 改 sub（冒充另一个用户，不重签）⇒ 401 token_invalid，且不透露该 sub 是否存在', async () => {
    const { login } = await session()
    const victim = await harness.factory().user()

    const forged = tamperClaims(login.accessToken, { sub: victim.id })
    const res = await expectRejected(forged, '改 sub')
    expect(res.body).not.toContain(victim.id)
    expect(res.body).not.toContain(victim.email)

    // 对一把**不存在**的 sub 也是同一个 401/同一句文案（不给用户枚举通道）
    const forgedGhost = tamperClaims(login.accessToken, { sub: randomUUID() })
    const ghostRes = await expectRejected(forgedGhost, '不存在的 sub')
    expect(ghostRes.body).toBe(res.body)
  })

  it('SEC-2⑥ 篡改未过期的 exp（往后推 1 小时续命，不重签）⇒ 401 token_invalid', async () => {
    const { login } = await session()
    const claims = decodeJson(parts(login.accessToken).payload)
    const originalExp = Number(claims.exp)
    expect(Number.isFinite(originalExp)).toBe(true)

    const forged = tamperClaims(login.accessToken, { exp: originalExp + 3600 })
    await expectRejected(forged, '把 exp 往后推')
    // 也试「iat/exp 一起改」：签名覆盖的是整段 payload，任何一格变动都该被拒
    const forgedBoth = tamperClaims(login.accessToken, {
      exp: originalExp + 7200,
      iat: Number(claims.iat) + 3600,
    })
    await expectRejected(forgedBoth, 'iat + exp 一起改')
  })

  it('SEC-2⑥ 改 iss / 改 aud（同一把私钥重签）⇒ 401 token_invalid', async () => {
    const { userId, login } = await session()
    const { jwt } = harness.api.config
    const signingKey = await importPKCS8(jwt.privateKey, 'EdDSA')
    const now = Math.floor(harness.clock.now() / 1000)

    const signWith = async (issuer: string, audience: string): Promise<string> =>
      new SignJWT({ deviceId: login.deviceId, role: 'user' })
        .setProtectedHeader({ alg: 'EdDSA', kid: jwt.keyId, typ: 'JWT' })
        .setIssuer(issuer)
        .setAudience(audience)
        .setSubject(userId)
        .setJti(randomUUID())
        .setIssuedAt(now)
        .setExpirationTime(now + 900)
        .sign(signingKey)

    for (const [label, token] of [
      ['iss 不符', await signWith('https://evil.example', jwt.audience)],
      ['aud 不符', await signWith(jwt.issuer, 'evil-audience')],
      ['iss + aud 都不符', await signWith('https://evil.example', 'evil-audience')],
    ] as const) {
      await expectRejected(token, label)
    }
  })

  it('SEC-2⑥ 改 kid（签名有效但密钥标识不受信）⇒ 401 token_invalid', async () => {
    const { userId, login } = await session()
    const { jwt } = harness.api.config
    const signingKey = await importPKCS8(jwt.privateKey, 'EdDSA')
    const now = Math.floor(harness.clock.now() / 1000)

    const forged = await new SignJWT({ deviceId: login.deviceId, role: 'user' })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'attacker-key-id', typ: 'JWT' })
      .setIssuer(jwt.issuer)
      .setAudience(jwt.audience)
      .setSubject(userId)
      .setJti(randomUUID())
      .setIssuedAt(now)
      .setExpirationTime(now + 900)
      .sign(signingKey)

    await expectRejected(forged, 'kid 不在受信集合')
  })

  it('SEC-2⑥ 结构性破坏（两段 / 空签名 / 非 base64 payload）⇒ 401 token_invalid', async () => {
    const { login } = await session()
    const { header, payload } = parts(login.accessToken)

    for (const [label, token] of [
      ['只有两段', `${header}.${payload}`],
      ['空签名', `${header}.${payload}.`],
      ['payload 非 base64 JSON', `${header}.!!!not-base64!!!.${parts(login.accessToken).signature}`],
      ['整串乱码', 'not-a-jwt'],
    ] as const) {
      await expectRejected(token, label)
    }
  })
})