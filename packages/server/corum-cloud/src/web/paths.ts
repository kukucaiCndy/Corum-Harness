import { AUTH_WEB_PATHS } from '../domains/auth/templates.js'

/**
 * 网页面的路径约定（**唯一来源**：邮件里的链接与网页路由必须逐字一致）。
 *
 * 为什么不让 `src/web/**` 自己写一份字面量：`AUTH_WEB_PATHS`
 * （`src/domains/auth/templates.ts`）已经是邮件正文里链接的生产者，它文件头写着
 * 「网页面的路径约定（WEB‑1 的路由与这里必须一致；集中一处避免两处各写一份）」。
 * 两处各写一份的形态**不会报错**，只会让「点了邮件链接 404」在联调时才现形 ——
 * 所以这里 `import` 它，而不是抄它。
 *
 * ## 与架构文档的一处路径分歧（如实登记，不是笔误）
 *
 * `reference/architecture.md` §4.4 与 `steps/step-02-auth-profile-web.md` 写的是
 * `/reset?token=`，而已提交的邮件模板（`AUTH_WEB_PATHS.passwordReset`）生成的是
 * `/reset-password?token=`。**判据以邮件实际发出的链接为准**（用户点的就是它），
 * 因此主路径 = `AUTH_WEB_PATHS.passwordReset`；`/reset` 作为**同一处理器的别名**保留，
 * 让文档路径、外部手工链接也照样可用。两条路径共用一份渲染与一份校验，不存在第二套实现。
 */
export const WEB_PATHS = {
  /** 登录页（`GET`/`POST`）。 */
  login: AUTH_WEB_PATHS.login,
  /** 注册页（`GET`/`POST`）。 */
  register: AUTH_WEB_PATHS.register,
  /** 邮箱验证落地页（`GET`，token 在 query）——邮件链接指向它。 */
  verifyEmail: AUTH_WEB_PATHS.emailVerify,
  /** 找回密码页（`GET`/`POST`，**请求发信**）。 */
  forgot: '/forgot',
  /** 重置密码页（`GET`/`POST`）——邮件链接指向它（主路径）。 */
  resetPassword: AUTH_WEB_PATHS.passwordReset,
  /** 重置密码页的文档路径别名（architecture §4.4 / step-02 的写法）。 */
  resetPasswordAlias: '/reset',
  /** 已登录落地页（`GET`，只接受 WebSession）。 */
  account: '/account',
  /** 登出（`POST`，WebSession + CSRF）。 */
  logout: '/logout',
  /** 服务条款。 */
  terms: '/terms',
  /** 隐私政策。 */
  privacy: '/privacy',
  /** 错误页（`GET /error/:code`）。 */
  error: '/error',
  /** 站点根：匿名 ⇒ 跳登录页，已登录 ⇒ 跳落地页。 */
  root: '/',
} as const

/** 登录成功后跳转的目标（WEB‑1：`303 /account`）。 */
export const AFTER_LOGIN_PATH: string = WEB_PATHS.account

/** 登录页提示参数名（模板据此选一条**固定文案**；query 的值不参与回显）。 */
export const LOGIN_NOTICE_PARAM = 'notice'

/** `notice` 参数的取值枚举（只认这几个，其它值静默忽略 —— 不把 query 回显成文案）。 */
export const LOGIN_NOTICES = {
  reset: 'reset',
  logout: 'logout',
} as const

/** 重置成功后的跳转目标（`303 /login?notice=reset`，登录页显示「密码已重置」）。 */
export const AFTER_RESET_PATH: string = `${WEB_PATHS.login}?${LOGIN_NOTICE_PARAM}=${LOGIN_NOTICES.reset}`

/** 登出后的跳转目标（`303 /login?notice=logout`）。 */
export const AFTER_LOGOUT_PATH: string = `${WEB_PATHS.login}?${LOGIN_NOTICE_PARAM}=${LOGIN_NOTICES.logout}`