/**
 * 任务列表（散会话）置顶守卫（2026-12-24 用户要求：「任务列表也要有置顶功能」）。
 *
 * 与工作区置顶同一套既定语义：
 * - 可置顶多个，**最新置顶的排最前**；
 * - 置顶区恒在非置顶区之上（非置顶区仍按当前排序模式：recency / manual）；
 * - 手动排序只重排非置顶区（置顶 id 不进手动顺序存储）；
 * - 归档会话即使仍在置顶记录里也不显示；置顶记录保留；
 * - 工作区内会话行不带 pinned 标记（本次只做散会话）。
 *
 * @module @corum/corum-celer-ui/tests/session-pin
 */
import { describe, expect, it } from 'vitest'
import {
  applySessionPinOrder, createSidebarSessionsFace, LOOSE_ORDER_KEY,
  type WorkspaceOrderBridge,
} from '../src/client/sidebar-sessions.ts'

/** 造一个可变的会话表 + 工作区表 + 落盘 spy 的 face。 */
function makeHarness(opts?: {
  sessions?: Record<string, { displayTitle?: string; updatedAt?: number }>
  items?: readonly { workspaceId: string; path?: string; title?: string; sessionIds?: string[] }[]
  archived?: string[]
  initialPrefs?: { pinnedSessions?: string[] }
}) {
  const sessions = {
    s1: { displayTitle: 'S1', updatedAt: 1000 },
    s2: { displayTitle: 'S2', updatedAt: 2000 },
    s3: { displayTitle: 'S3', updatedAt: 3000 },
    s4: { displayTitle: 'S4', updatedAt: 4000 },
    ...(opts?.sessions ?? {}),
  }
  const archived = opts?.archived ?? []
  const items = opts?.items ?? []
  const prefsWrites: unknown[] = []
  const orderWrites: { wsId: string; order: string[] }[] = []
  const bridge: WorkspaceOrderBridge = {
    getWorkspaceListPrefs: async () => ({
      sortMode: 'recency' as const,
      manualOrder: [] as string[],
      pinned: [] as string[],
      pinnedSessions: opts?.initialPrefs?.pinnedSessions ?? [],
    }),
    setWorkspaceListPrefs: async (prefs) => { prefsWrites.push(prefs); return undefined },
    setWorkspaceManualOrder: async (wsId, order) => { orderWrites.push({ wsId, order }) },
  }
  const face = createSidebarSessionsFace(
    {
      list: {
        getSnapshot: () => ({ byId: sessions, phase: 'ready' }),
        subscribe: () => () => {},
      },
    },
    {
      list: {
        getSnapshot: () => ({ items, archivedSessionIds: archived, phase: 'ready' }),
        subscribe: () => () => {},
      },
    },
    undefined, undefined, bridge, 10_000,
  )
  return { face, prefsWrites, orderWrites, sessions }
}

/** 等 orderBridge 的启动读取落地（face 内是 fire-and-forget 的 then）。 */
async function flush(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
}

describe('applySessionPinOrder', () => {
  const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]

  it('置顶区按 pinnedIds 顺序（最新置顶最前），非置顶区保持原序', () => {
    expect(applySessionPinOrder(rows, ['c', 'a']).map(r => r.id)).toEqual(['c', 'a', 'b'])
  })

  it('pinnedIds 里不存在的 id 跳过；重复 id 只取一次', () => {
    expect(applySessionPinOrder(rows, ['x', 'b', 'b', 'a']).map(r => r.id)).toEqual(['b', 'a', 'c'])
  })

  it('空置顶 → 保持原序', () => {
    expect(applySessionPinOrder(rows, []).map(r => r.id)).toEqual(['a', 'b', 'c'])
  })
})

describe('任务列表散会话置顶', () => {
  it('置顶多个：最新置顶的排最前', () => {
    const { face, prefsWrites } = makeHarness()
    // 默认 recency：s4 → s3 → s2 → s1
    expect(face.getSnapshot().looseSessions.map(r => r.id)).toEqual(['s4', 's3', 's2', 's1'])
    face.togglePinnedSession('s1')
    expect(face.getSnapshot().looseSessions.map(r => r.id)).toEqual(['s1', 's4', 's3', 's2'])
    face.togglePinnedSession('s2')
    // 最新置顶的 s2 在最前，其次 s1（早先置顶的），其余按 recency
    expect(face.getSnapshot().looseSessions.map(r => r.id)).toEqual(['s2', 's1', 's4', 's3'])
    expect(face.getSnapshot().looseSessions[0]?.pinned).toBe(true)
    expect(face.getSnapshot().looseSessions[1]?.pinned).toBe(true)
    expect(face.getSnapshot().looseSessions[2]?.pinned).toBe(false)
    // 落盘：只写 pinnedSessions，不动其它字段
    expect(prefsWrites[prefsWrites.length - 1]).toEqual({ pinnedSessions: ['s2', 's1'] })
  })

  it('新会话时间更新不会把非置顶挤到置顶区上方', () => {
    const { face, sessions } = makeHarness()
    face.togglePinnedSession('s1')
    expect(face.getSnapshot().looseSessions.map(r => r.id)).toEqual(['s1', 's4', 's3', 's2'])
    // 非置顶会话 s4 时间大幅刷新（最新）→ 仍在置顶区下方
    sessions.s4.updatedAt = 999_999
    expect(face.getSnapshot().looseSessions.map(r => r.id)).toEqual(['s1', 's4', 's3', 's2'])
  })

  it('取消置顶后回到非置顶排序位置', () => {
    const { face } = makeHarness()
    face.togglePinnedSession('s1')
    face.togglePinnedSession('s2')
    expect(face.getSnapshot().looseSessions.map(r => r.id)).toEqual(['s2', 's1', 's4', 's3'])
    face.togglePinnedSession('s2')
    // s2 回到 recency 的原始位置（s4 之后、s1 之前）
    expect(face.getSnapshot().looseSessions.map(r => r.id)).toEqual(['s1', 's4', 's3', 's2'])
    face.togglePinnedSession('s1')
    expect(face.getSnapshot().looseSessions.map(r => r.id)).toEqual(['s4', 's3', 's2', 's1'])
  })

  it('归档会话不显示但保留置顶记录', () => {
    const { face, prefsWrites } = makeHarness({ archived: ['s1'] })
    face.togglePinnedSession('s1')
    expect(face.getSnapshot().looseSessions.map(r => r.id)).toEqual(['s4', 's3', 's2'])
    expect(prefsWrites[prefsWrites.length - 1]).toEqual({ pinnedSessions: ['s1'] })
    // 再置顶一个：置顶记录仍含归档的 s1（排在后面），但列表只显示可见的置顶会话在最前
    face.togglePinnedSession('s2')
    expect(prefsWrites[prefsWrites.length - 1]).toEqual({ pinnedSessions: ['s2', 's1'] })
    expect(face.getSnapshot().looseSessions.map(r => r.id)).toEqual(['s2', 's4', 's3'])
    // 取消置顶（对归档会话也按记录切换）→ 记录只剩 s2
    face.togglePinnedSession('s1')
    expect(prefsWrites[prefsWrites.length - 1]).toEqual({ pinnedSessions: ['s2'] })
  })

  it('启动时从桥读回 pinnedSessions 并生效', async () => {
    const { face } = makeHarness({ initialPrefs: { pinnedSessions: ['s3', 's1'] } })
    await flush()
    expect(face.getSnapshot().looseSessions.map(r => r.id)).toEqual(['s3', 's1', 's4', 's2'])
    expect(face.getSnapshot().looseSessions[0]?.pinned).toBe(true)
  })

  it('手动排序：置顶区恒在非置顶区之前；手动顺序存储不含置顶 id', () => {
    const { face, orderWrites } = makeHarness()
    face.setSortMode('manual', 'loose')
    face.togglePinnedSession('s2')
    // 拖拽重排（数组里含置顶 id s2）→ 落盘时剔除置顶 id
    face.saveManualOrder(LOOSE_ORDER_KEY, ['s2', 's4', 's1', 's3'])
    expect(orderWrites[orderWrites.length - 1]).toEqual({ wsId: LOOSE_ORDER_KEY, order: ['s4', 's1', 's3'] })
    // 置顶 s2 在顶，其余按手动顺序 s4 → s1 → s3
    expect(face.getSnapshot().looseSessions.map(r => r.id)).toEqual(['s2', 's4', 's1', 's3'])
  })

  it('工作区内会话行不带 pinned 标记（置顶只作用于任务列表散会话）', () => {
    const { face } = makeHarness({
      items: [{ workspaceId: 'w1', path: '/a', title: 'A', sessionIds: ['s1'] }],
    })
    face.togglePinnedSession('s1')
    const snap = face.getSnapshot()
    // s1 已归入工作区 ⇒ 不在散会话列表里
    expect(snap.looseSessions.map(r => r.id)).toEqual(['s4', 's3', 's2'])
    const wsRow = snap.workspaces.groups[0]?.sessions.find(r => r.id === 's1')
    expect(wsRow?.pinned).toBeUndefined()
  })
})
