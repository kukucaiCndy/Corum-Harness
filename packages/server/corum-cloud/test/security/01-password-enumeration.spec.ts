import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AUTH_ERROR_CODES } from '../../src/domains/auth/codes.js'
import type { InjectResponse } from '../helpers/app.js'
import {
  API,
  registerAndVerify,
  resetRateLimits,
  uniqueEmail,
  useAuthHarness,
  type AuthHarness,
} from '../auth/support.js'

/**
 * **SEC‑2 ① 密码枚举（登录 / 找回 / 重发验证信）—— 「拒绝且不泄露存在性」**。
 *
 * 判据（`steps/step-08-security-closeout.md` SEC‑2①，口径来源 `reference/api.md`
 * 「401/403/404 不泄露存在性」）：
 *  · 同一端点对「邮箱存在但密码错」「邮箱不存在」「账号没有口令（OAuth‑only）」
 *    「账号已封禁」的**拒绝响应必须逐字相同**——否则响应体本身就成了一张「这个邮箱注册过吗」
 *    的查询接口；
 *  · 账号状态（`banned` / `email_unverified`）只能在**口令正确之后**才被透露，
 *    否则状态码又变成不需要口令的枚举通道；
 *  · 找回密码与重发验证信对「存在 / 不存在 / 已封禁」一律 202 + 空体，
 *    只对真的存在的账号入队（对外不可观测）。
 *
 * **不比耗时**（判据原文明确排除）：耗时断言在 CI 上会因负载抖动假红，而且实现侧
 * 用 dummy argon2 校验已经把两条分支的时间拉平。这里只比**响应形状**。
 *
 * 本文件是**独立可跑**的：自带隔离库 + 真 `buildApp` + 真路由（`useAuthHarness()`），
 * 不依赖 `test/auth/*` 里既有的散点用例。
 */

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> }
}

/** 响应形状的**可比快照**（状态码 / 内容类型 / 逐字 body）。 */
function shapeOf(res: InjectResponse): {
  statusCode: number
  contentType: string
  body: string
  code: string | undefined
  message: string | undefined
} {
  return {
    statusCode: res.statusCode,
    contentType: String(res.headers['content-type'] ?? ''),
    body: res.body,
    code: safeError(res)?.code,
    message: safeError(res)?.message,
  }
}

function safeError(res: InjectResponse): ErrorBody['error'] | undefined {
  try {
    return res.json<ErrorBody>().error
  } catch {
    return undefined
  }
}

describe('SEC-2① 密码枚举', () => {
  const harness: AuthHarness = useAuthHarness()

  beforeEach(() => {
    resetRateLimits(harness)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  /** 造一个「口令为空」的 OAuth-only 账号（P0 无 OAuth ⇒ 没有可用登录方式）。 */
  async function oauthOnlyAccount(): Promise<{ email: string }> {
    const user = await harness.factory().user({ email: uniqueEmail('oauth') })
    await harness.database.sql.unsafe(
      'update public.users set password_hash = null where id = $1',
      [user.id],
    )
    return { email: user.email }
  }

  it('SEC-2① 登录：密码错 / 邮箱不存在 / OAuth-only / 已封禁 ⇒ 401 invalid_credentials 且 body 逐字相同', async () => {
    const account = await registerAndVerify(harness)
    const ghostEmail = uniqueEmail('ghost')
    const oauth = await oauthOnlyAccount()
    const banned = await harness.factory().user({
      email: uniqueEmail('banned'),
      status: 'banned',
    })

    const cases: Array<{ label: string; res: InjectResponse; email: string }> = [
      {
        label: '存在但密码错',
        email: account.email,
        res: await harness.api.post(`${API}/auth/login`, {
          email: account.email,
          password: 'definitely-wrong-1',
        }),
      },
      {
        label: '邮箱不存在',
        email: ghostEmail,
        res: await harness.api.post(`${API}/auth/login`, {
          email: ghostEmail,
          password: 'definitely-wrong-1',
        }),
      },
      {
        label: 'OAuth-only（库里 password_hash IS NULL）',
        email: oauth.email,
        res: await harness.api.post(`${API}/auth/login`, {
          email: oauth.email,
          password: 'definitely-wrong-1',
        }),
      },
      {
        label: '已封禁（但口令也是错的）',
        email: banned.email,
        res: await harness.api.post(`${API}/auth/login`, {
          email: banned.email,
          password: 'definitely-wrong-1',
        }),
      },
    ]

    for (const testCase of cases) {
      expect(testCase.res.statusCode, testCase.label).toBe(401)
      expect(safeError(testCase.res)?.code, testCase.label).toBe(
        AUTH_ERROR_CODES.invalidCredentials,
      )
    }

    // **字节级同形**：四条的 (status, content-type, body) 完全一致
    const shapes = cases.map((testCase) => shapeOf(testCase.res))
    const distinct = new Set(shapes.map((shape) => JSON.stringify(shape)))
    expect(
      distinct.size,
      `四种输入的响应必须逐字相同，实际出现 ${distinct.size} 种：${[...distinct].join('\n')}`,
    ).toBe(1)

    // 响应体不回显邮箱（否则「回显了 = 这个邮箱存在」也是枚举通道）
    for (const testCase of cases) {
      expect(testCase.res.body, testCase.label).not.toContain(testCase.email)
    }
  })

  it('SEC-2① 登录：口令正确才透露账号状态（封禁 403 account_banned / 未验证 403 email_unverified）', async () => {
    const banned = await harness.factory().user({
      email: uniqueEmail('banned'),
      status: 'banned',
    })
    const unverified = await harness.factory().user({
      email: uniqueEmail('unverified'),
      emailVerifiedAt: null,
    })

    // 口令对 ⇒ 状态才露出来（这是**已认证**的信息，不是枚举面）
    const bannedOk = await harness.api.post(`${API}/auth/login`, {
      email: banned.email,
      password: banned.password,
    })
    expect(bannedOk.statusCode).toBe(403)
    expect(safeError(bannedOk)?.code).toBe(AUTH_ERROR_CODES.accountBanned)

    const unverifiedOk = await harness.api.post(`${API}/auth/login`, {
      email: unverified.email,
      password: unverified.password,
    })
    expect(unverifiedOk.statusCode).toBe(403)
    expect(safeError(unverifiedOk)?.code).toBe(AUTH_ERROR_CODES.emailUnverified)

    // 口令错 ⇒ 两条都退回同一个 invalid_credentials（状态不得成为口令外的旁路）
    for (const [label, email] of [
      ['封禁账号 + 错口令', banned.email],
      ['未验证账号 + 错口令', unverified.email],
    ] as const) {
      const res = await harness.api.post(`${API}/auth/login`, {
        email,
        password: 'definitely-wrong-1',
      })
      expect(res.statusCode, label).toBe(401)
      expect(safeError(res)?.code, label).toBe(AUTH_ERROR_CODES.invalidCredentials)
    }
  })

  it('SEC-2① 找回密码：存在 / 不存在 / 已封禁 ⇒ 202 空体逐字相同，且只对真账号入队', async () => {
    const account = await registerAndVerify(harness)
    const ghost = uniqueEmail('ghost-reset')
    const banned = await harness.factory().user({
      email: uniqueEmail('banned-reset'),
      status: 'banned',
    })
    const enqueue = vi.spyOn(harness.mailQueue, 'enqueue')

    const existing = await harness.api.post(`${API}/auth/password/forgot`, {
      email: account.email,
    })
    const missing = await harness.api.post(`${API}/auth/password/forgot`, { email: ghost })
    const bannedRes = await harness.api.post(`${API}/auth/password/forgot`, {
      email: banned.email,
    })

    for (const [label, res] of [
      ['存在', existing],
      ['不存在', missing],
      ['已封禁', bannedRes],
    ] as const) {
      expect(res.statusCode, label).toBe(202)
      expect(res.body, label).toBe('')
    }
    // 三条的 (status, content-type, body) 一致
    const shapes = [existing, missing, bannedRes].map((res) => shapeOf(res))
    expect(new Set(shapes.map((shape) => JSON.stringify(shape))).size).toBe(1)

    // 只有「存在且未被封禁」的那一条真的入队（对外不可观测，但杜绝「顺手给封禁号发信」）
    expect(enqueue).toHaveBeenCalledTimes(1)
  })

  it('SEC-2① 重发验证信：存在 / 不存在 / 已封禁 ⇒ 202 空体逐字相同', async () => {
    const account = await registerAndVerify(harness)
    const ghost = uniqueEmail('ghost-resend')
    const banned = await harness.factory().user({
      email: uniqueEmail('banned-resend'),
      status: 'banned',
      emailVerifiedAt: null,
    })

    const existing = await harness.api.post(`${API}/auth/email/resend`, { email: account.email })
    const missing = await harness.api.post(`${API}/auth/email/resend`, { email: ghost })
    const bannedRes = await harness.api.post(`${API}/auth/email/resend`, { email: banned.email })

    for (const [label, res] of [
      ['存在', existing],
      ['不存在', missing],
      ['已封禁', bannedRes],
    ] as const) {
      expect(res.statusCode, label).toBe(202)
      expect(res.body, label).toBe('')
    }
    const shapes = [existing, missing, bannedRes].map((res) => shapeOf(res))
    expect(new Set(shapes.map((shape) => JSON.stringify(shape))).size).toBe(1)
  })

  it('SEC-2① 注册：已占用邮箱（email_taken）不额外泄露账号细节（状态/角色/验证时间）', async () => {
    const account = await registerAndVerify(harness)
    const res = await harness.api.post(`${API}/auth/register`, {
      email: account.email,
      password: 'another-password-9',
    })
    expect(res.statusCode).toBe(409)
    expect(safeError(res)?.code).toBe(AUTH_ERROR_CODES.emailTaken)
    // 只说「被占用」，不说 owner 的任何信息
    expect(res.body).not.toContain(account.userId)
    expect(res.body).not.toContain('argon2')
    expect(safeError(res)?.details).toBeUndefined()
  })
})