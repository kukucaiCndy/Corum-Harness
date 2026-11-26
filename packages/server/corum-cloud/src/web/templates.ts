/**
 * 网页面模板（WEB‑1，D‑1 的「服务端模板、无前端构建链」口径）。
 *
 * ## 为什么是「模板函数」而不是模板引擎
 *
 * P0 的页面只有十来个、表单只有五个字段级别，引入 EJS/Nunjucks/Handlebars 会换来：
 * 一个新依赖 + 一套「哪些变量默认转义、哪些要用 `-` / `| safe` 关掉」的方言 + 一份
 * 与 `pnpm` 锁文件同步的构建面。这里直接用标签模板 `html`：**插值默认转义**，
 * 唯一能跳过转义的值是 `html` 自己产出的 `Page`（嵌套片段），而 `Page` 的构造权
 * 属于本模块（`Page` 上挂着模块私有的 unique symbol，外部**无法**伪造一个「已转义」的值）。
 * 于是「模板变量一律转义」不是一条纪律，而是类型系统里的**唯一路径**：
 * 没有任何 `raw()` / `safe()` / `unescaped()` 出口可供后人偷懒（WEB‑1⑦）。
 *
 * 属性上下文同样安全：`escapeHtml` 连 `"` 与 `'` 一起转义，且本文件的**所有**属性
 * 都用双引号包裹（`value="${…}"`）——不存在无引号属性的歧义形态。
 *
 * ## 页面清单（WEB‑1① 的「7 类」）
 *
 * 1. 登录 `GET/POST /login`
 * 2. 注册 `GET/POST /register`
 * 3. 邮箱验证落地 `GET /verify-email?token=`
 * 4. 找回密码 `GET/POST /forgot`
 * 5. 重置密码 `GET/POST /reset-password`（别名 `/reset`）
 * 6. 错误页 `GET /error/:code`（未知 code 也 200，不 500 —— WEB‑1⑥）
 * 7. 条款 / 隐私 `GET /terms`、`GET /privacy`（WEB‑1⑤：四节 / 五节实质内容）
 *
 * 另加两页（同一批交付，非新增能力面）：
 *  · 已登录落地页 `GET /account`（WEB‑1 的「落地页」判据：真实显示当前 actor/email）；
 *  · 通用提示页（注册后「验证信已发出」、找回后「若邮箱存在已发出」）。
 *
 * ## 没有的东西（写清楚，免得后人以为是缺口）
 *
 * · **零 `<script>`**、零内联事件处理、零外部字体/图标资源 —— 页面在
 *   `Content-Security-Policy: default-src 'self'; style-src 'self' 'unsafe-inline'`
 *   下也能完整工作（CSP 头本身属 SEC‑3，不在本文件）。
 * · **零第三方登录入口**（E‑2：P0 只有邮箱密码 + device-code）。
 */

import { WEB_PATHS } from './paths.js'

/** 已转义片段的构造凭据（模块私有 unique symbol ⇒ 外部构造不出 `Page`）。 */
const ESCAPED: unique symbol = Symbol('corum.web.escaping')

/** 一段**已经转义**的 HTML（只能由 `html` 产出）。 */
export interface Page {
  readonly [ESCAPED]: true
  readonly html: string
}

function isPage(value: unknown): value is Page {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { readonly [ESCAPED]?: unknown })[ESCAPED] === true
  )
}

/**
 * HTML 转义（**文本与属性共用同一个函数**，没有第二套「属性转义」可供漏用）。
 *
 * 覆盖 OWASP 推荐的最小集：`& < > " '`。额外转义反引号：老 IE 认无引号属性里的
 * 反引号作分隔符，转掉它没有代价。`=` 与 `/` 不转 —— 本文件的属性一律带双引号，
 * 而 `&` 已转义，故不存在属性断开的形态。
 *
 * `null` / `undefined` 渲染成空串（不写 "null" 到页面上）；其它类型先 `String()`。
 */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return ''
  const text = typeof value === 'string' ? value : String(value)
  let out = ''
  for (const char of text) {
    switch (char) {
      case '&':
        out += '&amp;'
        break
      case '<':
        out += '&lt;'
        break
      case '>':
        out += '&gt;'
        break
      case '"':
        out += '&quot;'
        break
      case "'":
        out += '&#39;'
        break
      case '`':
        out += '&#96;'
        break
      default:
        out += char
    }
  }
  return out
}

/** 插值 → 字符串：`Page` 原样（已是 HTML）、数组逐项、其余一律转义。 */
function interpolate(value: unknown): string {
  if (isPage(value)) return value.html
  if (Array.isArray(value)) return value.map(interpolate).join('')
  return escapeHtml(value)
}

/**
 * 标签模板：**所有插值自动转义**，只有 `Page`（本模块产出的片段）原样拼接。
 *
 * ```ts
 * const page = html`<p>${userBio}</p>`   // userBio 里的 <script> 变成 &lt;script&gt;
 * html`<div>${page}</div>`               // 嵌套片段不二次转义
 * ```
 */
export function html(strings: TemplateStringsArray, ...values: readonly unknown[]): Page {
  let out = strings[0] ?? ''
  for (let index = 0; index < values.length; index += 1) {
    out += interpolate(values[index])
    out += strings[index + 1] ?? ''
  }
  return { [ESCAPED]: true, html: out }
}

/** 拼成完整响应体（`Page` ⇒ 带 doctype 的 HTML 文本）。**唯一的出站口**。 */
export function markup(page: Page): string {
  return `<!doctype html>\n${page.html}`
}

// ─────────────────────────────────────────────────────────────────────────────
// 文档骨架
// ─────────────────────────────────────────────────────────────────────────────

/** 顶栏里显示的身份（匿名 ⇒ `null`）。 */
export interface NavActor {
  readonly email: string
  readonly displayName: string
}

export interface LayoutInput {
  readonly title: string
  readonly body: Page
  /** 当前 actor（匿名 ⇒ `null`）。 */
  readonly actor: NavActor | null
  /** 顶栏登出表单要用的双提交令牌（匿名时用不到，但传进来无害）。 */
  readonly csrfToken: string
}

/**
 * 页面骨架：顶栏（身份 / 登录注册入口 / 登出表单）+ 正文 + 页脚。
 *
 * 样式内联在 `<style>` 里（D‑1：无前端构建链、无外部 CSS 请求）。**没有**任何 JS：
 * 表单都是原生 POST + 服务端 303 跳转，浏览器禁用 JS 也完全可用。
 *
 * **已导出**（Step 3 AUTH‑7 起）：device 批准页（`src/web/device/pages.ts`）必须与登录/注册页
 * 共用同一份顶栏、同一份内联样式与同一份页脚 —— 复制一份骨架会让「改顶栏改到一半」
 * 变成两个不同外观的站点。它仍是**唯一**的骨架实现。
 */
export function layout(input: LayoutInput): Page {
  const { actor } = input
  const nav =
    actor === null
      ? html`<a class="nav-link" href="${WEB_LOGIN}">登录</a>
          <a class="nav-link" href="${WEB_REGISTER}">注册</a>`
      : html`<span class="who" title="当前登录账号">${actor.email}</span>
          <form class="inline" method="post" action="${WEB_LOGOUT}">
            <input type="hidden" name="${CSRF_FIELD_NAME}" value="${input.csrfToken}" />
            <button class="nav-link ghost" type="submit">登出</button>
          </form>`
  return html`<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="referrer" content="same-origin" />
    <title>${input.title} · corum 云端</title>
    <style>
      :root {
        --ink: #14161a;
        --muted: #5d6470;
        --line: #e3e6ec;
        --bg: #fbfbfd;
        --card: #ffffff;
        --accent: #2b5cff;
        --danger: #b42318;
        --ok: #067647;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        background: var(--bg);
        color: var(--ink);
        font: 15px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
          "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      }
      a { color: var(--accent); text-decoration: none; }
      a:hover { text-decoration: underline; }
      .bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        padding: 14px 24px;
        border-bottom: 1px solid var(--line);
        background: var(--card);
      }
      .brand { font-weight: 650; letter-spacing: .2px; color: var(--ink); }
      .brand span { color: var(--muted); font-weight: 400; }
      nav { display: flex; align-items: center; gap: 14px; }
      .nav-link {
        font-size: 14px;
        border: 0;
        background: none;
        color: var(--accent);
        cursor: pointer;
        font-family: inherit;
      }
      .nav-link.ghost { color: var(--muted); }
      .who { font-size: 13px; color: var(--muted); }
      .inline { display: inline; margin: 0; }
      main { max-width: 760px; margin: 0 auto; padding: 40px 24px 64px; }
      .card {
        background: var(--card);
        border: 1px solid var(--line);
        border-radius: 14px;
        padding: 28px;
      }
      h1 { font-size: 24px; line-height: 1.35; margin: 0 0 6px; }
      h2 { font-size: 17px; margin: 28px 0 8px; }
      h2:first-of-type { margin-top: 4px; }
      p.lede { margin: 0 0 22px; color: var(--muted); }
      ul { padding-left: 20px; }
      li { margin: 4px 0; }
      label { display: block; font-size: 13px; color: var(--muted); margin: 16px 0 6px; }
      input[type="email"],
      input[type="password"],
      input[type="text"] {
        width: 100%;
        padding: 10px 12px;
        font: inherit;
        color: inherit;
        background: #fff;
        border: 1px solid var(--line);
        border-radius: 9px;
      }
      input:focus { outline: 2px solid rgba(43, 92, 255, .35); outline-offset: 1px; }
      button.primary {
        margin-top: 22px;
        width: 100%;
        padding: 11px 16px;
        font: inherit;
        font-weight: 600;
        color: #fff;
        background: var(--accent);
        border: 0;
        border-radius: 10px;
        cursor: pointer;
      }
      .banner {
        margin: 0 0 18px;
        padding: 11px 14px;
        border-radius: 10px;
        font-size: 14px;
      }
      .banner.error { color: var(--danger); background: #fef3f2; border: 1px solid #fecdca; }
      .banner.ok { color: var(--ok); background: #edfbf3; border: 1px solid #abefc6; }
      .banner.info { color: var(--muted); background: #f4f6fb; border: 1px solid var(--line); }
      .links { margin-top: 22px; font-size: 14px; color: var(--muted); }
      .links a { margin-right: 14px; }
      dl.meta { display: grid; grid-template-columns: 132px 1fr; gap: 8px 16px; margin: 0; }
      dl.meta dt { color: var(--muted); font-size: 13px; }
      dl.meta dd { margin: 0; }
      code { font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
      footer {
        max-width: 760px;
        margin: 0 auto;
        padding: 0 24px 40px;
        font-size: 13px;
        color: var(--muted);
      }
      footer a { color: var(--muted); text-decoration: underline; }
    </style>
  </head>
  <body>
    <header class="bar">
      <a class="brand" href="${WEB_ACCOUNT}">corum <span>· 云端账户</span></a>
      <nav>${nav}</nav>
    </header>
    <main>${input.body}</main>
    <footer>
      corum 云端 · <a href="${WEB_TERMS}">服务条款</a> · <a href="${WEB_PRIVACY}">隐私政策</a>
    </footer>
  </body>
</html>`
}

// 路径常量在模板里复用（与路由共用同一份，见 `src/web/paths.ts`）。
const WEB_LOGIN = WEB_PATHS.login
const WEB_REGISTER = WEB_PATHS.register
const WEB_FORGOT = WEB_PATHS.forgot
const WEB_RESET = WEB_PATHS.resetPassword
const WEB_ACCOUNT = WEB_PATHS.account
const WEB_LOGOUT = WEB_PATHS.logout
const WEB_TERMS = WEB_PATHS.terms
const WEB_PRIVACY = WEB_PATHS.privacy

/** 表单 hidden 字段名（与 `src/http/csrf.ts` 的 `CSRF_FIELD_NAME` 逐字一致）。 */
const CSRF_FIELD_NAME = '_csrf'

/** 双提交令牌的 hidden 字段（**每个表单都必须有**；缺了 POST 一律 403）。 */
function csrfField(csrfToken: string): Page {
  return html`<input type="hidden" name="${CSRF_FIELD_NAME}" value="${csrfToken}" />`
}

function banner(tone: 'error' | 'ok' | 'info', message: string | undefined): Page {
  if (message === undefined || message === '') return html``
  return html`<p class="banner ${tone}" role="${tone === 'error' ? 'alert' : 'status'}">${message}</p>`
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. 登录
// ─────────────────────────────────────────────────────────────────────────────

export interface LoginPageInput {
  readonly csrfToken: string
  readonly actor: NavActor | null
  /** 回填的邮箱（上一轮提交值；**转义后**回填）。 */
  readonly email?: string | undefined
  /** 统一的失败文案（**不区分**邮箱不存在 / 口令错 / 账号状态，见 routes 的注释）。 */
  readonly error?: string | undefined
  /** 成功事件的固定提示（重置成功 / 已登出）。 */
  readonly notice?: string | undefined
  /**
   * 登录成功后的回跳目标（**已由 `safeNextPath()` 校验过的站内绝对路径**，见
   * `src/web/device/paths.ts`）。
   *
   * 为什么模板要参与：回跳目标必须**跨过这次 POST** 才能生效，而本服务不用服务端会话
   * 之外的临时存储 ⇒ 它只能作为 hidden 字段随表单回来。传进来的值必须是校验后的结果，
   * 模板只负责转义输出（`html` 自动转义，`//evil.com` 这类值即便漏过也不会变成 `href`）。
   */
  readonly next?: string | undefined
}

export function loginPage(input: LoginPageInput): Page {
  const body = html`<section class="card">
    <h1>登录 corum 云端</h1>
    <p class="lede">用邮箱与密码登录。注册后需先点击验证邮件里的链接，账号才可登录。</p>
    ${banner('ok', input.notice)} ${banner('error', input.error)}
    <form method="post" action="${WEB_LOGIN}">
      ${csrfField(input.csrfToken)}
      ${input.next === undefined ? html`` : html`<input type="hidden" name="next" value="${input.next}" />`}
      <label for="email">邮箱</label>
      <input id="email" type="email" name="email" autocomplete="username" required
        value="${input.email ?? ''}" />
      <label for="password">密码</label>
      <input id="password" type="password" name="password" autocomplete="current-password"
        required minlength="8" />
      <button class="primary" type="submit">登录</button>
    </form>
    <p class="links">
      <a href="${WEB_FORGOT}">忘记密码</a>
      <a href="${WEB_REGISTER}">还没有账号？注册</a>
    </p>
  </section>`
  return layout({ title: '登录', body, actor: input.actor, csrfToken: input.csrfToken })
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. 注册
// ─────────────────────────────────────────────────────────────────────────────

export interface RegisterPageInput {
  readonly csrfToken: string
  readonly actor: NavActor | null
  readonly email?: string | undefined
  readonly displayName?: string | undefined
  readonly error?: string | undefined
}

export function registerPage(input: RegisterPageInput): Page {
  const body = html`<section class="card">
    <h1>注册 corum 账号</h1>
    <p class="lede">一个邮箱一个账号。注册后我们会发一封验证邮件，点开链接即可激活。</p>
    ${banner('error', input.error)}
    <form method="post" action="${WEB_REGISTER}">
      ${csrfField(input.csrfToken)}
      <label for="email">邮箱</label>
      <input id="email" type="email" name="email" autocomplete="username" required
        value="${input.email ?? ''}" />
      <label for="password">密码（至少 8 位）</label>
      <input id="password" type="password" name="password" autocomplete="new-password"
        required minlength="8" />
      <label for="displayName">显示名（可选）</label>
      <input id="displayName" type="text" name="displayName" autocomplete="nickname"
        value="${input.displayName ?? ''}" />
      <button class="primary" type="submit">注册</button>
    </form>
    <p class="links"><a href="${WEB_LOGIN}">已有账号？登录</a></p>
  </section>`
  return layout({ title: '注册', body, actor: input.actor, csrfToken: input.csrfToken })
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. 找回密码
// ─────────────────────────────────────────────────────────────────────────────

export interface ForgotPageInput {
  readonly csrfToken: string
  readonly actor: NavActor | null
  readonly email?: string | undefined
  readonly error?: string | undefined
}

export function forgotPage(input: ForgotPageInput): Page {
  const body = html`<section class="card">
    <h1>找回密码</h1>
    <p class="lede">填写注册邮箱，我们会发一封重置邮件（30 分钟内有效）。</p>
    ${banner('error', input.error)}
    <form method="post" action="${WEB_FORGOT}">
      ${csrfField(input.csrfToken)}
      <label for="email">邮箱</label>
      <input id="email" type="email" name="email" autocomplete="username" required
        value="${input.email ?? ''}" />
      <button class="primary" type="submit">发送重置邮件</button>
    </form>
    <p class="links"><a href="${WEB_LOGIN}">返回登录</a></p>
  </section>`
  return layout({ title: '找回密码', body, actor: input.actor, csrfToken: input.csrfToken })
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. 重置密码
// ─────────────────────────────────────────────────────────────────────────────

export interface ResetPageInput {
  readonly csrfToken: string
  readonly actor: NavActor | null
  /** 邮件链接里的 token（放进 hidden 字段，**转义后**）。 */
  readonly token: string
  readonly error?: string | undefined
}

export function resetPasswordPage(input: ResetPageInput): Page {
  const body = html`<section class="card">
    <h1>设置新密码</h1>
    <p class="lede">设置成功后，所有设备上的登录都会失效，请用新密码重新登录。</p>
    ${banner('error', input.error)}
    <form method="post" action="${WEB_RESET}">
      ${csrfField(input.csrfToken)}
      <input type="hidden" name="token" value="${input.token}" />
      <label for="newPassword">新密码（至少 8 位）</label>
      <input id="newPassword" type="password" name="newPassword" autocomplete="new-password"
        required minlength="8" />
      <button class="primary" type="submit">保存新密码</button>
    </form>
    <p class="links"><a href="${WEB_LOGIN}">返回登录</a></p>
  </section>`
  return layout({ title: '设置新密码', body, actor: input.actor, csrfToken: input.csrfToken })
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. 邮箱验证落地 / 通用提示页
// ─────────────────────────────────────────────────────────────────────────────

export interface NoticeLink {
  readonly href: string
  readonly label: string
}

export interface NoticePageInput {
  readonly csrfToken: string
  readonly actor: NavActor | null
  readonly title: string
  readonly heading: string
  readonly message: string
  readonly tone: 'ok' | 'info' | 'error'
  readonly links?: readonly NoticeLink[]
}

/** 通用提示页：一屏一句话 + 一组出口链接（验证成功、注册后请查收邮件、找回后同样形状）。 */
export function noticePage(input: NoticePageInput): Page {
  const links =
    input.links === undefined || input.links.length === 0
      ? html``
      : html`<p class="links">
          ${input.links.map((link) => html`<a href="${link.href}">${link.label}</a>`)}
        </p>`
  const body = html`<section class="card">
    <h1>${input.heading}</h1>
    ${banner(input.tone === 'ok' ? 'ok' : input.tone === 'error' ? 'error' : 'info', input.message)}
    ${links}
  </section>`
  return layout({ title: input.title, body, actor: input.actor, csrfToken: input.csrfToken })
}

// ─────────────────────────────────────────────────────────────────────────────
// 已登录落地页
// ─────────────────────────────────────────────────────────────────────────────

export interface AccountPageInput {
  readonly csrfToken: string
  readonly actor: NavActor
  readonly email: string
  readonly displayName: string
  readonly role: string
  readonly emailVerified: boolean
  /** 已格式化的创建时间（ISO 或本地化字符串，按原值转义输出）。 */
  readonly createdAt: string
}

export function accountPage(input: AccountPageInput): Page {
  const body = html`<section class="card">
    <h1>你好，${input.displayName}</h1>
    <p class="lede">这是你的 corum 云端账号。桌面客户端与插件市场的登录都走这同一个账号。</p>
    <dl class="meta">
      <dt>邮箱</dt>
      <dd>${input.email}</dd>
      <dt>显示名</dt>
      <dd>${input.displayName}</dd>
      <dt>邮箱验证</dt>
      <dd>${input.emailVerified ? '已验证' : '未验证'}</dd>
      <dt>角色</dt>
      <dd>${input.role}</dd>
      <dt>注册时间</dt>
      <dd>${input.createdAt}</dd>
    </dl>
    <p class="links">
      <a href="${WEB_TERMS}">服务条款</a>
      <a href="${WEB_PRIVACY}">隐私政策</a>
    </p>
  </section>`
  return layout({ title: '我的账号', body, actor: input.actor, csrfToken: input.csrfToken })
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. 错误页
// ─────────────────────────────────────────────────────────────────────────────

/** 已知错误码 → 页面文案（**固定表**：页面上不回显任何内部细节或入参）。 */
const ERROR_COPY: Readonly<
  Record<string, { readonly heading: string; readonly message: string } | undefined>
> = {
  csrf_failed: {
    heading: '表单已过期',
    message: '这个表单的安全校验没有通过（可能页面开了太久，或来自其它站点的提交）。请回到表单页面刷新后重新提交。',
  },
  unauthorized: { heading: '需要登录', message: '当前操作需要先登录。请登录后重试。' },
  forbidden: { heading: '无权访问', message: '这个操作不属于当前账号的权限范围。' },
  not_found: { heading: '页面不存在', message: '链接可能已经失效，或者地址写错了。' },
  verification_invalid: { heading: '验证链接无效', message: '这个验证链接无法识别，请重新注册或从最新一封邮件里点开。' },
  verification_used: { heading: '验证链接已使用', message: '这个验证链接此前已经用过一次。请直接登录；若需重发验证信，请登录后按提示操作。' },
  verification_expired: { heading: '验证链接已过期', message: '验证链接的有效期是 24 小时。请重新注册以获取新链接。' },
  password_reset_invalid: { heading: '重置链接无效', message: '这个重置链接无法识别，请重新申请找回密码。' },
  password_reset_used: { heading: '重置链接已使用', message: '这个重置链接此前已经用过一次，请直接登录或重新申请。' },
  password_reset_expired: { heading: '重置链接已过期', message: '重置链接的有效期是 30 分钟，请重新申请找回密码。' },
  rate_limited: { heading: '请求过于频繁', message: '操作太频繁了，请稍后再试。' },
  internal_error: { heading: '服务暂时不可用', message: '服务器出了点问题，请稍后重试。' },
}

const GENERIC_ERROR = {
  heading: '出错了',
  message: '这个请求没有完成。请返回上一页重试；若持续失败，请联系我们。',
} as const

/** 已知错误码 ⇒ 页面本身的 HTTP 状态码（未知 code ⇒ `200`，见 `errorStatusFor`）。 */
const ERROR_STATUS: Readonly<Record<string, number | undefined>> = {
  csrf_failed: 403,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  verification_invalid: 400,
  verification_used: 410,
  verification_expired: 410,
  password_reset_invalid: 400,
  password_reset_used: 410,
  password_reset_expired: 410,
  rate_limited: 429,
  internal_error: 500,
}

/**
 * `GET /error/:code` 的状态码。
 *
 * **未知 code ⇒ `200`**（WEB‑1⑥）：这一条刻意不「猜一个 404」。判据是「未知错误码不得把
 * 页面打成 500」；而 200 的语义是「这一页本身渲染成功了，`code` 只是**内容**」——
 * 页面正文照常展示错误码与通用文案，用户能报障、也能点回登录页。
 * 已知码则尽量还原它对应的状态（`/error/csrf_failed` ⇒ 403），便于运维/监控按 URL 分流。
 */
export function errorStatusFor(code: string): number {
  const known = ERROR_STATUS[code]
  return typeof known === 'number' ? known : 200
}

/** 错误码对应的页面文案（未知 code ⇒ 通用文案，**绝不 500**，WEB‑1⑥）。 */
export function errorCopyFor(code: string): { heading: string; message: string } {
  const known = ERROR_COPY[code]
  return known ?? { ...GENERIC_ERROR }
}

export interface ErrorPageInput {
  readonly csrfToken: string
  readonly actor: NavActor | null
  /** 展示用的错误码（未知也照原样转义显示，便于用户报障）。 */
  readonly code: string
  readonly heading: string
  readonly message: string
  /** 详情/兜底说明（例如统一信封里的 message）。可选，转义输出。 */
  readonly detail?: string | undefined
}

export function errorPage(input: ErrorPageInput): Page {
  const detail =
    input.detail === undefined || input.detail === ''
      ? html``
      : html`<p class="lede">${input.detail}</p>`
  const body = html`<section class="card">
    <h1>${input.heading}</h1>
    <p class="lede">${input.message}</p>
    ${detail}
    <dl class="meta">
      <dt>错误码</dt>
      <dd><code>${input.code}</code></dd>
    </dl>
    <p class="links">
      <a href="${WEB_LOGIN}">去登录</a>
      <a href="${WEB_ACCOUNT}">我的账号</a>
    </p>
  </section>`
  return layout({ title: input.heading, body, actor: input.actor, csrfToken: input.csrfToken })
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. 服务条款 / 隐私政策（WEB‑1⑤：条款四节 + 隐私五节，实质内容非占位）
// ─────────────────────────────────────────────────────────────────────────────

export function termsPage(input: { csrfToken: string; actor: NavActor | null }): Page {
  const body = html`<section class="card">
    <h1>corum 云端服务条款</h1>
    <p class="lede">适用于 corum 云端提供的账号、插件市场与插件发布审核服务。使用即表示接受本条款。</p>

    <h2>一、服务内容</h2>
    <ul>
      <li>corum 云端提供：账号注册与登录、插件市场检索与下载、插件上传与审核、开发者资料页。</li>
      <li>插件在用户自己的机器上运行，云端<strong>不</strong>向客户端下发或执行任何插件代码；云端只负责分发与审核。</li>
      <li>服务按现状提供，我们可能新增、调整或停止某项功能；对影响已发布插件的行为，会尽量提前通知。</li>
      <li>桌面客户端与云端账号体系相互独立于第三方登录：本服务不提供任何第三方平台账号的登录入口。</li>
    </ul>

    <h2>二、账户与数据</h2>
    <ul>
      <li>一个邮箱对应一个账号。请使用你能长期接收邮件的邮箱，注册后需通过验证邮件激活。</li>
      <li>密码以 argon2id 加盐哈希保存，云端<strong>不保存</strong>明文密码，也无法为你找回原密码（只能重置）。</li>
      <li>登录凭据（浏览器会话 cookie、桌面端令牌）仅限本人使用，不得转让、出售或与他人共用账号。</li>
      <li>发现账号异常（收到非本人操作的验证信、设备列表出现陌生设备）应立即重置密码，重置会吊销全部设备的登录。</li>
      <li>你可以随时申请注销账号；注销有 14 天冷静期，期内可撤销，到期后按隐私政策第四节处理。</li>
    </ul>

    <h2>三、插件上传与审核</h2>
    <ul>
      <li>上传者须保证对上传内容拥有分发权利，且插件不包含恶意代码、后门、凭据窃取、静默上传用户数据等行为。</li>
      <li>每个版本都必须通过机器门禁与人工审核后才能上架；审核目标响应时间为 48 小时，<strong>超时不自动通过</strong>。</li>
      <li>被拒绝的版本会给出拒因，修改后可重新提交；已上架版本可被下架（yank），下架后检索与下载立即不可见。</li>
      <li>禁止上传侵犯他人知识产权、违反法律法规或公序良俗的内容。违规内容可被直接下架，账号可被封禁。</li>
      <li>插件名称不得占用官方保留名（含官方 scope 与官方包名），以免冒充官方分发。</li>
    </ul>

    <h2>四、免责与终止</h2>
    <ul>
      <li>插件由第三方作者提供。你应自行判断其安全性；安装与使用插件的风险由你承担。</li>
      <li>在法律规定允许的范围内，我们不对因使用或无法使用服务造成的间接损失、数据损失承担责任。</li>
      <li>违反本条款的账号可被封禁；封禁后该账号名下已上架的插件版本会一并下架。</li>
      <li>我们可以因合规、安全或运营原因终止全部或部分服务；终止前会给出合理通知，并保留导出必要数据的时间窗口。</li>
    </ul>
  </section>`
  return layout({ title: '服务条款', body, actor: input.actor, csrfToken: input.csrfToken })
}

export function privacyPage(input: { csrfToken: string; actor: NavActor | null }): Page {
  const body = html`<section class="card">
    <h1>corum 云端隐私政策</h1>
    <p class="lede">说明我们收集哪些数据、为什么收集、保留多久，以及你如何删除它们。</p>

    <h2>一、我们收集哪些数据</h2>
    <ul>
      <li><strong>邮箱（email）</strong>：账号标识，用于登录、验证、找回密码与必要的审核结果通知。</li>
      <li><strong>密码哈希</strong>：argon2id 加盐哈希（m=64MiB, t=3, p=1）。云端不存储、也不传输明文密码。</li>
      <li><strong>来源 IP 的哈希（ip_hash）</strong>：以带密钥的 HMAC 计算后入库，用于登录失败审计、防滥用与限流。<strong>不保存明文 IP</strong>。</li>
      <li><strong>下载与安装明细（download_events）</strong>：插件名、版本、结果与安装标识，用于下载统计与安全排查。</li>
      <li><strong>发布与审核记录</strong>：你上传的插件包、清单、README、图标与审核结论。</li>
      <li><strong>账号审计流水（audit_logs）</strong>：登录失败、改密、重置、封禁等安全事件，只增不改。</li>
      <li><strong>两枚 cookie</strong>：登录会话（<code>corum_session</code>，HttpOnly、Secure、SameSite=Lax、12 小时滑动过期）与表单防伪令牌（<code>corum_csrf</code>，Secure、SameSite=Lax）。两枚都只在本域内使用，不含第三方追踪。</li>
      <li>本服务<strong>不</strong>接入第三方广告、统计或指纹脚本。</li>
    </ul>

    <h2>二、用途</h2>
    <ul>
      <li>账号认证、会话维持与会话安全（含异常登录识别）。</li>
      <li>防滥用：登录/注册/找回等接口的限流与失败审计。</li>
      <li>插件分发与审核决策（含审核结果与下架通知）。</li>
      <li>必要的合规留存与故障排查。</li>
      <li>我们<strong>不</strong>用上述数据做用户画像、个性化推荐或广告投放。</li>
    </ul>

    <h2>三、保留期</h2>
    <ul>
      <li><strong>注销冷静期 14 天</strong>：期间账号不可登录，可撤销注销。</li>
      <li><strong>审计流水 1 年（365 天）</strong>：安全事件需要可追溯的回看窗口。</li>
      <li><strong>下载明细 90 天</strong>：超期删除明细，只保留聚合统计（周下载量等）。</li>
      <li><strong>登录会话 12 小时</strong>：滑动过期，剩余不足 6 小时时自动续期；登出、改密、封禁会立即失效。</li>
      <li>验证邮件链接 24 小时有效，重置密码链接 30 分钟有效，均为一次性使用。</li>
    </ul>

    <h2>四、注销与匿名化</h2>
    <ul>
      <li>冷静期结束后，我们<strong>不物理删除</strong>账号行，而是做匿名化：邮箱重置为 <code>deleted-&lt;随机串&gt;@invalid</code>（腾出真实邮箱供重新注册）、显示名改为「已注销用户」、头像与简介清空、发布者名加后缀以释放原名、密码哈希清空。</li>
      <li>设备、刷新令牌、浏览器会话等登录凭据<strong>整行删除</strong>。</li>
      <li>你名下的插件全部下架，检索与下载均不可见；插件评论保留但作者显示为「已注销用户」。</li>
      <li>审计流水完整保留（不含可识别到你个人的邮箱、IP 明文），这是选择匿名化而非删行的原因：既不摧毁审计链，也不再指向具体的人。</li>
      <li>如需更早删除，可在冷静期内撤销注销后联系我们，按你的要求处理。</li>
    </ul>

    <h2>五、联系方式</h2>
    <ul>
      <li>数据与账号相关问题：<code>4561091@qq.com</code>。</li>
      <li>插件审核、下架申诉与侵权投诉：同上邮箱，请在标题注明「插件审核」或「侵权投诉」。</li>
      <li>我们会在收到请求后的合理期限内答复；涉及账号安全的请求可能需要你先完成邮箱验证。</li>
    </ul>
  </section>`
  return layout({ title: '隐私政策', body, actor: input.actor, csrfToken: input.csrfToken })
}