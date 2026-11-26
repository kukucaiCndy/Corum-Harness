import { beforeEach, describe, expect, it } from 'vitest'

import {
  DEVICE_CODE_INTERVAL_MAX_SECONDS,
  DEVICE_CODE_INTERVAL_SECONDS,
  DEVICE_CODE_INTERVAL_STEP_SECONDS,
  DEVICE_CODE_TTL_SECONDS,
  USER_CODE_ALPHABET,
  resolveDeviceVerificationBaseUrl,
} from '../../src/domains/auth/device-code.js'
import { ConfigError } from '../../src/config.js'
import { hashOpaqueToken } from '../../src/domains/auth/tokens.js'
import { WEB_SESSION_COOKIE_NAME } from '../../src/domains/auth/web-session.js'
import { CSRF_COOKIE_NAME, CSRF_FIELD_NAME } from '../../src/http/csrf.js'
import { RETRY_AFTER_HEADER } from '../../src/http/rate-limit.js'
import { DEVICE_WEB_PATHS, USER_CODE_QUERY_PARAM } from '../../src/web/device/paths.js'
import { WEB_PATHS } from '../../src/web/paths.js'
import { WEB_FORM_CONTENT_TYPE } from '../../src/web/routes.js'
import type { InjectResponse } from '../helpers/app.js'
import {
  API,
  asDate,
  bearer,
  liveRefreshCount,
  registerAndVerify,
  resetRateLimits,
  uniqueIp,
  useAuthHarness,
  type Account,
  type AuthHarness,
} from './support.js'

/**
 * AUTH‑7 · device-code 批准流（API 面 = A‑m 申请 + A‑n 轮询兑换）。
 *
 * 网页批准页（A‑o）的渲染/转义/CSRF/冷却判据在 `test/web/device.spec.ts`；本文件负责
 * **票的生命周期与凭据面**，只在端到端用例里走一次真实的浏览器批准动作。
 *
 * 判据（`steps/step-03-device-code-deletion.md` AUTH‑7①–⑧⑪）与用例组的对应：
 *
 * | 判据 | 用例组 |
 * | --- | --- |
 * | ① `code` 返回 `{deviceCode,userCode,verificationUri,verificationUriComplete,expiresIn:600,interval:5}` | 「① A‑m 出参」 |
 * | ① DB 只存 `device_code_hash`（32B SHA‑256） | 「① 库里只有 hash」 |
 * | ⑧ `userCode` ≥8 字符 / 高熵 / 去混淆字符集 / 一次性 | 「① userCode 规格」 |
 * | ② 未批准 ⇒ `400 authorization_pending`（统一信封 `error.code`） | 「② pending」 |
 * | ③ 快于 interval ⇒ `400 slow_down` + `interval = 基准+5`，上限 60 | 「③ slow_down」 |
 * | ④ 批准后首次 200 + `devices`/refresh 行；同一码二次 ⇒ `expired_token` | 「④ 端到端」 |
 * | ④ 并发兑换最多一成功（条件更新，不是「先查后写」） | 「④ 并发兑换」 |
 * | ⑤ 拒绝 ⇒ `400 access_denied` | 「⑤ 拒绝」 |
 * | ⑥ 过期 ⇒ `400 expired_token`（并把状态收敛成 `expired`） | 「⑥ 过期」 |
 * | SEC‑1⑤ `device-poll` 硬上限与协议 `slow_down` 是两件事 | 「SEC‑1⑤ 两层分开」 |
 *
 * 三条纪律（沿用 `test/auth/support.ts` 与 `test/README.md`）：
 *  1. 只走 `useAuthHarness()`（真 `buildApp` + 真路由 + 真域函数 + 隔离库）；
 *  2. **真实 JWT / 真实 WebSession**：批准用的是网页登录拿到的会话 cookie + 双提交 CSRF，
 *     兑换出来的 accessToken 拿去打一个真 Bearer 端点（`GET /me`）——不 fake 鉴权；
 *  3. **时钟可控**：所有 10 分钟有效期 / 5 秒节奏的判据都用 `harness.clock.advance()`
 *     移动同一个可注入时钟，**零 `sleep`**。
 *
 * `device-poll`（120/300s/IP）与 `device-code`（10/600s/IP）两个桶是**进程内、跨用例累计**
 * 的，而限流器读的是真实 `Date.now()`（`createRateLimiter` 未注入时钟）⇒ 不可能靠推进
 * `harness.clock` 让它滚动。所以每个用例前 `resetRateLimits()` 清一次，且每个用例用
 * `uniqueIp()` 独立来源 IP：这样「票的时间线」是可控的，而「桶的计数」不串味。
 */

const harness: AuthHarness = useAuthHarness()

beforeEach(() => {
  resetRateLimits(harness)
})

// ─────────────────────────────────────────────────────────────────────────────
// 夹具
// ─────────────────────────────────────────────────────────────────────────────

/** `XXXX-XXXX` 的合法字符集（Crockford base32 去掉 `0 O 1 I L U`）。 */
const USER_CODE_PATTERN = new RegExp(`^[${USER_CODE_ALPHABET}]{4}-[${USER_CODE_ALPHABET}]{4}$`)

/** A‑m 的出参（契约 `deviceCodeResponseSchema`）。 */
interface DeviceCodeBody {
  deviceCode: string
  userCode: string
  verificationUri: string
  verificationUriComplete: string
  expiresIn: number
  interval: number
}

/** 统一错误信封里我们关心的部分（`src/http/errors.ts`）。 */
interface ErrorBody {
  error?: { code?: string; message?: string; details?: Record<string, unknown> }
}

/** `device_codes` 的一行（时间列由 `asDate()` 归一：`unsafe()` 交回来的是字符串）。 */
interface DeviceCodeRow {
  status: string
  user_code: string
  hash_hex: string
  hash_bytes: number
  interval_s: number
  expires_at: unknown
  last_polled_at: unknown
  user_id: string | null
  device_name: string | null
  platform: string | null
  client_id: string
}

/** 申请一张票（**真路由**）。缺省用独立来源 IP，避免撞 `device-code` 桶（10/600s/IP）。 */
async function requestCode(
  options: { ip?: string; deviceName?: string; platform?: string; clientId?: string } = {},
): Promise<DeviceCodeBody> {
  const res = await harness.api.post(
    `${API}/auth/device/code`,
    {
      clientId: options.clientId ?? 'corum-desktop',
      deviceName: options.deviceName ?? 'Kai 的 MacBook Pro',
      platform: options.platform ?? 'darwin',
    },
    { remoteAddress: options.ip ?? uniqueIp() },
  )
  expect(res.statusCode, `A‑m 应 200：${res.body}`).toBe(200)
  return res.json<DeviceCodeBody>()
}

/** A‑n 轮询一次（**真路由**）。 */
async function pollToken(deviceCode: string, ip: string): Promise<InjectResponse> {
  return harness.api.post(`${API}/auth/device/token`, { deviceCode }, { remoteAddress: ip })
}

/** 断言这是统一错误信封并取出 `error`（顺带钉住「不采用 RFC 8628 的顶层 `error` 字符串」）。 */
function errorOf(res: InjectResponse): {
  code: string
  message: string
  details: Record<string, unknown>
} {
  const body = res.json<ErrorBody>()
  expect(typeof body.error, `响应应是统一错误信封：${res.body}`).toBe('object')
  const error = body.error ?? {}
  expect(typeof error.code, `error.code 必须是字符串：${res.body}`).toBe('string')
  return {
    code: error.code as string,
    message: error.message ?? '',
    details: error.details ?? {},
  }
}

/** 断言「某次轮询以指定 error.code 被拒」。 */
function expectTokenError(
  res: InjectResponse,
  code: string,
): { message: string; details: Record<string, unknown> } {
  expect(res.statusCode, `应 400（${code}）：${res.body}`).toBe(400)
  const error = errorOf(res)
  expect(error.code, `error.code 应为 ${code}：${res.body}`).toBe(code)
  return { message: error.message, details: error.details }
}

/** 按 userCode 读那张票（DB 是唯一事实源：节奏与状态都断言落库）。 */
async function ticketRow(userCode: string): Promise<DeviceCodeRow> {
  const rows = await harness.database.sql.unsafe<DeviceCodeRow[]>(
    `select status, user_code, encode(device_code_hash, 'hex') as hash_hex,
            octet_length(device_code_hash) as hash_bytes, interval_s::int as interval_s,
            expires_at, last_polled_at, user_id, device_name, platform, client_id
       from public.device_codes where user_code = $1`,
    [userCode],
  )
  const row = rows[0]
  if (row === undefined) throw new Error(`device_codes 里没有 ${userCode}`)
  return row
}

/** 某用户的设备行（按首次出现时间升序；网页登录也会建一行「网页浏览器」）。 */
async function devicesFor(
  userId: string,
): Promise<Array<{ id: string; name: string; platform: string }>> {
  return harness.database.sql.unsafe<Array<{ id: string; name: string; platform: string }>>(
    `select id, name, platform from public.devices where user_id = $1
      order by first_seen_at asc, id asc`,
    [userId],
  )
}

/** 取出名字匹配的那台设备；没有就当场给出「实际都有哪些」（失败现场就地可读）。 */
function requireDevice(
  devices: ReadonlyArray<{ id: string; name: string; platform: string }>,
  name: string,
): { id: string; name: string; platform: string } {
  const found = devices.find((row) => row.name === name)
  if (found === undefined) {
    throw new Error(`devices 里没有 ${name}：${JSON.stringify(devices)}`)
  }
  return found
}

/** 从 `Set-Cookie` 列表里取某枚 cookie 的值（不存在 ⇒ `null`）。 */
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

/** 页面里的双提交令牌（hidden 字段）——与 `test/web/pages.spec.ts` 同一取法。 */
function hiddenCsrf(html: string): string | null {
  const matched = new RegExp(`name="${CSRF_FIELD_NAME}" value="([^"]+)"`).exec(html)
  return matched === null ? null : (matched[1] ?? null)
}

/** 取一枚 CSRF 令牌 + 对应 cookie（真实走一次匿名/带会话的 GET）。 */
async function fetchCsrf(
  pageUrl: string,
  ip: string,
  cookies?: Record<string, string>,
): Promise<{ token: string; cookie: string }> {
  const res = await harness.api.get(pageUrl, {
    remoteAddress: ip,
    ...(cookies === undefined ? {} : { cookies }),
  })
  expect(res.statusCode, `取 CSRF 的页面应 200：${res.body}`).toBe(200)
  const token = hiddenCsrf(res.body)
  const cookie = cookieValue(res, CSRF_COOKIE_NAME)
  expect(token, '页面里应有 _csrf hidden 字段').not.toBeNull()
  expect(cookieValue(res, CSRF_COOKIE_NAME), '响应应下发 corum_csrf').not.toBeNull()
  expect(cookie, '双提交两腿必须相等').toBe(token)
  return { token: token as string, cookie: cookie as string }
}

/** 表单 POST（浏览器原生 `<form method="post">` 的编码）。 */
async function postForm(
  url: string,
  fields: Record<string, string>,
  ip: string,
  cookies: Record<string, string>,
): Promise<InjectResponse> {
  return harness.api.inject({
    method: 'POST',
    url,
    payload: new URLSearchParams(fields).toString(),
    headers: { 'content-type': WEB_FORM_CONTENT_TYPE },
    cookies,
    remoteAddress: ip,
  })
}

/** 网页登录（真口令真会话），返回 `corum_session` 的值。 */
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

/** 在浏览器里批准 / 拒绝（WebSession + CSRF；**真表单**）。 */
async function decideInBrowser(input: {
  session: string
  userCode: string
  decision: 'approve' | 'deny'
  ip: string
}): Promise<InjectResponse> {
  const cookies = { [WEB_SESSION_COOKIE_NAME]: input.session }
  const csrf = await fetchCsrf(DEVICE_WEB_PATHS.approve, input.ip, cookies)
  return postForm(
    DEVICE_WEB_PATHS.decisionSubmit,
    {
      [CSRF_FIELD_NAME]: csrf.token,
      user_code: input.userCode,
      decision: input.decision,
    },
    input.ip,
    { ...cookies, [CSRF_COOKIE_NAME]: csrf.cookie },
  )
}

describe('AUTH‑7⑦ verificationUri 基址在**装配期**判死（生产必须 https，值不打印）', () => {
  const FALLBACK = 'http://127.0.0.1:8787'

  it('生产 + 明文 http ⇒ ConfigError（user_code 会出现在这个 URL 上）', () => {
    expect(() =>
      resolveDeviceVerificationBaseUrl({
        configured: 'http://cloud.example.com',
        fallback: FALLBACK,
        nodeEnv: 'production',
      }),
    ).toThrow(ConfigError)
  })

  it('生产 + https ⇒ 通过；query / hash / 末尾斜杠一律丢掉（基址只表示站点根）', () => {
    expect(
      resolveDeviceVerificationBaseUrl({
        configured: 'https://cloud.example.com/base/?user_code=ABC#frag',
        fallback: FALLBACK,
        nodeEnv: 'production',
      }),
    ).toBe('https://cloud.example.com/base')
  })

  it('非 http(s) 协议（javascript:）与非法绝对 URL 都当场抛 ConfigError', () => {
    expect(() =>
      resolveDeviceVerificationBaseUrl({
        configured: 'javascript:alert(1)',
        fallback: FALLBACK,
        nodeEnv: 'development',
      }),
    ).toThrow(ConfigError)
    expect(() =>
      resolveDeviceVerificationBaseUrl({
        configured: 'not a url',
        fallback: FALLBACK,
        nodeEnv: 'test',
      }),
    ).toThrow(ConfigError)
  })

  it('测试与开发保留 http://127.0.0.1:<port>（判据是「用户真的点得开」，不是「看起来安全」）', () => {
    expect(
      resolveDeviceVerificationBaseUrl({ fallback: FALLBACK, nodeEnv: 'test' }),
    ).toBe(FALLBACK)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ① A‑m：申请设备码
// ─────────────────────────────────────────────────────────────────────────────

describe('AUTH‑7① A‑m `POST /auth/device/code`：600 / 5 / 绝对 URI', () => {
  it('返回 {deviceCode,userCode,verificationUri,verificationUriComplete,expiresIn:600,interval:5}', async () => {
    const code = await requestCode()

    expect(code.expiresIn).toBe(DEVICE_CODE_TTL_SECONDS)
    expect(code.expiresIn).toBe(600)
    expect(code.interval).toBe(DEVICE_CODE_INTERVAL_SECONDS)
    expect(code.interval).toBe(5)
    // deviceCode = 32B CSPRNG 的 base64url（43 字符），不是人读码
    expect(code.deviceCode).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(code.deviceCode).not.toBe(code.userCode)

    // verificationUri：绝对 http(s) + 精确指向网页批准页（桌面 openExternal 只放行这两种协议）
    const parsed = new URL(code.verificationUri)
    expect(['http:', 'https:']).toContain(parsed.protocol)
    expect(parsed.pathname).toBe(DEVICE_WEB_PATHS.approve)
    expect(code.verificationUri.endsWith('/device')).toBe(true)
    // complete = uri + ?user_code=<encoded>（桌面点开即完成输码那一步）
    expect(code.verificationUriComplete).toBe(
      `${code.verificationUri}?${USER_CODE_QUERY_PARAM}=${encodeURIComponent(code.userCode)}`,
    )
    expect(new URL(code.verificationUriComplete).searchParams.get(USER_CODE_QUERY_PARAM)).toBe(
      code.userCode,
    )
  })
})

describe('AUTH‑7①⑧ userCode 规格：8 位去混淆字母表 / XXXX-XXXX / 高熵', () => {
  it('`XXXX-XXXX` 形态，字符集不含 0 O 1 I L U；两次申请互不相同', async () => {
    const first = await requestCode()
    const second = await requestCode()

    expect(first.userCode).toMatch(USER_CODE_PATTERN)
    expect(first.userCode).toHaveLength(9) // 8 位 + 1 个分隔横线
    for (const confusable of '01ILOU') {
      expect(first.userCode.includes(confusable), `userCode 不应含 ${confusable}`).toBe(false)
      expect(USER_CODE_ALPHABET.includes(confusable), `字母表不应含 ${confusable}`).toBe(false)
    }
    // 字母表 30 个符号（去混淆后的 Crockford base32）：30^8 ≈ 6.6e11
    expect(USER_CODE_ALPHABET).toHaveLength(30)
    // 高熵的最低可观测形态：两次申请不碰撞（8 位 30 进制下碰撞率 ≈ 1.5e-9）
    expect(second.userCode).not.toBe(first.userCode)
    expect(second.deviceCode).not.toBe(first.deviceCode)
  })

  it('库里存的是**同一个规范形态**（带横线），不是用户输入的变形', async () => {
    const code = await requestCode()
    const row = await ticketRow(code.userCode)
    expect(row.user_code).toBe(code.userCode)
    expect(row.user_code).toMatch(USER_CODE_PATTERN)
  })
})

describe('AUTH‑7① DB 只落 device_code_hash（32B SHA‑256），票的其它列如实落库', () => {
  it('hash = SHA-256(deviceCode) 32 字节；表里任何文本列都没有明文 deviceCode', async () => {
    const ip = uniqueIp()
    const code = await requestCode({ ip, deviceName: 'office-mini', platform: 'linux' })
    const row = await ticketRow(code.userCode)

    expect(row.hash_bytes).toBe(32)
    expect(row.hash_hex).toBe(hashOpaqueToken(code.deviceCode).toString('hex'))
    // 明文只在 A‑m 的响应里活一次：把明文拿去逐列比对，一行都不该命中
    const leaks = await harness.database.sql.unsafe<Array<{ n: number }>>(
      `select count(*)::int as n from public.device_codes
        where user_code = $1 or client_id = $1 or device_name = $1 or platform = $1`,
      [code.deviceCode],
    )
    expect(leaks[0]?.n, '明文 deviceCode 不该出现在任何文本列').toBe(0)

    // 票的初态与出参一致
    expect(row.status).toBe('pending')
    expect(row.user_id).toBeNull()
    expect(row.interval_s).toBe(DEVICE_CODE_INTERVAL_SECONDS)
    expect(row.client_id).toBe('corum-desktop')
    expect(row.device_name).toBe('office-mini')
    expect(row.platform).toBe('linux')
    // 有效期 = 可注入时钟 + 600s（不是 DB 的 now()，否则用例无法固定时间）
    expect(asDate(row.expires_at)?.toISOString()).toBe(
      new Date(harness.clock.now() + DEVICE_CODE_TTL_SECONDS * 1000).toISOString(),
    )
    expect(row.last_polled_at).toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ② A‑n：pending
// ─────────────────────────────────────────────────────────────────────────────

describe('AUTH‑7② 未批准 ⇒ 400 authorization_pending（统一信封 error.code）', () => {
  it('pending 轮询回 400 + error.code=authorization_pending，并刷新 last_polled_at', async () => {
    const ip = uniqueIp()
    const code = await requestCode({ ip })

    const res = await pollToken(code.deviceCode, ip)
    const error = expectTokenError(res, 'authorization_pending')
    expect(error.message.length).toBeGreaterThan(0)

    const row = await ticketRow(code.userCode)
    expect(row.status).toBe('pending')
    // 首次轮询（last_polled_at 为空）不算「太快」，且要把节拍记下来 —— 否则第二次永远不 slow_down
    expect(asDate(row.last_polled_at)?.toISOString()).toBe(
      new Date(harness.clock.now()).toISOString(),
    )
  })

  it('不存在的 deviceCode ⇒ expired_token（与「过期」同形：不给「这个码曾存在」的探针）', async () => {
    const res = await pollToken('n'.repeat(43), uniqueIp())
    expectTokenError(res, 'expired_token')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ③ 协议退避
// ─────────────────────────────────────────────────────────────────────────────

describe('AUTH‑7③ slow_down：基准+5、连续累加、上限 60，且 interval_s/last_polled_at 持久', () => {
  it('连续三次过快 ⇒ 10 / 15 / 20（每次都比「基准+5 再 +5」），并逐次落库', async () => {
    const ip = uniqueIp()
    const code = await requestCode({ ip })

    // 第一次：正常节奏（last_polled_at 从 NULL → now），回 pending
    expectTokenError(await pollToken(code.deviceCode, ip), 'authorization_pending')
    expect((await ticketRow(code.userCode)).interval_s).toBe(DEVICE_CODE_INTERVAL_SECONDS)

    const expected = [
      DEVICE_CODE_INTERVAL_SECONDS + DEVICE_CODE_INTERVAL_STEP_SECONDS, // 10
      DEVICE_CODE_INTERVAL_SECONDS + 2 * DEVICE_CODE_INTERVAL_STEP_SECONDS, // 15
      DEVICE_CODE_INTERVAL_SECONDS + 3 * DEVICE_CODE_INTERVAL_STEP_SECONDS, // 20
    ]

    for (const interval of expected) {
      // 立刻再打（时钟一秒都没动 ⇒ 必然快于 interval）
      const res = await pollToken(code.deviceCode, ip)
      const error = expectTokenError(res, 'slow_down')
      expect(error.details.interval, 'slow_down 必须带服务端记下的新 interval').toBe(interval)

      const row = await ticketRow(code.userCode)
      // 客户端不是唯一记得这件事的一方：新间隔与新节拍都落到库里
      expect(row.interval_s, 'interval_s 必须持久化').toBe(interval)
      expect(asDate(row.last_polled_at)?.toISOString()).toBe(
        new Date(harness.clock.now()).toISOString(),
      )
      expect(row.status).toBe('pending')
    }
  })

  it('边界：正好等满 interval 不算太快（回 pending，不是 slow_down）', async () => {
    const ip = uniqueIp()
    const code = await requestCode({ ip })
    expectTokenError(await pollToken(code.deviceCode, ip), 'authorization_pending')

    // 抬到 10 秒（一次 slow_down），再正好等 10 秒
    expectTokenError(await pollToken(code.deviceCode, ip), 'slow_down')
    harness.clock.advance(10_000)

    expectTokenError(await pollToken(code.deviceCode, ip), 'authorization_pending')
    expect((await ticketRow(code.userCode)).interval_s).toBe(10)
  })

  it('上限 60：57 → 60 → 仍是 60（不会越界，DB CHECK 也钉在 1..60）', async () => {
    const ip = uniqueIp()
    const code = await requestCode({ ip })
    expectTokenError(await pollToken(code.deviceCode, ip), 'authorization_pending')

    // 把票推到「已经连续被 slow_down 抬到 57」的现场（等价于 10 次 slow_down 之后）
    await harness.database.sql.unsafe(
      `update public.device_codes set interval_s = 57, last_polled_at = $2 where user_code = $1`,
      [code.userCode, new Date(harness.clock.now()).toISOString()],
    )

    const bumpToCap = expectTokenError(await pollToken(code.deviceCode, ip), 'slow_down')
    expect(bumpToCap.details.interval).toBe(DEVICE_CODE_INTERVAL_MAX_SECONDS) // 57+5 → 60
    expect((await ticketRow(code.userCode)).interval_s).toBe(60)

    const stayAtCap = expectTokenError(await pollToken(code.deviceCode, ip), 'slow_down')
    expect(stayAtCap.details.interval).toBe(60)
    expect((await ticketRow(code.userCode)).interval_s).toBe(60)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ④⑪ 端到端：pending → 浏览器批准 → 首次兑换 → 二次兑换
// ─────────────────────────────────────────────────────────────────────────────

describe('AUTH‑7④⑪ 端到端：pending → WebSession+CSRF 批准 → 首次 200（devices/refresh）→ 二次 expired_token', () => {
  it('批准后首次轮询 200 拿真 JWT + refresh + user；同一 deviceCode 再兑换 ⇒ expired_token', async () => {
    const ip = uniqueIp()
    const account = await registerAndVerify(harness)
    const deviceName = 'Kai 的 MacBook Pro'
    const code = await requestCode({ ip, deviceName, platform: 'darwin' })

    // 1) 批准之前：pending
    expectTokenError(await pollToken(code.deviceCode, ip), 'authorization_pending')

    // 2) 浏览器：网页登录（真 WebSession）→ 打开批准页 → 提交批准（CSRF 双提交）
    const session = await webLogin(account, ip)
    const approvePage = await harness.api.get(
      `${DEVICE_WEB_PATHS.approve}?${USER_CODE_QUERY_PARAM}=${encodeURIComponent(code.userCode)}`,
      { remoteAddress: ip, cookies: { [WEB_SESSION_COOKIE_NAME]: session } },
    )
    expect(approvePage.statusCode, `批准页应 200：${approvePage.body}`).toBe(200)
    // 批准前必须看得到这台设备是谁（F‑3 的第一道判断）
    expect(approvePage.body).toContain(deviceName)

    const decided = await decideInBrowser({ session, userCode: code.userCode, decision: 'approve', ip })
    expect(decided.statusCode, `批准应 303：${decided.body}`).toBe(303)
    expect(decided.headers.location).toBe(
      `${DEVICE_WEB_PATHS.done}?state=approved`,
    )
    expect((await ticketRow(code.userCode)).status).toBe('approved')

    // 3) 首次兑换：200 + token 对 + Me
    const redeemed = await pollToken(code.deviceCode, ip)
    expect(redeemed.statusCode, `首次兑换应 200：${redeemed.body}`).toBe(200)
    const body = redeemed.json<{
      accessToken: string
      refreshToken: string
      user: { id: string; email: string }
    }>()
    // 真 JWT（三段 base64url），不是 opaque token
    expect(body.accessToken.split('.')).toHaveLength(3)
    expect(body.refreshToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(body.user.id).toBe(account.userId)
    expect(body.user.email).toBe(account.email)

    // 真 token 打真端点：Bearer 鉴权必须认这枚 access（不 fake 鉴权）
    const me = await harness.api.get(`${API}/me`, { headers: bearer(body.accessToken) })
    expect(me.statusCode, `accessToken 应能打 /me：${me.body}`).toBe(200)
    expect(me.json<{ id: string }>().id).toBe(account.userId)

    // 4) devices 行：设备名/平台来自客户端自报（与网页登录那行区分开）
    const devices = await devicesFor(account.userId)
    const device = requireDevice(devices, deviceName)
    expect(device.platform).toBe('darwin')
    // refresh：该设备恰好一条活链（不是两条、也不是零条）
    expect(await liveRefreshCount(harness, { deviceId: device.id })).toBe(1)

    // 5) 票已烧
    const burned = await ticketRow(code.userCode)
    expect(burned.status).toBe('redeemed')

    // 6) 二次兑换 ⇒ expired_token（不是新的 token 对）
    expectTokenError(await pollToken(code.deviceCode, ip), 'expired_token')
    // 二次兑换不会又建一台设备 / 又发一条 refresh
    expect(await devicesFor(account.userId)).toHaveLength(devices.length)
    expect(await liveRefreshCount(harness, { deviceId: device.id })).toBe(1)
  })
})

describe('AUTH‑7④ 并发兑换：同一 deviceCode 最多一成功（条件更新，没有「先查后写」窗口）', () => {
  it('六路并发轮询 ⇒ 恰好 1 个 200，其余全是 expired_token；设备与 refresh 各只多一条', async () => {
    const ip = uniqueIp()
    const account = await registerAndVerify(harness)
    const deviceName = '并发测试机'
    const code = await requestCode({ ip, deviceName, platform: 'linux' })

    const session = await webLogin(account, ip)
    const decided = await decideInBrowser({ session, userCode: code.userCode, decision: 'approve', ip })
    expect(decided.statusCode).toBe(303)

    const beforeDevices = await devicesFor(account.userId)

    const results = await Promise.all(
      Array.from({ length: 6 }, () => pollToken(code.deviceCode, ip)),
    )
    const ok = results.filter((res) => res.statusCode === 200)
    const rejected = results.filter((res) => res.statusCode !== 200)

    expect(ok, '只能有一个赢家').toHaveLength(1)
    expect(rejected).toHaveLength(5)
    for (const res of rejected) {
      expect(res.statusCode).toBe(400)
      expect(errorOf(res).code).toBe('expired_token')
    }

    // 赢家的凭据完整（票烧掉之后的三步都在同一个事务里）
    const winner = ok[0]?.json<{ accessToken: string; refreshToken: string }>()
    expect(winner?.accessToken.split('.')).toHaveLength(3)

    // 只有一次兑换真的副作用：一台设备 + 一条 refresh
    const afterDevices = await devicesFor(account.userId)
    expect(afterDevices).toHaveLength(beforeDevices.length + 1)
    const device = requireDevice(afterDevices, deviceName)
    expect(await liveRefreshCount(harness, { deviceId: device.id })).toBe(1)
    expect((await ticketRow(code.userCode)).status).toBe('redeemed')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ⑤ 拒绝
// ─────────────────────────────────────────────────────────────────────────────

describe('AUTH‑7⑤ 浏览器点「拒绝」⇒ 400 access_denied', () => {
  it('deny 后轮询 access_denied，且票不会被兑换（无 devices / 无 refresh）', async () => {
    const ip = uniqueIp()
    const account = await registerAndVerify(harness)
    const code = await requestCode({ ip, deviceName: '不该登录的机器' })

    const session = await webLogin(account, ip)
    const decided = await decideInBrowser({ session, userCode: code.userCode, decision: 'deny', ip })
    expect(decided.statusCode, `拒绝也应 303：${decided.body}`).toBe(303)
    expect(decided.headers.location).toBe(`${DEVICE_WEB_PATHS.done}?state=denied`)
    expect((await ticketRow(code.userCode)).status).toBe('denied')

    const beforeDevices = (await devicesFor(account.userId)).length
    expectTokenError(await pollToken(code.deviceCode, ip), 'access_denied')
    // 拒绝是终态：再轮询还是 access_denied（不会因为「等久了」变成可兑换）
    expectTokenError(await pollToken(code.deviceCode, ip), 'access_denied')
    expect((await devicesFor(account.userId)).length).toBe(beforeDevices)
    // 网页登录顺带建的那条 refresh 在登录收尾时就被吊销了（浏览器的凭据是 `web_sessions`，
    // 不是 refresh）⇒ 拒绝之后该账户**一条活 refresh 都不该有**：拒绝没有发出任何凭据。
    expect(await liveRefreshCount(harness, { userId: account.userId })).toBe(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ⑥ 过期
// ─────────────────────────────────────────────────────────────────────────────

describe('AUTH‑7⑥ 过期 ⇒ 400 expired_token（状态收敛成 expired）', () => {
  it('10 分钟后轮询 ⇒ expired_token，且库里的 status 从 pending 变 expired', async () => {
    const ip = uniqueIp()
    const code = await requestCode({ ip })
    expectTokenError(await pollToken(code.deviceCode, ip), 'authorization_pending')

    // 「10 分钟有效」是 TTL 判据：正好到点即不可用（<= 边界，不靠 sleep 等真时间）
    harness.clock.advance(DEVICE_CODE_TTL_SECONDS * 1000)

    expectTokenError(await pollToken(code.deviceCode, ip), 'expired_token')
    expect((await ticketRow(code.userCode)).status).toBe('expired')
    // 收敛是幂等的：再打一次还是 expired_token
    expectTokenError(await pollToken(code.deviceCode, ip), 'expired_token')
    expect((await ticketRow(code.userCode)).status).toBe('expired')
  })

  it('过期票不能在批准页上被批准（10 分钟不是显示值）', async () => {
    const ip = uniqueIp()
    const account = await registerAndVerify(harness)
    const code = await requestCode({ ip })

    harness.clock.advance(DEVICE_CODE_TTL_SECONDS * 1000 + 1_000)

    const session = await webLogin(account, ip)
    const decided = await decideInBrowser({ session, userCode: code.userCode, decision: 'approve', ip })
    expect(decided.statusCode, `过期票的批准应 400：${decided.body}`).toBe(400)
    // 票没被写成 approved，也没绑上 user_id
    const row = await ticketRow(code.userCode)
    expect(row.status).toBe('pending')
    expect(row.user_id).toBeNull()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// SEC‑1⑤ 硬限流 vs 协议退避
// ─────────────────────────────────────────────────────────────────────────────

describe('SEC‑1⑤ `device-poll` 硬上限（429）与协议 slow_down（400）是两层，互不替代', () => {
  it('120 次之后第 121 次是 429 + Retry-After（桶），期间的过快轮询全是 400 slow_down', async () => {
    const ip = uniqueIp()
    const code = await requestCode({ ip })
    const limit = harness.services.rateLimiter.limits.buckets['device-poll'].limit
    expect(limit).toBe(120)

    // 第一次 = pending（记节拍），其后每次「立刻再打」都是 slow_down —— 都还没到桶的天花板
    expectTokenError(await pollToken(code.deviceCode, ip), 'authorization_pending')
    let requests = 1
    let slowDowns = 0
    let bucketRejection: InjectResponse | null = null

    for (let index = 0; index < limit + 5; index += 1) {
      const res = await pollToken(code.deviceCode, ip)
      requests += 1
      if (res.statusCode === 400) {
        expect(errorOf(res).code).toBe('slow_down')
        slowDowns += 1
        continue
      }
      bucketRejection = res
      break
    }

    // 协议层：请求都还在预算内，于是全部是 slow_down（400），一次 429 都没有
    expect(bucketRejection, '第 121 次应被桶拦住').not.toBeNull()
    expect(slowDowns).toBe(limit - 1)
    expect(requests).toBe(limit + 1)

    // 硬上限层：429 + 统一信封 + Retry-After + 桶名（与 slow_down 的 400 形状完全不同）
    const rejected = bucketRejection as InjectResponse
    expect(rejected.statusCode).toBe(429)
    const error = errorOf(rejected)
    expect(error.code).toBe('rate_limited')
    expect(error.details.bucket).toBe('device-poll')
    expect(Number(error.details.retryAfterSeconds)).toBeGreaterThan(0)
    const retryAfter = rejected.headers[RETRY_AFTER_HEADER]
    expect(retryAfter, '429 必须带 Retry-After').toBeDefined()
    expect(Number(retryAfter)).toBeGreaterThan(0)

    // 两层状态各自独立：桶打满不影响票（票还是 pending，interval 已到上限 60）
    const capped = await ticketRow(code.userCode)
    expect(capped.status).toBe('pending')
    expect(capped.interval_s).toBe(DEVICE_CODE_INTERVAL_MAX_SECONDS)

    // 只清桶（不清票）⇒ 立刻又是 slow_down：协议状态活在 DB，不在限流器里
    resetRateLimits(harness)
    expectTokenError(await pollToken(code.deviceCode, ip), 'slow_down')
    expect((await ticketRow(code.userCode)).interval_s).toBe(DEVICE_CODE_INTERVAL_MAX_SECONDS)
  })
})