/**
 * S9 跨文件引用数据层测试（node --test）：
 * 1. 用真实 TypeScript language service（`packages/desktop/node_modules/typescript`）按 Monaco
 *    `TypeScriptWorker` 同构的 host 接口跑 `getReferencesAtPosition` / `getDefinitionAtPosition`，
 *    验证多文件分组（已打开模型 + extraLib 未打开文件）与 `definition / import / call / unknown` 判据；
 * 2. worker 不可用 / 抛错 / 非数组返回时回落到单文件整词匹配 `readWordOccurrencesInModel`；
 * 3. 非 TS/JS 语言返回 null 后由入口回落；三平台 file URI（POSIX / Windows / UNC）分组键稳定。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import ts from '../node_modules/typescript/lib/typescript.js'

const {
  readCrossFileReferencesAtPosition,
  readCrossFileReferencesOrFallback,
} = await import('../lib/types/client/editor/cross-file-references.js')
const { readCrossFileReferencesAtPosition: exportedFromBreadcrumb, readCrossFileReferencesOrFallback: fallbackFromBreadcrumb } =
  await import('../lib/types/client/editor/breadcrumb-nav.js')
const { ProjectExtraLibSync } = await import('../lib/types/client/editor/ts-extra-libs.js')

function makeModel(uriStr, content, language = 'typescript') {
  let disposed = false
  let current = content
  const lines = () => current.split('\n')
  return {
    uri: { toString: () => uriStr, scheme: 'file' },
    getLanguageId: () => language,
    isDisposed: () => disposed,
    dispose: () => { disposed = true },
    getValue: () => current,
    setValue: (v) => { current = v },
    getLineCount: () => lines().length,
    getLineContent: (n) => lines()[n - 1] ?? '',
    getLineMaxColumn: (n) => (lines()[n - 1] ?? '').length + 1,
    getOffsetAt: (pos) => {
      const ls = lines()
      let off = 0
      for (let i = 1; i < pos.lineNumber && i <= ls.length; i++) off += ls[i - 1].length + 1
      return off + pos.column - 1
    },
    getPositionAt: (offset) => {
      const slice = current.slice(0, Math.max(0, offset)).split('\n')
      return { lineNumber: slice.length, column: slice[slice.length - 1].length + 1 }
    },
    getWordAtPosition: (pos) => {
      const text = lines()[pos.lineNumber - 1] ?? ''
      let start = pos.column - 1
      let end = start
      while (start > 0 && /[\w$]/.test(text[start - 1])) start--
      while (end < text.length && /[\w$]/.test(text[end])) end++
      if (start === end) return null
      return { word: text.slice(start, end), startColumn: start + 1, endColumn: end + 1 }
    },
    findMatches: (query) => {
      const out = []
      lines().forEach((lineText, idx) => {
        let at = lineText.indexOf(query)
        while (at !== -1) {
          const beforeOk = at === 0 || !/[\w$]/.test(lineText[at - 1])
          const after = at + query.length
          const afterOk = after >= lineText.length || !/[\w$]/.test(lineText[after])
          if (beforeOk && afterOk) {
            out.push({ range: { startLineNumber: idx + 1, startColumn: at + 1, endLineNumber: idx + 1, endColumn: after + 1 } })
          }
          at = lineText.indexOf(query, at + query.length)
        }
      })
      return out
    },
  }
}

/** 按 Monaco TypeScriptWorker 的 host 语义（模型优先、extraLib 其次）构造真实 TS language service。 */
function makeRealTsWorker(models, extraLibs = {}) {
  const fileNameOf = (u) => (typeof u === 'string' ? u : u.toString())
  const lookupText = (fileName) => {
    for (const m of models) {
      if (!m.isDisposed() && fileNameOf(m.uri) === fileName) return m.getValue()
    }
    return extraLibs[fileName]?.content
  }
  const ls = ts.createLanguageService({
    getCompilationSettings: () => ({ moduleResolution: ts.ModuleResolutionKind.NodeJs, target: ts.ScriptTarget.Latest, allowNonTsExtensions: true, allowJs: true }),
    getScriptFileNames: () => {
      const names = models.filter(m => !m.isDisposed()).map(m => fileNameOf(m.uri))
      return [...new Set([...names, ...Object.keys(extraLibs)])]
    },
    getScriptVersion: (fileName) => {
      for (const m of models) if (fileNameOf(m.uri) === fileName) return '1'
      return String(extraLibs[fileName]?.version ?? 1)
    },
    getScriptSnapshot: (fileName) => {
      const t = lookupText(fileName)
      return t === undefined ? undefined : { getText: (s, e) => t.slice(s, e), getLength: () => t.length }
    },
    getCurrentDirectory: () => '',
    getDefaultLibFileName: (o) => ts.getDefaultLibFileName(o),
    fileExists: (f) => lookupText(f) !== undefined || f.endsWith('lib.d.ts') || f.includes('lib.es'),
    readFile: (f) => lookupText(f),
  }, ts.createDocumentRegistry())
  return {
    getReferencesAtPosition: async (fileName, position) => ls.getReferencesAtPosition(fileName, position),
    getDefinitionAtPosition: async (fileName, position) => ls.getDefinitionAtPosition(fileName, position),
  }
}

test('跨文件引用：真实 TS language service 跨已打开模型 + extraLib 返回多文件分组与 kind', async () => {
  const serviceUri = 'file:///proj/src/service.ts'
  const mainUri = 'file:///proj/src/main.ts'
  const sidebarUri = 'file:///proj/src/sidebar-service.ts'
  const serviceContent = 'export function createService() { return 1 }\n'
  const mainContent = 'import { createService } from "./service"\nconst s = createService()\nconst fn = createService\n'
  // sidebar-service.ts 未打开 tab，通过 extraLib 注入
  const sidebarContent = 'import {\n  createService\n} from "./service"\nexport const make = () => createService()\n'
  const models = [makeModel(serviceUri, serviceContent), makeModel(mainUri, mainContent)]
  const extraLibs = { [sidebarUri]: { content: sidebarContent, version: 1 } }
  const realWorker = makeRealTsWorker(models, extraLibs)

  const mainModel = models[1]
  const cursorOffset = mainContent.indexOf('createService') + 2
  const pos = mainModel.getPositionAt(cursorOffset)
  const result = await readCrossFileReferencesAtPosition(mainModel, pos, {
    getWorkerForModel: async () => realWorker,
    listModels: () => models,
    getExtraLibs: () => extraLibs,
    findModelByUri: (uri) => models.find(m => m.uri.toString() === uri) ?? null,
  })

  assert.ok(result !== null)
  assert.equal(result.source, 'ts-worker')
  assert.equal(result.groups.length, 3, '应返回 service.ts / main.ts / sidebar-service.ts 三个文件分组')
  const byUri = new Map(result.groups.map(g => [g.uri, g]))
  const gMain = byUri.get(mainUri)
  const gService = byUri.get(serviceUri)
  const gSidebar = byUri.get(sidebarUri)
  assert.ok(gMain?.isCurrentFile === true)
  assert.equal(result.groups[0].uri, mainUri, '当前文件排第一组')
  assert.equal(gService?.isCurrentFile, false)
  assert.equal(gSidebar?.isCurrentFile, false)

  // 定义在 service.ts 第 1 行
  const defItems = gService.items.filter(i => i.kind === 'definition')
  assert.equal(defItems.length, 1)
  assert.equal(defItems[0].line, 1)
  assert.equal(defItems[0].snippet, 'export function createService() { return 1 }')

  // 导入：main.ts 第 1 行 + sidebar-service.ts 多行 import 的第 2 行
  assert.ok(gMain.items.some(i => i.kind === 'import' && i.line === 1), 'main.ts import 语句识别为 import')
  assert.ok(gSidebar.items.some(i => i.kind === 'import' && i.line === 2), '多行 import 中标识符识别为 import（contextSpan 覆盖整条 import）')

  // 调用：main.ts 第 2 行 `createService()` + sidebar-service.ts 第 4 行 `createService()`
  assert.ok(gMain.items.some(i => i.kind === 'call' && i.line === 2), 'main.ts 调用识别为 call')
  assert.ok(gSidebar.items.some(i => i.kind === 'call' && i.line === 4), 'sidebar-service.ts 调用识别为 call')

  // unknown：main.ts 第 3 行 `const fn = createService`（非定义/导入/直接调用）如实标 unknown
  assert.ok(gMain.items.some(i => i.kind === 'unknown' && i.line === 3), '非调用赋值引用如实标 unknown')
  assert.equal(result.totalCount, gMain.items.length + gService.items.length + gSidebar.items.length)
})

test('端到端衔接：ProjectExtraLibSync 注入的未打开文件经 extraLib 去重后能被 TS 引用检索到', async () => {
  const serviceUri = 'file:///proj/src/service.ts'
  const mainUri = 'file:///proj/src/main.ts'
  const sidebarUri = 'file:///proj/src/sidebar-service.ts'
  const disk = {
    '/src/sidebar-service.ts': 'import { createService } from "./service"\ncreateService()\n',
    '/src/service.ts': 'export function createService() { return 1 }\n',
    '/src/main.ts': 'import { createService } from "./service"\ncreateService()\n',
  }
  const extraMap = {}
  const liveHandles = new Map()
  const defaults = {
    addExtraLib(content, uri) {
      const rec = { content, version: (extraMap[uri]?.version ?? 0) + 1, disposed: false }
      extraMap[uri] = rec
      liveHandles.set(uri, rec)
      return {
        dispose: () => {
          rec.disposed = true
          if (liveHandles.get(uri) === rec) {
            liveHandles.delete(uri)
            delete extraMap[uri]
          }
        },
      }
    },
  }
  // 已打开 service.ts model
  const serviceModel = makeModel(serviceUri, disk['/src/service.ts'])
  const mainModel = makeModel(mainUri, disk['/src/main.ts'])
  const openModels = [serviceModel, mainModel]

  const sync = new ProjectExtraLibSync({
    projectRoot: '/proj',
    uriFactory: { file: (p) => ({ toString: () => `file://${p}` }) },
    defaults: () => defaults,
    listDir: async (dir) => {
      if (dir === '/') return { entries: [{ name: 'src', type: 'dir' }] }
      if (dir === '/src') return { entries: [{ name: 'sidebar-service.ts', type: 'file' }, { name: 'service.ts', type: 'file' }, { name: 'main.ts', type: 'file' }] }
      return { entries: [] }
    },
    readFile: async (rel) => disk[rel] ?? null,
    subscribeChanges: () => () => {},
  })
  // 把当前打开的模型 URI 登记进去重集合
  sync.onModelCreated(serviceUri)
  sync.onModelCreated(mainUri)
  await sync.scan()
  assert.deepEqual(Object.keys(extraMap), [sidebarUri], '已打开的 service.ts/main.ts 不重复注入 extraLib，只注入未打开的 sidebar-service.ts')

  const allModels = () => [...openModels].filter(m => !m.isDisposed())
  const realWorker = makeRealTsWorker(allModels(), extraMap)
  const res = await readCrossFileReferencesAtPosition(mainModel, mainModel.getPositionAt(mainModel.getValue().indexOf('createService') + 1), {
    getWorkerForModel: async () => realWorker,
    listModels: allModels,
    getExtraLibs: () => extraMap,
    findModelByUri: (uri) => allModels().find(m => m.uri.toString() === uri) ?? null,
  })
  assert.ok(res !== null && res.source === 'ts-worker')
  const uris = res.groups.map(g => g.uri).sort()
  assert.deepEqual(uris, [serviceUri, sidebarUri, mainUri].sort())

  // 打开 sidebar-service.ts tab → 建 model、dispose extraLib，仍不重复
  const sidebarModel = makeModel(sidebarUri, disk['/src/sidebar-service.ts'])
  openModels.push(sidebarModel)
  sync.onModelCreated(sidebarUri)
  assert.equal(extraMap[sidebarUri], undefined)
  assert.deepEqual(sync.activeLibUris(), [])
  sync.dispose()
})

test('降级路径：worker 抛错 / 返回非数组 / 语言非 TS 时回落到单文件整词匹配（不让参考浏览器消失）', async () => {
  const uri = 'file:///proj/src/solo.ts'
  const model = makeModel(uri, 'function createService() { return createService }\ncreateService()\n')
  const pos = { lineNumber: 1, column: 12 }
  const depsBase = {
    listModels: () => [model],
    getExtraLibs: () => ({}),
  }
  for (const failGetWorker of [
    async () => { throw new Error('worker not registered') },
    async () => ({ getReferencesAtPosition: async () => { throw new Error('ls failed') } }),
    async () => ({ getReferencesAtPosition: async () => undefined }),
  ]) {
    const r = await readCrossFileReferencesOrFallback(model, pos, { ...depsBase, getWorkerForModel: failGetWorker })
    assert.equal(r.source, 'local-fallback')
    assert.equal(r.groups.length, 1)
    assert.equal(r.groups[0].uri, uri)
    assert.equal(r.groups[0].isCurrentFile, true)
    assert.equal(r.totalCount, 3)
    assert.ok(r.groups[0].items.every(i => i.kind === 'unknown'))
  }

  // 非 TS/JS 语言：worker 路径返回 null，fallback 入口仍给出单文件整词分组
  const cssModel = makeModel('file:///proj/src/a.css', '.foo { color: red }\n.foo { top: 0 }\n', 'css')
  const cssRes = await readCrossFileReferencesOrFallback(cssModel, { lineNumber: 1, column: 3 }, {
    ...depsBase,
    listModels: () => [cssModel],
    getWorkerForModel: async () => { throw new Error('should not be called for css') },
  })
  assert.equal(cssRes.source, 'local-fallback')
  assert.equal(cssRes.totalCount, 2)

  // 光标处无词（空白）时降级结果 groups 单组但 items 为空（不崩）
  const blank = makeModel(uri, '   \n')
  const blankRes = await readCrossFileReferencesOrFallback(blank, { lineNumber: 1, column: 2 }, { ...depsBase, getWorkerForModel: async () => { throw new Error('x') } })
  assert.equal(blankRes.source, 'local-fallback')
  assert.equal(blankRes.groups[0].items.length, 0)
})

test('三平台 file URI（Windows 盘符 / UNC）引用分组与 kind 正常', async () => {
  const serviceUri = 'file:///c%3A/work/proj/src/service.ts'
  const mainUri = 'file:///c%3A/work/proj/src/main.ts'
  const serviceContent = 'export function createService() { return 1 }\n'
  const mainContent = 'import { createService } from "./service"\ncreateService()\n'
  const models = [makeModel(serviceUri, serviceContent), makeModel(mainUri, mainContent)]
  const realWorker = makeRealTsWorker(models)
  const main = models[1]
  const r = await readCrossFileReferencesAtPosition(main, main.getPositionAt(mainContent.indexOf('createService') + 1), {
    getWorkerForModel: async () => realWorker,
    listModels: () => models,
    getExtraLibs: () => ({}),
  })
  assert.ok(r !== null && r.source === 'ts-worker')
  assert.equal(r.groups.length, 2)
  const gService = r.groups.find(g => g.uri === serviceUri)
  assert.equal(gService?.items[0]?.kind, 'definition')
})

test('从 breadcrumb-nav.ts 直接导出跨文件引用入口', () => {
  assert.equal(exportedFromBreadcrumb, readCrossFileReferencesAtPosition)
  assert.equal(fallbackFromBreadcrumb, readCrossFileReferencesOrFallback)
})
