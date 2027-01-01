import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const react = await import('react')
  return {
    DisclosureRow: ({ title, collapsedContent }: { title?: unknown; collapsedContent?: unknown }) =>
      react.createElement('div', { className: 'row' },
        react.createElement('span', { className: 'title' }, title), collapsedContent),
    IconApiOutlineMedium: () => null,
    StateDot: ({ state }: { state: string }) => react.createElement('span', { 'data-dot': state }),
  }
})
import type {
  ConversationMatch, ConversationNodeContext,
} from '@corum/corum-ui-conversation/client'
import { commandDefinition } from '../src/client/conversation-nodes/command.ts'
import { CompactionCommandCard } from '../src/client/chat/CompactionCommandCard.tsx'

interface TestState { readonly command: import('@corum/corum-ui-conversation/client').CommandNode }

function makeMatch(event: Record<string, unknown>, role: 'start' | 'update'): ConversationMatch {
  return { event, role, location: { kind: 'unresolved' } } as unknown as ConversationMatch
}

const t = ((key: string) => {
  if (key === 'message.compaction.running') return '正在压缩…'
  return key
}) as never

describe('commandDefinition manual compaction without command/done', () => {
  const runMatch = makeMatch({
    type: 'command/run', seq: 10, time: 100,
    data: { commandId: 'cmd-1', name: 'compact' },
  }, 'start')
  const startMatch = makeMatch({
    type: 'compaction/start', seq: 11, time: 101,
    data: { compactionId: 'comp-1', sourceCommandId: 'cmd-1' },
  }, 'update')
  const endErrorMatch = makeMatch({
    type: 'compaction/end', seq: 12, time: 102,
    data: {
      compactionId: 'comp-1', sourceCommandId: 'cmd-1', turn: null,
      error: 'summarization produced no text summary content',
    },
  }, 'update')

  it('settles command.outcome on compaction/end error and renders settled text instead of 正在压缩…', () => {
    expect(commandDefinition.match(runMatch.event as never)).toEqual({ id: 'cmd-1', role: 'start' })
    let state = commandDefinition.start(undefined as never, runMatch as never) as TestState

    const ctx = (s: TestState, matches: ConversationMatch[]): ConversationNodeContext<TestState> => ({
      key: 'command:cmd-1', kind: 'command', id: 'cmd-1',
      matches, start: runMatch, state: s, current: new Map(),
    })

    state = commandDefinition.update!(ctx(state, [runMatch, startMatch]), startMatch) as TestState
    expect(state.command.outcome).toBeNull()

    // Fold the failing compaction/end (and verify idempotence if replayed again).
    state = commandDefinition.update!(ctx(state, [runMatch, startMatch, endErrorMatch]), endErrorMatch) as TestState
    expect(state.command.outcome).not.toBeNull()
    expect(state.command.outcome?.kind).toBe('error')
    expect(state.command.outcome?.text).toBe('没有可压缩的新内容，本次压缩已终止')

    const again = commandDefinition.update!(ctx(state, [runMatch, startMatch, endErrorMatch]), endErrorMatch) as TestState
    expect(again).toBe(state)

    const view = commandDefinition.buildViewNode!(ctx(state, [runMatch, startMatch, endErrorMatch]))
    expect(view).not.toBeNull()
    expect(view!.kind).toBe('manual-compaction')
    const data = view!.data as { command: TestState['command']; compaction: unknown }
    expect(data.compaction).toBeNull()

    const html = renderToStaticMarkup(
      createElement(CompactionCommandCard, {
        node: data.command,
        ...(data.compaction === null ? {} : { compaction: data.compaction }),
        t,
      } as never),
    )
    expect(html).not.toContain('正在压缩…')
    expect(html).not.toContain('data-state="running"')
    expect(html).toContain('data-state="error"')
    expect(html).toContain('没有可压缩的新内容，本次压缩已终止')

    // Trailing command/done (error) must not overwrite the friendly Chinese copy.
    const doneErrMatch = makeMatch({
      type: 'command/done', seq: 13, time: 103,
      data: { commandId: 'cmd-1', kind: 'error', text: 'Generic English failure' },
    }, 'update')
    state = commandDefinition.update!(ctx(state, [runMatch, startMatch, endErrorMatch, doneErrMatch]), doneErrMatch) as TestState
    expect(state.command.outcome?.text).toBe('没有可压缩的新内容，本次压缩已终止')
  })

  it('still renders 正在压缩… while compaction is genuinely running (no error end)', () => {
    const running = commandDefinition.start(undefined as never, runMatch as never) as TestState
    const view = commandDefinition.buildViewNode!({
      key: 'command:cmd-1', kind: 'command', id: 'cmd-1',
      matches: [runMatch, startMatch], start: runMatch, state: running, current: new Map(),
    })!
    const data = view.data as { command: TestState['command'] }
    const html = renderToStaticMarkup(
      createElement(CompactionCommandCard, { node: data.command, t } as never),
    )
    expect(html).toContain('正在压缩…')
    expect(html).toContain('data-state="running"')
  })
})
