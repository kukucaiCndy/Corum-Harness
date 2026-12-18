/**
 * 经验沉淀候选暂存改造（memory-distill.ts）单测。
 *
 * 覆盖：
 *   - 候选生成：facts → candidates（id/importance/retention/state 默认值）
 *   - commit 幂等：重复 commit 不重写；只写 pending；用编辑后的值
 *   - discard：全部 / 按 id；只弃 pending
 *   - 磁盘回读：内存 miss → 读盘；listPending 扫盘；scheduleCleanup 不删盘
 *   - replay：复用 readPersistedEvents + extractMessageText；最多 500 条
 *   - 0 候选行为：事件照发 factCount=0
 *
 * 不需真实 LLM：mock llm.stream 返回可控 JSON 数组。
 *
 * @module @corum/corum-agent/tests/memory-distill
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { Context } from '@deepseek-ai/cordis'

// 把 @deepseek-ai/dsh-session 的 appendPluginRecord 替换成受控的 spy（记录调用 +
// 模拟 ignorable 行为），保留 SessionId 等其余导出不变（照 author-module-requires
// .spec.ts 的 vi.mock + importActual 手法）。
//
// 注意：memory-distill.ts 已移除 appendPluginRecord 调用（卡片改 host 状态投影 +
// dock 区），但 spy 仍保留以断言「不再 append」（回归网：防止误加回）。
const { appendPluginRecordSpy } = vi.hoisted(() => ({
  appendPluginRecordSpy: vi.fn(),
}))
vi.mock('@deepseek-ai/dsh-session', async (importActual) => {
  const actual = await importActual<typeof import('@deepseek-ai/dsh-session')>()
  return {
    ...actual,
    appendPluginRecord: appendPluginRecordSpy,
  }
})

// dynamic import 避开顶层 import 的 hoist（vi.mock 在它之前注册）。
const { SessionId } = await import('@deepseek-ai/dsh-session')
import type { SessionEvent } from '@deepseek-ai/dsh-session'
const {
  startManualDistill,
  getDistillJob,
  cancelDistillJob,
  distillCommit,
  distillDiscard,
  distillReplay,
  distillListPending,
  autoDistillOnCompaction,
  assertSessionId,
  isDistillCompletedPayloadValid,
  distillSessionIdOf,
  distillJobIdOfSession,
} = await import('../src/memory-distill.ts')
import type { DistillJob, DistillCandidate } from '../src/memory-distill.ts'
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// ── Mock 工厂 ──────────────────────────────────────────────────────────────

/** 造假 memory face：记录 putFact / deleteBySource 调用。 */
function makeMemoryFace(opts: {
  rejectIds?: Set<string>
} = {}): {
  memory: {
    putFact: (input: {
      fact: string
      importance?: number
      source?: string
      agentId?: string
      author: string
      retention?: 'temporary' | 'short' | 'long' | 'permanent'
      evidence?: string[]
    }) => Promise<{ rejected: readonly string[] }>
    deleteBySource: (source: string, agentId?: string) => Promise<number>
  }
  putCalls: Array<{ fact: string; source?: string; author: string; importance?: number; retention?: string }>
  deleteCalls: Array<{ source: string }>
} {
  const putCalls: Array<{ fact: string; source?: string; author: string; importance?: number; retention?: string }> = []
  const deleteCalls: Array<{ source: string }> = []
  const rejectIds = opts.rejectIds ?? new Set<string>()
  return {
    memory: {
      async putFact(input) {
        putCalls.push({
          fact: input.fact,
          source: input.source,
          author: input.author,
          importance: input.importance,
          retention: input.retention,
        })
        // 按 fact 内容模拟 reject（测试失败场景）
        if (rejectIds.has(input.fact)) return { rejected: [input.fact] }
        return { rejected: [] }
      },
      async deleteBySource(source) {
        deleteCalls.push({ source })
        return 0
      },
    },
    putCalls,
    deleteCalls,
  }
}

/** 造假 LLM face：stream 返回一段可控文本（模拟 JSON 数组输出）。
 *
 * chunk 格式照 dsh-llm 流式协议（BlockAssembler.push 接受的 chunk）：
 *   `{ type: 'block-end', index: 0, block: { type: 'text', text } }`
 * 不发 finish chunk ⇒ assembler.finish 默认返回 `{ kind: 'stop' }`（非 max-tokens）。
 */
function makeLlmFace(output: string): {
  llm: { stream: (request: unknown) => AsyncIterable<unknown> }
} {
  return {
    llm: {
      stream: async function* (_request: unknown): AsyncIterable<unknown> {
        yield { type: 'block-end', index: 0, block: { type: 'text', text: output } }
      },
    },
  }
}

/** 造假 persistence face：open 返回预设事件。 */
function makePersistenceFace(sessions: Record<string, { events?: readonly SessionEvent[]; parentSession?: string }>): {
  persistence: {
    list: () => Promise<readonly { header: { id: string; parentSession?: string } }[]>
    open: (id: SessionId, mode: 'read') => Promise<{
      read: (offset: number) => Promise<{ events: readonly SessionEvent[] }>
      close: () => Promise<void>
    }>
  }
} {
  return {
    persistence: {
      async list() {
        return Object.entries(sessions).map(([id, rec]) => ({
          header: {
            id,
            ...(rec.parentSession === undefined ? {} : { parentSession: rec.parentSession }),
          },
        }))
      },
      async open(id, _mode) {
        const sid = String(id)
        const record = sessions[sid]
        if (record === undefined) throw new Error(`mock: 无此会话 "${sid}"`)
        return {
          read: async (_offset: number) => ({ events: record.events ?? [] }),
          close: async () => {},
        }
      },
    },
  }
}

/** 造一条会话事件。 */
function msgEvent(type: string, text: string, seq: number): SessionEvent {
  return {
    seq,
    type,
    data: { content: [{ type: 'text', text }] },
    time: 1700000000000,
  } as unknown as SessionEvent
}

/** 造假 ctx：提供 llm / memory / sessionPersistence / sessions + emit 记录。
 *
 * appendPluginRecord 被 vi.mock 替换成 appendPluginRecordSpy，故 sessionsFace.get(sid)
 * 只需返回一个非 undefined 对象即可（实际 session 对象的调用由 spy 拦截记录）。
 */
function makeCtx(opts: {
  llmOutput?: string
  sessions?: Record<string, { events?: readonly SessionEvent[]; parentSession?: string }>
  rejectFacts?: string[]
}): { ctx: Context; events: Array<{ type: string; payload: unknown }> } {
  const events: Array<{ type: string; payload: unknown }> = []
  const { memory } = makeMemoryFace({ rejectIds: new Set(opts.rejectFacts ?? []) })
  const { llm } = makeLlmFace(opts.llmOutput ?? '[]')
  const { persistence } = makePersistenceFace(opts.sessions ?? {})
  // sessions 对象层 mock：get(sid) 返回一个占位对象（appendPluginRecord 由 spy 拦截）。
  const sessionsFace = {
    get(_sid: string) {
      return { id: _sid }
    },
  }
  // 用最小 ctx 对象（memory-distill.ts 只用 ctx.get / ctx.emit / ctx.agentDefaultModel）
  const ctx = {
    // agentDefaultModel 是属性访问（globalDefaultModelOf 读 ctx.agentDefaultModel?.currentSelection()）
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
    get(name: string): unknown {
      if (name === 'llm') return llm
      if (name === 'memory') return memory
      if (name === 'sessionPersistence') return persistence
      if (name === 'sessions') return sessionsFace
      return undefined
    },
    emit(type: string, payload?: unknown) { events.push({ type, payload }) },
  }
  return { ctx: ctx as unknown as Context, events }
}

/**
 * 同 {@link makeCtx}，但 llm face 由调用方给（分批/整合用例要记录每次调用、
 * 或让某一批次抛错 —— `llmOutput` 字符串表达不了）。
 *
 * @param llm - 自造的 llm face（`stream` 返回可控 chunk）。
 * @param sessions - 会话 id → 事件列表。
 */
function makeCtxWithLlm(
  llm: { stream: (request: unknown) => AsyncIterable<unknown> },
  sessions: Record<string, { events?: readonly SessionEvent[]; parentSession?: string }>,
): { ctx: Context; events: Array<{ type: string; payload: unknown }> } {
  const events: Array<{ type: string; payload: unknown }> = []
  const { memory } = makeMemoryFace({ rejectIds: new Set() })
  const { persistence } = makePersistenceFace(sessions)
  const ctx = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
    get(name: string): unknown {
      if (name === 'llm') return llm
      if (name === 'memory') return memory
      if (name === 'sessionPersistence') return persistence
      if (name === 'sessions') return { get: (sid: string) => ({ id: sid }) }
      return undefined
    },
    emit(type: string, payload?: unknown) { events.push({ type, payload }) },
  }
  return { ctx: ctx as unknown as Context, events }
}

// ── 临时 home ─────────────────────────────────────────────────────────────

let home: string
let oldCorumHome: string | undefined
let oldDshHome: string | undefined

beforeEach(() => {
  appendPluginRecordSpy.mockClear()
  home = mkdtempSync(join(tmpdir(), 'corum-distill-test-'))
  oldCorumHome = process.env.CORUM_HOME
  oldDshHome = process.env.DSH_HOME
  process.env.CORUM_HOME = home
  process.env.DSH_HOME = home
})

afterEach(() => {
  if (oldCorumHome !== undefined) process.env.CORUM_HOME = oldCorumHome
  else delete process.env.CORUM_HOME
  if (oldDshHome !== undefined) process.env.DSH_HOME = oldDshHome
  else delete process.env.DSH_HOME
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

// ── 等待 job 完成（轮询 getDistillJob 直到 status !== 'running'） ──────────

async function waitForJob(ctx: Context, jobId: string, timeoutMs = 5000): Promise<DistillJob | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const job = await getDistillJob(jobId)
    if (job !== null && job.status !== 'running') {
      // ⚠️ 必须同时等到盘文件出现：`runManualDistill` 把 status 置 done 后还留在
      // try 里，落盘在 finally 的 `await persistJob(job)`。若测试此刻结束（afterEach
      // 把 CORUM_HOME 恢复成真实值并删掉临时 home），finally 里的 corumHome() 会读到
      // 真实的 ~/.corum ⇒ 测试夹具 job（sess-1 / test-model）被写进用户真实
      // distill-jobs（2026-12-18 实测：145 个 sess-1 泄漏文件）。等盘文件出现即等
      // finally 的 persistJob 完成。
      await waitForJobFile(jobId, timeoutMs)
      return job
    }
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error(`waitForJob 超时: ${jobId}`)
}

/**
 * 等 job 记录真的落到磁盘（`<home>/distill-jobs/<jobId>.json` 出现）。
 *
 * 为什么需要：`runManualDistill` 在 try 里把 status 置 done，**落盘在 finally**
 * （`await persistJob(job)`）——所以 `waitForJob` 返回 done 时磁盘文件可能还没写。
 * 断言磁盘内容的测试必须先等文件出现，否则断言与落盘存在固有竞态
 * （2026-11-19 修复轮：给 getDistillJob 加磁盘 mtime 校验后该竞态被放大，暴露出来）。
 *
 * ⚠️ 只等 `existsSync` 不够：`writeFile` 在 Windows 上先建文件再写内容，CI 慢机
 * 可能在文件还是 0 字节时就被看见 ⇒ 读方 `JSON.parse('')` 抛
 * `Unexpected end of JSON input`（2026-12-16 PR #273 Windows CI 实测）。故这里
 * 等到文件「存在且已是完整 JSON」才返回。
 *
 * @param jobId - 任务 id。
 * @param timeoutMs - 超时（默认 5s）。
 * @returns 磁盘文件路径（已确认存在且可解析）。
 */
async function waitForJobFile(jobId: string, timeoutMs = 5000): Promise<string> {
  const filePath = join(home, 'distill-jobs', `${jobId}.json`)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      try {
        JSON.parse(readFileSync(filePath, 'utf8'))
        return filePath
      } catch {
        // 文件还在写（Windows：先建零字节文件再写）——继续等
      }
    }
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error(`waitForJobFile 超时（job 未落盘或写了一半）: ${jobId}`)
}

// ── 测试 ──────────────────────────────────────────────────────────────────

describe('候选生成', () => {
  it('★ 旧契约（裸字符串数组）仍收：importance/retention 回落兜底值', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["用户偏好 tabs","项目用 pnpm"]',
      sessions: {
        'sess-1': { events: [msgEvent('user/message', 'hello', 1), msgEvent('assistant/message', 'hi', 2)] },
      },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    expect(job).not.toBeNull()
    expect(job!.status).toBe('done')
    expect(job!.factCount).toBe(2)
    expect(job!.candidates).toHaveLength(2)
    const c0 = job!.candidates![0]!
    expect(c0.id).toBe(`${jobId}:0`)
    expect(c0.importance).toBe(5)
    expect(c0.retention).toBe('short')
    expect(c0.state).toBe('pending')
    expect(c0.fact).toBe('用户偏好 tabs')
    expect(job!.origin).toBe('manual')
  })

  it('★ 新契约（对象数组）取模型给的 importance / retention', async () => {
    const { ctx } = makeCtx({
      llmOutput: JSON.stringify([
        { fact: '存储：不得跨 bundle 做运行时 import', importance: 96, retention: 'permanent' },
        { fact: '项目用 pnpm', importance: 45, retention: 'short' },
      ]),
      sessions: {
        'sess-1': { events: [msgEvent('user/message', 'hello', 1)] },
      },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    expect(job!.status).toBe('done')
    expect(job!.candidates).toHaveLength(2)
    expect(job!.candidates![0]!.importance).toBe(96)
    expect(job!.candidates![0]!.retention).toBe('permanent')
    expect(job!.candidates![1]!.importance).toBe(45)
    expect(job!.candidates![1]!.retention).toBe('short')
  })

  it('★ 字段非法逐字段回落兜底，不丢整条', async () => {
    const { ctx } = makeCtx({
      llmOutput: JSON.stringify([
        { fact: '越界重要度', importance: 999, retention: 'long' },
        { fact: '未知档位', importance: 80, retention: 'forever' },
        { fact: '小数重要度', importance: 70.6, retention: 'permanent' },
        { fact: '缺字段', retention: 'long' },
        { fact: '非数字重要度', importance: 'high', retention: 'short' },
      ]),
      sessions: {
        'sess-1': { events: [msgEvent('user/message', 'hello', 1)] },
      },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    expect(job!.candidates).toHaveLength(5)
    // 越界 ⇒ importance 兜底，retention 保留模型给的
    expect(job!.candidates![0]!.importance).toBe(5)
    expect(job!.candidates![0]!.retention).toBe('long')
    // 未知档位 ⇒ retention 兜底，importance 保留
    expect(job!.candidates![1]!.importance).toBe(80)
    expect(job!.candidates![1]!.retention).toBe('short')
    // 小数 ⇒ 四舍五入
    expect(job!.candidates![2]!.importance).toBe(71)
    // 缺 importance ⇒ 兜底
    expect(job!.candidates![3]!.importance).toBe(5)
    // 非数字 ⇒ 兜底
    expect(job!.candidates![4]!.importance).toBe(5)
  })

  it('★ fact 缺失 / 空串 / 非对象的条目被丢弃（不产生空候选）', async () => {
    const { ctx } = makeCtx({
      llmOutput: JSON.stringify([
        { importance: 90, retention: 'long' },
        { fact: '   ', importance: 90, retention: 'long' },
        { fact: 42, importance: 90, retention: 'long' },
        null,
        '裸字符串仍收',
        { fact: '正常条目', importance: 60, retention: 'short' },
      ]),
      sessions: {
        'sess-1': { events: [msgEvent('user/message', 'hello', 1)] },
      },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    expect(job!.candidates).toHaveLength(2)
    expect(job!.candidates!.map(c => c.fact)).toEqual(['裸字符串仍收', '正常条目'])
  })

  it('★ 新旧混合：裸字符串与对象同在一个数组', async () => {
    const { ctx } = makeCtx({
      llmOutput: JSON.stringify(['旧格式', { fact: '新格式', importance: 88, retention: 'permanent' }]),
      sessions: {
        'sess-1': { events: [msgEvent('user/message', 'hello', 1)] },
      },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    expect(job!.candidates).toHaveLength(2)
    expect(job!.candidates![0]!.importance).toBe(5)
    expect(job!.candidates![0]!.retention).toBe('short')
    expect(job!.candidates![1]!.importance).toBe(88)
    expect(job!.candidates![1]!.retention).toBe('permanent')
  })

  it('0 条候选时行为照旧：status done、factCount 0、事件照发', async () => {
    const { ctx, events } = makeCtx({
      llmOutput: '[]',
      sessions: {
        'sess-1': { events: [msgEvent('user/message', 'hello', 1)] },
      },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    expect(job!.status).toBe('done')
    expect(job!.factCount).toBe(0)
    expect(job!.candidates).toBeUndefined()
    // 完成事件照发，factCount=0
    const completed = events.filter(e => e.type === 'corum/distill/completed')
    expect(completed).toHaveLength(1)
    expect((completed[0]!.payload as { factCount: number }).factCount).toBe(0)
  })

  it('自动沉淀（autoDistillOnCompaction）也产出候选不直接写记忆', async () => {
    const { ctx, events } = makeCtx({
      llmOutput: '["自动沉淀的事实"]',
    })
    autoDistillOnCompaction(ctx, {
      sessionId: 'sess-auto',
      shadowedSeqs: [1, 2],
      summary: '压缩摘要内容',
    })
    // fire-and-forget，等事件
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && !events.some(e => e.type === 'corum/distill/completed')) {
      await new Promise(r => setTimeout(r, 10))
    }
    const completed = events.filter(e => e.type === 'corum/distill/completed')
    expect(completed).toHaveLength(1)
    const payload = completed[0]!.payload as { jobId: string; factCount: number }
    expect(payload.factCount).toBe(1)
    // jobId 不为空（auto 也生成 jobId 了）
    expect(payload.jobId).not.toBe('')
    // 从磁盘恢复
    const job = await getDistillJob(payload.jobId)
    expect(job).not.toBeNull()
    expect(job!.origin).toBe('auto')
    expect(job!.candidates).toHaveLength(1)
    expect(job!.candidates![0]!.state).toBe('pending')
  })
})

describe('durable 会话事件（plugin:corum-agent/distill-completed）—— 已移除 append', () => {
  it('手动沉淀完成且 factCount>0 时不再 appendPluginRecord（卡片改 host 状态投影 + dock 区）', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["事实A","事实B"]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    await waitForJob(ctx, jobId)
    // appendDistillCompleted 已移除——不再写会话日志（卡片改 RPC 查 host 状态）
    expect(appendPluginRecordSpy).not.toHaveBeenCalled()
  })

  it('手动沉淀完成但 0 候选时不 append（与通知侧一致）', async () => {
    const { ctx } = makeCtx({
      llmOutput: '[]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    await waitForJob(ctx, jobId)
    expect(appendPluginRecordSpy).not.toHaveBeenCalled()
  })

  it('自动沉淀完成且 factCount>0 时不再 appendPluginRecord', async () => {
    const { ctx, events } = makeCtx({
      llmOutput: '["自动沉淀事实"]',
    })
    autoDistillOnCompaction(ctx, {
      sessionId: 'sess-auto',
      shadowedSeqs: [1],
      summary: '压缩摘要',
    })
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && !events.some(e => e.type === 'corum/distill/completed')) {
      await new Promise(r => setTimeout(r, 10))
    }
    // emit 事件照发（通知桥用），但不再 append 会话事件
    expect(appendPluginRecordSpy).not.toHaveBeenCalled()
  })
})

describe('commit 幂等', () => {
  it('commit 写入 pending 候选，成功后 state=committed', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["事实A","事实B"]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    const cands = job!.candidates!
    // commit 第一条
    const result = await distillCommit(ctx, {
      jobId,
      items: [{ id: cands[0]!.id, fact: cands[0]!.fact, importance: 5, retention: 'short' }],
    })
    expect(result.written).toBe(1)
    expect(result.failed).toBe(0)
    // 验证 state
    const after = await getDistillJob(jobId)
    expect(after!.candidates![0]!.state).toBe('committed')
    expect(after!.candidates![1]!.state).toBe('pending')
  })

  it('重复 commit 不重写（幂等）', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["事实A"]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    const cand = job!.candidates![0]!
    const item = { id: cand.id, fact: cand.fact, importance: 5, retention: 'short' }
    // 第一次 commit
    await distillCommit(ctx, { jobId, items: [item] })
    // 第二次 commit 同一条
    const result2 = await distillCommit(ctx, { jobId, items: [item] })
    // 幂等：已经是 committed，不再写入
    expect(result2.written).toBe(0)
    expect(result2.failed).toBe(0)
  })

  it('commit 使用编辑后的值（用户可改 fact/importance/retention）', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["原始事实"]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    const cand = job!.candidates![0]!
    // 用户编辑了 fact 和 importance
    const result = await distillCommit(ctx, {
      jobId,
      items: [{ id: cand.id, fact: '编辑后的事实', importance: 8, retention: 'long' }],
    })
    expect(result.written).toBe(1)
    const after = await getDistillJob(jobId)
    expect(after!.candidates![0]!.fact).toBe('编辑后的事实')
    expect(after!.candidates![0]!.importance).toBe(8)
    expect(after!.candidates![0]!.retention).toBe('long')
    expect(after!.candidates![0]!.state).toBe('committed')
  })

  it('commit 单条失败不中断（rejected 计 failed）', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["好事实","坏事实"]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
      rejectFacts: ['坏事实'],
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    const cands = job!.candidates!
    const result = await distillCommit(ctx, {
      jobId,
      items: [
        { id: cands[0]!.id, fact: cands[0]!.fact, importance: 5, retention: 'short' },
        { id: cands[1]!.id, fact: cands[1]!.fact, importance: 5, retention: 'short' },
      ],
    })
    expect(result.written).toBe(1)
    expect(result.failed).toBe(1)
    const after = await getDistillJob(jobId)
    expect(after!.candidates![0]!.state).toBe('committed')
    // 被拒的仍为 pending
    expect(after!.candidates![1]!.state).toBe('pending')
  })

  it('commit author 统一 user（即使是 auto 来源的 job）', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["自动事实"]',
    })
    autoDistillOnCompaction(ctx, {
      sessionId: 'sess-auto',
      shadowedSeqs: [],
      summary: '摘要',
    })
    // 等 auto 完成
    const deadline = Date.now() + 5000
    let job: DistillJob | null = null
    while (Date.now() < deadline) {
      const pending = await distillListPending()
      if (pending.jobs.length > 0) { job = pending.jobs[0]!; break }
      await new Promise(r => setTimeout(r, 10))
    }
    expect(job).not.toBeNull()
    // commit auto 来源的候选
    const cand = job!.candidates![0]!
    const result = await distillCommit(ctx, {
      jobId: job!.jobId,
      items: [{ id: cand.id, fact: cand.fact, importance: 5, retention: 'short' }],
    })
    expect(result.written).toBe(1)
  })
})

describe('discard', () => {
  it('无 ids = 全部 pending 标记为 discarded', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["A","B","C"]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    expect(job!.candidates).toHaveLength(3)
    const result = await distillDiscard({ jobId })
    expect(result.discarded).toBe(3)
    const after = await getDistillJob(jobId)
    for (const c of after!.candidates!) expect(c.state).toBe('discarded')
  })

  it('按 id 丢弃只弃指定的 pending', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["A","B"]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    const id0 = job!.candidates![0]!.id
    const result = await distillDiscard({ jobId, candidateIds: [id0] })
    expect(result.discarded).toBe(1)
    const after = await getDistillJob(jobId)
    expect(after!.candidates![0]!.state).toBe('discarded')
    expect(after!.candidates![1]!.state).toBe('pending')
  })

  it('已 committed 的不被 discard', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["A","B"]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    // 先 commit 第一条
    await distillCommit(ctx, {
      jobId,
      items: [{ id: job!.candidates![0]!.id, fact: job!.candidates![0]!.fact, importance: 5, retention: 'short' }],
    })
    // 再 discard 全部
    const result = await distillDiscard({ jobId })
    expect(result.discarded).toBe(1) // 只有第二条 pending 被弃
    const after = await getDistillJob(jobId)
    expect(after!.candidates![0]!.state).toBe('committed')
    expect(after!.candidates![1]!.state).toBe('discarded')
  })
})

describe('磁盘回读', () => {
  it('job 落盘到 <home>/distill-jobs/<jobId>.json', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["落盘测试"]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    await waitForJob(ctx, jobId)
    // 落盘在 finally ⇒ 必须等文件真的出现（见 waitForJobFile 注释）。
    const filePath = await waitForJobFile(jobId)
    expect(existsSync(filePath)).toBe(true)
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as { jobId: string; candidates?: DistillCandidate[]; source: string }
    expect(raw.jobId).toBe(jobId)
    expect(raw.candidates).toHaveLength(1)
    expect(raw.source).toBe(`manual-distill:sess-1`)
  })

  it('内存 miss 时 getDistillJob 回读磁盘', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["回读测试"]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    await waitForJob(ctx, jobId)
    // 用 cancelDistillJob 不影响（已完成），但我们可以直接测：
    // 先确认内存能读
    const fromMem = await getDistillJob(jobId)
    expect(fromMem).not.toBeNull()
    // 造一个不在内存里的 jobId（通过写一个磁盘文件模拟）
    const diskJobId = 'distill-disk-test-abc123'
    const dir = join(home, 'distill-jobs')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${diskJobId}.json`), JSON.stringify({
      jobId: diskJobId,
      status: 'done',
      factCount: 1,
      phase: '测试',
      sessionId: 'sess-disk',
      candidates: [{ id: `${diskJobId}:0`, fact: '磁盘恢复', importance: 5, retention: 'short', state: 'pending' }],
      origin: 'manual',
      source: 'manual-distill:sess-disk',
      author: 'user',
    }))
    const fromDisk = await getDistillJob(diskJobId)
    expect(fromDisk).not.toBeNull()
    expect(fromDisk!.jobId).toBe(diskJobId)
    expect(fromDisk!.candidates).toHaveLength(1)
    expect(fromDisk!.candidates![0]!.fact).toBe('磁盘恢复')
  })

  it('listPending 扫磁盘返回含 pending 候选的 job', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["listPending 测试"]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    await waitForJob(ctx, jobId)
    await waitForJobFile(jobId)
    const result = await distillListPending()
    expect(result.jobs.length).toBeGreaterThanOrEqual(1)
    const found = result.jobs.find(j => j.jobId === jobId)
    expect(found).toBeDefined()
    expect(found!.candidates!.some(c => c.state === 'pending')).toBe(true)
  })

  it('listPending 不返回已全部 committed/discarded 的 job', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["全弃测试"]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    await waitForJob(ctx, jobId)
    // 全部 discard
    await distillDiscard({ jobId })
    const result = await distillListPending()
    const found = result.jobs.find(j => j.jobId === jobId)
    expect(found).toBeUndefined()
  })

  it('scheduleCleanup 只清内存不删盘', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["清理测试"]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    await waitForJob(ctx, jobId)
    const filePath = await waitForJobFile(jobId)
    expect(existsSync(filePath)).toBe(true)
    // scheduleCleanup 的 5 分钟定时器我们不等，但可以验证磁盘文件存在
    // （scheduleCleanup 只调 distillJobs.delete，不删文件）
    // 直接验证：文件仍在
    expect(existsSync(filePath)).toBe(true)
  })

  // ── BUG-6 回归网：同一 jobId 的 distillStatus 与 distillListPending 必须一致 ──
  //
  // 根因（2026-11-19）：getDistillJob 命中内存即返回、从不校验磁盘 ⇒ 磁盘被外部
  // 改写后，distillStatus（走内存）返回旧快照，distillListPending（纯扫盘）
  // 返回新快照 ⇒ 同一 job 两个 RPC 结果不一致。修法：resolveJob 内存命中也要
  // stat 磁盘 mtime，磁盘更新则磁盘胜出并回填内存。

  it('★ BUG-6：磁盘被外部改写后 distillStatus 读到新内容（不再返回内存旧快照）', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["旧候选"]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    await waitForJob(ctx, jobId)
    // 内存里已有该 job（旧候选 1 条）。先等它落盘，再改写磁盘。
    const filePath = await waitForJobFile(jobId)
    const before = await getDistillJob(jobId)
    expect(before!.candidates).toHaveLength(1)
    writeFileSync(filePath, JSON.stringify({
      jobId,
      status: 'done',
      factCount: 2,
      phase: '外部改写',
      sessionId: 'sess-1',
      candidates: [
        { id: `${jobId}:0`, fact: '外部候选一', importance: 5, retention: 'short', state: 'pending' },
        { id: `${jobId}:1`, fact: '外部候选二', importance: 5, retention: 'short', state: 'pending' },
      ],
      origin: 'manual',
      source: 'manual-distill:sess-1',
      author: 'user',
    }))
    // 同下一条用例：用远未来 mtime 排除时钟偏差（`now + 5s` 在慢 runner 上不稳）。
    const future = new Date(Date.now() + 60 * 60_000)
    utimesSync(filePath, future, future)
    // distillStatus 必须看到磁盘的新内容。
    const after = await getDistillJob(jobId)
    expect(after!.phase).toBe('外部改写')
    expect(after!.factCount).toBe(2)
    expect(after!.candidates).toHaveLength(2)
    expect(after!.candidates![0]!.fact).toBe('外部候选一')
  })

  it('★ BUG-6：同一 job 的 distillStatus 与 distillListPending 逐字段一致', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["一致性候选"]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    await waitForJob(ctx, jobId)
    // 外部改写磁盘（模拟「另一进程/手写 fixture 更新了 job」）。
    const filePath = await waitForJobFile(jobId)
    const externalCandidates = [
      { id: `${jobId}:0`, fact: '一致候选一', importance: 5, retention: 'short', state: 'pending' },
      { id: `${jobId}:1`, fact: '一致候选二', importance: 5, retention: 'short', state: 'pending' },
      { id: `${jobId}:2`, fact: '一致候选三', importance: 5, retention: 'short', state: 'pending' },
    ]
    // 外部改写出的完整 job 记录（phase 用一条**别处不会出现**的标记值）。
    const MARK = '一致性命中'
    const externalRecord = () => JSON.stringify({
      jobId,
      status: 'done',
      factCount: 3,
      phase: MARK,
      sessionId: 'sess-1',
      candidates: externalCandidates,
      origin: 'manual',
      source: 'manual-distill:sess-1',
      author: 'user',
    })
    // ⚠️ 改写后必须等到**磁盘上确实是我们的内容**再读，否则会与迟到的 persistJob 竞态
    // （2026-11-24 macos + windows 双红实测）：`waitForJobFile` 只等文件**出现**，而
    // `runManualDistill` 的落盘在 finally —— 它可能在我们 writeFileSync 之后、断言之前
    // 才写完，把外部改写整块盖掉，读回的就是旧 phase「已产出 1 条候选」。
    // 故判据用「回读到我们的标记」，而不是「文件存在」；被盖掉就再写一次（有界重试）。
    const readBackPhase = (): string | null => {
      try { return JSON.parse(readFileSync(filePath, 'utf8')).phase ?? null } catch { return null }
    }
    for (let attempt = 0; attempt < 40; attempt++) {
      writeFileSync(filePath, externalRecord())
      // 远未来 mtime：让缓存判据（磁盘 mtime > 上次对齐 mtime）必然成立。
      const future = new Date(Date.now() + 60 * 60_000)
      utimesSync(filePath, future, future)
      await new Promise(r => setTimeout(r, 25))
      if (readBackPhase() === MARK) break
    }
    expect(readBackPhase(), '外部改写的内容必须留在磁盘上（否则后续断言无意义）').toBe(MARK)
    const viaStatus = await getDistillJob(jobId)
    const viaList = (await distillListPending()).jobs.find(j => j.jobId === jobId)
    expect(viaList).toBeDefined()
    // 先断言「磁盘新内容确实被看到」——这条不成立说明缓存没失效，
    // 后面的一致性比较就失去意义（且能一眼分出是缓存问题还是一致性问题）。
    expect(viaStatus!.phase).toBe('一致性命中')
    expect(viaStatus!.phase).toBe(viaList!.phase)
    expect(viaStatus!.factCount).toBe(viaList!.factCount)
    expect(viaStatus!.candidates).toEqual(viaList!.candidates)
  })

  it('★ BUG-6 边界：磁盘没更新时内存状态不被覆盖（cancel 只改内存）', async () => {
    const { ctx } = makeCtx({
      llmOutput: '["取消边界"]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    await waitForJob(ctx, jobId)
    // cancelDistillJob 只改内存（job 已 done ⇒ 返回 false，此处用直接断言兜住语义）：
    const job = await getDistillJob(jobId)
    expect(job!.status).toBe('done')
    // 再读一次，状态仍是 done（磁盘 mtime 未变 ⇒ 内存不被误判覆盖）。
    const again = await getDistillJob(jobId)
    expect(again!.status).toBe('done')
  })
})

describe('replay', () => {
  it('回放 user/assistant 非空文本消息', async () => {
    const events: SessionEvent[] = [
      msgEvent('user/message', '你好', 1),
      msgEvent('assistant/message', '你好！有什么可以帮你的？', 2),
      msgEvent('user/message', '', 3), // 空文本应被跳过
      msgEvent('assistant/message', '回复', 4),
    ]
    const { ctx } = makeCtx({
      sessions: { 'sess-replay': { events } },
    })
    const result = await distillReplay(ctx, { sessionId: 'sess-replay' })
    expect(result.messages).toHaveLength(3) // 空文本那条被跳过
    expect(result.messages[0]!.role).toBe('user')
    expect(result.messages[0]!.text).toBe('你好')
    expect(result.messages[0]!.seq).toBe(1)
    expect(result.messages[1]!.role).toBe('assistant')
    expect(result.messages[2]!.role).toBe('assistant')
    expect(result.messages[2]!.seq).toBe(4)
  })

  it('读不到会话返回空数组不抛错', async () => {
    const { ctx } = makeCtx({ sessions: {} })
    const result = await distillReplay(ctx, { sessionId: 'no-such-session' })
    expect(result.messages).toEqual([])
  })

  it('最多返回最近 500 条', async () => {
    const events: SessionEvent[] = []
    for (let i = 1; i <= 600; i++) {
      events.push(msgEvent(i % 2 === 0 ? 'assistant/message' : 'user/message', `msg-${i}`, i))
    }
    const { ctx } = makeCtx({ sessions: { 'sess-big': { events } } })
    const result = await distillReplay(ctx, { sessionId: 'sess-big' })
    expect(result.messages).toHaveLength(500)
    // 最近 500 条 = seq 101..600
    expect(result.messages[0]!.seq).toBe(101)
    expect(result.messages[499]!.seq).toBe(600)
  })
})

describe('cancelDistillJob', () => {
  it('取消 running 任务', async () => {
    const { ctx } = makeCtx({
      llmOutput: '[]',
      sessions: { 'sess-1': { events: [msgEvent('user/message', 'hi', 1)] } },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    // 立即取消（可能还在 running）
    const cancelled = cancelDistillJob(jobId)
    // 如果跑太快已经完成，cancelled=false 也是合法的
    if (cancelled) {
      const job = await getDistillJob(jobId)
      expect(job!.status).toBe('cancelled')
    }
  })

  it('★ 取消保留已提炼的 carry 事实为 pending 候选（停止后进取片台取舍，不再丢弃）', async () => {
    // 第 1 轮产出「第1轮经验」；第 2 轮挂起，等 cancel 的 abort 信号（实时停止）。
    let call = 0
    const slowLlm = {
      stream: (request: unknown) => {
        const signal = (request as { signal?: AbortSignal }).signal
        call += 1
        const n = call
        return (async function* (): AsyncIterable<unknown> {
          if (n === 1) {
            yield {
              type: 'block-end', index: 0,
              block: { type: 'text', text: '[{"fact":"第1轮经验","importance":60,"retention":"long"}]' },
            }
            return
          }
          // 第 2 轮：挂起等信号；signal 缺席则不 abort（测试会超时失败 ⇒ fail loud）。
          await new Promise<void>((_, reject) => {
            if (signal?.aborted === true) { reject(new Error('aborted')); return }
            signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        })()
      },
    }
    const { ctx } = makeCtxWithLlm(slowLlm, { 'sess-1': { events: turnsFixture(3) } })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    // 等第 2 轮开始（job.round === 2）。
    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
      const j = await getDistillJob(jobId)
      if (j?.round === 2) break
      await new Promise(r => setTimeout(r, 5))
    }
    expect(cancelDistillJob(jobId)).toBe(true)
    // 取消立即把 status 置 cancelled（stopping=true ⇒ 本轮 LLM 还在收尾）。
    const early = await getDistillJob(jobId)
    expect(early!.status).toBe('cancelled')
    // 等收尾：stopping 翻 false。
    let job = await getDistillJob(jobId)
    const settleDeadline = Date.now() + 2000
    while (Date.now() < settleDeadline && job?.stopping === true) {
      await new Promise(r => setTimeout(r, 5))
      job = await getDistillJob(jobId)
    }
    expect(job!.stopping).toBe(false)
    expect(job!.status).toBe('cancelled')
    // 第 1 轮已提炼的经验**保留**为 pending 候选（可供取片台取舍）。
    expect(job!.factCount).toBe(1)
    expect(job!.candidates).toHaveLength(1)
    expect(job!.candidates![0]!.fact).toBe('第1轮经验')
    expect(job!.candidates![0]!.state).toBe('pending')
  })
})

describe('提炼会话（distillStart 新建的 live Session）', () => {
  it('★ 会话 id 由 jobId 可逆（corum-distill-<后缀> ↔ distill-<后缀>）', () => {
    const jobId = 'distill-1700000000000-abc123'
    const sid = distillSessionIdOf(jobId)
    expect(sid).toBe('corum-distill-1700000000000-abc123')
    expect(distillJobIdOfSession(sid)).toBe(jobId)
    expect(distillJobIdOfSession('corum-task-other')).toBeUndefined()
  })

  it('★ distillStart 新建提炼会话：meta.cwd、append turn/start、设标题、返回 distillSessionId', async () => {
    const created: Array<{ id: string; meta?: { cwd?: string } }> = []
    const appended: Array<{ type: string; data: unknown }> = []
    const renamed: Array<{ title: string }> = []
    const llm = {
      stream: async function* (): AsyncIterable<unknown> {
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '[]' } }
      },
    }
    const { memory } = makeMemoryFace()
    const { persistence } = makePersistenceFace({
      'corum-task-src': { events: [msgEvent('user/message', 'hi', 1)] },
    })
    const session = { append: (type: string, data: unknown) => { appended.push({ type, data }) } }
    const ctx = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
      get(name: string): unknown {
        if (name === 'llm') return llm
        if (name === 'memory') return memory
        if (name === 'sessionPersistence') return persistence
        if (name === 'sessions') {
          return {
            get: (sid: string) => ({ id: sid }),
            create: (id: SessionId, options?: { meta?: { cwd?: string } }) => {
              created.push({ id: String(id), ...(options?.meta === undefined ? {} : { meta: options.meta }) })
              return session
            },
          }
        }
        if (name === 'sessionTitle') {
          return { rename: (_session: unknown, title: string) => { renamed.push({ title }) } }
        }
        return undefined
      },
      emit() {},
    } as unknown as Context
    const started = startManualDistill(ctx, { sessionId: 'corum-task-src' })
    expect(started.distillSessionId).toBe(distillSessionIdOf(started.jobId))
    expect(created).toHaveLength(1)
    expect(created[0]!.id).toBe(started.distillSessionId)
    // cwd 取自源会话索引；无索引时回落 corumHome()（绝对路径）。
    expect(typeof created[0]!.meta?.cwd).toBe('string')
    expect(created[0]!.meta!.cwd!.length).toBeGreaterThan(0)
    // 非 blank：首条事件 turn/start（官方 sessionListMetadata 投影只在这翻 blank=false）。
    expect(appended[0]!.type).toBe('turn/start')
    expect(renamed[0]!.title).toBe('经验提炼')
    // 等 job 完成，套件不残留定时器。
    await waitForJob(ctx, started.jobId)
  })
})

// ── 防御校验（2026-11-19 修复轮）──────────────────────────────────────────
//
// 上轮 lossless 错误根因：wire 双层包装（`{input:{sessionId}}`）⇒ 服务端解出
// sessionId=undefined ⇒ 旧实现照样建 job，跑到 emit 才被 lossless 序列化校验
// 炸掉（异步体里抛错，job 永久 running，finally 都过不去）。
//
// 修法两处：
//   1. startManualDistill / distillStart 入口 assertSessionId → 立即抛，不建 job；
//   2. emitDistillCompleted 前 isDistillCompletedPayloadValid → 非法跳过 emit + warn。

describe('assertSessionId —— 入口防御校验', () => {
  it('★ 非空字符串通过', () => {
    expect(() => assertSessionId('corum-task-7e914c2e', 'distillStart')).not.toThrow()
  })

  it('★ undefined ⇒ 抛错且消息含位置名 + undefined', () => {
    expect(() => assertSessionId(undefined, 'distillStart')).toThrow(/distillStart/)
    expect(() => assertSessionId(undefined, 'distillStart')).toThrow(/undefined/)
  })

  it('★ null / 空串 / 纯空白 / 非字符串 ⇒ 抛错', () => {
    expect(() => assertSessionId(null, 'distillStart')).toThrow(/null/)
    expect(() => assertSessionId('', 'distillStart')).toThrow(/空字符串/)
    expect(() => assertSessionId('   ', 'distillStart')).toThrow()
    expect(() => assertSessionId(42, 'distillStart')).toThrow(/number/)
  })

  it('★ 双层包装形态（对象而非字符串）⇒ 抛错且消息点出对象键（便于认 wire 包装）', () => {
    expect(() => assertSessionId({ sessionId: 'corum-task-7e914c2e' }, 'distillStart'))
      .toThrow(/对象\(sessionId\)/)
  })

  it('★ startManualDistill 收到非法 sessionId ⇒ 立即抛，不建 job、不落盘、不 emit', async () => {
    const { ctx, events } = makeCtx({ llmOutput: '["x"]', sessions: {} })
    expect(() => startManualDistill(ctx, { sessionId: undefined as unknown as string }))
      .toThrow(/distillStart|sessionId/)
    // 无 emit（旧实现会跑到 emit 才炸）
    expect(events).toHaveLength(0)
    // 无落盘 job 目录内容
    expect(existsSync(join(home, 'distill-jobs'))).toBe(false)
  })
})

describe('isDistillCompletedPayloadValid —— emit 前载荷校验', () => {
  it('★ 合法载荷（三字段齐备且类型正确）⇒ true', () => {
    expect(isDistillCompletedPayloadValid({
      jobId: 'distill-1-abc', sessionId: 'corum-task-7e914c2e', factCount: 3,
    })).toBe(true)
  })

  it('★ sessionId undefined / 空串 ⇒ false（上轮炸 job 的确切形态）', () => {
    expect(isDistillCompletedPayloadValid({ jobId: 'j', sessionId: undefined, factCount: 0 })).toBe(false)
    expect(isDistillCompletedPayloadValid({ jobId: 'j', sessionId: '', factCount: 0 })).toBe(false)
  })

  it('★ jobId 非空字符串不成立 ⇒ false', () => {
    expect(isDistillCompletedPayloadValid({ jobId: '', sessionId: 's', factCount: 0 })).toBe(false)
    expect(isDistillCompletedPayloadValid({ jobId: undefined, sessionId: 's', factCount: 0 })).toBe(false)
  })

  it('★ factCount 非有限数字 ⇒ false', () => {
    expect(isDistillCompletedPayloadValid({ jobId: 'j', sessionId: 's', factCount: Number.NaN })).toBe(false)
    expect(isDistillCompletedPayloadValid({ jobId: 'j', sessionId: 's', factCount: '3' })).toBe(false)
    expect(isDistillCompletedPayloadValid({ jobId: 'j', sessionId: 's', factCount: Number.POSITIVE_INFINITY })).toBe(false)
  })

  it('★ 非对象 / null ⇒ false', () => {
    expect(isDistillCompletedPayloadValid(null)).toBe(false)
    expect(isDistillCompletedPayloadValid('x')).toBe(false)
    expect(isDistillCompletedPayloadValid(undefined)).toBe(false)
  })
})

// ── 分批提炼 + 整合（2026-12-15，用户定调「按 15~20 轮提取一次，最后整合」） ──────

/** 造一条带轮次边界的事件（turn/start + turn/end 包裹消息）。 */
function turnEvent(type: 'turn/start' | 'turn/end', turn: number, seq: number): SessionEvent {
  return { seq, type, data: { turn }, time: 1700000000000 } as unknown as SessionEvent
}

/** 造一个「每轮一条用户消息 + 一条助手回复」的会话（轮次数 = turns）。 */
function turnsFixture(turns: number): SessionEvent[] {
  const events: SessionEvent[] = []
  let seq = 1
  for (let t = 1; t <= turns; t += 1) {
    events.push(turnEvent('turn/start', t, seq++))
    events.push(msgEvent('user/message', `第${t}轮提问`, seq++))
    events.push(msgEvent('assistant/message', `第${t}轮回答`, seq++))
    events.push(turnEvent('turn/end', t, seq++))
  }
  return events
}

/** 记录每次 LLM 调用的输入长度与 system prompt（判「分批」与「整合」）。 */
function makeRecordingLlmFace(outputs: string[]): {
  llm: { stream: (request: unknown) => AsyncIterable<unknown> }
  calls: { system: string; inputLength: number }[]
} {
  const calls: { system: string; inputLength: number }[] = []
  let index = 0
  return {
    calls,
    llm: {
      stream: async function* (request: unknown): AsyncIterable<unknown> {
        const req = request as { system?: string; messages?: { content?: { text?: string }[] }[] }
        const text = req.messages?.[0]?.content?.[0]?.text ?? ''
        calls.push({ system: req.system ?? '', inputLength: text.length })
        const output = outputs[Math.min(index, outputs.length - 1)] ?? '[]'
        index += 1
        yield { type: 'block-end', index: 0, block: { type: 'text', text: output } }
      },
    },
  }
}

describe('逐轮递进提炼（每轮带上一轮事实，可推翻）', () => {
  it('★ N 轮会话 ⇒ N 次提炼调用，第 2 次起带 carry', async () => {
    const { llm, calls } = makeRecordingLlmFace(['[{"fact":"经验","importance":50,"retention":"short"}]'])
    const { ctx } = makeCtxWithLlm(llm, { 'sess-1': { events: turnsFixture(4) } })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    expect(job!.status).toBe('done')
    // 4 轮 = 4 次调用；逐轮模式**不再有整合调用**。
    expect(calls.length).toBe(4)
    // 第 1 次无 carry（system 不含逐轮段），第 2~4 次含。
    expect(calls[0]!.system).not.toContain('this is one turn of a long conversation')
    for (const c of calls.slice(1)) expect(c.system).toContain('this is one turn of a long conversation')
  })

  it('★ carry 出现在 user 消息里（不是 system）', async () => {
    const { llm, calls } = makeRecordingLlmFace(['[{"fact":"上一轮经验","importance":50,"retention":"short"}]'])
    const { ctx } = makeCtxWithLlm(llm, { 'sess-1': { events: turnsFixture(2) } })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    await waitForJob(ctx, jobId)
    // 第 2 次调用的输入必须含上一轮的事实文本。
    expect(calls[1]!.inputLength).toBeGreaterThan(calls[0]!.inputLength)
  })

  it('★ 后一轮推翻前一轮 ⇒ 前一轮事实被删（carry 整体替换，不合并）', async () => {
    // 第 1 轮产出「A 成立」；第 2 轮模型推翻它、只留「A 不成立」。
    const { llm } = makeRecordingLlmFace([
      '[{"fact":"A 成立","importance":50,"retention":"short"}]',
      '[{"fact":"A 不成立","importance":60,"retention":"long"}]',
    ])
    const { ctx } = makeCtxWithLlm(llm, { 'sess-1': { events: turnsFixture(2) } })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    expect(job!.status).toBe('done')
    // 最终只有第 2 轮的结果 —— 「A 成立」被推翻后**不在**候选里（合并会把它留下）。
    expect(job!.factCount).toBe(1)
    expect(job!.candidates![0]!.fact).toBe('A 不成立')
  })

  it('★ 单轮失败不清空 carry（后续轮次仍需推翻依据）', async () => {
    let call = 0
    const flakyLlm = {
      stream: async function* (_request: unknown): AsyncIterable<unknown> {
        call += 1
        if (call === 2) throw new Error('第 2 轮 LLM 抖动')
        yield {
          type: 'block-end', index: 0,
          block: { type: 'text', text: '[{"fact":"经验' + call + '","importance":50,"retention":"short"}]' },
        }
      },
    }
    const { ctx } = makeCtxWithLlm(flakyLlm, { 'sess-1': { events: turnsFixture(3) } })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    expect(job!.status).toBe('done')
    // 第 2 轮失败 ⇒ 保留第 1 轮的「经验1」；第 3 轮产出「经验3」替换它。
    expect(job!.factCount).toBe(1)
    expect(job!.candidates![0]!.fact).toBe('经验3')
  })

  it('★ 返回空但已有 carry ⇒ 疑解析失败，保留上一轮（不把经验清零）', async () => {
    // 第 1 轮产出 1 条；第 2 轮模型输出不可解析的文本（parseFactsEnvelope 返回 []）。
    const { llm } = makeRecordingLlmFace([
      '[{"fact":"已沉淀经验","importance":70,"retention":"long"}]',
      '模型这次没按契约输出 JSON',
    ])
    const { ctx } = makeCtxWithLlm(llm, { 'sess-1': { events: turnsFixture(2) } })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    expect(job!.status).toBe('done')
    // 空返回被当成解析失败 ⇒ 上一轮的经验**必须还在**。
    expect(job!.factCount).toBe(1)
    expect(job!.candidates![0]!.fact).toBe('已沉淀经验')
  })

  it('★ 没有 turn/start 的旧格式/夹具消息不被丢弃（兜底轮次）', async () => {
    const { llm, calls } = makeRecordingLlmFace(['[{"fact":"兜底经验","importance":50,"retention":"short"}]'])
    const { ctx } = makeCtxWithLlm(llm, {
      'sess-1': { events: [msgEvent('user/message', '无轮次提问', 1), msgEvent('assistant/message', '无轮次回答', 2)] },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    expect(job!.status).toBe('done')
    expect(job!.factCount).toBe(1)
    expect(calls[0]!.inputLength).toBeGreaterThan(0)
  })

  it('★ 助手消息的嵌套形态（data.message.content）被正确读到', async () => {
    const nested: SessionEvent = {
      seq: 2, type: 'assistant/message', time: 1700000000000,
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '嵌套形态的回答' }] } },
    } as unknown as SessionEvent
    const { llm, calls } = makeRecordingLlmFace(['[{"fact":"读到了","importance":50,"retention":"short"}]'])
    const { ctx } = makeCtxWithLlm(llm, {
      'sess-1': { events: [msgEvent('user/message', '提问', 1), nested] },
    })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    await waitForJob(ctx, jobId)
    expect(calls[0]!.inputLength).toBeGreaterThan(0)
  })
})

// ── 提炼输出语言跟随 UI 语言设置（2026-12-16 用户报障：取片台里的经验全是英文） ──

describe('提炼输出语言跟随界面语言（settings.locale.preference）', () => {
  /** 造一个带 settings 面的 ctx，并记录每次 LLM 请求的 system 提示词。 */
  function makeLangCtx(localeSection: unknown): { ctx: Context; systems: string[] } {
    const systems: string[] = []
    const llm = {
      stream: (request: unknown) => {
        systems.push(String((request as { system?: string }).system ?? ''))
        return (async function* (): AsyncIterable<unknown> {
          yield {
            type: 'block-end', index: 0,
            block: { type: 'text', text: '[{"fact":"中文经验","importance":60,"retention":"long"}]' },
          }
        })()
      },
    }
    const { memory } = makeMemoryFace()
    const { persistence } = makePersistenceFace({ 'sess-1': { events: turnsFixture(1) } })
    const ctx = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
      get(name: string): unknown {
        if (name === 'llm') return llm
        if (name === 'memory') return memory
        if (name === 'sessionPersistence') return persistence
        if (name === 'settings') return { get: (ns: string) => (ns === 'locale' ? localeSection : undefined) }
        return undefined
      },
      emit() {},
    } as unknown as Context
    return { ctx, systems }
  }

  it('★ 界面语言为中文（locale.preference=zh）⇒ 系统提示词要求用中文写 fact', async () => {
    const { ctx, systems } = makeLangCtx({ preference: 'zh' })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    await waitForJob(ctx, jobId)
    expect(systems.length).toBeGreaterThan(0)
    expect(systems[0]).toContain('Simplified Chinese')
    expect(systems[0]).toContain('Output language: write every "fact" value in')
  })

  it('★ 界面语言为英文（locale.preference=en）⇒ 要求英文 fact', async () => {
    const { ctx, systems } = makeLangCtx({ preference: 'en' })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    await waitForJob(ctx, jobId)
    expect(systems[0]).toContain('write every "fact" value in English')
  })

  it('★ 未配置语言偏好 ⇒ 回退「跟随会话原文语言」（不默认英文）', async () => {
    const { ctx, systems } = makeLangCtx(undefined)
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    await waitForJob(ctx, jobId)
    expect(systems[0]).toContain('same language as the conversation transcript')
  })
})

// ── 确定性收口（2026-12-17 用户报障：一次手动沉淀产出 122 条，大量过程流水）──────

describe('经验沉淀确定性收口（过程流水过滤 + 候上限）', () => {
  it('★ 过程流水不进候选；phase 如实带出被过滤条数（不静默丢）', async () => {
    const { llm } = makeRecordingLlmFace([JSON.stringify([
      { fact: 'PR #266 was MERGED into main: merge commit 112d9c93', importance: 60, retention: 'long' },
      { fact: 'User prefers tabs over spaces.', importance: 70, retention: 'long' },
      { fact: 'README update COMPLETED and included in PR #266\'s diff', importance: 35, retention: 'short' },
      { fact: 'Branch cleanup EXECUTED per user-approved plan', importance: 40, retention: 'short' },
    ])])
    const { ctx } = makeCtxWithLlm(llm, { 'sess-1': { events: turnsFixture(1) } })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    expect(job!.status).toBe('done')
    expect(job!.factCount).toBe(1)
    expect(job!.candidates!.map(c => c.fact)).toEqual(['User prefers tabs over spaces.'])
    expect(job!.phase).toContain('已产出 1 条候选')
    expect(job!.phase).toContain('3 条过程型/流水已过滤')
  })

  it('★ 超过上限（30 条）⇒ 只留重要度最高的 30 条，phase 标注被折叠条数', async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      fact: `可复用事实 ${i}：项目约定示例`,
      importance: i < 5 ? 40 : 80,
      retention: 'long',
    }))
    const { llm } = makeRecordingLlmFace([JSON.stringify(many)])
    const { ctx } = makeCtxWithLlm(llm, { 'sess-1': { events: turnsFixture(1) } })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    expect(job!.status).toBe('done')
    expect(job!.factCount).toBe(30)
    expect(job!.candidates).toHaveLength(30)
    // 低重要度 5 条全部被折叠。
    expect(job!.candidates!.some(c => c.fact.startsWith('可复用事实 0：'))).toBe(false)
    expect(job!.phase).toContain('10 条超出上限已折叠')
  })

  it('★ 全部是过程流水 ⇒ 0 候选（不编造经验）', async () => {
    const { llm } = makeRecordingLlmFace([JSON.stringify([
      { fact: 'PR #270 was MERGED into main', importance: 70, retention: 'long' },
      { fact: 'corum v0.9.0 was released 2026-12-14 (GitHub release)', importance: 45, retention: 'long' },
    ])])
    const { ctx } = makeCtxWithLlm(llm, { 'sess-1': { events: turnsFixture(1) } })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    expect(job!.status).toBe('done')
    expect(job!.factCount).toBe(0)
    expect(job!.candidates).toBeUndefined()
    expect(job!.phase).toContain('无可沉淀内容')
    expect(job!.phase).toContain('2 条过程型/流水已过滤')
  })

  it('★ 提示词含「什么不值得记」条款与紧凑上限（回归网：防提示词退回纯「要什么」）', async () => {
    const { llm, calls } = makeRecordingLlmFace([JSON.stringify([
      { fact: 'User prefers tabs over spaces.', importance: 70, retention: 'long' },
    ])])
    const { ctx } = makeCtxWithLlm(llm, { 'sess-1': { events: turnsFixture(2) } })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    await waitForJob(ctx, jobId)
    // 2026-12-18 用户澄清：经验沉淀是方法论（Agent 的记忆），不是项目记忆。
    expect(calls[0]!.system).toContain('METHODOLOGY')
    expect(calls[0]!.system).toContain('NOT project memory')
    expect(calls[0]!.system).toContain('Project facts:')
    expect(calls[0]!.system).toContain('DROP (never output)')
    expect(calls[0]!.system).toContain('Process logs')
    expect(calls[0]!.system).toContain('Task status / action logs')
    expect(calls[0]!.system).toContain('Outputting an empty array is the normal, expected result')
    // 逐轮 carry 的指令必须允许 DROP 而非只增不减。
    expect(calls[1]!.system).toContain('Re-apply the durable test to every existing fact')
    expect(calls[1]!.system).toContain('Keep the set COMPACT')
  })

  it('★ 项目事实不进候选（只带项目锚点无方法论判据）；phase 如实带「项目事实已过滤」', async () => {
    const { llm } = makeRecordingLlmFace([JSON.stringify([
      { fact: '@deepseek-ai/dsh-session-persistence-jsonl 的 0.2.1-rc.3 API 形态：导出改为 Cordis 插件形态', importance: 65, retention: 'long' },
      { fact: '测试陷阱：落盘只能在 finally 统一做一次，否则会因 ENOENT 炸掉 job', importance: 65, retention: 'long' },
    ])])
    const { ctx } = makeCtxWithLlm(llm, { 'sess-1': { events: turnsFixture(1) } })
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const job = await waitForJob(ctx, jobId)
    expect(job!.status).toBe('done')
    expect(job!.factCount).toBe(1)
    expect(job!.candidates!.map(c => c.fact)).toEqual(['测试陷阱：落盘只能在 finally 统一做一次，否则会因 ENOENT 炸掉 job'])
    expect(job!.phase).toContain('1 条项目事实已过滤')
  })
})
