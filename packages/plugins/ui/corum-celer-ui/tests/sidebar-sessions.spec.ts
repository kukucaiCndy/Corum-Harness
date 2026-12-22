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
  applyManualOrder, computeDropOrder, formatRelativeTime,
  keyboardMoveOrder, partitionSessions, readSessions, sessionDot,
  type RawSession, type SessionStatusEntry,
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
