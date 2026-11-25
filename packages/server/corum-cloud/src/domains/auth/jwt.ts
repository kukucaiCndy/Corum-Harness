import { randomUUID } from 'node:crypto'

import { accessTokenClaimsSchema, type AccessTokenClaims } from '@corum/corum-cloud-contract'
import { errors as joseErrors, importPKCS8, importSPKI, jwtVerify, SignJWT } from 'jose'

import type { AppConfig } from '../../config.js'
import type { Clock } from './clock.js'

/**
 * access JWT 的签发与验签（AUTH‑3、SEC‑7）。
 *
 * 口径（reference/api.md §5.2 写死，改这里等于改协议）：
 *  - 算法 **EdDSA（Ed25519）**，签名头带 `kid`（轮换用）与 `typ: 'JWT'`；
 *  - claims `{ iss, aud, sub, deviceId, role, iat, exp, jti }`；
 *  - **`iss` 与 `aud` 都必须校验**（F‑12b）：改其中任一个 ⇒ 验签失败。这是防「同一个
 *    密钥签出的 token 被跨服务重放」的唯一手段，所以两处都走 jose 的 claim 校验，
 *    而不是自己 `if` 比对（自己写容易只比一个、或在解析前就信任 payload）；
 *  - **算法白名单**：验签只接受 `['EdDSA']`。不收 `alg: none` / `HS256` / RS256 ——
 *    `alg` 混淆是 JWT 最老的坑（RS256 公钥被当 HS256 密钥用），白名单是唯一堵法；
 *  - **`token_expired` 与 `token_invalid` 必须可区分**（AUTH‑3⑤）：过期是正常生命周期
 *    （桌面据此静默刷新），非法是安全事件（要登出并提示），两者都 401 但码不同。
 *
 * 无状态：服务端不存 access（api.md §5.2）。因此「撤销设备」不会立刻废掉已签出的
 * access —— 最多 15 分钟后自然过期；这是**已接受的权衡**，Step 8 的 deviceId 黑名单
 * 是它的收口项，本文件不假装具备即时吊销能力。
 */

export type AccessTokenRole = 'user' | 'admin'

export interface SignAccessTokenInput {
  userId: string
  role: AccessTokenRole
  deviceId: string
  /** 覆盖有效期（秒）。缺省用 `config.jwt.accessTtlSeconds`（900）。 */
  ttlSeconds?: number
  /** 覆盖签发时刻（秒）。缺省用注入时钟 —— 用例造「已过期 token」时用。 */
  issuedAtSeconds?: number
}

export interface SignedAccessToken {
  token: string
  /** `exp - iat`（秒）；A‑d 的 `accessExpiresIn` 就是它。 */
  expiresInSeconds: number
  jti: string
  issuedAt: number
  expiresAt: number
}

export type AccessTokenVerification =
  | { ok: true; claims: AccessTokenClaims }
  | { ok: false; reason: 'expired' | 'invalid'; detail?: string }

export interface TokenService {
  readonly algorithm: 'EdDSA'
  readonly keyId: string
  /** 等密钥导入完成（启动期 `onReady` 调用一次 ⇒ 密钥坏了在 boot 阶段就炸）。 */
  ready(): Promise<void>
  sign(input: SignAccessTokenInput): Promise<SignedAccessToken>
  verify(token: string): Promise<AccessTokenVerification>
}

/** 验签算法白名单（**唯一一处**；不要在任何调用点放宽）。 */
export const ACCESS_TOKEN_ALGORITHMS = ['EdDSA'] as const

export interface TokenServiceOptions {
  config: Pick<AppConfig, 'jwt'>
  clock: Clock
}

export function createTokenService(options: TokenServiceOptions): TokenService {
  const { config, clock } = options
  const { keyId, issuer, audience, privateKey, publicKey } = config.jwt

  // 密钥导入是异步的：延迟到首次使用（或 `ready()`）才做，这样 `buildApp()` 可以保持同步，
  // 而启动路径通过 `onReady` 仍能 fail-fast。
  let keys: Promise<{ signing: Awaited<ReturnType<typeof importPKCS8>>; verifying: Awaited<ReturnType<typeof importSPKI>> }> | null = null
  const loadKeys = (): NonNullable<typeof keys> => {
    keys ??= (async () => ({
      signing: await importPKCS8(privateKey, 'EdDSA'),
      verifying: await importSPKI(publicKey, 'EdDSA'),
    }))()
    return keys
  }

  const service: TokenService = {
    algorithm: 'EdDSA',
    keyId,
    async ready(): Promise<void> {
      await loadKeys()
    },

    async sign(input: SignAccessTokenInput): Promise<SignedAccessToken> {
      const { signing } = await loadKeys()
      const issuedAt = input.issuedAtSeconds ?? clock.nowSeconds()
      const ttlSeconds = input.ttlSeconds ?? config.jwt.accessTtlSeconds
      const expiresAt = issuedAt + ttlSeconds
      const jti = randomUUID()
      const token = await new SignJWT({ deviceId: input.deviceId, role: input.role })
        .setProtectedHeader({ alg: 'EdDSA', kid: keyId, typ: 'JWT' })
        .setIssuer(issuer)
        .setAudience(audience)
        .setSubject(input.userId)
        .setJti(jti)
        .setIssuedAt(issuedAt)
        .setExpirationTime(expiresAt)
        .sign(signing)
      return { token, expiresInSeconds: ttlSeconds, jti, issuedAt, expiresAt }
    },

    async verify(token: string): Promise<AccessTokenVerification> {
      let verifying: Awaited<ReturnType<typeof importSPKI>>
      try {
        ;({ verifying } = await loadKeys())
      } catch (error) {
        return { ok: false, reason: 'invalid', detail: describeError(error) }
      }
      try {
        const { payload, protectedHeader } = await jwtVerify(token, verifying, {
          // 算法白名单 + iss/aud 双重校验（F-12b）+ 注入时钟（用例不必等 15 分钟）
          algorithms: [...ACCESS_TOKEN_ALGORITHMS],
          issuer,
          audience,
          currentDate: clock.nowDate(),
        })
        if (protectedHeader.alg !== 'EdDSA') {
          return { ok: false, reason: 'invalid', detail: `alg=${String(protectedHeader.alg)}` }
        }
        if (protectedHeader.kid !== keyId) {
          return { ok: false, reason: 'invalid', detail: `kid=${String(protectedHeader.kid)}` }
        }
        // claims 形状用契约 schema 复核：多/少/类型错都在这里被拒，而不是流进 RBAC 判断
        const parsed = accessTokenClaimsSchema.safeParse(payload)
        if (!parsed.success) {
          return { ok: false, reason: 'invalid', detail: 'claims 形状与契约不一致' }
        }
        return { ok: true, claims: parsed.data }
      } catch (error) {
        if (error instanceof joseErrors.JWTExpired) {
          return { ok: false, reason: 'expired', detail: 'token 已过期' }
        }
        return { ok: false, reason: 'invalid', detail: describeError(error) }
      }
    },
  }
  return service
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}