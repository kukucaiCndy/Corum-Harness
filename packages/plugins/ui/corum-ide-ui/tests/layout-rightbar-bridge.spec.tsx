/**
 * LayoutController ↔ 官方 rightbar 面 / corum details 抽屉的**真行为**测试（2026-10-29 重写）。
 *
 * ## 修的是什么（上一版 worker 的三个缺陷，全部由本文件锁住）
 *
 * ① **陈旧快照**：上一版在 `openDetails`/`closeDetails` 里改本地布尔。但 store 的
 *    `details` 还能被**绕过 LayoutController** 的路径改写（AppFrame 的 backdrop
 *    点击、会话切换复位、官方 DetailsPanel 关闭按钮都直接调 store action）。
 *    现方案：镜像的唯一写点是 `reportDetailsOpen`（AppFrame 把 store 真值回送），
 *    本文件用**真实 store 实例**验证「外部写 → 报告 → 镜像与订阅者同步」。
 * ② **假映射**：上一版 `openRightbar(track, fullscreen)` 注释写「映射到宽度」但参数
 *    全忽略。现方案：官方只支持 docked 呈现（track=true, fullscreen=false），
 *    其余**不打开**、只告警一次（`rightbarCapability` 声明能力）。
 * ③ **panelInfo 语义错**：上一版把 details 开合塞进 `activePanelId: 'details'`。
 *    官方 `activePanelId` 是**中央主面板选择**（null = Conversation），
 *    `ui-sidebar-right` 正用它决定会话级右栏内容是否显示 ⇒ 塞 'details' 会让官方
 *    右栏隐藏自己的内容。现方案：恒 null（frozen 引用、永不广播），details 开合
 *    走独立镜像面 `detailsSnapshot()`。
 *
 * ## 用什么测
 *
 * 真实 `createLayoutStore().create()`（官方 `@deepseek-ai/dsh-client-store` 引擎）
 * + 真实 `LayoutController`。没有任何手写 mock store——`attachPanels` 收到的就是
 * 引擎烘焙后的 bound actions，与 AppFrame 运行时拿到的同一形态。
 *
 * ## 2026-11-13 追加：右栏**渲染契约**（历史缺陷：右栏整块渲染不出）
 *
 * 官方 `ui-sidebar-right` 的 `RightbarRoot({ usePanelInfo, useViews, ...props })`
 * 一旦拿到 undefined 就抛 `TypeError: usePanelInfo is not a function`。本文件后半
 * 用**真实静态渲染**（`renderToStaticMarkup` + 官方同名解构形态的假 RightbarRoot）
 * 钉住三件事：
 *   ① `LayoutController.panelInfo`（= 壳 provide 进标准面的**唯一**数据源）能直接
 *      当 uSES 选择器钩子用，官方 `activePanelId === null` 判据得 `true`；
 *   ② owner 面（`rightbarOwnerProps`）给出官方三格真实几何（不是 `undefinedpx`）；
 *   ③ 反向对照：**不传 usePanelInfo 就抛**——证明 ①② 的绿不是假绿；
 *   ④ 源码不变式：AppFrame 用 `rightbarOwnerProps(frameWidth)` 渲染右栏（不是 `{}`），
 *      index.tsx 用 `provideRoot({ hooks: { panelInfo } })` 交出同一源，且**两处都不
 *      自造 views 源**（owner 面优先级最高，自造等于覆盖真源 ⇒ 空右栏）。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { LayoutController } from '../src/client/service.ts'
import { rightbarOwnerProps } from '../src/client/rightbar-owner.ts'
import { DETAILS_DEFAULT, createLayoutStore } from '../src/client/stores.ts'

/**
 * 造一台「真壳」：真实 store 实例 + 真 LayoutController + 一次初始报告。
 * @returns 控制器、store 真值读/写面、以及模拟 AppFrame 报告的函数。
 */
function harness() {
  const instance = createLayoutStore().create()
  const ctrl = new LayoutController()
  ctrl.attachPanels(instance.actions)
  // AppFrame 挂载后的首次报告（真实初值）。
  ctrl.reportDetailsOpen(instance.getSnapshot().details > 0)
  return {
    ctrl,
    instance,
    /** store 真值（测试断言用）。 */
    detailsWidth: () => instance.getSnapshot().details,
    /** 模拟 AppFrame 的 useLayoutEffect 报告（订阅真值 → 回送镜像）。 */
    reportFromStore: () => { ctrl.reportDetailsOpen(instance.getSnapshot().details > 0) },
  }
}

describe('LayoutController — panelInfo（官方语义：中央主面板选择）', () => {
  it('activePanelId 恒 null：Conversation 永远是中央面，不塞 details', () => {
    const { ctrl } = harness()
    expect(ctrl.panelInfo.getSnapshot()).toEqual({ activePanelId: null })
    // details 抽屉开着也必须仍是 null —— 两者是不同语义的轴。
    ctrl.openDetails()
    expect(ctrl.panelInfo.getSnapshot()).toEqual({ activePanelId: null })
  })

  it('getSnapshot 引用稳定（uSES：不变时不换引用）+ frozen', () => {
    const { ctrl } = harness()
    const a = ctrl.panelInfo.getSnapshot()
    const b = ctrl.panelInfo.getSnapshot()
    expect(b).toBe(a)
    expect(Object.isFrozen(a)).toBe(true)
  })

  it('subscribe 登记后永不广播（该值在本壳里不可能变化），退订幂等', () => {
    const { ctrl } = harness()
    const listener = vi.fn()
    const off = ctrl.panelInfo.subscribe(listener)
    ctrl.openDetails()
    ctrl.closeDetails()
    expect(listener).not.toHaveBeenCalled()
    off()
    off() // 退订两次不抛
  })
})

describe('LayoutController — detailsSnapshot（真 store 的开合镜像）', () => {
  it('初始打开状态：store 初值 details=0 ⇒ 镜像 open=false（AppFrame 首次报告后）', () => {
    const { ctrl, detailsWidth } = harness()
    expect(detailsWidth()).toBe(0)
    expect(ctrl.detailsSnapshot().getSnapshot()).toEqual({ open: false })
  })

  it('store 初值已是开（外部先写）时，首次报告即读出真实初值，而不是本地默认 false', () => {
    const ctrl = new LayoutController()
    const instance = createLayoutStore().create()
    instance.actions.openDetails() // 挂载前就开着（resume 场景）
    ctrl.attachPanels(instance.actions)
    ctrl.reportDetailsOpen(instance.getSnapshot().details > 0)
    expect(ctrl.detailsSnapshot().getSnapshot()).toEqual({ open: true })
  })

  it('openDetails 真的写 store（宽度 = DETAILS_DEFAULT），报告后镜像开 + 订阅者收到一次', () => {
    const { ctrl, detailsWidth, reportFromStore } = harness()
    const listener = vi.fn()
    ctrl.detailsSnapshot().subscribe(listener)

    ctrl.openDetails()
    expect(detailsWidth()).toBe(DETAILS_DEFAULT)

    reportFromStore()
    expect(ctrl.detailsSnapshot().getSnapshot()).toEqual({ open: true })
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('★外部关闭（绕过 LayoutController 直接调 store action）也同步镜像并广播', () => {
    const { ctrl, instance, detailsWidth, reportFromStore } = harness()
    ctrl.openDetails()
    reportFromStore()
    expect(ctrl.detailsSnapshot().getSnapshot().open).toBe(true)

    const listener = vi.fn()
    ctrl.detailsSnapshot().subscribe(listener)

    // 这条就是 AppFrame backdrop 点击 / 会话切换复位的真实写法：
    // 改的是 store，LayoutController 完全不知情。
    instance.actions.closeDetails()
    expect(detailsWidth()).toBe(0)
    reportFromStore()

    expect(ctrl.detailsSnapshot().getSnapshot(), '外部关闭后镜像必须为关').toEqual({ open: false })
    expect(listener, '外部关闭也必须广播').toHaveBeenCalledTimes(1)
  })

  it('★外部打开（绕过 LayoutController）同样同步', () => {
    const { ctrl, instance, reportFromStore } = harness()
    const listener = vi.fn()
    ctrl.detailsSnapshot().subscribe(listener)
    instance.actions.openDetails()
    reportFromStore()
    expect(ctrl.detailsSnapshot().getSnapshot()).toEqual({ open: true })
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('幂等：重复报告同值 → 不换引用、不广播', () => {
    const { ctrl, reportFromStore } = harness()
    ctrl.openDetails()
    reportFromStore()
    const snap = ctrl.detailsSnapshot().getSnapshot()
    const listener = vi.fn()
    ctrl.detailsSnapshot().subscribe(listener)

    reportFromStore()
    reportFromStore()

    expect(ctrl.detailsSnapshot().getSnapshot()).toBe(snap)
    expect(listener).not.toHaveBeenCalled()
  })

  it('重复 openDetails 幂等（store action 自身不重写宽度，镜像只广播一次）', () => {
    const { ctrl, detailsWidth, reportFromStore } = harness()
    const listener = vi.fn()
    ctrl.detailsSnapshot().subscribe(listener)
    ctrl.openDetails()
    ctrl.openDetails()
    reportFromStore()
    expect(detailsWidth()).toBe(DETAILS_DEFAULT)
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('closeDetails 真的写 store（宽度归 0）', () => {
    const { ctrl, detailsWidth, reportFromStore } = harness()
    ctrl.openDetails()
    reportFromStore()
    ctrl.closeDetails()
    expect(detailsWidth()).toBe(0)
    reportFromStore()
    expect(ctrl.detailsSnapshot().getSnapshot()).toEqual({ open: false })
  })

  it('订阅者在自己回调里退订不会打乱广播（快照遍历）', () => {
    const { ctrl, reportFromStore } = harness()
    const second = vi.fn()
    const off = ctrl.detailsSnapshot().subscribe(() => { off() })
    ctrl.detailsSnapshot().subscribe(second)
    ctrl.openDetails()
    reportFromStore()
    expect(second).toHaveBeenCalledTimes(1)
  })
})

describe('LayoutController — openRightbar/closeRightbar（能力受限的真桥）', () => {
  it('能力声明：只支持 docked（track=true, fullscreen=false）', () => {
    const { ctrl } = harness()
    expect(ctrl.rightbarCapability).toEqual({ track: true, fullscreen: false })
  })

  it('docked 报告（track=true, fullscreen=false）→ 真的打开抽屉', () => {
    const { ctrl, detailsWidth, reportFromStore } = harness()
    ctrl.openRightbar(true, false)
    expect(detailsWidth()).toBe(DETAILS_DEFAULT)
    reportFromStore()
    expect(ctrl.detailsSnapshot().getSnapshot()).toEqual({ open: true })
  })

  it('★fullscreen 报告不伪映射：不打开抽屉，只告警一次（同签名）', () => {
    const { ctrl, detailsWidth } = harness()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      ctrl.openRightbar(true, true)
      ctrl.openRightbar(true, true) // 同签名第二次不再刷日志
      expect(detailsWidth(), 'fullscreen 不在能力内 ⇒ store 不得被写').toBe(0)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]?.[0])).toContain('track=true,fullscreen=true')
    } finally { warn.mockRestore() }
  })

  it('★无轨道报告（track=false）同样不打开、不伪映射', () => {
    const { ctrl, detailsWidth } = harness()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      ctrl.openRightbar(false, false)
      ctrl.openRightbar(false, true) // 不同签名 ⇒ 再告警一次
      expect(detailsWidth()).toBe(0)
      expect(warn).toHaveBeenCalledTimes(2)
    } finally { warn.mockRestore() }
  })

  it('closeRightbar → 真的关闭抽屉（store 宽度归 0）', () => {
    const { ctrl, detailsWidth, reportFromStore } = harness()
    ctrl.openRightbar(true, false)
    reportFromStore()
    ctrl.closeRightbar()
    expect(detailsWidth()).toBe(0)
    reportFromStore()
    expect(ctrl.detailsSnapshot().getSnapshot()).toEqual({ open: false })
  })
})

describe('LayoutController — 未 attach（boot 前 / 纯单元）', () => {
  it('openDetails/closeDetails/openRightbar/closeRightbar 都不抛（无可写的 store）', () => {
    const ctrl = new LayoutController()
    expect(() => { ctrl.openDetails() }).not.toThrow()
    expect(() => { ctrl.closeDetails() }).not.toThrow()
    expect(() => { ctrl.openRightbar(true, false) }).not.toThrow()
    expect(() => { ctrl.closeRightbar() }).not.toThrow()
    // 镜像不因「写失败」而虚报：仍是关（store 初值）。
    expect(ctrl.detailsSnapshot().getSnapshot()).toEqual({ open: false })
    expect(ctrl.panelInfo.getSnapshot()).toEqual({ activePanelId: null })
  })

  it('reportDetailsOpen 在未 attach 时也生效（纯镜像面，不依赖 store）', () => {
    const ctrl = new LayoutController()
    ctrl.reportDetailsOpen(true)
    expect(ctrl.detailsSnapshot().getSnapshot()).toEqual({ open: true })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 右栏**渲染契约**（2026-11-13：TypeError: usePanelInfo is not a function）
// ─────────────────────────────────────────────────────────────────────────────

/** uSES 快照源（框架给宿主的是**裸**源，钩子由框架合成——与运行时同形）。 */
interface SnapshotSource<T> {
  getSnapshot(): T
  subscribe(fn: () => void): () => void
}

/**
 * 把裸快照源合成成官方形态的**选择器钩子**（与渲染器 `observableHook` 同语义）。
 * @param source - 裸源（getSnapshot + subscribe）。
 * @returns `useXxx(selector)` 形态的选择器钩子。
 */
function bindSelectorHook<T>(source: SnapshotSource<T>) {
  return function useBound<S>(selector: (value: T) => S): S {
    const read = (): S => selector(source.getSnapshot())
    return useSyncExternalStore(source.subscribe, read, read)
  }
}

/** 官方 `SidebarSessionViewSnapshot` 的最小同形面（本壳只用 sessionId）。 */
interface FakeView {
  readonly sessionId: string
}

/** 官方 `RightbarRoot` 的 props 里本文件关心的那部分（签名与 d.ts 一致）。 */
interface FakeRightbarRootProps {
  usePanelInfo: (selector: (info: { activePanelId: string | null }) => boolean) => boolean
  useViews: (selector: (views: readonly FakeView[]) => readonly FakeView[]) => readonly FakeView[]
  width: number
  viewportWidth: number
  canShow: boolean
}

/**
 * 官方 `RightbarRoot` 的同形假件：**照抄它的解构与调用**（0.2.1-rc.3
 * `lib/client.js` 的 `function RightbarRoot({ usePanelInfo, useViews, ...props })`）。
 * 传 undefined 就抛同一句 `usePanelInfo is not a function`——这就是反向对照。
 * @param props - 官方 props 面的假件。
 * @returns 右栏 DOM（每个 view 一支，宽度写成官方那支 `width px`）。
 */
function FakeOfficialRightbarRoot(props: FakeRightbarRootProps): ReactNode {
  const { usePanelInfo, useViews } = props
  const visible = usePanelInfo(info => info.activePanelId === null)
  const views = useViews(value => value)
  return createElement(
    'div',
    {
      'data-fake-rightbar': '',
      'data-visible': String(visible),
      'data-can-show': String(props.canShow),
      'data-viewport': `${props.viewportWidth}px`,
    },
    views.map(view => createElement('div', {
      key: view.sessionId,
      'data-view': view.sessionId,
      // 官方 RightbarSeat 就是这样拼的：`--dsh-sidebar-width: ${width}px`。
      'data-width': `${props.width}px`,
    })),
  )
}

describe('rightbar 渲染契约 — 官方 RightbarRoot 拿到的必须是真钩子 + 真几何', () => {
  it('★壳 provide 的 panelInfo 源当钩子用：activePanelId===null ⇒ visible=true，且不抛', () => {
    const ctrl = new LayoutController()
    const views: SnapshotSource<readonly FakeView[]> = {
      getSnapshot: () => [{ sessionId: 'sess-a' }],
      subscribe: () => () => {},
    }
    const html = renderToStaticMarkup(createElement(FakeOfficialRightbarRoot, {
      ...rightbarOwnerProps(1400),
      usePanelInfo: bindSelectorHook(ctrl.panelInfo),
      useViews: bindSelectorHook(views),
    }))
    expect(html, '会话子树必须渲染（不是空右栏）').toContain('data-view="sess-a"')
    expect(html, 'panelInfo 判据：中央主面板恒 Conversation ⇒ 右栏可见').toContain('data-visible="true"')
    // 官方几何：1400 * 0.45 = 630，落在 [300, 1400*0.7] 内。
    expect(html, '面板宽必须是真实像素（此前是 undefinedpx）').toContain('data-width="630px"')
    expect(html).toContain('data-viewport="1400px"')
    expect(html).toContain('data-can-show="true"')
  })

  it('★反向对照：不给 usePanelInfo 就是原缺陷形态（渲染直接抛 TypeError）', () => {
    const views: SnapshotSource<readonly FakeView[]> = {
      getSnapshot: () => [{ sessionId: 'sess-a' }],
      subscribe: () => () => {},
    }
    expect(() => renderToStaticMarkup(createElement(FakeOfficialRightbarRoot, {
      ...rightbarOwnerProps(1400),
      // 缺 usePanelInfo —— 正是 IDE 模式禁用 ui-layout 后标准面缺席的形态。
      usePanelInfo: undefined as never,
      useViews: bindSelectorHook(views),
    }))).toThrow(/usePanelInfo is not a function/)
  })

  it('owner 面口径 = 官方 computeColumns 右列段（容不下则 width=0 / canShow=false）', () => {
    expect(rightbarOwnerProps(0), '未测量').toEqual({ width: 0, viewportWidth: 0, canShow: false })
    expect(rightbarOwnerProps(Number.NaN), '非数按未测量').toEqual({ width: 0, viewportWidth: 0, canShow: false })
    // 600 - 400 = 200 < 300 ⇒ 容不下。
    expect(rightbarOwnerProps(600)).toEqual({ width: 0, viewportWidth: 600, canShow: false })
    // 700：available=300、pref=315，但 `min(available, …)` 收在 300（官方同式）。
    expect(rightbarOwnerProps(700)).toEqual({ width: 300, viewportWidth: 700, canShow: true })
    // 1000：pref=450（上限 700）⇒ 450。
    expect(rightbarOwnerProps(1000)).toEqual({ width: 450, viewportWidth: 1000, canShow: true })
    // 3000：pref=1350（上限 2100、下限 300）⇒ 1350。
    expect(rightbarOwnerProps(3000)).toEqual({ width: 1350, viewportWidth: 3000, canShow: true })
  })

  it('★源码不变式：AppFrame 传 owner 面、index.tsx 交出 panelInfo、两处都不自造 views', () => {
    const frame = readFileSync(join(import.meta.dirname, '../src/client/AppFrame.tsx'), 'utf8')
    expect(frame, '右栏必须由 rightbarOwnerProps 给几何').toContain("renderSlot('rightbar', rightbarOwnerProps(frameWidth))")
    expect(frame, '不得退回空 owner 面').not.toMatch(/renderSlot\('rightbar',\s*\{\s*\}\)/)

    const plugin = readFileSync(join(import.meta.dirname, '../src/client/index.tsx'), 'utf8')
    expect(plugin, 'panelInfo 必须 provide 进标准面（官方同一数据源）')
      .toContain('provideRoot({ hooks: { panelInfo: layout.panelInfo } })')
    // views 是 ui-sidebar-right 自己的 inject 面；owner 面优先级最高，自造即覆盖真源。
    expect(frame + plugin, '不得自造 views 源').not.toContain('useViews:')
  })
})
