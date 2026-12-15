/**
 * BUG-6（2026-12-15 复现）：`persistJob` 的 write→stat 竞态毒化「内存↔磁盘对齐时点」。
 *
 * 现象（CI 偶发红，三平台都出现过）：
 *   `expected '已产出 1 条候选' to be '一致性命中'` —— `getDistillJob` 返回了陈旧的内存快照。
 *
 * 真因：`persistJob` 写盘后 `stat` 取 mtime 记 `distillJobStamps`。这两步之间若被**外部
 * 改写**插入（BUG-6 用例正是这种：写外部记录 + utimes 未来时间），`stat` 会把**对方的**
 * mtime 记成「与内存对齐的时点」⇒ 之后 `resolveJob` 的 `fromDisk.mtimeMs > stamp` 恒假
 * ⇒ 永远返回内存快照。
 *
 * 本用例把那个交叠**确定性**地造出来：在 writeFile 返回后、stat 之前插入外部改写。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, utimesSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 在 `node:fs/promises.writeFile` 返回后注入一次外部改写（一次性的）。 */
const hook = vi.hoisted(() => ({ afterWrite: null as null | (() => void) }))

vi.mock('node:fs/promises', async (importActual) => {
  const actual = await importActual<typeof import('node:fs/promises')>()
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      const result = await actual.writeFile(...args)
      const fn = hook.afterWrite
      if (fn !== null) {
        hook.afterWrite = null
        fn()
      }
      return result
    },
  }
})

const { startManualDistill, getDistillJob } = await import('../src/memory-distill.ts')
import type { Context } from '@deepseek-ai/cordis'

const MARK = '一致性命中'

function makeCtx(): Context {
  const llm = {
    stream: async function* (): AsyncIterable<unknown> {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '[{"fact":"候选","importance":50,"retention":"short"}]' } }
    },
  }
  const memory = { deleteBySource: async () => 0 }
  const persistence = {
    async list() { return [{ header: { id: 'sess-1' } }] },
    async open() {
      return {
        read: async () => ({ events: [{ seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: 'hi' }] }, time: 1700000000000 }] }),
        close: async () => {},
      }
    },
  }
  const ctx = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
    get(name: string): unknown {
      if (name === 'llm') return llm
      if (name === 'memory') return memory
      if (name === 'sessionPersistence') return persistence
      if (name === 'sessions') return { get: (sid: string) => ({ id: sid }) }
      return undefined
    },
    emit() {},
  }
  return ctx as unknown as Context
}

let home: string
let oldCorumHome: string | undefined
let oldDshHome: string | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'corum-distill-race-'))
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

describe('BUG-6：persistJob 的 write→stat 竞态', () => {
  it('★ writeFile 与 stat 之间被外部改写 ⇒ 不得毒化对齐时点（磁盘胜出）', async () => {
    const ctx = makeCtx()
    const { jobId } = startManualDistill(ctx, { sessionId: 'sess-1' })
    const file = join(home, 'distill-jobs', `${jobId}.json`)
    // 在 persistJob 的 writeFile 返回之后、stat 之前，插入一次「外部改写」。
    hook.afterWrite = () => {
      writeFileSync(file, JSON.stringify({
        jobId, status: 'done', factCount: 3, phase: MARK, sessionId: 'sess-1',
        origin: 'manual', source: 'manual-distill:sess-1', author: 'user',
      }))
      const future = new Date(Date.now() + 60 * 60_000)
      utimesSync(file, future, future)
    }
    // 等 hook 真的触发（说明外部改写已落在盘上）。
    await new Promise<void>((resolve, reject) => {
      const t0 = Date.now()
      const tick = (): void => {
        if (hook.afterWrite === null) return resolve()
        if (Date.now() - t0 > 8000) return reject(new Error('hook 未触发（persistJob 没写盘？）'))
        setTimeout(tick, 10)
      }
      tick()
    })
    // 盘上此刻是外部记录（未来 mtime）。
    expect(JSON.parse(readFileSync(file, 'utf8')).phase).toBe(MARK)
    // 关键判据：getDistillJob 必须看到**磁盘上**的新内容，而不是陈旧的内存快照。
    const job = await getDistillJob(jobId)
    expect(job!.phase).toBe(MARK)
  })
})
