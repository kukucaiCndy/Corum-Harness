// @vitest-environment jsdom
/**
 * 编辑器三项改造的真实渲染守卫（MonacoEditor 用可控桩替换，不启动真实 Monaco）：
 * 1. `+`（btnAdd）在 tabList 内紧跟最后一个可见 tab，其后是 spacer，再是 editorActions。
 * 2. 溢出折叠：窄条宽容器下出现「⋯ + 计数」折叠组；点开菜单列出带目录前缀路径；点菜单项切到该 tab 并进入可见区。
 * 3. 双栏：两条 tab 条 + 两条 sash；A/B 独立 activePath（切 B 不影响 A）；关闭分栏时 B 合并回 A 不丢 tab。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: () => 'typescript',
  MonacoEditor: (props: { file: { path: string }; registerBridge?: boolean }) => (
    createElement('div', { 'data-mock-monaco': props.file.path, 'data-bridge': String(props.registerBridge !== false) })
  ),
}))
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({ DiffViewer: () => null }))
vi.mock('../src/client/editor/PreviewView.tsx', () => ({
  ImagePreview: () => null,
  MarkdownPreview: () => null,
  SvgPreview: () => null,
  VideoPreview: () => null,
}))
vi.mock('../src/client/editor/BrowserPanel.tsx', () => ({ BrowserPanel: () => null }))
vi.mock('../src/client/editor/ExplorerPane.tsx', () => ({
  ExplorerPane: () => null,
  FileTypeIcon: () => null,
}))
vi.mock('@corum/corum-ui-base/client', () => ({ ConfirmDialog: () => null }))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')

function makeTab(path: string) {
  const title = path.split('/').pop() ?? path
  return {
    path,
    title,
    content: `// ${path}\nexport const value = 1\n`,
    savedContent: `// ${path}\nexport const value = 1\n`,
    language: 'typescript',
    error: null,
    externalChanged: false,
    preview: false,
  }
}

let container: HTMLDivElement
let root: Root
let projectStates: Map<string, unknown>
let stripClientWidth: number

beforeEach(() => {
  localStorage.clear()
  stripClientWidth = 0
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
  // jsdom 默认 clientWidth / getBoundingClientRect 都是 0；按 stripClientWidth 给 tabList 宽度、按文字长给 tab 宽。
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get() {
      if (this.classList.contains('tabList') || String(this.className).includes('tabList')) return stripClientWidth
      return 0
    },
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (String(this.className).includes('tabOverflowChip')) {
      return { width: 52, height: 36, left: 0, top: 0, right: 52, bottom: 36 } as DOMRect
    }
    if (this.hasAttribute('data-editor-tab')) {
      const w = Math.min(200, (this.textContent?.length ?? 8) * 8 + 35)
      return { width: w, height: 36, left: 0, top: 0, right: w, bottom: 36 } as DOMRect
    }
    return { width: stripClientWidth, height: 36, left: 0, top: 0, right: stripClientWidth, bottom: 36 } as DOMRect
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)

  projectStates = new Map()
  projectStates.set('/proj', {
    tabs: ['/src/panel.tsx', '/src/sidebar.tsx'],
    activePath: '/src/sidebar.tsx',
    openTabs: [makeTab('/src/panel.tsx'), makeTab('/src/sidebar.tsx')],
    tabsB: ['/styles/theme.css', '/docs/README.md'],
    activePathB: '/styles/theme.css',
    openTabsB: [makeTab('/styles/theme.css'), makeTab('/docs/README.md')],
    splitEditor: true,
    focusedGroup: 'A',
    explorerWidth: 280,
    explorerCollapsed: false,
    expandedDirs: [],
  })
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mount(): Promise<void> {
  const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
  const injected = {
    workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
    projectStates,
    closeRegion: () => {},
    editorApi: { openFile: null, openContentDiff: null, hasUnsavedChanges: null, toggleExplorer: null },
    showEditor: () => {},
    explorer: {
      listDir: async () => ({ ok: true, value: { entries: [] } }),
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: { get: () => workspaceSnapshot },
    },
    readFile: async (path: string) => ({ ok: true, value: { content: `// ${path}\nexport const value = 1\n`, language: 'typescript' } }),
    readBinary: async () => ({ ok: false }),
    writeFile: async () => ({ ok: true }),
    mkdirp: async () => ({ ok: true }),
    deletePath: async () => ({ ok: true }),
    renamePath: async () => ({ ok: true }),
    absolutePath: async (path: string) => ({ ok: true, value: { absolutePath: `/abs/proj${path}` } }),
    revealPath: async () => ({ ok: true }),
    addToConversation: () => ({ ok: true }),
    addSelectionToConversation: async () => ({ ok: true }),
    releaseExternalPreview: async () => {},
    startWatch: async () => ({ ok: true }),
    onFileChanged: () => () => {},
    terminal: {
      create: async () => ({ ok: true, value: { id: 'mock-pty' } }),
      write: async () => ({ ok: true, value: { written: true } }),
      resize: async () => ({ ok: true, value: { resized: true } }),
      kill: async () => ({ ok: true, value: { killed: true } }),
      snapshot: async () => ({ ok: true, value: { seq: 0, data: '', truncated: false } }),
      onOutput: () => () => {},
      onExit: () => () => {},
    },
  }
  await act(async () => { root.render(createElement(EditorColumn as never, injected)) })
}

describe('编辑器 tab 条三项改造渲染验证', () => {
  it('双栏：渲染两条 tab 条 + tab 区 1px sash + 编辑区 1px sash + 两个独立编辑区；A/B active 互不影响', async () => {
    await mount()
    expect(container.querySelectorAll('[data-tab-strip]').length).toBe(2)
    expect(container.querySelectorAll('[data-editor-tab-sash]').length).toBe(1)
    expect(container.querySelectorAll('[data-editor-split-sash]').length).toBe(1)
    const paneA = container.querySelector('[data-tab-strip="A"]')!
    const paneB = container.querySelector('[data-tab-strip="B"]')!
    expect(paneA.querySelector('[data-editor-tab][data-tab-active]')?.getAttribute('data-editor-tab')).toBe('/src/sidebar.tsx')
    expect(paneB.querySelector('[data-editor-tab][data-tab-active]')?.getAttribute('data-editor-tab')).toBe('/styles/theme.css')

    // 点 B 组的 README.md：B active 变 README.md，A active 仍是 sidebar.tsx；面包屑跟随聚焦栏切到 B。
    const bReadme = paneB.querySelector<HTMLElement>('[data-editor-tab="/docs/README.md"]')!
    act(() => { bReadme.click() })
    expect(container.querySelector('[data-tab-strip="A"] [data-editor-tab][data-tab-active]')?.getAttribute('data-editor-tab')).toBe('/src/sidebar.tsx')
    expect(container.querySelector('[data-tab-strip="B"] [data-editor-tab][data-tab-active]')?.getAttribute('data-editor-tab')).toBe('/docs/README.md')
    // 两个 Monaco 各自吃各组的 active 文件；只有聚焦栏 Monaco 登记 bridge。
    const monacos = container.querySelectorAll('[data-mock-monaco]')
    expect(Array.from(monacos).map(m => m.getAttribute('data-mock-monaco'))).toEqual(['/src/sidebar.tsx', '/docs/README.md'])
    expect(Array.from(monacos).map(m => m.getAttribute('data-bridge'))).toEqual(['false', 'true'])

    // 再切 A 组的 panel.tsx：B 组不受影响。
    act(() => { paneA.querySelector<HTMLElement>('[data-editor-tab="/src/panel.tsx"]')!.click() })
    expect(container.querySelector('[data-tab-strip="A"] [data-editor-tab][data-tab-active]')?.getAttribute('data-editor-tab')).toBe('/src/panel.tsx')
    expect(container.querySelector('[data-tab-strip="B"] [data-editor-tab][data-tab-active]')?.getAttribute('data-editor-tab')).toBe('/docs/README.md')
  })

  it('关闭分栏：B 组 tab 合并回 A 组不丢（去重共享 path），收起为单条 tab 条', async () => {
    await mount()
    // 在 B 组右键「在右侧拆分」/ 直接点 B 组拆分按钮取消分栏
    const closeSplitBtn = container.querySelector<HTMLButtonElement>('[data-tab-strip="B"] button[aria-label="取消左右分栏"]')!
    act(() => { closeSplitBtn.click() })
    expect(container.querySelectorAll('[data-tab-strip]').length).toBe(1)
    expect(container.querySelectorAll('[data-editor-tab-sash]').length).toBe(0)
    expect(container.querySelectorAll('[data-editor-split-sash]').length).toBe(0)
    const remainingPaths = Array.from(container.querySelectorAll('[data-tab-strip="A"] [data-editor-tab]')).map(n => n.getAttribute('data-editor-tab'))
    for (const p of ['/src/panel.tsx', '/src/sidebar.tsx', '/styles/theme.css', '/docs/README.md']) {
      expect(remainingPaths).toContain(p)
    }
    // B 组 active 是 README.md（上一步若切过），聚焦栏跟随聚焦组；合并结果 active 也在剩余 tab 中。
    const active = container.querySelector('[data-tab-strip="A"] [data-editor-tab][data-tab-active]')?.getAttribute('data-editor-tab')
    expect(remainingPaths).toContain(active)
  })

  it('`+` 号正常态紧跟最后一个可见 tab，后面依次是 spacer 与 editorActions', async () => {
    stripClientWidth = 0 // 不折叠
    // 关闭分栏挂载单栏
    projectStates.set('/proj', { ...(projectStates.get('/proj') as object), splitEditor: false })
    await mount()
    const tabList = container.querySelector('[data-tab-strip="A"] [class*="tabList"]')!
    const children = Array.from(tabList.children)
    const lastTabIdx = children.findLastIndex(el => el.hasAttribute('data-editor-tab'))
    const addIdx = children.findIndex(el => el.getAttribute('aria-label') === '新建文件')
    expect(lastTabIdx).toBeGreaterThanOrEqual(0)
    expect(addIdx).toBe(lastTabIdx + 1)
    expect(String(children[addIdx + 1].className)).toContain('spacer')
    expect(container.querySelector('[data-tab-strip="A"] > [class*="editorActions"]')?.querySelector('button[aria-label="新建文件"]')).toBeNull()
  })

  it('溢出折叠：窄宽度出现 ⋯+计数 折叠组，菜单列带目录前缀路径，点菜单项后该 tab 进入可见区', async () => {
    projectStates.set('/proj', {
      tabs: ['/src/sidebar.tsx', '/src/panel.tsx', '/styles/theme.css', '/src/main.ts', '/services/sidebar-service.ts', '/assets/celer-mark-1024.png'],
      activePath: '/src/sidebar.tsx',
      openTabs: [
        makeTab('/src/sidebar.tsx'),
        makeTab('/src/panel.tsx'),
        makeTab('/styles/theme.css'),
        makeTab('/src/main.ts'),
        makeTab('/services/sidebar-service.ts'),
        makeTab('/assets/celer-mark-1024.png'),
      ],
      splitEditor: false,
      focusedGroup: 'A',
      explorerWidth: 280,
      explorerCollapsed: false,
      expandedDirs: [],
    })
    stripClientWidth = 360
    await mount()
    const chip = container.querySelector<HTMLButtonElement>('[data-tab-overflow-chip]')
    expect(chip, '窄容器下必须渲染 ⋯ 折叠组').not.toBeNull()
    expect(chip!.querySelector('[class*="tabOverflowDots"]')?.textContent).toBe('⋯')
    const countText = Number(chip!.querySelector('[class*="tabOverflowCount"]')?.textContent ?? '0')
    expect(countText).toBeGreaterThan(0)

    // 点折叠组弹出 250 宽菜单：列出 hiddenTabs 的带目录前缀路径（不含 tab 图标外的裸文件名）
    act(() => { chip!.click() })
    const menu = document.querySelector('[data-tab-overflow-menu]')!
    expect(menu).not.toBeNull()
    const items = Array.from(menu.querySelectorAll('[data-overflow-tab-item]'))
    expect(items.length).toBe(countText)
    const labels = items.map(i => i.textContent)
    expect(labels.every(t => t !== undefined && t.includes('/') && !t.startsWith('/'))).toBe(true)

    // 稿面 cF5Mq：溢出菜单项图标统一 file-code 12×12（即便隐藏项里含 .png 也不用 image），颜色走 .tabOverflowItemIcon 的 $label-tertiary
    for (const item of items) {
      const iconWrap = item.querySelector('[class*="tabOverflowItemIcon"]')!
      const svg = iconWrap.querySelector('svg.lucide-file-code') as SVGElement | null
      expect(svg, `溢出菜单项 ${item.getAttribute('data-overflow-tab-item')} 必须用 file-code`).not.toBeNull()
      expect(svg!.getAttribute('width')).toBe('12')
      expect(svg!.getAttribute('height')).toBe('12')
      expect(svg!.getAttribute('data-tone')).toBeNull()
    }

    // 点击隐藏菜单里第一个带目录前缀的项：菜单关闭、该 tab 成为 active 且在可见 tab 列表内
    const targetPath = items[0].getAttribute('data-overflow-tab-item')!
    act(() => { (items[0] as HTMLButtonElement).click() })
    expect(document.querySelector('[data-tab-overflow-menu]')).toBeNull()
    const activeTabEl = container.querySelector('[data-editor-tab][data-tab-active]')
    expect(activeTabEl?.getAttribute('data-editor-tab')).toBe(targetPath)
    expect(container.querySelector(`[data-editor-tab="${targetPath}"]`)).not.toBeNull()
  })

  it('tab 右键菜单包含稿面顺序的全部 8 项（在下方拆分 disabled 如实禁用；在下方打开终端 S7 已接通可用）', async () => {
    projectStates.set('/proj', { ...(projectStates.get('/proj') as object), splitEditor: false })
    await mount()
    const tabEl = container.querySelector<HTMLElement>('[data-editor-tab]')!
    act(() => {
      tabEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 60 }))
    })
    const menu = document.querySelector('[data-tab-context-menu]')!
    expect(menu).not.toBeNull()
    const items = Array.from(menu.querySelectorAll('button'))
    expect(items.map(b => b.querySelector('span')?.textContent)).toEqual([
      '关闭', '关闭其他', '关闭右侧', '在右侧拆分', '在下方拆分', '在下方打开终端', '复制路径', '在资源管理器中显示',
    ])
    expect(items[4].disabled).toBe(true)
    expect(items[5].disabled).toBe(false)
    // 「在资源管理器中显示」（items[7]）：普通文件 tab 可用、无快捷键，紧跟复制路径后无分隔线
    expect(items[7].disabled).toBe(false)
    expect(items[7].querySelectorAll('[class*="tabMenuShortcut"]').length).toBe(0)
    expect(menu.children[menu.children.length - 2]).toBe(items[6])
    expect(menu.children[menu.children.length - 1]).toBe(items[7])
    expect(menu.querySelectorAll('[class*="tabMenuDivider"]').length).toBe(3)

    // 点击「在资源管理器中显示」：展开资源管理器并激活该 tab、关闭菜单
    act(() => { items[7].click() })
    expect(document.querySelector('[data-tab-context-menu]')).toBeNull()
    expect(document.querySelector('[data-explorer-right-pane]')).not.toBeNull()
  })

  it('tab 条图标按稿面 jg7WK + S10 IwN1h：普通文件统一 file-code 12×12，Markdown 用 book-open 12×12，图片用 image 12×12，切换选中态同步', async () => {
    projectStates.set('/proj', {
      tabs: ['/src/sidebar.tsx', '/src/panel.tsx', '/styles/theme.css', '/docs/README.md', '/assets/logo.png'],
      activePath: '/src/sidebar.tsx',
      openTabs: [
        makeTab('/src/sidebar.tsx'),
        makeTab('/src/panel.tsx'),
        makeTab('/styles/theme.css'),
        makeTab('/docs/README.md'),
        makeTab('/assets/logo.png'),
      ],
      splitEditor: false,
      focusedGroup: 'A',
      explorerWidth: 280,
      explorerCollapsed: false,
      expandedDirs: [],
    })
    await mount()

    const nonImagePaths = ['/src/sidebar.tsx', '/src/panel.tsx', '/styles/theme.css', '/docs/README.md']
    for (const p of nonImagePaths) {
      const tab = container.querySelector(`[data-editor-tab="${p}"]`)!
      const iconWrap = tab.querySelector('[class*="tabFileIcon"]')!
      // S10 `IwN1h` `XiNYy` 事实变更：`.md` tab 图标改为 book-open 12×12（非普通代码文件的 file-code）。
      const expectedClass = p.endsWith('.md') ? 'svg.lucide-book-open' : 'svg.lucide-file-code'
      const svg = iconWrap.querySelector(expectedClass) as SVGElement | null
      expect(svg, `${p} tab 图标必须是 ${expectedClass}`).not.toBeNull()
      expect(svg!.getAttribute('width')).toBe('12')
      expect(svg!.getAttribute('height')).toBe('12')
      expect(svg!.getAttribute('data-tone')).toBeNull()
      const forbidden = p.endsWith('.md') ? ['lucide-atom', 'lucide-palette', 'lucide-braces', 'lucide-file-code'] : ['lucide-atom', 'lucide-palette', 'lucide-braces', 'lucide-book-open']
      for (const colored of forbidden) {
        expect(iconWrap.querySelector(`svg.${colored}`), `${p} tab 不得混用图标 ${colored}`).toBeNull()
      }
    }

    const imgTab = container.querySelector('[data-editor-tab="/assets/logo.png"]')!
    const imgSvg = imgTab.querySelector('[class*="tabFileIcon"] svg.lucide-image') as SVGElement | null
    expect(imgSvg, 'logo.png tab 图标必须是 image').not.toBeNull()
    expect(imgSvg!.getAttribute('width')).toBe('12')
    expect(imgSvg!.getAttribute('height')).toBe('12')
    expect(imgSvg!.getAttribute('data-tone')).toBeNull()

    // 初始选中 sidebar.tsx；点击 logo.png 后选中态迁移（颜色由 .tabActive .tabFileIcon 驱动）
    expect(container.querySelector('[data-editor-tab="/src/sidebar.tsx"]')?.hasAttribute('data-tab-active')).toBe(true)
    act(() => { imgTab.click() })
    expect(container.querySelector('[data-editor-tab="/assets/logo.png"]')?.hasAttribute('data-tab-active')).toBe(true)
    expect(container.querySelector('[data-editor-tab="/src/sidebar.tsx"]')?.hasAttribute('data-tab-active')).toBe(false)
  })

  it('cF5Mq 溢出菜单定位：top = chip 底 + 4px，右缘距编辑器列右 12px，视口窄时夹紧在 [0, innerWidth] 内', async () => {
    projectStates.set('/proj', {
      tabs: ['/src/sidebar.tsx', '/src/panel.tsx', '/styles/theme.css', '/src/main.ts', '/services/sidebar-service.ts', '/assets/celer-mark-1024.png'],
      activePath: '/src/sidebar.tsx',
      openTabs: [
        makeTab('/src/sidebar.tsx'),
        makeTab('/src/panel.tsx'),
        makeTab('/styles/theme.css'),
        makeTab('/src/main.ts'),
        makeTab('/services/sidebar-service.ts'),
        makeTab('/assets/celer-mark-1024.png'),
      ],
      splitEditor: false,
      focusedGroup: 'A',
      explorerWidth: 280,
      explorerCollapsed: false,
      expandedDirs: [],
    })
    stripClientWidth = 360
    let chipRect = { left: 250, bottom: 36, width: 52, height: 36 }
    let columnRight = 545
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-tab-overflow-chip')) {
        return { ...chipRect, top: chipRect.bottom - 36, right: chipRect.left + chipRect.width } as DOMRect
      }
      if (this.hasAttribute('data-editor-main')) {
        return { width: columnRight, height: 600, left: 0, top: 0, right: columnRight, bottom: 600 } as DOMRect
      }
      if (this.hasAttribute('data-editor-tab')) {
        const w = Math.min(200, (this.textContent?.length ?? 8) * 8 + 35)
        return { width: w, height: 36, left: 0, top: 0, right: w, bottom: 36 } as DOMRect
      }
      return { width: stripClientWidth, height: 36, left: 0, top: 0, right: stripClientWidth, bottom: 36 } as DOMRect
    })

    const getMenu = (): HTMLElement => {
      const el = document.querySelector<HTMLElement>('[data-tab-overflow-menu]')
      expect(el).not.toBeNull()
      return el!
    }

    // 场景 1：稿面列宽 545、chip 底 36 ⇒ 菜单 x=283, y=40（右缘 533 = 545-12）
    await mount()
    const chip = container.querySelector<HTMLButtonElement>('[data-tab-overflow-chip]')!
    expect(chip).not.toBeNull()
    act(() => { chip.click() })
    expect(getMenu().style.top).toBe('40px')
    expect(getMenu().style.left).toBe('283px')

    // 场景 2：视口很窄且列右缘探出视口（chip 靠右）⇒ 菜单右缘夹紧到 innerWidth，left >= 0
    const prevInnerWidth = window.innerWidth
    try {
      window.innerWidth = 400
      columnRight = 800
      chipRect = { left: 720, bottom: 36, width: 52, height: 36 }
      act(() => { chip.click() }) // 关
      act(() => { chip.click() }) // 重开
      expect(getMenu().style.left).toBe(`${400 - 250}px`)
      expect(getMenu().style.top).toBe('40px')
      expect(Number.parseFloat(getMenu().style.left) + 250).toBeLessThanOrEqual(window.innerWidth)

      // 场景 3：列靠左导致按列右算的 left 为负 ⇒ 夹紧到 left = 0（左缘不探出视口）
      window.innerWidth = 1440
      columnRight = 200
      chipRect = { left: 40, bottom: 36, width: 52, height: 36 }
      act(() => { chip.click() })
      act(() => { chip.click() })
      expect(getMenu().style.left).toBe('0px')
      expect(getMenu().style.top).toBe('40px')
    } finally {
      window.innerWidth = prevInnerWidth
    }
  })
})
