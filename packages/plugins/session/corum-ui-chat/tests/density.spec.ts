/**
 * 信息流密度三档（设计源 `AI 会话.pen` → `LnRWd`；用户 2026-12-25 决策 7 = 独立字段）。
 *
 * 钉住「哪一档折叠过程」与「分项计数口径」，这两条是渲染侧 (ChatNodeSeat /
 * TurnProcessNodeView) 与投影侧 (turn-process) 共用的判据。
 */
import { describe, expect, it } from 'vitest'
import { DEFAULT_DENSITY, DENSITY_MODES } from '../src/chat-settings.ts'
import { foldProcessForDensity } from '../src/client/density.ts'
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
