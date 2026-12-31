// @vitest-environment jsdom
/**
 * `编辑器.pen` S4 树右键菜单（`cmvPu`）与无底栏整改验证：
 * - 容器规格 236 / `$menu-bg`（light #FFFFFF / dark #1B1B27）/ 阴影 / pad 6 / gap 2 / r0 / 1px `$glass-border`；
 * - 菜单项 28 高 / pad 0 10 / gap 10 / 12 字号；快捷键 10.5 `$label-tertiary`；分隔线满宽 margin 0；
 * - `RP6iG` 文件名标题头、项 1「在编辑器中打开」+ Enter、「在右侧打开」（传/不传 onOpenInRight）、
 *   「引用到上下文」MessageSquarePlus 12×12 `$brand-accent` 且调 onAddToChat、「在文件管理器中显示」；
 * - `explorerFoot` 底栏从 DOM 移除；树行高 24 / 缩进 14 / 图标 11 / 字号 12 / 头部 5 钮 / 标题 11.5 不变；
 * - EditorColumn 集成：点「在右侧打开」后 B 组 tab 含被右键文件。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ExplorerPane, type ExplorerPaneProps } from '../src/client/editor/ExplorerPane.tsx'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: () => 'typescript',
  MonacoEditor: (props: { file: { path: string } }) => createElement('div', { 'data-monaco-editor': '', 'data-mock-monaco': props.file.path }),
}))
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({ DiffViewer: () => null }))
vi.mock('../src/client/editor/PreviewView.tsx', () => ({
  ImagePreview: () => null,
  MarkdownPreview: () => null,
  SvgPreview: () => null,
  VideoPreview: () => null,
}))
vi.mock('../src/client/editor/BrowserPanel.tsx', () => ({ BrowserPanel: () => null }))
vi.mock('@corum/corum-ui-base/client', () => ({ ConfirmDialog: () => null }))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')
const explorerCss = readFileSync(join(process.cwd(), 'src/client/editor/ExplorerPane.module.css'), 'utf8')

const cssBlock = (selector: string): string =>
  explorerCss.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`))?.[1] ?? ''

const TREE_ENTRIES: Record<string, { name: string; type: 'dir' | 'file' }[]> = {
  '/': [{ name: 'src', type: 'dir' }, { name: 'sidebar.tsx', type: 'file' }],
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
    getAbsolutePath: async () => null,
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
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() =>
    ({ width: 236, height: 320, left: 20, top: 20, right: 256, bottom: 340, x: 20, y: 20, toJSON: () => ({}) }) as DOMRect)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  document.body.querySelectorAll('[class*="contextMenu"]').forEach(el => el.remove())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function renderPane(props: ExplorerPaneProps): Promise<void> {
  await act(async () => {
    root.render(createElement(ExplorerPane, props))
    await new Promise(r => setTimeout(r, 20))
  })
}

function contextMenuNode(path: string): HTMLElement {
  act(() => {
    container.querySelector<HTMLElement>(`[data-tree-path="${path}"]`)!.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
    )
  })
  const menu = document.body.querySelector<HTMLElement>('[class*="contextMenu"]:not([class*="contextMenuItem"]):not([class*="contextMenuLabel"])')
  expect(menu, '右键菜单容器应已挂载到 body').not.toBeNull()
  return menu!
}

const itemByLabel = (menu: HTMLElement, label: string): HTMLButtonElement | undefined =>
  Array.from(menu.querySelectorAll<HTMLButtonElement>('button')).find(b => b.querySelector('[class*="contextMenuLabel"]')?.textContent === label || (b.textContent === label))

describe('cmvPu 右键菜单与无底栏', () => {
  it('CSS 容器 / 项 / 快捷键 / 分隔线 / 底栏移除 / 280 档规格不回归', () => {
    const menuBlock = cssBlock('.contextMenu')
    expect(menuBlock).toMatch(/width:\s*236px/)
    expect(menuBlock).not.toMatch(/min-width/)
    expect(menuBlock).toMatch(/background:\s*#FFFFFF/)
    expect(menuBlock).not.toMatch(/--corum-glass-2|--corum-popup-bg/)
    expect(menuBlock).toMatch(/box-shadow:\s*0 12px 32px #00000080/)
    expect(menuBlock).toMatch(/padding:\s*6px/)
    expect(menuBlock).toMatch(/gap:\s*2px/)
    expect(menuBlock).toMatch(/border-radius:\s*0/)
    expect(menuBlock).toMatch(/border:\s*1px solid var\(--corum-glass-border\)/)
    expect(explorerCss).toMatch(/body\[data-ds-dark-theme\]\s+\.contextMenu\s*\{[^}]*background:\s*#1B1B27/)

    const headerBlock = cssBlock('.contextMenuHeader')
    expect(headerBlock).toMatch(/font-family:\s*'Inter'/)
    expect(headerBlock).toMatch(/font-size:\s*calc\(11px \* var\(--corum-ui-font-scale, 1\)\)/)
    expect(headerBlock).toMatch(/font-weight:\s*600/)
    expect(headerBlock).toMatch(/color:\s*var\(--dsw-alias-label-tertiary\)/)

    const itemBlock = cssBlock('.contextMenuItem')
    expect(itemBlock).toMatch(/height:\s*28px/)
    expect(itemBlock).toMatch(/padding:\s*0 10px/)
    expect(itemBlock).toMatch(/gap:\s*10px/)
    expect(itemBlock).toMatch(/font-size:\s*calc\(12px \* var\(--corum-ui-font-scale, 1\)\)/)
    expect(itemBlock).toMatch(/font-weight:\s*normal/)

    const shortcutBlock = cssBlock('.contextMenuShortcut')
    expect(shortcutBlock).toMatch(/font-size:\s*calc\(10\.5px \* var\(--corum-ui-font-scale, 1\)\)/)
    expect(shortcutBlock).toMatch(/color:\s*var\(--dsw-alias-label-tertiary\)/)
    expect(shortcutBlock).toMatch(/margin-left:\s*auto/)

    const dividerBlock = cssBlock('.contextMenuDivider')
    expect(dividerBlock).toMatch(/height:\s*1px/)
    expect(dividerBlock).toMatch(/margin:\s*0/)
    expect(explorerCss).toMatch(/\.contextMenuAccent[^{]*\{[^}]*color:\s*var\(--corum-brand-accent\)/)

    expect(explorerCss).not.toMatch(/\.explorerFoot\b/)
    // 280 档树与头部规格不动
    expect(cssBlock('.node')).toMatch(/height:\s*24px/)
    expect(cssBlock('.node')).toMatch(/font-size:\s*calc\(12px \* var\(--corum-ui-font-scale, 1\)\)/)
    expect(cssBlock('.dirIcon')).toMatch(/width:\s*11px/)
    expect(cssBlock('.titlebarTitle')).toMatch(/font-size:\s*calc\(11\.5px \* var\(--corum-ui-font-scale, 1\)\)/)
    expect(cssBlock('.titlebarTitle')).toMatch(/color:\s*var\(--dsw-alias-label-tertiary\)/)
  })

  it('文件右键：标题头 = 文件名、项文案与顺序、Enter 快捷键、MessageSquarePlus 12×12 与 onAddToChat、无 explorerFoot', async () => {
    const onAddToChat = vi.fn()
    const onOpenFile = vi.fn()
    const onOpenInRight = vi.fn()
    const revealInFinder = vi.fn()
    await renderPane(makeProps({ onAddToChat, onOpenFile, onOpenInRight, revealInFinder }))

    // 底栏已删，头部仍 5 个 26×26 钮
    expect(container.querySelector('[class*="explorerFoot"]')).toBeNull()
    expect(container.querySelector('[data-explorer-header]')?.querySelectorAll('[class*="titlebarActions"] button').length).toBe(5)

    const menu = contextMenuNode('/sidebar.tsx')
    const header = menu.querySelector<HTMLElement>('[data-explorer-menu-header]')
    expect(header).not.toBeNull()
    expect(header!.className).toContain('contextMenuHeader')
    expect(header!.textContent).toBe('sidebar.tsx')

    const labels = Array.from(menu.querySelectorAll<HTMLButtonElement>('button'))
      .map(b => b.querySelector('[class*="contextMenuLabel"]')?.textContent)
    // 缺陷 5：稿面 `cmvPu` 原序 9 项在前（「固定打开」是稿面外新增项，不再插在第 3 位、
    // 其后的 SEP 也不再压在「复制路径」前）；重命名/删除 紧跟稿面 SEP，稿面外新增项排最后。
    expect(labels.slice(0, 9)).toEqual([
      '在编辑器中打开', '在右侧打开', '复制路径', '复制相对路径', '引用到上下文', '在文件管理器中显示',
      '重命名', '删除', '固定打开',
    ])
    expect(labels.slice(9)).toEqual(['新建文件', '新建文件夹', '复制', '剪切', '选择以进行比较'])
    expect(labels.indexOf('重命名')).toBeGreaterThan(labels.indexOf('在文件管理器中显示'))
    expect(labels.indexOf('重命名')).toBeLessThan(labels.indexOf('删除'))
    expect(labels).not.toContain('在 Finder 中显示')
    expect(labels).not.toContain('添加到对话')

    // 项 1 快捷键 Enter 右对齐；其它项不编快捷键
    const openItem = itemByLabel(menu, '在编辑器中打开')!
    expect(openItem.querySelector('[class*="contextMenuShortcut"]')?.textContent).toBe('Enter')
    expect(itemByLabel(menu, '在右侧打开')!.querySelector('[class*="contextMenuShortcut"]')).toBeNull()
    expect(itemByLabel(menu, '引用到上下文')!.querySelector('[class*="contextMenuShortcut"]')).toBeNull()

    // 引用到上下文：MessageSquarePlus 12×12，项与图标同为 brand-accent
    const quoteItem = itemByLabel(menu, '引用到上下文')!
    const icon = quoteItem.querySelector('svg')!
    expect(icon).not.toBeNull()
    expect(icon.getAttribute('width')).toBe('12')
    expect(icon.getAttribute('height')).toBe('12')
    expect(quoteItem.className).toContain('contextMenuAccent')
    expect(icon.parentElement?.className).toContain('contextMenuLabel')
    act(() => { quoteItem.click() })
    expect(onAddToChat).toHaveBeenCalledWith('/sidebar.tsx')

    // 在右侧打开调能力 prop
    const menu2 = contextMenuNode('/sidebar.tsx')
    act(() => { itemByLabel(menu2, '在右侧打开')!.click() })
    expect(onOpenInRight).toHaveBeenCalledWith('/sidebar.tsx')

    // 在文件管理器中显示调原 revealInFinder
    const menu3 = contextMenuNode('/sidebar.tsx')
    act(() => { itemByLabel(menu3, '在文件管理器中显示')!.click() })
    expect(revealInFinder).toHaveBeenCalledWith('/sidebar.tsx')

    // 在编辑器中打开调 onOpenFile
    const menu4 = contextMenuNode('/sidebar.tsx')
    act(() => { itemByLabel(menu4, '在编辑器中打开')!.click() })
    expect(onOpenFile).toHaveBeenCalledWith('/sidebar.tsx')
  })

  it('不传 onOpenInRight 时「在右侧打开」不渲染；目录右键显示目录名头且不加文件专属项；空白区右键无标题头', async () => {
    await renderPane(makeProps())
    const fileMenu = contextMenuNode('/sidebar.tsx')
    expect(itemByLabel(fileMenu, '在右侧打开')).toBeUndefined()
    expect(itemByLabel(fileMenu, '在编辑器中打开')).toBeDefined()

    const dirMenu = contextMenuNode('/src')
    expect(dirMenu.querySelector('[data-explorer-menu-header]')?.textContent).toBe('src')
    expect(itemByLabel(dirMenu, '在右侧打开')).toBeUndefined()
    expect(itemByLabel(dirMenu, '在编辑器中打开')).toBeUndefined()
    expect(itemByLabel(dirMenu, '刷新')).toBeDefined()
    expect(itemByLabel(dirMenu, '引用到上下文')).toBeDefined()

    act(() => {
      container.querySelector<HTMLElement>('[data-tree-body]')!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
      )
    })
    const blankMenu = document.body.querySelector<HTMLElement>('[class*="contextMenu"]:not([class*="contextMenuItem"]):not([class*="contextMenuLabel"])')!
    expect(blankMenu.querySelector('[data-explorer-menu-header]')).toBeNull()
    expect(itemByLabel(blankMenu, '新建文件')).toBeDefined()
  })

  it('EditorColumn 集成：右键文件点「在右侧打开」后开启分栏且 B 组 tabs 含该文件', async () => {
    localStorage.clear()
    const projectStates = new Map<string, unknown>()
    const makeTab = (p: string) => ({
      path: p, title: p.split('/').pop() ?? p, content: '', savedContent: '', language: 'typescript',
      error: null, externalChanged: false, preview: false,
    })
    projectStates.set('/proj', {
      tabs: ['/sidebar.tsx'], activePath: '/sidebar.tsx', openTabs: [makeTab('/sidebar.tsx')],
      splitEditor: false, focusedGroup: 'A', explorerWidth: 280, explorerCollapsed: false, expandedDirs: [],
    })
    const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
    const injected = {
      workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
      projectStates,
      closeRegion: () => {},
      editorApi: { openFile: null, openContentDiff: null, hasUnsavedChanges: null, toggleExplorer: null },
      showEditor: () => {},
      explorer: {
        listDir: async (p: string) => ({ ok: true, value: { entries: [{ name: 'a.ts', type: 'file' as const }, ...(p === '/' ? [{ name: 'sidebar.tsx', type: 'file' as const }] : [])] } }),
        generation: { getSnapshot: () => 0, subscribe: () => () => {} },
        workspaceRoot: { get: () => workspaceSnapshot },
      },
      readFile: async (p: string) => ({ ok: true, value: { content: `// ${p}`, language: 'typescript' } }),
      readBinary: async () => ({ ok: false }),
      writeFile: async () => ({ ok: true }),
      mkdirp: async () => ({ ok: true }),
      deletePath: async () => ({ ok: true }),
      renamePath: async () => ({ ok: true }),
      absolutePath: async (p: string) => ({ ok: true, value: { absolutePath: `/abs/proj${p}` } }),
      revealPath: async () => ({ ok: true }),
      addToConversation: () => ({ ok: true }),
      addSelectionToConversation: async () => ({ ok: true }),
      releaseExternalPreview: async () => {},
      startWatch: async () => ({ ok: true }),
      onFileChanged: () => () => {},
    }
    await act(async () => {
      root.render(createElement(EditorColumn as never, injected))
      await new Promise(r => setTimeout(r, 20))
    })
    contextMenuNode('/a.ts')
    const item = itemByLabel(document.body.querySelector<HTMLElement>('[class*="contextMenu"]:not([class*="contextMenuItem"]):not([class*="contextMenuLabel"])')!, '在右侧打开')!
    await act(async () => {
      item.click()
      await new Promise(r => setTimeout(r, 20))
    })
    expect(container.querySelectorAll('[data-tab-strip]').length).toBe(2)
    const groupBTabs = Array.from(container.querySelectorAll('[data-tab-strip="B"] [data-editor-tab]')).map(el => el.getAttribute('data-editor-tab'))
    expect(groupBTabs).toContain('/a.ts')
  })
})
