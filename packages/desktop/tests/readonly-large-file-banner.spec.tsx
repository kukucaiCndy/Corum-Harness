// @vitest-environment jsdom
/**
 * `编辑器.pen` 态 · 只读大文件（`r23edE`）编辑器列守卫：
 * - `MYnDM` 横幅复用 `EditorInlineBanner`：`bannerId="readonly-large-file"`、`Lock`（lucide-lock）+ `inlineBannerIconAccent`、
 *   子节点顺序 icon → col（标题 + 说明）→「在系统中打开」→ close `x`、文档流位置（面包屑 → banner → 代码区）；
 * - 文案真实性：title 的 MB 数来自真实字节大小（`formatReadonlySizeMb` / `readonlyLargeFileBannerTitle`），拿不到大小只显示
 *   「以只读方式打开」（不含 `undefined`/`NaN`/硬编码 `6.4`）；description 逐字照稿（稿面说明口径，代码注释注明 host 实际 8MB）；
 * - 挂载条件：`tab.error` 含 `file too large` 才显示；普通 tab / 无 error / 其它 error / diff / 外部预览不显示；与外部冲突 banner 不同时出现；
 * - 「在系统中打开」：接既有 `revealPath`（`revealInFinder` → `corumFs/reveal`），断言被调用且参数为该文件路径；
 * - 面包屑只读段 `pfrRj`：集成位置 + 点击再唤出；close 后 banner 消失、面包屑保留「只读」，再点恢复；
 * - 状态栏锁：稿面 `r23edE` 状态栏 `dOkrI` 未画 `lock` 图标（与普通态 `HcE1P` 完全一致）⇒ 断言状态栏不新增锁图标/只读文字。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Lock } from 'lucide-react'
import { EditorInlineBanner } from '../src/client/editor/EditorInlineBanner.tsx'
import {
  READONLY_LARGE_FILE_DESCRIPTION,
  formatReadonlySizeMb,
  isFileTooLargeError,
  readonlyBreadcrumbLabel,
  readonlyLargeFileBannerTitle,
} from '../src/client/editor/readonly-large-file.ts'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../src/client/editor/MonacoEditor.tsx', () => ({
  languageFromPath: () => 'typescript',
  MonacoEditor: (props: { file: { path: string; value: string } }) =>
    createElement('div', { 'data-mock-monaco': props.file.path, className: 'corum-code-editor' }),
}))
vi.mock('../src/client/editor/DiffViewer.tsx', () => ({ DiffViewer: () => createElement('div', { 'data-mock-diff-viewer': '' }) }))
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
vi.mock('@corum/corum-ui-base/client', () => ({
  ConfirmDialog: () => createElement('div', { 'data-mock-confirm-dialog': '' }),
}))

const { EditorColumn } = await import('../src/client/editor/EditorColumn.tsx')

type TabSeed = {
  path: string
  title: string
  content: string
  savedContent: string
  language: string
  error: string | null
  externalChanged: boolean
  preview: boolean
  kind?: 'markdown' | 'image' | null
  diff?: { original: string; modified: string }
}

interface InjectedOverrides {
  readFile?: (path: string) => Promise<{ ok: boolean; error?: { message?: string }; value?: { content: string; language: string } }>
  revealPath?: (path: string) => Promise<{ ok: boolean; error?: { message?: string } }>
}

let container: HTMLDivElement
let root: Root
let mounted = false
let pushFileChanged: ((payload: { changes: Array<{ path: string; kind: 'rename' | 'change' }> }) => void) | null

beforeEach(() => {
  localStorage.clear()
  pushFileChanged = null
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  mounted = true
})

afterEach(() => {
  if (mounted) act(() => { root.unmount() })
  mounted = false
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mountEditor(openTabs: TabSeed[], activePath: string, overrides?: InjectedOverrides): Promise<{ revealSpy: ReturnType<typeof vi.fn>; readFileSpy: ReturnType<typeof vi.fn> }> {
  if (mounted) {
    act(() => { root.unmount() })
    container.remove()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    localStorage.clear()
  }
  // 默认读盘与种子 tab 状态一致：种子带 error（如超限）时读盘仍返回该错误，避免启动 reloadPathsIntoGroups 把它冲掉
  const readFileSpy = vi.fn(overrides?.readFile ?? (async (path: string) => {
    const seeded = openTabs.find(t => t.path === path)
    if (seeded?.error !== undefined && seeded.error !== null) return { ok: false, error: { message: seeded.error } }
    return { ok: true, value: { content: seeded?.savedContent ?? '', language: 'typescript' } }
  }))
  const revealSpy = vi.fn(overrides?.revealPath ?? (async () => ({ ok: true })))
  const workspaceSnapshot = { root: '/proj', rootName: 'proj', status: 'ready' as const }
  const projectStates = new Map()
  projectStates.set('/proj', {
    tabs: openTabs.map(t => t.path),
    activePath,
    openTabs,
    explorerWidth: 280,
    explorerCollapsed: false,
    expandedDirs: [],
    splitEditor: false,
    focusedGroup: 'A',
  })
  const injected = {
    workspace: { get: () => workspaceSnapshot, subscribe: () => () => {}, select: () => {}, whenReady: async () => {} },
    projectStates,
    closeRegion: () => {},
    editorApi: { openFile: null, hasUnsavedChanges: null, openContentDiff: null },
    showEditor: () => {},
    explorer: {
      listDir: async () => ({ ok: true, value: { entries: [] } }),
      generation: { getSnapshot: () => 0, subscribe: () => () => {} },
      workspaceRoot: { get: () => workspaceSnapshot },
    },
    readFile: readFileSpy,
    readBinary: async () => ({ ok: false }),
    writeFile: async () => ({ ok: true }),
    mkdirp: async () => ({ ok: true }),
    deletePath: async () => ({ ok: true }),
    renamePath: async () => ({ ok: true }),
    absolutePath: async () => ({ ok: false }),
    revealPath: revealSpy,
    addToConversation: () => ({ ok: true }),
    addSelectionToConversation: async () => ({ ok: true }),
    releaseExternalPreview: async () => {},
    startWatch: async () => ({ ok: true }),
    onFileChanged: (cb: (payload: { changes: Array<{ path: string; kind: 'rename' | 'change' }> }) => void) => { pushFileChanged = cb; return () => {} },
  }
  await act(async () => {
    root.render(createElement(EditorColumn as never, injected))
  })
  readFileSpy.mockClear()
  revealSpy.mockClear()
  return { revealSpy, readFileSpy }
}

function banner(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-inline-banner="readonly-large-file"]')
}

function externalBanner(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-inline-banner="external-conflict"]')
}

function crumbReadonly(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-crumb-readonly]')
}

function statusBar(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-editor-statusbar]')
}

function seedLargeTab(extra?: Partial<TabSeed>): TabSeed {
  return {
    path: '/src/big.log',
    title: 'big.log',
    content: '',
    savedContent: '',
    language: 'plaintext',
    error: 'file too large to preview as text (>8MB): /src/big.log',
    externalChanged: false,
    preview: false,
    ...extra,
  }
}

describe('MYnDM 只读大文件横幅（r23edE）', () => {
  it('复用 EditorInlineBanner 传 Lock + iconTone="accent"：子节点顺序 icon → col → 按钮 → close，class 含 inlineBannerIconAccent', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const r = createRoot(host)
    act(() => {
      r.render(createElement(EditorInlineBanner, {
        bannerId: 'readonly-large-file',
        ariaLabel: '只读大文件',
        icon: Lock,
        iconTone: 'accent',
        title: '以只读方式打开（6.4 MB）',
        description: READONLY_LARGE_FILE_DESCRIPTION,
        actionLabel: '在系统中打开',
        onAction: () => {},
        onClose: () => {},
      }))
    })
    const el = host.querySelector<HTMLElement>('[data-inline-banner="readonly-large-file"]')!
    expect(el).not.toBeNull()
    expect(el.getAttribute('role')).toBe('region')
    expect(el.className).toContain('inlineBanner')
    expect(el.children.length).toBe(4)
    const icon = el.children[0] as SVGElement
    expect(icon.tagName.toLowerCase()).toBe('svg')
    expect(icon.getAttribute('class')).toContain('lucide-lock')
    expect(icon.getAttribute('class')).not.toContain('lucide-triangle-alert')
    expect(icon.getAttribute('width')).toBe('14')
    expect(icon.getAttribute('height')).toBe('14')
    expect(icon.getAttribute('class')).toContain('inlineBannerIconAccent')
    expect(icon.getAttribute('class')).not.toMatch(/(^|\s)inlineBannerIcon(\s|$)/)
    const col = el.children[1] as HTMLElement
    expect(col.getAttribute('data-inline-banner-col')).not.toBeNull()
    expect(col.children[0].textContent).toBe('以只读方式打开（6.4 MB）')
    expect(col.children[0].className).toContain('inlineBannerTitle')
    expect(col.children[1].textContent).toBe('超过 5 MB 的文件不启用语法高亮与编辑；前 20,000 行可滚动查看。')
    expect(col.children[1].className).toContain('inlineBannerDesc')
    const btn = el.children[2] as HTMLButtonElement
    expect(btn.tagName).toBe('BUTTON')
    expect(btn.textContent).toBe('在系统中打开')
    expect(btn.className).toContain('inlineBannerBtn')
    expect(btn.disabled).toBe(false)
    const closeBtn = el.children[3] as HTMLButtonElement
    expect(closeBtn.tagName).toBe('BUTTON')
    expect(closeBtn.querySelector('svg')?.getAttribute('class')).toContain('lucide-x')
    act(() => { r.unmount() })
    host.remove()
  })

  it('文案真实性：MB 数来自真实大小；拿不到大小只显示「以只读方式打开」/「只读」，不含 undefined / NaN / 硬编码 6.4；description 逐字照稿', () => {
    expect(READONLY_LARGE_FILE_DESCRIPTION).toBe('超过 5 MB 的文件不启用语法高亮与编辑；前 20,000 行可滚动查看。')
    // 真实大小换算（6.4 MB ≈ 6710886 B → 6.4 MB；其它大小随输入变化）
    expect(formatReadonlySizeMb(6.4 * 1024 * 1024)).toBe('6.4 MB')
    expect(formatReadonlySizeMb(12.5 * 1024 * 1024)).toBe('12.5 MB')
    expect(readonlyLargeFileBannerTitle(12.5 * 1024 * 1024)).toBe('以只读方式打开（12.5 MB）')
    expect(readonlyBreadcrumbLabel(12.5 * 1024 * 1024)).toBe('只读 · 12.5 MB')
    // 拿不到大小 / 非法大小：省略括号 / 只显示「只读」
    for (const bad of [undefined, null, NaN, Infinity, -1]) {
      expect(readonlyLargeFileBannerTitle(bad)).toBe('以只读方式打开')
      expect(readonlyBreadcrumbLabel(bad)).toBe('只读')
      expect(readonlyLargeFileBannerTitle(bad)).not.toMatch(/undefined|NaN|6\.4|（|）/)
      expect(readonlyBreadcrumbLabel(bad)).not.toMatch(/undefined|NaN|6\.4|·/)
    }
    expect(isFileTooLargeError('file too large to preview as text (>8MB): /a')).toBe(true)
    expect(isFileTooLargeError('Error: file too large')).toBe(true)
    expect(isFileTooLargeError('ENOENT: no such file')).toBe(false)
    expect(isFileTooLargeError(null)).toBe(false)
  })

  it('集成结构：error 含 file too large 时显示在面包屑之后、代码区之前；Lock + inlineBannerIconAccent + 逐字文案；面包屑显示「只读」', async () => {
    await mountEditor([seedLargeTab()], '/src/big.log')
    const el = banner()
    expect(el).not.toBeNull()
    const pane = container.querySelector('[data-editor-group="A"]')!
    const crumb = pane.querySelector('[data-editor-breadcrumb]')!
    const code = pane.querySelector('[class*="code"]')!
    const kids = Array.from(pane.children)
    expect(kids.indexOf(crumb)).toBeLessThan(kids.indexOf(el!))
    expect(kids.indexOf(el!)).toBeLessThan(kids.indexOf(code))

    const icon = el!.children[0] as SVGElement
    expect(icon.getAttribute('class')).toContain('lucide-lock')
    expect(icon.getAttribute('class')).toContain('inlineBannerIconAccent')
    expect(el!.children[1].children[0].textContent).toBe('以只读方式打开')
    expect(el!.children[1].children[0].textContent).not.toMatch(/undefined|NaN|6\.4|8MB/)
    expect(el!.children[1].children[1].textContent).toBe('超过 5 MB 的文件不启用语法高亮与编辑；前 20,000 行可滚动查看。')
    expect((el!.children[2] as HTMLButtonElement).textContent).toBe('在系统中打开')

    // 面包屑只读段 `pfrRj`：spacer 之后、nav-history 之前；拿不到真实大小只显示「只读」
    const readonlyNode = crumbReadonly()
    expect(readonlyNode).not.toBeNull()
    expect(readonlyNode!.textContent).toBe('只读')
    expect(readonlyNode!.tagName).toBe('BUTTON')
    const crumbKids = Array.from(crumb.children)
    const spacer = crumb.querySelector('[data-crumb-spacer]')!
    const nav = crumb.querySelector('[data-nav-history]')!
    expect(crumbKids.indexOf(spacer)).toBeLessThan(crumbKids.indexOf(readonlyNode!))
    expect(crumbKids.indexOf(readonlyNode!)).toBeLessThan(crumbKids.indexOf(nav))
    expect(crumbKids[crumbKids.length - 1]).toBe(nav)
  })

  it('「在系统中打开」：点击调用注入的 revealPath，参数是该 tab 文件路径', async () => {
    const { revealSpy } = await mountEditor([seedLargeTab({ path: '/logs/server.log', title: 'server.log' })], '/logs/server.log')
    const btn = banner()!.querySelector<HTMLButtonElement>('[data-inline-banner-action]')!
    expect(btn.disabled).toBe(false)
    await act(async () => { btn.click() })
    expect(revealSpy).toHaveBeenCalledTimes(1)
    expect(revealSpy).toHaveBeenCalledWith('/logs/server.log')
  })

  it('挂载条件：普通 tab / 无 error / 非超限 error / diff / 外部预览均不显示；与外部冲突 banner 不同时出现', async () => {
    await mountEditor([seedLargeTab({ error: null })], '/src/big.log')
    expect(banner()).toBeNull()
    expect(crumbReadonly()).toBeNull()

    await mountEditor([seedLargeTab({ error: 'ENOENT: no such file' })], '/src/big.log')
    expect(banner()).toBeNull()
    expect(crumbReadonly()).toBeNull()

    await mountEditor([seedLargeTab({ path: 'diff://a::b', error: 'file too large', diff: { original: 'a', modified: 'b' } })], 'diff://a::b')
    expect(banner()).toBeNull()

    // dirty + externalChanged 且 error 含 file too large：外部冲突优先，绝不同时出现
    await mountEditor([seedLargeTab({ content: 'local edit\n', savedContent: 'old\n', externalChanged: true })], '/src/big.log')
    expect(externalBanner()).not.toBeNull()
    expect(banner()).toBeNull()
    expect(crumbReadonly()).toBeNull()
  })

  it('close 与再唤出：点 × 后 banner 收起但面包屑「只读」保留；点面包屑再唤出；重新读到超限失败也会再展开', async () => {
    const { readFileSpy } = await mountEditor([seedLargeTab()], '/src/big.log', {
      readFile: async () => ({ ok: false, error: { message: 'file too large to preview as text (>8MB): /src/big.log' } }),
    })
    expect(banner()).not.toBeNull()
    act(() => { banner()!.querySelector<HTMLButtonElement>('[data-inline-banner-close]')!.click() })
    expect(banner()).toBeNull()
    expect(crumbReadonly()?.textContent).toBe('只读')

    // 点击面包屑再唤出
    act(() => { crumbReadonly()!.click() })
    expect(banner()).not.toBeNull()

    // 再次关闭后触发 fs watch 重新读到超限 → 横幅重新展开
    act(() => { banner()!.querySelector<HTMLButtonElement>('[data-inline-banner-close]')!.click() })
    expect(banner()).toBeNull()
    await act(async () => {
      pushFileChanged?.({ changes: [{ path: '/src/big.log', kind: 'change' }] })
      await new Promise(r => setTimeout(r, 0))
    })
    expect(readFileSpy).toHaveBeenCalledWith('/src/big.log')
    expect(banner()).not.toBeNull()
  })

  it('状态栏锁：稿面 r23edE 状态栏 dOkrI 未画 lock 图标（与普通态一致），断言未新增锁图标/只读文字，且保留 Ln/UTF-8 四项', async () => {
    await mountEditor([seedLargeTab()], '/src/big.log')
    const sb = statusBar()!
    expect(sb).not.toBeNull()
    // 稿面实读：dOkrI 只有 git-branch / circle-alert / Ln / UTF-8 / LF / TypeScript，无 lock 图标、无「只读」
    expect(sb.querySelector('.lucide-lock')).toBeNull()
    expect(sb.querySelectorAll('.lucide').length).toBeLessThanOrEqual(2) // 至多 git-branch + circle-alert（非 git 仓库只 circle-alert）
    expect(sb.textContent).not.toContain('只读')
    expect(sb.textContent).toContain('UTF-8')
  })
})
