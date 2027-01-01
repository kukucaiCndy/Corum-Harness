/**
 * MonacoEditor — the corum-desktop desktop code editor surface.
 *
 * A thin React wrapper around the Monaco standalone editor, tuned for the
 * desktop shell: the worker environment is installed once (see ./worker.ts),
 * the editor is created on mount against a DOM node, and the model/theme are
 * driven by props. Phase 2 adds editable mode + content/cursor change callbacks
 * for dirty tracking and status bar.
 *
 * Model caching (2026-09-04 P0): models are keyed by file path in a module-
 * level cache and REUSED across tab switches — undo/redo stacks, cursor
 * position and scroll state survive switching away and back. External content
 * updates (file reloaded from disk / saved) reuse the model when the in-editor
 * text already matches (no-op), or apply a full-range edit so the undo stack
 * is preserved. Models are disposed only when their tab closes (the parent
 * passes the closed path list via `disposePaths`).
 *
 * Language contributions are imported for their side effects (registering
 * tokenizers/features) via the `monaco.contribution.js` subpath of each
 * language. The editor API itself comes from
 * `monaco-editor/esm/vs/editor/editor.api`,
 * NOT the full `monaco-editor` index (which pulls every language + the LSP
 * client, inflating the bundle far beyond what a desktop code view needs).
 * @module corum-desktop/client/editor/MonacoEditor
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { MessageSquarePlus } from 'lucide-react'
import { installMinimapViewport } from './minimap-viewport.ts'
import { readOnlyOptionOf, syncEditableReadOnly } from './editable-readonly.ts'
import css from './EditorColumn.module.css'
// 中文化（2026-09-04 第二十二轮）：Monaco 的 nls 在加载时读
// `globalThis._VSCODE_NLS_MESSAGES`——必须在 monaco 主入口**之前** import
// zh-cn 语言包（否则 nls 已初始化为英文，后 import 不生效）。zh-cn.js 是
// 纯副作用（设置 globalThis._VSCODE_NLS_MESSAGES/_VSCODE_NLS_LANGUAGE），
// 会被 bundler 内联（有全局赋值副作用，tree-shake 不掉）。
import 'monaco-editor/nls/lang/zh-cn.js'
// Monaco 全量主入口（`monaco-editor` 裸 specifier → esm/vs/index.js）：
//   - editor.api（editor/languages/Uri/KeyCode 等命名导出）；
//   - basic-languages 全部语种 monarch tokenizer（语法高亮着色——tsx/jsx/css/
//     html/json/md/py/yaml/sh/xml/sql/rs/go/java/cpp/ini 等 60+ 语种）；
//   - editor contrib 全家（find/multicursor/bracketMatching/folding/suggest/
//     gotoSymbol/semanticTokens/caretOperations/dropOrPaste 等）。
// 为什么不用 editor.api 子集 + 按需 import：basic-languages/contribution 的
// side-effect import specifier 会被 bundler 原样保留为运行时 require——dsh
// 模块表没有这些 seed（「missed the module table」白屏）。主入口是模块表
// seed（monaco-editor 裸名），其内部依赖全部内联，不产生运行时 require。
import { editor, KeyCode, MarkerSeverity, Uri, typescript } from 'monaco-editor'
import type { editor as MonacoEditorApi, Uri as MonacoUri } from 'monaco-editor'
import { createModelUri } from './model-uri.ts'
import { acquireProjectExtraLibs, setExtraLibRuntimeHooks } from './ts-extra-libs.ts'

// 注入 extraLib 运行时钩子（纯同 bundle 模块调用，不挂 window 全局；测试可独立调用该模块）。
try {
  setExtraLibRuntimeHooks({
    uriFactory: Uri,
    defaults: () => typescript?.typescriptDefaults ?? null,
    listModelUris: () => editor.getModels().filter(m => !m.isDisposed() && m.uri.scheme === 'file').map(m => m.uri.toString()),
    onModelCreated: (listener) => {
      const sub = editor.onDidCreateModel(model => {
        if (model.uri.scheme === 'file') listener(model.uri.toString())
      })
      return () => sub.dispose()
    },
    onModelDisposed: (listener) => {
      const sub = editor.onWillDisposeModel(model => {
        if (model.uri.scheme === 'file') listener(model.uri.toString())
      })
      return () => sub.dispose()
    },
  })
} catch {
  // monaco 部分 mock 环境缺少对应 API 时跳过 extraLib 同步，不影响编辑器。
}
import { applyCorumTheme, corumThemeName, defineCorumThemes } from './monaco-theme.ts'
import { installMonacoWorkerEnvironment } from './worker.ts'
import { getCorumMonacoInstance, setCorumMonacoInstance, type CorumMonacoInstance } from './monaco-bridge.ts'
import { DEFAULT_EDITOR, getFontPrefsInstance } from './font-prefs.ts'
import { countWordOccurrencesInModel, readSymbolWithBodyAtCursor, readWordOccurrencesInModel, type SymbolBodySnapshot, type WordOccurrenceCount, type WordOccurrenceItem } from './breadcrumb-nav.ts'
import { DEFAULT_DISPLAY_PREFS, displayOptions, getDisplayPrefsInstance } from './display-prefs.ts'
import { EditorContextMenu, type EditorContextMenuState } from './editor-context-menu.tsx'
import { WORD_HIGHLIGHT_CLASS_NAME, WordHighlightController } from './word-highlight.ts'
import { FindSession, installFindBannerOverrides } from './find-session.ts'
import { applyReviewZones, clearReviewZones, createReviewZoneState, type ReviewZoneHunk } from './review-inline-zone.ts'

/** One code file shown in the editor. */
export interface MonacoFileModel {
  /** Stable identity used to key the model across content swaps. */
  readonly path: string
  /** File contents. */
  readonly value: string
  /** Language id Monaco uses (typescript/json/css/html/…). */
  readonly language: string
}

export interface MonacoEditorProps {
  modelScope?: string
  onAddSelection?: ((selection: EditorSelection) => void) | undefined
  /** The file to display; changes replace the model content. */
  file: MonacoFileModel
  /** Light/dark preference; maps to the corum glass Monaco themes. */
  dark?: boolean
  /** Extra class on the host element (layout/positioning). */
  className?: string
  /** Whether the editor is editable (Phase 2: true). */
  editable?: boolean
  /** Fired when the user edits content (dirty tracking). */
  onContentChange?: (value: string) => void
  /** Fired when the cursor moves (status bar line/column). */
  onCursorChange?: (pos: { line: number; column: number }) => void
  /** Fired when the model / line-ending changes (status bar `LF` / `CRLF`). */
  onLineEndingChange?: (eol: 'LF' | 'CRLF') => void
  /** Fired after a debounce on cursor move with symbol & current-file reference count (达到上限时 `truncated: true` ⇒ `999+`)、整词位置与函数体快照。 */
  onSymbolInfo?: (info: { symbol: { name: string; line: number } | null; refCount: WordOccurrenceCount | null; occurrences: WordOccurrenceItem[]; body: SymbolBodySnapshot | null; word: string | null } | null) => void
  /** F8 高亮开关状态变化回调（驱动编辑器列文档流内的 F8 导航 HUD 显隐）。 */
  onWordHighlightEnabledChange?: (enabled: boolean) => void
  /** F3 在 F8 高亮命中间步进（仅在 F8 高亮开启时接管 F3，高亮关闭时不注册接管回调）。 */
  onWordHighlightStep?: ((delta: -1 | 1) => void) | undefined
  /** Fired when TS diagnostics for the current model are published. */
  onDiagnosticsCount?: (count: number) => void
  /** Paths whose models should be disposed (closed tabs). */
  disposePaths?: readonly string[]
  /** 是否把本实例登记进 monaco-bridge（分栏态只登记聚焦栏，避免未聚焦栏覆盖桥）。 */
  registerBridge?: boolean
  /** 自建查找替换会话回调：会话创建后交给外层（驱动文档流内嵌 `FindReplaceBanner`）。 */
  onFindSessionChange?: ((session: FindSession | null) => void) | undefined
  /** 可选：编辑器实例创建完成后回调（传实例本身，供 S23 双栏同步滚动读取/写入滚动位置；dispose 时回调 null）。不传不影响既有调用方。 */
  onEditorInstance?: ((instance: MonacoEditorApi.IStandaloneCodeEditor | null) => void) | undefined
  /**
   * S22 `编辑器.pen` 态 · AI 修改审查：待审块（**Monaco view-zone，文档流内嵌**，不绝对定位盖代码）。
   * 每块渲染为一行 hunk 头（h26 `$glass-2`，标题「改动 i / n · +a −r」+ 纯文本「拒绝 ⌥N」/「接受 ⌥Y」）
   * 加若干行 dline（h22）。渲染与隐藏区逻辑在 `./review-inline-zone.ts`。
   */
  reviewHunks?: readonly ReviewZoneHunk[] | undefined
  /** 逐块「接受」回调（内存状态，不落盘）。 */
  onReviewAccept?: ((id: string) => void) | undefined
  /** 逐块「拒绝」回调（调用方负责二次确认 → 反向应用 → 写盘 → 刷编辑器）。 */
  onReviewReject?: ((id: string) => void) | undefined
  /** 外部冲突横幅并存时禁用逐块拒绝（规则同横幅「拒绝全部」）。 */
  reviewRejectDisabled?: boolean | undefined
}

export interface EditorSelection {
  startLine: number
  endLine: number
  text: string
}

/**
 * corum Monaco 主题（`编辑器.pen` v1 `tUcdz`）。代码区底色用 `$bg-deep`（浅 #E6E0D0 /
 * 深 #08080F），当前行高亮 `$accent-tint`，语法色仅三类语义色（详见 ./monaco-theme.ts）。
 */
/** Resolve a stable language id from a file path (no model guessing needed). */
export function languageFromPath(path: string, fallback: string): string {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  switch (ext) {
    case 'ts': case 'tsx': case 'mts': case 'cts': return 'typescript'
    case 'js': case 'jsx': case 'mjs': case 'cjs': return 'javascript'
    case 'json': case 'jsonc': case 'json5': return 'json'
    case 'css': case 'scss': case 'less': return 'css'
    case 'html': case 'htm': case 'xhtml': case 'vue': case 'svelte': return 'html'
    case 'md': case 'markdown': return 'markdown'
    case 'py': case 'pyi': return 'python'
    case 'yaml': case 'yml': return 'yaml'
    case 'sh': case 'bash': case 'zsh': return 'shell'
    case 'rs': return 'rust'
    case 'go': return 'go'
    case 'java': case 'kt': case 'kts': return 'java'
    case 'c': case 'h': return 'c'
    case 'cpp': case 'cc': case 'cxx': case 'hpp': case 'hh': return 'cpp'
    case 'toml': case 'ini': case 'conf': return 'ini'
    case 'xml': case 'svg': case 'plist': return 'xml'
    case 'sql': return 'sql'
    case 'lock': return 'plaintext'
    default: return fallback
  }
}

// ── Per-path model cache ────────────────────────────────────────────────────
// Models are created once per file path and reused across tab switches, so
// undo/redo history, cursor and scroll state survive. A model is disposed
// only when its tab closes (EditorColumn passes the closed paths through the
// `disposePaths` prop). Language changes re-create the model (rare: only when
// the host's language detection disagrees with the initial extension guess).
const modelCache = new Map<string, MonacoEditorApi.ITextModel>()
const viewStates = new Map<string, MonacoEditorApi.ICodeEditorViewState>()

function acquireModel(file: MonacoFileModel, uri?: MonacoUri): MonacoEditorApi.ITextModel {
  const cached = modelCache.get(file.path)
  if (cached !== undefined && !cached.isDisposed()) {
    if (cached.getLanguageId() !== file.language) {
      // Language re-detected (host override): re-create, undo history is lost
      // but this only happens once right after load.
      cached.dispose()
      const fresh = editor.createModel(file.value, file.language, uri)
      modelCache.set(file.path, fresh)
      return fresh
    }
    // 单向数据流（第二十二轮）：模型是唯一事实源，**绝不在这里回写内容**——
    // 外部变更由 useEffect 的 ② 分支显式 pushEditOperations（唯一回写点）。
    // 在这里回写会在切换 tab 时把落后的 file.value（React 批处理）灌进模型
    // 污染撤销栈。
    return cached
  }
  const model = editor.createModel(file.value, file.language, uri)
  modelCache.set(file.path, model)
  return model
}

/**
 * 只做一次的 TS worker 配置（S9 跨文件引用基础设施）：
 * - `setEagerModelSync(true)`：worker 首次启动即同步所有 typescript 模型；
 * - `moduleResolution: NodeJs`：在既有 compilerOptions 上增量合并，不覆盖既有项。
 * 不动 `javascriptDefaults`（本批跨文件引用目标为 TS/TSX，JS 侧未验证）。
 * 任何异常均静默吞掉，绝不因 TS contribution 缺失而炸掉编辑器创建。
 */
function configureTypeScriptWorkerDefaults(): void {
  try {
    if (typescript?.typescriptDefaults === undefined) return
    const defaults = typescript.typescriptDefaults
    defaults.setEagerModelSync(true)
    defaults.setCompilerOptions({
      ...defaults.getCompilerOptions(),
      moduleResolution: typescript.ModuleResolutionKind.NodeJs,
    })
    // CSS 类型声明（与 src/client/css-modules.d.ts 同源）：
    // 开启跨文件语义诊断后，worker 遇到 `import css from './X.module.css'` 或副作用导入
    // `'@xterm/xterm/css/xterm.css'` 会因磁盘无对应文件报 TS2307（严格副作用检查下为 TS2882）。
    const assetTypesContent = [
      "declare module '*.module.css' {",
      '  const classes: Record<string, string>',
      '  export default classes',
      '}',
      '',
      "declare module '*.css'",
      '',
    ].join('\n')
    // 幂等：固定 filePath（不用 Monaco 缺省随机 ts:extralib-* 路径），注入前先查 getExtraLibs()；
    // 已存在且内容一致时不再调 addExtraLib，多个编辑器实例重复配置不会累积 extraLib。
    const assetTypesFilePath = 'ts:corum-asset-modules.d.ts'
    const existingLibs = defaults.getExtraLibs?.()
    if (existingLibs?.[assetTypesFilePath]?.content !== assetTypesContent) {
      defaults.addExtraLib(assetTypesContent, assetTypesFilePath)
    }
    // 关闭语义诊断（用户 2026-12-30 裁决「先关闭，保证交互」）：
    // 开启 file:// URI + eager sync + moduleResolution: NodeJs 后，TS worker 开始做跨文件语义检查，
    // 但 worker 跑在浏览器、读不到磁盘 node_modules ⇒ react / react-dom / lucide-react / @deepseek-ai/* /
    // @corum/* 全部报 TS2307，.tsx 后缀报 TS5097，缺 jsx 报 TS6142 —— 实机 EditorColumn.tsx 报 237 个问题
    // （改动前 inmemory:// 时是 0 个问题）。
    // 关键：getReferencesAtPosition / getDefinitionAtPosition / getNavigationTree 都直接调
    // language service、不依赖 diagnostics（tsWorker.js:233-241），故关掉语义诊断不影响 S9 跨文件引用。
    // 保留 noSyntaxValidation 默认（语法错误仍要提示）。
    // 幂等：setDiagnosticsOptions 是覆盖式赋值，多个编辑器实例重复调用只覆盖同一份配置，不累积。
    defaults.setDiagnosticsOptions({ noSemanticValidation: true })
  } catch {
    // TS 贡献未加载或 API 变化时静默保持现状。
  }
}

/** 计算 file URI（`Uri` 缺席或构造异常时回落 undefined ⇒ 模型沿用 `inmemory://`）。 */
function safeModelUri(modelScope: string, filePath: string): MonacoUri | undefined {
  try {
    if (typeof Uri?.file !== 'function') return undefined
    return (createModelUri(Uri, modelScope, filePath) as MonacoUri | null) ?? undefined
  } catch {
    return undefined
  }
}

function disposeModels(paths: readonly string[]): void {
  for (const path of paths) {
    const model = modelCache.get(path)
    if (model !== undefined) {
      if (!model.isDisposed()) model.dispose()
      modelCache.delete(path)
      viewStates.delete(path)
    }
  }
}

/**
 * Render a Monaco editor bound to one file model.
 * @param props - see {@link MonacoEditorProps}.
 * @returns the host div Monaco mounts into.
 */
export function MonacoEditor({ file, modelScope = '', onAddSelection, dark = true, className, editable = false, onContentChange, onCursorChange, onLineEndingChange, onSymbolInfo, onWordHighlightEnabledChange, onWordHighlightStep, onDiagnosticsCount, disposePaths, registerBridge = true, onFindSessionChange, onEditorInstance, reviewHunks, onReviewAccept, onReviewReject, reviewRejectDisabled }: MonacoEditorProps): React.ReactElement {
  const modelPath = `${modelScope}\0${file.path}`
  const boundPath = useRef<string | null>(null)
  const onAddSelectionRef = useRef(onAddSelection)
  onAddSelectionRef.current = onAddSelection
  const onWordHighlightEnabledChangeRef = useRef(onWordHighlightEnabledChange)
  onWordHighlightEnabledChangeRef.current = onWordHighlightEnabledChange
  const onWordHighlightStepRef = useRef(onWordHighlightStep)
  onWordHighlightStepRef.current = onWordHighlightStep
  const [selectedCode, setSelectedCode] = useState<(EditorSelection & { top: number; left: number }) | null>(null)
  const [editorMenu, setEditorMenu] = useState<EditorContextMenuState | null>(null)
  const [highlightEnabled, setHighlightEnabled] = useState(false)
  const wordHighlightRef = useRef<WordHighlightController | null>(null)
  const closeEditorMenu = useCallback(() => setEditorMenu(null), [])
  const toggleWordHighlight = useCallback(() => {
    const controller = wordHighlightRef.current
    if (controller === null) return
    const next = controller.toggle()
    setHighlightEnabled(next)
    onWordHighlightEnabledChangeRef.current?.(next)
  }, [])
  const hostRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<MonacoEditorApi.IStandaloneCodeEditor | null>(null)
  const bridgeInstanceRef = useRef<CorumMonacoInstance | null>(null)
  /** S20 项目搜索命中高亮的独立装饰集合（不与 F8 的 WordHighlightController 争用同一集合）。 */
  const searchHighlightRef = useRef<ReturnType<MonacoEditorApi.IStandaloneCodeEditor['createDecorationsCollection']> | null>(null)
  /** 字面偏好订阅的退订函数（try 块内订阅 → 桥到 effect cleanup 退订）。 */
  const fontPrefsDisposeRef = useRef<(() => void) | null>(null)
  /** 面包屑/诊断附加订阅的清理函数列表（create effect cleanup 统一执行）。 */
  const extraDisposablesRef = useRef<Array<() => void>>([])
  const displayPrefsDisposeRef = useRef<(() => void) | null>(null)
  // Stable refs to callbacks so the editor is not recreated on every parent render.
  const onContentChangeRef = useRef(onContentChange)
  onContentChangeRef.current = onContentChange
  const onCursorChangeRef = useRef(onCursorChange)
  onCursorChangeRef.current = onCursorChange
  const onLineEndingChangeRef = useRef(onLineEndingChange)
  onLineEndingChangeRef.current = onLineEndingChange
  const onSymbolInfoRef = useRef(onSymbolInfo)
  onSymbolInfoRef.current = onSymbolInfo
  const onDiagnosticsCountRef = useRef(onDiagnosticsCount)
  onDiagnosticsCountRef.current = onDiagnosticsCount
  const onFindSessionChangeRef = useRef(onFindSessionChange)
  onFindSessionChangeRef.current = onFindSessionChange
  const onEditorInstanceRef = useRef(onEditorInstance)
  onEditorInstanceRef.current = onEditorInstance
  /** S22 逐块内嵌审查（view-zone）：回调与块数据的稳定 ref（避免 effect 依赖抖动重建 zone）。 */
  const onReviewAcceptRef = useRef(onReviewAccept)
  onReviewAcceptRef.current = onReviewAccept
  const onReviewRejectRef = useRef(onReviewReject)
  onReviewRejectRef.current = onReviewReject
  /** 逐块审查的 zone 记账（zoneIds + hidden-areas source，见 `./review-inline-zone.ts`）。 */
  const reviewZoneStateRef = useRef(createReviewZoneState())

  // One-time: install the worker environment before the first editor exists.
  useEffect(() => {
    installMonacoWorkerEnvironment()
  }, [])

  // Create the editor once, on the host node. Theme switches go through the shared
  // `applyCorumTheme` (module corum-desktop/client/editor/monaco-theme), which also
  // guarantees the theme is registered first.
  // the live instance instead of recreating it (preserves view state).
  useEffect(() => {
    const host = hostRef.current
    if (host === null) return
    // 先注册主题再创建：传未注册的主题名会让 monaco 回落到浅色 `vs`。
    defineCorumThemes()
    // 字面偏好（PRD §4.23 E1/E2/E3）：cordis 服务真源（font-prefs 实例桥，
    // 同 bundle）。缺省值与 font-prefs.ts 的 DEFAULT_EDITOR 同一真源，不另写硬编码。
    const fontPrefs = getFontPrefsInstance()
    const editorFont = fontPrefs?.getPrefs().editor
    let disposeMinimapViewport: (() => void) | undefined
    try {
      configureTypeScriptWorkerDefaults()
      const instance = editor.create(host, {
        value: '',
        language: 'plaintext',
        // 读写态的唯一映射点在 ./editable-readonly.ts（与下面的 updateOptions 同步共用）。
        readOnly: readOnlyOptionOf(editable),
        automaticLayout: true,
        // minimap：VS Code 标志性代码缩略图（slider 模式滑块常驻）。
        minimap: { enabled: true, showSlider: 'always', renderCharacters: false, maxColumn: 80 },
        theme: corumThemeName(dark),
        scrollBeyondLastLine: false,
        fixedOverflowWidgets: true,
        // 关键：关掉 shadow DOM（0.56 默认 true）。否则右键菜单等 overflow
        // widget 渲染进 .shadow-root-host 的 shadow root，document 级玻璃拟态
        // CSS 与 --vscode-menu-* token 覆盖全部失效，菜单退化为暗色原生块。
        useShadowDOM: false,
        // 右键菜单按稿 `X1Djho` 自建（EditorContextMenu）：关闭 Monaco 内置右键菜单（30 号选项默认 true），
        // Monaco ContextMenuController 在 `_onContextMenu` 里首判 `getOption(30)`，false 即不弹内置菜单，
        // 仅把光标移到右键落点；自定义菜单由外层 host 的捕获阶段 onContextMenu 唤起。
        contextmenu: false,
        // 括号/缩进/折叠/空白字符（VS Code 默认体验对齐）。
        matchBrackets: 'always',
        bracketPairColorization: { enabled: true },
        autoClosingBrackets: 'languageDefined',
        autoClosingQuotes: 'languageDefined',
        autoIndent: 'full',
        guides: { bracketPairs: true, indentation: true },
        folding: true,
        foldingHighlight: true,
        showFoldingControls: 'always',
        renderWhitespace: 'selection',
        renderControlCharacters: true,
        // 多光标（⌥Click + ⌘⌥↑↓）。
        multiCursorModifier: 'alt',
        multiCursorMergeOverlapping: true,
        // 查找：自建文档流内嵌横幅（S5 `C7DXv`）；addExtraSpaceOnTop=false 防内置 widget 插入顶部 viewZone，
        // 内置悬浮 widget 与入口拦截见下方 `installFindBannerOverrides` 与 CSS 隐藏规则。
        find: { addExtraSpaceOnTop: false, seedSearchStringFromSelection: 'selection' },
        // 选择/滚动体验。
        selectOnLineNumbers: true,
        roundedSelection: false,
        cursorBlinking: 'smooth',
        cursorSmoothCaretAnimation: 'on',
        smoothScrolling: true,
        // 字体/行高（真源 = font-prefs cordis 服务；缺省取 DEFAULT_EDITOR 12.5 / 21）。
        fontFamily: editorFont?.fontFamily ?? DEFAULT_EDITOR.fontFamily,
        fontSize: editorFont?.fontSize ?? DEFAULT_EDITOR.fontSize,
        lineHeight: editorFont?.lineHeight ?? DEFAULT_EDITOR.lineHeight,
        renderLineHighlight: 'line',
        // `tUcdz` code-scroll padding [8, 0]。
        padding: { top: 8, bottom: 8 },
        letterSpacing: 0,
        // 行号/装饰。
        lineNumbers: 'on',
        lineNumbersMinChars: 3,
        glyphMargin: false,
        lineDecorationsWidth: 8,
        // 滚动条（细滑块对齐玻璃风格）。
        scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
        // 粘贴/拖拽。
        dragAndDrop: true,
        pasteAs: { enabled: true },
        // 快速建议（输入即补全；VS Code 默认 on）。
        quickSuggestions: { other: true, comments: false, strings: false },
        suggestOnTriggerCharacters: true,
        acceptSuggestionOnEnter: 'on',
        tabCompletion: 'off',
        wordBasedSuggestions: 'currentDocument',
        // 格式化（⌥⇧F 自带，register 由 language contribution 提供）。
        formatOnPaste: false,
        formatOnType: false,
      })
      editorRef.current = instance
      onEditorInstanceRef.current?.(instance)
      disposeMinimapViewport = installMinimapViewport(instance)
      // S5 自建查找替换横幅：覆盖 `actions.find` / `actions.findWithSelection` /
      // `editor.action.startFindReplaceAction`（含 ⌘F / ⌘⌥F / Ctrl+H 键绑）为打开自建横幅，
      // 并把 `FindSession` 交给外层渲染文档流内嵌 `FindReplaceBanner`。
      const findSession = new FindSession(instance)
      const disposeFindOverrides = installFindBannerOverrides(instance, findSession)
      onFindSessionChangeRef.current?.(findSession)
      extraDisposablesRef.current.push(() => {
        disposeFindOverrides()
        onFindSessionChangeRef.current?.(null)
      })
      const readSelection = (): void => {
        const selection = instance.getSelection()
        const model = instance.getModel()
        if (selection === null || selection.isEmpty() || model === null || !onAddSelectionRef.current) { setSelectedCode(null); return }
        const text = model.getValueInRange(selection)
        if (text.trim() === '') { setSelectedCode(null); return }
        const position = instance.getScrolledVisiblePosition(selection.getStartPosition())
        setSelectedCode({ text, startLine: selection.startLineNumber, endLine: selection.endColumn === 1 && selection.endLineNumber > selection.startLineNumber ? selection.endLineNumber - 1 : selection.endLineNumber,
          top: Math.max(4, (position?.top ?? 40) - 36), left: Math.max(8, Math.min(position?.left ?? 64, host.clientWidth - 170)) })
      }
      instance.onDidChangeCursorSelection(readSelection)
      instance.onDidScrollChange(() => setSelectedCode(null))
      const syncLineEnding = (): void => {
        const model = instance.getModel()
        if (model !== null) onLineEndingChangeRef.current?.(model.getEOL() === '\r\n' ? 'CRLF' : 'LF')
      }
      syncLineEnding()
      instance.onDidChangeModel(syncLineEnding)
      instance.onDidChangeModelContent(syncLineEnding)
      instance.onDidChangeModel(() => setSelectedCode(null))

      // 面包屑符号 / 当前文件引用计数 / 诊断数（异步去抖，全部真数据，取不到给 null/0 降级）。
      let symbolTimer: ReturnType<typeof setTimeout> | null = null
      let symbolSeq = 0
      const refreshSymbolInfo = (): void => {
        if (symbolTimer !== null) clearTimeout(symbolTimer)
        symbolTimer = setTimeout(() => {
          symbolTimer = null
          const model = instance.getModel()
          const pos = instance.getPosition()
          if (model === null || pos === null || onSymbolInfoRef.current === undefined) {
            onSymbolInfoRef.current?.(null)
            return
          }
          const seq = ++symbolSeq
          const refCount = countWordOccurrencesInModel(model, pos)
          const occurrences = readWordOccurrencesInModel(model, pos)
          const wordAt = model.getWordAtPosition(pos)?.word ?? null
          void readSymbolWithBodyAtCursor(model, pos).then(
            (r) => { if (seq === symbolSeq && instance.getModel() === model) onSymbolInfoRef.current?.({ symbol: r.symbol, refCount, occurrences, body: r.body, word: wordAt }) },
            () => { if (seq === symbolSeq) onSymbolInfoRef.current?.({ symbol: null, refCount, occurrences, body: null, word: wordAt }) },
          )
        }, 120)
      }
      const disposeSymCursor = instance.onDidChangeCursorPosition(refreshSymbolInfo)
      const disposeSymContent = instance.onDidChangeModelContent(refreshSymbolInfo)
      const disposeSymModel = instance.onDidChangeModel(refreshSymbolInfo)
      const reportMarkers = (): void => {
        const model = instance.getModel()
        if (model === null) { onDiagnosticsCountRef.current?.(0); return }
        // 只统计当前模型的 Error 级 marker（TS worker + 用户语言服务发布的诊断），Warning 不算「问题」。
        const markers = editor.getModelMarkers({ resource: model.uri }).filter(m => m.severity === MarkerSeverity.Error)
        onDiagnosticsCountRef.current?.(markers.length)
      }
      const markerDisposable = editor.onDidChangeMarkers((uris) => {
        const model = instance.getModel()
        if (model !== null && uris.some(uri => uri.toString() === model.uri.toString())) reportMarkers()
      })
      const disposeMarkerModel = instance.onDidChangeModel(reportMarkers)
      reportMarkers()
      const disposeExtraSubscriptions = (): void => {
        if (symbolTimer !== null) { clearTimeout(symbolTimer); symbolTimer = null }
        disposeSymCursor.dispose()
        disposeSymContent.dispose()
        disposeSymModel.dispose()
        markerDisposable.dispose()
        disposeMarkerModel.dispose()
      }
      extraDisposablesRef.current.push(disposeExtraSubscriptions)
      instance.addAction({ id: 'corum.add-selection-to-chat', label: '添加选中代码到对话', contextMenuGroupId: 'navigation', contextMenuOrder: 0,
        precondition: 'editorHasSelection', run: () => {
          const selection = instance.getSelection()
          const model = instance.getModel()
          if (selection && model && !selection.isEmpty()) onAddSelectionRef.current?.({ startLine: selection.startLineNumber,
            endLine: selection.endColumn === 1 && selection.endLineNumber > selection.startLineNumber ? selection.endLineNumber - 1 : selection.endLineNumber, text: model.getValueInRange(selection) })
        } })
      const displayPrefs = getDisplayPrefsInstance()
      instance.updateOptions(displayOptions(displayPrefs?.getPrefs() ?? DEFAULT_DISPLAY_PREFS))
      displayPrefsDisposeRef.current = displayPrefs?.subscribe(() => {
        instance.updateOptions(displayOptions(displayPrefs.getPrefs()))
      }) ?? null
      // 字面偏好实时生效（PRD §4.23）：fontSize/fontFamily/lineHeight 均实测对
      // updateOptions 有效（区别于 diff 布局等布局类选项需重建）。订阅 cordis
      // 服务，设置页写入即实时反映到已打开的编辑器。dispose 经 ref 桥到 cleanup。
      const disposeFontPrefs = fontPrefs?.subscribe(() => {
        const next = getFontPrefsInstance()?.getPrefs().editor
        if (next === undefined) return
        instance.updateOptions({
          fontFamily: next.fontFamily,
          fontSize: next.fontSize,
          lineHeight: next.lineHeight,
        })
      })
      fontPrefsDisposeRef.current = disposeFontPrefs ?? null
      // P2-1（2026-09-09）：原挂 window.__corumMonacoEditor（可写可清的可变单例，
      // 红线 1 形态）→ 同 bundle 模块引用桥（monaco-bridge.ts）。EditorColumn 的
      // 快捷键兜底经 getCorumMonacoInstance() 取同一实例。
      const bridgeInstance = {
        trigger: (source: string, handlerId: string) => { instance.trigger(source, handlerId, undefined) },
        // 「编辑未命中」卡行号跳转（2026-09-13）：滚动到行 + 光标定位 + 聚焦。
        revealLine: (line: number) => {
          const model = instance.getModel()
          if (model === null) return
          const target = Math.max(1, Math.min(line, model.getLineCount()))
          instance.revealLineInCenter(target)
          instance.setPosition({ lineNumber: target, column: 1 })
          instance.focus()
        },
        // F8 HUD / 项目搜索命中跳转：定位到命中行的词起始列（光标落在词上，不再触发列 1 空白导致的引用集清空）。
        // 默认 `focus: true` 保持既有「跳转后焦点进代码区」；项目搜索面板内 F3 步进传 `{ focus: false }`
        // 并传 `afterReveal`（在 Monaco 定位之后回调，供外层把焦点收回面板），避免 F3 步进把焦点抢进 Monaco。
        revealWordOccurrence: (line: number, column: number, opts?: { focus?: boolean; afterReveal?: () => void }) => {
          const model = instance.getModel()
          if (model === null) return
          const targetLine = Math.max(1, Math.min(line, model.getLineCount()))
          const targetColumn = Math.max(1, Math.min(column, model.getLineMaxColumn(targetLine)))
          instance.revealPositionInCenter({ lineNumber: targetLine, column: targetColumn })
          instance.setPosition({ lineNumber: targetLine, column: targetColumn })
          if (opts?.focus !== false) instance.focus()
          opts?.afterReveal?.()
        },
        // S20 项目搜索：在当前活动模型里标出项目搜索命中的位置（复用 F8 词高亮的 `$accent-tint` 类色，
        // 不改 `createModel` 的 uri、不动 modelCache，仅 createDecorationsCollection）。
        setSearchHighlight: (query, options) => {
          if (searchHighlightRef.current === null) {
            searchHighlightRef.current = instance.createDecorationsCollection()
          }
          const model = instance.getModel()
          if (query === null || query === '' || model === null) {
            searchHighlightRef.current.clear()
            return
          }
          const regexMode = options?.regex ?? false
          const matchCase = options?.matchCase ?? false
          const wholeWord = options?.wholeWord ?? false
          const ranges: Array<{ range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; options: { className: string; isWholeLine: boolean } }> = []
          const maxDecorations = 1000
          const addMatch = (lineNumber: number, startIdx: number, length: number): void => {
            if (ranges.length >= maxDecorations || length <= 0) return
            ranges.push({
              range: { startLineNumber: lineNumber, startColumn: startIdx + 1, endLineNumber: lineNumber, endColumn: startIdx + 1 + length },
              options: { className: WORD_HIGHLIGHT_CLASS_NAME, isWholeLine: false },
            })
          }
          const wordChar = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch)
          for (let ln = 1; ln <= model.getLineCount() && ranges.length < maxDecorations; ln++) {
            const lineText = model.getLineContent(ln)
            if (regexMode) {
              let re: RegExp
              try {
                const body = wholeWord ? `\\b(?:${query})\\b` : query
                re = new RegExp(body, matchCase ? 'g' : 'gi')
              } catch {
                searchHighlightRef.current.clear()
                return
              }
              let m: RegExpExecArray | null
              while ((m = re.exec(lineText)) !== null && ranges.length < maxDecorations) {
                if (m[0].length === 0) { re.lastIndex++; continue }
                addMatch(ln, m.index, m[0].length)
              }
            } else {
              const hay = matchCase ? lineText : lineText.toLowerCase()
              const needle = matchCase ? query : query.toLowerCase()
              let from = 0
              while (from <= hay.length - needle.length && ranges.length < maxDecorations) {
                const idx = hay.indexOf(needle, from)
                if (idx < 0) break
                const end = idx + needle.length
                const ok = !wholeWord || ((idx === 0 || !wordChar(hay[idx - 1]!)) && (end >= hay.length || !wordChar(hay[end]!)))
                if (ok) addMatch(ln, idx, needle.length)
                from = idx + Math.max(1, needle.length)
              }
            }
          }
          searchHighlightRef.current.set(ranges)
        },
      } satisfies CorumMonacoInstance
      bridgeInstanceRef.current = bridgeInstance
      if (registerBridge) setCorumMonacoInstance(bridgeInstance)
      instance.onDidChangeModelContent(() => {
        const model = instance.getModel()
        if (model !== null) {
          // 程序化变更（setValue/pushEditOperations 重置/外部回写）不同步——
          // 否则会覆盖 readFile 完成后的真实内容（① 的 setValue('') 触发
          // onContentChange('') 把真实内容覆盖回 '' 的根因）。
          if (suppressContentSyncRef.current) return
          // 单向数据流：模型变化（输入/撤销/重做）只同步只读投影
          // （dirty 标记/状态栏），绝不回写模型（防 React 批处理 race 污染撤销栈）。
          onContentChangeRef.current?.(model.getValue())
        }
      })
      // 高亮开关：自建装饰集合 + F8 快捷键（addAction 动态 keybinding weight1=1000，高于 Monaco 内置 F8 跳转下一错误的 weight1=100）。
      const wordHighlight = new WordHighlightController(instance)
      wordHighlightRef.current = wordHighlight
      const highlightCursorListener = instance.onDidChangeCursorPosition(() => {
        if (wordHighlight.isEnabled()) wordHighlight.refresh()
      })
      const highlightContentListener = instance.onDidChangeModelContent(() => {
        if (wordHighlight.isEnabled()) wordHighlight.refresh()
      })
      // 注册 F8 快捷键（不带 contextMenuGroupId 故不会进任何 Monaco 菜单；contextmenu:false 已关掉内置菜单）。
      const highlightF8Action = instance.addAction({
        id: 'corum.toggle-word-highlight',
        label: '切换高亮',
        keybindings: [KeyCode.F8],
        keybindingContext: 'editorTextFocus',
        run: () => { toggleWordHighlight() },
      })
      // 注册 F3 跳 F8 高亮下一个命中（稿面 `GAkOY`「F3 下一个 · F8 高亮」）：addAction 动态键位 weight1=1000，
      // 高于 Monaco 内置「查找下一个」的 EditorContrib(100)。仅在高亮开启（传了 onWordHighlightStep）时接管；
      // 高亮关闭时走 S5 `FindSession.moveNext()`（内部 `CommonFindController.moveToNextMatch()`，`findController.js:287`）：
      // 不依赖 command id 字符串查找，且 `shouldFocus: 0` 不弹内置悬浮 widget、不抢焦点。
      // （原调用的 `actions.find.next` 在 Monaco 0.56 不存在 —— 0.56 真实 id 为 `editor.action.nextMatchFindAction`，
      // 见 `findModel.js:52` `FIND_IDS.NextMatchFindAction` 与 `findController.js:609` 注册。）
      const highlightF3Action = instance.addAction({
        id: 'corum.word-highlight-next',
        label: '高亮下一个',
        keybindings: [KeyCode.F3],
        keybindingContext: 'editorTextFocus',
        run: () => {
          const step = onWordHighlightStepRef.current
          if (step !== undefined) step(1)
          else findSession.moveNext()
        },
      })
      extraDisposablesRef.current.push(() => {
        highlightCursorListener.dispose()
        highlightContentListener.dispose()
        highlightF8Action.dispose()
        highlightF3Action.dispose()
        wordHighlight.dispose()
        wordHighlightRef.current = null
        searchHighlightRef.current?.clear()
        searchHighlightRef.current = null
        setHighlightEnabled(false)
        onWordHighlightEnabledChangeRef.current?.(false)
      })
      instance.onDidChangeCursorPosition((e) => {
        onCursorChangeRef.current?.({ line: e.position.lineNumber, column: e.position.column })
      })
    } catch (error) {
      console.error('[corum-desktop] monaco editor.create failed:', error)
      throw error
    }
    return () => {
      for (const dispose of extraDisposablesRef.current.splice(0)) dispose()
      disposeMinimapViewport?.()
      fontPrefsDisposeRef.current?.()
      fontPrefsDisposeRef.current = null
      displayPrefsDisposeRef.current?.()
      displayPrefsDisposeRef.current = null
      if (getCorumMonacoInstance() === bridgeInstanceRef.current) setCorumMonacoInstance(undefined)
      const view = editorRef.current?.saveViewState()
      if (view && boundPath.current !== null) viewStates.set(boundPath.current, view)
      onEditorInstanceRef.current?.(null)
      editorRef.current?.dispose()
      editorRef.current = null
    }
    // 实例只创建一次：`editable` 的变化由下面的 effect 走 updateOptions 同步，
    // **不重建实例**（重建会丢撤销栈/光标/滚动/选中）。
  }, [])

  // S9 未打开项目源文件 extraLib 供给：按 modelScope（即 projectRoot 绝对路径）引用计数启停。
  useEffect(() => {
    if (modelScope === '' || modelScope.includes('\0')) return
    return acquireProjectExtraLibs(modelScope)
  }, [modelScope])

  // 读写态同步（防御修复）：此前 `readOnly` 只在 create 时按 `!editable` 设过一次，
  // updateOptions 那条路从不更新它 ⇒ editable 能否生效全取决于「create effect 会不会
  // 因 editable 重建实例」这条隐式耦合。现在改成显式同步：只写 readOnly 键，其它选项
  // （字体/小地图/主题，各自有偏好订阅）不受影响。
  useEffect(() => {
    syncEditableReadOnly(editorRef.current, editable)
  }, [editable])

  // Theme switch on the live editor (no recreation → cursor/scroll survive).
  useEffect(() => {
    applyCorumTheme(dark)
  }, [dark])

  // 分栏聚焦切换：只有当前聚焦栏的 Monaco 占用 monaco-bridge（快捷键 / revealLine / 参考跳转打向聚焦栏）。
  useEffect(() => {
    if (!registerBridge || bridgeInstanceRef.current === null) return
    setCorumMonacoInstance(bridgeInstanceRef.current)
    return () => {
      if (getCorumMonacoInstance() === bridgeInstanceRef.current) setCorumMonacoInstance(undefined)
    }
  }, [registerBridge])

  // Bind the cached per-path model to the editor (tab switch = setModel).
  // 单向数据流（2026-09-04 第二十二轮重构，根治「连续 ⌘Z 内容被清空」）：
  // 模型是唯一事实源，React state（file.value）只是只读投影（dirty 标记/状态
  // 栏），**绝不回写模型**——除了两种情况：① 切换 tab（file.path 变）绑定另一
  // 个模型；② 外部变更（file.path 相同但磁盘内容变了，EditorColumn 经 watch
  // 检测到后 bump file.value 触发本 effect）。用户输入/撤销/重做都是模型自己
  // 产生的变化，onDidChangeModelContent 只同步只读投影，不回写——否则 React
  // 18 批处理 race 把中间态 file.value 回写进模型污染撤销栈（连续 ⌘Z 时模型
  // 被回退到任意中间撤销态，内容被清空/错乱）。
  const lastExternalValueRef = useRef<{ path: string; value: string } | null>(null)
  // 程序化模型变更抑制标记：setValue/pushEditOperations 会触发
  // onDidChangeModelContent → onContentChange 把 React state 覆盖成程序化值
  // （readFile 完成后的真实内容被① 的 setValue('') 覆盖回 '' 的根因）。程序
  // 化变更期间置 true，onContentChange 跳过同步。
  const suppressContentSyncRef = useRef(false)
  useEffect(() => {
    const instance = editorRef.current
    if (instance === null) return
    const currentModel = instance.getModel()
    // ① 切换 tab（path 变）→ 绑定该 path 的缓存模型（不存在则创建）。
    if (currentModel === null || lastExternalValueRef.current?.path !== modelPath) {
      const previousView = instance.saveViewState()
      if (previousView !== null && boundPath.current !== null) viewStates.set(boundPath.current, previousView)
      const model = acquireModel({ path: modelPath, value: file.value, language: file.language }, safeModelUri(modelScope, file.path))
      // 脏模型重置（第二十二轮）：缓存模型内容与磁盘 file.value 不一致（上次
      // 会话残留的未保存编辑 / HMR 热更新跨模型缓存）→ setValue 清撤销栈重置
      // 为磁盘内容（文件以磁盘为准，undo 历史从干净开始）。否则 ⌘Z 会撤到
      // 「打开前」的脏状态（连续 ⌘Z 把内容清空的根因之一）。
      if (model.getValue() !== file.value) {
        suppressContentSyncRef.current = true
        model.setValue(file.value)
        suppressContentSyncRef.current = false
      }
      lastExternalValueRef.current = { path: modelPath, value: file.value }
      if (instance.getModel() !== model) {
        instance.setModel(model)
      }
      boundPath.current = modelPath
      const view = viewStates.get(modelPath)
      if (view !== undefined) instance.restoreViewState(view)
      const position = instance.getPosition()
      if (position !== null) onCursorChangeRef.current?.({ line: position.lineNumber, column: position.column })
      return
    }
    // ② 同 path 外部变更（watch 重载 / placeholder 加载完成：file.value 与
    // 上次外部值不同）→ 回写模型。区分两种：
    //   - placeholder 加载完成（模型与上次外部值都是空串）→ setValue 清撤销栈
    //     （undo 历史从加载完成的内容开始，撤不回空 placeholder——连续 ⌘Z 把
    //     内容清空的根因：placeholder 空状态被 pushEditOperations 留在 undo 栈）；
    //   - watch 外部变更（模型有真实内容）→ pushEditOperations 保留撤销栈
    //     （外部新版作为一次新编辑，可撤销回用户之前的编辑）。
    if (lastExternalValueRef.current.value !== file.value && currentModel.getValue() !== file.value) {
      const isPlaceholderLoad = lastExternalValueRef.current.value === '' && currentModel.getValue() === ''
      lastExternalValueRef.current = { path: modelPath, value: file.value }
      suppressContentSyncRef.current = true
      if (isPlaceholderLoad) {
        currentModel.setValue(file.value)
      } else {
        currentModel.pushEditOperations(
          [],
          [{ range: currentModel.getFullModelRange(), text: file.value }],
          () => null,
        )
      }
      suppressContentSyncRef.current = false
    }
    // 用户输入/撤销/重做引起的 file.value 变化（currentModel.getValue() ===
    // file.value 或 lastExternalValueRef.current.value === file.value 的同步
    // 投影）→ 不回写，模型已是正确内容。
  }, [modelPath, modelScope, file.path, file.value, file.language])

  // S22 逐块内嵌审查：Monaco view-zone（文档流内嵌块，把下方代码下推——**绝不**用绝对定位
  // 盖在代码上），并把改后侧被改的代码行以 `setHiddenAreas` 折叠（稿面里只以块内 -/+ 呈现）。
  // zone 的 DOM 构建与隐藏区逻辑都在 `./review-inline-zone.ts`（可独立测试）。
  useEffect(() => {
    const instance = editorRef.current
    if (instance === null) return
    applyReviewZones(
      instance,
      reviewHunks ?? [],
      {
        onAccept: (id) => onReviewAcceptRef.current?.(id),
        onReject: (id) => onReviewRejectRef.current?.(id),
        rejectDisabled: reviewRejectDisabled === true,
      },
      reviewZoneStateRef.current,
    )
  }, [reviewHunks, reviewRejectDisabled])
  // 卸载时摘掉所有审查 zone 与隐藏区（避免离开文件后残留）。
  useEffect(() => () => {
    clearReviewZones(editorRef.current, reviewZoneStateRef.current)
  }, [])

  // Dispose models of closed tabs.
  useEffect(() => {
    if (disposePaths !== undefined && disposePaths.length > 0) disposeModels(disposePaths.map(path => `${modelScope}\0${path}`))
  }, [disposePaths, modelScope])

  return (
    <div
      className={className}
      data-monaco-editor=""
      style={{ height: '100%', minHeight: '0', width: '100%', position: 'relative' }}
    >
      <div
        ref={hostRef}
        style={{ height: '100%', width: '100%' }}
        // 捕获阶段拦截代码区 contextmenu：preventDefault 拦原生菜单；配合 `contextmenu: false` Monaco 内置菜单不弹，
        // 同时保留冒泡让 Monaco 把焦点与光标移到右键落点（转到定义/高亮等依赖光标位置）。输入区不劫持。
        onContextMenuCapture={(event) => {
          const target = event.target as HTMLElement | null
          if (target !== null && (target.closest('input, textarea') !== null && target.closest('.inputarea') === null)) return
          event.preventDefault()
          setEditorMenu({ x: event.clientX, y: event.clientY })
        }}
      />
      {editorMenu !== null && (
        <EditorContextMenu
          state={editorMenu}
          host={editorRef.current}
          highlightEnabled={highlightEnabled}
          onToggleHighlight={toggleWordHighlight}
          onClose={closeEditorMenu}
        />
      )}
      {selectedCode && onAddSelection && <button type="button" className={css.addSelection} style={{ top: selectedCode.top, left: selectedCode.left }}
        onMouseDown={event => event.preventDefault()} onClick={() => { onAddSelection(selectedCode); setSelectedCode(null) }}>
        <MessageSquarePlus size={14} /> 添加到对话 <span>{selectedCode.endLine - selectedCode.startLine + 1} 行</span>
      </button>}
    </div>
  )
}
