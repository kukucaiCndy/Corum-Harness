/**
 * 「上次选中的会话」渲染层侧的测试（#258）。
 *
 * 钉两件事：
 *   ① **判据** `shouldRestoreSelection`：列表未 `ready` 时**不能**判「不存在」
 *      （`pending` 阶段 `ids` 是空的，会把有效会话误杀）；id 不在列表里也不能恢复
 *      （记录可能是别的 home / 已删除的会话）；
 *   ② **能力接口** `persistLastSession` / `loadLastSession`：桥缺席、抛错、无记录
 *      一律降级（`false` / `null`），**绝不编造**。
 *
 * 真实服务行为（只试一次、用户操作后让路、订阅在 dispose 时退掉）由
 * `corum-navigation.spec.ts` 的服务级测试覆盖，这里只测纯判据与降级。
 */

import { describe, expect, it } from 'vitest'
import {
  loadLastSession, persistLastSession, shouldRestoreSelection,
  type LastSessionBridge,
} from '../src/client/last-session-store.ts'

/** 装上假的 `window.corumDesktop`（只给 last-session 两个方法）。 */
function mountBridge(bridge: LastSessionBridge | undefined): void {
  ;(globalThis as unknown as { window: unknown }).window = { corumDesktop: bridge }
}

// ── 判据 ────────────────────────────────────────────────────────────────────

describe('shouldRestoreSelection', () => {
  const ready = (ids: string[]) => ({ phase: 'ready', ids })

  it('★ 列表 ready 且 id 在列表里 ⇒ 恢复', () => {
    expect(shouldRestoreSelection('a', ready(['a', 'b']))).toBe(true)
  })

  it('★ 列表 pending ⇒ 不恢复（ids 是空的，判「不存在」会误杀有效会话）', () => {
    expect(shouldRestoreSelection('a', { phase: 'pending', ids: [] })).toBe(false)
  })

  it('★ id 不在列表里 ⇒ 不恢复（记录可能是别的 home / 已删除的会话）', () => {
    expect(shouldRestoreSelection('gone', ready(['a', 'b']))).toBe(false)
  })

  it('没有记录（undefined / 空串）⇒ 不恢复', () => {
    expect(shouldRestoreSelection(undefined, ready(['a']))).toBe(false)
    expect(shouldRestoreSelection('', ready(['a']))).toBe(false)
  })

  it('列表 ready 但为空 ⇒ 不恢复（真的一个会话都没有）', () => {
    expect(shouldRestoreSelection('a', ready([]))).toBe(false)
  })

  it('phase 是别的未知值 ⇒ 不恢复（fail-closed）', () => {
    expect(shouldRestoreSelection('a', { phase: 'weird', ids: ['a'] })).toBe(false)
  })
})

// ── 降级 ────────────────────────────────────────────────────────────────────

describe('persistLastSession / loadLastSession 降级', () => {
  it('桥缺席 ⇒ persist 返回 false、load 返回 null（不编造）', async () => {
    mountBridge(undefined)
    expect(await persistLastSession('a')).toBe(false)
    expect(await loadLastSession()).toBeNull()
  })

  it('方法缺失（老 preload）⇒ 同样降级', async () => {
    mountBridge({})
    expect(await persistLastSession('a')).toBe(false)
    expect(await loadLastSession()).toBeNull()
  })

  it('写入抛错 ⇒ false（记不住不该挡住用户切会话）', async () => {
    mountBridge({ setLastSession: async () => { throw new Error('boom') } })
    expect(await persistLastSession('a')).toBe(false)
  })

  it('读取抛错 ⇒ null（不猜）', async () => {
    mountBridge({ getLastSession: async () => { throw new Error('boom') } })
    expect(await loadLastSession()).toBeNull()
  })

  it('读到 null ⇒ null', async () => {
    mountBridge({ getLastSession: async () => null })
    expect(await loadLastSession()).toBeNull()
  })

  it('★ 读到字段非法的记录 ⇒ null（不让渲染层 retain 不存在的会话）', async () => {
    for (const bad of [{}, { sessionId: '' }, { sessionId: 5 }, { at: 1 }]) {
      mountBridge({ getLastSession: async () => bad as never })
      expect(await loadLastSession()).toBeNull()
    }
  })

  it('正常往返：写入成功 + 读回原值', async () => {
    let stored: { sessionId: string; at: number } | null = null
    const bridge: LastSessionBridge = {
      setLastSession: async (id) => { stored = id === '' ? null : { sessionId: id, at: 7 } },
      getLastSession: async () => stored,
    }
    mountBridge(bridge)
    expect(await persistLastSession('session-a')).toBe(true)
    expect(await loadLastSession()).toEqual({ sessionId: 'session-a', at: 7 })
  })

  it('清选择传空串（对应 clearSelection）', async () => {
    const calls: string[] = []
    mountBridge({ setLastSession: async (id) => { calls.push(id) } })
    expect(await persistLastSession('')).toBe(true)
    expect(calls).toEqual([''])
  })
})
