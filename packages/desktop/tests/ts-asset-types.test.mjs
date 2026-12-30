/**
 * CSS module / CSS 类型声明注入测试（node --test）：
 * 1. 用真实 TypeScript language service（与 Monaco TS worker 同构的 getScriptFileNames / fileExists /
 *    readFile 接口）验证注入 `*.module.css` + `*.css` 声明后，default import 与副作用 CSS 导入
 *    不再产生 TS2307 / TS2882，且 CSS module 的值仍被推导为 `string`（不是 `any`）；
 * 2. 注入声明与 `src/client/css-modules.d.ts` 内容一致，且覆盖 `src/client` 下全部 CSS 导入形态；
 * 3. 源码守卫：`configureTypeScriptWorkerDefaults` 使用固定 filePath + `getExtraLibs` 存在性检查保证幂等。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from '../node_modules/typescript/lib/typescript.js'

const pkgDir = fileURLToPath(new URL('..', import.meta.url))

function readInjectedDeclarationSource() {
  const src = readFileSync(join(pkgDir, 'src/client/editor/MonacoEditor.tsx'), 'utf8')
  const m = src.match(/const assetTypesContent = \[([\s\S]*?)\]\.join\('\\n'\)/)
  assert.ok(m !== null, 'MonacoEditor.tsx 中存在 assetTypesContent 声明数组')
  const lines = [...m[1].matchAll(/^\s*(['"])(.*?)\1,$/gm)].map(x => x[2])
  return { src, content: `${lines.join('\n')}\n` }
}

function collectClientFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectClientFiles(full))
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full)
  }
  return out
}

test('声明内容：与 src/client/css-modules.d.ts 一致，覆盖 client 全部 CSS 导入后缀与形态', () => {
  const { content } = readInjectedDeclarationSource()
  const ambientDts = readFileSync(join(pkgDir, 'src/client/css-modules.d.ts'), 'utf8')
  assert.equal(content.trim(), ambientDts.trim())
  assert.ok(content.includes("declare module '*.module.css' {"))
  assert.ok(content.includes('const classes: Record<string, string>'))
  assert.ok(content.includes('export default classes'))
  assert.ok(content.includes("declare module '*.css'"))

  // 核查本仓 client 源码所有 CSS 导入：只有 default import（`import css from '*.module.css'`）
  // 与副作用导入（`import '@xterm/xterm/css/xterm.css'`），均由上述两条声明覆盖。
  const cssImports = []
  for (const file of collectClientFiles(join(pkgDir, 'src/client'))) {
    const text = readFileSync(file, 'utf8')
    for (const m of text.matchAll(/import\s+([^'";]+?)\s+from\s+['"]([^'"]+\.css)['"]/g)) {
      cssImports.push({ kind: 'default', clause: m[1].trim(), spec: m[2] })
    }
    for (const m of text.matchAll(/import\s+['"]([^'"]+\.css)['"]/g)) {
      cssImports.push({ kind: 'side-effect', spec: m[1] })
    }
  }
  assert.ok(cssImports.length > 0)
  assert.ok(cssImports.some(i => i.kind === 'side-effect' && i.spec.endsWith('.css') && !i.spec.endsWith('.module.css')))
  for (const imp of cssImports) {
    if (imp.kind === 'default') {
      assert.equal(imp.clause, 'css', `CSS 导入为 default import（import css from ...），实际：${imp.clause}`)
      assert.ok(imp.spec.endsWith('.module.css'), `default 导入均指向 .module.css，实际：${imp.spec}`)
    }
  }
})

test('真实 TS language service：注入 extraLib 后 CSS module 假诊断消除且类型不放宽为 any', () => {
  const { content } = readInjectedDeclarationSource()
  const extraLibPath = 'ts:corum-asset-modules.d.ts'
  const extraLibs = { [extraLibPath]: { content, version: 1 } }
  const modelUri = 'file:///proj/src/client/editor/EditorColumn.tsx'
  const modelText = [
    "import css from './EditorColumn.module.css'",
    "import '@xterm/xterm/css/xterm.css'",
    'const okClass: string = css.title',
    '// @ts-expect-error 验证 classes 的值确实为 string，而非 any',
    'const wrongClass: number = css.title',
    'export { okClass, wrongClass }',
    '',
  ].join('\n')
  const files = { [modelUri]: modelText, [extraLibPath]: content }
  // 注意 getScriptSnapshot 对 TypeScript 自带 lib.*.d.ts 也必须返回文本（经 ts.sys.readFile 回落），
  // 否则 string/number 基础类型解析为 error-any，赋值检查会被静默跳过。
  const readText = (f) => files[f] ?? ts.sys.readFile(f)
  const ls = ts.createLanguageService({
    getCompilationSettings: () => ({
      moduleResolution: ts.ModuleResolutionKind.NodeJs,
      target: ts.ScriptTarget.ESNext,
      allowNonTsExtensions: true,
      strict: true,
    }),
    getScriptFileNames: () => Object.keys(files),
    getScriptVersion: (f) => String(extraLibs[f]?.version ?? 1),
    getScriptSnapshot: (f) => { const t = readText(f); return t === undefined ? undefined : { getText: (s, e) => t.slice(s, e), getLength: () => t.length } },
    getCurrentDirectory: () => '',
    getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
    fileExists: (f) => files[f] !== undefined || ts.sys.fileExists(f),
    readFile: readText,
  }, ts.createDocumentRegistry())
  // `@ts-expect-error` 被正确消费（无 TS2578）即证明 `css.title` 为 string（赋给 number 报错被预期），
  // 同时没有任何 TS2307 / TS2882。
  // TS2578（未使用的 @ts-expect-error）属语义诊断：diags 为 [] 同时证明 TS2307/TS2882 与 TS2578 均未出现。
  const diags = ls.getSemanticDiagnostics(modelUri).map(d => ({ code: d.code, message: ts.flattenDiagnosticMessageText(d.messageText, '\n') }))
  assert.deepEqual(diags, [])
})

test('源码守卫：固定 extraLib filePath + getExtraLibs 存在性检查保证幂等，不动 javascriptDefaults', () => {
  const { src } = readInjectedDeclarationSource()
  assert.ok(src.includes("const assetTypesFilePath = 'ts:corum-asset-modules.d.ts'"))
  assert.ok(src.includes('const existingLibs = defaults.getExtraLibs?.()'))
  assert.ok(src.includes('if (existingLibs?.[assetTypesFilePath]?.content !== assetTypesContent) {'))
  assert.ok(src.includes('defaults.addExtraLib(assetTypesContent, assetTypesFilePath)'))
  assert.ok(!src.includes('javascriptDefaults.set'))
})
