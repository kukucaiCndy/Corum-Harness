/**
 * device‑code 轮询状态机的验收测试（DT‑1 的语义 / DT‑6 的唯一蓝本）。
 *
 * 四条硬判据逐条对应 step‑06 的 DT‑6 验收：
 * ① `slow_down` 在**基准**上 +5（不写死 5，且累积有上限）；
 * ② 瞬时网络失败**不废码**（同一 `deviceCode` 继续轮询，退避 2→4→8→10）；
 * ③ 10 分钟过期（本地时钟兜底，断网也停得下来）；
 * ④ 拒绝（`access_denied`）是**可重试**的终结态。
 *
 * @module tests/device-flow.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { NOW, USER } from './fixtures.ts'
import {
  MAX_POLL_INTERVAL_SECONDS,
  POLL_BACKOFF_MAX_SECONDS,
  SLOW_DOWN_STEP_SECONDS,
  advanceDeviceFlow,
  cancelDeviceFlow,
  deviceFlowRemainingSeconds,
  failDeviceFlow,
  idleDeviceFlow,
  pollBackoffSeconds,
  startDeviceFlow,
  tickDeviceFlow,
  type DeviceFlowState,
} from '../src/device-flow.ts'
import type { AuthStartData } from '../src/types.ts'

/** `authStart` 的一份标准结果（interval 基准故意取 5，便于看 +5）。 */
const START: AuthStartData = {
  deviceCode: 'dev-abc',
  userCode: 'ABCD-EFGH',
  verificationUri: 'https://cloud.example/device',
  verificationUriComplete: 'https://cloud.example/device?code=ABCD-EFGH',
  expiresIn: 600,
  interval: 5,
}

/** 起步态（每次从干净状态开始，避免测试间串味）。 */
function pending(interval = START.interval): DeviceFlowState {
  return startDeviceFlow({ ...START, interval }, NOW)
}

test('开始：进 pending，本地到期时刻 = now + expiresIn', () => {
  const state = pending()
  assert.equal(state.phase, 'pending')
  assert.equal(state.prompt?.userCode, 'ABCD-EFGH')
  assert.equal(state.prompt?.expiresAt, NOW + 600_000)
  assert.equal(state.nextPollInSeconds, 5)
  assert.equal(state.retries, 0)
  assert.equal(deviceFlowRemainingSeconds(state, NOW), 600)
  assert.equal(deviceFlowRemainingSeconds(state, NOW + 590_000), 10)
})

test('authorization_pending：保持 pending，且同一 deviceCode 不变', () => {
  const state = advanceDeviceFlow(pending(), { ok: true, data: { status: 'pending' } }, NOW + 5_000)
  assert.equal(state.phase, 'pending')
  assert.equal(state.prompt?.deviceCode, 'dev-abc')
  assert.equal(state.nextPollInSeconds, 5)
})

test('slow_down：在**基准**上 +5 并累积，上限 60', () => {
  let state = pending(5)
  state = advanceDeviceFlow(state, { ok: true, data: { status: 'slow_down', interval: 10 } }, NOW)
  assert.equal(state.prompt?.intervalSeconds, 10)
  state = advanceDeviceFlow(state, { ok: true, data: { status: 'slow_down', interval: 15 } }, NOW)
  assert.equal(state.prompt?.intervalSeconds, 15)
  // 一路顶到上限
  for (let i = 0; i < 20; i += 1) {
    state = advanceDeviceFlow(state, { ok: true, data: { status: 'slow_down', interval: 60 } }, NOW)
  }
  assert.equal(state.prompt?.intervalSeconds, MAX_POLL_INTERVAL_SECONDS)
  assert.equal(SLOW_DOWN_STEP_SECONDS, 5)
})

test('slow_down 的基准不是写死 5：服务端下发 12 ⇒ 下一次 17', () => {
  const state = advanceDeviceFlow(pending(12), { ok: true, data: { status: 'slow_down', interval: 17 } }, NOW)
  assert.equal(state.prompt?.intervalSeconds, 17)
})

test('瞬时网络失败不废码：同一 deviceCode、退避 2→4→8→10 封顶', () => {
  let state = pending()
  const expected = [2, 4, 8, 10, 10]
  for (const [index, seconds] of expected.entries()) {
    state = advanceDeviceFlow(state, { ok: false, error: 'network', message: '无法连接云端' }, NOW)
    assert.equal(state.phase, 'pending', '瞬时失败不能结束会话')
    assert.equal(state.prompt?.deviceCode, 'dev-abc', '码不能废')
    assert.equal(state.nextPollInSeconds, seconds, `第 ${index + 1} 次瞬时失败应退避 ${seconds}s`)
    assert.equal(state.retries, index + 1)
  }
  assert.equal(POLL_BACKOFF_MAX_SECONDS, 10)
  assert.equal(pollBackoffSeconds(0), 1)
})

test('超时与 rpc-error 同档：都算瞬时，不废码', () => {
  let state = advanceDeviceFlow(pending(), { ok: false, error: 'timeout', message: '15s 未返回' }, NOW)
  state = advanceDeviceFlow(state, { ok: false, error: 'rpc-error', message: '网关失败' }, NOW)
  assert.equal(state.phase, 'pending')
  assert.equal(state.retries, 2)
})

test('瞬时失败后再成功 ⇒ 退避档位归零', () => {
  let state = advanceDeviceFlow(pending(), { ok: false, error: 'network', message: 'x' }, NOW)
  assert.equal(state.retries, 1)
  state = advanceDeviceFlow(state, { ok: true, data: { status: 'pending' } }, NOW)
  assert.equal(state.retries, 0)
  assert.equal(state.nextPollInSeconds, 5)
})

test('批准 ⇒ authorized（并清掉之前的瞬时失败痕迹）', () => {
  let state = advanceDeviceFlow(pending(), { ok: false, error: 'network', message: '抖动一次' }, NOW)
  state = advanceDeviceFlow(state, {
    ok: true,
    data: { status: 'authorized', user: USER, accessExpiresAt: NOW + 900_000 },
  }, NOW)
  assert.equal(state.phase, 'authorized')
  assert.equal(state.code, undefined)
  assert.equal(state.message, undefined)
  assert.equal(state.nextPollInSeconds, 0)
})

test('拒绝（access_denied）⇒ denied，且可以重新开始', () => {
  const denied = advanceDeviceFlow(pending(), { ok: false, error: 'access_denied', message: '用户拒绝' }, NOW)
  assert.equal(denied.phase, 'denied')
  const restarted = startDeviceFlow({ ...START, deviceCode: 'dev-2' }, NOW + 1_000)
  assert.equal(restarted.phase, 'pending')
  assert.equal(restarted.prompt?.deviceCode, 'dev-2')
})

test('票过期（后端 expired_token）⇒ expired', () => {
  const state = advanceDeviceFlow(pending(), { ok: false, error: 'expired_token', message: '票过期' }, NOW)
  assert.equal(state.phase, 'expired')
})

test('本地时钟到点也过期（断网时轮询发不出去，必须自己停）', () => {
  const state = pending()
  const before = tickDeviceFlow(state, NOW + 599_000)
  assert.equal(before.phase, 'pending')
  const after = tickDeviceFlow(state, NOW + 600_000)
  assert.equal(after.phase, 'expired')
  assert.equal(after.code, 'expired_token')
})

test('终结态收到迟到响应 ⇒ 原样返回（不能被拉回 pending）', () => {
  const expired = tickDeviceFlow(pending(), NOW + 600_000)
  const late = advanceDeviceFlow(expired, { ok: true, data: { status: 'pending' } }, NOW + 601_000)
  assert.equal(late, expired)
  const authorized = advanceDeviceFlow(pending(), {
    ok: true,
    data: { status: 'authorized', user: USER, accessExpiresAt: null },
  }, NOW)
  const after = advanceDeviceFlow(authorized, { ok: false, error: 'network', message: 'x' }, NOW + 1)
  assert.equal(after, authorized)
})

test('其它错误（如 http 500）⇒ failed，不装成瞬时', () => {
  const state = advanceDeviceFlow(pending(), { ok: false, error: 'http', message: '云端返回 500' }, NOW)
  assert.equal(state.phase, 'failed')
})

test('authStart 本身失败 ⇒ failed（还没有码，谈不上废码）', () => {
  const state = failDeviceFlow('network', '无法连接云端')
  assert.equal(state.phase, 'failed')
  assert.equal(state.code, 'network')
})

test('取消 ⇒ idle；idle 上重复取消仍幂等', () => {
  assert.equal(cancelDeviceFlow().phase, 'idle')
  assert.deepEqual(idleDeviceFlow(), cancelDeviceFlow())
})