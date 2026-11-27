import { describe, expect, it } from 'vitest'

import { loginAccount, registerAndVerify, resetRateLimits } from '../auth/support.js'
import { TEST_PASSWORD, uniqueName } from '../helpers/factory.js'
import { CSRF_COOKIE_NAME, CSRF_FIELD_NAME } from '../../src/http/csrf.js'
import { WEB_SESSION_COOKIE_NAME } from '../../src/domains/auth/web-session.js'
import {
  ADMIN_NOTICES,
  ADMIN_WEB_PATHS,
  adminReviewDecisionPath,
  adminReviewQueuePath,
  adminReviewResubmitPath,
} from '../../src/web/admin/paths.js'
import { formatAdminTime, formatWaiting, manifestKeyViews } from '../../src/web/admin/pages.js'
import {
  createAdminAccount,
  fetchCsrf,
  getWithSession,
  postAdminForm,
  postForm,
  useAdminHarness,
  webLogin,
  type AdminHarness,
} from './admin-support.js'

/**
 * **ADM‑3 · 审核队列 UI + AD‑a/AD‑b/AD‑c**（`steps/step-05-review-admin.md` ADM‑3①–⑥）。
 *
 * | 判据 | 用例组 |
 * |---|---|
 * | ① 作者 `submit` 后条目**立即**出现在队列（含等待时长、按提交时间升序、keyset 分页） | 「① 队列」 |
 * | ② 详情有 manifest 的 `dsh.client`/`corum.plugin`、门禁 error/warn 原文、README 原文 | 「② 详情」 |
 * | ③ 驳回理由必填（空 ⇒ 表单拒）；理由落库 + 落审计 + 走通知 | 「③ 驳回」 |
 * | ④ 通过后该版本**立刻**出现在 `/market/search`（无需重启/重建索引） | 「④ 通过」 |
 * | ⑤ 无批量通过控件 | 「⑤⑥ 删掉的两项」 |
 * | ⑥ 无「与上一 approved 版本差异摘要」区块 | 「⑤⑥ 删掉的两项」 |
 *
 * 另外两条**硬前置**（step-05 §执行记录）也在这里落判据：
 * · 硬前置 1：`plugin_versions.audit_status` 与 `plugins.status` 是两个独立轴 ⇒ 决策只动版本轴；
 * · 硬前置 2：作者名/发布者名一律**读侧 join `users`** ⇒ 注销匿名化后页面立刻显示「已注销用户」。
 *
 * ## 时间为什么分两层断言
 *
 * 「等最久的在最前」与「等待时长」都是**时间**判据，而本基座的时钟接缝只覆盖认证域
 * （`services.overrideClock()`）；审核后台的等待时长读的是 `buildApp` 装配时那一个时钟
 * （真实时钟）。所以：
 * · **精确**的时长断言放在纯函数上（`formatWaiting()`，用例逐值钉死）；
 * · **排序/分页**用**显式** `submitted_at`（工厂参数）构造，判据只比先后关系，不依赖当前时刻；
 * · 真实提交路径只断言「立刻出现」与「刚提交」（与真实时钟相差毫秒级，稳定）。
 */

const harness: AdminHarness = useAdminHarness()

const API = '/api/v1'

const DEFAULT_README = [
  '# 示例插件',
  '',
  '这是一段 README 原文，**加粗**与 `code` 都应原样出现，不被渲染。',
  '',
  '<script>alert("xss")</script>',
].join('\n')

const DEFAULT_GATE = {
  errors: [{ pkg: 'pkg', rule: 'plugin-spec/kind', message: '门禁错误原文（ADM‑3②）' }],
  warnings: [{ pkg: 'pkg', rule: 'plugin-spec/desc', message: '门禁警告原文（ADM‑3②）' }],
}

interface DraftFixture {
  readonly authorUserId: string
  readonly authorEmail: string
  readonly authorToken: string
  readonly pluginId: string
  readonly pluginName: string
  readonly version: string
}

interface DraftOptions {
  readonly displayName?: string
  readonly version?: string
  readonly manifest?: Record<string, unknown>
  readonly gateReport?: Record<string, unknown> | null
  readonly readmeText?: string | null
}

/** 一个 `draft` 版本 + 它的作者（作者能真登录，用于走 M‑c 的 `submit`）。 */
async function draftVersion(options: DraftOptions = {}): Promise<DraftFixture> {
  resetRateLimits(harness)
  const factory = harness.factory()
  const author = await factory.publisher({ displayName: options.displayName ?? uniqueName('作者') })
  const plugin = await factory.plugin({
    ownerUserId: author.id,
    name: `@corum-test/${uniqueName('adm3')}`,
    displayName: uniqueName('审核用插件'),
  })
  const version = options.version ?? '1.2.0'

  let readmeKey: string | null = null
  const readmeText = options.readmeText === undefined ? DEFAULT_README : options.readmeText
  if (readmeText !== null) {
    readmeKey = `plugins/${plugin.id}/${version}/README.md`
    await harness.storage.put(readmeKey, Buffer.from(readmeText, 'utf8'))
  }

  await factory.pluginVersion(plugin, {
    version,
    auditStatus: 'draft',
    manifest: options.manifest ?? {
      'dsh.client': { version: '0.2.1' },
      'corum.plugin': { name: plugin.name, kind: 'bundle' },
    },
    gateReport:
      options.gateReport === undefined
        ? {
            errors: DEFAULT_GATE.errors.map((row) => ({ ...row, pkg: plugin.name })),
            warnings: DEFAULT_GATE.warnings.map((row) => ({ ...row, pkg: plugin.name })),
          }
        : options.gateReport,
    readmeKey,
  })

  const login = await loginAccount(harness, { email: author.email, password: TEST_PASSWORD })
  return {
    authorUserId: author.id,
    authorEmail: author.email,
    authorToken: login.accessToken,
    pluginId: plugin.id,
    pluginName: plugin.name,
    version,
  }
}

/** 走**真路由**提交（M‑c `PATCH …/status` `action:'submit'`）—— 判据①的「作者 submit」。 */
async function submit(draft: DraftFixture): Promise<void> {
  // 包名必须 `encodeURIComponent`：`@scope/name` 里的 `/` 原样拼进 URL 会让
  // `/plugins/:name/...` 少一段 ⇒ 路由 404（`test/domains/version-status.spec.ts`
  // 的 `statusUrl()` 是同一条口径，别再写回裸拼）。
  const res = await harness.api.patch(
    `${API}/plugins/${encodeURIComponent(draft.pluginName)}/versions/${encodeURIComponent(draft.version)}/status`,
    { action: 'submit' },
    { headers: { authorization: `Bearer ${draft.authorToken}` } },
  )
  expect(res.statusCode, `submit 失败（${res.statusCode}）：${res.body}`).toBe(200)
  expect(res.json<{ auditStatus: string }>().auditStatus).toBe('submitted')
}

/** 直接造一条 `submitted` 版本（排序/分页用：`submitted_at` 完全可控，不依赖路由时钟）。 */
async function queuedVersion(submittedAt: Date, label: string): Promise<{ pluginId: string; version: string; pluginName: string }> {
  const factory = harness.factory()
  const plugin = await factory.plugin({ name: `@corum-test/${label}` })
  const version = '1.0.0'
  await factory.pluginVersion(plugin, { version, auditStatus: 'submitted', submittedAt })
  return { pluginId: plugin.id, version, pluginName: plugin.name }
}

function detailPath(pluginId: string, version: string): string {
  return `${ADMIN_WEB_PATHS.reviewDetail}/${pluginId}/${version}`
}

interface AuditRow {
  actor_user_id: string | null
  action: string
  target_id: string | null
  metadata: unknown
}

async function auditRows(action: string): Promise<AuditRow[]> {
  return harness.database.sql.unsafe<AuditRow[]>(
    'select actor_user_id, action, target_id, metadata from public.audit_logs where action = $1 order by id',
    [action],
  )
}

async function versionRow(
  pluginId: string,
  version: string,
): Promise<{ audit_status: string; reject_reason: string | null; reviewer_id: string | null } | undefined> {
  const rows = await harness.database.sql.unsafe<
    Array<{ audit_status: string; reject_reason: string | null; reviewer_id: string | null }>
  >(
    'select audit_status, reject_reason, reviewer_id from public.plugin_versions where plugin_id = $1 and version = $2',
    [pluginId, version],
  )
  return rows[0]
}

async function pluginStatus(pluginId: string): Promise<string | undefined> {
  const rows = await harness.database.sql.unsafe<Array<{ status: string }>>(
    'select status from public.plugins where id = $1',
    [pluginId],
  )
  return rows[0]?.status
}

describe('ADM‑3① 队列：submit 后立即出现、按提交时间升序、带等待时长', () => {
  it('作者 submit ⇒ 队列页**立刻**能查到（含等待时长列与作者名）', async () => {
    const admin = await createAdminAccount(harness)
    const draft = await draftVersion({ displayName: '作者·甲' })
    await submit(draft)

    const res = await getWithSession(harness, adminReviewQueuePath(), admin.session)
    expect(res.statusCode, res.body.slice(0, 300)).toBe(200)
    expect(res.body).toContain(draft.pluginName)
    expect(res.body).toContain(draft.version)
    // 刚提交（真实时钟相差毫秒级）⇒「刚提交」是**严格**的期望值
    expect(res.body).toContain('刚提交')
    // 作者名来自 `users.display_name`（读侧 join，见硬前置 2）
    expect(res.body).toContain('作者·甲')
    // 提交时间列存在且是固定格式（不强断具体值：这里走的是真实时钟）
    expect(res.body).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/)
    // 状态标记（submitted）与「等待时长」表头都在
    expect(res.body).toContain('已等待')
    expect(res.body).toContain('submitted')
  })

  it('多条按提交时间升序（等最久的在最前），status 过滤只列指定状态', async () => {
    const admin = await createAdminAccount(harness)
    const early = await queuedVersion(new Date('2026-01-01T00:00:00.000Z'), uniqueName('early'))
    const late = await queuedVersion(new Date('2026-02-01T00:00:00.000Z'), uniqueName('late'))

    const res = await getWithSession(harness, adminReviewQueuePath({ status: 'submitted' }), admin.session)
    expect(res.statusCode).toBe(200)
    const earlyIndex = res.body.indexOf(early.pluginName)
    const lateIndex = res.body.indexOf(late.pluginName)
    expect(earlyIndex, '早提交的那条必须出现').toBeGreaterThan(-1)
    expect(lateIndex, '晚提交的那条必须出现').toBeGreaterThan(-1)
    expect(earlyIndex, '按 submitted_at 升序：先提交的先出现').toBeLessThan(lateIndex)
    // 提交时间列的固定格式（UTC、无本地时区漂移）
    expect(res.body).toContain('2026-01-01 00:00 UTC')
    expect(formatAdminTime(new Date('2026-01-01T00:00:00.000Z'))).toBe('2026-01-01 00:00 UTC')
    // 审核中的条目不该出现在 `?status=submitted` 里
    const reviewing = await queuedVersion(new Date('2026-01-05T00:00:00.000Z'), uniqueName('reviewing'))
    await harness.database.sql.unsafe(
      `update public.plugin_versions set audit_status = 'reviewing' where plugin_id = $1`,
      [reviewing.pluginId],
    )
    const filtered = await getWithSession(harness, adminReviewQueuePath({ status: 'submitted' }), admin.session)
    expect(filtered.body).not.toContain(reviewing.pluginName)
    const reviewingOnly = await getWithSession(harness, adminReviewQueuePath({ status: 'reviewing' }), admin.session)
    expect(reviewingOnly.body).toContain(reviewing.pluginName)
  })

  it('keyset 分页：一页 20 条，下一页用页面给的游标续读，21 条一条不漏', async () => {
    const admin = await createAdminAccount(harness)
    const base = Date.parse('2026-03-01T00:00:00.000Z')
    const names: string[] = []
    const pluginIds: string[] = []
    for (let index = 0; index < 21; index += 1) {
      // 每 3 条共用一个时间戳 ⇒ 并列次序由 id 决定（keyset 必须确定）
      const at = new Date(base + Math.floor(index / 3) * 60_000)
      const row = await queuedVersion(at, uniqueName('page'))
      names.push(row.pluginName)
      pluginIds.push(row.pluginId)
    }

    const first = await getWithSession(harness, adminReviewQueuePath({ status: 'submitted' }), admin.session)
    expect(first.statusCode).toBe(200)
    expect(first.body).toContain('下一页')
    const cursorMatch = /admin\/review\/queue\?status=submitted&amp;cursor=([^"&]+)/.exec(first.body)
    expect(cursorMatch, '第一页必须给出带游标的下一页地址').not.toBeNull()
    const cursor = decodeURIComponent(cursorMatch?.[1] ?? '')

    const second = await getWithSession(
      harness,
      adminReviewQueuePath({ status: 'submitted', cursor }),
      admin.session,
    )
    expect(second.statusCode, second.body.slice(0, 300)).toBe(200)
    expect(second.body).not.toContain('下一页')

    const pages = [first.body, second.body]
    const missing = names.filter((name) => !pages.some((body) => body.includes(name)))
    expect(missing, `分页把条目丢了：${missing.join(', ')}`).toHaveLength(0)
    // 两页不重复：同一条目不会同时出现在两页
    const duplicated = names.filter((name) => pages.every((body) => body.includes(name)))
    expect(duplicated).toHaveLength(0)

    // **清场**（与判据无关，但会让后面的用例变成假红）：本用例为了验证分页造了 21 条
    // `submitted`，而队列是 `submitted_at ASC` 一页 20 条 ⇒ 之后任何「刚提交的那条要出现在
    // 队列页」的断言都会被这 21 条挤出首屏（本文件共用一个测试库）。这里把它们挪出队列。
    // 用裸 SQL 仅限**夹具清场**：被测路径一律走状态机（ADM‑1b③）。
    await harness.database.sql.unsafe(
      `update public.plugin_versions set audit_status = 'approved' where plugin_id = any($1::uuid[])`,
      [pluginIds],
    )
  })

  it('脏游标 ⇒ 400（不静默退回第一页：那会让「翻页」变成静默重放）', async () => {
    const admin = await createAdminAccount(harness)
    const res = await getWithSession(harness, adminReviewQueuePath({ cursor: 'not-a-cursor' }), admin.session)
    expect(res.statusCode).toBe(400)
    expect(res.body).toContain('invalid_review_cursor')
  })
})

describe('ADM‑3② 详情：manifest 关键字段 + 门禁原文 + README 原文', () => {
  it('三块内容都在；README 是**原文**（转义展示）且明示未渲染', async () => {
    const admin = await createAdminAccount(harness)
    const draft = await draftVersion({
      manifest: {
        'dsh.client': { version: '0.2.1', entry: './lib/ui.js' },
        'dsh.bundle.patch': { patch: true },
        'corum.plugin': { name: '@corum-test/x', kind: 'bundle' },
      },
    })
    await submit(draft)

    const res = await getWithSession(harness, detailPath(draft.pluginId, draft.version), admin.session)
    expect(res.statusCode, res.body.slice(0, 300)).toBe(200)

    // ② manifest 关键字段（三个键都要出现）
    expect(res.body).toContain('dsh.client')
    expect(res.body).toContain('dsh.bundle.patch')
    expect(res.body).toContain('corum.plugin')
    expect(res.body).toContain('manifest 原文')

    // ② 门禁 error / warn 原文
    expect(res.body).toContain('门禁错误原文（ADM‑3②）')
    expect(res.body).toContain('门禁警告原文（ADM‑3②）')
    expect(res.body).toContain('gate_report')

    // ② README：原文照出（markdown 标记原样保留）+ 明示「未做渲染」
    expect(res.body).toContain('未做 HTML/markdown 渲染')
    expect(res.body).toContain('# 示例插件')
    expect(res.body).toContain('**加粗**')
    // 安全判据：README 里的 <script> 被转义，页面里不存在可执行的脚本标签
    expect(res.body).toContain('&lt;script&gt;')
    expect(res.body).not.toContain('<script>alert')

    // 作者（提交者）来自 join
    expect(res.body).toContain('作者（提交者）')
  })

  it('没有 README / 没有门禁报告时给确定文案（不 500、不空白）', async () => {
    const admin = await createAdminAccount(harness)
    const draft = await draftVersion({ readmeText: null, gateReport: null })
    await submit(draft)

    const res = await getWithSession(harness, detailPath(draft.pluginId, draft.version), admin.session)
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('这个版本没有 README')
    expect(res.body).toContain('没有门禁报告')
  })

  it('硬前置 2：注销匿名化后，队列与详情立刻显示「已注销用户」（读侧 join，不复制旧名）', async () => {
    const admin = await createAdminAccount(harness)
    const draft = await draftVersion({ displayName: '会被注销的作者' })
    await submit(draft)

    const before = await getWithSession(harness, adminReviewQueuePath(), admin.session)
    expect(before.body).toContain('会被注销的作者')

    // 模拟注销匿名化（Step 3 的口径：display_name 改「已注销用户」、publisher_name 加后缀）
    await harness.database.sql.unsafe(
      `update public.users set display_name = '已注销用户', publisher_name = 'ghost-deleted-abc123' where id = $1`,
      [draft.authorUserId],
    )

    const queue = await getWithSession(harness, adminReviewQueuePath(), admin.session)
    expect(queue.body).toContain('已注销用户')
    expect(queue.body).toContain('ghost-deleted-abc123')
    expect(queue.body).not.toContain('会被注销的作者')

    const detail = await getWithSession(harness, detailPath(draft.pluginId, draft.version), admin.session)
    expect(detail.body).toContain('已注销用户')
    expect(detail.body).not.toContain('会被注销的作者')
  })
})

describe('ADM‑3③ 驳回：理由必填（空 ⇒ 表单拒）、落库、落审计、走通知', () => {
  it('理由留空 ⇒ 400 页内提示，状态不变、无审计、无邮件', async () => {
    const admin = await createAdminAccount(harness)
    const draft = await draftVersion()
    await submit(draft)
    await harness.mailQueue.drain()
    const mailsBefore = harness.mailer.outbox.length
    const rejectAuditsBefore = (await auditRows('review.reject')).length

    const res = await postAdminForm(
      harness,
      adminReviewDecisionPath(draft.pluginId, draft.version),
      { decision: 'reject', reason: '   ' },
      admin,
      detailPath(draft.pluginId, draft.version),
    )
    expect(res.statusCode, res.body.slice(0, 300)).toBe(400)
    expect(res.body).toContain('驳回必须填写理由')

    expect((await versionRow(draft.pluginId, draft.version))?.audit_status).toBe('submitted')
    expect((await auditRows('review.reject')).length).toBe(rejectAuditsBefore)
    await harness.mailQueue.drain()
    expect(harness.mailer.outbox.length).toBe(mailsBefore)
  })

  it('填理由 ⇒ 303 回详情、状态 rejected、理由原文落库与审计、邮件正文含理由原文', async () => {
    const admin = await createAdminAccount(harness)
    const draft = await draftVersion()
    await submit(draft)
    await harness.mailQueue.drain()
    const mailsBefore = harness.mailer.outbox.length
    const rejectAuditsBefore = (await auditRows('review.reject')).length
    const reason = '缺少 kind 字段，且描述不足 20 字（ADM‑3③ 用例）'

    const res = await postAdminForm(
      harness,
      adminReviewDecisionPath(draft.pluginId, draft.version),
      { decision: 'reject', reason },
      admin,
      detailPath(draft.pluginId, draft.version),
    )
    expect(res.statusCode, res.body.slice(0, 300)).toBe(303)
    expect(String(res.headers['location'] ?? '')).toContain('notice=rejected')

    // MK‑14③：**响应回来时一封都没投出去**。这一句必须紧跟响应、放在任何 `await` 之前：
    // 队列在 `enqueue()` 之后用 `setImmediate` 投递（`mail-queue.ts`），这里只要让出一次
    // 事件循环，信就已经在 outbox 里了 —— 那时再判就是判「最终发了一封」，judgment 变了。
    expect(harness.mailer.outbox.length).toBe(mailsBefore)

    const row = await versionRow(draft.pluginId, draft.version)
    expect(row?.audit_status).toBe('rejected')
    expect(row?.reject_reason).toBe(reason)
    expect(row?.reviewer_id).toBe(admin.userId)

    const audits = await auditRows('review.reject')
    expect(audits.length).toBe(rejectAuditsBefore + 1)
    const latest = audits[audits.length - 1]
    expect(latest?.actor_user_id).toBe(admin.userId)
    expect(JSON.stringify(latest?.metadata)).toContain('rejectReason')

    // MK‑14③：请求路径只入队（响应回来时一封都没投出去）—— 判在上面紧跟响应处
    await harness.mailQueue.drain()
    const mail = harness.mailer.outbox[mailsBefore]
    expect(mail, '驳回后必须给作者发一封通知').toBeDefined()
    expect(mail?.to).toBe(draft.authorEmail)
    expect(mail?.subject).toContain(draft.pluginName)
    expect(mail?.subject).toContain(draft.version)
    expect(mail?.text).toContain(reason)

    // 详情页带 `?notice=rejected` 时显示固定成功提示，并能看到驳回理由原文
    const detail = await getWithSession(
      harness,
      `${detailPath(draft.pluginId, draft.version)}?notice=rejected`,
      admin.session,
    )
    expect(detail.statusCode).toBe(200)
    expect(detail.body).toContain('已驳回')
    expect(detail.body).toContain(reason)
  })

  it('JSON 面驳回但没给理由 ⇒ 422 reject_reason_required（状态机的同一码）', async () => {
    const admin = await createAdminAccount(harness)
    const draft = await draftVersion()
    await submit(draft)
    const csrf = await fetchCsrf(harness, detailPath(draft.pluginId, draft.version), admin.session)

    const res = await harness.api.inject({
      method: 'POST',
      url: adminReviewDecisionPath(draft.pluginId, draft.version),
      payload: { decision: 'reject' },
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrf.token,
      },
      cookies: {
        [WEB_SESSION_COOKIE_NAME]: admin.session,
        [CSRF_COOKIE_NAME]: csrf.cookie,
      },
    })
    expect(res.statusCode, res.body).toBe(422)
    expect(res.json<{ error: { code: string } }>().error.code).toBe('reject_reason_required')
    expect((await versionRow(draft.pluginId, draft.version))?.audit_status).toBe('submitted')
  })
})

describe('ADM‑3④ 通过：立刻出现在 /market/search（可见性读时判定）', () => {
  it('approve ⇒ 303、approved、审计 review.approve、latest_approved_version 回填、检索立即命中', async () => {
    const admin = await createAdminAccount(harness)
    const draft = await draftVersion()
    await submit(draft)
    await harness.mailQueue.drain()
    const mailsBefore = harness.mailer.outbox.length

    // 提交前：检索看不到（draft/submitted 都不在可见集合里）
    const beforeSearch = await harness.api.get(`${API}/market/search?q=${encodeURIComponent(draft.pluginName)}`)
    expect(beforeSearch.statusCode, beforeSearch.body).toBe(200)
    expect(beforeSearch.json<{ results: Array<{ name: string }> }>().results).toHaveLength(0)

    const res = await postAdminForm(
      harness,
      adminReviewDecisionPath(draft.pluginId, draft.version),
      { decision: 'approve' },
      admin,
      detailPath(draft.pluginId, draft.version),
    )
    expect(res.statusCode, res.body.slice(0, 300)).toBe(303)
    expect(String(res.headers['location'] ?? '')).toContain('notice=approved')

    // 同一秒的检索（**没有任何重启/重建索引**）
    const afterSearch = await harness.api.get(`${API}/market/search?q=${encodeURIComponent(draft.pluginName)}`)
    expect(afterSearch.statusCode, afterSearch.body).toBe(200)
    expect(afterSearch.json<{ results: Array<{ name: string }> }>().results.map((row) => row.name)).toContain(
      draft.pluginName,
    )

    const row = await versionRow(draft.pluginId, draft.version)
    expect(row?.audit_status).toBe('approved')
    expect(row?.reviewer_id).toBe(admin.userId)

    const pluginRows = await harness.database.sql.unsafe<Array<{ latest: string | null }>>(
      'select latest_approved_version as latest from public.plugins where id = $1',
      [draft.pluginId],
    )
    expect(pluginRows[0]?.latest).toBe(draft.version)

    const audits = await auditRows('review.approve')
    expect(audits.some((entry) => entry.actor_user_id === admin.userId)).toBe(true)

    // 通过通知：入队后 drain，主题含插件名+版本、正文含「已上架」
    await harness.mailQueue.drain()
    const mail = harness.mailer.outbox[mailsBefore]
    expect(mail).toBeDefined()
    expect(mail?.to).toBe(draft.authorEmail)
    expect(mail?.subject).toContain(draft.pluginName)
    expect(mail?.subject).toContain(draft.version)
    expect(mail?.text).toContain('已上架')
  })

  it('硬前置 1：决策只动版本轴，不动 `plugins.status`（两个独立轴）', async () => {
    const admin = await createAdminAccount(harness)
    const draft = await draftVersion()
    await submit(draft)
    const before = await pluginStatus(draft.pluginId)

    await postAdminForm(
      harness,
      adminReviewDecisionPath(draft.pluginId, draft.version),
      { decision: 'approve' },
      admin,
      detailPath(draft.pluginId, draft.version),
    )

    expect(await pluginStatus(draft.pluginId)).toBe(before)
    expect((await versionRow(draft.pluginId, draft.version))?.audit_status).toBe('approved')
  })

  it('重复决策（已经 approved）⇒ 409 被状态机拒绝，不会写出第二条审计', async () => {
    const admin = await createAdminAccount(harness)
    const draft = await draftVersion()
    await submit(draft)
    const path = adminReviewDecisionPath(draft.pluginId, draft.version)

    const first = await postAdminForm(harness, path, { decision: 'approve' }, admin, detailPath(draft.pluginId, draft.version))
    expect(first.statusCode).toBe(303)
    const approveCount = (await auditRows('review.approve')).length

    const second = await postAdminForm(harness, path, { decision: 'approve' }, admin, detailPath(draft.pluginId, draft.version))
    // 页面形态：状态机 409 被渲染成错误页（不是白屏，也不是「静默成功」）
    expect(second.statusCode, second.body.slice(0, 300)).toBe(409)
    expect((await auditRows('review.approve')).length).toBe(approveCount)
  })
})

describe('ADM‑3⑤⑥ 删掉的两项：无批量控件、无差异摘要', () => {
  it('队列页没有多选/一键通过控件；详情页没有差异摘要区块', async () => {
    const admin = await createAdminAccount(harness)
    const first = await queuedVersion(new Date('2026-04-01T00:00:00.000Z'), uniqueName('nox'))
    const second = await queuedVersion(new Date('2026-04-02T00:00:00.000Z'), uniqueName('noy'))

    const queue = await getWithSession(harness, adminReviewQueuePath(), admin.session)
    expect(queue.statusCode).toBe(200)
    expect(queue.body).toContain(first.pluginName)
    expect(queue.body).toContain(second.pluginName)
    expect(queue.body).not.toContain('type="checkbox"')
    expect(queue.body).not.toContain('全选')
    expect(queue.body).not.toContain('一键')
    // 队列页上不存在任何决策提交控件（决策只能在详情页一条一条做）
    expect(queue.body).not.toContain('name="decision"')

    const detail = await getWithSession(harness, detailPath(second.pluginId, second.version), admin.session)
    expect(detail.statusCode).toBe(200)
    // 决策控件**只**在详情页（一条一条判）
    expect(detail.body).toContain('name="decision"')
    expect(detail.body).not.toContain('差异摘要')
    expect(detail.body).not.toContain('与上一版')
    expect(detail.body).not.toContain('type="checkbox"')
  })

  it('JSON 面（脚本形态）也能走决策：`{auditStatus}` 与 api.md AD‑c 一致', async () => {
    const admin = await createAdminAccount(harness)
    const draft = await draftVersion()
    await submit(draft)

    const csrf = await fetchCsrf(harness, detailPath(draft.pluginId, draft.version), admin.session)
    const res = await harness.api.inject({
      method: 'POST',
      url: adminReviewDecisionPath(draft.pluginId, draft.version),
      payload: { decision: 'approve' },
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf.token },
      cookies: {
        [WEB_SESSION_COOKIE_NAME]: admin.session,
        [CSRF_COOKIE_NAME]: csrf.cookie,
      },
    })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json<{ auditStatus: string }>().auditStatus).toBe('approved')
  })
})

describe('ADM‑3① 等待时长：纯函数的精确口径（页面读的就是它）', () => {
  it('formatWaiting：0/秒/分钟/小时/天与缺失值', () => {
    expect(formatWaiting(null)).toBe('—')
    expect(formatWaiting(0)).toBe('刚提交')
    expect(formatWaiting(59_000)).toBe('刚提交')
    expect(formatWaiting(60_000)).toBe('1 分钟')
    expect(formatWaiting(59 * 60_000)).toBe('59 分钟')
    expect(formatWaiting(60 * 60_000)).toBe('1 小时')
    expect(formatWaiting(90 * 60_000)).toBe('1 小时 30 分钟')
    expect(formatWaiting(24 * 60 * 60_000)).toBe('1 天')
    expect(formatWaiting(50 * 60 * 60_000)).toBe('2 天 2 小时')
    // 时钟回拨：不显示负数
    expect(formatWaiting(-1000)).toBe('刚提交')
  })

  it('formatAdminTime：固定 UTC 格式、缺失值给 `—`', () => {
    expect(formatAdminTime(null)).toBe('—')
    expect(formatAdminTime(new Date('2026-03-01T04:05:59.999Z'))).toBe('2026-03-01 04:05 UTC')
  })
})

describe('ADM‑4④ yanked → submitted：「重开审核」的可用面', () => {
  /**
   * 这一组是**决策面之外**的唯一一条版本状态写入口。
   *
   * 判据来源：`steps/step-05-review-admin.md` ADM‑4④（「解封/恢复可见性后版本仍是 `yanked`，
   * 必须能重走一次审核」）+ 状态机矩阵 `yanked.submitted = ['admin','system']`。
   * 没有这个入口，封禁→解封、下架→恢复、注销→撤销这三条流程都会停在
   * 「插件可见但没有任何可上架的版本」——版本轴永久卡在 yanked。
   */
  interface ResubmitTarget {
    readonly pluginId: string
    readonly pluginName: string
    readonly version: string
  }

  /** 造一条 `yanked` 版本（封禁/下架/注销级联之后落到的状态）。 */
  async function yankedVersion(options: { rejectReason?: string | null } = {}): Promise<ResubmitTarget> {
    const factory = harness.factory()
    const plugin = await factory.plugin({ name: `@corum-test/${uniqueName('resubmit')}` })
    const row = await factory.pluginVersion(plugin, {
      version: '2.0.0',
      auditStatus: 'yanked',
      rejectReason: options.rejectReason ?? null,
    })
    return { pluginId: plugin.id, pluginName: plugin.name, version: row.version }
  }

  interface VersionStateRow {
    id: string
    audit_status: string
    reject_reason: string | null
    submitted_at: Date | null
  }

  async function versionState(
    pluginId: string,
    version: string,
  ): Promise<VersionStateRow | undefined> {
    const rows = await harness.database.sql.unsafe<VersionStateRow[]>(
      'select id, audit_status, reject_reason, submitted_at from public.plugin_versions where plugin_id = $1 and version = $2',
      [pluginId, version],
    )
    return rows[0]
  }

  /** 某条版本上的 `review.resubmit` 审计行（按 `target_id` 过滤：同文件里别的用例也会留行）。 */
  async function resubmitAudits(versionId: string): Promise<AuditRow[]> {
    return harness.database.sql.unsafe<AuditRow[]>(
      'select actor_user_id, action, target_id, metadata from public.audit_logs where action = $1 and target_id = $2 order by id',
      ['review.resubmit', versionId],
    )
  }

  it('yanked 详情页显示「重开审核」表单（action = resubmit 地址），不出现决策控件', async () => {
    const admin = await createAdminAccount(harness)
    const target = await yankedVersion()

    const res = await getWithSession(harness, detailPath(target.pluginId, target.version), admin.session)
    expect(res.statusCode, res.body.slice(0, 300)).toBe(200)
    expect(res.body).toContain('重开审核')
    expect(res.body).toContain(
      `action="${adminReviewResubmitPath(target.pluginId, target.version)}"`,
    )
    // 说明文字点名「只有管理员能做」与审计动作名（可追溯）
    expect(res.body).toContain('yanked → submitted')
    expect(res.body).toContain('review.resubmit')
    // 决策控件**不**在这里（`yanked` 不在可判定状态里）
    expect(res.body).not.toContain(`name="decision"`)
    // 也不显示「这一页只读」的通用文案（它有动作了）
    expect(res.body).not.toContain('这一页只读')
  })

  it('非 yanked（approved）不显示重开表单：仍是只读页，resubmit 地址不出现', async () => {
    const admin = await createAdminAccount(harness)
    const published = await harness.factory().publishedPlugin()

    const res = await getWithSession(
      harness,
      detailPath(published.plugin.id, published.version.version),
      admin.session,
    )
    expect(res.statusCode, res.body.slice(0, 300)).toBe(200)
    expect(res.body).not.toContain(
      adminReviewResubmitPath(published.plugin.id, published.version.version),
    )
    expect(res.body).toContain('这一页只读')
  })

  it('表单 POST（admin + CSRF）⇒ 303 notice=resubmitted，版本回 submitted、旧驳回理由清空、重新进队列', async () => {
    const admin = await createAdminAccount(harness)
    const target = await yankedVersion({ rejectReason: '下架前的旧理由' })
    const before = await versionState(target.pluginId, target.version)
    expect(before?.audit_status).toBe('yanked')

    const res = await postAdminForm(
      harness,
      adminReviewResubmitPath(target.pluginId, target.version),
      {},
      admin,
      detailPath(target.pluginId, target.version),
    )
    expect(res.statusCode, res.body).toBe(303)
    expect(String(res.headers['location'] ?? '')).toContain(
      `${detailPath(target.pluginId, target.version)}?notice=${ADMIN_NOTICES.resubmitted}`,
    )

    // ① 版本轴：回到 submitted（同一事务里写 submitted_at、清 reject_reason —— 状态机的口径）
    const after = await versionState(target.pluginId, target.version)
    expect(after?.audit_status).toBe('submitted')
    expect(after?.reject_reason).toBeNull()
    expect(after?.submitted_at).not.toBeNull()

    // ② 插件轴不动（重开审核不是上架，`latest_approved_version` 不该被改）
    expect(await pluginStatus(target.pluginId)).toBe('active')

    // ③ 审计：一行 review.resubmit，actor 是这位管理员，metadata 记 from/to/actorKind
    const audits = await resubmitAudits(after?.id ?? '')
    expect(audits, '必须有一条 review.resubmit 审计').toHaveLength(1)
    expect(audits[0]).toMatchObject({
      actor_user_id: admin.userId,
      action: 'review.resubmit',
      target_id: after?.id,
    })
    expect(audits[0]?.metadata).toMatchObject({ from: 'yanked', to: 'submitted', actorKind: 'admin' })

    // ④ 可用面闭环：详情页现在给的是**决策控件**（它已回到可判定状态），不再是重开表单。
    //    不拿队列页首屏断：队列是 `(submitted_at, id)` keyset 升序、一页 20 条，
    //    而本文件的库此时已有 >20 条更早提交的行 ⇒ 刚提交的这条不在首屏（不是缺陷）。
    const detail = await getWithSession(
      harness,
      detailPath(target.pluginId, target.version),
      admin.session,
    )
    expect(detail.statusCode).toBe(200)
    expect(detail.body).toContain('name="decision"')
    expect(detail.body).not.toContain(
      `action="${adminReviewResubmitPath(target.pluginId, target.version)}"`,
    )
  })

  it('缺 CSRF ⇒ 403 csrf_failed 且零写入（状态仍 yanked、无审计行）', async () => {
    const admin = await createAdminAccount(harness)
    const target = await yankedVersion()
    const before = await versionState(target.pluginId, target.version)

    const res = await postForm(
      harness,
      adminReviewResubmitPath(target.pluginId, target.version),
      {},
      { cookies: { [WEB_SESSION_COOKIE_NAME]: admin.session } },
    )
    expect(res.statusCode).toBe(403)
    expect(res.body).toContain('csrf_failed')

    const after = await versionState(target.pluginId, target.version)
    expect(after?.audit_status).toBe('yanked')
    expect(await resubmitAudits(before?.id ?? '')).toHaveLength(0)
  })

  it('非 admin（登录了的普通用户）⇒ 403，且不泄露状态、零写入', async () => {
    const target = await yankedVersion()
    const before = await versionState(target.pluginId, target.version)
    resetRateLimits(harness)
    const user = await registerAndVerify(harness, { password: TEST_PASSWORD })
    const session = await webLogin(harness, user.email, user.password)

    // 不带 CSRF 也照样 403 forbidden：`assertAdminMutation` 先判身份再判令牌
    const res = await postForm(
      harness,
      adminReviewResubmitPath(target.pluginId, target.version),
      {},
      { cookies: { [WEB_SESSION_COOKIE_NAME]: session } },
    )
    expect(res.statusCode).toBe(403)
    expect(res.body).toContain('forbidden')
    expect(res.body).not.toContain('csrf_failed')

    const after = await versionState(target.pluginId, target.version)
    expect(after?.audit_status).toBe('yanked')
    expect(await resubmitAudits(before?.id ?? '')).toHaveLength(0)
  })

  it('非 yanked（approved）POST ⇒ 409 + 页内提示，状态不变（矩阵没有这条边）', async () => {
    const admin = await createAdminAccount(harness)
    const published = await harness.factory().publishedPlugin()

    const res = await postAdminForm(
      harness,
      adminReviewResubmitPath(published.plugin.id, published.version.version),
      {},
      admin,
      detailPath(published.plugin.id, published.version.version),
    )
    expect(res.statusCode).toBe(409)
    expect(res.body).toContain('只有 yanked 版本能重开审核')
    expect((await versionState(published.plugin.id, published.version.version))?.audit_status).toBe(
      'approved',
    )
  })

  it('rejected 是终态：不能借重开审核绕过去 ⇒ 409 + 终态说明', async () => {
    const admin = await createAdminAccount(harness)
    const factory = harness.factory()
    const plugin = await factory.plugin({ name: `@corum-test/${uniqueName('resubmit-rejected')}` })
    const version = await factory.pluginVersion(plugin, {
      version: '1.0.0',
      auditStatus: 'rejected',
      rejectReason: '门禁不通过',
    })

    const res = await postAdminForm(
      harness,
      adminReviewResubmitPath(plugin.id, version.version),
      {},
      admin,
      detailPath(plugin.id, version.version),
    )
    expect(res.statusCode).toBe(409)
    expect(res.body).toContain('被驳回的版本是终态')
    expect((await versionState(plugin.id, version.version))?.audit_status).toBe('rejected')
  })

  it('JSON 面（运维脚本形态）⇒ 200 {auditStatus:"submitted"}', async () => {
    const admin = await createAdminAccount(harness)
    const target = await yankedVersion()
    const csrf = await fetchCsrf(harness, detailPath(target.pluginId, target.version), admin.session)

    const res = await harness.api.inject({
      method: 'POST',
      url: adminReviewResubmitPath(target.pluginId, target.version),
      payload: {},
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf.token },
      cookies: {
        [WEB_SESSION_COOKIE_NAME]: admin.session,
        [CSRF_COOKIE_NAME]: csrf.cookie,
      },
    })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json<{ auditStatus: string }>().auditStatus).toBe('submitted')
  })
})
/**
 * **D‑1 · manifest 关键字段按点分路径下钻**（Step 5 终验发现的两个问题之一）。
 *
 * 症状：详情页的「manifest 关键字段」三行**恒**显示「（包里没有这个字段）」。
 * 真因：`plugin_versions.manifest` 落库的是 tarball 内 `package.json` 的**嵌套对象**
 * （`{dsh:{client,bundle:{patch}},corum:{plugin}}`），而读侧用
 * `hasOwnProperty(manifest, 'dsh.client')` 探**扁平带点键** ⇒ 三个键全都不命中。
 *
 * 判据用两把尺子，缺一不可：
 * · **单元**：`manifestKeyViews()` 的 `present` / `valueText` 逐值钉死（嵌套、扁平兼容、
 *   缺字段、值为 `null` 四种形态）—— 「页面里出现了键名」不足以证明取值对，因为表头
 *   本来就印着键名；
 * · **页面**：详情页三行值单元格必须是 `<code>`（= 有值），而不是占位文案 `<span>`；
 *   再拿一个**只缺 `corum.plugin`** 的 manifest 反证「占位文案仍会出现」——
 *   否则「去掉占位文案」这个修法也能让上一条断言假绿。
 */
describe('D‑1 详情页 manifest 关键字段：点分路径下钻 + 扁平带点键兼容', () => {
  const PLACEHOLDER = '（包里没有这个字段）'

  /** 一行「键 → 值单元格」的形态：`<td><code>键</code></td>` 后面紧跟 `<td><code>值`。 */
  function hasValueCell(body: string, key: string): boolean {
    const escaped = key.replaceAll('.', '\\.')
    return new RegExp(`<td><code>${escaped}</code></td>\\s*<td><code>`, 'u').test(body)
  }

  const NESTED_MANIFEST = {
    name: '@corum-test/nested',
    version: '1.2.0',
    dsh: {
      client: { version: '0.2.1', entry: './lib/ui.js' },
      bundle: { patch: { patch: true } },
    },
    corum: { plugin: { name: '@corum-test/nested', kind: 'bundle' } },
  }

  it('单元：嵌套 manifest ⇒ 三个键都 present 且 valueText 是真实值', () => {
    const views = manifestKeyViews(NESTED_MANIFEST)
    expect(views.map((row) => row.key)).toEqual(['dsh.client', 'dsh.bundle.patch', 'corum.plugin'])
    expect(views[0]?.present).toBe(true)
    expect(views[0]?.valueText).toBe('{"version":"0.2.1","entry":"./lib/ui.js"}')
    expect(views[1]?.present).toBe(true)
    expect(views[1]?.valueText).toBe('{"patch":true}')
    expect(views[2]?.present).toBe(true)
    expect(views[2]?.valueText).toBe('{"name":"@corum-test/nested","kind":"bundle"}')
  })

  it('单元：扁平带点键仍认（历史落库形态）；缺字段 ⇒ present=false；null 字段算「有」', () => {
    // 兼容面：`'dsh.client'` 是一整个键名（旧上传物），修好嵌套不能把它打断
    const flat = manifestKeyViews({
      'dsh.client': { version: '0.1.0' },
      'dsh.bundle.patch': { patch: false },
      'corum.plugin': { kind: 'ui' },
    })
    expect(flat.map((row) => row.present)).toEqual([true, true, true])
    expect(flat[0]?.valueText).toBe('{"version":"0.1.0"}')

    // 缺字段：路径在某一层断掉 ⇒ present=false、valueText 空串
    const empty = manifestKeyViews({})
    expect(empty.map((row) => row.present)).toEqual([false, false, false])
    expect(empty.map((row) => row.valueText)).toEqual(['', '', ''])
    // 半条路径（有 `dsh` 没有 `client`）
    expect(manifestKeyViews({ dsh: { bundle: {} } }).map((row) => row.present)).toEqual([
      false,
      false,
      false,
    ])
    // 中途是标量/数组 ⇒ 不当作存在（`dsh: ['client']` 不是 `dsh.client`）
    expect(manifestKeyViews({ dsh: ['client'] })[0]?.present).toBe(false)
    expect(manifestKeyViews({ dsh: 'client' })[0]?.present).toBe(false)

    // `null` 是**声明了但为空**，与「压根没这个字段」是两种包 ⇒ present=true
    const nulled = manifestKeyViews({ dsh: { client: null } })
    expect(nulled[0]?.present).toBe(true)
    expect(nulled[0]?.valueText).toBe('null')
  })

  it('页面：嵌套 manifest ⇒ 三行都是真实值，占位文案一次都不出现', async () => {
    const admin = await createAdminAccount(harness)
    // 不必 submit：详情页对所有审核态都渲染（ADM‑3② 的 submit 只是为了后续决策）
    const draft = await draftVersion({ manifest: NESTED_MANIFEST })

    const res = await getWithSession(harness, detailPath(draft.pluginId, draft.version), admin.session)
    expect(res.statusCode, res.body.slice(0, 300)).toBe(200)

    expect(res.body).not.toContain(PLACEHOLDER)
    expect(hasValueCell(res.body, 'dsh.client'), 'dsh.client 的值单元格必须是真值').toBe(true)
    expect(hasValueCell(res.body, 'dsh.bundle.patch')).toBe(true)
    expect(hasValueCell(res.body, 'corum.plugin')).toBe(true)
  })

  it('页面：只缺 corum.plugin ⇒ 恰好一行是占位文案（反证占位逻辑没被删掉）', async () => {
    const admin = await createAdminAccount(harness)
    const draft = await draftVersion({
      manifest: {
        dsh: {
          client: { version: '0.2.1' },
          bundle: { patch: { patch: true } },
        },
      },
    })

    const res = await getWithSession(harness, detailPath(draft.pluginId, draft.version), admin.session)
    expect(res.statusCode).toBe(200)

    expect(res.body.split(PLACEHOLDER)).toHaveLength(2) // 出现且仅出现一次
    expect(hasValueCell(res.body, 'dsh.client')).toBe(true)
    expect(hasValueCell(res.body, 'dsh.bundle.patch')).toBe(true)
    expect(hasValueCell(res.body, 'corum.plugin'), '缺的那个字段不该有值单元格').toBe(false)
  })
})
