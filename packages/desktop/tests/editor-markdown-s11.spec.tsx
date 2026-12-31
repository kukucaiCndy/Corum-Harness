// @vitest-environment jsdom
/**
 * S11「Markdown 预览」（`编辑器.pen` `svLC9` · 预览正文 `A6Oau` / 工具条 `l4YUH` / 状态栏 `SFT5O`）守卫：
 * 1. delegate：本地相对链接点击按 `dirname(tab.path)` 解析后走 `openFile`（打开对应文件 tab）；
 *    HTTP(S) 外链点击调 `openMarkdownExternalLink`（壳桥 `openExternal` / 内置浏览器面板请求，不走原生 `_blank`）；
 *    `pathImages.resolve` 在 http(s) origin 返回 `/corumfs/...` 绝对 URL，非 http(s) origin 预热后返回 `data:` URL。
 * 2. 排版基线 CSS：`.previewMarkdown` `padding: 18px 28px`、`--dsw-font-markdown-base` 13px/1.7、正文 `$label-secondary`、块间距 12px。
 * 3. 标题 H1 26px/700、H2 18px/700、H3 15px/700。
 * 4. 引用块 `2px` `$brand-accent` 左边框 + `$glass-2` 底 + `padding 8px 12px`；行内 code `border-radius: 0`。
 * 5. 代码块：r0 + `1px $glass-border` 四边 + `$bg-base` 底 + `padding 12`；自绘 header 语言标签 10.5 tertiary +
 *    11×11 `copy` 图标钮，点击复制 `<pre>` 文本；官方 Shiki `<pre>` DOM 不被改写（着色保留）。
 * 6. 表格 / 列表 / 分隔线 / 链接细节 CSS（外框 1px、表头 `$glass-1`、padding `0 12px`、行高 32、12px 600 secondary、
 *    ul marker accent 12.5、ol marker JetBrains Mono 12.5 accent、hr 1px `$glass-border`、`a svg` display none + font-weight 600）。
 * 7. 状态栏：Markdown 纯预览态显示「N 行」；source / split 态保留 `Ln x, Col y`。
 * 8. S10 不回归：工具条 `预览` 状态字 / `⌘⇧V` / seg 选中「预览」不变。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act, useContext } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const clipboardMock = vi.hoisted(() => ({
  writeText: vi.fn(async (_text: string) => {}),
}))

// 官方包 `lib/index.js` 顶层 import 了 `.module.css`，vitest 在 Node ESM 下直接 import 会抛
// `Unknown file extension ".css"`（既有测试也全 mock 该包）。这里提供最小但忠实的 delegate/markdown 桩：
// 真实执行 `MarkdownDelegateProvider` 的 context 传递与 `writeClipboard`，让 `MarkdownPreview` 的
// delegate 接线、pathImages.resolve 调用与代码块 DOM 接管在真 DOM 上被检验。
vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  const React = await import('react')
  const Ctx = React.createContext<{ openExternalLink?: (url: string) => void; openFile?: (path: string, opts?: { line?: number }) => void }>({})
  return {
    MarkdownDelegateProvider: ({ children, openExternalLink, openFile }: { children: React.ReactNode; openExternalLink?: (url: string) => void; openFile?: (path: string, opts?: { line?: number }) => void }) =>
      React.createElement(Ctx.Provider, { value: { openExternalLink, openFile } }, children),
    MarkdownText: ({ text, pathImages }: { text: string; pathImages?: { resolve: (v: string) => string | undefined } }) => {
      const delegate = useContext(Ctx)
      const localImg = pathImages?.resolve('./assets/pic.png')
      const lines = text.split('\n')
      const codeBlocks: React.ReactElement[] = []
      const fenceRe = /```([\w-]*)\n([\s\S]*?)```/g
      let fm: RegExpExecArray | null
      while ((fm = fenceRe.exec(text)) !== null) {
        codeBlocks.push(
          createElement('div', { key: `code-${codeBlocks.length}`, className: 'md-code-block official-code-block' },
            createElement('div', { className: 'bannerWrap' },
              createElement('div', { 'data-code-block-banner': true, className: 'banner' },
                createElement('div', null, fm[1] || ''),
                createElement('div', null, createElement('button', { type: 'button' }, '复制')),
              ),
            ),
            createElement('div', { 'data-code-block-content': true },
              createElement('pre', { className: 'shiki' },
                createElement('code', { className: fm[1] ? `language-${fm[1]}` : undefined },
                  createElement('span', { className: 'line', style: { color: 'var(--shiki-foreground)' } }, fm[2] ?? ''),
                ),
              ),
            ),
          ),
        )
      }
      void lines
      return createElement('div', { className: 'markdown-body', 'data-markdown-text': text },
        localImg !== undefined ? createElement('img', { src: localImg, alt: 'pic' }) : createElement('span', { 'data-alt-fallback': '' }, 'pic'),
        createElement('a', {
          href: 'https://example.com/docs',
          target: '_blank',
          onClick: (e: React.MouseEvent) => {
            e.preventDefault()
            delegate.openExternalLink?.('https://example.com/docs')
          },
        }, '外链'),
        createElement('button', {
          type: 'button',
          onClick: () => delegate.openFile?.('../guide/CONTRIBUTING.md'),
        }, '本地链接'),
        ...codeBlocks,
      )
    },
    writeClipboard: async (text: string) => {
      await clipboardMock.writeText(text)
      return true
    },
  }
})

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: (p: string) => (p.endsWith('.md') ? 'markdown' : 'typescript'),
  MonacoEditor: (props: { file: { value: string }; onCursorChange?: (p: { line: number; column: number }) => void }) =>
    createElement('div', { 'data-mock-monaco': '' }),
}))
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({ DiffViewer: () => null }))
vi.mock('../src/client/editor/BrowserPanel.tsx', () => ({ BrowserPanel: () => null }))
vi.mock('../src/client/editor/ExplorerPane.tsx', () => ({ ExplorerPane: () => null, FileTypeIcon: () => null }))

const { EditorColumn, countMarkdownLines } = await import('../src/client/editor/EditorColumn.tsx')
const { MarkdownPreview } = await import('../src/client/editor/PreviewView.tsx')
const { resolveMarkdownLocalPath, openMarkdownExternalLink } = await import('../src/client/editor/markdown-preview-runtime.tsx')

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

const MD_SOURCE = [
  '# Celer',
  '',
  '正文一段',
  '',
  '```bash',
  'pnpm install',
  '```',
].join('\n')

beforeEach(() => {
  localStorage.clear()
  document.body.setAttribute('data-ds-dark-theme', '')
  clipboardMock.writeText.mockClear()
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => { root.unmount() })
  container.remove()
  delete document.body.dataset.dsDarkTheme
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function mountMarkdownPreview(extra?: Partial<Parameters<typeof MarkdownPreview>[0]>): void {
  act(() => {
    root.render(createElement(MarkdownPreview, {
      text: MD_SOURCE,
      path: '/docs/guide/README.md',
      workspaceRoot: '/proj',
      ...extra,
    }))
  })
}

describe('S11 delegate 与 pathImages（用户裁决 1）', () => {
  it('相对路径解析：按 dirname(tab.path) 处理 ../ 与 ./；http/data scheme 不接管', () => {
    expect(resolveMarkdownLocalPath('./CONTRIBUTING.md', '/docs/guide/README.md', '/proj')).toBe('/docs/guide/CONTRIBUTING.md')
    expect(resolveMarkdownLocalPath('../guide/CONTRIBUTING.md', '/docs/guide/README.md', '/proj')).toBe('/docs/guide/CONTRIBUTING.md')
    expect(resolveMarkdownLocalPath('assets/pic.png', '/README.md', '/proj')).toBe('/assets/pic.png')
    expect(resolveMarkdownLocalPath('/src/a.ts', '/docs/README.md', '/proj')).toBe('/src/a.ts')
    expect(resolveMarkdownLocalPath('/proj/src/a.ts', '/docs/README.md', '/proj')).toBe('/src/a.ts')
    expect(resolveMarkdownLocalPath('https://example.com/a', '/README.md', '/proj')).toBeNull()
    expect(resolveMarkdownLocalPath('data:image/png;base64,AAAA', '/README.md', '/proj')).toBeNull()
    expect(resolveMarkdownLocalPath('#title', '/README.md', '/proj')).toBeNull()
  })

  it('MarkdownPreview 传 openFile：点击本地链接回调解析后的工作区路径', () => {
    const onOpenFile = vi.fn()
    mountMarkdownPreview({ onOpenFile })
    const localBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent === '本地链接')!
    act(() => { localBtn.click() })
    expect(onOpenFile).toHaveBeenCalledWith('/docs/guide/CONTRIBUTING.md')
  })

  it('MarkdownPreview 提供 openExternalLink：点击 HTTP(S) 外链走壳桥 corumDesktop.openExternal（不跳原生锚点）', async () => {
    const openExternal = vi.fn(async () => ({ ok: true }))
    vi.stubGlobal('corumDesktop', { openExternal })
    ;(window as unknown as { corumDesktop?: unknown }).corumDesktop = { openExternal }
    openMarkdownExternalLink('https://example.com/docs')
    await act(async () => { await Promise.resolve() })
    expect(openExternal).toHaveBeenCalledWith('https://example.com/docs')

    // 通过真实组件渲染锚点并点击，验证 MarkdownDelegateProvider 已把 openExternalLink 接给 MarkdownText
    ;(window as unknown as { corumDesktop?: unknown }).corumDesktop = { openExternal }
    mountMarkdownPreview()
    const link = container.querySelector('a')!
    await act(async () => { link.click(); await Promise.resolve() })
    expect(openExternal).toHaveBeenCalledWith('https://example.com/docs')
  })

  it('pathImages.resolve：http(s) origin 返回同源 `/corumfs/<相对路径>` 绝对 URL', () => {
    // jsdom 默认 origin 是 http://localhost:3000（protocol http:）
    mountMarkdownPreview()
    const img = container.querySelector('img')
    expect(img).not.toBeNull()
    expect(img!.getAttribute('src')).toBe(`${window.location.origin}/corumfs/docs/guide/assets/pic.png`)
  })

  it('pathImages 非 http(s) origin 兜底：改用 readBinary 预热 data: URL', async () => {
    const readBinary = vi.fn(async () => ({ ok: true, value: { mime: 'image/png', base64: 'QUJD' } }))
    mountMarkdownPreview({
      readBinary,
      imageOriginProtocol: 'corumapp:',
      text: `${MD_SOURCE}\n\n![pic](./assets/pic.png)\n`,
    })
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
    expect(readBinary).toHaveBeenCalledWith('/docs/guide/assets/pic.png')
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,QUJD')
  })
})

describe('S11 代码块自绘 chrome（用户裁决 2）', () => {
  it('隐藏官方 banner（CSS），注入自绘 header（语言标签 + 11×11 copy 图标钮），点击复制代码且 Shiki pre 不被改动', async () => {
    mountMarkdownPreview()
    const block = container.querySelector('.md-code-block')!
    expect(block).not.toBeNull()
    const pre = block.querySelector('pre.shiki')!

    // header 由 MutationObserver/effect 同步注入（已同步执行一次）
    const header = block.querySelector<HTMLElement>('[data-md-code-chrome]')!
    expect(header).not.toBeNull()
    expect(header.querySelector('[data-md-code-lang]')?.textContent).toBe('bash')
    const copyBtn = header.querySelector<HTMLButtonElement>('[data-md-code-copy]')!
    expect(copyBtn).not.toBeNull()
    const svg = copyBtn.querySelector('svg.lucide-copy')!
    expect(svg).not.toBeNull()
    expect(svg.getAttribute('width')).toBe('11')
    expect(svg.getAttribute('height')).toBe('11')

    await act(async () => { copyBtn.click(); await Promise.resolve() })
    expect(clipboardMock.writeText).toHaveBeenCalledWith('pnpm install\n')

    // Shiki `<pre>` 节点引用未变（只增 header，不接管重画 pre，着色 token span 完整保留）
    expect(block.querySelector('pre.shiki')).toBe(pre)
    expect(pre.querySelector('span.line')?.getAttribute('style')).toContain('--shiki-foreground')
  })
})

describe('S11 预览排版与状态栏', () => {
  it('状态栏：Markdown 预览态显示「N 行」；source / split 态保留 Ln x, Col y；工具条 S10 不变', async () => {
    const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
    const injected = {
      workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
      projectStates: new Map(),
      closeRegion: () => {},
      editorApi: { openFile: null as null | ((p: string) => Promise<void>) },
      showEditor: () => {},
      explorer: {
        listDir: async () => ({ ok: true, value: { entries: [] } }),
        generation: { getSnapshot: () => 0, subscribe: () => () => {} },
        workspaceRoot: { get: () => workspaceSnapshot },
      },
      readFile: async () => ({ ok: true, value: { content: MD_SOURCE, language: 'markdown' } }),
      readBinary: async () => ({ ok: false }),
      writeFile: async () => ({ ok: true }),
      mkdirp: async () => ({ ok: true }),
      deletePath: async () => ({ ok: true }),
      renamePath: async () => ({ ok: true }),
      absolutePath: async (p: string) => ({ ok: true, value: { absolutePath: `/proj${p}` } }),
      revealPath: async () => ({ ok: true }),
      addToConversation: () => ({ ok: true }),
      addSelectionToConversation: async () => ({ ok: true }),
      releaseExternalPreview: async () => {},
      startWatch: async () => ({ ok: true }),
      onFileChanged: () => () => {},
    }
    await act(async () => {
      root.render(createElement(EditorColumn as never, injected))
    })
    await act(async () => { await injected.editorApi.openFile!('/README.md') })

    const statusRight = container.querySelector('[data-editor-statusbar] [class*="statusRight"]')!
    // 默认 source（S10）：Ln x, Col y
    expect(statusRight.textContent).toContain('Ln ')
    expect(statusRight.textContent).not.toMatch(/\d+ 行/)

    // 切到预览：状态栏首项为「7 行」，工具条状态字「预览」、seg 预览选中、⌘⇧V 保留
    const previewBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-md-view-seg] button')).find(b => b.textContent === '预览')!
    act(() => { previewBtn.click() })
    expect(statusRight.textContent).toContain('7 行')
    expect(statusRight.textContent).not.toContain('Ln ')
    expect(statusRight.textContent).toContain('UTF-8')
    expect(statusRight.textContent).toContain('Markdown')
    expect(container.querySelector('[data-md-toolbar-status]')?.textContent).toBe('预览')
    expect(container.querySelector('[data-md-shortcut-hint]')?.textContent).toBe('⌘⇧V')

    // 切到分栏 split：恢复 Ln x, Col y
    const splitBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === '分栏')!
    act(() => { splitBtn.click() })
    expect(container.querySelector('[data-markdown-mode]')?.getAttribute('data-markdown-mode')).toBe('split')
    expect(statusRight.textContent).toContain('Ln ')
    expect(statusRight.textContent).not.toMatch(/\d+ 行/)
  })

  it('countMarkdownLines：CRLF/LF 与末尾换行精确计数', () => {
    expect(countMarkdownLines('')).toBe(0)
    expect(countMarkdownLines('a')).toBe(1)
    expect(countMarkdownLines('a\n')).toBe(1)
    expect(countMarkdownLines('a\r\nb\r\n')).toBe(2)
    expect(countMarkdownLines(MD_SOURCE)).toBe(7)
  })

  it('CSS 逐项对齐 S11 稿面规格（不污染全局）', () => {
    const cssText = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const rulesMatching = (pattern: RegExp): string[] => {
      const out: string[] = []
      const re = /([^{}]+)\{([^}]*)\}/g
      let m: RegExpExecArray | null
      while ((m = re.exec(cssText)) !== null) {
        const sel = m[1].trim()
        if (pattern.test(sel)) out.push(m[2])
      }
      return out
    }
    const single = (pattern: RegExp): string => {
      const list = rulesMatching(pattern)
      expect(list.length, `规则 ${pattern} 未命中`).toBeGreaterThan(0)
      return list[0]
    }

    const rootBlock = single(/^\.previewMarkdown\s*$/)
    expect(rootBlock).toMatch(/padding:\s*18px 28px/)
    expect(rootBlock).toMatch(/--dsw-font-markdown-base:\s*13px\/1\.7/)
    expect(rootBlock).toMatch(/--dsw-font-markdown-h1:\s*700 26px/)
    expect(rootBlock).toMatch(/--dsw-font-markdown-h2:\s*700 18px/)
    expect(rootBlock).toMatch(/--dsw-font-markdown-h3:\s*700 15px/)
    expect(rootBlock).toMatch(/color:\s*var\(--dsw-alias-label-secondary\)/)

    // 块间距统一 12
    expect(single(/\* \+ \*/)).toMatch(/margin-top:\s*12px/)
    // 引用块
    const bq = single(/blockquote\s*$/)
    expect(bq).toMatch(/border-left:\s*2px solid var\(--corum-brand-accent\)/)
    expect(bq).toMatch(/background:\s*var\(--corum-glass-2\)/)
    expect(bq).toMatch(/padding:\s*8px 12px/)
    // 代码块
    const cb = rulesMatching(/md-code-block/).map(s => s).find(s => s.includes('border: 1px solid'))!
    expect(cb).toBeDefined()
    expect(cb).toMatch(/border-radius:\s*0/)
    expect(cb).toMatch(/border:\s*1px solid var\(--corum-glass-border\)/)
    expect(cb).toMatch(/background:\s*var\(--dsw-alias-bg-base\)/)
    expect(cb).toMatch(/padding:\s*12px/)
    expect(single(/^\.mdCodeLang$/)).toMatch(/font-size:\s*10\.5px/)
    expect(single(/^\.mdCodeLang$/)).toMatch(/color:\s*var\(--dsw-alias-label-tertiary\)/)
    // 行内 code
    const inlineCode = rulesMatching(/:not\(pre\) > code/).find(s => s.includes('border-radius'))!
    expect(inlineCode).toMatch(/border-radius:\s*0/)
    expect(inlineCode).toMatch(/border:\s*none/)
    // 表格
    const tableWrap = single(/tableScroll/)
    expect(tableWrap).toMatch(/border:\s*1px solid var\(--corum-glass-border\)/)
    const th = rulesMatching(/table th/).find(s => s.includes('font:'))!
    expect(th).toMatch(/padding:\s*0 12px/)
    expect(th).toMatch(/height:\s*32px/)
    expect(th).toMatch(/border-bottom:\s*1px solid var\(--corum-glass-border\)/)
    expect(th).toMatch(/font-weight:\s*600/)
    expect(th).toMatch(/color:\s*var\(--dsw-alias-label-secondary\)/)
    expect(rootBlock).toMatch(/--dsw-font-markdown-table:\s*400 12px\/32px/)
    expect(rootBlock).toMatch(/--dsw-font-markdown-table-head:\s*600 12px\/32px/)
    const td = rulesMatching(/table td/).find(s => s.includes('font:'))!
    expect(td).toMatch(/color:\s*var\(--dsw-alias-label-primary\)/)
    expect(single(/table thead/)).toMatch(/background:\s*var\(--corum-glass-1\)/)
    // 列表 marker
    const liMarker = single(/li::marker\s*$/)
    expect(liMarker).toMatch(/color:\s*var\(--corum-brand-accent\)/)
    expect(liMarker).toMatch(/font-size:\s*12\.5px/)
    const olMarker = single(/ol > li::marker/)
    expect(olMarker).toMatch(/font-family:\s*'JetBrains Mono'/)
    expect(olMarker).toMatch(/font-size:\s*12\.5px/)
    expect(single(/ul > li \+ li/)).toMatch(/margin-top:\s*8px/)
    // hr
    const hr = single(/hr\s*$/)
    expect(hr).toMatch(/height:\s*1px/)
    expect(hr).toMatch(/background:\s*var\(--corum-glass-border\)/)
    // 链接
    const link = single(/previewMarkdown\.previewMarkdown a,\s*\.previewMarkdown\.previewMarkdown button/)
    expect(link).toMatch(/font-weight:\s*600/)
    expect(link).toMatch(/border:\s*none/)
    const linkSvg = single(/a svg/)
    expect(linkSvg).toMatch(/display:\s*none/)
  })

  it('引用块 font-style: italic 对齐稿面 drHJV / KCM21，且 S11 与 split 态字号规则互不污染', () => {
    const cssText = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const blocks: Array<{ sel: string; body: string }> = []
    const re = /([^{}]+)\{([^}]*)\}/g
    let m: RegExpExecArray | null
    while ((m = re.exec(cssText)) !== null) blocks.push({ sel: m[1].trim(), body: m[2] })

    // 1. S11 整页预览态 blockquote 含 font-style: italic
    const s11Bq = blocks.find(b => b.sel === '.previewMarkdown.previewMarkdown blockquote')?.body
    expect(s11Bq).toBeDefined()
    expect(s11Bq!).toMatch(/font-style:\s*italic/)

    // 2. S11 blockquote（含 blockquote > p）不含 split 专用 font-size: 12px / line-height: 1.6（保持正文变量 13px/1.7 继承）
    const s11BqP = blocks.find(b => b.sel === '.previewMarkdown.previewMarkdown blockquote > p')?.body
    expect(s11BqP).toBeDefined()
    for (const body of [s11Bq!, s11BqP!]) {
      expect(body).not.toMatch(/font-size:\s*12px\b/)
      expect(body).not.toMatch(/line-height:\s*1\.6\b/)
    }

    // 3. split 态规则保持原样：font-size: 12px + font-style: italic + line-height: 1.6
    const splitBqBlocks = blocks.filter(b => b.sel.includes("[data-markdown-mode='split']") && b.sel.includes('blockquote')).map(b => b.body)
    expect(splitBqBlocks.length).toBeGreaterThan(0)
    expect(splitBqBlocks.some(b => /font-size:\s*12px\b/.test(b) && /font-style:\s*italic/.test(b) && /line-height:\s*1\.6\b/.test(b))).toBe(true)
  })

  it('引用块 12.5px italic 显式落到 blockquote 与 blockquote > p，且不破坏正文基线与 split 12px 规则', () => {
    const cssText = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const blocks: Array<{ sel: string; body: string }> = []
    const re = /([^{}]+)\{([^}]*)\}/g
    let m: RegExpExecArray | null
    while ((m = re.exec(cssText)) !== null) blocks.push({ sel: m[1].trim(), body: m[2] })

    // 1. blockquote 规则同时含 font-size: 12.5px 与 font-style: italic
    const bq = blocks.find(b => b.sel === '.previewMarkdown.previewMarkdown blockquote')?.body
    expect(bq).toBeDefined()
    expect(bq!).toMatch(/font-size:\s*12\.5px\b/)
    expect(bq!).toMatch(/font-style:\s*italic\b/)

    // 2. blockquote > p 规则同时含 font-size: 12.5px 与 font-style: italic
    const bqP = blocks.find(b => b.sel === '.previewMarkdown.previewMarkdown blockquote > p')?.body
    expect(bqP).toBeDefined()
    expect(bqP!).toMatch(/font-size:\s*12\.5px\b/)
    expect(bqP!).toMatch(/font-style:\s*italic\b/)

    // 3. blockquote > p 不含 split 专用的 line-height: 1.6
    expect(bqP!).not.toMatch(/line-height:\s*1\.6\b/)

    // 4. split 态 blockquote 规则未被改动（仍为 12px + italic + 1.6）
    const splitBqP = blocks.find(b => b.sel.includes(".markdownLayout[data-markdown-mode='split'] .previewMarkdown.previewMarkdown blockquote p"))?.body
    expect(splitBqP).toBeDefined()
    expect(splitBqP!).toMatch(/font-size:\s*12px\b/)
    expect(splitBqP!).toMatch(/font-style:\s*italic\b/)
    expect(splitBqP!).toMatch(/line-height:\s*1\.6\b/)

    // 5. 正文 p 基线规则未被改动（shorthand font 仍为 --dsw-font-markdown-base）
    const bodyP = blocks.find(b => b.sel === '.previewMarkdown.previewMarkdown p')?.body
    expect(bodyP).toBeDefined()
    expect(bodyP!).toMatch(/font:\s*var\(--dsw-font-markdown-base\)/)
    expect(bodyP!).toMatch(/color:\s*var\(--dsw-alias-label-secondary\)/)
  })

  // ── 缺陷 1（块间距 12px 被冲掉）与缺陷 2（font-family 被 `font:` shorthand 冲掉）守卫 ──
  // 这两条都是「声明存在但被冲掉」的形态：字面值断言（上面那批 `toMatch`）抓不到，
  // 必须走**级联计算**（getComputedStyle 真算一遍）或**源码位置/特异性推理**。

  /** 取出 EditorColumn.module.css 里与 Markdown 块相关的规则（去注释、`:global(X)` → `X`）。
   *  只留 jsdom 能可靠求值的纯选择器规则：`:has()` / `::marker` / `:where()` / 属性-数据选择器
   *  在 jsdom 的选择器引擎里不可用，留进去会污染整表的匹配结果。 */
  function markdownBlockRules(): Array<{ sel: string; body: string }> {
    const raw = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
    const out: Array<{ sel: string; body: string }> = []
    const re = /([^{}]+)\{([^}]*)\}/g
    let m: RegExpExecArray | null
    while ((m = re.exec(raw)) !== null) {
      const sel = m[1].trim().replace(/:global\(([^()]*)\)/g, '$1')
      if (!/previewMarkdown/.test(sel)) continue
      if (!/margin/.test(m[2])) continue
      if (/[^\\]:has\(|::|:where\(|\[data-|@/.test(sel)) continue
      out.push({ sel, body: m[2] })
    }
    return out
  }

  it('缺陷 1 级联计算：注入真实 CSS 后 9 类块的相邻块 marginTop 全为 12px（首块 0）', () => {
    const rules = markdownBlockRules()
    // 守卫本身：被冲掉的那批规则必须在样表里（否则这条断言会「因为规则不存在而通过」）
    for (const need of [/^\.previewMarkdown\.previewMarkdown p$/, /blockquote$/, /md-code-block/, /tableScroll/, /\bul,/, /\bhr$/, /\* \+ \*$/]) {
      expect(rules.some(r => need.test(r.sel)), `缺规则 ${need}`).toBe(true)
    }

    const style = document.createElement('style')
    style.textContent = rules.map(r => `${r.sel} { ${r.body} }`).join('\n')
    document.head.appendChild(style)
    const wrap = document.createElement('div')
    wrap.className = 'previewMarkdown'
    try {
      const md = document.createElement('div')
      md.className = 'markdown'
      const make = (tag: string, cls?: string): HTMLElement => {
        const el = document.createElement(tag)
        if (cls) el.className = cls
        md.appendChild(el)
        return el
      }
      const blocks: HTMLElement[] = [
        make('h1'),
        make('p'),
        make('blockquote'),
        make('h2'),
        make('div', 'md-code-block'),
        make('ul'),
        (() => { const d = make('div', 'tableScroll'); d.appendChild(document.createElement('table')); return d })(),
        make('ol'),
        make('hr'),
      ]
      wrap.appendChild(md)
      document.body.appendChild(wrap)

      // 首块无上间距（12px 是**块之间**的间距，不是每块都加）
      expect(getComputedStyle(blocks[0]!).marginTop).toBe('0px')
      // 其余 8 块**全部** 12px —— 逐块给名字，失败时直接指出是哪一类块被冲掉了
      const names = ['p', 'blockquote', 'h2', '.md-code-block', 'ul', '.tableScroll', 'ol', 'hr']
      blocks.slice(1).forEach((el, i) => {
        expect(getComputedStyle(el).marginTop, `块 ${names[i]} 的 margin-top 不是 12px`).toBe('12px')
      })
    } finally {
      style.remove()
      wrap.remove()
    }
  })

  it('缺陷 1 源码位置守卫：12px 间距规则出现在所有块的 margin 清零声明之后，且对 (0,3,0) 块另有更高特异性规则', () => {
    const raw = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
    // 清零规则的源码位置（`:1243` 那条 `> div > *`）
    const resetIdx = raw.indexOf('.previewMarkdown.previewMarkdown > div > * {')
    expect(resetIdx).toBeGreaterThan(0)
    // 每个「把块 margin 打回 0」的规则都必须在间距规则**之前**
    const gapIdx = raw.indexOf('.previewMarkdown.previewMarkdown > div > * + * { margin-top: 12px; }')
    expect(gapIdx, 'S11 块间距 12px 规则不在样表里').toBeGreaterThan(resetIdx)
    for (const pat of [
      '.previewMarkdown.previewMarkdown p {',
      '.previewMarkdown.previewMarkdown h1,',
      '.previewMarkdown.previewMarkdown blockquote {',
      '.previewMarkdown.previewMarkdown :global(.md-code-block) {',
      ".previewMarkdown.previewMarkdown :global([class*='tableScroll']) {",
      '.previewMarkdown.previewMarkdown ul,',
      '.previewMarkdown.previewMarkdown hr {',
    ]) {
      const idx = raw.indexOf(pat)
      expect(idx, `块规则 ${pat} 未找到`).toBeGreaterThan(0)
      expect(idx, `块规则 ${pat} 必须在 12px 间距规则之前（否则它会冲掉间距）`).toBeLessThan(gapIdx)
    }
    // `.md-code-block` / `[class*='tableScroll']` 自身规则是 (0,3,0) > 间距规则的 (0,2,1)：
    // 源码顺序救不了特异性，必须存在一条 (0,3,1) 的同结构规则
    expect(raw).toMatch(/\.previewMarkdown\.previewMarkdown > div > \* \+ :global\(\.md-code-block\)/)
    expect(raw).toMatch(/\.previewMarkdown\.previewMarkdown > div > \* \+ :global\(\[class\*='tableScroll'\]\)/)
  })

  it('缺陷 2：每条 `font: var(--dsw-font-markdown-*)` 都重申 Inter 字族（代码块 Mono 例外）', () => {
    const raw = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
    const blocks: Array<{ sel: string; body: string }> = []
    const re = /([^{}]+)\{([^}]*)\}/g
    let m: RegExpExecArray | null
    while ((m = re.exec(raw)) !== null) blocks.push({ sel: m[1].trim(), body: m[2] })
    const withShorthand = blocks.filter(b => /font:\s*var\(--dsw-font-markdown-/.test(b.body))
    // 取样面守卫：7 条正文/表格 shorthand + 1 条代码块 shorthand，漏一条就说明取样失效
    expect(withShorthand.length).toBe(8)
    for (const b of withShorthand) {
      const isCode = /--dsw-font-markdown-code-block/.test(b.body)
      if (isCode) {
        // 代码块**必须**保持 Mono，不得被 Inter 覆盖
        expect(b.body).not.toMatch(/font-family:\s*'Inter'/)
        continue
      }
      expect(b.body, `规则 ${b.sel} 的 font: shorthand 会冲掉 Inter`).toMatch(/font-family:\s*'Inter',\s*var\(--dsw-font-family\)/)
    }
    // 逐条点名（shorthand 变量 → 规则选择器），任何一条丢失都直接报出名字
    const named: Array<[string, string]> = [
      ['--dsw-font-markdown-base', '.previewMarkdown.previewMarkdown p'],
      ['--dsw-font-markdown-h1', '.previewMarkdown.previewMarkdown h1'],
      ['--dsw-font-markdown-h2', '.previewMarkdown.previewMarkdown h2'],
      ['--dsw-font-markdown-h3', '.previewMarkdown.previewMarkdown h3'],
      ['--dsw-font-markdown-table-head', '.previewMarkdown.previewMarkdown table th'],
      ['--dsw-font-markdown-table', '.previewMarkdown.previewMarkdown table td'],
    ]
    for (const [token, sel] of named) {
      const hit = blocks.find(b => b.sel === sel)
      expect(hit, `缺规则 ${sel}`).toBeDefined()
      expect(hit!.body).toMatch(new RegExp(`font:\\s*var\\(${token}\\)`))
      expect(hit!.body, `${sel} 未重申 Inter`).toMatch(/font-family:\s*'Inter'/)
    }
    // split 态那条同样要重申（它的 shorthand 也是 `--dsw-font-markdown-base`）
    const splitP = blocks.find(b => b.sel === ".markdownLayout[data-markdown-mode='split'] .previewMarkdown.previewMarkdown p")
    expect(splitP).toBeDefined()
    expect(splitP!.body).toMatch(/font-family:\s*'Inter'/)
    // 代码块那条仍在且仍是 Mono shorthand
    const codeBlock = blocks.find(b => /font:\s*var\(--dsw-font-markdown-code-block\)/.test(b.body))
    expect(codeBlock).toBeDefined()
    expect(codeBlock!.sel).toContain(':where(pre)')
  })

  // 缺陷 2 的**真正源头**：官方 `.markdown` 容器自己带 `font:` shorthand，把字族打回
  // `-apple-system`，于是 `blockquote` / `li` 这类「只靠继承」的块拿不到 Inter。
  // 逐块补 font-family 治不了它们 ⇒ 必须在容器上重申。
  it('缺陷 2 补充：`.previewMarkdown > div` 容器重申 Inter（治 blockquote / li 等靠继承的块）', () => {
    const raw = readFileSync(join(process.cwd(), 'src/client/editor/EditorColumn.module.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
    const container = raw.match(/\.previewMarkdown\.previewMarkdown > div\s*\{([^}]*)\}/)
    expect(container, '缺 `.previewMarkdown.previewMarkdown > div` 容器字族规则').not.toBeNull()
    expect(container![1]).toMatch(/font-family:\s*'Inter',\s*var\(--dsw-font-family\)/)
    // 官方容器的 shorthand 是本规则要压制的对象（它是 .markdown (0,1,0) < 我们的 (0,2,1)）
    const official = readFileSync(
      join(process.cwd(), 'node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/markdown/MarkdownText.module.css'),
      'utf8',
    )
    expect(official).toMatch(/\.markdown\s*\{[^}]*font:\s*var\(--dsw-font-markdown-base\)/)
  })
})
