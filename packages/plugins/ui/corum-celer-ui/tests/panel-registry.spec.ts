/**
 * 面板注册表状态机的守卫（设计稿 `design.lib.pen` → `C · 框架 区域` ⑦ 面板容器 6 条）。
 *
 * ## 为什么测纯函数
 *
 * 面板容器的渲染层要 `renderSlot` 真槽位 + 真 occupant（编辑器列挂 Monaco、
 * 测试中心挂自测扩展包），本仓组件测试工具链只有 `renderToStaticMarkup` ⇒ 渲染不了。
 * 设计稿那几条（未注册不能开 / 关最后一个进空态而非关右区 / 工作区是底部面板唯一
 * 宿主）都是**状态转移**判据，与渲染无关，故收在 `panel-registry.ts` 里测。
 *
 * @module @corum/corum-celer-ui/tests/panel-registry
 */
import { describe, expect, it } from 'vitest'
import {
  PANEL_KINDS,
  WORKSPACE_PANEL_ID,
  comparePanels,
  createPanelRegistryCore,
  isExtensionPanel,
  isFullHeightPanel,
  type PanelDescriptor,
} from '../src/client/panel-registry.ts'

const workspace: PanelDescriptor = {
  id: WORKSPACE_PANEL_ID,
  title: '工作区',
  kind: 'builtin',
  order: 10,
  fullHeight: false,
}
const testsuite: PanelDescriptor = {
  id: 'testsuite',
  title: '测试中心',
  kind: 'extension',
  order: 30,
}
const settings: PanelDescriptor = {
  id: 'settings',
  title: '设置',
  kind: 'builtin',
  order: 20,
}

describe('排序与分类', () => {
  it('order 升序，同权重按 id 字典序（跨 bundle 注册顺序无关）', () => {
    const list = [testsuite, settings, workspace].sort(comparePanels)
    expect(list.map(p => p.id)).toEqual(['workspace', 'settings', 'testsuite'])
  })

  it('缺省 order = 100', () => {
    const noOrder: PanelDescriptor = { id: 'a', title: 'A', kind: 'builtin' }
    const ordered: PanelDescriptor = { id: 'b', title: 'B', kind: 'builtin', order: 50 }
    expect([noOrder, ordered].sort(comparePanels).map(p => p.id)).toEqual(['b', 'a'])
  })

  it('同权重按 id 字典序（不是注册顺序）', () => {
    const z: PanelDescriptor = { id: 'z', title: 'Z', kind: 'builtin' }
    const a: PanelDescriptor = { id: 'a', title: 'A', kind: 'builtin' }
    expect([z, a].sort(comparePanels).map(p => p.id)).toEqual(['a', 'z'])
  })

  it('kind 封闭集合：内建 / 扩展 / 插件', () => {
    expect(PANEL_KINDS).toEqual(['builtin', 'extension', 'plugin'])
  })

  it('非内建即带「扩展」标识（设计稿 ⑦-②）', () => {
    expect(isExtensionPanel(workspace)).toBe(false)
    expect(isExtensionPanel(testsuite)).toBe(true)
    expect(isExtensionPanel({ id: 'p', title: 'P', kind: 'plugin' })).toBe(true)
  })

  it('除工作区外都满高（设计稿 ⑦-⑥）；工作区显式 false', () => {
    expect(isFullHeightPanel(testsuite)).toBe(true)
    expect(isFullHeightPanel(settings)).toBe(true)
    expect(isFullHeightPanel(workspace)).toBe(false)
  })

  it('缺省 fullHeight = true', () => {
    expect(isFullHeightPanel({ id: 'x', title: 'X', kind: 'builtin' })).toBe(true)
  })
})

describe('不变式 1：已注册 ≠ 已打开', () => {
  it('注册只进清单，不自动打开', () => {
    const core = createPanelRegistryCore()
    core.register(workspace)
    expect(core.getState().registered.map(p => p.id)).toEqual(['workspace'])
    expect(core.getState().open).toEqual([])
    expect(core.getState().active).toBeNull()
  })

  it('未注册的面板不能打开（no-op，不是自动注册）', () => {
    const core = createPanelRegistryCore()
    core.register(workspace)
    const before = core.getState()
    expect(core.open('ghost').open).toEqual([])
    expect(core.open('ghost').registered.map(p => p.id)).toEqual(['workspace'])
    expect(core.open('ghost')).toBe(before)
  })

  it('注册后可以打开，且成为 active', () => {
    const core = createPanelRegistryCore()
    core.register(workspace)
    const s = core.open('workspace')
    expect(s.open).toEqual(['workspace'])
    expect(s.active).toBe('workspace')
  })

  it('重复注册同 id = 覆盖描述，不重开、不改顺序', () => {
    const core = createPanelRegistryCore()
    core.register(workspace)
    core.open('workspace')
    core.register({ ...workspace, title: '工作区 v2' })
    const s = core.getState()
    expect(s.registered).toHaveLength(1)
    expect(s.registered[0].title).toBe('工作区 v2')
    expect(s.open).toEqual(['workspace'])
  })

  it('打开已打开的面板 = 聚焦（不追加第二个 tab）', () => {
    const core = createPanelRegistryCore()
    core.register(workspace)
    core.register(testsuite)
    core.open('workspace')
    core.open('testsuite')
    const s = core.open('workspace')
    expect(s.open).toEqual(['workspace', 'testsuite'])
    expect(s.active).toBe('workspace')
  })
})

describe('不变式 2：关掉最后一个 tab ≠ 关右区（设计稿 ⑦-③）', () => {
  it('关掉唯一 tab → active 变 null（进空态），registered 仍在', () => {
    const core = createPanelRegistryCore()
    core.register(workspace)
    core.open('workspace')
    const s = core.close('workspace')
    expect(s.open).toEqual([])
    expect(s.active).toBeNull()
    // 右区仍在：面板清单不空，用户可以从空态「打开面板」回来。
    expect(s.registered.map(p => p.id)).toEqual(['workspace'])
  })

  it('空态后可以重新打开（不是坏掉）', () => {
    const core = createPanelRegistryCore()
    core.register(workspace)
    core.open('workspace')
    core.close('workspace')
    expect(core.open('workspace').active).toBe('workspace')
  })

  it('关掉非当前 tab → active 不动', () => {
    const core = createPanelRegistryCore()
    core.register(workspace)
    core.register(testsuite)
    core.open('workspace')
    core.open('testsuite')
    const s = core.close('workspace')
    expect(s.open).toEqual(['testsuite'])
    expect(s.active).toBe('testsuite')
  })

  it('关掉当前 tab → 落到左邻', () => {
    const core = createPanelRegistryCore()
    for (const p of [workspace, settings, testsuite]) core.register(p)
    core.open('workspace')
    core.open('settings')
    core.open('testsuite')
    const s = core.close('testsuite')
    expect(s.open).toEqual(['workspace', 'settings'])
    expect(s.active).toBe('settings')
  })

  it('关掉第一个且是当前 → 落到右邻', () => {
    const core = createPanelRegistryCore()
    for (const p of [workspace, settings]) core.register(p)
    core.open('workspace')
    core.open('settings')
    const s = core.close('workspace')
    expect(s.active).toBe('settings')
  })

  it('关掉未打开的 id = no-op', () => {
    const core = createPanelRegistryCore()
    core.register(workspace)
    core.register(testsuite)
    core.open('workspace')
    const before = core.getState()
    expect(core.close('testsuite')).toBe(before)
  })
})

describe('focus / closeOthers', () => {
  it('focus 未打开的面板 = no-op', () => {
    const core = createPanelRegistryCore()
    core.register(workspace)
    core.register(testsuite)
    core.open('workspace')
    const before = core.getState()
    expect(core.focus('testsuite')).toBe(before)
  })

  it('focus 已打开的面板改 active', () => {
    const core = createPanelRegistryCore()
    core.register(workspace)
    core.register(testsuite)
    core.open('workspace')
    core.open('testsuite')
    expect(core.focus('workspace').active).toBe('workspace')
  })

  it('closeOthers 只留目标并聚焦它', () => {
    const core = createPanelRegistryCore()
    for (const p of [workspace, settings, testsuite]) core.register(p)
    core.open('workspace')
    core.open('settings')
    core.open('testsuite')
    const s = core.closeOthers('workspace')
    expect(s.open).toEqual(['workspace'])
    expect(s.active).toBe('workspace')
  })

  it('closeOthers 对未打开的 id = no-op', () => {
    const core = createPanelRegistryCore()
    core.register(workspace)
    core.register(testsuite)
    core.open('workspace')
    const before = core.getState()
    expect(core.closeOthers('testsuite')).toBe(before)
  })
})

describe('unregister（插件卸载）', () => {
  it('注销连同已开的 tab 一起收掉，不留死 tab', () => {
    const core = createPanelRegistryCore()
    core.register(workspace)
    core.register(testsuite)
    core.open('workspace')
    core.open('testsuite')
    const s = core.unregister('testsuite')
    expect(s.open).toEqual(['workspace'])
    expect(s.registered.map(p => p.id)).toEqual(['workspace'])
  })

  it('注销当前 active → 落到剩下的最后一个', () => {
    const core = createPanelRegistryCore()
    core.register(workspace)
    core.register(testsuite)
    core.open('workspace')
    core.open('testsuite')
    expect(core.unregister('testsuite').active).toBe('workspace')
  })

  it('注销未注册的 id = no-op', () => {
    const core = createPanelRegistryCore()
    core.register(workspace)
    const before = core.getState()
    expect(core.unregister('ghost')).toBe(before)
  })

  it('注销后该 id 无法再打开（不变式 1 仍然成立）', () => {
    const core = createPanelRegistryCore()
    core.register(testsuite)
    core.open('testsuite')
    core.unregister('testsuite')
    expect(core.open('testsuite').open).toEqual([])
  })
})

describe('快照不可变性', () => {
  it('每次变更产生新快照对象', () => {
    const core = createPanelRegistryCore()
    const s0 = core.getState()
    core.register(workspace)
    const s1 = core.getState()
    expect(s1).not.toBe(s0)
    expect(s0.registered).toEqual([])
  })

  it('no-op 操作返回同一引用（便于 === 判等、不触发重渲染）', () => {
    const core = createPanelRegistryCore()
    core.register(workspace)
    core.open('workspace')
    const before = core.getState()
    expect(core.open('workspace')).toBe(before)
    expect(core.focus('workspace')).toBe(before)
    expect(core.close('ghost')).toBe(before)
  })

  it('快照内容不被后续操作回写（防别名污染）', () => {
    const core = createPanelRegistryCore()
    core.register(workspace)
    const snap = core.getState()
    core.register(testsuite)
    expect(snap.registered.map(p => p.id)).toEqual(['workspace'])
  })
})

describe('不变式 3：工作区是底部面板的唯一宿主（设计稿 ⑦-④/⑥）', () => {
  it('WORKSPACE_PANEL_ID 是固定字面量 workspace', () => {
    expect(WORKSPACE_PANEL_ID).toBe('workspace')
  })

  it('工作区是唯一非满高面板 ⇒ 只有它在时底部面板才出现', () => {
    const core = createPanelRegistryCore()
    for (const p of [workspace, settings, testsuite]) core.register(p)
    core.open('workspace')
    const fullHeightWhenWorkspaceActive = core.getState().registered
      .filter(p => p.id === core.getState().active)
      .every(isFullHeightPanel)
    expect(fullHeightWhenWorkspaceActive).toBe(false)

    core.open('settings')
    expect(core.getState().registered.filter(p => p.id === 'settings').every(isFullHeightPanel)).toBe(true)
  })
})
