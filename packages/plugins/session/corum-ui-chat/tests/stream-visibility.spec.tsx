/**
 * 会话主信息流（ChatView）隐藏系统上下文注入行的契约测试。
 *
 * 钉两层：
 *   1. 纯函数 `isVisibleInChatStream` / `filterChatStreamOrder`：只过滤
 *      `context` 与 `system-prompt`，保留 user / steering / assistant-step /
 *      tool-call / compaction / manual-compaction / command / turn-process 等；
 *   2. 真实渲染 `ChatView`：把过滤前的 snapshot.order + 完整 nodeStore 传进去，
 *      断言 DOM 中无 `[data-context-source]` / `[data-context-injection-body]` /
 *      `[data-system-prompt-body]` / `[data-chat-flow-kind="context"]` /
 *      `[data-chat-flow-kind="system-prompt"]`，而用户气泡、助手回复与 `/compact`
 *      压缩卡仍在，且隔着 context 的两个相邻工具卡合并进同一个 `data-tool-run`；
 *      同时验证 `snapshot.nodes` / 原始 `order` 未被修改（context 投影与轨迹不受影响）。
 *
 * @module @corum/corum-ui-chat/tests/stream-visibility
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement as h, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => {
  const Icon = (): null => null
  const DisclosureRow = ({ title, children }: { title?: ReactNode; children?: ReactNode }): ReactNode =>
    h('div', { className: 'stub-disclosure' }, h('span', { className: 'stub-title' }, title), children)
  return {
    Button: ({ children }: { children?: ReactNode }) => h('button', null, children),
    DisclosureRow,
    IconBranchOutlineMedium: Icon,
    IconBrowseOutlineMedium: Icon,
    IconCheckOutlineMedium: Icon,
    IconChevronDownOutlineMedium: Icon,
    IconChevronRightOutlineMedium: Icon,
    IconChevronUpOutlineMedium: Icon,
    IconCloseOutlineMedium: Icon,
    IconContextInjectionOutlineMedium: Icon,
    IconCopyOutlineMedium: Icon,
    IconApiOutlineMedium: Icon,
    JsonBlock: Icon,
    MarkdownDelegateProvider: ({ children }: { children?: ReactNode }) => h('div', null, children),
    MarkdownText: ({ text }: { text?: string }) => h('span', null, text),
    Modal: (): null => null,
    ReferenceIconMedium: Icon,
    StateDot: Icon,
    Tooltip: ({ children }: { children?: ReactNode }) => h('span', null, children),
    writeClipboard: async (): Promise<void> => {},
    fileSizeText: () => '',
  }
})

const { isVisibleInChatStream, filterChatStreamOrder, HIDDEN_CHAT_NODE_KINDS } =
  await import('../src/client/chat/stream-visibility.ts')
const { groupToolRuns } = await import('../src/client/chat/tool-run-groups.ts')
const { ChatView } = await import('../src/client/chat/ChatView.tsx')
const { UserMessageNodeView, ContextMessageNodeView, CompactionNodeView } =
  await import('../src/client/chat/MessageItem.tsx')
const { SystemPromptNodeView } = await import('../src/client/chat/SystemPromptRow.tsx')
const { zh } = await import('../src/client/locale.ts')

const t = ((key: string, params?: Record<string, unknown>) => {
  const template = (zh as Record<string, string>)[key] ?? key
  return params === undefined
    ? template
    : Object.entries(params).reduce((acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)), template)
}) as never

type AnyComponent = (props: Record<string, unknown>) => unknown

function renderComponent(component: unknown, props: Record<string, unknown>): ReactNode {
  if (typeof component === 'function') return (component as AnyComponent)(props) as ReactNode
  const inner = (component as { type?: AnyComponent }).type
  if (typeof inner === 'function') return inner(props) as ReactNode
  return null
}

function makeNode(key: string, kind: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return {
    key,
    kind,
    anchorSeq: seq,
    location: { kind: 'turn', turn: { turn: 1, data: { get: () => undefined } } },
    visibility: 'visible',
    data: { time: 1_700_000_000_000, ...data },
  }
}

function buildFixture() {
  const userNode = makeNode('user:1', 'user', 1, {
    content: [{ type: 'text', text: 'USER_REAL_MESSAGE_TEXT' }],
    source: { kind: 'user' },
  })
  const ctxBefore = makeNode('context:2', 'context', 2, {
    content: [{ type: 'text', text: 'CONTEXT_INJECTION_AGENTS_MD_SECRET' }],
    source: { kind: 'agent-instructions' },
    provenance: { role: 'instruction', label: 'AGENTS.md' },
    form: null,
  })
  const sysPrompt = makeNode('system-prompt:3', 'system-prompt', 3, {
    text: 'SYSTEM_PROMPT_SNAPSHOT_SECRET',
  })
  const compaction = makeNode('compaction:4', 'compaction', 4, {
    summary: 'COMPACTION_SUMMARY_TEXT',
    shadowedItemCount: 12,
    shadowedTokenCount: 3400,
  })
  const ctxMiddle = makeNode('context:5', 'context', 5, {
    content: [{ type: 'text', text: 'CONTEXT_APPROVAL_POLICY_CHANGED' }],
    source: { kind: 'user-approval' },
    provenance: { role: 'notice', label: 'Approval' },
    form: null,
  })
  const tool1 = makeNode('tool-call:6', 'tool-call', 6, { root: { name: 'read_file' } })
  const ctxBetweenTools = makeNode('context:7', 'context', 7, {
    content: [{ type: 'text', text: 'CONTEXT_SKILL_CATALOG_BETWEEN_TOOLS' }],
    source: { kind: 'skill-catalog' },
    provenance: { role: 'skill', label: 'Skills' },
    form: null,
  })
  // 第二个工具用非 read 的 bash：避免与上面的 read_file 触发新增的「连续 read 合并行」
  // 把两个座位都收进合并行，干扰本用例「非 context 工具座位原样挂载」的断言焦点。
  const tool2 = makeNode('tool-call:8', 'tool-call', 8, { root: { name: 'bash' } })
  const assistant = makeNode('assistant-step:9', 'assistant-step', 9, {
    step: 1,
    blocks: [{ type: 'text', text: 'ASSISTANT_REAL_REPLY_TEXT' }],
  })
  // 纯注入步骤（第 2 轮只有一个 context 节点）：过滤后不得留下该轮任何座位。
  const onlyCtxTurn2 = {
    ...makeNode('context:10', 'context', 10, {
      content: [{ type: 'text', text: 'CONTEXT_ONLY_TURN2' }],
      source: { kind: 'working-directory' },
      provenance: { role: 'notice', label: 'cwd' },
      form: null,
    }),
    location: { kind: 'turn', turn: { turn: 2, data: { get: () => undefined } } },
  }

  const allNodes = [userNode, ctxBefore, sysPrompt, compaction, ctxMiddle, tool1, ctxBetweenTools, tool2, assistant, onlyCtxTurn2]
  const map = new Map(allNodes.map(node => [node.key as string, node]))
  const nodeStore = {
    get: (key: string) => map.get(key),
    process: () => undefined,
  }
  return { rawOrder: allNodes.map(node => node.key as string), nodeStore, map }
}

function renderChatView() {
  const { rawOrder, nodeStore } = buildFixture()
  const renderers: Record<string, unknown> = {
    user: UserMessageNodeView,
    context: ContextMessageNodeView,
    'system-prompt': SystemPromptNodeView,
    compaction: CompactionNodeView,
  }
  const chatState = {
    order: rawOrder,
    nodes: nodeStore,
    navigation: { items: () => [] },
    timeline: { turnOrder: [1, 2], turns: new Map([[1, { status: 'closed', start: { time: 1 } }]]) },
  }
  const sessionState = {
    running: false,
    openState: 'open',
    openError: null,
    hasMore: false,
    loadingOlder: false,
    subagent: null,
    pendingSubmissions: [],
  }
  const useChat = (select: (s: unknown) => unknown): unknown => select(chatState)
  const useSession = (select: (s: unknown) => unknown): unknown => select(sessionState)
  const useSessions = (select: (s: unknown) => unknown): unknown => select({ byId: {} })
  const storeState = { selection: null, turnProcesses: [], densityPins: [] }
  const useStore = (select: (s: unknown) => unknown): unknown => select(storeState)
  const renderSlot = (_slot: string, owner: { node?: { kind: string } }, options?: { entryKey?: string }): ReactNode => {
    const key = options?.entryKey ?? owner?.node?.kind ?? ''
    const renderer = renderers[key]
    if (renderer !== undefined) return renderComponent(renderer, { ...owner, t })
    // 非本测试关注的节点（tool-call / assistant-step）用最小真实标记代替，验证座位挂载结果。
    return h('div', { 'data-test-stub-kind': key })
  }

  const props = {
    useChat,
    useSession,
    useSessions,
    useStore,
    useChatNode: (key: string) => nodeStore.get(key),
    useChatNodeProcess: () => undefined,
    useTranscriptView: (select: (mode: string) => unknown) => select('full'),
    useDensity: (select: (tier: string) => unknown) => select('full'),
    useProjection: () => undefined,
    actions: {
      pinDensity: () => {},
      clearDensityPins: () => {},
      setTurnProcessOpen: () => {},
    },
    renderSlot,
    sessionId: 'session-test',
    openFile: async () => {},
    openExternalLink: () => {},
    loadOlder: () => {},
    loadThrough: async () => {},
    loadImage: async () => null,
    openView: () => {},
    chatScroll: { read: () => null, save: () => {} },
    forkAt: async () => {},
    revertSteering: async () => {},
    fileMentions: undefined,
    retryLastTurn: async () => {},
    continuationAvailable: false,
    getAgentName: async () => 'Celer Agent',
    t,
  }
  const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    if (String(args[0]).includes('useLayoutEffect does nothing on the server')) return
    process.stderr.write(String(args[0]) + '\n')
  })
  const html = renderToStaticMarkup(h(ChatView as never, props as never))
  spy.mockRestore()
  return { html, rawOrder, nodeStore }
}

describe('isVisibleInChatStream / filterChatStreamOrder — 纯函数规则', () => {
  it('只隐藏 context 与 system-prompt，未来新增 context 注入来源无需改白名单', () => {
    expect([...HIDDEN_CHAT_NODE_KINDS].sort()).toEqual(['context', 'system-prompt'])
    expect(isVisibleInChatStream({ kind: 'context' })).toBe(false)
    expect(isVisibleInChatStream({ kind: 'system-prompt' })).toBe(false)
  })

  it('保留真实用户消息、插队、助手、工具、压缩卡、命令、过程组与子 Agent 卡', () => {
    for (const kind of [
      'user', 'steering', 'assistant-step', 'assistant', 'reasoning', 'tool-call',
      'compaction', 'manual-compaction', 'command', 'turn-process', 'turn-tail',
      'subagent-call', 'orchestrate-call',
    ]) {
      expect(isVisibleInChatStream({ kind }), `${kind} 应保留`).toBe(true)
    }
  })

  it('filterChatStreamOrder 从列表中剔除不可见节点', () => {
    const kinds: Record<string, string> = { a: 'context', b: 'user', c: 'system-prompt', d: 'compaction', e: 'context' }
    expect(filterChatStreamOrder(['a', 'b', 'c', 'd', 'e'], key => ({ kind: kinds[key]! }))).toEqual(['b', 'd'])
  })

  it('tool-run 分组跑在过滤后的可见列表上：隔着 context 的两个相邻工具合并成组', () => {
    const raw = ['t1', 'ctx', 't2']
    const visible = filterChatStreamOrder(raw, key => ({ kind: key === 'ctx' ? 'context' : 'tool-call' }))
    const isTool = (key: string): boolean => key.startsWith('t')
    const rawSegments = groupToolRuns(raw, isTool)
    const visibleSegments = groupToolRuns(visible, isTool)
    expect(rawSegments.map(s => s.type)).toEqual(['single', 'single', 'single'])
    expect(visibleSegments).toEqual([{ type: 'run', key: 'tool-run:t1', keys: ['t1', 't2'] }])
  })
})

describe('ChatView — 主信息流过滤渲染', () => {
  it('不渲染 context / system-prompt 行及其内容文本', () => {
    const { html } = renderChatView()
    expect(html).not.toContain('data-context-source')
    expect(html).not.toContain('data-context-injection-body')
    expect(html).not.toContain('data-system-prompt-body')
    expect(html).not.toContain('data-chat-flow-kind="context"')
    expect(html).not.toContain('data-chat-flow-kind="system-prompt"')
    expect(html).not.toContain('CONTEXT_INJECTION_AGENTS_MD_SECRET')
    expect(html).not.toContain('SYSTEM_PROMPT_SNAPSHOT_SECRET')
    expect(html).not.toContain('CONTEXT_ONLY_TURN2')
  })

  it('保留用户消息、压缩卡（含上下文来源的关联不受影响）与非 context 节点座位', () => {
    const { html } = renderChatView()
    expect(html).toContain('USER_REAL_MESSAGE_TEXT')
    expect(html).toContain('data-chat-flow-kind="user"')
    expect(html).toContain('data-chat-flow-kind="compaction"')
    expect(html).toContain('data-compaction-icon="context"')
    expect(html).toContain('data-compaction-disclosure')
    expect(html).toContain('data-chat-flow-kind="tool-call"')
    expect(html).toContain('data-chat-flow-kind="assistant-step"')
  })

  it('纯注入 turn（第 2 轮）不留下任何座位壳，原始 snapshot order / nodes 未被删改', () => {
    const { html, rawOrder, nodeStore } = renderChatView()
    expect(rawOrder).toHaveLength(10)
    expect(nodeStore.get('context:2')).toBeDefined()
    expect(nodeStore.get('system-prompt:3')).toBeDefined()
    expect(html).not.toContain('data-chat-anchor-key="context:')
    expect(html).not.toContain('data-chat-turn="2"')
  })
})
