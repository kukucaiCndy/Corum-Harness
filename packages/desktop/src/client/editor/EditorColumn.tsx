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
 *   已打开 tab 内容外部变更 → 未 dirty 自动重载 / 已 dirty 标 externalChanged 并弹文档流内嵌冲突横幅 `a57If`。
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
import { createPortal } from 'react-dom'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { ArrowDown, ArrowUp, BookOpen, ChevronRight, CircleAlert, Code, Columns2, CornerDownRight, Eye, FileCode, FileDiff, FolderTree, GitBranch, Globe, Highlighter, Image as ImageIcon, Lock, PanelBottom, PanelRightOpen, Plus, Sparkles, TriangleAlert, Undo2, X } from 'lucide-react'
import type {} from '@corum/corum-ide-ui/client'
import { ConfirmDialog } from '@corum/corum-ui-base/client'
import { MonacoEditor, languageFromPath, type EditorSelection } from './MonacoEditor.tsx'
import { FindReplaceBanner } from './FindReplaceBanner.tsx'
import type { FindSession } from './find-session.ts'
import { getCorumMonacoInstance } from './monaco-bridge.ts'
import { hasUnsavedEditorTabs } from './unsaved-changes.ts'
import { ExplorerPane, type ExplorerPaneInjected } from './ExplorerPane.tsx'
import { DiffViewer } from './DiffViewer.tsx'
import { ImagePreview, MarkdownPreview, SvgPreview, VideoPreview, formatAssetByteSize, formatAssetFormat, type AssetPreviewSummary } from './PreviewView.tsx'
import { BrowserPanel } from './BrowserPanel.tsx'
import { SaveAsPanel, isWorkspaceRelPathSafe } from './SaveAsPanel.tsx'
import { UnsavedCloseDialog } from './UnsavedCloseDialog.tsx'
import { DeleteConfirmDialog } from './DeleteConfirmDialog.tsx'
import css from './EditorColumn.module.css'
import { isExternalPreviewPath, workspaceRelativePath } from '../../shared/preview-path.ts'
import { formatDiffBreadcrumbCount } from './diff-summary.ts'
import { projectKey, type WorkspaceSource } from './project-workspace.ts'
import { EditorEmptyState } from './EditorEmptyState.tsx'
import { pickFilePath, pickFolderPath, registerExternalPreview, resolveDroppedFilePath } from './open-paths.ts'
import { pushNavHistory, stepNavHistory, type NavHistoryState, type WordOccurrenceCount, type WordOccurrenceItem } from './breadcrumb-nav.ts'
import { EditorBreadcrumb } from './Breadcrumb.tsx'
import { EditorInlineBanner } from './EditorInlineBanner.tsx'
import { READONLY_LARGE_FILE_DESCRIPTION, isFileTooLargeError, readonlyBreadcrumbLabel, readonlyLargeFileBannerTitle } from './readonly-large-file.ts'
import { applyRejectHunks, computeReviewHunks, formatReviewBannerCount, formatReviewHunkTitle, pendingReviewHunks, pickActiveReviewHunk, summarizeReviewHunks, type ReviewHunk } from './review-inline-diff.ts'
import { type CorumReviewSyncService, type ReviewSyncFileSnapshot, type ReviewSyncHandler } from './review-sync.ts'
import { ContextWindow, ReferenceBrowser, type ReferenceTargetLocation } from './SymbolSurfaces.tsx'
import type { CrossFileReferencesResult } from './cross-file-references.ts'
import { ProjectSearchPanel } from './ProjectSearchPanel.tsx'
import { QuickPickOverlay } from './QuickPickOverlay.tsx'
import { QUICK_PICK_MAX_ROWS, recentQuickPickFiles, scanQuickPickFiles, type QuickPickCommand } from './quick-pick.ts'
import type { MarkdownSyncSourceEditor } from './markdown-scroll-sync.ts'
import type { ProjectSearchOptions, ProjectSearchResult } from './corum-fs-client.ts'
import { clampExplorerPinnedHeight, deriveWordHighlightHudView, pinReferenceBrowser, referenceItemWorkspacePath, sliceContextAroundLine, stepWordHighlightIndex, uriToWorkspacePath, type PinnedReferenceSnapshot, type ReferenceGroupWithPath } from './symbol-surfaces-state.ts'
import { SPLIT_PANE_MIN_WIDTH, clampSplitRatio, computeOverflowMenuPosition, computeTabOverflow, estimateTabWidth, formatOverflowTabLabel, mergeTabGroups, shouldAutoCollapseExplorerForSplit, type EditorGroupId, type TabOverflowResult } from './editor-tab-groups.ts'
import { fetchGitStatusSummary, fetchSourceControlData, stageGitFiles, unstageGitFiles, commitStagedChanges, discardGitChanges, fetchLineDiff, stageGitLines, unstageGitLines, fetchGitRemote, pullGitRemote, pushGitRemote, fetchAheadBehind, fetchBranchOverview, switchGitBranch, fetchCommitGraph, fetchCommitDetail, fetchCommitFileDiff, fetchFileBlame, fetchStashList, pushGitStash, applyGitStash, popGitStash, dropGitStash, fetchConflictStatus, resolveGitConflict, finishGitMerge, abortGitMerge, type GitStatusSummary, type SourceControlData, type LineDiffResult, type LineSelection, type BranchOverview, type CommitFileDiff } from './git-status.ts'
import type { ConflictStatusData, ConflictResolveKind } from './merge-conflict.ts'
import type { StashListData } from './stash.ts'
import { partitionChanges } from './source-control-model.ts'
import { SourceControlView } from './SourceControlView.tsx'
import { LineStageView } from './LineStageView.tsx'
import { BranchView } from './BranchView.tsx'
import { GraphView } from './GraphView.tsx'
import { CommitDiffView } from './CommitDiffView.tsx'
import { BlameView } from './BlameView.tsx'
import { StashView } from './StashView.tsx'
import { MergeConflictView } from './MergeConflictView.tsx'
import { conflictStatusBarText } from './merge-conflict.ts'
import type { FileBlame } from './blame.ts'
import type { CommitDetail, CommitGraphData } from './commit-graph.ts'
import { TerminalPanel, TERMINAL_DEFAULT_HEIGHT, clampTerminalHeight } from './TerminalPanel.tsx'
import type { TerminalCapability } from './corum-terminal-client.ts'

/** S18 提交 Diff 一次最多拉多少个文件的改前 / 改后内容（防超大提交拖垮 RPC）。 */
const MAX_COMMIT_DIFF_FILES = 20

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

/** Markdown 默认显示方式（S10 `i39Jd` 首屏即源码态）。 */
function initialViewModeForKind(kind: PreviewKind): 'source' | 'preview' {
  return kind === 'markdown' ? 'source' : 'preview'
}

/** Markdown 正文行数（空串计 0 行；末尾单个换行符不额外多算一行空行）。 */
export function countMarkdownLines(content: string): number {
  if (content === '') return 0
  const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  return normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n').length : normalized.split('\n').length
}

/** tab 条文件图标：diff tab 用 `file-diff` 12×12（S2 `ItHsZ`）；Markdown 用 `book-open` 12×12 `$file-md`（S10 `IwN1h` `XiNYy`）；普通文件 `file-code`、图片 `image`（S1 `jg7WK`，不动）。 */
function TabFileIcon({ tab }: { tab: EditorTab }): React.ReactElement {
  if (tab.diff !== undefined) return <FileDiff size={12} strokeWidth={1.8} />
  const previewKind = previewKindFromPath(tab.title)
  if (tab.kind === 'markdown' || previewKind === 'markdown') return <BookOpen size={12} strokeWidth={1.8} className={css.tabFileIconMd} data-md-tab-icon="" />
  const isImage = tab.kind === 'image' || tab.kind === 'svg' || previewKind === 'image' || previewKind === 'svg'
  return isImage ? <ImageIcon size={12} strokeWidth={1.8} /> : <FileCode size={12} strokeWidth={1.8} />
}

/** One open file tab. */
interface EditorTab {
  /** Relative path under the project root (e.g. '/src/index.ts'). diff tab 用合成键 'diff://A::B'。 */
  readonly path: string
  /** Display title (basename；单文件 Review diff 用 'diff · name'，双文件对比 diff 用 'A ↔ B')。 */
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
  /** 用户点 × 收起过本次外部冲突横幅（仅控制横幅显隐；不清 externalChanged，改代码/存盘/载入磁盘后复位）。 */
  externalBannerDismissed?: boolean
  /** 用户点 × 收起过只读大文件横幅 `MYnDM`（仅控制横幅显隐，点面包屑「只读」段或再次读到超限失败时复位）。 */
  readonlyBannerDismissed?: boolean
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

/** 未命名内存 tab 的合成 path 前缀（不落盘、不进资源管理器、不持久化；与 diff:// 同款先例）。 */
export const UNTITLED_PATH_PREFIX = 'untitled://'

/** 是否为未命名内存 tab 的合成路径。 */
export function isUntitledPath(path: string): boolean {
  return path.startsWith(UNTITLED_PATH_PREFIX)
}

/** 不在项目文件树内的合成/预览路径（diff、Review diff、外部只读预览、未命名内存 tab）。 */
export function isNonTreeEditorPath(path: string): boolean {
  return path.startsWith(DIFF_PATH_PREFIX) || path.startsWith(REVIEW_DIFF_PREFIX) || isUntitledPath(path) || isExternalPreviewPath(path)
}

/**
 * 分配未命名 tab 序号 N：在 A/B 两组（共用同一序号空间）已存在的 `untitled://N` 中
 * 取最大序号 + 1；已关闭的号允许复用（取现存最大值 +1 保证绝不与当前打开 tab 撞号）。
 */
export function nextUntitledNumber(groups: readonly (readonly { path: string }[])[]): number {
  let max = 0
  for (const tabs of groups) {
    for (const tab of tabs) {
      if (!tab.path.startsWith(UNTITLED_PATH_PREFIX)) continue
      const n = Number(tab.path.slice(UNTITLED_PATH_PREFIX.length))
      if (Number.isInteger(n) && n > max) max = n
    }
  }
  return max + 1
}

/** diff 布局偏好（并排/内联）的 localStorage key。 */
const DIFF_SIDE_BY_SIDE_KEY = 'corum.diff.sideBySide'

/** 请求唤出/切换项目搜索面板的窗口事件名（发完即弃的一次性信号，不承载可变共享状态；同 builtin-browser-signal 先例）。 */
export const OPEN_PROJECT_SEARCH_EVENT = 'corum:open-project-search'

/** 判断键盘事件目标是否落在自建查找替换横幅内（输入框聚焦时不触发编辑器级 ⌘Z/⌘A 兜底）。 */
function eventTargetInFindBanner(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.closest('[data-find-banner]') !== null
}

/** ⌘O / ⌘N 快捷键作用域守卫（与 ⌘B / ⌘⇧V 的 `isEditableOutsideMonaco` + `inEditorScope` 同款）。 */
function isEditorShortcutInScope(target: EventTarget | null, container: HTMLElement | null): boolean {
  const el = target as HTMLElement | null
  if (el !== null && typeof el.closest === 'function') {
    if (el.closest('[data-monaco-editor]') === null && el.closest('input, textarea, [contenteditable="true"]') !== null) return false
  }
  const editorColumn = container?.closest('[data-code-editor-column]') ?? document.querySelector('[data-code-editor-column]')
  const targetNode = target instanceof Node ? target : null
  const isBodyTarget = targetNode === null || targetNode === document.body || targetNode === document.documentElement
  return editorColumn !== null && (
    (targetNode !== null && editorColumn.contains(targetNode))
    || (isBodyTarget && (document.activeElement === null || document.activeElement === document.body || document.activeElement === document.documentElement))
  )
}

/** `dataTransfer` 是否携带外部文件（区别于 tab 内部拖排的 `text/plain` / `corum/` 数据）。 */
function hasDraggedFiles(dt: DataTransfer | null): boolean {
  return dt !== null && Array.from(dt.types).includes('Files')
}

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
  /** 清除「手动选目录覆盖会话根」并恢复随会话跟随（client/index.ts 注入；测试最小夹具可缺省）。 */
  clearManualWorkspaceOverride?: () => void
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
  /** S20 项目级搜索（corumFs/search RPC；缺省时入口不显示/不唤出）。 */
  searchProject?: (query: string, options: ProjectSearchOptions) => Promise<{ ok: boolean; error?: { message?: string }; value?: ProjectSearchResult }>
  /** 读图片二进制（corumFs/readBinary RPC，base64；图片预览数据源）。 */
  readBinary: (path: string) => Promise<{ ok: boolean; error?: { message?: string }; value?: { mime: string; base64: string } }>
  /** 写文件内容（corumFs/write RPC，⌘S 保存；自动建父目录）。 */
  writeFile: (path: string, content: string) => Promise<{ ok: boolean; error?: { message?: string } }>
  /** 原生保存对话框（既有注入能力保留备用；未命名 tab ⌘S 已改用应用内 SaveAsPanel，结构上限制在工作区内保存）。 */
  saveFileDialog?: (options?: { title?: string; defaultPath?: string; filters?: Array<{ name: string; extensions: string[] }> }) => Promise<{ path: string | null; cancelled?: boolean; error?: string }>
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
  /** S7 底部终端（host corumTerminal RPC + corum/terminal/output·exit 推送；缺省时入口如实禁用）。 */
  terminal?: TerminalCapability
  /**
   * S22 AI 修改审查：取某文件「Agent 本轮改动前」的 pre-image（host `corumReview/fileBefore` RPC）。
   * 返回 null = 拿不到（无当前会话 / RPC 失败 / status 非 content/absent）⇒ 调用方**隐藏**审查横幅。
   * 缺省（未注入）时同样按「拿不到」处理（测试夹具可最小注入面）。
   */
  fetchReviewFileBefore?: ((path: string) => Promise<ReviewFileBeforeResult | null>) | undefined
  /**
   * S22 AI 修改审查 · 拒绝可撤销：写盘**前**记一条撤销点（host `corumReview/recordReject`）。
   * 返回 `null` = 记录失败（如旧宿主 / RPC 失败）⇒ 调用方**不得写盘**（避免留下无撤销点的拒绝）。
   * 缺省（未注入，最小测试夹具）时按兼容旧行为处理：直接写盘、不提供撤销入口。
   */
  recordReviewReject?: ((input: RecordReviewRejectInput) => Promise<{ recoveryId: string } | null>) | undefined
  /**
   * S22 AI 修改审查 · 拒绝可撤销：把一次拒绝改回 Agent 改后的样子（host `corumReview/undoReject`）。
   * 返回 `null` = 撤销失败 / 未注入（如实提示错误，不改编辑器内容）。
   */
  undoReviewReject?: ((recoveryId: string) => Promise<UndoReviewRejectResult | null>) | undefined
  /**
   * S22 第三阶段 · 与左侧 Review 卡双向同步（cordis 服务 `corumReviewSync`，client/index.ts
   * 创建并传入）。编辑器把「各审查文件的待审块数」经它发布给 Review 卡，并把 Review 卡触发的
   * 「保留 / 撤销」转成编辑器里的接受 / 拒绝。缺省（最小测试夹具）时整段 no-op。
   */
  reviewSync?: CorumReviewSyncService | undefined
}

/** S22 撤销点输入（与 host `corumReview/recordReject` 的入参同形，客户端侧不含 sessionId）。 */
export interface RecordReviewRejectInput {
  /** 编辑器侧路径（带前导 `/`；client/index.ts 负责剥成 git 相对路径）。 */
  readonly path: string
  /** 拒绝前（Agent 改后）的当前内容 —— 撤销时写回的目标。 */
  readonly afterContent: string
  /** 拒绝后即将写入的内容 —— 撤销时的冲突校验基线。 */
  readonly rejectedContent: string
  /** 被拒的 hunk id 列表（`beforeStart:beforeEnd`，诊断用）。 */
  readonly hunkIds: readonly string[]
}

/** S22 撤销拒绝结果（host `corumReview/undoReject` 投影）。 */
export interface UndoReviewRejectResult {
  readonly ok: boolean
  readonly path?: string
  readonly content?: string
  readonly message?: string
}

/** S22 审查 pre-image 取数结果（host `corumReview/fileBefore` 投影；仅 `content`/`absent` 可用）。 */
export interface ReviewFileBeforeResult {
  readonly exists: boolean
  readonly content: string
  readonly created: boolean
  readonly status: 'content' | 'absent' | 'unavailable' | 'missing'
}

/** 终端面板高度持久化键（仅用户拖好的高度；显隐每次会话默认收起）。 */
const TERMINAL_HEIGHT_STORAGE_KEY = 'corum.ide.terminal.height'

function loadTerminalHeight(): number {
  try {
    const raw = localStorage.getItem(TERMINAL_HEIGHT_STORAGE_KEY)
    if (raw === null) return TERMINAL_DEFAULT_HEIGHT
    return clampTerminalHeight(Number(raw))
  } catch {
    return TERMINAL_DEFAULT_HEIGHT
  }
}

/** Full composed props of the root-scope editor slot. */
export type EditorColumnProps = PropsRuntime<'corum.editor'> & EditorColumnInjected

/** 资源管理器子面板宽度边界（`编辑器.pen` v1：280 默认；调宽区间 [160, 360]）。 */
const EXPLORER_DEFAULT_WIDTH = 280
const EXPLORER_MIN_WIDTH = 160
const EXPLORER_MAX_WIDTH = 360
/** 拖拽调宽时的视觉下限：拖到 160 以下只是「即将收起」的手势过程，松手 <160 即收起，宽度不落 0/负数。 */
const EXPLORER_DRAG_MIN_WIDTH = 80

/** S6 分栏等宽初值：A 份额 = 0.5（826 宽时扣 1px sash 后 A 413 / B 412）。分栏比例只在当前会话内保持，不落 localStorage。 */
const DEFAULT_SPLIT_RATIO = 0.5

/** localStorage 持久化键（编辑器视图状态，不含文件内容——内容启动时从磁盘重载）。 */
const STORAGE_KEY = 'corum.ide.editor.v1'

interface PersistedEditorState {
  /** 已打开 tab 路径（单栏 / A 组；启动时 readFile 重载内容）。 */
  tabs: string[]
  /** 激活 tab 路径（单栏 / A 组）。 */
  activePath: string | null
  /** 资源管理器子面板宽度。 */
  explorerWidth: number
  /** 资源管理器折叠态。 */
  explorerCollapsed: boolean
  /** 文件树展开的目录路径。 */
  expandedDirs: string[]
  /** 是否开启左右分栏（A｜B 两组 tab + 各自编辑区）。 */
  splitEditor?: boolean
  /** B 组已打开 tab 路径（与 A 组独立；启动时 readFile 重载）。 */
  tabsB?: string[]
  /** B 组激活 tab 路径。 */
  activePathB?: string | null
  /** 当前聚焦的编辑分组（面包屑 / 状态栏 / 参考浏览器 / 上下文窗跟随它）。 */
  focusedGroup?: EditorGroupId
}

/** 单个编辑分组的 tab 状态。 */
interface EditorGroupState {
  tabs: EditorTab[]
  activePath: string | null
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
  /** B 组打开 tab 的完整内存态（含内容/dirty；同 path 与 A 组共享对象引用）。 */
  openTabsB?: EditorTab[]
}

export function EditorColumn(props: EditorColumnProps): React.ReactElement {
  const workspace = useSyncExternalStore(props.workspace.subscribe, props.workspace.get)
  /**
   * 内置浏览器模式（编辑器卡内的浏览器面板）。
   *
   * 状态放在**外层**（`ProjectEditorColumn` 内仍保留浏览器面板渲染与关闭）：外层订阅总线
   * 信号（`onBuiltinBrowserPanelRequest`），没开项目时信号一到也能直接点亮 BrowserPanel；
   * 无根空态 tab 条另保留一颗 Globe 钮供手动拉起（内置浏览器与项目文件无关）。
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
  // 无根 / loading / error 与有根走同一个 `ProjectEditorColumn` 骨架（不再提前 return 残缺结构）：
  // 这样 36 tab 条（含 `+`）+ 1px sash + 280 资源管理器（`bnElO`）+ 28 参考引用手风琴 + 22 状态栏全部在场。
  const root = workspace.root
  return <ProjectEditorColumn key={projectKey(root ?? '')} {...props} projectRoot={root} workspaceStatus={workspace.status} workspaceError={workspace.error} onBrowserOpenRequest={() => { setBrowserOpen(true) }} browserOpen={browserOpen} browserUrl={browserUrl} onBrowserOpen={() => { setBrowserOpen(true) }} onBrowserClose={() => { setBrowserOpen(false); setBrowserUrl(null) }} />
}

/** 内置浏览器模式的开关面（由外层 EditorColumn 持有，见那里的注释）。 */
interface BrowserModeProps {
  browserOpen: boolean
  browserUrl: string | null
  onBrowserOpen: () => void
  onBrowserClose: () => void
}

/**
 * 单组文件 tab 条（`jg7WK` / 双栏下的 `ghd9Q`·`s0TmPz`）：
 * - 宽度足够时子节点顺序：`tab… → btn-add(24×24) → sp → editorActions`（`+` 紧跟最后一个 tab）；
 * - 溢出时按稿面 `UBFq3` 改为：`btn-add(最前) → 可见 tab… → tab·⋯ 折叠组(K6zeB) → sp → editorActions`；
 * - 溢出不横向滚动（`.tabList` overflow: hidden），点击 `⋯` 弹出 250 宽 `cF5Mq` 菜单列出其余 tab 的带目录前缀路径。
 */
function EditorTabStrip({
  groupId,
  isFocused,
  splitFlexGrow,
  tabs,
  activePath,
  dragTabPath,
  onDragTabChange,
  onReorderTab,
  onActivateTab,
  onPinTab,
  onCloseTab,
  onContextMenu,
  onFocusGroup,
  onToggleExplorerCollapsed,
  explorerCollapsed,
  splitEditor,
  activeTab,
  onToggleSplitEditor,
  onCreateUntitled,
  terminalEnabled,
  terminalOpen,
  onToggleTerminal,
}: {
  groupId: EditorGroupId
  /** 本 tab 条所属组是否为当前聚焦组（非分栏单栏态恒 true，保持原 `.tabActive` 不变）。 */
  isFocused: boolean
  /** 分栏态本组 flex-grow 份额（与下方编辑区 pane 同源 `splitRatio` 保证上下 1px sash 对齐）；单栏态不传。 */
  splitFlexGrow?: number
  tabs: EditorTab[]
  activePath: string | null
  dragTabPath: string | null
  onDragTabChange: (path: string | null) => void
  onReorderTab: (groupId: EditorGroupId, dragPath: string, targetPath: string) => void
  onActivateTab: (groupId: EditorGroupId, path: string) => void
  onPinTab: (groupId: EditorGroupId, path: string) => void
  onCloseTab: (groupId: EditorGroupId, path: string) => void
  onContextMenu: (e: React.MouseEvent, groupId: EditorGroupId, path: string) => void
  onFocusGroup: (groupId: EditorGroupId) => void
  onToggleExplorerCollapsed: (forceOpen?: boolean) => void
  explorerCollapsed: boolean
  splitEditor: boolean
  activeTab: EditorTab | null
  onToggleSplitEditor: () => void
  onCreateUntitled: (groupId: EditorGroupId) => void
  terminalEnabled: boolean
  terminalOpen: boolean
  onToggleTerminal: () => void
}): React.ReactElement {
  const tabListRef = useRef<HTMLDivElement | null>(null)
  const chipRef = useRef<HTMLButtonElement | null>(null)
  const [openExplorerTooltipPos, setOpenExplorerTooltipPos] = useState<{ right: number; top: number } | null>(null)
  const [stripWidth, setStripWidth] = useState(0)
  const [measuredWidths, setMeasuredWidths] = useState<Record<string, number>>({})
  const [chipWidth, setChipWidth] = useState(52)
  const [overflowMenuPos, setOverflowMenuPos] = useState<{ x: number; y: number } | null>(null)

  // 监听 tab 条可用宽度变化（窗口缩放、资源管理器调宽、左右分栏切换）；useLayoutEffect 首帧 paint 前测好避免闪烁。
  useLayoutEffect(() => {
    const el = tabListRef.current
    if (el === null) return
    setStripWidth(el.clientWidth)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setStripWidth(el.clientWidth))
    observer.observe(el)
    // jsdom 等无 ResizeObserver 触发环境兜底监听 window resize
    const onResize = (): void => setStripWidth(el.clientWidth)
    window.addEventListener('resize', onResize)
    return () => { observer.disconnect(); window.removeEventListener('resize', onResize) }
  }, [])

  // 实测已渲染 tab 与折叠组的像素宽，回填给窗口计算（未渲染/未测到的 tab 用估算值）。
  useLayoutEffect(() => {
    const el = tabListRef.current
    if (el === null) return
    const next: Record<string, number> = {}
    for (const node of el.querySelectorAll<HTMLElement>('[data-editor-tab]')) {
      const key = node.dataset.editorTab
      const w = node.getBoundingClientRect().width
      if (key !== undefined && w > 0) next[key] = w
    }
    setMeasuredWidths(prev => {
      let changed = false
      for (const k of Object.keys(next)) {
        if (prev[k] !== next[k]) { changed = true; break }
      }
      return changed ? { ...prev, ...next } : prev
    })
    const cw = chipRef.current?.getBoundingClientRect().width ?? 0
    if (cw > 0) setChipWidth(prev => Math.abs(prev - cw) < 0.5 ? prev : cw)
  })

  // 溢出菜单：点外部 / Escape / 窗口失焦关闭（点 `⋯` 按钮本身走 toggle，不拦截）。
  useEffect(() => {
    if (overflowMenuPos === null) return
    const onDown = (ev: Event) => {
      const target = ev.target as HTMLElement | null
      if (target?.closest?.('[data-tab-overflow-menu]') || target?.closest?.('[data-tab-overflow-chip]')) return
      setOverflowMenuPos(null)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOverflowMenuPos(null) }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', onDown)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', onDown)
    }
  }, [overflowMenuPos])

  // 唤出资源管理器钮的自定义 tooltip（`Wd09p`）：Esc / 点外部 / 窗口失焦或滚动收起时隐藏。
  useEffect(() => {
    if (openExplorerTooltipPos === null) return
    const hide = (): void => setOpenExplorerTooltipPos(null)
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') hide() }
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', hide)
    window.addEventListener('resize', hide)
    window.addEventListener('scroll', hide, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', hide)
      window.removeEventListener('resize', hide)
      window.removeEventListener('scroll', hide, true)
    }
  }, [openExplorerTooltipPos])

  // `Wd09p` tooltip 相对唤出钮定位：右对齐钮右缘、悬在钮下方 4px（不盖 tab 条自身，且与右侧工作区边缘对齐）。
  // 用 right 定位已天然让浮层右缘对齐钮右缘，不再叠加 translateX(-100%)（否则多左移自身宽），也不依赖浮层实测宽度。
  const showOpenExplorerTooltip = (target: HTMLButtonElement): void => {
    const rect = target.getBoundingClientRect()
    setOpenExplorerTooltipPos({ right: window.innerWidth - rect.right, top: rect.bottom + 4 })
  }

  const openExplorerTooltip = openExplorerTooltipPos !== null && typeof document !== 'undefined' && createPortal(
    <div className={css.explorerOpenTooltip} style={{ right: openExplorerTooltipPos.right, top: openExplorerTooltipPos.top }} role="tooltip" data-explorer-open-tooltip="">
      <span className={css.explorerOpenTooltipLabel}>资源管理器</span>
      <span className={css.explorerOpenTooltipKey}>⌘B</span>
    </div>,
    document.body,
  )

  // S10 稿面所有 tab 均无视图切换钮（`.tabViewModeBtn` 已删），宽度估算不再计入该项。
  const widths = tabs.map(t => measuredWidths[t.path] ?? estimateTabWidth(t.title, t.content !== t.savedContent))
  // 当 stripWidth 测得 0（jsdom 无布局）时不做估算折叠，保持原有全渲染行为；
  // 真实浏览器里 clientWidth 一旦 >0 立即按真实宽度折叠（首帧 useLayoutEffect 在 paint 前量好）。
  const availableForTabs = stripWidth > 0 ? Math.max(0, stripWidth - 25) : Number.POSITIVE_INFINITY
  const overflowResult: TabOverflowResult<EditorTab> = computeTabOverflow(tabs, widths, availableForTabs, activePath, chipWidth)

  const btnAdd = (
    <button
      type="button"
      className={css.btnAdd}
      aria-label="新建文件"
      title="新建文件"
      data-tab-add=""
      onClick={() => {
        // `+` 新建内存未命名 tab（不落盘、不展开资源管理器新建行）。
        onFocusGroup(groupId)
        onCreateUntitled(groupId)
      }}
    >
      <Plus size={13} strokeWidth={1.8} />
    </button>
  )

  return (
    <div
      className={`${css.tabs}${!isFocused ? ` ${css.tabsUnfocused}` : ''}`}
      style={splitFlexGrow !== undefined ? { flex: `${splitFlexGrow} 1 0px` } : undefined}
      data-tab-strip={groupId}
      data-tab-strip-focused={isFocused ? 'true' : 'false'}
    >
      <div className={css.tabList} aria-label={groupId === 'A' ? '已打开的文件' : '已打开的文件（B 组）'} ref={tabListRef} onMouseDown={() => onFocusGroup(groupId)}>
        {overflowResult.overflow && btnAdd}
        {overflowResult.visibleTabs.map((tab) => {
          const dirty = tab.content !== tab.savedContent
          return (
            <div
              key={tab.path}
              className={`${css.tab}${tab.path === activePath ? ` ${css.tabActive}` : ''}${tab.preview ? ` ${css.tabPreview}` : ''}${dragTabPath === tab.path ? ` ${css.tabDragging}` : ''}`}
              data-tab-active={tab.path === activePath || undefined}
              data-editor-tab={tab.path}
              title={isExternalPreviewPath(tab.path) || isUntitledPath(tab.path) ? tab.title : tab.path}
              draggable
              onDragStart={(e) => {
                onDragTabChange(tab.path)
                e.dataTransfer.effectAllowed = 'move'
                e.dataTransfer.setData('text/plain', tab.path)
              }}
              onDragEnd={() => onDragTabChange(null)}
              onDragOver={(e) => {
                if (dragTabPath !== null && dragTabPath !== tab.path) {
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'move'
                }
              }}
              onDrop={(e) => {
                e.preventDefault()
                if (dragTabPath === null || dragTabPath === tab.path) return
                onReorderTab(groupId, dragTabPath, tab.path)
                onDragTabChange(null)
              }}
              onClick={() => { onFocusGroup(groupId); onActivateTab(groupId, tab.path) }}
              onDoubleClick={() => onPinTab(groupId, tab.path)}
              onAuxClick={(e) => {
                // Middle-click closes the tab (VS Code semantics).
                if (e.button === 1) {
                  e.preventDefault()
                  onCloseTab(groupId, tab.path)
                }
              }}
              onContextMenu={(e) => {
                e.preventDefault()
                onContextMenu(e, groupId, tab.path)
              }}
            >
              <span className={css.tabFileIcon}><TabFileIcon tab={tab} /></span>
              <span className={css.tabTitle}>{tab.title}</span>
              {dirty && <span className={css.tabDirty} aria-label="未保存" />}
              <button
                type="button"
                className={css.tabCloseBtn}
                title="关闭"
                onClick={(e) => { e.stopPropagation(); onCloseTab(groupId, tab.path) }}
              >
                <X size={11} strokeWidth={1.8} />
              </button>
            </div>
          )
        })}
        {/* K6zeB「tab · ⋯ 折叠组」：仅溢出时出现，显示「⋯」+ 被折叠 tab 数 */}
        {overflowResult.overflow && (
          <button
            ref={chipRef}
            type="button"
            className={css.tabOverflowChip}
            aria-label={`展开其余 ${overflowResult.hiddenTabs.length} 个标签页`}
            aria-expanded={overflowMenuPos !== null}
            title="其余已打开标签页"
            data-tab-overflow-chip=""
            onClick={(e) => {
              e.stopPropagation()
              if (overflowMenuPos !== null) { setOverflowMenuPos(null); return }
              const rect = e.currentTarget.getBoundingClientRect()
              // 稿面 cF5Mq：top = chip 底 + 4px，右缘距编辑器列（.editorMain）右缘 12px，并做视口夹紧。
              // 菜单宽 250 大于 chip 宽，右对齐后菜单左缘可能落在 chip 左侧而遮住 chip；此时不特殊避让
              //（菜单在 chip 下方 4px 不遮 tab 条，且菜单本身完整可用、点外部即关）。
              const columnRight = e.currentTarget.closest('[data-editor-main]')?.getBoundingClientRect().right
                ?? e.currentTarget.closest('[data-tab-strip]')?.getBoundingClientRect().right
                ?? rect.right
              setOverflowMenuPos(computeOverflowMenuPosition(rect, columnRight, window.innerWidth))
            }}
          >
            <span className={css.tabOverflowDots}>⋯</span>
            <span className={css.tabOverflowCount}>{overflowResult.hiddenTabs.length}</span>
          </button>
        )}
        {!overflowResult.overflow && btnAdd}
        <div className={css.spacer} />
      </div>
      <div className={css.editorActions}>
        {/* u8oIUD 三动作：`columns-2` 拆分编辑器 / `panel-bottom` 终端面板 / `panel-right-close` 收起资源管理器 */}
        <button
          type="button"
          className={css.editorAction}
          aria-label={splitEditor ? '取消左右分栏' : '拆分编辑器'}
          aria-pressed={splitEditor}
          title={splitEditor ? '取消左右分栏' : '拆分编辑器'}
          disabled={splitEditor ? false : activeTab === null || activeTab.diff !== undefined || activeTab.kind === 'image' || activeTab.kind === 'video' || activeTab.kind === 'svg'}
          onClick={() => { onFocusGroup(groupId); onToggleSplitEditor() }}
        >
          <Columns2 size={15} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className={css.editorAction}
          aria-label="终端面板"
          aria-pressed={terminalOpen}
          title={terminalEnabled ? '终端面板（⌃`）' : '终端面板（当前环境未接入终端服务）'}
          disabled={!terminalEnabled}
          onClick={() => { onFocusGroup(groupId); onToggleTerminal() }}
        >
          <PanelBottom size={15} strokeWidth={1.8} />
        </button>
        {/* 单栏态保持原 `JZbkt` 门控：仅 `explorerCollapsed` 时出现在 tab-actions 第 3 位。 */}
        {!splitEditor && (
          <>
            {explorerCollapsed && (
              <button
                type="button"
                className={`${css.editorAction} ${css.btnOpenExplorer}`}
                aria-label="唤出资源管理器"
                onMouseEnter={(e) => showOpenExplorerTooltip(e.currentTarget)}
                onMouseLeave={() => setOpenExplorerTooltipPos(null)}
                onFocus={(e) => showOpenExplorerTooltip(e.currentTarget)}
                onBlur={() => setOpenExplorerTooltipPos(null)}
                onClick={() => { setOpenExplorerTooltipPos(null); onToggleExplorerCollapsed(true) }}
              >
                <PanelRightOpen size={15} strokeWidth={1.8} />
              </button>
            )}
          </>
        )}
        {/* S6 `I8QIW`/`ipkgA`：分栏态第 3 钮「唤出资源管理器」只在 B 组渲染（A 组保持 2 钮），
            26×26 · `panel-right-open` 13×13 `$label-secondary`（样式由 `.btnOpenExplorerSplit` 覆写单栏 `.btnOpenExplorer`）。 */}
        {splitEditor && groupId === 'B' && (
          <button
            type="button"
            className={`${css.editorAction} ${css.btnOpenExplorer} ${css.btnOpenExplorerSplit}`}
            aria-label="唤出资源管理器"
            data-open-explorer-b=""
            onMouseEnter={(e) => showOpenExplorerTooltip(e.currentTarget)}
            onMouseLeave={() => setOpenExplorerTooltipPos(null)}
            onFocus={(e) => showOpenExplorerTooltip(e.currentTarget)}
            onBlur={() => setOpenExplorerTooltipPos(null)}
            onClick={() => { setOpenExplorerTooltipPos(null); onFocusGroup(groupId); onToggleExplorerCollapsed(true) }}
          >
            <PanelRightOpen size={13} strokeWidth={1.8} />
          </button>
        )}
      </div>
      {/* cF5Mq「menu · 溢出 tab」：250 宽、item 28 高、file-code 12 图标 + 带目录前缀路径。
          createPortal 到 body：避免被 .editorMain overflow:hidden 裁剪或被玻璃祖先 backdrop-filter 改变 fixed 包含块。 */}
      {overflowMenuPos !== null && overflowResult.overflow && typeof document !== 'undefined' && createPortal(
        <div
          className={css.tabOverflowMenu}
          style={{ left: overflowMenuPos.x, top: overflowMenuPos.y }}
          data-tab-overflow-menu={groupId}
          role="menu"
          onMouseDown={(e) => e.stopPropagation()}
        >
          {overflowResult.hiddenTabs.map(tab => (
            <button
              key={tab.path}
              type="button"
              className={css.tabOverflowItem}
              role="menuitem"
              title={tab.path}
              data-overflow-tab-item={tab.path}
              onClick={() => {
                setOverflowMenuPos(null)
                onActivateTab(groupId, tab.path)
              }}
            >
              <span className={css.tabOverflowItemIcon}><FileCode size={12} strokeWidth={1.8} /></span>
              <span className={css.tabOverflowItemText}>{formatOverflowTabLabel(tab.path, tab.title)}</span>
            </button>
          ))}
        </div>,
        document.body,
      )}
      {openExplorerTooltip}
    </div>
  )
}

function ProjectEditorColumn({ projectRoot, workspaceStatus, workspace: workspaceSource, onBrowserOpenRequest, projectStates, showEditor, editorApi, explorer, readFile, searchProject, readBinary, writeFile, saveFileDialog, mkdirp, deletePath, renamePath, absolutePath, revealPath, addToConversation, addSelectionToConversation, releaseExternalPreview, startWatch, onFileChanged, terminal, fetchReviewFileBefore, recordReviewReject, undoReviewReject, reviewSync, browserOpen, browserUrl, onBrowserOpen, onBrowserClose }: EditorColumnProps & BrowserModeProps & { projectRoot: string | null; workspaceStatus: string; workspaceError?: string | undefined; onBrowserOpenRequest: () => void }): React.ReactElement {
  const dark = useDarkTheme()
  const hasRoot = projectRoot !== null
  const rootKey = projectKey(projectRoot ?? '')
  const cached = useMemo(() => hasRoot ? projectStates.get(rootKey) : undefined, [projectStates, rootKey, hasRoot])
  const persisted = useMemo(() => projectRoot !== null ? (cached ?? loadPersisted(projectRoot)) : {}, [cached, projectRoot])
  const [explorerWidth, setExplorerWidth] = useState(() => Math.min(EXPLORER_MAX_WIDTH, Math.max(EXPLORER_MIN_WIDTH, persisted.explorerWidth ?? EXPLORER_DEFAULT_WIDTH)))
  // 最近一次合法展开宽度（160–360）：拖到 <160 松手收起时用它回填 explorerWidth，保证唤出/⌘B 按上次宽度恢复。
  const lastExplorerWidthRef = useRef(explorerWidth)
  if (explorerWidth >= EXPLORER_MIN_WIDTH && explorerWidth <= EXPLORER_MAX_WIDTH) lastExplorerWidthRef.current = explorerWidth
  // 未打开文件夹（`emUDg`）稿面资源管理器展开 280（区别于用户手动收起态：无根时默认展开一次，选根后仍可由用户 ⌘B 收起）。
  const [explorerCollapsed, setExplorerCollapsed] = useState(() => projectRoot === null ? false : (persisted.explorerCollapsed ?? false))
  // 分栏 <760 自动收起前的用户原状（非 null 表示当前收起是分栏自动收起的，关闭分栏时据此恢复；仅会话内存，绝不写入 localStorage 覆盖用户原偏好）。
  const explorerBeforeAutoCollapseRef = useRef<{ collapsed: boolean; width: number } | null>(null)
  const onToggleExplorerCollapsed = useCallback((forceOpen?: boolean) => {
    // 用户在分栏期间手动唤出/收起资源管理器：清除自动收起快照，尊重其最新选择，关闭分栏时不再回滚覆盖。
    explorerBeforeAutoCollapseRef.current = null
    setExplorerCollapsed((prev) => forceOpen === true ? false : !prev)
  }, [])

  // ── Tab management（A/B 两组独立 tabs + activePath；单栏态 activeGroup 即 A 组） ──
  const [groupA, setGroupA] = useState<EditorGroupState>(() => ({ tabs: cached?.openTabs ?? [], activePath: persisted.activePath ?? null }))
  const [groupB, setGroupB] = useState<EditorGroupState>(() => {
    const initialOpenB = cached?.openTabsB ?? []
    const wantedB = persisted.activePathB ?? initialOpenB[0]?.path ?? null
    const validB = wantedB !== null && initialOpenB.some(t => t.path === wantedB) ? wantedB : initialOpenB[0]?.path ?? null
    return { tabs: initialOpenB, activePath: validB }
  })
  const [focusedGroup, setFocusedGroup] = useState<EditorGroupId>(() => persisted.focusedGroup === 'B' ? 'B' : 'A')
  const [splitEditor, setSplitEditor] = useState(() => persisted.splitEditor ?? false)
  const editorMainRef = useRef<HTMLDivElement | null>(null)
  // 分栏 A 栏份额（0.5 = 等宽 413 | 412）；仅会话内保持，不持久化（每次新开分栏回到等宽）。
  const [splitRatio, setSplitRatio] = useState(DEFAULT_SPLIT_RATIO)
  const splitRatioRef = useRef(splitRatio)
  splitRatioRef.current = splitRatio
  // 聚焦栏跟随分栏开关约束：非分栏态只有 A 组。
  const effectiveFocusGroup: EditorGroupId = splitEditor && focusedGroup === 'B' ? 'B' : 'A'
  const activeGroup = effectiveFocusGroup === 'B' ? groupB : groupA
  const setActiveGroup = effectiveFocusGroup === 'B' ? setGroupB : setGroupA
  const tabs = activeGroup.tabs
  const activePath = activeGroup.activePath
  const setTabs = useCallback((updater: React.SetStateAction<EditorTab[]>) => {
    setActiveGroup(prev => ({
      ...prev,
      tabs: typeof updater === 'function' ? updater(prev.tabs) : updater,
    }))
  }, [setActiveGroup])
  const setActivePath = useCallback((updater: React.SetStateAction<string | null>) => {
    setActiveGroup(prev => ({
      ...prev,
      activePath: typeof updater === 'function' ? updater(prev.activePath) : updater,
    }))
  }, [setActiveGroup])
  const activeTab = useMemo(() => tabs.find(t => t.path === activePath) ?? null, [tabs, activePath])
  /** 是否处于素材预览态（图片 / 视频 / 预览模式 SVG）：状态栏右侧四项切为尺寸/大小/缩放/格式（拿不到项省略）。 */
  const isAssetPreviewTab = activeTab !== null && activeTab.diff === undefined
    && (activeTab.kind === 'image' || activeTab.kind === 'video' || (activeTab.kind === 'svg' && activeTab.viewMode === 'preview'))
  const tabCountTotal = groupA.tabs.length + groupB.tabs.length
  /** 路径重命名后同步修正 activePath。 */
  const mapActivePath = (prev: string | null, from: string, to: string): string | null => {
    if (prev === from) return to
    if (prev !== null && prev.startsWith(`${from}/`)) return to + prev.slice(from.length)
    return prev
  }
  // ── 统一弹窗（替原生 alert/confirm）：confirm=双键确认执行 / info=单键错误告知。
  const [dialog, setDialog] = useState<
    | { kind: 'confirm'; title: string; message: string; warning?: string; confirmLabel: string; danger?: boolean; onConfirm: () => void; onCancel?: () => void }
    | { kind: 'delete'; fileName: string; isDir: boolean; onConfirm: () => void }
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
  /** 预览态实时摘要（按 tab.path 记录，由 PreviewView 回传）：状态栏右侧四项用。 */
  const [previewSummaries, setPreviewSummaries] = useState<Record<string, AssetPreviewSummary>>({})
  /**
   * 光标处符号与当前文件整词出现次数（面包屑「N 处引用」与 F8 词高亮同源真数据）。
   * 参考引用面板跨文件分组另由 `crossRefs`（`readCrossFileReferencesOrFallback`）提供。
   */
  const [symbolInfo, setSymbolInfo] = useState<{
    symbol: { name: string; line: number } | null
    refCount: WordOccurrenceCount | null
    occurrences: WordOccurrenceItem[]
    word: string | null
  } | null>(null)

  // ── S22 AI 修改审查（Agent Inline Diff）状态 ────────────────────────────────
  // 状态按文件记录（`path` → 审查基线 pre-image + 已接受块）；纯内存、不落盘、不持久化。
  // `baseline` = `corumReview/fileBefore` 的 pre-image；拿不到（null）时整个审查态不成立（横幅隐藏）。
  // 接受 = 只在本表记 acceptedIds（不写盘）；拒绝 = 按 pre-image 反向应用选中的块 → 写盘 → 强制刷新全部打开该文件的模型。
  const [reviewStates, setReviewStates] = useState<Record<string, {
    readonly baseline: string
    readonly created: boolean
    readonly acceptedIds: readonly string[]
  }>>({})
  /** 最近一次审查 pre-image 查询的完成版本（切文件/切会话后丢弃过期响应）。 */
  const reviewSeqRef = useRef(0)
  const [reviewBannerVisible, setReviewBannerVisible] = useState(false)
  /**
   * S22 拒绝可撤销：最近一次「拒绝」在 host 记下的撤销点（`corumReview/recordReject` 返回的 recoveryId）。
   * 纯内存、按文件记；**只保留直到退出审查态 / 切文件 / 切会话**（记录本体在 host 落盘由保留期清理）。
   * `null` = 当前没有可撤销的拒绝 ⇒ 不渲染撤销入口。
   */
  const [reviewUndo, setReviewUndo] = useState<{ readonly path: string; readonly recoveryId: string; readonly hunkIds: readonly string[] } | null>(null)
  /** 撤销拒绝进行中（禁用按钮，避免并发写盘）。 */
  const [reviewUndoBusy, setReviewUndoBusy] = useState(false)
  /** 注入回调钉进 ref：`performRejectReview` 的依赖数组保持源码守卫登记的既有形态（不改守卫取样面）。 */
  const recordReviewRejectRef = useRef(recordReviewReject)
  recordReviewRejectRef.current = recordReviewReject
  const undoReviewRejectRef = useRef(undoReviewReject)
  undoReviewRejectRef.current = undoReviewReject
  /** 当前聚焦文件（普通文件 tab；diff / 外部只读预览 / 未命名 / 图片视频 / Markdown 预览态不参与审查）。 */
  const reviewTargetTab = activeTab !== null
    && activeTab.diff === undefined
    && activeTab.preview !== true
    && activeTab.kind !== 'image'
    && activeTab.kind !== 'video'
    && activeTab.kind !== 'markdown'
    && !isNonTreeEditorPath(activeTab.path)
    && !isUntitledPath(activeTab.path)
    ? activeTab
    : null
  const reviewState = reviewTargetTab !== null ? reviewStates[reviewTargetTab.path] : undefined
  const reviewAllHunks = useMemo<ReviewHunk[]>(() => {
    if (reviewTargetTab === null || reviewState === undefined) return []
    return computeReviewHunks(reviewState.baseline, reviewTargetTab.content)
  }, [reviewTargetTab, reviewState])
  const reviewPendingHunks = useMemo(
    () => pendingReviewHunks(reviewAllHunks, reviewState?.acceptedIds ?? []),
    [reviewAllHunks, reviewState],
  )
  const reviewSummary = useMemo(() => summarizeReviewHunks(reviewPendingHunks), [reviewPendingHunks])
  /** 逐块内嵌视图的块数据（稳定引用：块列表变化才重算，避免 MonacoEditor 每次渲染都重挂 view-zone）。 */
  const reviewZoneHunks = useMemo(() => reviewPendingHunks.map((hunk, index) => ({
    id: hunk.id,
    afterStart: hunk.afterStart,
    afterEnd: hunk.afterEnd,
    title: formatReviewHunkTitle(index + 1, reviewPendingHunks.length, hunk.added, hunk.removed),
    lines: hunk.lines,
  })), [reviewPendingHunks])
  /**
   * 查询当前文件的 Agent 改前 pre-image 并建立审查态（**拿不到就隐藏横幅** —— 不降级成禁用钮/只读提示）。
   * 仅在「普通文件 tab 处于前台、有注入面、当前文件还是磁盘态（未 dirty）、且这个磁盘版本还没探测过」时查询；
   * 探测键 = `path\0savedContent`（fs watch 重新载入 / 切换文件 / 保存后才变，打字不触发 RPC）。
   */
  const reviewProbeRef = useRef<string | null>(null)
  useEffect(() => {
    const tab = reviewTargetTab
    if (tab === null || fetchReviewFileBefore === undefined) {
      setReviewBannerVisible(false)
      return
    }
    if (reviewStates[tab.path] !== undefined) {
      setReviewBannerVisible(true)
      return
    }
    setReviewBannerVisible(false)
    const probeKey = `${tab.path}\0${tab.savedContent}`
    if (reviewProbeRef.current === probeKey) return
    reviewProbeRef.current = probeKey
    const seq = ++reviewSeqRef.current
    let cancelled = false
    void fetchReviewFileBefore(tab.path)
      .then(result => {
        if (cancelled || seq !== reviewSeqRef.current) return
        if (result === null || !result.exists || (result.status !== 'content' && result.status !== 'absent')) {
          // 拿不到 pre-image：不建立审查态，横幅保持隐藏（稿面 `nKnfn`）。
          setReviewBannerVisible(false)
          return
        }
        setReviewStates(prev => prev[tab.path] !== undefined ? prev : {
          ...prev,
          [tab.path]: { baseline: result.content, created: result.status === 'absent', acceptedIds: [] },
        })
        setReviewBannerVisible(true)
      })
      .catch(() => {
        if (cancelled || seq !== reviewSeqRef.current) return
        // RPC 失败：不判定为审查态（下次重新探测）。
        reviewProbeRef.current = null
        setReviewBannerVisible(false)
      })
    return () => { cancelled = true }
  }, [reviewTargetTab, fetchReviewFileBefore, reviewStates])
  // S22 拒绝可撤销：撤销入口只对「当前审查目标文件」有效 —— 切文件 / 关 tab / 退出审查态即清除（host 记录按保留期清理）。
  // 切会话由 ProjectEditorColumn 的 `key={projectKey(root ?? '')}` 整组件重挂自然清空。
  useEffect(() => {
    if (reviewUndo === null) return
    const stillReviewed = reviewTargetTab !== null && reviewTargetTab.path === reviewUndo.path && reviewStates[reviewUndo.path] !== undefined
    if (!stillReviewed) setReviewUndo(null)
  }, [reviewTargetTab, reviewUndo, reviewStates])
  /** TS worker 跨文件引用（按文件分组 + definition/import/call/unknown；不可用时回落单文件 `occurrences`）。 */
  const [crossRefs, setCrossRefs] = useState<{ activePath: string; word: string | null; result: CrossFileReferencesResult } | null>(null)
  /**
   * 参考引用手风琴展开状态（S9 20:20 版 `ckJ3N` / `WmQHA`）：默认折叠（常驻资源管理器底部 28px）。
   * F5、面包屑符号点击、展开头 chevron 统一调 `setRefExpanded(v => !v)` —— 不关手风琴存在性、不清 `pinnedReference`。
   */
  const [refExpanded, setRefExpanded] = useState(false)
  /** 显式 Pin（锁定参考面板当前展示的符号与分组）：切 F5 折叠/展开不清；切文件时清。 */
  const [pinnedReference, setPinnedReference] = useState<PinnedReferenceSnapshot | null>(null)
  const toggleReferenceBrowser = useCallback(() => {
    setRefExpanded(v => !v)
  }, [])
  /**
   * 底部「定义预览」（`d6Vs9F`）可见开关：默认收起（`false`），仅 F6 或单击引用 loc 显式唤出；
   * 光标进入函数体绝不自动弹出（持续跟随是旧稿错误语义）。
   */
  const [ctxPanelOpen, setCtxPanelOpen] = useState(false)
  /** 定义预览内容快照（被点引用/定义处前后各 6 行上下文 + 来源路径/行号/语言 + Pin 冻结标记）。 */
  const [previewContext, setPreviewContext] = useState<{
    path: string
    symbolName: string
    focusLine: number
    column: number
    startLine: number
    endLine: number
    bodyLines: string[]
    languageId: string
    pinned: boolean
  } | null>(null)
  const previewSeqRef = useRef(0)
  // S7 底部终端面板（PPTfv）：默认收起（与稿面显式打开态区分，不影响未开终端的 S6/S20 等屏）；高度持久化到 localStorage。
  const terminalEnabled = terminal !== undefined
  const [terminalOpen, setTerminalOpen] = useState(false)
  const [terminalHeight, setTerminalHeightState] = useState(loadTerminalHeight)
  const [terminalMaximized, setTerminalMaximized] = useState(false)
  const [terminalFocusSeq, setTerminalFocusSeq] = useState(0)
  const setTerminalHeight = useCallback((next: number) => {
    const clamped = clampTerminalHeight(next)
    setTerminalHeightState(clamped)
    try { localStorage.setItem(TERMINAL_HEIGHT_STORAGE_KEY, String(clamped)) } catch { /* 隐私模式等写失败不影响拖拽 */ }
  }, [])
  /** 打开终端：点亮编辑器区域、收起互斥的底部上下文窗（PPw9H），并在挂载后把焦点送进 shell（I3mG0Q）。 */
  const openTerminalPanel = useCallback(() => {
    showEditor()
    setCtxPanelOpen(false)
    setTerminalOpen(true)
    setTerminalFocusSeq(n => n + 1)
  }, [showEditor])
  const toggleTerminalPanel = useCallback(() => {
    if (terminalOpen) setTerminalOpen(false)
    else openTerminalPanel()
  }, [terminalOpen, openTerminalPanel])
  /** F8 词高亮开关（由聚焦 MonacoEditor 回传；驱动 F8 导航 HUD 与 F3 步进）。 */
  const [wordHighlightEnabled, setWordHighlightEnabled] = useState(false)
  /** 上一个 / 下一个显式跳转后的命中序号（1 起）；光标或命中词变化时清回 null 按光标位置推导。 */
  const [highlightStepIndex, setHighlightStepIndex] = useState<number | null>(null)
  /** 当前模型 Error 级诊断数（Monaco markers）。 */
  const [diagnosticsCount, setDiagnosticsCount] = useState(0)
  /** S5 自建查找替换会话（按编辑器组记录，只有聚焦组在面包屑与代码区之间渲染横幅）。 */
  const [findSessions, setFindSessions] = useState<Record<EditorGroupId, FindSession | null>>({ A: null, B: null })
  /** 查找横幅面包屑计数「{i} / {总} 匹配」（稿面 `gMeNc`）与横幅打开标记。 */
  const [findBannerOpen, setFindBannerOpen] = useState(false)
  const [findBreadcrumbCount, setFindBreadcrumbCount] = useState<string | null>(null)
  /** 面包屑回溯栈（真实光标落点历史；回溯 ←/→ 唯一入口在面包屑）。 */
  const [navHistory, setNavHistory] = useState<NavHistoryState>({ entries: [], index: -1 })
  /** S21 快速打开与命令面板：`null`=关闭；`{ initialQuery }` 标记本次唤出的预置输入（`⌘P`='' / `⇧⌘P`='>'）。 */
  const [quickPick, setQuickPick] = useState<{ initialQuery: string } | null>(null)
  /** 一次 BFS 扫描得到的全部候选文件（工作区相对路径 + 所属根，切根后旧结果视为空）。 */
  const [quickPickScan, setQuickPickScan] = useState<{ root: string; files: string[] }>({ root: '', files: [] })
  const [quickPickScanning, setQuickPickScanning] = useState(false)
  const quickPickScanSeqRef = useRef(0)
  /** git 状态摘要（`gitCore` RPC；拿不到 = null，对应文案降级省略）。 */
  const [gitSummary, setGitSummary] = useState<GitStatusSummary | null>(null)
  /**
   * S8「源代码管理」826 全宽独占视图开关（用户 2026-12-31 裁决：S8 占满 826 全宽，
   * 盖住编辑器列；激活时 `comparisonSidebar` 让位/隐藏，关掉后恢复）。
   */
  const [scmOpen, setScmOpen] = useState(false)
  /** S8 屏只读数据（`gitCore` panelStatus + listChanges + recentLog；null = 尚未拉到）。 */
  const [scmData, setScmData] = useState<SourceControlData | null>(null)
  /** S8 提交信息输入框值（`commitStaged` 的 message）。 */
  const [scmCommitMessage, setScmCommitMessage] = useState('')
  /** S8 写操作进行中（防重复点；写操作完成后 bump treeRefreshGen 重拉数据）。 */
  const [scmBusy, setScmBusy] = useState(false)
  /** 分支 chip 的 `↑N ↓M`（`gitCore/aheadBehind`；面板打开/写操作后重读）。 */
  const [scmAheadBehind, setScmAheadBehind] = useState<{ ahead: number; behind: number; upstream: string | null; hasRemote: boolean } | null>(null)
  /**
   * S14「行级暂存」打开状态（`{ file, staged }`；`null` = 未打开，显示 S8）。
   * 从 S8 文件行进入（点行），返回时回到 S8。
   */
  const [lineStage, setLineStage] = useState<{ file: string; staged: boolean } | null>(null)
  /** S14 的 diff 数据（`gitCore/lineDiff`；`null` = 尚未拉到）。 */
  const [lineStageDiff, setLineStageDiff] = useState<LineDiffResult | null>(null)
  /**
   * S13「分支管理」826 全宽独占视图开关（`mVjgJ`；`false` = 未打开，显示 S8）。
   * 从 S8 头部分支 chip 进入，返回时回到 S8。
   */
  const [branchOpen, setBranchOpen] = useState(false)
  /** S13 分支总览（`gitCore/branchOverview`；`null` = 尚未拉到）。 */
  const [branchOverview, setBranchOverview] = useState<BranchOverview | null>(null)
  /** S13 切换失败的明确错误文案（`null` = 无错误）；成功切换后清空。 */
  const [branchSwitchError, setBranchSwitchError] = useState<string | null>(null)
  /** S13 正在切换的分支名（行内按钮禁用/文案；`null` = 无进行中的切换）。 */
  const [branchSwitching, setBranchSwitching] = useState<string | null>(null)
  /**
   * S12「变更图谱」826 全宽独占视图开关（`Frmwy`；`false` = 未打开，显示 S8）。
   * 从 S8 头部「变更图谱」钮 / 快速打开命令 `Git：打开变更图谱` 进入，返回时回到 S8。
   */
  const [graphOpen, setGraphOpen] = useState(false)
  /** S12 图谱数据（`gitCore/commitGraph`；`null` = 尚未拉到）。 */
  const [graphData, setGraphData] = useState<CommitGraphData | null>(null)
  /** S12 当前选中的提交 hash（`null` = 还没选中；数据到了默认选 HEAD / 第一条）。 */
  const [graphSelectedHash, setGraphSelectedHash] = useState<string | null>(null)
  /** S12 选中提交详情（`gitCore/commitDetail`；`null` = 尚未拉到）。 */
  const [graphDetail, setGraphDetail] = useState<CommitDetail | null>(null)
  /** S12 详情加载中（detail 面板显示「正在读取文件列表…」）。 */
  const [graphDetailLoading, setGraphDetailLoading] = useState(false)
  /** S12 只读刷新计数（刷新钮 bump；不触发任何写操作）。 */
  const [graphRefreshGen, setGraphRefreshGen] = useState(0)
  /**
   * S18「提交 Diff」当前查看的提交 hash（`null` = 未打开，仍在变更图谱）。
   * 从 S12 详情面板「查看 diff」/ 文件列表行进入，返回时回到变更图谱。
   */
  const [commitDiffHash, setCommitDiffHash] = useState<string | null>(null)
  /** S18 从文件行进入时聚焦的文件（`null` = 无）；返回时清空。 */
  const [commitDiffFocus, setCommitDiffFocus] = useState<string | null>(null)
  /** S18 提交详情（`gitCore/commitDetail`；`null` = 尚未拉到）。 */
  const [commitDiffDetail, setCommitDiffDetail] = useState<CommitDetail | null>(null)
  /** S18 逐文件改前 / 改后内容（`gitCore/commitFileDiff`；`null` = 尚未拉到）。 */
  const [commitDiffFiles, setCommitDiffFiles] = useState<CommitFileDiff[] | null>(null)
  /** S18 详情 / 文件 diff 加载中。 */
  const [commitDiffLoading, setCommitDiffLoading] = useState(false)
  /**
   * S16「Blame」当前归因的文件（仓库内相对路径；`null` = 未打开，显示 S8）。
   * 从 S8 文件行的 Blame 钮进入，返回时回到源代码管理。
   */
  const [blameFile, setBlameFile] = useState<string | null>(null)
  /** S16 逐行归因（`gitCore/fileBlame`；`null` = 尚未拉到）。 */
  const [blameData, setBlameData] = useState<FileBlame | null>(null)
  /** S16 Blame 加载中。 */
  const [blameLoading, setBlameLoading] = useState(false)
  /** S16 只读刷新计数（刷新钮 bump；不触发任何写操作）。 */
  const [blameRefreshGen, setBlameRefreshGen] = useState(0)
  /**
   * S16 里点提交头打开 S18 提交 Diff 时「返回应回到的 Blame 文件」（`null` = 不是从 Blame
   * 进来的 ⇒ 返回回变更图谱）。提交 Diff 返回后据此回到同一文件的 Blame。
   */
  const [commitDiffBackToBlame, setCommitDiffBackToBlame] = useState<string | null>(null)
  /**
   * S15「Stash」826 全宽独占视图开关（`eQukx`；`false` = 未打开，显示 S8）。
   * 从 S8 头部「更多」菜单的 Stash 项进入，返回时回到源代码管理。
   */
  const [stashOpen, setStashOpen] = useState(false)
  /** S15 Stash 列表（`gitCore/stashList`；`null` = 尚未拉到）。 */
  const [stashData, setStashData] = useState<StashListData | null>(null)
  /** S15 写操作的明确错误（含 pop 冲突：条目已保留、请手动处理）；成功 / 刷新后清空。 */
  const [stashError, setStashError] = useState<string | null>(null)
  /** S15 只读刷新计数（刷新钮 / 写操作后 bump）。 */
  const [stashRefreshGen, setStashRefreshGen] = useState(0)
  /**
   * S17「合并冲突」826 全宽独占视图开关（`ndlfb`；`false` = 未打开，显示 S8）。
   * 触发时机（第十阶段，2026-12-31）：① S8 / S13 的 `pull` 返回 `conflict:true`（冲突现场
   * 已保留）⇒ 自动打开本屏；② 打开源代码管理时探测到「合并中 + 有冲突文件」⇒ 自动打开
   * （每次进入只自动开一次）；③ S8 的冲突入口行 / 视图内返回后仍可手动再进。
   * 返回源代码管理**不丢冲突现场**（不动工作树 / index / MERGE_HEAD）。
   */
  const [conflictOpen, setConflictOpen] = useState(false)
  /** S17 冲突状态（`gitCore/conflictStatus`；`null` = 尚未拉到）。 */
  const [conflictData, setConflictData] = useState<ConflictStatusData | null>(null)
  /** S17 写操作的明确错误（解决失败 / 完成合并被拒 / 放弃合并失败）。 */
  const [conflictError, setConflictError] = useState<string | null>(null)
  /** S17 只读刷新计数（刷新钮 / 写操作后 bump）。 */
  const [conflictRefreshGen, setConflictRefreshGen] = useState(0)
  /** 本次进入源代码管理是否已经做过「自动打开冲突屏」的探测（避免反复弹开）。 */
  const conflictAutoProbeRef = useRef(false)
  /** 资源管理器外部触发根目录新建输入行的信号（tab 条 `+` 已改为新建未命名内存 tab，不再触发它，保留给 ExplorerPane 兼容 prop）。 */
  const [createRequestSignal] = useState(0)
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
  /** 未命名 tab 的「保存到」面板状态（null = 关闭；非 null 时渲染 SaveAsPanel）。closeOnSave=「保存并关闭」串联：保存成功后关该 tab。 */
  const [saveAsPanelState, setSaveAsPanelState] = useState<{ tabPath: string; defaultName: string; closeOnSave?: boolean } | null>(null)
  /** 单个脏 tab 关闭确认目标（`CHvqi` 三键对话框；null = 不弹）。 */
  const [unsavedCloseTarget, setUnsavedCloseTarget] = useState<{ groupId: EditorGroupId; path: string; title: string } | null>(null)
  const [unsavedCloseBusy, setUnsavedCloseBusy] = useState(false)
  /** 保存面板正在写盘（busy 时禁用面板输入/按钮并禁止 Esc 取消）。 */
  const [saveAsBusy, setSaveAsBusy] = useState(false)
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
  // 树内手动多选集合提到 EditorColumn 持有：收起时 ExplorerPane 卸载也不丢「展开态与选中项都记住」（会话内保持，不落 localStorage）。
  const [explorerSelection, setExplorerSelection] = useState<string[]>([])
  // 文件树刷新生成号（watch / 新建 / 删除 / 重命名后 bump → ExplorerPane 重载受影响目录）。
  const [treeRefreshGen, setTreeRefreshGen] = useState(0)

  /**
   * S6 `YQMvB` / `J9fxW`：开启左右分栏时若「工作区可用宽度 < 760」自动收起右侧面板。
   * 宽度测量方案：只读编辑器列容器 `editorMainRef.current.getBoundingClientRect().width`（编辑器区当前实际可用外宽，
   * 已扣除左侧栏/会话栏与右侧资源管理器占位：826 面板展开 280 资源管理器时为 545 < 760 ⇒ 收起后释放为 826 → 每栏 413）。
   * 不用 `window.innerWidth` 兜底：整窗宽还包含左栏/会话栏（合计可达 772px），不能代表编辑器工作区可用宽度；
   * 测得 ≤ 0（jsdom 无布局等未测量环境）时不触发自动收起，避免误判把用户展开的资源管理器收掉。
   * 只在**开启分栏前**（`setSplitEditor(true)` 同一拍、DOM 尚未重排成 50/50 分栏时）求值一次并保存原状态快照，
   * 绝不拿开启分栏后变化后的宽度反复判断（本回调由 `explorerBeforeAutoCollapseRef` 保证每次分栏会话最多触发一次），
   * 因此不会在 760 临界附近来回抖动。
   */
  const applySplitAutoCollapse = useCallback(() => {
    if (explorerBeforeAutoCollapseRef.current !== null) return
    const available = editorMainRef.current?.getBoundingClientRect().width ?? 0
    if (available <= 0) return
    if (shouldAutoCollapseExplorerForSplit(available)) {
      explorerBeforeAutoCollapseRef.current = { collapsed: explorerCollapsed, width: explorerWidth }
      setExplorerCollapsed(true)
    }
  }, [explorerCollapsed, explorerWidth])

  /** 关闭分栏时恢复自动收起前的资源管理器原收起态与原宽度（若用户分栏期间手动改过则快照已清空、不动）。 */
  const restoreExplorerAfterSplit = useCallback(() => {
    const snapshot = explorerBeforeAutoCollapseRef.current
    explorerBeforeAutoCollapseRef.current = null
    if (snapshot === null) return
    setExplorerCollapsed(snapshot.collapsed)
    setExplorerWidth(snapshot.width)
  }, [])

  // 刷新恢复场景：localStorage 已记 splitEditor=true 时，挂载首帧按持久化的用户原 `explorerCollapsed` 补做一次 <760 判定。
  const didInitialSplitCollapseCheckRef = useRef(false)
  useLayoutEffect(() => {
    if (didInitialSplitCollapseCheckRef.current) return
    didInitialSplitCollapseCheckRef.current = true
    if (splitEditor) applySplitAutoCollapse()
  }, [splitEditor, applySplitAutoCollapse])

  // ── S23 `FkQSZ`「Markdown 双栏同步预览（S23）时，自动释放全部 826 宽」 ──
  // 与 S6 `splitEditor` 共用 `explorerBeforeAutoCollapseRef` 快照通道但互不覆盖快照：
  // ① 首次进入 Markdown 双栏时若资源管理器处于展开态，记录 `{collapsed, width}` 快照并收起；
  //    已处于自动收起（快照非 null）或用户本来就收起时不重复触发、不覆盖原快照。
  // ② Markdown 双栏退出且 S6 分栏未接管时，按快照恢复原收起态与原宽度；用户在双栏期间手动唤出/收起过资源管理器
  //    （`onToggleExplorerCollapsed` 已把快照清空）则尊重用户最新选择、不回滚。
  // ③ 持久化沿用 `persistedExplorerCollapsed`（快照存在期间写用户原收起态），绝不把临时收起写进 localStorage。
  // S23 双栏 Monaco 实例引用（A/B 两组各自保存，避免 S6 分栏时跨组串线；离开 split 态由 Monaco 卸载回调清空）。
  const [mdSyncEditors, setMdSyncEditors] = useState<Record<EditorGroupId, MarkdownSyncSourceEditor | null>>({ A: null, B: null })
  const activeMarkdownSplit = activeTab?.kind === 'markdown' && activeTab.viewMode === 'split'
  const applyMarkdownSplitAutoCollapse = useCallback(() => {
    if (explorerBeforeAutoCollapseRef.current !== null || explorerCollapsed) return
    explorerBeforeAutoCollapseRef.current = { collapsed: explorerCollapsed, width: explorerWidth }
    setExplorerCollapsed(true)
  }, [explorerCollapsed, explorerWidth])
  const prevMarkdownSplitRef = useRef(false)
  useLayoutEffect(() => {
    const wasSplit = prevMarkdownSplitRef.current
    prevMarkdownSplitRef.current = activeMarkdownSplit
    // 只在「进入 split」的沿触发收起、在「退出 split」的沿恢复；用户在 split 期间手动唤出资源管理器时
    // `activeMarkdownSplit` 仍为 true，effect 不重复触发，不会把用户刚展开的面板又收回去。
    if (activeMarkdownSplit && !wasSplit) applyMarkdownSplitAutoCollapse()
    else if (!activeMarkdownSplit && wasSplit && !splitEditor) restoreExplorerAfterSplit()
    // 若退出 Markdown split 时 S6 `splitEditor` 仍开着，快照保留不释放，待 `splitEditor` 关闭时由其既有
    // `closeSplitEditor` → `restoreExplorerAfterSplit` 统一恢复（避免两套分栏互相提前弹开面板）。
  }, [activeMarkdownSplit, splitEditor, applyMarkdownSplitAutoCollapse, restoreExplorerAfterSplit])

  // 持久化给用户的资源管理器收起态：分栏自动收起只是临时视图态，写盘/缓存时记用户原收起态，避免刷新后把临时收起固化成用户偏好。
  const persistedExplorerCollapsed = explorerBeforeAutoCollapseRef.current?.collapsed ?? explorerCollapsed

  // 持久化到 projectStates：openTabs/tabs/activePath 为 A 组（与既有脏检查/缓存契约兼容），
  // B 组独立写 openTabsB/tabsB/activePathB/splitEditor/focusedGroup。
  // 外部只读预览与未命名内存 tab（`untitled://`）都不进持久化缓存（重启后不恢复）。
  useLayoutEffect(() => {
    // 无根空态不读写项目缓存（避免用空根键污染 localStorage 与 projectStates）。
    if (projectRoot === null) return
    const persistable = (t: EditorTab): boolean => !isExternalPreviewPath(t.path) && !isUntitledPath(t.path)
    const cleanPath = (p: string | null): string | null => p !== null && !isExternalPreviewPath(p) && !isUntitledPath(p) ? p : null
    projectStates.set(projectKey(projectRoot), {
      openTabs: groupA.tabs.filter(persistable),
      tabs: groupA.tabs.filter(persistable).map(t => t.path),
      activePath: cleanPath(groupA.activePath),
      expandedDirs,
      explorerWidth,
      explorerCollapsed: persistedExplorerCollapsed,
      splitEditor,
      openTabsB: groupB.tabs.filter(persistable),
      tabsB: groupB.tabs.filter(persistable).map(t => t.path),
      activePathB: cleanPath(groupB.activePath),
      focusedGroup: effectiveFocusGroup,
    })
  }, [projectStates, projectRoot, groupA, groupB, effectiveFocusGroup, splitEditor, expandedDirs, explorerWidth, persistedExplorerCollapsed])

  // ── 持久化（localStorage：A/B 两组 tabs/activePath + splitEditor + 资源管理器状态） ──
  useEffect(() => {
    if (projectRoot === null) return
    const cleanPath = (p: string | null): string | null => p !== null && !isExternalPreviewPath(p) && !isUntitledPath(p) ? p : null
    const state: PersistedEditorState = {
      tabs: groupA.tabs.filter(t => !isExternalPreviewPath(t.path) && !isUntitledPath(t.path)).map(t => t.path),
      activePath: cleanPath(groupA.activePath),
      explorerWidth,
      explorerCollapsed: persistedExplorerCollapsed,
      expandedDirs,
      splitEditor,
      tabsB: groupB.tabs.filter(t => !isExternalPreviewPath(t.path) && !isUntitledPath(t.path)).map(t => t.path),
      activePathB: cleanPath(groupB.activePath),
      focusedGroup: effectiveFocusGroup,
    }
    try {
      localStorage.setItem(`${STORAGE_KEY}:${projectKey(projectRoot)}`, JSON.stringify(state))
    } catch {
      // localStorage 写失败（隐私模式）不影响功能
    }
  }, [projectRoot, groupA, groupB, effectiveFocusGroup, splitEditor, explorerWidth, persistedExplorerCollapsed, expandedDirs])

  // 两组共享的「外部重读并回写」逻辑：同 path 同时出现在 A/B 组时同步刷新两组内容。
  const reloadPathsIntoGroups = useCallback((paths: readonly string[]) => {
    for (const path of paths) {
      void readFile(path).then(result => {
        const apply = (prev: EditorTab[]): EditorTab[] => prev.map(current => {
          if (current.path !== path) return current
          if (!result.ok || result.value === undefined) {
            const msg = result.error?.message ?? '读取失败'
            // 再次读到超限失败视为一次新的超限事实：复位收起标记让横幅重新出现（与外部冲突新推送复位一致）。
            return { ...current, error: msg, ...(isFileTooLargeError(msg) ? { readonlyBannerDismissed: false } : {}) }
          }
          if (current.content !== current.savedContent) return result.value.content === current.content
            ? { ...current, savedContent: current.content, externalChanged: false, error: null }
            : { ...current, externalChanged: result.value.content !== current.savedContent }
          return { ...current, content: result.value.content, savedContent: result.value.content, error: null, externalChanged: false }
        })
        setGroupA(prev => ({ ...prev, tabs: apply(prev.tabs) }))
        setGroupB(prev => ({ ...prev, tabs: apply(prev.tabs) }))
      }).catch(() => {})
    }
  }, [readFile])

  // ── 启动时恢复持久化的 tabs（内容从磁盘重载） ──
  const restoredRef = useRef(cached !== undefined)
  useEffect(() => {
    reloadPathsIntoGroups([...(cached?.openTabs ?? []), ...(cached?.openTabsB ?? [])].map(t => t.path))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    // 无根空态没有可恢复的磁盘相对路径（外部预览令牌不持久化、不随项目恢复）。
    if (projectRoot === null || restoredRef.current) return
    restoredRef.current = true
    // 合成 tab（对比 diff `diff://…`、Review 卡的改动 diff `reviewdiff://…`、未命名 `untitled://…`）
    // 都**不能**恢复：前两者内容不在普通文件里，未命名 tab 只活在内存中，重启后按普通
    // 文件 tab 恢复会去 readFile 一个假路径，得到一个报错的坏 tab。
    const isRestorablePath = (p: string): boolean =>
      !p.startsWith(DIFF_PATH_PREFIX) && !p.startsWith(REVIEW_DIFF_PREFIX) && !isUntitledPath(p) && !isExternalPreviewPath(p)
    const restoreInto = (setter: React.Dispatch<React.SetStateAction<EditorGroupState>>, wantedActive: string | null, rawPaths: string[]): void => {
      const paths = rawPaths.filter(isRestorablePath)
      if (paths.length === 0) return
      const validActive = wantedActive !== null && paths.includes(wantedActive) ? wantedActive : paths[0]
      setter(prev => ({ ...prev, activePath: prev.activePath ?? validActive }))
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
          ...(kind !== null ? { kind, viewMode: initialViewModeForKind(kind) } : {}),
        }
        setter(prev => prev.tabs.some(t => t.path === path) ? prev : { ...prev, tabs: [...prev.tabs, placeholder] })
        // 图片/视频是二进制——不 read（host 也会拒绝），内容恒空。
        if (kind === 'image' || kind === 'video') continue
        readFile(path).then((result) => {
          const apply = (t: EditorTab): EditorTab => {
            if (t.path !== path) return t
            if (result.ok && result.value !== undefined) {
              return { ...t, content: result.value.content, savedContent: result.value.content, language: result.value.language || t.language }
            }
            return { ...t, error: result.error?.message ?? '读取失败' }
          }
          setter(prev => ({ ...prev, tabs: prev.tabs.map(apply) }))
        }).catch((err) => {
          setter(prev => ({ ...prev, tabs: prev.tabs.map(t => t.path === path ? { ...t, error: String(err) } : t) }))
        })
      }
    }
    restoreInto(setGroupA, persisted.activePath ?? null, persisted.tabs ?? [])
    if (persisted.splitEditor === true) {
      restoreInto(setGroupB, persisted.activePathB ?? null, persisted.tabsB ?? [])
    }
    if ((persisted.tabs?.length ?? 0) > 0 || (persisted.tabsB?.length ?? 0) > 0) showEditor()
  }, [persisted, projectRoot, readFile, showEditor])

  /** Open a file tab (or switch to it if already open) 到指定分组（默认当前聚焦组）。 */
  const openFileInGroup = useCallback(async (groupId: EditorGroupId, path: string, opts?: { preview?: boolean; pin?: boolean }) => {
    const wantPreview = opts?.preview ?? false
    // 打开文件时自动点亮编辑器区域（取消默认隐藏），并聚焦目标分组。
    showEditor()
    setFocusedGroup(groupId)
    const targetGroup = groupId === 'B' ? groupB : groupA
    const setter = groupId === 'B' ? setGroupB : setGroupA
    // Already open? Just activate；pin=true 同时取消预览态（双击树文件）。
    const existing = targetGroup.tabs.find(t => t.path === path)
    if (existing !== undefined && !isExternalPreviewPath(path)) {
      setter(prev => ({
        ...prev,
        activePath: path,
        tabs: opts?.pin === true && existing.preview ? prev.tabs.map(t => t.path === path ? { ...t, preview: false } : t) : prev.tabs,
      }))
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
      // 用户裁决 2026-12-30：`.md` 打开默认源码态（S10 首屏），svg 等其它预览仍默认预览态。
      ...(kind !== null ? { kind, viewMode: initialViewModeForKind(kind) } : {}),
    }
    // 预览位被顶替的旧 tab 也是一次「关闭」：外部预览令牌一并撤销
    // （否则「单预览位替换」会让登记只增不减）。
    if (wantPreview) releaseExternalTabs(targetGroup.tabs.filter(t => t.preview && t.path !== path).map(t => t.path))
    setter(prev => {
      // 预览 tab 替换本组已有预览位（VS Code 单预览语义，各组独立）。
      const base = wantPreview ? prev.tabs.filter(t => !t.preview) : prev.tabs
      return { ...prev, tabs: [...base.filter(t => t.path !== path), newTab], activePath: path }
    })
    // 图片/视频是二进制——不 read（host 端对二进制扩展名也直接拒绝），
    // 内容恒空，预览组件自取（图片 readBinary / 视频 /corumfs URL）。
    if (kind === 'image' || kind === 'video') return
    try {
      const result = await readFile(path)
      const loaded = result.ok && result.value !== undefined ? result.value : null
      const msg = result.error?.message ?? '读取失败'
      const applyLoaded = (t: EditorTab): EditorTab => {
        if (t.path !== path) return t
        if (loaded !== null) {
          return { ...t, content: loaded.content, savedContent: loaded.content, language: loaded.language || t.language, externalChanged: false }
        }
        return { ...t, error: msg }
      }
      setter(prev => ({ ...prev, tabs: prev.tabs.map(applyLoaded) }))
      // 同一文件同时开在另一组时同步加载结果，避免另一组停在 placeholder 空串。
      const otherSetter = groupId === 'B' ? setGroupA : setGroupB
      otherSetter(prev => prev.tabs.some(t => t.path === path) ? { ...prev, tabs: prev.tabs.map(applyLoaded) } : prev)
    } catch (err) {
      const msg = String(err)
      setter(prev => ({ ...prev, tabs: prev.tabs.map(t => t.path === path ? { ...t, error: msg } : t) }))
    }
  }, [groupA, groupB, readFile, showEditor, releaseExternalTabs])

  /** 新建未命名内存 tab 到指定组并激活、聚焦；不进资源管理器、不落盘、不持久化。 */
  const createUntitledTab = useCallback((groupId: EditorGroupId) => {
    const n = nextUntitledNumber([groupA.tabs, groupB.tabs])
    const path = `${UNTITLED_PATH_PREFIX}${n}`
    const newTab: EditorTab = {
      path,
      title: `未命名-${n}`,
      content: '',
      savedContent: '',
      language: 'plaintext',
      error: null,
      externalChanged: false,
      preview: false,
    }
    showEditor()
    setFocusedGroup(groupId)
    const setter = groupId === 'B' ? setGroupB : setGroupA
    setter(prev => ({
      ...prev,
      // 新建 tab 是固定 tab（非单击预览位），不挤掉本组已有预览 tab。
      tabs: prev.tabs.some(t => t.path === path) ? prev.tabs : [...prev.tabs, newTab],
      activePath: path,
    }))
  }, [groupA.tabs, groupB.tabs, showEditor])

  /** 当前聚焦组的 openFile（供面包屑跳转 / 资源管理器 / 快捷键 / 服务入口）。 */
  const openFile = useCallback(
    (path: string, opts?: { preview?: boolean; pin?: boolean }) => openFileInGroup(effectiveFocusGroup, path, opts),
    [openFileInGroup, effectiveFocusGroup],
  )

  // ── 空态「打开文件夹」与「打开文件 / 新建文件 / 拖入文件」（`I2gYz` / `emUDg` 用户裁决 1/2） ──
  const [openFolderBusy, setOpenFolderBusy] = useState(false)
  /** 手动打开文件夹：pickDirectory → workspace.select(path, true)（ManualWorkspaceSource 的 select 即记为手动覆盖）。 */
  const openFolderByPicker = useCallback(async (): Promise<void> => {
    if (openFolderBusy) return
    setOpenFolderBusy(true)
    try {
      const picked = await pickFolderPath()
      if (picked === null) return
      workspaceSource.select(picked, true)
      showEditor()
    } catch (err) {
      showError(`打开文件夹失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setOpenFolderBusy(false)
    }
  }, [openFolderBusy, workspaceSource, showEditor, showError])

  /** 打开磁盘绝对路径：在工作区根内走 `openFile`（工作区相对路径），区外走 `corumFs/openExternalPreview` 只读预览。 */
  const openAbsoluteFilePath = useCallback(async (absolutePath: string): Promise<void> => {
    if (absolutePath === '') return
    const rel = workspaceRelativePath(projectRoot, absolutePath)
    try {
      if (rel !== null) {
        await openFile(rel, { pin: true })
        return
      }
      const previewPath = await registerExternalPreview(absolutePath)
      await openFile(previewPath, { pin: true })
    } catch (err) {
      showError(`打开文件失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }, [projectRoot, openFile, showError])

  /** `⌘O` 打开文件：原生文件选择框 → 工作区内 openFile / 区外 openExternalPreview。 */
  const openFileByPicker = useCallback(async (): Promise<void> => {
    const picked = await pickFilePath()
    if (picked !== null) await openAbsoluteFilePath(picked)
  }, [openAbsoluteFilePath])

  /** `⌘N` 新建文件：未打开文件夹时 `SaveAsPanel` 会读到 host 残留根目录，按裁决降级不建未命名 tab。 */
  const createUntitledIfRoot = useCallback((groupId: EditorGroupId) => {
    if (projectRoot === null) return
    createUntitledTab(groupId)
  }, [projectRoot, createUntitledTab])

  // `⌘O` / `⌘N` 快捷键（capture 阶段，守卫同 ⌘B / ⌘⇧V）。
  // Monaco 0.56 未占用 `CtrlCmd+KeyO` / `CtrlCmd+KeyN`（源码核查见交付）；`⇧⌘P` / `⌘P` 属 S21 屏，此处不接监听。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.repeat) return
      if (!isEditorShortcutInScope(e.target, editorMainRef.current)) return
      const key = e.key.toLowerCase()
      const cmd = (e.metaKey && !e.ctrlKey) || (e.ctrlKey && !e.metaKey)
      if (!cmd || e.altKey) return
      if (!e.shiftKey && key === 'o') {
        e.preventDefault()
        e.stopPropagation()
        void openFileByPicker()
        return
      }
      // 未打开文件夹时 `⌘N` 不响应（不 preventDefault，避免静默吞掉系统默认行为后又无反馈）。
      if (!e.shiftKey && key === 'n' && projectRoot !== null) {
        e.preventDefault()
        e.stopPropagation()
        createUntitledTab(effectiveFocusGroup)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [openFileByPicker, createUntitledTab, projectRoot, effectiveFocusGroup])

  /** 拖入外部文件落点处理（只收 `dataTransfer.files`；tab 内部拖排无 Files 类型，不进入此分支）。 */
  const handleExternalFilesDrop = useCallback((dt: DataTransfer): void => {
    const files = Array.from(dt.files ?? [])
    const uriList = dt.getData('text/uri-list')
    const paths: string[] = []
    for (const file of files) {
      const p = resolveDroppedFilePath(file, uriList)
      if (p !== null && !paths.includes(p)) paths.push(p)
    }
    if (paths.length === 0) {
      if (files.length > 0) showError('无法获取拖入文件的磁盘路径（当前环境未暴露文件路径桥）')
      return
    }
    void (async () => {
      for (const p of paths) await openAbsoluteFilePath(p)
    })()
  }, [openAbsoluteFilePath, showError])

  // ── 面包屑回溯历史 / git 状态摘要（依赖 openFile / treeRefreshGen，放在其声明之后） ──
  // 注意：仅在「切文件 / 光标停稳 >300ms」时记一次落点，避免逐字符移动把栈刷满。
  const navSuppressRef = useRef(false)
  useEffect(() => {
    if (activePath === null || navSuppressRef.current) return
    const timer = setTimeout(() => {
      if (!navSuppressRef.current) {
        setNavHistory(prev => pushNavHistory(prev, { path: activePath, line: cursorPos.line, column: cursorPos.column }))
      }
    }, 300)
    return () => clearTimeout(timer)
  }, [activePath, cursorPos.line, cursorPos.column])

  // F5 切换参考浏览器、F6 切换底部上下文窗（稿面交互整理：「F5 / F6 切换参考与上下文」）。
  // 必须挂 capture 阶段（与 ⌘S / ⌘\ 一致）：焦点在 xterm（textarea.xterm-helper-textarea）时，
  // xterm 在 textarea 自己的 keydown 监听里把 F5–F12 当成终端功能键（\x1b[17~ 等）并 cancel(force=true)
  // （preventDefault + stopPropagation，见 CoreBrowserTerminal.ts:1061/1099/1325-1326），bubble 阶段收不到。
  // window capture 先于 xterm 触发，preventDefault + stopPropagation 同时阻止 F6 写进 shell。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F5' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        e.stopPropagation()
        toggleReferenceBrowser()
      } else if (e.key === 'F6' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        e.stopPropagation()
        // F6 定义预览与底部终端互斥（PPw9H / bzmjh）：仅打开预览时收起终端；关闭预览不影响终端。
        if (ctxPanelOpen) setCtxPanelOpen(false)
        else {
          setTerminalOpen(false)
          setCtxPanelOpen(true)
        }
      } else if (e.ctrlKey && !e.metaKey && !e.altKey && e.code === 'Backquote') {
        // Ctrl+Backquote（⌃`）：开关底部终端（Monaco 0.56 未绑定 KeyCode.Backquote，见核查记录）。
        if (terminalEnabled) {
          e.preventDefault()
          e.stopPropagation()
          toggleTerminalPanel()
        }
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [toggleReferenceBrowser, ctxPanelOpen, terminalEnabled, terminalOpen, toggleTerminalPanel])

  // S20 项目搜索面板显隐（默认关闭 ⇒ 未打开时与 S9/S19 的 tab 条/面包屑/状态栏/右列完全 0 差异）。
  const [projectSearchOpen, setProjectSearchOpen] = useState(false)
  // 再唤出：① 全局 ⇧⌘F / Ctrl+Shift+F（VS Code 项目搜索标准键位）② `corum:open-project-search` 信号事件。
  useEffect(() => {
    if (searchProject === undefined) return
    const onKey = (e: KeyboardEvent) => {
      const isSearchChord = (e.metaKey && e.shiftKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'f')
        || (e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'f')
      if (isSearchChord) {
        e.preventDefault()
        setProjectSearchOpen(true)
      }
    }
    const onOpenSignal = (): void => { setProjectSearchOpen(true) }
    window.addEventListener('keydown', onKey)
    window.addEventListener(OPEN_PROJECT_SEARCH_EVENT, onOpenSignal)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener(OPEN_PROJECT_SEARCH_EVENT, onOpenSignal)
    }
  }, [searchProject])

  /** 鼠标点击命中行：走既有 `openFile` 打开/激活 tab 后，经 Monaco bridge 定位并聚焦代码区（可直接编辑）。 */
  const openProjectSearchMatch = useCallback(async (path: string, line: number, column: number) => {
    await openFile(path, { pin: true })
    requestAnimationFrame(() => {
      const monaco = getCorumMonacoInstance()
      if (monaco?.revealWordOccurrence !== undefined) monaco.revealWordOccurrence(line, column)
      else monaco?.revealLine?.(line)
    })
  }, [openFile])

  /**
   * 面板内 F3 键盘步进：跳转后焦点留在面板内（不主动 focus 编辑器，定位后经 `afterReveal` 回调 `restoreFocus`
   * 把焦点还给面板内元素/输入框），保证能连续按 F3 步进而不会被 Monaco 抢走后续 F3。
   */
  const stepProjectSearchMatch = useCallback(async (
    path: string,
    line: number,
    column: number,
    opts?: { restoreFocus?: () => void },
  ) => {
    await openFile(path, { pin: true })
    requestAnimationFrame(() => {
      const monaco = getCorumMonacoInstance()
      let restored = false
      const restoreOnce = (): void => {
        if (restored) return
        restored = true
        opts?.restoreFocus?.()
      }
      if (monaco?.revealWordOccurrence !== undefined) {
        monaco.revealWordOccurrence(line, column, { focus: false, afterReveal: restoreOnce })
      } else {
        monaco?.revealLine?.(line)
      }
      // 兜底（切换 tab 时 bridge 尚未切到新实例 / revealLine 回落）：本拍结束前确保焦点已回面板。
      restoreOnce()
    })
  }, [openFile])

  /** 面板内 F8：触发既有 S19 词高亮 action（驱动 `WordHighlightController` 与 `f8Hud` HUD）。 */
  const triggerWordHighlightFromSearch = useCallback(() => {
    getCorumMonacoInstance()?.trigger('keyboard', 'corum.toggle-word-highlight')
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
    // 无根时清空 git 摘要，不查 host 残留根（避免无仓库态画假分支/假改动数）。
    if (projectRoot === null) { setGitSummary(null); return }
    let disposed = false
    const load = (): void => {
      void fetchGitStatusSummary(projectRoot).then(s => { if (!disposed) setGitSummary(s) })
    }
    load()
    const timer = setInterval(load, 15000)
    return () => { disposed = true; clearInterval(timer) }
  }, [projectRoot, treeRefreshGen])
  // S8 源代码管理只读数据：面板打开时拉一次（panelStatus + listChanges + recentLog），
  // 与 gitSummary 同一刷新节奏（treeRefreshGen 变化也重拉）；关掉面板不清数据（重开瞬间就有内容）。
  useEffect(() => {
    if (!scmOpen) return
    if (projectRoot === null) { setScmData(null); return }
    let disposed = false
    void fetchSourceControlData(projectRoot).then((data) => { if (!disposed) setScmData(data) })
    return () => { disposed = true }
  }, [scmOpen, projectRoot, treeRefreshGen])
  // 分支 chip 的 `↑N ↓M`（`gitCore/aheadBehind` 只读）；与 S8 数据同一条刷新链
  // （面板打开 / 写操作后 bump treeRefreshGen 都重读）。关掉面板时清空，不保留旧读数。
  useEffect(() => {
    if (!scmOpen) { setScmAheadBehind(null); return }
    if (projectRoot === null) { setScmAheadBehind(null); return }
    let disposed = false
    void fetchAheadBehind(projectRoot).then((data) => {
      if (disposed) return
      setScmAheadBehind({ ahead: data.ahead, behind: data.behind, upstream: data.upstream, hasRemote: data.hasRemote })
    })
    return () => { disposed = true }
  }, [scmOpen, projectRoot, treeRefreshGen])
  // S14 行级暂存：打开时按「文件 + 侧别」拉 diff（`gitCore/lineDiff`）；写操作后
  // bump `treeRefreshGen` 会重拉（行级暂存 / 取消暂存都走这一条刷新链）。
  useEffect(() => {
    if (lineStage === null) { setLineStageDiff(null); return }
    if (projectRoot === null) { setLineStageDiff(null); return }
    let disposed = false
    void fetchLineDiff(projectRoot, lineStage.file, lineStage.staged).then((diff) => { if (!disposed) setLineStageDiff(diff) })
    return () => { disposed = true }
  }, [lineStage, projectRoot, treeRefreshGen])
  // S13 分支管理：打开时拉分支总览（`gitCore/branchOverview`）；写操作 / 切换成功后
  // bump `treeRefreshGen` 也会重拉（与 S8 同一条刷新链）。
  useEffect(() => {
    if (!branchOpen) return
    if (projectRoot === null) { setBranchOverview(null); return }
    let disposed = false
    void fetchBranchOverview(projectRoot).then((data) => { if (!disposed) setBranchOverview(data) })
    return () => { disposed = true }
  }, [branchOpen, projectRoot, treeRefreshGen])
  // S12 变更图谱：打开时拉拓扑（`gitCore/commitGraph`，只读）；`treeRefreshGen` / 本地刷新
  // 钮 bump 都会重拉。数据到了默认选中 HEAD（分离 HEAD 时选第一条），已有选中且仍在列表里则保留。
  useEffect(() => {
    if (!graphOpen) return
    if (projectRoot === null) { setGraphData(null); setGraphSelectedHash(null); setGraphDetail(null); return }
    let disposed = false
    void fetchCommitGraph(projectRoot).then((data) => {
      if (disposed) return
      setGraphData(data)
      setGraphSelectedHash((prev) => {
        if (prev !== null && data.commits.some(c => c.hash === prev)) return prev
        const head = data.commits.find(c => c.refs.isHead) ?? data.commits[0]
        return head?.hash ?? null
      })
    })
    return () => { disposed = true }
  }, [graphOpen, projectRoot, treeRefreshGen, graphRefreshGen])
  // S12 选中提交的详情（`gitCore/commitDetail`：元信息 + 文件列表）；选中切换 / 刷新都重拉。
  useEffect(() => {
    if (!graphOpen || projectRoot === null || graphSelectedHash === null) {
      setGraphDetail(null)
      setGraphDetailLoading(false)
      return
    }
    let disposed = false
    setGraphDetail(null)
    setGraphDetailLoading(true)
    void fetchCommitDetail(projectRoot, graphSelectedHash).then((detail) => {
      if (disposed) return
      setGraphDetail(detail)
      setGraphDetailLoading(false)
    })
    return () => { disposed = true }
  }, [graphOpen, projectRoot, graphSelectedHash, treeRefreshGen, graphRefreshGen])
  // S18 提交 Diff：打开时拉该提交详情，再逐个文件拉改前 / 改后内容（`gitCore/commitFileDiff`，只读）。
  // 只拉前 `MAX_COMMIT_DIFF_FILES` 个文件；`treeRefreshGen` / 本地刷新计数变化都重拉。
  useEffect(() => {
    if (commitDiffHash === null || projectRoot === null) {
      setCommitDiffDetail(null)
      setCommitDiffFiles(null)
      setCommitDiffLoading(false)
      return
    }
    let disposed = false
    setCommitDiffDetail(null)
    setCommitDiffFiles(null)
    setCommitDiffLoading(true)
    void (async () => {
      const detail = await fetchCommitDetail(projectRoot, commitDiffHash)
      if (disposed) return
      setCommitDiffDetail(detail)
      if (!detail.success) {
        setCommitDiffFiles([])
        setCommitDiffLoading(false)
        return
      }
      const targets = detail.files.slice(0, MAX_COMMIT_DIFF_FILES)
      const results = await Promise.all(targets.map(file => fetchCommitFileDiff(projectRoot, commitDiffHash, file.path)))
      if (disposed) return
      setCommitDiffFiles(results)
      setCommitDiffLoading(false)
    })()
    return () => { disposed = true }
  }, [commitDiffHash, projectRoot, treeRefreshGen, graphRefreshGen])
  // S16 Blame：打开时按文件拉逐行归因（`gitCore/fileBlame`，只读；默认归因工作区，
  // 未提交行由 host 标 `isUncommitted`）；`treeRefreshGen` / 本地刷新计数变化都重拉。
  useEffect(() => {
    if (blameFile === null || projectRoot === null) {
      setBlameData(null)
      setBlameLoading(false)
      return
    }
    let disposed = false
    setBlameData(null)
    setBlameLoading(true)
    void fetchFileBlame(projectRoot, blameFile).then((data) => {
      if (disposed) return
      setBlameData(data)
      setBlameLoading(false)
    })
    return () => { disposed = true }
  }, [blameFile, projectRoot, treeRefreshGen, blameRefreshGen])
  // S15 Stash：打开时拉列表（`gitCore/stashList`，只读）；`treeRefreshGen` / 本地刷新
  // 计数变化都重拉（新建 / 应用 / 弹出 / 删除后同一条刷新链）。
  useEffect(() => {
    if (!stashOpen || projectRoot === null) return
    let disposed = false
    void fetchStashList(projectRoot).then((data) => { if (!disposed) setStashData(data) })
    return () => { disposed = true }
  }, [stashOpen, projectRoot, treeRefreshGen, stashRefreshGen])

  // ── S17 合并冲突（`ndlfb`；2026-12-31 第十阶段）──────────────────────────
  //
  // 触发时机（本阶段定）：
  //   ① S8 / S13 的 `pull` 返回 `conflict:true`（第十阶段起**保留冲突现场**，不自动中止）
  //      ⇒ 直接打开合并冲突屏；
  //   ② 进入源代码管理（`scmOpen`）时探测一次 `gitCore/conflictStatus`（只读）：
  //      「合并中 + 有冲突文件」且当前没有别的子视图打开 ⇒ 自动打开（每次进入只自动开一次，
  //      用户在屏内点「返回源代码管理」后不会被反复弹开）；
  //   ③ S8 的冲突入口行（`conflictCount > 0` 才渲染）可手动再进。
  // 返回 / 关闭**不动工作树 / index / MERGE_HEAD**（冲突现场原样保留）。

  /**
   * 打开 S17 合并冲突屏（关掉其它子视图；**不丢弃冲突现场**）。
   */
  const openMergeConflict = useCallback((): void => {
    setLineStage(null)
    setBranchOpen(false)
    setBranchSwitchError(null)
    setGraphOpen(false)
    setCommitDiffHash(null)
    setCommitDiffFocus(null)
    setBlameFile(null)
    setStashOpen(false)
    setStashError(null)
    setScmOpen(true)
    setConflictOpen(true)
    setConflictError(null)
    // 打开即重拉一次（`conflictStatus` 只读）：`pull` 冲突刚发生 / 从 S8 入口行进来时，
    // 这里保证屏内数据是当前现场（不依赖上一次探测的旧值）。
    setConflictRefreshGen(g => g + 1)
  }, [])
  /**
   * 关闭 S17 合并冲突屏（头部 `arrow-left` 返回源代码管理）：**不丢冲突现场**（不 abort、
   * 不改工作树）；bump 刷新计数让 S8 的冲突入口行读到最新未解决数量。
   */
  const closeMergeConflict = useCallback((): void => {
    setConflictOpen(false)
    setConflictError(null)
    setConflictRefreshGen(g => g + 1)
  }, [])
  /**
   * S17 写操作统一收口：失败 ⇒ 明确错误留在屏内（`data-conflict-error`，不静默）并刷新；
   * 成功 ⇒ 清错 + 刷新 S8 与冲突状态（解决后 S8 分区 / 冲突入口行要如实反映）。
   * @param run - 实际写调用（返回 `{ success, error? }`）。
   * @param onOk - 成功后的附加动作。
   */
  const runConflictWrite = useCallback(async (
    run: () => Promise<{ success: boolean; error?: string }>,
    onOk?: () => void,
  ): Promise<void> => {
    if (scmBusy) return
    setScmBusy(true)
    setConflictError(null)
    try {
      const result = await run()
      if (!result.success) {
        setConflictError(result.error ?? '操作失败')
        setTreeRefreshGen(g => g + 1)
        setConflictRefreshGen(g => g + 1)
        return
      }
      onOk?.()
      setTreeRefreshGen(g => g + 1)
      setConflictRefreshGen(g => g + 1)
    } finally {
      setScmBusy(false)
    }
  }, [scmBusy])
  /**
   * 请求解决单个冲突文件（**必过二次确认**）：采用当前 / 采用传入会**覆盖另一侧** ⇒ 弹
   * 统一 `ConfirmDialog`（danger）明确写「将丢弃另一侧的改动」；手动编辑 / 两者保留同样
   * 二次确认（会丢弃两侧冲突标记）。**取消不发任何请求**。
   * @param file - 目标冲突文件。
   * @param kind - `ours` / `theirs` / `manual`。
   * @param content - `manual` 时写入的内容。
   */
  const conflictRequestResolve = useCallback((file: string, kind: ConflictResolveKind, content?: string): void => {
    if (projectRoot === null || file === '') return
    const manual = kind === 'manual'
    setDialog({
      kind: 'confirm',
      title: manual ? `写入解决结果并标记已解决：${file}？` : `${kind === 'ours' ? '采用当前版本' : '采用传入版本'}：${file}？`,
      message: manual
        ? '将把你写的内容写入该文件并标记为已解决（会丢弃两侧的冲突标记）。只影响这一个文件，其它文件不会被改动。'
        : `将用${kind === 'ours' ? '当前（HEAD）' : '传入'}版本覆盖该文件，将丢弃另一侧的改动；随后标记为已解决。只影响这一个文件，其它文件不会被改动。`,
      warning: manual ? '此操作会替换该文件的冲突内容。' : '将丢弃另一侧的改动。',
      confirmLabel: manual ? '写入并标记已解决' : (kind === 'ours' ? '采用当前' : '采用传入'),
      danger: true,
      onConfirm: () => { void runConflictWrite(() => resolveGitConflict(projectRoot, file, kind, content)) },
    })
  }, [projectRoot, runConflictWrite])
  /**
   * 完成合并（`gitCore/finishMerge`）：仅在**所有冲突已解决**时可用（按钮 disabled +
   * 未解决完时 host 也会提前拒绝）；成功后回到源代码管理（合并提交已产生）。
   */
  const conflictFinish = useCallback((): void => {
    if (projectRoot === null) return
    void runConflictWrite(() => finishGitMerge(projectRoot), () => { setConflictOpen(false) })
  }, [projectRoot, runConflictWrite])
  /**
   * 请求放弃合并（**危险**：丢弃已做的冲突解决工作，回到合并前）：先弹统一
   * `ConfirmDialog`（danger）；**取消不发请求**；确认后才调 `gitCore/abortMerge`。
   */
  const conflictRequestAbort = useCallback((): void => {
    if (projectRoot === null) return
    setDialog({
      kind: 'confirm',
      title: '放弃合并？',
      message: '将执行「放弃合并」，工作区回到合并前的状态：已做的冲突解决工作会全部丢失，未解决的冲突标记也会消失。',
      warning: '此操作会丢弃你已做的冲突解决工作。',
      confirmLabel: '放弃合并',
      danger: true,
      onConfirm: () => { void runConflictWrite(() => abortGitMerge(projectRoot), () => { setConflictOpen(false) }) },
    })
  }, [projectRoot, runConflictWrite])
  /** S17 只读刷新（头部刷新钮 bump 刷新计数；清掉上一次写错误）。 */
  const conflictRefresh = useCallback((): void => {
    setConflictError(null)
    setConflictRefreshGen(g => g + 1)
  }, [])
  /** S17 视图的回调集合（供 `MergeConflictView` 注入）。 */
  const conflictActions = useMemo(() => ({
    onRequestResolve: conflictRequestResolve,
    onFinish: conflictFinish,
    onRequestAbort: conflictRequestAbort,
    onRefresh: conflictRefresh,
  }), [conflictRequestResolve, conflictFinish, conflictRequestAbort, conflictRefresh])
  // S17：探测 / 重拉冲突状态（`gitCore/conflictStatus`，只读）。
  // 「进入源代码管理」时探一次：合并中且有冲突文件、且当前没有别的子视图 ⇒ 自动打开冲突屏；
  // 每次进入只自动弹一次（`conflictAutoProbeRef`），不抢用户已打开的子视图。
  useEffect(() => {
    if (!scmOpen || projectRoot === null) return
    let disposed = false
    void fetchConflictStatus(projectRoot).then((data) => {
      if (disposed) return
      setConflictData(data)
      if (!data.mergeInProgress || data.files.length === 0) return
      if (conflictAutoProbeRef.current) return
      conflictAutoProbeRef.current = true
      if (conflictOpen || lineStage !== null || branchOpen || graphOpen || commitDiffHash !== null || blameFile !== null || stashOpen) return
      setConflictOpen(true)
    })
    return () => { disposed = true }
  }, [scmOpen, projectRoot, treeRefreshGen, conflictRefreshGen])
  // 离开源代码管理后复位「本次已自动探过」标记（下次进入重新探测）。
  useEffect(() => {
    if (!scmOpen) conflictAutoProbeRef.current = false
  }, [scmOpen])

  /**
   * S8 写操作的统一收口：发 RPC → 失败弹 info 告知 → 成功 bump treeRefreshGen 重拉。
   *
   * 不直接 await 在点击回调里：与既有 `showError` / `setDialog` 同一形态（状态驱动的
   * 弹窗是「先弹、用户点确认再执行」），写操作在确认回调里发起。
   * @param run - 实际写调用（返回 `{ success, error? }`）。
   * @param onOk - 成功后的动作（如清空提交信息）。
   */
  const runScmWrite = useCallback(async (
    run: () => Promise<{ success: boolean; error?: string }>,
    onOk?: () => void,
  ): Promise<void> => {
    if (scmBusy) return
    setScmBusy(true)
    try {
      const result = await run()
      if (!result.success) {
        showError(result.error ?? '操作失败')
        return
      }
      onOk?.()
      setTreeRefreshGen(g => g + 1)
    } finally {
      setScmBusy(false)
    }
  }, [scmBusy, showError])
  /** 暂存指定文件。 */
  const scmStage = useCallback((files: string[]): void => {
    if (projectRoot === null) return
    void runScmWrite(() => stageGitFiles(projectRoot, files))
  }, [projectRoot, runScmWrite])
  /** 取消暂存指定文件。 */
  const scmUnstage = useCallback((files: string[]): void => {
    if (projectRoot === null) return
    void runScmWrite(() => unstageGitFiles(projectRoot, files))
  }, [projectRoot, runScmWrite])
  /** 提交已暂存内容（成功后清空输入框）。 */
  const scmCommit = useCallback((message: string): void => {
    if (projectRoot === null) return
    void runScmWrite(() => commitStagedChanges(projectRoot, message), () => { setScmCommitMessage('') })
  }, [projectRoot, runScmWrite])
  /**
   * 提交并推送：**先 `commitStaged`（只提交已暂存内容）再 `push`**。
   *
   * 两步任一失败都停下并给出明确错误（commit 失败不再去 push；push 失败提示「已提交，
   * 但推送失败」—— 提交留在本地，用户可稍后点同步重试）。绝不强推（host 侧 push
   * 固定无 `--force`）。
   * @param message - 提交信息（透传 `commitStaged`）。
   */
  const scmCommitAndPush = useCallback((message: string): void => {
    if (projectRoot === null) return
    void runScmWrite(async () => {
      const commit = await commitStagedChanges(projectRoot, message)
      if (!commit.success) return commit
      const pushed = await pushGitRemote(projectRoot)
      if (!pushed.success) {
        return { success: false, error: `已提交${commit.commitHash !== undefined ? ` ${commit.commitHash}` : ''}，但推送失败：${pushed.error ?? '未知原因'}` }
      }
      return { success: true }
    }, () => { setScmCommitMessage('') })
  }, [projectRoot, runScmWrite])
  /**
   * 同步（分支 chip 的 ↑N ↓M）：**先拉后推**（需求单 `zAIgV`）。
   *
   * `pull`（host 侧显式 `--no-rebase`）失败 ⇒ 直接停下（不推）；**第十阶段起冲突时
   * host 保留冲突现场**并返回 `conflict:true` ⇒ 这里额外打开合并冲突屏（不自动 abort，
   * 由用户在屏里逐文件解决 / 或显式点「放弃合并」）。
   */
  const scmSync = useCallback((): void => {
    if (projectRoot === null) return
    void runScmWrite(async () => {
      const pulled = await pullGitRemote(projectRoot)
      if (!pulled.success) {
        if (pulled.conflict === true) openMergeConflict()
        return { success: false, error: pulled.error ?? '拉取失败' }
      }
      const pushed = await pushGitRemote(projectRoot)
      if (!pushed.success) return { success: false, error: `已拉取，但推送失败：${pushed.error ?? '未知原因'}` }
      return { success: true }
    })
  }, [projectRoot, runScmWrite, openMergeConflict])
  /**
   * 刷新：`fetch`（只拉远程引用，不动工作树）+ 重新读取状态。
   *
   * fetch 失败（无远程 / 不可达 / 无凭据）**不阻断刷新**：先弹错误说明抓取失败，再
   * bump `treeRefreshGen` 重新读本地状态（本地状态本身总是可读的）。
   */
  const scmRefresh = useCallback((): void => {
    if (projectRoot === null) return
    void runScmWrite(async () => {
      const fetched = await fetchGitRemote(projectRoot)
      if (!fetched.success) {
        setTreeRefreshGen(g => g + 1)
        return { success: false, error: fetched.error ?? '抓取失败' }
      }
      return { success: true }
    })
  }, [projectRoot, runScmWrite])
  /**
   * S13 分支屏的「获取 / 拉取 / 推送」单独入口（复用第四阶段已验穿的三个接口）。
   *
   * 与 S8 的「同步 = 先拉后推」不同：分支屏三钮各自独立（稿面 `x1Rjp` / `jSrH7` /
   * `xAv3P`）。任一步失败都弹明确错误（不静默）；成功后 bump `treeRefreshGen` 重读。
   */
  const scmFetchOnly = useCallback((): void => {
    if (projectRoot === null) return
    void runScmWrite(() => fetchGitRemote(projectRoot))
  }, [projectRoot, runScmWrite])
  /**
   * 分支屏「拉取」（`pull --no-rebase`）：冲突时 host 保留现场并返回 `conflict:true`
   * ⇒ 打开合并冲突屏（第十阶段；不再自动中止合并）。
   */
  const scmPullOnly = useCallback((): void => {
    if (projectRoot === null) return
    void runScmWrite(async () => {
      const pulled = await pullGitRemote(projectRoot)
      if (!pulled.success && pulled.conflict === true) openMergeConflict()
      return pulled
    })
  }, [projectRoot, runScmWrite, openMergeConflict])
  /** 分支屏「推送」（固定 `git push`，不强推）。 */
  const scmPushOnly = useCallback((): void => {
    if (projectRoot === null) return
    void runScmWrite(() => pushGitRemote(projectRoot))
  }, [projectRoot, runScmWrite])
  /**
   * 放弃改动（**二次确认**）：先把文件列表存进弹窗回调，用户点确认才调
   * `discardChanges`；取消不写盘（`onCancel` 不注册任何副作用）。
   * @param files - 要放弃改动的文件（已过滤未跟踪文件；空列表直接被 host 拒绝）。
   */
  const scmRequestDiscard = useCallback((files: string[]): void => {
    if (projectRoot === null || files.length === 0) return
    const label = files.length === 1 ? files[0]! : `${files.length} 个文件`
    setDialog({
      kind: 'confirm',
      title: `放弃对 ${label} 的改动？`,
      message: files.length === 1
        ? `回滚到 HEAD 的版本；工作区未提交的修改会丢失，且无法撤销。`
        : `将放弃这 ${files.length} 个已跟踪文件的工作区改动（回滚到 HEAD 的版本）；未提交的修改会丢失，且无法撤销。`,
      warning: '此操作不可撤销。',
      confirmLabel: '放弃改动',
      danger: true,
      onConfirm: () => { void runScmWrite(() => discardGitChanges(projectRoot, files)) },
    })
  }, [projectRoot, runScmWrite])
  /**
   * 打开变更图谱（S12 `Frmwy`）：826 全宽独占视图，返回时回到源代码管理。
   * 从 S8 头部「变更图谱」钮 / 最近提交区 history 钮 / 快速打开命令进入；
   * 打开前把 S13/S14 关掉并把 S8 撑起来（S12 盖在 S8 上、返回瞬间恢复现场）。
   */
  const openGraph = useCallback((): void => {
    if (projectRoot === null) return
    setBranchOpen(false)
    setBranchSwitchError(null)
    setLineStage(null)
    // 每次进图谱都从图谱本体开始（S18 提交 Diff 的残留开关不带到下一次）。
    setCommitDiffHash(null)
    setCommitDiffFocus(null)
    setScmOpen(true)
    setGraphOpen(true)
  }, [projectRoot])
  /** 关闭变更图谱（头部 `arrow-left` 返回源代码管理）。 */
  const closeGraph = useCallback((): void => { setGraphOpen(false); setCommitDiffHash(null); setCommitDiffFocus(null) }, [])
  /** S12 视图的刷新回调（只读重拉；bump 本地刷新计数即可让 effect 重跑）。 */
  const graphActions = useMemo(() => ({
    onRefresh: (): void => { setGraphRefreshGen(g => g + 1) },
  }), [])
  /** 打开 S18 提交 Diff（从 S12 详情面板「查看 diff」/ 文件列表行进入；只读）。 */
  const openCommitDiff = useCallback((hash: string, file?: string): void => {
    if (hash === '') return
    setCommitDiffHash(hash)
    setCommitDiffFocus(file ?? null)
  }, [])
  /** 关闭 S18 提交 Diff（头部 `arrow-left` 返回变更图谱）。 */
  const closeCommitDiff = useCallback((): void => {
    setCommitDiffHash(null)
    setCommitDiffFocus(null)
  }, [])
  /** S18 在变更图谱的提交序列里前后跳一条（`delta = -1` 更新 / `+1` 更旧）。 */
  const commitDiffStep = useCallback((delta: number): void => {
    const list = graphData?.commits ?? []
    const index = commitDiffHash === null ? -1 : list.findIndex(c => c.hash === commitDiffHash)
    if (index === -1) return
    const target = list[index + delta]
    if (target === undefined) return
    setCommitDiffHash(target.hash)
    setCommitDiffFocus(null)
  }, [graphData, commitDiffHash])
  /** S18 上一提交 / 下一提交是否可用（按变更图谱的提交顺序：新 → 旧）。 */
  const commitDiffList = graphData?.commits ?? []
  const commitDiffIndex = commitDiffHash === null ? -1 : commitDiffList.findIndex(c => c.hash === commitDiffHash)
  const commitDiffHasPrev = commitDiffIndex > 0
  const commitDiffHasNext = commitDiffIndex !== -1 && commitDiffIndex < commitDiffList.length - 1
  /** 打开 S16 Blame（从 S8 文件行的 Blame 钮进入；只读；关掉其它子视图）。 */
  const openBlame = useCallback((file: string): void => {
    if (file === '') return
    setLineStage(null)
    setBranchOpen(false)
    setBranchSwitchError(null)
    setGraphOpen(false)
    setCommitDiffHash(null)
    setCommitDiffFocus(null)
    setScmOpen(true)
    setBlameFile(file)
  }, [])
  /** 关闭 S16 Blame（头部 `arrow-left` 返回源代码管理）。 */
  const closeBlame = useCallback((): void => { setBlameFile(null) }, [])
  /** S16 Blame 的刷新回调（只读重拉；bump 本地刷新计数即可让 effect 重跑）。 */
  const refreshBlame = useCallback((): void => { setBlameRefreshGen(g => g + 1) }, [])
  /**
   * 从 Blame 的提交头打开 S18 提交 Diff（查看详情 / 打开 diff，**不跳变更图谱**）：
   * 关掉 Blame 并记住返回文件，只设 `commitDiffHash`（`graphOpen` 保持关）。
   */
  const openBlameCommitDiff = useCallback((hash: string): void => {
    if (hash === '' || blameFile === null) return
    const backTo = blameFile
    setBlameFile(null)
    setBlameData(null)
    setCommitDiffBackToBlame(backTo)
    setCommitDiffHash(hash)
    setCommitDiffFocus(null)
  }, [blameFile])
  /**
   * 关闭从 Blame 打开的 S18 提交 Diff ⇒ 回到同一文件的 Blame：清掉提交 Diff 状态后把
   * `blameFile` 还原（Blame 的拉取 effect 会自动重拉）。
   */
  const closeBlameCommitDiff = useCallback((): void => {
    const backTo = commitDiffBackToBlame
    setCommitDiffHash(null)
    setCommitDiffFocus(null)
    setCommitDiffBackToBlame(null)
    if (backTo !== null) setBlameFile(backTo)
  }, [commitDiffBackToBlame])
  /**
   * 打开 S15 Stash（从 S8 头部「更多」菜单进入；关掉其它子视图）。
   * 826 全宽独占覆盖层（与 S8 / S12 / S13 / S14 / S16 / S18 同一套口径），返回时回 S8。
   */
  const openStash = useCallback((): void => {
    setLineStage(null)
    setBranchOpen(false)
    setBranchSwitchError(null)
    setGraphOpen(false)
    setCommitDiffHash(null)
    setCommitDiffFocus(null)
    setBlameFile(null)
    setScmOpen(true)
    setStashOpen(true)
    setStashError(null)
  }, [])
  /** 关闭 S15 Stash（头部 `arrow-left` 返回源代码管理）。 */
  const closeStash = useCallback((): void => { setStashOpen(false); setStashError(null) }, [])
  /**
   * S15 Stash 写操作统一收口：失败 ⇒ 明确错误留在屏内（`data-stash-error`，不静默），
   * 并同步刷新 S8 与 Stash 列表（pop 冲突会把冲突标记留在工作区，S8 分区要如实反映；
   * **不自动丢弃任何现场**）；成功 ⇒ 清错 + 刷新两处。
   * @param run - 实际写调用（返回 `{ success, error? }`）。
   * @param onOk - 成功后的附加动作。
   */
  const runStashWrite = useCallback(async (
    run: () => Promise<{ success: boolean; error?: string }>,
    onOk?: () => void,
  ): Promise<void> => {
    if (scmBusy) return
    setScmBusy(true)
    setStashError(null)
    try {
      const result = await run()
      if (!result.success) {
        setStashError(result.error ?? '操作失败')
        setTreeRefreshGen(g => g + 1)
        setStashRefreshGen(g => g + 1)
        return
      }
      onOk?.()
      setTreeRefreshGen(g => g + 1)
      setStashRefreshGen(g => g + 1)
    } finally {
      setScmBusy(false)
    }
  }, [scmBusy])
  /** 新建 Stash（`gitCore/stashPush`；默认不含未跟踪文件）。 */
  const stashPush = useCallback((message: string): void => {
    if (projectRoot === null) return
    void runStashWrite(() => pushGitStash(projectRoot, message))
  }, [projectRoot, runStashWrite])
  /** 应用 Stash（`gitCore/stashApply`；条目保留）。 */
  const stashApply = useCallback((ref: string): void => {
    if (projectRoot === null) return
    void runStashWrite(() => applyGitStash(projectRoot, ref))
  }, [projectRoot, runStashWrite])
  /** 弹出 Stash（`gitCore/stashPop`；应用并删除条目；冲突时条目保留 + 错误条）。 */
  const stashPop = useCallback((ref: string): void => {
    if (projectRoot === null) return
    void runStashWrite(() => popGitStash(projectRoot, ref))
  }, [projectRoot, runStashWrite])
  /**
   * 删除 Stash（**危险**）：先弹统一 `ConfirmDialog`（danger + 不可恢复说明），
   * 取消不发任何请求；确认后才调 `gitCore/stashDrop`。
   * @param ref - 目标 Stash 引用（`stash@{N}`）。
   */
  const stashRequestDrop = useCallback((ref: string): void => {
    if (projectRoot === null || ref === '') return
    setDialog({
      kind: 'confirm',
      title: `删除 ${ref}？`,
      message: '该 Stash 条目会被永久删除，无法恢复（不会改动工作区文件）。',
      warning: '此操作不可恢复。',
      confirmLabel: '删除 Stash',
      danger: true,
      onConfirm: () => { void runStashWrite(() => dropGitStash(projectRoot, ref)) },
    })
  }, [projectRoot, runStashWrite])
  /** S15 只读刷新（头部刷新钮 bump 刷新计数；清掉上一次写错误）。 */
  const stashRefresh = useCallback((): void => {
    setStashError(null)
    setStashRefreshGen(g => g + 1)
  }, [])
  /** S15 视图的写操作回调集合（供 `StashView` 注入）。 */
  const stashActions = useMemo(() => ({
    onPush: stashPush,
    onApply: stashApply,
    onPop: stashPop,
    onRequestDrop: stashRequestDrop,
    onRefresh: stashRefresh,
  }), [stashPush, stashApply, stashPop, stashRequestDrop, stashRefresh])
  /** S8 视图的写操作回调集合（供 `SourceControlView` 注入）。 */
  const scmActions = useMemo(() => ({
    onStage: scmStage,
    onUnstage: scmUnstage,
    onCommit: scmCommit,
    onCommitAndPush: scmCommitAndPush,
    onSync: scmSync,
    onRefresh: scmRefresh,
    onDiscard: scmRequestDiscard,
    onOpenLines: (file: string, staged: boolean): void => { setLineStage({ file, staged }) },
    onOpenBranches: (): void => { setBranchSwitchError(null); setBranchOpen(true) },
    onOpenGraph: openGraph,
    onOpenBlame: openBlame,
    onOpenStash: openStash,
    onOpenConflict: openMergeConflict,
  }), [scmStage, scmUnstage, scmCommit, scmCommitAndPush, scmSync, scmRefresh, scmRequestDiscard, openGraph, openBlame, openStash, openMergeConflict])

  /**
   * S13 分支切换成功后的**主动刷新**（三处都要，不等文件监听 —— 有未保存修改的
   * 标签页不会自动重载）：
   *   ① 源代码管理视图（S8）+ 分支列表（S13）：`bump treeRefreshGen` ⇒
   *      `fetchSourceControlData` / `fetchAheadBehind` / `fetchBranchOverview` 的
   *      effect 全部重跑（`scmData` / `scmAheadBehind` / `branchOverview` 换新）；
   *   ② 资源管理器树：`refreshGen` prop 挂在 ExplorerPane 上，bump 后根 + 所有已展开
   *      目录重载（同一条生成号）；
   *   ③ 已打开的编辑器 tab：对**全部文本 tab** 逐个 `readFile` 重载（未 dirty 的换新
   *      内容，dirty 的标 `externalChanged` 并弹冲突横幅 —— 与文件监听同一套语义，
   *      但这里不等 watch 推送）。
   * 另外把切换分支也记进「状态栏读数」（`gitSummary` 的 `treeRefreshGen` effect 重跑）。
   */
  const refreshAfterBranchSwitch = useCallback((): void => {
    setTreeRefreshGen(g => g + 1)
    // ③ 全部已打开文本 tab 主动重读（图片/视频无文本内容跳过；合成路径不是磁盘文件跳过）。
    const paths = tabsRef.current
      .filter(t => t.kind !== 'image' && t.kind !== 'video' && !isNonTreeEditorPath(t.path))
      .map(t => t.path)
    if (paths.length > 0) reloadPathsIntoGroups(paths)
  }, [reloadPathsIntoGroups])
  /**
   * S13 切换分支（本地「切换」/ 远程「检出」）：调 host `switchBranchSafe`
   * （带**未提交改动保护** + idle 门禁 + 分支名护栏；不自动 stash / 不丢弃 / 不强切）。
   *
   * 失败 ⇒ 明确文案留在分支屏（`data-branch-switch-error`），失败时**不刷新**（工作树
   * 没变，刷新会掩盖错误现场）；成功 ⇒ 清空错误 + `refreshAfterBranchSwitch()` 主动
   * 刷新三处（源代码管理 / 资源管理器 / 编辑器 tab）。
   * @param branch - 目标分支名。
   * @param remote - `true` = 远程跟踪分支检出（`git switch --track`）。
   */
  const branchSwitch = useCallback((branch: string, remote: boolean): void => {
    if (projectRoot === null) return
    if (branchSwitching !== null) return
    setBranchSwitchError(null)
    setBranchSwitching(branch)
    void (async (): Promise<void> => {
      try {
        const result = await switchGitBranch(projectRoot, branch, remote)
        if (!result.success) {
          setBranchSwitchError(result.error ?? '切换分支失败')
          return
        }
        setBranchSwitchError(null)
        refreshAfterBranchSwitch()
      } finally {
        setBranchSwitching(null)
      }
    })()
  }, [projectRoot, branchSwitching, refreshAfterBranchSwitch])
  /** S13 视图的写操作回调集合（供 `BranchView` 注入）：切换 + 复用 S8 的 get/pull/push/refresh。 */
  const branchActions = useMemo(() => ({
    onSwitch: branchSwitch,
    onFetch: scmFetchOnly,
    onPull: scmPullOnly,
    onPush: scmPushOnly,
    onRefresh: scmRefresh,
  }), [branchSwitch, scmFetchOnly, scmPullOnly, scmPushOnly, scmRefresh])
  /** 逐行暂存指定行（S14）。 */
  const lineStageStage = useCallback((file: string, selection: LineSelection[]): void => {
    if (projectRoot === null) return
    void runScmWrite(() => stageGitLines(projectRoot, file, selection))
  }, [projectRoot, runScmWrite])
  /** 逐行取消暂存指定行（S14）。 */
  const lineStageUnstage = useCallback((file: string, selection: LineSelection[]): void => {
    if (projectRoot === null) return
    void runScmWrite(() => unstageGitLines(projectRoot, file, selection))
  }, [projectRoot, runScmWrite])
  /** S14 视图的写操作回调集合（供 `LineStageView` 注入）。 */
  const lineStageActions = useMemo(() => ({
    onStageLines: lineStageStage,
    onUnstageLines: lineStageUnstage,
  }), [lineStageStage, lineStageUnstage])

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
      title: `diff · ${name}`,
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
  const pinTab = useCallback((groupId: EditorGroupId, path: string) => {
    const setter = groupId === 'B' ? setGroupB : setGroupA
    setter(prev => ({ ...prev, tabs: prev.tabs.map(t => t.path === path && t.preview ? { ...t, preview: false } : t) }))
  }, [])

  /** 指定组激活 Markdown tab 切到明确的源码 / 预览态（工具条 seg 段点击）。 */
  const setMarkdownViewMode = useCallback((groupId: EditorGroupId, mode: 'source' | 'preview') => {
    const setter = groupId === 'B' ? setGroupB : setGroupA
    setter(prev => ({
      ...prev,
      tabs: prev.tabs.map(t => t.path === prev.activePath && t.kind === 'markdown' && t.viewMode !== mode ? { ...t, viewMode: mode } : t),
    }))
  }, [])

  /** 聚焦组激活 Markdown tab 在源码 ⟷ 预览间切换（`⌘⇧V`；split 态切到源码）。 */
  const toggleFocusedMarkdownViewMode = useCallback(() => {
    const setter = effectiveFocusGroup === 'B' ? setGroupB : setGroupA
    setter(prev => ({
      ...prev,
      tabs: prev.tabs.map(t => t.path === prev.activePath && t.kind === 'markdown'
        ? { ...t, viewMode: t.viewMode === 'preview' ? 'source' : 'preview' }
        : t),
    }))
  }, [effectiveFocusGroup])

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
      // 双文件「与已选项目比较」保留 `A ↔ B`（两个不同文件名），不加 `diff · ` 以免丢失 A 侧信息（S2 稿面无此形态）。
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
  /** 立即关闭指定 tab（不弹确认；干净 tab 直关、「不保存」与另存成功后的收口共用）。 */
  const closeTabNow = useCallback((groupId: EditorGroupId, path: string) => {
    const otherTabs = groupId === 'B' ? groupA.tabs : groupB.tabs
    const groupSetter = groupId === 'B' ? setGroupB : setGroupA
    groupSetter(prev => {
      const idx = prev.tabs.findIndex(t => t.path === path)
      if (idx < 0) return prev
      const next = prev.tabs.filter(t => t.path !== path)
      const nextActive = prev.activePath === path ? (next[idx] ?? next[idx - 1] ?? null)?.path ?? null : prev.activePath
      return { tabs: next, activePath: nextActive }
    })
    // 同一文件仍开在另一组时保留共享 Monaco model 与外部预览令牌，避免另一组被销毁模型。
    if (!otherTabs.some(t => t.path === path)) {
      setDisposePaths(prev => prev.includes(path) ? prev : [...prev, path])
      releaseExternalTabs([path])
    }
  }, [groupA, groupB, releaseExternalTabs])

  /** Close a tab in the owning group. If dirty, ask with CHvqi 三键确认（保存并关闭 / 不保存 / 取消）。 */
  const closeTab = useCallback((groupId: EditorGroupId, path: string) => {
    const targetTabs = groupId === 'B' ? groupB.tabs : groupA.tabs
    const tab = targetTabs.find(t => t.path === path)
    if (tab === undefined) return
    if (tab.content !== tab.savedContent) {
      setUnsavedCloseTarget({ groupId, path, title: tab.title })
      return
    }
    closeTabNow(groupId, path)
  }, [groupA, groupB, closeTabNow])

  /** Update content when the user types in Monaco (dirty = differs from disk baseline).
   *  编辑预览 tab → 自动固定；同 path 在另一组也开着时同步 content 投影（同一磁盘文件）。 */
  const onContentChangeFor = useCallback((groupId: EditorGroupId, newContent: string) => {
    const targetGroup = groupId === 'B' ? groupB : groupA
    const p = targetGroup.activePath
    if (p === null || isExternalPreviewPath(p)) return
    const update = (prev: EditorGroupState): EditorGroupState => ({
      ...prev,
      tabs: prev.tabs.map(t => {
        if (t.path !== p || t.content === newContent) return t
        return { ...t, content: newContent, externalChanged: false, externalBannerDismissed: false, preview: false }
      }),
    })
    if (groupId === 'B') {
      setGroupB(update)
      setGroupA(prev => prev.tabs.some(t => t.path === p) ? update(prev) : prev)
    } else {
      setGroupA(update)
      setGroupB(prev => prev.tabs.some(t => t.path === p) ? update(prev) : prev)
    }
  }, [groupA, groupB])

  /** 未命名 tab 真正写盘与状态收尾（writeFile / renameSavedTab / dispose / 树刷新 / 关闭保存面板）。 */
  const performSaveUnnamedTab = useCallback(async (tab: EditorTab, relPath: string): Promise<boolean> => {
    flashSaveFeedback({ kind: 'saving' })
    try {
      // corumFs/write 吃「相对项目根、以 / 开头」的路径（前导斜杠会被 host 剥掉后 resolve(root, …)）。
      const result = await writeFile(relPath, tab.content)
      if (!result.ok) {
        const msg = result.error?.message ?? '未知错误'
        console.error('[editor] 保存失败', relPath, msg)
        flashSaveFeedback({ kind: 'failed', message: msg })
        return false
      }
      const newPath = relPath
      const newTitle = relPath.split('/').pop() ?? tab.title
      const newLanguage = languageFromPath(newTitle, tab.language)
      const fromPath = tab.path
      const renameSavedTab = (prev: EditorGroupState): EditorGroupState => {
        const hasSource = prev.tabs.some(t => t.path === fromPath)
        return {
          ...prev,
          activePath: prev.activePath === fromPath ? newPath : prev.activePath,
          tabs: hasSource
            ? prev.tabs.map(t => t.path === fromPath ? { ...t, path: newPath, title: newTitle, language: newLanguage, savedContent: tab.content, externalChanged: false, preview: false } : t)
            : prev.tabs,
        }
      }
      // 释放 untitled://N 的模型缓存（Monaco 模型按 modelScope\0path 缓存），后续切回新路径会按新内容建模型。
      setDisposePaths(prev => prev.includes(fromPath) ? prev : [...prev, fromPath])
      setGroupA(renameSavedTab)
      setGroupB(renameSavedTab)
      setTreeRefreshGen(g => g + 1)
      flashSaveFeedback({ kind: 'saved' }, 1600)
      setSaveAsPanelState(null)
      setSaveAsBusy(false)
      return true
    } catch (err) {
      console.error('[editor] 另存为异常', tab.path, err)
      flashSaveFeedback({ kind: 'failed', message: '保存文件失败，请重试或重启应用' })
      return false
    }
  }, [writeFile, flashSaveFeedback])

  /**
   * 未命名 tab 选定工作区相对路径后的保存前检查：
   * 二次校验 → 冲突预检（已被另一 tab 打开）→ 存在性检查（readFile / 图片 readBinary 兜底）→ 覆盖确认 → performSaveUnnamedTab。
   * 返回 true 表示流程已收口（调用方可关保存面板）；返回 false 表示取消/未写盘且保存面板仍需保留。
   * `onSaved` 仅在 `performSaveUnnamedTab` 真正写盘成功（返回 true）时触发（供「保存并关闭」串联关 tab 用，不受「未写盘也关面板」分支干扰）。
   * 注意：React 状态驱动的 ConfirmDialog 不 await —— 用户点「覆盖」时在 onConfirm 里调 performSaveUnnamedTab。
   */
  const saveUnnamedTabToRelPath = useCallback(async (tab: EditorTab, relPath: string, onSaved?: () => void): Promise<boolean> => {
    // 防御性二次校验（不信任面板返回值）：必须单 `/` 开头、非空目录/文件段，不含 `..` / `.` / 空段 / 反斜杠 / 盘符 / 协议头。
    if (!isWorkspaceRelPathSafe(relPath)) {
      flashSaveFeedback({ kind: 'failed', message: '保存路径必须在当前项目目录内' })
      return true
    }
    // 若保存目标路径已被另一个已打开 tab 占用，先拦下不写盘，避免两个 tab 指向同一文件互相覆盖；也不叠覆盖确认弹窗。
    const conflict = [...groupA.tabs, ...groupB.tabs].some(t => t.path === relPath && t.path !== tab.path)
    if (conflict) {
      flashSaveFeedback({ kind: 'failed', message: '该文件已在另一个标签页中打开' })
      return true
    }

    // 存在性探测（先于任何 saving 反馈，取消时不留「保存失败」也不污染状态栏）：
    // host corum-fs.ts `read` 对图片/视频扩展名与 >8MB 文件直接 ok:false；图片再用 readBinary 探测一次存在性。
    let exists = false
    try {
      const existing = await readFile(relPath)
      exists = existing.ok === true
      if (!exists) {
        const binary = await readBinary(relPath)
        exists = binary.ok === true
      }
    } catch {
      exists = false
    }

    if (exists) {
      const fileName = relPath.split('/').pop() ?? relPath
      setDialog({
        kind: 'confirm',
        title: '文件已存在',
        message: `「${fileName}」已存在。`,
        warning: '覆盖将丢失磁盘上的现有内容。',
        confirmLabel: '覆盖',
        danger: true,
        onConfirm: () => {
          void performSaveUnnamedTab(tab, relPath).then((ok) => {
            if (ok) onSaved?.()
          }).finally(() => {
            setSaveAsBusy(false)
          })
        },
        onCancel: () => {
          // 取消覆盖：不写盘、保留 dirty、保留保存面板打开（可改文件名重试），状态栏不留「保存失败」。
          setSaveAsBusy(false)
          setSaveFeedback(null)
        },
      })
      return false
    }

    const ok = await performSaveUnnamedTab(tab, relPath)
    if (ok) onSaved?.()
    return ok
  }, [readFile, readBinary, groupA.tabs, groupB.tabs, flashSaveFeedback, performSaveUnnamedTab])

  /** closeTabNow ref：另存成功回调里关 tab，不依赖 useCallback 声明顺序。 */
  const closeTabNowRef = useRef(closeTabNow)
  closeTabNowRef.current = closeTabNow

  /** SaveAsPanel 结果回调：null=取消（静默、保留 dirty、不关 tab）；否则二次校验后复用未命名写盘流程。 */
  const handleSaveAsResult = useCallback((result: { relPath: string } | null): void => {
    if (result === null) {
      setSaveAsPanelState(null)
      setSaveFeedback(null)
      return
    }
    const pending = saveAsPanelState
    if (pending === null) return
    const targetTab = [...groupA.tabs, ...groupB.tabs].find(t => t.path === pending.tabPath) ?? activeTab
    if (targetTab === null || targetTab.path !== pending.tabPath) {
      setSaveAsPanelState(null)
      flashSaveFeedback({ kind: 'failed', message: '保存目标标签页已关闭，请重新打开后再保存' })
      return
    }
    setSaveAsBusy(true)
    void saveUnnamedTabToRelPath(targetTab, result.relPath, pending.closeOnSave === true ? () => {
      // 仅在 performSaveUnnamedTab 真写盘成功后触发（返回 true 即写盘成功且 savedContent 已对齐）：
      // untitled://N 已改名为 result.relPath，按新路径在对应组函数式 updater 中关闭（路径不合法/冲突走不到这里）。
      const inA = groupA.tabs.some(t => t.path === targetTab.path)
      closeTabNowRef.current(inA ? 'A' : 'B', result.relPath)
    } : undefined).then((closePanel) => {
      if (closePanel) {
        setSaveAsPanelState(null)
        setSaveAsBusy(false)
      }
    }).catch((err) => {
      console.error('[editor] 另存为预检异常', targetTab.path, err)
      setSaveAsBusy(false)
      flashSaveFeedback({ kind: 'failed', message: '保存文件失败，请重试或重启应用' })
    })
  }, [saveAsPanelState, groupA.tabs, groupB.tabs, activeTab, saveUnnamedTabToRelPath, flashSaveFeedback])

  /**
   * 指定 tab 写盘保存（供 `CHvqi`「保存并关闭」使用，返回真实成败）：
   * 复用 `saveActive` 同一写盘与 markSaved 口径，但不依赖 activeTab（关闭的可能是非聚焦组的后台 tab）。
   */
  const saveTabContent = useCallback(async (tab: EditorTab): Promise<boolean> => {
    if (tab.diff !== undefined || isExternalPreviewPath(tab.path)) return false
    if (tab.content === tab.savedContent) return true
    flashSaveFeedback({ kind: 'saving' })
    try {
      const result = await writeFile(tab.path, tab.content)
      if (result.ok) {
        const markSaved = (prev: EditorGroupState): EditorGroupState => ({
          ...prev,
          tabs: prev.tabs.map(t => t.path === tab.path ? { ...t, savedContent: tab.content, externalChanged: false } : t),
        })
        setGroupA(markSaved)
        setGroupB(markSaved)
        flashSaveFeedback({ kind: 'saved' }, 1600)
        return true
      }
      const msg = result.error?.message ?? '未知错误'
      console.error('[editor] 保存失败', tab.path, msg)
      flashSaveFeedback({ kind: 'failed', message: msg })
      showError(`保存「${tab.title}」失败：${msg}`)
      return false
    } catch (err) {
      console.error('[editor] 保存异常', tab.path, err)
      flashSaveFeedback({ kind: 'failed', message: String(err) })
      showError(`保存「${tab.title}」失败：${String(err)}`)
      return false
    }
  }, [writeFile, flashSaveFeedback, showError])

  /** Save the focused active file (⌘S)。 */
  const saveActive = useCallback(async () => {
    if (activeTab === null || activeTab.diff !== undefined || isExternalPreviewPath(activeTab.path)) return
    // 未命名 tab：即使内容为空（content === savedContent === ''）也打开应用内「保存到」面板。
    // 为什么不用原生 saveFileDialog：原生对话框允许导航到任意磁盘位置，选了工作区外只会被拒并浪费一次操作；
    // SaveAsPanel 的目录树只列工作区内目录、无绝对路径输入框，从结构上保证默认路径与可选范围都是当前工作区。
    if (isUntitledPath(activeTab.path)) {
      // 无根时 SaveAsPanel 的 '/' 会列到 host 残留根目录：不弹面板，如实给出错误提示。
      if (projectRoot === null) {
        showError('未打开文件夹，请先「打开文件夹…」再保存未命名文件')
        return
      }
      setSaveFeedback(null)
      setSaveAsPanelState(prev => prev ?? { tabPath: activeTab.path, defaultName: activeTab.title })
      return
    }
    if (activeTab.content === activeTab.savedContent) {
      flashSaveFeedback({ kind: 'saved' }, 1600)
      return
    }
    flashSaveFeedback({ kind: 'saving' })
    try {
      const result = await writeFile(activeTab.path, activeTab.content)
      if (result.ok) {
        const markSaved = (prev: EditorGroupState): EditorGroupState => ({
          ...prev,
          tabs: prev.tabs.map(t => t.path === activeTab.path ? { ...t, savedContent: activeTab.content, externalChanged: false } : t),
        })
        setGroupA(markSaved)
        setGroupB(markSaved)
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
  }, [activeTab, projectRoot, writeFile, flashSaveFeedback, showError])

  // ── S22 逐块接受 / 拒绝 与「拒绝全部 / 接受全部」 ─────────────────────────────
  // 接受：只在本地表记 acceptedIds（**不写盘**；退出审查态/切换文件即定稿，符合用户裁决 4）。
  const acceptReviewHunk = useCallback((id: string) => {
    const tab = reviewTargetTab
    if (tab === null) return
    setReviewStates(prev => {
      const state = prev[tab.path]
      if (state === undefined || state.acceptedIds.includes(id)) return prev
      return { ...prev, [tab.path]: { ...state, acceptedIds: [...state.acceptedIds, id] } }
    })
  }, [reviewTargetTab])

  /**
   * 拒绝「选中的块」：按内容反向应用（只把选中的块改回 pre-image 对应行，同文件其它块原样保留）→
   * 写盘 → **主动刷新所有打开该 path 的 tab / Monaco 模型**（不依赖 fs watch，dirty 也能立即更新）。
   * 前置：二次确认弹窗（用户裁决 3 —— 二次确认作安全网）；
   * S22 后续裁决（拒绝可撤销）：写盘**前**先在 host 落一条撤销点（`corumReview/recordReject`），
   * 记录失败就不写盘（避免留下没有撤销点的拒绝）；写盘成功后记下 recoveryId 供「撤销拒绝」使用。
   */
  const performRejectReview = useCallback(async (tab: EditorTab, state: { baseline: string }, hunkIds: readonly string[]) => {
    // 「选中的块」= hunkIds；只把这些块按内容改回 pre-image 对应行，同文件其它块保持不动。
    const currentContent = tab.content
    const nextContent = applyRejectHunks(currentContent, state.baseline, hunkIds)
    if (nextContent === currentContent) return
    try {
      const record = recordReviewRejectRef.current
      let recoveryId: string | null = null
      if (record !== undefined) {
        const recorded = await record({ path: tab.path, afterContent: currentContent, rejectedContent: nextContent, hunkIds: [...hunkIds] })
        if (recorded === null) {
          showError('拒绝失败：无法记录撤销点（请重启应用后再试）')
          return
        }
        recoveryId = recorded.recoveryId
      }
      const result = await writeFile(tab.path, nextContent)
      if (!result.ok) {
        showError(`拒绝失败：${result.error?.message ?? '未知错误'}`)
        return
      }
      // 主动刷新：所有组里同 path 的 tab 同步更新 content/savedContent（同时触发 MonacoEditor 的
      // 外值同步 effect → pushEditOperations 立即刷新模型；不等 fs watch）。
      // 被拒绝的块在重新计算 diff 后自然从待审列表消失；已接受标记保留（其内容仍未被拒绝，仅内存态）。
      const applyRejected = (prev: EditorGroupState): EditorGroupState => ({
        ...prev,
        tabs: prev.tabs.map(t => t.path === tab.path
          ? { ...t, content: nextContent, savedContent: nextContent, externalChanged: false, externalBannerDismissed: false }
          : t),
      })
      setGroupA(applyRejected)
      setGroupB(applyRejected)
      // 记下撤销点（仅最近一次拒绝可撤销；上一次记录由 host 保留期清理）。
      if (recoveryId !== null) setReviewUndo({ path: tab.path, recoveryId, hunkIds: [...hunkIds] })
      flashSaveFeedback({ kind: 'saved' }, 1600)
    } catch (err) {
      console.error('[editor] 拒绝失败', tab.path, err)
      showError(`拒绝失败：${String(err)}`)
    }
  }, [writeFile, showError, flashSaveFeedback])

  /** 拒绝确认弹窗（二次确认；提示块数与被覆盖风险）。 */
  const requestRejectReview = useCallback((tab: EditorTab, hunkIds: readonly string[], what: 'hunk' | 'all') => {
    const state = reviewStates[tab.path]
    if (state === undefined) return
    const count = hunkIds.length
    const label = what === 'all' ? '拒绝全部' : '拒绝这块改动'
    const dirtyNote = tab.content !== tab.savedContent
      ? '（当前编辑器里还有未保存的修改，拒绝只改这一处/这些处，其余保持不变）'
      : ''
    setDialog({
      kind: 'confirm',
      title: `${label}？`,
      message: what === 'all'
        ? `将按 Agent 改前内容（pre-image）反向应用这 ${count} 处改动，只撤销这些行，文件里的其它改动保持不动。${dirtyNote}`
        : `将把这一处改动按 Agent 改前内容（pre-image）反向应用，只撤销这几行，同文件其它改动保持不动。${dirtyNote}`,
      warning: '拒绝可撤销：拒绝后可在撤销提示条点「撤销拒绝」恢复为 Agent 修改后的内容，请确认。',
      confirmLabel: label,
      danger: true,
      onConfirm: () => { void performRejectReview(tab, state, hunkIds) },
    })
  }, [reviewStates, performRejectReview])

  /** 「接受全部」：全部块记入内存 acceptedIds（不写盘；无快捷键 —— 用户裁决 2）。 */
  const acceptAllReview = useCallback(() => {
    const tab = reviewTargetTab
    if (tab === null) return
    const ids = reviewPendingHunks.map(h => h.id)
    if (ids.length === 0) return
    setReviewStates(prev => {
      const state = prev[tab.path]
      if (state === undefined) return prev
      return { ...prev, [tab.path]: { ...state, acceptedIds: [...state.acceptedIds, ...ids.filter(id => !state.acceptedIds.includes(id))] } }
    })
  }, [reviewTargetTab, reviewPendingHunks])

  /** 「拒绝全部」：确认后一次反向应用所有待审块。 */
  const rejectAllReview = useCallback(() => {
    const tab = reviewTargetTab
    if (tab === null) return
    const ids = reviewPendingHunks.map(h => h.id)
    if (ids.length === 0) return
    requestRejectReview(tab, ids, 'all')
  }, [reviewTargetTab, reviewPendingHunks, requestRejectReview])

  /** 逐块「拒绝」按钮：只拒绝该块（二次确认后反向应用）。 */
  const rejectSingleReview = useCallback((id: string) => {
    const tab = reviewTargetTab
    if (tab === null) return
    requestRejectReview(tab, [id], 'hunk')
  }, [reviewTargetTab, requestRejectReview])

  // 逐 hunk 快捷键：接受 ⌥Y / Alt+Y、拒绝 ⌥N / Alt+N（**只在编辑器列聚焦且有待审块时**生效；
  // 避开 Monaco / 系统键位占用，需求 4 / 6 已核实无冲突）。
  // 注意：**不接受全部 ⇧⌘↵ 注册任何键盘监听**（用户裁决 2：「接受全部」只点鼠标）——
  // 该键位同时撞 Monaco `InsertLineBefore`，故本组件不监听它。
  /** 外部冲突横幅是否在场（在场时禁用一键拒绝 / 逐块拒绝，稿面 `nKnfn`）。 */
  const reviewConflictBannerActive = activeTab !== null
    && activeTab.diff === undefined
    && activeTab.preview !== true
    && !isExternalPreviewPath(activeTab.path)
    && activeTab.externalChanged
    && activeTab.content !== activeTab.savedContent
    && activeTab.externalBannerDismissed !== true
  useEffect(() => {
    if (reviewPendingHunks.length === 0) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.repeat || !e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return
      if (!isEditorShortcutInScope(e.target, editorMainRef.current)) return
      // macOS 上 Option+Y 的 `event.key` 是 `¥`（Option+N 是死键 `˜`）⇒ 必须用物理 `code` 判断。
      const code = e.code
      const key = e.key.toLowerCase()
      const isAccept = code === 'KeyY' || (code === '' && key === 'y')
      const isReject = code === 'KeyN' || (code === '' && key === 'n')
      if (!isAccept && !isReject) return
      // 焦点在输入框（搜索框等）时不抢键。
      const el = e.target as HTMLElement | null
      if (el !== null && typeof el.closest === 'function' && el.closest('[data-monaco-editor]') === null && el.closest('input, textarea, [contenteditable="true"]') !== null) return
      const activeHunk = pickActiveReviewHunk(reviewPendingHunks, cursorPos.line)
      if (activeHunk === null) return
      // ⌥N 在外部冲突横幅并存时禁用（同「拒绝全部」按钮禁用规则）。
      if (isReject && reviewConflictBannerActive) return
      e.preventDefault()
      e.stopPropagation()
      if (isAccept) acceptReviewHunk(activeHunk.id)
      else rejectSingleReview(activeHunk.id)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [reviewPendingHunks, cursorPos.line, acceptReviewHunk, rejectSingleReview, reviewConflictBannerActive])

  /**
   * S22 拒绝可撤销（backend-based）：撤销最近一次拒绝 —— 由 host 按撤销记录把被拒块改回
   * Agent 改后的样子（`corumReview/undoReject`，**不依赖活轮次**），返回写回后的完整内容。
   * 成功后主动同步所有打开该 path 的 tab / Monaco 模型（不等 fs watch），并清掉撤销入口。
   */
  const performUndoRejectReview = useCallback(async (entry: { readonly path: string; readonly recoveryId: string }) => {
    const undo = undoReviewRejectRef.current
    if (undo === undefined) {
      showError('撤销失败：当前宿主不支持撤销拒绝')
      return
    }
    setReviewUndoBusy(true)
    try {
      const result = await undo(entry.recoveryId)
      if (result === null) {
        showError('撤销拒绝失败：宿主未返回结果')
        return
      }
      if (!result.ok) {
        showError(`撤销拒绝失败：${result.message ?? '未知错误'}`)
        return
      }
      const restored = result.content ?? ''
      const applyRestored = (prev: EditorGroupState): EditorGroupState => ({
        ...prev,
        tabs: prev.tabs.map(t => t.path === entry.path
          ? { ...t, content: restored, savedContent: restored, externalChanged: false, externalBannerDismissed: false }
          : t),
      })
      setGroupA(applyRestored)
      setGroupB(applyRestored)
      setReviewUndo(null)
      flashSaveFeedback({ kind: 'saved' }, 1600)
    } catch (err) {
      console.error('[editor] 撤销拒绝失败', entry.path, err)
      showError(`撤销拒绝失败：${String(err)}`)
    } finally {
      setReviewUndoBusy(false)
    }
  }, [showError, flashSaveFeedback])

  /** 「撤销拒绝」二次确认（danger）：确认后由 host 写回 Agent 改后的内容。 */
  const requestUndoRejectReview = useCallback(() => {
    const entry = reviewUndo
    if (entry === null) return
    setDialog({
      kind: 'confirm',
      title: '撤销拒绝？',
      message: `将把刚才拒绝的 ${entry.hunkIds.length} 处改动恢复为 Agent 修改后的内容，文件里的其它改动保持不动。`,
      warning: '若拒绝后文件又被修改，将拒绝覆盖以保护你的改动。',
      confirmLabel: '撤销拒绝',
      danger: true,
      onConfirm: () => { void performUndoRejectReview(entry) },
    })
  }, [reviewUndo, performUndoRejectReview])

  /** 收起撤销提示（不撤销，仅不再显示；host 侧记录按保留期清理）。 */
  const dismissUndoRejectReview = useCallback(() => {
    setReviewUndo(null)
  }, [])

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
      // 查找横幅输入框内：⌘Z / ⌘A 等留给输入框自身编辑行为（S5 横幅渲染在 Monaco DOM 之外，不在上面 contains 内）。
      if (eventTargetInFindBanner(e.target) && !(e.key === 'f' && (e.metaKey || e.ctrlKey))) return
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

  const previewContextRef = useRef(previewContext)
  previewContextRef.current = previewContext
  // 切文件 / 切聚焦栏立即清空上一文件的符号快照与参考钉住快照；未 Pin 的定义预览一并收起（不拿旧文件上下文冒充新文件）。
  useEffect(() => {
    setSymbolInfo(null)
    setPinnedReference(null)
    setPreviewContext(prev => (prev !== null && prev.pinned ? prev : null))
    if (previewContextRef.current?.pinned !== true) setCtxPanelOpen(false)
  }, [activePath, effectiveFocusGroup])

  // S5 查找计数段只在「查找横幅打开 + 当前有 Monaco 的代码 tab（普通代码 / Markdown 源码·分栏）+ 聚焦组」显示；
  // 切文件 / 切分栏焦点 / 切到预览或 diff 时隐藏（预览态 Monaco 卸载回调上报 null，横幅随之关闭；Markdown 源码重新挂载后由用户再按 ⌘F 打开）。
  const activeFindSession = effectiveFocusGroup === 'B' ? findSessions.B : findSessions.A
  const activeTabForFind = (effectiveFocusGroup === 'B' ? groupB : groupA).activePath
  const activeTabObjForFind = (effectiveFocusGroup === 'B' ? groupB : groupA).tabs.find(t => t.path === activeTabForFind) ?? null
  // P0（S10）：普通代码 tab 与 Markdown 非预览态（source / split，有 Monaco）允许弹自建查找横幅；
  // 预览态（Markdown preview、SVG/图片预览）没有 Monaco 实例，不能弹查找横幅。
  const findBannerEligible = activeFindSession !== null
    && activeTabObjForFind !== null
    && activeTabObjForFind.diff === undefined
    && (activeTabObjForFind.kind === undefined || (activeTabObjForFind.kind === 'markdown' && activeTabObjForFind.viewMode !== 'preview'))
    && !isExternalPreviewPath(activeTabObjForFind.path)
  const findCountLabel = findBannerOpen && findBannerEligible ? (findBreadcrumbCount ?? '0 / 0 匹配') : null

  // 在 EditorColumn 层直接订阅当前聚焦组的 Monaco 查找会话（不依赖横幅挂载回调，避免「未 open 不挂载 → 不挂载无回调」死锁）。
  useEffect(() => {
    if (activeFindSession === null) { setFindBannerOpen(false); setFindBreadcrumbCount(null); return }
    const sync = (): void => {
      const s = activeFindSession.getSnapshot()
      setFindBannerOpen(s.open)
      setFindBreadcrumbCount(s.open ? `${s.currentMatch} / ${s.totalMatches} 匹配` : null)
    }
    const unsub = activeFindSession.subscribe(sync)
    sync()
    return unsub
  }, [activeFindSession])

  const handleFindSessionChange = useCallback((groupId: EditorGroupId, session: FindSession | null) => {
    setFindSessions(prev => (prev[groupId] === session ? prev : { ...prev, [groupId]: session }))
  }, [])

  const closeFindBanner = useCallback(() => {
    activeFindSession?.close()
    setFindBannerOpen(false)
    setFindBreadcrumbCount(null)
  }, [activeFindSession])

  // ── fs watch：启动 + 主路径 $on 推送；变更 → 树刷新 + tab 外部变更检测 ──
  // tabsRef 避免闭包捕获陈旧 tabs（A + B 合并供 dirty 与 watch 查询）
  const tabsRef = useRef<readonly EditorTab[]>(tabs)
  tabsRef.current = groupA.tabs.length === 0 ? groupB.tabs : groupB.tabs.length === 0 ? groupA.tabs : [...groupA.tabs, ...groupB.tabs]
  // 「未保存改动」查询面（设置中心默认会话目录迁移前检查）：闭包包住 tabsRef，
  // 读到的永远是当前全部打开 tab（含 A/B 两组与非活动 tab）。
  useEffect(() => {
    editorApi.hasUnsavedChanges = () => hasUnsavedEditorTabs(tabsRef.current)
    return () => { editorApi.hasUnsavedChanges = null }
  }, [editorApi])

  // ── S22 第三阶段：AI 修改审查 ↔ 左侧 Review 卡双向同步（cordis 服务 `corumReviewSync`）──
  // 状态归属在编辑器侧（只有它有 pre-image 与块切分能力）：这里
  //   ① 把「各审查文件 → 待审 / 总块数」发布给服务（Review 卡据此显示「待审 N 块」，
  //      待审归零的文件从卡片消失）；
  //   ② 把 Review 卡触发的「保留 / 撤销」执行成编辑器里的接受 / 拒绝（接受纯内存不写盘、
  //      拒绝走既有的反向应用 + 撤销点 + 主动刷新路径），保证两侧操作语义一致。
  // `reviewSync` 未注入（最小测试夹具）时整段 no-op。
  const reviewLiveRef = useRef({ states: reviewStates, tabs: tabsRef.current })
  reviewLiveRef.current = { states: reviewStates, tabs: tabsRef.current }
  const reviewTargetPathRef = useRef<string | null>(null)
  reviewTargetPathRef.current = reviewTargetTab === null ? null : reviewTargetTab.path
  const performRejectReviewRef = useRef(performRejectReview)
  performRejectReviewRef.current = performRejectReview
  /** 发布给 Review 卡的审查态快照：只含「有审查态且有打开 tab」的文件（没打开的没有块状态）。 */
  const reviewSyncFiles = useMemo<ReviewSyncFileSnapshot[]>(() => {
    const tabsByPath = new Map<string, EditorTab>()
    for (const tab of [...groupA.tabs, ...groupB.tabs]) tabsByPath.set(tab.path, tab)
    const files: ReviewSyncFileSnapshot[] = []
    for (const [path, state] of Object.entries(reviewStates)) {
      const tab = tabsByPath.get(path)
      if (tab === undefined) continue
      const hunks = computeReviewHunks(state.baseline, tab.content)
      files.push({
        // 原样给编辑器侧路径（带前导 `/`）：服务负责归一给 Review 卡，并按原始键
        // 把 Review 卡的动作转发回这里（reviewStates 的键就是带前导 `/` 的原始路径）。
        path,
        pending: pendingReviewHunks(hunks, state.acceptedIds).length,
        total: hunks.length,
      })
    }
    return files
  }, [reviewStates, groupA.tabs, groupB.tabs])
  useEffect(() => {
    reviewSync?.publish(reviewSyncFiles)
  }, [reviewSync, reviewSyncFiles])
  useEffect(() => {
    if (reviewSync === undefined) return
    /** 该文件当前待审块 id（按最新审查态 + tab 内容重算；无审查态 / 未打开 ⇒ 空）。 */
    const pendingIdsOf = (path: string): string[] => {
      const live = reviewLiveRef.current
      const state = live.states[path]
      if (state === undefined) return []
      const tab = live.tabs.find(item => item.path === path)
      if (tab === undefined) return []
      return pendingReviewHunks(computeReviewHunks(state.baseline, tab.content), state.acceptedIds).map(hunk => hunk.id)
    }
    /** 只把 `ids` 里还没接受过的块记入 acceptedIds（纯内存、不写盘）。 */
    const markAccepted = (path: string, ids: readonly string[]): void => {
      if (ids.length === 0) return
      setReviewStates(prev => {
        const state = prev[path]
        if (state === undefined) return prev
        const fresh = ids.filter(id => !state.acceptedIds.includes(id))
        if (fresh.length === 0) return prev
        return { ...prev, [path]: { ...state, acceptedIds: [...state.acceptedIds, ...fresh] } }
      })
    }
    /** 拒绝该文件的**待审**块（已接受的块不在待审列表里 ⇒ 不动；走既有拒绝路径）。 */
    const rejectPath = async (path: string): Promise<void> => {
      const live = reviewLiveRef.current
      const state = live.states[path]
      if (state === undefined) return
      const tab = live.tabs.find(item => item.path === path)
      if (tab === undefined) return
      const ids = pendingIdsOf(path)
      if (ids.length === 0) return
      await performRejectReviewRef.current(tab, state, ids)
    }
    const handler: ReviewSyncHandler = {
      acceptFile: (path) => { markAccepted(path, pendingIdsOf(path)) },
      acceptAll: () => {
        for (const path of Object.keys(reviewLiveRef.current.states)) markAccepted(path, pendingIdsOf(path))
      },
      rejectFile: async (path) => { await rejectPath(path) },
      rejectAll: async () => {
        const paths = Object.keys(reviewLiveRef.current.states)
        // 顺序：当前聚焦文件放最后 —— 「撤销拒绝」只有一个撤销点（最近一次拒绝），
        // 让它在用户眼前那页上（其余文件的撤销记录仍各自落在 host）。
        const focused = reviewTargetPathRef.current
        const ordered = [...paths.filter(path => path !== focused), ...paths.filter(path => path === focused)]
        for (const path of ordered) await rejectPath(path)
      },
    }
    reviewSync.setHandler(handler)
    return () => {
      // 卸载即失去全部审查态（状态在组件内存里）⇒ 注销执行面并清空对外发布。
      reviewSync.setHandler(null)
      reviewSync.publish([])
    }
  }, [reviewSync])
  useEffect(() => {
    // 未打开文件夹（无根）时不启动项目根递归 watch（切到根后会重新挂载本 effect 启动 watch）。
    if (projectRoot === null) return
    void startWatch()
    // 变更处理（$on 推送帧）：树局部刷新 + 已打开 tab 的外部变更检测
    // （未 dirty 自动重载 / 已 dirty 标 externalChanged 并出内嵌冲突横幅）。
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
              const applyReload = (prev: EditorGroupState): EditorGroupState => ({
                ...prev,
                tabs: prev.tabs.map(t => t.path === p
                  ? { ...t, content: r.value!.content, savedContent: r.value!.content, language: r.value!.language || t.language, externalChanged: false }
                  : t),
              })
              setGroupA(applyReload)
              setGroupB(applyReload)
            } else if (isFileTooLargeError(r.error?.message)) {
              // 外部改动后重新读到超限：记录超限 error 并重新展开只读大文件横幅（其它读失败保持既有静默忽略）。
              const msg = r.error?.message ?? 'file too large'
              const applyTooLarge = (prev: EditorGroupState): EditorGroupState => ({
                ...prev,
                tabs: prev.tabs.map(t => t.path === p ? { ...t, error: msg, readonlyBannerDismissed: false } : t),
              })
              setGroupA(applyTooLarge)
              setGroupB(applyTooLarge)
            }
          }).catch(() => { /* 文件可能已被删除，忽略 */ })
        } else {
          // dirty → 标记外部变更并重新展开冲突横幅（不覆盖用户编辑）
          const markExternal = (prev: EditorGroupState): EditorGroupState => ({
            ...prev,
            tabs: prev.tabs.map(t => t.path === p ? { ...t, externalChanged: true, externalBannerDismissed: false } : t),
          })
          setGroupA(markExternal)
          setGroupB(markExternal)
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
        .filter(t => t.kind !== 'image' && t.kind !== 'video' && !isNonTreeEditorPath(t.path))
        .map(t => ({ path: t.path, kind: 'change' as const })))
    })

    return () => {
      disposed = true
      disposePush()
      disposeGeneration()
    }
  }, [startWatch, readFile, onFileChanged, explorer.generation, projectRoot])

  // Sash drag (resource manager width)：`QwfTB`/`p03QQ9` 拖到 160 以下松手即收起。
  // 拖拽中允许视觉宽度低于 160（下限 EXPLORER_DRAG_MIN_WIDTH=80，不为负/不为 0）让用户看到收起手势；
  // 松手判定：<160（严格小于，=160 不收起）→ 收起并保留拖前合法宽度；≥160 → 夹紧在 [160, 360] 保持展开。
  // 不碰 S6 分栏 <760 自动收起机制（`explorerBeforeAutoCollapseRef` 仅在用户手动收起时清空，不写入自动收起快照）。
  const sashDragWidth = useRef(EXPLORER_DEFAULT_WIDTH)
  sashDragWidth.current = explorerWidth
  const onSashMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    let origin = e.clientX
    // 拖拽前的合法宽度：拖到 <160 松手时回写它，不记忆 <160 的非法宽度。
    const widthBeforeDrag = lastExplorerWidthRef.current
    // 拖动手势开始时吸附一次（避免历史持久化宽度超过新上限）。
    const style = document.createElement('style')
    style.textContent = '* { cursor: col-resize !important; user-select: none !important; -webkit-user-select: none !important; }'
    document.head.appendChild(style)
    const onMove = (ev: MouseEvent) => {
      ev.preventDefault()
      const delta = ev.clientX - origin
      origin = ev.clientX
      const next = Math.min(EXPLORER_MAX_WIDTH, Math.max(EXPLORER_DRAG_MIN_WIDTH, sashDragWidth.current - delta))
      sashDragWidth.current = next
      setExplorerWidth(next)
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove, true)
      window.removeEventListener('mouseup', onUp, true)
      style.remove()
      if (sashDragWidth.current < EXPLORER_MIN_WIDTH) {
        lastExplorerWidthRef.current = widthBeforeDrag
        setExplorerWidth(widthBeforeDrag)
        explorerBeforeAutoCollapseRef.current = null
        setExplorerCollapsed(true)
      }
    }
    window.addEventListener('mousemove', onMove, true)
    window.addEventListener('mouseup', onUp, true)
  }, [])

  // 右列高度模型（稿面 `mJAfJ` fill_container + `WmQHA` 内容撑高，原则 `PPw9H`「可拖分界线调高」）：
  // - 未拖过时 `explorerDragHeight === null`：上段资源管理器 `flex: 1` 吃满剩余，下手风琴按内容自适应（展开上限 60%）。
  // - 拖动分界线后 `explorerDragHeight` 写像素值，下手风琴吃剩余高度；双击分界复位 `null` 回到稿面自适应模型。
  const [explorerDragHeight, setExplorerDragHeight] = useState<number | null>(null)
  const explorerTopRef = useRef<HTMLDivElement | null>(null)
  const explorerDragHeightRef = useRef(explorerDragHeight)
  explorerDragHeightRef.current = explorerDragHeight
  useEffect(() => () => {
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
  }, [])
  const onExplorerDividerResizeMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    const handle = e.currentTarget
    const startY = e.clientY
    const measured = explorerTopRef.current?.getBoundingClientRect().height ?? 0
    const startHeight = explorerDragHeightRef.current ?? (measured > 0 ? measured : 600)
    const pointerId = (e.nativeEvent as Partial<PointerEvent>).pointerId
    try { if (pointerId !== undefined) handle.setPointerCapture(pointerId) } catch { /* 忽略捕获失败，走 window 监听 */ }
    const prevCursor = document.body.style.cursor
    const prevUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'ns-resize'
    document.body.style.userSelect = 'none'
    const onMove = (ev: MouseEvent): void => {
      ev.preventDefault()
      // 资源管理器在上、参考手风琴在下：向上拖增高资源管理器，手风琴吃剩余高度。
      setExplorerDragHeight(clampExplorerPinnedHeight(startHeight + (startY - ev.clientY)))
    }
    const onUp = (): void => {
      window.removeEventListener('mousemove', onMove, true)
      window.removeEventListener('mouseup', onUp, true)
      try { if (pointerId !== undefined) handle.releasePointerCapture(pointerId) } catch { /* 已释放时忽略 */ }
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevUserSelect
    }
    window.addEventListener('mousemove', onMove, true)
    window.addEventListener('mouseup', onUp, true)
  }, [])
  const onExplorerDividerResizeDoubleClick = useCallback((): void => {
    setExplorerDragHeight(null)
  }, [])

  const activeDirty = activeTab !== null && activeTab.content !== activeTab.savedContent

  /**
   * 「载入磁盘版本」（稿面 `F2PefX`）：丢弃当前未保存的本地修改、以磁盘内容覆盖 tab。
   * 危险操作 ⇒ 先弹 ConfirmDialog（tone=danger）；确认后才 readFile，失败走 showError 且不清空用户内容。
   */
  const requestLoadDiskVersion = useCallback((tab: EditorTab): void => {
    setDialog({
      kind: 'confirm',
      title: '载入磁盘版本',
      message: `载入磁盘版本将丢弃你的未保存修改（${tab.title}），是否继续？`,
      warning: '此操作不可撤销。',
      confirmLabel: '载入磁盘版本',
      danger: true,
      onConfirm: () => {
        void readFile(tab.path).then(result => {
          if (!result.ok || result.value === undefined) {
            showError(`载入磁盘版本失败：${result.error?.message ?? '无法读取文件'}`)
            return
          }
          const diskContent = result.value.content
          const applyDisk = (prev: EditorGroupState): EditorGroupState => ({
            ...prev,
            tabs: prev.tabs.map(t => t.path === tab.path
              ? { ...t, content: diskContent, savedContent: diskContent, language: result.value!.language || t.language, externalChanged: false, externalBannerDismissed: false, error: null }
              : t),
          })
          // 与 reloadPathsIntoGroups 一致：同一文件同开在 A/B 两组时同步刷新
          setGroupA(applyDisk)
          setGroupB(applyDisk)
        }).catch(error => {
          showError(`载入磁盘版本失败：${String(error)}`)
        })
      },
    })
  }, [readFile, showError])

  /** 点 × 收起冲突横幅：只记横幅已收起，保留 externalChanged 状态位（面包屑「磁盘已更改」可再唤出）。 */
  const dismissExternalBanner = useCallback((groupId: EditorGroupId, path: string): void => {
    const setter = groupId === 'B' ? setGroupB : setGroupA
    setter(prev => ({ ...prev, tabs: prev.tabs.map(t => t.path === path ? { ...t, externalBannerDismissed: true } : t) }))
  }, [])

  /** 面包屑「磁盘已更改 / 磁盘 +N 行」点击：重新展开该 tab 的冲突横幅。 */
  const reopenExternalBanner = useCallback((groupId: EditorGroupId, path: string): void => {
    const setter = groupId === 'B' ? setGroupB : setGroupA
    setter(prev => ({ ...prev, tabs: prev.tabs.map(t => t.path === path ? { ...t, externalBannerDismissed: false } : t) }))
  }, [])

  /** 点 × 收起只读大文件横幅：只记 `readonlyBannerDismissed`，超限 error 仍在（面包屑「只读」段可再唤出）。 */
  const dismissReadonlyBanner = useCallback((groupId: EditorGroupId, path: string): void => {
    const setter = groupId === 'B' ? setGroupB : setGroupA
    setter(prev => ({ ...prev, tabs: prev.tabs.map(t => t.path === path ? { ...t, readonlyBannerDismissed: true } : t) }))
  }, [])

  /** 面包屑「只读」段点击：重新展开该 tab 的只读大文件横幅。 */
  const reopenReadonlyBanner = useCallback((groupId: EditorGroupId, path: string): void => {
    const setter = groupId === 'B' ? setGroupB : setGroupA
    setter(prev => ({ ...prev, tabs: prev.tabs.map(t => t.path === path ? { ...t, readonlyBannerDismissed: false } : t) }))
  }, [])
  const makeAddSelectedCode = useCallback((groupId: EditorGroupId, tab: EditorTab | null) => {
    return (selection: EditorSelection): void => {
      if (tab === null) return
      if (projectRoot === null || isNonTreeEditorPath(tab.path)) return
      const absolute = `${projectRoot.replace(/\\/g, '/').replace(/\/+$/, '')}/${tab.path.replace(/^\/+/, '')}`
      void addSelectionToConversation(absolute, selection).then(result => {
        if (!result.ok) showError(result.error ?? '无法添加代码引用')
      }).catch(error => showError(String(error)))
    }
  }, [projectRoot, addSelectionToConversation, showError])
  const comparisonTabs = groupA.tabs.filter(tab => tab.diff !== undefined)
  const [showComparisons, setShowComparisons] = useState(true)
  // ── 文件树联动回调 ──
  /**
   * 移动路径（跨目录拖拽 / 同目录重命名共用）。to = 完整目标路径。
   * - 成功后把 `from` 及所有已打开子文件的旧路径推入 `disposePaths` 释放旧 Monaco model（防 modelCache 泄漏）；
   * - 按新路径重算 `language` / `kind` / `viewMode`，并从磁盘重新 `readFile` 刷新 `content` / `savedContent`
   *   （保证新路径 model 以磁盘内容创建、未 dirty，⌘S 不会拿旧缓冲回退覆盖磁盘）；
   * - 返回成败（true 成功 / false 失败），失败文案区分「重命名失败」与「移动失败」。
   */
  const movePath = useCallback(async (from: string, to: string, action: 'move' | 'rename' = 'move'): Promise<boolean> => {
    if (projectRoot === null || to === from) return false
    const label = action === 'rename' ? '重命名' : '移动'
    try {
      const result = await renamePath(from, to)
      if (!result.ok) {
        console.error(`[explorer] ${label}失败`, from, '→', to, result.error?.message)
        showError(`${label}失败：${result.error?.message ?? '未知错误'}`)
        return false
      }
      setTreeRefreshGen(g => g + 1)
      // 收集受影响的已打开旧路径（去重；含目录下已打开子文件）
      const oldPaths = Array.from(new Set(
        tabsRef.current
          .map(t => t.path)
          .filter(p => p === from || p.startsWith(`${from}/`)),
      ))
      // 逐个按新路径读盘刷新缓冲与语言/预览类型（图片/视频为二进制，跳过 read）
      const loadedByOldPath = new Map<string, { content: string; savedContent: string; language: string; error: string | null; kind: PreviewKind; viewMode: 'source' | 'preview' }>()
      await Promise.all(oldPaths.map(async (oldPath) => {
        const newPath = to + oldPath.slice(from.length)
        const kind = previewKindFromPath(newPath)
        if (kind === 'image' || kind === 'video') {
          loadedByOldPath.set(oldPath, { content: '', savedContent: '', language: languageFromPath(newPath, 'plaintext'), error: null, kind, viewMode: initialViewModeForKind(kind) })
          return
        }
        try {
          const r = await readFile(newPath)
          if (r.ok && r.value !== undefined) {
            loadedByOldPath.set(oldPath, {
              content: r.value.content,
              savedContent: r.value.content,
              language: r.value.language || languageFromPath(newPath, 'plaintext'),
              error: null,
              kind,
              viewMode: initialViewModeForKind(kind),
            })
          } else {
            loadedByOldPath.set(oldPath, { content: '', savedContent: '', language: languageFromPath(newPath, 'plaintext'), error: r.error?.message ?? '读取失败', kind, viewMode: initialViewModeForKind(kind) })
          }
        } catch (err) {
          loadedByOldPath.set(oldPath, { content: '', savedContent: '', language: languageFromPath(newPath, 'plaintext'), error: String(err), kind, viewMode: initialViewModeForKind(kind) })
        }
      }))
      // 先推旧路径进 disposePaths（Monaco bind effect 先于 disposePaths effect 执行，会先绑到新路径 model 再 dispose 旧 model）
      if (oldPaths.length > 0) {
        setDisposePaths(prev => [...prev, ...oldPaths.filter(p => !prev.includes(p))])
      }
      // 已打开 tab 路径同步（含目录下所有文件，A/B 两组一起改）
      const remapTabs = (prev: EditorGroupState): EditorGroupState => ({
        activePath: mapActivePath(prev.activePath, from, to),
        tabs: prev.tabs.map(t => {
          if (t.path !== from && !t.path.startsWith(`${from}/`)) return t
          const newPath = to + t.path.slice(from.length)
          const loaded = loadedByOldPath.get(t.path)
          return {
            ...t,
            path: newPath,
            title: newPath.split('/').pop() ?? t.title,
            language: languageFromPath(newPath, loaded?.language ?? t.language),
            content: loaded?.content ?? t.content,
            savedContent: loaded?.savedContent ?? t.savedContent,
            error: loaded !== undefined ? loaded.error : t.error,
            externalChanged: false,
            ...(loaded !== undefined ? { kind: loaded.kind, viewMode: loaded.viewMode } : {}),
          }
        }),
      })
      setGroupA(remapTabs)
      setGroupB(remapTabs)
      return true
    } catch (err) {
      showError(`${label}失败：${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  }, [projectRoot, renamePath, readFile, showError])

  /** 新建文件（tree-header 钮 / 右键菜单）：父目录下创建空文件并打开；返回成败供行内输入行决定是否关闭。 */
  const onCreateFile = useCallback(async (parentDir: string, name: string): Promise<boolean> => {
    if (projectRoot === null) return false
    const path = parentDir === '/' ? `/${name}` : `${parentDir}/${name}`
    try {
      const result = await writeFile(path, '')
      if (result.ok) {
        setTreeRefreshGen(g => g + 1)
        // 新文件直接打开
        void openFile(path)
        return true
      }
      console.error('[explorer] 新建文件失败', path, result.error?.message)
      showError(`新建文件失败：${result.error?.message ?? '未知错误'}`)
      return false
    } catch (err) {
      showError(`新建文件失败：${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  }, [projectRoot, writeFile, openFile, showError])

  /** 新建文件夹；返回成败供行内输入行决定是否关闭。 */
  const onCreateFolder = useCallback(async (parentDir: string, name: string): Promise<boolean> => {
    if (projectRoot === null) return false
    const path = parentDir === '/' ? `/${name}` : `${parentDir}/${name}`
    try {
      const result = await mkdirp(path)
      if (result.ok) {
        setTreeRefreshGen(g => g + 1)
        return true
      }
      console.error('[explorer] 新建文件夹失败', path, result.error?.message)
      showError(`新建文件夹失败：${result.error?.message ?? '未知错误'}`)
      return false
    } catch (err) {
      showError(`新建文件夹失败：${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  }, [projectRoot, mkdirp, showError])

  /** 删除文件/文件夹。若文件已打开，关闭其 tab。 */
  const onDeletePath = useCallback(async (path: string, isDir: boolean) => {
    if (projectRoot === null) return
    const name = path.split('/').pop() ?? path
    const doDelete = async (): Promise<void> => {
      const result = await deletePath(path)
      if (result.ok) {
        setTreeRefreshGen(g => g + 1)
        // 已打开的 tab（含目录下所有文件）在 A/B 两组同步关闭
        const closed = tabsRef.current.filter(t => t.path === path || t.path.startsWith(`${path}/`))
        releaseExternalTabs(closed.map(t => t.path))
        if (closed.length > 0) setDisposePaths(prev => [...prev, ...closed.map(t => t.path).filter(p => !prev.includes(p))])
        const closeInGroup = (prev: EditorGroupState): EditorGroupState => {
          const toClose = prev.tabs.filter(t => t.path === path || t.path.startsWith(`${path}/`))
          if (toClose.length === 0) return prev
          const remaining = prev.tabs.filter(t => !(t.path === path || t.path.startsWith(`${path}/`)))
          const nextActive = prev.activePath !== null && !remaining.some(t => t.path === prev.activePath)
            ? remaining[remaining.length - 1]?.path ?? null
            : prev.activePath
          return { tabs: remaining, activePath: nextActive }
        }
        setGroupA(closeInGroup)
        setGroupB(closeInGroup)
      } else {
        console.error('[explorer] 删除失败', path, result.error?.message)
        showError(`删除失败：${result.error?.message ?? '未知错误'}`)
      }
    }
    setDialog({
      kind: 'delete',
      fileName: name,
      isDir,
      onConfirm: () => { void doDelete() },
    })
  }, [projectRoot, deletePath, showError, releaseExternalTabs])

  /** 重命名文件/文件夹（newName = 新文件名，同目录改名）。已打开 tab 路径同步更新；返回成败供行内输入行决定是否关闭。 */
  const onRenamePath = useCallback(async (from: string, newName: string): Promise<boolean> => {
    if (projectRoot === null) return false
    const parent = from.slice(0, from.lastIndexOf('/'))
    const to = parent === '' ? `/${newName}` : `${parent}/${newName}`
    if (to === from) return true
    return movePath(from, to, 'rename')
  }, [projectRoot, movePath])

  /** 复制文件/文件夹（VS Code「复制」+「粘贴」：同目录自动加「 副本」后缀，
   *  冲突再递增「 副本 2」…）。实现 = read + write（文本级复制；目录暂不支持
   *  递归复制——host 侧无 cp RPC，目录粘贴走 rename 分支不适用）。 */
  const onCopyPath = useCallback(async (from: string, toDir: string) => {
    if (projectRoot === null) return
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
    if (projectRoot === null || isNonTreeEditorPath(path)) return
    const result = addToConversation(path)
    if (!result.ok) {
      showError(`添加到对话失败：${result.error ?? '未知错误'}`)
    }
  }, [addToConversation, showError])

  /** tab 激活 → 文件树自动展开父级目录。 */
  useEffect(() => {
    if (activePath === null || isNonTreeEditorPath(activePath)) return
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

  // ── tab 拖拽排序 + 右键菜单 + 溢出折叠 ──
  const [dragTabPath, setDragTabPath] = useState<string | null>(null)
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; path: string; groupId: EditorGroupId } | null>(null)
  // 右键菜单全局关闭（溢出菜单由 EditorTabStrip 内部自管，互不影响）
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

  /** 释放只有这一处打开的 tab 资源（model / 外部预览令牌）。 */
  const releaseClosedPaths = useCallback((closingPaths: readonly string[], survivingPaths: readonly string[]) => {
    const surviving = new Set(survivingPaths)
    const toRelease = closingPaths.filter(p => !surviving.has(p))
    if (toRelease.length === 0) return
    setDisposePaths(prev => [...prev, ...toRelease.filter(p => !prev.includes(p))])
    releaseExternalTabs(toRelease)
  }, [releaseExternalTabs])

  /** 关闭其他 tab（保留指定 path 与该组 dirty tab）。 */
  const closeOtherTabs = useCallback((groupId: EditorGroupId, keepPath: string) => {
    const targetTabs = groupId === 'B' ? groupB.tabs : groupA.tabs
    const otherTabs = groupId === 'B' ? groupA.tabs : groupB.tabs
    const next = targetTabs.filter(t => t.path === keepPath || t.content !== t.savedContent)
    releaseClosedPaths(targetTabs.filter(t => t.path !== keepPath).map(t => t.path), [...next, ...otherTabs].map(t => t.path))
    const setter = groupId === 'B' ? setGroupB : setGroupA
    setter(prev => ({ ...prev, tabs: prev.tabs.filter(t => t.path === keepPath || t.content !== t.savedContent) }))
  }, [groupA, groupB, releaseClosedPaths])

  /** 关闭右侧所有干净 tab。 */
  const closeTabsToRight = useCallback((groupId: EditorGroupId, path: string) => {
    const targetTabs = groupId === 'B' ? groupB.tabs : groupA.tabs
    const otherTabs = groupId === 'B' ? groupA.tabs : groupB.tabs
    const idx = targetTabs.findIndex(t => t.path === path)
    if (idx < 0) return
    const next = targetTabs.filter((t, i) => i <= idx || t.content !== t.savedContent)
    releaseClosedPaths(targetTabs.filter((t, i) => i > idx).map(t => t.path), [...next, ...otherTabs].map(t => t.path))
    const setter = groupId === 'B' ? setGroupB : setGroupA
    setter(prev => ({
      ...prev,
      tabs: prev.tabs.filter((t, i) => i <= idx || t.content !== t.savedContent),
      activePath: prev.activePath !== null && next.some(t => t.path === prev.activePath) ? prev.activePath : path,
    }))
  }, [groupA, groupB, releaseClosedPaths])

  /** 关闭本组所有干净 tab。 */
  const closeAllTabs = useCallback((groupId: EditorGroupId) => {
    const targetTabs = groupId === 'B' ? groupB.tabs : groupA.tabs
    const otherTabs = groupId === 'B' ? groupA.tabs : groupB.tabs
    const remaining = targetTabs.filter(t => t.content !== t.savedContent)
    releaseClosedPaths(targetTabs.map(t => t.path), [...remaining, ...otherTabs].map(t => t.path))
    const setter = groupId === 'B' ? setGroupB : setGroupA
    setter(prev => ({
      tabs: prev.tabs.filter(t => t.content !== t.savedContent),
      activePath: prev.activePath !== null && remaining.some(t => t.path === prev.activePath) ? prev.activePath : remaining[remaining.length - 1]?.path ?? null,
    }))
  }, [groupA, groupB, releaseClosedPaths])

  /** 把指定 tab 切到指定组并聚焦该组。 */
  const activateGroupTab = useCallback((groupId: EditorGroupId, path: string) => {
    setFocusedGroup(groupId)
    const setter = groupId === 'B' ? setGroupB : setGroupA
    setter(prev => ({ ...prev, activePath: path }))
  }, [])

  /** 组内 tab 拖拽排序。 */
  const reorderGroupTab = useCallback((groupId: EditorGroupId, dragPath: string, targetPath: string) => {
    const setter = groupId === 'B' ? setGroupB : setGroupA
    setter(prev => {
      const fromIdx = prev.tabs.findIndex(t => t.path === dragPath)
      const toIdx = prev.tabs.findIndex(t => t.path === targetPath)
      if (fromIdx < 0 || toIdx < 0) return prev
      const next = [...prev.tabs]
      const [moved] = next.splice(fromIdx, 1)
      next.splice(toIdx, 0, moved)
      return { ...prev, tabs: next }
    })
  }, [])

  /** 关闭左右分栏：把 B 组 tab 合并回 A 组（去重不丢 tab），并收起分栏、恢复自动收起前的资源管理器状态。 */
  const closeSplitEditor = useCallback(() => {
    const merged = mergeTabGroups(groupA.tabs, groupA.activePath, groupB.tabs, groupB.activePath, effectiveFocusGroup)
    setGroupA({ tabs: merged.tabs, activePath: merged.activePath })
    setGroupB({ tabs: [], activePath: null })
    setFocusedGroup('A')
    restoreExplorerAfterSplit()
    setSplitEditor(false)
  }, [groupA, groupB, effectiveFocusGroup, restoreExplorerAfterSplit])

  /** 切换「拆分编辑器」（columns-2）：开启时 B 组默认取当前激活文件（工作区 <760 自动收起右侧面板）；关闭时合并 B 回 A。 */
  const toggleSplitEditor = useCallback(() => {
    if (splitEditor) {
      closeSplitEditor()
      return
    }
    applySplitAutoCollapse()
    setSplitRatio(DEFAULT_SPLIT_RATIO)
    setSplitEditor(true)
    setGroupB(prev => {
      if (prev.tabs.length > 0 && prev.activePath !== null && prev.tabs.some(t => t.path === prev.activePath)) return prev
      if (activeTab !== null) return { tabs: [...prev.tabs, ...prev.tabs.some(t => t.path === activeTab.path) ? [] : [activeTab]], activePath: activeTab.path }
      return prev
    })
  }, [splitEditor, closeSplitEditor, activeTab, applySplitAutoCollapse])

  /** tab 右键「在右侧拆分」：打开分栏并把该 tab 放进 B 组激活。
   *  文件尚未在任一分组打开（来自资源管理器树右键）时先经 openFileInGroup 放进 B 组并开启分栏。 */
  const splitTabToRight = useCallback((sourceGroup: EditorGroupId, path: string) => {
    const sourceTabs = sourceGroup === 'B' ? groupB.tabs : groupA.tabs
    const tab = sourceTabs.find(t => t.path === path)
    setTabMenu(null)
    if (tab === undefined) {
      applySplitAutoCollapse()
      setSplitEditor(true)
      void openFileInGroup('B', path, { preview: false })
      return
    }
    applySplitAutoCollapse()
    setSplitEditor(true)
    setGroupB(prev => ({
      tabs: prev.tabs.some(t => t.path === path) ? prev.tabs : [...prev.tabs, tab],
      activePath: path,
    }))
    setFocusedGroup('B')
  }, [groupA, groupB, applySplitAutoCollapse, openFileInGroup])

  /** 资源管理器文件右键「在右侧打开」：复用 splitTabToRight，把该文件放进 B 组（未打开也可直接打开进 B）。 */
  const openExplorerFileToRight = useCallback((path: string) => {
    splitTabToRight('A', path)
  }, [splitTabToRight])

  // ── S21 快速打开（⌘P）与命令面板（⇧⌘P）────────────────────────────────────
  // 一个浮层 + 按前缀切模式（用户裁决 1/2）：`⌘P` 空输入、`⇧⌘P` 预置 `>`；无前缀只列文件、`>` 只列命令、`:` 跳行。
  // 数据源走客户端 BFS（复用现有 `corumFs/list`，不新增 host RPC）；上限 20000 文件 / 15 秒墙钟（`quick-pick.ts`）。
  // 快捷键只在编辑器列内生效（`isEditorShortcutInScope`，与 `⌘O` / `⌘N` 同款守卫）。
  /** 回焦到编辑器（关闭浮层后）：优先真实 Monaco 输入区，jsdom / 预览态下无该节点时静默跳过。 */
  const restoreEditorFocus = useCallback(() => {
    requestAnimationFrame(() => {
      const host = editorMainRef.current?.querySelector('[data-monaco-editor]')
      const target = host?.querySelector('.native-edit-context, textarea.inputarea') as HTMLElement | null
      target?.focus()
    })
  }, [])

  const closeQuickPick = useCallback((opts?: { restoreFocus?: boolean }) => {
    quickPickScanSeqRef.current++
    setQuickPick(null)
    setQuickPickScanning(false)
    if (opts?.restoreFocus !== false) restoreEditorFocus()
  }, [restoreEditorFocus])

  const openQuickPick = useCallback((initialQuery: string) => {
    if (projectRoot === null) return
    setQuickPick({ initialQuery })
    const root = projectRoot
    // 同根已有扫描结果就复用（切根则清空重扫）；打开期间的新旧扫描用 seq 作废。
    setQuickPickScan(prev => (prev.root === root ? prev : { root, files: [] }))
    const seq = ++quickPickScanSeqRef.current
    setQuickPickScanning(true)
    void (async () => {
      const result = await scanQuickPickFiles(explorer.listDir, {
        isCancelled: () => seq !== quickPickScanSeqRef.current,
      })
      if (seq !== quickPickScanSeqRef.current) return
      setQuickPickScan({ root, files: result.files })
      setQuickPickScanning(false)
    })()
  }, [projectRoot, explorer.listDir])

  const quickPickOpenedPaths = useMemo(() => new Set([...groupA.tabs, ...groupB.tabs].map(tab => tab.path)), [groupA.tabs, groupB.tabs])
  const quickPickRecent = useMemo(
    () => recentQuickPickFiles(navHistory.entries, path => !isNonTreeEditorPath(path), QUICK_PICK_MAX_ROWS),
    [navHistory],
  )

  const quickPickOpenFile = useCallback((path: string, opts?: { right?: boolean }) => {
    closeQuickPick({ restoreFocus: false })
    if (opts?.right === true) splitTabToRight(effectiveFocusGroup, path)
    else void openFileInGroup(effectiveFocusGroup, path, { pin: true })
    restoreEditorFocus()
  }, [closeQuickPick, splitTabToRight, openFileInGroup, effectiveFocusGroup, restoreEditorFocus])

  /** 当前文件「引用到上下文」：复用文件树右键同一条 `onAddToChat`（`@path` 进当前会话草稿）。 */
  const quickPickCiteCurrentFile = useCallback(() => {
    if (activePath === null || isNonTreeEditorPath(activePath)) return
    onAddToChat(activePath)
  }, [activePath, onAddToChat])

  const quickPickRunCommand = useCallback((id: QuickPickCommand['id']) => {
    closeQuickPick({ restoreFocus: false })
    if (id === 'editor.toggle-split') toggleSplitEditor()
    else if (id === 'git.open-graph') { openGraph(); return }
    else quickPickCiteCurrentFile()
    restoreEditorFocus()
  }, [closeQuickPick, toggleSplitEditor, openGraph, quickPickCiteCurrentFile, restoreEditorFocus])

  const quickPickJumpLine = useCallback((line: number) => {
    closeQuickPick({ restoreFocus: false })
    const monaco = getCorumMonacoInstance()
    if (monaco?.revealLine !== undefined) monaco.revealLine(line)
    restoreEditorFocus()
  }, [closeQuickPick, restoreEditorFocus])

  // `⌘P` / `⇧⌘P`：window capture + 编辑器列作用域守卫（会话输入框等列外输入框内不触发）。
  // 用物理 `code`（`KeyP`）判键，避开 macOS Option 等产生的非字母键字符；不按 `key` 判（也满足既有源码守卫）。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.repeat) return
      if (e.code !== 'KeyP') return
      const cmd = (e.metaKey && !e.ctrlKey) || (e.ctrlKey && !e.metaKey)
      if (!cmd || e.altKey) return
      if (!isEditorShortcutInScope(e.target, editorMainRef.current)) return
      e.preventDefault()
      e.stopPropagation()
      openQuickPick(e.shiftKey ? '>' : '')
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [openQuickPick])

  // `⇧⌘L` 全局「引用到上下文」（用户裁决 4：window capture + preventDefault + stopPropagation 拦截，
  // 让 Monaco 的 `editor.action.selectHighlights`（选择所有匹配项）收不到这个键 —— 用户明确接受该取舍）。
  // 作用域与编辑器列一致：会话输入框等列外输入框内不触发（避免打字时误把当前文件塞进草稿）。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.repeat) return
      if (e.code !== 'KeyL') return
      const cmd = (e.metaKey && !e.ctrlKey) || (e.ctrlKey && !e.metaKey)
      if (!cmd || !e.shiftKey || e.altKey) return
      if (!isEditorShortcutInScope(e.target, editorMainRef.current)) return
      if (activePath === null || isNonTreeEditorPath(activePath)) return
      e.preventDefault()
      e.stopPropagation()
      quickPickCiteCurrentFile()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [quickPickCiteCurrentFile, activePath])

  // `⇧⌘G` 打开变更图谱（命令面板 `Git：打开变更图谱` 的快捷键标签；作用域与 `⌘P` / `⇧⌘L` 一致）。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.repeat) return
      if (e.code !== 'KeyG') return
      const cmd = (e.metaKey && !e.ctrlKey) || (e.ctrlKey && !e.metaKey)
      if (!cmd || !e.shiftKey || e.altKey) return
      if (!isEditorShortcutInScope(e.target, editorMainRef.current)) return
      if (projectRoot === null) return
      e.preventDefault()
      e.stopPropagation()
      openGraph()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [openGraph, projectRoot])

  /** 写系统剪贴板（navigator.clipboard → execCommand 兜底），用于 tab 右键「复制路径」。 */
  const copyTabPathToClipboard = useCallback((path: string) => {
    setTabMenu(null)
    void getAbsolutePath(path).then(async (abs) => {
      const text = abs ?? path
      try {
        await navigator.clipboard.writeText(text)
      } catch {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        document.execCommand('copy')
        document.body.removeChild(ta)
      }
    }).catch(() => {})
  }, [getAbsolutePath])

  /**
   * S6 快捷键（稿面 `kPdlD`/`jATQj`「拆分编辑器 ⌘\」、`lRJ4I`/`GhO8X`「复制路径 ⇧⌥⌘C」）：
   * - `⌘\`（mac metaKey）/ `Ctrl+\`（win/linux ctrlKey）⇒ `toggleSplitEditor`（等价 tab 条「拆分编辑器」按钮）。
   *   Monaco 0.56 源码核查：`CtrlCmd+Backslash` **未占用**（仅 `CtrlCmd+Shift+Backslash` 为跳括号
   *   `bracketMatching.js:40`，不带 shift 的本组合在 `vs/` 下零命中）；此处 capture 阶段处理并 `stopPropagation`，
   *   不触发 Monaco 键绑，也不误触 `⇧⌘\`（纵向分栏占位，严格排除 `shiftKey`/`altKey`）。
   * - `⇧⌥⌘C`（mac meta+shift+alt+c）/ `Ctrl+Shift+Alt+C` ⇒ 复制当前聚焦组 active tab 路径。
   *   注意避开 Monaco `Alt+C`（win/linux 查找大小写，findModel.js:29）与 mac `⌘⌥C`（⌘+Alt+C 不带 Shift 不响应）：
   *   mac 走 meta+alt+shift，win/linux 走 ctrl+alt+shift（查找开关无 Shift，故严格组合不冲突）。
   * - 作用域：仅焦点在编辑器区内（`data-code-editor-column` 内）时触发；若焦点在 input/textarea 等非编辑器输入框内不抢。
   */
  useEffect(() => {
    const isEditableOutsideMonaco = (target: EventTarget | null): boolean => {
      const el = target as HTMLElement | null
      if (el === null || typeof el.closest !== 'function') return false
      if (el.closest('[data-monaco-editor]') !== null) return false
      return el.closest('input, textarea, [contenteditable="true"]') !== null
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (isEditableOutsideMonaco(e.target)) return
      // 焦点在编辑器列外（例如左侧会话输入区）不响应拆分/复制路径，避免跨面板误触。
      const editorColumn = editorMainRef.current?.closest('[data-code-editor-column]') ?? document.querySelector('[data-code-editor-column]')
      // 注意：直接往 window 派发合成事件时 e.target 是 Window 而非 Node，传进 Node.contains 会抛 TypeError，必须先判 `instanceof Node`。
      const targetNode = e.target instanceof Node ? e.target : null
      const inEditorScope = editorColumn !== null && (
        (targetNode !== null && editorColumn.contains(targetNode))
        || (targetNode === null && (document.activeElement === null || document.activeElement === document.body))
      )
      if (!inEditorScope) return
      const key = e.key.toLowerCase()
      const isSplitChord = e.key === '\\' && !e.shiftKey && !e.altKey && ((e.metaKey && !e.ctrlKey) || (e.ctrlKey && !e.metaKey))
      if (isSplitChord) {
        e.preventDefault()
        e.stopPropagation()
        toggleSplitEditor()
        return
      }
      const isCopyPathChord = key === 'c' && e.shiftKey && e.altKey && (e.metaKey || e.ctrlKey)
      if (isCopyPathChord) {
        const currentActive = (splitEditor && effectiveFocusGroup === 'B' ? groupB.activePath : groupA.activePath)
        if (currentActive === null) return
        e.preventDefault()
        e.stopPropagation()
        copyTabPathToClipboard(currentActive)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [toggleSplitEditor, copyTabPathToClipboard, splitEditor, effectiveFocusGroup, groupA.activePath, groupB.activePath])

  /**
   * `⌘B` / `Ctrl+B` 唤出或收起资源管理器（稿面 `QwfTB`/`spaQ2`/`uQm8b`「点它或 ⌘B 按上次宽度回来」）：
   * - 展开态按下 → `onToggleExplorerCollapsed()` 收起；收起态按下 → 展开，`explorerWidth` 未被 <160 拖拽污染即上次合法宽度。
   * - 挂 capture 阶段（与 F5/F6 先例一致）：在窗口捕获期拦截，避免 Monaco / xterm / 其它内层 keydown 处理器先消费或冒泡干扰；
   *   严格排除 shift/alt/ctrl+meta 双修饰（`⌘⇧B` 等不响应）。
   * - 作用域守卫与 S6 完全相同（`isEditableOutsideMonaco` + `inEditorScope`）：焦点须在 `[data-code-editor-column]` 内，
   *   且在 Monaco 之外的 input/textarea/contenteditable 内不触发。
   * - Monaco `⌘K ⌘B` chord 取舍：capture 阶段 `stopPropagation` 优先保证 ⌘B 切资源管理器；单独 ⌘B 不会命中 Monaco 的 chord 第二拍，
   *   仅「先按 ⌘K 再按 ⌘B」这一低频 anchorSelect 序列会被让位给 ⌘B（明确取舍，避免依赖 Monaco 内部 chord 计时器状态）。
   */
  useEffect(() => {
    const isEditableOutsideMonaco = (target: EventTarget | null): boolean => {
      const el = target as HTMLElement | null
      if (el === null || typeof el.closest !== 'function') return false
      if (el.closest('[data-monaco-editor]') !== null) return false
      return el.closest('input, textarea, [contenteditable="true"]') !== null
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.repeat) return
      if (isEditableOutsideMonaco(e.target)) return
      const editorColumn = editorMainRef.current?.closest('[data-code-editor-column]') ?? document.querySelector('[data-code-editor-column]')
      const targetNode = e.target instanceof Node ? e.target : null
      const inEditorScope = editorColumn !== null && (
        (targetNode !== null && editorColumn.contains(targetNode))
        || (targetNode === null && (document.activeElement === null || document.activeElement === document.body))
      )
      if (!inEditorScope) return
      const isToggleExplorerChord = e.key.toLowerCase() === 'b' && !e.shiftKey && !e.altKey && ((e.metaKey && !e.ctrlKey) || (e.ctrlKey && !e.metaKey))
      if (!isToggleExplorerChord) return
      e.preventDefault()
      e.stopPropagation()
      onToggleExplorerCollapsed()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [onToggleExplorerCollapsed])

  /**
   * `⌘⇧V` / `Ctrl+Shift+V` 切换 Markdown 源码 ⟷ 预览（稿面 S10 `BLBpD` 快捷键提示）。
   * - Monaco 0.56 无 `CtrlCmd+Shift+KeyV` 键绑（KeyV=52 仅粘贴 `CtrlCmd+V` 使用，见 clipboard.js:110），capture 阶段不冲突；
   * - 守卫以 `⌘B` 为基础：`isEditableOutsideMonaco` + `inEditorScope` + 排除 `e.repeat`；
   *   额外放行「target 为 body/html 且 activeElement 也为 body/html」——切预览会卸载 Monaco，焦点必然回落到 body；
   * - 仅聚焦组激活 tab `kind === 'markdown'` 时切换 source ↔ preview（非 markdown 或编辑器列外不响应）。
   */
  useEffect(() => {
    const isEditableOutsideMonaco = (target: EventTarget | null): boolean => {
      const el = target as HTMLElement | null
      if (el === null || typeof el.closest !== 'function') return false
      if (el.closest('[data-monaco-editor]') !== null) return false
      return el.closest('input, textarea, [contenteditable="true"]') !== null
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.repeat) return
      if (isEditableOutsideMonaco(e.target)) return
      const editorColumn = editorMainRef.current?.closest('[data-code-editor-column]') ?? document.querySelector('[data-code-editor-column]')
      const targetNode = e.target instanceof Node ? e.target : null
      // 预览态卸载 Monaco 后焦点落 body，事件 target 也是 body（非 null）；须同时满足 activeElement 也在 body，
      // 避免焦点在列外真实元素但事件目标写成 body 时误触发。
      const isBodyTarget = targetNode === null || targetNode === document.body || targetNode === document.documentElement
      const inEditorScope = editorColumn !== null && (
        (targetNode !== null && editorColumn.contains(targetNode))
        || (isBodyTarget && (document.activeElement === null || document.activeElement === document.body || document.activeElement === document.documentElement))
      )
      if (!inEditorScope) return
      const isToggleMarkdownChord = e.key.toLowerCase() === 'v' && e.shiftKey && !e.altKey && ((e.metaKey && !e.ctrlKey) || (e.ctrlKey && !e.metaKey))
      if (!isToggleMarkdownChord) return
      const focusedGroupState = effectiveFocusGroup === 'B' ? groupB : groupA
      const focusedTab = focusedGroupState.tabs.find(t => t.path === focusedGroupState.activePath) ?? null
      if (focusedTab?.kind !== 'markdown') return
      e.preventDefault()
      e.stopPropagation()
      toggleFocusedMarkdownViewMode()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [effectiveFocusGroup, groupA, groupB, toggleFocusedMarkdownViewMode])

  // S6 分栏 sash 拖拽（`Nu3PI` / `TYIU8` 共用同一 `splitRatio` ⇒ 两条 sash 天然同步对齐）：
  // - 两侧实时改宽：每次 pointermove 用事件 clientX 相对容器左缘重算 ratio 并 setState（不等松手）；
  // - 下限 380：`clampSplitRatio` 保证 A、B 任一侧不小于 `SPLIT_PANE_MIN_WIDTH`（容器过窄时两侧取中不折叠成 0）；
  // - 比例持久化选择：**不持久化**（每次开启分栏回到等宽 50/50），理由：稿面等宽 `413｜412` 是基线形态，
  //   不写入 localStorage 可避免项目切换/窗口变宽后遗留旧比例；会话内切分栏开关外保持当前比例。
  // - 焦点跟随：sash 本身不属于 A/B pane，点击 sash 不改 `focusedGroup`；点哪一栏仍由 `.editorPane` 的 `onMouseDownCapture` 决定。
  const onSplitSashPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const handle = e.currentTarget
    const row = handle.parentElement
    if (row === null) return
    const pointerId = e.pointerId
    // setPointerCapture 在合成事件 / 指针已释放时可能抛 NotFoundError，必须 try/catch；另有 window 级监听兜底。
    try { if (pointerId !== undefined) handle.setPointerCapture(pointerId) } catch { /* 忽略捕获失败，走 window 监听 */ }
    const prevCursor = document.body.style.cursor
    const prevUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const updateFromClientX = (clientX: number): void => {
      const rect = row.getBoundingClientRect()
      const usableWidth = rect.width - 1 // 减去 1px 可视 sash，与 flex-basis 0 + grow 分配口径一致
      if (usableWidth <= 0) return
      // 点 sash 热区某点 x 对应的 A 栏目标宽 = clientX - rect.left（扣除 sash 左缘 0.5px 偏差可忽略）。
      // 先用像素层夹紧到 [min, usableWidth - min] 再折回份额，保证 826 宽下精确停在 380，不随浮点除法误差偏移。
      const aWidthPx = Math.min(usableWidth - Math.min(SPLIT_PANE_MIN_WIDTH, usableWidth / 2), Math.max(Math.min(SPLIT_PANE_MIN_WIDTH, usableWidth / 2), clientX - rect.left))
      const nextRatio = clampSplitRatio(aWidthPx / usableWidth, usableWidth, SPLIT_PANE_MIN_WIDTH)
      splitRatioRef.current = nextRatio
      setSplitRatio(nextRatio)
    }
    const onMove = (ev: PointerEvent): void => {
      ev.preventDefault()
      updateFromClientX(ev.clientX)
    }
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onUp, true)
      try { if (pointerId !== undefined) handle.releasePointerCapture(pointerId) } catch { /* 已释放时忽略 */ }
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevUserSelect
    }
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onUp, true)
  }, [])

  /** 判断 tab 路径是否不在项目文件树内（合成 diff / 外部只读预览 / 未命名内存 tab）。 */
  const isNonTreePath = (path: string): boolean => isNonTreeEditorPath(path)

  /** tab 右键「在资源管理器中显示」：展开资源管理器与父级目录，激活该 tab 并滚动定位到树中该行。 */
  const revealTabInExplorer = useCallback((groupId: EditorGroupId, path: string) => {
    setTabMenu(null)
    if (isNonTreePath(path)) return
    onToggleExplorerCollapsed(true)
    setShowComparisons(false)
    // 与既有 activePath 自动展开同一规则：资源管理器以项目根为 '/'，展开所有父级目录（ExplorerPane 对未缓存目录自动 loadDir）
    const parts = path.split('/').filter(Boolean)
    const parents: string[] = []
    for (let i = 1; i < parts.length; i++) {
      parents.push('/' + parts.slice(0, i).join('/'))
    }
    setExpandedDirs(prev => {
      const missing = parents.filter(p => !prev.includes(p))
      return missing.length > 0 ? [...prev, ...missing] : prev
    })
    // 选中态由 ExplorerPane 的 activeFilePath 驱动；当该 tab 已是 activeFilePath 时 ExplorerPane 的
    // activeFilePath effect 不会重跑，故额外兜底把树中该行 scrollIntoView（目录异步加载期间短轮询重试）。
    activateGroupTab(groupId, path)
    let attempts = 0
    const tryScroll = (): void => {
      const escapedPath = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(path)
        : path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      const row = document.querySelector(`[data-explorer-right-pane] [data-tree-path="${escapedPath}"]`)
      if (row !== null) {
        row.scrollIntoView?.({ block: 'nearest' })
        return
      }
      attempts += 1
      if (attempts < 20) window.setTimeout(tryScroll, 50)
    }
    window.setTimeout(tryScroll, 0)
  }, [onToggleExplorerCollapsed, activateGroupTab])

  const isPlainCodeTab = activeTab !== null && activeTab.diff === undefined && activeTab.kind === undefined && !isExternalPreviewPath(activeTab.path)
  // Monaco `modelScope` 必须是磁盘绝对根路径（model-uri.ts 拼 file:// URI 用）；有根保持原 `projectKey(projectRoot)` 不变，无根传空串回落 inmemory://。
  const modelScopeRoot = projectRoot === null ? '' : projectKey(projectRoot)
  const modelScopeKey = modelScopeRoot

  // 跨文件引用订阅（`cross-file-references.ts`）：光标处 word 去抖稳定后才查 worker；
  // 竞态防护：单调递增 `crossSeq` + `cancelled` 双保险，且结果只在 `word === symbolInfo.word` 且 `activePath` 匹配时采用（绝不用旧请求覆盖新光标结果）。
  useEffect(() => {
    const word = isPlainCodeTab ? symbolInfo?.word ?? null : null
    if (activePath === null || word === null || !refExpanded) {
      if (activePath === null || word === null) setCrossRefs(null)
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const monaco = await import('monaco-editor')
          const expectedUriPrefix = modelScopeKey + '/'
          const model = monaco.editor.getModels().find(m => {
            if (m.isDisposed()) return false
            const fsPath = m.uri.scheme === 'file' ? m.uri.path : ''
            return uriToWorkspacePath(m.uri.toString(), modelScopeKey) === activePath
              || (fsPath.startsWith('/') && referenceItemWorkspacePath(m.uri.toString(), modelScopeKey) === activePath)
          })
          if (model === undefined) return
          // 行号定位：以面包屑同源 position 找不到时回落首行 1 列找词位置（光标去抖期间 pos 已变时用 model.findMatches 定位当前词）。
          const pos = { lineNumber: cursorPos.line, column: cursorPos.column }
          const wordAtPos = model.getWordAtPosition(pos)?.word
          const anchor = wordAtPos === word
            ? pos
            : (() => {
                const matches = model.findMatches(word, false, false, true, '`~!@#$%^&*()-=+[{]}\\|;:\'",.<>/?', false, 1)
                const first = matches[0]
                return first !== undefined ? { lineNumber: first.range.startLineNumber, column: first.range.startColumn } : pos
              })()
          const mod = await import('./cross-file-references.ts')
          const res = await mod.readCrossFileReferencesOrFallback(model, anchor)
          if (cancelled) return
          setCrossRefs({ activePath, word, result: res })
        } catch {
          // worker / 动态 import 异常：crossRefs 保持 null，UI 回落单文件 occurrences（kind unknown），不伪造跨文件数据。
        }
      })()
    }, 180)
    return () => { cancelled = true; clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePath, symbolInfo?.word, isPlainCodeTab, refExpanded, modelScopeKey])

  // 参考手风琴展示模型（常驻右列底部：无引用时 `symbolName=''`，`groups=[]` 仍渲染 28px 折叠条）。
  // Pin（显式锁定）期间：`pinnedReference` 属于当前 activePath 时只读快照，不随光标 `crossRefs` / `symbolInfo` 变化。
  const liveRefGroups: ReferenceGroupWithPath[] = useMemo(() => {
    if (pinnedReference !== null && pinnedReference.activePath === activePath) return pinnedReference.groups
    if (crossRefs !== null && crossRefs.activePath === activePath && crossRefs.word === (symbolInfo?.word ?? null) && crossRefs.result.groups.length > 0) {
      return crossRefs.result.groups.map(g => ({
        ...g,
        path: referenceItemWorkspacePath(g.uri, modelScopeKey),
      }))
    }
    if (activePath !== null && symbolInfo !== null && symbolInfo.word !== null && symbolInfo.occurrences.length > 0) {
      return [{
        uri: activePath,
        path: activePath,
        languageId: activeTab?.language ?? 'typescript',
        isCurrentFile: true,
        items: symbolInfo.occurrences.map(o => ({ ...o, kind: 'unknown' as const })),
      }]
    }
    return []
  }, [pinnedReference, activePath, crossRefs, symbolInfo, modelScopeKey, activeTab?.language])

  const refPanelPinned = pinnedReference !== null && pinnedReference.activePath === activePath
  const refSymbolName = refPanelPinned ? pinnedReference.symbolName : (symbolInfo?.word ?? '')
  const refTotalCount = useMemo(() => liveRefGroups.reduce((sum, g) => sum + g.items.length, 0), [liveRefGroups])
  // 定义预览：只有显式打开（`ctxPanelOpen=true`）且已有上下文快照（单击引用或 F6 当前光标上下文）时才渲染。
  const showContextWindow = ctxPanelOpen && previewContext !== null && !terminalOpen

  // 光标位置（行/列）或高亮词变化时清除上一个/下一个手动序号，回到光标当前所在命中。
  useEffect(() => { setHighlightStepIndex(null) }, [activePath, cursorPos.line, cursorPos.column, symbolInfo?.word])

  const highlightHud = deriveWordHighlightHudView({
    enabled: wordHighlightEnabled,
    isPlainCodeTab,
    word: symbolInfo?.word ?? null,
    occurrences: symbolInfo?.occurrences ?? [],
    cursorLine: cursorPos.line,
    cursorColumn: cursorPos.column,
    overrideIndex: highlightStepIndex,
  })

  /** F8 HUD 上一个 / 下一个：循环步进序号并真实跳到对应整词命中（列位置对齐该词起始列）。 */
  const stepWordHighlight = useCallback((delta: -1 | 1) => {
    if (highlightHud === null) return
    const nextIdx = stepWordHighlightIndex(highlightHud.currentIndex, highlightHud.total, delta)
    const target = highlightHud.occurrences[nextIdx - 1]
    if (target === undefined) return
    setHighlightStepIndex(nextIdx)
    const monaco = getCorumMonacoInstance()
    if (monaco?.revealWordOccurrence !== undefined) {
      monaco.revealWordOccurrence(target.line, target.column)
    } else {
      monaco?.revealLine?.(target.line)
    }
  }, [highlightHud])

  /** F8 HUD 关闭（x）：关闭词高亮（若仍开启）并收起 HUD。 */
  const closeWordHighlight = useCallback(() => {
    if (wordHighlightEnabled) getCorumMonacoInstance()?.trigger('keyboard', 'corum.toggle-word-highlight')
    setWordHighlightEnabled(false)
    setHighlightStepIndex(null)
  }, [wordHighlightEnabled])

  /** 切换参考 Pin（显式锁定当前展示的引用分组快照；解除后回到跟随光标）。 */
  const togglePinReference = useCallback((): void => {
    if (pinnedReference !== null) {
      setPinnedReference(null)
      return
    }
    if (activePath === null || refSymbolName === '') return
    const snapshot = pinReferenceBrowser({ pinned: false, activePath, symbolName: refSymbolName, groups: liveRefGroups, totalCount: refTotalCount, fileCount: liveRefGroups.length })
    if (snapshot !== null) setPinnedReference(snapshot)
  }, [pinnedReference, activePath, refSymbolName, liveRefGroups, refTotalCount])

  /** 把 `file://` URI 或绝对路径换算成 `openFile` 用的工作区相对路径（工作区外 URI 转成去 scheme 的路径）。 */
  const resolvePreviewFsPath = useCallback((uriOrPath: string): string => {
    const rel = uriToWorkspacePath(uriOrPath, modelScopeKey)
    if (rel !== null) return rel
    if (uriOrPath.startsWith('file://')) {
      return decodeURIComponent(uriOrPath.slice('file://'.length)).replace(/\\/g, '/')
    }
    return referenceItemWorkspacePath(uriOrPath, modelScopeKey)
  }, [modelScopeKey])

  /** 由文本 + 行号生成「定义预览」快照（保留目标 path/symbol/line/col，body 取前后各 6 行）。 */
  const makePreviewSnapshot = useCallback((input: {
    path: string
    content: string
    focusLine: number
    column: number
    symbolName: string
    languageId?: string | undefined
    pinned?: boolean | undefined
  }) => {
    const slice = sliceContextAroundLine(input.content, input.focusLine)
    return {
      path: input.path,
      symbolName: input.symbolName,
      focusLine: Math.max(1, input.focusLine),
      column: Math.max(1, input.column),
      startLine: slice.startLine,
      endLine: slice.endLine,
      bodyLines: slice.bodyLines,
      languageId: input.languageId || languageFromPath(input.path, 'plaintext'),
      pinned: input.pinned ?? false,
    }
  }, [])

  /** F6 打开预览时若无既有快照，用当前光标位置前后 6 行生成初始预览（不自动随光标移动刷新）。 */
  useEffect(() => {
    if (!ctxPanelOpen || previewContext !== null || activePath === null || !isPlainCodeTab) return
    const openTab = activeGroup.tabs.find(t => t.path === activePath)
    if (openTab === undefined) return
    setPreviewContext(makePreviewSnapshot({
      path: activePath,
      content: openTab.content,
      focusLine: cursorPos.line,
      column: cursorPos.column,
      symbolName: symbolInfo?.word ?? symbolInfo?.symbol?.name ?? '',
      languageId: openTab.language,
    }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctxPanelOpen, previewContext, activePath, isPlainCodeTab])

  /**
   * 单击参考 loc 行：取目标文件前后各 6 行打开底部「定义预览」，并与终端互斥（`setTerminalOpen(false)`）。
   * **绝不移动主编辑器光标、不 `openFile`、不抢焦点**（不调 `revealWordOccurrence` / `revealLine`）。
   * 同文件优先用内存 tab 内容（未保存改动一致）；跨文件用 `readFile` 读磁盘，竞态用 `previewSeqRef` 防旧请求覆盖新点击。
   */
  const previewReferenceItem = useCallback((target: ReferenceTargetLocation): void => {
    const seq = ++previewSeqRef.current
    const path = resolvePreviewFsPath(target.uri || target.path)
    const symbolName = symbolInfo?.word ?? refSymbolName
    const applyContent = (content: string, languageId?: string): void => {
      if (seq !== previewSeqRef.current) return
      setPreviewContext(makePreviewSnapshot({ path, content, focusLine: target.line, column: target.column, symbolName, languageId }))
      setCtxPanelOpen(true)
      setTerminalOpen(false)
    }
    const openTab = groupA.tabs.find(t => t.path === path) ?? groupB.tabs.find(t => t.path === path)
    if (openTab !== undefined) {
      applyContent(openTab.content, openTab.language)
      return
    }
    void readFile(path).then(result => {
      if (seq !== previewSeqRef.current) return
      if (result.ok && result.value !== undefined) {
        applyContent(result.value.content, result.value.language)
      } else {
        showError(`无法读取引用所在文件：${result.error?.message ?? path}`)
      }
    }).catch(error => {
      if (seq === previewSeqRef.current) showError(String(error))
    })
  }, [resolvePreviewFsPath, symbolInfo?.word, refSymbolName, groupA.tabs, groupB.tabs, makePreviewSnapshot, readFile, showError])

  /**
   * 双击参考 loc 行：在主编辑器 `openFile` 打开并 `revealWordOccurrence(line, column)` 跳行（真实列号，不是列 1），
   * 保持参考手风琴展开（不调 `setRefExpanded(false)`），也不动预览 Pin 状态。
   */
  const jumpReferenceItem = useCallback((target: ReferenceTargetLocation): void => {
    const path = resolvePreviewFsPath(target.uri || target.path)
    void openFile(path, { pin: true }).then(() => {
      requestAnimationFrame(() => {
        const monaco = getCorumMonacoInstance()
        if (monaco?.revealWordOccurrence !== undefined) {
          monaco.revealWordOccurrence(target.line, target.column)
        } else {
          monaco?.revealLine?.(target.line)
        }
      })
    })
  }, [resolvePreviewFsPath, openFile])

  /** 定义预览「引用到上下文」：把当前预览的上下文行（来源文件 + 行号区间）经统一入口 `addSelectionToConversation` 送入会话。 */
  const referencePreviewToConversation = useCallback((): void => {
    if (previewContext === null || projectRoot === null) return
    const normalized = previewContext.path.replace(/\\/g, '/')
    const absolute = workspaceRelativePath(projectRoot, normalized) !== null
      ? normalized
      : `${projectRoot.replace(/\\/g, '/').replace(/\/+$/, '')}/${normalized.replace(/^\/+/, '')}`
    void addSelectionToConversation(absolute, {
      startLine: previewContext.startLine,
      endLine: previewContext.endLine,
      text: previewContext.bodyLines.join('\n'),
    }).then(result => {
      if (!result.ok) showError(result.error ?? '无法添加预览引用')
    }).catch(error => showError(String(error)))
  }, [previewContext, projectRoot, addSelectionToConversation, showError])

  /** 定义预览 Pin：锁定当前预览内容不随下一次单击变化（快照已在 state 中，Pin 仅控制切文件保留语义）。 */
  const togglePinPreview = useCallback((): void => {
    setPreviewContext(prev => (prev === null ? prev : { ...prev, pinned: !prev.pinned }))
  }, [])

  /** diff tab 的增删行统计（由 DiffViewer 同一 `summarizeLineChanges` 数据源同步给面包屑 `f1ez7`）。 */
  const [diffSummaries, setDiffSummaries] = useState<Record<string, { added: number; removed: number }>>({})

  /** 「引用到上下文」：把当前 diff 的变更内容经既有 `addSelectionToConversation` 选区引用通道送入当前会话草稿。 */
  const referenceDiffToConversation = useCallback((modifiedPath: string, payload: { text: string; startLine: number; endLine: number }): void => {
    if (projectRoot === null) return
    const normalized = modifiedPath.replace(/\\/g, '/')
    const absolute = workspaceRelativePath(projectRoot, normalized) !== null
      ? normalized
      : `${projectRoot.replace(/\\/g, '/').replace(/\/+$/, '')}/${normalized.replace(/^\/+/, '')}`
    void addSelectionToConversation(absolute, { startLine: payload.startLine, endLine: payload.endLine, text: payload.text })
      .then(result => { if (!result.ok) showError(result.error ?? '无法添加 diff 引用') })
      .catch(error => showError(String(error)))
  }, [projectRoot, addSelectionToConversation, showError])

  /** 单栏/分栏下某一组（A 或 B）的面包屑 + F8 HUD + 编辑区（普通代码/diff/预览）。 */
  const renderGroupSurface = (groupId: EditorGroupId): React.ReactElement => {
    const g = groupId === 'B' ? groupB : groupA
    const tab = g.tabs.find(t => t.path === g.activePath) ?? null
    const file = tab === null ? null : { path: tab.path, value: tab.content, language: tab.language }
    const isFocused = effectiveFocusGroup === groupId
    const groupHighlightHud = isFocused && tab !== null && tab.diff === undefined && tab.kind === undefined && !isExternalPreviewPath(tab.path) ? highlightHud : null
    const tabDiffSummary = tab?.diff !== undefined ? diffSummaries[tab.path] : undefined
    // 冲突横幅只在「dirty + externalChanged + 非 diff + 非预览 tab」出现；焦点组门控与 S19 `groupHighlightHud` 一致（分栏非聚焦栏不重复弹）。
    const externalConflictTab = isFocused && tab !== null && tab.diff === undefined && tab.preview !== true && !isExternalPreviewPath(tab.path) && tab.externalChanged && tab.content !== tab.savedContent
      ? tab
      : null
    // 稿面 `eWP61`「磁盘 +6 行」：行数差需「本地保存基线 savedContent vs 磁盘当前内容」逐文件差值，现有 RPC 均无此数据
    // （gitCore/listChanges 的 added/deleted 是工作区相对 HEAD 的 numstat，不是磁盘相对本地基线的行数差）⇒ 诚实显示「磁盘已更改」。
    const externalChangeLabel = externalConflictTab !== null ? '磁盘已更改' : null
    // `MYnDM` 只读大文件横幅：本轮「只读打开 + 前 20,000 行」尚未实现（待 host 读前 N 行能力，见待裁决），
    // 挂载判据务实取 `tab.error` 含 `file too large`（host `MAX_TEXT_PREVIEW_BYTES` 实际 8MB 拒开后的 error）。
    // 与外部冲突横幅互斥：只读大文件本身未打开（content === savedContent 且无 dirty），显式互斥双保险。
    // 文件大小：当前 host `read` / `list` 均不返回文件大小，真实大小拿不到 ⇒ 标题只显示「以只读方式打开」、面包屑只显示「只读」（绝不拿门禁 >8MB 冒充文件大小）。
    const isReadonlyLargeFile = isFocused
      && tab !== null
      && tab.diff === undefined
      && !isExternalPreviewPath(tab.path)
      && isFileTooLargeError(tab.error)
      && externalConflictTab === null
    const readonlyLabel = isReadonlyLargeFile ? readonlyBreadcrumbLabel() : null
    // S22 AI 修改审查：仅当前聚焦的文件 tab（即 `reviewTargetTab`）且该文件有审查态 + 有可渲染块时展示。
    const groupReviewZoneHunks = isFocused && reviewTargetTab !== null && tab !== null && tab.path === reviewTargetTab.path
      ? reviewZoneHunks
      : []
    const showReviewBanner = isFocused
      && reviewBannerVisible
      && reviewTargetTab !== null
      && tab !== null
      && tab.path === reviewTargetTab.path
      && reviewPendingHunks.length > 0
    // 双横幅并存：外部冲突横幅置顶 + 禁用一键拒绝（含逐块拒绝）；S22 横幅排在其下方。
    const reviewRejectDisabled = reviewConflictBannerActive
    // S22 拒绝可撤销：仅当前聚焦组 + 被拒文件仍是当前审查目标文件时显示撤销条。
    const undoEntry = isFocused && reviewUndo !== null && reviewTargetTab !== null && tab !== null && tab.path === reviewTargetTab.path && tab.path === reviewUndo.path
      ? reviewUndo
      : null
    return (
      <>
        {tab !== null && (
          <EditorBreadcrumb
            projectRoot={projectRoot ?? ''}
            activePath={tab.path}
            activeTitle={tab.title}
            symbol={isFocused && tab.diff === undefined ? (symbolInfo?.symbol ?? null) : null}
            refCount={isFocused && tab.diff === undefined ? (symbolInfo?.refCount ?? null) : null}
            diffCountLabel={tab.diff !== undefined ? (tabDiffSummary !== undefined ? formatDiffBreadcrumbCount(tabDiffSummary) : null) : null}
            externalChangeLabel={externalChangeLabel}
            onExternalChangeClick={externalConflictTab !== null ? () => { setFocusedGroup(groupId); reopenExternalBanner(groupId, externalConflictTab.path) } : undefined}
            readonlyLabel={readonlyLabel}
            onReadonlyClick={isReadonlyLargeFile ? () => { setFocusedGroup(groupId); reopenReadonlyBanner(groupId, tab.path) } : undefined}
            findCountLabel={findCountLabel}
            navHistory={navHistory}
            onJumpNavHistory={jumpNavHistory}
            onToggleReferences={() => {
              setFocusedGroup(groupId)
              toggleReferenceBrowser()
            }}
          />
        )}
        {/* `a57If` 外部改动冲突横幅：文件 tab 条 → 面包屑 → banner → 编辑区（文档流内嵌 `yySHe`/`hJVuh`，将编辑区下推）。 */}
        {externalConflictTab !== null && externalConflictTab.externalBannerDismissed !== true && (
          <EditorInlineBanner
            bannerId="external-conflict"
            ariaLabel="外部改动冲突"
            icon={TriangleAlert}
            iconTone="warn"
            title="文件已在磁盘上被改动"
            description="磁盘上的文件已被外部修改，你在编辑器中的未保存改动与之冲突。你可以保存覆盖磁盘，或载入磁盘版本。"
            actionLabel="载入磁盘版本"
            onAction={() => requestLoadDiskVersion(externalConflictTab)}
            onClose={() => dismissExternalBanner(groupId, externalConflictTab.path)}
            closeAriaLabel="关闭外部改动提示"
          />
        )}
        {/* S22 `iU2qU`「banner · Agent 修改审查」：文档流内嵌（冲突横幅置顶，本横幅在它下方）；
            规格 h40 · `$accent-tint` · bottom 1px `$brand-border-30` · pad[0,12] · gap 8。 */}
        {showReviewBanner && (
          <div className={css.reviewBanner} role="region" aria-label="Agent 修改审查" data-review-banner="">
            <Sparkles size={13} strokeWidth={1.8} className={css.reviewBannerIcon} data-review-banner-icon="" />
            <span className={css.reviewBannerTitle} data-review-banner-title="">Agent 已修改 {tab?.title ?? ''}</span>
            <span className={css.reviewBannerCount} data-review-banner-count="">
              {formatReviewBannerCount(reviewSummary.pending, reviewSummary.added, reviewSummary.removed)}
            </span>
            <span className={css.reviewBannerSpacer} />
            <button
              type="button"
              className={css.reviewBannerReject}
              data-review-banner-reject=""
              disabled={reviewRejectDisabled}
              title={reviewRejectDisabled ? '外部改动冲突未解决，暂不能一键拒绝' : undefined}
              onClick={rejectAllReview}
            >
              拒绝全部
            </button>
            <button
              type="button"
              className={css.reviewBannerAccept}
              data-review-banner-accept=""
              onClick={acceptAllReview}
            >
              接受全部
            </button>
          </div>
        )}
        {/* S22 拒绝可撤销：撤销提示条（文档流内嵌，与审查横幅同位置家族；仅最近一次拒绝可撤销）。
            规格：h36 · `$glass-2` 底 · bottom 1px `$glass-border` · pad[0,12] · gap 8 · r0。 */}
        {undoEntry !== null && (
          <div className={css.reviewUndoBar} role="region" aria-label="拒绝可撤销" data-review-undo-bar="">
            <Undo2 size={13} strokeWidth={1.8} className={css.reviewUndoIcon} data-review-undo-icon="" />
            <span className={css.reviewUndoLabel} data-review-undo-label="">
              已拒绝 {undoEntry.hunkIds.length} 处改动
            </span>
            <span className={css.reviewUndoSpacer} />
            <button
              type="button"
              className={css.reviewUndoBtn}
              data-review-undo-action=""
              disabled={reviewUndoBusy}
              onClick={requestUndoRejectReview}
            >
              撤销拒绝
            </button>
            <button
              type="button"
              className={css.reviewUndoDismiss}
              data-review-undo-dismiss=""
              aria-label="关闭撤销提示"
              title="关闭撤销提示"
              onClick={dismissUndoRejectReview}
            >
              <X size={12} strokeWidth={1.8} />
            </button>
          </div>
        )}
        {/* `MYnDM` 只读大文件横幅：同位置复用 `EditorInlineBanner`，icon lock + iconTone accent；「在系统中打开」接既有 `revealInFinder`（corumFs/reveal）。 */}
        {isReadonlyLargeFile && tab !== null && tab.readonlyBannerDismissed !== true && (
          <EditorInlineBanner
            bannerId="readonly-large-file"
            ariaLabel="只读大文件"
            icon={Lock}
            iconTone="accent"
            title={readonlyLargeFileBannerTitle()}
            description={READONLY_LARGE_FILE_DESCRIPTION}
            actionLabel="在系统中打开"
            onAction={() => { setFocusedGroup(groupId); revealInFinder(tab.path) }}
            onClose={() => dismissReadonlyBanner(groupId, tab.path)}
            closeAriaLabel="关闭只读提示"
          />
        )}
        {/* S19 `h2WChW` F8 高亮导航 HUD：面包屑之后、代码区之前的文档流内嵌横幅（原则 `hJVuh`，将编辑区下推，不悬浮遮挡首行）。 */}
        {groupHighlightHud !== null && (
          <div className={css.f8Hud} data-f8-highlight-hud="" role="region" aria-label="F8 高亮导航">
            <Highlighter size={13} strokeWidth={1.8} className={css.f8HudIcon} data-f8-hud-icon="highlighter" />
            <span className={css.f8HudLabel} data-f8-hud-label="">F8 高亮 · {groupHighlightHud.word}</span>
            <div className={css.f8HudSpacer} />
            <span className={css.f8HudCount} data-f8-hud-count="">{groupHighlightHud.currentIndex} / {groupHighlightHud.total}</span>
            <button type="button" className={`${css.f8HudBtn} ${css.f8HudBtnPrev}`} aria-label="高亮上一个" title="高亮上一个" onClick={() => stepWordHighlight(-1)}>
              <ArrowUp size={11} strokeWidth={1.8} />
            </button>
            <button type="button" className={`${css.f8HudBtn} ${css.f8HudBtnNext}`} aria-label="高亮下一个" title="高亮下一个（F3）" onClick={() => stepWordHighlight(1)}>
              <ArrowDown size={11} strokeWidth={1.8} />
            </button>
            <button type="button" className={css.f8HudClose} aria-label="关闭高亮" title="关闭高亮（F8）" onClick={closeWordHighlight}>
              <X size={12} strokeWidth={1.8} />
            </button>
          </div>
        )}
        {/* S5 `C7DXv` 自建查找替换横幅（`gMeNc` 计数同源）：面包屑之后、代码区之前的文档流内嵌横幅（原则 `hJVuh`，将编辑区下推，不悬浮遮挡首行）。 */}
        {findBannerEligible && findBannerOpen && activeFindSession !== null && (
          <FindReplaceBanner
            session={activeFindSession}
            onClose={closeFindBanner}
          />
        )}
        {tab?.kind === 'markdown' && (
          <div className={css.previewToolbar} role="group" aria-label="Markdown 显示方式">
            <div className={css.mdToolbarLeft}>
              <BookOpen size={13} strokeWidth={1.8} className={css.mdToolbarBookIcon} data-md-toolbar-icon="book-open" />
              <span className={css.mdToolbarFileName}>{tab.title}</span>
              <span className={css.mdToolbarStatus} data-md-toolbar-status="">{tab.viewMode === 'preview' ? '预览' : tab.viewMode === 'split' ? '分栏' : '源码'}</span>
            </div>
            {/* S23「分栏」第三键保留在 seg 外框之外（裁决 3：行为本轮不动；稿面 `YUpaK` 只放源码/预览两段）。 */}
            <button
              type="button"
              className={css.mdSplitBtn}
              aria-label="Markdown 分栏预览"
              aria-pressed={tab.viewMode === 'split'}
              onClick={() => {
                setFocusedGroup(groupId)
                const setter = groupId === 'B' ? setGroupB : setGroupA
                setter(prev => ({ ...prev, tabs: prev.tabs.map(item => item.path === tab.path ? { ...item, viewMode: 'split' } : item) }))
              }}
            >分栏</button>
            <div className={css.mdViewSeg} data-md-view-seg="">
              {(['source', 'preview'] as const).map(mode => {
                const active = (tab.viewMode ?? 'source') === mode
                const Icon = mode === 'source' ? Code : Eye
                return (
                  <button
                    key={mode}
                    type="button"
                    className={`${css.mdSegBtn}${active ? ` ${css.mdSegBtnActive}` : ''}`}
                    aria-label={`Markdown ${mode === 'source' ? '源码' : '预览'}`}
                    aria-pressed={active}
                    onClick={() => {
                      setFocusedGroup(groupId)
                      setMarkdownViewMode(groupId, mode)
                    }}
                  >
                    <Icon size={11} strokeWidth={1.8} className={css.mdSegIcon} />
                    <span>{mode === 'source' ? '源码' : '预览'}</span>
                  </button>
                )
              })}
            </div>
            <span className={css.mdShortcutHint} data-md-shortcut-hint="">⌘⇧V</span>
          </div>
        )}
        <div className={css.code}>
          {tab?.diff !== undefined
            ? (
              <>
                {tab.diffNote !== undefined && (
                  <div className={css.diffNote} role="status">{tab.diffNote}</div>
                )}
                <DiffViewer
                  key={tab.path}
                  original={tab.diff.original}
                  modified={tab.diff.modified}
                  originalContent={tab.diff.originalContent}
                  modifiedContent={tab.diff.modifiedContent}
                  language={tab.language}
                  readFile={readFile}
                  dark={dark}
                  sideBySide={diffSideBySide}
                  onSideBySideChange={setDiffSideBySide}
                  onReferenceToContext={payload => referenceDiffToConversation(tab.diff!.modified, payload)}
                  onReferenceFeedback={message => showError(message)}
                  onSummaryChange={summary => {
                    setDiffSummaries(prev => {
                      if (summary === null) {
                        if (!(tab.path in prev)) return prev
                        const next = { ...prev }
                        delete next[tab.path]
                        return next
                      }
                      const old = prev[tab.path]
                      if (old !== undefined && old.added === summary.added && old.removed === summary.removed) return prev
                      return { ...prev, [tab.path]: summary }
                    })
                  }}
                />
              </>
            )
            : tab !== null && tab.kind === 'image'
            ? (
              <ImagePreview
                key={`${tab.path}:${tab.previewRevision ?? 0}`}
                path={tab.path}
                title={tab.title}
                readBinary={readBinary}
                onSummaryChange={summary => {
                  setPreviewSummaries(prev => {
                    if (summary === null) {
                      if (!(tab.path in prev)) return prev
                      const next = { ...prev }
                      delete next[tab.path]
                      return next
                    }
                    const old = prev[tab.path]
                    if (old !== undefined
                      && old.width === summary.width && old.height === summary.height
                      && old.sizeBytes === summary.sizeBytes && old.zoomPercent === summary.zoomPercent
                      && old.format === summary.format) return prev
                    return { ...prev, [tab.path]: summary }
                  })
                }}
              />
            )
            : tab !== null && tab.kind === 'video'
            ? <VideoPreview key={`${tab.path}:${tab.previewRevision ?? 0}`} path={tab.path} title={tab.title} />
            : tab !== null && tab.kind === 'markdown' && file !== null
            ? (
              <div className={css.markdownLayout} data-markdown-mode={tab.viewMode ?? 'preview'}>
                {(tab.viewMode === 'source' || tab.viewMode === 'split') && (
                  <div className={css.markdownSource}>
                    <MonacoEditor
                      file={file}
                      modelScope={modelScopeRoot}
                      onAddSelection={isExternalPreviewPath(file.path) ? undefined : makeAddSelectedCode(groupId, tab)}
                      dark={dark}
                      editable={!isExternalPreviewPath(file.path)}
                      onContentChange={(v) => onContentChangeFor(groupId, v)}
                      onCursorChange={(pos) => { if (isFocused) setCursorPos(pos) }}
                      onLineEndingChange={(eol) => { if (isFocused) setLineEnding(eol) }}
                      {...(isFocused ? { onDiagnosticsCount: setDiagnosticsCount } : {})}
                      onFindSessionChange={session => handleFindSessionChange(groupId, session)}
                      disposePaths={disposePaths}
                      registerBridge={isFocused}
                      onEditorInstance={(inst) => {
                        setMdSyncEditors(prev => (prev[groupId] === inst ? prev : { ...prev, [groupId]: inst }))
                      }}
                    />
                  </div>
                )}
                {tab.viewMode === 'split' && <div className={css.markdownSash} role="separator" aria-orientation="vertical" data-markdown-sash="" />}
                {tab.viewMode !== 'source' && (
                  <div className={css.markdownRendered}>
                    <MarkdownPreview
                      key={tab.path}
                      text={tab.content}
                      path={tab.path}
                      workspaceRoot={projectRoot}
                      readBinary={readBinary}
                      variant={tab.viewMode === 'split' ? 'split' : 'page'}
                      syncSourceEditor={tab.viewMode === 'split' ? mdSyncEditors[groupId] : null}
                      onOpenFile={relPath => openFileInGroup(groupId, relPath, { pin: true })}
                      onRevealLine={(line) => {
                        // 等目标 tab 的 Monaco 挂载并注册桥后再跳行（最多重试 15 次，约 1.5s）
                        let attempts = 0
                        const tryReveal = (): void => {
                          const monaco = getCorumMonacoInstance()
                          if (monaco?.revealLine !== undefined) { monaco.revealLine(line); return }
                          attempts++
                          if (attempts < 15) window.setTimeout(tryReveal, 100)
                        }
                        window.setTimeout(tryReveal, 80)
                      }}
                    />
                  </div>
                )}
              </div>
            )
            : tab !== null && tab.viewMode === 'preview' && tab.kind === 'svg'
            ? <SvgPreview key={tab.path} text={tab.content} title={tab.title} />
            : file !== null
            ? (
              <MonacoEditor
                file={file}
                modelScope={modelScopeRoot}
                onAddSelection={isExternalPreviewPath(file.path) ? undefined : makeAddSelectedCode(groupId, tab)}
                dark={dark}
                className="corum-code-editor"
                editable={!isExternalPreviewPath(file.path)}
                onContentChange={(v) => onContentChangeFor(groupId, v)}
                onCursorChange={(pos) => { if (isFocused) setCursorPos(pos) }}
                onLineEndingChange={(eol) => { if (isFocused) setLineEnding(eol) }}
                {...(isFocused ? {
                  onSymbolInfo: setSymbolInfo,
                  onDiagnosticsCount: setDiagnosticsCount,
                  onWordHighlightEnabledChange: (enabled: boolean) => { setWordHighlightEnabled(enabled); if (!enabled) setHighlightStepIndex(null) },
                  onWordHighlightStep: highlightHud !== null ? stepWordHighlight : undefined,
                } : {})}
                onFindSessionChange={session => handleFindSessionChange(groupId, session)}
                disposePaths={disposePaths}
                registerBridge={isFocused}
                {...(groupReviewZoneHunks.length > 0 ? {
                  reviewHunks: groupReviewZoneHunks,
                  onReviewAccept: acceptReviewHunk,
                  onReviewReject: rejectSingleReview,
                  reviewRejectDisabled,
                } : {})}
              />
            )
            : (
              <EditorEmptyState hasRoot={hasRoot} onOpenFolder={() => { void openFolderByPicker() }} openFolderBusy={openFolderBusy} />
            )}
        </div>
        {tab?.error !== undefined && tab.error !== null && (
          <div className={css.loadError}>加载失败：{tab.error}</div>
        )}
      </>
    )
  }

  const renderTabStrip = (groupId: EditorGroupId): React.ReactElement => {
    const g = groupId === 'B' ? groupB : groupA
    return (
      <EditorTabStrip
        groupId={groupId}
        isFocused={!splitEditor || groupId === effectiveFocusGroup}
        {...(splitEditor ? { splitFlexGrow: groupId === 'A' ? splitRatio : 1 - splitRatio } : {})}
        tabs={g.tabs}
        activePath={g.activePath}
        dragTabPath={dragTabPath}
        onDragTabChange={setDragTabPath}
        onReorderTab={reorderGroupTab}
        onActivateTab={activateGroupTab}
        onPinTab={pinTab}
        onCloseTab={closeTab}
        onContextMenu={(e, gid, p) => {
          setFocusedGroup(gid)
          setTabMenu({ x: e.clientX, y: e.clientY, path: p, groupId: gid })
        }}
        onFocusGroup={setFocusedGroup}
        onToggleExplorerCollapsed={onToggleExplorerCollapsed}
        explorerCollapsed={explorerCollapsed}
        splitEditor={splitEditor}
        activeTab={g.tabs.find(t => t.path === g.activePath) ?? null}
        onToggleSplitEditor={toggleSplitEditor}
        onCreateUntitled={createUntitledIfRoot}
        terminalEnabled={terminalEnabled}
        terminalOpen={terminalOpen}
        onToggleTerminal={toggleTerminalPanel}
      />
    )
  }

  return (
    <div
      className={css.column}
      data-code-editor-column=""
      data-editor-project={projectRoot ?? undefined}
      data-editor-workspace-status={workspaceStatus}
      onDragOverCapture={(e) => {
        // 仅拦截外部文件拖入；tab 内部拖排（无 Files 类型）保持原 tab 拖排逻辑不变。
        if (!hasDraggedFiles(e.dataTransfer)) return
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = 'copy'
      }}
      onDropCapture={(e) => {
        if (!hasDraggedFiles(e.dataTransfer)) return
        e.preventDefault()
        e.stopPropagation()
        handleExternalFilesDrop(e.dataTransfer)
      }}
    >
      {browserOpen && <BrowserPanel onClose={onBrowserClose} {...(browserUrl === null ? {} : { initialUrl: browserUrl })} />}
      {!browserOpen && (
      <div className={scmOpen
        ? `${css.mainRow} ${css.mainRowScmOpen}${branchOpen ? ` ${css.mainRowBranchOpen}` : ''}${graphOpen ? ` ${css.mainRowGraphOpen}` : ''}${commitDiffHash !== null ? ` ${css.mainRowCommitDiffOpen}` : ''}${blameFile !== null ? ` ${css.mainRowBlameOpen}` : ''}${stashOpen ? ` ${css.mainRowStashOpen}` : ''}${conflictOpen ? ` ${css.mainRowConflictOpen}` : ''}`
        : css.mainRow}>
      {/* S14 行级暂存（`MG9kv` / `YFGmV`）：与 S8 同一套 826 全宽独占覆盖层（`.lineStageView`
          绝对定位盖住 `.mainRow` 整行）。从 S8 文件行进入；返回时回到 S8。
          关闭 S14（`onBack`）⇒ 回 S8；两者都没开时回到原编辑器现场。 */}
      {scmOpen && lineStage !== null && (
        <LineStageView
          file={lineStage.file}
          staged={lineStage.staged}
          diff={lineStageDiff}
          actions={lineStageActions}
          busy={scmBusy}
          onBack={() => { setLineStage(null) }}
        />
      )}
      {/* S8 源代码管理（`w61It` / `F4y62W`）：826 全宽独占视图（`.scmView` 绝对定位盖住 `.mainRow` 整行 =
          编辑器列 + 资源管理器列）⇒ 激活时 545 编辑器列与 280 资源管理器一并被盖住，「已打开的对比」
          （`comparisonSidebar`）自然让位隐藏（它在右侧 explorerPane 内、被本层遮住，且本层优先于它）。
          关掉（`onBack`）后回到原编辑器现场。状态栏（`HcE1P`）是 `.mainRow` 的兄弟节点、仍在底部。
          S14 / S13 打开时本组件不渲染（各自独占这一层）。 */}
      {scmOpen && lineStage === null && (
        <SourceControlView
          projectRoot={projectRoot}
          isRepo={scmData?.isRepo ?? null}
          headExists={scmData?.headExists ?? true}
          branch={scmData?.branch ?? null}
          ahead={scmAheadBehind?.ahead ?? scmData?.ahead ?? 0}
          behind={scmAheadBehind?.behind ?? scmData?.behind ?? 0}
          stagedCount={scmData?.stagedCount ?? 0}
          unstagedCount={scmData?.unstagedCount ?? 0}
          changes={partitionChanges(scmData?.files ?? [])}
          commits={scmData?.commits ?? []}
          commitMessage={scmCommitMessage}
          onCommitMessageChange={setScmCommitMessage}
          actions={scmActions}
          busy={scmBusy}
          conflictCount={conflictData !== null && conflictData.mergeInProgress ? conflictData.files.length : 0}
          onBack={() => { setScmOpen(false); setLineStage(null); setBranchOpen(false); setGraphOpen(false) }}
        />
      )}
      {/* S13 分支管理（`mVjgJ` / `AeuVr`）：与 S8/S14 同一套 826 全宽独占覆盖层（`.branchView`
          绝对定位盖住 `.mainRow` 整行）。从 S8 头部分支 chip 进入；返回时回到 S8。
          **必须与 S8 同时在场**（S8 的渲染条件是 `scmOpen && lineStage === null`，不按 branchOpen
          改条件 ⇒ 既有 S14 回归守卫的源码断言不被破坏）：S13 覆盖层 z-index 22 在 `.scmView`
          （z-index 20）之上，S13 打开时 `.mainRow` 额外挂 `.mainRowBranchOpen` ⇒ CSS
          `.mainRowBranchOpen > .scmView { display: none }` 把 S8 藏掉，S8 的 DOM 状态保留、返回时立刻回来。 */}
      {scmOpen && lineStage === null && branchOpen && (
        <BranchView
          projectRoot={projectRoot}
          overview={branchOverview}
          busy={scmBusy}
          switchError={branchSwitchError}
          switching={branchSwitching}
          actions={branchActions}
          onBack={() => { setBranchOpen(false); setBranchSwitchError(null) }}
        />
      )}
      {/* S12 变更图谱（`Wxgy4` / `Frmwy`）：与 S8/S13/S14 同一套 826 全宽独占覆盖层（`.graphView`
          绝对定位盖住 `.mainRow` 整行）。从 S8 头部「变更图谱」钮 / 最近提交 history 钮 / 快速打开
          命令进入；返回时回到 S8。
          渲染条件保持与 S8 同源（`scmOpen && lineStage === null && graphOpen`，不按 graphOpen 改
          S8 的渲染条件 ⇒ 既有 S14 回归守卫的源码断言不被破坏）；打开时 `.mainRow` 额外挂
          `.mainRowGraphOpen` ⇒ CSS `.mainRowGraphOpen > .scmView { display:none }` 把 S8 藏掉，
          S8 的 DOM 状态保留、返回时立刻回来。 */}
      {scmOpen && lineStage === null && graphOpen && (
        <GraphView
          projectRoot={projectRoot}
          graph={graphData}
          branch={scmData?.branch ?? branchOverview?.current ?? null}
          selectedHash={graphSelectedHash}
          onSelect={setGraphSelectedHash}
          detail={graphDetail}
          detailLoading={graphDetailLoading}
          busy={scmBusy}
          actions={graphActions}
          onOpenCommitDiff={openCommitDiff}
          onBack={closeGraph}
        />
      )}
      {/* S18 提交 Diff（`Pt1ua` / `LUR7X`）：与 S8/S12/S13/S14 同一套 826 全宽独占覆盖层
          （`.commitDiffView` 绝对定位盖住 `.mainRow` 整行）。从 S12 详情面板「查看 diff」/
          文件列表行进入；返回时回到变更图谱。
          渲染条件挂在 S12 打开条件之后（`scmOpen && lineStage === null && graphOpen &&
          commitDiffHash !== null`，不改 S12 的渲染条件 ⇒ 既有 S15 源码断言不被破坏）；
          打开时 `.mainRow` 额外挂 `.mainRowCommitDiffOpen` ⇒ CSS
          `.mainRowCommitDiffOpen > .graphView { display:none }` 把 S12 藏掉，
          S12 的 DOM 状态保留、返回时立刻回来。 */}
      {scmOpen && lineStage === null && graphOpen && commitDiffHash !== null && (
        <CommitDiffView
          hash={commitDiffHash}
          detail={commitDiffDetail}
          files={commitDiffFiles}
          loading={commitDiffLoading}
          focusFile={commitDiffFocus}
          hasPrev={commitDiffHasPrev}
          hasNext={commitDiffHasNext}
          onPrev={() => { commitDiffStep(-1) }}
          onNext={() => { commitDiffStep(1) }}
          onBack={closeCommitDiff}
        />
      )}
      {/* S16 → S18：Blame 提交头打开提交 Diff（用户裁决：hint「点击提交头可查看详情或
          打开 diff」⇒ 打开提交 Diff，不跳变更图谱）。渲染条件挂在 S18（图谱）路由之后、
          Blame 路由之前：`graphOpen` 保持关 ⇒ 不出现 S12；`.mainRowCommitDiffOpen` 挂上
          把 S8 藏掉；返回时 `closeBlameCommitDiff` 还原 `blameFile` 回同一文件的 Blame。 */}
      {scmOpen && lineStage === null && !graphOpen && commitDiffBackToBlame !== null && commitDiffHash !== null && (
        <CommitDiffView
          hash={commitDiffHash}
          detail={commitDiffDetail}
          files={commitDiffFiles}
          loading={commitDiffLoading}
          focusFile={commitDiffFocus}
          hasPrev={commitDiffHasPrev}
          hasNext={commitDiffHasNext}
          onPrev={() => { commitDiffStep(-1) }}
          onNext={() => { commitDiffStep(1) }}
          backLabel="返回 Blame"
          onBack={closeBlameCommitDiff}
        />
      )}
      {/* S16 Blame（`q0n0a` / `aL2YC`）：与 S8/S12/S13/S14/S18 同一套 826 全宽独占覆盖层
          （`.blameView` 绝对定位盖住 `.mainRow` 整行）。从 S8 文件行的 Blame 钮进入；返回时
          回到源代码管理。渲染条件挂在 S8 之后（`scmOpen && lineStage === null && blameFile !== null`，
          不改 S8 的渲染条件 ⇒ 既有 S14 / S15 源码断言不被破坏）；打开时 `.mainRow` 额外挂
          `.mainRowBlameOpen` ⇒ CSS `.mainRowBlameOpen > .scmView { display:none }` 把 S8 藏掉，
          S8 的 DOM 状态保留、返回时立刻回来。 */}
      {scmOpen && lineStage === null && blameFile !== null && (
        <BlameView
          file={blameFile}
          blame={blameData}
          loading={blameLoading}
          onRefresh={refreshBlame}
          onOpenCommitDiff={openBlameCommitDiff}
          onBack={closeBlame}
        />
      )}
      {/* S15 Stash（`eQukx` / `iNlwT`）：与 S8/S12/S13/S14/S16/S18 同一套 826 全宽独占
          覆盖层（`.stashView` 绝对定位盖住 `.mainRow` 整行）。从 S8 头部「更多」菜单的
          Stash 项进入；返回时回到源代码管理。渲染条件挂在 S16 之后
          （`scmOpen && lineStage === null && stashOpen`，不改 S8 的渲染条件 ⇒ 既有
          S14 / S15 / S16 源码断言不被破坏）；打开时 `.mainRow` 额外挂
          `.mainRowStashOpen` ⇒ CSS `.mainRowStashOpen > .scmView { display:none }` 把
          S8 藏掉，S8 的 DOM 状态保留、返回瞬间恢复。 */}
      {scmOpen && lineStage === null && stashOpen && (
        <StashView
          data={stashData}
          loading={scmBusy}
          error={stashError}
          unstagedCount={scmData?.unstagedCount ?? 0}
          busy={scmBusy}
          actions={stashActions}
          onBack={closeStash}
        />
      )}
      {/* S17 合并冲突（`ndlfb` / `V9VXkT`）：与 S8/S12–S16/S18 同一套 826 全宽独占覆盖层
          （`.mConflictView` 绝对定位盖住 `.mainRow` 整行）。自动触发：pull 返回 conflict:true /
          进入源代码管理探测到「合并中 + 有冲突文件」；手动触发：S8 冲突入口行。渲染条件挂在
          S15 之后（`scmOpen && lineStage === null && conflictOpen`，不改 S8 的渲染条件 ⇒ 既有
          S14 / S15 / S16 / S18 源码断言不被破坏）；打开时 `.mainRow` 额外挂
          `.mainRowConflictOpen` ⇒ CSS `.mainRowConflictOpen > .scmView { display:none }` 把
          S8 藏掉（DOM 状态保留）；返回只关本屏，**不动冲突现场**。 */}
      {scmOpen && lineStage === null && conflictOpen && (
        <MergeConflictView
          data={conflictData}
          loading={scmBusy}
          error={conflictError}
          busy={scmBusy}
          actions={conflictActions}
          onBack={closeMergeConflict}
        />
      )}
      <div className={css.editorMain} ref={editorMainRef} data-editor-main="" data-split-editor={splitEditor || undefined}>
        {/* S6 `HwW7a`：双栏时渲染 A 组 tab 条 + 1px sash（`Nu3PI`）+ B 组 tab 条；单栏时只有一条 tab 条。
            两条分栏 sash 共享 `splitRatio`（flexGrow A=ratio / B=1-ratio），视觉保持 1px 宽，热区由 ::after 提供。 */}
        {splitEditor ? (
          <div className={css.tabBarsRow} data-editor-split-tabs="">
            {renderTabStrip('A')}
            <div
              className={css.tabBarSash}
              role="separator"
              aria-orientation="vertical"
              aria-label="调节分栏宽度"
              data-editor-tab-sash=""
              onPointerDown={onSplitSashPointerDown}
            />
            {renderTabStrip('B')}
          </div>
        ) : (
          renderTabStrip('A')
        )}
        {!hasRoot && !splitEditor && (
          /* 未打开文件夹时保留「打开内置浏览器」既有手动入口（原提前 return 骨架上的 Globe 钮）。 */
          <button
            type="button"
            className={`${css.editorAction} ${css.emptyBrowserEntryBtn}`}
            aria-label="打开内置浏览器"
            title="打开内置浏览器"
            data-editor-action="open-builtin-browser"
            onClick={onBrowserOpenRequest}
          >
            <Globe size={15} strokeWidth={1.8} />
          </button>
        )}
        {/* S6 `tyrTp`「menu · tab 右键」：关闭 / 关闭其他 / 关闭右侧 / sep / 在右侧拆分 / 在下方拆分 / sep / 在下方打开终端 / sep / 复制路径 / 在资源管理器中显示 */}
        {tabMenu !== null && typeof document !== 'undefined' && createPortal(
          <div className={css.tabContextMenu} style={{ left: tabMenu.x, top: tabMenu.y }} onMouseDown={(e) => e.stopPropagation()} data-tab-context-menu="">
            <button type="button" className={css.tabMenuItem} onClick={() => { closeTab(tabMenu.groupId, tabMenu.path); setTabMenu(null) }}><span>关闭</span><span className={css.tabMenuShortcut}>⌘W</span></button>
            <button type="button" className={css.tabMenuItem} onClick={() => { closeOtherTabs(tabMenu.groupId, tabMenu.path); setTabMenu(null) }}><span>关闭其他</span><span className={css.tabMenuShortcut}>⌥⌘W</span></button>
            <button type="button" className={css.tabMenuItem} onClick={() => { closeTabsToRight(tabMenu.groupId, tabMenu.path); setTabMenu(null) }}><span>关闭右侧</span></button>
            <div className={css.tabMenuDivider} />
            <button type="button" className={css.tabMenuItem} onClick={() => { splitTabToRight(tabMenu.groupId, tabMenu.path) }}><span>在右侧拆分</span><span className={css.tabMenuShortcut}>⌘\</span></button>
            {/* 「在下方拆分」为纵向分栏，本轮按稿做左右分栏，未做纵向分栏 ⇒ 禁用占位如实说明 */}
            <button type="button" className={css.tabMenuItem} disabled title="下方拆分（纵向分栏）尚未实现"><span>在下方拆分</span><span className={css.tabMenuShortcut}>⇧⌘\</span></button>
            <div className={css.tabMenuDivider} />
            {/* 在下方打开终端（动作表 KU0qA 第三入口）：在编辑器列底部打开终端并聚焦 shell */}
            <button
              type="button"
              className={css.tabMenuItem}
              disabled={!terminalEnabled}
              title={terminalEnabled ? undefined : '当前环境未接入终端服务'}
              onClick={() => { setTabMenu(null); openTerminalPanel() }}
            ><span>在下方打开终端</span><span className={css.tabMenuShortcut}>⌃`</span></button>
            <div className={css.tabMenuDivider} />
            <button type="button" className={css.tabMenuItem} onClick={() => copyTabPathToClipboard(tabMenu.path)}><span>复制路径</span><span className={css.tabMenuShortcut}>⇧⌥⌘C</span></button>
            {/* 稿面 ECw0I：无快捷键，紧跟复制路径（不加分隔线）；合成 diff / 外部预览不在项目树内 ⇒ 如实禁用 */}
            <button
              type="button"
              className={css.tabMenuItem}
              disabled={isNonTreePath(tabMenu.path)}
              title={isNonTreePath(tabMenu.path) ? '该预览文件不在项目文件树内，无法在资源管理器中定位' : undefined}
              onClick={() => revealTabInExplorer(tabMenu.groupId, tabMenu.path)}
            ><span>在资源管理器中显示</span></button>
          </div>,
          document.body,
        )}

        {/* 编辑区：双栏时 `IDlOi`（A 编辑区 + 1px sash `TYIU8` + B 编辑区），各自吃本组 activeTab；宽度份额与 tab 条同源 `splitRatio`。 */}
        {splitEditor ? (
          <div className={css.editorSplitRow} data-editor-split-editors="">
            <div className={css.editorPane} data-editor-group="A" style={{ flexGrow: splitRatio, flexBasis: 0 }} onMouseDownCapture={() => { if (effectiveFocusGroup !== 'A') setFocusedGroup('A') }}>
              {renderGroupSurface('A')}
            </div>
            <div
              className={css.tabBarSash}
              role="separator"
              aria-orientation="vertical"
              aria-label="调节分栏宽度"
              data-editor-split-sash=""
              onPointerDown={onSplitSashPointerDown}
            />
            <div className={css.editorPane} data-editor-group="B" style={{ flexGrow: 1 - splitRatio, flexBasis: 0 }} onMouseDownCapture={() => { if (effectiveFocusGroup !== 'B') setFocusedGroup('B') }}>
              {renderGroupSurface('B')}
            </div>
          </div>
        ) : (
          <div className={css.editorPane} data-editor-group="A">
            {renderGroupSurface('A')}
          </div>
        )}
        {/* d6Vs9F 底部「定义预览」：位于编辑器列 `.editorMain` 内（编辑区之下、状态栏之上），只横贯 545 编辑器列不横贯 826、不压资源管理器；
            默认收起，仅 F6 或单击参考引用行显式唤出，与终端互斥。 */}
        {showContextWindow && previewContext !== null && (
          <ContextWindow
            symbolName={previewContext.symbolName}
            sourcePath={previewContext.path}
            focusLine={previewContext.focusLine}
            startLine={previewContext.startLine}
            bodyLines={previewContext.bodyLines}
            languageId={previewContext.languageId}
            highlightWord={wordHighlightEnabled ? (symbolInfo?.word ?? null) : null}
            pinned={previewContext.pinned}
            onTogglePin={togglePinPreview}
            onReferenceToContext={referencePreviewToConversation}
            onClose={() => setCtxPanelOpen(false)}
          />
        )}
        {/* S7 `PPTfv` 底部终端：文档流内嵌在 `.editorMain` 内（编辑区之下、状态栏之上），横贯 A/B 两栏（不压资源管理器），不盖状态栏。 */}
        {terminalOpen && terminal !== undefined && (
          <TerminalPanel
            terminal={terminal}
            cwd={projectRoot ?? undefined}
            height={terminalHeight}
            maximized={terminalMaximized}
            focusSeq={terminalFocusSeq}
            onHeightChange={setTerminalHeight}
            onToggleMaximize={() => setTerminalMaximized(v => !v)}
            onClose={() => setTerminalOpen(false)}
          />
        )}
      </div>

      {/* S20 `odKpg` 子节点顺序：`dAHPu`（编辑器列 545）之后是 `AG1Aa`（搜索 280）；
          稿面 `odKpg` 内无资源管理器节点，且 `dtMlT` 注明「右列 280 仅承载列表型视图（资源管理器 / 项目搜索 / 参考引用）」
          ⇒ 搜索面板打开时占据右列 280 列表位（与代码区左右并排并存），关闭后恢复先前资源管理器显隐状态。 */}
      {projectSearchOpen && searchProject !== undefined && !browserOpen ? (
        <ProjectSearchPanel
          search={searchProject}
          onOpenMatch={openProjectSearchMatch}
          onStepMatch={stepProjectSearchMatch}
          onClose={() => setProjectSearchOpen(false)}
          onTriggerWordHighlight={triggerWordHighlightFromSearch}
          activePath={activePath}
        />
      ) : !explorerCollapsed && !browserOpen && (
        <>
          <div className={css.sash} onMouseDown={onSashMouseDown} data-explorer-sash="" />
          <div className={css.explorerPane} style={{ width: explorerWidth }} data-explorer-right-pane="">
            <div
              ref={explorerTopRef}
              className={css.explorerFull}
              style={explorerDragHeight !== null ? { flex: 'none', height: `${explorerDragHeight}px` } : undefined}
              data-explorer-top=""
            >
            {/* 用户 2026-12-31 裁决 5：源代码管理激活时「对比视图」让位（隐藏）；关掉 S8 后恢复原状。
                `!scmOpen` 让它在 S8 激活时不渲染（挂起），S8 关闭后按原条件恢复。 */}
            {showComparisons && !scmOpen && (activeTab?.diff !== undefined || comparisonTabs.length > 0) ? (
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
                  <button key={tab.path} type="button" className={css.comparisonFile} aria-pressed={tab.path === groupA.activePath && effectiveFocusGroup === 'A'} title={tab.diff!.modified} onClick={() => { setFocusedGroup('A'); activateGroupTab('A', tab.path) }}>
                    <span><FileCode size={11} strokeWidth={1.8} />{tab.diff!.modified.split('/').pop()}</span>
                    <small>{tab.diff!.modified}</small>
                  </button>
                ))}
              </aside>
            ) : (
            <ExplorerPane
              listDir={explorer.listDir}
              generation={explorer.generation}
              workspaceRoot={explorer.workspaceRoot}
              projectRoot={projectRoot}
              workspacePath={projectRoot ?? undefined}
              onToggleCollapsed={() => { onToggleExplorerCollapsed() }}
              onOpenFile={openFile}
              activeFilePath={activePath !== null && isNonTreeEditorPath(activePath) ? null : activePath}
              expandedPaths={expandedDirs}
              onExpandedChange={setExpandedDirs}
              selectionPaths={explorerSelection}
              onSelectionChange={setExplorerSelection}
              refreshGen={treeRefreshGen}
              onCreateFile={onCreateFile}
              onCreateFolder={onCreateFolder}
              onDeletePath={onDeletePath}
              onRenamePath={onRenamePath}
              onMovePath={(from, to) => { void movePath(from, to) }}
              onCopyPath={onCopyPath}
              getAbsolutePath={getAbsolutePath}
              revealInFinder={revealInFinder}
              onCompare={openDiffTab}
              onAddToChat={onAddToChat}
              onOpenInRight={openExplorerFileToRight}
              onOpenSourceControl={() => { setScmOpen(true) }}
              createRequestSignal={createRequestSignal}
              onOpenFolder={() => { void openFolderByPicker() }}
            />
            )}
            </div>
            {/* S9 参考引用手风琴（稿面 `WmQHA` / `ckJ3N`，2026-12-30 20:20 版 + 用户裁决「28px 常驻 + F5 展开/折叠」）：
                常驻右列底部，无引用也画 28px 折叠条（不消失）；展开头 28 + symbol 36 + 按文件分组列表。
                F5 / 面包屑符号 / chevron 统一 `setRefExpanded(v => !v)`，不清 `pinnedReference`、不关面板存在性。 */}
            <div
              className={css.refResizeHandle}
              data-ref-resize-handle=""
              role="separator"
              aria-orientation="horizontal"
              aria-label="拖动调整参考引用手风琴与资源管理器分界（双击复位自适应）"
              title="拖拽调整上区高度，双击恢复自适应"
              onMouseDown={onExplorerDividerResizeMouseDown}
              onDoubleClick={onExplorerDividerResizeDoubleClick}
            />
            <div className={css.refAccordionShell} data-ref-accordion="">
              {refExpanded ? (
                <ReferenceBrowser
                  activePath={activePath ?? ''}
                  symbolName={refSymbolName}
                  groups={liveRefGroups}
                  pinned={refPanelPinned}
                  onTogglePin={togglePinReference}
                  onToggleExpanded={toggleReferenceBrowser}
                  onPreviewItem={previewReferenceItem}
                  onJumpItem={jumpReferenceItem}
                />
              ) : (
                <div
                  className={css.refCollapsedBar}
                  data-ref-collapsed-bar=""
                  role="button"
                  tabIndex={0}
                  aria-expanded={false}
                  aria-label="展开参考引用手风琴"
                  style={{ height: 28 }}
                  onClick={() => setRefExpanded(v => !v)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setRefExpanded(v => !v) } }}
                >
                  <ChevronRight size={12} strokeWidth={1.8} className={css.refCollapsedIcon} />
                  <span className={css.refCollapsedTitle}>参考引用</span>
                  <div className={css.refCollapsedSpacer} />
                  {refTotalCount > 0 && (
                    <span className={css.refCollapsedCount} data-ref-collapsed-count="">{refTotalCount} 处</span>
                  )}
                  <span className={css.refCollapsedShortcut}>F5</span>
                </div>
              )}
            </div>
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
            {activeTab === null && !hasRoot ? (
              /* `emUDg` `cOV1g`：未打开仓库 / 未打开文件夹（不画假分支、不画假改动数）。 */
              <>
                <span className={css.statusIcon}><GitBranch size={11} strokeWidth={1.8} /></span>
                <span data-status-no-repo="true">未打开仓库</span>
                <span className={css.statusIcon}><CircleAlert size={11} strokeWidth={1.8} /></span>
                <span data-status-no-folder="true">未打开文件夹</span>
              </>
            ) : activeTab === null ? (
              /* `I2gYz` 有根 0 tab：有真 git 仓库画真分支与真改动数，无仓库画「未打开仓库」；问题数用真实 diagnostics（此时恒 0）。 */
              <>
                <span className={css.statusIcon}><GitBranch size={11} strokeWidth={1.8} /></span>
                <span>{gitSummary?.branch != null ? `${gitSummary.branch} · ${gitSummary.changeCount} 个改动` : '未打开仓库'}</span>
                <span className={css.statusIcon}><CircleAlert size={11} strokeWidth={1.8} /></span>
                <span>{diagnosticsCount} 个问题</span>
              </>
            ) : (
              <>
                {gitSummary !== null && gitSummary.branch !== null && (
                  <>
                    <span className={css.statusIcon}><GitBranch size={11} strokeWidth={1.8} /></span>
                    <span>{gitSummary.branch} · {gitSummary.changeCount} 个改动</span>
                  </>
                )}
                <span className={css.statusIcon}><CircleAlert size={11} strokeWidth={1.8} /></span>
                <span>{activeTab.diff !== undefined ? 0 : diagnosticsCount} 个问题</span>
              </>
            )}
            {saveFeedback?.kind === 'saving' && <span className={css.savingText}>保存中…</span>}
            {saveFeedback?.kind === 'failed' && (
              <span className={css.statusAlert} title={saveFeedback.message}>保存失败：{saveFeedback.message}</span>
            )}
            {/* 稿面 `B8Ilk` 状态栏无冲突文字：`externalChanged` 改由 `a57If` 横幅（及收起后的面包屑 `eWP61` 段）呈现，不在状态栏重复显示。 */}
          </div>
          <div className={css.statusRight} data-preview-status={isAssetPreviewTab ? '' : undefined} data-status-right-empty={activeTab === null && lineStage === null && !stashOpen && !conflictOpen ? 'true' : undefined}>
            {conflictOpen ? (
              /* S17 `ndlfb` 状态栏右段：`合并冲突 · N 处未解决`（读 conflictStatus 真值）。 */
              <>
                <span data-status-conflict="title">{conflictStatusBarText(conflictData?.files.length ?? 0)}</span>
                <span data-status-conflict="file">{conflictData?.files[0]?.path.split('/').pop() ?? ''}</span>
              </>
            ) : stashOpen ? (
              /* S15 `eQukx` 状态栏右段：`Stash 列表` + `N 条暂存`（读 stashList 真值）。 */
              <>
                <span data-status-stash-title="">Stash 列表</span>
                <span data-status-stash-count="">{stashData?.stashes.length ?? 0} 条暂存</span>
              </>
            ) : lineStage !== null ? (
              /* S14 `MG9kv` 状态栏右段：`行级暂存 · <file>` + `+N −M`（读 lineDiff 真值）。 */
              <>
                <span data-status-line-stage-file="">行级暂存 · {lineStage.file.split('/').pop() ?? lineStage.file}</span>
                <span data-status-line-stage-stat="">+{lineStageDiff?.added ?? 0} −{lineStageDiff?.deleted ?? 0}</span>
              </>
            ) : activeTab === null ? (
              /* 空态按稿面 `AB3n4`/`GFtjN` `right.enabled=false` 隐藏 Ln / UTF-8 / LF / 语言 4 项假读数。 */
              null
            ) : isAssetPreviewTab ? (
              (() => {
                // 预览态右侧四项（尺寸 / 大小 / 缩放 / 格式）：缺数据项如实省略，不回退 Ln/UTF-8/Plain Text。
                const summary = previewSummaries[activeTab.path]
                const items: string[] = []
                if (summary?.width !== undefined && summary.height !== undefined) items.push(`${summary.width} × ${summary.height}`)
                if (summary?.sizeBytes !== undefined && Number.isFinite(summary.sizeBytes)) items.push(formatAssetByteSize(summary.sizeBytes))
                if (summary?.zoomPercent !== undefined) items.push(`${summary.zoomPercent}%`)
                const fmt = summary?.format ?? formatAssetFormat(undefined, activeTab.path)
                if (fmt !== undefined) items.push(fmt)
                return items.map(text => <span key={text}>{text}</span>)
              })()
            ) : (
              <>
                {/* S11 `SFT5O`：Markdown 纯预览态显示「N 行」（预览态无光标）；source / split 态保留 Ln, Col（S10 / S23 稿面）。 */}
                {activeTab?.kind === 'markdown' && activeTab.viewMode === 'preview' ? (
                  <span>{countMarkdownLines(activeTab.content)} 行</span>
                ) : (
                  <span>Ln {cursorPos.line}, Col {cursorPos.column}</span>
                )}
                <span>UTF-8</span>
                <span>{lineEnding}</span>
                <span>{languageLabel}</span>
                {isExternalPreviewPath(activeTab?.path ?? '') && <span className={css.savedText}>只读</span>}
                {activeDirty && <span className={css.statusDirty}>未保存</span>}
              </>
            )}
          </div>
        </div>
      )}

      {/* 单个脏 tab 关闭确认（稿面 CHvqi 三键：不保存 / 取消 / 保存并关闭；接入点全部汇聚到 closeTab）。 */}
      {unsavedCloseTarget !== null && (
        <UnsavedCloseDialog
          fileName={unsavedCloseTarget.title}
          busy={unsavedCloseBusy}
          onDiscard={() => {
            const { groupId, path } = unsavedCloseTarget
            setUnsavedCloseTarget(null)
            closeTabNow(groupId, path)
          }}
          onCancel={() => { setUnsavedCloseTarget(null) }}
          onSaveAndClose={() => {
            if (unsavedCloseBusy) return
            const { groupId, path } = unsavedCloseTarget
            const tab = (groupId === 'B' ? groupB.tabs : groupA.tabs).find(t => t.path === path)
              ?? groupA.tabs.find(t => t.path === path)
              ?? groupB.tabs.find(t => t.path === path)
            setUnsavedCloseTarget(null)
            if (tab === undefined) return
            if (isUntitledPath(tab.path)) {
              // 未命名 tab：复用 SaveAsPanel 另存链路；保存成功才关原 tab，取消面板保留 tab。
              setSaveFeedback(null)
              setSaveAsPanelState(prev => prev ?? { tabPath: tab.path, defaultName: tab.title, closeOnSave: true })
              return
            }
            setUnsavedCloseBusy(true)
            void saveTabContent(tab).then((ok) => {
              if (ok) closeTabNow(groupId, tab.path)
            }).finally(() => { setUnsavedCloseBusy(false) })
          }}
        />
      )}

      {/* 未命名 tab「保存到」面板（portal 到 body；目录树仅限工作区内目录，无绝对路径输入框；无根时不挂载避免列到 host 残留根）。 */}
      {saveAsPanelState !== null && projectRoot !== null && (
        <SaveAsPanel
          key={`${saveAsPanelState.tabPath}:${saveAsPanelState.defaultName}`}
          defaultName={saveAsPanelState.defaultName}
          listDir={explorer.listDir}
          busy={saveAsBusy}
          suppressEscape={dialog !== null}
          onResult={handleSaveAsResult}
        />
      )}

      {/* 统一弹窗：delete=资源管理器删除确认（本屏专用 `dHgst`，不动共享 ConfirmDialog）/ confirm=确认执行 / info=错误告知。 */}
      {dialog !== null && (
        dialog.kind === 'delete'
          ? (
            <DeleteConfirmDialog
              fileName={dialog.fileName}
              isDir={dialog.isDir}
              onConfirm={() => { const fn = dialog.onConfirm; setDialog(null); fn() }}
              onCancel={() => { setDialog(null) }}
            />
          )
          : dialog.kind === 'confirm'
          ? (
            <ConfirmDialog
              title={dialog.title}
              message={dialog.message}
              {...(dialog.warning !== undefined ? { warning: dialog.warning } : {})}
              tone={dialog.danger === false ? 'primary' : 'danger'}
              confirmLabel={dialog.confirmLabel}
              onConfirm={() => { const fn = dialog.onConfirm; setDialog(null); fn() }}
              onCancel={() => { const fn = dialog.onCancel; setDialog(null); fn?.() }}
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

      {/* S21 `SfhTW` / `hJ8wD` 快速打开与命令面板浮层：绝对定位在主行容器内、相对 826 工作区水平居中
          （x=153 = (826 − 520) / 2）、y=52（距工作区顶 52px，盖住面包屑底部 8px —— 稿面如此）。
          无遮罩；点外部 / Esc 关闭后焦点归还编辑器（`closeQuickPick`）。 */}
      {quickPick !== null && (
        <QuickPickOverlay
          key={quickPick.initialQuery}
          initialQuery={quickPick.initialQuery}
          scanning={quickPickScanning}
          files={quickPickScan.root === (projectRoot ?? '') ? quickPickScan.files : []}
          recent={quickPickRecent}
          openedPaths={quickPickOpenedPaths}
          onClose={() => { closeQuickPick() }}
          onOpenFile={quickPickOpenFile}
          onRunCommand={quickPickRunCommand}
          onJumpLine={quickPickJumpLine}
        />
      )}
    </div>
  )
}
