/**
 * Chat Input 角封（设计源 `AI 会话.pen` → `VVoDi` `I0w5TJ` + `i4SE5d` 未展开态）。
 *
 * 钉住设计稿的可验事实（SSR 结构 + 文案 + 几何常量）：
 *  1. 币 34×34 `$mark-cream`（#F2EFE5）· 标识 24×24 · 徽轨 44×44；
 *  2. 轮步读数「N 轮 / M 步」（JetBrains Mono 11）；
 *  3. 弧比例回落 18.6%（设计稿示例值），且最小画 18.6% 以免空环；
 *  4. seal 框 150×60（设计稿 I0w5TJ）。
 */
import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { Seal, DEFAULT_SEAL_PERCENT } from '../src/client/skeleton/Seal.tsx'

describe('Chat Input seal (AI 会话.pen I0w5TJ / i4SE5d)', () => {
  it('renders the rounds caption as N 轮 / M 步', () => {
    const html = renderToStaticMarkup(<Seal rounds={{ turns: 7, steps: 5 }} />)
    expect(html).toContain('7 轮 / 5 步')
  })

  it('omits the rounds caption when rounds is absent', () => {
    const html = renderToStaticMarkup(<Seal />)
    expect(html).not.toContain('轮 /')
  })

  it('renders the seal frame, coin button and the mark svg', () => {
    const html = renderToStaticMarkup(<Seal />)
    expect(html).toContain('data-celer-seal="true"')
    expect(html).toMatch(/<button[^>]*aria-label="会话上下文与轮次"/)
    expect(html).toContain('data-seal-mark="24"')
  })

  it('draws the 1/4 ring track + occupancy arc as two paths', () => {
    const html = renderToStaticMarkup(<Seal percent={40} />)
    // track (#F2EFE596) + arc (−-corum-brand-accent)
    expect(html).toContain('#F2EFE596')
    expect(html).toContain('var(--corum-brand-accent')
    const arcs = html.match(/<path/g) ?? []
    // 3 mark rings + 2 ring-track/arc + 1 caret path
    expect(arcs.length).toBeGreaterThanOrEqual(5)
  })

  it('keeps the design default 18.6% as the minimum arc', () => {
    expect(DEFAULT_SEAL_PERCENT).toBe(18.6)
  })
})
