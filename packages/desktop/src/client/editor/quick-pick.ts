/**
 * S21 · 快速打开（⌘P）与命令面板（⇧⌘P）纯逻辑层（稿面 `SfhTW` / `hJ8wD`）。
 *
 * 用户裁决（2026-12-31，已拍板，不要回退）：
 * - **一个浮层**：`⌘P` 打开时输入框为空，`⇧⌘P` 打开时输入框预置 `>`（可自行删/加前缀）；
 * - **按前缀切模式（不混排）**：无前缀 → 只列文件；`>` → 只列命令；`:` → 跳到指定行；
 * - 命令项清单：`编辑器：切换左右分栏`（⌘\，复用既有 `toggleSplitEditor`）+
 *   `Git：打开变更图谱`（S12 落地后放出，点击进入变更图谱视图）+
 *   `AI：将当前文件引用到上下文`（⇧⌘L）；
 * - 浮层定位：相对 826 工作区居中（x = (826 − 520) / 2 = 153）、y = 52、宽 520、r0、
 *   `$menu-bg` 底（light #FFFFFF / dark #1B1B27）、1px `$glass-border-active`、
 *   阴影 `0 12px 32px #00000080`。
 *
 * 数据源（工程口径，2026-12-31）：
 * - 文件列表走**客户端 BFS**（复用 `corumFs/list`；`corumFs/search` 是按内容匹配且拒绝空查询，不可用）；
 * - 排除规则照 `packages/desktop/src/host/corum-search.ts`：`.git` / `node_modules` / `dist` / `build` / `lib`
 *   + 所有 `.` 开头的目录与文件；
 * - 上限保护照 `corum-search.ts`：最多 20000 个文件 / 15 秒墙钟预算；
 * - `corumFs/list` 对 symlink 到目录的条目返回 `'file'`（`Dirent.isDirectory()`），故 BFS 不会递归进
 *   symlink 目录（防环）；symlink 文件会被收进列表（可接受）。
 *
 * 本模块只做纯逻辑（无 React / 无 DOM / 无 RPC 直连），运行时数据经注入面传入，便于单测。
 */

/** 浮层几何（稿面 `hJ8wD`：`Q7W2Hd` 826 工作区内的绝对定位）。 */
export const QUICK_PICK_WORKSPACE_WIDTH = 826
export const QUICK_PICK_WIDTH = 520
/** 相对 826 工作区水平居中：`(826 − 520) / 2 = 153`。 */
export const QUICK_PICK_X = (QUICK_PICK_WORKSPACE_WIDTH - QUICK_PICK_WIDTH) / 2
/** 距工作区顶 52px（距 tab 条底 36 的 16px；会盖住面包屑 y=36…60 的底部 8px —— 稿面如此）。 */
export const QUICK_PICK_Y = 52

/** 一次扫描的文件数上限（照 `corum-search.ts` `SEARCH_MAX_SCAN_FILES`）。 */
export const QUICK_PICK_MAX_SCAN_FILES = 20_000
/** 一次扫描的目录数上限（防极端深目录树耗尽 RPC；照 `ts-extra-libs.ts` `EXTRA_LIB_MAX_DIRS` 先例）。 */
export const QUICK_PICK_MAX_DIRS = 20_000
/** 一次扫描的墙钟预算（照 `corum-search.ts` `SEARCH_TIME_BUDGET_MS`）。 */
export const QUICK_PICK_TIME_BUDGET_MS = 15_000
/** 列表渲染条数上限（防超长列表把 DOM 撑爆；列表可滚动）。 */
export const QUICK_PICK_MAX_ROWS = 200

/** 与 `corum-search.ts` 一致的忽略目录名（点开头目录/文件由 `startsWith('.')` 覆盖，含 `.git`）。 */
export const QUICK_PICK_IGNORED_DIR_NAMES: ReadonlySet<string> = new Set(['node_modules', 'dist', 'build', 'lib'])

/** 目录项是否忽略（`node_modules` / `dist` / `build` / `lib` / 所有点开头目录）。 */
export function isIgnoredQuickPickDirName(name: string): boolean {
  return name.startsWith('.') || QUICK_PICK_IGNORED_DIR_NAMES.has(name)
}

/** 文件项是否忽略（所有点开头文件）。 */
export function isIgnoredQuickPickFileName(name: string): boolean {
  return name.startsWith('.')
}

/** 浮层模式：无前缀文件、`>` 命令、`:` 跳行。 */
export type QuickPickMode = 'files' | 'commands' | 'line'

/** 按当前输入解析模式与匹配词（`>` / `:` 前缀会从匹配词中去掉）。 */
export function resolveQuickPickQuery(raw: string): { mode: QuickPickMode; term: string } {
  if (raw.startsWith('>')) return { mode: 'commands', term: raw.slice(1).trim() }
  if (raw.startsWith(':')) return { mode: 'line', term: raw.slice(1).trim() }
  return { mode: 'files', term: raw.trim() }
}

/** `:` 模式的行号解析（仅接受正整数；非法返回 null）。 */
export function parseQuickPickLine(term: string): number | null {
  const trimmed = term.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const line = Number(trimmed)
  return Number.isInteger(line) && line >= 1 ? line : null
}

/** 目录项形状（`corumFs/list` 产出的最小面）。 */
export interface QuickPickListDirEntry {
  name: string
  type: 'dir' | 'file'
}

/** 列目录注入面（与 `corumFs/list` 同形；失败/未接入返回 null 或 `{ ok: false }`）。 */
export type QuickPickListDir = (path: string) => Promise<{
  ok: boolean
  error?: { message?: string }
  value?: { entries: QuickPickListDirEntry[] }
}>

export interface QuickPickScanResult {
  /** 工作区相对路径（统一以 `/` 开头，`/` 为工作区根）。 */
  files: string[]
  /** 是否触达文件数 / 墙钟上限被截断。 */
  truncated: boolean
  /** 扫描过的目录数（测试/诊断用）。 */
  scannedDirs: number
}

/** 归一化工作区相对路径为以 `/` 开头、无重复斜杠的形态。 */
function normalizeRelPath(path: string): string {
  const slashed = path.replace(/\\/g, '/')
  return `/${slashed.replace(/^\/+/, '')}`
}

/**
 * 客户端 BFS 遍历工作区文件（复用 `corumFs/list`）。
 * 排除规则：`node_modules` / `dist` / `build` / `lib` / 所有点开头的目录与文件。
 * 上限：最多 `maxFiles` 个文件 / `timeBudgetMs` 墙钟预算（触达即停止并标 `truncated: true`）。
 */
export async function scanQuickPickFiles(
  listDir: QuickPickListDir,
  opts?: {
    isCancelled?: () => boolean
    now?: () => number
    maxFiles?: number
    timeBudgetMs?: number
  },
): Promise<QuickPickScanResult> {
  const now = opts?.now ?? (() => Date.now())
  const maxFiles = opts?.maxFiles ?? QUICK_PICK_MAX_SCAN_FILES
  const timeBudgetMs = opts?.timeBudgetMs ?? QUICK_PICK_TIME_BUDGET_MS
  const isCancelled = opts?.isCancelled ?? (() => false)
  const deadline = now() + timeBudgetMs
  const queue: string[] = ['/']
  const visitedDirs = new Set<string>(['/'])
  const files: string[] = []
  let truncated = false
  while (queue.length > 0) {
    if (isCancelled()) break
    if (now() > deadline || files.length >= maxFiles || visitedDirs.size >= QUICK_PICK_MAX_DIRS) {
      truncated = true
      break
    }
    const dir = queue.shift()!
    let result: Awaited<ReturnType<QuickPickListDir>>
    try {
      result = await listDir(dir)
    } catch {
      continue
    }
    if (isCancelled()) break
    if (!result.ok || result.value === undefined) continue
    for (const entry of result.value.entries ?? []) {
      if (entry.type === 'dir') {
        if (isIgnoredQuickPickDirName(entry.name)) continue
        const sub = normalizeRelPath(dir === '/' ? `/${entry.name}` : `${dir}/${entry.name}`)
        if (!visitedDirs.has(sub)) {
          visitedDirs.add(sub)
          queue.push(sub)
        }
      } else {
        if (isIgnoredQuickPickFileName(entry.name)) continue
        if (files.length >= maxFiles) {
          truncated = true
          break
        }
        files.push(normalizeRelPath(dir === '/' ? `/${entry.name}` : `${dir}/${entry.name}`))
      }
    }
  }
  return { files, truncated, scannedDirs: visitedDirs.size }
}

/** 判断 needle 是否为 haystack 的子序列（大小写已由调用方归一）。 */
function isSubsequence(haystack: string, needle: string): boolean {
  if (needle === '') return true
  let i = 0
  for (let j = 0; j < haystack.length && i < needle.length; j++) {
    if (haystack[j] === needle[i]) i++
  }
  return i === needle.length
}

/** 路径 basename（不含目录）。 */
export function quickPickBasename(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx >= 0 ? path.slice(idx + 1) : path
}

/**
 * 文件匹配与排序（不区分大小写）：
 * 0) basename 以 term 开头；1) basename 含 term；2) 全路径含 term；3) basename 子序列；4) 全路径子序列。
 * 同分按路径长度升序、再按字典序；`term` 为空时原样返回（调用方负责「最近打开」排序）。
 */
export function filterQuickPickFiles(files: readonly string[], term: string, limit = QUICK_PICK_MAX_ROWS): string[] {
  const needle = term.trim().toLowerCase()
  if (needle === '') return files.slice(0, limit)
  const scored: Array<{ path: string; score: number }> = []
  for (const path of files) {
    const lower = path.toLowerCase()
    const base = quickPickBasename(lower)
    let score = -1
    if (base.startsWith(needle)) score = 0
    else if (base.includes(needle)) score = 1
    else if (lower.includes(needle)) score = 2
    else if (isSubsequence(base, needle)) score = 3
    else if (isSubsequence(lower, needle)) score = 4
    if (score >= 0) scored.push({ path, score })
  }
  scored.sort((a, b) => a.score - b.score || a.path.length - b.path.length || a.path.localeCompare(b.path))
  return scored.slice(0, limit).map(item => item.path)
}

/**
 * 「最近打开」候选：从回溯栈末尾（最新）向前取，按 path 去重；`isEligible` 过滤合成路径等非项目文件。
 */
export function recentQuickPickFiles(
  entries: ReadonlyArray<{ path: string }>,
  isEligible: (path: string) => boolean,
  limit = QUICK_PICK_MAX_ROWS,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (let i = entries.length - 1; i >= 0 && out.length < limit; i--) {
    const path = entries[i]!.path
    if (seen.has(path) || !isEligible(path)) continue
    seen.add(path)
    out.push(path)
  }
  return out
}

/** 命令面板命令项（稿面 `fZL2D` / `rBqqq` / `KQgf2`；「Git：打开变更图谱」S12 落地后已放出）。 */
export interface QuickPickCommand {
  id: 'editor.toggle-split' | 'git.open-graph' | 'ai.cite-to-context'
  /** 命令文案（不含稿面列表里的 `> ` 前缀，前缀由渲染层加）。 */
  label: string
  /** 副标题（稿面 `p` 文本：`命令 · 布局` / `命令 · 源代码管理` / `命令 · Celer 上下文`）。 */
  group: string
  /** 右侧快捷键标签（JetBrains Mono 11 `$label-dimmed`）。 */
  shortcut: string
  icon: 'terminal' | 'git-branch' | 'message-square-plus'
  keywords: readonly string[]
}

/** 已裁决的命令项清单（顺序与稿面一致：布局 → 源代码管理 → Celer 上下文）。 */
export const QUICK_PICK_COMMANDS: readonly QuickPickCommand[] = [
  {
    id: 'editor.toggle-split',
    label: '编辑器：切换左右分栏',
    group: '命令 · 布局',
    shortcut: '⌘\\',
    icon: 'terminal',
    keywords: ['toggle', 'split', 'editor', '分栏', '拆分', '左右'],
  },
  {
    id: 'git.open-graph',
    label: 'Git：打开变更图谱',
    group: '命令 · 源代码管理',
    shortcut: '⇧⌘G',
    icon: 'git-branch',
    keywords: ['git', 'graph', 'log', 'commit', '变更图谱', '图谱', '提交', '拓扑'],
  },
  {
    id: 'ai.cite-to-context',
    label: 'AI：将当前文件引用到上下文',
    group: '命令 · Celer 上下文',
    shortcut: '⇧⌘L',
    icon: 'message-square-plus',
    keywords: ['ai', 'cite', 'context', '引用', '上下文', '当前文件'],
  },
]

/** 命令匹配：空词返回全部；否则文案 / 关键词包含或子序列匹配（不区分大小写）。 */
export function filterQuickPickCommands(term: string): QuickPickCommand[] {
  const needle = term.trim().toLowerCase()
  if (needle === '') return [...QUICK_PICK_COMMANDS]
  return QUICK_PICK_COMMANDS.filter((command) => {
    const fields = [command.label, command.group, ...command.keywords].map(s => s.toLowerCase())
    return fields.some(field => field.includes(needle) || isSubsequence(field, needle))
  })
}

/** 浮层列表行（文件 / 命令 / 跳行）。 */
export type QuickPickRow =
  | { kind: 'file'; path: string; meta: string }
  | { kind: 'command'; command: QuickPickCommand }
  | { kind: 'line'; line: number }
