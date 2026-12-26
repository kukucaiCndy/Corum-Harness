/**
 * 副栏切换器（设计源 `AI 会话.pen` → `Ey88X` C 板：最多两栏，并行靠换人）。
 *
 * 钉住渲染分支：≥2 个并行子 Agent 才出现「N 个并行」chip；只有 1 个不出现；
 * 默认收起（浮层要点击才开）。
 */
import { describe, expect, it } from 'vitest'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SplitSecondaryPane } from '../src/client/SplitSecondaryPane.tsx'

const baseProps = {
  sessionId: 'child-a',
  title: '研究 · 索引对账',
  onClose: () => {},
  renderer: undefined,
  readonlyNote: '只读 · 子 Agent 独立上下文',
  closeLabel: '合栏',
}

const PEERS3 = [
  { id: 'child-a', title: '研究 · 索引对账', running: true },
  { id: 'child-b', title: '回归 · 冒烟用例', running: false },
  { id: 'child-c', title: '文档生成', running: true },
]

describe('副栏切换器', () => {
  it('≥2 个并行 ⇒ 出现「N 个并行」chip', () => {
    const html = renderToStaticMarkup(h(SplitSecondaryPane, { ...baseProps, peers: PEERS3, currentId: 'child-a', onSwitch: () => {} }))
    expect(html).toContain('data-celer-split-switcher="true"')
    expect(html).toContain('3 个并行')
    // 默认收起：浮层不渲染
    expect(html).not.toContain('data-celer-split-picker')
  })

  it('只有 1 个（或没有）⇒ 不出现切换器', () => {
    const one = renderToStaticMarkup(h(SplitSecondaryPane, { ...baseProps, peers: [PEERS3[0]], currentId: 'child-a', onSwitch: () => {} }))
    expect(one).not.toContain('data-celer-split-switcher')
    const none = renderToStaticMarkup(h(SplitSecondaryPane, { ...baseProps, peers: [], currentId: 'child-a', onSwitch: () => {} }))
    expect(none).not.toContain('data-celer-split-switcher')
  })

  it('没有 onSwitch（壳没给回调）时也不出现', () => {
    const html = renderToStaticMarkup(h(SplitSecondaryPane, { ...baseProps, peers: PEERS3, currentId: 'child-a' }))
    expect(html).not.toContain('data-celer-split-switcher')
  })
})

describe('副栏回放（Ey88X B 板：流 / 轨迹二态）', () => {
  it('有 renderer 且 canReplay ⇒ 栏头出现「回放」按钮（默认 stream 态）', () => {
    const html = renderToStaticMarkup(h(SplitSecondaryPane, {
      ...baseProps,
      renderer: { SessionScopeOverride: ({ children }: { children?: unknown }) => children as never, SlotView: () => null },
      canReplay: true,
    }))
    expect(html).toContain('data-celer-split-replay="true"')
    expect(html).toContain('data-mode="stream"')
    expect(html).toContain('aria-pressed="false"')
  })

  it('没有 renderer 或缺 canReplay ⇒ 不渲染回放按钮', () => {
    const noRenderer = renderToStaticMarkup(h(SplitSecondaryPane, { ...baseProps, canReplay: true }))
    expect(noRenderer).not.toContain('data-celer-split-replay')
    const noCap = renderToStaticMarkup(h(SplitSecondaryPane, {
      ...baseProps,
      renderer: { SessionScopeOverride: ({ children }: { children?: unknown }) => children as never, SlotView: () => null },
    }))
    expect(noCap).not.toContain('data-celer-split-replay')
  })
})
