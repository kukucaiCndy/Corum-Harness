import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createManualWorkspaceSource, createWorkspaceSource } from '../lib/types/client/editor/project-workspace.js'
import { resolveProjectRoot } from '../lib/types/shared/project-root.js'

const repoFile = rel => resolve(import.meta.dirname, '..', rel)

/** 构造 index.ts syncRoot 的最小可控环境（sessions.list / workspaces.list / corumNavigation.selection / generation 四源）。 */
function createSyncHarness(initialSessionId = 's1') {
  const listeners = { sessions: new Set(), workspaces: new Set(), selection: new Set(), generation: new Set() }
  const state = {
    sessionId: initialSessionId,
    byId: { s1: { cwd: '/session/proj-a' }, s2: { cwd: '/session/proj-b' } },
    items: [{ path: '/ws/proj-a', sessionIds: ['s1'] }],
  }
  const hostRoots = []
  const workspace = createManualWorkspaceSource(async root => {
    hostRoots.push(root)
    return { ok: true }
  })
  const syncRoot = () => {
    const sessionRoot = resolveProjectRoot({
      sessionId: state.sessionId,
      sessionsById: state.byId,
      workspaces: state.items,
    })
    workspace.syncSessionRoot(sessionRoot)
  }
  const emit = (set) => { for (const fn of [...set]) fn() }
  syncRoot()
  return {
    workspace,
    hostRoots,
    state,
    syncRoot,
    listeners,
    triggerSessionsList(nextById) { state.byId = nextById; emit(listeners.sessions) },
    triggerWorkspacesList(nextItems) { state.items = nextItems; emit(listeners.workspaces) },
    triggerSelection(sessionId) { state.sessionId = sessionId; emit(listeners.selection) },
    triggerGeneration() { emit(listeners.generation) },
  }
}

test('手动 select(path, true) 后 sessions.list / workspaces.list / corumNavigation.selection 不冲掉手动根，清除覆盖后恢复跟随', async () => {
  const h = createSyncHarness('s1')
  // 订阅方式与 index.ts:236-247 完全对应
  h.listeners.sessions.add(h.syncRoot)
  h.listeners.workspaces.add(h.syncRoot)
  h.listeners.selection.add(h.syncRoot)
  h.listeners.generation.add(() => {
    h.workspace.syncSessionRoot(h.workspace.get().root, true)
  })

  assert.equal(h.workspace.get().root, '/session/proj-a')
  assert.equal(h.workspace.get().manualOverride, false)

  // 用户在无根/有根态点「打开文件夹…」：workspace.select(path, true)
  h.workspace.select('/manual/chosen-folder', true)
  await h.workspace.whenReady()
  assert.equal(h.workspace.get().root, '/manual/chosen-folder')
  assert.equal(h.workspace.get().manualOverride, true)
  assert.ok(h.hostRoots.includes('/manual/chosen-folder'))

  // 三类触发点逐一冲击
  h.triggerSessionsList({ s1: { cwd: '/other/session-cwd' }, s2: { cwd: '/session/proj-b' } })
  h.triggerWorkspacesList([{ path: '/ws/other', sessionIds: ['s1'] }])
  h.triggerSelection('s2')
  h.triggerGeneration()
  await Promise.resolve()
  assert.equal(h.workspace.get().root, '/manual/chosen-folder')
  assert.equal(h.workspace.get().manualOverride, true)
  assert.ok(!h.hostRoots.includes('/other/session-cwd'))
  assert.ok(!h.hostRoots.includes('/session/proj-b'))

  // 清除手动覆盖并立即重同步（与 index.ts 注入的 clearManualWorkspaceOverride 同序）
  h.workspace.clearManualOverride()
  h.syncRoot()
  await h.workspace.whenReady()
  assert.equal(h.workspace.get().root, '/session/proj-b')
  assert.equal(h.workspace.get().manualOverride, false)

  // 恢复跟随会话：再切回 s1 的 cwd
  h.triggerSessionsList({ s1: { cwd: '/back/to-a' } })
  h.triggerSelection('s1')
  await h.workspace.whenReady()
  assert.equal(h.workspace.get().root, '/back/to-a')
})

test('手动选定与当前会话根相同的目录也记录 manualOverride（不被后续会话切走）', async () => {
  const h = createSyncHarness('s1')
  h.listeners.selection.add(h.syncRoot)
  h.workspace.select('/session/proj-a', true)
  await h.workspace.whenReady()
  assert.equal(h.workspace.get().manualOverride, true)
  h.triggerSelection('s2')
  assert.equal(h.workspace.get().root, '/session/proj-a')
})

test('client/index.ts 源码守卫：syncRoot 走 syncSessionRoot，注入清除覆盖入口', () => {
  const src = readFileSync(repoFile('src/client/index.ts'), 'utf8')
  const idx = src.indexOf('const syncRoot = (): void => {')
  assert.ok(idx > -1)
  const block = src.slice(idx, idx + 400)
  assert.match(block, /workspaceRootSnapshot\.syncSessionRoot\(resolveProjectRoot\(/)
  assert.match(src, /clearManualWorkspaceOverride:\s*\(\)\s*=>\s*\{\s*workspaceRootSnapshot\.clearManualOverride\(\);\s*syncRoot\(\)\s*\}/)
})

test('EditorColumn.tsx 源码守卫：⌘O/⌘N 挂 capture，不接 ⌘P/⇧⌘P 监听', () => {
  const src = readFileSync(repoFile('src/client/editor/EditorColumn.tsx'), 'utf8')
  const openIdx = src.indexOf("if (!e.shiftKey && key === 'o')")
  assert.ok(openIdx > -1)
  const effStart = src.lastIndexOf('useEffect(() => {', openIdx)
  const effEnd = src.indexOf("window.removeEventListener('keydown', onKeyDown, true)", openIdx)
  assert.ok(effStart > -1 && effEnd > openIdx)
  const slice = src.slice(effStart, effEnd)
  assert.match(slice, /window\.addEventListener\('keydown', onKeyDown, true\)/)
  assert.match(slice, /isEditorShortcutInScope\(e\.target, editorMainRef\.current\)/)
  assert.doesNotMatch(slice, /key\s*===\s*'p'/)
  // 全文件不存在针对 p 的空态快捷键监听
  assert.doesNotMatch(src, /key(?:\.toLowerCase\(\))?\s*===\s*'p'/)
})

test('旧 createWorkspaceSource 仍兼容手动 select（不破坏既有非手动消费方契约）', async () => {
  const roots = []
  const src = createWorkspaceSource(async root => { roots.push(root); return { ok: true } })
  src.select('/plain')
  await src.whenReady()
  assert.equal(src.get().root, '/plain')
  assert.equal(src.get().manualOverride, false)
  assert.deepEqual(roots, ['/plain'])
})
