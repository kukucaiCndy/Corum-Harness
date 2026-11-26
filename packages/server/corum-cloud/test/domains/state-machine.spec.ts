import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { pluginVersions } from '../../src/db/schema.js'
import {
  AUDIT_ACTOR_KINDS,
  AUDIT_STATUS_TRANSITIONS,
  AUDIT_STATUSES,
  STATE_MACHINE_ERROR_CODES,
  VERSION_TRANSITION_AUDIT_ACTION,
  allowedNextStatuses,
  applyVersionTransition,
  isAuditActorKind,
  isAuditStatus,
  isTerminalAuditStatus,
  transitionAuditStatus,
  type AuditActor,
  type AuditActorKind,
  type AuditStatus,
} from '../../src/domains/market/state-machine.js'
import { ApiError } from '../../src/http/errors.js'
import { useTestDatabase } from '../helpers/db.js'
import { createFactory, type TestPlugin, type TestPluginVersion } from '../helpers/factory.js'

/**
 * **ADM‑1a 用例：审核状态机内核 + 迁移矩阵**（`steps/step-04-market-core.md` ADM‑1a）。
 *
 * 三组判据，一组比一组靠下：
 *  ① **矩阵面**：`AUDIT_STATUS_TRANSITIONS` 与 T‑6 的期望表 **36 格逐格相等**，并且
 *     纯函数 `transitionAuditStatus()` 在每格 × 每个入口类别上都给出与期望一致的结论
 *     （6 状态 × 6 状态 × 4 入口 = **144 个判定**）。期望表在本文件里**独立写出**，
 *     不从被测模块推导 —— 否则「表说 A、断言也读表」就是自证。
 *  ② **语义面**：拒绝原因要能区分「没这条边（409）」/「这个入口没被授予（403）」/
 *     「脏值（400）」，因为三者的对外状态码不同（api.md M‑c 的「非法迁移 ⇒ 409」）。
 *  ③ **写入面**：`applyVersionTransition()` 是唯一写入口 —— 非法迁移**一行都不写**
 *     （状态列与 `audit_logs` 都在事务内断言），合法迁移把
 *     `audit_status + submitted_at/reviewed_at/reviewer_id/reject_reason + 一条审计`
 *     原子地一起改，并发迁移靠条件更新（`WHERE audit_status = from`）只有一个能成功。
 *
 * 判据是「库里的真行 + 真实状态码」，不是「函数没抛异常」。
 */

const NOW = new Date('2026-01-02T03:04:05.000Z')

/**
 * `unsafe()` 把 `timestamptz` 交回来是**字符串**（只有 drizzle 的列类型声明才解析成
 * `Date`），所以「直接读物理行」的用例必须先把时间列归一，否则断言里拿到的是
 * `'2026-01-02 03:04:05+00'` 这种字符串、`.toISOString()` 直接炸。
 *
 * 与 `test/auth/support.ts` 的 `asDate()` 同一口径（那里是 auth 域的公共版）；这里留一份
 * 极小的本地实现，避免市场域用例反向依赖 auth 的测试装置。
 */
function asTimestamp(value: unknown): Date | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value
  const parsed = new Date(String(value))
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/**
 * T‑6 的期望迁移表（**独立于被测模块**，逐格手写）。
 *
 * 空数组 = 该 `(from, to)` 不允许；非空 = 允许的入口类别（见 `state-machine.ts` 文件头的
 * 「actor 维度」：`author` 作者面 / `reviewer` 审核面 / `admin` 管理面 / `system` 内部脚本）。
 * 与文档的对应（`reference/architecture.md` 的 T‑6 框 + `reference/api.md` M‑c/AD‑c）：
 *  `draft→submitted`（作者 submit）/ `submitted→reviewing`（审核员领单）/
 *  `submitted→rejected`（作者撤回 / 审核员直接拒）/ `reviewing→approved|rejected`（AD‑c）/
 *  `approved→yanked`（M‑c yank / AD‑e 下架 / AD‑d 级联）/
 *  `yanked→submitted`（**重审**：ADM‑4 的裁决，只授予 `admin`/`system`）。
 *  `rejected` 无出边（文档未写 `rejected→submitted`）；`yanked` 的出边**只有重审一条**
 *  （理由见 `state-machine.ts` 文件头歧义 ①②：硬前置 1 要求解封/撤销注销后能重新走审核，
 *  否则流程在「解封」之后断掉 —— 但闸门变松必须换来一个有人负责的入口，故不放给 author）。
 */
const EXPECTED_TRANSITIONS: Record<AuditStatus, Record<AuditStatus, readonly AuditActorKind[]>> = {
  draft: {
    draft: [],
    submitted: ['author'],
    reviewing: [],
    approved: [],
    rejected: [],
    yanked: [],
  },
  submitted: {
    draft: [],
    submitted: [],
    reviewing: ['reviewer', 'system'],
    approved: [],
    rejected: ['author', 'reviewer'],
    yanked: [],
  },
  reviewing: {
    draft: [],
    submitted: [],
    reviewing: [],
    approved: ['reviewer', 'system'],
    rejected: ['reviewer'],
    yanked: [],
  },
  approved: {
    draft: [],
    submitted: [],
    reviewing: [],
    approved: [],
    rejected: [],
    yanked: ['author', 'admin'],
  },
  rejected: {
    draft: [],
    submitted: [],
    reviewing: [],
    approved: [],
    rejected: [],
    yanked: [],
  },
  yanked: {
    draft: [],
    submitted: ['admin', 'system'],
    reviewing: [],
    approved: [],
    rejected: [],
    yanked: [],
  },
}

/** 一个「有身份」的入口（`system` 天然没有用户行）。 */
function actorOf(kind: AuditActorKind, userId = '11111111-1111-4111-8111-111111111111'): AuditActor {
  return kind === 'system' ? { kind, userId: null } : { kind, userId }
}

describe('审核状态机 · 状态类型与 DB 枚举（ADM‑1a①）', () => {
  const database = useTestDatabase()

  it('AUDIT_STATUSES 与 pg 枚举逐字一致（读 pg_enum，不信 TS 字面量）', async () => {
    const rows = await database.sql.unsafe<Array<{ enumlabel: string }>>(
      `select enumlabel from pg_enum
        where enumtypid = 'public.plugin_version_audit_status'::regtype
        order by enumsortorder`,
    )
    expect(rows).toHaveLength(6)
    expect([...AUDIT_STATUSES]).toEqual(rows.map((row) => row.enumlabel))
    expect([...AUDIT_STATUSES]).toEqual([
      'draft',
      'submitted',
      'reviewing',
      'approved',
      'rejected',
      'yanked',
    ])
  })

  it('运行时闸门：脏状态 / 脏入口类别都被认出（不靠类型收窄）', () => {
    for (const status of AUDIT_STATUSES) expect(isAuditStatus(status)).toBe(true)
    for (const dirty of ['', 'DRAFT', 'approved ', 'archived', null, undefined, 1]) {
      expect(isAuditStatus(dirty)).toBe(false)
    }
    for (const kind of AUDIT_ACTOR_KINDS) expect(isAuditActorKind(kind)).toBe(true)
    for (const dirty of ['', 'owner', 'Admin', null, undefined, 0]) {
      expect(isAuditActorKind(dirty)).toBe(false)
    }
  })
})

describe('审核状态机 · 迁移矩阵 6×6（ADM‑1a②）', () => {
  it('生产表与 T‑6 期望表的 36 格逐格相等（含空格）', () => {
    expect([...AUDIT_STATUSES].sort()).toEqual(Object.keys(AUDIT_STATUS_TRANSITIONS).sort())
    let allowedCells = 0
    for (const from of AUDIT_STATUSES) {
      expect(Object.keys(AUDIT_STATUS_TRANSITIONS[from]).sort()).toEqual([...AUDIT_STATUSES].sort())
      for (const to of AUDIT_STATUSES) {
        expect({ from, to, actorKinds: [...AUDIT_STATUS_TRANSITIONS[from][to]] }).toEqual({
          from,
          to,
          actorKinds: [...EXPECTED_TRANSITIONS[from][to]],
        })
        if (EXPECTED_TRANSITIONS[from][to].length > 0) allowedCells += 1
      }
    }
    // 36 格里只有 7 格有边（其余 29 格必须为空 —— 空一格不多、少一格不少）。
    // 7 = 6 条原边（draft→submitted / submitted→reviewing|rejected / reviewing→approved|rejected /
    //     approved→yanked）+ ADM‑4 裁决的 yanked→submitted 重审边。
    expect(allowedCells).toBe(7)
  })

  // 逐行（每个 from 一个 it）：6 个目标 × 4 个入口 = 24 条判定
  for (const from of AUDIT_STATUSES) {
    it(`${from} 出发的 6 个目标 × 4 个入口逐格断言（24 条判定）`, () => {
      for (const to of AUDIT_STATUSES) {
        const expectedActors = EXPECTED_TRANSITIONS[from][to]
        for (const kind of AUDIT_ACTOR_KINDS) {
          const check = transitionAuditStatus(from, to, actorOf(kind))
          if (expectedActors.includes(kind)) {
            expect(check, `期望允许：${from} → ${to}（${kind}）`).toEqual({ ok: true })
            continue
          }
          const reason =
            expectedActors.length === 0
              ? from === to
                ? 'same_status'
                : 'not_allowed'
              : 'actor_not_allowed'
          expect(check, `期望拒绝：${from} → ${to}（${kind}）应为 ${reason}`).toEqual({
            ok: false,
            reason,
          })
        }
      }
    })
  }

  it('终态由表推导：只有 rejected 无出边（yanked 有重审这条出边），其余五个状态都有出边', () => {
    const terminal = AUDIT_STATUSES.filter((status) => isTerminalAuditStatus(status))
    expect([...terminal].sort()).toEqual(['rejected'])
    for (const status of ['draft', 'submitted', 'reviewing', 'approved', 'yanked'] as const) {
      expect(isTerminalAuditStatus(status)).toBe(false)
    }
  })

  it('allowedNextStatuses 按入口列出可用动作（AD‑a/AD‑c 的按钮组唯一依据）', () => {
    expect(allowedNextStatuses('draft', actorOf('author'))).toEqual(['submitted'])
    // 作者不能推审核链
    expect(allowedNextStatuses('reviewing', actorOf('author'))).toEqual([])
    expect(allowedNextStatuses('reviewing', actorOf('reviewer'))).toEqual(['approved', 'rejected'])
    // 管理面只能下架，不能审
    expect(allowedNextStatuses('submitted', actorOf('admin'))).toEqual([])
    expect(allowedNextStatuses('approved', actorOf('admin'))).toEqual(['yanked'])
    expect(allowedNextStatuses('approved', actorOf('author'))).toEqual(['yanked'])
    // ADM‑4 裁决：重审这条边只给管理面与系统（作者拿不到 —— 否则就是「下架后原样重投」）
    expect(allowedNextStatuses('yanked', actorOf('admin'))).toEqual(['submitted'])
    expect(allowedNextStatuses('yanked', actorOf('system'))).toEqual(['submitted'])
    expect(allowedNextStatuses('yanked', actorOf('author'))).toEqual([])
    expect(allowedNextStatuses('yanked', actorOf('reviewer'))).toEqual([])
  })

  it('拒绝原因可区分：脏状态 / 脏入口 / 同状态 / 无边 / 入口未授予', () => {
    const author = actorOf('author')
    expect(transitionAuditStatus('archived', 'submitted', author)).toEqual({
      ok: false,
      reason: 'unknown_status',
    })
    // JS 调用方塞进来的脏入口类别（这里刻意绕过类型，验运行时闸门真的在）
    const ownerish = { kind: 'owner' } as unknown as AuditActor
    expect(transitionAuditStatus('draft', 'draft', ownerish)).toEqual({
      ok: false,
      reason: 'unknown_actor',
    })
    expect(transitionAuditStatus('draft', 'draft', author)).toEqual({
      ok: false,
      reason: 'same_status',
    })
    expect(transitionAuditStatus('draft', 'approved', author)).toEqual({
      ok: false,
      reason: 'not_allowed',
    })
    expect(transitionAuditStatus('reviewing', 'approved', author)).toEqual({
      ok: false,
      reason: 'actor_not_allowed',
    })
  })
})

describe('审核状态机 · 唯一写入口 applyVersionTransition（ADM‑1a③）', () => {
  const database = useTestDatabase()
  const factory = () => createFactory(database.db)

  /** 本用例造的一个 draft 版本（作者 = 插件 owner）。 */
  async function draftVersion(version = '1.0.0'): Promise<{
    plugin: TestPlugin
    version: TestPluginVersion
    author: AuditActor
  }> {
    const plugin = await factory().plugin()
    const row = await factory().pluginVersion(plugin, { version, auditStatus: 'draft' })
    return { plugin, version: row, author: { kind: 'author', userId: plugin.ownerUserId } }
  }

  /** 读一个版本行的五列（状态 + 四个审核列）。 */
  async function readVersion(versionId: string): Promise<{
    audit_status: string
    submitted_at: Date | null
    reviewed_at: Date | null
    reviewer_id: string | null
    reject_reason: string | null
  }> {
    // 原始行的类型按 `unsafe()` 的**真实**返回写（时间列是字符串），归一在下面做 ——
    // 直接把它标成 `Date` 就是自欺：运行期拿到字符串，断言里才会以 TypeError 的形式炸出来。
    const [row] = await database.sql.unsafe<
      Array<{
        audit_status: string
        submitted_at: string | Date | null
        reviewed_at: string | Date | null
        reviewer_id: string | null
        reject_reason: string | null
      }>
    >(
      `select audit_status, submitted_at, reviewed_at, reviewer_id, reject_reason
         from public.plugin_versions where id = $1`,
      [versionId],
    )
    if (row === undefined) throw new Error(`版本行不见了：${versionId}`)
    return {
      audit_status: row.audit_status,
      submitted_at: asTimestamp(row.submitted_at),
      reviewed_at: asTimestamp(row.reviewed_at),
      reviewer_id: row.reviewer_id,
      reject_reason: row.reject_reason,
    }
  }

  /** 某版本的全部迁移审计行（新→旧按 id 升序）。 */
  async function auditRows(
    versionId: string,
  ): Promise<Array<{ action: string; actor_user_id: string | null; metadata: Record<string, unknown> }>> {
    const rows = await database.sql.unsafe<
      Array<{ action: string; actor_user_id: string | null; metadata: Record<string, unknown> }>
    >(
      `select action, actor_user_id, metadata from public.audit_logs
        where target_type = 'plugin_version' and target_id = $1 order by id`,
      [versionId],
    )
    return [...rows]
  }

  it('draft→submitted（作者）：状态 + submitted_at + 一条审计，三件事一起落', async () => {
    const { version, author } = await draftVersion('1.0.0')

    const result = await applyVersionTransition(database.db, version.id, 'submitted', author, NOW)
    expect(result).toEqual({
      versionId: version.id,
      pluginId: version.pluginId,
      from: 'draft',
      to: 'submitted',
    })

    const row = await readVersion(version.id)
    expect(row.audit_status).toBe('submitted')
    expect(row.submitted_at?.toISOString()).toBe(NOW.toISOString())
    expect(row.reviewed_at).toBeNull()
    expect(row.reject_reason).toBeNull()

    const audits = await auditRows(version.id)
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({
      action: VERSION_TRANSITION_AUDIT_ACTION,
      actor_user_id: author.userId,
      metadata: { from: 'draft', to: 'submitted', actorKind: 'author', pluginId: version.pluginId },
    })
  })

  it('非法迁移 draft→approved：409，且状态列与审计都零写入（事务内断言）', async () => {
    const { version, author } = await draftVersion('1.0.1')
    expect(await auditRows(version.id)).toHaveLength(0)

    await database.db.transaction(async (tx) => {
      await expect(
        applyVersionTransition(tx, version.id, 'approved', author, NOW),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: STATE_MACHINE_ERROR_CODES.invalidTransition,
      })

      // 同一个事务里立刻看：没有一半写入（条件更新根本没发，审计也没写）
      const [row] = await tx
        .select({ auditStatus: pluginVersions.auditStatus, submittedAt: pluginVersions.submittedAt })
        .from(pluginVersions)
        .where(eq(pluginVersions.id, version.id))
      expect(row).toMatchObject({ auditStatus: 'draft', submittedAt: null })
    })

    // 事务外再看一遍：库里仍是 draft，审计 0 行
    const row = await readVersion(version.id)
    expect(row.audit_status).toBe('draft')
    expect(await auditRows(version.id)).toHaveLength(0)
  })

  it('入口类别不对 reviewing→approved（作者来推）：403 transition_forbidden，零写入', async () => {
    const plugin = await factory().plugin()
    const version = await factory().pluginVersion(plugin, {
      version: '1.0.2',
      auditStatus: 'reviewing',
    })
    const author: AuditActor = { kind: 'author', userId: plugin.ownerUserId }

    await expect(
      applyVersionTransition(database.db, version.id, 'approved', author, NOW),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: STATE_MACHINE_ERROR_CODES.transitionForbidden,
    })
    expect((await readVersion(version.id)).audit_status).toBe('reviewing')
    expect(await auditRows(version.id)).toHaveLength(0)
  })

  it('reviewing→rejected 不带理由：422 reject_reason_required，零写入（AD‑c 的理由必填）', async () => {
    const plugin = await factory().plugin()
    const version = await factory().pluginVersion(plugin, {
      version: '1.0.3',
      auditStatus: 'reviewing',
    })
    const reviewer: AuditActor = { kind: 'reviewer', userId: (await factory().user()).id }

    await expect(
      applyVersionTransition(database.db, version.id, 'rejected', reviewer, NOW, {
        rejectReason: '   ',
      }),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: STATE_MACHINE_ERROR_CODES.rejectReasonRequired,
    })
    const row = await readVersion(version.id)
    expect(row.audit_status).toBe('reviewing')
    expect(row.reject_reason).toBeNull()
    expect(await auditRows(version.id)).toHaveLength(0)
  })

  it('reviewing→rejected 带理由：reject_reason/reviewed_at/reviewer_id + 审计含理由原文', async () => {
    const plugin = await factory().plugin()
    const version = await factory().pluginVersion(plugin, {
      version: '1.0.4',
      auditStatus: 'reviewing',
    })
    const reviewer = await factory().user()
    const actor: AuditActor = { kind: 'reviewer', userId: reviewer.id }

    await applyVersionTransition(database.db, version.id, 'rejected', actor, NOW, {
      rejectReason: '  README 里没有安全说明  ',
    })

    const row = await readVersion(version.id)
    expect(row.audit_status).toBe('rejected')
    expect(row.reject_reason).toBe('README 里没有安全说明')
    expect(row.reviewed_at?.toISOString()).toBe(NOW.toISOString())
    expect(row.reviewer_id).toBe(reviewer.id)

    const audits = await auditRows(version.id)
    expect(audits).toHaveLength(1)
    expect(audits[0]?.metadata).toMatchObject({
      from: 'reviewing',
      to: 'rejected',
      actorKind: 'reviewer',
      rejectReason: 'README 里没有安全说明',
    })

    // rejected 是终态：再 submit 一律 409 且零写入
    await expect(
      applyVersionTransition(database.db, version.id, 'submitted', actorOf('system'), NOW),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: STATE_MACHINE_ERROR_CODES.invalidTransition,
    })
    expect((await readVersion(version.id)).audit_status).toBe('rejected')
    expect(await auditRows(version.id)).toHaveLength(1)
  })

  it('submitted→reviewing→approved（system 入口 = dev-approve 路径）：reviewer_id 为 null、理由被清空', async () => {
    const { version, author } = await draftVersion('1.0.5')

    await applyVersionTransition(database.db, version.id, 'submitted', author, NOW)
    await applyVersionTransition(database.db, version.id, 'reviewing', actorOf('system'), NOW)
    await applyVersionTransition(database.db, version.id, 'approved', actorOf('system'), NOW)

    const row = await readVersion(version.id)
    expect(row.audit_status).toBe('approved')
    expect(row.submitted_at?.toISOString()).toBe(NOW.toISOString())
    expect(row.reviewed_at?.toISOString()).toBe(NOW.toISOString())
    expect(row.reviewer_id).toBeNull()
    expect(row.reject_reason).toBeNull()

    const audits = await auditRows(version.id)
    expect(audits).toHaveLength(3)
    expect(audits.map((entry) => entry.metadata['to'])).toEqual([
      'submitted',
      'reviewing',
      'approved',
    ])
  })

  it('approved→yanked（作者自行下架）；yanked 的出边只剩重审一条，其余 5 个目标一律 409 且零写入', async () => {
    // 上架状态由 factory 直接造（不是状态机推上去的）：本用例只关心「从 approved 出发」
    const plugin = await factory().plugin()
    const version = await factory().pluginVersion(plugin, {
      version: '1.0.6',
      auditStatus: 'approved',
    })
    const author: AuditActor = { kind: 'author', userId: plugin.ownerUserId }

    await applyVersionTransition(database.db, version.id, 'yanked', author, NOW)
    const row = await readVersion(version.id)
    expect(row.audit_status).toBe('yanked')

    for (const to of AUDIT_STATUSES) {
      // `yanked` 自身（same_status）与重审边（`submitted`，ADM‑4 裁决后 admin 可走）之外，
      // 其余目标仍然一格不通 —— 本用例的「零写入」判据就落在这四个 reject 上
      if (to === 'yanked' || to === 'submitted') continue
      await expect(
        applyVersionTransition(database.db, version.id, to, actorOf('admin'), NOW),
      ).rejects.toMatchObject({ statusCode: 409 })
    }
    expect((await readVersion(version.id)).audit_status).toBe('yanked')
    expect(await auditRows(version.id)).toHaveLength(1)
  })

  it('yanked→submitted（重审，ADM‑4 裁决）：admin/system 可走，author/reviewer 403；重审会重置 submitted_at', async () => {
    const plugin = await factory().plugin()
    const author: AuditActor = { kind: 'author', userId: plugin.ownerUserId }

    // ① 作者/reviewer 拿不到这条边（403 transition_forbidden，而不是 409 not_allowed：
    //    边**存在**，只是这个入口没被授予 —— 两者的区分是「门开了但没给你钥匙」）
    const denied = await factory().pluginVersion(plugin, {
      version: '3.0.0',
      auditStatus: 'yanked',
    })
    for (const kind of ['author', 'reviewer'] as const) {
      await expect(
        applyVersionTransition(database.db, denied.id, 'submitted', actorOf(kind), NOW),
      ).rejects.toMatchObject({
        statusCode: 403,
        code: STATE_MACHINE_ERROR_CODES.transitionForbidden,
      })
    }
    expect((await readVersion(denied.id)).audit_status).toBe('yanked')

    // ② 管理面可走：状态变 submitted，`submitted_at` 重写为本次时刻（AD‑a 的等待时长从此刻算）
    //    admin 必须是**库里的真用户**：`audit_logs.actor_user_id` 有 `REFERENCES users(id)`，
    //    用 `actorOf()` 的占位 uuid 会在写审计时撞 FK（23503），那测的就不是状态机了。
    const adminUser = await factory().user({ role: 'admin' })
    const admin: AuditActor = { kind: 'admin', userId: adminUser.id }
    const reviewedAt = new Date(NOW.getTime() + 60_000)
    const result = await applyVersionTransition(
      database.db,
      denied.id,
      'submitted',
      admin,
      reviewedAt,
      // 与真实写点同一个名字（`domains/admin/review.ts` 的 `REVIEW_RESUBMIT_AUDIT_ACTION`
      // = `audit/index.ts` 的 `AUDIT_ACTIONS.reviewResubmit`）：这里验的是「动作名可覆盖」，
      // 覆盖值就用生产那一个，别再造第二个名字。
      { auditAction: 'review.resubmit' },
    )
    expect(result).toMatchObject({ from: 'yanked', to: 'submitted' })
    const after = await readVersion(denied.id)
    expect(after.audit_status).toBe('submitted')
    expect(after.submitted_at?.toISOString()).toBe(reviewedAt.toISOString())
    // 审计：新的一条（重审是一条真实迁移），动作名走 `auditAction` 覆盖
    const audits = await auditRows(denied.id)
    expect(audits.map((entry) => entry.action)).toEqual(['review.resubmit'])
    expect(audits[0]?.metadata).toMatchObject({ from: 'yanked', to: 'submitted' })
  })

  it('管理面 approved→yanked（AD‑e 下架）也被允许；版本不存在 ⇒ 404', async () => {
    const plugin = await factory().plugin()
    const version = await factory().pluginVersion(plugin, {
      version: '1.0.7',
      auditStatus: 'approved',
    })
    await applyVersionTransition(
      database.db,
      version.id,
      'yanked',
      { kind: 'admin', userId: (await factory().user({ role: 'admin' })).id },
      NOW,
    )
    expect((await readVersion(version.id)).audit_status).toBe('yanked')

    await expect(
      applyVersionTransition(
        database.db,
        '00000000-0000-4000-8000-000000000000',
        'submitted',
        actorOf('author'),
        NOW,
      ),
    ).rejects.toMatchObject({ statusCode: 404, code: STATE_MACHINE_ERROR_CODES.versionNotFound })
  })

  it('审计动作名可覆盖（审核面传 review.approve，ADM‑5 的接缝不靠改本文件）', async () => {
    const plugin = await factory().plugin()
    const version = await factory().pluginVersion(plugin, {
      version: '1.0.8',
      auditStatus: 'reviewing',
    })
    await applyVersionTransition(
      database.db,
      version.id,
      'approved',
      { kind: 'reviewer', userId: (await factory().user({ role: 'admin' })).id },
      NOW,
      { auditAction: 'review.approve' },
    )
    const audits = await auditRows(version.id)
    expect(audits).toHaveLength(1)
    expect(audits[0]?.action).toBe('review.approve')
    expect(audits[0]?.metadata).toMatchObject({ from: 'reviewing', to: 'approved' })
  })
})

describe('审核状态机 · 并发只有一个赢家（ADM‑1a③ 的条件更新）', () => {
  const database = useTestDatabase()
  const factory = () => createFactory(database.db)

  /** 轮询到「确实有一个事务被行锁挡住」为止（不靠 sleep 猜时序）。 */
  async function waitForBlockedSession(timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const [row] = await database.sql.unsafe<Array<{ n: number }>>(
        `select count(*)::int as n from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`,
      )
      if ((row?.n ?? 0) > 0) return
      if (Date.now() > deadline) {
        throw new Error('等不到被行锁挡住的事务：并发用例没有造出真正的竞争')
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  it('两个 draft→submitted 并发：先提交者赢，后到者条件更新 0 行 ⇒ 409 status_conflict', async () => {
    const plugin = await factory().plugin()
    const version = await factory().pluginVersion(plugin, {
      version: '2.0.0',
      auditStatus: 'draft',
    })
    const author: AuditActor = { kind: 'author', userId: plugin.ownerUserId }

    // 第一个事务把行锁拿在手里，先不提交 —— 第二个请求的 UPDATE 必然撞上锁
    let releaseFirst!: () => void
    const holdFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstUpdated!: () => void
    const firstHasRowLock = new Promise<void>((resolve) => {
      firstUpdated = resolve
    })

    const first = database.db.transaction(async (tx) => {
      const result = await applyVersionTransition(tx, version.id, 'submitted', author, NOW)
      firstUpdated()
      await holdFirst
      return result
    })

    await firstHasRowLock
    const second = applyVersionTransition(database.db, version.id, 'submitted', author, NOW).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    )
    await waitForBlockedSession()
    releaseFirst()

    const [firstResult, secondResult] = await Promise.all([first, second])

    expect(firstResult.from).toBe('draft')
    expect(firstResult.to).toBe('submitted')
    expect(secondResult.ok).toBe(false)
    if (secondResult.ok) throw new Error('并发迁移出现了两个成功者（条件更新没有兜住）')
    expect(secondResult.error).toBeInstanceOf(ApiError)
    expect(secondResult.error).toMatchObject({
      statusCode: 409,
      code: STATE_MACHINE_ERROR_CODES.statusConflict,
    })

    // 库里只有一次迁移的痕迹：状态 submitted + 恰好一条审计
    const [row] = await database.sql.unsafe<Array<{ audit_status: string; n: number }>>(
      `select v.audit_status,
              (select count(*)::int from public.audit_logs a
                -- audit_logs.target_id 是 text（target_type 多态），plugin_versions.id 是
                -- uuid ⇒ 必须显式 cast，否则 PG 报 "operator does not exist: text = uuid"
                where a.target_type = 'plugin_version' and a.target_id = v.id::text) as n
         from public.plugin_versions v where v.id = $1`,
      [version.id],
    )
    expect(row).toMatchObject({ audit_status: 'submitted', n: 1 })
  })
})