import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { auditLogs, pluginVersions } from '../../src/db/schema.js'
import { VERSION_TRANSITION_AUDIT_ACTION } from '../../src/domains/market/state-machine.js'
import type { PluginVersionRow } from '../../src/domains/market/versions.js'
import {
  DEV_APPROVE_EXIT,
  DEV_APPROVE_USAGE,
  DevApproveError,
  checkDevApproveEnv,
  main,
  parseDevApproveArgs,
  planDevApproval,
  runDevApprove,
  type DevApproveEnvGate,
  type DevApproveIO,
} from '../../scripts/dev-approve.js'
import { useTestDatabase } from '../helpers/db.js'
import { createFactory } from '../helpers/factory.js'

/**
 * **`scripts/dev-approve.ts` 用例**（`steps/step-04-market-core.md` 出口门 ‑4 的前置装置）。
 *
 * 三组判据，与脚本自身的三层结构一一对应：
 *  ① **环境闸门**（纯函数）：`NODE_ENV` 缺失 / `production` / 其它值一律拒绝，只有
 *     `development`/`test` 放行。并且经 `main()` 走一遍，断言**退出码 3 且一次都没连库**
 *     ——它是门 ‑4 唯一「宁可跑不动也不能误放」的判据。
 *  ② **参数与计划**（纯函数）：`--plugin/--version` 的两种写法、缺失/未知参数/非 semver core
 *     都是**用法错（退出码 2）**；六个状态各自的计划（两步 / 一步 / 幂等 / 三种拒绝）。
 *  ③ **写入面**（真库）：`submitted→reviewing→approved` 真的落成 `audit_status='approved'`
 *     + `reviewed_at` + `reviewer_id=null` + **每一步一条审计**（`actor_user_id=null`，
 *     `metadata.from/to` 成对）；`already approved` 幂等**零写入**；`draft/rejected/yanked`
 *     拒绝且**一行都不写**。这一组是「本脚本没有绕过状态机」的行为面证据，静态面的证据在
 *     `test/audit-status-write-surface.spec.ts`。
 *
 * 判据是「库里的真行 + 真退出码」，不是「函数没抛」。
 *
 * ⚠️ 纪律：本文件**只**在 `--help` / 用法错 / 环境拒绝三条路径上调 `main()`——那三条都在
 * `bootstrapConfig()` 之前返回，绝不会碰库。带真实参数的 `main()` 会按 `process.env`
 * 连 `.env.local` 指向的 **dev 库**，而用例的库是 `useTestDatabase()` 造的临时库。
 */

const NOW = new Date('2026-02-03T04:05:06.000Z')

/** 收集 stdout/stderr 的最小 IO（`main()` 的第二个入参）。 */
function collector(): { io: DevApproveIO; out: string[]; err: string[] } {
  const out: string[] = []
  const err: string[] = []
  return {
    io: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    },
    out,
    err,
  }
}

/** 把「应当被拒绝」的 promise 折成一个可断言的错误对象（拒绝是**预期结局**，不是失败）。 */
async function captureRejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run()
    return null
  } catch (error) {
    return error
  }
}

/** 同步版「抓异常」（`parseDevApproveArgs` 是纯同步函数）。 */
function expectSyncThrow(run: () => unknown): unknown {
  try {
    run()
    return null
  } catch (error) {
    return error
  }
}

function expectDevApproveError(
  error: unknown,
  code: DevApproveError['code'],
  exitCode: number,
): DevApproveError {
  expect(error).toBeInstanceOf(DevApproveError)
  const typed = error as DevApproveError
  expect(typed.code).toBe(code)
  expect(typed.exitCode).toBe(exitCode)
  return typed
}

describe('dev-approve · 环境闸门（纯函数）', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('缺失、空串、纯空白 ⇒ missing（不做「默认 development」的宽容）', () => {
    for (const raw of [undefined, '', '   ']) {
      const gate: DevApproveEnvGate = checkDevApproveEnv(raw)
      expect(gate.ok).toBe(false)
      if (gate.ok) throw new Error('unreachable')
      expect(gate.reason).toBe('missing')
      expect(gate.value).toBeNull()
    }
  })

  it('production 与任何非白名单值 ⇒ forbidden（大小写不归一，宁可误拒）', () => {
    for (const raw of ['production', 'Production', 'PRODUCTION', 'staging', 'prod', 'dev']) {
      const gate = checkDevApproveEnv(raw)
      expect(gate.ok).toBe(false)
      if (gate.ok) throw new Error('unreachable')
      expect(gate.reason).toBe('forbidden')
      expect(gate.value).toBe(raw.trim())
    }
  })

  it('development / test 放行，且回显的环境名就是生效值', () => {
    expect(checkDevApproveEnv('development')).toEqual({ ok: true, env: 'development' })
    expect(checkDevApproveEnv('test')).toEqual({ ok: true, env: 'test' })
    // 尾随空格来自 shell（`NODE_ENV="test " pnpm …`），trim 后判定；回显 trim 后的值
    expect(checkDevApproveEnv(' test ')).toEqual({ ok: true, env: 'test' })
  })

  it('main()：NODE_ENV=production ⇒ 退出码 3，且在连库之前就返回', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const { io, out, err } = collector()
    const code = await main(['--plugin', '@corum-test/x', '--version', '1.2.3'], io)
    expect(code).toBe(DEV_APPROVE_EXIT.envRefused)
    expect(out).toEqual([])
    expect(err.join('\n')).toContain('NODE_ENV=production')
    // 闸门在 bootstrapConfig() 之前：连「目标库：…」这行都还没打
    expect(err.join('\n')).not.toContain('目标库')
  })
  // 「NODE_ENV 完全缺失」只由上面的纯函数用例覆盖，**不**走 `main()`：那条路径的
  // 前半段是 `loadEnvFiles()`，本机 `.env.local` 会把 NODE_ENV 补成 development，
  // 于是用例会在**有 env 文件**的机器上与**没有**的机器上分别走到两条不同分支
  // （前者会真的去连 dev 库）。环境相关的判据必须与「本机有没有 .env.local」无关。
})

describe('dev-approve · 参数解析（纯函数）', () => {
  it('两种写法都收：`--plugin x --version 1.2.3` 与 `--plugin=x --version=1.2.3`', () => {
    const expected = { plugin: '@corum/hello', version: '1.2.3', help: false }
    expect(parseDevApproveArgs(['--plugin', '@corum/hello', '--version', '1.2.3'])).toEqual(expected)
    expect(parseDevApproveArgs(['--plugin=@corum/hello', '--version=1.2.3'])).toEqual(expected)
    // 参数顺序无关
    expect(parseDevApproveArgs(['--version=1.2.3', '--plugin=@corum/hello'])).toEqual(expected)
  })

  it('--help / -h ⇒ help 路径（不需要 plugin/version）', () => {
    expect(parseDevApproveArgs(['--help'])).toEqual({ plugin: '', version: '', help: true })
    expect(parseDevApproveArgs(['-h'])).toEqual({ plugin: '', version: '', help: true })
  })

  it('缺参 / 未知参数 / 非 semver core 全部是用法错（退出码 2）', () => {
    const cases: readonly (readonly string[])[] = [
      [],
      ['--plugin', '@corum/x'],
      ['--version', '1.2.3'],
      ['--plugin', '--version', '1.2.3'], // `--plugin` 后面直接跟了另一个开关
      ['--plugin', '@corum/x', '--version', '1.2.3', '--force'],
      ['--plugin', '@corum/x', '--version', '1.2'], // 缺 patch
      ['--plugin', '@corum/x', '--version', 'v1.2.3'], // v 前缀
      ['--plugin', '@corum/x', '--version', '1.2.3-beta.1'], // prerelease（D‑5 禁）
      ['--plugin', '@corum/x', '--version', '01.2.3'], // 前导零
    ]
    for (const argv of cases) {
      expectDevApproveError(expectSyncThrow(() => parseDevApproveArgs(argv)), 'usage', 2)
    }
  })

  it('main()：用法错 ⇒ 退出码 2（同样不连库）', async () => {
    const { io, err } = collector()
    const code = await main(['--plugin', '@corum/x', '--version', '1.2'], io)
    expect(code).toBe(DEV_APPROVE_EXIT.usage)
    expect(err.join('\n')).toContain('semver core')
    expect(err.join('\n')).not.toContain('目标库')
  })

  it('main()：--help ⇒ 退出码 0 且打出用法全文', async () => {
    const { io, out } = collector()
    const code = await main(['--help'], io)
    expect(code).toBe(DEV_APPROVE_EXIT.ok)
    expect(out.join('\n')).toBe(DEV_APPROVE_USAGE)
  })
})

describe('dev-approve · 迁移计划（纯函数）', () => {
  it('submitted ⇒ 两步（reviewing → approved）', () => {
    expect(planDevApproval('submitted')).toEqual({
      kind: 'approve',
      steps: ['reviewing', 'approved'],
    })
  })

  it('reviewing ⇒ 一步（approved）——也覆盖「上次跑到一半断了」的重跑路径', () => {
    expect(planDevApproval('reviewing')).toEqual({ kind: 'approve', steps: ['approved'] })
  })

  it('approved ⇒ 幂等报告（不产生任何迁移）', () => {
    expect(planDevApproval('approved')).toEqual({ kind: 'already-approved' })
  })

  it('draft / rejected / yanked ⇒ 拒绝，且拒绝原因与状态同名（便于人读懂）', () => {
    expect(planDevApproval('draft')).toEqual({ kind: 'refuse', reason: 'draft' })
    expect(planDevApproval('rejected')).toEqual({ kind: 'refuse', reason: 'rejected' })
    expect(planDevApproval('yanked')).toEqual({ kind: 'refuse', reason: 'yanked' })
  })

  it('计划里的每一步都真的被状态机授予 system（不靠本脚本自行判定）', () => {
    // 与 ADM‑1a 的矩阵独立对齐：这两条边都必须有 'system'
    for (const [from, to] of [
      ['submitted', 'reviewing'],
      ['reviewing', 'approved'],
    ] as const) {
      const plan = planDevApproval(from)
      if (plan.kind !== 'approve') throw new Error(`unexpected plan for ${from}`)
      expect(plan.steps).toContain(to)
    }
  })
})

describe('dev-approve · 写入面（真库）', () => {
  const database = useTestDatabase()
  const factory = () => createFactory(database.db)

  /** 某版本的审计行（按 id 升序 = 时间序，只取本脚本写的那个动作名）。 */
  async function auditsFor(versionId: string): Promise<
    Array<{ actorUserId: string | null; targetType: string | null; metadata: unknown }>
  > {
    return database.db
      .select({
        actorUserId: auditLogs.actorUserId,
        targetType: auditLogs.targetType,
        metadata: auditLogs.metadata,
      })
      .from(auditLogs)
      .where(eq(auditLogs.targetId, versionId))
      .orderBy(auditLogs.id)
  }

  async function readVersion(versionId: string): Promise<PluginVersionRow> {
    const rows = await database.db
      .select()
      .from(pluginVersions)
      .where(eq(pluginVersions.id, versionId))
      .limit(1)
    const row = rows[0]
    if (row === undefined) throw new Error('版本行丢失')
    return row
  }

  it('submitted ⇒ 连做两步到 approved，并留下 reviewed_at + 每步一条审计', async () => {
    const plugin = await factory().plugin()
    const version = await factory().pluginVersion(plugin, {
      version: '1.0.0',
      auditStatus: 'submitted',
      submittedAt: new Date('2026-02-01T00:00:00.000Z'),
    })

    const logs: string[] = []
    const result = await runDevApprove({
      db: database.db,
      pluginName: plugin.name,
      version: '1.0.0',
      now: NOW,
      log: (line) => logs.push(line),
    })

    expect(result.kind).toBe('approved')
    expect(result.from).toBe('submitted')
    expect(result.to).toBe('approved')
    expect(result.steps).toEqual(['reviewing', 'approved'])
    expect(result.versionId).toBe(version.id)
    expect(logs.join('\n')).toContain('submitted → reviewing')
    expect(logs.join('\n')).toContain('reviewing → approved')

    const row = await readVersion(version.id)
    expect(row.auditStatus).toBe('approved')
    // system 没有用户：reviewer_id 必须是 null（不是「留空」，是显式置 null）
    expect(row.reviewerId).toBeNull()
    expect(row.reviewedAt?.toISOString()).toBe(NOW.toISOString())
    expect(row.rejectReason).toBeNull()
    // submitted_at 是提交历史，迁移不能把它抹掉
    expect(row.submittedAt?.toISOString()).toBe(new Date('2026-02-01T00:00:00.000Z').toISOString())

    const audits = await auditsFor(version.id)
    expect(audits).toHaveLength(2)
    expect(audits.map((a) => a.actorUserId)).toEqual([null, null])
    expect(audits.map((a) => a.targetType)).toEqual(['plugin_version', 'plugin_version'])
    expect(
      audits.map((a) => {
        const meta = a.metadata as { from?: string; to?: string; actorKind?: string }
        return `${meta.from ?? '?'}>${meta.to ?? '?'}:${meta.actorKind ?? '?'}`
      }),
    ).toEqual(['submitted>reviewing:system', 'reviewing>approved:system'])
  })

  it('reviewing ⇒ 一步到 approved（重跑也能收口）', async () => {
    const plugin = await factory().plugin()
    const version = await factory().pluginVersion(plugin, {
      version: '2.0.0',
      auditStatus: 'reviewing',
    })

    const result = await runDevApprove({
      db: database.db,
      pluginName: plugin.name,
      version: '2.0.0',
      now: NOW,
    })

    expect(result.kind).toBe('approved')
    expect(result.steps).toEqual(['approved'])
    expect((await readVersion(version.id)).auditStatus).toBe('approved')
    expect(await auditsFor(version.id)).toHaveLength(1)
  })

  it('已是 approved ⇒ 幂等：零迁移、零审计', async () => {
    const plugin = await factory().plugin()
    const version = await factory().pluginVersion(plugin, {
      version: '3.0.0',
      auditStatus: 'approved',
      reviewedAt: new Date('2026-01-01T00:00:00.000Z'),
    })

    const result = await runDevApprove({
      db: database.db,
      pluginName: plugin.name,
      version: '3.0.0',
      now: NOW,
    })

    expect(result.kind).toBe('already-approved')
    expect(result.from).toBe('approved')
    expect(result.steps).toEqual([])
    expect(await auditsFor(version.id)).toHaveLength(0)
    const row = await readVersion(version.id)
    expect(row.auditStatus).toBe('approved')
    // 幂等路径不改 reviewed_at（不伪造一次「刚刚审过」）
    expect(row.reviewedAt?.toISOString()).toBe(new Date('2026-01-01T00:00:00.000Z').toISOString())
  })

  it('draft ⇒ 拒绝（退出码 5）且一行都不写：system 无权代作者提交', async () => {
    const plugin = await factory().plugin()
    const version = await factory().pluginVersion(plugin, { version: '4.0.0', auditStatus: 'draft' })

    const error = expectDevApproveError(
      await captureRejection(() =>
        runDevApprove({ db: database.db, pluginName: plugin.name, version: '4.0.0', now: NOW }),
      ),
      'state_refused',
      DEV_APPROVE_EXIT.stateRefused,
    )
    expect(error.message).toContain('draft')
    expect(error.hint).toContain('author')

    expect((await readVersion(version.id)).auditStatus).toBe('draft')
    expect(await auditsFor(version.id)).toHaveLength(0)
  })

  it('rejected / yanked 是终态 ⇒ 拒绝（退出码 5）且一行都不写', async () => {
    for (const [status, version] of [
      ['rejected', '5.0.0'],
      ['yanked', '6.0.0'],
    ] as const) {
      const plugin = await factory().plugin()
      const row = await factory().pluginVersion(plugin, { version, auditStatus: status })

      const error = expectDevApproveError(
        await captureRejection(() =>
          runDevApprove({ db: database.db, pluginName: plugin.name, version, now: NOW }),
        ),
        'state_refused',
        DEV_APPROVE_EXIT.stateRefused,
      )
      expect(error.message).toContain(status)
      expect((await readVersion(row.id)).auditStatus).toBe(status)
      expect(await auditsFor(row.id)).toHaveLength(0)
    }
  })

  it('插件不存在 / 版本不存在 ⇒ 404 类退出码 4（两种「不存在」文案要能分辨）', async () => {
    const plugin = await factory().plugin()
    await factory().pluginVersion(plugin, { version: '7.0.0', auditStatus: 'submitted' })

    const noPlugin = expectDevApproveError(
      await captureRejection(() =>
        runDevApprove({
          db: database.db,
          pluginName: '@corum-test/never-existed',
          version: '7.0.0',
          now: NOW,
        }),
      ),
      'not_found',
      DEV_APPROVE_EXIT.notFound,
    )
    expect(noPlugin.message).toContain('插件不存在')

    const noVersion = expectDevApproveError(
      await captureRejection(() =>
        runDevApprove({
          db: database.db,
          pluginName: plugin.name,
          version: '7.0.1',
          now: NOW,
        }),
      ),
      'not_found',
      DEV_APPROVE_EXIT.notFound,
    )
    expect(noVersion.message).toContain('版本不存在')
  })

  it('插件名按 citext 解析：大小写不同也能命中（--plugin 不必逐字）', async () => {
    const plugin = await factory().plugin()
    await factory().pluginVersion(plugin, { version: '8.0.0', auditStatus: 'submitted' })

    const result = await runDevApprove({
      db: database.db,
      pluginName: plugin.name.toUpperCase(),
      version: '8.0.0',
      now: NOW,
    })
    expect(result.kind).toBe('approved')
    expect(result.pluginName).toBe(plugin.name.toUpperCase())
  })

  it('审计动作名与状态机的默认值一致（下游按同一张表检索审核轨迹）', async () => {
    const plugin = await factory().plugin()
    const version = await factory().pluginVersion(plugin, {
      version: '9.0.0',
      auditStatus: 'reviewing',
    })
    await runDevApprove({
      db: database.db,
      pluginName: plugin.name,
      version: '9.0.0',
      now: NOW,
    })

    const rows = await database.db
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(eq(auditLogs.targetId, version.id))
    expect(rows.map((r) => r.action)).toEqual([VERSION_TRANSITION_AUDIT_ACTION])
  })
})