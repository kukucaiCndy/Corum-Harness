import { describe, expect, it } from 'vitest'
import { groupToolRuns } from '../src/client/chat/tool-run-groups.ts'

describe('groupToolRuns — 连续工具行成组（gap: 4px）', () => {
  const tools = new Set(['t1', 't2', 't3', 't4'])
  const isTool = (key: string): boolean => tools.has(key)

  it('3 个连续工具节点合成 1 个 run 组（不拆散、key 取首节点）', () => {
    expect(groupToolRuns(['t1', 't2', 't3'], isTool)).toEqual([
      { type: 'run', key: 'tool-run:t1', keys: ['t1', 't2', 't3'] },
    ])
  })

  it('中间夹 assistant 文本时拆成前后两个组，普通文本不包组', () => {
    expect(groupToolRuns(['t1', 't2', 'a1', 't3', 't4'], isTool)).toEqual([
      { type: 'run', key: 'tool-run:t1', keys: ['t1', 't2'] },
      { type: 'single', key: 'a1', keys: ['a1'] },
      { type: 'run', key: 'tool-run:t3', keys: ['t3', 't4'] },
    ])
  })

  it('单个孤立工具节点不包组 wrapper（不产生单元素 .toolRun）', () => {
    expect(groupToolRuns(['u1', 't1', 'a1'], isTool)).toEqual([
      { type: 'single', key: 'u1', keys: ['u1'] },
      { type: 'single', key: 't1', keys: ['t1'] },
      { type: 'single', key: 'a1', keys: ['a1'] },
    ])
  })

  it('被折叠/跳过的节点判为 false 时打断连续段且不产生空组', () => {
    // t2 被 Turn 过程折叠隐藏（isGroupable 返回 false）⇒ 不塞进组产生幽灵空隙，也不桥接 t1 与 t3
    const hidden = new Set(['t2'])
    const visibleTool = (key: string): boolean => isTool(key) && !hidden.has(key)
    expect(groupToolRuns(['t1', 't2', 't3'], visibleTool)).toEqual([
      { type: 'single', key: 't1', keys: ['t1'] },
      { type: 'single', key: 't2', keys: ['t2'] },
      { type: 'single', key: 't3', keys: ['t3'] },
    ])
  })

  it('全工具全隐藏（空 order）不产生空组', () => {
    expect(groupToolRuns([], isTool)).toEqual([])
  })

  it('中间夹 display:none 的隐藏思考座位（isTransparent=true）不打断连续工具，且不增加可见间距', () => {
    const transparent = new Set(['think-hidden'])
    expect(groupToolRuns(['t1', 'think-hidden', 't2'], isTool, k => transparent.has(k))).toEqual([
      { type: 'run', key: 'tool-run:t1', keys: ['t1', 'think-hidden', 't2'] },
    ])
    // 透明节点 + 工具只有 1 个可见工具时退化为平铺，不包空组
    expect(groupToolRuns(['t1', 'think-hidden'], isTool, k => transparent.has(k))).toEqual([
      { type: 'single', key: 't1', keys: ['t1'] },
      { type: 'single', key: 'think-hidden', keys: ['think-hidden'] },
    ])
  })
})
