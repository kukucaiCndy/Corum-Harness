import { randomUUID } from 'node:crypto'

import { accessTokenClaimsSchema, type AccessTokenClaims } from '@corum/corum-cloud-contract'
import {
  decodeProtectedHeader,
  errors as joseErrors,
  importPKCS8,
  importSPKI,
  jwtVerify,
  SignJWT,
} from 'jose'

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
 *  - **多 kid 并存**（SEC‑7②）：签发只认当前钥（`JWT_KEY_ID` + `JWT_PRIVATE_KEY`），
 *    验签按 token 头的 `kid` 在「当前公钥 ∪ `JWT_VERIFY_KEYS` 里的旧公钥」里选钥 ⇒
 *    **轮换期新旧 token 都有效**。选不到 / 头里没有 kid ⇒ `token_invalid`（不放行、
 *    也不回落到"用当前钥再试一次"—— 那会让轮换期的密钥退役变成静默失效）。
 *    轮换步骤见 `README.md` §2.1 与 `scripts/rotate-jwt-key.mjs`。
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
  /**
   * 当前**认哪些 kid**（签发那只 + `JWT_VERIFY_KEYS` 里的旧钥；SEC‑7②）。
   * 只用于排障与用例断言，不参与任何判定（判定只看 token 头里的 kid 在不在集合里）。
   */
  readonly verifyKeyIds: readonly string[]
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
  const { keyId, issuer, audience, privateKey, publicKey, verifyKeys } = config.jwt

  /**
   * 验签钥集合：**当前钥**（`JWT_KEY_ID` → `JWT_PUBLIC_KEY`）∪ **保留的旧钥**
   * （`JWT_VERIFY_KEYS`）。轮换期新旧 token 都验证得过，靠的就是这张表（SEC‑7②）。
   *
   * kid 唯一性由 `src/config.ts` 的 `parseJwtVerifyKeys()` 在启动期保证
   * （旧钥 kid 与当前 `JWT_KEY_ID` 重名 ⇒ 启动失败），所以这里可以放心建 Map：
   * 「同一个 kid 两个公钥」这种"谁赢取决于插入顺序"的形态根本到不了这里。
   */
  const verifyKeyPems = new Map<string, string>([
    [keyId, publicKey],
    ...verifyKeys.map((key) => [key.keyId, key.publicKey] as const),
  ])

  // 密钥导入是异步的：延迟到首次使用（或 `ready()`）才做，这样 `buildApp()` 可以保持同步，
  // 而启动路径通过 `onReady` 仍能 fail-fast。
  type ImportedKey = Awaited<ReturnType<typeof importSPKI>>
  let keys: Promise<{ signing: ImportedKey; verifying: Map<string, ImportedKey> }> | null = null
  const loadKeys = (): NonNullable<typeof keys> => {
    keys ??= (async () => {
      const signing = await importPKCS8(privateKey, 'EdDSA')
      const verifying = new Map<string, ImportedKey>()
      for (const [kid, pem] of verifyKeyPems) {
        verifying.set(kid, await importSPKI(pem, 'EdDSA'))
      }
      return { signing, verifying }
    })()
    return keys
  }

  const service: TokenService = {
    algorithm: 'EdDSA',
    keyId,
    verifyKeyIds: [...verifyKeyPems.keys()],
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
      let verifying: Map<string, ImportedKey>
      try {
        ;({ verifying } = await loadKeys())
      } catch (error) {
        return { ok: false, reason: 'invalid', detail: describeError(error) }
      }

      // ① 先读**未验签**的受保护头，只为选钥（不据此信任任何 claim）。
      //    以前这里拿单个公钥直接 jwtVerify，`kid !== keyId` 一票拒 ⇒ 换 JWT_KEY_ID 后
      //    旧 token 全废。现在按 kid 选钥（SEC-7②），选不到才拒。
      let kid: string | null
      try {
        const header = decodeProtectedHeader(token)
        // ② 算法白名单在**选钥之前**判：`alg: none` / 被改成 HS256 的 token 不该走进
        //    "按 kid 查公钥" 的逻辑（否则一个伪造头就能探测我们认哪些 kid 的报错差异）。
        if (header.alg !== 'EdDSA') {
          return { ok: false, reason: 'invalid', detail: `alg=${String(header.alg)}` }
        }
        kid = typeof header.kid === 'string' ? header.kid : null
      } catch (error) {
        return { ok: false, reason: 'invalid', detail: describeError(error) }
      }
      if (kid === null) {
        return { ok: false, reason: 'invalid', detail: 'kid 缺失' }
      }
      const selected = verifying.get(kid)
      if (selected === undefined) {
        return { ok: false, reason: 'invalid', detail: `kid=${kid}（不在签名钥集合里）` }
      }

      try {
        const { payload, protectedHeader } = await jwtVerify(token, selected, {
          // 算法白名单 + iss/aud 双重校验（F-12b）+ 注入时钟（用例不必等 15 分钟）
          algorithms: [...ACCESS_TOKEN_ALGORITHMS],
          issuer,
          audience,
          currentDate: clock.nowDate(),
        })
        if (protectedHeader.alg !== 'EdDSA') {
          return { ok: false, reason: 'invalid', detail: `alg=${String(protectedHeader.alg)}` }
        }
        if (protectedHeader.kid !== kid) {
          // 头在选择与验签之间变了 ⇒ 不可能（同一枚串），留作断言而不是静默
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