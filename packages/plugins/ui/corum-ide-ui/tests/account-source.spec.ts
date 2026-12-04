/**
 * 账户面**可选源**（`account-source.ts`）的可执行判据 + 壳入口的静态守卫。
 *
 * ## 为什么要有这一组（公开独立版降级）
 *
 * 旧实现把 `accountState` 写在 `index.tsx` 的**顶层 inject** 里：cordis 的 inject
 * 没有可选依赖形态（声明即硬依赖），于是没有 `@corum/corum-ui-account` 的发行组合
 * **整个 IDE 壳装不起来**。改成可选源之后，正确性全部压在四条行为上：
 *
 *   ① 初始无服务 ⇒ 两个面都返回 `null`（不是假服务、不是空壳对象）；
 *   ② 服务**晚装**（`internal/service` 事件到达）⇒ 严格重读后两个面都翻转；
 *   ③ 快照更新（服务自己的 view 变了）⇒ 经我们转发的订阅者被通知；
 *   ④ 实例**更换 / 卸载** ⇒ 旧实例的 view 订阅被退掉、快照回落 `null`
 *      （否则会继续读到已卸载实例的陈旧快照）。
 *
 * 这些都不需要真 cordis：源只依赖 `reflect.get` 与 `on('internal/service')`
 * 两面，测试用假对象驱动。
 *
 * 最后一段是**源码守卫**：顶层 inject 不含账户服务、严格读与事件监听确实存在、
 * 且公开壳没有 import 私有实现包（连 type import 都不新增）。
 *
 * @module tests/account-source.spec
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'

import {
  createOptionalAccountSource,
  type AccountSourceContext,
} from '../src/client/account-source.ts'
import type { AccountFace, AccountViewFace } from '../src/client/account-face.ts'

const CLIENT = fileURLToPath(new URL('../src/client/', import.meta.url))

/** 服务名：与实现包的 `ACCOUNT_STATE_SERVICE` 逐字一致（这里只为构造事件）。 */
const SERVICE = 'accountState'

/** 一份快照（字段值只需稳定可区分）。 */
function view(displayName: string): AccountViewFace {
  return {
    status: 'signedIn',
    profile: {
      id: 'u1',
      email: 'a@b.c',
      emailVerified: true,
      displayName,
      avatarUrl: null,
      bio: null,
      locale: 'zh-CN',
      role: 'user',
      publisherName: null,
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    cloudTier: 'unknown',
    error: null,
    message: null,
  }
}

/**
 * 假 `accountState` 服务：只有源真正用到的 `view` 面（uSES 契约）。
 * @param initial - 初始快照。
 * @returns 服务对象 + 驱动快照变化/观察订阅数的把手。
 */
function fakeService(initial: AccountViewFace) {
  let snapshot = initial
  const listeners = new Set<() => void>()
  const service = {
    view: {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
  }
  return {
    service: service as unknown as AccountFace,
    /** 服务侧快照变化（模拟 impl 包自己的 uSES 广播）。 */
    setView: (next: AccountViewFace) => {
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
    /** 该实例当前被多少个源订阅（用于断言「旧实例已退订」）。 */
    listenerCount: () => listeners.size,
  }
}

/**
 * 假 context：`reflect.get`（记录调用参数）+ `on('internal/service')`（可手动 emit）。
 */
function fakeContext() {
  const store: { value: unknown } = { value: undefined }
  const serviceEventListeners = new Set<(name: string, value: unknown) => void>()
  const reads: { name: string; strict: boolean | undefined }[] = []
  const ctx: AccountSourceContext = {
    reflect: {
      get: (name: string, strict?: boolean) => {
        reads.push({ name, strict })
        return store.value
      },
    },
    on: (_name, listener) => {
      serviceEventListeners.add(listener)
      return () => { serviceEventListeners.delete(listener) }
    },
  }
  return {
    ctx,
    store,
    reads,
    /** 模拟 cordis 的 `internal/service` 广播（value 传什么都不该被采信）。 */
    emitServiceEvent: (name: string, value?: unknown) => {
      for (const listener of [...serviceEventListeners]) listener(name, value)
    },
    serviceEventListenerCount: () => serviceEventListeners.size,
  }
}

describe('可选账户源 —— 无服务时如实降级', () => {
  it('初始无服务：两个面都返回 null，且读的是严格语义', () => {
    const fake = fakeContext()
    const source = createOptionalAccountSource(fake.ctx)

    expect(source.face.getSnapshot()).toBeNull()
    expect(source.view.getSnapshot()).toBeNull()
    // 严格读（strict=true）是「只拿 ACTIVE 实现」的唯一保证。
    expect(fake.reads).toEqual([{ name: SERVICE, strict: true }])
    source.dispose()
  })

  it('形状不合格的值（有 view 但无 uSES 方法）当作缺席，不是假服务', () => {
    const fake = fakeContext()
    fake.store.value = { view: { getSnapshot: 1 } }
    const source = createOptionalAccountSource(fake.ctx)
    expect(source.face.getSnapshot()).toBeNull()
    expect(source.view.getSnapshot()).toBeNull()
    source.dispose()
  })

  it('只处理账户服务的事件：别的服务名不触发重读、不通知', () => {
    const fake = fakeContext()
    const source = createOptionalAccountSource(fake.ctx)
    const onFace = vi.fn()
    source.face.subscribe(onFace)
    const readsBefore = fake.reads.length

    fake.store.value = fakeService(view('甲')).service
    fake.emitServiceEvent('layout', fake.store.value)

    expect(onFace).not.toHaveBeenCalled()
    expect(source.face.getSnapshot()).toBeNull()
    expect(fake.reads.length).toBe(readsBefore) // listener 按 name 过滤，未重读
    source.dispose()
  })
})

describe('可选账户源 —— 服务晚装 / 快照更新 / 换实例 / 卸载', () => {
  it('服务晚装（事件到达后严格重读）⇒ 两个面都翻转并通知', () => {
    const fake = fakeContext()
    const source = createOptionalAccountSource(fake.ctx)
    const onFace = vi.fn()
    const onView = vi.fn()
    source.face.subscribe(onFace)
    source.view.subscribe(onView)

    const impl = fakeService(view('甲'))
    fake.store.value = impl.service
    // ⚠️ 事件的 value 刻意传一个**假的**对象：实现只按 name 过滤 + 严格重读，
    // 事件携带的值（cordis 内部是非严格读的）不可信。
    fake.emitServiceEvent(SERVICE, { view: 'garbage' })

    expect(source.face.getSnapshot()).toBe(impl.service)
    expect(source.view.getSnapshot()).toEqual(view('甲'))
    expect(onFace).toHaveBeenCalledTimes(1)
    expect(onView).toHaveBeenCalledTimes(1)
    source.dispose()
  })

  it('服务侧快照更新 ⇒ 转发的订阅者被通知且读到新快照', () => {
    const fake = fakeContext()
    const impl = fakeService(view('甲'))
    fake.store.value = impl.service
    const source = createOptionalAccountSource(fake.ctx)

    const onView = vi.fn()
    source.view.subscribe(onView)
    impl.setView(view('乙'))

    expect(onView).toHaveBeenCalledTimes(1)
    expect(source.view.getSnapshot()).toEqual(view('乙'))
    source.dispose()
  })

  it('换实例 ⇒ 退订旧实例的 view、改订新实例（旧实例更新不再通知）', () => {
    const fake = fakeContext()
    const first = fakeService(view('甲'))
    fake.store.value = first.service
    const source = createOptionalAccountSource(fake.ctx)
    expect(first.listenerCount()).toBe(1)

    const onView = vi.fn()
    source.view.subscribe(onView)

    const second = fakeService(view('乙'))
    fake.store.value = second.service
    fake.emitServiceEvent(SERVICE, second.service)

    expect(source.face.getSnapshot()).toBe(second.service)
    expect(first.listenerCount()).toBe(0) // 旧实例已退订
    expect(second.listenerCount()).toBe(1)
    expect(onView).toHaveBeenLastCalledWith()

    // 旧实例之后的更新不得再影响本源（否则是「读到已换掉实例的陈旧快照」）。
    first.setView(view('甲·旧'))
    expect(source.view.getSnapshot()).toEqual(view('乙'))
    second.setView(view('丙'))
    expect(source.view.getSnapshot()).toEqual(view('丙'))
    source.dispose()
  })

  it('服务卸载 ⇒ 快照回落 null 并退订', () => {
    const fake = fakeContext()
    const impl = fakeService(view('甲'))
    fake.store.value = impl.service
    const source = createOptionalAccountSource(fake.ctx)
    const onView = vi.fn()
    source.view.subscribe(onView)

    fake.store.value = undefined
    fake.emitServiceEvent(SERVICE)

    expect(source.face.getSnapshot()).toBeNull()
    expect(source.view.getSnapshot()).toBeNull()
    expect(impl.listenerCount()).toBe(0)
    expect(onView).toHaveBeenCalledTimes(1)
    source.dispose()
  })

  it('同一实例的重复事件不产生多余通知（引用未变即静默）', () => {
    const fake = fakeContext()
    const impl = fakeService(view('甲'))
    fake.store.value = impl.service
    const source = createOptionalAccountSource(fake.ctx)
    const onFace = vi.fn()
    source.face.subscribe(onFace)

    fake.emitServiceEvent(SERVICE, impl.service)
    fake.emitServiceEvent(SERVICE, impl.service)
    expect(onFace).not.toHaveBeenCalled()
    source.dispose()
  })

  it('dispose ⇒ 退订服务事件与 view，快照回落 null', () => {
    const fake = fakeContext()
    const impl = fakeService(view('甲'))
    fake.store.value = impl.service
    const source = createOptionalAccountSource(fake.ctx)
    const onView = vi.fn()
    source.view.subscribe(onView)

    source.dispose()
    expect(impl.listenerCount()).toBe(0)
    expect(fake.serviceEventListenerCount()).toBe(0)
    expect(source.face.getSnapshot()).toBeNull()
    // 卸载后服务再变也不通知（订阅者集合已清空）。
    impl.setView(view('乙'))
    expect(onView).not.toHaveBeenCalled()
  })
})

describe('源码守卫 —— 顶层 inject 不再硬依赖账户服务', () => {
  /** 读本包 client 源。 */
  const readClient = (rel: string): string => readFileSync(join(CLIENT, rel), 'utf8')

  /** 去掉注释（`//` 与块注释）——文档里出现包名/服务名是合法的，判据只看代码。 */
  const stripComments = (text: string): string => text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')

  /** 取出 `export const inject = [...]` 的字面量内容。 */
  const injectLiteral = (): string => {
    const code = stripComments(readClient('index.tsx'))
    const match = /export const inject = \[([^\]]*)\]/.exec(code)
    expect(match).not.toBeNull()
    return match?.[1] ?? ''
  }

  it('顶层 inject 不含账户服务名（缺包时壳必须仍能激活）', () => {
    // 逐字 token 在这里拼出来：直接写进本文件会让审计 grep 命中测试自身。
    const name = `'${SERVICE}'`
    expect(injectLiteral()).not.toContain(name)
  })

  it('可选源用严格 reflect.get + internal/service 事件重读（无轮询）', () => {
    const text = readClient('account-source.ts')
    expect(text).toContain(`ctx.reflect.get(${['ACCOUNT', 'STATE', 'SERVICE'].join('_')}, true)`)
    expect(text).toContain(`'internal/service'`)
    // 不轮询：源里没有任何定时器。
    expect(text).not.toMatch(/setInterval|setTimeout/)
  })

  it('壳不再提供硬取服务面的 helper（旧 accountStateOf 已删除，且无 ctx 属性直读）', () => {
    // 旧写法 `accountStateOf(ctx)` 直接读 `ctx.accountState`，服务缺席时返回
    // undefined 却声明成 AccountFace；这类假非空签名一律不留（连注释都不用保留）。
    for (const rel of ['index.tsx', 'account-face.ts', 'AppFrame.tsx', 'SettingsShell.tsx']) {
      const text = readClient(rel)
      expect(text).not.toContain('accountStateOf')
      expect(text).not.toMatch(/\.accountState\b/)
    }
  })

  it('公开壳不 import 私有实现包（连 type import 都不出现）', () => {
    // 注释里提到包名是文档（说明「谁提供这个服务」），判据只看**代码**里的 import。
    const offenders = ['index.tsx', 'AppFrame.tsx', 'SettingsShell.tsx', 'account-source.ts', 'shell-contract.ts']
      .filter(rel => /@corum\/corum-ui-account/.test(stripComments(readClient(rel))))
    expect(offenders).toEqual([])
  })
})
