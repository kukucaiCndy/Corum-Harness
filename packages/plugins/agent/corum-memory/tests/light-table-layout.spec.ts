/**
 * 取片台固定卡片 + 设计稿 q2El6 布局守卫（2026-12-16 用户报障：候选条目多了后
 * 布局就变了；取片台应参考当前选中的设计稿「记忆归档 v2 · 取片台（接触印相 + 放大镜）」）。
 *
 * 组件层没有 jsdom 环境，这里对实现源做**结构断言**：固定尺寸常量、2 列固定行高、
 * 全屏覆盖层（左侧让出侧栏、保留会话标题顶栏）、放大镜 434 列。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const src = readFileSync(fileURLToPath(new URL('../src/client/LightTable.tsx', import.meta.url)), 'utf8')

describe('LightTable 固定卡片宽高（设计稿 q2El6：424×264）', () => {
  it('印相高度固定 264，内容列 860（(860-12)/2 = 424），放大镜 434', () => {
    expect(src).toMatch(/const PRINT_HEIGHT = 264/)
    expect(src).toMatch(/const SHEET_WIDTH = 860/)
    expect(src).toMatch(/const LOUPE_WIDTH = 434/)
    expect(src).toMatch(/gridAutoRows: `\$\{PRINT_HEIGHT\}px`/)
    expect(src).toMatch(/repeat\(\$\{COLUMNS\}, minmax\(0, 1fr\)\)/)
  })

  it('选中态不得改变卡片边框宽度（否则 box-sizing:border-box 下内容宽差 1px → 文字重排换行）', () => {
    // 2026-12-18 用户报障：卡片间切换焦点，失焦卡片文本换行变化。
    // 根因 = 选中 1.5px 边框 / 未选中 1px，内容宽度随选中态差 1px。
    // 守卫：边框宽度只能是单一字面量 1.5px，颜色才随 selected 变化。
    expect(src).not.toMatch(/border: selected \? `1\.5px solid \$\{T\.brandAccent\}` : `1px solid \$\{T\.border\}`/)
    expect(src).toMatch(/border: `1\.5px solid \$\{selected \? T\.brandAccent : T\.border\}`/)
  })

  it('窄窗（Windows 1024 屏）仍保持固定卡片：滚动容器多留 20px、单列固定 424、放大镜抽屉', () => {
    expect(src).toMatch(/const SHEET_SCROLL_WIDTH = SHEET_WIDTH \+ 20/)
    expect(src).toMatch(/const TWO_COLUMN_MIN_OVERLAY = SHEET_SCROLL_WIDTH \+ 40/)
    expect(src).toContain('minmax(0, 424px)')
    expect(src).toContain('const inlineLoupe = overlayWidth >= INLINE_LOUPE_MIN_OVERLAY')
    expect(src).toContain('const twoColumn = overlayWidth >= TWO_COLUMN_MIN_OVERLAY')
    expect(src).toContain('drawer={!inlineLoupe}')
    expect(src).toContain('position: \'absolute\', top: 0, right: 0, bottom: 0, zIndex: 2')
  })

  it('接触印相区固定高度行 + 内部滚动（条目增多只加行、不改卡片尺寸/外层布局）', () => {
    expect(src).toContain('data-contact-sheet=""')
    expect(src).toMatch(/overflowY: 'auto'/)
    expect(src).toMatch(/height: PRINT_HEIGHT/)
    expect(src).not.toContain('isNarrow(')
    expect(src).not.toContain('gridColumns(')
  })

  it('取片台是覆盖会话区 + 右列的全屏取舍模式：保留侧栏/标题栏，portal 到 body', () => {
    expect(src).toContain("import { createPortal } from 'react-dom'")
    expect(src).toContain('createPortal(')
    expect(src).toContain('position: \'fixed\'')
    expect(src).toContain('top: 40')
    expect(src).toContain('left: overlayLeft')
    expect(src).toContain('measureOverlayLeft')
    expect(src).toContain('data-slot="corum.sidebar"')
  })

  it('取材盘候选列表限高 + 内部滚动，action-bar 留在其外（2026-12-18 用户报障：保留项多了撑高把界面顶出视口）', () => {
    expect(src).toContain("const TRAY_LIST_MAX_HEIGHT = 'clamp(88px, 26vh, 220px)'")
    expect(src).toContain('data-tray-list=""')
    // 限高 + 内部滚动挂在一个容器上（同一段样式里出现 maxHeight 与 overflowY: 'auto'）。
    expect(src).toMatch(/maxHeight: TRAY_LIST_MAX_HEIGHT,\s*\n\s*overflowY: 'auto'/)
    // action-bar 必须在 data-tray-list 之后（在滚动容器外），否则会被一起撑出视口。
    const trayListAt = src.indexOf('data-tray-list=""')
    const actionBarAt = src.indexOf('{/* action-bar */}')
    expect(trayListAt).toBeGreaterThan(0)
    expect(actionBarAt).toBeGreaterThan(trayListAt)
    // tray 的 maxHeight 容器关闭后才是 action-bar：中间不得有 {tray.map 混进滚动容器外。
    const trayMapAt = src.indexOf('{tray.map(shelf =>')
    expect(trayMapAt).toBeGreaterThan(trayListAt)
    expect(trayMapAt).toBeLessThan(actionBarAt)
  })

  it('会话标题顶栏 + 取舍模式 chip + Esc 回到会话 + 记忆归档档案头 + 放大镜/取材盘', () => {
    expect(src).toContain('<ReviewTopbar')
    expect(src).toContain('取舍模式')
    expect(src).toContain('Esc 回到会话')
    expect(src).toContain('记忆归档')
    expect(src).toContain('data-loupe=""')
    expect(src).toContain('width: LOUPE_WIDTH')
    expect(src).toContain('取材盘 · 入列')
    expect(src).toContain('写入后这样显示')
  })
})
