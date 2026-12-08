import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  buildFinder,
  click,
  captureScreenshot,
  connectSession,
  contextMenu,
  drag,
  ensureRealViewport,
  excludeBuiltinBrowserPages,
  hover,
  insertText,
  pressKey,
  readBuiltinBrowserTargetIds,
  resize,
  readViewport,
  redactUrl,
  pickTargetPages,
  pickCorumPages,
  listPages,
  visibleElementBox,
  viewportPolicyFor,
  type CdpSession,
  type CdpParams,
} from '../src/cdp-client.js'

// ─────────────────────────────────────────────────────────────────────────────
// 假 session：记录所有 send 的 method+params（顺序敏感），按预设返回值。
// ─────────────────────────────────────────────────────────────────────────────

interface MockSend {
  method: string
  params: CdpParams
}

function makeMockSession(overrides: Partial<CdpSession> = {}): CdpSession & {
  sends: MockSend[]
  evaluateCalls: string[]
  setEvalResult: (val: unknown) => void
} {
  const sends: MockSend[] = []
  const evaluateCalls: string[] = []
  let evalResult: unknown = null

  const session: CdpSession = {
    pageId: 'fake-page-1',
    pageUrl: 'http://127.0.0.1:9350/?token=<hidden>',
    pageTitle: '',
    evaluate: async (expression: string) => {
      evaluateCalls.push(expression)
      return evalResult
    },
    send: async (method: string, params: CdpParams = {}) => {
      sends.push({ method, params })
      return {}
    },
    close: () => {},
    evidence: {
      console: [],
      network: [],
      failed: [],
      markStart: () => {},
      summary: () => ({
        console: { count: 0, errors: [], preExisting: 0, windowStartMs: null },
        network: { count: 0, failed: [] },
      }),
    },
    ...overrides,
  }

  return Object.assign(session, {
    sends,
    evaluateCalls,
    setEvalResult: (val: unknown) => { evalResult = val },
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// redactUrl
// ─────────────────────────────────────────────────────────────────────────────

describe('redactUrl', () => {
  it('抹掉 token 参数', () => {
    expect(redactUrl('http://127.0.0.1:9350/?token=secret123')).toBe('http://127.0.0.1:9350/?token=<hidden>')
  })
  it('抹掉 access_token 参数', () => {
    expect(redactUrl('http://127.0.0.1:9350/?access_token=abc&foo=bar')).toBe('http://127.0.0.1:9350/?access_token=<hidden>&foo=bar')
  })
  it('无 token 时原样返回', () => {
    expect(redactUrl('http://127.0.0.1:9350/')).toBe('http://127.0.0.1:9350/')
  })
})

describe('listPages 目标地址', () => {
  it('默认仍连本机', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('[]'))
    try { await listPages(9333); expect(fetchMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:9333/json/list') }
    finally { fetchMock.mockRestore() }
  })
  it('远程 IPv4 与 IPv6 使用 target.ip，不改写页面 URL', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('[]'))
    try {
      await listPages(9333, 2000, '10.0.0.5')
      await listPages(9333, 2000, '::1')
      expect(fetchMock.mock.calls.map(call => call[0])).toEqual(['http://10.0.0.5:9333/json/list', 'http://[::1]:9333/json/list'])
    } finally { fetchMock.mockRestore() }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// pickTargetPages（通用 CDP 页面选择，2026-12）
//
// 旧 `pickCorumPages` 只收 `http://127.0.0.1:<port>/` ⇒ **普通网页全被排除**：
// 用户手起 Chrome 打开的 https / localhost / file / about 一个都连不上。
// 判据改成「type=page + 非空 webSocketDebuggerUrl」，URL 只做**排除**（devtools、
// corum 启动动画），不做白名单。
// ─────────────────────────────────────────────────────────────────────────────

describe('pickTargetPages', () => {
  it('普通 https 网页被选中（本次修的核心：旧实现会漏掉它）', () => {
    const pages = pickTargetPages([
      { id: '1', type: 'page', url: 'https://example.com/a?b=1', webSocketDebuggerUrl: 'ws://1' },
    ])
    expect(pages).toHaveLength(1)
    expect(pages[0]!.id).toBe('1')
    expect(pages[0]!.rawUrl).toBe('https://example.com/a?b=1')
  })

  it('http://localhost（非 127.0.0.1）也被选中', () => {
    const pages = pickTargetPages([
      { id: '2', type: 'page', url: 'http://localhost:3000/app', webSocketDebuggerUrl: 'ws://2' },
    ])
    expect(pages.map(p => p.id)).toEqual(['2'])
  })

  it('file:// 与 about: 页面被选中', () => {
    const pages = pickTargetPages([
      { id: '3', type: 'page', url: 'file:///Users/me/page.html', webSocketDebuggerUrl: 'ws://3' },
      { id: '4', type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'ws://4' },
    ])
    expect(pages.map(p => p.id)).toEqual(['3', '4'])
  })

  it('Electron 应用窗口（loopback http）仍然选中', () => {
    const pages = pickTargetPages([
      { id: '5', type: 'page', url: 'http://127.0.0.1:9350/?token=x', webSocketDebuggerUrl: 'ws://5' },
      { id: '6', type: 'page', url: 'http://127.0.0.1:9350/floating=a', webSocketDebuggerUrl: 'ws://6' },
    ])
    expect(pages.map(p => p.id)).toEqual(['5', '6'])
  })

  it('devtools:// 反例：DevTools 前端自身不可作为驱动目标', () => {
    const pages = pickTargetPages([
      { id: '7', type: 'page', url: 'devtools://devtools/bundled/inspector.html', webSocketDebuggerUrl: 'ws://7' },
    ])
    expect(pages).toHaveLength(0)
  })

  it('corumapp://startup 启动动画页被排除（明确排除，不是白名单）', () => {
    const pages = pickTargetPages([
      { id: '8', type: 'page', url: 'corumapp://startup/', webSocketDebuggerUrl: 'ws://8' },
    ])
    expect(pages).toHaveLength(0)
  })

  it('非 page 类型（worker / iframe / service_worker）一律排除', () => {
    const pages = pickTargetPages([
      { id: '9', type: 'worker', url: 'https://example.com', webSocketDebuggerUrl: 'ws://9' },
      { id: '10', type: 'iframe', url: 'https://example.com', webSocketDebuggerUrl: 'ws://10' },
      { id: '11', type: 'service_worker', url: 'https://example.com', webSocketDebuggerUrl: 'ws://11' },
    ])
    expect(pages).toHaveLength(0)
  })

  it('缺 webSocketDebuggerUrl 的 page 不可附加 ⇒ 排除（硬判据）', () => {
    const pages = pickTargetPages([
      { id: '12', type: 'page', url: 'https://example.com' },
      { id: '13', type: 'page', url: 'https://example.com', webSocketDebuggerUrl: '' },
    ])
    expect(pages).toHaveLength(0)
  })

  it('非对象条目不炸', () => {
    expect(pickTargetPages([null, 'x', 42, undefined])).toEqual([])
  })

  it('多页面时保持原始顺序，供 pageUrlIncludes 选页', () => {
    const pages = pickTargetPages([
      { id: 'a', type: 'page', url: 'https://example.com/one', webSocketDebuggerUrl: 'ws://a' },
      { id: 'b', type: 'page', url: 'https://example.com/two?floating=slot', webSocketDebuggerUrl: 'ws://b' },
    ])
    expect(pages.map(p => p.id)).toEqual(['a', 'b'])
    expect(pages.find(p => p.rawUrl.includes('floating=slot'))?.id).toBe('b')
  })

  it('safeUrl 已脱敏（token 不外泄），rawUrl 保留原值', () => {
    const pages = pickTargetPages([
      { id: '1', type: 'page', url: 'http://127.0.0.1:9350/?token=secret', webSocketDebuggerUrl: 'ws://1' },
    ])
    expect(pages[0]!.safeUrl).toBe('http://127.0.0.1:9350/?token=<hidden>')
    expect(pages[0]!.rawUrl).toBe('http://127.0.0.1:9350/?token=secret')
  })

  it('历史名 pickCorumPages 仍然导出且与 pickTargetPages 等价（不打断既有 import）', () => {
    const targets = [
      { id: '1', type: 'page', url: 'https://example.com', webSocketDebuggerUrl: 'ws://1' },
      { id: '2', type: 'page', url: 'corumapp://startup/', webSocketDebuggerUrl: 'ws://2' },
    ]
    expect(pickCorumPages(targets)).toEqual(pickTargetPages(targets))
  })

  it('解析 /json/list 的 title（内置浏览器选页靠它）；缺失或非字符串时为空串，不臆造', () => {
    const pages = pickTargetPages([
      { id: '1', type: 'page', url: 'https://example.com', title: 'Example Domain', webSocketDebuggerUrl: 'ws://1' },
      { id: '2', type: 'page', url: 'https://other.test', webSocketDebuggerUrl: 'ws://2' },
      { id: '3', type: 'page', url: 'https://x.test', title: 42, webSocketDebuggerUrl: 'ws://3' },
    ])
    expect(pages.map(p => p.title)).toEqual(['Example Domain', '', ''])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 内置浏览器 target 的默认排除（2026-12）
//
// 内置浏览器（desktop 壳的 WebContentsView）与主界面**同端口**，在 /json/list 里是
// 一个独立 page target。旧默认选页取「第一个非 floating 页」—— 内置浏览器先建时
// 自动化会跑到 example.com 里去，主界面被抢且用户毫无察觉。故默认选页排除它，
// 要操作它就显式给 pageTitleIncludes / pageUrlIncludes / pageId。
// ─────────────────────────────────────────────────────────────────────────────

describe('excludeBuiltinBrowserPages', () => {
  const PAGES = pickTargetPages([
    { id: 'builtin', type: 'page', url: 'https://example.com', title: 'Example Domain', webSocketDebuggerUrl: 'ws://b' },
    { id: 'main', type: 'page', url: 'http://127.0.0.1:9350/?token=x', title: 'DeepSeek Harness', webSocketDebuggerUrl: 'ws://m' },
  ])

  it('排除集命中时把内置浏览器页剔掉，顺序不变', () => {
    expect(excludeBuiltinBrowserPages(PAGES, ['builtin']).map(p => p.id)).toEqual(['main'])
  })

  it('不传 / 传空数组 / 传空串 = 不排除（退化为旧行为）', () => {
    expect(excludeBuiltinBrowserPages(PAGES).map(p => p.id)).toEqual(['builtin', 'main'])
    expect(excludeBuiltinBrowserPages(PAGES, []).map(p => p.id)).toEqual(['builtin', 'main'])
    expect(excludeBuiltinBrowserPages(PAGES, ['']).map(p => p.id)).toEqual(['builtin', 'main'])
  })

  it('排除集里的 id 不存在时不误伤任何页', () => {
    expect(excludeBuiltinBrowserPages(PAGES, ['not-there']).map(p => p.id)).toEqual(['builtin', 'main'])
  })
})

describe('readBuiltinBrowserTargetIds', () => {
  /** 临时 home：只放 run/builtin-browser.json。 */
  function withHome(record: string | null, run: (home: string) => void): void {
    const home = mkdtempSync(join(tmpdir(), 'corum-builtin-browser-'))
    try {
      if (record !== null) {
        mkdirSync(join(home, 'run'), { recursive: true })
        writeFileSync(join(home, 'run', 'builtin-browser.json'), record, 'utf8')
      }
      run(home)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }

  it('读到记录里的 targetId', () => {
    withHome(JSON.stringify({ targetId: 'ABC123', url: 'https://example.com', title: 'Example Domain' }), home => {
      expect(readBuiltinBrowserTargetIds({ CORUM_HOME: home }, home)).toEqual(['ABC123'])
    })
  })

  it('没开内置浏览器（无记录）⇒ 空数组（不猜）', () => {
    withHome(null, home => {
      expect(readBuiltinBrowserTargetIds({ CORUM_HOME: home }, home)).toEqual([])
    })
  })

  it('记录损坏 / 缺 targetId / 类型不对 ⇒ 空数组（读不到不等于没有，但也不臆造 id）', () => {
    for (const bad of ['{ not json', JSON.stringify({ url: 'x' }), JSON.stringify({ targetId: 42 }), 'null']) {
      withHome(bad, home => {
        expect(readBuiltinBrowserTargetIds({ CORUM_HOME: home }, home)).toEqual([])
      })
    }
  })

  it('CORUM_HOME 缺席时回落 DSH_HOME', () => {
    withHome(JSON.stringify({ targetId: 'FROM-DSH' }), home => {
      expect(readBuiltinBrowserTargetIds({ DSH_HOME: home }, home)).toEqual(['FROM-DSH'])
    })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// connectSession 的选页优先级（默认排除内置浏览器 / 显式点名优先）
//
// connectSession 真连 WebSocket，单测里无法直连；这里用 `vi.mock('ws')` 把 socket
// 换成一个**记录构造参数、立刻 error 的假实现** —— `openSocket` 传给
// `new WebSocket(url)` 的那个 ws 地址就是「被选中的 target」，是选页判据唯一可断言
// 的证据（错误消息里只有 ECONNREFUSED，不带页面 URL）。
// ─────────────────────────────────────────────────────────────────────────────

vi.mock('ws', () => {
  /** 记录被构造的 ws 地址（测试侧经 `__created` 读）。 */
  const created: string[] = []
  class FakeWebSocket {
    constructor(url: string) { created.push(url) }
    /** 挂监听后立刻（异步）触发 error ⇒ openSocket reject，不真连任何端口。 */
    on(event: string, handler: (...args: unknown[]) => void): this {
      if (event === 'error') queueMicrotask(() => { handler(new Error('fake connect refused')) })
      return this
    }
    send(): void {}
    close(): void {}
    terminate(): void {}
  }
  return { default: FakeWebSocket, __created: created }
})

describe('connectSession 选页', () => {
  const TARGETS = [
    { id: 'builtin', type: 'page', url: 'https://example.com', title: 'Example Domain', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/builtin' },
    { id: 'main', type: 'page', url: 'http://127.0.0.1:9350/?token=secret', title: 'DeepSeek Harness', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/main' },
    { id: 'float', type: 'page', url: 'http://127.0.0.1:9350/?floating=corum.editor', title: 'float', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/float' },
  ]

  /** 跑一次 connectSession，返回它最终选中的 target id（假 socket 必然让建连失败）。 */
  async function pickedId(options: Parameters<typeof connectSession>[1]): Promise<string> {
    const { __created } = await import('ws') as unknown as { __created: string[] }
    __created.length = 0
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(TARGETS)))
    try {
      await connectSession(9350, { ...options, connectTimeoutMs: 200 })
      throw new Error('connectSession 竟然连上了（本用例只验选页）')
    } catch (error) {
      const url = __created[0]
      if (url === undefined) throw error
      return url.slice(url.lastIndexOf('/') + 1)
    } finally {
      fetchMock.mockRestore()
    }
  }

  it('缺省选页排除内置浏览器 target（主界面不被抢）', async () => {
    expect(await pickedId({ excludePageIds: ['builtin'] })).toBe('main')
  })

  it('缺省选页仍避开浮窗（内置页被排除后取第一个非 floating 页）', async () => {
    expect(await pickedId({ excludePageIds: ['builtin'] })).not.toBe('float')
  })

  it('不传排除集时缺省取第一个非浮窗页（内置页先建 ⇒ 旧行为会抢主界面，此处钉住对比）', async () => {
    expect(await pickedId({ excludePageIds: [] })).toBe('builtin')
  })

  it('全部候选都被排除时回落第一个（宁可连内置页，也不报「找不到页面」）', async () => {
    expect(await pickedId({ excludePageIds: ['builtin', 'main', 'float'] })).toBe('builtin')
  })

  it('pageTitleIncludes 显式点名内置浏览器页（显式指定优先于默认排除）', async () => {
    expect(await pickedId({ pageTitleIncludes: 'Example Domain', excludePageIds: ['builtin'] })).toBe('builtin')
  })

  it('pageId 显式点名内置浏览器页（显式指定优先于默认排除）', async () => {
    expect(await pickedId({ pageId: 'builtin', excludePageIds: ['builtin'] })).toBe('builtin')
  })

  it('pageUrlIncludes 优先级最高（既有语义不变）', async () => {
    expect(await pickedId({ pageUrlIncludes: 'floating=', excludePageIds: ['builtin'] })).toBe('float')
  })

  it('pageTitleIncludes 找不到时如实报 page-not-found（不静默回落默认页）', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(TARGETS)))
    try {
      await expect(connectSession(9350, { pageTitleIncludes: '不存在的标题' }))
        .rejects.toMatchObject({ code: 'cdp/page-not-found' })
    } finally {
      fetchMock.mockRestore()
    }
  })
})
