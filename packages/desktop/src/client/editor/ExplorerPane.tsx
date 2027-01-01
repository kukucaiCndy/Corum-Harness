/**
 * ExplorerPane — 资源管理器子面板（`编辑器.pen` v1 `GOQTB` 对账，2026-12-28）。
 *
 * 结构：
 *   - 头 `R8xnk`（h36、bottom 1px `$glass-border`、pad[0,12]、gap 8）：标题「资源管理器」
 *     Inter 11.5/600 `$label-tertiary` + 4 个 26×26 钮（git-branch / refresh-cw / search / ellipsis）。
 *     新建文件/文件夹收进「更多」菜单与右键菜单；「收起资源管理器」为头内最后一位 26×26 钮（w3WL0），「更多」菜单项保留。
 *   - 树 `fOOhE`（h24、gap 4、缩进 0/14/28、chev 与图标 11×11、名字 Inter 12 normal、选中 `$glass-3`、
 *     git A/M 徽标 10.5/600、全 r0）。
 *   - 稿面无资源管理器底栏（原 `O1OqBb` 已删）；右键菜单对齐 `cmvPu`（236 宽、`$menu-bg`、文件名头、28 高项）。
 *
 * 数据仍走 host fs RPC（corumFs/list）与 gitCore RPC；expandedPaths 受控、watch 局部刷新、
 * 右键菜单、行内重命名与拖拽移动全部保留。
 * @module corum-desktop/client/editor/ExplorerPane
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { ConnectionGenerationState } from '@deepseek-ai/dsh-client-connection/client'
import type { LucideIcon } from 'lucide-react'
import {
  Archive, Atom, Binary, BookOpen, Box, Braces, ChevronDown, ChevronRight, Code, Coffee,
  Component, Container, Database, Ellipsis, Feather, File, FileCode, FileText, Film, Flame,
  Folder, FolderOpen, Gem, GitBranch, Globe, Hash, Hexagon, Image, Images, Key, Layers,
  List, Lock, MessageSquarePlus, Music, Orbit, Package, Palette, PanelRightClose, PenTool, Presentation,
  RefreshCw, Route, Scroll, Search, Settings, Shapes, SlidersHorizontal, SquareTerminal,
  Table, Terminal, Type, Wrench,
} from 'lucide-react'
import css from './ExplorerPane.module.css'
import { fetchGitStatusSummary, gitBadgeForTreePath, type GitStatusSummary } from './git-status.ts'

/** One directory entry returned by corumFs/list. */
export interface FsEntry {
  name: string
  type: 'dir' | 'file'
}

/** Injected actions (see corum-desktop/src/client/index.ts apply). */
export interface ExplorerPaneInjected {
  listDir: (path: string) => Promise<{ ok: boolean; error?: { message?: string }; value?: { entries: FsEntry[] } }>
  /** 连接 generation 源（每次连接握手后发布；host.cwd basename = 工作区根名）。 */
  generation: ConnectionGenerationState
  /** 当前工作区根只读快照（初始挂载读；事件可能先于挂载丢失，快照是可靠初始态）。 */
  workspaceRoot: { get: () => { root: string | null; rootName: string | null } } | undefined
  /** 关闭整个编辑器区域（直通 ctx.layout.closeRegion('corum.editor')）。 */
  /** 收起资源管理器子面板（design waRkJ：折叠 = 子面板完全消失）。 */
  onToggleCollapsed: () => void
  /** 点击文件 → 编辑器打开 tab（核心联动）。preview=斜体临时 tab；pin=固定已有预览。 */
  onOpenFile: (path: string, opts?: { preview?: boolean; pin?: boolean }) => void
  /** 编辑器当前激活文件路径（树选中同步 + scrollIntoView）。 */
  activeFilePath: string | null
  /** 展开的目录路径（受控，EditorColumn 持久化）。 */
  expandedPaths: readonly string[]
  /** 展开态变化（用户 chevron 点击）。 */
  onExpandedChange: (paths: string[]) => void
  /** 树内手动多选集合（可选受控：由 EditorColumn 持有，资源管理器收起卸载后重展开不丢；未传时退回内部 state）。 */
  selectionPaths?: readonly string[]
  /** 多选集合变化回调（与 selectionPaths 配套；单独传入时也会接管选中更新）。 */
  onSelectionChange?: (paths: string[]) => void
  /** 刷新生成号（watch/新建/删除/重命名 bump → 局部重载已展开目录）。 */
  refreshGen: number
  /** 新建文件（父目录 + 文件名）；返回 Promise<boolean> 时输入行据其成败决定关闭或保留并报错。 */
  onCreateFile: (parentDir: string, name: string) => void | Promise<boolean | void>
  /** 新建文件夹（父目录 + 文件夹名）；返回 Promise<boolean> 时输入行据其成败决定关闭或保留并报错。 */
  onCreateFolder: (parentDir: string, name: string) => void | Promise<boolean | void>
  /** 删除路径（EditorColumn confirm + tab 联动）。 */
  onDeletePath: (path: string, isDir: boolean) => void
  /** 重命名路径（EditorColumn RPC + tab 路径同步）；返回 Promise<boolean> 时据其成败关行或留行报错。 */
  onRenamePath: (from: string, newName: string) => void | Promise<boolean | void>
  /** 移动路径（跨目录拖拽；to = 完整目标路径）。 */
  onMovePath: (from: string, to: string) => void
  /** 复制文件/目录（VS Code「复制」+「粘贴」语义：同目录自动加「 副本」后缀）。 */
  onCopyPath: (from: string, toDir: string) => void
  /** 取绝对路径（「复制路径」菜单项；内部写剪贴板）。 */
  getAbsolutePath: (path: string) => Promise<string | null>
  /** 在系统文件管理器中显示（macOS Finder -R 揭示）。 */
  revealInFinder: (path: string) => void
  /** 打开 diff 对比 tab（VS Code「与已选项目比较」；original=先选，modified=后选）。 */
  onCompare?: ((original: string, modified: string) => void) | undefined
  /** 把文件加入当前对话上下文（cordis 事件桥；会话插件消费）。 */
  onAddToChat: (path: string) => void
  /** 编辑器当前项目根（受控）：null = 无根空态（`bnElO`）；缺省回退读 `workspaceRoot.get().root`。 */
  projectRoot?: string | null | undefined
  /** 「在右侧打开」：把被右键文件放进编辑器 B 组（未传能力时不渲染该项）。 */
  onOpenInRight?: ((path: string) => void) | undefined
  /** 工作区绝对路径（gitCore 状态查询用；缺省时树内 git 徽标降级省略）。 */
  workspacePath?: string | undefined
  /** 「源代码管理」入口（EditorColumn 切到对比侧栏视图；未给则回退「更多」菜单）。 */
  onOpenSourceControl?: () => void
  /** 外部「+」新建文件触发计数器（每次 +1 触发一次根目录新建输入行）。 */
  createRequestSignal?: number
  /** `emUDg` `bnElO`「打开文件夹…」链接回调（与主区 `FHLi4` 共用 pickDirectory → workspace.select 链路）。 */
  onOpenFolder?: (() => void) | undefined
}

export type ExplorerPaneProps = ExplorerPaneInjected

/** 头部「更多」菜单 `qNfz7` 宽度（px）与菜单右缘距资源管理器右缘的内距（稿面 52 + 220 = 272，容器宽 280 ⇒ 右距 8）。 */
export const MORE_MENU_WIDTH = 220
export const MORE_MENU_RIGHT_INSET = 8

/**
 * 计算 `qNfz7`「更多」菜单的 fixed 定位（视口坐标，独立于 `cF5Mq` 溢出菜单的 250 宽函数）：
 * - 垂直：top = 资源管理器头部底边（稿面 y=36 = 头高 36，顶边贴头部底边）；
 * - 水平：优先「菜单右缘距资源管理器右缘 8px」（left = 容器右缘 − 8 − 220）；
 * - 视口夹紧：left ≥ 0 且 left + 220 ≤ 视口宽（视口不足 220 时贴 left = 0）。
 */
export function computeExplorerMoreMenuPosition(
  explorerRight: number,
  headerBottom: number,
  viewportWidth: number,
): { x: number; y: number } {
  const rawLeft = (Number.isFinite(explorerRight) ? explorerRight : 0) - MORE_MENU_RIGHT_INSET - MORE_MENU_WIDTH
  const maxLeft = Math.max(0, (Number.isFinite(viewportWidth) ? viewportWidth : 0) - MORE_MENU_WIDTH)
  const x = Math.min(maxLeft, Math.max(0, rawLeft))
  const y = Number.isFinite(headerBottom) ? headerBottom : 0
  return { x, y }
}

/** 写系统剪贴板（降级链：navigator.clipboard → execCommand 兜底）。 */
async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // Electron renderer 无焦点时 clipboard API 可能拒——execCommand 兜底。
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch { /* ignore */ }
    document.body.removeChild(ta)
    return ok
  }
}

/** Join a relative path under the root ('/' = root). */
function joinPath(parent: string, name: string): string {
  return parent === '/' ? `/${name}` : `${parent}/${name}`
}

/** 行内新建/重命名单个文件名的长度上限（字符数；跨平台常见单段上限 255 以内再留安全余量取 255）。 */
export const MAX_INLINE_NAME_LENGTH = 255

/**
 * 行内新建/重命名客户端文件名预检（纯函数，返回错误文案或 null）：
 * - 空串（trim 后）/ `.` / `..`；
 * - 含 `/` 或 `\`（防 host `mkdir(dirname(target), {recursive:true})` 顺带创建多级目录）；
 * - 控制字符 / NUL / 结尾空格或点（Windows 不兼容）；
 * - 超长名（>255 字符）。
 * 注意：重名预检另在组件内做（`listDir` 会过滤 `.` 开头的隐藏项，隐藏点文件重名须靠 host `wx` 根治）。
 */
export function validateInlineName(rawName: string): string | null {
  if (typeof rawName !== 'string' || rawName.trim() === '') return '名称不能为空'
  const name = rawName.trim()
  if (name === '.' || name === '..') return '名称不能是 . 或 ..'
  if (name.includes('/') || name.includes('\\')) return '名称不能包含 / 或 \\'
  if (/[\u0000-\u001f]/.test(name)) return '名称不能包含控制字符'
  if (name.endsWith(' ') || name.endsWith('.')) return '名称不能以空格或点结尾'
  if (name.length > MAX_INLINE_NAME_LENGTH) return `名称过长（不能超过 ${MAX_INLINE_NAME_LENGTH} 个字符）`
  return null
}

/** `soe23` 图标条目：lucide 组件 + 稿面轮廓名 + 稿面 token 名（`data-tone`）。 */
interface FileIconEntry {
  Icon: LucideIcon
  icon: string
  tone: string
}

/**
 * `编辑器.pen` `soe23`「附录 · 文件后缀图标表」扩展名映射（逐组按稿面图标与 `$file-*` token）。
 * key 为不带点的扩展名；以点开头的 `.env` / `.gitignore` / `.editorconfig` 为完整文件名后缀键。
 */
const FILE_ICON_BY_EXT: Record<string, FileIconEntry> = {
  ts: { Icon: FileCode, icon: 'file-code', tone: 'file-ts' },
  tsx: { Icon: Atom, icon: 'atom', tone: 'file-tsx' },
  js: { Icon: Code, icon: 'code', tone: 'file-js' },
  jsx: { Icon: Component, icon: 'component', tone: 'file-jsx' },
  mjs: { Icon: Code, icon: 'code', tone: 'file-js' },
  cjs: { Icon: Code, icon: 'code', tone: 'file-js' },
  vue: { Icon: Layers, icon: 'layers', tone: 'file-img' },
  svelte: { Icon: Flame, icon: 'flame', tone: 'file-rust' },
  html: { Icon: Globe, icon: 'globe', tone: 'file-jsx' },
  htm: { Icon: Globe, icon: 'globe', tone: 'file-jsx' },
  css: { Icon: Palette, icon: 'palette', tone: 'file-css' },
  scss: { Icon: Palette, icon: 'palette', tone: 'file-pink' },
  less: { Icon: Palette, icon: 'palette', tone: 'file-violet' },
  astro: { Icon: Orbit, icon: 'orbit', tone: 'file-rust' },
  py: { Icon: Terminal, icon: 'terminal', tone: 'file-teal' },
  rb: { Icon: Gem, icon: 'gem', tone: 'file-red' },
  php: { Icon: Code, icon: 'code', tone: 'file-violet' },
  go: { Icon: Route, icon: 'route', tone: 'file-md' },
  rs: { Icon: Settings, icon: 'settings', tone: 'file-rust' },
  java: { Icon: Coffee, icon: 'coffee', tone: 'file-json' },
  c: { Icon: Binary, icon: 'binary', tone: 'file-slate' },
  cpp: { Icon: Binary, icon: 'binary', tone: 'file-slate' },
  h: { Icon: Binary, icon: 'binary', tone: 'file-slate' },
  cs: { Icon: Hash, icon: 'hash', tone: 'file-violet' },
  swift: { Icon: Feather, icon: 'feather', tone: 'file-jsx' },
  kt: { Icon: Layers, icon: 'layers', tone: 'file-css' },
  sh: { Icon: SquareTerminal, icon: 'square-terminal', tone: 'file-slate' },
  bash: { Icon: SquareTerminal, icon: 'square-terminal', tone: 'file-slate' },
  zsh: { Icon: SquareTerminal, icon: 'square-terminal', tone: 'file-slate' },
  ps1: { Icon: SquareTerminal, icon: 'square-terminal', tone: 'file-ts' },
  json: { Icon: Braces, icon: 'braces', tone: 'file-json' },
  jsonc: { Icon: Braces, icon: 'braces', tone: 'file-json' },
  yaml: { Icon: List, icon: 'list', tone: 'file-teal' },
  yml: { Icon: List, icon: 'list', tone: 'file-teal' },
  toml: { Icon: SlidersHorizontal, icon: 'sliders-horizontal', tone: 'file-slate' },
  xml: { Icon: Code, icon: 'code', tone: 'file-md' },
  sql: { Icon: Database, icon: 'database', tone: 'file-ts' },
  csv: { Icon: Table, icon: 'table', tone: 'file-img' },
  '.env': { Icon: Key, icon: 'key', tone: 'file-json' },
  lock: { Icon: Lock, icon: 'lock', tone: 'file-slate' },
  ini: { Icon: Settings, icon: 'settings', tone: 'file-slate' },
  conf: { Icon: Settings, icon: 'settings', tone: 'file-slate' },
  graphql: { Icon: Hexagon, icon: 'hexagon', tone: 'file-pink' },
  md: { Icon: BookOpen, icon: 'book-open', tone: 'file-md' },
  mdx: { Icon: BookOpen, icon: 'book-open', tone: 'file-md' },
  txt: { Icon: FileText, icon: 'file-text', tone: 'file-slate' },
  pdf: { Icon: FileText, icon: 'file-text', tone: 'file-red' },
  doc: { Icon: FileText, icon: 'file-text', tone: 'file-ts' },
  docx: { Icon: FileText, icon: 'file-text', tone: 'file-ts' },
  xls: { Icon: Table, icon: 'table', tone: 'file-img' },
  xlsx: { Icon: Table, icon: 'table', tone: 'file-img' },
  ppt: { Icon: Presentation, icon: 'presentation', tone: 'file-jsx' },
  pptx: { Icon: Presentation, icon: 'presentation', tone: 'file-jsx' },
  pen: { Icon: PenTool, icon: 'pen-tool', tone: 'file-pen' },
  fig: { Icon: Shapes, icon: 'shapes', tone: 'file-violet' },
  sketch: { Icon: Shapes, icon: 'shapes', tone: 'file-violet' },
  psd: { Icon: Layers, icon: 'layers', tone: 'file-ts' },
  ai: { Icon: Layers, icon: 'layers', tone: 'file-ts' },
  svg: { Icon: Shapes, icon: 'shapes', tone: 'file-tsx' },
  ttf: { Icon: Type, icon: 'type', tone: 'file-css' },
  otf: { Icon: Type, icon: 'type', tone: 'file-css' },
  woff: { Icon: Type, icon: 'type', tone: 'file-css' },
  woff2: { Icon: Type, icon: 'type', tone: 'file-css' },
  png: { Icon: Image, icon: 'image', tone: 'file-img' },
  jpg: { Icon: Image, icon: 'image', tone: 'file-jsx' },
  jpeg: { Icon: Image, icon: 'image', tone: 'file-jsx' },
  gif: { Icon: Images, icon: 'images', tone: 'file-pink' },
  webp: { Icon: Image, icon: 'image', tone: 'file-teal' },
  ico: { Icon: Image, icon: 'image', tone: 'file-md' },
  mp4: { Icon: Film, icon: 'film', tone: 'file-violet' },
  mov: { Icon: Film, icon: 'film', tone: 'file-violet' },
  webm: { Icon: Film, icon: 'film', tone: 'file-pen' },
  mp3: { Icon: Music, icon: 'music', tone: 'file-pink' },
  wav: { Icon: Music, icon: 'music', tone: 'file-pink' },
  flac: { Icon: Music, icon: 'music', tone: 'file-pink' },
  ogg: { Icon: Music, icon: 'music', tone: 'file-pink' },
  aac: { Icon: Music, icon: 'music', tone: 'file-violet' },
  m4a: { Icon: Music, icon: 'music', tone: 'file-violet' },
  zip: { Icon: Archive, icon: 'archive', tone: 'file-json' },
  tar: { Icon: Archive, icon: 'archive', tone: 'file-teal' },
  gz: { Icon: Archive, icon: 'archive', tone: 'file-teal' },
  tgz: { Icon: Archive, icon: 'archive', tone: 'file-teal' },
  rar: { Icon: Archive, icon: 'archive', tone: 'file-red' },
  '7z': { Icon: Archive, icon: 'archive', tone: 'file-violet' },
  wasm: { Icon: Box, icon: 'box', tone: 'file-violet' },
  exe: { Icon: Package, icon: 'package', tone: 'file-slate' },
  dll: { Icon: Package, icon: 'package', tone: 'file-slate' },
  so: { Icon: Package, icon: 'package', tone: 'file-slate' },
  dylib: { Icon: Package, icon: 'package', tone: 'file-slate' },
  bin: { Icon: Binary, icon: 'binary', tone: 'file-slate' },
  dat: { Icon: Binary, icon: 'binary', tone: 'file-slate' },
  dmg: { Icon: Package, icon: 'package', tone: 'file-md' },
  pkg: { Icon: Package, icon: 'package', tone: 'file-md' },
  '.gitignore': { Icon: GitBranch, icon: 'git-branch', tone: 'file-rust' },
  '.editorconfig': { Icon: Settings, icon: 'settings', tone: 'file-slate' },
}

/** `soe23` 特殊文件名映射（Dockerfile / Makefile / LICENSE，大小写不敏感）。 */
const FILE_ICON_BY_FILENAME: Record<string, FileIconEntry> = {
  dockerfile: { Icon: Container, icon: 'container', tone: 'file-ts' },
  makefile: { Icon: Wrench, icon: 'wrench', tone: 'file-json' },
  license: { Icon: Scroll, icon: 'scroll', tone: 'file-slate' },
}

const FALLBACK_FILE_ICON: FileIconEntry = { Icon: File, icon: 'file', tone: 'label-tertiary' }

/**
 * 文件扩展名 → Lucide 线性着色图标（`编辑器.pen` `soe23` / 树行 11×11 / tab 12×12 两档）。
 * `data-tone` 取稿面 token 名（`file-tsx` / `file-css` / `file-ts` / `file-json` / `file-md` 等），
 * 颜色在 `ExplorerPane.module.css` 按 light/dark 双值绑定（`var(--corum-*, <稿面 hex>)`）；
 * 尺寸由 `size` 决定（tab 传 12，树与对比列表缺省 11）。未命中回退 `file` + `$label-tertiary`。
 */
export function FileTypeIcon({ name, size = 11 }: { name: string; size?: number }) {
  const lower = (name.split('/').pop() ?? name).toLowerCase()
  const dot = lower.lastIndexOf('.')
  const entry = FILE_ICON_BY_FILENAME[lower]
    ?? (lower === '.env' || lower.startsWith('.env.') ? FILE_ICON_BY_EXT['.env'] : undefined)
    ?? FILE_ICON_BY_EXT[lower]
    ?? (dot > 0 ? FILE_ICON_BY_EXT[lower.slice(dot + 1)] : undefined)
    ?? FALLBACK_FILE_ICON
  const { Icon } = entry
  return <Icon size={size} strokeWidth={1.8} className={css.fileIcon} data-icon={entry.icon} data-tone={entry.tone} />
}

/** 右键菜单状态。blank=true 表示空白区（tree-body）菜单，无 path。 */
interface ContextMenuState {
  x: number
  y: number
  path: string
  isDir: boolean
  /** 空白区菜单（新建/粘贴/刷新/折叠全部）。 */
  blank?: boolean
}

/** 行内重命名状态。 */
interface RenamingState {
  path: string
  draft: string
  /** 提交失败/校验未过的内联错误提示（输入行保留）。 */
  error?: string | null
}

/** The resource manager sub-pane (see module doc). */
export function ExplorerPane({ listDir, generation, workspaceRoot, projectRoot, onToggleCollapsed, onOpenFile, activeFilePath, expandedPaths, onExpandedChange, selectionPaths, onSelectionChange, refreshGen, onCreateFile, onCreateFolder, onDeletePath, onRenamePath, onMovePath, onCopyPath, getAbsolutePath, revealInFinder, onCompare, onAddToChat, onOpenInRight, workspacePath, onOpenSourceControl, createRequestSignal, onOpenFolder }: ExplorerPaneProps) {
  /** git 状态摘要（真实 `gitCore` RPC；取不到 = null，树内徽标与头 git 钮圆点降级省略）。 */
  const [gitSummary, setGitSummary] = useState<GitStatusSummary | null>(null)
  /** 「更多」小菜单开关（`qNfz7`：新建文件 / 新建文件夹 / 在终端中显示 / 复制相对路径 / 折叠全部 / 收起资源管理器）。 */
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const moreMenuPosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 })
  const explorerRootRef = useRef<HTMLDivElement | null>(null)
  const explorerHeaderRef = useRef<HTMLDivElement | null>(null)
  const loadGitSummary = useCallback(() => {
    if (workspacePath === undefined || workspacePath === '') { setGitSummary(null); return }
    void fetchGitStatusSummary(workspacePath).then(setGitSummary).catch(() => { setGitSummary(null) })
  }, [workspacePath])
  useEffect(() => { loadGitSummary() }, [loadGitSummary, refreshGen])
  const [rootEntries, setRootEntries] = useState<FsEntry[] | null>(null)
  const [rootError, setRootError] = useState<string | null>(null)
  useSyncExternalStore(generation.subscribe, generation.getSnapshot)
  /** Path → children entries cache (lazy; undefined key = not loaded). */
  const [dirCache, setDirCache] = useState<Record<string, FsEntry[] | undefined>>({})
  /** 展开集合（受控 prop 的本地 Set 镜像，便于 O(1) 查询）。 */
  const expanded = new Set(expandedPaths)
  /** Paths with an in-flight load (avoid duplicate fetches). */
  const [loading, setLoading] = useState<Set<string>>(() => new Set())
  /** 右键菜单。 */
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  /** 行内重命名。 */
  const [renaming, setRenaming] = useState<RenamingState | null>(null)
  const renameInputRef = useRef<HTMLInputElement | null>(null)
  /** 树容器（scrollIntoView 作用域 + 键盘导航 focus）。 */
  const treeBodyRef = useRef<HTMLDivElement | null>(null)
  /** 多选集合（⌘Click 切换 / ⇧Click 范围选；键盘导航的「焦点」= 最后选中项）：
      外部传入 selectionPaths / onSelectionChange 时受控托管在 EditorColumn，否则用内部 state 兜底。 */
  const [localSelection, setLocalSelection] = useState<Set<string>>(() => new Set())
  const controlledSelection = useMemo(
    () => selectionPaths === undefined ? null : new Set(selectionPaths),
    [selectionPaths],
  )
  const selection = controlledSelection ?? localSelection
  const setSelection = useCallback((updater: React.SetStateAction<Set<string>>) => {
    if (selectionPaths !== undefined || onSelectionChange !== undefined) {
      const prev = selectionPaths === undefined ? localSelection : new Set(selectionPaths)
      const next = typeof updater === 'function' ? updater(prev) : updater
      onSelectionChange?.(Array.from(next))
    } else {
      setLocalSelection(updater)
    }
  }, [selectionPaths, onSelectionChange, localSelection])
  /** 范围选锚点（⇧Click 的起点）。 */
  const anchorRef = useRef<string | null>(null)
  /** 拖拽移动中的路径。 */
  const [dragPath, setDragPath] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  /** 剪贴板（VS Code 复制/剪切 + 粘贴语义；仅本面板内有效）。 */
  const [clipboard, setClipboard] = useState<{ path: string; cut: boolean } | null>(null)
  /** 「选择以进行比较」的已选文件（VS Code 语义：右键 A 选择以进行比较 →
   *  右键 B 出现「与已选项目比较」）。 */
  const [compareSource, setCompareSource] = useState<string | null>(null)
  // 由按项目 key 挂载的 EditorColumn 提供；EditorColumn 传 projectRoot（非 null）时以它为准，
  // 兼容未把 workspaceRoot 挂根切换状态同步到 explorer 子对象的夹具；两者都没有才视为 noWorkspace。
  const noWorkspace = projectRoot === null
    || (projectRoot === undefined && (workspaceRoot === undefined || workspaceRoot.get().root === null))

  const loadDir = useCallback((path: string): void => {
    setLoading((prev) => new Set(prev).add(path))
    listDir(path).then((result) => {
      setDirCache((c) => ({ ...c, [path]: result.ok ? result.value?.entries : undefined }))
      if (path === '/') {
        if (result.ok && result.value !== undefined) {
          setRootEntries(result.value.entries)
          setRootError(null)
        } else {
          setRootError(result.error?.message ?? '无法读取项目根目录')
        }
      }
    }).catch(() => {
      setDirCache((c) => ({ ...c, [path]: undefined }))
    }).finally(() => {
      setLoading((prev) => {
        const next = new Set(prev)
        next.delete(path)
        return next
      })
    })
  }, [listDir])

  const loadRoot = useCallback((): void => {
    loadDir('/')
  }, [loadDir])

  // Load the project root once（空态跳过——未打开项目时根目录无意义）。
  useEffect(() => {
    if (noWorkspace) return
    loadRoot()
  }, [loadRoot, noWorkspace])

  // 「展开但未缓存」的目录一律补 loadDir（声明式，非 mount 一次性——
  // 关浮窗/区域重挂载后 expandedPaths 持久化含展开目录、dirCache 空，且
  // EditorColumn 的 expandedDirs 从 localStorage 恢复有先后，mount 时可能
  // 还是空；渲染期每次检查，展开目录缺缓存即补，children===undefined 不再
  // 滞留成「加载失败」）。
  useEffect(() => {
    if (noWorkspace) return
    for (const p of expandedPaths) {
      if (dirCache[p] === undefined && !loading.has(p)) loadDir(p)
    }
  }, [expandedPaths, dirCache, loading, noWorkspace, loadDir])

  // refreshGen bump → 重载根 + 所有已展开目录（局部刷新）。
  const refreshGenRef = useRef(refreshGen)
  useEffect(() => {
    if (refreshGen === refreshGenRef.current) return
    refreshGenRef.current = refreshGen
    loadDir('/')
    for (const p of expandedPaths) {
      loadDir(p)
    }
  }, [refreshGen, expandedPaths, loadDir])

  const toggle = useCallback((path: string): void => {
    const next = new Set(expandedPaths)
    if (next.has(path)) {
      next.delete(path)
    } else {
      next.add(path)
      // 未缓存才加载
      if (dirCache[path] === undefined) {
        loadDir(path)
      }
    }
    onExpandedChange(Array.from(next))
  }, [expandedPaths, dirCache, loadDir, onExpandedChange])

  const collapseAll = useCallback((): void => {
    onExpandedChange([])
  }, [onExpandedChange])

  // tab 激活 → 树选中 scrollIntoView（选中态由 activeFilePath 直接驱动渲染）。
  useEffect(() => {
    if (activeFilePath === null || treeBodyRef.current === null) return
    const el = treeBodyRef.current.querySelector(`[data-tree-path="${CSS.escape(activeFilePath)}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [activeFilePath])

  // 右键菜单：全局点击/Escape 关闭。
  useEffect(() => {
    if (contextMenu === null) return
    const onDown = () => setContextMenu(null)
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setContextMenu(null) }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', onDown)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onDown)
    }
  }, [contextMenu])

  // 「更多」菜单：全局点击/Escape 关闭（与右键菜单一致的关闭语义）。
  useEffect(() => {
    if (!moreMenuOpen) return
    const onDown = () => setMoreMenuOpen(false)
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMoreMenuOpen(false) }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', onDown)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onDown)
    }
  }, [moreMenuOpen])

  // 重命名 input 自动 focus + 选中主名（不含扩展名）；仅切换目标路径时重选，避免每次按键改选区。
  const renamingPath = renaming?.path ?? null
  useEffect(() => {
    if (renamingPath === null || renameInputRef.current === null) return
    const input = renameInputRef.current
    input.focus()
    const dot = input.value.lastIndexOf('.')
    input.setSelectionRange(0, dot > 0 ? dot : input.value.length)
  }, [renamingPath])

  /** Escape 取消后 input 会随卸载触发 blur——用 ref 标记本次卸载属取消，避免 blur 再触发一次提交。 */
  const escapeCloseRef = useRef(false)

  /** 在当前目录的可见条目里查重名（dirCache 优先，根目录回退 rootEntries）。 */
  const siblingNames = useCallback((parentDir: string): string[] | null => {
    const entries = dirCache[parentDir] ?? (parentDir === '/' ? rootEntries ?? undefined : undefined)
    return entries === undefined ? null : entries.map(e => e.name)
  }, [dirCache, rootEntries])

  const commitRename = useCallback(async () => {
    if (renaming === null) return
    const name = renaming.draft.trim()
    const invalid = validateInlineName(name)
    if (invalid !== null) {
      setRenaming(prev => prev === null ? null : { ...prev, error: invalid })
      return
    }
    const currentName = renaming.path.split('/').pop() ?? ''
    if (name === currentName) {
      setRenaming(null)
      return
    }
    const parentDir = renaming.path.slice(0, renaming.path.lastIndexOf('/')) || '/'
    const siblings = siblingNames(parentDir)
    if (siblings !== null && siblings.includes(name)) {
      setRenaming(prev => prev === null ? null : { ...prev, error: `已存在同名文件/文件夹「${name}」` })
      return
    }
    try {
      const ok = await onRenamePath(renaming.path, name)
      if (ok === false) {
        setRenaming(prev => prev === null ? null : { ...prev, error: prev?.error ?? '重命名失败，请重试' })
        return
      }
      setRenaming(null)
    } catch (err) {
      setRenaming(prev => prev === null ? null : { ...prev, error: `重命名失败：${err instanceof Error ? err.message : String(err)}` })
    }
  }, [renaming, onRenamePath, siblingNames])

  /** tree-header 新建钮：VS Code 语义——优先树选中项（目录→其内；文件→所在
   *  目录），无选中回退激活文件父目录，最后根目录。
   *  （第十六~二十二轮的 activeFilePath 版有 bug：选中目录后新建仍落到
   *  激活文件的目录，与选中预期不符。） */
  const selectedDirForCreate = useCallback((): string => {
    // 1. 树选中项（最后选中 = 焦点）
    if (selection.size > 0) {
      const focusPath = Array.from(selection)[selection.size - 1]
      if (focusPath === '/') return '/'
      // 选中目录 → 其内；选中文件 → 所在目录。目录判定：expanded 集合或
      // dirCache 命中的都是目录（文件不会进这两个结构）。
      if (expanded.has(focusPath) || dirCache[focusPath] !== undefined) return focusPath
      const idx = focusPath.lastIndexOf('/')
      return idx <= 0 ? '/' : focusPath.slice(0, idx)
    }
    // 2. 激活文件的父目录
    if (activeFilePath !== null) {
      const idx = activeFilePath.lastIndexOf('/')
      return idx <= 0 ? '/' : activeFilePath.slice(0, idx)
    }
    return '/'
  }, [selection, expanded, dirCache, activeFilePath])

  /** 粘贴（VS Code：目标目录下粘贴；复制=cp，剪切=mv）。 */
  const pasteInto = useCallback((destDir: string) => {
    if (clipboard === null) return
    const name = clipboard.path.split('/').pop() ?? ''
    if (name === '') return
    // 目标 = 源自身或源的子孙 → 拒绝（不能粘贴到自己里面）
    if (destDir === clipboard.path || destDir.startsWith(`${clipboard.path}/`)) return
    if (clipboard.cut) {
      const to = destDir === '/' ? `/${name}` : `${destDir}/${name}`
      if (to !== clipboard.path) onMovePath(clipboard.path, to)
      setClipboard(null)
    } else {
      onCopyPath(clipboard.path, destDir)
    }
  }, [clipboard, onMovePath, onCopyPath])

  /** 复制路径/相对路径到剪贴板。 */
  const copyPathText = useCallback((path: string, absolute: boolean) => {
    if (absolute) {
      void getAbsolutePath(path).then((abs) => {
        if (abs !== null) void copyTextToClipboard(abs)
      })
    } else {
      void copyTextToClipboard(path)
    }
  }, [getAbsolutePath])

  // ── 新建行内输入（VS Code 语义：在目标目录下插一个 input 行；window.prompt
  // 在 Electron renderer 被禁用「prompt() is not supported」，不可用）。 ──
  const [creating, setCreating] = useState<{ parentDir: string; kind: 'file' | 'dir'; draft: string; error?: string | null } | null>(null)
  const createInputRef = useRef<HTMLInputElement | null>(null)
  const creatingKey = creating === null ? null : `${creating.parentDir}\0${creating.kind}`
  useEffect(() => {
    if (creatingKey === null || createInputRef.current === null) return
    createInputRef.current.focus()
  }, [creatingKey])
  const startCreate = useCallback((kind: 'file' | 'dir', parentDir: string) => {
    // 确保父目录展开（新建行要显示在其子级首位）
    if (parentDir !== '/' && !expanded.has(parentDir)) {
      onExpandedChange([...expandedPaths, parentDir])
    }
    setRenaming(null)
    setCreating({ parentDir, kind, draft: '', error: null })
  }, [expanded, expandedPaths, onExpandedChange])
  // 外部 tab 条 `btn-add`（`QLOSG`）触发新建：信号 +1 时在根目录插入真实新建输入行。
  const lastCreateSignalRef = useRef(createRequestSignal ?? 0)
  useEffect(() => {
    const sig = createRequestSignal ?? 0
    if (sig === lastCreateSignalRef.current) return
    lastCreateSignalRef.current = sig
    if (!noWorkspace) startCreate('file', '/')
  }, [createRequestSignal, noWorkspace, startCreate])
  const commitCreate = useCallback(async () => {
    if (creating === null) return
    const name = creating.draft.trim()
    const invalid = validateInlineName(name)
    if (invalid !== null) {
      setCreating(prev => prev === null ? null : { ...prev, error: invalid })
      return
    }
    const siblings = siblingNames(creating.parentDir)
    if (siblings !== null && siblings.includes(name)) {
      setCreating(prev => prev === null ? null : { ...prev, error: `已存在同名文件/文件夹「${name}」` })
      return
    }
    try {
      const ok = creating.kind === 'file'
        ? await onCreateFile(creating.parentDir, name)
        : await onCreateFolder(creating.parentDir, name)
      if (ok === false) {
        setCreating(prev => prev === null ? null : { ...prev, error: prev?.error ?? '新建失败，请重试' })
        return
      }
      setCreating(null)
    } catch (err) {
      setCreating(prev => prev === null ? null : { ...prev, error: `${creating.kind === 'file' ? '新建文件' : '新建文件夹'}失败：${err instanceof Error ? err.message : String(err)}` })
    }
  }, [creating, onCreateFile, onCreateFolder, siblingNames])

  /** 进入行内重命名（右键菜单 / F2 共用）：清掉未决新建行，聚焦由 renaming.path effect 处理。 */
  const startRename = useCallback((path: string) => {
    setCreating(null)
    setRenaming({ path, draft: path.split('/').pop() ?? '', error: null })
  }, [])

  /** 三个行内 input 共用的键盘处理：首行 stopPropagation 阻断 Backspace/方向键冒泡到 onTreeKeyDown（P0-1）。 */
  const onInlineInputKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>, onCommit: () => Promise<void>, onCancel: () => void) => {
    e.stopPropagation()
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      void onCommit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      escapeCloseRef.current = true
      onCancel()
    }
  }, [])

  // ── 树内搜索（VS Code filter：tree-header 下方搜索框，匹配名过滤可见节点）。 ──
  const [filterText, setFilterText] = useState('')
  const [showFilter, setShowFilter] = useState(false)
  const filterInputRef = useRef<HTMLInputElement | null>(null)
  useEffect(() => {
    if (showFilter && filterInputRef.current !== null) filterInputRef.current.focus()
  }, [showFilter])
  /** 过滤：空串 = 全显；非空 = 名称含子串（大小写不敏感）的节点 + 其所有祖先。 */
  const filterMatch = useCallback((name: string): boolean => {
    if (filterText === '') return true
    return name.toLowerCase().includes(filterText.toLowerCase())
  }, [filterText])
  /** 收集过滤态下的可见节点（匹配节点 + 其祖先目录全展开）。 */
  const filteredVisible = useCallback((): Set<string> | null => {
    if (filterText === '') return null
    const visible = new Set<string>()
    const walk = (parentPath: string, entries: FsEntry[]): boolean => {
      let anyChildMatch = false
      for (const e of entries) {
        const p = joinPath(parentPath, e.name)
        const selfMatch = filterMatch(e.name)
        let childMatch = false
        if (e.type === 'dir') {
          const children = dirCache[p]
          if (children !== undefined) childMatch = walk(p, children)
        }
        if (selfMatch || childMatch) {
          visible.add(p)
          anyChildMatch = true
        }
      }
      return anyChildMatch
    }
    if (rootEntries !== null) walk('/', rootEntries)
    return visible
  }, [filterText, rootEntries, dirCache, filterMatch])

  /** 可见节点扁平化（键盘导航 ↑↓ 用；按渲染序）。 */
  const flattenVisible = useCallback((): { path: string; isDir: boolean }[] => {
    const out: { path: string; isDir: boolean }[] = []
    const walk = (parentPath: string, entries: FsEntry[]) => {
      for (const e of entries) {
        const p = joinPath(parentPath, e.name)
        out.push({ path: p, isDir: e.type === 'dir' })
        if (e.type === 'dir' && expanded.has(p)) {
          const children = dirCache[p]
          if (children !== undefined) walk(p, children)
        }
      }
    }
    if (rootEntries !== null) walk('/', rootEntries)
    return out
  }, [rootEntries, dirCache, expanded])

  /** 键盘导航（↑↓ 移动 / → 展开或进子 / ← 折叠或回父 / Enter 打开 / F2 重命名 /
   *  Delete 删除 / ⌘C ⌘X ⌘V 复制剪切粘贴——VS Code 树快捷键）。 */
  const onTreeKeyDown = useCallback((e: React.KeyboardEvent) => {
    // 输入框内按键一律交给输入框自身处理（防 Backspace 冒泡删文件、方向键跳树选中、Enter 误打开）。
    const target = e.target as HTMLElement | null
    if (target !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
    // ⌘ 系快捷键（复制/剪切/粘贴）——不依赖可见列表，先处理。
    if (e.metaKey || e.ctrlKey) {
      const key = e.key.toLowerCase()
      if (key === 'c' || key === 'x') {
        if (selection.size > 0) {
          e.preventDefault()
          const focusPath = Array.from(selection)[selection.size - 1]
          if (focusPath !== '/') setClipboard({ path: focusPath, cut: key === 'x' })
        }
        return
      }
      if (key === 'v') {
        if (clipboard !== null) {
          e.preventDefault()
          pasteInto(selectedDirForCreate())
        }
        return
      }
      return
    }
    const visible = flattenVisible()
    if (visible.length === 0) return
    // 焦点 = 多选集合的最后一项；无焦点 → 第一个
    const focusPath = selection.size > 0 ? Array.from(selection)[selection.size - 1] : visible[0].path
    const idx = visible.findIndex(v => v.path === focusPath)
    const cur = idx >= 0 ? visible[idx] : visible[0]
    const curIdx = idx >= 0 ? idx : 0
    const moveFocus = (next: string) => {
      setSelection(new Set([next]))
      anchorRef.current = next
      treeBodyRef.current?.querySelector(`[data-tree-path="${CSS.escape(next)}"]`)?.scrollIntoView({ block: 'nearest' })
    }
    switch (e.key) {
      case 'ArrowDown': {
        e.preventDefault()
        const next = visible[Math.min(curIdx + 1, visible.length - 1)]
        moveFocus(next.path)
        break
      }
      case 'ArrowUp': {
        e.preventDefault()
        const next = visible[Math.max(curIdx - 1, 0)]
        moveFocus(next.path)
        break
      }
      case 'ArrowRight': {
        e.preventDefault()
        if (cur.isDir && !expanded.has(cur.path)) {
          toggle(cur.path)
        } else if (cur.isDir) {
          // 已展开 → 进第一个子
          const next = visible[curIdx + 1]
          if (next !== undefined && next.path.startsWith(`${cur.path}/`)) moveFocus(next.path)
        }
        break
      }
      case 'ArrowLeft': {
        e.preventDefault()
        if (cur.isDir && expanded.has(cur.path)) {
          toggle(cur.path)
        } else {
          // 回父目录
          const parent = cur.path.slice(0, cur.path.lastIndexOf('/'))
          if (parent !== '' && parent !== cur.path) moveFocus(parent === '' ? '/' : parent)
        }
        break
      }
      case 'Enter': {
        e.preventDefault()
        if (cur.isDir) toggle(cur.path)
        else onOpenFile(cur.path, { preview: false, pin: true })
        break
      }
      case 'F2': {
        e.preventDefault()
        startRename(cur.path)
        break
      }
      case 'Delete':
      case 'Backspace': {
        e.preventDefault()
        onDeletePath(cur.path, cur.isDir)
        break
      }
    }
  }, [flattenVisible, selection, expanded, toggle, onOpenFile, onDeletePath, clipboard, pasteInto, selectedDirForCreate, startRename])

  /** 多选点击（⌘ 切换 / ⇧ 范围 / 普通单选）。 */
  const onNodeClick = useCallback((e: React.MouseEvent, path: string, isDir: boolean) => {
    if (e.metaKey || e.ctrlKey) {
      // ⌘Click 切换选中
      setSelection(prev => {
        const next = new Set(prev)
        if (next.has(path)) next.delete(path)
        else next.add(path)
        return next
      })
      anchorRef.current = path
      return
    }
    if (e.shiftKey && anchorRef.current !== null) {
      // ⇧Click 范围选（按可见序）
      const visible = flattenVisible()
      const a = visible.findIndex(v => v.path === anchorRef.current)
      const b = visible.findIndex(v => v.path === path)
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a]
        setSelection(new Set(visible.slice(lo, hi + 1).map(v => v.path)))
        return
      }
    }
    // 普通单击：单选 + 行为（目录 toggle / 文件预览）
    setSelection(new Set([path]))
    anchorRef.current = path
    if (isDir) {
      toggle(path)
    } else {
      onOpenFile(path, { preview: true })
    }
  }, [flattenVisible, toggle, onOpenFile])

  /** 拖拽移动（拖到目录上 = 移入；拖到文件上 = 移到文件所在目录）。 */
  const onNodeDrop = useCallback((e: React.DragEvent, targetPath: string, targetIsDir: boolean) => {
    e.preventDefault()
    setDropTarget(null)
    if (dragPath === null || dragPath === targetPath) return
    // 不能拖到自己的子孙里
    if (targetPath.startsWith(`${dragPath}/`)) return
    const destDir = targetIsDir ? targetPath : targetPath.slice(0, targetPath.lastIndexOf('/'))
    const name = dragPath.split('/').pop() ?? ''
    const destPath = (destDir === '' || destDir === '/') ? `/${name}` : `${destDir}/${name}`
    if (destPath === dragPath) return
    onMovePath(dragPath, destPath)
    setDragPath(null)
  }, [dragPath, onMovePath])

  /** 过滤态匹配项计数：统计名称自身命中过滤串的节点（不含仅作为祖先被保留显示的目录）。 */
  const filterMatchCount = useMemo(() => {
    if (filterText === '') return 0
    let count = 0
    const walkFrom = (parentPath: string, entries: FsEntry[]): void => {
      for (const e of entries) {
        if (filterMatch(e.name)) count++
        const childPath = joinPath(parentPath, e.name)
        if (e.type === 'dir' && dirCache[childPath] !== undefined) {
          walkFrom(childPath, dirCache[childPath]!)
        }
      }
    }
    if (rootEntries !== null) walkFrom('/', rootEntries)
    return count
  }, [filterText, rootEntries, dirCache, filterMatch])

  /** `zU705` 行内新建/重命名共用行：h26 · `$accent-tint` · accent inner 描边 · 图标 12 · JetBrains Mono 12 · `⏎ 确认`。 */
  const renderInlineInputRow = (opts: {
    kind: 'create' | 'rename'
    isDirIcon: boolean
    iconName: string
    draft: string
    placeholder: string
    paddingLeft: number
    error?: string | null | undefined
    inputRef: { current: HTMLInputElement | null }
    onChange: (next: string) => void
    onCommit: () => Promise<void>
    onCancel: () => void
  }) => (
    <Fragment>
      <div
        className={css.renameRow}
        style={{ paddingLeft: opts.paddingLeft }}
        data-inline-input-row={opts.kind}
        data-inline-invalid={opts.error ? 'true' : undefined}
      >
        {opts.isDirIcon
          ? <Folder size={12} strokeWidth={1.8} className={css.dirIcon} data-tone="folder-icon" />
          : <FileTypeIcon name={opts.iconName || 'file.ts'} size={12} />}
        <input
          ref={opts.inputRef}
          className={css.renameInput}
          placeholder={opts.placeholder}
          value={opts.draft}
          onChange={(e) => opts.onChange(e.target.value)}
          onBlur={() => {
            if (escapeCloseRef.current) {
              escapeCloseRef.current = false
              return
            }
            void opts.onCommit()
          }}
          onKeyDown={(e) => onInlineInputKeyDown(e, opts.onCommit, opts.onCancel)}
          onClick={(e) => e.stopPropagation()}
        />
        <span className={css.renameHint}>⏎ 确认</span>
      </div>
      {opts.error != null && opts.error !== '' && (
        <div className={css.inlineError} role="alert" data-inline-error={opts.kind}>{opts.error}</div>
      )}
    </Fragment>
  )

  const filtered = filteredVisible()
  const renderNode = (path: string, entry: FsEntry, depth: number) => {
    // 过滤态：不在 filtered 集合内的节点不渲染
    if (filtered !== null && !filtered.has(path)) return null
    const isDir = entry.type === 'dir'
    // 过滤态强制展开（匹配项的祖先链全显）
    const isExpanded = filtered !== null ? true : expanded.has(path)
    const isSelected = activeFilePath === path || selection.has(path)
    const children = isDir ? dirCache[path] : undefined
    const isLoading = loading.has(path)
    const isRenaming = renaming?.path === path
    const isDropTarget = dropTarget === path
    const gitBadge = gitBadgeForTreePath(gitSummary, path)
    return (
      <div key={path}>
        {isRenaming ? (
          renderInlineInputRow({
            kind: 'rename',
            isDirIcon: isDir,
            iconName: renaming.draft.trim(),
            draft: renaming.draft,
            placeholder: '新名称',
            // 树行缩进基准 10（不是 6）：稿面行 `padding: [0, 8, 0, 6]` 之后第一个子节点是
            // 占位 `indent` 空框，图标与它之间还要再吃一个 `gap: 4` ⇒ 基准 6 + 4 = 10。
            // 算式：depth0 目录名 10+11+4+11+4 = 40 / depth1 54 / depth0 文件 10+11+4 = 25 /
            // depth1 39 / depth2 10+28+11+4 = 53（全部与稿面坐标表一致）。
            paddingLeft: 10 + depth * 14,
            error: renaming.error,
            inputRef: renameInputRef,
            onChange: (draft) => setRenaming(prev => prev === null ? null : { ...prev, draft, error: null }),
            onCommit: commitRename,
            onCancel: () => setRenaming(null),
          })
        ) : (
          <button
            type="button"
            className={`${css.node}${isSelected ? ` ${css.nodeSelected}` : ''}${isDropTarget ? ` ${css.nodeDropTarget}` : ''}`}
            style={{ paddingLeft: 10 + depth * 14 }}
            data-tree-path={path}
            draggable
            onDragStart={(e) => {
              setDragPath(path)
              e.dataTransfer.effectAllowed = 'move'
              e.dataTransfer.setData('text/plain', path)
            }}
            onDragEnd={() => { setDragPath(null); setDropTarget(null) }}
            onDragOver={(e) => {
              if (dragPath !== null && dragPath !== path && !path.startsWith(`${dragPath}/`)) {
                e.preventDefault()
                e.dataTransfer.dropEffect = 'move'
                setDropTarget(path)
              }
            }}
            onDragLeave={() => { if (dropTarget === path) setDropTarget(null) }}
            onDrop={(e) => onNodeDrop(e, path, isDir)}
            onClick={(e) => onNodeClick(e, path, isDir)}
            onDoubleClick={() => {
              if (!isDir) {
                // 文件双击 → 固定 tab（取消预览态）
                onOpenFile(path, { preview: false, pin: true })
              }
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              e.stopPropagation()
              // VS Code 语义：右键未选中的节点 → 先把它单选（菜单作用于
              // 所见节点；也修「右键后新建落在别处」的体感错位）。
              if (!selection.has(path)) {
                setSelection(new Set([path]))
                anchorRef.current = path
              }
              setContextMenu({ x: e.clientX, y: e.clientY, path, isDir })
            }}
            title={entry.name}
          >
            {isDir && (
              <span className={css.caret}>
                {isExpanded ? <ChevronDown size={11} strokeWidth={1.8} /> : <ChevronRight size={11} strokeWidth={1.8} />}
              </span>
            )}
            {isDir
              ? (isExpanded
                ? <FolderOpen size={11} strokeWidth={1.8} className={css.dirIcon} data-tone="folder-icon" />
                : <Folder size={11} strokeWidth={1.8} className={css.dirIcon} data-tone="folder-icon" />)
              : <FileTypeIcon name={entry.name} size={11} />}
            <span className={`${css.name}${isSelected ? ` ${css.nameSelected}` : ''}`}>{entry.name}</span>
            {gitBadge !== null && !isDir && (
              <span className={`${css.gitStatusBadge} ${gitBadge === 'A' ? css.gitStatusAdded : css.gitStatusModified}`}>{gitBadge}</span>
            )}
            {isLoading && <span className={css.loading}>…</span>}
          </button>
        )}
        {isDir && isExpanded && children !== undefined && (
          <div>
            {/* 新建行（在本目录下创建时插入子级首位） */}
            {creating !== null && creating.parentDir === path && renderInlineInputRow({
              kind: 'create',
              isDirIcon: creating.kind === 'dir',
              iconName: creating.draft.trim(),
              draft: creating.draft,
              placeholder: creating.kind === 'dir' ? '文件夹名' : '文件名',
              paddingLeft: 10 + (depth + 1) * 14,
              error: creating.error,
              inputRef: createInputRef,
              onChange: (draft) => setCreating(prev => prev === null ? null : { ...prev, draft, error: null }),
              onCommit: commitCreate,
              onCancel: () => setCreating(null),
            })}
            {children.map(child => renderNode(joinPath(path, child.name), child, depth + 1))}
            {children.length === 0 && creating?.parentDir !== path && <div className={css.emptyDir}>空目录</div>}
          </div>
        )}
        {isDir && isExpanded && children === undefined && !isLoading && (
          <button type="button" className={css.emptyDir} style={{ cursor: 'pointer', background: 'none', border: 'none', width: '100%', textAlign: 'left' }} onClick={() => loadDir(path)} title="点击重试">加载失败（点击重试）</button>
        )}
      </div>
    )
  }

  return (
    <div className={css.explorer} ref={explorerRootRef}>
      {/* R8xnk 头：h36、bottom 1px、pad[0,12]、gap 8；git / refresh / search / ellipsis / 收起 五个 26×26（收起恒在头内末位）。 */}
      <div className={css.explorerTitlebar} data-explorer-header="" ref={explorerHeaderRef}>
        <span className={css.titlebarTitle}>资源管理器</span>
        <div className={css.titlebarSpacer} />
        <div className={css.titlebarActions} data-explorer-actions="">
          <button
            type="button"
            className={css.tb}
            title="源代码管理（变更列表）"
            aria-label="源代码管理"
            onClick={() => { if (onOpenSourceControl) onOpenSourceControl(); else setMoreMenuOpen(v => !v) }}
          >
            <GitBranch size={14} strokeWidth={1.8} className={css.tbIconToggle} />
            {(gitSummary?.changeCount ?? 0) > 0 && <span className={css.gitBadgeDot} />}
          </button>
          <button
            type="button"
            className={css.tb}
            title="刷新"
            aria-label="刷新资源管理器"
            /* 稿面 `oNhQ0` 五个头钮**都没有 opacity / disabled 视觉态**：无根态下功能仍不可用，
               但用 `aria-disabled` + onClick no-op 代替 `disabled` 属性 —— 否则 `.tb:disabled`
               的 `opacity: 0.35` 会把钮置灰，稿面没有这个态。 */
            aria-disabled={noWorkspace}
            onClick={() => { if (noWorkspace) return; loadRoot(); loadGitSummary() }}
          >
            <RefreshCw size={14} strokeWidth={1.8} className={css.tbIcon} />
          </button>
          <button
            type="button"
            className={`${css.tb}${showFilter ? ` ${css.tbActive}` : ''}`}
            title="搜索文件"
            aria-label="搜索文件"
            aria-disabled={noWorkspace}
            onClick={() => { if (noWorkspace) return; setShowFilter(v => !v); if (showFilter) setFilterText('') }}
          >
            <Search size={14} strokeWidth={1.8} className={css.tbIcon} />
          </button>
          <button
            type="button"
            className={`${css.tb}${moreMenuOpen ? ` ${css.tbActive}` : ''}`}
            title="更多操作"
            aria-label="更多操作"
            onClick={(e) => {
              const btnRect = e.currentTarget.getBoundingClientRect()
              const explorerRight = explorerRootRef.current?.getBoundingClientRect().right ?? btnRect.right
              const headerBottom = explorerHeaderRef.current?.getBoundingClientRect().bottom ?? btnRect.bottom
              moreMenuPosRef.current = computeExplorerMoreMenuPosition(explorerRight, headerBottom, window.innerWidth)
              setMoreMenuOpen(v => !v)
            }}
          >
            <Ellipsis size={14} strokeWidth={1.8} className={css.tbIcon} />
          </button>
          {/* w3WL0：收起钮在资源管理器头内最后一位（26×26 透明底，panel-right-close 14 `$label-secondary`）。 */}
          <button
            type="button"
            className={css.tb}
            title="收起资源管理器"
            aria-label="收起资源管理器"
            data-explorer-collapse=""
            onClick={() => { setMoreMenuOpen(false); onToggleCollapsed() }}
          >
            <PanelRightClose size={14} strokeWidth={1.8} className={css.tbIconToggle} />
          </button>
        </div>
      </div>
      {/* 头部「更多」菜单 `qNfz7`：独立 220 宽样式（不与 cmvPu 共用 .contextMenu），createPortal 到 body 防 transform 包含块偏移。
          快捷键文案照稿面画 mac 符号（与 tab 溢出菜单一致）；「复制相对路径」对当前活动文件（方案 A），无活动文件时 disabled + title；
          「在终端中显示」因 TerminalPanel 仅支持项目根 cwd、无按目录揭示能力且本轮不改 TerminalPanel，如实 disabled + title。
          稿面外既有项「折叠全部」按纪律保留在 sep 2 之后、「收起资源管理器」之前（同属视图操作）。 */}
      {moreMenuOpen && createPortal(
        <div
          className={css.moreMenu}
          data-explorer-more-menu=""
          style={{ left: moreMenuPosRef.current.x, top: moreMenuPosRef.current.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button type="button" className={css.moreMenuItem} onClick={() => { startCreate('file', selectedDirForCreate()); setMoreMenuOpen(false) }}><span className={css.moreMenuLabel}>新建文件</span><span className={css.moreMenuShortcut}>⇧⌘N</span></button>
          <button type="button" className={css.moreMenuItem} onClick={() => { startCreate('dir', selectedDirForCreate()); setMoreMenuOpen(false) }}><span className={css.moreMenuLabel}>新建文件夹</span><span className={css.moreMenuShortcut}>⇧⌘O</span></button>
          <div className={css.moreMenuDivider} role="separator" />
          <button
            type="button"
            className={css.moreMenuItem}
            disabled
            title="暂不可用：缺少按目标目录打开终端的能力（当前终端仅支持项目根目录启动）"
          >
            <span className={css.moreMenuLabel}>在终端中显示</span>
          </button>
          <button
            type="button"
            className={css.moreMenuItem}
            disabled={activeFilePath === null}
            title={activeFilePath === null ? '当前没有活动文件，无法复制相对路径' : '复制当前活动文件的相对路径'}
            onClick={() => { if (activeFilePath !== null) copyPathText(activeFilePath, false); setMoreMenuOpen(false) }}
          >
            <span className={css.moreMenuLabel}>复制相对路径</span>
          </button>
          <div className={css.moreMenuDivider} role="separator" />
          <button type="button" className={css.moreMenuItem} onClick={() => { collapseAll(); setMoreMenuOpen(false) }}><span className={css.moreMenuLabel}>折叠全部</span></button>
          <button type="button" className={css.moreMenuItem} onClick={() => { setMoreMenuOpen(false); onToggleCollapsed() }}><span className={css.moreMenuLabel}>收起资源管理器</span><span className={css.moreMenuShortcut}>⌘B</span></button>
        </div>,
        document.body,
      )}
      {/* 树过滤条 `W1UU5S`：h30 · `$bg-deep` · bottom 1px `$glass-border` · sliders-horizontal 11 `$brand-accent` · JetBrains Mono 11.5 · 「N 项匹配」。 */}
      {showFilter && (
        <div className={css.filterRow} data-explorer-filter="">
          <SlidersHorizontal size={11} strokeWidth={1.8} className={css.filterIcon} aria-hidden="true" />
          <input
            ref={filterInputRef}
            className={css.filterInput}
            placeholder="过滤文件名…"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Escape') {
                e.preventDefault()
                setFilterText('')
                setShowFilter(false)
              }
            }}
          />
          {filterText !== '' && <span className={css.filterCount} data-filter-match-count="">{filterMatchCount} 项匹配</span>}
        </div>
      )}
      {/* QdSbb — tree-body。 */}
      <div
        className={css.treeBody}
        ref={treeBodyRef}
        tabIndex={0}
        onKeyDown={onTreeKeyDown}
        data-tree-body=""
        style={noWorkspace ? { padding: 0 } : undefined}
        onContextMenu={(e) => {
          // 空白区右键（未命中任何节点——节点自身 stopPropagation）：
          // VS Code 根菜单（新建/粘贴/刷新/折叠全部）；未打开文件夹空态不弹新建菜单。
          if (noWorkspace) return
          e.preventDefault()
          setContextMenu({ x: e.clientX, y: e.clientY, path: '/', isDir: true, blank: true })
        }}
      >
        {noWorkspace && (
          <div className={css.emptyFolderState} data-explorer-empty-folder="true">
            <div className={css.emptyFolderHead}>
              <Folder size={13} strokeWidth={1.8} />
              <span className={css.emptyFolderTitle}>未打开文件夹</span>
            </div>
            <div className={css.emptyFolderDesc}>打开后在这里浏览项目文件。</div>
            <button
              type="button"
              className={css.emptyFolderLink}
              disabled={onOpenFolder === undefined}
              data-explorer-open-folder-link="true"
              onClick={(e) => { e.stopPropagation(); onOpenFolder?.() }}
            >
              打开文件夹…
            </button>
          </div>
        )}
        {!noWorkspace && rootError !== null && (
          <button type="button" className={css.error} style={{ cursor: 'pointer', background: 'none', border: 'none', width: '100%', textAlign: 'left' }} onClick={loadRoot} title="点击重试">{rootError}（点击重试）</button>
        )}
        {!noWorkspace && rootEntries === null && rootError === null && <div className={css.emptyDir}>加载中…</div>}
        {/* 根目录新建行（在根下创建时插入首位） */}
        {creating !== null && creating.parentDir === '/' && renderInlineInputRow({
          kind: 'create',
          isDirIcon: creating.kind === 'dir',
          iconName: creating.draft.trim(),
          draft: creating.draft,
          placeholder: creating.kind === 'dir' ? '文件夹名' : '文件名',
          paddingLeft: 10,
          error: creating.error,
          inputRef: createInputRef,
          onChange: (draft) => setCreating(prev => prev === null ? null : { ...prev, draft, error: null }),
          onCommit: commitCreate,
          onCancel: () => setCreating(null),
        })}
        {!noWorkspace && rootEntries?.map(entry => renderNode(joinPath('/', entry.name), entry, 0))}
      </div>
      {/* 右键菜单 `cmvPu`（$menu-bg 不透明底，fixed + portal 到 body；边缘翻转）。 */}
      {contextMenu !== null && (
        <ContextMenuView state={contextMenu} onClose={() => setContextMenu(null)}>
          {contextMenu.blank === true ? (
            <>
              <button type="button" className={css.contextMenuItem} onClick={() => { startCreate('file', '/'); setContextMenu(null) }}><span className={css.contextMenuLabel}>新建文件</span></button>
              <button type="button" className={css.contextMenuItem} onClick={() => { startCreate('dir', '/'); setContextMenu(null) }}><span className={css.contextMenuLabel}>新建文件夹</span></button>
              <div className={css.contextMenuDivider} />
              {clipboard !== null && (
                <>
                  <button type="button" className={css.contextMenuItem} onClick={() => { pasteInto('/'); setContextMenu(null) }}><span className={css.contextMenuLabel}>粘贴</span></button>
                  <div className={css.contextMenuDivider} />
                </>
              )}
              <button type="button" className={css.contextMenuItem} onClick={() => { loadRoot(); setContextMenu(null) }}><span className={css.contextMenuLabel}>刷新</span></button>
              <button type="button" className={css.contextMenuItem} onClick={() => { collapseAll(); setContextMenu(null) }}><span className={css.contextMenuLabel}>折叠全部</span></button>
            </>
          ) : contextMenu.isDir ? (
            /* 目录右键：稿面 `cmvPu` 画的是**文件**菜单，目录菜单没有稿面帧；这里只把与稿面
               共有的那段子序列对齐（复制路径/相对路径 → 引用到上下文 → 在文件管理器中显示 →
               SEP → 重命名 → 删除 紧邻），稿面外的新增项（新建/复制/剪切/粘贴/刷新）保持成组、
               排在稿面序列之后。 */
            <>
              <button type="button" className={css.contextMenuItem} onClick={() => { startCreate('file', contextMenu.path); setContextMenu(null) }}><span className={css.contextMenuLabel}>新建文件</span></button>
              <button type="button" className={css.contextMenuItem} onClick={() => { startCreate('dir', contextMenu.path); setContextMenu(null) }}><span className={css.contextMenuLabel}>新建文件夹</span></button>
              <div className={css.contextMenuDivider} />
              <button type="button" className={css.contextMenuItem} onClick={() => { setClipboard({ path: contextMenu.path, cut: false }); setContextMenu(null) }}><span className={css.contextMenuLabel}>复制</span></button>
              <button type="button" className={css.contextMenuItem} onClick={() => { setClipboard({ path: contextMenu.path, cut: true }); setContextMenu(null) }}><span className={css.contextMenuLabel}>剪切</span></button>
              {clipboard !== null && (
                <button type="button" className={css.contextMenuItem} onClick={() => { pasteInto(contextMenu.path); setContextMenu(null) }}><span className={css.contextMenuLabel}>粘贴</span></button>
              )}
              <div className={css.contextMenuDivider} />
              <button type="button" className={css.contextMenuItem} onClick={() => { copyPathText(contextMenu.path, true); setContextMenu(null) }}><span className={css.contextMenuLabel}>复制路径</span></button>
              <button type="button" className={css.contextMenuItem} onClick={() => { copyPathText(contextMenu.path, false); setContextMenu(null) }}><span className={css.contextMenuLabel}>复制相对路径</span></button>
              <button type="button" className={`${css.contextMenuItem} ${css.contextMenuAccent}`} onClick={() => { onAddToChat(contextMenu.path); setContextMenu(null) }}><span className={css.contextMenuLabel}><MessageSquarePlus size={12} width={12} height={12} style={{ flex: 'none' }} />引用到上下文</span></button>
              <button type="button" className={css.contextMenuItem} onClick={() => { revealInFinder(contextMenu.path); setContextMenu(null) }}><span className={css.contextMenuLabel}>在文件管理器中显示</span></button>
              <div className={css.contextMenuDivider} />
              <button type="button" className={css.contextMenuItem} onClick={() => { startRename(contextMenu.path); setContextMenu(null) }}><span className={css.contextMenuLabel}>重命名</span></button>
              <button type="button" className={`${css.contextMenuItem} ${css.contextMenuDanger}`} onClick={() => { onDeletePath(contextMenu.path, true); setContextMenu(null) }}><span className={css.contextMenuLabel}>删除</span></button>
              <div className={css.contextMenuDivider} />
              {/* 超出稿面的既有项（按纪律保留）挪到稿面序列之后 */}
              <button type="button" className={css.contextMenuItem} onClick={() => { loadDir(contextMenu.path); setContextMenu(null) }}><span className={css.contextMenuLabel}>刷新</span></button>
            </>
          ) : (
            /* 文件右键 = 稿面 `cmvPu` 原序 9 项：
               头 → 在编辑器中打开 → 在右侧打开 → 复制路径 → 复制相对路径 → 引用到上下文 →
               在文件管理器中显示 → SEP → 重命名 → 删除。
               超出稿面的既有项（固定打开 / 新建文件 / 新建文件夹 / 复制 / 剪切 / 选择以进行比较）
               按「实现超出稿面不是 bug」保留，但挪到稿面序列**之后**，不再插在中间或把
               重命名/删除 推走。 */
            <>
              <button type="button" className={css.contextMenuItem} onClick={() => { onOpenFile(contextMenu.path); setContextMenu(null) }}><span className={css.contextMenuLabel}>在编辑器中打开</span><span className={css.contextMenuShortcut}>Enter</span></button>
              {onOpenInRight !== undefined && (
                <button type="button" className={css.contextMenuItem} onClick={() => { onOpenInRight(contextMenu.path); setContextMenu(null) }}><span className={css.contextMenuLabel}>在右侧打开</span></button>
              )}
              <button type="button" className={css.contextMenuItem} onClick={() => { copyPathText(contextMenu.path, true); setContextMenu(null) }}><span className={css.contextMenuLabel}>复制路径</span></button>
              <button type="button" className={css.contextMenuItem} onClick={() => { copyPathText(contextMenu.path, false); setContextMenu(null) }}><span className={css.contextMenuLabel}>复制相对路径</span></button>
              <button type="button" className={`${css.contextMenuItem} ${css.contextMenuAccent}`} onClick={() => { onAddToChat(contextMenu.path); setContextMenu(null) }}><span className={css.contextMenuLabel}><MessageSquarePlus size={12} width={12} height={12} style={{ flex: 'none' }} />引用到上下文</span></button>
              <button type="button" className={css.contextMenuItem} onClick={() => { revealInFinder(contextMenu.path); setContextMenu(null) }}><span className={css.contextMenuLabel}>在文件管理器中显示</span></button>
              <div className={css.contextMenuDivider} />
              <button type="button" className={css.contextMenuItem} onClick={() => { startRename(contextMenu.path); setContextMenu(null) }}><span className={css.contextMenuLabel}>重命名</span></button>
              <button type="button" className={`${css.contextMenuItem} ${css.contextMenuDanger}`} onClick={() => { onDeletePath(contextMenu.path, false); setContextMenu(null) }}><span className={css.contextMenuLabel}>删除</span></button>
              <div className={css.contextMenuDivider} />
              {/* 超出稿面的既有项按「实现超出稿面不是 bug」保留，排在稿面 9 项之后 */}
              <button type="button" className={css.contextMenuItem} onClick={() => { onOpenFile(contextMenu.path, { preview: false, pin: true }); setContextMenu(null) }}><span className={css.contextMenuLabel}>固定打开</span></button>
              <button type="button" className={css.contextMenuItem} onClick={() => { const dir = contextMenu.path.slice(0, contextMenu.path.lastIndexOf('/')) || '/'; startCreate('file', dir); setContextMenu(null) }}><span className={css.contextMenuLabel}>新建文件</span></button>
              <button type="button" className={css.contextMenuItem} onClick={() => { const dir = contextMenu.path.slice(0, contextMenu.path.lastIndexOf('/')) || '/'; startCreate('dir', dir); setContextMenu(null) }}><span className={css.contextMenuLabel}>新建文件夹</span></button>
              <button type="button" className={css.contextMenuItem} onClick={() => { setClipboard({ path: contextMenu.path, cut: false }); setContextMenu(null) }}><span className={css.contextMenuLabel}>复制</span></button>
              <button type="button" className={css.contextMenuItem} onClick={() => { setClipboard({ path: contextMenu.path, cut: true }); setContextMenu(null) }}><span className={css.contextMenuLabel}>剪切</span></button>
              <button type="button" className={css.contextMenuItem} onClick={() => { setCompareSource(contextMenu.path); setContextMenu(null) }}><span className={css.contextMenuLabel}>选择以进行比较</span></button>
              {compareSource !== null && compareSource !== contextMenu.path && onCompare !== undefined && (
                <button type="button" className={css.contextMenuItem} onClick={() => { onCompare(compareSource, contextMenu.path); setCompareSource(null); setContextMenu(null) }}><span className={css.contextMenuLabel}>与已选项目比较</span></button>
              )}
            </>
          )}
        </ContextMenuView>
      )}
    </div>
  )
}

/** 右键菜单容器（边缘翻转：靠近右/下边缘时向左/上开，VS Code 语义）。
 *  挂载后测实际宽高再定位（避免首次渲染飞屏）。
 *
 *  关键：必须 createPortal 到 document.body。dsh 布局叶子（.lw7wFG_leaf）带
 *  `will-change: transform`，会创建合成层 containing block——菜单若留在
 *  组件树内，`position: fixed` 相对该叶子而非视口定位，直接飞出屏幕右侧
 *  （实机 x=2023 vs 视口 1596；inlineStyle left 1327 被叶子的 696 偏移推走）。 */
function ContextMenuView({ state, onClose, children }: { state: ContextMenuState; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  useEffect(() => {
    const el = ref.current
    if (el === null) return
    const rect = el.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    // 右边缘溢出 → 向左开；下边缘溢出 → 向上开；钳制在视口内（8px 边距）。
    let left = state.x
    let top = state.y
    if (left + rect.width > vw - 8) left = Math.max(8, state.x - rect.width)
    if (top + rect.height > vh - 8) top = Math.max(8, state.y - rect.height)
    setPos({ left, top })
  }, [state])
  return createPortal(
    <div
      ref={ref}
      className={css.contextMenu}
      style={pos !== null ? { left: pos.left, top: pos.top } : { left: state.x, top: state.y, visibility: 'hidden' }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {/* `RP6iG` 标题头：节点（文件/目录）右键显示其名称；空白区与「更多」菜单不显示 */}
      {state.blank !== true && (
        <div className={css.contextMenuHeader} data-explorer-menu-header="">{state.path.split('/').filter(Boolean).pop() ?? state.path}</div>
      )}
      {children}
    </div>,
    document.body,
  )
}
