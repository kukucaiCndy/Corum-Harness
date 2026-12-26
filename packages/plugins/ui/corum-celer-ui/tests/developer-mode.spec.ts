/**
 * 开发者模式存储口径（2026-12-25 统一）。
 *
 * 事故形态：旧壳 ide-shell 读写 `'1'`/`'0'`，celer 设置页读写 `'true'`/`'false'`
 * —— 同一个 localStorage key 两套口径 ⇒ 在 celer 设置里打开开发者模式后，
 * 轨迹按钮门禁（读 `'1'`）仍为 false ⇒ 「开了却不生效」。
 *
 * 现在两套都读得到；写统一 `'1'`/`'0'`（与旧壳同口径，双壳互认）。
 */
import { describe, expect, it, beforeEach } from 'vitest'
import { getDeveloperMode, setDeveloperMode, DEVELOPER_MODE_KEY } from '../src/client/developer-mode.ts'

// jsdom / node 无 localStorage 时用 map 兜底
const store = new Map<string, string>()
const fakeStorage = {
  getItem: (k: string) => (store.has(k) ? store.get(k) : null),
  setItem: (k: string, v: string) => { store.set(k, v) },
  removeItem: (k: string) => { store.delete(k) },
  clear: () => { store.clear() },
  key: () => null,
  length: 0,
}
;(globalThis as unknown as { localStorage: unknown }).localStorage = fakeStorage

describe('开发者模式（存储口径统一）', () => {
  beforeEach(() => { store.clear() })

  it('读 "1" 为开（旧壳口径）', () => {
    store.set(DEVELOPER_MODE_KEY, '1')
    expect(getDeveloperMode()).toBe(true)
  })

  it('读 "true" 为开（celer 设置页历史口径）', () => {
    store.set(DEVELOPER_MODE_KEY, 'true')
    expect(getDeveloperMode()).toBe(true)
  })

  it('读 "0" / "false" / 未设置为关', () => {
    store.set(DEVELOPER_MODE_KEY, '0')
    expect(getDeveloperMode()).toBe(false)
    store.set(DEVELOPER_MODE_KEY, 'false')
    expect(getDeveloperMode()).toBe(false)
    store.clear()
    expect(getDeveloperMode()).toBe(false)
  })

  it('写用 "1"/"0"（与旧壳同口径）', () => {
    setDeveloperMode(true)
    expect(store.get(DEVELOPER_MODE_KEY)).toBe('1')
    setDeveloperMode(false)
    expect(store.get(DEVELOPER_MODE_KEY)).toBe('0')
  })

  it('set → get 往返一致', () => {
    setDeveloperMode(true)
    expect(getDeveloperMode()).toBe(true)
    setDeveloperMode(false)
    expect(getDeveloperMode()).toBe(false)
  })
})
