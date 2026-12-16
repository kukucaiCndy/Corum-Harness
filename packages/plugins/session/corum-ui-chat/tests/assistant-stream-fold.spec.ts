/**
 * 会话分栏打开子 Agent 会话时主线程冻结 ~8.8s 的回归。
 *
 * 根因：`updateEmbedded` 走 `expandAssistantStream(event.data.stream)` 把压缩
 * 记录展开成逐 token 的 chunk 数组，再对每个 chunk 调一次 `updateChunk`。
 * 一条 `assistant/message` 的流可能展开成几十万个成员（实测子会话
 * `aa323ee5`：72 条消息 → 725,417 个成员），每次调用还复制 blocks 数组 +
 * 新建 state ⇒ 8.8s 冻结 + 18.6% GC。
 *
 * 修复：按压缩记录整段折叠（`updateRun`），不再展开。这里用「拼出来的期望值」
 * 断言：文本/参数是成员拼接，时间戳来自 run 的成员级读取器。
 */

import { describe, expect, it } from 'vitest'
import { assistantDefinition } from '../src/client/conversation-nodes/assistant.ts'

type DefMatch = Parameters<NonNullable<typeof assistantDefinition.update>>[1]
type DefState = Parameters<NonNullable<typeof assistantDefinition.update>>[0]['state']

function stepStart(turn: number, step: number, seq = 1, time = 1000): DefMatch {
  return {
    role: 'start',
    location: { kind: 'session' },
    event: { type: 'step/start', seq, time, data: { turn, step } },
  } as unknown as DefMatch
}

function messageMatch(
  stream: unknown,
  content: unknown[],
  seq = 2,
  time = 2000,
): DefMatch {
  return {
    role: 'update',
    location: { kind: 'session' },
    event: {
      type: 'assistant/message',
      seq,
      time,
      surfaceOp: 'append',
      data: { turn: 1, step: 1, stream, message: { id: 'm1', content } },
    },
  } as unknown as DefMatch
}

function attemptMatch(stream: unknown, seq = 3, time = 3000): DefMatch {
  return {
    role: 'update',
    location: { kind: 'session' },
    event: { type: 'assistant/attempt', seq, time, data: { turn: 1, step: 1, stream } },
  } as unknown as DefMatch
}

function update(state: DefState, match: DefMatch): DefState {
  return assistantDefinition.update(
    { state } as unknown as Parameters<NonNullable<typeof assistantDefinition.update>>[0],
    match,
  )
}

const initial = () => assistantDefinition.start(
  {} as Parameters<NonNullable<typeof assistantDefinition.start>>[0],
  stepStart(1, 1),
)

describe('assistant stream fold (no per-token expansion)', () => {
  it('text-chunks 整段折叠：文本=成员拼接，firstTokenTime 取首个非空成员时间', () => {
    const state = initial()
    const next = update(state, messageMatch(
      [
        { type: 'chunk', time: 900, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
        { type: 'text-chunks', time0: 1000, index: 0, dt: [10, 20], texts: ['He', 'llo', ' world'] },
        { type: 'chunk', time: 1100, chunk: { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello world' } } },
      ],
      [{ type: 'text', text: 'Hello world' }],
    ))
    expect(next.blocks).toEqual([{ kind: 'text', text: 'Hello world' }])
    expect(next.visibleBlocks).toBe(1)
    expect(next.hidden).toBe(false)
    expect(next.firstTokenTime).toBe(1000)
    expect(next.firstVisibleSeq).toBe(2)
    expect(next.firstVisibleTime).toBe(1000)
  })

  it('前导空白不置可见：firstVisibleTime 落在首个非空白成员', () => {
    const state = initial()
    const next = update(state, messageMatch(
      [
        { type: 'chunk', time: 900, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
        { type: 'text-chunks', time0: 1000, index: 0, dt: [10], texts: ['   ', 'x'] },
      ],
      [{ type: 'text', text: '   x' }],
    ))
    expect(next.firstVisibleTime).toBe(1010)
    expect(next.firstTokenTime).toBe(1000)
  })

  it('tool-call-chunks 折叠：callId/name/argsRaw 拼接正确', () => {
    const state = initial()
    const next = update(state, attemptMatch([
      { type: 'chunk', time: 900, chunk: { type: 'block-start', index: 0, blockType: 'tool-call' } },
      { type: 'tool-call-chunks', time0: 1000, index: 0, dt: [5], id: 'call-1', name: 'bash', args: ['{"cmd":', '"ls"}'] },
    ]))
    expect(next.blocks).toEqual([
      { kind: 'tool-call', callId: 'call-1', name: 'bash', argsRaw: '{"cmd":"ls"}' },
    ])
    // 带 name 的 tool-call run 以首成员时间为 firstTokenTime
    expect(next.firstTokenTime).toBe(1000)
  })

  it('reasoning-chunks 也按整段折叠，且不可见工具块不计入 visibleBlocks', () => {
    const state = initial()
    const next = update(state, attemptMatch([
      { type: 'chunk', time: 900, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
      { type: 'reasoning-chunks', time0: 1000, index: 0, dt: [7], texts: ['先看', '文档'] },
      { type: 'chunk', time: 1100, chunk: { type: 'block-start', index: 1, blockType: 'tool-call' } },
      { type: 'tool-call-chunks', time0: 1200, index: 1, dt: [], id: 'c1', name: 'read', args: ['{}'] },
    ]))
    expect(next.blocks[0]).toEqual({ kind: 'reasoning', text: '先看文档' })
    expect(next.blocks[1]).toMatchObject({ kind: 'tool-call', callId: 'c1', name: 'read' })
    expect(next.visibleBlocks).toBe(1)
    expect(next.firstVisibleTime).toBe(1000)
  })
})
