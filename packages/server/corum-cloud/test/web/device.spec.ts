// 冷却阈值调到 3 —— **只**为了在响应上把「失败冷却」（细粒度，键 = IP+会话+码）与
// 「device-approve 粗粒度桶」（10/600s/IP）分开：两者默认都是 10，桶先耗尽时 429 的
// 来源就无从分辨。调到 3 之后，冷却在第 4 次请求就 429，而桶只用了 4/10 ⇒ 429 必然来自
// 冷却层（用例里用 `peek().remaining` 把这条判据钉死）。生产默认值 10 见
// `DEFAULT_RATE_LIMITS.deviceApproveGuard`，由本文件的一条断言记账。
// 必须在 `useAuthHarness()` 的 beforeAll 之前生效（它才去 `loadConfig`），所以写在模块顶层。
process.env.RATE_LIMIT_DEVICE_APPROVE_MAX_FAILURES = '3'

import { beforeEach, describe, expect, it } from 'vitest'

import { DEVICE_CODE_FORMAT_NOTICE, DEVICE_CODE_INVALID_NOTICE } from '../../src/web/device/routes.js'
import { DEVICE_APPROVAL_WARNING } from '../../src/web/device/pages.js'
import {
  DEVICE_WEB_PATHS,
  USER_CODE_QUERY_PARAM,
  USER_CODE_FIELD,
  DECISION_FIELD,
} from '../../src/web/device/paths.js'
import { WEB_SESSION_COOKIE_NAME } from '../../src/domains/auth/web-session.js'
import { CSRF_COOKIE_NAME, CSRF_FIELD_NAME } from '../../src/http/csrf.js'
import { DEFAULT_RATE_LIMITS, RETRY_AFTER_HEADER } from '../../src/http/rate-limit.js'
import { WEB_PATHS } from '../../src/web/paths.js'
import { WEB_FORM_CONTENT_TYPE } from '../../src/web/routes.js'
import type { InjectResponse } from '../helpers/app.js'
import {
  API,
  registerAndVerify,
  resetRateLimits,
  uniqueIp,
  useAuthHarness,
  type Account,
  type AuthHarness,
} from '../auth/support.js'

/**
 * AUTH‑7⑨⑩ · device 批准页（A‑o 的**浏览器侧**，`src/web/device/**`）。
 *
 * 判据（`steps/step-03-device-code-deletion.md` AUTH‑7⑨ + F‑3）与用例组的对应：
 *
 * | 判据 | 用例组 |
 * | --- | --- |
 * | ⑨ 批准前**必须**展示：设备名 / 平台 / 发起时间 / IP 粗粒度归属 / 警示文案（五项逐项） | 「⑨ 五项信息」 |
 * | ⑨ IP 无法判定时**明确写「未知地点」**（不隐藏该行） | 「⑨ 五项信息」 |
 * | ⑨ 设备名/平台是**客户端自报**的 ⇒ 必须转义（自伤型存储 XSS） | 「⑨ 转义」 |
 * | ⑩ `/device/approve` 的 CSRF 生效，缺令牌 ⇒ `403` 且**零状态写** | 「⑩ 缺 CSRF」 |
 * | F‑3 错误 userCode 累计失败 ⇒ 冷却期内 `429` + `Retry-After`（且**连库都不查**） | 「F‑3 冷却」 |
 * | 「匿名访问带码 ⇒ 跳登录」且 `next` 只交**站内路径**（无开放跳转） | 「匿名与 next」 |
 * | approve/deny 落地页 | 「结果确认页」 |
 *
 * 纪律与 `test/auth/device-code.spec.ts` 相同：真 `buildApp` + 真路由 + 真 WebSession +
 * 真 CSRF 双提交；票用**真 A‑m 路由**申请（不自造行，否则批准页测的是夹具）。
 * 票的 API 面（轮询/兑换/退避/并发）在 `test/auth/device-code.spec.ts`，本文件不重复。
 */

const harness: AuthHarness = useAuthHarness()

beforeEach(() => {
  resetRateLimits(harness)
})

// ─────────────────────────────────────────────────────────────────────────────
// 夹具
// ─────────────────────────────────────────────────────────────────────────────

interface DeviceCodeBody {
  deviceCode: string
  userCode: string
  verificationUri: string
  verificationUriComplete: string
  expiresIn: number
  interval: number
}

/** 申请一张票（真 A‑m 路由；独立来源 IP，避免撞 `device-code` 桶）。 */
async function requestCode(
  options: { ip?: string; deviceName?: string; platform?: string } = {},
): Promise<DeviceCodeBody> {
  const res = await harness.api.post(
    `${API}/auth/device/code`,
    {
      clientId: 'corum-desktop',
      deviceName: options.deviceName ?? 'Kai 的 MacBook Pro',
      platform: options.platform ?? 'darwin',
    },
    { remoteAddress: options.ip ?? uniqueIp() },
  )
  expect(res.statusCode, `A‑m 应 200：${res.body}`).toBe(200)
  return res.json<DeviceCodeBody>()
}

/** 票的当前状态（「零写」判据靠查库，不能只看状态码）。 */
async function ticketState(
  userCode: string,
): Promise<{ status: string; user_id: string | null }> {
  const rows = await harness.database.sql.unsafe<
    Array<{ status: string; user_id: string | null }>
  >('select status, user_id from public.device_codes where user_code = $1', [userCode])
  const row = rows[0]
  if (row === undefined) throw new Error(`device_codes 里没有 ${userCode}`)
  return row
}

async function deviceCount(): Promise<number> {
  const rows = await harness.database.sql.unsafe<Array<{ n: number }>>(
    'select count(*)::int as n from public.devices',
  )
  return rows[0]?.n ?? 0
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

/** 页面里的双提交令牌（hidden 字段）。 */
function hiddenCsrf(html: string): string | null {
  const matched = new RegExp(`name="${CSRF_FIELD_NAME}" value="([^"]+)"`).exec(html)
  return matched === null ? null : (matched[1] ?? null)
}

/** 取一枚 CSRF 令牌 + 对应 cookie（`cookies` 用于需要登录态的表单页）。 */
async function fetchCsrf(
  pageUrl: string,
  ip: string,
  cookies?: Record<string, string>,
): Promise<{ token: string; cookie: string; body: string }> {
  const res = await harness.api.get(pageUrl, {
    remoteAddress: ip,
    ...(cookies === undefined ? {} : { cookies }),
  })
  expect(res.statusCode, `取 CSRF 的页面应 200：${res.body}`).toBe(200)
  const token = hiddenCsrf(res.body)
  const cookie = cookieValue(res, CSRF_COOKIE_NAME)
  expect(token, '页面里应有 _csrf hidden 字段').not.toBeNull()
  expect(cookie, '响应应下发 corum_csrf').toBe(token)
  return { token: token as string, cookie: cookie as string, body: res.body }
}

async function postForm(
  url: string,
  fields: Record<string, string>,
  ip: string,
  cookies: Record<string, string>,
  extraHeaders: Record<string, string> = {},
): Promise<InjectResponse> {
  return harness.api.inject({
    method: 'POST',
    url,
    payload: new URLSearchParams(fields).toString(),
    headers: { 'content-type': WEB_FORM_CONTENT_TYPE, ...extraHeaders },
    cookies,
    remoteAddress: ip,
  })
}

/** 网页登录（真口令真 WebSession），返回 `corum_session` 的值。 */
async function webLogin(account: Account, ip: string): Promise<string> {
  const csrf = await fetchCsrf(WEB_PATHS.login, ip)
  const res = await postForm(
    WEB_PATHS.login,
    { email: account.email, password: account.password, [CSRF_FIELD_NAME]: csrf.token },
    ip,
    { [CSRF_COOKIE_NAME]: csrf.cookie },
  )
  expect(res.statusCode, `网页登录应 303：${res.body}`).toBe(303)
  const session = cookieValue(res, WEB_SESSION_COOKIE_NAME)
  expect(session, '登录成功应下发 corum_session').not.toBeNull()
  return session as string
}

/** 带会话 cookie 的 GET。 */
async function getWithSession(
  url: string,
  session: string,
  ip: string,
): Promise<InjectResponse> {
  return harness.api.get(url, {
    remoteAddress: ip,
    cookies: { [WEB_SESSION_COOKIE_NAME]: session },
  })
}

/** 走完整表单流程提交一次决定（CSRF 双提交 + urlencoded body）。 */
async function submitDecision(input: {
  session: string
  ip: string
  fields: Record<string, string>
}): Promise<InjectResponse> {
  const cookies = { [WEB_SESSION_COOKIE_NAME]: input.session }
  const csrf = await fetchCsrf(DEVICE_WEB_PATHS.approve, input.ip, cookies)
  return postForm(
    DEVICE_WEB_PATHS.decisionSubmit,
    { [CSRF_FIELD_NAME]: csrf.token, ...input.fields },
    input.ip,
    { ...cookies, [CSRF_COOKIE_NAME]: csrf.cookie },
  )
}

/** 批准页的地址（带 `user_code` query）。 */
function approvalUrl(userCode: string): string {
  return `${DEVICE_WEB_PATHS.approve}?${USER_CODE_QUERY_PARAM}=${encodeURIComponent(userCode)}`
}

// ─────────────────────────────────────────────────────────────────────────────
// ⑨ 五项信息（F‑3）
// ─────────────────────────────────────────────────────────────────────────────

describe('AUTH‑7⑨ 批准页五项信息逐项可见（F‑3）', () => {
  it('设备名 / 平台 / 发起时间 / IP 归属（未知地点） / 警示文案 五项齐全，且两个表单都在', async () => {
    const ip = uniqueIp()
    const account = await registerAndVerify(harness)
    const code = await requestCode({ ip, deviceName: 'office-mini', platform: 'linux' })
    const session = await webLogin(account, ip)

    const res = await getWithSession(approvalUrl(code.userCode), session, ip)
    expect(res.statusCode, `批准页应 200：${res.body}`).toBe(200)
    expect(res.headers['content-type']).toContain('text/html')

    // ① 设备名（客户端自报，原样展示）  ② 平台
    expect(res.body).toContain('<dt>设备名称</dt>')
    expect(res.body).toContain('office-mini')
    expect(res.body).toContain('<dt>平台</dt>')
    expect(res.body).toContain('linux')

    // ③ 发起时间：绝对时间（UTC）+ 相对时间，两者都由可注入时钟算出
    expect(res.body).toContain('<dt>发起时间</dt>')
    expect(res.body).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC（[^＜<）]+）/)

    // ④ IP 粗粒度归属：P0 无法判定 ⇒ **明确写「未知地点」**，而不是隐藏这一行
    expect(res.body).toContain('<dt>IP 归属</dt>')
    expect(res.body).toContain('未知地点')

    // ⑤ 固定警示文案（逐字）
    expect(res.body).toContain(DEVICE_APPROVAL_WARNING)
    expect(DEVICE_APPROVAL_WARNING).toContain('仅批准你本人刚刚发起的请求')

    // 两个动作都要在页面上，且都带 CSRF 与（规范形态的）userCode
    expect(res.body).toContain(`action="${DEVICE_WEB_PATHS.decisionSubmit}"`)
    expect(res.body).toContain(`name="${USER_CODE_FIELD}" value="${code.userCode}"`)
    expect((res.body.match(new RegExp(`name="${DECISION_FIELD}" value="approve"`, 'g')) ?? [])).toHaveLength(1)
    expect((res.body.match(new RegExp(`name="${DECISION_FIELD}" value="deny"`, 'g')) ?? [])).toHaveLength(1)
    expect(res.body).toContain(`name="${CSRF_FIELD_NAME}" value="`)
  })

  it('输码页（不带码、匿名）200：表单 GET 到 /device，字段名 user_code', async () => {
    const res = await harness.api.get(DEVICE_WEB_PATHS.approve, { remoteAddress: uniqueIp() })
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain(`action="${DEVICE_WEB_PATHS.approve}"`)
    expect(res.body).toContain(`name="${USER_CODE_FIELD}"`)
    // 纯 GET、无状态变更、不计数 ⇒ 不该出现「批准」按钮
    expect(res.body).not.toContain(DEVICE_APPROVAL_WARNING)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ⑨ 转义 + 形状校验
// ─────────────────────────────────────────────────────────────────────────────

describe('AUTH‑7⑨ 页面转义：设备名/平台/回填码都是客户端可控输入', () => {
  it('deviceName / platform 里的 HTML 被转义（自伤型存储 XSS 不可能成立）', async () => {
    const ip = uniqueIp()
    const account = await registerAndVerify(harness)
    const payload = '<script>alert(1)</script>'
    const platformPayload = '"><img src=x onerror=alert(1)>'
    const code = await requestCode({
      ip,
      deviceName: payload,
      platform: platformPayload,
    })
    const session = await webLogin(account, ip)

    const res = await getWithSession(approvalUrl(code.userCode), session, ip)
    expect(res.statusCode).toBe(200)
    // 原样的标签一个都不许出现在页面里（`html` 标签模板自动转义，本文件没有 raw 出口）
    expect(res.body).not.toContain(payload)
    expect(res.body).not.toContain('<img src=x')
    expect(res.body).not.toContain('onerror=alert(1)>')
    // 转义后的形态必须在（证明「展示出来了、只是被转义」，不是干脆丢掉）
    expect(res.body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(res.body).toContain('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;')
  })

  it('形状非法/不存在的 userCode 在批准页上回填时同样转义，且不泄露「码是否存在」', async () => {
    const ip = uniqueIp()
    const account = await registerAndVerify(harness)
    const session = await webLogin(account, ip)
    const payload = '<script>alert(1)</script>'

    const res = await getWithSession(approvalUrl(payload), session, ip)
    expect(res.statusCode, '查不到就该是 400 页内提示').toBe(400)
    expect(res.body).toContain(DEVICE_CODE_INVALID_NOTICE)
    expect(res.body).not.toContain(payload)
    expect(res.body).toContain('&lt;script&gt;')
  })

  it('含混淆字符（0 O 1 I L U）或位数不对的码 ⇒ 「无效」页，且不做 O→0 折算', async () => {
    const ip = uniqueIp()
    const account = await registerAndVerify(harness)
    const session = await webLogin(account, ip)

    for (const bad of ['OOOO-OOOO', 'IIII-IIII', 'ABC', '2345-678']) {
      const res = await getWithSession(approvalUrl(bad), session, ip)
      expect(res.statusCode, `${bad} 应 400`).toBe(400)
      expect(res.body).toContain(DEVICE_CODE_INVALID_NOTICE)
    }
  })

  it('decision 非法 ⇒ 400 + 形状提示（不查库、不写票）', async () => {
    const ip = uniqueIp()
    const account = await registerAndVerify(harness)
    const code = await requestCode({ ip })
    const session = await webLogin(account, ip)

    const res = await submitDecision({
      session,
      ip,
      fields: { [USER_CODE_FIELD]: code.userCode, [DECISION_FIELD]: 'maybe' },
    })
    expect(res.statusCode).toBe(400)
    expect(res.body).toContain(DEVICE_CODE_FORMAT_NOTICE)
    const state = await ticketState(code.userCode)
    expect(state.status).toBe('pending')
    expect(state.user_id).toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 匿名与 next 白名单
// ─────────────────────────────────────────────────────────────────────────────

describe('A‑o 匿名访问带码 ⇒ 303 登录，next 只交站内路径（无开放跳转）', () => {
  it('匿名带码：303 到 /login?next=，解码后是站内 /device?user_code=…', async () => {
    const code = await requestCode()
    const res = await harness.api.get(approvalUrl(code.userCode), { remoteAddress: uniqueIp() })

    expect(res.statusCode).toBe(303)
    const location = res.headers.location
    expect(location).toBeDefined()
    expect(location?.startsWith(`${WEB_PATHS.login}?next=`), `实际 Location=${location}`).toBe(true)

    const next = new URL(`http://corum.invalid${location}`).searchParams.get('next')
    // 只有 path + query：没有 origin、没有协议、不是 `//host` 形态
    expect(next).toBe(approvalUrl(code.userCode))
    expect(next?.startsWith('/device?')).toBe(true)
    expect(next).not.toContain('http')
    expect(next?.startsWith('//')).toBe(false)
  })

  it('登录页只回填**校验过的** next：外部 URL 一律被丢掉（不渲染、不回跳）', async () => {
    for (const evil of ['https://evil.example/x', '//evil.example', '/\\evil.example']) {
      const res = await harness.api.get(
        `${WEB_PATHS.login}?next=${encodeURIComponent(evil)}`,
        { remoteAddress: uniqueIp() },
      )
      expect(res.statusCode).toBe(200)
      expect(res.body, `${evil} 不该出现在页面里`).not.toContain('evil.example')
      expect(res.body).not.toContain('name="next"')
    }
  })

  it('登录 POST 的 next 在服务端重新过白名单：外部的落回 /account，站内的照常回跳', async () => {
    const ip = uniqueIp()

    // 外部 next ⇒ 落回默认落地页
    const evilAccount = await registerAndVerify(harness)
    const evilCsrf = await fetchCsrf(WEB_PATHS.login, ip)
    const evilRes = await postForm(
      WEB_PATHS.login,
      {
        email: evilAccount.email,
        password: evilAccount.password,
        next: '//evil.example/steal',
        [CSRF_FIELD_NAME]: evilCsrf.token,
      },
      ip,
      { [CSRF_COOKIE_NAME]: evilCsrf.cookie },
    )
    expect(evilRes.statusCode).toBe(303)
    expect(evilRes.headers.location).toBe(WEB_PATHS.account)

    // 站内 next ⇒ 原样回去（/device 的批准页正是这条体验要求的）
    const okAccount = await registerAndVerify(harness)
    const okCsrf = await fetchCsrf(WEB_PATHS.login, ip)
    const okRes = await postForm(
      WEB_PATHS.login,
      {
        email: okAccount.email,
        password: okAccount.password,
        next: DEVICE_WEB_PATHS.approve,
        [CSRF_FIELD_NAME]: okCsrf.token,
      },
      ip,
      { [CSRF_COOKIE_NAME]: okCsrf.cookie },
    )
    expect(okRes.statusCode).toBe(303)
    expect(okRes.headers.location).toBe(DEVICE_WEB_PATHS.approve)
  })

  it('结果确认页对匿名同样只跳登录（不泄状态）', async () => {
    const res = await harness.api.get(
      `${DEVICE_WEB_PATHS.done}?state=approved`,
      { remoteAddress: uniqueIp() },
    )
    expect(res.statusCode).toBe(303)
    expect(res.headers.location).toBe(`${WEB_PATHS.login}?next=${encodeURIComponent(DEVICE_WEB_PATHS.approve)}`)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ⑩ CSRF
// ─────────────────────────────────────────────────────────────────────────────

describe('A‑o 一次性：同一张票不能被两个账户批准（user_id 不换人）', () => {
  it('第二个账户批准同一张票 ⇒ 400「无效/已处理」，票仍绑在第一个账户上', async () => {
    const ip = uniqueIp()
    const first = await registerAndVerify(harness)
    const second = await registerAndVerify(harness)
    const code = await requestCode({ ip })

    const firstSession = await webLogin(first, ip)
    const done = await submitDecision({
      session: firstSession,
      ip,
      fields: { [USER_CODE_FIELD]: code.userCode, [DECISION_FIELD]: 'approve' },
    })
    expect(done.statusCode).toBe(303)
    expect(done.headers.location).toBe(`${DEVICE_WEB_PATHS.done}?state=approved`)

    const secondSession = await webLogin(second, ip)
    const rejected = await submitDecision({
      session: secondSession,
      ip,
      fields: { [USER_CODE_FIELD]: code.userCode, [DECISION_FIELD]: 'approve' },
    })
    expect(rejected.statusCode, `已批准的票应拒绝第二次提交：${rejected.body}`).toBe(400)
    expect(rejected.body).toContain(DEVICE_CODE_INVALID_NOTICE)

    // 条件更新的判据：状态与归属都没被第二次提交改写
    const state = await ticketState(code.userCode)
    expect(state.status).toBe('approved')
    expect(state.user_id).toBe(first.userId)
  })
})

describe('AUTH‑7⑩ `/device/approve` 缺 CSRF ⇒ 403 且**零状态写**', () => {
  it('带合法 WebSession 但缺令牌：403 csrf_failed，票仍是 pending 且未绑 user_id', async () => {
    const ip = uniqueIp()
    const account = await registerAndVerify(harness)
    const code = await requestCode({ ip })
    const session = await webLogin(account, ip)
    const devicesBefore = await deviceCount()

    // 不带 `_csrf` 字段、也不带 corum_csrf cookie（跨站提交的形态）
    const res = await postForm(
      DEVICE_WEB_PATHS.decisionSubmit,
      { [USER_CODE_FIELD]: code.userCode, [DECISION_FIELD]: 'approve' },
      ip,
      { [WEB_SESSION_COOKIE_NAME]: session },
    )
    expect(res.statusCode, `缺 CSRF 应 403：${res.body}`).toBe(403)
    expect(res.body).toContain('表单已过期')

    // 零写：票没被批准、没绑 user、没建设备（校验点在所有写操作之前）
    const state = await ticketState(code.userCode)
    expect(state.status).toBe('pending')
    expect(state.user_id).toBeNull()
    expect(await deviceCount()).toBe(devicesBefore)
  })

  it('令牌与 cookie 不一致（双提交两腿不等）⇒ 同样 403 且零写', async () => {
    const ip = uniqueIp()
    const account = await registerAndVerify(harness)
    const code = await requestCode({ ip })
    const session = await webLogin(account, ip)
    const csrf = await fetchCsrf(DEVICE_WEB_PATHS.approve, ip, {
      [WEB_SESSION_COOKIE_NAME]: session,
    })

    const res = await postForm(
      DEVICE_WEB_PATHS.decisionSubmit,
      {
        [CSRF_FIELD_NAME]: csrf.token,
        [USER_CODE_FIELD]: code.userCode,
        [DECISION_FIELD]: 'approve',
      },
      ip,
      // cookie 是另一个值（模拟「令牌被替换」）
      { [WEB_SESSION_COOKIE_NAME]: session, [CSRF_COOKIE_NAME]: 'B'.repeat(43) },
    )
    expect(res.statusCode).toBe(403)
    expect((await ticketState(code.userCode)).status).toBe('pending')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// F‑3 失败冷却
// ─────────────────────────────────────────────────────────────────────────────

describe('F‑3 错误 userCode 累计失败 ⇒ 冷却 429 + Retry-After（独立于粗粒度桶）', () => {
  it('第 4 次请求 429 + Retry-After，而 device-approve 桶只用掉 4/10 —— 挡住它的是冷却层', async () => {
    // 生产默认值记账：冷却上限默认 10，本文件把它调到 3 只为把两层分开（见文件头）
    expect(DEFAULT_RATE_LIMITS.deviceApproveGuard.maxFailures).toBe(10)
    expect(harness.api.config.rateLimits.deviceApproveGuard.maxFailures).toBe(3)

    const ip = uniqueIp()
    const account = await registerAndVerify(harness)
    const session = await webLogin(account, ip)
    const wrongCode = 'ZZZZ-ZZZZ' // 形状合法、库里不存在 ⇒ 走「查不到」分支（真查库 + 记一次失败）

    const statuses: number[] = []
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const res = await submitDecision({
        session,
        ip,
        fields: { [USER_CODE_FIELD]: wrongCode, [DECISION_FIELD]: 'approve' },
      })
      expect(res.statusCode, `第 ${attempt} 次失败应是 400（页内提示）：${res.body}`).toBe(400)
      expect(res.body).toContain(DEVICE_CODE_INVALID_NOTICE)
      statuses.push(res.statusCode)
      // 未进冷却的失败是**页内提示**（400），不是 429：把「猜错」与「被限流」分开，
      // 用户才有机会看到「这个码无效」这句话。
      expect(res.headers[RETRY_AFTER_HEADER]).toBeUndefined()
    }
    expect(statuses).toHaveLength(3)

    // 冷却期内 ⇒ 429 + Retry-After（连库都不查）
    const blocked = await submitDecision({
      session,
      ip,
      fields: { [USER_CODE_FIELD]: wrongCode, [DECISION_FIELD]: 'approve' },
    })
    expect(blocked.statusCode, `冷却期内应 429：${blocked.body}`).toBe(429)
    const retryAfter = blocked.headers[RETRY_AFTER_HEADER]
    expect(retryAfter, '429 必须带 Retry-After').toBeDefined()
    expect(Number(retryAfter)).toBeGreaterThan(0)

    // 决定性判据：粗粒度桶还剩 6 次额度 ⇒ 这次 429 **不可能**来自桶
    const bucket = harness.services.rateLimiter.peek('device-approve', { ip })
    expect(bucket.limit).toBe(10)
    expect(bucket.remaining).toBe(bucket.limit - 4)
    expect(bucket.remaining, '桶还有额度 ⇒ 挡住请求的是冷却层').toBeGreaterThan(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 结果确认页
// ─────────────────────────────────────────────────────────────────────────────

describe('A‑o 结果确认页（`/device/done`）', () => {
  it('state=approved / denied 各自渲染对应文案；未知 state 按「已拒绝」兜底', async () => {
    const ip = uniqueIp()
    const account = await registerAndVerify(harness)
    const session = await webLogin(account, ip)

    const approved = await getWithSession(
      `${DEVICE_WEB_PATHS.done}?state=approved`,
      session,
      ip,
    )
    expect(approved.statusCode).toBe(200)
    expect(approved.body).toContain('已批准这台设备')

    const denied = await getWithSession(`${DEVICE_WEB_PATHS.done}?state=denied`, session, ip)
    expect(denied.statusCode).toBe(200)
    expect(denied.body).toContain('已拒绝这台设备')

    const bogus = await getWithSession(`${DEVICE_WEB_PATHS.done}?state=whatever`, session, ip)
    expect(bogus.statusCode).toBe(200)
    expect(bogus.body).toContain('已拒绝这台设备')
  })
})