/**
 * 「当前副栏里的子会话」读取面（设计源 `AI 会话.pen` → `Ey88X` A 板 ③ 态）。
 *
 * 子 Agent 卡靠它判断「我这一栏现在开着吗」（显示「已开栏」竖条 + 角标，再点 = 聚焦副栏）。
 * 壳的分栏能力面缺席（旧壳）时必须恒 undefined —— 卡片按静息态渲染，不假装已开栏。
 */
import { describe, expect, it } from 'vitest'
import { bindOpenSplitChild, openSplitChildId } from '../src/client/chat/open-split-child.ts'

/** 假的分栏能力面（可手动触发变更）。 */
function fakeCapability(initial: string | undefined) {
  let value = initial
  let listener: ((sessionId: string | undefined) => void) | undefined
  return {
    getSplitSessionId: () => value,
    onSplitSessionChange: (cb: (sessionId: string | undefined) => void) => {
      listener = cb
      return () => { listener = undefined }
    },
    emit: (next: string | undefined) => {
      value = next
      listener?.(next)
    },
  }
}

describe('副栏当前子会话（Ey88X A 板 ③ 态数据面）', () => {
  it('缺面（旧壳）⇒ 恒 undefined，不假装已开栏', () => {
    bindOpenSplitChild(undefined)
    expect(openSplitChildId()).toBeUndefined()
  })

  it('接上能力面后读初值，并跟着壳的变更走', () => {
    const cap = fakeCapability('child-a')
    const off = bindOpenSplitChild(cap)
    expect(openSplitChildId()).toBe('child-a')
    cap.emit('child-b')
    expect(openSplitChildId()).toBe('child-b')
    cap.emit(undefined)
    expect(openSplitChildId()).toBeUndefined()
    off()
  })

  it('退订后清空（重新 bind 到无面壳时不残留上一个壳的状态）', () => {
    const cap = fakeCapability('child-x')
    const off = bindOpenSplitChild(cap)
    expect(openSplitChildId()).toBe('child-x')
    off()
    expect(openSplitChildId()).toBeUndefined()
  })
})
