import { CSRF_FIELD_NAME } from '../../http/csrf.js'
import { html, layout, type NavActor, type Page } from '../templates.js'
import { DECISION_FIELD, DEVICE_STATES, DEVICE_WEB_PATHS, USER_CODE_FIELD } from './paths.js'

/**
 * device 批准页的模板（AUTH‑7⑨ / A‑o；**五项信息**是 F‑3 的判据）。
 *
 * ## 与 `src/web/templates.ts` 的关系
 *
 * 骨架（顶栏 / `<style>` / 页脚）复用 `templates.ts` 的 `layout()`，HTML 片段一律用它的
 * `html` 标签模板 —— 插值**自动转义**，本文件没有任何 `raw()` 出口。设备名/平台是
 * **客户端自报**的值（`POST /auth/device/code` 的入参，最长 120 字符，无字符集限制），
 * 未经转义直接进页面就是自伤型存储 XSS：攻击者造一张票、把 `deviceName` 填成
 * `<script>…</script>`，然后诱导受害者打开批准页。转义在这里不是可选项。
 *
 * ## 五项信息（F‑3，逐项都能在页面上找到）
 *
 * 1. 设备名称（`device_codes.device_name`）
 * 2. 平台（`platform`）
 * 3. 发起时间（`created_at`，绝对时间 + 相对时间）
 * 4. IP 粗粒度归属（`coarseLocation`；无法判定时**明确写「未知地点」**，不隐藏该行）
 * 5. 固定警示文案（「仅批准你本人刚刚发起的请求…」）
 *
 * ## 没有 JS、没有外部资源
 *
 * 与 `templates.ts` 同一纪律：纯服务端表单 + `303` 跳转，禁用 JS 也能完成整个流程。
 * 唯一的「动态」是浏览器原生的 `<datalist>` 之外的自动大写提示（`autocapitalize`），
 * 它只是输入提示，不做校验（校验在服务端）。
 */

/** 输码表单页（`GET /device`，未带 `user_code`）。 */
export interface DeviceEntryPageInput {
  readonly csrfToken: string
  readonly actor: NavActor | null
  /** 回填的码（上一轮提交值；**转义后**回填）。 */
  readonly userCode?: string | undefined
  /** 页内错误提示（形状非法 / 码不存在且未进冷却时用它，比裸错误页好读）。 */
  readonly error?: string | undefined
}

export function deviceEntryPage(input: DeviceEntryPageInput): Page {
  const banner =
    input.error === undefined || input.error === ''
      ? html``
      : html`<p class="banner error" role="alert">${input.error}</p>`
  const body = html`<section class="card">
    <h1>批准设备登录</h1>
    <p class="lede">
      桌面客户端发起登录后，会显示一个形如 <code>XXXX-XXXX</code> 的验证码。把它填在下面，
      我们就会告诉你哪台设备、什么时候、从哪里在请求登录 —— 确认之后才点批准。
    </p>
    ${banner}
    <form method="get" action="${DEVICE_WEB_PATHS.approve}">
      <label for="user-code">验证码</label>
      <input
        id="user-code"
        type="text"
        name="${USER_CODE_FIELD}"
        value="${input.userCode ?? ''}"
        placeholder="XXXX-XXXX"
        autocomplete="off"
        autocapitalize="characters"
        spellcheck="false"
        maxlength="16"
        required
      />
      <button class="primary" type="submit">查看这台设备</button>
    </form>
    <p class="links">
      <a href="/account">我的账号</a>
    </p>
  </section>`
  return layout({
    title: '批准设备登录',
    body,
    actor: input.actor,
    csrfToken: input.csrfToken,
  })
}

/** 待批准票的展示数据（域层 `DeviceCodeApprovalView` 的展示投影，时间已格式化）。 */
export interface DeviceApprovalView {
  readonly userCode: string
  readonly deviceName: string
  readonly platform: string
  /** 发起时间（绝对 + 相对，例如 `2026-03-01 00:00 UTC（3 分钟前）`）。 */
  readonly createdAtText: string
  /** IP 粗粒度归属；无法判定时是「未知地点」（见 `COARSE_LOCATION_UNKNOWN`）。 */
  readonly coarseLocation: string
}

export interface DeviceApprovalPageInput {
  readonly csrfToken: string
  readonly actor: NavActor | null
  readonly view: DeviceApprovalView
}

/** F‑3 第 5 项：固定警示文案（**逐字**，用例与文档都按这一句断言）。 */
export const DEVICE_APPROVAL_WARNING =
  '仅批准你本人刚刚发起的请求。若你不认识这台设备，请点「拒绝」并立即修改密码。'

export function deviceApprovalPage(input: DeviceApprovalPageInput): Page {
  const { view } = input
  const body = html`<section class="card">
    <h1>确认这台设备</h1>
    <p class="lede">
      下面是这台设备的自报信息。只有当你本人刚刚在桌面客户端发起登录时才继续。
    </p>
    <dl class="meta">
      <dt>设备名称</dt>
      <dd>${view.deviceName}</dd>
      <dt>平台</dt>
      <dd>${view.platform}</dd>
      <dt>发起时间</dt>
      <dd>${view.createdAtText}</dd>
      <dt>IP 归属</dt>
      <dd>${view.coarseLocation}</dd>
    </dl>
    <p class="banner info" role="status">${DEVICE_APPROVAL_WARNING}</p>
    <form method="post" action="${DEVICE_WEB_PATHS.decisionSubmit}">
      <input type="hidden" name="${CSRF_FIELD_NAME}" value="${input.csrfToken}" />
      <input type="hidden" name="${USER_CODE_FIELD}" value="${view.userCode}" />
      <input type="hidden" name="${DECISION_FIELD}" value="approve" />
      <button class="primary" type="submit">批准这台设备</button>
    </form>
    <form method="post" action="${DEVICE_WEB_PATHS.decisionSubmit}">
      <input type="hidden" name="${CSRF_FIELD_NAME}" value="${input.csrfToken}" />
      <input type="hidden" name="${USER_CODE_FIELD}" value="${view.userCode}" />
      <input type="hidden" name="${DECISION_FIELD}" value="deny" />
      <button class="nav-link ghost" type="submit">拒绝这台设备（不会登录）</button>
    </form>
  </section>`
  return layout({
    title: '确认这台设备',
    body,
    actor: input.actor,
    csrfToken: input.csrfToken,
  })
}

/** 确认页（`GET /device/done?state=approved|denied`）。 */
export interface DeviceDecisionPageInput {
  readonly csrfToken: string
  readonly actor: NavActor | null
  readonly state: (typeof DEVICE_STATES)[keyof typeof DEVICE_STATES]
}

export function deviceDecisionPage(input: DeviceDecisionPageInput): Page {
  const approved = input.state === 'approved'
  const heading = approved ? '已批准这台设备' : '已拒绝这台设备'
  const message = approved
    ? '回到桌面客户端，登录会在几秒内自动完成（客户端正在轮询结果）。'
    : '桌面客户端上的这次登录不会完成。如果你不认识那台设备，建议立即修改密码：' +
      '对方可能已经拿到了你的验证码。'
  const body = html`<section class="card">
    <h1>${heading}</h1>
    <p class="banner ${approved ? 'ok' : 'info'}" role="status">${message}</p>
    <dl class="meta">
      <dt>下一步</dt>
      <dd>${approved ? '等待桌面客户端完成登录，或直接关闭这一页。' : '直接关闭这一页即可。'}</dd>
    </dl>
    <p class="links">
      <a href="${DEVICE_WEB_PATHS.approve}">再批准另一台设备</a>
      <a href="/account">我的账号</a>
    </p>
  </section>`
  return layout({ title: heading, body, actor: input.actor, csrfToken: input.csrfToken })
}

/**
 * 发起时间的展示形态：`2026-03-01 00:00 UTC（3 分钟前）`。
 *
 * 为什么给**两种**时间：绝对时间便于事后对账（用户报障时报得出），相对时间便于当下的
 * 判断（F‑3 的攻击场景里「刚发起」与「两小时前」是完全不同的决定）。两者都由调用方的
 * 可注入时钟算出，页面本身不调 `Date.now()`（否则用例无法固定时间）。
 */
export function formatDeviceCreatedAt(createdAt: Date, now: Date): string {
  const iso = createdAt.toISOString()
  // `YYYY-MM-DDTHH:MM` → `YYYY-MM-DD HH:MM`
  const absolute = `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`
  return `${absolute}（${describeSince(now.getTime() - createdAt.getTime())}）`
}

/** 相对时间（中文；粒度到「天」）。负数（时钟回拨）按「刚刚」处理。 */
export function describeSince(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 30_000) return '刚刚'
  const minutes = Math.floor(elapsedMs / 60_000)
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}