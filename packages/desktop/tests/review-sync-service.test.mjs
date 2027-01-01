/**
 * S22 第三阶段「AI 修改审查 · 与左侧 Review 卡双向同步」—— cordis 服务
 * `corumReviewSync` 的服务级单测（`lib/types/client/editor/review-sync.js`）：
 * 1. 编辑器侧 `publish` → 快照（归一路径 / 稳定引用 / 只在真的变了才通知）；
 * 2. `getPendingCount` 两侧路径口径都认（`/src/a.ts` 与 `src/a.ts`）；
 * 3. `onChange` 订阅 / 退订；
 * 4. Review 卡触发的动作（acceptFile / rejectFile / acceptAll / rejectAll）按编辑器
 *    **原始路径键**转发给 handler（编辑器 reviewStates 的键带前导 `/`）；
 * 5. 无 handler（编辑器未挂载）时动作是 no-op / resolve（不抛）；
 * 6. 接收窄能力接口面（Review 卡只用 getSnapshot / onChange / acceptFile / rejectFile）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'

const mod = await import(resolve(import.meta.dirname, '../lib/types/client/editor/review-sync.js'))
const { createCorumReviewSync, normalizeReviewPath } = mod

test('S22 同步服务：publish 归一编辑器路径（带前导 /）→ Review 卡口径（裸相对路径）', () => {
  const sync = createCorumReviewSync()
  sync.publish([
    { path: '/src/sidebar.ts', pending: 2, total: 3 },
    { path: '/docs/a.md', pending: 1, total: 1 },
  ])
  assert.deepEqual(sync.getSnapshot().files, [
    { path: 'src/sidebar.ts', pending: 2, total: 3 },
    { path: 'docs/a.md', pending: 1, total: 1 },
  ])
  // 两侧口径都查得到（服务层统一归一）。
  assert.equal(sync.getPendingCount('/src/sidebar.ts'), 2)
  assert.equal(sync.getPendingCount('src/sidebar.ts'), 2)
  assert.equal(sync.getPendingCount('src/unknown.ts'), 0)
  assert.equal(normalizeReviewPath('///src/a.ts'), 'src/a.ts')
})

test('S22 同步服务：内容没变 → 快照引用不变、不通知（uSES 稳定引用）；变了才通知一次', () => {
  const sync = createCorumReviewSync()
  const notify = []
  const off = sync.onChange(() => { notify.push(1) })
  sync.publish([{ path: '/src/a.ts', pending: 2, total: 2 }])
  const first = sync.getSnapshot()
  assert.equal(notify.length, 1)
  // 同样的内容再发布：引用必须保持同一对象（否则 React uSES 会无限重渲染）。
  sync.publish([{ path: 'src/a.ts', pending: 2, total: 2 }])
  assert.equal(sync.getSnapshot(), first, '内容未变时快照引用必须保持稳定')
  assert.equal(notify.length, 1)
  // 待审块数变化：新对象 + 通知。
  sync.publish([{ path: '/src/a.ts', pending: 1, total: 2 }])
  assert.notEqual(sync.getSnapshot(), first)
  assert.equal(sync.getSnapshot().files[0].pending, 1)
  assert.equal(notify.length, 2)
  // 待审归零（全部处理完）：条目仍在快照里（total 还在），pending = 0。
  sync.publish([{ path: '/src/a.ts', pending: 0, total: 2 }])
  assert.equal(sync.getPendingCount('src/a.ts'), 0)
  assert.equal(sync.getSnapshot().files[0].total, 2)
  // 退订后不再通知。
  off()
  sync.publish([{ path: '/src/a.ts', pending: 3, total: 3 }])
  assert.equal(notify.length, 3)
})

test('S22 同步服务：Review 卡触发的动作按编辑器原始路径键转发（/src/a.ts），未挂载时 no-op', async () => {
  const sync = createCorumReviewSync()
  sync.publish([
    { path: '/src/a.ts', pending: 2, total: 2 },
    { path: '/src/b.ts', pending: 1, total: 1 },
  ])
  const calls = []
  sync.setHandler({
    acceptFile: (path) => { calls.push(['acceptFile', path]) },
    rejectFile: async (path) => { calls.push(['rejectFile', path]) },
    acceptAll: () => { calls.push(['acceptAll']) },
    rejectAll: async () => { calls.push(['rejectAll']) },
  })
  // Review 卡给的是裸相对路径；服务归一后回查编辑器原始键（带前导 `/`）。
  sync.acceptFile('src/a.ts')
  sync.acceptFile('/src/b.ts')
  await sync.rejectFile('src/a.ts')
  sync.acceptAll()
  await sync.rejectAll()
  assert.deepEqual(calls, [
    ['acceptFile', '/src/a.ts'],
    ['acceptFile', '/src/b.ts'],
    ['rejectFile', '/src/a.ts'],
    ['acceptAll'],
    ['rejectAll'],
  ])
  // 编辑器卸载（setHandler(null)）后动作不得抛：一律 no-op / resolve。
  sync.setHandler(null)
  sync.acceptFile('src/a.ts')
  sync.acceptAll()
  assert.equal(await sync.rejectFile('src/a.ts'), undefined)
  assert.equal(await sync.rejectAll(), undefined)
})

test('S22 同步服务：未在快照里的路径（编辑器没打开该文件）动作原样转发归一后的路径（由编辑器 no-op）', async () => {
  const sync = createCorumReviewSync()
  const calls = []
  sync.setHandler({
    acceptFile: (path) => { calls.push(['acceptFile', path]) },
    rejectFile: async (path) => { calls.push(['rejectFile', path]) },
    acceptAll: () => {},
    rejectAll: async () => {},
  })
  sync.acceptFile('/docs/not-open.md')
  await sync.rejectFile('docs/not-open.md')
  assert.deepEqual(calls, [
    ['acceptFile', 'docs/not-open.md'],
    ['rejectFile', 'docs/not-open.md'],
  ])
})
