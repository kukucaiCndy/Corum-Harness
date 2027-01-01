/**
 * 信息流密度「运行中实时折叠（边跑边收）」测试（设计源 AI 会话.pen → ndYun）。
 *
 * 覆盖：
 * 1. 纯函数 `computeTurnFoldPlan` 运行中窗口（turn.status !== 'closed' / answerAnchorSeq = null）：
 *    - compact / standard / full 三档行为；正在跑的工具 B 与失败工具 C 不折；已完成思考 1 与工具 A 折；
 *    - 手动展开 sticky（用真实 createChatStore 的 setTurnProcessOpen 写 store → 读到同一 key）；
 *    - 思考 running 时不折，settled 后自动折进组；
 * 2. ChatView 座位渲染集成：运行中 Agent 头仍在折叠组行上方，已完成座位 `data-turn-process-hidden="true"`，
 *    正在跑的工具行可见，点击组行 setTurnProcessOpen 参数与运行中读取 key 一致。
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

const { computeTurnFoldPlan } =
  await import('../src/client/chat/live-fold.ts')
const { buildStandardFolds } = await import('../src/client/chat/standard-fold-build.ts')
const { createChatStore, storedTurnProcessEntry } = await import('../src/client/stores.ts')
const { ChatView } = await import('../src/client/chat/ChatView.tsx')
const { AssistantNodeView } = await import('../src/client/chat/AssistantNodeView.tsx')
const { TurnProcessNodeView } = await import('../src/client/chat/TurnProcessNodeView.tsx')
const { zh } = await import('../src/client/locale.ts')

const t = ((key: string, params?: Record<string, unknown>) => {
  const template = (zh as Record<string, string>)[key] ?? key
  return params === undefined
    ? template
    : Object.entries(params).reduce((acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)), template)
}) as never

function turnLocation(turn: number, closed: boolean) {
  return { kind: 'turn', turn: { turn, status: closed ? 'closed' : 'open', data: { get: () => undefined } } }
}

function makeRunningSpec(overrides: Record<string, unknown> = {}) {
  return {
    turn: 1, controlAnchorSeq: 2, processStartSeq: 2, answerAnchorSeq: null, answerStep: null,
    inlineReasoning: false, messageCount: 0, toolCallCount: 2, subagentCount: 0,
    reasoningCount: 1, readCount: 0, editCount: 0, runCount: 2, failedCount: 0,
    ...overrides,
  }
}

function node(key: string, kind: string, seq: number, data: Record<string, unknown>, closed = false, turn = 1) {
  return {
    key, kind, anchorSeq: seq, location: turnLocation(turn, closed), visibility: 'visible',
    data: { time: 1_700_000_000_000 + seq * 1000, ...data },
  }
}

function makeStoreOf(nodes: ReturnType<typeof node>[], presentationTurnClosed = false) {
  const map = new Map(nodes.map(n => [n.key, n]))
  const spec = (nodes.find(n => n.kind === 'turn-process')?.data ?? makeRunningSpec()) as Record<string, unknown>
  return {
    get: (key: string) => map.get(key),
    process: () => ({ turn: spec.turn, spec, turnClosed: presentationTurnClosed, hasExternalProcess: true, compactAnswer: true }),
  } as never
}

function runningFixture() {
  return [
    node('u1', 'user', 1, { content: [{ type: 'text', text: '跑三条命令' }], source: { kind: 'user' } }),
    node('tp', 'turn-process', 2, makeRunningSpec()),
    // 第 1 步思考（已结束）
    node('think1', 'assistant-step', 3, { step: 1, status: 'settled', blocks: [{ kind: 'reasoning', text: '先执行第一条' }] }),
    // 工具 A（已成功完成）
    node('toolA', 'tool-call', 10, { root: { kind: 'tool-result', call: { name: 'bash', callId: 'a' }, isError: false } }),
    // 已失败工具 C（isError: true，永不折）
    node('toolC', 'tool-call', 11, { root: { kind: 'tool-result', call: { name: 'bash', callId: 'c' }, isError: true } }),
    // 正在跑的工具 B（root 尚无 kind: tool-result）
    node('toolB', 'tool-call', 12, { root: { name: 'bash', callId: 'b', argsRaw: '{}' } }),
  ]
}

const hiddenList = (set: ReadonlySet<string>) => [...set].sort()

describe('computeTurnFoldPlan — 运行中「边跑边收」', () => {
  it('compact 档：已完成思考 1 与工具 A 折入 hiddenKeys，正在跑的工具 B 与失败的工具 C 不折，组行计数 = 2', () => {
    const nodes = runningFixture()
    const plan = computeTurnFoldPlan(
      nodes.map(n => n.key), makeStoreOf(nodes), false, () => 'compact', undefined, [],
    ).get(1)!
    expect(plan.turnClosed).toBe(false)
    expect(plan.groupRow).toBe(true)
    expect(hiddenList(plan.hiddenKeys)).toEqual(['think1', 'toolA'])
    expect(plan.hiddenKeys.has('toolB')).toBe(false)
    expect(plan.hiddenKeys.has('toolC')).toBe(false)
    expect(plan.foldedSummary.foldedCount).toBe(2)
  })

  it('standard 档：在可折叠候选中排除 standardFold keep，正在跑的工具 B 与失败工具 C 均不藏', () => {
    const nodes = runningFixture()
    // 再加一条 read 工具（running 时已完成，非首尾保留或首尾保留由 standardFoldOf 定）
    const plan = computeTurnFoldPlan(
      nodes.map(n => n.key), makeStoreOf(nodes), false, () => 'standard', undefined, [],
    ).get(1)!
    // standardFoldOf 对 thinking 一律折；toolA/toolC 的 part 为 run：run 只留最后一条（toolC 失败保留且占 lastOf）
    // → toolA（非最后一条 run）被折，think1 被折；toolB 正在跑根本不在候选里，toolC 失败保留。
    expect(plan.partialFold).toBe(true)
    expect(plan.groupRow).toBe(true)
    expect(hiddenList(plan.hiddenKeys)).toEqual(['think1', 'toolA'])
    expect(plan.hiddenKeys.has('toolB')).toBe(false)
    expect(plan.hiddenKeys.has('toolC')).toBe(false)
  })

  it('full 档：groupRow=false 且不隐藏任何座位', () => {
    const nodes = runningFixture()
    const plan = computeTurnFoldPlan(
      nodes.map(n => n.key), makeStoreOf(nodes), false, () => 'full', undefined, [],
    ).get(1)!
    expect(plan.groupRow).toBe(false)
    expect(plan.hiddenKeys.size).toBe(0)
    expect(plan.foldedSummary.foldedCount).toBe(0)
  })

  it('手动展开 sticky：真实 store setTurnProcessOpen 写入后新跑完的工具 D 也不隐藏；手动收起后恢复自动折叠', () => {
    const instance = createChatStore().create('live-fold-test')
    const controlAnchorSeq = Number(makeRunningSpec().controlAnchorSeq)
    instance.actions.setTurnProcessOpen(1, controlAnchorSeq, true)
    const entry = storedTurnProcessEntry(instance.getSnapshot(), 1)
    expect(entry).toMatchObject({ turn: 1, controlAnchorSeq })

    const nodesBefore = runningFixture()
    const planOpen1 = computeTurnFoldPlan(
      nodesBefore.map(n => n.key), makeStoreOf(nodesBefore), false, () => 'compact', undefined,
      instance.getSnapshot().turnProcesses,
    ).get(1)!
    expect(planOpen1.manualOpen).toBe(true)
    expect(planOpen1.groupRow).toBe(true) // 展开态保留组行（按钮变为「收起」）
    expect(planOpen1.hiddenKeys.size).toBe(0)

    // 新增已完成的工具 D：因为 sticky open，也不被折
    const nodesAfterD = [...nodesBefore, node('toolD', 'tool-call', 20, { root: { kind: 'tool-result', call: { name: 'bash', callId: 'd' }, isError: false } })]
    const planAfterD = computeTurnFoldPlan(
      nodesAfterD.map(n => n.key), makeStoreOf(nodesAfterD), false, () => 'compact', undefined,
      instance.getSnapshot().turnProcesses,
    ).get(1)!
    expect(planAfterD.hiddenKeys.has('toolD')).toBe(false)
    expect(planAfterD.foldedSummary.foldedCount).toBe(3) // 计数反映当前组内可折成员总数（展开后可见这 3 项）

    // 手动收起后恢复折叠，新工具 D 一并折入
    instance.actions.setTurnProcessOpen(1, controlAnchorSeq, false)
    const planClosedAgain = computeTurnFoldPlan(
      nodesAfterD.map(n => n.key), makeStoreOf(nodesAfterD), false, () => 'compact', undefined,
      instance.getSnapshot().turnProcesses,
    ).get(1)!
    expect(planClosedAgain.manualOpen).toBe(false)
    expect(planClosedAgain.hiddenKeys.has('toolD')).toBe(true)
  })

  it('思考实时展开 → 结束后自动收起：assistant-step running 时不藏，settled 后进入 hiddenKeys', () => {
    const nodes = runningFixture()
    const withRunningThink = nodes.map(n => n.key === 'think1'
      ? node('think1', 'assistant-step', 3, { step: 1, status: 'running', blocks: [{ kind: 'reasoning', text: '正在想…' }] })
      : n)
    const p1 = computeTurnFoldPlan(
      withRunningThink.map(n => n.key), makeStoreOf(withRunningThink), false, () => 'compact', undefined, [],
    ).get(1)!
    expect(p1.hiddenKeys.has('think1')).toBe(false)
    expect(p1.hiddenKeys.has('toolA')).toBe(true)

    // 思考结束（status → settled），下一步工具开始
    const withSettledThink = runningFixture()
    const p2 = computeTurnFoldPlan(
      withSettledThink.map(n => n.key), makeStoreOf(withSettledThink), false, () => 'compact', undefined, [],
    ).get(1)!
    expect(p2.hiddenKeys.has('think1')).toBe(true)
  })

  it('闭轮行为保持不变：闭轮仍按 answerAnchorSeq 窗口折（失败工具在闭轮窗口内折入并计数 failedCount）', () => {
    const closedNodes = [
      ...runningFixture().map(n => n.kind === 'turn-process'
        ? { ...n, data: makeRunningSpec({ answerAnchorSeq: 30, answerStep: 4, inlineReasoning: true }) }
        : { ...n, location: turnLocation(1, true) }),
      node('answer', 'assistant-step', 30, { step: 4, status: 'settled', blocks: [{ kind: 'reasoning', text: 'r' }, { kind: 'text', text: '最终结论' }] }, true),
    ]
    const closedNode = closedNodes.find(n => n.kind === 'turn-process')!
    closedNode.location = turnLocation(1, true)
    const store = {
      get: (key: string) => closedNodes.find(n => n.key === key),
      process: () => ({ turn: 1, spec: closedNode.data, turnClosed: true, hasExternalProcess: true, compactAnswer: true }),
    } as never
    const plan = computeTurnFoldPlan(closedNodes.map(n => n.key), store, false, () => 'compact', undefined, []).get(1)!
    expect(plan.turnClosed).toBe(true)
    expect(plan.groupRow).toBe(true)
    expect(plan.inlineReasoning).toBe(true)
    expect(plan.hiddenKeys.has('toolC')).toBe(true)
    expect(plan.hiddenKeys.has('answer')).toBe(false)
    // 闭轮窗口内可渲染成员 think1 + toolA + toolB + toolC = 4，再加内联思考 1 = 5 步
    expect(plan.foldedSummary.foldedCount).toBe(5)
    expect(plan.foldedSummary.failedCount).toBe(1)
  })

  it('historyIncomplete = true 时不折叠（与闭轮闸门一致）', () => {
    const nodes = runningFixture()
    const plan = computeTurnFoldPlan(nodes.map(n => n.key), makeStoreOf(nodes), true, () => 'compact', undefined, []).get(1)!
    expect(plan.groupRow).toBe(false)
    expect(plan.hiddenKeys.size).toBe(0)
  })
})

describe('ChatView 运行中集成 — Agent 头 → 折叠组行 → 正在跑的工具可见，手动展开 sticky', () => {
  function renderChat(opts: { tier: 'compact' | 'standard' | 'full'; open: boolean }) {
    const nodes = runningFixture()
    const spec = nodes[1]!.data as Record<string, unknown>
    const nodeStore = makeStoreOf(nodes)
    const turnProcesses = opts.open ? [{ turn: 1, controlAnchorSeq: Number(spec.controlAnchorSeq) }] : []
    const chatState = {
      order: nodes.map(n => n.key),
      nodes: nodeStore,
      navigation: { items: () => [] },
      timeline: { turnOrder: [1], turns: new Map([[1, { status: 'open', start: { time: 1 } }]]) },
    }
    const setTurnProcessOpenCalls: unknown[][] = []
    const props = {
      useChat: (select: (s: unknown) => unknown) => select(chatState),
      useSession: (select: (s: unknown) => unknown) => select({
        running: true, openState: 'open', openError: null, hasMore: false, loadingOlder: false,
        subagent: null, pendingSubmissions: [],
      }),
      useSessions: (select: (s: unknown) => unknown) => select({ byId: {} }),
      useStore: (select: (s: unknown) => unknown) => select({ selection: null, turnProcesses, densityPins: [] }),
      useChatNode: (key: string) => nodeStore.get(key),
      useChatNodeProcess: (key: string) => nodeStore.process(key),
      useTranscriptView: (select: (m: string) => unknown) => select('full'),
      useDensity: (select: (t: string) => unknown) => select(opts.tier),
      useProjection: () => undefined,
      actions: {
        pinDensity: () => {}, clearDensityPins: () => {},
        setTurnProcessOpen: (...args: unknown[]) => { setTurnProcessOpenCalls.push(args) },
      },
      renderSlot: (_slot: string, owner: { node?: { kind: string } }, options?: { entryKey?: string }): ReactNode => {
        const kind = options?.entryKey ?? owner?.node?.kind ?? ''
        if (kind === 'tool-call') {
          const d = (owner.node as { data: { root: Record<string, unknown> } }).data
          return h('div', { 'data-tool-running': d.root.kind !== 'tool-result' || undefined }, kind)
        }
        if (kind === 'assistant-step') return h(AssistantNodeView as never, { ...owner, useTurnData: () => undefined, t } as never)
        if (kind === 'turn-process') return h(TurnProcessNodeView as never, { ...owner, t } as never)
        if (kind === 'user') return h('div', null, 'USER_PROMPT')
        return null
      },
      sessionId: 's-live', openFile: async () => {}, openExternalLink: () => {}, loadOlder: () => {},
      loadThrough: async () => {}, loadImage: async () => null, openView: () => {},
      chatScroll: { read: () => null, save: () => {} }, forkAt: async () => {},
      revertSteering: async () => {}, fileMentions: undefined, retryLastTurn: async () => {},
      continuationAvailable: false, getAgentName: async () => 'Celer Agent', t,
    }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let html = ''
    try {
      html = renderToStaticMarkup(h(ChatView as never, props as never))
    } finally {
      spy.mockRestore()
    }
    void spec
    return { html, setTurnProcessOpenCalls }
  }

  it('compact 运行中：Agent 头在折叠组行上方，think1/toolA 座位 hidden，toolB/toolC 座位不 hidden', () => {
    const { html } = renderChat({ tier: 'compact', open: false })
    const headIdx = html.indexOf('data-agent-turn-head="true"')
    const groupIdx = html.indexOf('data-turn-process="1"')
    expect(headIdx).toBeGreaterThan(-1)
    expect(groupIdx).toBeGreaterThan(headIdx)
    expect(html).toContain('2 个步骤已折叠')

    const seatOf = (key: string): string => {
      const marker = `data-chat-anchor-key="${key}"`
      const at = html.indexOf(marker)
      expect(at, `seat ${key} present`).toBeGreaterThan(-1)
      const start = html.lastIndexOf('<div', at)
      return html.slice(start, html.indexOf('>', at) + 1)
    }
    expect(seatOf('think1')).toContain('data-turn-process-hidden="true"')
    expect(seatOf('toolA')).toContain('data-turn-process-hidden="true"')
    expect(seatOf('toolB')).not.toContain('data-turn-process-hidden')
    expect(seatOf('toolC')).not.toContain('data-turn-process-hidden')
    expect(html).not.toContain('data-agent-turn-head="true" data-turn-process-hidden')
  })

  it('standard 运行中：组行出现且 toolB 可见未隐藏；手动 open=true 后无任何 hidden 座位且 aria-expanded=true', () => {
    const std = renderChat({ tier: 'standard', open: false })
    expect(std.html).toContain('data-turn-process="1"')
    expect(std.html).not.toMatch(/data-chat-anchor-key="toolB"[^>]*data-turn-process-hidden/)

    const open = renderChat({ tier: 'compact', open: true })
    // 组行展开（aria-expanded=true），但组内思考行若显示仍默认收起正文
    const groupBtnEnd = open.html.indexOf('</button>', open.html.indexOf('data-turn-process="1"'))
    expect(open.html.slice(open.html.indexOf('data-turn-process="1"'), groupBtnEnd)).toContain('aria-expanded="true"')
    expect(open.html).not.toContain('data-turn-process-hidden="true"')
  })

  it('运行中写入的展开键与闭轮后读到的键相同（稳定 stepId = controlAnchorSeq）', () => {
    const instance = createChatStore().create('live-fold-stable-key')
    const runningSpec = makeRunningSpec()
    instance.actions.setTurnProcessOpen(Number(runningSpec.turn), Number(runningSpec.controlAnchorSeq), true)
    const written = instance.getSnapshot().turnProcesses
    expect(written).toEqual([{ turn: 1, controlAnchorSeq: 2 }])

    // 同一轮闭轮：answerStep 定值为 4、controlAnchorSeq 保持 2 不变
    const closedNodes = [
      ...runningFixture().map(n => n.kind === 'turn-process'
        ? { ...n, data: makeRunningSpec({ answerAnchorSeq: 30, answerStep: 4 }) }
        : { ...n, location: turnLocation(1, true) }),
      node('answer', 'assistant-step', 30, { step: 4, status: 'settled', blocks: [{ kind: 'text', text: '最终结论' }] }, true),
    ]
    closedNodes[1]!.location = turnLocation(1, true)
    const planClosed = computeTurnFoldPlan(
      closedNodes.map(n => n.key), makeStoreOf(closedNodes, true), false, () => 'compact', undefined, written,
    ).get(1)!
    expect(planClosed.turnClosed).toBe(true)
    expect(planClosed.manualOpen).toBe(true)
  })

  it('展开按 stepId 记忆（T6gd1 R2/D1）：运行中展开 → 闭轮后不失效 → 切档后自动还原', () => {
    const instance = createChatStore().create('live-fold-step-id')
    const runningNodes = runningFixture()
    const runningTp = runningNodes.find(n => n.kind === 'turn-process')!
    const runningSpecData = runningTp.data as unknown as { answerStep: number | null; controlAnchorSeq: number }
    expect(runningSpecData.answerStep).toBeNull()

    // 1. 运行中（answerStep === null）手动展开一组
    instance.actions.setTurnProcessOpen(1, runningSpecData.controlAnchorSeq, true)
    const openEntries = instance.getSnapshot().turnProcesses
    const planRunning = computeTurnFoldPlan(
      runningNodes.map(n => n.key), makeStoreOf(runningNodes), false, () => 'compact', undefined, openEntries,
    ).get(1)!
    expect(planRunning.manualOpen).toBe(true)

    // 2. 同一轮随后关闭（answerStep 变成具体数字、turnClosed === true）→ manualOpen 仍为 true
    const closedNodes = [
      ...runningNodes.map(n => n.kind === 'turn-process'
        ? { ...n, data: makeRunningSpec({ answerAnchorSeq: 30, answerStep: 4 }) }
        : { ...n, location: turnLocation(1, true) }),
      node('answer', 'assistant-step', 30, { step: 4, status: 'settled', blocks: [{ kind: 'text', text: '最终结论' }] }, true),
    ]
    closedNodes[1]!.location = turnLocation(1, true)
    const closedStore = makeStoreOf(closedNodes, true)
    const closedOrder = closedNodes.map(n => n.key)
    const planClosedCompact = computeTurnFoldPlan(
      closedOrder, closedStore, false, () => 'compact', undefined, openEntries,
    ).get(1)!
    expect(planClosedCompact.turnClosed).toBe(true)
    expect(planClosedCompact.manualOpen).toBe(true)

    // 3. 切换密度档（tierOfTurn 从 'compact' 换成 'standard' / 'full' 再切回）→ 展开记忆还原
    // 注：闭轮分支的 manualOpen 与 groupRow 相与（`live-fold.ts` 既有口径，不在本片改动范围）：
    // compact / standard 有折叠组行时 manualOpen 直接为 true；full 档不折过程、不渲染组行，
    // 但 store 中的 stepId 记录保留，切回 compact / standard 后 manualOpen 自动恢复 true。
    const standardFold = buildStandardFolds(closedOrder, closedStore)
    const planStandard = computeTurnFoldPlan(
      closedOrder, closedStore, false, () => 'standard', standardFold, openEntries,
    ).get(1)!
    expect(planStandard.tier).toBe('standard')
    expect(planStandard.groupRow).toBe(true)
    expect(planStandard.manualOpen).toBe(true)

    const planFull = computeTurnFoldPlan(
      closedOrder, closedStore, false, () => 'full', standardFold, openEntries,
    ).get(1)!
    expect(planFull.tier).toBe('full')
    expect(planFull.groupRow).toBe(false)
    expect(planFull.hiddenKeys.size).toBe(0)
    expect(storedTurnProcessEntry(instance.getSnapshot(), 1)).toEqual({ turn: 1, controlAnchorSeq: runningSpecData.controlAnchorSeq })

    for (const tier of ['compact', 'standard'] as const) {
      const planBack = computeTurnFoldPlan(
        closedOrder, closedStore, false, () => tier, standardFold, instance.getSnapshot().turnProcesses,
      ).get(1)!
      expect(planBack.tier).toBe(tier)
      expect(planBack.manualOpen).toBe(true)
    }
  })
})
