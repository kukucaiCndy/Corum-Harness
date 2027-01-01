/**
 * 右侧工作区空态整改守卫：
 *
 * 1. **右区整体空态**（`design.lib.pen` `vSKbj`「空态 · 工作区」+ 规则 `B02CP` / `O13Gt`）：
 *    渲染在 `PanelContainer`（右区 TAB 容器）当 `panels.open` 为空时 —— 关掉最后一个 tab
 *    进空态，右区整列不关掉；欢迎引导 + 4 张快捷打开面板卡片 + 底部快捷提示。
 *    旧 `F8drI` / `KCmdi` 已从 `design.lib.pen` 移除，**不属于右区空态**。
 * 2. **「工作区 / 编辑器」面板内两处空态**：旧稿已迁至 `编辑器.pen` §06
 *    （未打开文件 `Kfhv2`、未打开文件夹 `bnElO`），由 `WorkspacePanel` 按新位置规格实现。
 * 3. **不显示设计稿示例数据**（上一轮核心成果）：`WorkspacePanel` 未传 `tabs` / `nodes`
 *    时不渲染示例文件 / 示例目录 / 说明性占位文字；`DESIGN_FILE_TABS` / `DESIGN_EXPLORER_NODES`
 *    仅保留 `@deprecated` 导出供显式引用。
 *
 * @module @corum/corum-celer-ui/tests/workspace-panel-empty
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { PanelContainer, PanelEmpty } from '../src/client/PanelContainer.tsx'
import { WorkspacePanel, DESIGN_FILE_TABS, DESIGN_EXPLORER_NODES } from '../src/client/WorkspacePanel.tsx'
import type { PanelRegistryState } from '../src/client/panel-registry.ts'

const panelCssPath = fileURLToPath(new URL('../src/client/PanelContainer.module.css', import.meta.url))
const workspaceCssPath = fileURLToPath(new URL('../src/client/WorkspacePanel.module.css', import.meta.url))

/** 去掉注释后按规则块解析 CSS，返回 selector → declarations map（只解析顶层简单选择器）。 */
function readCssRules(path: string): Map<string, Map<string, string>> {
  const raw = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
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

describe('右区整体空态 · vSKbj（工作区无打开面板）', () => {
  const state: PanelRegistryState = {
    registered: [
      { id: 'workspace', title: '工作区', kind: 'builtin' },
      { id: 'editor', title: '编辑器', kind: 'builtin' },
      { id: 'settings', title: '设置', kind: 'builtin' },
      { id: 'browser', title: '浏览器', kind: 'extension' },
    ],
    open: [],
    active: null,
  }
  const html = renderToStaticMarkup(h(PanelContainer, {
    state,
    renderPanel: () => null,
    onOpen: () => {},
    pickerOpen: false,
    onClosePicker: () => {},
  }))

  it('触发条件：panels.open 为空（active 为 null）时渲染 vSKbj；有打开面板时不渲染', () => {
    expect(html).toContain('data-panel-empty="true"')
    expect(html).toContain('工作区已就绪')

    const nonEmptyHtml = renderToStaticMarkup(h(PanelContainer, {
      state: { ...state, open: ['editor'], active: 'editor' },
      renderPanel: () => h('div', null, '真实编辑器内容'),
      onOpen: () => {},
      pickerOpen: false,
      onClosePicker: () => {},
    }))
    expect(nonEmptyHtml).not.toContain('data-panel-empty="true"')
    expect(nonEmptyHtml).toContain('真实编辑器内容')
  })

  it('hero：56×56 / opacity 0.22 watermark + title「工作区已就绪」+ desc 全文', () => {
    expect(html).toContain('data-empty-watermark="true"')
    expect(html).toContain('width="56"')
    expect(html).toContain('height="56"')
    expect(html).toContain('viewBox="0 0 56 56"')
    // 三层 $mark-cream 开口环 + $mark-pink 粉点
    expect(html.match(/stroke="var\(--celer-mark-cream\)"/g)?.length).toBe(3)
    expect(html).toContain('fill="var(--celer-mark-pink)"')
    expect(html).toContain('x="28.532"')
    expect(html).toContain('y="26.124"')
    expect(html).toContain('工作区已就绪')
    expect(html).toContain('左侧对话涉及的文件、预览或面板会在此展开，也可以直接打开面板开始。')
  })

  it('不显示旧右区空态文案，也不混入旧编辑器/未打开文件夹空态', () => {
    expect(html).not.toContain('右侧面板已全部关闭')
    expect(html).not.toContain('打开一个面板，或从左侧会话直接进入工作区。')
    // 上一轮的 WorkspacePanel 空态快捷键组合（key + label 成对）不属于 vSKbj
    expect(html).not.toContain('data-shortcut-key="true"')
    expect(html).not.toContain('快速打开')
    expect(html).not.toContain('新建文件')
    expect(html).not.toContain('也可以把文件拖进窗口')
    expect(html).not.toContain('未打开文件夹')
    expect(html).not.toContain('打开后在这里浏览项目文件。')
    expect(html).not.toContain('打开文件夹…')
    expect(html).not.toContain('data-workspace-empty=')
  })

  it('sec-head + 4 张 card 的 title / desc / shortcut / icon 逐字断言', () => {
    expect(html).toContain('打开面板')
    expect(html).toContain('也可点顶栏 ＋ 添加扩展面板')

    const cards: readonly [string, string, string, string, string][] = [
      ['editor', 'code', '⌘1', '编辑器', '代码、Diff 与文件浏览'],
      ['browser', 'globe', '⌘2', '浏览器', '实时预览页面与抓取'],
      ['terminal', 'terminal', '⌘3', '终端', '命令行、构建输出与问题'],
      ['settings', 'settings', '⌘,', '设置', '模型、沙箱与外观配置'],
    ]
    for (const [key, icon, shortcut, title, desc] of cards) {
      expect(html).toContain(`data-empty-card="${key}"`)
      expect(html).toContain(`data-card-icon="${icon}"`)
      expect(html).toContain(`>${shortcut}</span>`)
      expect(html).toContain(`>${title}</span>`)
      expect(html).toContain(`>${desc}</span>`)
    }
    // 稿面「⌘3」属于终端，而不是旧版「浏览器」
    const terminalBlock = html.slice(html.indexOf('data-empty-card="terminal"'))
    expect(terminalBlock.slice(0, terminalBlock.indexOf('</button>'))).toContain('⌘3')
  })

  it('强调差异：只有「编辑器」card 带强调 class，其余 3 张不带', () => {
    expect(html.match(/data-emphasis="true"/g)?.length).toBe(1)
    expect(html.match(/data-emphasis="false"/g)?.length).toBe(3)
    const editorBlock = html.slice(html.indexOf('data-empty-card="editor"'))
    expect(editorBlock.slice(0, editorBlock.indexOf('</button>'))).toContain('data-emphasis="true"')
    expect(editorBlock.slice(0, editorBlock.indexOf('</button>'))).toContain('stroke="var(--celer-brand-accent)"')
    for (const key of ['browser', 'terminal', 'settings']) {
      const block = html.slice(html.indexOf(`data-empty-card="${key}"`))
      const inner = block.slice(0, block.indexOf('</button>'))
      expect(inner).toContain('data-emphasis="false"')
      expect(inner).toContain('stroke="var(--celer-label-secondary)"')
    }
  })

  it('footer：3 个 tip 的 kbd 文案与 label 逐字断言，且 kbd 纯展示（不在 button 内）', () => {
    const kbds = [...html.matchAll(/<span class="[^"]*kbdKey[^"]*">([^<]+)<\/span>/g)].map(m => m[1])
    const labels = [...html.matchAll(/<span class="[^"]*tipLabel[^"]*">([^<]+)<\/span>/g)].map(m => m[1])
    expect(kbds).toEqual(['⌘K', '⌘O', '⌘\\'])
    expect(labels).toEqual(['命令面板', '打开文件或目录', '收起工作区'])
    // tipsRow 中没有任何 button
    const tipsStart = html.indexOf('data-empty-tip=')
    expect(html.slice(tipsStart)).not.toContain('<button')
  })

  it('「终端」card 降级 disabled + title 说明「终端面板尚未接入」，其余 3 张点击调 onOpen 对应面板 id', () => {
    expect(html).toMatch(/<button[^>]*data-empty-card="terminal"[^>]*disabled[^>]*title="终端面板尚未接入"/)
    expect(html).not.toMatch(/<button[^>]*data-empty-card="(editor|browser|settings)"[^>]*disabled/)

    const opened: string[] = []
    const tree = PanelEmpty({ onOpen: id => { opened.push(id) } })
    const cardButtons = new Map<string, { disabled?: boolean; onClick: () => void }>()
    const visit = (node: unknown): void => {
      if (Array.isArray(node)) { node.forEach(visit); return }
      if (node === null || typeof node !== 'object') return
      const el = node as { type?: unknown; props?: Record<string, unknown> }
      if (el.type === 'button' && typeof el.props?.['data-empty-card'] === 'string') {
        cardButtons.set(el.props['data-empty-card'] as string, el.props as unknown as { disabled?: boolean; onClick: () => void })
      }
      visit(el.props?.['children'])
    }
    visit(tree)

    expect([...cardButtons.keys()]).toEqual(['editor', 'browser', 'terminal', 'settings'])
    for (const key of ['editor', 'browser', 'settings']) {
      cardButtons.get(key)?.onClick()
    }
    cardButtons.get('terminal')?.onClick()
    expect(opened).toEqual(['editor', 'browser', 'settings'])
    expect(cardButtons.get('terminal')?.disabled).toBe(true)
  })

  it('PanelEmpty 组件导出可直接渲染（供测试与外部壳复用）', () => {
    const standalone = renderToStaticMarkup(h(PanelEmpty, { onOpen: () => {} }))
    expect(standalone).toContain('data-panel-empty="true"')
    expect(standalone).toContain('工作区已就绪')
  })

  it('CSS 守卫：vSKbj 全部尺寸 / gap / 字体 / 颜色 / r0 逐值对齐', () => {
    const rules = readCssRules(panelCssPath)
    const decl = (selector: string, prop: string): string | undefined => rules.get(selector)?.get(prop)

    // 根容器：fill × fill · jc center · ai center · 全 r0
    expect(decl('.empty', 'width')).toBe('100%')
    expect(decl('.empty', 'height')).toBe('100%')
    expect(decl('.empty', 'align-items')).toBe('center')
    expect(decl('.empty', 'justify-content')).toBe('center')
    expect(decl('.empty', 'border-radius')).toBe('0')

    // workspace-empty-col：520 · vertical · gap 28 · center
    expect(decl('.emptyCol', 'flex-direction')).toBe('column')
    expect(decl('.emptyCol', 'width')).toBe('520px')
    expect(decl('.emptyCol', 'gap')).toBe('28px')
    expect(decl('.emptyCol', 'align-items')).toBe('center')
    expect(decl('.emptyCol', 'border-radius')).toBe('0')

    // hero：fill · gap 10
    expect(decl('.hero', 'flex-direction')).toBe('column')
    expect(decl('.hero', 'width')).toBe('100%')
    expect(decl('.hero', 'gap')).toBe('10px')
    expect(decl('.hero', 'align-items')).toBe('center')

    // watermark：56×56 opacity 0.22
    expect(decl('.watermark', 'width')).toBe('56px')
    expect(decl('.watermark', 'height')).toBe('56px')
    expect(decl('.watermark', 'opacity')).toBe('0.22')

    // title Inter 16 / 600 / $label-primary
    expect(decl('.emptyTitle', 'font-family')).toContain('Inter')
    expect(decl('.emptyTitle', 'font-size')).toBe('calc(16px * var(--corum-ui-font-scale, 1))')
    expect(decl('.emptyTitle', 'font-weight')).toBe('600')
    expect(decl('.emptyTitle', 'color')).toBe('var(--celer-label-primary)')
    expect(decl('.emptyTitle', 'text-align')).toBe('center')

    // desc 480 · Inter 12 / 400 · lineHeight 1.6 · $label-tertiary
    expect(decl('.emptyDesc', 'width')).toBe('480px')
    expect(decl('.emptyDesc', 'font-family')).toContain('Inter')
    expect(decl('.emptyDesc', 'font-size')).toBe('calc(12px * var(--corum-ui-font-scale, 1))')
    expect(decl('.emptyDesc', 'font-weight')).toBe('400')
    expect(decl('.emptyDesc', 'line-height')).toBe('1.6')
    expect(decl('.emptyDesc', 'color')).toBe('var(--celer-label-tertiary)')

    // grid gap 8 + sec-head
    expect(decl('.grid', 'flex-direction')).toBe('column')
    expect(decl('.grid', 'gap')).toBe('8px')
    expect(decl('.secHead', 'justify-content')).toBe('space-between')
    expect(decl('.secHead', 'align-items')).toBe('center')
    expect(decl('.secLabel', 'font-family')).toContain('Inter')
    expect(decl('.secLabel', 'font-size')).toBe('calc(11px * var(--corum-ui-font-scale, 1))')
    expect(decl('.secLabel', 'font-weight')).toBe('500')
    expect(decl('.secLabel', 'color')).toBe('var(--celer-label-tertiary)')
    expect(decl('.secHint', 'font-size')).toBe('calc(10.5px * var(--corum-ui-font-scale, 1))')
    expect(decl('.secHint', 'font-weight')).toBe('400')
    expect(decl('.secHint', 'color')).toBe('var(--celer-label-dimmed)')

    // card-row gap 8 · card padding 14 gap 10 fill $glass-1 stroke $glass-border · r0
    expect(decl('.cardRow', 'gap')).toBe('8px')
    expect(decl('.card', 'flex-direction')).toBe('column')
    expect(decl('.card', 'padding')).toBe('14px')
    expect(decl('.card', 'gap')).toBe('10px')
    expect(decl('.card', 'background')).toBe('var(--celer-glass-1)')
    expect(decl('.card', 'border')).toBe('1px solid var(--celer-glass-border)')
    expect(decl('.card', 'border-radius')).toBe('0')
    expect(decl('.cardEmphasis', 'border-color')).toBe('var(--celer-brand-border-30)')

    // icon-box 26×26 · $glass-2；强调 $accent-tint
    expect(decl('.iconBox', 'width')).toBe('26px')
    expect(decl('.iconBox', 'height')).toBe('26px')
    expect(decl('.iconBox', 'background')).toBe('var(--celer-glass-2)')
    expect(decl('.iconBox', 'border-radius')).toBe('0')
    expect(decl('.iconBoxEmphasis', 'background')).toBe('var(--celer-accent-tint)')

    // shortcut JetBrains Mono 10.5 $label-dimmed
    expect(decl('.shortcut', 'font-family')).toContain('JetBrains Mono')
    expect(decl('.shortcut', 'font-size')).toBe('calc(10.5px * var(--corum-ui-font-scale, 1))')
    expect(decl('.shortcut', 'font-weight')).toBe('400')
    expect(decl('.shortcut', 'color')).toBe('var(--celer-label-dimmed)')

    // card-text gap 3 · t Inter 13/600 · d Inter 11/400
    expect(decl('.cardText', 'flex-direction')).toBe('column')
    expect(decl('.cardText', 'gap')).toBe('3px')
    expect(decl('.cardTitle', 'font-family')).toContain('Inter')
    expect(decl('.cardTitle', 'font-size')).toBe('calc(13px * var(--corum-ui-font-scale, 1))')
    expect(decl('.cardTitle', 'font-weight')).toBe('600')
    expect(decl('.cardTitle', 'color')).toBe('var(--celer-label-primary)')
    expect(decl('.cardDesc', 'font-family')).toContain('Inter')
    expect(decl('.cardDesc', 'font-size')).toBe('calc(11px * var(--corum-ui-font-scale, 1))')
    expect(decl('.cardDesc', 'font-weight')).toBe('400')
    expect(decl('.cardDesc', 'color')).toBe('var(--celer-label-tertiary)')

    // footer gap 10 · sep 1px $glass-border · tips-row gap 20 · kbd Mono 10 · l Inter 11
    expect(decl('.footer', 'flex-direction')).toBe('column')
    expect(decl('.footer', 'gap')).toBe('10px')
    expect(decl('.footer', 'align-items')).toBe('center')
    expect(decl('.sep', 'width')).toBe('100%')
    expect(decl('.sep', 'height')).toBe('1px')
    expect(decl('.sep', 'background')).toBe('var(--celer-glass-border)')
    expect(decl('.tipsRow', 'gap')).toBe('20px')
    expect(decl('.tipsRow', 'justify-content')).toBe('center')
    expect(decl('.tipsRow', 'align-items')).toBe('center')
    expect(decl('.tip', 'gap')).toBe('6px')
    expect(decl('.tip', 'align-items')).toBe('center')
    expect(decl('.kbd', 'border')).toBe('1px solid var(--celer-glass-border)')
    expect(decl('.kbd', 'background')).toBe('var(--celer-glass-2)')
    expect(decl('.kbd', 'border-radius')).toBe('0')
    expect(decl('.kbdKey', 'font-family')).toContain('JetBrains Mono')
    expect(decl('.kbdKey', 'font-size')).toBe('calc(10px * var(--corum-ui-font-scale, 1))')
    expect(decl('.kbdKey', 'font-weight')).toBe('400')
    expect(decl('.kbdKey', 'color')).toBe('var(--celer-label-secondary)')
    expect(decl('.tipLabel', 'font-family')).toContain('Inter')
    expect(decl('.tipLabel', 'font-size')).toBe('calc(11px * var(--corum-ui-font-scale, 1))')
    expect(decl('.tipLabel', 'font-weight')).toBe('400')
    expect(decl('.tipLabel', 'color')).toBe('var(--celer-label-tertiary)')
  })
})

describe('WorkspacePanel（编辑器 / 工作区面板内）· 默认空态按 编辑器.pen 迁移且不回归示例数据', () => {
  const html = renderToStaticMarkup(h(WorkspacePanel))

  it('不渲染示例 tab、示例节点、说明性文字与占位提示', () => {
    for (const sample of [
      'session.ts',
      'diff · 3',
      'avatar.png',
      'package.json',
      '编辑器内容',
      '工作区常驻列',
      '编辑器内容：代码 / diff / 图片预览 / 素材预览',
      '工作区常驻列 210 · 可拖 160–360',
    ]) {
      expect(html).not.toContain(sample)
    }
    expect(html).not.toContain('data-file-tab-id=')
    expect(html).not.toContain('data-node-id=')
    expect(html).not.toContain('role="tab"')
  })

  it('示例数据常量仍保留导出（带 @deprecated，供显式传参使用）', () => {
    expect(DESIGN_FILE_TABS.length).toBeGreaterThan(0)
    expect(DESIGN_EXPLORER_NODES.length).toBeGreaterThan(0)
  })

  it('未打开文件空态仍按 编辑器.pen `Kfhv2`（64×64 / 0.16 + 4 行 shortcuts + tip）渲染，未混入 vSKbj', () => {
    expect(html).toContain('data-workspace-empty="editor"')
    expect(html).toContain('data-empty-watermark="true"')
    expect(html).toContain('width="64"')
    const keys = [...html.matchAll(/data-shortcut-key="true">([^<]+)<\/span>/g)].map(m => m[1])
    const labels = [...html.matchAll(/data-shortcut-label="true">([^<]+)<\/span>/g)].map(m => m[1])
    expect(keys).toEqual(['⇧⌘P', '⌘P', '⌘O', '⌘N'])
    expect(labels).toEqual(['命令面板', '快速打开', '打开文件', '新建文件'])
    expect(html).toContain('也可以把文件拖进窗口')
    // vSKbj 是右区整体空态，不在 WorkspacePanel 里渲染
    expect(html).not.toContain('工作区已就绪')
    expect(html).not.toContain('左侧对话涉及的文件、预览或面板会在此展开')
    expect(html).not.toContain('也可点顶栏 ＋ 添加扩展面板')
  })

  it('未打开文件夹空态按 编辑器.pen `bnElO` 渲染（无桌面桥时 disabled 降级）', () => {
    expect(html).toContain('data-workspace-empty="explorer"')
    expect(html).toContain('未打开文件夹')
    expect(html).toContain('打开后在这里浏览项目文件。')
    expect(html).toContain('打开文件夹…')
    expect(html).toMatch(/<button[^>]*disabled[^>]*title="[^"]*window\.corumDesktop\.pickDirectory[^"]*"[^>]*>打开文件夹…<\/button>/)
  })

  it('文件 tab 条仍保留「打开文件」+ 按钮，资源管理器列宽手柄仍在；空数组与不传等价', () => {
    expect(html).toContain('aria-label="打开文件"')
    expect(html).toContain('data-testid="resize-explorer"')
    expect(renderToStaticMarkup(h(WorkspacePanel, { tabs: [], nodes: [] }))).toBe(html)
  })

  it('有桌面桥 pickDirectory 时 link 可点击；传真实 tabs / nodes 时按传入渲染不走空态', () => {
    const pickDirectory = vi.fn(async () => ({ path: null, cancelled: true }))
    vi.stubGlobal('window', { corumDesktop: { pickDirectory } })
    const bridgedHtml = renderToStaticMarkup(h(WorkspacePanel))
    expect(bridgedHtml).toContain('data-open-folder="true"')
    expect(bridgedHtml).not.toMatch(/<button[^>]*disabled[^>]*>打开文件夹…<\/button>/)

    const realHtml = renderToStaticMarkup(h(WorkspacePanel, {
      tabs: [{ id: 'real-1', name: 'index.ts', kind: 'code', active: true }],
      nodes: [{ id: 'real-n1', name: 'packages', depth: 0, kind: 'folder', expanded: true }],
    }))
    expect(realHtml).toContain('data-file-tab-id="real-1"')
    expect(realHtml).toContain('index.ts')
    expect(realHtml).toContain('data-node-id="real-n1"')
    expect(realHtml).toContain('packages')
    expect(realHtml).not.toContain('data-workspace-empty=')
  })

  it('WorkspacePanel CSS：Kfhv2（pad 24 · gap 18 · 64/0.16 · $bg-deep）与 bnElO（pad 16 · gap 6）', () => {
    const rules = readCssRules(workspaceCssPath)
    const decl = (selector: string, prop: string): string | undefined => rules.get(selector)?.get(prop)
    expect(decl('.emptyFileState', 'padding')).toBe('24px')
    expect(decl('.emptyFileState', 'background')).toBe('var(--celer-bg-deep)')
    expect(decl('.emptyCol', 'gap')).toBe('18px')
    expect(decl('.watermark', 'width')).toBe('64px')
    expect(decl('.watermark', 'opacity')).toBe('0.16')
    expect(decl('.emptyTip', 'color')).toBe('var(--celer-label-tertiary)')
    expect(decl('.explorerEmpty', 'padding')).toBe('16px')
    expect(decl('.explorerEmpty', 'gap')).toBe('6px')
    expect(decl('.explorerEmpty', 'border-radius')).toBe('0')
  })
})
