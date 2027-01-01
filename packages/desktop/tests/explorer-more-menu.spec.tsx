// @vitest-environment jsdom
/**
 * `编辑器.pen`「态 · 资源管理器更多菜单（窄 280）（`L9fi5X`）」内 `qNfz7` 头部「更多」菜单整改验证：
 * 1. 独立 `.moreMenu` 220 宽 / `$menu-bg` 双主题 / 1px `$glass-border` / r0 / 阴影（磁盘 qNfz7.effect 实测有）/ pad 6 / gap 2；
 *    项 h28 / gap 8 / pad[0,10] / 12 字号 / hover `$glass-3`（非默认高亮）；快捷键 10.5 `$label-tertiary`；分隔线满宽 margin 0；
 *    `.contextMenu`（`cmvPu`）236 / gap 10 / 阴影不变。
 * 2. 内容顺序：新建文件(⇧⌘N) / 新建文件夹(⇧⌘O) / sep / 在终端中显示 / 复制相对路径 / sep / 折叠全部（保留）/ 收起资源管理器(⌘B)；
 *    「在终端中显示」「复制相对路径」无快捷键元素。
 * 3. 定位：`computeExplorerMoreMenuPosition` 纯函数与 DOM 定位满足「右缘距资源管理器右缘 8px、顶边贴头部底边」+ 视口夹紧。
 * 4. 「复制相对路径」方案 A：有活动文件调 copyPathText(activeFilePath, false)；无活动文件 disabled + title。
 * 5. 「在终端中显示」无按目录揭示终端能力 ⇒ disabled + title（非假按钮）；不回归头部 5 钮 / 树行 24 / 缩进 14 / 图标 11。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ExplorerPane, computeExplorerMoreMenuPosition, MORE_MENU_WIDTH, type ExplorerPaneProps } from '../src/client/editor/ExplorerPane.tsx'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const explorerCss = readFileSync(join(process.cwd(), 'src/client/editor/ExplorerPane.module.css'), 'utf8')
const cssBlock = (selector: string): string =>
  explorerCss.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`))?.[1] ?? ''

const TREE_ENTRIES: Record<string, { name: string; type: 'dir' | 'file' }[]> = {
  '/': [{ name: 'src', type: 'dir' }, { name: 'app.ts', type: 'file' }],
  '/src': [],
}

function makeProps(overrides: Partial<ExplorerPaneProps> = {}): ExplorerPaneProps {
  return {
    listDir: async (p: string) => ({ ok: true, value: { entries: TREE_ENTRIES[p] ?? [] } }),
    generation: { getSnapshot: () => 0, subscribe: () => () => {} },
    workspaceRoot: { get: () => ({ root: '/proj', rootName: 'proj' }) },
    onToggleCollapsed: () => {},
    onOpenFile: () => {},
    activeFilePath: null,
    expandedPaths: [],
    onExpandedChange: () => {},
    refreshGen: 0,
    onCreateFile: () => {},
    onCreateFolder: () => {},
    onDeletePath: () => {},
    onRenamePath: () => {},
    onMovePath: () => {},
    onCopyPath: () => {},
    getAbsolutePath: async (p: string) => `/proj${p}`,
    revealInFinder: () => {},
    onAddToChat: () => {},
    ...overrides,
  }
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
  Element.prototype.scrollIntoView = () => {}
  if (typeof globalThis.CSS === 'undefined' || typeof globalThis.CSS.escape !== 'function') {
    vi.stubGlobal('CSS', { ...(globalThis.CSS ?? {}), escape: (s: string) => s })
  }
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const cls = String(this.className)
    if (cls.includes('moreMenu') && !cls.includes('Item') && !cls.includes('Label') && !cls.includes('Shortcut') && !cls.includes('Divider')) {
      return { width: 220, height: 260, left: 52, top: 36, right: 272, bottom: 296, x: 52, y: 36, toJSON: () => ({}) } as DOMRect
    }
    if (cls.includes('explorerTitlebar')) {
      return { width: 280, height: 36, left: 0, top: 0, right: 280, bottom: 36, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    }
    if (cls.includes('explorer') && !cls.includes('Title')) {
      return { width: 280, height: 600, left: 0, top: 0, right: 280, bottom: 600, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    }
    return { width: 26, height: 26, left: 218, top: 5, right: 244, bottom: 31, x: 218, y: 5, toJSON: () => ({}) } as DOMRect
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  document.body.querySelectorAll('[data-explorer-more-menu]').forEach(el => el.remove())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function renderPane(props: ExplorerPaneProps): Promise<void> {
  await act(async () => {
    root.render(createElement(ExplorerPane, props))
    await new Promise(r => setTimeout(r, 20))
  })
}

async function openMoreMenu(): Promise<HTMLElement> {
  const btn = container.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!
  expect(btn).not.toBeNull()
  await act(async () => { btn.click() })
  const menu = document.body.querySelector<HTMLElement>('[data-explorer-more-menu]')
  expect(menu, '「更多」菜单应已 portal 挂载到 body').not.toBeNull()
  return menu!
}

const buttonsOf = (menu: HTMLElement): HTMLButtonElement[] => Array.from(menu.querySelectorAll<HTMLButtonElement>('button'))
const btnByText = (menu: HTMLElement, label: string): HTMLButtonElement =>
  buttonsOf(menu).find(b => b.querySelector('span:first-child')?.textContent === label)!

describe('qNfz7 头部「更多」菜单（L9fi5X）', () => {
  it('CSS：独立 .moreMenu 220 / 双主题底色 / 阴影 / pad 6 / gap 2 / r0；项 h28 / gap 8 / 12；快捷键 10.5；分隔线满宽 margin 0；.contextMenu 不动', () => {
    const menuBlock = cssBlock('.moreMenu')
    expect(menuBlock).toMatch(/position:\s*fixed/)
    expect(menuBlock).toMatch(/width:\s*220px/)
    expect(menuBlock).toMatch(/box-sizing:\s*border-box/)
    expect(menuBlock).toMatch(/background:\s*#FFFFFF/)
    expect(menuBlock).toMatch(/box-shadow:\s*0 12px 32px #00000080/)
    expect(menuBlock).toMatch(/padding:\s*6px/)
    expect(menuBlock).toMatch(/gap:\s*2px/)
    expect(menuBlock).toMatch(/border-radius:\s*0/)
    expect(menuBlock).toMatch(/border:\s*1px solid var\(--corum-glass-border\)/)
    expect(explorerCss).toMatch(/body\[data-ds-dark-theme\]\s+\.moreMenu\s*\{[^}]*background:\s*#1B1B27/)

    const itemBlock = cssBlock('.moreMenuItem')
    expect(itemBlock).toMatch(/height:\s*28px/)
    expect(itemBlock).toMatch(/align-items:\s*center/)
    expect(itemBlock).toMatch(/gap:\s*8px/)
    expect(itemBlock).toMatch(/padding:\s*0 10px/)
    expect(itemBlock).toMatch(/background:\s*transparent/)
    expect(itemBlock).not.toMatch(/glass-3/)
    expect(itemBlock).toMatch(/font-family:\s*'Inter'/)
    expect(itemBlock).toMatch(/font-size:\s*calc\(12px \* var\(--corum-ui-font-scale, 1\)\)/)
    expect(cssBlock('.moreMenuItem:hover')).toMatch(/background:\s*var\(--corum-glass-3\)/)

    const shortcutBlock = cssBlock('.moreMenuShortcut')
    expect(shortcutBlock).toMatch(/margin-left:\s*auto/)
    expect(shortcutBlock).toMatch(/font-family:\s*'Inter'/)
    expect(shortcutBlock).toMatch(/font-size:\s*calc\(10\.5px \* var\(--corum-ui-font-scale, 1\)\)/)
    expect(shortcutBlock).toMatch(/color:\s*var\(--dsw-alias-label-tertiary\)/)

    const dividerBlock = cssBlock('.moreMenuDivider')
    expect(dividerBlock).toMatch(/width:\s*100%/)
    expect(dividerBlock).toMatch(/height:\s*1px/)
    expect(dividerBlock).toMatch(/margin:\s*0/)
    expect(dividerBlock).toMatch(/background:\s*var\(--corum-glass-border\)/)

    // 回归守卫：cmvPu .contextMenu 规格一行未动
    const ctxBlock = cssBlock('.contextMenu')
    expect(ctxBlock).toMatch(/width:\s*236px/)
    expect(ctxBlock).toMatch(/box-shadow:\s*0 12px 32px #00000080/)
    expect(cssBlock('.contextMenuItem')).toMatch(/gap:\s*10px/)
    expect(cssBlock('.node')).toMatch(/height:\s*24px/)
    expect(cssBlock('.dirIcon')).toMatch(/width:\s*11px/)
    expect(explorerCss).toMatch(/\.node\s*\{[^}]*font-size:\s*calc\(12px \* var\(--corum-ui-font-scale, 1\)\)/)
    const expTsx = readFileSync(join(process.cwd(), 'src/client/editor/ExplorerPane.tsx'), 'utf8')
    // 缩进基准 6 → 10（缺陷 4：稿面 indent 占位框后还要吃一个 gap 4），按设计值收紧
    expect(expTsx).toContain('style={{ paddingLeft: 10 + depth * 14 }}')
  })

  it('内容、顺序、分隔线数量与位置、快捷键文案与无快捷键项、首项无默认高亮类', async () => {
    await renderPane(makeProps({ activeFilePath: '/src/app.ts' }))
    // 头部 5 钮不变
    expect(container.querySelectorAll('[data-explorer-actions] > button').length).toBe(5)

    const menu = await openMoreMenu()
    expect(menu.className).toContain('moreMenu')
    expect(menu.className).not.toContain('contextMenu')
    expect(menu.querySelector('[data-explorer-menu-header]')).toBeNull()

    const kids = Array.from(menu.children)
    expect(kids.length).toBe(8) // 6 个按钮 + 2 条分隔线
    const tagAt = (i: number): string => kids[i]!.tagName.toLowerCase()
    expect(tagAt(0)).toBe('button')
    expect(tagAt(1)).toBe('button')
    expect(kids[2]!.getAttribute('role')).toBe('separator')
    expect(kids[2]!.className).toContain('moreMenuDivider')
    expect(tagAt(3)).toBe('button')
    expect(tagAt(4)).toBe('button')
    expect(kids[5]!.getAttribute('role')).toBe('separator')
    expect(kids[5]!.className).toContain('moreMenuDivider')
    expect(tagAt(6)).toBe('button')
    expect(tagAt(7)).toBe('button')
    expect(menu.querySelectorAll('[role="separator"]').length).toBe(2)

    const labels = buttonsOf(menu).map(b => b.querySelector('span:first-child')?.textContent)
    expect(labels).toEqual(['新建文件', '新建文件夹', '在终端中显示', '复制相对路径', '折叠全部', '收起资源管理器'])

    const shortcutOf = (label: string): string | null =>
      btnByText(menu, label).querySelectorAll('span')[1]?.textContent ?? null

    expect(shortcutOf('新建文件')).toBe('⇧⌘N')
    expect(shortcutOf('新建文件夹')).toBe('⇧⌘O')
    expect(shortcutOf('收起资源管理器')).toBe('⌘B')
    // 「在终端中显示」「复制相对路径」「折叠全部」无快捷键元素（仅 1 个 label span）
    for (const label of ['在终端中显示', '复制相对路径', '折叠全部']) {
      expect(btnByText(menu, label).querySelectorAll('span').length).toBe(1)
    }

    // 第 1 项「新建文件」不做默认 $glass-3 高亮（class 仅 moreMenuItem）
    expect(btnByText(menu, '新建文件').className).toContain('moreMenuItem')
    expect(btnByText(menu, '新建文件').className.split(/\s+/).length).toBe(1)
    // 菜单内不泄露 `.contextMenu` 项 class
    expect(menu.querySelectorAll('[class*="contextMenu"]').length).toBe(0)
  })

  it('定位：computeExplorerMoreMenuPosition 满足右缘内距 8、顶边贴头部底边与视口夹紧；DOM 定位一致', async () => {
    expect(MORE_MENU_WIDTH).toBe(220)
    // 280 宽资源管理器贴左：稿面 x=52, y=36 精确命中
    expect(computeExplorerMoreMenuPosition(280, 36, 1600)).toEqual({ x: 52, y: 36 })
    expect(computeExplorerMoreMenuPosition(280, 36, 1600).x + 220).toBe(280 - 8)
    // 视口夹紧：left ≥ 0
    expect(computeExplorerMoreMenuPosition(100, 36, 1600).x).toBe(0)
    // 视口夹紧：left + 220 ≤ innerWidth
    const rightClamped = computeExplorerMoreMenuPosition(1500, 36, 1400)
    expect(rightClamped.x + 220).toBeLessThanOrEqual(1400)
    expect(rightClamped.x).toBeGreaterThanOrEqual(0)
    // 极窄视口（< 220）：退化为 left = 0 且不为负
    expect(computeExplorerMoreMenuPosition(180, 36, 180).x).toBe(0)

    // DOM 实渲：资源管理器右缘 280、头部底 36、innerWidth 1600 ⇒ left=52, top=36
    await renderPane(makeProps())
    const menu = await openMoreMenu()
    expect(menu.style.left).toBe('52px')
    expect(menu.style.top).toBe('36px')
  })

  it('「复制相对路径」方案 A：有活动文件点击复制 activeFilePath 并关菜单；无活动文件 disabled + title 不复制', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    // 1) 无活动文件
    await renderPane(makeProps({ activeFilePath: null }))
    const menu1 = await openMoreMenu()
    const noFileBtn = btnByText(menu1, '复制相对路径')
    expect(noFileBtn.disabled).toBe(true)
    expect(noFileBtn.getAttribute('title')).toBeTruthy()
    expect(noFileBtn.title).toContain('没有活动文件')
    act(() => { noFileBtn.click() })
    expect(writeText).not.toHaveBeenCalled()
    expect(document.body.querySelector('[data-explorer-more-menu]')).not.toBeNull()

    // 关掉菜单，换有活动文件 props 重渲染
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    expect(document.body.querySelector('[data-explorer-more-menu]')).toBeNull()

    // 2) 有活动文件
    await renderPane(makeProps({ activeFilePath: '/src/app.ts' }))
    const menu2 = await openMoreMenu()
    const copyBtn = btnByText(menu2, '复制相对路径')
    expect(copyBtn.disabled).toBe(false)
    await act(async () => { copyBtn.click(); await new Promise(r => setTimeout(r, 5)) })
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText).toHaveBeenCalledWith('/src/app.ts')
    expect(document.body.querySelector('[data-explorer-more-menu]')).toBeNull()
  })

  it('「在终端中显示」如实 disabled + title 说明缺什么（不假触发、不关菜单），其余动作保留可用', async () => {
    const onToggleCollapsed = vi.fn()
    const onExpandedChange = vi.fn()
    await renderPane(makeProps({ expandedPaths: ['/src'], onToggleCollapsed, onExpandedChange }))

    // 在终端中显示：disabled + title，点击不执行、不关闭菜单
    const menu1 = await openMoreMenu()
    const termBtn = btnByText(menu1, '在终端中显示')
    expect(termBtn.disabled).toBe(true)
    expect(termBtn.title).toContain('目标目录')
    act(() => { termBtn.click() })
    expect(document.body.querySelector('[data-explorer-more-menu]')).not.toBeNull()

    // 收起资源管理器
    act(() => { btnByText(menu1, '收起资源管理器').click() })
    expect(onToggleCollapsed).toHaveBeenCalledTimes(1)
    expect(document.body.querySelector('[data-explorer-more-menu]')).toBeNull()

    // 折叠全部（保留项）：清空 expandedPaths
    const menu2 = await openMoreMenu()
    act(() => { btnByText(menu2, '折叠全部').click() })
    expect(onExpandedChange).toHaveBeenCalledWith([])
    expect(document.body.querySelector('[data-explorer-more-menu]')).toBeNull()

    // 新建文件夹：插入行内输入框
    const menu3 = await openMoreMenu()
    act(() => { btnByText(menu3, '新建文件夹').click() })
    expect(container.querySelector('input[placeholder="文件夹名"]')).not.toBeNull()
  })
})
