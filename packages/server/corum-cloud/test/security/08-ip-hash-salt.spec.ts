import { createHash, createHmac, randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { PKG_ROOT } from '../../src/config.js'
import { hashIp } from '../../src/domains/auth/tokens.js'
import { createTestApp, type TestApp } from '../helpers/app.js'
import { useTestDatabase } from '../helpers/db.js'
import { createFactory, uniqueName } from '../helpers/factory.js'

/**
 * **F‑12c / SEC‑7⑤：`ip_hash` 必须是**加盐 HMAC**，换盐 ⇒ 同一 IP 的哈希必须变**。
 *
 * 判据（`steps/step-08-security-closeout.md` SEC‑7⑤ + 出口门 5）：
 *  · 改 `IP_HASH_SALT` ⇒ 同一 IP 的 `ip_hash` 变化（**单测证**）；
 *  · 无盐裸哈希**不存在**于 `ip_hash` 路径（对 IPv4 空间可离线穷举 ⇒ 等于没哈希）。
 *
 * 三层证据，缺一不可：
 *  1. **算法层**（`hashIp`）：等于 `HMAC-SHA256(salt, ip)`；换盐必变；且**不等于**任何
 *     无盐裸哈希形态（`sha256(ip)` / `sha256(salt+ip)` / `sha256(ip+salt)` —— 后者是
 *     「看起来加了盐」的常见误写，仍然不是 HMAC）；
 *  2. **配置层 → 落地列**：两个 App **只差 `config.ipHashSalt`**，同一个来源 IP 打同一个
 *     端点 ⇒ `audit_logs.ip_hash` 两行不同，且各自等于用对应盐算出的 HMAC。这证明盐是
 *     **从 config 一路走到列上**的（不是某个常量、也不是「顺手」直接用 `request.ip`）；
 *  3. **源码层**：`src/**` 里 `createHmac('sha256'…)` 只有**一处**（`tokens.ts` 的 `hashIp`），
 *     且没有任何 `createHash('sha256').update(ip…)` 这种无盐形态。
 *
 * 前两层是行为判据，第三层防「以后再手搓一个不用盐的」。
 */

const SALT_A = 'a'.repeat(64)
const SALT_B = 'b'.repeat(64)

/** 递归列出 `dir` 下所有 `.ts`（保持相对路径，失败信息好读）。 */
function listSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...listSourceFiles(full))
      continue
    }
    if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full)
  }
  return out.sort()
}

describe('F-12c ip_hash 加盐', () => {
  // ── 1) 算法层 ────────────────────────────────────────────────────────────
  describe('① 算法层：hashIp = HMAC-SHA256(salt, ip)，换盐必变，且不是裸哈希', () => {
    const ip = '203.0.113.42'

    it('F-12c hashIp 等于 HMAC-SHA256(key=IP_HASH_SALT, msg=ip) 的原始 32 字节', () => {
      const digest = hashIp(SALT_A, ip)
      expect(digest.length).toBe(32)
      expect(digest.toString('hex')).toBe(
        createHmac('sha256', SALT_A).update(ip, 'utf8').digest('hex'),
      )
      // 同一个盐、同一个 IP ⇒ 稳定（哈希要能按列查回来）
      expect(hashIp(SALT_A, ip).toString('hex')).toBe(digest.toString('hex'))
    })

    it('F-12c 换 IP_HASH_SALT ⇒ 同一 IP 的 ip_hash 必须变（出口门 5 的核心判据）', () => {
      const a = hashIp(SALT_A, ip)
      const b = hashIp(SALT_B, ip)
      expect(a.toString('hex')).not.toBe(b.toString('hex'))
      // 而「盐变、IP 不变」的变化必须是**确定性**的（不是随机盐/随机 IV）
      expect(hashIp(SALT_B, ip).toString('hex')).toBe(b.toString('hex'))
      // 换个 IP、同一个盐也要变（两个维度都真的进去了）
      expect(hashIp(SALT_A, '203.0.113.43').toString('hex')).not.toBe(a.toString('hex'))
    })

    it('F-12c 无盐裸哈希不存在于 ip_hash 路径：不等于 sha256(ip) / sha256(salt+ip) / sha256(ip+salt)', () => {
      const digest = hashIp(SALT_A, ip).toString('hex')
      const bare = createHash('sha256').update(ip, 'utf8').digest('hex')
      const prefixed = createHash('sha256').update(`${SALT_A}${ip}`, 'utf8').digest('hex')
      const suffixed = createHash('sha256').update(`${ip}${SALT_A}`, 'utf8').digest('hex')

      for (const [label, value] of [
        ['裸 sha256(ip)', bare],
        ['sha256(salt+ip)（拼接，不是 HMAC）', prefixed],
        ['sha256(ip+salt)（拼接，不是 HMAC）', suffixed],
      ] as const) {
        expect(digest, `ip_hash 不得是 ${label}`).not.toBe(value)
      }
    })
  })

  // ── 2) 配置层 → 落地列 ────────────────────────────────────────────────────
  describe('② 配置层：只差 ipHashSalt 的两个 App ⇒ 同一 IP 落库的 ip_hash 不同', () => {
    const database = useTestDatabase()
    const sourceIp = '198.51.100.77'

    let appA: TestApp
    let appB: TestApp

    beforeAll(async () => {
      // 两个实例共用**同一个测试库**，配置只差 `ipHashSalt` 一个字段
      appA = await createTestApp({
        config: { ...database.config, ipHashSalt: SALT_A },
        db: database.db,
      })
      appB = await createTestApp({
        config: { ...database.config, ipHashSalt: SALT_B },
        db: database.db,
      })
    })

    afterAll(async () => {
      await appA?.close()
      await appB?.close()
    })

    it('F-12c 同一 IP 经两个实例写审计 ⇒ 两行 ip_hash 不同，且各自等于对应盐的 HMAC', async () => {
      const config = database.config
      expect(config.ipHashSalt.length).toBeGreaterThanOrEqual(32)

      const factory = createFactory(database.db)
      const { plugin } = await factory.publishedPlugin({ name: uniqueName('iphash-plugin') })

      // 同一 IP 的**两次不同身份**的写（审计按 actor 收窄，两行可分辨）
      const userA = await factory.user()
      const userB = await factory.user()
      const tokenA = (
        await appA.app.auth.tokens.sign({
          userId: userA.id,
          role: 'user',
          deviceId: randomUUID(),
        })
      ).token
      const tokenB = (
        await appB.app.auth.tokens.sign({
          userId: userB.id,
          role: 'user',
          deviceId: randomUUID(),
        })
      ).token

      const postA = await appA.post(
        `/api/v1/market/plugins/${plugin.name}/reviews`,
        { rating: 4, body: '实例 A 写的评论' },
        { headers: { authorization: `Bearer ${tokenA}` }, remoteAddress: sourceIp },
      )
      expect(postA.statusCode, `A: ${postA.body}`).toBe(201)

      const postB = await appB.post(
        `/api/v1/market/plugins/${plugin.name}/reviews`,
        { rating: 4, body: '实例 B 写的评论' },
        { headers: { authorization: `Bearer ${tokenB}` }, remoteAddress: sourceIp },
      )
      expect(postB.statusCode, `B: ${postB.body}`).toBe(201)

      const rows = await database.sql.unsafe<Array<{
        actor_user_id: string
        hex: string | null
        json: string
      }>>(
        `select actor_user_id, encode(ip_hash, 'hex') as hex, row_to_json(t)::text as json
           from public.audit_logs t
          where action = 'review.create' and actor_user_id in ($1::uuid, $2::uuid)
          order by id asc`,
        [userA.id, userB.id],
      )
      expect(rows).toHaveLength(2)

      const rowA = rows.find((row) => row.actor_user_id === userA.id)
      const rowB = rows.find((row) => row.actor_user_id === userB.id)
      expect(rowA?.hex).toBeTruthy()
      expect(rowB?.hex).toBeTruthy()

      // **判据本体**：同一 IP、只换了盐 ⇒ 两行 ip_hash 不同
      expect(rowA?.hex).not.toBe(rowB?.hex)
      // 且各自都是「对应盐的 HMAC」（证明盐真的从 config 走到了列上）
      expect(rowA?.hex).toBe(createHmac('sha256', SALT_A).update(sourceIp, 'utf8').digest('hex'))
      expect(rowB?.hex).toBe(createHmac('sha256', SALT_B).update(sourceIp, 'utf8').digest('hex'))
      // 都不是无盐裸哈希
      const bare = createHash('sha256').update(sourceIp, 'utf8').digest('hex')
      expect(rowA?.hex).not.toBe(bare)
      expect(rowB?.hex).not.toBe(bare)

      // 库里没有 IP 明文（哈希是唯一留存形态）
      for (const row of rows) {
        expect(row.json).not.toContain(sourceIp)
      }
    })
  })

  // ── 3) 源码层 ────────────────────────────────────────────────────────────
  describe('③ 源码层：唯一的 ip 哈希实现 + route 调用点都走 hashIp', () => {
    const srcDir = join(PKG_ROOT, 'src')
    const files = listSourceFiles(srcDir).map((full) => ({
      path: relative(PKG_ROOT, full),
      text: readFileSync(full, 'utf8'),
    }))

    it('F-12c createHmac(sha256) 在 src 里只有一处（tokens.ts 的 hashIp）', () => {
      const hmacSites = files.filter((file) => /createHmac\(\s*['"]sha256['"]/.test(file.text))
      expect(hmacSites.map((file) => file.path)).toEqual(['src/domains/auth/tokens.ts'])
    })

    it('F-12c 没有无盐裸哈希作用在 IP 上（createHash(sha256).update(ip…) 0 命中）', () => {
      const offenders = files.filter((file) =>
        /createHash\(\s*['"]sha256['"]\s*\)[\s\S]{0,60}?\bip\b/.test(file.text),
      )
      expect(offenders.map((file) => file.path)).toEqual([])
    })

    it('F-12c 写 ip_hash 的域都从 tokens.ts 取 hashIp（没有人手搓第二份实现）', () => {
      const importers = files
        .filter((file) => /import\s*\{[^}]*\bhashIp\b[^}]*\}\s*from\s*['"][^'"]*tokens\.js['"]/.test(file.text))
        .map((file) => file.path)
      // 三个真实写点：找回密码的验证审计、管理员面、评论/版本状态/下载事件
      expect(importers.length).toBeGreaterThanOrEqual(3)
      for (const path of importers) {
        expect(path.startsWith('src/'), path).toBe(true)
      }
      // 反向：没有任何文件自己定义一份 hashIp
      const redefinitions = files.filter((file) => /function\s+hashIp\s*\(/.test(file.text))
      expect(redefinitions.map((file) => file.path)).toEqual(['src/domains/auth/tokens.ts'])
    })
  })
})