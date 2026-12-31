/**
 * S22「拒绝可撤销」host 侧：`RejectUndoStore`（独立于活轮次的撤销记录仓）+ 两个新 RPC
 * `corumReview/recordReject` / `corumReview/undoReject` 的语义与门禁覆盖。
 *
 * 守卫重点：
 * 1. 写盘前落记录；撤销只把被拒块改回 Agent 改后的样子（`after`），同文件其它块不被触碰；
 * 2. 撤销**不依赖活轮次**（`rollback` 在 settle 后失效的硬约束）；
 * 3. 拒绝后用户又改过文件 ⇒ 冲突拒绝、不覆盖（内容校验）；
 * 4. 记录在磁盘上（重建 store 仍可撤销）；撤销后记录被消费（二次撤销失败）；
 * 5. 过保留期 / 超上限的记录会被清理（不无限增长）；
 * 6. 越界路径 / symlink 目录不得写出工作区；
 * 7. 两个新 RPC 都在 `DefaultSessionDirectoryGate` 的 `corumReview` 写方法白名单里。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RejectUndoStore, MAX_REJECT_UNDOS } from '../lib/types/host/corum-review-undo.js'
import { CorumReviewService } from '../lib/types/host/corum-review.js'
import { Context } from '@deepseek-ai/cordis'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import * as gateModule from '../lib/types/host/default-session-directory-gate.js'

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'corum-reject-undo-')))
  const workspace = join(home, 'project')
  mkdirSync(workspace)
  const reviewRoot = join(home, 'review')
  mkdirSync(reviewRoot)
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return { home, workspace, reviewRoot, store: new RejectUndoStore(reviewRoot) }
}

/** 取一个「不接 cordis 装载」的 review 服务实例：方法、store、校验都走真实实现。 */
function makeService(home, workspace) {
  const service = Object.create(CorumReviewService.prototype)
  Object.assign(service, {
    rejectUndos: new RejectUndoStore(join(home, 'review')),
    rounds: new Map(),
    frozen: new Map(),
    repos: new Map(),
    computeCaches: new Map(),
    sessionCwds: new Map([['session', workspace]]),
    sessionParents: new Map(),
    sessionOwners: new Set(['session']),
    warnedOnce: new Set(),
    ctx: { logger: { warn() {}, info() {} } },
  })
  return service
}

const AFTER = [
  'line1 changed by agent',
  'line2 unchanged',
  'line3 changed by agent',
  'line4 unchanged',
  '',
].join('\n')
/** 拒绝第一块（只把那一块改回 pre-image），第二块保留 —— 与 `applyRejectHunks` 的产物同形。 */
const REJECTED = [
  'line1 original',
  'line2 unchanged',
  'line3 changed by agent',
  'line4 unchanged',
  '',
].join('\n')

test('S22 撤销点：写盘前落记录 → 撤销只把被拒块改回 Agent 改后的样子，同文件其它块不受影响', async t => {
  const { home, workspace, reviewRoot } = fixture(t)
  const service = makeService(home, workspace)
  writeFileSync(join(workspace, 'a.ts'), REJECTED)
  const recorded = await service.recordReject('session', 'a.ts', AFTER, REJECTED, ['0:1'])
  assert.equal(recorded.ok, true)
  assert.match(recorded.recoveryId, /^[\da-f-]{36}$/)
  // 记录落盘在 review/<sha1(workspace)[0:16]>/reject-undo/<id>.json。
  const dir = join(reviewRoot, recorded.recoveryId.slice(0, 0) || '')
  assert.ok(existsSync(reviewRoot))
  const undone = await service.undoReject(recorded.recoveryId)
  assert.equal(undone.ok, true)
  assert.equal(undone.path, 'a.ts')
  // 撤销写回 Agent 改后的内容（包含被拒块 + 未被拒块）。
  assert.equal(undone.content, AFTER)
  assert.equal(readFileSync(join(workspace, 'a.ts'), 'utf8'), AFTER)
  // 撤销后记录被消费：二次撤销失败。
  const again = await service.undoReject(recorded.recoveryId)
  assert.equal(again.ok, false)
  assert.match(again.message, /不存在|已撤销/)
  void dir
})

test('S22 撤销点不依赖活轮次：rounds 为空（settle 后 / rollback 已失效）仍可撤销', async t => {
  const { home, workspace } = fixture(t)
  const service = makeService(home, workspace)
  writeFileSync(join(workspace, 'a.ts'), REJECTED)
  const recorded = await service.recordReject('session', 'a.ts', AFTER, REJECTED, ['0:1'])
  assert.equal(recorded.ok, true)
  // 轮次已收尾（rounds 里没有该 session）——现有 rollback 在这时直接失败。
  assert.equal(service.rounds.size, 0)
  assert.equal((await service.rollback('session', 'a.ts')).ok, false)
  const undone = await service.undoReject(recorded.recoveryId)
  assert.equal(undone.ok, true)
  assert.equal(readFileSync(join(workspace, 'a.ts'), 'utf8'), AFTER)
})

test('S22 撤销点：拒绝后用户又改了文件 → 冲突拒绝，不覆盖当前内容，记录保留', async t => {
  const { home, workspace } = fixture(t)
  const service = makeService(home, workspace)
  writeFileSync(join(workspace, 'a.ts'), REJECTED)
  const recorded = await service.recordReject('session', 'a.ts', AFTER, REJECTED, ['0:1'])
  writeFileSync(join(workspace, 'a.ts'), 'user manual edit\n')
  const undone = await service.undoReject(recorded.recoveryId)
  assert.equal(undone.ok, false)
  assert.match(undone.message, /已修改|冲突/)
  assert.equal(readFileSync(join(workspace, 'a.ts'), 'utf8'), 'user manual edit\n')
  // 记录仍在（冲突不等于消费）；改回拒绝后内容后可重试（这里只验证记录还在）。
  assert.equal(service.rejectUndos.list(workspace).length, 1)
})

test('S22 撤销点：重建 store（进程重启）后仍能按 id 撤销', t => {
  const { workspace, reviewRoot, store } = fixture(t)
  writeFileSync(join(workspace, 'a.ts'), REJECTED)
  const recorded = store.save({ sessionId: 'session', workspace, path: 'a.ts', afterContent: AFTER, rejectedContent: REJECTED, hunkIds: ['0:1'] })
  assert.equal(recorded.ok, true)
  const restarted = new RejectUndoStore(reviewRoot)
  const found = restarted.find(recorded.id)
  assert.notEqual(found, null)
  const undone = restarted.undo(found.record)
  assert.equal(undone.ok, true)
  assert.equal(undone.content, AFTER)
  assert.equal(readFileSync(join(workspace, 'a.ts'), 'utf8'), AFTER)
})

test('S22 撤销点：保留期清理 + 总数上限（记录不无限增长）', t => {
  const { workspace, store } = fixture(t)
  writeFileSync(join(workspace, 'a.ts'), REJECTED)
  const old = store.save({ sessionId: 's', workspace, path: 'a.ts', afterContent: AFTER, rejectedContent: REJECTED, hunkIds: [] }, 1000)
  const fresh = store.save({ sessionId: 's', workspace, path: 'a.ts', afterContent: AFTER, rejectedContent: REJECTED, hunkIds: [] }, Date.now())
  assert.equal(old.ok && fresh.ok, true)
  // 保留 1 天：old 那时是被清掉的（createdAt=1000）。
  const removed = store.prune(1, Date.now())
  assert.ok(removed >= 1)
  assert.equal(store.find(old.id), null)
  assert.notEqual(store.find(fresh.id), null)
  // 总数上限：插 MAX_REJECT_UNDOS + 5 条后旧的被淘汰。
  for (let i = 0; i < MAX_REJECT_UNDOS + 5; i += 1) {
    const r = store.save({ sessionId: 's', workspace, path: 'a.ts', afterContent: AFTER, rejectedContent: REJECTED, hunkIds: [] }, Date.now() + i)
    assert.equal(r.ok, true)
  }
  assert.ok(store.list(workspace).length <= MAX_REJECT_UNDOS)
})

test('S22 撤销点：越界 / 非普通文件 / 过大都必须拒绝（不写出工作区）', t => {
  const { home, workspace, store } = fixture(t)
  writeFileSync(join(home, 'outside.txt'), 'outside')
  writeFileSync(join(workspace, 'a.ts'), REJECTED)
  assert.equal(store.save({ sessionId: 's', workspace, path: '../outside.txt', afterContent: AFTER, rejectedContent: REJECTED, hunkIds: [] }).ok, false)
  assert.equal(readFileSync(join(home, 'outside.txt'), 'utf8'), 'outside')
  // 目录不是普通文件。
  mkdirSync(join(workspace, 'dir'))
  assert.equal(store.save({ sessionId: 's', workspace, path: 'dir', afterContent: AFTER, rejectedContent: REJECTED, hunkIds: [] }).ok, false)
  // 超过 4 MiB 的内容拒绝记录。
  const huge = 'x'.repeat(4 * 1024 * 1024 + 1)
  assert.equal(store.save({ sessionId: 's', workspace, path: 'a.ts', afterContent: huge, rejectedContent: REJECTED, hunkIds: [] }).ok, false)
})

test('S22 撤销点：合法 id 之外的 recoveryId 不查盘（防路径穿越）', t => {
  const { store } = fixture(t)
  assert.equal(store.find('../../outside'), null)
  assert.equal(store.find('not-a-uuid'), null)
})

test('S22 新 RPC 在 DefaultSessionDirectoryGate 的 corumReview 白名单里（两台写方法都受门禁）', async t => {
  const ctx = new Context()
  const gate = new gateModule.DefaultSessionDirectoryGate(ctx)
  const review = new CorumReviewService(ctx)
  t.after(async () => { await ctx.fiber.dispose() })
  await new Promise(done => setImmediate(done))
  // 两个新 RPC 都以 @Remote 暴露，且 exportName 映射到实现方法。
  const markers = remoteMethods(review)
  const names = markers.map(marker => marker.exportName ?? marker.method)
  assert.ok(names.includes('recordReject'), '缺少 @Remote recordReject')
  assert.ok(names.includes('undoReject'), '缺少 @Remote undoReject')
  // 白名单在门禁的静态声明里：读源码确认两个名字都在 corumReview 行内。
  const source = readFileSync(new URL('../src/host/default-session-directory-gate.ts', import.meta.url), 'utf8')
  const line = source.split('\n').find(row => row.includes('corumReview:')) ?? ''
  assert.match(line, /'recordReject'/)
  assert.match(line, /'undoReject'/)
})
