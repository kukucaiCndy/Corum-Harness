/**
 * 侧栏会话数据面的纯函数守卫（设计稿 ⑥b / S 段 eNE2a）。
 *
 * 钉住的判据：
 * - 状态点判据（uiSession.sessionStatus 真实信号，不按时间/子 Agent 身份）
 * - 时间文案（设计稿第三版统一口径：刚刚 / 5 分钟前 / 42 分钟前 / 1 小时前 /
 *   20 小时前 / 1 天前 … 5 天前 / 9月18日；**相对 delta 口径**）
 * - 散会话 / 工作区归属划分（归入的不在散列表）
 * - 手动排序的插入位置计算与键盘移动
 * - 子 Agent 会话不列出
 *
 * @module @corum/corum-celer-ui/tests/sidebar-sessions
 */
import { describe, expect, it } from 'vitest'
import {
  applyManualOrder, computeDropOrder, createSidebarSessionsFace, formatRelativeTime,
  keyboardMoveOrder, LOOSE_ORDER_KEY, partitionSessions, readSessions, sessionDot,
  type RawSession, type SessionOps, type SessionStatusEntry,
} from '../src/client/sidebar-sessions.ts'

/* ── 时间文案 ────────────────────────────────────────────────────────── */

describe('formatRelativeTime', () => {
  const now = new Date('2026-12-20T12:00:00').getTime()

  it('< 1 分钟 → 刚刚', () => {
    expect(formatRelativeTime(now - 30_000, now)).toBe('刚刚')
  })

  it('未来时间戳（delta < 0）→ 刚刚', () => {
    expect(formatRelativeTime(now + 30_000, now)).toBe('刚刚')
  })

  it('< 1 小时 → N 分钟前', () => {
    expect(formatRelativeTime(now - 5 * 60_000, now)).toBe('5 分钟前')
    expect(formatRelativeTime(now - 12 * 60_000, now)).toBe('12 分钟前')
    expect(formatRelativeTime(now - 42 * 60_000, now)).toBe('42 分钟前')
  })

  it('< 1 天 → N 小时前', () => {
    expect(formatRelativeTime(now - 3_600_000, now)).toBe('1 小时前')
    expect(formatRelativeTime(now - 20 * 3_600_000, now)).toBe('20 小时前')
  })

  it('1–6 天 → N 天前', () => {
    const day = 86_400_000
    expect(formatRelativeTime(now - day, now)).toBe('1 天前')
    expect(formatRelativeTime(now - 2 * day, now)).toBe('2 天前')
    expect(formatRelativeTime(now - 5 * day, now)).toBe('5 天前')
  })

  it('≥ 7 天 → M月D日（不补零）', () => {
    const at = new Date('2026-09-18T12:00:00').getTime()
    expect(formatRelativeTime(at, now)).toBe('9月18日')
  })

  it('缺失/非法 → —', () => {
    expect(formatRelativeTime(undefined, now)).toBe('—')
    expect(formatRelativeTime(NaN, now)).toBe('—')
  })
})

/* ── 状态点判据 ──────────────────────────────────────────────────────── */

describe('sessionDot', () => {
  it('running === true → brand', () => {
    expect(sessionDot({ running: true })).toBe('brand')
  })

  it('pendingInteraction !== undefined → warn', () => {
    expect(sessionDot({ pendingInteraction: { kind: 'approval' } })).toBe('warn')
  })

  it('completionUnread === true → success', () => {
    expect(sessionDot({ completionUnread: true })).toBe('success')
  })

  it('全部缺席 → idle', () => {
    expect(sessionDot(undefined)).toBe('idle')
    expect(sessionDot({})).toBe('idle')
  })

  it('优先级：running > pendingInteraction > completionUnread', () => {
    expect(sessionDot({ running: true, pendingInteraction: { kind: 'x' } })).toBe('brand')
    expect(sessionDot({ pendingInteraction: { kind: 'x' }, completionUnread: true })).toBe('warn')
  })
})

/* ── 散会话 / 工作区归属划分 ──────────────────────────────────────────── */

describe('partitionSessions', () => {
  const sessions: RawSession[] = [
    { id: 's1', title: 'A', updatedAt: 1000, cwd: undefined, blank: false, origin: undefined },
    { id: 's2', title: 'B', updatedAt: 2000, cwd: undefined, blank: false, origin: undefined },
    { id: 's3', title: 'C', updatedAt: 3000, cwd: undefined, blank: false, origin: undefined },
  ]

  it('归入工作区的会话不在散列表里', () => {
    const { loose, membersByWorkspace } = partitionSessions(sessions, [
      { workspaceId: 'w1', sessionIds: ['s1', 's3'] },
    ])
    expect(loose.map(s => s.id)).toEqual(['s2'])
    expect(membersByWorkspace.get('w1')?.map(s => s.id)).toEqual(['s1', 's3'])
  })

  it('无工作区时全部是散会话', () => {
    const { loose, membersByWorkspace } = partitionSessions(sessions, [])
    expect(loose.map(s => s.id)).toEqual(['s1', 's2', 's3'])
    expect(membersByWorkspace.size).toBe(0)
  })

  it('一个会话在多个工作区里只归第一个', () => {
    const { loose, membersByWorkspace } = partitionSessions(sessions, [
      { workspaceId: 'w1', sessionIds: ['s1'] },
      { workspaceId: 'w2', sessionIds: ['s1'] },
    ])
    expect(loose.map(s => s.id)).toEqual(['s2', 's3'])
    expect(membersByWorkspace.get('w1')?.map(s => s.id)).toEqual(['s1'])
    expect(membersByWorkspace.get('w2')?.map(s => s.id)).toEqual([])
  })

  it('工作区引用了不存在的会话跳过', () => {
    const { loose, membersByWorkspace } = partitionSessions(sessions, [
      { workspaceId: 'w1', sessionIds: ['s1', 'nonexistent'] },
    ])
    expect(loose.map(s => s.id)).toEqual(['s2', 's3'])
    expect(membersByWorkspace.get('w1')?.map(s => s.id)).toEqual(['s1'])
  })
})

/* ── 子 Agent 会话不列出 ─────────────────────────────────────────────── */

describe('readSessions', () => {
  it('子 Agent 会话（origin=subagent）不列出', () => {
    const rows = readSessions({
      s1: { displayTitle: '主会话', updatedAt: 1000 },
      s2: { displayTitle: '子 Agent', updatedAt: 2000, origin: 'subagent' },
    })
    expect(rows).toHaveLength(1)
    expect(rows.map(r => r.id)).toEqual(['s1'])
  })

  it('title 缺失时用 displayTitle，都缺失时用 id', () => {
    const rows = readSessions({
      s1: { displayTitle: '有标题' },
      s2: { title: '只有title' },
      s3: {},
    })
    expect(rows.find(r => r.id === 's1')?.title).toBe('有标题')
    expect(rows.find(r => r.id === 's2')?.title).toBe('只有title')
    expect(rows.find(r => r.id === 's3')?.title).toBe('s3')
  })
})

/* ── 手动排序 ────────────────────────────────────────────────────────── */

describe('applyManualOrder', () => {
  const members: RawSession[] = [
    { id: 'a', title: 'A', updatedAt: 1, cwd: undefined, blank: false, origin: undefined },
    { id: 'b', title: 'B', updatedAt: 2, cwd: undefined, blank: false, origin: undefined },
    { id: 'c', title: 'C', updatedAt: 3, cwd: undefined, blank: false, origin: undefined },
  ]

  it('按 manualOrder 重排', () => {
    const ordered = applyManualOrder(members, ['c', 'a', 'b'])
    expect(ordered.map(m => m.id)).toEqual(['c', 'a', 'b'])
  })

  it('manualOrder 里引用了不存在的会话跳过', () => {
    const ordered = applyManualOrder(members, ['c', 'nonexistent', 'a'])
    expect(ordered.map(m => m.id)).toEqual(['c', 'a', 'b'])
  })

  it('manualOrder 里缺的会话（新建）追加到末尾', () => {
    const ordered = applyManualOrder(members, ['c'])
    expect(ordered.map(m => m.id)).toEqual(['c', 'a', 'b'])
  })

  it('空 manualOrder 保持原顺序', () => {
    const ordered = applyManualOrder(members, [])
    expect(ordered.map(m => m.id)).toEqual(['a', 'b', 'c'])
  })
})

describe('computeDropOrder', () => {
  it('拖到索引 0 → 放最前', () => {
    expect(computeDropOrder(['a', 'b', 'c'], 'c', 0)).toEqual(['c', 'a', 'b'])
  })

  it('拖到末尾索引 → 放最后', () => {
    expect(computeDropOrder(['a', 'b', 'c'], 'a', 2)).toEqual(['b', 'c', 'a'])
  })

  it('中间移动', () => {
    expect(computeDropOrder(['a', 'b', 'c', 'd'], 'a', 2)).toEqual(['b', 'c', 'a', 'd'])
  })

  it('拖到自己当前位置 → 顺序不变', () => {
    expect(computeDropOrder(['a', 'b', 'c'], 'b', 1)).toEqual(['a', 'b', 'c'])
  })

  it('targetIndex 超出范围 → 夹到末尾', () => {
    expect(computeDropOrder(['a', 'b'], 'a', 99)).toEqual(['b', 'a'])
  })
})

describe('keyboardMoveOrder', () => {
  it('⌥↓ 下移一位', () => {
    expect(keyboardMoveOrder(['a', 'b', 'c'], 'a', 1)).toEqual(['b', 'a', 'c'])
  })

  it('⌥↑ 上移一位', () => {
    expect(keyboardMoveOrder(['a', 'b', 'c'], 'c', -1)).toEqual(['a', 'c', 'b'])
  })

  it('已在顶部 ⌥↑ → 顺序不变（返回原引用）', () => {
    const order = ['a', 'b', 'c']
    expect(keyboardMoveOrder(order, 'a', -1)).toBe(order)
  })

  it('已在底部 ⌥↓ → 顺序不变（返回原引用）', () => {
    const order = ['a', 'b', 'c']
    expect(keyboardMoveOrder(order, 'c', 1)).toBe(order)
  })

  it('id 不在列表里 → 返回原引用', () => {
    const order = ['a', 'b']
    expect(keyboardMoveOrder(order, 'nonexistent', 1)).toBe(order)
  })
})

/* ── 排序按列表各自独立（2026-12-23：任务 / 工作区各有 ⋯ 菜单）──────────── */

describe('排序模式按目标独立', () => {
  const makeFace = (ops?: SessionOps) => createSidebarSessionsFace(
    {
      list: {
        getSnapshot: () => ({
          byId: {
            s1: { displayTitle: 'A', updatedAt: 1000 },
            s2: { displayTitle: 'B', updatedAt: 2000 },
          },
          phase: 'ready',
        }),
        subscribe: () => () => {},
      },
    },
    {
      list: {
        getSnapshot: () => ({ items: [], archivedSessionIds: [], phase: 'ready' }),
        subscribe: () => () => {},
      },
    },
    undefined, undefined, undefined, 5000, ops,
  )

  it('默认两份都是 recency', () => {
    const face = makeFace()
    expect(face.sortMode('loose')).toBe('recency')
    expect(face.sortMode('workspaces')).toBe('recency')
  })

  it('切 loose → 只有 loose 变 manual（工作区不受影响）', () => {
    const face = makeFace()
    face.setSortMode('manual', 'loose')
    expect(face.sortMode('loose')).toBe('manual')
    expect(face.sortMode('workspaces')).toBe('recency')
    expect(face.getSnapshot().looseSortMode).toBe('manual')
    expect(face.getSnapshot().workspaces.sortMode).toBe('recency')
  })

  it('切 workspaces → 只有 workspaces 变 manual（任务不受影响）', () => {
    const face = makeFace()
    face.setSortMode('manual', 'workspaces')
    expect(face.sortMode('workspaces')).toBe('manual')
    expect(face.sortMode('loose')).toBe('recency')
    expect(face.getSnapshot().workspaces.sortMode).toBe('manual')
    expect(face.getSnapshot().looseSortMode).toBe('recency')
  })
})

/* ── 归档会话不出现在侧栏列表（右键菜单「归档」的可见效果）──────────────── */

describe('归档过滤', () => {
  const makeFace = (archived: readonly string[]) => createSidebarSessionsFace(
    {
      list: {
        getSnapshot: () => ({
          byId: {
            s1: { displayTitle: 'A', updatedAt: 1000 },
            s2: { displayTitle: 'B', updatedAt: 2000 },
          },
          phase: 'ready',
        }),
        subscribe: () => () => {},
      },
    },
    {
      list: {
        getSnapshot: () => ({ items: [], archivedSessionIds: archived, phase: 'ready' }),
        subscribe: () => () => {},
      },
    },
    undefined, undefined, undefined, 5000,
  )

  it('归档的会话从列表消失', () => {
    const face = makeFace(['s1'])
    expect(face.getSnapshot().looseSessions.map(r => r.id)).toEqual(['s2'])
  })

  it('未归档的照常显示（倒序：最近更新时间在前）', () => {
    const face = makeFace([])
    expect(face.getSnapshot().looseSessions.map(r => r.id)).toEqual(['s2', 's1'])
  })
})

/* ── 空草稿会话（blank: true）不进侧栏历史列表（S4「未发消息离开」）──────── */

describe('blank 草稿会话过滤', () => {
  const makeFace = () => createSidebarSessionsFace(
    {
      list: {
        getSnapshot: () => ({
          byId: {
            looseDraft: { displayTitle: '未发消息草稿', updatedAt: 4000, blank: true },
            looseDone: { displayTitle: '已发消息任务', updatedAt: 3000, blank: false },
            wsDraft: { displayTitle: '工作区空草稿', updatedAt: 2000, blank: true },
            wsDone: { displayTitle: '工作区正式任务', updatedAt: 1000 },
          },
          phase: 'ready',
        }),
        subscribe: () => () => {},
      },
    },
    {
      list: {
        getSnapshot: () => ({
          items: [{ workspaceId: 'ws1', title: '项目 A', sessionIds: ['wsDraft', 'wsDone'] }],
          archivedSessionIds: [],
          phase: 'ready',
        }),
        subscribe: () => () => {},
      },
    },
    undefined, undefined, undefined, 5000,
  )

  it('blank=true 不进 looseSessions（任务列表），blank=false 正常显示', () => {
    const snap = makeFace().getSnapshot()
    expect(snap.looseSessions.map(r => r.id)).toEqual(['looseDone'])
  })

  it('blank=true 不进工作区子会话（groups[].sessions），非 blank 成员照常', () => {
    const groups = makeFace().getSnapshot().workspaces.groups
    expect(groups).toHaveLength(1)
    expect(groups[0]!.sessions.map(r => r.id)).toEqual(['wsDone'])
  })
})

/* ── 会话右键菜单能力位（缺席的能力不渲染菜单项，不留死按钮）───────────── */

describe('会话行动作能力位', () => {
  it('sessionOps 缺席 → 四能力全 false 且动作返回事实说明', async () => {
    const face = createSidebarSessionsFace(
      { list: { getSnapshot: () => ({ byId: {}, phase: 'ready' }), subscribe: () => () => {} } },
      undefined, undefined, undefined, undefined, 0, undefined,
    )
    expect(face.capabilities2).toEqual({ renameSession: false, archiveSession: false, forkSession: false, distillSession: false })
    expect(await face.renameSession('s1', 'x')).toContain('未提供')
    expect(await face.archiveSession('s1')).toContain('未提供')
    expect(await face.forkSession('s1')).toContain('未提供')
    expect(await face.distillSession('s1')).toContain('未提供')
  })

  it('只提供 fork（celer 下 corumAgent 缺席时的形态）→ 只有该能力为 true', () => {
    const ops: SessionOps = { forkSession: async () => 'child' }
    const face = createSidebarSessionsFace(
      { list: { getSnapshot: () => ({ byId: {}, phase: 'ready' }), subscribe: () => () => {} } },
      undefined, undefined, undefined, undefined, 0, ops,
    )
    expect(face.capabilities2).toEqual({ renameSession: false, archiveSession: false, forkSession: true, distillSession: false })
  })

  it('fork 成功时打开子会话', async () => {
    let opened: string | undefined
    const ops: SessionOps = { forkSession: async () => 'child-1' }
    const face = createSidebarSessionsFace(
      { list: { getSnapshot: () => ({ byId: {}, phase: 'ready' }), subscribe: () => () => {} } },
      undefined,
      { openSession: (id) => { opened = id } },
      undefined, undefined, 0, ops,
    )
    expect(await face.forkSession('s1')).toBeNull()
    expect(opened).toBe('child-1')
  })
})

/* ── 工作区列表排序与置顶（2026-12-24 用户要求）───────────────────────── */

describe('工作区列表排序与置顶', () => {
  const mkItems = () => [
    { workspaceId: 'w1', path: '/a', title: 'A' },
    { workspaceId: 'w2', path: '/b', title: 'B' },
    { workspaceId: 'w3', path: '/c', title: 'C' },
  ]
  const mkFace = (items = mkItems()) => createSidebarSessionsFace(
    { list: { getSnapshot: () => ({ byId: {}, phase: 'ready' }), subscribe: () => () => {} } },
    { list: { getSnapshot: () => ({ items, archivedSessionIds: [], phase: 'ready' }), subscribe: () => () => {} } },
    undefined, undefined, undefined, 0,
  )

  it('默认 recency：工作区按 host 原顺序', () => {
    const face = mkFace()
    expect(face.getSnapshot().workspaces.groups.map(g => g.id)).toEqual(['w1', 'w2', 'w3'])
  })

  it('置顶多个：最新置顶的排最前（w3 → w1 → w2）', () => {
    const face = mkFace()
    face.togglePinnedWorkspace('w1')
    expect(face.getSnapshot().workspaces.groups.map(g => g.id)).toEqual(['w1', 'w2', 'w3'])
    face.togglePinnedWorkspace('w3')
    // 最新置顶的 w3 在最前，其次 w1（早先置顶的），其余原序
    expect(face.getSnapshot().workspaces.groups.map(g => g.id)).toEqual(['w3', 'w1', 'w2'])
    expect(face.getSnapshot().workspaces.groups[0]?.pinned).toBe(true)
    expect(face.getSnapshot().workspaces.groups[2]?.pinned).toBe(false)
  })

  it('取消置顶后回到非置顶区（原序）', () => {
    const face = mkFace()
    face.togglePinnedWorkspace('w1')
    face.togglePinnedWorkspace('w3')
    expect(face.getSnapshot().workspaces.groups.map(g => g.id)).toEqual(['w3', 'w1', 'w2'])
    face.togglePinnedWorkspace('w3')
    expect(face.getSnapshot().workspaces.groups.map(g => g.id)).toEqual(['w1', 'w2', 'w3'])
  })

  it('置顶区永远在手动排序的非置顶区之前', () => {
    const face = mkFace()
    face.setSortMode('manual', 'workspaces')
    face.saveWorkspaceListOrder(['w3', 'w1', 'w2'])
    face.togglePinnedWorkspace('w2')
    // 置顶 w2 在顶；其余按手动顺序 w3 → w1
    expect(face.getSnapshot().workspaces.groups.map(g => g.id)).toEqual(['w2', 'w3', 'w1'])
  })

  it('工作区列表手动顺序：手动排序模式按保存的顺序', () => {
    const face = mkFace()
    face.setSortMode('manual', 'workspaces')
    face.saveWorkspaceListOrder(['w3', 'w1', 'w2'])
    expect(face.getSnapshot().workspaces.groups.map(g => g.id)).toEqual(['w3', 'w1', 'w2'])
    // 切回 recency 立即恢复 host 原序
    face.setSortMode('recency', 'workspaces')
    expect(face.getSnapshot().workspaces.groups.map(g => g.id)).toEqual(['w1', 'w2', 'w3'])
  })

  it('工作区内的会话行固定按最近更新倒序（不再受工作区排序开关影响）', () => {
    const items = [{ workspaceId: 'w1', path: '/a', title: 'A', sessionIds: ['s1', 's2'] }]
    const face = createSidebarSessionsFace(
      {
        list: {
          getSnapshot: () => ({
            byId: {
              s1: { displayTitle: 'A-old', updatedAt: 1000 },
              s2: { displayTitle: 'B-new', updatedAt: 2000 },
            },
            phase: 'ready',
          }),
          subscribe: () => () => {},
        },
      },
      { list: { getSnapshot: () => ({ items, archivedSessionIds: [], phase: 'ready' }), subscribe: () => () => {} } },
      undefined, undefined, undefined, 5000,
    )
    face.setSortMode('manual', 'workspaces')
    // 手动排序模式下手动顺序对工作区内会话无效，仍按 updatedAt 倒序
    expect(face.getSnapshot().workspaces.groups[0]?.sessions.map(s => s.id)).toEqual(['s2', 's1'])
  })
})

/* ── 导航选中态 / 集成中心展开派生 / 未读角标（2026-12-26 Q4 拍板）───────── */

describe('导航选中态与未读角标', () => {
  const mkNavFace = (notifications?: Parameters<typeof createSidebarSessionsFace>[7]) => createSidebarSessionsFace(
    { list: { getSnapshot: () => ({ byId: {}, phase: 'ready' }), subscribe: () => () => {} } },
    { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [], phase: 'ready' }), subscribe: () => () => {} } },
    undefined, undefined, undefined, 0, undefined, notifications,
  )
  /** 当前 active 的导航 id（父行 + 子项，按显示顺序）。 */
  const activeIds = (face: ReturnType<typeof mkNavFace>): string[] => {
    const out: string[] = []
    for (const item of face.getSnapshot().nav) {
      if (item.active === true) out.push(item.id)
      for (const sub of item.children ?? []) if (sub.active === true) out.push(sub.id)
    }
    return out
  }

  it('默认落「任务」语境：只有任务 active（不再写死插件高亮）', () => {
    expect(activeIds(mkNavFace())).toEqual(['task'])
  })

  it('进集成中心父页：只有父行 active（展开态由父行 active 派生）', () => {
    const face = mkNavFace()
    face.selectNav('integrations')
    expect(activeIds(face)).toEqual(['integrations'])
  })

  it('进集成中心子页：只有该子项 active（父行不高亮，只靠它派生展开）', () => {
    const face = mkNavFace()
    face.selectNav('mcp')
    expect(activeIds(face)).toEqual(['mcp'])
  })

  it('切「市场」：只亮市场，不顺手点亮插件', () => {
    const face = mkNavFace()
    face.selectNav('market')
    expect(activeIds(face)).toEqual(['market'])
  })

  it('带锁的「项目」不可选中', () => {
    const face = mkNavFace()
    face.selectNav('project')
    expect(activeIds(face)).toEqual(['task'])
  })

  it('未读角标来自 notifications store（!read 计数）；缺席 / 空 = 0', () => {
    expect(mkNavFace().getSnapshot().foot.unread).toBe(0)
    const store = {
      getSnapshot: () => [{ read: false }, { read: true }, { read: false }],
      subscribe: () => () => {},
    }
    expect(mkNavFace(store).getSnapshot().foot.unread).toBe(2)
  })
})
