import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const read = rel => readFileSync(new URL(rel, root), 'utf8')

const { pushNavHistory, stepNavHistory, findDeepestSymbol } = await import('../lib/types/client/editor/breadcrumb-nav.js')
const { DEFAULT_EDITOR } = await import('../lib/types/client/editor/font-prefs.js')

test('font-prefs 编辑器默认字面按编辑器.pen tUcdz 对齐 12.5 / 21（Monaco fallback 共用同一常量）', () => {
  assert.deepEqual(DEFAULT_EDITOR, {
    fontSize: 12.5,
    fontFamily: "'JetBrains Mono', 'SFMono-Regular', Menlo, monospace",
    lineHeight: 21,
  })
})

test('回溯栈：同位去重、前进分支截断、越界不移动', () => {
  let s = { entries: [], index: -1 }
  s = pushNavHistory(s, { path: '/a.ts', line: 3, column: 1 })
  s = pushNavHistory(s, { path: '/a.ts', line: 3, column: 1 })
  assert.equal(s.entries.length, 1)
  s = pushNavHistory(s, { path: '/a.ts', line: 12, column: 24 })
  s = pushNavHistory(s, { path: '/b.ts', line: 5, column: 2 })
  assert.deepEqual(s, { entries: [
    { path: '/a.ts', line: 3, column: 1 },
    { path: '/a.ts', line: 12, column: 24 },
    { path: '/b.ts', line: 5, column: 2 },
  ], index: 2 })
  const back = stepNavHistory(s, -1)
  assert.equal(back.index, 1)
  const forward = stepNavHistory(back, 1)
  assert.equal(forward.index, 2)
  assert.equal(stepNavHistory(forward, 1), forward)
  const rewound = stepNavHistory(forward, -1)
  const replaced = pushNavHistory(rewound, { path: '/c.ts', line: 9, column: 1 })
  assert.equal(replaced.entries.length, 3)
  assert.equal(replaced.entries[2].path, '/c.ts')
})

test('符号查找取包含光标行的最深符号，跳过 <module>', () => {
  const tree = [
    { name: 'createService', range: { startLineNumber: 1, endLineNumber: 40 }, children: [
      { name: 'inner', range: { startLineNumber: 10, endLineNumber: 20 } },
    ] },
    { name: '<module>', range: { startLineNumber: 1, endLineNumber: 100 } },
  ]
  assert.deepEqual(findDeepestSymbol(tree, 12), { name: 'inner', line: 10 })
  assert.deepEqual(findDeepestSymbol(tree, 30), { name: 'createService', line: 1 })
  assert.equal(findDeepestSymbol(tree, 99), null)
})

test('CSS 对账：圆角只保留 tab dirty 点（bP99F cr=999），其余非零圆角清零', () => {
  for (const file of ['src/client/editor/EditorColumn.module.css', 'src/client/editor/ExplorerPane.module.css']) {
    const css = read(file).replace(/\/\*[\s\S]*?\*\//g, '')
    const nonZero = [...css.matchAll(/border-radius\s*:\s*([^;]+);/g)].map(m => m[1].replace('!important', '').trim()).filter(v => v !== '0' && v !== '0px')
    assert.deepEqual(nonZero, file.includes('EditorColumn') ? ['999px'] : [], `${file} 存在非稿面圆角: ${nonZero.join(', ')}`)
  }
  const editorCss = read('src/client/editor/EditorColumn.module.css')
  assert.match(editorCss, /\.tabs\s*\{[^}]*height:\s*36px/)
  assert.match(editorCss, /\.crumb\s*\{[^}]*height:\s*24px/)
  assert.match(editorCss, /\.statusBar\s*\{[^}]*height:\s*22px/)
  assert.match(editorCss, /\.tabActive\s*\{[^}]*background:\s*var\(--corum-bg-deep\)/)
  assert.match(editorCss, /\.code\s*\{[^}]*background:\s*var\(--corum-bg-deep\)/)
  assert.doesNotMatch(editorCss, /--corum-code-surface/)

  const explorerCss = read('src/client/editor/ExplorerPane.module.css')
  assert.match(explorerCss, /\.explorerTitlebar\s*\{[^}]*height:\s*36px/)
  assert.match(explorerCss, /\.node\s*\{[^}]*height:\s*24px/)
  assert.match(explorerCss, /\.explorerFoot\s*\{[^}]*height:\s*28px/)

  const columnTsx = read('src/client/editor/EditorColumn.tsx')
  assert.match(columnTsx, /EXPLORER_DEFAULT_WIDTH = 280/)
  assert.match(columnTsx, /EXPLORER_MIN_WIDTH = 160/)
  assert.match(columnTsx, /EXPLORER_MAX_WIDTH = 360/)
})
