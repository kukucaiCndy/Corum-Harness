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
  // 缺陷 3：tab 条「+」钮稿面 `QLOSG` 全库 23 处 `btn-add` 一律 28×36（不是 24×24）。
  const btnAddBlock = editorCss.match(/\.btnAdd\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(btnAddBlock, /width:\s*28px/, '.btnAdd 宽必须是 28px')
  assert.match(btnAddBlock, /height:\s*36px/, '.btnAdd 高必须是 36px')
  assert.doesNotMatch(editorCss, /btn-add（`QLOSG` 24×24/, '.btnAdd 注释不得再写 24×24')
  assert.match(editorCss, /btn-add（`QLOSG` 28×36/)
  // 图标仍是 13×13（已一致，不得顺手改）
  assert.match(editorCss, /\.btnAdd svg\s*\{[^}]*width:\s*13px[^}]*height:\s*13px/)

  const explorerCss = read('src/client/editor/ExplorerPane.module.css')
  assert.match(explorerCss, /\.explorerTitlebar\s*\{[^}]*height:\s*36px/)
  assert.match(explorerCss, /\.node\s*\{[^}]*height:\s*24px/)
  // 事实变更：当前 .pen 全部资源管理器画板（含 TD5lZ）均无 `O1OqBb` 底栏，稿面已删除 → DOM 与 CSS 均不得再有 explorerFoot
  assert.doesNotMatch(explorerCss, /\.explorerFoot\b/)
  assert.doesNotMatch(read('src/client/editor/ExplorerPane.tsx'), /explorerFoot/)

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

test('参考引用手风琴（S9 20:20 `WmQHA`）/ 底部定义预览（`d6Vs9F`）结构 CSS 守卫：refHead 28 / ctxHead 30、symbol 36、file 24、loc 24 无圆点、ctx 高 210', () => {
  const css = read('src/client/editor/SymbolSurfaces.module.css')
  const refBrowserBlock = css.match(/\.refBrowser\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(refBrowserBlock, '')
  assert.doesNotMatch(refBrowserBlock, /border-top:\s*1px solid/, '分隔线由外层常驻手风琴容器承担，内层 `.refBrowser` 不重复画顶线')
  assert.match(css, /\.refHead\s*\{[^}]*height:\s*28px[^}]*padding:\s*0 8px 0 10px[^}]*border-radius:\s*0[^}]*border-bottom:\s*1px solid var\(--corum-glass-border\)/)
  assert.doesNotMatch(css, /\.refBackBtn\s*\{/)
  assert.match(css, /\.refTitle\s*\{[^}]*font-family:\s*'Inter'[^}]*font-size:\s*calc\(11\.5px \* var\(--corum-ui-font-scale, 1\)\)[^}]*font-weight:\s*600[^}]*color:\s*var\(--dsw-alias-label-primary\)/)
  assert.match(css, /\.refHeadBtn\s*\{[^}]*width:\s*24px[^}]*height:\s*24px[^}]*border-radius:\s*0/)
  assert.match(css, /\.refHeadBtnOn\s*\{[^}]*background:\s*var\(--corum-accent-tint\)/)
  assert.match(css, /\.refIconSecondary\s*\{[^}]*color:\s*var\(--dsw-alias-label-secondary\)/)
  assert.match(css, /\.refSymbol\s*\{[^}]*height:\s*36px[^}]*background:\s*var\(--corum-glass-2\)/)
  assert.match(css, /\.refSymbolName\s*\{[^}]*font-family:\s*'JetBrains Mono'[^}]*font-weight:\s*600[^}]*color:\s*var\(--corum-brand-accent\)/)
  assert.match(css, /\.refCount\s*\{[^}]*font-family:\s*'Inter'[^}]*font-size:\s*calc\(11px \* var\(--corum-ui-font-scale, 1\)\)/)
  const refFileBlock = css.match(/\.refFile\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(refFileBlock, /height:\s*24px/)
  assert.match(refFileBlock, /gap:\s*4px/)
  assert.match(css, /\.refFileName\s*\{[^}]*font-size:\s*calc\(11\.5px \* var\(--corum-ui-font-scale, 1\)\)[^}]*font-weight:\s*500/)
  const refLocBlock = css.match(/\.refLoc\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(refLocBlock, /height:\s*24px/)
  assert.match(refLocBlock, /padding:\s*0 10px 0 18px/)
  assert.doesNotMatch(css, /\.refDot\s*\{/)
  assert.match(css, /\.refLocSelected(?:,|\s*\{)[^}]*\{?[^}]*background:\s*var\(--corum-glass-3\)/)
  assert.match(css, /\.refSnippet\s*\{[^}]*font-family:\s*'JetBrains Mono'[^}]*font-size:\s*calc\(11px \* var\(--corum-ui-font-scale, 1\)\)/)
  const refGroupsBlock = css.match(/\.refGroups\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(refGroupsBlock, /gap:\s*2px/)
  assert.match(refGroupsBlock, /padding:\s*4px 0/)
  // 定义预览：默认 210 + top 仅一条 1px + head 30 + 行 22 + 当前行 accent-tint + 词高亮 #F0B25C40 + 行号 w22 右对齐
  const ctxWindowBlock = css.match(/\.ctxWindow\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(ctxWindowBlock, /height:\s*210px/)
  assert.match(ctxWindowBlock, /background:\s*var\(--corum-bg-deep\)/)
  assert.match(ctxWindowBlock, /border-top:\s*1px solid var\(--corum-glass-border\)/)
  assert.doesNotMatch(ctxWindowBlock, /border:\s*1px/)
  const ctxHeadBlock = css.match(/\.ctxHead\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(ctxHeadBlock, /height:\s*30px/)
  assert.match(ctxHeadBlock, /background:\s*var\(--corum-glass-1\)/)
  assert.doesNotMatch(ctxHeadBlock, /border-top/, '稿面 `d6Vs9F` + `w8VGj` 双线裁决只留一条：`.ctxHead` 不画 border-top')
  assert.match(css, /\.ctxCodeIcon\s*\{[^}]*color:\s*var\(--corum-brand-accent\)/)
  assert.match(css, /\.ctxTitle\s*\{[^}]*font-size:\s*calc\(11\.5px \* var\(--corum-ui-font-scale, 1\)\)[^}]*font-weight:\s*600/)
  assert.match(css, /\.ctxQuoteBtn\s*\{[^}]*height:\s*22px[^}]*border:\s*1px solid var\(--corum-brand-border-30\)[^}]*background:\s*var\(--corum-accent-tint\)/)
  const ctxPinBlock = css.match(/\.ctxPinBtn\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(ctxPinBlock, /width:\s*22px/)
  assert.match(ctxPinBlock, /height:\s*22px/)
  assert.match(css, /\.ctxLine\s*\{[^}]*height:\s*22px[^}]*line-height:\s*22px/)
  assert.match(css, /\.ctxLineCurrent\s*\{[^}]*background:\s*var\(--corum-accent-tint\)/)
  assert.match(css, /\.ctxLineNo\s*\{[^}]*width:\s*22px[^}]*text-align:\s*right/)
  assert.match(css, /\.ctxWordHl\s*\{[^}]*background:\s*#F0B25C40/)
  assert.match(css, /\.ctxCloseBtn\s*\{[^}]*width:\s*22px[^}]*height:\s*22px[^}]*border-radius:\s*0[^}]*background:\s*transparent/)
  assert.doesNotMatch(css, /\.ctxNavText\s*\{|\.ctxNavBtn\s*\{|\.ctxSep\s*\{/)
  const symTsx = read('src/client/editor/SymbolSurfaces.tsx')
  assert.ok(symTsx.indexOf('className={css.refHead}') < symTsx.indexOf('className={css.refSymbol}') && symTsx.indexOf('className={css.refSymbol}') < symTsx.indexOf('data-ref-groups=""'), '参考手风琴 DOM 顺序必须是 head → symbol → references')
  const ctxHeadIdx = symTsx.indexOf('className={css.ctxHead}')
  const ctxCodeIdx = symTsx.indexOf('data-ctx-code=""')
  assert.ok(ctxHeadIdx !== -1 && ctxCodeIdx !== -1 && ctxHeadIdx < ctxCodeIdx, '定义预览 DOM 顺序必须是 head → code-scroll')
  assert.doesNotMatch(symTsx, /ctxNavText|ctxNavBtn|ctxSep|formatRelativeMinutes|onBackToExplorer|onSearch/)
})

test('S19 F8 导航 HUD `h2WChW` CSS 与位置守卫：文档流内嵌 30 高 / $menu-bg 双主题 / 1px $glass-border / gap 8 / 各子项尺寸字号', () => {
  const editorCss = read('src/client/editor/EditorColumn.module.css')
  const hudBlock = editorCss.match(/\.f8Hud\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(hudBlock, '', '缺少 .f8Hud 规则')
  assert.match(hudBlock, /height:\s*30px/)
  assert.match(hudBlock, /background:\s*#FFFFFF/)
  assert.doesNotMatch(hudBlock, /--corum-popup-bg/)
  assert.doesNotMatch(hudBlock, /position:\s*(?:absolute|fixed)/)
  assert.match(hudBlock, /border:\s*1px solid var\(--corum-glass-border\)/)
  assert.match(hudBlock, /border-radius:\s*0/)
  assert.match(hudBlock, /gap:\s*8px/)
  assert.match(hudBlock, /align-items:\s*center/)
  assert.match(hudBlock, /padding:\s*0 12px/)
  assert.match(editorCss, /body\[data-ds-dark-theme\]\s+\.f8Hud\s*\{\s*background:\s*#1B1B27/)

  assert.match(editorCss, /\.f8HudIcon\s*\{[^}]*color:\s*var\(--dsw-alias-state-warn-primary\)/)
  assert.match(editorCss, /\.f8HudLabel\s*\{[^}]*font-family:\s*'Inter'[^}]*font-size:\s*calc\(11\.5px \* var\(--corum-ui-font-scale, 1\)\)[^}]*font-weight:\s*600[^}]*color:\s*var\(--dsw-alias-label-primary\)/)
  assert.match(editorCss, /\.f8HudCount\s*\{[^}]*font-family:\s*'JetBrains Mono'[^}]*font-size:\s*calc\(10\.5px \* var\(--corum-ui-font-scale, 1\)\)[^}]*color:\s*var\(--dsw-alias-state-warn-primary\)/)
  assert.match(editorCss, /\.f8HudBtn\s*\{[^}]*width:\s*20px[^}]*height:\s*20px[^}]*border-radius:\s*0/)
  assert.match(editorCss, /\.f8HudBtnPrev\s*\{[^}]*background:\s*var\(--corum-glass-3\)[^}]*color:\s*var\(--dsw-alias-label-primary\)/)
  assert.match(editorCss, /\.f8HudBtnNext\s*\{[^}]*color:\s*var\(--dsw-alias-label-secondary\)/)
  assert.match(editorCss, /\.f8HudClose\s*\{[^}]*color:\s*var\(--dsw-alias-label-tertiary\)/)

  // 渲染位置：面包屑 `<EditorBreadcrumb` 之后、代码区 `<div className={css.code}>` 之前
  const colTsx = read('src/client/editor/EditorColumn.tsx')
  const crumbIdx = colTsx.indexOf('<EditorBreadcrumb')
  const hudIdx = colTsx.indexOf('data-f8-highlight-hud=""')
  const codeIdx = colTsx.indexOf('<div className={css.code}>')
  assert.ok(crumbIdx > 0 && hudIdx > crumbIdx && codeIdx > hudIdx, 'HUD 必须渲染在面包屑之后、代码区之前')
  assert.match(colTsx, /className=\{css\.f8HudIcon\}/)
  assert.match(colTsx, /<Highlighter size=\{13\}/)
  assert.match(colTsx, /<ArrowUp size=\{11\}/)
  assert.match(colTsx, /<ArrowDown size=\{11\}/)
  assert.match(colTsx, /<X size=\{12\}/)
  assert.doesNotMatch(colTsx, /<span className=\{css\.f8Hud\}/)

  // overviewRuler 装饰选项：$state-warn 暗色 #F0B25C + Right lane
  const whSrc = read('src/client/editor/word-highlight.ts')
  assert.match(whSrc, /WORD_HIGHLIGHT_OVERVIEW_RULER_COLOR = '#F0B25C'/)
  assert.match(whSrc, /overviewRuler:\s*\{\s*color:\s*WORD_HIGHLIGHT_OVERVIEW_RULER_COLOR,\s*position:\s*OVERVIEW_RULER_LANE_RIGHT\s*\}/)
})

test('外部改动冲突横幅 `a57If`（及复用件 S3 `MYnDM`）CSS 与挂载守卫：文档流内嵌 / 只有底边 1px / $menu-bg 双主题 / pad[10,14] / gap 10 / 外阴影 / 子项字号尺寸', () => {
  const editorCss = read('src/client/editor/EditorColumn.module.css')
  const bannerBlock = editorCss.match(/\.inlineBanner\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(bannerBlock, '', '缺少 .inlineBanner 规则')
  assert.match(bannerBlock, /flex:\s*none/)
  assert.doesNotMatch(bannerBlock, /position:\s*(?:absolute|fixed)/)
  assert.match(bannerBlock, /background:\s*#FFFFFF/)
  assert.doesNotMatch(bannerBlock, /--corum-popup-bg/)
  assert.match(bannerBlock, /border:\s*none/)
  assert.match(bannerBlock, /border-bottom:\s*1px solid var\(--corum-glass-border\)/)
  // 只画底边：无其它边边框声明
  assert.doesNotMatch(bannerBlock, /border-(?:top|left|right)\s*:/)
  assert.match(bannerBlock, /border-radius:\s*0/)
  assert.match(bannerBlock, /padding:\s*10px 14px/)
  assert.match(bannerBlock, /gap:\s*10px/)
  assert.match(bannerBlock, /align-items:\s*center/)
  assert.match(bannerBlock, /box-shadow:\s*0 12px 32px #00000080/)
  assert.match(editorCss, /body\[data-ds-dark-theme\]\s+\.inlineBanner\s*\{\s*background:\s*#1B1B27/)

  assert.match(editorCss, /\.inlineBannerIcon\s*\{[^}]*width:\s*14px[^}]*height:\s*14px[^}]*color:\s*var\(--dsw-alias-state-warn-primary\)/)
  assert.match(editorCss, /\.inlineBannerCol\s*\{[^}]*flex:\s*1[^}]*flex-direction:\s*column[^}]*gap:\s*2px/)
  assert.match(editorCss, /\.inlineBannerTitle\s*\{[^}]*font-family:\s*'Inter'[^}]*font-size:\s*calc\(12\.5px \* var\(--corum-ui-font-scale, 1\)\)[^}]*font-weight:\s*600[^}]*color:\s*var\(--dsw-alias-label-primary\)/)
  assert.match(editorCss, /\.inlineBannerDesc\s*\{[^}]*font-family:\s*'Inter'[^}]*font-size:\s*calc\(11\.5px \* var\(--corum-ui-font-scale, 1\)\)[^}]*font-weight:\s*normal[^}]*color:\s*var\(--dsw-alias-label-secondary\)/)
  assert.match(editorCss, /\.inlineBannerBtn\s*\{[^}]*height:\s*26px[^}]*padding:\s*0 10px[^}]*border:\s*1px solid var\(--corum-glass-border\)[^}]*border-radius:\s*0[^}]*background:\s*var\(--corum-glass-2\)[^}]*font-size:\s*calc\(12px \* var\(--corum-ui-font-scale, 1\)\)[^}]*font-weight:\s*600[^}]*color:\s*var\(--dsw-alias-label-primary\)/)
  assert.match(editorCss, /\.inlineBannerClose\s*\{[^}]*color:\s*var\(--dsw-alias-label-tertiary\)/)
  assert.match(editorCss, /\.inlineBannerClose svg\s*\{[^}]*width:\s*13px[^}]*height:\s*13px/)

  // 面包屑外部改动段 `eWP61` 字号颜色
  assert.match(editorCss, /\.crumbExternal\s*\{[^}]*font-family:\s*'Inter'[^}]*font-size:\s*calc\(10\.5px \* var\(--corum-ui-font-scale, 1\)\)[^}]*font-weight:\s*normal[^}]*color:\s*var\(--dsw-alias-label-tertiary\)/)

  // 挂载位置与组件结构（复用抽象 EditorInlineBanner）
  const colTsx = read('src/client/editor/EditorColumn.tsx')
  const crumbIdx = colTsx.indexOf('<EditorBreadcrumb')
  const bannerIdx = colTsx.indexOf('<EditorInlineBanner')
  const hudIdx = colTsx.indexOf('data-f8-highlight-hud=""')
  const codeIdx = colTsx.indexOf('<div className={css.code}>')
  assert.ok(crumbIdx > 0 && bannerIdx > crumbIdx && codeIdx > bannerIdx, 'a57If banner 必须渲染在面包屑之后、代码区之前')
  assert.ok(hudIdx > bannerIdx, '冲突 banner 在 F8 HUD 之前')
  assert.match(colTsx, /bannerId="external-conflict"/)
  assert.match(colTsx, /title="文件已在磁盘上被改动"/)
  assert.match(colTsx, /actionLabel="载入磁盘版本"/)
  // 状态栏不再渲染冲突「磁盘已更改」（仅 banner 与面包屑 eWP61）
  assert.doesNotMatch(colTsx, /activeTab\?\.externalChanged === true && activeDirty/)

  const bannerSrc = read('src/client/editor/EditorInlineBanner.tsx')
  assert.match(bannerSrc, /<Icon size=\{14\}[^>]*data-inline-banner-icon=""/)
  assert.match(bannerSrc, /data-inline-banner-title=""/)
  assert.match(bannerSrc, /data-inline-banner-desc=""/)
  assert.match(bannerSrc, /data-inline-banner-action=""/)
  assert.match(bannerSrc, /<X size=\{13\}/)
})

test('只读大文件屏 `r23edE`：banner `MYnDM` 挂载 Lock+accent 与逐字文案、面包屑 `pfrRj` CSS、状态栏未画锁不加锁', () => {
  const colTsx = read('src/client/editor/EditorColumn.tsx')
  const crumbIdx = colTsx.indexOf('<EditorBreadcrumb')
  const externalBannerIdx = colTsx.indexOf('bannerId="external-conflict"')
  const readonlyBannerIdx = colTsx.indexOf('bannerId="readonly-large-file"')
  const hudIdx = colTsx.indexOf('data-f8-highlight-hud=""')
  const codeIdx = colTsx.indexOf('<div className={css.code}>')
  assert.ok(crumbIdx > 0 && externalBannerIdx > crumbIdx && readonlyBannerIdx > externalBannerIdx && hudIdx > readonlyBannerIdx && codeIdx > hudIdx,
    '挂载顺序必须是 面包屑 → a57If 外部冲突 banner → MYnDM 只读大文件 banner → F8 HUD → 代码区')

  assert.match(colTsx, /icon=\{Lock\}/)
  assert.match(colTsx, /iconTone="accent"/)
  assert.match(colTsx, /isFileTooLargeError\(tab\.error\)/)
  assert.match(colTsx, /readonlyBreadcrumbLabel\(\)/)
  assert.match(colTsx, /actionLabel="在系统中打开"/)
  assert.match(colTsx, /onAction=\{\(\) => \{ setFocusedGroup\(groupId\); revealInFinder\(tab\.path\) \}\}/)

  // 用户 2026-12-30 裁决按 8MB 口径（与 host 门禁一致）：说明常量在纯模块中定义且注释注明门禁对齐
  const readonlySrc = read('src/client/editor/readonly-large-file.ts')
  assert.ok(readonlySrc.includes("export const READONLY_LARGE_FILE_DESCRIPTION = '超过 8 MB 的文件不启用语法高亮与编辑；前 20,000 行可滚动查看。'"), 'description 必须与 8MB 门禁口径一致')
  assert.ok(readonlySrc.includes('用户 2026-12-30 裁决：**按 8 MB**'), '代码注释必须标注用户已裁决按 8MB 门禁口径')

  // 面包屑 `pfrRj`：Inter 10.5 normal `$label-tertiary`（复用 `.crumbExternal` 规格），位于 spacer 之后、nav-history 之前
  const editorCss = read('src/client/editor/EditorColumn.module.css')
  assert.match(editorCss, /\.crumbExternal\s*\{[^}]*font-family:\s*'Inter'[^}]*font-size:\s*calc\(10\.5px \* var\(--corum-ui-font-scale, 1\)\)[^}]*font-weight:\s*normal[^}]*color:\s*var\(--dsw-alias-label-tertiary\)/)
  const crumbSrc = read('src/client/editor/Breadcrumb.tsx')
  const crumbReadonlyIdx = crumbSrc.indexOf('data-crumb-readonly=""')
  assert.ok(spacerBefore(crumbSrc, crumbReadonlyIdx) && navAfter(crumbSrc, crumbReadonlyIdx), '面包屑只读段必须在 spacer 之后、nav-history 之前')
  assert.match(crumbSrc, /data-crumb-readonly=""/)

  // 稿面 `r23edE` 状态栏 `dOkrI` 实读只有 git-branch / circle-alert / Ln / UTF-8 / LF / TypeScript，未画 lock：
  // 断言状态栏 JSX 区段没有新增 Lock 图标（Lock 仅用于 banner `icon={Lock}`）。
  const statusStart = colTsx.indexOf('data-editor-statusbar=""')
  const statusEnd = colTsx.indexOf('</div>\n      )}', statusStart)
  const statusSrc = colTsx.slice(statusStart, statusEnd > statusStart ? statusEnd : statusStart + 3000)
  assert.doesNotMatch(statusSrc, /<Lock\b/)
})

function spacerBefore(src, idx) {
  return src.lastIndexOf('className={css.spacer}', idx) > -1
}

function navAfter(src, idx) {
  return src.indexOf('className={css.crumbNav}', idx) > idx
}

test('定义预览高度拖拽命中区守卫：ns-resize、0 高透明（不新增可见元素）、顶边 8px ::after 热区、默认高 210', () => {
  const css = read('src/client/editor/SymbolSurfaces.module.css')
  assert.match(css, /\.ctxWindow\s*\{[^}]*height:\s*210px/)
  const handleBlock = css.match(/\.ctxResizeHandle\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(handleBlock, '', '缺少 .ctxResizeHandle 规则')
  assert.match(handleBlock, /height:\s*0\b/)
  assert.match(handleBlock, /cursor:\s*ns-resize/)
  assert.doesNotMatch(handleBlock, /background(?:-color)?:\s*(?!transparent\b)[^;]+/)
  assert.doesNotMatch(handleBlock, /border(?:-top|-width)?:\s*[1-9]/)
  const afterBlock = css.match(/\.ctxResizeHandle::after\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(afterBlock, /top:\s*-4px/)
  assert.match(afterBlock, /height:\s*8px/)
  const symTsx = read('src/client/editor/SymbolSurfaces.tsx')
  assert.match(symTsx, /data-ctx-resize-handle=""/)
  assert.match(symTsx, /onDoubleClick=\{onResizeDoubleClick\}/)
  assert.match(symTsx, /try \{[^}]*handle\.setPointerCapture/)
})

test('手风琴常驻 28px（`ckJ3N`）与拖分界高度模型 CSS 守卫：上区 fill、分界 top 1px 由手风琴承担、无固定 353、默认折叠 false', () => {
  const editorCss = read('src/client/editor/EditorColumn.module.css')
  assert.doesNotMatch(editorCss, /\.explorerPaneSplit|\.explorerFixed\b/, '旧「固定 353px 资源管理器」规则已废弃')
  const topBlock = editorCss.match(/\.explorerFull\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(topBlock, '', '缺少 .explorerFull 规则')
  assert.match(topBlock, /flex:\s*1 1 auto/)
  const shellBlock = editorCss.match(/\.refAccordionShell\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(shellBlock, '', '缺少 .refAccordionShell 规则')
  assert.match(shellBlock, /border-top:\s*1px solid var\(--corum-glass-border\)/)
  assert.match(shellBlock, /flex:\s*none/)

  const handleBlock = editorCss.match(/\.refResizeHandle\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(handleBlock, '', '缺少 .refResizeHandle 规则')
  assert.match(handleBlock, /height:\s*0\b/)
  assert.match(handleBlock, /cursor:\s*ns-resize/)
  assert.doesNotMatch(handleBlock, /background(?:-color)?:\s*(?!transparent\b)[^;]+/)
  assert.doesNotMatch(handleBlock, /border(?:-top|-width)?:\s*[1-9]/)
  const afterBlock = editorCss.match(/\.refResizeHandle::after\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(afterBlock, /top:\s*-4px/)
  assert.match(afterBlock, /height:\s*8px/)

  const barBlock = editorCss.match(/\.refCollapsedBar\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(barBlock, '', '缺少 .refCollapsedBar 规则')
  assert.match(barBlock, /height:\s*28px/)
  assert.match(barBlock, /background:\s*var\(--corum-glass-1\)/)
  assert.match(barBlock, /padding:\s*0 10px/)
  assert.match(barBlock, /gap:\s*6px/)
  assert.match(barBlock, /align-items:\s*center/)
  const titleBlock = editorCss.match(/\.refCollapsedTitle\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(titleBlock, /font-family:\s*'Inter',/)
  assert.match(titleBlock, /font-size:\s*calc\(11\.5px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(titleBlock, /font-weight:\s*600/)
  assert.match(titleBlock, /color:\s*var\(--dsw-alias-label-secondary\)/)
  const shortcutBlock = editorCss.match(/\.refCollapsedShortcut\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(shortcutBlock, /font-family:\s*'JetBrains Mono',/)
  assert.match(shortcutBlock, /font-size:\s*calc\(10px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(shortcutBlock, /color:\s*var\(--dsw-alias-label-dimmed\)/)

  const colTsx = read('src/client/editor/EditorColumn.tsx')
  assert.match(colTsx, /data-ref-resize-handle=""/)
  assert.match(colTsx, /data-ref-collapsed-bar=""/)
  assert.match(colTsx, /const \[refExpanded, setRefExpanded\] = useState\(false\)/)
  assert.match(colTsx, /const \[ctxPanelOpen, setCtxPanelOpen\] = useState\(false\)/)
  assert.match(colTsx, /style=\{\{ height: 28 \}\}/)
  assert.match(colTsx, /try \{[^}]*handle\.setPointerCapture/)
  // 预览定义只挂在 `.editorMain` 内（`</div>` 收口 `.editorMain` 之前），不横贯 826。
  const mainCloseIdx = colTsx.indexOf('S7 `PPTfv` 底部终端')
  const previewIdx = colTsx.indexOf('<ContextWindow')
  assert.ok(previewIdx > 0 && mainCloseIdx > previewIdx, 'ContextWindow 必须位于 .editorMain（545 编辑器列）内')
})

test('S9 交互接线源码守卫：单击 loc 只预览不跳行不抢焦点 / 双击 revealWordOccurrence 真实列 / F6 只打开时关终端 / crossRefs 竞态防护', () => {
  const colTsx = read('src/client/editor/EditorColumn.tsx')
  const sliceFn = (startMark, endMark) => {
    const s = colTsx.indexOf(startMark)
    const e = colTsx.indexOf(endMark, s)
    assert.ok(s !== -1 && e > s, `找不到代码段 ${startMark} → ${endMark}`)
    return colTsx.slice(s, e).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  }

  // 1. 定义预览默认收起 `ctxPanelOpen = useState(false)` + 手风琴默认折叠 `refExpanded = useState(false)`。
  assert.ok(colTsx.includes('const [ctxPanelOpen, setCtxPanelOpen] = useState(false)'))
  assert.ok(colTsx.includes('const [refExpanded, setRefExpanded] = useState(false)'))
  assert.ok(!colTsx.includes('contextBody !== null'), '绝不再以 `contextBody !== null` 自动显示定义预览')

  // 2. 单击 loc 回调 `previewReferenceItem`：无 `openFile` / `revealLine` / `revealWordOccurrence` / `.focus(`；包含 `setTerminalOpen(false)` + `setCtxPanelOpen(true)`。
  const previewFn = sliceFn('const previewReferenceItem = useCallback(', 'const jumpReferenceItem = useCallback(')
  assert.ok(!/openFile\(|revealLine|revealWordOccurrence|\.focus\(/.test(previewFn), '单击 loc 不得移动主编辑器光标或抢焦点')
  assert.ok(previewFn.includes('setCtxPanelOpen(true)'))
  assert.ok(previewFn.includes('setTerminalOpen(false)'))
  assert.ok(previewFn.includes('readFile(path)'))
  assert.ok(previewFn.includes('previewSeqRef.current'))

  // 3. 双击 loc 回调 `jumpReferenceItem`：`openFile(path, { pin: true })` + `revealWordOccurrence(target.line, target.column)` + 不调 `setRefExpanded(false)`。
  const jumpFn = sliceFn('const jumpReferenceItem = useCallback(', 'const referencePreviewToConversation = useCallback(')
  assert.ok(jumpFn.includes('openFile(path, { pin: true })'))
  assert.ok(jumpFn.includes('revealWordOccurrence(target.line, target.column)'))
  assert.ok(!jumpFn.includes('setRefExpanded(false)'))

  // 4. F5 统一 `setRefExpanded(v => !v)`（不清 pinned）；F6 分支只打开预览时 `setTerminalOpen(false)`。
  const toggleFn = sliceFn('const toggleReferenceBrowser = useCallback(', '/**\n   * 底部「定义预览」')
  assert.ok(toggleFn.includes('setRefExpanded(v => !v)'))
  assert.ok(!toggleFn.includes('setPinnedReference'))
  assert.ok(!colTsx.includes('setRefPanelOpen'))

  const f6Idx = colTsx.indexOf("e.key === 'F6' && !e.metaKey")
  const f6Branch = colTsx.slice(f6Idx, colTsx.indexOf("e.code === 'Backquote'", f6Idx))
  assert.ok(f6Branch.includes('if (ctxPanelOpen) setCtxPanelOpen(false)'))
  assert.ok(f6Branch.includes('setTerminalOpen(false)'))
  assert.ok(f6Branch.includes('e.preventDefault()') && f6Branch.includes('e.stopPropagation()'))
  assert.ok(f6Branch.includes("window.addEventListener('keydown', onKey, true)") || colTsx.slice(colTsx.lastIndexOf('useEffect(() => {', f6Idx), colTsx.indexOf("window.removeEventListener('keydown', onKey, true)", f6Idx)).includes("window.addEventListener('keydown', onKey, true)"))

  // 5. 跨文件订阅 `cross-file-references.ts` + 竞态 `cancelled` 守卫。
  assert.ok(colTsx.includes("./cross-file-references.ts") && colTsx.includes('readCrossFileReferencesOrFallback'))
  assert.ok(colTsx.includes('if (cancelled) return'))

  // 6. 手风琴渲染：无条件渲染容器（非 `refView !== null` 条件），且不再传 `onBackToExplorer` / `onSearch`。
  assert.ok(colTsx.includes('data-ref-accordion=""'))
  assert.ok(!colTsx.includes('onBackToExplorer=') && !colTsx.includes('onSearch='))
  assert.ok(!colTsx.includes('explorerFixedHeight'))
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

test('tab 溢出折叠 CSS 对账：折叠组 36/$glass-2、⋯ 13、计数 10.5/600 #000000；菜单 250、item 28/gap 8；tabList 不再横向滚动', () => {
  const editorCss = read('src/client/editor/EditorColumn.module.css')
  const tabListBlock = editorCss.match(/\.tabList\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(tabListBlock, '', '缺少 .tabList 规则')
  assert.doesNotMatch(tabListBlock, /overflow-x:\s*auto/, '.tabList 不允许横向滚动（稿面：不要横向滚动把 tab 压扁）')
  assert.match(tabListBlock, /overflow:\s*hidden/)

  const chipBlock = editorCss.match(/\.tabOverflowChip\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(chipBlock, /height:\s*36px/)
  assert.match(chipBlock, /background:\s*var\(--corum-glass-2\)/)
  assert.match(chipBlock, /gap:\s*2px/)
  const dotsBlock = editorCss.match(/\.tabOverflowDots\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(dotsBlock, /font-size:\s*calc\(13px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(dotsBlock, /font-weight:\s*normal/)
  assert.match(dotsBlock, /color:\s*var\(--dsw-alias-label-secondary\)/)
  const countBlock = editorCss.match(/\.tabOverflowCount\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(countBlock, /font-size:\s*calc\(10\.5px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(countBlock, /font-weight:\s*600/)
  assert.match(countBlock, /color:\s*#000000/)

  const menuBlock = editorCss.match(/\.tabOverflowMenu\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(menuBlock, /width:\s*250px/)
  assert.match(menuBlock, /padding:\s*6px/)
  assert.match(menuBlock, /gap:\s*2px/)
  assert.match(menuBlock, /flex-direction:\s*column/)
  assert.match(menuBlock, /border:\s*1px solid var\(--corum-glass-border\)/)
  // 两个菜单底色走稿面 $menu-bg（light #FFFFFF / dark #1B1B27），不用 --corum-popup-bg（暗色 #212131）
  assert.match(menuBlock, /background:\s*#FFFFFF/)
  assert.doesNotMatch(menuBlock, /--corum-popup-bg/)
  assert.match(editorCss, /body\[data-ds-dark-theme\]\s+\.tabContextMenu,\s*body\[data-ds-dark-theme\]\s+\.tabOverflowMenu\s*\{\s*background:\s*#1B1B27/)
  // cF5Mq 稿面外阴影 #00000080 dx0 dy12 blur32；菜单 max-height + overflow-y 防折叠项过多探出屏幕
  assert.match(menuBlock, /box-shadow:\s*0 12px 32px #00000080/)
  assert.doesNotMatch(menuBlock, /0 8px 24px/)
  assert.match(menuBlock, /max-height:\s*calc\(100vh - 80px\)/)
  assert.match(menuBlock, /overflow-y:\s*auto/)
  assert.match(menuBlock, /border-radius:\s*0/)
  assert.match(menuBlock, /scrollbar-width:\s*thin/)
  const itemBlock = editorCss.match(/\.tabOverflowItem\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(itemBlock, /height:\s*28px/)
  // 稿面 3 项外观不变：内容+padding 高 3×28 + 2×2 gap + 2×6 = 100px（含 1px 外边框外高 102px），远小于 max-height 上限且 item flex:none 不压缩
  assert.equal(3 * Number(itemBlock.match(/height:\s*(\d+)px/)?.[1]) + 2 * 2 + 2 * Number(menuBlock.match(/padding:\s*(\d+)px/)?.[1]), 100, '溢出菜单 3 项高度必须保持稿面 100px')
  assert.match(itemBlock, /flex:\s*none/)
  // S6 tyrTp tab 右键菜单与 cF5Mq 同组外阴影 #00000080 dy12 blur32
  const contextBlock = editorCss.match(/\.tabContextMenu\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(contextBlock, /box-shadow:\s*0 12px 32px #00000080/)
  assert.doesNotMatch(contextBlock, /0 8px 24px/)
  assert.match(itemBlock, /width:\s*100%/)
  assert.match(itemBlock, /gap:\s*8px/)
  assert.match(itemBlock, /align-items:\s*center/)
  const itemTextBlock = editorCss.match(/\.tabOverflowItemText\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(itemTextBlock, /font-size:\s*calc\(12px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(itemTextBlock, /font-weight:\s*normal/)
  assert.match(itemTextBlock, /color:\s*var\(--dsw-alias-label-primary\)/)

  const colTsx = read('src/client/editor/EditorColumn.tsx')
  assert.match(colTsx, /<span className=\{css\.tabOverflowDots\}>⋯<\/span>/)
  assert.match(colTsx, /<span className=\{css\.tabOverflowCount\}>\{overflowResult\.hiddenTabs\.length\}<\/span>/)
  assert.match(colTsx, /formatOverflowTabLabel\(tab\.path,\s*tab\.title\)/, '溢出菜单文案必须走带目录前缀格式化')
})

test('btn-add 位置守卫：btnAdd 在 tabList 内，正常态紧跟最后一个可见 tab（后接 spacer/editorActions），溢出态按 UBfQ3 放最前', () => {
  const colTsx = read('src/client/editor/EditorColumn.tsx')
  const stripStart = colTsx.indexOf('function EditorTabStrip(')
  assert.ok(stripStart > 0)
  const stripEnd = colTsx.indexOf('\n/** ', stripStart) > 0 ? colTsx.indexOf('\n/** ', stripStart) : colTsx.indexOf('function ProjectEditorColumn', stripStart)
  const stripSrc = colTsx.slice(stripStart, stripEnd)
  const tabListIdx = stripSrc.indexOf('className={css.tabList}')
  const actionsIdx = stripSrc.indexOf('className={css.editorActions}')
  assert.ok(tabListIdx > 0 && actionsIdx > tabListIdx, 'btnAdd 所在的 tabList 必须在 editorActions 之前')

  // 正常态：visibleTabs.map → 折叠组（若有）→ {!overflowResult.overflow && btnAdd} → spacer
  const mapIdx = stripSrc.indexOf('overflowResult.visibleTabs.map(')
  const normalAddIdx = stripSrc.indexOf('{!overflowResult.overflow && btnAdd}')
  const spacerIdx = stripSrc.indexOf('className={css.spacer}')
  assert.ok(mapIdx > tabListIdx && normalAddIdx > mapIdx && spacerIdx > normalAddIdx, '正常态 btnAdd 必须在可见 tab 序列之后、spacer 之前')

  // 溢出态（UBFq3）：tabList 打开后的第一个子节点是 btnAdd（在 visibleTabs.map 之前）
  const tabListOpenEnd = stripSrc.indexOf('>', tabListIdx)
  const overflowAddIdx = stripSrc.indexOf('{overflowResult.overflow && btnAdd}')
  assert.ok(overflowAddIdx > tabListOpenEnd && overflowAddIdx < mapIdx, '溢出态 btnAdd 必须在 tabList 内最前（与 UBfQ3 一致）')

  // 外层不得再把 btnAdd 放在 tabList 外（ProjectEditorColumn 主体渲染里只允许 <EditorTabStrip />）
  const projectStart = colTsx.indexOf('function ProjectEditorColumn')
  const projectSrc = colTsx.slice(projectStart)
  const projectTabListIdx = projectSrc.indexOf('<div className={css.tabList}')
  assert.equal(projectTabListIdx, -1, '单条 tabList 应统一收进 EditorTabStrip，ProjectEditorColumn 不再直接铺 tabList')
})

test('双栏与右键菜单源码守卫：A/B 两条 tab 条 + 两条 sash、B 组持久化字段、右键菜单四段补齐', () => {
  const editorCss = read('src/client/editor/EditorColumn.module.css')
  assert.match(editorCss, /\.tabBarSash\s*\{[^}]*width:\s*1px[^}]*background:\s*var\(--corum-glass-border\)/)
  const paneBlock = editorCss.match(/\.editorPane\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(paneBlock, /flex:\s*1 1 0/)
  assert.match(paneBlock, /background:\s*var\(--corum-bg-deep\)/)

  const colTsx = read('src/client/editor/EditorColumn.tsx')
  assert.match(colTsx, /data-editor-tab-sash=""/)
  assert.match(colTsx, /data-editor-split-sash=""/)
  assert.match(colTsx, /\{renderTabStrip\('A'\)\}[\s\S]*?data-editor-tab-sash=""[\s\S]*?\{renderTabStrip\('B'\)\}/)
  assert.match(colTsx, /openTabsB:\s*groupB\.tabs/)
  assert.match(colTsx, /activePathB:/)
  assert.match(colTsx, /tabsB:/)
  assert.match(colTsx, /mergeTabGroups\(groupA\.tabs,\s*groupA\.activePath,\s*groupB\.tabs,\s*groupB\.activePath/)
  // 稿面 tyrTp 的 11 个子节点：8 个 item（严格顺序）+ 3 条分隔线
  const contextStart = colTsx.indexOf('data-tab-context-menu=""')
  assert.ok(contextStart > 0, '缺少 tab 右键菜单容器')
  const contextEnd = colTsx.indexOf('document.body,', contextStart)
  assert.ok(contextEnd > contextStart, '右键菜单未 portal 到 body')
  const contextJsx = colTsx.slice(contextStart, contextEnd)
  const expectedItems = ['关闭', '关闭其他', '关闭右侧', '在右侧拆分', '在下方拆分', '在下方打开终端', '复制路径', '在资源管理器中显示']
  const labelsInOrder = [...contextJsx.matchAll(/<span>([^<]+)<\/span>/g)].map(m => m[1])
  assert.deepEqual(labelsInOrder, expectedItems, '右键菜单文案与顺序必须严格等于稿面 8 项')
  for (const label of expectedItems) {
    assert.ok(colTsx.includes(`<span>${label}</span>`), `右键菜单缺少「${label}」`)
  }
  const dividerCount = (contextJsx.match(/className=\{css\.tabMenuDivider\}/g) ?? []).length
  assert.equal(dividerCount, 3, '右键菜单必须有且仅有 3 条分隔线')
  // 分隔线位置：第 3 项后、第 6 项后、第 7 项后（复制路径与在资源管理器中显示之间无分隔线）
  const structure = [...contextJsx.matchAll(/<span>([^<]+)<\/span>|className=\{css\.tabMenuDivider\}/g)]
    .map(m => (m[1] !== undefined ? m[1] : 'sep'))
  assert.deepEqual(structure, [
    '关闭', '关闭其他', '关闭右侧', 'sep',
    '在右侧拆分', '在下方拆分', 'sep',
    '在下方打开终端', 'sep', '复制路径', '在资源管理器中显示',
  ])

  // 「在资源管理器中显示」无快捷键（按钮内不得含 tabMenuShortcut）
  const revealLabelIdx = contextJsx.indexOf('<span>在资源管理器中显示</span>')
  const revealBtnStart = contextJsx.lastIndexOf('<button', revealLabelIdx)
  const revealBtnEnd = contextJsx.indexOf('</button>', revealLabelIdx)
  assert.ok(revealLabelIdx > 0 && revealBtnStart >= 0 && revealBtnEnd > revealLabelIdx, '缺少「在资源管理器中显示」按钮')
  const revealButtonJsx = contextJsx.slice(revealBtnStart, revealBtnEnd + '</button>'.length)
  assert.ok(!revealButtonJsx.includes('tabMenuShortcut'), '「在资源管理器中显示」不应有快捷键')

  // 快捷键字体：JetBrains Mono 10.5 normal $label-tertiary（不是 Inter）
  const shortcutBlock = editorCss.match(/\.tabMenuShortcut\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.ok(shortcutBlock, '缺少 .tabMenuShortcut 规则')
  assert.match(shortcutBlock, /font-family:\s*'JetBrains Mono',/)
  assert.doesNotMatch(shortcutBlock, /font-family:[^;]*'Inter'/)
  assert.match(shortcutBlock, /font-size:\s*calc\(10\.5px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(shortcutBlock, /font-weight:\s*normal/)
  assert.match(shortcutBlock, /color:\s*var\(--dsw-alias-label-tertiary\)/)

  // 右键菜单底色：不是 --corum-popup-bg，light #FFFFFF / dark #1B1B27
  const contextMenuBlock = editorCss.match(/\.tabContextMenu\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.ok(contextMenuBlock, '缺少 .tabContextMenu 规则')
  assert.doesNotMatch(contextMenuBlock, /--corum-popup-bg/)
  assert.match(contextMenuBlock, /background:\s*#FFFFFF/)
})

test('代码区右键菜单 X1Djho CSS 守卫：200 宽 / item 26 / gap 8 / pad 6 / gap 2 / 两档快捷键字体 / 高亮 brand-accent / 双主题底色', () => {
  const editorCss = read('src/client/editor/EditorColumn.module.css')
  const menuBlock = editorCss.match(/\.editorContextMenu\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(menuBlock, '', '缺少 .editorContextMenu 规则')
  assert.match(menuBlock, /width:\s*200px/)
  assert.match(menuBlock, /padding:\s*6px/)
  assert.match(menuBlock, /gap:\s*2px/)
  assert.match(menuBlock, /flex-direction:\s*column/)
  assert.match(menuBlock, /border:\s*1px solid var\(--corum-glass-border\)/)
  assert.match(menuBlock, /background:\s*#FFFFFF/)
  assert.doesNotMatch(menuBlock, /--corum-popup-bg/)
  // dark 底色 #1B1B27（且不影响既有 tabContextMenu / tabOverflowMenu 规则）
  assert.match(editorCss, /body\[data-ds-dark-theme\]\s+\.editorContextMenu\s*\{\s*background:\s*#1B1B27/)
  assert.match(editorCss, /body\[data-ds-dark-theme\]\s+\.tabContextMenu,\s*body\[data-ds-dark-theme\]\s+\.tabOverflowMenu\s*\{\s*background:\s*#1B1B27/)

  const itemBlock = editorCss.match(/\.editorContextMenuItem\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(itemBlock, /height:\s*26px/)
  assert.match(itemBlock, /width:\s*100%/)
  assert.match(itemBlock, /gap:\s*8px/)
  assert.match(itemBlock, /align-items:\s*center/)

  const padBlock = editorCss.match(/\.editorContextMenuPad\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(padBlock, /width:\s*12px/)
  assert.match(padBlock, /height:\s*1px/)

  const labelBlock = editorCss.match(/^\.editorContextMenuLabel\s*\{([^}]*)\}/m)?.[1] ?? ''
  assert.match(labelBlock, /font-family:\s*'Inter'/)
  assert.match(labelBlock, /font-size:\s*calc\(12px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(labelBlock, /font-weight:\s*normal/)
  assert.match(labelBlock, /color:\s*var\(--dsw-alias-label-primary\)/)

  // 快捷键两档：默认 JetBrains Mono（⌘F / ⌘⌥F），.editorContextMenuShortcutInter 覆盖为 Inter（F8）
  const shortcutBlock = editorCss.match(/\.editorContextMenuShortcut\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(shortcutBlock, /font-family:\s*'JetBrains Mono',/)
  assert.doesNotMatch(shortcutBlock, /font-family:[^;]*'Inter'/)
  assert.match(shortcutBlock, /font-size:\s*calc\(10\.5px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(shortcutBlock, /font-weight:\s*normal/)
  assert.match(shortcutBlock, /color:\s*var\(--dsw-alias-label-tertiary\)/)
  const shortcutInterBlock = editorCss.match(/\.editorContextMenuShortcutInter\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(shortcutInterBlock, /font-family:\s*'Inter',/)
  assert.doesNotMatch(shortcutInterBlock, /'JetBrains Mono'/)

  // 「高亮」项：check 图标 12×12 $brand-accent、文字色 $brand-accent（不是 label-primary）
  const checkBlock = editorCss.match(/\.editorContextMenuCheck\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(checkBlock, /width:\s*12px/)
  assert.match(checkBlock, /height:\s*12px/)
  assert.match(checkBlock, /color:\s*var\(--corum-brand-accent\)/)
  const highlightLabelBlock = editorCss.match(/\.editorContextMenuItemHighlight\s+\.editorContextMenuLabel\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(highlightLabelBlock, /color:\s*var\(--corum-brand-accent\)/)
  assert.doesNotMatch(highlightLabelBlock, /--dsw-alias-label-primary/)

  const sepBlock = editorCss.match(/\.editorContextMenuSep\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(sepBlock, /width:\s*100%/)
  assert.match(sepBlock, /height:\s*1px/)
  assert.match(sepBlock, /background:\s*var\(--corum-glass-border\)/)

  // 源码守卫：两档快捷键类区分逻辑 + 拦截内置菜单 + F8 快捷键
  const menuTsx = read('src/client/editor/editor-context-menu.tsx')
  assert.match(menuTsx, /entry\.shortcutStyle\s*===\s*'inter'\s*\?\s*`\s*\$\{css\.editorContextMenuShortcutInter\}`/)
  assert.match(menuTsx, /<Check\s+size=\{12\}/)
  assert.match(menuTsx, /createPortal\(/)
  const monacoTsx = read('src/client/editor/MonacoEditor.tsx')
  assert.match(monacoTsx, /contextmenu:\s*false/)
  assert.match(monacoTsx, /onContextMenuCapture=/)
  assert.match(monacoTsx, /keybindings:\s*\[KeyCode\.F8\]/)
  // 不改 tab 菜单样式
  assert.match(editorCss, /\.tabContextMenu\s*\{[^}]*width:\s*240px/)
  assert.match(editorCss, /\.tabMenuItem\s*\{[^}]*height:\s*28px/)
})

test('代码区右键菜单结构守卫：6 item + 1 sep 严格顺序，无书签/断点/添加选中代码到对话', async () => {
  const menuTsxSrc = read('src/client/editor/editor-context-menu.tsx')
  // 菜单顺序块严格 7 行（不含注释行）：每项 1 条 entry，保证 sep 的位置也被锁定
  const entriesBlock = menuTsxSrc.match(/EDITOR_CONTEXT_MENU_ENTRIES[^=]*=\s*\[([\s\S]*?)\n\]/)?.[1] ?? ''
  const entriesLines = entriesBlock.split('\n').filter(line => line.trim().startsWith('{ kind:'))
  assert.equal(entriesLines.length, 7, 'EDITOR_CONTEXT_MENU_ENTRIES 必须恰好 7 个条目')
  const labelsInOrder = entriesLines.map((line) => {
    if (line.includes("kind: 'sep'")) return 'sep'
    return line.match(/label:\s*'([^']+)'/)?.[1] ?? ''
  })
  assert.deepEqual(labelsInOrder, [
    '转到定义', '转到引用', '高亮', 'sep',
    '查找…', '查找选中', '替换…',
  ])
  assert.equal(labelsInOrder.filter(l => l !== 'sep').length, 6)
  assert.equal(labelsInOrder.filter(l => l === 'sep').length, 1)
  assert.ok(!labelsInOrder.includes('书签') && !labelsInOrder.includes('断点'))
  assert.ok(!labelsInOrder.includes('添加选中代码到对话'))
  // JSX 确实遍历 EDITOR_CONTEXT_MENU_ENTRIES 渲染
  assert.match(menuTsxSrc, /EDITOR_CONTEXT_MENU_ENTRIES\.map\(/)
  // 逐字段锁定 actionId / 快捷键 / 字体档位
  const lineOf = (label) => entriesLines.find(l => l.includes(`label: '${label}',`)) ?? ''
  const actionOf = (label) => lineOf(label).match(/actionId:\s*'([^']+)'/)?.[1]
  const shortcutOf = (label) => lineOf(label).match(/shortcut:\s*'([^']+)'/)?.[1]
  const shortcutStyleOf = (label) => lineOf(label).match(/shortcutStyle:\s*'([^']+)'/)?.[1]
  assert.equal(actionOf('转到定义'), 'editor.action.revealDefinition')
  assert.equal(actionOf('转到引用'), 'editor.action.goToReferences')
  assert.equal(shortcutOf('高亮'), 'F8')
  assert.equal(shortcutStyleOf('高亮'), 'inter')
  assert.match(lineOf('高亮'), /highlight:\s*true/)
  assert.equal(shortcutOf('查找…'), '⌘F')
  assert.equal(shortcutStyleOf('查找…'), 'mono')
  assert.equal(actionOf('查找…'), 'actions.find')
  assert.equal(shortcutOf('查找选中'), undefined)
  assert.equal(actionOf('查找选中'), 'actions.findWithSelection')
  assert.equal(shortcutOf('替换…'), '⌘⌥F')
  assert.equal(shortcutStyleOf('替换…'), 'mono')
  assert.equal(actionOf('替换…'), 'editor.action.startFindReplaceAction')
})

test('高亮开关逻辑：整词高亮范围计算 + toggle 开启/清空装饰集合', async () => {
  const { computeWordHighlightRanges, WordHighlightController, WORD_HIGHLIGHT_CLASS_NAME } = await import('../lib/types/client/editor/word-highlight.js')
  const model = createFakeModel('foo bar\nfoo FOOD\nFOO foo')
  model.getLineContent = line => ('foo bar\nfoo FOOD\nFOO foo').split('\n')[line - 1] ?? ''
  const ranges = computeWordHighlightRanges(model, { lineNumber: 1, column: 2 })
  assert.deepEqual(ranges.map(r => [r.startLineNumber, r.startColumn, r.endLineNumber, r.endColumn]), [[1, 1, 1, 4], [2, 1, 2, 4], [3, 5, 3, 8]])
  assert.deepEqual(computeWordHighlightRanges(model, null), [])
  assert.deepEqual(computeWordHighlightRanges(createFakeModel('   '), { lineNumber: 1, column: 2 }), [], '纯空白行无词返回空')

  const calls = { set: [], clear: 0 }
  const instance = {
    getModel: () => model,
    getPosition: () => ({ lineNumber: 1, column: 2 }),
    createDecorationsCollection: () => ({
      set: (ds) => { calls.set.push(ds) },
      clear: () => { calls.clear++ },
    }),
  }
  const controller = new WordHighlightController(instance)
  assert.equal(controller.isEnabled(), false)
  assert.equal(controller.toggle(), true)
  assert.equal(controller.isEnabled(), true)
  assert.equal(calls.set.length, 1)
  assert.equal(calls.set[0].length, 3)
  assert.equal(calls.set[0][0].options.className, WORD_HIGHLIGHT_CLASS_NAME)
  // overviewRuler 标记：$state-warn 暗色 #F0B25C、Right lane（枚举值 4），不改动高亮开关语义
  for (const d of calls.set[0]) {
    assert.deepEqual(d.options.overviewRuler, { color: '#F0B25C', position: 4 })
  }
  assert.equal(controller.toggle(), false)
  assert.equal(controller.isEnabled(), false)
  assert.equal(calls.clear, 1, '关闭时清空一次自有装饰集合')
  assert.equal(calls.set.length, 1, '关闭后不再写入新高亮')
  controller.dispose()
})

test('SaveAsPanel CSS 守卫：圆角 0、--corum-glass-1 底色 token、1px var(--corum-glass-border) 边框、宽度 420–480px', () => {
  const css = read('src/client/editor/SaveAsPanel.module.css').replace(/\/\*[\s\S]*?\*\//g, '')
  const nonZero = [...css.matchAll(/border-radius\s*:\s*([^;]+);/g)].map(m => m[1].trim()).filter(v => v !== '0' && v !== '0px')
  assert.deepEqual(nonZero, [], `SaveAsPanel 存在非 r0 圆角: ${nonZero.join(', ')}`)
  const panelBlock = css.match(/\.panel\s*\{[^}]*\}/)?.[0] ?? ''
  assert.match(panelBlock, /width:\s*4[2-8]\dpx/)
  assert.match(panelBlock, /background:\s*var\(--corum-glass-1\)/)
  assert.match(panelBlock, /border:\s*1px\s+solid\s+var\(--corum-glass-border\)/)
  assert.match(panelBlock, /border-radius:\s*0/)
  assert.match(panelBlock, /box-shadow:\s*0 8px 24px rgba\(0, 0, 0, 0\.18\)/)
})

test('A6 面包屑回溯计数源码守卫：纯数字 entries.length（栈长度），不再输出 `index+1/length`', () => {
  const crumbSrc = read('src/client/editor/Breadcrumb.tsx')
  assert.match(crumbSrc, /className=\{css\.crumbCount\}>\{String\(navHistory\.entries\.length\)\}</)
  assert.doesNotMatch(crumbSrc, /\$\{navHistory\.index\s*\+\s*1\}\/\$\{navHistory\.entries\.length\}/)
  const crumbCss = read('src/client/editor/EditorColumn.module.css')
  const countBlock = crumbCss.match(/\.crumbCount\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(countBlock, /font-family:\s*'JetBrains Mono',/)
  assert.match(countBlock, /font-size:\s*calc\(10px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(countBlock, /color:\s*var\(--dsw-alias-label-tertiary\)/)
})

test('A7/B3 文件图标 token CSS 守卫：soe23 核心 6 档 token 的 light/dark 稿面值均在，且不改动全局 token 表', () => {
  const expCss = read('src/client/editor/ExplorerPane.module.css')
  const sixTokens = [
    { tone: 'folder-icon', light: '#B07A1F', dark: '#E6B85C' },
    { tone: 'file-tsx', light: '#0E7490', dark: '#67D8EE' },
    { tone: 'file-css', light: '#7C3AED', dark: '#C4A5FF' },
    { tone: 'file-ts', light: '#2B6CB0', dark: '#7CB3FF' },
    { tone: 'file-json', light: '#B45309', dark: '#F0B25C' },
    { tone: 'file-md', light: '#2F6F9F', dark: '#8CC8EE' },
  ]
  for (const { tone, light, dark } of sixTokens) {
    assert.match(
      expCss,
      new RegExp(`\\.fileIcon\\[data-tone="${tone}"\\][^{]*\\{[^}]*color:\\s*var\\(--corum-${tone},\\s*${light}\\)`),
      `缺少 ${tone} light 稿面值 ${light}`,
    )
    assert.match(
      expCss,
      new RegExp(`body\\[data-ds-dark-theme\\][^{]*\\.fileIcon\\[data-tone="${tone}"\\][^{]*\\{[^}]*color:\\s*var\\(--corum-${tone},\\s*${dark}\\)`),
      `缺少 ${tone} dark 稿面值 ${dark}`,
    )
  }
  // 目录与文件 SVG 默认宽高 11×11
  assert.match(expCss, /\.dirIcon\s*\{[^}]*width:\s*11px[^}]*height:\s*11px/)
  assert.match(expCss, /\.fileIcon\s*\{[^}]*width:\s*11px[^}]*height:\s*11px/)

  const expTsx = read('src/client/editor/ExplorerPane.tsx')
  for (const [iconName, tone] of [
    ['Atom', 'file-tsx'], ['Palette', 'file-css'], ['FileCode', 'file-ts'],
    ['Braces', 'file-json'], ['BookOpen', 'file-md'], ['File', 'label-tertiary'],
  ]) {
    assert.ok(expTsx.includes(`Icon: ${iconName},`), `缺少映射组件 ${iconName}`)
    assert.ok(expTsx.includes(`tone: '${tone}'`), `缺少映射 token ${tone}`)
  }
  assert.match(expTsx, /data-tone=\{entry\.tone\}/)
  assert.match(expTsx, /data-icon=\{entry\.icon\}/)
})

// 缩进基准 6 → 10（缺陷 4）：稿面树行 `padding: [0, 8, 0, 6]` 之后第一个子节点是占位 `indent`
// 空框，图标与它之间还要再吃一个 `gap: 4` ⇒ 6 + 4 = 10。按正确设计值收紧，非放宽。
test('B4 树行层级缩进源码守卫：depth 每级 14px（0/14/28 缩进框 + 基准 10），两处 paddingLeft 一致', () => {
  const expTsx = read('src/client/editor/ExplorerPane.tsx')
  assert.match(expTsx, /const renderNode = \(path: string, entry: FsEntry, depth: number\)/)
  assert.match(expTsx, /style=\{\{ paddingLeft: 10 \+ depth \* 14 \}\}/)
  // 行内重命名输入行那处同基准（否则重命名态文字与常态错位 4px）
  assert.equal([...expTsx.matchAll(/paddingLeft: (\d+) \+ depth \* 14/g)].length, 2)
  assert.doesNotMatch(expTsx, /paddingLeft: 6 \+ depth/)
  assert.match(expTsx, /renderNode\(joinPath\(path, child\.name\), child, depth \+ 1\)/)
  assert.match(expTsx, /rootEntries\?\.map\(entry => renderNode\(joinPath\('\/', entry\.name\), entry, 0\)\)/)
})

test('B6 菜单底色守卫：$menu-bg light #FFFFFF / dark #1B1B27（tabOverflow / tabContext / editorContext 三处），不用 --corum-popup-bg', () => {
  const editorCss = read('src/client/editor/EditorColumn.module.css')
  for (const sel of ['tabOverflowMenu', 'tabContextMenu', 'editorContextMenu']) {
    const block = editorCss.match(new RegExp(`\\.${sel}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
    assert.notEqual(block, '', `缺少 .${sel} 规则`)
    assert.match(block, /background:\s*#FFFFFF/)
    assert.doesNotMatch(block, /--corum-popup-bg/)
    assert.match(editorCss, new RegExp(`body\\[data-ds-dark-theme\\]\\s+\\.${sel}[^{]*\\{\\s*background:\\s*#1B1B27`), `缺少 .${sel} dark #1B1B27`)
  }
})

test('S1 tab 条图标守卫（jg7WK）：普通文件 file-code 12×12、图片 image 12×12，颜色选中 $label-primary / 非选中 $label-tertiary；溢出菜单项 cF5Mq file-code $label-tertiary', () => {
  const editorCss = read('src/client/editor/EditorColumn.module.css')
  const iconBlock = editorCss.match(/\.tabFileIcon\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(iconBlock, '', '缺少 .tabFileIcon 规则')
  assert.match(iconBlock, /color:\s*var\(--dsw-alias-label-tertiary\)/)
  assert.match(editorCss, /\.tabFileIcon svg\s*\{[^}]*width:\s*12px[^}]*height:\s*12px/)

  const activeBlock = editorCss.match(/\.tabActive\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(activeBlock, /color:\s*var\(--dsw-alias-label-primary\)/)
  const activeIconBlock = editorCss.match(/\.tabActive\s+\.tabFileIcon\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(activeIconBlock, '', '缺少 .tabActive .tabFileIcon 规则')
  assert.match(activeIconBlock, /color:\s*var\(--dsw-alias-label-primary\)/)

  const overflowIconBlock = editorCss.match(/\.tabOverflowItemIcon\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(overflowIconBlock, /color:\s*var\(--dsw-alias-label-tertiary\)/)
  assert.match(editorCss, /\.tabOverflowItemIcon svg\s*\{[^}]*width:\s*12px[^}]*height:\s*12px/)

  const colTsx = read('src/client/editor/EditorColumn.tsx')
  assert.doesNotMatch(colTsx, /<FileTypeIcon\b/, 'EditorColumn 非资源管理器树内不得再使用 FileTypeIcon')
  assert.doesNotMatch(colTsx, /import\s*\{[^}]*\bFileTypeIcon\b[^}]*\}\s*from\s*'\.\/ExplorerPane\.tsx'/, 'EditorColumn 不应再从 ExplorerPane 引入 FileTypeIcon')
  assert.match(colTsx, /<span className=\{css\.tabFileIcon\}><TabFileIcon tab=\{tab\} \/><\/span>/)
  // S10 `IwN1h` 事实变更：Markdown tab 在普通 file-code / image 之前单独返回 book-open 12×12（$file-md）。
  assert.match(colTsx, /<BookOpen size=\{12\} strokeWidth=\{1\.8\} className=\{css\.tabFileIconMd\}/)
  assert.match(colTsx, /<ImageIcon size=\{12\} strokeWidth=\{1\.8\} \/> : <FileCode size=\{12\} strokeWidth=\{1\.8\} \/>/)
  assert.match(colTsx, /<span className=\{css\.tabOverflowItemIcon\}><FileCode size=\{12\} strokeWidth=\{1\.8\} \/><\/span>/)
})

test('S2 diff 主题对账：增删行前景色 $add-text/$del-text 双值 + 浅色整行底色修复 + 三类语义色与字内底色未改', () => {
  const themeSrc = read('src/client/editor/monaco-theme.ts')
  // 三类语义色规则原样保留（keyword accent / string state-success / comment label-tertiary）
  assert.match(themeSrc, /\{ token: '', foreground: labelPrimary\.slice\(1\) \}/)
  assert.match(themeSrc, /\{ token: 'keyword', foreground: brandAccent\.slice\(1\) \}/)
  assert.match(themeSrc, /\{ token: 'string', foreground: stateSuccess\.slice\(1\) \}/)
  assert.match(themeSrc, /\{ token: 'comment', foreground: labelTertiary\.slice\(1\) \}/)
  const semanticFn = themeSrc.match(/function semanticRules\([^)]*\):[^\{]+\{[\s\S]*?\n\}/)?.[0] ?? ''
  assert.doesNotMatch(semanticFn, /add-text|del-text|1F6B4F|B3261E|5FD3A6|FF7B6E/)

  // light 分支（第一个 corum-light 块）
  const lightBlock = themeSrc.split("'corum-light': {")[1]?.split("'corum-dark': {")[0] ?? ''
  const darkBlock = themeSrc.split("'corum-dark': {")[1]?.split('/** Registered-once flag')[0] ?? ''
  assert.notEqual(lightBlock, '', '缺少 corum-light colors 块')
  assert.notEqual(darkBlock, '', '缺少 corum-dark colors 块')
  // 浅色整行底色改为 add/del 一族浅色 #1F6B4F14 / #B3261E14（与 light gutter 对齐）；dark 保持 #5FD3A614 / #FF7B6E14
  assert.match(lightBlock, /'diffEditor\.insertedLineBackground':\s*'#1F6B4F14'/)
  assert.match(lightBlock, /'diffEditor\.removedLineBackground':\s*'#B3261E14'/)
  assert.match(darkBlock, /'diffEditor\.insertedLineBackground':\s*'#5FD3A614'/)
  assert.match(darkBlock, /'diffEditor\.removedLineBackground':\s*'#FF7B6E14'/)
  // 字内底色与 gutter 原有正确值不变
  assert.match(lightBlock, /'diffEditor\.insertedTextBackground':\s*'#1F6B4F33'/)
  assert.match(lightBlock, /'diffEditor\.removedTextBackground':\s*'#B3261E33'/)
  assert.match(darkBlock, /'diffEditor\.insertedTextBackground':\s*'#5FD3A633'/)
  assert.match(darkBlock, /'diffEditor\.removedTextBackground':\s*'#FF7B6E33'/)
  assert.match(lightBlock, /'diffEditorGutter\.insertedLineBackground':\s*'#1F6B4F14'/)
  assert.match(lightBlock, /'diffEditorGutter\.removedLineBackground':\s*'#B3261E14'/)
  assert.match(darkBlock, /'diffEditorGutter\.insertedLineBackground':\s*'#5FD3A614'/)
  assert.match(darkBlock, /'diffEditorGutter\.removedLineBackground':\s*'#FF7B6E14'/)

  // 增删行前景色（CSS 覆盖 inlineClassName + +/- 符号）：$add-text light #1F6B4F / dark #5FD3A6；$del-text light #B3261E / dark #FF7B6E
  const editorCss = read('src/client/editor/EditorColumn.module.css')
  assert.match(editorCss, /\.diffView\s+:global\(\.monaco-editor\s+\.diff-fg-added\)\s*\{\s*color:\s*#1F6B4F\s*!important;\s*\}/)
  assert.match(editorCss, /\.diffView\s+:global\(\.monaco-editor\s+\.diff-fg-removed\)\s*\{\s*color:\s*#B3261E\s*!important;\s*\}/)
  assert.match(editorCss, /body\[data-ds-dark-theme\]\s+\.diffView\s+:global\(\.monaco-editor\s+\.diff-fg-added\)\s*\{\s*color:\s*#5FD3A6\s*!important;\s*\}/)
  assert.match(editorCss, /body\[data-ds-dark-theme\]\s+\.diffView\s+:global\(\.monaco-editor\s+\.diff-fg-removed\)\s*\{\s*color:\s*#FF7B6E\s*!important;\s*\}/)
  // 增删 +/- 符号也走同一组色
  assert.match(editorCss, /insert-sign\)[\s\S]*?color:\s*#1F6B4F\s*!important/)
  assert.match(editorCss, /delete-sign\)[\s\S]*?color:\s*#B3261E\s*!important/)

  // DiffViewer 确实挂上 inlineClassName 装饰（不是死 CSS）
  const diffSrc = read('src/client/editor/DiffViewer.tsx')
  assert.match(diffSrc, /inlineClassName:\s*'diff-fg-added'/)
  assert.match(diffSrc, /inlineClassName:\s*'diff-fg-removed'/)
  assert.match(diffSrc, /createDecorationsCollection\(\)/)
})

test('S2 diff tab 图标/文案、面包屑 diff 计数与两个按钮规格守卫', () => {
  const colTsx = read('src/client/editor/EditorColumn.tsx')
  assert.match(colTsx, /import\s*\{[^}]*\bFileDiff\b[^}]*\}\s*from\s*'lucide-react'/)
  assert.match(colTsx, /if \(tab\.diff !== undefined\) return <FileDiff size=\{12\} strokeWidth=\{1\.8\} \/>/)
  // 单文件 diff 加 `diff · ` 前缀，双文件对比保持 `A ↔ B`
  assert.match(colTsx, /title:\s*`diff · \$\{name\}`/)
  assert.match(colTsx, /title:\s*`\$\{nameA\} ↔ \$\{nameB\}`/)
  // 面包屑传入 diffCountLabel（仅 diff tab），引用内容走既有 addSelectionToConversation
  assert.match(colTsx, /diffCountLabel=\{tab\.diff !== undefined/)
  assert.match(colTsx, /addSelectionToConversation\(absolute,/)
  assert.match(colTsx, /formatDiffBreadcrumbCount\(tabDiffSummary\)/)

  const crumbSrc = read('src/client/editor/Breadcrumb.tsx')
  const spacerIdx = crumbSrc.indexOf('className={css.spacer}')
  const diffIdx = crumbSrc.indexOf('data-crumb-diff-count=')
  const navIdx = crumbSrc.indexOf('className={css.crumbNav}')
  assert.ok(spacerIdx !== -1 && diffIdx > spacerIdx && navIdx > diffIdx, '面包屑顺序必须是 spacer → diffCount → nav-history')
  const editorCss = read('src/client/editor/EditorColumn.module.css')
  const crumbDiffBlock = editorCss.match(/\.crumbDiffCount\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(crumbDiffBlock, /font-family:\s*'Inter'/)
  assert.match(crumbDiffBlock, /font-size:\s*calc\(10\.5px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(crumbDiffBlock, /font-weight:\s*normal/)
  assert.match(crumbDiffBlock, /color:\s*var\(--dsw-alias-label-tertiary\)/)

  // 两个按钮：CSS r0 / 24 高 / 字号缩放 / 配色；暂存降级 disabled + title
  const stageBlock = editorCss.match(/\.diffStageBtn\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(stageBlock, '', '缺少 .diffStageBtn 规则')
  assert.match(stageBlock, /height:\s*24px/)
  assert.match(stageBlock, /border-radius:\s*0/)
  assert.match(stageBlock, /font-size:\s*calc\(11px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(stageBlock, /border:\s*1px\s+solid\s+var\(--corum-brand-border-30\)/)
  assert.match(stageBlock, /background:\s*var\(--corum-accent-tint\)/)
  const stageLabelBlock = editorCss.match(/\.diffStageBtnLabel\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(stageLabelBlock, /font-family:\s*'Inter'/)
  assert.match(stageLabelBlock, /font-weight:\s*500/)
  assert.match(stageLabelBlock, /color:\s*var\(--corum-brand-accent\)/)
  assert.match(stageLabelBlock, /font-size:\s*calc\(11px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)

  const refBlock = editorCss.match(/\.diffReferenceBtn\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(refBlock, '', '缺少 .diffReferenceBtn 规则')
  assert.match(refBlock, /height:\s*24px/)
  assert.match(refBlock, /border-radius:\s*0/)
  assert.match(refBlock, /font-size:\s*calc\(11px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(refBlock, /border:\s*1px\s+solid\s+var\(--corum-glass-border\)/)
  assert.match(refBlock, /background:\s*var\(--corum-glass-2\)/)
  assert.match(refBlock, /gap:\s*5px/)
  const refLabelBlock = editorCss.match(/\.diffReferenceBtnLabel\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(refLabelBlock, /font-family:\s*'Inter'/)
  assert.match(refLabelBlock, /font-weight:\s*normal/)
  assert.match(refLabelBlock, /color:\s*var\(--dsw-alias-label-secondary\)/)
  const refSvgBlock = editorCss.match(/\.diffReferenceBtn\s+svg\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(refSvgBlock, /width:\s*11px/)
  assert.match(refSvgBlock, /height:\s*11px/)
  assert.match(refSvgBlock, /color:\s*var\(--dsw-alias-label-secondary\)/)

  const diffSrc = read('src/client/editor/DiffViewer.tsx')
  assert.match(diffSrc, /import\s*\{[^}]*\bMessageSquarePlus\b[^}]*\}\s*from\s*'lucide-react'/)
  assert.match(diffSrc, /<MessageSquarePlus size=\{11\}/)
  // 暂存按钮 disabled + title，不做假按钮
  assert.match(diffSrc, /disabled\s*\n\s*title="暂存能力尚未接入"/)
  // 位置顺序：spacer → 暂存 → 引用到上下文 → diffActions
  const spacerPos = diffSrc.indexOf('<div className={css.spacer} />')
  const stagePos = diffSrc.indexOf('className={css.diffStageBtn}')
  const refPos = diffSrc.indexOf('className={css.diffReferenceBtn}')
  const actionsPos = diffSrc.indexOf('className={css.diffActions}')
  assert.ok(spacerPos !== -1 && stagePos > spacerPos && refPos > stagePos && actionsPos > refPos, 'diff-head 按钮顺序必须是 spacer → 暂存变更 → 引用到上下文 → 视图动作')
})

test('S3 素材预览 CSS 逐值守卫：assetPreviewToolbar 36 / gap 4 / 26 高按钮 / 图标尺寸 / 棋盘格独立层 / info 22', () => {
  const editorCss = read('src/client/editor/EditorColumn.module.css').replace(/\/\*[\s\S]*?\*\//g, '')
  const block = selector => {
    const found = editorCss.match(new RegExp(`${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`))
    assert.notEqual(found, null, `缺少 ${selector} 规则`)
    return found[1]
  }

  // 独立类名：绝不能是 Markdown 专用的 .previewToolbar（后者 justify-content: flex-end）
  const previewToolbarBlock = block('.previewToolbar')
  assert.match(previewToolbarBlock, /justify-content:\s*flex-end/)
  const toolbar = block('.assetPreviewToolbar')
  assert.match(toolbar, /display:\s*flex/)
  assert.match(toolbar, /align-items:\s*center/)
  assert.match(toolbar, /height:\s*36px/)
  assert.match(toolbar, /box-sizing:\s*border-box/)
  assert.match(toolbar, /gap:\s*4px/)
  assert.match(toolbar, /padding:\s*0 12px/)
  assert.match(toolbar, /background:\s*var\(--corum-glass-1\)/)
  assert.match(toolbar, /border-bottom:\s*1px solid var\(--corum-glass-border\)/)
  assert.match(toolbar, /border-radius:\s*0/)
  assert.doesNotMatch(toolbar, /justify-content:\s*flex-end/)

  const fileName = block('.assetPreviewFileName')
  assert.match(fileName, /font-family:\s*'Inter'/)
  assert.match(fileName, /font-size:\s*calc\(12px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(fileName, /font-weight:\s*600/)
  assert.match(fileName, /color:\s*var\(--dsw-alias-label-primary\)/)

  const dims = block('.assetPreviewDims')
  assert.match(dims, /font-family:\s*'Inter'/)
  assert.match(dims, /font-size:\s*calc\(11px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(dims, /font-weight:\s*normal/)
  assert.match(dims, /color:\s*var\(--dsw-alias-label-tertiary\)/)

  const btn = block('.assetPreviewBtn')
  assert.match(btn, /height:\s*26px/)
  assert.match(btn, /gap:\s*5px/)
  assert.match(btn, /padding:\s*0 8px/)
  assert.match(btn, /border:\s*none/)
  assert.match(btn, /border-radius:\s*0/)
  assert.match(btn, /background:\s*transparent/)
  assert.match(btn, /font-size:\s*calc\(11\.5px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(btn, /font-weight:\s*normal/)
  assert.match(btn, /color:\s*var\(--dsw-alias-label-secondary\)/)

  const icon = block('.assetPreviewIcon')
  assert.match(icon, /width:\s*13px/)
  assert.match(icon, /height:\s*13px/)
  assert.match(icon, /color:\s*var\(--dsw-alias-label-secondary\)/)

  const zoom = block('.assetPreviewZoom')
  assert.match(zoom, /font-size:\s*calc\(11\.5px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(zoom, /font-weight:\s*normal/)
  assert.match(zoom, /color:\s*var\(--dsw-alias-label-secondary\)/)

  const sep = block('.assetPreviewSep')
  assert.match(sep, /width:\s*1px/)
  assert.match(sep, /height:\s*14px/)
  assert.match(sep, /background:\s*var\(--corum-glass-border\)/)

  const activeRule = editorCss.match(/\.assetPreviewBtnActive,\s*\.assetPreviewBtnActive:hover\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(activeRule, '', '缺少 .assetPreviewBtnActive 激活态规则')
  assert.match(activeRule, /background:\s*var\(--corum-accent-tint\)/)
  const activeIcon = editorCss.match(/\.assetPreviewBtnActive \.assetPreviewCheckerIcon\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(activeIcon, /color:\s*var\(--corum-brand-accent\)/)
  const activeLabel = editorCss.match(/\.assetPreviewBtnActive \.assetPreviewCheckerLabel\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(activeLabel, /font-family:\s*'Inter'/)
  assert.match(activeLabel, /font-size:\s*calc\(11\.5px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(activeLabel, /font-weight:\s*600/)
  assert.match(activeLabel, /color:\s*var\(--dsw-alias-label-primary\)/)
  const checkerIcon = block('.assetPreviewCheckerIcon')
  assert.match(checkerIcon, /width:\s*12px/)
  assert.match(checkerIcon, /height:\s*12px/)

  // 画布与独立棋盘格层：canvas 字面值 #0B0B13；棋盘格独立 div 铺图片下方，颜色 #FFFFFF08；图片 1px $glass-border
  const canvas = block('.assetPreviewCanvas')
  assert.match(canvas, /background:\s*#0B0B13/)
  const checkerboard = block('.assetPreviewCheckerboard')
  assert.match(checkerboard, /background-color:\s*#FFFFFF08/)
  const previewImg = block('.previewImg')
  assert.match(previewImg, /border:\s*1px solid var\(--corum-glass-border\)/)
  assert.doesNotMatch(previewImg, /repeating-conic-gradient/)
  assert.match(previewImg, /border-radius:\s*0/)

  // info 条 TpcAp：高 22、top 1px $glass-border、Inter 11 normal $label-tertiary、r0
  const info = block('.assetPreviewInfo')
  assert.match(info, /height:\s*22px/)
  assert.match(info, /border-top:\s*1px solid var\(--corum-glass-border\)/)
  assert.match(info, /border-radius:\s*0/)
  const infoLeft = block('.assetPreviewInfoLeft')
  assert.match(infoLeft, /font-family:\s*'Inter'/)
  assert.match(infoLeft, /font-size:\s*calc\(11px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(infoLeft, /font-weight:\s*normal/)
  assert.match(infoLeft, /color:\s*var\(--dsw-alias-label-tertiary\)/)
  const infoRight = block('.assetPreviewInfoRight')
  assert.match(infoRight, /font-size:\s*calc\(11px\s*\*\s*var\(--corum-ui-font-scale,\s*1\)\)/)
  assert.match(infoRight, /color:\s*var\(--dsw-alias-label-tertiary\)/)

  // 源码守卫：工具条类名独立于 Markdown .previewToolbar；滚轮非 passive；setPointerCapture try/catch
  const previewSrc = read('src/client/editor/PreviewView.tsx')
  assert.match(previewSrc, /className=\{css\.assetPreviewToolbar\}/)
  assert.doesNotMatch(previewSrc, /css\.previewToolbar\b/)
  assert.match(previewSrc, /addEventListener\('wheel',\s*onWheel,\s*\{\s*passive:\s*false\s*\}\)/)
  assert.match(previewSrc, /event\.preventDefault\(\)/)
  assert.match(previewSrc, /try\s*\{\s*event\.currentTarget\.setPointerCapture/)
  assert.match(previewSrc, /window\.addEventListener\('pointermove'/)
  assert.match(previewSrc, /window\.addEventListener\('pointerup'/)
})

test('S5 查找替换横幅 CSS 守卫（C7DXv）：文档流内嵌、padding 8-12、三行 34/32/30、r0、1px 分隔线、底色 light #FFFFFF / dark #1B1B27 与字号颜色 token', () => {
  const editorCss = read('src/client/editor/EditorColumn.module.css').replace(/\/\*[\s\S]*?\*\//g, '')
  const block = (sel) => editorCss.match(new RegExp(`\\.${sel}\\s*\\{([^}]*)\\}`))?.[1] ?? ''

  const banner = block('findBanner')
  assert.notEqual(banner, '')
  assert.match(banner, /flex:\s*none/)
  assert.doesNotMatch(banner, /position:\s*(absolute|fixed)/)
  assert.match(banner, /padding:\s*8px 12px/)
  assert.match(banner, /border-radius:\s*0/)
  assert.match(banner, /background:\s*#FFFFFF/)
  assert.match(editorCss, /body\[data-ds-dark-theme\]\s+\.findBanner\s*\{\s*background:\s*#1B1B27/)

  assert.match(block('findRow1'), /height:\s*34px/)
  assert.match(block('findRow1'), /gap:\s*8px/)
  assert.doesNotMatch(block('findRow1'), /border-top/)
  assert.match(block('findRow2'), /height:\s*32px/)
  assert.match(block('findRow2'), /border-top:\s*1px solid var\(--corum-glass-border\)/)
  assert.match(block('findRow3'), /height:\s*30px/)
  assert.match(block('findRow3'), /border-top:\s*1px solid var\(--corum-glass-border\)/)
  assert.match(block('findRow3'), /gap:\s*6px/)

  assert.match(block('findRowIcon'), /width:\s*13px/)
  assert.match(block('findRowIcon'), /height:\s*13px/)
  assert.match(block('findRowIcon'), /color:\s*var\(--dsw-alias-label-tertiary\)/)
  assert.match(block('findInput'), /font-family:\s*'JetBrains Mono'/)
  assert.match(block('findInput'), /font-size:\s*calc\(12\.5px \* var\(--corum-ui-font-scale, 1\)\)/)
  assert.match(block('findInputPrimary'), /color:\s*var\(--dsw-alias-label-primary\)/)
  assert.match(block('findInputSecondary'), /color:\s*var\(--dsw-alias-label-secondary\)/)
  assert.match(block('findCount'), /font-family:\s*'Inter'/)
  assert.match(block('findCount'), /font-size:\s*calc\(11px \* var\(--corum-ui-font-scale, 1\)\)/)
  assert.match(block('findCount'), /color:\s*var\(--dsw-alias-label-tertiary\)/)

  assert.match(block('findActionBtn'), /height:\s*22px/)
  assert.match(block('findActionBtn'), /background:\s*var\(--corum-glass-2\)/)
  assert.match(block('findActionBtn'), /font-size:\s*calc\(11\.5px \* var\(--corum-ui-font-scale, 1\)\)/)
  assert.match(block('findActionBtn'), /font-weight:\s*600/)
  assert.match(block('findActionBtn'), /color:\s*var\(--dsw-alias-label-primary\)/)

  assert.match(block('findToggle'), /height:\s*22px/)
  assert.match(block('findToggle'), /border:\s*1px solid var\(--corum-glass-border\)/)
  assert.match(block('findToggle'), /background:\s*transparent/)
  assert.match(block('findToggle'), /font-size:\s*calc\(11px \* var\(--corum-ui-font-scale, 1\)\)/)
  assert.match(block('findToggle'), /font-weight:\s*600/)
  assert.match(block('findToggle'), /color:\s*var\(--dsw-alias-label-secondary\)/)
  assert.match(block('findToggleOn'), /background:\s*var\(--dsw-alias-brand-primary\)/)
  assert.match(block('findToggleOn'), /color:\s*var\(--corum-label-on-brand\)/)
  assert.match(block('findEscHint'), /font-size:\s*calc\(10\.5px \* var\(--corum-ui-font-scale, 1\)\)/)
  assert.match(block('findEscHint'), /color:\s*var\(--dsw-alias-label-tertiary\)/)

  // 内置悬浮 find widget 隐藏（不弹双查找框），旧的 500px MutationObserver 强撑 CSS 已删除
  assert.match(editorCss, /:global\(\.monaco-editor \.find-widget\),\s*:global\(\.monaco-editor \.findOptionsWidget\)\s*\{\s*display:\s*none !important;/)
  assert.ok(!editorCss.includes('min-width: 500px !important'))

  const findTsx = read('src/client/editor/FindReplaceBanner.tsx')
  assert.ok(!findTsx.includes('explorerWidth'), '替换 placeholder 不得硬编码稿面示例词 explorerWidth')
  assert.match(findTsx, /placeholder="查找"/)
  assert.match(findTsx, /placeholder="替换为"/)
  assert.match(read('src/client/editor/EditorColumn.tsx'), /<FindReplaceBanner/)
})

test('S6 分栏整改 CSS 守卫：非焦点栏 tab 无 accent 下划无整栏描边、sash 1px 透明热区、B 组 26×26 唤出钮 13×13 图标', () => {
  const editorCss = read('src/client/editor/EditorColumn.module.css')
  const colTsx = read('src/client/editor/EditorColumn.tsx')

  // 1. 非焦点栏 active tab：glass-2 下缘面 + 代码同底色 bg-deep、box-shadow: none（无 accent 下划）、无 border/outline 整栏描边
  const unfocusedBlock = editorCss.match(/\.tabsUnfocused\s+\.tabActive\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(unfocusedBlock, '', '缺少 .tabsUnfocused .tabActive 规则')
  assert.match(unfocusedBlock, /var\(--corum-glass-2\)/, '非焦点栏 active tab 需含 $glass-2')
  assert.match(unfocusedBlock, /var\(--corum-bg-deep\)/, '非焦点栏 active tab 需代码同底色 $bg-deep')
  assert.doesNotMatch(unfocusedBlock, /inset\s+0\s+-2px|brand-accent/, '非焦点栏 active tab 禁止 accent 下划线')
  assert.doesNotMatch(unfocusedBlock, /(?:^|;)\s*(?:border|outline)(?:-[\w-]+)?\s*:/, '非焦点栏 tab 禁止整栏描边')
  // 非焦点 tab 条容器不挂抢焦点 border 样式
  const unfocusedLines = editorCss.split('\n').filter(l => l.trim().startsWith('.tabsUnfocused'))
  assert.ok(unfocusedLines.length >= 1)
  for (const line of unfocusedLines) {
    assert.doesNotMatch(line, /border|outline/, '不得在 tab 条容器上写 border/outline 抢焦点')
  }

  // 2. 分栏 sash：可视宽仍 1px `$glass-border`（既有守卫不放宽），热区 ::after 透明左右各扩 4px，cursor col-resize
  const sashBlock = editorCss.match(/\.tabBarSash\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(sashBlock, /width:\s*1px/)
  assert.match(sashBlock, /background:\s*var\(--corum-glass-border\)/)
  assert.match(sashBlock, /cursor:\s*col-resize/)
  assert.match(sashBlock, /position:\s*relative/, 'sash 自身必须有 position: relative，使 ::after 相对 sash 而非父容器解析')
  const sashAfterBlock = editorCss.match(/\.tabBarSash::after\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(sashAfterBlock, '', '缺少 .tabBarSash::after 热区规则')
  assert.match(sashAfterBlock, /position:\s*absolute/)
  assert.match(sashAfterBlock, /left:\s*-4px/)
  assert.match(sashAfterBlock, /right:\s*-4px/)
  assert.doesNotMatch(sashAfterBlock, /background\s*:/, 'sash 热区必须透明不加宽可见色带')
  assert.doesNotMatch(sashAfterBlock, /width:\s*100%/, 'sash 热区不得 width: 100% 铺满父容器')
  assert.doesNotMatch(sashAfterBlock, /(?:^|;)\s*inset\s*:/, 'sash 热区不得 inset: 0 铺满父容器')
  // 资源管理器之间的 .sash 160–360 原逻辑不动
  assert.match(editorCss, /\.sash\s*\{[^}]*width:\s*1px[^}]*cursor:\s*col-resize/)
  assert.match(colTsx, /onSashMouseDown/, '资源管理器 sash 拖拽处理器保留')
  assert.match(colTsx, /EXPLORER_MIN_WIDTH = 160/)
  assert.match(colTsx, /EXPLORER_MAX_WIDTH = 360/)

  // 3. B 组分栏第 3 钮 `ipkgA`：26×26 · panel-right-open 13×13 · `$label-secondary`（CSS 变量 `--dsw-alias-label-secondary`）· 无 $glass-3 底
  const bBtnBlock = editorCss.match(/\.editorActions\s*>\s*\.btnOpenExplorerSplit,\s*\.editorActions\s*>\s*\.btnOpenExplorerSplit:not\(:disabled\)\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.notEqual(bBtnBlock, '', '缺少 B 组 .btnOpenExplorerSplit 26×26 覆写规则')
  assert.match(bBtnBlock, /width:\s*26px/)
  assert.match(bBtnBlock, /height:\s*26px/)
  assert.match(bBtnBlock, /color:\s*var\(--dsw-alias-label-secondary\)/)
  assert.doesNotMatch(bBtnBlock, /--corum-glass-3/)
  const bBtnSvgBlock = editorCss.match(/\.editorActions\s*>\s*\.btnOpenExplorerSplit svg\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(bBtnSvgBlock, /width:\s*13px/)
  assert.match(bBtnSvgBlock, /height:\s*13px/)
  assert.match(colTsx, /splitEditor\s*&&\s*groupId\s*===\s*'B'[\s\S]*?<PanelRightOpen size=\{13\}/, '分栏态只有 B 组渲染 13px 的 PanelRightOpen')
  assert.match(colTsx, /isFocused=\{!splitEditor\s*\|\|\s*groupId\s*===\s*effectiveFocusGroup\}/, 'EditorTabStrip 必须收到基于聚焦组的 isFocused')
  // 状态栏仍全局唯一 1 个（data-editor-statusbar 在 EditorColumn.tsx 只出现一次）
  assert.equal((colTsx.match(/data-editor-statusbar=""/g) ?? []).length, 1, '状态栏必须全局唯一 1 个')
  // 右键「在下方拆分」disabled 占位保留未删
  assert.match(colTsx, /<button type="button" className=\{css\.tabMenuItem\} disabled title="下方拆分（纵向分栏）尚未实现">/)
})
