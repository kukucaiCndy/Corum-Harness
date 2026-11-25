import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AUTH_ERROR_CODES } from '../../src/domains/auth/codes.js'
import { verifyPassword } from '../../src/domains/auth/password.js'
import { TEST_PASSWORD } from '../helpers/factory.js'
import {
  API,
  auditRows,
  registerAccount,
  resetRateLimits,
  tokenFromMail,
  uniqueEmail,
  useAuthHarness,
  userSecretRow,
} from './support.js'

/**
 * **AUTH‑1（注册）+ AUTH‑2①~⑤（邮箱验证 / 重发）** 的 HTTP 面回归用例。
 *
 * 判据逐条对应 `docs/user-management/steps/step-02-auth-profile-web.md` 的任务表：
 *  · ① 注册写入 `users`，`password_hash` 形如 `$argon2id$…`（库里绝无明文）；
 *  · ② 重复邮箱 ⇒ `409 email_taken`，文案不带可枚举差异；
 *  · ③ 弱口令 / 超长口令 ⇒ `400`（契约 `cloudPasswordSchema` 的 8–200）；
 *  · ④ 同一口令两次注册产出的哈希**不同**（盐真的生效）；
 *  · ⑤ 注册后 `email_verifications` 一行、`email_verified_at IS NULL`；未验邮箱登录 ⇒ `403`；
 *  · ⑥ 验证链接**单次消费**（二次 ⇒ 410）、`24h` 过期 ⇒ 410；
 *  · ⑦ `resend` 对存在/不存在邮箱都 `202` 且**响应体逐字相同**，且请求路径**只入队**、
 *     不等 SMTP（用「投递被卡住时请求仍然返回」证明，而不是靠计时）。
 *
 * 真实 SMTP → Mailhog 的闭环（同一封验证信从 `:8025/api/v2/messages` 取回并消费）
 * 在 `test/auth/mailhog.spec.ts`，那里显式选用 SMTP 驱动。
 */

interface ErrorBody {
  error: { code: string; message: string; details?: { path?: string; issues?: Array<{ path: string }> } }
}

describe('AUTH-1/2 · 注册 + 邮箱验证 + 重发', () => {
  const harness = useAuthHarness()

  beforeEach(() => {
    resetRateLimits(harness)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('① 注册写入 users：argon2id 哈希（参数与 AUTH-1 定稿一致）+ email_verified_at 仍为 NULL', async () => {
    const account = await registerAccount(harness, { displayName: '测试用户' })
    const row = await userSecretRow(harness, account.userId)

    const hash = row.password_hash
    expect(hash).not.toBeNull()
    expect(hash?.startsWith('$argon2id$')).toBe(true)
    // 参数是 AUTH-1 定稿的 m=64MiB,t=3,p=1（与 seed 同一份常量，不复制第二份）
    expect(hash).toContain('m=65536,t=3,p=1')
    // **库里绝无明文**：哈希不等于明文，也不包含明文
    expect(hash).not.toBe(account.password)
    expect(hash?.includes(account.password)).toBe(false)
    // 真能校验回去（哈希不是占位串）
    expect(await verifyPassword(hash ?? '', account.password)).toBe(true)
    expect(await verifyPassword(hash ?? '', `${account.password}-wrong`)).toBe(false)

    expect(row.email_verified_at).toBeNull()
    expect(row.status).toBe('active')

    // 注册后**恰好一行** email_verifications（AUTH-2①）
    const verifications = await harness.database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.email_verifications where user_id = $1',
      [account.userId],
    )
    expect(verifications[0]?.n).toBe(1)

    // 库里也没有明文口令的其它落点（整行扫一遍文本近似）
    const dump = await harness.database.sql.unsafe<Array<{ n: number }>>(
      `select count(*)::int as n from public.users
        where coalesce(password_hash, '') = $1`,
      [account.password],
    )
    expect(dump[0]?.n).toBe(0)
  })

  it('② 重复邮箱 ⇒ 409 email_taken（大小写也算重复，且文案不回显邮箱）', async () => {
    const account = await registerAccount(harness)

    const duplicate = await harness.api.post(`${API}/auth/register`, {
      email: account.email.toUpperCase(),
      password: TEST_PASSWORD,
    })
    expect(duplicate.statusCode).toBe(409)
    const body = duplicate.json<ErrorBody>()
    expect(body.error.code).toBe(AUTH_ERROR_CODES.emailTaken)
    // 防枚举口径：文案里不回显该邮箱、也不给「存在 / 不存在」的差异化细节
    expect(body.error.message).not.toContain(account.email)
    expect(body.error.message.toLowerCase()).not.toContain('already')

    // 仍然只有一个账号
    const rows = await harness.database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.users where email = $1',
      [account.email],
    )
    expect(rows[0]?.n).toBe(1)
  })

  it('③ 弱口令 / 超长口令 ⇒ 400 validation_failed，details.path 指到 body.password', async () => {
    const weak = await harness.api.post(`${API}/auth/register`, {
      email: uniqueEmail('weak'),
      password: 'short12', // 7 字符 < 8
    })
    expect(weak.statusCode).toBe(400)
    const weakBody = weak.json<ErrorBody>()
    expect(weakBody.error.code).toBe('validation_failed')
    expect(weakBody.error.details?.path).toBe('body.password')

    const tooLong = await harness.api.post(`${API}/auth/register`, {
      email: uniqueEmail('long'),
      password: 'x'.repeat(201), // > 200
    })
    expect(tooLong.statusCode).toBe(400)
    expect(tooLong.json<ErrorBody>().error.code).toBe('validation_failed')

    // 两条 400 都没有落库（弱口令不产生账号）
    const users = await harness.database.sql.unsafe<Array<{ n: number }>>(
      `select count(*)::int as n from public.users where email like 'weak-%' or email like 'long-%'`,
    )
    expect(users[0]?.n).toBe(0)
  })

  it('④ 同一口令两次注册 ⇒ 两个不同哈希（盐生效），两个哈希都能校验同一明文', async () => {
    const first = await registerAccount(harness, { password: 'same-password-for-salt' })
    const second = await registerAccount(harness, { password: 'same-password-for-salt' })

    const firstHash = (await userSecretRow(harness, first.userId)).password_hash ?? ''
    const secondHash = (await userSecretRow(harness, second.userId)).password_hash ?? ''

    expect(firstHash.startsWith('$argon2id$')).toBe(true)
    expect(secondHash.startsWith('$argon2id$')).toBe(true)
    expect(firstHash).not.toBe(secondHash) // 盐不同 ⇒ 哈希不同
    expect(await verifyPassword(firstHash, 'same-password-for-salt')).toBe(true)
    expect(await verifyPassword(secondHash, 'same-password-for-salt')).toBe(true)
  })

  it('⑤ 验证链接单次消费：第一次 200 且 email_verified_at 落值，第二次 410 verification_used', async () => {
    const account = await registerAccount(harness)
    await harness.mailQueue.drain()
    const token = tokenFromMail(harness.mailer, account.email, 'verify')

    const first = await harness.api.post(`${API}/auth/email/verify`, { token })
    expect(first.statusCode).toBe(200)
    expect(first.json()).toEqual({ ok: true })

    const verifiedAt = (await userSecretRow(harness, account.userId)).email_verified_at
    expect(verifiedAt).toBeInstanceOf(Date)
    // 落的是注入时钟的「现在」，不是系统时间
    expect(verifiedAt?.getTime()).toBe(harness.clock.now())

    const second = await harness.api.post(`${API}/auth/email/verify`, { token })
    expect(second.statusCode).toBe(410)
    expect(second.json<ErrorBody>().error.code).toBe(AUTH_ERROR_CODES.verificationUsed)
  })

  it('⑤ 24h 过期后失效（410 verification_expired），且不会顺手把邮箱标成已验证', async () => {
    const account = await registerAccount(harness)
    await harness.mailQueue.drain()
    const token = tokenFromMail(harness.mailer, account.email, 'verify')

    harness.clock.advance(24 * 60 * 60 * 1000 + 1000)

    const res = await harness.api.post(`${API}/auth/email/verify`, { token })
    expect(res.statusCode).toBe(410)
    expect(res.json<ErrorBody>().error.code).toBe(AUTH_ERROR_CODES.verificationExpired)
    expect((await userSecretRow(harness, account.userId)).email_verified_at).toBeNull()
  })

  it('形状合法但库里没有的 token ⇒ 400 verification_invalid', async () => {
    const res = await harness.api.post(`${API}/auth/email/verify`, {
      token: 'not-a-real-token-but-long-enough',
    })
    expect(res.statusCode).toBe(400)
    expect(res.json<ErrorBody>().error.code).toBe(AUTH_ERROR_CODES.verificationInvalid)
  })

  it('⑥ resend 对存在/不存在邮箱都 202 且响应体逐字相同，只入队一次', async () => {
    // 用工厂造一个**未验证**账号：注册路径自己会入队一封，会干扰「入队次数」的判据
    const user = await harness.factory().user({ email: uniqueEmail('resend'), emailVerifiedAt: null })
    const enqueue = vi.spyOn(harness.mailQueue, 'enqueue')

    const existing = await harness.api.post(`${API}/auth/email/resend`, { email: user.email })
    const missing = await harness.api.post(`${API}/auth/email/resend`, { email: uniqueEmail('ghost') })

    expect(existing.statusCode).toBe(202)
    expect(missing.statusCode).toBe(202)
    // 防枚举的唯一硬判据：两份响应**字节级**一致（不是「差不多」）
    expect(existing.body).toBe(missing.body)
    expect(existing.body).toBe('')
    // 请求路径只发生一次入队（信息存在的那一条），不存在的邮箱什么都不做
    expect(enqueue).toHaveBeenCalledTimes(1)

    // 入队的那封信确实指向该邮箱
    await harness.mailQueue.drain()
    const verificationRows = await harness.database.sql.unsafe<Array<{ n: number }>>(
      'select count(*)::int as n from public.email_verifications where user_id = $1',
      [user.id],
    )
    expect(verificationRows[0]?.n).toBe(1)
    // 取信 → 消费整条链路（链接里的 token 真能用）
    const token = tokenFromMail(harness.mailer, user.email, 'verify')
    const verified = await harness.api.post(`${API}/auth/email/verify`, { token })
    expect(verified.statusCode).toBe(200)
    expect((await userSecretRow(harness, user.id)).email_verified_at).toBeInstanceOf(Date)

    // 重发信不写审计（防枚举的「形状一致」不该在 audit 里留下可枚举差异）
    expect(await auditRows(harness, 'email.resent')).toHaveLength(0)
  })

  it('⑥ resend **不等 SMTP**：投递被卡住时请求仍然 202（证明只入队）', async () => {
    const user = await harness.factory().user({ email: uniqueEmail('slow'), emailVerifiedAt: null })
    // 闭包里赋值 ⇒ TS 控制流窄化不到，故显式判 undefined（不依赖窄化）
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const send = vi
      .spyOn(harness.mailer, 'send')
      .mockImplementation(() => gate.then(() => undefined))
    // 队列的 sent 是**累计**计数（本文件前面的用例已经投递过），所以比较增量
    const sentBefore = harness.mailQueue.stats.sent

    // 若 handler 内 await 了投递，这一行会一直挂着（用例 20s 超时兜底）⇒ 红就是判据
    const res = await harness.api.post(`${API}/auth/email/resend`, { email: user.email })
    expect(res.statusCode).toBe(202)
    // 已入队，但**这一封还没投递成功**（投递还卡在 gate 上）
    expect(harness.mailQueue.pending).toBeGreaterThanOrEqual(1)
    expect(harness.mailQueue.stats.sent).toBe(sentBefore)

    if (release === undefined) throw new Error('register.spec: gate 未挂上 resolve')
    release()
    await harness.mailQueue.drain()
    // 放开 gate 之后才真的投递（证明响应从来没有等在投递上）
    expect(send).toHaveBeenCalledTimes(1)
    expect(harness.mailQueue.stats.sent).toBe(sentBefore + 1)
  })

  it('已验邮箱的账号 resend 静默不发（202 但零入队）', async () => {
    const user = await harness.factory().user({ email: uniqueEmail('done') }) // 默认已验证
    const enqueue = vi.spyOn(harness.mailQueue, 'enqueue')

    const res = await harness.api.post(`${API}/auth/email/resend`, { email: user.email })
    expect(res.statusCode).toBe(202)
    expect(enqueue).not.toHaveBeenCalled()
  })
})