import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import * as module from '../lib/types/host/default-session-directory-gate.js'
import { CorumFsService } from '../lib/types/host/corum-fs.js'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { CorumReviewService } from '../lib/types/host/corum-review.js'
import { ReviewRecoveryStore } from '../lib/types/host/corum-review-recovery.js'
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'

test('真实 Review restoreRollback 在门禁入口拒绝，文件与 batch 不变；释放后恢复且计入 in-flight', async t => {
  const home = await mkdtemp(join(tmpdir(), 'corum-recovery-gate-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  })
  const gate = new module.DefaultSessionDirectoryGate(ctx)
  const review = new CorumReviewService(ctx)
  // 本用例不验证 Git capture；实际 RPC、Store、文件写入及门禁均保留。
  review.persistCapture = async () => {}
  await new Promise(done => setImmediate(done))
  const store = new ReviewRecoveryStore(join(home, 'review-recovery'))
  const file = join(home, 'file.txt')
  await writeFile(file, 'agent')
  const rollback = store.rollback('s', home, [{ path: 'file.txt', content: Buffer.from('old') }])
  const folder = join(home, 'review-recovery', createHash('sha256').update('s').digest('hex'))
  const batchPath = join(folder, (await readdir(folder))[0])
  const bytes = await readFile(batchPath)
  const marker = remoteMethods(review).find(item => (item.exportName ?? item.method) === 'restoreRollback')
  assert.ok(marker)
  await gate.prepare()
  assert.throws(() => Reflect.apply(review[marker.method], review, ['s', rollback.recoveryId]), /迁移/)
  assert.equal(await readFile(file, 'utf8'), 'old')
  assert.deepEqual(await readFile(batchPath), bytes)
  gate.release()
  const restoring = review.restoreRollback('s', rollback.recoveryId)
  await assert.rejects(gate.prepare(), /操作|执行/)
  assert.equal((await restoring).restored, 1)
  assert.equal(await readFile(file, 'utf8'), 'agent')
})

function deferred() { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }

test('真实 corumFs Remote exportName 映射到实现方法后仍受门禁约束', async () => {
  const ctx = new Context()
  const gate = new module.DefaultSessionDirectoryGate(ctx)
  const fs = new CorumFsService(ctx)
  await new Promise(done => setImmediate(done))
  const markers = remoteMethods(fs)
  const mapped = Object.fromEntries(markers.map(marker => [marker.exportName ?? marker.method, marker.method]))
  assert.deepEqual({ mkdir: mapped.mkdir, delete: mapped.delete, rename: mapped.rename }, { mkdir: 'mkdirp', delete: 'remove', rename: 'renamePath' })
  await gate.prepare()
  for (const name of ['write', 'mkdir', 'delete', 'rename', 'revertWrites']) {
    assert.throws(() => Reflect.apply(fs[mapped[name]], fs, ['blocked', 'blocked']), /迁移/, name)
  }
  await ctx.fiber.dispose()
})
test('门禁保留同步 throw / this，迁移拒绝后可继续执行', async () => {
  const gate = new module.DefaultSessionDirectoryGate(new Context())
  const target = { value: 3, send() { return this.value } }
  gate.guard(target, ['send'])
  assert.equal(target.send(), 3)
  await gate.prepare()
  assert.throws(() => target.send(), /迁移/)
  gate.release()
  assert.equal(target.send(), 3)
})
test('create/resume 未发布或异步文件写入未完成时拒绝并释放门禁', async () => {
  const gate = new module.DefaultSessionDirectoryGate(new Context())
  const pending = deferred()
  const target = { create() { return pending.promise } }
  gate.guard(target, ['create'])
  const operation = target.create()
  await assert.rejects(gate.prepare(), /操作|执行/)
  pending.resolve()
  await operation
  await gate.prepare()
  assert.throws(() => target.create(), /迁移/)
})
test('maintenance 虽显示 idle，迁移仍必须拒绝', async () => {
  const ctx = new Context()
  const gate = new module.DefaultSessionDirectoryGate(ctx)
  const pending = deferred()
  const agent = { status: 'idle', send() {}, runMaintenance() { return pending.promise } }
  gate.watchAgent(agent)
  const task = agent.runMaintenance()
  await assert.rejects(gate.prepare(), /操作|执行/)
  pending.resolve(); await task
})

test('同步 Shell.start 保留原 handle，并等待后台 done 后才允许迁移', async () => {
  const gate = new module.DefaultSessionDirectoryGate(new Context())
  const pending = deferred()
  const handle = { done: pending.promise }
  const shell = { start() { return handle } }
  gate.guard(shell, ['start'])
  assert.equal(shell.start(), handle)
  await assert.rejects(gate.prepare(), /操作|执行/)
  pending.resolve()
  await pending.promise
  await gate.prepare()
  assert.throws(() => shell.start(), /迁移/)
})

test('写门禁表含 git-core 的写方法（4 个文件级 + 2 个逐行 + 3 个远程 + commitFiles/switchBranch）：prepare 后全部拒绝，release 后恢复', async () => {
  const ctx = new Context()
  const gate = new module.DefaultSessionDirectoryGate(ctx)
  // 模拟 gitCore 服务面：把写方法挂成 async（gate 通过 ctx.inject('gitCore') 自动 guard）。
  const calls = []
  const gitCore = {
    init: async () => { calls.push('init'); return { initialized: false } },
    commitFiles: async () => { calls.push('commitFiles'); return { success: true } },
    switchBranch: async () => { calls.push('switchBranch'); return { success: true } },
    stageFiles: async () => { calls.push('stageFiles'); return { success: true } },
    unstageFiles: async () => { calls.push('unstageFiles'); return { success: true } },
    commitStaged: async () => { calls.push('commitStaged'); return { success: true } },
    discardChanges: async () => { calls.push('discardChanges'); return { success: true } },
    stageLines: async () => { calls.push('stageLines'); return { success: true } },
    unstageLines: async () => { calls.push('unstageLines'); return { success: true } },
    fetch: async () => { calls.push('fetch'); return { success: true } },
    pull: async () => { calls.push('pull'); return { success: true } },
    push: async () => { calls.push('push'); return { success: true } },
    lineDiff: async () => { calls.push('lineDiff'); return { success: true } },
    aheadBehind: async () => { calls.push('aheadBehind'); return { isRepo: true, ahead: 0, behind: 0 } },
    panelStatus: async () => { calls.push('panelStatus'); return { isRepo: true } },
  }
  ctx.provide('gitCore', gitCore)
  await new Promise(done => setImmediate(done))
  await gate.prepare()
  // 门禁包装器在调原方法**之前**同步 throw（迁移期间直接拒绝，不等原方法跑起来）。
  for (const name of ['init', 'commitFiles', 'switchBranch', 'stageFiles', 'unstageFiles', 'commitStaged', 'discardChanges', 'stageLines', 'unstageLines', 'fetch', 'pull', 'push']) {
    assert.throws(() => gitCore[name](), /迁移/, name)
  }
  // 只读 RPC 不在表内 ⇒ 迁移期间照常可调（不被误禁；`lineDiff` 是逐行暂存的只读数据面，
  // `aheadBehind` 是分支 chip 的只读读数面）
  assert.deepEqual(await gitCore.panelStatus(), { isRepo: true })
  assert.deepEqual(await gitCore.lineDiff(), { success: true })
  assert.deepEqual(await gitCore.aheadBehind(), { isRepo: true, ahead: 0, behind: 0 })
  assert.deepEqual(calls, ['panelStatus', 'lineDiff', 'aheadBehind'])
  gate.release()
  assert.deepEqual(await gitCore.stageFiles(), { success: true })
  assert.deepEqual(await gitCore.stageLines(), { success: true })
  assert.deepEqual(await gitCore.pull(), { success: true })
  assert.deepEqual(await gitCore.push(), { success: true })
  assert.deepEqual(calls, ['panelStatus', 'lineDiff', 'aheadBehind', 'stageFiles', 'stageLines', 'pull', 'push'])
})
