/**
 * 经验沉淀「什么不值得记」判据（memory-distill-quality.ts）单测。
 *
 * 用户报障（2026-12-17）：一次手动沉淀产出 122 条候选，大量是 PR/commit/CI/发版/
 * 任务动作流水（「PR #266 ... MERGED into main」「npm publish COMPLETED」）。
 * 用户澄清（2026-12-18）：**经验沉淀主要是方法论，记忆是 Agent 的记忆，不是项目记忆**。
 *
 * 本文件钉住确定性收口（B 线）：
 *   ① 过程流水/任务动作/瞬时状态 ⇒ 剔除（`ephemeralReasonOf` 非 null）；
 *   ② 带耐用判据词的（lesson / never / root cause / 教训 / 必须…）即使含 PR 号也不剔；
 *   ③ 项目事实（带项目锚点且无方法论判据词）⇒ 剔除（`isProjectFact`）；
 *   ④ 上限：按 importance → retention → 原顺序挑 top-N，kept 保留原顺序；
 *   ⑤ phase 文本如实带出被过滤/折叠的条数（不静默丢）。
 *
 * @module @corum/corum-agent/tests/memory-distill-quality
 */
import { describe, expect, it } from 'vitest'
import {
  candidatePhaseText,
  DISTILL_CANDIDATE_LIMIT,
  ephemeralReasonOf,
  isEphemeralFact,
  isProjectFact,
  refineDistilledFacts,
} from '../src/memory-distill-quality.ts'

const fact = (f: string, importance = 60, retention: 'temporary' | 'short' | 'long' | 'permanent' = 'long') => ({
  fact: f,
  importance,
  retention,
})

describe('ephemeralReasonOf / isEphemeralFact', () => {
  it.each([
    ['PR #266 (full port) was MERGED into main: merge commit 112d9c93', 'process-log'],
    ['npm publish for plugin-v0.9.0 COMPLETED and verified: tag cut on main, workflow run 49338520459 green', 'process-log'],
    ['README update COMPLETED and included in PR #266\'s diff (+54/−22)', 'process-log'],
    ['Branch cleanup EXECUTED per user-approved plan: 3 archive tags pushed to origin FIRST', 'process-log'],
    ['Post-Windows-fix live verification PASSED on macOS: :9333 verify instance renders 设置→数据管理', 'session-action'],
    ['corum v0.9.0 was released 2026-12-14 (GitHub release with 5 assets)', 'process-log'],
    ['Distill silent-failure defect still OPEN', 'transient-status'],
    ['plugin-v0.9.1 npm tag NOT cut and @corum/* npm packages NOT republished', 'transient-status'],
  ])('过程流水/动作日志被剔除：%s', (text, reason) => {
    expect(ephemeralReasonOf(text)).toBe(reason)
    expect(isEphemeralFact(text)).toBe(true)
  })

  it('带耐用判据词的事实不剔除（即使句中有 PR 号/日期）', () => {
    const durable = [
      'Lesson: npm publish workflow green ≠ package available. Always verify the tarball endpoint.',
      'CRITICAL build lesson (cost a failed fix): the dev-mode app loads the tsdown bundle lib/bridge.js, NOT tsc output.',
      'SOLVED: the 16 Windows CI failures in PR #266 were caused by sync/async realpath discrepancy — root cause is realpathSync.',
      'USER PREFERENCE: migration testing must use a separate/isolated working directory — never the user\'s real ~/.corum.',
      '切记：迁移测试必须用隔离目录，不要碰用户真实的 ~/.corum。',
      '根因：dev 态加载的是 tsdown bundle 而不是 tsc 输出。',
    ]
    for (const text of durable) {
      expect(ephemeralReasonOf(text), text).toBeNull()
      expect(isEphemeralFact(text), text).toBe(false)
    }
  })

  it('普通可复用事实/偏好不剔除', () => {
    for (const text of [
      'User prefers tabs over spaces.',
      'The project uses pnpm.',
      'Isolated-instance launch hazard (hard-won): the launch script defaults to port 9222 when only --home is passed.',
      'Data-form duality (critical for memory-distill code): real sessions store assistant text NESTED at data.message.content.',
    ]) {
      expect(isEphemeralFact(text), text).toBe(false)
    }
  })

  it('空/非字符串不剔除（不制造误伤）', () => {
    expect(ephemeralReasonOf('')).toBeNull()
    expect(ephemeralReasonOf('   ')).toBeNull()
    expect(ephemeralReasonOf(undefined as unknown as string)).toBeNull()
  })
})

describe('refineDistilledFacts 确定性收口', () => {
  it('剔除流水 + 保留可复用条目（kept 保持原顺序）', () => {
    const input = [
      fact('PR #266 was MERGED into main: merge commit 112d9c93', 60),
      fact('User prefers tabs over spaces.', 70),
      fact('README update COMPLETED and included in PR #266\'s diff', 35),
      fact('The project uses pnpm.', 55),
    ]
    const out = refineDistilledFacts(input)
    expect(out.kept.map(f => f.fact)).toEqual(['User prefers tabs over spaces.', 'The project uses pnpm.'])
    expect(out.droppedEphemeral).toHaveLength(2)
    expect(out.droppedEphemeral.map(d => d.reason)).toEqual(['process-log', 'process-log'])
    expect(out.droppedOverflow).toHaveLength(0)
  })

  it('超过上限 ⇒ 按 importance 降序挑 top-N（kept 仍原顺序），其余进 droppedOverflow', () => {
    const input = Array.from({ length: DISTILL_CANDIDATE_LIMIT + 5 }, (_, i) =>
      fact(`可复用事实 ${i}`, i < 10 ? 50 : 70))
    const out = refineDistilledFacts(input)
    expect(out.kept).toHaveLength(DISTILL_CANDIDATE_LIMIT)
    expect(out.droppedOverflow).toHaveLength(5)
    // 低重要度（50）的 10 条里只留 5 条（上限 30 - 高重要度 25 条）。
    expect(out.kept.filter(f => f.importance === 50)).toHaveLength(5)
    // kept 保持原顺序。
    const keptIdx = out.kept.map(f => input.findIndex(x => x === f))
    expect(keptIdx).toEqual([...keptIdx].sort((a, b) => a - b))
    // 被折叠的是低重要度的。
    expect(out.droppedOverflow.every(f => f.importance === 50)).toBe(true)
  })

  it('同 importance 时 retention 永久档优先', () => {
    const input = Array.from({ length: DISTILL_CANDIDATE_LIMIT + 1 }, (_, i) =>
      fact(`事实 ${i}`, 60, i === 0 ? 'permanent' : 'temporary'))
    const out = refineDistilledFacts(input)
    expect(out.kept.some(f => f.retention === 'permanent')).toBe(true)
    expect(out.droppedOverflow.every(f => f.retention === 'temporary')).toBe(true)
  })

  it('全部是流水 ⇒ kept 空、droppedEphemeral 全部', () => {
    const input = [
      fact('PR #266 was MERGED into main', 60),
      fact('Branch cleanup EXECUTED per plan', 40),
    ]
    const out = refineDistilledFacts(input)
    expect(out.kept).toHaveLength(0)
    expect(out.droppedEphemeral).toHaveLength(2)
  })

  it('项目事实（带项目锚点 + 无方法论判据词）⇒ droppedProjectFacts', () => {
    const input = [
      fact('@deepseek-ai/dsh-session-persistence-jsonl 的 0.2.1-rc.3 API 形态：导出从类默认导出改为 Cordis 插件形态', 65),
      fact('packages/desktop/src/host/default-session-directory-files.ts 现在使用 realpathSync.native', 60),
    ]
    const out = refineDistilledFacts(input)
    expect(out.kept).toHaveLength(0)
    expect(out.droppedProjectFacts).toHaveLength(2)
    expect(out.droppedEphemeral).toHaveLength(0)
  })

  it('挂着项目锚点但承载方法论判据的教训不误伤', () => {
    const input = [
      fact('跨平台路径语义硬教训（Windows）：同步与异步 realpath 混用会致路径校验恒假 —— 路径比较两侧必须用同一解析方式', 90),
      fact('memory-distill 模块测试陷阱（改该模块必踩）：在提炼循环内加 await persistJob(job) 会因 ENOENT 炸掉整个 job，落盘只能在 finally 统一做一次', 65),
    ]
    const out = refineDistilledFacts(input)
    expect(out.kept).toHaveLength(2)
    expect(out.droppedProjectFacts).toHaveLength(0)
  })

  it('空输入 / limit=0 边界', () => {
    expect(refineDistilledFacts([]).kept).toEqual([])
    const out = refineDistilledFacts([fact('可复用', 80)], 0)
    expect(out.kept).toHaveLength(0)
    expect(out.droppedOverflow).toHaveLength(1)
  })

  it('不修改入参（纯函数）', () => {
    const input = [fact('b', 50), fact('a', 80)]
    const snapshot = input.map(x => ({ ...x }))
    refineDistilledFacts(input)
    expect(input).toEqual(snapshot)
  })
})

describe('candidatePhaseText', () => {
  it('无过滤无折叠 ⇒ 与旧文本逐字一致', () => {
    expect(candidatePhaseText(3, 0, 0)).toBe('已产出 3 条候选')
  })

  it('有过滤/折叠 ⇒ 如实带数量（不静默丢）', () => {
    expect(candidatePhaseText(30, 66, 26)).toBe('已产出 30 条候选（另有 66 条过程型/流水已过滤，26 条超出上限已折叠）')
    expect(candidatePhaseText(0, 5, 0)).toBe('无可沉淀内容（另有 5 条过程型/流水已过滤）')
  })

  it('项目事实过滤如实带上（2026-12-18 新口径）', () => {
    expect(candidatePhaseText(29, 0, 0, 1)).toBe('已产出 29 条候选（另有 1 条项目事实已过滤）')
    expect(candidatePhaseText(0, 3, 2, 1)).toBe('无可沉淀内容（另有 3 条过程型/流水已过滤，1 条项目事实已过滤，2 条超出上限已折叠）')
  })
})

describe('isProjectFact（记忆是 Agent 的方法论，不是项目记忆）', () => {
  it('带项目锚点 + 无方法论判据 ⇒ 是项目事实', () => {
    for (const text of [
      '@deepseek-ai/dsh-session-persistence-jsonl 的 0.2.1-rc.3 API 形态：导出改为 Cordis 插件形态',
      'PR #266 was MERGED into main（这条会先被 ephemeral 拦，但作为项目锚点也成立）',
      'feat/default-session-directory-migration 分支改了 3 个文件',
      'LightTable 用了 createPortal，位于 packages/plugins/agent/corum-memory/src/client/LightTable.tsx',
      'distill-jobs 目录里有 122 个候选',
    ]) {
      expect(isProjectFact(text), text).toBe(true)
    }
  })

  it('带方法论判据词 ⇒ 不是项目事实（不误伤教训）', () => {
    for (const text of [
      'Windows 路径校验必须用同一解析方式 —— realpathSync 与异步 realpath 混用会恒假',
      '测试陷阱：在提炼循环内 persistJob 会因 ENOENT 炸掉整个 job，落盘只能在 finally 做',
      'Lesson: verify the registry tarball endpoint rather than trusting workflow green',
      '切记：不要手打长路径，必须从工具输出复制',
    ]) {
      expect(isProjectFact(text), text).toBe(false)
    }
  })

  it('纯方法论/偏好（无项目锚点）⇒ false；空串 ⇒ false', () => {
    expect(isProjectFact('User prefers tabs over spaces.')).toBe(false)
    expect(isProjectFact('')).toBe(false)
    expect(isProjectFact(undefined as unknown as string)).toBe(false)
  })
})
