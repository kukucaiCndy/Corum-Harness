import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const read = rel => readFileSync(new URL(rel, root), 'utf8')

const { pushNavHistory, stepNavHistory, findDeepestSymbol, countWordOccurrencesInModel, WORD_OCCURRENCE_LIMIT } = await import('../lib/types/client/editor/breadcrumb-nav.js')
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

test('CSS 对账：圆角只保留圆点口径（tab dirty 999px + git 徽标圆点 50% + dirtyDot 999px），其余一律 r0', () => {
  for (const file of ['src/client/editor/EditorColumn.module.css', 'src/client/editor/ExplorerPane.module.css']) {
    const css = read(file).replace(/\/\*[\s\S]*?\*\//g, '')
    const nonZero = [...css.matchAll(/border-radius\s*:\s*([^;]+);/g)].map(m => m[1].replace('!important', '').trim()).filter(v => v !== '0' && v !== '0px')
    assert.deepEqual(nonZero, file.includes('EditorColumn') ? ['999px', '999px'] : ['50%'], `${file} 存在非稿面圆角: ${nonZero.join(', ')}`)
  }
  const explorerCssAll = read('src/client/editor/ExplorerPane.module.css')
  assert.match(explorerCssAll, /\.gitBadgeDot\s*\{[^}]*width:\s*6px[^}]*height:\s*6px[^}]*border-radius:\s*(?:50%|999px)/, '.gitBadgeDot 必须是圆形')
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

const USUAL_SEPARATORS = '`~!@#$%^&*()-=+[{]}\\|;\'",.<>/?'

/** 按 monaco `textModelSearch.js` 的 `isValidMatch` 语义实现最小内存 ITextModel（含 limitResultCount 截断）。 */
function createFakeModel(text) {
  const lines = text.split('\n')
  const isSeparator = (ch) => ch === undefined || ch === '' || /\s/.test(ch) || USUAL_SEPARATORS.includes(ch)
  let lastFindCall = null
  return {
    getLastFindCall: () => lastFindCall,
    getWordAtPosition(position) {
      const line = lines[position.lineNumber - 1] ?? ''
      let start = position.column - 1
      let end = start
      while (start > 0 && !isSeparator(line[start - 1])) start--
      while (end < line.length && !isSeparator(line[end])) end++
      if (start === end) return null
      return { word: line.slice(start, end), startColumn: start + 1, endColumn: end + 1 }
    },
    findMatches(searchString, searchOnlyEditableRange, isRegex, matchCase, wordSeparators, captureMatches, limitResultCount = 999) {
      lastFindCall = { searchString, isRegex, matchCase, wordSeparators, captureMatches, limitResultCount }
      const results = []
      for (let l = 0; l < lines.length; l++) {
        const content = lines[l]
        let idx = content.indexOf(searchString)
        while (idx !== -1) {
          const leftOk = wordSeparators === null || isSeparator(content[idx - 1])
          const rightOk = wordSeparators === null || isSeparator(content[idx + searchString.length])
          if (leftOk && rightOk) results.push({ range: { startLineNumber: l + 1, startColumn: idx + 1, endLineNumber: l + 1, endColumn: idx + 1 + searchString.length } })
          if (results.length >= limitResultCount) return results
          idx = content.indexOf(searchString, idx + searchString.length)
        }
      }
      return results
    },
  }
}

test('面包屑引用计数：光标在 Context 上只算整词 Context，不算 useContext / ContextPlusMenu / createContext', () => {
  const model = createFakeModel([
    'const a = Context',
    'const b = useContext(Context)',
    'const c = new ContextPlusMenu()',
    'const d = createContext(null)',
    'const e = context',
  ].join('\n'))
  // 位置 1 行 10 列 = 第一个 `Context` 内部（`const a = ` 占 10 个字符）
  const result = countWordOccurrencesInModel(model, { lineNumber: 1, column: 11 })
  assert.deepEqual(result, { count: 2, truncated: false })
  assert.equal(model.getLastFindCall().isRegex, false)
  assert.equal(model.getLastFindCall().matchCase, true)
  assert.equal(model.getLastFindCall().wordSeparators, USUAL_SEPARATORS)
  // 反向验证夹具有效：若不传词分隔符（旧代码第 5 参 null），会把子串匹配进来得到 5 个（小写 context 不计）
  assert.equal(model.findMatches('Context', false, false, true, null, true).length, 5)
  // 光标不在词上（空格处）返回 null ⇒ 省略「N 处引用」
  assert.equal(countWordOccurrencesInModel(model, { lineNumber: 1, column: 10 }), null)
})

test('面包屑引用计数：显式传 999 上限，达到上限返回 truncated=true 供 UI 显示 999+', () => {
  const text = Array.from({ length: 1200 }, (_, i) => `Context ${i}`).join('\n')
  const model = createFakeModel(text)
  const result = countWordOccurrencesInModel(model, { lineNumber: 1, column: 3 })
  assert.equal(WORD_OCCURRENCE_LIMIT, 999)
  assert.equal(model.getLastFindCall().limitResultCount, 999)
  assert.deepEqual(result, { count: 999, truncated: true })
  // 未触达上限时 truncated 必须为 false
  const small = createFakeModel('Context Context')
  assert.deepEqual(countWordOccurrencesInModel(small, { lineNumber: 1, column: 3 }), { count: 2, truncated: false })
})

test('面包屑位置与窄栏守卫：nav-history 为最后子节点、crumbNav 钉右缘、引用文案支持 999+', () => {
  const editorCss = read('src/client/editor/EditorColumn.module.css')
  const navBlock = editorCss.match(/\.crumbNav\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(navBlock, /margin-left:\s*auto/)
  assert.doesNotMatch(navBlock, /margin-left:\s*4px/)
  assert.match(navBlock, /flex:\s*none/)
  assert.match(navBlock, /min-width:\s*max-content/)
  assert.match(editorCss, /\.crumb\[data-narrow='true'\][^{]*\.crumbSymbol/)

  const crumbSrc = read('src/client/editor/Breadcrumb.tsx')
  assert.match(crumbSrc, /refCount\.truncated\s*\?\s*`\$\{refCount\.count\}\+`\s*:\s*refCount\.count/)
  assert.match(crumbSrc, /export const BREADCRUMB_NARROW_MAX_WIDTH = 340/)
  assert.match(crumbSrc, /ResizeObserver/)
  const navIdx = crumbSrc.indexOf('className={css.crumbNav}')
  const spacerIdx = crumbSrc.indexOf('className={css.spacer}')
  const refIdx = crumbSrc.indexOf('data-crumb-ref=')
  assert.ok(spacerIdx !== -1 && refIdx !== -1 && navIdx !== -1 && spacerIdx < refIdx && refIdx < navIdx, '顺序必须是 spacer → crumbRef → crumbNav')
  assert.doesNotMatch(crumbSrc.slice(navIdx), /className=\{css\.crumb\}/, 'crumbNav 之后不能再有面包屑直接子节点')

  const columnTsx = read('src/client/editor/EditorColumn.tsx')
  assert.match(columnTsx, /<EditorBreadcrumb\b/)
})

test('回溯箭头 disabled 分态 CSS：底色透明 + 图标 $label-dimmed + opacity:1（不靠 opacity 单独变淡）', () => {
  const editorCss = read('src/client/editor/EditorColumn.module.css')
  const disabledBlock = editorCss.match(/\.navBtn:disabled,\s*\.navBtnBack:disabled\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(disabledBlock, '', '缺少 .navBtn:disabled, .navBtnBack:disabled 规则')
  assert.match(disabledBlock, /background:\s*transparent/)
  assert.match(disabledBlock, /color:\s*var\(--dsw-alias-label-dimmed\)/)
  assert.match(disabledBlock, /opacity:\s*1/)
  assert.doesNotMatch(disabledBlock, /opacity:\s*0/)
  assert.match(editorCss, /\.navBtnBack\s*\{[^}]*background:\s*var\(--corum-glass-3\)[^}]*color:\s*var\(--dsw-alias-label-primary\)/)
  const navBtnBackBlock = editorCss.match(/\.navBtnBack\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(navBtnBackBlock, /background:\s*var\(--corum-glass-3\)/)
  assert.match(navBtnBackBlock, /color:\s*var\(--dsw-alias-label-primary\)/)
  // enabled 的下一条也必须是亮图标 `$label-primary`：否则「上一条 disabled（透明+dimmed）」与「下一条 enabled（透明+dimmed）」无法区分。
  assert.match(editorCss, /\.navBtn\s*\{[^}]*background:\s*transparent[^}]*color:\s*var\(--dsw-alias-label-primary\)/)
  const navBtnBlock = editorCss.match(/\.navBtn\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(navBtnBlock, '', '缺少 .navBtn 规则')
  assert.match(navBtnBlock, /background:\s*transparent/)
  assert.match(navBtnBlock, /color:\s*var\(--dsw-alias-label-primary\)/)
  assert.doesNotMatch(navBtnBlock, /color:\s*var\(--dsw-alias-label-dimmed\)/)
})

test('参考浏览器 / 底部上下文窗结构 CSS 守卫：head 24/26、symbol 34、file 24、loc 22、dot 5×5 圆形、ctx 高 225', () => {
  const css = read('src/client/editor/SymbolSurfaces.module.css')
  assert.match(css, /\.refBrowser\s*\{[^}]*border-top:\s*1px solid var\(--corum-glass-border\)/)
  assert.match(css, /\.refHead\s*\{[^}]*height:\s*24px/)
  assert.match(css, /\.refSymbol\s*\{[^}]*height:\s*34px[^}]*background:\s*var\(--corum-glass-2\)/)
  assert.match(css, /\.refFile\s*\{[^}]*height:\s*24px/)
  assert.match(css, /\.refLoc\s*\{[^}]*height:\s*22px/)
  assert.match(css, /\.refDot\s*\{[^}]*width:\s*5px[^}]*height:\s*5px[^}]*border-radius:\s*(?:999px|50%)[^}]*background:\s*var\(--corum-brand-accent\)/)
  assert.match(css, /\.ctxWindow\s*\{[^}]*height:\s*225px[^}]*background:\s*var\(--corum-bg-deep\)[^}]*border-top:\s*1px solid var\(--corum-glass-border\)/)
  assert.match(css, /\.ctxHead\s*\{[^}]*height:\s*26px[^}]*background:\s*var\(--corum-glass-1\)/)
  assert.match(css, /\.ctxLine\s*\{[^}]*height:\s*21px/)
  const symTsx = read('src/client/editor/SymbolSurfaces.tsx')
  assert.ok(symTsx.indexOf('className={css.refHead}') < symTsx.indexOf('className={css.refSymbol}') && symTsx.indexOf('className={css.refSymbol}') < symTsx.indexOf('data-ref-groups=""'), '参考浏览器 DOM 顺序必须是 head → symbol → references')
  const ctxHeadIdx = symTsx.indexOf('className={css.ctxHead}')
  const ctxCodeIdx = symTsx.indexOf('data-ctx-code=""')
  assert.ok(ctxHeadIdx !== -1 && ctxCodeIdx !== -1 && ctxHeadIdx < ctxCodeIdx, '上下文窗 DOM 顺序必须是 head → code-scroll')
})

test('收起/展开资源管理器位置守卫：收起在 ExplorerPane 头内末位，唤出仅收起态在 tab 动作组第 3 位', () => {
  const expTsx = read('src/client/editor/ExplorerPane.tsx')
  const actionsStart = expTsx.indexOf('data-explorer-actions=""')
  const actionsEnd = expTsx.indexOf('</div>\n      </div>', actionsStart)
  const actionsSrc = expTsx.slice(actionsStart, actionsEnd)
  const collapseIdx = actionsSrc.indexOf('data-explorer-collapse=""')
  assert.ok(collapseIdx !== -1, '资源管理器头内必须有收起按钮')
  assert.ok(collapseIdx > actionsSrc.indexOf('Ellipsis'), '收起按钮必须在 ellipsis 之后（头内末位）')
  assert.ok(!actionsSrc.slice(collapseIdx).includes('<button'), '收起按钮之后不能再有其它按钮')
  assert.match(expTsx, /PanelRightClose size=\{14\}/)

  const colTsx = read('src/client/editor/EditorColumn.tsx')
  assert.doesNotMatch(colTsx, /aria-label="收起资源管理器"/, 'tab 动作组不应再有收起资源管理器按钮')
  assert.match(colTsx, /\{explorerCollapsed && \(\s*<button[^>]*aria-label="唤出资源管理器"/)
  assert.match(colTsx, /btnOpenExplorer/)
  const actionGroupStart = colTsx.lastIndexOf('<div className={css.editorActions}>')
  const groupSrc = colTsx.slice(actionGroupStart, colTsx.indexOf('</div>', actionGroupStart))
  const splitIdx = groupSrc.indexOf('aria-label={splitEditor')
  const termIdx = groupSrc.indexOf('aria-label="终端面板"')
  const openIdx = groupSrc.indexOf('aria-label="唤出资源管理器"')
  assert.ok(splitIdx !== -1 && termIdx > splitIdx && openIdx > termIdx, 'tab 动作组顺序必须是 拆分 → 终端 →（收起态）唤出')
})
