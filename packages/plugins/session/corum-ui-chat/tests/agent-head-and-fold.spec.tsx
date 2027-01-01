// @vitest-environment jsdom
/**
 * Agent 头置顶不折叠、折叠组计数与实际可见成员一致、思考摘要非空 —— 契约测试。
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
    JsonBlock: ({ label }: { label?: string }) => h('pre', null, label ?? 'json'),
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

const { ReasoningRow, reasoningFirstLine, reasoningLatestLine } =
  await import('../src/client/chat/ReasoningRow.tsx')
const { AssistantMarkdown, AgentHeader } = await import('../src/client/chat/AssistantMarkdown.tsx')
const { AssistantNodeView } = await import('../src/client/chat/AssistantNodeView.tsx')
const { TurnProcessNodeView } = await import('../src/client/chat/TurnProcessNodeView.tsx')
const { ChatView } = await import('../src/client/chat/ChatView.tsx')
const { UserMessageNodeView } = await import('../src/client/chat/MessageItem.tsx')
const { buildStandardFolds } = await import('../src/client/chat/standard-fold-build.ts')
const { isRenderableStreamNode } = await import('../src/client/chat/stream-visibility.ts')
const { zh } = await import('../src/client/locale.ts')

const t = ((key: string, params?: Record<string, unknown>) => {
  const template = (zh as Record<string, string>)[key] ?? key
  return params === undefined
    ? template
    : Object.entries(params).reduce((acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)), template)
}) as never

function renderNode(component: unknown, props: Record<string, unknown>): string {
  const Comp = typeof component === 'function'
    ? component as (p: unknown) => ReactNode
    : (component as { type: (p: unknown) => ReactNode }).type
  const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    if (String(args[0]).includes('useLayoutEffect does nothing on the server')) return
  })
  try {
    return renderToStaticMarkup(h(Comp as never, props as never))
  } finally {
    spy.mockRestore()
  }
}

describe('ReasoningRow — 摘要跳过空行、带设计稿前缀、空白不渲染', () => {
  it('前导空行 + 缩进：摘要为「思考过程：第一段思考内容」', () => {
    const html = renderNode(ReasoningRow, { text: '\n\n  第一段思考内容\n第二段', running: false, t })
    expect(html).toContain('思考过程：第一段思考内容')
    expect(html).not.toContain('第二段</span>')
    expect(reasoningFirstLine('思考过程：已有前缀')).toBe('思考过程：已有前缀')
  })

  it('运行态取最后一条非空行，带「思考中 · 」前缀', () => {
    const html = renderNode(ReasoningRow, { text: '第一行\n最新一行\n\n  \n', running: true, t })
    expect(html).toContain('思考中 · 最新一行')
    expect(reasoningLatestLine('a\n\n')).toBe('a')
  })

  it('纯空白文本直接返回 null（不渲染空思考行）', () => {
    expect(renderNode(ReasoningRow, { text: ' \n\n  ', running: false, t })).toBe('')
  })

  it('思考正文始终默认收起（aria-expanded="false"，不渲染正文），不随外部展开参数变化', () => {
    const html = renderNode(ReasoningRow, { text: '思考正文完整内容', running: false, t })
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('思考过程：思考正文完整内容</span></button>')
    expect(html).not.toContain('aria-expanded="true"')
    // 正文不在 DOM 中（按钮后紧跟根 div 闭合标签，没有正文 div）
    expect(html).toContain('</button></div>')
    expect(html).not.toContain('</button><div')
  })

  it('只有用户亲手点击思考行按钮才展开/收起思考正文', async () => {
    const { createRoot } = await import('react-dom/client')
    const { act } = await import('react')
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(h(ReasoningRow as never, { text: '思考正文完整内容\n第二行细节', running: false, t }))
      })
      const button = container.querySelector('button[data-disclosure-row]') as HTMLButtonElement
      expect(button).not.toBeNull()
      expect(button.getAttribute('aria-expanded')).toBe('false')
      expect(button.textContent).toContain('思考过程：思考正文完整内容')
      // 正文尚未挂载（thinkBody div 不存在）
      expect(button.parentElement!.querySelectorAll('div')).toHaveLength(0)

      await act(async () => { button.click() })
      expect(button.getAttribute('aria-expanded')).toBe('true')
      expect(button.parentElement!.querySelectorAll('div')).toHaveLength(1)
      expect(button.parentElement!.textContent).toContain('第二行细节')

      // 重渲染（例如过程组状态变化）不改动用户手动展开的状态，也不自动撑开已收起的思考
      await act(async () => {
        root.render(h(ReasoningRow as never, { text: '思考正文完整内容\n第二行细节', running: false, t }))
      })
      expect(button.getAttribute('aria-expanded')).toBe('true')

      await act(async () => { button.click() })
      expect(button.getAttribute('aria-expanded')).toBe('false')
      expect(button.parentElement!.querySelectorAll('div')).toHaveLength(0)
    } finally {
      await act(async () => { root.unmount() })
      container.remove()
    }
  })

  it('AssistantMarkdown 跳过空白 reasoning / text 块', () => {
    const html = renderNode(AssistantMarkdown, {
      blocks: [
        { kind: 'reasoning', text: '   ' },
        { kind: 'reasoning', text: '真正思考' },
        { kind: 'tool-call', callId: 'c1', name: 'read', argsRaw: '{}' },
      ],
      streaming: false,
      renderMessageImages: () => null,
      t,
    })
    expect(html).toContain('思考过程：真正思考')
    expect(html).not.toContain('data-agent-turn-head')
  })
})

describe('TurnProcessNodeView — 0 可见折叠不渲染；有 effectiveFold 用真实计数', () => {
  const data = {
    turn: 1, controlAnchorSeq: 1, processStartSeq: 1, answerAnchorSeq: 40, answerStep: 3,
    inlineReasoning: false, messageCount: 6, toolCallCount: 12, subagentCount: 0,
    reasoningCount: 6, readCount: 4, editCount: 2, runCount: 3, failedCount: 0,
  }

  it('effectiveFold.foldedCount === 0 时不渲染组行', () => {
    const html = renderNode(TurnProcessNodeView, {
      node: { kind: 'turn-process', data },
      turnProcess: { foldable: true, open: false, setOpen: () => {}, spec: {}, effectiveFold: { foldedCount: 0, parts: [] } },
      t,
    })
    expect(html).toBe('')
  })

  it('effectiveFold 用真实可见成员数（忽略整轮预聚合的 12 工具 / 6 思考）', () => {
    const html = renderNode(TurnProcessNodeView, {
      node: { kind: 'turn-process', data },
      turnProcess: {
        foldable: true, open: false, setOpen: () => {}, spec: {},
        effectiveFold: { foldedCount: 3, parts: [{ part: 'read', count: 2 }, { part: 'thinking', count: 1 }] },
      },
      t,
    })
    expect(html).toContain('3 个步骤已折叠')
    expect(html).toContain('思考 1 步')
    expect(html).toContain('读文件 2 步')
    expect(html).not.toContain('12 个步骤')
  })
})

function turnLocation(turn: number, closed = true) {
  return { kind: 'turn', turn: { turn, status: closed ? 'closed' : 'open', data: { get: () => undefined } } }
}

function makeSpec(overrides: Record<string, unknown> = {}) {
  return {
    turn: 1, controlAnchorSeq: 2, processStartSeq: 2, answerAnchorSeq: 30, answerStep: 4,
    inlineReasoning: false, messageCount: 2, toolCallCount: 2, subagentCount: 0,
    reasoningCount: 1, readCount: 2, editCount: 0, runCount: 0, failedCount: 0,
    ...overrides,
  }
}

function makeNode(key: string, kind: string, seq: number, data: Record<string, unknown>, turn = 1, status?: 'visible' | 'hidden') {
  return {
    key, kind, anchorSeq: seq, location: turnLocation(turn),
    visibility: status ?? 'visible', data: { time: 1_700_000_000_000 + seq * 60_000, ...data },
  }
}

describe('ChatView 集成 — Agent 头每轮 1 个置顶不折叠 + 折叠计数一致 + 展开可见', () => {
  function setup(opts: {
    nodes: ReturnType<typeof makeNode>[]
    spec?: Record<string, unknown>
    turn?: number
    density?: 'compact' | 'standard' | 'full'
    open?: boolean
  }) {
    const spec = opts.spec ?? makeSpec()
    const presentation = {
      turn: spec.turn, spec, turnClosed: true, hasExternalProcess: true, compactAnswer: true,
    }
    const map = new Map(opts.nodes.map(n => [n.key, n]))
    const nodeStore = {
      get: (key: string) => map.get(key),
      process: (key: string) => map.get(key)?.kind === 'turn-process' ? presentation : undefined,
    }
    const processPresentation = (key: string) => {
      const node = map.get(key)
      if (node === undefined) return undefined
      const loc = node.location as { turn: { turn: number } }
      return loc.turn.turn === spec.turn ? presentation : undefined
    }
    const turnProcesses = opts.open ? [{ turn: spec.turn, controlAnchorSeq: spec.controlAnchorSeq }] : []
    const storeState = { selection: null, turnProcesses, densityPins: [] }
    const chatState = {
      order: opts.nodes.map(n => n.key),
      nodes: nodeStore,
      navigation: { items: () => [] },
      timeline: { turnOrder: [spec.turn], turns: new Map([[spec.turn, { status: 'closed', start: { time: 1 } }]]) },
    }
    const sessionState = {
      running: false, openState: 'open', openError: null, hasMore: false, loadingOlder: false,
      subagent: null, pendingSubmissions: [],
    }
    const renderers: Record<string, unknown> = {
      user: UserMessageNodeView,
      'assistant-step': AssistantNodeView,
      'turn-process': TurnProcessNodeView,
    }
    const renderSlot = (_slot: string, owner: { node?: { kind: string } }, options?: { entryKey?: string }): ReactNode => {
      const key = options?.entryKey ?? owner?.node?.kind ?? ''
      if (key === 'tool-call') {
        return h('div', { 'data-tool-card': (owner as unknown as { node: { data: { root: { name: string } } } }).node.data.root.name })
      }
      const renderer = renderers[key]
      if (renderer === undefined) return null
      const Comp = (renderer as { type?: unknown }).type ?? renderer
      return h(Comp as never, { ...owner, useTurnData: () => undefined, t } as never)
    }
    const props = {
      useChat: (select: (s: unknown) => unknown) => select(chatState),
      useSession: (select: (s: unknown) => unknown) => select(sessionState),
      useSessions: (select: (s: unknown) => unknown) => select({ byId: {} }),
      useStore: (select: (s: unknown) => unknown) => select(storeState),
      useChatNode: (key: string) => nodeStore.get(key),
      useChatNodeProcess: (key: string) => processPresentation(key),
      useTranscriptView: (select: (mode: string) => unknown) => select('full'),
      useDensity: (select: (tier: string) => unknown) => select(opts.density ?? 'compact'),
      useProjection: () => undefined,
      actions: { pinDensity: () => {}, clearDensityPins: () => {}, setTurnProcessOpen: () => {} },
      renderSlot,
      sessionId: 's-test',
      openFile: async () => {}, openExternalLink: () => {}, loadOlder: () => {},
      loadThrough: async () => {}, loadImage: async () => null, openView: () => {},
      chatScroll: { read: () => null, save: () => {} }, forkAt: async () => {},
      revertSteering: async () => {}, fileMentions: undefined, retryLastTurn: async () => {},
      continuationAvailable: false, getAgentName: async () => 'Celer Agent', t,
    }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const html = renderToStaticMarkup(h(ChatView as never, props as never))
    spy.mockRestore()
    return html
  }

  it('Agent 头每轮仅 1 个（step 1 为纯 tool-call 或思考、step 3 为答案时均只有 1 个），且排在折叠组之前', () => {
    const nodes = [
      makeNode('u1', 'user', 1, { content: [{ type: 'text', text: '问题' }], source: { kind: 'user' } }),
      makeNode('tp', 'turn-process', 2, makeSpec({ controlAnchorSeq: 2, processStartSeq: 2 })),
      // step 1 纯 tool-call（空壳座位，不渲染）
      makeNode('s1', 'assistant-step', 3, { step: 1, status: 'settled', blocks: [{ kind: 'tool-call', callId: 'c0', name: 'read', argsRaw: '{}' }] }),
      // step 2 思考（会被折叠组隐藏）
      makeNode('s2', 'assistant-step', 10, { step: 2, status: 'settled', blocks: [{ kind: 'reasoning', text: '\n\n先读索引再收口' }] }),
      makeNode('t1', 'tool-call', 12, { root: { phase: 'start', callId: 'c1', name: 'read', argsRaw: '{}' } }),
      // step 4 最终答案 + 内联思考
      makeNode('s4', 'assistant-step', 30, {
        step: 4, status: 'settled',
        blocks: [{ kind: 'reasoning', text: '最后核对一遍' }, { kind: 'text', text: '最终答案正文' }],
      }, 1),
    ]
    nodes[1]!.data = makeSpec({ controlAnchorSeq: 3, processStartSeq: 3, inlineReasoning: true })
    const html = setup({ nodes, spec: nodes[1]!.data as Record<string, unknown>, density: 'compact' })
    const heads = html.match(/data-agent-turn-head="true"/g) ?? []
    expect(heads).toHaveLength(1)
    expect(html).toContain('Celer Agent')
    expect(html).not.toContain('data-chat-anchor-key="s1"')
    // Agent 头在折叠组按钮之前
    const headIdx = html.indexOf('data-agent-turn-head="true"')
    const tpIdx = html.indexOf('data-turn-process="1"')
    expect(headIdx).toBeGreaterThan(-1)
    expect(tpIdx).toBeGreaterThan(-1)
    expect(headIdx).toBeLessThan(tpIdx)
    // Agent 头自身不在任何 data-turn-process-hidden 容器内
    const headWrapperStart = html.lastIndexOf('<div', html.lastIndexOf('<div', headIdx - 1))
    expect(html.slice(headWrapperStart, tpIdx)).not.toContain('data-turn-process-hidden')

    // 组行计数：窗口内真实可见成员 = s2（思考 1）+ t1（工具 read 1）+ 内联思考（思考 1）= 3 步
    expect(html).toContain('3 个步骤已折叠')
    expect(html).not.toContain('思考过程：先读索引再收口</span></button><div')

    // 展开组后：思考摘要行可见但正文默认收起（aria-expanded="false"），s2 与 t1 均不再 hidden
    const openHtml = setup({ nodes, spec: nodes[1]!.data as Record<string, unknown>, density: 'compact', open: true })
    expect(openHtml).toContain('data-agent-turn-head="true"')
    expect(openHtml).toContain('思考过程：先读索引再收口</span></button>')
    // 组行自身 aria-expanded="true"，但所有思考行（data-disclosure-row）均为 aria-expanded="false"
    const thinkButtons = openHtml.match(/<button[^>]*data-disclosure-row[^>]*>/g) ?? []
    expect(thinkButtons.length).toBeGreaterThan(0)
    for (const btn of thinkButtons) expect(btn).toContain('aria-expanded="false"')
    expect(openHtml).toContain('data-tool-card="read"')
  })

  it('窗口内只剩 context 或纯 tool-call 空壳 step 时 foldable=false，不渲染折叠组也不隐藏任何节点', () => {
    const nodes = [
      makeNode('u1', 'user', 1, { content: [{ type: 'text', text: '问题' }], source: { kind: 'user' } }),
      makeNode('tp', 'turn-process', 2, makeSpec({ controlAnchorSeq: 2, processStartSeq: 2, messageCount: 1, reasoningCount: 1 })),
      makeNode('ctx', 'context', 5, { content: [{ type: 'text', text: 'INJECTED_CTX' }] }),
      makeNode('s1', 'assistant-step', 6, { step: 1, status: 'settled', blocks: [{ kind: 'tool-call', callId: 'c1', name: 'read', argsRaw: '{}' }] }),
      // 独立工具行存在（锚点在窗口内，会被 processMember 匹配，但它本身在 standard 下 keep？compact 下会折它）
      makeNode('s4', 'assistant-step', 30, { step: 4, status: 'settled', blocks: [{ kind: 'text', text: '结论' }] }),
    ]
    const spec = makeSpec({ controlAnchorSeq: 2, processStartSeq: 4, messageCount: 0, toolCallCount: 0, reasoningCount: 1 })
    // 让纯 tool-call 空壳 step 也在窗口内，但没有任何其它可见工具行
    const spec2 = { ...spec, processStartSeq: 5 }
    const nodes2 = nodes.map(n => n.key === 'tp' ? { ...n, data: spec2 } : n)
    const html = setup({ nodes: nodes2, spec: spec2, density: 'compact' })
    expect(html).not.toContain('data-turn-process="1"')
    expect(html).not.toContain('个步骤已折叠')
    expect(html).toContain('结论')
    expect(html).not.toContain('INJECTED_CTX')
  })

  it('buildStandardFolds / isRenderableStreamNode 不计入 context 与纯 tool-call 空壳 step', () => {
    const ctx = makeNode('ctx', 'context', 5, { content: [{ type: 'text', text: 'x' }] })
    const shell = makeNode('shell', 'assistant-step', 6, {
      step: 1, status: 'settled', blocks: [{ kind: 'tool-call', callId: 'c1', name: 'read', argsRaw: '{}' }],
    })
    const r1 = makeNode('r1', 'tool-call', 7, { root: { name: 'read' } })
    const r2 = makeNode('r2', 'tool-call', 8, { root: { name: 'read' } })
    const r3 = makeNode('r3', 'tool-call', 9, { root: { name: 'read' } })
    const think = makeNode('think', 'assistant-step', 10, { step: 2, status: 'settled', blocks: [{ kind: 'reasoning', text: '想' }] })
    const tp = makeNode('tp', 'turn-process', 2, makeSpec())
    const all = [ctx, shell, r1, r2, r3, think, tp]
    const spec = makeSpec()
    const nodeStore = { get: (k: string) => all.find(n => n.key === k), process: () => ({ spec }) } as never
    expect(isRenderableStreamNode(ctx as never)).toBe(false)
    expect(isRenderableStreamNode(shell as never)).toBe(false)
    expect(isRenderableStreamNode(think as never)).toBe(true)
    const folds = buildStandardFolds(all.map(n => n.key), nodeStore)
    const fold = folds.get(1)
    // 3 个 read 折掉中间 1 个 + 1 个思考 = 2；ctx 与 shell 完全不计入
    expect(fold?.foldedCount).toBe(2)
    expect(fold?.parts).toEqual([{ part: 'thinking', count: 1 }, { part: 'read', count: 1 }])
  })
})
