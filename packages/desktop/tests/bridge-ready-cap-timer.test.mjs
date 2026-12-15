/**
 * 回归：ready 上限定时器不能泄漏（2026-12-15 实测「每 630s 重启一次 host」）。
 *
 * 现象：host.log 里每代 generation 的 spawn → stdin EOF 正好 600.019s，间隔 630s。
 * 真因：`startReadyTimer` 每代被调用**两次**（spawn 一次 + host 冷启动时发出的
 * `default-directory-migration{active:false}` 帧一次），旧实现第二次直接覆盖字段、
 * 没清第一个 `readyCapTimer` ⇒ 那个孤儿定时器 600s 后开火；`failStartup` 早返回，
 * 但 `child.kill()` 无条件执行 ⇒ 健康宿主被杀 → 30s 后重生 → 630s 循环。
 *
 * 本用例用很小的 hardcap 复现：宿主先发迁移帧再发 ready，等超过 hardcap 后
 * 子进程必须还活着。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HostBridgeClient } from '../lib/types/electron/bridge-client.js'

test('迁移帧 + ready 之后，ready 上限定时器不得再杀宿主（无孤儿定时器）', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'corum-ready-cap-'))
  const entry = join(home, 'host.mjs')
  await writeFile(entry, `
import { createInterface } from 'node:readline'
// 真实 bridge 冷启动时先发迁移活性帧（无 journal ⇒ active:false），再发 ready。
console.log(JSON.stringify({ type: 'default-directory-migration', active: false }))
console.log(JSON.stringify({ type: 'ready', authenticatedUrl: 'http://localhost/' + process.pid }))
for await (const _line of createInterface({ input: process.stdin })) { /* 保持存活 */ }
`)
  // readyTimeoutMs=5000（空闲），readyHardCapMs=300（第 7 个位置参数）。
  const bridge = new HostBridgeClient(process.execPath, entry, { ...process.env, CORUM_HOME: home }, undefined, 5000, undefined, 300)
  t.after(async () => {
    bridge.dispose()
    await new Promise(done => setTimeout(done, 50))
    await rm(home, { recursive: true, force: true })
  })
  await bridge.ready()
  const pid = bridge.child.pid
  // 等过 hardcap（300ms）的 2 倍多：孤儿定时器此刻应当已经开火（若泄漏）。
  await new Promise(done => setTimeout(done, 700))
  assert.equal(bridge.child.exitCode, null, '宿主不应被杀（hardcap 定时器泄漏会让它退出）')
  assert.doesNotThrow(() => process.kill(pid, 0), '宿主进程应仍存活')
})
