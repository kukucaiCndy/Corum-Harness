import { describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconCloseOutlineMedium: () => null,
  IconPlusOutlineMedium: () => null,
  IconWarningOutlineMedium: () => null,
  Toast: () => null,
  Tooltip: ({ children }: { children?: unknown }) => children,
}))
import {
  MANUAL_COMPACT_MIN_RATIO,
  manualCompactBlockReason,
} from '../src/client/skeleton/InputBar.tsx'

describe('manualCompactBlockReason (35% context threshold)', () => {
  it('exposes 0.35 as the minimum ratio', () => {
    expect(MANUAL_COMPACT_MIN_RATIO).toBe(0.35)
  })

  it('blocks at 10% with a message mentioning 35% and current occupancy', () => {
    const reason = manualCompactBlockReason({ usedTokens: 10_000, contextWindow: 100_000 })
    expect(reason).toContain('35%')
    expect(reason).toContain('10%')
  })

  it('blocks at 34.6% (does not round up into passing)', () => {
    const reason = manualCompactBlockReason({ usedTokens: 34_600, contextWindow: 100_000 })
    expect(reason).not.toBeNull()
    expect(reason).toContain('35%')
  })

  it('allows at exactly 35%', () => {
    expect(manualCompactBlockReason({ usedTokens: 35_000, contextWindow: 100_000 })).toBeNull()
  })

  it('allows at 68%', () => {
    expect(manualCompactBlockReason({ usedTokens: 68_000, contextWindow: 100_000 })).toBeNull()
  })

  it('blocks with not-ready copy when occupancy is null or contextWindow <= 0', () => {
    expect(manualCompactBlockReason(null)).toBe('上下文占用数据尚未就绪，请稍后再试')
    expect(manualCompactBlockReason({ usedTokens: 500, contextWindow: 0 }))
      .toBe('上下文占用数据尚未就绪，请稍后再试')
  })

  it('blocks when a previous compaction is in progress', () => {
    expect(manualCompactBlockReason({ usedTokens: 80_000, contextWindow: 100_000 }, true))
      .toBe('正在压缩中，请稍候')
  })
})
