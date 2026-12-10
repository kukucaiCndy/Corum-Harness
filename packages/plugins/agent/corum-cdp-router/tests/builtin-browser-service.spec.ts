/**
 * 内置浏览器 Agent 工具面的**行为**判据（服务侧 + 工具面）。
 *
 * ## 与 `builtin-browser-tools.spec.ts` 的分工
 *
 * 那个文件钉**页内表达式的形状**（纯函数）；本文件钉**服务与工具的行为**：
 * 参数校验、目标不是 Corum、未打开 = `open:false`、壳拒绝原样透传、轮询超时、
 * 执行面排除内置浏览器页、`cdp_list_pages` 的返回形状。
 *
 * ## 为什么用 mock session 而不是真连端口
 *
 * 这五个工具的执行面是「连目标端口 → 在壳页面里求值」。真连需要一台开着 CDP 的
 * 目标实例，单测里没有；判据本身（选了哪一页、跑了什么表达式、轮询了几次、
 * 结果怎么归一）全部可以在假 session 上断言 —— **唯一不可省的是「选页」必须用
 * 显式 pageId**（见下）。
 *
 * ## 为什么必须自己选页（而不是靠 connectSession 的缺省排除）
 *
 * 缺省选页排除内置浏览器 target 的依据是**本进程**的 `$CORUM_HOME/run/builtin-browser.json`。
 * 目标是**别的**实例时它的记录在**它的** home 里，本地读不到 ⇒ 排除集为空 ⇒
 * `/json/list` 顺序又不保证 ⇒ 可能连到目标的内置浏览器页。那页**没有 preload**，
 * 在里面执行只会拿到一句假错误。故这里钉住两条：
 *   ① 每次 `connectSession` 都带**显式 pageId**（不走缺省选页）；
 *   ② 逐页验桥 —— 页面自报 `hasBridge:false` 就换下一页（动作表达式自己先探桥，
 *      所以没桥的页上**不会**执行任何动作）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  CdpError,
  CdpRouterService,
  NOT_CORUM_DESKTOP_MESSAGE,
  OPEN_BUILTIN_BROWSER_PANEL_EVENT,
  buildAgentTools,
  buildBuiltinTargetIdProbeExpression,
  orderShellPagesFirst,
  type CdpPage,
} from '../src/index.ts'
import type { CdpSession } from '../src/cdp-client.ts'

// ─────────────────────────────────────────────────────────────────────────────
// 假 cdp-client：listPages / connectSession / 本地内置浏览器记录全部可注入。
// ─────────────────────────────────────────────────────────────────────────────

interface FakeSession {
  readonly pageId: string
  readonly pageUrl: string
  readonly evalCalls: string[]
  closed: boolean
  readonly evaluate: (expression: string) => Promise<unknown>
  readonly send: (method: string, params?: Record<string, unknown>) => Promise<unknown>
  readonly close: () => void
  readonly evidence: unknown
}

interface MockState {
  /** `listPages` 返回的页面（`null` = 让它抛 listError）。 */
  pages: CdpPage[]
  /** `listPages` 抛的错（不可达形态）。 */
  listError: unknown
  /** 本地记录里的内置浏览器 targetId（模拟「读不到」= 空数组）。 */
  recordIds: string[]
  /** 每个页面 id 的页内求值行为（缺省 = 返回 null）。 */
  behaviors: Map<string, (expression: string, callIndex: number) => unknown>
  /** connectSession 的调用记录（选页判据的唯一证据）。 */
  connectCalls: {
    pageId?: string
    pageTitleIncludes?: string
    pageUrlIncludes?: string
    ip?: string
    excludePageIds?: string[]
  }[]
  /** 这些页面 id 建连即失败（页面在 list 与 connect 之间消失）。 */
  connectFailFor: Set<string>
  /** 建过的全部假 session（按创建顺序）。 */
  sessions: FakeSession[]
  /** 状态轮询的累计次数（**跨会话**：每次轮询都新开一条连接，页内计数不会自己前进）。 */
  pollCount: number
}

vi.mock('../src/cdp-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/cdp-client.js')>()
  const state: MockState = {
    pages: [],
    listError: null,
    recordIds: [],
    behaviors: new Map(),
    connectCalls: [],
    connectFailFor: new Set(),
    sessions: [],
    pollCount: 0,
  }

  const makeSession = (pageId: string, pageUrl: string): FakeSession => {
    const handle: FakeSession = {
      pageId,
      pageUrl,
      evalCalls: [],
      closed: false,
      evaluate: async (expression: string) => {
        handle.evalCalls.push(expression)
        const behavior = state.behaviors.get(pageId)
        if (behavior === undefined) return null
        return behavior(expression, handle.evalCalls.length - 1)
      },
      send: async () => ({}),
      close: () => { handle.closed = true },
      evidence: {
        console: [], network: [], failed: [],
        markStart: () => {},
        summary: () => ({
          console: { count: 0, errors: [], preExisting: 0, windowStartMs: null },
          network: { count: 0, failed: [] },
        }),
      },
    }
    return handle
  }

  return {
    ...actual,
    listPages: async () => {
      if (state.listError !== null) throw state.listError
      return state.pages
    },
    connectSession: async (
      _port: number,
      options: {
        ip?: string
        pageId?: string
        pageTitleIncludes?: string
        pageUrlIncludes?: string
        excludePageIds?: readonly string[]
      } = {},
    ) => {
      state.connectCalls.push({
        ...(options.pageId === undefined ? {} : { pageId: options.pageId }),
        ...(options.pageTitleIncludes === undefined ? {} : { pageTitleIncludes: options.pageTitleIncludes }),
        ...(options.pageUrlIncludes === undefined ? {} : { pageUrlIncludes: options.pageUrlIncludes }),
        ...(options.ip === undefined ? {} : { ip: options.ip }),
        ...(options.excludePageIds === undefined ? {} : { excludePageIds: [...options.excludePageIds] }),
      })
      // 选页与真实现同口径（显式点名优先；缺省 = 排除内置页后取第一个非浮窗页）。
      let pool = state.pages
      if (options.pageUrlIncludes !== undefined) {
        pool = pool.filter(p => p.rawUrl.includes(options.pageUrlIncludes!))
      } else if (options.pageTitleIncludes !== undefined) {
        pool = pool.filter(p => p.title.includes(options.pageTitleIncludes!))
      } else if (options.pageId !== undefined) {
        pool = pool.filter(p => p.id === options.pageId)
      } else {
        const excluded = options.excludePageIds ?? []
        pool = pool.filter(p => !excluded.includes(p.id))
        pool = [...pool.filter(p => !p.rawUrl.includes('floating=')), ...pool.filter(p => p.rawUrl.includes('floating='))]
      }
      const page = pool[0]
      if (page === undefined) {
        const hint = options.pageTitleIncludes !== undefined ? `pageTitleIncludes=${JSON.stringify(options.pageTitleIncludes)}` : '(默认)'
        throw new actual.CdpError('cdp/page-not-found', `:9350 上找不到页面（${hint}）`, 'connect')
      }
      // 页面在 list 与 connect 之间消失（既有判据：此时换下一个候选）。
      if (state.connectFailFor.has(page.id)) {
        throw new actual.CdpError('cdp/page-not-found', `:9350 上找不到页面（pageId=${page.id}）`, 'connect')
      }
      const handle = makeSession(page.id, page.safeUrl)
      state.sessions.push(handle)
      return handle as unknown as CdpSession
    },
    readBuiltinBrowserTargetIds: () => state.recordIds,
    /** 测试侧读取/重置假状态。 */
    __state: state,
  }
})

async function mockState(): Promise<MockState> {
  return (await import('../src/cdp-client.js') as unknown as { __state: MockState }).__state
}

/** 用真实选页/脱敏逻辑造页面（`rawUrl`/`safeUrl`/`title` 都按真实现算）。 */
async function makePages(targets: readonly Record<string, unknown>[]): Promise<CdpPage[]> {
  const { pickTargetPages } = await import('../src/cdp-client.js')
  return pickTargetPages(targets)
}

const PAGE = (id: string, url: string, title: string): Record<string, unknown> =>
  ({ id, type: 'page', url, title, webSocketDebuggerUrl: `ws://127.0.0.1:9350/devtools/page/${id}` })

/** 壳桥「有桥、有方法、返回 result」的页内应答。 */
function bridgeOk(result: unknown): Record<string, unknown> {
  return { hasBridge: true, hasMethod: true, result }
}

/** 壳桥「这页没有 corumDesktop 桥」的页内应答（内置浏览器页 / 普通网页都是这种）。 */
const NO_BRIDGE: Record<string, unknown> = { hasBridge: false, hasMethod: false }

/** 壳桥「有桥但没这个方法」（更旧的壳）。 */
const NO_METHOD: Record<string, unknown> = { hasBridge: true, hasMethod: false }

/** 内置浏览器已打开时的壳 state。 */
const OPEN_STATE = {
  targetId: 'BUILTIN-TARGET',
  url: 'https://example.com',
  title: 'Example Domain',
  canGoBack: true,
  canGoForward: false,
}

/**
 * 绕过构造函数的 service 替身（`requireTarget` 固定返回一条 target）。
 *
 * `requireTarget` 在服务上是 private，所以不能写成「`CdpRouterService & { requireTarget }`」
 * —— 私有属性与公开属性同名会让交叉类型塌成 `never`（TS2339）。这里经一个只声明
 * 该方法的本地接口做窄化（红线 3：窄能力接口，不耦合实现类）。
 */
function makeService(): CdpRouterService {
  const inner = Object.create(CdpRouterService.prototype) as unknown as {
    requireTarget: (targetId: string) => unknown
    endpointKindOf: (target: unknown) => Promise<string>
  }
  inner.requireTarget = (targetId: string) => {
    if (targetId !== 't1') throw new Error(`未知 targetId ${JSON.stringify(targetId)}。可用：t1`)
    return { id: 't1', ip: '127.0.0.1', port: 9350 }
  }
  // 目标实测是 Corum 桌面端（探针只对这类目标做；单测里不真探端口）。
  inner.endpointKindOf = async () => 'corum'
  return inner as unknown as CdpRouterService
}

/** 跑一条工具并把它的 JSON 字符串结果解析回来。 */
async function runTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tools = buildAgentTools(makeService())
  const tool = tools.find(t => t.name === name)
  if (tool === undefined) throw new Error(`工具面里没有 ${name}`)
  const exec = tool.execute as unknown as (args: unknown) => Promise<string>
  return JSON.parse(await exec(args)) as Record<string, unknown>
}

beforeEach(async () => {
  const state = await mockState()
  state.pages = []
  state.listError = null
  state.recordIds = []
  state.behaviors = new Map()
  state.connectCalls = []
  state.connectFailFor = new Set()
  state.sessions = []
  state.pollCount = 0
})

// ─────────────────────────────────────────────────────────────────────────────
// ① 选页：主页面优先 + 逐页验桥 + 显式 pageId
// ─────────────────────────────────────────────────────────────────────────────

describe('orderShellPagesFirst（纯函数）', () => {
  it('浮窗排到最后，组内保持 /json/list 原序', async () => {
    const pages = await makePages([
      PAGE('float', 'http://127.0.0.1:9350/?floating=corum.editor', 'float'),
      PAGE('main', 'http://127.0.0.1:9350/?token=secret', 'main'),
      PAGE('other', 'http://127.0.0.1:9350/', 'other'),
    ])
    expect(orderShellPagesFirst(pages).map(p => p.id)).toEqual(['main', 'other', 'float'])
  })

  it('不改原数组（纯函数）', async () => {
    const pages = await makePages([PAGE('a', 'http://127.0.0.1:9350/?floating=x', 'a'), PAGE('b', 'http://127.0.0.1:9350/', 'b')])
    const before = pages.map(p => p.id)
    orderShellPagesFirst(pages)
    expect(pages.map(p => p.id)).toEqual(before)
  })
})

describe('执行面排除内置浏览器页', () => {
  it('目标在别的实例（本地读不到它的运行记录）时：逐页验桥跳过内置页，动作落在壳页面上', async () => {
    const state = await mockState()
    state.pages = await makePages([
      PAGE('builtin', 'https://example.com', 'Example Domain'),
      PAGE('main', 'http://127.0.0.1:9350/?token=secret', 'DeepSeek Harness'),
      PAGE('float', 'http://127.0.0.1:9350/?floating=corum.editor', 'float'),
    ])
    // 本地记录读不到 ⇒ 排除集为空（正是「驱动别的实例」的常态）。
    state.recordIds = []
    state.behaviors.set('builtin', () => NO_BRIDGE)
    state.behaviors.set('main', () => bridgeOk({ ok: true, state: OPEN_STATE }))

    const out = await makeService().builtinBrowserStateRemote({ targetId: 't1' })

    expect(out.ok).toBe(true)
    expect(out.open).toBe(true)
    expect(out.builtinTargetId).toBe('BUILTIN-TARGET')
    // 每次建连都带**显式 pageId**（绝不依赖缺省选页 / 本地记录）。
    expect(state.connectCalls.length).toBeGreaterThan(0)
    for (const call of state.connectCalls) expect(call.pageId).toBeDefined()
    // 内置页被验桥跳过 ⇒ 结果来自 main；浮窗根本没被连上。
    expect(state.connectCalls.map(c => c.pageId)).toEqual(['builtin', 'main'])
    const builtin = state.sessions.find(s => s.pageId === 'builtin')!
    const main = state.sessions.find(s => s.pageId === 'main')!
    // 内置页上只跑过**先探桥**的那条表达式（没桥 ⇒ 表达式自己什么都不做，不执行任何动作）。
    expect(builtin.evalCalls).toHaveLength(1)
    expect(builtin.evalCalls[0]).toContain('typeof')
    expect(main.evalCalls).toHaveLength(1)
  })

  it('本地记录里有内置页 targetId ⇒ 那一页**完全不被连接**（连验桥都不做）', async () => {
    const state = await mockState()
    state.pages = await makePages([
      PAGE('builtin', 'https://example.com', 'Example Domain'),
      PAGE('main', 'http://127.0.0.1:9350/?token=secret', 'DeepSeek Harness'),
    ])
    state.recordIds = ['builtin']
    state.behaviors.set('main', () => bridgeOk({ ok: true }))

    const out = await makeService().builtinBrowserStateRemote({ targetId: 't1' })

    expect(out.ok).toBe(true)
    expect(out.open).toBe(false)
    expect(state.connectCalls.map(c => c.pageId)).toEqual(['main'])
    expect(state.sessions.some(s => s.pageId === 'builtin')).toBe(false)
  })

  it('页面在 list 与 connect 之间消失 ⇒ 换下一个候选（此时还没执行任何动作）', async () => {
    const state = await mockState()
    state.pages = await makePages([
      PAGE('gone', 'http://127.0.0.1:9350/', 'gone'),
      PAGE('main', 'http://127.0.0.1:9350/', 'main'),
    ])
    state.connectFailFor.add('gone')
    state.behaviors.set('main', () => bridgeOk({ ok: true, state: OPEN_STATE }))

    const out = await makeService().builtinBrowserStateRemote({ targetId: 't1' })

    expect(out.ok).toBe(true)
    expect(out.open).toBe(true)
    expect(state.connectCalls.map(c => c.pageId)).toEqual(['gone', 'main'])
  })

  it('求值失败 = fail loud，不换页重试（动作可能有副作用，重复执行比报错更糟）', async () => {
    const state = await mockState()
    state.pages = await makePages([
      PAGE('main', 'http://127.0.0.1:9350/', 'main'),
      PAGE('second', 'http://127.0.0.1:9350/', 'second'),
    ])
    state.behaviors.set('main', () => { throw new CdpError('cdp/evaluate-threw', '页内求值抛错', 'evaluate') })
    state.behaviors.set('second', () => bridgeOk({ ok: true, state: OPEN_STATE }))

    const out = await makeService().builtinBrowserNavigateRemote({ targetId: 't1', url: 'https://example.com' })

    expect(out.ok).toBe(false)
    expect(out.error?.code).toBe('cdp/evaluate-threw')
    // 只连了第一页（没有重试到第二页）。
    expect(state.connectCalls.map(c => c.pageId)).toEqual(['main'])
  })

  it('每个建过的会话都被 close（不留僵尸连接）', async () => {
    const state = await mockState()
    state.pages = await makePages([PAGE('main', 'http://127.0.0.1:9350/', 'main')])
    state.behaviors.set('main', () => bridgeOk({ ok: true }))

    await makeService().builtinBrowserStateRemote({ targetId: 't1' })

    expect(state.sessions.length).toBeGreaterThan(0)
    for (const session of state.sessions) expect(session.closed).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ② 目标不是 Corum 桌面实例（页面里没有 corumDesktop 桥）
// ─────────────────────────────────────────────────────────────────────────────

describe('目标不是 Corum 桌面实例', () => {
  /** 普通 Chrome：两个标签页都没有桥。 */
  async function plainChrome(): Promise<MockState> {
    const state = await mockState()
    state.pages = await makePages([
      PAGE('tab1', 'https://example.com', 'Example Domain'),
      PAGE('tab2', 'https://example.org', 'Example Org'),
    ])
    state.behaviors.set('tab1', () => NO_BRIDGE)
    state.behaviors.set('tab2', () => NO_BRIDGE)
    return state
  }

  it('cdp_builtin_browser_state ⇒ 可读错误（不是「没打开」）', async () => {
    await plainChrome()
    const out = await makeService().builtinBrowserStateRemote({ targetId: 't1' })

    expect(out.ok).toBe(false)
    expect(out.open).toBe(false)
    expect(out.error?.code).toBe('cdp-router/not-corum-desktop')
    expect(out.error?.message).toBe(NOT_CORUM_DESKTOP_MESSAGE)
  })

  it('cdp_open_builtin_browser ⇒ 同一个可读错误，且不发信号', async () => {
    const state = await plainChrome()
    const out = await makeService().openBuiltinBrowserRemote({ targetId: 't1', timeoutMs: 1 })

    expect(out.ok).toBe(false)
    expect(out.error?.code).toBe('cdp-router/not-corum-desktop')
    expect(out.error?.message).toBe(NOT_CORUM_DESKTOP_MESSAGE)
    expect(out.builtinTargetId).toBeNull()
    // 每一页都被验过桥（两个标签页都试过），但没有一页上跑过 dispatch。
    expect(state.connectCalls.map(c => c.pageId)).toEqual(['tab1', 'tab2'])
  })

  it('cdp_builtin_browser_navigate / _close ⇒ 同一个可读错误', async () => {
    await plainChrome()
    const navigated = await makeService().builtinBrowserNavigateRemote({ targetId: 't1', url: 'https://example.com' })
    const closed = await makeService().builtinBrowserCloseRemote({ targetId: 't1' })

    expect(navigated.error?.code).toBe('cdp-router/not-corum-desktop')
    expect(closed.error?.code).toBe('cdp-router/not-corum-desktop')
  })

  it('有桥但没有这个方法（更旧的壳）⇒ 与「不是 Corum」「壳拒绝」都分得开', async () => {
    const state = await mockState()
    state.pages = await makePages([PAGE('main', 'http://127.0.0.1:9350/', 'main')])
    state.behaviors.set('main', () => NO_METHOD)

    const out = await makeService().builtinBrowserStateRemote({ targetId: 't1' })

    expect(out.ok).toBe(false)
    expect(out.error?.code).toBe('cdp-router/bridge-method-missing')
    expect(out.error?.message).toContain('builtinBrowserState')
    expect(out.error?.message).not.toBe(NOT_CORUM_DESKTOP_MESSAGE)
  })

  it('cdp_list_pages 不需要桥：普通端点照样列得出页面', async () => {
    await plainChrome()
    const out = await makeService().listPagesRemote({ targetId: 't1' })

    expect(out.ok).toBe(true)
    expect(out.reachable).toBe(true)
    expect(out.pages.map(p => p.id)).toEqual(['tab1', 'tab2'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ③ 状态查询：未打开 / 已打开 / 壳拒绝
// ─────────────────────────────────────────────────────────────────────────────

describe('cdp_builtin_browser_state', () => {
  it('未打开 ⇒ { ok:true, open:false }（不是错误）', async () => {
    const state = await mockState()
    state.pages = await makePages([PAGE('main', 'http://127.0.0.1:9350/', 'main')])
    // 壳的 `builtinBrowserState()` 在未打开时返回 `{ ok:true }`（没有 state 字段）。
    state.behaviors.set('main', () => bridgeOk({ ok: true }))

    const out = await makeService().builtinBrowserStateRemote({ targetId: 't1' })

    expect(out.ok).toBe(true)
    expect(out.open).toBe(false)
    expect(out.error).toBeUndefined()
    expect(out.builtinTargetId).toBeUndefined()
  })

  it('已打开 ⇒ 带上 url/title/历史可用性/内置页 targetId', async () => {
    const state = await mockState()
    state.pages = await makePages([PAGE('main', 'http://127.0.0.1:9350/', 'main')])
    state.behaviors.set('main', () => bridgeOk({ ok: true, state: OPEN_STATE }))

    const out = await makeService().builtinBrowserStateRemote({ targetId: 't1' })

    expect(out).toMatchObject({
      ok: true,
      targetId: 't1',
      open: true,
      builtinTargetId: 'BUILTIN-TARGET',
      url: 'https://example.com',
      title: 'Example Domain',
      canGoBack: true,
      canGoForward: false,
    })
  })

  it('state 缺 targetId（形状不对）⇒ 判未打开，不臆造 id', async () => {
    const state = await mockState()
    state.pages = await makePages([PAGE('main', 'http://127.0.0.1:9350/', 'main')])
    state.behaviors.set('main', () => bridgeOk({ ok: true, state: { url: 'https://example.com' } }))

    const out = await makeService().builtinBrowserStateRemote({ targetId: 't1' })

    expect(out.ok).toBe(true)
    expect(out.open).toBe(false)
  })

  it('壳拒绝（ok:false + 原因）⇒ 原样透传，不伪装成「未打开」', async () => {
    const state = await mockState()
    state.pages = await makePages([PAGE('main', 'http://127.0.0.1:9350/', 'main')])
    state.behaviors.set('main', () => bridgeOk({ ok: false, error: '内置浏览器不可用' }))

    const out = await makeService().builtinBrowserStateRemote({ targetId: 't1' })

    expect(out.ok).toBe(false)
    expect(out.open).toBe(false)
    expect(out.error?.code).toBe('cdp-router/bridge-rejected')
    expect(out.error?.message).toBe('内置浏览器不可用')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ④ 打开：发信号 → 轮询 → 成功 / 超时
// ─────────────────────────────────────────────────────────────────────────────

describe('cdp_open_builtin_browser', () => {
  /** 壳页面：dispatch 成功；状态查询按 `states` 序列应答（耗尽后重复最后一条）。 */
  async function shellWithStates(states: readonly unknown[]): Promise<MockState> {
    const state = await mockState()
    state.pages = await makePages([PAGE('main', 'http://127.0.0.1:9350/', 'main')])
    state.behaviors.set('main', (expression) => {
      if (expression.includes('dispatchEvent')) {
        return { hasBridge: true, hasMethod: true, dispatched: true }
      }
      const pollIndex = Math.min(state.pollCount, states.length - 1)
      state.pollCount += 1
      return bridgeOk(states[pollIndex])
    })
    return state
  }

  it('成功：先发信号、再轮询到 state 才返回 ok', async () => {
    // 第一次轮询面板还没挂载（无 state），第二次才有 —— 证明确实在轮询而不是「发完就返回」。
    const state = await shellWithStates([{ ok: true }, { ok: true, state: OPEN_STATE }])

    const out = await makeService().openBuiltinBrowserRemote({ targetId: 't1' })

    expect(out).toMatchObject({
      ok: true,
      targetId: 't1',
      builtinTargetId: 'BUILTIN-TARGET',
      url: 'https://example.com',
      title: 'Example Domain',
    })
    expect(state.pollCount).toBe(2)
    const evals = state.sessions.flatMap(s => s.evalCalls)
    // 第一次求值是发信号（每次轮询各开一条连接，所以信号只出现一次）。
    expect(evals[0]).toContain(OPEN_BUILTIN_BROWSER_PANEL_EVENT)
    expect(evals[0]).toContain('dispatchEvent')
    // ⚠️ 绝不自己建 view（面板挂载时自己 open + 上报 bounds；面板外直接 open = 孤儿 view）。
    expect(evals[0]).not.toContain('bridge.openBuiltinBrowser')
    expect(evals.filter(e => e.includes('dispatchEvent'))).toHaveLength(1)
    // 发信号那条表达式也会探 `builtinBrowserState`（判壳新不新），所以轮询按「桥调用」计数。
    expect(evals.filter(e => e.includes('const method ='))).toHaveLength(2)
  })

  it('轮询超时 ⇒ fail loud，给可读原因（不无限等）', async () => {
    await shellWithStates([{ ok: true }])

    const out = await makeService().openBuiltinBrowserRemote({ targetId: 't1', timeoutMs: 1 })

    expect(out.ok).toBe(false)
    expect(out.error?.code).toBe('cdp-router/open-timeout')
    expect(out.error?.message).toContain('没有挂载')
    expect(out.builtinTargetId).toBeNull()
  })

  it('超时信息里带上壳最后一次报的错（可定位）', async () => {
    await shellWithStates([{ ok: false, error: '窗口尚未就绪' }])

    const out = await makeService().openBuiltinBrowserRemote({ targetId: 't1', timeoutMs: 1 })

    expect(out.ok).toBe(false)
    expect(out.error?.code).toBe('cdp-router/open-timeout')
    expect(out.error?.message).toContain('窗口尚未就绪')
  })

  it('发信号本身失败 ⇒ 如实报错，不进入轮询', async () => {
    const state = await mockState()
    state.pages = await makePages([PAGE('main', 'http://127.0.0.1:9350/', 'main')])
    state.behaviors.set('main', () => ({ hasBridge: true, hasMethod: true, dispatched: false, error: '没有 window' }))

    const out = await makeService().openBuiltinBrowserRemote({ targetId: 't1', timeoutMs: 1 })

    expect(out.ok).toBe(false)
    expect(out.error?.code).toBe('cdp-router/dispatch-failed')
    expect(out.error?.message).toContain('没有 window')
    expect(state.sessions).toHaveLength(1)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ⑤ 导航 / 关闭
// ─────────────────────────────────────────────────────────────────────────────

describe('cdp_builtin_browser_navigate / _close', () => {
  it('导航成功 ⇒ 回传壳给的最新 url/title', async () => {
    const state = await mockState()
    state.pages = await makePages([PAGE('main', 'http://127.0.0.1:9350/', 'main')])
    state.behaviors.set('main', () => bridgeOk({ ok: true, state: { ...OPEN_STATE, url: 'https://example.org', title: 'Example Org' } }))

    const out = await makeService().builtinBrowserNavigateRemote({ targetId: 't1', url: 'https://example.org' })

    expect(out).toMatchObject({ ok: true, targetId: 't1', url: 'https://example.org', title: 'Example Org' })
    const main = state.sessions.find(s => s.pageId === 'main')!
    expect(main.evalCalls[0]).toContain('navigateBuiltinBrowser')
    expect(main.evalCalls[0]).toContain('https://example.org')
  })

  it('白名单拒绝 ⇒ 主进程给的原因原样返回（不改写、不放宽）', async () => {
    const state = await mockState()
    state.pages = await makePages([PAGE('main', 'http://127.0.0.1:9350/', 'main')])
    state.behaviors.set('main', () => bridgeOk({ ok: false, error: '内置浏览器不允许访问本机回环地址（127.0.0.1 / localhost）' }))

    const out = await makeService().builtinBrowserNavigateRemote({ targetId: 't1', url: 'http://127.0.0.1:9350/' })

    expect(out.ok).toBe(false)
    expect(out.error?.code).toBe('cdp-router/bridge-rejected')
    expect(out.error?.message).toBe('内置浏览器不允许访问本机回环地址（127.0.0.1 / localhost）')
  })

  it('url 为空 ⇒ 本地就拒（不去打目标）', async () => {
    const state = await mockState()
    state.pages = await makePages([PAGE('main', 'http://127.0.0.1:9350/', 'main')])

    const out = await makeService().builtinBrowserNavigateRemote({ targetId: 't1', url: '   ' })

    expect(out.ok).toBe(false)
    expect(out.error?.code).toBe('cdp-router/bad-args')
    expect(state.connectCalls).toEqual([])
  })

  it('关闭成功（壳返回 { ok:true }，没有 state）', async () => {
    const state = await mockState()
    state.pages = await makePages([PAGE('main', 'http://127.0.0.1:9350/', 'main')])
    state.behaviors.set('main', () => bridgeOk({ ok: true }))

    const out = await makeService().builtinBrowserCloseRemote({ targetId: 't1' })

    expect(out).toMatchObject({ ok: true, targetId: 't1' })
    const main = state.sessions.find(s => s.pageId === 'main')!
    expect(main.evalCalls[0]).toContain('closeBuiltinBrowser')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ⑥ cdp_list_pages 的返回形状
// ─────────────────────────────────────────────────────────────────────────────

describe('cdp_list_pages', () => {
  it('每条给 { id, url, title }，url 已脱敏（token 不外泄）', async () => {
    const state = await mockState()
    state.pages = await makePages([
      PAGE('main', 'http://127.0.0.1:9350/?token=secret', 'DeepSeek Harness'),
      PAGE('builtin', 'https://example.com', 'Example Domain'),
    ])

    const out = await makeService().listPagesRemote({ targetId: 't1' })

    expect(out.ok).toBe(true)
    expect(out.reachable).toBe(true)
    expect(out.pages).toHaveLength(2)
    expect(out.pages[0]).toEqual({
      id: 'main',
      url: 'http://127.0.0.1:9350/?token=<hidden>',
      title: 'DeepSeek Harness',
    })
    expect(out.pages[1]).toEqual({ id: 'builtin', url: 'https://example.com', title: 'Example Domain' })
    // 内置浏览器页在这里是**可见**的（这正是「discover/端口扫描列不出它」的补面）。
    expect(out.pages.some(p => p.id === 'builtin')).toBe(true)
  })

  it('端口不可达 ⇒ ok:false + reachable:false + error（不抛）', async () => {
    const state = await mockState()
    state.listError = new CdpError('cdp/unreachable', '无法列出 :9350 的页面：fetch failed', 'list')

    const out = await makeService().listPagesRemote({ targetId: 't1' })

    expect(out.ok).toBe(false)
    expect(out.reachable).toBe(false)
    expect(out.pages).toEqual([])
    expect(out.error).toContain('无法列出')
  })

  it('未知 targetId ⇒ ok:false，错误里列出可用 id', async () => {
    const out = await makeService().listPagesRemote({ targetId: 'nope' })

    expect(out.ok).toBe(false)
    expect(out.reachable).toBe(false)
    expect(out.error).toContain('未知 targetId')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ⑦ 工具面：名字 / 参数校验 / 描述
// ─────────────────────────────────────────────────────────────────────────────

describe('内置浏览器工具面', () => {
  const tools = buildAgentTools(Object.create(CdpRouterService.prototype) as CdpRouterService)
  const names = tools.map(t => t.name)

  it('五个新工具都在，且既有 8 个工具一个不少', () => {
    for (const expected of [
      'cdp_open_builtin_browser', 'cdp_builtin_browser_state', 'cdp_builtin_browser_navigate',
      'cdp_builtin_browser_close', 'cdp_list_pages',
    ]) {
      expect(names, expected).toContain(expected)
    }
    for (const existing of [
      'cdp_list_targets', 'cdp_discover_targets', 'cdp_adopt_discovered', 'cdp_upsert_target',
      'cdp_remove_target', 'cdp_evaluate', 'cdp_call_rpc', 'cdp_run_script',
    ]) {
      expect(names, existing).toContain(existing)
    }
  })

  it('参数编译成了 JSON Schema（targetId/url/timeoutMs 在）', () => {
    const props = (name: string): Record<string, unknown> =>
      ((tools.find(t => t.name === name)!.parameters as { properties?: Record<string, unknown> }).properties ?? {})
    expect(Object.keys(props('cdp_open_builtin_browser'))).toEqual(expect.arrayContaining(['targetId', 'url', 'timeoutMs']))
    expect(Object.keys(props('cdp_builtin_browser_navigate'))).toEqual(expect.arrayContaining(['targetId', 'url']))
    for (const name of ['cdp_builtin_browser_state', 'cdp_builtin_browser_close', 'cdp_list_pages']) {
      expect(Object.keys(props(name))).toContain('targetId')
    }
  })

  it('targetId 缺失/为空 ⇒ 参数错误（不打目标）', async () => {
    for (const [name, args] of [
      ['cdp_open_builtin_browser', {}],
      ['cdp_open_builtin_browser', { targetId: '' }],
      ['cdp_builtin_browser_state', {}],
      ['cdp_builtin_browser_navigate', { targetId: 't1' }],
      ['cdp_builtin_browser_close', {}],
      ['cdp_list_pages', {}],
    ] as const) {
      const out = await runTool(name, args)
      expect(out.ok, `${name} ${JSON.stringify(args)}`).toBe(false)
      expect((out.error as { code?: string }).code, name).toBe('cdp-router/bad-args')
    }
  })

  it('描述修正：list/discover 点明内置浏览器是同进程 page target，扫描列不出它', () => {
    for (const name of ['cdp_list_targets', 'cdp_discover_targets']) {
      const description = tools.find(t => t.name === name)!.description
      expect(description, name).toContain('内置浏览器')
      expect(description, name).toContain('page target')
      expect(description, name).toContain('cdp_builtin_browser_state')
      expect(description, name).toContain('cdp_list_pages')
      expect(description, name).toContain('cdp_open_builtin_browser')
    }
  })

  it('描述修正：内置浏览器工具写明「目标必须是 Corum 桌面实例且开了 CDP 端口」', () => {
    for (const name of ['cdp_open_builtin_browser', 'cdp_builtin_browser_state', 'cdp_builtin_browser_navigate', 'cdp_builtin_browser_close']) {
      expect(tools.find(t => t.name === name)!.description, name).toContain('必须是 Corum 桌面实例且开了 CDP 端口')
    }
  })

  it('描述修正：open 写明与外部 Chrome 的区别（隔离 session / 无 preload / 只 http-https / 拒 loopback 等）', () => {
    const description = tools.find(t => t.name === 'cdp_open_builtin_browser')!.description
    expect(description).toContain('隔离 session')
    expect(description).toContain('无 preload')
    expect(description).toContain('http/https')
    expect(description).toContain('loopback')
    expect(description).toContain('corumapp')
    expect(description).toContain('file')
    expect(description).toContain(NOT_CORUM_DESKTOP_MESSAGE)
  })

  it('工具面 open：给了 url ⇒ 面板打开后自动导航，url 以导航结果为准', async () => {
    const state = await mockState()
    state.pages = await makePages([PAGE('main', 'http://127.0.0.1:9350/', 'main')])
    state.behaviors.set('main', (expression) => {
      if (expression.includes('dispatchEvent')) return { hasBridge: true, hasMethod: true, dispatched: true }
      if (expression.includes('navigateBuiltinBrowser')) {
        return bridgeOk({ ok: true, state: { ...OPEN_STATE, url: 'https://example.org', title: 'Example Org' } })
      }
      return bridgeOk({ ok: true, state: OPEN_STATE })
    })

    const out = await runTool('cdp_open_builtin_browser', { targetId: 't1', url: 'https://example.org' })

    expect(out.ok).toBe(true)
    expect(out.url).toBe('https://example.org')
    expect(out.title).toBe('Example Org')
  })

  it('工具面 open：导航被主进程白名单拒 ⇒ 整次调用如实失败（不假装成功）', async () => {
    const state = await mockState()
    state.pages = await makePages([PAGE('main', 'http://127.0.0.1:9350/', 'main')])
    state.behaviors.set('main', (expression) => {
      if (expression.includes('dispatchEvent')) return { hasBridge: true, hasMethod: true, dispatched: true }
      if (expression.includes('navigateBuiltinBrowser')) {
        return bridgeOk({ ok: false, error: '内置浏览器只允许 http/https 地址' })
      }
      return bridgeOk({ ok: true, state: OPEN_STATE })
    })

    const out = await runTool('cdp_open_builtin_browser', { targetId: 't1', url: 'file:///etc/passwd' })

    expect(out.ok).toBe(false)
    expect((out.error as { message?: string }).message).toBe('内置浏览器只允许 http/https 地址')
  })

  it('工具面 state：未打开 ⇒ open:false', async () => {
    const state = await mockState()
    state.pages = await makePages([PAGE('main', 'http://127.0.0.1:9350/', 'main')])
    state.behaviors.set('main', () => bridgeOk({ ok: true }))

    const out = await runTool('cdp_builtin_browser_state', { targetId: 't1' })

    expect(out.ok).toBe(true)
    expect(out.open).toBe(false)
  })

  it('工具面 list_pages：返回形状 { ok, targetId, reachable, pages:[{id,url,title}] }', async () => {
    const state = await mockState()
    state.pages = await makePages([PAGE('main', 'http://127.0.0.1:9350/', 'main')])

    const out = await runTool('cdp_list_pages', { targetId: 't1' })

    expect(out).toMatchObject({
      ok: true,
      targetId: 't1',
      reachable: true,
      pages: [{ id: 'main', url: 'http://127.0.0.1:9350/', title: 'main' }],
    })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ⑤ 通用工具的缺省选页必须排除**目标实例自己**的内置浏览器页（2026-12-09 实测缺陷）
//
// 根因：`connectSession` 的缺省排除读的是**本进程**的运行记录；目标是别的实例时读不到
// ⇒ 排除集为空 ⇒ `/json/list` 顺序不保证 ⇒ `cdp_evaluate` / `cdp_call_rpc` /
// `cdp_run_script` 可能落到目标的内置浏览器页（无 preload、无桥）。实测：`cdp_evaluate`
// 求值落在 `https://example.com/`，`identity.origin = https://example.com`。
//
// 修法：缺省选页前向目标实例的候选页**逐页求值一个只读探针**（`builtinBrowserState()`），
// 拿到目标侧的内置页 targetId 并排除。显式点名（pageId / pageTitleIncludes / pageUrlIncludes）
// 绝不排除 —— 要操作内置浏览器页的人正是靠它点名。
// ─────────────────────────────────────────────────────────────────────────────

describe('跨实例缺省选页排除目标实例的内置浏览器页', () => {
  /** 判据用**真实导出的**探针表达式（不手写形态：手写会与实现漂移，实测已踩过一次）。 */
  const PROBE = buildBuiltinTargetIdProbeExpression()
  const isProbe = (expression: string): boolean => expression === PROBE

  /** 目标实例开着内置浏览器的现场：本地记录读不到（跨实例常态）。 */
  async function crossInstanceWithBuiltinOpen(): Promise<MockState> {
    const state = await mockState()
    state.pages = await makePages([
      PAGE('builtin', 'https://example.com/', 'Example Domain'),
      PAGE('main', 'http://127.0.0.1:9350/?token=secret', 'DeepSeek Harness'),
    ])
    state.recordIds = []
    // 内置页：没桥。壳页：探针答出内置页 targetId；其余表达式答普通值。
    state.behaviors.set('builtin', () => NO_BRIDGE)
    state.behaviors.set('main', (expression) => {
      if (isProbe(expression)) return { hasBridge: true, hasMethod: true, targetId: 'builtin' }
      return { probe: 'ok' }
    })
    return state
  }

  it('cdp_evaluate 缺省选页落到壳页面，而不是内置浏览器页', async () => {
    const state = await crossInstanceWithBuiltinOpen()

    const out = await makeService().evaluateRemote({ targetId: 't1', expression: '1 + 1' })

    expect(out.ok).toBe(true)
    // 主调用是**缺省选页**（不带 pageId），且带上了目标自报的内置页排除集。
    const main = state.connectCalls.find(c => c.excludePageIds !== undefined)
    expect(main).toBeDefined()
    expect(main?.pageId).toBeUndefined()
    expect(main?.excludePageIds).toEqual(['builtin'])
    // 主会话连的是壳页（缺省选页排除内置页后取第一个非浮窗页）。
    const last = state.sessions[state.sessions.length - 1]!
    expect(last.pageId).toBe('main')
    expect(last.pageUrl).toBe('http://127.0.0.1:9350/?token=<hidden>')
    // 内置页上只跑过**只读探针**（没有执行用户的表达式）。
    const builtin = state.sessions.find(s => s.pageId === 'builtin')
    expect(builtin?.evalCalls.every(isProbe)).toBe(true)
  })

  it('cdp_call_rpc / cdp_run_script 同样排除（同一判据，三处调用点）', async () => {
    for (const call of [
      (s: CdpRouterService) => s.callRpcRemote({ targetId: 't1', namespace: 'x', method: 'y' }),
      (s: CdpRouterService) => s.runScriptRemote({ targetId: 't1', steps: [{ action: 'eval', eval: '1' }] }),
    ]) {
      const state = await crossInstanceWithBuiltinOpen()
      await call(makeService())
      const withExclude = state.connectCalls.filter(c => c.excludePageIds !== undefined)
      expect(withExclude.length).toBeGreaterThan(0)
      expect(withExclude[0].excludePageIds).toEqual(['builtin'])
    }
  })

  it('显式点名不排除（要操作内置浏览器页的人靠它点名）', async () => {
    const state = await crossInstanceWithBuiltinOpen()

    await makeService().evaluateRemote({ targetId: 't1', expression: '1', pageTitleIncludes: 'Example Domain' })

    // 显式点名走 connectSession 自己的 pageTitleIncludes：既无 pageId 也无排除集。
    expect(state.connectCalls).toHaveLength(1)
    expect(state.connectCalls[0].pageTitleIncludes).toBe('Example Domain')
    expect(state.connectCalls[0].excludePageIds).toBeUndefined()
    expect(state.sessions[0]!.pageId).toBe('builtin')
  })

  it('目标没开内置浏览器 / 探针答 null ⇒ 排除集为空（不臆造 id）', async () => {
    const state = await mockState()
    state.pages = await makePages([PAGE('main', 'http://127.0.0.1:9350/', 'DeepSeek Harness')])
    state.recordIds = []
    state.behaviors.set('main', (expression) =>
      isProbe(expression) ? { hasBridge: true, hasMethod: true, targetId: null } : { probe: 'ok' })

    const out = await makeService().evaluateRemote({ targetId: 't1', expression: '1' })

    expect(out.ok).toBe(true)
    expect(state.connectCalls.some(c => c.excludePageIds !== undefined)).toBe(false)
  })

  it('本地记录与目标自报取**并集**（本地记录不阻止探测：共享 home 下它可能属于别的实例）', async () => {
    const state = await crossInstanceWithBuiltinOpen()
    // 本地记录里的 id 目标端口上并不存在（共享 CORUM_HOME 时可能是另一个实例写的）。
    state.recordIds = ['local-only']

    await makeService().evaluateRemote({ targetId: 't1', expression: '1' })

    const main = state.connectCalls.find(c => c.excludePageIds !== undefined)
    expect(main?.excludePageIds).toEqual(['local-only', 'builtin'])
    // 仍然探了目标（这才是跨实例可靠的来源）；主会话最终连壳页。
    expect(state.sessions[state.sessions.length - 1]!.pageId).toBe('main')
  })

  it('两者都报同一个 id 时去重（不出现重复排除项）', async () => {
    const state = await crossInstanceWithBuiltinOpen()
    state.recordIds = ['builtin']

    await makeService().evaluateRemote({ targetId: 't1', expression: '1' })

    const main = state.connectCalls.find(c => c.excludePageIds !== undefined)
    expect(main?.excludePageIds).toEqual(['builtin'])
  })
})
