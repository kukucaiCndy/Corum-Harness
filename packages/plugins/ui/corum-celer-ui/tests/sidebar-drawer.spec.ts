/**
 * 侧栏抽屉状态机的守卫（`design.lib.pen` → `C · 框架 区域` ①④⑤ + ⑨-⑧）。
 *
 * 抽屉的渲染层要真 DOM 命中区（8px 热区、`app-region: drag` 吞鼠标事件），单测渲染不了；
 * 状态转移与平台入口选择是纯判据，收在 `sidebar-drawer.ts` 里测。
 *
 * @module @corum/corum-celer-ui/tests/sidebar-drawer
 */
import { describe, expect, it } from 'vitest'
import {
  INITIAL_DRAWER_STATE,
  clickCollapseEntry,
  collapseEntryKind,
  entryIsHoverTriggered,
  hoverEnter,
  hoverLeave,
  pin,
  sidebarOccupiesWidth,
  sidebarVisible,
  togglePin,
  unpin,
  type DrawerState,
} from '../src/client/sidebar-drawer.ts'

describe('初始状态', () => {
  it('默认钉住（设计稿 ① 是常态基准屏）', () => {
    expect(INITIAL_DRAWER_STATE).toEqual({ pinned: true, hoverOpen: false })
  })

  it('钉住时占宽且可见', () => {
    expect(sidebarOccupiesWidth(INITIAL_DRAWER_STATE)).toBe(true)
    expect(sidebarVisible(INITIAL_DRAWER_STATE)).toBe(true)
  })
})

describe('不变式 1：未钉住 = 不占宽度（悬浮覆盖不重排）', () => {
  it('未钉住收起 → 不占宽、不可见', () => {
    const s = unpin(INITIAL_DRAWER_STATE)
    expect(sidebarOccupiesWidth(s)).toBe(false)
    expect(sidebarVisible(s)).toBe(false)
  })

  it('未钉住但被悬停拉出 → 可见但**仍不占宽**（内容不重排）', () => {
    const s = hoverEnter(unpin(INITIAL_DRAWER_STATE))
    expect(sidebarVisible(s)).toBe(true)
    expect(sidebarOccupiesWidth(s)).toBe(false)
  })

  it('只有钉住才占宽', () => {
    const states: DrawerState[] = [
      { pinned: true, hoverOpen: false },
      { pinned: true, hoverOpen: true }, // 钉住时 hoverOpen 恒 false，但即便为 true 也占宽
      { pinned: false, hoverOpen: false },
      { pinned: false, hoverOpen: true },
    ]
    expect(states.map(sidebarOccupiesWidth)).toEqual([true, true, false, false])
  })
})

describe('togglePin（设计稿 ⑥ btn-pin 两态）', () => {
  it('钉住 → 未钉住：同时收起（设计稿没有「未钉住但展开」的中间态）', () => {
    expect(togglePin(INITIAL_DRAWER_STATE)).toEqual({ pinned: false, hoverOpen: false })
  })

  it('未钉住 → 钉住：清掉 hoverOpen', () => {
    const s = hoverEnter(unpin(INITIAL_DRAWER_STATE))
    expect(togglePin(s)).toEqual({ pinned: true, hoverOpen: false })
  })

  it('两次 toggle 回到原状', () => {
    expect(togglePin(togglePin(INITIAL_DRAWER_STATE))).toEqual(INITIAL_DRAWER_STATE)
  })

  it('不修改入参（纯函数）', () => {
    const before: DrawerState = { pinned: true, hoverOpen: false }
    togglePin(before)
    expect(before).toEqual({ pinned: true, hoverOpen: false })
  })
})

describe('pin / unpin 幂等', () => {
  it('已钉住时 pin 返回同一引用', () => {
    expect(pin(INITIAL_DRAWER_STATE)).toBe(INITIAL_DRAWER_STATE)
  })

  it('未钉住时 unpin 返回同一引用', () => {
    const s = unpin(INITIAL_DRAWER_STATE)
    expect(unpin(s)).toBe(s)
  })
})

describe('不变式 3：钉住与悬停正交', () => {
  it('钉住时 hoverEnter 不改变任何东西（返回同一引用）', () => {
    expect(hoverEnter(INITIAL_DRAWER_STATE)).toBe(INITIAL_DRAWER_STATE)
  })

  it('钉住时 hoverLeave 不改变任何东西', () => {
    expect(hoverLeave(INITIAL_DRAWER_STATE)).toBe(INITIAL_DRAWER_STATE)
  })

  it('未钉住时 hoverEnter 拉出', () => {
    expect(hoverEnter(unpin(INITIAL_DRAWER_STATE)).hoverOpen).toBe(true)
  })

  it('未钉住时 hoverLeave 收起', () => {
    const s = hoverEnter(unpin(INITIAL_DRAWER_STATE))
    expect(hoverLeave(s).hoverOpen).toBe(false)
  })

  it('已拉出时再 hoverEnter 返回同一引用', () => {
    const s = hoverEnter(unpin(INITIAL_DRAWER_STATE))
    expect(hoverEnter(s)).toBe(s)
  })

  it('已收起时 hoverLeave 返回同一引用', () => {
    const s = unpin(INITIAL_DRAWER_STATE)
    expect(hoverLeave(s)).toBe(s)
  })

  it('hover 不写回钉住位（来回悬停仍是未钉住）', () => {
    let s = unpin(INITIAL_DRAWER_STATE)
    s = hoverEnter(s)
    s = hoverLeave(s)
    s = hoverEnter(s)
    expect(s.pinned).toBe(false)
  })
})

describe('不变式 2：入口按平台二选一，绝不并存（设计稿 ⑨-⑧）', () => {
  it('macOS 未钉住 → 悬浮 logo', () => {
    const s = unpin(INITIAL_DRAWER_STATE)
    expect(collapseEntryKind(s, 'darwin')).toBe('hover-logo')
  })

  it('Win/Linux 未钉住 → 标题栏左上角 logo 按钮', () => {
    const s = unpin(INITIAL_DRAWER_STATE)
    expect(collapseEntryKind(s, 'win32')).toBe('titlebar-logo-button')
    expect(collapseEntryKind(s, 'linux')).toBe('titlebar-logo-button')
  })

  it('钉住时三平台都无收起入口（侧栏常驻）', () => {
    for (const p of ['darwin', 'win32', 'linux'] as const) {
      expect(collapseEntryKind(INITIAL_DRAWER_STATE, p)).toBe('none')
    }
  })

  it('任何一帧只有一个入口（不并存）', () => {
    const s = unpin(INITIAL_DRAWER_STATE)
    const kinds = (['darwin', 'win32', 'linux'] as const).map(p => collapseEntryKind(s, p))
    // ⑨-⑧：只有两种形态 —— macOS 悬浮 logo / Win·Linux 标题栏按钮；三平台都不是 none。
    expect(new Set(kinds)).toEqual(new Set(['hover-logo', 'titlebar-logo-button']))
    expect(kinds).not.toContain('none')
  })

  it('macOS 悬浮 logo 是悬停触发', () => {
    expect(entryIsHoverTriggered('hover-logo')).toBe(true)
  })

  it('Win/Linux logo 按钮不是悬停触发（点一下）', () => {
    expect(entryIsHoverTriggered('titlebar-logo-button')).toBe(false)
    expect(entryIsHoverTriggered('none')).toBe(false)
  })

  it('macOS 走 hoverEnter，Win/Linux 走 clickCollapseEntry', () => {
    const unpinned = unpin(INITIAL_DRAWER_STATE)
    // macOS：悬停只拉出，不钉住
    const mac = hoverEnter(unpinned)
    expect(mac).toEqual({ pinned: false, hoverOpen: true })
    // Win/Linux：点一下就是常驻
    const win = clickCollapseEntry(unpinned)
    expect(win).toEqual({ pinned: true, hoverOpen: false })
  })
})
