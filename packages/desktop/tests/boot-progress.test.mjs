import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  BOOT_HEARTBEAT_MS, IDLE_TIMEOUT_MS, assertHeartbeatFitsIdleWindow, startBootHeartbeat,
} from '../src/host/boot-progress.ts'

/**
 * 启动长阶段心跳的测试。
 *
 * 保护的是一条**跨模块的数值不变式**：心跳必须显著密于 bridge-client 的空闲超时。
 * 这条关系写错的后果是「宿主在正常推进却被判死」——2026-12-11 Windows 实测踩过：
 * 安装器刚写完 1.5GB 后 `config-tree` 超过 60 秒无输出 ⇒ 被空闲超时杀掉。
 */

const here = dirname(fileURLToPath(import.meta.url))

/** 收集写入的收集器（代替 process.stderr）。 */
function collector() {
  const lines = []
  return { lines, sink: { write: (chunk) => { lines.push(chunk) } } }
}

// ── 数值不变式 ──────────────────────────────────────────────────────────────

test('★ 心跳必须比空闲超时密：一个窗口内至少落 3 次', () => {
  assert.doesNotThrow(() => { assertHeartbeatFitsIdleWindow(BOOT_HEARTBEAT_MS, IDLE_TIMEOUT_MS) })
  // 反例：心跳 25s × 3 = 75s > 60s ⇒ 一个窗口落不下 3 次，必须被拦。
  assert.throws(() => { assertHeartbeatFitsIdleWindow(25_000, 60_000) }, /心跳过疏/)
  // 边界：正好 3 次可以（60s / 20s）。
  assert.doesNotThrow(() => { assertHeartbeatFitsIdleWindow(20_000, 60_000) })
})

test('★ 本模块的空闲超时必须与 bridge-client 的实际常量同值（跨模块对齐）', () => {
  // boot-progress 不 import bridge-client（那会把 electron 依赖拉进 host 启动路径），
  // 所以两处数值靠这条断言对齐 —— 改一边忘另一边时这里会红。
  const src = readFileSync(join(here, '../src/electron/bridge-client.ts'), 'utf8')
  const m = /HOST_READY_IDLE_TIMEOUT_MS\s*=\s*([\d_]+)/.exec(src)
  assert.ok(m !== null, 'bridge-client.ts 里应能找到 HOST_READY_IDLE_TIMEOUT_MS 的定义')
  const bridgeIdle = Number(m[1].replaceAll('_', ''))
  assert.equal(IDLE_TIMEOUT_MS, bridgeIdle)
})

test('非法数值一律抛（不猜）', () => {
  assert.throws(() => { assertHeartbeatFitsIdleWindow(Number.NaN, 60_000) }, /finite/)
  assert.throws(() => { assertHeartbeatFitsIdleWindow(15_000, Number.POSITIVE_INFINITY) }, /finite/)
  assert.throws(() => { assertHeartbeatFitsIdleWindow(0, 60_000) }, /positive/)
  assert.throws(() => { assertHeartbeatFitsIdleWindow(15_000, -1) }, /positive/)
})

// ── 行为 ────────────────────────────────────────────────────────────────────

test('★ 立即写一行「开始」（不等到第一个间隔）', () => {
  const { lines, sink } = collector()
  const stop = startBootHeartbeat('某阶段', () => 1234, 60_000, sink)
  try {
    assert.equal(lines.length, 1)
    assert.match(lines[0], /\[boot-perf\] 某阶段 开始: \+1234ms/)
  } finally { stop() }
})

test('★ 阶段跑得比空闲超时还久，也持续有输出（这正是实测缺陷的形态）', async () => {
  const { lines, sink } = collector()
  // 心跳 20ms、跑 100ms ⇒ 至少 3 行「进行中」，覆盖「阶段超过空闲阈值」的情形。
  const stop = startBootHeartbeat('长阶段', () => 0, 20, sink)
  try {
    await new Promise(r => setTimeout(r, 100))
  } finally { stop() }
  const progressing = lines.filter(l => l.includes('进行中'))
  assert.ok(progressing.length >= 3, `期望至少 3 行进行中，实际 ${progressing.length} 行`)
  assert.ok(lines.length >= 4, '开始行 + 至少 3 行进行中')
})

test('停止后不再写（心跳不会泄漏到运行期）', async () => {
  const { lines, sink } = collector()
  const stop = startBootHeartbeat('阶段', () => 0, 10, sink)
  await new Promise(r => setTimeout(r, 30))
  stop()
  const after = lines.length
  await new Promise(r => setTimeout(r, 40))
  assert.equal(lines.length, after, '停止后不应再有心跳行')
})

test('停止是幂等的（try/finally + 显式 stop 重复调用不抛）', () => {
  const { sink } = collector()
  const stop = startBootHeartbeat('阶段', () => 0, 60_000, sink)
  assert.doesNotThrow(() => { stop(); stop(); stop() })
})

test('每行都带阶段名与已过毫秒（定位卡在哪一段）', async () => {
  const { lines, sink } = collector()
  let now = 0
  const stop = startBootHeartbeat('boot() config-tree', () => now, 10, sink)
  try {
    now = 500
    await new Promise(r => setTimeout(r, 30))
  } finally { stop() }
  for (const line of lines) {
    assert.match(line, /boot\(\) config-tree/)
    assert.match(line, /\+\d+ms/)
  }
})

test('默认写入目标是 process.stderr（不传 sink 也不崩）', () => {
  const stop = startBootHeartbeat('默认目标自检', () => 0, 60_000)
  try {
    assert.equal(typeof process.stderr.write, 'function')
  } finally { stop() }
})
