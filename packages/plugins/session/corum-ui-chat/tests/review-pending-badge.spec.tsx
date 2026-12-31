// @vitest-environment jsdom
/**
 * S22 第三阶段：Review 卡显示**待审块数**（来自编辑器侧 `corumReviewSync` 快照，
 * 由 `review-source` 投影进 `ReviewFileChange.pendingHunks`）：
 * - 摘要行显示合计「待审 N 块」（`data-review-pending-total`）；
 * - 展开态每个文件行显示该文件待审块数（`data-review-pending`）；
 * - 编辑器没打开的文件（`pendingHunks === undefined`）不渲染块数（不回归既有卡片）；
 * - 没有任何编辑器审查态（全部 undefined）⇒ 卡片与第三阶段之前完全一致。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconChevronDownOutlineMedium: () => createElement('span', { 'data-icon': 'chevron' }),
}))
vi.mock('lucide-react', () => ({
  FileDiff: (props: Record<string, unknown>) => createElement('svg', { ...props, 'data-icon': 'file-diff' }),
}))

const { ReviewCard } = await import('../src/client/chat/ReviewCard.tsx')
const { zh } = await import('../src/client/locale.ts')

const t = (key: string, params?: Record<string, string | number>): string => {
  let text = (zh as Record<string, string>)[key] ?? key
  if (params !== undefined) for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v))
  return text
}

const actions = {
  onRevertAll: async () => ({ ok: true, reverted: 0, failed: 0 }),
  onKeepAll: () => {},
}

let container: HTMLDivElement
let root: Root
let mounted = false

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  mounted = true
})

afterEach(() => {
  if (mounted) act(() => { root.unmount() })
  mounted = false
  container.remove()
})

function renderCard(files: Array<{ path: string; added?: number; removed?: number; hash?: string; pendingHunks?: number }>): void {
  const changes = {
    files: files.map(file => ({ added: 1, removed: 0, hash: file.path, ops: [], ...file })),
    totalAdded: files.length,
    totalRemoved: 0,
    revertOrder: [],
  }
  act(() => {
    root.render(createElement(ReviewCard as never, { changes, cwd: undefined, busy: false, t, ...actions }))
  })
}

describe('Review 卡「待审 N 块」（S22 第三阶段 · 与编辑器双向同步）', () => {
  it('文件行显示各自待审块数；摘要行显示待审合计', () => {
    renderCard([
      { path: 'src/a.ts', pendingHunks: 2 },
      { path: 'src/b.ts', pendingHunks: 1 },
    ])
    // 摘要行：合计 3 块。
    const total = container.querySelector('[data-review-pending-total]')
    expect(total?.getAttribute('data-review-pending-total')).toBe('3')
    expect(total?.textContent).toBe('待审 3 块')
    // 展开文件列表：逐文件待审块数。
    act(() => { container.querySelector<HTMLButtonElement>('button')!.click() })
    const badges = [...container.querySelectorAll('[data-review-pending]')]
    expect(badges.map(el => [el.getAttribute('data-review-pending'), el.textContent])).toEqual([
      ['2', '待审 2 块'],
      ['1', '待审 1 块'],
    ])
  })

  it('编辑器没打开的文件（无 pendingHunks）不渲染块数；合计只算已知文件', () => {
    renderCard([
      { path: 'src/a.ts', pendingHunks: 2 },
      { path: 'src/unknown.ts' },
    ])
    expect(container.querySelector('[data-review-pending-total]')?.textContent).toBe('待审 2 块')
    act(() => { container.querySelector<HTMLButtonElement>('button')!.click() })
    const badges = [...container.querySelectorAll('[data-review-pending]')]
    expect(badges).toHaveLength(1)
    expect(badges[0]!.textContent).toBe('待审 2 块')
    // 未知文件仍在卡片里（只是不带块数）。
    expect(container.textContent).toContain('src/unknown.ts')
  })

  it('没有任何编辑器审查态 ⇒ 不渲染任何待审块数（既有卡片外观不变）', () => {
    renderCard([{ path: 'src/a.ts' }, { path: 'src/b.ts' }])
    expect(container.querySelector('[data-review-pending-total]')).toBeNull()
    act(() => { container.querySelector<HTMLButtonElement>('button')!.click() })
    expect(container.querySelector('[data-review-pending]')).toBeNull()
    expect(container.textContent).toContain('全部撤销')
    expect(container.textContent).toContain('全部保留')
  })
})
