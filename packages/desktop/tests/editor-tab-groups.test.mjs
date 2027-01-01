import { test } from 'node:test'
import assert from 'node:assert/strict'

const { computeTabOverflow, computeOverflowMenuPosition, estimateTabWidth, OVERFLOW_MENU_WIDTH, mergeTabGroups, formatOverflowTabLabel, SPLIT_PANE_MIN_WIDTH, SPLIT_AUTO_COLLAPSE_WORKSPACE_MAX_WIDTH, clampSplitRatio, shouldAutoCollapseExplorerForSplit } = await import('../lib/types/client/editor/editor-tab-groups.js')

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

test('S6 分栏阈值常量：<760 触发自动收起右侧面板，单栏下限 380（不折叠成 0）', () => {
  assert.equal(SPLIT_AUTO_COLLAPSE_WORKSPACE_MAX_WIDTH, 760)
  assert.equal(SPLIT_PANE_MIN_WIDTH, 380)
  // 826 面板展开 280 资源管理器后编辑器可用宽 545（<760 ⇒ 自动收起，释放为 826 每栏 413）
  assert.equal(shouldAutoCollapseExplorerForSplit(545), true)
  assert.equal(shouldAutoCollapseExplorerForSplit(759), true)
  // ≥760 不自动收起（826 不收资源管理器 / 窗口加宽后）
  assert.equal(shouldAutoCollapseExplorerForSplit(760), false)
  assert.equal(shouldAutoCollapseExplorerForSplit(826), false)
})

test('S6 分栏 sash 比例夹紧：拖到哪实时算哪，两侧最小 380，极端窄容器也不折叠成 0', () => {
  // 826 可用（扣 1px sash 后 825）：等宽份额 0.5 → 两侧各 412.5 ≈ 稿面 413|412
  assert.equal(clampSplitRatio(0.5, 825, 380), 0.5)
  // 拖到左边 100px 处：夹紧到 A=380，B = 825-380 = 445
  const loRatio = clampSplitRatio(100 / 825, 825, 380)
  assert.ok(Math.abs(loRatio * 825 - 380) < 1e-9, '拖到最左 A 必须精确停在 380')
  assert.ok((1 - loRatio) * 825 > 380)
  // 拖到右边 900px 处：夹紧到 B=380，A = 445
  const hiRatio = clampSplitRatio(900 / 825, 825, 380)
  assert.ok(Math.abs(hiRatio * 825 - 445) < 1e-9, '拖到最右 A 必须精确为 445')
  assert.ok(Math.abs((1 - hiRatio) * 825 - 380) < 1e-9, '拖到最右 B 必须精确停在 380')
  // 极端窄容器（<760，未收起资源管理器，如 545 可用宽）：仍不折叠成 0（两侧各 ≥ 0，非负不消失）
  const narrow = clampSplitRatio(0, 300, 380)
  assert.ok(narrow >= 0 && narrow <= 1)
  assert.equal(clampSplitRatio(Number.NaN, 825), clampSplitRatio(0.5, 825))
})

test('cF5Mq 溢出菜单定位：chip 底 +4px、右缘距列右 12px、视口左右边界夹紧', () => {
  assert.equal(OVERFLOW_MENU_WIDTH, 250)
  // 稿面原样：编辑器列右缘 545、chip 底 36 ⇒ 菜单 x = 545 - 12 - 250 = 283，y = 36 + 4 = 40（稿面 x=283, y=40）
  assert.deepEqual(computeOverflowMenuPosition({ bottom: 36 }, 545, 1440), { x: 283, y: 40 })
  // chip 靠右（例如双栏 B 组 chip 在视口右缘附近）：菜单右缘仍对齐列右 12px，且不探出视口
  const rightChip = computeOverflowMenuPosition({ bottom: 36 }, 1400, 1440)
  assert.equal(rightChip.x, 1400 - 12 - 250)
  assert.ok(rightChip.x + 250 <= 1440)
  // 列右缘贴近视口右缘甚至超出视口右缘：右缘夹紧到 innerWidth 内
  const overflowRight = computeOverflowMenuPosition({ bottom: 40 }, 2000, 1440)
  assert.equal(overflowRight.x, 1440 - 250)
  assert.ok(overflowRight.x >= 0 && overflowRight.x + 250 <= 1440)
  // 列靠左导致算出的 left 为负（或列宽小于 262）：左缘夹紧到 0，不探出视口左缘
  const overflowLeft = computeOverflowMenuPosition({ bottom: 36 }, 200, 1440)
  assert.equal(overflowLeft.x, 0)
  assert.ok(overflowLeft.x >= 0 && overflowLeft.x + 250 <= 1440)
  // 视口本身窄于菜单宽（<250）：left 取 0 保底，不为负
  const tinyViewport = computeOverflowMenuPosition({ bottom: 36 }, 180, 200)
  assert.equal(tinyViewport.x, 0)
})

test('estimateTabWidth：S10 起 tab 无 .tabViewModeBtn，宽度估算不再包含视图切换钮宽度（仅 dirty 点 8px 增量）', () => {
  // 事实变更（用户裁决 2）：稿面 S10 `IwN1h` 的 Markdown tab 只有 book-open + 文件名，无 `.tabViewModeBtn`；
  // estimateTabWidth 已删除第三个 hasViewModeToggle 参数，传入 true 也不再产生 13px 额外宽。
  const clean = estimateTabWidth('a.md', false)
  const dirty = estimateTabWidth('a.md', true)
  assert.equal(dirty - clean, 8, 'dirty 点额外宽为 gap 2 + 6px = 8px')
  assert.equal(estimateTabWidth('a.md', false, true), clean, '不再因 hasViewModeToggle 参数计入额外 13px')
  assert.equal(clean, Math.min(200, Math.ceil(10 + 12 + 2 + 4 * 6.8 + 2 + 11)))
})
