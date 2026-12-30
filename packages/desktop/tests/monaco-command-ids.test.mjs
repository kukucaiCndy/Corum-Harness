/**
 * Monaco command id 真实性守卫（防 F3 `actions.find.next` 类事故复发）：
 *
 * 背景：S19 在 `MonacoEditor.tsx` 的 `corum.word-highlight-next` 里调了
 * `instance.trigger('keyboard', 'actions.find.next', null)` —— 该 id 在 monaco-editor@0.56
 * 并不存在，导致编辑器内每次 F3（高亮关闭时）都抛 `command 'actions.find.next' not found`。
 * 0.56 真实 id 是 `editor.action.nextMatchFindAction`（`findModel.js:52` `FIND_IDS`、
 * `findController.js:609` `registerMultiEditorAction`）。S20 修复改走 S5 `FindSession.moveNext()`
 * （`CommonFindController.moveToNextMatch()`，`findController.js:287`），不再拼不存在的 command id。
 *
 * 本测试：
 * 1. 断言 `actions.find.next` 不在 Monaco 0.56 已注册 id 集合中，且 `MonacoEditor.tsx` 不再出现它；
 * 2. 断言 `corum.word-highlight-next` 高亮关闭分支调用 `findSession.moveNext()`；
 * 3. 可执行守卫：把 `MonacoEditor.tsx` 里所有字面量 `.trigger('...', '<id>')`（含 `instance.trigger(`）
 *    以及 `EditorColumn.tsx` / `editor-context-menu.tsx` 传给 Monaco `trigger` 的字符串字面量 id，
 *    逐一比对 Monaco 0.56 ESM 源码里真实注册的命令集合（`id: '...'` / `this.id = '...'` 字面量
 *    + `findModel.js` `FIND_IDS` 常量表），不存在即 fail。
 * 4. 源码文本守卫：`revealWordOccurrence` 支持 `{ focus: false, afterReveal }`（面板 F3 不抢焦点）。
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const here = dirname(fileURLToPath(import.meta.url))
const editorDir = join(here, '..', 'src', 'client', 'editor')
const monacoVsDir = join(here, '..', 'node_modules', 'monaco-editor', 'esm', 'vs')

function listJsFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listJsFiles(p))
    else if (entry.name.endsWith('.js')) out.push(p)
  }
  return out
}

/** 收集 Monaco 0.56 源码中所有静态注册的命令 / action id。 */
function collectMonacoRegisteredIds() {
  const ids = new Set()
  for (const file of listJsFiles(monacoVsDir)) {
    const src = readFileSync(file, 'utf8')
    for (const m of src.matchAll(/\bid:\s*'([^']+)'/g)) ids.add(m[1])
    for (const m of src.matchAll(/\bthis\.id\s*=\s*'([^']+)'/g)) ids.add(m[1])
  }
  const findModel = readFileSync(join(monacoVsDir, 'editor', 'contrib', 'find', 'browser', 'findModel.js'), 'utf8')
  const block = findModel.match(/const FIND_IDS = \{([\s\S]*?)\};/)?.[1] ?? ''
  for (const m of block.matchAll(/:\s*'([^']+)'/g)) ids.add(m[1])
  return ids
}

test('Monaco 0.56 不存在 `actions.find.next`，真实「下一个匹配」id 为 `editor.action.nextMatchFindAction`', () => {
  const ids = collectMonacoRegisteredIds()
  assert.ok(!ids.has('actions.find.next'), 'actions.find.next 在 Monaco 0.56 中不应存在')
  assert.ok(ids.has('editor.action.nextMatchFindAction'), 'editor.action.nextMatchFindAction 必须在 FIND_IDS 中')

  const monacoEditorSrc = readFileSync(join(editorDir, 'MonacoEditor.tsx'), 'utf8')
  assert.ok(!monacoEditorSrc.includes("'actions.find.next'"), 'MonacoEditor.tsx 不得再出现不存在的 actions.find.next')
})

test('MonacoEditor 的 corum.word-highlight-next 高亮关闭分支走 FindSession.moveNext()（moveToNextMatch）', () => {
  const src = readFileSync(join(editorDir, 'MonacoEditor.tsx'), 'utf8')
  const actionMatch = src.match(/id:\s*'corum\.word-highlight-next'[\s\S]*?\n      \}\)/)
  assert.ok(actionMatch !== null, '必须注册 corum.word-highlight-next action')
  const actionBody = actionMatch[0]
  assert.match(actionBody, /if \(step !== undefined\) step\(1\)\s*else findSession\.moveNext\(\)/)
  assert.ok(!actionBody.includes('.trigger('), 'corum.word-highlight-next 不应再 trigger 任何 command id 字符串')

  // FindSession.moveNext 内部确实调用 controller.moveToNextMatch()（Monaco findController 公开方法）。
  const findSessionSrc = readFileSync(join(editorDir, 'find-session.ts'), 'utf8')
  assert.match(findSessionSrc, /moveNext\(\):\s*void\s*\{\s*this\.controller\?\.moveToNextMatch\(\)\s*\}/)
})

test('可执行守卫：MonacoEditor.tsx 全部字面量 trigger id 在 Monaco 0.56 源码中真实存在', () => {
  const registered = collectMonacoRegisteredIds()
  const src = readFileSync(join(editorDir, 'MonacoEditor.tsx'), 'utf8')
  const literalIds = [...src.matchAll(/\.trigger\(\s*'[^']*'\s*,\s*'([^']+)'/g)].map(m => m[1])
  const missing = literalIds.filter(id => !registered.has(id))
  assert.deepEqual(missing, [], `MonacoEditor.tsx 存在 Monaco 0.56 未注册的 trigger id: ${missing.join(', ')}`)
  assert.ok(!literalIds.includes('actions.find.next'))
})

test('守卫覆盖 EditorColumn / editor-context-menu 传入 Monaco trigger 的 id', () => {
  // 自建 `editor.addAction({ id: '...' })` 同样注册进编辑器 command 表（如 corum.toggle-word-highlight），一并收集。
  const selfRegistered = new Set()
  for (const name of ['MonacoEditor.tsx', 'find-session.ts']) {
    const s = readFileSync(join(editorDir, name), 'utf8')
    for (const m of s.matchAll(/addAction\(\{\s*id:\s*'([^']+)'/g)) selfRegistered.add(m[1])
  }
  // find-session.ts 的 addAction 使用 `id: FIND_ACTION_IDS.xxx` 常量引用，单独展开：
  const findSessionSrc = readFileSync(join(editorDir, 'find-session.ts'), 'utf8')
  const findActionIdsBlock = findSessionSrc.match(/export const FIND_ACTION_IDS = \{([\s\S]*?)\}/)?.[1] ?? ''
  for (const m of findActionIdsBlock.matchAll(/:\s*'([^']+)'/g)) selfRegistered.add(m[1])

  const isValidId = (id) => collectMonacoRegisteredIds().has(id) || selfRegistered.has(id)
  const registered = collectMonacoRegisteredIds()
  const columnSrc = readFileSync(join(editorDir, 'EditorColumn.tsx'), 'utf8')
  const columnIds = [
    ...[...columnSrc.matchAll(/\.trigger\(\s*'[^']*'\s*,\s*'([^']+)'/g)].map(m => m[1]),
    // EditorColumn.tsx 快捷键兜底三元表达式里的 cmd
    ...['actions.find', 'undo', 'redo', 'editor.action.selectAll'],
  ]
  assert.deepEqual(columnIds.filter(id => !isValidId(id)), [])
  assert.ok(selfRegistered.has('corum.toggle-word-highlight'), 'corum.toggle-word-highlight 必须在 MonacoEditor 中通过 addAction 注册')

  const menuSrc = readFileSync(join(editorDir, 'editor-context-menu.tsx'), 'utf8')
  // `entry.highlight === true` 的「高亮」项点击走 `onToggleHighlight()` 回调（不触发其 actionId 元数据），只守卫真正走 trigger 的项。
  assert.ok(menuSrc.includes('if (entry.highlight === true) onToggleHighlight()'))
  const menuEntriesBlock = menuSrc.match(/EDITOR_CONTEXT_MENU_ENTRIES[^=]*=\s*\[([\s\S]*?)\n\]/)?.[1] ?? ''
  const triggerMenuIds = menuEntriesBlock.split('\n')
    .filter(line => !line.includes('highlight: true'))
    .map(line => line.match(/actionId:\s*'([^']+)'/)?.[1])
    .filter(Boolean)
  assert.ok(triggerMenuIds.length >= 5)
  assert.deepEqual(triggerMenuIds.filter(id => !registered.has(id) && !isValidId(id)), [])
})

test('项目搜索 F3 焦点保护源码守卫：revealWordOccurrence 支持 focus:false + afterReveal，面板步进传 focusCode:false', () => {
  const monacoSrc = readFileSync(join(editorDir, 'MonacoEditor.tsx'), 'utf8')
  assert.match(monacoSrc, /if \(opts\?\.focus !== false\) instance\.focus\(\)\s*opts\?\.afterReveal\?\.\(\)/)

  const panelSrc = readFileSync(join(editorDir, 'ProjectSearchPanel.tsx'), 'utf8')
  assert.match(panelSrc, /onStepMatch\(item\.path, item\.line, item\.column, \{ restoreFocus: \(\) => restorePanelFocus\(previousActive\) \}\)/)
  assert.match(panelSrc, /else \{\s*void onOpenMatch\(item\.path, item\.line, item\.column\)\s*\}/)
  assert.match(panelSrc, /jumpToFlat\(next, true\)/)

  const columnSrc = readFileSync(join(editorDir, 'EditorColumn.tsx'), 'utf8')
  assert.match(columnSrc, /monaco\.revealWordOccurrence\(line, column, \{ focus: false, afterReveal: restoreOnce \}\)/)
})
