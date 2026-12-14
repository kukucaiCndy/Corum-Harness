/**
 * corum-navigation real-service spec — reference lifecycle and selection semantics.
 *
 * This is a **real service test**: it creates a genuine cordis `Context`,
 * provides a mock `ISessions` (real interface, fake retain/release tracking),
 * registers the real navigation plugin via its `apply(ctx)` entry, and drives
 * `ctx.corumNavigation.openSession/clearSelection/dispose` directly.
 *
 * What is tested (behaviorally, not by re-implementing the algorithm):
 * - open A → selection reflects A, 1 live reference
 * - open A → B → selection reflects B, A released, only 1 live reference
 * - rapid switching A→B→C→D → only D live, A/B/C released
 * - clearSelection → selection empty, reference released
 * - dispose (context destroy) → held reference released
 * - retain throw → existing selection not corrupted (previous reference stays live)
 *
 * The mock `ISessions` implements `retain` + `release` tracking with real
 * `SessionReference` objects (matching the official interface). No algorithm
 * is duplicated — we assert on the observable behavior of the real service.
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type {
  ISessions,
  SessionReference,
  SessionRetainOptions,
  SessionTarget,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

// ── Mock ISessions (real interface, fake retain/release tracking) ───────────

interface MockRefRecord {
  sessionId: SessionId
  released: boolean
  releaseCount: number
}

function createMockSessions() {
  const refs: MockRefRecord[] = []

  const retain = vi.fn((target: SessionTarget, _options: SessionRetainOptions): SessionReference => {
    const id = String(target) as SessionId
    const record: MockRefRecord = { sessionId: id, released: false, releaseCount: 0 }
    refs.push(record)
    return {
      sessionId: id,
      binding: {} as never,
      ready: Promise.resolve({} as never),
      release(): void {
        record.released = true
        record.releaseCount += 1
      },
    }
  })

  // Minimal ISessions surface — only what corumNavigation uses (retain).
  // The other members are stubbed to satisfy the interface.
  const mock = {
    retain,
    list: {} as ObservableSnapshot<never>,
    using: vi.fn(),
    retainInfo: vi.fn(),
    searchResultLimit: 10,
    create: vi.fn(),
  } as unknown as ISessions

  return Object.assign(mock, {
    retain,
    allRefs: () => refs,
    liveRefs: () => refs.filter(r => !r.released),
    releasedRefs: () => refs.filter(r => r.released),
  })
}

// ── Setup: real cordis Context + real navigation plugin ─────────────────────

/**
 * 会话列表的假快照源（`ISessions.list`）。
 *
 * 恢复逻辑要读 `phase` 与 `ids`：`pending` 阶段的 `ids` 不可信（还没到齐），
 * 所以判据必须先等 `ready`。这里给一个可推进的假源，让测试能覆盖
 * 「pending → ready」这个真实时序。
 */
function createMockList() {
  let state: { phase: string; ids: string[] } = { phase: 'pending', ids: [] }
  const subscribers = new Set<() => void>()
  return {
    getSnapshot: () => state,
    subscribe: (fn: () => void) => {
      subscribers.add(fn)
      return () => { subscribers.delete(fn) }
    },
    /** 推进到 ready 并通知订阅者（模拟列表到齐）。 */
    becomeReady(ids: string[]): void {
      state = { phase: 'ready', ids }
      for (const fn of [...subscribers]) fn()
    },
    /** 不改状态、只通知订阅者（模拟官方 `publishRetention` → `list.set` 的同步通知）。 */
    notify(): void {
      for (const fn of [...subscribers]) fn()
    },
    subscriberCount: () => subscribers.size,
  }
}

async function setupNavigation(options: {
  /** 假 IPC 桥：返回「上次选中的会话」记录；缺省 = 无记录（不恢复）。 */
  lastSession?: { sessionId: string; at: number } | null
  /** 会话列表源；缺省给一个恒 pending 的（现有用例不关心恢复）。 */
  list?: ReturnType<typeof createMockList>
} = {}) {
  const ctx = new Context()
  const mockSessions = createMockSessions()
  const list = options.list ?? createMockList()
  // 恢复逻辑读 list；retain 走 mockSessions。把 list 挂到同一个 mock 上。
  ;(mockSessions as unknown as { list: unknown }).list = list
  // Provide the mock sessions service so the navigation plugin's
  // `inject = ['sessions']` dependency is satisfied.
  ctx.provide('sessions', mockSessions)

  // 假 IPC 桥（window.corumDesktop 的窄化面）。记录写入以便断言「恢复不重复写」。
  const writes: string[] = []
  ;(globalThis as unknown as { window: unknown }).window = {
    corumDesktop: {
      getLastSession: async () => options.lastSession ?? null,
      setLastSession: async (id: string) => { writes.push(id) },
    },
  }

  // Register the real navigation plugin. applyCorumSessionNavigation calls
  // `ctx.plugin(CorumSessionNavigationServiceImpl, ctx.sessions)` which is
  // async (returns a Fiber). We call it, then flush the microtask queue to
  // let the service register before we read ctx.corumNavigation.
  const { applyCorumSessionNavigation } = await import('../src/client/corum-navigation.ts')
  // We need the fiber returned by ctx.plugin to dispose it later.
  // applyCorumSessionNavigation doesn't return it, so we capture it by
  // intercepting ctx.plugin.
  let fiber: { dispose: () => Promise<void> } | undefined
  const origPlugin = ctx.plugin.bind(ctx)
  ctx.plugin = ((plugin: never, ...args: never[]) => {
    const f = origPlugin(plugin as unknown as Parameters<typeof origPlugin>[0], ...(args as unknown[]))
    fiber = f as { dispose: () => Promise<void> }
    return f
  }) as typeof ctx.plugin
  applyCorumSessionNavigation(ctx)
  // Flush microtasks: ctx.plugin's fiber resolves the service registration.
  await new Promise(r => setTimeout(r, 0))
  // 恢复逻辑是异步的（读 IPC → 等列表 ready）：再放一轮，让「读记录」这步落地。
  await new Promise(r => setTimeout(r, 0))

  return { ctx, mockSessions, nav: ctx.corumNavigation, fiber: fiber!, list, writes }
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('corum-navigation real service', () => {
  it('openSession retains a reference and sets selection', async () => {
    const { nav, mockSessions } = await setupNavigation()

    nav.openSession('session-a' as SessionTarget)

    const snapshot = nav.selection.getSnapshot()
    expect(snapshot.sessionId).toBe('session-a')
    expect(mockSessions.allRefs()).toHaveLength(1)
    expect(mockSessions.liveRefs()).toHaveLength(1)
  })

  it('open A → B releases old reference, only 1 live', async () => {
    const { nav, mockSessions } = await setupNavigation()

    nav.openSession('session-a' as SessionTarget)
    nav.openSession('session-b' as SessionTarget)

    const snapshot = nav.selection.getSnapshot()
    expect(snapshot.sessionId).toBe('session-b')
    expect(mockSessions.allRefs()).toHaveLength(2)
    expect(mockSessions.liveRefs()).toHaveLength(1)
    expect(mockSessions.liveRefs()[0]!.sessionId).toBe('session-b')
    expect(mockSessions.releasedRefs()[0]!.sessionId).toBe('session-a')
  })

  it('rapid switching A→B→C→D releases all but last', async () => {
    const { nav, mockSessions } = await setupNavigation()

    for (const id of ['a', 'b', 'c', 'd']) {
      nav.openSession(id as SessionTarget)
    }

    const snapshot = nav.selection.getSnapshot()
    expect(snapshot.sessionId).toBe('d')
    expect(mockSessions.allRefs()).toHaveLength(4)
    expect(mockSessions.liveRefs()).toHaveLength(1)
    expect(mockSessions.liveRefs()[0]!.sessionId).toBe('d')
    expect(mockSessions.releasedRefs()).toHaveLength(3)
  })

  it('clearSelection releases reference and empties selection', async () => {
    const { nav, mockSessions } = await setupNavigation()

    nav.openSession('session-a' as SessionTarget)
    expect(mockSessions.liveRefs()).toHaveLength(1)

    nav.clearSelection()

    const snapshot = nav.selection.getSnapshot()
    expect(snapshot.sessionId).toBeUndefined()
    expect(mockSessions.liveRefs()).toHaveLength(0)
    expect(mockSessions.releasedRefs()).toHaveLength(1)
  })

  it('dispose (fiber teardown) releases held reference', async () => {
    const { nav, mockSessions, fiber } = await setupNavigation()

    nav.openSession('session-a' as SessionTarget)
    expect(mockSessions.liveRefs()).toHaveLength(1)

    // Dispose the plugin fiber — this triggers the service's effect teardown
    // which releases the held main reference.
    await fiber.dispose()

    expect(mockSessions.liveRefs()).toHaveLength(0)
    expect(mockSessions.releasedRefs()).toHaveLength(1)
  })

  it('retain throw does not corrupt existing selection', async () => {
    const { nav, mockSessions } = await setupNavigation()

    nav.openSession('session-a' as SessionTarget)

    // Make the next retain call throw.
    mockSessions.retain.mockImplementationOnce(() => {
      throw new Error('retain failed')
    })

    // openSession should propagate the throw (the service does not try/catch).
    expect(() => nav.openSession('session-b' as SessionTarget)).toThrow('retain failed')

    // The previous selection is unchanged — session-a is still selected and live.
    const snapshot = nav.selection.getSnapshot()
    expect(snapshot.sessionId).toBe('session-a')
    expect(mockSessions.liveRefs()).toHaveLength(1)
    expect(mockSessions.liveRefs()[0]!.sessionId).toBe('session-a')
  })

  it('selection observable notifies subscribers on change', async () => {
    const { nav } = await setupNavigation()
    const seen: (string | undefined)[] = []
    nav.selection.subscribe(() => {
      seen.push(nav.selection.getSnapshot().sessionId)
    })

    nav.openSession('session-a' as SessionTarget)
    nav.openSession('session-b' as SessionTarget)
    nav.clearSelection()

    // At least the transitions should have been observed.
    expect(seen).toContain('session-a')
    expect(seen).toContain('session-b')
    expect(seen).toContain(undefined)
  })
})

// ── #258：启动时恢复「上次选中的会话」───────────────────────────────────────
//
// host 重启 → 外壳整页重载 → 选择是纯内存的、已归零。没有这一组行为，用户会被
// 带回默认会话、丢掉任务上下文。

describe('corum-navigation 启动恢复（#258）', () => {
  it('★ 列表 ready 且记下的 id 在列表里 ⇒ 自动恢复到该会话', async () => {
    const list = createMockList()
    const { nav } = await setupNavigation({ lastSession: { sessionId: 'session-a', at: 1 }, list })

    // 列表还在 pending：不能判「不存在」（ids 是空的，会误杀有效会话）。
    expect(nav.selection.getSnapshot().sessionId).toBeUndefined()
    list.becomeReady(['session-a', 'session-b'])

    expect(nav.selection.getSnapshot().sessionId).toBe('session-a')
  })

  it('★ 列表 ready 但记下的 id 不在列表里 ⇒ 不恢复（可能是别的 home / 已删除）', async () => {
    const list = createMockList()
    const { nav, mockSessions } = await setupNavigation({ lastSession: { sessionId: 'gone', at: 1 }, list })

    list.becomeReady(['session-a'])

    expect(nav.selection.getSnapshot().sessionId).toBeUndefined()
    // 绝不能去 retain 一个不存在的会话。
    expect(mockSessions.allRefs()).toHaveLength(0)
  })

  it('没有记录 ⇒ 不恢复', async () => {
    const list = createMockList()
    const { nav } = await setupNavigation({ lastSession: null, list })
    list.becomeReady(['session-a'])
    expect(nav.selection.getSnapshot().sessionId).toBeUndefined()
  })

  it('★ 用户在恢复完成前主动切了会话 ⇒ 恢复让路（不被拉回旧会话）', async () => {
    const list = createMockList()
    const { nav } = await setupNavigation({ lastSession: { sessionId: 'session-a', at: 1 }, list })

    // 列表还 pending，用户已经切到 session-b。
    nav.openSession('session-b' as SessionTarget)
    // 之后列表才 ready —— 恢复必须作废。
    list.becomeReady(['session-a', 'session-b'])

    expect(nav.selection.getSnapshot().sessionId).toBe('session-b')
  })

  it('★ 恢复只试一次：之后再变列表也不重试', async () => {
    const list = createMockList()
    const { nav } = await setupNavigation({ lastSession: { sessionId: 'session-a', at: 1 }, list })

    list.becomeReady(['session-a'])
    expect(nav.selection.getSnapshot().sessionId).toBe('session-a')

    // 判据要能区分「用户主动切走」与「恢复自己重试」——只测前者的那条会被
    // userTouched 单独兜住，测不出 restoreAttempted 缺失。所以这里**不**经
    // openSession（它会置 userTouched），而是让列表再变一次、且记下的 id 仍在。
    // 若恢复可重试，它会再 retain 一次 session-a（多一个引用）。
    const refsBefore = nav.selection.getSnapshot().sessionId
    list.becomeReady(['session-a', 'session-b', 'session-c'])
    expect(nav.selection.getSnapshot().sessionId).toBe(refsBefore)
  })

  it('★ 恢复成功后不再写记录（值相同，纯冗余）', async () => {
    const list = createMockList()
    const { writes } = await setupNavigation({ lastSession: { sessionId: 'session-a', at: 1 }, list })
    list.becomeReady(['session-a'])
    expect(writes).toEqual([])
  })

  it('★ 恢复只 retain 一次：列表反复变化不会重复 retain（引用泄漏判据）', async () => {
    const list = createMockList()
    const { mockSessions } = await setupNavigation({ lastSession: { sessionId: 'session-a', at: 1 }, list })

    list.becomeReady(['session-a'])
    expect(mockSessions.allRefs()).toHaveLength(1)
    // 再变两次列表：恢复若可重试，这里会变成 3 个引用。
    list.becomeReady(['session-a', 'session-b'])
    list.becomeReady(['session-a', 'session-b', 'session-c'])
    expect(mockSessions.allRefs()).toHaveLength(1)
    expect(mockSessions.liveRefs()).toHaveLength(1)
  })

  it('切会话会记下选择；清选择会清记录', async () => {
    const { nav, writes } = await setupNavigation()
    nav.openSession('session-a' as SessionTarget)
    nav.openSession('session-b' as SessionTarget)
    nav.clearSelection()
    // 异步写入：放一轮微任务。
    await new Promise(r => setTimeout(r, 0))
    expect(writes).toEqual(['session-a', 'session-b', ''])
  })

  it('★ 恢复后订阅被退掉（不泄漏到运行期）', async () => {
    const list = createMockList()
    await setupNavigation({ lastSession: { sessionId: 'session-a', at: 1 }, list })
    list.becomeReady(['session-a'])
    // tryRestore 返回 true ⇒ 内部 unsubscribe() 已调用。
    expect(list.subscriberCount()).toBe(0)
  })

  it('★ dispose 时退掉仍在 pending 的订阅（否则会回调到已废弃的实例）', async () => {
    const list = createMockList()
    const { fiber } = await setupNavigation({ lastSession: { sessionId: 'session-a', at: 1 }, list })
    // 列表一直 pending ⇒ 订阅还挂着。
    expect(list.subscriberCount()).toBe(1)
    await fiber.dispose()
    expect(list.subscriberCount()).toBe(0)
  })

  it('★ retain 同步通知列表（官方 publishRetention）不重入成死循环', async () => {
    const list = createMockList()
    const { nav, mockSessions } = await setupNavigation({ lastSession: { sessionId: 'session-a', at: 1 }, list })

    // 官方 `ClientSessions.publishRetention` 在 `retainedBy` 变化时**同步** `list.set`
    // 并通知订阅者；retain 与 release 都会走到它。这里让 mock 复现同一时序。
    const base = mockSessions.retain.getMockImplementation()!
    let retainCalls = 0
    mockSessions.retain.mockImplementation((target, options) => {
      retainCalls += 1
      const ref = base(target, options)
      const release = ref.release.bind(ref)
      ref.release = () => { release(); list.notify() }
      list.notify()
      return ref
    })

    // 修复前：恢复回调在 retain 期间被重入 ⇒ 无限递归（栈溢出后被 tryRestore 的
    // catch 吞掉），retainCalls 会是成百上千。修复后定局先于 retain ⇒ 只 retain 一次。
    list.becomeReady(['session-a'])

    expect(retainCalls).toBe(1)
    expect(mockSessions.allRefs()).toHaveLength(1)
    expect(nav.selection.getSnapshot().sessionId).toBe('session-a')
    expect(list.subscriberCount()).toBe(0)
  })
})
