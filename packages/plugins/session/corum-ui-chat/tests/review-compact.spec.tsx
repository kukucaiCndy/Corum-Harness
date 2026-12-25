/**
 * 紧凑档「改动摘要」收成一行（设计源 `AI 会话.pen` → `LnRWd` A 板 `change-summary`
 * + `ndYun` 折叠策略 ④ 二级白名单：「收成一行 + 角标数字，点开进原卡片；紧凑档也不丢入口」）。
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconChevronDownOutlineMedium: () => h('span', { 'data-icon': 'chevron' }),
}))
vi.mock('lucide-react', () => ({
  FileDiff: (props: Record<string, unknown>) => h('svg', { ...props, 'data-icon': 'file-diff' }),
}))

const { ReviewCard } = await import('../src/client/chat/ReviewCard.tsx')
const { zh } = await import('../src/client/locale.ts')

const t = (key: string, params?: Record<string, string | number>): string => {
  let text = (zh as Record<string, string>)[key] ?? key
  if (params !== undefined) for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v))
  return text
}

const changes = {
  files: [{ path: 'a.ts' }, { path: 'b.ts' }],
  totalAdded: 48,
  totalRemoved: 12,
  revertOrder: [],
} as never

const actions = {
  onRevertAll: async () => ({ ok: true, reverted: 0, failed: 0 }),
  onKeepAll: () => {},
}

describe('紧凑档改动摘要（LnRWd change-summary）', () => {
  it('紧凑档：一行摘要 + 「查看」，不铺开撤销/保留按钮', () => {
    const html = renderToStaticMarkup(h(ReviewCard as never, { changes, cwd: undefined, busy: false, compact: true, t, ...actions }))
    expect(html).toContain('data-review-compact="true"')
    expect(html).toContain('改动 2 个文件 · +48 −12')
    expect(html).toContain('查看')
    expect(html).toContain('data-icon="file-diff"')
    // 撤销 / 保留按钮收进原卡片（入口不丢：点「查看」进卡片）
    expect(html).not.toContain('全部撤销')
  })

  it('非紧凑档：仍是原卡片（含撤销 / 保留）', () => {
    const html = renderToStaticMarkup(h(ReviewCard as never, { changes, cwd: undefined, busy: false, t, ...actions }))
    expect(html).not.toContain('data-review-compact')
    expect(html).toContain('全部撤销')
    expect(html).toContain('全部保留')
  })
})
