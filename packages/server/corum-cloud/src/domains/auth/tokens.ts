import { createHash, createHmac, randomBytes } from 'node:crypto'

/**
 * 不透明凭据的生成与哈希（refresh / 邮箱验证 / 找回密码共用）。
 *
 * 口径（reference/api.md §5.2 + data-model §6.1 的列类型）：
 *  - **明文只在内存与响应里活一次**：DB 列一律 `bytea`，只存 SHA‑256 原始 32 字节
 *    （`refresh_tokens.token_hash` / `email_verifications.token_hash` /
 *    `password_resets.token_hash`），绝不存明文、也不存它的 base64；
 *  - **熵**：32 字节 CSPRNG（`randomBytes`）→ base64url ≈ 256 bit；
 *  - 高熵 token 用**裸 SHA‑256**（不加盐、不做 KDF）：明文本身已是 256 bit 均匀随机，
 *    没有可猜空间，加盐只会给「按哈希查行」这条唯一查询路径添一道无收益的复杂度；
 *    需要抗离线穷举的是**低熵**值（IP），那条走 `hashIp()` 的 HMAC（F‑12c）。
 */

/** 不透明 token 的随机字节数（32B ⇒ base64url 43 字符）。 */
export const OPAQUE_TOKEN_BYTES = 32

/** 生成一个高熵不透明 token（base64url，可直接放进 URL / JSON / 请求头）。 */
export function generateOpaqueToken(): string {
  return randomBytes(OPAQUE_TOKEN_BYTES).toString('base64url')
}

/**
 * 明文 token ⇒ 落库用的哈希（SHA‑256 原始字节，对应 `bytea` 列）。
 *
 * 比较一律走「按哈希查库」（UNIQUE 索引），不在应用层做字符串比较 ——
 * 那既是时序面，也绕开了唯一约束。
 */
export function hashOpaqueToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest()
}

/**
 * `ip_hash = HMAC-SHA256(key=IP_HASH_SALT, msg=ip)`（F‑12c）。
 *
 * 无盐裸 SHA‑256 对 IPv4 空间可离线穷举（约 40 亿，GPU 分钟级）⇒ 等于没哈希。
 * 盐随 SEC‑7 的密钥管理走；**轮换需保留旧盐一季**用于历史一致（data-model §6.6）。
 */
export function hashIp(salt: string, ip: string): Buffer {
  return createHmac('sha256', salt).update(ip, 'utf8').digest()
}

/** 只用于日志的短指纹（前 8 位 hex）：能串起同一 token 的多条日志，又不可反推。 */
export function tokenFingerprint(token: string): string {
  return hashOpaqueToken(token).subarray(0, 8).toString('hex')
}