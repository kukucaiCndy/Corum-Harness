import { test } from 'node:test'
import assert from 'node:assert/strict'

const { computeTabOverflow, mergeTabGroups, formatOverflowTabLabel } = await import('../lib/types/client/editor/editor-tab-groups.js')

test('溢出折叠：全部放得下不折叠；超出后收进 ⋯ 并预留折叠组宽度，绝不横向滚动压扁 tab', () => {
  const tabs = [
    { path: '/src/sidebar.tsx' },
    { path: '/src/panel.tsx' },
    { path: '/styles/theme.css' },
    { path: '/src/main.ts' },
    { path: '/services/sidebar-service.ts' },
    { path: '/assets/celer-mark.png' },
  ]
  const widths = [110, 100, 100, 95, 130, 140]
  // 预算 300：放不下全部（675 + 5），无 active 时选最大窗口 [panel, theme]（201+1）或 [theme, main]（196）
  const noneActive = computeTabOverflow(tabs, widths, 300, null, 52, 1)
  assert.equal(noneActive.overflow, true)
  assert.equal(noneActive.visibleTabs.length, 2)
  assert.equal(noneActive.visibleTabs.length + noneActive.hiddenTabs.length, tabs.length, '可见 + 隐藏必须等于全部 tab（一个都不丢）')
  // active 在末尾时窗口必须滑到包含末尾的连续段
  const activeLast = computeTabOverflow(tabs, widths, 300, '/assets/celer-mark.png', 52, 1)
  assert.ok(activeLast.visibleTabs.some(t => t.path === '/assets/celer-mark.png'), '激活 tab 必须在可见区')
  assert.ok(!activeLast.hiddenTabs.some(t => t.path === '/assets/celer-mark.png'), '激活 tab 不能同时出现在隐藏菜单里')
  // 点溢出菜单里的第 2 个 tab（原来 hidden 中的 sidebar-service）→ 激活后进入可见区
  const fromMenu = computeTabOverflow(tabs, widths, 300, '/services/sidebar-service.ts', 52, 1)
  assert.ok(fromMenu.visibleTabs.some(t => t.path === '/services/sidebar-service.ts'))
  assert.equal(fromMenu.hiddenTabs.some(t => t.path === '/services/sidebar-service.ts'), false)
  // 全放得下时不折叠
  const wide = computeTabOverflow(tabs, widths, 1200, '/src/sidebar.tsx', 52, 1)
  assert.deepEqual(wide.overflow, false)
  assert.equal(wide.hiddenTabs.length, 0)
  // 极端窄：保底 1 个 tab（active 优先）+ 折叠组
  const tiny = computeTabOverflow(tabs, widths, 60, '/src/main.ts', 52, 1)
  assert.deepEqual(tiny.visibleTabs.map(t => t.path), ['/src/main.ts'])
  assert.equal(tiny.hiddenTabs.length, 5)
})

test('关闭分栏合并 mergeTabGroups：B 组 tab 全部合回 A 组不丢，重复 path 去重且 B dirty 优先保留', () => {
  const a1 = { path: '/a.ts', content: 'a', savedContent: 'a' }
  const a2 = { path: '/shared.ts', content: 'disk', savedContent: 'disk' }
  const b1 = { path: '/b.ts', content: 'b', savedContent: 'b' }
  const b2dirty = { path: '/shared.ts', content: 'edited-in-B', savedContent: 'disk' }
  const merged = mergeTabGroups([a1, a2], '/a.ts', [b2dirty, b1], '/b.ts', 'B')
  assert.deepEqual(merged.tabs.map(t => t.path), ['/a.ts', '/shared.ts', '/b.ts'])
  assert.equal(merged.activePath, '/b.ts', '聚焦 B 时合并后 active 取 B 组原激活')
  assert.equal(merged.tabs.find(t => t.path === '/shared.ts').content, 'edited-in-B', 'B 组未保存修改不能被 A 组旧基线覆盖')

  const mergedFocusA = mergeTabGroups([a1, a2], '/a.ts', [b2dirty, b1], '/b.ts', 'A')
  assert.equal(mergedFocusA.activePath, '/a.ts')
  // B 为空时原样保留 A
  const bEmpty = mergeTabGroups([a1], '/a.ts', [], null, 'A')
  assert.deepEqual(bEmpty, { tabs: [a1], activePath: '/a.ts' })
})

test('溢出菜单文案带目录前缀：去前导 /，合成 diff tab 用标题', () => {
  assert.equal(formatOverflowTabLabel('/services/sidebar-service.ts', 'sidebar-service.ts'), 'services/sidebar-service.ts')
  assert.equal(formatOverflowTabLabel('/assets/celer-mark-1024.png', 'celer-mark-1024.png'), 'assets/celer-mark-1024.png')
  assert.equal(formatOverflowTabLabel('diff:///a.ts::/b.ts', 'a.ts ↔ b.ts'), 'a.ts ↔ b.ts')
})
