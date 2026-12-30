/**
 * corum-desktop/corum-search —— 项目级文本搜索的纯遍历与匹配引擎（host 半）。
 *
 * 为什么不直接 spawn 外部 grep（AGENTS 红线 7）：
 * - 外部 `grep` / `rg` 在 win32 未随壳安装、参数与退出码语义不同，且路径分隔符假设不一致；
 * - 本实现只用 Node `fs/promises` 遍历（`resolve` / `relative` / `sep` / `realpath`），
 *   darwin / linux / win32 同一套代码路径，目录忽略与二进制判定逐文件显式可控。
 *
 * 与 `corum-fs.ts` 的 `read` / `list` 的区别：
 * - `corumFs` 负责单文件读写与文件树；本模块只做**只读项目搜索**（挂在 `corumFs/search` RPC 下）。
 * - `corumFs` 的 `setRoot` 跟随当前会话工作区切根，搜索结果路径形如 `/src/components/sidebar.tsx`，
 *   与 `corumFs/read` / 编辑器 tab 的路径约定完全一致（内部统一 `relative()` 计算，不硬拼 `/` 做磁盘路径）。

 * 上限与 ReDoS 防护：
 * - 正则字面量与 pattern 长度上限（500）+ 危险嵌套量词预检（如 `(a+)+`、`(.*)*`）拒绝。
 * - 非正则字面匹配直接在 JS 线程逐行 `indexOf`（非回溯正则，绝无灾难性回溯）。
 * - 正则匹配放进**常驻 Worker 线程**（`worker_threads`，内联脚本无外部文件依赖），
 *   每次 `exec` 带 deadline 预算；一旦 ReDoS 超时立即 `terminate()` 并显式抛错（绝不静默吞成部分结果）。
 */

import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { Worker } from 'node:worker_threads'
import { relative, resolve, sep } from 'node:path'

/** 单文件大小上限：与 `corum-fs.ts` 的 `MAX_TEXT_PREVIEW_BYTES`（8 MiB）保持一致（超过即跳过并记 `truncated`）。 */
export const SEARCH_MAX_FILE_BYTES = 8 * 1024 * 1024
/** 单文件命中条数上限。 */
export const SEARCH_MAX_MATCHES_PER_FILE = 200
/** 单次搜索总命中条数上限。 */
export const SEARCH_MAX_TOTAL_MATCHES = 5000
/** 单次搜索扫描文件数上限。 */
export const SEARCH_MAX_SCAN_FILES = 20000
/** 单次搜索墙钟时间预算（毫秒），超时返回已有结果并标 `truncated: true`。 */
export const SEARCH_TIME_BUDGET_MS = 15_000
/** 正则表达式长度上限（防超长 pattern 造成 Worker 编译卡死）。 */
export const SEARCH_MAX_PATTERN_LENGTH = 500
/** 单次正则执行（Worker 内）时间预算（毫秒）。 */
export const SEARCH_REGEX_TIME_BUDGET_MS = 1500
/** 单行 snippet 最大返回长度（超长 minified 单行截断，仍保留 matchStart/matchEnd 精确位置）。 */
export const SEARCH_MAX_LINE_CHARS = 1000

/**
 * 目录忽略规则：`.git` / `node_modules` / `dist` / `build` / `lib` + 所有 `.` 开头隐藏目录/文件。
 * 其中 `.git` 已由 `.startsWith('.')` 覆盖，其余 4 个非点目录在此显式列出（超出 `watch` 规则的扩展）。
 */
const IGNORED_DIRECTORY_NAMES = new Set(['node_modules', 'dist', 'build', 'lib'])
function isIgnoredEntryName(name: string): boolean {
  return name.startsWith('.') || IGNORED_DIRECTORY_NAMES.has(name)
}

/** 已知二进制扩展名（直接跳过；不含 `.ico` 等任何可读作 UTF-8 的文本后缀之外仍做 NUL 探测双保险）。 */
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.tif', '.avif', '.icns',
  '.mp4', '.m4v', '.webm', '.mov', '.mkv', '.avi', '.mp3', '.wav', '.flac', '.ogg', '.aac', '.m4a',
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.jar', '.war',
  '.wasm', '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.dmg', '.pkg', '.msi',
  '.pdf', '.ttf', '.otf', '.woff', '.woff2', '.eot', '.class', '.pyc', '.pyo', '.node',
])

/** 扩展名快速排除图片/视频等媒体（与 corum-fs 一致）+ 二进制扩展表。 */
export function isBinaryExtension(name: string): boolean {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return false
  return BINARY_EXTENSIONS.has(name.slice(dot).toLowerCase())
}

/** Buffer 前 8KB 含 NUL（0x00）即判为二进制（与 git/grep 的启发式一致）。 */
export function bufferLooksBinary(buf: Buffer): boolean {
  const probe = Math.min(buf.length, 8192)
  for (let i = 0; i < probe; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

export interface ProjectSearchOptions {
  matchCase?: boolean
  wholeWord?: boolean
  regex?: boolean
  /** 默认 'project'（全部文件）；保留枚举便于后续扩展 `openTabs` 等范围。 */
  scope?: 'project'
}

export interface ProjectSearchMatch {
  /** 1 起行号。 */
  line: number
  /** 1 起列号（UTF-16 code unit，与 Monaco 列一致）。 */
  column: number
  /** 行文本（超长单行截断到 `SEARCH_MAX_LINE_CHARS`）。 */
  text: string
  /** 命中在行文本内的起始下标（0 起，含）。 */
  matchStart: number
  /** 命中在行文本内的结束下标（0 起，不含）。 */
  matchEnd: number
}

export interface ProjectSearchFileGroup {
  /** 以 `/` 开头的工作区相对路径（分隔符统一归一为 `/`，与 corumFs/read 一致）。 */
  path: string
  matches: ProjectSearchMatch[]
  /** 该文件命中是否因 `SEARCH_MAX_MATCHES_PER_FILE` 被截断。 */
  truncated?: boolean
}

export interface ProjectSearchResult {
  files: ProjectSearchFileGroup[]
  /** 总命中处数（等于各组 matches 长度之和）。 */
  totalMatches: number
  /** 有命中文件数。 */
  fileCount: number
  /** 实际扫描的文本文件数。 */
  scannedFiles: number
  /** 是否因任一上限（单文件/总数/扫描文件数/大小跳过/时间预算）截断或省略结果。 */
  truncated: boolean
}

/** 正则匹配请求（发给 Worker 的单次批任务）。 */
interface RegexBatchRequest {
  pattern: string
  flags: string
  wholeWord: boolean
  lines: string[]
  /** Worker 内最多收集的命中数（超出即停，保证单批内存与消息体有界）。 */
  limit: number
}

let sharedWorker: Worker | null = null
let sharedWorkerSeq = 0

/**
 * Worker 内联脚本（CommonJS 形态显式声明 `{ type: undefined }` 不可靠——Node 26 下 eval 默认继承 ESM，
 * 故用纯 ESM `import` 语法，跨 Node 20/22/24/26 稳定）。
 */
const SEARCH_WORKER_SOURCE = `
import { parentPort } from 'node:worker_threads'
const WORD_CHAR = /[A-Za-z0-9_$]/
parentPort.on('message', (msg) => {
  const matches = []
  try {
    for (let lineIdx = 0; lineIdx < msg.lines.length; lineIdx++) {
      const text = msg.lines[lineIdx]
      const re = new RegExp(msg.pattern, msg.flags)
      let m
      while ((m = re.exec(text)) !== null) {
        const start = m.index
        const end = start + m[0].length
        if (msg.wholeWord) {
          const beforeOk = start === 0 || !WORD_CHAR.test(text[start - 1])
          const afterOk = end >= text.length || !WORD_CHAR.test(text[end])
          if (!beforeOk || !afterOk) {
            if (m[0].length === 0) re.lastIndex++
            continue
          }
        }
        matches.push({ lineIndex: lineIdx, matchStart: start, matchEnd: end })
        if (matches.length >= msg.limit) {
          parentPort.postMessage({ ok: true, matches })
          return
        }
        if (m[0].length === 0) re.lastIndex++
      }
    }
    parentPort.postMessage({ ok: true, matches })
  } catch (error) {
    parentPort.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) })
  }
})
`

function getSharedWorker(): Worker {
  if (sharedWorker !== null) return sharedWorker
  const worker = new Worker(SEARCH_WORKER_SOURCE, { eval: true })
  sharedWorker = worker
  // 防止未监听 error 的 Worker 异常把宿主进程拖崩；出错后清引用，下次重建。
  worker.on('error', () => {
    if (sharedWorker === worker) sharedWorker = null
  })
  worker.on('exit', () => {
    if (sharedWorker === worker) sharedWorker = null
  })
  return worker
}

/** 测试/停机清理钩子：销毁常驻搜索 Worker（不影响后续调用，会按需重建）。 */
export function disposeProjectSearchWorker(): Promise<number> {
  const cur = sharedWorker
  sharedWorker = null
  return cur === null ? Promise.resolve(0) : cur.terminate()
}

function runRegexInWorker(pattern: string, flags: string, wholeWord: boolean, lines: string[], limit: number, timeoutMs: number): Promise<Array<{ lineIndex: number; matchStart: number; matchEnd: number }>> {
  // 先同步校验正则语法（让非法正则在主线程立即得到清晰报错，不占 Worker）。
  void new RegExp(pattern, flags)
  return new Promise((resolvePromise, rejectPromise) => {
    const worker = getSharedWorker()
    const requestId = ++sharedWorkerSeq
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      // ReDoS 卡住 Worker 事件循环：postMessage 取消永远送不到，必须 terminate 硬终止并清引用。
      void worker.terminate()
      if (sharedWorker === worker) sharedWorker = null
      cleanup()
      rejectPromise(new Error(`正则匹配超时（>${timeoutMs}ms，疑似灾难性回溯 ReDoS），请收窄正则表达式`))
    }, timeoutMs)
    const onMessage = (msg: { ok?: boolean; matches?: Array<{ lineIndex: number; matchStart: number; matchEnd: number }>; error?: string }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cleanup()
      if (msg.ok && Array.isArray(msg.matches)) resolvePromise(msg.matches)
      else rejectPromise(new Error(`正则匹配失败：${msg.error ?? 'unknown error'}`))
    }
    const onError = (err: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cleanup()
      if (sharedWorker === worker) sharedWorker = null
      rejectPromise(new Error(`正则 Worker 异常：${err.message}`))
    }
    function cleanup(): void {
      worker.off('message', onMessage)
      worker.off('error', onError)
    }
    worker.on('message', onMessage)
    worker.on('error', onError)
    worker.postMessage({ id: requestId, pattern, flags, wholeWord, lines, limit } satisfies RegexBatchRequest & { id: number })
  })
}

/**
 * 危险嵌套量词启发式检测：拒绝形如 `(a+)+` / `(.*)*` / `([a-z]+)+$` 这类极易 ReDoS 的嵌套无量词守卫分组。
 * （不能替代超时，只是提前给出友好错误；真正的兜底是 Worker terminate。）
 */
export function looksLikeNestedQuantifier(pattern: string): boolean {
  return /\((?:[^()\\]|\\.)*[*+](?:[^()\\]|\\.)*\)[*+{]/.test(pattern)
}

function isWordChar(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch)
}

/** 计算一条文本行的字面命中（不走回溯正则，绝无 ReDoS）。 */
export function findLiteralMatchesInLine(
  line: string,
  query: string,
  matchCase: boolean,
  wholeWord: boolean,
): Array<{ matchStart: number; matchEnd: number }> {
  const haystack = matchCase ? line : line.toLowerCase()
  const needle = matchCase ? query : query.toLowerCase()
  const out: Array<{ matchStart: number; matchEnd: number }> = []
  if (needle === '') return out
  let from = 0
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from)
    if (idx < 0) break
    const end = idx + needle.length
    const ok = !wholeWord || ((idx === 0 || !isWordChar(haystack[idx - 1]!)) && (end >= haystack.length || !isWordChar(haystack[end]!)))
    if (ok) out.push({ matchStart: idx, matchEnd: end })
    from = idx + Math.max(1, needle.length)
  }
  return out
}

function truncateLineForDisplay(rawLine: string, matchStart: number, matchEnd: number): { text: string; matchStart: number; matchEnd: number } {
  // 去掉 CR 尾（split('\n') 后 CRLF 行尾会残留 \r）。
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
  if (line.length <= SEARCH_MAX_LINE_CHARS) return { text: line, matchStart, matchEnd }
  // 优先保住命中窗口，左侧最多留 120 字符上下文。
  const windowStart = Math.max(0, Math.min(matchStart - 120, line.length - SEARCH_MAX_LINE_CHARS))
  const windowEnd = windowStart + SEARCH_MAX_LINE_CHARS
  const prefix = windowStart > 0 ? '…' : ''
  const suffix = windowEnd < line.length ? '…' : ''
  const text = prefix + line.slice(windowStart, windowEnd) + suffix
  return {
    text,
    matchStart: matchStart - windowStart + prefix.length,
    matchEnd: matchEnd - windowStart + prefix.length,
  }
}

/**
 * 在项目根下执行文本搜索。
 * @param rootPath - 项目根目录（须存在且为目录；内部 realpath 后遍历，符号链接目录不跟随以防环）。
 * @param query - 搜索词（非空；纯空白允许作为字面查询，但空字符串拒绝）。
 * @param options - 大小写 / 整词 / 正则 / 范围。
 * @param limits - 测试可覆写的上限（缺省取模块常量；生产路径无需传）。
 */
export async function searchProjectFiles(
  rootPath: string,
  query: string,
  options: ProjectSearchOptions = {},
  limits: {
    maxFileBytes?: number
    maxMatchesPerFile?: number
    maxTotalMatches?: number
    maxScanFiles?: number
    timeBudgetMs?: number
    regexTimeoutMs?: number
  } = {},
): Promise<ProjectSearchResult> {
  if (typeof query !== 'string' || query.length === 0) {
    throw new Error('search query must not be empty')
  }
  if (options.scope !== undefined && options.scope !== 'project') {
    throw new Error(`unsupported search scope: ${String(options.scope)}`)
  }
  const rootReal = await realpath(resolve(rootPath)).catch(() => {
    throw new Error(`project root does not exist: ${rootPath}`)
  })
  const rootStat = await stat(rootReal).catch(() => null)
  if (rootStat === null || !rootStat.isDirectory()) {
    throw new Error(`project root is not a directory: ${rootPath}`)
  }

  const matchCase = options.matchCase ?? false
  const wholeWord = options.wholeWord ?? false
  const regexMode = options.regex ?? false

  const maxFileBytes = limits.maxFileBytes ?? SEARCH_MAX_FILE_BYTES
  const maxMatchesPerFile = limits.maxMatchesPerFile ?? SEARCH_MAX_MATCHES_PER_FILE
  const maxTotalMatches = limits.maxTotalMatches ?? SEARCH_MAX_TOTAL_MATCHES
  const maxScanFiles = limits.maxScanFiles ?? SEARCH_MAX_SCAN_FILES
  const timeBudgetMs = limits.timeBudgetMs ?? SEARCH_TIME_BUDGET_MS
  const regexTimeoutMs = limits.regexTimeoutMs ?? SEARCH_REGEX_TIME_BUDGET_MS
  const deadline = Date.now() + timeBudgetMs

  if (regexMode && query.length > SEARCH_MAX_PATTERN_LENGTH) {
    throw new Error(`正则表达式过长（>${SEARCH_MAX_PATTERN_LENGTH} 字符）`)
  }
  if (regexMode && looksLikeNestedQuantifier(query)) {
    throw new Error('正则包含高风险嵌套量词（如 (a+)+），请改写后再搜索')
  }

  let totalMatches = 0
  let scannedFiles = 0
  let truncated = false
  let stopAll = false
  const files: ProjectSearchFileGroup[] = []

  /** 单文件匹配：返回该文件命中组（无命中或二进制/超限时返回 null）。 */
  const searchOneFile = async (absFile: string, relPosix: string): Promise<ProjectSearchFileGroup | null> => {
    const info = await stat(absFile).catch(() => null)
    if (info === null || !info.isFile()) return null
    if (info.size > maxFileBytes) {
      truncated = true
      return null
    }
    let buf: Buffer
    try {
      buf = await readFile(absFile)
    } catch {
      // 扫描期间被外部删除/权限变化的单文件：跳过该文件，不打死整次搜索。
      return null
    }
    if (bufferLooksBinary(buf)) return null
    scannedFiles++
    const content = buf.toString('utf8')
    const rawLines = content.split('\n')
    const matches: ProjectSearchMatch[] = []
    let fileTruncated = false

    // 单文件最多采集 `maxMatchesPerFile + 1` 个命中：第 N+1 个仅用于精确判定 truncated（不计入返回）。
    const perFileCollectCap = Math.min(maxMatchesPerFile + 1, maxTotalMatches - totalMatches + 1)
    const fileHits: Array<{ lineIndex: number; matchStart: number; matchEnd: number }> = []

    if (!regexMode) {
      for (let i = 0; i < rawLines.length && fileHits.length < perFileCollectCap; i++) {
        const found = findLiteralMatchesInLine(rawLines[i]!, query, matchCase, wholeWord)
        for (const f of found) {
          fileHits.push({ lineIndex: i, matchStart: f.matchStart, matchEnd: f.matchEnd })
          if (fileHits.length >= perFileCollectCap) break
        }
      }
    } else {
      const flags = matchCase ? 'gm' : 'gim'
      // 分批送入 Worker（每批 500 行），Worker 侧单批内也按 cap 截断，避免单批返回过多。
      const BATCH = 500
      for (let start = 0; start < rawLines.length && fileHits.length < perFileCollectCap && !stopAll; start += BATCH) {
        if (Date.now() > deadline) { truncated = true; stopAll = true; break }
        const slice = rawLines.slice(start, start + BATCH)
        let batchHits: Array<{ lineIndex: number; matchStart: number; matchEnd: number }>
        try {
          batchHits = await runRegexInWorker(query, flags, wholeWord, slice, perFileCollectCap - fileHits.length, regexTimeoutMs)
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          if (msg.includes('正则匹配超时')) {
            throw new Error(`正则搜索超时（ReDoS 防护已终止匹配）：${query}`)
          }
          throw error instanceof Error ? error : new Error(String(error))
        }
        for (const h of batchHits) {
          fileHits.push({ lineIndex: h.lineIndex + start, matchStart: h.matchStart, matchEnd: h.matchEnd })
          if (fileHits.length >= perFileCollectCap) break
        }
      }
    }

    // 单文件上限与全局总上限分别判定；不返回超限条目。
    const perFileKept = Math.min(fileHits.length, maxMatchesPerFile)
    if (fileHits.length > perFileKept) fileTruncated = true
    for (const h of fileHits.slice(0, perFileKept)) {
      if (totalMatches + matches.length >= maxTotalMatches) {
        truncated = true
        break
      }
      const raw = rawLines[h.lineIndex] ?? ''
      const snip = truncateLineForDisplay(raw, h.matchStart, h.matchEnd)
      matches.push({ line: h.lineIndex + 1, column: h.matchStart + 1, text: snip.text, matchStart: snip.matchStart, matchEnd: snip.matchEnd })
    }

    if (matches.length === 0) return null
    totalMatches += matches.length
    const group: ProjectSearchFileGroup = { path: relPosix, matches }
    if (fileTruncated) {
      group.truncated = true
      truncated = true
    }
    if (totalMatches >= maxTotalMatches) truncated = true
    return group
  }

  /** 深度优先遍历（显式栈 + 不跟随符号链接目录，避免 symlink 环导致无限递归）。 */
  const dirStack: string[] = [rootReal]
  while (dirStack.length > 0 && !stopAll) {
    if (Date.now() > deadline || totalMatches >= maxTotalMatches || scannedFiles >= maxScanFiles) {
      truncated = true
      break
    }
    const currentDir = dirStack.pop()!
    let entries
    try {
      entries = await readdir(currentDir, { withFileTypes: true })
    } catch {
      continue
    }
    // 稳定排序：目录在前、按名称升序（与 corumFs/list 习惯一致）。
    entries.sort((a, b) => {
      const ad = a.isDirectory() ? 0 : 1
      const bd = b.isDirectory() ? 0 : 1
      return ad !== bd ? ad - bd : a.name.localeCompare(b.name)
    })
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!
      if (isIgnoredEntryName(entry.name)) continue
      const abs = resolve(currentDir, entry.name)
      // 只遍历真实目录（Dirent.isDirectory() 对 symlink 为 false），不跟随 symlink 目录防环与越界。
      if (entry.isDirectory()) {
        dirStack.push(abs)
        continue
      }
      if (!entry.isFile()) continue // 跳过 symlink 与非普通文件
      if (scannedFiles >= maxScanFiles || totalMatches >= maxTotalMatches || Date.now() > deadline) {
        truncated = true
        stopAll = true
        break
      }
      if (isBinaryExtension(entry.name)) continue
      // 防御式兜底：符号链接一律不进入（symlink 的 isFile() 也为 false，上面已跳过）。
      if (entry.isSymbolicLink()) continue
      const relNative = relative(rootReal, abs)
      if (relNative.startsWith('..') || relNative.includes(`${sep}..${sep}`)) continue
      const relPosix = `/${relNative.split(sep).join('/')}`
      const group = await searchOneFile(abs, relPosix)
      if (group !== null) files.push(group)
      if (totalMatches >= maxTotalMatches) { truncated = true; stopAll = true; break }
    }
  }
  if (dirStack.length > 0 && !stopAll) truncated = true

  return {
    files,
    totalMatches,
    fileCount: files.length,
    scannedFiles,
    truncated,
  }
}
