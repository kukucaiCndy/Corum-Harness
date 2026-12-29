/**
 * 「编辑器」面板 tab 接线守卫（第一片：通路打通，不改视觉）。
 *
 * 覆盖三件事：
 * 1. `BUILTIN_PANELS` 含 `editor` 项且 order 在工作区（10）与设置（15）之间；
 * 2. `panel-registry` 纯状态机注册并打开 `editor` 后成为 active；
 * 3. `celer-layout` 的区域三方法（`setRegionHidden` / `closeRegion` / `showRegion`）
 *    对任意 slot 都不抛错，接了面板注册表时对 `corum.editor` 映射到 `editor` 面板开关。
 *
 * @module @corum/corum-celer-ui/tests/editor-panel
 */
import { describe, expect, it } from 'vitest'
import { BUILTIN_PANELS } from '../src/client/index.tsx'
import { createPanelRegistryCore, type PanelRegistryFace } from '../src/client/panel-registry.ts'
import { createCelerLayout } from '../src/client/celer-layout.ts'
import { createSplitPaneStore } from '../src/client/split-pane.ts'
import { createDistillArchiveStore } from '../src/client/distill-archive.ts'

/** 由纯状态机包一层 `PanelRegistryFace`（只供 layout 用的 open/close/focus/getState）。 */
function makeRegistryFace() {
  const core = createPanelRegistryCore()
  const face: Pick<PanelRegistryFace, 'open' | 'close' | 'focus'> = {
    open: (id) => { core.open(id) },
    close: (id) => { core.close(id) },
    focus: (id) => { core.focus(id) },
  }
  return { core, face }
}

describe('内置面板清单：编辑器项', () => {
  it('BUILTIN_PANELS 含 editor 项，且 order 在 workspace(10) 与 settings(15) 之间', () => {
    const editor = BUILTIN_PANELS.find(p => p.id === 'editor')
    expect(editor).toBeDefined()
    expect(editor?.title).toBe('编辑器')
    expect(editor?.kind).toBe('builtin')
    expect(editor?.order).toBeGreaterThan(10)
    expect(editor?.order).toBeLessThan(15)
    const workspace = BUILTIN_PANELS.find(p => p.id === 'workspace')
    const settings = BUILTIN_PANELS.find(p => p.id === 'settings')
    expect(workspace?.order).toBe(10)
    expect(settings?.order).toBe(15)
  })
})

describe('panel-registry 纯状态机：editor 面板', () => {
  it('register({id: editor}) → open(editor) → active === editor', () => {
    const core = createPanelRegistryCore()
    core.register({ id: 'editor', title: '编辑器', kind: 'builtin', order: 12 })
    expect(core.getState().open).toEqual([])
    const state = core.open('editor')
    expect(state.active).toBe('editor')
    expect(state.open).toEqual(['editor'])
  })
})

describe('celer-layout 区域三方法（corum.editor ↔ editor 面板）', () => {
  it('对任意 slot 名（含不存在的）均不抛错，且不改动编辑器面板状态', () => {
    const { core, face } = makeRegistryFace()
    core.register({ id: 'editor', title: '编辑器', kind: 'builtin', order: 12 })
    const layout = createCelerLayout(createSplitPaneStore(), createDistillArchiveStore(), face)
    for (const slot of ['does.not.exist', 'corum.trajectory', '']) {
      expect(() => layout.setRegionHidden(slot, true)).not.toThrow()
      expect(() => layout.setRegionHidden(slot, false)).not.toThrow()
      expect(() => layout.closeRegion(slot)).not.toThrow()
      expect(() => layout.showRegion(slot)).not.toThrow()
    }
    expect(core.getState().open).toEqual([])
  })

  it('不接 registry 时三方法同样是安全 no-op，不抛错', () => {
    const layout = createCelerLayout(createSplitPaneStore(), createDistillArchiveStore())
    expect(() => layout.setRegionHidden('corum.editor', false)).not.toThrow()
    expect(() => layout.setRegionHidden('corum.editor', true)).not.toThrow()
    expect(() => layout.closeRegion('corum.editor')).not.toThrow()
    expect(() => layout.showRegion('corum.editor')).not.toThrow()
  })

  it('setRegionHidden(corum.editor, false) 打开并聚焦编辑器面板；closeRegion 关闭它', () => {
    const { core, face } = makeRegistryFace()
    core.register({ id: 'workspace', title: '工作区', kind: 'builtin', order: 10 })
    core.register({ id: 'editor', title: '编辑器', kind: 'builtin', order: 12 })
    core.open('workspace')
    const layout = createCelerLayout(createSplitPaneStore(), createDistillArchiveStore(), face)

    layout.setRegionHidden('corum.editor', false)
    expect(core.getState().open).toContain('editor')
    expect(core.getState().active).toBe('editor')

    // 切走后 showRegion 重新点亮并聚焦
    core.focus('workspace')
    layout.showRegion('corum.editor')
    expect(core.getState().active).toBe('editor')

    layout.closeRegion('corum.editor')
    expect(core.getState().open).not.toContain('editor')

    // setRegionHidden(slot, true) 等价关闭
    layout.setRegionHidden('corum.editor', false)
    expect(core.getState().open).toContain('editor')
    layout.setRegionHidden('corum.editor', true)
    expect(core.getState().open).not.toContain('editor')
  })
})
