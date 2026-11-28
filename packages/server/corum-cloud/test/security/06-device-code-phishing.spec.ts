import { beforeEach, describe, expect, it } from 'vitest'

import { USER_CODE_ALPHABET } from '../../src/domains/auth/device-code.js'
import { WEB_SESSION_COOKIE_NAME } from '../../src/domains/auth/web-session.js'
import { CSRF_COOKIE_NAME, CSRF_FIELD_NAME } from '../../src/http/csrf.js'
import { RETRY_AFTER_HEADER } from '../../src/http/rate-limit.js'
import { DEVICE_CODE_INVALID_NOTICE } from '../../src/web/device/routes.js'
import { DEVICE_WEB_PATHS, USER_CODE_QUERY_PARAM } from '../../src/web/device/paths.js'
import { WEB_PATHS } from '../../src/web/paths.js'
import { WEB_FORM_CONTENT_TYPE } from '../../src/web/routes.js'
import type { InjectResponse } from '../helpers/app.js'
import {
  API,
  asDate,
  registerAndVerify,
  resetRateLimits,
  uniqueIp,
  useAuthHarness,
  type Account,
  type AuthHarness,
} from '../auth/support.js'

/**
 * **SEC‑2 ⑦ device-code 钓鱼（错误 `userCode` 暴力尝试被桶拦）**（F‑3 的路由面判据）。
 *
 * 攻击面：批准页的 `userCode` 是**人读短码**（10 分钟有效、可猜）。不设限的话，
 * 攻击者只要在自己机器上申请一张票，再对着 `/device/approve` 刷码空间，就能把受害者
 * 输入的码「抢答」成批准。两层防线（`src/web/device/routes.ts` 文件头）：
 *  1. **粗粒度桶** `device-approve`（10/600s/IP）——挡「一个 IP 刷码空间」；
 *  2. **失败冷却**（键 = IP + 会话 + userCode，10 次失败 ⇒ 冷却 600s，冷却期内连库都不查）。
 *
 * 用例覆盖：
 *  · 同一 IP 连打 10 次错误码 ⇒ 第 11 次 `429` + `Retry-After`，桶名对得上 `device-approve`；
 *  · 猜码的**第二条通道**（`GET /device?user_code=…` 的查码渲染）同样被拦；
 *  · 这段时间里**真实的 pending 票一个字段都没变**（钓鱼尝试零副作用）；
 *  · 不同错误码之间的拒绝响应逐字相同（不给「这个码存在吗」的探针）；
 *  · 对照：真实码 + 真实会话仍能正常批准（闸门不误伤合法流程）。
 */

interface DeviceCodeBody {
  deviceCode: string
  userCode: string
  expiresIn: number
  interval: number
}

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> }
}

function errorOf(res: InjectResponse): ErrorBody['error'] | undefined {
  try {
    return res.json<ErrorBody>().error
  } catch {
    return undefined
  }
}

function setCookies(res: InjectResponse): string[] {
  const raw = res.headers['set-cookie']
  if (raw === undefined) return []
  return Array.isArray(raw) ? raw.map(String) : [String(raw)]
}

function cookieValue(res: InjectResponse, name: string): string | null {
  for (const cookie of setCookies(res)) {
    const matched = new RegExp(`^${name}=([^;]*)`).exec(cookie)
    if (matched !== null) return matched[1] ?? ''
  }
  return null
}

function hiddenCsrf(html: string): string | null {
  const matched = new RegExp(`name="${CSRF_FIELD_NAME}" value="([^"]+)"`).exec(html)
  return matched === null ? null : (matched[1] ?? null)
}

/** 造「格式合法但不存在」的 userCode（`XXXX-XXXX`，字符集与真码一致 ⇒ 不会被格式校验挡掉）。 */
function fakeUserCode(seed: number): string {
  const alphabet = USER_CODE_ALPHABET
  const pick = (offset: number): string =>
    alphabet[(seed * 7 + offset * 3) % alphabet.length] ?? alphabet[0] ?? 'A'
  const head = [0, 1, 2, 3].map(pick).join('')
  const tail = [4, 5, 6, 7].map(pick).join('')
  return `${head}-${tail}`
}

describe('SEC-2⑦ device-code 钓鱼', () => {
  const harness: AuthHarness = useAuthHarness()

  beforeEach(() => {
    resetRateLimits(harness)
  })

  async function requestCode(ip: string): Promise<DeviceCodeBody> {
    const res = await harness.api.post(
      `${API}/auth/device/code`,
      { clientId: 'corum-desktop', deviceName: '受害者的 MacBook Pro', platform: 'darwin' },
      { remoteAddress: ip },
    )
    expect(res.statusCode, `A-m 应 200：${res.body}`).toBe(200)
    return res.json<DeviceCodeBody>()
  }

  async function ticketStatus(userCode: string): Promise<{
    status: string
    user_id: string | null
    last_polled_at: Date | null
  }> {
    const rows = await harness.database.sql.unsafe<
      Array<{ status: string; user_id: string | null; last_polled_at: unknown }>
    >('select status, user_id, last_polled_at from public.device_codes where user_code = $1', [
      userCode,
    ])
    const row = rows[0]
    if (row === undefined) throw new Error(`device_codes 里没有 ${userCode}`)
    return {
      status: row.status,
      user_id: row.user_id,
      last_polled_at: asDate(row.last_polled_at),
    }
  }

  /** 网页登录拿 `corum_session`（真表单 + 双提交 CSRF）。 */
  async function webLogin(account: Account, ip: string): Promise<string> {
    const page = await harness.api.get(WEB_PATHS.login, { remoteAddress: ip })
    expect(page.statusCode, `登录页应 200：${page.body}`).toBe(200)
    const csrfToken = hiddenCsrf(page.body)
    const csrfCookie = cookieValue(page, CSRF_COOKIE_NAME)
    expect(csrfToken).not.toBeNull()
    expect(csrfCookie).toBe(csrfToken)

    const res = await harness.api.inject({
      method: 'POST',
      url: WEB_PATHS.login,
      payload: new URLSearchParams({
        email: account.email,
        password: account.password,
        [CSRF_FIELD_NAME]: csrfToken as string,
      }).toString(),
      headers: { 'content-type': WEB_FORM_CONTENT_TYPE },
      cookies: { [CSRF_COOKIE_NAME]: csrfCookie as string },
      remoteAddress: ip,
    })
    expect(res.statusCode, `网页登录应 303：${res.body}`).toBe(303)
    const session = cookieValue(res, WEB_SESSION_COOKIE_NAME)
    expect(session, '登录成功应下发 corum_session').not.toBeNull()
    return session as string
  }

  async function approveForm(
    ip: string,
    session: string,
    userCode: string,
  ): Promise<InjectResponse> {
    const cookies = { [WEB_SESSION_COOKIE_NAME]: session }
    const page = await harness.api.get(DEVICE_WEB_PATHS.approve, { remoteAddress: ip, cookies })
    const token = hiddenCsrf(page.body)
    const csrfCookie = cookieValue(page, CSRF_COOKIE_NAME)
    expect(token).not.toBeNull()

    return harness.api.inject({
      method: 'POST',
      url: DEVICE_WEB_PATHS.decisionSubmit,
      payload: new URLSearchParams({
        [CSRF_FIELD_NAME]: token as string,
        user_code: userCode,
        decision: 'approve',
      }).toString(),
      headers: { 'content-type': WEB_FORM_CONTENT_TYPE },
      cookies: { ...cookies, [CSRF_COOKIE_NAME]: csrfCookie as string },
      remoteAddress: ip,
    })
  }

  it('SEC-2⑦ 错误 userCode 暴力：同 IP 连打 10 次 ⇒ 第 11 次 429 + Retry-After，且真实票零改动', async () => {
    const attackerIp = uniqueIp()
    const victimIp = uniqueIp()
    const account = await registerAndVerify(harness)

    // 受害者的真票（攻击者想抢答的目标）
    const victimTicket = await requestCode(victimIp)
    const before = await ticketStatus(victimTicket.userCode)
    expect(before.status).toBe('pending')
    expect(before.user_id).toBeNull()

    const session = await webLogin(account, attackerIp)

    // 前 10 次是「猜错」：形状一致的 400（不是 429），且各自不泄露任何东西
    const rejections: Array<{ code: string; res: InjectResponse }> = []
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const code = fakeUserCode(attempt + 1)
      const res = await approveForm(attackerIp, session, code)
      expect(res.statusCode, `第 ${attempt + 1} 次猜码：${res.body.slice(0, 200)}`).toBe(400)
      rejections.push({ code, res })
    }

    // 第 11 次：粗粒度桶（10/600s/IP）已打满 ⇒ 429 + Retry-After
    const blocked = await approveForm(attackerIp, session, fakeUserCode(99))
    expect(blocked.statusCode, `第 11 次应被桶拦：${blocked.body.slice(0, 300)}`).toBe(429)
    expect(blocked.headers[RETRY_AFTER_HEADER], '429 必须带 Retry-After').toBeDefined()
    // 网页面的 429 由 `setErrorHandler` 渲染成 HTML 错误页（文件头写着「429 在这里渲染成
    // HTML，而不是 JSON 信封」）⇒ 这里断言状态 + 头，再用限流器本体确认是**哪个桶**满了。
    expect(String(blocked.headers['content-type'])).toContain('text/html')
    const decision = harness.services.rateLimiter.peek('device-approve', { ip: attackerIp })
    expect(decision.allowed, '打满的必须是 device-approve 桶').toBe(false)
    expect(decision.bucket).toBe('device-approve')

    // **零副作用**：受害者的票仍是 pending、没有绑定任何用户、也没有被轮询过
    const after = await ticketStatus(victimTicket.userCode)
    expect(after.status).toBe('pending')
    expect(after.user_id).toBeNull()
    expect(after.last_polled_at).toBeNull()

    // 不同错误码之间的拒绝**同形**（不给「这个码存在吗」的第二通道）：
    // 页面里只有两个会随请求变化的东西 —— 回显的输入码与每次重签的 CSRF 值，
    // 把这两处抹平之后正文必须逐字相同（提示文案 / 布局 / 状态都一样）。
    const normalize = (html: string, submitted: string): string =>
      html.split(submitted).join('<SUBMITTED>').replace(/value="[^"]*"/g, 'value=""')
    const bodies = new Set(
      rejections.map(({ code, res }) => normalize(res.body, code)),
    )
    expect(
      bodies.size,
      `不同错误码的拒绝必须同形，实际出现 ${bodies.size} 种`,
    ).toBe(1)
    // 且都给出同一句「无效/过期/已被处理」的提示（不区分三种原因 —— 这本身就是防枚举）
    for (const { res } of rejections) {
      expect(res.body).toContain(DEVICE_CODE_INVALID_NOTICE)
      // 拒绝页不回显受害者真码、账号 id、设备名
      expect(res.body).not.toContain(victimTicket.userCode)
      expect(res.body).not.toContain(account.userId)
      expect(res.body).not.toContain('受害者的 MacBook Pro')
    }
  })

  it('SEC-2⑦ 猜码的第二条通道（GET /device?user_code=）同样被桶拦', async () => {
    const attackerIp = uniqueIp()
    const account = await registerAndVerify(harness)
    const session = await webLogin(account, attackerIp)
    const cookies = { [WEB_SESSION_COOKIE_NAME]: session }

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const res = await harness.api.get(
        `${DEVICE_WEB_PATHS.approve}?${USER_CODE_QUERY_PARAM}=${encodeURIComponent(fakeUserCode(attempt + 11))}`,
        { remoteAddress: attackerIp, cookies },
      )
      expect(res.statusCode, `第 ${attempt + 1} 次查码：${res.body.slice(0, 160)}`).toBe(400)
    }

    const blocked = await harness.api.get(
      `${DEVICE_WEB_PATHS.approve}?${USER_CODE_QUERY_PARAM}=${encodeURIComponent(fakeUserCode(77))}`,
      { remoteAddress: attackerIp, cookies },
    )
    expect(blocked.statusCode, `第 11 次查码应被桶拦：${blocked.body.slice(0, 300)}`).toBe(429)
    expect(blocked.headers[RETRY_AFTER_HEADER]).toBeDefined()
  })

  it('SEC-2⑦ 对照：真实码 + 真实会话仍能批准（闸门不误伤合法流程）', async () => {
    const userIp = uniqueIp()
    const account = await registerAndVerify(harness)
    const ticket = await requestCode(uniqueIp())
    const session = await webLogin(account, userIp)

    const approved = await approveForm(userIp, session, ticket.userCode)
    expect([302, 303], `批准应重定向：${approved.statusCode} ${approved.body.slice(0, 200)}`).toContain(
      approved.statusCode,
    )

    const after = await ticketStatus(ticket.userCode)
    expect(after.status).toBe('approved')
    expect(after.user_id).toBe(account.userId)
  })
})