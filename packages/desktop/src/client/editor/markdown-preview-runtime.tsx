/**
 * Markdown 预览（S11 `svLC9` / `A6Oau`）的 delegate、本地图片解析与自绘代码块 chrome 辅助层。
 *
 * 从 `PreviewView.tsx` 拆出（纯函数 + 小组件，便于 vitest 单测）：
 * - `openMarkdownExternalLink`：复用 `corum-ui-chat` 已验穿的内置浏览器面板信号 + `corumDesktop.openExternal` 回落链；
 * - `resolveMarkdownLocalPath`：把 Markdown 相对链接/图片目标按 `dirname(tab.path)` 解析为 corumFs 工作区相对路径；
 * - `useMarkdownCodeChrome`：保留官方 `CodeBlock` 的 Shiki `<pre>`（token 着色零破坏），隐藏其官方 banner，
 *   注入稿面规格的 header（10.5 tertiary 语言标签 + 11×11 copy 图标钮），复制走官方导出的 `writeClipboard`。
 *
 * @module corum-desktop/client/editor/markdown-preview-runtime
 */

import { useEffect, type RefObject } from 'react'
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import { isExternalPreviewPath, workspaceRelativePath } from '../../shared/preview-path.ts'

/** 外链打开的壳桥能力面（preload `window.corumDesktop`）。 */
interface MarkdownExternalBridge {
  openExternal?: (url: string) => Promise<{ ok: boolean; error?: string }>
  openBuiltinBrowser?: (url?: string) => Promise<{ ok: boolean; error?: string }>
}

/**
 * HTTP(S) 外链打开：与 `corum-ui-chat` 的 `open-external.ts` / `apply.ts:194` 同一链路 ——
 * 内置浏览器面板事件 `corum:open-builtin-browser`（壳侧 `createBuiltinBrowserPanelBus` 接住后
 * 点亮编辑器区、挂载 `BrowserPanel` 导航并回执 `corum:open-builtin-browser:ack`）→ 面板未应答/拒绝时
 * 回落 `window.corumDesktop.openExternal`（系统默认浏览器）→ 最后回落 `window.open`。
 */
export function openMarkdownExternalLink(url: string): void {
  if (!/^https?:\/\//i.test(url)) return
  const bridge = (window as unknown as { corumDesktop?: MarkdownExternalBridge }).corumDesktop
  const openInSystemBrowser = (): void => {
    if (bridge?.openExternal !== undefined) {
      void bridge.openExternal(url).then((result) => {
        if (!result.ok) window.open(url, '_blank', 'noopener,noreferrer')
      }).catch(() => { window.open(url, '_blank', 'noopener,noreferrer') })
      return
    }
    window.open(url, '_blank', 'noopener,noreferrer')
  }
  // 与 chat 侧一致：仅桌面壳（有 openBuiltinBrowser 桥）才请求内置浏览器面板。
  if (bridge?.openBuiltinBrowser === undefined) {
    openInSystemBrowser()
    return
  }
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`
  const timer = window.setTimeout(() => {
    window.removeEventListener('corum:open-builtin-browser:ack', onAck)
    openInSystemBrowser()
  }, 4000)
  const onAck = (event: Event): void => {
    const detail = (event as CustomEvent<{ requestId?: string; ok?: boolean; reason?: string }>).detail
    if (detail === null || detail === undefined || detail.requestId !== requestId) return
    window.clearTimeout(timer)
    window.removeEventListener('corum:open-builtin-browser:ack', onAck)
    if (detail.ok !== true) openInSystemBrowser()
  }
  window.addEventListener('corum:open-builtin-browser:ack', onAck)
  window.dispatchEvent(new CustomEvent('corum:open-builtin-browser', { detail: { requestId, url } }))
}

/** posix 风格 `dirname`（编辑器列 `tab.path` 统一 `/` 分隔，如 `/docs/README.md` → `/docs`）。 */
export function markdownDirname(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  if (idx < 0) return '/'
  return idx === 0 ? '/' : normalized.slice(0, idx)
}

function normalizeWorkspaceSegments(input: string): string {
  const out: string[] = []
  for (const seg of input.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') { out.pop(); continue }
    out.push(seg)
  }
  return `/${out.join('/')}`
}

/**
 * 把 Markdown 本地链接/图片目标解析为 corumFs 工作区相对路径（以 `/` 开头，与 `openFileInGroup` 入参一致）。
 * - 普通相对目标（`./a.md` / `../img/x.png`）按 `dirname(baseFilePath)` 解析；
 * - 以 `/` 开头的目标：若 `baseFilePath` 本身带目录（如 `/docs/README.md`），官方作者语义多为工作区根相对，
 *   优先视作工作区相对；若不在工作区内，退化为按 `dirname(baseFilePath)` 相对解析；
 * - Windows 绝对路径或 `file://` 绝对路径若落在 `workspaceRoot` 内归一成工作区相对，否则返回 null（由外部打开兜底）；
 * - 非文件 scheme（`http:` / `data:` / `mailto:` / `corum-preview:` 等）与纯 `#anchor` 返回 null。
 */
export function resolveMarkdownLocalPath(raw: string, baseFilePath: string, workspaceRoot: string | null): string | null {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.startsWith('#')) return null
  let target = trimmed.split('#')[0] ?? ''
  if (/^file:\/\//i.test(target)) {
    try {
      target = decodeURIComponent(new URL(target).pathname)
      if (/^\/[a-z]:/i.test(target)) target = target.slice(1)
    } catch {
      return null
    }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !/^[a-z]:[\\/]/i.test(target)) {
    return null
  } else {
    try {
      target = decodeURIComponent(target)
    } catch {
      return null
    }
  }
  target = target.replace(/\\/g, '/')
  if (target === '') return null

  const isWindowsAbs = /^[a-z]:\//i.test(target)
  if (isWindowsAbs) {
    const rel = workspaceRelativePath(workspaceRoot, target)
    return rel !== null ? normalizeWorkspaceSegments(rel) : null
  }
  if (isExternalPreviewPath(baseFilePath)) return normalizeWorkspaceSegments(target)

  const baseDir = markdownDirname(baseFilePath)
  if (!target.startsWith('/')) return normalizeWorkspaceSegments(`${baseDir}/${target}`)

  // 以 `/` 开头：先看是否落在工作区根的绝对路径内；否则按工作区相对优先，兼顾 baseDir 下同名情况。
  const relToWorkspace = workspaceRelativePath(workspaceRoot, target)
  if (relToWorkspace !== null) return normalizeWorkspaceSegments(relToWorkspace)
  return normalizeWorkspaceSegments(target)
}

/** 工作区外绝对路径目标（`file://` 或 Windows 盘符或 POSIX 绝对路径）转真实绝对路径，交给外部只读预览。 */
export function resolveMarkdownExternalAbsolute(raw: string, workspaceRoot: string | null): string | null {
  const clean = (raw.trim().split('#')[0] ?? '').trim()
  let target = ''
  if (/^file:\/\//i.test(clean)) {
    try {
      target = decodeURIComponent(new URL(clean).pathname)
      if (/^\/[a-z]:/i.test(target)) target = target.slice(1)
    } catch {
      return null
    }
  } else if (/^[a-z]:[\\/]/i.test(clean)) {
    target = clean
  } else if (clean.startsWith('/') && !clean.startsWith('//')) {
    target = clean
  } else {
    return null
  }
  if (workspaceRelativePath(workspaceRoot, target) !== null) return null
  return target
}

/** 判断当前页面是否为 http(s) origin（主界面 dsh 页面经 `loadURL(authenticatedUrl)` 跑在 `http://127.0.0.1:…`）。 */
export function isHttpOrigin(protocol?: string): boolean {
  const p = protocol ?? (typeof window !== 'undefined' && window.location !== undefined ? window.location.protocol : '')
  return p === 'http:' || p === 'https:'
}

/** 把工作区相对图片路径映射为 `/corumfs/<相对根路径>` URL（同源 loopback http 时可用）。 */
export function corumFsImageUrl(relPath: string, origin: string): string {
  return `${origin}/corumfs${relPath.split('/').map(encodeURIComponent).join('/')}`
}

const COPY_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-copy" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>'
const CHECK_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-check" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>'

/** 判断语言标签文本是否为官方 banner 里的纯语言名（排除含按钮文案的残留）。 */
function extractLang(block: HTMLElement): string {
  const banner = block.querySelector('[data-code-block-banner]')
  if (banner !== null) {
    const firstText = banner.textContent ?? ''
    // 官方 banner：`<div lang>...</div><div><button>复制</button></div>`；取第一个非按钮子元素文本更准。
    const firstChild = banner.querySelector(':scope > div:first-child')
    const label = (firstChild?.textContent ?? firstText).trim()
    if (label !== '' && label !== '复制' && label !== '已复制') return label
  }
  const codeEl = block.querySelector('code')
  const langClass = Array.from(codeEl?.classList ?? []).find(c => c.startsWith('language-'))?.slice('language-'.length) ?? ''
  return langClass !== '' ? langClass : 'text'
}

export interface MarkdownCodeChromeClasses {
  header: string | undefined
  lang: string | undefined
  copyBtn: string | undefined
}

/**
 * 在 Markdown 预览容器内为每个官方 `CodeBlock`（`.md-code-block`）注入自绘 header。
 * 只增删我们自己的 `[data-md-code-chrome]` 子节点，绝不触碰 `<pre>` 与 Shiki span，因此语法着色完整保留。
 */
export function useMarkdownCodeChrome(
  containerRef: RefObject<HTMLDivElement | null>,
  text: string,
  classes: MarkdownCodeChromeClasses,
): void {
  useEffect(() => {
    const root = containerRef.current
    if (root === null) return
    let disposed = false
    const headers = new Map<HTMLElement, { header: HTMLElement; lang: HTMLElement; btn: HTMLButtonElement; copied: boolean }>()

    const syncHeaders = (): void => {
      if (disposed) return
      const blocks = Array.from(root.querySelectorAll<HTMLElement>('.md-code-block'))
      const aliveBlocks = new Set(blocks)
      for (const [block, item] of [...headers.entries()]) {
        if (!aliveBlocks.has(block) || !block.contains(item.header)) {
          item.header.remove()
          headers.delete(block)
        }
      }
      for (const block of blocks) {
        const pre = block.querySelector('pre')
        if (pre === null) continue
        let item = headers.get(block)
        if (item === undefined) {
          const header = document.createElement('div')
          header.className = classes.header ?? ''
          header.setAttribute('data-md-code-chrome', '')
          const lang = document.createElement('span')
          lang.className = classes.lang ?? ''
          lang.setAttribute('data-md-code-lang', '')
          header.appendChild(lang)
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = classes.copyBtn ?? ''
          btn.setAttribute('data-md-code-copy', '')
          btn.dataset.copied = 'false'
          btn.title = '复制'
          btn.setAttribute('aria-label', '复制')
          btn.innerHTML = COPY_SVG
          header.appendChild(btn)
          item = { header, lang, btn, copied: false }
          headers.set(block, item)
          btn.addEventListener('click', () => {
            const source = block.querySelector('pre')?.textContent ?? ''
            void writeClipboard(source).then((ok) => {
              if (!ok || disposed) return
              item!.copied = true
              item!.btn.dataset.copied = 'true'
              item!.btn.title = '已复制'
              item!.btn.setAttribute('aria-label', '已复制')
              item!.btn.innerHTML = CHECK_SVG
              window.setTimeout(() => {
                if (disposed) return
                item!.copied = false
                item!.btn.dataset.copied = 'false'
                item!.btn.title = '复制'
                item!.btn.setAttribute('aria-label', '复制')
                item!.btn.innerHTML = COPY_SVG
              }, 1000)
            })
          })
          block.insertBefore(header, block.firstChild)
        }
        const langLabel = extractLang(block)
        if (item.lang.textContent !== langLabel) item.lang.textContent = langLabel
        if (!item.copied && item.btn.querySelector('svg.lucide-copy') === null) {
          item.btn.dataset.copied = 'false'
          item.btn.title = '复制'
          item.btn.setAttribute('aria-label', '复制')
          item.btn.innerHTML = COPY_SVG
        }
      }
    }

    syncHeaders()
    // 官方 Shiki 异步加载/grammar 懒加载会更新 banner 或替换 pre：MutationObserver 保证 header 跟随同步。
    // 只监听 childList（不监听 characterData / attributes），我们自己的 lang.textContent / innerHTML 修改不会再触发回调。
    const observer = typeof MutationObserver !== 'undefined' ? new MutationObserver(() => { syncHeaders() }) : null
    observer?.observe(root, { childList: true, subtree: true })
    const timers = [80, 400, 1200].map(ms => window.setTimeout(() => { if (!disposed) syncHeaders() }, ms))
    return () => {
      disposed = true
      observer?.disconnect()
      for (const t of timers) window.clearTimeout(t)
      for (const item of headers.values()) item.header.remove()
      headers.clear()
    }
  }, [containerRef, text, classes.header, classes.lang, classes.copyBtn])
}
