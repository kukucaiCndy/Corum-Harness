/**
 * 「工作区」面板默认空态整改守卫（`design.lib.pen` `F8drI` + `KCmdi`，口径 `K7XbLa`）。
 *
 * 钉住三件事：
 * 1. 不传 props（或传空数组）时渲染空态，绝不渲染设计稿示例 tab / 示例节点 /
 *    `contentHint` / `explorerHint` 说明性文字；文件 tab 条仍保留「打开文件」`+` 按钮；
 * 2. 传入真实 `tabs` / `nodes` 时仍按传入内容渲染，不走对应空态；
 * 3. CSS 关键几何 / 字号 / 字色逐值对齐设计稿 `F8drI` 与 `KCmdi`。
 *
 * @module @corum/corum-celer-ui/tests/workspace-panel-empty
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { WorkspacePanel } from '../src/client/WorkspacePanel.tsx'

const cssPath = fileURLToPath(new URL('../src/client/WorkspacePanel.module.css', import.meta.url))

/** 去掉注释后按规则块解析 CSS，返回 selector → declarations map（只解析顶层简单选择器）。 */
function readCssRules(): Map<string, Map<string, string>> {
  const raw = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = new Map<string, Map<string, string>>()
  for (const match of raw.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const selector = (match[1] ?? '').trim()
    const body = match[2] ?? ''
    const decls = new Map<string, string>()
    for (const line of body.split(';')) {
      const idx = line.indexOf(':')
      if (idx === -1) continue
      const prop = line.slice(0, idx).trim()
      const value = line.slice(idx + 1).trim()
      if (prop !== '' && value !== '') decls.set(prop, value)
    }
    rules.set(selector, decls)
  }
  return rules
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('工作区面板 · 默认空态（不传 props / 空数组）', () => {
  const html = renderToStaticMarkup(h(WorkspacePanel))

  it('不渲染示例 tab、示例节点与说明性文字', () => {
    for (const sample of [
      'session.ts',
      'diff · 3',
      'avatar.png',
      'src',
      'client',
      'host',
      'package.json',
      '编辑器内容：代码 / diff / 图片预览 / 素材预览',
      '工作区常驻列 210 · 可拖 160–360',
    ]) {
      expect(html).not.toContain(sample)
    }
    expect(html).not.toContain('data-file-tab-id=')
    expect(html).not.toContain('data-node-id=')
    expect(html).not.toContain('role="tab"')
  })

  it('文件 tab 条仍保留「打开文件」+ 按钮，资源管理器列宽手柄仍在', () => {
    expect(html).toContain('aria-label="打开文件"')
    expect(html).toContain('data-testid="resize-explorer"')
  })

  it('渲染 ① 空态 · 未打开文件：watermark + 4 行 shortcuts + tip', () => {
    expect(html).toContain('data-workspace-empty="editor"')
    expect(html).toContain('data-empty-watermark="true"')
    const keys = [...html.matchAll(/data-shortcut-key="true">([^<]+)<\/span>/g)].map(m => m[1])
    const labels = [...html.matchAll(/data-shortcut-label="true">([^<]+)<\/span>/g)].map(m => m[1])
    expect(keys).toEqual(['⇧⌘P', '⌘P', '⌘O', '⌘N'])
    expect(labels).toEqual(['命令面板', '快速打开', '打开文件', '新建文件'])
    // 稿面是纯展示，不渲染成按钮
    expect(html).not.toContain('data-shortcut-key="true"></button>')
    expect(html).toContain('也可以把文件拖进窗口')
  })

  it('渲染 ② 空态 · 未打开文件夹：head + d + link（无桌面桥时 disabled 降级）', () => {
    expect(html).toContain('data-workspace-empty="explorer"')
    expect(html).toContain('未打开文件夹')
    expect(html).toContain('打开后在这里浏览项目文件。')
    expect(html).toContain('打开文件夹…')
    // node 渲染环境无 window ⇒ 如实降级 disabled + title，不做假链接
    expect(html).toMatch(/<button[^>]*disabled[^>]*title="[^"]*window\.corumDesktop\.pickDirectory[^"]*"[^>]*>打开文件夹…<\/button>/)
  })

  it('显式传空数组 [] 与完全不传 props 等价', () => {
    const emptyPropsHtml = renderToStaticMarkup(h(WorkspacePanel, { tabs: [], nodes: [] }))
    expect(emptyPropsHtml).toBe(html)
  })

  it('有桌面桥 pickDirectory 时 link 可点击（不禁用、不带降级 title）', () => {
    const pickDirectory = vi.fn(async () => ({ path: null, cancelled: true }))
    vi.stubGlobal('window', { corumDesktop: { pickDirectory } })
    const bridgedHtml = renderToStaticMarkup(h(WorkspacePanel))
    expect(bridgedHtml).toContain('data-open-folder="true"')
    expect(bridgedHtml).not.toMatch(/<button[^>]*disabled[^>]*>打开文件夹…<\/button>/)
  })
})

describe('工作区面板 · 传入真实数据时仍按传入渲染', () => {
  it('传 tabs 与 nodes ⇒ 渲染传入内容，不渲染对应空态', () => {
    const html = renderToStaticMarkup(h(WorkspacePanel, {
      tabs: [{ id: 'real-1', name: 'index.ts', kind: 'code', active: true }],
      nodes: [{ id: 'real-n1', name: 'packages', depth: 0, kind: 'folder', expanded: true }],
    }))
    expect(html).toContain('data-file-tab-id="real-1"')
    expect(html).toContain('index.ts')
    expect(html).toContain('data-node-id="real-n1"')
    expect(html).toContain('packages')
    expect(html).toContain('aria-label="打开文件"')
    expect(html).not.toContain('data-workspace-empty=')
    expect(html).not.toContain('命令面板')
    expect(html).not.toContain('未打开文件夹')
  })

  it('tabs 非空但 nodes 为空 ⇒ 只显示文件 tab，资源管理器仍走空态', () => {
    const html = renderToStaticMarkup(h(WorkspacePanel, {
      tabs: [{ id: 'real-1', name: 'index.ts', kind: 'code' }],
      nodes: [],
    }))
    expect(html).toContain('index.ts')
    expect(html).not.toContain('data-workspace-empty="editor"')
    expect(html).not.toContain('命令面板')
    expect(html).toContain('data-workspace-empty="explorer"')
  })

  it('nodes 非空但 tabs 为空 ⇒ 资源管理器显示节点，编辑器仍走空态', () => {
    const html = renderToStaticMarkup(h(WorkspacePanel, {
      tabs: [],
      nodes: [{ id: 'real-n1', name: 'packages', depth: 0, kind: 'folder' }],
    }))
    expect(html).toContain('data-workspace-empty="editor"')
    expect(html).toContain('命令面板')
    expect(html).not.toContain('data-workspace-empty="explorer"')
    expect(html).toContain('packages')
  })
})

describe('工作区面板 · 空态 CSS 规格守卫（F8drI / KCmdi）', () => {
  const rules = readCssRules()
  const decl = (selector: string, prop: string): string | undefined => rules.get(selector)?.get(prop)

  it('① 空态 · 未打开文件几何与字体', () => {
    expect(decl('.emptyFileState', 'width')).toBe('100%')
    expect(decl('.emptyFileState', 'height')).toBe('100%')
    expect(decl('.emptyFileState', 'padding')).toBe('24px')
    expect(decl('.emptyFileState', 'align-items')).toBe('center')
    expect(decl('.emptyFileState', 'justify-content')).toBe('center')

    expect(decl('.emptyCol', 'flex-direction')).toBe('column')
    expect(decl('.emptyCol', 'gap')).toBe('18px')
    expect(decl('.emptyCol', 'align-items')).toBe('center')

    expect(decl('.watermark', 'width')).toBe('64px')
    expect(decl('.watermark', 'height')).toBe('64px')
    expect(decl('.watermark', 'opacity')).toBe('0.16')

    expect(decl('.shortcuts', 'flex-direction')).toBe('column')
    expect(decl('.shortcuts', 'gap')).toBe('9px')

    expect(decl('.shortcut', 'align-items')).toBe('center')
    expect(decl('.shortcut', 'gap')).toBe('12px')

    expect(decl('.shortcutKey', 'width')).toBe('44px')
    expect(decl('.shortcutKey', 'font-family')).toContain('JetBrains Mono')
    expect(decl('.shortcutKey', 'font-size')).toBe('10.5px')
    expect(decl('.shortcutKey', 'font-weight')).toBe('400')
    expect(decl('.shortcutKey', 'text-align')).toBe('right')
    expect(decl('.shortcutKey', 'color')).toBe('var(--celer-label-tertiary)')

    expect(decl('.shortcutLabel', 'width')).toBe('60px')
    expect(decl('.shortcutLabel', 'font-family')).toContain('Inter')
    expect(decl('.shortcutLabel', 'font-size')).toBe('12px')
    expect(decl('.shortcutLabel', 'font-weight')).toBe('400')
    expect(decl('.shortcutLabel', 'color')).toBe('var(--celer-label-secondary)')

    expect(decl('.emptyTip', 'font-size')).toBe('10.5px')
    expect(decl('.emptyTip', 'color')).toBe('var(--celer-label-dimmed)')
  })

  it('② 空态 · 未打开文件夹几何与字体', () => {
    expect(decl('.explorerEmpty', 'flex-direction')).toBe('column')
    expect(decl('.explorerEmpty', 'padding')).toBe('14px')
    expect(decl('.explorerEmpty', 'gap')).toBe('3px')

    expect(decl('.explorerEmptyHead', 'align-items')).toBe('center')
    expect(decl('.explorerEmptyHead', 'gap')).toBe('6px')
    expect(decl('.explorerEmptyTitle', 'font-family')).toContain('Inter')
    expect(decl('.explorerEmptyTitle', 'font-size')).toBe('11.5px')
    expect(decl('.explorerEmptyTitle', 'font-weight')).toBe('600')
    expect(decl('.explorerEmptyTitle', 'color')).toBe('var(--celer-label-secondary)')

    expect(decl('.explorerEmptyDesc', 'font-family')).toContain('Inter')
    expect(decl('.explorerEmptyDesc', 'font-size')).toBe('10.5px')
    expect(decl('.explorerEmptyDesc', 'line-height')).toBe('1.5')
    expect(decl('.explorerEmptyDesc', 'color')).toBe('var(--celer-label-tertiary)')

    expect(decl('.explorerLink', 'font-family')).toContain('Inter')
    expect(decl('.explorerLink', 'font-size')).toBe('11px')
    expect(decl('.explorerLink', 'font-weight')).toBe('400')
    expect(decl('.explorerLink', 'color')).toBe('var(--celer-brand-accent)')

    // 资源管理器外层列宽与拖拽内边距保持原样
    expect(decl('.explorer', 'padding')).toBe('0 calc(12px * var(--corum-density-scale, 1))')
  })
})
