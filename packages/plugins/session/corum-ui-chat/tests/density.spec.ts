/**
 * 信息流密度三档（设计源 `AI 会话.pen` → `LnRWd`；用户 2026-12-25 决策 7 = 独立字段）。
 *
 * 钉住「哪一档折叠过程」与「分项计数口径」，这两条是渲染侧 (ChatNodeSeat /
 * TurnProcessNodeView) 与投影侧 (turn-process) 共用的判据。
 */
import { describe, expect, it } from 'vitest'
import { DEFAULT_DENSITY, DENSITY_MODES } from '../src/chat-settings.ts'
import { DensityPolicy, effectiveTierOf, foldProcessForDensity } from '../src/client/density.ts'
import { toolCategoryOf } from '../src/client/conversation-nodes/turn-process.ts'

describe('密度三档', () => {
  it('三档固定顺序：紧凑 → 标准 → 完整', () => {
    expect([...DENSITY_MODES]).toEqual(['compact', 'standard', 'full'])
  })

  it('默认档 = 标准（设计稿 B 板）', () => {
    expect(DEFAULT_DENSITY).toBe('standard')
  })

  it('只有紧凑档把过程折成一行', () => {
    expect(foldProcessForDensity('compact')).toBe(true)
    expect(foldProcessForDensity('standard')).toBe(false)
    expect(foldProcessForDensity('full')).toBe(false)
  })
})

describe('切密度只影响后续轮次（T6gd1 D1=A 判决）', () => {
  it('没有被钉住的轮次用当前档', () => {
    expect(effectiveTierOf([], 3, 'compact')).toBe('compact')
  })

  it('被钉住的轮次还用旧档（历史不重排）', () => {
    const pins = [{ turn: 1, tier: 'standard' as const }, { turn: 2, tier: 'standard' as const }]
    expect(effectiveTierOf(pins, 1, 'compact')).toBe('standard')
    expect(effectiveTierOf(pins, 2, 'compact')).toBe('standard')
    // 切档之后新产生的轮次没有钉住 ⇒ 用新档
    expect(effectiveTierOf(pins, 3, 'compact')).toBe('compact')
  })

  it('清空钉住（应用到全部之后）⇒ 全部回到当前档', () => {
    expect(effectiveTierOf([], 1, 'full')).toBe('full')
  })

  it('无轮次号时用当前档（非会话节点的兜底）', () => {
    const pins = [{ turn: 1, tier: 'standard' as const }]
    expect(effectiveTierOf(pins, undefined, 'full')).toBe('full')
  })
})

describe('折叠摘要的工具分类口径（read / edit / run / other）', () => {
  it('读类', () => {
    expect(toolCategoryOf('read')).toBe('read')
    expect(toolCategoryOf('grep')).toBe('read')
    expect(toolCategoryOf('glob')).toBe('read')
  })

  it('改动类', () => {
    expect(toolCategoryOf('edit')).toBe('edit')
    expect(toolCategoryOf('write')).toBe('edit')
  })

  it('运行类', () => {
    expect(toolCategoryOf('bash')).toBe('run')
    expect(toolCategoryOf('terminal_send')).toBe('run')
  })

  it('未知名字一律 other（不假装归类）', () => {
    expect(toolCategoryOf('todo_write')).toBe('other')
    expect(toolCategoryOf('some_future_tool')).toBe('other')
  })
})

describe('R5 合并避让（T6gd1：连点切档只重排一次）', () => {
  /** 假 Host 设置面：只记 writes，够 R5 用。 */
  function fakeHost() {
    const writes: unknown[] = []
    return {
      writes,
      subscribe: () => () => {},
      getSnapshot: () => ({ value: undefined }),
      set: (_field: string, value: unknown) => { writes.push(value) },
    }
  }

  it('段控意图立即变，发布要等合并窗口（连点合一次）', () => {
    const host = fakeHost()
    const policy = new DensityPolicy(host as never)
    policy.setMode('compact')
    policy.setMode('full')
    // 意图已经是最新点击
    expect(policy.desired.getSnapshot()).toBe('full')
    // 还窗口里：对外发布的档位没动（流不重排）
    expect(policy.mode.getSnapshot()).toBe('standard')
    expect(host.writes).toHaveLength(0)
    policy.flush()
    expect(policy.mode.getSnapshot()).toBe('full')
    expect(host.writes).toEqual(['full'])
  })

  it('点回当前档 ⇒ 空操作（不产生写入）', () => {
    const host = fakeHost()
    const policy = new DensityPolicy(host as never)
    policy.setMode('standard')
    policy.flush()
    expect(host.writes).toHaveLength(0)
    expect(policy.mode.getSnapshot()).toBe('standard')
  })
})
