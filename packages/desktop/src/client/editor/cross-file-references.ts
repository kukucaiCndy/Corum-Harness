/**
 * S9 跨文件引用读取（数据层，不改 ReferenceBrowser UI）。
 *
 * 数据来源（Monaco 0.56 真实源码核实）：
 * - `monaco-editor` 根导出 `typescript.getTypeScriptWorker` / `getJavaScriptWorker`
 *   （`esm/vs/languages/features/typescript/register.js:214-230`）；
 * - `(await getTypeScriptWorker())(model.uri)` 返回 `TypeScriptWorker` 代理，
 *   `getReferencesAtPosition(fileName, position)` 在
 *   `esm/vs/languages/features/typescript/tsWorker.js:233-238` 实现，直接转发给
 *   TS language service 的 `getReferencesAtPosition`，跨模型/跨 extraLib 生效；
 * - 返回项类型为 TS `ReferenceEntry`（`fileName`、`textSpan:{start,length}`、`isWriteAccess`、
 *   可选 `contextSpan`）。`typescript.d.ts` 中 `ReferenceEntry` **没有** `isDefinition` 字段，
 *   `tsWorker.js` 也没有额外补 `kind` ⇒ 不能凭 `entry` 自身字段猜 `kind`。
 *
 * `kind` 判据（判不出来标 `'unknown'`，绝不硬猜）：
 * 1. **definition**：worker 另有 `getDefinitionAtPosition(fileName, position)`（`tsWorker.js:227-232`），
 *    返回的 `DefinitionInfo` 带精确 `fileName + textSpan`（实测与引用项 `textSpan` 完全对齐）。
 *    引用项的 `textSpan.start` 与某条定义的 `textSpan.start`（或区间）命中即判 `definition`。
 * 2. **import**：非定义项的 `contextSpan` 文本（多行 import 时 TS 给的 contextSpan 是整个 import 语句）
 *    或所在行（去掉前导空白）匹配 `/^import\b/`；若 worker 标了 `isInString: true`（模块说明符内）则不算 import 标识符。
 * 3. **call**：非定义、非 import 项，其标识符结束位置（`textSpan.start + textSpan.length`）之后
 *    跳过空白与可选链 `?.` 紧跟 `(`（如 `createService(` / `service?.createService(`）判为 `call`。
 * 4. 其余（变量赋值、类型标注、`typeof X`、对象属性读写等）一律 `unknown`。
 *
 * 降级路径：worker 不可用、抛错、返回非数组或跨文件结果为空时，`readCrossFileReferencesOrFallback`
 * 回落到现有单文件整词匹配 `readWordOccurrencesInModel`，返回单个当前文件分组，`source: 'local-fallback'`。
 */

import type { editor, IPosition } from 'monaco-editor'

export type ReferenceKind = 'definition' | 'import' | 'call' | 'unknown'

export interface CrossFileReferenceItem {
  /** 1 起行号。 */
  line: number
  /** 1 起列号（UTF-16 code unit，与 Monaco 一致）。 */
  column: number
  /** 所在行去首尾空白后的文本。 */
  snippet: string
  kind: ReferenceKind
}

export interface CrossFileReferenceGroup {
  /** 引用所在文件 URI 字符串（`file://...`）。 */
  uri: string
  /** 该文件对应模型的语言 id（未知时 `'typescript'`）。 */
  languageId: string
  /** 是否光标所在的当前文件。 */
  isCurrentFile: boolean
  items: CrossFileReferenceItem[]
}

export interface CrossFileReferencesResult {
  groups: CrossFileReferenceGroup[]
  totalCount: number
  /** `'ts-worker'` = TS/JS 语言服务跨文件引用；`'local-fallback'` = 单文件整词匹配降级。 */
  source: 'ts-worker' | 'local-fallback'
}

interface ReferenceSpanLike {
  fileName?: unknown
  textSpan?: { start?: unknown; length?: unknown }
  contextSpan?: { start?: unknown; length?: unknown }
  isWriteAccess?: unknown
  isInString?: unknown
}

interface DefinitionSpanLike {
  fileName?: unknown
  textSpan?: { start?: unknown; length?: unknown }
  kind?: unknown
}

export interface TsReferencesWorkerLike {
  getReferencesAtPosition(fileName: string, position: number): Promise<unknown[] | undefined>
  getDefinitionAtPosition?(fileName: string, position: number): Promise<unknown[] | undefined>
}

/** 可注入依赖（单测无需真实 Worker；运行时缺省从 `monaco-editor` 根动态取）。 */
export interface CrossFileReferenceDeps {
  getWorkerForModel: (languageId: 'typescript' | 'javascript', uri: unknown) => Promise<TsReferencesWorkerLike>
  listModels: () => ReadonlyArray<{ uri: { toString(): string; scheme: string }; getValue(): string; isDisposed(): boolean; getLanguageId(): string }>
  getExtraLibs: () => Record<string, { content: string; version: number }>
  /** 可选：按 URI 字符串找已加载的 Monaco 模型（用于把 worker 返回的行列精确映射回 Monaco 模型坐标）。 */
  findModelByUri?: (uri: string) => editor.ITextModel | null
}

function positionInText(text: string, offset: number): { line: number; column: number; lineText: string } {
  const clamped = Math.max(0, Math.min(offset, text.length))
  let line = 1
  let lineStart = 0
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line++
      lineStart = i + 1
    }
  }
  let lineEnd = text.indexOf('\n', lineStart)
  if (lineEnd === -1) lineEnd = text.length
  const rawLine = text.slice(lineStart, lineEnd).replace(/\r$/, '')
  return { line, column: clamped - lineStart + 1, lineText: rawLine }
}

/** 跳过空白与可选链后的下一个字符（用于 call 判定）。 */
function charAfterReference(text: string, endOffset: number): string {
  let i = endOffset
  while (i < text.length && /\s/.test(text[i]!)) i++
  if (text[i] === '?' && text[i + 1] === '.') {
    i += 2
    while (i < text.length && /\s/.test(text[i]!)) i++
  }
  return text[i] ?? ''
}

function classifyKind(
  entry: ReferenceSpanLike,
  definitionKeys: ReadonlySet<string>,
  text: string,
): ReferenceKind {
  const span = entry.textSpan!
  const start = span.start as number
  const length = span.length as number
  const fileName = entry.fileName as string
  if (definitionKeys.has(`${fileName}\0${start}`)) return 'definition'
  if (entry.isInString === true) return 'unknown'
  const ctx = entry.contextSpan
  if (ctx !== undefined && typeof ctx.start === 'number' && typeof ctx.length === 'number') {
    const ctxText = text.slice(ctx.start, ctx.start + ctx.length).trimStart()
    if (/^import(?=\s|\{|\*|[A-Za-z_$])/.test(ctxText)) return 'import'
  } else {
    const { lineText } = positionInText(text, start)
    if (/^\s*import(?=\s|\{|\*|[A-Za-z_$])/.test(lineText)) return 'import'
  }
  return charAfterReference(text, start + length) === '(' ? 'call' : 'unknown'
}

function buildDefinitionKeySet(defs: readonly unknown[] | undefined): Set<string> {
  const keys = new Set<string>()
  for (const raw of defs ?? []) {
    if (raw === null || typeof raw !== 'object') continue
    const d = raw as DefinitionSpanLike
    if (typeof d.fileName !== 'string' || typeof d.textSpan?.start !== 'number') continue
    // `kind === 'script'` 是 import 模块字符串的跳转目标（不是符号声明位置），不作为定义匹配键。
    if (d.kind === 'script') continue
    keys.add(`${d.fileName}\0${d.textSpan.start}`)
  }
  return keys
}

/**
 * 通过 TS/JS worker 读取光标处的跨文件引用（按文件分组 + `kind`）。
 * 非 TS/JS 语言、worker 异常或返回非数组时返回 `null`（由调用方决定回落）。
 */
export async function readCrossFileReferencesAtPosition(
  model: editor.ITextModel,
  position: IPosition,
  deps?: CrossFileReferenceDeps,
): Promise<CrossFileReferencesResult | null> {
  const languageId = model.getLanguageId()
  if (languageId !== 'typescript' && languageId !== 'javascript') return null
  try {
    const d = deps ?? await resolveDefaultDeps(languageId)
    if (d === null) return null
    const offset = model.getOffsetAt(position)
    if (typeof offset !== 'number' || Number.isNaN(offset)) return null
    const worker = await d.getWorkerForModel(languageId, model.uri)
    const rawRefs = await worker.getReferencesAtPosition(model.uri.toString(), offset)
    if (!Array.isArray(rawRefs)) return null

    // 收集可用文本源：Monaco 已打开模型 + extraLibs（`tsWorker` 能查到的文件就来自这两处）。
    const texts = new Map<string, string>()
    const langs = new Map<string, string>()
    for (const m of d.listModels()) {
      if (m.isDisposed()) continue
      const key = m.uri.toString()
      texts.set(key, m.getValue())
      langs.set(key, m.getLanguageId())
    }
    try {
      const extra = d.getExtraLibs() ?? {}
      for (const [key, lib] of Object.entries(extra)) {
        if (!texts.has(key) && typeof lib?.content === 'string') texts.set(key, lib.content)
      }
    } catch { /* getExtraLibs 缺席时只靠已打开模型 */ }

    let defs: unknown[] | undefined
    if (typeof worker.getDefinitionAtPosition === 'function') {
      try {
        defs = await worker.getDefinitionAtPosition(model.uri.toString(), offset)
      } catch {
        defs = undefined
      }
    }
    const defKeys = buildDefinitionKeySet(defs)
    const currentUri = model.uri.toString()
    const grouped = new Map<string, CrossFileReferenceItem[]>()
    const order: string[] = []

    for (const raw of rawRefs) {
      if (raw === null || typeof raw !== 'object') continue
      const entry = raw as ReferenceSpanLike
      if (typeof entry.fileName !== 'string' || entry.fileName === '') continue
      const span = entry.textSpan
      if (span === undefined || typeof span.start !== 'number' || typeof span.length !== 'number' || span.length <= 0) continue
      const text = texts.get(entry.fileName)
      if (text === undefined) continue
      let posInfo: { line: number; column: number; lineText: string }
      const loadedModel = deps?.findModelByUri?.(entry.fileName) ?? (entry.fileName === currentUri ? model : null)
      if (loadedModel !== null && !loadedModel.isDisposed()) {
        const p = loadedModel.getPositionAt(span.start)
        posInfo = { line: p.lineNumber, column: p.column, lineText: loadedModel.getLineContent(p.lineNumber) }
      } else {
        posInfo = positionInText(text, span.start)
      }
      const item: CrossFileReferenceItem = {
        line: posInfo.line,
        column: posInfo.column,
        snippet: posInfo.lineText.trim(),
        kind: classifyKind(entry, defKeys, text),
      }
      let bucket = grouped.get(entry.fileName)
      if (bucket === undefined) {
        bucket = []
        grouped.set(entry.fileName, bucket)
        order.push(entry.fileName)
      }
      // 同一位置同一 kind 去重（TS 某些场景对同一标识符返回别名重复项）。
      if (!bucket.some(b => b.line === item.line && b.column === item.column && b.kind === item.kind)) {
        bucket.push(item)
      }
    }

    // 当前文件排第一组，其余按路径稳定字典序排列，组内按行/列排序。
    order.sort((a, b) => (a === currentUri ? -1 : b === currentUri ? 1 : a.localeCompare(b)))
    const groups: CrossFileReferenceGroup[] = []
    let totalCount = 0
    for (const uri of order) {
      const items = (grouped.get(uri) ?? []).sort((a, b) => a.line - b.line || a.column - b.column)
      if (items.length === 0) continue
      totalCount += items.length
      groups.push({
        uri,
        languageId: langs.get(uri) ?? 'typescript',
        isCurrentFile: uri === currentUri,
        items,
      })
    }
    return { groups, totalCount, source: 'ts-worker' }
  } catch {
    return null
  }
}

/** 默认运行时依赖：动态 import `monaco-editor` 根（与 breadcrumb-nav.ts 同 seed，不产生额外模块表项）。 */
async function resolveDefaultDeps(languageId: 'typescript' | 'javascript'): Promise<CrossFileReferenceDeps | null> {
  try {
    const monaco = await import('monaco-editor')
    const workerNs = monaco.typescript
    const getWorker = languageId === 'typescript' ? workerNs.getTypeScriptWorker : workerNs.getJavaScriptWorker
    return {
      getWorkerForModel: async (_lang, uri) => await (await getWorker())(uri as never) as unknown as TsReferencesWorkerLike,
      listModels: () => monaco.editor.getModels(),
      getExtraLibs: () => {
        try { return workerNs.typescriptDefaults.getExtraLibs() } catch { return {} }
      },
      findModelByUri: (uri) => monaco.editor.getModels().find(m => !m.isDisposed() && m.uri.toString() === uri) ?? null,
    }
  } catch {
    return null
  }
}

/**
 * 带降级的读取入口：优先返回 TS worker 的跨文件分组引用；worker 不可用或返回 null 时，
 * 回落到现有单文件整词匹配 `readWordOccurrencesInModel`（单文件分组、`kind: 'unknown'`），
 * 保证参考浏览器始终有数据源可用。
 */
export async function readCrossFileReferencesOrFallback(
  model: editor.ITextModel,
  position: IPosition,
  deps?: CrossFileReferenceDeps,
): Promise<CrossFileReferencesResult> {
  const cross = await readCrossFileReferencesAtPosition(model, position, deps)
  if (cross !== null && cross.groups.length > 0) return cross
  // 降级组复用 breadcrumb-nav 的既有单文件整词逻辑（函数内延迟引用避免循环依赖）。
  const { readWordOccurrencesInModel } = await import('./breadcrumb-nav.ts')
  const local = readWordOccurrencesInModel(model, position).map(item => ({ ...item, kind: 'unknown' as const }))
  return {
    groups: [{
      uri: model.uri.toString(),
      languageId: model.getLanguageId(),
      isCurrentFile: true,
      items: local,
    }],
    totalCount: local.length,
    source: 'local-fallback',
  }
}
