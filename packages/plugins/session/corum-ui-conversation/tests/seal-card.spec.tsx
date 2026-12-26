/**
 * 角封展开态 · 卡 1（设计源 `AI 会话.pen` → `pg00400` 态 1）。
 *
 * 钉住「字段缺口如实降级」：有数据的块渲染、缺数据的块**整段不渲染**（不编数字）。
 */
import { describe, expect, it } from 'vitest'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SealCard, SUBS_COLLAPSED_ROWS, SUBS_MAX_ROWS } from '../src/client/skeleton/SealCard.tsx'

const SEGMENTS = [
  { key: 'dialog', label: '对话', percent: 52, color: '#A9ACFF' },
  { key: 'tools', label: '工具', percent: 18, color: '#5FD3A6' },
  { key: 'system', label: '系统', percent: 12, color: '#F0B25C' },
  { key: 'free', label: '未用', percent: 18, color: '#6E6960' },
]

describe('卡 1（角封展开态）', () => {
  it('有环数据 ⇒ 渲环 + 四段图例 + 中心占用读数', () => {
    const html = renderToStaticMarkup(h(SealCard, { occupancyPercent: 19, segments: SEGMENTS }))
    expect(html).toContain('data-celer-seal-card="true"')
    expect(html).toContain('data-seal-occupancy="true"')
    expect(html).toContain('19%')
    for (const key of ['dialog', 'tools', 'system', 'free']) {
      expect(html).toContain(`data-seal-segment="${key}"`)
    }
    expect(html).toContain('未用')
  })

  it('缓存命中给数才渲染那一格', () => {
    const withCache = renderToStaticMarkup(h(SealCard, { occupancyPercent: 19, segments: SEGMENTS, cacheHitPercent: 68 }))
    expect(withCache).toContain('data-seal-cache-hit="true"')
    expect(withCache).toContain('68%')
    const without = renderToStaticMarkup(h(SealCard, { occupancyPercent: 19, segments: SEGMENTS }))
    expect(without).not.toContain('data-seal-cache-hit')
    expect(without).not.toContain('缓存命中')
  })

  it('子 Agent 只渲名字（设计稿的状态行「Step 2/3 · 4m 12s」没有数据 ⇒ 不编）', () => {
    const html = renderToStaticMarkup(h(SealCard, {
      occupancyPercent: 19,
      segments: SEGMENTS,
      subagents: [{ id: 'c1', name: '研究 · 索引对账' }, { id: 'c2', name: '回归 · 冒烟' }],
    }))
    expect(html).toContain('研究 · 索引对账')
    expect(html).toContain('共 2')
    expect(html).not.toContain('Step ')
  })

  it('什么数据都没有 ⇒ 空卡（但仍是那块 208 宽的容器，不报错）', () => {
    const html = renderToStaticMarkup(h(SealCard, {}))
    expect(html).toContain('data-celer-seal-card="true"')
    expect(html).not.toContain('data-seal-occupancy')
  })
})

describe('卡 2（同容器加宽到 720）', () => {
  it('展开 + 有读数 ⇒ 出右列（data-seal-wide）与各读数格；未展开则不出', () => {
    const readouts = { tokensIn: 86400, tokensOut: 12100, thinkMs: 252000, durationMs: 754000, turns: 7, steps: 5 }
    const wide = renderToStaticMarkup(h(SealCard, { occupancyPercent: 19, segments: SEGMENTS, expanded: true, readouts }))
    expect(wide).toContain('data-expanded="true"')
    expect(wide).toContain('data-seal-wide="true"')
    expect(wide).toContain('86.4k')
    expect(wide).toContain('12.1k')
    expect(wide).toContain('4m 12s')
    expect(wide).toContain('7 轮 · 5 步')
    // 左列（卡 1）原样保留
    expect(wide).toContain('data-seal-occupancy="true"')
    const narrow = renderToStaticMarkup(h(SealCard, { occupancyPercent: 19, segments: SEGMENTS, readouts }))
    expect(narrow).not.toContain('data-seal-wide')
  })

  it('速度块：平均 TPS + 首词元', () => {
    const html = renderToStaticMarkup(h(SealCard, {
      expanded: true,
      speed: { avgTps: 42.4, firstTokenMs: 1200 },
    }))
    expect(html).toContain('data-seal-speed="true"')
    expect(html).toContain('42')
    expect(html).toContain('首词元 1.2s')
  })

  it('展开条 16×64：给了回调才渲；aria-expanded 跟着态走', () => {
    const collapsed = renderToStaticMarkup(h(SealCard, { onToggleExpanded: () => {} }))
    expect(collapsed).toContain('data-seal-expand-strip="true"')
    expect(collapsed).toContain('aria-expanded="false"')
    const expanded = renderToStaticMarkup(h(SealCard, { expanded: true, readouts: { turns: 3 }, onToggleExpanded: () => {} }))
    expect(expanded).toContain('aria-expanded="true"')
    expect(renderToStaticMarkup(h(SealCard, {}))).not.toContain('data-seal-expand-strip')
  })
})

describe('子 Agent 列表分档（pg00400 态 1b）', () => {
  const SUBS7 = Array.from({ length: 7 }, (_, i) => ({ id: `c${String(i + 1)}`, name: `子 ${String(i + 1)}` }))

  it('≤3 条：全列且不出「查看全部」链接', () => {
    const html = renderToStaticMarkup(h(SealCard, { subagents: SUBS7.slice(0, 3) }))
    expect(html).toContain('子 1')
    expect(html).toContain('子 3')
    expect(html).not.toContain('data-seal-subs-toggle')
  })

  it('>3 条：默认只列前 3 条 + 链接写「查看全部 N 个 ›」', () => {
    const html = renderToStaticMarkup(h(SealCard, { subagents: SUBS7.slice(0, 5) }))
    expect(html).toContain('子 3')
    expect(html).not.toContain('子 4')
    expect(html).toContain('查看全部 5 个 ›')
    expect(html).toContain('aria-expanded="false"')
  })

  it('上限常量与设计稿一致：默认 3 条、封顶 6 条', () => {
    expect(SUBS_COLLAPSED_ROWS).toBe(3)
    expect(SUBS_MAX_ROWS).toBe(6)
  })
})
