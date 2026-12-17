/**
 * 取片台「切换工作区自动收起」判据单测（2026-12-16 用户报障：打开取片台后切到
 * 别的工作区，它仍挂在右栏不消失）。
 */
import { describe, expect, it } from 'vitest'
import { shouldCloseArchiveOnSelection } from '../src/client/distill-face.ts'

describe('shouldCloseArchiveOnSelection —— 工作区切换收起判据', () => {
  it('同工作区换会话（cwd 相同）⇒ 保留取片台', () => {
    expect(shouldCloseArchiveOnSelection('/Users/a/work/proj', '/Users/a/work/proj')).toBe(false)
  })

  it('切到别的工作区（cwd 不同）⇒ 收起取片台', () => {
    expect(shouldCloseArchiveOnSelection('/Users/a/work/proj', '/Users/a/work/other')).toBe(true)
  })

  it('打开时读不到工作区身份 ⇒ 收起（保守：不把上一个工作区的取片台留在屏幕上）', () => {
    expect(shouldCloseArchiveOnSelection(undefined, '/Users/a/work/other')).toBe(true)
  })

  it('切换后读不到工作区身份（无会话 / 摘要未到）⇒ 收起', () => {
    expect(shouldCloseArchiveOnSelection('/Users/a/work/proj', undefined)).toBe(true)
  })
})
