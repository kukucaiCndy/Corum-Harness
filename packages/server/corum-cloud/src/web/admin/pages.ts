import { CSRF_FIELD_NAME } from '../../http/csrf.js'
import { html, layout, type NavActor, type Page } from '../templates.js'
import {
  ADMIN_DECISION_FIELD,
  ADMIN_NOTICES,
  ADMIN_QUEUE_CURSOR_PARAM,
  ADMIN_QUEUE_STATUS_PARAM,
  ADMIN_REASON_FIELD,
  ADMIN_WEB_PATHS,
  adminReviewQueuePath,
} from './paths.js'

/**
 * 审核后台的页面渲染（ADM‑2 / ADM‑3，`src/web/templates.ts` 的同一模板栈）。
 *
 * 事实源：`steps/step-05-review-admin.md` ADM‑2①–⑤ / ADM‑3①–⑥、`reference/api.md` §5.5。
 *
 * ## 只用 `html` 标签模板（WEB‑1 的口径，不引第二个渲染器）
 *
 * `templates.ts` 的 `html` 已经保证「插值一律转义，只有 `Page` 原样拼接」，且 `Page` 的构造
 * 凭据是模块私有 symbol。本文件因此**没有**任何 `raw()` / `safe()` 出口：README、门禁原文、
 * manifest、驳回理由这些**用户可控/第三方可控**的文本全部走 `html` 自动转义，塞进 `<pre>`
 * 之后就是逐字原文 —— `</pre><script>` 也翻不出结构。
 *
 * ## README 为什么是「原文展示」而不是「渲染成 HTML」（P0 判断，附理由）
 *
 * 判据 ADM‑3② 要求「详情能看到 **README 渲染结果**」。全仓**没有** markdown 渲染器：
 * 桌面侧（`packages/**`）、server（本包）都不依赖 marked/markdown-it，而 P0 的口径是
 * 「服务端模板、无前端构建链」（`templates.ts` 文件头）。三条可选路径：
 *
 * | 方案 | 代价 | 判断 |
 * |---|---|---|
 * | 引 `marked` 等依赖并渲染 | 新增依赖 + 一套 XSS 白名单（markdown 允许内联 HTML 时尤其危险） | **不做**：为一个审核内部页引入一条攻击面，收益是「审核员看得好看一点」 |
 * | 自己写一个最小 markdown→HTML | 「最小」会漏表格/围栏/行内代码，漏掉的渲染比不渲染更容易误判 | **不做**：半成品渲染器比原文更难信任 |
 * | **`<pre>` 转义原文 + 明示「这是原始内容」** | 审核员看的是等宽原文，没有排版 | **采用**（P0） |
 *
 * 于是页面上有一句固定说明：「以下是 README 原文（未做 HTML 渲染）……HTML 渲染归 P1」。
 * 这满足判据的**实质**（审核员能逐字看到作者提交的内容），并如实登记能力边界 ——
 * 假装渲染过（例如把 `#` 换成 `<h1>` 的半成品）会让审核员误以为自己看到的是最终排版。
 *
 * ## 没有的东西（判据要求它们**不存在**，写在这里以免后人来「补全」）
 *
 * · **没有**批量选择/批量通过的控件（F‑8）；
 * · **没有**「与上一个 approved 版本的差异摘要」区块（F‑8：无判据可测，移 P1）；
 * · **没有**任何 `<script>`：表单是原生 POST + 服务端 303，禁用 JS 也能审。
 */

// ─────────────────────────────────────────────────────────────────────────────
// 共享片段
// ─────────────────────────────────────────────────────────────────────────────

/** 审核后台的局部样式（表格 / 代码块 / 表单）。插在 `<main>` 里，不动共享骨架。 */
const ADMIN_STYLES = html`<style>
  table.admin {
    width: 100%;
    border-collapse: collapse;
    font-size: 14px;
    margin: 10px 0 4px;
  }
  table.admin th,
  table.admin td {
    text-align: left;
    padding: 8px 10px;
    border-bottom: 1px solid var(--line);
    vertical-align: top;
  }
  table.admin th {
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
    text-transform: none;
  }
  table.admin tr:last-child td { border-bottom: 0; }
  pre.raw {
    margin: 10px 0 4px;
    padding: 14px;
    max-height: 460px;
    overflow: auto;
    background: #f7f8fb;
    border: 1px solid var(--line);
    border-radius: 10px;
    font: 12.5px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .hint { font-size: 13px; color: var(--muted); margin: 6px 0 0; }
  .operator {
    margin: 0 0 22px;
    padding: 12px 14px;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: #f4f6fb;
    font-size: 14px;
  }
  .operator strong { font-weight: 600; }
  .pill {
    display: inline-block;
    padding: 1px 8px;
    border-radius: 999px;
    font-size: 12px;
    border: 1px solid var(--line);
    background: #fff;
    color: var(--muted);
  }
  .pill.submitted { color: #b54708; border-color: #f7c99b; background: #fffaeb; }
  .pill.reviewing { color: #175cd3; border-color: #b6ccfe; background: #eff4ff; }
  .stack > * + * { margin-top: 14px; }
  form.decision { margin: 0; }
  form.decision .row { display: flex; gap: 10px; align-items: flex-start; }
  textarea {
    width: 100%;
    min-height: 78px;
    padding: 10px 12px;
    font: inherit;
    color: inherit;
    background: #fff;
    border: 1px solid var(--line);
    border-radius: 9px;
  }
  button.danger {
    padding: 10px 16px;
    font: inherit;
    font-weight: 600;
    color: #fff;
    background: var(--danger);
    border: 0;
    border-radius: 10px;
    cursor: pointer;
  }
  button.primary.inline { width: auto; margin-top: 0; }
  nav.admin { display: flex; gap: 14px; flex-wrap: wrap; margin: 0 0 18px; font-size: 14px; }
  nav.admin a.current { font-weight: 600; }
</style>`

/** 隐藏的 CSRF 字段（**每个表单都必须有**；缺了 POST 一律 403 `csrf_failed`）。 */
function csrfField(csrfToken: string): Page {
  return html`<input type="hidden" name="${CSRF_FIELD_NAME}" value="${csrfToken}" />`
}

function banner(tone: 'error' | 'ok' | 'info', message: string | undefined): Page {
  if (message === undefined || message === '') return html``
  return html`<p class="banner ${tone}" role="${tone === 'error' ? 'alert' : 'status'}">${message}</p>`
}

/** 「当前操作者」区块（ADM‑2④：页面上必须有明确的当前操作者标识）。 */
export interface AdminOperator {
  /** `users.email`（唯一标识，注销账号一律进不来 —— 没有邮箱就没有登录）。 */
  readonly email: string
  readonly displayName: string
  readonly role: string
  /** 凭证来源（后台面固定是 `webSession`；写成字段是为了让「怎么进来的」可见）。 */
  readonly via: string
  /** 网页会话 id 的尾号（不打印整串：会话 id 是可以用核销的凭据级信息）。 */
  readonly sessionIdTail: string | null
}

function operatorBlock(operator: AdminOperator): Page {
  return html`<p class="operator">
    <strong>当前操作者：${operator.email}</strong>
    （${operator.displayName}） · 角色 <code>${operator.role}</code> · 凭证 <code>${operator.via}</code>${operator.sessionIdTail === null
      ? html``
      : html` · 会话 <code>…${operator.sessionIdTail}</code>`}
  </p>`
}

function adminNav(current: 'home' | 'queue'): Page {
  const link = (href: string, label: string, key: 'home' | 'queue'): Page =>
    html`<a href="${href}"${current === key ? html` class="current"` : html``}>${label}</a>`
  return html`<nav class="admin">${link(ADMIN_WEB_PATHS.home, '后台首页', 'home')}${link(
    adminReviewQueuePath(),
    '审核队列',
    'queue',
  )}</nav>`
}

// ─────────────────────────────────────────────────────────────────────────────
// 时间与时长文本（**确定性**：用例钉住时钟即可逐字断言）
// ─────────────────────────────────────────────────────────────────────────────

/** `2026-03-01 04:05 UTC`（固定格式与固定时区：不随宿主 locale/时区漂移）。 */
export function formatAdminTime(value: Date | null): string {
  if (value === null) return '—'
  const iso = value.toISOString()
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`
}

/**
 * 等待时长文本（ADM‑3①的「含等待时长」）。
 *
 * `null` ⇒ `'—'`（没有 `submitted_at` 的行**不**编造 0 —— 「等了 0 秒」和「不知道等了多久」
 * 是两件事，审核员据此判断 SLA）。负数折 0（时钟回拨时不显示「−3 分钟」）。
 */
export function formatWaiting(waitingMs: number | null): string {
  if (waitingMs === null) return '—'
  const total = Math.max(0, Math.floor(waitingMs / 1000))
  if (total < 60) return '刚提交'
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  if (hours < 24) return restMinutes === 0 ? `${hours} 小时` : `${hours} 小时 ${restMinutes} 分钟`
  const days = Math.floor(hours / 24)
  const restHours = hours % 24
  return restHours === 0 ? `${days} 天` : `${days} 天 ${restHours} 小时`
}

/** 包体大小（人类可读；`0` 也给一个确定值）。 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const kib = bytes / 1024
  if (kib < 1024) return `${kib.toFixed(1)} KiB`
  return `${(kib / 1024).toFixed(1)} MiB`
}

// ─────────────────────────────────────────────────────────────────────────────
// 首页（`GET /admin`）
// ─────────────────────────────────────────────────────────────────────────────

export interface AdminHomeInput {
  readonly csrfToken: string
  readonly actor: NavActor | null
  readonly operator: AdminOperator
  readonly counts: { readonly submitted: number; readonly reviewing: number }
}

export function adminHomePage(input: AdminHomeInput): Page {
  const { submitted, reviewing } = input.counts
  const body = html`${ADMIN_STYLES}
  <section class="card">
    <h1>审核后台</h1>
    <p class="lede">在这里审核用户提交的插件版本：队列 → 详情 → 通过或驳回。</p>
    ${operatorBlock(input.operator)}
    ${adminNav('home')}
    <h2>待审情况</h2>
    <dl class="meta">
      <dt>待处理（submitted）</dt>
      <dd><strong>${submitted}</strong> 条 —— 作者已提交，等着认领</dd>
      <dt>审核中（reviewing）</dt>
      <dd><strong>${reviewing}</strong> 条 —— 已被认领（可能就是你）</dd>
    </dl>
    <p class="links">
      <a href="${adminReviewQueuePath()}">进入审核队列（等最久的在最前）</a>
      <a href="${adminReviewQueuePath({ status: 'submitted' })}">只看待处理</a>
      <a href="${adminReviewQueuePath({ status: 'reviewing' })}">只看审核中</a>
    </p>
    <h2>这一面能做什么 / 不能做什么</h2>
    <ul>
      <li>能：看队列（按提交时间升序、带等待时长）、看详情（manifest / 门禁原文 / README 原文）、通过或驳回（驳回必须写理由）。</li>
      <li>不能：批量处理（逐条看、逐条判，F‑8）；看不到「与上一已上架版本的差异」摘要（P1 才有）。</li>
    </ul>
    <p class="hint">
      通过后该版本<strong>立刻</strong>出现在插件市场的检索结果里 —— 可见性是读时判定，
      不需要重启服务或重建索引。驳回理由会通过邮件通知作者，同时也显示在桌面端的「我的发布」。
    </p>
  </section>`
  return layout({ title: '审核后台', body, actor: input.actor, csrfToken: input.csrfToken })
}

// ─────────────────────────────────────────────────────────────────────────────
// 队列（`GET /admin/review/queue`）
// ─────────────────────────────────────────────────────────────────────────────

export interface ReviewQueueItemView {
  readonly pluginName: string
  readonly pluginDisplayName: string | null
  readonly version: string
  readonly auditStatus: string
  readonly submittedAtText: string
  readonly waitingText: string
  readonly ownerDisplayName: string | null
  readonly ownerEmail: string
  readonly publisherName: string | null
  readonly href: string
}

export interface ReviewQueuePageInput {
  readonly csrfToken: string
  readonly actor: NavActor | null
  readonly operator: AdminOperator
  readonly items: readonly ReviewQueueItemView[]
  /** 有下一页 ⇒ 直接可点的地址；否则 `null`。 */
  readonly nextHref: string | null
  /** 当前筛选（`null` = 两种状态都看）。 */
  readonly statusFilter: 'submitted' | 'reviewing' | null
  readonly counts: { readonly submitted: number; readonly reviewing: number }
}

export function reviewQueuePage(input: ReviewQueuePageInput): Page {
  const rows =
    input.items.length === 0
      ? html`<tr><td colspan="5">队列是空的：现在没有版本在等审核。</td></tr>`
      : input.items.map(
          (item) => html`<tr>
            <td><span class="pill ${item.auditStatus}">${item.auditStatus}</span></td>
            <td>
              <a href="${item.href}"><strong>${item.pluginDisplayName ?? item.pluginName}</strong></a>
              <div class="hint"><code>${item.pluginName}</code> · ${item.version}</div>
            </td>
            <td>
              ${item.ownerDisplayName ?? '（未设置显示名）'}
              <div class="hint">${item.ownerEmail}</div>
              ${item.publisherName === null ? html`` : html`<div class="hint">发布者：${item.publisherName}</div>`}
            </td>
            <td>${item.submittedAtText}</td>
            <td><strong>${item.waitingText}</strong></td>
          </tr>`,
        )

  const filterLink = (status: 'submitted' | 'reviewing' | null, label: string): Page =>
    html`<a href="${adminReviewQueuePath(status === null ? {} : { status })}"${
      input.statusFilter === status ? html` class="current"` : html``
    }>${label}</a>`

  const body = html`${ADMIN_STYLES}
  <section class="card">
    <h1>审核队列</h1>
    <p class="lede">按提交时间升序（等最久的在最前）。每条都要单独打开、单独判定。</p>
    ${operatorBlock(input.operator)}
    ${adminNav('queue')}
    <nav class="admin">
      ${filterLink(null, `全部（${input.counts.submitted + input.counts.reviewing}）`)}
      ${filterLink('submitted', `待处理（${input.counts.submitted}）`)}
      ${filterLink('reviewing', `审核中（${input.counts.reviewing}）`)}
    </nav>
    <table class="admin">
      <thead>
        <tr>
          <th>状态</th>
          <th>插件 / 版本</th>
          <th>作者</th>
          <th>提交时间</th>
          <th>已等待</th>
        </tr>
      </thead>
      <tbody>
        ${rows}
      </tbody>
    </table>
    ${input.nextHref === null
      ? html`<p class="hint">没有更多了。</p>`
      : html`<p class="links"><a href="${input.nextHref}">下一页（${input.items.length} 条之后）</a></p>`}
    <p class="hint">
      分页用的是「上一页最后一条的提交时刻 + id」游标：审核员处理中间条目不会让后面的行被跳过
      （${ADMIN_QUEUE_CURSOR_PARAM} 与 ${ADMIN_QUEUE_STATUS_PARAM} 两个 query 键，可手工编辑）。
    </p>
  </section>`
  return layout({ title: '审核队列', body, actor: input.actor, csrfToken: input.csrfToken })
}

// ─────────────────────────────────────────────────────────────────────────────
// 详情（`GET /admin/review/:pluginId/:version`）
// ─────────────────────────────────────────────────────────────────────────────

/** 一组门禁条目（`{pkg, rule, message}`；契约 `gateIssueSchema`）。 */
export interface GateIssueView {
  readonly pkg: string
  readonly rule: string
  readonly message: string
}

/** manifest 里的关键字段（按 `reference/data-model.md` §6.1 的三个键展示）。 */
export interface ManifestKeyView {
  readonly key: string
  readonly present: boolean
  /** 已 `JSON.stringify` 的值（缺字段 ⇒ 空串）。 */
  readonly valueText: string
}

export interface ReviewDetailView {
  readonly pluginName: string
  readonly pluginDisplayName: string | null
  readonly pluginStatus: string
  readonly latestApprovedVersion: string | null
  readonly version: string
  readonly auditStatus: string
  readonly submittedAtText: string
  readonly reviewedAtText: string
  readonly rejectReason: string | null
  readonly authorDisplayName: string | null
  readonly authorEmail: string
  readonly authorPublisherName: string | null
  readonly authorEmailVerified: boolean
  readonly sizeText: string
  readonly tarballSha256: string
  readonly dshEngineRange: string | null
  readonly manifestKeys: readonly ManifestKeyView[]
  readonly manifestText: string
  readonly gateErrors: readonly GateIssueView[]
  readonly gateWarnings: readonly GateIssueView[]
  readonly gateReportText: string | null
  /** README 原文（`null` = 这个版本没有 README）；**原样展示，不做 markdown 渲染**。 */
  readonly readmeText: string | null
}

export interface ReviewDetailPageInput {
  readonly csrfToken: string
  readonly actor: NavActor | null
  readonly operator: AdminOperator
  readonly detail: ReviewDetailView
  readonly decisionHref: string
  /** 「重开审核」的提交地址（只在 `yanked` 版本上渲染成表单；路径唯一来源见 `paths.ts`）。 */
  readonly resubmitHref: string
  /** 决策/重开后的固定提示（只认枚举值）。 */
  readonly notice?: 'approved' | 'rejected' | 'resubmitted' | undefined
  /** 表单被拒时的页内提示（例如驳回没填理由）。 */
  readonly error?: string | undefined
  /** 驳回理由的回填（表单被拒时保留审核员已经写的内容）。 */
  readonly reasonDraft?: string | undefined
}

function gateIssueList(title: string, issues: readonly GateIssueView[]): Page {
  if (issues.length === 0) return html``
  return html`<h2>${title}（${issues.length} 条）</h2>
    <ul>
      ${issues.map(
        (issue) => html`<li><code>${issue.rule}</code> · ${issue.pkg}<br />${issue.message}</li>`,
      )}
    </ul>`
}

function noticeText(notice: 'approved' | 'rejected' | 'resubmitted' | undefined): string | undefined {
  if (notice === ADMIN_NOTICES.approved) {
    return '已通过：该版本现在是 approved，已经出现在插件市场的检索结果里，作者也收到了通知邮件。'
  }
  if (notice === ADMIN_NOTICES.rejected) {
    return '已驳回：驳回理由已落库（并进了审计），作者会收到含理由原文的通知邮件。'
  }
  if (notice === ADMIN_NOTICES.resubmitted) {
    return '已重开审核：该版本回到 submitted 并重新进入队列（等待时长从这一刻起算），需要再走一次通过才会上架。'
  }
  return undefined
}

export function reviewDetailPage(input: ReviewDetailPageInput): Page {
  const detail = input.detail
  const decidable = detail.auditStatus === 'submitted' || detail.auditStatus === 'reviewing'

  const keyRows = detail.manifestKeys.map(
    (row) => html`<tr>
      <td><code>${row.key}</code></td>
      <td>${row.present ? html`<code>${row.valueText}</code>` : html`<span class="hint">（包里没有这个字段）</span>`}</td>
    </tr>`,
  )

  const decisionBlock = decidable
    ? html`<h2>审核决定</h2>
      <p class="hint">
        通过 ⇒ 该版本立即上架；驳回 ⇒ 理由必填，会原文发给作者。${detail.auditStatus === 'submitted'
          ? '（这一条还没被认领：通过或驳回时会一并把它标记为 reviewing 再判定。）'
          : '（这一条已经被认领为 reviewing。）'}
      </p>
      <div class="stack">
        <form class="decision" method="post" action="${input.decisionHref}">
          ${csrfField(input.csrfToken)}
          <input type="hidden" name="${ADMIN_DECISION_FIELD}" value="approve" />
          <button class="primary inline" type="submit">通过并上架</button>
        </form>
        <form class="decision" method="post" action="${input.decisionHref}">
          ${csrfField(input.csrfToken)}
          <input type="hidden" name="${ADMIN_DECISION_FIELD}" value="reject" />
          <label for="reason">驳回理由（必填，会原文发给作者）</label>
          <textarea id="reason" name="${ADMIN_REASON_FIELD}" required
            placeholder="写清楚哪一条不满足、作者该怎么改">${input.reasonDraft ?? ''}</textarea>
          <div class="row">
            <button class="danger" type="submit">驳回</button>
          </div>
        </form>
      </div>`
    : detail.auditStatus === 'yanked'
      ? html`<h2>审核决定</h2>
        <p class="hint">
          当前状态是 <code>yanked</code>（已下架：作者自行下架 / 管理员下架 / 封禁或注销的级联）。
          恢复插件可见性、解封、撤销注销都**不会**把版本自动放回 <code>approved</code>
          （防「封禁期偷偷发布」），所以要重新上架必须先把这条版本<strong>重开审核</strong>：
          它会回到 <code>submitted</code> 并重新进入队列，等待时长从这一刻起算，
          之后仍要再走一次「通过并上架」。
        </p>
        <p class="hint">
          只有管理员能做这一步（状态机矩阵里 <code>yanked → submitted</code> 只授予
          <code>admin</code> / <code>system</code>，作者拿不到这条边）。动作会写一条
          <code>review.resubmit</code> 审计。
        </p>
        <form class="decision" method="post" action="${input.resubmitHref}">
          ${csrfField(input.csrfToken)}
          <button class="primary inline" type="submit">重开审核（转 submitted）</button>
        </form>`
      : html`<h2>审核决定</h2>
        <p class="hint">
          当前状态是 <code>${detail.auditStatus}</code>，不是可判定的 <code>submitted</code> /
          <code>reviewing</code> ⇒ 这一页只读（状态机不允许从这个状态再判定一次）。
        </p>`

  const body = html`${ADMIN_STYLES}
  <section class="card">
    <h1>${detail.pluginDisplayName ?? detail.pluginName} <span class="pill ${detail.auditStatus}">${detail.auditStatus}</span></h1>
    <p class="lede"><code>${detail.pluginName}</code> · 版本 ${detail.version}</p>
    ${operatorBlock(input.operator)}
    ${adminNav('queue')}
    ${banner('ok', noticeText(input.notice))} ${banner('error', input.error)}

    <h2>基本信息</h2>
    <dl class="meta">
      <dt>作者（提交者）</dt>
      <dd>
        ${detail.authorDisplayName ?? '（未设置显示名）'} · <code>${detail.authorEmail}</code>
        ${detail.authorEmailVerified ? html`` : html`<span class="pill">邮箱未验证</span>`}
      </dd>
      <dt>发布者名</dt>
      <dd>${detail.authorPublisherName ?? '（未设置）'}</dd>
      <dt>插件状态</dt>
      <dd><code>${detail.pluginStatus}</code>（与版本的审核态是两个独立轴）</dd>
      <dt>当前已上架版本</dt>
      <dd>${detail.latestApprovedVersion ?? '（还没有已上架版本）'}</dd>
      <dt>提交时间</dt>
      <dd>${detail.submittedAtText}</dd>
      <dt>上次审核时间</dt>
      <dd>${detail.reviewedAtText}</dd>
      <dt>驳回理由（库内）</dt>
      <dd>${detail.rejectReason ?? '（无）'}</dd>
      <dt>包体大小</dt>
      <dd>${detail.sizeText}</dd>
      <dt>tarball sha256</dt>
      <dd><code>${detail.tarballSha256}</code></dd>
      <dt>dsh 引擎范围</dt>
      <dd>${detail.dshEngineRange ?? '（未声明）'}</dd>
    </dl>

    <h2>manifest 关键字段</h2>
    <table class="admin">
      <thead><tr><th>字段</th><th>值</th></tr></thead>
      <tbody>${keyRows}</tbody>
    </table>

    <h2>manifest 原文</h2>
    <pre class="raw">${detail.manifestText}</pre>

    <h2>门禁报告（gate_report）</h2>
    ${detail.gateReportText === null
      ? html`<p class="hint">这个版本没有门禁报告（历史数据；上传链路自 MK‑3 起必定落一份）。</p>`
      : html``}
    ${gateIssueList('错误', detail.gateErrors)}
    ${gateIssueList('警告', detail.gateWarnings)}
    ${detail.gateErrors.length === 0 && detail.gateWarnings.length === 0
      ? html`<p class="hint">门禁没有报错也没有警告。</p>`
      : html``}
    ${detail.gateReportText === null ? html`` : html`<pre class="raw">${detail.gateReportText}</pre>`}

    <h2>README（原文）</h2>
    <p class="hint">
      以下是 README 的<strong>原始内容</strong>（未做 HTML/markdown 渲染：服务端不引渲染器，
      HTML 渲染归 P1）。内容里的标签会原样显示，不会被浏览器执行。
    </p>
    ${detail.readmeText === null
      ? html`<p class="hint">这个版本没有 README。</p>`
      : html`<pre class="raw">${detail.readmeText}</pre>`}

    ${decisionBlock}

    <p class="links">
      <a href="${adminReviewQueuePath()}">返回队列</a>
    </p>
  </section>`

  return layout({
    title: `审核 ${detail.pluginName} ${detail.version}`,
    body,
    actor: input.actor,
    csrfToken: input.csrfToken,
  })
}

/** 详情页里展示 manifest 的三个关键字段（顺序固定，缺字段也占一行）。 */
export const MANIFEST_KEY_FIELDS = ['dsh.client', 'dsh.bundle.patch', 'corum.plugin'] as const

/**
 * 从 manifest 里挑出关键字段（**只挑，不改**）。
 *
 * `manifest` 是上传时原样落库的 JSON（MK‑2 ⑩）；拿到的是 `Record<string, unknown>`，
 * 所以这里只做「有没有 / 值长什么样」的收窄，缺字段也占一行（审核员要能一眼看出
 * 「这个包没声明 `corum.plugin`」，而不是看到一行空白然后猜）。
 *
 * 为什么 `dsh.bundle.patch` 也列：它是白名单里的另一条路径（第三方 bundle 形态），
 * 只看 `dsh.client` 会漏掉「走 bundle 的包」这一族（`reference/data-model.md` §6.1）。
 *
 * ## 三个键是**点分路径**，不是扁平键名（D‑1）
 *
 * `manifest` 落库的是 tarball 内 `package.json` 的**嵌套对象**（`{dsh:{client},corum:{plugin}}`），
 * 所以 `dsh.client` 必须按 `.` **下钻**（`manifest.dsh?.client`），不能拿整串当扁平键名去
 * `hasOwnProperty` —— 那样每个键都恒不命中，详情页的「manifest 关键字段」会恒显示
 * 「（包里没有这个字段）」，审核员看到的是假信息。
 *
 * 两种形态都认，且**扁平带点键优先**：历史上确有上传物把 `'dsh.client'` 写成一整个键名，
 * 而 `manifest` 是「原样落库」的（MK‑2 ⑩）⇒ 读侧必须同时兼容，否则修好嵌套反而打断老数据。
 */
export function manifestKeyViews(manifest: Record<string, unknown>): ManifestKeyView[] {
  return MANIFEST_KEY_FIELDS.map((key) => {
    const { present, value } = readManifestField(manifest, key)
    return {
      key,
      present,
      valueText: present ? safeJson(value) : '',
    }
  })
}

/**
 * 读一个点分路径（`'dsh.bundle.patch'`）——扁平带点键优先，否则逐段下钻。
 *
 * `present` 的判据是**取到的值 `!== undefined`**：`null` 也算存在（审核员要能看出
 * 「声明了但是 null」，那与「压根没这个字段」是两种不同的包），
 * 而路径在某一层断掉（不是对象 / 没有该键）⇒ 不存在。
 */
function readManifestField(
  manifest: Record<string, unknown>,
  key: string,
): { present: boolean; value: unknown } {
  if (Object.prototype.hasOwnProperty.call(manifest, key)) {
    const flat = manifest[key]
    return { present: flat !== undefined, value: flat }
  }

  let cursor: unknown = manifest
  for (const segment of key.split('.')) {
    // 数组 / 标量都不能再下钻（`dsh: ['client']` 不是 `dsh.client`）
    if (cursor === null || typeof cursor !== 'object' || Array.isArray(cursor)) {
      return { present: false, value: undefined }
    }
    const record = cursor as Record<string, unknown>
    if (!Object.prototype.hasOwnProperty.call(record, segment)) {
      return { present: false, value: undefined }
    }
    cursor = record[segment]
  }
  return { present: cursor !== undefined, value: cursor }
}

/** `JSON.stringify` 的兜底（循环引用 / BigInt 不该让整页 500）。 */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/** JSON 缩进文本（`<pre>` 里展示原文用）。 */
export function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}