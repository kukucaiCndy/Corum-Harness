/**
 * S22 第三阶段「AI 修改审查 · 与左侧 Review 卡双向同步」—— Review 卡数据源侧（
 * `review-source.ts`）的行为规格。用可编程的 `ReviewSyncCapability` 模拟
 * cordis 服务 `corumReviewSync`（真实现见 desktop 的 `editor/review-sync.ts`）：
 *
 * 1. 投影：编辑器侧待审块数进卡片（`pendingHunks`）；**待审归零的文件从卡片消失**；
 * 2. 双向：编辑器 `onChange` → 卡片立刻重新投影（不等轮询、不重新打 RPC）；
 * 3. 「保留此文件」/「全部保留」→ 走编辑器的 acceptFile / acceptAll（用户裁决 3/4）；
 * 4. **核心**：Review 卡「撤销此文件」= 只拒待审块（走编辑器 rejectFile），已接受的块
 *    不动 —— 编辑器已知的文件**不打** host `corumReview/rollback`；
 * 5. 边界：编辑器**没打开**的文件（快照里没有它）没有块状态 ⇒ 保留走「标记已看过」、
 *    撤销仍走既有 host rollback 路径（旧行为不回退）。
 */
import { describe, it, expect, vi } from 'vitest'
import { createReviewSource, type ReviewSyncCapability } from '../src/client/chat/review-source.ts'

interface SnapshotValue {
  workspace: string | null
  roundIndex: number
  files: { path: string; added: number; removed: number; hash: string }[]
}

type EditorFile = { path: string; pending: number; total: number }

/** 可编程的编辑器侧同步能力（模拟 corumReviewSync 服务）。 */
function makeSync(initial: EditorFile[] = []) {
  let files: EditorFile[] = initial
  let snapshot: { readonly files: readonly EditorFile[] } = { files }
  const listeners = new Set<() => void>()
  const calls: unknown[][] = []
  const sync: ReviewSyncCapability = {
    getPendingCount: path => files.find(file => file.path === path.replace(/^\/+/, ''))?.pending ?? 0,
    getSnapshot: () => snapshot,
    onChange: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    acceptFile: (path) => { calls.push(['acceptFile', path]) },
    rejectFile: async (path) => { calls.push(['rejectFile', path]) },
    acceptAll: () => { calls.push(['acceptAll']) },
    rejectAll: async () => { calls.push(['rejectAll']) },
  }
  /** 编辑器侧发布新的审查态快照（等价于编辑器接受 / 拒绝 / 新开文件）。 */
  const editorPublish = (next: EditorFile[]): void => {
    files = next
    snapshot = { files: next }
    for (const listener of [...listeners]) listener()
  }
  return { sync, calls, editorPublish, listenerCount: () => listeners.size }
}

function makeConnection(snapshots: SnapshotValue[], calls: unknown[][]) {
  let idx = 0
  const rpc = {
    call: vi.fn(async (_scope: string, method: string, input: { args: Record<string, unknown> }) => {
      calls.push([method, input.args])
      if (method === 'corumReview/recoveries') return { ok: true, value: [] }
      if (method === 'corumReview/rollback') return { ok: true, value: { ok: true, restored: 1, failed: 0 } }
      const snap = snapshots[idx] ?? snapshots[snapshots.length - 1]!
      idx++
      return { ok: true, value: snap }
    }),
  }
  return { rpc } as unknown as Parameters<typeof createReviewSource>[1]
}

function makeEventSource() {
  const listeners = new Set<() => void>()
  return {
    subscribe: vi.fn((listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }),
    getSnapshot: vi.fn(() => ({ entries: [], hasMore: false, revision: 0, change: { kind: 'replace', entries: [] } })),
    listeners,
  } as unknown as Parameters<typeof createReviewSource>[2] & { listeners: Set<() => void> }
}

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))

const FILE_A = { path: 'src/a.ts', added: 3, removed: 1, hash: 'ha' }
const FILE_B = { path: 'src/b.ts', added: 2, removed: 0, hash: 'hb' }

describe('review-source × 编辑器审查同步（S22 第三阶段）', () => {
  it('投影：编辑器待审块数进卡片（pendingHunks）；待审归零的文件从卡片消失；未知文件不带块数', async () => {
    const sync = makeSync([{ path: 'src/a.ts', pending: 2, total: 3 }])
    const rpcCalls: unknown[][] = []
    const conn = makeConnection([{ workspace: '/ws', roundIndex: 1, files: [FILE_A, FILE_B] }], rpcCalls)
    const source = createReviewSource('session-1', conn, makeEventSource(), sync.sync)
    await flush()

    const files = source.getSnapshot().files
    expect(files.map(f => f.path)).toEqual(['src/a.ts', 'src/b.ts'])
    // a.ts 在编辑器里打开且有待审块 ⇒ 带出待审块数；b.ts 编辑器没打开 ⇒ 不带该字段。
    expect(files[0]!.pendingHunks).toBe(2)
    expect(files[1]!.pendingHunks).toBeUndefined()
    expect(sync.sync.getPendingCount('/src/a.ts')).toBe(2)
  })

  it('双向：编辑器侧 onChange → 卡片立刻重新投影（待审归零 → 文件消失），不重新打 RPC', async () => {
    const sync = makeSync([{ path: 'src/a.ts', pending: 2, total: 3 }])
    const rpcCalls: unknown[][] = []
    const conn = makeConnection([{ workspace: '/ws', roundIndex: 1, files: [FILE_A, FILE_B] }], rpcCalls)
    const source = createReviewSource('session-1', conn, makeEventSource(), sync.sync)
    await flush()
    const notified = vi.fn()
    source.subscribe(notified)
    const rpcBefore = rpcCalls.length

    // 编辑器接受了一块 ⇒ 发布 pending 1：卡片立刻只显示待审 1 块（实时更新）。
    sync.editorPublish([{ path: 'src/a.ts', pending: 1, total: 3 }])
    expect(notified).toHaveBeenCalledTimes(1)
    expect(source.getSnapshot().files[0]!.pendingHunks).toBe(1)

    // 编辑器把该文件全部处理完 ⇒ pending 0：**该文件从卡片消失**（只剩 b.ts）。
    sync.editorPublish([{ path: 'src/a.ts', pending: 0, total: 3 }])
    expect(source.getSnapshot().files.map(f => f.path)).toEqual(['src/b.ts'])
    // 双向不等轮询：整个过程没有重新打 host RPC。
    expect(rpcCalls.length).toBe(rpcBefore)
    // 文件再被改（pending 又 > 0）⇒ 重新出现在卡片里。
    sync.editorPublish([{ path: 'src/a.ts', pending: 1, total: 1 }])
    expect(source.getSnapshot().files.map(f => f.path)).toEqual(['src/a.ts', 'src/b.ts'])
  })

  it('「保留此文件」⇒ 走编辑器 acceptFile（编辑器已知的文件）；未打开的文件仍能按标记已看过移除', async () => {
    const sync = makeSync([{ path: 'src/a.ts', pending: 2, total: 3 }])
    const rpcCalls: unknown[][] = []
    const conn = makeConnection([{ workspace: '/ws', roundIndex: 1, files: [FILE_A, FILE_B] }], rpcCalls)
    const source = createReviewSource('session-1', conn, makeEventSource(), sync.sync)
    await flush()

    source.keepFile('src/a.ts')
    expect(sync.calls).toEqual([['acceptFile', 'src/a.ts']])
    expect(source.getSnapshot().files.map(f => f.path)).toEqual(['src/b.ts'])

    // 边界：b.ts 编辑器没打开（快照里没有它）—— keepFile 仍把卡片里的条目清掉；
    // acceptFile 对未知路径由服务 / 编辑器侧 no-op。
    source.keepFile('src/b.ts')
    expect(sync.calls).toEqual([['acceptFile', 'src/a.ts'], ['acceptFile', 'src/b.ts']])
    expect(source.getSnapshot().files).toEqual([])
  })

  it('「全部保留」⇒ 走编辑器 acceptAll（所有待审块标为已接受）+ 卡片清空且 refresh 不重现', async () => {
    const sync = makeSync([{ path: 'src/a.ts', pending: 2, total: 3 }])
    const rpcCalls: unknown[][] = []
    const conn = makeConnection([{ workspace: '/ws', roundIndex: 1, files: [FILE_A, FILE_B] }], rpcCalls)
    const eventSrc = makeEventSource()
    const source = createReviewSource('session-1', conn, eventSrc, sync.sync)
    await flush()

    source.keepAll()
    expect(sync.calls).toEqual([['acceptAll']])
    expect(source.getSnapshot().files).toEqual([])
    // 同样内容哈希的再次刷新：仍为空（已看过标记生效）。
    for (const listener of eventSrc.listeners) listener()
    await flush()
    expect(source.getSnapshot().files).toEqual([])
  })

  it('🔴 核心：「撤销此文件」编辑器已知 ⇒ 走编辑器 rejectFile（只拒待审块），不打 host rollback', async () => {
    const sync = makeSync([{ path: 'src/a.ts', pending: 2, total: 2 }])
    const rpcCalls: unknown[][] = []
    const conn = makeConnection([{ workspace: '/ws', roundIndex: 1, files: [FILE_A, FILE_B] }], rpcCalls)
    const source = createReviewSource('session-1', conn, makeEventSource(), sync.sync)
    await flush()

    const result = await source.revertFile('src/a.ts')
    expect(result.ok).toBe(true)
    expect(sync.calls).toEqual([['rejectFile', 'src/a.ts']])
    // 编辑器拒绝路径不依赖活轮次 ⇒ 不得再走 host rollback（它只在活轮次可用）。
    expect(rpcCalls.some(([method]) => method === 'corumReview/rollback')).toBe(false)
  })

  it('边界：编辑器没打开的文件「撤销此文件」仍走既有 host rollback（按归属会话路由）', async () => {
    const sync = makeSync([{ path: 'src/a.ts', pending: 2, total: 2 }])
    const rpcCalls: unknown[][] = []
    const conn = makeConnection([{ workspace: '/ws', roundIndex: 1, files: [FILE_A, FILE_B] }], rpcCalls)
    const source = createReviewSource('session-1', conn, makeEventSource(), sync.sync)
    await flush()

    const result = await source.revertFile('src/b.ts')
    expect(result.ok).toBe(true)
    expect(sync.calls).toEqual([])
    const rollback = rpcCalls.find(([method]) => method === 'corumReview/rollback')
    expect(rollback).toBeDefined()
    expect((rollback![1] as { path: string }).path).toBe('src/b.ts')
  })

  it('「全部撤销」：编辑器已知且全在卡片里的文件 ⇒ 一次 rejectAll；没打开的文件仍走 host rollback', async () => {
    const sync = makeSync([{ path: 'src/a.ts', pending: 2, total: 2 }])
    const rpcCalls: unknown[][] = []
    const conn = makeConnection([{ workspace: '/ws', roundIndex: 1, files: [FILE_A, FILE_B] }], rpcCalls)
    const source = createReviewSource('session-1', conn, makeEventSource(), sync.sync)
    await flush()

    const result = await source.revertAll()
    expect(result.ok).toBe(true)
    expect(sync.calls).toEqual([['rejectAll']])
    const rollback = rpcCalls.find(([method]) => method === 'corumReview/rollback')
    expect(rollback).toBeDefined()
    // 只有编辑器没打开的文件走 host rollback。
    expect((rollback![1] as { paths: string[] }).paths).toEqual(['src/b.ts'])
  })

  it('「全部撤销」：编辑器还持有卡片之外的文件（隐藏文件）⇒ 逐文件 rejectFile，不撤隐藏文件', async () => {
    const sync = makeSync([
      { path: 'src/a.ts', pending: 2, total: 2 },
      { path: 'src/hidden.ts', pending: 1, total: 1 },
    ])
    const rpcCalls: unknown[][] = []
    const conn = makeConnection([{ workspace: '/ws', roundIndex: 1, files: [FILE_A] }], rpcCalls)
    const source = createReviewSource('session-1', conn, makeEventSource(), sync.sync)
    await flush()

    await source.revertAll()
    expect(sync.calls).toEqual([['rejectFile', 'src/a.ts']])
  })

  it('无同步能力（旧宿主 / 缺省）⇒ 行为与第三阶段之前一致（不显示块数、revertFile 走 host rollback）', async () => {
    const rpcCalls: unknown[][] = []
    const conn = makeConnection([{ workspace: '/ws', roundIndex: 1, files: [FILE_A] }], rpcCalls)
    const source = createReviewSource('session-1', conn, makeEventSource())
    await flush()
    expect(source.getSnapshot().files[0]!.pendingHunks).toBeUndefined()
    await source.revertFile('src/a.ts')
    expect(rpcCalls.some(([method]) => method === 'corumReview/rollback')).toBe(true)
  })
})
