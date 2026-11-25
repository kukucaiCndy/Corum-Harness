/**
 * 邮件正文模板（**代码内文本**，AUTH‑2⑦）。
 *
 * 口径：
 *  - P0 不用任何服务商控制台模板（SES 控制台模板与送审随 Q‑2 重裁再做）⇒ 模板就是
 *    本文件的模板字符串，Mailhog 里能原样读到；
 *  - 链接指向 **config 侧 web base URL**（`webBaseUrl`，默认由 `HOST`/`PORT` 拼出），
 *    不写死域名 —— 内测走 hosts + HTTPS 时只改配置，不改代码；
 *  - 正文里同时给**可点击的完整链接**与一句「若非本人操作请忽略」——
 *    这是防钓鱼的最低文本要求（F‑3 的同族考虑：让用户能核对域名）。
 */

/** 网页面的路径约定（WEB‑1 的路由与这里必须一致；集中一处避免两处各写一份）。 */
export const AUTH_WEB_PATHS = {
  emailVerify: '/verify-email',
  passwordReset: '/reset-password',
  login: '/login',
  register: '/register',
} as const

/** token 在链接里的查询参数名（A‑b / A‑j 的入参名逐字一致）。 */
export const AUTH_TOKEN_QUERY_PARAM = 'token'

function joinUrl(baseUrl: string, path: string): string {
  const trimmed = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl
  return `${trimmed}${path}`
}

/** 邮箱验证链接（`<webBaseUrl>/verify-email?token=<token>`）。 */
export function buildEmailVerificationLink(baseUrl: string, token: string): string {
  const url = new URL(joinUrl(baseUrl, AUTH_WEB_PATHS.emailVerify))
  url.searchParams.set(AUTH_TOKEN_QUERY_PARAM, token)
  return url.toString()
}

/** 找回密码链接（`<webBaseUrl>/reset-password?token=<token>`）。 */
export function buildPasswordResetLink(baseUrl: string, token: string): string {
  const url = new URL(joinUrl(baseUrl, AUTH_WEB_PATHS.passwordReset))
  url.searchParams.set(AUTH_TOKEN_QUERY_PARAM, token)
  return url.toString()
}

/** 从链接里取回 token（用例与 e2e 脚本共用：证明「链接 → token」这一段没有二义）。 */
export function readTokenFromLink(link: string): string | null {
  try {
    const url = new URL(link)
    const token = url.searchParams.get(AUTH_TOKEN_QUERY_PARAM)
    return token === null || token === '' ? null : token
  } catch {
    return null
  }
}

export interface EmailVerificationTemplateInput {
  to: string
  link: string
  /** 有效期（小时，默认 24 —— AUTH‑2④）。 */
  ttlHours?: number
}

/** 验证邮箱的邮件（subject + text）。 */
export function emailVerificationMessage(input: EmailVerificationTemplateInput): {
  to: string
  subject: string
  text: string
} {
  const ttl = input.ttlHours ?? 24
  return {
    to: input.to,
    subject: '【corum】请验证你的邮箱地址',
    text: [
      '你好，',
      '',
      '这是一封来自 corum 的邮箱验证邮件。请在浏览器中打开下面的链接完成验证：',
      '',
      input.link,
      '',
      `链接 ${ttl} 小时内有效，且只能使用一次。`,
      '如果这不是你本人的操作，请忽略本邮件（你的邮箱不会被验证）。',
      '',
      '—— corum 团队',
    ].join('\n'),
  }
}

export interface PasswordResetTemplateInput {
  to: string
  link: string
  /** 有效期（分钟，默认 30 —— AUTH‑6③）。 */
  ttlMinutes?: number
}

/** 找回密码的邮件。 */
export function passwordResetMessage(input: PasswordResetTemplateInput): {
  to: string
  subject: string
  text: string
} {
  const ttl = input.ttlMinutes ?? 30
  return {
    to: input.to,
    subject: '【corum】重置你的账户密码',
    text: [
      '你好，',
      '',
      '我们收到了重置 corum 账户密码的请求。请在浏览器中打开下面的链接设置新密码：',
      '',
      input.link,
      '',
      `链接 ${ttl} 分钟内有效，且只能使用一次；重置成功后所有设备都需要重新登录。`,
      '如果这不是你本人的操作，请忽略本邮件，你的密码不会改变。',
      '',
      '—— corum 团队',
    ].join('\n'),
  }
}