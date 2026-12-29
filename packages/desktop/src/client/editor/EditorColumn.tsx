/**
 * EditorColumn — 右侧代码编辑器列（注册进 `corum.editor` 槽；celer 壳把它渲染进
 * 「编辑器」面板 tab，IDE 壳渲染进编辑器区域）。
 * 视觉按 `doc/UXDesign/编辑器.pen` v1 对账：tab 条 36 / 面包屑 24 / 代码区 `$bg-deep` /
 * 资源管理器 280（160–360）/ 底部状态栏 22（横贯整列，空态也保留），全直角（仅 tab dirty 圆点保留）。
 *
 * 真实文件读写（2026-09-04）：EditorColumn 管理已打开文件 tab 列表 + 活跃 tab
 * 的 Monaco 编辑器。文件内容经 corumFs/read RPC 加载、⌘S 经 corumFs/write
 * 保存。状态栏显示真实行/列/编码/语言/dirty。
 *
 * P0 稳定性（2026-09-04 第十五轮）：dirty 以 savedContent 基线比对；Monaco
 * 模型按路径缓存；保存反馈（保存中/已保存/失败红字）；关闭 dirty tab 确认；
 * 空态隐藏 crumb/状态栏。
 *
 * 第十六轮（2026-09-04）：
 * - 编辑器状态持久化（localStorage `corum.ide.editor.v1`：tabs/activePath/
 *   explorerWidth/explorerCollapsed/expandedDirs，刷新恢复）。
 * - 文件树↔编辑器双向同步：激活 tab → 树选中 + 自动展开父级 + scrollIntoView；
 *   关闭 tab → 同步清树选中；树选中变化 → 通知 EditorColumn。
 * - fs watch：host @Remote watch 启动递归 watch；变更通知走
 *   ctx.remote.$on('corum/file/changed') 推送（统一事件中心二期；三期删
 *   2s poll 兜底——host/renderer 同生同死永不触发）；变更 → 文件树局部刷新；
 *   已打开 tab 内容外部变更 → 未 dirty 自动重载 / 已 dirty 状态栏警告「磁盘已更改」。
 * - 新建文件/文件夹：tree-header 两钮 + 右键菜单接通（mkdirp/write 空文件 +
 *   自动刷新 + 新文件直接打开）。
 * - 右键菜单：文件（打开/重命名/删除）+ 目录（新建文件/新建文件夹/重命名/
 *   删除/刷新）。重命名行内 input；删除 window.confirm。
 * - write 自动建父目录（host 侧 mkdir recursive）。
 *
 * 卡内结构：editor-main（Tabs → crumb → Code → Status）+ sash + divider +
 * 资源管理器子面板（ExplorerPane）。折叠态资源管理器完全消失，编辑器占满。
 *
 * @module corum-desktop/client/editor/EditorColumn
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { CircleAlert, Code, Columns2, Eye, FolderTree, GitBranch, Globe, PanelBottom, PanelRightOpen, Plus, X } from 'lucide-react'
import type {} from '@corum/corum-ide-ui/client'
import { ConfirmDialog } from '@corum/corum-ui-base/client'
import { MonacoEditor, languageFromPath, type EditorSelection } from './MonacoEditor.tsx'
import { getCorumMonacoInstance } from './monaco-bridge.ts'
import { hasUnsavedEditorTabs } from './unsaved-changes.ts'
import { ExplorerPane, FileTypeIcon, type ExplorerPaneInjected } from './ExplorerPane.tsx'
import { DiffViewer } from './DiffViewer.tsx'
import { ImagePreview, MarkdownPreview, SvgPreview, VideoPreview } from './PreviewView.tsx'
import { BrowserPanel } from './BrowserPanel.tsx'
import css from './EditorColumn.module.css'
import { isExternalPreviewPath } from '../../shared/preview-path.ts'
import { projectKey, type WorkspaceSource } from './project-workspace.ts'
import { pushNavHistory, stepNavHistory, type NavHistoryState, type SymbolBodySnapshot, type WordOccurrenceCount, type WordOccurrenceItem } from './breadcrumb-nav.ts'
import { EditorBreadcrumb } from './Breadcrumb.tsx'
import { ContextWindow, ReferenceBrowser } from './SymbolSurfaces.tsx'
import { fetchGitStatusSummary, type GitStatusSummary } from './git-status.ts'

/** 文件预览类型（HANDOFF §七.6）：md/svg 双模式可切；图片/视频仅预览。 */
type PreviewKind = 'markdown' | 'svg' | 'image' | 'video' | null

/** 按扩展名判预览类型（与 host corum-fs 的 IMAGE/VIDEO 表一致）。 */
function previewKindFromPath(path: string): PreviewKind {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  if (ext === 'md' || ext === 'markdown') return 'markdown'
  if (ext === 'svg') return 'svg'
  if (['jpg', 'jpeg', 'png', 'bmp', 'gif', 'webp', 'ico'].includes(ext)) return 'image'
  if (['mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi'].includes(ext)) return 'video'
  return null
}

/** One open file tab. */
interface EditorTab {
  /** Relative path under the project root (e.g. '/src/index.ts'). diff tab 用合成键 'diff://A::B'。 */
  readonly path: string
  /** Display title (basename；diff tab 用 'A ↔ B')。 */
  readonly title: string
  /** Current in-editor content (may differ from savedContent while dirty). */
  content: string
  /** Baseline content as last loaded from / saved to disk. dirty = content !== savedContent. */
  savedContent: string
  /** Language id for Monaco. */
  language: string
  /** Load error (file not found / permission etc.). */
  error: string | null
  /** 磁盘上已被外部修改（watch 检测到）；仅在 dirty 时有意义（未 dirty 已自动重载）。 */
  externalChanged: boolean
  /** 预览 tab（VS Code 语义：单击文件打开的临时 tab，斜体显示；双击/编辑/双击 tab 后固定）。
   *  新打开预览 tab 会替换掉已有预览 tab（VS Code 单预览位）。 */
  preview: boolean
  /** diff tab（VS Code「选择以进行比较」+「与已选项目比较」）：只读双侧 diff 视图。
   *  `originalContent` 存在时左侧取内存内容（Review 卡「点击文件看改动」——
   *  重建出的原文不落盘）；否则两侧都按路径读盘。 */
  diff?: { original: string; modified: string; originalContent?: string | undefined; modifiedContent?: string | undefined }
  /** diff tab 的一行说明（如重建不完整的提示），显示在 tab 顶部横幅。 */
  diffNote?: string | undefined
  /** 预览类型（md/svg/图片/视频）；null = 普通代码 tab。 */
  kind?: PreviewKind
  /** 源码 ⟷ 预览切换（md/svg 有效；图片/视频恒预览）。 */
  viewMode?: 'source' | 'split' | 'preview'
  /** 外部文件再次打开时，媒体预览也必须重新读取。 */
  previewRevision?: number
}

/** diff tab 合成 path 前缀（避免与真实文件路径冲突；不持久化）。 */
const DIFF_PATH_PREFIX = 'diff://'
function diffTabPath(a: string, b: string): string {
  return `${DIFF_PATH_PREFIX}${a}::${b}`
}

/** Review 卡「改动前后」diff tab 的合成 path 前缀（同样不持久化；与 compare
 *  diff tab 分开，避免同文件重叠时误复用内容不同的 tab）。 */
const REVIEW_DIFF_PREFIX = 'reviewdiff://'

/** diff 布局偏好（并排/内联）的 localStorage key。 */
const DIFF_SIDE_BY_SIDE_KEY = 'corum.diff.sideBySide'

/** 保存反馈（状态栏右侧短暂显示；失败常驻直到下次保存/编辑）。 */
type SaveFeedback =
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'failed'; message: string }
  | null

/** 编辑器可编程入口（openFile 提升暴露，供 index.ts 的 corumEditor cordis 服务
 *  调用——统一事件中心三-2 服务化，原 corum:open-in-editor CustomEvent + 3s
 *  轮询已退役）。由 index.ts 创建并经 inject 面传入；EditorColumn 挂载时把
 *  openFile 写入（写入即触发服务 pending 认领）。 */
export interface EditorApiRef {
  hasUnsavedChanges: (() => boolean) | null
  toggleExplorer?: ((forceOpen?: boolean) => void) | null | undefined
  openFile: ((path: string, opts?: { preview?: boolean; pin?: boolean }) => Promise<void>) | null
  /** 打开「改动前后」diff tab（Review 卡）：左侧为内存重建的原文，右侧读盘当前文件。 */
  openContentDiff: ((input: { path: string; originalContent: string; note?: string | undefined }) => Promise<void>) | null
}

/** 本插件的注入面（见 client/index.ts apply）。 */
export interface EditorColumnInjected {
  workspace: WorkspaceSource
  projectStates: Map<string, ProjectEditorState>
  /** 关闭本区域（隐藏叶子，可在插件中心「视图管理」恢复）。 */
  closeRegion: () => void
  /** 编辑器可编程入口 ref（openFile 提升暴露；见 EditorApiRef）。 */
  editorApi: EditorApiRef
  /** 点亮编辑器区域（打开文件时自动显示，取消默认隐藏）。 */
  showEditor: () => void
  /** 资源管理器子面板数据源 + generation 源（ExplorerPane 直通）。 */
  explorer: Pick<ExplorerPaneInjected, 'listDir' | 'generation' | 'workspaceRoot'>
  /** 读文件内容（corumFs/read RPC）。 */
  readFile: (path: string) => Promise<{ ok: boolean; error?: { message?: string }; value?: { content: string; language: string } }>
  /** 读图片二进制（corumFs/readBinary RPC，base64；图片预览数据源）。 */
  readBinary: (path: string) => Promise<{ ok: boolean; error?: { message?: string }; value?: { mime: string; base64: string } }>
  /** 写文件内容（corumFs/write RPC，⌘S 保存；自动建父目录）。 */
  writeFile: (path: string, content: string) => Promise<{ ok: boolean; error?: { message?: string } }>
  /** 新建目录（corumFs/mkdir RPC，recursive）。 */
  mkdirp: (path: string) => Promise<{ ok: boolean; error?: { message?: string } }>
  /** 删除文件/目录（corumFs/delete RPC，目录递归）。 */
  deletePath: (path: string) => Promise<{ ok: boolean; error?: { message?: string } }>
  /** 重命名/移动（corumFs/rename RPC）。 */
  renamePath: (from: string, to: string) => Promise<{ ok: boolean; error?: { message?: string } }>
  /** 取真实绝对路径（corumFs/absolutePath RPC；「复制路径」数据源）。 */
  absolutePath: (path: string) => Promise<{ ok: boolean; error?: { message?: string }; value?: { absolutePath: string } }>
  /** 在系统文件管理器中显示（corumFs/reveal RPC；macOS open -R）。 */
  revealPath: (path: string) => Promise<{ ok: boolean; error?: { message?: string } }>
  /** 把文件 @引用加入当前会话草稿（conversation cordis service；见 client/index.ts）。 */
  addToConversation: (path: string) => { ok: boolean; error?: string }
  addSelectionToConversation: (path: string, selection: EditorSelection) => Promise<{ ok: boolean; error?: string }>
  /**
   * 撤销外部文件只读预览的登记（corumFs/releaseExternalPreview RPC）。
   * 视平面资源卫生：tab 关掉后令牌不应继续可读（幂等；host 重启后本就不存在）。
   */
  releaseExternalPreview: (path: string) => Promise<unknown>
  /** 启动项目根递归 watch（幂等）。 */
  startWatch: () => Promise<{ ok: boolean; error?: { message?: string } }>
  /**
   * 订阅文件变更推送（统一事件中心二期主路径：ctx.remote.$on
   * 'corum/file/changed'）。listener 收到去抖批量 { changes } 帧；返回 dispose
   * （组件 unmount 时调用）。
   */
  onFileChanged: (listener: (frame: { changes: { path: string; kind: 'rename' | 'change' }[] }) => void) => () => void
  /**
   * 订阅「请求在编辑器区显示内置浏览器面板」信号（`builtin-browser-signal.ts`）。
   *
   * 订阅即认领 pending（请求先到、区域后点亮时 EditorColumn 还没挂载）；收到即
   * `setBrowserOpen(true)`，面板挂载后自己 `openBuiltinBrowser` + 上报 bounds。
   * 请求可带 `url`（会话流链接点击）：面板挂载时直接导航到该地址。
   * 返回 dispose。缺省未提供时 EditorColumn 只是一个普通编辑器卡（单元测试夹具可用最小注入面）。
   */
  onBuiltinBrowserPanelRequest?: (handler: (request: { url?: string }) => void) => () => void
}

/** Full composed props of the root-scope editor slot. */
export type EditorColumnProps = PropsRuntime<'corum.editor'> & EditorColumnInjected

/** 资源管理器子面板宽度边界（`编辑器.pen` v1：280 默认；调宽区间 [160, 360]）。 */
const EXPLORER_DEFAULT_WIDTH = 280
const EXPLORER_MIN_WIDTH = 160
const EXPLORER_MAX_WIDTH = 360

/** localStorage 持久化键（编辑器视图状态，不含文件内容——内容启动时从磁盘重载）。 */
const STORAGE_KEY = 'corum.ide.editor.v1'

interface PersistedEditorState {
  /** 已打开 tab 路径（启动时 readFile 重载内容）。 */
  tabs: string[]
  /** 激活 tab 路径。 */
  activePath: string | null
  /** 资源管理器子面板宽度。 */
  explorerWidth: number
  /** 资源管理器折叠态。 */
  explorerCollapsed: boolean
  /** 文件树展开的目录路径。 */
  expandedDirs: string[]
}

function loadPersisted(root: string): Partial<PersistedEditorState> {
  try {
    const raw = localStorage.getItem(`${STORAGE_KEY}:${projectKey(root)}`)
    if (raw === null) return {}
    return JSON.parse(raw) as Partial<PersistedEditorState>
  } catch {
    return {}
  }
}

/** Track the global light/dark theme via body[data-ds-dark-theme]. */
function useDarkTheme(): boolean {
  const [dark, setDark] = useState<boolean>(
    () => document.body.hasAttribute('data-ds-dark-theme'),
  )
  useEffect(() => {
    const observer = new MutationObserver(() => {
      setDark(document.body.hasAttribute('data-ds-dark-theme'))
    })
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    return () => observer.disconnect()
  }, [])
  return dark
}

/** The resident merged editor card (see module doc). */
export interface ProjectEditorState extends PersistedEditorState {
  openTabs: EditorTab[]
}

export function EditorColumn(props: EditorColumnProps): React.ReactElement {
  const workspace = useSyncExternalStore(props.workspace.subscribe, props.workspace.get)
  /**
   * 内置浏览器模式（编辑器卡内的浏览器面板）。
   *
   * 状态放在**外层**（不是 `ProjectEditorColumn`）：空态（未打开项目）时编辑器卡渲染的是
   * 一行「打开项目对话后…」提示，根本不会挂 `ProjectEditorColumn` —— 若状态放在内层，
   * 用户在没开项目时**没有任何入口**能拉起内置浏览器（实机验证时踩到：编辑器区已点亮但
   * 找不到入口按钮）。浏览器面板与项目文件无关，本就该在空态下也可用。
   */
  const [browserOpen, setBrowserOpen] = useState(false)
  /** 浏览器面板的目标地址（会话流链接点击带来；null = 默认首页）。 */
  const [browserUrl, setBrowserUrl] = useState<string | null>(null)

  /**
   * 「请求在编辑器区显示内置浏览器面板」信号（设置 ›「扩展」›「浏览器自动化」的面板按钮
   * 发的；见 `builtin-browser-signal.ts` 的完整说明）。
   *
   * 面板**不能**自己建 view（会得到一个没有占位、没有 bounds 上报的不可见 view +
   * 孤儿 record）——正确语义是让编辑器区显示浏览器面板，view 的建/关与 bounds 生命周期
   * 归 `BrowserPanel`。这里只置位；区域点亮与回执由 `index.ts` 装的请求总线负责。
   *
   * 订阅放在本组件而不是别处：只有编辑器卡在场时才有面板可显示，认领也才成立。
   */
  useEffect(() => {
    if (!props.onBuiltinBrowserPanelRequest) return
    return props.onBuiltinBrowserPanelRequest((request) => {
      setBrowserUrl(request.url ?? null)
      setBrowserOpen(true)
    })
  }, [props.onBuiltinBrowserPanelRequest])

  if (browserOpen) {
    return (
      <div className={css.column} data-code-editor-column="" data-editor-browser="open">
        <BrowserPanel onClose={() => { setBrowserOpen(false); setBrowserUrl(null) }} {...(browserUrl === null ? {} : { initialUrl: browserUrl })} />
      </div>
    )
  }
  if (workspace.status !== 'ready' || workspace.root === null) {
    return (
      <div className={css.column} data-code-editor-column="" data-editor-workspace-status={workspace.status}>
        <div className={css.editorMain}>
          <div className={css.tabs}>
            <div className={css.tabList} aria-label="已打开的文件" />
            <div className={css.editorActions}>
              <button
                type="button"
                className={css.editorAction}
                aria-label="打开内置浏览器"
                title="打开内置浏览器"
                data-editor-action="open-builtin-browser"
                onClick={() => { setBrowserOpen(true) }}
              >
                <Globe size={15} strokeWidth={1.8} />
              </button>
            </div>
          </div>
          <div className={css.emptyCode} data-editor-workspace-status={workspace.status}>
            {workspace.status === 'loading' ? '正在切换项目…' : workspace.status === 'error'
              ? <><span>{workspace.error}</span><button onClick={() => props.workspace.select(workspace.root, true)}>重试</button></>
              : '打开项目对话后，即可浏览项目文件'}
          </div>
        </div>
      </div>
    )
  }
  return <ProjectEditorColumn key={projectKey(workspace.root)} {...props} projectRoot={workspace.root} browserOpen={browserOpen} browserUrl={browserUrl} onBrowserOpen={() => { setBrowserOpen(true) }} onBrowserClose={() => { setBrowserOpen(false); setBrowserUrl(null) }} />
}

/** 内置浏览器模式的开关面（由外层 EditorColumn 持有，见那里的注释）。 */
interface BrowserModeProps {
  browserOpen: boolean
  browserUrl: string | null
  onBrowserOpen: () => void
  onBrowserClose: () => void
}

function ProjectEditorColumn({ projectRoot, projectStates, showEditor, editorApi, explorer, readFile, readBinary, writeFile, mkdirp, deletePath, renamePath, absolutePath, revealPath, addToConversation, addSelectionToConversation, releaseExternalPreview, startWatch, onFileChanged, browserOpen, browserUrl, onBrowserOpen, onBrowserClose }: EditorColumnProps & BrowserModeProps & { projectRoot: string }): React.ReactElement {
  const dark = useDarkTheme()
  const cached = useMemo(() => projectStates.get(projectKey(projectRoot)), [projectStates, projectRoot])
  const persisted = useMemo(() => cached ?? loadPersisted(projectRoot), [cached, projectRoot])
  const [explorerWidth, setExplorerWidth] = useState(() => Math.min(EXPLORER_MAX_WIDTH, Math.max(EXPLORER_MIN_WIDTH, persisted.explorerWidth ?? EXPLORER_DEFAULT_WIDTH)))
  const [explorerCollapsed, setExplorerCollapsed] = useState(persisted.explorerCollapsed ?? false)
  const onToggleExplorerCollapsed = useCallback((forceOpen?: boolean) => {
    setExplorerCollapsed((prev) => forceOpen === true ? false : !prev)
  }, [])

  // ── Tab management ──
  const [tabs, setTabs] = useState<EditorTab[]>(cached?.openTabs ?? [])
  const [activePath, setActivePath] = useState<string | null>(persisted.activePath ?? null)
  const activeTab = useMemo(() => tabs.find(t => t.path === activePath) ?? null, [tabs, activePath])
  // ── 统一弹窗（替原生 alert/confirm）：confirm=双键确认执行 / info=单键错误告知。
  const [dialog, setDialog] = useState<
    | { kind: 'confirm'; title: string; message: string; warning?: string; confirmLabel: string; danger?: boolean; onConfirm: () => void }
    | { kind: 'info'; title: string; message: string }
    | null
  >(null)
  /** 错误告知（替 window.alert）。 */
  const showError = useCallback((message: string) => { setDialog({ kind: 'info', title: '操作失败', message }) }, [])
  const [cursorPos, setCursorPos] = useState({ line: 1, column: 1 })
  /**
   * 切换文件 / 切换 Markdown 显示方式时把状态栏光标位置复位。
   *
   * 为什么必须有：`cursorPos` 只有 `onCursorChange` 一个写入者，而**预览态不渲染
   * MonacoEditor**（没有提供方），于是它保留着上一个 tab 的残值 —— README.md 只有
   * 1 行时状态栏仍显示「行 11, 列 2」（2026-10-22 实机截图）。PR #116 加了
   * 源码/分栏/预览三态切换后，预览态变多，撞见陈旧值的概率显著上升。
   * 复位成 1,1 而不是隐藏：状态栏位置稳定，且 1,1 对任何文件都成立。
   */
  useEffect(() => { setCursorPos({ line: 1, column: 1 }) }, [activePath, activeTab?.viewMode])
  /** 行尾格式（`LF` / `CRLF`，来自 Monaco model.getEOL()）。 */
  const [lineEnding, setLineEnding] = useState<'LF' | 'CRLF'>('LF')
  /**
   * 光标处符号与当前文件整词出现次数（`breadcrumb-nav.ts` 真数据；仅当前 `inmemory://` 模型内的整词计数，
   * 非跨文件引用投影——跨文件拿不到是因为模型未传 uri 且未开 eager model sync，详见 `breadcrumb-nav.ts`）。
   */
  const [symbolInfo, setSymbolInfo] = useState<{
    symbol: { name: string; line: number } | null
    refCount: WordOccurrenceCount | null
    occurrences: WordOccurrenceItem[]
    body: SymbolBodySnapshot | null
    word: string | null
  } | null>(null)
  /** 参考浏览器可见开关（F5 / 面包屑符号切换；稿面：右列出或收起引用列表，不改变编辑器宽度）。 */
  const [refPanelOpen, setRefPanelOpen] = useState(true)
  /** 底部上下文窗可见开关（F6 切换；光标进入函数体时自动展开，取不到函数体范围则不显示）。 */
  const [ctxPanelOpen, setCtxPanelOpen] = useState(true)
  /** 当前模型 Error 级诊断数（Monaco markers）。 */
  const [diagnosticsCount, setDiagnosticsCount] = useState(0)
  /** 面包屑回溯栈（真实光标落点历史）。 */
  const [navHistory, setNavHistory] = useState<NavHistoryState>({ entries: [], index: -1 })
  /** 最近一次真实入栈的时间戳（上下文窗「回溯 · 最近」时间文案用）。 */
  const [navLatestAt, setNavLatestAt] = useState<number | null>(null)
  /** git 状态摘要（`gitCore` RPC；拿不到 = null，对应文案降级省略）。 */
  const [gitSummary, setGitSummary] = useState<GitStatusSummary | null>(null)
  /** 稿面右侧动作组：「拆分编辑器」——本地真实并排拆分预览当前文件源码。 */
  const [splitEditor, setSplitEditor] = useState(false)
  /** tab 条 `+`（`QLOSG`）触发资源管理器新建输入行的信号。 */
  const [createRequestSignal, setCreateRequestSignal] = useState(0)
  /** Models of closed tabs to dispose (consumed once by MonacoEditor). */
  const [disposePaths, setDisposePaths] = useState<string[]>([])
  /**
   * 关闭外部只读预览 tab 时撤销 host 侧登记（视平面资源卫生）。
   * 只在关闭动作里调，不放进 setTabs 的 updater（StrictMode 会双调 updater）。
   */
  const releaseExternalTabs = useCallback((paths: readonly string[]) => {
    for (const path of paths) {
      if (isExternalPreviewPath(path)) void releaseExternalPreview(path).catch(() => {})
    }
  }, [releaseExternalPreview])
  /** 保存反馈（每次保存动作重置；「已保存」1.6s 后自动消失）。 */
  const [saveFeedback, setSaveFeedback] = useState<SaveFeedback>(null)
  const saveFeedbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flashSaveFeedback = useCallback((next: SaveFeedback, autoClearMs?: number) => {
    if (saveFeedbackTimer.current !== null) {
      clearTimeout(saveFeedbackTimer.current)
      saveFeedbackTimer.current = null
    }
    setSaveFeedback(next)
    if (autoClearMs !== undefined) {
      saveFeedbackTimer.current = setTimeout(() => {
        setSaveFeedback(null)
        saveFeedbackTimer.current = null
      }, autoClearMs)
    }
  }, [])
  useEffect(() => () => {
    if (saveFeedbackTimer.current !== null) clearTimeout(saveFeedbackTimer.current)
  }, [])

  // 文件树展开的目录（持久化 + tab 激活自动展开）。
  const [expandedDirs, setExpandedDirs] = useState<string[]>(persisted.expandedDirs ?? [])
  // 文件树刷新生成号（watch / 新建 / 删除 / 重命名后 bump → ExplorerPane 重载受影响目录）。
  const [treeRefreshGen, setTreeRefreshGen] = useState(0)

  useLayoutEffect(() => {
    projectStates.set(projectKey(projectRoot), { openTabs: tabs, tabs: tabs.map(t => t.path), activePath, expandedDirs, explorerWidth, explorerCollapsed })
  }, [projectStates, projectRoot, tabs, activePath, expandedDirs, explorerWidth, explorerCollapsed])

  // ── 持久化（tabs/activePath/explorerWidth/explorerCollapsed/expandedDirs） ──
  useEffect(() => {
    const state: PersistedEditorState = {
      tabs: tabs.filter(t => !isExternalPreviewPath(t.path)).map(t => t.path),
      activePath: activePath !== null && isExternalPreviewPath(activePath) ? null : activePath,
      explorerWidth,
      explorerCollapsed,
      expandedDirs,
    }
    try {
      localStorage.setItem(`${STORAGE_KEY}:${projectKey(projectRoot)}`, JSON.stringify(state))
    } catch {
      // localStorage 写失败（隐私模式）不影响功能
    }
  }, [projectRoot, tabs, activePath, explorerWidth, explorerCollapsed, expandedDirs])

  // ── 启动时恢复持久化的 tabs（内容从磁盘重载） ──
  const restoredRef = useRef(cached !== undefined)
  useEffect(() => {
    let disposed = false
    for (const tab of cached?.openTabs ?? []) {
      if (tab.diff !== undefined || tab.kind === 'image' || tab.kind === 'video') continue
      void readFile(tab.path).then(result => {
        if (disposed) return
        setTabs(prev => prev.map(current => {
          if (current.path !== tab.path) return current
          if (!result.ok || result.value === undefined) return { ...current, error: result.error?.message ?? '读取失败' }
          if (current.content !== current.savedContent) return result.value.content === current.content
            ? { ...current, savedContent: current.content, externalChanged: false, error: null }
            : { ...current, externalChanged: result.value.content !== current.savedContent }
          return { ...current, content: result.value.content, savedContent: result.value.content, error: null, externalChanged: false }
        }))
      }).catch(() => {})
    }
    return () => { disposed = true }
  }, [cached, readFile])
  useEffect(() => {
    if (restoredRef.current) return
    restoredRef.current = true
    // 合成 tab（对比 diff `diff://…` 与 Review 卡的改动 diff `reviewdiff://…`）都
    // **不能**持久化：它们的 `diff` 字段（两侧路径/内存原文）没有落盘，重启后按普通
    // 文件 tab 恢复会去 readFile 一个假路径，得到一个报错的坏 tab。
    // （早期只排除了 `diff://`，`reviewdiff://` 不以它开头，于是漏了 —— 用户已复现。）
    const paths = (persisted.tabs ?? [])
      .filter(p => !p.startsWith(DIFF_PATH_PREFIX) && !p.startsWith(REVIEW_DIFF_PREFIX) && !isExternalPreviewPath(p))
    if (paths.length === 0) return
    // 并发恢复所有 tab（内容 readFile 重载）；恢复的 tab 都是固定（非预览）。
    for (const path of paths) {
      const title = path.split('/').pop() ?? path
      const kind = previewKindFromPath(path)
      const placeholder: EditorTab = {
        path,
        title,
        content: '',
        savedContent: '',
        language: languageFromPath(path, 'plaintext'),
        error: null,
        externalChanged: false,
        preview: false,
        ...(kind !== null ? { kind, viewMode: 'preview' as const } : {}),
      }
      setTabs(prev => prev.some(t => t.path === path) ? prev : [...prev, placeholder])
      // 图片/视频是二进制——不 read（host 也会拒绝），内容恒空。
      if (kind === 'image' || kind === 'video') continue
      readFile(path).then((result) => {
        if (result.ok && result.value !== undefined) {
          setTabs(prev => prev.map(t => t.path === path
            ? { ...t, content: result.value!.content, savedContent: result.value!.content, language: result.value!.language || t.language }
            : t,
          ))
        } else {
          const msg = result.error?.message ?? '读取失败'
          setTabs(prev => prev.map(t => t.path === path ? { ...t, error: msg } : t))
        }
      }).catch((err) => {
        setTabs(prev => prev.map(t => t.path === path ? { ...t, error: String(err) } : t))
      })
    }
    // 有恢复的 tab → 点亮编辑器区域
    showEditor()
  }, [persisted.tabs, readFile, showEditor])

  /** Open a file tab (or switch to it if already open). Called by ExplorerPane click.
   *  `preview: true` = VS Code 预览语义（斜体临时 tab，替换已有预览位；编辑/双击 tab 固定）。 */
  const openFile = useCallback(async (path: string, opts?: { preview?: boolean; pin?: boolean }) => {
    const wantPreview = opts?.preview ?? false
    // 打开文件时自动点亮编辑器区域（取消默认隐藏）。
    showEditor()
    // Already open? Just activate；pin=true 同时取消预览态（双击树文件）。
    const existing = tabs.find(t => t.path === path)
    if (existing !== undefined && !isExternalPreviewPath(path)) {
      setActivePath(path)
      if (opts?.pin === true && existing.preview) {
        setTabs(prev => prev.map(t => t.path === path ? { ...t, preview: false } : t))
      }
      return
    }
    // Create a placeholder tab, then load content.
    const title = path.split('/').pop() ?? path
    const kind = previewKindFromPath(path)
    const newTab: EditorTab = {
      path,
      title,
      content: '',
      savedContent: '',
      language: languageFromPath(path, 'plaintext'),
      error: null,
      externalChanged: false,
      preview: wantPreview,
      ...(isExternalPreviewPath(path) ? { previewRevision: (existing?.previewRevision ?? 0) + 1 } : {}),
      ...(kind !== null ? { kind, viewMode: 'preview' as const } : {}),
    }
    // 预览位被顶替的旧 tab 也是一次「关闭」：外部预览令牌一并撤销
    // （否则「单预览位替换」会让登记只增不减）。
    if (wantPreview) releaseExternalTabs(tabs.filter(t => t.preview && t.path !== path).map(t => t.path))
    setTabs(prev => {
      // 预览 tab 替换已有预览位（VS Code 单预览语义）。
      const base = wantPreview ? prev.filter(t => !t.preview) : prev
      return [...base.filter(t => t.path !== path), newTab]
    })
    setActivePath(path)
    // 图片/视频是二进制——不 read（host 端对二进制扩展名也直接拒绝），
    // 内容恒空，预览组件自取（图片 readBinary / 视频 /corumfs URL）。
    if (kind === 'image' || kind === 'video') return
    try {
      const result = await readFile(path)
      if (result.ok && result.value !== undefined) {
        setTabs(prev => prev.map(t => t.path === path
          ? { ...t, content: result.value!.content, savedContent: result.value!.content, language: result.value!.language || t.language, externalChanged: false }
          : t,
        ))
      } else {
        const msg = result.error?.message ?? '读取失败'
        setTabs(prev => prev.map(t => t.path === path ? { ...t, error: msg } : t))
      }
    } catch (err) {
      setTabs(prev => prev.map(t => t.path === path ? { ...t, error: String(err) } : t))
    }
  }, [tabs, readFile, showEditor, releaseExternalTabs])

  // ── 面包屑回溯历史 / git 状态摘要（依赖 openFile / treeRefreshGen，放在其声明之后） ──
  // 注意：仅在「切文件 / 光标停稳 >300ms」时记一次落点，避免逐字符移动把栈刷满。
  const navSuppressRef = useRef(false)
  useEffect(() => {
    if (activePath === null || navSuppressRef.current) return
    const timer = setTimeout(() => {
      if (!navSuppressRef.current) {
        const at = Date.now()
        setNavLatestAt(at)
        setNavHistory(prev => pushNavHistory(prev, { path: activePath, line: cursorPos.line, column: cursorPos.column }))
      }
    }, 300)
    return () => clearTimeout(timer)
  }, [activePath, cursorPos.line, cursorPos.column])

  // F5 切换参考浏览器、F6 切换底部上下文窗（稿面交互整理：「F5 / F6 切换参考与上下文」）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F5' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        setRefPanelOpen(v => !v)
      } else if (e.key === 'F6' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        setCtxPanelOpen(v => !v)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const jumpNavHistory = useCallback((delta: -1 | 1) => {
    const next = stepNavHistory(navHistory, delta)
    if (next === navHistory) return
    const entry = next.entries[next.index]
    setNavHistory(next)
    if (entry === undefined) return
    navSuppressRef.current = true
    setCursorPos({ line: entry.line, column: entry.column })
    if (entry.path !== activePath) {
      void openFile(entry.path, { pin: true }).then(() => {
        requestAnimationFrame(() => { getCorumMonacoInstance()?.revealLine?.(entry.line) })
      }).finally(() => { setTimeout(() => { navSuppressRef.current = false }, 120) })
    } else {
      getCorumMonacoInstance()?.revealLine?.(entry.line)
      setTimeout(() => { navSuppressRef.current = false }, 80)
    }
  }, [navHistory, activePath, openFile])
  useEffect(() => {
    let disposed = false
    const load = (): void => {
      void fetchGitStatusSummary(projectRoot).then(s => { if (!disposed) setGitSummary(s) })
    }
    load()
    const timer = setInterval(load, 15000)
    return () => { disposed = true; clearInterval(timer) }
  }, [projectRoot, treeRefreshGen])

  const languageLabel = (() => {
    switch (activeTab?.language) {
      case 'typescript': return 'TypeScript'
      case 'javascript': return 'JavaScript'
      case 'json': return 'JSON'
      case 'markdown': return 'Markdown'
      case 'css': return 'CSS'
      case 'html': return 'HTML'
      case 'python': return 'Python'
      case 'rust': return 'Rust'
      case 'go': return 'Go'
      case 'plaintext': return 'Plain Text'
      default: return activeTab?.language ?? 'Plain Text'
    }
  })()

  const openContentDiff = useCallback(async (
    input: { path: string; originalContent: string; modifiedContent?: string | undefined; note?: string | undefined },
  ) => {
    showEditor()
    const { path, originalContent, modifiedContent, note } = input
    // 合成键带上内容长度：同一文件再次点击且重建结果变化时应开新 tab 而不是
    // 复用旧内容（monaco 模型在 mount 时一次性建立，不随 props 更新）。
    // 右侧内容长度也进键：同一路径的「改后」在 worktree 回收前后会从「读不到」变成
    // 「git 里的真内容」，不进键就会复用那个已经渲染成「（无法读取 …）」的旧 tab。
    const key = `${REVIEW_DIFF_PREFIX}${path}::${originalContent.length}::${modifiedContent?.length ?? 'disk'}`
    const existing = tabs.find(t => t.path === key)
    if (existing !== undefined) {
      setActivePath(key)
      return
    }
    const name = path.split('/').pop() ?? path
    const newTab: EditorTab = {
      path: key,
      title: `${name} ↔`,
      content: '',
      savedContent: '',
      language: languageFromPath(path, 'plaintext'),
      error: null,
      externalChanged: false,
      preview: false,
      diff: {
        original: `${path}（本轮改动前）`,
        modified: path,
        originalContent,
        ...modifiedContent === undefined ? {} : { modifiedContent },
      },
      ...note !== undefined ? { diffNote: note } : {},
    }
    setTabs(prev => [...prev, newTab])
    setActivePath(key)
  }, [tabs, showEditor])

  // 把 openFile / openContentDiff 暴露给 index.ts（corumEditor 服务的调用入口；
  // 写入触发 pending 认领）。同 bundle 内 ref 直通，非跨 bundle 共享可变状态，
  // 不违反 cordis 红线。
  useEffect(() => {
    editorApi.openFile = openFile
    editorApi.openContentDiff = openContentDiff
    editorApi.toggleExplorer = onToggleExplorerCollapsed
    return () => { editorApi.openFile = null; editorApi.openContentDiff = null; editorApi.toggleExplorer = null }
  }, [editorApi, openFile, openContentDiff, onToggleExplorerCollapsed])

  /**
   * diff 布局偏好：左右并排（true）还是内联单栏（false）。
   * 持久化在 localStorage —— 与 tab 无关的编辑器级偏好，刷新/重启后保持。
   * 默认**并排**（2026-09-11 用户定调：切到左右视图对比）。
   */
  const [diffSideBySide, setDiffSideBySide] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem(DIFF_SIDE_BY_SIDE_KEY)
      return raw === null ? true : raw === '1'
    } catch { return true }
  })
  useEffect(() => {
    try { localStorage.setItem(DIFF_SIDE_BY_SIDE_KEY, diffSideBySide ? '1' : '0') } catch { /* 容量满等：退回会话内记忆 */ }
  }, [diffSideBySide])

  /** 固定预览 tab（双击 tab / 编辑后 / 双击树文件）。 */
  const pinTab = useCallback((path: string) => {
    setTabs(prev => prev.map(t => t.path === path && t.preview ? { ...t, preview: false } : t))
  }, [])

  /** 源码 ⟷ 预览切换（md/svg tab；VS Code Ctrl+Shift+V 语义）。 */
  const toggleViewMode = useCallback((path: string) => {
    setTabs(prev => prev.map(t => t.path === path && (t.kind === 'markdown' || t.kind === 'svg')
      ? { ...t, viewMode: t.viewMode === 'preview' ? 'source' : 'preview' }
      : t,
    ))
  }, [])

  /** 打开 diff tab（VS Code「与已选项目比较」）：只读双侧 diff，内容立即从
   *  磁盘读取。已存在同对 tab 则激活。 */
  const openDiffTab = useCallback(async (original: string, modified: string) => {
    showEditor()
    const path = diffTabPath(original, modified)
    if (tabs.some(t => t.path === path)) {
      setActivePath(path)
      return
    }
    const nameA = original.split('/').pop() ?? original
    const nameB = modified.split('/').pop() ?? modified
    const newTab: EditorTab = {
      path,
      title: `${nameA} ↔ ${nameB}`,
      content: '',
      savedContent: '',
      language: languageFromPath(modified, 'plaintext'),
      error: null,
      externalChanged: false,
      preview: false,
      diff: { original, modified },
    }
    setTabs(prev => [...prev, newTab])
    setActivePath(path)
    // 读两侧内容（原文=original，新文=modified）。失败标 error。
    try {
      const [ra, rb] = await Promise.all([readFile(original), readFile(modified)])
      if (!ra.ok || ra.value === undefined) throw new Error(`无法读取 ${original}：${ra.error?.message ?? '未知'}`)
      if (!rb.ok || rb.value === undefined) throw new Error(`无法读取 ${modified}：${rb.error?.message ?? '未知'}`)
      // diff tab 内容不由 content 字段驱动（DiffViewer 直接 readFile），此处仅占位语言。
      setTabs(prev => prev.map(t => t.path === path ? { ...t, language: rb.value!.language || t.language } : t))
    } catch (err) {
      setTabs(prev => prev.map(t => t.path === path ? { ...t, error: String(err) } : t))
    }
  }, [tabs, readFile, showEditor])

  /**
   * 打开「改动前后」diff tab（Review 卡点击文件行）。
   *
   * 与 openDiffTab 的区别：左侧不是磁盘文件，而是 host 侧逆序反推重建出的原文
   * （来自 host 影子 git 仓库 corumReview/fileBefore —— 轮次起始状态都提交过，故精确）。
   * 右侧仍是磁盘当前文件，所以只需要 `path` 一个路径。
   *
   * `note` 非空表示重建不完整（该文件被整文件覆盖写过等），作为横幅提示如实
   * 告知用户「左侧是尽力重建、可能不等于会话开始时的内容」。
   */
  /** Close a tab. If dirty, confirm first (save / discard / cancel). */
  const closeTab = useCallback((path: string) => {
    const doClose = (): void => {
      setTabs(prev => {
        const idx = prev.findIndex(t => t.path === path)
        if (idx < 0) return prev
        const next = prev.filter(t => t.path !== path)
        // If closing the active tab, switch to the neighbour.
        if (activePath === path) {
          const neighbour = next[idx] ?? next[idx - 1] ?? null
          setActivePath(neighbour?.path ?? null)
        }
        return next
      })
      // Release the Monaco model for the closed tab (undo stack is dropped with it).
      setDisposePaths([path])
      // 外部只读预览：关 tab 即撤销 host 侧登记（否则令牌与进程同寿、登记只增不减）。
      releaseExternalTabs([path])
    }
    const tab = tabs.find(t => t.path === path)
    if (tab === undefined) return
    if (tab.content !== tab.savedContent) {
      setDialog({
        kind: 'confirm',
        title: '关闭标签页',
        message: `「${tab.title}」有未保存的修改。`,
        warning: '关闭将丢弃这些修改。',
        confirmLabel: '仍要关闭',
        danger: true,
        onConfirm: doClose,
      })
      return
    }
    doClose()
  }, [tabs, activePath])

  /** Update content when the user types in Monaco (dirty = differs from disk baseline).
   *  编辑预览 tab → 自动固定（VS Code 语义）。 */
  const onContentChange = useCallback((newContent: string) => {
    if (activePath === null || isExternalPreviewPath(activePath)) return
    setTabs(prev => prev.map(t => {
      if (t.path !== activePath) return t
      if (t.content === newContent) return t
      return { ...t, content: newContent, externalChanged: false, preview: false }
    }))
  }, [activePath])

  /** Save the active file (⌘S). */
  const saveActive = useCallback(async () => {
    if (activeTab === null || activeTab.diff !== undefined || isExternalPreviewPath(activeTab.path)) return
    if (activeTab.content === activeTab.savedContent) {
      flashSaveFeedback({ kind: 'saved' }, 1600)
      return
    }
    flashSaveFeedback({ kind: 'saving' })
    try {
      const result = await writeFile(activeTab.path, activeTab.content)
      if (result.ok) {
        setTabs(prev => prev.map(t => t.path === activeTab.path ? { ...t, savedContent: activeTab.content, externalChanged: false } : t))
        flashSaveFeedback({ kind: 'saved' }, 1600)
      } else {
        const msg = result.error?.message ?? '未知错误'
        console.error('[editor] 保存失败', activeTab.path, msg)
        flashSaveFeedback({ kind: 'failed', message: msg })
      }
    } catch (err) {
      console.error('[editor] 保存异常', activeTab.path, err)
      flashSaveFeedback({ kind: 'failed', message: String(err) })
    }
  }, [activeTab, writeFile, flashSaveFeedback])

  // ⌘S keyboard shortcut for save. Monaco 编辑器内由 Monaco keybinding service
  // 处理（MonacoEditor 注册 addCommand）；编辑器外（文件树聚焦等）由本 window
  // 监听兜底。capture 阶段拦 ⌘S 不影响 Monaco 的其他 ⌘ 组合键（只 match 's'）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault()
        void saveActive()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [saveActive])

  // 编辑器快捷键兜底：Monaco keybinding service 只在编辑器 focus 时响应。
  // 编辑器未 focus（文件树/侧栏聚焦）时，常用编辑快捷键（⌘F 查找 / ⌘Z 撤销 /
  // ⌘⇧Z 重做）应自动 focus 编辑器再放行（VS Code 行为：这些命令全局可用）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 编辑器已 focus → Monaco 自己处理，不干预。
      const monacoHost = document.querySelector('[data-monaco-editor]')
      if (monacoHost !== null && monacoHost.contains(document.activeElement)) return
      const isEditorCmd = (e.metaKey || e.ctrlKey) && !e.altKey && (
        e.key === 'f' ||           // ⌘F 查找
        (e.key === 'z' && !e.shiftKey) ||  // ⌘Z 撤销
        (e.key === 'z' && e.shiftKey) ||   // ⌘⇧Z 重做
        e.key === 'a'              // ⌘A 全选
      )
      if (!isEditorCmd) return
      // 有打开的文件才兜底（空态无编辑器实例）。
      if (activeTabRef.current === null) return
      e.preventDefault()
      // focus 编辑器 + 直接触发 Monaco command（keydown 已派发完，Monaco 接不到
      // 同一事件；用 editor.trigger 走 command 层，语义与 keybinding 一致）。
      const editContext = monacoHost?.querySelector('.native-edit-context, textarea.inputarea') as HTMLElement | null
      editContext?.focus()
      // P2-1：同 bundle 模块引用桥（替代 window.__corumMonacoEditor）。
      const monacoInstance = getCorumMonacoInstance()
      if (monacoInstance !== undefined) {
        const cmd = e.key === 'f' ? 'actions.find' : e.key === 'z' && !e.shiftKey ? 'undo' : e.key === 'z' && e.shiftKey ? 'redo' : 'editor.action.selectAll'
        monacoInstance.trigger('keyboard', cmd)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // activeTab ref（快捷键兜底判空态用，避免闭包捕获陈旧值）
  const activeTabRef = useRef(activeTab)
  activeTabRef.current = activeTab

  // 切文件立即清空上一文件的符号/函数体快照（Monaco 去抖 120ms 内不拿旧文件数据画上下文窗）。
  useEffect(() => { setSymbolInfo(null) }, [activePath])

  // ── fs watch：启动 + 主路径 $on 推送；变更 → 树刷新 + tab 外部变更检测 ──
  // tabsRef 避免闭包捕获陈旧 tabs
  const tabsRef = useRef(tabs)
  tabsRef.current = tabs
  // 「未保存改动」查询面（设置中心默认会话目录迁移前检查）：闭包包住 tabsRef，
  // 读到的永远是当前 tabs（含非活动 tab 与已保存/未保存对比）。
  useEffect(() => {
    editorApi.hasUnsavedChanges = () => hasUnsavedEditorTabs(tabsRef.current)
    return () => { editorApi.hasUnsavedChanges = null }
  }, [editorApi])
  useEffect(() => {
    void startWatch()
    // 变更处理（$on 推送帧）：树局部刷新 + 已打开 tab 的外部变更检测
    // （未 dirty 自动重载 / 已 dirty 状态栏标「磁盘已更改」）。
    const applyChanges = (changes: { path: string; kind: 'rename' | 'change' }[]): void => {
      if (changes.length === 0) return
      setTreeRefreshGen(g => g + 1)
      // 已打开 tab 的外部变更检测
      for (const change of changes) {
        const p = change.path
        const tab = tabsRef.current.find(t => t.path === p)
        if (tab === undefined) continue
        if (tab.content === tab.savedContent) {
          // 未 dirty → 自动重载磁盘内容（图片/视频 tab 无文本内容，跳过）
          if (tab.kind === 'image' || tab.kind === 'video') continue
          readFile(p).then((r) => {
            if (r.ok && r.value !== undefined) {
              setTabs(prev => prev.map(t => t.path === p
                ? { ...t, content: r.value!.content, savedContent: r.value!.content, language: r.value!.language || t.language, externalChanged: false }
                : t,
              ))
            }
          }).catch(() => { /* 文件可能已被删除，忽略 */ })
        } else {
          // dirty → 标记外部变更（状态栏警告，不覆盖用户编辑）
          setTabs(prev => prev.map(t => t.path === p ? { ...t, externalChanged: true } : t))
        }
      }
    }

    // 统一事件中心推送路径（唯一）：host corumFs 在 watcher 去抖回调 emit 批量
    // changes → 官方 forwarded-Remote-event 通道 → 本 listener（真实推送）。
    // 三期删 2s poll 降级兜底（host/renderer 同一构建产物，「旧 host 不 emit」
    // 永不发生；观测面 window.__corumEventStats）。
    let disposed = false
    const disposePush = onFileChanged(({ changes }) => {
      if (disposed) return
      applyChanges(changes)
    })

    // 断链补帧（文件侧）：连接 generation 变化（重连）后，把「断链窗口内错过的
    // corum/file/changed 帧」用一次全量补读替代——整树刷新 + 重读所有已打开文本
    // tab（dirty 的只标外部变更，不覆盖编辑）。generation 是官方连接服务的
    // 握手代际源（每次重连 +1）。
    let lastGeneration = explorer.generation.getSnapshot()
    const disposeGeneration = explorer.generation.subscribe(() => {
      const next = explorer.generation.getSnapshot()
      if (next === lastGeneration) return
      lastGeneration = next
      if (disposed) return
      applyChanges(tabsRef.current
        .filter(t => t.kind !== 'image' && t.kind !== 'video')
        .map(t => ({ path: t.path, kind: 'change' as const })))
    })

    return () => {
      disposed = true
      disposePush()
      disposeGeneration()
    }
  }, [startWatch, readFile, onFileChanged, explorer.generation])

  // Sash drag (resource manager width).
  const sashDragWidth = useRef(EXPLORER_DEFAULT_WIDTH)
  sashDragWidth.current = explorerWidth
  const onSashMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    let origin = e.clientX
    // 拖动手势开始时吸附一次（避免历史持久化宽度超过新上限）。
    const style = document.createElement('style')
    style.textContent = '* { cursor: col-resize !important; user-select: none !important; -webkit-user-select: none !important; }'
    document.head.appendChild(style)
    const onMove = (ev: MouseEvent) => {
      ev.preventDefault()
      const delta = ev.clientX - origin
      origin = ev.clientX
      const next = Math.min(EXPLORER_MAX_WIDTH, Math.max(EXPLORER_MIN_WIDTH, sashDragWidth.current - delta))
      sashDragWidth.current = next
      setExplorerWidth(next)
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove, true)
      window.removeEventListener('mouseup', onUp, true)
      style.remove()
    }
    window.addEventListener('mousemove', onMove, true)
    window.addEventListener('mouseup', onUp, true)
  }, [])

  // The Monaco model for the active tab.
  const monacoFile = useMemo(() => {
    if (activeTab === null) return null
    return {
      path: activeTab.path,
      value: activeTab.content,
      language: activeTab.language,
    }
  }, [activeTab])

  const activeDirty = activeTab !== null && activeTab.content !== activeTab.savedContent
  const addSelectedCode = useCallback((selection: EditorSelection) => {
    if (activeTab === null) return
    const absolute = `${projectRoot.replace(/\\/g, '/').replace(/\/+$/, '')}/${activeTab.path.replace(/^\/+/, '')}`
    void addSelectionToConversation(absolute, selection).then(result => {
      if (!result.ok) showError(result.error ?? '无法添加代码引用')
    }).catch(error => showError(String(error)))
  }, [projectRoot, activeTab, addSelectionToConversation, showError])
  const comparisonTabs = tabs.filter(tab => tab.diff !== undefined)
  const [showComparisons, setShowComparisons] = useState(true)

  // ── 文件树联动回调 ──
  /** 新建文件（tree-header 钮 / 右键菜单）：父目录下创建空文件并打开。 */
  const onCreateFile = useCallback(async (parentDir: string, name: string) => {
    const path = parentDir === '/' ? `/${name}` : `${parentDir}/${name}`
    const result = await writeFile(path, '')
    if (result.ok) {
      setTreeRefreshGen(g => g + 1)
      // 新文件直接打开
      void openFile(path)
    } else {
      console.error('[explorer] 新建文件失败', path, result.error?.message)
      showError(`新建文件失败：${result.error?.message ?? '未知错误'}`)
    }
  }, [writeFile, openFile, showError])

  /** 新建文件夹。 */
  const onCreateFolder = useCallback(async (parentDir: string, name: string) => {
    const path = parentDir === '/' ? `/${name}` : `${parentDir}/${name}`
    const result = await mkdirp(path)
    if (result.ok) {
      setTreeRefreshGen(g => g + 1)
    } else {
      console.error('[explorer] 新建文件夹失败', path, result.error?.message)
      showError(`新建文件夹失败：${result.error?.message ?? '未知错误'}`)
    }
  }, [mkdirp, showError])

  /** 删除文件/文件夹。若文件已打开，关闭其 tab。 */
  const onDeletePath = useCallback(async (path: string, isDir: boolean) => {
    const name = path.split('/').pop() ?? path
    const doDelete = async (): Promise<void> => {
      const result = await deletePath(path)
      if (result.ok) {
        setTreeRefreshGen(g => g + 1)
        // 已打开的 tab（含目录下所有文件）关闭
        const closed = tabs.filter(t => t.path === path || t.path.startsWith(`${path}/`))
        releaseExternalTabs(closed.map(t => t.path))
        setTabs(prev => {
          const toClose = prev.filter(t => t.path === path || t.path.startsWith(`${path}/`))
          if (toClose.length > 0) {
            setDisposePaths(toClose.map(t => t.path))
            const remaining = prev.filter(t => !(t.path === path || t.path.startsWith(`${path}/`)))
            if (activePath !== null && !remaining.some(t => t.path === activePath)) {
              setActivePath(remaining[remaining.length - 1]?.path ?? null)
            }
            return remaining
          }
          return prev
        })
      } else {
        console.error('[explorer] 删除失败', path, result.error?.message)
        showError(`删除失败：${result.error?.message ?? '未知错误'}`)
      }
    }
    setDialog({
      kind: 'confirm',
      title: `删除${isDir ? '文件夹' : '文件'}`,
      message: `确定删除${isDir ? '文件夹' : '文件'}「${name}」？`,
      ...(isDir ? { warning: '目录内所有内容将被删除。' } : {}),
      confirmLabel: '删除',
      danger: true,
      onConfirm: () => { void doDelete() },
    })
  }, [deletePath, activePath, showError, tabs, releaseExternalTabs])

  /** 重命名文件/文件夹（newName = 新文件名，同目录改名）。已打开 tab 路径同步更新。 */
  const onRenamePath = useCallback(async (from: string, newName: string) => {
    const parent = from.slice(0, from.lastIndexOf('/'))
    const to = parent === '' ? `/${newName}` : `${parent}/${newName}`
    if (to === from) return
    await movePath(from, to)
  }, [renamePath])

  /** 复制文件/文件夹（VS Code「复制」+「粘贴」：同目录自动加「 副本」后缀，
   *  冲突再递增「 副本 2」…）。实现 = read + write（文本级复制；目录暂不支持
   *  递归复制——host 侧无 cp RPC，目录粘贴走 rename 分支不适用）。 */
  const onCopyPath = useCallback(async (from: string, toDir: string) => {
    const name = from.split('/').pop() ?? ''
    const dot = name.lastIndexOf('.')
    const stem = dot > 0 ? name.slice(0, dot) : name
    const ext = dot > 0 ? name.slice(dot) : ''
    const fromDir = from.slice(0, from.lastIndexOf('/')) || '/'
    const join = (n: string) => toDir === '/' ? `/${n}` : `${toDir}/${n}`
    // 同目录 → 「 副本」；跨目录 → 原名
    const candidate = toDir === fromDir ? join(`${stem} 副本${ext}`) : join(name)
    const readResult = await readFile(from)
    if (!readResult.ok || readResult.value === undefined) {
      showError(`复制失败：无法读取源文件（${readResult.error?.message ?? '未知错误'}）`)
      return
    }
    const result = await writeFile(candidate, readResult.value.content)
    if (result.ok) {
      setTreeRefreshGen(g => g + 1)
    } else {
      showError(`复制失败：${result.error?.message ?? '未知错误'}`)
    }
  }, [readFile, writeFile, showError])

  /** 「复制路径」数据源：corumFs/absolutePath RPC 取真实绝对路径。 */
  const getAbsolutePath = useCallback(async (path: string): Promise<string | null> => {
    const result = await absolutePath(path)
    if (result.ok && result.value !== undefined) return result.value.absolutePath
    showError(`无法获取绝对路径：${result.error?.message ?? '未知错误'}`)
    return null
  }, [absolutePath, showError])

  /** 「在 Finder 中显示」：corumFs/reveal RPC（host 侧 macOS `open -R`）。 */
  const revealInFinder = useCallback((path: string) => {
    void revealPath(path).then((result) => {
      if (!result.ok) showError(`无法在 Finder 中显示：${result.error?.message ?? '未知错误'}`)
    })
  }, [revealPath, showError])

  /** 「添加到对话」：把文件以 @引用 形式加入当前会话草稿（conversation
   *  cordis service 注入面直通；与手打 @-mention 同构，agent 侧读文件）。 */
  const onAddToChat = useCallback((path: string) => {
    const result = addToConversation(path)
    if (!result.ok) {
      showError(`添加到对话失败：${result.error ?? '未知错误'}`)
    }
  }, [addToConversation, showError])

  /** 移动路径（跨目录拖拽 / 同目录重命名共用）。to = 完整目标路径。 */
  const movePath = useCallback(async (from: string, to: string) => {
    if (to === from) return
    const result = await renamePath(from, to)
    if (result.ok) {
      setTreeRefreshGen(g => g + 1)
      const newTitle = to.split('/').pop() ?? to
      // 已打开 tab 路径同步（含目录下所有文件）
      setTabs(prev => prev.map(t => {
        if (t.path === from) {
          return { ...t, path: to, title: newTitle }
        }
        if (t.path.startsWith(`${from}/`)) {
          const newPath = to + t.path.slice(from.length)
          return { ...t, path: newPath, title: newPath.split('/').pop() ?? t.title }
        }
        return t
      }))
      setActivePath(prev => {
        if (prev === from) return to
        if (prev !== null && prev.startsWith(`${from}/`)) return to + prev.slice(from.length)
        return prev
      })
    } else {
      console.error('[explorer] 移动失败', from, '→', to, result.error?.message)
      showError(`移动失败：${result.error?.message ?? '未知错误'}`)
    }
  }, [renamePath, showError])

  /** tab 激活 → 文件树自动展开父级目录。 */
  useEffect(() => {
    if (activePath === null || isExternalPreviewPath(activePath)) return
    // 自动展开所有父级目录
    const parts = activePath.split('/').filter(Boolean)
    const parents: string[] = []
    for (let i = 1; i < parts.length; i++) {
      parents.push('/' + parts.slice(0, i).join('/'))
    }
    setExpandedDirs(prev => {
      const missing = parents.filter(p => !prev.includes(p))
      return missing.length > 0 ? [...prev, ...missing] : prev
    })
  }, [activePath])

  // ── tab 拖拽排序 + 右键菜单 ──
  const [dragTabPath, setDragTabPath] = useState<string | null>(null)
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; path: string } | null>(null)
  // 右键菜单全局关闭
  useEffect(() => {
    if (tabMenu === null) return
    const onDown = () => setTabMenu(null)
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setTabMenu(null) }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', onDown)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onDown)
    }
  }, [tabMenu])

  /** 关闭其他 tab（保留指定 path + activePath）。 */
  const closeOtherTabs = useCallback((keepPath: string) => {
    const closing = tabs.filter(t => t.path !== keepPath && !(t.content !== t.savedContent))
    // dirty tab 不自动关（避免丢修改）——只关干净的
    if (closing.length > 0) {
      setDisposePaths(closing.map(t => t.path))
      releaseExternalTabs(closing.map(t => t.path))
    }
    setTabs(prev => prev.filter(t => t.path === keepPath || t.content !== t.savedContent))
  }, [tabs, releaseExternalTabs])

  /** 关闭右侧所有干净 tab。 */
  const closeTabsToRight = useCallback((path: string) => {
    const idx = tabs.findIndex(t => t.path === path)
    if (idx >= 0) {
      const right = tabs.slice(idx + 1).filter(t => !(t.content !== t.savedContent))
      if (right.length > 0) {
        setDisposePaths(right.map(t => t.path))
        releaseExternalTabs(right.map(t => t.path))
      }
      setTabs(prev => prev.filter((t, i) => i <= idx || t.content !== t.savedContent))
    }
    if (activePath !== null) {
      // active 在右侧被关 → 激活当前 path
      setActivePath(prev => {
        const stillThere = tabs.find(t => t.path === prev)
        if (stillThere === undefined) return prev
        return prev
      })
    }
  }, [tabs, activePath, releaseExternalTabs])

  /** 关闭所有干净 tab。 */
  const closeAllTabs = useCallback(() => {
    const closing = tabs.filter(t => !(t.content !== t.savedContent))
    const remaining = tabs.filter(t => t.content !== t.savedContent)
    if (closing.length > 0) {
      setDisposePaths(closing.map(t => t.path))
      releaseExternalTabs(closing.map(t => t.path))
    }
    setTabs(remaining)
    if (activePath !== null && !remaining.some(t => t.path === activePath)) {
      setActivePath(remaining[remaining.length - 1]?.path ?? null)
    }
  }, [tabs, activePath, releaseExternalTabs])

  // 参考浏览器（当前文件内整词引用，跨文件拿不到 ⇒ 只有当前文件一组）与底部上下文窗（当前符号完整函数体）派生数据。
  const refOccurrences = symbolInfo?.occurrences ?? []
  const refSymbolName = symbolInfo?.word ?? ''
  const isPlainCodeTab = activeTab !== null && activeTab.diff === undefined && activeTab.kind === undefined && !isExternalPreviewPath(activeTab.path)
  const showReferenceBrowser = refPanelOpen && isPlainCodeTab && refSymbolName !== '' && refOccurrences.length > 0
  const contextBody = isPlainCodeTab ? symbolInfo?.body ?? null : null
  const showContextWindow = ctxPanelOpen && contextBody !== null

  return (
    <div className={css.column} data-code-editor-column="" data-editor-project={projectRoot}>
      {browserOpen && <BrowserPanel onClose={onBrowserClose} {...(browserUrl === null ? {} : { initialUrl: browserUrl })} />}
      {!browserOpen && (
      <div className={css.mainRow}>
      <div className={css.editorMain}>
        {/* Editor Tabs（溢出横向滚动；tab 可拖拽排序；预览 tab 斜体） */}
        <div className={css.tabs}>
          <div className={css.tabList} aria-label="已打开的文件">
          {tabs.map((tab) => {
            const dirty = tab.content !== tab.savedContent
            return (
              <div
                key={tab.path}
                className={`${css.tab}${tab.path === activePath ? ` ${css.tabActive}` : ''}${tab.preview ? ` ${css.tabPreview}` : ''}${dragTabPath === tab.path ? ` ${css.tabDragging}` : ''}`}
                data-tab-active={tab.path === activePath || undefined}
                data-editor-tab={tab.path}
                title={isExternalPreviewPath(tab.path) ? tab.title : tab.path}
                draggable
                onDragStart={(e) => {
                  setDragTabPath(tab.path)
                  e.dataTransfer.effectAllowed = 'move'
                  e.dataTransfer.setData('text/plain', tab.path)
                }}
                onDragEnd={() => setDragTabPath(null)}
                onDragOver={(e) => {
                  if (dragTabPath !== null && dragTabPath !== tab.path) {
                    e.preventDefault()
                    e.dataTransfer.dropEffect = 'move'
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  if (dragTabPath === null || dragTabPath === tab.path) return
                  setTabs(prev => {
                    const fromIdx = prev.findIndex(t => t.path === dragTabPath)
                    const toIdx = prev.findIndex(t => t.path === tab.path)
                    if (fromIdx < 0 || toIdx < 0) return prev
                    const next = [...prev]
                    const [moved] = next.splice(fromIdx, 1)
                    next.splice(toIdx, 0, moved)
                    return next
                  })
                  setDragTabPath(null)
                }}
                onClick={() => setActivePath(tab.path)}
                onDoubleClick={() => pinTab(tab.path)}
                onAuxClick={(e) => {
                  // Middle-click closes the tab (VS Code semantics).
                  if (e.button === 1) {
                    e.preventDefault()
                    closeTab(tab.path)
                  }
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  setTabMenu({ x: e.clientX, y: e.clientY, path: tab.path })
                }}
              >
                <span className={css.tabFileIcon}><FileTypeIcon name={tab.title} size={12} /></span>
                <span className={css.tabTitle}>{tab.title}</span>
                {dirty && <span className={css.tabDirty} aria-label="未保存" />}
                {(tab.kind === 'markdown' || tab.kind === 'svg') && (
                  <button
                    type="button"
                    className={css.tabViewModeBtn}
                    title={tab.viewMode === 'preview' ? '查看源码' : '预览'}
                    onClick={(e) => { e.stopPropagation(); toggleViewMode(tab.path) }}
                  >
                    {tab.viewMode === 'preview' ? <Code size={11} strokeWidth={2} /> : <Eye size={11} strokeWidth={2} />}
                  </button>
                )}
                <button
                  type="button"
                  className={css.tabCloseBtn}
                  title="关闭"
                  onClick={(e) => { e.stopPropagation(); closeTab(tab.path) }}
                >
                  <X size={11} strokeWidth={1.8} />
                </button>
              </div>
            )
          })}
          </div>
          {/* btn-add（`QLOSG`）：新建文件入口（通过资源管理器根目录新建行；折叠时先展开资源管理器）。 */}
          <button
            type="button"
            className={css.btnAdd}
            aria-label="新建文件"
            title="新建文件"
            onClick={() => {
              if (explorerCollapsed) onToggleExplorerCollapsed(true)
              setCreateRequestSignal(n => n + 1)
            }}
          >
            <Plus size={13} strokeWidth={1.8} />
          </button>
          <div className={css.editorActions}>
            {/* u8oIUD 三动作：`columns-2` 拆分编辑器 / `panel-bottom` 终端面板 / `panel-right-close` 收起资源管理器 */}
            <button
              type="button"
              className={css.editorAction}
              aria-label={splitEditor ? '取消左右分栏' : '拆分编辑器'}
              aria-pressed={splitEditor}
              title={splitEditor ? '取消左右分栏' : '拆分编辑器'}
              disabled={activeTab === null || activeTab.diff !== undefined || activeTab.kind === 'image' || activeTab.kind === 'video' || activeTab.kind === 'svg'}
              onClick={() => setSplitEditor(v => !v)}
            >
              <Columns2 size={15} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className={css.editorAction}
              aria-label="终端面板"
              title="终端面板（当前 celer 面板容器未挂载底部终端，暂不可用）"
              disabled
            >
              <PanelBottom size={15} strokeWidth={1.8} />
            </button>
            {/* `JZbkt`：唤出资源管理器只在资源管理器收起态出现在 tab-actions 第 3 位；
                收起钮按稿面 `w3WL0` 放在资源管理器头内最后一位。 */}
            {explorerCollapsed && (
              <button
                type="button"
                className={`${css.editorAction} ${css.btnOpenExplorer}`}
                aria-label="唤出资源管理器"
                title="唤出资源管理器"
                onClick={() => { onToggleExplorerCollapsed(true) }}
              >
                <PanelRightOpen size={15} strokeWidth={1.8} />
              </button>
            )}
          </div>
        </div>
        {/* tab 右键菜单（自绘玻璃菜单，fixed 定位） */}
        {tabMenu !== null && (
          <div className={css.tabContextMenu} style={{ left: tabMenu.x, top: tabMenu.y }} onMouseDown={(e) => e.stopPropagation()}>
            <button type="button" className={css.tabMenuItem} onClick={() => { closeTab(tabMenu.path); setTabMenu(null) }}>关闭</button>
            <button type="button" className={css.tabMenuItem} onClick={() => { closeOtherTabs(tabMenu.path); setTabMenu(null) }}>关闭其他</button>
            <button type="button" className={css.tabMenuItem} onClick={() => { closeTabsToRight(tabMenu.path); setTabMenu(null) }}>关闭右侧所有</button>
            <div className={css.tabMenuDivider} />
            <button type="button" className={css.tabMenuItem} onClick={() => { closeAllTabs(); setTabMenu(null) }}>全部关闭</button>
          </div>
        )}

        {/* AwxGU 面包屑：目录 › 文件 › 符号 · 行 N → spacer（弹性占位）→「N 处引用」（当前模型整词计数，
            达到 999 上限显示 `999+`，光标不在词上则省略）→ nav-history（最后一个子节点，恒钉最右缘；
            ≤340px 窄栏切换为无「回溯」文字与计数的窄形态，只留两枚 22×22 按钮）。 */}
        {activeTab !== null && (
          <EditorBreadcrumb
            projectRoot={projectRoot}
            activePath={activeTab.path}
            activeTitle={activeTab.title}
            symbol={symbolInfo?.symbol ?? null}
            refCount={symbolInfo?.refCount ?? null}
            navHistory={navHistory}
            onJumpNavHistory={jumpNavHistory}
            onToggleReferences={() => setRefPanelOpen(v => !v)}
          />
        )}

        {activeTab?.kind === 'markdown' && (
          <div className={css.previewToolbar} role="group" aria-label="Markdown 显示方式">
            {(['source', 'split', 'preview'] as const).map(mode => (
              <button
                key={mode}
                type="button"
                className={css.modeButton}
                aria-label={`Markdown ${{ source: '源码', split: '分栏预览', preview: '预览' }[mode]}`}
                aria-pressed={(activeTab.viewMode ?? 'preview') === mode}
                onClick={() => setTabs(prev => prev.map(tab => tab.path === activeTab.path ? { ...tab, viewMode: mode } : tab))}
              >
                {{ source: '源码', split: '分栏', preview: '预览' }[mode]}
              </button>
            ))}
          </div>
        )}

        {/* Code（diff tab → DiffViewer；预览态 md/svg/图片/视频 → PreviewView；普通 tab → MonacoEditor） */}
        <div className={css.code}>
          {activeTab?.diff !== undefined
            ? (
              <>
                {/* 重建不完整时的如实提示（该文件被整文件覆盖写过等）：
                    避免用户把「尽力重建的左侧」误当成会话开始时的原文。 */}
                {activeTab.diffNote !== undefined && (
                  <div className={css.diffNote} role="status">{activeTab.diffNote}</div>
                )}
                <DiffViewer
                  key={activeTab.path}
                  original={activeTab.diff.original}
                  modified={activeTab.diff.modified}
                  originalContent={activeTab.diff.originalContent}
                  modifiedContent={activeTab.diff.modifiedContent}
                  language={activeTab.language}
                  readFile={readFile}
                  dark={dark}
                  sideBySide={diffSideBySide}
                  onSideBySideChange={setDiffSideBySide}
                />
              </>
            )
            : activeTab !== null && activeTab.kind === 'image'
            ? <ImagePreview key={`${activeTab.path}:${activeTab.previewRevision ?? 0}`} path={activeTab.path} title={activeTab.title} readBinary={readBinary} />
            : activeTab !== null && activeTab.kind === 'video'
            ? <VideoPreview key={`${activeTab.path}:${activeTab.previewRevision ?? 0}`} path={activeTab.path} title={activeTab.title} />
            : activeTab !== null && activeTab.kind === 'markdown' && monacoFile !== null
            ? (
              <div className={css.markdownLayout} data-markdown-mode={activeTab.viewMode ?? 'preview'}>
                {(activeTab.viewMode === 'source' || activeTab.viewMode === 'split') && (
                  <div className={css.markdownSource}>
                    <MonacoEditor
                      file={monacoFile}
                      modelScope={projectKey(projectRoot)}
                      onAddSelection={isExternalPreviewPath(monacoFile.path) ? undefined : addSelectedCode}
                      dark={dark}
                      editable={!isExternalPreviewPath(monacoFile.path)}
                      onContentChange={onContentChange}
                      onCursorChange={setCursorPos}
                      disposePaths={disposePaths}
                    />
                  </div>
                )}
                {activeTab.viewMode !== 'source' && (
                  <div className={css.markdownRendered}><MarkdownPreview key={activeTab.path} text={activeTab.content} /></div>
                )}
              </div>
            )
            : activeTab !== null && activeTab.viewMode === 'preview' && activeTab.kind === 'svg'
            ? <SvgPreview key={activeTab.path} text={activeTab.content} title={activeTab.title} />
            : monacoFile !== null
            ? splitEditor && activeTab?.kind !== 'markdown' ? (
              <div className={css.markdownLayout} data-markdown-mode="split">
                <div className={css.markdownSource}>
                  <MonacoEditor
                    file={monacoFile}
                    modelScope={projectKey(projectRoot)}
                    onAddSelection={isExternalPreviewPath(monacoFile.path) ? undefined : addSelectedCode}
                    dark={dark}
                    className="corum-code-editor"
                    editable={!isExternalPreviewPath(monacoFile.path)}
                    onContentChange={onContentChange}
                    onCursorChange={setCursorPos}
                    onLineEndingChange={setLineEnding}
                    onSymbolInfo={setSymbolInfo}
                    onDiagnosticsCount={setDiagnosticsCount}
                    disposePaths={disposePaths}
                  />
                </div>
                <div className={css.markdownSource}>
                  {/* 与左栏同 modelScope ⇒ 共享同一 ITextModel（VS Code 分栏语义：编辑左栏右栏实时同步）。 */}
                  <MonacoEditor
                    file={monacoFile}
                    modelScope={projectKey(projectRoot)}
                    dark={dark}
                    editable={false}
                    disposePaths={disposePaths}
                  />
                </div>
              </div>
            ) : (
              <MonacoEditor
                file={monacoFile}
                modelScope={projectKey(projectRoot)}
                onAddSelection={isExternalPreviewPath(monacoFile.path) ? undefined : addSelectedCode}
                dark={dark}
                className="corum-code-editor"
                editable={!isExternalPreviewPath(monacoFile.path)}
                onContentChange={onContentChange}
                onCursorChange={setCursorPos}
                onLineEndingChange={setLineEnding}
                onSymbolInfo={setSymbolInfo}
                onDiagnosticsCount={setDiagnosticsCount}
                disposePaths={disposePaths}
              />
            )
            : (
              <div className={css.emptyCode}>选择或打开一个文件开始编辑</div>
            )}
        </div>
        {activeTab?.error !== undefined && activeTab.error !== null && (
          <div className={css.loadError}>加载失败：{activeTab.error}</div>
        )}
        {/* d6Vs9F 底部上下文窗：位于编辑器列底部（编辑区之下、状态栏之上，横贯编辑器列不压资源管理器）；
            当前符号函数体取不到时不渲染（如实降级，不编造函数体）。 */}
        {showContextWindow && contextBody !== null && (
          <ContextWindow
            symbolName={contextBody.name}
            declLine={contextBody.startLine}
            bodyLines={contextBody.lines}
            navHistory={navHistory}
            navLatestAt={navLatestAt}
            onJumpNavHistory={jumpNavHistory}
            onClose={() => setCtxPanelOpen(false)}
          />
        )}
      </div>

      {/* Sash（1px `$glass-border`） + explorer（默认 280，可拖 160–360；hidden when collapsed）。 */}
      {!explorerCollapsed && !browserOpen && (
        <>
          <div className={css.sash} onMouseDown={onSashMouseDown} data-explorer-sash="" />
          <div className={`${css.explorerPane}${showReferenceBrowser ? ` ${css.explorerPaneSplit}` : ''}`} style={{ width: explorerWidth }} data-explorer-right-pane="">
            <div className={showReferenceBrowser ? css.explorerFixed : css.explorerFull}>
            {showComparisons && (activeTab?.diff !== undefined || comparisonTabs.length > 0) ? (
              <aside className={css.comparisonSidebar} aria-label="已打开的对比">
                <div className={css.comparisonHeader}>
                  <span>源代码管理 · 对比 <span className={css.comparisonCount}>{comparisonTabs.length}</span></span>
                  <button type="button" className={css.editorAction} aria-label="显示资源管理器" title="显示资源管理器" onClick={() => setShowComparisons(false)}><FolderTree size={14} /></button>
                </div>
                {comparisonTabs.length === 0 && (
                  <div className={css.emptyDir}>
                    {gitSummary !== null ? `${gitSummary.changeCount} 个改动文件` : '当前没有打开的对比'}
                  </div>
                )}
                {comparisonTabs.map(tab => (
                  <button key={tab.path} type="button" className={css.comparisonFile} aria-pressed={tab.path === activePath} title={tab.diff!.modified} onClick={() => setActivePath(tab.path)}>
                    <span><FileTypeIcon name={tab.diff!.modified} size={11} />{tab.diff!.modified.split('/').pop()}</span>
                    <small>{tab.diff!.modified}</small>
                  </button>
                ))}
              </aside>
            ) : (
            <ExplorerPane
              listDir={explorer.listDir}
              generation={explorer.generation}
              workspaceRoot={explorer.workspaceRoot}
              workspacePath={projectRoot}
              onToggleCollapsed={() => { onToggleExplorerCollapsed() }}
              onOpenFile={openFile}
              activeFilePath={activePath}
              expandedPaths={expandedDirs}
              onExpandedChange={setExpandedDirs}
              refreshGen={treeRefreshGen}
              onCreateFile={onCreateFile}
              onCreateFolder={onCreateFolder}
              onDeletePath={onDeletePath}
              onRenamePath={onRenamePath}
              onMovePath={movePath}
              onCopyPath={onCopyPath}
              getAbsolutePath={getAbsolutePath}
              revealInFinder={revealInFinder}
              onCompare={openDiffTab}
              onAddToChat={onAddToChat}
              onOpenSourceControl={() => { setShowComparisons(true) }}
              createRequestSignal={createRequestSignal}
            />
            )}
            </div>
            {/* xxVBF 参考浏览器：有引用数据时显示在右列下半段（自身 top 1px 边框充当分隔线，右列无 gap）；
                无引用数据 / F5 收起时隐藏，资源管理器恢复独占 280。 */}
            {showReferenceBrowser && (
              <ReferenceBrowser
                activePath={activeTab!.path}
                symbolName={refSymbolName}
                occurrences={refOccurrences}
                refCount={symbolInfo?.refCount ?? null}
                onRevealLine={(line) => { getCorumMonacoInstance()?.revealLine?.(line) }}
                onClose={() => setRefPanelOpen(false)}
              />
            )}
          </div>
        </>
      )}
      </div>
      )}

      {/* HcE1P 底部状态栏：横贯右区整列、高 22、`$glass-1`、top 1px `$glass-border`、Inter 11 `$label-tertiary`。
          左：git-branch + 「分支 · N 个改动」（gitCore 真值；非 git 仓库省略）+ circle-alert + 「N 个问题」（Monaco Error marker 真值）。
          右：`Ln x, Col y` · `UTF-8` · `LF/CRLF` · 语言名（与稿同序同字体）。 */}
      {!browserOpen && (
        <div className={css.statusBar} role="status" aria-live="polite" data-editor-statusbar="">
          <div className={css.statusLeft}>
            {gitSummary !== null && gitSummary.branch !== null && (
              <>
                <span className={css.statusIcon}><GitBranch size={11} strokeWidth={1.8} /></span>
                <span>{gitSummary.branch} · {gitSummary.changeCount} 个改动</span>
              </>
            )}
            <span className={css.statusIcon}><CircleAlert size={11} strokeWidth={1.8} /></span>
            <span>{activeTab === null || activeTab.diff !== undefined ? 0 : diagnosticsCount} 个问题</span>
            {saveFeedback?.kind === 'saving' && <span className={css.savingText}>保存中…</span>}
            {saveFeedback?.kind === 'failed' && (
              <span className={css.statusAlert} title={saveFeedback.message}>保存失败：{saveFeedback.message}</span>
            )}
            {activeTab?.externalChanged === true && activeDirty && (
              <span className={css.statusDirty} title="磁盘上的文件已被外部修改；保存将覆盖磁盘版本">磁盘已更改</span>
            )}
          </div>
          <div className={css.statusRight}>
            <span>Ln {cursorPos.line}, Col {cursorPos.column}</span>
            <span>UTF-8</span>
            <span>{lineEnding}</span>
            <span>{languageLabel}</span>
            {isExternalPreviewPath(activeTab?.path ?? '') && <span className={css.savedText}>只读</span>}
            {activeDirty && <span className={css.statusDirty}>未保存</span>}
          </div>
        </div>
      )}

      {/* 统一弹窗（替原生 alert/confirm）：confirm=确认执行 / info=错误告知。 */}
      {dialog !== null && (
        dialog.kind === 'confirm'
          ? (
            <ConfirmDialog
              title={dialog.title}
              message={dialog.message}
              {...(dialog.warning !== undefined ? { warning: dialog.warning } : {})}
              tone={dialog.danger === false ? 'primary' : 'danger'}
              confirmLabel={dialog.confirmLabel}
              onConfirm={() => { const fn = dialog.onConfirm; setDialog(null); fn() }}
              onCancel={() => { setDialog(null) }}
            />
          )
          : (
            <ConfirmDialog
              kind="info"
              tone="primary"
              title={dialog.title}
              message={dialog.message}
              onCancel={() => { setDialog(null) }}
            />
          )
      )}
    </div>
  )
}
