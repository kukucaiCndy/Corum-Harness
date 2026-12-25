/**
 * 标准档（`density === 'standard'`，默认档）的部分折叠判决
 * （设计源 `AI 会话.pen` → `ndYun`「按步骤类型定策略」表的「完成后 · 标准」列 +
 * 交叉评审 `T6gd1` 的 R1「错误不折叠」）。
 */
import { describe, expect, it } from 'vitest'
import { foldPartOfTool, standardFoldOf, type FoldStep } from '../src/client/chat/standard-fold.ts'

const step = (key: string, part: FoldStep['part'], failed = false): FoldStep =>
  ({ key, part, ...failed ? { failed: true } : {} })

describe('标准档折叠：读 → 改 → 跑 保留关键步骤', () => {
  it('读文件只留首尾各 1 条（中间折）', () => {
    const folds = standardFoldOf([
      step('r1', 'read'), step('r2', 'read'), step('r3', 'read'), step('r4', 'read'),
    ])
    expect([...folds.keep].sort()).toEqual(['r1', 'r4'])
    expect(folds.foldedCount).toBe(2)
    expect(folds.parts).toEqual([{ part: 'read', count: 2 }])
  })

  it('只有 1 条读 → 全部保留，无折叠', () => {
    const folds = standardFoldOf([step('r1', 'read')])
    expect([...folds.keep]).toEqual(['r1'])
    expect(folds.foldedCount).toBe(0)
  })

  it('改动全部保留（关键产物，可回溯改动）', () => {
    const folds = standardFoldOf([
      step('e1', 'edit'), step('e2', 'edit'), step('e3', 'edit'),
    ])
    expect(folds.keep.size).toBe(3)
    expect(folds.foldedCount).toBe(0)
  })

  it('运行命令只留最后一条（成功）', () => {
    const folds = standardFoldOf([
      step('x1', 'run'), step('x2', 'run'), step('x3', 'run'),
    ])
    expect([...folds.keep]).toEqual(['x3'])
    expect(folds.foldedCount).toBe(2)
    expect(folds.parts).toEqual([{ part: 'run', count: 2 }])
  })

  it('思考折进组行；中途助手正文（agent-say）保留', () => {
    const folds = standardFoldOf([
      step('t1', 'thinking'), step('say', 'message'), step('t2', 'thinking'),
    ])
    expect([...folds.keep]).toEqual(['say'])
    expect(folds.foldedCount).toBe(2)
    expect(folds.parts).toEqual([{ part: 'thinking', count: 2 }])
  })

  it('子 Agent 与交互工具（other）全部保留', () => {
    const folds = standardFoldOf([
      step('s1', 'subagent'), step('ask', 'tool'),
    ])
    expect(folds.keep.size).toBe(2)
  })

  it('R1：失败步骤永不折叠（即使它本该被「只留最后一条」折掉）', () => {
    const folds = standardFoldOf([
      step('x1', 'run', true), step('x2', 'run'), step('x3', 'run'),
    ])
    // x1 失败 ⇒ 留下；最后一条 x3 留下；x2 折掉。
    expect([...folds.keep].sort()).toEqual(['x1', 'x3'])
    expect(folds.foldedCount).toBe(1)
  })

  it('R1：折叠组内的失败数 = 0（失败步骤永不折叠 ⇒ 角标不该报整轮的失败）', () => {
    const folds = standardFoldOf([
      step('x1', 'run', true), step('x2', 'run'), step('x3', 'run'),
    ])
    expect(folds.foldedFailed).toBe(0)
  })

  it('折叠分项按「思考 · 读 · 改 · 跑 · 工具 · 子 Agent」固定顺序', () => {
    const folds = standardFoldOf([
      step('r1', 'read'), step('r2', 'read'), step('r3', 'read'),
      step('m1', 'thinking'), step('m2', 'thinking'),
    ])
    expect(folds.parts.map(p => p.part)).toEqual(['thinking', 'read'])
  })
})

describe('工具名 → 折叠分项类别', () => {
  it('读 / 改 / 跑 / 其他 / 子 Agent', () => {
    expect(foldPartOfTool('read', false)).toBe('read')
    expect(foldPartOfTool('edit', false)).toBe('edit')
    expect(foldPartOfTool('bash', false)).toBe('run')
    expect(foldPartOfTool('todo_write', false)).toBe('tool')
    expect(foldPartOfTool('subagent', true)).toBe('subagent')
  })
})
