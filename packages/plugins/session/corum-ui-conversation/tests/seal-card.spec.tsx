/**
 * 角封展开态 · 卡 1（设计源 `AI 会话.pen` → `pg00400` 态 1）。
 *
 * 钉住「字段缺口如实降级」：有数据的块渲染、缺数据的块**整段不渲染**（不编数字）。
 */
import { describe, expect, it } from 'vitest'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SealCard } from '../src/client/skeleton/SealCard.tsx'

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
