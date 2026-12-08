/**
 * 插件中心入口的**能力判据**（公开独立版降级）。
 *
 * ## 为什么入口不能只看「有没有这一行」
 *
 * 设置中心的「插件中心」页（`plugin-center` section）是**纯触发面**：它只调
 * `layout.openPluginManager()`，真正渲染浮层的是可选包 `corum-ide-plugin-manager-ui`
 * ——而那个包不是槽位 occupant，是**对 `openPluginManager` 的订阅方**。
 * 公开发行组合里没有它 ⇒ 没有订阅方 ⇒ 那个入口点了毫无反应。用户口径是
 * **不要入口**（不是禁用按钮），所以设置壳要按「此刻有没有订阅方」过滤整行。
 *
 * 本文件钉住：
 *   ① `LayoutController.onOpenPluginManager` 的订阅/反订阅与能力快照同步翻转；
 *   ② 翻转只在语义变化时广播（不刷重渲染），且反订阅幂等；
 *   ③ 与服务接线时序无关（AppFrame 未挂载时订阅被缓冲，能力照样为 true）；
 *   ④ 设置壳真的按能力过滤 `plugin-center` 行、并收到这条源（源码守卫）。
 *
 * @module tests/plugin-manager-availability.spec
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'

import { LayoutController } from '../src/client/service.ts'

const CLIENT = fileURLToPath(new URL('../src/client/', import.meta.url))
const read = (rel: string): string => readFileSync(join(CLIENT, rel), 'utf8')

describe('LayoutController —— 插件中心 occupant 能力源', () => {
  it('没有订阅方（公开发行组合）⇒ 能力 false', () => {
    const layout = new LayoutController()
    expect(layout.pluginManagerAvailability().getSnapshot()).toBe(false)
  })

  it('订阅 ⇒ true 并通知一次；同一快照重复读稳定', () => {
    const layout = new LayoutController()
    const source = layout.pluginManagerAvailability()
    const onChange = vi.fn()
    source.subscribe(onChange)

    const dispose = layout.onOpenPluginManager(() => {})
    expect(source.getSnapshot()).toBe(true)
    expect(onChange).toHaveBeenCalledTimes(1)
    // 再读不产生新通知（快照没变）。
    expect(source.getSnapshot()).toBe(true)
    expect(onChange).toHaveBeenCalledTimes(1)
    dispose()
  })

  it('多个订阅方：第二个不重复广播，最后一个退订才回落 false', () => {
    const layout = new LayoutController()
    const source = layout.pluginManagerAvailability()
    const onChange = vi.fn()
    source.subscribe(onChange)

    const disposeA = layout.onOpenPluginManager(() => {})
    const disposeB = layout.onOpenPluginManager(() => {})
    expect(onChange).toHaveBeenCalledTimes(1) // false → true 只广播一次

    disposeA()
    expect(source.getSnapshot()).toBe(true) // 还有 B
    expect(onChange).toHaveBeenCalledTimes(1)

    disposeB()
    expect(source.getSnapshot()).toBe(false)
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('反订阅幂等：重复调用不会把计数减成负数、也不重复广播', () => {
    const layout = new LayoutController()
    const source = layout.pluginManagerAvailability()
    const onChange = vi.fn()
    source.subscribe(onChange)

    const dispose = layout.onOpenPluginManager(() => {})
    dispose()
    dispose()
    expect(source.getSnapshot()).toBe(false)
    expect(onChange).toHaveBeenCalledTimes(2) // true 一次、false 一次
  })

  it('能力与接线时序无关：AppFrame 未挂载时订阅进缓冲，能力仍为 true', () => {
    const layout = new LayoutController() // 未 attachGrid
    const dispose = layout.onOpenPluginManager(() => {})
    expect(layout.pluginManagerAvailability().getSnapshot()).toBe(true)
    dispose()
    expect(layout.pluginManagerAvailability().getSnapshot()).toBe(false)
  })

  it('退订后订阅者也确实被移除（信号面与能力面同进同出）', () => {
    const layout = new LayoutController()
    let received = 0
    const dispose = layout.onOpenPluginManager(() => { received++ })
    // grid 未接线时 openPluginManager 会抛（需要 AppFrame）；这里只验能力面收口。
    dispose()
    expect(received).toBe(0)
    expect(layout.pluginManagerAvailability().getSnapshot()).toBe(false)
  })
})

describe('接线守卫 —— 设置壳按能力过滤入口（不是禁用按钮）', () => {
  it('SettingsShell 在能力 false 时把 plugin-center 整行过滤掉', () => {
    const text = read('SettingsShell.tsx')
    expect(text).toContain("const PLUGIN_CENTER_SECTION_ID = 'plugin-center'")
    expect(text).toContain('usePluginManagerAvailable')
    // 判据唯一实现点 = 纯函数 visibleSettingsRows（SettingsShell 的 useMemo 与单测共用）。
    expect(text).toContain('row.id === PLUGIN_CENTER_SECTION_ID')
    // 壳确实把能力源传进那个纯函数（不是自己另写一份内联过滤）。
    expect(text).toMatch(/visibleSettingsRows\(allRows,\s*accountFace !== null,\s*pluginManagerAvailable\)/)
  })

  it('无账户服务时「账户」页回跳不开设置面板，普通设置页照旧', () => {
    const text = read('SettingsShell.tsx')
    // 判据在事件处理里：account + face === null ⇒ 直接 return（不 openSection）。
    expect(text).toMatch(/id === ACCOUNT_SECTION_ID && accountFace === null\)\s*return/)
  })

  it('index.tsx 把能力源注入设置壳（hooks.pluginManagerAvailable）', () => {
    const text = read('index.tsx')
    expect(text).toContain('pluginManagerAvailable: layout.pluginManagerAvailability()')
    // 且确实来自服务（不是 window 全局 / 模块级单例）。
    expect(read('service.ts')).toContain('pluginManagerAvailability(): PluginManagerAvailabilitySource')
    expect(read('service.ts')).not.toMatch(/window\.__\w*pluginManager/i)
  })

  it('能力判据的写点只有订阅/反订阅（没有别的写入口）', () => {
    const service = read('service.ts')
    const writers = service.match(/#pluginManagerSubscribers\.(add|delete)\(/g) ?? []
    expect(writers.length).toBe(2)
  })
})
