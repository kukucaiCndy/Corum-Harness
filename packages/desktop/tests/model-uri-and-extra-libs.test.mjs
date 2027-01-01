/**
 * S9 跨文件引用基础设施纯逻辑单测（node --test）：
 * - `model-uri.ts`：三平台 `file://` URI 路径换算、非磁盘 scheme 排除、`modelCache` 键源码守卫；
 * - `ts-extra-libs.ts`：文件数 / 单文件字节 / 总字节 / 墙钟四重上限、忽略规则、磁盘变更同步
 *   （修改更新 / 删除 dispose）、与已打开 model 去重、`corum/file/changed` 网关帧解析。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgDir = fileURLToPath(new URL('..', import.meta.url))
const {
  resolveModelFsPath,
  createModelUri,
  joinProjectFilePath,
} = await import('../lib/types/client/editor/model-uri.js')
const {
  ProjectExtraLibSync,
  EXTRA_LIB_MAX_FILES,
  EXTRA_LIB_MAX_FILE_BYTES,
  EXTRA_LIB_MAX_TOTAL_BYTES,
  EXTRA_LIB_TIME_BUDGET_MS,
  EXTRA_LIB_IGNORED_DIR_NAMES,
  isIgnoredDirName,
  isIgnoredFileName,
  absolutePathForWorkspaceFile,
  normalizeWorkspaceRelPath,
  subscribeFileChangedViaGateway,
} = await import('../lib/types/client/editor/ts-extra-libs.js')

/** 与 Monaco `Uri.file`（uri.js:243-265）一致的纯字符串模拟：归一 `\`、UNC authority、百分号编码。 */
function fakeUriFactory() {
  return {
    file(p) {
      let normalized = p.replace(/\\/g, '/')
      let authority = ''
      if (normalized.startsWith('//')) {
        const idx = normalized.indexOf('/', 2)
        if (idx === -1) { authority = normalized.slice(2); normalized = '/' }
        else { authority = normalized.slice(2, idx); normalized = normalized.slice(idx) || '/' }
      }
      const encodedPath = normalized.split('/').map(seg => encodeURIComponent(seg).replace(/%3A/gi, ':')).join('/')
      const str = `file://${authority}${encodedPath.startsWith('/') ? '' : '/'}${encodedPath}`
      return { toString: () => str, scheme: 'file' }
    },
  }
}

test('S9 上限常量显式且保守', () => {
  assert.equal(EXTRA_LIB_MAX_FILES, 2000)
  assert.equal(EXTRA_LIB_MAX_FILE_BYTES, 1024 * 1024)
  assert.equal(EXTRA_LIB_MAX_TOTAL_BYTES, 32 * 1024 * 1024)
  assert.equal(EXTRA_LIB_TIME_BUDGET_MS, 10_000)
  assert.deepEqual([...EXTRA_LIB_IGNORED_DIR_NAMES].sort(), ['build', 'dist', 'lib', 'node_modules'])
})

test('resolveModelFsPath 三平台拼接与特殊 scheme 排除', () => {
  assert.equal(resolveModelFsPath('/Users/k/p', '/src/index.ts'), '/Users/k/p/src/index.ts')
  assert.equal(resolveModelFsPath('/Users/k/p/', 'src/index.ts'), '/Users/k/p/src/index.ts')
  assert.equal(resolveModelFsPath('C:/Users/k/p', '/src/index.ts'), 'C:/Users/k/p/src/index.ts')
  assert.equal(resolveModelFsPath('c:/users/k/p', 'src/a.ts'), 'c:/users/k/p/src/a.ts')
  assert.equal(absolutePathForWorkspaceFile('C:\\Users\\k\\p', '\\src\\a.ts'), 'C:/Users/k/p/src/a.ts')
  assert.equal(normalizeWorkspaceRelPath('src\\a.ts'), '/src/a.ts')
  assert.equal(joinProjectFilePath('/', '/src/a.ts'), '/src/a.ts')
  assert.equal(resolveModelFsPath('//server/share/proj', '/src/a.ts'), '//server/share/proj/src/a.ts')
  for (const special of ['untitled://1', 'diff://a', 'reviewdiff://b', 'corum-preview://uuid/a.ts']) {
    assert.equal(resolveModelFsPath('/Users/k/p', special), null)
  }
})

test('createModelUri 产出 file:// 且保留空格/特殊字符编码、Windows UNC 形态正确', () => {
  const factory = fakeUriFactory()
  const posix = createModelUri(factory, '/Users/k/a b/proj', '/src/service.ts')
  assert.equal(posix.toString(), 'file:///Users/k/a%20b/proj/src/service.ts')
  assert.equal(posix.scheme, 'file')
  const win = createModelUri(factory, 'c:/users/k/proj', '/src/a.ts')
  assert.equal(win.toString(), 'file:///c:/users/k/proj/src/a.ts')
  const unc = createModelUri(factory, '//server/share/proj', '/src/a.ts')
  assert.equal(unc.toString(), 'file://server/share/proj/src/a.ts')
  assert.equal(createModelUri(factory, '/Users/k/p', 'untitled://1'), null)
})

test('MonacoEditor.tsx 源码守卫：modelCache 键含 \\0 未变、createModel 传第三参 uri、TS 配置已设', () => {
  const src = readFileSync(join(pkgDir, 'src/client/editor/MonacoEditor.tsx'), 'utf8')
  assert.ok(src.includes('const modelPath = `${modelScope}\\0${file.path}`'), 'modelPath 仍为 `${modelScope}\\0${file.path}`')
  assert.ok(src.includes('const cached = modelCache.get(file.path)'), 'acquireModel 仍按传入 path（即 modelPath）查缓存')
  assert.ok(src.includes('path: modelPath,'), '传给 acquireModel 的缓存键仍是 modelPath')
  assert.equal((src.match(/editor\.createModel\(file\.value, file\.language, uri\)/g) ?? []).length, 2, '新建与语言重建两个 createModel 均传 uri')
  assert.ok(src.includes('defaults.setEagerModelSync(true)'))
  assert.ok(src.includes('...defaults.getCompilerOptions(),'))
  assert.ok(src.includes('moduleResolution: typescript.ModuleResolutionKind.NodeJs,'))
  assert.ok(!src.includes('javascriptDefaults.set'))
})

function makeTreeHarness(tree, opts = {}) {
  // tree: { '/src/a.ts': 'content', '/node_modules/x.ts': '...' }
  const listedDirs = []
  const readPaths = []
  const added = [] // { content, uri, disposedCount }
  const liveByUri = new Map()
  let changesListener = null
  const defaults = {
    addExtraLib(content, uri) {
      const entry = { content, uri, disposeCalls: 0 }
      added.push(entry)
      const prev = liveByUri.get(uri)
      if (prev !== undefined) prev.disposeCalls++
      liveByUri.set(uri, entry)
      return {
        dispose: () => {
          entry.disposeCalls++
          if (liveByUri.get(uri) === entry) liveByUri.delete(uri)
        },
      }
    },
  }
  const deps = {
    projectRoot: opts.projectRoot ?? '/proj',
    uriFactory: fakeUriFactory(),
    defaults: () => (opts.defaultsNull ? null : defaults),
    listDir: async (rel) => {
      listedDirs.push(rel)
      const prefix = rel === '/' ? '' : rel
      const children = new Map()
      for (const key of Object.keys(tree)) {
        if (!key.startsWith(prefix + '/') && !(rel === '/' && key.startsWith('/'))) continue
        const rest = key.slice(prefix.length + 1)
        if (rest === '') continue
        const [head, ...tail] = rest.split('/')
        const isDir = tail.length > 0
        if (!children.has(head)) children.set(head, isDir ? 'dir' : 'file')
      }
      return { entries: [...children.entries()].map(([name, type]) => ({ name, type })) }
    },
    readFile: async (rel) => {
      readPaths.push(rel)
      return tree[rel] ?? null
    },
    subscribeChanges: (listener) => {
      changesListener = listener
      return () => { changesListener = null }
    },
    ...opts.extraDeps,
  }
  return {
    deps,
    added,
    liveByUri,
    listedDirs,
    readPaths,
    emitPush: (changes) => { changesListener?.(changes) },
    pushListenerActive: () => changesListener !== null,
  }
}

test('忽略规则：node_modules / dist / build / lib / 点开头目录与文件均不扫描不读取', async () => {
  assert.ok(isIgnoredDirName('.git'))
  assert.ok(isIgnoredDirName('node_modules'))
  assert.ok(!isIgnoredDirName('src'))
  assert.ok(isIgnoredFileName('.hidden.ts'))
  assert.ok(isIgnoredFileName('readme.md'))
  assert.ok(!isIgnoredFileName('types.d.ts'))
  assert.ok(!isIgnoredFileName('comp.tsx'))

  const h = makeTreeHarness({
    '/src/keep.ts': 'export const k = 1',
    '/src/.hidden.ts': 'export const h = 1',
    '/src/readme.md': '# hi',
    '/node_modules/pkg/index.ts': 'export const nm = 1',
    '/dist/out.ts': 'export const d = 1',
    '/build/out.ts': 'export const b = 1',
    '/lib/out.ts': 'export const l = 1',
    '/.git/config.ts': 'export const g = 1',
    '/.cache/x.ts': 'export const c = 1',
  })
  const sync = new ProjectExtraLibSync(h.deps)
  await sync.scan()
  assert.equal(sync.size, 1)
  assert.deepEqual(sync.activeLibUris(), ['file:///proj/src/keep.ts'])
  for (const listed of h.listedDirs) {
    for (const seg of listed.split('/')) assert.ok(!['node_modules', 'dist', 'build', 'lib'].includes(seg) && !seg.startsWith('.') || seg === '', `unexpected listed dir ${listed}`)
  }
  sync.dispose()
  assert.equal(sync.size, 0)
  assert.equal(h.liveByUri.size, 0)
})

test('磁盘变更同步：改文件 → extraLib 更新；删文件 → 移除；rename 无扩展名/忽略文件安全处理', async () => {
  const tree = { '/src/service.ts': 'export const v = 1' }
  const h = makeTreeHarness(tree)
  const sync = new ProjectExtraLibSync(h.deps)
  await sync.scan()
  assert.equal(sync.size, 1)
  const uri = 'file:///proj/src/service.ts'

  // 修改文件
  tree['/src/service.ts'] = 'export const v = 2\nexport const added = 3'
  await sync.applyChanges([{ path: '/src/service.ts', kind: 'change' }])
  assert.equal(sync.size, 1)
  assert.equal(h.liveByUri.get(uri)?.content, 'export const v = 2\nexport const added = 3')

  // Windows 分隔符路径的变更帧
  tree['/src/winonly.ts'] = 'export const w = 1'
  await sync.applyChanges([{ path: '\\src\\winonly.ts', kind: 'change' }])
  assert.equal(h.liveByUri.get('file:///proj/src/winonly.ts')?.content, 'export const w = 1')

  // 删除文件（磁盘 readFile 返回 null）
  delete tree['/src/service.ts']
  await sync.applyChanges([{ path: '/src/service.ts', kind: 'rename' }])
  assert.equal(h.liveByUri.has(uri), false)
  assert.deepEqual(sync.activeLibUris(), ['file:///proj/src/winonly.ts'])

  // 被忽略目录内的新增文件不注入
  await sync.applyChanges([{ path: '/node_modules/new.ts', kind: 'change' }])
  assert.equal(sync.activeLibUris().length, 1)
  sync.dispose()
})

test('订阅推送帧回调 applyChanges：监听器收到 push 帧即同步', async () => {
  const tree = { '/src/a.ts': 'export const a = 1' }
  const h = makeTreeHarness(tree)
  const sync = new ProjectExtraLibSync(h.deps)
  sync.start()
  await new Promise(r => setTimeout(r, 10))
  assert.equal(sync.size, 1)
  tree['/src/b.ts'] = 'export const b = 2'
  h.emitPush([{ path: '/src/b.ts', kind: 'change' }])
  await new Promise(r => setTimeout(r, 10))
  assert.equal(h.liveByUri.get('file:///proj/src/b.ts')?.content, 'export const b = 2')
  sync.dispose()
  assert.equal(h.pushListenerActive(), false)
})

test('四重上限：文件数 / 单文件字节 / 总字节 / 墙钟预算均生效', async () => {
  // 文件数上限
  const many = {}
  for (let i = 0; i < 10; i++) many[`/src/f${String(i).padStart(2, '0')}.ts`] = `export const f${i} = 1`
  const hCount = makeTreeHarness(many)
  const sCount = new ProjectExtraLibSync({ ...hCount.deps, limits: { maxFiles: 3, maxFileBytes: 1 << 20, maxTotalBytes: 1 << 24, timeBudgetMs: 10_000 } })
  await sCount.scan()
  assert.equal(sCount.size, 3)
  sCount.dispose()

  // 单文件大小上限
  const hSize = makeTreeHarness({ '/src/small.ts': 'abc', '/src/big.ts': 'x'.repeat(5000) })
  const sSize = new ProjectExtraLibSync({ ...hSize.deps, limits: { maxFiles: 100, maxFileBytes: 1024, maxTotalBytes: 1 << 24, timeBudgetMs: 10_000 } })
  await sSize.scan()
  assert.equal(sSize.size, 1)
  assert.deepEqual(sSize.activeLibUris(), ['file:///proj/src/small.ts'])
  sSize.dispose()

  // 总字节上限
  const hTotal = makeTreeHarness({ '/src/a.ts': 'x'.repeat(600), '/src/b.ts': 'y'.repeat(600), '/src/c.ts': 'z'.repeat(600) })
  const sTotal = new ProjectExtraLibSync({ ...hTotal.deps, limits: { maxFiles: 100, maxFileBytes: 1024, maxTotalBytes: 1000, timeBudgetMs: 10_000 } })
  await sTotal.scan()
  assert.equal(sTotal.size, 1)
  sTotal.dispose()

  // 墙钟预算（每次 now() 调用推进 2000ms，预算 3000ms ⇒ 读不了全部文件）
  let tick = 0
  const nowFn = () => { tick += 2000; return tick }
  const hTime = makeTreeHarness({ '/src/a.ts': 'a', '/src/b.ts': 'b', '/src/c.ts': 'c' }, { extraDeps: { now: nowFn } })
  const sTime = new ProjectExtraLibSync({ ...hTime.deps, limits: {
    maxFiles: 100, maxFileBytes: 1024, maxTotalBytes: 1 << 24, timeBudgetMs: 3000,
  } })
  await sTime.scan()
  assert.ok(sTime.size < 3, `墙钟上限应提前停止，实际注入了 ${sTime.size} 个`)
  sTime.dispose()
})

test('去重：已打开 model 的文件不注入 extraLib；model 创建/销毁时 extraLib 随之移除/回补', async () => {
  const h = makeTreeHarness({
    '/src/service.ts': 'export function createService() {}',
    '/src/unopened.ts': 'export const u = 1',
  })
  const sync = new ProjectExtraLibSync(h.deps)
  const serviceUri = 'file:///proj/src/service.ts'
  // 在 scan 前已打开 tab
  sync.onModelCreated(serviceUri)
  await sync.scan()
  assert.equal(sync.size, 1)
  assert.deepEqual(sync.activeLibUris(), ['file:///proj/src/unopened.ts'])

  // 关闭 model（tab 关闭模型 dispose）→ 回补 extraLib
  sync.onModelDisposed(serviceUri)
  assert.equal(sync.size, 2)
  assert.ok(sync.activeLibUris().includes(serviceUri))

  // 重新打开 tab（model 创建）→ 移除 extraLib，避免重复
  sync.onModelCreated(serviceUri)
  assert.deepEqual(sync.activeLibUris(), ['file:///proj/src/unopened.ts'])
  sync.dispose()
})

test('typescriptDefaults 缺失或抛错时静默降级（不抛错）', async () => {
  const h = makeTreeHarness({ '/src/a.ts': 'export const a = 1' }, { defaultsNull: true })
  const sync = new ProjectExtraLibSync(h.deps)
  await sync.scan()
  assert.equal(sync.size, 0) // handle 为 null 即未实际注入
  await sync.applyChanges([{ path: '/src/a.ts', kind: 'change' }])
  sync.dispose()

  const throwing = makeTreeHarness({ '/src/a.ts': 'export const a = 1' }, {
    defaultsNull: false,
  })
  throwing.deps.defaults = () => ({ addExtraLib() { throw new Error('boom') } })
  const s2 = new ProjectExtraLibSync(throwing.deps)
  await s2.scan()
  assert.equal(s2.size, 0)
  s2.dispose()
})

test('subscribeFileChangedViaGateway 解析 `$events` emit 帧（含数组/单对象 args）且不崩坏帧', () => {
  const frames = []
  const listeners = new Map()
  const fakeSocket = {
    readyState: 1,
    sent: [],
    send(data) { this.sent.push(JSON.parse(data)) },
    close() { this.readyState = 3 },
    addEventListener(type, cb) { listeners.set(type, cb) },
    removeEventListener(type) { listeners.delete(type) },
  }
  const dispose = subscribeFileChangedViaGateway(ch => frames.push(ch), () => fakeSocket)
  assert.equal(fakeSocket.sent.length, 1)
  assert.equal(fakeSocket.sent[0].type, 'open')
  assert.equal(fakeSocket.sent[0].endpoint, '$events')
  const streamId = fakeSocket.sent[0].streamId

  const push = (value) => listeners.get('message')({ data: JSON.stringify({ type: 'item', streamId, value }) })
  push({ type: 'emit', event: 'other/event', args: [{ changes: [{ path: '/a.ts', kind: 'change' }] }] })
  assert.equal(frames.length, 0)
  push({ type: 'emit', event: 'corum/file/changed', args: [{ changes: [{ path: '/src/a.ts', kind: 'change' }, { path: '/src/b.ts', kind: 'rename' }] }] })
  push({ type: 'emit', event: 'corum/file/changed', args: { changes: [{ path: '/src/c.ts', kind: 'change' }] } })
  assert.equal(frames.length, 2)
  assert.deepEqual(frames[0], [{ path: '/src/a.ts', kind: 'change' }, { path: '/src/b.ts', kind: 'rename' }])
  assert.deepEqual(frames[1], [{ path: '/src/c.ts', kind: 'change' }])
  dispose()
  assert.equal(listeners.size, 0)
})
