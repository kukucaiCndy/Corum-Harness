import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StartupGate } from '../lib/types/electron/startup-state.js'
import { readStartupAnimationEnabled, writeStartupAnimationEnabled } from '../lib/types/electron/startup-settings.js'
import { HostBridgeClient } from '../lib/types/electron/bridge-client.js'

test('后台先就绪时，保留动画直至播放完毕或跳过', () => {
  let entered = 0
  const gate = new StartupGate(() => { entered++ }, true)
  gate.ready()
  assert.equal(entered, 0)
  gate.finish()
  assert.equal(entered, 1)
})

test('提前跳过动画时，仍需等待主界面就绪', () => {
  let entered = 0
  const gate = new StartupGate(() => { entered++ }, true)
  gate.finish()
  assert.equal(entered, 0)
  gate.ready()
  assert.equal(entered, 1)
})

test('启动失败后，迟到的就绪或动画结束信号不能掩盖错误', () => {
  let entered = 0
  const gate = new StartupGate(() => { entered++ }, true)
  gate.fail()
  gate.finish()
  gate.ready()
  assert.equal(entered, 0)
})

test('关闭动画时，主界面就绪后直接进入且只进入一次', () => {
  let entered = 0
  const gate = new StartupGate(() => { entered++ }, false)
  gate.ready()
  gate.ready()
  gate.finish()
  assert.equal(entered, 1)
})

test('旧配置默认开启动画，保存关闭后重读生效并保留其他偏好', () => {
  const home = mkdtempSync(join(tmpdir(), 'corum-startup-'))
  try {
    assert.equal(readStartupAnimationEnabled(home), true)
    writeFileSync(join(home, 'desktop-settings.json'), JSON.stringify({ other: 'preserved' }))
    assert.equal(readStartupAnimationEnabled(home), true)
    writeStartupAnimationEnabled(false, home)
    assert.equal(readStartupAnimationEnabled(home), false)
    assert.equal(JSON.parse(readFileSync(join(home, 'desktop-settings.json'), 'utf8')).other, 'preserved')
    writeStartupAnimationEnabled(true, home)
    assert.equal(readStartupAnimationEnabled(home), true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('后台就绪前退出会报告失败，而不是永久等待', async () => {
  const home = mkdtempSync(join(tmpdir(), 'corum-startup-host-'))
  const entry = join(home, 'exit.cjs')
  writeFileSync(entry, 'process.exit(7)')
  const bridge = new HostBridgeClient(process.execPath, entry)
  let timer
  try {
    await assert.rejects(Promise.race([
      bridge.ready(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('等待超时')), 1500) }),
    ]), /code 7/)
  } finally {
    clearTimeout(timer)
    bridge.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('后台进程存活但迟迟未就绪时，超时报错并停止等待', async () => {
  const home = mkdtempSync(join(tmpdir(), 'corum-startup-timeout-'))
  const entry = join(home, 'hang.cjs')
  writeFileSync(entry, 'setInterval(() => {}, 1000)')
  const bridge = new HostBridgeClient(process.execPath, entry, undefined, undefined, 100)
  let timer
  try {
    await assert.rejects(Promise.race([
      bridge.ready(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('未触发启动超时')), 1000) }),
    ]), /后台启动超时/)
  } finally {
    clearTimeout(timer)
    bridge.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

// ── ready 超时的语义：空闲（2026-12-11 Windows 真机实测）──────────────────────
//
// 原实现是**固定 60 秒墙钟**：到点无条件 kill，宿主正常推进也会被误杀（Windows 冷启动
// 实测 heal 31.3s / config-tree 46.6s，12-05 那次用户实例逼近 60s ⇒ launch failed）。
// 现改为「连续 idle 没有任何输出才算卡住」+ 绝对上限。

test('宿主持续有输出时**不**判超时（冷启动再慢也不误杀）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'corum-startup-idle-'))
  const entry = join(home, 'chatty.cjs')
  // 每 30ms 往 stderr 写一行（模拟宿主的 [boot-perf] 进度），总时长远超 idle 超时。
  writeFileSync(entry, `
    let n = 0
    const t = setInterval(() => { process.stderr.write('[boot-perf] step ' + (n++) + '\\n') }, 30)
    setTimeout(() => { clearInterval(t); process.stdout.write(JSON.stringify({ type: 'ready', authenticatedUrl: 'http://127.0.0.1:1/?token=x' }) + '\\n') }, 900)
  `)
  // idle=200ms（远小于 900ms 的总时长）：墙钟语义下会在第 200ms 被杀。
  const bridge = new HostBridgeClient(process.execPath, entry, undefined, undefined, 200, undefined, 5000)
  let timer
  try {
    const ready = await Promise.race([
      bridge.ready(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('被误判超时')), 3000) }),
    ])
    assert.match(ready.authenticatedUrl, /^http:\/\/127\.0\.0\.1:1\//)
  } finally {
    clearTimeout(timer)
    bridge.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('宿主完全沉默时仍在 idle 时长内判超时（真卡死不被放过）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'corum-startup-silent-'))
  const entry = join(home, 'silent.cjs')
  writeFileSync(entry, 'setInterval(() => {}, 1000)')
  const bridge = new HostBridgeClient(process.execPath, entry, undefined, undefined, 150)
  let timer
  try {
    await assert.rejects(Promise.race([
      bridge.ready(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('未触发启动超时')), 1500) }),
    ]), /没有任何输出/)
  } finally {
    clearTimeout(timer)
    bridge.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('一直有输出但永远不 ready ⇒ 绝对上限兜住（不会无限挂住启动）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'corum-startup-cap-'))
  const entry = join(home, 'chatty-forever.cjs')
  writeFileSync(entry, `setInterval(() => { process.stderr.write('busy\\n') }, 20)`)
  // idle 很大（永不触发），上限 300ms 必须兜住。
  const bridge = new HostBridgeClient(process.execPath, entry, undefined, undefined, 60_000, undefined, 300)
  let timer
  try {
    await assert.rejects(Promise.race([
      bridge.ready(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('未触发上限')), 2500) }),
    ]), /超过上限/)
  } finally {
    clearTimeout(timer)
    bridge.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('绝对上限可由 CORUM_HOST_READY_HARD_CAP_MS 覆盖；非法值不猜（回落缺省）', async () => {
  // 缺省值与常量一致（不引入第二个事实源）。
  const mod = await import('../lib/types/electron/bridge-client.js')
  assert.equal(mod.HOST_READY_HARD_CAP_MS, 600_000)
  assert.equal(mod.HOST_READY_IDLE_TIMEOUT_MS, 60_000)

  // env 覆盖生效：上限设成 200ms，一个持续输出的宿主应在 200ms 左右判上限。
  const home = mkdtempSync(join(tmpdir(), 'corum-startup-envcap-'))
  const entry = join(home, 'chatty2.cjs')
  writeFileSync(entry, `setInterval(() => { process.stderr.write('busy\\n') }, 20)`)
  const prev = process.env.CORUM_HOST_READY_HARD_CAP_MS
  process.env.CORUM_HOST_READY_HARD_CAP_MS = '200'
  let timer
  try {
    const bridge = new HostBridgeClient(process.execPath, entry, undefined, undefined, 60_000)
    await assert.rejects(Promise.race([
      bridge.ready(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('未触发 env 上限')), 2500) }),
    ]), /超过上限 200ms/)
    bridge.dispose()
  } finally {
    clearTimeout(timer)
    if (prev === undefined) delete process.env.CORUM_HOST_READY_HARD_CAP_MS
    else process.env.CORUM_HOST_READY_HARD_CAP_MS = prev
    rmSync(home, { recursive: true, force: true })
  }

  // 非法值（0 / 负数 / 非数字）不得被当成「0 毫秒上限」或 NaN —— 回落缺省。
  for (const bad of ['0', '-5', 'abc', '']) {
    const src = readFileSync(new URL('../src/electron/bridge-client.ts', import.meta.url), 'utf8')
    assert.match(src, /Number\.isFinite\(value\) && value > 0/, `非法 env 值必须被拒（${bad}）`)
  }
})

test('迁移结束帧后 ready 的宿主不被重复武装的硬上限定时器误杀', async () => {
  const home = mkdtempSync(join(tmpdir(), 'corum-startup-migration-frame-'))
  const entry = join(home, 'migration-frame.cjs')
  // 正常冷启动的真实帧序：boot 期 migrateDefaultSessionDirectoriesAtBoot 会发
  // active=false，随后才发 ready。旧实现第二次 arm 覆盖了 readyCapTimer 句柄，
  // 第一次的 600s 定时器泄漏，到点把已 ready 的宿主 child.kill() 掉。
  writeFileSync(entry, `
    process.stdout.write(JSON.stringify({ type: 'default-directory-migration', active: false }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'ready', authenticatedUrl: 'http://127.0.0.1:1/?token=x' }) + '\\n')
    setInterval(() => {}, 1000)
  `)
  const cap = 2_000
  const t0 = Date.now()
  const bridge = new HostBridgeClient(process.execPath, entry, undefined, undefined, 60_000, undefined, cap)
  let exited = 0
  bridge.onExit(() => { exited += 1 })
  try {
    await bridge.ready()
    // 等到硬上限原本到点的时刻（cap 从 spawn 起算），确认健康宿主仍存活。
    await new Promise(done => setTimeout(done, Math.max(0, t0 + cap + 250 - Date.now())))
    assert.equal(exited, 0, '已就绪宿主不得被 ready 预算定时器杀掉')
    assert.match(bridge.readyPayload?.authenticatedUrl ?? '', /^http:\/\/127\.0\.0\.1:1\//)
    assert.equal(bridge.child.exitCode, null)
    assert.equal(bridge.child.signalCode, null)
  } finally {
    bridge.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('迁移 active=true → false 后 ready 预算从结束帧重新起算', async () => {
  const home = mkdtempSync(join(tmpdir(), 'corum-startup-migration-active-'))
  const entry = join(home, 'migration-active.cjs')
  writeFileSync(entry, `
    const send = (active) => process.stdout.write(JSON.stringify({ type: 'default-directory-migration', active }) + '\\n')
    setTimeout(() => send(true), 50)
    setTimeout(() => send(false), 250)
    setTimeout(() => process.stdout.write(JSON.stringify({ type: 'ready', authenticatedUrl: 'http://127.0.0.1:1/?token=x' }) + '\\n'), 300)
    setInterval(() => {}, 1000)
  `)
  const cap = 2_000
  const t0 = Date.now()
  const bridge = new HostBridgeClient(process.execPath, entry, undefined, undefined, 60_000, undefined, cap)
  let exited = 0
  bridge.onExit(() => { exited += 1 })
  try {
    await bridge.ready()
    await new Promise(done => setTimeout(done, Math.max(0, t0 + cap + 250 - Date.now())))
    assert.equal(exited, 0, '迁移结束后重新武装的宿主不得被旧上限定时器杀掉')
    assert.equal(bridge.child.exitCode, null)
    assert.equal(bridge.child.signalCode, null)
  } finally {
    bridge.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})
