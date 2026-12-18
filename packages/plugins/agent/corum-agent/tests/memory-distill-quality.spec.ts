/**
 * 经验沉淀「什么不值得记」判据（memory-distill-quality.ts）单测。
 *
 * 用户报障（2026-12-17）：一次手动沉淀产出 122 条候选，大量是 PR/commit/CI/发版/
 * 任务动作流水（「PR #266 ... MERGED into main」「npm publish COMPLETED」）。
 *
 * 本文件钉住确定性收口（B 线）：
 *   ① 过程流水/任务动作/瞬时状态 ⇒ 剔除（`ephemeralReasonOf` 非 null）；
 *   ② 带耐用判据词的（lesson / never / root cause / 教训 / 必须…）即使含 PR 号也不剔；
 *   ③ 上限：按 importance → retention → 原顺序挑 top-N，kept 保留原顺序；
 *   ④ phase 文本如实带出被过滤/折叠的条数（不静默丢）。
 *
 * @module @corum/corum-agent/tests/memory-distill-quality
 */
import { describe, expect, it } from 'vitest'
import {
  candidatePhaseText,
  DISTILL_CANDIDATE_LIMIT,
  ephemeralReasonOf,
  isEphemeralFact,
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
})
