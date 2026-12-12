/**
 * A 写入方（会话沉淀器）的测试 —— 纯函数判据 + 编排行为。
 *
 * 覆盖三件事：
 *   ① **分档判据**（纯函数）：低于阈值直写 / 高于等于阈值复核；边界归属。
 *   ② **闸门**（纯函数）：未开启 / 未配模型 / 无内容 ⇒ 静默不跑。
 *   ③ **编排**（真实 runAutoWriterOnTurnEnd）：直写落 putFact、待复核建 job、
 *      常驻条事件只在真写了东西时发、失败静默降级。
 *
 * @module corum-agent/tests/memory-auto-writer
 */

import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  buildOutcome,
  isNoopOutcome,
  shouldRunAutoWriter,
  splitByImportance,
} from '../src/memory-auto-writer.ts'
import { runAutoWriterOnTurnEnd, type DistilledFact } from '../src/memory-distill.ts'

// ── ① 分档判据（纯函数）────────────────────────────────────────────────────

const fact = (f: string, importance: number): DistilledFact => ({
  fact: f,
  importance,
  retention: 'short',
})

describe('splitByImportance 分档', () => {
  it('★ 低于阈值 ⇒ 直写；高于等于阈值 ⇒ 复核', () => {
    const split = splitByImportance([fact('低', 69), fact('高', 71)], 70)
    expect(split.direct.map(f => f.fact)).toEqual(['低'])
    expect(split.review.map(f => f.fact)).toEqual(['高'])
  })

  it('★ 边界：等于阈值归「复核」（阈值语义 = 多重要才算重要）', () => {
    // 放过去会让「阈值 70」实际等于「阈值 71」。
    const split = splitByImportance([fact('正好', 70)], 70)
    expect(split.direct).toHaveLength(0)
    expect(split.review).toHaveLength(1)
  })

  it('阈值 0 ⇒ 全部复核（最保守：任何重要度都要人看）', () => {
    // 判据是 `importance >= threshold ⇒ 复核`，所以阈值越低复核越多。
    const split = splitByImportance([fact('a', 0), fact('b', 100)], 0)
    expect(split.direct).toHaveLength(0)
    expect(split.review).toHaveLength(2)
  })

  it('阈值 100 ⇒ 只有满分才复核，其余直写（最激进）', () => {
    const split = splitByImportance([fact('a', 99), fact('b', 100)], 100)
    expect(split.direct.map(f => f.fact)).toEqual(['a'])
    expect(split.review.map(f => f.fact)).toEqual(['b'])
  })

  it('保持原顺序（不重排）', () => {
    const split = splitByImportance([fact('a', 10), fact('b', 90), fact('c', 20), fact('d', 80)], 70)
    expect(split.direct.map(f => f.fact)).toEqual(['a', 'c'])
    expect(split.review.map(f => f.fact)).toEqual(['b', 'd'])
  })

  it('空输入 ⇒ 两边都空', () => {
    const split = splitByImportance([], 70)
    expect(split.direct).toHaveLength(0)
    expect(split.review).toHaveLength(0)
  })
})

describe('buildOutcome / isNoopOutcome', () => {
  it('汇总条数自洽（total = direct + review）', () => {
    const split = splitByImportance([fact('a', 10), fact('b', 20), fact('c', 90)], 70)
    const outcome = buildOutcome(split, 2, 0)
    expect(outcome).toEqual({ written: 2, rejected: 0, reviewCount: 1, total: 3 })
  })

  it('★ 什么都没发生 ⇒ noop（不打扰用户）', () => {
    expect(isNoopOutcome({ written: 0, rejected: 0, reviewCount: 0, total: 0 })).toBe(true)
  })

  it('★ 只要有任何一项有量就不是 noop（待复核也要让用户知道）', () => {
    expect(isNoopOutcome({ written: 0, rejected: 0, reviewCount: 1, total: 1 })).toBe(false)
    expect(isNoopOutcome({ written: 0, rejected: 1, reviewCount: 0, total: 1 })).toBe(false)
    expect(isNoopOutcome({ written: 1, rejected: 0, reviewCount: 0, total: 1 })).toBe(false)
  })
})

// ── ② 闸门（纯函数）─────────────────────────────────────────────────────────

describe('shouldRunAutoWriter 闸门', () => {
  const on = { autoWriterEnabled: true, distillModel: { provider: 'p', model: 'm' } }

  it('★ 全部满足 ⇒ 跑', () => {
    expect(shouldRunAutoWriter(on, '有内容')).toBe(true)
  })

  it('★ 默认关闭 ⇒ 不跑', () => {
    expect(shouldRunAutoWriter({ ...on, autoWriterEnabled: false }, '有内容')).toBe(false)
  })

  it('★ 未配记忆专用模型 ⇒ 不跑（否则会静默回落全局默认模型）', () => {
    expect(shouldRunAutoWriter({ autoWriterEnabled: true, distillModel: null }, '有内容')).toBe(false)
    expect(shouldRunAutoWriter({ autoWriterEnabled: true, distillModel: undefined }, '有内容')).toBe(false)
  })

  it('★ 无内容 / 纯空白 ⇒ 不跑（省一次 LLM 调用）', () => {
    expect(shouldRunAutoWriter(on, '')).toBe(false)
    expect(shouldRunAutoWriter(on, '   \n\t ')).toBe(false)
  })

  it('三个条件任一不满足都不跑（不是「有一个满足就够」）', () => {
    expect(shouldRunAutoWriter({ autoWriterEnabled: false, distillModel: null }, '')).toBe(false)
  })
})

// ── ③ 编排（真实 runAutoWriterOnTurnEnd）────────────────────────────────────

/** 造一条会话事件（按 type 造最小 data）。 */
function ev(type: string, seq: number, data: unknown): SessionEvent {
  return { seq, type, data, time: 1700000000000 } as unknown as SessionEvent
}

/** 一轮正常结束的最小事件序列：turn 1（应被读取）与 turn 2。 */
function twoTurnEvents(): readonly SessionEvent[] {
  return [
    ev('turn/start', 1, { turn: 1 }),
    ev('user/message', 2, { content: [{ type: 'text', text: '第一轮问题' }] }),
    ev('assistant/message', 3, { turn: 1, step: 0, message: { content: [{ type: 'text', text: '第一轮回答' }] } }),
    ev('turn/end', 4, { turn: 1, reason: { kind: 'completed' } }),
    ev('turn/start', 5, { turn: 2 }),
    ev('user/message', 6, { content: [{ type: 'text', text: '第二轮问题' }] }),
    ev('assistant/message', 7, { turn: 2, step: 0, message: { content: [{ type: 'text', text: '第二轮回答' }] } }),
    ev('turn/end', 8, { turn: 2, reason: { kind: 'completed' } }),
  ]
}

function makeCtx(opts: {
  llmOutput: string
  events?: readonly SessionEvent[]
  rejectFacts?: readonly string[]
  throwOnPut?: boolean
}): {
  ctx: Context
  putCalls: Array<{ fact: string; importance?: number; retention?: string; source?: string; author: string }>
  emitted: Array<{ type: string; payload: unknown }>
  llmRequests: Array<{ provider?: string; model?: string }>
} {
  const putCalls: Array<{ fact: string; importance?: number; retention?: string; source?: string; author: string }> = []
  const emitted: Array<{ type: string; payload: unknown }> = []
  const llmRequests: Array<{ provider?: string; model?: string }> = []
  const reject = new Set(opts.rejectFacts ?? [])

  const llm = {
    stream: async function* (request: unknown) {
      const r = request as { provider?: string; model?: string }
      llmRequests.push({ provider: r.provider, model: r.model })
      yield { type: 'block-end', index: 0, block: { type: 'text', text: opts.llmOutput } }
    },
  }
  const memory = {
    async putFact(input: { fact: string; importance?: number; retention?: string; source?: string; author: string }) {
      if (opts.throwOnPut === true) throw new Error('putFact boom')
      putCalls.push(input)
      return { rejected: reject.has(input.fact) ? [input.fact] : [] }
    },
    async deleteBySource() { return 0 },
  }
  const persistence = {
    list: async () => [],
    open: async (_id: unknown, _mode: 'read') => ({
      read: async () => ({ events: opts.events ?? twoTurnEvents() }),
      close: async () => {},
    }),
  }
  const ctx = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'global', model: 'global-model' }) },
    get(name: string): unknown {
      if (name === 'llm') return llm
      if (name === 'memory') return memory
      if (name === 'sessionPersistence') return persistence
      return undefined
    },
    emit(type: string, payload?: unknown) { emitted.push({ type, payload }) },
  }
  return { ctx: ctx as unknown as Context, putCalls, emitted, llmRequests }
}

const baseConfig = {
  autoWriterEnabled: true,
  autoWriterReviewThreshold: 70,
  autoWriterNotify: true,
  distillModel: { provider: 'memory-provider', model: 'memory-model' },
}

/** 等 fire-and-forget 的异步体跑完。 */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0))
}

describe('runAutoWriterOnTurnEnd 编排', () => {
  it('★ 低于阈值直写 putFact，高于等于阈值建 job（不进 putFact）', async () => {
    process.env.CORUM_HOME = mkdtempSync(join(tmpdir(), 'corum-aw-'))
    process.env.DSH_HOME = process.env.CORUM_HOME
    const { ctx, putCalls, emitted } = makeCtx({
      llmOutput: JSON.stringify([
        { fact: '低重要度事实', importance: 40, retention: 'short' },
        { fact: '高重要度事实', importance: 90, retention: 'permanent' },
      ]),
    })
    runAutoWriterOnTurnEnd(ctx, { sessionId: 'sess-1', turn: 1, config: baseConfig })
    await settle()

    expect(putCalls).toHaveLength(1)
    expect(putCalls[0]!.fact).toBe('低重要度事实')
    expect(putCalls[0]!.importance).toBe(40)
    expect(putCalls[0]!.retention).toBe('short')
    expect(putCalls[0]!.author).toBe('agent:sess-1')
    // 待复核那条走候选流程（distill/completed），不在 putCalls 里。
    const completed = emitted.filter(e => e.type === 'corum/distill/completed')
    expect(completed).toHaveLength(1)
    expect((completed[0]!.payload as { factCount: number }).factCount).toBe(1)
  })

  it('★ 直写后发 corum/memory/auto-written（常驻条数据源）', async () => {
    process.env.CORUM_HOME = mkdtempSync(join(tmpdir(), 'corum-aw-'))
    process.env.DSH_HOME = process.env.CORUM_HOME
    const { ctx, emitted } = makeCtx({
      llmOutput: JSON.stringify([{ fact: '直写一条', importance: 30, retention: 'short' }]),
    })
    runAutoWriterOnTurnEnd(ctx, { sessionId: 'sess-1', turn: 1, config: baseConfig })
    await settle()

    const autoWritten = emitted.filter(e => e.type === 'corum/memory/auto-written')
    expect(autoWritten).toHaveLength(1)
    expect(autoWritten[0]!.payload).toEqual({ sessionId: 'sess-1', written: 1, rejected: 0, reviewCount: 0 })
  })

  it('★ 只取目标轮次的内容（不把别的轮次喂给 LLM）', async () => {
    process.env.CORUM_HOME = mkdtempSync(join(tmpdir(), 'corum-aw-'))
    process.env.DSH_HOME = process.env.CORUM_HOME
    const seen: string[] = []
    const { ctx } = makeCtx({ llmOutput: '[]' })
    // 换成能记录 system/messages 的 llm。
    const orig = (ctx.get as (n: string) => unknown).bind(ctx)
    ;(ctx as unknown as { get: (n: string) => unknown }).get = (name: string) => {
      if (name !== 'llm') return orig(name)
      return {
        stream: async function* (request: unknown) {
          const r = request as { messages?: Array<{ content?: Array<{ text?: string }> }> }
          seen.push((r.messages?.[0]?.content?.[0]?.text ?? ''))
          yield { type: 'block-end', index: 0, block: { type: 'text', text: '[]' } }
        },
      }
    }
    runAutoWriterOnTurnEnd(ctx, { sessionId: 'sess-1', turn: 2, config: baseConfig })
    await settle()

    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain('第二轮问题')
    expect(seen[0]).toContain('第二轮回答')
    // 第一轮不该出现在输入里。
    expect(seen[0]).not.toContain('第一轮问题')
    expect(seen[0]).not.toContain('第一轮回答')
  })

  it('★ 用记忆专用模型，不回落全局默认', async () => {
    process.env.CORUM_HOME = mkdtempSync(join(tmpdir(), 'corum-aw-'))
    process.env.DSH_HOME = process.env.CORUM_HOME
    const { ctx, llmRequests } = makeCtx({ llmOutput: '[]' })
    runAutoWriterOnTurnEnd(ctx, { sessionId: 'sess-1', turn: 1, config: baseConfig })
    await settle()
    expect(llmRequests).toEqual([{ provider: 'memory-provider', model: 'memory-model' }])
  })

  it('★ 未开启 ⇒ 完全不跑（不读会话、不调 LLM、不 emit）', async () => {
    const { ctx, putCalls, emitted, llmRequests } = makeCtx({
      llmOutput: JSON.stringify([{ fact: 'x', importance: 10, retention: 'short' }]),
    })
    runAutoWriterOnTurnEnd(ctx, {
      sessionId: 'sess-1', turn: 1, config: { ...baseConfig, autoWriterEnabled: false },
    })
    await settle()
    expect(llmRequests).toHaveLength(0)
    expect(putCalls).toHaveLength(0)
    expect(emitted).toHaveLength(0)
  })

  it('★ 未配模型 ⇒ 完全不跑', async () => {
    const { ctx, putCalls, llmRequests } = makeCtx({
      llmOutput: JSON.stringify([{ fact: 'x', importance: 10, retention: 'short' }]),
    })
    runAutoWriterOnTurnEnd(ctx, {
      sessionId: 'sess-1', turn: 1, config: { ...baseConfig, distillModel: null },
    })
    await settle()
    expect(llmRequests).toHaveLength(0)
    expect(putCalls).toHaveLength(0)
  })

  it('★ 目标轮次没有内容 ⇒ 不调 LLM', async () => {
    const { ctx, llmRequests } = makeCtx({ llmOutput: '[]', events: [] })
    runAutoWriterOnTurnEnd(ctx, { sessionId: 'sess-1', turn: 1, config: baseConfig })
    await settle()
    expect(llmRequests).toHaveLength(0)
  })

  it('★ 提炼出 0 条 ⇒ 不写不 emit', async () => {
    process.env.CORUM_HOME = mkdtempSync(join(tmpdir(), 'corum-aw-'))
    process.env.DSH_HOME = process.env.CORUM_HOME
    const { ctx, putCalls, emitted } = makeCtx({ llmOutput: '[]' })
    runAutoWriterOnTurnEnd(ctx, { sessionId: 'sess-1', turn: 1, config: baseConfig })
    await settle()
    expect(putCalls).toHaveLength(0)
    expect(emitted).toHaveLength(0)
  })

  it('★ 单条直写被拒 ⇒ 计入 rejected，其余照写（不中断）', async () => {
    process.env.CORUM_HOME = mkdtempSync(join(tmpdir(), 'corum-aw-'))
    process.env.DSH_HOME = process.env.CORUM_HOME
    const { ctx, putCalls, emitted } = makeCtx({
      llmOutput: JSON.stringify([
        { fact: '会被拒', importance: 20, retention: 'short' },
        { fact: '能写', importance: 30, retention: 'short' },
      ]),
      rejectFacts: ['会被拒'],
    })
    runAutoWriterOnTurnEnd(ctx, { sessionId: 'sess-1', turn: 1, config: baseConfig })
    await settle()

    expect(putCalls).toHaveLength(2)
    const autoWritten = emitted.filter(e => e.type === 'corum/memory/auto-written')
    expect(autoWritten).toHaveLength(1)
    expect(autoWritten[0]!.payload).toEqual({ sessionId: 'sess-1', written: 1, rejected: 1, reviewCount: 0 })
  })

  it('★ putFact 抛错 ⇒ 静默降级，不炸（fire-and-forget 不能冒泡）', async () => {
    process.env.CORUM_HOME = mkdtempSync(join(tmpdir(), 'corum-aw-'))
    process.env.DSH_HOME = process.env.CORUM_HOME
    const { ctx, emitted } = makeCtx({
      llmOutput: JSON.stringify([{ fact: '会抛', importance: 20, retention: 'short' }]),
      throwOnPut: true,
    })
    expect(() => runAutoWriterOnTurnEnd(ctx, { sessionId: 'sess-1', turn: 1, config: baseConfig })).not.toThrow()
    await settle()
    // 一条都没写成功 ⇒ 不发常驻条事件（不谎报）。
    expect(emitted.filter(e => e.type === 'corum/memory/auto-written')).toHaveLength(0)
  })

  it('★ 全部直写失败 ⇒ 不发 auto-written（不谎报「已记入 N 条」）', async () => {
    process.env.CORUM_HOME = mkdtempSync(join(tmpdir(), 'corum-aw-'))
    process.env.DSH_HOME = process.env.CORUM_HOME
    const { ctx, emitted } = makeCtx({
      llmOutput: JSON.stringify([{ fact: '被拒', importance: 20, retention: 'short' }]),
      rejectFacts: ['被拒'],
    })
    runAutoWriterOnTurnEnd(ctx, { sessionId: 'sess-1', turn: 1, config: baseConfig })
    await settle()
    expect(emitted.filter(e => e.type === 'corum/memory/auto-written')).toHaveLength(0)
  })

  it('★ 关掉通知 ⇒ 照写但不 emit auto-written', async () => {
    process.env.CORUM_HOME = mkdtempSync(join(tmpdir(), 'corum-aw-'))
    process.env.DSH_HOME = process.env.CORUM_HOME
    const { ctx, putCalls, emitted } = makeCtx({
      llmOutput: JSON.stringify([{ fact: '静默写入', importance: 20, retention: 'short' }]),
    })
    runAutoWriterOnTurnEnd(ctx, {
      sessionId: 'sess-1', turn: 1, config: { ...baseConfig, autoWriterNotify: false },
    })
    await settle()
    expect(putCalls).toHaveLength(1)
    expect(emitted.filter(e => e.type === 'corum/memory/auto-written')).toHaveLength(0)
  })

  it('★ 只有待复核项（无直写）⇒ 不发 auto-written，但发 distill/completed', async () => {
    process.env.CORUM_HOME = mkdtempSync(join(tmpdir(), 'corum-aw-'))
    process.env.DSH_HOME = process.env.CORUM_HOME
    const { ctx, putCalls, emitted } = makeCtx({
      llmOutput: JSON.stringify([{ fact: '高重要度', importance: 95, retention: 'permanent' }]),
    })
    runAutoWriterOnTurnEnd(ctx, { sessionId: 'sess-1', turn: 1, config: baseConfig })
    await settle()
    expect(putCalls).toHaveLength(0)
    expect(emitted.filter(e => e.type === 'corum/memory/auto-written')).toHaveLength(0)
    expect(emitted.filter(e => e.type === 'corum/distill/completed')).toHaveLength(1)
  })

  it('★ LLM 输出损坏 ⇒ 静默降级（解析出 0 条）', async () => {
    process.env.CORUM_HOME = mkdtempSync(join(tmpdir(), 'corum-aw-'))
    process.env.DSH_HOME = process.env.CORUM_HOME
    const { ctx, putCalls, emitted } = makeCtx({ llmOutput: '这不是 JSON' })
    expect(() => runAutoWriterOnTurnEnd(ctx, { sessionId: 'sess-1', turn: 1, config: baseConfig })).not.toThrow()
    await settle()
    expect(putCalls).toHaveLength(0)
    expect(emitted).toHaveLength(0)
  })

  it('★ 阈值可调：阈值降到 40 时，30 分那条从复核转为直写', async () => {
    process.env.CORUM_HOME = mkdtempSync(join(tmpdir(), 'corum-aw-'))
    process.env.DSH_HOME = process.env.CORUM_HOME
    const { ctx, putCalls } = makeCtx({
      llmOutput: JSON.stringify([{ fact: '中等偏低', importance: 30, retention: 'short' }]),
    })
    runAutoWriterOnTurnEnd(ctx, {
      sessionId: 'sess-1', turn: 1, config: { ...baseConfig, autoWriterReviewThreshold: 40 },
    })
    await settle()
    expect(putCalls).toHaveLength(1)
  })

  it('★ 阈值调高：阈值 95 时 90 分那条从复核转为直写', async () => {
    process.env.CORUM_HOME = mkdtempSync(join(tmpdir(), 'corum-aw-'))
    process.env.DSH_HOME = process.env.CORUM_HOME
    const { ctx, putCalls } = makeCtx({
      llmOutput: JSON.stringify([{ fact: '高但未到 95', importance: 90, retention: 'long' }]),
    })
    runAutoWriterOnTurnEnd(ctx, {
      sessionId: 'sess-1', turn: 1, config: { ...baseConfig, autoWriterReviewThreshold: 95 },
    })
    await settle()
    expect(putCalls).toHaveLength(1)
  })
})

// ── C 写入方：proposeMemoryCandidates（2026-12-12）───────────────────────────
//
// Agent 调 memory write 工具 → 产出候选（**不直接写库**）→ 用户在取片台复核。

import { proposeMemoryCandidates } from '../src/memory-distill.ts'
import { getDistillJob } from '../src/memory-distill.ts'

function makeProposalCtx(opts: { memoryPresent?: boolean } = {}): {
  ctx: Context
  emitted: Array<{ type: string; payload: unknown }>
} {
  const emitted: Array<{ type: string; payload: unknown }> = []
  const ctx = {
    get(name: string): unknown {
      if (name === 'memory' && opts.memoryPresent !== false) {
        return { async putFact() { return { rejected: [] } }, async deleteBySource() { return 0 } }
      }
      return undefined
    },
    emit(type: string, payload?: unknown) { emitted.push({ type, payload }) },
  }
  return { ctx: ctx as unknown as Context, emitted }
}

describe('proposeMemoryCandidates（C 提案）', () => {
  it('★ 提案建候选 job，**不调 putFact**（不直接写库）', async () => {
    process.env.CORUM_HOME = mkdtempSync(join(tmpdir(), 'corum-c-'))
    process.env.DSH_HOME = process.env.CORUM_HOME
    const { ctx, emitted } = makeProposalCtx()
    const r = proposeMemoryCandidates(ctx, {
      sessionId: 'sess-c',
      agentId: 'pm',
      proposals: [{ fact: '提案一条', importance: 90, retention: 'permanent' }],
    })
    expect(r.accepted).toBe(1)
    expect(r.jobId).not.toBeNull()

    const job = await getDistillJob(r.jobId!)
    expect(job).not.toBeNull()
    expect(job!.origin).toBe('agent-proposal')
    expect(job!.candidates).toHaveLength(1)
    expect(job!.candidates![0]!.state).toBe('pending')
    expect(job!.candidates![0]!.fact).toBe('提案一条')
    expect(job!.candidates![0]!.importance).toBe(90)
    expect(job!.candidates![0]!.retention).toBe('permanent')
    // 候选是 pending ⇒ 等用户复核，不是已写入。
    expect(emitted.filter(e => e.type === 'corum/distill/completed')).toHaveLength(1)
    expect(emitted.filter(e => e.type === 'corum/memory/auto-written')).toHaveLength(0)
  })

  it('★ job 的 source / author 标明是 Agent 提案（可按来源撤销）', async () => {
    process.env.CORUM_HOME = mkdtempSync(join(tmpdir(), 'corum-c-'))
    process.env.DSH_HOME = process.env.CORUM_HOME
    const { ctx } = makeProposalCtx()
    const r = proposeMemoryCandidates(ctx, {
      sessionId: 'sess-c',
      agentId: 'pm',
      proposals: [{ fact: 'x' }],
    })
    const job = await getDistillJob(r.jobId!)
    // source / author 是 PersistExtras，不在 DistillJob 投影里；用 origin + sessionId 断言归属。
    expect(job!.origin).toBe('agent-proposal')
    expect(job!.sessionId).toBe('sess-c')
  })

  it('★ 字段非法逐字段回落兜底（与 A/B 同款归一）', async () => {
    process.env.CORUM_HOME = mkdtempSync(join(tmpdir(), 'corum-c-'))
    process.env.DSH_HOME = process.env.CORUM_HOME
    const { ctx } = makeProposalCtx()
    const r = proposeMemoryCandidates(ctx, {
      sessionId: 'sess-c',
      proposals: [
        { fact: '越界', importance: 999, retention: 'long' },
        { fact: '未知档', importance: 80, retention: 'forever' as never },
      ],
    })
    const job = await getDistillJob(r.jobId!)
    expect(job!.candidates![0]!.importance).toBe(5)
    expect(job!.candidates![0]!.retention).toBe('long')
    expect(job!.candidates![1]!.importance).toBe(80)
    expect(job!.candidates![1]!.retention).toBe('short')
  })

  it('★ 空 fact / 缺 fact 的提案被丢弃（不建空候选）', async () => {
    process.env.CORUM_HOME = mkdtempSync(join(tmpdir(), 'corum-c-'))
    process.env.DSH_HOME = process.env.CORUM_HOME
    const { ctx } = makeProposalCtx()
    const r = proposeMemoryCandidates(ctx, {
      sessionId: 'sess-c',
      proposals: [{ fact: '   ' }, { fact: '' }, { fact: '有效' }],
    })
    expect(r.accepted).toBe(1)
    const job = await getDistillJob(r.jobId!)
    expect(job!.candidates!.map(c => c.fact)).toEqual(['有效'])
  })

  it('★ 全部提案无效 ⇒ 不建 job（不制造空候选池）', async () => {
    const { ctx, emitted } = makeProposalCtx()
    const r = proposeMemoryCandidates(ctx, {
      sessionId: 'sess-c',
      proposals: [{ fact: '  ' }, { fact: '' }],
    })
    expect(r.jobId).toBeNull()
    expect(r.accepted).toBe(0)
    expect(emitted).toHaveLength(0)
  })

  it('★ memory 服务缺席 ⇒ 如实拒收（不假装成功）', () => {
    const { ctx, emitted } = makeProposalCtx({ memoryPresent: false })
    const r = proposeMemoryCandidates(ctx, {
      sessionId: 'sess-c',
      proposals: [{ fact: 'x' }],
    })
    expect(r.jobId).toBeNull()
    expect(r.accepted).toBe(0)
    expect(r.rejected).toBe(1)
    expect(emitted).toHaveLength(0)
  })

  it('★ sessionId 非法 ⇒ fail-loud 抛错（不建 job）', () => {
    const { ctx } = makeProposalCtx()
    expect(() => proposeMemoryCandidates(ctx, { sessionId: '', proposals: [{ fact: 'x' }] })).toThrow()
    expect(() => proposeMemoryCandidates(ctx, { sessionId: undefined as never, proposals: [{ fact: 'x' }] })).toThrow()
  })
})
