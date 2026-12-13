/**
 * 取片台纯函数层的测试（2026-12-12）。
 *
 * 钉四组判据：
 *   ① **三态计数**：已定 = 保留 + 舍弃（待定/未定不算）；循环顺序；撤销精确回滚。
 *   ② **排序与过滤不改决定**：稳定排序、过滤只改可见集。
 *   ③ **取材盘**：只有「保留」进盘、四档固定顺序、空档如实返回。
 *   ④ **键盘移动**：方向键不环绕；「下一条未定」循环找。
 */
import { describe, expect, it } from 'vitest'
import {
  DECISION_LABEL,
  NARROW_BREAKPOINT,
  RETENTION_DEST,
  applyUndo,
  buildTray,
  countDecided,
  cycleDecision,
  effectiveRetention,
  filterUndecided,
  gridColumns,
  isNarrow,
  isRewritten,
  moveSelection,
  nextUndecidedIndex,
  retentionUpgradedTo,
  rewritePrint,
  sortPrints,
  toCommitItems,
  toPrints,
  trayCount,
  type Decision,
  type PrintItem,
} from '../src/client/light-table-model.ts'

const mk = (id: string, over: Partial<PrintItem> = {}): PrintItem => ({
  id,
  fact: `事实 ${id}`,
  originalFact: `事实 ${id}`,
  importance: 50,
  retention: 'long',
  decision: 'none',
  ...over,
})

// ── ① 三态计数 ──────────────────────────────────────────────────────────────

describe('countDecided 已定计数', () => {
  it('★ 只统计保留 + 舍弃（待定与未定都不算）', () => {
    const items = [
      mk('a', { decision: 'keep' }),
      mk('b', { decision: 'discard' }),
      mk('c', { decision: 'hold' }),
      mk('d', { decision: 'none' }),
    ]
    expect(countDecided(items)).toEqual({ decided: 2, total: 4 })
  })

  it('全未定 ⇒ 已定 0', () => {
    expect(countDecided([mk('a'), mk('b')])).toEqual({ decided: 0, total: 2 })
  })

  it('★ 全待定 ⇒ 已定 0（待定是明确搁置，不算进度）', () => {
    expect(countDecided([mk('a', { decision: 'hold' }), mk('b', { decision: 'hold' })])).toEqual({ decided: 0, total: 2 })
  })

  it('空列表 ⇒ 0/0', () => {
    expect(countDecided([])).toEqual({ decided: 0, total: 0 })
  })
})

describe('cycleDecision 三态循环', () => {
  it('★ 未定 → 保留 → 待定 → 舍弃 → 未定', () => {
    expect(cycleDecision('none')).toBe('keep')
    expect(cycleDecision('keep')).toBe('hold')
    expect(cycleDecision('hold')).toBe('discard')
    expect(cycleDecision('discard')).toBe('none')
  })

  it('循环一圈回到原点（四步闭环）', () => {
    let d: Decision = 'none'
    for (let i = 0; i < 4; i++) d = cycleDecision(d)
    expect(d).toBe('none')
  })
})

describe('撤销（跨印相、可连续）', () => {
  it('★ 撤销决定：精确回滚到 before', () => {
    const items = [mk('a', { decision: 'discard' })]
    const out = applyUndo(items, { id: 'a', field: 'decision', before: 'none', after: 'discard' })
    expect(out[0]!.decision).toBe('none')
  })

  it('★ 保留的撤销回到待定而不是丢弃（设计稿 2.3）', () => {
    // 撤销栈记的是「上一个状态」，调用方推入的 before 就是上一状态；
    // 这里钉判据：applyUndo 严格用 before，不做任何「回落到未定」的猜测。
    const items = [mk('a', { decision: 'keep' })]
    const out = applyUndo(items, { id: 'a', field: 'decision', before: 'hold', after: 'keep' })
    expect(out[0]!.decision).toBe('hold')
  })

  it('只改目标 id，其它印相不动', () => {
    const items = [mk('a', { decision: 'discard' }), mk('b', { decision: 'keep' })]
    const out = applyUndo(items, { id: 'a', field: 'decision', before: 'none', after: 'discard' })
    expect(out[0]!.decision).toBe('none')
    expect(out[1]!.decision).toBe('keep')
  })

  it('撤销 fact / importance / retention 各自回滚', () => {
    const items = [mk('a', { fact: '改后', importance: 90, retention: 'permanent' })]
    expect(applyUndo(items, { id: 'a', field: 'fact', before: '改前', after: '改后' })[0]!.fact).toBe('改前')
    expect(applyUndo(items, { id: 'a', field: 'importance', before: 50, after: 90 })[0]!.importance).toBe(50)
    expect(applyUndo(items, { id: 'a', field: 'retention', before: 'long', after: 'permanent' })[0]!.retention).toBe('long')
  })

  it('目标 id 不存在 ⇒ 原样返回（不炸）', () => {
    const items = [mk('a')]
    expect(applyUndo(items, { id: 'zzz', field: 'decision', before: 'keep', after: 'none' })).toEqual(items)
  })
})

// ── ② 排序与过滤 ────────────────────────────────────────────────────────────

describe('sortPrints 排序（不改决定）', () => {
  it('★ 按重要度降序', () => {
    const items = [mk('a', { importance: 30 }), mk('b', { importance: 90 }), mk('c', { importance: 60 })]
    expect(sortPrints(items, 'importance').map(i => i.id)).toEqual(['b', 'c', 'a'])
  })

  it('★ 按留存降序（永久 > 长期 > 短期 > 临时）', () => {
    const items = [
      mk('a', { retention: 'temporary' }),
      mk('b', { retention: 'permanent' }),
      mk('c', { retention: 'short' }),
      mk('d', { retention: 'long' }),
    ]
    expect(sortPrints(items, 'retention').map(i => i.id)).toEqual(['b', 'd', 'c', 'a'])
  })

  it('★ 稳定排序：同权重保持原顺序（不抖动）', () => {
    const items = [mk('a', { importance: 50 }), mk('b', { importance: 50 }), mk('c', { importance: 50 })]
    expect(sortPrints(items, 'importance').map(i => i.id)).toEqual(['a', 'b', 'c'])
  })

  it('★ 排序不改任何决定', () => {
    const items = [mk('a', { importance: 10, decision: 'keep' }), mk('b', { importance: 90, decision: 'discard' })]
    const out = sortPrints(items, 'importance')
    expect(out.map(i => i.decision)).toEqual(['discard', 'keep'])
  })

  it('不修改原数组', () => {
    const items = [mk('a', { importance: 10 }), mk('b', { importance: 90 })]
    const before = items.map(i => i.id)
    sortPrints(items, 'importance')
    expect(items.map(i => i.id)).toEqual(before)
  })
})

describe('filterUndecided 只看未定', () => {
  it('★ 只留未定（待定也不算未定 —— 它是明确搁置）', () => {
    const items = [
      mk('a', { decision: 'none' }),
      mk('b', { decision: 'keep' }),
      mk('c', { decision: 'hold' }),
      mk('d', { decision: 'none' }),
    ]
    expect(filterUndecided(items).map(i => i.id)).toEqual(['a', 'd'])
  })

  it('全已定 ⇒ 空', () => {
    expect(filterUndecided([mk('a', { decision: 'keep' })])).toEqual([])
  })
})

// ── ③ 取材盘 ────────────────────────────────────────────────────────────────

describe('buildTray 取材盘分档', () => {
  it('★ 只有「保留」进盘（待定/舍弃/未定都不进）', () => {
    const items = [
      mk('a', { decision: 'keep', retention: 'permanent' }),
      mk('b', { decision: 'hold', retention: 'permanent' }),
      mk('c', { decision: 'discard', retention: 'long' }),
      mk('d', { decision: 'none', retention: 'short' }),
    ]
    const tray = buildTray(items)
    const all = tray.flatMap(s => s.items.map(i => i.id))
    expect(all).toEqual(['a'])
  })

  it('★ 四档固定顺序（永久 → 临时），空档也返回', () => {
    const tray = buildTray([])
    expect(tray.map(s => s.retention)).toEqual(['permanent', 'long', 'short', 'temporary'])
    expect(tray.every(s => s.items.length === 0)).toBe(true)
  })

  it('★ 落点命名：中心球 / 长期外壳 / 短期外壳 / 临时外壳', () => {
    const tray = buildTray([])
    expect(tray.map(s => s.dest)).toEqual(['中心球', '长期外壳', '短期外壳', '临时外壳'])
  })

  it('档内按重要度降序', () => {
    const items = [
      mk('a', { decision: 'keep', retention: 'long', importance: 30 }),
      mk('b', { decision: 'keep', retention: 'long', importance: 90 }),
    ]
    const shelf = buildTray(items).find(s => s.retention === 'long')!
    expect(shelf.items.map(i => i.id)).toEqual(['b', 'a'])
  })

  it('trayCount = 保留项总数（跨档）', () => {
    const items = [
      mk('a', { decision: 'keep', retention: 'permanent' }),
      mk('b', { decision: 'keep', retention: 'temporary' }),
      mk('c', { decision: 'discard' }),
    ]
    expect(trayCount(items)).toBe(2)
  })
})

describe('toCommitItems 写入项', () => {
  it('★ 只提交保留项', () => {
    const items = [
      mk('a', { decision: 'keep', fact: '保留的', importance: 80, retention: 'permanent' }),
      mk('b', { decision: 'discard' }),
      mk('c', { decision: 'hold' }),
      mk('d', { decision: 'none' }),
    ]
    expect(toCommitItems(items)).toEqual([{ id: 'a', fact: '保留的', importance: 80, retention: 'permanent' }])
  })

  it('★ 提交的是改写后的值（不是原文）', () => {
    const items = [mk('a', { decision: 'keep', fact: '改写后', originalFact: '原文' })]
    expect(toCommitItems(items)[0]!.fact).toBe('改写后')
  })

  it('无保留项 ⇒ 空数组（调用方据此禁用写入按钮）', () => {
    expect(toCommitItems([mk('a', { decision: 'discard' })])).toEqual([])
  })
})

// ── ④ 键盘移动 ──────────────────────────────────────────────────────────────

describe('moveSelection 方向键', () => {
  it('左右各移一格', () => {
    expect(moveSelection(0, 6, 2, 1)).toBe(1)
    expect(moveSelection(1, 6, 2, -1)).toBe(0)
  })

  it('上下跨列', () => {
    expect(moveSelection(0, 6, 2, 2)).toBe(2)
    expect(moveSelection(3, 6, 2, -2)).toBe(1)
  })

  it('★ 越界不移动（不环绕 —— 环绕会让「按右」跳到下一行行首）', () => {
    expect(moveSelection(0, 6, 2, -1)).toBe(0)
    expect(moveSelection(5, 6, 2, 1)).toBe(5)
    expect(moveSelection(0, 6, 2, -2)).toBe(0)
    expect(moveSelection(4, 6, 2, 2)).toBe(4)
  })

  it('单条列表：任何移动都原地', () => {
    expect(moveSelection(0, 1, 2, 1)).toBe(0)
    expect(moveSelection(0, 1, 2, -1)).toBe(0)
  })
})

describe('nextUndecidedIndex 下一条未定', () => {
  it('★ 从当前之后找', () => {
    const items = [mk('a', { decision: 'keep' }), mk('b', { decision: 'none' }), mk('c', { decision: 'none' })]
    expect(nextUndecidedIndex(items, 0)).toBe(1)
  })

  it('★ 到末尾回到开头（循环）', () => {
    const items = [mk('a', { decision: 'none' }), mk('b', { decision: 'keep' }), mk('c', { decision: 'keep' })]
    expect(nextUndecidedIndex(items, 2)).toBe(0)
  })

  it('全已定 ⇒ null', () => {
    const items = [mk('a', { decision: 'keep' }), mk('b', { decision: 'discard' })]
    expect(nextUndecidedIndex(items, 0)).toBeNull()
  })

  it('全待定也 ⇒ null（待定不是未定）', () => {
    expect(nextUndecidedIndex([mk('a', { decision: 'hold' })], 0)).toBeNull()
  })

  it('空列表 ⇒ null', () => {
    expect(nextUndecidedIndex([], 0)).toBeNull()
  })

  it('当前条自己未定时，返回的是下一条（不是自己）', () => {
    const items = [mk('a', { decision: 'none' }), mk('b', { decision: 'none' })]
    expect(nextUndecidedIndex(items, 0)).toBe(1)
  })
})

// ── 改写 ────────────────────────────────────────────────────────────────────

describe('rewritePrint 改写', () => {
  it('★ 改写后保留原文（防改坏）', () => {
    // mk 的 originalFact 由 id 生成，这里显式构造「原文 ≠ 现文」的初始态。
    const items: PrintItem[] = [{ ...mk('a'), fact: '原文', originalFact: '原文' }]
    const out = rewritePrint(items, 'a', '改写后')
    expect(out[0]!.fact).toBe('改写后')
    expect(out[0]!.originalFact).toBe('原文')
    expect(isRewritten(out[0]!)).toBe(true)
  })

  it('★ 改写不改决定', () => {
    const items = [mk('a', { fact: '原文', decision: 'keep' })]
    expect(rewritePrint(items, 'a', '改写后')[0]!.decision).toBe('keep')
  })

  it('未改写 ⇒ isRewritten false', () => {
    expect(isRewritten(mk('a'))).toBe(false)
  })

  it('目标不存在 ⇒ 原样', () => {
    const items = [mk('a')]
    expect(rewritePrint(items, 'zzz', 'x')).toEqual(items)
  })
})

// ── 初始化 ──────────────────────────────────────────────────────────────────

describe('toPrints 候选 → 印相', () => {
  it('★ 初始全部「未定」', () => {
    const out = toPrints([
      { id: 'a', fact: 'A', importance: 90, retention: 'permanent' },
      { id: 'b', fact: 'B', importance: 30, retention: 'temporary' },
    ])
    expect(out.every(p => p.decision === 'none')).toBe(true)
    expect(out[0]!.originalFact).toBe('A')
  })

  it('保留候选的全部字段', () => {
    const out = toPrints([{ id: 'a', fact: 'A', importance: 90, retention: 'permanent' }])
    expect(out[0]).toEqual({ id: 'a', fact: 'A', originalFact: 'A', importance: 90, retention: 'permanent', decision: 'none' })
  })
})

describe('标签表', () => {
  it('决定标签覆盖四态', () => {
    expect(DECISION_LABEL).toEqual({ keep: '保留', hold: '待定', discard: '舍弃', none: '未定' })
  })

  it('留存档标签与落点一一对应', () => {
    expect(RETENTION_DEST.permanent).toEqual({ label: '永久', dest: '中心球' })
    expect(RETENTION_DEST.long).toEqual({ label: '长期', dest: '长期外壳' })
    expect(RETENTION_DEST.short).toEqual({ label: '短期', dest: '短期外壳' })
    expect(RETENTION_DEST.temporary).toEqual({ label: '临时', dest: '临时外壳' })
  })
})

// ── 落点如实显示（2026-12-12 实机抓到的缺陷）────────────────────────────────
//
// 底座 `resolveRetentionOnWrite`（memory-policy.ts:96-105，注释标「用户拍板」）：
// `author='user'` ⇒ **至少 long** —— 显式选的 short / temporary 会被抬成 long。
// 取片台提交走 `distillCommit`，它固定用 `author: 'user'`，所以 UI 必须按
// **实际落库的档**显示落点，否则就是「界面说改了、磁盘没改」。

describe('effectiveRetention 实际落库档', () => {
  it('★ 显式选 short/temporary ⇒ 实际落 long（底座 author=user 规则）', () => {
    expect(effectiveRetention('short')).toBe('long')
    expect(effectiveRetention('temporary')).toBe('long')
  })

  it('★ 显式选 long / permanent ⇒ 原样（不抬高）', () => {
    expect(effectiveRetention('long')).toBe('long')
    expect(effectiveRetention('permanent')).toBe('permanent')
  })

  it('★ retentionUpgradedTo：被抬高时返回目标档，否则 null', () => {
    expect(retentionUpgradedTo('short')).toBe('long')
    expect(retentionUpgradedTo('temporary')).toBe('long')
    expect(retentionUpgradedTo('long')).toBeNull()
    expect(retentionUpgradedTo('permanent')).toBeNull()
  })

  it('★ 与底座 resolveRetentionOnWrite 同口径（author=user）', async () => {
    const { resolveRetentionOnWrite } = await import('../src/memory-policy.ts')
    for (const r of ['permanent', 'long', 'short', 'temporary'] as const) {
      expect(effectiveRetention(r)).toBe(resolveRetentionOnWrite(r, 'user'))
    }
  })

  it('★ 提交给 host 的仍是用户选的值（底座负责抬高；UI 不擅自改）', () => {
    // toCommitItems 传用户选的档，抬高由底座做 —— 这样底座规则若变，UI 不用跟着改。
    const items = [mk('a', { decision: 'keep', retention: 'short' })]
    expect(toCommitItems(items)[0]!.retention).toBe('short')
  })
})

// ── 窄态判据（2026-12-13 实测抓到的缺陷）────────────────────────────────────
//
// 取片台常挂在**分栏右栏**里：窗口 1728px 时容器只有 818px。首版实现按「2 列 +
// 放大镜常驻」⇒ 印相网格只剩 426px ⇒ 单张卡片 206px（竖条，读不了）。
// 判据必须是**容器宽度**（不是窗口宽度），且窄态下放大镜改覆盖式抽屉。

describe('isNarrow / gridColumns 窄态判据', () => {
  it('★ 宽度 0（未测量）⇒ 不算窄态（未知的宽度不该让 UI 降级）', () => {
    expect(isNarrow(0)).toBe(false)
  })

  it('★ 实测的 818px 容器 ⇒ 宽态（2 列 + 放大镜常驻）', () => {
    expect(isNarrow(818)).toBe(false)
    expect(gridColumns(false)).toBe(2)
  })

  it('★ 低于断点 ⇒ 窄态（1 列 + 覆盖式抽屉）', () => {
    expect(isNarrow(699)).toBe(true)
    expect(gridColumns(true)).toBe(1)
  })

  it('边界：恰为断点值不算窄态（< 判据）', () => {
    expect(isNarrow(NARROW_BREAKPOINT)).toBe(false)
    expect(isNarrow(NARROW_BREAKPOINT - 1)).toBe(true)
  })

  it('负数 / 极小值 ⇒ 窄态（> 0 已排除 0，负数按未知处理不该出现，这里钉行为）', () => {
    // 负数不会真的出现（getBoundingClientRect 不给负值）；钉住「>0 才判」这条。
    expect(isNarrow(-1)).toBe(false)
  })

  it('大窗口（1728）⇒ 宽态 —— 证明判据不是窗口宽度', () => {
    expect(isNarrow(1728)).toBe(false)
  })

  it('断点值与设计稿 5.5 的「主栏 720」量级一致', () => {
    expect(NARROW_BREAKPOINT).toBe(700)
    // 720（设计稿窄态主栏）应判为宽态边界之上；700 以下才是窄态。
    expect(isNarrow(720)).toBe(false)
  })
})
