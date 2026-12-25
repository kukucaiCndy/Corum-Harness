/**
 * 任务控件 BUG-3（设计源 `AI 会话.pen` → `hJpKX`，2026-12-25 重写）的规格回归网。
 *
 * 钉住 5 条规格里能靠 SSR 验的部分：
 *  1. 折叠 40px 胶囊 + 两段式计数「已完成 / 总数」；
 *  2. 展开定高 96（body 高 56 = 96 − 表头 40）—— 结构上是 `.body`；
 *  3. 展开只讲「现在 + 接下来」+「全部 N 项」chip（不再铺全量列表）；
 *  4. 浮层三组（已完成 → 进行中 → 待处理）+ footer + Esc 收起；
 *  5. 10 点滑窗（>10 项只渲染 10 个 dot）。
 */
import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconChecklistOutlineMedium: () => <span data-icon="checklist" />,
  IconChevronDownOutlineMedium: () => <span data-icon="chevron-down" />,
  IconChevronUpOutlineMedium: () => <span data-icon="chevron-up" />,
}))

const { TodoPanel } = await import('../src/client/skeleton/TodoPanel.tsx')
const { zh } = await import('../src/client/locales.ts')

type Todo = { content: string; status: 'completed' | 'in_progress' | 'pending' }

const t = (key: string, params?: Record<string, unknown>): string => {
  let text = (zh as Record<string, string>)[key] ?? key
  if (params !== undefined) for (const [name, value] of Object.entries(params)) text = text.replace(`{${name}}`, String(value))
  return text
}

const TWELVE: Todo[] = [
  ...Array.from({ length: 3 }, (_, i) => ({ content: `done-${i}`, status: 'completed' as const })),
  { content: '校对 12 个 .pen 文件的资源引用', status: 'in_progress' },
  ...Array.from({ length: 8 }, (_, i) => ({ content: `pending-${i}`, status: 'pending' as const })),
]

describe('任务控件 BUG-3（hJpKX）', () => {
  const html = renderToStaticMarkup(<TodoPanel todos={TWELVE as never} t={t as never} />)

  it('胶囊计数是「已完成 / 总数」两段式', () => {
    expect(html).toContain('3 / 12')
  })

  it('折叠态只渲染一个胶囊按钮（无 body / 浮层）', () => {
    expect(html).toContain('data-expanded="false"')
    expect(html).not.toContain('data-todo-body="true"')
    expect(html).not.toContain('data-todo-popover="true"')
  })

  it('10 点滑窗：12 项只画 10 个圆点', () => {
    const dots = html.match(/_dot_/g) ?? []
    expect(dots.length).toBe(10)
  })

  it('hover 浮层显示当前焦点项任务名', () => {
    expect(html).toContain('role="tooltip"')
    expect(html).toContain('校对 12 个 .pen 文件的资源引用')
  })

  it('全量列表不在折叠态渲染（只给数量）', () => {
    expect(html).not.toContain('pending-7')
  })
})
