// @vitest-environment jsdom
/**
 * 资源管理器 A7/B3 图标映射与 B4 层级缩进真实 DOM 守卫（稿面 `编辑器.pen` `soe23` / `fOOhE`）：
 * ① `FileTypeIcon` 按后缀映射到稿面 lucide 轮廓与 token（`data-tone`），树内默认 11×11、显式 size=12 为 12×12；
 * ② 目录行图标为 `folder`/`folder-open` 且 `$folder-icon` 着色（data-tone="folder-icon"）；
 * ③ 树行按层级缩进（稿面 indent 0/14/28 + pad-left 6 ⇒ inline paddingLeft 6 / 20 / 34px）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ExplorerPane, FileTypeIcon } from '../src/client/editor/ExplorerPane.tsx'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  // jsdom 未实现 scrollIntoView
  Element.prototype.scrollIntoView = () => {}
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  vi.unstubAllGlobals()
})

function renderIcon(name: string, size?: number): SVGElement {
  act(() => {
    root.render(size === undefined ? createElement(FileTypeIcon, { name }) : createElement(FileTypeIcon, { name, size }))
  })
  const svg = container.querySelector('svg') as SVGElement | null
  expect(svg).not.toBeNull()
  return svg as SVGElement
}

describe('A7/B3 FileTypeIcon 按 soe23 后缀映射图标与颜色 token', () => {
  it('核心 6 档后缀逐档断言（.tsx / .css / .ts / .json / .md）图标、轮廓名与 token', () => {
    const cases = [
      { name: 'sidebar.tsx', icon: 'atom', tone: 'file-tsx' },
      { name: 'theme.css', icon: 'palette', tone: 'file-css' },
      { name: 'main.ts', icon: 'file-code', tone: 'file-ts' },
      { name: 'package.json', icon: 'braces', tone: 'file-json' },
      { name: 'README.md', icon: 'book-open', tone: 'file-md' },
    ]
    for (const c of cases) {
      const svg = renderIcon(c.name)
      expect(svg.getAttribute('data-icon')).toBe(c.icon)
      expect(svg.getAttribute('data-tone')).toBe(c.tone)
      expect(svg.getAttribute('width')).toBe('11')
      expect(svg.getAttribute('height')).toBe('11')
      expect(svg.getAttribute('class')).toContain('fileIcon')
    }
  })

  it('四种 S1 轮廓 atom / palette / braces / book-open 与目录/回退语义正确，tab 12×12 与树 11×11 两档尺寸正确', () => {
    const extra = [
      { name: 'tsconfig.json', icon: 'braces', tone: 'file-json' },
      { name: 'a.MDX', icon: 'book-open', tone: 'file-md' },
      { name: '.env.local', icon: 'key', tone: 'file-json' },
      { name: 'Dockerfile', icon: 'container', tone: 'file-ts' },
      { name: 'Makefile', icon: 'wrench', tone: 'file-json' },
      { name: 'unknown.xyz', icon: 'file', tone: 'label-tertiary' },
    ]
    for (const c of extra) {
      const svg = renderIcon(c.name)
      expect(svg.getAttribute('data-icon')).toBe(c.icon)
      expect(svg.getAttribute('data-tone')).toBe(c.tone)
    }
    const treeIcon = renderIcon('sidebar.tsx')
    expect(treeIcon.getAttribute('width')).toBe('11')
    const tabIcon = renderIcon('sidebar.tsx', 12)
    expect(tabIcon.getAttribute('width')).toBe('12')
    expect(tabIcon.getAttribute('height')).toBe('12')
  })
})

describe('B4 树行按层级缩进与目录图标着色', () => {
  // 缩进基准从 6 改成 10（缺陷 4）：稿面树行 `padding: [0, 8, 0, 6]` 之后第一个子节点是占位
  // `indent` 空框，图标与它之间还要再吃一个 `gap: 4` ⇒ 基准 6 + 4 = 10。既有断言按**正确的设计值**
  // 更新（不是放宽）：6/20/34 → 10/24/38，并补上「名字起点 x」的坐标断言（40/54/53 与稿面一致）。
  it('0/1/2 级树行 paddingLeft 为 10 / 24 / 38px（indent 0/14/28 + 基准 10），目录图标用 folder-icon token', async () => {
    const entriesByPath: Record<string, Array<{ name: string; type: 'dir' | 'file' }>> = {
      '/': [
        { name: 'src', type: 'dir' },
        { name: 'package.json', type: 'file' },
      ],
      '/src': [{ name: 'components', type: 'dir' }],
      '/src/components': [{ name: 'sidebar.tsx', type: 'file' }],
    }
    await act(async () => {
      root.render(createElement(ExplorerPane, {
        listDir: async (path: string) => ({ ok: true, value: { entries: entriesByPath[path] ?? [] } }),
        generation: { getSnapshot: () => 0, subscribe: () => () => {} },
        workspaceRoot: { get: () => ({ root: '/proj', rootName: 'proj', status: 'ready' as const }) },
        onToggleCollapsed: () => {},
        onOpenFile: () => {},
        activeFilePath: null,
        expandedPaths: ['/src', '/src/components'],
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
        workspacePath: '/proj',
      }))
      await new Promise<void>(r => { setTimeout(r, 20) })
    })

    const row0 = container.querySelector('[data-tree-path="/src"]') as HTMLElement
    const row1 = container.querySelector('[data-tree-path="/src/components"]') as HTMLElement
    const row2 = container.querySelector('[data-tree-path="/src/components/sidebar.tsx"]') as HTMLElement
    const rowRootFile = container.querySelector('[data-tree-path="/package.json"]') as HTMLElement
    expect(row0).not.toBeNull()
    expect(row1).not.toBeNull()
    expect(row2).not.toBeNull()
    expect(row0.style.paddingLeft).toBe('10px')
    expect(rowRootFile.style.paddingLeft).toBe('10px')
    expect(row1.style.paddingLeft).toBe('24px')
    expect(row2.style.paddingLeft).toBe('38px')

    // 缺陷 4 的坐标算式：目录行 paddingLeft + chevron 11 + gap 4 + 目录图标 11 + gap 4 = 名字起点
    // （depth0 → 40 / depth1 → 54）；文件行 paddingLeft + 文件图标 11 + gap 4 = 名字起点
    // （depth0 → 25 / depth2 → 53）。全部等于稿面坐标表。
    const nameX = (row: HTMLElement) => {
      const pad = parseFloat(row.style.paddingLeft)
      const isDir = row.querySelector('svg.lucide-folder-open, svg.lucide-folder') !== null
      return isDir ? pad + 11 + 4 + 11 + 4 : pad + 11 + 4
    }
    expect(nameX(row0)).toBe(40)
    expect(nameX(row1)).toBe(54)
    expect(nameX(rowRootFile)).toBe(25)
    expect(nameX(row2)).toBe(53)

    // 目录图标 $folder-icon + 展开/收起轮廓 + 11×11
    const dirIcon = row0.querySelector('svg.lucide-folder-open') as SVGElement
    expect(dirIcon).not.toBeNull()
    expect(dirIcon.getAttribute('data-tone')).toBe('folder-icon')
    expect(dirIcon.getAttribute('width')).toBe('11')

    // 文件图标在树内 11×11，走 soe23 映射
    const fileIcon = row2.querySelector('svg.lucide-atom') as SVGElement
    expect(fileIcon).not.toBeNull()
    expect(fileIcon.getAttribute('data-tone')).toBe('file-tsx')
    expect(fileIcon.getAttribute('width')).toBe('11')
    expect(fileIcon.getAttribute('height')).toBe('11')
  })
})
