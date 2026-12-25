/**
 * 错误卡动作决策（设计源 `AI 会话.pen` → `pg00400` 错误卡定稿 UAewJ）回归网。
 *
 * 钉住设计稿的三条判据原文：
 *  1. 本轮 0 条输出 → 「重试」；
 *  2. 已有输出 / 工具已执行 → 「继续」；
 *  3. 不支持续跑 → 「继续」降级成「重试」+ tooltip 说明（`此模型无法续跑，将重发提问`）。
 */
import { describe, expect, it } from 'vitest'
import {
  errorCardActionKind, errorCardActionLabelKey, errorCardActionResends, errorCardActionTitleKey,
} from '../src/client/chat/error-card-action.ts'

describe('error card action (pg00400 UAewJ)', () => {
  it('0 output → retry', () => {
    expect(errorCardActionKind(false, false)).toBe('retry')
    expect(errorCardActionKind(false, true)).toBe('retry')
    expect(errorCardActionLabelKey('retry')).toBe('message.turnError.retry')
    expect(errorCardActionResends('retry')).toBe(true)
    expect(errorCardActionTitleKey('retry')).toBeUndefined()
  })

  it('has output + continuation available → continue', () => {
    expect(errorCardActionKind(true, true)).toBe('continue')
    expect(errorCardActionLabelKey('continue')).toBe('message.turnError.continue')
    expect(errorCardActionResends('continue')).toBe(false)
    expect(errorCardActionTitleKey('continue')).toBeUndefined()
  })

  it('has output + no continuation → continue downgraded to retry with tooltip', () => {
    expect(errorCardActionKind(true, false)).toBe('continue-downgraded')
    // 文案仍是「继续」（设计稿的形态标签），但行为是重发 + tooltip 说明原因
    expect(errorCardActionLabelKey('continue-downgraded')).toBe('message.turnError.continue')
    expect(errorCardActionResends('continue-downgraded')).toBe(true)
    expect(errorCardActionTitleKey('continue-downgraded')).toBe('message.turnError.continueDowngraded')
  })

  it('current mechanism has no resume (continuationAvailable is false) so output always downgrades', () => {
    // apply 里 continuationAvailable: false ⇒ 有输出必然走降级档
    expect(errorCardActionKind(true, false)).toBe('continue-downgraded')
  })
})
