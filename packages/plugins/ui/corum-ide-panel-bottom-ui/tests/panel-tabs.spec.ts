/**
 * 底部面板 tab 组状态机的守卫（2026-12-19）。
 *
 * ## 为什么测纯函数而不是组件
 *
 * BottomPanel 挂真 xterm.js（`Terminal` / `FitAddon` / `ResizeObserver` /
 * `ctx.remote.$on` 推送），本仓组件测试工具链只有 `renderToStaticMarkup` ⇒ 渲染不了。
 * 设计稿 ⑦-④ 那条「切走再切回不丢 tab 选择与高度」是**状态转移**判据，与渲染无关，
 * 所以收在 `panel-tabs.ts` 里测（手法同
 * `corum-ide-sidebar-ui/tests/session-row-identity.spec.ts`）。
 *
 * @module @corum/corum-ide-panel-bottom-ui/tests/panel-tabs
 */
import { describe, expect, it } from 'vitest'
import {
  INITIAL_PANEL_TABS_STATE,
  PANEL_HEIGHT_DEFAULT,
  PANEL_HEIGHT_MAX,
  PANEL_HEIGHT_MIN,
  PANEL_TAB_IDS,
  PANEL_TAB_LABELS,
  clampPanelHeight,
  isPanelTabId,
  onPanelSwitch,
  resizePanel,
  restorePanelTabsState,
  selectPanelTab,
  type PanelTabsState,
} from '../src/client/panel-tabs.ts'

describe('tab 集合（封闭）', () => {
  it('三个内建 tab，顺序即 tab 条顺序（终端 / 输出 / 问题）', () => {
    expect(PANEL_TAB_IDS).toEqual(['terminal', 'output', 'problems'])
  })

  it('每个 tab 都有展示文案', () => {
    for (const id of PANEL_TAB_IDS) {
      expect(PANEL_TAB_LABELS[id]).toBeTruthy()
    }
  })

  it('isPanelTabId 只认已注册 id', () => {
    expect(isPanelTabId('terminal')).toBe(true)
    expect(isPanelTabId('output')).toBe(true)
    expect(isPanelTabId('problems')).toBe(true)
    expect(isPanelTabId('browser')).toBe(false)
    expect(isPanelTabId('')).toBe(false)
    expect(isPanelTabId(null)).toBe(false)
    expect(isPanelTabId(undefined)).toBe(false)
    expect(isPanelTabId(0)).toBe(false)
  })
})

describe('初始状态', () => {
  it('默认：终端 tab · 展开 · 150 高（设计稿 ⑧）', () => {
    expect(INITIAL_PANEL_TABS_STATE).toEqual({
      active: 'terminal',
      suspended: false,
      height: 150,
    })
  })

  it('设计稿默认高度就是 150（不是代码里的 minHeight 227）', () => {
    expect(PANEL_HEIGHT_DEFAULT).toBe(150)
  })
})

describe('clampPanelHeight', () => {
  it('落在区间内原样取整', () => {
    expect(clampPanelHeight(150)).toBe(150)
    expect(clampPanelHeight(200.4)).toBe(200)
    expect(clampPanelHeight(200.6)).toBe(201)
  })

  it('越界收敛到 [MIN, MAX]', () => {
    expect(clampPanelHeight(10)).toBe(PANEL_HEIGHT_MIN)
    expect(clampPanelHeight(-50)).toBe(PANEL_HEIGHT_MIN)
    expect(clampPanelHeight(99999)).toBe(PANEL_HEIGHT_MAX)
  })

  it('非有限数回落默认值（不回落 MIN：脏值不该让面板莫名变矮）', () => {
    expect(clampPanelHeight(Number.NaN)).toBe(PANEL_HEIGHT_DEFAULT)
    expect(clampPanelHeight(Number.POSITIVE_INFINITY)).toBe(PANEL_HEIGHT_DEFAULT)
    expect(clampPanelHeight(Number.NEGATIVE_INFINITY)).toBe(PANEL_HEIGHT_DEFAULT)
  })

  it('非数字回落默认值', () => {
    expect(clampPanelHeight('150')).toBe(PANEL_HEIGHT_DEFAULT)
    expect(clampPanelHeight(null)).toBe(PANEL_HEIGHT_DEFAULT)
    expect(clampPanelHeight(undefined)).toBe(PANEL_HEIGHT_DEFAULT)
    expect(clampPanelHeight({})).toBe(PANEL_HEIGHT_DEFAULT)
  })

  it('下限高于 tab 条（26）+ 最小内容高度', () => {
    expect(PANEL_HEIGHT_MIN).toBeGreaterThan(26)
  })
})

describe('selectPanelTab', () => {
  it('切到已注册 tab 改选择，其余字段不动', () => {
    const next = selectPanelTab(INITIAL_PANEL_TABS_STATE, 'problems')
    expect(next).toEqual({ active: 'problems', suspended: false, height: 150 })
  })

  it('选同一个 tab 返回同一引用（便于 === 判等、不触发重渲染）', () => {
    expect(selectPanelTab(INITIAL_PANEL_TABS_STATE, 'terminal')).toBe(INITIAL_PANEL_TABS_STATE)
  })

  it('非法 id 原样返回同一引用（封闭集合不变式）', () => {
    expect(selectPanelTab(INITIAL_PANEL_TABS_STATE, 'browser')).toBe(INITIAL_PANEL_TABS_STATE)
    expect(selectPanelTab(INITIAL_PANEL_TABS_STATE, null)).toBe(INITIAL_PANEL_TABS_STATE)
  })

  it('挂起时仍可改选择（挂起只冻结渲染，不冻结状态）', () => {
    const suspended: PanelTabsState = { active: 'terminal', suspended: true, height: 300 }
    expect(selectPanelTab(suspended, 'output').active).toBe('output')
  })

  it('不修改入参（纯函数）', () => {
    const before: PanelTabsState = { active: 'terminal', suspended: false, height: 150 }
    selectPanelTab(before, 'output')
    expect(before.active).toBe('terminal')
  })
})

describe('resizePanel', () => {
  it('改高度，其余字段不动', () => {
    expect(resizePanel(INITIAL_PANEL_TABS_STATE, 300)).toEqual({
      active: 'terminal',
      suspended: false,
      height: 300,
    })
  })

  it('高度未变返回同一引用', () => {
    expect(resizePanel(INITIAL_PANEL_TABS_STATE, 150)).toBe(INITIAL_PANEL_TABS_STATE)
  })

  it('越界高度走 clamp', () => {
    expect(resizePanel(INITIAL_PANEL_TABS_STATE, 5).height).toBe(PANEL_HEIGHT_MIN)
    expect(resizePanel(INITIAL_PANEL_TABS_STATE, 99999).height).toBe(PANEL_HEIGHT_MAX)
  })
})

describe('onPanelSwitch（设计稿 ⑦-④：底部面板只属于「工作区」）', () => {
  it('切到工作区 → 展开', () => {
    const suspended: PanelTabsState = { active: 'output', suspended: true, height: 320 }
    expect(onPanelSwitch(suspended, 'workspace')).toEqual({
      active: 'output',
      suspended: false,
      height: 320,
    })
  })

  it('切到其它面板 → 挂起（设置 / 测试中心 / 浏览器 / 消息中心）', () => {
    for (const panel of ['settings', 'testsuite', 'browser', 'messages', 'integrations']) {
      expect(onPanelSwitch(INITIAL_PANEL_TABS_STATE, panel).suspended).toBe(true)
    }
  })

  it('挂起时保留 tab 选择与高度（不变式 2：收起 ≠ 重置）', () => {
    const state: PanelTabsState = { active: 'problems', suspended: false, height: 400 }
    const next = onPanelSwitch(state, 'settings')
    expect(next.active).toBe('problems')
    expect(next.height).toBe(400)
  })

  it('切走再切回 → 完全恢复原状（设计稿 ⑦-④「状态保留、不重置、不重开」）', () => {
    const state: PanelTabsState = { active: 'output', suspended: false, height: 333 }
    const back = onPanelSwitch(onPanelSwitch(state, 'settings'), 'workspace')
    expect(back).toEqual(state)
  })

  it('状态未变返回同一引用', () => {
    expect(onPanelSwitch(INITIAL_PANEL_TABS_STATE, 'workspace')).toBe(INITIAL_PANEL_TABS_STATE)
    const suspended: PanelTabsState = { active: 'terminal', suspended: true, height: 150 }
    expect(onPanelSwitch(suspended, 'settings')).toBe(suspended)
  })

  it('面板 id 大小写敏感（workspace 小写是唯一约定）', () => {
    expect(onPanelSwitch(INITIAL_PANEL_TABS_STATE, 'Workspace').suspended).toBe(true)
  })
})

describe('restorePanelTabsState（持久化读回）', () => {
  it('合法值原样恢复', () => {
    expect(restorePanelTabsState({ active: 'output', height: 260 })).toEqual({
      active: 'output',
      suspended: false,
      height: 260,
    })
  })

  it('不接受 suspended（显隐永远由当前面板决定）', () => {
    expect(restorePanelTabsState({ active: 'output', height: 260, suspended: true }).suspended).toBe(false)
  })

  it('逐字段回落：active 非法', () => {
    const next = restorePanelTabsState({ active: 'browser', height: 260 })
    expect(next.active).toBe('terminal')
    expect(next.height).toBe(260)
  })

  it('逐字段回落：height 非法 / 越界', () => {
    expect(restorePanelTabsState({ active: 'output', height: 'x' }).height).toBe(PANEL_HEIGHT_DEFAULT)
    expect(restorePanelTabsState({ active: 'output', height: 1 }).height).toBe(PANEL_HEIGHT_MIN)
    expect(restorePanelTabsState({ active: 'output', height: 99999 }).height).toBe(PANEL_HEIGHT_MAX)
  })

  it('非对象输入回落初始状态', () => {
    for (const raw of [null, undefined, 'terminal', 42, true, []]) {
      expect(restorePanelTabsState(raw)).toEqual(INITIAL_PANEL_TABS_STATE)
    }
  })
})
