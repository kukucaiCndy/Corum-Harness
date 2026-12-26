import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

/**
 * 图标族 mock：本包既有测试统一 mock `@deepseek-ai/dsh-client-ui-primitives`
 * （`permission-select.spec.tsx` / `code-selection-input.spec.ts` 同款）——该包的
 * 运行时产物在本 checkout 里缺 `simple-icons` 依赖，直接 import 会整文件 fail。
 * mock 成可辨识的 marker，从而断言的是「折叠时到底渲染了哪个方向的箭头」。
 */
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconChecklistOutlineMedium: () => <span data-icon="checklist" />,
  IconChevronDownOutlineMedium: () => <span data-icon="chevron-down" />,
  IconChevronUpOutlineMedium: () => <span data-icon="chevron-up" />,
}))

const { TodoPanel } = await import('../src/client/skeleton/TodoPanel.tsx')
const { zh } = await import('../src/client/locales.ts')

/**
 * 任务控件（设计源 `AI 会话.pen` → `hJpKX`「BUG-3 任务卡片 · 设计稿」，2026-12-25 重写）。
 *
 * 箭头方向以设计稿为准（VVoDi ④ + hJpKX）：折叠 chevron-up、展开 chevron-down
 * （与 issue #125 的旧约定相反 —— 用户 2026-12-25 拍板「统一按设计稿」）。
 */
describe('TODO 卡片的展开方向（设计稿 hJpKX）', () => {
  const render = (todos: readonly { content: string; status: string }[]): string => renderToStaticMarkup(
    <TodoPanel
      todos={todos as never}
      t={(key, params) => {
        let text = zh[key as keyof typeof zh] ?? key
        if (params !== undefined) for (const [name, value] of Object.entries(params)) text = text.replace(`{${name}}`, String(value))
        return text
      }}
    />,
  )
  const collapsed = render([{ content: '检查归档会话', status: 'in_progress' }])
  const trigger = collapsed.match(/<button\b[^>]*aria-expanded="false"[^>]*>([\s\S]*?)<\/button>/)?.[1]

  it('折叠时列表不展开', () => {
    expect(trigger).toBeDefined()
    expect(collapsed).not.toContain('data-todo-body="true"')
    expect(collapsed).not.toContain('data-todo-popover="true"')
  })

  it('折叠时渲染向上箭头（设计稿 chevron-up）', () => {
    expect(trigger).toContain('data-icon="chevron-up"')
    expect(trigger).not.toContain('data-icon="chevron-down"')
  })

  it('折叠胶囊计数是「已完成 / 总数」两段式（设计稿 3 / 12）', () => {
    expect(collapsed).toContain('0 / 1')
    expect(collapsed).toContain('任务')
  })
})
