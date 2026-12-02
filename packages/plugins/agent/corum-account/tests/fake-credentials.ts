/**
 * 测试用的凭据 provider 假实现（`CredentialSeam` 的结构实现）。
 *
 * 它按 `corum-credentials-local` 的**可观测语义**建模，而不是按它的内部实现：
 *
 * - `set` 落盘的值带 `enc:v1:` 前缀（真 provider 是 AES‑256‑GCM 密文，这里是可逆标注——
 *   本仓库的密文正确性由 provider 自己的 `value-crypto` 与 Step 6 出口门②
 *   「`grep -c "enc:v1"` = 2 且 grep 不到明文」负责，不在本文件的判据范围）；
 * - **`modifyRecord` 期间调 `set`/`unset`/`deleteRecord` 直接抛**：真 provider 的
 *   `enqueue` 单飞链会让这种嵌套调用**永久死锁**（见 `token-store.ts` 文件头）；
 * - 无主密钥时 `set` 抛 `MasterKeyUnavailableError`（按 `name`，与真类同形），`unset` 不抛
 *   （删键不需要加密）。
 *
 * @module tests/fake-credentials
 */

import type { CredentialKey, CredentialRecord, CredentialRef } from '@deepseek-ai/dsh-credentials'
import type { CredentialSeam } from '../src/token-store.ts'

/** 落盘密文前缀（与 provider 同名，便于断言「进的是密文区」）。 */
const PREFIX = 'enc:v1:'

/** 假 provider 记的一条写事件（按发生顺序）。 */
export type WriteEvent =
  | { readonly kind: 'set'; readonly ref: string }
  | { readonly kind: 'unset'; readonly ref: string }
  | { readonly kind: 'record'; readonly key: string }
  | { readonly kind: 'delete'; readonly key: string }

/** 内存版 provider。 */
export class FakeCredentials implements CredentialSeam {
  /** ref 名 → 落盘值（`enc:v1:` + base64）。 */
  readonly refs = new Map<string, string>()
  /** record 键 → record。 */
  readonly records = new Map<string, CredentialRecord>()
  /** 写事件顺序（断言「先 refresh 后 access」等顺序性主张）。 */
  readonly events: WriteEvent[] = []
  /** 是否持有文档锁（`modifyRecord` 期间为真）。 */
  lockHeld = false
  /** `modifyRecord` 被拿了几次（断言「一次刷新只进一次记录锁」）。 */
  lockEpisodes = 0
  /** 主密钥可用性（R‑9 用）。 */
  masterKeyAvailable = true

  /** 假实现的解密（仅测试可读）。 */
  private plain(stored: string): string {
    return stored.startsWith(PREFIX) ? Buffer.from(stored.slice(PREFIX.length), 'base64').toString('utf8') : stored
  }

  /** 读回某个 ref 的明文（测试断言用）。 */
  plaintextOf(ref: string): string | undefined {
    const stored = this.refs.get(ref)
    return stored === undefined ? undefined : this.plain(stored)
  }

  /** 锁内写保护：真 provider 会永久死锁，这里抛出来让测试立刻看见。 */
  private assertNotNested(what: string): void {
    if (this.lockHeld) {
      throw new Error(`fake-credentials: ${what} inside modifyRecord would deadlock on the provider enqueue chain`)
    }
  }

  async resolve(ref: CredentialRef): Promise<{ value?: string } | undefined> {
    const stored = this.refs.get(String(ref))
    return stored === undefined ? undefined : { value: this.plain(stored) }
  }

  async set(ref: CredentialRef, value: string): Promise<void> {
    this.assertNotNested(`set(${String(ref)})`)
    if (!this.masterKeyAvailable) {
      const error = new Error('credentials-local(encrypted): the master key is unavailable — refusing to store in plaintext')
      error.name = 'MasterKeyUnavailableError'
      throw error
    }
    this.events.push({ kind: 'set', ref: String(ref) })
    this.refs.set(String(ref), `${PREFIX}${Buffer.from(value, 'utf8').toString('base64')}`)
  }

  async unset(ref: CredentialRef): Promise<void> {
    this.assertNotNested(`unset(${String(ref)})`)
    this.events.push({ kind: 'unset', ref: String(ref) })
    this.refs.delete(String(ref))
  }

  async readRecord(key: CredentialKey): Promise<CredentialRecord | undefined> {
    return this.records.get(String(key))
  }

  async modifyRecord(
    key: CredentialKey,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined> {
    this.assertNotNested(`modifyRecord(${String(key)})`)
    this.lockHeld = true
    this.lockEpisodes += 1
    try {
      const current = this.records.get(String(key))
      const next = await mutate(current)
      if (next === undefined) return current
      this.records.set(String(key), next)
      this.events.push({ kind: 'record', key: String(key) })
      return next
    } finally {
      this.lockHeld = false
    }
  }

  async deleteRecord(key: CredentialKey): Promise<void> {
    this.assertNotNested(`deleteRecord(${String(key)})`)
    this.events.push({ kind: 'delete', key: String(key) })
    this.records.delete(String(key))
  }
}