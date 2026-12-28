/**
 * 折叠组行（`TurnProcessNodeView`；设计源 `AI 会话.pen` → `LnRWd` collapsed-group
 * + 交叉评审 `T6gd1` 的 R1 / R3 / R10）。
 *
 * 钉住四条可验事实：
 *  1. 文案形如「12 个步骤已折叠（思考 4 步 · 读文件 5 步 · 改动 3 步 · 运行 2 步）」；
 *  2. 右侧无「展开全部 / 收起」文字，点整行 `<button>` 展开/收起；
 *  3. **R1**：组里有失败步骤 ⇒ 红点 +「含 N 步失败」；
 *  4. **R3/R10**：真 `<button>` + `aria-expanded` + `aria-label` 带条数。
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('lucide-react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('lucide-react')>()
  return {
    ...actual,
    ChevronsDownUp: () => h('span', { 'data-icon': 'chevrons-down-up' }),
    ChevronsUpDown: () => h('span', { 'data-icon': 'chevrons-up-down' }),
  }
})

const { TurnProcessNodeView } = await import('../src/client/chat/TurnProcessNodeView.tsx')
const { zh } = await import('../src/client/locale.ts')

type Data = {
  turn: number
  controlAnchorSeq: number
  processStartSeq: number
  answerAnchorSeq: number | null
  answerStep: number | null
  inlineReasoning: boolean
  messageCount: number
  toolCallCount: number
  subagentCount: number
  reasoningCount: number
  readCount: number
  editCount: number
  runCount: number
  failedCount: number
}

const DATA: Data = {
  turn: 1, controlAnchorSeq: 1, processStartSeq: 1, answerAnchorSeq: 40, answerStep: 3,
  inlineReasoning: false,
  messageCount: 4, toolCallCount: 10, subagentCount: 0,
  reasoningCount: 4, readCount: 5, editCount: 3, runCount: 2, failedCount: 0,
}

const t = (key: string, params?: Record<string, unknown>): string => {
  let text = (zh as Record<string, string>)[key] ?? key
  if (params !== undefined) for (const [name, value] of Object.entries(params)) text = text.replaceAll(`{${name}}`, String(value))
  return text
}

function render(data: Partial<Data>, open = false): string {
  const props = {
    node: { kind: 'turn-process', data: { ...DATA, ...data } },
    turnProcess: { foldable: true, open, setOpen: () => {}, spec: {} },
    t,
  }
  return renderToStaticMarkup(h(TurnProcessNodeView as never, props))
}

describe('折叠组行（LnRWd collapsed-group）', () => {
  it('文案按四类分项，合计带「个步骤已折叠」', () => {
    const html = render({})
    expect(html).toContain('14 个步骤已折叠')
    expect(html).toContain('思考 4 步')
    expect(html).toContain('读文件 5 步')
    expect(html).toContain('改动 3 步')
    expect(html).toContain('运行 2 步')
  })

  it('右侧无「展开全部 / 收起」文字，组行本身带展开/收起状态与文案', () => {
    const closed = render({})
    expect(closed).not.toContain('展开全部')
    expect(closed).not.toContain('收起')
    expect(closed).toMatch(/<button[^>]*aria-expanded="false"/)
    const opened = render({}, true)
    expect(opened).not.toContain('展开全部')
    expect(opened).not.toContain('收起')
    expect(opened).toMatch(/<button[^>]*aria-expanded="true"/)
  })

  it('R1：有失败步骤时出现「含 N 步失败」角标（紧凑档也不许静默吞错）', () => {
    expect(render({})).not.toContain('含 1 步失败')
    const html = render({ failedCount: 1 })
    expect(html).toContain('含 1 步失败')
    expect(html).toContain('data-turn-process-fail-badge="true"')
  })

  it('R3/R10：组行是真 button，带 aria-expanded 与带条数的 aria-label', () => {
    const html = render({})
    expect(html).toMatch(/<button[^>]*aria-expanded="false"/)
    expect(html).toMatch(/aria-label="[^"]*14 个步骤已折叠/)
  })

  it('foldable=false（标准 / 完整档）时不渲染组行', () => {
    const props = {
      node: { kind: 'turn-process', data: DATA },
      turnProcess: { foldable: false, open: false, setOpen: () => {}, spec: {} },
      t,
    }
    expect(renderToStaticMarkup(h(TurnProcessNodeView as never, props))).toBe('')
  })
})
