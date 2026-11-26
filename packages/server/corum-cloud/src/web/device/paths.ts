/**
 * device 批准页的路径与「回跳目标」白名单（**唯一来源**）。
 *
 * ## 为什么路径住在 `src/web/device/` 而不是 `src/web/paths.ts`
 *
 * `verificationUri`（A‑m 的响应字段）必须与网页路由**逐字一致** —— 桌面端拿它
 * `openExternal`，用户点了 404 就是「设备登录坏了」。所以域层（`domains/auth/device-code.ts`）
 * 也 `import` 这一个文件：路径只有一处定义，改路由时不可能忘记改 URI。
 *
 * 本文件**不 import 任何东西**（叶子模块）⇒ 域层引用它不会造成 loop：
 * `domains/auth/device-code.ts → web/device/paths.ts`，而 `web/device/routes.ts → domains/auth/device-code.ts`。
 *
 * ## `safeNextPath()`：登录回跳的**白名单**（防 open redirect）
 *
 * 「匿名访问 `/device` ⇒ 跳登录 ⇒ 登录后回到 `/device`」这条体验要求一个可携带的目标路径。
 * 一旦它被原样回显到 `Location`，就是一个 open redirect（钓鱼的经典载体：`/login?next=https://evil`）。
 *
 * 实现用 `new URL(value, 一个不可解析的外部基址)` 做**语义**判定，而不是正则黑名单：
 *  - 只接受站内绝对路径（必须以 `/` 开头，且不是 `//` 的协议相对形态）；
 *  - 解析后的 origin 必须回到基址（`javascript:` / `https://evil` / `//evil` / `/\evil`
 *    全部在这里被同一条判据挡住 —— URL 规范会把 `\` 归一成 `/`，正则很难穷举这一族）。
 *
 * 返回值只含 `pathname + search`：`origin`、`hash` 一律丢弃，于是「带域名的目标」即便
 * 侥幸通过也退化成站内相对路径。
 */

/** 站内基址：`.invalid` 是 RFC 2606 保留的不可解析 TLD（不会真被访问）。 */
const INTERNAL_BASE = 'http://corum.invalid'

/** 回跳目标的长度上限（超过的一律当非法：正常路径不会这么长）。 */
export const NEXT_PATH_MAX_LENGTH = 512

/** device 批准页的路径集合（`verificationUri` 与路由共用）。 */
export const DEVICE_WEB_PATHS = {
  /** 批准页（`GET` 输码 / 展示待批票；A‑m 的 `verificationUri`）。 */
  approve: '/device',
  /** 批准/拒绝的**表单提交目标**（`POST`，WebSession + CSRF；A‑o 的 action）。 */
  decisionSubmit: '/device/approve',
  /** 批准/拒绝后的确认页（`GET`，`?state=approved|denied`）。 */
  done: '/device/done',
} as const

/** 输码 / 完整 URI 里的 query 参数名（RFC 8628 的 `user_code`）。 */
export const USER_CODE_QUERY_PARAM = 'user_code'

/**
 * 登录页的「登录后回到哪」参数名（query 与表单 hidden 字段同名）。
 *
 * 与 `LOGIN_NOTICE_PARAM` 同一族：登录页只认这两个 query 键，其它一律忽略。
 */
export const NEXT_QUERY_PARAM = 'next'

/** 确认页的 `state` 参数名与其取值（只认这两个，其它值按「未完成」处理）。 */
export const DEVICE_STATE_QUERY_PARAM = 'state'
export const DEVICE_STATES = {
  approved: 'approved',
  denied: 'denied',
} as const

/** 表单字段名（与 `src/http/csrf.ts` 的 `CSRF_FIELD_NAME` 不同名，避免混淆）。 */
export const USER_CODE_FIELD = 'user_code'
export const DECISION_FIELD = 'decision'

/**
 * 校验并规范化「登录后要回到哪」。
 *
 * `null` 表示**没有合法的目标**（调用方回落到默认落地页），不会抛错：一个坏 `next`
 * 是攻击者的输入，不是服务端的不变量违反。
 */
export function safeNextPath(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  const value = raw.trim()
  if (value === '' || value.length > NEXT_PATH_MAX_LENGTH) return null
  // 必须是站内绝对路径：`//evil.com` 与 `/\/evil.com` 形态在这里就被排除
  if (!value.startsWith('/') || value.startsWith('//')) return null

  let parsed: URL
  try {
    parsed = new URL(value, INTERNAL_BASE)
  } catch {
    return null
  }
  // 唯一判据：解析后没有跑到别的主机上（覆盖 `javascript:` / 绝对 URL / 反斜杠归一）
  if (parsed.origin !== INTERNAL_BASE) return null
  // 只交出 path + query：丢掉 origin / hash，杜绝「带域名的目标」二次拼进 Location
  const path = `${parsed.pathname}${parsed.search}`
  if (path === '' || !path.startsWith('/') || path.startsWith('//')) return null
  return path
}